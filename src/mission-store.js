import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join, parse as parsePath, resolve } from 'node:path';
import { accumulateAgentTotals, accumulateModelTotals, estimateModelCost, missionReplyEvidenceMessages, modelPrices, providerRequestPending } from './models.js';

import { matchesSavedProviderWait, providerRetryTime, providerWaitEvent, validProviderRetryBudget } from './provider-retry.js';

const outcomeName = /^conversation-outcome-([0-9a-f-]{36})\.json$/i;
const stagedOutcomeName = /^conversation-outcome-([0-9a-f-]{36})\.json\.[0-9a-f-]{36}$/i;
const quietEvents = new Set(['Model response', 'Reported delivery outcome', 'Recorded product guidance', 'GitHub check progress changed']);

export function isActivity(message) { return !quietEvents.has(message); }

export function historyRange(total, { after, before, limit }) {
  const end = before === null ? total : Math.min(before, total);
  const start = after === null ? Math.max(0, end - limit) : Math.min(after, total);
  return { start, end: Math.min(end, start + limit) };
}

export function missionStore(data, prices = modelPrices()) {
  const location = resolve(data);
  const owner = process.getuid?.();
  if (owner !== undefined) {
    const root = parsePath(location).root;
    const trustedOwners = new Set([owner, 0, lstatSync(root).uid]);
    const parents = [];
    for (let parent = dirname(location); parent !== root; parent = dirname(parent)) parents.push(parent);
    parents.push(root);
    for (const parent of parents.reverse()) {
      const entry = lstatSync(parent);
      // In a sticky directory, only the trusted directory owner or entry owner
      // can replace the child. Both owners are checked on this path.
      if (!entry.isDirectory() || !trustedOwners.has(entry.uid) || ((entry.mode & 0o022) && !(entry.mode & 0o1000))) {
        throw new Error('FACTORY_DATA must have trusted parent directories without replaceable entries');
      }
    }
  }
  const directory = lstatSync(location);
  if (!directory.isDirectory() || (owner !== undefined && ((directory.mode & 0o777) !== 0o700 || directory.uid !== owner))) {
    throw new Error('FACTORY_DATA must be a directory owned by the factory user with permissions 0700');
  }
  const databasePath = join(location, 'missions.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = lstatSync(databasePath + suffix, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1 || (owner !== undefined && file.uid !== owner))) {
      throw new Error('Factory database and SQLite journal files must be regular files owned by the factory user with one link');
    }
  }
  const pricingSignature = createHash('sha256')
    .update(JSON.stringify([...prices].sort(([a], [b]) => a.localeCompare(b))))
    .update('agent execution counts v1')
    .digest('hex');
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS mission (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversation (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversation_event (
      conversation_id TEXT NOT NULL REFERENCES conversation(id),
      sequence INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (conversation_id, sequence)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS conversation_event_attempt ON conversation_event (
      conversation_id, json_extract(body, '$.replyAttemptId'), sequence DESC
    );
    CREATE INDEX IF NOT EXISTS conversation_event_chain ON conversation_event (
      conversation_id, json_extract(body, '$.sourceMessageId'), json_extract(body, '$.replyChainId'), sequence
    );
    CREATE UNIQUE INDEX IF NOT EXISTS conversation_event_identity ON conversation_event (
      conversation_id, json_extract(body, '$.eventId')
    );
    CREATE TABLE IF NOT EXISTS mission_event (
      mission_id TEXT NOT NULL REFERENCES mission(id),
      sequence INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (mission_id, sequence)
    ) WITHOUT ROWID;
  `);
  const saveConversationRow = db.prepare('INSERT INTO conversation VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  const getConversation = db.prepare('SELECT body FROM conversation WHERE id = ?');
  const appendConversationEvent = db.prepare(`
    INSERT INTO conversation_event
    SELECT ?, coalesce(max(sequence), 0) + 1, ? FROM conversation_event WHERE conversation_id = ?
      ON CONFLICT (conversation_id, json_extract(body, '$.eventId')) DO NOTHING
  `);
  const lastConversationEvent = db.prepare('SELECT max(sequence) AS sequence FROM conversation_event WHERE conversation_id = ?');
  const hasConversationEvent = db.prepare(
    "SELECT 1 FROM conversation_event WHERE conversation_id = ? AND json_extract(body, '$.eventId') = ?");
  const conversationEventBatch = db.prepare(`
    SELECT sequence, body FROM conversation_event WHERE conversation_id = ? AND sequence > ? AND sequence <= ?
    ORDER BY sequence LIMIT 32
  `);
  const replyAttemptEvents = db.prepare(`
    SELECT body FROM conversation_event
    WHERE conversation_id = ? AND json_extract(body, '$.replyAttemptId') = ?
    ORDER BY sequence DESC
  `);
  const previousReplyEvents = db.prepare(`
    SELECT body FROM conversation_event INDEXED BY conversation_event_chain
    WHERE conversation_id = ? AND json_extract(body, '$.sourceMessageId') = ?
      AND json_extract(body, '$.replyChainId') = ? AND json_extract(body, '$.replyAttemptId') <> ?
      AND json_extract(body, '$.role') = 'Product Owner'
      AND json_extract(body, '$.message') IN (${missionReplyEvidenceMessages.map(() => '?').join(', ')})
    ORDER BY sequence
  `);
  const allConversations = db.prepare(`
    SELECT body FROM conversation WHERE json_extract(body, '$.status') IN ('working', 'waiting-provider')
      OR json_type(body, '$.deferredReplyEvent') = 'object'
      OR json_extract(body, '$.providerEvidencePending') = 1
  `);
  const conversationSummaries = db.prepare(`
    SELECT json_remove(body, '$.messages', '$.error', '$.activeReplyAttemptId', '$.deferredReplyEvent', '$.deferredTurnEvents',
      '$.safeReplyRecovery', '$.providerRetryBudget', '$.providerEvidencePending', '$.replyChainId', '$.inspectionSelection', '$.inlineProviderCooldown') AS body
    FROM conversation ORDER BY json_extract(body, '$.updatedAt') DESC, rowid DESC
  `);
  const conversationMissions = db.prepare(`
    SELECT body FROM mission WHERE json_extract(body, '$.conversationId') = ? ORDER BY rowid DESC
  `);
  const upsert = db.prepare('INSERT INTO mission VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  const insertEvent = db.prepare('INSERT INTO mission_event VALUES (?, ?, ?)');
  const get = db.prepare('SELECT body FROM mission WHERE id = ?');
  const eventsAfter = db.prepare('SELECT body FROM mission_event WHERE mission_id = ? AND sequence > ? ORDER BY sequence');
  const lastMissionEvent = db.prepare('SELECT max(sequence) AS sequence FROM mission_event WHERE mission_id = ?');
  const missionEventBatch = db.prepare(`
    SELECT sequence, body FROM mission_event WHERE mission_id = ? AND sequence > ? AND sequence <= ?
    ORDER BY sequence LIMIT 32
  `);
  const eventCount = db.prepare('SELECT coalesce(max(sequence), 0) AS total FROM mission_event WHERE mission_id = ?');
  const eventRange = db.prepare(`SELECT body FROM mission_event WHERE mission_id = ?
    AND sequence > ? AND sequence <= ? ORDER BY sequence`);
  const all = db.prepare('SELECT body FROM mission ORDER BY rowid DESC');
  const pendingGitHubWaits = db.prepare("SELECT body FROM mission WHERE json_extract(body, '$.status')  IN ('awaiting-review', 'awaiting-checks')");
  const pendingDeployments = db.prepare(`
    SELECT body FROM mission WHERE json_extract(body, '$.status') = 'delivered'
      AND json_extract(body, '$.deployment.state') = 'pending'
  `);
  const summaries = db.prepare(`
    SELECT body, coalesce((SELECT max(sequence) FROM mission_event WHERE mission_id = mission.id), 0) AS eventCount
    FROM mission WHERE coalesce(json_extract(body, '$.archived'), 0) = ? ORDER BY rowid DESC
  `);
  const parse = row => JSON.parse(row.body);
  function priced(event) {
    const evidence = event.evidence;
    if (event.message !== 'Model response' || !evidence?.model || evidence.cost ||
        (evidence.serviceTier && !['default', 'standard'].includes(evidence.serviceTier))) return event;
    const cost = estimateModelCost(prices, evidence.model, evidence.model, evidence.usage);
    return cost ? { ...event, evidence: { ...evidence, cost: { ...cost, reconstructed: true } } } : event;
  }
  const events = (id, after = 0) => eventsAfter.all(id, after).map(row => priced(parse(row)));
  const hydrate = mission => ({ ...mission, events: events(mission.id) });
  function eventSnapshot(id, last, selectBatch, readEvent = parse) {
    const through = last.get(id).sequence ?? 0;
    const batch = after => selectBatch.all(id, after, through)
      .map(row => ({ sequence: row.sequence, event: readEvent(row) }));
    const first = batch(0);
    return (function* () {
      let rows = first;
      while (rows.length) {
        for (const { event } of rows) yield event;
        const cursor = rows.at(-1).sequence;
        if (cursor >= through) return;
        rows = batch(cursor);
      }
    })();
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* Preserve the write error. */ }
      }
      throw error;
    }
  }
  function save(mission) {
    const { events, ...metadata } = mission;
    upsert.run(mission.id, JSON.stringify({ ...metadata, pricingSignature }));
  }

  // Older releases stored every event in the mission JSON. Move the complete
  // history in one transaction so an interrupted upgrade can safely retry.
  const legacy = db.prepare("SELECT id FROM mission WHERE json_type(body, '$.events') = 'array'");
  try {
    for (const row of legacy.all()) {
      const mission = parse(get.get(row.id));
      mission.createdAt ??= mission.events[0]?.at;
      mission.updatedAt ??= mission.events.at(-1)?.at;
      const pricedEvents = mission.events.map(priced);
      mission.modelTotals = accumulateModelTotals(undefined, pricedEvents);
      mission.agentTotals = accumulateAgentTotals(undefined, pricedEvents);
      mission.currentActivity = mission.events.findLast(event => event.message && isActivity(event.message))?.message ??
        mission.currentActivity;
      transaction(() => {
        for (const [index, event] of mission.events.entries()) {
          insertEvent.run(mission.id, index + 1, JSON.stringify(event));
        }
        save(mission);
      });
    }
    // Recompute historical summaries after a rate or aggregation change while
    // keeping the original evidence available in the run log.
    const staleTotals = db.prepare(`
      SELECT id FROM mission
      WHERE json_extract(body, '$.pricingSignature') IS NOT ?
         OR json_type(body, '$.modelTotals') IS NULL
         OR json_type(body, '$.agentTotals') IS NULL
    `);
    for (const row of staleTotals.all(pricingSignature)) {
      const mission = parse(get.get(row.id));
      const pricedEvents = events(mission.id);
      mission.modelTotals = accumulateModelTotals(undefined, pricedEvents);
      mission.agentTotals = accumulateAgentTotals(undefined, pricedEvents);
      save(mission);
    }
  } catch (error) {
    db.close();
    throw error;
  }

  function saveConversation(conversation) {
    saveConversationRow.run(conversation.id, JSON.stringify(conversation));
  }

  function appendConversationEvents(id, entries, updatedConversation) {
    transaction(() => {
      for (const event of entries) appendConversationEvent.run(id, JSON.stringify(event), id);
      if (updatedConversation) saveConversation(updatedConversation);
    });
  }

  function outcomePath(id) {
    const name = `conversation-outcome-${id}.json`;
    if (!outcomeName.test(name)) throw new Error('Invalid conversation outcome ID');
    return join(location, name);
  }
  const stagedOutcomeFiles = new Map();
  const stagedWrites = new Map();
  function syncOutcomeDirectory() {
    const directory = openSync(location, 'r');
    try { fsyncSync(directory); }
    finally { closeSync(directory); }
  }

  function saveUnresolvedReply(id, outcome) {
    const path = outcomePath(id);
    const identity = outcome.event.eventId ?? outcome.event.replyAttemptId;
    const previous = stagedWrites.get(id);
    const reusable = previous && previous.identity === identity;
    const temporary = reusable ? previous.path : path + '.' + randomUUID();
    let flushed = reusable;
    try {
      if (!reusable) {
        writeFileSync(temporary, JSON.stringify(outcome), { mode: 0o600, flag: 'wx', flush: true });
        flushed = true;
        stagedWrites.set(id, { identity, path: temporary });
        const staged = stagedOutcomeFiles.get(id) ?? [];
        stagedOutcomeFiles.set(id, [...staged, basename(temporary)]);
      }
      syncOutcomeDirectory();
      renameSync(temporary, path);
      stagedWrites.delete(id);
      stagedOutcomeFiles.set(id, (stagedOutcomeFiles.get(id) ?? []).filter(name => name !== basename(temporary)));
      syncOutcomeDirectory();
    } catch (error) {
      if (flushed) error.journalRetained = true;
      throw error;
    } finally {
      if (!flushed) rmSync(temporary, { force: true });
    }
  }

  function readOutcome(path) {
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || (owner !== undefined && (file.uid !== owner || (file.mode & 0o777) !== 0o600))) {
      throw new Error('Conversation outcome file is not private');
    }
    const outcome = JSON.parse(readFileSync(path, 'utf8'));
    const event = outcome?.event;
    const waiting = outcome?.status === 'waiting-provider';
    const waitMatches = waiting && event?.message === providerWaitEvent &&
      typeof outcome.providerRetryAt === 'string' && Number.isFinite(Date.parse(outcome.providerRetryAt)) &&
      outcome.providerRetryAt === event.evidence?.retryAt &&
      Date.parse(outcome.providerRetryAt) === providerRetryTime(event.evidence?.failure) &&
      validProviderRetryBudget(outcome.providerRetryBudget);
    const terminalMatches = ['blocked', 'failed', 'interrupted'].includes(outcome?.status) &&
      ['Product Owner reply interrupted', 'Product Owner reply failed'].includes(event?.message) &&
      typeof event.evidence?.message === 'string' && outcome.providerRetryAt === undefined;
    if ((!waitMatches && !terminalMatches) ||
        typeof event?.replyAttemptId !== 'string' || !event.replyAttemptId ||
        typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at)) ||
        (outcome.providerRetryBudget !== undefined && !validProviderRetryBudget(outcome.providerRetryBudget)) ||
        (outcome.safeReplyRecovery !== undefined && (outcome.safeReplyRecovery !== true ||
          outcome.status !== 'interrupted' || event.message !== 'Product Owner reply interrupted')) ||
        (outcome.deferredTurnEvents !== undefined && (!Array.isArray(outcome.deferredTurnEvents) ||
          outcome.deferredTurnEvents.some(entry => !entry || typeof entry.role !== 'string' ||
            typeof entry.message !== 'string' || typeof entry.at !== 'string' ||
            !Number.isFinite(Date.parse(entry.at)) || entry.replyAttemptId !== event.replyAttemptId)))) {
      throw new Error('Conversation outcome file is incomplete');
    }
    return outcome;
  }

  function unresolvedReplies(conversationId) {
    const files = new Map();
    for (const name of readdirSync(location)) {
      const match = outcomeName.exec(name) ?? stagedOutcomeName.exec(name);
      if (!match) continue;
      const id = match[1];
      if (conversationId !== undefined && id !== conversationId) continue;
      if (!files.has(id)) files.set(id, []);
      files.get(id).push(name);
    }
    return [...files].map(([id, names]) => {
      try {
        const canonical = outcomePath(id);
        const staged = names.filter(name => stagedOutcomeName.test(name));
        if (!staged.length) return [id, readOutcome(canonical)];
        stagedOutcomeFiles.set(id, staged);
        let conversation;
        let unresolved;
        try {
          const row = getConversation.get(id);
          conversation = row && parse(row);
        } catch { return [id, { stageValidationPending: true }]; }
        const active = conversation?.activeReplyAttemptId;
        if (conversation?.status === 'ready' && !active) {
          removeUnresolvedReply(id);
          return;
        }
        const records = names.map(name => ({ name, outcome: readOutcome(join(location, name)) }));
        const deferred = new Set([conversation?.deferredReplyEvent, ...(conversation?.deferredTurnEvents ?? [])]
          .map(event => event?.eventId).filter(Boolean));
        try {
          unresolved = records.filter(({ outcome }) => !outcome.event.eventId ||
            !deferred.has(outcome.event.eventId) && !hasConversationEvent.get(id, outcome.event.eventId));
        } catch { return [id, { stageValidationPending: true }]; }
        if (!unresolved.length) {
          removeUnresolvedReply(id);
          return;
        }
        const matches = outcome => outcome.event.replyAttemptId === active || matchesSavedProviderWait(conversation, outcome);
        const matching = unresolved.filter(({ outcome }) => matches(outcome)).map(({ outcome }) => outcome);
        if (!matching.length || unresolved.some(({ name, outcome }) => stagedOutcomeName.test(name) && !matches(outcome)) ||
            new Set(matching.map(outcome => JSON.stringify(outcome))).size !== 1) {
          throw new Error('Staged conversation outcome does not identify a single active reply');
        }
        return [id, matching[0]];
      } catch (error) {
        console.error(`Could not read conversation outcome ${id}: ${error.message}`);
        return [id, undefined];
      }
    }).filter(Boolean);
  }

  function removeUnresolvedReply(id) {
    for (const name of stagedOutcomeFiles.get(id) ?? []) rmSync(join(location, name), { force: true });
    stagedOutcomeFiles.delete(id);
    stagedWrites.delete(id);
    rmSync(outcomePath(id), { force: true });
  }

  return {
    saveConversation,
    saveUnresolvedReply,
    unresolvedReplies,
    removeUnresolvedReply,
    appendConversationEvents,
    appendConversationEvent: (id, event, updatedConversation) => appendConversationEvents(id, [event], updatedConversation),
    conversationEvents: id => eventSnapshot(id, lastConversationEvent, conversationEventBatch),
    previousReplyEvents: (id, sourceId, chainId, attemptId) =>
      previousReplyEvents.all(id, sourceId, chainId, attemptId, ...missionReplyEvidenceMessages).map(parse),
    readConversation: id => {
      const row = getConversation.get(id);
      return row && parse(row);
    },
    providerReplyPending(id, attemptId) {
      const diagnostics = new Map();
      for (const row of replyAttemptEvents.iterate(id, attemptId)) {
        const event = parse(row);
        const pending = providerRequestPending(event);
        const requestId = event.evidence?.clientRequestId;
        if (pending !== undefined) return pending ? diagnostics.get(requestId) ?? event : false;
        if (requestId && !diagnostics.has(requestId) &&
            ['Model transport failed', 'Model request interrupted'].includes(event.message)) diagnostics.set(requestId, event);
      }
      return false;
    },
    pendingConversations: () => allConversations.all().map(parse),
    conversationSummaries: () => conversationSummaries.all().map(parse),
    conversationMissions: id => conversationMissions.all(id).map(parse),
    list: () => all.all().map(row => hydrate(parse(row))),
    pendingGitHubWaits: () => pendingGitHubWaits.all().map(parse),
    pendingDeployments: () => pendingDeployments.all().map(parse),
    listSummaries: archived => summaries.all(Number(archived)).map(row => ({ ...parse(row), eventCount: row.eventCount })),
    active: idleStatuses => all.all().map(parse).filter(mission => !idleStatuses.has(mission.status)).map(hydrate),
    read: id => {
      const row = get.get(id);
      return row && hydrate(parse(row));
    },
    history: (id, after) => {
      const row = get.get(id);
      return row && { ...parse(row), events: events(id, after) };
    },
    historyPage(id, query) {
      const row = get.get(id);
      if (!row) return;
      const { total } = eventCount.get(id);
      const { start, end } = historyRange(total, query);
      return { ...parse(row), after: start, total, events: eventRange.all(id, start, end).map(row => priced(parse(row))) };
    },
    exportMission(id) {
      const row = get.get(id);
      return row && { metadata: parse(row),
        events: eventSnapshot(id, lastMissionEvent, missionEventBatch, event => priced(parse(event))) };
    },
    save,
    append(mission, events, conversation) {
      const pricedEvents = events.map(priced);
      const modelTotals = accumulateModelTotals(structuredClone(mission.modelTotals), pricedEvents);
      const agentTotals = accumulateAgentTotals(structuredClone(mission.agentTotals), pricedEvents);
      transaction(() => {
        if (conversation) saveConversation(conversation);
        save({ ...mission, modelTotals, agentTotals });
        for (const [index, event] of events.entries()) {
          insertEvent.run(mission.id, mission.events.length + index + 1, JSON.stringify(event));
        }
      });
      mission.modelTotals = modelTotals;
      mission.agentTotals = agentTotals;
      for (const event of events) mission.events.push(event);
    },
    close: () => db.close()
  };
}
