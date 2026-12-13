import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  truncate,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_LEGACY_WRITER_GUARD_VERSION, readManifestConfig } from '../../config.mjs';
import {
  REPO_LOCK_REL,
  acquireRepoLock,
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  gitRun,
  nowIso,
} from '../../util.mjs';
import { createCollabTurnCaptureAuthority } from './worktrees.mjs';
import {
  PROCESS_START_TOKEN_VERSION,
  compareProcessStartToken,
  processStartTokenFor,
  readProcessStartToken,
} from './platform.mjs';

export const COLLAB_REL = '.relay/collab';
export const COLLAB_BINDING_REL = path.join(COLLAB_REL, 'bindings.json');
export const COLLAB_WRITERS_REL = path.join(COLLAB_REL, 'writers.json');
export const COLLAB_BINDING_VERSION = 1;
export const LEGACY_WRITER_GUARD_VERSION = DEFAULT_LEGACY_WRITER_GUARD_VERSION;
export const COLLAB_WRITER_REGISTRY_VERSION = 1;

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const BOUNDARY_VERSION = 1;
const RECORD_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_REPLAY_BYTES = 64 * 1024 * 1024;
const MAX_REPLAY_RECORDS = 100_000;
const MAX_BOUNDARY_BYTES = 1024 * 1024;
const COORDINATOR_CONTROL_RUN_ID = 'coordinator-control';
const RUN_LOCK_STALE_MS = 120_000;
const RUN_RECLAIMER_VERSION = 2;
const RUN_LOCK_VERSION = 2;
const HARD_LINK_CAPABILITY_ERROR_CODES = new Set([
  'EACCES',
  'EMLINK',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EPERM',
  'EXDEV',
]);
const SAFE_OPEN_FLAGS = process.platform === 'win32'
  ? 0
  : (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
const RUN_LOCK_READ_FLAGS = fsConstants.O_RDONLY | SAFE_OPEN_FLAGS;

const clone = (value) => structuredClone(value);

let collabSessionBridge = null;

export const registerCollabSessionBridge = (handlers) => {
  if (collabSessionBridge) return;
  collabSessionBridge = Object.freeze({
    claim: handlers.claim,
    sessionEnd: handlers.sessionEnd,
  });
};

const requireCollabSessionBridge = () => {
  if (!collabSessionBridge) {
    fail('collab_session_bridge_unavailable', 'trusted session bridge is not initialized');
  }
  return collabSessionBridge;
};

export const collabSessionClaim = (args, internal) =>
  requireCollabSessionBridge().claim(args, internal);

export const collabSessionEnd = (args, internal) =>
  requireCollabSessionBridge().sessionEnd(args, internal);

const canonicalValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalValue(value[key])]),
  );
};

const canonicalJson = (value) => JSON.stringify(canonicalValue(value));
const digestOf = (value) => `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;

export const collabApprovedScopeDigest = (run) => digestOf({
  version: 1,
  mode: run.mode,
  task: run.task || null,
  planRevision: run.planRevision ?? null,
  constraintsDigest: digestOf(run.constraints || null),
  participants: (run.participants || [])
    .map((participant) => ({
      participantId: participant.participantId,
      adapterId: participant.adapterId || null,
      role: participant.role || null,
      model: participant.model || null,
      effort: participant.effort || null,
      writeScope: [...new Set(participant.writeScope || [])].sort(),
    }))
    .sort((left, right) => left.participantId.localeCompare(right.participantId)),
  nodes: (run.nodes || [])
    .map((node) => ({
      nodeId: node.nodeId,
      participantId: node.participantId,
      nodeRevision: node.nodeRevision,
      grantVersion: node.grantVersion || 1,
      role: node.role || null,
      model: node.model || null,
      effort: node.effort || null,
      dependsOn: [...new Set(node.dependsOn || [])].sort(),
      inputRefs: [...new Set(node.inputRefs || [])].sort(),
      writeScope: [...new Set(node.writeScope || [])].sort(),
    }))
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
});

export const collabCandidateApprovalDigest = (runId, candidate) => digestOf({
  version: 1,
  runId,
  candidateId: candidate.candidateId,
  planRevision: candidate.planRevision ?? null,
  evidenceDigest: candidate.evidenceDigest,
  artifactDigests: [...(candidate.artifactDigests || [])]
    .map((item) => ({
      artifactId: item.artifactId,
      digest: item.digest,
      ...(item.nodeId ? { nodeId: item.nodeId } : {}),
      ...(item.turnId ? { turnId: item.turnId } : {}),
    }))
    .sort((left, right) => left.artifactId.localeCompare(right.artifactId)),
  acceptanceDigest: candidate.acceptanceDigest,
  resultRefs: [...(candidate.resultRefs || [])]
    .map((item) => item.digest || item.ref)
    .sort(),
  treeSha: candidate.treeSha || null,
  expectedHead: candidate.expectedHead || null,
  codeBranch: candidate.codeBranch || null,
  task: candidate.task || null,
  scopeDigest: candidate.scopeDigest,
});

export class CollabStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CollabStoreError';
    this.code = code;
    Object.assign(this, details);
  }
}

const fail = (code, message, details = {}) => {
  throw new CollabStoreError(code, message, details);
};

const ensureRunId = (runId) => {
  if (!RUN_ID_RE.test(String(runId || ''))) {
    fail('invalid_run_id', `invalid collaboration run id: ${JSON.stringify(runId)}`);
  }
  return String(runId);
};

const canonicalRoot = async (controlRoot) => {
  const resolved = path.resolve(String(controlRoot || ''));
  try {
    const real = await realpath(resolved);
    const info = await lstat(real);
    if (!info.isDirectory()) fail('invalid_control_root', 'controlRoot must be a directory');
    return real;
  } catch (error) {
    if (error instanceof CollabStoreError) throw error;
    fail('invalid_control_root', `cannot resolve controlRoot: ${error?.message || String(error)}`);
  }
};

const collabAdmissionContext = new AsyncLocalStorage();

const isSessionEndAdmissionHolder = (holder) => (
  typeof holder === 'string'
  && holder.startsWith('session-end:')
  && holder.length > 'session-end:'.length
);

const verifySessionEndAdmission = async (root, lock) => {
  const expectedFile = path.join(root, REPO_LOCK_REL);
  if (
    !lock
    || lock.ok !== true
    || typeof lock.check !== 'function'
    || typeof lock.token !== 'string'
    || lock.token === ''
    || lock.relPath !== REPO_LOCK_REL
    || path.resolve(String(lock.file || '')) !== expectedFile
    || !isSessionEndAdmissionHolder(lock.holder)
  ) {
    fail(
      'collab_admission_busy',
      'session-end reentrant admission requires the exact held repository lock handle',
      { retryable: true },
    );
  }
  let current;
  try {
    current = await lock.check();
  } catch (error) {
    fail(
      'collab_admission_busy',
      `session-end admission cannot be verified: ${error?.message || String(error)}`,
      { retryable: true, cause: error },
    );
  }
  if (
    !current?.ok
    || !current?.held
    || current.holder !== lock.holder
    || !isSessionEndAdmissionHolder(current.holder)
  ) {
    fail(
      'collab_admission_busy',
      `session-end admission was lost before the store write: ${
        current?.warning || 'lock ownership is unavailable'
      }`,
      { retryable: true, holder: current?.holder || null },
    );
  }
  return current;
};

const acquireCollabWriteAdmission = async (root, holder) => {
  const inherited = collabAdmissionContext.getStore();
  if (inherited?.root === root && inherited.lock) {
    let current;
    try {
      current = await (
        typeof inherited.verify === 'function'
          ? inherited.verify()
          : inherited.lock.check()
      );
    } catch (error) {
      fail(
        'collab_admission_busy',
        `coordinator write admission cannot be verified: ${error?.message || String(error)}`,
        { retryable: true, cause: error },
      );
    }
    if (!current?.ok || !current?.held) {
      fail(
        'collab_admission_busy',
        `coordinator write admission was lost before the store write: ${
          current?.warning || 'lock ownership is unavailable'
        }`,
        { retryable: true, holder: current?.holder || null },
      );
    }
    return {
      root,
      holder: inherited.lock.holder,
      reentrant: true,
      check: () => inherited.lock.check(),
      verify: inherited.verify,
      release: async () => {},
    };
  }
  let lock;
  try {
    lock = await acquireRepoLock(root, holder, { waitMs: 0 });
  } catch (error) {
    fail(
      'collab_admission_busy',
      `collaboration write admission is unavailable: ${error?.message || String(error)}`,
      { retryable: true, cause: error },
    );
  }
  if (!lock.ok) {
    if (!String(lock.holder || '').startsWith('collab-coordinator-admission:')) {
      lock = await acquireRepoLock(root, holder, { waitMs: 5_000 });
    }
  }
  if (!lock.ok) {
    fail(
      'collab_admission_busy',
      `collaboration write admission is held by ${lock.holder || 'another writer'}`,
      { retryable: true, holder: lock.holder || null },
    );
  }
  let released = false;
  return {
    root,
    holder: lock.holder,
    reentrant: false,
    check: () => {
      if (released) {
        return Promise.resolve({
          ok: false,
          held: false,
          warning: 'collaboration write admission has already been released',
        });
      }
      return lock.check();
    },
    verify: () => lock.check(),
    release: async () => {
      if (released) return;
      released = true;
      let release;
      try {
        release = await lock.release();
      } catch (error) {
        fail(
          'collab_admission_busy',
          `collaboration write admission could not be released: ${error?.message || String(error)}`,
          { retryable: true, cause: error },
        );
      }
      if (release?.ok) return;
      fail(
        'collab_admission_busy',
        `collaboration write admission could not be released safely: ${
          release?.warning || 'lock ownership changed during release'
        }`,
        { retryable: true, holder: release?.holder || null },
      );
    },
  };
};

const withCollabWriteAdmission = async (root, holder, callback) => {
  const admission = await acquireCollabWriteAdmission(root, holder);
  let callbackFailure = null;
  try {
    return await collabAdmissionContext.run({
      root,
      lock: admission,
      verify: admission.verify || (() => admission.check()),
    }, () => callback(admission));
  } catch (error) {
    callbackFailure = error;
    throw error;
  } finally {
    try {
      await admission.release();
    } catch (releaseError) {
      if (!callbackFailure) throw releaseError;
      if (callbackFailure && typeof callbackFailure === 'object') {
        callbackFailure.admissionReleaseError = releaseError;
      }
    }
  }
};

const assertPrivateDirectory = async (dir, label) => {
  const info = await lstat(dir).catch((error) => {
    fail('private_directory_unavailable', `${label} is unavailable: ${error?.message || String(error)}`);
  });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail('private_directory_unsafe', `${label} must be a real directory`);
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    fail('private_directory_unsafe', `${label} is owned by another uid`);
  }
  if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
    fail('private_directory_unsafe', `${label} must have mode 0700`);
  }
  return info;
};

const ensurePrivateDirectory = async (dir, label) => {
  const existing = await lstat(dir).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) {
    await mkdir(dir, { mode: PRIVATE_DIR_MODE });
    await chmod(dir, PRIVATE_DIR_MODE);
    await syncDirectory(path.dirname(dir));
    await syncDirectory(dir);
  }
  return assertPrivateDirectory(dir, label);
};

const syncDirectory = async (dir) => {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const writePrivateFileAtomic = async (target, content, label) => {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let handle = null;
  try {
    handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, target);
    await chmod(target, PRIVATE_FILE_MODE);
    await syncDirectory(dir);
  } catch (error) {
    throw fail(
      'filesystem_sync_failed',
      `${label} publication failed: ${error?.message || String(error)}`,
    );
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
};

const writeBoundary = async (target, boundary) => {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
  try {
    await handle.writeFile(`${JSON.stringify(boundary, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, target);
    await chmod(target, PRIVATE_FILE_MODE);
    await syncDirectory(dir);
  } finally {
    await unlink(temp).catch(() => {});
  }
};

const recordDigest = (record) => digestOf({
  version: record.version,
  runId: record.runId,
  seq: record.seq,
  at: record.at,
  kind: record.kind,
  data: record.data,
  prevDigest: record.prevDigest,
});

const makeBoundary = ({ runId, seq, offset, headDigest }) => ({
  version: BOUNDARY_VERSION,
  runId,
  seq,
  offset,
  headDigest,
  committedAt: nowIso(),
});

const parseBoundaryRecord = (raw, runId) => {
  let boundary;
  try {
    boundary = JSON.parse(raw);
  } catch (error) {
    fail('committed_history_corrupt', `committed boundary is not valid JSON: ${error?.message || String(error)}`);
  }
  if (
    !boundary
    || boundary.version !== BOUNDARY_VERSION
    || boundary.runId !== runId
    || !Number.isSafeInteger(boundary.seq)
    || boundary.seq < 1
    || !Number.isSafeInteger(boundary.offset)
    || boundary.offset < 1
    || !SHA256_RE.test(String(boundary.headDigest || ''))
  ) {
    fail('committed_history_corrupt', 'committed boundary has an invalid shape');
  }
  return boundary;
};

const parseBoundary = async (target, runId) => {
  const raw = await readFile(target, 'utf8').catch((error) => {
    fail('committed_history_corrupt', `committed boundary is unreadable: ${error?.message || String(error)}`);
  });
  return parseBoundaryRecord(raw, runId);
};

const committedStateAuthority = (state) => {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const hasRun = Object.prototype.hasOwnProperty.call(state, 'run');
  const hasStartIntents = Object.prototype.hasOwnProperty.call(state, 'startIntents');
  if (hasRun && !hasStartIntents && state.run && typeof state.run === 'object' && !Array.isArray(state.run)) {
    return {
      kind: 'run',
      runId: state.run.runId,
      controlRoot: state.run.controlRoot,
      mode: state.run.mode,
    };
  }
  if (!hasRun && hasStartIntents) {
    return { kind: 'control' };
  }
  if (hasRun && hasStartIntents) {
    return { kind: 'ambiguous' };
  }
  return null;
};

const reduceRecords = (records) => {
  let state = null;
  let authority = null;
  const events = [];
  const receipts = new Map();
  const observeStateAuthority = (nextState) => {
    const next = committedStateAuthority(nextState);
    if (!next) return;
    if (authority == null) {
      authority = next;
      return;
    }
    if (canonicalJson(authority) !== canonicalJson(next)) {
      fail(
        'committed_history_corrupt',
        'committed ledger changed collaboration run authority',
      );
    }
  };
  for (const record of records) {
    if (record.kind === 'run_initialized') {
      state = clone(record.data.state);
      observeStateAuthority(state);
      events.push({ seq: record.seq, at: record.at, ...record.data.event });
    } else if (record.kind === 'event') {
      events.push({ seq: record.seq, at: record.at, ...record.data });
    } else if (record.kind === 'state_snapshot') {
      state = clone(record.data.state);
      observeStateAuthority(state);
    } else if (record.kind === 'receipt') {
      receipts.set(record.data.idempotencyKey, {
        requestDigest: record.data.requestDigest,
        receipt: clone(record.data.receipt),
        seq: record.seq,
      });
    } else {
      fail('committed_history_corrupt', `unknown committed ledger record kind: ${record.kind}`);
    }
  }
  if (state == null) fail('committed_history_corrupt', 'committed ledger has no run state');
  return { state, events, receipts };
};

const readRunLockIdentity = async (lockPath) => {
  let pathInfo;
  try {
    pathInfo = await lstat(lockPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('run_lock_unreadable', `cannot inspect run-lock state ${lockPath}: ${error?.message || String(error)}`);
  }
  if (!pathInfo.isFile()) {
    fail('run_lock_unsafe', `run-lock state ${lockPath} must be a regular file`);
  }

  let handle;
  try {
    handle = await open(lockPath, RUN_LOCK_READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ELOOP') {
      fail('run_lock_unsafe', `run-lock state ${lockPath} must not be a symbolic link`);
    }
    fail('run_lock_unreadable', `cannot inspect run-lock state ${lockPath}: ${error?.message || String(error)}`);
  }
  try {
    const [content, stats] = await Promise.all([
      handle.readFile({ encoding: 'utf8' }),
      handle.stat(),
    ]);
    if (!stats.isFile()) {
      fail('run_lock_unsafe', `run-lock state ${lockPath} must be a regular file`);
    }
    return {
      content,
      dev: stats.dev,
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
    };
  } catch (error) {
    if (error instanceof CollabStoreError) throw error;
    fail('run_lock_unreadable', `cannot read run-lock state ${lockPath}: ${error?.message || String(error)}`);
  } finally {
    await handle.close().catch(() => {});
  }
};

// Same-directory hard-link CAS makes the canonical name appear only after the
// complete owner record has been written and synced in a private temp file.
const publishPrivateExclusiveRecord = async ({
  directory,
  target,
  content,
  failureCode,
  label,
}) => {
  const temp = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle = null;
  try {
    handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    let linkFailure = null;
    try {
      await link(temp, target);
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      linkFailure = error;
    }
    if (HARD_LINK_CAPABILITY_ERROR_CODES.has(linkFailure?.code)) {
      fail(
        'run_lock_publish_capability_unavailable',
        `${label} cannot use atomic hard-link publication: ${linkFailure.code}; collaboration locking is blocked`,
        {
          capability: 'same_directory_hard_link',
          requirement: 'atomicFilesystemPublication',
          operation: failureCode,
          syscall: linkFailure.syscall || 'link',
          errorCode: linkFailure.code,
          atomic: true,
          blocked: true,
        },
      );
    }
    throw linkFailure;
  } catch (error) {
    if (error instanceof CollabStoreError) throw error;
    fail(failureCode, `${label} publication failed: ${error?.message || String(error)}`);
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
};

const sameRunLockIdentity = (left, right) => Boolean(left && right)
  && left.dev === right.dev
  && left.ino === right.ino
  && left.content === right.content;

const parseRunLockRecord = (identity) => {
  try {
    const parsed = JSON.parse(identity?.content || '');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const runLockOwnerState = async (record) => {
  const pid = record?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'invalid';
  const startToken = typeof record?.startToken === 'string' && record.startToken.trim()
    ? record.startToken
    : null;
  if (!startToken) return 'unverifiable';
  let signalState = 'unknown';
  try {
    process.kill(pid, 0);
    signalState = 'alive';
  } catch (error) {
    if (error?.code === 'ESRCH') signalState = 'dead';
    else if (error?.code === 'EPERM') signalState = 'alive';
    else return 'unknown';
  }
  const currentStartToken = await processStartTokenFor(pid);
  if (currentStartToken === undefined) return 'unknown';
  if (currentStartToken === null) return signalState === 'dead' ? 'dead' : 'unknown';
  const comparison = compareProcessStartToken({
    recordedToken: startToken,
    currentToken: currentStartToken,
    recordedVersion: record.startTokenVersion,
    createdAt: record.acquiredAt,
    platform: process.platform,
  });
  if (comparison.strength !== 'strong') return 'unverifiable';
  return comparison.compatible ? 'alive' : 'reused';
};

const isAgedUnverifiableLock = (identity, ownerState) => (
  ownerState === 'invalid' && Date.now() - identity.mtimeMs >= RUN_LOCK_STALE_MS
);

const assertReclaimerProgress = async (identity, runId, reclaimPath) => {
  const record = parseRunLockRecord(identity);
  const ownerState = await runLockOwnerState(record);
  if (
    ownerState === 'unverifiable'
    || ownerState === 'unknown'
    || isAgedUnverifiableLock(identity, ownerState)
  ) {
    fail(
      'run_recovery_incomplete',
      `collaboration run ${runId} has an interrupted stale-lock recovery; verify the run before removing ${reclaimPath}`,
      {
        ownerPid: ownerState === 'invalid' ? null : record.pid,
        acquiredAt: typeof record?.acquiredAt === 'string' ? record.acquiredAt : null,
      },
    );
  }
  return ownerState;
};

const acquireStaleReclaimer = async (reclaimPath, runId, startToken) => {
  const generation = randomUUID();
  const published = await publishPrivateExclusiveRecord({
    directory: path.dirname(reclaimPath),
    target: reclaimPath,
    content: `${JSON.stringify({
      version: RUN_RECLAIMER_VERSION,
      pid: process.pid,
      startToken,
      startTokenVersion: PROCESS_START_TOKEN_VERSION,
      acquiredAt: nowIso(),
      runId,
      token: generation,
      generation,
    })}\n`,
    failureCode: 'run_recovery_incomplete',
    label: `stale-lock reclaimer for ${runId}`,
  });
  return published ? generation : null;
};

const releaseStaleReclaimer = async (reclaimPath, token) => {
  const current = await readRunLockIdentity(reclaimPath);
  if (parseRunLockRecord(current)?.token !== token) return;
  await unlink(reclaimPath).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
};

const recoverInterruptedReclaimer = async ({
  reclaimPath,
  identity,
  runId,
  startToken,
}) => {
  const record = parseRunLockRecord(identity);
  const markerIdentity = createHash('sha256')
    .update(`${identity.dev}\0${identity.ino}\0${canonicalJson(record)}`)
    .digest('hex')
    .slice(0, 24);
  const cleanupPath = `${reclaimPath}.cleanup-${markerIdentity}`;
  const generation = randomUUID();
  const published = await publishPrivateExclusiveRecord({
    directory: path.dirname(cleanupPath),
    target: cleanupPath,
    content: `${JSON.stringify({
      version: RUN_RECLAIMER_VERSION,
      pid: process.pid,
      startToken,
      startTokenVersion: PROCESS_START_TOKEN_VERSION,
      acquiredAt: nowIso(),
      runId,
      token: generation,
      generation,
    })}\n`,
    failureCode: 'run_recovery_incomplete',
    label: `interrupted stale-lock reclaimer cleanup for ${runId}`,
  });
  if (!published) return false;
  try {
    const current = await readRunLockIdentity(reclaimPath);
    if (!sameRunLockIdentity(identity, current)) return false;
    await unlink(reclaimPath).catch((error) => {
      if (error?.code !== 'ENOENT') {
        fail(
          'run_recovery_incomplete',
          `cannot clear the interrupted stale-lock reclaimer for ${runId}: ${error?.message || String(error)}`,
        );
      }
    });
    return true;
  } finally {
    await releaseStaleReclaimer(cleanupPath, generation);
  }
};

const withRunLock = async (root, runId, callback, lifecycle = null) => {
  const collabDir = path.join(root, COLLAB_REL);
  const lockDir = path.join(collabDir, '.locks');
  const lockPath = path.join(lockDir, `${runId}.lock`);
  const reclaimPath = path.join(lockDir, `${runId}.reclaim`);
  const runLockLifecycle = lifecycle || {
    admission: null,
    acquireAdmission: () => acquireCollabWriteAdmission(
      root,
      `collab-store-run-lock:${runId}:${process.pid}`,
    ),
  };
  const withMutationAdmission = async (label, operation) => {
    const admission = await acquireCollabWriteAdmission(
      root,
      `collab-store-${label}:${runId}:${process.pid}`,
    );
    try {
      return await operation();
    } finally {
      await admission.release();
    }
  };
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作记录目录');
  const inspectDirectory = async (dir, label) => {
    const info = await lstat(dir).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return false;
    await assertPrivateDirectory(dir, label);
    return true;
  };
  const [collabDirExists, lockDirExists] = await Promise.all([
    inspectDirectory(collabDir, 'collaboration record directory'),
    inspectDirectory(lockDir, 'collaboration lock directory'),
  ]);
  if (!collabDirExists || !lockDirExists) {
    await withMutationAdmission('run-lock-directory', async () => {
      await assertNoSymlinkComponents(root, COLLAB_REL, '协作记录目录');
      await ensurePrivateDirectory(collabDir, 'collaboration record directory');
      await ensurePrivateDirectory(lockDir, 'collaboration lock directory');
    });
  }
  const processStartToken = await processStartTokenFor(process.pid);
  if (!processStartToken) {
    fail(
      'run_lock_identity_unavailable',
      `cannot establish the process start identity required to lock collaboration run ${runId}`,
    );
  }

  let acquired = false;
  let ownedIdentity = null;
  let reclaimPending = false;
  for (let attempt = 0; attempt < 100 && !acquired; attempt += 1) {
    // The exclusive reclaimer serializes the dead-owner recheck and unlink.
    // Preserve interrupted handoffs because renaming a marker by path cannot
    // ensure the checked marker is still current.
    const observedReclaim = await readRunLockIdentity(reclaimPath);
    if (observedReclaim) {
      const reclaimerState = await assertReclaimerProgress(observedReclaim, runId, reclaimPath);
      if (reclaimerState === 'dead' || reclaimerState === 'reused') {
        const recovered = await withMutationAdmission('run-reclaimer-recovery', async () => {
          const current = await readRunLockIdentity(reclaimPath);
          if (!sameRunLockIdentity(observedReclaim, current)) return false;
          const currentState = await assertReclaimerProgress(current, runId, reclaimPath);
          if (currentState !== 'dead' && currentState !== 'reused') return false;
          return recoverInterruptedReclaimer({
            reclaimPath,
            identity: current,
            runId,
            startToken: processStartToken,
          });
        });
        if (recovered) {
          reclaimPending = false;
          continue;
        }
      }
      reclaimPending = true;
      await new Promise((resolve) => setTimeout(resolve, 10 + attempt));
      continue;
    }
    reclaimPending = false;

    const observed = await readRunLockIdentity(lockPath);
    if (!observed) {
      if (!runLockLifecycle.admission) {
        runLockLifecycle.admission = await runLockLifecycle.acquireAdmission();
      }
      const generation = randomUUID();
      const published = await publishPrivateExclusiveRecord({
        directory: lockDir,
        target: lockPath,
        content: `${JSON.stringify({
          version: RUN_LOCK_VERSION,
          pid: process.pid,
          startToken: processStartToken,
          startTokenVersion: PROCESS_START_TOKEN_VERSION,
          acquiredAt: nowIso(),
          runId,
          token: generation,
          generation,
        })}\n`,
        failureCode: 'run_lock_publish_failed',
        label: `run lock for ${runId}`,
      });
      if (published) {
        const publishedIdentity = await readRunLockIdentity(lockPath);
        if (parseRunLockRecord(publishedIdentity)?.token !== generation) {
          fail('run_lock_publish_failed', `run lock for ${runId} changed during publication`);
        }
        ownedIdentity = publishedIdentity;
        acquired = true;
      } else if (runLockLifecycle.admission) {
        const admission = runLockLifecycle.admission;
        runLockLifecycle.admission = null;
        await admission.release();
      }
      continue;
    }

    const ownerState = await runLockOwnerState(parseRunLockRecord(observed));
    if (
      ownerState === 'unverifiable'
      || ownerState === 'unknown'
      || isAgedUnverifiableLock(observed, ownerState)
    ) {
      fail(
        'run_recovery_incomplete',
        `collaboration run ${runId} has an owner whose process identity cannot be verified; verify the run before removing ${lockPath}`,
      );
    }
    if (ownerState === 'dead' || ownerState === 'reused') {
      const reclaimed = await withMutationAdmission('run-lock-reclaim', async () => {
        const current = await readRunLockIdentity(lockPath);
        if (!sameRunLockIdentity(observed, current)) return null;
        const currentOwnerState = await runLockOwnerState(parseRunLockRecord(current));
        if (currentOwnerState !== 'dead' && currentOwnerState !== 'reused') return null;
        const reclaimToken = await acquireStaleReclaimer(reclaimPath, runId, processStartToken);
        if (!reclaimToken) return false;
        try {
          const final = await readRunLockIdentity(lockPath);
          if (!sameRunLockIdentity(current, final)) return false;
          await unlink(lockPath).catch((error) => {
            if (error?.code !== 'ENOENT') {
              fail(
                'run_lock_reclaim_failed',
                `cannot reclaim the stale lock for ${runId}: ${error?.message || String(error)}`,
              );
            }
          });
          return true;
        } finally {
          await releaseStaleReclaimer(reclaimPath, reclaimToken);
        }
      });
      if (reclaimed === false) {
        reclaimPending = true;
      }
      if (reclaimed) continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 10 + attempt));
  }
  if (!acquired) {
    if (reclaimPending) {
      fail(
        'run_recovery_incomplete',
        `collaboration run ${runId} still has an unfinished stale-lock recovery at ${reclaimPath}`,
      );
    }
    fail('run_busy', `collaboration run ${runId} is busy`);
  }
  let callbackFailure = null;
  try {
    if (!runLockLifecycle.skipRelease && !runLockLifecycle.admission) {
      runLockLifecycle.admission = await runLockLifecycle.acquireAdmission();
    }
    const assertOwned = async () => {
      const current = await readRunLockIdentity(lockPath);
      if (!sameRunLockIdentity(ownedIdentity, current)) {
        fail(
          'run_lock_lost',
          `collaboration run ${runId} lock generation changed before the write`,
        );
      }
    };
    return await callback({ assertOwned });
  } catch (error) {
    callbackFailure = error;
    throw error;
  } finally {
    let cleanupAdmissionFailure = null;
    // Release only the owner record managed by this callback.
    try {
      if (!runLockLifecycle.skipRelease && !runLockLifecycle.admission) {
        try {
          runLockLifecycle.admission = await runLockLifecycle.acquireAdmission();
        } catch (error) {
          cleanupAdmissionFailure = error;
        }
      }
      if (!runLockLifecycle.skipRelease && !cleanupAdmissionFailure) {
        const current = await readRunLockIdentity(lockPath);
        if (sameRunLockIdentity(ownedIdentity, current)) {
          await unlink(lockPath).catch(() => {});
        }
      }
    } catch {
      // A later lock scan can recover an unreadable release without replacing
      // the callback's already committed result.
    } finally {
      if (runLockLifecycle.admission) {
        const admission = runLockLifecycle.admission;
        runLockLifecycle.admission = null;
        await admission.release();
      }
    }
    if (cleanupAdmissionFailure) {
      if (
        callbackFailure
        && typeof callbackFailure === 'object'
        && cleanupAdmissionFailure
        && typeof cleanupAdmissionFailure === 'object'
        && cleanupAdmissionFailure.cause == null
      ) {
        cleanupAdmissionFailure.cause = callbackFailure;
      }
      throw cleanupAdmissionFailure;
    }
  }
};

const validateBindingRecord = (record) => {
  if (
    !record
    || typeof record !== 'object'
    || typeof record.bindingId !== 'string'
    || typeof record.runId !== 'string'
    || !['worktree', 'result'].includes(record.mode)
    || typeof record.controlRoot !== 'string'
    || typeof record.initiatorId !== 'string'
    || !['active', 'settled'].includes(record.status)
  ) {
    return false;
  }
  if (record.mode === 'worktree') {
    return /^T\d+$/.test(String(record.task || ''))
      && typeof record.executionRoot === 'string'
      && typeof record.executionBranch === 'string'
      && record.executionBranch.trim() !== ''
      && /^[a-f0-9]{40,64}$/.test(String(record.baseSha || ''))
      && /^claim:[a-f0-9]{64}$/.test(String(record.claimGeneration || ''));
  }
  return true;
};

const validateWriterRecord = (record) => (
  record
  && typeof record === 'object'
  && Number.isSafeInteger(record.pid)
  && record.pid > 0
  && typeof record.startToken === 'string'
  && record.startToken.trim() !== ''
  && record.startToken.length <= 512
  && record.guardVersion === LEGACY_WRITER_GUARD_VERSION
  && typeof record.registeredAt === 'string'
);

const readRootIdentity = async (root) => {
  try {
    const info = await lstat(root, { bigint: true });
    if (
      typeof info.dev !== 'bigint'
      || typeof info.ino !== 'bigint'
      || typeof info.birthtimeNs !== 'bigint'
    ) {
      return null;
    }
    return {
      version: 1,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      birthtimeNs: info.birthtimeNs.toString(),
    };
  } catch {
    return null;
  }
};

const rootIdentityMatches = (recorded, current) => (
  recorded
  && current
  && typeof recorded === 'object'
  && !Array.isArray(recorded)
  && recorded.version === 1
  && typeof recorded.dev === 'string'
  && typeof recorded.ino === 'string'
  && typeof recorded.birthtimeNs === 'string'
  && recorded.dev === current.dev
  && recorded.ino === current.ino
  && recorded.birthtimeNs === current.birthtimeNs
);

const classifyDurableRunState = async ({
  state,
  runId,
  root,
  currentRootIdentity,
}) => {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return {
      authority: 'ambiguous',
      reason: 'committed state is not an object',
    };
  }
  const hasRun = Object.prototype.hasOwnProperty.call(state, 'run');
  const hasStartIntents = Object.prototype.hasOwnProperty.call(state, 'startIntents');
  if (!hasRun) {
    const keys = Object.keys(state);
    const validControlState = (
      runId === COORDINATOR_CONTROL_RUN_ID
      && hasStartIntents
      && keys.length === 1
      && keys[0] === 'startIntents'
      && state.startIntents
      && typeof state.startIntents === 'object'
      && !Array.isArray(state.startIntents)
      && Object.values(state.startIntents).every((intent) => (
        intent
        && typeof intent === 'object'
        && !Array.isArray(intent)
        && typeof intent.runId === 'string'
        && RUN_ID_RE.test(intent.runId)
        && typeof intent.status === 'string'
        && intent.status.trim() !== ''
        && (
          intent.requestDigest == null
          || SHA256_RE.test(String(intent.requestDigest))
        )
      ))
    );
    if (validControlState) {
      return { authority: 'control', task: null };
    }
    return {
      authority: 'ambiguous',
      reason: runId === COORDINATOR_CONTROL_RUN_ID
        ? 'reserved control run has an invalid control-state shape'
        : `control-like state is outside the reserved ${COORDINATOR_CONTROL_RUN_ID} run id`,
    };
  }
  if (runId === COORDINATOR_CONTROL_RUN_ID) {
    return {
      authority: 'ambiguous',
      reason: `reserved ${COORDINATOR_CONTROL_RUN_ID} run id contains work authority`,
    };
  }
  if (hasStartIntents || !state.run || typeof state.run !== 'object' || Array.isArray(state.run)) {
    return {
      authority: 'ambiguous',
      reason: 'committed state mixes run and control authority',
    };
  }
  const run = state.run;
  if (run.runId !== runId) {
    return {
      authority: 'ambiguous',
      reason: `committed run identity ${JSON.stringify(run.runId)} does not match ${runId}`,
    };
  }
  if (
    typeof run.controlRoot !== 'string'
    || !path.isAbsolute(run.controlRoot)
  ) {
    return {
      authority: 'ambiguous',
      reason: 'committed run controlRoot is missing or invalid',
    };
  }
  if (
    run.rootIdentity != null
    && !rootIdentityMatches(run.rootIdentity, currentRootIdentity)
  ) {
    return {
      authority: 'ambiguous',
      reason: 'committed run root identity does not match the guarded root',
    };
  }
  if (run.rootIdentity == null && run.controlRoot !== root) {
    let storedRootState;
    try {
      await lstat(path.resolve(run.controlRoot));
      storedRootState = 'present';
    } catch (error) {
      storedRootState = error?.code === 'ENOENT' ? 'missing' : 'unknown';
    }
    if (storedRootState !== 'missing') {
      return {
        authority: 'ambiguous',
        reason: storedRootState === 'present'
          ? 'identity-less run controlRoot differs and still exists'
          : 'identity-less run controlRoot absence could not be verified',
      };
    }
  }
  if (!['result', 'worktree'].includes(run.mode)) {
    return {
      authority: 'ambiguous',
      reason: `committed run mode ${JSON.stringify(run.mode)} has no legacy writer semantics`,
    };
  }
  if (typeof run.status !== 'string' || run.status.trim() === '') {
    return {
      authority: 'ambiguous',
      reason: 'committed run status is missing or invalid',
    };
  }
  if (run.mode === 'worktree' && !/^T\d+$/.test(String(run.task || ''))) {
    return {
      authority: 'ambiguous',
      reason: 'committed worktree run has no valid task authority',
    };
  }
  return {
    authority: run.mode,
    task: run.task || null,
    status: run.status,
  };
};

const readStableRunFile = async (target, {
  label,
  maxBytes,
  readBytes = null,
  missingCode = 'committed_history_corrupt',
  missingMessage = `${label} is missing`,
} = {}) => {
  if (readBytes != null && (!Number.isSafeInteger(readBytes) || readBytes < 1)) {
    fail('committed_history_corrupt', `${label} requested an invalid byte prefix`);
  }
  let observed;
  try {
    observed = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(missingCode, missingMessage);
    fail('committed_history_corrupt', `cannot inspect ${label}: ${error?.message || String(error)}`);
  }
  if (observed.isSymbolicLink() || !observed.isFile() || observed.nlink !== 1) {
    fail('committed_history_corrupt', `${label} must be a regular file with exactly one link`);
  }
  if (readBytes != null && observed.size < readBytes) {
    fail('committed_history_corrupt', `${label} is shorter than the committed boundary`);
  }
  if (Number.isSafeInteger(maxBytes) && observed.size > maxBytes) {
    fail('replay_limit_exceeded', `${label} exceeds the ${maxBytes}-byte read limit`);
  }

  let handle;
  try {
    handle = await open(target, RUN_LOCK_READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(missingCode, missingMessage);
    if (error?.code === 'ELOOP') {
      fail('committed_history_corrupt', `${label} must not be a symbolic link`);
    }
    fail('committed_history_corrupt', `${label} is unreadable: ${error?.message || String(error)}`);
  }
  try {
    const opened = await handle.stat();
    const current = await lstat(target);
    if (
      !opened.isFile()
      || !current.isFile()
      || current.isSymbolicLink()
      || opened.nlink !== 1
      || current.nlink !== 1
      || opened.dev !== observed.dev
      || opened.ino !== observed.ino
      || current.dev !== opened.dev
      || current.ino !== opened.ino
      || (Number.isSafeInteger(maxBytes) && opened.size > maxBytes)
      || (readBytes != null && opened.size < readBytes)
    ) {
      fail('committed_history_corrupt', `${label} changed while it was being read`);
    }
    let bytes;
    if (readBytes == null) {
      bytes = await handle.readFile();
      if (bytes.length !== opened.size) {
        fail('committed_history_corrupt', `${label} changed while it was being read`);
      }
    } else {
      bytes = Buffer.allocUnsafe(readBytes);
      let offset = 0;
      while (offset < readBytes) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          readBytes - offset,
          offset,
        );
        if (bytesRead === 0) {
          fail('committed_history_corrupt', `${label} ended while its committed prefix was read`);
        }
        offset += bytesRead;
      }
    }
    return { bytes, info: opened };
  } finally {
    await handle.close().catch(() => {});
  }
};

const readCommittedRange = async (controlRoot, runId) => {
  const id = ensureRunId(runId);
  const root = await canonicalRoot(controlRoot);
  const dir = path.join(root, COLLAB_REL, id);
  const runInfo = await lstat(dir).catch((error) => {
    if (error?.code === 'ENOENT') {
      fail('run_not_initialized', `collaboration run ${id} is not initialized`);
    }
    fail('committed_history_corrupt', `collaboration run directory is unreadable: ${error?.message || String(error)}`);
  });
  if (runInfo.isSymbolicLink() || !runInfo.isDirectory()) {
    fail('committed_history_corrupt', 'collaboration run must be a real directory');
  }
  const ledgerPath = path.join(dir, 'ledger.log');
  const boundaryPath = path.join(dir, 'boundary.json');
  const { bytes: boundaryBytes } = await readStableRunFile(boundaryPath, {
    label: 'committed boundary',
    maxBytes: MAX_BOUNDARY_BYTES,
  });
  const boundary = parseBoundaryRecord(boundaryBytes.toString('utf8'), id);
  const { bytes: committedBytes, info: ledgerInfo } = await readStableRunFile(ledgerPath, {
    label: 'collaboration ledger',
    maxBytes: MAX_REPLAY_BYTES,
    readBytes: boundary.offset,
    missingCode: 'run_not_initialized',
    missingMessage: `collaboration run ${id} is not initialized`,
  });
  if (boundary.offset > ledgerInfo.size) {
    fail('committed_history_corrupt', 'committed boundary points beyond the truncated ledger');
  }
  if (committedBytes.length !== boundary.offset || committedBytes.at(-1) !== 0x0a) {
    fail('committed_history_corrupt', 'committed ledger range is incomplete or does not end at a record boundary');
  }

  return { id, boundary, committedBytes, ledgerPath, tailBytes: ledgerInfo.size - boundary.offset };
};

const replayCommittedRange = ({ id, boundary, committedBytes }) => {
  const lines = committedBytes.toString('utf8').split('\n');
  if (lines.at(-1) !== '') {
    fail('committed_history_corrupt', 'committed ledger does not end with a newline');
  }
  lines.pop();
  const records = [];
  let prevDigest = '';
  for (let index = 0; index < lines.length; index += 1) {
    let record;
    try {
      record = JSON.parse(lines[index]);
    } catch (error) {
      fail('committed_history_corrupt', `committed ledger record ${index + 1} is invalid JSON: ${error?.message || String(error)}`);
    }
    if (
      !record
      || record.version !== RECORD_VERSION
      || record.runId !== id
      || record.seq !== index + 1
      || record.prevDigest !== prevDigest
      || recordDigest(record) !== record.digest
    ) {
      fail('committed_history_corrupt', `committed ledger record ${index + 1} failed its sequence or digest check`);
    }
    prevDigest = record.digest;
    records.push(record);
  }
  if (
    records.length !== boundary.seq
    || prevDigest !== boundary.headDigest
  ) {
    fail('committed_history_corrupt', 'committed ledger tail does not match the boundary');
  }
  if (records.length > MAX_REPLAY_RECORDS) {
    fail('replay_limit_exceeded', `ledger exceeds the ${MAX_REPLAY_RECORDS}-record bounded replay limit`);
  }
  return reduceRecords(records);
};

const readCommittedRun = async (controlRoot, runId, {
  truncateUncommitted = false,
} = {}) => {
  const range = await readCommittedRange(controlRoot, runId);
  const { boundary, ledgerPath, tailBytes } = range;
  const reduced = replayCommittedRange(range);
  if (tailBytes > 0 && truncateUncommitted) {
    await truncate(ledgerPath, boundary.offset);
    const handle = await open(ledgerPath, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  return {
    state: reduced.state,
    events: reduced.events,
    receipts: reduced.receipts,
    boundary,
    uncommittedTailBytes: truncateUncommitted ? 0 : Math.max(0, tailBytes),
  };
};

const readRepairableInitialization = async (root, runId) => {
  const ledgerPath = path.join(root, COLLAB_REL, runId, 'ledger.log');
  const { bytes } = await readStableRunFile(ledgerPath, {
    label: 'collaboration ledger without its boundary',
    maxBytes: MAX_REPLAY_BYTES,
    missingCode: 'run_not_initialized',
    missingMessage: `collaboration run ${runId} is not initialized`,
  });
  if (bytes.length === 0) {
    fail('committed_history_corrupt', 'collaboration ledger without its boundary is empty');
  }
  const lines = bytes.toString('utf8').split('\n');
  if (lines.length !== 2 || lines[1] !== '') {
    fail(
      'committed_history_corrupt',
      'a ledger without its boundary must contain exactly one complete initialization record',
    );
  }
  let record;
  try {
    record = JSON.parse(lines[0]);
  } catch (error) {
    fail('committed_history_corrupt', `initialization record is invalid JSON: ${error?.message || String(error)}`);
  }
  if (
    !record
    || record.version !== RECORD_VERSION
    || record.runId !== runId
    || record.seq !== 1
    || record.kind !== 'run_initialized'
    || record.prevDigest !== ''
    || recordDigest(record) !== record.digest
  ) {
    fail('committed_history_corrupt', 'initialization record failed its identity or digest check');
  }
  const reduced = reduceRecords([record]);
  return {
    state: reduced.state,
    initializationOffset: bytes.length,
  };
};

// Cache only the small terminal authority projection. Always reopen both files,
// hash the committed bytes, and check live bindings on every legacy write.
const terminalAuthorities = new Map();
const MAX_TERMINAL_AUTHORITIES = 2048;

const readLegacyAuthority = async (root, runId, currentRootIdentity) => {
  const range = await readCommittedRange(root, runId);
  const { seq, offset, headDigest } = range.boundary;
  const key = digestOf({
    root, runId, currentRootIdentity, seq, offset, headDigest,
    bytes: createHash('sha256').update(range.committedBytes).digest('hex'),
  });
  if (terminalAuthorities.has(key)) return terminalAuthorities.get(key);
  const { state } = replayCommittedRange(range);
  const result = await classifyDurableRunState({ state, runId, root, currentRootIdentity });
  // Relocated identity-less roots require a fresh check of the old path.
  if (currentRootIdentity && state.run?.controlRoot === root
    && ['completed', 'cancelled'].includes(result.status)
    && (result.task === null || (typeof result.task === 'string' && result.task.length <= 128))) {
    if (terminalAuthorities.size >= MAX_TERMINAL_AUTHORITIES) {
      terminalAuthorities.delete(terminalAuthorities.keys().next().value);
    }
    terminalAuthorities.set(key, result);
  }
  return result;
};

const findDurableRunEvidence = async (root) => {
  const collabDir = path.join(root, COLLAB_REL);
  const entries = await readdir(collabDir, { withFileTypes: true });
  const currentRootIdentity = await readRootIdentity(root);
  const evidence = [];
  for (const entry of entries) {
    if (
      !RUN_ID_RE.test(entry.name)
      || entry.name === '.locks'
      || entry.name === 'artifacts'
      || entry.name === 'bindings.json'
      || entry.name === 'writers.json'
    ) {
      continue;
    }
    const runDir = path.join(collabDir, entry.name);
    const runInfo = await lstat(runDir).catch((error) => {
      evidence.push({
        runId: entry.name,
        authority: 'ambiguous',
        reason: `run path is unreadable: ${error?.message || String(error)}`,
        causeCode: error?.code || null,
      });
      return null;
    });
    if (!runInfo) continue;
    if (runInfo.isSymbolicLink()) {
      evidence.push({
        runId: entry.name,
        authority: 'ambiguous',
        reason: 'run path is a symbolic link',
      });
      continue;
    }
    if (!runInfo.isDirectory()) continue;
    const ledgerPath = path.join(runDir, 'ledger.log');
    const boundaryPath = path.join(runDir, 'boundary.json');
    let ledgerInfo;
    let boundaryInfo;
    try {
      ledgerInfo = await lstat(ledgerPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        evidence.push({
          runId: entry.name,
          authority: 'ambiguous',
          reason: `ledger path is unreadable: ${error?.message || String(error)}`,
          causeCode: error?.code || null,
        });
        continue;
      }
      ledgerInfo = null;
    }
    try {
      boundaryInfo = await lstat(boundaryPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        evidence.push({
          runId: entry.name,
          authority: 'ambiguous',
          reason: `boundary path is unreadable: ${error?.message || String(error)}`,
          causeCode: error?.code || null,
        });
        continue;
      }
      boundaryInfo = null;
    }
    const durableLedger = ledgerInfo && (
      ledgerInfo.isSymbolicLink()
      || !ledgerInfo.isFile()
      || ledgerInfo.size > 0
    );
    if (!durableLedger && !boundaryInfo) continue;
    const fileEvidence = {
      ledger: ledgerInfo
        ? {
            type: ledgerInfo.isSymbolicLink() ? 'symlink' : ledgerInfo.isFile() ? 'file' : 'other',
            size: ledgerInfo.size,
          }
        : null,
      boundary: boundaryInfo
        ? { type: boundaryInfo.isSymbolicLink() ? 'symlink' : boundaryInfo.isFile() ? 'file' : 'other' }
        : null,
    };
    try {
      const recovered = ledgerInfo?.isFile()
        && ledgerInfo.size > 0
        && !boundaryInfo
        ? await readRepairableInitialization(root, entry.name)
        : null;
      const authority = recovered
        ? await classifyDurableRunState({ state: recovered.state, runId: entry.name, root, currentRootIdentity })
        : await readLegacyAuthority(root, entry.name, currentRootIdentity);
      evidence.push({
        runId: entry.name,
        ...authority,
        ...(recovered?.initializationOffset
          ? { initializationOffset: recovered.initializationOffset }
          : {}),
        ...fileEvidence,
      });
    } catch (error) {
      evidence.push({
        runId: entry.name,
        authority: 'ambiguous',
        reason: error?.message || String(error),
        causeCode: error?.code || 'committed_history_corrupt',
        ...fileEvidence,
      });
    }
  }
  return evidence.sort((left, right) => left.runId.localeCompare(right.runId));
};

const findDurableRunViolation = (evidence, bindings) => {
  const records = bindings.filter((record) => record.runId === evidence.runId);
  const ambiguous = (detail) => ({
    allowed: false,
    code: 'durable_run_authority_ambiguous',
    runId: evidence.runId,
    task: evidence.task || null,
    message: `durable collaboration authority for ${evidence.runId} is ambiguous: ${detail}`,
  });

  if (evidence.authority === 'control') {
    if (records.length > 0) {
      return ambiguous('a control ledger also has root binding records');
    }
    return null;
  }
  if (evidence.authority === 'result') {
    const conflicting = records.find((record) => record.mode !== 'result');
    if (conflicting) {
      return ambiguous(
        `committed result authority conflicts with ${conflicting.mode} binding ${conflicting.bindingId}`,
      );
    }
    return null;
  }
  if (evidence.authority === 'worktree') {
    if (records.length === 0) {
      if (evidence.status === 'preparing') return null;
      return {
        allowed: false,
        code: 'binding_store_missing_durable_run',
        runId: evidence.runId,
        task: evidence.task || null,
        message: `collaboration binding ledger has no record for durable worktree run ${evidence.runId}; legacy writes remain blocked until recovery`,
      };
    }
    const conflicting = records.find((record) => (
      record.mode !== 'worktree'
      || record.task !== evidence.task
    ));
    if (conflicting) {
      return ambiguous(
        `committed worktree task ${JSON.stringify(evidence.task)} conflicts with ${conflicting.mode} binding ${conflicting.bindingId}`,
      );
    }
    return null;
  }
  return ambiguous(evidence.reason || 'committed authority shape is not recognized');
};

const readBindings = async (controlRoot, { missing = 'empty' } = {}) => {
  const root = await canonicalRoot(controlRoot);
  const target = path.join(root, COLLAB_BINDING_REL);
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作绑定目录');
  let info = null;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (missing === 'error') {
        fail('binding_store_missing', 'collaboration binding ledger is missing');
      }
      return { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings: [] };
    }
    fail('binding_store_corrupt', `cannot inspect collaboration binding ledger: ${error?.message || String(error)}`);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    fail('binding_store_corrupt', 'collaboration binding ledger must be a regular file');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('binding_store_corrupt', `collaboration binding ledger is invalid: ${error?.message || String(error)}`);
  }
  if (
    !parsed
    || parsed.version !== COLLAB_BINDING_VERSION
    || !Array.isArray(parsed.bindings)
    || parsed.bindings.some((record) => !validateBindingRecord(record))
  ) {
    fail('binding_store_corrupt', 'collaboration binding ledger has an invalid shape');
  }
  return { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings: parsed.bindings };
};

const writeBindings = async (controlRoot, bindings) => {
  const root = await canonicalRoot(controlRoot);
  const collabDir = path.join(root, COLLAB_REL);
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作绑定目录');
  await ensurePrivateDirectory(collabDir, 'collaboration record directory');
  const target = path.join(root, COLLAB_BINDING_REL);
  await writePrivateFileAtomic(
    target,
    `${JSON.stringify({ version: COLLAB_BINDING_VERSION, bindings }, null, 2)}\n`,
    'collaboration binding ledger',
  );
  return { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings };
};

const readWriterRegistry = async (controlRoot) => {
  const root = await canonicalRoot(controlRoot);
  const target = path.join(root, COLLAB_WRITERS_REL);
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作 writer registry 目录');
  const info = await lstat(target).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    fail('writer_registry_corrupt', `cannot inspect collaboration writer registry: ${error?.message || String(error)}`);
  });
  if (!info) {
    return {
      controlRoot: root,
      version: COLLAB_WRITER_REGISTRY_VERSION,
      writers: [],
    };
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    fail('writer_registry_corrupt', 'collaboration writer registry must be a regular file');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('writer_registry_corrupt', `collaboration writer registry is invalid: ${error?.message || String(error)}`);
  }
  if (
    !parsed
    || parsed.version !== COLLAB_WRITER_REGISTRY_VERSION
    || !Array.isArray(parsed.writers)
    || parsed.writers.some((record) => !validateWriterRecord(record))
  ) {
    fail('writer_registry_corrupt', 'collaboration writer registry has an invalid shape');
  }
  return {
    controlRoot: root,
    version: COLLAB_WRITER_REGISTRY_VERSION,
    writers: parsed.writers,
  };
};

const writeWriterRegistry = async (controlRoot, writers) => {
  const root = await canonicalRoot(controlRoot);
  const collabDir = path.join(root, COLLAB_REL);
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作 writer registry 目录');
  await ensurePrivateDirectory(collabDir, 'collaboration record directory');
  const target = path.join(root, COLLAB_WRITERS_REL);
  await writePrivateFileAtomic(
    target,
    `${JSON.stringify({
      version: COLLAB_WRITER_REGISTRY_VERSION,
      writers,
    }, null, 2)}\n`,
    'collaboration writer registry',
  );
  return {
    controlRoot: root,
    version: COLLAB_WRITER_REGISTRY_VERSION,
    writers,
  };
};

const commandTokens = (command) => {
  const tokens = [];
  let token = '';
  let quote = null;
  let escaped = false;
  for (const character of String(command || '')) {
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) {
      if (token) {
        tokens.push(token);
        token = '';
      }
      continue;
    }
    token += character;
  }
  if (token) tokens.push(token);
  return tokens;
};

const commandScriptPaths = (command) => {
  const text = String(command || '');
  const candidates = commandTokens(text)
    .filter((token) => /(?:^|[\\/])src[\\/](?:index|cli)\.mjs$/.test(token));
  for (const match of text.matchAll(/(?:^|[\\/])src[\\/](?:index|cli)\.mjs/g)) {
    const end = match.index + match[0].length;
    for (let start = 0; start < end; start += 1) {
      if (start > 0 && !/[\s"'`]/.test(text[start - 1])) continue;
      const candidate = text.slice(start, end);
      if (path.isAbsolute(candidate)) candidates.push(candidate);
    }
  }
  return candidates;
};

const writerScriptPaths = async (writer) => {
  const candidates = [];
  if (typeof writer.scriptPath === 'string' && writer.scriptPath) {
    candidates.push(writer.scriptPath);
  }
  candidates.push(...commandScriptPaths(writer.command));
  const cwd = typeof writer.cwd === 'string' && writer.cwd
    ? path.resolve(writer.cwd)
    : null;
  const usable = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (path.isAbsolute(candidate)) {
      usable.push(candidate);
      continue;
    }
    if (!cwd) continue;
    const resolved = path.resolve(cwd, candidate);
    const exists = await lstat(resolved).then(() => true).catch(() => false);
    if (exists) usable.push(resolved);
  }
  return usable;
};

const pathBelongsToRoot = async (candidate, root) => {
  const resolved = path.resolve(String(candidate || ''));
  const canonical = await realpath(resolved).catch(() => resolved);
  const relative = path.relative(root, canonical);
  if (relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )) {
    return true;
  }
  const info = await stat(canonical).catch(() => null);
  const gitRoot = info?.isDirectory() ? canonical : path.dirname(canonical);
  const common = await gitRun(gitRoot, 'rev-parse', '--git-common-dir');
  if (!common.ok || !common.stdout.trim()) return false;
  const commonDir = await realpath(path.resolve(gitRoot, common.stdout.trim()))
    .catch(() => path.resolve(gitRoot, common.stdout.trim()));
  return path.basename(commonDir) === '.git' && path.dirname(commonDir) === root;
};

const writerBelongsToRoot = async (writer, root) => {
  const scriptPaths = await writerScriptPaths(writer);
  const evidence = (scriptPaths.length > 0
    ? scriptPaths
    : [
        writer.controlRoot,
        writer.cwd,
      ]).filter((value) => typeof value === 'string' && value.trim());
  if (evidence.length === 0) return true;
  for (const candidate of evidence) {
    if (await pathBelongsToRoot(candidate, root)) return true;
  }
  return false;
};

export const registerLegacyWriter = async (controlRoot, {
  pid = process.pid,
  startToken,
} = {}) => {
  const root = await canonicalRoot(controlRoot);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    fail('invalid_writer_identity', 'writer pid must be a positive safe integer');
  }
  if (typeof startToken !== 'string' || !startToken.trim() || startToken.length > 512) {
    fail('invalid_writer_identity', 'writer startToken must be a non-empty string of at most 512 characters');
  }
  const lock = await acquireRepoLock(root, `collab-writer-register:${pid}`);
  if (!lock.ok) {
    fail('writer_registry_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    const current = await readWriterRegistry(root);
    const record = {
      pid,
      startToken,
      guardVersion: LEGACY_WRITER_GUARD_VERSION,
      registeredAt: nowIso(),
    };
    const writers = current.writers.filter((writer) => writer.pid !== pid);
    writers.push(record);
    await writeWriterRegistry(root, writers);
    return clone(record);
  } finally {
    await lock.release();
  }
};

export const ensureBindingLedger = async (controlRoot) => {
  const root = await canonicalRoot(controlRoot);
  const lock = await acquireRepoLock(root, 'collab-binding-ledger');
  if (!lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    const collabDir = path.join(root, COLLAB_REL);
    await assertNoSymlinkComponents(root, COLLAB_REL, '协作绑定目录');
    await ensurePrivateDirectory(collabDir, 'collaboration record directory');
    const current = await readBindings(root);
    const target = path.join(root, COLLAB_BINDING_REL);
    const exists = await lstat(target).then(() => true).catch((error) => {
      if (error?.code === 'ENOENT') return false;
      throw error;
    });
    if (!exists) {
      const durableEvidence = await findDurableRunEvidence(root);
      const bindingEvidence = durableEvidence.filter(
        (evidence) => !['control', 'result'].includes(evidence.authority),
      );
      if (bindingEvidence.length > 0) {
        fail(
          'binding_store_missing',
          `collaboration binding ledger is missing while binding-requiring durable run evidence exists: ${bindingEvidence.map((item) => item.runId).join(', ')}`,
          { durableEvidence, bindingEvidence },
        );
      }
      await writeBindings(root, current.bindings);
    }
    return { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings: current.bindings };
  } finally {
    await lock.release();
  }
};

export const assertLegacyWriterCoverage = async (controlRoot, {
  writerInventory = null,
} = {}) => {
  const root = await canonicalRoot(controlRoot);
  const cfg = await readManifestConfig(root);
  const version = cfg.collab?.legacyWriterGuardVersion
    ?? cfg.manifest?.collab?.legacyWriterGuardVersion;
  if (cfg.manifestCorrupt || version !== LEGACY_WRITER_GUARD_VERSION) {
    fail(
      'writer_coverage_unknown',
      `legacy writer guard coverage is unknown; manifest collab.legacyWriterGuardVersion must be ${LEGACY_WRITER_GUARD_VERSION}`,
      { retryable: false },
    );
  }
  if (typeof writerInventory !== 'function') {
    fail(
      'writer_coverage_unknown',
      'active writer inventory is required; manifest declaration alone cannot prove legacy writer coverage',
      { retryable: false },
    );
  }
  let activeWriters;
  try {
    activeWriters = await writerInventory({ controlRoot: root });
  } catch (error) {
    fail(
      'writer_coverage_unknown',
      `cannot inventory active legacy writers: ${error?.message || String(error)}`,
      { retryable: false, cause: error },
    );
  }
  if (!Array.isArray(activeWriters)) {
    fail('writer_coverage_unknown', 'writerInventory must return an array', { retryable: false });
  }
  const sameRootWriters = [];
  for (const writer of activeWriters) {
    if (!writer || typeof writer !== 'object') {
      fail('writer_coverage_unknown', 'writerInventory returned an invalid writer record', { retryable: false });
    }
    if (!Number.isSafeInteger(writer.pid) || writer.pid <= 0) {
      fail('writer_coverage_unknown', 'active writer record has an invalid pid', { retryable: false });
    }
    if (!await writerBelongsToRoot(writer, root)) continue;
    if (typeof writer.startToken !== 'string' || !writer.startToken.trim()) {
      fail('writer_coverage_unknown', `active writer ${writer.pid} has no process start token`, { retryable: false });
    }
    sameRootWriters.push(writer);
  }
  const registry = await readWriterRegistry(root);
  const registered = new Set(registry.writers.map((writer) => `${writer.pid}\0${writer.startToken}`));
  const unregistered = sameRootWriters.filter((writer) => (
    !registered.has(`${writer.pid}\0${writer.startToken}`)
  ));
  if (unregistered.length > 0) {
    fail(
      'writer_coverage_unknown',
      `active relay writers without the current collaboration guard: ${unregistered.map((writer) => writer.pid).sort((a, b) => a - b).join(', ')}`,
      {
        retryable: false,
        unregisteredWriters: unregistered.map((writer) => ({
          pid: writer.pid,
          command: String(writer.command || '').slice(0, 500),
        })),
      },
    );
  }
  return {
    ok: true,
    version,
    inventoriedWriters: sameRootWriters.length,
  };
};

export const readClaimGeneration = async (controlRoot, task) => {
  const root = await canonicalRoot(controlRoot);
  if (!/^T\d+$/.test(String(task || ''))) {
    fail('invalid_task', `invalid task id: ${JSON.stringify(task)}`);
  }
  const lockPath = path.join(root, '.relay', 'claims', `${task}.lock`);
  let raw;
  try {
    await assertNoSymlinkComponents(root, '.relay/claims', `${task} claim directory`);
    await assertNotSymlinkFile(lockPath, `${task} claim lock`);
    raw = await readFile(lockPath, 'utf8');
  } catch (error) {
    fail('claim_generation_missing', `cannot read ${task} claim generation: ${error?.message || String(error)}`);
  }
  let lock;
  try {
    lock = JSON.parse(raw);
  } catch {
    lock = null;
  }
  if (
    !lock
    || lock.version !== 2
    || typeof lock.holder !== 'string'
    || typeof lock.token !== 'string'
    || typeof lock.acquiredAt !== 'string'
  ) {
    fail('claim_generation_missing', `${task} claim lock is not a complete v2 generation`);
  }
  return `claim:${digestOf({
    task,
    holder: lock.holder,
    token: lock.token,
    acquiredAt: lock.acquiredAt,
  }).slice('sha256:'.length)}`;
};

export const publishRootBinding = async ({
  controlRoot,
  runId,
  mode,
  task = '',
  initiatorId,
  executionRoot = '',
  executionBranch = '',
  baseSha = '',
  claimGeneration = '',
  deriveBinding = null,
}) => {
  const root = await canonicalRoot(controlRoot);
  ensureRunId(runId);
  if (!['worktree', 'result'].includes(mode)) {
    fail('invalid_binding', `unsupported binding mode: ${mode}`);
  }
  if (typeof initiatorId !== 'string' || !initiatorId.trim()) {
    fail('invalid_binding', 'initiatorId is required');
  }
  if (mode === 'worktree') {
    if (!/^T\d+$/.test(String(task || ''))) fail('invalid_binding', 'worktree binding requires task');
  }

  const lock = await acquireRepoLock(root, `collab-binding:${runId}`);
  if (!lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    if (mode === 'worktree') {
      if (typeof deriveBinding === 'function') {
        const derived = await deriveBinding({ controlRoot: root, task });
        executionRoot = derived?.executionRoot || '';
        executionBranch = derived?.executionBranch || derived?.branch || '';
        baseSha = derived?.baseSha || '';
        claimGeneration = derived?.claimGeneration || '';
      }
      if (!/^[a-f0-9]{40,64}$/.test(String(baseSha || ''))) {
        fail('binding_derivation_failed', 'worktree binding requires a full baseSha');
      }
      const actualGeneration = await readClaimGeneration(root, task);
      if (claimGeneration && claimGeneration !== actualGeneration) {
        fail('stale_claim_generation', `claim generation changed before ${task} binding publication`);
      }
      if (!/^claim:[a-f0-9]{64}$/.test(String(claimGeneration || ''))) {
        fail('binding_derivation_failed', 'worktree binding requires a current claim generation');
      }
      if (!path.isAbsolute(String(executionRoot || ''))) {
        fail('binding_derivation_failed', 'worktree binding requires an absolute executionRoot');
      }
      const executionRootReal = await realpath(executionRoot).catch(() => null);
      if (!executionRootReal) {
        fail('binding_derivation_failed', 'worktree binding executionRoot is unavailable');
      }
      const actualExecutionBranch = await gitRun(
        executionRootReal,
        'symbolic-ref',
        '-q',
        '--short',
        'HEAD',
      );
      const resolvedExecutionBranch = executionBranch || actualExecutionBranch.stdout.trim();
      if (
        !actualExecutionBranch.ok
        || typeof resolvedExecutionBranch !== 'string'
        || resolvedExecutionBranch.trim() === ''
        || actualExecutionBranch.stdout.trim() !== resolvedExecutionBranch
      ) {
        fail('binding_derivation_failed', 'worktree executionBranch does not match executionRoot');
      }
      executionRoot = executionRootReal;
      executionBranch = resolvedExecutionBranch;
    }
    const current = await readBindings(root, { missing: 'error' });
    const sameRun = current.bindings.find(
      (record) => record.status === 'active' && record.runId === runId,
    );
    if (sameRun) {
      const same =
        sameRun.mode === mode
        && sameRun.task === (mode === 'worktree' ? task : null)
        && (
          mode !== 'worktree'
          || (
            sameRun.executionRoot === path.resolve(executionRoot)
            && sameRun.executionBranch === executionBranch
            && sameRun.baseSha === baseSha
            && sameRun.claimGeneration === claimGeneration
          )
        );
      if (same) return clone(sameRun);
      fail('binding_conflict', `run ${runId} already has a different active root binding`);
    }
    const activeConflict = current.bindings.find((record) => (
      record.status === 'active'
      && mode === 'worktree'
      && record.mode === 'worktree'
      && record.task === task
    ));
    if (activeConflict) {
      fail(
        'binding_conflict',
        `active collaboration binding already owns ${task}: ${activeConflict.runId}`,
        { existingRunId: activeConflict.runId },
      );
    }
    const record = {
      version: 1,
      bindingId: `binding-${randomUUID()}`,
      runId,
      mode,
      controlRoot: root,
      initiatorId,
      status: 'active',
      task: mode === 'worktree' ? task : null,
      executionRoot: mode === 'worktree' ? path.resolve(executionRoot || '') : null,
      executionBranch: mode === 'worktree' ? executionBranch : null,
      baseSha: mode === 'worktree' ? baseSha : null,
      claimGeneration: mode === 'worktree' ? claimGeneration : null,
      createdAt: nowIso(),
      settledAt: null,
      settleReason: null,
    };
    await writeBindings(root, [...current.bindings, record]);
    return clone(record);
  } finally {
    await lock.release();
  }
};

export const settleRootBinding = async ({
  controlRoot,
  runId,
  task = '',
  reason = '',
  bindingId = '',
  requireCurrentGeneration = false,
}) => {
  const root = await canonicalRoot(controlRoot);
  const lock = await acquireRepoLock(root, `collab-binding-settle:${runId}`);
  if (!lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    const current = await readBindings(root);
    const index = current.bindings.findIndex((record) => (
      record.runId === runId
      && record.status === 'active'
      && (!task || record.task === task)
      && (!bindingId || record.bindingId === bindingId)
    ));
    if (index < 0) {
      const settled = current.bindings.find((record) => (
        record.runId === runId
        && record.status === 'settled'
        && (!task || record.task === task)
        && (!bindingId || record.bindingId === bindingId)
      ));
      if (settled) return { ...clone(settled), replayed: true };
      fail('binding_not_found', `active collaboration binding not found for ${runId}`);
    }
    const binding = current.bindings[index];
    if (binding.runId !== runId || (task && binding.task !== task)) {
      fail('binding_identity_changed', `collaboration binding identity changed for ${runId}`);
    }
    if (requireCurrentGeneration && binding.mode !== 'worktree') {
      fail('invalid_binding', 'current generation settlement requires a worktree binding');
    }
    if (requireCurrentGeneration) {
      const claimGeneration = await readClaimGeneration(root, binding.task);
      if (claimGeneration !== binding.claimGeneration) {
        fail(
          'stale_claim_generation',
          `binding ${runId} no longer owns the current claim generation for ${binding.task}`,
          {
            bindingId: binding.bindingId,
            expectedGeneration: binding.claimGeneration,
            actualGeneration: claimGeneration,
          },
        );
      }
    }
    const settled = {
      ...binding,
      status: 'settled',
      settledAt: nowIso(),
      settleReason: String(reason || '').slice(0, 500),
    };
    current.bindings[index] = settled;
    await writeBindings(root, current.bindings);
    return clone(settled);
  } finally {
    await lock.release();
  }
};

export const refreshRootBindingClaim = async ({
  controlRoot,
  runId,
  task = '',
}) => {
  const root = await canonicalRoot(controlRoot);
  const lock = await acquireRepoLock(root, `collab-binding-refresh:${runId}`);
  if (!lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    const current = await readBindings(root, { missing: 'error' });
    const index = current.bindings.findIndex((record) => (
      record.runId === runId
      && record.status === 'active'
      && (!task || record.task === task)
    ));
    if (index < 0) fail('binding_not_found', `active collaboration binding not found for ${runId}`);
    const binding = current.bindings[index];
    if (binding.mode !== 'worktree') {
      fail('invalid_binding', 'only a worktree binding has a claim generation');
    }
    const claimGeneration = await readClaimGeneration(root, binding.task);
    const refreshed = {
      ...binding,
      claimGeneration,
      claimRefreshedAt: nowIso(),
    };
    current.bindings[index] = refreshed;
    await writeBindings(root, current.bindings);
    return clone(refreshed);
  } finally {
    await lock.release();
  }
};

export const assertRootBindingCurrent = async ({
  controlRoot,
  runId,
  task = '',
}) => {
  const root = await canonicalRoot(controlRoot);
  const current = await readBindings(root, { missing: 'error' });
  const binding = current.bindings.find((record) => (
    record.runId === runId
    && record.status === 'active'
    && (!task || record.task === task)
  ));
  if (!binding) fail('binding_not_found', `active collaboration binding not found for ${runId}`);
  if (binding.mode === 'worktree') {
    const executionRoot = await realpath(binding.executionRoot).catch(() => null);
    const executionBranch = executionRoot
      ? await gitRun(executionRoot, 'symbolic-ref', '-q', '--short', 'HEAD')
      : { ok: false, stdout: '' };
    if (
      !executionRoot
      || executionRoot !== path.resolve(binding.executionRoot)
      || !executionBranch.ok
      || executionBranch.stdout.trim() !== binding.executionBranch
    ) {
      fail(
        'workspace_binding_changed',
        `binding ${runId} executionRoot no longer resolves to executionBranch`,
      );
    }
    const actualGeneration = await readClaimGeneration(root, binding.task);
    if (binding.claimGeneration !== actualGeneration) {
      fail('stale_claim_generation', `binding ${runId} no longer owns the current claim generation for ${binding.task}`);
    }
  }
  return { ok: true, binding: clone(binding) };
};

export const checkLegacyWriter = async ({
  controlRoot,
  task = '',
  operation = '',
}) => {
  let current;
  let root;
  try {
    root = await canonicalRoot(controlRoot);
    const collabDir = await lstat(path.join(root, COLLAB_REL)).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!collabDir) {
      current = { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings: [] };
    } else {
      if (collabDir.isSymbolicLink() || !collabDir.isDirectory()) {
        fail('binding_store_corrupt', 'collaboration record directory must be a real directory');
      }
      const bindingPath = path.join(root, COLLAB_BINDING_REL);
      const bindingInfo = await lstat(bindingPath).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      const durableEvidence = await findDurableRunEvidence(root);
      if (bindingInfo) {
        current = {
          ...await readBindings(root, { missing: 'error' }),
          durableEvidence,
        };
      } else {
        current = {
          controlRoot: root,
          version: COLLAB_BINDING_VERSION,
          bindings: [],
          durableEvidence,
        };
      }
    }
  } catch (error) {
    return {
      allowed: false,
      code: error?.code || 'binding_store_corrupt',
      message: error?.message || String(error),
    };
  }
  const rootOperations = new Set([
    'maintenance',
    'cleanup',
    'legacy_protocol_write',
    'rescue_capture',
    'rescue_checkpoint',
  ]);
  const taskOperations = new Set([
    'claim',
    'session_end',
    'batch_session_end',
    'rescue_takeover',
    'rescue_report',
    'rescue_drop',
    'rescue_capture',
    'rescue_checkpoint',
  ]);
  if (!rootOperations.has(operation) && !taskOperations.has(operation)) {
    return {
      allowed: false,
      code: 'unknown_write_operation',
      message: `legacy writer operation ${JSON.stringify(operation)} has no collaboration guard coverage`,
    };
  }
  const binding = current.bindings.find((record) => (
    record.status === 'active'
    && record.mode === 'worktree'
    && (rootOperations.has(operation) || record.task === task)
  ));
  if (binding) {
    return {
      allowed: false,
      code: 'managed_binding_active',
      runId: binding.runId,
      task: binding.task,
      operation,
      message: `active collaboration run ${binding.runId} owns ${binding.task}; legacy ${operation} writes are blocked`,
    };
  }
  const durableViolation = current.durableEvidence
    ?.map((evidence) => findDurableRunViolation(evidence, current.bindings))
    .find(Boolean);
  if (durableViolation) {
    return {
      ...durableViolation,
      operation,
    };
  }
  return { allowed: true, code: null, operation };
};

export class CollabStore {
  constructor({ controlRoot, faults = null, captureAuthority = null } = {}) {
    if (typeof controlRoot !== 'string' || !controlRoot.trim()) {
      throw new TypeError('controlRoot is required');
    }
    this.controlRoot = path.resolve(controlRoot);
    this.faults = faults;
    this.halted = new Map();
    const authority = captureAuthority || createCollabTurnCaptureAuthority();
    this.captureMint = authority.mint;
    this.captureVerifier = Object.freeze({
      read: authority.read,
      verify: async (facts) => {
        try {
          const recovered = await this.recover(facts?.runId);
          const current = this.turnCaptureFacts(recovered.state, facts?.turnId);
          if (canonicalJson(current) !== canonicalJson(facts)) {
            fail('stale_turn', 'capture facts changed before Git tree publication');
          }
          return {
            ok: true,
            status: 'verified',
            facts: current,
          };
        } catch (error) {
          return {
            ok: false,
            status: 'paused',
            code: error?.code || 'stale_turn',
            message: error?.message || String(error),
          };
        }
      },
    });
  }

  turnCaptureFacts(state, turnId) {
    const run = state?.run;
    const turn = run?.turns?.find((item) => item.turnId === turnId) || null;
    const node = run?.nodes?.find((item) => item.nodeId === turn?.nodeId) || null;
    const result = run?.results?.find((item) => item.resultId === turn?.resultId) || null;
    const executionRoot = run?.executionRoot;
    const executionBranch = run?.executionBranch || run?.branch;
    if (
      run?.mode !== 'worktree'
      || !/^[a-f0-9]{40,64}$/.test(String(run?.baseSha || ''))
      || typeof executionRoot !== 'string'
      || !path.isAbsolute(executionRoot)
      || typeof executionBranch !== 'string'
      || executionBranch.trim() === ''
      || turn?.status !== 'capturing'
      || node?.nodeRevision !== turn.nodeRevision
      || node?.attempt !== turn.attempt
      || turn.inputSnapshot?.planRevision !== run.planRevision
      || turn.inputSnapshot?.nodeRevision !== turn.nodeRevision
      || turn.inputSnapshot?.grantVersion !== (node.grantVersion || run.grantVersion || 1)
      || result?.status !== 'capturing'
      || result?.turnId !== turn.turnId
      || result?.nodeId !== turn.nodeId
      || result?.nodeRevision !== turn.nodeRevision
      || result?.attempt !== turn.attempt
      || result?.inputSnapshot == null
      || canonicalJson(result.inputSnapshot) !== canonicalJson(turn.inputSnapshot)
    ) {
      fail('stale_turn', 'capturing turn is not bound to the current ledger node, result, and input snapshot');
    }
    return {
      runId: run.runId,
      nodeId: turn.nodeId,
      turnId: turn.turnId,
      grantVersion: node.grantVersion || run.grantVersion || 1,
      baseSha: run.baseSha,
      executionRoot,
      executionBranch,
      planRevision: turn.inputSnapshot.planRevision,
      nodeRevision: turn.nodeRevision,
      attempt: turn.attempt,
      inputSnapshot: clone(turn.inputSnapshot),
      resultId: result.resultId,
      resultDigest: digestOf(result),
    };
  }

  mintTurnCaptureCapability(state, turnId) {
    return this.captureMint(this.turnCaptureFacts(state, turnId));
  }

  assertTurnCaptureCurrent(state, facts) {
    const current = this.turnCaptureFacts(state, facts?.turnId);
    if (canonicalJson(current) !== canonicalJson(facts)) {
      fail('stale_turn', 'capture facts changed before artifact acceptance');
    }
    return current;
  }

  async runDir(runId) {
    const root = await canonicalRoot(this.controlRoot);
    return path.join(root, COLLAB_REL, ensureRunId(runId));
  }

  async withCoordinatorAdmission({
    controlRoot = this.controlRoot,
    lock,
  } = {}, callback) {
    if (typeof callback !== 'function') {
      fail('invalid_transaction', 'coordinator admission callback must be a function');
    }
    if (!lock || typeof lock.check !== 'function') {
      fail('collab_admission_busy', 'coordinator admission lock handle is unavailable');
    }
    const root = await canonicalRoot(controlRoot);
    let current;
    try {
      current = await lock.check();
    } catch (error) {
      fail(
        'collab_admission_busy',
        `coordinator admission cannot be verified: ${error?.message || String(error)}`,
        { retryable: true, cause: error },
      );
    }
    if (!current?.ok || !current?.held) {
      fail(
        'collab_admission_busy',
        `coordinator admission was lost before publication: ${
          current?.warning || 'lock ownership is unavailable'
        }`,
        { retryable: true, holder: current?.holder || null },
      );
    }
    return collabAdmissionContext.run({
      root,
      lock,
      verify: () => lock.check(),
    }, callback);
  }

  async withSessionEndAdmission({
    controlRoot = this.controlRoot,
    lock,
  } = {}, callback) {
    if (typeof callback !== 'function') {
      fail('invalid_transaction', 'session-end admission callback must be a function');
    }
    const root = await canonicalRoot(controlRoot);
    await verifySessionEndAdmission(root, lock);
    return collabAdmissionContext.run({
      root,
      lock,
      verify: () => verifySessionEndAdmission(root, lock),
    }, callback);
  }

  async initializeRun(runId, state) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    const dir = path.join(root, COLLAB_REL, id);
    const persistedState = clone(state);
    if (
      persistedState?.run
      && typeof persistedState.run === 'object'
      && !Array.isArray(persistedState.run)
      && !Object.hasOwn(persistedState.run, 'rootIdentity')
    ) {
      persistedState.run.rootIdentity = await readRootIdentity(root);
    }
    return withCollabWriteAdmission(
      root,
      `collab-store-initialize:${id}:${process.pid}`,
      async () => {
        await assertNoSymlinkComponents(
          root,
          COLLAB_REL,
          'collaboration record directory',
        );
        await ensurePrivateDirectory(path.join(root, COLLAB_REL), 'collaboration record directory');
        await ensurePrivateDirectory(dir, `collaboration run ${id}`);

        return withRunLock(root, id, async ({ assertOwned }) => {
          const ledger = path.join(dir, 'ledger.log');
          const boundary = path.join(dir, 'boundary.json');
          let ledgerInfo = null;
          try {
            ledgerInfo = await lstat(ledger);
          } catch (error) {
            if (error?.code !== 'ENOENT') {
              fail('committed_history_corrupt', `cannot inspect collaboration ledger: ${error?.message || String(error)}`);
            }
          }
          if (ledgerInfo && (!ledgerInfo.isFile() || ledgerInfo.nlink !== 1)) {
            fail('committed_history_corrupt', 'collaboration ledger must be a regular file with exactly one link');
          }
          const boundaryExists = await lstat(boundary).then(
            () => true,
            (error) => {
              if (error?.code === 'ENOENT') return false;
              fail('committed_history_corrupt', `cannot inspect committed boundary: ${error?.message || String(error)}`);
            },
          );
          if (ledgerInfo?.size > 0 && !boundaryExists) {
            let handle;
            try {
              handle = await open(ledger, RUN_LOCK_READ_FLAGS);
              const [allBytes, openedInfo] = await Promise.all([
                handle.readFile(),
                handle.stat(),
              ]);
              if (!openedInfo.isFile() || allBytes.length > MAX_REPLAY_BYTES) {
                fail('committed_history_corrupt', 'collaboration ledger is not a bounded regular file');
              }
              const lines = allBytes.toString('utf8').split('\n');
              if (lines.length !== 2 || lines[1] !== '') {
                fail(
                  'committed_history_corrupt',
                  'a ledger without its boundary must contain exactly one complete initialization record',
                );
              }
              let record;
              try {
                record = JSON.parse(lines[0]);
              } catch (error) {
                fail('committed_history_corrupt', `initialization record is invalid JSON: ${error?.message || String(error)}`);
              }
              if (
                !record
                || record.version !== RECORD_VERSION
                || record.runId !== id
                || record.seq !== 1
                || record.kind !== 'run_initialized'
                || record.prevDigest !== ''
                || recordDigest(record) !== record.digest
              ) {
                fail('committed_history_corrupt', 'initialization record failed its identity or digest check');
              }
              await assertOwned();
              await writeBoundary(boundary, makeBoundary({
                runId: id,
                seq: 1,
                offset: allBytes.length,
                headDigest: record.digest,
              }));
            } catch (error) {
              if (error?.code === 'ELOOP') {
                fail('committed_history_corrupt', 'collaboration ledger must not be a symbolic link');
              }
              throw error;
            } finally {
              await handle?.close().catch(() => {});
            }
          }
          if (ledgerInfo?.size > 0) {
            try {
              return await this.#recoverUnlocked(id, { truncateUncommitted: false });
            } catch (error) {
              if (boundaryExists && error?.code !== 'committed_history_corrupt') {
                fail(
                  'committed_history_corrupt',
                  `committed boundary exists but ledger recovery failed: ${error?.message || String(error)}`,
                );
              }
              throw error;
            }
          }
          if (ledgerInfo?.size === 0 && boundaryExists) {
            fail('committed_history_corrupt', 'committed boundary exists but the ledger is empty');
          }
          if (!ledgerInfo && boundaryExists) {
            fail('committed_history_corrupt', 'committed boundary exists but the ledger is missing');
          }

          const record = {
            version: RECORD_VERSION,
            runId: id,
            seq: 1,
            at: nowIso(),
            kind: 'run_initialized',
            data: {
              state: clone(persistedState),
              event: { type: 'run_initialized' },
            },
            prevDigest: '',
          };
          record.digest = recordDigest(record);
          const payload = `${JSON.stringify(record)}\n`;
          await assertOwned();
          const handle = await open(
            ledger,
            ledgerInfo ? fsConstants.O_WRONLY | SAFE_OPEN_FLAGS : 'wx',
            PRIVATE_FILE_MODE,
          );
          try {
            const opened = await handle.stat();
            const current = await lstat(ledger);
            if (
              !current.isFile()
              || !opened.isFile()
              || opened.nlink !== 1
              || opened.size !== 0
              || opened.dev !== current.dev
              || opened.ino !== current.ino
              || (ledgerInfo && (opened.dev !== ledgerInfo.dev || opened.ino !== ledgerInfo.ino))
            ) {
              fail('committed_history_corrupt', 'collaboration ledger changed during initialization');
            }
            await handle.chmod(PRIVATE_FILE_MODE);
            await handle.writeFile(payload, 'utf8');
            await handle.sync();
          } finally {
            await handle.close();
          }
          await assertOwned();
          await syncDirectory(dir);
          await writeBoundary(boundary, makeBoundary({
            runId: id,
            seq: 1,
            offset: Buffer.byteLength(payload),
            headDigest: record.digest,
          }));
          return {
            state: clone(persistedState),
            boundary: await parseBoundary(boundary, id),
            events: [{ seq: 1, at: record.at, type: 'run_initialized' }],
            uncommittedTailBytes: 0,
          };
        });
      },
    );
  }

  async transact(runId, options, updater) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    const lockLifecycle = {
      skipRelease: false,
      admission: null,
      acquireAdmission: () => acquireCollabWriteAdmission(
        root,
        `collab-store-transact:${id}:${process.pid}`,
      ),
    };
    if (this.halted.has(id)) {
      fail('store_halted', `collaboration store for ${id} is halted after an ambiguous history error`);
    }
    try {
      return await withRunLock(root, id, async ({ assertOwned }) => {
        if (this.halted.has(id)) {
          fail('store_halted', `collaboration store for ${id} is halted after an ambiguous history error`);
        }
        let recovered;
        try {
          recovered = await this.#recoverUnlocked(id, { truncateUncommitted: true });
        } catch (error) {
          this.halted.set(id, error);
          throw error;
        }
        const { idempotencyKey = null, requestDigest = null, faultAt = null } = options || {};
        if (idempotencyKey) {
          const existing = recovered.receipts.get(idempotencyKey);
          if (existing) {
            if (existing.requestDigest !== requestDigest) {
              fail('idempotency_conflict', `idempotency key ${idempotencyKey} was reused with a different request`);
            }
            return clone(existing.receipt);
          }
        }

        const nextState = clone(recovered.state);
        const initialAdmission = lockLifecycle.admission;
        if (!initialAdmission) {
          fail('run_lock_publish_failed', `run lock admission is unavailable for ${id}`);
        }
        try {
          await initialAdmission.release();
        } catch (error) {
          lockLifecycle.skipRelease = true;
          throw error;
        }
        lockLifecycle.admission = null;
        let mutation;
        try {
          mutation = await updater(nextState);
        } catch (error) {
          throw error;
        }
        if (!mutation || typeof mutation !== 'object' || mutation.state == null) {
          fail('invalid_transaction', 'transaction updater must return {state, events?, receipt?}');
        }
        await assertOwned();

        const records = [];
        let seq = recovered.boundary.seq;
        let prevDigest = recovered.boundary.headDigest;
        const addRecord = (kind, data) => {
          const record = {
            version: RECORD_VERSION,
            runId: id,
            seq: seq + 1,
            at: nowIso(),
            kind,
            data: clone(data),
            prevDigest,
          };
          record.digest = recordDigest(record);
          seq = record.seq;
          prevDigest = record.digest;
          records.push(record);
        };
        for (const event of mutation.events || []) addRecord('event', event);
        if (mutation.receipt) {
          if (!idempotencyKey) {
            fail('invalid_transaction', 'a persisted receipt requires an idempotencyKey');
          }
          addRecord('receipt', {
            idempotencyKey,
            requestDigest,
            receipt: mutation.receipt,
          });
        }
        addRecord('state_snapshot', { state: mutation.state });

        const ledger = path.join(await this.runDir(id), 'ledger.log');
        const boundaryPath = path.join(await this.runDir(id), 'boundary.json');
        const payload = records.map((record) => `${JSON.stringify(record)}\n`).join('');
        const newOffset = recovered.boundary.offset + Buffer.byteLength(payload);
        const effectiveFault = faultAt || this.faults?.nextFault?.() || null;
        let commitAdmission;
        try {
          commitAdmission = await acquireCollabWriteAdmission(
            root,
            `collab-store-commit:${id}:${process.pid}`,
          );
        } catch (error) {
          if (error?.code === 'collab_admission_busy') {
            lockLifecycle.skipRelease = true;
          }
          throw error;
        }
        lockLifecycle.admission = commitAdmission;

        if (effectiveFault === 'beforeLedgerWrite') {
          fail('ledger_write_failed', 'fault injection stopped the ledger before the append', {
            boundaryCommitted: false,
          });
        }
        const handle = await open(ledger, 'a', PRIVATE_FILE_MODE);
        try {
          await handle.writeFile(payload, 'utf8');
        } catch (error) {
          this.halted.set(id, error);
          await handle.close().catch(() => {});
          fail('ledger_write_failed', `ledger append failed: ${error?.message || String(error)}`, {
            boundaryCommitted: false,
          });
        }

        if (effectiveFault === 'afterAppendBeforeSync') {
          await handle.close().catch(() => {});
          fail('ledger_sync_failed', 'fault injection stopped the transaction before ledger fsync', {
            boundaryCommitted: false,
          });
        }
        try {
          await handle.sync();
        } catch (error) {
          await handle.close().catch(() => {});
          this.halted.set(id, error);
          fail('ledger_sync_failed', `ledger fsync failed: ${error?.message || String(error)}`, {
            boundaryCommitted: false,
          });
        } finally {
          await handle.close().catch(() => {});
        }
        await assertOwned();

        if (effectiveFault === 'afterLedgerSync') {
          fail('boundary_publish_failed', 'fault injection stopped the transaction before boundary publication', {
            boundaryCommitted: false,
          });
        }

        const boundary = makeBoundary({
          runId: id,
          seq,
          offset: newOffset,
          headDigest: prevDigest,
        });
        try {
          await writeBoundary(boundaryPath, boundary);
        } catch (error) {
          this.halted.set(id, error);
          fail('boundary_publish_failed', `committed boundary publication failed: ${error?.message || String(error)}`, {
            boundaryCommitted: false,
          });
        }
        if (effectiveFault === 'beforeLockRelease') {
          lockLifecycle.skipRelease = true;
        }

        if (effectiveFault === 'afterBoundaryBeforeAck') {
          fail('ack_delivery_failed', 'fault injection dropped the acknowledgement after boundary publication', {
            boundaryCommitted: true,
            seq,
          });
        }
        if (mutation.receipt != null) return clone(mutation.receipt);
        if (mutation.result !== undefined) return clone(mutation.result);
        return clone(mutation.state);
      }, lockLifecycle);
    } finally {
      const admission = lockLifecycle.admission;
      lockLifecycle.admission = null;
      if (admission) await admission.release();
    }
  }

  async recover(runId, options = {}) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    if (options?.truncateUncommitted !== true) {
      try {
        return await this.#recoverUnlocked(id, { truncateUncommitted: false });
      } catch (error) {
        this.halted.set(id, error);
        throw error;
      }
    }
    const lockLifecycle = {
      admission: null,
      acquireAdmission: () => acquireCollabWriteAdmission(
        root,
        `collab-store-recover:${id}:${process.pid}`,
      ),
    };
    return await withRunLock(root, id, async ({ assertOwned }) => {
      await assertOwned();
      try {
        return await this.#recoverUnlocked(id, options);
      } catch (error) {
        this.halted.set(id, error);
        throw error;
      }
    }, lockLifecycle);
  }

  async withRunEffect(runId, effect) {
    if (typeof effect !== 'function') {
      fail('invalid_request', 'run effect callback is required');
    }
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    if (this.halted.has(id)) {
      fail('store_halted', `collaboration store for ${id} is halted after an ambiguous history error`);
    }
    return withRunLock(root, id, async ({ assertOwned }) => {
      if (this.halted.has(id)) {
        fail('store_halted', `collaboration store for ${id} is halted after an ambiguous history error`);
      }
      let recovered;
      try {
        recovered = await this.#recoverUnlocked(id, { truncateUncommitted: true });
      } catch (error) {
        this.halted.set(id, error);
        throw error;
      }
      await assertOwned();
      // The callback owns this run's exclusive lock and must not call other
      // store methods. It returns after the external effect has been entered.
      return effect({
        state: clone(recovered.state),
        boundary: clone(recovered.boundary),
        assertOwned,
      });
    });
  }

  async readBoundary(runId) {
    const dir = await this.runDir(runId);
    return parseBoundary(path.join(dir, 'boundary.json'), ensureRunId(runId));
  }

  async readReceipt(runId, idempotencyKey) {
    const recovered = await this.recover(runId);
    const row = recovered.receipts.get(idempotencyKey);
    return row ? clone(row.receipt) : null;
  }

  async persistArtifact(runId, { artifactRef, data }) {
    const id = ensureRunId(runId);
    if (typeof artifactRef !== 'string' || !artifactRef.trim()) {
      fail('invalid_artifact', 'artifactRef is required');
    }
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const dir = path.join(await this.runDir(id), 'artifacts');
    return withCollabWriteAdmission(
      await canonicalRoot(this.controlRoot),
      `collab-store-artifact:${id}:${process.pid}`,
      async () => {
        await ensurePrivateDirectory(dir, `collaboration artifacts ${id}`);
        const target = path.join(dir, digest.slice('sha256:'.length));
        const temp = path.join(dir, `.${digest.slice(7)}.${process.pid}.${randomUUID()}.tmp`);
        const handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await rename(temp, target);
          await chmod(target, PRIVATE_FILE_MODE);
          await syncDirectory(dir);
        } finally {
          await unlink(temp).catch(() => {});
        }
        const persisted = await readFile(target);
        const verified = `sha256:${createHash('sha256').update(persisted).digest('hex')}`;
        if (verified !== digest) {
          fail('artifact_corrupt', `persisted artifact digest mismatch for ${artifactRef}`);
        }
        return {
          artifactRef,
          digest,
          path: target,
          bytes: bytes.length,
        };
      },
    );
  }

  async #recoverUnlocked(runId, { truncateUncommitted = false } = {}) {
    return readCommittedRun(this.controlRoot, runId, { truncateUncommitted });
  }
}

export const verifyCollabPublishAuthorization = async ({
  controlRoot,
  finalize,
} = {}) => {
  if (
    !finalize
    || finalize.version !== 1
    || typeof finalize.runId !== 'string'
    || typeof finalize.finalizeId !== 'string'
    || typeof finalize.candidateId !== 'string'
    || !SHA256_RE.test(String(finalize.authorizationDigest || ''))
    || !SHA256_RE.test(String(finalize.approvalDigest || ''))
    || !SHA256_RE.test(String(finalize.scopeDigest || ''))
    || typeof finalize.marker !== 'string'
  ) {
    fail(
      'durable_authorization_missing',
      'durable collaboration publication authorization is incomplete',
    );
  }
  const root = await canonicalRoot(controlRoot);
  const store = new CollabStore({ controlRoot: root });
  const recovered = await store.recover(finalize.runId);
  const operation = recovered.state.finalize;
  const candidate = (recovered.state.run.candidates || []).find(
    (item) => item.candidateId === finalize.candidateId,
  );
  if (
    !operation
    || operation.runId !== finalize.runId
    || operation.finalizeId !== finalize.finalizeId
    || operation.candidateId !== finalize.candidateId
    || operation.mode !== finalize.mode
    || operation.status !== 'publishing'
    || !operation.publishIntent
  ) {
    fail(
      'durable_authorization_missing',
      'no matching durable publishing intent exists for this finalize',
    );
  }
  const intent = operation.publishIntent;
  if (
    intent.authorizationDigest !== finalize.authorizationDigest
    || digestOf(intent.authorization) !== finalize.authorizationDigest
    || intent.marker !== finalize.marker
    || intent.authorization?.approvalDigest !== finalize.approvalDigest
    || intent.authorization?.scopeDigest !== finalize.scopeDigest
  ) {
    fail(
      'durable_authorization_changed',
      'durable finalize authorization does not match the requested publication',
    );
  }
  if (
    !candidate
    || recovered.state.run.currentCandidateId !== candidate.candidateId
    || !['frozen', 'confirmed'].includes(candidate.status)
    || candidate.evidenceDigest !== operation.evidenceDigest
    || candidate.planRevision !== recovered.state.run.planRevision
    || candidate.scopeDigest !== collabApprovedScopeDigest(recovered.state.run)
    || candidate.approvalDigest !== collabCandidateApprovalDigest(
      finalize.runId,
      candidate,
    )
  ) {
    fail(
      'candidate_changed',
      'current candidate no longer matches the approved publication boundary',
    );
  }
  const confirmation = recovered.state.confirmation;
  if (
    !confirmation
    || confirmation.candidateId !== candidate.candidateId
    || confirmation.evidenceDigest !== candidate.evidenceDigest
    || confirmation.scopeDigest !== candidate.scopeDigest
    || confirmation.approvalDigest !== candidate.approvalDigest
    || confirmation.decision !== 'accept'
  ) {
    fail(
      'confirmation_required',
      'initiator confirmation does not match the durable candidate',
    );
  }
  if (operation.mode === 'worktree') {
    const claimGeneration = await readClaimGeneration(root, candidate.task);
    if (claimGeneration !== intent.authorization?.claimGeneration) {
      fail(
        'stale_claim_generation',
        'claim generation changed after publication authorization',
      );
    }
  }
  return {
    state: recovered.state,
    operation: clone(operation),
    candidate: clone(candidate),
    confirmation: clone(confirmation),
  };
};

export const collabStoreInternals = Object.freeze({
  canonicalJson,
  recordDigest,
  digestOf,
});
