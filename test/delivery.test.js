import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactory } from '../src/factory.js';
import { web } from '../src/server.js';
import { run } from '../src/process.js';

async function waitFor(factory, id, statuses) {
  for (let n = 0; n < 250; n++) {
    const mission = factory.list().find(item => item.id === id);
    if (mission && statuses.includes(mission.status)) return mission;
    await delay(20);
  }
  assert.fail(JSON.stringify(factory.list()));
}

async function fixture(t, { defective = false, repair = false, stale = false, unchanged = false, followUp, failingQaAttempt, browserGap = false, interruptEngineering = false, recoverAutonomously = false, recoveryTargetNonFastForward = false, recoveryInvestigationFails = false, recoveryFailureType = 'engineering', extraAssessments = 0, maxModelCalls, maxRunMs, slowBriefing = false, lostMergeResponse = false, expectConflict = false, advanceDuringQa = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-v2-test-'));
  const seed = join(root, 'seed');
  const remote = join(root, 'remote');
  const git = (directory, ...args) => run('git', ['-C', directory, '-c', 'commit.gpgSign=false', ...args]);
  await git(root, 'init', '-b', 'main', seed);
  await writeFile(join(seed, 'answer.txt'), '42\n');
  await git(seed, 'add', '.');
  await git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Baseline');
  await git(root, 'clone', '--bare', seed, remote);
  const initial = await git(remote, 'rev-parse', 'main');
  const calls = [];
  const qaDirectories = [];
  const data = join(root, 'factory');
  const repository = 'owner/test';
  let mergedCandidate;
  let target = initial;
  const options = {
    data, repository, base: 'main', maxModelCalls, maxRunMs,
    agent: async (role, instructions, input, { directory, readOnly, record, beforeModel, signal }) => {
      beforeModel();
      calls.push(role);
      if (slowBriefing) await delay(10_000, undefined, { signal });
      record('Model response', { usage: { total_tokens: 10 } });
      if (role === 'Product Owner' && input.commit) {
        assert.equal(readOnly, true);
        assert.equal(await git(directory, 'rev-parse', 'HEAD'), initial);
        assert.equal(await git(directory, 'remote'), '');
        const answer = (await readFile(join(directory, 'answer.txt'), 'utf8')).trim();
        return { answer: `The repository contains answer.txt with the value ${answer}.` };
      }
      if (role === 'Product Owner' && input.messages?.[0].text === 'What does this repo do?') {
        return { inspect: true };
      }
      if (role === 'Product Owner' && input.messages) return {
        objective: 'Set the answer', requirements: ['Set the requested answer'],
        acceptance: ['Read the expected number from answer.txt'], constraints: [], assumptions: []
      };
      if (role === 'Product Owner' && input.guidance) {
        return { guidance: 'Keep the same brief and verify the rounding boundary independently.' };
      }
      if (role === 'Product Owner') return { accepted: true, reason: 'Pod evidence supports the brief.' };
      if (role === 'Mission Owner' && input.blocker && input.completedWork &&
          (recoverAutonomously || recoveryInvestigationFails)) {
        if (recoveryInvestigationFails) throw new Error('Mission Owner investigation failed');
        if (input.blocker.reason === 'Engineering retry failed differently') {
          return { action: 'blocked', summary: 'No remaining viable Engineering approach.' };
        }
        return { action: recoveryFailureType === 'qa' ? 'assurance' : 'engineering',
          summary: 'Continue from the preserved checkout and evidence.' };
      }
      if (role === 'Mission Owner' && input.previousAction) {
        if (input.previousAction === 'resume' && input.recovery.unfinished) {
          return { action: 'assurance', summary: 'Check the saved work.' };
        }
        if (input.previousAction === 'resume') return { action: 'ready', summary: 'Continue verified delivery.' };
        if (input.assessmentFailure?.reason === 'QA runner unavailable') {
          return { action: 'assurance', summary: 'Run independent QA again after the execution failure.' };
        }
        if (qaDirectories.length <= extraAssessments) {
          return { action: 'assurance', summary: 'Check the next outstanding scenario.' };
        }
        if (input.previousAction === 'product') {
          assert.match(input.productGuidance, /rounding boundary/);
          return { action: 'assurance', summary: 'Verify the rounding boundary.' };
        }
        if (input.history.length === 0 && followUp) {
          assert.equal(input.assurance?.passed, failingQaAttempt === 1 ? undefined : true);
          return { action: followUp, summary: 'Check the outstanding edge case.' };
        }
        if (repair && !input.assurance.passed) {
          return { action: 'engineering', summary: 'Correct the value found by QA.' };
        }
        return { action: 'ready', summary: 'Pod recommends delivery.' };
      }
      if (role === 'Mission Owner') return { engineering: 'Update the answer', assurance: 'Read the answer from the candidate' };
      if (role === 'Engineering') {
        assert.match(instructions, /may edit tracked source/);
        assert.ok(!readOnly);
        if (recoveryFailureType === 'policy') {
          throw Object.assign(new Error('Provider flagged the request'), { failure: {
            kind: 'provider-policy', code: 'invalid_prompt', requestId: 'req_simulated'
          } });
        }
        if (recoveryFailureType === 'engineering-again' && input.recovery) {
          throw new Error('Engineering retry failed differently');
        }
        if (interruptEngineering) {
          if (!input.recovery) {
            await writeFile(join(directory, 'answer.txt'), '43\n');
            await writeFile(join(directory, 'preserved.txt'), 'Work before interruption\n');
            if (recoveryTargetNonFastForward) {
              await writeFile(join(seed, 'target.txt'), 'Updated target\n');
              await git(seed, 'add', '--all');
              await git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Advance target');
              await git(seed, 'push', remote, 'main');
              target = await git(remote, 'rev-parse', 'main');
            }
            const error = new Error('Engineering interrupted');
            if (recoveryFailureType === 'transient') error.failure = { kind: 'transient', httpStatus: 503 };
            throw error;
          }
          assert.equal(await readFile(join(directory, 'preserved.txt'), 'utf8'), 'Work before interruption\n');
          if (expectConflict) {
            assert.deepEqual(input.recovery.conflicts, ['answer.txt']);
            assert.match(await readFile(join(directory, 'answer.txt'), 'utf8'), /<<<<<<< HEAD/);
            assert.equal(await git(directory, 'show', ':2:answer.txt'), '43');
            assert.equal(await git(directory, 'show', ':3:answer.txt'), '44');
          }
        }
        if (input.previousAssurance) {
          assert.equal(await git(directory, 'rev-parse', 'HEAD'), input.previousAssurance.candidate);
          assert.equal(await readFile(join(directory, 'answer.txt'), 'utf8'), defective ? '0\n' : '43\n');
          if (followUp === 'engineering') await writeFile(join(directory, 'coverage.txt'), 'Edge case covered\n');
        }
        if (!unchanged) {
          const stillDefective = defective && !(repair && input.previousAssurance);
          await writeFile(join(directory, 'answer.txt'), stillDefective ? '0\n' : '43\n');
        }
        return { summary: 'Set the answer', verification: 'Read the new value', gaps: [] };
      }
      assert.equal(role, 'QA');
      assert.ok(!qaDirectories.includes(directory));
      qaDirectories.push(directory);
      if (recoverAutonomously && recoveryFailureType === 'qa' && qaDirectories.length === 1) {
        throw new Error('QA runner unavailable');
      }
      if (qaDirectories.length === failingQaAttempt) throw Object.assign(new Error('QA process timed out'), {
        failure: { kind: 'structured-response', finishReason: 'length' }
      });
      assert.equal(await git(directory, 'rev-parse', 'HEAD'), input.candidate);
      assert.equal(await git(directory, 'remote'), '');
      assert.equal(input.implementation, undefined);
      assert.equal(input.original, target);
      if (target !== initial) {
        await git(directory, 'merge-base', '--is-ancestor', target, input.candidate);
        assert.equal(await readFile(join(directory, 'target.txt'), 'utf8'), 'Updated target\n');
      }
      const answer = (await readFile(join(directory, 'answer.txt'), 'utf8')).trim();
      if (advanceDuringQa && qaDirectories.length === 1) {
        await advanceTarget();
        for (let n = 0; n < 100; n++) {
          if (factory.list()[0].targetAdvance?.state === 'pending') break;
          await delay(25);
        }
        assert.equal(factory.list()[0].targetAdvance?.state, 'pending');
        // Advance again before the serialized runner consumes the notification.
        await writeFile(join(seed, 'second.txt'), 'Second target revision\n');
        await git(seed, 'add', '--all');
        await git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Advance again');
        await git(seed, 'push', remote, 'main');
        target = await git(remote, 'rev-parse', 'main');
      }
      return { passed: answer === (unchanged ? '42' : '43'), findings: `Saw ${answer}`, verification: 'Read answer.txt',
        gaps: browserGap ? ['Could not verify form submission in Chromium'] : []
      };
    },
    remote: {
      remote,
      async lookup() {
        return {
          state: mergedCandidate ? 'MERGED' : 'OPEN',
          headRefOid: mergedCandidate?.candidate, headRefName: mergedCandidate?.branch,
          baseRefName: 'main', mergeCommit: { oid: mergedCandidate?.candidate }
        };
      },
      async publish({ branch, candidate, assurance }) {
        calls.push('Publish');
        assert.equal(assurance.candidate, candidate);
        assert.equal(await git(remote, 'rev-parse', branch), candidate);
        return { number: 1, url: 'https://github.com/owner/test/pull/1', branch };
      },
      async waitForChecks(number, branch, candidate) {
        calls.push('CI');
        const content = await git(remote, 'show', `${branch}:answer.txt`);
        assert.equal(content, '43');
        assert.equal(await git(remote, 'rev-parse', branch), candidate);
        return [{ name: 'test', state: 'SUCCESS' }];
      },
      async merge(number, candidate, expectedBase) {
        calls.push('Merge');
        assert.equal(expectedBase, target);
        if (stale) throw new Error('Candidate SHA no longer matches PR head');
        await git(remote, 'update-ref', 'refs/heads/main', candidate, target);
        if (lostMergeResponse) {
          const branch = await git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/factory');
          mergedCandidate = { branch, candidate };
          throw new Error('Lost merge response after GitHub merged');
        }
        return candidate;
      },
      async deployment() { return { state: 'not-configured' }; }
    }
  };
  let factory = createFactory(options);
  const server = web({
    list: () => factory.list(), submit: (...args) => factory.submit(...args), resume: id => factory.resume(id), cancel: id => factory.cancel(id)
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    factory.close();
    await rm(root, { recursive: true, force: true });
  });
  function restart() {
    factory.close();
    factory = createFactory(options);
    return factory;
  }
  async function advanceTarget({ conflict = false } = {}) {
    await writeFile(join(seed, 'target.txt'), 'Updated target\n');
    if (conflict) await writeFile(join(seed, 'answer.txt'), '44\n');
    await git(seed, 'add', '--all');
    await git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Advance target');
    await git(seed, 'push', remote, 'main');
    target = await git(remote, 'rev-parse', 'main');
    return target;
  }
  return { factory, calls, git, remote, initial, url, restart, advanceTarget };
}

async function submit(url, text = 'Please set the answer.') {
  const response = await fetch(`${url}/api/missions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text })
  });
  assert.equal(response.status, 202);
  return (await response.json()).id;
}

test('web request progresses through independent assurance, CI, and merge', async (t) => {
  const { factory, calls, git, remote, url } = await fixture(t);
  assert.match(await (await fetch(url)).text(), /Send to Product Owner/);
  const id = await submit(url);
  const mission = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.deepEqual(calls, ['Product Owner', 'Mission Owner', 'Engineering', 'QA', 'Mission Owner',
    'Product Owner', 'Publish', 'CI', 'Merge']);
  assert.equal(mission.assurance.briefId, mission.briefId);
  assert.equal(await git(remote, 'rev-parse', 'main'), mission.mergeCommit);
  assert.equal(mission.deployment.state, 'not-configured');
});

test('a QA finding prevents publication even when the Mission Owner recommends delivery', async (t) => {
  const { factory, calls, git, remote, initial, url } = await fixture(t, { defective: true });
  const mission = await waitFor(factory, await submit(url), ['blocked']);
  assert.deepEqual(calls, ['Product Owner', 'Mission Owner', 'Engineering', 'QA', 'Mission Owner']);
  assert.match(mission.events.at(-1).message, /requires a passing independent assessment/);
  assert.equal(mission.assurance.passed, false);
  assert.equal(await git(remote, 'rev-parse', 'main'), initial);
});

test('a rejected SHA-conditional merge leaves the mission blocked', async (t) => {
  const { factory, git, remote, initial, url } = await fixture(t, { stale: true });
  const mission = await waitFor(factory, await submit(url), ['blocked']);
  assert.match(mission.events.at(-1).message, /SHA no longer matches/);
  assert.equal(await git(remote, 'rev-parse', 'main'), initial);
});

test('a verified unchanged base satisfies the mission without a PR', async (t) => {
  const { factory, calls, initial, url } = await fixture(t, { unchanged: true });
  const mission = await waitFor(factory, await submit(url), ['satisfied']);
  assert.equal(mission.candidate, initial);
  assert.equal(mission.assurance.candidate, initial);
  assert.ok(!calls.includes('Publish'));
});

test('a repository question returns the Product Owner answer without a delivery pod', async (t) => {
  const { factory, calls, git, remote, initial, url } = await fixture(t);
  const id = await submit(url, 'What does this repo do?');
  const mission = await waitFor(factory, id, ['answered', 'blocked']);
  assert.equal(mission.status, 'answered', JSON.stringify(mission.events));
  const [visible] = await (await fetch(`${url}/api/missions`)).json();
  assert.equal(visible.answer, 'The repository contains answer.txt with the value 42.');
  assert.deepEqual(calls, ['Product Owner', 'Product Owner']);
  assert.deepEqual(mission.events.at(-1).evidence, { repository: 'owner/test', commit: initial });
  assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main');
});

test('a QA rejection triggers Engineering remediation and fresh QA before publication', async (t) => {
  const { factory, calls, git, remote, url } = await fixture(t, { defective: true, repair: true });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.deepEqual(calls, [
    'Product Owner', 'Mission Owner', 'Engineering', 'QA', 'Mission Owner',
    'Engineering', 'QA', 'Mission Owner', 'Product Owner', 'Publish', 'CI', 'Merge'
  ]);
  const assessments = mission.events.filter(event => event.role === 'QA' &&
    event.message === 'Independent assessment recorded').map(event => event.evidence);
  assert.deepEqual(assessments.map(item => item.passed), [false, true]);
  assert.notEqual(assessments[0].candidate, assessments[1].candidate);
  assert.equal(assessments[1].candidate, await git(remote, 'rev-parse', 'main'));
  assert.equal(mission.acceptance.candidate, assessments[1].candidate);
});

test('Mission Owner requests additional independent QA on the same candidate after a pass', async (t) => {
  const { factory, calls, url } = await fixture(t, { followUp: 'assurance' });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  const reports = mission.events.filter(event => event.message === 'Independent assessment recorded');
  assert.equal(reports.length, 2);
  assert.equal(reports[0].evidence.candidate, reports[1].evidence.candidate);
  assert.match(mission.events.filter(event => event.message === 'Commissioned independent QA')[1].evidence.guidance,
    /outstanding edge case/);
});

test('Mission Owner commissions outstanding Engineering work after QA passes', async (t) => {
  const { factory, git, remote, url } = await fixture(t, { followUp: 'engineering' });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(await git(remote, 'show', 'main:coverage.txt'), 'Edge case covered');
  const reports = mission.events.filter(event => event.message === 'Independent assessment recorded');
  assert.deepEqual(reports.map(report => report.evidence.passed), [true, true]);
  assert.notEqual(reports[0].evidence.candidate, reports[1].evidence.candidate);
  assert.equal(mission.acceptance.candidate, reports[1].evidence.candidate);
});

test('Mission Owner can obtain product guidance before deciding on a verification follow-up', async (t) => {
  const { factory, calls, url } = await fixture(t, { followUp: 'product' });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
  assert.match(mission.events.find(event => event.message === 'Recorded product guidance').evidence.guidance,
    /rounding boundary/);
});

test('a QA execution failure is recorded separately and can trigger a fresh assessment', async (t) => {
  const { factory, calls, url } = await fixture(t, { followUp: 'assurance', failingQaAttempt: 1 });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
  assert.match(mission.events.find(event => event.message === 'Independent assessment failed to complete').evidence.reason,
    /timed out/);
});

test('an earlier QA pass cannot authorize delivery after reassessment fails', async (t) => {
  const { factory, calls, git, remote, initial, url } = await fixture(t, {
    followUp: 'assurance', failingQaAttempt: 2
  });
  const mission = await waitFor(factory, await submit(url), ['blocked', 'delivered']);
  assert.equal(mission.status, 'blocked');
  assert.equal(mission.assurance, undefined);
  assert.ok(mission.events.some(event => event.message === 'Independent assessment recorded' && event.evidence.passed));
  assert.ok(!calls.includes('Publish'));
  assert.equal(await git(remote, 'rev-parse', 'main'), initial);
});

test('material browser coverage gaps prevent publication even if QA reports a pass', async (t) => {
  const { factory, calls, url } = await fixture(t, { browserGap: true });
  const mission = await waitFor(factory, await submit(url), ['blocked', 'delivered']);
  assert.equal(mission.status, 'blocked');
  assert.equal(mission.assurance.reportedPassed, true);
  assert.equal(mission.assurance.passed, false);
  assert.deepEqual(mission.assurance.gaps, ['Could not verify form submission in Chromium']);
  assert.match(mission.events.at(-1).message, /Could not verify form submission in Chromium/);
  assert.ok(!calls.includes('Publish'));
});

async function resume(url, id) {
  const response = await fetch(`${url}/api/missions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, resume: true })
  });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).id, id);
}


test('recoverable Engineering failure is investigated and autonomously continued with preserved work', async (t) => {
  const { factory, calls, git, remote, url } = await fixture(t, {
    interruptEngineering: true, recoverAutonomously: true
  });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.match(mission.events.find(e => e.message === 'Investigated execution failure').evidence.summary, /preserved/);
  assert.ok(mission.events.some(e => e.message === 'Continuing autonomously from preserved work'));
  assert.equal(await git(remote, 'show', 'main:preserved.txt'), 'Work before interruption');
  assert.equal(calls.filter(role => role === 'Engineering').length, 2);
});

test('autonomous recovery integrates an advanced target and preserves unfinished work', async (t) => {
  const { factory, git, remote, url } = await fixture(t, {
    interruptEngineering: true, recoverAutonomously: true, recoveryTargetNonFastForward: true
  });
  const mission = await waitFor(factory, await submit(url), ['blocked', 'delivered']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.ok(mission.events.some(e => e.message === 'Integrated current target branch'));
  assert.ok(mission.events.some(e => e.message === 'Continuing autonomously from preserved work'));
  assert.equal(await git(remote, 'show', 'main:target.txt'), 'Updated target');
  assert.equal(await git(remote, 'show', 'main:preserved.txt'), 'Work before interruption');
});

test('QA runner failure can autonomously continue with assurance', async (t) => {
  const { factory, calls, url } = await fixture(t, { recoverAutonomously: true, recoveryFailureType: 'qa' });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.ok(mission.events.some(e => e.message === 'Reported delivery outcome' && e.evidence.action === 'assurance'));
  assert.ok(calls.filter(role => role === 'QA').length >= 2);
  assert.ok(mission.events.some(e => e.message === 'Independent assessment failed to complete' && /QA runner unavailable/.test(e.evidence.reason)));
});

test('a materially different Engineering retry failure is investigated with both causes retained', async (t) => {
  const { factory, url } = await fixture(t, { interruptEngineering: true, recoverAutonomously: true, recoveryFailureType: 'engineering-again' });
  const mission = await waitFor(factory, await submit(url), ['blocked']);
  assert.ok(mission.events.some(e => e.evidence?.reason === 'Engineering retry failed differently'));
  const secondInvestigation = mission.events.filter(e => e.message === 'Investigated execution failure');
  assert.equal(secondInvestigation.length, 2);
  assert.match(mission.blocker.reason, /Engineering retry failed differently/);
});

test('Mission Owner investigation error is recorded without replacing the execution cause', async (t) => {
  const { factory, url } = await fixture(t, { interruptEngineering: true, recoverAutonomously: true, recoveryInvestigationFails: true });
  const mission = await waitFor(factory, await submit(url), ['blocked']);
  assert.match(mission.blocker.reason, /Engineering interrupted/);
  const investigation = mission.events.find(e => e.message === 'Failure investigation could not complete');
  assert.match(investigation.evidence.reason, /Mission Owner investigation failed/);
  assert.match(investigation.evidence.blocker.reason, /Engineering interrupted/);
});

test('a blocked mission resumes after restart with uncommitted work and usage preserved', async (t) => {
  const { factory, calls, git, remote, url, restart } = await fixture(t, { interruptEngineering: true });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.match(blocked.blocker.reason, /Engineering interrupted/);
  const reopened = restart();
  await resume(url, id);
  const mission = await waitFor(reopened, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.deepEqual(mission.events.slice(0, blocked.events.length), blocked.events);
  assert.equal(await git(remote, 'show', 'main:preserved.txt'), 'Work before interruption');
  assert.equal(calls.filter(role => role === 'Engineering').length, 2);
  assert.equal(mission.assurance.candidate, mission.candidate);
});

test('delivery can go beyond three attempts when the model call budget allows it', async (t) => {
  const { factory, calls, url } = await fixture(t, { extraAssessments: 4 });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(calls.filter(role => role === 'QA').length, 5);
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
});

test('missions have no default model call budget and report resource usage', async (t) => {
  const { factory, calls, url } = await fixture(t, { extraAssessments: 4 });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.ok(calls.length > 5);
  const usage = mission.events.filter(event => event.message === 'Model response');
  assert.ok(usage.length > 10);
  assert.equal(usage.reduce((total, event) => total + event.evidence.usage.total_tokens, 0), usage.length * 10);
  assert.ok(mission.events.some(event => event.message === 'Reported delivery outcome'));
  const resources = mission.events.find(event => event.message === 'Reported delivery outcome').evidence;
  assert.equal(resources.modelCallsUsed, undefined);
  assert.ok(mission.events.some(event => event.message === 'Model response' && event.evidence.usage.total_tokens === 10));
});

test('model call exhaustion blocks safely and resume starts a new budget with fresh QA', async (t) => {
  const { factory, calls, url } = await fixture(t, { maxModelCalls: 5 });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.match(blocked.blocker.reason, /model call limit/);
  assert.equal(calls.length, 5);
  assert.ok(!calls.includes('Publish'));
  await resume(url, id);
  const mission = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(mission.candidate, blocked.candidate);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
});

test('resume reconciles an already merged PR without publishing or merging again', async (t) => {
  const { factory, calls, url } = await fixture(t, { lostMergeResponse: true });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.match(blocked.blocker.reason, /Lost merge response/);
  await resume(url, id);
  const mission = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(mission.mergeCommit, blocked.candidate);
  assert.equal(calls.filter(role => role === 'Publish').length, 1);
  assert.equal(calls.filter(role => role === 'Merge').length, 1);
});

test('missions are commissioned and progress concurrently with isolated pods, accounting, and delivery', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'concurrent-missions-'));
  const seed = join(root, 'seed');
  const remoteDir = join(root, 'remote');
  const data = join(root, 'factory');
  const git = (cwd, ...args) => run('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await git(root, 'init', '-b', 'main', seed);
  await writeFile(join(seed, 'baseline.txt'), 'base\n');
  await git(seed, 'add', '.'); await git(seed, 'commit', '-m', 'baseline');
  await git(root, 'clone', '--bare', seed, remoteDir);
  const active = new Map();
  const qaWorkspaces = new Map();
  let entered = 0;
  const failed = new Set();
  let release;
  const rendezvous = new Promise(resolve => { release = resolve; });
  let failureMission;
  const agent = async (role, instructions, input, { directory, readOnly, beforeModel, record, signal }) => {
    beforeModel();
    record('Model response', { usage: { total_tokens: 5 } });
    const id = directory?.split('/').at(-2);
    if (role === 'Product Owner' && input.messages) {
      await delay(15);
      return { objective: 'Make a mission-specific change', requirements: ['Write a unique mission file'], acceptance: ['QA reads that file'], constraints: [], assumptions: [] };
    }
    if (role === 'Mission Owner' && input.blocker && input.completedWork) return { action: 'engineering', summary: 'Retry this mission only from its own checkout.' };
    if (role === 'Mission Owner' && input.previousAction === 'resume' && input.recovery?.unfinished) return { action: 'engineering', summary: 'Continue recovered work.' };
    if (role === 'Mission Owner' && input.previousAction === 'resume') return { action: 'ready', summary: 'Continue verified delivery.' };
    if (role === 'Mission Owner' && input.assurance === undefined && input.resources === undefined) return { engineering: 'Create unique file', assurance: 'Verify unique file' };
    if (role === 'Mission Owner' && input.blocker && input.completedWork) return { action: 'engineering', summary: 'Retry this mission only from its own checkout.' };
    if (role === 'Mission Owner' && input.previousAction === 'resume' && input.recovery?.unfinished) return { action: 'engineering', summary: 'Continue recovered work.' };
    if (role === 'Mission Owner' && input.previousAction === 'resume') return { action: 'ready', summary: 'Continue verified delivery.' };
    if (role === 'Engineering') {
      const missionId = directory.split('/').at(-2);
      if (missionId === failureMission && !input.recovery) {
        failed.add(missionId);
        throw new Error('intentional mission-local failure');
      }
      await writeFile(join(directory, `mission-${missionId}.txt`), missionId + '\n');
      active.set(missionId, directory);
      entered++;
      if (entered === 2) release();
      await Promise.race([rendezvous, delay(2000).then(() => { throw new Error('missions did not overlap'); })]);
      return { summary: 'created isolated change', verification: 'write file', gaps: [] };
    }
    if (role === 'QA') {
      const missionId = directory.split('/').at(-2);
      qaWorkspaces.set(missionId, directory);
      const entries = await import('node:fs/promises').then(fs => fs.readdir(directory));
      assert.ok(entries.includes(`mission-${missionId}.txt`), "QA checkout includes this mission isolated change");
      return { passed: true, findings: 'unique mission file is present', verification: 'read file', gaps: [] };
    }
    if (role === 'Mission Owner' && input.resources) return { action: 'ready', summary: 'verified' };
    if (role === 'Product Owner') return { accepted: true, reason: 'verified' };
    throw new Error(`Unexpected ${role}`);
  };
  const published = new Map();
  let mergeLock = Promise.resolve();
  let reconciledBase;
  let mergedCount = 0;
  const publicationConflicts = [];
  const factory = createFactory({ data, repository: 'owner/test', base: 'main', agent, remote: {
    remote: remoteDir,
    async lookup() { return { state: 'OPEN' }; },
    async publish({ branch, candidate, assurance }) { assert.equal(assurance.candidate, candidate); published.set(branch, candidate); return { number: branch, url: `https://example/${branch}`, branch }; },
    async waitForChecks(_n, branch, candidate) { assert.equal(published.get(branch), candidate); return [{ name: 'test', state: 'SUCCESS' }]; },
    async merge(_n, candidate, base) { let unlock; const prior = mergeLock; mergeLock = new Promise(resolve => { unlock = resolve; }); await prior; try { const head = await git(remoteDir, 'rev-parse', 'main'); if (head !== base) { publicationConflicts.push({ expected: base, actual: head }); assert.equal(head, reconciledBase); const tempWork = join(root, `merge-work-${mergedCount++}`); await run('git', ['clone', remoteDir, tempWork]); const attempt = await run('git', ['-C', tempWork, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'merge', '--no-edit', candidate]).catch(error => error); if (attempt instanceof Error) { const conflicted = await git(tempWork, 'diff', '--name-only', '--diff-filter=U').catch(() => ''); assert.equal(conflicted, '', 'same-target conflict must not silently publish'); throw new Error(`publication conflict requires reconciliation: ${conflicted || attempt.message}`); } await run('git', ['-C', tempWork, 'push', 'origin', 'main']); const integrated = await git(remoteDir, 'rev-parse', 'main'); reconciledBase = integrated; return integrated; } await git(remoteDir, 'update-ref', 'refs/heads/main', candidate, base); reconciledBase = candidate; return candidate; } finally { unlock(); } },
    async deployment() { return { state: 'not-configured' }; }
  }});
  t.after(async () => { factory.close(); await rm(root, { recursive: true, force: true }); });
  const first = factory.submit('first request');
  const second = factory.submit('second request');
  failureMission = second;
  // First reaches Engineering while second deliberately fails and recovers in its own pod.
  await Promise.all([waitFor(factory, first, ['delivered']), waitFor(factory, second, ['delivered'])]);
  assert.ok(failed.has(second), 'one mission independently failed before recovery');
  const outcomes = [factory.list().find(item => item.id === first), factory.list().find(item => item.id === second)];
  assert.ok(entered >= 2, 'Engineering missions overlapped');
  assert.ok(publicationConflicts.length >= 1 || outcomes.some(mission => mission.events.some(event => event.message === 'Publication target advance integrated; independent verification required')), 'stale targets are reconciled before safe delivery');
  assert.equal(await git(remoteDir, 'rev-parse', 'main'), reconciledBase);
  assert.notEqual(active.get(first), active.get(second));
  assert.notEqual(qaWorkspaces.get(first), qaWorkspaces.get(second));
  assert.deepEqual(outcomes.map(item => item.status), ['delivered', 'delivered'], JSON.stringify(outcomes.map(item => item.events)));
  for (const mission of outcomes) {
    assert.ok(mission.events.some(event => event.evidence?.usage?.total_tokens > 0));
    assert.ok(mission.assurance?.passed);
    assert.ok(mission.candidate);
  }
});

test('cancelled missions remain terminal after startup recovery', async (t) => {
  const { factory, url, restart } = await fixture(t, { slowBriefing: true });
  const id = await submit(url);
  await waitFor(factory, id, ['briefing']);
  await fetch(`${url}/api/missions/${id}/cancel`, { method: 'POST' });
  await waitFor(factory, id, ['cancelled']);
  const recovered = restart().list().find(item => item.id === id);
  assert.equal(recovered.status, 'cancelled');
  assert.match(recovered.blocker.reason, /cancelled by request/);
});

test('an external cancellation aborts active model work and is exposed over HTTP', async (t) => {
  const { factory, url } = await fixture(t, { slowBriefing: true });
  const id = await submit(url);
  await waitFor(factory, id, ['briefing']);
  const response = await fetch(`${url}/api/missions/${id}/cancel`, { method: 'POST' });
  assert.equal(response.status, 202);
  const mission = await waitFor(factory, id, ['cancelled']);
  assert.match(mission.blocker.reason, /cancelled by request/);
});

test('the run deadline cancels agent work and records a resource blocker', async (t) => {
  const { factory, calls, url } = await fixture(t, { maxRunMs: 50, slowBriefing: true });
  const mission = await waitFor(factory, await submit(url), ['blocked']);
  assert.match(mission.blocker.reason, /execution time limit/);
  assert.deepEqual(calls, ['Product Owner']);
});

test('resume incorporates an advanced target and independently verifies the combined candidate', async (t) => {
  const { factory, calls, git, remote, url, advanceTarget } = await fixture(t, { maxModelCalls: 5 });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.ok(blocked.assurance.passed);
  const latest = await advanceTarget();
  await resume(url, id);
  const mission = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.notEqual(mission.candidate, blocked.candidate);
  assert.equal(mission.integratedBase, latest);
  assert.equal(await git(remote, 'show', 'main:answer.txt'), '43');
  assert.equal(await git(remote, 'show', 'main:target.txt'), 'Updated target');
  assert.equal(mission.assurance.candidate, mission.candidate);
  await git(remote, 'merge-base', '--is-ancestor', blocked.candidate, mission.candidate);
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
});

test('resume checkpoints unfinished work and gives target conflicts to Engineering before QA', async (t) => {
  const { factory, calls, git, remote, url, advanceTarget } = await fixture(t, {
    interruptEngineering: true, expectConflict: true
  });
  const id = await submit(url);
  await waitFor(factory, id, ['blocked']);
  const latest = await advanceTarget({ conflict: true });
  await resume(url, id);
  const mission = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(mission.integratedBase, latest);
  assert.equal(await git(remote, 'show', 'main:preserved.txt'), 'Work before interruption');
  assert.equal(await git(remote, 'show', 'main:target.txt'), 'Updated target');
  assert.equal(mission.assurance.candidate, mission.candidate);
  assert.deepEqual(calls.slice(-7), ['Engineering', 'QA', 'Mission Owner', 'Product Owner', 'Publish', 'CI', 'Merge']);
  assert.deepEqual(mission.events.find(event => event.message === 'Target integration needs conflict resolution').evidence.paths,
    ['answer.txt']);
});

test('a provider policy rejection is recorded and cannot trigger an automatic or manual retry', async (t) => {
  const { factory, calls, url } = await fixture(t, {
    recoverAutonomously: true, recoveryFailureType: 'policy'
  });
  const id = await submit(url);
  const mission = await waitFor(factory, id, ['blocked']);
  assert.equal(mission.blocker.failure.kind, 'provider-policy');
  assert.equal(mission.blocker.failure.requestId, 'req_simulated');
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.throws(() => factory.resume(id), /requires review/);
  assert.ok(!calls.includes('Publish'));
});

test('a transient provider failure is passed to the Mission Owner and recovery keeps the work', async (t) => {
  const { factory, git, remote, url } = await fixture(t, {
    interruptEngineering: true, recoverAutonomously: true, recoveryFailureType: 'transient'
  });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  const event = mission.events.find(item => item.message === 'Execution failure detected');
  assert.equal(event.evidence.failure.kind, 'transient');
  assert.equal(event.evidence.failure.httpStatus, 503);
  assert.equal(await git(remote, 'show', 'main:preserved.txt'), 'Work before interruption');
});

test('active target reconciliation integrates the newest tip and obtains fresh QA', async t => {
  const { factory, calls, git, remote, url } = await fixture(t, { advanceDuringQa: true });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(mission.targetAdvance.state, 'integrated');
  assert.equal(mission.targetAdvance.revision, mission.integratedBase);
  assert.equal(await git(remote, 'show', 'main:second.txt'), 'Second target revision');
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
  assert.equal(mission.assurance.candidate, mission.candidate);
});
