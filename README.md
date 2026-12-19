# steve.ai

A command-line coding agent that works in the directory where you run it. Set
`OPENAI_API_KEY` before sending requests. Set `OPENAI_MODEL` to override the
default model.

## AI-native software factory

The AI-native software factory (currently Phase 4) is a separate application under
[`factory/`](factory/backend/README.md), with an API backend and React frontend,
each with its own package and lockfile. Its Product Owner agent captures
understood objectives as persistent missions, with a mission overview/detail in
the frontend. Ready missions can be commissioned to an autonomous engineering
agent that implements work in isolated Git worktrees and opens pull requests.
The factory does not use the bootstrap CLI. To run
the complete application locally, install dependencies in `factory/backend` and
`factory/frontend`, set `OPENAI_API_KEY`, then start each in a separate terminal:

```sh
cd factory/backend
npm ci
export OPENAI_API_KEY=...
npm run dev
```

```sh
cd factory/frontend
npm ci
npm run dev
```

Open the Vite URL shown in the frontend terminal (normally
`http://127.0.0.1:5173`). The frontend proxies API requests to the backend at
`http://127.0.0.1:3000`. Backend model, host, port and database settings are
documented in [`factory/backend/README.md`](factory/backend/README.md). The
repository-root CLI and tests below remain independent and operational.

## Interactive conversation

```sh
npm run agent
# Or explicitly:
npm run agent -- --interactive
```

Type a message at the `You>` prompt and press Enter. The agent remembers earlier
turns in the current conversation, so you can ask follow-up questions. History
is kept in memory and is discarded when the CLI exits.

Blank lines are ignored. Type `/exit` or `/quit`, press Ctrl+D to end input, or
press Ctrl+C to interrupt. Piped input is also accepted, one message per line,
without prompts.

## Single task

```sh
npm run agent -- "Summarize this repository"
```

The agent responds once and exits. In both modes, the CLI prints the agent’s text
as it arrives, and the agent can read, write, and patch files and run shell
commands with your permissions.

During a conversation or task, stdout contains only the agent’s replies. Prompts,
CLI diagnostics, and tool activity go to stderr. Redirect stdout to save replies
while keeping progress visible, for example:

```sh
node src/index.ts "Summarize this repository" > reply.txt
```

After each user turn, a concise usage summary is printed to stderr with the
configured model, request count, input, cached input, output, reasoning and total
tokens, and elapsed time. Interactive mode also prints cumulative session totals
after each turn. These figures come directly from the Agents SDK run usage and
are kept in memory only.

If a turn fails or is interrupted, its summary is marked `status=incomplete` and
`usage_status=partial`.
Interactive session summaries retain an `incomplete_turns` count so later totals
make missing usage visible.

If a completed response omits usage data or token breakdowns, its summary is
marked `usage_status=partial`, and session totals retain a count of responses
with missing usage.

Tool activity is logged one line per operation:

```text
READ src/index.ts
WRITE test/example.test.js
PATCH src/index.ts
EXEC  npm test
EXEC  custom PYTHON script
```

For long or multiline commands, the agent can provide a short display label.
Without a label, the CLI shows a shortened preview of the command’s first line.
The full command still runs unchanged. Commands always report their exit code
and elapsed time on stderr. Pass `--verbose` (or `-v`) before the mode or task
to also report file operations' outcomes and elapsed time:

```sh
npm run agent -- --verbose "Run the tests"
```

### Command lifecycle

Commands run non-interactively. Both command output streams are displayed live
on the CLI's stderr, alongside activity logs. The agent still receives the
command's stdout and stderr separately, along with its exit status.

Commands time out after two minutes by default;
the agent can set `timeoutMs` per command, up to ten minutes. A timeout returns
exit code `124` and any output captured so far. Stdout and stderr are each capped
at 10 MiB per command.

Ctrl+C (`SIGINT`) and `SIGTERM` cancel the current turn in either mode and exit
with status `130` or `143`, respectively. On Unix-like systems the CLI cleans up
the shell's process group on interruption, timeout, or shell exit. This does not
cover processes that deliberately leave that group. On Windows, cancellation
and timeouts stop the shell itself but may leave descendants running.

For targeted edits, the agent uses `apply_patch` with a file path and a
headerless V4A diff. Each `@@` hunk uses a leading space for context, `-` for
removals, and `+` for additions. If a hunk's context can't be matched, the patch
is rejected without changing the file. `write_file` is still available for new
files and full rewrites.

## Tests

Run `npm test`. The CLI tests use a local mock API and require no credentials.
