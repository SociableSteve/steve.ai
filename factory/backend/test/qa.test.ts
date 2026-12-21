import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ConversationService } from '../src/service.ts';
import { createApp } from '../src/app.ts';
import type { AgentUsage } from '../src/agent.ts';
import { usageFromRaw } from '../src/engineering.ts';
import type { Mission, QAAssessment } from '../src/missions.ts';
import { MAX_QA_CANDIDATE_FILE_BYTES, MAX_QA_DISCOVERY_FILES, createBudgetedQACommandRunner, createQADiscoveryBudget, createQAVerificationAttemptBudget, discoverCandidateFiles, provisionVerificationDependencies, qaUsageFromResponses, readCandidateFile, runFreshVerificationCheck, runQACommand, withVerificationWorkspace } from '../src/qa.ts';
import { GitHubRepositoryOperations, isOutsideRootRelativePath } from '../src/repository.ts';
import type { QAExecutor } from '../src/qa.ts';
import type { RepositoryOperations } from '../src/engineering.ts';

const usage: AgentUsage = { requests: 1, input_tokens: 20, cached_input_tokens: 0, output_tokens: 8,
  reasoning_tokens: 2, total_tokens: 28, elapsed_ms: 10, usage_status: 'complete' };
const firstCommit = 'a'.repeat(40), nextCommit = 'b'.repeat(40);
function criterionEvidence(mission: Mission) {
  return [...new Set([mission.objective, ...mission.requirements, ...mission.acceptance_criteria].filter(Boolean))]
    .map((criterion) => ({ criterion, evidence: `Inspected candidate implementation and verification evidence relevant to: ${criterion}` }));
}
let directory = '';
function seedEngineeringCandidate(service: ConversationService, missionId: string, commitSha: string) {
  const database = (service as unknown as { database: { connection: { prepare(sql: string): { run(...values: unknown[]): unknown } } } }).database;
  const timestamp = new Date().toISOString();
  database.connection.prepare(`INSERT INTO engineering_executions(execution_id,mission_id,status,progress_json,usage_json,
    verification_json,attempt,created_at,updated_at,completed_at,commit_sha) VALUES (?,?, 'completed','[]','{}','[]',1,?,?,?,?)`)
    .run(`engineering-${commitSha[0]}-${missionId}`, missionId, timestamp, timestamp, timestamp, commitSha);
}
before(async () => { directory = await mkdtemp(join(tmpdir(), 'factory-qa-')); });
after(async () => { await rm(directory, { recursive: true, force: true }); });

test('missing QA deployment setup does not claim a QA model override is required', async () => {
  const service = new ConversationService({ databasePath: join(directory, 'qa-configuration-error.sqlite'), model: 'owner',
    executor: { async run() { return usage; } } });
  try {
    assert.throws(() => service.commissionQA('unavailable-mission', firstCommit), (error: unknown) => {
      assert.match((error as Error).message, /FACTORY_REPOSITORY_PATH/);
      assert.doesNotMatch((error as Error).message, /FACTORY_QA_MODEL/);
      return true;
    });
  } finally { await service.close(); }
});

function setup(name: string, executor: QAExecutor, repositoryOverride?: RepositoryOperations) {
  const candidates: string[] = [];
  const repository = { async prepareCandidate(id: string, commitSha: string) {
    candidates.push(commitSha); return { worktreePath: join(directory, id), commitSha };
  }, async removeCandidate() {} } as unknown as RepositoryOperations;
  const service = new ConversationService({ databasePath: join(directory, `${name}.sqlite`), model: 'owner',
    executor: { async run() { return usage; } }, engineeringRepository: repositoryOverride ?? repository, qaExecutor: executor });
  const conversation = service.createConversation();
  const mission = service.createMission(conversation.id, { title: 'Assessment mission', objective: 'Inspect delivery',
    requirements: ['Preserve history'], acceptance_criteria: ['Evidence is recorded'], status: 'ready' });
  seedEngineeringCandidate(service, mission.id, firstCommit);
  return { service, mission, candidates };
}

async function waitFor(service: ConversationService, missionId: string, count: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const assessments = service.getMission(missionId).qa_assessments;
    if (assessments.length >= count && assessments[count - 1].status === 'completed') return assessments;
    if (assessments[count - 1]?.status === 'failed') assert.fail(assessments[count - 1].error ?? 'QA failed');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('QA assessment did not complete');
}

function assessor(onCall: (mission: Mission, commit: string, history: QAAssessment[]) => void, fail = false): QAExecutor {
  return { model: 'qa-only-model', async run(mission, candidate, history, progress, onUsage, onVerification) {
    onCall(mission, candidate.commitSha, history);
    progress('Reviewed candidate against original mission'); onUsage(usage);
    onVerification([{ argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'Tests passed' }]);
    if (fail) throw new Error('verification infrastructure unavailable');
    const disposition = history.flatMap(({ findings }) => findings.map(({ id }) => ({ finding_id: id,
      disposition: 'resolved' as const, evidence: 'Rechecked the cited code at this candidate commit; the defect is absent.' })));
    return { readiness: 'ready_with_findings' as const, summary: 'Coverage reviewed independently',
      findings: [{ id: `finding-${candidate.commitSha[0]}`, severity: 'high' as const, title: 'Evidence gap',
        evidence: 'The required history behavior lacks an integration assertion.', requirement: 'Preserve history' }],
      criterion_evidence: criterionEvidence(mission), dispositions: disposition };
  } };
}

test('QA commissioning persists an independent assessment and reassessment without rewriting earlier findings', async (t) => {
  const seen: { mission: Mission; commit: string; previous: QAAssessment[] }[] = [];
  const { service, mission, candidates } = setup('qa-history', assessor((brief, commit, previous) => seen.push({ mission: brief, commit, previous })));
  const { connection } = (service as unknown as { database: import('../src/database.ts').FactoryDatabase }).database;
  const prepared = t.mock.method(connection, 'prepare');
  try {
    const first = service.commissionQA(mission.id, firstCommit);
    assert.equal(first.status, 'queued');
    service.refineMission(mission.id, { objective: 'Changed after commissioning', requirements: ['Different requirement'],
      acceptance_criteria: ['Different acceptance criterion'] });
    const history1 = await waitFor(service, mission.id, 1);
    const frozenFinding = structuredClone(history1[0].findings[0]);
    assert.equal(history1[0].target_commit, firstCommit);
    assert.equal(history1[0].readiness, 'ready_with_findings');
    assert.deepEqual(history1[0].usage, usage);
    assert.deepEqual(history1[0].verification.map((item) => item.exit_code), [0]);
    assert.ok(history1[0].progress.some(({ message }) => message.includes('Reviewed candidate')));
    seedEngineeringCandidate(service, mission.id, nextCommit);
    const second = service.reassessQA(mission.id, nextCommit);
    assert.equal(second.status, 'queued');
    const history2 = await waitFor(service, mission.id, 2);
    assert.deepEqual(history2[0].findings[0], frozenFinding);
    assert.deepEqual(history2[1].prior_finding_dispositions, [{ finding_id: frozenFinding.id, disposition: 'resolved',
      evidence: 'Rechecked the cited code at this candidate commit; the defect is absent.', source_assessment_id: history1[0].assessment_id,
      source_commit: firstCommit, source_finding_title: frozenFinding.title, source_finding_severity: frozenFinding.severity }]);
    assert.equal(history2[1].target_commit, nextCommit);
    assert.throws(() => service.reassessQA(mission.id, firstCommit.toUpperCase()), /older candidate/);
    const thirdCommit = 'c'.repeat(40); seedEngineeringCandidate(service, mission.id, thirdCommit);
    service.reassessQA(mission.id, thirdCommit);
    const history3 = await waitFor(service, mission.id, 3);
    assert.deepEqual(history3[2].prior_finding_dispositions.map(({ finding_id, source_assessment_id, source_commit }) =>
      ({ finding_id, source_assessment_id, source_commit })), [
      { finding_id: frozenFinding.id, source_assessment_id: history1[0].assessment_id, source_commit: firstCommit },
      { finding_id: `finding-${nextCommit[0]}`, source_assessment_id: history2[1].assessment_id, source_commit: nextCommit },
    ]);
    assert.equal(service.getQAAssessments(mission.id).length, 3);
    assert.deepEqual(candidates, [firstCommit, nextCommit, thirdCommit]);
    assert.equal(seen[0].mission.objective, 'Inspect delivery');
    assert.deepEqual(seen[0].mission.requirements, ['Preserve history']);
    assert.deepEqual(seen[0].mission.acceptance_criteria, ['Evidence is recorded']);
    assert.equal(seen[1].previous[0].findings[0].id, frozenFinding.id);
    assert.deepEqual(seen.map(({ mission }) => mission.objective), Array(3).fill('Inspect delivery'));
    const assessmentReads = prepared.mock.calls.map(({ arguments: [sql] }) => sql)
      .filter((sql) => /^SELECT\b[\s\S]+\bFROM qa_assessments\b/i.test(sql));
    assert.ok(assessmentReads.some((sql) => /^SELECT progress_json FROM qa_assessments\b/i.test(sql)));
    assert.ok(assessmentReads.every((sql) => !/^SELECT\s+\*/i.test(sql)), 'QA reads must project only the fields they use');
    assert.equal(assessmentReads.filter((sql) => /\bmission_json\b/.test(sql)).length, 6,
      'only commissioning and starting each of the three attempts reads the frozen brief');
    const rows = connection.prepare('SELECT mission_json FROM qa_assessments WHERE mission_id=? ORDER BY rowid').all(mission.id);
    assert.equal(new Set(rows.map(({ mission_json }) => mission_json)).size, 1);
    const brief = JSON.parse(rows[0].mission_json as string);
    assert.ok(!('qa_assessments' in brief) && !('engineering_executions' in brief) && !('engineering_usage' in brief));
    const mutatedView = service.getQAAssessments(mission.id);
    mutatedView[0].findings[0].title = 'client mutation';
    assert.equal(service.getQAAssessments(mission.id)[0].findings[0].title, frozenFinding.title);
    await service.close();
    const reopened = new ConversationService({ databasePath: join(directory, 'qa-history.sqlite'), model: 'owner', executor: { async run() { return usage; } } });
    try { assert.equal(reopened.getMission(mission.id).qa_assessments.length, 3); }
    finally { await reopened.close(); }
  } finally { await service.close(); }
});

test('QA cannot reassess a skipped older commit after QA is commissioned on a newer candidate', async () => {
  const { service, mission, candidates } = setup('qa-candidate-order', assessor(() => {}));
  // Engineering history, not SHA sort order, determines which candidate is newer.
  const middleCommit = 'f'.repeat(40);
  seedEngineeringCandidate(service, mission.id, middleCommit);
  seedEngineeringCandidate(service, mission.id, nextCommit);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [initial] = await waitFor(service, mission.id, 1);
    const newer = service.reassessQA(mission.id, nextCommit);
    assert.throws(() => service.reassessQA(mission.id, middleCommit), { statusCode: 409, message: /older candidate/ });

    const history = await waitFor(service, mission.id, 2);
    assert.deepEqual(history[0], initial);
    assert.equal(history[1].assessment_id, newer.assessment_id);
    assert.deepEqual(history[1].prior_finding_dispositions.map(({ finding_id, disposition }) => ({ finding_id, disposition })),
      [{ finding_id: initial.findings[0].id, disposition: 'resolved' }]);
    assert.throws(() => service.reassessQA(mission.id, middleCommit.toUpperCase()), { statusCode: 409, message: /older candidate/ });
    assert.deepEqual(service.getQAAssessments(mission.id), history);
    assert.deepEqual(candidates, [firstCommit, nextCommit]);
  } finally { await service.close(); }
});

test('initial QA assessment is transactionally unique and reassessments are not initial runs', async () => {
  const { service, mission } = setup('qa-single-initial', assessor(() => {}));
  try {
    service.commissionQA(mission.id, firstCommit);
    await waitFor(service, mission.id, 1);
    assert.throws(() => service.commissionQA(mission.id, firstCommit), /QA history exists/);
    const connection = (service as unknown as { database: { connection: {
      prepare(sql: string): { get(...values: unknown[]): unknown; run(...values: unknown[]): unknown };
    } } }).database.connection;
    const initial = connection.prepare('SELECT is_initial FROM qa_assessments WHERE mission_id=?').get(mission.id) as { is_initial: number };
    assert.equal(initial.is_initial, 1);
    assert.throws(() => connection.prepare(`INSERT INTO qa_assessments(assessment_id,mission_id,mission_json,is_initial,target_commit,status,created_at,updated_at)
      VALUES ('duplicate-initial',?,'{}',1,?,'queued',?,?)`).run(mission.id, nextCommit, new Date().toISOString(), new Date().toISOString()), /UNIQUE constraint/);
    seedEngineeringCandidate(service, mission.id, nextCommit);
    service.reassessQA(mission.id, nextCommit);
    const assessments = await waitFor(service, mission.id, 2);
    assert.equal(assessments.length, 2);
    assert.equal((connection.prepare('SELECT is_initial FROM qa_assessments WHERE target_commit=?').get(nextCommit) as { is_initial: number }).is_initial, 0);
  } finally { await service.close(); }
});

test('QA commissioning rejects valid-looking commits not completed by this mission engineering history', async () => {
  const { service, mission } = setup('qa-candidate-provenance', assessor(() => {}));
  try {
    assert.throws(() => service.commissionQA(mission.id, 'c'.repeat(40)), /completed engineering execution for this mission/);
    const connection = (service as unknown as { database: { connection: { prepare(sql: string): { run(...values: unknown[]): unknown } } } }).database.connection;
    connection.prepare("UPDATE engineering_executions SET status='failed' WHERE mission_id=?").run(mission.id);
    assert.throws(() => service.commissionQA(mission.id, firstCommit), /completed engineering execution for this mission/);
    assert.equal(service.getQAAssessments(mission.id).length, 0);
  } finally { await service.close(); }
});

test('QA commissioning API exposes progress and resource records and rejects unauthorized engineering resolution paths', async () => {
  const { service, mission } = setup('qa-api', assessor(() => {}));
  const app = createApp(service);
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/missions/${mission.id}/qa`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commit_sha: firstCommit }) });
    assert.equal(response.status, 202);
    const created = await response.json() as { assessment: QAAssessment };
    assert.equal(created.assessment.target_commit, firstCommit);
    assert.equal((await waitFor(service, mission.id, 1))[0].status, 'completed');
    const invalid = await fetch(`http://127.0.0.1:${address.port}/missions/${mission.id}/qa`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commit_sha: 'not-a-commit' }) });
    assert.equal(invalid.status, 400);
    const resolveRoute = await fetch(`http://127.0.0.1:${address.port}/missions/${mission.id}/qa/findings/resolve`, { method: 'POST' });
    assert.equal(resolveRoute.status, 404);
    assert.equal(service.getMission(mission.id).qa_assessments[0].findings.length, 1);
  } finally { await app.close(); }
});

test('a queued reassessment for a busy mission does not block another mission', async () => {
  let releaseAssessment!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseAssessment = resolve; });
  let reassessmentStarted!: () => void;
  const active = new Promise<void>((resolve) => { reassessmentStarted = resolve; });
  let otherMissionStarted!: () => void;
  const other = new Promise<void>((resolve) => { otherMissionStarted = resolve; });
  let calls = 0;
  const executor: QAExecutor = { async run(_mission, candidate, history, _progress, onUsage) {
    calls++;
    onUsage(usage);
    if (candidate.commitSha === nextCommit) { reassessmentStarted(); await blocked; }
    if (candidate.commitSha === 'd'.repeat(40)) otherMissionStarted();
    return { readiness: 'ready', summary: 'Independently assessed', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: history.flatMap(({ findings }) =>
      findings.map(({ id }) => ({ finding_id: id, disposition: 'outstanding' as const, evidence: 'Rechecked and still present.' }))) };
  } };
  const { service, mission } = setup('qa-scheduler', executor);
  const otherConversation = service.createConversation();
  const otherMission = service.createMission(otherConversation.id, { title: 'Other mission', objective: 'Assess separately',
    acceptance_criteria: ['Independent check'], status: 'ready' });
  seedEngineeringCandidate(service, mission.id, nextCommit);
  seedEngineeringCandidate(service, mission.id, 'c'.repeat(40));
  seedEngineeringCandidate(service, otherMission.id, 'd'.repeat(40));
  try {
    service.commissionQA(mission.id, firstCommit);
    await waitFor(service, mission.id, 1);
    service.reassessQA(mission.id, nextCommit);
    await active;
    service.reassessQA(mission.id, 'c'.repeat(40));
    service.commissionQA(otherMission.id, 'd'.repeat(40));
    await Promise.race([other, new Promise((_, reject) => setTimeout(() => reject(new Error('other mission was starved')), 1000))]);
    assert.equal(calls, 3);
    releaseAssessment();
    await waitFor(service, mission.id, 3);
    await waitFor(service, otherMission.id, 1);
  } finally { releaseAssessment(); await service.close(); }
});

test('failed same-commit QA can be independently recommissioned without losing prior evidence or usage', async () => {
  let calls = 0;
  const executor: QAExecutor = { model: 'qa-recovery', async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    calls++;
    onUsage({ ...usage, requests: calls });
    if (calls === 1) {
      onVerification([{ argv: ['npm', 'ci', '--ignore-scripts'], command: 'npm ci --ignore-scripts', exit_code: 1,
        summary: 'Temporary dependency registry failure' }]);
      throw new Error('temporary QA interruption');
    }
    onVerification([{ argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'Independent tests passed on retry' }]);
    return { readiness: 'ready', summary: 'Recovered assessment independently verified', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-same-commit-recovery', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (service.getMission(mission.id).qa_assessments[0].status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const failed = service.getMission(mission.id).qa_assessments[0];
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /temporary QA interruption/);
    assert.deepEqual(failed.verification.map(({ exit_code }) => exit_code), [1]);
    assert.equal(failed.usage.requests, 1);

    const retry = service.reassessQA(mission.id, firstCommit);
    assert.equal(retry.status, 'queued');
    const history = await waitFor(service, mission.id, 2);
    assert.equal(history[0].status, 'failed');
    assert.equal(history[0].error, failed.error);
    assert.deepEqual(history[0].verification, failed.verification);
    assert.equal(history[0].usage.requests, 1);
    assert.equal(history[1].status, 'completed');
    assert.equal(history[1].readiness, 'ready');
    assert.equal(history[1].target_commit, firstCommit);
    assert.equal(history[1].usage.requests, 2);
    assert.throws(() => service.reassessQA(mission.id, firstCommit), /already completed an assessment/);
    assert.equal(calls, 2);
  } finally { await service.close(); }
});

test('a persisted interrupted QA attempt is recovered and can be retried on the same commit', async () => {
  const { service, mission } = setup('qa-restart-recovery', assessor(() => {}));
  const connection = (service as unknown as { database: { connection: {
    prepare(sql: string): { run(...values: unknown[]): unknown };
  } } }).database.connection;
  const timestamp = new Date().toISOString();
  const interruptedId = 'qa-interrupted-at-restart';
  connection.prepare(`INSERT INTO qa_assessments(assessment_id,mission_id,mission_json,is_initial,target_commit,status,
    verification_json,usage_json,created_at,updated_at) VALUES (?,?,?,1,?,'assessing',?,?,?,?)`)
    .run(interruptedId, mission.id, JSON.stringify(mission), firstCommit,
      JSON.stringify([{ argv: ['npm', 'ci', '--ignore-scripts'], command: 'npm ci --ignore-scripts', exit_code: 1,
        summary: 'Provisioning had not completed before restart' }]), JSON.stringify(usage), timestamp, timestamp);
  await service.close();

  const executor: QAExecutor = { model: 'qa-restart', async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([{ argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'Recovered assessment passed' }]);
    return { readiness: 'ready', summary: 'Fresh independent post-restart assessment', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const repository = { async prepareCandidate(id: string, commitSha: string) {
    return { worktreePath: join(directory, id), commitSha };
  }, async removeCandidate() {} } as unknown as RepositoryOperations;
  const recovered = new ConversationService({ databasePath: join(directory, 'qa-restart-recovery.sqlite'), model: 'owner',
    executor: { async run() { return usage; } }, engineeringRepository: repository, qaExecutor: executor });
  try {
    const prior = recovered.getMission(mission.id).qa_assessments[0];
    assert.equal(prior.assessment_id, interruptedId);
    assert.equal(prior.status, 'failed');
    assert.match(prior.error ?? '', /restarted during QA/);
    assert.deepEqual(prior.verification[0].exit_code, 1);
    assert.equal(prior.usage.requests, usage.requests);
    assert.equal(prior.usage.usage_status, 'partial');

    recovered.reassessQA(mission.id, firstCommit);
    const history = await waitFor(recovered, mission.id, 2);
    assert.equal(history[0].assessment_id, interruptedId);
    assert.equal(history[0].status, 'failed');
    assert.equal(history[1].status, 'completed');
    assert.equal(history[1].readiness, 'ready');
    assert.equal(history[1].usage.requests, usage.requests);
  } finally { await recovered.close(); }
});

test('duplicate active QA assessments for the same candidate commit are rejected', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const executor: QAExecutor = { async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([{ argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'Tests passed' }]);
    await blocked;
    return { readiness: 'ready', summary: 'Assessed', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-duplicate-active', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    assert.throws(() => service.reassessQA(mission.id, firstCommit), /already active/);
    release();
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.readiness, 'ready');
    assert.throws(() => service.reassessQA(mission.id, firstCommit), /already completed an assessment/);
  } finally { release(); await service.close(); }
});

test('QA preparation or execution failures persist failure progress and partial resource state', async () => {
  const { service, mission } = setup('qa-failure', assessor(() => {}, true));
  try {
    service.commissionQA(mission.id, firstCommit);
    for (let attempt = 0; attempt < 100; attempt++) {
      const assessment = service.getMission(mission.id).qa_assessments[0];
      if (assessment.status === 'failed') {
        assert.match(assessment.error ?? '', /verification infrastructure/);
        assert.equal(assessment.usage.usage_status, 'partial');
        assert.ok(assessment.progress.some(({ message }) => message.includes('QA assessment failed')));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('Failed QA assessment did not become observable');
  } finally { await service.close(); }
});

test('shutdown during candidate preparation cannot revive a failed assessment or start the assessor', async () => {
  let release!: () => void;
  let signalPreparing!: () => void;
  const preparing = new Promise<void>((resolve) => { signalPreparing = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let executorCalls = 0, removals = 0;
  const repository = { async prepareCandidate(id: string, commitSha: string) {
    signalPreparing(); await pending; return { worktreePath: join(directory, id), commitSha };
  }, async removeCandidate() { removals++; } } as unknown as RepositoryOperations;
  const executor: QAExecutor = { async run(_mission) {
    executorCalls++;
    return { readiness: 'ready', summary: 'should not run', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-shutdown-preparation-race', executor, repository);
  service.commissionQA(mission.id, firstCommit);
  try {
    await preparing;
    const closing = service.close();
    assert.equal(service.getQAAssessments(mission.id)[0].status, 'failed');
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    assert.equal(removals, 0, 'shutdown must drain candidate preparation before its later cleanup');
    release();
    await closing;
    assert.equal(executorCalls, 0);
    assert.equal(removals, 1, 'candidate cleanup waits for preparation to finish');
    const reopened = new ConversationService({ databasePath: join(directory, 'qa-shutdown-preparation-race.sqlite'), model: 'owner',
      executor: { async run() { return usage; } } });
    try { assert.equal(reopened.getQAAssessments(mission.id)[0].status, 'failed'); }
    finally { await reopened.close(); }
  } finally { release(); await service.close(); }
});

test('shutdown drains an in-flight QA assessment, preserves late partial usage, then removes its candidate', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let removals = 0;
  const repository = { async prepareCandidate(id: string, commitSha: string) {
    return { worktreePath: join(directory, id), commitSha };
  }, async removeCandidate() { removals++; } } as unknown as RepositoryOperations;
  const executor: QAExecutor = { async run(_mission, _candidate, _history, _progress, onUsage, _onVerification, signal) {
    onUsage({ ...usage, requests: 4, total_tokens: 88 }); entered();
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    await blocked;
    onUsage({ ...usage, requests: 7, total_tokens: 144, usage_status: 'complete' });
    return { readiness: 'ready', summary: 'late result must not revive shutdown', findings: [], criterion_evidence: [], dispositions: [] };
  } };
  const { service, mission } = setup('qa-shutdown-drain', executor, repository);
  service.commissionQA(mission.id, firstCommit);
  try {
    await started;
    const closing = service.close();
    for (let attempt = 0; attempt < 100 && !service.getQAAssessments(mission.id)[0].status.includes('failed'); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.getQAAssessments(mission.id)[0].status, 'failed');
    assert.equal(removals, 0, 'candidate cleanup cannot race active assessor/tool work');
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    assert.equal(removals, 0, 'shutdown must continue draining after its grace period');
    release(); await closing;
    assert.equal(removals, 1);
    const reopened = new ConversationService({ databasePath: join(directory, 'qa-shutdown-drain.sqlite'), model: 'owner',
      executor: { async run() { return usage; } } });
    try {
      const terminal = reopened.getQAAssessments(mission.id)[0];
      assert.equal(terminal.status, 'failed');
      assert.equal(terminal.readiness, null);
      assert.equal(terminal.usage.requests, 7);
      assert.equal(terminal.usage.total_tokens, 144);
      assert.equal(terminal.usage.usage_status, 'partial', 'late SDK usage must not change terminal attempt accounting to complete');
    } finally { await reopened.close(); }
  } finally { release(); await service.close(); }
});

test('QA cannot record a ready assessment without independently verified candidate checks', async () => {
  const executor: QAExecutor = { model: 'qa', async run(_mission, _candidate, _history, _progress, onUsage) {
    onUsage(usage);
    return { readiness: 'ready', summary: 'Candidate appears complete', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-no-verification', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.status, 'completed');
    assert.equal(assessment.readiness, 'not_ready');
    assert.deepEqual(assessment.verification, []);
    assert.match(assessment.summary, /unverified because no candidate check was recorded/);
    assert.equal(assessment.findings.length, 1);
    assert.equal(assessment.findings[0].title, 'Independent verification evidence unavailable');
    assert.match(assessment.findings[0].evidence, /No independent candidate test/);
    assert.ok(assessment.progress.some(({ message }) => message.includes('verification gap; not ready')));
  } finally { await service.close(); }
});

test('QA cannot claim readiness when the independently recorded candidate check failed', async () => {
  const executor: QAExecutor = { model: 'qa', async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([{ argv: ['npm', 'test'], command: 'npm test', exit_code: 1, summary: 'Test suite failed' }]);
    return { readiness: 'ready_with_findings', summary: 'Reviewed candidate', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-failed-verification', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.readiness, 'not_ready');
    assert.deepEqual(assessment.verification.map(({ exit_code }) => exit_code), [1]);
    assert.equal(assessment.findings[0].title, 'Independent verification check failed');
    assert.match(assessment.findings[0].evidence, /npm test \(exit 1\)/);
  } finally { await service.close(); }
});

test('an unrelated passing verification command cannot substitute for mission-linked evidence', async () => {
  const executor: QAExecutor = { async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([{ argv: ['npm', 'test:unrelated-fixture'], command: 'npm test:unrelated-fixture', exit_code: 0,
      summary: 'Unrelated fixture passed' }]);
    return { readiness: 'ready', summary: 'An unrelated command passed', findings: [], criterion_evidence: [], dispositions: [] };
  } };
  const { service, mission } = setup('qa-unrelated-pass', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.verification[0].exit_code, 0);
    assert.equal(assessment.readiness, 'not_ready');
    assert.equal(assessment.findings[0].title, 'Mission criteria lack independent evidence');
    assert.match(assessment.findings[0].evidence, /Inspect delivery/);
    assert.match(assessment.findings[0].evidence, /Preserve history/);
    assert.deepEqual(assessment.criterion_evidence, []);
  } finally { await service.close(); }
});

test('a truncated QA snapshot blocks readiness even when a candidate check passes', async () => {
  const executor: QAExecutor = { model: 'qa', async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([
      { command: 'QA candidate snapshot', exit_code: 1, summary: 'large.ts was omitted from the bounded candidate snapshot' },
      { argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'Tests passed on the partial snapshot' },
    ]);
    return { readiness: 'ready', summary: 'Candidate checks passed', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-incomplete-snapshot', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.readiness, 'not_ready');
    assert.equal(assessment.verification[1].exit_code, 0);
    assert.equal(assessment.findings[0].title, 'Candidate snapshot incomplete');
    assert.match(assessment.findings[0].evidence, /large.ts was omitted/);
    assert.match(assessment.summary, /snapshot integrity is incomplete/);
  } finally { await service.close(); }
});

test('failed isolated dependency setup blocks readiness despite a later passing candidate check', async () => {
  const executor: QAExecutor = { model: 'qa', async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([
      { argv: ['npm', 'ci', '--ignore-scripts'], command: 'npm ci --ignore-scripts', exit_code: 1,
        summary: 'network unavailable while provisioning dependencies' },
      { argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'The command exited successfully without installed dependencies' },
    ]);
    return { readiness: 'ready', summary: 'Candidate reviewed', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-failed-dependency-setup', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.readiness, 'not_ready');
    assert.deepEqual(assessment.verification.map(({ exit_code }) => exit_code), [1, 0]);
    assert.equal(assessment.findings[0].title, 'Independent dependency provisioning unavailable');
    assert.equal(assessment.findings[0].severity, 'info', 'provisioning limitations are not reported as confirmed candidate defects');
    assert.match(assessment.findings[0].evidence, /dependent candidate checks cannot be treated as verified/);
    assert.match(assessment.findings[0].evidence, /network unavailable/);
    assert.match(assessment.summary, /dependent checks are unverified/);
  } finally { await service.close(); }
});

test('QA dependency setup evidence alone does not establish candidate readiness', async () => {
  const executor: QAExecutor = { model: 'qa', async run(_mission, _candidate, _history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification([{ argv: ['npm', 'ci', '--ignore-scripts'], command: 'npm ci --ignore-scripts', exit_code: 0, summary: 'Dependencies installed' }]);
    return { readiness: 'ready', summary: 'Candidate inspected', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [] };
  } };
  const { service, mission } = setup('qa-setup-only', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [assessment] = await waitFor(service, mission.id, 1);
    assert.equal(assessment.readiness, 'not_ready');
    assert.equal(assessment.verification[0].exit_code, 0);
    assert.equal(assessment.findings[0].title, 'Independent verification evidence unavailable');
  } finally { await service.close(); }
});

test('only a new independent assessment can disposition previous findings', async () => {
  const duplicateDisposition: QAExecutor = { model: 'qa', async run(_mission, _candidate, history, _progress, onUsage) {
    onUsage(usage);
    const findingId = history[0].findings[0].id;
    return { readiness: 'not_ready', summary: 'Conflicting disposition records', findings: [], criterion_evidence: criterionEvidence(_mission), dispositions: [
      { finding_id: findingId, disposition: 'resolved', evidence: 'Evidence A' },
      { finding_id: findingId, disposition: 'outstanding', evidence: 'Evidence B' },
    ] };
  } };
  const { service, mission } = setup('qa-authorization', assessor(() => {}));
  try {
    service.commissionQA(mission.id, firstCommit); await waitFor(service, mission.id, 1);
    await service.close();
    const reopened = new ConversationService({ databasePath: join(directory, 'qa-authorization.sqlite'), model: 'owner',
      executor: { async run() { return usage; } }, engineeringRepository: { async prepareCandidate(_id: string, commitSha: string) {
        return { worktreePath: directory, commitSha };
      } } as unknown as RepositoryOperations, qaExecutor: duplicateDisposition });
    try {
      seedEngineeringCandidate(reopened, mission.id, nextCommit);
      reopened.reassessQA(mission.id, nextCommit);
      for (let attempt = 0; attempt < 100; attempt++) {
        const assessment = reopened.getMission(mission.id).qa_assessments[1];
        if (assessment.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(reopened.getMission(mission.id).qa_assessments[1].status, 'failed');
      assert.match(reopened.getMission(mission.id).qa_assessments[1].error ?? '', /exactly one disposition/);
      assert.deepEqual(reopened.getMission(mission.id).qa_assessments[0].prior_finding_dispositions, []);
    } finally { await reopened.close(); }
  } finally { await service.close(); }
});


test('verification snapshot cleanup covers population and execution failures', async () => {
  const snapshotsBefore = (await readdir(tmpdir())).filter((entry) => entry.startsWith('factory-qa-snapshot-')).sort();
  await assert.rejects(withVerificationWorkspace(join(directory, 'missing-candidate'), async () => 'unused'), /ENOENT/);
  let snapshot = '';
  await assert.rejects(withVerificationWorkspace(directory, async (workspace) => {
    snapshot = workspace;
    throw new Error('simulated verification setup failure');
  }), /simulated verification setup failure/);
  assert.ok(snapshot);
  await assert.rejects(readdir(snapshot), { code: 'ENOENT' });
  const snapshotsAfter = (await readdir(tmpdir())).filter((entry) => entry.startsWith('factory-qa-snapshot-')).sort();
  assert.deepEqual(snapshotsAfter, snapshotsBefore);
});

test('verification snapshots bound entry count and nesting depth and report incomplete contents', async () => {
  const candidate = join(directory, 'qa-traversal-bounds');
  await mkdir(join(candidate, 'one', 'two', 'three'), { recursive: true });
  await writeFile(join(candidate, 'one', 'two', 'three', 'deep.txt'), 'deep');
  await writeFile(join(candidate, 'first.txt'), 'first');
  const incomplete: { files: string[]; total: number; reason?: string }[] = [];
  try {
    await withVerificationWorkspace(candidate, async () => {}, (_files, total, reason) => incomplete.push({ files: _files, total, reason }),
      { maxEntries: 1 });
    assert.match(incomplete[0].reason ?? '', /maximum of 1 entries/);
    assert.equal(incomplete[0].total, 0);
    incomplete.length = 0;
    await withVerificationWorkspace(candidate, async () => {}, (files, total, reason) => incomplete.push({ files, total, reason }),
      { maxDepth: 2 });
    assert.match(incomplete[0].reason ?? '', /maximum traversal depth of 2/);
    assert.equal(incomplete[0].total, 0);
  } finally { await rm(candidate, { recursive: true, force: true }); }
});

test('verification snapshots reject nested symlinks without invoking checks', async () => {
  const candidate = join(directory, 'qa-symlink-candidate');
  const outside = join(directory, 'qa-symlink-target');
  await mkdir(join(candidate, 'nested'), { recursive: true });
  await writeFile(outside, 'host data');
  await symlink(outside, join(candidate, 'nested', 'escape.txt'));
  let executed = false;
  try {
    await assert.rejects(withVerificationWorkspace(candidate, async () => { executed = true; }), /symbolic link/);
    assert.equal(executed, false);
    assert.equal(await import('node:fs/promises').then(({ readFile }) => readFile(outside, 'utf8')), 'host data');
  } finally {
    await rm(candidate, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test('each QA verification check gets a fresh candidate snapshot', async () => {
  const candidate = join(directory, 'qa-fresh-checks');
  await mkdir(candidate, { recursive: true });
  await writeFile(join(candidate, 'source.txt'), 'commissioned source');
  const seen: string[] = [];
  let call = 0;
  const runner = async (_argv: string[], options: { cwd: string }) => {
    call++;
    if (call === 1) await writeFile(join(options.cwd, 'source.txt'), 'mutated by prior check');
    else seen.push(await import('node:fs/promises').then(({ readFile }) => readFile(join(options.cwd, 'source.txt'), 'utf8')));
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const noop = () => {};
  try {
    const mutated = await runFreshVerificationCheck(candidate, ['npm', 'test'], new AbortController().signal, noop, noop, noop, runner as never);
    assert.equal(mutated.exitCode, 1);
    assert.match(mutated.error ?? '', /source mutation detected during verification: source.txt/);
    const fresh = await runFreshVerificationCheck(candidate, ['npm', 'run', 'typecheck'], new AbortController().signal, noop, noop, noop, runner as never);
    assert.equal(fresh.exitCode, 0);
    assert.deepEqual(seen, ['commissioned source']);
    assert.equal(await import('node:fs/promises').then(({ readFile }) => readFile(join(candidate, 'source.txt'), 'utf8')), 'commissioned source');
  } finally { await rm(candidate, { recursive: true, force: true }); }
});

test('QA bounds aggregate fresh verification snapshots per assessment', () => {
  const consume = createQAVerificationAttemptBudget(2);
  assert.equal(consume(), true);
  assert.equal(consume(), true);
  assert.equal(consume(), false);
  assert.equal(consume(), false);
});

test('QA verification commands share one cumulative timeout budget across attempts', async () => {
  let elapsed = 0;
  const timeouts: number[] = [];
  let invocations = 0;
  const runner = createBudgetedQACommandRunner((async (_argv: string[], options: { timeoutMs: number }) => {
    invocations++;
    timeouts.push(options.timeoutMs);
    elapsed += options.timeoutMs === 100 ? 80 : options.timeoutMs;
    return { exitCode: 0, stdout: '', stderr: '' };
  }) as never, 100, () => elapsed);
  const options = { cwd: '/candidate', timeoutMs: 200, network: false };
  assert.equal((await runner(['npm', 'test'], options)).exitCode, 0);
  assert.equal((await runner(['npm', 'run', 'typecheck'], options)).exitCode, 0);
  const exhausted = await runner(['npm', 'run', 'build'], options);
  assert.equal(exhausted.exitCode, 124);
  assert.match(exhausted.error ?? '', /Cumulative QA verification command budget exhausted/);
  assert.deepEqual(timeouts, [100, 20]);
  assert.equal(invocations, 2, 'commands after the shared budget is exhausted must not execute');
});

test('dependency setup can populate a private cache while candidate checks remain offline and read-only', async () => {
  const candidate = join(directory, 'qa-cache-candidate');
  await mkdir(candidate, { recursive: true });
  await writeFile(join(candidate, 'package.json'), JSON.stringify({ name: 'cache-fixture', version: '1.0.0' }));
  await writeFile(join(candidate, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  const cache = await mkdtemp(join(directory, 'qa-cache-'));
  const calls: { argv: string[]; network?: boolean; npmCachePath?: string; npmCacheReadOnly?: boolean }[] = [];
  const runner = async (argv: string[], options: { network?: boolean; npmCachePath?: string; npmCacheReadOnly?: boolean }) => {
    calls.push({ argv, ...options });
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  try {
    await runFreshVerificationCheck(candidate, ['npm', 'test'], new AbortController().signal, () => {}, () => {}, () => {}, runner as never, cache);
    assert.deepEqual(calls.map(({ network, npmCachePath, npmCacheReadOnly }) => ({ network, npmCachePath, npmCacheReadOnly })), [
      { network: true, npmCachePath: cache, npmCacheReadOnly: false },
      { network: false, npmCachePath: cache, npmCacheReadOnly: true },
    ]);
  } finally {
    await rm(candidate, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  }
});

test('candidate verification commands explicitly disable network egress', async () => {
  let options: { cwd: string; timeoutMs: number; network?: boolean } | undefined;
  const runner = async (_argv: string[], received: { cwd: string; timeoutMs: number; network?: boolean }) => {
    options = received;
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  await runQACommand(['npm', 'test'], '/candidate', undefined, runner as never);
  assert.deepEqual(options, { cwd: '/candidate', timeoutMs: 120_000, signal: undefined, network: false,
    npmCachePath: undefined, npmCacheReadOnly: false });
});

test('isolated QA dependencies are installed from committed lockfiles and failures are recorded', async () => {
  const root = join(directory, 'qa-dependency-workspace');
  const backend = join(root, 'factory', 'backend');
  await mkdir(backend, { recursive: true });
  for (const packageRoot of [root, backend]) {
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'qa-fixture', version: '1.0.0' }));
    await writeFile(join(packageRoot, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  }
  const calls: { argv: string[]; cwd: string; network?: boolean }[] = [];
  const evidence: { command: string; exit_code: number }[][] = [];
  const progress: string[] = [];
  const runner = async (argv: string[], options: { cwd: string; network?: boolean }) => {
    calls.push({ argv, cwd: options.cwd, network: options.network });
    return { exitCode: 0, stdout: 'dependencies installed', stderr: '' };
  };
  await provisionVerificationDependencies(root, (items) => evidence.push(items), (message) => progress.push(message), runner as never, undefined, undefined, ['.', 'factory/backend']);
  assert.deepEqual(calls.map(({ argv }) => argv), [['npm', 'ci', '--ignore-scripts'], ['npm', 'ci', '--ignore-scripts']]);
  assert.deepEqual(calls.map(({ cwd }) => cwd), [root, backend]);
  assert.deepEqual(calls.map(({ network }) => network), [true, true], 'only the isolated dependency setup phase can use egress');
  assert.deepEqual(evidence.at(-1)?.map(({ exit_code }) => exit_code), [0, 0]);
  assert.equal(progress.length, 2);
  const setupEvidence: { command: string; exit_code: number; summary: string }[][] = [];
  const setupProgress: string[] = [];
  let setupCalls = 0;
  await provisionVerificationDependencies(root, (items) => setupEvidence.push(items), (message) => setupProgress.push(message), (async () => {
    setupCalls++;
    return setupCalls === 1
      ? { exitCode: 1, stdout: '', stderr: 'network unavailable', error: 'network unavailable' }
      : { exitCode: 0, stdout: 'dependencies installed', stderr: '' };
  }) as never, undefined, undefined, ['.', 'factory/backend']);
  assert.equal(setupCalls, 2, 'dependency setup failure must not prevent trying remaining candidate packages');
  assert.deepEqual(setupEvidence.at(-1)?.map(({ exit_code }) => exit_code), [1, 0]);
  assert.match(setupEvidence.at(-1)?.[0].summary ?? '', /network unavailable/);
  assert.match(setupProgress[0], /failed at \.:/);
  assert.match(setupProgress[1], /installed at factory\/backend:/);
  const rejectedEvidence: { command: string; exit_code: number; summary: string }[][] = [];
  const rejectedProgress: string[] = [];
  let rejectedCalls = 0;
  await assert.doesNotReject(provisionVerificationDependencies(root, (items) => rejectedEvidence.push(items),
    (message) => rejectedProgress.push(message), (async () => {
      rejectedCalls++;
      if (rejectedCalls === 1) throw new Error('network unavailable during dependency installation');
      return { exitCode: 0, stdout: 'dependencies installed', stderr: '' };
    }) as never, undefined, undefined, ['.', 'factory/backend']));
  assert.equal(rejectedCalls, 2, 'a rejected install must not prevent the assessment from preparing remaining packages');
  assert.deepEqual(rejectedEvidence.at(-1)?.map(({ exit_code }) => exit_code), [1, 0]);
  assert.match(rejectedEvidence.at(-1)?.[0].summary ?? '', /network unavailable during dependency installation/);
  assert.match(rejectedProgress[0], /failed at/);
  assert.match(rejectedProgress[1], /installed at factory/);
  const external = join(directory, 'qa-external-package');
  await mkdir(external, { recursive: true });
  await writeFile(join(external, 'package.json'), '{}');
  await writeFile(join(external, 'package-lock.json'), '{}');
  await symlink(external, join(root, 'factory', 'frontend'));
  await assert.rejects(provisionVerificationDependencies(root, () => {}, () => {}, runner as never, undefined, undefined, ['factory/frontend']), /symbolic link/);
});

test('QA worktree setup rejects lexical and canonical roots inside the authorized checkout', async () => {
  const repository = join(directory, 'qa-isolation-repository');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(repository, { recursive: true }));
  execFileSync('git', ['init', repository], { stdio: 'ignore' });
  const nested = new GitHubRepositoryOperations({ repositoryPath: repository, worktreeRoot: join(repository, '.factory-worktrees') });
  await assert.rejects(nested.prepareCandidate('assessment-nested', firstCommit), /outside the authorized repository checkout/);
  const canonicalTarget = join(repository, '.factory-worktrees-canonical');
  const alias = join(directory, 'qa-worktree-alias');
  await import('node:fs/promises').then(async ({ mkdir }) => { await mkdir(canonicalTarget); await symlink(canonicalTarget, alias); });
  const aliased = new GitHubRepositoryOperations({ repositoryPath: repository, worktreeRoot: alias });
  await assert.rejects(aliased.prepareCandidate('assessment-aliased', firstCommit), /outside the authorized repository checkout/);
});

test('QA worktree containment recognizes Windows parent traversal separators', () => {
  assert.equal(isOutsideRootRelativePath('..\\outside', '\\'), true);
  assert.equal(isOutsideRootRelativePath('..\\..\\outside', '\\'), true);
  assert.equal(isOutsideRootRelativePath('candidate\\file.txt', '\\'), false);
});

test('QA worktree preparation preserves a pre-existing assessment directory', async () => {
  const repository = join(directory, 'qa-collision-repository');
  const worktreeRoot = join(directory, 'qa-collision-worktrees');
  const existing = join(worktreeRoot, 'qa', 'assessment-collision');
  await mkdir(repository, { recursive: true });
  execFileSync('git', ['init', repository], { stdio: 'ignore' });
  await writeFile(join(repository, 'candidate.txt'), 'tracked candidate');
  execFileSync('git', ['-C', repository, 'add', 'candidate.txt']);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'candidate'], { stdio: 'ignore' });
  const commit = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, 'keep.txt'), 'unrelated QA data');
  const operations = new GitHubRepositoryOperations({ repositoryPath: repository, worktreeRoot });
  await assert.rejects(operations.prepareCandidate('assessment-collision', commit), /already exists/);
  assert.equal(await import('node:fs/promises').then(({ readFile }) => readFile(join(existing, 'keep.txt'), 'utf8')), 'unrelated QA data');
});

test('QA candidate file access rejects symlinks and traversal outside the immutable candidate', async () => {
  const root = await mkdtemp(join(directory, 'qa-files-'));
  const outside = join(directory, 'qa-outside-secret.txt');
  try {
    await writeFile(join(root, 'inside.txt'), 'candidate source');
    await writeFile(outside, 'host secret');
    await symlink(outside, join(root, 'linked.txt'));
    assert.equal(await readCandidateFile(root, 'inside.txt'), 'candidate source');
    await assert.rejects(readCandidateFile(root, 'linked.txt'), /symbolic links/);
    await assert.rejects(readCandidateFile(root, '../qa-outside-secret.txt'), /inside the read-only QA candidate/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});


test('QA discovery lists useful candidate files, skips metadata and symlinks, and reports bounded truncation', async () => {
  const candidate = join(directory, 'qa-discovery-candidate'), outside = join(directory, 'qa-discovery-outside');
  await mkdir(join(candidate, 'factory', 'backend'), { recursive: true });
  await mkdir(join(candidate, '.git'), { recursive: true });
  await writeFile(join(candidate, 'factory', 'backend', 'src.ts'), 'source');
  await writeFile(join(candidate, '.git', 'config'), 'metadata');
  await writeFile(outside, 'outside');
  await symlink(outside, join(candidate, 'linked-file'));
  try {
    const discovered = await discoverCandidateFiles(candidate, '.', new AbortController().signal);
    assert.ok(discovered.files.includes('factory/backend/src.ts'));
    assert.equal(discovered.files.some((path) => path.includes('.git')), false);
    assert.equal(discovered.files.includes('linked-file'), false);
    assert.equal(discovered.truncated, false);
    const crowded = join(directory, 'qa-discovery-crowded');
    await mkdir(crowded, { recursive: true });
    await Promise.all(Array.from({ length: MAX_QA_DISCOVERY_FILES + 1 }, (_, index) =>
      writeFile(join(crowded, `fixture-${index}.txt`), 'benign')));
    const limited = await discoverCandidateFiles(crowded, '.', new AbortController().signal);
    assert.equal(limited.files.length, MAX_QA_DISCOVERY_FILES);
    assert.equal(limited.truncated, true);
    assert.match(limited.reason ?? '', /output limit/);
    const aggregate = createQADiscoveryBudget(); aggregate.entries = 20_000;
    const aggregateLimited = await discoverCandidateFiles(crowded, '.', new AbortController().signal, aggregate);
    assert.equal(aggregateLimited.truncated, true);
    assert.match(aggregateLimited.reason ?? '', /entry limit/);
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(discoverCandidateFiles(candidate, '.', cancelled.signal), /cancelled/);
  } finally { await rm(candidate, { recursive: true, force: true }); await rm(outside, { force: true }); }
});

test('QA path checks and discovery agree on literal backslashes in POSIX filenames', {
  skip: process.platform === 'win32',
}, async () => {
  const root = await mkdtemp(join(directory, 'qa-native-paths-'));
  const folder = 'notes\\drafts', path = `${folder}/source.txt`;
  const link = 'notes\\shortcut';
  const signal = new AbortController().signal;
  try {
    await mkdir(join(root, folder));
    await writeFile(join(root, path), 'candidate notes');
    await symlink(folder, join(root, link), 'dir');

    const discovered = await discoverCandidateFiles(root, '.', signal);
    assert.deepEqual(discovered.files, [path]);
    assert.equal(await readCandidateFile(root, discovered.files[0]), 'candidate notes');
    const subtree = await discoverCandidateFiles(root, folder, signal);
    assert.equal(subtree.directory, folder);
    assert.deepEqual(subtree.files, [path]);

    await assert.rejects(readCandidateFile(root, `${link}/source.txt`), /symbolic links/);
    await assert.rejects(discoverCandidateFiles(root, link, signal), /regular candidate directories/);
    await assert.rejects(provisionVerificationDependencies(root, () => {}, () => {}, undefined, signal, undefined, [link]), /symbolic link/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('QA usage preserves snake_case provider details and marks incomplete response metadata partial', () => {
  const raw = { input_tokens: 12, output_tokens: 7, total_tokens: 19,
    input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 3 } };
  assert.deepEqual(qaUsageFromResponses({ requests: 1, inputTokens: 12, outputTokens: 7, totalTokens: 19 }, [{ rawUsage: raw }], 25), {
    requests: 1, input_tokens: 12, cached_input_tokens: 5, output_tokens: 7, reasoning_tokens: 3, total_tokens: 19,
    elapsed_ms: 25, usage_status: 'complete' });
  const incomplete = qaUsageFromResponses({ requests: 2, inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    [{ rawUsage: raw }, { rawUsage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } }], 40);
  assert.equal(incomplete.cached_input_tokens, 5);
  assert.equal(incomplete.reasoning_tokens, 3);
  assert.equal(incomplete.usage_status, 'partial');
  const eventUsage = usageFromRaw({ rawUsage: raw }, { requests: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
    reasoning_tokens: 0, total_tokens: 0, elapsed_ms: 0, usage_status: 'partial' });
  assert.equal(eventUsage.cached_input_tokens, 5);
  assert.equal(eventUsage.reasoning_tokens, 3);
});

test('a cancelled in-flight QA tool keeps its fresh workspace until it settles, then removes it safely', async () => {
  const candidate = join(directory, 'qa-inflight-tool-candidate'); await mkdir(candidate, { recursive: true });
  await writeFile(join(candidate, 'source.txt'), 'immutable source');
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const controller = new AbortController(); let workspace = '';
  const commandRunner = async (_argv: string[], options: { cwd: string; signal?: AbortSignal }) => {
    workspace = options.cwd; entered();
    await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
    await blocked;
    return { exitCode: 130, stdout: '', stderr: '', error: 'cancelled' };
  };
  try {
    const check = runFreshVerificationCheck(candidate, ['npm', 'test'], controller.signal, () => {}, () => {}, () => {}, commandRunner as never);
    await started; controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await import('node:fs/promises').then(({ readFile }) => readFile(join(workspace, 'source.txt'), 'utf8')), 'immutable source');
    release(); await check;
    await assert.rejects(import('node:fs/promises').then(({ stat }) => stat(workspace)), { code: 'ENOENT' });
  } finally { release(); await rm(candidate, { recursive: true, force: true }); }
});

test('oversized QA candidate files are skipped and reported without whole-file reads', async () => {
  const candidate = join(directory, 'qa-oversized-candidate');
  await mkdir(candidate, { recursive: true });
  const tooLarge = join(candidate, 'large.bin');
  await writeFile(tooLarge, '');
  await truncate(tooLarge, MAX_QA_CANDIDATE_FILE_BYTES + 1);
  await writeFile(join(candidate, 'small.txt'), 'inspectable source');
  const unverified: { files: string[]; total: number }[] = [];
  let snapshot = '';
  try {
    await withVerificationWorkspace(candidate, async (workspace) => {
      snapshot = workspace;
      assert.equal(await import('node:fs/promises').then(({ readFile }) => readFile(join(workspace, 'small.txt'), 'utf8')), 'inspectable source');
      await assert.rejects(import('node:fs/promises').then(({ stat }) => stat(join(workspace, 'large.bin'))), { code: 'ENOENT' });
    }, (files, total) => unverified.push({ files, total }));
    assert.deepEqual(unverified, [{ files: [tooLarge], total: 1 }]);
    await assert.rejects(readCandidateFile(candidate, 'large.bin'), /contents are unverified/);
  } finally {
    await rm(candidate, { recursive: true, force: true });
    if (snapshot) await rm(snapshot, { recursive: true, force: true });
  }
});

test('an explicit npm package prefix provisions only that package, before its offline check', async () => {
  const root = join(directory, 'qa-requested-package');
  const pkg = 'packages/api';
  await mkdir(join(root, pkg), { recursive: true });
  for (const location of [root, join(root, pkg)]) {
    await writeFile(join(location, 'package.json'), '{}');
    await writeFile(join(location, 'package-lock.json'), '{}');
  }
  const argv = ['npm', '--prefix', pkg, 'test', '--', '--dir', 'test-fixtures'];
  const calls: (string | string[])[] = [];
  const output = await runFreshVerificationCheck(root, argv, new AbortController().signal, () => {}, () => {}, () => {},
    async (args, { cwd, network }) => {
      calls.push(args);
      if (network) {
        assert.ok(cwd.endsWith(join('packages', 'api')));
        await writeFile(join(cwd, 'generated.txt'), 'generated by provisioning');
      } else {
        assert.equal(await readFile(join(cwd, pkg, 'generated.txt'), 'utf8'), 'generated by provisioning');
        await writeFile(join(cwd, 'test-output.txt'), 'generated by verification');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });
  assert.equal(output.exitCode, 0);
  assert.deepEqual(calls, [['npm', 'ci', '--ignore-scripts'], argv]);

  const changed = await runFreshVerificationCheck(root, argv, new AbortController().signal, () => {}, () => {}, () => {},
    async (_args, { cwd, network }) => {
      assert.equal(network, true, 'a check must not run with altered candidate source');
      await chmod(join(cwd, 'package.json'), 0o755);
      return { exitCode: 0, stdout: '', stderr: '' };
    });
  assert.equal(changed.exitCode, 1);
  assert.match(changed.error ?? '', /source mutation detected during dependency setup/);
});

test('startup cleans an interrupted registered Git worktree, not a neighbouring unregistered directory', async () => {
  const root = join(directory, 'qa-recovery-real');
  const repo = join(root, 'repository'), worktreeRoot = join(root, 'worktrees');
  await mkdir(repo, { recursive: true });
  const git = (...argv: string[]) => execFileSync('git', ['-C', repo, ...argv], { encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.name=QA', '-c', 'user.email=qa@example.test', 'commit', '-q', '--allow-empty', '-m', 'Fixture');
  const repository = new GitHubRepositoryOperations({ repositoryPath: repo, worktreeRoot });
  const id = '00000000-0000-4000-8000-000000000001', other = '00000000-0000-4000-8000-000000000002';
  const { worktreePath } = await repository.prepareCandidate(id, git('rev-parse', 'HEAD').trim());
  const unrelated = join(worktreeRoot, 'qa', other);
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'keep.txt'), 'unrelated');
  const name = 'qa-real-worktree-restart';
  const executor = assessor(() => {});
  const { service, mission } = setup(name, executor, repository);
  const db = (service as unknown as { database: import('../src/database.ts').FactoryDatabase }).database.connection;
  for (const assessment of [id, other]) {
    db.prepare(`INSERT INTO qa_assessments(assessment_id,mission_id,target_commit,status,created_at,updated_at)
      VALUES (?,?,?,'assessing',?,?)`).run(assessment, mission.id, firstCommit, mission.created_at, mission.updated_at);
  }
  await service.close();
  const restarted = new ConversationService({ databasePath: join(directory, `${name}.sqlite`), model: 'owner',
    executor: { async run() { return usage; } }, engineeringRepository: repository, qaExecutor: executor });
  try { assert.ok(restarted.getQAAssessments(mission.id).every(({ status }) => status === 'failed')); }
  finally { await restarted.close(); }
  await assert.rejects(stat(worktreePath), { code: 'ENOENT' });
  assert.ok(!git('worktree', 'list', '--porcelain').includes(id));
  assert.equal(await readFile(join(unrelated, 'keep.txt'), 'utf8'), 'unrelated');
});

test('a completed provisioning-blocked assessment can be retried on the same commit after recovery', async () => {
  const executor: QAExecutor = { async run(mission, _candidate, history, _progress, onUsage, onVerification) {
    onUsage(usage);
    onVerification(history.length ? [{ argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'Verified after recovery' }]
      : [{ argv: ['npm', 'ci', '--ignore-scripts'], command: 'npm ci --ignore-scripts', exit_code: 1, summary: 'Registry temporarily unavailable' }]);
    return { readiness: 'ready', summary: 'Independent assessment', findings: [], criterion_evidence: criterionEvidence(mission),
      dispositions: history.flatMap(({ findings }) => findings.map(({ id }) => ({ finding_id: id,
        disposition: 'resolved' as const, evidence: 'Provisioning and verification succeeded on the unchanged commit.' }))) };
  } };
  const { service, mission } = setup('qa-infrastructure-retry', executor);
  try {
    service.commissionQA(mission.id, firstCommit);
    const [blocked] = await waitFor(service, mission.id, 1);
    assert.equal(blocked.status, 'completed');
    assert.equal(blocked.readiness, 'not_ready');
    // A newer engineering delivery that hasn't entered QA doesn't prevent retrying the current candidate.
    seedEngineeringCandidate(service, mission.id, nextCommit);
    service.reassessQA(mission.id, firstCommit.toUpperCase());
    assert.throws(() => service.reassessQA(mission.id, firstCommit), /already active/);
    const [unchanged, recovered] = await waitFor(service, mission.id, 2);
    assert.deepEqual(unchanged, blocked);
    assert.equal(recovered.readiness, 'ready');
    assert.equal(recovered.prior_finding_dispositions[0].source_assessment_id, blocked.assessment_id);
    assert.throws(() => service.reassessQA(mission.id, firstCommit), /already completed an assessment/);
  } finally { await service.close(); }
});
