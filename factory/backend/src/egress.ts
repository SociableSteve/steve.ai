import { lookup } from 'node:dns/promises';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection, isIP, type Socket } from 'node:net';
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

/** A per-command Unix-socket HTTPS CONNECT proxy. No host network is mounted. */
export async function createEgressBroker(network = true) {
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
  async function cleanup() { await rm(directory, { recursive: true, force: true }); }
  if (!network) return { socketPath, etcPath, close: cleanup };

  const sockets = new Set<Socket>();
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 10_000, requestTimeout: 10_000 },
    (_request, response) => response.writeHead(403, { Connection: 'close' }).end());
  server.maxConnections = 64;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(15_000, () => socket.destroy());
  });
  server.on('connect', (request, client, head) => {
    const match = request.url?.match(/^([a-z0-9.-]+):443$/i);
    const deny = () => { if (!client.destroyed) client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); };
    if (!match) { deny(); return; }
    client.pause();
    void publicAddress(match[1], localAddresses).then((address) => {
      if (client.destroyed) return;
      if (!address) { deny(); return; }
      const upstream = createConnection({ host: address, port: 443 });
      upstream.setTimeout(15_000, () => upstream.destroy());
      upstream.once('error', () => client.destroy());
      upstream.once('close', () => client.destroy());
      client.once('close', () => upstream.destroy());
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        (client as Socket).setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    }).catch(deny);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { await cleanup(); throw error; }
  return {
    socketPath, etcPath,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanup();
    },
  };
}

export const isPublicIpv4 = publicIpv4;
