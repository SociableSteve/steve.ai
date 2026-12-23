import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgents } from '../src/agents.js';
import { createFactory } from '../src/factory.js';
import { web } from '../src/server.js';

async function serve(t, factory) {
  const server = web(factory).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}/api/missions`;
}

async function fixture(t, agent) {
  const data = await mkdtemp(join(tmpdir(), 'factory-contention-'));
  const options = { data, repository: 'owner/repo', base: 'main', remote: {}, agent };
  const factory = createFactory(options);
  t.after(async () => {
    factory.close();
    await rm(data, { recursive: true, force: true });
  });
  return { factory, options, path: join(data, 'missions.sqlite') };
}

async function holdWriteLock(t, path, releaseAfter) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const [path, releaseAfter] = process.argv.slice(1);
    const db = new DatabaseSync(path, { timeout: 1000 });
    db.exec('BEGIN IMMEDIATE');
    console.log('locked');
    if (releaseAfter !== 'undefined') {
      await new Promise(resolve => setTimeout(resolve, Number(releaseAfter)));
    } else {
      await new Promise(resolve => process.stdin.once('data', resolve));
    }
    db.exec('ROLLBACK');
    db.close();
    process.stdin.pause();
  `, path, String(releaseAfter)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const lines = createInterface({ input: child.stdout });
  const locked = await Promise.race([once(lines, 'line'), exited]);
  assert.deepEqual(locked, ['locked']);
  return async () => {
    if (releaseAfter === undefined) child.stdin.end('release');
    assert.deepEqual(await exited, [0, null]);
  };
}

async function waitFor(factory, id, status) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const mission = factory.detail(id);
    if (mission?.status === status) return mission;
    await delay(20);
  }
  assert.fail(`Mission did not reach ${status}`);
}

const post = (url, value) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value)
});

test('summary failures return 503 or 500 and the same server keeps serving requests', async t => {
  const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 261 });
  const failures = [busy, new Error('private database error')];
  const url = await serve(t, {
    listSummaries() {
      if (failures.length) throw failures.shift();
      return [{ id: 'previous-mission', status: 'blocked' }];
    }
  });
  const retry = await fetch(url);
  assert.equal(retry.status, 503);
  assert.equal(retry.headers.get('retry-after'), '1');
  await retry.json();
  const error = await fetch(url);
  assert.equal(error.status, 500);
  assert.deepEqual(await error.json(), { error: 'Internal server error' });
  const recovered = await fetch(url);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), [{ id: 'previous-mission', status: 'blocked' }]);
});

test('WAL keeps summaries readable while an external writer holds a lock, and writes recover', async t => {
  const { factory, path } = await fixture(t, async () => ({ question: 'Which option?' }));
  const url = await serve(t, factory);
  const reader = new DatabaseSync(path, { readOnly: true });
  t.after(() => reader.close());
  assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  reader.exec('BEGIN');
  const count = reader.prepare('SELECT count(*) AS count FROM mission');
  assert.equal(count.get().count, 0);

  const released = await holdWriteLock(t, path);
  const busy = await post(url, { text: 'A request under sustained contention' });
  assert.equal(busy.status, 503);
  await busy.json();
  assert.deepEqual(await (await fetch(url)).json(), []);
  await released();

  const transient = await holdWriteLock(t, path, 100);
  const accepted = await post(url, { text: 'A request during transient contention' });
  assert.equal(accepted.status, 202);
  const { id } = await accepted.json();
  await transient();
  const mission = await waitFor(factory, id, 'clarification');
  assert.equal(mission.messages[0].text, 'A request during transient contention');
  assert.equal(count.get().count, 0, 'older reader still sees its snapshot');
  reader.exec('COMMIT');
  assert.equal(count.get().count, 1);
});

test('an active pod stops on a locked checkpoint and can resume after reopening storage', async t => {
  const { promise: gate, resolve: finish } = Promise.withResolvers();
  const { factory, options, path } = await fixture(t, async (_role, _instructions, _input, { record }) => {
    record('Earlier checkpoint');
    await gate;
    record('Contended checkpoint');
    return { question: 'Which option?' };
  });
  const url = await serve(t, factory);
  const id = factory.submit('Keep the recorded history');
  await waitFor(factory, id, 'briefing');
  const release = await holdWriteLock(t, path);
  finish();
  await delay(350);
  assert.equal((await fetch(url)).status, 200);
  assert.equal(factory.detail(id).status, 'briefing', 'the last durable checkpoint stays visible');
  await release();
  const interrupted = await waitFor(factory, id, 'interrupted');
  assert.ok(interrupted.events.some(event => event.message === 'Earlier checkpoint'));
  assert.ok(interrupted.events.some(event => event.message === 'Contended checkpoint'));
  factory.close();

  const reopened = createFactory(options);
  t.after(() => reopened.close());
  reopened.resume(id);
  const resumed = await waitFor(reopened, id, 'clarification');
  assert.deepEqual(resumed.events.slice(0, interrupted.events.length), interrupted.events);
  assert.equal(resumed.messages[0].text, 'Keep the recorded history');
});

test('opening an existing rollback-journal database keeps history and recovers an in-flight mission', async t => {
  const data = await mkdtemp(join(tmpdir(), 'factory-journal-migration-'));
  const path = join(data, 'missions.sqlite');
  const existing = new DatabaseSync(path);
  assert.equal(existing.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  existing.exec('CREATE TABLE mission (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const history = [{ at: '2026-01-01T00:00:00Z', role: 'Engineering', message: 'Saved evidence', evidence: { detail: 'Retain me' } }];
  const insert = existing.prepare('INSERT INTO mission VALUES (?, ?)');
  insert.run('active', JSON.stringify({ id: 'active', status: 'implementation', messages: [], events: history }));
  insert.run('terminal', JSON.stringify({ id: 'terminal', status: 'delivered', messages: [], events: history }));
  existing.close();

  const factory = createFactory({ data, repository: 'owner/repo', base: 'main' });
  t.after(async () => { factory.close(); await rm(data, { recursive: true, force: true }); });
  assert.equal(factory.detail('active').status, 'interrupted');
  assert.deepEqual(factory.detail('active').events.slice(0, history.length), history);
  assert.equal(factory.detail('terminal').status, 'delivered');
  assert.deepEqual(factory.detail('terminal').events, history);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(reader.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { reader.close(); }
});

test('contention while recording a provider refusal preserves the block across restart', async t => {
  const { promise: reply, resolve } = Promise.withResolvers();
  const agents = createAgents({ apiKey: 'test', model: 'gpt-6-luna' });
  const fetchMock = t.mock.method(globalThis, 'fetch', () => reply);
  const { factory, options, path } = await fixture(t, agents);
  const id = factory.submit('Record a refused model response');
  assert.equal(fetchMock.mock.callCount(), 1);
  const release = await holdWriteLock(t, path);
  resolve(Response.json({ choices: [{ finish_reason: 'content_filter', message: {} }] }));
  await delay(350);
  await release();
  const blocked = await waitFor(factory, id, 'blocked');
  assert.equal(blocked.blocker.failure.kind, 'provider-policy');
  factory.close();
  const reopened = createFactory(options);
  t.after(() => reopened.close());
  assert.throws(() => reopened.resume(id), /Provider policy rejection requires review/);
  assert.equal(fetchMock.mock.callCount(), 1);
});
