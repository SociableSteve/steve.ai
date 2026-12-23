import { setTimeout as delay } from 'node:timers/promises';
import { run } from './process.js';

export function github({ repository, base, checks, deploymentEnvironment,
  pollMs = 10_000, waitMs = 20 * 60_000 }) {
  const gh = (args) => run('gh', args);
  const pr = (action, args) => gh(['pr', action, ...args, '--repo', repository]);
  const api = (path) => gh(['api', `repos/${repository}/${path}`]);
  const view = async (number) => JSON.parse(await pr('view', [
    String(number), '--json', 'number,url,headRefOid,headRefName,baseRefName,state,isCrossRepository,mergeCommit,reviewDecision,statusCheckRollup'
  ]));

  return {
    remote: `https://github.com/${repository}.git`,
    lookup: view,
    async publish({ branch, candidate, brief, id }) {
      const existing = JSON.parse(await pr('list', [
        '--head', branch, '--base', base, '--state', 'all', '--json', 'number'
      ]));
      const number = existing[0]?.number ?? Number(new URL(await pr('create', [
        '--head', branch, '--base', base, '--title', brief.objective.slice(0, 200),
        '--body', `Factory mission ${id}\n\nVerified candidate: \`${candidate}\`\n\n${brief.requirements.map(item => `- ${item}`).join('\n')}`
      ])).pathname.split('/').at(-1));
      return view(number);
    },
    async waitForChecks(number, branch, candidate) {
      const deadline = Date.now() + waitMs;
      do {
        const current = await view(number);
        if (current.headRefOid !== candidate || current.headRefName !== branch ||
            current.baseRefName !== base || current.isCrossRepository || current.state !== 'OPEN') {
          throw new Error('PR no longer targets the approved candidate and base');
        }
        if (current.reviewDecision === 'CHANGES_REQUESTED') throw new Error('PR review requests changes');
        const rollup = (current.statusCheckRollup ?? []).map(check => ({
          name: check.name ?? check.context, state: check.conclusion || check.state || check.status,
          url: check.detailsUrl ?? check.targetUrl
        }));
        const allowed = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
        if (rollup.some(check => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].includes(check.state))) {
          throw new Error(`CI failed: ${JSON.stringify(rollup)}`);
        }
        if (checks.every(name => rollup.some(check => check.name === name && check.state === 'SUCCESS')) &&
            rollup.every(check => allowed.includes(check.state))) return rollup;
        await delay(pollMs);
      } while (Date.now() < deadline);
      throw new Error(`Timed out waiting for CI checks: ${checks.join(', ')}`);
    },
    async merge(number, candidate, expectedBase, { reconciledActiveTarget = false } = {}) {
      // Check the target immediately before merge and use GitHub's head-SHA precondition.
      // This narrows the remote race; GitHub's PR merge operation then applies branch rules.
      if (expectedBase) {
        const current = JSON.parse(await api(`git/ref/heads/${encodeURIComponent(base)}`));
        if (current.object?.sha !== expectedBase) {
          throw new Error('Target branch advanced before merge; integrate and verify again.');
        }
      }
      if (reconciledActiveTarget) {
        // GitHub's SHA precondition only covers the PR head. Existing strict rules must
        // enforce base freshness atomically for candidates reconciled during active delivery.
        const rules = JSON.parse(await api(`rules/branches/${encodeURIComponent(base)}`));
        if (!rules.some(rule => rule.type === 'required_status_checks' &&
            rule.parameters?.strict_required_status_checks_policy === true)) {
          throw new Error('Cannot confirm atomic target freshness for the reconciled PR under existing GitHub rules');
        }
      }
      const merged = JSON.parse(await gh([
        'api', '--method', 'PUT', `repos/${repository}/pulls/${number}/merge`,
        '-f', `sha=${candidate}`, '-f', 'merge_method=squash'
      ]));
      if (!merged.merged || !merged.sha) throw new Error(merged.message ?? 'GitHub did not confirm merge');
      return merged.sha;
    },
    async deployment(mergeCommit) {
      if (!deploymentEnvironment) return { state: 'not-configured' };
      const query = new URLSearchParams({ sha: mergeCommit, environment: deploymentEnvironment });
      const deadline = Date.now() + waitMs;
      do {
        const deployments = JSON.parse(await api(`deployments?${query}`));
        if (deployments.length) {
          const [status] = JSON.parse(await api(`deployments/${deployments[0].id}/statuses`));
          if (['success', 'failure', 'error', 'inactive'].includes(status?.state)) {
            return { state: status.state, url: status.log_url || status.environment_url };
          }
        }
        await delay(pollMs);
      } while (Date.now() < deadline);
      return { state: 'unconfirmed' };
    }
  };
}
