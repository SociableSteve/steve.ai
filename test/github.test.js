import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { github, matchesReviewRevisions } from '../src/github.js';

const candidate = 'a'.repeat(40);
const target = 'b'.repeat(40);
const branch = 'factory/fixture';
const checked = {
  number: 1, url: 'https://github.com/example/workspace/pull/1', headRefOid: candidate,
  headRefName: branch, baseRefName: 'main', state: 'OPEN', isCrossRepository: false,
  statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }]
};

test('a lost PR creation response is recovered through a fresh read without creating twice', async () => {
  const calls = [];
  let createArgs;
  let lists = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1,
    async execute(_file, args) {
      const action = args[1];
      calls.push(action);
      if (action === 'create') createArgs = args;
      if (action === 'create') throw new Error('Connection reset after PR creation');
      if (action === 'list') return JSON.stringify(++lists < 3 ? [] : [
        { ...checked, number: 8, isCrossRepository: true }, checked
      ]);
      assert.equal(action, 'view');
      assert.equal(args[2], '1');
      return JSON.stringify(checked);
    }
  });
  const result = await remote.publish({ branch, candidate, brief: { objective: 'Report fix', requirements: ['Update docs'] }, id: 'mission', originatingIssue: 123 });
  assert.deepEqual(result, { ...checked, recoveredPublication: true });
  assert.match(createArgs[createArgs.indexOf('--body') + 1], /Closes #123/);
  assert.doesNotMatch(createArgs[createArgs.indexOf('--body') + 1], /Closes #456/);
  assert.deepEqual(calls, ['list', 'create', 'list', 'list', 'view']);
});

test('PR description omits issue closing syntax without resolved issue provenance', async () => {
  let body;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      if (args[1] === 'list') return '[]';
      if (args[1] === 'create') { body = args[args.indexOf('--body') + 1]; return 'https://github.com/example/workspace/pull/2'; }
      if (args[1] === 'view') return JSON.stringify({ ...checked, number: 2, url: 'https://github.com/example/workspace/pull/2' });
      assert.fail(`Unexpected GitHub command: ${args[1]}`);
    }
  });
  await remote.publish({ branch, candidate, brief: { objective: 'Report fix', requirements: ['Update docs'] }, id: 'mission' });
  assert.doesNotMatch(body, /Closes #\d+/);
});

test('publication replay can locate an open PR on the mission branch before pushing', async () => {
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      if (args[1] === 'list') return JSON.stringify([
        { ...checked, number: 8, isCrossRepository: true },
        { ...checked, number: 9, state: 'CLOSED' },
        checked
      ]);
      assert.equal(args[1], 'view');
      assert.equal(args[2], '1');
      return JSON.stringify({ ...checked, reviewDecision: 'CHANGES_REQUESTED' });
    }
  });
  assert.equal((await remote.findMissionPull(branch)).reviewDecision, 'CHANGES_REQUESTED');
});

test('publication comment snapshots use writer decisions and keep unresolved notes from earlier commits', async () => {
  const comment = { id: 'new', url: 'https://github.com/example/workspace/pull/1#discussion_r1',
    originalCommit: { oid: target }, author: { login: 'reviewer' },
    pullRequestReview: { id: 'review', state: 'CHANGES_REQUESTED' } };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
      assert.ok(args[3].includes('writersOnly:true'));
      const pullRequest = { ...checked, reviewDecision: 'CHANGES_REQUESTED',
        latestOpinionatedReviews: { nodes: [{ id: 'review', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } }],
          pageInfo: { hasNextPage: false } },
        reviewThreads: { nodes: [
          { id: 'thread', path: 'answer.txt', isOutdated: true, isResolved: false,
            comments: { nodes: [comment], pageInfo: { hasPreviousPage: false } } },
          { isResolved: true, comments: { pageInfo: { hasPreviousPage: true } } }
        ], pageInfo: { hasNextPage: false } }
      };
      return JSON.stringify({ data: { repository: { pullRequest } } });
    }
  });
  assert.deepEqual(await remote.publicationComments(1, branch, candidate), {
    reviewers: ['reviewer'], reviewRevisions: ['review:'], approvals: [], blockingReviewIds: ['review'],
    comments: [{ id: 'new', url: comment.url, path: 'answer.txt', reviewer: 'reviewer', threadId: 'thread',
      revision: 'new:', reviewId: 'review', state: 'CHANGES_REQUESTED', outdated: true, resolved: false }]
  });
});

test('a paginated publication comment snapshot rejects a revision changed during the scan', async () => {
  let scans = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      const next = args.includes('after=cursor');
      if (!next) scans++;
      const nodes = next ? [] : [{ id: 'thread', isOutdated: true, isResolved: false,
        comments: { nodes: [{ id: 'note', lastEditedAt: scans === 1 ? null : '2026-12-24T09:00:00Z' }],
          pageInfo: { hasPreviousPage: false } } }];
      return JSON.stringify({ data: { repository: { pullRequest: {
        ...checked, reviewDecision: 'CHANGES_REQUESTED',
        latestOpinionatedReviews: { nodes: [], pageInfo: { hasNextPage: false } },
        reviewThreads: { nodes, pageInfo: { hasNextPage: !next, endCursor: 'cursor' } }
      } } } });
    }
  });
  assert.equal(await remote.publicationComments(1, branch, candidate), undefined);
  assert.equal(scans, 2);
});

test('publication review scans follow more than three thread pages and reject a repeated cursor', async () => {
  let repeat = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      const page = Number(args.find(arg => arg.startsWith('after='))?.slice(6) ?? 0);
      const reachedEnd = page === 4;
      const pullRequest = {
        ...checked, reviewDecision: 'CHANGES_REQUESTED', latestOpinionatedReviews: { nodes: [] },
        reviewThreads: {
          nodes: reachedEnd ? [{
            id: 'final-thread', path: 'answer.txt', comments: { nodes: [{ id: 'final-note' }], pageInfo: {} }
          }] : [{ isResolved: true }],
          pageInfo: { hasNextPage: !reachedEnd, endCursor: String(repeat && page === 1 ? page : page + 1) }
        }
      };
      return JSON.stringify({ data: { repository: { pullRequest } } });
    }
  });
  assert.deepEqual((await remote.publicationComments(1, branch, candidate)).comments.map(note => note.id), ['final-note']);
  repeat = true;
  assert.equal(await remote.publicationComments(1, branch, candidate), undefined);
});

test('publication comment snapshots read and confirm earlier pages inside an unresolved thread', async () => {
  const pages = [];
  const latest = { id: 'thread', path: 'answer.txt', isOutdated: true, isResolved: false };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      const earlier = args.includes('before=cursor');
      pages.push(earlier);
      const comments = earlier ? { nodes: [{ id: 'earlier' }], pageInfo: { hasPreviousPage: false } } :
        { nodes: [{ id: 'latest' }], pageInfo: { hasPreviousPage: true, startCursor: 'cursor' } };
      if (earlier) return JSON.stringify({ data: { node: { ...latest, comments } } });
      return JSON.stringify({ data: { repository: { pullRequest: {
        ...checked, reviewDecision: 'CHANGES_REQUESTED',
        latestOpinionatedReviews: { nodes: [], pageInfo: { hasNextPage: false } },
        reviewThreads: { nodes: [{ ...latest, comments }], pageInfo: { hasNextPage: false } }
      } } } });
    }
  });
  const result = await remote.publicationComments(1, branch, candidate);
  assert.deepEqual(result.comments.map(note => note.id), ['latest', 'earlier']);
  assert.deepEqual(pages, [false, true, false, true]);
});

test('an ambiguous PR creation stays unconfirmed when the candidate changes before the fresh read', async () => {
  let creates = 0;
  const publicationError = new Error('Connection reset after PR creation');
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      if (args[1] === 'create') {
        creates++;
        throw publicationError;
      }
      if (args[1] === 'list') return JSON.stringify(creates ? [checked] : []);
      assert.equal(args[1], 'view');
      return JSON.stringify({ ...checked, headRefOid: target });
    }
  });
  await assert.rejects(remote.publish({
    branch, candidate, brief: { objective: 'Report fix', requirements: ['Update docs'] }, id: 'mission'
  }), error => error === publicationError);
  assert.equal(creates, 1);
});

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

test('deployment observation reads only the configured environment and exact merge commit', async () => {
  let state = 'in_progress';
  const calls = [];
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], deploymentEnvironment: 'staging',
    async execute(file, args) {
      assert.equal(file, 'gh');
      assert.equal(args[0], 'api');
      calls.push(args[1]);
      if (args[1].includes('deployments?')) return JSON.stringify([{ id: 14 }]);
      return JSON.stringify([{ state, environment_url: 'https://staging.example.com' }]);
    }
  });
  assert.equal(remote.deploymentEnvironment, 'staging');
  assert.equal(await remote.lookupDeployment(target), undefined);
  state = 'success';
  assert.deepEqual(await remote.lookupDeployment(target), {
    state: 'success', githubState: 'success', url: 'https://staging.example.com'
  });
  assert.deepEqual(calls, [
    `repos/example/workspace/deployments?sha=${target}&environment=staging`,
    'repos/example/workspace/deployments/14/statuses',
    `repos/example/workspace/deployments?sha=${target}&environment=staging`,
    'repos/example/workspace/deployments/14/statuses'
  ]);
});

test('deployment history can recover a success before the deadline across later attempts', async () => {
  const before = '2026-12-24T09:00:00Z';
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], deploymentEnvironment: 'staging',
    async execute(_file, args) {
      if (args[1].includes('deployments?')) return JSON.stringify([
        { id: 16, created_at: '2026-12-24T09:01:00Z' },
        { id: 15, created_at: '2026-12-24T08:59:00Z' },
        { id: 14, created_at: '2026-12-24T08:58:00Z' }
      ]);
      if (args[1].includes('15/statuses?')) return JSON.stringify([
        { state: 'success', created_at: '2026-12-24T09:01:00Z' },
        { state: 'queued', created_at: '2026-12-24T08:59:00Z' }
      ]);
      assert.ok(args[1].includes('14/statuses?'));
      return JSON.stringify([
        { state: 'inactive', created_at: '2026-12-24T09:02:00Z' },
        { state: 'success', created_at: '2026-12-24T08:58:30Z', environment_url: 'https://staging.example.com' }
      ]);
    }
  });
  assert.deepEqual(await remote.lookupDeployment(target, { before }), {
    state: 'success', githubState: 'success', url: 'https://staging.example.com'
  });
});

test('a historical deployment lookup pages through both newer attempts and newer statuses', async () => {
  const before = '2026-12-24T09:00:00Z';
  const calls = [];
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], deploymentEnvironment: 'staging',
    async execute(_file, args) {
      const url = new URL(args[1], 'https://api.github.com/');
      const page = url.searchParams.get('page');
      const list = url.pathname.endsWith('/deployments');
      calls.push([list ? 'deployments' : 'statuses', page]);
      if (list) return JSON.stringify(page === '1' ?
        Array.from({ length: 100 }, () => ({ created_at: '2026-12-24T09:01:00Z' })) :
        [{ id: 2, created_at: '2026-12-24T08:55:00Z' }]);
      return JSON.stringify(page === '1' ?
        Array.from({ length: 100 }, () => ({ state: 'success', created_at: '2026-12-24T09:01:00Z' })) :
        [{ state: 'failure', created_at: '2026-12-24T08:56:00Z' }]);
    }
  });
  assert.equal((await remote.lookupDeployment(target, { before })).state, 'failed');
  assert.deepEqual(calls, [['deployments', '1'], ['deployments', '2'], ['statuses', '1'], ['statuses', '2']]);
});

test('a GitHub deployment marked inactive keeps its earlier confirmed outcome', async () => {
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], deploymentEnvironment: 'staging',
    async execute(_file, args) {
      if (args[1].includes('deployments?')) return JSON.stringify([{ id: 1 }]);
      return JSON.stringify([
        { state: 'inactive' }, { state: 'success', environment_url: 'https://staging.example.com' }
      ]);
    }
  });
  assert.deepEqual(await remote.lookupDeployment(target), {
    state: 'success', githubState: 'success', url: 'https://staging.example.com'
  });
});

test('GitHub billing blocks a required hosted job only when it never started', async () => {
  const jobId = 42;
  const detailsUrl = `https://github.com/example/workspace/actions/runs/120/job/${jobId}`;
  const message = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
  for (const { started, earlier } of [{ started: false }, { started: true }, { started: false, earlier: true }]) {
    const remote = github({
      repository: 'example/workspace', base: 'main', checks: ['test'],
      async execute(_file, args) {
        if (args[0] === 'pr') return JSON.stringify({
          ...checked, statusCheckRollup: [
            ...Array.from({ length: earlier ? 4 : 0 }, (_, i) => ({ name: `optional-${i}`, conclusion: 'FAILURE' })),
            { name: 'test', conclusion: 'FAILURE', detailsUrl }
          ]
        });
        if (args[1].includes('/annotations')) {
          return JSON.stringify([{ path: '.github', annotation_level: 'failure', message }]);
        }
        assert.equal(args[1], `repos/example/workspace/actions/jobs/${jobId}`);
        return JSON.stringify({ id: jobId, status: 'completed', conclusion: 'failure', steps: started ? [{ name: 'Build' }] : [] });
      }
    });
    await assert.rejects(remote.waitForChecks(1, branch, candidate), error => {
      assert.equal(error.failure.kind, started ? 'github-ci-failed' : 'github-actions-billing');
      assert.equal(error.failure.checks[0].annotations[0].message, message);
      assert.equal(error.failure.checks[0].url, detailsUrl);
      return true;
    });
  }
});

test('an assurance key preserves billing evidence without accepting an unkeyed check', async () => {
  const name = 'factory/independent-assurance';
  const assuranceKey = 'c'.repeat(64);
  const detailsUrl = 'https://github.com/example/workspace/actions/runs/120/job/42';
  let billableFailure = true;
  let matching = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: [name], assuranceWorkflow: 'factory-assurance.yml',
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify({ ...checked, statusCheckRollup: [{ name, conclusion: 'FAILURE', detailsUrl }] });
      if (args[1].includes('/annotations')) return JSON.stringify(billableFailure ? [{
        path: '.github', annotation_level: 'failure',
        message: 'The job was not started because recent account payments have failed or your spending limit needs to be increased.'
      }] : []);
      if (args[1].endsWith('/actions/jobs/42')) return JSON.stringify({ id: 42, status: 'completed', conclusion: 'failure', steps: [] });
      assert.ok(args[1].includes('/check-runs'));
      return JSON.stringify({ check_runs: matching ? [{
        external_id: assuranceKey, name, app: { slug: 'github-actions' }, conclusion: 'success'
      }] : [] });
    }
  });
  const options = { assuranceKey, deferPending: true };
  await assert.rejects(remote.waitForChecks(1, branch, candidate, options), error =>
    error.failure.kind === 'github-actions-billing' && error.failure.checks[0].url === detailsUrl);
  billableFailure = false;
  await assert.rejects(remote.waitForChecks(1, branch, candidate, options), error => error.failure.kind === 'github-ci-pending');
  billableFailure = true;
  matching = true;
  assert.equal((await remote.waitForChecks(1, branch, candidate, options))[0].state, 'SUCCESS');
});

test('a billing-blocked assurance job retains outstanding review feedback', async () => {
  const name = 'factory/independent-assurance';
  const detailsUrl = 'https://github.com/example/workspace/actions/runs/120/job/42';
  const pullRequest = {
    ...checked, reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [{ name, conclusion: 'FAILURE', detailsUrl }],
    latestOpinionatedReviews: { nodes: [{ id: 'review', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } }] },
    reviewThreads: { nodes: [], pageInfo: {} }
  };
  let stallReview = false;
  let reviewInterrupted = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: [name], assuranceWorkflow: 'factory-assurance.yml', waitMs: 150,
    async execute(_file, args, { signal }) {
      if (args[0] === 'pr') return JSON.stringify(pullRequest);
      if (args[1] === 'graphql') {
        if (stallReview) {
          try { await delay(1000, undefined, { signal }); }
          catch (error) { reviewInterrupted = true; throw error; }
        }
        return JSON.stringify({ data: { repository: { pullRequest }, nodes: [{ id: 'review', body: 'Add a regression case.' }] } });
      }
      if (args[1].includes('/annotations')) return JSON.stringify([{
        path: '.github', annotation_level: 'failure',
        message: 'The job was not started because recent account payments have failed or your spending limit needs to be increased.'
      }]);
      if (args[1].endsWith('/actions/jobs/42')) return JSON.stringify({ id: 42, status: 'completed', conclusion: 'failure', steps: [] });
      return JSON.stringify({ check_runs: [] });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { assuranceKey: 'a'.repeat(64) }), error =>
    error.failure.kind === 'github-actions-billing' && error.failure.review.revisions.includes('review:') &&
    error.failure.checks[0].url === detailsUrl);
  stallReview = true;
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { assuranceKey: 'a'.repeat(64) }), error =>
    error.failure.kind === 'github-actions-billing' && error.failure.checks[0].url === detailsUrl);
  assert.equal(reviewInterrupted, true);
});

test('the CI wait reports missing and active check names until they succeed', async () => {
  const progress = [];
  let polls = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test', 'acceptance'], pollMs: 1, waitMs: 500,
    execute() {
      return JSON.stringify({ ...checked, statusCheckRollup: ++polls === 1 ?
        [{ name: 'test', conclusion: 'SUCCESS' }, { name: 'browser', status: 'IN_PROGRESS' }] :
        ['test', 'acceptance', 'browser'].map(name => ({ name, conclusion: 'SUCCESS' })) });
    }
  });
  await remote.waitForChecks(1, branch, candidate, { onCheckProgress: update => progress.push(update) });
  assert.deepEqual(progress, [
    { pendingCount: 2, pending: ['acceptance', 'browser'] }, { pendingCount: 0, pending: [] }
  ]);
});

test('progress retains changes outside the first three pending names', async () => {
  const progress = [];
  const results = [['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'e'], []];
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: [], pollMs: 1, waitMs: 500,
    execute() {
      return JSON.stringify({ ...checked, statusCheckRollup:
        results.shift().map(name => ({ name, status: 'IN_PROGRESS' })) });
    }
  });
  await remote.waitForChecks(1, branch, candidate, { onCheckProgress: update => progress.push(update) });
  assert.deepEqual(progress, [
    { pendingCount: 4, pending: ['a', 'b', 'c', 'd'] },
    { pendingCount: 4, pending: ['a', 'b', 'c', 'e'] },
    { pendingCount: 0, pending: [] }
  ]);
});

test('a factory can release the worker immediately while exact-candidate checks are pending', async () => {
  let reads = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    execute() {
      reads++;
      return JSON.stringify({ ...checked, statusCheckRollup: [{ name: 'test', status: 'IN_PROGRESS' }] });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { deferPending: true }), error =>
    error.failure.kind === 'github-ci-pending' && error.failure.pending[0] === 'test' && Date.parse(error.failure.until) > Date.now());
  assert.equal(reads, 1);
});

test('issue reads are scoped to the configured repo and return bounded context', async () => {
  const issue = { number: 34, title: 'Verification', state: 'CLOSED',
    url: 'https://github.com/example/workspace/issues/34', body: 'a'.repeat(7999) + '🙂 tail' };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(file, args) {
      assert.equal(file, 'gh');
      assert.deepEqual(args, ['issue', 'view', '34', '--repo', 'example/workspace', '--json', 'number,title,body,state,url']);
      return JSON.stringify(issue);
    }
  });
  const view = await remote.issue(34);
  assert.equal(view.title, issue.title);
  assert.equal(view.body.length, 8000);
  assert.equal(view.body.isWellFormed(), true);
  assert.equal(view.truncated, true);
  await assert.rejects(remote.issue('34'), /Invalid issue number/);
});

test('linked PR review evidence distinguishes revisions, reports limits and rejects a moved head', async () => {
  const review = (commit, state, body) => ({
    author: { login: 'copilot-pull-request-reviewer' }, commit: { oid: commit }, state, body,
    url: 'https://github.com/example/workspace/pull/1#pullrequestreview-10',
    comments: { totalCount: 6, nodes: [{
      path: 'src/server.js', line: 41, url: 'https://github.com/example/workspace/pull/1#discussion_r20',
      body: 'a'.repeat(499) + '🙂 Remainder'
    }] }
  });
  let headRefOid = candidate;
  let oneReview = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(file, args) {
      assert.equal(file, 'gh');
      assert.deepEqual(args.slice(0, 3), ['api', 'graphql', '-f']);
      assert.deepEqual(args.slice(4), ['-f', 'owner=example', '-f', 'repo=workspace', '-F', 'number=1']);
      return JSON.stringify({ data: { repository: { pullRequest: {
        headRefOid, reviewDecision: 'REVIEW_REQUIRED',
        reviews: oneReview ? { totalCount: 1, nodes: [
          { ...review(candidate, 'COMMENTED', 'x'.repeat(900)),
            comments: { ...review(candidate, 'COMMENTED', '').comments, totalCount: 1 } }
        ] } : { totalCount: 13, nodes: [
          review(target, 'CHANGES_REQUESTED', 'Earlier implementation'),
          review(candidate, 'APPROVED', 'Current revision'),
          review(candidate, 'PENDING', 'This has not been submitted')
        ] }
      } } } });
    }
  });
  const details = await remote.reviewDetails(checked);
  assert.equal(details.decision, 'REVIEW_REQUIRED');
  assert.equal(details.truncated, true);
  assert.deepEqual(details.current.map(item => [item.commit, item.state, item.summary]), [[candidate, 'APPROVED', 'Current revision']]);
  assert.deepEqual(details.earlier.map(item => [item.commit, item.state]), [[target, 'CHANGES_REQUESTED']]);
  assert.equal(details.earlier[0].commentsTruncated, true);
  assert.deepEqual(details.earlier[0].comments[0], {
    path: 'src/server.js', line: 41, url: 'https://github.com/example/workspace/pull/1#discussion_r20',
    text: 'a'.repeat(499) + '�'
  });
  oneReview = true;
  const clipped = await remote.reviewDetails(checked);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.current[0].summaryTruncated, true);
  assert.equal(clipped.current[0].summary.length, 750);
  assert.equal(clipped.current[0].commentsTruncated, true);
  headRefOid = target;
  assert.deepEqual(await remote.reviewDetails(checked), { headChanged: true });
  await assert.rejects(remote.reviewDetails({ number: '1' }), /Invalid pull request number/);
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

test('changes requested expose blocking review summaries and unresolved current inline comments', async () => {
  const url = checked.url + '#review';
  const comment = { id: 'comment', author: { login: 'reviewer' }, url };
  const blockingReview = { ...comment, id: 'review', state: 'CHANGES_REQUESTED' };
  const body = 'Handle the missing input';
  let pages = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify({ ...checked, reviewDecision: 'CHANGES_REQUESTED' });
      assert.equal(args[1], 'graphql');
      assert.deepEqual(args.slice(4, 10), ['-f', 'owner=example', '-f', 'name=workspace', '-F', 'number=1']);
      if (args[3].includes('nodes(ids:')) {
        assert.deepEqual(args.slice(10), ['-f', 'ids[]=review', '-f', 'ids[]=comment', '-f', 'ids[]=thread']);
        return JSON.stringify({ data: {
          repository: { pullRequest: {
            ...checked, reviewDecision: 'CHANGES_REQUESTED', latestOpinionatedReviews: { nodes: [blockingReview] }
          } },
          nodes: [{ id: 'review', body: body.repeat(100) }, { id: 'comment', body }, { id: 'thread', isResolved: false }]
        } });
      }
      assert.match(args[3], /latestOpinionatedReviews\(first:20,writersOnly:true\)/);
      pages++;
      const next = args.includes('after=next');
      return JSON.stringify({ data: { repository: { pullRequest: {
        ...checked, reviewDecision: 'CHANGES_REQUESTED',
        latestOpinionatedReviews: { nodes: [blockingReview] },
        reviewThreads: {
          pageInfo: { hasNextPage: !next, endCursor: next ? null : 'next' },
          nodes: next ? [
            { id: 'thread', path: 'source.js', line: 20, comments: { nodes: [{ ...comment, author: { login: 'other-reviewer' } }, comment] } }
          ] : [
            { isResolved: true, comments: { nodes: [comment] } },
            { isOutdated: true, comments: { nodes: [comment] } }
          ]
        }
      } } } });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { assuranceKey: 'c'.repeat(64) }), error => {
    assert.equal(error.failure.kind, 'github-review-changes');
    const expected = { reviewer: 'reviewer', body, url };
    assert.deepEqual(error.failure.reviews, [{ ...expected, body: body.repeat(100).slice(0, 1000) }]);
    assert.deepEqual(error.failure.comments, [{ ...expected, path: 'source.js', line: 20 }]);
    assert.equal(error.failure.feedbackTruncated, true);
    return true;
  });
  assert.equal(pages, 4);
});

test('review feedback read after approval does not trigger remediation', async () => {
  let views = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 500,
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify({
        ...checked, reviewDecision: ++views === 1 ? 'CHANGES_REQUESTED' : 'APPROVED'
      });
      return JSON.stringify({ data: { repository: { pullRequest: { ...checked, reviewDecision: 'APPROVED' } } } });
    }
  });
  await remote.waitForChecks(1, branch, candidate);
  assert.equal(views, 3);
});

test('replacement blocking reviewers are reread even while GitHub still requests changes', async () => {
  const changed = { ...checked, reviewDecision: 'CHANGES_REQUESTED' };
  const review = (id, login) => ({ id, state: 'CHANGES_REQUESTED', author: { login }, url: checked.url + '#' + id });
  const previous = review('previous-review', 'previous');
  const current = review('current-review', 'current');
  let lists = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 500,
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify(changed);
      const fetchingBody = args.some(arg => arg.startsWith('ids[]='));
      const blocking = fetchingBody || lists++ > 0 ? current : previous;
      return JSON.stringify({ data: {
        repository: { pullRequest: {
          ...changed, latestOpinionatedReviews: { nodes: [blocking] },
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } }
        } },
        nodes: fetchingBody ? [{ id: current.id, body: 'Update the regression test.' }] : []
      } });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate), error => {
    assert.equal(error.failure.kind, 'github-review-changes');
    assert.deepEqual(error.failure.reviews, [{
      reviewer: 'current', url: current.url, body: 'Update the regression test.'
    }]);
    return true;
  });
  assert.equal(lists, 3);
});

test('the final review read drops resolved threads and tracks comment revisions beyond the excerpts', async () => {
  const pullRequest = {
    ...checked, reviewDecision: 'CHANGES_REQUESTED',
    latestOpinionatedReviews: { nodes: [{ id: 'review', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } }] }
  };
  const threads = Array.from({ length: 9 }, (_, index) => ({
    id: 't' + index, path: 'source.js', line: index + 1,
    comments: { nodes: [{ id: 'c' + index, lastEditedAt: '2026-12-23T12:00:00Z', author: { login: 'reviewer' } }] }
  }));
  threads[8].comments.pageInfo = { hasNextPage: true, endCursor: 'thread-page' };
  let bodyReads = 0;
  let editPrior = false;
  let reopen = false;
  let missingThread = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], waitMs: 500,
    async execute(_file, args) {
      if (args.includes('id=t8')) return JSON.stringify({ data: { node: missingThread ? null : {
        comments: { pageInfo: { hasNextPage: false }, nodes: [{
          id: 'next-page', lastEditedAt: '2026-12-23T12:00:00Z', author: { login: 'reviewer' }
        }] }
      } } });
      const ids = args.filter(arg => arg.startsWith('ids[]=')).map(arg => arg.slice(6));
      if (!ids.length) return JSON.stringify({ data: { repository: { pullRequest: {
        ...pullRequest, reviewThreads: { nodes: !reopen && bodyReads > 1 ? threads.slice(1) : threads,
          pageInfo: { hasNextPage: false } }
      } } } });
      bodyReads++;
      return JSON.stringify({ data: {
        repository: { pullRequest },
        nodes: ids.map(id => id.startsWith('t') ? { id, isResolved: id === 't0' && (reopen ? bodyReads === 1 : bodyReads > 1) } :
          { id, body: 'a'.repeat(1500), ...(id.startsWith('c') && { lastEditedAt: '2026-12-23T12:00:00Z' }) }),
        verified: args.filter(arg => arg.startsWith('verify[]=')).map(arg => arg.slice(9)).map(id => ({
          id, ...(id.startsWith('c') && {
            lastEditedAt: editPrior && id === 'c1' ? '2026-12-23T12:02:00Z' : '2026-12-23T12:00:00Z'
          })
        }))
      } });
    }
  });
  const feedback = await remote.refreshReviewFeedback(1, branch, candidate);
  assert.equal(feedback.comments.length, 8);
  assert.ok(feedback.comments.every(comment => comment.line !== 1));
  assert.equal(feedback.feedbackTruncated, true);
  assert.equal(feedback.metadataIncomplete, false);
  assert.ok(feedback.revisions.includes('c8:2026-12-23T12:00:00Z'));
  assert.ok(feedback.revisions.includes('next-page:2026-12-23T12:00:00Z'));
  assert.equal(matchesReviewRevisions(feedback.revisions, feedback), true);
  assert.equal(matchesReviewRevisions(feedback.revisions, { ...feedback, revisions: [
    ...feedback.revisions, 'c8:2026-12-23T12:05:00Z'
  ] }), false);
  assert.equal(matchesReviewRevisions(feedback.revisions, { ...feedback, metadataIncomplete: true }), false);
  bodyReads = 0;
  const metadata = await remote.refreshReviewFeedback(1, branch, candidate, { metadataOnly: true });
  assert.equal(bodyReads, 0);
  assert.ok(metadata.revisions.includes('next-page:2026-12-23T12:00:00Z'));
  assert.equal(metadata.comments, undefined);
  missingThread = true;
  const incomplete = await remote.refreshReviewFeedback(1, branch, candidate, { metadataOnly: true });
  assert.equal(incomplete.metadataIncomplete, true);
  assert.ok(incomplete.revisions.includes('c8:2026-12-23T12:00:00Z'));
  missingThread = false;
  editPrior = true;
  await assert.rejects(remote.refreshReviewFeedback(1, branch, candidate, { timeoutMs: 60 }),
    error => error.failure?.kind === 'github-review-recheck-timeout');
  bodyReads = 0;
  editPrior = false;
  reopen = true;
  const reopened = await remote.refreshReviewFeedback(1, branch, candidate);
  assert.ok(reopened.revisions.includes('c0:2026-12-23T12:00:00Z'));
});

test('blocking writer opinions on a later page supply bounded review feedback', async () => {
  const reviewer = { id: 'blocking', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } };
  const pull = { ...checked, reviewDecision: 'CHANGES_REQUESTED' };
  let opinionPages = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    async execute(_file, args) {
      const next = args.includes('opinionAfter=next');
      if (next) opinionPages++;
      const pullRequest = {
        ...pull, latestOpinionatedReviews: {
          nodes: next ? [reviewer] : [{ id: 'approved', state: 'APPROVED', author: { login: 'approver' } }],
          pageInfo: { hasNextPage: !next, endCursor: 'next' }
        },
        reviewThreads: { nodes: [], pageInfo: {
          hasNextPage: !args.includes('after=threads'), endCursor: 'threads'
        } }
      };
      return JSON.stringify({ data: { repository: { pullRequest }, nodes: [{ id: reviewer.id, body: 'Please add a test.' }] } });
    }
  });
  const feedback = await remote.refreshReviewFeedback(1, branch, candidate);
  assert.deepEqual(feedback.revisions, ['blocking:']);
  assert.equal(feedback.metadataIncomplete, false);
  assert.equal(feedback.reviews[0].body, 'Please add a test.');
  assert.equal(opinionPages, 2);
});

test('addressed review cannot bypass CI and a CI failure carries current review evidence', async () => {
  let conclusion;
  const pullRequest = {
    ...checked, reviewDecision: 'CHANGES_REQUESTED',
    latestOpinionatedReviews: { nodes: [{ id: 'review', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } }] },
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } }
  };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 40,
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify({
        ...pullRequest, statusCheckRollup: [{ name: 'test', ...(conclusion ? { conclusion } : { status: 'IN_PROGRESS' }) }]
      });
      return JSON.stringify({ data: { repository: { pullRequest }, nodes: [{ id: 'review', body: 'Add a regression test.' }] } });
    }
  });
  const options = { deferReview: true, addressedReviewRevisions: ['review:'] };
  await assert.rejects(remote.waitForChecks(1, branch, candidate, options), error => error.failure.kind === 'github-ci-timeout');
  conclusion = 'SUCCESS';
  await assert.rejects(remote.waitForChecks(1, branch, candidate, options),
    error => error.failure.kind === 'github-review-required' && error.failure.reviewAddressed === true);
  conclusion = 'FAILURE';
  await assert.rejects(remote.waitForChecks(1, branch, candidate, options), error => {
    assert.equal(error.failure.kind, 'github-ci-failed');
    assert.equal(error.failure.checks[0].name, 'test');
    assert.equal(error.failure.review.reviews[0].body, 'Add a regression test.');
    return true;
  });
});

test('a thread reopening after an observed resolution requires a new review assessment', async () => {
  let metadataPolls = 0;
  const confirmed = [];
  const pullRequest = {
    ...checked, reviewDecision: 'CHANGES_REQUESTED',
    statusCheckRollup: [{ name: 'test', status: 'IN_PROGRESS' }],
    latestOpinionatedReviews: { nodes: [{ id: 'review', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } }] }
  };
  const thread = { id: 'thread', comments: { nodes: [{ id: 'comment', author: { login: 'reviewer' } }] } };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 300,
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify(pullRequest);
      const ids = args.filter(arg => arg.startsWith('ids[]=')).map(arg => arg.slice(6));
      return JSON.stringify({ data: {
        repository: { pullRequest: { ...pullRequest, reviewThreads: {
          nodes: ids.length || ++metadataPolls > 1 ? [thread] : [], pageInfo: { hasNextPage: false }
        } } },
        nodes: ids.map(id => ({ id, body: 'Cover the empty case.' }))
      } });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, {
    deferReview: true, addressedReviewRevisions: ['comment:', 'review:'],
    onAddressedReviewRevisions: revisions => confirmed.push(revisions)
  }), error => error.failure?.kind === 'github-review-changes' && error.failure.revisions.includes('comment:'));
  assert.deepEqual(confirmed, [['review:']]);
});

test('a paginated metadata scan retries if an earlier thread gains a comment between pages', async () => {
  let firstPageReads = 0;
  let replyAdded = false;
  const pull = {
    ...checked, reviewDecision: 'CHANGES_REQUESTED',
    latestOpinionatedReviews: { nodes: [{ id: 'review', state: 'CHANGES_REQUESTED', author: { login: 'reviewer' } }] }
  };
  const note = id => ({ id, author: { login: 'reviewer' } });
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 500,
    async execute(_file, args) {
      const after = args.includes('after=next-page');
      if (after) replyAdded = true;
      else firstPageReads++;
      const nodes = after ? [] : [{ id: 'first', comments: { nodes: [
        note('original'), ...(replyAdded ? [note('new-reply')] : [])
      ] } }];
      return JSON.stringify({ data: { repository: { pullRequest: { ...pull, reviewThreads: {
        nodes, pageInfo: { hasNextPage: !after, endCursor: 'next-page' }
      } } } } });
    }
  });
  const feedback = await remote.refreshReviewFeedback(1, branch, candidate, { metadataOnly: true });
  assert.equal(firstPageReads, 4);
  assert.deepEqual(feedback.revisions, ['new-reply:', 'original:', 'review:']);
});

test('a failed feedback lookup rechecks the current GitHub decision before remediation', async () => {
  let views = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 500,
    async execute(_file, args) {
      if (args[0] === 'api') throw new Error('Feedback unavailable');
      return JSON.stringify({ ...checked, reviewDecision: ++views === 1 ? 'CHANGES_REQUESTED' : 'APPROVED' });
    }
  });
  await remote.waitForChecks(1, branch, candidate);
  assert.equal(views, 3);
});

test('review feedback reads share the remaining CI time budget', async () => {
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], waitMs: 30,
    async execute(_file, args, { signal }) {
      if (args[0] === 'pr') return JSON.stringify({ ...checked, reviewDecision: 'CHANGES_REQUESTED' });
      await delay(5000, undefined, { signal });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate),
    error => error.failure?.kind === 'github-review-recheck-timeout');
});

test('a changed review decision cannot return CI success after the recheck deadline', async () => {
  let views = 0;
  let cancelled = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], waitMs: 50,
    async execute(_file, args, { signal }) {
      if (args[0] === 'api') {
        return JSON.stringify({ data: { repository: { pullRequest: { ...checked, reviewDecision: 'APPROVED' } } } });
      }
      if (++views === 1) return JSON.stringify({ ...checked, reviewDecision: 'CHANGES_REQUESTED' });
      try { await delay(100, undefined, { signal }); }
      catch (error) {
        cancelled = true;
        throw error;
      }
      return JSON.stringify({ ...checked, reviewDecision: 'APPROVED' });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate),
    error => error.failure?.kind === 'github-review-recheck-timeout');
  assert.equal(cancelled, true);
});

test('a keyed assurance read remains inside the recheck deadline after approval', async () => {
  const assuranceKey = 'c'.repeat(64);
  let pulls = 0;
  let assuranceReads = 0;
  const run = { name: 'factory/independent-assurance', app: { slug: 'github-actions' },
    conclusion: 'success', external_id: assuranceKey };
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], assuranceWorkflow: 'assurance.yml', waitMs: 60,
    async execute(_file, args, { signal }) {
      if (args[0] === 'pr') return JSON.stringify({
        ...checked, reviewDecision: ++pulls === 1 ? 'CHANGES_REQUESTED' : 'APPROVED'
      });
      if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: {
        ...checked, reviewDecision: 'APPROVED'
      } } } });
      assuranceReads++;
      await delay(300, undefined, { signal });
      return JSON.stringify({ check_runs: [run] });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { assuranceKey }),
    error => error.failure?.kind === 'github-review-recheck-timeout');
  assert.equal(assuranceReads, 1);
});

test('later CI polls stay within the original review recheck deadline', async () => {
  let pulls = 0;
  let interrupted = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 65,
    async execute(_file, args, { signal }) {
      if (args[0] === 'api') return JSON.stringify({ data: { repository: { pullRequest: {
        ...checked, reviewDecision: 'APPROVED'
      } } } });
      if (++pulls === 1) return JSON.stringify({ ...checked, reviewDecision: 'CHANGES_REQUESTED' });
      if (pulls === 2) return JSON.stringify({ ...checked, reviewDecision: 'APPROVED',
        statusCheckRollup: [{ name: 'test', status: 'IN_PROGRESS' }] });
      try { await delay(250, undefined, { signal }); }
      catch (error) { interrupted = true; throw error; }
      return JSON.stringify({ ...checked, reviewDecision: 'APPROVED' });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate),
    error => error.failure?.kind === 'github-review-recheck-timeout');
  assert.equal(interrupted, true);
});

test('slow CI annotations cannot extend the deadline after a review recheck', async () => {
  const detailsUrl = 'https://github.com/example/workspace/actions/runs/120/job/42';
  let interrupted = false;
  let pulls = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], waitMs: 100,
    async execute(_file, args, { signal }) {
      if (args[0] === 'pr') return JSON.stringify({
        ...checked, reviewDecision: ++pulls === 1 ? 'CHANGES_REQUESTED' : 'APPROVED',
        statusCheckRollup: [{ name: 'test', conclusion: 'FAILURE', detailsUrl }]
      });
      if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: { ...checked, reviewDecision: 'APPROVED' } } } });
      try { await delay(1000, undefined, { signal }); }
      catch (error) { interrupted = true; throw error; }
      return '[]';
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate), error =>
    error.failure.kind === 'github-ci-failed' && error.failure.checks[0].url === detailsUrl);
  assert.equal(interrupted, true);
});

test('when review feedback is unavailable the refreshed CI rollup classifies the failure', async () => {
  let pulls = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], waitMs: 500,
    async execute(_file, args) {
      if (args[0] === 'api') return JSON.stringify({ data: {} });
      const statusCheckRollup = ++pulls === 1 ? checked.statusCheckRollup : [{ name: 'test', conclusion: 'FAILURE' }];
      return JSON.stringify({ ...checked, reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate), error =>
    error.failure?.kind === 'github-ci-failed' && error.failure.checks[0].name === 'test' &&
    error.failure.review.feedbackUnavailable === true);
});

test('a factory with a durable review monitor can release CI immediately while approval is required', async () => {
  let reads = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 50, waitMs: 500,
    async execute() {
      reads++;
      return JSON.stringify({ ...checked, reviewDecision: 'REVIEW_REQUIRED' });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { deferReview: true }),
    error => error.failure.kind === 'github-review-required');
  assert.equal(reads, 1);
});

test('an unavailable status read defers CI without turning a transport error into a failed check', async () => {
  for (const [message, expectedReads] of [
    ['HTTP 502: Bad Gateway', 3],
    ['Get "https://api.github.com/graphql": unexpected EOF', 3],
    ['Client.Timeout exceeded while awaiting headers', 3],
    ['connect: network is unreachable', 3],
    ['HTTP 429: Too Many Requests', 1],
    ['You have exceeded a secondary rate limit (HTTP 403)', 1],
    ['GraphQL: API rate limit exceeded for user ID 1234.', 1],
    ['Resource not accessible by integration (HTTP 403)', 1]
  ]) {
    let reads = 0;
    const remote = github({
      repository: 'example/workspace', base: 'main', checks: ['test'], pollMs: 1, waitMs: 500,
      async execute() { reads++; throw new Error(message); }
    });
    await assert.rejects(remote.waitForChecks(1, branch, candidate, { deferPending: true }), error => {
      if (message.startsWith('Resource not accessible')) return error.failure === undefined && error.message === message;
      assert.equal(error.failure.kind, 'github-ci-unavailable');
      assert.equal(error.failure.reason, message);
      assert.ok(Date.parse(error.failure.until) > Date.now());
      return true;
    });
    assert.equal(reads, expectedReads);
  }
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

test('failed GitHub Actions checks carry bounded failure annotations from the configured repo', async () => {
  const url = 'https://github.com/example/workspace/actions/runs/1/job/2';
  const external = 'https://github.com/other/workspace/actions/runs/3/job/4';
  const statusCheckRollup = [
    { name: 'browser', conclusion: 'FAILURE', detailsUrl: url },
    { name: 'external', conclusion: 'FAILURE', detailsUrl: external }
  ];
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['browser'],
    async execute(_file, args) {
      if (args[0] === 'pr') return JSON.stringify({ ...checked, statusCheckRollup });
      assert.deepEqual(args, ['api', 'repos/example/workspace/check-runs/2/annotations?per_page=10']);
      return JSON.stringify([
        { annotation_level: 'warning', message: 'Not a failure' },
        { annotation_level: 'failure', path: '.github', start_line: 31, message: 'Unable to resolve action' }
      ]);
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate), error => {
    assert.deepEqual(error.failure.checks, [
      { name: 'browser', state: 'FAILURE', url, annotations: [{ path: '.github', line: 31, message: 'Unable to resolve action' }] },
      { name: 'external', state: 'FAILURE', url: external }
    ]);
    return true;
  });
});

test('a finished required check that only reports skipped or neutral cannot keep CI waiting', async () => {
  for (const state of ['SKIPPED', 'NEUTRAL']) {
    let reads = 0;
    const statusCheckRollup = [{ name: 'test', conclusion: state }];
    const remote = github({
      repository: 'example/workspace', base: 'main', checks: ['test'],
      execute() {
        reads++;
        return JSON.stringify({ ...checked, statusCheckRollup });
      }
    });
    await assert.rejects(remote.waitForChecks(1, branch, candidate), error =>
      error.failure?.kind === 'github-ci-failed' && error.failure.checks[0].state === state);
    assert.equal(reads, 1);
    assert.equal(remote.hasFailedChecks({ statusCheckRollup }), true);
  }
});

test('skipped checks are allowed alongside a successful run of the required check', async () => {
  const statusCheckRollup = [{ name: 'test', conclusion: 'SUCCESS' }, { name: 'test', conclusion: 'SKIPPED' },
    { name: 'optional', conclusion: 'NEUTRAL' }];
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    execute: () => JSON.stringify({ ...checked, statusCheckRollup })
  });
  await remote.waitForChecks(1, branch, candidate);
  assert.equal(remote.hasFailedChecks({ statusCheckRollup }), false);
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

test('a reconciled candidate requires a strict current-base rule before merge', async () => {
  const mutations = [];
  let strict = false;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    execute(_file, args) {
      if (args.includes('PUT')) {
        mutations.push(args);
        return JSON.stringify({ merged: true, sha: candidate });
      }
      if (args.some(value => value.includes('rules/branches/main'))) return JSON.stringify(strict ?
        [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true } }] : []);
      return JSON.stringify({ object: { sha: target } });
    }
  });
  await assert.rejects(remote.merge(1, candidate, target, { reconciledActiveTarget: true }),
    error => error.failure.kind === 'github-target-protection-required' && error.failure.base === 'main');
  assert.equal(mutations.length, 0);
  strict = true;
  assert.equal(await remote.merge(1, candidate, target, { reconciledActiveTarget: true }), candidate);
  assert.equal(mutations.length, 1);
  assert.ok(mutations[0].includes('sha=' + candidate));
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

test('assurance preflight and monitoring classify temporary and permanent read errors without dispatching', async () => {
  const key = 'c'.repeat(64);
  const proof = { number: 1, branch, candidate, baseCommit: target, key, summary: 'Verified candidate' };
  for (const [message, expectedReads, deferrable] of [
    ['HTTP 502: Bad Gateway', 3, true],
    ['HTTP 429: Too Many Requests', 1, true],
    ['GraphQL: API rate limit exceeded for user ID 1234.', 1, true],
    ['Resource not accessible by integration (HTTP 403)', 1, false]
  ]) {
    for (const failedRead of ['pr', 'api']) {
      const original = new Error(message);
      let reads = 0;
      const remote = github({
        repository: 'example/workspace', base: 'main', checks: ['test'],
        assuranceWorkflow: 'factory-assurance.yml', pollMs: 1, waitMs: 500,
        async execute(_file, args) {
          assert.ok(['pr', 'api'].includes(args[0]), 'A failed preflight must never dispatch the workflow');
          if (args[0] === failedRead) {
            reads++;
            throw original;
          }
          return JSON.stringify(checked);
        }
      });
      const matches = error => deferrable ? error.failure?.kind === 'github-ci-unavailable' &&
        error.failure.reason === message && Date.parse(error.failure.until) > Date.now() : error === original;
      await assert.rejects(remote.publishAssurance(proof, { deferPending: true }), matches);
      assert.equal(reads, expectedReads);
      if (failedRead === 'api') {
        await assert.rejects(remote.checkAssuranceStatus(candidate, key), matches);
        assert.equal(reads, expectedReads * 2);
      }
    }
  }
});

test('an observed target advance ends the CI wait so a candidate can be reconciled', async () => {
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test'],
    execute() { assert.fail('An obsolete candidate does not need another CI poll'); }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { targetAdvanced: () => true }),
    error => error.failure.kind === 'stale-base-during-ci');
});

test('a successful rollup with an old assurance key cannot satisfy CI or authorize merge', async () => {
  const assuranceKey = 'c'.repeat(64);
  const stale = { external_id: 'd'.repeat(64), name: 'factory/independent-assurance',
    app: { slug: 'github-actions' }, conclusion: 'success' };
  let matching = false;
  let writes = 0;
  const remote = github({
    repository: 'example/workspace', base: 'main', checks: ['test', stale.name],
    assuranceWorkflow: 'factory-assurance.yml', waitMs: 10, pollMs: 1,
    async execute(_file, args) {
      if (args[0] === 'pr') {
        return JSON.stringify({ ...checked, statusCheckRollup: [...checked.statusCheckRollup, stale] });
      }
      if (args.includes('--method')) {
        writes++;
        return JSON.stringify({ merged: true, sha: target });
      }
      if (args[1].includes('git/ref/heads/')) return JSON.stringify({ object: { sha: target } });
      return JSON.stringify({ check_runs: matching ? [{ ...stale, external_id: assuranceKey }] : [stale] });
    }
  });
  await assert.rejects(remote.waitForChecks(1, branch, candidate, { assuranceKey }),
    error => error.failure.kind === 'github-ci-timeout' && error.failure.pending.includes(stale.name));
  await assert.rejects(remote.merge(1, candidate, target, { assuranceKey }), /requested independent assurance/);
  assert.equal(writes, 0);
  matching = true;
  assert.ok((await remote.waitForChecks(1, branch, candidate, { assuranceKey })).some(check => check.name === stale.name));
  assert.equal(await remote.merge(1, candidate, target, { assuranceKey }), target);
  assert.equal(writes, 1);
});
