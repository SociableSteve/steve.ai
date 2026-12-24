# steve.ai

steve.ai gives you a Product Owner to discuss your repository and product plans. When you ask for a concrete change, the Product Owner can commission a mission and steer it through Engineering, independent QA and GitHub. The original implementation is available on the [v1 branch](https://github.com/SociableSteve/steve.ai/tree/v1).

## Run V2

Use Node.js 26 or newer on Linux, with Git, GitHub CLI and Bubblewrap (`bwrap`). Bubblewrap requires a host that permits unprivileged user namespaces. Use one process per data directory.

Pick a GitHub repository with an existing PR workflow and squash merges enabled. Give the runtime identity permission to clone, push mission branches, open PRs and merge through the repository's usual protections. Authenticate `gh` with that identity. Use a repository identity subject to the rules you want enforced, including checks and reviews.

When `GH_TOKEN` or `GITHUB_TOKEN` is configured, the runtime passes it to Git through a process environment setting scoped to the configured GitHub repository. Without a token environment variable, Git uses the authenticated GitHub CLI credential helper.

```sh
export FACTORY_REPOSITORY=owner/test-repo
export FACTORY_CHECKS=test
# Supply OPENAI_API_KEY to this process.
npm ci
npm run browser:install
npm start
```

Open [the factory UI](http://127.0.0.1:3000). **Conversations** is the Product Owner workspace. Open separate conversations for different topics, ask questions, and discuss possible changes there. The Product Owner can inspect the configured repository in a read-only checkout. When it commissions work, its reply links to the mission and shows the mission's current status. **Missions** shows delivery progress, clarifications, independent verification, model usage, GitHub checks, and merge or deployment outcomes. The usage overview totals tokens and estimated cost for the mission and by agent role. The commissioning Product Owner turn is included. Earlier exploratory conversation turns are separate from delivery billing. Open the run log for individual events and use **Download full run log** to keep the recorded evidence for a retrospective. A mission that verifies existing behaviour can finish without a PR.

- `FACTORY_BASE` defaults to `main`. Set `FACTORY_CHECKS` to the comma-separated GitHub check names that must report success before merge.
- `FACTORY_DATA` defaults to `.factory-v2`. It holds conversations, mission history and checkouts. The runtime creates it as a private directory. An existing directory must be owned by the factory user with permissions `0700` with trusted parent directories before opening SQLite. The first start upgrades earlier mission histories in place. Keep a copy of this directory before upgrading if you might return to an older release.
- `FACTORY_MODEL` defaults to `gpt-6-luna`. `FACTORY_PO_MODEL`, `FACTORY_MO_MODEL`, `FACTORY_ENGINEERING_MODEL` and `FACTORY_QA_MODEL` optionally override the default model. Use models that support JSON output and, for Engineering and QA, tool calls.
- `FACTORY_ESCALATION_MODELS` optionally lists comma-separated alternatives for Engineering and QA. Set `FACTORY_ESCALATION_MODELS=gpt-6.1-terra` to make Terra available alongside the configured default. The Mission Owner prefers the default and records why it chose an approved alternative. Policy and unclassified provider rejections stop execution for review.
- `FACTORY_MODEL_PRICES` optionally provides JSON rates in USD per million tokens, keyed by model ID. Each entry needs `input` and `output`. Optional `cachedInput` defaults to the input rate, and an optional `long` object supplies the rates above 272,000 input tokens. Luna and Terra have built-in Standard rates. Set rates for additional models or override the defaults for your plan. The log retains the rates applied to each priced request, and the UI marks partial estimates when some calls lack usage or pricing. [OpenAI pricing](https://developers.openai.com/api/docs/pricing)
- Tool-enabled agents have no default model-turn limit. Set `FACTORY_AGENT_TURNS` to a positive integer to impose a per-agent-call turn budget. `FACTORY_COMPLETION_TOKENS` defaults to 4000 tokens per turn; this is a response size limit, not a mission-wide turn budget.
- Model calls have no default count limit. Set `FACTORY_MISSION_MODEL_CALLS` to a positive integer to cap actual model requests in each run, including tool-use turns. Usage and provider token reports remain recorded regardless of caps. `FACTORY_MISSION_RUN_SECONDS` (default 1800) remains the operation/run deadline; missions remain cancellable. Resuming starts a fresh configured budget and retains cumulative history. The Mission Owner can decide whether progress warrants further work within these configured limits.
- `FACTORY_RECOVER_ON_STARTUP` defaults to enabled. Set it to `false` to leave interrupted work for manual recovery. A safe interrupted mission or Product Owner reply gets one automatic recovery attempt before it needs attention.
- `FACTORY_CONCURRENT_MISSIONS` optionally limits simultaneous mission runs. Additional missions wait in submission order, retain their state across a restart, and receive their own run budget when they start. Product Owner conversations remain available.
- `FACTORY_ASSURANCE_WORKFLOW` optionally names an existing trusted GitHub Actions workflow that publishes the `factory/independent-assurance` check and accepts `head`, `base`, `key`, `pull`, and `summary` inputs. The runtime dispatches it only for a published candidate with applicable independent QA and Product Owner acceptance. Enable it only on repositories that already use that workflow contract.
- `FACTORY_RUST_TOOLCHAIN` optionally points to an installed Rust toolchain with `bin/rustc` and `bin/cargo`. Engineering and QA receive a read-only mount at `/opt/factory/rust`. An optional `cargo-config.toml` in that directory can point Cargo to dependencies vendored under the same mount. Cargo runs offline and writes build outputs to the shell call’s scratch directory.
- `FACTORY_NODE_TOOLCHAIN` optionally points to a Node.js distribution with `bin/node` and `bin/npm`. Agent checkouts receive a read-only mount at `/opt/factory/node`. npm runs offline with a per-call scratch cache. Tasks that require dependencies should use dependencies already available in the checkout or verify installation in CI.
- `FACTORY_DEPLOYMENT_ENVIRONMENT` optionally names a GitHub deployment environment to observe for the merge commit. An unconfigured or unconfirmed deployment is reported separately from the merge.
- `PORT` defaults to `3000`. The UI listens on loopback for the local operator.

Engineering and QA each get an isolated checkout. Their shell has the standard host Linux tools and the Node runtime, with a private loopback network and without host network access, the host home directory, or runtime credentials. Start with a target whose local verification is possible with those tools. Existing repository CI runs through GitHub with its own environment.

Engineering and QA can each test local web flows with Playwright and headless Chromium. Each shell tool call runs in a fresh isolated process/environment: processes and loopback networks are not shared between calls, so start the app and browser checks together in one call and close both when done. The mission checkout filesystem is shared across calls for that agent, so saved edits and test files under `/work` remain available to later calls. `/tmp` is mounted as a temporary filesystem inside each call. Its contents are not part of the shared mission checkout and must not be relied on to survive between calls; use it for scratch files only. The tool implementation does not promise a cross-call `/tmp` lifetime or cleanup point. For iterative browser verification, save the test script in the mission checkout (for example, `verification/agent-browser.cjs`) and invoke that same script on subsequent calls, starting the app in the same call. Browser setup is optional for missions that do not need it. If Chromium reports missing Linux libraries, install them with `npx playwright-core install-deps chromium`. When important behaviour cannot be exercised, QA records the coverage gap in its assessment and the Mission Owner decides how to proceed.

Independent conversations and delivery pods can run concurrently. A slow check on one PR does not hold up another mission's publication. The runtime rechecks the target before merging, reconciles changes in the mission's checkout and requests fresh independent QA when the candidate changes. Required GitHub reviews and checks still govern merge. If a merge response is lost, the runtime checks the exact verified PR before reporting delivery. On restart, a mission that was already waiting for CI can continue on the same approved commit when the checkout, brief and target still match.

Use **Resume mission** to continue recoverable work from the preserved checkout, brief and history. Use **Retry reply** to retry a recoverable Product Owner response within its conversation. A provider policy rejection remains blocked for review.

Use **Stop reply** to stop a Product Owner response in progress. The conversation keeps the original message so you can retry it explicitly or send a follow-up.

You can also ask the Product Owner to continue a recoverable mission linked in the conversation. It forwards your request to the existing delivery pod, which uses the preserved checkout and original brief.

## Repository guidance and engineering defaults

Delivery agents use the committed root `AGENTS.md` from the configured base and consult scoped guidance in relevant subdirectories at the same revision. Repository guidance can set conventions and test commands within the mission brief. The review uses guidance from the base when a candidate also changes `AGENTS.md`. The mission log records the root file's revision when found. Files larger than 12,000 bytes are available to tool-enabled agents through Git.

Engineering defaults to focused test-driven development for behavior changes and proportionate checks for mechanical changes. The agents apply SOLID, DRY, clean code, and YAGNI within existing repository patterns and use relevant Twelve-Factor practices for deployable services. Independent QA checks acceptance criteria, regressions, and material gaps. User-facing changes also warrant accessibility and interaction checks.

## Provider rejections

The blocker card shows the provider's status and code, request IDs, role, model, turn and policy signal when available. Copy the IDs and timestamp when asking OpenAI to investigate. The client request ID can help when the response omits OpenAI's ID. A generic policy response may omit the exact trigger. The **Model request rejected** event records request size, message sizes by role, and the latest tool result size when available. These measurements exclude request text and headers. [OpenAI request ID documentation](https://developers.openai.com/api/reference/overview/#supplying-your-own-request-id-with-x-client-request-id)

Expand **Request settings** to see the recorded response format, completion limit, number of tools, and reasoning effort. **Copy diagnostic details** includes those settings without the prompt or tool output.

The factory retries classified temporary provider failures within the current turn and existing resource budget. A quota error needs billing or quota review. Policy and unclassified rejections remain blocked for review without automatic replay.

## Verify

Run `npm test`. The integration tests exercise the local HTTP entry point, real Git checkouts and refs, independent QA decisions, and the publish/CI/merge interface. They include a QA rejection, a SHA-conditional merge rejection and an independently verified no-change outcome. After installing Chromium, run `npm run test:browser` to verify web interactions and browser access in the Engineering and QA sandboxes. GitHub CI runs the web interaction checks with `npm run test:browser:ui`.

## Specifications

- [Product](PRODUCT.md)
- [Architecture](ARCHITECTURE.md)
- [Delivery and acceptance](ACCEPTANCE.md)

## Mission API

`GET /api/missions` (including `?archived=true`) returns compact mission summaries: all current mission display/status fields and the mission `id`, but not the execution `events` history. Clients that previously read `events` from this list must fetch details when opening a mission. `GET /api/missions/{id}/details` returns the mission identifier and recorded execution events (including evidence and provider resource-usage data), scoped to that mission. Use `?after=N` to fetch events appended after the first N events. An unknown ID returns 404. `GET /api/missions/{id}/log` downloads the full recorded mission and event history, including archived missions. These endpoints share the existing loopback-only server boundary. No execution history or usage data is removed from storage.

For bounded reads, add `limit` between 1 and 500. `?limit=100` returns the newest 100 events. `?before=N&limit=100` returns up to 100 of the preceding N events, while `?after=N&limit=100` returns up to 100 events appended after the first N. Every bounded response includes `after`, the number of events preceding that page, and `total`, the number of events available when the page was read.

## Conversation API

`GET /api/conversations` lists saved Product Owner conversations. `POST /api/conversations` with a JSON object creates a conversation. `GET /api/conversations/{id}` returns its messages, linked mission statuses and current reply state. Use `?after=N` to fetch messages appended after the first N messages.

`GET /api/conversations/{id}/log` downloads the transcript and recorded Product Owner execution events. Set `FACTORY_CONVERSATION_LOG_TOKEN` to enable this export. It uses HTTP Basic authentication with username `operator` and the configured token as the password. **Download conversation log** opens the same authenticated export. Existing conversations retain their transcripts. Execution events are recorded going forward. If a stored outcome cannot be reconciled, the download can still include the saved transcript and events with `outcomeUnresolved` set to true.

`POST /api/conversations/{id}/messages` accepts a JSON object with a `text` string and queues a Product Owner reply. `POST /api/conversations/{id}/retry` with a JSON object restarts a recoverable reply without duplicating the user's message. Product Owner conversations and missions use the same loopback-only operator API.

A message request can include a lowercase UUIDv4 as the optional `requestId`. Resending the same text with that ID in the same conversation returns the previous acceptance without queuing another reply. Reusing the ID for different text returns HTTP 409. Conversation creation accepts an optional lowercase UUIDv4 `id` and returns the same conversation if the ID already exists for the configured repository and base. The browser keeps these IDs for retries of the same draft in that tab.

To answer a linked mission's delivery question through the conversation API, include its displayed identifiers in `productQuestions` as an array of `{missionId, questionId}` objects. The server only applies an answer to the question that those identifiers represent.

`POST /api/conversations/{id}/title` accepts a `title` up to 64 characters and updates the saved conversation name.
