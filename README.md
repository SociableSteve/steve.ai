# steve.ai

steve.ai turns a product request into a mission and delivers it through Engineering, independent QA and GitHub. The original implementation is available on the [v1 branch](https://github.com/SociableSteve/steve.ai/tree/v1).

## Run V2

Use Node.js 26 or newer on Linux, with Git, GitHub CLI and Bubblewrap (`bwrap`). Bubblewrap requires a host that permits unprivileged user namespaces. Use one process per data directory.

Pick a GitHub repository with an existing PR workflow and squash merges enabled. Give the runtime identity permission to clone, push mission branches, open PRs and merge through the repository's usual protections. Authenticate `gh` with that identity. Use a repository identity subject to the rules you want enforced, including checks and reviews.

```sh
export FACTORY_REPOSITORY=owner/test-repo
export FACTORY_CHECKS=test
# Supply OPENAI_API_KEY to this process.
npm ci
npm run browser:install
npm start
```

Open [the factory UI](http://127.0.0.1:3000). Ask about the configured repository or describe a change in natural language. The Product Owner answers repository questions directly from a read-only checkout. Follow delivery missions on the page, including any clarification, the brief, the candidate SHA, verification, acceptance, token usage, GitHub CI and merge. A mission that verifies existing behaviour can finish without a PR.

- `FACTORY_BASE` defaults to `main`. Set `FACTORY_CHECKS` to the comma-separated GitHub check names that must report success before merge.
- `FACTORY_DATA` defaults to `.factory-v2`. It holds SQLite mission history and the mission checkouts. Use one running factory per data directory on a local filesystem. SQLite enables Write-Ahead Logging (WAL) on the existing database at startup, allowing external readers to use snapshots while the factory writes. External processes that inspect mission history should open the database read-only.
- `FACTORY_MODEL` defaults to `gpt-6-luna`. `FACTORY_PO_MODEL`, `FACTORY_MO_MODEL`, `FACTORY_ENGINEERING_MODEL` and `FACTORY_QA_MODEL` optionally override the default model. Use models that support JSON output and, for Engineering and QA, tool calls.
- Tool-enabled agents have no default model-turn limit. Set `FACTORY_AGENT_TURNS` to a positive integer to impose a per-agent-call turn budget. `FACTORY_COMPLETION_TOKENS` defaults to 4000 tokens per turn; this is a response size limit, not a mission-wide turn budget.
- Model calls have no default count limit. Set `FACTORY_MISSION_MODEL_CALLS` to a positive integer to cap actual model requests in each run, including tool-use turns. Usage and provider token reports remain recorded regardless of caps. `FACTORY_MISSION_RUN_SECONDS` (default 1800) remains the operation/run deadline; missions remain cancellable. Resuming starts a fresh configured budget and retains cumulative history. The Mission Owner can decide whether progress warrants further work within these configured limits.
- `FACTORY_DEPLOYMENT_ENVIRONMENT` optionally names a GitHub deployment environment to observe for the merge commit. An unconfigured or unconfirmed deployment is reported separately from the merge.
- `PORT` defaults to `3000`. The UI listens on loopback for the local operator.

Engineering and QA each get an isolated checkout. Their shell has the standard host Linux tools and the Node runtime, with a private loopback network and without host network access, the host home directory, or runtime credentials. Start with a target whose local verification is possible with those tools. Existing repository CI runs through GitHub with its own environment.

Engineering and QA can each test local web flows with Playwright and headless Chromium. Each shell tool call runs in a fresh isolated process/environment: processes and loopback networks are not shared between calls, so start the app and browser checks together in one call and close both when done. The mission checkout filesystem is shared across calls for that agent, so saved edits and test files under `/work` remain available to later calls. `/tmp` is mounted as a temporary filesystem inside each call. Its contents are not part of the shared mission checkout and must not be relied on to survive between calls; use it for scratch files only. The tool implementation does not promise a cross-call `/tmp` lifetime or cleanup point. For iterative browser verification, save the test script in the mission checkout (for example, `verification/agent-browser.cjs`) and invoke that same script on subsequent calls, starting the app in the same call. Browser setup is optional for missions that do not need it. If Chromium reports missing Linux libraries, install them with `npx playwright-core install-deps chromium`. When important behaviour cannot be exercised, QA records the coverage gap in its assessment and the Mission Owner decides how to proceed.

Concurrent delivery pods share the factory process’s SQLite connection. The Mission Owner can commission further Engineering, request fresh independent QA on the same candidate, or seek product guidance when evidence or work is outstanding. The runtime records each decision and assessment. The Mission Owner can continue within the configured resource limits. Use **Resume mission** on a blocked or interrupted mission to continue with its preserved checkout, brief, and execution history. Resume fetches the latest target branch and preserves existing work when integrating it. Engineering reviews unfinished work and resolves any integration conflicts before QA. A resumed mission gets fresh independent QA before publication. The runtime reconciles a confirmed merge if a previous run was interrupted while reporting delivery. On restart, in-flight missions are marked interrupted. Each mission event and its current state are saved together. If a pod cannot save a checkpoint after SQLite’s 250 ms busy wait, the factory stops that pod and retries saving its interrupted state. The last committed checkpoint and workspace remain available after a restart. HTTP requests that hit SQLite contention return `503` with `Retry-After: 1`. Issue intake and independent conversations are subsequent increments.

## Provider rejections

For a rejected model call, the **Model request rejected** event records the provider request ID and code, model settings, turn number, request size, message sizes by role, and the latest tool result size. The diagnostic records byte counts without storing request text or headers. The previous successful prompt's token count is shown when available. It is distinct from the rejected request's size. Use the request ID for provider follow-up. A policy rejection remains blocked and is not replayed.

## Verify

Run `npm test`. The integration tests exercise the local HTTP entry point, real Git checkouts and refs, independent QA decisions, and the publish/CI/merge interface. They include a QA rejection, a SHA-conditional merge rejection and an independently verified no-change outcome. Run `npm run test:browser` after browser installation to exercise a real browser in the Engineering and QA sandboxes.

## Specifications

- [Product](PRODUCT.md)
- [Architecture](ARCHITECTURE.md)
- [Delivery and acceptance](ACCEPTANCE.md)

## Mission API

`GET /api/missions` (including `?archived=true`) returns compact mission summaries: all current mission display/status fields and the mission `id`, but not the execution `events` history. Clients that previously read `events` from this list must fetch details when opening a mission. `GET /api/missions/{id}/details` returns the mission identifier and recorded execution events (including evidence and provider resource-usage data), scoped to that mission; an unknown ID returns 404. Both endpoints are local operator endpoints and share the existing loopback-only server boundary. No execution history or usage data is removed from storage.
