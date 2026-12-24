import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createFactory } from '../src/factory.js';
import { missionStore } from '../src/mission-store.js';
import { modelPrices } from '../src/models.js';
import { run } from '../src/process.js';
import { web } from '../src/server.js';

async function until(read, predicate) {
  for (let n = 0; n < 250; n++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(20);
  }
  assert.fail('Timed out waiting for the expected state');
}

const brief = {
  objective: 'Preserve dashboard filters',
  requirements: ['Keep active filters when navigating'],
  acceptance: ['The documented selection survives reopening'],
  constraints: [], assumptions: []
};

async function fixture(t, agent, setupRemote) {
  const root = await mkdtemp(join(tmpdir(), 'steve-conversation-'));
  const seed = join(root, 'seed');
  const data = join(root, 'factory');
  const git = (directory, ...args) => run('git', ['-C', directory, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args]);
  await git(root, 'init', '-b', 'main', seed);
  await writeFile(join(seed, 'README.md'), 'Filters are preserved on reopen.\n');
  await git(seed, 'add', 'README.md');
  await git(seed, 'commit', '-m', 'Baseline');
  await mkdir(data);
  const remote = { remote: seed, async publish() { assert.fail('The verified unchanged candidate must not be published'); } };
  await setupRemote?.(remote, seed, git);
  const options = {
    data, repository: 'example/workspace', base: 'main', maxRunMs: 5000, agent,
    remote
  };
  let factory = createFactory(options);
  const server = web(factory).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  let serverOpen = true;
  t.after(async () => {
    if (serverOpen) await new Promise(resolve => server.close(resolve));
    await factory.close();
    await rm(root, { recursive: true, force: true });
  });
  async function post(path, body) {
    const response = await fetch(origin + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  const detail = async id => (await fetch(`${origin}/api/conversations/${id}`)).json();
  return {
    origin, data, factory, post, detail,
    create: () => post('/api/conversations', {}),
    send: (id, text) => post(`/api/conversations/${id}/messages`, { text }),
    async restart() {
      if (serverOpen) await new Promise(resolve => server.close(resolve));
      serverOpen = false;
      await factory.close();
      factory = createFactory(options);
      return factory;
    }
  };
}

test('a Product Owner inspects a linked pull request with a deleted branch, failed checks and reviews', async t => {
  const id = 'linked-mission';
  const branch = 'factory/linked-mission';
  const url = 'https://github.com/example/workspace/pull/9';
  const failedChecks = [{ name: 'report-ci', annotations: [{ message: 'Unable to resolve action' }] }];
  const reviews = { decision: null, current: [], earlier: [{ state: 'CHANGES_REQUESTED', summary: 'Cover the empty state' }] };
  let pull;
  const f = await fixture(t, async (_role, _instructions, input, { directory, readOnly }) => {
    assert.deepEqual(input.missions[0].pr, { number: 9, url });
    if (!directory) return { action: 'inspect', missionId: id };
    assert.equal(readOnly, true);
    assert.equal(input.inspection.branch, branch);
    assert.equal(input.inspection.commit, pull.headRefOid);
    assert.deepEqual(input.inspection.failedChecks, failedChecks);
    assert.deepEqual(input.inspection.reviews, reviews);
    const evidence = await readFile(join(directory, 'README.md'), 'utf8');
    return { action: 'reply', text: evidence.trim() };
  }, async (remote, seed, git) => {
    await git(seed, 'switch', '-c', branch);
    await writeFile(join(seed, 'README.md'), 'The workflow differs on the mission branch.\n');
    await git(seed, 'commit', '-am', 'Change README on mission branch');
    pull = {
      number: 9, url, headRefName: branch, baseRefName: 'main', state: 'CLOSED', isCrossRepository: false,
      headRefOid: await git(seed, 'rev-parse', 'HEAD'), statusCheckRollup: ['rollup']
    };
    await git(seed, 'update-ref', 'refs/pull/9/head', pull.headRefOid);
    await git(seed, 'switch', 'main');
    await git(seed, 'branch', '-D', branch);
    remote.lookup = async number => {
      assert.equal(number, 9);
      return pull;
    };
    remote.failedCheckDetails = async rollup => {
      assert.deepEqual(rollup, ['rollup']);
      return failedChecks;
    };
    remote.reviewDetails = async (inspected, { signal }) => {
      signal.throwIfAborted();
      assert.equal(inspected, pull);
      return reviews;
    };
  });
  const thread = await f.create();
  const store = missionStore(f.data);
  store.save({
    id, conversationId: thread.id, branch, target: thread.target, brief, status: 'blocked', pr: { number: 9, url }
  });
  store.close();
  await f.send(thread.id, 'Why did CI fail on the pull request?');
  const reply = await until(() => f.detail(thread.id), item => item.status !== 'working');
  assert.equal(reply.status, 'ready', reply.error?.message);
  assert.equal(reply.messages.at(-1).text, 'The workflow differs on the mission branch.');
});

test('the Product Owner reads configured-repo issue references as conversation evidence', async t => {
  const lookups = [];
  const issue = { number: 34, title: 'Update filters', url: 'https://github.com/example/workspace/issues/34' };
  const f = await fixture(t, async (_role, _instructions, input, { beforeModel }) => {
    beforeModel();
    const expected = input.messages.length === 1 ? [issue, { number: 51, unavailable: true }, { number: 72 }] :
      [{ number: 75, unavailable: true }, issue, { number: 51, unavailable: true }];
    assert.deepEqual(input.issues, expected);
    return { action: 'reply', text: `Issue #34 is titled "${input.issues.find(item => item.number === 34).title}".` };
  }, async remote => {
    remote.issue = async (number, { signal }) => {
      signal.throwIfAborted();
      lookups.push(number);
      if (number === 34) return issue;
      if (number === 72) return { number };
      throw new Error('Issue unavailable');
    };
  });
  const thread = await f.create();
  await f.send(thread.id, `What are [#14](https://github.com/other/repo/issues/14),
[#15](https://github.com/other/repo/issues/15 "Details"), [#16](<https://github.com/other/repo/issues/16>),
[Issue [#17]](https://github.com/other/repo/issues/17), [Issue
#18](https://github.com/other/repo/issues/18), other/repo#23, and https://example.com/docs#33 about?
Please explain ${issue.url}! Then #51 and [\`#72\`].`);
  const reply = await until(() => f.detail(thread.id), item => item.status !== 'working');
  assert.equal(reply.status, 'ready', reply.error?.message);
  assert.match(reply.messages.at(-1).text, /Update filters/);
  assert.deepEqual(lookups, [34, 51, 72]);
  await f.send(thread.id, 'And how does it relate to `https://github.com/example/workspace/issues/75`?');
  await until(() => f.detail(thread.id), item => item.status === 'ready' && item.messages.length === 4);
  assert.deepEqual(lookups, [34, 51, 72, 75, 34, 51]);
  assert.deepEqual(f.factory.list(), []);
});

test('a configured-repo PR link supplies review evidence without a mission or checkout', async t => {
  const pulls = [];
  const current = 'https://github.com/example/workspace/pull/9';
  const reviews = { decision: 'APPROVED', current: [{ reviewer: 'reviewer', url: current + '#pullrequestreview-1' }] };
  const f = await fixture(t, async (_role, _instructions, input, { directory }) => {
    assert.equal(directory, undefined);
    assert.deepEqual(input.issues, [{ number: 12, title: 'A separate issue' }]);
    assert.deepEqual(input.missions, []);
    const [pull] = input.pulls;
    assert.equal(pull.url, current);
    assert.equal(pull.title, 'Check the report data');
    assert.equal(pull.state, 'MERGED');
    assert.equal(pull.candidate, 'fixture-head');
    assert.equal(pull.mergeCommit, 'fixture-merge');
    assert.equal(pull.description.length, 3000);
    assert.equal(pull.descriptionTruncated, true);
    if (reviews.headChanged) {
      assert.equal(pull.headChanged, true);
      assert.equal(pull.reviewDecision, undefined);
      assert.equal(pull.reviews, undefined);
      assert.equal(pull.failedChecks, undefined);
    } else {
      assert.deepEqual(pull.reviews, reviews);
      assert.equal(pull.reviewDecision, reviews.unavailable ? 'REVIEW_REQUIRED' : reviews.decision);
    }
    return { action: 'reply', text: `The [linked pull request](${current}) was approved and merged.` };
  }, async remote => {
    remote.issue = async number => ({ number, title: 'A separate issue' });
    remote.lookup = async (number, { includeDescription, signal }) => {
      signal.throwIfAborted();
      assert.equal(includeDescription, true);
      pulls.push(number);
      return { number, url: current, state: 'MERGED', title: 'Check the report data', body: 'x'.repeat(4000),
        headRefOid: 'fixture-head', reviewDecision: 'REVIEW_REQUIRED', mergeCommit: { oid: 'fixture-merge' }, statusCheckRollup: [] };
    };
    remote.reviewDetails = async () => reviews;
  });
  const thread = await f.create();
  await f.send(thread.id, `What happened with [#77](https://github.com/another/project/pull/77),
[#9](${current}) and https://github.com/example/workspace/pull/10? Context from issue #12.`);
  const reply = await until(() => f.detail(thread.id), item => item.status !== 'working');
  assert.equal(reply.status, 'ready', reply.error?.message);
  assert.match(reply.messages.at(-1).text, /approved and merged/);
  for (const refresh of [{ decision: null }, { unavailable: true }, { headChanged: true }]) {
    for (const key of Object.keys(reviews)) delete reviews[key];
    Object.assign(reviews, refresh);
    const followUp = await f.create();
    await f.send(followUp.id, `What happened with ${current}? Context from issue #12.`);
    const followUpReply = await until(() => f.detail(followUp.id), item => item.status !== 'working');
    assert.equal(followUpReply.status, 'ready', followUpReply.error?.message);
  }
  assert.deepEqual(pulls, [9, 9, 9, 9]);
  assert.deepEqual(f.factory.list(), []);
});

test('independent PO conversations retain context, and only an explicit commission starts delivery', async t => {
  let releaseFirst;
  const firstReply = new Promise(resolve => { releaseFirst = resolve; });
  const seen = [];
  const f = await fixture(t, async (role, instructions, input, context) => {
    const { beforeModel, directory, readOnly, signal, record } = context;
    beforeModel();
    if (role === 'Product Owner' && instructions.includes('primary point of contact')) {
      const message = input.messages.at(-1).text;
      seen.push({ message, history: input.messages.map(item => item.text) });
      if (message === 'Do we keep filters?') {
        if (!directory) return { action: 'inspect' };
        assert.equal(readOnly, true);
        await Promise.race([firstReply, delay(4500, null, { signal, ref: false })]);
        const evidence = await readFile(join(directory, 'README.md'), 'utf8');
        return { action: 'reply', text: evidence.trim() + ' See README.md.' };
      }
      if (message === 'Please verify and deliver the behavior we just discussed.') {
        record('Model response', { usage: { prompt_tokens: 100, completion_tokens: 20 }, cost: { amountUsd: 0.001 } });
        return { action: 'commission', text: 'I commissioned a delivery mission.', brief };
      }
      return { action: 'reply', text: 'We can discuss the import behavior here.' };
    }
    if (role === 'Mission Owner' && !input.previousAction) {
      return { engineering: 'Check the documented behavior', assurance: 'Read the independent checkout' };
    }
    if (role === 'Engineering') return { summary: 'The behavior is present', verification: 'Read the README', gaps: [] };
    if (role === 'QA') return { passed: true, findings: 'Documented expected behavior', verification: 'Read the candidate', gaps: [] };
    if (role === 'Mission Owner') return { action: 'ready', summary: 'The existing behavior matches the brief' };
    assert.equal(role, 'Product Owner');
    return { accepted: true, reason: 'Verified as requested' };
  });
  const first = await f.create();
  const other = await f.create();
  await f.send(first.id, 'Do we keep filters?');
  await f.send(other.id, 'Tell me about import behavior');
  const otherReply = await until(() => f.detail(other.id), item => item.status === 'ready');
  assert.equal(otherReply.messages.length, 2);
  assert.equal((await f.detail(first.id)).status, 'working');
  assert.deepEqual(f.factory.list(), []);
  const duplicate = await fetch(`${f.origin}/api/conversations/${first.id}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Another message' })
  });
  assert.equal(duplicate.status, 400);
  releaseFirst();
  const firstAnswer = await until(() => f.detail(first.id), item => item.status === 'ready');
  assert.match(firstAnswer.messages[1].text, /README.md/);
  assert.deepEqual(firstAnswer.missions, []);
  await f.send(first.id, 'Please verify and deliver the behavior we just discussed.');
  const commissioned = await until(() => f.detail(first.id), item => item.missions?.[0]?.status === 'satisfied');
  const missionId = commissioned.messages.at(-1).missionId;
  assert.equal(commissioned.missions[0].id, missionId);
  assert.equal(commissioned.missions[0].objective, brief.objective);
  assert.deepEqual(seen.find(item => item.message.startsWith('Please verify')).history,
    ['Do we keep filters?', 'Filters are preserved on reopen. See README.md.', 'Please verify and deliver the behavior we just discussed.']);
  assert.equal(f.factory.detail(missionId).conversationId, first.id);
  assert.equal(f.factory.detail(missionId).events[0].role, 'Product Owner');
  assert.equal(f.factory.detail(missionId).events[0].evidence.cost.amountUsd, 0.001);
  assert.deepEqual((await f.detail(other.id)).missions, []);
  const reopened = await f.restart();
  assert.equal(reopened.conversation.get(first.id).messages.at(-1).missionId, missionId);
  assert.equal(reopened.conversation.get(other.id).messages.length, 2);
  assert.equal(reopened.list().length, 1);
});

test('a replayed message ID commissions one mission while pending and after restart', async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let commissions = 0;
  const f = await fixture(t, async (role, instructions, input) => {
    if (role === 'Product Owner' && instructions.includes('primary point of contact')) {
      commissions++;
      await release.promise;
      return { action: 'commission', text: 'I’ve commissioned the delivery.', brief };
    }
    if (role === 'Product Owner') return { accepted: true, reason: 'The delivery matches the brief.' };
    if (role === 'Engineering') return { summary: 'Filters are retained', verification: 'Read README', gaps: [] };
    if (role === 'QA') return { passed: true, findings: 'Documented behavior matches', verification: 'Read README', gaps: [] };
    if (input.previousAction) return { action: 'ready', summary: 'Existing behavior meets the brief.' };
    return { engineering: 'Check the behavior.', assurance: 'Verify the README.' };
  });
  const conversationId = '0ea3f873-be76-4cd3-a432-592e7e36e8ba';
  const thread = await f.post('/api/conversations', { id: conversationId });
  assert.equal(thread.id, conversationId);
  assert.deepEqual(await f.post('/api/conversations', { id: conversationId }), thread);
  const endpoint = `/api/conversations/${thread.id}/messages`;
  const request = { text: 'Please deliver the requested behavior.', requestId: 'f538d3b4-cc49-4024-8b0b-a6442c8366e9' };
  assert.deepEqual(await f.post(endpoint, request), { id: thread.id });
  assert.deepEqual(await f.post(endpoint, request), { id: thread.id });
  const conflicting = await fetch(f.origin + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...request, text: 'A different task' })
  });
  assert.equal(conflicting.status, 409);
  release.resolve();
  const complete = await until(() => f.detail(thread.id), item => item.missions[0]?.status === 'satisfied');
  assert.equal(complete.messages[0].id, request.requestId);
  assert.equal(complete.messages.length, 2);
  assert.deepEqual(await f.post(endpoint, request), { id: thread.id });
  const reopened = await f.restart();
  assert.equal(reopened.conversation.create(conversationId).id, conversationId);
  assert.equal(reopened.conversation.list().length, 1);
  assert.equal(reopened.conversation.submit(thread.id, request.text, request.requestId), thread.id);
  assert.equal(reopened.list().length, 1);
  assert.equal(commissions, 1);
  assert.deepEqual(reopened.conversation.get(thread.id).messages, complete.messages);
});

test('renaming a conversation survives a concurrent Product Owner reply and a restart', async t => {
  let finishReply;
  const replyGate = new Promise(resolve => { finishReply = resolve; });
  const f = await fixture(t, async (_role, _instructions, _input, { beforeModel }) => {
    beforeModel();
    await replyGate;
    return { action: 'reply', text: 'Here are the current requirements.' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'Tell me about the product');
  assert.equal((await f.detail(thread.id)).status, 'working');
  const renamed = await f.post(`/api/conversations/${thread.id}/title`, { title: '  Release planning  ' });
  assert.equal(renamed.title, 'Release planning');
  finishReply();
  const complete = await until(() => f.detail(thread.id), item => item.status === 'ready');
  assert.equal(complete.title, 'Release planning');
  assert.equal(complete.messages.length, 2);
  const restarted = await f.restart();
  assert.equal(restarted.conversation.get(thread.id).title, 'Release planning');
});

test('a PO policy rejection preserves diagnostics, blocks replay, and leaves another conversation available', async t => {
  let calls = 0;
  const f = await fixture(t, async (_role, _instructions, input, { beforeModel, record }) => {
    beforeModel();
    calls++;
    if (input.messages.at(-1).text === 'Continue this conversation') {
      const failure = { kind: 'provider-policy', code: 'invalid_prompt', requestId: 'req_conv_test', httpStatus: 400,
        parameter: 'messages', policySignal: 'error-code' };
      record('Model request rejected', { ...failure, request: {
        turn: 1, bodyBytes: 800, responseFormat: 'json_object', maxCompletionTokens: 4000, toolCount: 0,
        arbitrary: 'Do not expose arbitrary event keys as request settings'
      } });
      throw Object.assign(new Error('Provider rejected the request'), { failure: { ...failure, turn: 1, bodyBytes: 800 } });
    }
    return { action: 'reply', text: 'Here is the product direction.' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'Continue this conversation');
  const failed = await until(() => f.detail(thread.id), item => item.status === 'blocked');
  assert.equal(failed.error.failure.requestId, 'req_conv_test');
  assert.equal(failed.error.failure.turn, 1);
  assert.equal(failed.error.failure.bodyBytes, 800);
  assert.equal(failed.error.failure.parameter, 'messages');
  assert.equal(failed.error.failure.policySignal, 'error-code');
  assert.deepEqual(failed.error.failure.requestShape, { responseFormat: 'json_object', maxCompletionTokens: 4000, toolCount: 0 });
  assert.ok(Number.isFinite(Date.parse(failed.error.failure.receivedAt)));
  assert.throws(() => f.factory.conversation.submit(thread.id, 'Try again'), /requires review/);
  assert.equal(calls, 1);
  const independent = await f.create();
  await f.send(independent.id, 'What is our product direction?');
  const answered = await until(() => f.detail(independent.id), item => item.status === 'ready');
  assert.equal(answered.messages.at(-1).text, 'Here is the product direction.');
  const reopened = await f.restart();
  assert.throws(() => reopened.conversation.submit(thread.id, 'Try again'), /requires review/);
  assert.equal(reopened.list().length, 0);
});

test('the Product Owner can resume an older linked mission explicitly requested by the operator', async t => {
  let directive;
  let engineeringCalls = 0;
  const f = await fixture(t, async (role, instructions, input, { directory, beforeModel }) => {
    beforeModel();
    if (role === 'Product Owner' && instructions.includes('primary point of contact')) {
      if (input.messages.at(-1).text === directive) {
        const [mission] = input.missions;
        assert.equal(mission.canResume, true);
        assert.deepEqual(mission.brief, brief);
        return { action: 'resume', text: 'I’ve resumed the filter mission.', missionId: mission.id };
      }
      if (input.messages.at(-1).text === 'How is my latest mission doing?') {
        assert.equal(input.missions[0].id, 'latest-running-mission');
        return { action: 'reply', text: 'Your latest mission is running.' };
      }
      return { action: 'commission', text: 'I’ve commissioned the filter mission.', brief };
    }
    if (role === 'Mission Owner' && input.blocker) return { action: 'blocked', summary: 'The first check could not run.' };
    if (role === 'Mission Owner' && input.previousAction === 'resume') {
      assert.equal(input.recovery.operatorRequest, directive);
      return { action: 'engineering', summary: 'Verify the preserved checkout.' };
    }
    if (role === 'Mission Owner' && !input.previousAction) {
      return { engineering: 'Verify the filter behavior', assurance: 'Verify the candidate independently' };
    }
    if (role === 'Engineering') {
      if (++engineeringCalls === 1) throw new Error('The first check could not run.');
      assert.equal(input.recovery.operatorRequest, directive);
      assert.match(await readFile(join(directory, 'README.md'), 'utf8'), /Filters are preserved/);
      return { summary: 'Filters are already preserved', verification: 'Read README', gaps: [] };
    }
    if (role === 'QA') return { passed: true, findings: 'Preserved filters are documented', verification: 'Read README', gaps: [] };
    if (role === 'Mission Owner') return { action: 'ready', summary: 'The brief is verified' };
    assert.equal(role, 'Product Owner');
    return { accepted: true, reason: 'The brief is verified' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'Please preserve the filters.');
  const blocked = await until(() => f.detail(thread.id), item => item.missions[0]?.status === 'blocked');
  const id = blocked.missions[0].id;
  directive = `Continue mission ${id}: ${brief.objective}. Check the preserved verification note before retrying.`;
  const store = missionStore(f.data);
  const preserved = store.read(id);
  preserved.recovery = { action: 'assurance', guidance: 'Continue the old plan.' };
  store.save(preserved);
  for (let index = 0; index < 12; index++) {
    store.save({
      id: `unrelated-${index}`, conversationId: thread.id, target: thread.target, status: 'blocked',
      brief
    });
  }
  store.save({ id: 'latest-running-mission', conversationId: thread.id, target: thread.target,
    status: 'implementation', brief });
  store.close();
  await f.send(thread.id, 'How is my latest mission doing?');
  const overview = await until(() => f.detail(thread.id), item => item.status === 'ready' && item.messages.length === 4);
  assert.equal(overview.messages.at(-1).text, 'Your latest mission is running.');
  await f.send(thread.id, directive);
  const resumed = await until(() => f.detail(thread.id), item => item.status === 'failed' ||
    item.missions.some(mission => mission.id === id && mission.status === 'satisfied'));
  assert.equal(resumed.status, 'ready', resumed.error?.message);
  assert.equal(resumed.messages.at(-1).missionId, id);
  assert.equal(resumed.missions.length, 14);
  assert.equal(resumed.missions.filter(item => item.id === id).length, 1);
  assert.equal(engineeringCalls, 2);
  const mission = f.factory.detail(id);
  assert.equal(mission.brief.objective, brief.objective);
  assert.equal(mission.pendingOperatorRequest, undefined);
  assert.equal(mission.events.find(event => event.message === 'Resume requested').evidence.operatorRequest, directive);
});

test('successive product questions retain short answers, recommendations and earlier decisions', async t => {
  const question = 'Should users keep filters after switching reports?';
  const followUp = 'Should sorting be shared between reports?';
  const directQuestion = 'Should empty reports retain the same filter controls?';
  const answer = 'Yes.';
  const laterAnswer = 'Use your recommendation.';
  const recommendation = 'Keep sorting local to each report.';
  const directAnswer = 'Keep the filters visible on empty reports.';
  function verifyDecisions(decisions) {
    assert.equal(decisions.length, 3);
    assert.equal(decisions[0].question, question);
    assert.equal(decisions[0].guidance, answer);
    assert.equal(decisions[0].direction, 'Preserve filters when switching reports.');
    assert.equal(decisions[1].question, followUp);
    assert.equal(decisions[1].guidance, laterAnswer);
    assert.equal(decisions[1].direction, recommendation);
    assert.ok(decisions[1].context.some(message => message.role === 'Product Owner' && message.text === recommendation));
    assert.deepEqual(decisions[2], { question: directQuestion, guidance: directAnswer });
  }
  let engineeringCalls = 0;
  let qaCalls = 0;
  const f = await fixture(t, async (role, instructions, input, { beforeModel }) => {
    beforeModel();
    if (role === 'Product Owner' && instructions.includes('primary point of contact')) {
      const message = input.messages.at(-1).text;
      if (message === 'What do you recommend for sorting?') return { action: 'reply', text: recommendation };
      if ([answer, laterAnswer].includes(message)) {
        const mission = input.missions.find(item => item.productQuestion);
        assert.equal(mission.productQuestion, message === answer ? question : followUp);
        assert.deepEqual(mission.brief, brief);
        if (message === laterAnswer) {
          assert.deepEqual(mission.productDecisions, [{ question, direction: 'Preserve filters when switching reports.' }]);
        }
        return { action: 'answer', text: 'I shared your direction with the pod.', missionId: mission.id,
          direction: message === answer ? 'Preserve filters when switching reports.' : recommendation };
      }
      return { action: 'commission', text: 'I’ve commissioned the filter mission.', brief };
    }
    if (role === 'Mission Owner') {
      if (input.productDecisions?.length === 3) {
        verifyDecisions(input.productDecisions);
        return { action: 'ready', summary: 'The confirmed filter behavior is verified' };
      }
      if (input.previousAction) return { action: 'product', summary: 'Confirm whether filters are shared across reports.' };
      return { engineering: 'Check current behavior', assurance: 'Verify filters' };
    }
    if (role === 'Engineering') {
      engineeringCalls++;
      return { summary: 'The current behavior preserves filters', verification: 'Read README', gaps: [] };
    }
    if (role === 'QA') {
      if (++qaCalls === 2) verifyDecisions(input.productDecisions);
      return { passed: true, findings: 'Filters stay selected', verification: 'Read README', gaps: [] };
    }
    if (instructions.includes('Advise the Mission Owner')) {
      return { question: [question, followUp, directQuestion][input.productDecisions.length] };
    }
    verifyDecisions(input.productDecisions);
    return { accepted: true, reason: 'The original brief matches the product decision' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'Please preserve filters when navigating.');
  const needsAnswer = await until(() => f.detail(thread.id), item => item.missions[0]?.status === 'clarification');
  const mission = needsAnswer.missions[0];
  assert.equal(mission.productQuestion, question);
  const original = f.factory.detail(mission.id).original;
  assert.ok(original);
  const summaries = async () => (await fetch(`${f.origin}/api/missions`)).json();
  const firstQuestionId = (await summaries()).find(item => item.id === mission.id).productQuestionId;
  assert.equal(mission.productQuestionId, firstQuestionId);
  const answerAt = (text, questionId) => f.post(`/api/conversations/${thread.id}/messages`, {
    text, productQuestions: [{ missionId: mission.id, questionId }]
  });
  const store = missionStore(f.data);
  for (let n = 0; n < 13; n++) {
    store.save({ id: `completed-${n}`, conversationId: thread.id, target: thread.target, status: 'satisfied', brief });
  }
  store.close();
  await answerAt(answer, firstQuestionId);
  await until(() => f.detail(thread.id), item => item.status === 'ready' &&
    item.missions.find(item => item.id === mission.id)?.productQuestion === followUp);
  const nextQuestionId = (await summaries()).find(item => item.id === mission.id).productQuestionId;
  assert.ok(nextQuestionId);
  assert.notEqual(nextQuestionId, firstQuestionId);
  const stale = await fetch(`${f.origin}/api/missions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: mission.id, text: 'Yes, reply to the old question.', productQuestionId: firstQuestionId })
  });
  assert.equal(stale.status, 409);
  assert.equal(f.factory.detail(mission.id).productQuestion, followUp);
  await f.send(thread.id, 'What do you recommend for sorting?');
  await until(() => f.detail(thread.id), item => item.status === 'ready' && item.messages.at(-1).text === recommendation);
  await answerAt(laterAnswer, firstQuestionId);
  const staleConversation = await until(() => f.detail(thread.id), item => item.status === 'ready' &&
    item.messages.at(-1).text.includes('confirm your answer'));
  assert.equal(staleConversation.missions.find(item => item.id === mission.id).productQuestionId, nextQuestionId);
  assert.equal(f.factory.detail(mission.id).events.filter(event => event.message === 'Recorded product guidance').length, 1);
  await answerAt(laterAnswer, nextQuestionId);
  const needsDirectAnswer = await until(() => f.detail(thread.id), item => item.status === 'ready' &&
    item.missions.find(item => item.id === mission.id)?.productQuestion === directQuestion);
  assert.equal(needsDirectAnswer.messages.at(-1).missionId, mission.id);
  const currentQuestionId = (await summaries()).find(item => item.id === mission.id).productQuestionId;
  const activeAnswer = await fetch(`${f.origin}/api/missions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: mission.id, text: directAnswer, productQuestionId: currentQuestionId })
  });
  assert.equal(activeAnswer.status, 202);
  assert.deepEqual(await activeAnswer.json(), { id: mission.id });
  const complete = await until(() => f.detail(thread.id), item => item.status === 'failed' ||
    item.missions.find(item => item.id === mission.id)?.status === 'satisfied');
  assert.equal(complete.status, 'ready', complete.error?.message);
  assert.equal(complete.missions.length, 14);
  assert.equal(complete.messages.at(-1).missionId, mission.id);
  assert.equal(complete.missions.find(item => item.id === mission.id).productQuestion, undefined);
  const completedMission = f.factory.detail(mission.id);
  assert.equal(completedMission.original, original);
  assert.equal(completedMission.messages.at(-1).text, directAnswer);
  assert.deepEqual(completedMission.events.findLast(event => event.message === 'Recorded product guidance').evidence,
    { question: directQuestion, guidance: directAnswer });
  assert.equal(engineeringCalls, 1);
  assert.equal(qaCalls, 2);
});

test('a Product Owner resume decision cannot replay a mission blocked by provider policy', async t => {
  const id = 'provider-rejected';
  const f = await fixture(t, async (_role, _instructions, input, { beforeModel }) => {
    beforeModel();
    assert.equal(input.missions[0].canResume, false);
    return { action: 'resume', text: 'Resume the mission', missionId: id };
  });
  const thread = await f.create();
  const store = missionStore(f.data);
  store.save({
    id, conversationId: thread.id, target: thread.target, brief, status: 'blocked',
    blocker: { reason: 'Provider policy rejection', failure: { kind: 'provider-policy' } }
  });
  store.close();
  await f.send(thread.id, 'Resume the linked mission');
  const reply = await until(() => f.detail(thread.id), item => item.status !== 'working');
  assert.equal(reply.status, 'failed');
  const mission = f.factory.detail(id);
  assert.equal(mission.status, 'blocked');
  assert.ok(!mission.events.some(event => event.message === 'Resume requested'));
});

test('older mission records migrate with all evidence and serve incremental history', async t => {
  const f = await fixture(t, async () => assert.fail('No model call expected'));
  await f.restart();
  const events = [
    { at: '2026-01-01T00:00:00Z', role: 'QA', message: 'Model response', evidence: { usage: { prompt_tokens: 12, completion_tokens: 3 } } },
    { at: '2026-01-01T00:00:01Z', role: 'QA', message: 'Independent assessment recorded', evidence: { passed: true } },
    { at: '2026-01-01T00:01:00Z', role: 'Runtime', message: 'GitHub confirmed merge', evidence: { commit: 'fixture' } }
  ];
  const row = { id: 'older', status: 'delivered', messages: [{ role: 'Human', text: 'Previous request' }], events };
  const db = new DatabaseSync(join(f.data, 'missions.sqlite'));
  db.prepare('INSERT INTO mission VALUES (?, ?)').run(row.id, JSON.stringify(row));
  db.close();
  const reopened = await f.restart();
  assert.deepEqual(reopened.detail(row.id).events, events);
  assert.deepEqual(reopened.history(row.id, 1).events, events.slice(1));
  assert.equal(reopened.listSummaries()[0].eventCount, 3);
  assert.deepEqual(reopened.listSummaries()[0].agentTotals.QA.tokens, { count: 1, amount: 15 });
  const server = web(reopened).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const summaries = await (await fetch(`${origin}/api/missions`)).json();
    assert.deepEqual(summaries[0].agentTotals.QA, {
      requests: 1, executions: 1, input: { count: 1, amount: 12 }, cached: { count: 1, amount: 0 },
      output: { count: 1, amount: 3 }, tokens: { count: 1, amount: 15 }, usd: null
    });
    const details = `${origin}/api/missions/${row.id}/details`;
    const recent = await (await fetch(`${details}?limit=2`)).json();
    assert.deepEqual(recent, { id: row.id, events: events.slice(1), originalRequest: 'Previous request', after: 1, total: 3 });
    const older = await (await fetch(`${details}?before=1&limit=2`)).json();
    assert.deepEqual(older, { ...recent, events: events.slice(0, 1), after: 0 });
    const newer = await (await fetch(`${details}?after=1&limit=1`)).json();
    assert.deepEqual(newer, { ...recent, events: events.slice(1, 2) });
    for (const invalid of ['?limit=0', '?limit=501', '?before=1', '?after=1&before=2&limit=1']) {
      assert.equal((await fetch(details + invalid)).status, 400);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
  assert.equal(reopened.listSummaries()[0].requestPreview, 'Previous request');
  assert.equal(reopened.listSummaries()[0].currentActivity, 'GitHub confirmed merge');
});

test('new model rates reconcile historical details, mission totals, and agent totals', async t => {
  const data = await mkdtemp(join(tmpdir(), 'steve-pricing-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };
  const mission = { id: 'pricing', status: 'delivered', events: [] };
  const request = evidence => ({ role: 'QA', message: 'Model response', evidence });
  const initial = missionStore(data);
  try {
    initial.append(mission, [
      request({ model: 'unchanged', usage, cost: { amountUsd: 1 } }),
      request({ model: 'newly-priced', usage })
    ]);
    assert.deepEqual(initial.listSummaries(false)[0].modelTotals.usd, { count: 1, amount: 1 });
    assert.equal(initial.history(mission.id, 0).events[1].evidence.cost, undefined);
  } finally { initial.close(); }

  const priced = missionStore(data, modelPrices('{"newly-priced":{"input":2,"output":4}}'));
  try {
    const summary = priced.listSummaries(false)[0];
    const [first, second] = priced.history(mission.id, 0).events;
    assert.equal(first.evidence.cost.amountUsd, 1);
    assert.equal(second.evidence.cost.amountUsd, 6);
    assert.equal(second.evidence.cost.reconstructed, true);
    assert.deepEqual(summary.modelTotals.usd, { count: 2, amount: 7 });
    assert.deepEqual(summary.agentTotals.QA.usd, summary.modelTotals.usd);
  } finally { priced.close(); }
});

test('retrying a rolled-back history append counts each execution and model response once', async t => {
  const data = await mkdtemp(join(tmpdir(), 'steve-usage-rollback-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const store = missionStore(data);
  const db = new DatabaseSync(join(data, 'missions.sqlite'));
  const mission = { id: 'retry', status: 'engineering', events: [] };
  const response = executionId => ({ role: 'Engineering', message: 'Model response', executionId,
    evidence: { usage: { prompt_tokens: 9, completion_tokens: 1 } } });
  try {
    store.append(mission, [response('first')]);
    const next = [response('first'), response('second')];
    db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON mission_event BEGIN SELECT raise(ABORT, 'fixture write failure'); END");
    assert.throws(() => store.append(mission, next), /fixture write failure/);
    assert.equal(mission.modelTotals.requests, 1);
    assert.deepEqual(mission.agentTotals.Engineering.executionIds, ['first']);
    assert.equal(store.history(mission.id, 0).events.length, 1);
    db.exec('DROP TRIGGER fail_write');
    store.append(mission, next);
    const [summary] = store.listSummaries(false);
    assert.equal(summary.modelTotals.requests, 3);
    assert.deepEqual(summary.agentTotals.Engineering.executionIds, ['first', 'second']);
    assert.deepEqual(summary.agentTotals.Engineering.tokens, { count: 3, amount: 30 });
  } finally {
    db.close();
    store.close();
  }
});

test('factory startup resumes a recoverable mission and keeps a recorded policy rejection blocked', async t => {
  let modelCalls = 0;
  const f = await fixture(t, async (role, _instructions, input, { beforeModel }) => {
    beforeModel();
    modelCalls++;
    assert.equal(role, 'Product Owner');
    assert.equal(input.messages[0].text, 'Tell me about this repository');
    return input.commit ? { answer: 'The repository documents its dashboard filters.' } : { inspect: true };
  });
  const interrupted = {
    id: 'runtime-stop', status: 'briefing', target: { repository: 'example/workspace', base: 'main' },
    messages: [{ role: 'Human', text: 'Tell me about this repository' }], events: []
  };
  const rejected = {
    ...interrupted, id: 'recorded-rejection',
    events: [{ at: '2026-01-01T00:00:00Z', role: 'Product Owner', message: 'Model request rejected',
      evidence: { kind: 'provider-policy', code: 'invalid_prompt', requestId: 'req_preserved' } }]
  };
  const db = new DatabaseSync(join(f.data, 'missions.sqlite'));
  const insert = db.prepare('INSERT INTO mission VALUES (?, ?)');
  insert.run(interrupted.id, JSON.stringify(interrupted));
  insert.run(rejected.id, JSON.stringify(rejected));
  db.close();
  const reopened = await f.restart();
  const answered = await until(() => reopened.detail(interrupted.id), item => item.status === 'answered');
  assert.equal(answered.recoveredOnStartup, true);
  assert.ok(answered.events.some(event => event.message === 'Resuming preserved mission after restart'));
  const blocked = reopened.detail(rejected.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.blocker.failure.requestId, 'req_preserved');
  assert.throws(() => reopened.resume(rejected.id), /requires review/);
  assert.equal(modelCalls, 2);
});

test('a safely interrupted PO reply resumes once without duplicating the user message', async t => {
  let calls = 0;
  const f = await fixture(t, async (_role, _instructions, input, { beforeModel, signal }) => {
    beforeModel();
    calls++;
    assert.equal(input.messages.length, 1);
    if (calls === 1) await delay(10_000, null, { signal, ref: false });
    return { action: 'reply', text: 'Recovered the Product Owner reply.' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'What would improve this workflow?');
  assert.equal((await f.detail(thread.id)).status, 'working');
  const factory = await f.restart();
  const recovered = await until(() => factory.conversation.get(thread.id), item => item.status === 'ready');
  assert.equal(recovered.messages.length, 2);
  assert.equal(recovered.messages[0].text, 'What would improve this workflow?');
  assert.equal(recovered.messages[1].text, 'Recovered the Product Owner reply.');
  assert.equal(calls, 2);
  assert.deepEqual(factory.conversation.get(thread.id, 1).messages, recovered.messages.slice(1));
  assert.deepEqual(factory.list(), []);
});

test('retrying a recoverable reply keeps a single copy of the user message', async t => {
  let first = true;
  const f = await fixture(t, async (_role, _instructions, _input, { beforeModel }) => {
    beforeModel();
    if (first) {
      first = false;
      throw new Error('Temporary failure');
    }
    return { action: 'reply', text: 'Recovered reply.' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'What is the planned behavior?');
  await until(() => f.detail(thread.id), item => item.status === 'failed');
  await f.post(`/api/conversations/${thread.id}/retry`, {});
  const answered = await until(() => f.detail(thread.id), item => item.status === 'ready');
  assert.deepEqual(answered.messages.map(message => message.role), ['Human', 'Product Owner']);
  const delta = await (await fetch(`${f.origin}/api/conversations/${thread.id}?after=1`)).json();
  assert.equal(delta.after, 1);
  assert.equal(delta.messages.length, 1);
  assert.equal(delta.messages[0].text, 'Recovered reply.');
});

test('stopping a Product Owner reply survives restart and allows an explicit retry', async t => {
  let calls = 0;
  const f = await fixture(t, async (_role, _instructions, _input, { signal }) => {
    if (++calls === 1) await delay(10_000, undefined, { signal, ref: false });
    return { action: 'reply', text: 'The restarted reply is ready.' };
  });
  const thread = await f.create();
  await f.send(thread.id, 'Check the current plan.');
  await until(() => f.detail(thread.id), item => item.status === 'working' && calls === 1);
  assert.deepEqual(await f.post(`/api/conversations/${thread.id}/cancel`, {}), { id: thread.id });
  const cancelled = await until(() => f.detail(thread.id), item => item.status === 'interrupted');
  assert.equal(cancelled.messages.length, 1);
  assert.match(cancelled.error.message, /was stopped/);
  const restarted = await f.restart();
  assert.equal(restarted.conversation.get(thread.id).status, 'interrupted');
  restarted.conversation.retry(thread.id);
  const complete = await until(() => restarted.conversation.get(thread.id), item => item.status === 'ready');
  assert.equal(complete.messages.length, 2);
  assert.equal(complete.messages[1].text, 'The restarted reply is ready.');
  assert.equal(calls, 2);
});

test('a provider rejection observed as a reply is stopped still requires review', async t => {
  const entered = Promise.withResolvers();
  const f = await fixture(t, async (_role, _instructions, _input, { record, signal }) => {
    await new Promise(resolve => {
      signal.addEventListener('abort', resolve, { once: true });
      entered.resolve();
    });
    const failure = { kind: 'provider-policy', requestId: 'req_stopped_policy' };
    record('Model request rejected', failure);
    throw Object.assign(new Error('The provider requires review'), { failure });
  });
  const thread = await f.create();
  await f.send(thread.id, 'Review current product plans.');
  await entered.promise;
  await f.post(`/api/conversations/${thread.id}/cancel`, {});
  const stopped = await until(() => f.detail(thread.id), item => item.status !== 'working');
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.error.failure.requestId, 'req_stopped_policy');
  const reopened = await f.restart();
  assert.throws(() => reopened.conversation.retry(thread.id), /requires review/);
});

test('startup does not replay a reply with a persisted stop request', async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return { action: 'reply', text: 'Recovered when explicitly requested.' };
  });
  const thread = await f.create();
  const message = { id: 'source', role: 'Human', text: 'Check the report.' };
  const store = missionStore(f.data);
  store.saveConversation({ ...thread, status: 'working', cancelRequested: true, messages: [message] });
  store.close();
  const reopened = await f.restart();
  await new Promise(resolve => setImmediate(resolve));
  const stopped = reopened.conversation.get(thread.id);
  assert.equal(stopped.status, 'interrupted');
  assert.equal(stopped.cancelRequested, undefined);
  assert.deepEqual(stopped.messages, [message]);
  assert.equal(calls, 0);
  reopened.conversation.retry(thread.id);
  const answered = await until(() => reopened.conversation.get(thread.id), item => item.status === 'ready');
  assert.deepEqual(answered.messages[0], message);
  assert.equal(calls, 1);
});

test('a provider rejection received during shutdown remains blocked after restart', async t => {
  let calls = 0;
  let entered;
  const active = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, async (_role, _instructions, _input, { signal, record }) => {
    calls++;
    await new Promise(resolve => {
      signal.addEventListener('abort', resolve, { once: true });
      entered();
    });
    const failure = { kind: 'provider-policy', requestId: 'req_shutdown_policy' };
    record('Model request rejected', failure);
    throw Object.assign(new Error('Provider policy rejected the request'), { failure });
  });
  const thread = await f.create();
  await f.send(thread.id, 'Tell me about this repository');
  await active;
  const reopened = await f.restart();
  const persisted = reopened.conversation.get(thread.id);
  assert.equal(persisted.status, 'blocked');
  assert.equal(persisted.error.failure.requestId, 'req_shutdown_policy');
  assert.throws(() => reopened.conversation.retry(thread.id), /requires review/);
  assert.equal(calls, 1);
});
