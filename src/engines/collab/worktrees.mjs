import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  lstat,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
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
    inputs: path.join(base, 'inputs'),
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

const gitInputBlobEntries = async (root, input) => {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      [
        '-C',
        root,
        'ls-tree',
        '-r',
        '-z',
        '--full-tree',
        input.resolvedCommit,
        '--',
        input.path,
      ],
      {
        encoding: 'buffer',
        maxBuffer: MAX_ARTIFACT_BYTES,
      },
    ));
  } catch (error) {
    return failure(
      'paused',
      'git_input_unreadable',
      `registered input tree is unreadable: ${error?.message || String(error)}`,
    );
  }
  const output = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  const entries = [];
  for (const record of output.toString('utf8').split('\0')) {
    if (!record) continue;
    const match = record.match(/^([0-7]{6}) ([a-z]+) ([0-9a-f]{40})\t(.+)$/s);
    if (!match) {
      return failure(
        'paused',
        'git_input_invalid',
        'registered input contains an unsupported Git tree entry',
      );
    }
    const [, mode, type, object, rawPath] = match;
    const entryPath = relativePath(rawPath);
    if (
      !entryPath
      || (
        entryPath !== input.path
        && !entryPath.startsWith(`${input.path}/`)
      )
    ) {
      return failure(
        'paused',
        'git_input_path_escape',
        'registered input tree escaped its declared path',
      );
    }
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
      return failure(
        'paused',
        'git_input_unsupported',
        `registered input contains unsupported Git entry mode/type: ${mode} ${type}`,
      );
    }
    entries.push({ mode, object, path: entryPath });
  }
  if (entries.length === 0) {
    return failure(
      'paused',
      'git_input_empty',
      `registered input has no regular files: ${input.path}`,
    );
  }
  return success('ready', { entries });
};

const gitBlobBytes = async (root, object) => {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', root, 'cat-file', 'blob', object],
      {
        encoding: 'buffer',
        maxBuffer: MAX_ARTIFACT_BYTES,
      },
    );
    const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    if (bytes.length > MAX_ARTIFACT_BYTES) {
      return failure(
        'paused',
        'input_too_large',
        `registered Git input exceeds the ${MAX_ARTIFACT_BYTES}-byte limit`,
      );
    }
    return success('read', { bytes });
  } catch (error) {
    return failure(
      'paused',
      'git_input_unreadable',
      `registered Git blob is unreadable: ${error?.message || String(error)}`,
    );
  }
};

const listMaterializedFiles = async (root, current = root, output = []) => {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const absolute = path.join(current, entry.name);
    const itemStat = await lstat(absolute);
    if (itemStat.isSymbolicLink()) {
      throw new Error(`materialized input contains a symbolic link: ${absolute}`);
    }
    if (itemStat.isDirectory()) {
      await listMaterializedFiles(root, absolute, output);
      continue;
    }
    if (!itemStat.isFile()) {
      throw new Error(`materialized input contains an unsupported file: ${absolute}`);
    }
    output.push(path.relative(root, absolute).split(path.sep).join('/'));
  }
  return output.sort();
};

const verifyMaterializedInputs = async ({ root, runId, nodeId, record }) => {
  const materialized = record?.materializedInputs;
  const expectedRelative = path.posix.join(
    COLLAB_ROOT,
    runId,
    'inputs',
    nodeId,
  );
  if (
    !materialized
    || materialized.version !== 1
    || materialized.path !== expectedRelative
    || typeof materialized.root !== 'string'
    || !Array.isArray(materialized.files)
    || !/^sha256:[0-9a-f]{64}$/.test(String(materialized.digest || ''))
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot metadata is incomplete or invalid',
    );
  }
  let actual;
  try {
    actual = await realpath(path.resolve(root, ...expectedRelative.split('/')));
  } catch {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot is missing',
    );
  }
  if (materialized.root !== actual) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input root no longer matches its registered path',
    );
  }
  const runBase = await realpath(path.resolve(root, ...COLLAB_ROOT.split('/'), runId));
  if (!contained(runBase, actual)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input root escapes its collaboration run',
    );
  }
  const expectedFiles = new Map();
  for (const file of materialized.files) {
    const filePath = relativePath(file?.path);
    if (
      !safeId(file?.inputRef)
      || !filePath
      || file.path !== filePath
      || file.storagePath !== path.posix.join(file.inputRef, filePath)
      || !/^[0-9a-f]{40}$/.test(String(file.gitObject || ''))
      || !/^sha256:[0-9a-f]{64}$/.test(String(file.sha256 || ''))
      || !Number.isSafeInteger(file.bytes)
      || file.bytes < 0
      || expectedFiles.has(file.storagePath)
    ) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'materialized input file metadata is invalid',
      );
    }
    const absolute = path.resolve(actual, ...file.storagePath.split('/'));
    if (!contained(actual, absolute)) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'materialized input file escapes its snapshot root',
      );
    }
    const itemStat = await lstat(absolute).catch(() => null);
    if (!itemStat?.isFile() || itemStat.isSymbolicLink() || itemStat.size !== file.bytes) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        `materialized input file is missing or changed: ${file.storagePath}`,
      );
    }
    if ((itemStat.mode & 0o222) !== 0) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        `materialized input file is writable: ${file.storagePath}`,
      );
    }
    const digest = sha256(await readFile(absolute));
    if (digest !== file.sha256) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        `materialized input file hash changed: ${file.storagePath}`,
      );
    }
    expectedFiles.set(file.storagePath, file);
  }
  const expectedDigest = `sha256:${createHash('sha256')
    .update(JSON.stringify(materialized.files))
    .digest('hex')}`;
  if (materialized.digest !== expectedDigest) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot digest changed',
    );
  }
  const registeredFiles = new Map();
  for (const input of record.gitInputs || []) {
    const entries = await gitInputBlobEntries(root, input);
    if (!entries.ok) return entries;
    for (const entry of entries.entries) {
      const storagePath = path.posix.join(input.inputRef, entry.path);
      registeredFiles.set(storagePath, {
        inputRef: input.inputRef,
        path: entry.path,
        storagePath,
        gitObject: entry.object,
        mode: entry.mode,
      });
    }
  }
  if (registeredFiles.size !== expectedFiles.size) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot does not match the registered Git inputs',
    );
  }
  for (const [storagePath, registered] of registeredFiles) {
    const stored = expectedFiles.get(storagePath);
    if (
      !stored
      || stored.inputRef !== registered.inputRef
      || stored.path !== registered.path
      || stored.gitObject !== registered.gitObject
      || stored.mode !== registered.mode
    ) {
      return failure(
        'paused',
        'runtime_state_corrupt',
        'materialized input snapshot ownership differs from its Git input',
      );
    }
  }
  let listed;
  try {
    listed = await listMaterializedFiles(actual);
  } catch (error) {
    return failure('paused', 'runtime_state_corrupt', error?.message || String(error));
  }
  const expectedPaths = [...expectedFiles.keys()].sort();
  if (
    listed.length !== expectedPaths.length
    || listed.some((item, index) => item !== expectedPaths[index])
  ) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'materialized input snapshot contains unregistered files',
    );
  }
  return success('ready', { root: actual });
};

const materializeGitInputs = async ({ root, runId, nodeId, gitInputs }) => {
  const relativeRoot = path.posix.join(COLLAB_ROOT, runId, 'inputs', nodeId);
  const inputRoot = path.resolve(root, ...relativeRoot.split('/'));
  const runBase = path.resolve(root, ...COLLAB_ROOT.split('/'), runId);
  if (!contained(runBase, inputRoot)) {
    return failure(
      'invalid_request',
      'path_escape',
      'materialized input path escapes its collaboration run',
    );
  }
  try {
    await assertNoSymlinkComponents(root, relativeRoot, 'materialized collaboration input');
  } catch (error) {
    return failure('paused', 'symlink_escape', error?.message || String(error));
  }
  if (existsSync(inputRoot)) {
    return failure(
      'paused',
      'runtime_state_corrupt',
      'an unregistered materialized input snapshot already exists',
    );
  }
  const files = [];
  const storagePaths = new Set();
  try {
    await ensureDir(inputRoot);
    const actualRoot = await realpath(inputRoot);
    const actualRunBase = await realpath(runBase);
    if (!contained(actualRunBase, actualRoot)) {
      throw new Error('materialized input realpath escaped its collaboration run');
    }
    for (const input of gitInputs) {
      const entries = await gitInputBlobEntries(root, input);
      if (!entries.ok) throw new Error(entries.message);
      for (const entry of entries.entries) {
        const storagePath = path.posix.join(input.inputRef, entry.path);
        if (storagePaths.has(storagePath)) {
          throw new Error(`duplicate materialized input path: ${storagePath}`);
        }
        const blob = await gitBlobBytes(root, entry.object);
        if (!blob.ok) throw new Error(blob.message);
        const target = path.resolve(actualRoot, ...storagePath.split('/'));
        if (!contained(actualRoot, target)) {
          throw new Error(`materialized input path escaped its snapshot: ${storagePath}`);
        }
        await ensureDir(path.dirname(target));
        await writeFileAtomic(target, blob.bytes, {
          label: 'materialized collaboration input',
          mode: 0o400,
        });
        storagePaths.add(storagePath);
        files.push({
          inputRef: input.inputRef,
          path: entry.path,
          storagePath,
          gitObject: entry.object,
          mode: entry.mode,
          bytes: blob.bytes.length,
          sha256: sha256(blob.bytes),
        });
      }
    }
    files.sort((left, right) => left.storagePath.localeCompare(right.storagePath));
    const materializedInputs = {
      version: 1,
      path: relativeRoot,
      root: actualRoot,
      digest: `sha256:${createHash('sha256')
        .update(JSON.stringify(files))
        .digest('hex')}`,
      files,
    };
    const verified = await verifyMaterializedInputs({
      root,
      runId,
      nodeId,
      record: {
        gitInputs,
        materializedInputs,
      },
    });
    if (!verified.ok) throw new Error(verified.message);
    return success('ready', {
      materializedInputs,
      created: true,
    });
  } catch (error) {
    await rm(inputRoot, { recursive: true, force: true }).catch(() => {});
    return failure(
      'paused',
      'input_materialization_failed',
      error?.message || String(error),
    );
  }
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
    || !record.executionFence
    || record.executionFence.verified !== true
    || record.executionFence.backend !== 'sandbox-exec'
    || record.executionFence.network !== false
    || record.executionFence.networkPolicy !== 'denied'
    || Object.hasOwn(record.executionFence, 'stateRoot')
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
    userId = null,
    grantVersion = 1,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    if (adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex official-provider execution requires a sandbox-external credential and destination broker',
      );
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
    if (preflightRecord?.adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex official-provider execution requires a sandbox-external credential and destination broker',
      );
    }
    if (
      preflightRecord?.status === 'active'
      && preflightRecord.adapterId
      && adapterId
      && preflightRecord.adapterId !== adapterId
    ) {
      return failure('paused', 'adapter_changed', 'active node worktree belongs to another adapter');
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
        if (previous.adapterId === 'codex') {
          return failure(
            'capability_unavailable',
            'capability_unavailable',
            'unsafe Codex official-provider workspaces cannot be reused',
          );
        }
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
        const fenced = await createCollabExecutionFence({
          workspaceRoot: actual,
          writeScope,
          tempRoot,
          userId,
          grantVersion,
          denyReadRoots: [root],
        });
        if (!fenced.ok) {
          const rollback = await rollbackCreatedWorktree(root, target);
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
    userId = null,
    grantVersion = 1,
  } = {}) => {
    if (!safeId(runId) || !safeId(nodeId)) {
      return failure('invalid_request', 'invalid_request', 'runId and nodeId must be safe ids');
    }
    if (adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'Codex official-provider result execution requires a sandbox-external credential and destination broker',
      );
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
      readPaths: [],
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
    if (preflightRecord?.adapterId === 'codex') {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'unsafe Codex official-provider result workspaces cannot be reused',
      );
    }
    if (
      preflightRecord?.status === 'active'
      && preflightRecord.adapterId
      && adapterId
      && preflightRecord.adapterId !== adapterId
    ) {
      return failure('paused', 'adapter_changed', 'active result workspace belongs to another adapter');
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
        if (previous.adapterId === 'codex') {
          return failure(
            'capability_unavailable',
            'capability_unavailable',
            'unsafe Codex official-provider result workspaces cannot be reused',
          );
        }
        if (previous.adapterId && adapterId && previous.adapterId !== adapterId) {
          return failure('paused', 'adapter_changed', 'active result workspace belongs to another adapter');
        }
        if (previous.mode !== 'result') {
          return failure('paused', 'workspace_conflict', 'node already owns an active worktree');
        }
        if (
          JSON.stringify(previous.inputRefs || []) !== JSON.stringify(inputRefsRead.value)
          || JSON.stringify(previous.gitInputs || []) !== JSON.stringify(gitInputsRead.value)
          || JSON.stringify(previous.dependencies || []) !== JSON.stringify(dependenciesRead.value)
          || JSON.stringify(previous.environment || {}) !== JSON.stringify(environmentRead.value)
        ) {
          return failure(
            'paused',
            'inputs_changed',
            'active result workspace was created with another registered input set',
          );
        }
        const valid = await validateWorkspaceRecord({
          root,
          runId,
          nodeId,
          record: previous,
          requireBaseHead: false,
        });
        if (!valid.ok) return valid;
        const gitInputsValid = await validateRegisteredGitInputs(root, previous);
        if (!gitInputsValid.ok) return gitInputsValid;
        const materialized = await verifyMaterializedInputs({
          root,
          runId,
          nodeId,
          record: previous,
        });
        if (!materialized.ok) return materialized;
        const restored = await createCollabExecutionFence({
          workspaceRoot: valid.absolute,
          writeScope: previous.writeScope,
          tempRoot: previous.executionFence?.tempRoot,
          userId: previous.executionFence?.userId || null,
          grantVersion: previous.executionFence?.grantVersion || null,
          denyReadRoots: [root],
          readPaths: [materialized.root],
          readMode: 'approved-inputs',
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
      const materialized = await materializeGitInputs({
        root,
        runId,
        nodeId,
        gitInputs: gitInputsRead.value,
      });
      if (!materialized.ok) return materialized;
      const materializedInputs = materialized.materializedInputs;
      let tempRoot = null;
      try {
        await ensureDir(target);
        tempRoot = path.join(target, '.tmp');
        await ensureDir(tempRoot);
        const actual = await realpath(target);
        const runBase = await realpath(path.join(root, ...COLLAB_ROOT.split('/'), runId));
        if (!contained(runBase, actual)) throw new Error('result workspace realpath escaped its run directory');
        const fenced = await createCollabExecutionFence({
          workspaceRoot: actual,
          writeScope: ['**'],
          denyReadRoots: [root],
          readPaths: [materializedInputs.root],
          readMode: 'approved-inputs',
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
          materializedInputs,
          adapterId: adapterId || previous?.adapterId || null,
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
        if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
        await rm(target, { recursive: true, force: true }).catch(() => {});
        await rm(materializedInputs.root, { recursive: true, force: true }).catch(() => {});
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
