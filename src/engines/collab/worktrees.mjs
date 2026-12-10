import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  acquireRepoLock,
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  ensureDir,
  gitRun,
  readFileSafe,
  sha256Hex,
  writeFileAtomic,
} from '../../util.mjs';
import { ensureGitignoreBaseline } from '../../config.mjs';
import { resolveRelayRoots } from '../worktree.mjs';
import {
  createCollabExecutionFence,
  preflightCollabExecutionFence,
} from './execution-fence.mjs';

const execFileAsync = promisify(execFile);
const COLLAB_ROOT = '.relay/collab';
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const CODEX_HARNESS_FILES = Object.freeze([
  'auth.json',
  'config.toml',
  'models_cache.json',
  'installation_id',
]);

const failure = (status, code, message, details = null) => ({
  ok: false,
  status,
  code,
  message,
  details,
});

const success = (status, details = {}) => ({
  ok: true,
  status,
  ...details,
});

const safeId = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
const sha256 = (buffer) =>
  `sha256:${createHash('sha256').update(buffer).digest('hex')}`;

const contained = (root, candidate, allowEqual = false) => {
  const relative = path.relative(root, candidate);
  return (
    (allowEqual && relative === '')
    || (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const relativePath = (value) => {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const portable = value.trim().replaceAll('\\', '/');
  if (
    portable.startsWith('/')
    || portable === '~'
    || portable.startsWith('~/')
    || /^[A-Za-z]:\//.test(portable)
  ) {
    return null;
  }
  const segments = portable.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
};

const readJsonState = async (target, fallback) => {
  await assertNotSymlinkFile(target, 'collaboration runtime state');
  const raw = await readFileSafe(target, null, { onlyMissing: true });
  if (raw == null) {
    return {
      state: structuredClone(fallback),
      hash: sha256Hex(''),
    };
  }
  try {
    const parsed = JSON.parse(raw);
    const collection = fallback.worktrees ? 'worktrees' : 'artifacts';
    if (
      !parsed
      || typeof parsed !== 'object'
      || parsed.version !== 1
      || parsed.runId !== fallback.runId
      || !Array.isArray(parsed[collection])
    ) {
      throw new Error('shape mismatch');
    }
    return {
      state: parsed,
      hash: sha256Hex(raw),
    };
  } catch {
    throw new Error(`collaboration runtime state is corrupt: ${target}`);
  }
};

const writeJsonState = async (target, value, { expectedHash = null } = {}) => {
  await assertNotSymlinkFile(target, 'collaboration runtime state');
  await ensureDir(path.dirname(target));
  await writeFileAtomic(
    target,
    `${JSON.stringify(value, null, 2)}\n`,
    {
      label: path.basename(target),
      mode: 0o600,
      expectedHash,
    },
  );
};

const readRuntimeState = async (target, fallback) => {
  try {
    return success('read', await readJsonState(target, fallback));
  } catch (error) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      error?.message || String(error),
    );
  }
};

const runtimePaths = (controlRoot, runId) => {
  const base = path.join(controlRoot, ...COLLAB_ROOT.split('/'), runId);
  return {
    base,
    worktrees: path.join(base, 'worktrees.json'),
    artifacts: path.join(base, 'artifacts.json'),
    checkouts: path.join(base, 'worktrees'),
    results: path.join(base, 'results'),
  };
};

const assertRuntimeRoot = async (controlRoot, runId) => {
  await assertNoSymlinkComponents(
    controlRoot,
    `${COLLAB_ROOT}/${runId}`,
    'collaboration runtime',
  );
};

const ensureRuntimeIgnored = async (controlRoot) => {
  try {
    await ensureGitignoreBaseline(controlRoot, [`${COLLAB_ROOT}/`]);
    return success('ready');
  } catch (error) {
    return failure(
      'paused',
      'gitignore_guard_failed',
      error?.message || String(error),
    );
  }
};

const emptyWorktreeState = (runId) => ({ version: 1, runId, worktrees: [] });
const emptyArtifactState = (runId) => ({ version: 1, runId, artifacts: [] });

const userStatusSnapshot = async (controlRoot) => {
  const status = await gitRun(
    controlRoot,
    '-c',
    'core.quotePath=false',
    'status',
    '--porcelain',
    '-uall',
    '--ignored=matching',
  );
  if (!status.ok) {
    return failure(
      'paused',
      'user_state_unavailable',
      status.stderr || status.stdout || 'cannot capture user change state',
    );
  }
  const text = status.stdout
    .split('\n')
    .filter(Boolean)
    .filter((line) => {
      const changed = line.slice(3).replace(/^"|"$/g, '');
      return changed !== '.relay' && !changed.startsWith('.relay/');
    })
    .join('\n');
  return success('ready', {
    text,
    sha256: sha256(Buffer.from(text, 'utf8')),
  });
};

const gitOutput = async (cwd, object, filePath) => {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', cwd, 'show', `${object}:${filePath}`],
      {
        encoding: 'buffer',
        maxBuffer: MAX_ARTIFACT_BYTES,
      },
    );
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch (error) {
    return null;
  }
};

const artifactIdentity = (artifact) =>
  `artifact-${createHash('sha256')
    .update(JSON.stringify({
      runId: artifact.runId,
      nodeId: artifact.nodeId,
      turnId: artifact.turnId,
      ref: artifact.ref,
    }))
    .digest('hex')
    .slice(0, 24)}`;

const normalizeExpectedDigest = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') return '';
  return value.trim().startsWith('sha256:') ? value.trim() : `sha256:${value.trim()}`;
};

const publicWorktree = (record, executionFence = null) => ({
  ...structuredClone(record),
  registeredPath: record.path,
  path: record.absolutePath || record.path,
  executionFence,
});

const normalizeIdList = (value, label) => {
  if (value === undefined) return success('ready', { value: [] });
  if (!Array.isArray(value) || value.some((item) => !safeId(item))) {
    return failure('invalid_request', 'invalid_request', `${label} must be an array of safe ids`);
  }
  return success('ready', { value: [...new Set(value)] });
};

const normalizeEnvironment = (value) => {
  if (value === undefined) return success('ready', { value: {} });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return failure('invalid_request', 'invalid_request', 'environment must be an object');
  }
  const normalized = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[A-Za-z0-9._-]+$/.test(key)) {
      return failure('invalid_request', 'invalid_request', `environment key is invalid: ${key}`);
    }
    if (
      item !== null
      && !['string', 'number', 'boolean'].includes(typeof item)
    ) {
      return failure(
        'invalid_request',
        'invalid_request',
        `environment value must be scalar: ${key}`,
      );
    }
    normalized[key] = item;
  }
  return success('ready', { value: normalized });
};

const normalizeGitInputs = async ({
  root,
  baseSha,
  inputRefs,
  gitInputs,
}) => {
  if (gitInputs === undefined) return success('ready', { value: [] });
  if (!Array.isArray(gitInputs)) {
    return failure('invalid_request', 'invalid_request', 'gitInputs must be an array');
  }
  const refs = new Set(inputRefs);
  const normalized = [];
  for (const input of gitInputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return failure('invalid_request', 'invalid_request', 'git input must be an object');
    }
    if (!safeId(input.inputRef) || !refs.has(input.inputRef)) {
      return failure(
        'invalid_request',
        'unknown_input_ref',
        'git input must reference a registered inputRef',
      );
    }
    if (typeof input.object !== 'string' || !/^[A-Za-z0-9._/@^~-]+$/.test(input.object)) {
      return failure('invalid_request', 'invalid_request', 'git input object is invalid');
    }
    const inputPath = relativePath(input.path);
    if (!inputPath) {
      return failure('invalid_request', 'invalid_request', 'git input path is invalid');
    }
    const commit = await gitRun(root, 'rev-parse', '--verify', `${input.object}^{commit}`);
    const tree = await gitRun(root, 'rev-parse', '--verify', `${input.object}^{tree}`);
    if (!commit.ok || !tree.ok) {
      return failure('not_found', 'unknown_reference', 'git input object is not a commit');
    }
    const resolvedCommit = commit.stdout.trim();
    const ancestry = resolvedCommit === baseSha
      ? { ok: true }
      : await gitRun(root, 'merge-base', '--is-ancestor', resolvedCommit, baseSha);
    if (!ancestry.ok) {
      return failure(
        'paused',
        'unapproved_git_input',
        'git input is not an ancestor of the registered base',
      );
    }
    const exists = await gitRun(root, 'cat-file', '-e', `${resolvedCommit}:${inputPath}`);
    if (!exists.ok) {
      return failure('not_found', 'unknown_reference', 'git input path does not exist in the commit');
    }
    normalized.push({
      inputRef: input.inputRef,
      object: resolvedCommit,
      resolvedCommit,
      resolvedTree: tree.stdout.trim(),
      path: inputPath,
    });
  }
  return success('ready', { value: normalized });
};

const resolveRegisteredReadPaths = async (root, gitInputs) => {
  const resolved = [];
  for (const input of gitInputs) {
    const absolute = path.resolve(root, ...input.path.split('/'));
    const parentRelative = path.posix.dirname(input.path);
    try {
      if (parentRelative !== '.') {
        await assertNoSymlinkComponents(root, parentRelative, 'registered input path');
      }
      await assertNotSymlinkFile(absolute, 'registered input');
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    const itemStat = await lstat(absolute).catch(() => null);
    if (!itemStat || (!itemStat.isFile() && !itemStat.isDirectory())) {
      return failure(
        'paused',
        'input_not_materialized',
        `registered input is not present in the control root: ${input.path}`,
      );
    }
    const actual = await realpath(absolute);
    if (!contained(root, actual, actual === root)) {
      return failure('paused', 'path_escape', 'registered input realpath escapes the control root');
    }
    resolved.push(actual);
  }
  return success('ready', { value: [...new Set(resolved)] });
};

const codexHarnessRoot = (runRoot, nodeId) =>
  path.join(runRoot, 'harness', nodeId);

const preflightCodexHarnessState = async ({
  root,
  runId,
  nodeId,
  adapterId,
  harnessStateSource,
}) => {
  if (adapterId !== 'codex') {
    return success('ready', {
      value: {
        enabled: false,
        network: false,
        networkPolicy: 'denied',
      },
    });
  }
  const source = harnessStateSource
    || process.env.CODEX_HOME
    || path.join(homedir(), '.codex');
  let sourceActual;
  try {
    const sourceStat = await lstat(source);
    if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex harness state source must be a real directory',
      );
    }
    sourceActual = await realpath(source);
  } catch (error) {
    return failure(
      'capability_unavailable',
      'capability_unavailable',
      `Codex harness state source is unavailable: ${error?.message || String(error)}`,
    );
  }
  const files = [];
  for (const name of CODEX_HARNESS_FILES) {
    const sourceFile = path.join(sourceActual, name);
    const itemStat = await lstat(sourceFile).catch(() => null);
    if (!itemStat) {
      if (name === 'auth.json') {
        return failure(
          'capability_unavailable',
          'capability_unavailable',
          'Codex harness state source does not contain auth.json',
        );
      }
      continue;
    }
    if (itemStat.isSymbolicLink() || !itemStat.isFile()) {
      return failure(
        'paused',
        'invalid_request',
        `Codex harness state file is not a regular file: ${name}`,
      );
    }
    files.push({ name, source: sourceFile });
  }
  const runRoot = path.join(root, ...COLLAB_ROOT.split('/'), runId);
  const stateRoot = codexHarnessRoot(runRoot, nodeId);
  if (existsSync(stateRoot)) {
    return failure(
      'paused',
      'orphan_harness_state',
      'Codex harness state exists without an active workspace record',
    );
  }
  return success('ready', {
    value: {
      enabled: true,
      sourceRoot: sourceActual,
      files,
      stateRoot,
      network: true,
      networkPolicy: 'official-provider',
    },
  });
};

const prepareCodexHarnessState = async (plan) => {
  if (!plan?.enabled) {
    return success('ready', { value: null });
  }
  const home = path.join(plan.stateRoot, 'home');
  const codexHome = path.join(plan.stateRoot, 'codex');
  const temp = path.join(plan.stateRoot, 'tmp');
  try {
    await ensureDir(path.dirname(plan.stateRoot));
    await mkdir(plan.stateRoot, { mode: 0o700 });
    await chmod(plan.stateRoot, 0o700);
    await mkdir(home, { mode: 0o700 });
    await mkdir(codexHome, { mode: 0o700 });
    await mkdir(temp, { mode: 0o700 });
    for (const file of plan.files) {
      const target = path.join(codexHome, file.name);
      await copyFile(file.source, target);
      await chmod(target, 0o600);
    }
  } catch (error) {
    await rm(plan.stateRoot, { recursive: true, force: true }).catch(() => {});
    return failure(
      'error',
      'harness_state_failed',
      `Codex harness state could not be prepared: ${error?.message || String(error)}`,
    );
  }
  return success('ready', {
    value: {
      ...plan,
      home,
      codexHome,
      temp,
      env: {
        HOME: home,
        CODEX_HOME: codexHome,
        TMPDIR: temp,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
      },
    },
  });
};

const removePreparedCodexHarnessState = async (state) => {
  if (!state?.stateRoot) return;
  await rm(state.stateRoot, { recursive: true, force: true }).catch(() => {});
};

const withRepoLock = async (root, holder, callback) => {
  const lock = await acquireRepoLock(root, holder, { waitMs: 30_000 });
  if (!lock.ok) {
    return failure('paused', 'repository_locked', `repository lock is held by ${lock.holder}`);
  }
  try {
    return await callback(lock);
  } finally {
    await lock.release();
  }
};

const rollbackCreatedWorktree = async (root, target) => {
  // This path is only used after a successful `worktree add` to a target that
  // preflight proved absent. Force-removing it cannot discard pre-existing user
  // content, and is required when repository hooks write inside the new checkout.
  const removed = await gitRun(root, 'worktree', 'remove', '--force', target);
  if (removed.ok) return success('rolled_back');
  return failure(
    'preserved',
    'rollback_failed',
    `post-create rollback failed: ${removed.stderr || removed.stdout}`,
    { path: target },
  );
};

const expectedWorkspaceRelative = (runId, nodeId, mode = 'worktree') =>
  path.posix.join(
    COLLAB_ROOT,
    runId,
    mode === 'result' ? 'results' : 'worktrees',
    nodeId,
  );

const validateWorkspaceRecord = async ({
  root,
  runId,
  nodeId,
  record,
  requireBaseHead = true,
}) => {
  const mode = record?.mode === 'result' ? 'result' : 'worktree';
  const expected = expectedWorkspaceRelative(runId, nodeId, mode);
  if (
    !record
    || record.runId !== runId
    || record.nodeId !== nodeId
    || record.status !== 'active'
    || record.path !== expected
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'node workspace record does not match its run/node path',
    );
  }
  const absolute = path.resolve(root, ...record.path.split('/'));
  const runBase = path.resolve(root, ...COLLAB_ROOT.split('/'), runId);
  if (!contained(runBase, absolute)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'node workspace record escapes its collaboration run directory',
    );
  }
  if (!existsSync(absolute)) {
    return failure('not_found', 'unknown_worktree', 'artifact owner worktree is missing');
  }
  const actual = await realpath(absolute);
  const runBaseReal = await realpath(runBase);
  if (!contained(runBaseReal, actual)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'node workspace realpath escapes its collaboration run directory',
    );
  }
  if (mode === 'worktree' && requireBaseHead) {
    const head = await gitRun(actual, 'rev-parse', 'HEAD');
    if (!head.ok || head.stdout.trim() !== record.baseSha) {
      return failure(
        'paused',
        'worktree_state_mismatch',
        'node worktree HEAD no longer matches its registered baseline',
      );
    }
  }
  return success('valid', { absolute: actual, mode });
};

const validateRegisteredGitInputs = async (root, record) => {
  const refs = new Set(record.inputRefs || []);
  for (const input of record.gitInputs || []) {
    if (
      !input
      || !safeId(input.inputRef)
      || !refs.has(input.inputRef)
      || !relativePath(input.path)
      || !/^[0-9a-f]{40}$/.test(String(input.object || ''))
      || input.object !== input.resolvedCommit
      || !/^[0-9a-f]{40}$/.test(String(input.resolvedCommit || ''))
      || !/^[0-9a-f]{40}$/.test(String(input.resolvedTree || ''))
    ) {
      return failure('paused', 'runtime_state_corrupt', 'registered git input metadata is invalid');
    }
    const commit = await gitRun(root, 'rev-parse', '--verify', `${input.resolvedCommit}^{commit}`);
    const tree = await gitRun(root, 'rev-parse', '--verify', `${input.resolvedCommit}^{tree}`);
    const ancestry = input.resolvedCommit === record.baseSha
      ? { ok: true }
      : await gitRun(root, 'merge-base', '--is-ancestor', input.resolvedCommit, record.baseSha);
    const exists = await gitRun(
      root,
      'cat-file',
      '-e',
      `${input.resolvedCommit}:${input.path}`,
    );
    if (
      !commit.ok
      || commit.stdout.trim() !== input.resolvedCommit
      || !tree.ok
      || tree.stdout.trim() !== input.resolvedTree
      || !ancestry.ok
      || !exists.ok
    ) {
      return failure('paused', 'runtime_state_corrupt', 'registered git input no longer verifies');
    }
  }
  return success('valid');
};

export const createCollabWorktreeManager = ({ controlRoot } = {}) => {
  if (typeof controlRoot !== 'string' || controlRoot.trim() === '') {
    return failure('invalid_request', 'invalid_request', 'controlRoot is required');
  }

  const resolveRoot = async () => {
    const roots = await resolveRelayRoots(controlRoot);
    return roots.controlRoot;
  };

  const createWriterWorktree = async ({
    runId,
    nodeId,
    baseSha,
    expectedBranch,
    expectedHead,
    writeScope,
    inputRefs,
    dependencies,
    environment,
    gitInputs,
    adapterId = null,
    harnessStateSource = null,
    userId = null,
    grantVersion = 1,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    if (typeof baseSha !== 'string' || !/^[0-9a-f]{40}$/.test(baseSha)) {
      return failure('invalid_request', 'invalid_request', 'baseSha must be a full 40-hex commit SHA');
    }
    if (!Array.isArray(writeScope) || writeScope.some((item) => typeof item !== 'string')) {
      return failure('invalid_request', 'invalid_request', 'writeScope must be an array of paths');
    }
    if (userId !== null && (typeof userId !== 'string' || userId.trim() === '')) {
      return failure('invalid_request', 'invalid_request', 'userId must be a non-empty string');
    }
    if (!Number.isInteger(grantVersion) || grantVersion < 1) {
      return failure('invalid_request', 'invalid_request', 'grantVersion must be a positive integer');
    }
    const root = await resolveRoot();
    const inputRefsRead = normalizeIdList(inputRefs, 'inputRefs');
    if (!inputRefsRead.ok) return inputRefsRead;
    const dependenciesRead = normalizeIdList(dependencies, 'dependencies');
    if (!dependenciesRead.ok) return dependenciesRead;
    const environmentRead = normalizeEnvironment(environment);
    if (!environmentRead.ok) return environmentRead;
    const gitInputsRead = await normalizeGitInputs({
      root,
      baseSha,
      inputRefs: inputRefsRead.value,
      gitInputs,
    });
    if (!gitInputsRead.ok) return gitInputsRead;

    // All non-mutating preflight checks finish before .gitignore or worktrees are written.
    const head = await gitRun(root, 'rev-parse', 'HEAD');
    if (!head.ok) return failure('error', 'git_error', head.stderr || head.stdout);
    if (expectedHead && head.stdout.trim() !== expectedHead) {
      return failure('paused', 'head_changed', 'controlRoot HEAD changed before worktree materialization');
    }
    const branch = await gitRun(root, 'symbolic-ref', '-q', '--short', 'HEAD');
    if (!branch.ok) {
      return failure('paused', 'branch_unavailable', 'controlRoot must be on a named task branch');
    }
    if (expectedBranch && branch.stdout.trim() !== expectedBranch) {
      return failure('paused', 'branch_changed', 'controlRoot is not on the registered task branch');
    }
    const commit = await gitRun(root, 'cat-file', '-e', `${baseSha}^{commit}`);
    if (!commit.ok) {
      return failure('invalid_request', 'unknown_reference', 'baseSha is not a commit in this repository');
    }
    const paths = runtimePaths(root, runId);
    await assertNoSymlinkComponents(root, `${COLLAB_ROOT}/${runId}`, 'collaboration runtime');
    const targetRelative = path.posix.join(COLLAB_ROOT, runId, 'worktrees', nodeId);
    const target = path.resolve(root, ...targetRelative.split('/'));
    if (!contained(path.resolve(root, ...COLLAB_ROOT.split('/'), runId), target)) {
      return failure('invalid_request', 'path_escape', 'node worktree path escapes its run directory');
    }
    const fencePreflight = await preflightCollabExecutionFence({
      workspaceRoot: target,
      writeScope,
      denyReadRoots: [root],
    });
    if (!fencePreflight.ok) return fencePreflight;
    const preflightState = await readRuntimeState(
      paths.worktrees,
      emptyWorktreeState(runId),
    );
    if (!preflightState.ok) return preflightState;
    const preflightRecord = preflightState.state.worktrees.find(
      (entry) => entry.nodeId === nodeId,
    );
    if (
      preflightRecord?.status === 'active'
      && preflightRecord.adapterId
      && adapterId
      && preflightRecord.adapterId !== adapterId
    ) {
      return failure('paused', 'adapter_changed', 'active node worktree belongs to another adapter');
    }
    let harnessPlan = {
      enabled: false,
      network: false,
      networkPolicy: 'denied',
    };
    if (preflightRecord?.status !== 'active') {
      const harnessRead = await preflightCodexHarnessState({
        root,
        runId,
        nodeId,
        adapterId,
        harnessStateSource,
      });
      if (!harnessRead.ok) return harnessRead;
      harnessPlan = harnessRead.value;
    }
    if (preflightRecord?.status !== 'active' && existsSync(target)) {
      return failure(
        'paused',
        'orphan_worktree',
        'node worktree path exists without a matching active runtime record',
      );
    }
    const initialStatus = await userStatusSnapshot(root);
    if (!initialStatus.ok) return initialStatus;

    return withRepoLock(root, `collab-writer:${runId}:${nodeId}`, async () => {
      const lockedHead = await gitRun(root, 'rev-parse', 'HEAD');
      const lockedBranch = await gitRun(root, 'symbolic-ref', '-q', '--short', 'HEAD');
      if (
        !lockedHead.ok
        || lockedHead.stdout.trim() !== head.stdout.trim()
        || !lockedBranch.ok
        || lockedBranch.stdout.trim() !== branch.stdout.trim()
      ) {
        return failure('paused', 'source_changed', 'controlRoot changed while waiting for the repo lock');
      }
      const ignore = await ensureRuntimeIgnored(root);
      if (!ignore.ok) return ignore;
      const beforeStatus = await userStatusSnapshot(root);
      if (!beforeStatus.ok) return beforeStatus;
      const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
      if (!readWorktrees.ok) return readWorktrees;
      const worktreeState = readWorktrees.state;
      const previous = worktreeState.worktrees.find((entry) => entry.nodeId === nodeId);
      if (previous?.status === 'active') {
        if (previous.adapterId && adapterId && previous.adapterId !== adapterId) {
          return failure('paused', 'adapter_changed', 'active node worktree belongs to another adapter');
        }
        if (previous.baseSha !== baseSha) {
          return failure('paused', 'base_changed', 'active node worktree was created from another base');
        }
        if (JSON.stringify(previous.writeScope) !== JSON.stringify(writeScope)) {
          return failure('paused', 'write_scope_changed', 'active node worktree has another writeScope');
        }
        const valid = await validateWorkspaceRecord({
          root,
          runId,
          nodeId,
          record: previous,
        });
        if (!valid.ok) return valid;
        const restored = await createCollabExecutionFence({
          workspaceRoot: valid.absolute,
          writeScope: previous.writeScope,
          tempRoot: previous.executionFence?.tempRoot,
          userId: previous.executionFence?.userId || null,
          grantVersion: previous.executionFence?.grantVersion || null,
          denyReadRoots: [root],
          stateRoot: previous.executionFence?.stateRoot || null,
          env: previous.executionFence?.env || {},
          network: previous.executionFence?.network === true,
          networkPolicy: previous.executionFence?.networkPolicy || 'denied',
        });
        if (!restored.ok) return restored;
        return success('ready', {
          worktree: publicWorktree(previous, restored.fence),
          reused: true,
        });
      }
      if (existsSync(target)) {
        return failure(
          'paused',
          'orphan_worktree',
          'node worktree path exists without a matching active runtime record',
        );
      }
      await ensureDir(paths.checkouts);
      const tempRoot = path.join(paths.base, 'tmp', nodeId);
      await ensureDir(tempRoot);
      const added = await gitRun(root, 'worktree', 'add', '--detach', target, baseSha);
      if (!added.ok) {
        return failure('error', 'git_worktree_add_failed', added.stderr || added.stdout);
      }
      let fence = null;
      let preparedHarness = null;
      try {
        const actual = await realpath(target);
        const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
        if (!contained(runBase, actual)) {
          const rollback = await rollbackCreatedWorktree(root, target);
          return rollback.ok
            ? failure('paused', 'path_escape', 'node worktree realpath escaped its run directory')
            : rollback;
        }
        const afterStatus = await userStatusSnapshot(root);
        if (!afterStatus.ok) {
          const rollback = await rollbackCreatedWorktree(root, target);
          return rollback.ok ? afterStatus : rollback;
        }
        if (beforeStatus.text !== afterStatus.text) {
          const rollback = await rollbackCreatedWorktree(root, target);
          return rollback.ok
            ? failure(
                'paused',
                'user_state_changed',
                'controlRoot user state changed while materializing the node worktree',
              )
            : rollback;
        }
        const harnessPrepared = await prepareCodexHarnessState(harnessPlan);
        if (!harnessPrepared.ok) {
          const rollback = await rollbackCreatedWorktree(root, target);
          return rollback.ok ? harnessPrepared : rollback;
        }
        preparedHarness = harnessPrepared.value;
        const fenced = await createCollabExecutionFence({
          workspaceRoot: actual,
          writeScope,
          tempRoot,
          userId,
          grantVersion,
          denyReadRoots: [root],
          stateRoot: preparedHarness?.stateRoot || null,
          env: preparedHarness?.env || {},
          network: preparedHarness?.network === true,
          networkPolicy: preparedHarness?.networkPolicy || 'denied',
        });
        if (!fenced.ok) {
          const rollback = await rollbackCreatedWorktree(root, target);
          await removePreparedCodexHarnessState(preparedHarness);
          return rollback.ok ? fenced : rollback;
        }
        fence = fenced.fence;
        const record = {
          runId,
          nodeId,
          mode: 'worktree',
          path: targetRelative,
          absolutePath: actual,
          baseSha,
          branch: 'detached',
          writeScope: fence.writeScope,
          inputRefs: inputRefsRead.value,
          dependencies: dependenciesRead.value,
          environment: environmentRead.value,
          gitInputs: gitInputsRead.value,
          adapterId: adapterId || previous?.adapterId || null,
          harnessState: preparedHarness
            ? {
                root: preparedHarness.stateRoot,
                home: preparedHarness.home,
                codexHome: preparedHarness.codexHome,
              }
            : null,
          localChangesFingerprint: beforeStatus.sha256,
          executionFence: fence.toRecord(),
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        if (previous) Object.assign(previous, record);
        else worktreeState.worktrees.push(record);
        try {
          await writeJsonState(paths.worktrees, worktreeState, {
            expectedHash: readWorktrees.hash,
          });
        } catch (error) {
          const rollback = await rollbackCreatedWorktree(root, target);
          await removePreparedCodexHarnessState(preparedHarness);
          return rollback.ok
            ? failure('paused', 'registry_cas_failed', error?.message || String(error))
            : rollback;
        }
        return success('ready', {
          worktree: publicWorktree(record, fence),
          reused: false,
        });
      } catch (error) {
        const rollback = await rollbackCreatedWorktree(root, target);
        await removePreparedCodexHarnessState(preparedHarness);
        return rollback.ok
          ? failure('error', 'worktree_materialization_failed', error?.message || String(error))
          : rollback;
      }
    });
  };

  const createResultWorkspace = async ({
    runId,
    nodeId,
    baseSha,
    inputRefs,
    dependencies,
    environment,
    gitInputs,
    adapterId = null,
    harnessStateSource = null,
    userId = null,
    grantVersion = 1,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    if (userId !== null && (typeof userId !== 'string' || userId.trim() === '')) {
      return failure('invalid_request', 'invalid_request', 'userId must be a non-empty string');
    }
    if (!Number.isInteger(grantVersion) || grantVersion < 1) {
      return failure('invalid_request', 'invalid_request', 'grantVersion must be a positive integer');
    }
    const root = await resolveRoot();
    const head = await gitRun(root, 'rev-parse', 'HEAD');
    if (!head.ok) return failure('error', 'git_error', head.stderr || head.stdout);
    const registeredBase = baseSha || head.stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(registeredBase)) {
      return failure('invalid_request', 'invalid_request', 'result workspace baseSha is invalid');
    }
    const commit = await gitRun(root, 'cat-file', '-e', `${registeredBase}^{commit}`);
    if (!commit.ok) return failure('invalid_request', 'unknown_reference', 'result baseSha is unknown');
    const inputRefsRead = normalizeIdList(inputRefs, 'inputRefs');
    if (!inputRefsRead.ok) return inputRefsRead;
    const dependenciesRead = normalizeIdList(dependencies, 'dependencies');
    if (!dependenciesRead.ok) return dependenciesRead;
    const environmentRead = normalizeEnvironment(environment);
    if (!environmentRead.ok) return environmentRead;
    const gitInputsRead = await normalizeGitInputs({
      root,
      baseSha: registeredBase,
      inputRefs: inputRefsRead.value,
      gitInputs,
    });
    if (!gitInputsRead.ok) return gitInputsRead;
    const readPathsRead = await resolveRegisteredReadPaths(root, gitInputsRead.value);
    if (!readPathsRead.ok) return readPathsRead;
    const initialStatus = await userStatusSnapshot(root);
    if (!initialStatus.ok) return initialStatus;
    const paths = runtimePaths(root, runId);
    await assertNoSymlinkComponents(root, `${COLLAB_ROOT}/${runId}`, 'collaboration runtime');
    const targetRelative = path.posix.join(COLLAB_ROOT, runId, 'results', nodeId);
    const target = path.resolve(root, ...targetRelative.split('/'));
    if (!contained(path.resolve(root, ...COLLAB_ROOT.split('/'), runId), target)) {
      return failure('invalid_request', 'path_escape', 'result workspace escapes its run directory');
    }
    const fencePreflight = await preflightCollabExecutionFence({
      workspaceRoot: target,
      writeScope: ['**'],
      denyReadRoots: [root],
      readPaths: readPathsRead.value,
      readMode: 'approved-inputs',
    });
    if (!fencePreflight.ok) return fencePreflight;
    const preflightState = await readRuntimeState(
      paths.worktrees,
      emptyWorktreeState(runId),
    );
    if (!preflightState.ok) return preflightState;
    const preflightRecord = preflightState.state.worktrees.find(
      (entry) => entry.nodeId === nodeId,
    );
    if (
      preflightRecord?.status === 'active'
      && preflightRecord.adapterId
      && adapterId
      && preflightRecord.adapterId !== adapterId
    ) {
      return failure('paused', 'adapter_changed', 'active result workspace belongs to another adapter');
    }
    let harnessPlan = {
      enabled: false,
      network: false,
      networkPolicy: 'denied',
    };
    if (preflightRecord?.status !== 'active') {
      const harnessRead = await preflightCodexHarnessState({
        root,
        runId,
        nodeId,
        adapterId,
        harnessStateSource,
      });
      if (!harnessRead.ok) return harnessRead;
      harnessPlan = harnessRead.value;
    }
    if (preflightRecord?.status !== 'active' && existsSync(target)) {
      return failure(
        'paused',
        'orphan_workspace',
        'result workspace exists without a matching active runtime record',
      );
    }
    return withRepoLock(root, `collab-result:${runId}:${nodeId}`, async () => {
      const lockedHead = await gitRun(root, 'rev-parse', 'HEAD');
      if (!lockedHead.ok || lockedHead.stdout.trim() !== head.stdout.trim()) {
        return failure('paused', 'source_changed', 'controlRoot HEAD changed while waiting for the repo lock');
      }
      const ignore = await ensureRuntimeIgnored(root);
      if (!ignore.ok) return ignore;
      const beforeStatus = await userStatusSnapshot(root);
      if (!beforeStatus.ok) return beforeStatus;
      const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
      if (!readWorktrees.ok) return readWorktrees;
      const state = readWorktrees.state;
      const previous = state.worktrees.find((entry) => entry.nodeId === nodeId);
      if (previous?.status === 'active') {
        if (previous.adapterId && adapterId && previous.adapterId !== adapterId) {
          return failure('paused', 'adapter_changed', 'active result workspace belongs to another adapter');
        }
        if (previous.mode !== 'result') {
          return failure('paused', 'workspace_conflict', 'node already owns an active worktree');
        }
        const valid = await validateWorkspaceRecord({
          root,
          runId,
          nodeId,
          record: previous,
          requireBaseHead: false,
        });
        if (!valid.ok) return valid;
        const previousReadPaths = await resolveRegisteredReadPaths(root, previous.gitInputs || []);
        if (!previousReadPaths.ok) return previousReadPaths;
        const restored = await createCollabExecutionFence({
          workspaceRoot: valid.absolute,
          writeScope: previous.writeScope,
          tempRoot: previous.executionFence?.tempRoot,
          userId: previous.executionFence?.userId || null,
          grantVersion: previous.executionFence?.grantVersion || null,
          denyReadRoots: [root],
          readPaths: previousReadPaths.value,
          readMode: 'approved-inputs',
          stateRoot: previous.executionFence?.stateRoot || null,
          env: previous.executionFence?.env || {},
          network: previous.executionFence?.network === true,
          networkPolicy: previous.executionFence?.networkPolicy || 'denied',
        });
        if (!restored.ok) return restored;
        return success('ready', {
          workspace: publicWorktree(previous, restored.fence),
          reused: true,
        });
      }
      if (existsSync(target)) {
        return failure(
          'paused',
          'orphan_workspace',
          'result workspace exists without a matching active runtime record',
        );
      }
      await ensureDir(target);
      const tempRoot = path.join(target, '.tmp');
      await ensureDir(tempRoot);
      let preparedHarness = null;
      try {
        const actual = await realpath(target);
        const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
        if (!contained(runBase, actual)) throw new Error('result workspace realpath escaped its run directory');
        const harnessPrepared = await prepareCodexHarnessState(harnessPlan);
        if (!harnessPrepared.ok) throw new Error(harnessPrepared.message);
        preparedHarness = harnessPrepared.value;
        const fenced = await createCollabExecutionFence({
          workspaceRoot: actual,
          writeScope: ['**'],
          denyReadRoots: [root],
          readPaths: readPathsRead.value,
          readMode: 'approved-inputs',
          stateRoot: preparedHarness?.stateRoot || null,
          env: preparedHarness?.env || {},
          network: preparedHarness?.network === true,
          networkPolicy: preparedHarness?.networkPolicy || 'denied',
          tempRoot,
          userId,
          grantVersion,
        });
        if (!fenced.ok) throw new Error(fenced.message);
        const afterStatus = await userStatusSnapshot(root);
        if (!afterStatus.ok) throw new Error(afterStatus.message);
        if (beforeStatus.text !== afterStatus.text) {
          throw new Error('controlRoot user state changed while creating the result workspace');
        }
        const record = {
          runId,
          nodeId,
          mode: 'result',
          path: targetRelative,
          absolutePath: actual,
          baseSha: registeredBase,
          branch: null,
          writeScope: fenced.fence.writeScope,
          inputRefs: inputRefsRead.value,
          dependencies: dependenciesRead.value,
          environment: environmentRead.value,
          gitInputs: gitInputsRead.value,
          adapterId: adapterId || previous?.adapterId || null,
          harnessState: preparedHarness
            ? {
                root: preparedHarness.stateRoot,
                home: preparedHarness.home,
                codexHome: preparedHarness.codexHome,
              }
            : null,
          localChangesFingerprint: beforeStatus.sha256,
          executionFence: fenced.fence.toRecord(),
          status: 'active',
          createdAt: new Date().toISOString(),
        };
        if (previous) Object.assign(previous, record);
        else state.worktrees.push(record);
        await writeJsonState(paths.worktrees, state, { expectedHash: readWorktrees.hash });
        return success('ready', {
          workspace: publicWorktree(record, fenced.fence),
          reused: false,
        });
      } catch (error) {
        await removePreparedCodexHarnessState(preparedHarness);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
        await rm(target, { recursive: true, force: true }).catch(() => {});
        return failure('error', 'result_workspace_failed', error?.message || String(error));
      }
    });
  };

  const artifactBytes = async ({ runId, nodeId, ref }) => {
    const root = await resolveRoot();
    try {
      await assertRuntimeRoot(root, runId);
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    const paths = runtimePaths(root, runId);
    const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
    if (!readWorktrees.ok) return readWorktrees;
    const worktreeState = readWorktrees.state;
    const worktree = worktreeState.worktrees.find(
      (entry) => entry.nodeId === nodeId,
    );
    if (!worktree) {
      return failure('not_found', 'unknown_worktree', 'artifact owner worktree is not active');
    }
    const workspace = await validateWorkspaceRecord({
      root,
      runId,
      nodeId,
      record: worktree,
      requireBaseHead: false,
    });
    if (!workspace.ok) return workspace;
    const worktreePath = workspace.absolute;
    const gitInputsValid = await validateRegisteredGitInputs(root, worktree);
    if (!gitInputsValid.ok) return gitInputsValid;
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
      return failure('invalid_request', 'invalid_request', 'artifact ref must be an object');
    }
    const filePath = relativePath(ref.path);
    if (!filePath) {
      return failure(
        'invalid_request',
        'invalid_request',
        'artifact path must be repository-relative without traversal',
      );
    }
    if (ref.kind === 'file') {
      const absolute = path.resolve(worktreePath, ...filePath.split('/'));
      if (!contained(worktreePath, absolute)) {
        return failure('invalid_request', 'path_escape', 'artifact path escapes the node worktree');
      }
      const parentRelative = path.posix.dirname(filePath);
      try {
        if (parentRelative !== '.') {
          await assertNoSymlinkComponents(worktreePath, parentRelative, 'artifact path');
        }
        await assertNotSymlinkFile(absolute, 'artifact');
      } catch (error) {
        return failure('paused', 'symlink_escape', error?.message || String(error));
      }
      const itemStat = await stat(absolute).catch(() => null);
      if (!itemStat?.isFile()) {
        return failure('not_found', 'artifact_not_found', 'artifact file does not exist');
      }
      if (itemStat.size > MAX_ARTIFACT_BYTES) {
        return failure(
          'paused',
          'artifact_too_large',
          `artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte registration limit`,
        );
      }
      if (itemStat.nlink > 1) {
        return failure(
          'paused',
          'hardlink_target',
          'artifact has multiple hard links and may alias content outside the node workspace',
        );
      }
      const actual = await realpath(absolute);
      if (!contained(await realpath(worktreePath), actual)) {
        return failure('paused', 'path_escape', 'artifact realpath escapes the node worktree');
      }
      const bytes = await readFile(actual);
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return failure('paused', 'artifact_too_large', 'artifact exceeded the registration size limit');
      }
      return success('read', { bytes, worktree });
    }
    if (ref.kind === 'git') {
      const source = ref.source || 'input';
      if (source === 'input') {
        if (!safeId(ref.inputRef)) {
          return failure(
            'invalid_request',
            'unknown_input_ref',
            'input git artifact requires a registered inputRef',
          );
        }
        const registered = (worktree.gitInputs || []).find(
          (input) => input.inputRef === ref.inputRef && input.path === filePath,
        );
        if (!registered) {
          return failure(
            'invalid_request',
            'unknown_input_ref',
            'git artifact is not registered to this node/run input set',
          );
        }
        if (ref.object && ref.object !== registered.resolvedCommit) {
          return failure(
            'paused',
            'unapproved_git_input',
            'git artifact object differs from the resolved registered input',
          );
        }
        const bytes = await gitOutput(root, registered.resolvedCommit, filePath);
        if (!bytes) {
          return failure('not_found', 'artifact_not_found', 'git artifact path does not exist in the object');
        }
        if (bytes.length > MAX_ARTIFACT_BYTES) {
          return failure('paused', 'artifact_too_large', 'git artifact exceeds the registration size limit');
        }
        return success('read', {
          bytes,
          worktree,
          gitMeta: {
            source: 'input',
            inputRef: registered.inputRef,
            resolvedCommit: registered.resolvedCommit,
            resolvedTree: registered.resolvedTree,
          },
        });
      }
      if (source === 'output') {
        if (ref.inputRef !== undefined) {
          return failure(
            'invalid_request',
            'invalid_request',
            'node output git artifact must not claim an inputRef',
          );
        }
        if (
          typeof ref.object !== 'string'
          || !/^[A-Za-z0-9._/@^~-]+$/.test(ref.object)
        ) {
          return failure(
            'invalid_request',
            'invalid_request',
            'node output git artifact requires a resolvable object',
          );
        }
        const commit = await gitRun(worktreePath, 'rev-parse', '--verify', `${ref.object}^{commit}`);
        const tree = await gitRun(worktreePath, 'rev-parse', '--verify', `${ref.object}^{tree}`);
        const head = await gitRun(worktreePath, 'rev-parse', 'HEAD');
        if (!commit.ok || !tree.ok || !head.ok) {
          return failure('not_found', 'unknown_reference', 'node output git object is unavailable');
        }
        const resolvedCommit = commit.stdout.trim();
        const nodeHead = head.stdout.trim();
        const fromBase = resolvedCommit === worktree.baseSha
          ? { ok: false }
          : await gitRun(root, 'merge-base', '--is-ancestor', worktree.baseSha, resolvedCommit);
        const inNodeHead = await gitRun(root, 'merge-base', '--is-ancestor', resolvedCommit, nodeHead);
        if (!fromBase.ok || !inNodeHead.ok) {
          return failure(
            'paused',
            'unapproved_git_output',
            'node output must descend from the registered base and belong to the current worktree HEAD',
          );
        }
        const exists = await gitRun(worktreePath, 'cat-file', '-e', `${resolvedCommit}:${filePath}`);
        if (!exists.ok) {
          return failure('not_found', 'artifact_not_found', 'node output path does not exist in the commit');
        }
        const bytes = await gitOutput(worktreePath, resolvedCommit, filePath);
        if (!bytes) {
          return failure('not_found', 'artifact_not_found', 'node output path is unreadable');
        }
        if (bytes.length > MAX_ARTIFACT_BYTES) {
          return failure('paused', 'artifact_too_large', 'git artifact exceeds the registration size limit');
        }
        return success('read', {
          bytes,
          worktree,
          gitMeta: {
            source: 'output',
            resolvedCommit,
            resolvedTree: tree.stdout.trim(),
            nodeHeadAtRegistration: nodeHead,
          },
        });
      }
      return failure(
        'invalid_request',
        'invalid_request',
        'git artifact source must be input or output',
      );
    }
    return failure('invalid_request', 'invalid_request', 'artifact ref.kind must be file or git');
  };

  const recordArtifact = async ({
    runId,
    nodeId,
    turnId,
    ref,
    expectedSha256,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId) || !safeId(turnId)) {
      return failure('invalid_request', 'invalid_request', 'runId, nodeId, and turnId must be safe ids');
    }
    const owned = await artifactBytes({ runId, nodeId, ref });
    if (!owned.ok) return owned;
    const digest = sha256(owned.bytes);
    const expected = normalizeExpectedDigest(expectedSha256);
    if (expected === '') {
      return failure('invalid_request', 'invalid_request', 'expectedSha256 must be a non-empty digest');
    }
    if (expected && expected !== digest) {
      return failure(
        'paused',
        'artifact_hash_mismatch',
        'artifact bytes do not match the registered hash',
        { expected, actual: digest },
      );
    }
    const root = await resolveRoot();
    return withRepoLock(root, `collab-artifact:${runId}:${nodeId}`, async () => {
      const paths = runtimePaths(root, runId);
      const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
      if (!readArtifacts.ok) return readArtifacts;
      const artifactState = readArtifacts.state;
      const artifact = {
        runId,
        nodeId,
        turnId,
        ref: {
          kind: ref.kind,
          path: relativePath(ref.path),
          ...(owned.gitMeta || {}),
        },
        sha256: digest,
        bytes: owned.bytes.length,
        registeredAt: new Date().toISOString(),
      };
      artifact.artifactId = artifactIdentity(artifact);
      const previous = artifactState.artifacts.find(
        (entry) => entry.artifactId === artifact.artifactId,
      );
      if (previous) {
        if (previous.sha256 !== artifact.sha256) {
          return failure('paused', 'artifact_hash_mismatch', 'registered artifact changed');
        }
        return success('registered', { artifact: structuredClone(previous), replayed: true });
      }

      let durableRef = null;
      if (ref.kind === 'git') {
        durableRef = `refs/relay/collab/${runId}/artifacts/${artifact.artifactId}`;
        const existing = await gitRun(root, 'rev-parse', '--verify', '--quiet', durableRef);
        if (existing.ok && existing.stdout.trim() !== owned.gitMeta.resolvedCommit) {
          return failure('paused', 'artifact_ref_conflict', 'durable artifact ref points to another commit');
        }
        if (!existing.ok) {
          const updated = await gitRun(
            root,
            'update-ref',
            durableRef,
            owned.gitMeta.resolvedCommit,
          );
          if (!updated.ok) {
            return failure('error', 'git_ref_failed', updated.stderr || updated.stdout);
          }
        }
        artifact.ref.durableRef = durableRef;
      }
      artifactState.artifacts.push(artifact);
      try {
        await writeJsonState(paths.artifacts, artifactState, {
          expectedHash: readArtifacts.hash,
        });
      } catch (error) {
        if (durableRef) await gitRun(root, 'update-ref', '-d', durableRef);
        return failure('paused', 'registry_cas_failed', error?.message || String(error));
      }
      return success('registered', { artifact: structuredClone(artifact), replayed: false });
    });
  };

  const verifyArtifact = async ({ runId, artifactId } = {}) => {
    if (!safeId(runId) || !safeId(artifactId)) {
      return failure('invalid_request', 'invalid_request', 'runId and artifactId are required');
    }
    const root = await resolveRoot();
    try {
      await assertRuntimeRoot(root, runId);
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    const paths = runtimePaths(root, runId);
    const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
    if (!readArtifacts.ok) return readArtifacts;
    const artifactState = readArtifacts.state;
    const artifact = artifactState.artifacts.find((entry) => entry.artifactId === artifactId);
    if (!artifact) return failure('not_found', 'not_found', 'artifact is not registered');
    if (
      artifact.runId !== runId
      || !safeId(artifact.nodeId)
      || !safeId(artifact.turnId)
      || !artifact.ref
      || !/^sha256:[0-9a-f]{64}$/.test(String(artifact.sha256 || ''))
    ) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'registered artifact metadata is incomplete or crosses its run',
      );
    }
    let actual;
    if (artifact.ref.kind === 'git') {
      const source = artifact.ref.source || 'input';
      if (
        !['input', 'output'].includes(source)
        || !/^[0-9a-f]{40}$/.test(String(artifact.ref.resolvedCommit || ''))
        || !/^[0-9a-f]{40}$/.test(String(artifact.ref.resolvedTree || ''))
        || artifact.ref.durableRef
          !== `refs/relay/collab/${runId}/artifacts/${artifact.artifactId}`
        || (source === 'input' && !safeId(artifact.ref.inputRef))
        || (
          source === 'output'
          && (
            artifact.ref.inputRef !== undefined
            || !/^[0-9a-f]{40}$/.test(String(artifact.ref.nodeHeadAtRegistration || ''))
          )
        )
      ) {
        return failure('paused', 'runtime_state_corrupt', 'registered git artifact metadata is invalid');
      }
      const durable = await gitRun(
        root,
        'rev-parse',
        '--verify',
        '--quiet',
        artifact.ref.durableRef,
      );
      if (!durable.ok || durable.stdout.trim() !== artifact.ref.resolvedCommit) {
        return failure('paused', 'artifact_ref_missing', 'durable git artifact ref is missing or moved');
      }
      const bytes = await gitOutput(
        root,
        artifact.ref.resolvedCommit,
        artifact.ref.path,
      );
      if (!bytes) return failure('not_found', 'artifact_not_found', 'durable git artifact is unreadable');
      actual = sha256(bytes);
    } else {
      const current = await artifactBytes({
        runId: artifact.runId,
        nodeId: artifact.nodeId,
        ref: artifact.ref,
      });
      if (!current.ok) return current;
      actual = sha256(current.bytes);
    }
    if (actual !== artifact.sha256) {
      return failure(
        'paused',
        'artifact_hash_mismatch',
        'artifact bytes changed after registration',
        { expected: artifact.sha256, actual },
      );
    }
    return success('verified', { artifact: structuredClone(artifact), actual });
  };

  const releaseWriterWorktree = async ({ runId, nodeId } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId are required');
    }
    const root = await resolveRoot();
    try {
      await assertRuntimeRoot(root, runId);
    } catch (error) {
      return failure('paused', 'symlink_escape', error?.message || String(error));
    }
    const paths = runtimePaths(root, runId);
    const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
    if (!readWorktrees.ok) return readWorktrees;
    const worktreeState = readWorktrees.state;
    const worktree = worktreeState.worktrees.find((entry) => entry.nodeId === nodeId);
    if (!worktree) return failure('not_found', 'not_found', 'node worktree is not registered');
    if (worktree.status === 'released') return success('released', { worktree: structuredClone(worktree) });
    const workspace = await validateWorkspaceRecord({
      root,
      runId,
      nodeId,
      record: worktree,
      requireBaseHead: false,
    });
    if (!workspace.ok) return workspace;
    const readArtifacts = await readRuntimeState(paths.artifacts, emptyArtifactState(runId));
    if (!readArtifacts.ok) return readArtifacts;
    const artifactState = readArtifacts.state;
    if (artifactState.artifacts.some((artifact) => artifact.nodeId === nodeId && artifact.ref.kind === 'file')) {
      return failure(
        'preserved',
        'artifact_referenced',
        'node worktree still backs a registered file artifact',
      );
    }
    const absolute = workspace.absolute;
    const status = await gitRun(
      absolute,
      '-c',
      'core.quotePath=false',
      'status',
      '--porcelain',
      '-uall',
      '--ignored=matching',
    );
    if (!status.ok) {
      return failure('paused', 'worktree_status_unavailable', status.stderr || status.stdout);
    }
    if (status.stdout.trim() !== '') {
      return failure(
        'preserved',
        'worktree_not_clean',
        'worktree has untracked, ignored, or modified local content and was preserved',
      );
    }
    const removed = await gitRun(root, 'worktree', 'remove', absolute);
    if (!removed.ok) {
      return failure('preserved', 'worktree_remove_failed', removed.stderr || removed.stdout);
    }
    worktree.status = 'released';
    worktree.releasedAt = new Date().toISOString();
    try {
      await writeJsonState(paths.worktrees, worktreeState, {
        expectedHash: readWorktrees.hash,
      });
    } catch (error) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        `worktree was removed but release state CAS failed: ${error?.message || error}`,
      );
    }
    return success('released', { worktree: structuredClone(worktree) });
  };

  return success('ready', {
    manager: {
      createWriterWorktree,
      createResultWorkspace,
      recordArtifact,
      verifyArtifact,
      releaseWriterWorktree,
    },
  });
};
