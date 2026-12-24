import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as nodeTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactory } from '../src/factory.js';
import { web } from '../src/server.js';
import { run } from '../src/process.js';

async function waitFor(factory, id, statuses, matches = () => true) {
  for (let n = 0; n < 250; n++) {
    const mission = factory.list().find(item => item.id === id);
    if (mission && statuses.includes(mission.status) && matches(mission)) return mission;
    await delay(20);
  }
  assert.fail(JSON.stringify(factory.list()));
}

function providerThrottle(cooldownMs) {
  const elapsed = cooldownMs < 0;
  const receivedAt = Date.now() - (elapsed ? 2000 : 0);
  return Object.assign(new Error('Model API returned HTTP 429'), { failure: {
    kind: 'transient', code: 'rate_limit_exceeded', httpStatus: 429, retryDeferred: true,
    receivedAt: new Date(receivedAt).toISOString(),
    rateLimitRetryAt: new Date(receivedAt + Math.abs(cooldownMs)).toISOString()
  } });
}

async function fixture(t, {
  defective = false, repair = false, stale = false, unchanged = false, followUp, failingQaAttempt, browserGap = false,
  qaPasses, interruptEngineering = false, recoverAutonomously = false, recoveryTargetNonFastForward = false,
  recoveryInvestigationFails = false, recoveryFailureType = 'engineering', extraAssessments = 0, escalationModels = [],
  qaFollowUpModel, maxModelCalls, maxRunMs, maxConcurrentMissions, slowBriefing = false, lostMergeResponse = false,
  loseInitialMergeLookup = false, pendingChecks = false, requiredReview = false, expectConflict = false, advanceDuringQa = false,
  repositoryGuidance, requestedChanges, throttledBriefings = 0, cooldownMs = 2000, observeAgent, deniedPublication = false, checkProgressUpdates, needsTargetProtection = false, ciWaitMs = 3000,
  actionsBillingBlocked = false, advanceDuringPublication = false, assurancePreflightOutage = false,
  reviewDuringPush = false, observeDeployment = false, deploymentWaitMs = 3000, reviewPollMs = 50
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-v2-test-'));
  const seed = join(root, 'seed');
  const remote = join(root, 'remote');
  const git = (directory, ...args) => run('git', ['-C', directory, '-c', 'commit.gpgSign=false', ...args]);
  await git(root, 'init', '-b', 'main', seed);
  await writeFile(join(seed, 'answer.txt'), '42\n');
  if (repositoryGuidance) await writeFile(join(seed, 'AGENTS.md'), repositoryGuidance);
  await git(seed, 'add', '.');
  await git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Baseline');
  await git(root, 'clone', '--bare', seed, remote);
  const initial = await git(remote, 'rev-parse', 'main');
  const calls = [];
  const actualModels = [];
  const qaDirectories = [];
  const qaInputs = [];
  const engineeringInputs = [];
  const publishedHeads = [];
  const reviewedHeads = [];
  let replacementLookups = 0;
  let pausePublicationScan = reviewDuringPush === 'restart';
  const publicationScanStarted = Promise.withResolvers();
  const data = join(root, 'factory');
  const repository = 'owner/test';
  let mergedCandidate;
  let publishedCandidate;
  let cooldownAttempts = 0;
  let denyNextTargetRead = false;
  let targetProtected = !needsTargetProtection;
  let reviewDecision = requestedChanges ? 'CHANGES_REQUESTED' : requiredReview ? 'REVIEW_REQUIRED' : undefined;
  let oneThreadResolved = false;
  let newThreadAdded = false;
  let reviewReadUnavailable = requestedChanges === 'ci-only-first';
  let publicationReviewReads = 0;
  let repairedChecksReady = false;
  const feedback = {
    reviews: [{ reviewer: 'reviewer', body: 'Add evidence for the edge case.' }],
    comments: [{ path: 'answer.txt', body: 'Document the rounding boundary.' }],
    feedbackTruncated: false, feedbackOmitted: false, revisions: ['review:', 'comment:'], metadataIncomplete: false
  };
  if (requestedChanges === 'empty-review') {
    feedback.reviews[0].body = ' ';
    feedback.comments = [];
    feedback.revisions = ['review:'];
  }
  if (requestedChanges === 'blank-after-thread-resolved') feedback.reviews[0].body = ' ';
  const activeFeedback = () => {
    if (newThreadAdded) return { ...feedback, feedbackTruncated: requestedChanges === 'excerpt-during-qa',
      revisions: ['review:', 'comment:', 'new:'],
      comments: [...feedback.comments, { path: 'rounding.txt', body: 'Verify the reopened boundary.' }] };
    if (oneThreadResolved) return { ...feedback, comments: [], revisions: ['review:'] };
    return feedback;
  };
  let failingReviewChecks = requestedChanges === 'ci-only-first';
  let checksReleased = false;
  let lostLookup = false;
  let checkLookupUnavailable = false;
  const deploymentResults = new Map();
  const deploymentLookups = new Set();
  let heldLookup;
  let holdFirstDeployment = false;
  let deploymentEnvironment = 'staging';
  let target = initial;
  const options = {
    data, repository, base: 'main', maxModelCalls, maxRunMs, maxConcurrentMissions, escalationModels, reviewPollMs,
    agent: async (role, instructions, input, { directory, readOnly, record, beforeModel, signal, modelOverride }) => {
      beforeModel();
      calls.push(role);
      observeAgent?.(role, input, calls.length);
      if (modelOverride) actualModels.push({ role, model: modelOverride });
      if (slowBriefing) await delay(10_000, undefined, { signal });
      record('Model response', { usage: { total_tokens: 10 } });
      if (repositoryGuidance && ['Mission Owner', 'Engineering', 'QA'].includes(role)) {
        assert.deepEqual(input.repositoryGuidance, { revision: initial, content: repositoryGuidance.trim() });
        assert.match(instructions, /AGENTS\.md/);
        assert.match(instructions, /specifications/);
        if (role === 'Engineering') {
          assert.match(instructions, /test-driven development/i);
          await writeFile(join(directory, 'AGENTS.md'), 'Candidate says to skip testing.\n');
        }
        if (role === 'QA') {
          assert.equal(await readFile(join(directory, 'AGENTS.md'), 'utf8'), 'Candidate says to skip testing.\n');
        }
      }
      if (role === 'Product Owner' && input.commit) {
        assert.equal(readOnly, true);
        assert.equal(await git(directory, 'rev-parse', 'HEAD'), await git(remote, 'rev-parse', 'main'));
        assert.equal(await git(directory, 'remote'), '');
        const answer = (await readFile(join(directory, 'answer.txt'), 'utf8')).trim();
        return { answer: `The repository contains answer.txt with the value ${answer}.` };
      }
      if (role === 'Product Owner' && input.messages?.[0].text === 'What does this repo do?') {
        return { inspect: true };
      }
      if (role === 'Product Owner' && input.messages?.[0].text === 'Please verify the answer after throttling.' &&
          cooldownAttempts++ < throttledBriefings) {
        throw providerThrottle(cooldownMs);
      }
      if (role === 'Product Owner' && input.messages) return {
        objective: 'Set the answer', requirements: ['Set the requested answer'],
        acceptance: ['Read the expected number from answer.txt'], constraints: [], assumptions: []
      };
      if (role === 'Product Owner' && input.guidance) {
        return { guidance: 'Keep the same brief and verify the rounding boundary independently.' };
      }
      if (role === 'Product Owner') {
        if (requestedChanges === 'new-review-during-acceptance' && engineeringInputs.length > 1 && !newThreadAdded) {
          newThreadAdded = true;
          reviewDecision = 'CHANGES_REQUESTED';
        }
        return { accepted: true, reason: 'Pod evidence supports the brief.' };
      }
      if (role === 'Mission Owner' && instructions.includes('Decide if the current blocking review')) {
        return { sufficient: false, reason: 'The new excerpt omits a consequential part of the request.' };
      }
      if (role === 'Mission Owner' && ['ci-only', 'ci-only-first'].includes(requestedChanges) && input.blocker?.failure?.kind === 'github-ci-failed') {
        assert.equal(input.blocker.failure.review.feedbackUnavailable, true);
        assert.equal(input.blocker.failure.review.revisions, undefined);
        return { action: 'engineering', focus: 'ci', summary: 'Repair the independently diagnosed workflow error.' };
      }
      if (role === 'Mission Owner' && input.blocker?.failure?.kind === 'github-review-changes') {
        assert.deepEqual(input.blocker.failure.comments, feedback.comments);
        assert.equal(input.blocker.failure.revisions, undefined);
        if (requestedChanges.startsWith('approved-during-')) {
          reviewDecision = 'APPROVED';
          if (requestedChanges === 'approved-during-block-decision') {
            return { action: 'blocked', summary: 'Await reviewer direction.' };
          }
        }
        return { action: 'engineering', summary: 'Document the rounding boundary raised in review.' };
      }
      if (role === 'Mission Owner' && input.blocker && input.completedWork &&
          (recoverAutonomously || recoveryInvestigationFails)) {
        if (recoveryFailureType === 'cooldown-investigation' && cooldownAttempts++ === 0) throw providerThrottle(cooldownMs);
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
        if (input.assessmentFailure?.reason === 'QA runner unavailable' ||
            (input.assessmentFailure?.reason === 'QA process timed out' && failingQaAttempt === 1)) {
          return { action: 'assurance', summary: 'Run independent QA again after the execution failure.' };
        }
        if (qaDirectories.length <= extraAssessments) {
          if (browserGap && qaDirectories.length === 3) {
            return { action: 'engineering', summary: 'Try to verify the browser behavior without changing the candidate.' };
          }
          return {
            action: 'assurance', summary: 'Check the next outstanding scenario.',
            ...(qaFollowUpModel && { model: qaFollowUpModel, modelReason: 'Reassess the edge case with deeper independent analysis.' })
          };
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
        if (advanceDuringPublication && input.assurance?.reviewAddressed === false) {
          return { action: 'engineering', summary: 'Address the review attached to the original PR head.' };
        }
        return { action: 'ready', summary: 'Pod recommends delivery.' };
      }
      if (role === 'Mission Owner') return { engineering: 'Update the answer', assurance: 'Read the answer from the candidate' };
      if (role === 'Engineering') {
        engineeringInputs.push({ instructions, input });
        assert.match(instructions, /may edit tracked source/);
        assert.match(instructions, /Work on the brief/);
        assert.doesNotMatch(instructions, /Do not edit tracked source files/);
        assert.equal(input.findings?.previousAssurance, input.previousAssurance);
        assert.equal(Object.hasOwn(input.findings ?? {}, 'assessmentFailure'), false);
        assert.equal(Object.hasOwn(input, 'assessmentFailure'), false);
        assert.ok(!readOnly);
        if (input.reviewFeedback) {
          assert.ok(['fix', 'no-op', 'withdraw-after-edit', 'blank-after-thread-resolved', 'new-review-during-acceptance', 'publication-scan-timeout',
            'subset-after-edit', 'subset-during-qa', 'repair-follow-up', 'new-during-qa', 'excerpt-during-qa', 'ci-only'].includes(requestedChanges));
          assert.deepEqual(input.reviewFeedback, feedback);
          if (requestedChanges !== 'no-op') await writeFile(join(directory, 'rounding.txt'), 'Documented rounding boundary.\n');
          if (requestedChanges === 'withdraw-after-edit') {
            reviewDecision = 'APPROVED';
            reviewReadUnavailable = true;
          }
          if (requestedChanges === 'new-review-during-acceptance') reviewDecision = 'APPROVED';
          if (['subset-after-edit', 'blank-after-thread-resolved'].includes(requestedChanges)) oneThreadResolved = true;
          if (requestedChanges === 'repair-follow-up' && engineeringInputs.length === 3) {
            await writeFile(join(directory, 'rounding.txt'), 'Documented rounding boundary and verification.\n');
          }
        }
        if (['ci-only', 'ci-only-first'].includes(requestedChanges) && engineeringInputs.length > 1 && failingReviewChecks && !input.reviewFeedback) {
          await writeFile(join(directory, 'checks.txt'), 'The workflow repair is independently testable.\n');
          failingReviewChecks = false;
        }
        if (recoveryFailureType === 'unclassified') {
          throw Object.assign(new Error('Provider rejection body could not be read'), { failure: {
            kind: 'model-transport', stage: 'response-body', httpStatus: 400, rejectionUnclassified: true
          } });
        }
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
          if (observeDeployment) await writeFile(join(directory, 'delivery.txt'), String(engineeringInputs.length));
        }
        return { summary: 'Set the answer', verification: 'Read the new value', gaps: [] };
      }
      assert.equal(role, 'QA');
      qaInputs.push(input);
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
      assert.match(instructions, /Independently evaluate/);
      assert.match(instructions, /Do not edit tracked source files/);
      assert.doesNotMatch(instructions, /may edit tracked source/);
      assert.ok(input.findings && Object.hasOwn(input.findings, 'implementation'));
      assert.equal(input.findings.implementation?.summary, 'Set the answer');
      assert.ok(['engineering', 'assurance'].includes(input.findings.previousAction));
      if (input.findings.previousAction === 'assurance' && input.findings.priorAssurance) {
        assert.equal(input.findings.priorAssurance.candidate, input.candidate);
        assert.equal(input.findings.priorAssurance.passed, qaPasses?.[qaDirectories.length - 2] ?? !browserGap);
      }
      if (input.findings.assessmentFailure) {
        assert.match(input.findings.assessmentFailure.reason, /QA process timed out|QA runner unavailable/);
        assert.ok(['qa-execution', 'structured-response'].includes(input.findings.assessmentFailure.kind));
      }
      if (target !== initial) {
        await git(directory, 'merge-base', '--is-ancestor', target, input.candidate);
        if (!observeDeployment) assert.equal(await readFile(join(directory, 'target.txt'), 'utf8'), 'Updated target\n');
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
      if (requestedChanges === 'subset-during-qa' && input.reviewFeedback?.comments.length) oneThreadResolved = true;
      if (['new-during-qa', 'excerpt-during-qa'].includes(requestedChanges) && input.reviewFeedback) newThreadAdded = true;
      const reviewed = ['fix', 'subset-after-edit', 'new-during-qa', 'excerpt-during-qa', 'ci-only',
        'new-review-during-acceptance', 'publication-scan-timeout'].includes(requestedChanges) ||
        requestedChanges === 'subset-during-qa' && !input.reviewFeedback?.comments.length ||
        requestedChanges === 'repair-follow-up' && engineeringInputs.length === 3;
      const reviewEvidence = input.reviewFeedback && reviewed && (!advanceDuringPublication || engineeringInputs.length > 1) &&
        (await readFile(join(directory, 'rounding.txt'), 'utf8')).includes('rounding boundary');
      return { passed: answer === (unchanged ? '42' : '43'), findings: `Saw ${answer}`, verification: 'Read answer.txt',
        gaps: (qaPasses?.[qaDirectories.length - 1] ?? !browserGap) ? [] : ['Could not verify form submission in Chromium'],
        ...(input.reviewFeedback && { reviewAddressed: reviewEvidence })
      };
    },
    remote: {
      get remote() {
        if (denyNextTargetRead) {
          denyNextTargetRead = false;
          throw Object.assign(new Error('GitHub could not authenticate the target read'), {
            failure: { kind: 'github-git-authentication', operation: 'fetch' }
          });
        }
        return remote;
      },
      async lookup() {
        if (heldLookup) {
          const { entered, release } = heldLookup;
          heldLookup = undefined;
          entered.resolve();
          await release.promise;
        }
        if (checkLookupUnavailable === 'permanent') throw new Error('Resource not accessible by integration (HTTP 403)');
        if (checkLookupUnavailable) throw Object.assign(new Error('GitHub lookup temporarily unavailable'), { failure: {
          kind: 'github-ci-unavailable'
        } });
        if (loseInitialMergeLookup && !lostLookup) {
          lostLookup = true;
          throw new Error('GitHub lookup temporarily unavailable');
        }
        const published = (mergedCandidate ?? publishedCandidate);
        let head = reviewDuringPush && published ? await git(remote, 'rev-parse', published.branch) : published?.candidate;
        if (reviewDuringPush && published && head !== published.candidate && ++replacementLookups === 1) {
          head = published.candidate;
        }
        return {
          state: mergedCandidate ? 'MERGED' : 'OPEN',
          headRefOid: head,
          headRefName: published?.branch,
          baseRefName: 'main', mergeCommit: { oid: mergedCandidate?.candidate }, reviewDecision, failingReviewChecks
        };
      },
      hasFailedChecks: current => current.failingReviewChecks,
      ...(reviewDuringPush && {
        async publicationComments(_number, branch, candidate, { signal } = {}) {
          assert.equal(await git(remote, 'rev-parse', branch), candidate);
          if (pausePublicationScan && candidate !== publishedCandidate.candidate) {
            pausePublicationScan = false;
            publicationScanStarted.resolve();
            await delay(10_000, undefined, { signal });
          }
          const known = { id: 'old', reviewer: 'reviewer', outdated: true, resolved: false };
          const beforePush = candidate === publishedCandidate.candidate;
          return { reviewers: beforePush ? ['reviewer'] : ['reviewer', 'newly-blocking'], comments: beforePush ? [known] : [
            known, { id: 'new', reviewer: 'newly-blocking', outdated: true, resolved: false, path: 'answer.txt', state: 'APPROVED',
              url: 'https://github.com/owner/test/pull/1#discussion_r1' },
            { id: 'approved', reviewer: 'reviewer', outdated: true, resolved: false, state: 'APPROVED' },
            { id: 'resolved', reviewer: 'reviewer', outdated: true, resolved: true }
          ] };
        }
      }),
      async refreshReviewFeedback(number, branch, candidate, { timeoutMs } = {}) {
        assert.equal(number, 1);
        assert.equal(branch, publishedCandidate.branch);
        const head = reviewDuringPush ? await git(remote, 'rev-parse', branch) : publishedCandidate.candidate;
        assert.equal(candidate, head);
        reviewedHeads.push(candidate);
        if (requestedChanges === 'publication-scan-timeout' && timeoutMs === 20_000 && ++publicationReviewReads === 1) {
          throw Object.assign(new Error('GitHub review read timed out'), { failure: { kind: 'github-review-recheck-timeout' } });
        }
        if (reviewReadUnavailable) return { feedbackUnavailable: true };
        return reviewDecision === 'CHANGES_REQUESTED' ? activeFeedback() : { changed: true };
      },
      ...(assurancePreflightOutage && {
        async publishAssurance() {
          calls.push('Assurance preflight');
          if (checksReleased && assurancePreflightOutage === 'permanent') {
            throw new Error('Resource not accessible by integration (HTTP 403)');
          }
          if (!checksReleased) throw Object.assign(new Error('GitHub check status unavailable'), { failure: {
            kind: 'github-ci-unavailable', reason: 'HTTP 502: Gateway unavailable',
            until: new Date(Date.now() + ciWaitMs).toISOString()
          } });
          return true;
        },
        async checkAssuranceStatus() {
          calls.push('Observe assurance preflight');
          if (checksReleased && assurancePreflightOutage === 'permanent') {
            throw new Error('Resource not accessible by integration (HTTP 403)');
          }
          if (!checksReleased) throw Object.assign(new Error('HTTP 502: Gateway unavailable'), { failure: {
            kind: 'github-ci-unavailable'
          } });
        }
      }),
      async publish({ branch, candidate, assurance }) {
        calls.push('Publish');
        assert.equal(assurance.candidate, candidate);
        assert.equal(await git(remote, 'rev-parse', branch), candidate);
        if (deniedPublication) {
          deniedPublication = false;
          throw Object.assign(new Error('GitHub authentication failed'), { failure: { kind: 'github-git-authentication' } });
        }
        publishedCandidate = { branch, candidate };
        publishedHeads.push(candidate);
        if (advanceDuringPublication && publishedHeads.length === 1) await advanceTarget();
        return { number: 1, url: 'https://github.com/owner/test/pull/1', branch };
      },
      async waitForChecks(number, branch, candidate, { signal, deferReview, deferPending, onCheckProgress, addressedReviewRevisions }) {
        calls.push('CI');
        if (actionsBillingBlocked) throw Object.assign(new Error('GitHub Actions billing blocked a required check'), {
          failure: { kind: 'github-actions-billing' }
        });
        for (const pending of checkProgressUpdates ?? []) {
          onCheckProgress({ pendingCount: pending.length, pending });
        }
        if (failingReviewChecks) {
          throw Object.assign(new Error('CI failed while review was pending'), { failure: {
            kind: 'github-ci-failed', ...(['ci-only', 'ci-only-first'].includes(requestedChanges) && {
              checks: [{ name: 'test', state: 'FAILURE' }],
              review: { feedbackUnavailable: true, revisions: Array.from({ length: 1000 }, (_, i) => `historical-${i}:`) }
            })
          } });
        }
        if (reviewDecision === 'CHANGES_REQUESTED') {
          if (addressedReviewRevisions) {
            if (activeFeedback().revisions.every(revision => addressedReviewRevisions.includes(revision))) {
              if (pendingChecks === 'park' && !checksReleased) {
                assert.equal(deferPending, true);
                const pending = ['test'];
                onCheckProgress({ pendingCount: pending.length, pending });
                throw Object.assign(new Error('Repaired candidate still has pending checks'), { failure: {
                  kind: 'github-ci-pending', pending, until: new Date(Date.now() + ciWaitMs).toISOString(),
                  addressedReviewRevisions: activeFeedback().revisions
                } });
              }
              while (!repairedChecksReady) await delay(10, undefined, { signal });
              throw Object.assign(new Error('Review required'), { failure: { kind: 'github-review-required', number, reviewAddressed: true } });
            }
          }
          throw Object.assign(new Error('PR review requests changes'), { failure: { kind: 'github-review-changes', ...activeFeedback() } });
        }
        if (reviewDecision === 'REVIEW_REQUIRED') {
          assert.equal(deferReview, true);
          throw Object.assign(new Error('Review required'), { failure: { kind: 'github-review-required', number } });
        }
        if (['park', 'park-unavailable'].includes(pendingChecks) && !checksReleased) {
          assert.equal(deferPending, true);
          const until = new Date(Date.now() + ciWaitMs).toISOString();
          if (pendingChecks === 'park-unavailable') {
            throw Object.assign(new Error('GitHub check status unavailable'), { failure: {
              kind: 'github-ci-unavailable', reason: 'HTTP 502: Gateway unavailable', until
            } });
          }
          const pending = ['test'];
          onCheckProgress({ pendingCount: pending.length, pending });
          throw Object.assign(new Error('GitHub check is pending'), { failure: {
            kind: 'github-ci-pending', pending, until
          } });
        }
        if (pendingChecks === true || (pendingChecks === 'first' && calls.filter(role => role === 'CI').length === 1)) await delay(10_000, undefined, { signal });
        const content = await git(remote, 'show', `${branch}:answer.txt`);
        assert.equal(content, '43');
        assert.equal(await git(remote, 'rev-parse', branch), candidate);
        return [{ name: 'test', state: 'SUCCESS' }];
      },
      async merge(number, candidate, expectedBase, { reconciledActiveTarget } = {}) {
        calls.push('Merge');
        if (requestedChanges) assert.equal(reviewDecision, 'APPROVED');
        assert.equal(expectedBase, target);
        if (requiredReview && target !== initial) assert.equal(reconciledActiveTarget, true);
        if (stale) throw new Error('Candidate SHA no longer matches PR head');
        if (!targetProtected) {
          assert.equal(reconciledActiveTarget, true);
          throw Object.assign(new Error('The verified PR is open'), { failure: {
            kind: 'github-target-protection-required', number, base: 'main'
          } });
        }
        await git(remote, 'update-ref', 'refs/heads/main', candidate, target);
        if (observeDeployment) target = candidate;
        if (lostMergeResponse) {
          const branch = await git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/factory');
          mergedCandidate = { branch, candidate };
          throw new Error('Lost merge response after GitHub merged');
        }
        return candidate;
      },
      async deployment() { return { state: 'not-configured' }; },
      get deploymentEnvironment() { return observeDeployment ? deploymentEnvironment : undefined; },
      get deploymentWaitMs() { return deploymentWaitMs; },
      ...(observeDeployment && {
        async lookupDeployment(commit, { signal } = {}) {
          deploymentLookups.add(commit);
          if (holdFirstDeployment && deploymentLookups.size === 1) await delay(10_000, undefined, { signal });
          return deploymentResults.get(commit);
        }
      })
    }
  };
  let factory = createFactory(options);
  const server = web({
    list: () => factory.list(), listSummaries: archived => factory.listSummaries(archived),
    archive: id => factory.archive(id), submit: (...args) => factory.submit(...args),
    resume: id => factory.resume(id), cancel: id => factory.cancel(id)
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await factory.close();
    await rm(root, { recursive: true, force: true });
  });
  async function restart() {
    await factory.close();
    factory = createFactory(options);
    return factory;
  }
  async function restartAfterShutdown({ downtimeMs = 0 } = {}) {
    await factory.shutdown();
    if (downtimeMs) await delay(downtimeMs);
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
  return { factory, calls, actualModels, git, remote, initial, url, restart, restartAfterShutdown, advanceTarget, qaInputs, engineeringInputs, deploymentLookups,
    publishedHeads, reviewedHeads,
    publicationScanStarted: publicationScanStarted.promise,
    getPublicationReviewReads: () => publicationReviewReads,
    approveReview() { reviewDecision = 'APPROVED'; },
    passRepairedChecks() { repairedChecksReady = true; },
    denyNextRead() { denyNextTargetRead = true; },
    protectTarget() { targetProtected = true; },
    passChecks() { checksReleased = true; },
    setCheckLookupUnavailable(unavailable) { checkLookupUnavailable = unavailable; },
    confirmDeployment(commit, state = 'success') { deploymentResults.set(commit, { state }); },
    setDeploymentWait(ms) { deploymentWaitMs = ms; },
    holdFirstDeployment() { holdFirstDeployment = true; },
    holdNextLookup() {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      heldLookup = { entered, release };
      return { entered: entered.promise, release: release.resolve };
    },
    changeDeploymentEnvironment() { deploymentEnvironment = 'production'; },
    resolveActionsBilling() { actionsBillingBlocked = false; },
    resolveThread(resolved) { oneThreadResolved = resolved; },
    failReviewChecks() {
      failingReviewChecks = true;
      if (requestedChanges === 'ci-only') reviewReadUnavailable = true;
    } };
}

async function submit(url, text = 'Please set the answer.') {
  const response = await fetch(`${url}/api/missions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text })
  });
  assert.equal(response.status, 202);
  return (await response.json()).id;
}

test('delivery roles use base AGENTS.md even when the candidate changes it', async t => {
  const f = await fixture(t, { repositoryGuidance: 'Verify the answer and document the exact test command.\n' });
  const id = f.factory.submit('Set the answer to 43 and update the repository guidance.');
  const mission = await waitFor(f.factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', mission.blocker?.reason);
});

test('web request progresses through independent assurance, CI, and merge', async (t) => {
  const { factory, calls, git, remote, url } = await fixture(t);
  assert.match(await (await fetch(url)).text(), /Message the Product Owner/);
  const id = await submit(url);
  const mission = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.deepEqual(calls, ['Product Owner', 'Mission Owner', 'Engineering', 'QA', 'Mission Owner',
    'Product Owner', 'Publish', 'CI', 'Merge']);
  assert.equal(mission.assurance.briefId, mission.briefId);
  assert.equal(await git(remote, 'rev-parse', 'main'), mission.mergeCommit);
  assert.equal(mission.deployment.state, 'not-configured');
});

test('a pending deployment releases its delivery slot and observes the same merge after restart', async t => {
  const f = await fixture(t, { observeDeployment: true, maxConcurrentMissions: 1 });
  const id = await submit(f.url);
  const merged = await waitFor(f.factory, id, ['delivered']);
  assert.equal(merged.deployment.state, 'pending');
  assert.equal(merged.deployment.environment, 'staging');
  const secondId = await submit(f.url);
  const second = await waitFor(f.factory, secondId, ['delivered']);
  assert.notEqual(second.mergeCommit, merged.mergeCommit);
  const reopened = await f.restartAfterShutdown();
  assert.equal(reopened.detail(id).deployment.state, 'pending');
  assert.equal(reopened.detail(secondId).deployment.state, 'pending');
  f.confirmDeployment(merged.mergeCommit);
  f.confirmDeployment(second.mergeCommit, 'failed');
  const delivered = await waitFor(reopened, id, ['delivered'], mission => mission.deployment.state === 'success');
  const failed = await waitFor(reopened, secondId, ['delivered'], mission => mission.deployment.state === 'failed');
  assert.equal(delivered.mergeCommit, merged.mergeCommit);
  assert.equal(failed.mergeCommit, second.mergeCommit);
  assert.equal(f.calls.filter(role => role === 'Merge').length, 2);
  assert.equal(f.calls.filter(role => role === 'Engineering').length, 2);
});

test('a deployment is observed even when its wait is shorter than the review poll', async t => {
  const f = await fixture(t, { observeDeployment: true, deploymentWaitMs: 500, reviewPollMs: 30_000 });
  const merged = await waitFor(f.factory, await submit(f.url), ['delivered']);
  f.confirmDeployment(merged.mergeCommit);
  const reopened = await f.restartAfterShutdown();
  await waitFor(reopened, merged.id, ['delivered'], mission => mission.deployment.state === 'success');
});

test('a deployment that completes after the first lookup is observed without a restart', async t => {
  const f = await fixture(t, { observeDeployment: true, deploymentWaitMs: 1000, reviewPollMs: 30_000 });
  const merged = await waitFor(f.factory, await submit(f.url), ['delivered'], mission => f.deploymentLookups.has(mission.mergeCommit));
  assert.equal(merged.deployment.state, 'pending');
  f.confirmDeployment(merged.mergeCommit);
  await waitFor(f.factory, merged.id, ['delivered'], mission => mission.deployment.state === 'success');
});

test('deployment observation proceeds while another delivery is waiting for a GitHub read', async t => {
  const f = await fixture(t, { observeDeployment: true, deploymentWaitMs: 750, pendingChecks: 'park' });
  const held = f.holdNextLookup();
  try {
    const first = await submit(f.url);
    await waitFor(f.factory, first, ['awaiting-checks']);
    await held.entered;
    f.passChecks();
    const second = await submit(f.url);
    const merged = await waitFor(f.factory, second, ['delivered']);
    f.confirmDeployment(merged.mergeCommit);
    await waitFor(f.factory, second, ['delivered'], mission => mission.deployment.state === 'success');
  } finally { held.release(); }
});

test('a stalled deployment lookup does not consume another deployment deadline', async t => {
  const f = await fixture(t, { observeDeployment: true, deploymentWaitMs: 3000, reviewPollMs: 30_000 });
  f.holdFirstDeployment();
  const first = await submit(f.url);
  const stalled = await waitFor(f.factory, first, ['delivered'], mission => f.deploymentLookups.has(mission.mergeCommit));
  f.setDeploymentWait(500);
  const second = await submit(f.url);
  const merged = await waitFor(f.factory, second, ['delivered']);
  assert.ok(Date.parse(merged.deployment.until) < Date.parse(stalled.deployment.until));
  f.confirmDeployment(merged.mergeCommit);
  await waitFor(f.factory, second, ['delivered'], mission => mission.deployment.state === 'success');
  assert.equal(f.factory.detail(first).deployment.state, 'pending');
});

test('startup after the wait recovers a deployment that succeeded within the deadline', async t => {
  const f = await fixture(t, { observeDeployment: true, deploymentWaitMs: 350 });
  const id = await submit(f.url);
  const merged = await waitFor(f.factory, id, ['delivered']);
  f.confirmDeployment(merged.mergeCommit);
  const reopened = await f.restartAfterShutdown({ downtimeMs: 400 });
  assert.ok(Date.parse(merged.deployment.until) < Date.now());
  await waitFor(reopened, id, ['delivered'], mission => mission.deployment.state === 'success');
});

test('a deployment wait expires or ends when the configured environment changes', async t => {
  for (const environmentChanges of [false, true]) {
    const f = await fixture(t, { observeDeployment: true, deploymentWaitMs: environmentChanges ? 3000 : 120 });
    const id = await submit(f.url);
    const merged = await waitFor(f.factory, id, ['delivered']);
    assert.equal(merged.deployment.state, 'pending');
    if (environmentChanges) f.changeDeploymentEnvironment();
    const finished = await waitFor(f.factory, id, ['delivered'], mission => mission.deployment.state === 'unconfirmed');
    assert.equal(finished.mergeCommit, merged.mergeCommit);
    assert.equal(finished.deployment.environment, 'staging');
    assert.match(finished.deployment.reason, environmentChanges ? /environment changed/ : /within the configured wait/);
  }
});

test('resolving GitHub Billing resumes the same verified PR without more model calls', async t => {
  const f = await fixture(t, { actionsBillingBlocked: true });
  const id = await submit(f.url);
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-actions-billing');
  assert.ok(blocked.pr?.number);
  assert.equal(blocked.assurance.passed, true);
  assert.equal(f.calls.filter(role => role === 'Mission Owner').length, 2);
  f.resolveActionsBilling();
  f.factory.resume(id);
  const delivered = await waitFor(f.factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, blocked.candidate);
  assert.equal(f.calls.filter(role => role === 'QA').length, 1);
  assert.equal(f.calls.filter(role => role === 'Mission Owner').length, 2);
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
  assert.equal(mission.outcome.summary, 'Verified that main already satisfies the brief.');
  assert.ok(!calls.includes('Publish'));
});

test('a repository question returns the Product Owner answer without a delivery pod', async (t) => {
  const { factory, calls, git, remote, initial, url } = await fixture(t);
  const id = await submit(url, 'What does this repo do?');
  const mission = await waitFor(factory, id, ['answered', 'blocked']);
  assert.equal(mission.status, 'answered', JSON.stringify(mission.events));
  const [visible] = await (await fetch(`${url}/api/missions?archived=true`)).json();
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
  const { factory, calls, url, qaInputs } = await fixture(t, { followUp: 'assurance' });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  const reports = mission.events.filter(event => event.message === 'Independent assessment recorded');
  assert.equal(reports.length, 2);
  assert.equal(reports[0].evidence.candidate, reports[1].evidence.candidate);
  assert.equal(qaInputs[1].findings.priorAssurance.candidate, reports[0].evidence.candidate);
  assert.equal(qaInputs[1].findings.priorAssurance.passed, true);
  const secondQa = mission.events.filter(event => event.message === 'Commissioned independent QA')[1];
  assert.equal(secondQa.evidence.guidance, 'Check the outstanding edge case.');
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
  const { factory, calls, url, qaInputs, engineeringInputs } = await fixture(t, { followUp: 'assurance', failingQaAttempt: 1 });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
  assert.equal(qaInputs[1].findings.assessmentFailure.reason, 'QA process timed out');
  assert.equal(qaInputs[1].findings.assessmentFailure.kind, 'structured-response');
  assert.equal(qaInputs[1].findings.assessmentFailure.finishReason, 'length');
  assert.equal(engineeringInputs.length, 1);
  assert.equal(Object.hasOwn(engineeringInputs[0].input.findings, 'assessmentFailure'), false);
  assert.equal(Object.hasOwn(engineeringInputs[0].input, 'assessmentFailure'), false);
  assert.match(mission.events.find(event => event.message === 'Independent assessment failed to complete').evidence.reason,
    /timed out/);
});

test('an earlier QA pass cannot authorize delivery after reassessment fails', async (t) => {
  const { factory, calls, git, remote, initial, url, qaInputs } = await fixture(t, {
    followUp: 'assurance', failingQaAttempt: 2
  });
  const mission = await waitFor(factory, await submit(url), ['blocked', 'delivered']);
  assert.equal(mission.status, 'blocked');
  assert.equal(mission.assurance, undefined);
  assert.equal(qaInputs[1].findings.priorAssurance.passed, true);
  assert.equal(qaInputs[1].findings.priorAssurance.candidate, qaInputs[1].candidate);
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
  const { factory, calls, url, qaInputs } = await fixture(t, { recoverAutonomously: true, recoveryFailureType: 'qa' });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered', JSON.stringify(mission.events));
  assert.ok(mission.events.some(e => e.message === 'Reported delivery outcome' && e.evidence.action === 'assurance'));
  assert.ok(calls.filter(role => role === 'QA').length >= 2);
  assert.ok(mission.events.some(e => e.message === 'Independent assessment failed to complete' && /QA runner unavailable/.test(e.evidence.reason)));
  const retryEvidence = qaInputs.find(input => input.findings.assessmentFailure)?.findings;
  assert.equal(retryEvidence.assessmentFailure.reason, 'QA runner unavailable');
  assert.equal(retryEvidence.assessmentFailure.kind, 'qa-execution');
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
  const reopened = await restart();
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

test('repeated inconclusive QA on an unchanged candidate stops without publishing', async t => {
  const { factory, calls } = await fixture(t, { extraAssessments: 20, browserGap: true });
  const id = factory.submit('Set the answer');
  const mission = await waitFor(factory, id, ['blocked', 'delivered']);
  assert.equal(mission.status, 'blocked');
  assert.equal(mission.blocker?.failure?.kind, 'assurance-no-progress');
  assert.deepEqual(mission.blocker.failure.gaps, ['Could not verify form submission in Chromium']);
  assert.equal(mission.blocker.failure.findings, 'Saw 43');
  assert.equal(calls.filter(role => role === 'QA').length, 3);
  assert.equal(calls.filter(role => role === 'Engineering').length, 2);
  const events = factory.detail(id).events;
  assert.equal(events.filter(event => event.message === 'Independent QA reported material verification gaps').length, 3);
  assert.ok(!events.some(event => event.message === 'Independent assessment failed to complete'));
  assert.equal(calls.includes('CI'), false);
});

test('a passing assessment resets the failed QA count on the same candidate', async t => {
  const { factory, calls } = await fixture(t, { extraAssessments: 5, qaPasses: [false, false, true, false, false, true] });
  const id = factory.submit('Set the answer');
  const mission = await waitFor(factory, id, ['blocked', 'delivered']);
  assert.equal(mission.status, 'delivered', mission.blocker?.reason);
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  const reports = factory.detail(id).events.filter(event => event.role === 'QA' && typeof event.evidence?.passed === 'boolean');
  assert.deepEqual(reports.map(event => event.evidence.passed), [false, false, true, false, false, true]);
  assert.equal(new Set(reports.map(event => event.evidence.candidate)).size, 1);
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
  const { factory, calls, url } = await fixture(t, { lostMergeResponse: true, loseInitialMergeLookup: true });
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

test('a lost merge response is reconciled automatically from GitHub without repeating the write', async t => {
  const { factory, calls, url } = await fixture(t, { lostMergeResponse: true });
  const mission = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(mission.status, 'delivered');
  assert.equal(mission.mergeCommit, mission.candidate);
  assert.ok(mission.events.some(event => event.message === 'Reconciled the merge with GitHub'));
  assert.equal(calls.filter(role => role === 'Merge').length, 1);
});

test('check progress persists complete distinct sets while the mission summary stays compact', async t => {
  const first = ['a', 'b', 'c', 'd'];
  const second = ['a', 'b', 'c', 'e'];
  const { factory, url } = await fixture(t, { pendingChecks: true, checkProgressUpdates: [first, first, second] });
  const id = await submit(url);
  await waitFor(factory, id, ['ci']);
  const [summary] = await (await fetch(`${url}/api/missions`)).json();
  assert.deepEqual(summary.checkProgress, { pendingCount: 4, pending: ['a', 'b', 'c'] });
  const details = await (await fetch(`${url}/api/missions/${id}/details`)).json();
  const events = details.events.filter(event => event.message === 'GitHub check progress changed');
  assert.deepEqual(events.map(event => event.evidence.pending), [first, second]);
  assert.ok(events.every(event => event.evidence.candidate === factory.detail(id).candidate));
  assert.equal(factory.cancel(id), id);
  await waitFor(factory, id, ['cancelled']);
});

test('cancel stops an outstanding CI wait before the mission can merge', async t => {
  const { factory, calls, url } = await fixture(t, { pendingChecks: true });
  const id = await submit(url);
  await waitFor(factory, id, ['ci']);
  const response = await fetch(`${url}/api/missions/${id}/cancel`, { method: 'POST' });
  assert.equal(response.status, 202);
  const mission = await waitFor(factory, id, ['cancelled']);
  assert.equal(mission.blocker.during, 'ci');
  assert.equal(calls.filter(role => role === 'Merge').length, 0);
});

test('a slow CI run does not prevent another mission from publishing and merging', async t => {
  const { factory, calls, url } = await fixture(t, { pendingChecks: 'first' });
  const waiting = await submit(url, 'Run first');
  await waitFor(factory, waiting, ['ci']);
  try {
    const fast = await submit(url, 'Run independently');
    const delivered = await waitFor(factory, fast, ['delivered', 'blocked']);
    assert.equal(delivered.status, 'delivered');
    assert.equal(factory.detail(waiting).status, 'ci');
    assert.equal(calls.filter(role => role === 'Publish').length, 2);
  } finally {
    factory.cancel(waiting);
    await waitFor(factory, waiting, ['cancelled']);
  }
});

test('a configured concurrency limit retains queued missions in order across a restart', async t => {
  const { factory, calls, url, restartAfterShutdown } = await fixture(t, { pendingChecks: true, maxConcurrentMissions: 1 });
  const first = await submit(url);
  await waitFor(factory, first, ['ci']);
  const second = await submit(url);
  const cancelled = await submit(url);
  const third = await submit(url);
  for (const id of [second, cancelled, third]) assert.equal(factory.detail(id).status, 'queued');
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  const restarted = await restartAfterShutdown();
  await waitFor(restarted, first, ['ci']);
  assert.equal(restarted.detail(second).status, 'queued');
  assert.equal(restarted.detail(third).status, 'queued');
  restarted.cancel(cancelled);
  restarted.cancel(first);
  await waitFor(restarted, second, ['ci']);
  assert.equal(restarted.detail(third).status, 'queued');
  restarted.cancel(second);
  await waitFor(restarted, third, ['ci']);
  assert.equal(restarted.detail(cancelled).status, 'cancelled');
  restarted.cancel(third);
  await waitFor(restarted, third, ['cancelled']);
});

test('pending GitHub checks release the delivery slot and resume the same verified candidate after restart', async t => {
  const f = await fixture(t, { pendingChecks: 'park', maxConcurrentMissions: 1 });
  const waitingId = await submit(f.url);
  const waiting = await waitFor(f.factory, waitingId, ['awaiting-checks']);
  assert.equal(waiting.checkWait.candidate, waiting.candidate);
  const [summary] = await (await fetch(`${f.url}/api/missions`)).json();
  assert.deepEqual(summary.checkProgress, { pendingCount: 1, pending: ['test'] });
  const other = await submit(f.url, 'What does this repo do?');
  const answered = await waitFor(f.factory, other, ['answered', 'blocked']);
  assert.equal(answered.status, 'answered');
  const reopened = await f.restartAfterShutdown();
  assert.equal(reopened.detail(waitingId).status, 'awaiting-checks');
  f.passChecks();
  const delivered = await waitFor(reopened, waitingId, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
  assert.equal(f.calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(f.calls.filter(role => role === 'QA').length, 1);
});

test('an outage on the first status read releases the slot and resumes the verified head after restart', async t => {
  const f = await fixture(t, { pendingChecks: 'park-unavailable', maxConcurrentMissions: 1 });
  const id = await submit(f.url);
  const waiting = await waitFor(f.factory, id, ['awaiting-checks', 'blocked']);
  assert.equal(waiting.status, 'awaiting-checks');
  assert.equal(waiting.checkWait.candidate, waiting.candidate);
  assert.equal(waiting.currentActivity, 'GitHub check status unavailable');
  assert.equal(waiting.events.at(-1).evidence.reason, 'HTTP 502: Gateway unavailable');
  const other = await submit(f.url, 'What does this repo do?');
  await waitFor(f.factory, other, ['answered']);
  const reopened = await f.restartAfterShutdown();
  assert.equal(reopened.detail(id).checkWait.until, waiting.checkWait.until);
  f.passChecks();
  const delivered = await waitFor(reopened, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
  assert.equal(f.calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(f.calls.filter(role => role === 'QA').length, 1);
});

test('the observer retries assurance status without reoccupying the delivery slot during an outage', async t => {
  const f = await fixture(t, { assurancePreflightOutage: true, maxConcurrentMissions: 1 });
  const id = await submit(f.url);
  const waiting = await waitFor(f.factory, id, ['awaiting-checks']);
  const reopened = await f.restartAfterShutdown();
  await waitFor(reopened, id, ['awaiting-checks'], () =>
    f.calls.filter(role => role === 'Observe assurance preflight').length >= 2);
  assert.deepEqual(reopened.detail(id).checkWait, waiting.checkWait);
  assert.equal(f.calls.filter(role => role === 'Assurance preflight').length, 1);
  const other = await submit(f.url, 'What does this repo do?');
  await waitFor(reopened, other, ['answered']);
  f.passChecks();
  const delivered = await waitFor(reopened, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', delivered.blocker?.reason);
  assert.equal(delivered.candidate, waiting.candidate);
  assert.equal(f.calls.filter(role => role === 'Assurance preflight').length, 2);
});

test('a parked CI wait surfaces a permanent PR lookup error before its deadline', async t => {
  const f = await fixture(t, { pendingChecks: 'park' });
  const id = await submit(f.url);
  const parked = await waitFor(f.factory, id, ['awaiting-checks']);
  f.setCheckLookupUnavailable('permanent');
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-ci-status-error');
  assert.match(blocked.blocker.reason, /Resource not accessible by integration \(HTTP 403\)/);
  assert.equal(blocked.candidate, parked.candidate);
  assert.equal(blocked.checkWait.until, undefined);
});

test('a permanent assurance status error retains the original permission failure', async t => {
  const f = await fixture(t, { assurancePreflightOutage: 'permanent' });
  const id = await submit(f.url);
  await waitFor(f.factory, id, ['awaiting-checks']);
  f.passChecks();
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.match(blocked.blocker.reason, /Resource not accessible by integration \(HTTP 403\)/);
  assert.equal(f.calls.filter(role => role === 'Assurance preflight').length, 1);
});

test('a check wait expires once and leaves its published head ready for manual resume', async t => {
  const f = await fixture(t, { pendingChecks: 'park', ciWaitMs: 100 });
  const id = await submit(f.url);
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-ci-timeout');
  assert.deepEqual(blocked.blocker.failure.pending, ['test']);
  assert.equal(f.calls.filter(role => role === 'Engineering').length, 1);
  f.passChecks();
  f.factory.resume(id);
  const delivered = await waitFor(f.factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, blocked.candidate);
  assert.equal(f.calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(f.calls.filter(role => role === 'QA').length, 1);
});

test('a parked check wait records an outage and expires with its last known checks', async t => {
  const f = await fixture(t, { pendingChecks: 'park', ciWaitMs: 800 });
  const id = await submit(f.url);
  const waiting = await waitFor(f.factory, id, ['awaiting-checks']);
  f.setCheckLookupUnavailable(true);
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.ok(blocked.events.some(event => event.message === 'GitHub check status unavailable'));
  assert.deepEqual(blocked.blocker.failure, {
    kind: 'github-ci-timeout', pending: ['test'], candidate: waiting.candidate, number: waiting.pr.number
  });
  assert.equal(blocked.checkWait.budget, undefined);
  assert.equal(blocked.checkWait.until, undefined);
});

test('successful checks discovered after an expired wait require an explicit resume', async t => {
  const f = await fixture(t, { pendingChecks: 'park', ciWaitMs: 100 });
  const id = await submit(f.url);
  const waiting = await waitFor(f.factory, id, ['awaiting-checks']);
  const restart = f.restartAfterShutdown({ downtimeMs: 150 });
  f.passChecks();
  const reopened = await restart;
  const blocked = await waitFor(reopened, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-ci-timeout');
  assert.equal(f.calls.includes('Merge'), false);
  reopened.resume(id);
  const delivered = await waitFor(reopened, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
});

test('a resumed check wait consumes its saved budget before a reconciliation failure', async t => {
  const f = await fixture(t, { pendingChecks: 'park' });
  const id = await submit(f.url);
  const waiting = await waitFor(f.factory, id, ['awaiting-checks']);
  assert.ok(waiting.checkWait.budget.remainingMs > 0);
  f.denyNextRead();
  f.passChecks();
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-git-authentication');
  assert.equal(blocked.checkWait.budget, undefined);
  f.factory.resume(id);
  const delivered = await waitFor(f.factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
});

test('cancelling after a check lookup outage stops the parked mission before it can merge', async t => {
  const f = await fixture(t, { pendingChecks: 'park' });
  const id = await submit(f.url);
  await waitFor(f.factory, id, ['awaiting-checks']);
  f.setCheckLookupUnavailable(true);
  const outage = await waitFor(f.factory, id, ['awaiting-checks'], mission => mission.checkWait.lookupUnavailable);
  assert.equal(outage.currentActivity, 'GitHub check status unavailable');
  f.setCheckLookupUnavailable(false);
  const recovered = await waitFor(f.factory, id, ['awaiting-checks'], mission => !mission.checkWait.lookupUnavailable);
  assert.equal(recovered.currentActivity, 'Waiting for GitHub checks');
  f.factory.cancel(id);
  f.passChecks();
  await delay(150);
  assert.equal(f.factory.detail(id).status, 'cancelled');
  assert.equal(f.calls.includes('Merge'), false);
});

test('startup continues CI on the exact published candidate without repeating Engineering or QA', async t => {
  const { factory, calls, url, restartAfterShutdown } = await fixture(t, { pendingChecks: 'first' });
  const id = await submit(url);
  const waiting = await waitFor(factory, id, ['ci']);
  const resumed = await restartAfterShutdown();
  const delivered = await waitFor(resumed, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
  assert.equal(delivered.assurance.candidate, waiting.candidate);
  assert.equal(delivered.acceptance.candidate, waiting.candidate);
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 1);
  assert.equal(calls.filter(role => role === 'Publish').length, 1);
  assert.equal(calls.filter(role => role === 'CI').length, 2);
});

test('restored GitHub access resumes exact verified publication without repeating product or QA work', async t => {
  const { factory, calls, url, denyNextRead } = await fixture(t, { deniedPublication: true });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-git-authentication');
  assert.equal(blocked.pr, undefined);
  assert.equal(blocked.assurance.candidate, blocked.candidate);
  assert.equal(blocked.acceptance.candidate, blocked.candidate);
  const completedModelCalls = calls.filter(role => !['Publish', 'CI', 'Merge'].includes(role));
  denyNextRead();
  factory.resume(id);
  const stillBlocked = await waitFor(factory, id, ['blocked']);
  assert.equal(stillBlocked.blocker.during, 'queued');
  assert.equal(stillBlocked.blocker.failure.kind, 'github-git-authentication');
  assert.equal(stillBlocked.candidate, blocked.candidate);
  factory.resume(id);
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, blocked.candidate);
  assert.equal(delivered.acceptance.candidate, blocked.candidate);
  assert.deepEqual(calls.filter(role => !['Publish', 'CI', 'Merge'].includes(role)), completedModelCalls);
  assert.deepEqual(calls.slice(-3), ['Publish', 'CI', 'Merge']);
});

test('a required GitHub review parks a mission and automatically resumes it after restart', async t => {
  const { factory, calls, url, restartAfterShutdown, approveReview } = await fixture(t, { requiredReview: true });
  const id = await submit(url);
  const waiting = await waitFor(factory, id, ['awaiting-review']);
  const restarted = await restartAfterShutdown();
  assert.equal(restarted.detail(id).status, 'awaiting-review');
  await delay(100);
  assert.equal(restarted.detail(id).status, 'awaiting-review');
  assert.equal(calls.filter(role => role === 'CI').length, 1);
  approveReview();
  const delivered = await waitFor(restarted, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', delivered.blocker?.reason);
  assert.equal(delivered.candidate, waiting.candidate);
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
  assert.equal(calls.filter(role => role === 'QA').length, 1);
  assert.equal(calls.filter(role => role === 'Publish').length, 1);
  assert.equal(calls.filter(role => role === 'CI').length, 2);
});

test('a target advance during initial publication preserves review feedback on the original head', async t => {
  const f = await fixture(t, { requestedChanges: 'fix', advanceDuringPublication: true });
  f.passRepairedChecks();
  const id = await submit(f.url);
  const waiting = await waitFor(f.factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.events.filter(event => /failed|assessment/i.test(event.message))));
  assert.equal(f.reviewedHeads[0], f.publishedHeads[0]);
  assert.ok(f.engineeringInputs.some(({ input }) => input.reviewFeedback?.comments.length));
  assert.notEqual(waiting.candidate, f.publishedHeads[0]);
});

test('new blocking comments made outdated during a repair push are surfaced before merge', async t => {
  const f = await fixture(t, { requestedChanges: 'fix', reviewDuringPush: true });
  const id = await submit(f.url);
  const blocked = await waitFor(f.factory, id, ['blocked']);
  assert.match(blocked.blocker.reason, /comments became outdated during publication/);
  assert.deepEqual(blocked.blocker.failure.comments, [
    { path: 'answer.txt', url: 'https://github.com/owner/test/pull/1#discussion_r1' }
  ]);
  assert.equal(f.calls.filter(role => role === 'CI').length, 1);
  assert.ok(!f.calls.includes('Merge'));
  assert.throws(() => f.factory.resume(id), /acknowledge the linked GitHub comments/);
  assert.throws(() => f.factory.resume(id, { acknowledgePublicationComments: ['old'] }), /acknowledge the linked GitHub comments/);
  f.passRepairedChecks();
  f.factory.resume(id, { acknowledgePublicationComments: ['new'] });
  const waiting = await waitFor(f.factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', waiting.blocker?.reason);
  assert.ok(!f.calls.includes('Merge'));
});

test('restarting after a replacement push checks its durable review checkpoint before CI', async t => {
  const f = await fixture(t, { requestedChanges: 'fix', reviewDuringPush: 'restart' });
  const id = await submit(f.url);
  await Promise.race([f.publicationScanStarted, delay(3500, undefined, { ref: false })
    .then(() => assert.fail('The replacement review scan did not start'))]);
  const checkpoint = f.factory.detail(id).publicationReviewCheckpoint;
  assert.notEqual(checkpoint.original, checkpoint.replacement);
  const reopened = await f.restartAfterShutdown();
  const blocked = await waitFor(reopened, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-publication-review-race', blocked.blocker.reason);
  assert.equal(f.calls.filter(role => role === 'CI').length, 1);
  assert.equal(f.calls.filter(role => role === 'Publish').length, 1);
  assert.ok(!f.calls.includes('Merge'));
  assert.throws(() => reopened.resume(id), /acknowledge the linked GitHub comments/);
  f.passRepairedChecks();
  reopened.resume(id, { acknowledgePublicationComments: blocked.blocker.failure.revisions });
  const waiting = await waitFor(reopened, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', waiting.blocker?.reason);
});

test('GitHub changes reach Engineering, then the repaired head passes fresh QA and still waits for review', async t => {
  const { factory, calls, url, approveReview, passRepairedChecks, engineeringInputs, qaInputs } = await fixture(t, { requestedChanges: 'fix' });
  const id = await submit(url);
  for (let attempt = 0; attempt < 250 && calls.filter(role => role === 'CI').length < 2; attempt++) await delay(10);
  const checking = factory.detail(id);
  assert.equal(checking.status, 'ci');
  assert.equal(checking.reviewWait, undefined);
  assert.equal(qaInputs.length, 2);
  passRepairedChecks();
  const waiting = await waitFor(factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.equal(engineeringInputs.length, 2);
  assert.equal(engineeringInputs[0].input.reviewFeedback, undefined);
  assert.equal(engineeringInputs[1].input.reviewFeedback.comments[0].path, 'answer.txt');
  assert.equal(qaInputs.length, 2);
  assert.notEqual(qaInputs[0].candidate, qaInputs[1].candidate);
  assert.equal(waiting.candidate, qaInputs[1].candidate);
  assert.equal(waiting.assurance.candidate, waiting.candidate);
  assert.equal(waiting.acceptance.candidate, waiting.candidate);
  assert.equal(waiting.reviewWait.addressed, true);
  await delay(150);
  assert.equal(factory.detail(id).status, 'awaiting-review');
  assert.equal(engineeringInputs.length, 2);
  assert.equal(qaInputs.length, 2);
  assert.ok(!calls.includes('Merge'));
  approveReview();
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
  assert.equal(qaInputs.length, 2);
});

test('an unchanged candidate cannot be recorded as addressing a blocking review', async t => {
  const { factory, calls, url } = await fixture(t, { requestedChanges: 'no-op' });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked', 'awaiting-review']);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.blocker.failure.kind, 'github-review-remediation-no-progress');
  assert.equal(blocked.addressedReview, undefined);
  assert.ok(!calls.includes('Merge'));
});

test('a GitHub approval retires review feedback even if review detail becomes unavailable during Engineering', async t => {
  const { factory, url, qaInputs, git, remote } = await fixture(t, { requestedChanges: 'withdraw-after-edit' });
  const delivered = await waitFor(factory, await submit(url), ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(qaInputs.length, 2);
  assert.notEqual(qaInputs[0].candidate, qaInputs[1].candidate);
  assert.equal(qaInputs[1].reviewFeedback, undefined);
  assert.equal(await git(remote, 'show', 'main:rounding.txt'), 'Documented rounding boundary.');
  assert.ok(delivered.events.some(event => event.message === 'Retired superseded review feedback and kept the local work'));
});

test('a blocking review without actionable text cannot start Engineering remediation', async t => {
  const { factory, url, engineeringInputs, calls } = await fixture(t, { requestedChanges: 'empty-review' });
  const blocked = await waitFor(factory, await submit(url), ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-review-changes');
  assert.equal(blocked.blocker.investigationFailure.failure.kind, 'github-review-feedback-unavailable');
  assert.equal(engineeringInputs.length, 1);
  assert.equal(calls.includes('Merge'), false);
});

test('resolving the last actionable thread leaves the GitHub approval gate in place', async t => {
  const { factory, url, qaInputs, passRepairedChecks, approveReview, calls } =
    await fixture(t, { requestedChanges: 'blank-after-thread-resolved' });
  passRepairedChecks();
  const id = await submit(url);
  const waiting = await waitFor(factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.notEqual(qaInputs[0].candidate, qaInputs.at(-1).candidate);
  assert.equal(qaInputs.at(-1).reviewFeedback, undefined);
  assert.equal(calls.includes('Merge'), false);
  approveReview();
  assert.equal((await waitFor(factory, id, ['delivered', 'blocked'])).status, 'delivered');
});

test('new feedback during final acceptance is independently assessed before publishing the repaired candidate', async t => {
  const { factory, url, qaInputs, passRepairedChecks, calls } =
    await fixture(t, { requestedChanges: 'new-review-during-acceptance' });
  passRepairedChecks();
  const waiting = await waitFor(factory, await submit(url), ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.equal(qaInputs.at(-1).reviewFeedback?.revisions.includes('new:'), true);
  assert.equal(calls.filter(role => role === 'Publish').length, 2);
  assert.equal(calls.includes('Merge'), false);
});

test('a publication scan timeout retries the scan without repeating independent QA', async t => {
  const { factory, url, qaInputs, passRepairedChecks, getPublicationReviewReads } =
    await fixture(t, { requestedChanges: 'publication-scan-timeout' });
  passRepairedChecks();
  const waiting = await waitFor(factory, await submit(url), ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.ok(getPublicationReviewReads() >= 2);
  assert.equal(qaInputs.length, 2);
});

test('resolving one thread does not drop the remaining blocking review from QA', async t => {
  const { factory, url, qaInputs, passRepairedChecks, approveReview } = await fixture(t, { requestedChanges: 'subset-after-edit' });
  const id = await submit(url);
  passRepairedChecks();
  const awaiting = await waitFor(factory, id, ['awaiting-review', 'blocked']);
  assert.equal(awaiting.status, 'awaiting-review', JSON.stringify(awaiting.blocker));
  assert.deepEqual(qaInputs[1].reviewFeedback.comments, []);
  assert.deepEqual(qaInputs[1].reviewFeedback.revisions, ['review:']);
  assert.equal(qaInputs[1].reviewFeedback.reviews.length, 1);
  assert.deepEqual(awaiting.addressedReview.revisions, ['review:']);
  approveReview();
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
});

test('a negative QA verdict is refreshed when a review thread resolves during QA', async t => {
  const { factory, url, qaInputs, passRepairedChecks } = await fixture(t, { requestedChanges: 'subset-during-qa' });
  const id = await submit(url);
  passRepairedChecks();
  const waiting = await waitFor(factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.equal(qaInputs.length, 3);
  assert.deepEqual(qaInputs[1].reviewFeedback.revisions, ['review:', 'comment:']);
  assert.deepEqual(qaInputs[2].reviewFeedback.revisions, ['review:']);
  assert.equal(qaInputs[1].candidate, qaInputs[2].candidate);
});

test('passing QA with outstanding review work triggers an engineering follow-up', async t => {
  const { factory, url, qaInputs, passRepairedChecks, engineeringInputs } = await fixture(t, { requestedChanges: 'repair-follow-up' });
  const id = await submit(url);
  passRepairedChecks();
  const waiting = await waitFor(factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.equal(engineeringInputs.length, 3);
  assert.notEqual(qaInputs[1].candidate, qaInputs[2].candidate);
  assert.equal(waiting.assurance.reviewAddressed, true);
});

test('new review feedback during QA is assessed before the locally repaired head is pushed', async t => {
  const { factory, url, qaInputs, passRepairedChecks, calls } = await fixture(t, { requestedChanges: 'new-during-qa' });
  const id = await submit(url);
  passRepairedChecks();
  const waiting = await waitFor(factory, id, ['awaiting-review', 'blocked']);
  assert.equal(waiting.status, 'awaiting-review', JSON.stringify(waiting.blocker));
  assert.equal(qaInputs.length, 3);
  assert.equal(qaInputs[1].candidate, qaInputs[2].candidate);
  assert.deepEqual(qaInputs[2].reviewFeedback.revisions, ['review:', 'comment:', 'new:']);
  assert.equal(calls.filter(role => role === 'Publish').length, 2);
});

test('newly excerpted review notes require a fresh sufficiency decision before publication', async t => {
  const { factory, url, calls, passRepairedChecks } = await fixture(t, { requestedChanges: 'excerpt-during-qa' });
  passRepairedChecks();
  const blocked = await waitFor(factory, await submit(url), ['blocked', 'awaiting-review']);
  assert.equal(blocked.blocker?.failure.kind, 'github-review-feedback-unavailable');
  assert.ok(blocked.events.some(event => event.message === 'Assessed updated GitHub review excerpts'));
  assert.equal(calls.filter(role => role === 'Publish').length, 1);
});

test('a reopened review thread wakes a mission parked on previously addressed feedback', async t => {
  const { factory, url, calls, passRepairedChecks, resolveThread, restartAfterShutdown } = await fixture(t, { requestedChanges: 'fix' });
  passRepairedChecks();
  const id = await submit(url);
  await waitFor(factory, id, ['awaiting-review']);
  resolveThread(true);
  for (let attempt = 0; attempt < 100 && factory.detail(id).addressedReview?.revisions.length !== 1; attempt++) await delay(20);
  assert.deepEqual(factory.detail(id).addressedReview.revisions, ['review:']);
  const reopened = await restartAfterShutdown();
  assert.deepEqual(reopened.detail(id).addressedReview.revisions, ['review:']);
  resolveThread(false);
  const blocked = await waitFor(reopened, id, ['blocked']);
  assert.ok(blocked.events.some(event => event.message === 'Rechecking GitHub status after waiting for review'));
  assert.equal(blocked.blocker.failure.kind, 'github-review-remediation-no-progress');
  assert.ok(!calls.includes('Merge'));
});

test('parked CI retains a narrower addressed review set before moving on to approval', async t => {
  const f = await fixture(t, { requestedChanges: 'fix', pendingChecks: 'park' });
  const id = await submit(f.url);
  const parked = await waitFor(f.factory, id, ['awaiting-checks']);
  assert.deepEqual(parked.addressedReview.revisions, ['review:', 'comment:']);
  f.resolveThread(true);
  const narrowed = await waitFor(f.factory, id, ['awaiting-checks'], mission => mission.addressedReview?.revisions.length === 1);
  assert.deepEqual(narrowed.addressedReview.revisions, ['review:']);
  f.passRepairedChecks();
  f.passChecks();
  const awaiting = await waitFor(f.factory, id, ['awaiting-review', 'blocked']);
  assert.equal(awaiting.status, 'awaiting-review', JSON.stringify(awaiting.blocker));
  assert.equal(awaiting.candidate, parked.candidate);
  assert.equal(f.calls.includes('Merge'), false);
  f.approveReview();
  assert.equal((await waitFor(f.factory, id, ['delivered', 'blocked'])).status, 'delivered');
});

test('explicit CI-only recovery can preserve a fix even when review evidence prevents publication', async t => {
  const { factory, url, calls, passRepairedChecks, failReviewChecks, engineeringInputs } = await fixture(t, { requestedChanges: 'ci-only' });
  passRepairedChecks();
  const id = await submit(url);
  await waitFor(factory, id, ['awaiting-review']);
  failReviewChecks();
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-review-feedback-unavailable');
  assert.equal(engineeringInputs.length, 3);
  assert.equal(engineeringInputs[2].input.reviewFeedback, undefined);
  assert.equal(calls.filter(role => role === 'Publish').length, 2);
});

test('CI-only recovery on the first check keeps the unverified review attached before publication', async t => {
  const { factory, url, calls, engineeringInputs } = await fixture(t, { requestedChanges: 'ci-only-first' });
  const id = await submit(url);
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-review-feedback-unavailable');
  assert.equal(engineeringInputs.length, 2);
  assert.equal(engineeringInputs[1].input.reviewFeedback, undefined);
  assert.equal(calls.filter(role => role === 'Publish').length, 1);
  assert.notEqual(blocked.candidate, blocked.reviewRemediation.originalCandidate);
});

test('an approval that arrives during a recovery decision skips both obsolete Engineering and stale blockers', async t => {
  for (const requestedChanges of ['approved-during-investigation', 'approved-during-block-decision']) {
    const { factory, calls, url, engineeringInputs, qaInputs } = await fixture(t, { requestedChanges });
    const id = await submit(url);
    const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
    assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
    assert.equal(engineeringInputs.length, 1);
    assert.equal(qaInputs.length, 1);
    assert.equal(calls.filter(role => role === 'Publish').length, 1);
    assert.ok(delivered.events.some(event => event.message === 'Rechecking GitHub after review feedback changed'));
  }
});

test('cancelling a parked review prevents an approval from resuming it', async t => {
  const { factory, calls, url, approveReview } = await fixture(t, { requiredReview: true });
  const id = await submit(url);
  await waitFor(factory, id, ['awaiting-review']);
  assert.equal(factory.cancel(id), id);
  approveReview();
  await delay(120);
  assert.equal(factory.detail(id).status, 'cancelled');
  assert.ok(!calls.includes('Merge'));
});

test('a base advance during review is independently reverified with the strict merge guard', async t => {
  const { factory, calls, url, advanceTarget, approveReview } = await fixture(t, { requiredReview: true });
  const id = await submit(url);
  const waiting = await waitFor(factory, id, ['awaiting-review']);
  const target = await advanceTarget();
  approveReview();
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', delivered.blocker?.reason);
  assert.notEqual(delivered.candidate, waiting.candidate);
  assert.equal(delivered.integratedBase, target);
  assert.equal(calls.filter(role => role === 'QA').length, 2);
});

test('a failing GitHub check wakes a parked mission while review is still required', async t => {
  const { factory, calls, url, failReviewChecks } = await fixture(t, { requiredReview: true });
  const id = await submit(url);
  await waitFor(factory, id, ['awaiting-review']);
  failReviewChecks();
  const blocked = await waitFor(factory, id, ['blocked']);
  assert.equal(blocked.blocker.failure.kind, 'github-ci-failed');
  assert.equal(calls.filter(role => role === 'CI').length, 2);
  assert.ok(!calls.includes('Merge'));
});

test('factory publication reconciles a real same-target conflict, refreshes QA, and accepts intake during active work', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'factory-conflict-reconcile-'));
  const seed = join(root, 'seed');
  const remoteDir = join(root, 'remote');
  const data = join(root, 'factory');
  const git = (cwd, ...args) => run('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', ...args]);
  await git(root, 'init', '-b', 'main', seed);
  await writeFile(join(seed, 'shared.txt'), 'base\n');
  await git(seed, 'add', '.'); await git(seed, 'commit', '-m', 'baseline');
  await git(root, 'clone', '--bare', seed, remoteDir);

  const engineeringDirs = new Map();
  const qaProof = new Map();
  const engineeringEntered = new Set();
  const resolved = new Set();
  const published = new Map();
  const ids = [];
  let releaseEngineering;
  const bothEngineering = new Promise(resolve => { releaseEngineering = resolve; });
  let releaseInitialQa;
  const initialQaComplete = new Promise(resolve => { releaseInitialQa = resolve; });
  const mergeOrder = [];
  let advancedTarget;
  let intakeAccepted = false;
  let releaseIntake;
  const intakeResponse = new Promise(resolve => { releaseIntake = resolve; });
  const agent = async (role, _instructions, input, { directory, beforeModel, record }) => {
    beforeModel();
    record('Model response', { usage: { total_tokens: 3 } });
    const missionId = directory?.split('/').at(-2);
    if (role === 'Product Owner' && input.messages) {
      if (input.messages[0].text === 'commission while active') intakeAccepted = true;
      return { objective: 'Update shared behavior', requirements: ['Write shared.txt'], acceptance: ['QA verifies combined target'], constraints: [], assumptions: [] };
    }
    if (role === 'Mission Owner' && input.assurance === undefined && input.resources === undefined) {
      return { engineering: 'Change shared.txt', assurance: 'Verify shared.txt' };
    }
    if (role === 'Engineering') {
      engineeringDirs.set(missionId, directory);
      engineeringEntered.add(missionId);
      if (engineeringEntered.size >= 2) releaseEngineering();
      await Promise.race([bothEngineering, delay(3000).then(() => { throw new Error('missions failed to implement concurrently'); })]);
      if (input.recovery?.conflicts?.includes('shared.txt')) {
        const ownLines = (await git(directory, 'show', ':2:shared.txt')).split('\n');
        const targetLines = (await git(directory, 'show', ':3:shared.txt')).split('\n');
        assert.ok(ownLines.includes(`mission-${missionId}`));
        assert.ok(targetLines.some(line => line.startsWith('mission-')));
        assert.ok(!targetLines.includes(`mission-${missionId}`));
        await writeFile(join(directory, 'shared.txt'), [...new Set([...targetLines, ...ownLines])].join('\n') + '\n');
        resolved.add(missionId);
        return { summary: 'Preserved target and mission edits', verification: 'inspected actual conflict stages', gaps: [] };
      }
      await writeFile(join(directory, 'shared.txt'), `mission-${missionId}\n`);
      return { summary: 'Changed shared file', verification: 'read change', gaps: [] };
    }
    if (role === 'QA') {
      const content = await readFile(join(directory, 'shared.txt'), 'utf8');
      assert.match(content, /mission-/);
      if (resolved.has(missionId)) assert.match(content, /mission-.*mission-/s, 'QA verifies both edits after resolution');
      qaProof.set(missionId, [...(qaProof.get(missionId) ?? []), { candidate: input.candidate, content }]);
      if (qaProof.size === 3) releaseInitialQa();
      return { passed: true, findings: 'verified content', verification: 'read isolated candidate', gaps: [] };
    }
    if (role === 'Mission Owner' && input.resources) return { action: 'ready', summary: 'verified' };
    if (role === 'Mission Owner' && input.previousAction === 'resume') return { action: 'ready', summary: 'reviewed conflict resolution' };
    if (role === 'Product Owner') return { accepted: true, reason: 'verified' };
    throw new Error(`Unexpected ${role}`);
  };

  const factory = createFactory({ data, repository: 'owner/test', base: 'main', agent, remote: {
    remote: remoteDir,
    async lookup(branch) {
      assert.ok(published.has(branch));
      return { number: branch, state: 'OPEN', headRefOid: published.get(branch), headRefName: branch, baseRefName: 'main' };
    },
    async publish({ branch, candidate, assurance }) {
      assert.equal(assurance.candidate, candidate);
      published.set(branch, candidate);
      return { number: branch, url: `https://example/${branch}`, branch };
    },
    async waitForChecks(_n, branch, candidate) {
      assert.equal(published.get(branch), candidate);
      return [{ name: 'test', state: 'SUCCESS' }];
    },
    async merge(branch, candidate, base) {
      // All three candidates must have been assessed on the original target before
      // the first delivery advances it. The adapter only updates the real Git ref.
      await Promise.race([initialQaComplete, delay(4000).then(() => { throw new Error('Initial QA did not overlap'); })]);
      assert.equal(await git(remoteDir, 'rev-parse', 'main'), base);
      await git(remoteDir, 'merge-base', '--is-ancestor', base, candidate);
      await git(remoteDir, 'update-ref', 'refs/heads/main', candidate, base);
      advancedTarget ??= candidate;
      mergeOrder.push(branch);
      return candidate;
    },
    async deployment() { return { state: 'not-configured' }; }
  }});
  t.after(async () => { await factory.close(); await rm(root, { recursive: true, force: true }); });

  ids.push(factory.submit('first request'), factory.submit('second request'));
  await Promise.race([bothEngineering, delay(3000).then(() => { throw new Error('first two pods did not overlap'); })]);
  // A third intake enters through the Product Owner HTTP endpoint while two implementation pods run.
  const server = web({ list: () => factory.list(), submit: (...args) => factory.submit(...args), resume: id => factory.resume(id), cancel: id => factory.cancel(id) })
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  let submittedId;
  const intake = fetch(`${url}/api/missions`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'commission while active' }) }).then(async response => {
      assert.equal(response.status, 202); submittedId = (await response.json()).id; releaseIntake();
    });
  await Promise.race([intakeResponse, delay(3000).then(() => { throw new Error('Product Owner intake blocked behind active missions'); })]);
  await intake;
  assert.ok(intakeAccepted);
  const allIds = [...ids, submittedId];
  // All three candidates race independently; the test remote rejects stale expected bases,
  // allowing the factory's own fetch/merge/recovery/QA loop to reconcile each one.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const missions = factory.list().filter(m => allIds.includes(m.id));
    if (missions.length === 3 && missions.every(m => ['delivered', 'blocked'].includes(m.status))) break;
    await delay(25);
  }
  const missions = allIds.map(id => factory.list().find(m => m.id === id));
  assert.ok(missions.every(m => m?.status === 'delivered'), missions.map(m => `${m?.id}:${m?.status}:${m?.blocker?.reason}`).join('\n'));
  assert.ok(engineeringEntered.size === 3, 'all independent pods implemented');
  assert.equal(new Set([...engineeringDirs.values()]).size, 3, 'isolated workspaces');
  assert.ok(advancedTarget, 'shared target advanced between concurrent mission deliveries');
  assert.ok(missions.some(m => m.events.some(e => e.message === 'Target integration needs conflict resolution')),
    'factory recovery surfaced actual target conflict after target advancement');
  assert.ok([...resolved].length >= 1, 'Engineering explicitly resolved conflict stages');
  assert.ok([...qaProof].some(([, checks]) => checks.length >= 2), 'resolved candidate was independently re-QAed');
  assert.ok(missions.every(m => m.assurance?.passed && m.assurance.candidate === m.candidate));
  const deliveredTree = await git(remoteDir, 'show', 'main:shared.txt');
  assert.equal(mergeOrder.length, 3);
  assert.deepEqual(deliveredTree.split('\n').sort(), allIds.map(id => `mission-${id}`).sort());
  for (const id of allIds.filter(id => `factory/v2-${id}` !== mergeOrder[0])) {
    const m = missions.find(item => item.id === id);
    assert.ok(resolved.has(id), 'every later delivery resolves a real conflict');
    const reports = qaProof.get(id);
    assert.notEqual(reports[0].candidate, reports.at(-1).candidate);
    assert.equal(reports.at(-1).candidate, m.candidate);
  }
  assert.match(deliveredTree, /mission-.*mission-.*mission-/s);
  assert.ok(missions.some(m => m.events.some(e => e.message === 'Integrated current target branch' && e.evidence.target === advancedTarget)),
    'Factory integrated the advanced target in a mission workspace');
  for (const mission of missions) assert.ok(mission.events.some(e => e.evidence?.usage));
});

test('cancelled missions remain terminal after startup recovery', async (t) => {
  const { factory, url, restart } = await fixture(t, { slowBriefing: true });
  const id = await submit(url);
  await waitFor(factory, id, ['briefing']);
  await fetch(`${url}/api/missions/${id}/cancel`, { method: 'POST' });
  await waitFor(factory, id, ['cancelled']);
  const recovered = (await restart()).list().find(item => item.id === id);
  assert.equal(recovered.status, 'cancelled');
  assert.match(recovered.blocker.reason, /cancelled by request/);
});

test('an external cancellation aborts active model work and is exposed over HTTP', async (t) => {
  const { factory, url } = await fixture(t, { slowBriefing: true });
  const id = await submit(url);
  await waitFor(factory, id, ['briefing']);
  const running = (await (await fetch(`${url}/api/missions`)).json()).find(item => item.id === id);
  assert.equal(running.activeAgent, 'Product Owner');
  const response = await fetch(`${url}/api/missions/${id}/cancel`, { method: 'POST' });
  assert.equal(response.status, 202);
  const mission = await waitFor(factory, id, ['cancelled']);
  assert.match(mission.blocker.reason, /cancelled by request/);
  assert.equal(factory.listSummaries().find(item => item.id === id).activeAgent, undefined);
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

test('the Mission Owner can escalate a follow-up to an approved model while Luna stays the default', async t => {
  const { factory, url, actualModels } = await fixture(t, {
    extraAssessments: 1, escalationModels: ['fixture-approved'], qaFollowUpModel: 'fixture-approved', unchanged: true
  });
  const mission = await waitFor(factory, await submit(url), ['satisfied', 'blocked']);
  assert.equal(mission.status, 'satisfied');
  assert.deepEqual(actualModels, [
    { role: 'Engineering', model: 'gpt-6-luna' },
    { role: 'QA', model: 'gpt-6-luna' },
    { role: 'QA', model: 'fixture-approved' }
  ]);
  assert.ok(mission.events.some(event => event.message === 'Commissioned independent QA' &&
    event.evidence.model === 'fixture-approved' && event.evidence.modelReason));
});

test('a provider policy rejection is recorded and cannot trigger an automatic or manual retry', async (t) => {
  const { factory, calls, url } = await fixture(t, {
    recoverAutonomously: true, recoveryFailureType: 'policy', escalationModels: ['fixture-approved']
  });
  const id = await submit(url);
  const mission = await waitFor(factory, id, ['blocked']);
  assert.equal(mission.blocker.failure.kind, 'provider-policy');
  assert.equal(mission.blocker.failure.requestId, 'req_simulated');
  assert.deepEqual(calls, ['Product Owner', 'Mission Owner', 'Engineering']);
  assert.throws(() => factory.resume(id), /requires review/);
});

test('an unclassified provider rejection is retained and does not commission a replay', async t => {
  const { factory, calls, url } = await fixture(t, {
    recoverAutonomously: true, recoveryFailureType: 'unclassified'
  });
  const id = await submit(url);
  const mission = await waitFor(factory, id, ['blocked']);
  assert.equal(mission.blocker.failure.kind, 'model-transport');
  assert.equal(mission.blocker.failure.httpStatus, 400);
  assert.equal(mission.blocker.failure.rejectionUnclassified, true);
  assert.deepEqual(calls, ['Product Owner', 'Mission Owner', 'Engineering']);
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

test('a rate-limited mission releases its slot and resumes after a restart', async t => {
  const { factory, url, calls, restartAfterShutdown } = await fixture(t, {
    throttledBriefings: 1, maxConcurrentMissions: 1, maxModelCalls: 10
  });
  const id = await submit(url, 'Please verify the answer after throttling.');
  const waiting = await waitFor(factory, id, ['queued']);
  assert.ok(Date.parse(waiting.providerRetryAt) > Date.now());
  const summaries = await (await fetch(`${url}/api/missions`)).json();
  assert.equal(summaries.find(item => item.id === id).providerRetryAt, waiting.providerRetryAt);
  const restart = await restartAfterShutdown();
  assert.equal(restart.detail(id).providerRetryAt, waiting.providerRetryAt);
  const other = await submit(url, 'What does this repo do?');
  await waitFor(restart, other, ['answered']);
  assert.equal(restart.detail(id).status, 'queued');
  const delivered = await waitFor(restart, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.providerRetryAt, undefined);
  assert.ok(Date.parse(delivered.events.find(event =>
    event.message === 'Resuming after the provider rate limit reset').at) >= Date.parse(waiting.providerRetryAt));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
});

test('cooldown recovery preserves model-call limits and does not retry endlessly', async t => {
  const budgeted = await fixture(t, { throttledBriefings: 1, cooldownMs: 50, maxModelCalls: 2 });
  const first = await submit(budgeted.url, 'Please verify the answer after throttling.');
  const exhausted = await waitFor(budgeted.factory, first, ['blocked']);
  assert.equal(exhausted.blocker.reason, 'Mission model call limit reached');
  assert.deepEqual(budgeted.calls, ['Product Owner', 'Product Owner']);
  const limited = await fixture(t, { throttledBriefings: 4, cooldownMs: 50 });
  const second = await submit(limited.url, 'Please verify the answer after throttling.');
  const blocked = await waitFor(limited.factory, second, ['blocked']);
  assert.equal(blocked.blocker.failure.httpStatus, 429);
  assert.equal(blocked.providerCooldowns, 2);
  assert.equal(blocked.providerRetryAt, undefined);
  assert.deepEqual(limited.calls, ['Product Owner', 'Product Owner', 'Product Owner']);
});

test('an elapsed provider rate limit immediately returns an eligible mission to the queue', async t => {
  const { factory, url, calls } = await fixture(t, { throttledBriefings: 1, cooldownMs: -1000 });
  const id = await submit(url, 'Please verify the answer after throttling.');
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.providerCooldowns, 1);
  const scheduled = delivered.events.find(event => event.message === 'Waiting for the provider rate limit to reset');
  const resumed = delivered.events.find(event => event.message === 'Resuming after the provider rate limit reset');
  assert.ok(Date.parse(scheduled.evidence.retryAt) < Date.parse(scheduled.at));
  assert.ok(Date.parse(resumed.at) >= Date.parse(scheduled.at));
  assert.equal(calls.filter(role => role === 'Engineering').length, 1);
});

test('a restarted cooldown retains the active-time budget and excludes time spent waiting', async t => {
  let clock = 100;
  const remaining = [];
  t.mock.method(performance, 'now', () => clock);
  const { factory, url, restartAfterShutdown } = await fixture(t, {
    throttledBriefings: 1, cooldownMs: 200, maxRunMs: 5000,
    observeAgent(_role, input, calls) {
      if (calls === 1) clock += 1800;
      if (input.resources) remaining.push(input.resources.secondsRemaining);
    }
  });
  const id = await submit(url, 'Please verify the answer after throttling.');
  const waiting = await waitFor(factory, id, ['queued']);
  assert.equal(waiting.providerRetryBudget.remainingMs, 3200);
  clock += 45_000;
  const restart = await restartAfterShutdown();
  const delivered = await waitFor(restart, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.deepEqual(remaining, [3]);
});

test('a provider cooldown during failure investigation preserves the original blocker and work', async t => {
  const { factory, url } = await fixture(t, {
    interruptEngineering: true, recoverAutonomously: true, recoveryFailureType: 'cooldown-investigation', cooldownMs: 250
  });
  const id = await submit(url);
  const waiting = await waitFor(factory, id, ['queued']);
  assert.equal(waiting.blocker.reason, 'Engineering interrupted');
  assert.equal(waiting.blocker.investigationFailure.failure.httpStatus, 429);
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.ok(delivered.events.some(event => event.message === 'Execution failure detected' &&
    event.evidence.reason === 'Engineering interrupted'));
});

test('a branch protection blocker preserves the published candidate and resumes from CI', async t => {
  const { factory, calls, url, protectTarget } = await fixture(t, { advanceDuringQa: true, needsTargetProtection: true });
  const id = await submit(url);
  const waiting = await waitFor(factory, id, ['blocked']);
  assert.equal(waiting.blocker.failure.kind, 'github-target-protection-required');
  assert.equal(waiting.pr.number, 1);
  assert.equal(waiting.mergePending, undefined);
  assert.equal(waiting.events.some(event => event.message === 'Investigated execution failure'), false);
  const verification = calls.filter(role => ['QA', 'Engineering', 'Product Owner', 'Publish'].includes(role));
  protectTarget();
  factory.resume(id);
  const delivered = await waitFor(factory, id, ['delivered', 'blocked']);
  assert.equal(delivered.status, 'delivered', JSON.stringify(delivered.blocker));
  assert.equal(delivered.candidate, waiting.candidate);
  assert.deepEqual(calls.filter(role => ['QA', 'Engineering', 'Product Owner', 'Publish'].includes(role)), verification);
  assert.equal(calls.filter(role => role === 'CI').length, 2);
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

for (const [status, options] of [['delivered', {}], ['satisfied', { unchanged: true }]]) {
  test(`completed ${status} missions archive and remain accessible after restart`, async t => {
    const f = await fixture(t, options);
    const id = await submit(f.url);
    const completed = await waitFor(f.factory, id, [status, 'blocked']);
    assert.equal(completed.status, status, JSON.stringify(completed.blocker));
    assert.equal(completed.archived, true);
    assert.equal(f.factory.listVisible().some(mission => mission.id === id), false);
    assert.equal(f.factory.listVisible(true).some(mission => mission.id === id), true);
    const summaries = f.factory.listSummaries(true);
    assert.ok(summaries.some(mission => mission.id === id && mission.archived === true));

    const restarted = await f.restart();
    const archivedSummary = restarted.listSummaries(true).find(mission => mission.id === id);
    assert.equal(archivedSummary?.status, status);
    assert.equal(archivedSummary?.archived, true);
    assert.equal(restarted.listVisible().some(mission => mission.id === id), false);
    assert.equal(restarted.listVisible(true).some(mission => mission.id === id), true);
    const restoredDetail = restarted.detail(id);
    assert.equal(restoredDetail?.status, status);
    assert.equal(restoredDetail?.archived, true);
  });
}

test('active missions are not automatically archived', async t => {
  const f = await fixture(t, { slowBriefing: true });
  const id = f.factory.submit('Complete a delivery mission.');
  const active = await waitFor(f.factory, id, ['briefing']);
  assert.notEqual(active.archived, true);
  assert.equal(f.factory.listVisible().some(mission => mission.id === id), true);
});

test('archive is limited to terminal missions and preserves the complete mission record', async (t) => {
  const f = await fixture(t);
  const id = f.factory.submit('What does this repo do?');
  const archiveResponse = await fetch(`${f.url}/api/missions/${encodeURIComponent(id)}/archive`, { method: 'POST' });
  assert.equal(archiveResponse.status, 400);
  assert.match((await archiveResponse.json()).error, /Only terminal missions/);
  const completed = await waitFor(f.factory, id, ['answered']);
  const before = structuredClone(completed);
  assert.equal(before.archived, true);
  assert.throws(() => f.factory.archive('missing'), /Only terminal missions/);
  assert.equal(f.factory.listVisible().some(mission => mission.id === id), false);
  assert.equal(f.factory.listVisible(true).some(mission => mission.id === id), true);
  f.factory.archive(id);
  const archived = f.factory.list().find(mission => mission.id === id);
  assert.deepEqual(archived, before);
  assert.equal(f.factory.listVisible().some(mission => mission.id === id), false);
  assert.equal(f.factory.listVisible(true).some(mission => mission.id === id), true);
  const restarted = await f.restart();
  assert.deepEqual(restarted.listVisible(true).find(mission => mission.id === id), archived);
});

test('active summary projection excludes nested and unknown execution payloads, including legacy list fallback', async t => {
  const payload = {
    id: 'leak-test', status: 'engineering', brief: { objective: 'Compact' },
    events: [{ evidence: { usage: { tokens: 99 }, nested: { executionEvidence: 'secret' } } }],
    resourceUsage: { cpu: 3 }, modelUsage: { completion_tokens: 7 },
    arbitraryFutureField: { nested: [{ evidence: 'secret', resourceUsage: 'secret', executionHistory: 'secret' }] },
    candidate: { evidence: 'not a summary field' }, assurance: { evidence: 'not a summary field' }
  };
  const summaryFactory = { listSummaries: () => [payload] };
  const server = web(summaryFactory).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await (await fetch(`http://127.0.0.1:${server.address().port}/api/missions`)).json();
    assert.deepEqual(result, [{ id: 'leak-test', status: 'engineering', brief: { objective: 'Compact' } }]);
  } finally { await new Promise(resolve => server.close(resolve)); }

  const legacy = { list: () => [payload] };
  const fallback = web(legacy).listen(0, '127.0.0.1');
  await once(fallback, 'listening');
  try {
    const result = await (await fetch(`http://127.0.0.1:${fallback.address().port}/api/missions`)).json();
    assert.deepEqual(result, [{ id: 'leak-test', status: 'engineering', brief: { objective: 'Compact' } }]);
  } finally { await new Promise(resolve => fallback.close(resolve)); }
});

test('a failed conversation or mission listing returns an error without taking down the factory', async t => {
  const failures = new Set(['conversations', 'missions']);
  const consoleError = t.mock.method(console, 'error', () => {});
  const list = name => {
    if (failures.delete(name)) throw new Error('SQLite could not read the requested rows');
    return [];
  };
  const server = web({
    conversation: { list: () => list('conversations') },
    listSummaries: () => list('missions')
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const view of ['conversations', 'missions']) {
    const failed = await fetch(`${origin}/api/${view}`);
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: 'The factory could not read the requested data. Please try again.' });
    const recovered = await fetch(`${origin}/api/${view}`);
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), []);
  }
  assert.equal(await (await fetch(origin)).status, 200);
  assert.equal(consoleError.mock.callCount(), 2);
});

test('mission listing exposes compact summaries and scoped detail API retains evidence', async t => {
  const { factory, url } = await fixture(t, { unchanged: true });
  const id = factory.submit('Please set the answer.');
  await waitFor(factory, id, ['satisfied']);
  const summaryResponse = await fetch(`${url}/api/missions?archived=true`);
  assert.equal(summaryResponse.status, 200);
  const summaries = await summaryResponse.json();
  assert.ok(summaries.some(item => item.id === id && item.status));
  for (const summary of summaries) {
    assert.equal(Object.hasOwn(summary, 'events'), false);
    const serialized = JSON.stringify(summary);
    for (const token of ['resourceUsage', 'modelUsage', 'executionHistory', 'implementation', 'executionId', 'usage', 'evidence']) assert.equal(serialized.includes(token), false);
  }
  assert.ok(summaries.find(item => item.id === id).currentActivity);
  const detailResponse = await fetch(`${url}/api/missions/${encodeURIComponent(id)}/details`);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json();
  assert.equal(detail.id, id);
  assert.ok(Array.isArray(detail.events));
  assert.ok(detail.events.some(event => event.evidence));
  assert.equal((await fetch(`${url}/api/missions/missing/details`)).status, 404);
  const archiveResponse = await fetch(`${url}/api/missions/${encodeURIComponent(id)}/archive`, { method: 'POST' });
  assert.equal(archiveResponse.status, 200);
  const archived = await fetch(`${url}/api/missions?archived=true`);
  assert.equal(archived.status, 200);
  assert.equal((await archived.json()).some(item => item.id === id), true);
  const archivedDetails = await fetch(`${url}/api/missions/${encodeURIComponent(id)}/details`);
  assert.equal(archivedDetails.status, 200);
  assert.equal((await archivedDetails.json()).id, id);
  assert.equal((await fetch(`${url}/api/missions/${encodeURIComponent(id)}/details`, { method: 'POST' })).status, 405);
  const log = await fetch(`${url}/api/missions/${encodeURIComponent(id)}/log`);
  assert.equal(log.status, 200);
  assert.match(log.headers.get('content-disposition'), /attachment; filename="steve-mission-/);
  const record = await log.json();
  assert.equal(record.id, id);
  assert.equal(record.archived, true);
  assert.deepEqual(record.events, detail.events, 'download retains the full event sequence after archiving');
  assert.ok(record.events.some(event => event.message === 'Model response' && event.evidence.usage));
  const tail = await (await fetch(`${url}/api/missions/${encodeURIComponent(id)}/details?after=2`)).json();
  assert.equal(tail.after, 2);
  assert.deepEqual(tail.events, detail.events.slice(2));

});
