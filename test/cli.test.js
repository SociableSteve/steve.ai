import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const entryPoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const shellEol = process.platform === 'win32' ? '\r\n' : '\n';

async function runCli(args, input, baseURL = 'http://127.0.0.1:1/v1', onStdout, onStderr, includeUsage = false, model = 'gpt-4.1') {
  const child = spawn(process.execPath, [entryPoint, ...args], {
    env: {
      ...process.env,
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: baseURL,
      OPENAI_MODEL: model,
      OPENAI_AGENTS_DISABLE_TRACING: '1',
    },
    timeout: 5000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    onStdout?.(stdout, child);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
    onStderr?.(stderr, child);
  });
  if (typeof input === 'function') input(child.stdin);
  else child.stdin.end(input);
  const [status] = await once(child, 'close');
  return {
    status,
    stdout,
    stderr: includeUsage ? stderr : stderr.replace(/^(?:Usage|Session usage) — .*\n/gm, ''),
  };
}

function functionCall(name, args, id = name) {
  return {
    type: 'function_call',
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  };
}

async function mockResponses(t, {
  beforeLastDelta,
  failTurns = [],
  missingUsageTurns = [],
  missingUsageDetailsTurns = [],
  toolCall,
  toolCalls = toolCall ? [toolCall] : [],
} = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const turn = requests.length;
    const turnCalls = toolCalls[turn - 1];
    const calls = turnCalls ? (Array.isArray(turnCalls) ? turnCalls : [turnCalls]) : [];
    const response = {
      id: `resp_${turn}`,
      ...(!missingUsageTurns.includes(turn) ? {
        usage: {
          input_tokens: turn * 100,
          ...(!missingUsageDetailsTurns.includes(turn) ? {
            input_tokens_details: { cached_tokens: turn * 10 },
          } : {}),
          output_tokens: turn * 20,
          ...(!missingUsageDetailsTurns.includes(turn) ? {
            output_tokens_details: { reasoning_tokens: turn * 5 },
          } : {}),
          total_tokens: turn * 120,
        },
      } : {}),
      output: calls.length ? calls : [{
        id: `msg_${turn}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: `Reply ${turn}`, annotations: [] }],
      }],
    };
    res.setHeader('Content-Type', 'text/event-stream');
    let sequence = 0;
    const send = (type, data) => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`);
    };
    const sendDelta = (delta) => send('response.output_text.delta', {
      item_id: `msg_${turn}`,
      output_index: 0,
      content_index: 0,
      delta,
    });
    if (failTurns.includes(turn)) {
      send('response.failed', {
        response: { ...response, status: 'failed', error: { code: 'server_error', message: 'Mock failure' } },
      });
      res.end();
      return;
    }
    if (response.output[0].type === 'message') {
      sendDelta('Reply ');
      await beforeLastDelta?.();
      sendDelta(String(turn));
    }
    send('response.completed', { response });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, baseURL: `http://127.0.0.1:${server.address().port}/v1` };
}

test('interactive mode remembers earlier turns and stops at /exit', async (t) => {
  const { baseURL, requests } = await mockResponses(t);
  const result = await runCli([], 'First message\n  \nFollow-up\n/exit\nIgnored\n', baseURL);

  assert.deepEqual(result, { status: 0, stdout: 'Reply 1\nReply 2\n', stderr: '' });
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ stream }) => stream === true));
  assert.deepEqual(requests[1].input.map(({ role }) => role), ['user', 'assistant', 'user']);
  assert.equal(requests[1].input[0].content, 'First message');
  assert.equal(requests[1].input[1].content[0].text, 'Reply 1');
  assert.equal(requests[1].input[2].content, 'Follow-up');
});

test('explicit interactive mode accepts a final line without a newline and exits at EOF', async (t) => {
  const { baseURL, requests } = await mockResponses(t);
  const result = await runCli(['--interactive'], 'Last line', baseURL);

  assert.deepEqual(result, { status: 0, stdout: 'Reply 1\n', stderr: '' });
  assert.equal(requests.length, 1);
});

test('single-task mode reports model usage and elapsed time to stderr', async (t) => {
  const { baseURL } = await mockResponses(t);
  const result = await runCli(['Summarize this'], '', baseURL, undefined, undefined, true);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Reply 1\n');
  assert.match(result.stderr, /^Usage — model=gpt-4\.1 requests=1 input_tokens=100 cached_input_tokens=10 output_tokens=20 reasoning_tokens=5 total_tokens=120 elapsed=\d+ms status=complete usage_status=complete\n$/);
});

test('preserves implicit SDK model settings when enabling raw usage capture', async (t) => {
  const { baseURL, requests } = await mockResponses(t);
  const result = await runCli(['Check model defaults'], '', baseURL, undefined, undefined, false, 'gpt-6.2-sol');

  assert.equal(result.status, 0);
  assert.equal(requests[0].text.verbosity, 'low');
});

test('interactive mode reports per-turn metrics and cumulative session totals', async (t) => {
  const { baseURL } = await mockResponses(t, {
    toolCalls: [undefined, [functionCall('read_file', { path: entryPoint })]],
  });
  const result = await runCli(['-i'], 'First\nSecond\n/exit\n', baseURL, undefined, undefined, true);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Reply 1\nReply 3\n');
  const lines = result.stderr.trim().split('\n').filter((line) => /^(?:Usage|Session usage) —/.test(line));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Usage — model=gpt-4\.1 requests=1 input_tokens=100 cached_input_tokens=10 output_tokens=20 reasoning_tokens=5 total_tokens=120 elapsed=\d+ms status=complete usage_status=complete$/);
  assert.match(lines[1], /^Session usage — model=gpt-4\.1 requests=1 input_tokens=100 cached_input_tokens=10 output_tokens=20 reasoning_tokens=5 total_tokens=120 elapsed=\d+ms incomplete_turns=0 missing_usage_responses=0 usage_status=complete$/);
  assert.match(lines[2], /^Usage — model=gpt-4\.1 requests=2 input_tokens=500 cached_input_tokens=50 output_tokens=100 reasoning_tokens=25 total_tokens=600 elapsed=(\d+)ms status=complete usage_status=complete$/);
  const turnElapsed = Number(lines[0].match(/elapsed=(\d+)ms/)[1]) + Number(lines[2].match(/elapsed=(\d+)ms/)[1]);
  assert.equal(lines[3], `Session usage — model=gpt-4.1 requests=3 input_tokens=600 cached_input_tokens=60 output_tokens=120 reasoning_tokens=30 total_tokens=720 elapsed=${turnElapsed}ms incomplete_turns=0 missing_usage_responses=0 usage_status=complete`);
});

test('flags missing usage on a completed turn in later session totals', async (t) => {
  const { baseURL } = await mockResponses(t, { missingUsageTurns: [1] });
  const result = await runCli(['-i'], 'First\nSecond\n/exit\n', baseURL, undefined, undefined, true);

  assert.equal(result.status, 0);
  const lines = result.stderr.trim().split('\n').filter((line) => /^(?:Usage|Session usage) —/.test(line));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Usage — model=gpt-4\.1 requests=1 input_tokens=0 cached_input_tokens=0 output_tokens=0 reasoning_tokens=0 total_tokens=0 elapsed=\d+ms status=complete usage_status=partial$/);
  assert.match(lines[1], /^Session usage — model=gpt-4\.1 .* missing_usage_responses=1 usage_status=partial$/);
  assert.match(lines[2], /^Usage — model=gpt-4\.1 requests=1 input_tokens=200 cached_input_tokens=20 output_tokens=40 reasoning_tokens=10 total_tokens=240 elapsed=\d+ms status=complete usage_status=complete$/);
  assert.match(lines[3], /^Session usage — model=gpt-4\.1 requests=2 input_tokens=200 cached_input_tokens=20 output_tokens=40 reasoning_tokens=10 total_tokens=240 elapsed=\d+ms incomplete_turns=0 missing_usage_responses=1 usage_status=partial$/);
});

test('flags missing token breakdowns as partial usage', async (t) => {
  const { baseURL } = await mockResponses(t, { missingUsageDetailsTurns: [1] });
  const result = await runCli(['-i'], 'First\nSecond\n/exit\n', baseURL, undefined, undefined, true);

  assert.equal(result.status, 0);
  const lines = result.stderr.trim().split('\n').filter((line) => /^(?:Usage|Session usage) —/.test(line));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Usage — model=gpt-4\.1 requests=1 input_tokens=100 cached_input_tokens=0 output_tokens=20 reasoning_tokens=0 total_tokens=120 elapsed=\d+ms status=complete usage_status=partial$/);
  assert.match(lines[1], /^Session usage — model=gpt-4\.1 .* missing_usage_responses=1 usage_status=partial$/);
  assert.match(lines[3], /^Session usage — model=gpt-4\.1 requests=2 input_tokens=300 cached_input_tokens=20 output_tokens=60 reasoning_tokens=10 total_tokens=360 elapsed=\d+ms incomplete_turns=0 missing_usage_responses=1 usage_status=partial$/);
});

test('marks failed interactive turns incomplete in later session totals', async (t) => {
  const { baseURL } = await mockResponses(t, { failTurns: [1] });
  const result = await runCli(['-i'], 'First\nSecond\n/exit\n', baseURL, undefined, undefined, true);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Reply 2\n');
  const lines = result.stderr.trim().split('\n').filter((line) => /^(?:Usage|Session usage) —/.test(line));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Usage — model=gpt-4\.1 requests=1 input_tokens=100 cached_input_tokens=10 output_tokens=20 reasoning_tokens=5 total_tokens=120 elapsed=\d+ms status=incomplete/);
  assert.match(lines[1], /^Session usage — model=gpt-4\.1 requests=1 input_tokens=100 cached_input_tokens=10 output_tokens=20 reasoning_tokens=5 total_tokens=120 elapsed=\d+ms incomplete_turns=1 .* usage_status=partial$/);
  assert.match(lines[2], /^Usage — model=gpt-4\.1 requests=1 input_tokens=200 cached_input_tokens=20 output_tokens=40 reasoning_tokens=10 total_tokens=240 elapsed=\d+ms status=complete/);
  assert.match(lines[3], /^Session usage — model=gpt-4\.1 requests=2 input_tokens=300 cached_input_tokens=30 output_tokens=60 reasoning_tokens=15 total_tokens=360 elapsed=\d+ms incomplete_turns=1 .* usage_status=partial$/);
});

test('/quit exits without contacting the model', async () => {
  const result = await runCli(['-i'], '/quit\nIgnored\n');
  assert.deepEqual(result, { status: 0, stdout: '', stderr: '' });
});

test('a single task prints text before the response completes without reading stdin', async (t) => {
  // Withhold the last delta until the CLI displays the first one.
  const { promise: firstDeltaPrinted, resolve: releaseLastDelta } = Promise.withResolvers();
  const { baseURL, requests } = await mockResponses(t, { beforeLastDelta: () => firstDeltaPrinted });
  const result = await runCli(['Do', 'this task'], 'Ignored\n', baseURL, (stdout) => {
    if (stdout.includes('Reply ')) releaseLastDelta();
  }).finally(releaseLastDelta);

  assert.deepEqual(result, { status: 0, stdout: 'Reply 1\n', stderr: '' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].stream, true);
  assert.equal(requests[0].input[0].content, 'Do this task');
});

for (const { name, diff, missing, expected, output } of [
  {
    name: 'applies multiple hunks and keeps surrounding lines',
    diff: '@@\n before\n-old\n+new\n@@\n middle\n-remove\n after',
    expected: 'before\r\nnew\r\nmiddle\r\nafter\r\n',
    output: /^Patched:/,
  },
  {
    name: 'leaves the file unchanged after a later hunk fails',
    diff: '@@\n-old\n+new\n@@\n-stale\n+changed',
    output: /^Patch failed: Invalid Context/,
  },
  {
    name: 'rejects malformed input instead of applying a partial patch',
    diff: '@@\n-old\n+new\n*** End Patch\nignored',
    output: /^Patch failed: Expected a headerless V4A diff/,
  },
  {
    name: 'does not create a missing file',
    diff: '@@\n+new',
    missing: true,
    output: /^Patch failed:.*ENOENT/,
  },
]) {
  test(`apply_patch ${name}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'steve-ai-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'sample.txt');
    const original = 'before\r\nold\r\nmiddle\r\nremove\r\nafter\r\n';
    if (!missing) await writeFile(path, original);

    const { baseURL, requests } = await mockResponses(t, {
      toolCall: functionCall('apply_patch', { path, diff }),
    });
    const result = await runCli(['Patch the sample file'], '', baseURL);

    assert.deepEqual(result, { status: 0, stdout: 'Reply 2\n', stderr: `PATCH ${path}\n` });
    assert.ok(requests[0].tools.some(({ name }) => name === 'apply_patch'));
    const toolOutput = requests[1].input.find(({ type }) => type === 'function_call_output');
    assert.equal(toolOutput.call_id, 'call_apply_patch');
    assert.match(toolOutput.output, output);
    if (missing) {
      await assert.rejects(readFile(path), { code: 'ENOENT' });
    } else {
      assert.equal(await readFile(path, 'utf8'), expected ?? original);
    }
  });
}

test('serializes concurrent patches to the same file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'steve-ai-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'sample.txt');
  await writeFile(path, 'first\nsecond\n');
  const { baseURL, requests } = await mockResponses(t, {
    toolCalls: [[
      functionCall('apply_patch', { path, diff: '@@\n-first\n+updated first' }, 'first_patch'),
      functionCall('apply_patch', { path, diff: '@@\n-second\n+updated second' }, 'second_patch'),
    ]],
  });

  const result = await runCli(['Patch both lines'], '', baseURL);

  assert.deepEqual(result, {
    status: 0,
    stdout: 'Reply 2\n',
    stderr: `PATCH ${path}\nPATCH ${path}\n`,
  });
  const outputs = requests[1].input.filter(({ type }) => type === 'function_call_output');
  assert.equal(outputs.length, 2);
  assert.ok(outputs.every(({ output }) => output.startsWith('Patched:')));
  assert.equal(await readFile(path, 'utf8'), 'updated first\nupdated second\n');
});

for (const operation of ['READ', 'WRITE']) {
  test(`reports ${operation} with the filename on stderr`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'steve-ai-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'sample file.txt');
    const content = 'This file content is not a progress message.';
    if (operation === 'READ') await writeFile(path, content);
    const { baseURL, requests } = await mockResponses(t, {
      toolCall: operation === 'READ' ? functionCall('read_file', { path })
        : functionCall('write_file', { path, content }),
    });
    const result = await runCli(['Work with the sample file'], '', baseURL);

    assert.deepEqual(result, { status: 0, stdout: 'Reply 2\n', stderr: `${operation} ${path}\n` });
    const toolOutput = requests[1].input.find(({ type }) => type === 'function_call_output');
    assert.equal(toolOutput.output, operation === 'READ' ? content : `Written: ${path}`);
    assert.equal(await readFile(path, 'utf8'), content);
  });
}

test('verbose mode also reports file operation outcomes and durations', async (t) => {
  const { baseURL } = await mockResponses(t, {
    toolCall: functionCall('read_file', { path: entryPoint }),
  });
  const { status, stdout, stderr } = await runCli(['-v', 'Read the CLI source'], '', baseURL);

  assert.equal(status, 0);
  assert.equal(stdout, 'Reply 2\n');
  const activity = `READ ${entryPoint}\nREAD ${entryPoint} — OK `;
  assert.equal(stderr.slice(0, activity.length), activity);
  assert.match(stderr.slice(activity.length), /^\(\d+ ms\)\n$/);
});

test('interactive mode shows concise activity and command output on stderr', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'steve-ai-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'sample.txt');
  const { baseURL } = await mockResponses(t, {
    toolCalls: [
      functionCall('write_file', { path, content: 'before\n' }),
      functionCall('read_file', { path }),
      functionCall('apply_patch', { path, diff: '@@\n-before\n+after' }),
      functionCall('execute_command', { command: 'echo done' }),
    ],
  });
  const result = await runCli(['-i'], 'Edit the sample file\n/exit\n', baseURL);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Reply 5\n');
  const activity = `WRITE ${path}\nREAD ${path}\nPATCH ${path}\nEXEC  echo done\ndone${shellEol}`;
  assert.equal(result.stderr.slice(0, activity.length), activity);
  assert.match(result.stderr.slice(activity.length), /^EXEC  echo done — exit 0 \(\d+ ms\)\n$/);
  assert.equal(await readFile(path, 'utf8'), 'after\n');
});

for (const { name, command, summary, preview, stdout } of [
  {
    name: 'shows a short command as-is',
    command: 'echo hello',
    preview: 'echo hello',
    stdout: `hello${shellEol}`,
  },
  {
    name: 'keeps short commands visible even if a summary is supplied',
    command: 'echo hello',
    summary: 'say hello',
    preview: 'echo hello',
    stdout: `hello${shellEol}`,
  },
  {
    name: 'uses a summary for a multiline script',
    command: 'echo first\necho second',
    summary: 'custom shell script',
    preview: 'custom shell script',
    stdout: `first${shellEol}second${shellEol}`,
  },
  {
    name: 'falls back to the first line of a multiline command',
    command: 'echo first\necho second',
    summary: null,
    preview: 'echo first…',
    stdout: `first${shellEol}second${shellEol}`,
  },
  {
    name: 'truncates a long single-line command',
    command: `echo ${'x'.repeat(200)}`,
    preview: `echo ${'x'.repeat(68)}…`,
    stdout: `${'x'.repeat(200)}${shellEol}`,
  },
]) {
  test(`EXEC ${name}`, async (t) => {
    const { baseURL, requests } = await mockResponses(t, {
      toolCall: functionCall('execute_command', { command, summary }),
    });
    const result = await runCli(['Run the command'], '', baseURL);

    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'Reply 2\n');
    const activity = `EXEC  ${preview}\n${stdout}EXEC  ${preview} — exit 0 `;
    assert.equal(result.stderr.slice(0, activity.length), activity);
    assert.match(result.stderr.slice(activity.length), /^\(\d+ ms\)\n$/);
    const toolOutput = requests[1].input.find(({ type }) => type === 'function_call_output');
    assert.deepEqual(JSON.parse(toolOutput.output), { exitCode: 0, stdout, stderr: '' });
  });
}


test('streams both output channels before exit and returns them separately to the agent', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'steve-ai-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, 'stream.cjs');
  const gate = `${script}.continue`;
  await writeFile(script, `
    const { existsSync } = require('node:fs');
    process.stdout.write('first stdout\\n');
    process.stderr.write('first stderr\\n');
    const timer = setInterval(() => {
      if (!existsSync(__filename + '.continue')) return;
      clearInterval(timer);
      process.stdout.write('last stdout');
      process.stderr.write('last stderr');
    }, 10);
  `);
  const { baseURL, requests } = await mockResponses(t, {
    toolCall: functionCall('execute_command', {
      command: `"${process.execPath}" "${script}"`,
      timeoutMs: 2500,
    }),
  });
  let observed = false;
  const result = await runCli(['Run the script'], '', baseURL, undefined, (stderr) => {
    // The command cannot finish until the CLI has actually displayed both chunks.
    if (!observed && stderr.includes('first stdout\n') && stderr.includes('first stderr\n')) {
      observed = true;
      writeFileSync(gate, '');
    }
  });

  assert.equal(observed, true);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Reply 2\n');
  assert.match(result.stderr, /last stdout/);
  assert.match(result.stderr, /last stderr/);
  assert.match(result.stderr, /\nEXEC  .* — exit 0 \(\d+ ms\)\n$/);
  const toolOutput = requests[1].input.find(({ type }) => type === 'function_call_output');
  assert.deepEqual(JSON.parse(toolOutput.output), {
    exitCode: 0,
    stdout: 'first stdout\nlast stdout',
    stderr: 'first stderr\nlast stderr',
  });
});

test('reports nonzero command exit status and duration without changing stdout', async (t) => {
  const { baseURL, requests } = await mockResponses(t, {
    toolCall: functionCall('execute_command', { command: 'exit 7' }),
  });
  const { status, stdout, stderr } = await runCli(['Run the command'], '', baseURL);

  assert.equal(status, 0);
  assert.equal(stdout, 'Reply 2\n');
  assert.match(stderr, /^EXEC  exit 7\nEXEC  exit 7 — exit 7 \(\d+ ms\)\n$/);
  const toolOutput = requests[1].input.find(({ type }) => type === 'function_call_output');
  assert.deepEqual(JSON.parse(toolOutput.output), { exitCode: 7, stdout: '', stderr: '' });
});

test('a command timeout preserves partial output and lets the agent continue', { skip: process.platform === 'win32' }, async (t) => {
  const { baseURL, requests } = await mockResponses(t, {
    toolCall: functionCall('execute_command', { command: 'echo started; sleep 30', timeoutMs: 250 }),
  });
  const { status, stdout, stderr } = await runCli(['Run the command'], '', baseURL);

  assert.equal(status, 0);
  assert.equal(stdout, 'Reply 2\n');
  assert.match(stderr, /\nstarted\nEXEC  .* — exit 124: Command timed out after 250 ms \(\d+ ms\)\n$/);
  const toolOutput = requests[1].input.find(({ type }) => type === 'function_call_output');
  const result = JSON.parse(toolOutput.output);
  assert.equal(result.exitCode, 124);
  assert.equal(result.stdout, 'started\n');
  assert.equal(result.error, 'Command timed out after 250 ms');
});

for (const { signal, status, args, input, mode } of [
  { signal: 'SIGINT', status: 130, args: ['Run the command'], input: '', mode: 'single-task' },
  {
    signal: 'SIGINT', status: 130, args: ['-i'], mode: 'interactive',
    input: (stdin) => stdin.write('Run the command\nDo not run this turn\n'),
  },
  { signal: 'SIGTERM', status: 143, args: ['-i'], input: 'Run the command\n', mode: 'interactive' },
]) {
  test(`${signal} stops the CLI and its running command in ${mode} mode`, { skip: process.platform === 'win32' }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'steve-ai-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const leaked = join(directory, 'leaked');
    const command = `(echo 'child ready'; sleep 1; touch '${leaked}'; sleep 30) &\nwait`;
    const { baseURL, requests } = await mockResponses(t, {
      toolCall: functionCall('execute_command', { command, summary: 'test child' }),
    });
    let sent = false;
    const result = await runCli(args, input, baseURL, undefined, (stderr, child) => {
      if (!sent && stderr.includes('child ready\n')) sent = child.kill(signal);
    });

    assert.equal(sent, true);
    assert.equal(result.status, status);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^EXEC  test child\nchild ready\nEXEC  test child — exit 130: Command interrupted \(\d+ ms\)\n$/);
    assert.equal(requests.length, 1);
    await delay(1100);
    assert.equal(existsSync(leaked), false);
  });
}


test('SIGINT cancels a response that is still streaming', { skip: process.platform === 'win32' }, async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { baseURL } = await mockResponses(t, { beforeLastDelta: () => promise });
  const result = await runCli(['Wait for the model'], '', baseURL, (stdout, child) => {
    if (stdout === 'Reply ') child.kill('SIGINT');
  }, undefined, true).finally(resolve);

  assert.equal(result.status, 130);
  assert.equal(result.stdout, 'Reply \n');
  assert.match(result.stderr, /^Usage — model=gpt-4\.1 .* status=incomplete usage_status=partial\n$/);
});
