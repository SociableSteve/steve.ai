import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { accumulateAgentTotals, accumulateModelTotals, estimateModelCost, modelPrices } from './models.js';

const quietEvents = new Set(['Model response', 'Reported delivery outcome', 'Recorded product guidance', 'GitHub check progress changed']);

export function isActivity(message) { return !quietEvents.has(message); }

export function historyRange(total, { after, before, limit }) {
  const end = before === null ? total : Math.min(before, total);
  const start = after === null ? Math.max(0, end - limit) : Math.min(after, total);
  return { start, end: Math.min(end, start + limit) };
}

export function missionStore(data, prices = modelPrices()) {
  const pricingSignature = createHash('sha256')
    .update(JSON.stringify([...prices].sort(([a], [b]) => a.localeCompare(b))))
    .update('agent execution counts v1')
    .digest('hex');
  const db = new DatabaseSync(join(data, 'missions.sqlite'));
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS mission (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversation (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mission_event (
      mission_id TEXT NOT NULL REFERENCES mission(id),
      sequence INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (mission_id, sequence)
    ) WITHOUT ROWID;
  `);
  const saveConversationRow = db.prepare('INSERT INTO conversation VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  const getConversation = db.prepare('SELECT body FROM conversation WHERE id = ?');
  const allConversations = db.prepare("SELECT body FROM conversation WHERE json_extract(body, '$.status') = 'working'");
  const conversationSummaries = db.prepare(`
    SELECT json_remove(body, '$.messages', '$.error') AS body
    FROM conversation ORDER BY json_extract(body, '$.updatedAt') DESC, rowid DESC
  `);
  const conversationMissions = db.prepare(`
    SELECT body FROM mission WHERE json_extract(body, '$.conversationId') = ? ORDER BY rowid DESC
  `);
  const upsert = db.prepare('INSERT INTO mission VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  const insertEvent = db.prepare('INSERT INTO mission_event VALUES (?, ?, ?)');
  const get = db.prepare('SELECT body FROM mission WHERE id = ?');
  const eventsAfter = db.prepare('SELECT body FROM mission_event WHERE mission_id = ? AND sequence > ? ORDER BY sequence');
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
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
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

  return {
    saveConversation,
    readConversation: id => {
      const row = getConversation.get(id);
      return row && parse(row);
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
