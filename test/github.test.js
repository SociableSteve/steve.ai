import assert from 'node:assert/strict';
import { test } from 'node:test';
import { github } from '../src/github.js';

const candidate = 'a'.repeat(40);
const target = 'b'.repeat(40);
const branch = 'factory/fixture';
const checked = {
  number: 1, url: 'https://github.com/example/workspace/pull/1', headRefOid: candidate,
  headRefName: branch, baseRefName: 'main', state: 'OPEN', isCrossRepository: false,
  statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }]
};

test('a temporary GitHub read failure retries without restarting the CI wait or doing a write', async () => {
  const calls = [];
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 2, waitMs: 500,
    async execute(file, args) {
      calls.push([file, ...args]);
      if (calls.length === 1) throw new Error('gh: HTTP 503');
      return JSON.stringify(checked);
    }
  });
  assert.deepEqual(await remote.waitForChecks(1, branch, candidate), [{ name: 'test', state: 'SUCCESS', url: undefined }]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([, command, action]) => command === 'pr' && action === 'view'));
});

test('passing CI cannot advance while GitHub requires review', async () => {
  let waiting = 0;
  let reads = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 500,
    async execute() {
      reads++;
      return JSON.stringify({ ...checked, reviewDecision: reads < 3 ? 'REVIEW_REQUIRED' : 'APPROVED' });
    }
  });
  await remote.waitForChecks(1, branch, candidate, { onReviewWait: () => waiting++ });
  assert.equal(waiting, 1);
  assert.equal(reads, 3);
});

test('failed checks report the exact check that requires investigation', async () => {
  const broken = { name: 'browser', conclusion: 'FAILURE', detailsUrl: 'https://github.com/example/workspace/actions/runs/1' };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute() {
      return JSON.stringify({ ...checked, statusCheckRollup: [...checked.statusCheckRollup, broken] });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate), error => {
    assert.equal(error.failure.kind, 'github-ci-failed');
    assert.deepEqual(error.failure.checks, [{ name: 'browser', state: 'FAILURE', url: broken.detailsUrl }]);
    return true;
  });
});

test('a moved base is detected before the GitHub merge mutation', async () => {
  let reads = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      assert.ok(!args.includes('PUT'));
      reads++;
      return JSON.stringify({ object: { sha: 'c'.repeat(40) } });
    }
  });
  await assert.rejects(remote.merge(1, candidate, target), error => error.failure.kind === 'stale-base-before-merge');
  assert.equal(reads, 1);
});

test('the configured assurance workflow dispatches against a matching PR and reuses a completed matching check', async () => {
  const calls = [];
  const proof = {
    number: 1, branch, candidate, baseCommit: target, key: 'c'.repeat(64), summary: 'Verified candidate'
  };
  let complete = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test', 'factory/independent-assurance'],
    assuranceWorkflow: 'factory-assurance.yml',
    async execute(_file, args) {
      calls.push(args);
      if (args[0] === 'pr') return JSON.stringify(checked);
      if (args[0] === 'api') return JSON.stringify({ check_runs: complete ? [{
        external_id: proof.key, app: { slug: 'github-actions' }, name: 'factory/independent-assurance', conclusion: 'success'
      }] : [] });
      assert.equal(args[1], 'run');
      assert.equal(args[2], 'factory-assurance.yml');
      assert.ok(args.includes(`head=${candidate}`));
      assert.ok(args.includes(`base=${target}`));
      assert.ok(args.includes(`key=${proof.key}`));
      assert.ok(args.includes('pull=1'));
      complete = true;
      return '';
    }
  });
  assert.equal(await remote.publishAssurance(proof), true);
  assert.equal(await remote.publishAssurance(proof), false);
  assert.equal(calls.filter(args => args[0] === 'workflow').length, 1);
  await assert.rejects(remote.publishAssurance({ ...proof, candidate: target }), error => error.failure.kind === 'github-pr-changed');
  assert.equal(calls.filter(args => args[0] === 'workflow').length, 1);
});

test('an observed target advance ends the CI wait so a candidate can be reconciled', async () => {
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    execute() { assert.fail('An obsolete candidate does not need another CI poll'); }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { targetAdvanced: () => true }),
    error => error.failure.kind === 'stale-base-during-ci');
});
