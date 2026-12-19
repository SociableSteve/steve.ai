import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConversationApp } from '../src/main';

type Listener = (event: MessageEvent<string>) => void;
class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly listeners = new Map<string, Listener[]>();
  closed = false;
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
  created_at: '2025-01-01',
  updated_at: '2025-01-01',
  message_count: 0,
};
const conversationB = {
  id: 'conversation-b',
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
      screen.getByRole('button', { name: /New conversation 2/ }),
    );
    expect(stream.closed).toBe(true);
    expect(
      await screen.findByText('What would you like to explore?'),
    ).toBeInTheDocument();

    executionDone = true;
    await user.click(
      screen.getByRole('button', { name: /New conversation 1/ }),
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
