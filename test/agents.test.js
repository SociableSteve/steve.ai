import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgents } from '../src/agents.js';
import { estimateModelCost, modelPrices } from '../src/models.js';

test('Luna and Terra Chat Completions disable reasoning only for tool-enabled requests', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    requests.push(JSON.parse(body));
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const agent = createAgents({
    apiKey: 'test-key', model: 'gpt-6-luna', models: { QA: 'gpt-5-mini' }, escalationModels: ['gpt-6.1-terra']
  });
  const options = { directory: '/unused', record() {} };
  await agent('Engineering', 'Work on the mission.', {}, options);
  await agent('Product Owner', 'Interpret the request.', {}, { record() {} });
  await agent('QA', 'Review the candidate.', {}, options);
  await agent('QA', 'Review the candidate.', {}, { ...options, modelOverride: 'gpt-6.1-terra' });
  await agent('QA', 'Review the report.', {}, { record() {}, modelOverride: 'gpt-6.1-terra' });

  assert.equal(requests[0].tools[0].function.name, 'shell');
  assert.equal(requests[0].tools[0].function.strict, true);
  assert.equal(requests[0].reasoning_effort, 'none');
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].reasoning_effort, undefined);
  assert.equal(requests[2].model, 'gpt-5-mini');
  assert.equal(requests[2].reasoning_effort, undefined);
  assert.equal(requests[3].model, 'gpt-6.1-terra');
  assert.equal(requests[3].tools[0].function.name, 'shell');
  assert.equal(requests[3].reasoning_effort, 'none');
  assert.equal(requests[4].tools, undefined);
  assert.equal(requests[4].reasoning_effort, undefined);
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
    error => {
      assert.equal(error.message, 'Model API returned HTTP 400: Unsupported setting for key [redacted]');
      assert.deepEqual(error.failure.requestShape, { responseFormat: 'json_object', maxCompletionTokens: 4000,
        toolCount: 1, parallelToolCalls: false, reasoningEffort: 'none' });
      return true;
    }
  );
  assert.equal(events.length, 1);
  const [{ message, evidence: { request, clientRequestId, ...failure } }] = events;
  assert.equal(message, 'Model request rejected');
  assert.deepEqual(failure, {
    kind: 'provider-request', model: 'gpt-6-luna', httpStatus: 400, requestId: 'req_test',
    code: 'unsupported_value', parameter: 'reasoning_effort'
  });
  const { body: actualBody, headers } = globalThis.fetch.mock.calls[0].arguments[1];
  assert.match(clientRequestId, /^[0-9a-f-]{36}$/);
  assert.equal(new Headers(headers).get('x-client-request-id'), clientRequestId);
  assert.equal(request.bodyBytes, Buffer.byteLength(actualBody));
  assert.equal(request.turn, 1);
  assert.equal(request.reasoningEffort, 'none');
  assert.equal(request.toolCount, 1);
  assert.equal(request.messagesByRole.system.count, 1);
  assert.equal(request.messagesByRole.user.count, 1);
  assert.doesNotMatch(JSON.stringify(events), /test-secret|Work on the mission/);
});

test('interrupted Product Owner shell work remains visible in the execution record', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: {
    tool_calls: [{ id: 'inspect', function: { name: 'shell', arguments: '{"command":"cat README.md"}' } }]
  } }] }));
  for (const unavailable of [false, true]) {
    const controller = new AbortController();
    const events = [];
    const started = [];
    const original = new Error('Inspection timed out');
    const agent = createAgents({
      apiKey: 'test-key',
      async executeShell() { controller.abort(original); return ''; }
    });
    await assert.rejects(agent('Product Owner', 'Inspect the repository.', {}, {
      directory: '/unused', signal: controller.signal,
      record(message, evidence) {
        events.push({ message, evidence });
        if (unavailable && message === 'Shell command interrupted') throw new Error('Storage unavailable');
      },
      toolStarted: evidence => started.push(evidence)
    }), error => error === original);
    assert.deepEqual(started, [{ command: 'cat README.md', turn: 1, toolCallId: 'inspect' }]);
    assert.ok(!events.some(event => ['Shell command started', 'Shell command'].includes(event.message)));
    assert.deepEqual(events.find(event => event.message === 'Shell command interrupted')?.evidence,
      { command: 'cat README.md', kind: 'cancelled', turn: 1, toolCallId: 'inspect' });
  }
});

test('an opted-in request start records the model, turn and client identifier before fetch', async t => {
  const started = [];
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    assert.deepEqual(started, [{ model: 'gpt-6-luna', turn: 1, clientRequestId: new Headers(headers).get('x-client-request-id') }]);
    assert.match(started[0].clientRequestId, /^[0-9a-f-]{36}$/);
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const agent = createAgents({ apiKey: 'test-key', model: 'gpt-6-luna' });
  await agent('Product Owner', 'Read the report.', { secret: 'before fetch' }, {
    record() {}, requestStarted: evidence => started.push(evidence)
  });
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

test('older large tool results are excerpted without losing pairing, recent output or logged evidence', async t => {
  const requests = [];
  const events = [];
  const fullOutput = 'start\n' + 'a'.repeat(5650) + '\nevidence in the middle\n' + 'b'.repeat(5650) + '\nend';
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(JSON.parse(body));
    if (requests.length <= 12) return Response.json({ choices: [{ message: {
      tool_calls: [{ id: `tool-${requests.length}`, function: { name: 'shell', arguments: '{"command":"inspect"}' } }]
    } }] });
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const agent = createAgents({ apiKey: 'test-key', executeShell: async () => fullOutput });
  const output = await agent('Engineering', 'Inspect the evidence', {}, {
    directory: '/unused', record: (message, evidence) => events.push({ message, evidence })
  });
  assert.deepEqual(output, { ok: true });
  const final = requests.at(-1).messages;
  const tools = final.filter(message => message.role === 'tool');
  assert.equal(tools.length, 12);
  assert.deepEqual(tools.map(message => message.tool_call_id),
    final.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
  const older = JSON.parse(tools[0].content);
  assert.equal(older.contextShortened, true);
  assert.doesNotMatch(older.output, /evidence in the middle/);
  for (const message of tools.slice(-6)) assert.equal(JSON.parse(message.content).output, fullOutput);
  const logs = events.filter(event => event.message === 'Shell command');
  assert.equal(logs.length, 12);
  assert.ok(logs.every(log => log.evidence.output === fullOutput && !log.evidence.truncated));
  assert.ok(events.some(event => event.message === 'Shortened earlier tool output in model context'));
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
      error => error.failure?.kind === (finish_reason === 'length' ? 'truncated-response' : 'structured-response') &&
        error.failure.finishReason === finish_reason && !error.failure.recoveryScheduled);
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

const tool = (id, args, name = 'shell') => ({ id, type: 'function', function: { name, arguments: args } });
const completion = (finish_reason, message, tokens = 1) => Response.json({
  usage: { prompt_tokens: 10, completion_tokens: tokens, total_tokens: 10 + tokens },
  choices: [{ finish_reason, message }]
});

function execution(t, steps, executeShell, validate) {
  const requests = [];
  const events = [];
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const step = steps[requests.length];
    requests.push(JSON.parse(body));
    assert.ok(step, 'Unexpected model request');
    return step();
  });
  const agent = createAgents({ apiKey: 'fixture', model: 'test-model', executeShell });
  return {
    requests, events, modelCalls: () => modelCalls,
    run: (role, directory) => agent(role, 'Return {ok}.', {}, {
      directory, validate, beforeModel: () => modelCalls++,
      record: (message, evidence) => events.push({ message, evidence })
    })
  };
}

test('truncated tool output preserves prior shell results and never executes partial or apparently complete calls', async t => {
  const commands = [];
  const run = execution(t, [
    () => completion('tool_calls', { tool_calls: [tool('saved', '{"command":"save work"}')] }),
    () => completion('length', { tool_calls: [
      tool('partial', '{"command":"unfinished'), tool('complete', '{"command":"do not run"}')
    ] }, 4000),
    () => completion('stop', { content: '{"ok":true}' })
  ], async (_, command) => { commands.push(command); return 'work saved'; });
  assert.deepEqual(await run.run('Engineering', '/fixture'), { ok: true });
  assert.deepEqual(commands, ['save work']);
  assert.deepEqual(run.requests[2].messages.slice(0, -1), run.requests[1].messages);
  assert.match(run.requests[2].messages.at(-1).content, /cut off/);
  assert.equal(run.requests[2].max_completion_tokens, run.requests[1].max_completion_tokens);
  assert.equal(run.modelCalls(), 3);
  const responses = run.events.filter(event => event.message === 'Model response');
  assert.deepEqual(responses.map(event => event.evidence.usage.completion_tokens), [1, 4000, 1]);
  assert.equal(run.events.find(event => event.message === 'Model output rejected').evidence.kind, 'truncated-response');
});

test('invalid tool calls get paired corrective results while valid siblings and failed shell commands are reported once', async t => {
  const commands = [];
  const run = execution(t, [
    () => completion('tool_calls', { tool_calls: [
      tool('malformed', '{"command":'), tool('wrong-type', '{"command":42}'),
      tool('extra', '{"command":"x","extra":true}'), tool('unknown', '{"command":"x"}', 'other'),
      tool('nonzero', '{"command":"check work"}'), tool('success', '{"command":"save work"}')
    ] }),
    () => completion('stop', { content: '{"ok":true}' })
  ], async (_, command) => {
    commands.push(command);
    if (command === 'check work') throw Object.assign(new Error('Check returned 1'), { code: 1 });
    return 'saved';
  });
  await run.run('QA', '/fixture');
  assert.deepEqual(commands, ['check work', 'save work']);
  const [, , assistant, ...results] = run.requests[1].messages;
  assert.deepEqual(results.map(result => result.tool_call_id), assistant.tool_calls.map(call => call.id));
  assert.deepEqual(results.map(result => JSON.parse(result.content).kind),
    [...Array(4).fill('invalid-tool-arguments'), 'tool-execution', undefined]);
  assert.equal(run.events.find(event => event.evidence.kind === 'tool-execution').evidence.code, 1);
});

test('malformed and non-object reports are corrected on the same execution for roles without tools', async t => {
  const run = execution(t, [
    () => completion('stop', { content: '[]' }),
    () => completion('stop', { content: '{"ok":true}' }),
    () => completion('stop', { content: '{"ok":' }),
    () => completion('stop', { content: '{"ok":true}' })
  ]);
  for (const role of ['Product Owner', 'Mission Owner']) assert.deepEqual(await run.run(role), { ok: true });
  assert.equal(run.modelCalls(), 4);
  assert.deepEqual(run.requests[1].messages.slice(0, -1), run.requests[0].messages);
  assert.deepEqual(run.requests[3].messages.slice(0, -1), run.requests[2].messages);
});

test('a failed connection is retried with preserved context and counted as an attempted request', async t => {
  const run = execution(t, [
    () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); },
    () => completion('stop', { content: '{"ok":true}' })
  ]);
  assert.deepEqual(await run.run('Mission Owner'), { ok: true });
  assert.deepEqual(run.requests[0], run.requests[1]);
  assert.equal(run.modelCalls(), 2);
  assert.equal(run.events[0].evidence.kind, 'model-transport');
  assert.equal(run.events[0].evidence.recoveryScheduled, true);
  const [first, second] = globalThis.fetch.mock.calls.map(call =>
    new Headers(call.arguments[1].headers).get('x-client-request-id'));
  assert.equal(run.events[0].evidence.clientRequestId, first);
  assert.equal(run.events[1].evidence.clientRequestId, second);
  assert.notEqual(first, second);
});

test('a body read failure and an invalid HTTP success envelope are distinct', async t => {
  const headers = { 'x-request-id': 'fixture-request' };
  const run = execution(t, [
    () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('disconnected')); } }), { headers }),
    () => new Response('invalid JSON envelope', { headers })
  ]);
  await assert.rejects(run.run('Mission Owner'), error =>
    error.failure.kind === 'model-transport' && error.failure.stage === 'response-body' &&
    error.failure.requestId === 'fixture-request');
  await assert.rejects(run.run('Product Owner'), error =>
    error.failure.kind === 'model-response' && error.failure.requestId === 'fixture-request');
  assert.equal(run.modelCalls(), 2);
});

test('a policy refusal takes precedence over tool calls and truncation', async t => {
  const run = execution(t, [
    () => completion('content_filter', { tool_calls: [tool('blocked', '{"command":"never run"}')] }),
    () => completion('length', { refusal: 'rejected', tool_calls: [tool('blocked', '{"command":"never run"}')] })
  ], async () => assert.fail('A rejected command ran'));
  for (const role of ['Engineering', 'QA']) {
    await assert.rejects(run.run(role, '/fixture'), error => error.failure.kind === 'provider-policy');
  }
  assert.equal(run.modelCalls(), 2);
});

test('each policy refusal evidence write is attempted independently', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{
    finish_reason: 'content_filter', message: { refusal: 'rejected' }
  }] }));
  for (const failedWrite of ['Model response', 'Model output rejected']) {
    const events = [];
    const agent = createAgents({ apiKey: 'fixture' });
    await assert.rejects(agent('Product Owner', 'Check the report.', {}, {
      record(message, evidence) {
        events.push({ message, kind: evidence.kind });
        if (message === failedWrite) throw new Error('Storage is full');
      }
    }), error => error.failure.kind === 'provider-policy' && error.cause.message === 'Storage is full');
    assert.deepEqual(events, [{ message: 'Model output rejected', kind: 'provider-policy' },
      { message: 'Model response', kind: undefined }]);
  }
});

test('a valid JSON report with missing fields is corrected using existing verification evidence', async t => {
  const run = execution(t, [
    () => completion('tool_calls', { tool_calls: [tool('check', '{"command":"verify"}')] }),
    () => completion('stop', { content: '{}' }),
    () => completion('stop', { content: '{"passed":true}' })
  ], async () => 'verification evidence',
  value => typeof value.passed === 'boolean' ? undefined : 'QA returned an incomplete assessment');
  assert.deepEqual(await run.run('QA', '/fixture'), { passed: true });
  assert.deepEqual(run.requests[2].messages.slice(0, -1), run.requests[1].messages);
  assert.match(run.requests[2].messages.at(-1).content, /incomplete assessment/);
  assert.equal(run.events.filter(event => event.message === 'Shell command').length, 1);
});

test('unreadable HTTP rejection retains its status and forbids automatic recovery', async t => {
  const run = execution(t, [
    () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('disconnected')); } }),
      { status: 400, headers: { 'x-request-id': 'unread-rejection' } }),
    () => new Response('invalid error envelope', { status: 403 }),
    () => Response.json({ error: {} }, { status: 400 })
  ]);
  await assert.rejects(run.run('Engineering', '/fixture'), error =>
    error.failure.kind === 'model-transport' && error.failure.rejectionUnclassified &&
    error.failure.httpStatus === 400 && error.failure.requestId === 'unread-rejection');
  await assert.rejects(run.run('QA', '/fixture'), error =>
    error.failure.kind === 'provider-request' && error.failure.rejectionUnclassified && error.failure.httpStatus === 403);
  await assert.rejects(run.run('Product Owner'), error =>
    error.failure.kind === 'provider-request' && error.failure.rejectionUnclassified && error.failure.httpStatus === 400);
  assert.equal(run.modelCalls(), 3);
});

test('temporary model throttling retries the same turn but policy and exhausted quota do not retry', async t => {
  const events = [];
  const requests = [];
  const makeAgent = () => createAgents({ apiKey: 'test-key', model: 'gpt-6-luna', retryTransient: true });
  const options = { record: (message, evidence) => events.push({ message, evidence }) };
  const temporary = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(body);
    return requests.length === 1 ?
      Response.json({ error: { code: 'rate_limit_exceeded', message: 'Try again later' } },
        { status: 429, headers: { 'retry-after': '0' } }) :
      Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  assert.deepEqual(await makeAgent()('Product Owner', 'Discuss the product.', {}, options), { ok: true });
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.equal(events[0].evidence.retryInMs, 1000);
  temporary.mock.restore();

  for (const [status, code, kind] of [[400, 'invalid_prompt', 'provider-policy'], [429, 'insufficient_quota', 'provider-quota']]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { code } }, { status }));
    await assert.rejects(makeAgent()('Product Owner', 'Discuss the product.', {}, options), error => error.failure.kind === kind);
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test('a short conversation rate limit is deferred for durable scheduling', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429, headers: { 'retry-after': '20' } }));
  const agent = createAgents({ apiKey: 'fixture', retryTransient: true });
  const events = [];
  await assert.rejects(agent('Product Owner', 'Discuss the product.', {}, {
    providerRetryMode: 'durable', record: (message, evidence) => events.push({ message, evidence })
  }), error => {
    assert.equal(error.failure.retryDeferred, true);
    assert.equal(Date.parse(error.failure.rateLimitRetryAt) - Date.parse(error.failure.receivedAt), 20_000);
    assert.equal(events.at(-1).evidence.rateLimitRetryAt, error.failure.rateLimitRetryAt);
    return true;
  });
});

test('a short inspection rate limit retries inside the current model execution', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return Response.json({ error: { code: 'rate_limit_exceeded' } }, {
      status: 429, headers: { 'retry-after': '0.01' }
    });
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });
  const agent = createAgents({ apiKey: 'fixture', retryTransient: true, maxTurns: 2 });
  const events = [];
  assert.deepEqual(await agent('Product Owner', 'Inspect the repository.', {}, {
    directory: '/fixture', providerRetryMode: 'inspection', record: (message, evidence) => events.push({ message, evidence })
  }), { ok: true });
  assert.equal(calls, 2);
  assert.equal(events[0].evidence.retryInMs, 1000);
  assert.equal(Date.parse(events[0].evidence.rateLimitRetryAt) - Date.parse(events[0].evidence.receivedAt), 1000);
});

test('a long provider cooldown is available only for an explicit, bounded rate limit', async t => {
  for (const [status, code, header, expected] of [
    [429, 'rate_limit_exceeded', '45', true],
    [429, 'rate_limit_exceeded', '7200', false],
    [429, 'rate_limit_exceeded', 'invalid', false],
    [429, 'insufficient_quota', '45', false],
    [429, 'invalid_prompt', '45', false],
    [429, undefined, '45', false],
    [503, 'rate_limit_exceeded', '45', false]
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ error: { code } }, { status, headers: { 'retry-after': header } }));
    const agent = createAgents({ apiKey: 'fixture', maxTurns: 2, retryTransient: true });
    const events = [];
    await assert.rejects(agent('Engineering', 'Implement changes.', {}, {
      directory: '/fixture', record: (message, evidence) => events.push({ message, evidence })
    }), error => {
      const { rateLimitRetryAt, receivedAt } = error.failure;
      if (expected) {
        assert.equal(Date.parse(rateLimitRetryAt) - Date.parse(receivedAt), 45_000);
        assert.equal(events.at(-1).evidence.rateLimitRetryAt, rateLimitRetryAt);
      } else assert.equal(rateLimitRetryAt, undefined);
      return true;
    });
    fetch.mock.restore();
  }
});


test('approved escalation changes the requested model and prices cached tokens at the configured rate', async t => {
  const requests = [];
  const responses = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    requests.push(request);
    return Response.json({
      model: request.model + '-version',
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 100_000 }, completion_tokens: 100_000 }
    });
  });
  const agent = createAgents({
    apiKey: 'test-key', model: 'gpt-6-luna', escalationModels: ['fixture-approved'],
    prices: modelPrices('{"fixture-approved":{"input":2,"cachedInput":0.5,"output":8}}')
  });
  const record = (message, evidence) => responses.push({ message, evidence });
  await agent('Engineering', 'Implement the brief.', {}, { directory: '/unused', record });
  await agent('QA', 'Assess the candidate.', {}, { directory: '/unused', modelOverride: 'fixture-approved', record });
  assert.equal(requests[0].model, 'gpt-6-luna');
  assert.equal(requests[0].reasoning_effort, 'none');
  assert.equal(requests[1].model, 'fixture-approved');
  assert.equal(requests[1].reasoning_effort, undefined);
  assert.equal(responses[0].evidence.cost.amountUsd, 0.257);
  assert.deepEqual(responses[1].evidence.cost, {
    amountUsd: 2.65, pricedModel: 'fixture-approved', usdPerMillionTokens: { input: 2, cachedInput: 0.5, output: 8 }
  });
  await assert.rejects(agent('QA', 'Assess the candidate.', {}, { modelOverride: 'unapproved', record }),
    /not approved/);
  await assert.rejects(agent('Product Owner', 'Discuss.', {}, { modelOverride: 'fixture-approved', record }),
    /not approved/);
  assert.equal(requests.length, 2);
});


test('published Luna long-context estimates apply the long rate to the entire request', () => {
  const estimate = estimateModelCost(modelPrices(), 'gpt-6-luna', 'gpt-6-luna', {
    prompt_tokens: 300_000, cached_tokens: 100_000, completion_tokens: 40_000
  });
  assert.equal(estimate.amountUsd, 0.072);
  assert.deepEqual(estimate.usdPerMillionTokens, { input: 0.20, cachedInput: 0.02, output: 0.75 });
});

test('Terra uses its Standard rate and recognizes dated model IDs', () => {
  const prices = modelPrices();
  const datedTerra = 'gpt-6.1-terra-2026-12-01';
  const short = estimateModelCost(prices, 'gpt-6-luna', datedTerra, {
    prompt_tokens: 100_000, cached_tokens: 20_000, completion_tokens: 10_000
  });
  assert.equal(short.pricedModel, 'gpt-6.1-terra');
  assert.equal(short.amountUsd, 0.131);
  const long = estimateModelCost(prices, datedTerra, datedTerra, {
    prompt_tokens: 300_000, cached_tokens: 100_000, completion_tokens: 20_000
  });
  assert.deepEqual(long.usdPerMillionTokens, { input: 2, cachedInput: 0.1, output: 7.5 });
  assert.equal(long.amountUsd, 0.56);
});

test('shutdown while reading a provider rejection retains the observed HTTP status', async t => {
  const controller = new AbortController();
  const events = [];
  t.mock.method(globalThis, 'fetch', async () => ({
    status: 400,
    headers: new Headers({ 'x-request-id': 'unread-rejection-on-shutdown' }),
    async text() {
      controller.abort(new Error('Factory stopped'));
      throw controller.signal.reason;
    }
  }));
  const agent = createAgents({ apiKey: 'test-key' });
  await assert.rejects(agent('Product Owner', 'Fixture', {}, {
    signal: controller.signal, record: (message, evidence) => events.push({ message, evidence })
  }), error => error.failure?.rejectionUnclassified && error.failure.httpStatus === 400);
  assert.ok(events.some(event => event.evidence.requestId === 'unread-rejection-on-shutdown' &&
    event.evidence.rejectionUnclassified));
});
