import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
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

export function createFactory({ data, repository, base, agent, remote }) {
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
    if (!['clarification', 'blocked', 'delivered', 'satisfied', 'interrupted'].includes(mission.status)) {
      phase(mission, 'interrupted', 'Runtime', 'Execution interrupted. Workspaces and recorded evidence were retained.');
    }
  }

  async function execute(mission) {
    const ask = (role, instructions, input, directory) => agent(role, instructions, input, {
      directory, record: (message, evidence) => record(mission, role, message, evidence)
    });
    try {
      phase(mission, 'briefing', 'Product Owner', 'Interpreting the request');
      const brief = await ask('Product Owner', `Define a mission for this configured product repository.
Proceed with reasonable low-risk assumptions. Ask a focused question only for consequential ambiguity.
Return either {question} or {objective, requirements, acceptance, constraints, assumptions}.
The first field is a string and the four other fields in a brief are arrays of strings.
Keep the initial mission achievable within one repository.`, {
        repository, messages: mission.messages
      });
      if (nonempty(brief?.question)) {
        mission.messages.push({ role: 'Product Owner', text: brief.question });
        phase(mission, 'clarification', 'Product Owner', brief.question);
        return;
      }
      if (!nonempty(brief?.objective) || !['requirements', 'acceptance', 'constraints', 'assumptions']
        .every(key => strings(brief[key])) || !brief.requirements.length || !brief.acceptance.length) {
        throw new Error('Product Owner returned an incomplete mission brief');
      }
      mission.brief = brief;
      mission.briefId = digest(brief);
      phase(mission, 'planning', 'Product Owner', 'Commissioned the delivery pod', brief);
      const plan = await ask('Mission Owner', `Plan this mission and commission Engineering and independent QA.
Describe the delivery approach and what QA should challenge. Return {engineering, assurance} as strings.`, brief);
      if (!nonempty(plan?.engineering) || !nonempty(plan.assurance)) {
        throw new Error('Mission Owner returned an incomplete delivery plan');
      }
      const directory = join(data, mission.id);
      mkdirSync(directory);
      const engineering = join(directory, 'engineering');
      const qa = join(directory, 'qa');
      mission.branch = `factory/v2-${mission.id}`;
      await git(directory, 'clone', '--no-tags', '--single-branch', '--branch', base, '--', remote.remote, engineering);
      const original = await git(engineering, 'rev-parse', 'HEAD');
      // Remove the remote before any model can inspect the checkout.
      await git(engineering, 'remote', 'remove', 'origin');
      phase(mission, 'implementation', 'Mission Owner', 'Commissioned Engineering', plan.engineering);
      const implementation = await ask('Engineering', `Implement the brief in /work and run appropriate tests.
The runtime will capture the changed files, including untracked files which are not ignored.
Return {summary, verification} as strings. Report remaining problems honestly.`, {
        brief, guidance: plan.engineering
      }, engineering);
      if (!nonempty(implementation?.summary) || !nonempty(implementation.verification)) {
        throw new Error('Engineering returned an incomplete implementation report');
      }
      await git(engineering, 'add', '--all');
      if (await git(engineering, 'diff', '--cached', '--name-only')) {
        await git(engineering, '-c', 'user.name=steve.ai', '-c', 'user.email=factory@users.noreply.github.com',
          '-c', 'commit.gpgSign=false', 'commit', '-m', brief.objective);
      }
      mission.candidate = await git(engineering, 'rev-parse', 'HEAD');
      record(mission, 'Engineering', 'Candidate captured', { ...implementation, candidate: mission.candidate });
      await git(directory, 'clone', '--no-local', '--no-tags', '--', engineering, qa);
      await git(qa, 'checkout', '--detach', mission.candidate);
      await git(qa, 'remote', 'remove', 'origin');
      phase(mission, 'assurance', 'Mission Owner', 'Commissioned independent QA', plan.assurance);
      const assessment = await ask('QA', `Independently evaluate this exact candidate in /work against the brief.
Inspect relevant changes and run your own checks. Do not edit tracked source files.
Return {passed, findings, verification} with a boolean and two strings.
Only pass when the evidence supports readiness. Explain what you checked and any gaps.`, {
        brief, original, candidate: mission.candidate, guidance: plan.assurance
      }, qa);
      if (typeof assessment?.passed !== 'boolean' || !nonempty(assessment.findings) ||
          !nonempty(assessment.verification) || await git(qa, 'status', '--porcelain', '--untracked-files=no')) {
        throw new Error('QA did not produce a valid assessment on the unchanged candidate');
      }
      mission.assurance = {
        briefId: mission.briefId, candidate: mission.candidate, passed: assessment.passed,
        findings: assessment.findings, verification: assessment.verification
      };
      record(mission, 'QA', 'Independent assessment recorded', mission.assurance);
      phase(mission, 'evaluation', 'Mission Owner', 'Evaluating the delivery evidence');
      const outcome = await ask('Mission Owner', `Evaluate the Engineering and independent QA reports.
Recommend delivery only when assurance supports it. If blocked, explain the next useful action.
Return {ready, summary} as a boolean and a string.`, {
        brief, implementation, assurance: mission.assurance
      });
      if (!nonempty(outcome?.summary) || typeof outcome.ready !== 'boolean') {
        throw new Error('Mission Owner returned an incomplete outcome');
      }
      record(mission, 'Mission Owner', 'Reported delivery outcome', outcome);
      if (!mission.assurance.passed || !outcome.ready) throw new Error(outcome.summary);
      const acceptance = await ask('Product Owner', `Make the final product decision using the brief and pod evidence.
Accept only when the brief is satisfied. Return {accepted, reason} as a boolean and a string.`, {
        brief, outcome, assurance: mission.assurance
      });
      if (acceptance?.accepted !== true || !nonempty(acceptance.reason)) {
        throw new Error(nonempty(acceptance?.reason) ? acceptance.reason : 'Product Owner did not accept delivery');
      }
      mission.acceptance = { briefId: mission.briefId, candidate: mission.candidate, reason: acceptance.reason };
      record(mission, 'Product Owner', 'Accepted the candidate', mission.acceptance);

      function requireEvidence() {
        if (!mission.assurance.passed || [mission.assurance, mission.acceptance].some(
          evidence => evidence.briefId !== digest(mission.brief) || evidence.candidate !== mission.candidate
        )) throw new Error('Candidate or brief has no applicable approval and independent QA evidence');
      }
      requireEvidence();
      if (mission.candidate === original) {
        const latest = await git(engineering, 'ls-remote', '--exit-code', remote.remote, `refs/heads/${base}`);
        if (latest.split(/\s/)[0] !== original) throw new Error('Base moved after the no-change assessment');
        phase(mission, 'satisfied', 'Runtime', 'Verified that the configured base already satisfies the brief');
        return;
      }
      phase(mission, 'publication', 'Runtime', 'Publishing the independently verified candidate');
      await git(engineering, 'push', '--', remote.remote, `${mission.candidate}:refs/heads/${mission.branch}`);
      mission.pr = await remote.publish(mission);
      phase(mission, 'ci', 'Runtime', 'Waiting for GitHub CI', { url: mission.pr.url });
      const checks = await remote.waitForChecks(mission.pr.number, mission.branch, mission.candidate);
      record(mission, 'Runtime', 'GitHub CI passed', checks);
      requireEvidence();
      phase(mission, 'merge', 'Runtime', 'Merging the verified PR');
      mission.mergeCommit = await remote.merge(mission.pr.number, mission.candidate);
      phase(mission, 'deployment', 'Runtime', 'GitHub confirmed merge', { commit: mission.mergeCommit });
      try {
        mission.deployment = await remote.deployment(mission.mergeCommit);
      } catch (error) {
        mission.deployment = { state: 'unconfirmed', reason: error.message };
      }
      phase(mission, 'delivered', 'Runtime', 'Delivery merged. Deployment outcome recorded separately.', mission.deployment);
    } catch (error) {
      phase(mission, 'blocked', 'Runtime', error.message, { during: mission.status });
    }
  }

  // A single asynchronous pod is sufficient for this increment.
  let busy = false;
  function start(mission) {
    busy = true;
    phase(mission, 'queued', 'Runtime', 'Request queued');
    void execute(mission).finally(() => {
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
    const mission = id ? read(id) : { id: randomUUID(), messages: [], events: [] };
    if (!mission || (id && mission.status !== 'clarification')) {
      throw new Error('This mission is not awaiting a reply');
    }
    mission.messages.push({ role: 'Human', text: text.trim() });
    enqueue(mission);
    return mission.id;
  }
  return { list, submit, close: () => db.close() };
}
