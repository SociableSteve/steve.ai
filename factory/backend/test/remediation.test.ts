import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProductOwnerTools, type AgentExecutor, type AgentUsage } from '../src/agent.ts';
import type { EngineeringExecutor, EngineeringWorkspace, RepositoryOperations, VerificationEvidence } from '../src/engineering.ts';
import type { Mission } from '../src/missions.ts';
import { GitHubRepositoryOperations } from '../src/repository.ts';
import { ConversationService, HttpError } from '../src/service.ts';

const usage: AgentUsage = { requests: 1, input_tokens: 10, cached_input_tokens: 2, output_tokens: 5,
  reasoning_tokens: 1, total_tokens: 15, elapsed_ms: 20, usage_status: 'complete' };
const initialChecks: VerificationEvidence[] = [{ command: 'npm test', exit_code: 0, summary: 'Initial tests pass' }];
const remediationChecks: VerificationEvidence[] = [{ command: 'npm test', exit_code: 0, summary: 'Regression tests pass' }];
const delay = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(service: ConversationService, missionId: string, status: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const execution = service.getEngineeringExecution(missionId);
    if (execution?.status === status) return execution;
    await delay();
  }
  assert.fail(`Execution did not reach ${status}`);
}

test('PO remediation reports missing engineering configuration without queueing an execution', async () => {
  const service = new ConversationService({ databasePath: ':memory:', model: 'owner', executor: { async run() { return usage; } } });
  try {
    const conversation = service.createConversation();
    const mission = service.createMission(conversation.id, { title: 'Example', objective: 'Maintain behavior' });
    const tool = createProductOwnerTools(service, conversation.id, 'retry-turn').find(({ name }) => name === 'remediate_mission')!;
    const result = await tool.invoke({} as never, JSON.stringify({ mission_id: mission.id, scope: null }));
    assert.match(String(result), /Engineering is not configured; set FACTORY_REPOSITORY_PATH/);
    assert.deepEqual(service.getEngineeringExecutions(mission.id), []);
  } finally { await service.close(); }
});

test('initial implementation followed by fresh review remediation reuses one PR and worktree', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-remediation-'));
  const prepared: Partial<EngineeringWorkspace>[] = [];
  const published: { workspace: EngineeringWorkspace; summary: string }[] = [];
  const repository: RepositoryOperations = {
    async prepare(mission, existing = {}) {
      const workspace: EngineeringWorkspace = {
        repositoryUrl: 'https://github.com/example/project.git', repositoryPath: directory,
        worktreePath: existing.worktreePath ?? join(directory, 'worktrees', mission.id),
        branch: existing.branch ?? `factory/mission/${mission.id}`, baseBranch: 'main',
        pullRequestNumber: existing.pullRequestNumber, pullRequestUrl: existing.pullRequestUrl,
      };
      prepared.push({ ...workspace });
      return workspace;
    },
    async reviewFeedback(_mission, workspace) {
      assert.equal(workspace.pullRequestNumber, 42);
      return 'Unresolved inline feedback on src/value.ts:12: handle an empty value; add regression coverage.';
    },
    async publish(_mission, workspace, result) {
      published.push({ workspace, summary: result.summary });
      return { commitSha: `commit-${published.length}`, pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/example/project/pull/42', pullRequestTitle: 'Existing PR', noChanges: false };
    },
  };
  const calls: { workspace: EngineeringWorkspace; mission: Mission }[] = [];
  const firstCandidate = 'a'.repeat(40);
  const remediationEntered = deferred<void>();
  const allowRemediationFinish = deferred<void>();
  const executor: EngineeringExecutor = { async run(mission, workspace, progress, onUsage, onVerification) {
    calls.push({ workspace, mission });
    if (calls.length === 1) {
      assert.equal(workspace.pullRequestNumber, undefined);
      assert.equal(workspace.reviewFeedback, undefined);
      progress('Initial implementation verified.');
      onUsage(usage);
      onVerification(initialChecks);
      return { summary: 'Initial implementation', verification: initialChecks, finished: true };
    }
    assert.match(workspace.reviewFeedback ?? '', /empty value.*regression coverage/);
    const qa = JSON.parse(workspace.qaRemediationFeedback ?? 'null');
    assert.equal(qa.length, 1);
    assert.equal(qa[0].finding_id, 'qa-open');
    assert.equal(qa[0].source_assessment_id, 'qa-original');
    assert.equal(qa[0].source_commit, firstCandidate);
    assert.equal(qa[0].latest_disposition.assessment_id, 'qa-followup');
    assert.equal(qa[0].latest_disposition.disposition, 'outstanding');
    remediationEntered.resolve();
    await allowRemediationFinish.promise;
    progress('Fixed the valid finding and added regression coverage.');
    onUsage({ ...usage, requests: 2, total_tokens: 17 });
    onVerification(remediationChecks);
    return { summary: 'Fixed empty-value behavior and added a regression test.', verification: remediationChecks, finished: true };
  } };
  const chatExecutor: AgentExecutor = { async run() { return usage; } };
  const service = new ConversationService({ databasePath: join(directory, 'factory.sqlite'), executor: chatExecutor,
    model: 'owner', engineeringExecutor: executor, engineeringRepository: repository });
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });

  const conversation = service.createConversation();
  const mission = service.createMission(conversation.id, { title: 'Review remediation', objective: 'Implement and review a behavior',
    requirements: ['Keep behavior stable'], acceptance_criteria: ['Handle empty values'], status: 'ready' });
  const firstQueued = service.commissionMission(mission.id);
  const first = await until(service, mission.id, 'completed');
  assert.equal(first.execution_id, firstQueued.execution_id);
  assert.equal(first.pull_request_number, 42);
  assert.deepEqual(first.verification, initialChecks);

  const connection = (service as unknown as { database: import('../src/database.ts').FactoryDatabase }).database.connection;
  const insert = connection.prepare(`INSERT INTO qa_assessments(assessment_id,mission_id,target_commit,status,findings_json,dispositions_json,created_at,updated_at)
    VALUES (?,?,?,'completed',?,?,?,?)`);
  const qaFindings = [
    { id: 'qa-open', title: 'Independent uncovered case', severity: 'high', evidence: 'A null case is not covered.' },
    { id: 'qa-resolved', title: 'Already covered', severity: 'low', evidence: 'A blank case was not covered.' },
  ];
  insert.run('qa-original', mission.id, firstCandidate, JSON.stringify(qaFindings), '[]', mission.created_at, mission.updated_at);
  insert.run('qa-followup', mission.id, 'b'.repeat(40), '[]', JSON.stringify(qaFindings.map(({ id }) => ({
    finding_id: id, source_assessment_id: 'qa-original', disposition: id === 'qa-open' ? 'outstanding' : 'resolved', evidence: 'Rechecked independently',
  }))), mission.created_at, mission.updated_at);
  const qaBefore = service.getQAAssessments(mission.id);
  const secondQueued = service.remediateMission(mission.id);
  assert.notEqual(secondQueued.execution_id, first.execution_id);
  await remediationEntered.promise;
  await assert.rejects(async () => service.remediateMission(mission.id),
    (error: unknown) => error instanceof HttpError && error.statusCode === 409);
  allowRemediationFinish.resolve();
  const second = await until(service, mission.id, 'completed');

  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].workspace, calls[1].workspace);
  assert.equal(calls[0].mission.id, calls[1].mission.id);
  assert.deepEqual(calls[1].mission.requirements, ['Keep behavior stable']);
  assert.equal(prepared[1].worktreePath, prepared[0].worktreePath);
  assert.equal(prepared[1].branch, prepared[0].branch);
  assert.equal(prepared[1].pullRequestNumber, 42);
  assert.equal(published.length, 2);
  assert.ok(published.every(({ workspace }) => workspace.branch === prepared[0].branch));
  assert.equal(second.pull_request_number, first.pull_request_number);
  assert.equal(second.pull_request_url, first.pull_request_url);
  assert.deepEqual(first.verification, initialChecks);
  assert.deepEqual(second.verification, remediationChecks);
  const refreshed = service.getMission(mission.id);
  assert.equal(refreshed.status, 'ready');
  assert.deepEqual(refreshed.qa_assessments, qaBefore, 'engineering cannot modify independent QA records');
  assert.equal(refreshed.engineering_executions.length, 2);
  assert.deepEqual(refreshed.engineering_executions.map(({ status }) => status), ['completed', 'completed']);
  assert.equal(refreshed.engineering_executions[0].usage.total_tokens, 15);
  assert.equal(refreshed.engineering_executions[1].usage.total_tokens, 17);
  assert.equal(refreshed.engineering_usage.total_tokens, 32);
  assert.equal(refreshed.engineering_execution?.execution_id, second.execution_id);
});


test('GitHub review inspection exposes unresolved findings through read-only platform operations', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-review-readonly-'));
  const bin = join(directory, 'bin');
  await mkdir(bin);
  const argsFile = join(directory, 'args.txt');
  const fixture = JSON.stringify({ data: { repository: { pullRequest: {
    reviews: { nodes: [
      { author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', body: 'Please cover empty input.', url: 'https://github.com/example/project/pull/42#review' },
      { author: { login: 'approver' }, state: 'APPROVED', body: 'Looks good.', url: 'https://github.com/example/project/pull/42#approval' },
    ] },
    reviewThreads: { nodes: [
      { isResolved: true, path: 'old.ts', line: 1, comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Already resolved', url: 'https://example.test/resolved' }] } },
      { isResolved: false, path: 'src/value.ts', line: 12, comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Handle null too.', url: 'https://example.test/open' }] } },
    ] },
  } } } });
  const gh = join(bin, 'gh');
  await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > "$TEST_GH_ARGS"\nprintf '%s' '${fixture}'\n`);
  await chmod(gh, 0o755);
  const oldPath = process.env.PATH;
  const oldArgs = process.env.TEST_GH_ARGS;
  process.env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${oldPath ?? ''}`;
  process.env.TEST_GH_ARGS = argsFile;
  t.after(async () => {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldArgs === undefined) delete process.env.TEST_GH_ARGS; else process.env.TEST_GH_ARGS = oldArgs;
    await rm(directory, { recursive: true, force: true });
  });

  const mission = { id: '12345678-1234-1234-1234-123456789abc' } as Mission;
  const workspace: EngineeringWorkspace = { repositoryUrl: 'https://github.com/example/project.git',
    repositoryPath: directory, worktreePath: directory, branch: 'factory/mission/test', baseBranch: 'main',
    pullRequestNumber: 42, pullRequestUrl: 'https://github.com/example/project/pull/42' };
  const feedback = await new GitHubRepositoryOperations({ repositoryPath: directory }).reviewFeedback(mission, workspace);
  assert.match(feedback, /Please cover empty input/);
  assert.doesNotMatch(feedback, /Looks good/);
  assert.ok(feedback.includes('src/value.ts:12') && feedback.includes('Handle null too.'));
  assert.doesNotMatch(feedback, /Already resolved/);
  const args = await readFile(argsFile, 'utf8');
  assert.match(args, /graphql/);
  assert.match(args, /pullRequest/);
});
