import { spawn } from 'node:child_process';

export const defaultTimeoutMs = 120_000;
const maxBuffer = 10 * 1024 * 1024;
const processGroups = process.platform !== 'win32';
const secretEnvironmentKey = /(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD|SECRET|CREDENTIAL|PRIVATE_KEY|NPM_CONFIG_TOKEN|^GH_TOKEN$|^GITHUB_TOKEN$|^SSH_AUTH_SOCK$|^GIT_ASKPASS$)/i;

type CommandOptions = { cwd: string; timeoutMs: number; signal?: AbortSignal };
type CommandResult = { exitCode: number; stdout: string; stderr: string; error?: string; signal?: NodeJS.Signals };

/** Execute a single engineering command in its assigned worktree. */
export function runCommand(command: string, { cwd, timeoutMs, signal }: CommandOptions): Promise<CommandResult> {
  if (signal?.aborted) return Promise.resolve({ exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' });
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !secretEnvironmentKey.test(key))) as NodeJS.ProcessEnv;
    const child = spawn(command, { cwd, shell: true, detached: processGroups, stdio: ['ignore', 'pipe', 'pipe'], env });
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
      resolve({ exitCode: code ?? 1, stdout: Buffer.concat(stdout, stdoutSize).toString('utf8'),
        stderr: Buffer.concat(stderr, stderrSize).toString('utf8'), ...(exitSignal ? { signal: exitSignal } : {}), ...failure });
    });
  });
}
