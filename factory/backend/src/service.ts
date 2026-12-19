import { randomUUID } from 'node:crypto';
import { FactoryDatabase, type ConversationMessage, type Turn, type TurnStatus, type Usage } from './database.ts';
import { AgentExecutionError } from './agent.ts';
import type { AgentExecutionContext, AgentExecutor, AgentUsage, ChatMessage } from './agent.ts';
import type { Mission, MissionInput, MissionOperations, MissionRefinement, MissionStatus } from './missions.ts';

const now = () => new Date().toISOString();
const shutdownGracePeriodMs = 1_000;
const emptyUsage: AgentUsage = {
  requests: 0,
  input_tokens: 0,
  cached_input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  total_tokens: 0,
  elapsed_ms: 0,
  usage_status: 'partial',
};

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

type ActiveExecution = { controller: AbortController; task: Promise<void> };

export class ConversationService implements MissionOperations {
  private readonly database: FactoryDatabase;
  private readonly executor: AgentExecutor;
  private readonly model: string;
  private readonly active = new Map<string, ActiveExecution>();
  private stopping = false;
  private databaseClosed = false;
  private closeTask: Promise<void> | undefined;

  constructor(options: { databasePath: string; executor: AgentExecutor; model: string }) {
    this.database = new FactoryDatabase(options.databasePath);
    this.executor = options.executor;
    this.model = options.model;
    try {
      this.database.acquireOwnership();
      this.database.recoverInterruptedTurns();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  createConversation() {
    const id = randomUUID();
    const createdAt = now();
    this.database.connection.prepare(
      'INSERT INTO conversations(id, created_at, updated_at) VALUES (?, ?, ?)',
    ).run(id, createdAt, createdAt);
    return { id, created_at: createdAt, updated_at: createdAt };
  }

  listConversations() {
    return this.database.connection.prepare(
      'SELECT c.id, c.created_at, c.updated_at, COUNT(m.id) AS message_count FROM conversations c LEFT JOIN messages m ON m.conversation_id=c.id GROUP BY c.id ORDER BY c.updated_at DESC',
    ).all();
  }

  getConversation(id: string) {
    const conversation = this.database.connection.prepare(
      'SELECT id, created_at, updated_at FROM conversations WHERE id=?',
    ).get(id);
    if (!conversation) throw new HttpError(404, 'Conversation not found');
    return conversation;
  }

  createMission(conversationId: string, input: MissionInput): Mission {
    this.getConversation(conversationId);
    const title = input.title.trim();
    const objective = input.objective.trim();
    const requirements = input.requirements ?? [];
    const acceptanceCriteria = input.acceptance_criteria ?? [];
    const constraints = input.constraints ?? [];
    const status = input.status ?? 'draft';
    this.validateMission(title, objective, acceptanceCriteria, status);
    const id = randomUUID();
    const timestamp = now();
    this.database.connection.prepare(
      'INSERT INTO missions(id, title, objective, requirements_json, acceptance_criteria_json, constraints_json, status, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, title, objective, JSON.stringify(requirements), JSON.stringify(acceptanceCriteria), JSON.stringify(constraints), status, conversationId, timestamp, timestamp);
    return this.getMission(id);
  }

  getMission(id: string): Mission {
    const row = this.database.connection.prepare(
      'SELECT id, title, objective, requirements_json, acceptance_criteria_json, constraints_json, status, conversation_id, created_at, updated_at FROM missions WHERE id=?',
    ).get(id) as (Omit<Mission, 'requirements' | 'acceptance_criteria' | 'constraints'> & {
      requirements_json: string; acceptance_criteria_json: string; constraints_json: string;
    }) | undefined;
    if (!row) throw new HttpError(404, 'Mission not found');
    return {
      id: row.id,
      title: row.title,
      objective: row.objective,
      requirements: JSON.parse(row.requirements_json) as string[],
      acceptance_criteria: JSON.parse(row.acceptance_criteria_json) as string[],
      constraints: JSON.parse(row.constraints_json) as string[],
      status: row.status as MissionStatus,
      conversation_id: row.conversation_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listMissions(): Mission[] {
    const ids = this.database.connection.prepare(
      'SELECT id FROM missions ORDER BY updated_at DESC, rowid DESC',
    ).all() as { id: string }[];
    return ids.map(({ id }) => this.getMission(id));
  }

  refineMission(id: string, changes: MissionRefinement): Mission {
    const existing = this.getMission(id);
    const title = changes.title?.trim() ?? existing.title;
    const objective = changes.objective?.trim() ?? existing.objective;
    const requirements = changes.requirements ?? existing.requirements;
    const acceptanceCriteria = changes.acceptance_criteria ?? existing.acceptance_criteria;
    const constraints = changes.constraints ?? existing.constraints;
    const status = changes.status ?? existing.status;
    this.validateMission(title, objective, acceptanceCriteria, status);
    this.database.connection.prepare(
      'UPDATE missions SET title=?, objective=?, requirements_json=?, acceptance_criteria_json=?, constraints_json=?, status=?, updated_at=? WHERE id=?',
    ).run(title, objective, JSON.stringify(requirements), JSON.stringify(acceptanceCriteria), JSON.stringify(constraints), status, now(), id);
    return this.getMission(id);
  }

  private validateMission(title: string, objective: string, acceptanceCriteria: string[], status: MissionStatus) {
    if (!title || !objective) throw new HttpError(400, 'Mission title and objective must not be empty');
    if (status === 'ready' && !acceptanceCriteria.some((criterion) => criterion.trim()))
      throw new HttpError(400, 'A ready mission must include acceptance criteria');
  }

  getMessages(conversationId: string) {
    this.getConversation(conversationId);
    return this.database.connection.prepare(
      `SELECT m.id, m.conversation_id, m.turn_id, m.role, m.content, m.created_at,
        COALESCE((SELECT MAX(e.sequence) FROM turn_events e WHERE e.turn_id=m.turn_id), 0) AS last_event_id
       FROM messages m WHERE m.conversation_id=? ORDER BY m.rowid`,
    ).all(conversationId) as ConversationMessage[];
  }

  getTurns(conversationId: string) {
    this.getConversation(conversationId);
    const turns = this.database.connection.prepare(
      'SELECT id, conversation_id, status, model, error, created_at, started_at, completed_at, usage_json, usage_status FROM turns WHERE conversation_id=? ORDER BY created_at, rowid',
    ).all(conversationId) as Turn[];
    return turns.map((turn) => ({
      id: turn.id,
      conversation_id: turn.conversation_id,
      status: turn.status,
      model: turn.model,
      error: turn.error,
      created_at: turn.created_at,
      started_at: turn.started_at,
      completed_at: turn.completed_at,
      usage: JSON.parse(turn.usage_json) as AgentUsage,
      usage_status: turn.usage_status,
    }));
  }

  submitMessage(conversationId: string, content: string, idempotencyKey?: string) {
    if (this.stopping) throw new HttpError(503, 'Application is shutting down');
    this.getConversation(conversationId);
    const turnId = randomUUID();
    const userMessageId = randomUUID();
    const assistantMessageId = randomUUID();
    const timestamp = now();
    this.database.connection.exec('BEGIN IMMEDIATE');
    try {
      if (idempotencyKey) {
        const previous = this.database.connection.prepare(
          'SELECT content, turn_id FROM turn_submissions WHERE conversation_id=? AND idempotency_key=?',
        ).get(conversationId, idempotencyKey) as
          | { content: string; turn_id: string }
          | undefined;
        if (previous) {
          if (previous.content !== content)
            throw new HttpError(409, 'Idempotency key was already used for different content');
          this.database.connection.exec('COMMIT');
          return this.getTurn(conversationId, previous.turn_id);
        }
      }
      const activeTurn = this.database.connection.prepare(
        "SELECT id FROM turns WHERE conversation_id=? AND status IN ('queued','running')",
      ).get(conversationId) as { id: string } | undefined;
      if (activeTurn)
        throw new HttpError(409, `Conversation already has active turn ${activeTurn.id}`);

      this.database.connection.prepare(
        'INSERT INTO turns(id, conversation_id, status, model, created_at, usage_json, usage_status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(turnId, conversationId, 'queued', this.model, timestamp, JSON.stringify(emptyUsage), 'partial');
      if (idempotencyKey) {
        this.database.connection.prepare(
          'INSERT INTO turn_submissions(conversation_id, idempotency_key, content, turn_id) VALUES (?, ?, ?, ?)',
        ).run(conversationId, idempotencyKey, content, turnId);
      }
      this.database.connection.prepare(
        'INSERT INTO messages(id, conversation_id, turn_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(userMessageId, conversationId, turnId, 'user', content, timestamp);
      this.database.connection.prepare(
        'INSERT INTO messages(id, conversation_id, turn_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(assistantMessageId, conversationId, turnId, 'assistant', '', timestamp);
      this.database.connection.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(timestamp, conversationId);
      this.database.appendEvent(turnId, 'queued', { status: 'queued' });
      this.database.connection.exec('COMMIT');
    } catch (error) {
      this.database.connection.exec('ROLLBACK');
      if (error instanceof Error && error.message.includes('turns.conversation_id')) {
        throw new HttpError(409, 'Conversation already has an active turn');
      }
      throw error;
    }

    const controller = new AbortController();
    const task = Promise.resolve()
      .then(() => this.executeTurn(turnId, conversationId, controller.signal))
      .catch((error) => {
        this.active.delete(turnId);
        console.error('Unexpected conversation execution failure', error);
      });
    this.active.set(turnId, { controller, task });
    return this.getTurn(conversationId, turnId);
  }

  getTurn(conversationId: string, turnId: string) {
    this.getConversation(conversationId);
    const turn = this.database.connection.prepare(
      'SELECT id, conversation_id, status, model, error, created_at, started_at, completed_at, usage_json, usage_status FROM turns WHERE id=? AND conversation_id=?',
    ).get(turnId, conversationId) as Turn | undefined;
    if (!turn) throw new HttpError(404, 'Turn not found');
    return {
      id: turn.id,
      conversation_id: turn.conversation_id,
      status: turn.status,
      model: turn.model,
      error: turn.error,
      created_at: turn.created_at,
      started_at: turn.started_at,
      completed_at: turn.completed_at,
      usage: JSON.parse(turn.usage_json) as AgentUsage,
      usage_status: turn.usage_status,
    };
  }

  getUsage(conversationId: string) {
    this.getConversation(conversationId);
    const turns = this.database.connection.prepare(
      'SELECT model, usage_json, usage_status FROM turns WHERE conversation_id=? ORDER BY created_at',
    ).all(conversationId) as { model: string; usage_json: string; usage_status: 'complete' | 'partial' }[];
    const totals: Usage = {
      requests: 0,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      elapsed_ms: 0,
    };
    for (const turn of turns) {
      const usage = JSON.parse(turn.usage_json) as Usage;
      for (const key of Object.keys(totals) as (keyof Usage)[]) totals[key] += usage[key] ?? 0;
    }
    return {
      turn_count: turns.length,
      models: [...new Set(turns.map(({ model }) => model))],
      usage_status: turns.every(({ usage_status }) => usage_status === 'complete') ? 'complete' : 'partial',
      totals,
    };
  }

  getEvents(conversationId: string, turnId: string, after: number) {
    this.getTurn(conversationId, turnId);
    return this.database.eventsAfter(turnId, after);
  }

  private async executeTurn(turnId: string, conversationId: string, signal: AbortSignal) {
    const startedAt = now();
    try {
      if (this.databaseClosed) return;
      const started = this.database.connection.prepare(
        "UPDATE turns SET status='running', started_at=? WHERE id=? AND status='queued'",
      ).run(startedAt, turnId);
      if (started.changes !== 1) return;
      this.database.appendEvent(turnId, 'started', { status: 'running' });

      const history = this.database.connection.prepare(
        "SELECT role, content FROM messages WHERE conversation_id=? AND turn_id<>? AND content<>'' ORDER BY rowid",
      ).all(conversationId, turnId) as ChatMessage[];
      const current = this.database.connection.prepare(
        "SELECT role, content FROM messages WHERE conversation_id=? AND turn_id=? AND role='user' ORDER BY rowid",
      ).all(conversationId, turnId) as ChatMessage[];

      const context: AgentExecutionContext = { conversationId, missions: this };
      const usage = await this.executor.run([...history, ...current], (delta) => {
        if (!delta || signal.aborted || this.databaseClosed) return;
        const state = this.database.connection.prepare('SELECT status FROM turns WHERE id=?').get(turnId) as { status: TurnStatus } | undefined;
        if (state?.status !== 'running') return;
        this.database.connection.exec('BEGIN IMMEDIATE');
        try {
          this.database.connection.prepare(
            "UPDATE messages SET content=content || ? WHERE turn_id=? AND role='assistant'",
          ).run(delta, turnId);
          this.database.appendEvent(turnId, 'delta', { text: delta });
          this.database.connection.exec('COMMIT');
        } catch (error) {
          this.database.connection.exec('ROLLBACK');
          throw error;
        }
      }, signal, context);
      if (this.databaseClosed) return;
      this.finishTurn(turnId, 'completed', usage);
    } catch (error) {
      if (this.databaseClosed) return;
      try {
        const currentStatus = this.database.connection.prepare('SELECT status FROM turns WHERE id=?').get(turnId) as { status: TurnStatus } | undefined;
        if (currentStatus?.status === 'queued' || currentStatus?.status === 'running') {
          const message = error instanceof Error ? error.message : String(error);
          const usage = error instanceof AgentExecutionError
            ? { ...error.usage, usage_status: 'partial' as const }
            : { ...emptyUsage, elapsed_ms: Date.now() - Date.parse(startedAt) };
          this.finishTurn(turnId, 'failed', usage, message);
        }
      } catch (persistenceError) {
        console.error('Unable to persist failed conversation turn', persistenceError);
      }
    } finally {
      this.active.delete(turnId);
    }
  }

  private finishTurn(turnId: string, status: 'completed' | 'failed', usage: AgentUsage, error?: string) {
    if (this.databaseClosed) return;
    const timestamp = now();
    this.database.connection.exec('BEGIN IMMEDIATE');
    try {
      const eligibleStatus = status === 'failed' ? "status IN ('queued','running')" : "status='running'";
      const update = this.database.connection.prepare(
        `UPDATE turns SET status=?, error=?, completed_at=?, usage_json=?, usage_status=? WHERE id=? AND ${eligibleStatus}`,
      ).run(status, error ?? null, timestamp, JSON.stringify(usage), usage.usage_status, turnId);
      if (update.changes !== 1) {
        this.database.connection.exec('ROLLBACK');
        return;
      }
      this.database.appendEvent(turnId, status, {
        status,
        ...(error ? { error } : {}),
        usage,
      });
      this.database.connection.exec('COMMIT');
    } catch (cause) {
      this.database.connection.exec('ROLLBACK');
      throw cause;
    }
  }

  interruptActiveTurns() {
    if (this.stopping) return;
    this.stopping = true;
    for (const [turnId, execution] of this.active) {
      execution.controller.abort();
      const row = this.database.connection.prepare('SELECT status, started_at, usage_json FROM turns WHERE id=?').get(turnId) as { status: TurnStatus; started_at: string | null; usage_json: string } | undefined;
      if (row && (row.status === 'queued' || row.status === 'running')) {
        const usage = JSON.parse(row.usage_json) as Record<string, unknown>;
        if (row.started_at) usage.elapsed_ms = Math.max(Number(usage.elapsed_ms) || 0, Date.now() - Date.parse(row.started_at));
        this.database.connection.exec('BEGIN IMMEDIATE');
        try {
          const update = this.database.connection.prepare(
            "UPDATE turns SET status='interrupted', error='Application stopped while turn was active', completed_at=?, usage_json=?, usage_status='partial' WHERE id=? AND status IN ('queued','running')",
          ).run(now(), JSON.stringify(usage), turnId);
          if (update.changes === 1) {
            this.database.appendEvent(turnId, 'interrupted', { status: 'interrupted', reason: 'application_shutdown' });
          }
          this.database.connection.exec('COMMIT');
        } catch (error) {
          this.database.connection.exec('ROLLBACK');
          throw error;
        }
      }
    }
  }

  close() {
    if (!this.closeTask) {
      this.interruptActiveTurns();
      this.closeTask = (async () => {
        let timeout: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled([...this.active.values()].map(({ task }) => task)),
          new Promise<void>((resolve) => { timeout = setTimeout(resolve, shutdownGracePeriodMs); }),
        ]);
        if (timeout) clearTimeout(timeout);
        this.databaseClosed = true;
        this.database.close();
      })();
    }
    return this.closeTask;
  }
}
