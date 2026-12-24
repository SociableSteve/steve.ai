import { setTimeout as delay } from 'node:timers/promises';
import { run } from './process.js';

const assuranceCheck = 'factory/independent-assurance';
const successful = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const unsuccessful = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);
const reviewScanAttempts = 3;
const failure = (kind, message, evidence = {}) => Object.assign(new Error(message), { failure: { kind, ...evidence } });
const transientRead = error => /HTTP 50[0234]\b|connection reset|TLS handshake timeout|i\/o timeout|temporary failure|unexpected EOF|Client\.Timeout exceeded|network is unreachable/i
  .test(error.message);
const throttledRead = error =>
  /HTTP 429\b|API rate limit exceeded|exceeded a secondary rate limit/i.test(error.message);
const describeChecks = rollup => (rollup ?? []).map(check => ({
  name: check.name ?? check.context, state: check.conclusion || check.state || check.status,
  url: check.detailsUrl ?? check.targetUrl
}));
const failedChecks = (rollup, required = []) => rollup.filter(check => unsuccessful.has(check.state) ||
  (required.includes(check.name) && ['SKIPPED', 'NEUTRAL'].includes(check.state) &&
    rollup.every(other => other.name !== check.name || ['SKIPPED', 'NEUTRAL'].includes(other.state))));
export const matchesReviewRevisions = (known, feedback) => !feedback.changed && !feedback.feedbackUnavailable &&
  !feedback.metadataIncomplete && feedback.revisions?.length > 0 && feedback.revisions.every(revision => known.includes(revision));
const reviewQuery = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    headRefOid reviewDecision
    reviews(last:12){totalCount nodes{
      author{login} state commit{oid} url body
      comments(last:5){totalCount nodes{path line url body}}
    }}
  }}
}`;

export function github({ repository, base, checks, deploymentEnvironment, assuranceWorkflow,
  pollMs = 10_000, waitMs = 20 * 60_000, execute = run }) {
  const gh = (args, signal) => execute('gh', args, { signal });
  const pr = (action, args, signal) => gh(['pr', action, ...args, '--repo', repository], signal);
  const api = (path, signal) => gh(['api', `repos/${repository}/${path}`], signal);
  async function read(operation, signal) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try { return JSON.parse(await operation()); }
      catch (error) {
        if (attempt >= 2 || !transientRead(error)) throw error;
        await delay(Math.min(pollMs, 1000 * 2 ** attempt), undefined, { signal });
      }
    }
  }
  const view = (number, { signal, includeDescription = false } = {}) => read(() => pr('view', [
    String(number), '--json', 'number,url,headRefOid,headRefName,baseRefName,state,isCrossRepository,mergeCommit,reviewDecision,statusCheckRollup' +
      (includeDescription ? ',title,body' : '')
  ], signal), signal);
  const matchesCandidate = (pull, branch, candidate) => pull.headRefOid === candidate && pull.headRefName === branch &&
    pull.baseRefName === base && !pull.isCrossRepository && pull.state === 'OPEN';
  function actionsJobId(checkUrl) {
    const url = URL.canParse(checkUrl) && new URL(checkUrl);
    const parts = url?.pathname?.split('/');
    if (url?.origin !== 'https://github.com' ||
        parts?.slice(1, 3).join('/').toLowerCase() !== repository.toLowerCase() ||
        parts.slice(3, 5).join('/') !== 'actions/runs' ||
        parts.length !== 8 || parts[6] !== 'job' || !/^\d+$/.test(parts[7])) return;
    return parts[7];
  }
  async function addAnnotations(check, signal) {
    const jobId = actionsJobId(check.url);
    if (!jobId) return check;
    try {
      const response = await api(`check-runs/${jobId}/annotations?per_page=10`, signal);
      const annotations = JSON.parse(response).filter(item => item.annotation_level === 'failure' &&
        typeof item.message === 'string').slice(0, 3).map(item => ({
        path: typeof item.path === 'string' ? item.path.slice(0, 200) : undefined,
        line: item.start_line,
        message: item.message.slice(0, 500)
      }));
      return annotations.length ? { ...check, annotations } : check;
    } catch {
      signal?.throwIfAborted();
      return check;
    }
  }
  async function actionsBillingBlocked(check, signal) {
    if (!check.annotations?.some(annotation =>
      annotation.path === '.github' &&
      /job was not started because recent account payments have failed or your spending limit needs to be increased/i.test(annotation.message))) {
      return false;
    }
    const jobId = actionsJobId(check.url);
    if (!jobId) return false;
    try {
      const job = await read(() => api(`actions/jobs/${jobId}`, signal), signal);
      return String(job.id) === jobId && job.status === 'completed' && job.conclusion === 'failure' &&
        Array.isArray(job.steps) && job.steps.length === 0;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }
  async function enrichFailedCheck(check, required, deadline, signal) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { detail: check, billing: false };
    const budget = AbortSignal.timeout(remaining);
    const lookupSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    let detail = check;
    try {
      detail = await addAnnotations(check, lookupSignal);
      return { detail, billing: required && await actionsBillingBlocked(detail, lookupSignal) };
    } catch (error) {
      signal?.throwIfAborted();
      if (!budget.aborted) throw error;
      return { detail, billing: false };
    }
  }
  const failedCheckDetails = (rollup, { signal } = {}) => Promise.all(
    failedChecks(describeChecks(rollup), checks).slice(0, 4).map(check => addAnnotations(check, signal))
  );
  async function writerOpinions(pull, args, branch, candidate, signal) {
    const query = `query($owner:String!,$name:String!,$number:Int!,$opinionAfter:String!){
      repository(owner:$owner,name:$name){pullRequest(number:$number){
        headRefOid headRefName baseRefName isCrossRepository state reviewDecision
        latestOpinionatedReviews(first:100,writersOnly:true,after:$opinionAfter) {
          pageInfo { hasNextPage endCursor } nodes { id lastEditedAt state author { login } url }
        }
      }}
    }`;
    let page = pull.latestOpinionatedReviews;
    const opinions = [...page.nodes];
    const cursors = new Set();
    while (page.pageInfo?.hasNextPage) {
      const cursor = page.pageInfo.endCursor;
      if (!cursor || cursors.has(cursor)) return;
      cursors.add(cursor);
      const response = await read(() => gh(['api', 'graphql', '-f', `query=${query}`, ...args,
        '-f', `opinionAfter=${cursor}`], signal), signal);
      const current = response.data?.repository?.pullRequest;
      if (response.errors?.length || !current?.latestOpinionatedReviews || !matchesCandidate(current, branch, candidate) ||
          current.reviewDecision !== pull.reviewDecision) return;
      page = current.latestOpinionatedReviews;
      opinions.push(...page.nodes);
    }
    return opinions;
  }

  async function reviewFeedback(number, branch, candidate, signal, metadataOnly = false, confirmPagination = true) {
    const [owner, name] = repository.split('/');
    const query = `query($owner:String!,$name:String!,$number:Int!,$after:String) {
      repository(owner:$owner,name:$name) {
        pullRequest(number:$number) {
          headRefOid headRefName baseRefName isCrossRepository state reviewDecision
          latestOpinionatedReviews(first:20,writersOnly:true) { pageInfo { hasNextPage endCursor } nodes { id lastEditedAt state author { login } url } }
          reviewThreads(first:25,after:$after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id isResolved isOutdated path line
              comments(first:5) { pageInfo { hasNextPage endCursor } nodes { id lastEditedAt author { login } url } }
            }
          }
        }
      }
    }`;
    const threadComments = `query($id:ID!,$after:String!) {
      node(id:$id) { ... on PullRequestReviewThread {
        isResolved isOutdated
        comments(first:25,after:$after) { pageInfo { hasNextPage endCursor } nodes { id lastEditedAt author { login } url } }
      } }
    }`;
    const details = recheck => `query($owner:String!,$name:String!,$number:Int!,$ids:[ID!]!${recheck ? ',$verify:[ID!]!' : ''}) {
      repository(owner:$owner,name:$name) { pullRequest(number:$number) {
        headRefOid headRefName baseRefName isCrossRepository state reviewDecision
        latestOpinionatedReviews(first:20,writersOnly:true) { pageInfo { hasNextPage endCursor } nodes { id lastEditedAt state author { login } } }
      } }
      nodes(ids:$ids) {
        id
        ... on PullRequestReview { body lastEditedAt }
        ... on PullRequestReviewComment { body lastEditedAt }
        ... on PullRequestReviewThread { isResolved isOutdated }
      }
      ${recheck ? `verified: nodes(ids:$verify) {
        id
        ... on PullRequestReview { lastEditedAt }
        ... on PullRequestReviewComment { lastEditedAt }
      }` : ''}
    }`;
    const pullArgs = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
    const unstable = { changed: true, snapshotChanged: true };
    const matching = pull => matchesCandidate(pull, branch, candidate) && pull.reviewDecision === 'CHANGES_REQUESTED';
    const summary = ({ id, author, url, lastEditedAt }) => ({ id, reviewer: author?.login, url, lastEditedAt });
    const revision = ({ id, lastEditedAt }) => `${id}:${lastEditedAt ?? ''}`;
    const reviewerSet = reviews => JSON.stringify(reviews.map(revision).sort());
    let expectedReviewers;
    let reviews = [];
    let comments = [];
    let after;
    let metadataIncomplete = false;
    let paginatedComments = false;
    const threadCursors = new Set();
    let paginatedOpinions = false;
    async function loadThread(thread, reviewers) {
      const collected = [];
      let connection = thread.comments;
      const cursors = new Set();
      for (;;) {
        for (const comment of connection.nodes) {
          if (reviewers.has(comment.author?.login)) collected.push({
            ...summary(comment), threadId: thread.id, path: thread.path, line: thread.line
          });
        }
        if (!connection.pageInfo?.hasNextPage) return collected;
        const cursor = connection.pageInfo.endCursor;
        if (!cursor || cursors.has(cursor)) {
          metadataIncomplete = true;
          return collected;
        }
        cursors.add(cursor);
        paginatedComments = true;
        const response = await read(() => gh(['api', 'graphql', '-f', `query=${threadComments}`,
          '-f', `id=${thread.id}`, '-f', `after=${connection.pageInfo.endCursor}`], signal), signal);
        const current = response.data?.node;
        if (current?.isResolved || current?.isOutdated) return [];
        if (!current?.comments || response.errors?.length) {
          metadataIncomplete = true;
          return collected;
        }
        connection = current.comments;
      }
    }
    try {
      for (;;) {
        const response = await read(() => gh(['api', 'graphql', '-f', `query=${query}`,
          ...pullArgs,
          ...(after ? ['-f', `after=${after}`] : [])], signal), signal);
        const pull = response.data?.repository?.pullRequest;
        if (!pull) return { feedbackUnavailable: true };
        if (!matching(pull)) return { changed: true };
        const opinions = await writerOpinions(pull, pullArgs, branch, candidate, signal);
        if (!opinions) return unstable;
        const blocking = opinions.filter(review => review.state === 'CHANGES_REQUESTED');
        const snapshot = reviewerSet(blocking);
        if (expectedReviewers !== undefined && snapshot !== expectedReviewers) return unstable;
        expectedReviewers = snapshot;
        reviews = blocking.map(summary);
        const reviewers = new Set(blocking.map(review => review.author?.login).filter(Boolean));
        comments = comments.filter(comment => reviewers.has(comment.reviewer));
        paginatedOpinions ||= Boolean(pull.latestOpinionatedReviews.pageInfo?.hasNextPage);
        for (const thread of pull.reviewThreads.nodes) {
          if (thread.isResolved || thread.isOutdated) continue;
          comments.push(...await loadThread(thread, reviewers));
        }
        if (!pull.reviewThreads.pageInfo.hasNextPage) break;
        after = pull.reviewThreads.pageInfo.endCursor;
        if (!after || threadCursors.has(after)) {
          metadataIncomplete = true;
          break;
        }
        threadCursors.add(after);
      }
      if (metadataOnly) {
        const revisions = [...reviews, ...comments].map(revision).sort();
        if (confirmPagination && !metadataIncomplete && (paginatedOpinions || threadCursors.size > 0 || paginatedComments)) {
          const confirmation = await reviewFeedback(number, branch, candidate, signal, true, false);
          if (confirmation.changed || confirmation.feedbackUnavailable) return confirmation;
          if (confirmation.metadataIncomplete || JSON.stringify(confirmation.revisions) !== JSON.stringify(revisions)) return unstable;
        }
        return { revisions, metadataIncomplete };
      }
      const feedbackOmitted = reviews.length > 5 || comments.length > 8;
      let truncated = metadataIncomplete || feedbackOmitted;
      const selectedReviews = reviews.slice(0, 5);
      const selectedComments = comments.slice(0, 8);
      const selected = [...selectedReviews, ...selectedComments];
      const threadIds = [...new Set(selectedComments.map(item => item.threadId))];
      const bodies = new Map();
      const inactiveThreads = new Set();
      for (let index = 0; index < selected.length; index += 2) {
        const batch = selected.slice(index, index + 2);
        const last = index + 2 >= selected.length;
        const monitorThreads = last ? threadIds : batch.map(item => item.threadId).filter(Boolean);
        const earlier = last ? selected.slice(0, index) : [];
        const ids = [...new Set([...batch.map(item => item.id), ...monitorThreads])]
          .flatMap(id => ['-f', `ids[]=${id}`]);
        const verify = earlier.flatMap(item => ['-f', `verify[]=${item.id}`]);
        const { data } = await read(() => gh(['api', 'graphql', '-f', `query=${details(verify.length > 0)}`,
          ...pullArgs, ...ids, ...verify], signal), signal);
        const pull = data?.repository?.pullRequest;
        if (!pull) return { feedbackUnavailable: true };
        if (!matching(pull)) return { changed: true };
        const opinions = await writerOpinions(pull, pullArgs, branch, candidate, signal);
        if (!opinions) return unstable;
        const blocking = opinions.filter(review => review.state === 'CHANGES_REQUESTED');
        if (reviewerSet(blocking) !== expectedReviewers) return unstable;
        const reviewerIds = new Set(blocking.map(review => review.id));
        const reviewers = new Set(blocking.map(review => review.author?.login).filter(Boolean));
        const items = new Map((data.nodes ?? []).filter(Boolean).map(item => [item.id, item]));
        for (const id of monitorThreads) {
          const thread = items.get(id);
          if (!thread) return unstable;
          if (thread.isResolved || thread.isOutdated) inactiveThreads.add(id);
          else if (inactiveThreads.has(id)) return unstable;
        }
        for (const item of batch) {
          const node = items.get(item.id);
          const active = item.threadId ? !inactiveThreads.has(item.threadId) && reviewers.has(item.reviewer) :
            reviewerIds.has(item.id);
          if (!active) continue;
          if (!node) return unstable;
          if ((node.lastEditedAt ?? null) !== (item.lastEditedAt ?? null)) return unstable;
          bodies.set(item.id, node.body);
        }
        const verified = new Map((data.verified ?? []).filter(Boolean).map(item => [item.id, item]));
        for (const item of earlier) {
          if (inactiveThreads.has(item.threadId)) continue;
          const node = verified.get(item.id);
          if (!node || (node.lastEditedAt ?? null) !== (item.lastEditedAt ?? null)) return unstable;
        }
      }
      const snapshot = await reviewFeedback(number, branch, candidate, signal, true);
      if (snapshot.changed || snapshot.feedbackUnavailable) return snapshot;
      if (JSON.stringify(snapshot.revisions) !== JSON.stringify([...reviews, ...comments].map(revision).sort()) ||
          snapshot.metadataIncomplete !== metadataIncomplete || inactiveThreads.size) return unstable;
      function withBody({ id, threadId, lastEditedAt, ...item }) {
        const body = bodies.get(id);
        truncated ||= body?.length > 1000;
        return { ...item, body: body?.slice(0, 1000).toWellFormed() };
      }
      return {
        reviews: selectedReviews.filter(item => bodies.has(item.id)).map(withBody),
        comments: selectedComments.filter(item => !inactiveThreads.has(item.threadId) && bodies.has(item.id)).map(withBody),
        feedbackTruncated: truncated, feedbackOmitted,
        revisions: [...reviews, ...comments.filter(item => !inactiveThreads.has(item.threadId))].map(revision).sort(),
        metadataIncomplete
      };
    } catch {
      signal?.throwIfAborted();
      return { feedbackUnavailable: true };
    }
  }

  async function withReviewBudget(number, deadline, signal, operation) {
    const timeout = () => failure('github-review-recheck-timeout', 'Timed out confirming GitHub review feedback', { number });
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeout();
    const budget = AbortSignal.timeout(remaining);
    const reviewSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    try {
      const result = await operation(reviewSignal);
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw timeout();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (budget.aborted) throw timeout();
      throw error;
    }
  }

  async function assuranceRun(candidate, key, signal) {
    const query = new URLSearchParams({ check_name: assuranceCheck, filter: 'all', per_page: '100' });
    const result = await read(() => api(`commits/${candidate}/check-runs?${query}`, signal), signal);
    return (result.check_runs ?? []).find(run => run.external_id === key && run.app?.slug === 'github-actions' &&
      run.name === assuranceCheck && run.conclusion === 'success');
  }

  async function readCheckStatus(operation, { signal, deferPending, deadline }) {
    try { return await operation(); }
    catch (error) {
      signal?.throwIfAborted();
      if (!deferPending || (!transientRead(error) && !throttledRead(error))) throw error;
      throw failure('github-ci-unavailable', 'GitHub check status unavailable', {
        reason: error.message, until: new Date(deadline).toISOString()
      });
    }
  }

  async function publishAssurance({ number, branch, candidate, baseCommit, key, summary }, { signal, deferPending } = {}) {
    const options = { signal, deferPending, deadline: Date.now() + waitMs };
    const current = await readCheckStatus(() => view(number, { signal }), options);
    if (current.headRefOid !== candidate || current.headRefName !== branch ||
        current.baseRefName !== base || current.isCrossRepository || current.state !== 'OPEN') {
      throw failure('github-pr-changed', 'The PR no longer matches the independently verified candidate and base');
    }
    if (await readCheckStatus(() => assuranceRun(candidate, key, signal), options)) return false;
    await gh(['workflow', 'run', assuranceWorkflow, '--repo', repository, '--ref', base,
      '-f', `head=${candidate}`, '-f', `base=${baseCommit}`, '-f', `key=${key}`, '-f', `pull=${number}`, '-f', `summary=${summary}`], signal);
    return true;
  }

  async function* deploymentPages(path, params, signal) {
    const pageSize = 100;
    for (let page = 1; ; page++) {
      const query = new URLSearchParams(params);
      query.set('per_page', String(pageSize));
      query.set('page', String(page));
      const entries = await read(() => api(`${path}?${query}`, signal), signal);
      yield* entries;
      if (entries.length < pageSize) return;
    }
  }

  const terminalDeployment = status => ['success', 'failure', 'error'].includes(status?.state);
  const deploymentOutcome = status => {
    if (!terminalDeployment(status) && status?.state !== 'inactive') return;
    const state = status.state === 'inactive' ? 'unconfirmed' : status.state === 'success' ? 'success' : 'failed';
    return { state, githubState: status.state, url: status.log_url || status.environment_url };
  };
  async function findDeploymentStatus(path, before, signal) {
    const cutoff = Date.parse(before);
    for await (const status of deploymentPages(path, undefined, signal)) {
      if (terminalDeployment(status) && (!before || Date.parse(status.created_at) <= cutoff)) return status;
    }
  }
  async function lookupDeployment(mergeCommit, { signal = AbortSignal.timeout(2000), before } = {}) {
    const query = new URLSearchParams({ sha: mergeCommit, environment: deploymentEnvironment });
    if (before) {
      const cutoff = Date.parse(before);
      for await (const deployment of deploymentPages('deployments', query, signal)) {
        if (!(Date.parse(deployment.created_at) <= cutoff)) continue;
        const status = await findDeploymentStatus(`deployments/${deployment.id}/statuses`, before, signal);
        if (status) return deploymentOutcome(status);
      }
      return;
    }
    const [deployment] = await read(() => api(`deployments?${query}`, signal), signal);
    if (!deployment) return;
    const path = `deployments/${deployment.id}/statuses`;
    const statuses = await read(() => api(path, signal), signal);
    const [latest] = statuses;
    if (latest?.state !== 'inactive') return deploymentOutcome(latest);
    return deploymentOutcome(statuses.find(terminalDeployment) ?? await findDeploymentStatus(path, undefined, signal) ?? latest);
  }

  const belongsToMission = (pull, branch) =>
    pull.headRefName === branch && pull.baseRefName === base && pull.isCrossRepository === false;
  async function missionPulls(branch, signal) {
    const pulls = await read(() => pr('list', [
      '--head', branch, '--base', base, '--state', 'all',
      '--json', 'number,headRefOid,headRefName,baseRefName,isCrossRepository,state'
    ], signal), signal);
    return pulls.filter(pull => belongsToMission(pull, branch));
  }
  const selectMissionPull = existing => existing.find(pull => pull.state === 'OPEN') ?? existing[0];

  return {
    remote: `https://github.com/${repository}.git`,
    ...(assuranceWorkflow && {
      publishAssurance,
      checkAssuranceStatus: (candidate, key, { signal } = {}) =>
        readCheckStatus(() => assuranceRun(candidate, key, signal), { signal, deferPending: true, deadline: Date.now() + waitMs })
    }),
    ...(deploymentEnvironment && { lookupDeployment, deploymentEnvironment, deploymentWaitMs: waitMs }),
    lookup: (number, options = {}) => readCheckStatus(() => view(number, options), {
      ...options, deadline: Date.now() + waitMs
    }),
    async findMissionPull(branch, { signal } = {}) {
      const known = selectMissionPull(await missionPulls(branch, signal));
      if (!known) return;
      const current = await view(known.number, { signal });
      if (current.number !== known.number || !belongsToMission(current, branch)) {
        throw failure('github-pr-changed', 'The existing pull request no longer matches the mission branch');
      }
      return current;
    },
    async publicationComments(number, branch, candidate, { signal } = {}) {
      const [owner, name] = repository.split('/');
      const commentFields = 'pageInfo{hasPreviousPage startCursor} nodes{id lastEditedAt url author{login} pullRequestReview{id state}}';
      const query = `query($owner:String!,$name:String!,$number:Int!,$after:String){
        repository(owner:$owner,name:$name){pullRequest(number:$number){
          headRefOid headRefName baseRefName isCrossRepository state reviewDecision
          latestOpinionatedReviews(first:100,writersOnly:true){nodes{id lastEditedAt state author{login}} pageInfo{hasNextPage endCursor}}
          reviewThreads(first:40,after:$after){pageInfo{hasNextPage endCursor} nodes{
            id isResolved isOutdated path comments(last:20){${commentFields}}
          }}
        }}
      }`;
      const pullArgs = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
      const threadQuery = `query($id:ID!,$before:String!){node(id:$id){... on PullRequestReviewThread {
        id isResolved isOutdated path comments(last:20,before:$before){${commentFields}}
      }}}`;
      return withReviewBudget(number, Date.now() + Math.min(waitMs, 10_000), signal, async reviewSignal => {
        async function scan() {
          const comments = [];
          let reviewers;
          let reviewRevisions;
          let approvals;
          let blockingReviewIds;
          let cursor;
          const threadCursors = new Set();
          let paginated = false;
          const revision = item => `${item.id}:${item.lastEditedAt ?? ''}`;
          for (;;) {
            const response = await read(() => gh(['api', 'graphql', '-f', `query=${query}`, ...pullArgs, ...(cursor ? ['-f', `after=${cursor}`] : [])], reviewSignal), reviewSignal);
            const pull = response.data?.repository?.pullRequest;
            if (!pull || response.errors?.length || !matchesCandidate(pull, branch, candidate)) return;
            paginated ||= Boolean(pull.latestOpinionatedReviews.pageInfo?.hasNextPage);
            const reviews = await writerOpinions(pull, pullArgs, branch, candidate, reviewSignal);
            if (!reviews) return;
            const blocking = pull.reviewDecision === 'CHANGES_REQUESTED'
              ? reviews.filter(review => review.state === 'CHANGES_REQUESTED') : [];
            const currentRevisions = blocking.map(revision).sort();
            if (reviewRevisions && JSON.stringify(reviewRevisions) !== JSON.stringify(currentRevisions)) return;
            reviewRevisions = currentRevisions;
            reviewers = blocking.map(review => review.author?.login).filter(Boolean);
            approvals = reviews.filter(review => review.state === 'APPROVED').map(review => review.author?.login).filter(Boolean);
            blockingReviewIds = blocking.map(review => review.id);
            for (const thread of pull.reviewThreads.nodes) {
              if (thread.isResolved) continue;
              let entries = thread.comments;
              const cursors = new Set();
              for (;;) {
                for (const comment of entries.nodes) {
                  comments.push({ id: comment.id, url: comment.url, path: thread.path, reviewer: comment.author?.login,
                    threadId: thread.id, revision: revision(comment), reviewId: comment.pullRequestReview?.id,
                    state: comment.pullRequestReview?.state,
                    outdated: thread.isOutdated, resolved: thread.isResolved });
                }
                if (!entries.pageInfo.hasPreviousPage) break;
                const before = entries.pageInfo.startCursor;
                if (!before || cursors.has(before)) return;
                cursors.add(before);
                paginated = true;
                const older = await read(() => gh(['api', 'graphql', '-f', `query=${threadQuery}`,
                  '-f', `id=${thread.id}`, '-f', `before=${before}`], reviewSignal), reviewSignal);
                const current = older.data?.node;
                if (!current?.comments || older.errors?.length || current.isResolved ||
                    current.id !== thread.id || current.isOutdated !== thread.isOutdated || current.path !== thread.path) return;
                entries = current.comments;
              }
            }
            if (!pull.reviewThreads.pageInfo.hasNextPage) return [
              { comments, reviewers, reviewRevisions, approvals, blockingReviewIds }, paginated
            ];
            cursor = pull.reviewThreads.pageInfo.endCursor;
            if (!cursor || threadCursors.has(cursor)) return;
            threadCursors.add(cursor);
            paginated = true;
          }
        }
        const first = await scan();
        if (!first) return;
        const [snapshot, paginated] = first;
        if (paginated) {
          const confirmation = await scan();
          if (!confirmation || JSON.stringify(snapshot) !== JSON.stringify(confirmation[0])) return;
        }
        return snapshot;
      });
    },
    async issue(number, { signal } = {}) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number');
      const issue = await read(() => gh(['issue', 'view', String(number), '--repo', repository,
        '--json', 'number,title,body,state,url'], signal), signal);
      return { number: issue.number, title: issue.title, state: issue.state, url: issue.url,
        body: issue.body?.slice(0, 8000).toWellFormed(), truncated: issue.body?.length > 8000 };
    },
    failedCheckDetails,
    async refreshReviewFeedback(number, branch, candidate, { signal, timeoutMs = waitMs, metadataOnly = false } = {}) {
      return withReviewBudget(number, Date.now() + timeoutMs, signal, async reviewSignal => {
        for (let attempt = 0; attempt < reviewScanAttempts; attempt++) {
          const feedback = await reviewFeedback(number, branch, candidate, reviewSignal, metadataOnly);
          if (!feedback.snapshotChanged) return feedback;
          if (attempt + 1 < reviewScanAttempts) await delay(Math.min(250 * 2 ** attempt, pollMs), undefined, { signal: reviewSignal });
        }
        return { feedbackUnavailable: true };
      });
    },
    async reviewDetails({ number, headRefOid }, { signal } = {}) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number');
      const [owner, repo] = repository.split('/');
      try {
        const response = await read(() => gh(['api', 'graphql', '-f', `query=${reviewQuery}`,
          '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`], signal), signal);
        const current = response.data?.repository?.pullRequest;
        if (!current?.reviews || response.errors?.length) return { unavailable: true };
        if (current.headRefOid !== headRefOid) return { headChanged: true };
        const submitted = current.reviews.nodes.filter(item => item?.commit?.oid && item.state !== 'PENDING').reverse();
        const comparable = submitted.filter(item => item.commit.oid === headRefOid);
        const historical = submitted.filter(item => item.commit.oid !== headRefOid);
        let truncated = comparable.length > 4 || historical.length > 2 ||
          current.reviews.totalCount > current.reviews.nodes.length;
        function details(items, limit) {
          return items.slice(0, limit).map(item => {
            const commentsTruncated = item.comments.totalCount > item.comments.nodes.length ||
              item.comments.nodes.some(comment => comment.body.length > 500 || comment.path.length > 200);
            const summaryTruncated = item.body?.length > 750;
            truncated ||= summaryTruncated || commentsTruncated;
            return {
              reviewer: item.author?.login, state: item.state, commit: item.commit.oid, url: item.url,
              summary: item.body?.slice(0, 750).toWellFormed(), summaryTruncated,
              comments: item.comments.nodes.map(comment => ({
                path: comment.path.slice(0, 200).toWellFormed(), line: comment.line, url: comment.url,
                text: comment.body.slice(0, 500).toWellFormed()
              })),
              commentsTruncated
            };
          });
        }
        return {
          decision: current.reviewDecision, current: details(comparable, 4), earlier: details(historical, 2), truncated
        };
      } catch {
        signal?.throwIfAborted();
        return { unavailable: true };
      }
    },
    hasFailedChecks(current, { assuranceKey } = {}) {
      return failedChecks(describeChecks(current.statusCheckRollup), checks).some(check => !assuranceKey || check.name !== assuranceCheck);
    },
    async publish({ branch, candidate, brief, id }, { signal } = {}) {
      const exact = pull => belongsToMission(pull, branch) && pull.state === 'OPEN' && pull.headRefOid === candidate;
      const known = selectMissionPull(await missionPulls(branch, signal));
      if (known) return view(known.number, { signal });

      let number;
      try {
        const created = await pr('create', [
          '--head', branch, '--base', base, '--title', brief.objective.slice(0, 200),
          '--body', `Factory mission ${id}\n\nVerified candidate: \`${candidate}\`\n\n${brief.requirements.map(item => `- ${item}`).join('\n')}`
        ], signal);
        number = Number(new URL(created).pathname.split('/').at(-1));
        if (!Number.isSafeInteger(number) || number < 1) throw new Error('GitHub did not return a pull request number');
      } catch (publicationError) {
        // A failed response can arrive after GitHub has opened the PR.
        signal?.throwIfAborted();
        try {
          for (let attempt = 0; attempt < 3; attempt++) {
            const found = (await missionPulls(branch, signal)).find(exact);
            if (found) {
              const confirmed = await view(found.number, { signal });
              signal?.throwIfAborted();
              if (confirmed.number === found.number && exact(confirmed)) return { ...confirmed, recoveredPublication: true };
              break;
            }
            if (attempt < 2) await delay(Math.min(pollMs, 1000), undefined, { signal });
          }
        } catch {
          signal?.throwIfAborted();
        }
        throw publicationError;
      }
      return view(number, { signal });
    },
    async waitForChecks(number, branch, candidate, {
      signal, onReviewWait, onCheckProgress, deferReview, deferPending, targetAdvanced, assuranceKey, addressedReviewRevisions,
      onAddressedReviewRevisions
    } = {}) {
      if (assuranceWorkflow && !assuranceKey) throw new Error('Missing the required assurance key');
      const requiredChecks = assuranceKey && !checks.includes(assuranceCheck) ? [...checks, assuranceCheck] : checks;
      const deadline = Date.now() + waitMs;
      const options = { signal, deferPending, deadline };
      let rollup = [];
      let missing = requiredChecks;
      function reportCheckProgress() {
        missing = requiredChecks.filter(name => !rollup.some(check => check.name === name && check.state === 'SUCCESS'));
        const pending = [...new Set([...missing, ...rollup.filter(check => !successful.has(check.state)).map(check => check.name)])].sort();
        onCheckProgress?.({ pendingCount: pending.length, pending });
        return pending;
      }
      let reviewRequired;
      let reviewAddressed;
      let recheckingReview = false;
      let reviewDrifts = 0;
      let reviewWasAddressed = false;
      let reportedReviewWait = false;
      do {
        if (targetAdvanced?.()) throw failure('stale-base-during-ci', 'The target advanced during CI. Integrate and verify again.');
        const reviewRecheck = reviewDrifts > 0 || reviewWasAddressed;
        let current;
        try {
          current = reviewRecheck
            ? await withReviewBudget(number, deadline, signal, reviewSignal =>
              readCheckStatus(() => view(number, { signal: reviewSignal }), { ...options, signal: reviewSignal }))
            : await readCheckStatus(() => view(number, { signal }), options);
        } catch (error) {
          if (!recheckingReview && reviewWasAddressed && error.failure?.kind === 'github-review-recheck-timeout' &&
              (missing.length || rollup.some(check => !successful.has(check.state)))) break;
          throw error;
        }
        recheckingReview = false;
        if (!matchesCandidate(current, branch, candidate)) {
          throw new Error('PR no longer targets the approved candidate and base');
        }
        reviewRequired = current.reviewDecision === 'REVIEW_REQUIRED';
        let rawRollup = describeChecks(current.statusCheckRollup);
        rollup = rawRollup.filter(check => !assuranceKey || check.name !== assuranceCheck);
        missing = requiredChecks.filter(name => !rollup.some(check => check.name === name && check.state === 'SUCCESS'));
        let failed = failedChecks(rollup, requiredChecks);
        let feedback;
        const failedAssuranceChecks = () => assuranceKey ? failedChecks(rawRollup, requiredChecks)
          .filter(check => check.name === assuranceCheck) : [];
        function billingFailure(billing, checks = []) {
          reportCheckProgress();
          return failure('github-actions-billing', 'GitHub could not start a required check because Actions billing is blocked. Check Billing & plans on GitHub.', {
            checks: [...new Set([...billing, ...checks])].slice(0, 4), url: current.url,
            ...(reviewAddressed && { addressedReviewRevisions }),
            ...(feedback && !feedback.changed && { review: { url: current.url, ...feedback } })
          });
        }
        const initialAssuranceFailures = failedAssuranceChecks();
        const assuranceDuringReview = current.reviewDecision === 'CHANGES_REQUESTED' && initialAssuranceFailures.length > 0
          ? Promise.all([
            withReviewBudget(number, deadline, signal, lookupSignal => readCheckStatus(
              () => assuranceRun(candidate, assuranceKey, lookupSignal), { ...options, signal: lookupSignal })),
            Promise.all(initialAssuranceFailures.map(check => enrichFailedCheck(check, true, deadline, signal)))
          ]).then(([assurance, checks]) => ({ assurance, billing: checks.filter(check => check.billing).map(check => check.detail) }),
            error => ({ error }))
          : undefined;
        const previouslyAddressed = reviewAddressed;
        reviewAddressed = false;
        if (current.reviewDecision === 'CHANGES_REQUESTED') {
          try {
            feedback = await withReviewBudget(number, deadline, signal, async reviewSignal => {
              async function refreshChecks() {
                const latest = await readCheckStatus(() => view(number, { signal: reviewSignal }), {
                  ...options, signal: reviewSignal
                });
                if (!matchesCandidate(latest, branch, candidate)) return false;
                rawRollup = describeChecks(latest.statusCheckRollup);
                rollup = rawRollup.filter(check => !assuranceKey || check.name !== assuranceCheck);
                missing = requiredChecks.filter(name => !rollup.some(check => check.name === name && check.state === 'SUCCESS'));
                failed = failedChecks(rollup, requiredChecks);
                return latest.reviewDecision === 'CHANGES_REQUESTED';
              }
              const metadata = addressedReviewRevisions && !failed.length
                ? await reviewFeedback(number, branch, candidate, reviewSignal, true) : undefined;
              const addressed = metadata && matchesReviewRevisions(addressedReviewRevisions, metadata);
              let feedback = addressed || metadata?.changed ? metadata :
                await reviewFeedback(number, branch, candidate, reviewSignal);
              let reviewStillActive = await refreshChecks();
              if (reviewStillActive && addressed && failed.length) {
                feedback = await reviewFeedback(number, branch, candidate, reviewSignal);
                reviewStillActive = await refreshChecks();
              }
              if (!reviewStillActive) return { changed: true };
              for (let attempt = 1; feedback.snapshotChanged && failed.length && attempt < reviewScanAttempts; attempt++) {
                await delay(Math.min(250 * 2 ** (attempt - 1), pollMs), undefined, { signal: reviewSignal });
                feedback = await reviewFeedback(number, branch, candidate, reviewSignal);
                if (!await refreshChecks()) return { changed: true };
              }
              if (feedback.changed && failed.length) return { feedbackUnavailable: true };
              return feedback;
            });
          } catch (error) {
            signal?.throwIfAborted();
            const assuranceEvidence = await assuranceDuringReview;
            signal?.throwIfAborted();
            if (assuranceEvidence?.billing?.length && !assuranceEvidence.assurance) throw billingFailure(assuranceEvidence.billing);
            if (error.failure?.kind === 'github-review-recheck-timeout' && previouslyAddressed &&
                !failed.length && (missing.length || rollup.some(check => !successful.has(check.state)))) break;
            if (!failed.length) throw error;
            feedback = { feedbackUnavailable: true };
          }
          if (targetAdvanced?.()) throw failure('stale-base-during-ci', 'The target advanced during CI. Integrate and verify again.');
          if (feedback.changed) {
            recheckingReview = true;
            if (reviewDrifts++ > 0) await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, { signal });
            continue;
          }
          if (addressedReviewRevisions) {
            reviewAddressed = matchesReviewRevisions(addressedReviewRevisions, feedback);
            if (reviewAddressed && feedback.revisions.length < addressedReviewRevisions.length) {
              addressedReviewRevisions = feedback.revisions;
              onAddressedReviewRevisions?.(addressedReviewRevisions);
            }
          }
          reviewWasAddressed ||= reviewAddressed;
          reviewRequired ||= reviewAddressed;
        }
        let assuranceRead = false;
        let assurance;
        let knownAssuranceBilling = [];
        const readAssurance = () => reviewRecheck || reviewAddressed
          ? withReviewBudget(number, deadline, signal, reviewSignal =>
            readCheckStatus(() => assuranceRun(candidate, assuranceKey, reviewSignal), { ...options, signal: reviewSignal }))
          : readCheckStatus(() => assuranceRun(candidate, assuranceKey, signal), options);
        const assuranceFailures = failedAssuranceChecks();
        if (assuranceFailures.length) {
          try {
            const early = await assuranceDuringReview;
            if (early?.error) throw early.error;
            assurance = early ? early.assurance : await readAssurance();
            assuranceRead = true;
            if (!assurance && early?.billing.length) {
              knownAssuranceBilling = early.billing.filter(check => assuranceFailures.some(failed => failed.url === check.url));
            }
          } catch (error) {
            signal?.throwIfAborted();
            if (!failed.length) {
              if (!reviewAddressed || error.failure?.kind !== 'github-review-recheck-timeout') throw error;
              reportCheckProgress();
              break;
            }
          }
        }
        if (failed.length || (assuranceRead && !assurance)) {
          reportCheckProgress();
          const displayed = failed.slice(0, 4);
          const requiredFailures = failed.filter(check => requiredChecks.includes(check.name));
          if (assuranceRead && !assurance) requiredFailures.push(...assuranceFailures.filter(check =>
            !knownAssuranceBilling.some(detail => detail.url === check.url)));
          const required = new Set(requiredFailures);
          const annotated = new Map(await Promise.all([...new Set([...displayed, ...requiredFailures])]
            .map(async check => [check, await enrichFailedCheck(check, required.has(check), deadline, signal)])));
          const checks = displayed.map(check => annotated.get(check).detail);
          const billing = [...knownAssuranceBilling,
            ...requiredFailures.filter(check => annotated.get(check).billing).map(check => annotated.get(check).detail)];
          if (billing.length) throw billingFailure(billing, checks);
          if (failed.length) {
            const names = [...new Set(failed.map(check => ['SKIPPED', 'NEUTRAL'].includes(check.state)
              ? `${check.name} (${check.state.toLowerCase()})` : check.name))];
            throw failure('github-ci-failed', `CI failed: ${names.join(', ')}`, {
              checks, ...(reviewAddressed && { addressedReviewRevisions }),
              ...(feedback && !feedback.changed && { review: { url: current.url, ...feedback } })
            });
          }
        }
        if (feedback && !reviewAddressed) {
          reportCheckProgress();
          if (addressedReviewRevisions && (feedback.metadataIncomplete || feedback.feedbackUnavailable) &&
              !feedback.revisions?.some(revision => !addressedReviewRevisions.includes(revision))) {
            throw failure('github-review-feedback-unavailable', 'Could not confirm whether blocking review feedback changed', {
              url: current.url
            });
          }
          throw failure('github-review-changes', 'PR review requests changes', { url: current.url, ...feedback });
        }
        // Verify the keyed assurance run before declaring CI success, after
        // collecting any known blocking review evidence.
        if (assuranceKey) {
          try {
            const run = assuranceRead ? assurance : await readAssurance();
            if (run) rollup.push({ name: assuranceCheck, state: 'SUCCESS', url: run.details_url });
          } catch (error) {
            if (!reviewAddressed || error.failure?.kind !== 'github-review-recheck-timeout') throw error;
            reportCheckProgress();
            break;
          }
        }
        const pending = reportCheckProgress();
        if (!missing.length && rollup.every(check => successful.has(check.state))) {
          if (reviewRecheck && Date.now() >= deadline) {
            throw failure('github-review-recheck-timeout', 'Timed out rechecking a changed GitHub review decision', { number });
          }
          if (!reviewRequired) return rollup;
          if (deferReview) throw failure('github-review-required', 'GitHub still requires a PR review', {
            number, reviewAddressed, ...(reviewAddressed && { addressedReviewRevisions })
          });
          if (!reportedReviewWait) onReviewWait?.();
          reportedReviewWait = true;
        } else if (deferPending) {
          throw failure('github-ci-pending', 'GitHub checks are still pending', {
            pending, until: new Date(deadline).toISOString(), ...(reviewAddressed && { addressedReviewRevisions })
          });
        }
        await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, { signal });
      } while (Date.now() < deadline);
      if (recheckingReview) throw failure('github-review-recheck-timeout', 'Timed out rechecking a changed GitHub review decision', { number });
      if (reviewRequired && !missing.length && rollup.every(check => successful.has(check.state))) {
        throw failure('github-review-required', 'GitHub still requires a PR review', {
          number, reviewAddressed, ...(reviewAddressed && { addressedReviewRevisions })
        });
      }
      const pending = [...new Set([...missing, ...rollup.filter(check => !successful.has(check.state)).map(check => check.name)])];
      throw failure('github-ci-timeout', `Timed out waiting for CI checks: ${pending.join(', ')}`, { checks: rollup, pending });
    },
    async merge(number, candidate, expectedBase, { reconciledActiveTarget = false, assuranceKey, signal } = {}) {
      // Check the target immediately before merge and use GitHub's head-SHA precondition.
      // This narrows the remote race; GitHub's PR merge operation then applies branch rules.
      if (expectedBase) {
        const current = await read(() => api(`git/ref/heads/${encodeURIComponent(base)}`, signal), signal);
        if (current.object?.sha !== expectedBase) {
          throw failure('stale-base-before-merge', 'Target branch advanced before merge. Integrate and verify again.');
        }
      }
      if (reconciledActiveTarget) {
        // GitHub's SHA precondition only covers the PR head. Existing strict rules must
        // enforce base freshness atomically for candidates reconciled during active delivery.
        const rules = await read(() => api(`rules/branches/${encodeURIComponent(base)}`, signal), signal);
        if (!rules.some(rule => rule.type === 'required_status_checks' &&
            rule.parameters?.strict_required_status_checks_policy === true)) {
          throw failure('github-target-protection-required',
            'The verified PR is open. The target branch must enforce up-to-date required checks before automatic merge.',
            { number, base });
        }
      }
      if (assuranceWorkflow && (!assuranceKey || !await assuranceRun(candidate, assuranceKey, signal))) {
        throw failure('github-assurance-required', 'GitHub has not confirmed the requested independent assurance');
      }
      const merged = JSON.parse(await gh([
        'api', '--method', 'PUT', `repos/${repository}/pulls/${number}/merge`,
        '-f', `sha=${candidate}`, '-f', 'merge_method=squash'
      ], signal));
      if (!merged.merged || !merged.sha) throw new Error(merged.message ?? 'GitHub did not confirm merge');
      return merged.sha;
    },
    async deployment(mergeCommit, { signal } = {}) {
      if (!deploymentEnvironment) return { state: 'not-configured' };
      const deadline = Date.now() + waitMs;
      do {
        const result = await lookupDeployment(mergeCommit, { signal });
        if (result) return result;
        await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, { signal });
      } while (Date.now() < deadline);
      return { state: 'unconfirmed' };
    }
  };
}
