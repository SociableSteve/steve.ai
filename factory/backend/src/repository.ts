import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { EngineeringExecution, Mission } from './missions.ts';
import type { EngineeringResult, EngineeringWorkspace, RepositoryOperations } from './engineering.ts';

const processGroups = process.platform !== 'win32';
const repositoryCommandTimeoutMs = 120_000;

function git(cwd: string, args: string[], signal?: AbortSignal) {
  return run('git', ['-C', cwd, ...args], cwd, signal);
}

async function gitCommonDirectory(cwd: string, signal?: AbortSignal) {
  return realpath(resolve(cwd, await git(cwd, ['rev-parse', '--git-common-dir'], signal)));
}

function run(program: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('Repository operation cancelled'));
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, { cwd, detached: processGroups, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const terminate = () => {
      if (child.pid === undefined) return;
      try { process.kill(processGroups ? -child.pid : child.pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
    };
    let interrupted: Error | undefined;
    const timer = setTimeout(() => { interrupted = new Error(`${program} timed out after ${repositoryCommandTimeoutMs} ms`); terminate(); }, repositoryCommandTimeoutMs);
    const abort = () => { interrupted = new Error('Repository operation cancelled'); terminate(); };
    const finish = (error?: Error, output = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolvePromise(output);
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (interrupted) finish(interrupted);
      else if (code !== 0) finish(new Error(`${program} ${args.join(' ')} failed (${code}): ${Buffer.concat(stderr).toString('utf8').trim()}`));
      else finish(undefined, Buffer.concat(stdout).toString('utf8').trim());
    });
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('Repository operation cancelled');
}

function githubRepository(remote: string) {
  const match = remote.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (!match) throw new Error('The configured origin must be a GitHub repository URL');
  return match[1];
}

export class GitHubRepositoryOperations implements RepositoryOperations {
  readonly repositoryPath: string;
  readonly worktreeRoot: string;
  readonly baseBranch: string;

  constructor(options: { repositoryPath?: string; worktreeRoot?: string; baseBranch?: string }) {
    if (!options.repositoryPath?.trim()) throw new Error('FACTORY_REPOSITORY_PATH must point to a configured GitHub checkout');
    this.repositoryPath = resolve(options.repositoryPath);
    this.baseBranch = options.baseBranch ?? 'main';
    this.worktreeRoot = resolve(options.worktreeRoot ?? resolve(dirname(this.repositoryPath), '.factory-worktrees'));
  }

  async prepare(mission: Mission, existing: Partial<EngineeringWorkspace> = {}, signal?: AbortSignal): Promise<EngineeringWorkspace> {
    const runGit = (cwd: string, args: string[]) => git(cwd, args, signal);
    throwIfAborted(signal);
    const repository = await realpath(this.repositoryPath);
    const root = await runGit(repository, ['rev-parse', '--show-toplevel']);
    if (await realpath(root) !== repository) throw new Error('Configured path must be the repository root');
    const remote = await runGit(repository, ['config', '--get', 'remote.origin.url']);
    if (existing.repositoryUrl && existing.repositoryUrl !== remote)
      throw new Error('Persisted workspace repository URL does not match the configured repository');
    const repositoryUrl = remote;
    const repositoryCommonDirectory = await gitCommonDirectory(repository, signal);
    githubRepository(repositoryUrl);
    const branch = `factory/mission/${mission.id}`;
    const worktreePath = resolve(existing.worktreePath ?? resolve(this.worktreeRoot, mission.id));
    const worktreeRelative = relative(this.worktreeRoot, worktreePath);
    if (worktreeRelative === '..' || worktreeRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(worktreeRelative))
      throw new Error('Persisted worktree path is outside the configured worktree root');
    const configuredRootRelative = relative(repository, this.worktreeRoot);
    if (configuredRootRelative === '' || (configuredRootRelative !== '..' &&
      !configuredRootRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(configuredRootRelative)))
      throw new Error('Configured worktree root must be outside the authorized repository checkout');
    await mkdir(this.worktreeRoot, { recursive: true });
    const canonicalWorktreeRoot = await realpath(this.worktreeRoot);
    const rootRelativeToRepository = relative(repository, canonicalWorktreeRoot);
    const worktreeRootInsideRepository = rootRelativeToRepository === '' ||
      (rootRelativeToRepository !== '..' &&
        !rootRelativeToRepository.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rootRelativeToRepository));
    if (worktreeRootInsideRepository)
      throw new Error('Configured worktree root must be outside the authorized repository checkout');
    await runGit(repository, ['fetch', '--prune', 'origin', this.baseBranch]);

    let present = false;
    try { await stat(worktreePath); present = true; } catch { /* first execution */ }
    if (present) {
      const canonicalWorktreePath = await realpath(worktreePath);
      const canonicalRelative = relative(canonicalWorktreeRoot, canonicalWorktreePath);
      if (canonicalRelative === '..' || canonicalRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(canonicalRelative))
        throw new Error('Existing worktree resolves outside the configured worktree root');
      const actual = await runGit(worktreePath, ['rev-parse', '--show-toplevel']);
      if (await realpath(actual) !== await realpath(worktreePath)) throw new Error('Existing worktree path does not match its Git root');
      if (await gitCommonDirectory(worktreePath, signal) !== repositoryCommonDirectory)
        throw new Error('Existing worktree belongs to a different configured repository');
      if (await runGit(worktreePath, ['config', '--get', 'remote.origin.url']) !== repositoryUrl)
        throw new Error('Existing worktree origin does not match the configured repository');
      const currentBranch = await runGit(worktreePath, ['branch', '--show-current']);
      if (currentBranch !== branch) throw new Error('Existing mission worktree is not on its assigned feature branch');
      if (existing.pullRequestNumber) {
        await runGit(worktreePath, ['fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
        await runGit(worktreePath, ['rebase', '--autostash', `origin/${branch}`]);
      }
    } else {
      const branchExists = await runGit(repository, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
      await runGit(repository, ['worktree', 'add', ...(branchExists ? [] : ['-b', branch]), worktreePath,
        ...(branchExists ? [branch] : [`origin/${this.baseBranch}`])]);
      if (branchExists) await runGit(worktreePath, ['checkout', branch]);
    }
    const currentBranch = await runGit(worktreePath, ['branch', '--show-current']);
    if (currentBranch === this.baseBranch || currentBranch !== branch)
      throw new Error('Engineering worktrees may only use their assigned feature branch');
    return { repositoryUrl, repositoryPath: repository, worktreePath, branch, baseBranch: this.baseBranch,
      pullRequestNumber: existing.pullRequestNumber, pullRequestUrl: existing.pullRequestUrl };
  }

  async reviewFeedback(_mission: Mission, workspace: EngineeringWorkspace, signal?: AbortSignal) {
    if (!workspace.pullRequestNumber) return '';
    const repo = githubRepository(workspace.repositoryUrl);
    const [owner, name] = repo.split('/');
    const query = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){' +
      'pullRequest(number:$number){reviews(last:100){nodes{author{login}state body url submittedAt}}' +
      'reviewThreads(first:100){nodes{isResolved path line comments(first:100){nodes{author{login}body url}}}}}}}';
    const response = JSON.parse(await run('gh', ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`,
      '-F', `number=${workspace.pullRequestNumber}`, '-f', `query=${query}`], workspace.worktreePath, signal)) as {
      data?: { repository?: { pullRequest?: {
        reviews?: { nodes?: { author?: { login?: string }; state?: string; body?: string; url?: string; submittedAt?: string }[] };
        reviewThreads?: { nodes?: { isResolved?: boolean; path?: string; line?: number; comments?: { nodes?: { author?: { login?: string }; body?: string; url?: string }[] } }[] };
      } } } };
    const pr = response.data?.repository?.pullRequest;
    if (!pr) throw new Error(`Unable to retrieve review feedback for pull request #${workspace.pullRequestNumber}`);
    const latestReviews = new Map<string, { author?: { login?: string }; state?: string; body?: string; url?: string; submittedAt?: string }>();
    for (const review of [...(pr.reviews?.nodes ?? [])].sort((a, b) =>
      Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '')))
      latestReviews.set(review.author?.login ?? 'unknown', review);
    const findings = [
      ...[...latestReviews.values()].filter((review) => review.body?.trim() && ['CHANGES_REQUESTED', 'COMMENTED'].includes(review.state ?? '')).map((review) =>
        `Review (${review.state}) by ${review.author?.login ?? 'reviewer'}${review.url ? ` — ${review.url}` : ''}:\n${review.body}`),
      ...(pr.reviewThreads?.nodes ?? []).filter(({ isResolved }) => !isResolved).flatMap((thread) =>
        (thread.comments?.nodes ?? []).map(({ author, body, url }) =>
          `Unresolved inline feedback${thread.path ? ` on ${thread.path}${thread.line ? `:${thread.line}` : ''}` : ''} by ${author?.login ?? 'reviewer'}${url ? ` — ${url}` : ''}:\n${body}`)),
    ];
    return findings.length ? findings.join('\n\n').slice(0, 40_000) : 'No outstanding review findings were returned by GitHub.';
  }

  async publish(mission: Mission, workspace: EngineeringWorkspace, result: EngineeringResult,
    onUpdate: (references: Partial<EngineeringExecution>) => void = () => {}, signal?: AbortSignal) {
    const runGit = (cwd: string, args: string[]) => git(cwd, args, signal);
    throwIfAborted(signal);
    if (await realpath(workspace.repositoryPath) !== await realpath(this.repositoryPath) ||
      workspace.branch !== `factory/mission/${mission.id}` || workspace.baseBranch !== this.baseBranch ||
      workspace.baseBranch === workspace.branch ||
      await runGit(workspace.repositoryPath, ['config', '--get', 'remote.origin.url']) !== workspace.repositoryUrl)
      throw new Error('Refusing to publish outside the assigned repository feature branch');
    const canonicalWorktree = await realpath(workspace.worktreePath);
    const canonicalWorktreeRoot = await realpath(this.worktreeRoot);
    const worktreeRelative = relative(canonicalWorktreeRoot, canonicalWorktree);
    const [worktreeCommonDirectory, repositoryCommonDirectory] = await Promise.all([
      gitCommonDirectory(canonicalWorktree, signal), gitCommonDirectory(this.repositoryPath, signal),
    ]);
    if (worktreeRelative === '..' || worktreeRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(worktreeRelative) ||
      worktreeCommonDirectory !== repositoryCommonDirectory ||
      await runGit(canonicalWorktree, ['config', '--get', 'remote.origin.url']) !== workspace.repositoryUrl)
      throw new Error('Refusing to publish from a worktree outside the configured repository');
    const branch = await runGit(canonicalWorktree, ['branch', '--show-current']);
    if (branch !== workspace.branch || branch === this.baseBranch) throw new Error('Protected branch publication is not allowed');
    if (workspace.pullRequestNumber) {
      const repo = githubRepository(workspace.repositoryUrl);
      const state = JSON.parse(await run('gh', ['pr', 'view', String(workspace.pullRequestNumber), '--repo', repo, '--json', 'state,headRefName,baseRefName'], workspace.worktreePath, signal)) as { state: string; headRefName: string; baseRefName: string };
      if (state.state !== 'OPEN' || state.headRefName !== workspace.branch || state.baseRefName !== workspace.baseBranch)
        throw new Error('Existing pull request is not open on the assigned feature and base branches');
    }
    throwIfAborted(signal);
    const changes = await runGit(workspace.worktreePath, ['status', '--porcelain']);
    if (changes) {
      await runGit(workspace.worktreePath, ['add', '-A']);
      await runGit(workspace.worktreePath, ['-c', 'user.name=Factory Engineering Agent', '-c', 'user.email=engineering-agent@users.noreply.github.com',
        'commit', '-m', `Implement mission: ${mission.title}`]);
    }
    throwIfAborted(signal);
    const commitSha = await runGit(workspace.worktreePath, ['rev-parse', 'HEAD']);
    onUpdate({ commit_sha: commitSha });
    const delta = await runGit(workspace.worktreePath, ['rev-list', '--count', `origin/${workspace.baseBranch}..HEAD`]);
    if (delta === '0') throw new Error('Engineering execution produced no changes to publish');
    throwIfAborted(signal);
    await runGit(workspace.worktreePath, ['push', '--set-upstream', 'origin', `HEAD:refs/heads/${workspace.branch}`]);

    const repo = githubRepository(workspace.repositoryUrl);
    const prView = ['pr', 'view', workspace.branch, '--repo', repo, '--json', 'number,url,title'];
    let details: { number: number; url: string; title: string };
    if (workspace.pullRequestNumber) {
      const existing = JSON.parse(await run('gh', ['pr', 'view', String(workspace.pullRequestNumber), '--repo', repo,
        '--json', 'number,url,title,headRefName,baseRefName,state'], workspace.worktreePath, signal)) as typeof details & { headRefName: string; baseRefName: string; state: string };
      if (existing.number !== workspace.pullRequestNumber || existing.headRefName !== workspace.branch || existing.baseRefName !== workspace.baseBranch)
        throw new Error('Existing pull request does not target the assigned feature branch and base branch');
      if (existing.state !== 'OPEN') throw new Error('Existing pull request is not open');
      details = existing;
    } else {
      try {
        details = JSON.parse(await run('gh', prView, workspace.worktreePath, signal)) as typeof details;
      } catch {
        const verification = result.verification.map((item) => `- ${item.exit_code === 0 ? 'PASS' : 'FAIL'} \`${item.command}\`: ${item.summary}`).join('\n') || '- No verification commands recorded';
        const body = [
          `## Mission objective\n${mission.objective}`,
          `## Requirements\n${mission.requirements.map((item) => `- ${item}`).join('\n') || '- None specified'}`,
          `## Acceptance criteria\n${mission.acceptance_criteria.map((item) => `- ${item}`).join('\n')}`,
          `## Constraints\n${mission.constraints.map((item) => `- ${item}`).join('\n') || '- None specified'}`,
          `## Implementation\n${result.summary}`,
          `## Verification\n${verification}`,
          '> This pull request was prepared by the AI-native software factory. It has not been merged.',
        ].join('\n\n');
        throwIfAborted(signal);
        await run('gh', ['pr', 'create', '--repo', repo, '--head', workspace.branch, '--base', workspace.baseBranch,
          '--title', mission.title.slice(0, 240), '--body', body], workspace.worktreePath, signal);
        details = JSON.parse(await run('gh', prView, workspace.worktreePath, signal)) as typeof details;
      }
    }
    onUpdate({ pull_request_number: details.number, pull_request_url: details.url, pull_request_title: details.title });
    return { commitSha, pullRequestNumber: details.number, pullRequestUrl: details.url, pullRequestTitle: details.title };
  }
}
