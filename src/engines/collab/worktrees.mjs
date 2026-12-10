import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  lstat,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  ensureDir,
  gitRun,
  readFileSafe,
  writeFileAtomic,
} from '../../util.mjs';
import { ensureGitignoreBaseline } from '../../config.mjs';
import { resolveRelayRoots } from '../worktree.mjs';

const execFileAsync = promisify(execFile);
const COLLAB_ROOT = '.relay/collab';
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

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
  if (raw == null) return structuredClone(fallback);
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
    return parsed;
  } catch {
    throw new Error(`collaboration runtime state is corrupt: ${target}`);
  }
};

const writeJsonState = async (target, value) => {
  await assertNotSymlinkFile(target, 'collaboration runtime state');
  await ensureDir(path.dirname(target));
  await writeFileAtomic(
    target,
    `${JSON.stringify(value, null, 2)}\n`,
    { label: path.basename(target), mode: 0o600 },
  );
};

const readRuntimeState = async (target, fallback) => {
  try {
    return success('read', { state: await readJsonState(target, fallback) });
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
  if (!status.ok) return null;
  return status.stdout
    .split('\n')
    .filter(Boolean)
    .filter((line) => {
      const changed = line.slice(3).replace(/^"|"$/g, '');
      return changed !== '.relay' && !changed.startsWith('.relay/');
    })
    .join('\n');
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

const publicWorktree = (record) => ({
  ...structuredClone(record),
  registeredPath: record.path,
  path: record.absolutePath || record.path,
});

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
    const root = await resolveRoot();
    const ignore = await ensureRuntimeIgnored(root);
    if (!ignore.ok) return ignore;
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
    const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
    if (!readWorktrees.ok) return readWorktrees;
    const worktreeState = readWorktrees.state;
    const previous = worktreeState.worktrees.find((entry) => entry.nodeId === nodeId);
    if (previous?.status === 'active') {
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
      return success('ready', {
        worktree: publicWorktree(previous),
        reused: true,
      });
    }

    const targetRelative = path.posix.join(COLLAB_ROOT, runId, 'worktrees', nodeId);
    const target = path.resolve(root, ...targetRelative.split('/'));
    if (!contained(path.resolve(root, ...COLLAB_ROOT.split('/'), runId), target)) {
      return failure('invalid_request', 'path_escape', 'node worktree path escapes its run directory');
    }
    if (existsSync(target)) {
      return failure(
        'paused',
        'orphan_worktree',
        'node worktree path exists without a matching active runtime record',
      );
    }
    const beforeStatus = await userStatusSnapshot(root);
    await ensureDir(paths.checkouts);
    const added = await gitRun(root, 'worktree', 'add', '--detach', target, baseSha);
    if (!added.ok) {
      return failure('error', 'git_worktree_add_failed', added.stderr || added.stdout);
    }
    const afterStatus = await userStatusSnapshot(root);
    if (beforeStatus !== afterStatus) {
      return failure(
        'paused',
        'user_state_changed',
        'controlRoot status changed while materializing the node worktree',
      );
    }
    const actual = await realpath(target);
    const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
    if (!contained(runBase, actual)) {
      return failure('paused', 'path_escape', 'node worktree realpath escaped its run directory');
    }
    const record = {
      runId,
      nodeId,
      path: targetRelative,
      absolutePath: actual,
      baseSha,
      branch: 'detached',
      writeScope: structuredClone(writeScope),
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    if (previous) Object.assign(previous, record);
    else worktreeState.worktrees.push(record);
    await writeJsonState(paths.worktrees, worktreeState);
    return success('ready', { worktree: publicWorktree(record), reused: false });
  };

  const createResultWorkspace = async ({ runId, nodeId } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    const root = await resolveRoot();
    const ignore = await ensureRuntimeIgnored(root);
    if (!ignore.ok) return ignore;
    const paths = runtimePaths(root, runId);
    await assertNoSymlinkComponents(root, `${COLLAB_ROOT}/${runId}`, 'collaboration runtime');
    const readWorktrees = await readRuntimeState(paths.worktrees, emptyWorktreeState(runId));
    if (!readWorktrees.ok) return readWorktrees;
    const state = readWorktrees.state;
    const previous = state.worktrees.find((entry) => entry.nodeId === nodeId);
    if (previous?.status === 'active') {
      if (previous.mode === 'result' && existsSync(path.join(root, previous.path))) {
        return success('ready', {
          workspace: publicWorktree(previous),
          reused: true,
        });
      }
      return failure('paused', 'workspace_conflict', 'node already owns an active worktree');
    }
    const targetRelative = path.posix.join(COLLAB_ROOT, runId, 'results', nodeId);
    const target = path.resolve(root, ...targetRelative.split('/'));
    if (!contained(path.resolve(root, ...COLLAB_ROOT.split('/'), runId), target)) {
      return failure('invalid_request', 'path_escape', 'result workspace escapes its run directory');
    }
    if (existsSync(target)) {
      return failure(
        'paused',
        'orphan_workspace',
        'result workspace exists without a matching active runtime record',
      );
    }
    await ensureDir(target);
    const actual = await realpath(target);
    const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
    if (!contained(runBase, actual)) {
      return failure('paused', 'path_escape', 'result workspace realpath escaped its run directory');
    }
    const record = {
      runId,
      nodeId,
      mode: 'result',
      path: targetRelative,
      absolutePath: actual,
      baseSha: null,
      branch: null,
      writeScope: [],
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    if (previous) Object.assign(previous, record);
    else state.worktrees.push(record);
    await writeJsonState(paths.worktrees, state);
    return success('ready', { workspace: publicWorktree(record), reused: false });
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
      if (
        typeof ref.object !== 'string'
        || !/^[A-Za-z0-9._/@^~-]+$/.test(ref.object)
      ) {
        return failure('invalid_request', 'invalid_request', 'git artifact object is invalid');
      }
      const gitSource = worktree.mode === 'result' ? root : worktreePath;
      const resolved = await gitRun(gitSource, 'rev-parse', '--verify', `${ref.object}^{commit}`);
      if (!resolved.ok) {
        return failure('not_found', 'artifact_not_found', 'git artifact object is not a commit');
      }
      const bytes = await gitOutput(gitSource, ref.object, filePath);
      if (!bytes) {
        return failure('not_found', 'artifact_not_found', 'git artifact path does not exist in the object');
      }
      if (bytes.length > MAX_ARTIFACT_BYTES) {
        return failure('paused', 'artifact_too_large', 'git artifact exceeds the registration size limit');
      }
      return success('read', { bytes, worktree });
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
        ...(ref.kind === 'git' ? { object: ref.object } : {}),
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
    artifactState.artifacts.push(artifact);
    await writeJsonState(paths.artifacts, artifactState);
    return success('registered', { artifact: structuredClone(artifact), replayed: false });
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
    const current = await artifactBytes({
      runId: artifact.runId,
      nodeId: artifact.nodeId,
      ref: artifact.ref,
    });
    if (!current.ok) return current;
    const actual = sha256(current.bytes);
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
    await writeJsonState(paths.worktrees, worktreeState);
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
