import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { EngineeringExecution, Mission } from './missions.ts';
import type { EngineeringResult, EngineeringWorkspace, RepositoryOperations } from './engineering.ts';
import type { GitHubIssue } from './engineering.ts';
import { runCommand } from './command.ts';
import { assertVerificationArgv, requireScopeDisposition, verificationEvidence } from './engineering.ts';

const processGroups = process.platform !== 'win32';
const repositoryCommandTimeoutMs = 120_000;

export function isOutsideRootRelativePath(relativePath: string,
  separator = process.platform === 'win32' ? '\\' : '/') {
  return relativePath === '..' || relativePath.startsWith(`..${separator}`) || isAbsolute(relativePath);
}

function git(cwd: string, args: string[], signal?: AbortSignal, index?: string) {
  return run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.attributesFile=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'push.recurseSubmodules=no',
    '-c', 'rerere.enabled=false', '-c', 'rebase.updateRefs=false', '-c', 'gc.auto=0',
    '-c', 'core.sshCommand=ssh -F /dev/null', '-c', 'credential.helper=', '-c', 'credential.helper=gh auth git-credential',
    '-c', 'user.name=Factory Engineering Agent', '-c', 'user.email=engineering-agent@users.noreply.github.com',
    '-C', cwd, ...args], cwd, signal, index);
}

async function gitCommonDirectory(cwd: string, signal?: AbortSignal) {
  return realpath(resolve(cwd, await git(cwd, ['rev-parse', '--git-common-dir'], signal)));
}

async function assertAssignedBranch(cwd: string, branch: string, signal?: AbortSignal) {
  const current = await git(cwd, ['branch', '--show-current'], signal);
  if (current && current !== branch) throw new Error('Existing mission worktree is not on its assigned feature branch');
  const states: string[] = [];
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const path = resolve(cwd, await git(cwd, ['rev-parse', '--git-path', state], signal));
    try { await stat(path); states.push(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  if (states.length) {
    const headName = states.length === 1 ? await readFile(resolve(states[0], 'head-name'), 'utf8').catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return '';
    }) : '';
    if (current || headName.trimEnd() !== `refs/heads/${branch}`)
      throw new Error('Paused Git operation does not belong to the assigned feature branch');
    return true;
  }
  if (!current) throw new Error('Detached mission worktree has no rebase for its assigned feature branch');
  return false;
}

async function assertSafeGitConfig(cwd: string, runGit: (cwd: string, args: string[]) => Promise<string>) {
  const keys = (await runGit(cwd, ['config', '--name-only', '--list'])).split('\n');
  if (keys.some((key) => /^url\..*\.(?:insteadof|pushinsteadof)$/i.test(key)))
    throw new Error('Repository URL rewrite rules are not allowed for privileged repository operations');
  if (keys.some((key) => /^filter\./i.test(key) || /^merge\..*\.driver$/i.test(key) ||
    /^diff\.(?:external|.*\.(?:command|textconv))$/i.test(key)))
    throw new Error('Configured Git filters and external drivers are not allowed for privileged repository operations');
}

function run(program: string, args: string[], cwd: string, signal?: AbortSignal, index?: string): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('Repository operation cancelled'));
  return new Promise((resolvePromise, reject) => {
    const gitEnvironment = program === 'git' ? {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp',
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? '', GH_TOKEN: process.env.GH_TOKEN ?? '',
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? '', GH_CONFIG_DIR: process.env.GH_CONFIG_DIR ?? '',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1',
      ...(index ? { GIT_INDEX_FILE: index } : {}),
    } : process.env;
    const child = spawn(program, args, { cwd, detached: processGroups, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnvironment });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let captured = 0;
    let settled = false;
    const terminate = () => {
      if (child.pid === undefined) { child.once('spawn', terminate); return; }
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
    if (signal?.aborted) abort();
    const capture = (target: Buffer[]) => (chunk: Buffer) => {
      if (interrupted) return;
      captured += chunk.length;
      if (captured > 10 * 1024 * 1024) { interrupted = new Error(`${program} output exceeded 10 MiB`); terminate(); }
      else target.push(chunk);
    };
    child.stdout.on('data', capture(stdout));
    child.stderr.on('data', capture(stderr));
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (interrupted) finish(interrupted);
      else if (code !== 0) finish(new Error(`${program} failed (${code}): ${Buffer.concat(stderr).toString('utf8').trim().slice(-4000)}`));
      else {
        const output = Buffer.concat(stdout).toString('utf8');
        finish(undefined, args.includes('-z') ? output : output.trim());
      }
    });
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('Repository operation cancelled');
}

type PullRequest = { number: number; url: string; title: string; state: string; headRefName: string;
  baseRefName: string; isCrossRepository: boolean };
const pullRequestFields = 'number,url,title,state,headRefName,baseRefName,isCrossRepository';

function githubRepository(remote: string) {
  const match = remote.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?$/i);
  if (!match) throw new Error('The configured origin must be a GitHub repository URL');
  return match[1];
}

function resolveIssueNumber(reference: string, configuredRepository: string) {
  const input = reference.trim();
  let repository = configuredRepository;
  let numberText = input;
  const url = input.match(/^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/(\d+)(?:[?#].*)?$/i);
  const qualified = input.match(/^([\w-]+\/[\w.-]+)#(\d+)$/);
  if (url) { repository = url[1]; numberText = url[2]; }
  else if (qualified) { repository = qualified[1]; numberText = qualified[2]; }
  else if (!/^\d+$/.test(input)) throw new Error('Use an issue number, owner/repository#number, or https://github.com/owner/repository/issues/number.');
  if (repository.toLowerCase() !== configuredRepository.toLowerCase())
    throw new Error(`Issue reference is for ${repository}, but the configured repository is ${configuredRepository}.`);
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('GitHub issue number must be a positive integer.');
  return number;
}

export class GitHubRepositoryOperations implements RepositoryOperations {
  readonly repositoryPath: string;
  readonly worktreeRoot: string;
  readonly baseBranch: string;
  private readonly commandRunner: typeof runCommand;
  private readonly gitRemoteUrl?: string;

  async getIssue(reference: string, signal?: AbortSignal): Promise<GitHubIssue> {
    const remote = this.gitRemoteUrl ?? await git(this.repositoryPath, ['remote', 'get-url', 'origin'], signal);
    const repository = githubRepository(remote);
    const issueNumber = resolveIssueNumber(reference, repository);
    const response = JSON.parse(await run('gh', ['issue', 'view', String(issueNumber), '--repo', repository,
      '--json', 'number,title,body,url,state,author,labels,assignees,milestone,createdAt,updatedAt'], this.repositoryPath, signal)) as {
        number: number; title: string; body?: string; url: string; state: string;
        author?: { login?: string }; labels?: { name: string }[]; assignees?: { login: string }[];
        milestone?: { title: string } | null; createdAt: string; updatedAt: string;
      };
    if (!Number.isSafeInteger(response.number) || response.number !== issueNumber || typeof response.title !== 'string' ||
      typeof response.url !== 'string' || typeof response.state !== 'string')
      throw new Error('GitHub returned incomplete or mismatched issue details');
    return { repository, number: response.number, url: response.url, title: response.title, body: response.body ?? '',
      state: response.state, author: response.author?.login ?? null, labels: (response.labels ?? []).map(({ name }) => name),
      assignees: (response.assignees ?? []).map(({ login }) => login), milestone: response.milestone?.title ?? null,
      created_at: response.createdAt, updated_at: response.updatedAt };
  }

  constructor(options: { repositoryPath?: string; worktreeRoot?: string; baseBranch?: string; commandRunner?: typeof runCommand; gitRemoteUrl?: string }) {
    if (!options.repositoryPath?.trim()) throw new Error('FACTORY_REPOSITORY_PATH must point to a configured GitHub checkout');
    this.repositoryPath = resolve(options.repositoryPath);
    this.baseBranch = options.baseBranch ?? 'main';
    this.worktreeRoot = resolve(options.worktreeRoot ?? resolve(dirname(this.repositoryPath), '.factory-worktrees'));
    this.commandRunner = options.commandRunner ?? runCommand;
    this.gitRemoteUrl = options.gitRemoteUrl;
  }

  async prepareCandidate(assessmentId: string, commitSha: string, signal?: AbortSignal) {
    if (!/^[a-f0-9]{40,64}$/i.test(commitSha)) throw new Error('QA candidate must be identified by a full commit SHA');
    const repository = await realpath(this.repositoryPath);
    await assertSafeGitConfig(repository, (cwd, args) => git(cwd, args, signal));
    const configuredRootRelative = relative(repository, this.worktreeRoot);
    if (configuredRootRelative === '' || (configuredRootRelative !== '..' &&
      !configuredRootRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(configuredRootRelative)))
      throw new Error('Configured worktree root must be outside the authorized repository checkout');
    await mkdir(this.worktreeRoot, { recursive: true });
    const canonicalWorktreeRoot = await realpath(this.worktreeRoot);
    const canonicalRootRelative = relative(repository, canonicalWorktreeRoot);
    if (canonicalRootRelative === '' || (canonicalRootRelative !== '..' &&
      !canonicalRootRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(canonicalRootRelative)))
      throw new Error('Configured worktree root must be outside the authorized repository checkout');
    const candidate = resolve(this.worktreeRoot, 'qa', assessmentId);
    const relativePath = relative(resolve(this.worktreeRoot, 'qa'), candidate);
    if (isOutsideRootRelativePath(relativePath))
      throw new Error('QA candidate worktree path is invalid');
    await mkdir(dirname(candidate), { recursive: true });
    const canonicalQARoot = await realpath(resolve(canonicalWorktreeRoot, 'qa'));
    if (canonicalQARoot !== resolve(canonicalWorktreeRoot, 'qa'))
      throw new Error('QA candidate root resolves outside its assigned QA directory');
    try {
      await lstat(candidate);
      throw new Error('QA candidate worktree path already exists; refusing to overwrite it');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let attemptedWorktreeAdd = false;
    try {
      const available = await git(repository, ['cat-file', '-e', `${commitSha}^{commit}`], signal).then(() => true, () => false);
      if (!available) await git(repository, ['fetch', '--no-tags', 'origin', commitSha], signal);
      const verified = await git(repository, ['rev-parse', `${commitSha}^{commit}`], signal);
      if (verified.toLowerCase() !== commitSha.toLowerCase()) throw new Error('QA candidate commit did not resolve exactly');
      attemptedWorktreeAdd = true;
      await git(repository, ['worktree', 'add', '--detach', candidate, verified], signal);
      const canonicalCandidate = await realpath(candidate);
      const canonicalCandidateRelative = relative(canonicalQARoot, canonicalCandidate);
      if (!canonicalCandidateRelative || canonicalCandidateRelative === '..' ||
        canonicalCandidateRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(canonicalCandidateRelative))
        throw new Error('Created QA worktree resolves outside its assigned worktree root');
      return { worktreePath: candidate, commitSha: verified };
    } catch (error) {
      // An interrupted add may have registered the checkout before returning.
      // Cleanup must not inherit the cancelled operation's signal.
      if (attemptedWorktreeAdd) await this.removeCandidate(candidate).catch(() => {});
      throw error;
    }
  }

  async removeCandidate(worktreePath: string) {
    const root = resolve(this.worktreeRoot, 'qa');
    const candidate = resolve(worktreePath);
    const rel = relative(root, candidate);
    if (!rel || dirname(rel) !== '.' || isOutsideRootRelativePath(rel))
      throw new Error('Refusing to remove a QA worktree outside its assigned root');
    const canonicalWorktreeRoot = await realpath(this.worktreeRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!canonicalWorktreeRoot) return;
    const canonicalQARoot = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!canonicalQARoot) return;
    if (canonicalQARoot !== resolve(canonicalWorktreeRoot, 'qa'))
      throw new Error('Refusing to clean up through a redirected QA worktree root');
    const canonicalCandidate = resolve(canonicalQARoot, rel);
    const worktrees = await git(this.repositoryPath, ['worktree', 'list', '--porcelain', '-z']);
    // Never recursively delete an unregistered directory, even if its name
    // matches a recovered assessment ID. Skip the primary checkout record.
    const registered = worktrees.split('\0\0').slice(1).some((record) =>
      record.split('\0', 1)[0] === `worktree ${canonicalCandidate}`);
    if (registered) await git(this.repositoryPath, ['worktree', 'remove', '--force', canonicalCandidate]);
  }

  async removeCandidateByAssessmentId(assessmentId: string) {
    if (!/^[a-f0-9-]{36}$/i.test(assessmentId)) throw new Error('Invalid QA assessment id for candidate cleanup');
    await this.removeCandidate(resolve(this.worktreeRoot, 'qa', assessmentId));
  }

  private async pullRequest(repo: string, branch: string, baseBranch: string, number: number | undefined,
    signal?: AbortSignal): Promise<PullRequest | undefined> {
    const args = number ? ['pr', 'view', String(number)] : ['pr', 'list', '--head', branch, '--state', 'all'];
    const response = JSON.parse(await run('gh', [...args, '--repo', repo, '--json', pullRequestFields], this.repositoryPath, signal));
    const candidates: PullRequest[] = number ? [response] : response;
    if (candidates.length > 1) throw new Error('More than one pull request exists for the assigned feature branch');
    const pr = candidates[0];
    if (pr && (pr.state !== 'OPEN' || pr.headRefName !== branch || pr.baseRefName !== baseBranch ||
      pr.isCrossRepository !== false || (number !== undefined && pr.number !== number)))
      throw new Error('Pull request is not open on the assigned repository, feature and base branches');
    return pr;
  }

  async prepare(mission: Mission, existing: Partial<EngineeringWorkspace> = {}, signal?: AbortSignal): Promise<EngineeringWorkspace> {
    const runGit = (cwd: string, args: string[]) => git(cwd, args, signal);
    throwIfAborted(signal);
    const repository = await realpath(this.repositoryPath);
    const root = await runGit(repository, ['rev-parse', '--show-toplevel']);
    if (await realpath(root) !== repository) throw new Error('Configured path must be the repository root');
    const remote = await runGit(repository, ['config', '--get', 'remote.origin.url']);
    await assertSafeGitConfig(repository, runGit);
    if (existing.repositoryUrl && existing.repositoryUrl !== remote)
      throw new Error('Persisted workspace repository URL does not match the configured repository');
    const repositoryUrl = remote;
    const repositoryCommonDirectory = await gitCommonDirectory(repository, signal);
    const repo = githubRepository(repositoryUrl);
    const branch = `factory/mission/${mission.id}`;
    const worktreePath = resolve(this.worktreeRoot, mission.id);
    if ((existing.worktreePath && resolve(existing.worktreePath) !== worktreePath) || (existing.branch && existing.branch !== branch))
      throw new Error('Persisted workspace is outside the assigned mission path or branch');
    if (branch === this.baseBranch) throw new Error('Mission branch cannot be the configured base branch');
    await runGit(repository, ['check-ref-format', `refs/heads/${this.baseBranch}`]);
    await runGit(repository, ['check-ref-format', `refs/heads/${branch}`]);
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
    const baseRef = `refs/factory/${mission.id}/base`;
    const featureRef = `refs/factory/${mission.id}/upstream`;
    const fetch = (ref: string, target: string) => runGit(repository, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
      this.gitRemoteUrl ?? repositoryUrl, `+refs/heads/${ref}:${target}`]);
    await fetch(this.baseBranch, baseRef);

    let present = false;
    let rebaseConflict: string | undefined;
    try {
      if (!(await lstat(worktreePath)).isDirectory()) throw new Error('Mission worktree must be a real directory');
      present = true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (present && existing.worktreePath && await gitCommonDirectory(worktreePath, signal) !== repositoryCommonDirectory)
      throw new Error('Existing worktree belongs to a different configured repository');
    // Before reopening an already referenced workspace, reconcile a PR whose creation response was lost.
    const pr = existing.pullRequestNumber || existing.worktreePath
      ? await this.pullRequest(repo, branch, this.baseBranch, existing.pullRequestNumber, signal) : undefined;
    if (pr) await fetch(branch, featureRef);
    if (present && !existing.worktreePath && !existing.repositoryUrl) {
      const canonical = await realpath(worktreePath);
      const pathRelative = relative(canonicalWorktreeRoot, canonical);
      if (pathRelative === '..' || pathRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(pathRelative))
        throw new Error('Interrupted worktree path resolves outside the configured worktree root');
      let repair = false;
      try {
        const actual = await runGit(worktreePath, ['rev-parse', '--show-toplevel']);
        const current = await runGit(worktreePath, ['branch', '--show-current']);
        repair = await realpath(actual) !== await realpath(worktreePath) || current !== branch ||
          await gitCommonDirectory(worktreePath, signal) !== repositoryCommonDirectory;
        if (!repair) {
          if (await assertAssignedBranch(worktreePath, branch, signal))
            throw new Error('Unrecorded mission workspace has an unexpected rebase');
          // A worktree created before its DB reference was committed has never been
          // exposed to an agent, so reset partial checkout state before resuming.
          await runGit(worktreePath, ['reset', '--hard', 'HEAD']);
          await runGit(worktreePath, ['clean', '-fd']);
        }
      } catch (error) {
        if (signal?.aborted || !(error instanceof Error) || !/not a git repository|invalid gitfile format|not a gitdir/i.test(error.message)) throw error;
        repair = true;
      }
      if (repair) {
        if ((await readdir(worktreePath)).length) throw new Error('Unrecognized existing workspace; refusing to discard files');
        await rm(worktreePath, { recursive: true, force: true });
        await runGit(repository, ['worktree', 'prune', '--expire', 'now']);
        present = false;
      }
    }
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
      const rebaseInProgress = await assertAssignedBranch(worktreePath, branch, signal);
      if (!rebaseInProgress && pr && !await runGit(worktreePath, ['ls-files', '-u'])) {
        try {
          if (await runGit(worktreePath, ['merge-base', 'HEAD', featureRef]) !== await runGit(worktreePath, ['rev-parse', featureRef]))
            await runGit(worktreePath, ['rebase', '--autostash', featureRef]);
        } catch (error) {
          // Do not attempt a checkout or reset of an unrecognized Git state.
          if (!await assertAssignedBranch(worktreePath, branch, signal)) throw error;
        }
      }
    } else {
      const branchExists = await runGit(repository, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
      await runGit(repository, ['worktree', 'add', ...(branchExists ? [] : ['-b', branch]), worktreePath,
        ...(branchExists ? [branch] : [pr ? featureRef : baseRef])]);
      if (branchExists) await runGit(worktreePath, ['checkout', branch]);
    }
    if (await assertAssignedBranch(worktreePath, branch, signal) || await runGit(worktreePath, ['ls-files', '-u']))
      rebaseConflict = await runGit(worktreePath, ['status', '--short']) || 'An assigned-branch rebase is paused.';
    return { repositoryUrl, repositoryPath: repository, worktreePath, branch, baseBranch: this.baseBranch,
      pullRequestNumber: pr?.number, pullRequestUrl: pr?.url, rebaseConflict,
      inspectChanges: async () => {
        const status = await runGit(worktreePath, ['status', '--short']);
        const diff = await runGit(worktreePath, ['diff', 'HEAD', '--stat', '--no-ext-diff', '--no-textconv']);
        return [status, diff].filter(Boolean).join('\n').slice(0, 20_000) || 'No changes.';
      } };
  }

  async reviewFeedback(_mission: Mission, workspace: EngineeringWorkspace, signal?: AbortSignal) {
    if (!workspace.pullRequestNumber) return '';
    const repo = githubRepository(workspace.repositoryUrl);
    const [owner, name] = repo.split('/');
    const query = 'query($owner:String!,$name:String!,$number:Int!,$reviewCursor:String,$threadCursor:String){repository(owner:$owner,name:$name){' +
      'pullRequest(number:$number){reviews(first:100,after:$reviewCursor){nodes{author{login}state body url submittedAt} pageInfo{hasNextPage endCursor}}' +
      'reviewThreads(first:100,after:$threadCursor){nodes{id isResolved path line comments(first:100){nodes{author{login}body url} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}';
    const reviews: { author?: { login?: string }; state?: string; body?: string; url?: string; submittedAt?: string }[] = [];
    const threads: { id?: string; isResolved?: boolean; path?: string; line?: number; comments?: {
      nodes?: { author?: { login?: string }; body?: string; url?: string }[];
      pageInfo?: { hasNextPage?: boolean; endCursor?: string };
    } }[] = [];
    let reviewCursor: string | undefined;
    let threadCursor: string | undefined;
    let reviewComplete = false;
    let threadComplete = false;
    for (let page = 0; page < 100 && (!reviewComplete || !threadComplete); page++) {
      const args = ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${workspace.pullRequestNumber}`,
        '-f', `query=${query}`];
      if (reviewCursor) args.push('-F', `reviewCursor=${reviewCursor}`);
      if (threadCursor) args.push('-F', `threadCursor=${threadCursor}`);
      const response = JSON.parse(await run('gh', args, this.repositoryPath, signal)) as {
        data?: { repository?: { pullRequest?: {
          reviews?: { nodes?: typeof reviews; pageInfo?: { hasNextPage?: boolean; endCursor?: string } };
          reviewThreads?: { nodes?: typeof threads; pageInfo?: { hasNextPage?: boolean; endCursor?: string } };
        } } } };
      const pr = response.data?.repository?.pullRequest;
      if (!pr) throw new Error(`Unable to retrieve review feedback for pull request #${workspace.pullRequestNumber}`);
      if (!reviewComplete) {
        reviews.push(...(pr.reviews?.nodes ?? []));
        reviewComplete = !pr.reviews?.pageInfo?.hasNextPage;
        reviewCursor = pr.reviews?.pageInfo?.endCursor;
      }
      if (!threadComplete) {
        threads.push(...(pr.reviewThreads?.nodes ?? []));
        threadComplete = !pr.reviewThreads?.pageInfo?.hasNextPage;
        threadCursor = pr.reviewThreads?.pageInfo?.endCursor;
      }
    }
    if (!reviewComplete || !threadComplete) throw new Error('Review feedback pagination was incomplete; remediation was not started');
    const commentQuery = 'query($id:ID!,$cursor:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$cursor){nodes{author{login}body url} pageInfo{hasNextPage endCursor}}}}}';
    for (const thread of threads) {
      let cursor = thread.comments?.pageInfo?.endCursor;
      let complete = !thread.comments?.pageInfo?.hasNextPage;
      for (let page = 0; page < 100 && !complete; page++) {
        if (!thread.id || !cursor) throw new Error('Review comment pagination was incomplete; remediation was not started');
        const args = ['api', 'graphql', '-F', `id=${thread.id}`, '-F', `cursor=${cursor}`, '-f', `query=${commentQuery}`];
        const response = JSON.parse(await run('gh', args, this.repositoryPath, signal)) as {
          data?: { node?: { comments?: { nodes?: NonNullable<typeof thread.comments>['nodes']; pageInfo?: { hasNextPage?: boolean; endCursor?: string } } } };
        };
        const comments = response.data?.node?.comments;
        if (!comments) throw new Error('Unable to retrieve all review-thread comments; remediation was not started');
        thread.comments?.nodes?.push(...(comments.nodes ?? []));
        complete = !comments.pageInfo?.hasNextPage;
        cursor = comments.pageInfo?.endCursor;
      }
      if (!complete) throw new Error('Review comment pagination was incomplete; remediation was not started');
    }
    const latestReviews = new Map<string, { author?: { login?: string }; state?: string; body?: string; url?: string; submittedAt?: string }>();
    for (const review of [...reviews].sort((a, b) =>
      Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? '')))
      latestReviews.set(review.author?.login ?? 'unknown', review);
    const findings = [
      ...[...latestReviews.values()].filter((review) => review.body?.trim() && ['CHANGES_REQUESTED', 'COMMENTED'].includes(review.state ?? '')).map((review) =>
        `Review (${review.state}) by ${review.author?.login ?? 'reviewer'}${review.url ? ` — ${review.url}` : ''}:\n${review.body}`),
      ...threads.filter(({ isResolved }) => !isResolved).flatMap((thread) =>
        (thread.comments?.nodes ?? []).map(({ author, body, url }) =>
          `Unresolved inline feedback${thread.path ? ` on ${thread.path}${thread.line ? `:${thread.line}` : ''}` : ''} by ${author?.login ?? 'reviewer'}${url ? ` — ${url}` : ''}:\n${body}`)),
    ];
    const feedback = findings.join('\n\n');
    if (feedback.length > 40_000) throw new Error('Review feedback exceeds the supported snapshot size; remediation was not started');
    return feedback || 'No outstanding review findings were returned by GitHub.';
  }

  async publish(mission: Mission, workspace: EngineeringWorkspace, result: EngineeringResult,
    onUpdate: (references: Partial<EngineeringExecution>) => void = () => {}, signal?: AbortSignal) {
    const runGit = (cwd: string, args: string[]) => git(cwd, args, signal);
    throwIfAborted(signal);
    if (await realpath(workspace.repositoryPath) !== await realpath(this.repositoryPath) ||
      workspace.branch !== `factory/mission/${mission.id}` || workspace.baseBranch !== this.baseBranch ||
      workspace.baseBranch === workspace.branch ||
      resolve(workspace.worktreePath) !== resolve(this.worktreeRoot, mission.id) ||
      await runGit(workspace.repositoryPath, ['config', '--get', 'remote.origin.url']) !== workspace.repositoryUrl)
      throw new Error('Refusing to publish outside the assigned repository feature branch');
    await assertSafeGitConfig(workspace.repositoryPath, runGit);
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
    if (await realpath(await runGit(canonicalWorktree, ['rev-parse', '--show-toplevel'])) !== canonicalWorktree)
      throw new Error('Publication worktree path does not match its Git root');
    const rebaseInProgress = await assertAssignedBranch(canonicalWorktree, workspace.branch, signal);
    const repo = githubRepository(workspace.repositoryUrl);
    const pr = await this.pullRequest(repo, workspace.branch, workspace.baseBranch, workspace.pullRequestNumber, signal);
    if (pr) onUpdate({ pull_request_number: pr.number, pull_request_url: pr.url, pull_request_title: pr.title });
    throwIfAborted(signal);
    // Resolve and stage only paths in the conflict index before continuing a
    // rebase. Conflict resolutions are checked above before staging anything;
    // then stage the complete worktree so valid edits outside conflict files
    // are preserved in the replayed commit.
    const unmerged = (await runGit(canonicalWorktree, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    for (const path of unmerged) {
      const target = resolve(canonicalWorktree, path);
      const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined; // Choosing deletion is a valid resolution.
        throw error;
      });
      if (info) {
        const conflictPath = await realpath(target);
        const rel = relative(canonicalWorktree, conflictPath);
        if (rel === '..' || rel.startsWith('../') || isAbsolute(rel))
          throw new Error(`Unresolved conflict path escapes the assigned worktree: ${path}`);
        if (!info.isFile()) throw new Error(`Conflict resolution must be a regular file or deletion: ${path}`);
        const [, , markerSize] = (await runGit(canonicalWorktree, ['check-attr', '-z', 'conflict-marker-size', '--', path])).split('\0');
        const size = Number(markerSize);
        const minSize = Number.isSafeInteger(size) && size > 0 ? Math.min(size, 7) : 7;
        const markers = new RegExp(`^(?:<{${minSize},}|={${minSize},}|>{${minSize},}|\\|{${minSize},})(?: |\\r?$)`, 'm');
        if (markers.test(await readFile(target, 'utf8')))
          throw new Error(`Resolve the remaining conflict markers before publishing: ${path}`);
      }
    }
    if (rebaseInProgress) {
      await runGit(canonicalWorktree, ['add', '-A']);
      if (await runGit(canonicalWorktree, ['ls-files', '-u']))
        throw new Error('Rebase recovery still has unresolved conflict paths; worktree state is preserved');
      await runGit(canonicalWorktree, ['-c', 'core.editor=true', 'rebase', '--continue']);
      if (await runGit(canonicalWorktree, ['branch', '--show-current']) !== workspace.branch ||
          await runGit(canonicalWorktree, ['ls-files', '-u']))
        throw new Error('Rebase recovery needs further conflict resolution; worktree state is preserved');
    }
    if (!result.finished || !result.verification.length || result.verification.some((item) => item.exit_code !== 0 || !item.argv))
      throw new Error('Publication requires successful argv verification checks');
    const checks = result.verification.map(({ argv }) => argv!);
    checks.forEach(assertVerificationArgv);
    onUpdate({ verification: [] }); // Exploratory results are not publication evidence.
    await runGit(canonicalWorktree, ['add', '-A']);
    const tree = await runGit(canonicalWorktree, ['write-tree']);
    const parent = await runGit(canonicalWorktree, ['rev-parse', 'HEAD']);
    const noTreeChanges = await runGit(workspace.repositoryPath, ['rev-parse', `${parent}^{tree}`]) === tree;
    const upstream = `refs/factory/${mission.id}/upstream`;
    if (pr) await runGit(workspace.repositoryPath, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
      this.gitRemoteUrl ?? workspace.repositoryUrl, `+refs/heads/${workspace.branch}:${upstream}`]);
    const currentPullRequestHead = pr ? await runGit(workspace.repositoryPath, ['rev-parse', upstream]) : undefined;
    const currentPullRequestTree = currentPullRequestHead
      ? await runGit(workspace.repositoryPath, ['rev-parse', `${currentPullRequestHead}^{tree}`]) : undefined;
    const candidateMatchesPullRequestHead = Boolean(pr) && tree === currentPullRequestTree;
    const noOp = candidateMatchesPullRequestHead && result.noChangesJustified === true;
    const scopeDisposition = noOp && workspace.remediationScope ? requireScopeDisposition(result) : undefined;
    // Compare content with the PR, not only local HEAD: failed executions may
    // already have committed their changes in the assigned branch/worktree.
    if (!noOp && (candidateMatchesPullRequestHead || (noTreeChanges && !pr)))
      throw new Error('Engineering execution produced no changes to publish');
    const commitSha = noOp ? currentPullRequestHead! : noTreeChanges ? parent
      : await runGit(workspace.repositoryPath, ['commit-tree', tree, '-p', parent, '-m', `Implement mission: ${mission.title}`]);

    // Check the candidate in a clean checkout with its own temporary index, not
    // in the agent's mutable worktree or with its ignored artifacts/dependencies.
    // Neither Git index is mounted inside the verification sandbox.
    const scratch = await mkdtemp(resolve(canonicalWorktreeRoot, '.verify-'));
    const checkout = resolve(scratch, 'source');
    const snapshotGit = (args: string[]) => git(workspace.repositoryPath, [`--work-tree=${checkout}`, ...args], signal, resolve(scratch, 'index'));
    const finalEvidence: EngineeringResult['verification'] = [];
    try {
      await mkdir(checkout);
      await snapshotGit(['read-tree', tree]);
      await snapshotGit(['checkout-index', '-a']);
      await writeFile(resolve(checkout, '.git'), '', { flag: 'wx' });
      const verifyUnchanged = async () => {
        await snapshotGit(['add', '-u', '--', '.']);
        if (await snapshotGit(['write-tree']) !== tree) throw new Error('Repository content changed while verification was running; publication was refused');
      };
      for (const argv of result.setup ?? []) {
        const setup = await this.commandRunner(argv, { cwd: checkout, timeoutMs: 600_000, signal });
        if (setup.exitCode !== 0) throw new Error(`Verification setup failed: ${verificationEvidence(argv, setup).summary}`);
        await verifyUnchanged();
      }
      for (const argv of checks) {
        const checked = await this.commandRunner(argv, { cwd: checkout, timeoutMs: repositoryCommandTimeoutMs, signal });
        const item: EngineeringResult['verification'][number] = { ...verificationEvidence(argv, checked), commit_sha: commitSha };
        if (item.exit_code === 0) {
          try { await verifyUnchanged(); }
          catch (error) {
            item.exit_code = 1;
            item.summary = error instanceof Error ? error.message : String(error);
          }
        }
        if (item.exit_code === 0 && scopeDisposition) {
          const explanations = scopeDisposition.evidence.filter((entry) => JSON.stringify(entry.argv) === JSON.stringify(argv))
            .map(({ explanation }) => explanation);
          if (explanations.length) item.scope_disposition = { status: scopeDisposition.status, explanations };
        }
        finalEvidence.push(item);
        onUpdate({ verification: [...finalEvidence] });
        if (item.exit_code !== 0) throw new Error(`Verification failed on the publication snapshot: ${item.command}\n${item.summary}`);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    throwIfAborted(signal);
    if (noOp) {
      await runGit(workspace.repositoryPath, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
        this.gitRemoteUrl ?? workspace.repositoryUrl, `+refs/heads/${workspace.branch}:${upstream}`]);
      if (await runGit(workspace.repositoryPath, ['rev-parse', upstream]) !== commitSha)
        throw new Error('The pull-request branch changed during no-op remediation; retry to reassess its current head');
    } else {
      await runGit(workspace.repositoryPath, ['update-ref', `refs/heads/${workspace.branch}`, commitSha, parent]);
    }
    onUpdate({ commit_sha: commitSha });
    const delta = await runGit(workspace.worktreePath, ['rev-list', '--count', `refs/factory/${mission.id}/base..${commitSha}`]);
    if (delta === '0') throw new Error('Engineering execution produced no changes to publish');
    throwIfAborted(signal);
    if (pr) await this.pullRequest(repo, workspace.branch, workspace.baseBranch, pr.number, signal);
    if (!noOp) await runGit(workspace.repositoryPath, ['push', this.gitRemoteUrl ?? workspace.repositoryUrl,
      `${commitSha}:refs/heads/${workspace.branch}`]);

    if (!pr) {
      const verification = finalEvidence.map((item) => `- PASS: \`${item.command.replaceAll('`', '\\`')}\``).join('\n');
      const body = [
        `## Mission objective\n${mission.objective}`,
        `## Requirements\n${mission.requirements.map((item) => `- ${item}`).join('\n') || '- None specified'}`,
        `## Acceptance criteria\n${mission.acceptance_criteria.map((item) => `- ${item}`).join('\n')}`,
        `## Constraints\n${mission.constraints.map((item) => `- ${item}`).join('\n') || '- None specified'}`,
        `## Implementation\n${result.summary}`,
        `## Verification of \`${commitSha}\`\n${verification}`,
        '> This pull request was prepared by the AI-native software factory. It has not been merged.',
      ].join('\n\n');
      throwIfAborted(signal);
      await run('gh', ['pr', 'create', '--repo', repo, '--head', workspace.branch, '--base', workspace.baseBranch,
        '--title', mission.title.slice(0, 240), '--body', body], this.repositoryPath, signal);
    }
    const details = await this.pullRequest(repo, workspace.branch, workspace.baseBranch, pr?.number, signal);
    if (!details) throw new Error('Push succeeded but no matching open pull request was found; retry to reconcile it');
    onUpdate({ pull_request_number: details.number, pull_request_url: details.url, pull_request_title: details.title });
    return { commitSha, pullRequestNumber: details.number, pullRequestUrl: details.url, pullRequestTitle: details.title, noChanges: noOp };
  }
}
