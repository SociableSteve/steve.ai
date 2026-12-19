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
# Optional; defaults to ./data/factory.sqlite relative to this directory
export FACTORY_DATABASE_PATH=./data/factory.sqlite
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

Execution state is in memory only for the lifetime of the process; no distributed
queue, worker service, or persistent agent session is used. Engineering execution,
repository manipulation, delegation, automated assurance, webhooks and deployment
infrastructure are not implemented.

The React conversation frontend lives in [`../frontend/README.md`](../frontend/README.md).
No engineering agents, repository tools, delegation, orchestration, or
authentication are included.
