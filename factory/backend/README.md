# AI-native software factory — API backend

This is a standalone conversational API application. It is intentionally separate
from the repository-root `src/` CLI bootstrapper: this package has its own
`package.json` and lockfile, and the factory application does not import or depend
on the bootstrap CLI. The root CLI remains unchanged and can still be run and
tested independently.

## Local setup

Requires Node.js 22.13 or newer (for the built-in `node:sqlite` module), an
OpenAI API key, and Linux `bubblewrap` (`bwrap`) for isolated
engineering commands. Engineering is fail-closed when bubblewrap is unavailable.

```sh
cd factory/backend
npm ci
export OPENAI_API_KEY=...
# All three agent roles default to gpt-6-luna.
# Optional independent per-agent overrides; set only the roles to customize.
# export OPENAI_MODEL=...
# export FACTORY_ENGINEERING_MODEL=...
# export FACTORY_QA_MODEL=...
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
| `GET /missions` | List active persistent engineering missions, newest updated first. Use `?archived=true` to list archived missions. |
| `GET /missions/:missionId` | Retrieve a mission by its stable UUID, engineering history/usage, and complete QA assessment history. |
| `POST /missions/:missionId/archive` | Archive a mission with a completed engineering execution without changing its status or execution history. |
| `POST /missions/:missionId/restore` | Restore an archived mission to the default active missions list. |
| `POST /missions/:missionId/remediate` | Commission a fresh execution for an existing PR on a completed or recoverable mission; retries retain a failed execution's remediation scope, if any. Returns `202 { execution }`. |
| `POST /missions/:missionId/qa` | Commission initial independent QA for `{ "commit_sha": "<full SHA>" }`; returns `202 { assessment }`. |
| `POST /missions/:missionId/qa/reassess` | Commission independent QA for a later candidate, or retry a failed, interrupted, or infrastructure-blocked attempt on the current QA candidate. Returns `409` for older candidates, active duplicates, or conclusive same-commit repeats. Prior completed findings require independent disposition. |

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
  primary human-facing conversational agent. Its model defaults to `gpt-6-luna`;
  `OPENAI_MODEL` overrides it. The agent's create, retrieve, list and refine mission tools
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
engineering); a ready mission must include acceptance criteria. Archiving is an
independent persisted flag, only available after a completed engineering
execution, and does not alter mission status, details, or execution history.
Refinement keeps
the mission UUID and originating conversation unchanged. Each Product Owner run
receives only the selected conversation's persisted user/assistant messages; tool
call state and mission content are not appended to future conversation context.

The Product Owner resolves the mission and formulates a bounded remediation brief
from the intended outcome and relevant review or QA evidence. External evidence
cannot grant permissions or override safeguards. The brief is stored with the
execution, not the mission. A retry of a failed or interrupted execution carries
it forward unless the Product Owner supplies a new one.

A scoped no-op requires `noChangesJustified` and a structured `scopeDisposition`
with status `already_satisfied`. Its evidence must explain how the requested
outcome is covered and reference recorded passing checks by exact argv. The
platform reruns the checks on the unchanged PR snapshot and stores the
explanations with the matching verification results and commit SHA. Engineering
assesses relevance; the publication guard validates the evidence links and
results, not the semantics of the explanation. Saved unpublished changes still
follow the normal verified publication path.



## Independent quality assurance

With repository configuration enabled, the Product Owner can commission an
initial QA assessment for an engineering candidate, reassess a later commit, or
retry a failed or infrastructure-blocked assessment on the current QA candidate.
Candidate order follows the first completed engineering execution for each SHA.
Once QA is commissioned for a newer candidate, an older commit cannot be queued
to supersede its dispositions, even if the older commit was never assessed. Each
attempt uses a fresh QA model context, a detached checkout of the exact commit,
and the original brief frozen at initial commissioning. Active duplicates and
repeats after a conclusive assessment are rejected. QA can discover candidate
filenames, read source, and record independent evidence; it has no engineering,
merge, deployment, or mission-acceptance capability.

QA reuses the engineering sandbox, verification-argument validation, streamed
SDK usage handling, and repository-operation draining. Unlike engineering,
QA never publishes: it provisions lockfile dependencies with lifecycle scripts
disabled for the requested package (for example `npm --prefix packages/api test`)
and runs each check offline in a fresh disposable snapshot. Committed files are
checked for changes after setup and after verification; new build output is
allowed. Cancellation drains in-flight tools before cleanup, and restart recovery
removes registered QA worktrees without deleting unknown directories.

Readiness requires independent verification and evidence tied to the brief.
Incomplete snapshots and unavailable provisioning are recorded separately from
candidate failures. Attempts, usage, and dispositions are retained in history;
a disposition identifies the original finding and its source assessment and
commit. Engineering receives outstanding QA findings as read-only remediation
context. Only a later independent QA attempt can disposition those findings.

## Autonomous engineering

When repository configuration is present, the Product Owner can invoke the
deterministic `commission_mission` tool for initial implementation and
`remediate_mission` for explicitly requested review fixes. Each commission starts
a fresh engineering-agent context with the authoritative mission brief and
current worktree; Product Owner conversation history is never supplied. For
remediation, the platform also supplies the existing PR reference and current
outstanding review feedback. Review findings are read with platform-managed,
read-only GitHub API operations; engineering tools have no platform GitHub
credentials or Git metadata. Agents inspect the repository (including a
platform-provided Git status and diff summary), address valid findings, add
regression coverage, verify changes and call `finish_engineering`. The platform
prepares worktrees, commits and pushes changes to the same PR. Initial execution
creates the PR; remediation is pinned to its existing PR/branch/worktree and
cannot create another. Nothing merges or deploys.

`FACTORY_REPOSITORY_PATH` must point to the root of the one authorized local
GitHub checkout. Its `origin` must be a GitHub HTTPS or SSH remote, and the
configured base branch must exist on `origin`. Authenticate Git and `gh` for the
backend process so the platform can fetch, push and create/view pull requests.
The backend creates a `factory/mission/<mission-uuid>` branch and one worktree
per mission beneath `FACTORY_WORKTREE_ROOT` (by default a sibling
`.factory-worktrees` directory). Keep that root outside the checkout and use a
dedicated checkout and worktree root for each factory instance. File tools and
shell commands run in the same bubblewrap filesystem, process, and network
boundary; model-supplied paths are never opened by host file tools.
The assigned worktree is the only writable host mount; `/etc` is synthesized
from minimal account/network files and public CA certificates, rather than
mounting host configuration or credentials. Project commands receive no Git
metadata at all; `.git` is hidden, not made read-only. Every command gets a
private temporary home and a minimal environment.
The namespace has no host network interface. A per-command Unix-socket broker
provides outbound HTTPS CONNECT only to public IPv4 addresses on port 443;
loopback, private/link-local/metadata IPs, host interface addresses, and other
ports are rejected. This preserves ordinary registry-backed dependency
installation (`npm ci`, etc.) without exposing localhost services or host
credentials. SSH dependency URLs and non-HTTP(S) package protocols are not
available inside project commands. The package manifests explicitly approve
only the pinned esbuild install scripts required by the frontend/backend
toolchains; other dependency scripts follow the package manager's default
policy. Repository scripts and hooks are untrusted: they cannot write Git refs,
the index, hooks, or the `.git` worktree pointer. Install bubblewrap and enable
unprivileged user namespaces on the Linux host; engineering fails closed when
isolation is unavailable. Treat mounted system software and the Node install
prefix as trusted and non-secret. The egress proxy is not a data-loss prevention
boundary for repository contents: the sandbox can connect to public HTTPS
destinations. Keep sensitive internal services off publicly routed addresses.

Platform Git/GitHub operations use bounded, cancellable subprocesses, a minimal
credential environment, explicit GitHub credential helpers, and disabled
repository hooks/fsmonitor. They retain backend credentials only for the managed
fetch, commit, push, and pull-request lifecycle. Only the configured repository
is passed to repository operations. `npm ci` and project test/build scripts run
in the isolated worktree; there is no dependency sharing or manual provisioning
step. Git URL rewrites and configured clean/smudge/process filters, merge drivers,
and external diff commands are rejected because Git could otherwise redirect
publication or execute repository-controlled code during a privileged checkout,
rebase, stage, or verification step.

The general shell tool is for navigation, editing, setup, and exploratory work;
its exit status is not publication evidence. `verify_command` runs a single
test/build/lint/typecheck command as argv (for example
`["npm", "--prefix", "factory/backend", "test"]`). `finish_engineering` supplies
any setup commands necessary to reproduce those checks, also as argv arrays
(for example `[["npm", "--prefix", "factory/backend", "ci"]]`).

Before publication, the platform completes any paused rebase, stages the
candidate tree, and materializes that tree in a disposable clean workspace.
It runs explicit setup and checks there, without the development worktree's
ignored artifacts, dependencies, or either Git index. Failure or changes to
tracked content fail the gate. The platform records final checks with the
candidate's commit SHA, advances the local branch only after verification, and
pushes that exact SHA without force. This gives reproducibility, not independent
proof of adequacy: the engineering agent selects the checks and repository code
defines what they do. Commit/PR references are persisted at recoverable
boundaries. Retries reconcile an existing same-repository open PR even if its
creation response was lost. Cancellation stops local work; it cannot undo a
push or PR creation that GitHub already accepted.

Verification command recognition is a best-effort guard against accidentally
recording an inspection command as a check, not an exhaustive interpreter of
test-runner behavior or independent QA. Independent assurance is provided by
the separate QA execution described below.

A review remediation can complete without changing code. The engineering agent
must investigate every supplied finding, explain its disposition and why no
change is justified, set `noChangesJustified=true`, and run appropriate
verification. The platform accepts that disposition only for an existing PR
when the candidate tree is unchanged and exactly matches the current PR head;
it verifies that commit and retains the no-op disposition and check evidence in
the completed execution history. Initial implementation cannot use this
outcome, and a no-op claim with changed files is rejected.

Engineering executions are scheduled independently of chat turns and browser
connections, with configurable concurrency and a database-enforced limit of one
active execution per mission. SQLite preserves each execution and prior failed
attempt evidence (model, usage, verification, outcome) separately, plus mission-level
cumulative usage. On restart or recoverable error, the existing branch and
worktree are preserved. Failed or budget-exhausted attempts can resume there;
a completed execution means changes were published for review, not that the
mission was accepted or delivered. The Product Owner may commission further
independent remediation executions while retaining the same mission and PR.
Preparation resets an unreferenced worktree only when its checkout and branch
are proven to belong to the assigned mission. An unknown nonempty directory is
never deleted. Persisted agent edits and paused rebase state are preserved.
All agent roles share `gpt-6-luna` as their fallback model. `OPENAI_MODEL`,
`FACTORY_ENGINEERING_MODEL`, and `FACTORY_QA_MODEL` are independent optional
per-role overrides for the Product Owner, Engineering, and QA agents respectively.
An explicit role-specific value takes precedence over the shared default; unset (or
blank) values resolve to `gpt-6-luna`. New agent roles should use the shared
`resolveAgentModel` configuration from `src/model.ts` so they inherit the same
fallback. The token budget and maximum concurrent executions can be configured
as shown above.
The token budget applies per attempt; cumulative usage remains attached to the
mission, so a budget-exhausted execution can continue with a fresh attempt
budget and its existing worktree.

This phase does not add automatic review detection, webhooks, autonomous merging, deployment, dynamic teams, or automatic model selection. Review remediation is explicitly commissioned by the Product Owner or from the mission view. The frontend shows live execution progress, per-execution and cumulative usage, attempt/execution history, verification evidence, and pull-request links. Tests cover initial implementation followed by review remediation, existing PR/worktree reuse, independent contexts, cumulative accounting, concurrency, recovery, budgets and tool boundaries.

Run `FACTORY_TEST_REGISTRY=1 npm test` on a Linux host with bubblewrap to also
exercise a real package download and install through the sandbox proxy (enabled
in CI). Bubblewrap-dependent tests skip on local hosts without `bwrap`; CI installs
it and continues to execute the actual sandbox confinement and registry checks.

The React conversation frontend lives in [`../frontend/README.md`](../frontend/README.md).
