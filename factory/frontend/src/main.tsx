import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './styles.css';
import { hasActiveOrCompletedAssessmentForCommit } from './qa-status';

type Mission = {
  engineering_execution?: EngineeringExecution | null;
  engineering_executions?: EngineeringExecution[];
  engineering_usage?: Usage & { usage_status: 'complete' | 'partial' };
  qa_assessments?: QAAssessment[];
  id: string;
  title: string;
  objective: string;
  requirements: string[];
  acceptance_criteria: string[];
  constraints: string[];
  status: 'draft' | 'ready';
  archived: boolean;
  conversation_id: string;
  created_at: string;
  updated_at: string;
};
type EngineeringExecution = {
  execution_id: string;
  mission_id: string;
  status: 'queued' | 'preparing' | 'implementing' | 'verifying' | 'publishing' | 'completed' | 'failed' | 'budget_exhausted';
  progress: { at: string; message: string }[];
  usage: Usage & { requests: number; usage_status: 'complete' | 'partial' };
  verification: { command: string; exit_code: number; summary: string; commit_sha?: string }[];
  model?: string | null;
  attempt_history: { model?: string | null; attempt: number; status: EngineeringExecution['status']; usage: Usage; verification: { command: string; exit_code: number; summary: string; argv?: string[] }[]; outcome: string }[];
  repository_url: string | null;
  branch: string | null;
  worktree_path: string | null;
  commit_sha: string | null;
  pull_request_number: number | null;
  pull_request_url: string | null;
  pull_request_title: string | null;
  error: string | null;
  attempt: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
};
type QAAssessment = {
  assessment_id: string; target_commit: string; status: 'queued' | 'preparing' | 'assessing' | 'completed' | 'failed';
  readiness: 'ready' | 'ready_with_findings' | 'not_ready' | null; summary: string;
  findings: { id: string; severity: string; title: string; evidence: string }[];
  criterion_evidence: { criterion: string; evidence: string }[];
  prior_finding_dispositions: { finding_id: string; disposition: string; evidence: string; source_assessment_id?: string; source_commit?: string; source_finding_title?: string; source_finding_severity?: string }[];
  progress: { at: string; message: string }[]; verification: { command: string; exit_code: number; summary: string; argv?: string[] }[];
  usage: Usage & { requests: number; usage_status: 'complete' | 'partial' }; model: string | null; error: string | null;
};
type Conversation = {
  id: string;
  title?: string;
  created_at: string;
  updated_at: string;
  message_count: number;
};
type Message = {
  id: string;
  conversation_id: string;
  turn_id: string | null;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
  last_event_id?: number;
};
type TurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
type Usage = {
  requests: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  elapsed_ms: number;
};
type Turn = {
  id: string;
  conversation_id: string;
  status: TurnStatus;
  model: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  usage: Usage;
  usage_status: 'complete' | 'partial';
};
type ConversationUsage = {
  turn_count: number;
  models: string[];
  usage_status: 'complete' | 'partial';
  totals: Usage;
};
type Snapshot = {
  messages: Message[];
  latestTurn: Turn | null;
  turns: Record<string, Turn>;
  usage: ConversationUsage;
  hasBulkTurns?: boolean;
};

const api = '/api';
class NetworkError extends Error {}
class HttpRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const terminal = (status: TurnStatus) =>
  ['completed', 'failed', 'interrupted'].includes(status);
const number = (value: number | undefined) =>
  new Intl.NumberFormat().format(value ?? 0);
const duration = (ms: number | undefined) => {
  if (!ms) return '0s';
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${api}${path}`, init);
  } catch (error) {
    throw new NetworkError(
      error instanceof Error ? error.message : 'Network request failed',
    );
  }
  let body: (T & { error?: string }) | undefined;
  try {
    body = (await response.json()) as T & { error?: string };
  } catch {
    if (response.ok)
      throw new NetworkError('The server response could not be read');
  }
  if (!response.ok)
    throw new HttpRequestError(
      body?.error || `Request failed (${response.status})`,
      response.status,
    );
  return body as T;
}

async function readSnapshot(
  conversationId: string,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const load = async () => {
    const [messageResponse, usageResponse] = await Promise.all([
      request<{ messages: Message[]; turns?: Turn[] }>(
        `/conversations/${conversationId}/messages`,
        { signal },
      ),
      request<{ usage: ConversationUsage }>(
        `/conversations/${conversationId}/usage`,
        { signal },
      ),
    ]);
    const messages = messageResponse.messages;
    const turnIds = [
      ...new Set(
        messages
          .filter((message) => message.role === 'assistant' && message.turn_id)
          .map((message) => message.turn_id!),
      ),
    ];
    const turnResults = messageResponse.turns ?? await Promise.all(
      turnIds.map(
        async (turnId) =>
          (
            await request<{ turn: Turn }>(
              `/conversations/${conversationId}/turns/${turnId}`,
              { signal },
            )
          ).turn,
      ),
    );
    const turns = Object.fromEntries(turnResults.map((item) => [item.id, item]));
    return {
      messages,
      latestTurn: turnIds.length ? turns[turnIds.at(-1)!] : null,
      turns,
      usage: usageResponse.usage,
      hasBulkTurns: messageResponse.turns !== undefined,
    };
  };

  const snapshot = await load();
  // Terminal status and its final delta/usage are committed atomically. If a
  // turn completed between the message read and turn lookup, reload afterward.
  if (!snapshot.latestTurn || !terminal(snapshot.latestTurn.status))
    return snapshot;
  if (snapshot.hasBulkTurns) {
    const { usage } = await request<{ usage: ConversationUsage }>(
      `/conversations/${conversationId}/usage`,
      { signal },
    );
    return { ...snapshot, usage };
  }
  const [messageResponse, usageResponse] = await Promise.all([
    request<{ messages: Message[]; turns?: Turn[] }>(
      `/conversations/${conversationId}/messages`,
      { signal },
    ),
    request<{ usage: ConversationUsage }>(
      `/conversations/${conversationId}/usage`,
      { signal },
    ),
  ]);
  const messages = messageResponse.messages;
  const refreshedTurns: Turn[] =
    messageResponse.turns ?? Object.values(snapshot.turns);
  const turns = Object.fromEntries(refreshedTurns.map((item) => [item.id, item]));
  const turnIds = [
    ...new Set(
      messages
        .filter((message) => message.role === 'assistant' && message.turn_id)
        .map((message) => message.turn_id!),
    ),
  ];
  return {
    messages,
    latestTurn: turnIds.length ? turns[turnIds.at(-1)!] : null,
    turns,
    usage: usageResponse.usage,
  };
}

function StatusPill({
  status,
}: {
  status: TurnStatus | 'connecting' | 'reconnecting';
}) {
  const label =
    status === 'running'
      ? 'Generating'
      : status === 'queued'
        ? 'Queued'
        : status === 'completed'
          ? 'Complete'
          : status === 'failed'
            ? 'Failed'
            : status === 'interrupted'
              ? 'Interrupted'
              : status === 'connecting'
                ? 'Connecting'
                : 'Reconnecting';
  return (
    <span className={`status status-${status}`} role="status">
      <span className="status-dot" />
      {label}
    </span>
  );
}

function UsageDetails({ turn }: { turn: Turn }) {
  const usage = turn.usage;
  return (
    <details className="turn-usage">
      <summary>
        Turn usage{' '}
        <span>{turn.usage_status === 'partial' ? '· partial' : ''}</span>
      </summary>
      <dl>
        <div>
          <dt>Model</dt>
          <dd>{turn.model}</dd>
        </div>
        <div>
          <dt>Input tokens</dt>
          <dd>{number(usage.input_tokens)}</dd>
        </div>
        <div>
          <dt>Cached tokens</dt>
          <dd>{number(usage.cached_input_tokens)}</dd>
        </div>
        <div>
          <dt>Output tokens</dt>
          <dd>{number(usage.output_tokens)}</dd>
        </div>
        <div>
          <dt>Reasoning tokens</dt>
          <dd>{number(usage.reasoning_tokens)}</dd>
        </div>
        <div>
          <dt>Total tokens</dt>
          <dd>{number(usage.total_tokens)}</dd>
        </div>
        <div>
          <dt>Execution duration</dt>
          <dd>{duration(usage.elapsed_ms)}</dd>
        </div>
      </dl>
    </details>
  );
}

const MemoizedMarkdown = React.memo(function MemoizedMarkdown({
  content,
}: {
  content: string;
}) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>;
});

export function ConversationApp() {
  const [workspace, setWorkspace] = useState<'conversation' | 'missions'>('conversation');
  const [missions, setMissions] = useState<Mission[]>([]);
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [showArchivedMissions, setShowArchivedMissions] = useState(false);
  const showArchivedMissionsRef = useRef(showArchivedMissions);
  showArchivedMissionsRef.current = showArchivedMissions;
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [turn, setTurn] = useState<Turn | null>(null);
  const [turns, setTurns] = useState<Record<string, Turn>>({});
  const [usage, setUsage] = useState<ConversationUsage | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [recoveryIds, setRecoveryIds] = useState<string[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [creating, setCreating] = useState(false);
  const [submittingIds, setSubmittingIds] = useState<string[]>([]);
  const [conversationError, setConversationError] = useState('');
  const [missionError, setMissionError] = useState('');
  const [connection, setConnection] = useState<
    'connecting' | 'connected' | 'reconnecting'
  >('connecting');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLElement>(null);
  const transcriptScrollTopRef = useRef(0);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const loadedConversationRef = useRef<string | null>(null);
  const previousSelectedIdRef = useRef<string | null>(null);
  const selectionGenerationRef = useRef(0);
  const snapshotSequenceRef = useRef(0);
  const locallyCreatedIdsRef = useRef(new Set<string>());
  const idempotencyKeysRef = useRef(
    new Map<string, { content: string; key: string }>(),
  );
  const uncertainSubmissionsRef = useRef(
    new Map<string, { content: string; key: string }>(),
  );
  const reconnectAttemptRef = useRef(0);
  const shouldAutoScrollRef = useRef(true);
  const missionRequestGenerationRef = useRef(0);
  const conversationListRequestGenerationRef = useRef(0);
  const draft = selectedId ? drafts[selectedId] ?? '' : '';
  const isSubmitting = Boolean(selectedId && submittingIds.includes(selectedId));
  const isRecovering = Boolean(selectedId && recoveryIds.includes(selectedId));

  const selectConversation = (conversationId: string) => {
    if (selectedIdRef.current === conversationId) return;
    selectionGenerationRef.current += 1;
    shouldAutoScrollRef.current = true;
    setSelectedId(conversationId);
  };

  const showPageError = (message: string, source: 'conversation' | 'missions' = 'conversation') => {
    if (source === 'missions') setMissionError(message);
    else setConversationError(message);
  };

  const clearPageError = (source: 'conversation' | 'missions' = 'conversation') => {
    if (source === 'missions') setMissionError('');
    else setConversationError('');
  };

  const refreshMissions = useCallback(async (archived = showArchivedMissionsRef.current) => {
    const generation = ++missionRequestGenerationRef.current;
    try {
      const result = await request<{ missions: Mission[] }>(`/missions${archived ? '?archived=true' : ''}`);
      if (generation !== missionRequestGenerationRef.current) return;
      setMissions(result.missions);
      setSelectedMissionId((current) => current && result.missions.some(({ id }) => id === current)
        ? current : result.missions[0]?.id ?? null);
      clearPageError('missions');
    } catch (error) {
      if (generation === missionRequestGenerationRef.current) throw error;
    }
  }, []);

  useEffect(() => {
    void refreshMissions().catch(() => undefined);
  }, [refreshMissions]);

  const refreshList = useCallback(async (signal?: AbortSignal) => {
    const generation = ++conversationListRequestGenerationRef.current;
    const result = await request<{ conversations: Conversation[] }>(
      '/conversations',
      { signal },
    );
    if (generation !== conversationListRequestGenerationRef.current) return result.conversations;
    const listedIds = new Set(result.conversations.map((item) => item.id));
    setConversations((current) => [
      ...current.filter(
        (item) =>
          locallyCreatedIdsRef.current.has(item.id) && !listedIds.has(item.id),
      ),
      ...result.conversations,
    ]);
    return result.conversations;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingList(true);
    refreshList(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted && !selectedIdRef.current && items.length)
          selectConversation(items[0].id);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) showPageError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingList(false);
      });
    return () => controller.abort();
  }, [refreshList]);

  useEffect(() => {
    const previousSelectedId = previousSelectedIdRef.current;
    previousSelectedIdRef.current = selectedId;
    if (!selectedId || !previousSelectedId || previousSelectedId === selectedId)
      return;
    // Message submission can finish after this conversation is no longer
    // selected, so its title may have changed without the usual completion
    // refresh. Reconcile list metadata when switching between conversations.
    void refreshList().catch(() => undefined);
  }, [selectedId, refreshList]);

  useEffect(() => {
    if (loadedConversationRef.current !== selectedId) {
      loadedConversationRef.current = selectedId;
      setMessages([]);
      setTurn(null);
      setTurns({});
      setUsage(null);
    }
    if (!selectedId) {
      setMessages([]);
      setTurn(null);
      setTurns({});
      setUsage(null);
      return;
    }
    const controller = new AbortController();
    const snapshotSequence = ++snapshotSequenceRef.current;
    const generation = selectionGenerationRef.current;
    setLoadingConversation(true);
    if (!uncertainSubmissionsRef.current.has(selectedId)) clearPageError('conversation');
    setConnection('connecting');
    readSnapshot(selectedId, controller.signal)
      .then((snapshot) => {
        if (
          controller.signal.aborted ||
          snapshotSequence !== snapshotSequenceRef.current ||
          selectedIdRef.current !== selectedId ||
          selectionGenerationRef.current !== generation
        ) return;
        setMessages(snapshot.messages);
        setTurn(snapshot.latestTurn);
        setTurns(snapshot.turns);
        setUsage(snapshot.usage);
        if (uncertainSubmissionsRef.current.has(selectedId)) {
          showPageError(
            'A message submission may have been accepted. Retry to safely confirm it before sending another message.',
          );
        } else {
          setRecoveryIds((current) => current.filter((id) => id !== selectedId));
        }
      })
      .catch((error: Error) => {
        if (
          !controller.signal.aborted &&
          snapshotSequence === snapshotSequenceRef.current &&
          selectedIdRef.current === selectedId &&
          selectionGenerationRef.current === generation
        ) {
          setRecoveryIds((current) =>
            current.includes(selectedId) ? current : [...current, selectedId],
          );
          showPageError(error.message);
        }
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          snapshotSequence === snapshotSequenceRef.current &&
          selectedIdRef.current === selectedId &&
          selectionGenerationRef.current === generation
        ) setLoadingConversation(false);
      });
    return () => controller.abort();
  }, [selectedId, refreshVersion]);

  useEffect(() => {
    if (
      !selectedId ||
      loadingConversation ||
      !turn ||
      turn.conversation_id !== selectedId ||
      terminal(turn.status)
    ) {
      setConnection('connected');
      return;
    }
    const assistant = [...messages]
      .reverse()
      .find(
        (message) =>
          message.turn_id === turn.id && message.role === 'assistant',
      );
    if (!assistant) {
      setConnection('connecting');
      return;
    }
    const after = assistant?.last_event_id ?? 0;
    const source = new EventSource(
      `${api}/conversations/${selectedId}/turns/${turn.id}/events?after=${after}`,
    );
    eventSourceRef.current = source;
    setConnection('connecting');
    source.onopen = () => {
      reconnectAttemptRef.current = 0;
      setConnection('connected');
    };
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    source.onerror = () => {
      if (eventSourceRef.current !== source) return;
      setConnection('reconnecting');
      if (source.readyState === EventSource.CLOSED) {
        if (reconnectTimer) return;
        const delay = Math.min(500 * 2 ** reconnectAttemptRef.current, 10_000);
        reconnectAttemptRef.current += 1;
        reconnectTimer = setTimeout(() => {
          if (eventSourceRef.current !== source) return;
          source.close();
          eventSourceRef.current = null;
          setLoadingConversation(true);
          setRefreshVersion((version) => version + 1);
        }, delay);
      }
    };

    const handle = (event: MessageEvent<string>) => {
      if (eventSourceRef.current !== source) return;
      const data = JSON.parse(event.data) as {
        text?: string;
        status?: TurnStatus;
        error?: string;
        usage?: Usage;
        reason?: string;
      };
      const id = Number(event.lastEventId);
      if (event.type === 'delta' && typeof data.text === 'string') {
        setMessages((current) =>
          current.map((message) =>
            message.turn_id === turn.id && message.role === 'assistant'
              ? {
                  ...message,
                  content: message.content + data.text,
                  last_event_id: id,
                }
              : message,
          ),
        );
      } else {
        if (data.status) {
          const update = (current: Turn | undefined) =>
            current?.id === turn.id
              ? {
                  ...current,
                  status: data.status!,
                  error: data.error ?? current.error,
                  usage: data.usage ?? current.usage,
                }
              : current;
          setTurn((current) => update(current ?? undefined) ?? current);
          setTurns((current) => ({
            ...current,
            [turn.id]: update(current[turn.id])!,
          }));
        }
        if (
          event.type === 'completed' ||
          event.type === 'failed' ||
          event.type === 'interrupted'
        ) {
          source.close();
          eventSourceRef.current = null;
          setRefreshVersion((version) => version + 1);
          void refreshList().catch(() => undefined);
        }
      }
      if (id)
        setMessages((current) =>
          current.map((message) =>
            message.turn_id === turn.id && message.last_event_id === undefined
              ? { ...message, last_event_id: id }
              : message,
          ),
        );
    };
    for (const type of [
      'queued',
      'started',
      'delta',
      'completed',
      'failed',
      'interrupted',
    ]) {
      source.addEventListener(type, handle as EventListener);
    }
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      source.close();
      if (eventSourceRef.current === source) eventSourceRef.current = null;
    };
    // Keep the same EventSource while queued transitions to running. Reopening
    // on that status change can replay a delta received just after `started`.
    // EventSource itself resumes from its Last-Event-ID after a transport drop;
    // leaving the effect keyed to the conversation/turn avoids replaying the
    // initial snapshot cursor during an ordinary status update.
  }, [
    selectedId,
    turn?.id,
    messages.length,
    loadingConversation,
    refreshVersion,
    refreshList,
  ]);

  useEffect(() => {
    if (shouldAutoScrollRef.current)
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages]);

  useLayoutEffect(() => {
    if (workspace === 'conversation' && transcriptRef.current) {
      if (shouldAutoScrollRef.current)
        endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      else transcriptRef.current.scrollTop = transcriptScrollTopRef.current;
    }
  }, [workspace]);

  const createConversation = async () => {
    if (loadingList) return;
    setCreating(true);
    clearPageError();
    try {
      const result = await request<{ conversation: Conversation }>(
        '/conversations',
        { method: 'POST' },
      );
      locallyCreatedIdsRef.current.add(result.conversation.id);
      setConversations((current) => [result.conversation, ...current]);
      selectConversation(result.conversation.id);
    } catch (error) {
      showPageError((error as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const retry = async () => {
    if (workspace === 'missions') {
      try {
        await refreshMissions();
      } catch (error) {
        showPageError((error as Error).message, 'missions');
      }
      return;
    }
    clearPageError();
    const generation = selectionGenerationRef.current;
    const uncertain = selectedId
      ? uncertainSubmissionsRef.current.get(selectedId)
      : undefined;
    if (selectedId && uncertain) {
      const conversationId = selectedId;
      setSubmittingIds((current) => [...current, conversationId]);
      setLoadingConversation(true);
      try {
        const result = await request<{ turn: Turn }>(
          `/conversations/${conversationId}/messages`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': uncertain.key,
            },
            body: JSON.stringify({ content: uncertain.content }),
          },
        );
        if (!result?.turn?.id)
          throw new NetworkError('The server response could not be read');
        uncertainSubmissionsRef.current.delete(conversationId);
        idempotencyKeysRef.current.delete(conversationId);
        setDrafts((current) => ({ ...current, [conversationId]: '' }));
        setRecoveryIds((current) =>
          current.includes(conversationId) ? current : [...current, conversationId],
        );
        if (selectedIdRef.current === conversationId) {
          setLoadingConversation(true);
          setRefreshVersion((version) => version + 1);
        }
        void refreshList().catch(() => undefined);
      } catch (error) {
        const definitive = error instanceof HttpRequestError && error.status < 500;
        if (definitive) {
          uncertainSubmissionsRef.current.delete(conversationId);
          idempotencyKeysRef.current.delete(conversationId);
          if (error.status === 409) {
            setRecoveryIds((current) =>
              current.includes(conversationId) ? current : [...current, conversationId],
            );
            if (selectedIdRef.current === conversationId) {
              setLoadingConversation(true);
              setRefreshVersion((version) => version + 1);
            }
          } else {
            setRecoveryIds((current) =>
              current.filter((id) => id !== conversationId),
            );
          }
        }
        if (
          selectedIdRef.current === conversationId &&
          selectionGenerationRef.current === generation
        ) {
          setLoadingConversation(
            error instanceof HttpRequestError && error.status === 409,
          );
          showPageError((error as Error).message);
        }
      } finally {
        setSubmittingIds((current) =>
          current.filter((id) => id !== conversationId),
        );
      }
      return;
    }
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    setLoadingConversation(Boolean(selectedId));
    try {
      const generation = selectionGenerationRef.current;
      const items = await refreshList();
      if (
        selectedIdRef.current === selectedId &&
        selectionGenerationRef.current === generation
      ) {
        if (!selectedId && items.length) selectConversation(items[0].id);
        else if (selectedId) setRefreshVersion((version) => version + 1);
      }
    } catch (error) {
      if (selectedIdRef.current === selectedId) {
        if (selectedId) setLoadingConversation(false);
        showPageError((error as Error).message);
      }
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const conversationId = selectedId;
    const content = draft.trim();
    if (
      !conversationId ||
      !content ||
      submittingIds.includes(conversationId) ||
      recoveryIds.includes(conversationId) ||
      (turn?.conversation_id === conversationId && !terminal(turn.status))
    )
      return;
    const generation = selectionGenerationRef.current;
    const snapshotSequence = ++snapshotSequenceRef.current;
    const savedKey = idempotencyKeysRef.current.get(conversationId);
    const idempotencyKey =
      savedKey?.content === content ? savedKey.key : crypto.randomUUID();
    idempotencyKeysRef.current.set(conversationId, {
      content,
      key: idempotencyKey,
    });
    setSubmittingIds((current) => [...current, conversationId]);
    let accepted = false;
    clearPageError();
    try {
      const result = await request<{ turn: Turn }>(
        `/conversations/${conversationId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify({ content }),
        },
      );
      if (!result?.turn?.id)
        throw new NetworkError('The server response could not be read');
      accepted = true;
      // The server commits generated title metadata before accepting the POST.
      // Reconcile sidebar metadata even if this conversation is no longer selected.
      void refreshList().catch(() => undefined);
      uncertainSubmissionsRef.current.delete(conversationId);
      idempotencyKeysRef.current.delete(conversationId);
      setRecoveryIds((current) =>
        current.includes(conversationId)
          ? current
          : [...current, conversationId],
      );
      const selectionIsCurrent =
        selectedIdRef.current === conversationId &&
        selectionGenerationRef.current === generation;
      if (selectedIdRef.current === conversationId) {
        setLoadingConversation(true);
        if (selectionIsCurrent) {
          setTurn(result.turn);
          setTurns((current) => ({ ...current, [result.turn.id]: result.turn }));
        } else {
          setRefreshVersion((version) => version + 1);
        }
      }
      setDrafts((current) => ({ ...current, [conversationId]: '' }));
      const snapshot = await readSnapshot(conversationId);
      if (
        selectedIdRef.current === conversationId &&
        selectionGenerationRef.current === generation &&
        snapshotSequence === snapshotSequenceRef.current
      ) {
        setMessages(snapshot.messages);
        setTurn(snapshot.latestTurn ?? result.turn);
        setTurns(snapshot.turns);
        setUsage(snapshot.usage);
        setRecoveryIds((current) =>
          current.filter((id) => id !== conversationId),
        );
        setLoadingConversation(false);
      }
    } catch (error) {
      if (
        !accepted &&
        (error instanceof NetworkError ||
          (error instanceof HttpRequestError && error.status >= 500))
      ) {
        uncertainSubmissionsRef.current.set(conversationId, {
          content,
          key: idempotencyKey,
        });
        setRecoveryIds((current) =>
          current.includes(conversationId)
            ? current
            : [...current, conversationId],
        );
        if (selectedIdRef.current === conversationId) {
          setLoadingConversation(true);
          setRefreshVersion((version) => version + 1);
        }
      }
      if (
        !accepted &&
        error instanceof HttpRequestError &&
        error.status < 500
      ) {
        idempotencyKeysRef.current.delete(conversationId);
        if (error.status === 409) {
          setRecoveryIds((current) =>
            current.includes(conversationId) ? current : [...current, conversationId],
          );
          if (selectedIdRef.current === conversationId) {
            setLoadingConversation(true);
            setRefreshVersion((version) => version + 1);
          }
        }
      }
      if (
        selectedIdRef.current === conversationId &&
        selectionGenerationRef.current === generation
      ) {
        if (accepted) setLoadingConversation(true);
        showPageError((error as Error).message);
      }
    } finally {
      setSubmittingIds((current) =>
        current.filter((id) => id !== conversationId),
      );
      if (
        selectedIdRef.current === conversationId &&
        selectionGenerationRef.current === generation
      )
        textAreaRef.current?.focus();
    }
  };

  const selected = conversations.find(
    (conversation) => conversation.id === selectedId,
  );
  const isActive = Boolean(
    turn && turn.conversation_id === selectedId && !terminal(turn.status),
  );
  const busy = loadingList || loadingConversation;

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Conversation sidebar">
        <div className="brand">
          <div className="brand-mark">✳</div>
          <div>
            <strong>Factory</strong>
            <span>AI workspace</span>
          </div>
        </div>
        <div className="workspace-switch" aria-label="Workspace views">
          <button type="button" className={workspace === 'conversation' ? 'active' : ''}
            aria-pressed={workspace === 'conversation'} onClick={() => setWorkspace('conversation')}>
            Conversations
          </button>
          <button type="button" className={workspace === 'missions' ? 'active' : ''}
            aria-pressed={workspace === 'missions'} onClick={() => {
              setWorkspace('missions');
              void refreshMissions().catch((error: Error) => showPageError(error.message, 'missions'));
            }}>
            Missions <span>{missions.length}</span>
          </button>
        </div>
        {workspace === 'conversation' && <button
          className="new-chat"
          type="button"
          onClick={createConversation}
          disabled={creating || loadingList}
        >
          <span aria-hidden="true">＋</span>
          {creating ? 'Creating…' : 'New conversation'}
        </button>}
        {workspace === 'conversation' && <>
        <div className="sidebar-heading">
          YOUR CONVERSATIONS <span>{conversations.length}</span>
        </div>
        <nav className="conversation-list" aria-label="Conversations">
          {conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className={`conversation-item ${selectedId === conversation.id ? 'selected' : ''}`}
              aria-current={selectedId === conversation.id ? 'page' : undefined}
              onClick={() => selectConversation(conversation.id)}
            >
              <span className="conversation-icon" aria-hidden="true">
                ▤
              </span>
              <span className="conversation-copy">
                <strong>{conversationTitle(conversation)}</strong>
                <small>
                  <time dateTime={conversation.created_at}>
                    {new Date(conversation.created_at).toLocaleDateString()}
                  </time>
                  {' · '}
                  {conversation.message_count
                    ? `${Math.ceil(conversation.message_count / 2)} messages`
                    : 'New conversation'}
                </small>
              </span>
              {selectedId === conversation.id &&
                turn &&
                turn.conversation_id === conversation.id &&
                !terminal(turn.status) && (
                  <span
                    className="sidebar-pulse"
                    aria-label="Response in progress"
                  />
                )}
            </button>
          ))}
          {!conversations.length && !loadingList && (
            <p className="sidebar-empty">
              Your conversations will appear here.
            </p>
          )}
        </nav>
        </>}
        <div className="sidebar-footer">
          <span className="online-dot" /> Local workspace{' '}
          <span className="footer-version">PHASE 3</span>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div className="mobile-brand">
            <span className="brand-mark">✳</span> Factory
          </div>
          <div className="breadcrumb">
            <span>Workspace</span>
            <span className="crumb-separator">/</span>
            <strong>
              {selected
                ? conversationTitle(selected)
                : 'Conversations'}
            </strong>
          </div>
          <div className="topbar-right">
            {isActive && (
              <StatusPill
                status={
                  connection === 'reconnecting'
                    ? 'reconnecting'
                    : connection === 'connecting'
                      ? 'connecting'
                      : turn!.status
                }
              />
            )}
            <span className="avatar" aria-label="Local user">
              S
            </span>
          </div>
        </header>

        {(workspace === 'missions' ? missionError : conversationError) && (
          <div className="error-banner" role="alert">
            <span>{workspace === 'missions' ? missionError : conversationError}</span>
            <button type="button" onClick={retry}>
              Try again
            </button>
          </div>
        )}

        {workspace === 'missions' ? (
          <MissionWorkspace missions={missions} selectedId={selectedMissionId} showArchived={showArchivedMissions}
            onSelect={setSelectedMissionId} onToggleArchived={(archived) => {
              setShowArchivedMissions(archived);
              void refreshMissions(archived).catch((error: Error) => showPageError(error.message, 'missions'));
            }} onRefresh={() => refreshMissions().catch((error: Error) => showPageError(error.message, 'missions'))}
            onArchiveChange={async (missionId, archived) => {
              try {
                await request(`/missions/${missionId}/${archived ? 'archive' : 'restore'}`, { method: 'POST' });
                await refreshMissions();
                clearPageError('missions');
              } catch (error) { showPageError((error as Error).message, 'missions'); }
            }} onRemediate={async (missionId) => {
              try {
                await request(`/missions/${missionId}/remediate`, { method: 'POST' });
                await refreshMissions();
                clearPageError('missions');
              } catch (error) { showPageError((error as Error).message, 'missions'); }
            }} onCommissionQA={async (missionId, commitSha, reassessment) => {
              try {
                await request(`/missions/${missionId}/qa${reassessment ? '/reassess' : ''}`, {
                  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commit_sha: commitSha }),
                });
                await refreshMissions(); clearPageError('missions');
              } catch (error) { showPageError((error as Error).message, 'missions'); }
            }} />
        ) : !selectedId ? (
          <section className="welcome-screen">
            <div className="welcome-icon">✳</div>
            <p className="eyebrow">YOUR AI WORKSPACE</p>
            <h1>
              A fresh space
              <br />
              for your next idea.
            </h1>
            <p className="welcome-copy">
              Start a conversation with your Product Owner. Your history stays
              here, ready whenever you return.
            </p>
            <button
              className="primary-button"
              type="button"
              onClick={createConversation}
              disabled={creating || loadingList}
            >
              ＋ Start a conversation
            </button>
            {loadingList && <p className="muted">Loading conversations…</p>}
          </section>
        ) : (
          <>
            <section className="conversation-heading">
              <div>
                <p className="eyebrow">CONVERSATION</p>
                <h1>
                  {selected
                    ? conversationTitle(selected)
                    : 'Conversation'}
                </h1>
              </div>
              {usage && (
                <div
                  className="total-usage"
                  aria-label="Cumulative conversation usage"
                >
                  <span className="usage-label">CONVERSATION TOTAL</span>
                  <strong>
                    {number(usage.totals.total_tokens)} <small>tokens</small>
                  </strong>
                  <span className="usage-models">
                    {usage.models.join(', ') || 'No model yet'}
                    {usage.usage_status === 'partial' ? ' · partial data' : ''}
                  </span>
                  <details className="cumulative-details">
                    <summary>Usage details</summary>
                    <dl>
                      <div>
                        <dt>Input tokens</dt>
                        <dd>{number(usage.totals.input_tokens)}</dd>
                      </div>
                      <div>
                        <dt>Cached tokens</dt>
                        <dd>{number(usage.totals.cached_input_tokens)}</dd>
                      </div>
                      <div>
                        <dt>Output tokens</dt>
                        <dd>{number(usage.totals.output_tokens)}</dd>
                      </div>
                      <div>
                        <dt>Reasoning tokens</dt>
                        <dd>{number(usage.totals.reasoning_tokens)}</dd>
                      </div>
                      <div>
                        <dt>Total tokens</dt>
                        <dd>{number(usage.totals.total_tokens)}</dd>
                      </div>
                      <div>
                        <dt>Execution duration</dt>
                        <dd>{duration(usage.totals.elapsed_ms)}</dd>
                      </div>
                    </dl>
                  </details>
                </div>
              )}
            </section>
            <section
              className="message-scroll"
              ref={transcriptRef}
              aria-label="Conversation messages"
              onScroll={(event) => {
                const element = event.currentTarget;
                transcriptScrollTopRef.current = element.scrollTop;
                shouldAutoScrollRef.current =
                  element.scrollHeight - element.scrollTop - element.clientHeight < 80;
              }}
              aria-live="polite"
            >
              {busy && !messages.length && (
                <div className="loading-state">
                  <span className="spinner" /> Restoring conversation…
                </div>
              )}
              {!busy && !messages.length && (
                <div className="empty-conversation">
                  <div className="empty-spark">✳</div>
                  <h2>What would you like to explore?</h2>
                  <p>
                    Ask a question, share an idea, or pick up where you left
                    off.
                  </p>
                </div>
              )}
              {messages.map((message) => {
                const turnDetails =
                  message.role === 'assistant' && message.turn_id
                    ? turns[message.turn_id]
                    : null;
                return (
                  <article
                    key={message.id}
                    className={`message-row ${message.role}`}
                  >
                    <div
                      className={`message-avatar ${message.role}`}
                      aria-hidden="true"
                    >
                      {message.role === 'assistant' ? '✳' : 'S'}
                    </div>
                    <div className="message-content">
                      <div className="message-author">
                        {message.role === 'assistant'
                          ? 'Product Owner'
                          : 'You'}
                        {turnDetails && !terminal(turnDetails.status) && (
                          <StatusPill status={turnDetails.status} />
                        )}
                      </div>
                      {message.role === 'assistant' ? (
                        <div className="markdown-body">
                          <MemoizedMarkdown
                            content={
                              message.content ||
                              (isActive && message.turn_id === turn?.id ? ' ' : '')
                            }
                          />
                          {!message.content &&
                            isActive &&
                            message.turn_id === turn?.id && (
                            <span
                              className="typing-indicator"
                              aria-label="Assistant is responding"
                            >
                              <i />
                              <i />
                              <i />
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="user-message">{message.content}</div>
                      )}
                      {turnDetails && terminal(turnDetails.status) && (
                        <>
                          {turnDetails.status === 'failed' && (
                            <p className="turn-error" role="status">
                              Response failed:{' '}
                              {turnDetails.error ||
                                'The request could not be completed.'}
                            </p>
                          )}
                          {turnDetails.status === 'interrupted' && (
                            <p className="turn-error" role="status">
                              This response was interrupted. The partial
                              response is preserved.
                            </p>
                          )}
                          <UsageDetails turn={turnDetails} />
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
              {turn?.status === 'failed' &&
                turn.error &&
                !messages.some(
                  (message) =>
                    message.role === 'assistant' && message.turn_id === turn.id,
                ) && <p className="turn-error">{turn.error}</p>}
              <div ref={endRef} />
            </section>
            <div className="composer-wrap">
              {isActive && (
                <div className="active-notice">
                  <span className="spinner small" /> This conversation is
                  working. You can switch conversations and come back at any
                  time.
                </div>
              )}
              <form className="composer" onSubmit={submit}>
                <label className="sr-only" htmlFor="message-input">
                  Message the assistant
                </label>
                <textarea
                  id="message-input"
                  ref={textAreaRef}
                  value={draft}
                  onChange={(event) => {
                    if (selectedId)
                      setDrafts((current) => ({
                        ...current,
                        [selectedId]: event.target.value,
                      }));
                  }}
                  placeholder={
                    isActive ? 'Response in progress…' : 'Message the Product Owner…'
                  }
                  rows={1}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      if (event.nativeEvent.isComposing || event.keyCode === 229)
                        return;
                      event.preventDefault();
                      void submit(event);
                    }
                  }}
                  disabled={
                    isActive ||
                    isSubmitting ||
                    isRecovering ||
                    loadingConversation
                  }
                />
                <div className="composer-bottom">
                  <span>Enter to send · Shift + Enter for a new line</span>
                  <button
                    className="send-button"
                    type="submit"
                    aria-label="Send message"
                    disabled={
                      !draft.trim() ||
                      isActive ||
                      isSubmitting ||
                      isRecovering ||
                      loadingConversation
                    }
                  >
                    {isSubmitting ? (
                      <span className="spinner small" />
                    ) : (
                      <span aria-hidden="true">↑</span>
                    )}
                  </button>
                </div>
              </form>
              <p className="disclaimer">
                AI responses may be inaccurate. Review important information.
              </p>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

function MissionWorkspace({
  missions, selectedId, showArchived, onSelect, onToggleArchived, onRefresh, onArchiveChange, onRemediate, onCommissionQA,
}: {
  missions: Mission[];
  selectedId: string | null;
  showArchived: boolean;
  onSelect: (id: string) => void;
  onToggleArchived: (archived: boolean) => void;
  onRefresh: () => void;
  onArchiveChange: (missionId: string, archived: boolean) => Promise<void>;
  onRemediate: (missionId: string) => Promise<void>;
  onCommissionQA: (missionId: string, commitSha: string, reassessment: boolean) => Promise<void>;
}) {
  const [remediating, setRemediating] = useState(false);
  const [commissioningQA, setCommissioningQA] = useState(false);
  const selected = missions.find(({ id }) => id === selectedId);
  const refreshRef = useRef(onRefresh);
  const refreshingRef = useRef(false);
  const hasActiveExecutions = missions.some(({ engineering_execution, qa_assessments }) =>
    (engineering_execution && !['completed', 'failed', 'budget_exhausted'].includes(engineering_execution.status)) ||
    qa_assessments?.some(({ status }) => !['completed', 'failed'].includes(status)));
  useEffect(() => {
    refreshRef.current = onRefresh;
  }, [onRefresh]);
  useEffect(() => {
    if (!hasActiveExecutions) return;
    const timer = setInterval(() => {
      if (refreshingRef.current) return;
      refreshingRef.current = true;
      void Promise.resolve().then(() => refreshRef.current()).finally(() => { refreshingRef.current = false; });
    }, 2000);
    return () => clearInterval(timer);
  }, [hasActiveExecutions]);
  return (
    <section className="mission-workspace" aria-label="Mission workspace">
      <header className="mission-heading">
        <div>
          <p className="eyebrow">ENGINEERING BRIEFS</p>
          <h1>Missions</h1>
          <p>Objectives understood by the Product Owner, preserved independently from chat.</p>
        </div>
        <button type="button" className="mission-refresh" onClick={onRefresh}>Refresh</button>
      </header>
      <div className="mission-filter" aria-label="Mission view">
        <button type="button" aria-pressed={!showArchived} className={!showArchived ? 'active' : ''}
          onClick={() => onToggleArchived(false)}>Active missions</button>
        <button type="button" aria-pressed={showArchived} className={showArchived ? 'active' : ''}
          onClick={() => onToggleArchived(true)}>Archived missions</button>
      </div>
      <div className="mission-layout">
        <nav className="mission-list" aria-label="Mission overview">
          <div className="mission-list-heading">{showArchived ? 'ARCHIVED MISSIONS' : 'ACTIVE MISSIONS'} <span>{missions.length}</span></div>
          {missions.map((mission) => (
            <button key={mission.id} type="button"
              className={`mission-card ${selectedId === mission.id ? 'selected' : ''}`}
              aria-current={selectedId === mission.id ? 'page' : undefined}
              onClick={() => onSelect(mission.id)}>
              <span className={`mission-status status-${mission.status}`}>{mission.status === 'ready' ? 'Ready' : 'Defining'}</span>
              {mission.engineering_execution && <span className={`mission-execution-pill execution-${mission.engineering_execution.status}`}>{executionLabel(mission.engineering_execution.status)}</span>}
              <strong>{mission.title}</strong>
              <small>{mission.objective}</small>
            </button>
          ))}
          {!missions.length && <p className="mission-empty">{showArchived ? 'No archived missions.' : 'No active missions yet. Describe an objective in a conversation and the Product Owner can capture it here.'}</p>}
        </nav>
        {selected ? (
          <article className="mission-detail" aria-label="Mission detail">
            <div className="mission-detail-top">
              <div><p className="eyebrow">MISSION DETAIL</p><h2>{selected.title}</h2></div>
              <span className={`mission-status status-${selected.status}`}>{selected.status === 'ready' ? 'Ready for engineering' : 'Still defining'}</span>
            </div>
            <section><h3>Objective</h3><p>{selected.objective}</p></section>
            <MissionList title="Requirements" items={selected.requirements} />
            <MissionList title="Acceptance criteria" items={selected.acceptance_criteria} />
            <MissionList title="Constraints" items={selected.constraints} />
            <EngineeringDetails execution={selected.engineering_execution ?? null} history={selected.engineering_executions ?? []}
              cumulativeUsage={selected.engineering_usage} />
            <section className="engineering-details" aria-label="Independent QA history">
              <div className="engineering-heading"><h3>Independent QA assurance</h3></div>
              {(selected.qa_assessments ?? []).map((assessment) => <details key={assessment.assessment_id} className="engineering-progress" open>
                <summary>{assessment.status} · {assessment.readiness ?? 'readiness pending'} · {assessment.target_commit.slice(0, 12)}</summary>
                <p>{assessment.summary || assessment.error || 'Assessment in progress.'}</p>
                <dl className="engineering-meta"><div><dt>Model</dt><dd>{assessment.model ?? 'pending'}</dd></div>
                  <div><dt>Usage</dt><dd>{number(assessment.usage.total_tokens)} tokens · {assessment.usage.usage_status}</dd></div></dl>
                {assessment.findings.map((finding) => <p key={finding.id}><strong>{finding.severity}: {finding.title}</strong><br /><code>Finding {finding.id}</code><br />{finding.evidence}</p>)}
                {assessment.criterion_evidence.map((item) => <p key={item.criterion}><strong>Mission criterion: {item.criterion}</strong><br />{item.evidence}</p>)}
                {assessment.prior_finding_dispositions.map((item) => <p key={item.finding_id}>Prior finding <code>{item.finding_id}</code> ({item.source_finding_severity ?? 'unknown'}: {item.source_finding_title ?? 'source finding'} from {item.source_assessment_id ?? 'earlier assessment'} · {item.source_commit?.slice(0, 12) ?? 'commit unavailable'}) — {item.disposition}: {item.evidence}</p>)}
                {assessment.verification.map((item, index) => <p key={`${item.command}-${index}`}>{item.exit_code === 0 ? 'Verified' : 'Failed'} · <code>{item.command}</code>: {item.summary}</p>)}
                {assessment.progress.map(({ at, message }, index) => <p key={`${at}-${index}`}>{new Date(at).toLocaleString()} · {message}</p>)}
              </details>)}
              {selected.engineering_execution?.commit_sha && selected.engineering_execution.status === 'completed' && !selected.archived && (() => {
                const history = selected.qa_assessments ?? [];
                const reassessment = history.length > 0;
                const candidateCommit = selected.engineering_execution?.commit_sha?.toLowerCase() ?? '';
                const sameCandidate = hasActiveOrCompletedAssessmentForCommit(history, candidateCommit);
                return <button className="mission-refresh" type="button" disabled={commissioningQA || sameCandidate}
                  onClick={async () => { setCommissioningQA(true); try {
                    await onCommissionQA(selected.id, selected.engineering_execution!.commit_sha!, reassessment);
                  } finally { setCommissioningQA(false); } }}>
                  {commissioningQA ? 'Commissioning QA…' : sameCandidate ? 'Candidate already assessed' : reassessment ? 'Reassess latest candidate' : 'Commission independent QA'}
                </button>;
              })()}
              <p>QA is an independent readiness assessment only; it does not accept, merge, or deploy a mission.</p>
            </section>
            {selected.archived ? (
              <button className="mission-refresh" type="button" onClick={() => void onArchiveChange(selected.id, false)}>Restore mission</button>
            ) : selected.engineering_execution?.status === 'completed' ? (
              <button className="mission-refresh" type="button" onClick={() => void onArchiveChange(selected.id, true)}>Archive mission</button>
            ) : null}
            {selected.engineering_execution?.status === 'completed' && selected.engineering_execution.pull_request_number &&
              <button className="primary-button" type="button" disabled={remediating} onClick={async () => {
                setRemediating(true);
                try { await onRemediate(selected.id); } finally { setRemediating(false); }
              }}>{remediating ? 'Starting remediation…' : 'Remediate review feedback'}</button>}
            <div className="mission-origin">Originating conversation <code>{selected.conversation_id}</code></div>
          </article>
        ) : (
          <div className="mission-detail mission-detail-empty"><div className="empty-spark">✳</div><h2>Select a mission</h2><p>Mission objectives, requirements, acceptance criteria and status will appear here.</p></div>
        )}
      </div>
    </section>
  );
}

function executionLabel(status: EngineeringExecution['status']) {
  return ({ queued: 'Queued', preparing: 'Preparing', implementing: 'Implementing', verifying: 'Verifying',
    publishing: 'Publishing', completed: 'PR open', failed: 'Failed · recoverable', budget_exhausted: 'Budget exhausted · recoverable' })[status];
}

function EngineeringDetails({ execution, history, cumulativeUsage }: {
  execution: EngineeringExecution | null; history: EngineeringExecution[]; cumulativeUsage?: Usage & { usage_status: 'complete' | 'partial' };
}) {
  const [expandedVerification, setExpandedVerification] = useState<Record<string, boolean>>({});
  if (!execution) return null;
  const active = !['completed', 'failed', 'budget_exhausted'].includes(execution.status);
  const usage = execution.usage;
  const renderVerificationResults = (results: { command: string; exit_code: number; summary: string; commit_sha?: string }[], group: string) => {
    const commandOccurrences = new Map<string, number>();
    return <ul className="verification-list">{results.map((item) => {
      const occurrence = commandOccurrences.get(item.command) ?? 0;
      commandOccurrences.set(item.command, occurrence + 1);
      const resultId = `${execution.execution_id}:${group}:${item.command}:${occurrence}`;
      const expanded = Boolean(expandedVerification[resultId]);
      return <li key={resultId}>
        <strong className={item.exit_code === 0 ? 'verification-pass' : 'verification-fail'}>{item.exit_code === 0 ? 'PASS' : `FAIL (${item.exit_code})`}</strong>
        <code>{item.command}</code>
        {item.commit_sha && <small>Candidate {item.commit_sha.slice(0, 12)}</small>}
        <button type="button" className="verification-toggle" aria-expanded={expanded}
          aria-label={`${expanded ? 'Hide' : 'Show'} output for ${item.command}`} onClick={() => setExpandedVerification((current) => ({ ...current, [resultId]: !current[resultId] }))}>
          {expanded ? 'Hide output' : 'Show output'}
        </button>
        {expanded && <pre className="verification-output">{removeAnsiEscapeCodes(item.summary)}</pre>}
      </li>;
    })}</ul>;
  };
  return (
    <section className="engineering-details" aria-label="Engineering execution">
      <div className="engineering-heading">
        <div><h3>Engineering execution</h3><span className={`mission-execution-pill execution-${execution.status}`}>{executionLabel(execution.status)}</span></div>
        {active && <span className="engineering-live"><i /> Updating</span>}
      </div>
      {execution.error && <p className="engineering-error" role="status">{execution.error}</p>}
      <dl className="engineering-meta">
        <div><dt>Attempt</dt><dd>{execution.attempt}</dd></div>
        {execution.model && <div><dt>Model</dt><dd>{execution.model}</dd></div>}
        <div><dt>Execution usage</dt><dd>{number(usage.total_tokens)} tokens · {usage.usage_status}</dd></div>
        {cumulativeUsage && <div><dt>Mission total</dt><dd>{number(cumulativeUsage.total_tokens)} tokens · {cumulativeUsage.usage_status}</dd></div>}
        <div><dt>Requests</dt><dd>{number(usage.requests)}</dd></div>
        <div><dt>Duration</dt><dd>{duration(usage.elapsed_ms)}</dd></div>
        {execution.branch && <div><dt>Feature branch</dt><dd><code>{execution.branch}</code></dd></div>}
        {execution.commit_sha && <div><dt>Commit</dt><dd><code>{execution.commit_sha.slice(0, 12)}</code></dd></div>}
      </dl>
      {execution.pull_request_url && <a className="engineering-pr" href={execution.pull_request_url} target="_blank" rel="noreferrer">
        Pull request #{execution.pull_request_number}: {execution.pull_request_title ?? 'Open on GitHub'} ↗
      </a>}
      {execution.progress.length > 0 && <div className="engineering-progress"><h4>Progress</h4><ol>
        {execution.progress.slice(-8).map((item, index) => <li key={`${item.at}-${index}`}><span>{item.message}</span><time>{new Date(item.at).toLocaleTimeString()}</time></li>)}
      </ol></div>}
      {execution.verification.length > 0 && (() => {
        const passed = execution.verification.filter(({ exit_code }) => exit_code === 0).length;
        const failed = execution.verification.length - passed;
        return <div className="engineering-progress"><h4>Verification evidence</h4>
          <p className="verification-summary">{execution.verification.length} {execution.verification.length === 1 ? 'check' : 'checks'} · {passed} passed · {failed} failed</p>
          {renderVerificationResults(execution.verification, 'current')}
        </div>;
      })()}
      {(execution.attempt_history ?? []).length > 0 && <details className="engineering-progress"><summary>Earlier attempt evidence ({execution.attempt_history.length})</summary>
        <ol>{(execution.attempt_history ?? []).map((attempt) => <li key={attempt.attempt}>
          <strong>Attempt {attempt.attempt}: {executionLabel(attempt.status)}</strong>{attempt.model && ` · ${attempt.model}`} · {number(attempt.usage.total_tokens)} tokens · {attempt.outcome}
          {attempt.verification.length > 0 && renderVerificationResults(attempt.verification, `attempt-${attempt.attempt}`)}
        </li>)}</ol>
      </details>}
      {history.length > 1 && <details className="engineering-progress"><summary>Execution history ({history.length})</summary>
        <ol>{history.slice(0, -1).map((item) => <li key={item.execution_id}>
          <strong>Execution {item.execution_id.slice(0, 8)}: {executionLabel(item.status)}</strong>{item.model && ` · ${item.model}`} · {number(item.usage.total_tokens)} tokens · {item.verification.length} checks
          {item.error && <p>{item.error}</p>}
          {item.verification.length > 0 && renderVerificationResults(item.verification, `history-${item.execution_id}`)}
        </li>)}</ol>
      </details>}
    </section>
  );
}

function removeAnsiEscapeCodes(value: string) {
  return value.replace(/\u001B(?:\][\s\S]*?(?:\u0007|\u001B\\|\u009C)|[\^PX_][\s\S]*?(?:\u001B\\|\u009C)|\[[0-?]*[ -/]*[@-~]|[ -/]*[\x30-\x7E])|\u009D[\s\S]*?(?:\u0007|\u009C|\u001B\\)|[\u0090\u0098\u009E\u009F][\s\S]*?(?:\u009C|\u001B\\)|\u009B[0-?]*[ -/]*[@-~]/g, '');
}

function MissionList({ title, items }: { title: string; items: string[] }) {
  return <section className="mission-detail-section"><h3>{title}</h3>{items.length ? <ul>{items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul> : <p className="mission-unspecified">Not specified</p>}</section>;
}

function conversationTitle(conversation: Conversation) {
  return conversation.title?.trim() || 'New conversation';
}

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <ConversationApp />
    </React.StrictMode>,
  );
