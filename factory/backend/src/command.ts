import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const defaultTimeoutMs = 120_000;
const maxBuffer = 10 * 1024 * 1024;
const processGroups = process.platform !== 'win32';
const allowedPrograms = new Set(['npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'tsc', 'ls', 'cat', 'grep']);

type CommandOptions = { cwd: string; timeoutMs: number; signal?: AbortSignal };
type CommandResult = { exitCode: number; stdout: string; stderr: string; error?: string; signal?: NodeJS.Signals };

/** Tokenize the deliberately small, shell-free command syntax accepted by engineering tools. */
export function parseEngineeringCommand(input: string): string[] {
  if (/[\n\r;|&`$<>\\~]/.test(input)) throw new Error('Shell operators, expansions, and escapes are not available');
  const tokens: string[] = [];
  let token = '';
  let quote: "'" | '"' | undefined;
  let started = false;
  for (const char of input) {
    if (quote) {
      if (char === quote) quote = undefined;
      else token += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) { tokens.push(token); token = ''; started = false; }
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) throw new Error('Unterminated quoted command argument');
  if (started) tokens.push(token);
  if (!tokens.length) throw new Error('Command must not be empty');
  const [program, ...args] = tokens;
  if (program.includes('/') || program.includes('\\') || !allowedPrograms.has(program))
    throw new Error('Only approved project tools may be executed directly; launchers and arbitrary executables are blocked');
  if (program === 'node' && args.some((arg) => /^-(?:e|p|c)$/.test(arg)))
    throw new Error('Inline code execution is not available');
  return tokens;
}

export function isVerificationCommand(argv: string[]): boolean {
  const [program, ...args] = argv;
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(program)) {
    return args.some((arg, index) => /^(?:test|build|typecheck|lint|check|verify)$/.test(arg) &&
      (index === 0 || args[index - 1] === 'run'));
  }
  if (program === 'node') return args.includes('--test');
  if (program === 'tsc') return args.includes('--noEmit');
  return false;
}

async function assertCommandPathsAreScoped(argv: string[], cwd: string) {
  const cwdPath = await realpath(cwd);
  const [program, ...args] = argv;
  let pathArgs: string[] = [];
  if (program === 'cat' || program === 'ls') pathArgs = args.filter((arg) => arg !== '--' && !arg.startsWith('-'));
  if (program === 'grep') {
    const positional = args.filter((arg) => arg !== '--' && !arg.startsWith('-'));
    pathArgs = positional.slice(1);
  }
  const root = cwdPath;
  for (const input of pathArgs) {
    if (isAbsolute(input)) throw new Error('Commands may not access paths outside the assigned worktree');
    const canonical = await realpath(resolve(root, input));
    const rel = relative(root, canonical);
    if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel))
      throw new Error('Commands may not access paths outside the assigned worktree');
  }
}

/** Execute parsed argv directly, without invoking a shell. */
export async function runCommand(argv: string[], { cwd, timeoutMs, signal }: CommandOptions): Promise<CommandResult> {
  if (signal?.aborted) return Promise.resolve({ exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' });
  if (!argv.length || !argv[0]) return Promise.resolve({ exitCode: 1, stdout: '', stderr: '', error: 'Command must not be empty' });
  if (['cat', 'ls', 'grep'].includes(argv[0])) await assertCommandPathsAreScoped(argv, cwd);
  if (process.platform !== 'linux') return Promise.resolve({ exitCode: 1, stdout: '', stderr: '', error: 'Engineering commands require Linux bubblewrap (bwrap) isolation' });
  const cwdPath = await realpath(cwd);
  const [program, ...args] = argv;
  const nodeExecutable = await realpath(process.execPath);
  const runtimeRoot = resolve(dirname(nodeExecutable), '..');
  const libraryDirectories: string[] = [];
  for (const directory of ['/lib', '/lib64']) {
    try { await realpath(directory); libraryDirectories.push(directory); }
    catch { /* some Linux distributions have no separate library directory */ }
  }
  if (signal?.aborted) return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' };
  return new Promise((resolvePromise) => {
    const relativeToUsr = relative('/usr', runtimeRoot);
    const runtimeIsSystem = relativeToUsr === '' ||
      (relativeToUsr !== '..' && !relativeToUsr.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(relativeToUsr));
    const runtimeBin = runtimeIsSystem ? resolve(runtimeRoot, 'bin') : '/runtime/bin';
    const commandPath = `${runtimeBin}:/usr/local/bin:/usr/bin`;
    const env: NodeJS.ProcessEnv = { HOME: '/tmp', PATH: commandPath, TMPDIR: '/tmp', LANG: 'C.UTF-8',
      npm_config_cache: '/tmp/npm-cache', GH_CONFIG_DIR: '/tmp/gh', GIT_CONFIG_GLOBAL: '/dev/null', CI: 'true' };
    const sandboxArgs = ['--die-with-parent', '--unshare-all', '--new-session', '--ro-bind', '/usr', '/usr', '--symlink', '/usr/bin', '/bin'];
    if (!runtimeIsSystem) sandboxArgs.push('--ro-bind', runtimeRoot, '/runtime');
    for (const libraryDirectory of libraryDirectories) sandboxArgs.push('--ro-bind', libraryDirectory, libraryDirectory);
    sandboxArgs.push(
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/workspace', '--bind', cwdPath, '/workspace', '--chdir', '/workspace',
      '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', commandPath,
      '--setenv', 'npm_config_cache', '/tmp/npm-cache', '--', program, ...args);
    const child = spawn('bwrap', sandboxArgs, { cwd: cwdPath, shell: false, detached: processGroups, stdio: ['ignore', 'pipe', 'pipe'], env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let failure: { exitCode: number; error: string } | undefined;
    const kill = () => {
      if (child.pid === undefined) return;
      try { process.kill(processGroups ? -child.pid : child.pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
    };
    const stop = (exitCode: number, message: string) => {
      if (failure) return;
      failure = { exitCode, error: message };
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const abort = () => stop(130, 'Command interrupted');
    const timer = setTimeout(() => stop(124, `Command timed out after ${timeoutMs} ms`), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    const capture = (stream: typeof child.stdout, target: Buffer[], name: string) => {
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        if (failure) return;
        const remaining = maxBuffer - size;
        const accepted = chunk.subarray(0, remaining);
        if (accepted.length) { target.push(accepted); size += accepted.length; }
        if (chunk.length > remaining) stop(1, `${name} exceeded 10 MiB`);
        if (name === 'stdout') stdoutSize = size;
        else stderrSize = size;
      });
    };
    capture(child.stdout, stdout, 'stdout');
    capture(child.stderr, stderr, 'stderr');
    child.once('error', (error) => { failure ??= { exitCode: 1, error: error.message }; });
    if (processGroups) child.once('exit', () => { if (!failure) kill(); });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(stdout, stdoutSize).toString('utf8'),
        stderr: Buffer.concat(stderr, stderrSize).toString('utf8'), ...(exitSignal ? { signal: exitSignal } : {}), ...failure });
    });
  });
}
