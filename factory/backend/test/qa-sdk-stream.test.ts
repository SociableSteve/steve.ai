import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setDefaultModelProvider, Usage } from '@openai/agents';
import { assistantMessage, functionCall, modelResponder, ScriptedModel } from '@openai/agents/testing';
import type { AgentUsage } from '../src/agent.ts';
import type { VerificationEvidence } from '../src/engineering.ts';
import type { Mission } from '../src/missions.ts';
import { OpenAIQAExecutor } from '../src/qa.ts';

const mission: Mission = { id: 'sdk-qa', title: 'Independent SDK assessment', objective: 'Verify the original candidate',
  source_issue: null,
  requirements: ['Read candidate source'], acceptance_criteria: ['Record verification'], constraints: ['Read only'],
  status: 'ready', archived: false, conversation_id: 'owner-conversation', created_at: '', updated_at: '',
  engineering_execution: null, engineering_executions: [], qa_assessments: [],
  engineering_usage: { requests: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_tokens: 0,
    total_tokens: 0, elapsed_ms: 0, usage_status: 'partial' },
};
const commit = 'a'.repeat(40);
mission.engineering_executions.push({
  execution_id: 'engineering-attempt', mission_id: mission.id, status: 'completed', model: 'engineering-model',
  progress: [{ at: '', message: 'ENGINEERING_PRIVATE_HISTORY' }], verification: [], attempt_history: [],
  usage: mission.engineering_usage, attempt_usage: mission.engineering_usage, repository_url: null, branch: null,
  worktree_path: null, commit_sha: commit, pull_request_number: null, pull_request_url: null, pull_request_title: null,
  error: null, attempt: 1, created_at: '', updated_at: '', started_at: null, completed_at: null,
});
const rawUsage = { input_tokens: 10, output_tokens: 5, total_tokens: 15,
  input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1 } };
const streamed = (output: (ReturnType<typeof functionCall> | ReturnType<typeof assistantMessage>)[]) => ({
  output, rawUsage, usage: new Usage({ requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
});
const call = (name: string, args: Record<string, unknown>) => functionCall(name, args, { callId: name });
const noop = () => {};

async function candidateFixture(t: TestContext) {
  const worktreePath = await mkdtemp(join(tmpdir(), 'factory-qa-sdk-'));
  t.after(() => rm(worktreePath, { recursive: true, force: true }));
  await writeFile(join(worktreePath, 'source.txt'), 'immutable fixture');
  return { worktreePath, commitSha: commit };
}

test('production QA SDK streams tool results, records structured evidence and exposes only assurance tools', async (t) => {
  const candidate = await candidateFixture(t);
  const model = new ScriptedModel([
    modelResponder(({ request }) => {
      const input = JSON.stringify(request.input);
      assert.match(input, /\ba{40}\b/);
      assert.doesNotMatch(input, /ENGINEERING_PRIVATE_HISTORY|owner-conversation/);
      assert.match(request.systemInstructions ?? '', /Verify the original candidate/);
      assert.doesNotMatch(request.systemInstructions ?? '', /ENGINEERING_PRIVATE_HISTORY|owner-conversation/);
      assert.deepEqual(request.tools.map(({ name }) => name).sort(), ['discover_candidate_files', 'read_candidate_file',
        'record_qa_assessment', 'report_qa_progress', 'verify_candidate']);
      return streamed([call('discover_candidate_files', { directory: '.' })]);
    }),
    modelResponder(({ request }) => {
      assert.match(JSON.stringify(request.input), /source\.txt/);
      return streamed([call('read_candidate_file', { path: 'source.txt' })]);
    }),
    modelResponder(({ request }) => {
      assert.match(JSON.stringify(request.input), /immutable fixture/);
      return streamed([call('verify_candidate', { argv: ['npm', 'test'] })]);
    }),
    modelResponder(({ request }) => {
      assert.match(JSON.stringify(request.input), /independent fixture check passed/);
      return streamed([call('record_qa_assessment', { readiness: 'ready', summary: 'Structured QA result',
        findings: [], dispositions: [], criterion_evidence: [mission.objective, ...mission.requirements, ...mission.acceptance_criteria]
          .map((criterion) => ({ criterion, evidence: 'Inspected source.txt and ran npm test.' })) })]);
    }),
    streamed([assistantMessage('Assessment recorded.')]),
  ]);
  setDefaultModelProvider({ getModel: () => model });
  const usages: AgentUsage[] = [], evidence: VerificationEvidence[] = [];
  const executor = new OpenAIQAExecutor('scripted-qa-model', 10, async (argv, options) => {
    assert.deepEqual(argv, ['npm', 'test']);
    assert.equal(options.network, false);
    assert.equal(await readFile(join(options.cwd, 'source.txt'), 'utf8'), 'immutable fixture');
    return { exitCode: 0, stdout: 'independent fixture check passed', stderr: '' };
  });
  const result = await executor.run(mission, candidate, [], noop, (usage) => usages.push(usage),
    (items) => evidence.push(...items), new AbortController().signal);
  model.assertComplete();
  assert.ok(model.calls.every(({ streamed }) => streamed));
  assert.equal(result.summary, 'Structured QA result');
  assert.equal(result.criterion_evidence.length, 3);
  assert.deepEqual(evidence.map(({ exit_code }) => exit_code), [0]);
  const { elapsed_ms, ...usage } = usages.at(-1)!;
  assert.ok(elapsed_ms >= 0);
  assert.deepEqual(usage, { requests: 5, input_tokens: 50, output_tokens: 25, total_tokens: 75,
    cached_input_tokens: 10, reasoning_tokens: 5, usage_status: 'complete' });
});

test('production QA SDK cancellation drains an in-flight tool before removing the snapshot and cache', async (t) => {
  const candidate = await candidateFixture(t);
  const controller = new AbortController();
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let workspace = '', cache = '';
  const model = new ScriptedModel([streamed([call('verify_candidate', { argv: ['npm', 'test'] })])]);
  setDefaultModelProvider({ getModel: () => model });
  const usages: AgentUsage[] = [];
  const executor = new OpenAIQAExecutor('scripted-qa-model', 10, async (_, options) => {
    workspace = options.cwd;
    cache = options.npmCachePath!;
    assert.equal(options.signal, controller.signal);
    started();
    await blocked;
    return { exitCode: 130, stdout: '', stderr: '' };
  });
  const run = executor.run(mission, candidate, [], noop, (usage) => usages.push(usage), noop, controller.signal);
  const settled = run.then(() => undefined, (error: unknown) => error);
  try {
    await Promise.race([entered, settled.then((error) => { throw new Error('QA ended before entering the tool', { cause: error }); })]);
    controller.abort(new Error('cancel scripted QA'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await readFile(join(workspace, 'source.txt'), 'utf8'), 'immutable fixture');
    assert.ok((await stat(cache)).isDirectory());
  } finally {
    release();
    const error = await settled;
    assert.ok(error instanceof Error);
  }
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  await assert.rejects(stat(cache), { code: 'ENOENT' });
  assert.equal(usages.at(-1)?.usage_status, 'partial');
  assert.equal(usages.at(-1)?.total_tokens, 15);
  assert.equal(usages.at(-1)?.cached_input_tokens, 2);
  assert.equal(usages.at(-1)?.reasoning_tokens, 1);
});

test('production QA SDK rejects an unstructured conclusion and preserves verification and partial usage', async (t) => {
  const candidate = await candidateFixture(t);
  const model = new ScriptedModel([
    streamed([call('verify_candidate', { argv: ['npm', 'test'] })]),
    streamed([assistantMessage('The candidate looks ready.')]),
  ]);
  setDefaultModelProvider({ getModel: () => model });
  const usages: AgentUsage[] = [];
  let evidence: VerificationEvidence[] = [], workspace = '', cache = '';
  const executor = new OpenAIQAExecutor('scripted-qa-model', 10, async (_, options) => {
    workspace = options.cwd;
    cache = options.npmCachePath!;
    assert.equal(await readFile(join(workspace, 'source.txt'), 'utf8'), 'immutable fixture');
    return { exitCode: 0, stdout: 'independent fixture check passed', stderr: '' };
  });
  await assert.rejects(executor.run(mission, candidate, [], noop, (usage) => usages.push(usage),
    (items) => { evidence = items; }, new AbortController().signal), /did not record a structured assessment/);
  model.assertComplete();
  assert.deepEqual(evidence.map(({ exit_code }) => exit_code), [0]);
  const { elapsed_ms, ...usage } = usages.at(-1)!;
  assert.ok(elapsed_ms >= 0);
  assert.deepEqual(usage, { requests: 2, input_tokens: 20, cached_input_tokens: 4, output_tokens: 10,
    reasoning_tokens: 2, total_tokens: 30, usage_status: 'partial' });
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  await assert.rejects(stat(cache), { code: 'ENOENT' });
});
