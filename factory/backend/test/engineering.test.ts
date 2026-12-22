import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createProductOwnerTools, type AgentExecutor, type AgentUsage } from '../src/agent.ts';
import { runCommand } from '../src/command.ts';
import { assertVerificationArgv, createEngineeringTools, isPathInside, usageFromRaw, type EngineeringExecutor, type EngineeringWorkspace, type RepositoryOperations, type VerificationEvidence } from '../src/engineering.ts';
import { ConversationService, HttpError } from '../src/service.ts';
import { GitHubRepositoryOperations } from '../src/repository.ts';
import { createEgressBroker, isPublicIpv4 } from '../src/egress.ts';

const completeUsage: AgentUsage = { requests: 1, input_tokens: 10, cached_input_tokens: 2, output_tokens: 5,
  reasoning_tokens: 1, total_tokens: 15, elapsed_ms: 20, usage_status: 'complete' };
const passed = [{ argv: ['npm', 'test'], command: 'npm test', exit_code: 0, summary: 'All tests passed' }];
let directory: string;
before(async () => { directory = await mkdtemp(join(tmpdir(), 'factory-engineering-')); });
after(async () => { await rm(directory, { recursive: true, force: true }); });
const delay = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test('verification accepts explicit check argv, not shell snippets or inspection', () => {
  assert.doesNotThrow(() => assertVerificationArgv(['npm', '--prefix', 'factory/backend', 'run', 'typecheck']));
  assert.doesNotThrow(() => assertVerificationArgv(['pnpm', '-C', 'factory/backend', 'test']));
  assert.doesNotThrow(() => assertVerificationArgv(['python3', '-m', 'pytest', '-v']));
  assert.doesNotThrow(() => assertVerificationArgv(['go', 'test', '-v', './...']));
  for (const argv of [['ls', '-la'], ['npm', '--version', 'test'], ['npm', 'view', 'test'],
    ['npm', 'test\ntrue'], ['/bin/sh', '-c', 'npm test; true'], ['npm', 'test', '--if-present'],
    ['tsc', '-v'], ['node', '--test', '-v'], ['go', 'test', '--help'], ['ctest', '-N'],
    ['ctest', '--show-only=json-v1'], ['tsc', '--showConfig'], ['python3', '-m', 'pytest', '--fixtures']])
    assert.throws(() => assertVerificationArgv(argv), /actual test, build/);
});

test('isolated egress refuses loopback and private host services', async () => {
  assert.equal(isPublicIpv4('127.0.0.1'), false);
  assert.equal(isPublicIpv4('10.0.0.2'), false);
  assert.equal(isPublicIpv4('169.254.169.254'), false);
  assert.equal(isPublicIpv4('192.168.1.4'), false);
  assert.equal(isPublicIpv4('1.1.1.1'), true);
  const broker = await createEgressBroker();
  try {
    const denied = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(broker.socketPath);
      let output = '';
      socket.on('data', (chunk) => { output += chunk.toString(); });
      socket.on('error', reject);
      socket.on('close', () => resolve(output));
      socket.on('connect', () => socket.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n'));
    });
    assert.match(denied, /^HTTP\/1.1 403/);
  } finally { await broker.close(); }
});

test('isolated command runner hides Git metadata and confines symlinks, credentials, services, and cancellation', async (context) => {
  try { execFileSync('bwrap', ['--version'], { stdio: 'ignore' }); }
  catch { context.skip('bubblewrap is not installed on this test host'); return; }
  const root = join(directory, 'sandbox-worktree');
  const repository = join(directory, 'sandbox-repository');
  await mkdir(repository, { recursive: true });
  execFileSync('git', ['init', repository], { stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Sandbox Test'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'sandbox@example.test'], { cwd: repository });
  execFileSync('git', ['config', 'credential.helper', '!echo host-git-secret'], { cwd: repository });
  await writeFile(join(repository, 'tracked.txt'), 'inside\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repository });
  execFileSync('git', ['commit', '-m', 'Sandbox baseline'], { cwd: repository, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '--detach', root, 'HEAD'], { cwd: repository, stdio: 'ignore' });
  const outside = join(directory, 'sandbox-secret.txt');
  await writeFile(outside, 'secret outside sandbox');
  await symlink(outside, join(root, 'outside-link'));
  const isolated = (command: string, signal?: AbortSignal) => runCommand(command, { cwd: root, timeoutMs: 10_000, signal, network: false });
  const inspect = await isolated('cat tracked.txt && ls -la .git outside-link');
  assert.equal(inspect.exitCode, 0, inspect.stderr);
  assert.doesNotMatch(inspect.stdout, /tracked\.txt/);
  assert.match(inspect.stdout, /outside-link/);
  assert.match(inspect.stdout, /inside/);
  const hiddenGit = await isolated('git status --short');
  assert.notEqual(hiddenGit.exitCode, 0);
  const gitConfig = await isolated('git config --local --get credential.helper');
  assert.notEqual(gitConfig.exitCode, 0);
  const hostAccounts = await isolated('cat /etc/passwd');
  assert.doesNotMatch(hostAccounts.stdout, new RegExp(`${process.env.USER ?? 'steve'}:`, 'i'));
  assert.doesNotMatch(hostAccounts.stdout, /host-git-secret/);
  const grep = await isolated('grep -n -C 3 inside tracked.txt');
  assert.equal(grep.exitCode, 0, grep.stderr);
  assert.match(grep.stdout, /inside/);
  const secretName = 'FACTORY_SANDBOX_SECRET_REGRESSION';
  const previousSecret = process.env[secretName];
  process.env[secretName] = 'must-not-enter-worktree';
  try {
    const environment = await isolated(`printenv ${secretName}`);
    assert.notEqual(environment.exitCode, 0);
    assert.doesNotMatch(environment.stdout, /must-not-enter-worktree/);
  } finally {
    if (previousSecret === undefined) delete process.env[secretName];
    else process.env[secretName] = previousSecret;
  }
  const hostService = createServer((socket) => socket.end('host-only-service-secret'));
  await new Promise<void>((resolve) => hostService.listen(0, '127.0.0.1', resolve));
  try {
    const port = (hostService.address() as { port: number }).port;
    const hostAccess = await runCommand(`node -e "require('node:net').connect(${port},'127.0.0.1').on('connect',()=>{console.log('host-service');process.exit(0)}).on('error',()=>process.exit(3))"`,
      { cwd: root, timeoutMs: 10_000 });
    assert.equal(hostAccess.exitCode, 3, hostAccess.stderr);
    assert.doesNotMatch(hostAccess.stdout, /host-service-secret|host-service/);
  } finally { await new Promise<void>((resolve) => hostService.close(() => resolve())); }
  const escape = await isolated('cat outside-link');
  assert.notEqual(escape.exitCode, 0);
  assert.doesNotMatch(escape.stdout, /secret outside sandbox/);
  const metadata = await isolated('printf "redirect" > .git/config');
  assert.notEqual(metadata.exitCode, 0);
  const removeMetadata = await isolated('rm -f .git');
  assert.notEqual(removeMetadata.exitCode, 0);
  assert.equal(execFileSync('git', ['status', '--short'], { cwd: root, encoding: 'utf8' }).trim(), '?? outside-link');
  const gitMutation = await isolated("g''it config --local engineering.test escaped");
  assert.notEqual(gitMutation.exitCode, 0);
  assert.equal(execFileSync('git', ['config', '--local', '--get', 'core.repositoryformatversion'], { cwd: root, encoding: 'utf8' }).trim(), '0');
  const controller = new AbortController();
  const pending = isolated('sleep 30', controller.signal);
  setTimeout(() => controller.abort(), 50);
  assert.equal((await pending).exitCode, 130);
});

test('streamed response_done raw usage accumulates snake_case token details', () => {
  const usage = usageFromRaw({ response: { rawUsage: {
    input_tokens: 100, output_tokens: 30, total_tokens: 130,
    input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 7 },
  } } }, { requests: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
    reasoning_tokens: 0, total_tokens: 0, elapsed_ms: 0, usage_status: 'partial' });
  assert.deepEqual({ requests: usage.requests, input_tokens: usage.input_tokens, cached_input_tokens: usage.cached_input_tokens,
    output_tokens: usage.output_tokens, reasoning_tokens: usage.reasoning_tokens, total_tokens: usage.total_tokens },
  { requests: 1, input_tokens: 100, cached_input_tokens: 5, output_tokens: 30, reasoning_tokens: 7, total_tokens: 130 });
});

test('the engineering namespace installs a locked public dependency in a clean workspace', async (context) => {
  if (process.env.FACTORY_TEST_REGISTRY !== '1') { context.skip('enable external registry smoke with FACTORY_TEST_REGISTRY=1'); return; }
  try { execFileSync('bwrap', ['--version'], { stdio: 'ignore' }); }
  catch { context.skip('bubblewrap is not installed on this test host'); return; }
  const root = join(directory, 'registry-smoke');
  await mkdir(root);
  await writeFile(join(root, '.git'), '');
  const { packages } = JSON.parse(await readFile(new URL('../../../package-lock.json', import.meta.url), 'utf8'));
  const lockedZod = packages['node_modules/zod'];
  const manifest = { name: 'registry-smoke', version: '1.0.0', dependencies: { zod: lockedZod.version } };
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ name: manifest.name, version: manifest.version,
    lockfileVersion: 3, packages: { '': manifest, 'node_modules/zod': lockedZod } }));
  const install = await runCommand(['npm', 'ci', '--ignore-scripts', '--no-audit',
    '--registry=https://registry.npmjs.org', '--fetch-retries=0'], { cwd: root, timeoutMs: 60_000 });
  assert.equal(install.exitCode, 0, install.stderr || install.error);
  const requireDependency = await runCommand(['node', '-e', 'require("zod").z.string().parse("ok")'],
    { cwd: root, timeoutMs: 10_000, network: false });
  assert.equal(requireDependency.exitCode, 0, requireDependency.stderr || requireDependency.error);
});

function readyMission(service: ConversationService, title: string) {
  const conversation = service.createConversation();
  return service.createMission(conversation.id, { title, objective: `Implement ${title}`,
    requirements: ['Keep existing behavior'], acceptance_criteria: [`${title} works`], constraints: ['Do not change main'], status: 'ready' });
}
function fakeRepository(root: string, calls: { prepared: Partial<EngineeringWorkspace>[] }) : RepositoryOperations {
  return {
    async prepare(mission, existing = {}) {
      const worktreePath = existing.worktreePath ?? join(root, 'isolated-worktrees', mission.id);
      calls.prepared.push({ ...existing, worktreePath });
      return { repositoryUrl: 'https://github.com/example/project.git', repositoryPath: root,
        worktreePath,
        branch: `factory/mission/${mission.id}`, baseBranch: 'main',
        pullRequestNumber: existing.pullRequestNumber, pullRequestUrl: existing.pullRequestUrl };
    },
    async reviewFeedback() { return 'No outstanding review findings.'; },
    async publish(mission, workspace, result) {
      assert.equal(workspace.branch, `factory/mission/${mission.id}`);
      assert.notEqual(workspace.branch, workspace.baseBranch);
      return { commitSha: `commit-${mission.id.slice(0, 8)}`, pullRequestNumber: 42,
        pullRequestUrl: `https://github.com/example/project/pull/42`, pullRequestTitle: mission.title,
        noChanges: result.noChangesJustified === true };
    },
  };
}
function makeService(name: string, executor: EngineeringExecutor, repository = fakeRepository(directory, { prepared: [] }), options: { concurrency?: number; maxTokens?: number } = {}) {
  const chatExecutor: AgentExecutor = { async run() { return completeUsage; } };
  return new ConversationService({ databasePath: join(directory, name), executor: chatExecutor, model: 'owner-model',
    engineeringExecutor: executor, engineeringRepository: repository, maxConcurrentEngineering: options.concurrency,
    engineeringMaxTokens: options.maxTokens });
}
async function waitFor(service: ConversationService, id: string, statuses: string[]) {
  for (let i = 0; i < 200; i++) {
    const execution = service.getEngineeringExecution(id);
    if (execution && statuses.includes(execution.status)) return execution;
    await delay();
  }
  assert.fail(`Mission execution did not reach ${statuses.join(', ')}`);
}

test('Product Owner deterministically commissions only actionable missions without inheriting conversation state', async () => {
  const entered: { missionId: string; workspace: EngineeringWorkspace }[] = [];
  const executor: EngineeringExecutor = { async run(mission, workspace, progress, usage, verification) {
    entered.push({ missionId: mission.id, workspace });
    progress('Inspected repository instructions');
    usage(completeUsage);
    verification(passed);
    return { summary: 'Implemented and verified the ready objective.', verification: passed, finished: true };
  } };
  const service = makeService('commission.sqlite', executor);
  try {
    const draft = readyMission(service, 'Draft');
    service.refineMission(draft.id, { status: 'draft' });
    const tools = createProductOwnerTools(service, draft.conversation_id, 'engineering-test-turn');
    const commission = tools.find(({ name }) => name === 'commission_mission')!;
    assert.equal(await commission.invoke({} as never, JSON.stringify({ mission_id: draft.id })), 'An error occurred while running the tool.');
    assert.equal(service.getEngineeringExecution(draft.id), null);
    service.refineMission(draft.id, { status: 'ready' });
    const result = await commission.invoke({} as never, JSON.stringify({ mission_id: draft.id }));
    assert.equal((result as unknown as { status: string }).status, 'queued');
    assert.equal((await waitFor(service, draft.id, ['completed'])).pull_request_url, 'https://github.com/example/project/pull/42');
    assert.equal(await commission.invoke({} as never, JSON.stringify({ mission_id: draft.id })), 'An error occurred while running the tool.');
    assert.equal(service.getEngineeringExecution(draft.id)?.attempt, 1);
    assert.equal(entered.length, 1);
    assert.equal(entered[0].missionId, draft.id);
    assert.equal(entered[0].workspace.branch, `factory/mission/${draft.id}`);
    const persisted = service.getMission(draft.id).engineering_execution!;
    assert.deepEqual(persisted.verification, passed);
    assert.equal(persisted.commit_sha, `commit-${draft.id.slice(0, 8)}`);
    assert.equal(persisted.usage.total_tokens, 15);
    assert.equal(service.getMission(draft.id).engineering_usage.usage_status, 'complete');
    assert.equal(persisted.progress.some(({ message }) => message.includes('Inspected repository')), true);
  } finally { await service.close(); }
});

test('independent missions execute concurrently while duplicate commissioning is rejected', async () => {
  const bothEntered = new Promise<void>((resolve) => {
    let count = 0;
    (globalThis as typeof globalThis & { __engineeringEntered?: () => void }).__engineeringEntered = () => { if (++count === 2) resolve(); };
  });
  const gates = new Map<string, () => void>();
  let running = 0;
  let peak = 0;
  const executor: EngineeringExecutor = { run(mission, _workspace, _progress, usage, verification, signal) {
    running++;
    peak = Math.max(peak, running);
    (globalThis as typeof globalThis & { __engineeringEntered?: () => void }).__engineeringEntered?.();
    return new Promise((resolve, reject) => {
      gates.set(mission.id, () => { running--; usage(completeUsage); verification(passed); resolve({ summary: 'Done', verification: passed, finished: true }); });
      signal.addEventListener('abort', () => { running--; reject(new Error('cancelled')); }, { once: true });
    });
  } };
  const service = makeService('concurrent-engineering.sqlite', executor, fakeRepository(directory, { prepared: [] }), { concurrency: 2 });
  try {
    const first = readyMission(service, 'One');
    const second = readyMission(service, 'Two');
    service.commissionMission(first.id);
    await assert.rejects(async () => service.commissionMission(first.id), (error: unknown) => error instanceof HttpError && error.statusCode === 409);
    service.commissionMission(second.id);
    await bothEntered;
    assert.equal(peak, 2);
    assert.notEqual(service.getEngineeringExecution(first.id)?.worktree_path, service.getEngineeringExecution(second.id)?.worktree_path);
    gates.get(first.id)!(); gates.get(second.id)!();
    await waitFor(service, first.id, ['completed']);
    await waitFor(service, second.id, ['completed']);
  } finally {
    delete (globalThis as typeof globalThis & { __engineeringEntered?: () => void }).__engineeringEntered;
    await service.close();
  }
});

test('queued engineering work is rejected if its mission is refined back to draft before a slot opens', async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstMissionId = '';
  const prepared: Partial<EngineeringWorkspace>[] = [];
  const repository = fakeRepository(directory, { prepared });
  const entered = new Promise<void>((resolve) => { (globalThis as typeof globalThis & { __firstEngineeringReady?: () => void }).__firstEngineeringReady = resolve; });
  const executor: EngineeringExecutor = { async run(mission, _workspace, _progress, usage, verification) {
    if (mission.id === firstMissionId) {
      (globalThis as typeof globalThis & { __firstEngineeringReady?: () => void }).__firstEngineeringReady?.();
      await firstGate;
    }
    usage(completeUsage); verification(passed);
    return { summary: 'Done', verification: passed, finished: true };
  } };
  const service = makeService('queued-readiness.sqlite', executor, repository, { concurrency: 1 });
  try {
    const first = readyMission(service, 'Occupies engineering slot');
    firstMissionId = first.id;
    const second = readyMission(service, 'Must remain actionable');
    service.commissionMission(first.id);
    await entered;
    service.commissionMission(second.id);
    service.refineMission(second.id, { status: 'draft' });
    releaseFirst();
    await waitFor(service, first.id, ['completed']);
    const rejected = await waitFor(service, second.id, ['failed']);
    assert.match(rejected.error ?? '', /no longer ready/i);
    assert.equal(prepared.length, 1);
  } finally {
    delete (globalThis as typeof globalThis & { __firstEngineeringReady?: () => void }).__firstEngineeringReady;
    await service.close();
  }
});

test('failed executions retain incremental usage and resume on the same worktree and branch', async () => {
  const calls: { prepared: Partial<EngineeringWorkspace>[] } = { prepared: [] };
  const repository = fakeRepository(directory, calls);
  let attempt = 0;
  const executor: EngineeringExecutor = { get model() { return `engineering-model-${attempt + 1}`; }, async run(_mission, _workspace, _progress, usage, verification) {
    attempt++;
    usage({ ...completeUsage, requests: 2, total_tokens: 31, usage_status: 'partial' });
    if (attempt !== 2) verification([{ command: 'npm test', exit_code: attempt < 3 ? 1 : 0, summary: attempt < 3 ? `Attempt ${attempt} test failure` : 'Tests pass after fix' }]);
    if (attempt < 3) throw new Error('temporary model interruption');
    return { summary: 'Fixed the test failure and completed the implementation.', verification: passed, finished: true };
  } };
  const service = makeService('recovery.sqlite', executor, repository);
  try {
    const mission = readyMission(service, 'Recovery');
    service.commissionMission(mission.id);
    const failed = await waitFor(service, mission.id, ['failed']);
    assert.equal(failed.model, 'engineering-model-1');
    assert.equal(failed.usage.total_tokens, 31);
    assert.equal(failed.verification[0].exit_code, 1);
    service.commissionMission(mission.id);
    const secondFailed = await waitFor(service, mission.id, ['failed']);
    assert.equal(secondFailed.usage.total_tokens, 62);
    assert.deepEqual(secondFailed.verification, []);
    service.commissionMission(mission.id);
    const done = await waitFor(service, mission.id, ['completed']);
    assert.equal(done.attempt, 3);
    assert.equal(done.model, 'engineering-model-3');
    assert.deepEqual(done.attempt_history.map(({ model }) => model), ['engineering-model-1', 'engineering-model-2']);
    assert.equal(done.usage.total_tokens, 93);
    assert.equal(done.attempt_history.length, 2);
    assert.equal(done.attempt_history[0].status, 'failed');
    assert.equal(done.attempt_history[0].verification[0].summary, 'Attempt 1 test failure');
    assert.equal(done.attempt_history[0].outcome, 'temporary model interruption');
    assert.equal(done.attempt_history[1].usage.total_tokens, 31);
    assert.deepEqual(done.attempt_history[1].verification, []);
    assert.equal(done.usage.usage_status, 'partial');
    assert.equal(service.getMission(mission.id).engineering_usage.usage_status, 'partial');
    assert.equal(calls.prepared.length, 3);
    assert.equal(calls.prepared[1].worktreePath, calls.prepared[0].worktreePath);
    assert.equal(calls.prepared[2].worktreePath, calls.prepared[0].worktreePath);
    assert.equal(done.verification[0].exit_code, 0);
  } finally { await service.close(); }
});

test('budget exhaustion is persisted with partial usage and remains resumable', async () => {
  let runs = 0;
  const executor: EngineeringExecutor = { async run(_mission, _workspace, _progress, usage, _verification, signal) {
    runs++;
    usage({ ...completeUsage, total_tokens: runs === 1 ? 21 : 5, usage_status: 'partial' });
    if (signal.aborted) throw new Error('cancelled by token budget');
    _verification(passed);
    return { summary: 'Done', verification: passed, finished: true };
  } };
  const service = makeService('budget.sqlite', executor, fakeRepository(directory, { prepared: [] }), { maxTokens: 20 });
  try {
    const mission = readyMission(service, 'Budget');
    service.commissionMission(mission.id);
    const exhausted = await waitFor(service, mission.id, ['budget_exhausted']);
    assert.equal(exhausted.usage.total_tokens, 21);
    assert.equal(exhausted.usage.usage_status, 'partial');
    service.commissionMission(mission.id);
    const resumed = await waitFor(service, mission.id, ['completed']);
    assert.equal(resumed.usage.total_tokens, 26);
    assert.equal(resumed.attempt, 2);
    assert.equal(runs, 2);
  } finally { await service.close(); }
});

test('commit references are persisted before pull-request creation can fail', async () => {
  const base = fakeRepository(directory, { prepared: [] });
  const repository: RepositoryOperations = { ...base, async publish(_mission, _workspace, _result, onUpdate) {
    onUpdate?.({ commit_sha: 'persisted-before-pr' });
    throw new Error('GitHub pull request service unavailable');
  } };
  const executor: EngineeringExecutor = { async run(_mission, _workspace, _progress, usage, verification) {
    usage(completeUsage); verification(passed);
    return { summary: 'Implemented and tested.', verification: passed, finished: true };
  } };
  const service = makeService('publish-recovery.sqlite', executor, repository);
  try {
    const mission = readyMission(service, 'Publish recovery');
    service.commissionMission(mission.id);
    const failed = await waitFor(service, mission.id, ['failed']);
    assert.equal(failed.commit_sha, 'persisted-before-pr');
    assert.match(failed.error ?? '', /pull request service unavailable/i);
  } finally { await service.close(); }
});

test('a justified no-op remediation completes with a durable disposition and verification evidence', async () => {
  let attempt = 0;
  const executor: EngineeringExecutor = { async run(_mission, _workspace, _progress, usage, verification) {
    attempt++;
    usage(completeUsage);
    verification(passed);
    return { summary: attempt === 1 ? 'Implemented the mission.'
      : 'Reviewed each finding: the change is already present or the request is not applicable. No code change is justified.',
      verification: passed, finished: true, noChangesJustified: attempt === 2 };
  } };
  const service = makeService('no-op-remediation.sqlite', executor);
  try {
    const mission = readyMission(service, 'No-op remediation');
    service.commissionMission(mission.id);
    await waitFor(service, mission.id, ['completed']);
    service.remediateMission(mission.id);
    const done = await waitFor(service, mission.id, ['completed']);
    assert.equal(done.pull_request_number, 42);
    assert.deepEqual(done.verification, passed);
    assert.ok(done.progress.some(({ message }) => message.includes('No-op remediation completed: no code changes were justified')));
    assert.ok(done.progress.some(({ message }) => message.includes('each finding')));
  } finally { await service.close(); }
});

test('Product Owner can repeatedly recover failed PR remediation without losing history, usage, or workspace ownership', async () => {
  const prepared: Partial<EngineeringWorkspace>[] = [];
  const base = fakeRepository(directory, { prepared });
  let publishAttempts = 0;
  const repository: RepositoryOperations = {
    ...base,
    async prepare(mission, existing = {}, signal) {
      const workspace = await base.prepare(mission, existing, signal);
      return { ...workspace, pullRequestNumber: existing.pullRequestNumber, pullRequestUrl: existing.pullRequestUrl };
    },
    async publish(_mission, workspace, result) {
      publishAttempts++;
      if (publishAttempts > 1) {
        assert.equal(workspace.pullRequestNumber, 42);
        assert.equal(result.noChangesJustified, true);
      }
      if (publishAttempts === 2)
        throw new Error('No-op disposition requires an unchanged candidate tree at the current existing pull-request head');
      return { commitSha: `recovered-${publishAttempts}`, pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/example/project/pull/42', pullRequestTitle: 'Existing PR', noChanges: false };
    },
  };
  let run = 0;
  const scope = 'Replace the wording gate, preserving deterministic mission and repository safeguards.';
  const observedScopes: (string | undefined)[] = [];
  const executor: EngineeringExecutor = { async run(_mission, workspace, _progress, onUsage, onVerification) {
    run++;
    observedScopes.push(workspace.remediationScope);
    onUsage({ ...completeUsage, total_tokens: 10 });
    onVerification(passed);
    if (run === 3) throw new Error('simulated interrupted retry');
    return { summary: run === 1 ? 'Initial implementation' : 'Reviewed the existing implementation; no further edits were needed.',
      verification: passed, finished: true, noChangesJustified: run !== 1 };
  } };
  let service = makeService('repeated-remediation-recovery.sqlite', executor, repository);
  try {
    const mission = readyMission(service, 'Repeated remediation recovery');
    service.commissionMission(mission.id);
    const initial = await waitFor(service, mission.id, ['completed']);
    assert.equal(initial.pull_request_number, 42);

    const invoke = (userMessage: string, scope: string | null, missionId = mission.id) =>
      createProductOwnerTools(service, mission.conversation_id, 'engineering-commission-turn', userMessage)
        .find(({ name }) => name === 'remediate_mission')!.invoke({} as never, JSON.stringify({ mission_id: missionId, scope }));
    assert.throws(() => service.remediateMission(mission.id, ' '.repeat(3)), /Remediation scope must be/);
    assert.throws(() => service.remediateMission(mission.id, 'x'.repeat(8_001)), /Remediation scope must be/);
    const naturalRequest = 'Can we get the concerns on PR #42 sorted out without weakening any safeguards?';
    const draft = service.createMission(mission.conversation_id, { title: 'Draft', objective: 'Not yet actionable' });
    const readyWithoutPr = readyMission(service, 'Uncommissioned');
    assert.match(String(await invoke(naturalRequest, scope, draft.id)), /Only ready missions/);
    assert.match(String(await invoke(naturalRequest, scope, readyWithoutPr.id)), /existing pull request/);
    assert.match(String(await invoke(naturalRequest, scope, '00000000-0000-4000-8000-000000000001')), /Mission not found/);
    assert.deepEqual(service.getEngineeringExecutions(mission.id), [initial]);
    const firstRetry = await invoke(naturalRequest, scope) as unknown as { execution_id: string; status: string };
    assert.equal(firstRetry.status, 'queued');
    const noOpRejected = await waitFor(service, mission.id, ['failed']);
    assert.match(noOpRejected.error ?? '', /unchanged candidate tree/);

    await service.close();
    service = makeService('repeated-remediation-recovery.sqlite', executor, repository);
    const secondRetry = await invoke('Retry the remediation.', null) as unknown as { execution_id: string; status: string };
    assert.equal(secondRetry.status, 'queued');
    const interrupted = await waitFor(service, mission.id, ['failed']);
    assert.match(interrupted.error ?? '', /simulated interrupted retry/);

    const thirdRetry = await invoke('Retry the remediation.', null) as unknown as { execution_id: string; status: string };
    assert.equal(thirdRetry.status, 'queued');
    const recovered = await waitFor(service, mission.id, ['completed']);
    assert.equal(recovered.pull_request_number, 42);
    assert.equal(recovered.pull_request_url, 'https://github.com/example/project/pull/42');
    assert.equal(recovered.branch, initial.branch);
    assert.equal(recovered.worktree_path, initial.worktree_path);
    assert.equal(recovered.usage.total_tokens, 10);

    const refreshed = service.getMission(mission.id);
    assert.equal(refreshed.engineering_executions.length, 4);
    assert.deepEqual(refreshed.engineering_executions.map(({ status }) => status),
      ['completed', 'failed', 'failed', 'completed']);
    assert.deepEqual(refreshed.engineering_executions.map(({ usage }) => usage.total_tokens), [10, 10, 10, 10]);
    assert.equal(refreshed.engineering_usage.total_tokens, 40);
    assert.ok(recovered.progress.some(({ message }) => message.includes('Previously implemented changes were verified and published')));
    assert.equal(new Set(prepared.map(({ worktreePath }) => worktreePath)).size, 1);
    assert.equal(new Set(refreshed.engineering_executions.map(({ branch }) => branch)).size, 1);
    assert.equal(new Set(refreshed.engineering_executions.map(({ worktree_path }) => worktree_path)).size, 1);
    assert.equal(publishAttempts, 3);
    assert.deepEqual(observedScopes, [undefined, scope, scope, scope]);
    assert.equal(refreshed.objective, mission.objective, 'execution scope must not rewrite the mission brief');
  } finally { await service.close(); }
});

test('shutdown holds database ownership until cancelled publication drains', async () => {
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const cleanup = new Promise<void>((resolve) => { release = resolve; });
  let publicationSignal: AbortSignal | undefined;
  const repository: RepositoryOperations = { ...fakeRepository(directory, { prepared: [] }),
    async publish(_mission, _workspace, _result, onUpdate, signal) {
      publicationSignal = signal;
      started();
      await cleanup;
      onUpdate?.({ commit_sha: 'late-update' });
      return { commitSha: 'late-update', pullRequestNumber: 42, pullRequestUrl: 'late-url', pullRequestTitle: 'Late', noChanges: false };
    } };
  const executor: EngineeringExecutor = { async run() { return { summary: 'Verified', verification: passed, finished: true }; } };
  const service = makeService('shutdown-publication.sqlite', executor, repository);
  try {
    const mission = readyMission(service, 'Interrupted publication');
    service.commissionMission(mission.id);
    await entered;
    const closing = service.close();
    assert.equal(publicationSignal?.aborted, true);
    await delay(1100); // Past the model shutdown grace period.
    assert.throws(() => makeService('shutdown-publication.sqlite', executor, repository), /already owned/i);
    release();
    await closing;
    const restarted = makeService('shutdown-publication.sqlite', executor, repository);
    try {
      const interrupted = restarted.getEngineeringExecution(mission.id)!;
      assert.equal(interrupted.status, 'failed');
      assert.equal(interrupted.commit_sha, null);
      assert.equal(interrupted.pull_request_number, null);
    } finally { await restarted.close(); }
  } finally { release(); await service.close(); }
});

test('engineering file tools reject traversal, symlink escapes, and git metadata access', async (context) => {
  try { execFileSync('bwrap', ['--version'], { stdio: 'ignore' }); }
  catch { context.skip('bubblewrap is not installed on this test host'); return; }
  const root = join(directory, 'worktree-boundary');
  const outside = join(directory, 'outside-secret.txt');
  await mkdir(root, { recursive: true });
  await (await import('node:fs/promises')).writeFile(outside, 'secret', 'utf8');
  await symlink(outside, join(root, 'outside-link'));
  await symlink(join(directory, 'missing-outside-target'), join(root, 'dangling-link'));
  const verification: VerificationEvidence[] = [];
  const workspace: EngineeringWorkspace = { repositoryUrl: 'https://github.com/example/project.git', repositoryPath: root,
    worktreePath: root, branch: 'factory/mission/test', baseBranch: 'main' };
  const tools = createEngineeringTools(workspace, () => {}, new AbortController().signal, (item) => verification.push(item));
  const call = async (name: string, input: object) => tools.find((item) => item.name === name)!.invoke({} as never, JSON.stringify(input));
  await call('write_file', { path: 'new.txt', content: 'inside' });
  assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'inside');
  assert.equal(isPathInside(root, outside), false);
  assert.equal(await call('read_file', { path: '../outside-secret.txt' }), 'An error occurred while running the tool.');
  assert.equal(await call('write_file', { path: outside, content: 'overwrite' }), 'An error occurred while running the tool.');
  assert.equal(await call('read_file', { path: 'outside-link' }), 'An error occurred while running the tool.');
  assert.equal(await call('write_file', { path: 'outside-link', content: 'overwrite' }), 'An error occurred while running the tool.');
  assert.equal(await call('write_file', { path: 'dangling-link', content: 'overwrite' }), 'An error occurred while running the tool.');
  assert.equal(await call('read_file', { path: '.git/config' }), 'An error occurred while running the tool.');
  assert.equal(await call('write_file', { path: '.git', content: 'gitdir: /tmp/redirect' }), 'An error occurred while running the tool.');
  const exploration = JSON.parse(await call('execute_command', { command: 'printf "development command"', timeoutMs: null }) as string);
  assert.equal(exploration.exitCode, 0);
  await call('finish_engineering', { summary: 'Claimed success', verification: passed });
  assert.deepEqual(verification, []);
  assert.equal(await readFile(outside, 'utf8'), 'secret');
});

test('GitHub repository operations create isolated mission worktrees without changing the base branch', async (context) => {
  try { execFileSync('bwrap', ['--version'], { stdio: 'ignore' }); }
  catch { context.skip('bubblewrap is not installed on this test host'); return; }
  const remote = join(directory, 'origin.git');
  const checkout = join(directory, 'authorized-checkout');
  const worktrees = join(directory, 'mission-worktrees');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote], { stdio: 'ignore' });
  execFileSync('git', ['clone', remote, checkout], { stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Factory Test'], { cwd: checkout });
  execFileSync('git', ['config', 'user.email', 'factory-test@example.com'], { cwd: checkout });
  await (await import('node:fs/promises')).writeFile(join(checkout, 'README.md'), 'Base branch\n', 'utf8');
  await writeFile(join(checkout, '.gitattributes'), 'implementation.txt conflict-marker-size=6\n');
  execFileSync('git', ['add', 'README.md', '.gitattributes'], { cwd: checkout });
  execFileSync('git', ['commit', '-m', 'Initial base'], { cwd: checkout, stdio: 'ignore' });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: checkout, stdio: 'ignore' });
  execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/example/repo.git'], { cwd: checkout });

  const verificationRuns: string[] = [];
  let replayedFile: string | undefined;
  let alterDuringVerification = false;
  let checkStarted: (() => void) | undefined;
  const operations = new GitHubRepositoryOperations({ repositoryPath: checkout, worktreeRoot: worktrees, gitRemoteUrl: remote,
    commandRunner: async (command, options) => {
      verificationRuns.push(Array.isArray(command) ? command.join(' ') : command);
      checkStarted?.();
      replayedFile = await readFile(join(options.cwd, 'replayed.txt'), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      const checked = await runCommand(command, { ...options, network: false });
      if (alterDuringVerification) await writeFile(join(options.cwd, 'implementation.txt'), 'changed after check\n');
      return checked;
    } });
  const service = makeService('actual-worktrees.sqlite', { async run() { return { summary: '', verification: [], finished: false }; } });
  try {
    const firstMission = readyMission(service, 'First isolated mission');
    const secondMission = readyMission(service, 'Second isolated mission');
    const nestedWorktreeRoot = new GitHubRepositoryOperations({ repositoryPath: checkout, worktreeRoot: join(checkout, '.worktrees') });
    await assert.rejects(nestedWorktreeRoot.prepare(firstMission), /outside the authorized repository/i);
    execFileSync('git', ['config', '--add', 'url.file:///unauthorized.insteadOf', 'https://github.com/example/repo.git'], { cwd: checkout });
    await assert.rejects(operations.prepare(firstMission), /rewrite rules/i);
    execFileSync('git', ['config', '--unset-all', 'url.file:///unauthorized.insteadOf'], { cwd: checkout });
    execFileSync('git', ['config', 'filter.hostile.clean', 'touch /tmp/hostile-filter-ran'], { cwd: checkout });
    await assert.rejects(operations.prepare(firstMission), /Git filters/i);
    execFileSync('git', ['config', '--unset-all', 'filter.hostile.clean'], { cwd: checkout });
    execFileSync('git', ['config', 'merge.hostile.driver', 'touch /tmp/hostile-merge-driver-ran'], { cwd: checkout });
    await assert.rejects(operations.prepare(firstMission), /external drivers/i);
    execFileSync('git', ['config', '--unset-all', 'merge.hostile.driver'], { cwd: checkout });
    await mkdir(join(worktrees, firstMission.id), { recursive: true });
    const first = await operations.prepare(firstMission);
    const second = await operations.prepare(secondMission);
    await writeFile(join(first.worktreePath, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test' } }));
    await mkdir(join(first.worktreePath, 'test'), { recursive: true });
    await writeFile(join(first.worktreePath, 'test', 'verification.test.js'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('published state is tested in the isolated worktree', () => assert.equal(2 + 2, 4));\n");
    const otherCheckout = join(directory, 'other-checkout');
    execFileSync('git', ['clone', remote, otherCheckout], { stdio: 'ignore' });
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/example/repo.git'], { cwd: otherCheckout });
    const otherRepository = new GitHubRepositoryOperations({ repositoryPath: otherCheckout, worktreeRoot: worktrees, gitRemoteUrl: remote });
    await assert.rejects(otherRepository.prepare(firstMission, first), /different configured repository/i);
    const fileTools = createEngineeringTools(first, () => {}, new AbortController().signal, () => {});
    const readFileTool = fileTools.find(({ name }) => name === 'read_file')!;
    await symlink(join(checkout, '.git'), join(first.worktreePath, 'git-metadata-link'));
    assert.equal(await readFileTool.invoke({} as never, JSON.stringify({ path: '.git' })), 'An error occurred while running the tool.');
    assert.equal(await readFileTool.invoke({} as never, JSON.stringify({ path: 'git-metadata-link/config' })), 'An error occurred while running the tool.');
    await rm(join(first.worktreePath, 'git-metadata-link'), { force: true });
    assert.equal(first.branch, `factory/mission/${firstMission.id}`);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: first.worktreePath, encoding: 'utf8' }).trim(), first.branch);
    assert.notEqual(first.worktreePath, second.worktreePath);
    assert.notEqual(first.branch, second.branch);
    await assert.rejects(operations.publish(firstMission, { ...first, baseBranch: 'develop' },
      { summary: 'Invalid target', verification: passed, finished: true }), /outside the assigned repository/i);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: checkout, encoding: 'utf8' }).trim(), 'main');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: checkout, encoding: 'utf8' }).trim(), '');
    await assert.rejects(operations.prepare(firstMission, { worktreePath: join(directory, 'outside-worktree') }), /outside/i);
    await writeFile(join(first.worktreePath, 'implementation.txt'), 'mission change\n', 'utf8');
    const bin = join(directory, 'mock-gh-bin');
    await mkdir(bin, { recursive: true });
    const marker = join(directory, 'mock-gh-pr-created');
    const gh = join(bin, 'gh');
    const ghScript = `#!/bin/sh
if [ "$1 $2" = "pr list" ]; then
  if [ -f "$TEST_GH_PR_FILE" ]; then printf '[{"number":42,"url":"https://github.com/example/repo/pull/42","title":"Mission PR","state":"OPEN","headRefName":"%s","baseRefName":"main","isCrossRepository":false}]\\n' "$TEST_GH_HEAD"; else echo '[]'; fi
  exit 0
fi
if [ "$1 $2" = "api graphql" ]; then
  if [ "$TEST_GH_EARLY_COMPLETE" = "1" ]; then
    case "$*" in
      *threadCursor=threads-next*) echo '{"data":{"repository":{"pullRequest":{"reviews":{"nodes":[{"author":{"login":"early"},"state":"COMMENTED","body":"One-page review","submittedAt":"2026-01-01"}],"pageInfo":{"hasNextPage":false,"endCursor":"reviews-end"}},"reviewThreads":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":"threads-end"}}}}}}';;
      *) echo '{"data":{"repository":{"pullRequest":{"reviews":{"nodes":[{"author":{"login":"early"},"state":"COMMENTED","body":"One-page review","submittedAt":"2026-01-01"}],"pageInfo":{"hasNextPage":false,"endCursor":"reviews-end"}},"reviewThreads":{"nodes":[],"pageInfo":{"hasNextPage":true,"endCursor":"threads-next"}}}}}}';;
    esac
    exit 0
  fi
  case "$*" in
    *cursor=comments-next*) echo '{"data":{"node":{"comments":{"nodes":[{"author":{"login":"copilot-a"},"body":"Paginated thread reply","url":"https://example.test/reply"}],"pageInfo":{"hasNextPage":false,"endCursor":"comments-end"}}}}}';;
    *reviewCursor=reviews-next*) echo '{"data":{"repository":{"pullRequest":{"reviews":{"nodes":[{"author":{"login":"copilot-a"},"state":"APPROVED","body":"A approved later","submittedAt":"2026-01-03"},{"author":{"login":"copilot-b"},"state":"CHANGES_REQUESTED","body":"B latest request","submittedAt":"2026-01-04"}],"pageInfo":{"hasNextPage":false,"endCursor":"reviews-end"}},"reviewThreads":{"nodes":[{"isResolved":false,"path":"second.ts","line":8,"comments":{"nodes":[{"author":{"login":"copilot-b"},"body":"Second unresolved thread","url":"https://example.test/second"}]}}],"pageInfo":{"hasNextPage":false,"endCursor":"threads-end"}}}}}}';;
    *) echo '{"data":{"repository":{"pullRequest":{"reviews":{"nodes":[{"author":{"login":"copilot-a"},"state":"CHANGES_REQUESTED","body":"A requested fix","submittedAt":"2026-01-01"},{"author":{"login":"copilot-b"},"state":"COMMENTED","body":"B earlier comment","submittedAt":"2026-01-02"}],"pageInfo":{"hasNextPage":true,"endCursor":"reviews-next"}},"reviewThreads":{"nodes":[{"id":"thread-first","isResolved":false,"path":"first.ts","line":4,"comments":{"nodes":[{"author":{"login":"copilot-a"},"body":"First unresolved thread","url":"https://example.test/first"}],"pageInfo":{"hasNextPage":true,"endCursor":"comments-next"}}}],"pageInfo":{"hasNextPage":true,"endCursor":"threads-next"}}}}}}';;
  esac
  exit 0
fi
if [ "$1 $2" = "pr view" ]; then
  if [ "$3" = "42" ]; then printf '{"number":42,"url":"https://github.com/example/repo/pull/42","title":"Mission PR","headRefName":"%s","baseRefName":"main","isCrossRepository":false,"state":"%s"}\n' "$TEST_GH_HEAD" "$TEST_GH_STATE"; exit 0; fi
  if [ -f "$TEST_GH_PR_FILE" ]; then echo '{"number":42,"url":"https://github.com/example/repo/pull/42","title":"Mission PR"}'; exit 0; fi
  exit 1
fi
if [ "$1 $2" = "pr create" ]; then echo create >> "$TEST_GH_CREATE_COUNT"; touch "$TEST_GH_PR_FILE"; exit 0; fi
exit 2
`;
    await writeFile(gh, ghScript, 'utf8');
    await chmod(gh, 0o755);
    const originalPath = process.env.PATH;
    const originalMarker = process.env.TEST_GH_PR_FILE;
    const originalHead = process.env.TEST_GH_HEAD;
    const originalState = process.env.TEST_GH_STATE;
    const originalCreateCount = process.env.TEST_GH_CREATE_COUNT;
    const originalHookMarker = process.env.TEST_HOOK_MARKER;
    const originalEarlyComplete = process.env.TEST_GH_EARLY_COMPLETE;
    process.env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    process.env.TEST_GH_PR_FILE = marker;
    process.env.TEST_GH_HEAD = first.branch;
    process.env.TEST_GH_STATE = 'OPEN';
    process.env.TEST_GH_CREATE_COUNT = join(directory, 'mock-gh-create-count');
    process.env.TEST_HOOK_MARKER = join(directory, 'platform-hook-ran');
    await writeFile(join(checkout, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\nprintf unsafe > "$TEST_HOOK_MARKER"\n`, 'utf8');
    await chmod(join(checkout, '.git', 'hooks', 'pre-commit'), 0o755);
    try {
      const updates: Record<string, unknown>[] = [];
      const result = await operations.publish(firstMission, first,
        { summary: 'Implemented the mission.', verification: passed, finished: true },
        (reference) => updates.push(reference));
      assert.deepEqual(verificationRuns, ['npm test']);
      assert.equal(result.pullRequestUrl, 'https://github.com/example/repo/pull/42');
      assert.equal(updates.find((update) => update.commit_sha)?.commit_sha, result.commitSha);
      const finalChecks = updates.filter((update) => update.verification).at(-1)?.verification as VerificationEvidence[];
      assert.equal(finalChecks[0].commit_sha, result.commitSha);
      assert.equal(updates.at(-1)?.pull_request_number, 42);
      await assert.rejects(readFile(process.env.TEST_HOOK_MARKER!));
      const feedback = await operations.reviewFeedback(firstMission, { ...first, pullRequestNumber: 42 });
      assert.doesNotMatch(feedback, /A requested fix/);
      assert.match(feedback, /B latest request/);
      assert.match(feedback, /first\.ts/);
      assert.match(feedback, /second\.ts/);
      assert.match(feedback, /Paginated thread reply/);
      process.env.TEST_GH_EARLY_COMPLETE = '1';
      const onePageFeedback = await operations.reviewFeedback(firstMission, { ...first, pullRequestNumber: 42 });
      assert.equal(onePageFeedback.match(/One-page review/g)?.length, 1);
      delete process.env.TEST_GH_EARLY_COMPLETE;
      assert.equal(execFileSync('git', ['--git-dir', remote, 'show-ref', '--verify', `refs/heads/${first.branch}`], { encoding: 'utf8' }).split(' ')[0], result.commitSha);
      assert.equal(execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: checkout, encoding: 'utf8' }).trim(),
        execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim());
      const publishedBeforeMutation = execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${first.branch}`], { encoding: 'utf8' }).trim();
      await writeFile(join(first.worktreePath, 'implementation.txt'), 'ready for verification\n');
      alterDuringVerification = true;
      await assert.rejects(operations.publish(firstMission, first,
        { summary: 'Must not publish mutation during verification.', verification: passed, finished: true }), /changed while verification/i);
      alterDuringVerification = false;
      assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${first.branch}`], { encoding: 'utf8' }).trim(), publishedBeforeMutation);
      const cancel = new AbortController();
      checkStarted = () => cancel.abort();
      await assert.rejects(operations.publish(firstMission, first,
        { summary: 'Cancel during check.', verification: passed, finished: true }, undefined, cancel.signal), /Verification failed/);
      checkStarted = undefined;
      assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${first.branch}`], { encoding: 'utf8' }).trim(), publishedBeforeMutation);

      // A green check in the mutable workspace is insufficient. The ignored
      // artifact must be recreated by explicit setup of the candidate snapshot.
      await writeFile(join(first.worktreePath, '.gitignore'), 'generated.txt\n');
      await writeFile(join(first.worktreePath, 'generated.txt'), 'generated');
      await writeFile(join(first.worktreePath, 'test', 'generated.test.js'),
        "require('node:assert/strict').equal(require('node:fs').readFileSync('generated.txt', 'utf8'), 'generated')\n");
      assert.equal((await runCommand(['npm', 'test'], { cwd: first.worktreePath, network: false, timeoutMs: 10_000 })).exitCode, 0);
      await assert.rejects(operations.publish(firstMission, first,
        { summary: 'Cannot use ignored artifacts.', verification: passed, finished: true }), /publication snapshot/);
      const setup = [['node', '-e', `require('node:fs').writeFileSync('generated.txt', 'generated')`]];
      const withSetup = await operations.publish(firstMission, first,
        { summary: 'Reproducible setup.', verification: passed, finished: true, setup });
      assert.notEqual(withSetup.commitSha, publishedBeforeMutation);
      await rm(join(first.worktreePath, 'test', 'generated.test.js'));
      await writeFile(join(first.worktreePath, 'implementation.txt'),
        execFileSync('git', ['show', 'HEAD:implementation.txt'], { cwd: first.worktreePath, encoding: 'utf8' }));
      const recoveredPrWorkspace = { ...first, pullRequestNumber: undefined, pullRequestUrl: undefined };
      assert.equal((await operations.prepare(firstMission, recoveredPrWorkspace)).pullRequestNumber, 42);
      await writeFile(join(first.worktreePath, 'recovered-pr.txt'), 'recover the saved PR reference\n', 'utf8');
      const recoveredPr = await operations.publish(firstMission, recoveredPrWorkspace,
        { summary: 'Recover PR after lost response.', verification: passed, finished: true });
      assert.equal(recoveredPr.pullRequestNumber, 42);
      const existingWorkspace = await operations.prepare(firstMission, { ...first, pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/example/repo/pull/42' });
      assert.equal(existingWorkspace.worktreePath, first.worktreePath);
      assert.equal(existingWorkspace.branch, first.branch);
      await writeFile(join(existingWorkspace.worktreePath, 'remediation.txt'), 'review fix\n', 'utf8');
      const resumedWorkspace = await operations.prepare(firstMission, existingWorkspace);
      assert.equal(await readFile(join(resumedWorkspace.worktreePath, 'remediation.txt'), 'utf8'), 'review fix\n');
      process.env.TEST_GH_STATE = 'CLOSED';
      await assert.rejects(operations.publish(firstMission, resumedWorkspace,
        { summary: 'Closed PR must not publish.', verification: passed, finished: true }), /not open/i);
      assert.match(execFileSync('git', ['status', '--porcelain'], { cwd: resumedWorkspace.worktreePath, encoding: 'utf8' }), /remediation.txt/);
      process.env.TEST_GH_STATE = 'OPEN';
      const remediation = await operations.publish(firstMission, resumedWorkspace,
        { summary: 'Addressed review feedback.', verification: passed, finished: true });
      assert.equal(remediation.pullRequestNumber, 42);
      assert.equal(remediation.pullRequestUrl, result.pullRequestUrl);
      assert.equal((await readFile(join(directory, 'mock-gh-create-count'), 'utf8')).trim(), 'create');

      await writeFile(join(resumedWorkspace.worktreePath, 'implementation.txt'), 'saved mission work\n');
      execFileSync('git', ['add', 'implementation.txt'], { cwd: resumedWorkspace.worktreePath });
      execFileSync('git', ['commit', '-m', 'Save interrupted mission work'], { cwd: resumedWorkspace.worktreePath, stdio: 'ignore' });
      await writeFile(join(resumedWorkspace.worktreePath, 'replayed.txt'), 'second saved commit\n');
      execFileSync('git', ['add', 'replayed.txt'], { cwd: resumedWorkspace.worktreePath });
      execFileSync('git', ['commit', '-m', 'Save later mission work'], { cwd: resumedWorkspace.worktreePath, stdio: 'ignore' });
      const humanCheckout = join(directory, 'human-pr-checkout');
      execFileSync('git', ['clone', remote, humanCheckout], { stdio: 'ignore' });
      execFileSync('git', ['checkout', '-b', first.branch, `origin/${first.branch}`], { cwd: humanCheckout, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Human reviewer'], { cwd: humanCheckout });
      execFileSync('git', ['config', 'user.email', 'human@example.test'], { cwd: humanCheckout });
      await writeFile(join(humanCheckout, 'implementation.txt'), 'human PR update\n');
      execFileSync('git', ['add', 'implementation.txt'], { cwd: humanCheckout });
      execFileSync('git', ['commit', '-m', 'Update PR branch'], { cwd: humanCheckout, stdio: 'ignore' });
      execFileSync('git', ['push', 'origin', first.branch], { cwd: humanCheckout, stdio: 'ignore' });

      const localGit = (args: string[]) => execFileSync('git', args, { cwd: resumedWorkspace.worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const complete = { summary: 'Ready to publish', verification: passed, finished: true };
      await assert.rejects(operations.publish(firstMission, { ...resumedWorkspace, worktreePath: second.worktreePath }, complete), /outside the assigned repository/i);
      localGit(['checkout', '-b', 'unrelated']);
      const unrelatedTip = localGit(['rev-parse', 'refs/heads/unrelated']);
      await assert.rejects(operations.prepare(firstMission, resumedWorkspace), /not on its assigned feature branch/i);
      await assert.rejects(operations.publish(firstMission, resumedWorkspace, complete), /not on its assigned feature branch/i);
      assert.equal(localGit(['branch', '--show-current']), 'unrelated');
      assert.equal(localGit(['rev-parse', 'refs/heads/unrelated']), unrelatedTip);
      assert.equal(localGit(['status', '--porcelain']), '');
      localGit(['fetch', remote, first.branch]);
      assert.throws(() => localGit(['rebase', 'FETCH_HEAD']), /could not apply/i);
      const pausedHead = localGit(['rev-parse', 'HEAD']);
      const pausedIndex = localGit(['ls-files', '-u']);
      assert.ok(pausedIndex);
      await assert.rejects(operations.prepare(firstMission, resumedWorkspace), /paused Git operation does not belong/i);
      await assert.rejects(operations.publish(firstMission, resumedWorkspace, complete), /paused Git operation does not belong/i);
      assert.equal(localGit(['rev-parse', 'refs/heads/unrelated']), unrelatedTip);
      assert.equal(localGit(['rev-parse', 'HEAD']), pausedHead);
      assert.equal(localGit(['ls-files', '-u']), pausedIndex);
      localGit(['rebase', '--abort']);
      localGit(['checkout', '--detach']);
      await assert.rejects(operations.prepare(firstMission, resumedWorkspace), /detached mission worktree/i);
      localGit(['checkout', first.branch]);
      localGit(['config', '--local', '--unset', 'user.name']);
      localGit(['config', '--local', '--unset', 'user.email']);

      const conflicted = await operations.prepare(firstMission, resumedWorkspace);
      assert.match(conflicted.rebaseConflict ?? '', /implementation\.txt/);
      assert.match(execFileSync('git', ['status', '--short'], { cwd: conflicted.worktreePath, encoding: 'utf8' }), /UU implementation\.txt/);
      const recoveredConflict = await operations.prepare(firstMission, conflicted);
      assert.match(recoveredConflict.rebaseConflict ?? '', /implementation\.txt/);
      const conflictFile = await readFile(join(recoveredConflict.worktreePath, 'implementation.txt'), 'utf8');
      assert.match(conflictFile, /^<{6} HEAD$/m);
      const conflictOutside = join(directory, 'conflict-outside.txt');
      await writeFile(conflictOutside, 'outside data');
      await rm(join(recoveredConflict.worktreePath, 'implementation.txt'));
      await symlink(conflictOutside, join(recoveredConflict.worktreePath, 'implementation.txt'));
      await assert.rejects(operations.publish(firstMission, recoveredConflict,
        { summary: 'Symlinked conflict must not read outside the worktree.', verification: passed, finished: true }), /escapes the assigned worktree/i);
      await rm(join(recoveredConflict.worktreePath, 'implementation.txt'));
      await writeFile(join(recoveredConflict.worktreePath, 'implementation.txt'), conflictFile);
      await assert.rejects(operations.publish(firstMission, recoveredConflict,
        { summary: 'Unresolved markers must not publish.', verification: passed, finished: true }), /conflict markers/i);
      await writeFile(join(recoveredConflict.worktreePath, 'implementation.txt'), 'human and mission work reconciled\n');
      // Mission edits outside the conflict paths must survive rebase --continue.
      await writeFile(join(recoveredConflict.worktreePath, 'README.md'), 'Mission work retained during conflict recovery\n');
      await writeFile(join(recoveredConflict.worktreePath, 'test', 'reconciled.test.js'),
        "import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; " +
        "test('retains both contributions', () => assert.equal(readFileSync('implementation.txt', 'utf8'), 'human and mission work reconciled\\n'));\n");
      const rebaseUpdates: Record<string, unknown>[] = [];
      const recoveredRebase = await operations.publish(firstMission, recoveredConflict,
        { summary: 'Resolved the updated PR branch conflict.', verification: passed, finished: true },
        (reference) => rebaseUpdates.push(reference));
      assert.equal(recoveredRebase.pullRequestNumber, 42);
      assert.equal(replayedFile, 'second saved commit\n');
      assert.equal(execFileSync('git', ['show', `${recoveredRebase.commitSha}:README.md`], { cwd: checkout, encoding: 'utf8' }),
        'Mission work retained during conflict recovery\n');
      const rebasedEvidence = rebaseUpdates.filter((item) => item.verification).at(-1)?.verification as VerificationEvidence[];
      assert.equal(rebasedEvidence[0].commit_sha, recoveredRebase.commitSha);
      assert.equal(localGit(['show', '-s', '--format=%cn <%ce>', recoveredRebase.commitSha]), 'Factory Engineering Agent <engineering-agent@users.noreply.github.com>');
      assert.equal(localGit(['ls-remote', remote, `refs/heads/${first.branch}`]).split('\t')[0], recoveredRebase.commitSha);
      const noOpUpdates: Record<string, unknown>[] = [];
      const noOp = await operations.publish(firstMission, recoveredConflict,
        { summary: 'Reviewed all findings; each is already resolved or does not justify changing code. No code changes were made.',
          verification: passed, finished: true, noChangesJustified: true },
        (reference) => noOpUpdates.push(reference));
      assert.equal(noOp.commitSha, recoveredRebase.commitSha);
      assert.equal(noOp.noChanges, true);
      const noOpEvidence = noOpUpdates.filter((item) => item.verification).at(-1)?.verification as VerificationEvidence[];
      assert.equal(noOpEvidence[0].commit_sha, noOp.commitSha);
      assert.equal(localGit(['ls-remote', remote, `refs/heads/${first.branch}`]).split('\t')[0], noOp.commitSha);
      const scoped = { ...recoveredConflict, remediationScope: 'Retain both human and mission contributions in implementation.txt.' };
      const argv = ['node', '--test', 'test/reconciled.test.js'];
      const claim = { summary: 'The candidate retains both contributions.',
        verification: [{ argv, command: argv.join(' '), exit_code: 0, summary: 'Passed' }], finished: true, noChangesJustified: true };
      const explanation = 'The test asserts that implementation.txt retains the reconciled contributions.';
      const scopeDisposition = { status: 'already_satisfied' as const, evidence: [{ argv, explanation }] };
      await assert.rejects(operations.publish(firstMission, scoped, claim), /requires an already_satisfied scope disposition/);
      await assert.rejects(operations.publish(firstMission, scoped, { ...claim,
        scopeDisposition: { ...scopeDisposition, evidence: [{ argv, explanation: '  ' }] } }), /requires an already_satisfied scope disposition/);
      await assert.rejects(operations.publish(firstMission, scoped, { ...claim, scopeDisposition, verification: passed }),
        /must reference a recorded passing verification command/);
      const badArgv = ['node', '--test', 'test/nonexistent.test.js'];
      await assert.rejects(operations.publish(firstMission, scoped, { ...claim,
        verification: [{ argv: badArgv, command: badArgv.join(' '), exit_code: 0, summary: 'Claimed pass' }],
        scopeDisposition: { ...scopeDisposition, evidence: [{ argv: badArgv, explanation }] } }), /Verification failed on the publication snapshot/);
      const scopedUpdates: Partial<import('../src/missions.ts').EngineeringExecution>[] = [];
      const scopedNoOp = await operations.publish(firstMission, scoped, { ...claim, scopeDisposition }, (update) => scopedUpdates.push(update));
      assert.equal(scopedNoOp.noChanges, true);
      assert.equal(scopedNoOp.commitSha, noOp.commitSha);
      const verifiedScope = scopedUpdates.filter((update) => update.verification?.length).at(-1)?.verification?.[0];
      assert.equal(verifiedScope?.commit_sha, noOp.commitSha);
      assert.deepEqual(verifiedScope?.argv, argv);
      assert.deepEqual(verifiedScope?.scope_disposition, { status: 'already_satisfied', explanations: [explanation] });
      assert.equal(localGit(['ls-remote', remote, `refs/heads/${first.branch}`]).split('\t')[0], noOp.commitSha);
      await assert.rejects(operations.publish(firstMission, recoveredConflict,
        { summary: 'An unsubstantiated no-op.', verification: passed, finished: true }), /produced no changes/i);
      await writeFile(join(recoveredConflict.worktreePath, 'saved-remediation.txt'), 'already implemented but unpublished\n');
      const recoveredUnpublished = await operations.publish(firstMission, recoveredConflict,
        { summary: 'Verified and published the saved remediation.', verification: passed, finished: true, noChangesJustified: true });
      assert.equal(recoveredUnpublished.noChanges, false);
      assert.notEqual(recoveredUnpublished.commitSha, noOp.commitSha);
      assert.equal(execFileSync('git', ['show', `${recoveredUnpublished.commitSha}:saved-remediation.txt`],
        { cwd: checkout, encoding: 'utf8' }), 'already implemented but unpublished\n');
      assert.equal(localGit(['ls-remote', remote, `refs/heads/${first.branch}`]).split('\t')[0], recoveredUnpublished.commitSha);
      assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: recoveredConflict.worktreePath, encoding: 'utf8' }).trim(), '');

      // A prior execution may have committed its fix locally. The candidate
      // then matches local HEAD, but still differs from the current PR tree.
      await writeFile(join(recoveredConflict.worktreePath, 'committed-remediation.txt'), 'saved local commit\n');
      localGit(['add', 'committed-remediation.txt']);
      localGit(['-c', 'user.name=Factory Test', '-c', 'user.email=factory-test@example.com',
        'commit', '-m', 'Save interrupted remediation']);
      const savedCandidate = localGit(['rev-parse', 'HEAD']);
      const recoveredCommitted = await operations.publish(firstMission, scoped,
        { summary: 'Verify and publish the saved local remediation.', verification: passed, finished: true, noChangesJustified: true });
      assert.equal(recoveredCommitted.commitSha, savedCandidate);
      assert.equal(recoveredCommitted.noChanges, false);
      assert.equal(localGit(['ls-remote', remote, `refs/heads/${first.branch}`]).split('\t')[0], savedCandidate);
      assert.equal(execFileSync('git', ['show', `${savedCandidate}:committed-remediation.txt`],
        { cwd: checkout, encoding: 'utf8' }), 'saved local commit\n');
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
      if (originalMarker === undefined) delete process.env.TEST_GH_PR_FILE; else process.env.TEST_GH_PR_FILE = originalMarker;
      if (originalHead === undefined) delete process.env.TEST_GH_HEAD; else process.env.TEST_GH_HEAD = originalHead;
      if (originalState === undefined) delete process.env.TEST_GH_STATE; else process.env.TEST_GH_STATE = originalState;
      if (originalCreateCount === undefined) delete process.env.TEST_GH_CREATE_COUNT; else process.env.TEST_GH_CREATE_COUNT = originalCreateCount;
      if (originalHookMarker === undefined) delete process.env.TEST_HOOK_MARKER; else process.env.TEST_HOOK_MARKER = originalHookMarker;
      if (originalEarlyComplete === undefined) delete process.env.TEST_GH_EARLY_COMPLETE; else process.env.TEST_GH_EARLY_COMPLETE = originalEarlyComplete;
    }
  } finally { await service.close(); }
});

test('factory restart recovers active engineering lifecycle state without discarding its workspace reference', async () => {


  const repositoryCalls: { prepared: Partial<EngineeringWorkspace>[] } = { prepared: [] };
  const repository = fakeRepository(directory, repositoryCalls);
  const started = new Promise<void>((resolve) => { (globalThis as typeof globalThis & { __startEngineering?: () => void }).__startEngineering = resolve; });
  const pending: EngineeringExecutor = { run(_mission, _workspace, _progress, usage, _verification, signal) {
    usage(completeUsage);
    (globalThis as typeof globalThis & { __startEngineering?: () => void }).__startEngineering?.();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
  } };
  const databasePath = join(directory, 'restart-engineering.sqlite');
  const service = new ConversationService({ databasePath, executor: { async run() { return completeUsage; } }, model: 'owner',
    engineeringRepository: repository, engineeringExecutor: pending });
  const mission = readyMission(service, 'Restart recovery');
  service.commissionMission(mission.id);
  await started;
  const worktree = service.getEngineeringExecution(mission.id)!.worktree_path;
  await service.close();
  const resumedExecutor: EngineeringExecutor = { async run(_mission, _workspace, _progress, usage, verification) {
    usage(completeUsage); verification(passed); return { summary: 'Recovered and completed.', verification: passed, finished: true };
  } };
  const restarted = new ConversationService({ databasePath, executor: { async run() { return completeUsage; } }, model: 'owner',
    engineeringRepository: repository, engineeringExecutor: resumedExecutor });
  try {
    assert.equal(restarted.getEngineeringExecution(mission.id)?.status, 'failed');
    assert.equal(restarted.getEngineeringExecution(mission.id)?.worktree_path, worktree);
    restarted.commissionMission(mission.id);
    assert.equal((await waitFor(restarted, mission.id, ['completed'])).attempt, 2);
    assert.equal(repositoryCalls.prepared.at(-1)?.worktreePath, worktree);
  } finally {
    delete (globalThis as typeof globalThis & { __startEngineering?: () => void }).__startEngineering;
    await restarted.close();
  }
});
