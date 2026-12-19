import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { EngineeringExecution, Mission } from './missions.ts';
import type { EngineeringResult, EngineeringWorkspace, RepositoryOperations } from './engineering.ts';

function git(cwd: string, args: string[]) {
  return run('git', ['-C', cwd, ...args], cwd);
}

function run(program: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`${program} ${args.join(' ')} failed (${code}): ${Buffer.concat(stderr).toString('utf8').trim()}`));
      else resolvePromise(Buffer.concat(stdout).toString('utf8').trim());
    });
  });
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

  async prepare(mission: Mission, existing: Partial<EngineeringWorkspace> = {}): Promise<EngineeringWorkspace> {
    const repository = await realpath(this.repositoryPath);
    const root = await git(repository, ['rev-parse', '--show-toplevel']);
    if (await realpath(root) !== repository) throw new Error('Configured path must be the repository root');
    const remote = await git(repository, ['config', '--get', 'remote.origin.url']);
    const repositoryUrl = remote;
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
    await git(repository, ['fetch', '--prune', 'origin', this.baseBranch]);

    let present = false;
    try { await stat(worktreePath); present = true; } catch { /* first execution */ }
    if (present) {
      const canonicalWorktreePath = await realpath(worktreePath);
      const canonicalRelative = relative(canonicalWorktreeRoot, canonicalWorktreePath);
      if (canonicalRelative === '..' || canonicalRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(canonicalRelative))
        throw new Error('Existing worktree resolves outside the configured worktree root');
      const actual = await git(worktreePath, ['rev-parse', '--show-toplevel']);
      if (await realpath(actual) !== await realpath(worktreePath)) throw new Error('Existing worktree path does not match its Git root');
      const currentBranch = await git(worktreePath, ['branch', '--show-current']);
      if (currentBranch !== branch) throw new Error('Existing mission worktree is not on its assigned feature branch');
    } else {
      const branchExists = await git(repository, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false);
      await git(repository, ['worktree', 'add', ...(branchExists ? [] : ['-b', branch]), worktreePath,
        ...(branchExists ? [branch] : [`origin/${this.baseBranch}`])]);
      if (branchExists) await git(worktreePath, ['checkout', branch]);
    }
    const currentBranch = await git(worktreePath, ['branch', '--show-current']);
    if (currentBranch === this.baseBranch || currentBranch !== branch)
      throw new Error('Engineering worktrees may only use their assigned feature branch');
    return { repositoryUrl, repositoryPath: repository, worktreePath, branch, baseBranch: this.baseBranch };
  }

  async publish(mission: Mission, workspace: EngineeringWorkspace, result: EngineeringResult,
    onUpdate: (references: Partial<EngineeringExecution>) => void = () => {}) {
    if (await realpath(workspace.repositoryPath) !== await realpath(this.repositoryPath) ||
      workspace.branch !== `factory/mission/${mission.id}` || workspace.baseBranch !== this.baseBranch ||
      workspace.baseBranch === workspace.branch ||
      await git(workspace.repositoryPath, ['config', '--get', 'remote.origin.url']) !== workspace.repositoryUrl)
      throw new Error('Refusing to publish outside the assigned repository feature branch');
    const branch = await git(workspace.worktreePath, ['branch', '--show-current']);
    if (branch !== workspace.branch || branch === this.baseBranch) throw new Error('Protected branch publication is not allowed');
    const changes = await git(workspace.worktreePath, ['status', '--porcelain']);
    if (changes) {
      await git(workspace.worktreePath, ['add', '-A']);
      await git(workspace.worktreePath, ['-c', 'user.name=Factory Engineering Agent', '-c', 'user.email=engineering-agent@users.noreply.github.com',
        'commit', '-m', `Implement mission: ${mission.title}`]);
    }
    const commitSha = await git(workspace.worktreePath, ['rev-parse', 'HEAD']);
    onUpdate({ commit_sha: commitSha });
    const delta = await git(workspace.worktreePath, ['rev-list', '--count', `origin/${workspace.baseBranch}..HEAD`]);
    if (delta === '0') throw new Error('Engineering execution produced no changes to publish');
    await git(workspace.worktreePath, ['push', '--set-upstream', 'origin', `HEAD:refs/heads/${workspace.branch}`]);

    const repo = githubRepository(workspace.repositoryUrl);
    const prView = ['pr', 'view', workspace.branch, '--repo', repo, '--json', 'number,url,title'];
    let details: { number: number; url: string; title: string };
    try {
      details = JSON.parse(await run('gh', prView, workspace.worktreePath)) as typeof details;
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
      await run('gh', ['pr', 'create', '--repo', repo, '--head', workspace.branch, '--base', workspace.baseBranch,
        '--title', mission.title.slice(0, 240), '--body', body], workspace.worktreePath);
      details = JSON.parse(await run('gh', prView, workspace.worktreePath)) as typeof details;
    }
    onUpdate({ pull_request_number: details.number, pull_request_url: details.url, pull_request_title: details.title });
    return { commitSha, pullRequestNumber: details.number, pullRequestUrl: details.url, pullRequestTitle: details.title };
  }
}
