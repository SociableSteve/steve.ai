import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgents } from './agents.js';
import { createFactory } from './factory.js';
import { github } from './github.js';

const page = readFileSync(new URL('./index.html', import.meta.url));

export function web(factory) {
  return createServer(async (request, response) => {
    const address = response.socket.localPort;
    if (![`127.0.0.1:${address}`, `localhost:${address}`].includes(request.headers.host)) {
      response.writeHead(403).end();
      return;
    }
    const json = (status, value) => response.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store'
    }).end(JSON.stringify(value));
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'"
      }).end(page);
      return;
    }
    const detailMatch = /^\/api\/missions\/([^/]+)\/details$/.exec(request.url);
    if (detailMatch) {
      if (request.method !== 'GET') return json(405, { error: 'Method not allowed' });
      try {
        const mission = factory.detail ? factory.detail(decodeURIComponent(detailMatch[1])) : factory.list().find(item => item.id === decodeURIComponent(detailMatch[1]));
        if (!mission) return json(404, { error: 'Mission not found' });
        const { events = [] } = mission;
        return json(200, { id: mission.id, events });
      } catch (error) { return json(400, { error: error.message }); }
    }
    const archiveMatch = /^\/api\/missions\/([^/]+)\/archive$/.exec(request.url);
    if (archiveMatch) {
      if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
      try { return json(200, { id: factory.archive(decodeURIComponent(archiveMatch[1])) }); }
      catch (error) { return json(400, { error: error.message }); }
    }
    const cancelMatch = /^\/api\/missions\/([^/]+)\/cancel$/.exec(request.url);
    if (cancelMatch) {
      if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
      try { return json(202, { id: factory.cancel(decodeURIComponent(cancelMatch[1])) }); }
      catch (error) { return json(400, { error: error.message }); }
    }
    let missionListUrl;
    try { missionListUrl = new URL(request.url, `http://${request.headers.host}`); }
    catch { return json(400, { error: 'Invalid request URL' }); }
    if (missionListUrl.pathname !== '/api/missions') return json(404, { error: 'Not found' });
    if (request.method === 'GET') {
      const archived = missionListUrl.searchParams.get('archived') === 'true';
      const missions = factory.listSummaries ? factory.listSummaries(archived) :
        (factory.listVisible ? factory.listVisible(archived) : factory.list().filter(mission => (mission.archived === true) === archived));
      // Legacy factory implementations still receive the same strict allow-list projection.
      return json(200, missions.map(mission => ({
        id: mission.id, createdAt: mission.createdAt, updatedAt: mission.updatedAt, status: mission.status,
        archived: mission.archived, brief: mission.brief, answer: mission.answer, outcome: mission.outcome,
        blocker: mission.blocker, currentActivity: mission.currentActivity, progress: mission.progress,
        resumeCount: mission.resumeCount, target: mission.target
      })));
    }
    if (request.method !== 'POST') return json(405, { error: 'Method not allowed' });
    if (request.headers['content-type'] !== 'application/json' ||
        (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`)) {
      return json(415, { error: 'Expected a same-origin JSON request' });
    }
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 128_000) {
          json(413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const { text, id, resume } = JSON.parse(Buffer.concat(chunks));
      json(202, { id: resume === true ? factory.resume(id) : factory.submit(text, id) });
    } catch (error) {
      json(400, { error: error.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const repository = env.FACTORY_REPOSITORY;
  const base = env.FACTORY_BASE || 'main';
  const model = env.FACTORY_MODEL || 'gpt-6-luna';
  const checks = (env.FACTORY_CHECKS || '').split(',').map(item => item.trim()).filter(Boolean);
  const maxModelCalls = env.FACTORY_MISSION_MODEL_CALLS === undefined ? undefined : Number(env.FACTORY_MISSION_MODEL_CALLS);
  const maxRunMs = Number(env.FACTORY_MISSION_RUN_SECONDS ?? 1800) * 1000;
  const maxTurns = env.FACTORY_AGENT_TURNS === undefined ? Infinity : Number(env.FACTORY_AGENT_TURNS);
  const maxCompletionTokens = Number(env.FACTORY_COMPLETION_TOKENS ?? 4000);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || repository.split('/').some(part =>
    ['.', '..'].includes(part)) || !/^[\w][\w./-]*$/.test(base) || !checks.length ||
    !env.OPENAI_API_KEY ||
    ![maxTurns, maxCompletionTokens].every(value => Number.isSafeInteger(value) && value > 0) ||
    (maxModelCalls !== undefined && (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1))) {
    throw new Error('Set FACTORY_REPOSITORY (owner/repo), FACTORY_CHECKS (comma-separated names) and OPENAI_API_KEY. Configured resource limits must be positive integers.');
  }
  const agent = createAgents({
    apiKey: env.OPENAI_API_KEY, model, maxTurns, maxCompletionTokens,
    models: {
      'Product Owner': env.FACTORY_PO_MODEL, 'Mission Owner': env.FACTORY_MO_MODEL,
      Engineering: env.FACTORY_ENGINEERING_MODEL, QA: env.FACTORY_QA_MODEL
    }
  });
  const remote = github({ repository, base, checks, deploymentEnvironment: env.FACTORY_DEPLOYMENT_ENVIRONMENT });
  const factory = createFactory({ data: resolve(env.FACTORY_DATA || '.factory-v2'), repository, base, agent, remote, maxModelCalls, maxRunMs });
  const port = Number(env.PORT || 3000);
  web(factory).listen(port, '127.0.0.1', () => console.log(`steve.ai at http://127.0.0.1:${port}`));
}
