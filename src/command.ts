import { spawn } from 'node:child_process';

export const defaultTimeoutMs = 120_000;
const maxBuffer = 10 * 1024 * 1024;
const useProcessGroup = process.platform !== 'win32';

type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
  signal?: NodeJS.Signals;
};

type CommandOptions = {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onOutput?: (chunk: Buffer) => void;
};

export async function runCommand(
  command: string,
  { cwd, timeoutMs, signal, onOutput }: CommandOptions,
): Promise<CommandResult> {
  if (signal?.aborted) {
    return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' };
  }

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: useProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    function kill() {
      if (child.pid === undefined) return;
      try {
        if (useProcessGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
    }

    let failure: { exitCode: number; error: string } | undefined;
    function stop(exitCode: number, error: string) {
      if (failure) return;
      failure = { exitCode, error };
      kill();
      // A descendant that left the process group may still have a pipe open.
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const abort = () => stop(130, 'Command interrupted');
    const timer = setTimeout(() => stop(124, `Command timed out after ${timeoutMs} ms`), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });

    function capture(stream: typeof child.stdout, name: string) {
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on('data', (chunk: Buffer) => {
        if (failure) return;
        const remaining = maxBuffer - size;
        const captured = chunk.subarray(0, remaining);
        if (captured.length > 0) {
          chunks.push(captured);
          size += captured.length;
          onOutput?.(captured);
        }
        if (chunk.length > remaining) stop(1, `${name} exceeded 10 MiB`);
      });
      return () => Buffer.concat(chunks, size).toString('utf8');
    }
    const stdout = capture(child.stdout, 'stdout');
    const stderr = capture(child.stderr, 'stderr');
    child.on('error', (error) => { failure ??= { exitCode: 1, error: error.message }; });
    // A background job can keep stdout/stderr open after the shell exits.
    if (useProcessGroup) child.once('exit', () => { if (!failure) kill(); });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({
        exitCode: code ?? 1,
        stdout: stdout(),
        stderr: stderr(),
        ...(exitSignal ? { signal: exitSignal } : {}),
        ...failure,
      });
    });
  });
}
