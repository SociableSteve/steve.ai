import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createAgents } from './agents.js';
import { createFactory } from './factory.js';
import { github } from './github.js';
import { missionOutcome } from './mission-outcome.js';
import { historyRange } from './mission-store.js';
import { defaultModel, isModelId, modelPrices } from './models.js';

const page = readFileSync(new URL('./index.html', import.meta.url));
const conversationScript = readFileSync(new URL('./conversation-ui.js', import.meta.url));

async function* exportJson(metadata, sections) {
  yield JSON.stringify(metadata).slice(0, -1);
  for (const [name, records] of sections) {
    yield `,"${name}":[`;
    let delimiter = '';
    for (const record of records) {
      yield delimiter + JSON.stringify(record);
      delimiter = ',';
    }
    yield ']';
  }
  yield '}';
}

function historyOffset(url, field = 'after') {
  const offset = url.searchParams.get(field);
  if (offset === null) return null;
  if (!/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
    throw new Error('Invalid history offset');
  }
  return Number(offset);
}

function historyPage(factory, id, query) {
  if (factory.historyPage) return factory.historyPage(id, query);
  const mission = factory.history ? factory.history(id, 0) :
    factory.detail ? factory.detail(id) : factory.list().find(item => item.id === id);
  if (!mission) return;
  const events = mission.events ?? [];
  const total = events.length;
  const { start, end } = historyRange(total, query);
  return { ...mission, after: start, total, events: events.slice(start, end) };
}

async function readJson(request) {
  const reject = (status, message) => Object.assign(new Error(message), { status });
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw reject(415, 'Expected a JSON request');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 128_000) throw reject(413, 'Request too large');
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw reject(400, 'Expected a JSON object');
  return payload;
}

export function web(factory, { conversationLogToken, exportDrainMs = 5000, exportIdleMs = 30_000 } = {}) {
  const exports = new Map();
  const exportAuthorization = conversationLogToken &&
    Buffer.from(Buffer.from('operator:' + conversationLogToken).toString('base64'));
  let shutdownTask;
  async function sendExport(request, response, kind, id, metadata, sections) {
    const name = id.replace(/[^a-z0-9-]/gi, '_').slice(0, 100);
    response.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="steve-${kind}-${name}.json"`
    });
    const controller = new AbortController();
    const stopIdleDownload = () => controller.abort();
    response.setTimeout(exportIdleMs, stopIdleDownload);
    const transfer = pipeline(Readable.from(exportJson(metadata, sections), { objectMode: false }), response,
      { signal: controller.signal });
    exports.set(transfer, controller);
    try { await transfer; }
    catch (error) {
      if (!controller.signal.aborted && !request.aborted && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.error(`Evidence export ${kind}/${id} failed: ${error.message}`);
      }
    } finally {
      response.off('timeout', stopIdleDownload);
      exports.delete(transfer);
    }
  }
  async function respond(request, response) {
    const address = response.socket.localPort;
    if (![`127.0.0.1:${address}`, `localhost:${address}`].includes(request.headers.host)) {
      response.writeHead(403).end();
      return;
    }
    const json = (status, value) => response.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store'
    }).end(JSON.stringify(value));
    if (shutdownTask) return json(503, { error: 'The factory is stopping' });
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'"
      }).end(page);
      return;
    }
    if (request.method === 'GET' && request.url === '/conversation-ui.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }).end(conversationScript);
      return;
    }
    let url;
    try { url = new URL(request.url, `http://${request.headers.host}`); }
    catch { return json(400, { error: 'Invalid request URL' }); }
    if (request.method === 'POST' && request.headers.origin &&
        request.headers.origin !== `http://${request.headers.host}`) {
      return json(415, { error: 'Expected a same-origin request' });
    }
    if (url.pathname === '/api/conversations') {
      if (request.method === 'GET') return json(200, (factory.conversation?.list(url.searchParams.get('archived') === 'true') ?? []).map(thread =>
        ({ ...thread, logAvailable: Boolean(exportAuthorization) })));
      if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
      try {
        const { id } = await readJson(request);
        if (!factory.conversation) return json(503, { error: 'Conversations are unavailable' });
        return json(201, factory.conversation.create(id));
      } catch (error) { return json(error.status ?? 400, { error: error.message }); }
    }
    const conversationMatch = /^\/api\/conversations\/([^/]+)(?:\/(messages|retry|title|cancel|log|archive|unarchive))?$/.exec(url.pathname);
    if (conversationMatch) {
      const action = conversationMatch[2];
      const posting = action && action !== 'log';
      if (request.method !== (posting ? 'POST' : 'GET')) return json(405, { error: 'Method not allowed' });
      let id;
      try { id = decodeURIComponent(conversationMatch[1]); }
      catch { return json(400, { error: 'Invalid conversation ID' }); }
      try {
        if (action === 'log') {
          if (!exportAuthorization) return json(403, { error: 'Conversation exports are disabled until an operator token is configured' });
          const credential = /^Basic[ \t]+(\S+)$/i.exec(request.headers.authorization?.trim() ?? '')?.[1];
          const supplied = Buffer.from(credential ?? '');
          if (supplied.length !== exportAuthorization.length || !timingSafeEqual(supplied, exportAuthorization)) {
            response.setHeader('WWW-Authenticate', 'Basic realm="Steve.ai conversation exports", charset="UTF-8"');
            return json(401, { error: 'Operator authentication is required to download conversation logs' });
          }
          const log = factory.conversation?.log(id);
          if (!log) return json(404, { error: 'Conversation not found' });
          const { messages, ...metadata } = log.thread;
          return await sendExport(request, response, 'conversation', id, metadata, [['messages', messages], ['events', log.events]]);
        }
        if (posting) {
          const { text, title, requestId, productQuestions } = await readJson(request);
          if (action === 'title') return json(200, factory.conversation.rename(id, title));
          if (action === 'archive' || action === 'unarchive') return json(200, factory.conversation.archive(id, action === 'archive'));
          if (action === 'cancel') return json(202, { id: factory.conversation.cancel(id) });
          const idResult = action === 'retry'
            ? factory.conversation.retry(id) : factory.conversation.submit(id, text, requestId, productQuestions);
          return json(202, { id: idResult });
        }
        const offset = historyOffset(url);
        const conversation = factory.conversation?.get(id, offset ?? 0);
        return conversation ? json(200, { ...conversation, logAvailable: Boolean(exportAuthorization),
          ...(offset !== null && { after: offset }) }) :
          json(404, { error: 'Conversation not found' });
      } catch (error) {
        if (response.headersSent || response.destroyed) return response.destroy();
        if (action === 'log' && error.status === undefined) throw error;
        return json(error.status ?? 400, { error: error.message });
      }
    }
    const detailMatch = /^\/api\/missions\/([^/]+)\/details$/.exec(url.pathname);
    if (detailMatch) {
      if (request.method !== 'GET') return json(405, { error: 'Method not allowed' });
      let id, after, before, limit;
      try {
        id = decodeURIComponent(detailMatch[1]);
        after = historyOffset(url);
        before = historyOffset(url, 'before');
        limit = historyOffset(url, 'limit');
        if ((limit !== null && (limit < 1 || limit > 500)) ||
            (before !== null && (limit === null || after !== null))) throw new Error('Invalid mission history page');
      } catch (error) { return json(400, { error: error.message }); }
      try {
        if (limit !== null) {
          const page = historyPage(factory, id, { after, before, limit });
          if (!page) return json(404, { error: 'Mission not found' });
          const originalRequest = page.messages?.find(message => message?.role === 'Human')?.text;
          return json(200, { id: page.id, events: page.events, originalRequest, after: page.after, total: page.total });
        }
        const offset = after ?? 0;
        const mission = factory.history ? factory.history(id, offset) :
          factory.detail ? factory.detail(id) : factory.list().find(item => item.id === id);
        if (!mission) return json(404, { error: 'Mission not found' });
        const originalRequest = mission.messages?.find(message => message?.role === 'Human')?.text;
        const events = factory.history ? mission.events : (mission.events ?? []).slice(offset);
        return json(200, { id: mission.id, events, originalRequest, ...(after !== null && { after: offset }) });
      } catch (error) {
        console.error('Could not read mission history:', error.message);
        return json(503, { error: 'Mission history is temporarily unavailable' });
      }
    }
    const logMatch = /^\/api\/missions\/([^/]+)\/log$/.exec(url.pathname);
    if (logMatch) {
      if (request.method !== 'GET') return json(405, { error: 'Method not allowed' });
      let id;
      try { id = decodeURIComponent(logMatch[1]); }
      catch { return json(400, { error: 'Invalid mission ID' }); }
      if (factory.exportMission) {
        const log = factory.exportMission(id);
        if (!log) return json(404, { error: 'Mission not found' });
        return sendExport(request, response, 'mission', id, log.metadata, [['events', log.events]]);
      }
      const mission = factory.detail ? factory.detail(id) : factory.list().find(item => item.id === id);
      if (!mission) return json(404, { error: 'Mission not found' });
      const { events, ...metadata } = mission;
      return Array.isArray(events)
        ? sendExport(request, response, 'mission', id, metadata, [['events', events]])
        : sendExport(request, response, 'mission', id, mission, []);
    }
    const archiveMatch = /^\/api\/missions\/([^/]+)\/archive$/.exec(url.pathname);
    if (archiveMatch) {
      if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
      try { return json(200, { id: factory.archive(decodeURIComponent(archiveMatch[1])) }); }
      catch (error) { return json(400, { error: error.message }); }
    }
    const cancelMatch = /^\/api\/missions\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancelMatch) {
      if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
      try { return json(202, { id: factory.cancel(decodeURIComponent(cancelMatch[1])) }); }
      catch (error) { return json(400, { error: error.message }); }
    }
    if (url.pathname !== '/api/missions') return json(404, { error: 'Not found' });
    if (request.method === 'GET') {
      const archived = url.searchParams.get('archived') === 'true';
      const missions = factory.listSummaries ? factory.listSummaries(archived) :
        (factory.listVisible ? factory.listVisible(archived) : factory.list().filter(mission => (mission.archived === true) === archived));
      // Legacy factory implementations still receive the same strict allow-list projection.
      return json(200, missions.map(mission => ({
        id: mission.id, createdAt: mission.createdAt, updatedAt: mission.updatedAt, status: mission.status,
        archived: mission.archived, brief: mission.brief, answer: mission.answer, outcome: missionOutcome(mission),
        blocker: mission.blocker, currentActivity: mission.currentActivity, progress: mission.progress,
        resumeCount: mission.resumeCount, target: mission.target,
        requestPreview: mission.requestPreview, eventCount: mission.eventCount, conversationId: mission.conversationId,
        activeAgent: mission.activeAgent, productQuestionId: mission.productQuestionId,
        modelTotals: mission.modelTotals && {
          requests: mission.modelTotals.requests, input: mission.modelTotals.input, cached: mission.modelTotals.cached,
          output: mission.modelTotals.output, tokens: mission.modelTotals.tokens, usd: mission.modelTotals.usd
        },
        agentTotals: mission.agentTotals && Object.fromEntries(Object.entries(mission.agentTotals).map(([role, item]) =>
          [role, {
            requests: item.requests, executions: item.executionIds?.length,
            input: item.input, cached: item.cached, output: item.output, tokens: item.tokens, usd: item.usd
          }])),
        pr: mission.pr && { number: mission.pr.number, url: mission.pr.url },
        verification: mission.verification && {
          passed: mission.verification.passed, findings: mission.verification.findings, gaps: mission.verification.gaps
        },
        deploymentState: mission.deploymentState, targetCheckBlocked: mission.targetCheckBlocked, merged: mission.merged,
        providerRetryAt: mission.providerRetryAt,
        checkProgress: mission.checkProgress && {
          pendingCount: mission.checkProgress.pendingCount, pending: mission.checkProgress.pending.slice(0, 3)
        }
      })));
    }
    if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
    try {
      const { text, id, resume, productQuestionId, acknowledgePublicationComments } = await readJson(request);
      json(202, { id: resume === true ? factory.resume(id, { acknowledgePublicationComments }) : factory.submit(text, id, { productQuestionId }) });
    } catch (error) {
      json(error.status ?? 400, { error: error.message });
    }
  }

  const server = createServer((request, response) => {
    respond(request, response).catch(error => {
      console.error(`Factory HTTP response failed: ${error.message}`);
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ error: 'The factory could not read the requested data. Please try again.' }));
    });
  });
  server.shutdown = () => {
    if (shutdownTask) return shutdownTask;
    server.close();
    const deadline = setTimeout(() => {
      for (const controller of exports.values()) controller.abort();
    }, exportDrainMs);
    deadline.unref();
    const drain = Promise.allSettled(exports.keys()).finally(() => clearTimeout(deadline));
    shutdownTask = factory.shutdown({ drain });
    return shutdownTask;
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const conversationLogToken = env.FACTORY_CONVERSATION_LOG_TOKEN;
  delete env.FACTORY_CONVERSATION_LOG_TOKEN;
  const repository = env.FACTORY_REPOSITORY;
  const base = env.FACTORY_BASE || 'main';
  const model = env.FACTORY_MODEL || defaultModel;
  const models = {
    'Product Owner': env.FACTORY_PO_MODEL, 'Mission Owner': env.FACTORY_MO_MODEL,
    Engineering: env.FACTORY_ENGINEERING_MODEL, QA: env.FACTORY_QA_MODEL
  };
  const escalationModels = (env.FACTORY_ESCALATION_MODELS ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const prices = modelPrices(env.FACTORY_MODEL_PRICES);
  if (![model, ...Object.values(models).filter(Boolean), ...escalationModels].every(isModelId)) {
    throw new Error('Invalid configured model ID');
  }
  const checks = (env.FACTORY_CHECKS || '').split(',').map(item => item.trim()).filter(Boolean);
  const assuranceWorkflow = env.FACTORY_ASSURANCE_WORKFLOW;
  if (assuranceWorkflow && (!/^[\w.-]+\.ya?ml$/i.test(assuranceWorkflow) || !checks.includes('factory/independent-assurance'))) {
    throw new Error('FACTORY_ASSURANCE_WORKFLOW needs a workflow filename and factory/independent-assurance in FACTORY_CHECKS');
  }
  const maxModelCalls = env.FACTORY_MISSION_MODEL_CALLS === undefined ? undefined : Number(env.FACTORY_MISSION_MODEL_CALLS);
  const maxConcurrentMissions = env.FACTORY_CONCURRENT_MISSIONS === undefined ? undefined : Number(env.FACTORY_CONCURRENT_MISSIONS);
  const maxRunMs = Number(env.FACTORY_MISSION_RUN_SECONDS ?? 1800) * 1000;
  const maxTurns = env.FACTORY_AGENT_TURNS === undefined ? undefined : Number(env.FACTORY_AGENT_TURNS);
  const maxCompletionTokens = Number(env.FACTORY_COMPLETION_TOKENS ?? 4000);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || repository.split('/').some(part =>
    ['.', '..'].includes(part)) || !/^[\w][\w./-]*$/.test(base) || !checks.length ||
    !env.OPENAI_API_KEY ||
    ![maxTurns ?? 1, maxCompletionTokens, maxConcurrentMissions ?? 1].every(value => Number.isSafeInteger(value) && value > 0) ||
    (maxModelCalls !== undefined && (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1))) {
    throw new Error('Set FACTORY_REPOSITORY (owner/repo), FACTORY_CHECKS (comma-separated names) and OPENAI_API_KEY. Configured resource limits must be positive integers.');
  }
  const rustToolchain = env.FACTORY_RUST_TOOLCHAIN ? resolve(env.FACTORY_RUST_TOOLCHAIN) : undefined;
  if (rustToolchain && !['cargo', 'rustc'].every(tool => existsSync(resolve(rustToolchain, 'bin', tool)))) {
    throw new Error('FACTORY_RUST_TOOLCHAIN must point to an installed toolchain with Cargo and rustc');
  }
  const nodeToolchain = env.FACTORY_NODE_TOOLCHAIN ? resolve(env.FACTORY_NODE_TOOLCHAIN) : undefined;
  if (nodeToolchain && !['node', 'npm'].every(tool => existsSync(resolve(nodeToolchain, 'bin', tool)))) {
    throw new Error('FACTORY_NODE_TOOLCHAIN must point to an installed Node.js distribution with Node and npm');
  }
  const agent = createAgents({
    apiKey: env.OPENAI_API_KEY, model, models, escalationModels, prices, maxTurns, maxCompletionTokens,
    rustToolchain, nodeToolchain, retryTransient: true
  });
  const remote = github({ repository, base, checks, assuranceWorkflow, deploymentEnvironment: env.FACTORY_DEPLOYMENT_ENVIRONMENT });
  const factory = createFactory({
    data: resolve(env.FACTORY_DATA || '.factory-v2'), repository, base, agent, remote, maxModelCalls, maxRunMs,
    model, models, escalationModels, prices, maxConcurrentMissions,
    recoverOnStartup: env.FACTORY_RECOVER_ON_STARTUP !== 'false'
  });
  const port = Number(env.PORT || 3000);
  const server = web(factory, { conversationLogToken })
    .listen(port, '127.0.0.1', () => console.log(`steve.ai at http://127.0.0.1:${server.address().port}`));
  process.on('SIGINT', server.shutdown);
  process.on('SIGTERM', server.shutdown);
}
