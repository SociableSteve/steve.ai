import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest, ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { FactoryDatabase } from '../src/database.ts';
import { AgentExecutionError, createProductOwnerTools } from '../src/agent.ts';
import type { AgentExecutor, AgentUsage, ChatMessage } from '../src/agent.ts';
import { createApp, writeEvent } from '../src/app.ts';
import { ConversationService } from '../src/service.ts';
import { conversationTitleFromContent, FALLBACK_CONVERSATION_TITLE } from '../src/conversation-title.ts';

const completeUsage: AgentUsage = {
  requests: 1,
  input_tokens: 12,
  cached_input_tokens: 2,
  output_tokens: 7,
  reasoning_tokens: 3,
  total_tokens: 19,
  elapsed_ms: 8,
  usage_status: 'complete',
};
const delay = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred<T = void>() {
  let resolve!: (value?: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = (value) => res(value as T); reject = rej; });
  return { promise, resolve, reject };
}

async function startApp(directory: string, executor: AgentExecutor, filename = 'factory.sqlite') {
  const databasePath = join(directory, filename);
  const service = new ConversationService({ databasePath, executor, model: 'test-model' });
  const app = createApp(service);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { app, baseUrl, databasePath };
}

async function json<T>(response: Response): Promise<T> {
  return await response.json() as T;
}

async function createConversation(baseUrl: string) {
  const response = await fetch(`${baseUrl}/conversations`, { method: 'POST' });
  assert.equal(response.status, 201);
  return (await json<{ conversation: { id: string } }>(response)).conversation.id;
}

async function submit(baseUrl: string, conversationId: string, content: string) {
  const response = await fetch(`${baseUrl}/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  return { response, body: await json<{ turn: { id: string; status: string } }>(response) };
}

async function waitForStatus(baseUrl: string, conversationId: string, turnId: string, statuses: string[]) {
  for (let count = 0; count < 100; count++) {
    const response = await fetch(`${baseUrl}/conversations/${conversationId}/turns/${turnId}`);
    const { turn } = await json<{ turn: { status: string } }>(response);
    if (statuses.includes(turn.status)) return turn.status;
    await delay(20);
  }
  assert.fail(`Turn ${turnId} did not reach ${statuses.join(', ')}`);
}

async function readEventsUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (event: string) => boolean) {
  const decoder = new TextDecoder();
  let buffer = '';
  const events: { id?: string; event: string; data: unknown }[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (!frame.startsWith(':')) {
        let id: string | undefined;
        let event = 'message';
        let data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('id: ')) id = line.slice(4);
          if (line.startsWith('event: ')) event = line.slice(7);
          if (line.startsWith('data: ')) data += line.slice(6);
        }
        events.push({ id, event, data: JSON.parse(data) });
        if (predicate(event)) return events;
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return events;
}

let tempDirectory: string;
before(async () => { tempDirectory = await mkdtemp(join(tmpdir(), 'steve-factory-')); });
after(async () => { await rm(tempDirectory, { recursive: true, force: true }); });

test('conversation titles are concise, extractive, and fall back for sparse content', () => {
  assert.equal(conversationTitleFromContent('Plan a weekend trip to Kyoto. Include quiet gardens.'), 'Plan a weekend trip to Kyoto');
  assert.equal(conversationTitleFromContent('  ## Compare project management tools\nInclude pricing.'), 'Compare project management tools');
  assert.equal(conversationTitleFromContent('Explain how SQLite stores conversation history and supports reliable recovery.'), 'Explain how SQLite stores conversation history and supports…');
  assert.equal(conversationTitleFromContent('Hi. Can you help me plan a garden?'), 'Can you help me plan a garden');
  assert.equal(conversationTitleFromContent('Hi'), null);
  assert.equal(conversationTitleFromContent(''), null);
  assert.equal(FALLBACK_CONVERSATION_TITLE, 'New conversation');
});

test('submitting a message does not replace a custom fallback title', async () => {
  const path = join(tempDirectory, 'custom-fallback-submission.sqlite');
  const seed = new FactoryDatabase(path);
  seed.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('custom-fallback', FALLBACK_CONVERSATION_TITLE, new Date().toISOString(), new Date().toISOString());
  seed.close();
  const service = new ConversationService({ databasePath: path, model: 'test-model', executor: { async run() { return completeUsage; } } });
  try {
    service.submitMessage('custom-fallback', 'Please help me plan a garden for spring.');
    assert.equal(service.getConversation('custom-fallback').title, FALLBACK_CONVERSATION_TITLE);
  } finally { await service.close(); }
  const verification = new FactoryDatabase(path);
  try {
    assert.equal((verification.connection.prepare('SELECT title_source FROM conversations WHERE id=?')
      .get('custom-fallback') as { title_source: string }).title_source, 'custom');
  } finally { verification.close(); }
});

test('conversation title migration replaces creation-date labels but preserves custom titles', () => {
  const path = join(tempDirectory, 'conversation-date-title-migration.sqlite');
  const original = new FactoryDatabase(path);
  const timestamp = '2025-01-02T12:00:00.000Z';
  original.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('date-titled-conversation', '2025-01-02', timestamp, timestamp);
  original.connection.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES (?,?,?,?,?)')
    .run('date-titled-message', 'date-titled-conversation', 'user', 'Help me plan a garden for spring.', timestamp);
  original.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('custom-titled-conversation', 'Garden inspiration', timestamp, timestamp);
  original.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('custom-fallback-conversation', FALLBACK_CONVERSATION_TITLE, timestamp, timestamp);
  original.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('sparse-date-titled-conversation', new Date(timestamp).toLocaleDateString(), timestamp, timestamp);
  original.connection.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES (?,?,?,?,?)')
    .run('custom-titled-message', 'custom-titled-conversation', 'user', 'Plan a garden for spring.', timestamp);
  original.connection.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES (?,?,?,?,?)')
    .run('custom-fallback-message', 'custom-fallback-conversation', 'user', 'Plan a garden for spring.', timestamp);
  original.close();

  const migrated = new FactoryDatabase(path);
  try {
    const dateTitle = migrated.connection.prepare('SELECT id,title,created_at FROM conversations WHERE id=?')
      .get('date-titled-conversation') as { id: string; title: string; created_at: string };
    assert.deepEqual({ ...dateTitle }, { id: 'date-titled-conversation', title: 'Help me plan a garden for spring', created_at: timestamp });
    const customTitle = migrated.connection.prepare('SELECT title FROM conversations WHERE id=?')
      .get('custom-titled-conversation') as { title: string };
    assert.equal(customTitle.title, 'Garden inspiration');
    const customFallback = migrated.connection.prepare('SELECT title FROM conversations WHERE id=?')
      .get('custom-fallback-conversation') as { title: string };
    assert.equal(customFallback.title, FALLBACK_CONVERSATION_TITLE);
    assert.equal((migrated.connection.prepare('SELECT title_source FROM conversations WHERE id=?')
      .get('custom-fallback-conversation') as { title_source: string }).title_source, 'custom');
    const sparseTitle = migrated.connection.prepare('SELECT title FROM conversations WHERE id=?')
      .get('sparse-date-titled-conversation') as { title: string };
    assert.equal(sparseTitle.title, FALLBACK_CONVERSATION_TITLE);
    assert.equal(migrated.connection.prepare('SELECT id FROM messages WHERE id=?').get('date-titled-message') !== undefined, true);
  } finally { migrated.close(); }
});

test('conversation title migration rolls back schema and data changes after failure, then retries cleanly', () => {
  const path = join(tempDirectory, 'conversation-title-migration-retry.sqlite');
  const original = new FactoryDatabase(path);
  const timestamp = '2025-01-02T12:00:00.000Z';
  original.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('legacy-conversation', '2025-01-02', timestamp, timestamp);
  original.connection.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES (?,?,?,?,?)')
    .run('legacy-message', 'legacy-conversation', 'user', 'Help me plan a garden for spring.', timestamp);
  original.connection.exec(`ALTER TABLE conversations DROP COLUMN title_source;
    CREATE TRIGGER fail_conversation_title_migration BEFORE UPDATE OF title ON conversations
    WHEN NEW.title <> OLD.title BEGIN SELECT RAISE(ABORT, 'simulated migration failure'); END;`);
  original.close();

  assert.throws(() => new FactoryDatabase(path), /simulated migration failure/);
  const interrupted = new DatabaseSync(path);
  try {
    const columns = interrupted.prepare('PRAGMA table_info(conversations)').all() as { name: string }[];
    assert.equal(columns.some(({ name }) => name === 'title_source'), false, 'schema changes should roll back too');
    assert.equal((interrupted.prepare('SELECT title FROM conversations WHERE id=?').get('legacy-conversation') as { title: string }).title,
      '2025-01-02', 'the original title should remain intact');
    assert.ok(interrupted.prepare('SELECT id FROM messages WHERE id=?').get('legacy-message'), 'message links should remain intact');
    interrupted.exec('DROP TRIGGER fail_conversation_title_migration');
  } finally { interrupted.close(); }

  const retried = new FactoryDatabase(path);
  try {
    assert.equal((retried.connection.prepare('SELECT title FROM conversations WHERE id=?').get('legacy-conversation') as { title: string }).title,
      'Help me plan a garden for spring');
    assert.ok(retried.connection.prepare('SELECT id FROM messages WHERE id=?').get('legacy-message'));
  } finally { retried.close(); }
});

test('conversation title migration backfills existing messages without changing conversation identity', () => {
  const path = join(tempDirectory, 'conversation-title-migration.sqlite');
  const original = new FactoryDatabase(path);
  const timestamp = new Date().toISOString();
  original.connection.prepare('INSERT INTO conversations(id,title,created_at,updated_at) VALUES (?,?,?,?)')
    .run('existing-conversation', FALLBACK_CONVERSATION_TITLE, timestamp, timestamp);
  original.connection.prepare('INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES (?,?,?,?,?)')
    .run('existing-message', 'existing-conversation', 'user', 'Help me organize family photos by date.', timestamp);
  original.connection.exec('ALTER TABLE conversations DROP COLUMN title');
  original.close();

  const migrated = new FactoryDatabase(path);
  try {
    const conversation = migrated.connection.prepare('SELECT id,title,created_at,updated_at FROM conversations WHERE id=?')
      .get('existing-conversation') as { id: string; title: string; created_at: string; updated_at: string };
    assert.equal(conversation.id, 'existing-conversation');
    assert.equal(conversation.title, 'Help me organize family photos by date');
    assert.equal(conversation.created_at, timestamp);
    assert.equal(conversation.updated_at, timestamp);
    assert.equal(migrated.connection.prepare('SELECT id FROM messages WHERE id=?').get('existing-message') !== undefined, true);
  } finally { migrated.close(); }
});

for (const hasMetadata of [true, false]) test(`engineering migration recovers orphaned rows ${hasMetadata ? 'with' : 'without'} optional attempt metadata`, () => {
  const path = join(tempDirectory, `engineering-migration-${hasMetadata}.sqlite`);
  const original = new FactoryDatabase(path);
  original.connection.prepare('INSERT INTO conversations(id,created_at,updated_at) VALUES (?,?,?)')
    .run('migration-conversation', 'now', 'now');
  original.connection.prepare(`INSERT INTO missions(id,title,objective,status,conversation_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)`).run('migration-mission', 'Migration', 'Recover repository work', 'ready', 'migration-conversation', 'now', 'now');
  const history = JSON.stringify([{ attempt: 1, status: 'failed', usage: {}, verification: [], outcome: 'interrupted', completed_at: null }]);
  const usage = JSON.stringify({ total_tokens: 42, usage_status: 'partial' });
  original.connection.prepare(`INSERT INTO engineering_executions(execution_id,mission_id,status,attempts_json,created_at,updated_at,model,attempt_usage_json)
    VALUES (?,?,'failed',?,?,?,?,?)`).run('migration-execution', 'migration-mission', history, 'now', 'now', 'saved-engineering-model', usage);
  original.connection.exec('ALTER TABLE engineering_executions RENAME TO engineering_executions_legacy;');
  if (!hasMetadata) original.connection.exec(`ALTER TABLE engineering_executions_legacy DROP COLUMN model;
    ALTER TABLE engineering_executions_legacy DROP COLUMN attempt_usage_json;`);
  original.connection.exec('CREATE TABLE engineering_executions AS SELECT * FROM engineering_executions_legacy WHERE 0;');
  original.close();

  const recovered = new FactoryDatabase(path);
  try {
    const row = recovered.connection.prepare('SELECT execution_id, attempts_json, model, attempt_usage_json FROM engineering_executions WHERE mission_id=?')
      .get('migration-mission');
    assert.deepEqual({ ...row }, { execution_id: 'migration-execution', attempts_json: history,
      model: hasMetadata ? 'saved-engineering-model' : null, attempt_usage_json: hasMetadata ? usage : null });
    assert.equal(recovered.connection.prepare("SELECT 1 FROM sqlite_master WHERE name='engineering_executions_legacy'").get(), undefined);
  } finally { recovered.close(); }
});

test('idempotency keys return the original turn and reject different content', async () => {
  const { app, baseUrl } = await startApp(tempDirectory, {
    async run() {
      await delay(20);
      return completeUsage;
    },
  }, 'idempotency.sqlite');
  try {
    const conversationId = await createConversation(baseUrl);
    const submitWithKey = (content: string) => fetch(
      `${baseUrl}/conversations/${conversationId}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'client-request-1',
        },
        body: JSON.stringify({ content }),
      },
    );
    const firstResponse = await submitWithKey('same request');
    const first = await json<{ turn: { id: string } }>(firstResponse);
    const replayResponse = await submitWithKey('same request');
    const replay = await json<{ turn: { id: string } }>(replayResponse);
    assert.equal(firstResponse.status, 202);
    assert.equal(replayResponse.status, 202);
    assert.equal(replay.turn.id, first.turn.id);

    const conflict = await submitWithKey('different request');
    assert.equal(conflict.status, 409);
    const history = await json<{ messages: unknown[] }>(
      await fetch(`${baseUrl}/conversations/${conversationId}/messages`),
    );
    assert.equal(history.messages.length, 2);
  } finally {
    await app.close();
  }
});

test('persists conversations, completed history, resumable context and usage across restart', async () => {
  const seen: ChatMessage[][] = [];
  const executor: AgentExecutor = {
    async run(history, onDelta) {
      seen.push(history);
      onDelta('answer');
      return completeUsage;
    },
  };
  const { app, baseUrl, databasePath } = await startApp(tempDirectory, executor, 'persist.sqlite');
  const conversationId = await createConversation(baseUrl);
  const first = await submit(baseUrl, conversationId, 'first question');
  assert.equal(first.response.status, 202);
  assert.equal(await waitForStatus(baseUrl, conversationId, first.body.turn.id, ['completed']), 'completed');

  const messagesResponse = await fetch(`${baseUrl}/conversations/${conversationId}/messages`);
  const messages = await json<{
    messages: { role: string; content: string }[];
    turns: { id: string; status: string; usage_status: string }[];
  }>(messagesResponse);
  assert.deepEqual(messages.messages.map(({ role, content }) => [role, content]), [
    ['user', 'first question'], ['assistant', 'answer'],
  ]);
  assert.deepEqual(
    messages.turns.map(({ id, status, usage_status }) => [id, status, usage_status]),
    [[first.body.turn.id, 'completed', 'complete']],
  );
  const usageResponse = await fetch(`${baseUrl}/conversations/${conversationId}/usage`);
  const usage = await json<{ usage: { totals: AgentUsage; usage_status: string } }>(usageResponse);
  assert.equal(usage.usage.usage_status, 'complete');
  assert.equal(usage.usage.totals.input_tokens, 12);
  assert.equal(usage.usage.totals.cached_input_tokens, 2);
  assert.equal(usage.usage.totals.reasoning_tokens, 3);
  await app.close();

  const resumed = await startApp(tempDirectory, executor, 'persist.sqlite');
  const second = await submit(resumed.baseUrl, conversationId, 'follow up');
  assert.equal(second.response.status, 202);
  assert.equal(await waitForStatus(resumed.baseUrl, conversationId, second.body.turn.id, ['completed']), 'completed');
  assert.deepEqual(seen[1].map(({ role, content }) => [role, content]), [
    ['user', 'first question'], ['assistant', 'answer'], ['user', 'follow up'],
  ]);
  const list = await json<{ conversations: { id: string; title: string; created_at: string; message_count: number }[] }>(
    await fetch(`${resumed.baseUrl}/conversations`),
  );
  const listedConversation = list.conversations.find(({ id }) => id === conversationId);
  assert.equal(listedConversation?.title, 'first question');
  assert.equal(listedConversation?.message_count, 4);
  await resumed.app.close();
  assert.ok(databasePath.endsWith('persist.sqlite'));
});

test('refuses a second database owner without interrupting the running owner', async () => {
  const started = deferred();
  const release = deferred();
  const databasePath = join(tempDirectory, 'single-owner.sqlite');
  const executor: AgentExecutor = {
    async run() {
      started.resolve();
      await release.promise;
      return completeUsage;
    },
  };
  const service = new ConversationService({ databasePath, executor, model: 'test-model' });
  const conversation = service.createConversation();
  const turn = service.submitMessage(conversation.id, 'stay active');
  await started.promise;

  assert.throws(
    () => new ConversationService({ databasePath, executor, model: 'test-model' }),
    /already owned/,
  );
  assert.equal(service.getTurn(conversation.id, turn.id).status, 'running');
  release.resolve();
  for (let count = 0; count < 100 && service.getTurn(conversation.id, turn.id).status !== 'completed'; count++) {
    await delay(10);
  }
  assert.equal(service.getTurn(conversation.id, turn.id).status, 'completed');
  await service.close();

  const nextOwner = new ConversationService({ databasePath, executor, model: 'test-model' });
  await nextOwner.close();
});

test('reclaims database ownership when a PID is reused by another process instance', {
  skip: process.platform !== 'linux',
}, async () => {
  const databasePath = join(tempDirectory, 'reused-pid.sqlite');
  const executor: AgentExecutor = { async run() { return completeUsage; } };
  const formerOwner = new ConversationService({ databasePath, executor, model: 'test-model' });
  const database = (formerOwner as unknown as { database: FactoryDatabase }).database;
  const owner = database.connection.prepare(
    'SELECT process_start FROM application_owner WHERE id=1',
  ).get() as { process_start: string | null };
  assert.ok(owner.process_start, 'Linux process start identity should be recorded');
  database.connection.prepare('UPDATE application_owner SET process_start=? WHERE id=1').run('old-process-instance');

  const replacement = new ConversationService({ databasePath, executor, model: 'test-model' });
  await formerOwner.close();
  await replacement.close();
});

test('marks a turn failed when database setup fails before agent execution', async () => {
  const databasePath = join(tempDirectory, 'execution-setup-failure.sqlite');
  const executor: AgentExecutor = { async run() { assert.fail('executor must not run'); } };
  const service = new ConversationService({ databasePath, executor, model: 'test-model' });
  const conversation = service.createConversation();
  const turn = service.submitMessage(conversation.id, 'setup failure');
  const database = (service as unknown as { database: FactoryDatabase }).database;
  const connection = database.connection as unknown as {
    prepare: (sql: string) => ReturnType<typeof database.connection.prepare>;
  };
  const originalPrepare = connection.prepare.bind(database.connection);
  let failNextStart = true;
  connection.prepare = (sql) => {
    if (failNextStart && sql.startsWith("UPDATE turns SET status='running'")) {
      failNextStart = false;
      throw new Error('simulated database setup failure');
    }
    return originalPrepare(sql);
  };

  for (let count = 0; count < 100 && service.getTurn(conversation.id, turn.id).status !== 'failed'; count++) {
    await delay(10);
  }
  const failed = service.getTurn(conversation.id, turn.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'simulated database setup failure');
  connection.prepare = originalPrepare;
  await service.close();
});

test('isolates conversation contexts, runs different conversations concurrently, and rejects a second active turn', async () => {
  const entered: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred>>();
  let running = 0;
  let peak = 0;
  const executor: AgentExecutor = {
    async run(history, onDelta) {
      const prompt = history.at(-1)!.content;
      entered.push(`${prompt}:${history.slice(0, -1).map((message) => message.content).join(',')}`);
      running++;
      peak = Math.max(peak, running);
      try {
        await gates.get(prompt)!.promise;
        onDelta(`${prompt} response`);
        return completeUsage;
      } finally {
        running--;
      }
    },
  };
  const { app, baseUrl } = await startApp(tempDirectory, executor, 'concurrent.sqlite');
  const firstConversation = await createConversation(baseUrl);
  const secondConversation = await createConversation(baseUrl);
  gates.set('conversation-one', deferred());
  gates.set('conversation-two', deferred());
  const first = await submit(baseUrl, firstConversation, 'conversation-one');
  const conflict = await submit(baseUrl, firstConversation, 'must not run');
  assert.equal(conflict.response.status, 409);
  const second = await submit(baseUrl, secondConversation, 'conversation-two');

  for (let i = 0; i < 100 && entered.length < 2; i++) await delay(10);
  assert.equal(entered.length, 2);
  assert.equal(peak, 2);
  assert.deepEqual(entered.sort(), ['conversation-one:', 'conversation-two:']);
  gates.get('conversation-one')!.resolve();
  gates.get('conversation-two')!.resolve();
  assert.equal(await waitForStatus(baseUrl, firstConversation, first.body.turn.id, ['completed']), 'completed');
  assert.equal(await waitForStatus(baseUrl, secondConversation, second.body.turn.id, ['completed']), 'completed');
  await app.close();
});

test('SSE reconnect replays only events after the last event id without interrupting execution', async () => {
  const secondChunk = deferred();
  const executor: AgentExecutor = {
    async run(_history, onDelta) {
      onDelta('first-');
      await secondChunk.promise;
      onDelta('second');
      return completeUsage;
    },
  };
  const { app, baseUrl } = await startApp(tempDirectory, executor, 'stream.sqlite');
  const conversationId = await createConversation(baseUrl);
  const submission = await submit(baseUrl, conversationId, 'stream response');
  const eventsUrl = `${baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}/events?after=2`;
  const firstResponse = await fetch(eventsUrl);
  assert.equal(firstResponse.status, 200);
  const firstReader = firstResponse.body!.getReader();
  const firstEvents = await readEventsUntil(firstReader, (event) => event === 'delta');
  const firstDelta = firstEvents.find((event) => event.event === 'delta');
  assert.equal((firstDelta!.data as { text: string }).text, 'first-');
  const snapshot = await json<{ messages: { role: string; content: string; last_event_id: number }[] }>(
    await fetch(`${baseUrl}/conversations/${conversationId}/messages`),
  );
  const assistant = snapshot.messages.find(({ role }) => role === 'assistant');
  assert.equal(assistant?.content, 'first-');
  assert.equal(assistant?.last_event_id, Number(firstDelta!.id));
  await firstReader.cancel();

  secondChunk.resolve();
  assert.equal(await waitForStatus(baseUrl, conversationId, submission.body.turn.id, ['completed']), 'completed');
  const reconnect = await fetch(eventsUrl, { headers: { 'last-event-id': firstDelta!.id! } });
  const reconnectEvents = await readEventsUntil(reconnect.body!.getReader(), (event) => event === 'completed');
  const deltas = reconnectEvents.filter(({ event }) => event === 'delta');
  assert.deepEqual(deltas.map(({ data }) => (data as { text: string }).text), ['second']);
  assert.equal(reconnectEvents.at(-1)?.event, 'completed');
  await app.close();
});

test('marks active turns interrupted at shutdown and recovers persisted active turns after restart', async () => {
  const executor: AgentExecutor = {
    run(_history, _onDelta, signal) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      });
    },
  };
  const first = await startApp(tempDirectory, executor, 'interrupted.sqlite');
  const conversationId = await createConversation(first.baseUrl);
  const submission = await submit(first.baseUrl, conversationId, 'never complete');
  await delay(40);
  await first.app.close();

  const restarted = await startApp(tempDirectory, executor, 'interrupted.sqlite');
  const status = await json<{ turn: { status: string; usage_status: string; error: string } }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}`),
  );
  assert.equal(status.turn.status, 'interrupted');
  assert.equal(status.turn.usage_status, 'partial');
  assert.match(status.turn.error, /stopped/);
  const messages = await json<{ messages: { role: string; content: string }[] }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/messages`),
  );
  assert.deepEqual(messages.messages.map(({ role }) => role), ['user', 'assistant']);
  await restarted.app.close();
});

test('shutdown closes active SSE streams and records only one terminal event if cancellation resolves', async () => {
  const entered = deferred();
  const executor: AgentExecutor = {
    run(_history, _onDelta, signal) {
      entered.resolve();
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(completeUsage), { once: true });
      });
    },
  };
  const first = await startApp(tempDirectory, executor, 'sse-shutdown.sqlite');
  const conversationId = await createConversation(first.baseUrl);
  const submission = await submit(first.baseUrl, conversationId, 'finish during shutdown');
  await entered.promise;

  const eventsUrl = `${first.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}/events`;
  const response = await fetch(eventsUrl);
  const reader = response.body!.getReader();
  await readEventsUntil(reader, (event) => event === 'started');
  const streamedEvents = (async () => {
    const events = await readEventsUntil(reader, (event) => event === 'interrupted' || event === 'completed');
    await reader.read();
    return events;
  })();
  const closing = first.app.close();
  const closed = await Promise.race([closing.then(() => true), delay(2000).then(() => false)]);
  assert.equal(closed, true, 'app.close should interrupt turns before waiting for SSE responses');
  const streamed = await streamedEvents;
  assert.equal(streamed.at(-1)?.event, 'interrupted');

  const restarted = await startApp(tempDirectory, { async run() { return completeUsage; } }, 'sse-shutdown.sqlite');
  const turn = await json<{ turn: { status: string } }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}`),
  );
  assert.equal(turn.turn.status, 'interrupted');
  const events = await (await fetch(`${restarted.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}/events`)).text();
  assert.equal((events.match(/event: interrupted/g) ?? []).length, 1);
  assert.doesNotMatch(events, /event: completed/);
  await restarted.app.close();
});

test('does not emit completed after shutdown interrupts an abort-ignoring executor', async () => {
  const executor: AgentExecutor = {
    run(_history, _onDelta, signal) {
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => delay(40).then(() => resolve(completeUsage)), { once: true });
      });
    },
  };
  const first = await startApp(tempDirectory, executor, 'ignore-abort.sqlite');
  const conversationId = await createConversation(first.baseUrl);
  const submission = await submit(first.baseUrl, conversationId, 'ignore cancellation');
  await delay(40);
  await first.app.close();

  const restarted = await startApp(tempDirectory, executor, 'ignore-abort.sqlite');
  const status = await json<{ turn: { status: string } }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}`),
  );
  assert.equal(status.turn.status, 'interrupted');
  const events = await (await fetch(
    `${restarted.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}/events`,
  )).text();
  assert.doesNotMatch(events, /event: completed/);
  await restarted.app.close();
});

test('rejects a message whose request body completes after shutdown begins', async () => {
  const { app, baseUrl } = await startApp(
    tempDirectory,
    { async run() { return completeUsage; } },
    'post-during-shutdown.sqlite',
  );
  const conversationId = await createConversation(baseUrl);
  const payload = JSON.stringify({ content: 'late submission' });
  let closing: Promise<void> | undefined;
  const responsePromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(new URL(`/conversations/${conversationId}/messages`, baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        connection: 'close',
      },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode!, body }));
    });
    request.on('error', reject);
    request.write('{"content":');
    setTimeout(() => {
      closing = app.close();
      setTimeout(() => request.end('"late submission"}'), 30);
      void closing.catch(reject);
    }, 30);
  });
  const response = await responsePromise;
  await closing;
  assert.equal(response.status, 503);
  assert.match(response.body, /shutting down/);

  const restarted = await startApp(
    tempDirectory,
    { async run() { return completeUsage; } },
    'post-during-shutdown.sqlite',
  );
  assert.deepEqual((await json<{ messages: unknown[] }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/messages`),
  )).messages, []);
  await restarted.app.close();
});

test('bounds shutdown when a POST body is never completed', async () => {
  const { app, baseUrl } = await startApp(
    tempDirectory,
    { async run() { return completeUsage; } },
    'incomplete-post-shutdown.sqlite',
  );
  const conversationId = await createConversation(baseUrl);
  let socketClosed!: () => void;
  const closed = new Promise<void>((resolve) => { socketClosed = resolve; });
  const request = httpRequest(new URL(`/conversations/${conversationId}/messages`, baseUrl), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': '100',
      connection: 'close',
    },
  });
  request.on('error', () => {});
  request.on('socket', (socket) => socket.once('close', socketClosed));
  request.write('{"content":"partial');
  await delay(50);

  const started = Date.now();
  await app.close();
  await closed;
  assert.ok(Date.now() - started < 2_500, 'an incomplete HTTP request must not block shutdown');
});

test('bounds shutdown and ignores an executor that finishes after SQLite closes', async () => {
  const started = deferred();
  const executor: AgentExecutor = {
    run(_history, onDelta, signal) {
      onDelta('partial-');
      started.resolve();
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          setTimeout(() => {
            onDelta('late');
            resolve(completeUsage);
          }, 1200);
        }, { once: true });
      });
    },
  };
  const first = await startApp(tempDirectory, executor, 'bounded-shutdown.sqlite');
  const conversationId = await createConversation(first.baseUrl);
  const submission = await submit(first.baseUrl, conversationId, 'slow executor');
  await started.promise;
  const shutdownStarted = Date.now();
  await first.app.close();
  assert.ok(Date.now() - shutdownStarted < 1800, 'shutdown should not wait for an uncooperative executor');
  await delay(300);

  const restarted = await startApp(tempDirectory, { async run() { return completeUsage; } }, 'bounded-shutdown.sqlite');
  const turn = await json<{ turn: { status: string } }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}`),
  );
  assert.equal(turn.turn.status, 'interrupted');
  const messages = await json<{ messages: { role: string; content: string }[] }>(
    await fetch(`${restarted.baseUrl}/conversations/${conversationId}/messages`),
  );
  assert.equal(messages.messages[1].content, 'partial-');
  await restarted.app.close();
});

test('keeps known provider usage when a streamed execution fails', async () => {
  const knownUsage: AgentUsage = {
    requests: 2,
    input_tokens: 14,
    cached_input_tokens: 4,
    output_tokens: 6,
    reasoning_tokens: 2,
    total_tokens: 20,
    elapsed_ms: 40,
    usage_status: 'partial',
  };
  const executor: AgentExecutor = {
    async run(_history, onDelta) {
      onDelta('partial answer');
      throw new AgentExecutionError('stream failed after response usage arrived', knownUsage);
    },
  };
  const { app, baseUrl } = await startApp(tempDirectory, executor, 'failed-usage.sqlite');
  const conversationId = await createConversation(baseUrl);
  const submission = await submit(baseUrl, conversationId, 'question');
  const status = await waitForStatus(baseUrl, conversationId, submission.body.turn.id, ['failed']);
  assert.equal(status, 'failed');
  const turn = await json<{ turn: { usage: AgentUsage; usage_status: string } }>(
    await fetch(`${baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}`),
  );
  assert.equal(turn.turn.usage_status, 'partial');
  assert.equal(turn.turn.usage.input_tokens, 14);
  assert.equal(turn.turn.usage.requests, 2);
  const usage = await json<{ usage: { totals: AgentUsage } }>(
    await fetch(`${baseUrl}/conversations/${conversationId}/usage`),
  );
  assert.equal(usage.usage.totals.total_tokens, 20);
  await app.close();
});

test('bounds shutdown when an SSE client stops reading while backpressured', async () => {
  const started = deferred();
  const emitLargeEvent = deferred();
  const executor: AgentExecutor = {
    run(_history, onDelta, signal) {
      started.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        void emitLargeEvent.promise.then(() => onDelta('x'.repeat(32_000_000)));
      });
    },
  };
  const { app, baseUrl } = await startApp(tempDirectory, executor, 'stalled-sse.sqlite');
  const conversationId = await createConversation(baseUrl);
  const submission = await submit(baseUrl, conversationId, 'large event');
  await started.promise;

  const serverResponseClosed = deferred();
  const responsePrototype = ServerResponse.prototype as unknown as { write: (...args: unknown[]) => boolean };
  const originalWrite = responsePrototype.write;
  let blockedResponse = false;
  responsePrototype.write = function (this: ServerResponse, chunk: unknown, ...args: unknown[]) {
    const writable = originalWrite.call(this, chunk, ...args);
    if (!writable && String(chunk).startsWith('id: ')) {
      blockedResponse = true;
      this.once('close', () => serverResponseClosed.resolve());
    }
    return writable;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(
        `${baseUrl}/conversations/${conversationId}/turns/${submission.body.turn.id}/events`,
        { headers: { connection: 'close' } },
        (response) => {
          response.pause();
          resolve();
        },
      );
      request.on('error', reject);
      request.end();
    });
    emitLargeEvent.resolve();
    for (let count = 0; count < 100 && !blockedResponse; count++) await delay(10);
    assert.equal(blockedResponse, true, 'the paused client should cause SSE write backpressure');

    const shutdownStarted = Date.now();
    await app.close();
    assert.ok(Date.now() - shutdownStarted < 2_500, 'a stalled SSE reader must not block shutdown');
    await serverResponseClosed.promise;
  } finally {
    responsePrototype.write = originalWrite;
    if (app.server.listening) await app.close();
  }
});

test('waits for SSE response drain before writing further events', async () => {
  class DelayedWritable extends Writable {
    readonly chunks: string[] = [];
    private pendingWrite: ((error?: Error | null) => void) | undefined;

    constructor() {
      super({ highWaterMark: 1 });
    }

    _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      this.chunks.push(chunk.toString());
      this.pendingWrite = callback;
    }

    release() {
      const callback = this.pendingWrite;
      this.pendingWrite = undefined;
      callback?.();
    }
  }

  const response = new DelayedWritable();
  const pending = writeEvent(response as unknown as import('node:http').ServerResponse, {
    id: 1,
    event: 'delta',
    data: JSON.stringify({ text: 'slow' }),
  });
  await delay(10);
  assert.equal(response.chunks.length, 1);
  response.release();
  assert.equal(await pending, true);
  assert.match(response.chunks[0], /event: delta/);
  response.end();
});
test('preserves Fastify client error statuses for unsupported and oversized requests', async () => {
  const { app, baseUrl } = await startApp(tempDirectory, { async run() { return completeUsage; } }, 'client-errors.sqlite');
  const conversationId = await createConversation(baseUrl);
  const unsupported = await fetch(`${baseUrl}/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: 'not json',
  });
  assert.equal(unsupported.status, 415);

  const oversized = await fetch(`${baseUrl}/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'x'.repeat(1_100_000) }),
  });
  assert.equal(oversized.status, 413);
  await app.close();
});

test('indexes message updates by turn and role for streamed deltas', () => {
  const database = new FactoryDatabase(':memory:');
  try {
    const plan = database.connection.prepare(
      "EXPLAIN QUERY PLAN SELECT rowid FROM messages WHERE turn_id=? AND role='assistant'",
    ).all('turn') as { detail: string }[];
    assert.match(plan.map(({ detail }) => detail).join(' '), /messages_by_turn_role/);
  } finally {
    database.close();
  }
});

test('server handles signals and configures shared agent defaults or explicit role models', async () => {
  for (const [signal, expectedCode, configuredModels, expectedModels] of [
    ['SIGINT', 130, undefined, ['gpt-6-luna', 'gpt-6-luna', 'gpt-6-luna']],
    ['SIGTERM', 143, ['owner-override', 'engineering-override', 'qa-override'],
      ['owner-override', 'engineering-override', 'qa-override']],
  ] as const) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      FACTORY_DATABASE_PATH: join(tempDirectory, `signal-${signal}.sqlite`),
    };
    const modelVariables = ['OPENAI_MODEL', 'FACTORY_ENGINEERING_MODEL', 'FACTORY_QA_MODEL'] as const;
    modelVariables.forEach((variable, index) => {
      const value = configuredModels?.[index];
      if (value) env[variable] = value;
      else delete env[variable];
    });
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: new URL('..', import.meta.url),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.resume();
    const started = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Factory server did not start')), 5000);
      child.stdout.on('data', (chunk: string) => {
        if (stdout.includes('Factory API listening')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    await started;
    assert.ok(stdout.includes(`model=${expectedModels[0]}`), `Unexpected Product Owner model: ${stdout}`);
    assert.ok(stdout.includes(`engineering_model=${expectedModels[1]}`), `Unexpected Engineering model: ${stdout}`);
    assert.ok(stdout.includes(`qa_model=${expectedModels[2]}`), `Unexpected QA model: ${stdout}`);
    const closed = once(child, 'close');
    child.kill(signal);
    const exit = await Promise.race([
      closed,
      delay(5000).then(() => { child.kill('SIGKILL'); throw new Error(`Server did not close on ${signal}`); }),
    ]) as [number | null, NodeJS.Signals | null];
    assert.equal(exit[0], expectedCode, `${signal} child output: ${stdout}`);
    assert.equal(exit[1], null);
  }
});

test('startup recovery accurately marks an uncleanly interrupted SQLite turn', async () => {
  const path = join(tempDirectory, 'unclean.sqlite');
  const database = new FactoryDatabase(path);
  const timestamp = new Date().toISOString();
  database.connection.prepare('INSERT INTO conversations(id, created_at, updated_at) VALUES (?, ?, ?)')
    .run('conversation', timestamp, timestamp);
  database.connection.prepare(
    'INSERT INTO turns(id, conversation_id, status, model, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('turn', 'conversation', 'running', 'test-model', timestamp);
  database.close();

  const { app, baseUrl } = await startApp(tempDirectory, { async run() { return completeUsage; } }, 'unclean.sqlite');
  const response = await fetch(`${baseUrl}/conversations/conversation/turns/turn`);
  const { turn } = await json<{ turn: { status: string; error: string } }>(response);
  assert.equal(turn.status, 'interrupted');
  assert.match(turn.error, /restarted/);
  const eventsResponse = await fetch(`${baseUrl}/conversations/conversation/turns/turn/events`);
  const events = await eventsResponse.text();
  assert.match(events, /event: interrupted/);
  await app.close();
});

test('persists mission fields and stable identity, and supports draft refinement to ready', async () => {
  const executor: AgentExecutor = { async run() { return completeUsage; } };
  const databasePath = join(tempDirectory, 'missions.sqlite');
  const service = new ConversationService({ databasePath, executor, model: 'test-model' });
  const conversation = service.createConversation();
  const draft = service.createMission(conversation.id, {
    title: 'Improve onboarding',
    objective: 'Help new users complete setup',
    requirements: ['Keep the current account flow'],
    constraints: ['Do not add a new dependency'],
  });
  assert.equal(draft.status, 'draft');
  assert.equal(draft.conversation_id, conversation.id);
  assert.deepEqual(draft.acceptance_criteria, []);
  assert.throws(() => service.refineMission(draft.id, { status: 'ready' }), /acceptance criteria/);
  assert.throws(() => service.refineMission(draft.id, {
    acceptance_criteria: ['  ', '\t\n'], status: 'ready',
  }), /acceptance criteria/);
  assert.throws(() => service.createMission(conversation.id, {
    title: 'Empty criteria', objective: 'Must not be marked ready',
    acceptance_criteria: ['  '], status: 'ready',
  }), /acceptance criteria/);
  const refined = service.refineMission(draft.id, {
    acceptance_criteria: ['A new user can complete setup without assistance'],
    status: 'ready',
  });
  assert.equal(refined.id, draft.id);
  assert.equal(refined.status, 'ready');
  assert.equal(refined.title, draft.title);
  assert.equal(refined.conversation_id, conversation.id);
  assert.deepEqual(service.listMissions().map(({ id }) => id), [draft.id]);
  await service.close();

  const resumed = new ConversationService({ databasePath, executor, model: 'test-model' });
  assert.deepEqual(resumed.getMission(draft.id), refined);
  await resumed.close();
});

test('Product Owner SDK tools create, retrieve, list and refine persistent missions', async () => {
  const executor: AgentExecutor = { async run() { return completeUsage; } };
  const service = new ConversationService({
    databasePath: join(tempDirectory, 'mission-tools.sqlite'), executor, model: 'test-model',
  });
  const conversation = service.createConversation();
  try {
    const tools = createProductOwnerTools(service, conversation.id, 'factory-test-turn');
    const call = async (name: string, input: object = {}) => {
      const selected = tools.find((item) => item.name === name)!;
      const result = await selected.invoke({} as never, JSON.stringify(input));
      return typeof result === 'string' ? JSON.parse(result) as unknown : result;
    };
    const created = await call('create_mission', {
      title: 'Search', objective: 'Let users find items', requirements: ['Search titles'],
    }) as { id: string; status: string; conversation_id: string };
    assert.equal(created.status, 'draft');
    assert.equal(created.conversation_id, conversation.id);
    assert.equal((await call('get_mission', { mission_id: created.id }) as { id: string }).id, created.id);
    assert.deepEqual((await call('list_missions') as { id: string }[]).map(({ id }) => id), [created.id]);
    const updated = await call('refine_mission', {
      mission_id: created.id,
      objective: 'Let users quickly find items by title',
      acceptance_criteria: ['Matching items are shown for a title query'],
      status: 'ready',
    }) as { id: string; objective: string; status: string };
    assert.equal(updated.id, created.id);
    assert.equal(updated.objective, 'Let users quickly find items by title');
    assert.equal(updated.status, 'ready');
  } finally {
    await service.close();
  }
});

test('mission state stays outside conversation history and tool scope follows the originating conversation', async () => {
  const seen: { history: ChatMessage[]; conversationId: string }[] = [];
  const executor: AgentExecutor = {
    async run(history, _onDelta, _signal, context) {
      assert.ok(context);
      if (history.at(-1)?.content === 'Create a mission') {
        context.missions.createMission(context.conversationId, {
          title: 'Independent mission', objective: 'Persist outside conversation context',
        });
      }
      seen.push({ history, conversationId: context.conversationId });
      return completeUsage;
    },
  };
  const { app, baseUrl } = await startApp(tempDirectory, executor, 'mission-isolation.sqlite');
  try {
    const firstId = await createConversation(baseUrl);
    const secondId = await createConversation(baseUrl);
    // Exercise mission operations through the context passed with each persisted turn.
    await submit(baseUrl, firstId, 'Create a mission');
    await submit(baseUrl, secondId, 'Separate conversation');
    for (let count = 0; count < 100 && seen.length < 2; count++) await delay(10);
    assert.deepEqual(seen.map(({ conversationId }) => conversationId).sort(), [firstId, secondId].sort());
    assert.deepEqual(seen.find(({ conversationId }) => conversationId === firstId)?.history.map(({ role, content }) => ({ role, content })), [
      { role: 'user', content: 'Create a mission' },
    ]);
    assert.deepEqual(seen.find(({ conversationId }) => conversationId === secondId)?.history.map(({ role, content }) => ({ role, content })), [
      { role: 'user', content: 'Separate conversation' },
    ]);
    assert.equal(seen.find(({ conversationId }) => conversationId === secondId)?.history.some(({ content }) => content.includes('Independent mission')), false);
  } finally {
    await app.close();
  }
});


test('mission list and detail endpoints expose stored mission briefs', async () => {
  const service = new ConversationService({
    databasePath: join(tempDirectory, 'mission-api.sqlite'),
    executor: { async run() { return completeUsage; } },
    model: 'test-model',
  });
  const app = createApp(service);
  try {
    const conversation = service.createConversation();
    const mission = service.createMission(conversation.id, {
      title: 'Improve reports',
      objective: 'Make reports easier to scan',
      acceptance_criteria: ['Key findings are visible at a glance'],
      status: 'ready',
    });
    const prematureArchive = await app.inject({ method: 'POST', url: `/missions/${mission.id}/archive` });
    assert.equal(prematureArchive.statusCode, 409);
    const database = new DatabaseSync(join(tempDirectory, 'mission-api.sqlite'));
    database.prepare(`INSERT INTO engineering_executions(execution_id, mission_id, status, usage_json, created_at, updated_at)
      VALUES (?, ?, 'completed', ?, ?, ?)`).run('execution-history', mission.id,
      JSON.stringify({ requests: 3, total_tokens: 27, usage_status: 'complete' }), '2025-01-01', '2025-01-02');
    database.close();

    const listed = await app.inject({ method: 'GET', url: '/missions' });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.json().missions.map(({ id }: { id: string }) => id), [mission.id]);
    const retrieved = await app.inject({ method: 'GET', url: `/missions/${mission.id}` });
    assert.equal(retrieved.statusCode, 200);
    assert.equal(retrieved.json().mission.objective, mission.objective);
    const executionBefore = retrieved.json().mission.engineering_executions;
    const archived = await app.inject({ method: 'POST', url: `/missions/${mission.id}/archive` });
    assert.equal(archived.statusCode, 200);
    assert.equal(archived.json().mission.archived, true);
    assert.equal(archived.json().mission.status, 'ready');
    assert.deepEqual(archived.json().mission.engineering_executions, executionBefore);
    assert.equal((await app.inject({ method: 'GET', url: '/missions' })).json().missions.length, 0);
    const archivedList = await app.inject({ method: 'GET', url: '/missions?archived=true' });
    assert.deepEqual(archivedList.json().missions.map(({ id }: { id: string }) => id), [mission.id]);
    assert.equal(archivedList.json().missions[0].title, mission.title);
    const restored = await app.inject({ method: 'POST', url: `/missions/${mission.id}/restore` });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().mission.archived, false);
    assert.deepEqual(restored.json().mission.engineering_executions, executionBefore);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/missions' })).json().missions.map(({ id }: { id: string }) => id), [mission.id]);
    const missing = await app.inject({ method: 'GET', url: '/missions/unknown/archive' });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});
