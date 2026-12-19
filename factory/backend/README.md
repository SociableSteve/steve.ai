# AI-native software factory — API backend

This is a standalone conversational API application. It is intentionally separate
from the repository-root `src/` CLI bootstrapper: this package has its own
`package.json` and lockfile, and the factory application does not import or depend
on the bootstrap CLI. The root CLI remains unchanged and can still be run and
tested independently.

## Local setup

Requires Node.js 22.13 or newer (for the built-in `node:sqlite` module) and an
OpenAI API key.

```sh
cd factory/backend
npm ci
export OPENAI_API_KEY=...
# Optional; default is gpt-4.1-mini
export OPENAI_MODEL=gpt-4.1-mini
# Optional engineering model; independent of OPENAI_MODEL
export FACTORY_ENGINEERING_MODEL=gpt-4.1-mini
# Optional; defaults to ./data/factory.sqlite relative to this directory
export FACTORY_DATABASE_PATH=./data/factory.sqlite
# Required to enable mission engineering; point at a clean local checkout
# of the GitHub repository the factory is allowed to modify.
export FACTORY_REPOSITORY_PATH=/path/to/authorized/repository
# Optional settings
export FACTORY_WORKTREE_ROOT=/path/to/isolated/worktrees
export FACTORY_BASE_BRANCH=main
export FACTORY_ENGINEERING_CONCURRENCY=3
export FACTORY_ENGINEERING_MAX_TOKENS=100000
npm run dev
```

The API listens on `127.0.0.1:3000` by default. Set `HOST` and `PORT` to change
that. `npm start` runs without watch mode. Run `npm run typecheck` and `npm test`
to verify the backend; integration tests use a deterministic in-process agent and
need no API key.

## HTTP API

All request and response bodies are JSON except the event stream. IDs are UUIDs.
There is intentionally no authentication or CORS policy in this local application; deploy it only in a trusted environment.

| Method and path | Behavior |
| --- | --- |
| `POST /conversations` | Create a conversation; returns `201 { conversation }`. |
| `GET /conversations` | List conversations with message counts. |
| `GET /conversations/:conversationId` | Retrieve conversation metadata. |
| `GET /conversations/:conversationId/messages` | Retrieve persisted user and assistant messages in order, including any partial response and each message's `last_event_id` cursor for exactly-once stream recovery. |
| `POST /conversations/:conversationId/messages` | Submit `{ "content": "..." }`; returns `202 { turn }` immediately. A second queued/running turn in the same conversation returns `409`. |
| `GET /conversations/:conversationId/turns/:turnId` | Retrieve status, model, error and per-turn usage. Status is `queued`, `running`, `completed`, `failed` or `interrupted`. |
| `GET /conversations/:conversationId/usage` | Retrieve aggregated per-conversation resource usage, models used, and completeness status. |
| `GET /conversations/:conversationId/turns/:turnId/events` | Subscribe to turn events using Server-Sent Events. |
| `GET /missions` | List persistent engineering missions, newest updated first. |
| `GET /missions/:missionId` | Retrieve a mission by its stable UUID. |

SSE emits `queued`, `started`, `delta`, and one terminal `completed`, `failed` or
`interrupted` event. Each event has a monotonically increasing, turn-local `id`;
`delta` data is `{ "text": "..." }`. Reconnect with the browser-supplied
`Last-Event-ID` header or `?after=<id>` to replay only later events. Event records
are persisted before they are sent; the header takes precedence if both cursors
are supplied, so automatic EventSource reconnects do not replay consumed deltas.
Disconnected clients can recover content without duplicate deltas. The stream
closes on a terminal event. Closing an SSE
connection only stops delivery: it does not cancel the agent execution.

Errors use `{ "error": "..." }`; common statuses are `400` for invalid input,
`404` for missing conversations/turns, `409` for an active turn conflict, and
`503` when shutdown has begun and the application no longer accepts messages.

## Architecture and lifecycle

- Fastify owns the HTTP API; `@openai/agents` runs the Product Owner, the
  primary human-facing conversational agent. Its model is configured with
  `OPENAI_MODEL`. The agent's create, retrieve, list and refine mission tools
  call deterministic service operations; reasoning never writes database state
  directly.
- SQLite (`node:sqlite`) is the authoritative store for conversation metadata,
  ordered messages, turn status, SSE event cursors, per-turn resource usage, and
  missions. Mission state (stable UUID, title, objective, requirements, acceptance
  criteria, constraints, draft/ready status, originating conversation and
  timestamps) is independent of conversation message history.
  The default database is in `factory/backend/data/` (ignored by Git).
  Only one live backend process may own a database; startup refuses a second
  owner before recovering turns. On Linux, ownership includes the kernel process
  start identity, so stale records are reclaimed after a crash even if the OS
  reuses the same PID; elsewhere, startup checks whether the recorded PID is live.
- Each accepted turn is scheduled independently in the process and builds its
  model context from that conversation's persisted history. Different
  conversations can execute concurrently, while a SQLite partial unique index
  enforces at most one queued/running turn per conversation.
- Assistant text deltas and their event sequence numbers are committed to
  SQLite before delivery. History and event replay therefore survive client
  disconnects and completed conversations remain resumable after process restart.
- On graceful shutdown, active turns are marked `interrupted`; at startup, any
  persisted queued/running turns left by an unclean shutdown are also marked
  `interrupted`. Partial text remains available, and missing usage is reported
  as partial rather than inferred. New message submissions are rejected once
  shutdown starts, execution cleanup is bounded, and late results cannot access
  the closed database.
- SSE event replay is read in bounded batches and pauses on writable backpressure,
  so slow clients do not cause an unbounded per-connection event buffer.

Missions are either `draft` (still being defined) or `ready` (actionable for
engineering); a ready mission must include acceptance criteria. Refinement keeps
the mission UUID and originating conversation unchanged. Each Product Owner run
receives only the selected conversation's persisted user/assistant messages; tool
call state and mission content are not appended to future conversation context.

## Autonomous engineering

When repository configuration is present, the Product Owner can invoke the
deterministic `commission_mission` tool for a ready mission. Commissioning needs
no extra approval. A fresh engineering-agent run receives the authoritative
mission brief (objective, requirements, acceptance criteria and constraints),
the configured repository and its isolated worktree/branch details; it receives
none of the Product Owner's conversation history. The agent investigates the
repository, implements the mission using scoped read/write/patch and command
tools, records verification evidence and calls `finish_engineering`. The
platform—not the agent—prepares worktrees, commits, pushes and opens pull requests.
It never merges or deploys.

`FACTORY_REPOSITORY_PATH` must point to the root of the one authorized local
GitHub checkout. Its `origin` must be a GitHub HTTPS or SSH remote, and the
configured base branch must exist on `origin`. Authenticate Git and `gh` for the
backend process so the platform can fetch, push and create/view pull requests.
The backend creates a `factory/mission/<mission-uuid>` branch and one worktree
per mission beneath `FACTORY_WORKTREE_ROOT` (by default a sibling
`.factory-worktrees` directory). Keep that root outside the checkout. Agent file
tools canonicalize paths and reject traversal/symlink escapes; commands run with
the assigned worktree as their working directory and cannot use Git lifecycle
commands. Only the configured repository is passed to repository operations.
Treat this as a trusted local service, not a security boundary for hostile
repository build scripts.

Engineering executions are scheduled independently of chat turns and browser
connections, with configurable concurrency. SQLite persists lifecycle status,
bounded progress history, incremental model usage, verification results,
worktree/branch references, commit SHA and pull-request metadata against each
mission. On restart or recoverable error, the existing branch and worktree are
preserved. A later Product Owner turn can commission the same failed or
budget-exhausted mission to resume there; completed and active missions cannot
be commissioned again. Budget exhaustion and partial usage remain visible.
`FACTORY_ENGINEERING_MODEL` is independent from `OPENAI_MODEL`, and the token
budget and maximum concurrent executions can be configured as shown above.
The token budget applies per attempt; cumulative usage remains attached to the
mission, so a budget-exhausted execution can continue with a fresh attempt
budget and its existing worktree.

This phase does not add QA agents, automated review remediation, merging,
deployment, webhooks, dynamic teams, or automatic model selection. The frontend
mission view shows live execution progress, usage, verification evidence, and
pull-request links. Tests cover mission commissioning, isolation, concurrency,
failure/restart recovery, budgets, tool boundaries, and persisted execution
state.

The React conversation frontend lives in [`../frontend/README.md`](../frontend/README.md).
