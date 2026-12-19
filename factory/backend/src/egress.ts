import { lookup } from 'node:dns/promises';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, isIP, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

function publicIpv4(address: string) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

async function publicAddress(host: string, localAddresses: Set<string>) {
  if (isIP(host) === 4) return publicIpv4(host) && !localAddresses.has(host) ? host : undefined;
  if (isIP(host) !== 0 || !/^[a-z0-9.-]+$/i.test(host)) return undefined;
  const addresses = await lookup(host, { all: true, family: 4, verbatim: true });
  // Reject mixed or private DNS answers to prevent rebinding and fallback attacks.
  if (!addresses.length || addresses.some(({ address }) => !publicIpv4(address) || localAddresses.has(address))) return undefined;
  return addresses[0].address;
}

function proxyRequest(socket: Socket, localAddresses: Set<string>) {
  let header = '';
  let timer: NodeJS.Timeout;
  const reject = () => { clearTimeout(timer); socket.end('DENIED\n'); };
  timer = setTimeout(reject, 10_000);
  socket.on('error', () => clearTimeout(timer));
  const onData = (chunk: Buffer) => {
    header += chunk.toString('utf8');
    if (header.length > 2048) { socket.off('data', onData); reject(); return; }
    const newline = header.indexOf('\n');
    if (newline < 0) return;
    socket.off('data', onData);
    clearTimeout(timer);
    const match = header.slice(0, newline).match(/^CONNECT ([a-z0-9.-]+|(?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/i);
    const port = Number(match?.[2]);
    if (!match || ![80, 443].includes(port)) { reject(); return; }
    void publicAddress(match[1], localAddresses).then((address) => {
      if (!address || socket.destroyed) { reject(); return; }
      const upstream = createConnection({ host: address, port });
      const connectTimer = setTimeout(() => upstream.destroy(new Error('Egress connection timed out')), 15_000);
      upstream.once('error', () => { clearTimeout(connectTimer); reject(); });
      upstream.once('connect', () => {
        clearTimeout(connectTimer);
        const remainder = header.slice(newline + 1);
        socket.write('OK\n');
        if (remainder) upstream.write(remainder);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      socket.once('close', () => upstream.destroy());
    }).catch(reject);
  };
  socket.on('data', onData);
}

/** A per-command Unix-socket egress broker. The sandbox has no host network; only
 * public IPv4 HTTP(S) destinations on ports 80/443 can be reached through it. */
export async function createEgressBroker() {
  const localAddresses = new Set(Object.values(networkInterfaces()).flatMap((items) =>
    (items ?? []).filter(({ family }) => family === 'IPv4').map(({ address }) => address)));
  const directory = await mkdtemp(join(tmpdir(), 'factory-egress-'));
  await chmod(directory, 0o700);
  const socketPath = join(directory, 'proxy.sock');
  const etcPath = join(directory, 'etc');
  await mkdir(etcPath, { mode: 0o700 });
  await Promise.all([
    writeFile(join(etcPath, 'passwd'), 'root:x:0:0:root:/tmp:/bin/sh\nnobody:x:65534:65534:nobody:/nonexistent:/bin/false\n', { mode: 0o444 }),
    writeFile(join(etcPath, 'group'), 'root:x:0:\nnogroup:x:65534:\n', { mode: 0o444 }),
    writeFile(join(etcPath, 'hosts'), '127.0.0.1 localhost\n::1 localhost\n', { mode: 0o444 }),
    writeFile(join(etcPath, 'nsswitch.conf'), 'passwd: files\ngroup: files\nhosts: files\n', { mode: 0o444 }),
    writeFile(join(etcPath, 'resolv.conf'), 'nameserver 127.0.0.1\n', { mode: 0o444 }),
  ]);
  const server = createServer((socket) => proxyRequest(socket, localAddresses));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve(); });
  });
  return {
    socketPath, etcPath, directory,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export const isPublicIpv4 = publicIpv4;
