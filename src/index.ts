import { Agent, MemorySession, Runner, tool } from '@openai/agents';
import { applyDiff } from '@openai/agents/utils';
import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { defaultTimeoutMs, runCommand } from './command.ts';

const cwd = process.cwd();
let verbose = false;
let fileMutationQueue = Promise.resolve();
const modelName = process.env.OPENAI_MODEL ?? 'gpt-6.2-sol';

type UsageTotals = {
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  elapsedMs: number;
  incompleteTurns: number;
  missingUsageResponses: number;
};

function sumDetail(details: unknown, key: string): number {
  if (Array.isArray(details)) return details.reduce((total, item) => total + sumDetail(item, key), 0);
  if (details && typeof details === 'object') {
    const value = (details as Record<string, unknown>)[key];
    return typeof value === 'number' ? value : 0;
  }
  return 0;
}

function countMissingUsageResponses(responses: { rawUsage?: Record<string, unknown> }[]) {
  return responses.filter(({ rawUsage }) =>
    !rawUsage ||
    ['input_tokens', 'output_tokens', 'total_tokens'].some((key) => typeof rawUsage[key] !== 'number') ||
    !hasNumericDetail(rawUsage.input_tokens_details, 'cached_tokens') ||
    !hasNumericDetail(rawUsage.output_tokens_details, 'reasoning_tokens'),
  ).length;
}

function hasNumericDetail(details: unknown, key: string) {
  return Boolean(details && typeof details === 'object' && !Array.isArray(details) &&
    typeof (details as Record<string, unknown>)[key] === 'number');
}

function reportUsage(usage: {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  inputTokensDetails: unknown;
  outputTokensDetails: unknown;
}, elapsedMs: number, finished: boolean, missingUsageResponses: number, session?: UsageTotals) {
  const turn: UsageTotals = {
    requests: usage.requests,
    inputTokens: usage.inputTokens,
    cachedInputTokens: sumDetail(usage.inputTokensDetails, 'cached_tokens'),
    outputTokens: usage.outputTokens,
    reasoningTokens: sumDetail(usage.outputTokensDetails, 'reasoning_tokens'),
    totalTokens: usage.totalTokens,
    elapsedMs,
    incompleteTurns: finished ? 0 : 1,
    missingUsageResponses,
  };
  const format = (totals: UsageTotals) =>
    `requests=${totals.requests} input_tokens=${totals.inputTokens} cached_input_tokens=${totals.cachedInputTokens} ` +
    `output_tokens=${totals.outputTokens} reasoning_tokens=${totals.reasoningTokens} ` +
    `total_tokens=${totals.totalTokens} elapsed=${totals.elapsedMs}ms`;

  const usageStatus = finished && missingUsageResponses === 0 ? 'complete' : 'partial';
  console.error(`Usage — model=${modelName} ${format(turn)} status=${finished ? 'complete' : 'incomplete'} usage_status=${usageStatus}`);
  if (session) {
    for (const key of Object.keys(turn) as (keyof UsageTotals)[]) session[key] += turn[key];
    const sessionUsageStatus = session.incompleteTurns === 0 && session.missingUsageResponses === 0
      ? 'complete'
      : 'partial';
    console.error(`Session usage — model=${modelName} ${format(session)} incomplete_turns=${session.incompleteTurns} ` +
      `missing_usage_responses=${session.missingUsageResponses} usage_status=${sessionUsageStatus}`);
  }
}

async function serializeFileMutation<T>(mutation: (checkCancelled: () => void) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = fileMutationQueue;
  let release!: () => void;
  fileMutationQueue = new Promise((resolve) => { release = resolve; });
  await previous;
  try {
    const checkCancelled = () => {
      if (signal?.aborted) throw new Error('File mutation cancelled');
    };
    checkCancelled();
    return await mutation(checkCancelled);
  } finally {
    release();
  }
}

async function observe<T>(label: string, operation: () => Promise<T>, describe?: (result: T) => string) {
  console.error(label);
  const start = performance.now();
  let outcome = 'FAILED';
  try {
    const result = await operation();
    outcome = describe?.(result) ?? 'OK';
    return result;
  } finally {
    if (verbose || describe) {
      console.error(`${label} — ${singleLine(outcome)} (${Math.round(performance.now() - start)} ms)`);
    }
  }
}

function singleLine(value: string) {
  // Keep filenames and command previews on one line, even with control characters.
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function execPreview(value: string, summary?: string) {
  const [firstLine, rest] = value.trim().split(/[\r\n\u2028\u2029]/, 2);
  const preview = [...singleLine(firstLine.trimEnd())];
  const limit = 74; // Leave room for "EXEC  " on an 80-character line.
  if (rest === undefined && preview.length <= limit) return preview.join('');
  const label = summary?.trim();
  return label ? execPreview(label) : `${preview.slice(0, limit - 1).join('')}…`;
}

const readFileTool = tool({
  name: 'read_file',
  description: 'Read the contents of a file.',
  parameters: z.object({
    path: z.string(),
  }),
  execute: ({ path }) => observe(`READ ${singleLine(path)}`, () => readFile(resolve(cwd, path), 'utf-8')),
});

const writeFileTool = tool({
  name: 'write_file',
  description: 'Create or overwrite a file.',
  parameters: z.object({
    path: z.string(),
    content: z.string(),
  }),
  execute: ({ path, content }, _context, details) => observe(`WRITE ${singleLine(path)}`, () => serializeFileMutation(async (checkCancelled) => {
    const target = resolve(cwd, path);

    await mkdir(dirname(target), { recursive: true });
    checkCancelled();
    await writeFile(target, content, 'utf-8');

    return `Written: ${path}`;
  }, details?.signal)),
});

const applyPatchTool = tool({
  name: 'apply_patch',
  description: 'Edit an existing UTF-8 text file without sending its full contents.',
  parameters: z.object({
    path: z.string().describe('File path, relative to the working directory or absolute.'),
    diff: z.string().describe(
      'Headerless V4A diff for this file. Start each hunk with @@ or @@ <anchor text>. ' +
      'Prefix context lines with a space, removed lines with -, and added lines with +. ' +
      'Omit file headers and Begin/End Patch markers.',
    ),
  }),
  execute: ({ path, diff }, _context, details) => observe(`PATCH ${singleLine(path)}`, () => serializeFileMutation(async (checkCancelled) => {
    const lines = diff.replace(/\r?\n$/, '').split(/\r?\n/);
    // applyDiff accepts section terminators; reject wrappers or other file sections
    // so that a tool call can't silently apply only part of its input.
    if (!lines.some((line) => /^[+-]/.test(line)) || lines.some((line, index) =>
      !/^(?:[ +\-]|@@(?: |$)|$)/.test(line) &&
      !(line === '*** End of File' && index === lines.length - 1)
    )) {
      throw new Error('Expected a headerless V4A diff with at least one addition or removal.');
    }

    const target = resolve(cwd, path);
    const original = await readFile(target);
    if (!isUtf8(original) || original.includes(0)) {
      throw new Error('Only UTF-8 text files can be patched.');
    }
    const updated = applyDiff(original.toString('utf-8'), diff);
    checkCancelled();
    await writeFile(target, updated, 'utf-8');
    return `Patched: ${path}`;
  }, details?.signal)),
  errorFunction: (_context, error) =>
    `Patch failed: ${error instanceof Error ? error.message : String(error)}`,
});

const executeCommandTool = tool({
  name: 'execute_command',
  description: 'Execute a shell command and return its output.',
  parameters: z.object({
    command: z.string(),
    summary: z.string().optional().describe(
      'Short progress label for a long or multiline command, e.g. "custom PYTHON script". ' +
      'Use null for short commands.',
    ),
    timeoutMs: z.number().int().min(1).max(600_000).optional().describe(
      'Command timeout in milliseconds. Use null for the default (120000). Maximum: 600000.',
    ),
  }),
  execute: ({ command, summary, timeoutMs }, _context, details) => observe(
    `EXEC  ${execPreview(command, summary)}`,
    async () => {
      let needsNewline = false;
      try {
        return await runCommand(command, {
          cwd,
          timeoutMs: timeoutMs ?? defaultTimeoutMs,
          signal: details?.signal,
          // Keep the CLI's stdout reserved for the agent's reply.
          onOutput: (chunk) => {
            process.stderr.write(chunk);
            needsNewline = chunk[chunk.length - 1] !== 0x0a;
          },
        });
      } finally {
        if (needsNewline) process.stderr.write('\n');
      }
    },
    ({ exitCode, error, signal }) => {
      const detail = error ?? (signal && `signal ${signal}`);
      return `exit ${exitCode}${detail ? `: ${detail}` : ''}`;
    },
  ),
});

const agent = new Agent({
  name: 'Engineer',
  model: modelName,
  instructions: `
You are an autonomous software engineer.

Your objective is to implement the user's requested changes
in the current repository.

- Explore the existing codebase before making changes.
- Follow existing conventions.
- Prefer apply_patch for targeted edits to existing files. Group edits to the same file into one patch.
- Use write_file for new files or full rewrites.
- Prefer simple, maintainable solutions.
- Make reasonable assumptions where appropriate.
- Implement functionality rather than merely proposing it.
- Run relevant tests and builds.
- Investigate and correct failures.
- Continue working until the requested outcome is achieved.
- Avoid introducing unnecessary abstractions or infrastructure.
- Report what you changed and how you verified it.

Your working directory is ${cwd}.
  `,
  tools: [
    readFileTool,
    writeFileTool,
    applyPatchTool,
    executeCommandTool,
  ],
});

const runner = new Runner({ modelSettings: { preserveRawUsage: true } });

async function streamReply(
  message: string,
  options: { session?: MemorySession; signal?: AbortSignal; sessionUsage?: UsageTotals } = {},
) {
  const startedAt = performance.now();
  const result = await runner.run(agent, message, {
    ...options,
    maxTurns: 100,
    stream: true,
  });

  let wroteText = false;
  let finished = false;
  try {
    for await (const delta of result.toTextStream()) {
      if (!options.signal?.aborted) {
        process.stdout.write(delta);
        wroteText = true;
      }
    }
    await result.completed;
    finished = !options.signal?.aborted;
  } finally {
    if (wroteText || finished) process.stdout.write('\n');
    reportUsage(
      result.runContext.usage,
      Math.round(performance.now() - startedAt),
      finished,
      countMissingUsageResponses(result.rawResponses),
      options.sessionUsage,
    );
  }
}

async function converse(signal: AbortSignal, interrupt: () => void) {
  const terminal = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const input = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal,
    prompt: 'You> ',
    crlfDelay: Infinity,
  });
  const session = new MemorySession();
  const sessionUsage: UsageTotals = {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    elapsedMs: 0,
    incompleteTurns: 0,
    missingUsageResponses: 0,
  };
  let closed = false;

  input.once('close', () => {
    closed = true;
  });
  const closeInput = () => input.close();
  input.on('SIGINT', interrupt);
  signal.addEventListener('abort', closeInput, { once: true });

  try {
    if (terminal) {
      console.error('Interactive mode. Type /exit or /quit to leave.');
      input.prompt();
    }

    for await (const line of input) {
      const message = line.trim();
      if (signal.aborted || message === '/exit' || message === '/quit') break;

      if (message) {
        try {
          await streamReply(line, { session, signal, sessionUsage });
        } catch (error) {
          if (signal.aborted) break;
          console.error(error);
        }
      }

      if (terminal && !closed) input.prompt();
    }
  } finally {
    signal.removeEventListener('abort', closeInput);
    input.close();
  }
}

async function main() {
  const usage = 'Usage: npm run agent -- [--verbose] [--interactive | "<task>"]';
  const args = process.argv.slice(2);
  while (args[0] === '--verbose' || args[0] === '-v') {
    verbose = true;
    args.shift();
  }
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  const stop = (exitCode: number) => {
    if (signal.aborted) return;
    process.exitCode = exitCode;
    controller.abort();
  };
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    if (args.length === 0 || (args.length === 1 && ['--interactive', '-i'].includes(args[0]))) {
      await converse(signal, interrupt);
      return;
    }

    const task = args.join(' ');
    if (!task) {
      console.error(usage);
      process.exitCode = 1;
      return;
    }

    await streamReply(task, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
