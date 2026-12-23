import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run } from './process.js';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const strings = (value) => Array.isArray(value) && value.every(nonempty);
const stopRecovery = failure => failure?.kind === 'provider-policy' || failure?.rejectionUnclassified === true;
const cleanGitEnv = {
  ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0'
};
const git = (directory, ...args) => run('git', [
  '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=!gh auth git-credential', ...args
], { cwd: directory, env: cleanGitEnv });

export class MissionRequestError extends Error {}
class MissionStorageBusyError extends Error {}

export function isDatabaseBusy(error) {
  // SQLite extended result codes retain the primary code in the low byte.
  return error instanceof MissionStorageBusyError ||
    (error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff));
}

export function createFactory({ data, repository, base, agent, remote,
  maxModelCalls, maxRunMs = 30 * 60_000 }) {
  if ((maxModelCalls !== undefined && (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1)) ||
      !Number.isSafeInteger(maxRunMs) || maxRunMs < 1 || maxRunMs > 2_147_483_647) {
    throw new Error('Invalid mission resource limits');
  }
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(data, 'missions.sqlite'), { timeout: 250 });
  let all, get, upsert;
  try {
    // One factory owns the writes. WAL allows external readers to hold snapshots
    // without preventing the factory from committing its next checkpoint.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS mission (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    all = db.prepare('SELECT body FROM mission ORDER BY rowid DESC');
    get = db.prepare('SELECT body FROM mission WHERE id = ?');
    upsert = db.prepare('INSERT INTO mission VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  } catch (error) {
    db.close();
    throw error;
  }
  let closed = false;
  const list = () => all.all().map(row => JSON.parse(row.body));
  const terminalStatuses = new Set(['blocked', 'delivered', 'satisfied', 'answered', 'interrupted', 'cancelled']);
  const listVisible = (archived = false) => list().filter(mission => archived ? mission.archived === true : mission.archived !== true);
  // Explicit projection keeps future mission fields from accidentally exposing execution payloads.
  const summaryFields = [
    'id', 'createdAt', 'updatedAt', 'status', 'archived', 'brief', 'answer', 'outcome',
    'blocker', 'currentActivity', 'progress', 'resumeCount', 'target'
  ];
  const summary = mission => {
    const projected = {};
    for (const field of summaryFields) {
      if (Object.hasOwn(mission, field)) projected[field] = mission[field];
    }
    const activity = mission.events?.findLast(event => event.message && !['Model response', 'Reported delivery outcome', 'Recorded product guidance'].includes(event.message));
    if (activity) projected.currentActivity = activity.message;
    return projected;
  };
  const listSummaries = (archived = false) => listVisible(archived).map(summary);
  const detail = id => read(id);
  const read = (id) => typeof id === 'string' ? JSON.parse(get.get(id)?.body ?? 'null') : null;
  const save = (mission) => upsert.run(mission.id, JSON.stringify(mission));

  function appendEvent(mission, role, message, evidence, executionId) {
    mission.currentActivity = message;
    mission.events.push({ at: new Date().toISOString(), role, message, evidence, ...(executionId && { executionId }) });
  }

  function record(mission, role, message, evidence, executionId) {
    appendEvent(mission, role, message, evidence, executionId);
    save(mission);
  }

  function phase(mission, status, role, message, evidence) {
    mission.status = status;
    record(mission, role, message, evidence);
  }

  function hasPolicyBlocker(blocker) {
    return stopRecovery(blocker?.failure) ||
      stopRecovery(blocker?.investigationFailure?.failure) ||
      /flagged as potentially violating|usage policy/i.test(blocker?.reason ?? '');
  }

  function interruptedBlocker(mission, reason) {
    if (hasPolicyBlocker(mission.blocker)) return mission.blocker;
    return { ...mission.blocker, during: mission.status, reason };
  }

  try {
    for (const mission of list()) {
      if (mission.status !== 'clarification' && !terminalStatuses.has(mission.status)) {
        const reason = 'Execution interrupted. Workspaces and recorded evidence were retained.';
        mission.blocker = interruptedBlocker(mission, reason);
        phase(mission, 'interrupted', 'Runtime', reason, mission.blocker);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }

  async function execute(mission, controller, runState) {
    const resumed = mission.resumeRequested === true;
    const autonomousRecovery = Boolean(mission.recovery);
    const previousBlocker = mission.blocker ?? mission.events.findLast(event =>
      event.role === 'Runtime' && event.evidence?.during)?.evidence;
    delete mission.resumeRequested;
    const deadline = runState?.deadline ?? performance.now() + maxRunMs;
    const deadlineTimer = runState ? null :
      setTimeout(() => controller.abort(new Error('Mission execution time limit reached')), maxRunMs);
    deadlineTimer?.unref();
    const signal = controller.signal;
    const resources = runState ?? { deadline, modelCalls: 0 };
    let terminalDecision = false;
    function checkTime() {
      if (signal.aborted) throw signal.reason ?? new Error('Mission execution time limit reached');
    }
    function beforeModel() {
      checkTime();
      if (maxModelCalls !== undefined && resources.modelCalls >= maxModelCalls) throw new Error('Mission model call limit reached');
      resources.modelCalls++;
    }
    async function ask(role, instructions, input, directory, { readOnly, validate } = {}) {
      checkTime();
      const authority = role === 'Engineering'
        ? 'Engineering may edit tracked source and tests within the brief, including during remediation. QA restrictions apply only to QA.'
        : role === 'Mission Owner'
          ? 'Engineering retains authority to edit tracked files within the brief. QA-only restrictions and statements in prior reports do not change Engineering authority.'
          : '';
      const executionId = randomUUID();
      try {
        const result = await agent(role, `${authority}\n${instructions}`, input, {
          directory, readOnly, beforeModel, signal, validate,
          record: (message, evidence) => {
            if (stopRecovery(evidence)) {
              const rejection = { reason: message, failure: { ...evidence, role, executionId } };
              mission.blocker = mission.blocker
                ? { ...mission.blocker, investigationFailure: rejection }
                : { during: mission.status, ...rejection };
            }
            record(mission, role, message, evidence, executionId);
          }
        });
        checkTime();
        const issue = validate?.(result);
        if (issue) throw Object.assign(new Error(issue), { failure: { kind: 'structured-response' } });
        return result;
      } catch (error) {
        error.failure = { kind: role === 'QA' ? 'qa-execution' : 'agent-execution', ...error.failure, role, executionId };
        throw error;
      }
    }
    const directory = join(data, mission.id);
    async function checkout(name) {
      mkdirSync(directory, { recursive: true });
      const workspace = join(directory, name);
      await git(directory, 'clone', '--no-tags', '--single-branch', '--branch', base, '--', remote.remote, workspace);
      await git(workspace, 'remote', 'remove', 'origin');
      return workspace;
    }
    try {
      if (mission.cancelRequested || signal.aborted) throw signal.reason ?? new Error('Mission cancelled by request');
      if (mission.target && (mission.target.repository !== repository || mission.target.base !== base)) {
        throw new Error('Resume with the repository and base originally configured for this mission');
      }
      if (!mission.brief) {
        phase(mission, 'briefing', 'Product Owner', 'Interpreting the request');
        const brief = await ask('Product Owner', `Interpret the user's intent for the configured repository.
For an informational request, such as asking what the repository does or how to use it,
return {inspect: true} so you can answer from the repository. Commission delivery only
when the user requests an outcome that may require a repository change.
Proceed with reasonable low-risk assumptions. For consequential ambiguity return {question} with a focused question.
For delivery return {objective, requirements, acceptance, constraints, assumptions}.
The objective is a string and the four other fields are arrays of strings.`, {
          repository, messages: mission.messages
        }, undefined, {
          validate: value => {
            if (nonempty(value?.question) || value?.inspect === true) return;
            if (!nonempty(value?.objective) || !['requirements', 'acceptance', 'constraints', 'assumptions']
              .every(key => strings(value[key])) || !value.requirements.length || !value.acceptance.length) {
              return 'Product Owner returned an incomplete mission brief';
            }
          }
        });
        if (nonempty(brief?.question)) {
          mission.messages.push({ role: 'Product Owner', text: brief.question });
          phase(mission, 'clarification', 'Product Owner', brief.question);
          return;
        }
        if (brief?.inspect === true) {
          phase(mission, 'inspection', 'Product Owner', 'Inspecting the configured repository');
          const workspace = await checkout(`inspection-${randomUUID()}`);
          const commit = await git(workspace, 'rev-parse', 'HEAD');
          const result = await ask('Product Owner', `Answer the user's question directly from the read-only checkout
in /work. Inspect the relevant files. Identify the source paths for your claims and explain
any important evidence gaps. For a small repository, describe what is present on its own terms.
Return {answer} as a plain-text string for the user.`, {
            repository, commit, messages: mission.messages
          }, workspace, {
            readOnly: true, validate: value => nonempty(value?.answer) ? undefined : 'Product Owner returned no answer'
          });
          mission.answer = result.answer.trim();
          mission.messages.push({ role: 'Product Owner', text: mission.answer });
          phase(mission, 'answered', 'Product Owner', 'Answered from the repository', { repository, commit });
          return;
        }
        mission.brief = brief;
        mission.briefId = digest(brief);
        phase(mission, 'planning', 'Product Owner', 'Commissioned the delivery pod', brief);
      }
      const { brief } = mission;
      if (!mission.plan) {
        const plan = await ask('Mission Owner', `Plan this mission and commission Engineering and independent QA.
Describe the delivery approach and what QA should challenge. Return {engineering, assurance} as strings.`, brief, undefined, {
          validate: value => nonempty(value?.engineering) && nonempty(value.assurance)
            ? undefined : 'Mission Owner returned an incomplete delivery plan'
        });
        mission.plan = plan;
        save(mission);
      }
      const existingCheckout = join(directory, 'engineering');
      const engineering = existsSync(join(existingCheckout, '.git')) ? existingCheckout : await checkout('engineering');
      if ((await git(engineering, 'remote')).split('\n').includes('origin')) {
        await git(engineering, 'remote', 'remove', 'origin');
      }
      mission.branch ??= `factory/v2-${mission.id}`;
      if (!mission.original) {
        const reflog = await git(engineering, 'reflog', 'show', '--format=%H', 'HEAD');
        mission.original = reflog.split('\n').at(-1) || await git(engineering, 'rev-parse', 'HEAD');
      }
      if (!mission.target) {
        // Older records predate persisted target identity. Confirm the saved checkout belongs to the configured base.
        await git(engineering, 'fetch', '--no-tags', '--', remote.remote, `refs/heads/${base}`);
        await git(engineering, 'merge-base', '--is-ancestor', mission.original, 'FETCH_HEAD');
        mission.target = { repository, base };
      }
      save(mission);
      function requireEvidence() {
        if (!mission.assurance?.passed || [mission.assurance, mission.acceptance].some(
          evidence => !evidence || evidence.briefId !== digest(mission.brief) || evidence.candidate !== mission.candidate
        )) throw new Error('Candidate or brief has no applicable approval and independent QA evidence');
      }
      async function finishDelivery() {
        phase(mission, 'deployment', 'Runtime', 'GitHub confirmed merge', { commit: mission.mergeCommit });
        try {
          mission.deployment = await remote.deployment(mission.mergeCommit);
        } catch (error) {
          mission.deployment = { state: 'unconfirmed', reason: error.message };
        }
        phase(mission, 'delivered', 'Runtime', 'Delivery merged. Deployment outcome recorded separately.', mission.deployment);
      }
      if (resumed && (mission.mergeCommit || mission.mergePending || previousBlocker?.during === 'merge')) {
        requireEvidence();
        if (!mission.mergeCommit && mission.pr?.number && remote.lookup) {
          const existing = await remote.lookup(mission.pr.number);
          if (existing.state === 'MERGED') {
            if (existing.headRefOid !== mission.candidate || existing.headRefName !== mission.branch ||
                existing.baseRefName !== base || existing.isCrossRepository || !existing.mergeCommit?.oid) {
              throw new Error('Merged PR does not match the verified candidate and base');
            }
            mission.mergeCommit = existing.mergeCommit.oid;
          } else {
            delete mission.mergePending;
            save(mission);
          }
        }
        if (mission.mergeCommit) {
          await finishDelivery();
          return;
        }
      }
      const { plan } = mission;
      const currentBase = () => mission.integratedBase ?? mission.original;
      const currentCandidate = () => git(engineering, 'rev-parse', 'HEAD');
      const mergeInProgress = () => existsSync(join(engineering, '.git', 'MERGE_HEAD'));
      const conflictPaths = async () => (await git(engineering, 'diff', '--name-only', '--diff-filter=U', '-z'))
        .split('\0').filter(Boolean);
      const commitOptions = ['-c', 'user.name=steve.ai', '-c', 'user.email=factory@users.noreply.github.com',
        '-c', 'commit.gpgSign=false'];
      let targetTip;
      let deferTargetReconciliation = false;
      async function integrateTarget() {
        if (mergeInProgress()) {
          const paths = await conflictPaths();
          return paths.length ? paths : mission.events.findLast(event =>
            event.message === 'Target integration needs conflict resolution')?.evidence.paths ?? [];
        }
        const head = await git(engineering, 'rev-parse', 'HEAD');
        if (await git(engineering, 'merge-base', head, targetTip) !== targetTip) {
          try {
            await git(engineering, ...commitOptions, 'merge', '--no-edit', '--', targetTip);
          } catch (error) {
            const paths = await conflictPaths();
            if (!mergeInProgress() || !paths.length) throw error;
            record(mission, 'Runtime', 'Target integration needs conflict resolution', { target: targetTip, paths });
            return paths;
          }
        }
        if (targetTip !== currentBase()) {
          mission.integratedBase = targetTip;
          record(mission, 'Runtime', 'Integrated current target branch', {
            base, target: targetTip, head: await git(engineering, 'rev-parse', 'HEAD')
          });
        }
        return [];
      }
      async function reconcileCandidateForPublication() {
        // The target can advance while a different mission is publishing. Reconcile this
        // mission's verified commit in its own checkout; on an overlapping edit, commission
        // Engineering to resolve and QA to verify the new candidate rather than blocking.
        await git(engineering, 'fetch', '--no-tags', '--', remote.remote, `refs/heads/${base}`);
        targetTip = await git(engineering, 'rev-parse', 'FETCH_HEAD');
        if (await git(engineering, 'merge-base', currentBase(), targetTip) !== currentBase()) {
          throw new Error('Target branch history changed non-fast-forward. Human investigation is required.');
        }
        const beforeReconcile = await currentCandidate();
        const conflicts = await integrateTarget();
        if (conflicts.length) {
          mission.targetAdvance = { revision: targetTip, detectedAt: new Date().toISOString(), state: 'conflict' };
          recovery = { candidate: await currentCandidate(), target: targetTip, conflicts, unfinished: true };
          outcome = { action: 'engineering', summary: 'Resolve publication-time target conflicts without discarding either side.' };
          record(mission, 'Runtime', 'Target integration needs conflict resolution', { target: targetTip, paths: conflicts });
          return false;
        }
        if (await currentCandidate() !== beforeReconcile) {
          mission.targetAdvance = { revision: targetTip, detectedAt: new Date().toISOString(), state: 'integrated' };
          mission.candidate = await currentCandidate();
          delete mission.assurance;
          delete mission.acceptance;
          save(mission);
          record(mission, 'Runtime', 'Publication target advance integrated; independent verification required', {
            target: targetTip, candidate: mission.candidate
          });
          return false;
        }
        return true;
      }
      let implementation = mission.events.findLast(event => event.message === 'Candidate captured')?.evidence;
      let assessmentFailure = mission.events.findLast(event =>
        event.message === 'Independent assessment failed to complete' ||
        event.message === 'Independent assessment recorded' ||
        event.message === 'Independent QA reported material verification gaps');
      assessmentFailure = assessmentFailure?.message === 'Independent assessment failed to complete'
        ? assessmentFailure.evidence : undefined;
      let productGuidance = mission.events.findLast(event => event.message === 'Recorded product guidance')?.evidence?.guidance;
      const history = mission.events.filter(event => event.message === 'Reported delivery outcome').slice(-6).map(event => event.evidence);
      let attempt = mission.deliveryAttempt ?? mission.events.filter(event => event.message === 'Reported delivery outcome').length;
      let assessedThisRun = false;

      async function decide(previousAction, recovery) {
        phase(mission, 'evaluation', 'Mission Owner', 'Evaluating the delivery evidence');
        const decision = await ask('Mission Owner', `Decide the next action from the brief and the available evidence.
A QA pass is one input. Continue if work remains or the evidence is insufficient, including any material gaps.
Choose "engineering" for outstanding implementation or engineering checks, "assurance" for another
independent assessment on the same candidate, or "product" for consequential product guidance.
An incomplete or malformed QA report is an execution failure, not a defect in the candidate.
Request fresh independent assurance on the same candidate unless separate evidence warrants Engineering work.
Choose "ready" only when the brief is satisfied and the current candidate has a passing
independent assessment. Choose "blocked" when no useful action remains within delegated authority.
On resume, use the preserved work and blocker to choose the next useful action. An unfinished checkout or
target integration conflict must be reviewed by Engineering before it can become a candidate.
Return {action, summary} with the reason and concrete guidance for any follow-up.`, {
          brief, implementation, assurance: mission.assurance, assessmentFailure, productGuidance,
          previousAction, history, recovery, resources: {
            modelCallsRemaining: maxModelCalls === undefined ? null : maxModelCalls - resources.modelCalls,
            modelCallsUsed: resources.modelCalls,
            secondsRemaining: Math.max(0, Math.floor((deadline - performance.now()) / 1000))
          }
        }, undefined, {
          validate: value => nonempty(value?.summary) &&
            ['ready', 'engineering', 'assurance', 'product', 'blocked'].includes(value.action)
            ? undefined : 'Mission Owner returned an incomplete outcome'
        });
        const evidence = { ...decision, attempt };
        record(mission, 'Mission Owner', 'Reported delivery outcome', evidence);
        history.push(evidence);
        if (history.length > 6) history.shift();
        return decision;
      }

      let outcome = { action: 'engineering', summary: plan.engineering };
      let recovery;
      if (resumed) {
        const savedHead = await git(engineering, 'rev-parse', 'HEAD');
        const dirty = Boolean(await git(engineering, 'status', '--porcelain'));
        const hadPendingWork = dirty || !mission.candidate || mission.candidate !== savedHead || mergeInProgress();
        try {
          await git(engineering, 'fetch', '--no-tags', '--', remote.remote, `refs/heads/${base}`);
          targetTip = await git(engineering, 'rev-parse', 'FETCH_HEAD');
          if (await git(engineering, 'merge-base', currentBase(), targetTip) !== currentBase()) {
            throw new Error('Target branch history changed non-fast-forward. The preserved checkout needs investigation.');
          }
        } catch (error) {
          if (!autonomousRecovery) throw error;
          // Target reconciliation is one possible failed approach, not a reason to bypass the
          // stored Mission Owner choice or discard preserved work. Continue against the saved base.
          deferTargetReconciliation = true;
          recovery = { previousBlocker, candidate: savedHead, unfinished: hadPendingWork,
            targetUnavailable: true, reconciliationFailure: error.message, conflicts: [] };
          record(mission, 'Runtime', 'Target reconciliation deferred during autonomous recovery',
            { cause: error.message, candidate: savedHead });
          const decision = mission.recovery;
          delete mission.recovery;
          outcome = { action: decision.action === 'retry' ? 'engineering' : decision.action, summary: decision.guidance };
        }
        if (dirty && targetTip !== currentBase() && !mergeInProgress()) {
          await git(engineering, 'add', '--all');
          if (await git(engineering, 'diff', '--cached', '--name-only')) {
            await git(engineering, ...commitOptions, 'commit', '-m', 'Checkpoint interrupted mission work');
            record(mission, 'Runtime', 'Checkpointed unfinished work before target integration', {
              candidate: await git(engineering, 'rev-parse', 'HEAD')
            });
          }
        }
        const conflicts = targetTip && !deferTargetReconciliation ? await integrateTarget() : [];
        const candidate = await git(engineering, 'rev-parse', 'HEAD');
        const unfinished = hadPendingWork || mergeInProgress();
        if (!deferTargetReconciliation) recovery = undefined;
        if (!unfinished && candidate !== mission.candidate) {
          mission.candidate = candidate;
          delete mission.assurance;
          delete mission.acceptance;
          save(mission);
        }
        if (!deferTargetReconciliation) {
          recovery = { previousBlocker, candidate, unfinished, target: targetTip, conflicts };
          outcome = mission.recovery
            ? { action: mission.recovery.action === 'retry' ? 'engineering' : mission.recovery.action,
                summary: mission.recovery.guidance }
            : await decide('resume', recovery);
          delete mission.recovery;
        }
        if (unfinished && ['ready', 'assurance'].includes(outcome.action)) {
          outcome = { action: 'engineering', summary: `Review and capture the preserved work before QA. ${outcome.summary}` };
        }
      }
      for (;;) {
        checkTime();
        if (mission.targetAdvance?.state === 'pending') {
          // Fetching and merging is done by this serialized mission runner, never the polling task.
          await git(engineering, 'fetch', '--no-tags', '--', remote.remote, `refs/heads/${base}`);
          const fetched = await git(engineering, 'rev-parse', 'FETCH_HEAD');
          if (fetched !== mission.targetAdvance.revision) {
            mission.targetAdvance = { ...mission.targetAdvance, latestFetched: fetched };
            record(mission, 'Runtime', 'Target advance notification was stale; fetched newer target revision', {
              notified: mission.targetAdvance.revision, fetched
            });
          }
          targetTip = fetched;
          if (await git(engineering, 'merge-base', currentBase(), targetTip) !== currentBase()) {
            throw new Error('Target branch history changed non-fast-forward. Human investigation is required.');
          }
          const conflicts = await integrateTarget();
          if (conflicts.length) {
            mission.targetAdvance.state = 'conflict';
            recovery = { unfinished: true, candidate: await git(engineering, 'rev-parse', 'HEAD'), target: targetTip, conflicts };
            outcome = { action: 'engineering', summary: 'Resolve target integration conflicts without discarding either side.' };
          } else {
            mission.targetAdvance = { ...mission.targetAdvance, revision: targetTip, state: 'integrated' };
            mission.candidate = await git(engineering, 'rev-parse', 'HEAD');
            delete mission.assurance; delete mission.acceptance;
            record(mission, 'Runtime', 'Target advance integrated; independent verification required', {
              target: targetTip, candidate: mission.candidate
            });
            recovery = { candidate: mission.candidate, target: targetTip, conflicts: [], integrated: true };
            if (outcome.action !== 'engineering') {
              outcome = { action: 'assurance', summary: 'Independently verify the newly integrated target and candidate.' };
            }
          }
        }
        if (outcome.action === 'blocked') {
          phase(mission, 'blocked', 'Mission Owner', outcome.summary, { during: mission.status });
          return;
        }
        if (outcome.action === 'ready') {
          if (resumed && !assessedThisRun) {
            outcome = { action: 'assurance', summary: 'Independently verify the preserved candidate for renewed delivery.' };
          } else {
            if (!mission.assurance?.passed) terminalDecision = true;
            if (mission.assurance?.gaps?.length) {
              throw new Error(`Material behavior remains unverified: ${mission.assurance.gaps.join('; ')}`);
            }
            if (!mission.assurance?.passed) throw new Error('Delivery requires a passing independent assessment');
            break;
          }
        }
        let { action, summary: guidance } = outcome;
        if (recovery?.unfinished && action === 'assurance') {
          action = 'engineering';
          guidance = `Review and capture the preserved work before QA. ${guidance}`;
        }
        attempt++;
        mission.deliveryAttempt = attempt;
        const previousAssurance = mission.assurance;
        if (action === 'engineering') {
          phase(mission, 'implementation', 'Mission Owner',
            attempt === 1 ? 'Commissioned Engineering' : 'Commissioned Engineering follow-up',
            { attempt, guidance, previousAssurance });
          implementation = await ask('Engineering', `Work on the brief in /work and run appropriate checks.
For follow-up work, inspect the existing candidate and address the guidance. Change files only
when needed. If target integration has conflicts, inspect the paths in recovery and use Git
diff and index stages to understand both sides. Edit or remove the conflicted files to
preserve the intent of the mission and the target changes. The runtime stages and commits
the resolution. Decide how best to verify the changes. Report any important behavior you could
not verify and why. Return {summary, verification, gaps}. The first two are strings and gaps
is an array of strings about material unverified behavior. Use an empty array when there are no such gaps.`, {
            brief, guidance, previousAssurance, previousImplementation: implementation, recovery,
            findings: { previousAssurance, recovery }
          }, engineering, {
            validate: value => nonempty(value?.summary) && nonempty(value.verification) && strings(value.gaps)
              ? undefined : 'Engineering returned an incomplete implementation report'
          });
          await git(engineering, 'add', '--all');
          const resolving = mergeInProgress();
          if (resolving) await git(engineering, 'diff', '--cached', '--check');
          if (resolving || await git(engineering, 'diff', '--cached', '--name-only')) {
            await git(engineering, ...commitOptions, 'commit', '-m',
              resolving ? `Resolve ${base} integration conflicts` : brief.objective);
          }
          if (targetTip && !deferTargetReconciliation) {
            const conflicts = await integrateTarget();
            if (mergeInProgress()) {
              recovery = { previousBlocker, unfinished: true, target: targetTip, conflicts };
              outcome = { action: 'engineering', summary: 'Resolve the remaining target integration conflicts.' };
              continue;
            }
          }
          mission.candidate = await git(engineering, 'rev-parse', 'HEAD');
          if (mission.targetAdvance?.state === 'conflict' && currentBase() === targetTip) {
            mission.targetAdvance = { ...mission.targetAdvance, revision: targetTip, state: 'integrated' };
          }
          delete mission.assurance;
          delete mission.acceptance;
          recovery = undefined;
          record(mission, 'Engineering', 'Candidate captured', { ...implementation, candidate: mission.candidate });
        }

        if (action === 'product') {
          phase(mission, 'evaluation', 'Mission Owner', 'Consulted Product Owner', { attempt, guidance });
          const advice = await ask('Product Owner', `Advise the Mission Owner on the product decision.
Use the current brief and delegated authority. Identify any decision that requires the human.
This consultation does not revise the brief or accept the candidate. Return {guidance} as a string.`, {
            brief, guidance, implementation, assurance: mission.assurance, assessmentFailure
          }, undefined, {
            validate: value => nonempty(value?.guidance) ? undefined : 'Product Owner returned no guidance'
          });
          productGuidance = advice.guidance;
          record(mission, 'Product Owner', 'Recorded product guidance', { attempt, guidance: productGuidance });
        } else {
          const qa = join(directory, `qa-${randomUUID()}`);
          await git(directory, 'clone', '--no-local', '--no-tags', '--', engineering, qa);
          await git(qa, 'checkout', '--detach', mission.candidate);
          await git(qa, 'remote', 'remove', 'origin');
          const priorAssurance = mission.assurance;
          const priorAssessmentFailure = assessmentFailure;
          delete mission.assurance;
          assessmentFailure = undefined;
          assessedThisRun = true;
          const focus = attempt === 1 ? plan.assurance : guidance;
          const evidence = {
            implementation,
            priorAssurance,
            assessmentFailure: priorAssessmentFailure,
            recovery,
            previousAction: action
          };
          phase(mission, 'assurance', 'Mission Owner', 'Commissioned independent QA', {
            attempt, candidate: mission.candidate, guidance: focus
          });
          try {
            const assessment = await ask('QA', `Independently evaluate this exact candidate in /work against the brief.
Inspect relevant changes and run your own checks. Consider the requested focus and reach your own conclusion.
Do not edit tracked source files. Decide whether important user-facing behavior needs browser verification.
Return one concise JSON object {passed, findings, verification, gaps}. Summarize evidence; omit raw transcripts. Use a boolean and two strings, followed by an array
of strings identifying material behavior you could not verify and why. Use an empty array when
there are no material gaps. A lack of observed defects does not establish readiness. Only pass
when the evidence supports readiness, including coverage of material behavior.`, {
              brief, original: currentBase(), candidate: mission.candidate, guidance: focus, findings: evidence
            }, qa, {
              validate: value => typeof value?.passed === 'boolean' && nonempty(value.findings) &&
                nonempty(value.verification) && strings(value.gaps)
                ? undefined : 'QA returned an incomplete assessment'
            });
            if (await git(qa, 'status', '--porcelain', '--untracked-files=no')) {
              throw new Error('QA did not assess the unchanged candidate');
            }
            mission.assurance = {
              briefId: mission.briefId, candidate: mission.candidate,
              passed: assessment.passed && assessment.gaps.length === 0, reportedPassed: assessment.passed,
              findings: assessment.findings, verification: assessment.verification, gaps: assessment.gaps
            };
            record(mission, 'QA', assessment.gaps.length
              ? 'Independent QA reported material verification gaps'
              : 'Independent assessment recorded', mission.assurance);
          } catch (error) {
            if (stopRecovery(error.failure)) throw error;
            assessmentFailure = { kind: 'qa-execution', ...error.failure,
              briefId: mission.briefId, candidate: mission.candidate, reason: error.message
            };
            record(mission, 'QA', 'Independent assessment failed to complete', assessmentFailure);
          }
        }

        outcome = await decide(action, recovery);
      }
      async function obtainAcceptance() {
        const acceptance = await ask('Product Owner', `Make the final product decision using the brief and pod evidence.
Accept only when the brief is satisfied. Return {accepted, reason} as a boolean and a string.`, {
          brief, outcome, assurance: mission.assurance
        }, undefined, {
          validate: value => typeof value?.accepted === 'boolean' && nonempty(value.reason)
            ? undefined : 'Product Owner returned an incomplete acceptance decision'
        });
        if (!acceptance.accepted) throw new Error(acceptance.reason);
        mission.acceptance = { briefId: mission.briefId, candidate: mission.candidate, reason: acceptance.reason };
        record(mission, 'Product Owner', 'Accepted the candidate', mission.acceptance);
      }
      await obtainAcceptance();
      requireEvidence();
      async function requireCurrentBase() {
        if (mission.targetCheckBlocked) {
          throw new Error('Target branch checks repeatedly failed; delivery is paused until a fresh target check succeeds.');
        }
        const latest = await git(engineering, 'ls-remote', '--exit-code', remote.remote, `refs/heads/${base}`);
        return latest.split(/\s/)[0] === currentBase();
      }
      let releasePublication;
      const precedingPublication = publicationLock;
      publicationLock = new Promise(resolve => { releasePublication = resolve; });
      await precedingPublication;
      let publicationReleased = false;
      try {
        // Reconcile stale candidates locally before publication. The delivery lock below is
        // narrow: only the final compare-and-publish/merge transaction is shared.
        if (!await requireCurrentBase()) {
          if (!await reconcileCandidateForPublication()) {
            mission.recovery = { action: 'engineering', guidance: 'Review publication-time target reconciliation and any conflicts.' };
            mission.resumeRequested = true;
            save(mission);
            releasePublication();
            publicationReleased = true;
            return await execute(mission, controller, resources);
          }
        }
        if (await git(engineering, 'rev-parse', `${mission.candidate}^{tree}`) ===
            await git(engineering, 'rev-parse', `${currentBase()}^{tree}`)) {
          phase(mission, 'satisfied', 'Runtime', 'Verified that the configured base already satisfies the brief');
          return;
        }
        checkTime();
        phase(mission, 'publication', 'Runtime', 'Publishing the independently verified candidate');
        await git(engineering, 'push', '--', remote.remote, `${mission.candidate}:refs/heads/${mission.branch}`);
        checkTime();
        if (!await requireCurrentBase()) {
          throw Object.assign(new Error('Target advanced during delivery; reconcile and verify the new candidate'), {
            failure: { kind: 'stale-base' }
          });
        }
        mission.pr = await remote.publish(mission);
        checkTime();
        if (!await requireCurrentBase()) {
          throw Object.assign(new Error('Target advanced during delivery; reconcile and verify the new candidate'), {
            failure: { kind: 'stale-base' }
          });
        }
        phase(mission, 'ci', 'Runtime', 'Waiting for GitHub CI', { url: mission.pr.url });
        const checks = await remote.waitForChecks(mission.pr.number, mission.branch, mission.candidate);
        record(mission, 'Runtime', 'GitHub CI passed', checks);
        requireEvidence();
        checkTime();
        if (!await requireCurrentBase()) {
          throw Object.assign(new Error('Target advanced during delivery; reconcile and verify the new candidate'), {
            failure: { kind: 'stale-base' }
          });
        }
        checkTime();
        mission.mergePending = true;
        phase(mission, 'merge', 'Runtime', 'Merging the verified PR');
        // The merge API receives a base-head precondition; remote implementations must reject
        // if the approved base changed. A local check alone cannot close the network race.
        mission.mergeCommit = await remote.merge(mission.pr.number, mission.candidate, currentBase(), {
          reconciledActiveTarget: mission.targetAdvance?.state === 'integrated'
        });
        checkTime();
        delete mission.mergePending;
        await finishDelivery();
      } finally { if (!publicationReleased) releasePublication(); }
    } catch (error) {
      if (closed || error.code === 'ERR_SQLITE_ERROR') throw error;
      const cancelled = mission.cancelRequested === true;
      delete mission.cancelRequested;
      const reason = cancelled || signal.reason?.message === 'Mission cancelled by request'
        ? 'Mission cancelled by request'
        : signal.aborted ? signal.reason.message : error.message;
      const during = mission.status;
      const failure = { kind: 'operation-execution', ...error.failure, during };
      mission.blocker = { during, reason, failure };
      const wasCancelled = cancelled || signal.reason?.message === 'Mission cancelled by request';
      if (wasCancelled) {
        phase(mission, 'cancelled', 'Runtime', reason, mission.blocker);
      } else {
        // Record the underlying cause before any recovery attempt. Investigation errors are
        // secondary evidence and must never replace the operation failure.
        record(mission, 'Runtime', 'Execution failure detected', mission.blocker);
        const canInvestigate = !stopRecovery(failure) && !terminalDecision && mission.brief && mission.plan && !signal.aborted &&
          (maxModelCalls === undefined || resources.modelCalls < maxModelCalls);
        if (canInvestigate) {
          try {
            const investigation = await ask('Mission Owner', `Decide whether and how to recover from this structured failure.
Use prior findings and completed work. Choose "retry" if repeating the failed operation is justified,
"engineering" to continue implementation, "assurance" for independent assessment, or "blocked" if no viable path remains.
Provider policy rejections must be surfaced for review, never retried or routed around.
Return {action, summary}.`, {
              brief: mission.brief, plan: mission.plan,
              blocker: mission.blocker,
              candidate: mission.candidate, assurance: mission.assurance,
              completedWork: mission.events.filter(event => ['Candidate captured', 'Independent assessment recorded',
                'Integrated current target branch'].includes(event.message)).slice(-6),
              previousFailures: mission.events.filter(event => event.message === 'Execution failure detected')
                .slice(-6).map(event => event.evidence.failure)
            }, undefined, {
              validate: value => nonempty(value?.summary) &&
                ['retry', 'engineering', 'assurance', 'blocked'].includes(value.action)
                ? undefined : 'Mission Owner returned an incomplete recovery decision'
            });
            record(mission, 'Mission Owner', 'Investigated execution failure', investigation);
            if (investigation.action !== 'blocked') {
              const retryAction = during === 'implementation' || !mission.candidate ? 'engineering' : 'assurance';
              mission.recovery = {
                action: investigation.action === 'retry' ? retryAction : investigation.action,
                guidance: investigation.summary
              };
              mission.resumeRequested = true;
              phase(mission, 'recovering', 'Mission Owner', 'Continuing autonomously from preserved work', mission.recovery);
              return await execute(mission, controller, resources);
            }
          } catch (investigationError) {
            const investigationFailure = { reason: investigationError.message, failure: investigationError.failure };
            if (stopRecovery(investigationError.failure)) {
              mission.blocker.investigationFailure = investigationFailure;
            }
            record(mission, 'Mission Owner', 'Failure investigation could not complete', {
              ...investigationFailure, blocker: mission.blocker
            });
          }
        }
        phase(mission, 'blocked', 'Runtime', reason, mission.blocker);
      }
    } finally {
      if (!runState) {
        clearTimeout(deadlineTimer);
        active.delete(mission.id);
        activeMissions.delete(mission.id);
        targetCheckFailures.delete(mission.id);
        if (!active.size && targetPoll) { clearInterval(targetPoll); targetPoll = undefined; }
      }
    }
  }

  // Each mission owns its own controller, workspace, and resource ledger.
  const active = new Map();
  const activeMissions = new Map();
  let checkingTargets = false;
  const pendingInterruptions = new Map();
  let interruptionTimer;
  // Shared target publication is serialized; implementation, QA and reconciliation remain per-mission.
  let publicationLock = Promise.resolve();
  let targetPoll;
  const targetCheckFailures = new Map();
  const maxTargetCheckFailures = 3;

  async function reconcileActiveTargets() {
    // Only probe missions currently executing. Delivery itself keeps its stricter last-moment
    // target check; a notification never authorizes skipping QA or other safeguards.
    for (const [id, controller] of active) {
      if (controller.signal.aborted) continue;
      const mission = activeMissions.get(id);
      if (!mission?.target || !mission.branch || !mission.original ||
          !['implementation', 'assurance', 'evaluation', 'publication', 'ci', 'merge'].includes(mission.status)) continue;
      try {
        const latest = await run('git', ['-c', 'credential.helper=!gh auth git-credential',
          'ls-remote', '--exit-code', remote.remote, `refs/heads/${base}`], {
          env: cleanGitEnv, timeout: 15_000, signal: controller.signal
        });
        if (active.get(id) !== controller || controller.signal.aborted) continue;
        targetCheckFailures.delete(id);
        if (mission.targetCheckBlocked) {
          mission.targetCheckBlocked = false;
          save(mission);
        }
        const revision = latest.split(/\s/)[0];
        if (!/^[0-9a-f]{40,64}$/i.test(revision) || revision === (mission.integratedBase ?? mission.original)) continue;
        if (!mission.targetAdvance || mission.targetAdvance.revision !== revision) {
          mission.targetAdvance = { revision, detectedAt: new Date().toISOString(), state: 'pending' };
          record(mission, 'Runtime', 'Target branch advance detected during active mission', {
            base, revision, previous: mission.integratedBase ?? mission.original
          });
        }
      } catch (error) {
        if (!isDatabaseBusy(error) && !closed && error.name !== 'AbortError') {
          const failures = (targetCheckFailures.get(id) ?? 0) + 1;
          targetCheckFailures.set(id, failures);
          record(mission, 'Runtime', 'Target advance check failed', { reason: error.message, consecutiveFailures: failures });
          if (failures >= maxTargetCheckFailures) {
            mission.targetCheckBlocked = true;
            save(mission);

          }
        }
      }
    }
  }
  function flushInterruptions() {
    for (const [id, mission] of pendingInterruptions) {
      try {
        save(mission);
        pendingInterruptions.delete(id);
      } catch (error) {
        if (isDatabaseBusy(error)) break;
      }
    }
    if (!pendingInterruptions.size) {
      clearInterval(interruptionTimer);
      interruptionTimer = undefined;
    }
  }

  function interrupt(mission, error) {
    if (closed) return;
    const reason = 'Execution interrupted by a persistence failure. Workspaces and recorded evidence were retained.';
    mission.blocker = interruptedBlocker(mission, reason);
    mission.status = hasPolicyBlocker(mission.blocker) ? 'blocked' : 'interrupted';
    appendEvent(mission, 'Runtime', reason, mission.blocker);
    console.error('Could not persist mission execution', mission.id, error);
    pendingInterruptions.set(mission.id, mission);
    if (!interruptionTimer) {
      interruptionTimer = setInterval(flushInterruptions, 1_000);
      interruptionTimer.unref();
    }
  }

  function requirePersisted(id) {
    if (pendingInterruptions.has(id)) {
      throw new MissionStorageBusyError('Mission storage is temporarily unavailable');
    }
  }

  function start(mission) {
    // Durably queue the work before registering a controller or starting an agent.
    phase(mission, 'queued', 'Runtime', 'Request queued');
    const controller = new AbortController();
    active.set(mission.id, controller);
    activeMissions.set(mission.id, mission);
    if (!targetPoll) {
      targetPoll = setInterval(() => {
        if (checkingTargets) return;
        checkingTargets = true;
        void reconcileActiveTargets().catch(error => {
          if (!closed && !isDatabaseBusy(error)) console.error('Could not persist target reconciliation', error);
        }).finally(() => { checkingTargets = false; });
      }, 1_000);
      targetPoll.unref();
    }
    void execute(mission, controller).catch(error => interrupt(mission, error));
  }

  function submit(text, id) {
    if (!nonempty(text) || text.length > 20_000) throw new MissionRequestError('Enter a request of up to 20,000 characters');
    requirePersisted(id);
    const mission = id ? read(id) : { id: randomUUID(), target: { repository, base }, messages: [], events: [] };
    if (!mission || (id && mission.status !== 'clarification')) {
      throw new MissionRequestError('This mission is not awaiting a reply');
    }
    mission.messages.push({ role: 'Human', text: text.trim() });
    // Each submit owns a distinct controller, execution budget, pod, and workspace.
    // Do not serialize implementation or QA behind unrelated active missions.
    start(mission);
    return mission.id;
  }
  function archive(id) {
    requirePersisted(id);
    const mission = read(id);
    if (!mission || !terminalStatuses.has(mission.status)) {
      throw new MissionRequestError('Only terminal missions can be archived');
    }
    if (mission.archived !== true) {
      mission.archived = true;
      save(mission);
    }
    return id;
  }
  function cancel(id) {
    requirePersisted(id);
    const mission = activeMissions.get(id);
    if (!mission || !['queued', 'briefing', 'inspection', 'planning', 'engineering', 'implementation', 'assurance', 'publication', 'ci', 'merge', 'deployment'].includes(mission.status)) {
      throw new MissionRequestError('Only queued or active missions can be cancelled');
    }
    const cancellation = { ...mission, cancelRequested: true, events: [...mission.events] };
    record(cancellation, 'Runtime', 'Cancellation requested');
    Object.assign(mission, cancellation);
    active.get(id).abort(new Error('Mission cancelled by request'));
    return id;
  }
  function resume(id) {
    requirePersisted(id);
    const mission = read(id);
    if (!mission || !['blocked', 'interrupted'].includes(mission.status)) {
      throw new MissionRequestError('Only blocked or interrupted missions can be resumed');
    }
    if (hasPolicyBlocker(mission.blocker)) {
      throw new MissionRequestError('Provider policy rejection requires review before this mission can continue');
    }
    delete mission.cancelRequested;
    mission.resumeRequested = true;
    appendEvent(mission, 'Runtime', 'Resume requested', { maxModelCalls: maxModelCalls ?? null, maxRunMs });
    start(mission);
    return mission.id;
  }
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(targetPoll);
    clearInterval(interruptionTimer);
    flushInterruptions();
    for (const controller of active.values()) controller.abort(new Error('Factory closed'));
    db.close();
  }

  return { list, listVisible, listSummaries, detail, archive, submit, resume, cancel, close };
}
