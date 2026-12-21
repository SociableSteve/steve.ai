import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { chmod, lstat, mkdtemp, open, opendir, realpath, rm, mkdir, unlink } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { constants } from 'node:fs';
import { Agent, Runner, tool } from '@openai/agents';
import { z } from 'zod';
import { defaultTimeoutMs, runCommand } from './command.ts';
import { assertVerificationArgv, usageFromRaw, verificationEvidence } from './engineering.ts';
import type { VerificationEvidence } from './engineering.ts';
import type { AgentUsage } from './agent.ts';
import type { Mission, QAAssessment, QACriterionEvidence, QAFinding, QAFindingDisposition } from './missions.ts';
import { resolveAgentModel } from './model.ts';

export type QACandidate = { worktreePath: string; commitSha: string };

// Candidate commits are untrusted. Bound file and snapshot bytes, entry count and
// recursion depth so copying a candidate cannot exhaust factory process resources.
export const MAX_QA_CANDIDATE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_QA_CANDIDATE_SNAPSHOT_BYTES = 100 * 1024 * 1024;
export const MAX_QA_CANDIDATE_SNAPSHOT_ENTRIES = 100_000;
export const MAX_QA_CANDIDATE_SNAPSHOT_DEPTH = 64;
export const MAX_QA_VERIFICATION_BUDGET_MS = 15 * 60 * 1000;
export const MAX_QA_VERIFICATION_CHECKS = 10;
const QA_COPY_CHUNK_BYTES = 64 * 1024;
const MAX_REPORTED_OVERSIZED_FILES = 100;
export const MAX_QA_DISCOVERY_ENTRIES = 10_000;
export const MAX_QA_DISCOVERY_FILES = 400;
export const MAX_QA_DISCOVERY_DEPTH = 12;
export const MAX_QA_DISCOVERY_OUTPUT_BYTES = 24_000;
export const MAX_QA_DISCOVERY_TOTAL_ENTRIES = 20_000;
export const MAX_QA_DISCOVERY_TOTAL_OUTPUT_BYTES = 100_000;
type SnapshotState = { copiedBytes: number; oversizedFiles: string[]; oversizedFileCount: number; entries: number; traversalLimit?: string };
type SnapshotLimits = { maxEntries?: number; maxDepth?: number };

// Match the host filesystem: on POSIX a backslash is a filename character.
function candidatePathComponents(relativePath: string) {
  return relativePath.split(sep).filter(Boolean);
}

function isOutsideCandidate(relativePath: string) {
  return relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

function isCandidateMetadata(relativePath: string) {
  return candidatePathComponents(relativePath).some((part) => part.toLowerCase() === '.git');
}

function reportOversizedFile(state: SnapshotState, source: string) {
  state.oversizedFileCount++;
  if (state.oversizedFiles.length < MAX_REPORTED_OVERSIZED_FILES) state.oversizedFiles.push(source);
}

async function copyCandidateEntry(source: string, destination: string, state: SnapshotState,
  depth: number, limits: Required<SnapshotLimits>): Promise<void> {
  if (depth > limits.maxDepth) {
    state.traversalLimit = `Candidate snapshot exceeded the maximum traversal depth of ${limits.maxDepth}; remaining contents are unverified`;
    return;
  }
  if (state.entries >= limits.maxEntries) {
    state.traversalLimit = `Candidate snapshot exceeded the maximum of ${limits.maxEntries} entries; remaining contents are unverified`;
    return;
  }
  state.entries++;
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error(`Refusing to snapshot symbolic link in QA candidate: ${source}`);
  if (info.isDirectory()) {
    await mkdir(destination, { mode: 0o700 });
    const entries = await opendir(source);
    for await (const entry of entries) {
      if (state.traversalLimit) break;
      await copyCandidateEntry(join(source, entry.name), join(destination, entry.name), state, depth + 1, limits);
    }
    await chmod(destination, info.mode & 0o777);
    return;
  }
  if (!info.isFile()) throw new Error(`Refusing to snapshot non-regular QA candidate entry: ${source}`);
  const handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error(`Refusing to snapshot non-regular QA candidate entry: ${source}`);
    const remaining = MAX_QA_CANDIDATE_SNAPSHOT_BYTES - state.copiedBytes;
    if (opened.size > MAX_QA_CANDIDATE_FILE_BYTES || opened.size > remaining) {
      reportOversizedFile(state, source);
      return;
    }
    const output = await open(destination, 'wx', opened.mode & 0o777);
    let fileBytes = 0, oversized = false;
    try {
      const buffer = Buffer.allocUnsafe(QA_COPY_CHUNK_BYTES);
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, fileBytes);
        if (bytesRead === 0) break;
        if (fileBytes + bytesRead > MAX_QA_CANDIDATE_FILE_BYTES ||
          state.copiedBytes + fileBytes + bytesRead > MAX_QA_CANDIDATE_SNAPSHOT_BYTES) {
          oversized = true;
          break;
        }
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, fileBytes + offset);
          if (bytesWritten === 0) throw new Error(`Unable to write QA snapshot file: ${destination}`);
          offset += bytesWritten;
        }
        fileBytes += bytesRead;
      }
    } finally {
      await output.close();
    }
    if (oversized) {
      await unlink(destination);
      reportOversizedFile(state, source);
      return;
    }
    state.copiedBytes += fileBytes;
    await chmod(destination, opened.mode & 0o777);
  } finally {
    await handle.close();
  }
}

export async function withVerificationWorkspace<T>(candidateRoot: string, execute: (workspace: string) => Promise<T>,
  onUnverifiedFiles: (files: string[], total: number, reason?: string) => void = () => {},
  limits: SnapshotLimits = {}): Promise<T> {
  const verificationRoot = await mkdtemp(join(tmpdir(), 'factory-qa-snapshot-'));
  try {
    const state: SnapshotState = { copiedBytes: 0, oversizedFiles: [], oversizedFileCount: 0, entries: 0 };
    const effectiveLimits = { maxEntries: limits.maxEntries ?? MAX_QA_CANDIDATE_SNAPSHOT_ENTRIES,
      maxDepth: limits.maxDepth ?? MAX_QA_CANDIDATE_SNAPSHOT_DEPTH };
    const entries = await opendir(candidateRoot);
    for await (const entry of entries) {
      if (entry.name === '.git') continue;
      if (state.traversalLimit) break;
      await copyCandidateEntry(join(candidateRoot, entry.name), join(verificationRoot, entry.name), state, 1, effectiveLimits);
    }
    if (state.oversizedFileCount || state.traversalLimit)
      onUnverifiedFiles(state.oversizedFiles, state.oversizedFileCount, state.traversalLimit);
    return await execute(verificationRoot);
  } finally {
    await rm(verificationRoot, { recursive: true, force: true });
  }
}

export async function provisionVerificationDependencies(root: string, onVerification: (evidence: VerificationEvidence[]) => void,
  onProgress: (message: string) => void, commandRunner: typeof runCommand = runCommand, signal?: AbortSignal,
  npmCachePath?: string, requestedPackageRoots?: string[]) {
  const evidenceItems: VerificationEvidence[] = [];
  const canonicalRoot = await realpath(root);
  const packageRoots = new Set((requestedPackageRoots?.length ? requestedPackageRoots : ['.']).map((path) => {
    const target = resolve(canonicalRoot, path);
    const rel = relative(canonicalRoot, target);
    if (isOutsideCandidate(rel) || isCandidateMetadata(rel))
      throw new Error(`Dependency setup path must stay inside the QA candidate: ${path}`);
    return rel || '.';
  }));
  for (const relativeRoot of packageRoots) {
    const packageRoot = resolve(canonicalRoot, relativeRoot);
    let current = canonicalRoot, packageDirectoryExists = true;
    for (const component of candidatePathComponents(relative(canonicalRoot, packageRoot))) {
      current = join(current, component);
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info) { packageDirectoryExists = false; break; }
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new Error(`Refusing dependency setup through a non-directory or symbolic link at ${relativeRoot}`);
    }
    if (!packageDirectoryExists) continue;
    const [lock, manifest] = await Promise.all([
      lstat(resolve(packageRoot, 'package-lock.json')).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error)),
      lstat(resolve(packageRoot, 'package.json')).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error)),
    ]);
    if (!lock || !manifest) continue;
    if (!lock.isFile() || lock.isSymbolicLink() || !manifest.isFile() || manifest.isSymbolicLink())
      throw new Error(`Refusing dependency setup from non-regular package metadata at ${relativeRoot}`);
    // Candidate lifecycle hooks are untrusted code and must not run while
    // preparing the source tree used to collect verification evidence.
    const setupArgv = ['npm', 'ci', '--ignore-scripts'];
    let setup: Awaited<ReturnType<typeof runCommand>>;
    try {
      // Lockfile/integrity-checked dependency acquisition is isolated from
      // candidate checks; candidate lifecycle scripts are disabled.
      setup = await commandRunner(setupArgv, { cwd: packageRoot, timeoutMs: 600_000, signal, network: true,
        npmCachePath, npmCacheReadOnly: false });
    } catch (error) {
      // Installation is only a prerequisite for some checks, not for an
      // independent source assessment. Preserve cancellation, but report
      // ordinary setup/infrastructure failures as unverified evidence.
      if (signal?.aborted) throw error;
      setup = { exitCode: 1, stdout: '', stderr: '',
        error: error instanceof Error ? error.message : String(error) };
    }
    const evidence = verificationEvidence(setupArgv, setup);
    evidenceItems.push(evidence); onVerification([...evidenceItems]);
    onProgress(`Isolated dependencies ${evidence.exit_code === 0 ? 'installed' : 'failed'} at ${relativeRoot}: ${evidence.summary}`);
  }
  return evidenceItems;
}

/** Bound repeated fresh-snapshot work across one QA assessment. */
export function createQAVerificationAttemptBudget(maxAttempts = MAX_QA_VERIFICATION_CHECKS): () => boolean {
  let attempts = 0;
  return () => {
    if (attempts >= maxAttempts) return false;
    attempts++;
    return true;
  };
}

/** Bound total subprocess time across all dependency setups and checks in one QA run. */
export function createBudgetedQACommandRunner(commandRunner: typeof runCommand = runCommand,
  budgetMs = MAX_QA_VERIFICATION_BUDGET_MS, clock: () => number = Date.now): typeof runCommand {
  let consumedMs = 0;
  return async (argv, options) => {
    const remainingMs = budgetMs - consumedMs;
    if (remainingMs <= 0) return { exitCode: 124, stdout: '', stderr: '', error: `Cumulative QA verification command budget exhausted (${budgetMs} ms)` };
    const started = clock();
    try {
      return await commandRunner(argv, { ...options, timeoutMs: Math.min(options.timeoutMs, remainingMs) });
    } finally {
      consumedMs += Math.max(0, clock() - started);
    }
  };
}

/** Candidate-controlled checks must not be able to contact external services. */
export function runQACommand(argv: string[], cwd: string, signal?: AbortSignal, commandRunner: typeof runCommand = runCommand,
  npmCachePath?: string) {
  return commandRunner(argv, { cwd, timeoutMs: defaultTimeoutMs, signal, network: false,
    npmCachePath, npmCacheReadOnly: Boolean(npmCachePath) });
}

function requestedDependencyRoots(argv: string[]) {
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(argv[0])) return [];
  const roots: string[] = [];
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') break;
    if (['--prefix', '--cwd', '-C', '--dir'].includes(arg) && argv[index + 1]) roots.push(argv[++index]);
    else {
      const match = arg.match(/^--(?:prefix|cwd|dir)=(.+)$/);
      if (match) roots.push(match[1]);
    }
  }
  return roots;
}

type CandidateFileFingerprint = { size: number; mode: number; hash: string };

/** Hash commissioned files while ignoring newly generated artifacts. */
async function candidateIntegrity(root: string) {
  const files = new Map<string, CandidateFileFingerprint>();
  let entries = 0, bytes = 0;
  const visit = async (folder: string, prefix = ''): Promise<void> => {
    const directory = await opendir(folder);
    for await (const entry of directory) {
      if (entry.name === '.git') continue;
      if (++entries > MAX_QA_CANDIDATE_SNAPSHOT_ENTRIES) throw new Error('Candidate integrity snapshot entry limit exceeded');
      const path = join(folder, entry.name), relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error(`Candidate integrity cannot follow symbolic link: ${relativePath}`);
      if (info.isDirectory()) { await visit(path, relativePath); continue; }
      if (!info.isFile()) throw new Error(`Candidate integrity found non-regular file: ${relativePath}`);
      if (info.size > MAX_QA_CANDIDATE_FILE_BYTES || bytes + info.size > MAX_QA_CANDIDATE_SNAPSHOT_BYTES)
        throw new Error(`Candidate integrity snapshot is incomplete at ${relativePath}`);
      bytes += info.size;
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(QA_COPY_CHUNK_BYTES);
        let position = 0;
        while (true) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          if (!bytesRead) break;
          hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
        }
        files.set(relativePath, { size: position, mode: info.mode & 0o777, hash: hash.digest('hex') });
      } finally { await handle.close(); }
    }
  };
  await visit(root);
  return files;
}

async function changedCommittedFiles(root: string, baseline: Map<string, CandidateFileFingerprint>) {
  const changed: string[] = [];
  for (const [relativePath, expected] of baseline) {
    const path = resolve(root, relativePath);
    let info;
    try { info = await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { changed.push(relativePath); continue; }
      throw error;
    }
    if (!info.isFile() || info.size !== expected.size || (info.mode & 0o777) !== expected.mode || await realpath(path) !== path) {
      changed.push(relativePath); continue;
    }
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(QA_COPY_CHUNK_BYTES);
      let position = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expected.size - position + 1), position);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
        if (position > expected.size) break;
      }
      if (position !== expected.size || hash.digest('hex') !== expected.hash) changed.push(relativePath);
    } finally { await handle.close(); }
  }
  return changed;
}

/** Run one check in a disposable copy of the commissioned candidate. A check may
 * modify its workspace, so neither its changes nor its installed dependencies
 * are shared with another check. */
export async function runFreshVerificationCheck(candidateRoot: string, argv: string[], signal: AbortSignal,
  onSetupEvidence: (evidence: VerificationEvidence[]) => void, onProgress: (message: string) => void,
  onUnverifiedFiles: (files: string[], total: number, reason?: string) => void,
  commandRunner: typeof runCommand = runCommand, npmCachePath?: string) {
  signal.throwIfAborted();
  return withVerificationWorkspace(candidateRoot, async (snapshot) => {
    const workspace = await realpath(snapshot);
    signal.throwIfAborted();
    let baseline: Map<string, CandidateFileFingerprint>;
    try { baseline = await candidateIntegrity(workspace); }
    catch (error) { return { exitCode: 1, stdout: '', stderr: '', error: `Candidate integrity could not be established: ${error instanceof Error ? error.message : String(error)}` }; }
    await provisionVerificationDependencies(workspace, onSetupEvidence, onProgress, commandRunner, signal, npmCachePath,
      requestedDependencyRoots(argv));
    const setupChanges = await changedCommittedFiles(workspace, baseline).catch((error: unknown) => [`integrity check unavailable: ${String(error)}`]);
    if (setupChanges.length) return { exitCode: 1, stdout: '', stderr: '', error: `Candidate source mutation detected during dependency setup: ${setupChanges.slice(0, 20).join(', ')}` };
    const output = await runQACommand(argv, workspace, signal, commandRunner, npmCachePath);
    const verificationChanges = await changedCommittedFiles(workspace, baseline).catch((error: unknown) => [`integrity check unavailable: ${String(error)}`]);
    if (verificationChanges.length) return { ...output, exitCode: 1,
      error: `Candidate source mutation detected during verification: ${verificationChanges.slice(0, 20).join(', ')}` };
    return output;
  }, onUnverifiedFiles);
}

export type QAExecutor = { readonly model?: string; run(mission: Mission, candidate: QACandidate,
  previous: QAAssessment[], onProgress: (message: string) => void, onUsage: (usage: AgentUsage) => void,
  onVerification: (evidence: VerificationEvidence[]) => void, signal: AbortSignal): Promise<{
    readiness: 'ready' | 'ready_with_findings' | 'not_ready'; summary: string; findings: QAFinding[];
    dispositions: QAFindingDisposition[]; criterion_evidence: QACriterionEvidence[];
  }> };

function safePath(root: string, input: string) {
  if (input.includes('\0')) throw new Error('Invalid path');
  const target = resolve(root, input), rel = relative(root, target);
  if (!rel || isOutsideCandidate(rel) || isCandidateMetadata(rel))
    throw new Error('Path must stay inside the read-only QA candidate');
  return target;
}

export async function readCandidateFile(root: string, input: string) {
  const candidateRoot = await realpath(root);
  const target = safePath(candidateRoot, input);
  const components = candidatePathComponents(relative(candidateRoot, target));
  let current = candidateRoot;
  for (let index = 0; index < components.length; index++) {
    current = join(current, components[index]);
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) throw new Error('QA candidate file paths must not traverse symbolic links');
    if (index < components.length - 1 && !entry.isDirectory()) throw new Error('QA candidate path component is not a directory');
    if (index === components.length - 1 && !entry.isFile()) throw new Error('Only regular candidate files can be read');
  }
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let data: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Only regular candidate files can be read');
    if (info.size > MAX_QA_CANDIDATE_FILE_BYTES)
      throw new Error(`Candidate file exceeds the ${MAX_QA_CANDIDATE_FILE_BYTES}-byte QA read limit; its contents are unverified`);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(QA_COPY_CHUNK_BYTES, MAX_QA_CANDIDATE_FILE_BYTES - total + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_QA_CANDIDATE_FILE_BYTES)
        throw new Error(`Candidate file exceeds the ${MAX_QA_CANDIDATE_FILE_BYTES}-byte QA read limit; its contents are unverified`);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    data = Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
  if (!isUtf8(data) || data.includes(0)) throw new Error('Only UTF-8 text files can be read');
  return data.toString('utf8');
}

export type QADiscoveryBudget = { entries: number; outputBytes: number };
export function createQADiscoveryBudget(): QADiscoveryBudget { return { entries: 0, outputBytes: 0 }; }

export function qaUsageFromResponses(final: { requests: number; inputTokens: number; outputTokens: number; totalTokens: number },
  responses: { rawUsage?: Record<string, unknown> }[], elapsedMs: number): AgentUsage {
  const detailTotal = (field: 'input_tokens_details' | 'output_tokens_details', key: string) => responses.reduce((total, item) => {
    const details = item.rawUsage?.[field];
    const value = details && typeof details === 'object' ? (details as Record<string, unknown>)[key] : undefined;
    return total + (typeof value === 'number' ? value : 0);
  }, 0);
  const complete = responses.length > 0 && responses.every(({ rawUsage }) => {
    const input = rawUsage?.input_tokens_details, output = rawUsage?.output_tokens_details;
    return typeof rawUsage?.input_tokens === 'number' && typeof rawUsage.output_tokens === 'number' &&
      typeof rawUsage.total_tokens === 'number' && Boolean(input && typeof input === 'object' && typeof (input as Record<string, unknown>).cached_tokens === 'number') &&
      Boolean(output && typeof output === 'object' && typeof (output as Record<string, unknown>).reasoning_tokens === 'number');
  });
  return { requests: final.requests, input_tokens: final.inputTokens, cached_input_tokens: detailTotal('input_tokens_details', 'cached_tokens'),
    output_tokens: final.outputTokens, reasoning_tokens: detailTotal('output_tokens_details', 'reasoning_tokens'), total_tokens: final.totalTokens,
    elapsed_ms: elapsedMs, usage_status: complete ? 'complete' : 'partial' };
}

/** Bounded filename-only discovery. Symlinks and repository metadata are never traversed or returned. */
export async function discoverCandidateFiles(root: string, input: string, signal: AbortSignal,
  budget: QADiscoveryBudget = createQADiscoveryBudget()) {
  const candidateRoot = await realpath(root);
  if (input.includes('\0') || Buffer.byteLength(input) > 1024) throw new Error('Invalid or overlong discovery path');
  const directory = resolve(candidateRoot, input || '.');
  const rel = relative(candidateRoot, directory);
  if (isOutsideCandidate(rel) || isCandidateMetadata(rel))
    throw new Error('Discovery path must stay inside the read-only QA candidate');
  let current = candidateRoot;
  for (const component of candidatePathComponents(rel)) {
    current = join(current, component);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Discovery can only traverse regular candidate directories');
  }
  const canonicalDirectory = await realpath(directory);
  const canonicalRelative = relative(candidateRoot, canonicalDirectory);
  if (isOutsideCandidate(canonicalRelative))
    throw new Error('Discovery path must stay inside the read-only QA candidate');

  const files: string[] = [];
  const displayDirectory = candidatePathComponents(rel).join('/') || '.';
  const responseOverhead = Buffer.byteLength(JSON.stringify({ directory: displayDirectory, files: [], entries_scanned: 0, truncated: false, reason: '' }));
  let entriesScanned = 0, outputBytes = 0, truncated = false, reason: string | undefined;
  const stop = (message: string) => { truncated = true; reason = message; };
  const visit = async (folder: string, depth: number): Promise<void> => {
    if (signal.aborted) throw new Error('QA candidate discovery cancelled');
    if (depth > MAX_QA_DISCOVERY_DEPTH) { stop(`Traversal depth limit (${MAX_QA_DISCOVERY_DEPTH}) reached`); return; }
    const folderReal = await realpath(folder);
    const folderRel = relative(candidateRoot, folderReal);
    if (isOutsideCandidate(folderRel))
      throw new Error('Discovery cannot leave the read-only QA candidate');
    const entries = await opendir(folderReal);
    for await (const entry of entries) {
      if (signal.aborted) throw new Error('QA candidate discovery cancelled');
      if (entry.name.toLowerCase() === '.git') continue;
      if (entriesScanned >= MAX_QA_DISCOVERY_ENTRIES || budget.entries >= MAX_QA_DISCOVERY_TOTAL_ENTRIES) {
        stop('Aggregate discovery entry limit reached'); break;
      }
      entriesScanned++; budget.entries++;
      if (entry.isSymbolicLink()) continue;
      const child = join(folderReal, entry.name);
      if (entry.isDirectory()) {
        if (depth >= MAX_QA_DISCOVERY_DEPTH) { stop(`Traversal depth limit (${MAX_QA_DISCOVERY_DEPTH}) reached`); break; }
        const info = await lstat(child);
        if (!info.isSymbolicLink() && info.isDirectory()) await visit(child, depth + 1);
      } else if (entry.isFile()) {
        const path = candidatePathComponents(relative(candidateRoot, child)).join('/');
        const size = Buffer.byteLength(JSON.stringify(path)) + (files.length ? 1 : 0);
        if (files.length >= MAX_QA_DISCOVERY_FILES || responseOverhead + outputBytes + size > MAX_QA_DISCOVERY_OUTPUT_BYTES ||
          budget.outputBytes + responseOverhead + size > MAX_QA_DISCOVERY_TOTAL_OUTPUT_BYTES) {
          stop('Discovery output limit reached'); break;
        }
        files.push(path); outputBytes += size; budget.outputBytes += size;
      }
      if (truncated) break;
    }
  };
  await visit(canonicalDirectory, 1);
  budget.outputBytes += responseOverhead;
  return { directory: displayDirectory, files, entries_scanned: entriesScanned, truncated, ...(reason ? { reason } : {}) };
}

export class OpenAIQAExecutor implements QAExecutor {
  readonly model: string;
  constructor(model?: string, private readonly maxTurns = 60, private readonly runVerificationCommand = runCommand) {
    this.model = resolveAgentModel(model);
  }
  async run(mission: Mission, candidate: QACandidate, previous: QAAssessment[], onProgress: (message: string) => void,
    onUsage: (usage: AgentUsage) => void, onVerification: (evidence: VerificationEvidence[]) => void, signal: AbortSignal) {
    const root = resolve(candidate.worktreePath), verifications: VerificationEvidence[] = [];
    const npmCachePath = await mkdtemp(join(tmpdir(), 'factory-qa-npm-cache-'));
    const commandRunner = createBudgetedQACommandRunner(this.runVerificationCommand);
    const consumeVerificationAttempt = createQAVerificationAttemptBudget();
    const discoveryBudget = createQADiscoveryBudget();
    const activeTools = new Set<Promise<unknown>>();
    const trackTool = <T>(operation: () => Promise<T>): Promise<T> => {
      const pending = operation(); activeTools.add(pending);
      void pending.then(() => activeTools.delete(pending), () => activeTools.delete(pending));
      return pending;
    };
    let resultValue: { readiness: 'ready' | 'ready_with_findings' | 'not_ready'; summary: string; findings: QAFinding[];
      dispositions: QAFindingDisposition[]; criterion_evidence: QACriterionEvidence[] } | undefined;
    const readFile = tool({ name: 'read_candidate_file', description: 'Read UTF-8 source or project guidance from the specified candidate commit. No write access is available.',
      parameters: z.object({ path: z.string() }), execute: ({ path }) => trackTool(() => readCandidateFile(root, path)) });
    const discover = tool({ name: 'discover_candidate_files', description: 'List bounded relative file paths in a candidate directory. Read-only; does not follow symlinks or expose .git. The result explicitly reports truncation; narrow the directory argument to explore a subtree.',
      parameters: z.object({ directory: z.string().max(1024).default('.') }), execute: ({ directory }) => trackTool(async () => {
        if (signal.aborted) throw new Error('QA candidate discovery cancelled');
        return JSON.stringify(await discoverCandidateFiles(root, directory, signal, discoveryBudget));
      }) });
    const verify = tool({ name: 'verify_candidate', description: 'Run and record an actual test/build/lint/typecheck against this candidate commit in a sandbox with network egress disabled and a shared per-assessment command-time budget. Network-dependent checks are unverified.',
      parameters: z.object({ argv: z.array(z.string().max(4096)).min(1).max(64) }), execute: ({ argv }) => trackTool(async () => {
        assertVerificationArgv(argv);
        if (!consumeVerificationAttempt()) {
          const evidence = verificationEvidence(argv, { exitCode: 124, stdout: '', stderr: '',
            error: `Per-assessment limit of ${MAX_QA_VERIFICATION_CHECKS} independent verification checks reached` });
          verifications.push(evidence); onVerification([...verifications]);
          onProgress(evidence.summary);
          return JSON.stringify(evidence);
        }
        let recordedSetupEvidence = 0;
        const output = await runFreshVerificationCheck(root, argv, signal, (items) => {
          verifications.push(...items.slice(recordedSetupEvidence));
          recordedSetupEvidence = items.length;
          onVerification([...verifications]);
        }, onProgress, (files, total, reason) => {
          const listed = files.map((file) => relative(root, file));
          const message = reason ?? `${total} candidate file(s) exceeded the bounded snapshot limits and were omitted: ${listed.join(', ')}${total > files.length ? ` (and ${total - files.length} more)` : ''}`;
          if (!verifications.some(({ command }) => command === 'QA candidate snapshot')) {
            verifications.push({ command: 'QA candidate snapshot', exit_code: 1,
              summary: `${message}. Contents are unverified; individual files are limited to ${MAX_QA_CANDIDATE_FILE_BYTES} bytes, the snapshot to ${MAX_QA_CANDIDATE_SNAPSHOT_BYTES} bytes, entries to ${MAX_QA_CANDIDATE_SNAPSHOT_ENTRIES}, and depth to ${MAX_QA_CANDIDATE_SNAPSHOT_DEPTH}.` });
            onVerification([...verifications]);
          }
          onProgress(message);
        }, commandRunner, npmCachePath);
        const evidence = verificationEvidence(argv, output); verifications.push(evidence); onVerification([...verifications]);
        onProgress(`Independent verification ${evidence.exit_code === 0 ? 'passed' : 'failed'}: ${evidence.command}`);
        return JSON.stringify(evidence);
      }) });
    const progress = tool({ name: 'report_qa_progress', description: 'Report concise progress in this independent QA assessment.',
      parameters: z.object({ message: z.string().min(1).max(1000) }), execute: async ({ message }) => { onProgress(message); return 'Progress recorded'; } });
    const record = tool({ name: 'record_qa_assessment', description: 'Persist your completed independent readiness assessment and evidence-based findings. This only records QA; it cannot modify engineering, accept, merge, or deploy.',
      parameters: z.object({ readiness: z.enum(['ready', 'ready_with_findings', 'not_ready']), summary: z.string().min(1).max(4000),
        findings: z.array(z.object({ severity: z.enum(['critical','high','medium','low','info']), title: z.string().min(1), evidence: z.string().min(1), requirement: z.string().optional() })),
        dispositions: z.array(z.object({ finding_id: z.string(), disposition: z.enum(['resolved','outstanding','superseded']), evidence: z.string().min(1) })),
        criterion_evidence: z.array(z.object({ criterion: z.string().min(1), evidence: z.string().min(1) })) }),
      execute: async (value) => {
        if (value.dispositions.some(({ finding_id }) => !previous.some(({ findings }) => findings.some((finding) => finding.id === finding_id))))
          throw new Error('Disposition must refer to a finding from an earlier independent assessment');
        const dispositions = value.dispositions.map((disposition) => {
          const source = previous.find((assessment) => assessment.findings.some(({ id }) => id === disposition.finding_id));
          const finding = source?.findings.find(({ id }) => id === disposition.finding_id);
          if (!source || !finding) throw new Error('Disposition source finding is not present in earlier QA history');
          return { ...disposition, source_assessment_id: source.assessment_id, source_commit: source.target_commit,
            source_finding_title: finding.title, source_finding_severity: finding.severity };
        });
        resultValue = { readiness: value.readiness, summary: value.summary,
          findings: value.findings.map((finding) => ({ ...finding, id: randomUUID() })), dispositions,
          criterion_evidence: value.criterion_evidence };
        return 'QA assessment recorded';
      } });
    const prior = previous.flatMap((assessment) => assessment.findings.map((finding) => ({ assessment_id: assessment.assessment_id,
      target_commit: assessment.target_commit, ...finding })));
    const agent = new Agent({ name: 'Independent Quality Assurance Agent', model: this.model, tools: [discover, readFile, verify, progress, record],
      instructions: `You are an independent Quality Assurance assessor, not an engineering agent. You receive a fresh context and inspect only the supplied immutable candidate commit. You have read-only file access and verification commands; do not edit files, perform engineering remediation, mark findings resolved without evaluating the new candidate, merge, deploy, or accept the mission. Assess every original requirement and acceptance criterion, and appropriate engineering quality. Distinguish direct verified evidence (including command exit codes) from claims or unverified aspects. Run relevant project checks where feasible, recording each check. Dependency installation is a separate, sandboxed lockfile-verified setup phase with scripts disabled and a private per-assessment npm cache; candidate checks run with network egress disabled. Findings must be specific and supported by evidence; severity must be calibrated. Readiness means assurance only, never authorization to merge/deploy/accept. In criterion_evidence, provide exactly one evidence-based explanation for the objective and every requirement and acceptance criterion, citing relevant inspected files or verification results; an unrelated passing command is not evidence for a criterion. Record the assessment exactly once using record_qa_assessment. For every earlier finding below, explicitly report resolved, outstanding, or superseded based on inspected evidence; resolved requires evidence the defect is fixed, superseded requires evidence the concern is no longer applicable. Do not omit prior findings.

Original mission title: ${mission.title}
Objective: ${mission.objective}
Requirements:\n${mission.requirements.map((x) => `- ${x}`).join('\n') || '- None'}
Acceptance criteria:\n${mission.acceptance_criteria.map((x) => `- ${x}`).join('\n') || '- None'}
Constraints:\n${mission.constraints.map((x) => `- ${x}`).join('\n') || '- None'}
Candidate commit: ${candidate.commitSha}
Earlier QA findings requiring reassessment:\n${JSON.stringify(prior)}
Do not treat engineering claims as QA evidence. A passing test does not by itself establish complete mission coverage. If a check cannot be run, explain why and treat it as unverified.` });
    const started = performance.now(), runner = new Runner({ tracingDisabled: true, modelSettings: { preserveRawUsage: true, parallelToolCalls: false } });
    let partial: AgentUsage = { requests: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
      reasoning_tokens: 0, total_tokens: 0, elapsed_ms: 0, usage_status: 'partial' };
    let response: Awaited<ReturnType<typeof runner.run<Agent<unknown, 'text'>, unknown>>> | undefined;
    try {
      response = await runner.run(agent, `Independently assess commit ${candidate.commitSha}. Begin by discovering repository instructions and build/test files, then inspect implementation against the mission and run suitable checks. Discovery is filename-only, read-only, bounded, and reports truncation. Each verification check is provisioned and run in a fresh copy of the candidate, so mutations from one check cannot affect another. Dependency setup uses a private cache populated in an isolated setup phase with candidate lifecycle scripts disabled; candidate checks run in a fresh offline sandbox. All verification subprocesses share one bounded per-assessment time budget, and the number of independent checks is capped. Snapshot omissions are recorded as an independent readiness blocker and must be reported as unverified. A failed isolated setup is evidence that dependent checks are unverified, not a reason to stop this assessment; continue inspecting the source and report any checks that cannot run.`, { signal, maxTurns: this.maxTurns, stream: true });
      for await (const event of response) {
        if (event.type !== 'raw_model_stream_event') continue;
        const data = event.data as Record<string, unknown> | undefined;
        if (data?.type !== 'response_done') continue;
        partial = usageFromRaw(data.response ?? event.data, partial);
        partial.elapsed_ms = Math.round(performance.now() - started);
        onUsage(partial);
      }
      await response.completed;
      signal.throwIfAborted();
      if (!resultValue) throw new Error('QA agent did not record a structured assessment');
      const final = response.runContext.usage;
      partial = qaUsageFromResponses(final, response.rawResponses as { rawUsage?: Record<string, unknown> }[],
        Math.round(performance.now() - started));
      onUsage(partial);
    } catch (error) {
      onUsage({ ...partial, elapsed_ms: Math.round(performance.now() - started), usage_status: 'partial' });
      throw error;
    } finally {
      // Cancellation/error must not remove shared setup state while the SDK or its tools are still settling.
      if (response?.completed) await Promise.resolve(response.completed).catch(() => {});
      while (activeTools.size) await Promise.allSettled([...activeTools]);
      await rm(npmCachePath, { recursive: true, force: true });
    }
    return resultValue;
  }
}
