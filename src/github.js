import { setTimeout as delay } from 'node:timers/promises';
import { run } from './process.js';

const assuranceCheck = 'factory/independent-assurance';
const successful = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const unsuccessful = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);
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
  const failedCheckDetails = (rollup, { signal } = {}) => Promise.all(
    failedChecks(describeChecks(rollup), checks).slice(0, 4).map(check => addAnnotations(check, signal))
  );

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
    async issue(number, { signal } = {}) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number');
      const issue = await read(() => gh(['issue', 'view', String(number), '--repo', repository,
        '--json', 'number,title,body,state,url'], signal), signal);
      return { number: issue.number, title: issue.title, state: issue.state, url: issue.url,
        body: issue.body?.slice(0, 8000).toWellFormed(), truncated: issue.body?.length > 8000 };
    },
    failedCheckDetails,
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
      const linked = pull => pull.headRefName === branch && pull.baseRefName === base && pull.isCrossRepository === false;
      const exact = pull => linked(pull) && pull.state === 'OPEN' && pull.headRefOid === candidate;
      const find = async () => (await read(() => pr('list', [
        '--head', branch, '--base', base, '--state', 'all',
        '--json', 'number,headRefOid,headRefName,baseRefName,isCrossRepository,state'
      ], signal), signal)).filter(linked);
      const existing = await find();
      const known = existing.find(pull => pull.state === 'OPEN') ?? existing[0];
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
            const found = (await find()).find(exact);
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
      signal, onReviewWait, onCheckProgress, deferReview, deferPending, targetAdvanced, assuranceKey
    } = {}) {
      if (assuranceWorkflow && !assuranceKey) throw new Error('Missing the required assurance key');
      const requiredChecks = assuranceKey && !checks.includes(assuranceCheck) ? [...checks, assuranceCheck] : checks;
      const deadline = Date.now() + waitMs;
      const options = { signal, deferPending, deadline };
      let rollup;
      let missing;
      let pending;
      let reviewRequired;
      let reportedReviewWait = false;
      do {
        if (targetAdvanced?.()) throw failure('stale-base-during-ci', 'The target advanced during CI. Integrate and verify again.');
        const current = await readCheckStatus(() => view(number, { signal }), options);
        if (current.headRefOid !== candidate || current.headRefName !== branch ||
            current.baseRefName !== base || current.isCrossRepository || current.state !== 'OPEN') {
          throw new Error('PR no longer targets the approved candidate and base');
        }
        if (current.reviewDecision === 'CHANGES_REQUESTED') {
          throw failure('github-review-changes', 'PR review requests changes', { url: current.url });
        }
        reviewRequired = current.reviewDecision === 'REVIEW_REQUIRED';
        rollup = describeChecks(current.statusCheckRollup);
        const assuranceFailures = assuranceKey ? failedChecks(rollup, requiredChecks)
          .filter(check => check.name === assuranceCheck) : [];
        // The rollup has no external_id. Read the actual check run before
        // accepting the assurance status for this particular approval.
        if (assuranceKey) {
          rollup = rollup.filter(check => check.name !== assuranceCheck);
          const run = await readCheckStatus(() => assuranceRun(candidate, assuranceKey, signal), options);
          if (run) {
            rollup.push({ name: assuranceCheck, state: 'SUCCESS', url: run.details_url });
            assuranceFailures.length = 0;
          }
        }
        missing = requiredChecks.filter(name => !rollup.some(check => check.name === name && check.state === 'SUCCESS'));
        pending = [...new Set([...missing, ...rollup.filter(check => !successful.has(check.state)).map(check => check.name)])];
        const failed = failedChecks(rollup, requiredChecks);
        if (failed.length || assuranceFailures.length) {
          const displayed = failed.slice(0, 4);
          const requiredFailures = [...failed.filter(check => requiredChecks.includes(check.name)), ...assuranceFailures];
          const annotated = new Map(await Promise.all([...new Set([...displayed, ...requiredFailures])]
            .map(async check => [check, await addAnnotations(check, signal)])));
          const checks = displayed.map(check => annotated.get(check));
          const billing = (await Promise.all(requiredFailures.map(async check => {
            const detail = annotated.get(check);
            if (await actionsBillingBlocked(detail, signal)) return detail;
          }))).filter(Boolean);
          if (billing.length) {
            throw failure('github-actions-billing', 'GitHub could not start a required check because Actions billing is blocked. Check Billing & plans on GitHub.',
              { checks: [...new Set([...billing, ...checks])].slice(0, 4), url: current.url });
          }
          if (failed.length) {
            const names = [...new Set(failed.map(check => ['SKIPPED', 'NEUTRAL'].includes(check.state)
              ? `${check.name} (${check.state.toLowerCase()})` : check.name))];
            throw failure('github-ci-failed', `CI failed: ${names.join(', ')}`, { checks });
          }
        }
        onCheckProgress?.({ pendingCount: pending.length, pending: pending.sort() });
        if (!missing.length && rollup.every(check => successful.has(check.state))) {
          if (!reviewRequired) return rollup;
          if (deferReview) throw failure('github-review-required', 'GitHub still requires a PR review', { number });
          if (!reportedReviewWait) onReviewWait?.();
          reportedReviewWait = true;
        } else if (deferPending) {
          throw failure('github-ci-pending', 'GitHub checks are still pending', { pending, until: new Date(deadline).toISOString() });
        }
        await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, { signal });
      } while (Date.now() < deadline);
      if (reviewRequired && !missing.length && rollup.every(check => successful.has(check.state))) {
        throw failure('github-review-required', 'GitHub still requires a PR review', { number });
      }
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
