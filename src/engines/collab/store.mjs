import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_LEGACY_WRITER_GUARD_VERSION, readManifestConfig } from '../../config.mjs';
import {
  acquireRepoLock,
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  gitRun,
  nowIso,
  verifyRepoLockHandle,
} from '../../util.mjs';
import { assertConfirmedReview } from './contract.mjs';
import { createCollabTurnCaptureAuthority } from './worktrees.mjs';
import {
  PROCESS_START_TOKEN_VERSION,
  compareProcessStartToken,
  processStartTokenFor,
  readProcessStartToken,
} from './platform.mjs';
import {
  assertWindowsPrivateDirectory,
  ensureWindowsPrivateDirectory,
  isNativeWindows,
} from './windows-security.mjs';

export const COLLAB_REL = '.relay/collab';
export const COLLAB_BINDING_REL = path.join(COLLAB_REL, 'bindings.json');
export const COLLAB_WRITERS_REL = path.join(COLLAB_REL, 'writers.json');
export const COLLAB_SETTLEMENT_INDEX_REL = path.join(COLLAB_REL, 'settlements.json');
const COLLAB_CLAIM_REFRESH_JOURNAL_REL = path.join(
  COLLAB_REL,
  '.claim-refresh-journal',
);
export const COLLAB_BINDING_VERSION = 1;
export const LEGACY_WRITER_GUARD_VERSION = DEFAULT_LEGACY_WRITER_GUARD_VERSION;
const WRITER_INVENTORY_MAX_ATTEMPTS = 3;
const WRITER_INVENTORY_RETRY_BUDGET_MS = 4_000;
const WRITER_INVENTORY_RETRY_BACKOFF_MS = 100;
export const COLLAB_WRITER_REGISTRY_VERSION = 1;
export const COLLAB_SETTLEMENT_INDEX_VERSION = 1;
export const MAX_SETTLEMENT_INDEX_ENTRIES = 256;
export const MAX_ACTIVE_BINDINGS = 256;
export const MAX_BINDING_LEDGER_ENTRIES = 1024;
export const MAX_BINDING_LEDGER_BYTES = 1024 * 1024;
const MAX_SETTLEMENT_INDEX_BYTES = 1024 * 1024;
export const MAX_SETTLEMENT_CENSUS_BYTES =
  MAX_BINDING_LEDGER_BYTES + MAX_SETTLEMENT_INDEX_BYTES;
export const MAX_LEGACY_GUARD_RUNS = 512;
export const MAX_LEGACY_GUARD_BYTES = 16 * 1024 * 1024;
export const MAX_LEGACY_GUARD_MS = 10_000;

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const BOUNDARY_VERSION = 1;
const RECORD_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_REPLAY_BYTES = 64 * 1024 * 1024;
const MAX_REPLAY_RECORDS = 100_000;
const MAX_BOUNDARY_BYTES = 1024 * 1024;
const MAX_AUTHORITY_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CLAIM_REFRESH_JOURNAL_BYTES = MAX_BINDING_LEDGER_BYTES * 2;
const RECOVERY_DIAGNOSTIC_VERSION = 1;
const COORDINATOR_CONTROL_RUN_ID = 'coordinator-control';
const RUN_LOCK_STALE_MS = 120_000;
const RUN_RECLAIMER_VERSION = 2;
const RUN_LOCK_VERSION = 2;
const BINDING_HISTORY_VERSION = 2;
const CLAIM_REFRESH_JOURNAL_VERSION = 1;
const BASE_BINDING_MIGRATION_VERSION = 1;
const BASE_BINDING_MIGRATION_KIND = 'base-era-binding-v1';
const REPOSITORY_IDENTITY_MIGRATION_VERSION = 1;
const REPOSITORY_IDENTITY_MIGRATION_KIND = 'repository-identity-immutable-v3';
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
const validTimestamp = (value) => (
  typeof value === 'string'
  && value.trim() !== ''
  && Number.isFinite(Date.parse(value))
);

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
const collabAdmissionQueues = new Map();
const COLLAB_COORDINATOR_ADMISSION_PREFIX = 'collab-coordinator-admission:';
const COLLAB_SESSION_END_ADMISSION_PREFIX = 'session-end:';

const holderPrefixMatches = (holder, holderPrefix) => (
  !holderPrefix
  || (
    typeof holder === 'string'
    && holder.startsWith(holderPrefix)
    && (
      !holderPrefix.endsWith(':')
      || holder.length > holderPrefix.length
    )
  )
);

const verifyRepositoryAdmission = async (root, lock, {
  label = 'repository',
  holderPrefix = '',
} = {}) => {
  let current;
  try {
    current = await verifyRepoLockHandle(root, lock, { holderPrefix });
  } catch (error) {
    fail(
      'collab_admission_busy',
      `${label} admission cannot be verified: ${error?.message || String(error)}`,
      { retryable: true, cause: error },
    );
  }
  if (
    !current?.ok
    || !current?.held
    || !holderPrefixMatches(current.holder, holderPrefix)
  ) {
    fail(
      'collab_admission_busy',
      `${label} admission was lost before the guarded operation: ${
        current?.warning || 'lock ownership is unavailable'
      }`,
      { retryable: true, holder: current?.holder || null },
    );
  }
  return current;
};

const verifySessionEndAdmission = async (root, lock) => verifyRepositoryAdmission(
  root,
  lock,
  {
    label: 'session-end',
    holderPrefix: COLLAB_SESSION_END_ADMISSION_PREFIX,
  },
);

const verifyAdmission = async (admission, label = 'collaboration write') => {
  if (!admission || typeof admission.verify !== 'function') {
    fail('collab_admission_busy', `${label} admission handle is unavailable`);
  }
  let current;
  try {
    current = await admission.verify();
  } catch (error) {
    fail(
      'collab_admission_busy',
      `${label} admission cannot be verified: ${error?.message || String(error)}`,
      { retryable: true, cause: error },
    );
  }
  if (!current?.ok || !current?.held) {
    fail(
      'collab_admission_busy',
      `${label} admission was lost before the guarded operation: ${
        current?.warning || 'lock ownership is unavailable'
      }`,
      { retryable: true, holder: current?.holder || null },
    );
  }
  return current;
};

const assertCurrentCollabAdmission = async (root, label = 'collaboration write') => {
  const inherited = collabAdmissionContext.getStore();
  if (!inherited || inherited.root !== root || !inherited.lock) {
    fail('collab_admission_busy', `${label} requires verified repository admission`);
  }
  if (typeof inherited.verify === 'function') {
    return verifyAdmission(inherited, label);
  }
  return verifyRepositoryAdmission(root, inherited.lock, { label });
};

const acquireCollabWriteAdmission = async (root, holder) => {
  const inherited = collabAdmissionContext.getStore();
  if (inherited?.root === root && inherited.lock) {
    const verify = typeof inherited.verify === 'function'
      ? inherited.verify
      : () => verifyRepositoryAdmission(root, inherited.lock, {
          label: 'coordinator write',
        });
    const current = await verifyAdmission({ verify }, 'coordinator write');
    return {
      root,
      holder: inherited.lock.holder || current.holder || null,
      reentrant: true,
      check: verify,
      verify,
      release: async () => {},
    };
  }
  let lock;
  try {
    lock = await acquireRepoLock(root, holder, { waitMs: 0 });
  } catch (error) {
    throw error;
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
  const verify = () => {
    if (released) {
      return Promise.resolve({
        ok: false,
        held: false,
        warning: 'collaboration write admission has already been released',
      });
    }
    return verifyRepoLockHandle(root, lock);
  };
  return {
    root,
    holder: lock.holder,
    reentrant: false,
    check: verify,
    verify,
    release: async () => {
      if (released) return;
      let current;
      try {
        current = await verify();
      } catch (error) {
        released = true;
        lock.stopHeartbeat?.();
        fail(
          'collab_admission_busy',
          `collaboration write admission could not be released safely: ${
            error?.message || String(error)
          }`,
          { retryable: true, cause: error },
        );
      }
      if (!current?.ok || !current?.held) {
        released = true;
        lock.stopHeartbeat?.();
        fail(
          'collab_admission_busy',
          `collaboration write admission could not be released safely: ${
            current?.warning || 'lock ownership is unavailable'
          }`,
          { retryable: true, holder: current?.holder || null },
        );
      }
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

const withCollabAdmissionTurn = async (root, callback) => {
  const previous = collabAdmissionQueues.get(root) || Promise.resolve();
  let releaseTurn;
  const currentTurn = new Promise((resolve) => {
    releaseTurn = resolve;
  });
  const tail = previous.catch(() => {}).then(() => currentTurn);
  collabAdmissionQueues.set(root, tail);
  await previous.catch(() => {});
  try {
    return await callback();
  } finally {
    releaseTurn();
    if (collabAdmissionQueues.get(root) === tail) {
      collabAdmissionQueues.delete(root);
    }
  }
};

const withCollabWriteAdmission = async (root, holder, callback) => {
  const write = async () => {
    const admission = await acquireCollabWriteAdmission(root, holder);
    let callbackFailure = null;
    try {
      return await collabAdmissionContext.run({
        root,
        lock: admission,
        verify: admission.verify,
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
  const inherited = collabAdmissionContext.getStore();
  if (inherited?.root === root && inherited.lock) return write();
  return withCollabAdmissionTurn(root, write);
};

const withAdoptedRepoAdmission = async (root, lock, callback) => {
  const verify = () => verifyRepositoryAdmission(root, lock, {
    label: 'repository',
  });
  await verify();
  return collabAdmissionContext.run({ root, lock, verify }, () => callback(verify));
};

const withRepositoryAdmission = async (
  controlRoot,
  lock,
  callback,
  label = 'repository',
  holderPrefix = '',
) => {
  if (typeof callback !== 'function') {
    fail('invalid_transaction', `${label} admission callback must be a function`);
  }
  const root = await canonicalRoot(controlRoot);
  const verify = () => verifyRepositoryAdmission(root, lock, {
    label,
    holderPrefix,
  });
  await verify();
  return collabAdmissionContext.run({ root, lock, verify }, callback);
};

export const withCollabRepositoryAdmission = (
  controlRoot,
  lock,
  callback,
) => withRepositoryAdmission(controlRoot, lock, callback);

const assertPrivateDirectory = async (dir, label) => {
  const info = await lstat(dir).catch((error) => {
    fail('private_directory_unavailable', `${label} is unavailable: ${error?.message || String(error)}`);
  });
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail('private_directory_unsafe', `${label} must be a real directory`);
  }
  if (isNativeWindows()) {
    const verdict = await assertWindowsPrivateDirectory(dir);
    if (!verdict.ok) {
      fail('private_directory_unsafe', `${label}: ${verdict.reason}`);
    }
    return info;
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
  if (isNativeWindows()) {
    const verdict = await ensureWindowsPrivateDirectory(dir);
    if (!verdict.ok) {
      fail('private_directory_unsafe', `${label}: ${verdict.reason}`);
    }
    return assertPrivateDirectory(dir, label);
  }
  const existing = await lstat(dir).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) {
    await mkdir(dir, { mode: PRIVATE_DIR_MODE }).catch((error) => {
      if (error?.code !== 'EEXIST') throw error;
    });
    await chmod(dir, PRIVATE_DIR_MODE);
    await syncDirectory(path.dirname(dir));
    await syncDirectory(dir);
  }
  return assertPrivateDirectory(dir, label);
};

const syncDirectory = async (dir) => {
  // Windows rejects fsync on a directory handle (EPERM); there is no Node-level
  // directory flush there, so the sync step is best-effort POSIX only.
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const fileIdentity = (info) => ({
  dev: info.dev.toString(),
  ino: info.ino.toString(),
});

const sameFileIdentity = (left, right) => (
  left
  && right
  && left.dev === right.dev
  && left.ino === right.ino
);

const readPathFileIdentity = async (target, { allowMultilink = false } = {}) => {
  const info = await lstat(target, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (
    info.isSymbolicLink()
    || !info.isFile()
    || (!allowMultilink && info.nlink !== 1n)
  ) {
    return {
      invalid: true,
      type: info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'multilink' : 'non-file',
    };
  }
  return fileIdentity(info);
};

const quarantineOwnedPath = async ({
  target,
  identity,
  label,
  faults = null,
  assertAdmission = null,
}) => {
  const current = await readPathFileIdentity(target, { allowMultilink: true }).catch((error) => ({
    error: {
      code: error?.code || 'quarantine_inspect_failed',
      message: error?.message || String(error),
    },
  }));
  if (!current) return null;
  await faults?.beforeOwnedPathRemoval?.({
    path: target,
    identity: current,
    expectedIdentity: identity,
    label,
  });
  const preQuarantine = await readPathFileIdentity(target, {
    allowMultilink: true,
  }).catch((error) => ({
    error: {
      code: error?.code || 'quarantine_inspect_failed',
      message: error?.message || String(error),
    },
  }));
  if (!preQuarantine) return null;
  const quarantineDir = path.join(path.dirname(target), '.quarantine');
  try {
    await assertAdmission?.();
    await ensurePrivateDirectory(quarantineDir, 'owned path quarantine');
  } catch (error) {
    return {
      code: 'owned_path_quarantine_failed',
      path: target,
      reason: error?.message || String(error),
      syscallCode: error?.code || null,
    };
  }
  const quarantinePath = path.join(
    quarantineDir,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.quarantine`,
  );
  try {
    await assertAdmission?.();
    await rename(target, quarantinePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return {
      code: 'owned_path_quarantine_failed',
      path: target,
      reason: error?.message || String(error),
      syscallCode: error?.code || null,
    };
  }
  await syncDirectory(quarantineDir);
  const moved = await readPathFileIdentity(quarantinePath, { allowMultilink: true });
  if (
    current.error
    || current.invalid
    || preQuarantine.error
    || preQuarantine.invalid
    || !sameFileIdentity(moved, preQuarantine)
    || !sameFileIdentity(preQuarantine, identity)
  ) {
    await faults?.afterOwnedPathQuarantine?.({
      path: target,
      quarantinedPath: quarantinePath,
      identity: moved,
      expectedIdentity: identity,
      result: 'preserved_foreign_identity',
      label,
    });
    return {
      code: 'owned_path_preserved_foreign_identity',
      path: target,
      quarantinedPath: quarantinePath,
      identity: moved,
      reason: current.error || current.invalid || 'device/inode identity changed',
    };
  }
  await faults?.afterOwnedPathQuarantine?.({
    path: target,
    quarantinedPath: quarantinePath,
    identity: moved,
    expectedIdentity: identity,
    result: 'quarantined',
    label,
  });
  return {
    code: 'owned_path_quarantined',
    path: target,
    quarantinedPath: quarantinePath,
    identity: moved,
  };
};

const cleanupOwnedTemp = async ({
  temp,
  identity,
  label = 'temporary file',
  faults = null,
  assertAdmission = null,
}) => {
  const current = await readPathFileIdentity(temp, { allowMultilink: true }).catch((error) => ({
    error: {
      code: error?.code || 'publication_cleanup_inspect_failed',
      message: error?.message || String(error),
    },
  }));
  if (!current) return null;
  try {
    if (typeof assertAdmission !== 'function') {
      fail(
        'collab_admission_busy',
        `${label} cleanup requires verified repository admission`,
      );
    }
    await assertAdmission();
  } catch (error) {
    return {
      code: 'publication_cleanup_deferred',
      path: temp,
      reason: error?.message || String(error) || 'collaboration write admission is unavailable',
      syscallCode: error?.code || 'collab_admission_busy',
    };
  }
  const identityChanged = Boolean(
    current.error
    || current.invalid
    || !sameFileIdentity(current, identity),
  );
  const quarantined = await quarantineOwnedPath({
    target: temp,
    identity,
    label,
    faults,
    assertAdmission,
  });
  if (quarantined?.syscallCode === 'collab_admission_busy') {
    return {
      code: 'publication_cleanup_deferred',
      path: temp,
      quarantinedPath: quarantined.quarantinedPath || null,
      reason: quarantined.reason || 'repository admission was lost during cleanup',
      syscallCode: quarantined.syscallCode,
    };
  }
  if (identityChanged) {
    return {
      code: 'publication_cleanup_preserved_foreign_file',
      path: temp,
      quarantinedPath: quarantined?.quarantinedPath || null,
      reason: current.error || current.invalid || 'device/inode identity changed',
    };
  }
  if (quarantined && quarantined.code !== 'owned_path_quarantined') {
    return {
      code: quarantined.code,
      path: temp,
      quarantinedPath: quarantined.quarantinedPath || null,
      reason: quarantined.reason || 'safe cleanup quarantine failed',
      syscallCode: quarantined.syscallCode || null,
    };
  }
  return null;
};

const attachCleanupFailures = (error, cleanupFailures) => {
  if (cleanupFailures.length === 0) return error;
  if (error?.cleanupFailures) {
    error.cleanupFailures = [...error.cleanupFailures, ...cleanupFailures];
  } else {
    error.cleanupFailures = cleanupFailures;
  }
  return error;
};

const verifyPublishedIdentity = async (
  target,
  identity,
  label,
  { allowMultilink = false } = {},
) => {
  const current = await readPathFileIdentity(target, { allowMultilink });
  if (!sameFileIdentity(current, identity)) {
    fail(
      'publication_target_replaced',
      `${label} target changed before publication completed`,
      {
        target,
        expectedIdentity: identity,
        actualIdentity: current,
      },
    );
  }
};

const writePrivateFileAtomic = async (
  target,
  content,
  label,
  { assertAdmission = null } = {},
) => {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let handle = null;
  let identity = null;
  let primaryError = null;
  const cleanupFailures = [];
  try {
    await assertAdmission?.();
    handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
    identity = fileIdentity(await handle.stat({ bigint: true }));
    await handle.chmod(PRIVATE_FILE_MODE);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    if (!sameFileIdentity(await readPathFileIdentity(temp), identity)) {
      fail('publication_target_replaced', `${label} temporary file was replaced`);
    }
    await handle.close();
    handle = null;
    await assertAdmission?.();
    await rename(temp, target);
    await verifyPublishedIdentity(target, identity, label);
    await syncDirectory(dir);
  } catch (error) {
    primaryError = error;
    throw error?.code
      ? error
      : fail(
          'filesystem_sync_failed',
          `${label} publication failed: ${error?.message || String(error)}`,
        );
  } finally {
    const closeFailure = await handle?.close().catch((error) => error);
    if (closeFailure) {
      cleanupFailures.push({
        code: 'publication_cleanup_close_failed',
        path: temp,
        reason: closeFailure?.message || String(closeFailure),
      });
    }
    if (identity) {
      const cleanupFailure = await cleanupOwnedTemp({
        temp,
        identity,
        label,
        assertAdmission,
      });
      if (cleanupFailure) cleanupFailures.push(cleanupFailure);
    }
    if (primaryError) {
      attachCleanupFailures(primaryError, cleanupFailures);
    } else if (cleanupFailures.length > 0) {
      throw fail(
        'publication_cleanup_failed',
        `${label} publication cleanup failed`,
        { cleanupFailures },
      );
    }
  }
};

const writeBoundary = async (target, boundary, {
  faults = null,
  assertAdmission = null,
} = {}) => {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let handle = null;
  let identity = null;
  let primaryError = null;
  const cleanupFailures = [];
  try {
    await assertAdmission?.();
    handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
    identity = fileIdentity(await handle.stat({ bigint: true }));
    await handle.chmod(PRIVATE_FILE_MODE);
    await handle.writeFile(`${JSON.stringify(boundary, null, 2)}\n`, 'utf8');
    await handle.sync();
    await faults?.afterBoundaryTempSync?.({ target, temp });
    if (!sameFileIdentity(await readPathFileIdentity(temp), identity)) {
      fail('publication_target_replaced', 'committed boundary temporary file was replaced');
    }
    await handle.close();
    handle = null;
    await assertAdmission?.();
    await rename(temp, target);
    await verifyPublishedIdentity(target, identity, 'committed boundary');
    await syncDirectory(dir);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const closeFailure = await handle?.close().catch((error) => error);
    if (closeFailure) {
      cleanupFailures.push({
        code: 'publication_cleanup_close_failed',
        path: temp,
        reason: closeFailure?.message || String(closeFailure),
      });
    }
    if (identity) {
      const cleanupFailure = await cleanupOwnedTemp({
        temp,
        identity,
        label: 'committed boundary temporary file',
        faults,
        assertAdmission,
      });
      if (cleanupFailure) cleanupFailures.push(cleanupFailure);
    }
    if (primaryError) {
      attachCleanupFailures(primaryError, cleanupFailures);
    } else if (cleanupFailures.length > 0) {
      throw fail(
        'publication_cleanup_failed',
        'committed boundary publication cleanup failed',
        { cleanupFailures },
      );
    }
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
  commitId: randomUUID(),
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
      rootIdentity: state.run.rootIdentity ?? null,
      repositoryIdentity: state.run.repositoryIdentity ?? null,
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
  let priorAuthoritySnapshotHead = null;
  const events = [];
  const receipts = new Map();
  const observeStateAuthority = (nextState, transition = null, priorHead = null) => {
    const next = committedStateAuthority(nextState);
    if (!next) return;
    if (authority == null) {
      authority = next;
      return;
    }
    if (canonicalJson(authority) === canonicalJson(next)) return;
    const fromIdentity = transition?.fromRootIdentity;
    const toIdentity = transition?.toRootIdentity;
    const repositoryMigration = (
      transition?.kind === 'repository_identity_migration'
      && transition.version === REPOSITORY_IDENTITY_MIGRATION_VERSION
      && transition.migration?.version === REPOSITORY_IDENTITY_MIGRATION_VERSION
      && transition.migration?.kind === REPOSITORY_IDENTITY_MIGRATION_KIND
      && transition.migration?.approved === true
      && transition.fromControlRoot === authority.controlRoot
      && transition.toControlRoot === next.controlRoot
      && authority.controlRoot === next.controlRoot
      && authority.runId === next.runId
      && authority.mode === next.mode
      && rootIdentityMatches(transition.fromRootIdentity, authority.rootIdentity)
      && rootIdentityMatches(transition.toRootIdentity, next.rootIdentity)
      && canonicalJson(transition.fromRepositoryIdentity)
        === canonicalJson(authority.repositoryIdentity)
      && canonicalJson(transition.toRepositoryIdentity)
        === canonicalJson(next.repositoryIdentity)
      && transition.fromRepositoryDigest === digestOf(authority.repositoryIdentity)
      && transition.toRepositoryDigest === digestOf(next.repositoryIdentity)
      && transition.fromBoundaryHead === priorHead
      && SHA256_RE.test(String(priorHead || ''))
      && typeof transition.reboundAt === 'string'
      && transition.reboundAt.trim() !== ''
    );
    const validTransition = (
      authority.kind === 'run'
      && next.kind === 'run'
      && transition
      && typeof transition === 'object'
      && transition.fromControlRoot === authority.controlRoot
      && transition.toControlRoot === next.controlRoot
      && authority.runId === next.runId
      && authority.mode === next.mode
      && rootIdentityMatches(fromIdentity, authority.rootIdentity)
      && rootIdentityMatches(toIdentity, next.rootIdentity)
      && rootIdentityMatches(nextState.run?.rootIdentity, toIdentity)
      && (
        repositoryMigration
        || (
          repositoryIdentityMatches(
            authority.repositoryIdentity,
            next.repositoryIdentity,
          )
          && transition.repositoryDigest === digestOf(authority.repositoryIdentity)
          && transition.repositoryDigest === digestOf(next.repositoryIdentity)
          && transition.fromBoundaryHead === priorHead
          && SHA256_RE.test(String(priorHead || ''))
          && typeof transition.reboundAt === 'string'
          && transition.reboundAt.trim() !== ''
        )
      )
    );
    if (!validTransition) {
      fail(
        'committed_history_corrupt',
        'committed ledger changed collaboration run authority',
      );
    }
    authority = next;
  };
  for (const record of records) {
    if (record.kind === 'run_initialized') {
      state = clone(record.data.state);
      observeStateAuthority(state);
      priorAuthoritySnapshotHead = record.digest;
      events.push({ seq: record.seq, at: record.at, ...record.data.event });
    } else if (record.kind === 'event') {
      events.push({ seq: record.seq, at: record.at, ...record.data });
    } else if (record.kind === 'state_snapshot') {
      state = clone(record.data.state);
      observeStateAuthority(
        state,
        record.data.authorityTransition || null,
        priorAuthoritySnapshotHead,
      );
      priorAuthoritySnapshotHead = record.digest;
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

const replayedTransactionState = ({
  runId,
  state,
  boundaryHead,
  records,
}) => reduceRecords([
  {
    version: RECORD_VERSION,
    runId,
    seq: 0,
    at: '',
    kind: 'run_initialized',
    data: {
      state: clone(state),
      event: { type: 'transaction_replay_seed' },
    },
    prevDigest: '',
    digest: boundaryHead,
  },
  ...records,
]).state;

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
      handle.stat({ bigint: true }),
    ]);
    if (!stats.isFile()) {
      fail('run_lock_unsafe', `run-lock state ${lockPath} must be a regular file`);
    }
    return {
      content,
      dev: stats.dev.toString(),
      ino: stats.ino.toString(),
      mtimeMs: Number(stats.mtimeMs),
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
  assertAdmission,
}) => {
  if (typeof assertAdmission !== 'function') {
    fail(
      'collab_admission_busy',
      `${label} publication requires verified repository admission`,
    );
  }
  const temp = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle = null;
  let identity = null;
  let primaryError = null;
  const cleanupFailures = [];
  try {
    await assertAdmission();
    handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
    identity = fileIdentity(await handle.stat({ bigint: true }));
    await handle.chmod(PRIVATE_FILE_MODE);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    if (!sameFileIdentity(await readPathFileIdentity(temp), identity)) {
      fail('publication_target_replaced', `${label} temporary file was replaced`);
    }
    await handle.close();
    handle = null;
    let linkFailure = null;
    try {
      await assertAdmission();
      await link(temp, target);
      await verifyPublishedIdentity(target, identity, label, { allowMultilink: true });
      await syncDirectory(directory);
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
    if (error instanceof CollabStoreError) {
      primaryError = error;
      throw error;
    }
    primaryError = new CollabStoreError(
      failureCode,
      `${label} publication failed: ${error?.message || String(error)}`,
    );
    throw primaryError;
  } finally {
    const closeFailure = await handle?.close().catch((error) => error);
    if (closeFailure) {
      cleanupFailures.push({
        code: 'publication_cleanup_close_failed',
        path: temp,
        reason: closeFailure?.message || String(closeFailure),
      });
    }
    if (identity) {
      const cleanupFailure = await cleanupOwnedTemp({ temp, identity, assertAdmission });
      if (cleanupFailure) cleanupFailures.push(cleanupFailure);
    }
    if (primaryError) {
      attachCleanupFailures(primaryError, cleanupFailures);
    } else if (cleanupFailures.length > 0) {
      throw fail(
        'publication_cleanup_failed',
        `${label} cleanup failed`,
        { cleanupFailures },
      );
    }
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

const validateReclaimerRecord = (record, runId) => (
  record
  && record.version === RUN_RECLAIMER_VERSION
  && record.runId === runId
  && Number.isSafeInteger(record.pid)
  && record.pid > 0
  && typeof record.startToken === 'string'
  && record.startToken.trim() !== ''
  && (
    record.startTokenVersion === 1
    || record.startTokenVersion === PROCESS_START_TOKEN_VERSION
  )
  && typeof record.acquiredAt === 'string'
  && record.acquiredAt.trim() !== ''
  && typeof record.token === 'string'
  && record.token.trim() !== ''
  && record.token === record.generation
);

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
  if (!validateReclaimerRecord(record, runId)) {
    fail(
      'run_recovery_incomplete',
      `collaboration run ${runId} has an invalid reclaimer record at ${reclaimPath}`,
      {
        acquiredAt: typeof record?.acquiredAt === 'string' ? record.acquiredAt : null,
        ownerPid: Number.isSafeInteger(record?.pid) ? record.pid : null,
      },
    );
  }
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

const acquireStaleReclaimer = async (
  reclaimPath,
  runId,
  startToken,
  assertAdmission = null,
) => {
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
    assertAdmission,
  });
  if (!published) return null;
  const identity = await readRunLockIdentity(reclaimPath);
  const record = parseRunLockRecord(identity);
  if (
    !identity
    || !validateReclaimerRecord(record, runId)
    || record.token !== generation
  ) {
    fail(
      'run_reclaimer_publish_conflict',
      `stale-lock reclaimer for ${runId} changed during publication`,
    );
  }
  return {
    generation,
    identity,
    record,
  };
};

const releaseStaleReclaimer = async (
  reclaimPath,
  marker,
  runId,
  faults = null,
  assertAdmission = null,
) => {
  const current = await readRunLockIdentity(reclaimPath);
  if (!current) return;
  const record = parseRunLockRecord(current);
  if (
    !validateReclaimerRecord(record, runId)
    || record.token !== marker.generation
    || !sameRunLockIdentity(current, marker.identity)
  ) {
    fail(
      'run_reclaimer_release_conflict',
      `stale-lock reclaimer for ${runId} changed before release`,
      {
        reclaimPath,
        expectedIdentity: {
          dev: marker.identity.dev,
          ino: marker.identity.ino,
          content: marker.identity.content,
        },
        actualIdentity: current
          ? {
              dev: current.dev,
              ino: current.ino,
              content: current.content,
            }
          : null,
      },
    );
  }
  const quarantined = await quarantineOwnedPath({
    target: reclaimPath,
    identity: {
      dev: current.dev,
      ino: current.ino,
    },
    label: `stale-lock reclaimer for ${runId}`,
    faults,
    assertAdmission,
  });
  if (!quarantined) return;
  if (
    quarantined.code !== 'owned_path_quarantined'
    || !sameFileIdentity(quarantined.identity, {
      dev: marker.identity.dev,
      ino: marker.identity.ino,
    })
  ) {
    fail(
      'run_reclaimer_release_conflict',
      `stale-lock reclaimer for ${runId} changed during release`,
      {
        reclaimPath,
        quarantinedPath: quarantined.quarantinedPath || null,
        reason: quarantined.reason || 'identity changed during quarantine',
      },
    );
  }
};

const recoverInterruptedReclaimer = async ({
  reclaimPath,
  identity,
  runId,
  startToken,
  faults = null,
  assertAdmission = null,
}) => {
  const record = parseRunLockRecord(identity);
  const markerIdentity = createHash('sha256')
    .update(`${identity.dev}\0${identity.ino}\0${canonicalJson(record)}`)
    .digest('hex')
    .slice(0, 24);
  const cleanupPath = `${reclaimPath}.cleanup-${markerIdentity}`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cleanupIdentity = await readRunLockIdentity(cleanupPath);
    if (!cleanupIdentity) break;
    const cleanupOwnerState = await assertReclaimerProgress(
      cleanupIdentity,
      runId,
      cleanupPath,
    );
    if (cleanupOwnerState !== 'dead' && cleanupOwnerState !== 'reused') {
      return false;
    }
    const currentCleanup = await readRunLockIdentity(cleanupPath);
    if (!sameRunLockIdentity(cleanupIdentity, currentCleanup)) continue;
    const clearedCleanup = await quarantineOwnedPath({
      target: cleanupPath,
      identity: {
        dev: cleanupIdentity.dev,
        ino: cleanupIdentity.ino,
      },
      label: `interrupted cleanup marker for ${runId}`,
      faults,
      assertAdmission,
    });
    if (
      !clearedCleanup
      || clearedCleanup.code !== 'owned_path_quarantined'
    ) {
      fail(
        'run_recovery_incomplete',
        `cannot safely quarantine the interrupted cleanup marker for ${runId}`,
        {
          cleanupPath,
          quarantinedPath: clearedCleanup?.quarantinedPath || null,
        },
      );
    }
  }
  if (await readRunLockIdentity(cleanupPath)) return false;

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
    assertAdmission,
  });
  if (!published) return false;
  const cleanupMarker = {
    generation,
    identity: await readRunLockIdentity(cleanupPath),
    record: null,
  };
  cleanupMarker.record = parseRunLockRecord(cleanupMarker.identity);
  if (
    !cleanupMarker.identity
    || !validateReclaimerRecord(cleanupMarker.record, runId)
    || cleanupMarker.record.token !== generation
  ) {
    fail(
      'run_reclaimer_publish_conflict',
      `interrupted cleanup reclaimer for ${runId} changed during publication`,
    );
  }
  await faults?.afterInterruptedReclaimerAcquire?.({
    cleanupPath,
    generation,
    runId,
  });
  try {
    const current = await readRunLockIdentity(reclaimPath);
    if (!sameRunLockIdentity(identity, current)) return false;
    const cleared = await quarantineOwnedPath({
      target: reclaimPath,
      identity: {
        dev: identity.dev,
        ino: identity.ino,
      },
      label: `interrupted stale-lock reclaimer for ${runId}`,
      faults,
      assertAdmission,
    });
    if (!cleared || cleared.code !== 'owned_path_quarantined') {
      fail(
        'run_recovery_incomplete',
        `cannot safely quarantine the interrupted stale-lock reclaimer for ${runId}`,
        {
          reclaimPath,
          quarantinedPath: cleared?.quarantinedPath || null,
        },
      );
    }
    return true;
  } finally {
    await releaseStaleReclaimer(
      cleanupPath,
      cleanupMarker,
      runId,
      faults,
      assertAdmission,
    );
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
    const verify = () => verifyAdmission(admission, label);
    try {
      await verify();
      return await operation(verify);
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
    await withMutationAdmission('run-lock-directory', async (verify) => {
      await assertNoSymlinkComponents(root, COLLAB_REL, '协作记录目录');
      await verify();
      await ensurePrivateDirectory(collabDir, 'collaboration record directory');
      await verify();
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
        const recovered = await withMutationAdmission('run-reclaimer-recovery', async (verify) => {
          const current = await readRunLockIdentity(reclaimPath);
          if (!sameRunLockIdentity(observedReclaim, current)) return false;
          const currentState = await assertReclaimerProgress(current, runId, reclaimPath);
          if (currentState !== 'dead' && currentState !== 'reused') return false;
          return recoverInterruptedReclaimer({
            reclaimPath,
            identity: current,
            runId,
            startToken: processStartToken,
            faults: lifecycle?.faults || null,
            assertAdmission: verify,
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
        assertAdmission: () => verifyAdmission(
          runLockLifecycle.admission,
          'run lock publish',
        ),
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
      const reclaimed = await withMutationAdmission('run-lock-reclaim', async (verify) => {
        const current = await readRunLockIdentity(lockPath);
        if (!sameRunLockIdentity(observed, current)) return null;
        const currentOwnerState = await runLockOwnerState(parseRunLockRecord(current));
        if (currentOwnerState !== 'dead' && currentOwnerState !== 'reused') return null;
        const reclaimMarker = await acquireStaleReclaimer(
          reclaimPath,
          runId,
          processStartToken,
          verify,
        );
        if (!reclaimMarker) return false;
        try {
          const final = await readRunLockIdentity(lockPath);
          if (!sameRunLockIdentity(current, final)) return false;
          const cleared = await quarantineOwnedPath({
            target: lockPath,
            identity: {
              dev: current.dev,
              ino: current.ino,
            },
            label: `stale run lock for ${runId}`,
            faults: lifecycle?.faults || null,
            assertAdmission: verify,
          });
          if (!cleared || cleared.code !== 'owned_path_quarantined') {
            fail(
              'run_lock_reclaim_failed',
              `cannot safely quarantine the stale lock for ${runId}`,
              {
                lockPath,
                quarantinedPath: cleared?.quarantinedPath || null,
              },
            );
          }
          return true;
        } finally {
          await releaseStaleReclaimer(
            reclaimPath,
            reclaimMarker,
            runId,
            lifecycle?.faults || null,
            verify,
          );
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
    let recoveryDiagnostic = null;
    let recoveryDiagnosticReadFailure = null;
    try {
      recoveryDiagnostic = await readRecoveryDiagnostic(root, runId);
    } catch (error) {
      recoveryDiagnosticReadFailure = {
        code: error?.code || 'recovery_diagnostic_read_failed',
        message: error?.message || String(error),
      };
    }
    if (reclaimPending) {
      fail(
        'run_recovery_incomplete',
        `collaboration run ${runId} still has an unfinished stale-lock recovery at ${reclaimPath}`,
        {
          recoveryDiagnostic,
          recoveryDiagnosticReadFailure,
        },
      );
    }
    fail('run_busy', `collaboration run ${runId} is busy`, {
      recoveryDiagnostic,
      recoveryDiagnosticReadFailure,
    });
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
    let admissionReleaseFailure = null;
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
        if (current) {
          if (!sameRunLockIdentity(ownedIdentity, current)) {
            fail(
              'run_lock_release_conflict',
              `collaboration run ${runId} lock identity changed before release`,
            );
          }
          const quarantined = await quarantineOwnedPath({
            target: lockPath,
            identity: {
              dev: ownedIdentity.dev,
              ino: ownedIdentity.ino,
            },
            label: `run lock for ${runId}`,
            faults: lifecycle?.faults || null,
            assertAdmission: () => verifyAdmission(
              runLockLifecycle.admission,
              'run lock release',
            ),
          });
          if (quarantined && quarantined.code !== 'owned_path_quarantined') {
            fail(
              quarantined.code || 'run_lock_release_failed',
              `collaboration run ${runId} lock could not be safely released: ${quarantined.reason || quarantined.code}`,
            );
          }
        }
      }
    } catch (error) {
      const releaseFailure = {
        code: 'run_lock_release_failed',
        causeCode: error?.code || 'run_lock_release_failed',
        message: `cannot release collaboration run ${runId} lock: ${error?.message || String(error)}`,
      };
      try {
        await recordRecoveryDiagnostic({
          root,
          runId,
          ...releaseFailure,
          assertAdmission: () => verifyAdmission(
            runLockLifecycle.admission,
            'collaboration recovery diagnostic',
          ),
        });
      } catch (diagnosticError) {
        fail(
          'run_lock_release_diagnostic_failed',
          `${releaseFailure.message}; recovery diagnostic persistence also failed: ${diagnosticError?.message || String(diagnosticError)}`,
          {
            releaseFailure,
            diagnosticFailure: {
              code: diagnosticError?.code || 'recovery_diagnostic_write_failed',
              message: diagnosticError?.message || String(diagnosticError),
            },
          },
        );
      }
    } finally {
      if (runLockLifecycle.admission) {
        const admission = runLockLifecycle.admission;
        runLockLifecycle.admission = null;
        try {
          await admission.release();
        } catch (error) {
          admissionReleaseFailure = error;
        }
      }
    }
    for (const cleanupFailure of [
      cleanupAdmissionFailure,
      admissionReleaseFailure,
    ]) {
      if (!cleanupFailure) continue;
      if (
        callbackFailure
        && typeof callbackFailure === 'object'
        && typeof cleanupFailure === 'object'
        && cleanupFailure.cause == null
      ) {
        cleanupFailure.cause = callbackFailure;
      }
      throw cleanupFailure;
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
  if (
    Object.hasOwn(record, 'generation')
    && (!Number.isSafeInteger(record.generation) || record.generation < 1)
  ) {
    return false;
  }
  if (
    record.schemaVersion != null
    && (!Number.isSafeInteger(record.schemaVersion) || record.schemaVersion < 2)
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

const bindingAuthorityViolation = ({
  binding,
  runState,
  controlRoot,
  expectedStatus,
  checkPublishedDigest = true,
}) => {
  const run = runState?.run;
  const intent = runState?.rootBindingIntent;
  if (
    !binding
    || !run
    || !intent
    || binding.status !== expectedStatus
    || binding.runId !== run.runId
    || binding.mode !== run.mode
    || binding.mode !== intent.mode
    || binding.task !== (run.mode === 'worktree' ? run.task || null : null)
    || binding.task !== intent.task
    || binding.bindingId !== intent.bindingId
    || binding.generation !== intent.generation
    || binding.controlRoot !== controlRoot
    || binding.initiatorId !== (run.initiatorId || run.initiator?.id || null)
    || !validTimestamp(binding.createdAt)
  ) {
    return 'durable identity fields do not match the run or binding intent';
  }
  if (
    expectedStatus === 'active'
      ? binding.settledAt !== null || binding.settleReason !== null
      : !validTimestamp(binding.settledAt)
  ) {
    return 'binding settlement fields are inconsistent with its status';
  }
  if (
    binding.migration != null
    && canonicalJson(binding.migration) !== canonicalJson(intent.migration)
  ) {
    return 'binding migration evidence does not match its durable intent';
  }
  if (binding.mode === 'worktree') {
    if (
      !path.isAbsolute(String(binding.executionRoot || ''))
      || typeof binding.executionBranch !== 'string'
      || binding.executionBranch.trim() === ''
      || !/^[a-f0-9]{40,64}$/.test(String(binding.baseSha || ''))
      || !/^claim:[a-f0-9]{64}$/.test(String(binding.claimGeneration || ''))
      || (
        typeof run.executionRoot === 'string'
        && binding.executionRoot !== path.resolve(run.executionRoot)
      )
      || (
        typeof (run.executionBranch || run.branch) === 'string'
        && binding.executionBranch !== (run.executionBranch || run.branch)
      )
      || (
        typeof run.baseSha === 'string'
        && binding.baseSha !== run.baseSha
      )
    ) {
      return 'worktree binding evidence does not match the durable run';
    }
  }

  const history = rootBindingHistoryFor(runState);
  const published = history.findLast((entry) => (
    ['published', 'refreshed'].includes(entry.status)
  ));
  const publicationRecord = {
    ...binding,
    status: 'active',
    settledAt: null,
    settleReason: null,
  };
  if (
    checkPublishedDigest
    && (
      !published
      || published.bindingId !== binding.bindingId
      || published.generation !== binding.generation
      || published.recordDigest !== digestOf(publicationRecord)
    )
  ) {
    return 'active binding record does not match its published digest';
  }
  if (expectedStatus === 'settled') {
    const settledHistory = history.findLast((entry) => entry.status === 'settled');
    if (
      !settledHistory
      || settledHistory.bindingId !== binding.bindingId
      || settledHistory.generation !== binding.generation
      || settledHistory.recordDigest !== digestOf(binding)
    ) {
      return 'settled binding record does not match its terminal digest';
    }
  }
  return null;
};

const validRootBindingIntent = (intent, { runId, mode, task = null } = {}) => (
  intent
  && typeof intent === 'object'
  && !Array.isArray(intent)
  && intent.version === 1
  && intent.runId === runId
  && intent.mode === mode
  && intent.task === task
  && /^binding-[a-f0-9-]{36}$/.test(String(intent.bindingId || ''))
  && Number.isSafeInteger(intent.generation)
  && intent.generation > 0
  && [
    'not_armed',
    'armed',
    'published',
    'refreshed',
    'settled',
    'absent',
  ].includes(intent.status)
  && typeof intent.createdAt === 'string'
  && intent.createdAt.trim() !== ''
);

const rootBindingHistoryFor = (state) => (
  Array.isArray(state?.rootBindingHistory) ? state.rootBindingHistory : []
);

const bindingHistoryDigestCore = (entry) => ({
  version: entry.version,
  bindingId: entry.bindingId,
  generation: entry.generation,
  status: entry.status,
  recordDigest: entry.recordDigest,
  at: entry.at,
  prevDigest: entry.prevDigest,
});

const legalBindingHistoryTransition = (from, to) => (
  from === null
    ? ['armed', 'published', 'absent'].includes(to)
    : (
        (from === 'armed' && to === 'published')
        || (from === 'published' && ['refreshed', 'settled'].includes(to))
        || (from === 'refreshed' && ['refreshed', 'settled'].includes(to))
      )
);

const normalizeRootBindingHistory = (state) => {
  const history = rootBindingHistoryFor(state);
  let prevDigest = '';
  const normalized = history.map((entry, index) => {
    if (
      !entry
      || typeof entry !== 'object'
      || Array.isArray(entry)
      || !Number.isSafeInteger(entry.version)
      || ![1, BINDING_HISTORY_VERSION].includes(entry.version)
      || typeof entry.bindingId !== 'string'
      || !Number.isSafeInteger(entry.generation)
      || entry.generation < 1
      || (
        entry.recordDigest !== null
        && !SHA256_RE.test(String(entry.recordDigest || ''))
      )
      || typeof entry.at !== 'string'
      || entry.at.trim() === ''
    ) {
      fail('binding_history_corrupt', `binding history entry ${index + 1} has an invalid shape`);
    }
    if (
      entry.version === BINDING_HISTORY_VERSION
      && (
        entry.prevDigest !== prevDigest
        || entry.digest !== digestOf(bindingHistoryDigestCore(entry))
      )
    ) {
      fail('binding_history_corrupt', `binding history entry ${index + 1} failed its digest chain`);
    }
    const next = {
      ...entry,
      version: BINDING_HISTORY_VERSION,
      prevDigest,
    };
    next.digest = digestOf(bindingHistoryDigestCore(next));
    prevDigest = next.digest;
    return next;
  });
  state.rootBindingHistory = normalized;
  return normalized;
};

const validateRootBindingState = (state, {
  allowLegacy = true,
  pendingStatus = null,
} = {}) => {
  const run = state?.run;
  const hasIntent = Object.hasOwn(state || {}, 'rootBindingIntent');
  const hasHistory = Object.hasOwn(state || {}, 'rootBindingHistory');
  if (!hasIntent && !hasHistory && allowLegacy) return { legacy: true };
  if (
    !hasIntent
    || !hasHistory
    || !['worktree', 'result'].includes(run?.mode)
  ) {
    fail('binding_history_corrupt', 'collaboration binding state is structurally incomplete');
  }
  const intent = state.rootBindingIntent;
  if (!validRootBindingIntent(intent, {
    runId: run.runId,
    mode: run.mode,
    task: run.mode === 'worktree' ? run.task || null : null,
  })) {
    fail('binding_history_corrupt', 'collaboration binding intent has an invalid shape');
  }
  const history = normalizeRootBindingHistory(state);
  let previousStatus = null;
  for (const [index, entry] of history.entries()) {
    if (
      entry.bindingId !== intent.bindingId
      || entry.generation !== intent.generation
    ) {
      fail('binding_history_corrupt', `binding history entry ${index + 1} changed the intent identity`);
    }
    if (!legalBindingHistoryTransition(previousStatus, entry.status)) {
      fail(
        'binding_history_corrupt',
        `binding history entry ${index + 1} has an illegal ${previousStatus} -> ${entry.status} transition`,
      );
    }
    if (
      ['published', 'refreshed', 'settled'].includes(entry.status)
      && !SHA256_RE.test(String(entry.recordDigest || ''))
    ) {
      fail('binding_history_corrupt', `binding history entry ${index + 1} has no record digest`);
    }
    previousStatus = entry.status;
  }
  if (history.length === 0) {
    if (pendingStatus == null && intent.status !== 'not_armed') {
      fail('binding_history_corrupt', 'binding intent has no history for its current status');
    }
  } else if (pendingStatus == null && history.at(-1).status !== intent.status) {
    fail(
      'binding_history_corrupt',
      `binding intent status ${intent.status} does not match its latest history`,
    );
  } else if (pendingStatus != null && !legalBindingHistoryTransition(
    history.at(-1).status,
    pendingStatus,
  )) {
    fail(
      'binding_history_corrupt',
      `binding pending status ${pendingStatus} is not legal after ${history.at(-1).status}`,
    );
  }
  return { legacy: false };
};

const appendRootBindingHistory = (state, {
  bindingId,
  generation,
  status,
  recordDigest = null,
  at = nowIso(),
}) => {
  validateRootBindingState(state, { allowLegacy: false, pendingStatus: status });
  const history = normalizeRootBindingHistory(state);
  const prior = history.at(-1) || null;
  if (
    prior
    && (
      prior.bindingId !== bindingId
      || prior.generation !== generation
    )
  ) {
    fail('binding_history_corrupt', 'collaboration root binding history changed identity');
  }
  if (!legalBindingHistoryTransition(prior?.status || null, status)) {
    fail(
      'binding_history_corrupt',
      `illegal binding history transition ${prior?.status || 'none'} -> ${status}`,
    );
  }
  const entry = {
    version: BINDING_HISTORY_VERSION,
    bindingId,
    generation,
    status,
    recordDigest,
    at,
    prevDigest: prior?.digest || '',
  };
  entry.digest = digestOf(bindingHistoryDigestCore(entry));
  state.rootBindingHistory = [...history, entry];
  return entry;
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

const repositoryIdentityLocation = async (root) => {
  const topLevel = await gitRun(root, 'rev-parse', '--show-toplevel');
  if (!topLevel.ok || !topLevel.stdout.trim()) return null;
  const topLevelReal = await realpath(topLevel.stdout.trim()).catch(() => null);
  if (!topLevelReal || topLevelReal !== root) return null;
  const commonDirResult = await gitRun(root, 'rev-parse', '--git-common-dir');
  if (!commonDirResult.ok || !commonDirResult.stdout.trim()) return null;
  const commonDir = await realpath(path.resolve(
    root,
    commonDirResult.stdout.trim(),
  )).catch(() => null);
  if (!commonDir) return null;
  return {
    commonDir,
    instancePath: path.join(commonDir, 'relay-mcp-repository-identity.json'),
  };
};

const readRepositoryIdentityInstance = async (instancePath) => {
  let lastError = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let raw;
    try {
      raw = await readFile(instancePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      lastError = error;
    }
    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);
        if (
          parsed
          && parsed.version === 1
          && /^[a-f0-9-]{36}$/.test(String(parsed.instanceId || ''))
          && typeof parsed.createdAt === 'string'
          && parsed.createdAt.trim() !== ''
        ) {
          return parsed;
        }
        lastError = new Error('repository instance identity has an invalid shape');
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 5 + Math.min(attempt, 20)));
  }
  fail(
    'repository_identity_corrupt',
    `repository instance identity is unreadable: ${lastError?.message || String(lastError)}`,
  );
};

const completeRepositoryIdentity = async (root, instance) => {
  const roots = await gitRun(root, 'rev-list', '--max-parents=0', 'HEAD');
  if (!roots.ok) return null;
  const rootCommits = [...new Set(
    roots.stdout
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter(Boolean),
  )].sort();
  if (
    rootCommits.length === 0
    || rootCommits.some((commit) => !/^[a-f0-9]{40,64}$/.test(commit))
  ) {
    return null;
  }
  const objectFormat = await gitRun(root, 'rev-parse', '--show-object-format');
  if (!objectFormat.ok || !objectFormat.stdout.trim()) return null;
  return {
    version: 3,
    cloneInstanceId: instance.instanceId,
    commonDirIdentity: digestOf({
      cloneInstanceId: instance.instanceId,
      objectFormat: objectFormat.stdout.trim(),
    }),
    rootCommits,
  };
};

const readRepositoryIdentity = async (root) => {
  const location = await repositoryIdentityLocation(root);
  if (!location) return null;
  const instance = await readRepositoryIdentityInstance(location.instancePath);
  if (!instance) return null;
  return completeRepositoryIdentity(root, instance);
};

const ensureRepositoryIdentity = async (root, assertAdmission) => {
  if (typeof assertAdmission !== 'function') {
    fail(
      'collab_admission_busy',
      'repository instance identity publication requires verified repository admission',
    );
  }
  await assertAdmission();
  const location = await repositoryIdentityLocation(root);
  if (!location) return null;
  let instance = await readRepositoryIdentityInstance(location.instancePath);
  if (!instance) {
    const candidate = {
      version: 1,
      instanceId: randomUUID(),
      createdAt: nowIso(),
    };
    await publishPrivateExclusiveRecord({
      directory: location.commonDir,
      target: location.instancePath,
      content: `${JSON.stringify(candidate, null, 2)}\n`,
      failureCode: 'repository_identity_unavailable',
      label: 'repository instance identity',
      assertAdmission,
    });
    instance = await readRepositoryIdentityInstance(location.instancePath);
  }
  if (!instance) {
    fail('repository_identity_unavailable', 'repository instance identity was not persisted');
  }
  return completeRepositoryIdentity(root, instance);
};

const readRepositoryHeadEvidence = async (root) => {
  const [headRef, head, refs, objectFormat] = await Promise.all([
    gitRun(root, 'symbolic-ref', '-q', '--short', 'HEAD'),
    gitRun(root, 'rev-parse', 'HEAD'),
    gitRun(root, 'for-each-ref', '--format=%(refname) %(objectname)'),
    gitRun(root, 'rev-parse', '--show-object-format'),
  ]);
  if (
    !head.ok
    || !/^[a-f0-9]{40,64}$/.test(head.stdout.trim())
    || !refs.ok
    || refs.stdout.length > 4 * 1024 * 1024
    || !objectFormat.ok
    || !objectFormat.stdout.trim()
  ) {
    fail('repository_head_evidence_unavailable', 'current repository HEAD/ref evidence is unavailable');
  }
  return {
    version: 1,
    headRef: headRef.ok && headRef.stdout.trim()
      ? headRef.stdout.trim()
      : 'detached',
    headCommit: head.stdout.trim(),
    objectFormat: objectFormat.stdout.trim(),
    refsDigest: digestOf({
      refs: refs.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .sort(),
    }),
  };
};

export const readRepositoryBindingEvidence = async (controlRoot) => {
  const root = await canonicalRoot(controlRoot);
  const [identity, headEvidence] = await Promise.all([
    readRepositoryIdentity(root),
    readRepositoryHeadEvidence(root),
  ]);
  if (!identity) {
    fail('repository_identity_unavailable', 'current repository instance identity is unavailable');
  }
  return {
    identity: clone(identity),
    identityDigest: digestOf(identity),
    headEvidence: clone(headEvidence),
    headDigest: digestOf(headEvidence),
  };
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

const validRepositoryRootCommits = (value) => (
  Array.isArray(value)
  && value.length > 0
  && value.every((commit) => /^[a-f0-9]{40,64}$/.test(String(commit || '')))
);

const repositoryIdentityShape = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && (
    (
      value.version === 3
      && /^[a-f0-9-]{36}$/.test(String(value.cloneInstanceId || ''))
      && SHA256_RE.test(String(value.commonDirIdentity || ''))
      && validRepositoryRootCommits(value.rootCommits)
    )
    || (
      value.version === 2
      && /^[a-f0-9-]{36}$/.test(String(value.cloneInstanceId || ''))
      && SHA256_RE.test(String(value.commonDirIdentity || ''))
      && validRepositoryRootCommits(value.rootCommits)
    )
    || (
      value.version === 1
      && validRepositoryRootCommits(value.rootCommits)
    )
  )
);

const repositoryIdentityStableCore = (value) => {
  if (value?.version === 3 || value?.version === 2) {
    return {
      version: value.version,
      cloneInstanceId: value.cloneInstanceId,
      commonDirIdentity: value.commonDirIdentity,
      rootCommits: [...value.rootCommits],
    };
  }
  if (value?.version === 1) {
    return {
      version: 1,
      rootCommits: [...value.rootCommits],
    };
  }
  return null;
};

const repositoryIdentityMatches = (recorded, current) => {
  if (
    !repositoryIdentityShape(recorded)
    || !repositoryIdentityShape(current)
    || recorded.version !== current.version
  ) {
    return false;
  }
  const recordedCore = repositoryIdentityStableCore(recorded);
  const currentCore = repositoryIdentityStableCore(current);
  return recordedCore !== null
    && currentCore !== null
    && canonicalJson(recordedCore) === canonicalJson(currentCore);
};

const repositoryIdentityMigrationFor = (recorded, current, boundaryHead) => {
  if (
    !repositoryIdentityShape(recorded)
    || current?.version !== 3
    || !repositoryIdentityShape(current)
  ) {
    return null;
  }
  if (repositoryIdentityMatches(recorded, current)) return null;
  if (recorded.version === 3) return null;
  if (
    recorded.version === 2
    && recorded.cloneInstanceId !== current.cloneInstanceId
  ) {
    return null;
  }
  if (
    canonicalJson([...recorded.rootCommits].sort())
    !== canonicalJson([...current.rootCommits].sort())
  ) {
    return null;
  }
  return {
    version: REPOSITORY_IDENTITY_MIGRATION_VERSION,
    kind: REPOSITORY_IDENTITY_MIGRATION_KIND,
    approved: true,
    fromVersion: recorded.version,
    rootCommitsDigest: digestOf([...current.rootCommits].sort()),
    transition: {
      version: 1,
      kind: 'repository_identity_migration',
      fromControlRoot: null,
      toControlRoot: null,
      fromRootIdentity: null,
      toRootIdentity: null,
      fromRepositoryIdentity: clone(recorded),
      fromRepositoryDigest: digestOf(recorded),
      toRepositoryIdentity: clone(current),
      toRepositoryDigest: digestOf(current),
      fromBoundaryHead: boundaryHead,
      migration: {
        version: REPOSITORY_IDENTITY_MIGRATION_VERSION,
        kind: REPOSITORY_IDENTITY_MIGRATION_KIND,
        approved: true,
        fromVersion: recorded.version,
        rootCommitsDigest: digestOf([...current.rootCommits].sort()),
      },
      reboundAt: nowIso(),
    },
  };
};

const classifyDurableRunState = async ({
  state,
  runId,
  root,
  currentRootIdentity,
  allowRootIdentityRebind = false,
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
  const rootIdentityMismatch = (
    run.rootIdentity != null
    && !rootIdentityMatches(run.rootIdentity, currentRootIdentity)
  );
  if (rootIdentityMismatch && !allowRootIdentityRebind) {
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
    rootIdentityMismatch,
  };
};

const createLegacyGuardBudget = () => {
  const startedAt = Date.now();
  let runs = 0;
  let bytes = 0;
  const failBacklog = (resource, limit, used) => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    fail(
      'legacy_guard_backlog',
      `legacy writer guard ${resource} budget exceeded: ${used} > ${limit}`,
      {
        resource,
        limit,
        used,
        runs,
        bytes,
        elapsedMs,
      },
    );
  };
  const checkTime = () => {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    if (elapsedMs > MAX_LEGACY_GUARD_MS) {
      failBacklog('elapsed_ms', MAX_LEGACY_GUARD_MS, elapsedMs);
    }
  };
  return {
    checkTime,
    consumeRun() {
      runs += 1;
      if (runs > MAX_LEGACY_GUARD_RUNS) {
        failBacklog('runs', MAX_LEGACY_GUARD_RUNS, runs);
      }
      checkTime();
    },
    assertCanRead(byteLength) {
      checkTime();
      if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
        fail('committed_history_corrupt', 'collaboration run reported an invalid byte length');
      }
      if (bytes + byteLength > MAX_LEGACY_GUARD_BYTES) {
        failBacklog('bytes', MAX_LEGACY_GUARD_BYTES, bytes + byteLength);
      }
    },
    consumeBytes(byteLength) {
      bytes += byteLength;
      if (bytes > MAX_LEGACY_GUARD_BYTES) {
        failBacklog('bytes', MAX_LEGACY_GUARD_BYTES, bytes);
      }
      checkTime();
    },
  };
};

const readStableRunFile = async (target, {
  label,
  maxBytes,
  readBytes = null,
  budget = null,
  missingCode = 'committed_history_corrupt',
  missingMessage = `${label} is missing`,
} = {}) => {
  if (readBytes != null && (!Number.isSafeInteger(readBytes) || readBytes < 1)) {
    fail('committed_history_corrupt', `${label} requested an invalid byte prefix`);
  }
  let observed;
  try {
    observed = await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') fail(missingCode, missingMessage);
    fail('committed_history_corrupt', `cannot inspect ${label}: ${error?.message || String(error)}`);
  }
  if (observed.isSymbolicLink() || !observed.isFile() || observed.nlink !== 1n) {
    fail('committed_history_corrupt', `${label} must be a regular file with exactly one link`);
  }
  if (readBytes != null && observed.size < BigInt(readBytes)) {
    fail('committed_history_corrupt', `${label} is shorter than the committed boundary`);
  }
  if (Number.isSafeInteger(maxBytes) && observed.size > BigInt(maxBytes)) {
    fail('replay_limit_exceeded', `${label} exceeds the ${maxBytes}-byte read limit`);
  }
  const expectedReadBytes = readBytes == null
    ? Number(observed.size)
    : readBytes;
  budget?.assertCanRead(expectedReadBytes);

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
    const [opened, current] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(target, { bigint: true }),
    ]);
    if (
      !opened.isFile()
      || !current.isFile()
      || current.isSymbolicLink()
      || opened.nlink !== 1n
      || current.nlink !== 1n
      || opened.dev !== observed.dev
      || opened.ino !== observed.ino
      || current.dev !== opened.dev
      || current.ino !== opened.ino
      || (Number.isSafeInteger(maxBytes) && opened.size > BigInt(maxBytes))
      || (readBytes != null && opened.size < BigInt(readBytes))
    ) {
      fail('committed_history_corrupt', `${label} changed while it was being read`);
    }
    let bytes;
    if (readBytes == null) {
      bytes = await handle.readFile();
      if (bytes.length !== Number(opened.size)) {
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
    const final = await lstat(target, { bigint: true });
    const identity = {
      dev: opened.dev.toString(),
      ino: opened.ino.toString(),
      size: opened.size.toString(),
      mtimeNs: opened.mtimeNs.toString(),
      ctimeNs: opened.ctimeNs.toString(),
    };
    if (
      final.isSymbolicLink()
      || !final.isFile()
      || final.nlink !== 1n
      || final.dev !== opened.dev
      || final.ino !== opened.ino
      || final.size !== opened.size
      || final.mtimeNs !== opened.mtimeNs
      || final.ctimeNs !== opened.ctimeNs
    ) {
      fail('committed_history_corrupt', `${label} changed after it was read`);
    }
    budget?.consumeBytes(bytes.length);
    return {
      bytes,
      info: {
        size: Number(opened.size),
        dev: opened.dev,
        ino: opened.ino,
      },
      identity,
    };
  } finally {
    await handle.close().catch(() => {});
  }
};

const readCommittedRange = async (controlRoot, runId, { budget = null } = {}) => {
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
    budget,
  });
  const boundary = parseBoundaryRecord(boundaryBytes.toString('utf8'), id);
  const {
    bytes: committedBytes,
    info: ledgerInfo,
  } = await readStableRunFile(ledgerPath, {
    label: 'collaboration ledger',
    maxBytes: MAX_REPLAY_BYTES,
    readBytes: boundary.offset,
    budget,
    missingCode: 'run_not_initialized',
    missingMessage: `collaboration run ${id} is not initialized`,
  });
  if (boundary.offset > ledgerInfo.size) {
    fail('committed_history_corrupt', 'committed boundary points beyond the truncated ledger');
  }
  if (committedBytes.length !== boundary.offset || committedBytes.at(-1) !== 0x0a) {
    fail('committed_history_corrupt', 'committed ledger range is incomplete or does not end at a record boundary');
  }

  return {
    id,
    boundary,
    committedBytes,
    ledgerPath,
    tailBytes: ledgerInfo.size - boundary.offset,
  };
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
  assertAdmission = null,
} = {}) => {
  const range = await readCommittedRange(controlRoot, runId);
  const { boundary, ledgerPath, tailBytes } = range;
  const reduced = replayCommittedRange(range);
  if (tailBytes > 0 && truncateUncommitted) {
    if (typeof assertAdmission !== 'function') {
      fail(
        'collab_admission_busy',
        'collaboration ledger recovery requires verified repository admission',
      );
    }
    await assertAdmission();
    const handle = await open(ledgerPath, 'r+');
    try {
      await handle.truncate(boundary.offset);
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

const TRANSIENT_COMMITTED_READ_CONFLICT = /changed (?:while|after) it was (?:being )?read|must be a regular file with exactly one link/;

const readCommittedRunForRecovery = async (
  controlRoot,
  runId,
  { truncateUncommitted = false, assertAdmission = null } = {},
) => {
  const attempts = truncateUncommitted ? 1 : 8;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readCommittedRun(controlRoot, runId, {
        truncateUncommitted,
        assertAdmission,
      });
    } catch (error) {
      const transient = (
        error?.code === 'committed_history_corrupt'
        && TRANSIENT_COMMITTED_READ_CONFLICT.test(error?.message || '')
      );
      if (!transient || attempt + 1 >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
};

const readRepairableInitialization = async (root, runId, { budget = null } = {}) => {
  const ledgerPath = path.join(root, COLLAB_REL, runId, 'ledger.log');
  const { bytes } = await readStableRunFile(ledgerPath, {
    label: 'collaboration ledger without its boundary',
    maxBytes: MAX_REPLAY_BYTES,
    budget,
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

const authorityCachePath = (root, runId) => path.join(
  root,
  COLLAB_REL,
  '.authority',
  `${runId}.json`,
);

const authorityLedgerIdentity = async (root, runId) => {
  const info = await lstat(
    path.join(root, COLLAB_REL, runId, 'ledger.log'),
    { bigint: true },
  );
  if (!info.isFile() || info.nlink !== 1n) {
    fail('committed_history_corrupt', 'collaboration ledger must be a regular file with one link');
  }
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    size: info.size.toString(),
    ctimeNs: info.ctimeNs.toString(),
  };
};

const recoveryDiagnosticPath = (root, runId) => path.join(
  root,
  COLLAB_REL,
  '.diagnostics',
  `${runId}.json`,
);

const readRecoveryDiagnostic = async (root, runId) => {
  let raw;
  try {
    raw = await readFile(recoveryDiagnosticPath(root, runId), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail(
      'recovery_diagnostic_unreadable',
      `collaboration recovery diagnostic for ${runId} is unreadable: ${error?.message || String(error)}`,
    );
  }
  let diagnostic;
  try {
    diagnostic = JSON.parse(raw);
  } catch (error) {
    fail(
      'recovery_diagnostic_corrupt',
      `collaboration recovery diagnostic for ${runId} is invalid JSON: ${error?.message || String(error)}`,
    );
  }
  if (
    !diagnostic
    || diagnostic.version !== RECOVERY_DIAGNOSTIC_VERSION
    || diagnostic.runId !== runId
    || typeof diagnostic.code !== 'string'
    || diagnostic.code.trim() === ''
    || typeof diagnostic.at !== 'string'
    || !Number.isFinite(Date.parse(diagnostic.at))
    || typeof diagnostic.message !== 'string'
    || diagnostic.message.length > 2_000
  ) {
    fail(
      'recovery_diagnostic_corrupt',
      `collaboration recovery diagnostic for ${runId} has an invalid shape`,
    );
  }
  return diagnostic;
};

const recordRecoveryDiagnostic = async ({
  root,
  runId,
  code,
  message,
  causeCode = null,
  assertAdmission = null,
}) => {
  const verify = assertAdmission
    || (() => assertCurrentCollabAdmission(root, 'collaboration recovery diagnostic'));
  await verify();
  const dir = path.dirname(recoveryDiagnosticPath(root, runId));
  await ensurePrivateDirectory(dir, 'collaboration recovery diagnostics');
  const diagnostic = {
    version: RECOVERY_DIAGNOSTIC_VERSION,
    runId,
    code,
    causeCode,
    message: String(message || code).slice(0, 2_000),
    at: nowIso(),
  };
  await writePrivateFileAtomic(
    recoveryDiagnosticPath(root, runId),
    `${JSON.stringify(diagnostic, null, 2)}\n`,
    `collaboration recovery diagnostic for ${runId}`,
    { assertAdmission: verify },
  );
  return diagnostic;
};

const authoritySnapshot = (state) => {
  if (!state?.run) return null;
  return {
    run: {
      runId: state.run.runId,
      controlRoot: state.run.controlRoot,
      mode: state.run.mode,
      task: state.run.task ?? null,
      status: state.run.status,
      rootIdentity: clone(state.run.rootIdentity ?? null),
      repositoryIdentity: clone(state.run.repositoryIdentity ?? null),
    },
  };
};

const writeAuthorityCache = async (root, runId, state, boundary, {
  initializationOffset = null,
  assertAdmission = null,
} = {}) => {
  const snapshot = authoritySnapshot(state);
  if (!snapshot || !boundary) return;
  const verify = assertAdmission
    || (() => assertCurrentCollabAdmission(root, 'collaboration authority cache'));
  await verify();
  const ledgerIdentity = await authorityLedgerIdentity(root, runId);
  const dir = path.dirname(authorityCachePath(root, runId));
  await ensurePrivateDirectory(dir, 'collaboration authority cache');
  await writePrivateFileAtomic(
    authorityCachePath(root, runId),
    `${JSON.stringify({
      version: 1,
      runId,
      boundary: clone(boundary),
      boundaryDigest: digestOf(boundary),
      ledgerIdentity,
      initializationOffset,
      state: snapshot,
    }, null, 2)}\n`,
    'collaboration authority cache',
    { assertAdmission: verify },
  );
};

const readAuthorityCache = async (
  root,
  runId,
  boundary,
  ledgerIdentity,
  budget = null,
) => {
  let raw;
  try {
    const info = await lstat(authorityCachePath(root, runId), { bigint: true });
    if (
      info.isSymbolicLink()
      || !info.isFile()
      || info.size > BigInt(MAX_AUTHORITY_CACHE_BYTES)
    ) {
      return null;
    }
    budget?.assertCanRead(Number(info.size));
    raw = await readFile(authorityCachePath(root, runId), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'legacy_guard_backlog') throw error;
    return null;
  }
  budget?.consumeBytes(Buffer.byteLength(raw));
  let cached;
  try {
    cached = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !cached
    || cached.version !== 1
    || cached.runId !== runId
    || cached.boundaryDigest !== digestOf(boundary)
    || canonicalJson(cached.boundary) !== canonicalJson(boundary)
    || canonicalJson(cached.ledgerIdentity) !== canonicalJson(ledgerIdentity)
    || !cached.state?.run
  ) {
    return null;
  }
  return cached;
};

const readLegacyAuthority = async (
  root,
  runId,
  currentRootIdentity,
  budget = null,
) => {
  const dir = path.join(root, COLLAB_REL, runId);
  const boundaryPath = path.join(dir, 'boundary.json');
  const ledgerPath = path.join(dir, 'ledger.log');
  const boundaryRead = await readStableRunFile(boundaryPath, {
    label: 'committed boundary',
    maxBytes: MAX_BOUNDARY_BYTES,
    budget,
  });
  const boundary = parseBoundaryRecord(boundaryRead.bytes.toString('utf8'), runId);
  const ledgerInfo = await lstat(ledgerPath, { bigint: true });
  if (!ledgerInfo.isFile() || ledgerInfo.size < BigInt(boundary.offset)) {
    fail('committed_history_corrupt', 'committed boundary points beyond the truncated ledger');
  }
  if (ledgerInfo.nlink !== 1n) {
    fail('committed_history_corrupt', 'collaboration ledger must have exactly one link');
  }
  const ledgerIdentity = {
    dev: ledgerInfo.dev.toString(),
    ino: ledgerInfo.ino.toString(),
    size: ledgerInfo.size.toString(),
    ctimeNs: ledgerInfo.ctimeNs.toString(),
  };
  const cached = await readAuthorityCache(
    root,
    runId,
    boundary,
    ledgerIdentity,
    budget,
  );
  if (cached) {
    return classifyDurableRunState({
      state: cached.state,
      runId,
      root,
      currentRootIdentity,
    });
  }
  const range = await readCommittedRange(root, runId, { budget });
  const { state } = replayCommittedRange(range);
  return classifyDurableRunState({
    state,
    runId,
    root,
    currentRootIdentity,
  });
};

const findDurableRunEvidence = async (root) => {
  const collabDir = path.join(root, COLLAB_REL);
  const budget = createLegacyGuardBudget();
  const runIds = [];
  let directory;
  try {
    directory = await opendir(collabDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  for await (const entry of directory) {
    budget.checkTime();
    if (
      !RUN_ID_RE.test(entry.name)
      || entry.name === '.locks'
      || entry.name === 'artifacts'
      || entry.name === 'bindings.json'
      || entry.name === 'writers.json'
    ) {
      continue;
    }
    budget.consumeRun();
    runIds.push(entry.name);
  }
  runIds.sort();
  const currentRootIdentity = await readRootIdentity(root);
  const evidence = [];
  for (const runId of runIds) {
    const runDir = path.join(collabDir, runId);
    const runInfo = await lstat(runDir).catch((error) => {
      evidence.push({
        runId,
        authority: 'ambiguous',
        reason: `run path is unreadable: ${error?.message || String(error)}`,
        causeCode: error?.code || null,
      });
      return null;
    });
    if (!runInfo) continue;
    if (runInfo.isSymbolicLink()) {
      evidence.push({
        runId,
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
          runId,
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
          runId,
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
        ? await readRepairableInitialization(root, runId, { budget })
        : null;
      const authority = recovered
        ? await classifyDurableRunState({ state: recovered.state, runId, root, currentRootIdentity })
        : await readLegacyAuthority(root, runId, currentRootIdentity, budget);
      evidence.push({
        runId,
        ...authority,
        ...(recovered?.initializationOffset
          ? { initializationOffset: recovered.initializationOffset }
          : {}),
        ...fileEvidence,
      });
    } catch (error) {
      if (error?.code === 'legacy_guard_backlog') throw error;
      evidence.push({
        runId,
        authority: 'ambiguous',
        reason: error?.message || String(error),
        causeCode: error?.code || 'committed_history_corrupt',
        ...fileEvidence,
      });
    }
  }
  return evidence.sort((left, right) => left.runId.localeCompare(right.runId));
};

const findDurableRunViolation = (evidence, bindings, context = {}) => {
  const records = bindings.filter((record) => record.runId === evidence.runId);
  const ambiguous = (detail) => ({
    allowed: false,
    code: 'durable_run_authority_ambiguous',
    runId: evidence.runId,
    task: evidence.task || null,
    causeCode: evidence.causeCode || null,
    reason: evidence.reason || detail,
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
      if (evidence.status === 'preparing') {
        const operation = context.operation || '';
        const task = context.task || '';
        const rootOperation = context.rootOperation === true;
        const unrelatedTask = Boolean(task && evidence.task && task !== evidence.task);
        if (rootOperation || unrelatedTask) return null;
        return {
          allowed: false,
          code: 'binding_store_missing_durable_run',
          runId: evidence.runId,
          task: evidence.task || null,
          message: `worktree run ${evidence.runId} for task ${JSON.stringify(evidence.task)} is still preparing without a binding; legacy ${operation || 'write'} for that task remains blocked until the start settles`,
        };
      }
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
    info = await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (missing === 'error') {
        fail('binding_store_missing', 'collaboration binding ledger is missing');
      }
      return {
        controlRoot: root,
        version: COLLAB_BINDING_VERSION,
        bindings: [],
        byteLength: 0,
      };
    }
    fail('binding_store_corrupt', `cannot inspect collaboration binding ledger: ${error?.message || String(error)}`);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    fail('binding_store_corrupt', 'collaboration binding ledger must be a regular file');
  }
  if (info.size > BigInt(MAX_BINDING_LEDGER_BYTES)) {
    fail(
      'binding_store_overflow',
      `collaboration binding ledger exceeds ${MAX_BINDING_LEDGER_BYTES} bytes`,
      {
        resource: 'binding_ledger_bytes',
        limit: MAX_BINDING_LEDGER_BYTES,
        observed: Number(info.size),
      },
    );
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
    || parsed.bindings.length > MAX_BINDING_LEDGER_ENTRIES
    || parsed.bindings.some((record) => !validateBindingRecord(record))
  ) {
    fail('binding_store_corrupt', 'collaboration binding ledger has an invalid shape');
  }
  return {
    controlRoot: root,
    version: COLLAB_BINDING_VERSION,
    bindings: parsed.bindings,
    byteLength: Number(info.size),
  };
};

const writeBindings = async (controlRoot, bindings) => {
  const root = await canonicalRoot(controlRoot);
  const collabDir = path.join(root, COLLAB_REL);
  const assertAdmission = () => assertCurrentCollabAdmission(
    root,
    'collaboration binding ledger',
  );
  await assertAdmission();
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作绑定目录');
  await ensurePrivateDirectory(collabDir, 'collaboration record directory');
  const target = path.join(root, COLLAB_BINDING_REL);
  const activeBindings = bindings.filter((record) => record.status === 'active');
  const payload = `${JSON.stringify({ version: COLLAB_BINDING_VERSION, bindings }, null, 2)}\n`;
  const byteLength = Buffer.byteLength(payload);
  if (
    bindings.length > MAX_BINDING_LEDGER_ENTRIES
    || activeBindings.length > MAX_ACTIVE_BINDINGS
    || byteLength > MAX_BINDING_LEDGER_BYTES
  ) {
    fail(
      'binding_store_overflow',
      `collaboration binding ledger exceeds its ${MAX_ACTIVE_BINDINGS}-active-entry or ${MAX_BINDING_LEDGER_BYTES}-byte bound`,
      {
        entries: bindings.length,
        activeBindings: activeBindings.length,
        bytes: byteLength,
        limits: {
          entries: MAX_BINDING_LEDGER_ENTRIES,
          activeBindings: MAX_ACTIVE_BINDINGS,
          bytes: MAX_BINDING_LEDGER_BYTES,
        },
      },
    );
  }
  await writePrivateFileAtomic(
    target,
    payload,
    'collaboration binding ledger',
    { assertAdmission },
  );
  return {
    controlRoot: root,
    version: COLLAB_BINDING_VERSION,
    bindings,
    byteLength,
  };
};

const claimRefreshJournalPath = (root, runId) => path.join(
  root,
  COLLAB_CLAIM_REFRESH_JOURNAL_REL,
  `${ensureRunId(runId)}.json`,
);

const claimRefreshBindingCore = (binding) => {
  const core = clone(binding);
  delete core.claimGeneration;
  delete core.claimRefreshedAt;
  return core;
};

const validClaimRefreshJournal = (journal, runId) => (
  journal
  && typeof journal === 'object'
  && !Array.isArray(journal)
  && journal.version === CLAIM_REFRESH_JOURNAL_VERSION
  && journal.runId === runId
  && validateBindingRecord(journal.priorRecord)
  && validateBindingRecord(journal.refreshedRecord)
  && journal.priorRecord.status === 'active'
  && journal.refreshedRecord.status === 'active'
  && journal.priorRecord.runId === runId
  && journal.refreshedRecord.runId === runId
  && journal.priorRecord.bindingId === journal.refreshedRecord.bindingId
  && journal.priorRecord.generation === journal.refreshedRecord.generation
  && /^claim:[a-f0-9]{64}$/.test(String(journal.priorRecord.claimGeneration || ''))
  && /^claim:[a-f0-9]{64}$/.test(String(journal.refreshedRecord.claimGeneration || ''))
  && journal.priorRecord.claimGeneration !== journal.refreshedRecord.claimGeneration
  && (
    journal.priorRecord.claimRefreshedAt == null
    || validTimestamp(journal.priorRecord.claimRefreshedAt)
  )
  && validTimestamp(journal.refreshedRecord.claimRefreshedAt)
  && canonicalJson(claimRefreshBindingCore(journal.priorRecord))
    === canonicalJson(claimRefreshBindingCore(journal.refreshedRecord))
  && journal.priorRecordDigest === digestOf(journal.priorRecord)
  && journal.refreshedRecordDigest === digestOf(journal.refreshedRecord)
);

const readClaimRefreshJournal = async (root, runId) => {
  const directoryRel = COLLAB_CLAIM_REFRESH_JOURNAL_REL;
  const target = claimRefreshJournalPath(root, runId);
  await assertNoSymlinkComponents(
    root,
    directoryRel,
    'collaboration claim refresh journal directory',
  );
  let info;
  try {
    info = await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail(
      'binding_history_corrupt',
      `cannot inspect claim refresh journal for ${runId}: ${error?.message || String(error)}`,
    );
  }
  if (
    info.isSymbolicLink()
    || !info.isFile()
    || info.nlink !== 1n
    || info.size > BigInt(MAX_CLAIM_REFRESH_JOURNAL_BYTES)
  ) {
    fail(
      'binding_history_corrupt',
      `claim refresh journal for ${runId} is not a bounded, single-link regular file`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail(
      'binding_history_corrupt',
      `claim refresh journal for ${runId} is invalid: ${error?.message || String(error)}`,
    );
  }
  if (!validClaimRefreshJournal(parsed, runId)) {
    fail('binding_history_corrupt', `claim refresh journal for ${runId} has an invalid shape`);
  }
  return parsed;
};

const writeClaimRefreshJournal = async (root, journal) => {
  const target = claimRefreshJournalPath(root, journal.runId);
  const directory = path.dirname(target);
  const assertAdmission = () => assertCurrentCollabAdmission(
    root,
    'collaboration claim refresh journal',
  );
  await assertAdmission();
  const content = `${JSON.stringify(journal, null, 2)}\n`;
  if (Buffer.byteLength(content) > MAX_CLAIM_REFRESH_JOURNAL_BYTES) {
    fail(
      'binding_store_overflow',
      `claim refresh journal for ${journal.runId} exceeds ${MAX_CLAIM_REFRESH_JOURNAL_BYTES} bytes`,
    );
  }
  await assertNoSymlinkComponents(
    root,
    COLLAB_CLAIM_REFRESH_JOURNAL_REL,
    'collaboration claim refresh journal directory',
  );
  await ensurePrivateDirectory(
    path.join(root, COLLAB_REL),
    'collaboration record directory',
  );
  await ensurePrivateDirectory(
    directory,
    'collaboration claim refresh journal directory',
  );
  await writePrivateFileAtomic(
    target,
    content,
    `collaboration claim refresh journal for ${journal.runId}`,
    { assertAdmission },
  );
};

const clearClaimRefreshJournal = async (root, runId) => {
  const journal = await readClaimRefreshJournal(root, runId);
  if (!journal) return;
  const target = claimRefreshJournalPath(root, runId);
  await assertCurrentCollabAdmission(
    root,
    'collaboration claim refresh journal cleanup',
  );
  await unlink(target);
  await syncDirectory(path.dirname(target));
};

const latestPublishedRootBindingHistory = (state) => (
  rootBindingHistoryFor(state).findLast((entry) => (
    ['published', 'refreshed'].includes(entry.status)
  ))
);

const commitClaimRefreshHistory = async ({
  root,
  runId,
  store,
  journal,
}) => store.transact(runId, {}, (state) => {
  const history = latestPublishedRootBindingHistory(state);
  if (
    history?.bindingId !== journal.refreshedRecord.bindingId
    || history?.generation !== journal.refreshedRecord.generation
  ) {
    fail(
      'binding_history_corrupt',
      `claim refresh journal for ${runId} lost its durable binding identity`,
    );
  }
  if (history.recordDigest === journal.refreshedRecordDigest) {
    return { state };
  }
  if (history.recordDigest !== journal.priorRecordDigest) {
    fail(
      'binding_history_corrupt',
      `claim refresh journal for ${runId} does not match the prior binding history head`,
    );
  }
  const authorityViolation = bindingAuthorityViolation({
    binding: journal.refreshedRecord,
    runState: state,
    controlRoot: root,
    expectedStatus: 'active',
    checkPublishedDigest: false,
  });
  if (authorityViolation) {
    fail(
      'binding_history_corrupt',
      `claim refresh journal for ${runId} changed non-refresh binding evidence: ${authorityViolation}`,
    );
  }
  const currentIntent = state.rootBindingIntent;
  if (
    currentIntent?.bindingId !== journal.refreshedRecord.bindingId
    || currentIntent?.generation !== journal.refreshedRecord.generation
    || currentIntent?.status !== history.status
  ) {
    fail(
      'binding_history_corrupt',
      `claim refresh journal for ${runId} lost its durable binding intent`,
    );
  }
  currentIntent.status = 'refreshed';
  currentIntent.refreshedAt = journal.refreshedRecord.claimRefreshedAt;
  appendRootBindingHistory(state, {
    bindingId: journal.refreshedRecord.bindingId,
    generation: journal.refreshedRecord.generation,
    status: 'refreshed',
    recordDigest: journal.refreshedRecordDigest,
    at: journal.refreshedRecord.claimRefreshedAt,
  });
  return {
    state,
    events: [{
      type: 'root_binding_claim_refreshed',
      bindingId: journal.refreshedRecord.bindingId,
      generation: journal.refreshedRecord.generation,
    }],
  };
});

const reconcileRootBindingClaimRefresh = async ({
  root,
  runId,
  current,
  index,
  binding,
  runState,
  store,
}) => {
  const journal = await readClaimRefreshJournal(root, runId);
  let reconciledBinding = binding;
  let reconciledState = runState;
  if (journal) {
    const priorMatches = canonicalJson(binding) === canonicalJson(journal.priorRecord);
    const refreshedMatches = canonicalJson(binding) === canonicalJson(journal.refreshedRecord);
    if (!priorMatches && !refreshedMatches) {
      fail(
        'binding_history_corrupt',
        `active binding for ${runId} does not match its claim refresh journal`,
      );
    }
    const history = latestPublishedRootBindingHistory(reconciledState);
    if (history?.recordDigest === journal.refreshedRecordDigest) {
      if (!refreshedMatches) {
        fail(
          'binding_history_corrupt',
          `claim refresh history for ${runId} advanced before its binding ledger`,
        );
      }
      await clearClaimRefreshJournal(root, runId);
    } else {
      if (history?.recordDigest !== journal.priorRecordDigest) {
        fail(
          'binding_history_corrupt',
          `claim refresh journal for ${runId} has no matching prior history head`,
        );
      }
      if (priorMatches) {
        current.bindings[index] = clone(journal.refreshedRecord);
        await writeBindings(root, current.bindings);
      }
      reconciledBinding = clone(journal.refreshedRecord);
      reconciledState = await commitClaimRefreshHistory({
        root,
        runId,
        store,
        journal,
      });
      await clearClaimRefreshJournal(root, runId);
    }
  }
  const authorityViolation = bindingAuthorityViolation({
    binding: reconciledBinding,
    runState: reconciledState,
    controlRoot: root,
    expectedStatus: 'active',
  });
  if (authorityViolation) {
    fail(
      'binding_history_corrupt',
      `active binding for ${runId} cannot reconcile its durable history: ${authorityViolation}`,
    );
  }
  return {
    binding: reconciledBinding,
    state: reconciledState,
  };
};

const emptySettlementIndex = (root) => ({
  controlRoot: root,
  version: COLLAB_SETTLEMENT_INDEX_VERSION,
  entries: [],
});

const validateSettlementIndexEntry = (entry) => (
  entry
  && typeof entry === 'object'
  && !Array.isArray(entry)
  && entry.version === 1
  && RUN_ID_RE.test(String(entry.runId || ''))
  && typeof entry.requestId === 'string'
  && entry.requestId.trim() !== ''
  && SHA256_RE.test(String(entry.requestDigest || ''))
  && ['pending', 'waiting'].includes(entry.status)
  && Number.isSafeInteger(entry.attempts)
  && entry.attempts > 0
  && typeof entry.updatedAt === 'string'
  && !Number.isNaN(Date.parse(entry.updatedAt))
  && entry.request
  && typeof entry.request === 'object'
  && !Array.isArray(entry.request)
  && entry.request.runId === entry.runId
);

export const readSettlementIndex = async (controlRoot, { missing = 'empty' } = {}) => {
  const root = await canonicalRoot(controlRoot);
  const target = path.join(root, COLLAB_SETTLEMENT_INDEX_REL);
  const info = await lstat(target, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    fail('settlement_index_corrupt', `cannot inspect settlement index: ${error?.message || String(error)}`);
  });
  if (!info) {
    if (missing === 'error') {
      fail('settlement_index_missing', 'collaboration settlement index is missing');
    }
    return { ...emptySettlementIndex(root), byteLength: 0 };
  }
  if (
    info.isSymbolicLink()
    || !info.isFile()
    || info.nlink !== 1n
    || info.size > BigInt(MAX_SETTLEMENT_INDEX_BYTES)
  ) {
    fail('settlement_index_corrupt', 'collaboration settlement index must be a bounded private regular file');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('settlement_index_corrupt', `collaboration settlement index is invalid: ${error?.message || String(error)}`);
  }
  if (
    !parsed
    || parsed.version !== COLLAB_SETTLEMENT_INDEX_VERSION
    || parsed.controlRoot !== root
    || !Array.isArray(parsed.entries)
    || parsed.entries.length > MAX_SETTLEMENT_INDEX_ENTRIES
    || parsed.entries.some((entry) => !validateSettlementIndexEntry(entry))
  ) {
    fail(
      'cancel_settlement_index_limit',
      `collaboration settlement index is invalid or exceeds ${MAX_SETTLEMENT_INDEX_ENTRIES} entries`,
    );
  }
  const seen = new Set();
  for (const entry of parsed.entries) {
    if (seen.has(entry.runId)) {
      fail('settlement_index_corrupt', `duplicate settlement index entry for ${entry.runId}`);
    }
    seen.add(entry.runId);
  }
  return {
    controlRoot: root,
    version: COLLAB_SETTLEMENT_INDEX_VERSION,
    entries: clone(parsed.entries),
    byteLength: Number(info.size),
  };
};

const writeSettlementIndex = async (root, entries) => {
  if (entries.length > MAX_SETTLEMENT_INDEX_ENTRIES) {
    fail(
      'cancel_settlement_backlog_full',
      `collaboration settlement backlog exceeds ${MAX_SETTLEMENT_INDEX_ENTRIES} runs`,
      { limit: MAX_SETTLEMENT_INDEX_ENTRIES, backlog: entries.length },
    );
  }
  const collabDir = path.join(root, COLLAB_REL);
  const assertAdmission = () => assertCurrentCollabAdmission(
    root,
    'collaboration settlement index',
  );
  await assertAdmission();
  await ensurePrivateDirectory(collabDir, 'collaboration record directory');
  await writePrivateFileAtomic(
    path.join(root, COLLAB_SETTLEMENT_INDEX_REL),
    `${JSON.stringify({
      controlRoot: root,
      version: COLLAB_SETTLEMENT_INDEX_VERSION,
      entries,
    }, null, 2)}\n`,
    'collaboration settlement index',
    { assertAdmission },
  );
};

export const recordSettlementIndexEntry = async ({
  controlRoot,
  runId,
  request,
  requestDigest,
  status = 'pending',
}) => {
  const root = await canonicalRoot(controlRoot);
  const id = ensureRunId(runId);
  const lock = await acquireRepoLock(root, `collab-settlement-index:${id}`);
  if (!lock.ok) {
    fail('settlement_index_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    return await withAdoptedRepoAdmission(root, lock, async () => {
      const current = await readSettlementIndex(root);
      const existing = current.entries.find((entry) => entry.runId === id) || null;
      if (existing && existing.requestDigest !== requestDigest) {
        return { conflict: true, current: clone(existing) };
      }
      const at = nowIso();
      const nextEntry = {
        version: 1,
        runId: id,
        requestId: request.requestId || existing?.requestId || null,
        requestDigest,
        status,
        attempts: (existing?.attempts || 0) + 1,
        updatedAt: at,
        request: clone(request),
      };
      if (!nextEntry.requestId) {
        fail('invalid_request', 'settlement index requires a requestId');
      }
      const entries = existing
        ? current.entries.map((entry) => entry.runId === id ? nextEntry : entry)
        : [...current.entries, nextEntry];
      await writeSettlementIndex(root, entries);
      return { conflict: false, entry: clone(nextEntry) };
    });
  } finally {
    await lock.release();
  }
};

export const updateSettlementIndexEntry = async ({
  controlRoot,
  runId,
  status,
  lastError = null,
}) => {
  const root = await canonicalRoot(controlRoot);
  const id = ensureRunId(runId);
  if (!['pending', 'waiting'].includes(status)) {
    fail('invalid_request', `unsupported settlement index status: ${status}`);
  }
  const lock = await acquireRepoLock(root, `collab-settlement-index:${id}`);
  if (!lock.ok) {
    fail('settlement_index_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    return await withAdoptedRepoAdmission(root, lock, async () => {
      const current = await readSettlementIndex(root);
      const existing = current.entries.find((entry) => entry.runId === id) || null;
      if (!existing) return { missing: true };
      const nextEntry = {
        ...existing,
        status,
        updatedAt: nowIso(),
        lastError: lastError
          ? {
              code: lastError.code || 'cancel_settlement_waiting',
              message: String(lastError.message || lastError).slice(0, 2_000),
            }
          : null,
      };
      await writeSettlementIndex(
        root,
        current.entries.map((entry) => entry.runId === id ? nextEntry : entry),
      );
      return { entry: clone(nextEntry) };
    });
  } finally {
    await lock.release();
  }
};

export const removeSettlementIndexEntry = async ({ controlRoot, runId }) => {
  const root = await canonicalRoot(controlRoot);
  const id = ensureRunId(runId);
  const lock = await acquireRepoLock(root, `collab-settlement-index:${id}`);
  if (!lock.ok) {
    fail('settlement_index_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    return await withAdoptedRepoAdmission(root, lock, async () => {
      const current = await readSettlementIndex(root);
      const entries = current.entries.filter((entry) => entry.runId !== id);
      if (entries.length === current.entries.length) return { removed: false };
      await writeSettlementIndex(root, entries);
      return { removed: true };
    });
  } finally {
    await lock.release();
  }
};

export const settlementRecoveryCensus = async (controlRoot) => {
  const root = await canonicalRoot(controlRoot);
  const [index, bindings] = await Promise.all([
    readSettlementIndex(root),
    readBindings(root),
  ]);
  const activeBindings = bindings.bindings.filter((record) => record.status === 'active');
  const targetCount = index.entries.length + activeBindings.length;
  const targetBytes = index.byteLength + bindings.byteLength;
  if (targetCount > MAX_SETTLEMENT_INDEX_ENTRIES) {
    fail(
      'cancel_settlement_backlog_full',
      `collaboration settlement census exceeds ${MAX_SETTLEMENT_INDEX_ENTRIES} indexed or active targets`,
      {
        limit: MAX_SETTLEMENT_INDEX_ENTRIES,
        backlog: targetCount,
        indexEntries: index.entries.length,
        activeBindings: activeBindings.length,
      },
    );
  }
  if (targetBytes > MAX_SETTLEMENT_CENSUS_BYTES) {
    fail(
      'cancel_settlement_backlog_full',
      `collaboration settlement census exceeds ${MAX_SETTLEMENT_CENSUS_BYTES} bytes`,
      {
        resource: 'settlement_census_bytes',
        limit: MAX_SETTLEMENT_CENSUS_BYTES,
        observed: targetBytes,
      },
    );
  }
  const targets = new Map();
  for (const entry of index.entries) {
    targets.set(entry.runId, {
      runId: entry.runId,
      indexEntry: entry,
      activeBinding: null,
    });
  }
  for (const binding of activeBindings) {
    const target = targets.get(binding.runId) || {
      runId: binding.runId,
      indexEntry: null,
      activeBinding: null,
    };
    target.activeBinding = clone(binding);
    targets.set(binding.runId, target);
  }
  return {
    controlRoot: root,
    index: clone(index),
    activeBindings: clone(activeBindings),
    targets: [...targets.values()].sort((left, right) => (
      left.runId.localeCompare(right.runId)
    )),
    limits: {
      entries: MAX_SETTLEMENT_INDEX_ENTRIES,
      activeBindings: MAX_ACTIVE_BINDINGS,
      bindingEntries: MAX_BINDING_LEDGER_ENTRIES,
      bytes: MAX_SETTLEMENT_CENSUS_BYTES,
      indexBytes: MAX_SETTLEMENT_INDEX_BYTES,
      bindingBytes: MAX_BINDING_LEDGER_BYTES,
    },
  };
};

const seedBindingHistory = ({
  bindingId,
  generation,
  status,
  publishedRecordDigest,
  settledRecordDigest = null,
  publishedAt,
  settledAt = null,
}) => {
  const entries = [];
  let prevDigest = '';
  const add = (entryStatus, at, digestValue) => {
    const entry = {
      version: BINDING_HISTORY_VERSION,
      bindingId,
      generation,
      status: entryStatus,
      recordDigest: digestValue,
      at,
      prevDigest,
    };
    entry.digest = digestOf(bindingHistoryDigestCore(entry));
    prevDigest = entry.digest;
    entries.push(entry);
  };
  if (status === 'settled') {
    add('published', publishedAt, publishedRecordDigest);
    add('settled', settledAt, settledRecordDigest);
  } else {
    add(status === 'active' ? 'published' : status, publishedAt, publishedRecordDigest);
  }
  return entries;
};

const migrateRootBindingSchema = async ({
  root,
  runId,
  store,
  repoLocked = false,
  assertAdmission = null,
}) => {
  const id = ensureRunId(runId);
  const controlRoot = await canonicalRoot(root);
  const verifyAdmission = assertAdmission
    || (() => assertCurrentCollabAdmission(
      controlRoot,
      'collaboration root binding schema migration',
    ));
  const lock = repoLocked
    ? { release: async () => {} }
    : await acquireRepoLock(controlRoot, `collab-schema-migrate:${id}`);
  if (!repoLocked && !lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    let recovered;
    try {
      recovered = await store.recover(id);
    } catch (error) {
      if (error?.code === 'run_not_initialized') return null;
      throw error;
    }
    const state = recovered.state;
    if (!['worktree', 'result'].includes(state?.run?.mode)) return recovered;
    const bindings = await readBindings(controlRoot);
    const records = bindings.bindings.filter((record) => record.runId === id);
    if (records.length > 1) {
      fail('binding_history_corrupt', `run ${id} has multiple root binding records`);
    }
    const record = records[0] || null;
    const hasIntent = Object.hasOwn(state, 'rootBindingIntent');
    const hasHistory = Object.hasOwn(state, 'rootBindingHistory');
    if (!hasIntent && !hasHistory) {
      if (
        !record
        || Object.hasOwn(record, 'generation')
        || record.schemaVersion != null
        || record.migration != null
        || !['active', 'settled'].includes(record.status)
      ) {
        return recovered;
      }
    } else if (
      record
      && !Object.hasOwn(record, 'generation')
    ) {
      validateRootBindingState(state, { allowLegacy: false });
      if (
        state.rootBindingIntent.migration?.version !== BASE_BINDING_MIGRATION_VERSION
        || state.rootBindingIntent.migration?.kind !== BASE_BINDING_MIGRATION_KIND
        || state.rootBindingIntent.migration?.approved !== true
      ) {
        fail(
          'binding_history_corrupt',
          `base-era binding ${record.bindingId} has no approved migration intent`,
        );
      }
    }

    const repositoryIdentity = await ensureRepositoryIdentity(
      controlRoot,
      verifyAdmission,
    );
    if (!repositoryIdentity && state.run.repositoryIdentity != null) {
      fail('repository_identity_unavailable', 'current repository identity is unavailable');
    }
    const repositoryMigration = repositoryIdentity
      ? repositoryIdentityMigrationFor(
          state.run.repositoryIdentity,
          repositoryIdentity,
          recovered.boundary.headDigest,
        )
      : null;
    if (
      !repositoryMigration
      && state.run.repositoryIdentity != null
      && !repositoryIdentityMatches(state.run.repositoryIdentity, repositoryIdentity)
    ) {
      fail(
        'root_rebind_repository_mismatch',
        `run ${id} repository identity does not match the current repository instance`,
      );
    }

    let normalizedRecord = record ? clone(record) : null;
    let migration = state.rootBindingIntent?.migration || null;
    let intent = hasIntent ? state.rootBindingIntent : null;
    let history = hasHistory ? rootBindingHistoryFor(state) : [];
    if (record && !Object.hasOwn(record, 'generation')) {
      const createdAt = validTimestamp(record.createdAt)
        ? record.createdAt
        : null;
      const settledAt = record.status === 'settled'
        ? (validTimestamp(record.settledAt) ? record.settledAt : null)
        : null;
      if (
        !createdAt
        || (record.status === 'settled' && !settledAt)
        || (
          settledAt
          && Date.parse(settledAt) < Date.parse(createdAt)
        )
      ) {
        fail(
          'binding_history_corrupt',
          `base-era binding ${record.bindingId} has invalid or missing timing evidence`,
        );
      }
      const sourceRecordDigest = digestOf(record);
      migration = {
        version: BASE_BINDING_MIGRATION_VERSION,
        kind: BASE_BINDING_MIGRATION_KIND,
        approved: true,
        sourceRecordDigest,
      };
      normalizedRecord = {
        ...record,
        generation: 1,
        schemaVersion: 2,
        migration,
      };
      if (!intent) {
        const publishedAt = createdAt;
        const status = record.status === 'active' ? 'published' : 'settled';
        intent = {
          version: 1,
          bindingId: record.bindingId,
          generation: 1,
          runId: id,
          mode: state.run.mode,
          task: state.run.mode === 'worktree' ? state.run.task || null : null,
          status,
          createdAt: publishedAt,
          publishedAt,
          ...(status === 'settled'
            ? { settledAt }
            : {}),
          migration,
        };
        history = seedBindingHistory({
          bindingId: record.bindingId,
          generation: 1,
          status: record.status,
          publishedRecordDigest: digestOf({
            ...normalizedRecord,
            status: 'active',
            settledAt: null,
            settleReason: null,
          }),
          settledRecordDigest: record.status === 'settled'
            ? digestOf(normalizedRecord)
            : null,
          publishedAt,
          settledAt,
        });
      } else if (
        intent.bindingId !== record.bindingId
        || intent.migration?.sourceRecordDigest !== sourceRecordDigest
      ) {
        fail(
          'binding_history_corrupt',
          `base-era binding ${record.bindingId} changed after its migration intent was written`,
        );
      }
    }

    const historyChanged = canonicalJson(normalizeRootBindingHistory({
      rootBindingHistory: clone(history),
    })) !== canonicalJson(history);
    const stateChanged = (
      (!hasIntent && intent)
      || (!hasHistory && history.length > 0)
      || historyChanged
      || repositoryMigration
    );
    let updated = recovered.state;
    if (stateChanged) {
      const expected = clone(recovered.state);
      const migrationEntries = [];
      if (repositoryMigration) {
        migrationEntries.push({
          version: REPOSITORY_IDENTITY_MIGRATION_VERSION,
          kind: REPOSITORY_IDENTITY_MIGRATION_KIND,
          fromVersion: repositoryMigration.fromVersion,
          rootCommitsDigest: repositoryMigration.rootCommitsDigest,
          approved: true,
          at: nowIso(),
        });
      }
      if (!hasIntent && intent) {
        migrationEntries.push({
          version: BASE_BINDING_MIGRATION_VERSION,
          kind: BASE_BINDING_MIGRATION_KIND,
          bindingId: intent.bindingId,
          generation: intent.generation,
          sourceRecordDigest: migration.sourceRecordDigest,
          approved: true,
          at: nowIso(),
        });
      }
      updated = await store.transact(id, {}, (next) => {
        if (
          next.run.runId !== expected.run.runId
          || next.run.mode !== expected.run.mode
          || canonicalJson(next.run.rootIdentity)
            !== canonicalJson(expected.run.rootIdentity)
        ) {
          fail('binding_history_corrupt', 'run authority changed during schema migration');
        }
        if (!hasIntent && intent) next.rootBindingIntent = clone(intent);
        if ((!hasHistory && history.length > 0) || historyChanged) {
          next.rootBindingHistory = clone(history);
        }
        if (next.rootBindingIntent) {
          next.rootBindingIntent.migration = clone(migration);
        }
        if (repositoryMigration) {
          const transition = clone(repositoryMigration.transition);
          transition.fromControlRoot = next.run.controlRoot;
          transition.toControlRoot = next.run.controlRoot;
          transition.fromRootIdentity = clone(next.run.rootIdentity);
          transition.toRootIdentity = clone(next.run.rootIdentity);
          next.run.repositoryIdentity = clone(repositoryIdentity);
          next.run.repositoryIdentityMigration = clone({
            version: REPOSITORY_IDENTITY_MIGRATION_VERSION,
            kind: REPOSITORY_IDENTITY_MIGRATION_KIND,
            fromVersion: repositoryMigration.fromVersion,
            rootCommitsDigest: repositoryMigration.rootCommitsDigest,
            approved: true,
          });
          if (migrationEntries.length > 0) {
            next.schemaMigrations = [
              ...(Array.isArray(next.schemaMigrations) ? next.schemaMigrations : []),
              ...migrationEntries,
            ];
          }
          return {
            state: next,
            authorityTransition: transition,
            events: [{
              type: 'repository_identity_schema_migrated',
              fromVersion: repositoryMigration.fromVersion,
              toVersion: 3,
            }],
          };
        }
        if (migrationEntries.length > 0) {
          next.schemaMigrations = [
            ...(Array.isArray(next.schemaMigrations) ? next.schemaMigrations : []),
            ...migrationEntries,
          ];
        }
        return {
          state: next,
          events: migrationEntries.length > 0
            ? [{
                type: 'root_binding_schema_migrated',
                bindingId: intent?.bindingId || null,
                generation: intent?.generation || null,
              }]
            : [],
        };
      });
    }
    if (
      normalizedRecord
      && !Object.hasOwn(record, 'generation')
    ) {
      await writeBindings(
        controlRoot,
        bindings.bindings.map((item) => (
          item === record ? normalizedRecord : item
        )),
      );
    }
    return updated === recovered.state ? recovered : {
      ...recovered,
      state: updated,
    };
  } finally {
    if (!repoLocked) await lock.release();
  }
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
  const assertAdmission = () => assertCurrentCollabAdmission(
    root,
    'collaboration writer registry',
  );
  await assertAdmission();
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
    { assertAdmission },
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
    return await withAdoptedRepoAdmission(root, lock, async () => {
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
    });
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
    return await withAdoptedRepoAdmission(root, lock, async () => {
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
      return {
        controlRoot: root,
        version: COLLAB_BINDING_VERSION,
        bindings: current.bindings,
      };
    });
  } finally {
    await lock.release();
  }
};

const runWriterInventoryAttempt = async (writerInventory, controlRoot, timeoutMs = null) => {
  const controller = new AbortController();
  let timer = null;
  let timeoutError = null;
  const inventory = Promise.resolve().then(() => writerInventory({
    controlRoot,
    signal: controller.signal,
  }));
  if (timeoutMs === null) return inventory;
  const boundedTimeoutMs = Math.max(1, Math.ceil(timeoutMs));
  try {
    return await Promise.race([
      inventory,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timeoutError = new Error(
            `writer inventory retry budget exhausted during an attempt with ${boundedTimeoutMs}ms remaining`,
          );
          timeoutError.code = 'writer_coverage_unknown';
          timeoutError.retryable = false;
          timeoutError.transient = true;
          timeoutError.stage = 'inventory-retry-budget';
          timeoutError.inventoryTimedOut = true;
          timeoutError.retryBudgetExhausted = true;
          controller.abort(timeoutError);
          reject(timeoutError);
        }, boundedTimeoutMs);
      }),
    ]);
  } catch (error) {
    if (!timeoutError) throw error;
    await inventory.catch(() => {});
    throw timeoutError;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const isTransientWriterInventoryError = (error) => {
  if (error?.code !== 'writer_coverage_unknown') return false;
  if (error?.transient === true) return true;
  if (['process_exited', 'process_exited_before_executable_probe'].includes(error?.reason)) {
    return true;
  }
  if (
    Array.isArray(error?.unresolved)
    && error.unresolved.length > 0
    && error.unresolved.every((item) => item?.reason === 'process_exited')
  ) {
    return true;
  }
  const added = error?.difference?.added;
  const removed = error?.difference?.removed;
  return Array.isArray(added)
    && Array.isArray(removed)
    && (added.length > 0 || removed.length > 0);
};

const writerInventoryFailureDetails = (error, attempt) => ({
  attempt,
  message: error?.message || String(error),
  code: error?.code || null,
  stage: error?.stage || null,
  reason: error?.reason || null,
  difference: error?.difference || null,
  unresolved: Array.isArray(error?.unresolved) ? error.unresolved : null,
});

export const assertLegacyWriterCoverage = async (controlRoot, {
  writerInventory = null,
  inventoryBudget = null,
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
  let inventoryClosed = false;
  let inventoryAttempts = 0;
  let lastInventoryError = null;
  let retryStartedAt = null;
  const inventoryFailures = [];
  const inventoryRetryDelaysMs = [];
  const failInventory = (error, details = {}) => {
    fail(
      'writer_coverage_unknown',
      `cannot inventory active legacy writers: ${error?.message || String(error)}`,
      {
        retryable: false,
        cause: error,
        inventoryAttempts,
        inventoryTotalAttempts: inventoryBudget?.attempts ?? inventoryAttempts,
        inventoryFailures: [...inventoryFailures],
        inventoryRetryDelaysMs: [...inventoryRetryDelaysMs],
        ...(error?.inventoryTimedOut
          ? { inventoryTimedOut: true, stage: error.stage }
          : {}),
        ...(error?.retryBudgetExhausted ? { retryBudgetExhausted: true } : {}),
        ...details,
      },
    );
  };
  for (let attempt = 1; attempt <= WRITER_INVENTORY_MAX_ATTEMPTS; attempt += 1) {
    if (inventoryBudget && inventoryBudget.attempts >= inventoryBudget.maxAttempts) {
      const error = Object.assign(
        new Error('writer inventory startup attempt budget exhausted before a new coverage attempt'),
        { code: 'writer_coverage_unknown', stage: 'inventory-startup-budget' },
      );
      failInventory(error, { inventoryBudgetExhausted: true });
    }
    const timeoutMs = attempt === 1
      ? null
      : WRITER_INVENTORY_RETRY_BUDGET_MS - (performance.now() - retryStartedAt);
    if (timeoutMs !== null && timeoutMs <= 0) break;
    inventoryAttempts = attempt;
    if (inventoryBudget) inventoryBudget.attempts += 1;
    try {
      activeWriters = await runWriterInventoryAttempt(writerInventory, root, timeoutMs);
      inventoryClosed = true;
      break;
    } catch (error) {
      lastInventoryError = error;
      inventoryFailures.push(writerInventoryFailureDetails(error, attempt));
      if (
        !isTransientWriterInventoryError(error)
        || attempt === WRITER_INVENTORY_MAX_ATTEMPTS
      ) {
        failInventory(error);
      }
      if (inventoryBudget && inventoryBudget.attempts >= inventoryBudget.maxAttempts) {
        failInventory(error, { inventoryBudgetExhausted: true });
      }
      if (attempt === 1) retryStartedAt = performance.now();
      const remainingMs = WRITER_INVENTORY_RETRY_BUDGET_MS - (performance.now() - retryStartedAt);
      const retryDelayMs = Math.min(
        WRITER_INVENTORY_RETRY_BACKOFF_MS * (2 ** (attempt - 1)),
        Math.max(0, Math.ceil(remainingMs)),
      );
      if (retryDelayMs <= 0) break;
      inventoryRetryDelaysMs.push(retryDelayMs);
      await delay(retryDelayMs);
    }
  }
  if (!inventoryClosed && lastInventoryError) {
    failInventory(lastInventoryError, { retryBudgetExhausted: true });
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
    inventoryAttempts,
    inventoryTotalAttempts: inventoryBudget?.attempts ?? inventoryAttempts,
    inventoryFailures: [...inventoryFailures],
    inventoryRetryDelaysMs: [...inventoryRetryDelaysMs],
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
    return await withAdoptedRepoAdmission(root, lock, async (assertAdmission) => {
    let store = new CollabStore({ controlRoot: root });
    let initial;
    try {
      initial = await readCommittedRun(root, runId, {
        truncateUncommitted: false,
      });
    } catch (error) {
      if (error?.code !== 'run_not_initialized') throw error;
      await store.initializeRun(runId, {
        run: {
          runId,
          controlRoot: root,
          mode,
          task: mode === 'worktree' ? task : null,
          initiatorId,
          status: 'preparing',
          planRevision: 0,
          constraints: { version: 1, participants: [] },
          participants: [],
          nodes: [],
          turns: [],
          messages: [],
          results: [],
          candidates: [],
          blocked: null,
        },
        acceptedCommands: {},
        cancelled: false,
      });
      store = new CollabStore({ controlRoot: root });
      initial = await readCommittedRun(root, runId, {
        truncateUncommitted: false,
      });
    }
    initial = await migrateRootBindingSchema({
      root,
      runId,
      store,
      repoLocked: true,
      assertAdmission,
    }) || initial;
    const taskIdentity = mode === 'worktree' ? task : null;
    const intent = initial.state.rootBindingIntent;
    if (!validRootBindingIntent(intent, {
      runId,
      mode,
      task: taskIdentity,
    })) {
      fail(
        'binding_intent_missing',
        `collaboration run ${runId} has no valid immutable binding intent`,
      );
    }
    if (intent.status === 'absent' || intent.status === 'settled') {
      fail(
        'binding_history_corrupt',
        `collaboration run ${runId} cannot republish a terminal binding intent`,
      );
    }
    const bindingId = intent.bindingId;
    const generation = intent.generation;
    const preparedState = await store.transact(runId, {}, (state) => {
      const currentIntent = state.rootBindingIntent;
      if (!validRootBindingIntent(currentIntent, {
        runId,
        mode,
        task: taskIdentity,
      })) {
        fail('binding_history_corrupt', 'collaboration binding intent changed shape');
      }
      if (
        currentIntent.bindingId !== bindingId
        || currentIntent.generation !== generation
      ) {
        fail('binding_history_corrupt', 'collaboration binding intent identity changed');
      }
      if (
        state.run.initiatorId != null
        && state.run.initiatorId !== initiatorId
      ) {
        fail('binding_history_corrupt', 'collaboration binding initiator changed');
      }
      if (state.run.initiatorId == null) state.run.initiatorId = initiatorId;
      if (currentIntent.status === 'not_armed') {
        currentIntent.status = 'armed';
        currentIntent.armedAt = nowIso();
        appendRootBindingHistory(state, {
          bindingId,
          generation,
          status: 'armed',
          at: currentIntent.armedAt,
        });
        return {
          state,
          events: [{
            type: 'root_binding_armed',
            bindingId,
            generation,
          }],
        };
      }
      return { state };
    });
    const durableIntent = preparedState.rootBindingIntent;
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
        sameRun.bindingId === bindingId
        && sameRun.generation === generation
        && sameRun.mode === mode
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
      if (same) {
        await store.transact(runId, {}, (state) => {
          const currentIntent = state.rootBindingIntent;
          if (
            currentIntent?.bindingId !== bindingId
            || !['armed', 'published', 'refreshed'].includes(currentIntent?.status)
          ) {
            fail('binding_history_corrupt', 'active binding has no matching durable intent');
          }
          if (currentIntent.status === 'armed') {
            currentIntent.status = 'published';
            currentIntent.publishedAt = nowIso();
            appendRootBindingHistory(state, {
              bindingId,
              generation,
              status: 'published',
              recordDigest: digestOf(sameRun),
              at: currentIntent.publishedAt,
            });
          }
          return { state };
        });
        return clone(sameRun);
      }
      fail('binding_conflict', `run ${runId} already has a different active root binding`);
    }
    const settledConflict = current.bindings.find((record) => (
      record.status === 'settled' && record.runId === runId
    ));
    if (settledConflict) {
      fail(
        'binding_history_corrupt',
        `run ${runId} already has settled binding ${settledConflict.bindingId}`,
      );
    }
    if (['published', 'refreshed'].includes(durableIntent.status)) {
      fail(
        'binding_history_corrupt',
        `published binding ${bindingId} is missing for run ${runId}`,
      );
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
      bindingId,
      generation,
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
    await store.transact(runId, {}, (state) => {
      const currentIntent = state.rootBindingIntent;
      if (
        currentIntent?.bindingId !== bindingId
        || currentIntent?.generation !== generation
        || currentIntent?.status !== 'armed'
      ) {
        fail('binding_history_corrupt', 'binding publication lost its durable intent');
      }
      currentIntent.status = 'published';
      currentIntent.publishedAt = nowIso();
      appendRootBindingHistory(state, {
        bindingId,
        generation,
        status: 'published',
        recordDigest: digestOf(record),
        at: currentIntent.publishedAt,
      });
      return {
        state,
        events: [{
          type: 'root_binding_published',
          bindingId,
          generation,
        }],
      };
    });
    return clone(record);
    });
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
  allowMissing = false,
}) => {
  const root = await canonicalRoot(controlRoot);
  const lock = await acquireRepoLock(root, `collab-binding-settle:${runId}`);
  if (!lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    return await withAdoptedRepoAdmission(root, lock, async (assertAdmission) => {
    const store = new CollabStore({ controlRoot: root });
    const migrated = await migrateRootBindingSchema({
      root,
      runId,
      store,
      repoLocked: true,
      assertAdmission,
    });
    const runState = migrated?.state || (await readCommittedRun(root, runId, {
      truncateUncommitted: false,
    })).state;
    const run = runState.run;
    validateRootBindingState(runState, { allowLegacy: false });
    const intent = runState.rootBindingIntent;
    if (!validRootBindingIntent(intent, {
      runId,
      mode: run?.mode,
      task: run?.mode === 'worktree' ? run?.task || null : null,
    })) {
      fail(
        'binding_history_corrupt',
        `collaboration run ${runId} has no valid binding intent for settlement`,
      );
    }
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
      if (settled) {
        const publicationViolation = bindingAuthorityViolation({
          binding: {
            ...settled,
            status: 'active',
            settledAt: null,
            settleReason: null,
          },
          runState,
          controlRoot: root,
          expectedStatus: 'active',
        });
        if (publicationViolation) {
          fail(
            'binding_history_corrupt',
            `settled binding for ${runId} is not authoritative: ${publicationViolation}`,
          );
        }
        await store.transact(runId, {}, (state) => {
          const currentIntent = state.rootBindingIntent;
          if (!validRootBindingIntent(currentIntent, {
            runId,
            mode: run.mode,
            task: run.mode === 'worktree' ? run.task || null : null,
          })) {
            fail('binding_history_corrupt', 'settled binding has no valid durable intent');
          }
          if (
            currentIntent.bindingId !== settled.bindingId
            || currentIntent.generation !== settled.generation
          ) {
            fail('binding_history_corrupt', 'settled binding identity differs from its intent');
          }
          if (currentIntent.status === 'settled') {
            const terminalViolation = bindingAuthorityViolation({
              binding: settled,
              runState: state,
              controlRoot: root,
              expectedStatus: 'settled',
            });
            if (terminalViolation) {
              fail(
                'binding_history_corrupt',
                `settled binding for ${runId} is not authoritative: ${terminalViolation}`,
              );
            }
          }
          if (currentIntent.status !== 'settled') {
            currentIntent.status = 'settled';
            currentIntent.settledAt = settled.settledAt;
            appendRootBindingHistory(state, {
              bindingId: settled.bindingId,
              generation: settled.generation,
              status: 'settled',
              recordDigest: digestOf(settled),
              at: settled.settledAt,
            });
          }
          return { state };
        });
        return { ...clone(settled), replayed: true };
      }
      const history = rootBindingHistoryFor(runState);
      if (
        allowMissing
        && intent.status === 'absent'
        && history.at(-1)?.status === 'absent'
        && !current.bindings.some((record) => record.runId === runId)
      ) {
        return {
          version: 1,
          bindingId: intent.bindingId,
          generation: intent.generation,
          runId,
          mode: 'worktree',
          status: 'absent',
          task: intent.task,
          createdAt: intent.createdAt,
          settledAt: intent.settledAt || history.at(-1).at,
          settleReason: null,
          absent: true,
          replayed: true,
        };
      }
      if (
        allowMissing
        && intent.status === 'not_armed'
        && history.length === 0
        && !current.bindings.some((record) => record.runId === runId)
      ) {
        const absent = {
          version: 1,
          bindingId: intent.bindingId,
          generation: intent.generation,
          runId,
          mode: 'worktree',
          status: 'absent',
          task: intent.task,
          createdAt: intent.createdAt,
          settledAt: nowIso(),
          settleReason: null,
          absent: true,
          replayed: false,
        };
        await store.transact(runId, {}, (state) => {
          const currentIntent = state.rootBindingIntent;
          if (
            currentIntent?.bindingId !== intent.bindingId
            || currentIntent?.generation !== intent.generation
            || currentIntent?.status !== 'not_armed'
            || rootBindingHistoryFor(state).length !== 0
          ) {
            fail('binding_history_corrupt', 'binding absence evidence changed during settlement');
          }
          currentIntent.status = 'absent';
          currentIntent.settledAt = absent.settledAt;
          appendRootBindingHistory(state, {
            bindingId: intent.bindingId,
            generation: intent.generation,
            status: 'absent',
            at: absent.settledAt,
          });
          return {
            state,
            events: [{
              type: 'root_binding_proven_absent',
              bindingId: intent.bindingId,
              generation: intent.generation,
            }],
          };
        });
        return absent;
      }
      if (allowMissing) {
        fail(
          'binding_history_corrupt',
          `binding ${intent.bindingId} crossed its durable intent but the binding ledger has no record for ${runId}`,
        );
      }
      fail('binding_not_found', `active collaboration binding not found for ${runId}`);
    }
    const binding = current.bindings[index];
    if (binding.runId !== runId || (task && binding.task !== task)) {
      fail('binding_identity_changed', `collaboration binding identity changed for ${runId}`);
    }
    const authorityViolation = bindingAuthorityViolation({
      binding,
      runState,
      controlRoot: root,
      expectedStatus: 'active',
    });
    if (authorityViolation) {
      fail(
        'binding_history_corrupt',
        `active binding for ${runId} is not authoritative: ${authorityViolation}`,
      );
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
    await store.transact(runId, {}, (state) => {
      const currentIntent = state.rootBindingIntent;
      if (
        currentIntent?.bindingId !== settled.bindingId
        || currentIntent?.generation !== settled.generation
      ) {
        fail('binding_history_corrupt', 'settled binding lost its durable intent identity');
      }
      currentIntent.status = 'settled';
      currentIntent.settledAt = settled.settledAt;
      appendRootBindingHistory(state, {
        bindingId: settled.bindingId,
        generation: settled.generation,
        status: 'settled',
        recordDigest: digestOf(settled),
        at: settled.settledAt,
      });
      return { state };
    });
    return clone(settled);
    });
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
    return await withAdoptedRepoAdmission(root, lock, async () => {
    const current = await readBindings(root, { missing: 'error' });
    const index = current.bindings.findIndex((record) => (
      record.runId === runId
      && record.status === 'active'
      && (!task || record.task === task)
    ));
    if (index < 0) fail('binding_not_found', `active collaboration binding not found for ${runId}`);
    let binding = current.bindings[index];
    if (binding.mode !== 'worktree') {
      fail('invalid_binding', 'only a worktree binding has a claim generation');
    }
    const claimGeneration = await readClaimGeneration(root, binding.task);
    const store = new CollabStore({ controlRoot: root });
    const recovered = await store.recover(runId);
    const reconciled = await reconcileRootBindingClaimRefresh({
      root,
      runId,
      current,
      index,
      binding,
      runState: recovered.state,
      store,
    });
    binding = reconciled.binding;
    if (binding.claimGeneration === claimGeneration) return clone(binding);
    const refreshedAt = nowIso();
    const refreshed = {
      ...binding,
      claimGeneration,
      claimRefreshedAt: refreshedAt,
    };
    const journal = {
      version: CLAIM_REFRESH_JOURNAL_VERSION,
      runId,
      priorRecord: clone(binding),
      refreshedRecord: clone(refreshed),
      priorRecordDigest: digestOf(binding),
      refreshedRecordDigest: digestOf(refreshed),
    };
    await writeClaimRefreshJournal(root, journal);
    current.bindings[index] = refreshed;
    await writeBindings(root, current.bindings);
    await commitClaimRefreshHistory({
      root,
      runId,
      store,
      journal,
    });
    await clearClaimRefreshJournal(root, runId);
    return clone(refreshed);
    });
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
      ...(error?.resource ? {
        resource: error.resource,
        limit: error.limit,
        used: error.used,
        runs: error.runs,
        bytes: error.bytes,
        elapsedMs: error.elapsedMs,
      } : {}),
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
  const tasklessTakeoverRequiresRootGuard = operation === 'rescue_takeover' && task === '';
  const binding = current.bindings.find((record) => (
    record.status === 'active'
    && record.mode === 'worktree'
    && (
      rootOperations.has(operation)
      || tasklessTakeoverRequiresRootGuard
      || record.task === task
    )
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
    ?.map((evidence) => findDurableRunViolation(evidence, current.bindings, {
      operation,
      task,
      rootOperation: rootOperations.has(operation),
    }))
    .find(Boolean);
  if (durableViolation) {
    return {
      ...durableViolation,
      operation,
    };
  }
  return { allowed: true, code: null, operation };
};

export const rebindRunRoot = async ({
  controlRoot,
  runId,
  expectedBoundaryHead = '',
  expectedRepositoryDigest = '',
  expectedRepositoryHeadDigest = '',
  confirm = false,
  faults = null,
} = {}) => {
  if (confirm !== true) {
    fail(
      'root_rebind_confirmation_required',
      'run root rebind requires explicit confirm: true',
    );
  }
  if (!SHA256_RE.test(String(expectedBoundaryHead || ''))) {
    fail(
      'root_rebind_evidence_required',
      'run root rebind requires the exact committed boundary head digest',
    );
  }
  if (!SHA256_RE.test(String(expectedRepositoryDigest || ''))) {
    fail(
      'root_rebind_evidence_required',
      'run root rebind requires the exact durable repository identity digest',
    );
  }
  if (!SHA256_RE.test(String(expectedRepositoryHeadDigest || ''))) {
    fail(
      'root_rebind_evidence_required',
      'run root rebind requires the exact current HEAD/ref evidence digest',
    );
  }

  const id = ensureRunId(runId);
  const root = await canonicalRoot(controlRoot);
  const repoLock = await acquireRepoLock(root, `collab-root-rebind:${id}`);
  if (!repoLock.ok) {
    fail(
      'root_rebind_busy',
      `repository write lock is held by ${repoLock.holder || 'another writer'}`,
    );
  }
  try {
    return await withAdoptedRepoAdmission(root, repoLock, async (assertAdmission) => {
    const currentRootIdentity = await readRootIdentity(root);
    if (!currentRootIdentity) {
      fail('root_rebind_invalid', 'cannot read the current root filesystem identity');
    }
    const store = new CollabStore({ controlRoot: root });
    await migrateRootBindingSchema({
      root,
      runId: id,
      store,
      repoLocked: true,
      assertAdmission,
    });
    const initial = await readCommittedRun(root, id, { truncateUncommitted: false });
    const authority = await classifyDurableRunState({
      state: initial.state,
      runId: id,
      root,
      currentRootIdentity,
      allowRootIdentityRebind: true,
    });
    if (authority.authority === 'ambiguous') {
      fail('root_rebind_invalid', `committed run cannot be rebound safely: ${authority.reason}`);
    }
    if (!authority.rootIdentityMismatch) {
      fail('root_rebind_not_required', `collaboration run ${id} already matches the current root identity`);
    }
    if (initial.boundary.headDigest !== expectedBoundaryHead) {
      fail(
        'root_rebind_evidence_mismatch',
        `committed boundary head changed for ${id}; inspect the run boundary before rebinding`,
      );
    }

    const run = initial.state.run;
    if (!rootIdentityMatches(run.rootIdentity, run.rootIdentity)) {
      fail(
        'root_rebind_evidence_missing',
        `collaboration run ${id} has no valid durable root identity to migrate`,
      );
    }
    if (!repositoryIdentityMatches(run.repositoryIdentity, run.repositoryIdentity)) {
      fail(
        'root_rebind_evidence_missing',
        `collaboration run ${id} has no valid durable repository identity to validate`,
      );
    }
    const repositoryDigest = digestOf(run.repositoryIdentity);
    if (repositoryDigest !== expectedRepositoryDigest) {
      fail(
        'root_rebind_evidence_mismatch',
        `repository identity evidence changed for ${id}`,
      );
    }
    const [currentRepositoryIdentity, repositoryHeadEvidence] = await Promise.all([
      ensureRepositoryIdentity(root, assertAdmission),
      readRepositoryHeadEvidence(root),
    ]);
    if (!repositoryIdentityMatches(run.repositoryIdentity, currentRepositoryIdentity)) {
      fail(
        'root_rebind_repository_mismatch',
        `root ${root} does not match the repository identity recorded by collaboration run ${id}`,
      );
    }
    const repositoryHeadDigest = digestOf(repositoryHeadEvidence);
    if (repositoryHeadDigest !== expectedRepositoryHeadDigest) {
      fail(
        'root_rebind_head_evidence_mismatch',
        `current repository HEAD/ref evidence changed for ${id}; inspect HEAD and refs before rebinding`,
        {
          expectedRepositoryHeadDigest,
          actualRepositoryHeadDigest: repositoryHeadDigest,
        },
      );
    }
    const bindings = await readBindings(root);
    const activeBinding = bindings.bindings.find((record) => (
      record.runId === id && record.status === 'active'
    ));
    if (activeBinding) {
      fail(
        'root_rebind_binding_active',
        `collaboration run ${id} still has active binding ${activeBinding.bindingId}; settle it before rebinding the root`,
      );
    }

    await faults?.beforeRebindTransaction?.({
      root,
      runId: id,
      expectedBoundaryHead,
      repositoryDigest,
      repositoryHeadDigest,
    });
    const updated = await store.transact(id, { expectedBoundaryHead }, (state) => {
      const rebind = {
        fromControlRoot: state.run.controlRoot,
        fromRootIdentity: clone(state.run.rootIdentity),
        fromRepositoryIdentity: clone(state.run.repositoryIdentity),
        fromBoundaryHead: expectedBoundaryHead,
        toControlRoot: root,
        toRootIdentity: clone(currentRootIdentity),
        repositoryDigest,
        repositoryHeadEvidence: clone(repositoryHeadEvidence),
        repositoryHeadDigest,
        reboundAt: nowIso(),
      };
      state.run.controlRoot = root;
      state.run.rootIdentity = clone(currentRootIdentity);
      state.run.rootRebind = rebind;
      return {
        state,
        authorityTransition: clone(rebind),
        events: [{
          type: 'run_root_rebound',
          fromControlRoot: rebind.fromControlRoot,
          toControlRoot: rebind.toControlRoot,
          boundaryHead: rebind.fromBoundaryHead,
          repositoryDigest,
          repositoryHeadDigest,
        }],
      };
    });
    return {
      ok: true,
      runId: id,
      boundaryHead: expectedBoundaryHead,
      repositoryDigest,
      repositoryHeadDigest,
      repositoryHeadEvidence: clone(repositoryHeadEvidence),
      state: updated,
    };
    });
  } finally {
    await repoLock.release();
  }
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
    return withRepositoryAdmission(
      controlRoot,
      lock,
      callback,
      'coordinator',
      COLLAB_COORDINATOR_ADMISSION_PREFIX,
    );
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

  async listRunIdsForRecovery() {
    const root = await canonicalRoot(this.controlRoot);
    const collabDir = path.join(root, COLLAB_REL);
    const entries = await readdir(collabDir, { withFileTypes: true }).catch((error) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    const runIds = [];
    for (const entry of entries) {
      if (
        !RUN_ID_RE.test(entry.name)
        || entry.name === COORDINATOR_CONTROL_RUN_ID
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        fail(
          'committed_history_corrupt',
          `collaboration run ${entry.name} is a symbolic link`,
        );
      }
      if (!entry.isDirectory()) continue;
      const runDir = path.join(collabDir, entry.name);
      const hasEvidence = await Promise.all([
        lstat(path.join(runDir, 'ledger.log')).then(
          () => true,
          (error) => {
            if (error?.code === 'ENOENT') return false;
            throw error;
          },
        ),
        lstat(path.join(runDir, 'boundary.json')).then(
          () => true,
          (error) => {
            if (error?.code === 'ENOENT') return false;
            throw error;
          },
        ),
      ]);
      if (hasEvidence.some(Boolean)) runIds.push(entry.name);
    }
    return runIds.sort();
  }

  async initializeRun(runId, state) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    const dir = path.join(root, COLLAB_REL, id);
    const persistedState = clone(state);
    return withCollabWriteAdmission(
      root,
      `collab-store-initialize:${id}:${process.pid}`,
      async (admission) => {
        const assertAdmission = () => verifyAdmission(
          admission,
          'collaboration run initialization',
        );
        await assertAdmission();
        await assertNoSymlinkComponents(
          root,
          COLLAB_REL,
          'collaboration record directory',
        );
        const [rootIdentity, repositoryIdentity] = await Promise.all([
          readRootIdentity(root),
          ensureRepositoryIdentity(root, assertAdmission),
        ]);
        if (
          persistedState?.run
          && typeof persistedState.run === 'object'
          && !Array.isArray(persistedState.run)
        ) {
          if (!Object.hasOwn(persistedState.run, 'rootIdentity')) {
            persistedState.run.rootIdentity = rootIdentity;
          }
          if (
            !Object.hasOwn(persistedState.run, 'repositoryIdentity')
            && repositoryIdentity
          ) {
            persistedState.run.repositoryIdentity = repositoryIdentity;
          }
          if (
            ['worktree', 'result'].includes(persistedState.run.mode)
            && !Object.hasOwn(persistedState, 'rootBindingIntent')
          ) {
            persistedState.rootBindingIntent = {
              version: 1,
              bindingId: `binding-${randomUUID()}`,
              generation: 1,
              runId: id,
              mode: persistedState.run.mode,
              task: persistedState.run.mode === 'worktree'
                ? persistedState.run.task || null
                : null,
              status: 'not_armed',
              createdAt: nowIso(),
            };
            persistedState.rootBindingHistory = [];
          }
        }
        await ensurePrivateDirectory(path.join(root, COLLAB_REL), 'collaboration record directory');
        await ensurePrivateDirectory(dir, `collaboration run ${id}`);

        let existingCommittedRun = false;
        const initialized = await withRunLock(root, id, async ({ assertOwned }) => {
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
              await writeBoundary(
                boundary,
                makeBoundary({
                  runId: id,
                  seq: 1,
                  offset: allBytes.length,
                  headDigest: record.digest,
                }),
                {
                  assertAdmission: () => assertCurrentCollabAdmission(
                    root,
                    'committed boundary',
                  ),
                },
              );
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
            existingCommittedRun = true;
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
          await assertCurrentCollabAdmission(root, 'collaboration ledger');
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
            await assertCurrentCollabAdmission(root, 'collaboration ledger');
            await handle.writeFile(payload, 'utf8');
            await handle.sync();
          } finally {
            await handle.close();
          }
          await assertOwned();
          await syncDirectory(dir);
          await writeBoundary(
            boundary,
            makeBoundary({
              runId: id,
              seq: 1,
              offset: Buffer.byteLength(payload),
              headDigest: record.digest,
            }),
            {
              assertAdmission: () => assertCurrentCollabAdmission(
                root,
                'committed boundary',
              ),
            },
          );
          const committedBoundary = await parseBoundary(boundary, id);
          try {
            await writeAuthorityCache(root, id, persistedState, committedBoundary);
          } catch {
            // The synced ledger and committed boundary remain authoritative.
          }
          return {
            state: clone(persistedState),
            boundary: committedBoundary,
            events: [{ seq: 1, at: record.at, type: 'run_initialized' }],
            uncommittedTailBytes: 0,
          };
        });
        if (!existingCommittedRun) return initialized;
        return await migrateRootBindingSchema({
          root,
          runId: id,
          store: this,
          repoLocked: true,
          assertAdmission,
        }) || initialized;
      },
    );
  }

  async transact(runId, options, updater) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    const lockLifecycle = {
      skipRelease: false,
      admission: null,
      faults: this.faults,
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
          recovered = await this.#recoverUnlocked(id, {
            truncateUncommitted: true,
            assertAdmission: () => verifyAdmission(
              lockLifecycle.admission,
              'collaboration ledger recovery',
            ),
          });
        } catch (error) {
          this.halted.set(id, error);
          throw error;
        }
        const {
          idempotencyKey = null,
          requestDigest = null,
          faultAt = null,
          expectedBoundaryHead = null,
        } = options || {};
        if (
          expectedBoundaryHead != null
          && recovered.boundary.headDigest !== expectedBoundaryHead
        ) {
          fail(
            'root_rebind_stale_evidence',
            `committed boundary head changed for ${id}; rerun the operation with the current boundary`,
            {
              expectedBoundaryHead,
              actualBoundaryHead: recovered.boundary.headDigest,
            },
          );
        }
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
        addRecord('state_snapshot', {
          state: mutation.state,
          ...(mutation.authorityTransition
            ? { authorityTransition: mutation.authorityTransition }
            : {}),
        });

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
        const assertCommitAdmission = (label) => verifyAdmission(
          commitAdmission,
          label,
        );

        if (effectiveFault === 'beforeLedgerWrite') {
          fail('ledger_write_failed', 'fault injection stopped the ledger before the append', {
            boundaryCommitted: false,
          });
        }
        await assertCommitAdmission('collaboration ledger');
        const handle = await open(ledger, 'a', PRIVATE_FILE_MODE);
        try {
          await assertCommitAdmission('collaboration ledger');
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
          await writeBoundary(boundaryPath, boundary, {
            faults: this.faults,
            assertAdmission: () => assertCommitAdmission('committed boundary'),
          });
        } catch (error) {
          this.halted.set(id, error);
          fail(
            error?.code === 'publication_target_replaced'
              ? error.code
              : 'boundary_publish_failed',
            `committed boundary publication failed: ${error?.message || String(error)}`,
            {
              boundaryCommitted: false,
              cause: error,
              cleanupFailures: error?.cleanupFailures || null,
            },
          );
        }
        let cacheState = null;
        try {
          cacheState = replayedTransactionState({
            runId: id,
            state: recovered.state,
            boundaryHead: recovered.boundary.headDigest,
            records,
          });
        } catch {
          // Invalid authority changes remain on the ledger for recovery to reject.
          // They must not be laundered into the trusted authority cache.
        }
        if (cacheState) {
          try {
            await writeAuthorityCache(root, id, cacheState, boundary, {
              assertAdmission: () => assertCommitAdmission(
                'collaboration authority cache',
              ),
            });
          } catch {
            // The transaction is already committed; a cache write is rebuildable.
          }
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
        const recovered = await this.#recoverUnlocked(id, { truncateUncommitted: false });
        const recoveryDiagnostic = await readRecoveryDiagnostic(root, id);
        return {
          ...recovered,
          recoveryDiagnostics: recoveryDiagnostic ? [recoveryDiagnostic] : [],
        };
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
        const recovered = await this.#recoverUnlocked(id, {
          ...options,
          assertAdmission: options?.truncateUncommitted === true
            ? () => verifyAdmission(
                lockLifecycle.admission,
                'collaboration ledger recovery',
              )
            : null,
        });
        const recoveryDiagnostic = await readRecoveryDiagnostic(root, id);
        return {
          ...recovered,
          recoveryDiagnostics: recoveryDiagnostic ? [recoveryDiagnostic] : [],
        };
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
    const lockLifecycle = {
      admission: null,
      acquireAdmission: () => acquireCollabWriteAdmission(
        root,
        `collab-store-run-effect:${id}:${process.pid}`,
      ),
    };
    return withRunLock(root, id, async ({ assertOwned }) => {
      if (this.halted.has(id)) {
        fail('store_halted', `collaboration store for ${id} is halted after an ambiguous history error`);
      }
      let recovered;
      try {
        recovered = await this.#recoverUnlocked(id, {
          truncateUncommitted: true,
          assertAdmission: () => verifyAdmission(
            lockLifecycle.admission,
            'collaboration ledger recovery',
          ),
        });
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
    }, lockLifecycle);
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
    const root = await canonicalRoot(this.controlRoot);
    return withCollabWriteAdmission(
      root,
      `collab-store-artifact:${id}:${process.pid}`,
      async () => {
        const assertArtifactAdmission = () => assertCurrentCollabAdmission(
          root,
          'collaboration artifact',
        );
        await assertArtifactAdmission();
        await ensurePrivateDirectory(dir, `collaboration artifacts ${id}`);
        const target = path.join(dir, digest.slice('sha256:'.length));
        const temp = path.join(dir, `.${digest.slice(7)}.${process.pid}.${randomUUID()}.tmp`);
        let handle = null;
        let identity = null;
        let primaryError = null;
        const cleanupFailures = [];
        try {
          await assertArtifactAdmission();
          handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
          identity = fileIdentity(await handle.stat({ bigint: true }));
          await handle.chmod(PRIVATE_FILE_MODE);
          await handle.writeFile(bytes);
          await handle.sync();
          await this.faults?.afterArtifactTempSync?.({ target, temp });
          if (!sameFileIdentity(await readPathFileIdentity(temp), identity)) {
            fail('publication_target_replaced', 'collaboration artifact temporary file was replaced');
          }
          await handle.close();
          handle = null;
          await assertArtifactAdmission();
          await rename(temp, target);
          await verifyPublishedIdentity(target, identity, 'collaboration artifact');
          await syncDirectory(dir);
        } catch (error) {
          primaryError = error;
          throw error;
        } finally {
          const closeFailure = await handle?.close().catch((error) => error);
          if (closeFailure) {
            cleanupFailures.push({
              code: 'publication_cleanup_close_failed',
              path: temp,
              reason: closeFailure?.message || String(closeFailure),
            });
          }
          if (identity) {
            const cleanupFailure = await cleanupOwnedTemp({
              temp,
              identity,
              label: 'collaboration artifact temporary file',
              faults: this.faults,
              assertAdmission: assertArtifactAdmission,
            });
            if (cleanupFailure) cleanupFailures.push(cleanupFailure);
          }
          if (primaryError) {
            attachCleanupFailures(primaryError, cleanupFailures);
          } else if (cleanupFailures.length > 0) {
            throw fail(
              'publication_cleanup_failed',
              'collaboration artifact publication cleanup failed',
              { cleanupFailures },
            );
          }
        }
        const persisted = await readFile(target);
        await verifyPublishedIdentity(target, identity, 'collaboration artifact');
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

  async #recoverUnlocked(runId, {
    truncateUncommitted = false,
    assertAdmission = null,
  } = {}) {
    return readCommittedRunForRecovery(
      this.controlRoot,
      runId,
      { truncateUncommitted, assertAdmission },
    );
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
  assertConfirmedReview(recovered.state.run, candidate, confirmation, fail);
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
  repositoryIdentityMatches,
});
