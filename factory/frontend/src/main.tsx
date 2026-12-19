import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './styles.css';

type Conversation = {
  id: string;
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
};

const api = '/api';
const terminal = (status: TurnStatus) =>
  ['completed', 'failed', 'interrupted'].includes(status);
const number = (value: number | undefined) =>
  new Intl.NumberFormat().format(value ?? 0);
const duration = (ms: number | undefined) => {
  if (!ms) return '0s';
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${api}${path}`, init);
  const body = (await response.json().catch(() => ({}))) as T & {
    error?: string;
  };
  if (!response.ok)
    throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

async function readSnapshot(
  conversationId: string,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const [messageResponse, usageResponse] = await Promise.all([
    request<{ messages: Message[] }>(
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
  const turnResults = await Promise.all(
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
  const latestTurn = turnIds.length ? turns[turnIds.at(-1)!] : null;
  return { messages, latestTurn, turns, usage: usageResponse.usage };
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

export function ConversationApp() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [turn, setTurn] = useState<Turn | null>(null);
  const [turns, setTurns] = useState<Record<string, Turn>>({});
  const [usage, setUsage] = useState<ConversationUsage | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [draft, setDraft] = useState('');
  const [pageError, setPageError] = useState('');
  const [connection, setConnection] = useState<
    'connecting' | 'connected' | 'reconnecting'
  >('connecting');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const loadedConversationRef = useRef<string | null>(null);

  const refreshList = useCallback(async (signal?: AbortSignal) => {
    const result = await request<{ conversations: Conversation[] }>(
      '/conversations',
      { signal },
    );
    setConversations(result.conversations);
    return result.conversations;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingList(true);
    refreshList(controller.signal)
      .then((items) => {
        if (!selectedId && items.length) setSelectedId(items[0].id);
      })
      .catch((error: Error) => {
        if (error.name !== 'AbortError') setPageError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingList(false);
      });
    return () => controller.abort();
  }, [refreshList]);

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
    setLoadingConversation(true);
    setPageError('');
    setConnection('connecting');
    readSnapshot(selectedId, controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setMessages(snapshot.messages);
        setTurn(snapshot.latestTurn);
        setTurns(snapshot.turns);
        setUsage(snapshot.usage);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setPageError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingConversation(false);
      });
    return () => controller.abort();
  }, [selectedId, refreshVersion]);

  useEffect(() => {
    if (
      !selectedId ||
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
    const after = assistant?.last_event_id ?? 0;
    const source = new EventSource(
      `${api}/conversations/${selectedId}/turns/${turn.id}/events?after=${after}`,
    );
    eventSourceRef.current = source;
    setConnection('connecting');
    source.onopen = () => setConnection('connected');
    source.onerror = () => setConnection('reconnecting');

    const handle = (event: MessageEvent<string>) => {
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
      source.close();
      if (eventSourceRef.current === source) eventSourceRef.current = null;
    };
    // Keep the same EventSource while queued transitions to running. Reopening
    // on that status change can replay a delta received just after `started`.
    // EventSource itself resumes from its Last-Event-ID after a transport drop;
    // leaving the effect keyed to the conversation/turn avoids replaying the
    // initial snapshot cursor during an ordinary status update.
  }, [selectedId, turn?.id, messages.length, refreshList]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages]);

  const createConversation = async () => {
    setCreating(true);
    setPageError('');
    try {
      const result = await request<{ conversation: Conversation }>(
        '/conversations',
        { method: 'POST' },
      );
      setConversations((current) => [result.conversation, ...current]);
      setSelectedId(result.conversation.id);
    } catch (error) {
      setPageError((error as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const retry = async () => {
    setPageError('');
    try {
      const items = await refreshList();
      if (!selectedId && items.length) setSelectedId(items[0].id);
      else if (selectedId) setRefreshVersion((version) => version + 1);
    } catch (error) {
      setPageError((error as Error).message);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const conversationId = selectedId;
    const content = draft.trim();
    if (
      !conversationId ||
      !content ||
      submitting ||
      (turn && !terminal(turn.status))
    )
      return;
    setSubmitting(true);
    setPageError('');
    try {
      const result = await request<{ turn: Turn }>(
        `/conversations/${conversationId}/messages`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content }),
        },
      );
      setDraft('');
      const snapshot = await readSnapshot(conversationId);
      if (selectedIdRef.current === conversationId) {
        setMessages(snapshot.messages);
        setTurn(snapshot.latestTurn ?? result.turn);
        setTurns(snapshot.turns);
        setUsage(snapshot.usage);
        void refreshList().catch(() => undefined);
      }
    } catch (error) {
      if (selectedIdRef.current === conversationId)
        setPageError((error as Error).message);
    } finally {
      setSubmitting(false);
      if (selectedIdRef.current === conversationId)
        textAreaRef.current?.focus();
    }
  };

  const selected = conversations.find(
    (conversation) => conversation.id === selectedId,
  );
  const isActive = Boolean(turn && !terminal(turn.status));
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
        <button
          className="new-chat"
          type="button"
          onClick={createConversation}
          disabled={creating}
        >
          <span aria-hidden="true">＋</span>
          {creating ? 'Creating…' : 'New conversation'}
        </button>
        <div className="sidebar-heading">
          YOUR CONVERSATIONS <span>{conversations.length}</span>
        </div>
        <nav className="conversation-list" aria-label="Conversations">
          {conversations.map((conversation, index) => (
            <button
              key={conversation.id}
              type="button"
              className={`conversation-item ${selectedId === conversation.id ? 'selected' : ''}`}
              aria-current={selectedId === conversation.id ? 'page' : undefined}
              onClick={() => setSelectedId(conversation.id)}
            >
              <span className="conversation-icon" aria-hidden="true">
                ▤
              </span>
              <span className="conversation-copy">
                <strong>{conversationTitle(conversation, index)}</strong>
                <small>
                  {conversation.message_count
                    ? `${Math.ceil(conversation.message_count / 2)} messages`
                    : 'New conversation'}
                </small>
              </span>
              {selectedId === conversation.id &&
                turn &&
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
        <div className="sidebar-footer">
          <span className="online-dot" /> Local workspace{' '}
          <span className="footer-version">PHASE 2</span>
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
                ? conversationTitle(selected, conversations.indexOf(selected))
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

        {pageError && (
          <div className="error-banner" role="alert">
            <span>{pageError}</span>
            <button type="button" onClick={retry}>
              Try again
            </button>
          </div>
        )}

        {!selectedId ? (
          <section className="welcome-screen">
            <div className="welcome-icon">✳</div>
            <p className="eyebrow">YOUR AI WORKSPACE</p>
            <h1>
              A fresh space
              <br />
              for your next idea.
            </h1>
            <p className="welcome-copy">
              Start a conversation with your AI assistant. Your history stays
              here, ready whenever you return.
            </p>
            <button
              className="primary-button"
              type="button"
              onClick={createConversation}
              disabled={creating}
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
                    ? conversationTitle(
                        selected,
                        conversations.indexOf(selected),
                      )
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
                  <span>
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
              aria-label="Conversation messages"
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
                          ? 'Factory assistant'
                          : 'You'}
                        {turnDetails && !terminal(turnDetails.status) && (
                          <StatusPill status={turnDetails.status} />
                        )}
                      </div>
                      {message.role === 'assistant' ? (
                        <div className="markdown-body">
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>
                            {message.content || (isActive ? ' ' : '')}
                          </ReactMarkdown>
                          {!message.content && isActive && (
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
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={
                    isActive ? 'Response in progress…' : 'Message Factory…'
                  }
                  rows={1}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      void submit(event);
                    }
                  }}
                  disabled={isActive || submitting || loadingConversation}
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
                      submitting ||
                      loadingConversation
                    }
                  >
                    {submitting ? (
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

function conversationTitle(conversation: Conversation, index: number) {
  return conversation.message_count
    ? `Conversation ${new Date(conversation.updated_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
    : `New conversation ${index + 1}`;
}

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <ConversationApp />
    </React.StrictMode>,
  );
