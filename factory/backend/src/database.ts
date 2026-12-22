import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { conversationTitleFromContent, FALLBACK_CONVERSATION_TITLE, isCreationDateTitle } from './conversation-title.ts';

function processStartIdentity(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

export type Role = 'user' | 'assistant';
export type TurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
export type ConversationMessage = {
  id: string;
  conversation_id: string;
  turn_id: string | null;
  role: Role;
  content: string;
  created_at: string;
  last_event_id: number;
};
export type Turn = {
  id: string;
  conversation_id: string;
  status: TurnStatus;
  model: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  usage_json: string;
  usage_status: 'complete' | 'partial';
};
export type Usage = {
  requests: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  elapsed_ms: number;
};
export type StoredEvent = { id: number; event: string; data: string };

export class FactoryDatabase {
  readonly connection: DatabaseSync;
  private ownerId: string | undefined;

  private migrateEngineeringExecutions() {
    this.connection.exec('BEGIN IMMEDIATE');
    try {
      this.migrateEngineeringExecutionSchema();
      this.connection.exec('COMMIT');
    } catch (error) {
      this.connection.exec('ROLLBACK');
      throw error;
    }
  }

  private migrateEngineeringExecutionSchema() {
    const tableExists = (name: string) => Boolean(this.connection.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    ).get(name));
    const columns = (name: string) => this.connection.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
    let executionColumns = tableExists('engineering_executions') ? columns('engineering_executions') : [];
    let legacyExists = tableExists('engineering_executions_legacy');
    if (executionColumns.length && !executionColumns.some(({ name }) => name === 'execution_id')) {
      if (legacyExists) throw new Error('Both legacy engineering tables exist; refusing to discard repository recovery state');
      this.connection.exec('ALTER TABLE engineering_executions RENAME TO engineering_executions_legacy');
      legacyExists = true;
    }
    this.connection.exec(`
      CREATE TABLE IF NOT EXISTS engineering_executions (
        execution_id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('queued','preparing','implementing','verifying','publishing','completed','failed','budget_exhausted')),
        progress_json TEXT NOT NULL DEFAULT '[]', usage_json TEXT NOT NULL DEFAULT '{}', verification_json TEXT NOT NULL DEFAULT '[]',
        attempts_json TEXT NOT NULL DEFAULT '[]',
        repository_url TEXT, branch TEXT, worktree_path TEXT, commit_sha TEXT, pull_request_number INTEGER,
        pull_request_url TEXT, pull_request_title TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
      );
    `);
    executionColumns = columns('engineering_executions');
    if (!executionColumns.some(({ name }) => name === 'attempts_json'))
      this.connection.exec("ALTER TABLE engineering_executions ADD COLUMN attempts_json TEXT NOT NULL DEFAULT '[]'");
    if (!executionColumns.some(({ name }) => name === 'model'))
      this.connection.exec('ALTER TABLE engineering_executions ADD COLUMN model TEXT');
    if (!executionColumns.some(({ name }) => name === 'attempt_usage_json'))
      this.connection.exec('ALTER TABLE engineering_executions ADD COLUMN attempt_usage_json TEXT');
    if (!executionColumns.some(({ name }) => name === 'remediation_scope'))
      this.connection.exec('ALTER TABLE engineering_executions ADD COLUMN remediation_scope TEXT');
    if (legacyExists) this.restoreLegacyEngineeringExecutions(columns('engineering_executions_legacy').map(({ name }) => name));
    this.connection.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_engineering_execution ON engineering_executions(mission_id)
        WHERE status IN ('queued','preparing','implementing','verifying','publishing');
      CREATE INDEX IF NOT EXISTS engineering_executions_by_status ON engineering_executions(status, created_at);
      CREATE INDEX IF NOT EXISTS engineering_executions_by_mission ON engineering_executions(mission_id, created_at);
    `);
  }

  private restoreLegacyEngineeringExecutions(columns: string[]) {
    const id = columns.includes('execution_id') ? 'execution_id' : "'legacy-' || mission_id";
    const attempts = columns.includes('attempts_json') ? 'attempts_json' : "'[]'";
    const model = columns.includes('model') ? 'model' : 'NULL';
    const attemptUsage = columns.includes('attempt_usage_json') ? 'attempt_usage_json' : 'NULL';
    this.connection.exec(`
      INSERT INTO engineering_executions(execution_id,mission_id,status,progress_json,usage_json,verification_json,attempts_json,
        repository_url,branch,worktree_path,commit_sha,pull_request_number,pull_request_url,pull_request_title,error,
        attempt,created_at,updated_at,started_at,completed_at,model,attempt_usage_json)
      SELECT ${id},mission_id,status,progress_json,usage_json,verification_json,${attempts},repository_url,branch,
        worktree_path,commit_sha,pull_request_number,pull_request_url,pull_request_title,error,attempt,
        created_at,updated_at,started_at,completed_at,${model},${attemptUsage} FROM engineering_executions_legacy;
      DROP TABLE engineering_executions_legacy;
    `);
  }

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.connection = new DatabaseSync(path);
    this.connection.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS application_owner (
        id INTEGER PRIMARY KEY CHECK(id=1),
        owner_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        host TEXT NOT NULL,
        process_start TEXT
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New conversation',
        title_source TEXT NOT NULL DEFAULT 'custom' CHECK(title_source IN ('generated','custom')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','interrupted')),
        model TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        usage_json TEXT NOT NULL DEFAULT '{}',
        usage_status TEXT NOT NULL DEFAULT 'partial' CHECK(usage_status IN ('complete','partial'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn_per_conversation
        ON turns(conversation_id) WHERE status IN ('queued','running');
      CREATE INDEX IF NOT EXISTS turns_by_conversation ON turns(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS turn_submissions (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        content TEXT NOT NULL,
        turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
        PRIMARY KEY(conversation_id, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(conversation_id, created_at, id);
      CREATE INDEX IF NOT EXISTS messages_by_turn_role ON messages(turn_id, role);
      CREATE TABLE IF NOT EXISTS turn_events (
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        event TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(turn_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        requirements_json TEXT NOT NULL DEFAULT '[]',
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        constraints_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK(status IN ('draft','ready')),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        source_issue_repository TEXT,
        source_issue_number INTEGER,
        source_issue_url TEXT
      );
      CREATE INDEX IF NOT EXISTS missions_by_updated ON missions(updated_at DESC);
    `);
    const missionColumns = this.connection.prepare('PRAGMA table_info(missions)').all() as { name: string }[];
    if (!missionColumns.some(({ name }) => name === 'archived'))
      this.connection.exec('ALTER TABLE missions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))');
    if (!missionColumns.some(({ name }) => name === 'source_issue_repository'))
      this.connection.exec('ALTER TABLE missions ADD COLUMN source_issue_repository TEXT');
    if (!missionColumns.some(({ name }) => name === 'source_issue_number'))
      this.connection.exec('ALTER TABLE missions ADD COLUMN source_issue_number INTEGER');
    if (!missionColumns.some(({ name }) => name === 'source_issue_url'))
      this.connection.exec('ALTER TABLE missions ADD COLUMN source_issue_url TEXT');
    this.connection.exec('CREATE UNIQUE INDEX IF NOT EXISTS one_mission_per_source_issue ON missions(lower(source_issue_repository), source_issue_number) WHERE source_issue_repository IS NOT NULL AND source_issue_number IS NOT NULL');
    this.connection.exec('BEGIN IMMEDIATE');
    try {
      const conversationColumns = this.connection.prepare('PRAGMA table_info(conversations)').all() as { name: string }[];
      const hadTitleColumn = conversationColumns.some(({ name }) => name === 'title');
      if (!hadTitleColumn) {
        this.connection.exec("ALTER TABLE conversations ADD COLUMN title TEXT NOT NULL DEFAULT 'New conversation'");
      }
      if (!conversationColumns.some(({ name }) => name === 'title_source')) {
        this.connection.exec("ALTER TABLE conversations ADD COLUMN title_source TEXT NOT NULL DEFAULT 'custom' CHECK(title_source IN ('generated','custom'))");
      }
      // A missing title column identifies records whose fallback was assigned by this migration.
      if (!hadTitleColumn) this.connection.exec("UPDATE conversations SET title_source='generated'");
      const untitled = this.connection.prepare(
        'SELECT id, title, title_source, created_at FROM conversations ORDER BY created_at, rowid',
      ).all() as { id: string; title: string; title_source: 'generated' | 'custom'; created_at: string }[];
      const firstUserMessage = this.connection.prepare(
        "SELECT content FROM messages WHERE conversation_id=? AND role='user' AND content<>'' ORDER BY rowid",
      );
      const saveTitle = this.connection.prepare("UPDATE conversations SET title=?, title_source='generated' WHERE id=? AND title=?");
      const markGenerated = this.connection.prepare("UPDATE conversations SET title_source='generated' WHERE id=? AND title=? AND title_source='custom'");
      for (const { id, title: existingTitle, title_source: titleSource, created_at: createdAt } of untitled) {
        if (!isCreationDateTitle(existingTitle, createdAt) && titleSource !== 'generated') continue;
        if (isCreationDateTitle(existingTitle, createdAt)) markGenerated.run(id, existingTitle);
        const messages = firstUserMessage.all(id) as { content: string }[];
        const title = messages.map(({ content }) => conversationTitleFromContent(content)).find(Boolean);
        saveTitle.run(title ?? FALLBACK_CONVERSATION_TITLE, id, existingTitle);
      }
      this.connection.exec('COMMIT');
    } catch (error) {
      this.connection.exec('ROLLBACK');
      throw error;
    }
    this.migrateEngineeringExecutions();
    this.connection.exec(`
      CREATE TABLE IF NOT EXISTS qa_assessments (
        assessment_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        mission_json TEXT NOT NULL DEFAULT '{}', is_initial INTEGER NOT NULL DEFAULT 0 CHECK(is_initial IN (0,1)),
        target_commit TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','preparing','assessing','completed','failed')),
        readiness TEXT, summary TEXT NOT NULL DEFAULT '', findings_json TEXT NOT NULL DEFAULT '[]',
        criteria_evidence_json TEXT NOT NULL DEFAULT '[]',
        dispositions_json TEXT NOT NULL DEFAULT '[]', progress_json TEXT NOT NULL DEFAULT '[]',
        verification_json TEXT NOT NULL DEFAULT '[]', usage_json TEXT NOT NULL DEFAULT '{}', model TEXT, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS qa_assessments_by_mission ON qa_assessments(mission_id, created_at);
      CREATE INDEX IF NOT EXISTS qa_assessments_by_status ON qa_assessments(status, created_at);
    `);
    try {
      this.connection.exec("ALTER TABLE qa_assessments ADD COLUMN mission_json TEXT NOT NULL DEFAULT '{}'");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('duplicate column name')) throw error;
    }
    try {
      this.connection.exec('ALTER TABLE qa_assessments ADD COLUMN is_initial INTEGER NOT NULL DEFAULT 0 CHECK(is_initial IN (0,1))');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('duplicate column name')) throw error;
    }
    try {
      this.connection.exec("ALTER TABLE qa_assessments ADD COLUMN criteria_evidence_json TEXT NOT NULL DEFAULT '[]'");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('duplicate column name')) throw error;
    }
    this.connection.exec(`
      UPDATE qa_assessments SET is_initial=1
      WHERE assessment_id IN (
        SELECT candidate.assessment_id FROM qa_assessments candidate
        WHERE NOT EXISTS (SELECT 1 FROM qa_assessments marked WHERE marked.mission_id=candidate.mission_id AND marked.is_initial=1)
          AND candidate.rowid=(SELECT MIN(first.rowid) FROM qa_assessments first WHERE first.mission_id=candidate.mission_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_initial_qa_assessment ON qa_assessments(mission_id) WHERE is_initial=1;
    `);
    try {
      this.connection.exec('ALTER TABLE application_owner ADD COLUMN process_start TEXT');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('duplicate column name')) throw error;
    }
  }

  acquireOwnership() {
    const ownerId = randomUUID();
    const host = hostname();
    const processStart = processStartIdentity(process.pid) ?? null;
    this.connection.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.connection.prepare(
        'SELECT owner_id, pid, host, process_start FROM application_owner WHERE id=1',
      ).get() as { owner_id: string; pid: number; host: string; process_start: string | null } | undefined;
      if (owner) {
        let alive = owner.host !== host;
        if (!alive) {
          const ownerProcessStart = processStartIdentity(owner.pid);
          if (owner.process_start && ownerProcessStart) {
            alive = owner.process_start === ownerProcessStart;
          } else {
            try {
              process.kill(owner.pid, 0);
              alive = true;
            } catch (error) {
              alive = (error as NodeJS.ErrnoException).code !== 'ESRCH';
            }
          }
        }
        if (alive) throw new Error(`Factory database is already owned by process ${owner.pid} on ${owner.host}`);
      }
      this.connection.prepare(
        'INSERT OR REPLACE INTO application_owner(id, owner_id, pid, host, process_start) VALUES (1, ?, ?, ?, ?)',
      ).run(ownerId, process.pid, host, processStart);
      this.connection.exec('COMMIT');
      this.ownerId = ownerId;
    } catch (error) {
      this.connection.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    try {
      if (this.ownerId) {
        this.connection.prepare('DELETE FROM application_owner WHERE id=1 AND owner_id=?').run(this.ownerId);
        this.ownerId = undefined;
      }
    } finally {
      this.connection.close();
    }
  }

  recoverInterruptedTurns() {
    const active = this.connection.prepare(
      "SELECT id, started_at, usage_json FROM turns WHERE status IN ('queued','running')",
    ).all() as { id: string; started_at: string | null; usage_json: string }[];
    for (const { id, started_at, usage_json } of active) {
      this.connection.exec('BEGIN IMMEDIATE');
      try {
        const usage = JSON.parse(usage_json) as Record<string, unknown>;
        if (started_at) usage.elapsed_ms = Math.max(Number(usage.elapsed_ms) || 0, Date.now() - Date.parse(started_at));
        this.connection.prepare(
          "UPDATE turns SET status='interrupted', error='Application restarted while turn was active', completed_at=?, usage_json=?, usage_status='partial' WHERE id=? AND status IN ('queued','running')",
        ).run(new Date().toISOString(), JSON.stringify(usage), id);
        this.appendEvent(id, 'interrupted', { status: 'interrupted', reason: 'application_restart' });
        this.connection.exec('COMMIT');
      } catch (error) {
        this.connection.exec('ROLLBACK');
        throw error;
      }
    }
  }

  recoverEngineeringExecutions() {
    const timestamp = new Date().toISOString();
    const rows = this.connection.prepare("SELECT execution_id, progress_json FROM engineering_executions WHERE status IN ('queued','preparing','implementing','verifying','publishing')")
      .all() as { execution_id: string; progress_json: string }[];
    for (const row of rows) {
      const progress = JSON.parse(row.progress_json) as { at: string; message: string }[];
      progress.push({ at: timestamp, message: 'Execution interrupted by a factory restart; repository work has been preserved for recovery.' });
      this.connection.prepare("UPDATE engineering_executions SET status='failed',error='Factory restarted during engineering execution; safe to retry',progress_json=?,updated_at=?,completed_at=? WHERE execution_id=?")
        .run(JSON.stringify(progress.slice(-100)), timestamp, timestamp, row.execution_id);
    }
  }

  recoverQAAssessments() {
    const timestamp = new Date().toISOString();
    const rows = this.connection.prepare("SELECT assessment_id,progress_json,usage_json FROM qa_assessments WHERE status IN ('queued','preparing','assessing')")
      .all() as { assessment_id: string; progress_json: string; usage_json: string }[];
    for (const row of rows) {
      const progress = JSON.parse(row.progress_json) as { at: string; message: string }[];
      progress.push({ at: timestamp, message: 'QA execution interrupted by a factory restart; a new independent assessment may be commissioned.' });
      this.connection.prepare("UPDATE qa_assessments SET status='failed',error='Factory restarted during QA execution',progress_json=?,usage_json=?,updated_at=?,completed_at=? WHERE assessment_id=?")
        .run(JSON.stringify(progress.slice(-100)), JSON.stringify({ ...JSON.parse(row.usage_json), usage_status: 'partial' }), timestamp, timestamp, row.assessment_id);
    }
    return rows.map(({ assessment_id }) => assessment_id);
  }

  appendEvent(turnId: string, event: string, data: unknown): StoredEvent {
    const row = this.connection.prepare(
      'SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM turn_events WHERE turn_id=?',
    ).get(turnId) as { sequence: number };
    const serialized = JSON.stringify(data);
    this.connection.prepare(
      'INSERT INTO turn_events(turn_id, sequence, event, data, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(turnId, row.sequence, event, serialized, new Date().toISOString());
    return { id: row.sequence, event, data: serialized };
  }

  eventsAfter(turnId: string, sequence: number, limit = 50) {
    return this.connection.prepare(
      'SELECT sequence AS id, event, data FROM turn_events WHERE turn_id=? AND sequence>? ORDER BY sequence LIMIT ?',
    ).all(turnId, sequence, limit) as StoredEvent[];
  }
}
