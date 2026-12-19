import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createEgressBroker } from './egress.ts';

export const defaultTimeoutMs = 120_000;
const maxBuffer = 10 * 1024 * 1024;
const processGroups = process.platform !== 'win32';

type CommandOptions = { cwd: string; timeoutMs: number; signal?: AbortSignal; input?: string; network?: boolean };
type CommandResult = { exitCode: number; stdout: string; stderr: string; error?: string; signal?: NodeJS.Signals };

/** Best-effort argv recognition used only to classify verification evidence, never to authorize execution. */
export function parseEngineeringCommand(input: string): string[] {
  // Newlines are shell command separators even though the tokenizer otherwise treats
  // whitespace uniformly. Never let a later command inherit verification evidence.
  if (/[\r\n\0]/.test(input)) throw new Error('Not a single command');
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
  const valuedOptions = new Set(['--prefix', '--cwd', '-C', '--dir', '--filter', '--workspace', '-w']);
  const booleanOptions = new Set(['--silent', '--quiet', '--verbose', '--color', '--no-color', '--offline', '--workspaces']);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (valuedOptions.has(arg)) { if (!args[index + 1]) return undefined; index++; continue; }
    if (booleanOptions.has(arg) || /^--(?:prefix|cwd|dir|filter|workspace)=.+$/.test(arg)) continue;
    if (arg.startsWith('-')) return undefined;
    if (arg === 'run' || arg === 'run-script') return args[index + 1];
    return arg;
  }
  return undefined;
}

export function isVerificationCommand(argv: string[]): boolean {
  const [program, ...args] = argv;
  if (args.some((arg) => ['--version', '-v', '--help', '-h'].includes(arg))) return false;
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(program))
    return /^(?:test|build|typecheck|lint|check|verify)$/.test(packageManagerCommand(args) ?? '');
  if (program === 'node') return args.includes('--test');
  if (program === 'tsc') return args.includes('--noEmit');
  return false;
}

function inside(root: string, candidate: string) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel));
}

const isolatedCommandRunner = String.raw`
const net=require('node:net'),cp=require('node:child_process');
const command=process.argv[1],egressSocket=process.argv[2];
function runProjectCommand(env=process.env){
  const child=cp.spawn('/bin/sh',['-c',command],{stdio:'inherit',env});
  child.once('error',error=>{console.error(error.message);process.exit(1)});
  child.once('exit',code=>process.exit(code??1));
}
if(!egressSocket)runProjectCommand();
else {
const up=cp.spawnSync('/usr/sbin/ip',['link','set','lo','up'],{stdio:'ignore'});
if(up.error||up.status!==0){console.error('Isolated outbound networking requires iproute2 and network-namespace loopback capability');process.exit(126)}
const clients=new Set();
const server=net.createServer(client=>{
  clients.add(client);client.on('close',()=>clients.delete(client));
  client.once('data',chunk=>{
    const end=chunk.indexOf('\r\n\r\n');
    const head=(end<0?chunk:chunk.subarray(0,end)).toString('latin1');
    const match=/^CONNECT ([^\s]+) HTTP\/1\.[01]/i.exec(head);
    if(!match){client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return}
    const tunnel=net.createConnection('/run/factory-egress.sock');
    let response='';
    tunnel.once('connect',()=>tunnel.write('CONNECT '+match[1]+'\n'));
    tunnel.once('data',function ready(data){
      response+=data.toString('utf8');const newline=response.indexOf('\n');
      if(newline<0)return;
      tunnel.off('data',ready);
      if(response.slice(0,newline)!=='OK'){client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');tunnel.destroy();return}
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest=chunk.subarray(end+4);if(rest.length)tunnel.write(rest);
      const extra=data.subarray(Buffer.byteLength(response.slice(0,newline+1)));if(extra.length)client.write(extra);
      client.pipe(tunnel);tunnel.pipe(client);
    });
    tunnel.on('error',()=>client.destroy());client.on('close',()=>tunnel.destroy());
  });
});
server.listen(3128,'127.0.0.1',()=>{
  const proxy='http://127.0.0.1:3128';
  const env={...process.env,HTTP_PROXY:proxy,HTTPS_PROXY:proxy,http_proxy:proxy,https_proxy:proxy,
    ALL_PROXY:proxy,all_proxy:proxy,NO_PROXY:'',no_proxy:''};
  const child=cp.spawn('/bin/sh',['-c',command],{stdio:'inherit',env});
  child.once('error',error=>{console.error(error.message);process.exitCode=1;for(const client of clients)client.destroy();server.close()});
  child.once('exit',code=>{process.exitCode=code??1;for(const client of clients)client.destroy();server.close()});
});
}
`;

async function sandboxArguments(cwd: string, command: string, egressSocket: string | undefined, etcPath: string) {
  const cwdPath = await realpath(cwd);
  const nodeExecutable = await realpath(process.execPath);
  const runtimeRoot = resolve(dirname(nodeExecutable), '..');
  const args = [
    '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--new-session',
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
  args.push('--symlink', '/usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--dir', '/workspace', '--bind', cwdPath, '/workspace');

  // Project code gets source files, not Git metadata, refs, hooks, credentials,
  // or object data from another mission.
  args.push('--ro-bind', '/dev/null', '/workspace/.git');
  if (egressSocket) args.push('--ro-bind', egressSocket, '/run/factory-egress.sock');
  args.push('--chdir', '/workspace', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'PATH', `${runtimeBin}:/usr/bin:/bin`, '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'CI', 'true', '--setenv', 'npm_config_cache', '/tmp/npm-cache', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null', '--setenv', 'GIT_OPTIONAL_LOCKS', '0', '--setenv', 'HUSKY', '0');
  args.push('--', runtimeBin + '/node', '-e', isolatedCommandRunner, command, egressSocket ?? '');
  return args;
}

/** Execute a project command in a filesystem and process namespace, without host credentials or writable Git metadata. */
export async function runCommand(command: string, { cwd, timeoutMs, signal, input, network = true }: CommandOptions): Promise<CommandResult> {
  if (signal?.aborted) return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' };
  if (!command.trim()) return { exitCode: 1, stdout: '', stderr: '', error: 'Command must not be empty' };
  if (process.platform !== 'linux') return { exitCode: 1, stdout: '', stderr: '', error: 'Engineering commands require Linux bubblewrap (bwrap) isolation' };
  const broker = await createEgressBroker();
  let args: string[];
  try { args = await sandboxArguments(cwd, command, network ? broker.socketPath : undefined, broker.etcPath); }
  catch (error) { await broker.close(); throw error; }
  if (signal?.aborted) { await broker.close(); return { exitCode: 130, stdout: '', stderr: '', error: 'Command interrupted' }; }
  return new Promise((resolvePromise) => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' };
    const child = spawn('bwrap', args, { cwd, shell: false, detached: processGroups,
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
    child.stdin.end(input);
    child.once('error', (error) => { failure ??= { exitCode: 1, error: error.message }; });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void broker.close().finally(() => resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(stdout, stdoutSize).toString('utf8'),
        stderr: Buffer.concat(stderr, stderrSize).toString('utf8'), ...(exitSignal ? { signal: exitSignal } : {}), ...failure }));
    });
  });
}
