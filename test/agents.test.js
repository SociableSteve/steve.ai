import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgents } from '../src/agents.js';

test('Luna Chat Completions disables reasoning only for tool-enabled requests', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    requests.push(JSON.parse(body));
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const agent = createAgents({
    apiKey: 'test-key', model: 'gpt-6-luna', models: { QA: 'gpt-5-mini' }
  });
  const options = { directory: '/unused', record() {} };
  await agent('Engineering', 'Work on the mission.', {}, options);
  await agent('Product Owner', 'Interpret the request.', {}, { record() {} });
  await agent('QA', 'Review the candidate.', {}, options);

  assert.equal(requests[0].tools[0].function.name, 'shell');
  assert.equal(requests[0].reasoning_effort, 'none');
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].reasoning_effort, undefined);
  assert.equal(requests[2].model, 'gpt-5-mini');
  assert.equal(requests[2].reasoning_effort, undefined);
});

test('a rejected model request records actionable details without the API key', async (t) => {
  const apiKey = 'test-secret';
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: {
      message: `Unsupported setting for key ${apiKey}`,
      code: 'unsupported_value',
      param: 'reasoning_effort'
    }
  }, { status: 400, headers: { 'x-request-id': 'req_test' } }));
  const agent = createAgents({ apiKey, model: 'gpt-6-luna' });
  const events = [];
  await assert.rejects(
    agent('Engineering', 'Work on the mission.', {}, {
      directory: '/unused', record: (message, evidence) => events.push({ message, evidence })
    }),
    { message: 'Model API returned HTTP 400: Unsupported setting for key [redacted]' }
  );
  assert.equal(events.length, 1);
  const [{ message, evidence: { request, ...failure } }] = events;
  assert.equal(message, 'Model request rejected');
  assert.deepEqual(failure, {
    kind: 'provider-request', model: 'gpt-6-luna', httpStatus: 400, requestId: 'req_test',
    code: 'unsupported_value', parameter: 'reasoning_effort'
  });
  const actualBody = globalThis.fetch.mock.calls[0].arguments[1].body;
  assert.equal(request.bodyBytes, Buffer.byteLength(actualBody));
  assert.equal(request.turn, 1);
  assert.equal(request.reasoningEffort, 'none');
  assert.equal(request.toolCount, 1);
  assert.equal(request.messagesByRole.system.count, 1);
  assert.equal(request.messagesByRole.user.count, 1);
  assert.doesNotMatch(JSON.stringify(events), /test-secret|Work on the mission/);
});


test('tool-enabled agents continue without a configured turn cap', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    if (requests < 23) return Response.json({ choices: [{ message: {
      content: null, tool_calls: [{ id: `call-${requests}`, function: {
        name: 'shell', arguments: '{"command":"true"}'
      } }]
    } }] });
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const agent = createAgents({ apiKey: 'test-key', model: 'test-model', endpoint: 'http://model.test' });
  const result = await agent('Engineering', 'Work on the mission.', {}, {
    directory: '/unused', record() {}, beforeModel() {}
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(requests, 23);
});


test('tool-enabled agents enforce an explicitly configured turn budget', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({ choices: [{ message: {
      content: null, tool_calls: [{ id: `call-${requests}`, function: {
        name: 'shell', arguments: '{"command":"true"}'
      } }]
    } }] });
  });
  const agent = createAgents({ apiKey: 'test-key', model: 'test-model', maxTurns: 2, endpoint: 'http://model.test' });
  await assert.rejects(agent('Engineering', 'Work on the mission.', {}, {
    directory: '/unused', record() {}, beforeModel() {}
  }), /configured model turns/);
  assert.equal(requests, 2);
});

test('provider policy and transient responses are classified without retrying the request', async (t) => {
  for (const [status, code, kind] of [[400, 'invalid_prompt', 'provider-policy'], [429, 'rate_limit_exceeded', 'transient']]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
      error: { code, message: 'Simulated provider response' }
    }, { status }));
    const agent = createAgents({ apiKey: 'test-key', model: 'gpt-6-luna' });
    await assert.rejects(agent('Engineering', 'Work on the mission.', {}, {
      directory: '/unused', record() {}
    }), error => error.failure?.kind === kind && error.failure.code === code);
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test('truncated and malformed structured assessments have distinct provider finish reasons', async t => {
  for (const finish_reason of ['length', 'stop']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
      choices: [{ finish_reason, message: { content: '{"verification":"' + 'x'.repeat(8000) } }]
    }));
    const agent = createAgents({ apiKey: 'test-key', model: 'gpt-6-luna' });
    await assert.rejects(agent('QA', 'Assess the candidate.', {}, { record() {} }),
      error => error.failure?.kind === 'structured-response' && error.failure.finishReason === finish_reason);
    fetch.mock.restore();
  }
});

test('rejection after a tool call records accumulated context without copying tool text', async t => {
  const command = 'printf diagnostic-probe';
  let sentToolMessage;
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { messages } = JSON.parse(body);
    if (messages.length === 2) return Response.json({
      usage: { prompt_tokens: 123 },
      choices: [{ message: { role: 'assistant', tool_calls: [{
        id: 'test-tool', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command }) }
      }] } }]
    });
    sentToolMessage = messages.at(-1);
    return Response.json({ error: { code: 'invalid_prompt' } }, { status: 400 });
  });
  const events = [];
  await assert.rejects(createAgents({ apiKey: 'key', model: 'gpt-6-luna' })('Engineering', 'Verify', {}, {
    directory: '/nonexistent-factory-test-workspace',
    record: (message, evidence) => events.push({ message, evidence })
  }), error => error.failure.kind === 'provider-policy');

  const diagnostic = events.at(-1).evidence.request;
  assert.equal(diagnostic.turn, 2);
  assert.equal(diagnostic.previousPromptTokens, 123);
  assert.equal(diagnostic.messagesByRole.tool.jsonBytes, Buffer.byteLength(JSON.stringify(sentToolMessage)));
  assert.equal(diagnostic.lastToolResult.sentOutputBytes, Buffer.byteLength(JSON.parse(sentToolMessage.content).output));
  assert.doesNotMatch(JSON.stringify(diagnostic), /diagnostic-probe|nonexistent-factory-test-workspace/);
});
