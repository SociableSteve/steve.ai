import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConversationApp } from '../src/main';

type Listener = (event: MessageEvent<string>) => void;
class MockEventSource {
  static CLOSED = 2;
  static instances: MockEventSource[] = [];
  readonly listeners = new Map<string, Listener[]>();
  closed = false;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    MockEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: EventListener) {
    const callbacks = this.listeners.get(type) ?? [];
    callbacks.push(listener as Listener);
    this.listeners.set(type, callbacks);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown, lastEventId: string) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(
        new MessageEvent(type, { data: JSON.stringify(data), lastEventId }),
      );
    }
  }
}

const totals = {
  requests: 1,
  input_tokens: 10,
  cached_input_tokens: 2,
  output_tokens: 8,
  reasoning_tokens: 3,
  total_tokens: 18,
  elapsed_ms: 900,
};
const conversationA = {
  id: 'conversation-a',
  title: 'Project planning',
  created_at: '2025-01-01',
  updated_at: '2025-01-01',
  message_count: 0,
};
const conversationB = {
  id: 'conversation-b',
  title: 'Meal planning',
  created_at: '2025-01-02',
  updated_at: '2025-01-02',
  message_count: 0,
};
const activeTurn = {
  id: 'turn-a',
  conversation_id: conversationA.id,
  status: 'running',
  model: 'test-model',
  error: null,
  created_at: '2025-01-01',
  started_at: '2025-01-01',
  completed_at: null,
  usage: totals,
  usage_status: 'partial',
};
function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}
function userMessage(
  conversationId: string,
  turnId: string,
  content: string,
): object {
  return {
    id: `user-${turnId}`,
    conversation_id: conversationId,
    turn_id: turnId,
    role: 'user',
    content,
    created_at: '2025-01-01',
    last_event_id: 3,
  };
}
function assistantMessage(
  conversationId: string,
  turnId: string,
  content: string,
  cursor: number,
): object {
  return {
    id: `assistant-${turnId}`,
    conversation_id: conversationId,
    turn_id: turnId,
    role: 'assistant',
    content,
    created_at: '2025-01-01',
    last_event_id: cursor,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource);
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.endsWith('/conversations'))
      return jsonResponse({ conversations: [conversationA, conversationB] });
    if (
      path.endsWith('/conversations/conversation-a/messages') ||
      path.endsWith('/conversations/conversation-b/messages')
    )
      return jsonResponse({ messages: [] });
    if (
      path.endsWith('/conversations/conversation-a/usage') ||
      path.endsWith('/conversations/conversation-b/usage')
    ) {
      return jsonResponse({
        usage: {
          turn_count: 0,
          models: [],
          usage_status: 'complete',
          totals: { ...totals, total_tokens: 0 },
        },
      });
    }
    return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('conversation workspace', () => {
  it('uses content titles as conversation names and keeps creation dates as metadata', async () => {
    render(<ConversationApp />);
    const conversation = await screen.findByRole('button', { name: /Project planning/ });
    expect(conversation.querySelector('strong')).toHaveTextContent('Project planning');
    expect(conversation.querySelector('strong')).not.toHaveTextContent('conversation-a');
    expect(conversation.querySelector('time')).toHaveAttribute('dateTime', '2025-01-01');
  });

  it('shows a clear fallback title when no content-based title is available', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [{ ...conversationA, title: 'New conversation' }] });
      if (path.endsWith('/conversations/conversation-a/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });
    render(<ConversationApp />);
    expect(await screen.findByRole('button', { name: /New conversation/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New conversation' })).toBeInTheDocument();
  });

  it('refreshes conversation metadata when returning after a title is assigned', async () => {
    let titleAssigned = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({
          conversations: [
            { ...conversationA, title: titleAssigned ? 'Updated title' : 'New conversation' },
            conversationB,
          ],
        });
      if (path.endsWith('/conversations/conversation-a/messages') ||
          path.endsWith('/conversations/conversation-b/messages'))
        return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage') ||
          path.endsWith('/conversations/conversation-b/usage'))
        return jsonResponse({
          usage: { turn_count: 0, models: [], usage_status: 'complete', totals },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await screen.findByRole('button', { name: /New conversation/ });
    await user.click(screen.getByRole('button', { name: /Meal planning/ }));
    await screen.findByText('What would you like to explore?');
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([path]) => String(path).endsWith('/conversations')),
      ).toHaveLength(2),
    );

    // The title was assigned while this conversation was not selected.
    titleAssigned = true;
    const conversationList = within(
      screen.getByRole('navigation', { name: 'Conversations' }),
    );
    await user.click(
      conversationList.getByText('New conversation', { selector: 'strong' })
        .closest('button')!,
    );
    expect(
      await conversationList.findByText('Updated title', { selector: 'strong' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Updated title' })).toBeInTheDocument();
  });

  it('refreshes title metadata after an accepted submission even when the user switched away', async () => {
    let committed = false;
    let postStarted!: () => void;
    const started = new Promise<void>((resolve) => { postStarted = resolve; });
    let finishPost!: (response: Response) => void;
    const pendingPost = new Promise<Response>((resolve) => { finishPost = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [
          { ...conversationA, title: committed ? 'Garden planning' : 'New conversation' },
          conversationB,
        ] });
      if (path.endsWith('/conversations/conversation-a/messages') && init?.method === 'POST') {
        postStarted();
        const response = await pendingPost;
        committed = true;
        return response;
      }
      if (path.endsWith('/conversations/conversation-a/messages') ||
          path.endsWith('/conversations/conversation-b/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage') ||
          path.endsWith('/conversations/conversation-b/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await screen.findByRole('button', { name: /New conversation/ });
    const input = await screen.findByRole('textbox', { name: 'Message the assistant' });
    await user.type(input, 'Help me plan a garden for spring');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await started;
    await user.click(screen.getByRole('button', { name: /Meal planning/ }));
    finishPost(await jsonResponse({ turn: { ...activeTurn, status: 'queued' } }, 202));
    await waitFor(() => expect(
      within(screen.getByRole('navigation', { name: 'Conversations' }))
        .getByText('Garden planning', { selector: 'strong' }),
    ).toBeInTheDocument());
  });

  it('switches away from an executing conversation and restores its completed history without duplicate text', async () => {
    let executionDone = false;
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA, conversationB] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        return jsonResponse({
          messages: executionDone
            ? [
                userMessage(conversationA.id, 'turn-a', 'Please explain'),
                assistantMessage(
                  conversationA.id,
                  'turn-a',
                  'The result is **42**.\n\n```ts\nconst answer = 42;\n```',
                  5,
                ),
              ]
            : [
                userMessage(conversationA.id, 'turn-a', 'Please explain'),
                assistantMessage(
                  conversationA.id,
                  'turn-a',
                  'The result is ',
                  3,
                ),
              ],
        });
      }
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({
          turn: executionDone
            ? {
                ...activeTurn,
                status: 'completed',
                completed_at: '2025-01-01',
                usage_status: 'complete',
              }
            : activeTurn,
        });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: executionDone ? 'complete' : 'partial',
            totals,
          },
        });
      if (path.endsWith('/conversations/conversation-b/messages'))
        return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-b/usage'))
        return jsonResponse({
          usage: {
            turn_count: 0,
            models: [],
            usage_status: 'complete',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    await screen.findByText('The result is');
    const stream = await waitFor(() => {
      const found = MockEventSource.instances.find(({ url }) =>
        url.includes('turn-a'),
      );
      expect(found).toBeDefined();
      return found!;
    });
    expect(stream.url).toContain('after=3');
    await user.click(
      screen.getByRole('button', { name: /Meal planning/ }),
    );
    expect(stream.closed).toBe(true);
    expect(
      await screen.findByText('What would you like to explore?'),
    ).toBeInTheDocument();

    executionDone = true;
    await user.click(
      screen.getByRole('button', { name: /Project planning/ }),
    );
    const answer = await screen.findByText(
      (_content, element) =>
        element?.tagName === 'P' && element.textContent === 'The result is 42.',
    );
    expect(answer.querySelector('strong')?.textContent).toBe('42');
    expect(
      screen.getByText('const answer = 42;').closest('pre'),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText('Cumulative conversation usage').textContent,
    ).toContain('18');
    await user.click(screen.getByText('Usage details'));
    expect(screen.getAllByText('Cached tokens')).toHaveLength(2);
    await user.click(screen.getByText('Turn usage'));
    expect(screen.getAllByText('Execution duration')).toHaveLength(2);
    expect(
      MockEventSource.instances.filter(({ url }) => url.includes('turn-a')),
    ).toHaveLength(1);
  });

  it('reconnects from the persisted cursor and reconciles streamed content and usage once', async () => {
    let completed = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Continue'),
            assistantMessage(
              conversationA.id,
              'turn-a',
              completed ? 'Hello world' : 'Hello ',
              completed ? 5 : 3,
            ),
          ],
        });
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({
          turn: {
            ...activeTurn,
            status: completed ? 'completed' : 'running',
            completed_at: completed ? '2025-01-01' : null,
            usage_status: completed ? 'complete' : 'partial',
          },
        });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: completed ? 'complete' : 'partial',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    await screen.findByText('Hello');
    const stream = await waitFor(() => {
      const found = MockEventSource.instances.find(({ url }) =>
        url.includes('turn-a'),
      );
      expect(found).toBeDefined();
      return found!;
    });
    expect(stream.url).toContain('after=3');
    stream.onerror?.();
    await screen.findByText('Reconnecting');
    completed = true;
    stream.emit('delta', { text: 'world' }, '4');
    stream.emit('completed', { status: 'completed', usage: totals }, '5');

    await screen.findByText('Hello world');
    await waitFor(() =>
      expect(
        screen.getByLabelText('Cumulative conversation usage').textContent,
      ).not.toContain('partial data'),
    );
    expect(screen.getByText('Hello world').textContent).toBe('Hello world');
    expect(
      screen.getByLabelText('Cumulative conversation usage').textContent,
    ).toContain('18');
    expect(stream.closed).toBe(true);
  });

  it('does not reopen the stream when a queued turn starts and replay its first delta', async () => {
    const queued = { ...activeTurn, status: 'queued', started_at: null };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Continue'),
            assistantMessage(conversationA.id, 'turn-a', '', 2),
          ],
        });
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({ turn: queued });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: 'partial',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    await screen.findByText('Continue');
    const stream = await waitFor(() => {
      const found = MockEventSource.instances.find(({ url }) =>
        url.includes('turn-a'),
      );
      expect(found).toBeDefined();
      return found!;
    });
    expect(stream.url).toContain('after=2');

    await act(async () => {
      stream.emit('started', { status: 'running' }, '3');
    });
    expect(
      MockEventSource.instances.filter(({ url }) => url.includes('turn-a')),
    ).toHaveLength(1);
    await act(async () => {
      stream.emit('delta', { text: 'Hello' }, '4');
    });
    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(
      MockEventSource.instances.filter(({ url }) => url.includes('turn-a')),
    ).toHaveLength(1);
  });

  it('creates a conversation, submits one message, and blocks duplicates during its active turn', async () => {
    const created = { ...conversationA, message_count: 0 };
    const queued = { ...activeTurn, status: 'queued', started_at: null };
    let submitted = 0;
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('/conversations') && init?.method === 'POST')
          return jsonResponse({ conversation: created }, 201);
        if (path.endsWith('/conversations'))
          return jsonResponse({
            conversations: submitted ? [{ ...created, message_count: 2 }] : [],
          });
        if (
          path.endsWith('/conversations/conversation-a/messages') &&
          init?.method === 'POST'
        ) {
          submitted++;
          return jsonResponse({ turn: queued }, 202);
        }
        if (path.endsWith('/conversations/conversation-a/messages'))
          return jsonResponse({
            messages: submitted
              ? [
                  userMessage(created.id, 'turn-a', 'Hello assistant'),
                  assistantMessage(created.id, 'turn-a', '', 1),
                ]
              : [],
          });
        if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
          return jsonResponse({ turn: queued });
        if (path.endsWith('/conversations/conversation-a/usage'))
          return jsonResponse({
            usage: {
              turn_count: submitted ? 1 : 0,
              models: submitted ? ['test-model'] : [],
              usage_status: 'partial',
              totals: { ...totals, total_tokens: 0 },
            },
          });
        return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
      },
    );

    const user = userEvent.setup();
    render(<ConversationApp />);
    await user.click(
      await screen.findByRole('button', { name: /Start a conversation/ }),
    );
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    await user.type(input, 'Hello assistant');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText('Hello assistant');
    expect(submitted).toBe(1);
    expect(input).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it('retries an uncertain submission with the same idempotency key', async () => {
    const postKeys: string[] = [];
    let acceptedSubmissions = 0;
    let posts = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages') && init?.method === 'POST') {
        posts += 1;
        postKeys.push(new Headers(init.headers).get('idempotency-key') ?? '');
        if (posts === 1) {
          acceptedSubmissions += 1;
          throw new TypeError('connection lost after server accepted the request');
        }
        return jsonResponse({ turn: activeTurn }, 202);
      }
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: acceptedSubmissions
            ? [
                userMessage(conversationA.id, activeTurn.id, 'Retry safely'),
                assistantMessage(conversationA.id, activeTurn.id, '', 1),
              ]
            : [],
          turns: acceptedSubmissions ? [activeTurn] : [],
        });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: acceptedSubmissions ? 1 : 0,
            models: acceptedSubmissions ? ['test-model'] : [],
            usage_status: 'partial',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    await user.type(input, 'Retry safely');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'safely confirm it before sending another message',
    );
    expect(input).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts).toBe(2));
    expect(postKeys[0]).toBeTruthy();
    expect(postKeys[1]).toBe(postKeys[0]);
    expect(acceptedSubmissions).toBe(1);
    await waitFor(() => expect(input).toBeDisabled());
    expect(input).toHaveValue('');
  });

  it('refreshes recovery when an uncertain submission finishes after A-B-A selection', async () => {
    let accepted = false;
    let posts = 0;
    let aMessageReads = 0;
    let resolveRetry!: (response: Response) => void;
    const pendingRetry = new Promise<Response>((resolve) => {
      resolveRetry = resolve;
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA, conversationB] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        if (init?.method === 'POST') {
          posts += 1;
          if (posts === 1) throw new TypeError('connection lost');
          return pendingRetry;
        }
        aMessageReads += 1;
        return jsonResponse({
          messages: accepted
            ? [
                userMessage(conversationA.id, activeTurn.id, 'Recover this turn'),
                assistantMessage(conversationA.id, activeTurn.id, '', 1),
              ]
            : [],
          turns: accepted ? [activeTurn] : [],
        });
      }
      if (path.endsWith('/conversations/conversation-b/messages'))
        return jsonResponse({ messages: [], turns: [] });
      if (path.endsWith('/conversations/conversation-a/usage') ||
          path.endsWith('/conversations/conversation-b/usage'))
        return jsonResponse({
          usage: {
            turn_count: accepted ? 1 : 0,
            models: [],
            usage_status: 'partial',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', { name: 'Message the assistant' });
    await user.type(input, 'Recover this turn');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts).toBe(2));

    await user.click(screen.getByRole('button', { name: /Meal planning/ }));
    await screen.findByText('What would you like to explore?');
    await user.click(screen.getByRole('button', { name: /Project planning/ }));
    await waitFor(() => expect(aMessageReads).toBeGreaterThanOrEqual(3));
    expect(input).toBeDisabled();

    accepted = true;
    resolveRetry(await jsonResponse({ turn: activeTurn }, 202));
    expect(await screen.findByText('Recover this turn')).toBeInTheDocument();
    await waitFor(() =>
      expect(MockEventSource.instances.some(({ url }) => url.includes('turn-a'))).toBe(true),
    );
    expect(input).toBeDisabled();
    expect(input).toHaveValue('');
  });

  it('keeps a conversation locked until its initial failed snapshot is recovered', async () => {
    let messageReads = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        messageReads += 1;
        if (messageReads === 1)
          return jsonResponse({ error: 'History is temporarily unavailable' }, 503);
        return jsonResponse({ messages: [], turns: [] });
      }
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 0,
            models: [],
            usage_status: 'complete',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'History is temporarily unavailable',
    );
    expect(input).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(input).toBeEnabled());
    expect(messageReads).toBe(2);
  });

  it('reloads persisted content and final usage when a snapshot observes a terminal turn', async () => {
    let messageReads = 0;
    let usageReads = 0;
    const completedTurn = {
      ...activeTurn,
      status: 'completed',
      completed_at: '2025-01-01',
      usage_status: 'complete',
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        messageReads += 1;
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Question'),
            assistantMessage(
              conversationA.id,
              'turn-a',
              messageReads === 1 ? 'Partial' : 'Final answer',
              messageReads === 1 ? 3 : 5,
            ),
          ],
        });
      }
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({ turn: completedTurn });
      if (path.endsWith('/conversations/conversation-a/usage')) {
        usageReads += 1;
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: 'complete',
            totals: { ...totals, total_tokens: usageReads === 1 ? 0 : 18 },
          },
        });
      }
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    expect(await screen.findByText('Final answer')).toBeInTheDocument();
    expect(messageReads).toBe(2);
    expect(usageReads).toBe(2);
    expect(
      screen.getByLabelText('Cumulative conversation usage').textContent,
    ).toContain('18');
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('allows a separate conversation to submit while the first history snapshot is pending', async () => {
    let resolveA!: (response: Response) => void;
    const pendingASnapshot = new Promise<Response>((resolve) => {
      resolveA = resolve;
    });
    let postedA = false;
    let postedB = false;
    let aSnapshotStarted = false;
    let aMessageReads = 0;
    let oldSnapshotResolved = false;
    const queuedA = { ...activeTurn, status: 'queued', started_at: null };
    const queuedB = {
      ...queuedA,
      id: 'turn-b',
      conversation_id: conversationB.id,
    };
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('/conversations'))
          return jsonResponse({ conversations: [conversationA, conversationB] });
        if (path.endsWith('/conversations/conversation-a/messages')) {
          if (init?.method === 'POST') {
            postedA = true;
            return jsonResponse({ turn: queuedA }, 202);
          }
          aMessageReads += 1;
          if (aMessageReads === 2) {
            aSnapshotStarted = true;
            return pendingASnapshot;
          }
          if (aMessageReads > 2)
            return jsonResponse({
              messages: [
                userMessage(conversationA.id, 'turn-a', 'Message for A'),
                assistantMessage(conversationA.id, 'turn-a', 'Current A answer', 4),
              ],
            });
          return jsonResponse({ messages: [] });
        }
        if (path.endsWith('/conversations/conversation-b/messages')) {
          if (init?.method === 'POST') {
            postedB = true;
            return jsonResponse({ turn: queuedB }, 202);
          }
          return jsonResponse({
            messages: postedB
              ? [
                  userMessage(conversationB.id, 'turn-b', 'Message for B'),
                  assistantMessage(conversationB.id, 'turn-b', '', 1),
                ]
              : [],
          });
        }
        if (path.endsWith('/turns/turn-a'))
          return jsonResponse({
            turn: oldSnapshotResolved
              ? queuedA
              : { ...queuedA, status: 'completed', completed_at: '2025-01-01' },
          });
        if (path.endsWith('/turns/turn-b'))
          return jsonResponse({ turn: queuedB });
        if (path.endsWith('/usage'))
          return jsonResponse({
            usage: {
              turn_count: postedA || postedB ? 1 : 0,
              models: ['test-model'],
              usage_status: 'partial',
              totals: { ...totals, total_tokens: 0 },
            },
          });
        return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
      },
    );

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    await user.type(input, 'Message for A');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(aSnapshotStarted).toBe(true));

    await user.click(screen.getByRole('button', { name: /Meal planning/ }));
    await screen.findByText('What would you like to explore?');
    await user.type(input, 'Message for B');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Message for B')).toBeInTheDocument();
    expect(postedB).toBe(true);

    await user.click(screen.getByRole('button', { name: /Project planning/ }));
    expect(await screen.findByText('Current A answer')).toBeInTheDocument();
    oldSnapshotResolved = true;
    resolveA(
      new Response(
        JSON.stringify({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Message for A'),
            assistantMessage(conversationA.id, 'turn-a', 'Stale A answer', 2),
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([path]) =>
          String(path).endsWith('/turns/turn-a'),
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(screen.getByText('Current A answer')).toBeInTheDocument();
    expect(screen.queryByText('Stale A answer')).not.toBeInTheDocument();
  });

  it('loads historical turn details in bulk rather than requesting every turn separately', async () => {
    const historicalTurns = Array.from({ length: 40 }, (_, index) => ({
      ...activeTurn,
      id: `turn-${index}`,
      status: 'completed',
      completed_at: '2025-01-01',
      usage_status: 'complete',
    }));
    const messages = historicalTurns.flatMap((item, index) => [
      userMessage(conversationA.id, item.id, `Question ${index}`),
      assistantMessage(conversationA.id, item.id, `Answer ${index}`, 2),
    ]);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({ messages, turns: historicalTurns });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: historicalTurns.length,
            models: ['test-model'],
            usage_status: 'complete',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    expect(await screen.findByText('Answer 39')).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(([path]) => String(path).includes('/turns/')),
    ).toHaveLength(0);
  });

  it('keeps unsent drafts isolated to each conversation', async () => {
    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    await user.type(input, 'Draft for A');
    await user.click(screen.getByRole('button', { name: /Meal planning/ }));
    expect(input).toHaveValue('');
    await user.type(input, 'Draft for B');
    await user.click(screen.getByRole('button', { name: /Project planning/ }));
    expect(input).toHaveValue('Draft for A');
    await user.click(screen.getByRole('button', { name: /Meal planning/ }));
    expect(input).toHaveValue('Draft for B');
  });

  it('waits for the initial conversation list before allowing creation', async () => {
    let resolveInitialList!: (response: Response) => void;
    const initialList = new Promise<Response>((resolve) => {
      resolveInitialList = resolve;
    });
    const created = { ...conversationB, message_count: 0 };
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations') && init?.method === 'POST')
        return jsonResponse({ conversation: created }, 201);
      if (path.endsWith('/conversations')) return initialList;
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 0,
            models: [],
            usage_status: 'complete',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      if (path.endsWith('/conversations/conversation-b/messages'))
        return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-b/usage'))
        return jsonResponse({
          usage: {
            turn_count: 0,
            models: [],
            usage_status: 'complete',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    expect(
      screen.getByRole('button', { name: /Start a conversation/ }),
    ).toBeDisabled();
    resolveInitialList(
      new Response(JSON.stringify({ conversations: [conversationA] }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    await screen.findByRole('button', { name: /Project planning/ });
    await user.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(
      await screen.findByRole('button', { name: /Project planning/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Meal planning/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Meal planning' }),
    ).toBeInTheDocument();
  });

  it('does not submit when Enter is used to confirm an IME composition', async () => {
    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    await user.type(input, '候補');
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', isComposing: true });
    expect(input).toHaveValue('候補');
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
    ).toHaveLength(0);
  });

  it('reconciles an active stream from the refreshed snapshot when retry is used', async () => {
    let resolveRetrySnapshot!: (response: Response) => void;
    let messageReads = 0;
    const retrySnapshot = new Promise<Response>((resolve) => {
      resolveRetrySnapshot = resolve;
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations') && init?.method === 'POST')
        return jsonResponse({ error: 'Creation failed' }, 503);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        messageReads += 1;
        if (messageReads === 2) return retrySnapshot;
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Continue'),
            assistantMessage(
              conversationA.id,
              'turn-a',
              messageReads === 1 ? 'Hello ' : 'Hello world',
              messageReads === 1 ? 3 : 4,
            ),
          ],
        });
      }
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({ turn: activeTurn });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: 'partial',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await screen.findByText('Hello');
    const first = await waitFor(() => {
      const stream = MockEventSource.instances[0];
      expect(stream).toBeDefined();
      return stream!;
    });
    await user.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Creation failed');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(messageReads).toBe(2));
    expect(first.closed).toBe(true);
    act(() => first.emit('delta', { text: 'stale' }, '4'));
    resolveRetrySnapshot(
      new Response(
        JSON.stringify({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Continue'),
            assistantMessage(conversationA.id, 'turn-a', 'Hello world', 4),
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(await screen.findByText('Hello world')).toBeInTheDocument();
    const resumed = await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(2);
      return MockEventSource.instances[1];
    });
    expect(resumed.url).toContain('after=4');
    act(() => resumed.emit('delta', { text: '!' }, '5'));
    expect(screen.getByText('Hello world!')).toBeInTheDocument();
    expect(screen.queryByText('Hello worldstale')).not.toBeInTheDocument();
  });

  it('reopens a stream after EventSource becomes permanently closed', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Continue'),
            assistantMessage(conversationA.id, 'turn-a', 'Partial', 3),
          ],
        });
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({ turn: activeTurn });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: 'partial',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    await screen.findByText('Partial');
    const first = await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1);
      return MockEventSource.instances[0];
    });
    first.readyState = MockEventSource.CLOSED;
    act(() => first.onerror?.());
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2), {
      timeout: 2_000,
    });
    expect(first.closed).toBe(true);
    expect(MockEventSource.instances[1].url).toContain('after=3');
  });

  it('does not scroll the transcript when the reader has scrolled away from the bottom', async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, 'turn-a', 'Continue'),
            assistantMessage(conversationA.id, 'turn-a', 'Partial', 3),
          ],
        });
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({ turn: activeTurn });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: 'partial',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    await screen.findByText('Partial');
    const stream = await waitFor(() => {
      const active = MockEventSource.instances[0];
      expect(active).toBeDefined();
      return active!;
    });
    const transcript = screen.getByLabelText('Conversation messages');
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, value: 100 },
    });
    fireEvent.scroll(transcript);
    scrollIntoView.mockClear();
    act(() => stream.emit('delta', { text: ' more' }, '4'));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('keeps an acknowledged turn locked until a failed history snapshot is recovered', async () => {
    let accepted = false;
    let failSnapshot = false;
    const queued = { ...activeTurn, status: 'queued', started_at: null };
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.endsWith('/conversations') && init?.method === 'POST')
          return jsonResponse({ conversation: conversationA }, 201);
        if (path.endsWith('/conversations'))
          return jsonResponse({ conversations: accepted ? [conversationA] : [] });
        if (path.endsWith('/conversations/conversation-a/messages') && init?.method === 'POST') {
          accepted = true;
          failSnapshot = true;
          return jsonResponse({ turn: queued }, 202);
        }
        if (path.endsWith('/conversations/conversation-a/messages')) {
          if (failSnapshot) {
            failSnapshot = false;
            return jsonResponse({ error: 'Snapshot unavailable' }, 503);
          }
          return jsonResponse({
            messages: accepted
              ? [
                  userMessage(conversationA.id, 'turn-a', 'Accepted question'),
                  assistantMessage(conversationA.id, 'turn-a', '', 1),
                ]
              : [],
          });
        }
        if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
          return jsonResponse({ turn: queued });
        if (path.endsWith('/conversations/conversation-a/usage'))
          return jsonResponse({
            usage: {
              turn_count: accepted ? 1 : 0,
              models: accepted ? ['test-model'] : [],
              usage_status: 'partial',
              totals: { ...totals, total_tokens: 0 },
            },
          });
        return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
      },
    );

    const user = userEvent.setup();
    render(<ConversationApp />);
    await user.click(
      await screen.findByRole('button', { name: /Start a conversation/ }),
    );
    const input = await screen.findByRole('textbox', {
      name: 'Message the assistant',
    });
    await user.type(input, 'Accepted question');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Snapshot unavailable',
    );
    expect(input).toBeDisabled();
    expect(MockEventSource.instances).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Accepted question')).toBeInTheDocument();
    expect(input).toBeDisabled();
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
  });

  it('treats an unreadable successful submission response as uncertain', async () => {
    const keys: string[] = [];
    let submissions = 0;
    const queued = { ...activeTurn, status: 'queued', started_at: null };
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages') && init?.method === 'POST') {
        keys.push(new Headers(init.headers).get('idempotency-key') ?? '');
        submissions += 1;
        return submissions === 1
          ? Promise.resolve(new Response('not-json', { status: 202 }))
          : jsonResponse({ turn: queued }, 202);
      }
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: submissions
            ? [
                userMessage(conversationA.id, 'turn-a', 'Keep this once'),
                assistantMessage(conversationA.id, 'turn-a', '', 1),
              ]
            : [],
          turns: submissions ? [queued] : [],
        });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: submissions ? 1 : 0,
            models: [],
            usage_status: 'partial',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', { name: 'Message the assistant' });
    await user.type(input, 'Keep this once');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('may have been accepted');
    expect(input).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Keep this once')).toBeInTheDocument();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('unlocks an uncertain draft after a definitive validation rejection', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages') && init?.method === 'POST') {
        posts += 1;
        if (posts === 1) throw new TypeError('connection lost');
        return jsonResponse({ error: 'Message is too long' }, 413);
      }
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({ messages: [], turns: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 0,
            models: [],
            usage_status: 'complete',
            totals: { ...totals, total_tokens: 0 },
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', { name: 'Message the assistant' });
    await user.type(input, 'Please keep this draft');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Message is too long');
    expect(input).toBeEnabled();
    expect(input).toHaveValue('Please keep this draft');
  });

  it('uses the bulk terminal snapshot without refetching the full message history', async () => {
    let messageReads = 0;
    let usageReads = 0;
    const completed = {
      ...activeTurn,
      status: 'completed',
      completed_at: '2025-01-01',
      usage_status: 'complete',
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        messageReads += 1;
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, completed.id, 'Question'),
            assistantMessage(conversationA.id, completed.id, 'Final answer', 4),
          ],
          turns: [completed],
        });
      }
      if (path.endsWith('/conversations/conversation-a/usage')) {
        usageReads += 1;
        return jsonResponse({
          usage: {
            turn_count: 1,
            models: ['test-model'],
            usage_status: 'complete',
            totals,
          },
        });
      }
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    expect(await screen.findByText('Final answer')).toBeInTheDocument();
    expect(messageReads).toBe(1);
    expect(usageReads).toBe(2);
  });

  it('shows a typing indicator only for the currently active assistant turn', async () => {
    const previous = {
      ...activeTurn,
      id: 'turn-previous',
      status: 'failed',
      error: 'Interrupted',
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/conversations'))
        return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, previous.id, 'First'),
            assistantMessage(conversationA.id, previous.id, '', 1),
            userMessage(conversationA.id, activeTurn.id, 'Second'),
            assistantMessage(conversationA.id, activeTurn.id, '', 1),
          ],
          turns: [previous, activeTurn],
        });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({
          usage: {
            turn_count: 2,
            models: ['test-model'],
            usage_status: 'partial',
            totals,
          },
        });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    render(<ConversationApp />);
    await screen.findByText('Second');
    expect(screen.getAllByLabelText('Assistant is responding')).toHaveLength(1);
  });

  it('archives completed missions, lists them separately, and restores them', async () => {
    const mission = {
      id: 'completed-mission', title: 'Completed mission', objective: 'Preserve this objective',
      requirements: ['Keep its details'], acceptance_criteria: ['Execution history stays intact'],
      constraints: [], status: 'ready', archived: false, conversation_id: conversationA.id,
      created_at: '2025-01-01', updated_at: '2025-01-02',
      engineering_execution: { status: 'completed', pull_request_number: 7, usage: { ...totals, usage_status: 'complete' },
        progress: [], verification: [], attempt_history: [], attempt: 1 },
      engineering_executions: [
        { execution_id: 'history-1', status: 'failed', usage: { total_tokens: 1 }, verification: [] },
        { execution_id: 'history-2', status: 'completed', usage: { total_tokens: 2 }, verification: [] },
      ],
      engineering_usage: { ...totals, usage_status: 'complete' },
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.startsWith('/api/missions/')) {
        if (path.endsWith('/archive')) mission.archived = true;
        if (path.endsWith('/restore')) mission.archived = false;
        return jsonResponse({ mission });
      }
      if (path === '/api/missions?archived=true')
        return jsonResponse({ missions: mission.archived ? [mission] : [] });
      if (path === '/api/missions')
        return jsonResponse({ missions: mission.archived ? [] : [mission] });
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path} ${init?.method ?? 'GET'}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await user.click(await screen.findByRole('button', { name: /Missions/ }));
    expect(await screen.findByRole('heading', { name: 'Completed mission' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Archive mission' }));
    expect(await screen.findByText('No active missions yet. Describe an objective in a conversation and the Product Owner can capture it here.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Archived missions' }));
    expect(await screen.findByRole('heading', { name: 'Completed mission' })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Mission detail' })).toHaveTextContent('Preserve this objective');
    expect(screen.getByRole('article', { name: 'Mission detail' })).toHaveTextContent('Execution history (2)');
    await user.click(screen.getByRole('button', { name: 'Restore mission' }));
    expect(await screen.findByText('No archived missions.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Active missions' }));
    expect(await screen.findByRole('heading', { name: 'Completed mission' })).toBeInTheDocument();
  });

  it('shows a mission overview and details while preserving the conversation workspace', async () => {
    const mission = {
      id: 'mission-1',
      title: 'Saved search',
      objective: 'Help people find relevant records quickly.',
      requirements: ['Search by title'],
      acceptance_criteria: ['Matching records appear for a title query'],
      constraints: ['No new dependencies'],
      status: 'ready',
      archived: false,
      conversation_id: 'conversation-a',
      created_at: '2025-01-01',
      updated_at: '2025-01-02',
      qa_assessments: [
        { assessment_id: 'qa-source-assessment', target_commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', status: 'completed',
          readiness: 'not_ready', summary: 'Initial independent findings', findings: [{ id: 'finding-stable-123', severity: 'high',
            title: 'Missing integration evidence', evidence: 'The integration path was not verified.' }], criterion_evidence: [],
          prior_finding_dispositions: [], progress: [], verification: [], usage: { ...totals, usage_status: 'complete' }, model: 'qa-model', error: null },
        { assessment_id: 'qa-interrupted-assessment', target_commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', status: 'failed',
          readiness: null, summary: null, findings: [], criterion_evidence: [], prior_finding_dispositions: [], progress: [], verification: [],
          usage: { ...totals, usage_status: 'partial' }, model: 'qa-model', error: 'Interrupted before readiness' },
        { assessment_id: 'qa-followup-assessment', target_commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', status: 'completed',
          readiness: 'ready_with_findings', summary: 'Reassessed independently', findings: [], criterion_evidence: [],
          prior_finding_dispositions: [{ finding_id: 'finding-stable-123', disposition: 'resolved', evidence: 'The missing test was added and verified.',
            source_assessment_id: 'qa-source-assessment', source_commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            source_finding_title: 'Missing integration evidence', source_finding_severity: 'high' }],
          progress: [], verification: [], usage: { ...totals, usage_status: 'complete' }, model: 'qa-model', error: null },
      ],
      engineering_execution: {
        execution_id: 'execution-1', mission_id: 'mission-1', status: 'completed', progress: [{ at: '2025-01-02', message: 'Implementation complete' }],
        usage: { ...totals, requests: 2, usage_status: 'complete' }, model: 'engineering-model-1',
        verification: [
          { command: 'npm test', exit_code: 0, summary: '\u001b[32m\u001b(B32 tests passed\u001b)0\u001b[0m\u009d8;;https://example.test\u009c\u001b[0m\n  32 passed', commit_sha: '0123456789abcdef' },
          { command: 'npm run build', exit_code: 1, summary: 'Build failed' },
        ],
        repository_url: 'https://github.com/example/repo', branch: 'factory/mission/mission-1',
        worktree_path: '/tmp/worktree', commit_sha: '0123456789abcdef', pull_request_number: 42,
        pull_request_url: 'https://github.com/example/repo/pull/42', pull_request_title: 'Implement search',
        error: null, attempt: 1, created_at: '2025-01-02', updated_at: '2025-01-02',
        started_at: '2025-01-02', completed_at: '2025-01-02',
      },
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/missions')) return jsonResponse({ missions: [mission] });
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await user.click(await screen.findByRole('button', { name: /Missions/ }));
    expect(await screen.findByRole('heading', { name: 'Missions' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Mission overview' })).toHaveTextContent('Saved search');
    expect(screen.getByRole('article', { name: 'Mission detail' })).toHaveTextContent('Help people find relevant records quickly.');
    expect(screen.getByRole('article', { name: 'Mission detail' })).toHaveTextContent('Search by title');
    expect(screen.getByRole('article', { name: 'Mission detail' })).toHaveTextContent('Matching records appear for a title query');
    expect(screen.getByRole('article', { name: 'Mission detail' })).toHaveTextContent('Ready for engineering');
    expect(screen.getByRole('region', { name: 'Engineering execution' })).toHaveTextContent('PR open');
    expect(screen.getByRole('region', { name: 'Engineering execution' })).toHaveTextContent('18 tokens');
    expect(screen.getByRole('region', { name: 'Engineering execution' })).toHaveTextContent('engineering-model-1');
    expect(screen.getByRole('region', { name: 'Engineering execution' })).toHaveTextContent('Candidate 0123456789ab');
    const assurance = screen.getByRole('region', { name: 'Independent QA history' });
    expect(assurance).toHaveTextContent('finding-stable-123');
    expect(assurance).toHaveTextContent('Missing integration evidence');
    expect(assurance).toHaveTextContent('qa-source-assessment');
    const disposition = within(assurance).getByText(/Prior finding/);
    expect(disposition).toHaveTextContent(/finding-stable-123.*high: Missing integration evidence from qa-source-assessment · aaaaaaaaaaaa.*resolved/);
    expect(disposition).not.toHaveTextContent('qa-interrupted-assessment');
    expect(screen.getByRole('region', { name: 'Engineering execution' })).toHaveTextContent('Implementation complete');
    const execution = screen.getByRole('region', { name: 'Engineering execution' });
    expect(execution).toHaveTextContent('2 checks · 1 passed · 1 failed');
    expect(execution).toHaveTextContent('npm test');
    expect(execution).toHaveTextContent('FAIL (1)');
    expect(execution).not.toHaveTextContent('32 tests passed');
    const outputToggles = screen.getAllByRole('button', { name: /Show output/ });
    expect(outputToggles).toHaveLength(2);
    await user.click(outputToggles[0]);
    const testOutput = screen.getByText((_, element) => element?.tagName === 'PRE' && element.textContent?.includes('32 tests passed') === true);
    expect(testOutput.textContent).toBe('32 tests passed\n  32 passed');
    expect(testOutput.tagName).toBe('PRE');
    expect(testOutput).toHaveClass('verification-output');
    await user.click(screen.getByRole('button', { name: /Show output/ }));
    expect(screen.getByText('Build failed')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Hide output/ })).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Hide output for npm run build' }));
    expect(screen.getByRole('button', { name: 'Show output for npm run build' })).toHaveAttribute('aria-expanded', 'false');
    mission.engineering_execution.verification.push({ command: 'npm run lint', exit_code: 0, summary: 'Lint passed' });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('3 checks · 2 passed · 1 failed')).toBeInTheDocument();
    const refreshedOutputs = screen.getAllByText((_, element) => element?.tagName === 'PRE');
    expect(refreshedOutputs.map(({ textContent }) => textContent)).toEqual(['32 tests passed\n  32 passed']);
    expect(screen.getByRole('button', { name: 'Show output for npm run build' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: 'Show output for npm run lint' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('link', { name: /Pull request #42/ })).toHaveAttribute('href', 'https://github.com/example/repo/pull/42');
    await user.click(screen.getByRole('button', { name: 'Conversations' }));
    expect(await screen.findByLabelText('Conversation messages')).toBeInTheDocument();
  });

  it('ignores stale mission responses when refresh requests overlap', async () => {
    const pending: ((response: Response) => void)[] = [];
    const makeMission = (id: string, title: string) => ({
      id, title, objective: `Objective for ${title}`, requirements: [],
      acceptance_criteria: [], constraints: [], status: 'draft',
      conversation_id: conversationA.id, created_at: '2025-01-01', updated_at: '2025-01-01',
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/missions'))
        return new Promise<Response>((resolve) => pending.push(resolve));
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await waitFor(() => expect(pending).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: /Missions/ }));
    await waitFor(() => expect(pending).toHaveLength(2));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(pending).toHaveLength(3));

    await act(async () => pending[2](await jsonResponse({ missions: [makeMission('new', 'Newest result')] })));
    expect(await screen.findByRole('heading', { name: 'Newest result' })).toBeInTheDocument();
    await act(async () => {
      pending[0](await jsonResponse({ missions: [makeMission('old-mount', 'Stale mount result')] }));
      pending[1](await jsonResponse({ missions: [makeMission('old-switch', 'Stale switch result')] }));
    });
    expect(screen.getByRole('heading', { name: 'Newest result' })).toBeInTheDocument();
    expect(screen.queryByText('Stale mount result')).not.toBeInTheDocument();
    expect(screen.queryByText('Stale switch result')).not.toBeInTheDocument();
  });

  it('retries mission loading by refreshing missions and clears the error on success', async () => {
    let missionReads = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/missions')) {
        missionReads += 1;
        if (missionReads === 2) return jsonResponse({ error: 'Mission list unavailable' }, 503);
        return jsonResponse({ missions: missionReads > 2 ? [{
          id: 'recovered', title: 'Recovered mission', objective: 'Loaded after retry',
          requirements: [], acceptance_criteria: [], constraints: [], status: 'draft',
          conversation_id: conversationA.id, created_at: '2025-01-01', updated_at: '2025-01-01',
        }] : [] });
      }
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    await waitFor(() => expect(missionReads).toBe(1));
    await user.click(screen.getByRole('button', { name: /Missions/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Mission list unavailable');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Recovered mission' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(missionReads).toBe(3);
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/conversations'))).toHaveLength(1);
  });

  it('keeps conversation recovery errors available across mission retries', async () => {
    let missionReads = 0;
    let messageReads = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/missions')) {
        missionReads += 1;
        return missionReads === 2
          ? jsonResponse({ error: 'Mission refresh failed' }, 503)
          : jsonResponse({ missions: [] });
      }
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) {
        messageReads += 1;
        return messageReads === 1
          ? jsonResponse({ error: 'Conversation recovery failed' }, 503)
          : jsonResponse({ messages: [], turns: [] });
      }
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });

    const user = userEvent.setup();
    render(<ConversationApp />);
    const input = await screen.findByRole('textbox', { name: 'Message the assistant' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Conversation recovery failed');
    expect(input).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /Missions/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Mission refresh failed');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(missionReads).toBe(3));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Conversations' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Conversation recovery failed');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    const recoveredInput = screen.getByRole('textbox', { name: 'Message the assistant' });
    await waitFor(() => expect(recoveredInput).toBeEnabled());
    expect(messageReads).toBe(2);
  });

  it('scrolls to new response text after returning from Missions when following the response', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/missions')) return jsonResponse({ missions: [] });
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages'))
        return jsonResponse({
          messages: [
            userMessage(conversationA.id, activeTurn.id, 'Continue'),
            assistantMessage(conversationA.id, activeTurn.id, 'Partial', 3),
          ],
        });
      if (path.endsWith('/conversations/conversation-a/turns/turn-a'))
        return jsonResponse({ turn: activeTurn });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 1, models: ['test-model'], usage_status: 'partial', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    const user = userEvent.setup();
    render(<ConversationApp />);
    await screen.findByText('Partial');
    const stream = await waitFor(() => {
      const active = MockEventSource.instances[0];
      expect(active).toBeDefined();
      return active!;
    });
    await user.click(screen.getByRole('button', { name: /Missions/ }));
    await screen.findByRole('heading', { name: 'Missions' });
    scrollIntoView.mockClear();
    act(() => stream.emit('delta', { text: ' response' }, '4'));
    expect(scrollIntoView).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Conversations' }));
    expect(await screen.findByText('Partial response')).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('restores the conversation transcript scroll position after switching workspaces', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/missions')) return jsonResponse({ missions: [] });
      if (path.endsWith('/conversations')) return jsonResponse({ conversations: [conversationA] });
      if (path.endsWith('/conversations/conversation-a/messages')) return jsonResponse({ messages: [] });
      if (path.endsWith('/conversations/conversation-a/usage'))
        return jsonResponse({ usage: { turn_count: 0, models: [], usage_status: 'complete', totals } });
      return jsonResponse({ error: `Unexpected request: ${path}` }, 500);
    });
    const user = userEvent.setup();
    render(<ConversationApp />);
    const transcript = await screen.findByLabelText('Conversation messages');
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 137 },
    });
    fireEvent.scroll(transcript);
    await user.click(screen.getByRole('button', { name: /Missions/ }));
    await screen.findByRole('heading', { name: 'Missions' });
    await user.click(screen.getByRole('button', { name: 'Conversations' }));
    const restored = await screen.findByLabelText('Conversation messages');
    expect(restored.scrollTop).toBe(137);
  });

  it('shows API failures and retries the conversation list', async () => {
    let failed = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/conversations')) {
        if (!failed) {
          failed = true;
          return jsonResponse({ error: 'API unavailable' }, 503);
        }
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse(
        { error: `Unexpected request: ${String(input)}` },
        500,
      );
    });
    const user = userEvent.setup();
    render(<ConversationApp />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'API unavailable',
    );
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('heading', { name: /A fresh space/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
