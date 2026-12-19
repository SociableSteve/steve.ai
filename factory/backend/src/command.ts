import { spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const defaultTimeoutMs = 120_000;
const maxBuffer = 10 * 1024 * 1024;
const processGroups = process.platform !== 'win32';

type CommandOptions = { cwd: string; timeoutMs: number; signal?: AbortSignal };
type CommandResult = { exitCode: number; stdout: string; stderr: string; error?: string; signal?: NodeJS.Signals };

/** Best-effort argv recognition used only to classify verification evidence, never to authorize execution. */
export function parseEngineeringCommand(input: string): string[] {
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
    } else if (';|&`$<>\\'.includes(char)) {
      throw new Error('Not a single command');
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) throw new Error('Not a single command');
  if (started) tokens.push(token);
  return tokens;
}

function packageManagerCommand(args: string[]): string | undefined {
  // Skip supported package-manager options and their values before the script name.
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') return args[index + 1];
    if (arg === '--prefix' || arg === '--cwd' || arg === '-C' || arg === '-c') { index++; continue; }
    if (arg.startsWith('--prefix=') || arg.startsWith('--cwd=')) continue;
    if (arg.startsWith('-')) continue;
    if (arg === 'run') return args[index + 1];
    return arg;
  }
  return undefined;
}

export function isVerificationCommand(argv: string[]): boolean {
  const [program, ...args] = argv;
  if (['npm', 'pnpm', 'yarn', 'bun', 'npx'].includes(program))
    return /^(?:test|build|typecheck|lint|check|verify)$/.test(packageManagerCommand(args) ?? '');
  if (program === 'node') return args.includes('--test');
  if (program === 'tsc') return args.includes('--noEmit');
  return false;
}

async function gitMetadata(cwd: string) {
  try {
    const pointerPath = resolve(cwd, '.git');
    const pointerStat = await stat(pointerPath);
    let gitDir: string;
    if (pointerStat.isDirectory()) gitDir = await realpath(pointerPath);
    else {
      const pointer = await readFile(pointerPath, 'utf8');
      const gitDirValue = pointer.match(/^gitdir:\s*(.+)\s*$/m)?.[1];
      if (!gitDirValue) return undefined;
      gitDir = await realpath(resolve(cwd, gitDirValue));
    }
    let commonDir = gitDir;
    try {
      const common = (await readFile(resolve(gitDir, 'commondir'), 'utf8')).trim();
      commonDir = await realpath(resolve(gitDir, common));
    } catch { /* ordinary repositories use one Git directory */ }
    return { gitDir, commonDir, pointer: pointerPath, pointerFile: !pointerStat.isDirectory() };
  } catch {
    return undefined;
  }
}

function inside(root: string, candidate: string) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel));
}

async function sandboxArguments(cwd: string, command: string) {
  const cwdPath = await realpath(cwd);
  const nodeExecutable = await realpath(process.execPath);
  const runtimeRoot = resolve(dirname(nodeExecutable), '..');
  const args = [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session',
    '--ro-bind', '/usr', '/usr',
  ];
  for (const path of ['/usr/local', '/etc', '/lib', '/lib64', '/opt']) {
    try { await realpath(path); args.push('--ro-bind', path, path); }
    catch { /* optional system path */ }
  }
  try {
    const resolver = await realpath('/etc/resolv.conf');
    if (!['/usr', '/usr/local', '/etc', '/lib', '/lib64', '/opt'].some((path) => inside(path, resolver))) {
      const parents: string[] = [];
      let parent = dirname(resolver);
      while (parent !== '/') { parents.unshift(parent); parent = dirname(parent); }
      for (const path of parents) args.push('--dir', path);
      args.push('--ro-bind', resolver, resolver);
    }
  } catch { /* local resolver configuration is optional for offline commands */ }
  const runtimeInSystem = ['/usr', '/usr/local', '/opt'].some((path) => inside(path, runtimeRoot));
  const runtimeBin = runtimeInSystem ? resolve(runtimeRoot, 'bin') : '/runtime/bin';
  if (!runtimeInSystem) args.push('--ro-bind', runtimeRoot, '/runtime');
  args.push('--symlink', '/usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--dir', '/workspace', '--bind', cwdPath, '/workspace');

  const metadata = await gitMetadata(cwdPath);
  if (metadata) {
    // Preserve Git's native worktree layout while exposing only its metadata as read-only.
    args.push('--ro-bind', metadata.pointer, '/workspace/.git');
    if (metadata.pointerFile) {
      const parents: string[] = [];
      let parent = metadata.commonDir;
      while (parent !== '/') { parents.unshift(parent); parent = dirname(parent); }
      for (const path of parents) args.push('--dir', path);
      args.push('--ro-bind', metadata.commonDir, metadata.commonDir);
      if (metadata.gitDir !== metadata.commonDir) args.push('--ro-bind', metadata.gitDir, metadata.gitDir);
    }
  }
  args.push('--chdir', '/workspace', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'PATH', `${runtimeBin}:/usr/local/bin:/usr/bin:/bin`, '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'CI', 'true', '--setenv', 'npm_config_cache', '/tmp/npm-cache', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null', '--setenv', 'GIT_OPTIONAL_LOCKS', '0', '--setenv', 'HUSKY', '0');
  args.push('--', '/bin/sh', '-c', command);
  return args;
}

/** Execute a project command in a filesystem and process namespace, without host credentials or writable Git metadata. */
export async function runCommand(command: string, { cwd, timeoutMs, signal }: CommandOptions): Promise<CommandResult> {
  if (signal?.aborted) return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' };
  if (!command.trim()) return { exitCode: 1, stdout: '', stderr: '', error: 'Command must not be empty' };
  if (process.platform !== 'linux') return { exitCode: 1, stdout: '', stderr: '', error: 'Engineering commands require Linux bubblewrap (bwrap) isolation' };
  const args = await sandboxArguments(cwd, command);
  if (signal?.aborted) return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' };
  return new Promise((resolvePromise) => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' };
    const child = spawn('bwrap', args, { cwd, shell: false, detached: processGroups, stdio: ['ignore', 'pipe', 'pipe'], env });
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
    if (signal?.aborted) abort();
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
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(stdout, stdoutSize).toString('utf8'),
        stderr: Buffer.concat(stderr, stderrSize).toString('utf8'), ...(exitSignal ? { signal: exitSignal } : {}), ...failure });
    });
  });
}
