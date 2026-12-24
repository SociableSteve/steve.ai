import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { conversations } from '../src/conversations.js';
import { missionStore } from '../src/mission-store.js';

test('archive round-trip persists archived listing state and retains conversation messages', async t => {
  const data = await mkdtemp(join(tmpdir(), 'steve-conversation-archive-'));
  const store = missionStore(data);
  const service = conversations({ store, repository: 'example/workspace', base: 'main', maxRunMs: 1000,
    listMissions: () => [], canResumeMission: () => false,
    async agent() { throw new Error('No agent call expected'); } });
  let storeOpen = true;
  t.after(async () => {
    await service.close();
    if (storeOpen) store.close();
    await rm(data, { recursive: true, force: true });
  });

  const thread = service.create();
  const messages = [{ role: 'Human', text: 'Keep this message.' }, { role: 'Product Owner', text: 'And this reply.' }];
  store.saveConversation({ ...thread, messages });

  const archived = service.archive(thread.id, true);
  assert.equal(archived.archived, true);
  assert.deepEqual(service.list().map(({ id }) => id), []);
  assert.deepEqual(service.list(true).map(({ id }) => id), [thread.id]);

  // Reopen the real SQLite store to ensure archive state and the full transcript survive persistence.
  await service.close();
  store.close();
  storeOpen = false;
  const reopened = missionStore(data);
  const restored = conversations({ store: reopened, repository: 'example/workspace', base: 'main', maxRunMs: 1000,
    listMissions: () => [], canResumeMission: () => false });
  try {
    assert.deepEqual(restored.list(true).map(({ id }) => id), [thread.id]);
    assert.deepEqual(restored.get(thread.id).messages, messages);
    const active = restored.archive(thread.id, false);
    assert.equal(active.archived, false);
    assert.deepEqual(restored.list().map(({ id }) => id), [thread.id]);
    assert.deepEqual(restored.list(true), []);
    assert.deepEqual(restored.get(thread.id).messages, messages);
  } finally {
    await restored.close();
    reopened.close();
  }
});
