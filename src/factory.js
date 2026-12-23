import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run } from './process.js';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const strings = (value) => Array.isArray(value) && value.every(nonempty);
const cleanGitEnv = {
  ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0'
};
const git = (directory, ...args) => run('git', [
  '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=!gh auth git-credential', ...args
], { cwd: directory, env: cleanGitEnv });

export function createFactory({ data, repository, base, agent, remote,
  maxModelCalls, maxRunMs = 30 * 60_000 }) {
  if ((maxModelCalls !== undefined && (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1)) ||
      !Number.isSafeInteger(maxRunMs) || maxRunMs < 1 || maxRunMs > 2_147_483_647) {
    throw new Error('Invalid mission resource limits');
  }
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(data, 'missions.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS mission (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const all = db.prepare('SELECT body FROM mission ORDER BY rowid DESC');
  const get = db.prepare('SELECT body FROM mission WHERE id = ?');
  const upsert = db.prepare('INSERT INTO mission VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body');
  const list = () => all.all().map(row => JSON.parse(row.body));
  const read = (id) => JSON.parse(get.get(id)?.body ?? 'null');
  const save = (mission) => upsert.run(mission.id, JSON.stringify(mission));

  function record(mission, role, message, evidence) {
    mission.events.push({ at: new Date().toISOString(), role, message, evidence });
    save(mission);
  }

  function phase(mission, status, role, message, evidence) {
    mission.status = status;
    record(mission, role, message, evidence);
  }

  for (const mission of list()) {
    if (!['clarification', 'blocked', 'delivered', 'satisfied', 'answered', 'interrupted', 'cancelled'].includes(mission.status)) {
      const reason = 'Execution interrupted. Workspaces and recorded evidence were retained.';
      mission.blocker = { during: mission.status, reason };
      phase(mission, 'interrupted', 'Runtime', reason, mission.blocker);
    }
  }

  async function execute(mission, controller) {
    const resumed = mission.resumeRequested === true;
    let recoveryAttempts = mission.recoveryAttempts ?? 0;
    const retryOfRecovery = resumed && mission.recoveryAttempts > 0;
    const previousBlocker = mission.blocker ?? mission.events.findLast(event =>
      event.role === 'Runtime' && event.evidence?.during)?.evidence;
    delete mission.resumeRequested;
    const deadline = performance.now() + maxRunMs;
    const deadlineTimer = setTimeout(() => controller.abort(new Error('Mission execution time limit reached')), maxRunMs);
    deadlineTimer.unref?.();
    const signal = controller.signal;
    let modelCalls = 0;
    function checkTime() {
      if (signal.aborted) throw signal.reason ?? new Error('Mission execution time limit reached');
    }
    function beforeModel() {
      checkTime();
      if (maxModelCalls !== undefined && modelCalls >= maxModelCalls) throw new Error('Mission model call limit reached');
      modelCalls++;
    }
    async function ask(role, instructions, input, directory, readOnly) {
      checkTime();
      const result = await agent(role, instructions, input, {
        directory, readOnly, beforeModel, signal,
        record: (message, evidence) => record(mission, role, message, evidence)
      });
      checkTime();
      return result;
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
          }, workspace, true);
          if (!nonempty(result?.answer)) throw new Error('Product Owner returned no answer');
          mission.answer = result.answer.trim();
          mission.messages.push({ role: 'Product Owner', text: mission.answer });
          phase(mission, 'answered', 'Product Owner', 'Answered from the repository', { repository, commit });
          return;
        }
        if (!nonempty(brief?.objective) || !['requirements', 'acceptance', 'constraints', 'assumptions']
          .every(key => strings(brief[key])) || !brief.requirements.length || !brief.acceptance.length) {
          throw new Error('Product Owner returned an incomplete mission brief');
        }
        mission.brief = brief;
        mission.briefId = digest(brief);
        phase(mission, 'planning', 'Product Owner', 'Commissioned the delivery pod', brief);
      }
      const { brief } = mission;
      if (!mission.plan) {
        const plan = await ask('Mission Owner', `Plan this mission and commission Engineering and independent QA.
Describe the delivery approach and what QA should challenge. Return {engineering, assurance} as strings.`, brief);
        if (!nonempty(plan?.engineering) || !nonempty(plan.assurance)) {
          throw new Error('Mission Owner returned an incomplete delivery plan');
        }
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
        delete mission.recoveryAttempts;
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
      const mergeInProgress = () => existsSync(join(engineering, '.git', 'MERGE_HEAD'));
      const conflictPaths = async () => (await git(engineering, 'diff', '--name-only', '--diff-filter=U', '-z'))
        .split('\0').filter(Boolean);
      const commitOptions = ['-c', 'user.name=steve.ai', '-c', 'user.email=factory@users.noreply.github.com',
        '-c', 'commit.gpgSign=false'];
      let targetTip;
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
Choose "ready" only when the brief is satisfied and the current candidate has a passing
independent assessment. Choose "blocked" when no useful action remains within delegated authority.
On resume, use the preserved work and blocker to choose the next useful action. An unfinished checkout or
target integration conflict must be reviewed by Engineering before it can become a candidate.
Return {action, summary} with the reason and concrete guidance for any follow-up.`, {
          brief, implementation, assurance: mission.assurance, assessmentFailure, productGuidance,
          previousAction, history, recovery, resources: {
            modelCallsRemaining: maxModelCalls === undefined ? null : maxModelCalls - modelCalls,
            modelCallsUsed: modelCalls,
            secondsRemaining: Math.max(0, Math.floor((deadline - performance.now()) / 1000))
          }
        });
        if (!nonempty(decision?.summary) ||
            !['ready', 'engineering', 'assurance', 'product', 'blocked'].includes(decision?.action)) {
          throw new Error('Mission Owner returned an incomplete outcome');
        }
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
        await git(engineering, 'fetch', '--no-tags', '--', remote.remote, `refs/heads/${base}`);
        targetTip = await git(engineering, 'rev-parse', 'FETCH_HEAD');
        if (await git(engineering, 'merge-base', currentBase(), targetTip) !== currentBase()) {
          throw new Error('Target branch history changed non-fast-forward. The preserved checkout needs investigation.');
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
        const conflicts = await integrateTarget();
        const candidate = await git(engineering, 'rev-parse', 'HEAD');
        const unfinished = hadPendingWork || mergeInProgress();
        if (!unfinished && candidate !== mission.candidate) {
          mission.candidate = candidate;
          delete mission.assurance;
          delete mission.acceptance;
          save(mission);
        }
        recovery = { previousBlocker, candidate, unfinished, target: targetTip, conflicts };
        outcome = mission.recovery
          ? { action: mission.recovery.action === 'retry' ? 'engineering' : mission.recovery.action,
              summary: mission.recovery.guidance }
          : await decide('resume', recovery);
        delete mission.recovery;
        if (unfinished && ['ready', 'assurance'].includes(outcome.action)) {
          outcome = { action: 'engineering', summary: `Review and capture the preserved work before QA. ${outcome.summary}` };
        }
      }
      for (;;) {
        checkTime();
        if (outcome.action === 'blocked') throw new Error(outcome.summary);
        if (outcome.action === 'ready') {
          if (resumed && !assessedThisRun) {
            outcome = { action: 'assurance', summary: 'Independently verify the preserved candidate for renewed delivery.' };
          } else {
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
            brief, guidance, previousAssurance, previousImplementation: implementation, recovery
          }, engineering);
          if (!nonempty(implementation?.summary) || !nonempty(implementation.verification) || !strings(implementation.gaps)) {
            throw new Error('Engineering returned an incomplete implementation report');
          }
          await git(engineering, 'add', '--all');
          const resolving = mergeInProgress();
          if (resolving) await git(engineering, 'diff', '--cached', '--check');
          if (resolving || await git(engineering, 'diff', '--cached', '--name-only')) {
            await git(engineering, ...commitOptions, 'commit', '-m',
              resolving ? `Resolve ${base} integration conflicts` : brief.objective);
          }
          if (targetTip) {
            const conflicts = await integrateTarget();
            if (mergeInProgress()) {
              recovery = { previousBlocker, unfinished: true, target: targetTip, conflicts };
              outcome = { action: 'engineering', summary: 'Resolve the remaining target integration conflicts.' };
              continue;
            }
          }
          mission.candidate = await git(engineering, 'rev-parse', 'HEAD');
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
          });
          if (!nonempty(advice?.guidance)) throw new Error('Product Owner returned no guidance');
          productGuidance = advice.guidance;
          record(mission, 'Product Owner', 'Recorded product guidance', { attempt, guidance: productGuidance });
        } else {
          const qa = join(directory, `qa-${randomUUID()}`);
          await git(directory, 'clone', '--no-local', '--no-tags', '--', engineering, qa);
          await git(qa, 'checkout', '--detach', mission.candidate);
          await git(qa, 'remote', 'remove', 'origin');
          delete mission.assurance;
          assessmentFailure = undefined;
          assessedThisRun = true;
          const focus = attempt === 1 ? plan.assurance : guidance;
          phase(mission, 'assurance', 'Mission Owner', 'Commissioned independent QA', {
            attempt, candidate: mission.candidate, guidance: focus
          });
          try {
            const assessment = await ask('QA', `Independently evaluate this exact candidate in /work against the brief.
Inspect relevant changes and run your own checks. Consider the requested focus and reach your own conclusion.
Do not edit tracked source files. Decide whether important user-facing behavior needs browser verification.
Return {passed, findings, verification, gaps}. Use a boolean and two strings, followed by an array
of strings identifying material behavior you could not verify and why. Use an empty array when
there are no material gaps. A lack of observed defects does not establish readiness. Only pass
when the evidence supports readiness, including coverage of material behavior.`, {
              brief, original: currentBase(), candidate: mission.candidate, guidance: focus
            }, qa);
            if (typeof assessment?.passed !== 'boolean' || !nonempty(assessment.findings) ||
                !nonempty(assessment.verification) || !strings(assessment.gaps) ||
                await git(qa, 'status', '--porcelain', '--untracked-files=no')) {
              throw new Error('QA did not produce a valid assessment on the unchanged candidate');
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
            assessmentFailure = {
              briefId: mission.briefId, candidate: mission.candidate, reason: error.message
            };
            record(mission, 'QA', 'Independent assessment failed to complete', assessmentFailure);
          }
        }

        outcome = await decide(action, recovery);
      }
      const acceptance = await ask('Product Owner', `Make the final product decision using the brief and pod evidence.
Accept only when the brief is satisfied. Return {accepted, reason} as a boolean and a string.`, {
        brief, outcome, assurance: mission.assurance
      });
      if (acceptance?.accepted !== true || !nonempty(acceptance.reason)) {
        throw new Error(nonempty(acceptance?.reason) ? acceptance.reason : 'Product Owner did not accept delivery');
      }
      mission.acceptance = { briefId: mission.briefId, candidate: mission.candidate, reason: acceptance.reason };
      record(mission, 'Product Owner', 'Accepted the candidate', mission.acceptance);

      requireEvidence();
      async function requireCurrentBase() {
        const latest = await git(engineering, 'ls-remote', '--exit-code', remote.remote, `refs/heads/${base}`);
        if (latest.split(/\s/)[0] !== currentBase()) {
          throw new Error('Target branch advanced after verification. Resume to integrate the latest changes.');
        }
      }
      await requireCurrentBase();
      if (await git(engineering, 'rev-parse', `${mission.candidate}^{tree}`) ===
          await git(engineering, 'rev-parse', `${currentBase()}^{tree}`)) {
        phase(mission, 'satisfied', 'Runtime', 'Verified that the configured base already satisfies the brief');
        return;
      }
      checkTime();
      phase(mission, 'publication', 'Runtime', 'Publishing the independently verified candidate');
      await git(engineering, 'push', '--', remote.remote, `${mission.candidate}:refs/heads/${mission.branch}`);
      mission.pr = await remote.publish(mission);
      phase(mission, 'ci', 'Runtime', 'Waiting for GitHub CI', { url: mission.pr.url });
      const checks = await remote.waitForChecks(mission.pr.number, mission.branch, mission.candidate);
      record(mission, 'Runtime', 'GitHub CI passed', checks);
      requireEvidence();
      checkTime();
      await requireCurrentBase();
      mission.mergePending = true;
      phase(mission, 'merge', 'Runtime', 'Merging the verified PR');
      mission.mergeCommit = await remote.merge(mission.pr.number, mission.candidate);
      delete mission.mergePending;
      await finishDelivery();
    } catch (error) {
      const cancelled = mission.cancelRequested === true;
      delete mission.cancelRequested;
      const reason = cancelled || signal.reason?.message === 'Mission cancelled by request'
        ? 'Mission cancelled by request'
        : signal.aborted ? 'Mission execution time limit reached' : error.message;
      const during = mission.status;
      mission.blocker = { during, reason };
      const wasCancelled = cancelled || signal.reason?.message === 'Mission cancelled by request';
      if (wasCancelled) {
        phase(mission, 'cancelled', 'Runtime', reason, mission.blocker);
      } else if (retryOfRecovery) {
        mission.blocker = { during, reason };
        phase(mission, 'blocked', 'Runtime', reason, mission.blocker);
      } else {
        // Record the underlying cause before any recovery attempt. Investigation errors are
        // secondary evidence and must never replace the operation failure.
        phase(mission, 'blocked', 'Runtime', reason, mission.blocker);
        const canInvestigate = mission.brief && mission.plan && !signal.aborted &&
          !mission.cancelRequested && (!maxModelCalls || modelCalls < maxModelCalls) &&
          !['ready', 'blocked'].includes(mission.events.findLast(event => event.message === 'Reported delivery outcome')?.evidence?.action) &&
          during !== 'publication' && during !== 'ci' && during !== 'merge';
        if (canInvestigate && recoveryAttempts < 2) {
          recoveryAttempts++;
          mission.recoveryAttempts = recoveryAttempts;
          save(mission);
          try {
            const investigation = await ask('Mission Owner', `Investigate this execution failure before deciding whether to stop.
The underlying operation failed during ${during}: ${reason}. Examine the preserved candidate and completed
work/evidence, then choose a viable next action. You may choose "retry" only if repeating the failed
operation is safe, "engineering" to adapt or continue from preserved work, "assurance" to continue review,
or "blocked" only if no meaningful autonomous path remains. Return {action, summary}.`, {
              brief: mission.brief, plan: mission.plan, blocker: mission.blocker,
              implementation: mission.events.findLast(event => event.message === 'Candidate captured')?.evidence,
              assurance: mission.assurance, acceptance: mission.acceptance, candidate: mission.candidate,
              completedWork: mission.events.filter(event => ['Candidate captured',
                'Independent assessment recorded', 'Integrated current target branch',
                'Checkpointed unfinished work before target integration'].includes(event.message))
            });
            if (!['retry', 'engineering', 'assurance', 'blocked'].includes(investigation?.action) ||
                !nonempty(investigation.summary)) throw new Error('Mission Owner returned an incomplete recovery decision');
            record(mission, 'Mission Owner', 'Investigated execution failure', investigation);
            if (investigation.action !== 'blocked' && recoveryAttempts <= 2) {
              mission.recovery = { action: investigation.action, guidance: investigation.summary };
              mission.resumeRequested = true;
              save(mission);
              // Re-run through the established recovery/resume flow. It reconciles the
              // preserved checkout and evidence rather than creating a fresh mission.
              const retryController = new AbortController();
              active.set(mission.id, retryController);
              phase(mission, 'queued', 'Mission Owner', 'Continuing autonomously from preserved work', mission.recovery);
              void execute(mission, retryController).finally(() => {
                busy = false;
                const next = list().reverse().find(item => item.status === 'queued');
                if (next) start(next);
              });
              return;
            }
          } catch (investigationError) {
            record(mission, 'Mission Owner', 'Failure investigation could not complete', {
              reason: investigationError.message, blocker: mission.blocker
            });
          }
        }
      }
    } finally {
      clearTimeout(deadlineTimer);
      active.delete(mission.id);
    }
  }

  // A single asynchronous pod is sufficient for this increment.
  let busy = false;
  const active = new Map();
  function start(mission) {
    if (mission.cancelRequested) {
      delete mission.cancelRequested;
      mission.blocker = { during: 'queued', reason: 'Mission cancelled by request' };
      phase(mission, 'cancelled', 'Runtime', 'Mission cancelled by request', mission.blocker);
      return;
    }
    busy = true;
    const controller = new AbortController();
    active.set(mission.id, controller);
    phase(mission, 'queued', 'Runtime', 'Request queued');
    void execute(mission, controller).finally(() => {
      busy = false;
      const next = list().reverse().find(item => item.status === 'queued');
      if (next) start(next);
    });
  }
  function enqueue(mission) {
    if (busy) phase(mission, 'queued', 'Runtime', 'Request queued');
    else start(mission);
  }
  function submit(text, id) {
    if (!nonempty(text) || text.length > 20_000) throw new Error('Enter a request of up to 20,000 characters');
    const mission = id ? read(id) : { id: randomUUID(), target: { repository, base }, messages: [], events: [] };
    if (!mission || (id && mission.status !== 'clarification')) {
      throw new Error('This mission is not awaiting a reply');
    }
    mission.messages.push({ role: 'Human', text: text.trim() });
    enqueue(mission);
    return mission.id;
  }
  function cancel(id) {
    const mission = read(id);
    if (!mission || !['queued', 'briefing', 'inspection', 'planning', 'engineering', 'assurance', 'publication', 'ci', 'merge', 'deployment'].includes(mission.status)) {
      throw new Error('Only queued or active missions can be cancelled');
    }
    mission.cancelRequested = true;
    record(mission, 'Runtime', 'Cancellation requested');
    const controller = active.get(id);
    if (controller) controller.abort(new Error('Mission cancelled by request'));
    else if (mission.status === 'queued') {
      delete mission.cancelRequested;
      mission.blocker = { during: 'queued', reason: 'Mission cancelled by request' };
      phase(mission, 'cancelled', 'Runtime', 'Mission cancelled by request', mission.blocker);
    }
    return id;
  }
  function resume(id) {
    const mission = read(id);
    if (!mission || !['blocked', 'interrupted'].includes(mission.status)) {
      throw new Error('Only blocked or interrupted missions can be resumed');
    }
    mission.resumeRequested = true;
    record(mission, 'Runtime', 'Resume requested', { maxModelCalls: maxModelCalls ?? null, maxRunMs });
    enqueue(mission);
    return mission.id;
  }
  return { list, submit, resume, cancel, close: () => db.close() };
}
