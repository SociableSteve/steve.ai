import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gitTransport } from './git-transport.js';
import { missionOutcome } from './mission-outcome.js';
import { isActivity, missionStore } from './mission-store.js';
import { conversations, validBrief } from './conversations.js';
import { matchesReviewRevisions } from './github.js';
import { defaultModel } from './models.js';
import { engineeringDefaults, publicationGuidance, repositoryGuidance, repositoryGuidanceInstructions } from './repository-guidance.js';
import { providerCooldownLimit, providerRetryTime } from './provider-retry.js';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const strings = (value) => Array.isArray(value) && value.every(nonempty);
const failedAssessmentLimit = 3;
const assessmentEvents = new Set(['Independent assessment failed to complete',
  'Independent assessment recorded', 'Independent QA reported material verification gaps']);
const recordedProductDecisions = mission => mission.events.filter(event => event.role === 'Human' &&
  event.message === 'Recorded product guidance').map(event => event.evidence);
const requiresReview = failure => failure?.kind === 'provider-policy' || failure?.rejectionUnclassified === true;
const reviewNotes = ({ reviews, comments, feedbackTruncated, feedbackOmitted, revisions, metadataIncomplete }) =>
  ({ reviews, comments, feedbackTruncated, feedbackOmitted, revisions, metadataIncomplete });
const hasReviewText = feedback => [...(feedback?.reviews ?? []), ...(feedback?.comments ?? [])].some(note => nonempty(note.body));
const stopRecovery = failure => requiresReview(failure) || failure?.retryDeferred ||
  ['provider-request', 'provider-quota', 'github-review-required', 'github-review-recheck-timeout',
    'github-git-authentication', 'github-target-protection-required', 'github-actions-billing',
    'github-review-feedback-unavailable', 'github-publication-review-race', 'github-review-remediation-no-progress',
    'assurance-no-progress'].includes(failure?.kind);
function modelFailure({ revisions, addressedReviewRevisions, review, ...failure } = {}) {
  return review ? { ...failure, review: modelFailure(review) } : failure;
}

function historicalFailure(failure) {
  if (failure?.review) {
    const { review, ...details } = failure;
    return { ...details, review: { url: review.url } };
  }
  if (!['github-review-changes', 'github-review-remediation-no-progress', 'github-review-feedback-unavailable'].includes(failure?.kind)) {
    return failure;
  }
  return { kind: failure.kind, during: failure.during, url: failure.url };
}
async function cloneBranch(runGit, signal, directory, workspace, remote, base) {
  const args = ['clone', '--no-tags', '--single-branch', '--branch', base, '--', remote, workspace];
  try { await runGit(signal, directory, ...args); }
  catch (error) {
    signal.throwIfAborted();
    if (existsSync(workspace) || error.failure?.kind !== 'github-git-authentication') throw error;
    // Retry this read once with a different HTTP transport version. The same
    // configured credential and repository are used for both requests.
    await runGit(signal, directory, '-c', 'http.version=HTTP/1.1', ...args);
  }
}

export function createFactory({ data, repository, base, agent, remote,
  maxModelCalls, maxRunMs = 30 * 60_000, maxConcurrentMissions = Infinity, recoverOnStartup = true, reviewPollMs = 30_000,
  model = defaultModel, models = {}, escalationModels = [], prices }) {
  if ((maxModelCalls !== undefined && (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1)) ||
      ![maxRunMs, reviewPollMs].every(ms => Number.isSafeInteger(ms) && ms >= 1 && ms <= 2_147_483_647) ||
      (maxConcurrentMissions !== Infinity && (!Number.isSafeInteger(maxConcurrentMissions) || maxConcurrentMissions < 1))) {
    throw new Error('Invalid mission resource limits');
  }
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const store = missionStore(data, prices);
  const executeGit = gitTransport(remote.remote);
  const runGit = (signal, directory, ...args) => executeGit(args, { cwd: directory, signal });
  async function lookupMissionPull(mission, signal) {
    const pull = await remote.lookup(mission.pr.number, { signal });
    if (pull.headRefName !== mission.branch || pull.baseRefName !== base || pull.isCrossRepository) {
      throw new Error('Pull request branches do not match the linked mission');
    }
    return pull;
  }
  const roleModel = role => models[role] || model;
  const alternatives = new Set(escalationModels);
  const modelPolicy = { defaults: { Engineering: roleModel('Engineering'), QA: roleModel('QA') }, alternatives: [...alternatives] };
  const modelGuidance = `Use the configured role default wherever it can do the work. Luna is preferred when it is the default.
Escalate only when task complexity or a specific evidence gap justifies the extra capability. Use only an approved alternative.
An API policy or unclassified rejection always requires review and is never a reason to switch models.`;
  const roleForAction = action => action === 'engineering' ? 'Engineering' : action === 'assurance' ? 'QA' : undefined;
  function validateModel(role, selected, reason) {
    if (selected === undefined) return;
    if (!role || (selected !== roleModel(role) && !alternatives.has(selected))) {
      return 'Choose a model allowed for the commissioned role or omit the selection to use its default';
    }
    if (selected !== roleModel(role) && !nonempty(reason)) return 'Explain why the default model is insufficient';
  }
  function assignment(role, selected, reason) {
    const configured = roleModel(role);
    if (selected !== undefined && !validateModel(role, selected, reason)) {
      return { model: selected, ...(selected !== configured && { modelReason: reason }) };
    }
    return { model: configured };
  }
  const interrupted = [];
  const queuedAtStartup = [];
  let queueOrder = Date.now();
  const stopping = Object.assign(new Error('The factory stopped before this mission finished.'), { code: 'FACTORY_STOPPING' });
  let closing = false;
  const { list, read, save } = store;
  const idleStatuses = new Set(['clarification', 'awaiting-review', 'awaiting-checks', 'blocked', 'delivered', 'satisfied', 'answered', 'interrupted', 'cancelled']);
  const terminalStatuses = new Set(['blocked', 'delivered', 'satisfied', 'answered', 'interrupted', 'cancelled']);
  const completedStatuses = new Set(['delivered', 'satisfied', 'answered']);
  const listVisible = (archived = false) => list().filter(mission => archived ? mission.archived === true : mission.archived !== true);
  // Explicit projection keeps future mission fields from accidentally exposing execution payloads.
  const summaryFields = [
    'id', 'createdAt', 'updatedAt', 'status', 'archived', 'brief', 'answer', 'outcome',
    'blocker', 'currentActivity', 'progress', 'resumeCount', 'target', 'conversationId', 'activeAgent', 'modelTotals', 'agentTotals',
    'productQuestionId', 'providerRetryAt'
  ];
  const summary = mission => {
    const projected = {};
    for (const field of summaryFields) {
      if (Object.hasOwn(mission, field)) projected[field] = mission[field];
    }
    projected.requestPreview = mission.messages?.find(message => message.role === 'Human')?.text?.slice(0, 240);
    projected.eventCount = mission.eventCount;
    projected.pr = mission.pr && { number: mission.pr.number, url: mission.pr.url };
    projected.verification = mission.assurance && {
      passed: mission.assurance.passed, findings: mission.assurance.findings, gaps: mission.assurance.gaps
    };
    projected.deploymentState = mission.deployment?.state;
    projected.targetCheckBlocked = mission.targetCheckBlocked;
    if (['ci', 'awaiting-checks'].includes(mission.status) && mission.checkProgress?.candidate === mission.candidate) {
      projected.checkProgress = mission.checkProgress;
    }
    projected.merged = Boolean(mission.mergeCommit);
    return projected;
  };
  const listSummaries = (archived = false) => store.listSummaries(archived).map(summary);
  const detail = id => read(id);

  function record(mission, role, message, evidence, executionId, { conversation, turnEvents = [] } = {}) {
    const at = new Date().toISOString();
    mission.createdAt ??= mission.events[0]?.at ?? turnEvents[0]?.at ?? at;
    mission.updatedAt = at;
    if (isActivity(message)) mission.currentActivity = message;
    store.append(mission, [...turnEvents, { at, role, message, evidence, ...(executionId && { executionId }) }], conversation);
  }

  function phase(mission, status, role, message, evidence) {
    mission.status = status;
    if (status === 'delivered' || status === 'satisfied') mission.outcome = missionOutcome(mission);
    if (['delivered', 'satisfied', 'answered', 'cancelled'].includes(status)) delete mission.pendingOperatorRequest;
    record(mission, role, message, evidence);
    if (completedStatuses.has(status)) archive(mission.id);
  }

  for (const mission of store.active(idleStatuses)) {
    delete mission.activeAgent;
    // A crash can occur after recording the provider rejection but before
    // updating the mission phase. Keep the rejection and block the replay.
    const rejection = mission.events.findLast(event =>
      event.message === 'Resume requested' || requiresReview(event.evidence));
    if (requiresReview(rejection?.evidence)) {
      delete mission.cancelRequested;
      mission.blocker = {
        during: mission.status, reason: 'The provider rejected a model request before the runtime stopped.',
        failure: { ...rejection.evidence, role: rejection.role, executionId: rejection.executionId }
      };
      phase(mission, 'blocked', 'Runtime', mission.blocker.reason, mission.blocker);
      continue;
    }
    if (mission.cancelRequested && !mission.mergePending && !mission.mergeCommit) {
      delete mission.cancelRequested;
      mission.blocker = { during: mission.status, reason: 'Mission cancelled by request' };
      phase(mission, 'cancelled', 'Runtime', mission.blocker.reason, mission.blocker);
      continue;
    }
    const sameTarget = mission.target?.repository === repository && mission.target?.base === base;
    if (mission.status === 'queued' && Number.isSafeInteger(mission.queueOrder) && sameTarget) {
      queuedAtStartup.push(mission);
      queueOrder = Math.max(queueOrder, mission.queueOrder ?? 0);
      continue;
    }
    delete mission.cancelRequested;
    const reason = 'Execution interrupted. Workspaces and recorded evidence were retained.';
    if (!mission.resumeRequested || !mission.blocker) mission.blocker = { during: mission.status, reason };
    phase(mission, 'interrupted', 'Runtime', reason, mission.blocker);
    if (recoverOnStartup && !mission.recoveredOnStartup && sameTarget) interrupted.push(mission);
  }

  function recordCheckProgress(mission, progress) {
    const checkProgress = { ...progress, candidate: mission.candidate };
    if (mission.checkProgress && digest(mission.checkProgress) === digest(checkProgress)) return;
    mission.checkProgress = checkProgress;
    record(mission, 'Runtime', 'GitHub check progress changed', checkProgress);
  }

  async function execute(mission, controller, runState) {
    const resumed = mission.resumeRequested === true;
    const parkedChecks = mission.checkWait;
    const parkedReview = mission.reviewWait ?? parkedChecks;
    const savedReviewIdentity = mission.recovery?.reviewIdentity;
    const recheckSavedReview = Boolean(savedReviewIdentity && !runState?.currentReview);
    const autonomousRecovery = Boolean(mission.recovery) && !recheckSavedReview;
    const savedBlocker = mission.blocker ?? mission.events.findLast(event =>
      event.role === 'Runtime' && event.evidence?.during)?.evidence;
    const previousBlocker = savedBlocker && { ...savedBlocker, failure: historicalFailure(savedBlocker.failure) };
    const operatorRequest = resumed ? mission.pendingOperatorRequest : undefined;
    const productDecisions = recordedProductDecisions(mission);
    delete mission.resumeRequested;
    if (resumed) delete mission.blocker;
    const previousBudget = mission.providerRetryBudget ?? parkedChecks?.budget;
    delete mission.providerRetryBudget;
    if (parkedChecks) delete parkedChecks.budget;
    const runMs = Math.min(maxRunMs, previousBudget?.remainingMs ?? maxRunMs);
    const deadline = runState?.deadline ?? performance.now() + runMs;
    const deadlineTimer = runState ? null :
      setTimeout(() => controller.abort(new Error('Mission execution time limit reached')), runMs);
    deadlineTimer?.unref();
    const signal = controller.signal;
    const git = (directory, ...args) => runGit(signal, directory, ...args);
    const resources = runState ?? { deadline, modelCalls: previousBudget?.modelCalls ?? 0,
      failedAssessments: new Map(previousBudget?.failedAssessments) };
    let currentReview = resources.currentReview;
    delete resources.currentReview;
    let guidanceWorkspace;
    let loadedGuidance;
    let terminalDecision = false;
    function checkTime() {
      if (signal.aborted) throw signal.reason ?? new Error('Mission execution time limit reached');
    }
    function recheckReview(candidate) {
      if (mission.reviewRemediation?.originalCandidate === candidate) delete mission.reviewRemediation;
      mission.recovery = { reviewIdentity: { candidate, number: mission.pr.number } };
      mission.resumeRequested = true;
      phase(mission, 'recovering', 'Runtime', 'Rechecking GitHub after review feedback changed');
      return execute(mission, controller, resources);
    }
    async function refreshReview(candidate, expected) {
      let feedback;
      try {
        feedback = await remote.refreshReviewFeedback(mission.pr.number, mission.branch, candidate, { signal });
      } catch (error) {
        if (error.failure?.kind !== 'github-review-recheck-timeout') throw error;
        feedback = { feedbackUnavailable: true };
      }
      if (feedback.feedbackUnavailable) {
        const pull = await lookupMissionPull(mission, signal);
        if (pull.state === 'OPEN' && pull.headRefOid === candidate && pull.reviewDecision !== 'CHANGES_REQUESTED') return false;
        throw Object.assign(new Error('Could not verify that the GitHub review feedback is still current'), {
          failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
        });
      }
      return !feedback.changed && digest(feedback) === digest(expected);
    }
    async function refreshRemediation() {
      const review = mission.reviewRemediation;
      if (!review) return true;
      let published = review.publishedCandidate ?? review.originalCandidate;
      const known = review.feedback.revisions;
      async function confirmPublishedHead() {
        const pull = await lookupMissionPull(mission, signal);
        if (pull.state !== 'OPEN' || pull.headRefOid !== published && pull.headRefOid !== mission.addressedReview?.candidate) {
          throw Object.assign(new Error('The GitHub review refers to a pull request whose open head could not be verified'), {
            failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
          });
        }
        return pull;
      }
      async function readFeedback(metadataOnly) {
        let result;
        try {
          result = await remote.refreshReviewFeedback(mission.pr.number, mission.branch, published, { signal, metadataOnly });
        } catch (error) {
          if (error.failure?.kind !== 'github-review-recheck-timeout') throw error;
          result = { feedbackUnavailable: true };
        }
        if ((result.feedbackUnavailable || result.metadataIncomplete) &&
            (await confirmPublishedHead()).reviewDecision !== 'CHANGES_REQUESTED') return { changed: true };
        return result;
      }
      let feedback = await readFeedback(true);
      if (feedback.changed) {
        const pull = await confirmPublishedHead();
        if (pull.reviewDecision !== 'CHANGES_REQUESTED') {
          feedback = { changed: true };
        } else if (feedback.changed) {
          published = pull.headRefOid;
          review.publishedCandidate = published;
          feedback = await readFeedback(true);
          if (feedback.changed && (await confirmPublishedHead()).reviewDecision === 'CHANGES_REQUESTED') {
            throw Object.assign(new Error('The GitHub review changed again while confirming the published head'), {
              failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
            });
          }
        }
      }
      if (!feedback.changed && (feedback.feedbackUnavailable || feedback.metadataIncomplete || !Array.isArray(feedback.revisions))) {
        throw Object.assign(new Error('Could not verify that the GitHub review feedback is still current'), {
          failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
        });
      }
      if (matchesReviewRevisions(known, feedback) && digest(feedback.revisions) === digest(known)) return true;
      if (!feedback.changed) {
        feedback = await readFeedback(false);
        if (feedback.changed && (await confirmPublishedHead()).reviewDecision === 'CHANGES_REQUESTED') {
          return refreshRemediation();
        }
      }
      if (!feedback.changed) {
        const subset = matchesReviewRevisions(known, feedback);
        if (feedback.feedbackUnavailable || feedback.metadataIncomplete || feedback.feedbackOmitted ||
            !feedback.revisions?.length || (!subset && !hasReviewText(feedback))) {
          throw Object.assign(new Error('Could not verify the remaining GitHub review feedback'), {
            failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
          });
        }
        if (feedback.feedbackTruncated && !matchesReviewRevisions(review.sufficientReviewRevisions ?? [], feedback)) {
          const judgment = await ask('Mission Owner', `Decide if the current blocking review can be assessed from these excerpts.
Use the original mission objective and the available source links. Return {sufficient, reason} with a boolean and a reason.
Set sufficient false if omitted context could change the required work.`, {
            brief: mission.brief, reviewFeedback: reviewNotes(feedback)
          }, undefined, {
            validate: decision => typeof decision?.sufficient !== 'boolean' || !nonempty(decision.reason)
              ? 'The Mission Owner must assess whether the supplied review excerpts are sufficient' : undefined
          });
          record(mission, 'Mission Owner', 'Assessed updated GitHub review excerpts', judgment);
          const confirmed = await readFeedback(true);
          if (confirmed.feedbackUnavailable || confirmed.metadataIncomplete) {
            throw Object.assign(new Error('Could not confirm the GitHub review after assessing its excerpts'), {
              failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
            });
          }
          if (confirmed.changed || digest(confirmed.revisions ?? []) !== digest(feedback.revisions)) return refreshRemediation();
          if (!judgment.sufficient) {
            throw Object.assign(new Error(judgment.reason), {
              failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
            });
          }
          review.sufficientReviewRevisions = feedback.revisions;
        }
        review.feedback = reviewNotes(feedback);
        if (subset && mission.addressedReview?.candidate === mission.candidate) {
          mission.addressedReview.revisions = feedback.revisions;
        } else {
          delete mission.addressedReview;
        }
        record(mission, 'Runtime', subset ? 'Updated remediation to the remaining active review feedback' :
          'Preserved local work and refreshed the newly active GitHub review feedback', { candidate: mission.candidate });
        return subset;
      }
      const pull = await confirmPublishedHead();
      if (pull.reviewDecision === 'CHANGES_REQUESTED') return refreshRemediation();
      mission.retiredReview = { number: mission.pr.number, candidate: pull.headRefOid };
      delete mission.reviewRemediation;
      delete mission.addressedReview;
      currentReview = undefined;
      record(mission, 'Runtime', 'Retired superseded review feedback and kept the local work', { candidate: mission.candidate });
      return false;
    }
    async function attachPendingReview() {
      const pending = mission.pendingReview;
      if (!pending) return;
      const pull = await lookupMissionPull(mission, signal);
      if (pull.state !== 'OPEN' || pull.headRefOid !== pending.candidate ||
          (pull.number !== undefined && pull.number !== pending.number)) {
        throw Object.assign(new Error('The outstanding GitHub review is no longer attached to the expected open pull request'), {
          failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
        });
      }
      if (pull.reviewDecision === 'CHANGES_REQUESTED') {
        mission.reviewRemediation ??= { originalCandidate: pending.candidate, feedback: { revisions: [] } };
        await refreshRemediation();
      } else {
        mission.retiredReview = pending;
      }
      delete mission.pendingReview;
      save(mission);
    }
    function beforeModel() {
      checkTime();
      if (maxModelCalls !== undefined && resources.modelCalls >= maxModelCalls) throw new Error('Mission model call limit reached');
      resources.modelCalls++;
    }
    function parkForProvider(failure) {
      const retryAt = providerRetryTime(failure);
      const remainingMs = Math.floor(deadline - performance.now());
      const delays = mission.providerCooldowns ?? 0;
      if (!signal.aborted && !terminalDecision && retryAt !== undefined &&
          delays < providerCooldownLimit && remainingMs > 0 &&
          (maxModelCalls === undefined || resources.modelCalls < maxModelCalls)) {
        mission.providerCooldowns = delays + 1;
        mission.providerRetryAt = new Date(retryAt).toISOString();
        mission.providerRetryBudget = { remainingMs, modelCalls: resources.modelCalls, failedAssessments: [...resources.failedAssessments] };
        mission.resumeRequested = Boolean(mission.plan);
        mission.queueOrder = queueOrder = Math.max(Date.now(), queueOrder + 1);
        phase(mission, 'queued', 'Runtime', 'Waiting for the provider rate limit to reset', { retryAt: mission.providerRetryAt });
        waitingMissions.set(mission.id, mission);
        return true;
      }
      return false;
    }
    async function ask(role, instructions, input, directory, { readOnly, validate, modelOverride } = {}) {
      checkTime();
      const authority = role === 'Engineering'
        ? 'Engineering may edit tracked source and tests within the brief, including during remediation. QA restrictions apply only to QA.'
        : role === 'Mission Owner'
          ? 'Engineering retains authority to edit tracked files within the brief. QA-only restrictions and statements in prior reports do not change Engineering authority.'
          : '';
      const executionId = randomUUID();
      mission.activeAgent = role;
      save(mission);
      try {
        const revision = mission.integratedBase ?? mission.original;
        if (guidanceWorkspace && loadedGuidance?.revision !== revision) {
          loadedGuidance = await repositoryGuidance(git, guidanceWorkspace, revision);
          if (loadedGuidance.content || loadedGuidance.oversized) {
            record(mission, 'Runtime', 'Loaded repository guidance', {
              revision, path: 'AGENTS.md', includedInPrompt: Boolean(loadedGuidance.content)
            });
          }
        }
        const guidance = loadedGuidance ?? input.repositoryGuidance;
        const prompt = [authority, instructions, engineeringDefaults[role], revision && publicationGuidance,
          guidance && repositoryGuidanceInstructions]
          .filter(Boolean).join('\n');
        const result = await agent(role, prompt, guidance ? { ...input, repositoryGuidance: guidance } : input, {
          directory, readOnly, beforeModel, signal, validate, modelOverride,
          record: (message, evidence) => record(mission, role, message, evidence, executionId)
        });
        checkTime();
        const issue = validate?.(result);
        if (issue) throw Object.assign(new Error(issue), { failure: { kind: 'structured-response' } });
        return result;
      } catch (error) {
        error.failure = { kind: role === 'QA' ? 'qa-execution' : 'agent-execution', ...error.failure, role, executionId };
        throw error;
      } finally {
        delete mission.activeAgent;
        if (!closing) save(mission);
      }
    }
    const directory = join(data, mission.id);
    async function checkout(name) {
      mkdirSync(directory, { recursive: true });
      const workspace = join(directory, name);
      await cloneBranch(runGit, signal, directory, workspace, remote.remote, base);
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
            if (!validBrief(value)) {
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
            repository, commit, messages: mission.messages, repositoryGuidance: await repositoryGuidance(git, workspace, commit)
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
      if (!mission.plan && mission.status !== 'planning') phase(mission, 'planning', 'Mission Owner', 'Planning delivery');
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
      guidanceWorkspace = engineering;
      save(mission);
      if (!mission.plan) {
        const plan = await ask('Mission Owner', `Plan this mission and commission Engineering and independent QA.
Describe the delivery approach and what QA should challenge. Return {engineering, assurance} as strings.
${modelGuidance}
Optionally include engineeringModel or qaModel and a modelReason when assigning an alternative.`, {
          brief, modelPolicy
        }, undefined, {
          validate: value => {
            if (!nonempty(value?.engineering) || !nonempty(value.assurance)) {
              return 'Mission Owner returned an incomplete delivery plan';
            }
            return validateModel('Engineering', value.engineeringModel, value.modelReason) ??
              validateModel('QA', value.qaModel, value.modelReason);
          }
        });
        mission.plan = plan;
        save(mission);
      }
      function evidenceApplies() {
        const briefId = digest(mission.brief);
        return mission.assurance?.passed && [mission.assurance, mission.acceptance].every(evidence =>
          evidence?.briefId === briefId && evidence.candidate === mission.candidate);
      }
      function requireEvidence() {
        if (!evidenceApplies()) throw new Error('Candidate or brief has no applicable approval and independent QA evidence');
      }
      async function finishDelivery() {
        phase(mission, 'deployment', 'Runtime', 'GitHub confirmed merge', { commit: mission.mergeCommit });
        if (remote.lookupDeployment) {
          mission.deployment = {
            state: 'pending', environment: remote.deploymentEnvironment,
            until: new Date(Date.now() + (remote.deploymentWaitMs ?? maxRunMs)).toISOString()
          };
          phase(mission, 'delivered', 'Runtime', 'Waiting for GitHub deployment', { commit: mission.mergeCommit, ...mission.deployment });
          scheduleDeploymentPoll(mission);
          return;
        }
        try {
          mission.deployment = await remote.deployment(mission.mergeCommit, { signal });
        } catch (error) {
          if (signal.reason === stopping) throw stopping;
          mission.deployment = { state: 'unconfirmed', reason: error.message };
        }
        phase(mission, 'delivered', 'Runtime', 'Delivery merged. Deployment outcome recorded separately.', mission.deployment);
      }
      async function reconcileMerge() {
        if (!mission.pr?.number || !remote.lookup) return false;
        const existing = await lookupMissionPull(mission, signal);
        if (existing.state !== 'MERGED') {
          delete mission.mergePending;
          save(mission);
          return existing.state === 'OPEN' && existing.headRefOid === mission.candidate &&
            existing.reviewDecision === 'CHANGES_REQUESTED' ? 'review-changed' : false;
        }
        if (existing.headRefOid !== mission.candidate || existing.headRefName !== mission.branch ||
            existing.baseRefName !== base || existing.isCrossRepository || !existing.mergeCommit?.oid) {
          throw new Error('Merged PR does not match the verified candidate and base');
        }
        mission.mergeCommit = existing.mergeCommit.oid;
        delete mission.mergePending;
        record(mission, 'Runtime', 'Reconciled the merge with GitHub', { commit: mission.mergeCommit });
        return true;
      }
      if (resumed && (mission.mergeCommit || mission.mergePending ||
          !recheckSavedReview && previousBlocker?.during === 'merge')) {
        requireEvidence();
        const outcome = mission.mergeCommit || await reconcileMerge();
        if (outcome === 'review-changed') return await recheckReview(mission.candidate);
        if (outcome) {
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
      async function integrateTarget({ markAdvance = false } = {}) {
        function advance(state) {
          if (markAdvance) mission.targetAdvance = { revision: targetTip, state };
        }
        if (mergeInProgress()) {
          const paths = await conflictPaths();
          const conflicts = paths.length ? paths : mission.events.findLast(event =>
            event.message === 'Target integration needs conflict resolution')?.evidence.paths ?? [];
          if (markAdvance && (mission.targetAdvance?.revision !== targetTip || mission.targetAdvance.state !== 'conflict')) {
            advance('conflict');
            record(mission, 'Runtime', 'Target integration needs conflict resolution', { target: targetTip, paths: conflicts });
          }
          return conflicts;
        }
        const head = await git(engineering, 'rev-parse', 'HEAD');
        if (await git(engineering, 'merge-base', head, targetTip) !== targetTip) {
          try {
            await git(engineering, ...commitOptions, 'merge', '--no-edit', '--', targetTip);
          } catch (error) {
            const paths = await conflictPaths();
            if (!mergeInProgress() || !paths.length) throw error;
            advance('conflict');
            record(mission, 'Runtime', 'Target integration needs conflict resolution', { target: targetTip, paths });
            return paths;
          }
        }
        if (targetTip !== currentBase()) {
          const head = await git(engineering, 'rev-parse', 'HEAD');
          mission.integratedBase = targetTip;
          advance('integrated');
          record(mission, 'Runtime', 'Integrated current target branch', { base, target: targetTip, head });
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
        const conflicts = await integrateTarget({ markAdvance: true });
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
      let assessmentFailure = mission.events.findLast(event => assessmentEvents.has(event.message));
      assessmentFailure = assessmentFailure?.message === 'Independent assessment failed to complete'
        ? assessmentFailure.evidence : undefined;
      let productGuidance = mission.events.findLast(event => event.message === 'Recorded product guidance')?.evidence?.guidance;
      const history = mission.events.filter(event => event.message === 'Reported delivery outcome').slice(-6).map(event => event.evidence);
      let attempt = mission.deliveryAttempt ?? mission.events.filter(event => event.message === 'Reported delivery outcome').length;
      let assessedThisRun = false;
      let reusePublishedCandidate = false;
      let reuseVerifiedCandidate = false;
      const ciOnlyRecovery = autonomousRecovery && mission.recovery?.focus === 'ci';
      let lastReviewRepair;
      let reviewRepairPasses = 0;
      const failedAssessments = () => resources.failedAssessments.get(mission.candidate) ?? 0;
      function noteAssessment(passed) {
        if (passed) resources.failedAssessments.delete(mission.candidate);
        else resources.failedAssessments.set(mission.candidate, failedAssessments() + 1);
      }

      async function decide(previousAction, recovery) {
        phase(mission, 'evaluation', 'Mission Owner', 'Evaluating the delivery evidence');
        const decision = await ask('Mission Owner', `Decide the next action from the brief and the available evidence.
A QA pass is one input. Continue if work remains or the evidence is insufficient, including any material gaps.
Choose "engineering" for outstanding implementation or engineering checks, "assurance" for another
independent assessment on the same candidate, or "product" for consequential product guidance.
An incomplete or malformed QA report is an execution failure, not a defect in the candidate.
Request fresh independent assurance on the same candidate unless separate evidence warrants Engineering work.
Choose "ready" only when the brief is satisfied and the current candidate has a passing
independent assessment. When reviewFeedback is available, readiness also requires independent evidence
that the candidate addresses the active review notes. Choose "blocked" when no useful action remains within delegated authority.
On resume, use the preserved work and blocker to choose the next useful action. An unfinished checkout or
target integration conflict must be reviewed by Engineering before it can become a candidate.
Consider the operator's request to resume within the original brief and acceptance criteria.
If current CI evidence identifies a defect in the candidate, commission Engineering to address it.
If failedAssessments is at the retry limit, another assessment of the same candidate cannot run.
Choose Engineering for a concrete remedy, Product Owner for a product decision, or report the blocker.
Return {action, summary} with the reason and concrete guidance for any follow-up.
${modelGuidance}
For an engineering or assurance action, you may optionally include {model, modelReason}.`, {
          brief, modelPolicy, implementation, assurance: mission.assurance, assessmentFailure, productGuidance, productDecisions,
          previousAction, history, recovery, failedAssessments: failedAssessments(), failedAssessmentLimit,
          reviewFeedback: ciOnlyRecovery ? undefined : mission.reviewRemediation?.feedback,
          resources: {
            modelCallsRemaining: maxModelCalls === undefined ? null : maxModelCalls - resources.modelCalls,
            modelCallsUsed: resources.modelCalls,
            secondsRemaining: Math.max(0, Math.floor((deadline - performance.now()) / 1000))
          }
        }, undefined, {
          validate: value => nonempty(value?.summary) &&
            ['ready', 'engineering', 'assurance', 'product', 'blocked'].includes(value.action)
            ? validateModel(roleForAction(value.action), value.model, value.modelReason)
            : 'Mission Owner returned an incomplete outcome'
        });
        const evidence = { ...decision, attempt };
        record(mission, 'Mission Owner', 'Reported delivery outcome', evidence);
        history.push(evidence);
        if (history.length > 6) history.shift();
        return decision;
      }

      let outcome = { action: 'engineering', summary: plan.engineering,
        model: plan.engineeringModel, modelReason: plan.modelReason };
      let recovery;
      if (resumed) {
        const savedHead = await git(engineering, 'rev-parse', 'HEAD');
        const dirty = Boolean(await git(engineering, 'status', '--porcelain'));
        const hadPendingWork = dirty || !mission.candidate || mission.candidate !== savedHead || mergeInProgress();
        const confirmedReplacement = await confirmPublicationReview();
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
          recovery = { previousBlocker, candidate: savedHead, unfinished: hadPendingWork, operatorRequest,
            targetUnavailable: true, reconciliationFailure: error.message, conflicts: [] };
          record(mission, 'Runtime', 'Target reconciliation deferred during autonomous recovery',
            { cause: error.message, candidate: savedHead });
          const decision = mission.recovery;
          delete mission.recovery;
          outcome = { ...decision, action: decision.action === 'retry' ? 'engineering' : decision.action, summary: decision.guidance };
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
        const baseBeforeIntegration = currentBase();
        const conflicts = targetTip && !deferTargetReconciliation
          ? await integrateTarget({ markAdvance: autonomousRecovery || recheckSavedReview || Boolean(parkedReview) }) : [];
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
          recovery = { previousBlocker, candidate, unfinished, target: targetTip, conflicts, operatorRequest };
          if (!autonomousRecovery && !mission.recoveredOnStartup && !unfinished && mission.pr?.number &&
              remote.failedCheckDetails) {
            try {
              const pull = await lookupMissionPull(mission, signal);
              if (pull.headRefOid === candidate) {
                const checks = await remote.failedCheckDetails(pull.statusCheckRollup, { signal });
                if (checks.length) {
                  recovery.failedChecks = checks;
                  record(mission, 'Runtime', 'Collected failed GitHub check evidence for the preserved candidate', { checks });
                }
              }
            } catch {
              signal.throwIfAborted();
              record(mission, 'Runtime', 'Could not refresh GitHub check evidence for the preserved candidate');
            }
          }
          const exactVerifiedCandidate = !autonomousRecovery && !operatorRequest && !unfinished &&
            baseBeforeIntegration === currentBase() && targetTip === currentBase() && evidenceApplies();
          const sameReview = recheckSavedReview && savedReviewIdentity.candidate === candidate &&
            savedReviewIdentity.number === mission.pr?.number;
          const sameParkedReview = parkedReview?.candidate === candidate && parkedReview?.number === mission.pr?.number;
          reusePublishedCandidate = exactVerifiedCandidate && Boolean(mission.pr?.number) &&
            (sameReview || sameParkedReview || (previousBlocker?.during === 'ci' &&
              (mission.recoveredOnStartup === true || previousBlocker.failure?.kind === 'github-review-changes')) ||
              ['github-target-protection-required', 'github-actions-billing'].includes(previousBlocker?.failure?.kind) ||
              confirmedReplacement === candidate);
          reuseVerifiedCandidate = exactVerifiedCandidate && !mission.pr?.number &&
            ['queued', 'evaluation', 'publication'].includes(previousBlocker?.during) &&
            previousBlocker?.failure?.kind === 'github-git-authentication';
          if (reusePublishedCandidate || reuseVerifiedCandidate) {
            // Keep the exact verification evidence when continuing at publication or CI.
            outcome = history.findLast(item => item?.action === 'ready') ??
              { action: 'ready', summary: 'Continuing previously verified delivery.' };
            assessedThisRun = true;
          } else {
            if (recheckSavedReview || parkedReview) {
              const { candidate, number } = recheckSavedReview ? savedReviewIdentity : parkedReview;
              mission.pendingReview ??= { candidate, number };
            }
            if (!ciOnlyRecovery) await attachPendingReview();
            outcome = autonomousRecovery && mission.recovery
              ? { ...mission.recovery, action: mission.recovery.action === 'retry' ? 'engineering' : mission.recovery.action,
                  summary: mission.recovery.guidance }
              : await decide('resume', recovery);
          }
          if (!sameReview || !reusePublishedCandidate) {
            delete mission.recovery;
          }
        }
        if (unfinished && ['ready', 'assurance'].includes(outcome.action)) {
          outcome = { action: 'engineering', summary: `Review and capture the preserved work before QA. ${outcome.summary}` };
        }
      }
      for (;;) {
        checkTime();
        if (mission.targetAdvance?.state === 'pending') {
          if (reusePublishedCandidate && parkedReview) {
            const { candidate, number } = parkedReview;
            mission.pendingReview ??= { candidate, number };
          }
          reusePublishedCandidate = false;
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
          const priorReview = mission.reviewRemediation?.feedback.revisions;
          if (!ciOnlyRecovery && priorReview) {
            await refreshRemediation();
            if (digest(priorReview) !== digest(mission.reviewRemediation?.feedback.revisions ?? [])) {
              outcome = { action: 'assurance', summary: 'Reassess preserved work after the active GitHub review changed.' };
              continue;
            }
          }
          mission.blocker = { during: mission.status, reason: outcome.summary };
          phase(mission, 'blocked', 'Mission Owner', outcome.summary, mission.blocker);
          return;
        }
        if (outcome.action === 'ready') {
          if (resumed && !assessedThisRun) {
            outcome = { action: 'assurance', summary: 'Independently verify the preserved candidate for renewed delivery.' };
          } else {
            if (!reusePublishedCandidate && !ciOnlyRecovery && mission.assurance?.passed &&
                hasReviewText(mission.reviewRemediation?.feedback) && !mission.assurance.reviewAddressed) {
              await refreshRemediation();
              const outstanding = mission.reviewRemediation;
              if (outstanding) {
                const revisions = outstanding.feedback.revisions;
                const evidenceChanged = digest(revisions) !== digest(mission.assurance.reviewRevisions ?? []);
                if (evidenceChanged) {
                  outcome = { action: 'assurance', summary: 'Reassess the remaining active GitHub review notes.' };
                  continue;
                }
                outcome = { action: 'engineering', summary: 'Use independent QA findings to address remaining GitHub review notes.' };
                continue;
              }
            }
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
        if (currentReview && !await refreshReview(currentReview.candidate, currentReview.feedback)) {
          return await recheckReview(currentReview.candidate);
        }
        if (!ciOnlyRecovery && !currentReview && ['engineering', 'product'].includes(action) && mission.reviewRemediation) {
          const reviewBeforeRefresh = digest(mission.reviewRemediation.feedback.revisions);
          await refreshRemediation();
          if (reviewBeforeRefresh !== digest(mission.reviewRemediation?.feedback.revisions ?? [])) {
            outcome = previousAssurance?.reviewAddressed === false ?
              { action: 'assurance', summary: 'Reassess preserved work before acting on the changed GitHub review.' } :
              await decide('review-updated', recovery);
            continue;
          }
        }
        if (action === 'engineering') {
          const activeReview = ciOnlyRecovery ? undefined : mission.reviewRemediation;
          if (activeReview) {
            const repair = digest([mission.candidate, activeReview.feedback.revisions]);
            if (previousAssurance?.reviewAddressed === false &&
                digest(previousAssurance.reviewRevisions ?? []) === digest(activeReview.feedback.revisions) &&
                (lastReviewRepair === repair || reviewRepairPasses >= 3)) throw reviewNoProgress(activeReview.feedback);
            lastReviewRepair = repair;
            reviewRepairPasses++;
          }
          const selected = assignment('Engineering', action === outcome.action ? outcome.model : undefined, outcome.modelReason);
          phase(mission, 'implementation', 'Mission Owner',
            attempt === 1 ? 'Commissioned Engineering' : 'Commissioned Engineering follow-up',
            { attempt, guidance, previousAssurance, ...selected });
          implementation = await ask('Engineering', `Work on the brief in /work and run appropriate checks.
For follow-up work, inspect the existing candidate and address the guidance. Change files only
when needed. If target integration has conflicts, inspect the paths in recovery and use Git
diff and index stages to understand both sides. Edit or remove the conflicted files to
preserve the intent of the mission and the target changes. The runtime stages and commits
the resolution. Decide how best to verify the changes. Report any important behavior you could
not verify and why. Return {summary, verification, gaps}. The first two are strings and gaps
is an array of strings about material unverified behavior. Use an empty array when there are no such gaps.`, {
            brief, guidance, previousAssurance, previousImplementation: implementation, recovery, productGuidance, productDecisions,
            reviewFeedback: activeReview?.feedback,
            findings: { previousAssurance, recovery }
          }, engineering, {
            modelOverride: selected.model,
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
          currentReview = undefined;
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
Use the human's recorded direction when it already answers the decision. Return {guidance} for a decision within
delegated authority, or {question} with one focused question when consequential ambiguity requires the human.
This consultation does not revise the brief or accept the candidate.`, {
            brief, guidance, implementation, assurance: mission.assurance, assessmentFailure, productGuidance, productDecisions
          }, undefined, {
            validate: value => nonempty(value?.guidance) !== nonempty(value?.question) ? undefined :
              'Product Owner must supply guidance or one question'
          });
          if (nonempty(advice.question)) {
            mission.productQuestion = advice.question.trim();
            mission.productQuestionId = randomUUID();
            mission.messages.push({ role: 'Product Owner', text: mission.productQuestion });
            phase(mission, 'clarification', 'Product Owner', mission.productQuestion);
            return;
          }
          productGuidance = advice.guidance;
          record(mission, 'Product Owner', 'Recorded product guidance', { attempt, guidance: productGuidance });
        } else {
          if (failedAssessments() >= failedAssessmentLimit) {
            const latest = mission.events.findLast(event => event.role === 'QA' &&
              assessmentEvents.has(event.message) && event.evidence?.candidate === mission.candidate);
            const executionFailure = latest?.message === 'Independent assessment failed to complete';
            throw Object.assign(new Error('Independent QA could not verify the same candidate after three attempts.'), {
              failure: { kind: 'assurance-no-progress', candidate: mission.candidate,
                failedAssessments: failedAssessments(), gaps: latest?.evidence.gaps, findings: latest?.evidence.findings,
                assessmentFailure: executionFailure ? latest.evidence : undefined }
            });
          }
          const qa = join(directory, `qa-${randomUUID()}`);
          await git(directory, 'clone', '--no-local', '--no-tags', '--', engineering, qa);
          await git(qa, 'checkout', '--detach', mission.candidate);
          await git(qa, 'remote', 'remove', 'origin');
          const priorAssurance = mission.assurance;
          const priorAssessmentFailure = assessmentFailure;
          delete mission.assurance;
          assessmentFailure = undefined;
          assessedThisRun = true;
          const reviewCurrent = ciOnlyRecovery || await refreshRemediation();
          const focus = !reviewCurrent ? 'Verify the preserved candidate against the original brief.' :
            attempt === 1 ? plan.assurance : guidance;
          const activeFeedback = mission.reviewRemediation?.feedback;
          const reviewFeedback = !ciOnlyRecovery && hasReviewText(activeFeedback) ? activeFeedback : undefined;
          const evidence = {
            implementation,
            priorAssurance,
            assessmentFailure: priorAssessmentFailure,
            recovery,
            previousAction: action
          };
          const selected = assignment('QA',
            action === 'assurance' ? outcome.model : attempt === 1 ? plan.qaModel : undefined,
            action === 'assurance' ? outcome.modelReason : plan.modelReason);
          phase(mission, 'assurance', 'Mission Owner', 'Commissioned independent QA', {
            attempt, candidate: mission.candidate, guidance: focus, ...selected
          });
          try {
            const assessment = await ask('QA', `Independently evaluate this exact candidate in /work against the brief.
Inspect relevant changes and run your own checks. Consider the requested focus and reach your own conclusion.
Do not edit tracked source files. Decide whether important user-facing behavior needs browser verification.
Return one concise JSON object {passed, findings, verification, gaps}. Summarize evidence; omit raw transcripts. Use a boolean and two strings, followed by an array
of strings identifying material behavior you could not verify and why. Use an empty array when
there are no material gaps. A lack of observed defects does not establish readiness. Only pass
when the evidence supports readiness, including coverage of material behavior.
When reviewFeedback is supplied, include reviewAddressed as a boolean and set it true only after checking that
the candidate addresses the applicable review notes.`, {
              brief, original: currentBase(), candidate: mission.candidate, guidance: focus, findings: evidence,
              productGuidance, productDecisions, reviewFeedback
            }, qa, {
              modelOverride: selected.model,
              validate: value => typeof value?.passed === 'boolean' && nonempty(value.findings) &&
                nonempty(value.verification) && strings(value.gaps) &&
                (!reviewFeedback || typeof value.reviewAddressed === 'boolean')
                ? undefined : 'QA returned an incomplete assessment'
            });
            if (await git(qa, 'status', '--porcelain', '--untracked-files=no')) {
              throw new Error('QA did not assess the unchanged candidate');
            }
            mission.assurance = {
              briefId: mission.briefId, candidate: mission.candidate,
              passed: assessment.passed && assessment.gaps.length === 0, reportedPassed: assessment.passed,
              findings: assessment.findings, verification: assessment.verification, gaps: assessment.gaps,
              ...(reviewFeedback && { reviewAddressed: assessment.reviewAddressed, reviewRevisions: reviewFeedback.revisions })
            };
            noteAssessment(mission.assurance.passed);
            currentReview = undefined;
            record(mission, 'QA', assessment.gaps.length
              ? 'Independent QA reported material verification gaps'
              : 'Independent assessment recorded', mission.assurance);
          } catch (error) {
            if (stopRecovery(error.failure)) throw error;
            assessmentFailure = { kind: 'qa-execution', ...error.failure,
              briefId: mission.briefId, candidate: mission.candidate, reason: error.message
            };
            noteAssessment(false);
            record(mission, 'QA', 'Independent assessment failed to complete', assessmentFailure);
          }
        }

        outcome = await decide(action, recovery);
      }
      function reviewNoProgress(feedback) {
        return Object.assign(new Error('The verified candidate does not address the outstanding GitHub review'), {
          failure: { kind: 'github-review-remediation-no-progress', url: mission.pr?.url, ...feedback }
        });
      }
      function assuranceCoversReview() {
        const review = mission.reviewRemediation;
        return !hasReviewText(review?.feedback) || mission.assurance?.reviewAddressed &&
          matchesReviewRevisions(mission.assurance.reviewRevisions ?? [], review.feedback);
      }
      async function obtainAcceptance() {
        const acceptance = await ask('Product Owner', `Make the final product decision using the brief and pod evidence.
Accept only when the brief is satisfied. Return {accepted, reason} as a boolean and a string.`, {
          brief, outcome, assurance: mission.assurance, productDecisions
        }, undefined, {
          validate: value => typeof value?.accepted === 'boolean' && nonempty(value.reason)
            ? undefined : 'Product Owner returned an incomplete acceptance decision'
        });
        if (!acceptance.accepted) throw new Error(acceptance.reason);
        mission.acceptance = { briefId: mission.briefId, candidate: mission.candidate, reason: acceptance.reason };
        record(mission, 'Product Owner', 'Accepted the candidate', mission.acceptance);
      }
      let releasePublication;
      if (!reusePublishedCandidate) {
        await attachPendingReview();
        await refreshRemediation();
        if (!assuranceCoversReview() && (mission.assurance?.reviewAddressed !== false ||
            digest(mission.assurance.reviewRevisions ?? []) !== digest(mission.reviewRemediation.feedback.revisions))) {
          return await continueWithAssurance('Independently assess the candidate against the updated GitHub review.');
        }
      }
      if (mission.reviewRemediation && !reusePublishedCandidate) {
        const { originalCandidate, feedback } = mission.reviewRemediation;
        if (hasReviewText(feedback) && (mission.candidate === originalCandidate || !mission.assurance.reviewAddressed)) {
          if (mission.candidate === originalCandidate && !await refreshReview(originalCandidate, feedback)) {
            return await recheckReview(originalCandidate);
          }
          throw reviewNoProgress(feedback);
        }
        if (feedback.metadataIncomplete || feedback.feedbackOmitted || !feedback.revisions?.length) {
          throw Object.assign(new Error('Could not verify the complete set of blocking GitHub review notes'), {
            failure: { kind: 'github-review-feedback-unavailable', url: mission.pr?.url, ...feedback }
          });
        }
        mission.addressedReview = { candidate: mission.candidate, revisions: feedback.revisions };
        save(mission);
      }
      if (!reusePublishedCandidate && !reuseVerifiedCandidate) await obtainAcceptance();
      requireEvidence();
      async function requireCurrentBase() {
        const latest = await git(engineering, 'ls-remote', '--exit-code', remote.remote, `refs/heads/${base}`);
        if (mission.targetCheckBlocked) {
          delete mission.targetCheckBlocked;
          record(mission, 'Runtime', 'Confirmed the target branch is reachable again');
        }
        return latest.split(/\s/)[0] === currentBase();
      }
      async function continueWithAssurance(guidance) {
        if (remote.lookup && ['ci', 'merge'].includes(mission.status) && mission.pr?.number) {
          mission.pendingReview ??= { candidate: mission.candidate, number: mission.pr.number };
        }
        mission.recovery = { action: 'assurance', guidance };
        mission.resumeRequested = true;
        phase(mission, 'recovering', 'Runtime', guidance);
        releasePublication?.();
        releasePublication = undefined;
        return execute(mission, controller, resources);
      }
      async function publicationReviewSnapshot(published) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const snapshot = await remote.refreshReviewFeedback(mission.pr.number, mission.branch, published,
              { signal, timeoutMs: 20_000, metadataOnly: true });
            if (!snapshot.feedbackUnavailable && !snapshot.metadataIncomplete) {
              return await requireCurrentBase() ? snapshot : { targetChanged: true };
            }
          } catch (error) {
            checkTime();
            if (error.failure?.kind !== 'github-review-recheck-timeout') throw error;
          }
          const pull = await lookupMissionPull(mission, AbortSignal.any([signal, AbortSignal.timeout(4000)]));
          if (pull.state === 'OPEN' && pull.headRefOid === published && pull.reviewDecision !== 'CHANGES_REQUESTED') {
            return { changed: true };
          }
          if (attempt === 0) {
            releasePublication();
            releasePublication = undefined;
            await delay(300, undefined, { signal });
            releasePublication = await acquirePublication(signal);
            if (!await requireCurrentBase()) return { targetChanged: true };
          }
        }
        throw Object.assign(new Error('Could not verify GitHub review feedback before publication'), {
          failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
        });
      }
      async function publicationComments(expected) {
        try {
          const snapshot = await remote.publicationComments(mission.pr.number, mission.branch, expected, { signal });
          if (snapshot) return snapshot;
        } catch { signal.throwIfAborted(); }
        throw Object.assign(new Error('Could not verify review comments across GitHub publication'), {
          failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
        });
      }
      async function confirmPublicationReview({ pushed = false } = {}) {
        const checkpoint = mission.publicationReviewCheckpoint;
        if (!checkpoint) return;
        const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
        let pull;
        try {
          pull = await lookupMissionPull(mission, lookupSignal);
          if (!pushed && pull.state === 'OPEN' && pull.headRefOid === checkpoint.original) {
            const refs = await runGit(lookupSignal, engineering, 'ls-remote', '--exit-code', '--', remote.remote,
              `refs/heads/${mission.branch}`);
            const head = refs.split(/\s/)[0];
            if (head !== checkpoint.original && head !== checkpoint.replacement) {
              throw new Error('The remote branch changed while confirming publication');
            }
            pushed = head === checkpoint.replacement;
          }
          for (let attempt = 0; pushed && pull.state === 'OPEN' && pull.headRefOid === checkpoint.original && attempt < 3; attempt++) {
            await delay(200 * 2 ** attempt, undefined, { signal: lookupSignal });
            pull = await lookupMissionPull(mission, lookupSignal);
          }
        } catch {
          signal.throwIfAborted();
          throw Object.assign(new Error('Could not confirm the PR head for the publication review scan'), {
            failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
          });
        }
        if (pull.state !== 'OPEN' || ![checkpoint.original, checkpoint.replacement].includes(pull.headRefOid)) {
          throw Object.assign(new Error('The linked PR changed while confirming published review comments'), {
            failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
          });
        }
        if (pushed && pull.headRefOid !== checkpoint.replacement) {
          throw Object.assign(new Error('GitHub has not confirmed the replacement PR head for the review scan'), {
            failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
          });
        }
        if (pull.headRefOid === checkpoint.replacement) {
          const { comments, reviewers, approvals = [] } = await publicationComments(checkpoint.replacement);
          const known = new Set([...checkpoint.comments, ...(checkpoint.acknowledged ?? [])]);
          const priorOutdated = new Set(checkpoint.outdated);
          const added = comments.filter(comment => comment.outdated && !comment.resolved &&
            !priorOutdated.has(comment.threadId) && !known.has(comment.revision ?? comment.id) &&
            !approvals.includes(comment.reviewer) &&
            (comment.state !== 'APPROVED' || reviewers.includes(comment.reviewer) && !checkpoint.reviewers.includes(comment.reviewer)) &&
            (reviewers.includes(comment.reviewer) || checkpoint.blockingReviewIds?.includes(comment.reviewId) ||
              (comment.state === 'CHANGES_REQUESTED' && checkpoint.reviewers.includes(comment.reviewer))));
          if (added.length) {
            const batch = added.slice(0, 8);
            throw Object.assign(new Error('New GitHub review comments became outdated during publication and require assessment'), {
              failure: { kind: 'github-publication-review-race', url: mission.pr.url,
                revisions: batch.map(comment => comment.revision ?? comment.id),
                comments: batch.map(({ path, url }) => ({ path, url })) }
            });
          }
        }
        if (pull.headRefOid === checkpoint.replacement) {
          if (mission.retiredReview) mission.retiredReview.candidate = checkpoint.replacement;
          if (mission.reviewRemediation) mission.reviewRemediation.publishedCandidate = checkpoint.replacement;
        }
        delete mission.publicationReviewCheckpoint;
        save(mission);
        if (pull.headRefOid === checkpoint.replacement) return pull.headRefOid;
      }
      try {
        if (reusePublishedCandidate) {
          delete mission.recovery;
          delete mission.reviewWait;
          delete mission.checkWait;
          phase(mission, 'ci', 'Runtime', 'Rechecking GitHub CI for the verified PR', { url: mission.pr.url });
        } else {
          delete mission.reviewWait;
          delete mission.checkWait;
          releasePublication = await acquirePublication(signal);
          if (!await requireCurrentBase() && !await reconcileCandidateForPublication()) {
            return await continueWithAssurance('Verify the reconciled candidate. Engineering must resolve any unfinished integration first.');
          }
          if (await git(engineering, 'rev-parse', `${mission.candidate}^{tree}`) ===
              await git(engineering, 'rev-parse', `${currentBase()}^{tree}`)) {
            phase(mission, 'satisfied', 'Runtime', 'Verified that the configured base already satisfies the brief');
            return;
          }
          let checkedPublishedHead;
          let verifiedReviewRevisions = [];
          if (!mission.pr?.number && resumed && remote.findMissionPull) {
            const linked = await remote.findMissionPull(mission.branch, { signal });
            if (linked) {
              mission.pr = linked;
              save(mission);
            }
          }
          if (mission.reviewRemediation) {
            const review = mission.reviewRemediation;
            const published = review.publishedCandidate ?? review.originalCandidate;
            const snapshot = await publicationReviewSnapshot(published);
            if (snapshot.targetChanged) {
              mission.pendingReview ??= { candidate: published, number: mission.pr.number };
              return await continueWithAssurance('Verify the candidate again after the target advanced during the review scan.');
            }
            if (snapshot.changed || digest(snapshot.revisions ?? []) !== digest(review.feedback.revisions)) {
              return await continueWithAssurance('Recheck GitHub review feedback before publishing the verified candidate.');
            }
            checkedPublishedHead = published;
            verifiedReviewRevisions = snapshot.revisions;
          } else if (mission.pr?.number && remote.lookup) {
            const retired = mission.retiredReview;
            const pull = await lookupMissionPull(mission, AbortSignal.any([signal, AbortSignal.timeout(4000)]));
            if (pull.state !== 'OPEN' || (pull.number !== undefined && pull.number !== mission.pr.number) ||
                (retired && pull.headRefOid !== retired.candidate && pull.headRefOid !== mission.candidate)) {
              throw Object.assign(new Error('The linked pull request no longer matches the expected open head'), {
                failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
              });
            }
            if (pull.reviewDecision === 'CHANGES_REQUESTED') {
              mission.pendingReview = { number: mission.pr.number, candidate: pull.headRefOid };
              return await continueWithAssurance('Assess newly active GitHub feedback before publishing the candidate.');
            }
            checkedPublishedHead = pull.headRefOid;
            if (!checkedPublishedHead) throw new Error('GitHub did not return the linked pull request head');
          }
          const ref = `refs/heads/${mission.branch}`;
          const lease = [];
          if (checkedPublishedHead) {
            if (!/^[a-f0-9]{40}$/i.test(checkedPublishedHead)) throw new Error('Invalid verified pull request head');
            // Verify ancestry before pinning the ref so the conditional push stays fast-forward.
            await git(engineering, 'merge-base', '--is-ancestor', checkedPublishedHead, mission.candidate);
            lease.push(`--force-with-lease=${ref}:${checkedPublishedHead}`);
            if (checkedPublishedHead !== mission.candidate && remote.publicationComments) {
              const { comments, reviewers, reviewRevisions = [], blockingReviewIds = [] } = await publicationComments(checkedPublishedHead);
              const confirmed = new Set(verifiedReviewRevisions);
              if (reviewRevisions.some(revision => !confirmed.has(revision)) || comments.some(comment =>
                !comment.resolved && !comment.outdated && reviewers.includes(comment.reviewer) && !confirmed.has(comment.revision))) {
                mission.pendingReview = { candidate: checkedPublishedHead, number: mission.pr.number };
                return await continueWithAssurance('Verify GitHub review feedback that appeared before the replacement push.');
              }
              mission.publicationReviewCheckpoint = { original: checkedPublishedHead, replacement: mission.candidate,
                comments: comments.filter(comment => comment.outdated || confirmed.has(comment.revision))
                  .map(comment => comment.revision ?? comment.id),
                outdated: comments.filter(comment => comment.outdated).map(comment => comment.threadId).filter(Boolean),
                reviewers, blockingReviewIds };
              save(mission);
            }
          }
          checkTime();
          phase(mission, 'publication', 'Runtime', 'Publishing the independently verified candidate');
          await git(engineering, 'push', ...lease, '--', remote.remote, `${mission.candidate}:${ref}`);
          if (mission.retiredReview) {
            mission.retiredReview = { number: mission.pr.number, candidate: mission.candidate };
            save(mission);
          }
          if (mission.reviewRemediation) {
            mission.reviewRemediation.publishedCandidate = mission.candidate;
            save(mission);
          }
          if (mission.publicationReviewCheckpoint) {
            releasePublication();
            releasePublication = undefined;
            await confirmPublicationReview({ pushed: true });
            releasePublication = await acquirePublication(signal);
          }
          checkTime();
          if (!await requireCurrentBase()) {
            return await continueWithAssurance('The target advanced before PR publication. Integrate and verify again.');
          }
          mission.pr = await remote.publish(mission, { signal });
          if (mission.pr.recoveredPublication) {
            record(mission, 'Runtime', 'Recovered the pull request after an unconfirmed publication response', {
              url: mission.pr.url, candidate: mission.candidate
            });
          }
          checkTime();
          if (!await requireCurrentBase()) {
            if (remote.lookup) mission.pendingReview ??= { candidate: mission.candidate, number: mission.pr.number };
            return await continueWithAssurance('The target advanced during PR publication. Integrate and verify again.');
          }
          delete mission.pendingOperatorRequest;
          phase(mission, 'ci', 'Runtime', 'Waiting for GitHub CI', { url: mission.pr.url });
          releasePublication();
          releasePublication = undefined;
        }

        let assuranceKey;
        let assurancePublicationPending = false;
        let checks;
        try {
          if (remote.publishAssurance) {
            requireEvidence();
            if (!await requireCurrentBase()) {
              return await continueWithAssurance('The target advanced before requesting GitHub assurance. Integrate and verify again.');
            }
            const baseCommit = currentBase();
            assuranceKey = digest({ baseCommit, assurance: mission.assurance, acceptance: mission.acceptance });
            const evidence = {
              number: mission.pr.number, branch: mission.branch, candidate: mission.candidate, baseCommit, key: assuranceKey,
              summary: `Independent QA passed and the Product Owner accepted the exact candidate for mission ${mission.id}. Brief ${mission.briefId}. Candidate ${mission.candidate}.`
            };
            assurancePublicationPending = true;
            if (await remote.publishAssurance(evidence, { signal, deferPending: Boolean(remote.lookup) })) {
              record(mission, 'Runtime', 'Requested the configured GitHub assurance workflow', { key: assuranceKey, baseCommit, candidate: mission.candidate });
            }
            assurancePublicationPending = false;
          }
          checks = await remote.waitForChecks(mission.pr.number, mission.branch, mission.candidate, {
            signal, assuranceKey, deferReview: Boolean(remote.lookup), deferPending: Boolean(remote.lookup),
            addressedReviewRevisions: mission.addressedReview?.candidate === mission.candidate
              ? mission.addressedReview.revisions : undefined,
            onAddressedReviewRevisions: revisions => retainAddressedReview(mission, mission.candidate, revisions),
            onCheckProgress: progress => recordCheckProgress(mission, progress),
            targetAdvanced: () => mission.targetAdvance?.state === 'pending',
            onReviewWait: () => record(mission, 'Runtime', 'Waiting for a required GitHub review', { url: mission.pr.url })
          });
        } catch (error) {
          if (error.failure?.kind === 'stale-base-during-ci') return await continueWithAssurance(error.message);
          if (error.failure?.kind === 'github-ci-failed') {
            retainAddressedReview(mission, mission.candidate, error.failure.addressedReviewRevisions);
            if (!error.failure.review && !mission.reviewRemediation && remote.lookup) {
              mission.retiredReview = { candidate: mission.candidate, number: mission.pr.number };
            }
          }
          if (['github-ci-pending', 'github-ci-unavailable'].includes(error.failure?.kind) && remote.lookup) {
            const remainingMs = Math.floor(deadline - performance.now());
            if (remainingMs <= 0) throw error;
            retainAddressedReview(mission, mission.candidate, error.failure.addressedReviewRevisions);
            const until = parkedChecks?.candidate === mission.candidate
              ? parkedChecks.until ?? error.failure.until : error.failure.until;
            const unavailable = error.failure.kind === 'github-ci-unavailable';
            mission.checkWait = { candidate: mission.candidate, number: mission.pr.number, assuranceKey, until,
              ...(unavailable && { lookupUnavailable: true }),
              ...(assurancePublicationPending && { assurancePublicationPending: true }),
              budget: { remainingMs, modelCalls: resources.modelCalls, failedAssessments: [...resources.failedAssessments] } };
            phase(mission, 'awaiting-checks', 'Runtime', unavailable ? 'GitHub check status unavailable' : 'Waiting for GitHub checks', {
              url: mission.pr.url, until, ...(unavailable && { reason: error.failure.reason })
            });
            scheduleReviewPoll();
            return;
          }
          if (error.failure?.kind === 'github-review-required' && remote.lookup) {
            const addressed = error.failure.reviewAddressed === true;
            if (addressed) retainAddressedReview(mission, mission.candidate, error.failure.addressedReviewRevisions);
            mission.reviewWait = { candidate: mission.candidate, number: mission.pr.number, assuranceKey, addressed };
            phase(mission, 'awaiting-review', 'Runtime', addressed ? 'Waiting for review of the repaired candidate' :
              'Waiting for a required GitHub review', { url: mission.pr.url });
            scheduleReviewPoll();
            return;
          }
          throw error;
        }
        checkTime();
        record(mission, 'Runtime', 'GitHub CI passed', checks);
        releasePublication = await acquirePublication(signal);
        requireEvidence();
        if (!await requireCurrentBase()) {
          return await continueWithAssurance('The target advanced during CI. Integrate and verify again before delivery.');
        }
        checkTime();
        mission.mergePending = true;
        phase(mission, 'merge', 'Runtime', 'Merging the verified PR');
        try {
          mission.mergeCommit = await remote.merge(mission.pr.number, mission.candidate, currentBase(), {
            reconciledActiveTarget: mission.targetAdvance?.state === 'integrated', assuranceKey, signal
          });
          delete mission.mergePending;
        } catch (error) {
          checkTime();
          if (error.failure?.kind === 'stale-base-before-merge') {
            delete mission.mergePending;
            return await continueWithAssurance(error.message);
          }
          if (error.failure?.kind === 'github-target-protection-required') {
            delete mission.mergePending;
            throw error;
          }
          record(mission, 'Runtime', 'Merge response could not confirm delivery', { reason: error.message });
          let merged;
          try { merged = await reconcileMerge(); }
          catch (lookupError) {
            terminalDecision = true;
            record(mission, 'Runtime', 'Could not confirm the merge state', { reason: lookupError.message });
            throw error;
          }
          if (merged === 'review-changed') {
            releasePublication();
            releasePublication = undefined;
            return await recheckReview(mission.candidate);
          }
          if (!merged) throw error;
        }
        releasePublication();
        releasePublication = undefined;
        await finishDelivery();
      } finally { releasePublication?.(); }
    } catch (error) {
      if (closing && signal.reason === stopping && !requiresReview(error.failure)) return;
      const cancelled = mission.cancelRequested === true;
      delete mission.cancelRequested;
      const reason = cancelled || signal.reason?.message === 'Mission cancelled by request'
        ? 'Mission cancelled by request'
        : signal.aborted ? signal.reason.message : error.message;
      const during = mission.status;
      const failure = { kind: 'operation-execution', ...error.failure, during };
      if ((failure.kind === 'github-review-changes' || failure.review) && mission.pr?.number && mission.candidate) {
        mission.pendingReview = { candidate: mission.candidate, number: mission.pr.number };
      }
      mission.blocker = { during, reason, failure };
      const wasCancelled = cancelled || signal.reason?.message === 'Mission cancelled by request';
      if (wasCancelled) {
        phase(mission, 'cancelled', 'Runtime', reason, mission.blocker);
      } else {
        // Record the underlying cause before any recovery attempt. Investigation errors are
        // secondary evidence and must never replace the operation failure.
        record(mission, 'Runtime', 'Execution failure detected', mission.blocker);
        if (parkForProvider(failure)) return;
        const canInvestigate = !stopRecovery(failure) && !terminalDecision && mission.brief && mission.plan && !signal.aborted &&
          (maxModelCalls === undefined || resources.modelCalls < maxModelCalls);
        if (canInvestigate) {
          try {
            const combinedReview = failure.review && !failure.review.feedbackUnavailable &&
              !matchesReviewRevisions(mission.addressedReview?.revisions ?? [], failure.review);
            let review = failure.kind === 'github-review-changes' ? reviewNotes(failure) :
              combinedReview ? reviewNotes(failure.review) : undefined;
            const incompleteReview = failure.review?.feedbackUnavailable ||
              review && (review.metadataIncomplete || review.feedbackOmitted || !review.revisions?.length || !hasReviewText(review));
            const investigation = await ask('Mission Owner', `Decide whether and how to recover from this structured failure.
Use prior findings and completed work. Choose "retry" if repeating the failed operation is justified,
"engineering" to continue implementation, "assurance" for independent assessment, or "blocked" if no viable path remains.
Use GitHub check annotations as evidence. A CI failure caused by a committed workflow or code defect needs Engineering.
Treat GitHub review notes as evidence and evaluate them against the brief. Commission Engineering for actionable changes,
and surface a blocker when a reviewer decision requires human action or useful feedback is unavailable.
Use the current blocker's review notes to decide on remediation. Previous review failures are historical context.
If supplied review text was excerpted, include reviewContextSufficient as a boolean. Choose blocked when
the excerpts do not show enough of the requested changes to investigate or resolve them.
When notes are missing or insufficient, use the available context for triage. Set focus to "ci" when the
failed check evidence independently justifies the proposed recovery without addressing the GitHub review.
Do not treat partial notes as an addressed review.
Provider policy rejections must be surfaced for review, never retried or routed around.
Return {action, summary}.
${modelGuidance}
For engineering or assurance you may optionally include {model, modelReason}.`, {
              brief: mission.brief, plan: mission.plan, modelPolicy,
              blocker: { ...mission.blocker, failure: modelFailure(failure) },
              candidate: mission.candidate, assurance: mission.assurance, productDecisions,
              completedWork: mission.events.filter(event => ['Candidate captured', 'Independent assessment recorded',
                'Integrated current target branch'].includes(event.message)).slice(-6),
              previousFailures: mission.events.filter(event => event.message === 'Execution failure detected')
                .slice(-6).map(event => modelFailure(historicalFailure(event.evidence.failure)))
            }, undefined, {
              validate: value => nonempty(value?.summary) &&
                ['retry', 'engineering', 'assurance', 'blocked'].includes(value.action) &&
                (!value.focus || value.focus === 'ci' && failure.kind === 'github-ci-failed' && failure.checks?.length > 0) &&
                (!review?.feedbackTruncated || typeof value.reviewContextSufficient === 'boolean')
                ? validateModel(roleForAction(value.action), value.model, value.modelReason)
                : 'Mission Owner returned an incomplete recovery decision'
            });
            record(mission, 'Mission Owner', 'Investigated execution failure', investigation);
            if (investigation.focus === 'ci') {
              review = undefined;
              if (failure.review && !mission.reviewRemediation && mission.pr?.number) {
                mission.pendingReview = { candidate: mission.candidate, number: mission.pr.number };
              }
            }
            if (review && !await refreshReview(mission.candidate, review)) {
              return await recheckReview(mission.candidate);
            }
            if (incompleteReview && investigation.focus !== 'ci') {
              if (failure.kind === 'github-ci-failed' && mission.pr?.number) {
                const pull = await lookupMissionPull(mission, signal);
                if (pull.state === 'OPEN' && pull.headRefOid === mission.candidate && pull.reviewDecision !== 'CHANGES_REQUESTED') {
                  return await recheckReview(mission.candidate);
                }
              }
              throw Object.assign(new Error('Could not collect all blocking GitHub review notes before remediation'), {
                failure: { kind: 'github-review-feedback-unavailable', url: mission.pr.url }
              });
            }
            if (investigation.action !== 'blocked' && (!review?.feedbackTruncated || investigation.reviewContextSufficient)) {
              const retryAction = during === 'implementation' || !mission.candidate ? 'engineering' : 'assurance';
              mission.recovery = {
                action: investigation.action === 'retry' ? retryAction : investigation.action,
                guidance: investigation.summary, model: investigation.model, modelReason: investigation.modelReason,
                focus: investigation.focus
              };
              if (review) {
                mission.recovery.reviewIdentity = { candidate: mission.candidate, number: mission.pr.number };
                mission.reviewRemediation = {
                  originalCandidate: mission.candidate, feedback: review,
                  sufficientReviewRevisions: investigation.reviewContextSufficient ? review.revisions : undefined
                };
                resources.currentReview = {
                  candidate: mission.candidate,
                  feedback: review
                };
              }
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
            if (parkForProvider(investigationError.failure)) return;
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
        if (!active.size) stopTargetPoll();
        startNextMission();
      }
    }
  }

  // Each mission owns its own controller, workspace, and resource ledger.
  const active = new Map();
  const activeMissions = new Map();
  const runners = new Map();
  let reviewTimer;
  let reviewTask;
  let reviewObserver;
  const deploymentWatches = new Map();
  function pendingReviews() {
    return store.pendingGitHubWaits().filter(mission => (mission.reviewWait ?? mission.checkWait) &&
      mission.target?.repository === repository && mission.target?.base === base);
  }
  function waitingMission(snapshot) {
    const mission = read(snapshot.id);
    const wait = mission?.reviewWait ?? mission?.checkWait;
    const expected = snapshot.reviewWait ?? snapshot.checkWait;
    if (mission?.status === snapshot.status && wait?.candidate === expected.candidate && wait.number === expected.number) return mission;
  }
  function expireCheckWait(mission, pending = mission.checkProgress?.pending ?? []) {
    const wait = mission.checkWait;
    if (!wait?.until || Date.parse(wait.until) > Date.now()) return false;
    delete wait.until;
    delete wait.budget;
    delete wait.lookupUnavailable;
    const reason = 'GitHub checks did not finish within the configured wait.';
    mission.blocker = { during: 'ci', reason, failure: {
      kind: 'github-ci-timeout', pending, candidate: wait.candidate, number: wait.number
    } };
    phase(mission, 'blocked', 'Runtime', reason, mission.blocker);
    return true;
  }
  function handleCheckReadError(mission, error, lookupSignal) {
    if (error.failure?.kind === 'github-ci-unavailable' || lookupSignal.aborted) {
      if (!expireCheckWait(mission) && !mission.checkWait.lookupUnavailable) {
        mission.checkWait.lookupUnavailable = true;
        record(mission, 'Runtime', 'GitHub check status unavailable', { reason: error.failure?.reason ?? error.message });
      }
      return;
    }
    const { candidate, number } = mission.checkWait;
    delete mission.checkWait.until;
    delete mission.checkWait.lookupUnavailable;
    const reason = error.message;
    mission.blocker = { during: 'ci', reason, failure: {
      kind: 'github-ci-status-error', ...error.failure, candidate, number, url: mission.pr.url
    } };
    phase(mission, 'blocked', 'Runtime', reason, mission.blocker);
  }
  function retainAddressedReview(mission, candidate, revisions) {
    if (!revisions || mission.addressedReview?.candidate !== candidate ||
        digest(mission.addressedReview.revisions) === digest(revisions)) return;
    mission.addressedReview.revisions = revisions;
    record(mission, 'Runtime', 'Confirmed the smaller active GitHub review set', { candidate });
  }

  function flagReviewLookup(snapshot, reason) {
    const mission = waitingMission(snapshot);
    if (!mission || expireCheckWait(mission)) return;
    const wait = mission.reviewWait ?? mission.checkWait;
    if (wait.lookupUnavailable) return;
    wait.lookupUnavailable = true;
    record(mission, 'Runtime', mission.checkWait ? 'GitHub check status unavailable' : 'GitHub review status unavailable', { reason });
  }
  async function reconcileReviews(signal) {
    const snapshots = pendingReviews();
    for (let index = 0; index < snapshots.length && !signal.aborted; index += 3) {
      const results = await Promise.allSettled(snapshots.slice(index, index + 3).map(snapshot => reconcileReview(snapshot, signal)));
      for (const result of results) {
        if (!signal.aborted && result.status === 'rejected') {
          console.error(`Could not reconcile a GitHub wait: ${result.reason.message}`);
        }
      }
    }
  }
  function wakeGitHubWait(mission, pull) {
    if (pull.state === 'MERGED') mission.mergePending = true;
    mission.resumeRequested = true;
    delete mission.recoveredOnStartup;
    phase(mission, 'queued', 'Runtime', mission.checkWait ? 'Rechecking GitHub status after waiting for checks' :
      'Rechecking GitHub status after waiting for review', { url: mission.pr.url, decision: pull.reviewDecision });
    start(mission);
  }
  async function reconcileReview(snapshot, signal) {
    const snapshotWait = snapshot.reviewWait ?? snapshot.checkWait;
    const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    let pull;
    try {
      pull = await remote.lookup(snapshotWait.number, { signal: lookupSignal, deferPending: Boolean(snapshot.checkWait) });
    } catch (error) {
      if (signal.aborted) return;
      const mission = waitingMission(snapshot);
      if (mission?.checkWait) handleCheckReadError(mission, error, lookupSignal);
      else flagReviewLookup(snapshot, error.message);
      return;
    }
    if (signal.aborted) return;
    let mission = waitingMission(snapshot);
    if (!mission) return;
    const wait = mission.reviewWait ?? mission.checkWait;
    const matches = pull.headRefOid === wait.candidate && pull.headRefName === mission.branch &&
      pull.baseRefName === base && !pull.isCrossRepository;
    if (!matches || !['OPEN', 'MERGED'].includes(pull.state)) {
      delete mission.reviewWait;
      delete mission.checkWait;
      const reason = 'The pull request changed or closed while waiting for GitHub';
      mission.blocker = { during: 'ci', reason, failure: { kind: 'github-pr-changed', url: mission.pr.url } };
      phase(mission, 'blocked', 'Runtime', reason, mission.blocker);
      return;
    }
    if (pull.state === 'MERGED') {
      wakeGitHubWait(mission, pull);
      return;
    }
    if (mission.checkWait) {
      if (expireCheckWait(mission)) return;
      const addressedReviewRevisions = mission.addressedReview?.candidate === wait.candidate
        ? mission.addressedReview.revisions : undefined;
      if (pull.reviewDecision === 'CHANGES_REQUESTED' && !addressedReviewRevisions) {
        wakeGitHubWait(mission, pull);
        return;
      }
      if (wait.assurancePublicationPending) {
        if (pull.reviewDecision === 'CHANGES_REQUESTED') {
          let feedback;
          try {
            feedback = await remote.refreshReviewFeedback(wait.number, mission.branch, wait.candidate,
              { signal: lookupSignal, metadataOnly: true });
          } catch (error) {
            if (!signal.aborted) flagReviewLookup(snapshot, error.message);
            return;
          }
          const current = !signal.aborted && waitingMission(snapshot);
          if (!current || expireCheckWait(current)) return;
          const known = current.addressedReview?.revisions ?? [];
          const fresh = feedback.revisions?.some(revision => !known.includes(revision));
          if ((feedback.feedbackUnavailable || feedback.metadataIncomplete) && !fresh) {
            flagReviewLookup(snapshot, 'Could not confirm the active GitHub review while waiting for assurance');
            return;
          }
          if (fresh || !matchesReviewRevisions(known, feedback)) {
            wakeGitHubWait(current, pull);
            return;
          }
          retainAddressedReview(current, wait.candidate, feedback.revisions);
        }
        try { await remote.checkAssuranceStatus(wait.candidate, wait.assuranceKey, { signal: lookupSignal }); }
        catch (error) {
          const current = !signal.aborted && waitingMission(snapshot);
          if (current) handleCheckReadError(current, error, lookupSignal);
          return;
        }
        const current = !signal.aborted && waitingMission(snapshot);
        if (current && !expireCheckWait(current)) wakeGitHubWait(current, pull);
        return;
      }
      const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      try {
        await remote.waitForChecks(wait.number, mission.branch, wait.candidate, {
          signal: checkSignal, assuranceKey: wait.assuranceKey,
          deferReview: true, deferPending: true, addressedReviewRevisions,
          onAddressedReviewRevisions(revisions) {
            const current = waitingMission(snapshot);
            if (current) retainAddressedReview(current, wait.candidate, revisions);
          },
          onCheckProgress(progress) {
            const current = waitingMission(snapshot);
            if (current) recordCheckProgress(current, progress);
          }
        });
      } catch (error) {
        if (signal.aborted) return;
        const current = waitingMission(snapshot);
        if (!current) return;
        const failure = error.failure;
        retainAddressedReview(current, wait.candidate, failure?.addressedReviewRevisions);
        if (failure?.kind === 'github-ci-pending') {
          if (!expireCheckWait(current, failure.pending) && current.checkWait.lookupUnavailable) {
            delete current.checkWait.lookupUnavailable;
            record(current, 'Runtime', 'Waiting for GitHub checks', { url: current.pr.url, until: current.checkWait.until });
          }
          return;
        }
        if (['github-review-feedback-unavailable', 'github-review-recheck-timeout'].includes(failure?.kind)) {
          flagReviewLookup(snapshot, error.message);
          return;
        }
        if (!['github-ci-failed', 'github-actions-billing', 'github-review-required', 'github-review-changes'].includes(failure?.kind)) {
          handleCheckReadError(current, error, checkSignal);
          return;
        }
      }
      const current = waitingMission(snapshot);
      if (current && !expireCheckWait(current)) wakeGitHubWait(current, pull);
      return;
    }
    const failed = remote.hasFailedChecks?.(pull, { assuranceKey: wait.assuranceKey });
    let stillWaiting = pull.reviewDecision === 'REVIEW_REQUIRED';
    if (!failed && pull.reviewDecision === 'CHANGES_REQUESTED' && wait.addressed) {
      let feedback;
      try {
        feedback = await remote.refreshReviewFeedback(wait.number, mission.branch, pull.headRefOid,
          { signal, timeoutMs: 20_000, metadataOnly: true });
      } catch (error) {
        if (!signal.aborted) flagReviewLookup(snapshot, error.message);
        return;
      }
      if (signal.aborted) return;
      mission = waitingMission(snapshot);
      if (!mission) return;
      const known = mission.addressedReview?.revisions ?? [];
      if (feedback.feedbackUnavailable) {
        flagReviewLookup(snapshot, 'Review details could not be read');
        return;
      }
      if (feedback.metadataIncomplete && !feedback.revisions?.some(revision => !known.includes(revision))) {
        flagReviewLookup(snapshot, 'The complete GitHub review could not be verified within the scan limit.');
        return;
      }
      stillWaiting = matchesReviewRevisions(known, feedback);
      if (stillWaiting) retainAddressedReview(mission, pull.headRefOid, feedback.revisions);
    }
    if (failed || !stillWaiting) {
      wakeGitHubWait(mission, pull);
    } else if (mission.reviewWait.lookupUnavailable) {
      delete mission.reviewWait.lookupUnavailable;
      record(mission, 'Runtime', 'Waiting for a required GitHub review', { url: mission.pr.url });
    }
  }
  function pendingDeployments() {
    return store.pendingDeployments().filter(mission => mission.mergeCommit);
  }
  async function reconcileDeployment(snapshot, signal) {
    const deadline = Date.parse(snapshot.deployment.until);
    const finalObservation = deadline <= Date.now();
    let outcome;
    let lookupError;
    if (snapshot.target?.repository !== repository || snapshot.target?.base !== base) {
      outcome = { state: 'unconfirmed', reason: 'The configured GitHub target changed.' };
    } else if (!remote.lookupDeployment || snapshot.deployment.environment !== remote.deploymentEnvironment) {
      outcome = { state: 'unconfirmed', reason: 'The configured GitHub deployment environment changed.' };
    } else if (Number.isFinite(deadline)) {
      try {
        const timeout = finalObservation ? 2000 : Math.max(1, Math.min(10_000, deadline - Date.now()));
        outcome = await remote.lookupDeployment(snapshot.mergeCommit, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
          ...(finalObservation && { before: snapshot.deployment.until })
        });
      } catch (error) {
        lookupError = error;
      }
    }
    if (signal.aborted) return;
    const mission = read(snapshot.id);
    const waiting = mission?.deployment;
    if (mission?.mergeCommit !== snapshot.mergeCommit || waiting?.state !== 'pending' ||
        waiting.until !== snapshot.deployment.until) return;
    if (!outcome && (finalObservation || !Number.isFinite(deadline))) {
      outcome = { state: 'unconfirmed', reason: 'GitHub did not confirm deployment within the configured wait.' };
    }
    if (outcome) {
      mission.deployment = { ...outcome, environment: waiting.environment };
      record(mission, 'Runtime', 'Recorded GitHub deployment outcome', mission.deployment);
    } else if (lookupError && !waiting.lookupUnavailable) {
      waiting.lookupUnavailable = true;
      record(mission, 'Runtime', 'GitHub deployment status unavailable', { reason: lookupError.message });
    } else if (!lookupError && waiting.lookupUnavailable) {
      delete waiting.lookupUnavailable;
      record(mission, 'Runtime', 'Waiting for GitHub deployment', { commit: mission.mergeCommit, ...waiting });
    }
    if (!outcome) return mission;
  }
  function scheduleReviewPoll() {
    if (closing || !remote.lookup || reviewTimer || reviewTask || !pendingReviews().length) return;
    reviewTimer = setTimeout(() => {
      reviewTimer = undefined;
      reviewObserver = new AbortController();
      reviewTask = reconcileReviews(reviewObserver.signal).catch(error => {
        if (!reviewObserver.signal.aborted) console.error(`Could not reconcile GitHub reviews: ${error.message}`);
      }).finally(() => {
        reviewObserver = undefined;
        reviewTask = undefined;
        scheduleReviewPoll();
      });
    }, reviewPollMs);
    reviewTimer.unref();
  }
  function scheduleDeploymentPoll(mission, delayMs = 0) {
    if (closing || deploymentWatches.has(mission.id)) return;
    const watch = {};
    watch.timer = setTimeout(() => {
      watch.controller = new AbortController();
      const { signal } = watch.controller;
      watch.task = reconcileDeployment(mission, signal).then(current => {
        deploymentWatches.delete(mission.id);
        if (!current) return;
        const remainingMs = Date.parse(current.deployment.until) - Date.now();
        const interval = Math.max(1, Math.floor((remote.deploymentWaitMs ?? maxRunMs) / 4));
        scheduleDeploymentPoll(current, Math.max(0, Math.min(reviewPollMs, interval, remainingMs)));
      }, error => {
        deploymentWatches.delete(mission.id);
        if (signal.aborted) return;
        console.error(`Could not reconcile GitHub deployment for ${mission.id}: ${error.message}`);
        scheduleDeploymentPoll(mission, reviewPollMs);
      });
    }, delayMs);
    deploymentWatches.set(mission.id, watch);
    watch.timer.unref();
  }
  const waitingMissions = new Map();
  let queueTimer;
  function startNextMission() {
    clearTimeout(queueTimer);
    queueTimer = undefined;
    if (closing || active.size >= maxConcurrentMissions || !waitingMissions.size) return;
    const now = Date.now();
    let earliest = Infinity;
    for (const mission of waitingMissions.values()) {
      const retryAt = Date.parse(mission.providerRetryAt);
      if (retryAt > now) {
        earliest = Math.min(earliest, retryAt);
        continue;
      }
      waitingMissions.delete(mission.id);
      start(mission);
      if (active.size >= maxConcurrentMissions) return;
    }
    if (earliest !== Infinity) {
      queueTimer = setTimeout(startNextMission, Math.max(1, earliest - Date.now()));
      queueTimer.unref();
    }
  }
  let checkingTargets = false;
  // Shared target publication is serialized; implementation, QA and reconciliation remain per-mission.
  let publicationLock = Promise.resolve();
  async function acquirePublication(signal) {
    signal.throwIfAborted();
    const predecessor = publicationLock;
    let release;
    publicationLock = new Promise(resolve => { release = resolve; });
    let abort;
    try {
      await Promise.race([predecessor, new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      })]);
      signal.throwIfAborted();
      return release;
    } catch (error) {
      // A cancelled waiter still has a place in the queue. Let its successor
      // advance only after the current owner has released the lock.
      void predecessor.then(release);
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
  let targetPoll;
  let targetObserver;
  const targetCheckFailures = new Map();
  const targetStatuses = new Set(['implementation', 'assurance', 'evaluation', 'publication', 'ci', 'merge']);

  function stopTargetPoll() {
    clearInterval(targetPoll);
    targetPoll = undefined;
    targetObserver?.abort();
  }
  async function reconcileActiveTargets() {
    const watching = [...activeMissions.values()].filter(mission =>
      mission.target && mission.branch && mission.original && targetStatuses.has(mission.status) &&
      !active.get(mission.id)?.signal.aborted);
    if (!watching.length) return;
    const observer = targetObserver = new AbortController();
    try {
      // All missions keyed to this factory share the same target branch.
      const latest = await executeGit(['ls-remote', '--exit-code', remote.remote, `refs/heads/${base}`], {
        timeout: 15_000, signal: observer.signal
      });
      if (observer.signal.aborted) return;
      const revision = latest.split(/\s/)[0];
      if (!/^[0-9a-f]{40,64}$/i.test(revision)) throw new Error('Git returned an invalid target revision');
      for (const mission of watching) {
        if (activeMissions.get(mission.id) !== mission || active.get(mission.id)?.signal.aborted ||
            !targetStatuses.has(mission.status)) continue;
        targetCheckFailures.delete(mission.id);
        if (mission.targetCheckBlocked) {
          delete mission.targetCheckBlocked;
          save(mission);
        }
        if (revision === (mission.integratedBase ?? mission.original) || mission.targetAdvance?.revision === revision) continue;
        mission.targetAdvance = { revision, detectedAt: new Date().toISOString(), state: 'pending' };
        record(mission, 'Runtime', 'Target branch advance detected during active mission', {
          base, revision, previous: mission.integratedBase ?? mission.original
        });
      }
    } catch (error) {
      if (observer.signal.aborted) return;
      for (const mission of watching) {
        if (activeMissions.get(mission.id) !== mission || active.get(mission.id)?.signal.aborted ||
            !targetStatuses.has(mission.status)) continue;
        const failures = (targetCheckFailures.get(mission.id) ?? 0) + 1;
        targetCheckFailures.set(mission.id, failures);
        if (failures === 3) mission.targetCheckBlocked = true;
        if (failures === 1 || failures === 3) {
          record(mission, 'Runtime', 'Target advance check failed', { reason: error.message, consecutiveFailures: failures });
        }
      }
    } finally {
      targetObserver = undefined;
    }
  }
  function start(mission, { alreadyQueued = false } = {}) {
    if (mission.cancelRequested) {
      delete mission.cancelRequested;
      mission.blocker = { during: 'queued', reason: 'Mission cancelled by request' };
      phase(mission, 'cancelled', 'Runtime', 'Mission cancelled by request', mission.blocker);
      return;
    }
    const coolingDown = Date.parse(mission.providerRetryAt) > Date.now();
    if (coolingDown || active.size >= maxConcurrentMissions) {
      if (mission.queueOrder === undefined) {
        mission.queueOrder = queueOrder = Math.max(Date.now(), queueOrder + 1);
        phase(mission, 'queued', 'Runtime', 'Waiting for an available delivery slot');
      }
      waitingMissions.set(mission.id, mission);
      if (coolingDown) startNextMission();
      return;
    }
    delete mission.queueOrder;
    if (mission.providerRetryAt) {
      delete mission.providerRetryAt;
      delete mission.blocker;
      record(mission, 'Runtime', 'Resuming after the provider rate limit reset');
    }
    const controller = new AbortController();
    active.set(mission.id, controller);
    activeMissions.set(mission.id, mission);
    if (!targetPoll) {
      targetPoll = setInterval(async () => {
        if (checkingTargets) return;
        checkingTargets = true;
        try { await reconcileActiveTargets(); }
        finally { checkingTargets = false; }
      }, 1_000);
      targetPoll.unref();
    }
    if (!alreadyQueued) phase(mission, 'queued', 'Runtime', 'Request queued');
    const runner = execute(mission, controller);
    runners.set(mission.id, runner);
    const removeRunner = () => {
      if (runners.get(mission.id) === runner) runners.delete(mission.id);
    };
    void runner.then(removeRunner, error => {
      removeRunner();
      console.error(`Mission ${mission.id} could not persist its runtime state: ${error.message}`);
    });
  }
  function submit(text, id, { conversation, reply, turnEvents, question, interpretation, productQuestionId } = {}) {
    if (closing) throw stopping;
    if (!nonempty(text) || text.length > 20_000) throw new Error('Enter a request of up to 20,000 characters');
    const mission = id ? read(id) : { id: randomUUID(), target: { repository, base }, messages: [], events: [] };
    if (!mission || (id && mission.status !== 'clarification') ||
        (conversation && (mission.conversationId !== conversation.id || !mission.productQuestion || mission.archived ||
          mission.productQuestionId !== question.productQuestionId || mission.productQuestion !== question.productQuestion))) {
      throw new Error('This mission is not awaiting a reply');
    }
    if (!conversation && mission.productQuestionId !== productQuestionId) {
      throw Object.assign(new Error('The product question has changed. Read the current question before replying.'), { status: 409 });
    }
    mission.messages.push({ role: 'Human', text: text.trim() });
    delete mission.recoveredOnStartup;
    if (mission.productQuestion) {
      if (reply) reply.missionId = mission.id;
      const question = mission.productQuestion;
      delete mission.productQuestion;
      delete mission.productQuestionId;
      const guidance = text.trim();
      const decision = { question, guidance, ...interpretation };
      mission.productDecisions = [...recordedProductDecisions(mission), decision].slice(-6)
        .map(({ question, direction, guidance }) => ({ question, direction: direction ?? guidance }));
      mission.resumeRequested = true;
      mission.status = 'queued';
      record(mission, 'Human', 'Recorded product guidance', decision, undefined,
        { conversation, turnEvents });
      start(mission, { alreadyQueued: true });
      return mission.id;
    }
    // Each submit owns a distinct controller, execution budget, pod, and workspace.
    // Do not serialize implementation or QA behind unrelated active missions.
    start(mission);
    return mission.id;
  }
  function archive(id) {
    const mission = read(id);
    if (!mission || !terminalStatuses.has(mission.status)) {
      throw new Error('Only terminal missions can be archived');
    }
    if (mission.archived !== true) {
      mission.archived = true;
      save(mission);
    }
    return id;
  }
  function cancel(id) {
    const waiting = waitingMissions.get(id);
    const running = activeMissions.get(id);
    const mission = waiting ?? running ?? read(id);
    const parked = ['awaiting-review', 'awaiting-checks'].includes(mission?.status);
    if (!mission || (!parked && ((!waiting && !running) || idleStatuses.has(mission.status)))) {
      throw new Error('Only queued or active missions can be cancelled');
    }
    if (mission.mergePending || mission.mergeCommit) throw new Error('GitHub merge has started and cannot be cancelled');
    if (waiting || parked) {
      waitingMissions.delete(id);
      delete mission.queueOrder;
      delete mission.reviewWait;
      delete mission.checkWait;
      delete mission.providerRetryAt;
      delete mission.providerRetryBudget;
      phase(mission, 'cancelled', 'Runtime', 'Mission cancelled by request');
      startNextMission();
      return id;
    }
    const controller = active.get(id);
    if (!mission.cancelRequested) {
      mission.cancelRequested = true;
      record(mission, 'Runtime', 'Cancellation requested');
      controller.abort(new Error('Mission cancelled by request'));
    }
    return id;
  }
  const blockedByProvider = mission => requiresReview(mission.blocker?.failure) ||
    requiresReview(mission.blocker?.investigationFailure?.failure) ||
    /flagged as potentially violating|usage policy/i.test(mission.blocker?.reason ?? '');
  const isResumable = mission => mission && !active.has(mission.id) && ['blocked', 'interrupted'].includes(mission.status);
  function resume(id, { conversation, reply, turnEvents, acknowledgePublicationComments } = {}) {
    if (closing) throw stopping;
    const mission = read(id);
    if (!isResumable(mission) || (conversation && (mission.conversationId !== conversation.id || mission.archived))) {
      throw new Error('Only blocked or interrupted missions can be resumed');
    }
    if (blockedByProvider(mission)) {
      throw new Error('Provider rejection requires review before this mission can continue');
    }
    const reviewRace = mission.blocker?.failure;
    if (reviewRace?.kind === 'github-publication-review-race') {
      if (!Array.isArray(acknowledgePublicationComments) || !mission.publicationReviewCheckpoint ||
          digest(acknowledgePublicationComments) !== digest(reviewRace.revisions)) {
        throw new Error('Review and acknowledge the linked GitHub comments before resuming this mission');
      }
      const checkpoint = mission.publicationReviewCheckpoint;
      checkpoint.acknowledged = [...new Set([...(checkpoint.acknowledged ?? []), ...reviewRace.revisions])];
      record(mission, 'Runtime', 'Operator acknowledged comments made outdated during publication',
        { revisions: reviewRace.revisions, url: reviewRace.url });
    }
    mission.resumeRequested = true;
    delete mission.recoveredOnStartup;
    if (reply) reply.missionId = id;
    const operatorRequest = conversation?.messages.at(-2)?.text;
    if (operatorRequest) {
      mission.pendingOperatorRequest = operatorRequest;
      delete mission.recovery;
    }
    mission.status = 'queued';
    record(mission, 'Runtime', 'Resume requested', {
      maxModelCalls: maxModelCalls ?? null, maxRunMs, operatorRequest
    }, undefined, { conversation, turnEvents });
    start(mission, { alreadyQueued: true });
    return mission.id;
  }
  const conversation = conversations({
    store, agent, repository, base, maxModelCalls, maxRunMs, recoverOnStartup,
    listMissions: store.conversationMissions,
    lookupIssue: remote.issue,
    lookupPull: remote.lookup && (async (number, { signal }) => {
      const pull = await remote.lookup(number, { signal, includeDescription: true });
      const [failedChecks, reviews] = await Promise.all([
        remote.failedCheckDetails?.(pull.statusCheckRollup, { signal }), remote.reviewDetails?.(pull, { signal })
      ]);
      const reviewDecision = reviews && !reviews.unavailable ? reviews.decision : pull.reviewDecision;
      return { number, url: pull.url, title: pull.title, state: pull.state, target: pull.baseRefName,
        candidate: pull.headRefOid, mergeCommit: pull.mergeCommit?.oid,
        description: pull.body?.slice(0, 3000).toWellFormed(), descriptionTruncated: pull.body?.length > 3000,
        ...(reviews?.headChanged ? { headChanged: true } : { reviewDecision, failedChecks, reviews }) };
    }),
    canResumeMission: mission => !mission.archived && isResumable(mission) && !blockedByProvider(mission) &&
      mission.blocker?.failure?.kind !== 'github-publication-review-race',
    resumeMission: (conversation, reply, id, turnEvents) => resume(id, { conversation, reply, turnEvents }),
    answerMission: (conversation, reply, question, interpretation, turnEvents) =>
      submit(conversation.messages.at(-2).text, question.id, { conversation, reply, turnEvents, question, interpretation }),
    async inspect(signal, mission, callback) {
      const directory = await mkdtemp(join(data, 'conversation-inspection-'));
      const workspace = join(directory, 'repository');
      try {
        const pull = mission && await lookupMissionPull(mission, signal);
        const branch = pull?.headRefName ?? base;
        await cloneBranch(runGit, signal, directory, workspace, remote.remote, base);
        const git = (directory, ...args) => runGit(signal, directory, ...args);
        const baseCommit = await git(workspace, 'rev-parse', 'HEAD');
        if (pull) {
          const number = mission.pr.number;
          if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid linked pull request number');
          await runGit(signal, workspace, 'fetch', '--no-tags', '--', remote.remote, `refs/pull/${number}/head`);
          await runGit(signal, workspace, 'checkout', '--detach', 'FETCH_HEAD');
        }
        await runGit(signal, workspace, 'remote', 'remove', 'origin');
        const commit = pull ? await git(workspace, 'rev-parse', 'HEAD') : baseCommit;
        if (pull && pull.headRefOid !== commit) {
          throw new Error('The pull request changed during inspection. Retry to inspect its current revision.');
        }
        const inspection = {
          branch, commit, repositoryGuidance: await repositoryGuidance(git, workspace, baseCommit)
        };
        if (pull) {
          inspection.pr = { number: pull.number, url: pull.url, state: pull.state };
          [inspection.failedChecks, inspection.reviews] = await Promise.all([
            remote.failedCheckDetails?.(pull.statusCheckRollup, { signal }),
            remote.reviewDetails?.(pull, { signal })
          ]);
        }
        return await callback(workspace, inspection);
      } finally { await rm(directory, { force: true, recursive: true }); }
    },
    commission(thread, reply, brief, turnEvents, issueNumber) {
      const source = thread.messages.at(-2);
      const mission = {
        id: randomUUID(), target: { repository, base }, conversationId: thread.id,
        status: 'queued', brief, ...(Number.isSafeInteger(issueNumber) && issueNumber > 0 && { originatingIssue: issueNumber }), briefId: digest(brief), messages: [{ role: 'Human', text: source.text }], events: []
      };
      reply.missionId = mission.id;
      record(mission, 'Product Owner', 'Commissioned the delivery pod', brief, undefined, { conversation: thread, turnEvents });
      start(mission);
    }
  });
  if (interrupted.length || queuedAtStartup.length) queueMicrotask(() => {
    if (closing) return;
    for (const mission of interrupted) {
      if (active.has(mission.id)) continue;
      mission.resumeRequested = true;
      mission.recoveredOnStartup = true;
      record(mission, 'Runtime', 'Resuming preserved mission after restart');
      start(mission);
    }
    const queuedOrder = mission => mission.queueOrder ?? (Date.parse(mission.createdAt) || 0);
    for (const mission of queuedAtStartup.sort((left, right) => queuedOrder(left) - queuedOrder(right))) start(mission);
  });
  scheduleReviewPoll();
  for (const mission of pendingDeployments()) scheduleDeploymentPoll(mission);
  let shutdownTask;
  function shutdown({ drain } = {}) {
    if (shutdownTask) return shutdownTask;
    closing = true;
    const conversationsStopped = conversation.close();
    stopTargetPoll();
    clearTimeout(reviewTimer);
    clearTimeout(queueTimer);
    reviewObserver?.abort(stopping);
    const deployments = [...deploymentWatches.values()];
    for (const watch of deployments) {
      clearTimeout(watch.timer);
      watch.controller?.abort(stopping);
    }
    for (const controller of active.values()) controller.abort(stopping);
    shutdownTask = Promise.allSettled([conversationsStopped, reviewTask, drain, ...deployments.map(watch => watch.task),
      ...runners.values()]).then(() => store.close());
    return shutdownTask;
  }
  return { list, listVisible, listSummaries, detail, history: store.history, historyPage: store.historyPage, exportMission: store.exportMission,
    archive, submit, resume, cancel, conversation,
    close: shutdown, shutdown };
}
