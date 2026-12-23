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
