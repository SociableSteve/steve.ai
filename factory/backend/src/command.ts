import { spawn } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createEgressBroker } from './egress.ts';

export const defaultTimeoutMs = 120_000;
const maxBuffer = 10 * 1024 * 1024;
const processGroups = process.platform !== 'win32';
const commandPath = () => (process.env.PATH ?? '/usr/bin:/bin').split(':').filter(isAbsolute);

type CommandOptions = { cwd: string; timeoutMs: number; signal?: AbortSignal; input?: string; network?: boolean;
  npmCachePath?: string; npmCacheReadOnly?: boolean };
type CommandResult = { exitCode: number; stdout: string; stderr: string; error?: string; signal?: NodeJS.Signals };

function inside(root: string, candidate: string) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel));
}

// Bubblewrap brings up its private loopback itself, before dropping capabilities.
// Forward proxy bytes without interpreting HTTP in the untrusted namespace.
const proxyLauncher = String.raw`
const net = require('node:net'), cp = require('node:child_process');
const server = net.createServer(client => {
  const upstream = net.createConnection('/run/factory-egress.sock');
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.destroy());
  client.pipe(upstream).pipe(client);
});
server.listen(0, '127.0.0.1', () => {
  const proxy = 'http://127.0.0.1:' + server.address().port;
  const env = {...process.env, HTTP_PROXY:proxy, HTTPS_PROXY:proxy, http_proxy:proxy, https_proxy:proxy};
  const [program, ...args] = process.argv.slice(1);
  const child = cp.spawn(program, args, {stdio:'inherit', env});
  child.once('error', error => { console.error(error.message); process.exit(126); });
  child.once('exit', code => process.exit(code ?? 1));
});
`;

async function findBubblewrap() {
  for (const entry of commandPath()) {
    const executable = resolve(entry, 'bwrap');
    try { await access(executable, 1); return await realpath(executable); }
    catch { /* use the next trusted PATH entry */ }
  }
  throw new Error('Linux bubblewrap (bwrap) was not found on PATH');
}

async function sandboxArguments(cwd: string, argv: string[], egressSocket: string | undefined, etcPath: string, bubblewrap: string,
  npmCachePath?: string, npmCacheReadOnly = false) {
  const cwdPath = await realpath(cwd);
  const nodeExecutable = await realpath(process.execPath);
  const runtimeRoot = resolve(dirname(nodeExecutable), '..');
  const args = [
    '--clearenv', '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--new-session',
    '--ro-bind', '/usr', '/usr', '--dir', '/etc', '--dir', '/run',
  ];
  for (const path of ['/lib', '/lib64']) {
    try { await realpath(path); args.push('--ro-bind', path, path); }
    catch { /* optional system library path */ }
  }
  // Expose only non-secret runtime configuration; never mount the host's /etc,
  // which can contain SSH keys, service credentials, and machine-specific secrets.
  for (const name of ['passwd', 'group', 'hosts', 'nsswitch.conf', 'resolv.conf'])
    args.push('--ro-bind', resolve(etcPath, name), `/etc/${name}`);
  try {
    const certs = await realpath('/etc/ssl/certs');
    args.push('--dir', '/etc/ssl', '--ro-bind', certs, '/etc/ssl/certs');
  } catch { /* Node's bundled trust store remains available */ }
  try { await realpath('/etc/ld.so.cache'); args.push('--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache'); }
  catch { /* optional loader cache */ }
  const runtimeInUsr = inside('/usr', runtimeRoot);
  const runtimeBin = runtimeInUsr ? resolve(runtimeRoot, 'bin') : '/runtime/bin';
  if (!runtimeInUsr) args.push('--ro-bind', runtimeRoot, '/runtime');
  // A repository can itself test an isolated runner. Expose only the selected
  // executable for a non-system installation, not its host install directory.
  if (!inside('/usr', bubblewrap)) args.push('--ro-bind', bubblewrap, '/sandbox-bin/bwrap');
  args.push('--symlink', '/usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--dir', '/workspace', '--bind', cwdPath, '/workspace');
  if (npmCachePath) {
    const cache = await realpath(npmCachePath);
    args.push(npmCacheReadOnly ? '--ro-bind' : '--bind', cache, '/qa-npm-cache');
  }

  // Project code gets source files, not Git metadata, refs, hooks, credentials,
  // or object data from another mission.
  args.push('--ro-bind', '/dev/null', '/workspace/.git');
  if (egressSocket) args.push('--ro-bind', egressSocket, '/run/factory-egress.sock');
  args.push('--chdir', '/workspace', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'PATH', `${runtimeBin}:/usr/bin:/bin:/sandbox-bin`, '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'CI', 'true', '--setenv', 'npm_config_cache', npmCachePath ? '/qa-npm-cache' : '/tmp/npm-cache', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null', '--setenv', 'GIT_OPTIONAL_LOCKS', '0', '--setenv', 'HUSKY', '0');
  args.push('--', ...(egressSocket ? [runtimeBin + '/node', '-e', proxyLauncher, '--', ...argv] : argv));
  return args;
}

/** Execute a project command in a filesystem and process namespace, without host credentials or writable Git metadata. */
export async function runCommand(command: string | string[], { cwd, timeoutMs, signal, input, network = true,
  npmCachePath, npmCacheReadOnly = false }: CommandOptions): Promise<CommandResult> {
  if (signal?.aborted) return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' };
  const argv = typeof command === 'string' ? ['/bin/sh', '-c', command] : command;
  if (!argv[0]?.trim() || argv.some((arg) => arg.includes('\0')) || (typeof command === 'string' && !command.trim())) return { exitCode: 1, stdout: '', stderr: '', error: 'Command must not be empty' };
  if (process.platform !== 'linux') return { exitCode: 1, stdout: '', stderr: '', error: 'Engineering commands require Linux bubblewrap (bwrap) isolation' };
  const bubblewrap = await findBubblewrap().catch(() => undefined);
  if (!bubblewrap) return { exitCode: 126, stdout: '', stderr: '', error: 'Linux bubblewrap (bwrap) was not found on PATH' };
  const broker = await createEgressBroker(network);
  let args: string[];
  try { args = await sandboxArguments(cwd, argv, network ? broker.socketPath : undefined, broker.etcPath, bubblewrap, npmCachePath, npmCacheReadOnly); }
  catch (error) { await broker.close(); throw error; }
  if (signal?.aborted) { await broker.close(); return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' }; }
  return new Promise((resolvePromise) => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' };
    const child = spawn(bubblewrap, args, { cwd, shell: false, detached: processGroups,
      stdio: ['pipe', 'pipe', 'pipe'], env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let failure: { exitCode: number; error: string } | undefined;
    const kill = () => {
      if (child.pid === undefined) { child.once('spawn', kill); return; }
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
    child.stdin.on('error', () => { /* child exited without consuming input */ });
    child.stdin.end(input);
    child.once('error', (error) => { failure ??= { exitCode: 1, error: error.message }; });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void broker.close().catch(() => { failure ??= { exitCode: 1, error: 'Could not clean up the sandbox runtime' }; }).then(() => {
        resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(stdout, stdoutSize).toString('utf8'),
          stderr: Buffer.concat(stderr, stderrSize).toString('utf8'), ...(exitSignal ? { signal: exitSignal } : {}), ...failure });
      });
    });
  });
}
