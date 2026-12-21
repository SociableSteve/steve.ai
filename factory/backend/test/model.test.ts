import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAIAgentExecutor } from '../src/agent.ts';
import { OpenAIEngineeringExecutor } from '../src/engineering.ts';
import { DEFAULT_AGENT_MODEL, resolveAgentModel } from '../src/model.ts';
import { OpenAIQAExecutor } from '../src/qa.ts';

test('all current agent roles use the shared gpt-6-luna default without an override', () => {
  assert.equal(DEFAULT_AGENT_MODEL, 'gpt-6-luna');
  assert.equal(new OpenAIAgentExecutor().model, DEFAULT_AGENT_MODEL);
  assert.equal(new OpenAIEngineeringExecutor().model, DEFAULT_AGENT_MODEL);
  assert.equal(new OpenAIQAExecutor().model, DEFAULT_AGENT_MODEL);
  // A future role using the shared resolver inherits the default automatically.
  assert.equal(resolveAgentModel(), DEFAULT_AGENT_MODEL);
});

test('role-specific and deployment model overrides take precedence over the shared default', () => {
  assert.equal(new OpenAIAgentExecutor('owner-custom').model, 'owner-custom');
  assert.equal(new OpenAIEngineeringExecutor('engineering-custom').model, 'engineering-custom');
  assert.equal(new OpenAIQAExecutor('qa-custom').model, 'qa-custom');
  assert.equal(resolveAgentModel('deployment-custom'), 'deployment-custom');
});

test('missing or blank model configuration resolves to the shared default', () => {
  assert.equal(resolveAgentModel(undefined), 'gpt-6-luna');
  assert.equal(resolveAgentModel('  '), 'gpt-6-luna');
});
