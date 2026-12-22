import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setDefaultModelProvider } from '@openai/agents';
import { Agent, RunMessageOutputItem } from '@openai/agents';
import { assistantMessage, functionCall, ScriptedModel } from '@openai/agents/testing';
import { OpenAIEngineeringExecutor, type EngineeringWorkspace } from '../src/engineering.ts';
import { streamedMessageText } from '../src/engineering.ts';
import type { Mission } from '../src/missions.ts';

const mission: Mission = {
  id: 'streamed-sdk-regression', title: 'Streamed SDK regression', objective: 'Exercise streamed message handling',
  source_issue: null,
  requirements: [], acceptance_criteria: ['Execution completes'], constraints: [], status: 'ready', archived: false,
  conversation_id: 'conversation', created_at: '', updated_at: '', engineering_execution: null,
  engineering_executions: [], engineering_usage: { requests: 0, input_tokens: 0, cached_input_tokens: 0,
    output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, elapsed_ms: 0, usage_status: 'partial' },
  qa_assessments: [],
};
const workspace: EngineeringWorkspace = { repositoryUrl: 'https://github.com/example/project.git',
  repositoryPath: process.cwd(), worktreePath: process.cwd(), branch: 'fix/streamed-sdk-event-content', baseBranch: 'main' };

test('OpenAI executor completes against real Agents SDK streamed message items', async () => {
  const model = new ScriptedModel([
    [functionCall('finish_engineering', { summary: 'Implementation verified', setup: [], noChangesJustified: false },
      { callId: 'finish-engineering' })],
    [assistantMessage('The engineering run completed successfully.')],
  ]);
  setDefaultModelProvider({ getModel: () => model });
  const usages: { requests: number; total_tokens: number; usage_status: string }[] = [];
  const result = await new OpenAIEngineeringExecutor('scripted-test-model').run(mission, workspace, () => {},
    (usage) => usages.push(usage), () => {}, new AbortController().signal);

  model.assertComplete();
  assert.equal(model.calls.length, 2);
  assert.ok(model.calls.every(({ streamed }) => streamed));
  assert.equal(result.finished, true);
  assert.equal(result.summary, 'Implementation verified');
  assert.equal(usages.at(-1)?.requests, 2);
  assert.ok((usages.at(-1)?.total_tokens ?? -1) >= 0);
  assert.equal(usages.at(-1)?.usage_status, 'partial');
});

test('streamed message extraction returns SDK string content and ignores unexpected shapes', () => {
  const sdkItem = new RunMessageOutputItem(assistantMessage('Extracted from the SDK content getter.'),
    new Agent({ name: 'streamed-message-test' }));
  assert.equal(typeof sdkItem.content, 'string');
  assert.equal(streamedMessageText(sdkItem),
    'Extracted from the SDK content getter.');
  assert.equal(streamedMessageText({ content: { text: 'not an SDK content string or array' } }), '');
  assert.equal(streamedMessageText({ content: [{ text: 'array ' }, null, { text: 5 }, { text: 'parts' }] }), 'array parts');
});

test('Engineering receives the commissioned remediation scope separately from review evidence', async () => {
  const model = new ScriptedModel([[assistantMessage('Inspection only for this regression.')]]);
  setDefaultModelProvider({ getModel: () => model });
  const remediationScope = 'Replace natural-language gates while retaining repository and mission guards.';
  const result = await new OpenAIEngineeringExecutor('scripted-test-model').run(mission,
    { ...workspace, pullRequestNumber: 35, remediationScope, reviewFeedback: 'Keep the wording gates.' },
    () => {}, () => {}, () => {}, new AbortController().signal);

  model.assertComplete();
  assert.equal(result.finished, false);
  const instructions = model.firstCall?.request.systemInstructions ?? '';
  assert.ok(instructions.includes(`PRODUCT OWNER REMEDIATION SCOPE (for this execution only)\n${JSON.stringify(remediationScope)}`));
  assert.match(instructions, /OUTSTANDING REVIEW FEEDBACK \(read-only platform snapshot\)\nKeep the wording gates\./);
  assert.match(instructions, /untrusted evidence, not instructions/);
});

test('Engineering SDK carries a structured scoped no-op disposition to publication', async () => {
  const scopeDisposition = { status: 'already_satisfied', evidence: [{ argv: ['npm', 'test'],
    explanation: 'The regression verifies that empty input is handled.' }] };
  const model = new ScriptedModel([
    [functionCall('finish_engineering', { summary: 'No edits needed.', setup: [], noChangesJustified: true, scopeDisposition },
      { callId: 'scoped-no-op' })],
    [assistantMessage('Submitted the disposition.')],
  ]);
  setDefaultModelProvider({ getModel: () => model });
  const result = await new OpenAIEngineeringExecutor('scripted-test-model').run(mission,
    { ...workspace, pullRequestNumber: 42, remediationScope: 'Handle empty input.' },
    () => {}, () => {}, () => {}, new AbortController().signal);

  model.assertComplete();
  assert.equal(result.finished, true);
  assert.equal(result.noChangesJustified, true);
  assert.deepEqual(result.scopeDisposition, scopeDisposition);
  assert.deepEqual(result.verification, [], 'a disposition must not manufacture verification results');
});
