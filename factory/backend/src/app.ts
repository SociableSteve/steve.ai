import Fastify from 'fastify';
import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { ConversationService, HttpError } from './service.ts';
import type { StoredEvent } from './database.ts';

const shutdownGracePeriodMs = 1_000;

export function createApp(service: ConversationService) {
  const app = Fastify({ logger: false });
  const activeHttpResponses = new Map<ServerResponse, Socket>();
  let shutdownTimer: NodeJS.Timeout | undefined;
  let finishHttpShutdown: (() => void) | undefined;

  app.addHook('onRequest', (_request, reply, done) => {
    const response = reply.raw;
    const socket = response.socket;
    if (socket) {
      activeHttpResponses.set(response, socket);
      const remove = () => {
        response.off('finish', remove);
        response.off('close', remove);
        activeHttpResponses.delete(response);
        if (activeHttpResponses.size === 0 && finishHttpShutdown) {
          if (shutdownTimer) clearTimeout(shutdownTimer);
          shutdownTimer = undefined;
          const finish = finishHttpShutdown;
          finishHttpShutdown = undefined;
          finish();
        }
      };
      response.once('finish', remove);
      response.once('close', remove);
    }
    done();
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      reply.code(error.statusCode).send({ error: error.message });
      return;
    }
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' &&
      error.statusCode >= 400 && error.statusCode < 500) {
      reply.code(error.statusCode).send({ error: error.message });
      return;
    }
    app.log.error(error);
    reply.code(500).send({ error: 'Internal server error' });
  });

  app.post('/conversations', async (_request, reply) => {
    reply.code(201).send({ conversation: service.createConversation() });
  });

  app.get('/conversations', async () => ({ conversations: service.listConversations() }));

  app.get<{ Querystring: { archived?: string } }>('/missions', async (request) => ({
    missions: service.listMissions(request.query.archived === 'true'),
  }));

  app.get<{ Params: { missionId: string } }>('/missions/:missionId', async (request) => ({
    mission: service.getMission(request.params.missionId),
  }));

  app.post<{ Params: { missionId: string } }>('/missions/:missionId/archive', async (request) => ({
    mission: service.archiveMission(request.params.missionId),
  }));

  app.post<{ Params: { missionId: string } }>('/missions/:missionId/restore', async (request) => ({
    mission: service.restoreMission(request.params.missionId),
  }));

  app.post<{ Params: { missionId: string } }>('/missions/:missionId/remediate', async (request, reply) =>
    reply.code(202).send({ execution: service.remediateMission(request.params.missionId) }));

  app.post<{ Params: { missionId: string }; Body: { commit_sha: string } }>('/missions/:missionId/qa', { schema: { body: {
    type: 'object', required: ['commit_sha'], additionalProperties: false,
    properties: { commit_sha: { type: 'string', pattern: '^[a-fA-F0-9]{40,64}$' } },
  } } }, async (request, reply) => reply.code(202).send({ assessment: service.commissionQA(request.params.missionId, request.body.commit_sha) }));

  app.post<{ Params: { missionId: string }; Body: { commit_sha: string } }>('/missions/:missionId/qa/reassess', { schema: { body: {
    type: 'object', required: ['commit_sha'], additionalProperties: false,
    properties: { commit_sha: { type: 'string', pattern: '^[a-fA-F0-9]{40,64}$' } },
  } } }, async (request, reply) => reply.code(202).send({ assessment: service.reassessQA(request.params.missionId, request.body.commit_sha) }));

  app.get<{ Params: { conversationId: string } }>('/conversations/:conversationId', async (request) => ({
    conversation: service.getConversation(request.params.conversationId),
  }));

  app.get<{ Params: { conversationId: string } }>('/conversations/:conversationId/messages', async (request) => ({
    messages: service.getMessages(request.params.conversationId),
    turns: service.getTurns(request.params.conversationId),
  }));

  app.post<{ Params: { conversationId: string }; Body: { content: string } }>(
    '/conversations/:conversationId/messages',
    {
      schema: {
        body: {
          type: 'object',
          required: ['content'],
          additionalProperties: false,
          properties: { content: { type: 'string', minLength: 1, maxLength: 100_000 } },
        },
      },
    },
    async (request, reply) => {
      const content = request.body.content.trim();
      if (!content) return reply.code(400).send({ error: 'Message content must not be empty' });
      const keyHeader = request.headers['idempotency-key'];
      if (Array.isArray(keyHeader) || (keyHeader && keyHeader.length > 128))
        return reply.code(400).send({ error: 'Idempotency key must be a single value of at most 128 characters' });
      const turn = service.submitMessage(request.params.conversationId, content, keyHeader);
      return reply.code(202).send({ turn });
    },
  );

  app.get<{ Params: { conversationId: string; turnId: string } }>(
    '/conversations/:conversationId/turns/:turnId',
    async (request) => ({ turn: service.getTurn(request.params.conversationId, request.params.turnId) }),
  );

  app.get<{ Params: { conversationId: string } }>('/conversations/:conversationId/usage', async (request) => ({
    usage: service.getUsage(request.params.conversationId),
  }));

  app.get<{ Params: { conversationId: string; turnId: string }; Querystring: { after?: string } }>(
    '/conversations/:conversationId/turns/:turnId/events',
    async (request, reply) => {
      const { conversationId, turnId } = request.params;
      const headerAfter = request.headers['last-event-id'];
      const queryAfter = request.query.after;
      const cursorValue = (Array.isArray(headerAfter) ? headerAfter[0] : headerAfter) ?? queryAfter ?? '0';
      const cursor = Number(cursorValue);
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        return reply.code(400).send({ error: 'Event cursor must be a non-negative integer' });
      }
      service.getTurn(conversationId, turnId);

      const response = reply.raw;
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'close',
        'X-Accel-Buffering': 'no',
      });
      reply.hijack();
      response.write(': connected\n\n');
      let connected = true;
      response.on('close', () => { connected = false; });
      let lastSequence = cursor;
      try {
        while (connected && !response.destroyed) {
          const events = service.getEvents(conversationId, turnId, lastSequence);
          let terminal = false;
          for (const event of events) {
            const writable = await writeEvent(response, event);
            if (!writable) {
              connected = false;
              break;
            }
            lastSequence = event.id;
            if (['completed', 'failed', 'interrupted'].includes(event.event)) terminal = true;
          }
          if (events.length === 0) {
            const status = service.getTurn(conversationId, turnId).status;
            if (['completed', 'failed', 'interrupted'].includes(status)) terminal = true;
          }
          if (terminal || !connected || response.destroyed) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } catch (error) {
        if (connected) app.log.error(error);
      } finally {
        if (!response.destroyed && !response.writableEnded) response.end();
      }
      return reply;
    },
  );

  app.addHook('preClose', async () => {
    service.interruptActiveTurns();
    if (activeHttpResponses.size === 0) return;
    // Incomplete request bodies and stalled SSE readers can both prevent Fastify
    // from draining the server. Bound the wait, then close sockets for any request
    // that did not finish; Fastify runs onClose only after this hook completes.
    await new Promise<void>((resolve) => {
      finishHttpShutdown = resolve;
      shutdownTimer = setTimeout(() => {
        shutdownTimer = undefined;
        const finish = finishHttpShutdown;
        finishHttpShutdown = undefined;
        for (const socket of new Set(activeHttpResponses.values())) socket.destroy();
        finish?.();
      }, shutdownGracePeriodMs);
    });
  });
  app.addHook('onClose', async () => {
    if (shutdownTimer) clearTimeout(shutdownTimer);
    await service.close();
  });
  return app;
}

export function writeEvent(response: import('node:http').ServerResponse, event: StoredEvent): Promise<boolean> {
  const frame = `id: ${event.id}\nevent: ${event.event}\ndata: ${event.data}\n\n`;
  if (response.write(frame)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const cleanup = () => {
      response.off('drain', onDrain);
      response.off('close', onClose);
    };
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    response.once('drain', onDrain);
    response.once('close', onClose);
    if (response.destroyed || response.writableEnded) onClose();
  });
}
