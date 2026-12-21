import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ConversationService } from '../src/service.ts';
import { createApp } from '../src/app.ts';
import type { AgentUsage } from '../src/agent.ts';
import type { Mission, QAAssessment } from '../src/missions.ts';
import { readCandidateFile } from '../src/qa.ts';
import type { QAExecutor } from '../src/qa.ts';
import type { RepositoryOperations } from '../src/engineering.ts';

const usage: AgentUsage = { requests: 1, input_tokens: 20, cached_input_tokens: 0, output_tokens: 8,
  reasoning_tokens: 2, total_tokens: 28, elapsed_ms: 10, usage_status: 'complete' };
const firstCommit = 'a'.repeat(40), nextCommit = 'b'.repeat(40);
let directory = '';
before(async () => { directory = await mkdtemp(join(tmpdir(), 'factory-qa-')); });
after(async () => { await rm(directory, { recursive: true, force: true }); });

function setup(name: string, executor: QAExecutor) {
  const candidates: string[] = [];
  const repository = { async prepareCandidate(id: string, commitSha: string) {
    candidates.push(commitSha); return { worktreePath: join(directory, id), commitSha };
  }, async removeCandidate() {} } as unknown as RepositoryOperations;
  const service = new ConversationService({ databasePath: join(directory, `${name}.sqlite`), model: 'owner',
    executor: { async run() { return usage; } }, engineeringRepository: repository, qaExecutor: executor });
  const conversation = service.createConversation();
  const mission = service.createMission(conversation.id, { title: 'Assessment mission', objective: 'Inspect delivery',
    requirements: ['Preserve history'], acceptance_criteria: ['Evidence is recorded'], status: 'ready' });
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
    onVerification([{ command: 'npm test', exit_code: 0, summary: 'Tests passed' }]);
    if (fail) throw new Error('verification infrastructure unavailable');
    const disposition = history.flatMap(({ findings }) => findings.map(({ id }) => ({ finding_id: id,
      disposition: 'resolved' as const, evidence: 'Rechecked the cited code at this candidate commit; the defect is absent.' })));
    return { readiness: 'ready_with_findings' as const, summary: 'Coverage reviewed independently',
      findings: [{ id: `finding-${candidate.commitSha[0]}`, severity: 'high' as const, title: 'Evidence gap',
        evidence: 'The required history behavior lacks an integration assertion.', requirement: 'Preserve history' }], dispositions: disposition };
  } };
}

test('QA commissioning persists an independent assessment and reassessment without rewriting earlier findings', async () => {
  const seen: { mission: Mission; commit: string; previous: QAAssessment[] }[] = [];
  const { service, mission, candidates } = setup('qa-history', assessor((brief, commit, previous) => seen.push({ mission: brief, commit, previous })));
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
    const second = service.reassessQA(mission.id, nextCommit);
    assert.equal(second.status, 'queued');
    const history2 = await waitFor(service, mission.id, 2);
    assert.deepEqual(history2[0].findings[0], frozenFinding);
    assert.deepEqual(history2[1].prior_finding_dispositions, [{ finding_id: frozenFinding.id, disposition: 'resolved',
      evidence: 'Rechecked the cited code at this candidate commit; the defect is absent.' }]);
    assert.equal(history2[1].target_commit, nextCommit);
    assert.deepEqual(candidates, [firstCommit, nextCommit]);
    assert.equal(seen[0].mission.objective, 'Inspect delivery');
    assert.deepEqual(seen[0].mission.requirements, ['Preserve history']);
    assert.deepEqual(seen[0].mission.acceptance_criteria, ['Evidence is recorded']);
    assert.equal(seen[1].previous[0].findings[0].id, frozenFinding.id);
    const mutatedView = service.getQAAssessments(mission.id);
    mutatedView[0].findings[0].title = 'client mutation';
    assert.equal(service.getQAAssessments(mission.id)[0].findings[0].title, frozenFinding.title);
    await service.close();
    const reopened = new ConversationService({ databasePath: join(directory, 'qa-history.sqlite'), model: 'owner', executor: { async run() { return usage; } } });
    try { assert.equal(reopened.getMission(mission.id).qa_assessments.length, 2); }
    finally { await reopened.close(); }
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

test('only a new independent assessment can disposition previous findings', async () => {
  const noDisposition: QAExecutor = { model: 'qa', async run(_mission, candidate, _history, _progress, onUsage) {
    onUsage(usage); return { readiness: 'not_ready', summary: 'Not complete', findings: [], dispositions: [] };
  } };
  const { service, mission } = setup('qa-authorization', assessor(() => {}));
  try {
    service.commissionQA(mission.id, firstCommit); await waitFor(service, mission.id, 1);
    await service.close();
    const reopened = new ConversationService({ databasePath: join(directory, 'qa-authorization.sqlite'), model: 'owner',
      executor: { async run() { return usage; } }, engineeringRepository: { async prepareCandidate(_id: string, commitSha: string) {
        return { worktreePath: directory, commitSha };
      } } as unknown as RepositoryOperations, qaExecutor: noDisposition });
    try {
      reopened.reassessQA(mission.id, nextCommit);
      for (let attempt = 0; attempt < 100; attempt++) {
        const assessment = reopened.getMission(mission.id).qa_assessments[1];
        if (assessment.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(reopened.getMission(mission.id).qa_assessments[1].status, 'failed');
      assert.deepEqual(reopened.getMission(mission.id).qa_assessments[0].prior_finding_dispositions, []);
    } finally { await reopened.close(); }
  } finally { await service.close(); }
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
