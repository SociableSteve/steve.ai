import { mkdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { EngineeringExecution, Mission } from './missions.ts';
import type { EngineeringResult, EngineeringWorkspace, RepositoryOperations } from './engineering.ts';
import { isVerificationCommand, parseEngineeringCommand, runCommand } from './command.ts';

const processGroups = process.platform !== 'win32';
const repositoryCommandTimeoutMs = 120_000;

function git(cwd: string, args: string[], signal?: AbortSignal) {
  return run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.sshCommand=ssh -F /dev/null', '-c', 'credential.helper=', '-c', 'credential.helper=gh auth git-credential',
    '-c', 'user.name=Factory Engineering Agent', '-c', 'user.email=engineering-agent@users.noreply.github.com',
    '-C', cwd, ...args], cwd, signal);
}

async function gitCommonDirectory(cwd: string, signal?: AbortSignal) {
  return realpath(resolve(cwd, await git(cwd, ['rev-parse', '--git-common-dir'], signal)));
}

async function gitRebaseInProgress(cwd: string, signal?: AbortSignal) {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    try { await stat(resolve(cwd, await git(cwd, ['rev-parse', '--git-path', state], signal))); return true; }
    catch { /* this repository is not in this rebase state */ }
  }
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

function run(program: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('Repository operation cancelled'));
  return new Promise((resolvePromise, reject) => {
    const gitEnvironment = program === 'git' ? {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp',
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? '', GH_TOKEN: process.env.GH_TOKEN ?? '',
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? '', GH_CONFIG_DIR: process.env.GH_CONFIG_DIR ?? '',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1',
    } : process.env;
    const child = spawn(program, args, { cwd, detached: processGroups, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnvironment });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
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
  private readonly commandRunner: typeof runCommand;
  private readonly gitRemoteUrl?: string;

  constructor(options: { repositoryPath?: string; worktreeRoot?: string; baseBranch?: string; commandRunner?: typeof runCommand; gitRemoteUrl?: string }) {
    if (!options.repositoryPath?.trim()) throw new Error('FACTORY_REPOSITORY_PATH must point to a configured GitHub checkout');
    this.repositoryPath = resolve(options.repositoryPath);
    this.baseBranch = options.baseBranch ?? 'main';
    this.worktreeRoot = resolve(options.worktreeRoot ?? resolve(dirname(this.repositoryPath), '.factory-worktrees'));
    this.commandRunner = options.commandRunner ?? runCommand;
    this.gitRemoteUrl = options.gitRemoteUrl;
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
    await runGit(repository, ['fetch', '--prune', this.gitRemoteUrl ?? repositoryUrl,
      `+refs/heads/${this.baseBranch}:refs/remotes/origin/${this.baseBranch}`]);

    let present = false;
    let rebaseConflict: string | undefined;
    try { await stat(worktreePath); present = true; } catch { /* first execution */ }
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
      const currentBranch = await runGit(worktreePath, ['branch', '--show-current']);
      if (existing.pullRequestNumber) {
        if (await gitRebaseInProgress(worktreePath, signal)) {
          rebaseConflict = await runGit(worktreePath, ['status', '--short']);
        } else {
          await runGit(worktreePath, ['fetch', this.gitRemoteUrl ?? repositoryUrl,
            `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
          try {
            await runGit(worktreePath, ['rebase', '--autostash', `origin/${branch}`]);
          } catch (error) {
            if (await gitRebaseInProgress(worktreePath, signal)) {
              rebaseConflict = await runGit(worktreePath, ['status', '--short']);
            } else {
              const restoredBranch = await runGit(worktreePath, ['branch', '--show-current']).catch(() => '');
              if (restoredBranch !== branch) await runGit(worktreePath, ['checkout', branch]);
              throw new Error(`Could not rebase the saved mission branch onto its updated pull-request branch; the assigned branch was restored. ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      }
      if (currentBranch !== branch && !rebaseConflict) throw new Error('Existing mission worktree is not on its assigned feature branch');
    } else {
      const branchExists = await runGit(repository, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
      await runGit(repository, ['worktree', 'add', ...(branchExists ? [] : ['-b', branch]), worktreePath,
        ...(branchExists ? [branch] : [`origin/${this.baseBranch}`])]);
      if (branchExists) await runGit(worktreePath, ['checkout', branch]);
    }
    const currentBranch = await runGit(worktreePath, ['branch', '--show-current']);
    if (!rebaseConflict && (currentBranch === this.baseBranch || currentBranch !== branch))
      throw new Error('Engineering worktrees may only use their assigned feature branch');
    return { repositoryUrl, repositoryPath: repository, worktreePath, branch, baseBranch: this.baseBranch,
      pullRequestNumber: existing.pullRequestNumber, pullRequestUrl: existing.pullRequestUrl, rebaseConflict };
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
      const response = JSON.parse(await run('gh', args, workspace.worktreePath, signal)) as {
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
        const response = JSON.parse(await run('gh', args, workspace.worktreePath, signal)) as {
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
    const branch = await runGit(canonicalWorktree, ['branch', '--show-current']);
    const rebaseInProgress = await gitRebaseInProgress(canonicalWorktree, signal);
    if ((!rebaseInProgress && branch !== workspace.branch) || branch === this.baseBranch)
      throw new Error('Protected branch publication is not allowed');
    const repo = githubRepository(workspace.repositoryUrl);
    if (!workspace.pullRequestNumber) {
      // Recover a successfully-created PR before committing or pushing again.
      const candidates = JSON.parse(await run('gh', ['pr', 'list', '--repo', repo, '--head', workspace.branch,
        '--state', 'all', '--json', 'number,url,title,state,headRefName,baseRefName'], workspace.worktreePath, signal)) as
        { number: number; url: string; title: string; state: string; headRefName: string; baseRefName: string }[];
      if (candidates.length > 1) throw new Error('More than one pull request exists for the assigned feature branch');
      if (candidates.length === 1) {
        const discovered = candidates[0];
        if (discovered.state !== 'OPEN' || discovered.headRefName !== workspace.branch || discovered.baseRefName !== workspace.baseBranch)
          throw new Error('Recovered pull request is not open on the assigned feature and base branches');
        workspace.pullRequestNumber = discovered.number;
        onUpdate({ pull_request_number: discovered.number, pull_request_url: discovered.url, pull_request_title: discovered.title });
      }
    }
    if (workspace.pullRequestNumber) {
      const state = JSON.parse(await run('gh', ['pr', 'view', String(workspace.pullRequestNumber), '--repo', repo, '--json', 'state,headRefName,baseRefName'], workspace.worktreePath, signal)) as { state: string; headRefName: string; baseRefName: string };
      if (state.state !== 'OPEN' || state.headRefName !== workspace.branch || state.baseRefName !== workspace.baseBranch)
        throw new Error('Existing pull request is not open on the assigned feature and base branches');
    }
    throwIfAborted(signal);
    if (rebaseInProgress) {
      // Inspect unmerged files before staging can make unresolved conflicts appear resolved.
      const unmerged = (await runGit(workspace.worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z']))
        .split('\0').filter(Boolean);
      for (const path of unmerged) {
        const conflictPath = await realpath(resolve(workspace.worktreePath, path));
        const conflictRelative = relative(canonicalWorktree, conflictPath);
        if (conflictRelative === '..' || conflictRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(conflictRelative))
          throw new Error(`Unresolved conflict path escapes the assigned worktree: ${path}`);
        if (!(await stat(conflictPath)).isFile()) throw new Error(`Conflict resolution must be a regular file: ${path}`);
        const content = await readFile(conflictPath, 'utf8');
        if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(content))
          throw new Error(`Resolve the remaining rebase conflict markers before publishing: ${path}`);
      }
      if (await runGit(workspace.worktreePath, ['status', '--porcelain'])) await runGit(workspace.worktreePath, ['add', '-A']);
      const unresolved = await runGit(workspace.worktreePath, ['diff', '--name-only', '--diff-filter=U']);
      if (unresolved) throw new Error(`Resolve the remaining rebase conflicts before publishing: ${unresolved}`);
      await runGit(workspace.worktreePath, ['-c', 'core.editor=true', 'rebase', '--continue']);
      if (await gitRebaseInProgress(workspace.worktreePath, signal))
        throw new Error('The saved branch has additional rebase conflicts; worktree state is preserved for another recovery attempt');
      if (await runGit(workspace.worktreePath, ['branch', '--show-current']) !== workspace.branch)
        throw new Error('Rebase recovery did not return to the assigned feature branch');
    }
    if (await runGit(workspace.worktreePath, ['status', '--porcelain'])) await runGit(workspace.worktreePath, ['add', '-A']);
    const unresolved = await runGit(workspace.worktreePath, ['diff', '--name-only', '--diff-filter=U']);
    if (unresolved) throw new Error(`Unresolved repository conflicts cannot be published: ${unresolved}`);
    const evidence = result.verification.filter(({ exit_code }) => exit_code === 0);
    if (!evidence.length || evidence.length !== result.verification.length)
      throw new Error('Publication requires successful verification evidence for every recorded check');
    const verificationCommands = [...new Set(evidence.map(({ command }) => command))];
    if (verificationCommands.some((command) => {
      try { return !isVerificationCommand(parseEngineeringCommand(command)); }
      catch { return true; }
    })) throw new Error('Publication requires recognized test, build, lint, or typecheck commands');
    const verifiedTree = await runGit(workspace.worktreePath, ['write-tree']);
    for (const command of verificationCommands) {
      throwIfAborted(signal);
      const checked = await this.commandRunner(command, { cwd: workspace.worktreePath, timeoutMs: repositoryCommandTimeoutMs, signal });
      if (checked.exitCode !== 0)
        throw new Error(`Verification failed immediately before publication: ${command}`);
      if (await runGit(workspace.worktreePath, ['write-tree']) !== verifiedTree)
        throw new Error('Repository content changed while verification was running; publication was refused');
      try { await runGit(workspace.worktreePath, ['diff', '--quiet']); }
      catch { throw new Error('Repository content changed while verification was running; publication was refused'); }
    }
    throwIfAborted(signal);
    let commitSha = await runGit(workspace.worktreePath, ['rev-parse', 'HEAD']);
    if (await runGit(workspace.worktreePath, ['rev-parse', 'HEAD^{tree}']) !== verifiedTree) {
      await runGit(workspace.worktreePath, ['-c', 'user.name=Factory Engineering Agent', '-c', 'user.email=engineering-agent@users.noreply.github.com',
        'commit', '-m', `Implement mission: ${mission.title}`]);
      commitSha = await runGit(workspace.worktreePath, ['rev-parse', 'HEAD']);
    }
    if (await runGit(workspace.worktreePath, ['rev-parse', 'HEAD^{tree}']) !== verifiedTree)
      throw new Error('Published commit tree does not match the verified repository state');
    onUpdate({ commit_sha: commitSha });
    const delta = await runGit(workspace.worktreePath, ['rev-list', '--count', `origin/${workspace.baseBranch}..HEAD`]);
    if (delta === '0') throw new Error('Engineering execution produced no changes to publish');
    throwIfAborted(signal);
    if (workspace.pullRequestNumber) {
      const current = JSON.parse(await run('gh', ['pr', 'view', String(workspace.pullRequestNumber), '--repo', repo,
        '--json', 'state,headRefName,baseRefName'], workspace.worktreePath, signal)) as { state: string; headRefName: string; baseRefName: string };
      if (current.state !== 'OPEN' || current.headRefName !== workspace.branch || current.baseRefName !== workspace.baseBranch)
        throw new Error('Existing pull request changed or closed during verification; publication was refused');
    }
    await runGit(workspace.worktreePath, ['push', '--set-upstream', this.gitRemoteUrl ?? workspace.repositoryUrl,
      `HEAD:refs/heads/${workspace.branch}`]);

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
    onUpdate({ pull_request_number: details.number, pull_request_url: details.url, pull_request_title: details.title });
    return { commitSha, pullRequestNumber: details.number, pullRequestUrl: details.url, pullRequestTitle: details.title };
  }
}
