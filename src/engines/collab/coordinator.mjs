import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireRepoLock, gitRun } from '../../util.mjs';
import {
  COLLAB_ERROR_CODES,
  COLLAB_STATUSES,
  collabConstraintsDigest,
  collabIdempotencyKey,
  collabRequestDigest,
  makeCollabReceipt,
  normalizeCollabRequest,
  validateCollabRequest,
} from './contract.mjs';
import { CollabFinalizer } from './finalize.mjs';
import { createManagedInitiator } from './managed-initiator.mjs';
import {
  assertPrivateEndpointLayout,
  assertPrivateEndpointAddress,
  createEndpointIdentity,
  currentPrincipal,
  endpointIdentityMatches,
  endpointIsExpired,
  endpointRootId,
  isStrongProcessStartToken,
  isWindowsNamedPipeAddress,
  preparePrivateEndpoint,
  processStartTokenFor,
  readDarwinProcessStartTokens,
  readLinuxProcessStartToken,
  readProcessStartToken,
  recoverOwnedProcessTrees as recoverOwnedProcessTreesFromLedger,
  registerProcessTree as registerProcessTreeInLedger,
} from './platform.mjs';
import {
  ensureWindowsInventorySnapshot,
  latestWindowsInventorySnapshot,
  readWindowsInventorySnapshot,
} from './windows-inventory.mjs';
import {
  ensureWindowsPrivateDirectory,
  isNativeWindows,
} from './windows-security.mjs';
import { createWindowsNamedPipeServer } from './windows-pipe-proxy.mjs';
import {
  createWindowsPipeChallenge,
  isWindowsPipeChallenge,
  verifyWindowsPipeServerProof,
  windowsPipeServerProof,
} from './windows-pipe-auth.mjs';
import { CollabScheduler } from './scheduler.mjs';
import { createCollabWorktreeManager } from './worktrees.mjs';
import {
  COLLAB_REL,
  CollabStore,
  assertLegacyWriterCoverage,
  ensureBindingLedger,
  publishRootBinding,
  recordSettlementIndexEntry,
  registerLegacyWriter,
  removeSettlementIndexEntry,
  settlementRecoveryCensus,
  settleRootBinding,
  updateSettlementIndexEntry,
} from './store.mjs';
import { deriveManagedWorktreeBinding } from '../worktree.mjs';

const PROTOCOL = 'relay-collab-coordinator';
const PROTOCOL_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_WAIT_MS = 5_000;
export const DEFAULT_STARTUP_HEARTBEAT_WAIT_MS = DEFAULT_WAIT_MS + 15_000;
export const DEFAULT_STARTUP_PROGRESS_WAIT_MS = DEFAULT_STARTUP_HEARTBEAT_WAIT_MS;
const STARTUP_HEARTBEAT_MS = 250;
const MAX_DAEMON_STDERR_CHARS = 16 * 1024;
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const COORDINATOR_CONTROL_RUN = 'coordinator-control';
const DEFAULT_ENDPOINT_TTL_MS = 24 * 60 * 60 * 1000;
const BROKER_CONNECTION_TTL_MS = 10 * 60_000;
const MAX_BROKER_CONNECTIONS = 64;
// Start approval is one-shot; node permission approvals use the longer run-scoped bound.
const COLLAB_RUN_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

export const registerProcessTree = registerProcessTreeInLedger;
export const recoverOwnedProcessTrees = recoverOwnedProcessTreesFromLedger;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CollabCoordinatorError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CollabCoordinatorError';
    this.code = code;
    Object.assign(this, details);
  }
}

const coordinatorFailure = (code, message, details = {}) => {
  throw new CollabCoordinatorError(code, message, details);
};

const currentUid = () => process.getuid?.() ?? 0;

const canonicalControlRoot = async (controlRoot) => {
  try {
    const real = await realpath(path.resolve(String(controlRoot || '')));
    if (!(await lstat(real)).isDirectory()) {
      coordinatorFailure('invalid_control_root', 'controlRoot must be a directory');
    }
    return real;
  } catch (error) {
    if (error instanceof CollabCoordinatorError) throw error;
    coordinatorFailure('invalid_control_root', `cannot resolve controlRoot: ${error?.message || String(error)}`);
  }
};

const endpointPaths = async (controlRoot, runtimeBaseDir = null) => {
  const root = await canonicalControlRoot(controlRoot);
  const layout = await preparePrivateEndpoint({
    namespace: 'relay-collab-coordinator',
    rootSource: root,
    generation: 'path-layout',
    runtimeBaseDir,
    perGeneration: false,
    ownerStartToken: null,
    expiresAt: new Date(Date.now() + DEFAULT_ENDPOINT_TTL_MS),
  });
  return {
    controlRoot: root,
    directoryIdentity: layout.directoryIdentity,
    endpointIdentity: layout.endpointIdentity,
    principal: layout.principal,
    principalRoot: layout.principalRoot,
    rootDirectory: layout.rootDirectory,
    runtimeBaseDir: layout.runtimeBaseDir,
    runtimeDir: layout.runtimeDir,
    socketPath: layout.socketPath,
    processLedgerDir: path.join(layout.runtimeDir, 'processes'),
    credentialPath: path.join(layout.runtimeDir, 'cred.json'),
    infoPath: path.join(layout.runtimeDir, 'endpoint'),
    lockPath: path.join(layout.runtimeDir, 'owner'),
    startupPath: path.join(layout.runtimeDir, 'startup'),
  };
};

const legacyEndpointPaths = async (controlRoot) => {
  const root = await canonicalControlRoot(controlRoot);
  const runtimeBaseDir = path.join(
    path.parse(os.tmpdir()).root,
    'tmp',
    `relay-collab-coordinator-${currentUid()}`,
  );
  const runtimeDir = path.join(
    runtimeBaseDir,
    endpointRootId(root).slice(0, 12),
  );
  return {
    controlRoot: root,
    runtimeBaseDir,
    runtimeDir,
    socketPath: path.join(runtimeDir, 'c.sock'),
    credentialPath: path.join(runtimeDir, 'cred.json'),
    infoPath: path.join(runtimeDir, 'endpoint'),
    lockPath: path.join(runtimeDir, 'owner'),
  };
};

const PROCESS_TREE_ENVIRONMENT = Object.freeze({
  ledgerDir: 'RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR',
  rootIdentity: 'RELAY_COLLAB_PROCESS_TREE_ROOT',
  controllerGeneration: 'RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION',
});

const installProcessTreeEnvironment = ({
  ledgerDir,
  rootIdentity,
  controllerGeneration,
}) => {
  const previous = new Map();
  for (const [name, value] of Object.entries({
    [PROCESS_TREE_ENVIRONMENT.ledgerDir]: ledgerDir,
    [PROCESS_TREE_ENVIRONMENT.rootIdentity]: rootIdentity,
    [PROCESS_TREE_ENVIRONMENT.controllerGeneration]: controllerGeneration,
  })) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
};

const ensurePrivateDirectory = async (target) => {
  if (isNativeWindows()) {
    const verdict = await ensureWindowsPrivateDirectory(target);
    if (!verdict.ok) {
      coordinatorFailure('endpoint_unsafe', `${target}: ${verdict.reason}`);
    }
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      coordinatorFailure('endpoint_unsafe', `${target} must be a real directory`);
    }
    return info;
  }
  await mkdir(target, { recursive: true, mode: PRIVATE_DIR_MODE });
  await chmod(target, PRIVATE_DIR_MODE);
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    coordinatorFailure('endpoint_unsafe', `${target} must be a real directory`);
  }
  if (typeof process.getuid === 'function' && info.uid !== currentUid()) {
    coordinatorFailure('endpoint_unsafe', `${target} is owned by another uid`);
  }
  if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
    coordinatorFailure('endpoint_unsafe', `${target} must have mode 0700`);
  }
  return info;
};

const assertPrivateFile = async (target, mode = PRIVATE_FILE_MODE) => {
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isFile()) {
    coordinatorFailure('endpoint_unsafe', `${target} must be a regular file`);
  }
  if (isNativeWindows()) return info;
  if (typeof process.getuid === 'function' && info.uid !== currentUid()) {
    coordinatorFailure('endpoint_unsafe', `${target} is owned by another uid`);
  }
  if ((info.mode & 0o777) !== mode) {
    coordinatorFailure('endpoint_unsafe', `${target} must have mode 0${mode.toString(8)}`);
  }
  return info;
};

const directoryIdentityMatches = (left, right) => {
  if (!left || !right) return false;
  const names = ['base', 'principalRoot', 'rootDirectory', 'runtimeDir'];
  return names.every((name) => (
    left[name]?.device === right[name]?.device
    && left[name]?.inode === right[name]?.inode
  ));
};

const fileIdentity = (info) => Object.freeze({
  device: String(info.dev),
  inode: String(info.ino),
});

const fileIdentityMatches = (left, right) => (
  Boolean(left && right)
  && left.device === right.device
  && left.inode === right.inode
);

const atomicPrivateWrite = async (target, value, {
  beforeWrite = null,
  beforePublish = null,
  afterPublish = null,
} = {}) => {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let handle = null;
  let opened = false;
  let published = false;
  let openedIdentity = null;
  let failure = null;
  const cleanupErrors = [];
  try {
    handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
    opened = true;
    const handleInfo = await handle.stat();
    const temporaryInfo = await assertPrivateFile(temp);
    openedIdentity = fileIdentity(handleInfo);
    if (!fileIdentityMatches(openedIdentity, fileIdentity(temporaryInfo))) {
      coordinatorFailure(
        'endpoint_unsafe',
        'temporary endpoint file no longer matches its opened handle',
      );
    }
    await beforeWrite?.({ fileIdentity: openedIdentity, target, temporary: temp });
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await beforePublish?.({ fileIdentity: openedIdentity, target, temporary: temp });
    await handle.close();
    handle = null;
    await rename(temp, target);
    published = true;
    if (!isNativeWindows()) await chmod(target, PRIVATE_FILE_MODE);
    const targetInfo = await assertPrivateFile(target);
    if (!fileIdentityMatches(openedIdentity, fileIdentity(targetInfo))) {
      coordinatorFailure(
        'endpoint_unsafe',
        'published endpoint file no longer matches its opened handle',
      );
    }
    await afterPublish?.({ fileIdentity: openedIdentity, target, temporary: temp });
  } catch (error) {
    failure = error;
  }
  if (handle) {
    await handle.close().catch((error) => cleanupErrors.push(error));
  }
  if (failure && published && openedIdentity) {
    const publishedInfo = await lstat(target).catch(() => null);
    if (publishedInfo && fileIdentityMatches(openedIdentity, fileIdentity(publishedInfo))) {
      await unlink(target).catch((error) => {
        if (error?.code !== 'ENOENT') cleanupErrors.push(error);
      });
    }
  } else if (failure && opened) {
    await unlink(temp).catch((error) => {
      if (error?.code !== 'ENOENT') cleanupErrors.push(error);
    });
  }
  if (failure) {
    if (failure && typeof failure === 'object') {
      failure.publicationTarget = target;
      failure.temporaryPath = temp;
      if (cleanupErrors.length > 0) failure.cleanupErrors = cleanupErrors;
    }
    throw failure;
  }
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
};

const readJsonPrivate = async (target, code) => {
  try {
    await assertPrivateFile(target);
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error instanceof CollabCoordinatorError) throw error;
    coordinatorFailure(code, `cannot read ${target}: ${error?.message || String(error)}`, {
      retryable: code === 'coordinator_unavailable',
    });
  }
};

const writeStartupProgress = async (paths, {
  startupId,
  stage,
  error = null,
}) => {
  if (!startupId) return;
  await atomicPrivateWrite(paths.startupPath, {
    version: 1,
    startupId,
    pid: process.pid,
    stage,
    updatedAt: new Date().toISOString(),
    ...(error ? {
      error: {
        code: String(error?.code || 'coordinator_unavailable'),
        message: String(error?.message || error).slice(0, 2_000),
        retryable: error?.retryable === true,
      },
    } : {}),
  });
};

const readStartupProgress = async (paths) => {
  try {
    const record = await readJsonPrivate(paths.startupPath, 'coordinator_unavailable');
    if (
      record?.version !== 1
      || typeof record.startupId !== 'string'
      || !record.startupId
      || !Number.isSafeInteger(record.pid)
      || record.pid <= 0
      || typeof record.stage !== 'string'
      || !Number.isFinite(Date.parse(record.updatedAt))
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
};

const removeStartupProgress = async (paths, startupId) => {
  if (!startupId) return;
  const record = await readStartupProgress(paths);
  if (record?.startupId !== startupId) return;
  await unlink(paths.startupPath).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
};

export const processAlive = (pid, {
  platform = process.platform,
  readStat = readFileSync,
} = {}) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
  if (platform === 'linux') {
    try {
      const source = String(readStat(`/proc/${pid}/stat`, 'utf8'));
      const closeParen = source.lastIndexOf(')');
      const state = closeParen < 0 ? null : source.slice(closeParen + 1).trim().split(/\s+/)[0];
      if (state === 'Z' || state === 'X') return false;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
    }
  }
  return true;
};

const inventoryAbortError = (signal) => {
  const error = new Error('writer inventory was aborted');
  error.name = 'AbortError';
  error.cause = signal?.reason;
  return error;
};

const throwIfInventoryAborted = (signal) => {
  if (signal?.aborted) throw inventoryAbortError(signal);
};

export const spawnCapture = async (command, args, {
  timeoutMs = 5_000,
  env = process.env,
  signal = null,
  spawnProcess = spawn,
  killSettleMs = 2_000,
} = {}) => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve({ ok: false, output: '', failureKind: 'aborted' });
    return;
  }
  const child = spawnProcess(command, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    env,
  });
  let output = '';
  let settled = false;
  let failureKind = null;
  let timer = null;
  let killSettleTimer = null;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (killSettleTimer) clearTimeout(killSettleTimer);
    signal?.removeEventListener('abort', onAbort);
    resolve(result);
  };
  const terminate = (kind) => {
    if (settled || failureKind) return;
    failureKind = kind;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    let killAccepted = false;
    try {
      killAccepted = child.kill('SIGKILL');
    } catch {
      finish({ ok: false, output, failureKind: kind });
      return;
    }
    if (!killAccepted) {
      finish({ ok: false, output, failureKind: kind });
      return;
    }
    killSettleTimer = setTimeout(() => finish({
      ok: false,
      output,
      failureKind: kind,
    }), killSettleMs);
  };
  const onAbort = () => terminate('aborted');
  signal?.addEventListener('abort', onAbort, { once: true });
  timer = setTimeout(() => terminate('timeout'), timeoutMs);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.on('error', () => finish({
    ok: false,
    output,
    failureKind: failureKind || 'spawn',
  }));
  child.on('close', (code) => finish({
    ok: !failureKind && code === 0,
    output,
    ...(failureKind ? { failureKind } : {}),
  }));
});

const processStartToken = async (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const token = await processStartTokenFor(pid).catch(() => undefined);
  return token === undefined ? null : token;
};

const strongProcessIdentityInventory = async (
  pids,
  { platform = process.platform, signal = null } = {},
) => {
  throwIfInventoryAborted(signal);
  const tokens = new Map();
  if (pids.length === 0) return { tokens, trusted: true };
  if (platform === 'darwin') {
    const inventory = await readDarwinProcessStartTokens(pids, { signal });
    throwIfInventoryAborted(signal);
    return inventory;
  }
  if (platform === 'linux') {
    await Promise.all(pids.map(async (pid) => {
      tokens.set(pid, await readLinuxProcessStartToken(pid));
    }));
    throwIfInventoryAborted(signal);
    return { tokens, trusted: true };
  }
  if (platform === 'win32' && isNativeWindows()) {
    const snapshot = await ensureWindowsInventorySnapshot();
    if (!snapshot?.ok) return { tokens, trusted: false };
    for (const pid of pids) {
      const record = snapshot.byPid.get(pid);
      if (record?.token) tokens.set(pid, record.token);
    }
    return { tokens, trusted: true };
  }
  return { tokens, trusted: false };
};

const strongProcessStartToken = async (
  pid,
  { platform = process.platform } = {},
) => {
  const inventory = await strongProcessIdentityInventory([pid], { platform });
  if (!inventory.trusted) return undefined;
  return inventory.tokens.get(pid) ?? null;
};

// macOS `ps` renders non-ASCII paths as `M-…` escapes outside a UTF-8
// locale, which misclassifies foreign node processes as relay writers.
const processTableEnvironment = () => (
  process.platform === 'darwin'
    ? { ...process.env, LC_ALL: 'en_US.UTF-8' }
    : process.env
);

const processListSnapshot = async (signal = null) => {
  throwIfInventoryAborted(signal);
  if (isNativeWindows()) {
    const snapshot = await readWindowsInventorySnapshot();
    if (!snapshot.ok) return { ok: false, processes: [], pids: [] };
    const processes = snapshot.records
      .filter((record) => record.pid !== process.pid)
      .map((record) => ({ pid: record.pid, command: record.command }));
    return {
      ok: processes.length > 0,
      processes,
      pids: processes.map(({ pid }) => pid).sort((left, right) => left - right),
    };
  }
  const result = await spawnCapture('ps', ['-axo', 'pid=,command='], {
    env: processTableEnvironment(),
    signal,
  });
  throwIfInventoryAborted(signal);
  if (!result.ok) return { ok: false, processes: [], pids: [] };
  const processes = [];
  for (const line of result.output.split('\n')) {
    const match = line.match(/^\s*(\d+)(?:\s+(.*))?$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2]?.trim() || null;
    if (
      pid === process.pid
      || (
        command
        && path.basename(readCommandToken(command)?.value || '') === 'ps'
      )
    ) {
      continue;
    }
    processes.push({ pid, command });
  }
  return {
    ok: processes.length > 0,
    processes,
    pids: processes.map(({ pid }) => pid).sort((left, right) => left - right),
  };
};

const processKernelNameSnapshot = async (signal = null) => {
  throwIfInventoryAborted(signal);
  if (isNativeWindows()) {
    const snapshot = latestWindowsInventorySnapshot() || await readWindowsInventorySnapshot();
    if (!snapshot.ok) {
      return { ok: false, names: new Map(), pids: [] };
    }
    const names = new Map();
    for (const record of snapshot.records) {
      if (record.pid !== process.pid && record.name) {
        names.set(record.pid, record.name);
      }
    }
    return {
      ok: names.size > 0,
      names,
      pids: [...names.keys()].sort((left, right) => left - right),
    };
  }
  const result = await spawnCapture('ps', ['-axo', 'pid=,ucomm='], {
    env: processTableEnvironment(),
    signal,
  });
  throwIfInventoryAborted(signal);
  if (!result.ok) {
    return { ok: false, names: new Map(), pids: [] };
  }
  const names = new Map();
  for (const line of result.output.split('\n')) {
    const match = line.match(/^\s*(\d+)(?:\s+(.*))?$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const name = match[2]?.trim() || null;
    if (
      pid !== process.pid
      && (!name || path.basename(name) !== 'ps')
    ) {
      names.set(pid, name);
    }
  }
  return {
    ok: names.size > 0,
    names,
    pids: [...names.keys()].sort((left, right) => left - right),
  };
};

const normalizeArgvObservation = (observation) => {
  if (observation?.state === 'ok' && Array.isArray(observation.argv)) {
    return {
      state: observation.argv.length > 0 ? 'ok' : 'missing',
      argv: observation.argv.map(String),
      ...(observation.argv.length > 0
        ? {}
        : { reason: observation.reason || 'empty_argv' }),
    };
  }
  if (observation?.state === 'missing' || observation?.state === 'unsupported') {
    return {
      state: observation.state,
      ...(observation.reason ? { reason: String(observation.reason) } : {}),
    };
  }
  if (Array.isArray(observation) && observation.length > 0) {
    return { state: 'ok', argv: observation.map(String) };
  }
  return {
    state: 'missing',
    reason: observation && typeof observation === 'object'
      ? 'argv_probe_malformed'
      : 'argv_unavailable',
  };
};

const sameArgvObservation = (left, right) => {
  const normalizedLeft = normalizeArgvObservation(left);
  const normalizedRight = normalizeArgvObservation(right);
  if (normalizedLeft.state !== normalizedRight.state) return false;
  if (normalizedLeft.state !== 'ok') return true;
  return normalizedLeft.argv.length === normalizedRight.argv.length
    && normalizedLeft.argv.every((value, index) => value === normalizedRight.argv[index]);
};

const requireArgvObservation = ({
  observation,
  pid,
  platform,
}) => {
  const normalized = normalizeArgvObservation(observation);
  if (platform === 'linux' && normalized.state !== 'ok') {
    const reason = ['ENOENT', 'ESRCH', 'process_exited', 'empty_cmdline'].includes(normalized.reason)
      ? 'process_exited'
      : normalized.reason || normalized.state;
    coordinatorFailure(
      'writer_coverage_unknown',
      `Node process argv is ${normalized.state} for pid ${pid} on Linux; writer coverage is unknown`,
      { retryable: false, pid, reason },
    );
  }
  if (platform !== 'darwin' && normalized.state === 'unsupported') {
    coordinatorFailure(
      'writer_coverage_unknown',
      `Node process argv support is unproven for pid ${pid} on ${platform}`,
      { retryable: false, pid },
    );
  }
  return normalized;
};

const processArgv = async (pid, { platform = process.platform, signal = null } = {}) => {
  throwIfInventoryAborted(signal);
  if (platform === 'win32' && isNativeWindows()) {
    const snapshot = latestWindowsInventorySnapshot() || await readWindowsInventorySnapshot();
    if (!snapshot?.ok) return { state: 'missing', reason: 'windows_inventory_unavailable' };
    const record = snapshot.byPid.get(pid);
    if (!record?.command) return { state: 'missing', reason: 'windows_command_line_unavailable' };
    const argv = parseWindowsCommandLine(record.command);
    return argv.length > 0
      ? { state: 'ok', argv }
      : { state: 'missing', reason: 'empty_argv' };
  }
  if (platform !== 'linux') {
    return { state: 'unsupported', platform };
  }
  let source;
  try {
    source = await readFile(`/proc/${pid}/cmdline`, signal ? { signal } : undefined);
  } catch (error) {
    if (signal?.aborted) throw inventoryAbortError(signal);
    return { state: 'missing', reason: error?.code || error?.message || 'unreadable' };
  }
  if (!source || source.length === 0) {
    return { state: 'missing', reason: 'empty_cmdline' };
  }
  const argv = source.toString('utf8').split('\0').filter(Boolean);
  return argv.length > 0
    ? { state: 'ok', argv }
    : { state: 'missing', reason: 'empty_argv' };
};

const NODE_OPTIONS_WITH_SEPARATE_VALUE_FALLBACK = new Set([
  '-C',
  '-r',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--experimental-default-type',
  '--experimental-loader',
  '--experimental-policy',
  '--experimental-sea-config',
  '--heap-prof-dir',
  '--heap-prof-name',
  '--icu-data-dir',
  '--import',
  '--inspect-port',
  '--input-type',
  '--loader',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-filename',
  '--report-signal',
  '--require',
  '--snapshot-blob',
  '--test-concurrency',
  '--test-name-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-skip-pattern',
  '--test-timeout',
  '--title',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--watch-kill-signal',
  '--watch-path',
]);

let nodeOptionCapabilitiesPromise = null;

const nodeOptionCapabilities = async () => {
  if (!nodeOptionCapabilitiesPromise) {
    nodeOptionCapabilitiesPromise = spawnCapture(process.execPath, ['--help'])
      .then((result) => {
        const options = new Set(NODE_OPTIONS_WITH_SEPARATE_VALUE_FALLBACK);
        if (!result.ok) return options;
        for (const line of result.output.split('\n')) {
          const match = line.match(/^\s+(?:(-[A-Za-z]), )?(--[A-Za-z0-9-]+)=/);
          if (!match) continue;
          options.add(match[2]);
          if (match[1]) options.add(match[1]);
        }
        return options;
      }, () => new Set(NODE_OPTIONS_WITH_SEPARATE_VALUE_FALLBACK));
  }
  return nodeOptionCapabilitiesPromise;
};

const readWindowsCommandToken = (text, start = 0) => {
  let index = start;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1;
  if (index >= text.length) return null;
  const tokenStart = index;
  let value = '';
  let quote = false;
  while (index < text.length) {
    const character = text[index];
    if (character === '\\') {
      let count = 0;
      while (text[index] === '\\') {
        count += 1;
        index += 1;
      }
      if (text[index] === '"') {
        value += '\\'.repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          value += '"';
          index += 1;
        }
        continue;
      }
      value += '\\'.repeat(count);
      continue;
    }
    if (character === '"') {
      quote = !quote;
      index += 1;
      continue;
    }
    if (!quote && (character === ' ' || character === '\t')) break;
    value += character;
    index += 1;
  }
  return { end: index, start: tokenStart, value };
};

const parseWindowsCommandLine = (text) => {
  const argv = [];
  let cursor = 0;
  while (cursor < text.length) {
    const token = readWindowsCommandToken(text, cursor);
    if (!token) break;
    argv.push(token.value);
    if (token.end <= cursor) break;
    cursor = token.end;
  }
  return argv;
};

const readPosixCommandToken = (text, start = 0) => {
  let index = start;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return null;
  const tokenStart = index;
  let value = '';
  let quote = null;
  let escaped = false;
  for (; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) {
      value += character;
      escaped = false;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else value += character;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) break;
    value += character;
  }
  return { end: index, start: tokenStart, value };
};

const readCommandToken = (text, start = 0) => (
  process.platform === 'win32'
    ? readWindowsCommandToken(text, start)
    : readPosixCommandToken(text, start)
);

const isRelayEntryPath = (candidate) => {
  const value = String(candidate || '').trim().replace(/^["'`]|["'`]$/g, '');
  return /(?:^|[\\/])src[\\/](?:index|cli)\.mjs$/i.test(value)
    && (
      path.isAbsolute(value)
      || /^(?:\.{1,2}[\\/]|[A-Za-z]:[\\/]|src[\\/])/i.test(value)
    );
};

const resolveScriptCandidate = async (text, start, cwd) => {
  const remainder = text.slice(start);
  const match = remainder.match(/^(.+?\.[cm]?js)(?=\s|$)/i);
  if (!match) return null;
  const candidate = match[1].replace(/^["'`]|["'`]$/g, '');
  if (
    !path.isAbsolute(candidate)
    && !/^(?:\.{1,2}[\\/]|[A-Za-z]:[\\/])/.test(candidate)
    && candidate.includes(' ')
  ) {
    return null;
  }
  if (!path.isAbsolute(candidate) && !cwd) {
    return {
      exists: false,
      isEntry: isRelayEntryPath(candidate),
      unresolved: true,
    };
  }
  const resolved = path.isAbsolute(candidate)
    ? candidate
    : path.resolve(cwd, candidate);
  const info = await lstat(resolved).catch(() => null);
  return {
    exists: info?.isFile() === true,
    isEntry: isRelayEntryPath(candidate),
    path: resolved,
    unresolved: false,
  };
};

const exactScriptCandidate = async (candidate, cwd) => {
  if (!path.isAbsolute(candidate) && !cwd) {
    return {
      exists: false,
      isEntry: isRelayEntryPath(candidate),
      unresolved: true,
    };
  }
  const resolved = path.isAbsolute(candidate)
    ? candidate
    : path.resolve(cwd, candidate);
  const info = await lstat(resolved).catch(() => null);
  return {
    exists: info?.isFile() === true,
    isEntry: isRelayEntryPath(candidate),
    path: resolved,
    unresolved: false,
  };
};

const isNodeExecutablePath = (candidate) => {
  const name = path.basename(String(candidate || '').replace(/ \(deleted\)$/, ''));
  return /^node(?:js)?(?:[-_.]?\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(name);
};

const DARWIN_LSOF = '/usr/sbin/lsof';
const WEAK_EXECUTABLE_EVIDENCE = new Set([
  'comm',
  'ps-comm',
  'darwin-comm',
]);

const lsofPathMap = (output) => {
  const paths = new Map();
  let pid = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
    } else if (line.startsWith('n') && Number.isSafeInteger(pid) && !paths.has(pid)) {
      paths.set(pid, line.slice(1));
    }
  }
  return paths;
};

const darwinCwdObservation = (result, pid) => {
  const cwd = lsofPathMap(result.output).get(pid);
  if (cwd && path.isAbsolute(cwd)) return { state: 'ok', cwd };
  let reason = 'lsof_cwd_unavailable';
  if (result.failureKind === 'timeout') reason = 'lsof_cwd_timeout';
  else if (result.ok) reason = 'lsof_cwd_miss';
  else if (result.failureKind !== 'spawn' && !processAlive(pid)) reason = 'process_exited';
  return { state: 'missing', reason };
};

const macExecutableMap = async (
  pids,
  { command = '/usr/bin/python3', signal = null } = {},
) => {
  if (pids.length === 0) return { executables: new Map(), trusted: true };
  const source = [
    'import ctypes,json,sys',
    "lib=ctypes.CDLL('/usr/lib/libproc.dylib',use_errno=True)",
    'lib.proc_pidpath.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_uint32]',
    'out={}',
    'for value in sys.argv[1:]:',
    '  buffer=ctypes.create_string_buffer(4096)',
    '  size=lib.proc_pidpath(int(value),buffer,len(buffer))',
    "  if size>0: out[value]=buffer.value.decode('utf-8','replace')",
    'print(json.dumps(out))',
  ].join('\n');
  const result = await spawnCapture(command, ['-c', source, ...pids.map(String)], { signal });
  throwIfInventoryAborted(signal);
  if (!result.ok) return { executables: new Map(), trusted: false };
  try {
    const parsed = JSON.parse(result.output.trim() || '{}');
    return {
      executables: new Map(Object.entries(parsed).map(([pid, executable]) => [
        Number(pid),
        executable,
      ])),
      trusted: true,
    };
  } catch {
    return { executables: new Map(), trusted: false };
  }
};

const psExecutableMap = async (pids, signal = null) => {
  throwIfInventoryAborted(signal);
  const executables = new Map();
  if (pids.length === 0) return { executables, trusted: true };
  const result = await spawnCapture('ps', ['-axo', 'pid=,ucomm='], {
    env: processTableEnvironment(),
    signal,
  });
  throwIfInventoryAborted(signal);
  if (!result.ok) return { executables, trusted: false };
  const requested = new Set(pids);
  for (const line of result.output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (requested.has(pid)) executables.set(pid, match[2].trim());
  }
  return { executables, trusted: true };
};

const controlledExecutableInventory = async (pids, executableProbe, signal = null) => {
  const executables = new Map();
  const observations = new Map();
  const misses = new Map();
  await Promise.all(pids.map(async (pid) => {
    throwIfInventoryAborted(signal);
    try {
      const observed = await executableProbe(pid, { signal });
      throwIfInventoryAborted(signal);
      if (typeof observed === 'string' && observed.trim()) {
        executables.set(pid, observed.trim());
        observations.set(pid, { source: 'controlled' });
      } else if (
        observed?.ok === true
        && typeof observed.executable === 'string'
        && observed.executable.trim()
      ) {
        const source = observed.source || 'controlled';
        if (WEAK_EXECUTABLE_EVIDENCE.has(source)) {
          misses.set(pid, 'weak_executable_evidence');
        } else {
          executables.set(pid, observed.executable.trim());
          observations.set(pid, {
            source,
            ...(typeof observed.startToken === 'string' && observed.startToken
              ? { startToken: observed.startToken }
              : {}),
          });
        }
      } else {
        misses.set(
          pid,
          observed?.code
            || (observed && typeof observed === 'object'
              ? 'executable_probe_malformed'
              : 'executable_probe_miss'),
        );
      }
    } catch (error) {
      if (signal?.aborted) throw inventoryAbortError(signal);
      misses.set(pid, error?.code || 'executable_probe_error');
    }
  }));
  return {
    executables,
    observations,
    misses,
    trusted: typeof executableProbe === 'function',
  };
};

const processExecutableInventory = async (pids, {
  executableProbe = null,
  platform = process.platform,
  darwinLsofCommand = DARWIN_LSOF,
  darwinLibprocCommand = '/usr/bin/python3',
  signal = null,
} = {}) => {
  throwIfInventoryAborted(signal);
  if (executableProbe) return controlledExecutableInventory(pids, executableProbe, signal);
  const executables = new Map();
  const observations = new Map();
  const misses = new Map();
  if (platform === 'win32' && isNativeWindows()) {
    const snapshot = latestWindowsInventorySnapshot() || await readWindowsInventorySnapshot();
    if (!snapshot?.ok) {
      return { executables, observations, misses, trusted: false };
    }
    for (const pid of pids) {
      const record = snapshot.byPid.get(pid);
      if (record?.executable) {
        executables.set(pid, record.executable);
        observations.set(pid, { source: 'windows-cim' });
      } else {
        misses.set(pid, 'windows_executable_unavailable');
      }
    }
    return { executables, observations, misses, trusted: true };
  }
  if (platform === 'win32') {
    return { executables, observations, misses, trusted: false };
  }
  if (platform === 'linux') {
    await Promise.all(pids.map(async (pid) => {
      try {
        const executable = await readlink(
          `/proc/${pid}/exe`,
          signal ? { signal } : undefined,
        );
        if (executable) {
          executables.set(pid, executable);
          observations.set(pid, { source: 'proc-exe' });
        }
        else misses.set(pid, 'proc_exe_empty');
      } catch (error) {
        if (signal?.aborted) throw inventoryAbortError(signal);
        misses.set(pid, error?.code || 'proc_exe_unreadable');
      }
    }));
    throwIfInventoryAborted(signal);
    return { executables, observations, misses, trusted: true };
  }
  if (platform === 'darwin') {
    for (let offset = 0; offset < pids.length; offset += 128) {
      const chunk = pids.slice(offset, offset + 128);
      const result = await spawnCapture(darwinLsofCommand, [
        '-a',
        '-d',
        'txt',
        '-p',
        chunk.join(','),
        '-Fn',
      ], { signal });
      throwIfInventoryAborted(signal);
      if (result.output) {
        for (const [pid, executable] of lsofPathMap(result.output)) {
          executables.set(pid, executable);
          observations.set(pid, { source: 'lsof' });
        }
      }
    }
    const missing = pids.filter((pid) => !executables.has(pid));
    const fallback = await macExecutableMap(missing, {
      command: darwinLibprocCommand,
      signal,
    });
    for (const [pid, executable] of fallback.executables) {
      executables.set(pid, executable);
      observations.set(pid, { source: 'libproc' });
    }
    const stillMissing = pids.filter((pid) => !executables.has(pid));
    const psFallback = await psExecutableMap(stillMissing, signal);
    for (const [pid, executable] of psFallback.executables) {
      executables.set(pid, executable);
      observations.set(pid, { source: 'darwin-ucomm' });
    }
    for (const pid of pids) {
      if (!executables.has(pid)) misses.set(pid, 'proc_pidpath_miss');
    }
    return {
      executables,
      observations,
      misses,
      trusted: fallback.trusted && psFallback.trusted,
    };
  }
  const psInventory = await psExecutableMap(pids);
  for (const [pid, executable] of psInventory.executables) {
    executables.set(pid, executable);
    observations.set(pid, { source: 'ps-ucomm' });
  }
  for (const pid of pids) {
    if (!executables.has(pid)) misses.set(pid, 'ps_ucomm_miss');
  }
  return { executables, observations, misses, trusted: psInventory.trusted };
};

const normalizeCwdObservation = (observation) => {
  if (
    observation?.state === 'ok'
    && typeof observation.cwd === 'string'
    && observation.cwd
    && path.isAbsolute(observation.cwd)
  ) {
    return { state: 'ok', cwd: observation.cwd };
  }
  if (observation?.state === 'missing' || observation?.state === 'unsupported') {
    return {
      state: observation.state,
      ...(observation.reason ? { reason: String(observation.reason) } : {}),
    };
  }
  return {
    state: 'missing',
    reason: observation && typeof observation === 'object'
      ? 'cwd_probe_malformed'
      : 'cwd_unavailable',
  };
};

const processCwdObservation = async (pid, {
  platform = process.platform,
  signal = null,
} = {}) => {
  throwIfInventoryAborted(signal);
  if (platform === 'win32' && isNativeWindows()) {
    const snapshot = latestWindowsInventorySnapshot() || await readWindowsInventorySnapshot();
    if (!snapshot?.ok) return { state: 'missing', reason: 'windows_inventory_unavailable' };
    const record = snapshot.byPid.get(pid);
    return record?.cwd
      ? { state: 'ok', cwd: record.cwd }
      : { state: 'missing', reason: 'windows_cwd_unavailable' };
  }
  if (platform === 'linux') {
    try {
      const cwd = await readlink(`/proc/${pid}/cwd`, signal ? { signal } : undefined);
      return path.isAbsolute(cwd)
        ? { state: 'ok', cwd }
        : { state: 'missing', reason: 'invalid_procfs_cwd' };
    } catch (error) {
      if (signal?.aborted) throw inventoryAbortError(signal);
      return { state: 'missing', reason: error?.code || error?.message || 'unreadable_cwd' };
    }
  }
  if (platform === 'darwin') {
    const result = await spawnCapture(DARWIN_LSOF, [
      '-a',
      '-d',
      'cwd',
      '-p',
      String(pid),
      '-Fn',
    ], { signal });
    throwIfInventoryAborted(signal);
    return darwinCwdObservation(result, pid);
  }
  return { state: 'unsupported', platform };
};

const requireCwdObservation = ({ observation, pid, platform }) => {
  const normalized = normalizeCwdObservation(observation);
  if (normalized.state !== 'ok') {
    const reason = ['ENOENT', 'ESRCH', 'lsof_cwd_miss', 'process_exited'].includes(
      normalized.reason,
    )
      ? 'process_exited'
      : normalized.reason || normalized.state;
    coordinatorFailure(
      'writer_coverage_unknown',
      `Node process cwd is ${normalized.state} for pid ${pid} on ${platform}; writer coverage is unknown`,
      {
        retryable: false,
        pid,
        reason,
        ...(reason === 'lsof_cwd_timeout' ? { transient: true } : {}),
      },
    );
  }
  return normalized;
};

const visibleNodeCommand = (command, executable) => {
  const text = String(command || '').trim();
  if (executable && text.startsWith(`${executable} `)) return true;
  if (
    executable
    && text.startsWith(`env ${executable} `)
  ) {
    return true;
  }
  const first = readCommandToken(text);
  if (!first) return false;
  const tokens = [first.value];
  if (/^(?:env|env\.exe)$/i.test(path.basename(first.value))) {
    const next = readCommandToken(text, first.end);
    if (!next) return false;
    tokens.push(next.value);
  }
  const nodeToken = tokens.at(-1);
  return isNodeExecutablePath(nodeToken)
    && isNodeExecutablePath(executable);
};

const commandLooksLikeNode = (command) => {
  const text = String(command || '').trim();
  if (!text) return false;
  let token = readCommandToken(text);
  if (!token) return false;
  if (isNodeExecutablePath(token.value)) return true;
  if (!/^(?:env|env\.exe)$/i.test(path.basename(token.value))) return false;
  let cursor = token.end;
  while (true) {
    token = readCommandToken(text, cursor);
    if (!token) return false;
    cursor = token.end;
    if (token.value === '--') {
      token = readCommandToken(text, cursor);
      return Boolean(token && isNodeExecutablePath(token.value));
    }
    if ([
      '-u',
      '--unset',
      '-C',
      '--chdir',
      '-S',
      '--split-string',
    ].includes(token.value)) {
      const value = readCommandToken(text, cursor);
      if (!value) return false;
      cursor = value.end;
      continue;
    }
    if (token.value.startsWith('-')) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.value)) continue;
    return isNodeExecutablePath(token.value);
  }
};

const NPM_WRAPPER_TITLE_RE = /^(?:npm|npx)(?:\s|$)/;

const isDirectRelayEntryExecution = async (command, {
  cwd,
  executable,
  argv = null,
} = {}) => {
  if (!isNodeExecutablePath(executable)) return { ambiguous: false, writer: false };
  const rawCommand = String(command || '').trim();
  const visibleFromArgv = Array.isArray(argv)
    && argv.length > 0
    && (
      isNodeExecutablePath(argv[0])
      || (
        /^(?:env|env\.exe)$/i.test(path.basename(argv[0]))
        && isNodeExecutablePath(argv[1])
      )
    );
  if (!visibleFromArgv && !visibleNodeCommand(rawCommand, executable)) {
    // npm and npx replace their command line with `npm …` / `npx …`. The wrapper never writes
    // the repository itself (relay does not set a process title) and whatever it starts is a
    // separate process with a command line of its own. Any other hidden command line stays a
    // possible writer.
    return NPM_WRAPPER_TITLE_RE.test(rawCommand)
      ? { ambiguous: false, writer: false }
      : { ambiguous: true, writer: true };
  }
  const tokens = Array.isArray(argv) && argv.length > 0
    ? argv.map((value) => ({ value: String(value) }))
    : null;
  let text = rawCommand;
  if (!tokens) {
    let prefixEnd = 0;
    if (rawCommand.startsWith(`${executable} `)) {
      prefixEnd = executable.length;
    } else if (rawCommand.startsWith(`env ${executable} `)) {
      prefixEnd = `env ${executable}`.length;
    } else {
      const first = readCommandToken(rawCommand);
      if (!first) return { ambiguous: true, writer: true };
      let binary = first;
      if (/^(?:env|env\.exe)$/i.test(path.basename(binary.value))) {
        binary = readCommandToken(rawCommand, binary.end);
        if (!binary) return { ambiguous: true, writer: true };
      }
      prefixEnd = binary.end;
    }
    text = rawCommand.slice(prefixEnd).trimStart();
  }
  const capabilities = await nodeOptionCapabilities();
  let cursor = 0;
  let index = 0;
  const nextToken = () => {
    if (tokens) {
      if (index >= tokens.length) return null;
      return tokens[index++];
    }
    const token = readCommandToken(text, cursor);
    if (!token) return null;
    cursor = token.end;
    return token;
  };

  if (tokens) {
    let binary = nextToken();
    if (binary && /^(?:env|env\.exe)$/i.test(path.basename(binary.value))) {
      binary = nextToken();
    }
    if (!binary || !isNodeExecutablePath(binary.value)) {
      return { ambiguous: true, writer: true };
    }
  }
  while (true) {
    const option = nextToken();
    if (!option) return { ambiguous: false, writer: false };
    if (option.value === '--') {
      const script = nextToken();
      if (!script) return { ambiguous: false, writer: false };
      const candidate = tokens
        ? await exactScriptCandidate(script.value, cwd)
        : await resolveScriptCandidate(text, script.start, cwd);
      return {
        ambiguous: false,
        writer: Boolean(candidate?.exists && candidate.isEntry),
      };
    }
    if (!option.value.startsWith('-')) {
      const candidate = tokens
        ? await exactScriptCandidate(option.value, cwd)
        : await resolveScriptCandidate(text, option.start, cwd);
      if (candidate?.exists) {
        return { ambiguous: false, writer: candidate.isEntry };
      }
      if (/\.[cm]?js$/i.test(option.value)) {
        return { ambiguous: true, writer: true };
      }
      continue;
    }
    const optionName = option.value.split('=', 1)[0];
    if (
      ['--check', '-c', '-e', '--eval', '-p', '--print', '--run'].includes(optionName)
      || /^-[ep].+/.test(option.value)
    ) {
      return { ambiguous: false, writer: false };
    }
    if (option.value.includes('=')) continue;
    if (/^-[rC].+/.test(option.value)) continue;
    if (capabilities.has(option.value)) {
      const value = nextToken();
      if (!value) return { ambiguous: false, writer: false };
    }
  }
};

export const discoverLegacyWriterInventory = async ({
  controlRoot = null,
  executableProbe = null,
  platform = process.platform,
  darwinLsofCommand = DARWIN_LSOF,
  darwinCwdCommand = DARWIN_LSOF,
  darwinLibprocCommand = '/usr/bin/python3',
  strongIdentityInventory = strongProcessIdentityInventory,
  argvProbe = processArgv,
  cwdProbe = processCwdObservation,
  onInventoryBarrier = null,
  signal = null,
} = {}) => {
  throwIfInventoryAborted(signal);
  if (platform === 'win32' && !isNativeWindows()) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'native Windows process executable inventory requires a native Windows host',
      { retryable: false },
    );
  }
  const fireBarrier = async (stage, details = {}) => {
    throwIfInventoryAborted(signal);
    if (typeof onInventoryBarrier === 'function') {
      await onInventoryBarrier(stage, details);
    }
    throwIfInventoryAborted(signal);
  };
  // Parse capabilities before taking the first PID snapshot. Otherwise the
  // one-shot `node --help` probe appears as transient process churn.
  await nodeOptionCapabilities();
  throwIfInventoryAborted(signal);
  const initialList = await processListSnapshot(signal);
  if (!initialList.ok) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'process inventory is unavailable; cannot prove all active relay writers are guarded',
      { retryable: false },
    );
  }
  const initialCommands = new Map(
    initialList.processes.map(({ pid, command }) => [pid, command]),
  );
  const inventoriedPids = initialList.pids;
  const inventoriedPidSet = new Set(inventoriedPids);
  const initialKernelNames = await processKernelNameSnapshot(signal);
  if (!initialKernelNames.ok) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'process PID set is unavailable at initial-kernel-identity',
      { retryable: false, stage: 'initial-kernel-identity' },
    );
  }
  const initialNodePids = [];
  for (const pid of inventoriedPids) {
    const kernelName = initialKernelNames.names.get(pid);
    if (kernelName && isNodeExecutablePath(kernelName)) {
      initialNodePids.push(pid);
      continue;
    }
    if (!commandLooksLikeNode(initialCommands.get(pid))) continue;
    // Linux 上的 Node 会把主线程改名为 "MainThread",ps ucomm 因此不叫 node;
    // 命令行本身可解析为 node 时,该 kernel name 仍视为确认。
    if (kernelName === 'MainThread') {
      initialNodePids.push(pid);
      continue;
    }
    coordinatorFailure(
      'writer_coverage_unknown',
      `initial Node writer candidate identity is unverified for pid ${pid}: ${
        kernelName
          ? `kernel name ${kernelName} does not confirm Node`
          : 'kernel name is unavailable'
      }`,
      { retryable: false, pid, stage: 'initial-kernel-identity' },
    );
  }
  const initialNodePidSet = new Set(initialNodePids);
  const addedInitialNodePids = [];
  for (const [pid, kernelName] of initialKernelNames.names) {
    if (
      !isNodeExecutablePath(kernelName)
      || initialNodePidSet.has(pid)
    ) continue;
    addedInitialNodePids.push({ pid, kernelName });
  }
  if (addedInitialNodePids.length > 0) {
    coordinatorFailure(
      'writer_coverage_unknown',
      `process Node writer candidate PID set is not safely closed at initial-kernel-identity: added=[${addedInitialNodePids
        .slice(0, 20)
        .map(({ pid, kernelName }) => `${pid}:${kernelName}`)
        .join(',')}] removed=[]`,
      {
        retryable: false,
        transient: true,
        difference: {
          added: addedInitialNodePids.map(({ pid }) => pid),
          removed: [],
        },
        stage: 'initial-kernel-identity',
      },
    );
  }
  const assertProcessListClosed = (snapshot, stage) => {
    if (!snapshot.ok) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `process PID set is unavailable at ${stage}`,
        { retryable: false, stage },
      );
    }
    const commands = new Map(
      snapshot.processes.map(({ pid, command }) => [pid, command]),
    );
    const removed = initialNodePids.filter((pid) => !commands.has(pid));
    const added = [];
    for (const { pid, command } of snapshot.processes) {
      if (initialNodePidSet.has(pid)) continue;
      if (commandLooksLikeNode(command)) added.push({ pid, command });
    }
    if (added.length > 0 || removed.length > 0) {
      const describeAdded = ({ pid, command }) => (
        `${pid}:${command || 'unknown'}${inventoriedPidSet.has(pid)
          ? ' (initial non-Node)'
          : ' (new pid)'}`
      );
      const describeRemoved = (pid) => (
        `${pid}:${initialCommands.get(pid) || 'unknown'}`
      );
      coordinatorFailure(
        'writer_coverage_unknown',
        `process Node writer candidate PID set is not safely closed at ${stage}: added=[${added
          .slice(0, 20)
          .map(describeAdded)
          .join(',')}] removed=[${removed
          .slice(0, 20)
          .map(describeRemoved)
          .join(',')}]`,
        {
          retryable: false,
          transient: true,
          difference: {
            added: added.map(({ pid }) => pid),
            removed,
          },
          stage,
        },
      );
    }
    for (const pid of initialNodePids) {
      const current = commands.get(pid) ?? null;
      if (current === (initialCommands.get(pid) ?? null)) continue;
      coordinatorFailure(
        'writer_coverage_unknown',
        `command fingerprint changed at ${stage} for pid ${pid}`,
        { retryable: false, transient: true, pid, stage },
      );
    }
    return commands;
  };
  const assertKernelNamesClosed = (snapshot, stage) => {
    if (!snapshot.ok) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `process PID set is unavailable at ${stage}`,
        { retryable: false, stage },
      );
    }
    const removed = [];
    for (const pid of initialNodePids) {
      if (!snapshot.names.has(pid)) {
        removed.push(pid);
        continue;
      }
      if (snapshot.names.get(pid) === initialKernelNames.names.get(pid)) continue;
      coordinatorFailure(
        'writer_coverage_unknown',
        `process executable fingerprint changed at ${stage} for pid ${pid}`,
        { retryable: false, pid, stage },
      );
    }
    const added = [];
    for (const [pid, kernelName] of snapshot.names) {
      if (
        !isNodeExecutablePath(kernelName)
        || initialNodePidSet.has(pid)
      ) continue;
      added.push({ pid, kernelName });
    }
    if (added.length === 0 && removed.length === 0) return;
    coordinatorFailure(
      'writer_coverage_unknown',
      `process Node writer candidate PID set is not safely closed at ${stage}: added=[${added
        .slice(0, 20)
        .map(({ pid, kernelName }) => (
          `${pid}:${kernelName}${inventoriedPidSet.has(pid)
            ? ' (was non-Node)'
            : ' (new pid)'}`
        ))
        .join(',')}] removed=[${removed
        .slice(0, 20)
        .map((pid) => `${pid}:${initialKernelNames.names.get(pid) || 'unknown'}`)
        .join(',')}]`,
      {
        retryable: false,
        transient: true,
        difference: {
          added: added.map(({ pid }) => pid),
          removed,
        },
        stage,
      },
    );
  };
  const initialNonNodePids = inventoriedPids.filter((pid) => (
    !initialNodePidSet.has(pid)
  ));
  const currentUid = platform === 'darwin' && typeof process.getuid === 'function'
    ? process.getuid()
    : null;
  const initialOwnerUids = new Map();
  const foreignOwnerUids = new Map();
  const isValidOwnerUid = (uid) => (
    Number.isSafeInteger(uid) && uid >= 0 && uid <= 0xfffffffe
  );
  const ownershipMetadata = (identity) => {
    const ownerUids = identity?.ownerUids;
    const excludedPids = identity?.excludedPids;
    if (ownerUids === undefined && excludedPids === undefined) return null;
    return { ownerUids, excludedPids };
  };
  const assertOwnershipMetadataShape = (metadata, stage) => {
    if (
      !(metadata.ownerUids instanceof Map)
      || !(metadata.excludedPids instanceof Set)
      || !isValidOwnerUid(currentUid)
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `Darwin process owner identity metadata is malformed at ${stage}`,
        { retryable: false, stage },
      );
    }
    for (const pid of metadata.ownerUids.keys()) {
      if (!initialNodePidSet.has(pid)) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin process owner identity contains unexpected pid ${pid} at ${stage}`,
          { retryable: false, stage, pid },
        );
      }
    }
    for (const pid of metadata.excludedPids) {
      if (!initialNodePidSet.has(pid)) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin excluded process identity contains unexpected pid ${pid} at ${stage}`,
          { retryable: false, stage, pid },
        );
      }
    }
  };
  const initializeOwnerBaseline = (identity) => {
    if (platform !== 'darwin') return;
    const metadata = ownershipMetadata(identity);
    if (!metadata) return;
    assertOwnershipMetadataShape(metadata, 'initial');
    for (const pid of initialNodePids) {
      const uid = metadata.ownerUids.get(pid);
      const excluded = metadata.excludedPids.has(pid);
      if (excluded) {
        if (!isValidOwnerUid(uid) || uid === currentUid) {
          coordinatorFailure(
            'writer_coverage_unknown',
            `Darwin process ${pid} cannot be excluded without a verified foreign owner uid at initial`,
            { retryable: false, pid },
          );
        }
        foreignOwnerUids.set(pid, uid);
        initialOwnerUids.set(pid, uid);
      } else if (uid !== undefined) {
        if (!isValidOwnerUid(uid) || uid !== currentUid) {
          coordinatorFailure(
            'writer_coverage_unknown',
            `Darwin process owner uid is inconsistent for pid ${pid} at initial`,
            { retryable: false, pid },
          );
        }
        initialOwnerUids.set(pid, uid);
      }
    }
  };
  const assertOwnershipClosed = (identity, stage) => {
    if (platform !== 'darwin') return;
    const metadata = ownershipMetadata(identity);
    if (!metadata) {
      if (initialOwnerUids.size > 0 || foreignOwnerUids.size > 0) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin process owner identity metadata is unavailable at ${stage}`,
          { retryable: false, stage },
        );
      }
      return;
    }
    assertOwnershipMetadataShape(metadata, stage);
    for (const pid of initialNodePids) {
      const uid = metadata.ownerUids.get(pid);
      const excluded = metadata.excludedPids.has(pid);
      if (uid !== undefined && !isValidOwnerUid(uid)) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin process owner uid is invalid at ${stage} for pid ${pid}`,
          { retryable: false, stage, pid },
        );
      }
      if (excluded && (!isValidOwnerUid(uid) || uid === currentUid)) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin process ${pid} cannot be excluded without a verified foreign owner uid at ${stage}`,
          { retryable: false, stage, pid },
        );
      }
      if (!excluded && uid !== undefined && uid !== currentUid) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin process owner uid is inconsistent at ${stage} for pid ${pid}`,
          { retryable: false, stage, pid },
        );
      }
      if (foreignOwnerUids.has(pid)) {
        if (!excluded || uid !== foreignOwnerUids.get(pid)) {
          coordinatorFailure(
            'writer_coverage_unknown',
            `Darwin process owner uid changed at ${stage} for pid ${pid}`,
            { retryable: false, transient: true, stage, pid },
          );
        }
      } else if (initialOwnerUids.has(pid)) {
        if (excluded || uid !== initialOwnerUids.get(pid)) {
          coordinatorFailure(
            'writer_coverage_unknown',
            `Darwin process owner uid changed at ${stage} for pid ${pid}`,
            { retryable: false, transient: true, stage, pid },
          );
        }
      } else if (excluded) {
        coordinatorFailure(
          'writer_coverage_unknown',
          `Darwin process owner uid changed at ${stage} for pid ${pid}`,
          { retryable: false, transient: true, stage, pid },
        );
      }
    }
  };
  const observeCwdBatch = async (pids) => {
    const observations = new Map();
    if (pids.length === 0) return observations;
    if (cwdProbe === processCwdObservation && platform === 'darwin') {
      for (let offset = 0; offset < pids.length; offset += 128) {
        const chunk = pids.slice(offset, offset + 128);
        const result = await spawnCapture(darwinCwdCommand, [
          '-a',
          '-d',
          'cwd',
          '-p',
          chunk.join(','),
          '-Fn',
        ], { signal });
        throwIfInventoryAborted(signal);
        for (const pid of chunk) {
          observations.set(pid, darwinCwdObservation(result, pid));
        }
      }
      return observations;
    }
    for (const pid of pids) {
      observations.set(pid, await cwdProbe(pid, { platform, signal }));
    }
    return observations;
  };
  await fireBarrier('after-initial-inventory', {
    pids: inventoriedPids,
  });
  const initialIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  if (!initialIdentity.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'initial strong process start identities are unavailable; active Relay writers cannot be excluded',
      { retryable: false },
    );
  }
  initializeOwnerBaseline(initialIdentity);
  const nonForeignNodePids = initialNodePids.filter(
    (pid) => !foreignOwnerUids.has(pid),
  );
  const executableInventory = await processExecutableInventory(nonForeignNodePids, {
    executableProbe,
    platform,
    darwinLsofCommand,
    darwinLibprocCommand,
    signal,
  });
  if (!executableInventory.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'process executable inventory is unavailable; active Relay writers cannot be excluded',
      { retryable: false },
    );
  }
  const probedList = await processListSnapshot(signal);
  assertProcessListClosed(probedList, 'post-executable-probe');
  const probedKernelNames = await processKernelNameSnapshot(signal);
  assertKernelNamesClosed(
    probedKernelNames,
    'post-executable-probe-kernel-identity',
  );
  const probedIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  if (!probedIdentity.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'post-probe strong process start identities are unavailable; active Relay writers cannot be excluded',
      { retryable: false },
    );
  }
  assertOwnershipClosed(probedIdentity, 'post-executable-probe');
  const unresolved = [];
  const verifiedExecutables = new Map();
  for (const pid of initialNodePids) {
    if (foreignOwnerUids.has(pid)) continue;
    const executable = executableInventory.executables.get(pid);
    const beforeToken = initialIdentity.tokens.get(pid);
    const afterToken = probedIdentity.tokens.get(pid);
    const observation = executableInventory.observations.get(pid);
    if (!executable) {
      const reason = processAlive(pid)
        ? executableInventory.misses.get(pid) || 'executable_identity_unknown'
        : 'process_exited_before_executable_probe';
      coordinatorFailure(
        'writer_coverage_unknown',
        `process executable identity is unavailable for live pid ${pid}: ${reason}`,
        { retryable: false, pid, reason },
      );
    }
    let reason = null;
    if (beforeToken !== afterToken) {
      reason = 'process_identity_changed';
    } else if (!isStrongProcessStartToken(beforeToken, { platform })) {
      reason = 'process_identity_unavailable';
    } else if (
      observation?.startToken
      && observation.startToken !== beforeToken
    ) {
      reason = 'stale_executable_snapshot';
    }
    if (reason) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `process executable identity is not bound to a stable live process for pid ${pid}: ${reason}`,
        { retryable: false, pid, reason },
      );
    }
    verifiedExecutables.set(pid, {
      executable,
      startToken: beforeToken,
    });
  }

  const verifiedPids = [...verifiedExecutables.keys()];
  const verifiedNodePids = verifiedPids.filter((pid) => (
    isNodeExecutablePath(verifiedExecutables.get(pid)?.executable)
  ));
  const finalIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  if (!finalIdentity.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'final strong process start identities are unavailable; active Relay writers cannot be excluded',
      { retryable: false },
    );
  }
  assertOwnershipClosed(finalIdentity, 'final');
  for (const pid of verifiedPids) {
    const record = verifiedExecutables.get(pid);
    const token = finalIdentity.tokens.get(pid);
    if (token !== record.startToken) {
      unresolved.push({
        pid,
        reason: token
          ? 'process_identity_changed'
          : processAlive(pid)
            ? 'process_identity_unavailable'
            : 'process_exited',
      });
    }
  }
  if (unresolved.length > 0) {
    const detail = unresolved
      .slice(0, 20)
      .map(({ pid, reason }) => `${pid}:${reason}`)
      .join(', ');
    coordinatorFailure(
      'writer_coverage_unknown',
      `process lifecycle changed before writer classification: ${detail}`,
      { retryable: false, unresolved },
    );
  }

  const classificationList = await processListSnapshot(signal);
  const classificationCommands = assertProcessListClosed(
    classificationList,
    'before-writer-classification',
  );
  const classificationKernelNames = await processKernelNameSnapshot(signal);
  assertKernelNamesClosed(
    classificationKernelNames,
    'before-writer-classification-kernel-identity',
  );
  const classificationCwdObservations = await observeCwdBatch(verifiedNodePids);
  const nodeClassifications = [];
  for (const pid of verifiedPids) {
    const record = verifiedExecutables.get(pid);
    if (!isNodeExecutablePath(record.executable)) continue;
    const command = classificationCommands.get(pid) || null;
    if (!command) {
      await fireBarrier('command-miss', { pid, command });
      const rebindIdentity = await strongIdentityInventory([pid], { platform, signal });
      const rebindExecutable = await processExecutableInventory([pid], {
        executableProbe,
        platform,
        darwinLsofCommand,
        darwinLibprocCommand,
        signal,
      });
      coordinatorFailure(
        'writer_coverage_unknown',
        !rebindIdentity.trusted || !rebindExecutable.trusted
          ? `command decision identity is unavailable for pid ${pid}`
          : rebindIdentity.tokens.get(pid) !== record.startToken
            || rebindExecutable.executables.get(pid) !== record.executable
            ? `command decision identity changed for pid ${pid}`
            : `command identity is unavailable for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    const cwdObservation = requireCwdObservation({
      observation: classificationCwdObservations.get(pid),
      pid,
      platform,
    });
    const cwd = cwdObservation.cwd;
    const argvObservation = requireArgvObservation({
      observation: await argvProbe(pid, { platform, signal }),
      pid,
      platform,
    });
    const argv = argvObservation.state === 'ok' ? argvObservation.argv : null;
    const classification = await isDirectRelayEntryExecution(command, {
      argv,
      cwd,
      executable: record.executable,
    });
    nodeClassifications.push({
      pid,
      record,
      cwd,
      cwdObservation,
      command,
      argv,
      argvObservation,
      classification,
    });
  }

  if (initialNonNodePids.length > 0) {
    await fireBarrier('non-node-skip', {
      pids: initialNonNodePids,
    });
  }
  const classificationFalse = nodeClassifications.filter(
    ({ classification }) => !classification.writer,
  );
  if (classificationFalse.length > 0) {
    await fireBarrier('classification-false', {
      pids: classificationFalse.map(({ pid }) => pid),
    });
  }
  await fireBarrier('before-final-closure', {
    pids: [...verifiedExecutables.keys()],
  });

  const finalList = await processListSnapshot(signal);
  const finalCommands = assertProcessListClosed(
    finalList,
    'before-final-identity-rebind',
  );
  const finalKernelNames = await processKernelNameSnapshot(signal);
  assertKernelNamesClosed(
    finalKernelNames,
    'before-final-identity-rebind-kernel-identity',
  );
  const decisionPids = [...verifiedExecutables.keys()];
  const decisionIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  const decisionExecutables = await processExecutableInventory(verifiedNodePids, {
    executableProbe,
    platform,
    darwinLsofCommand,
    darwinLibprocCommand,
    signal,
  });
  if (!decisionIdentity.trusted || !decisionExecutables.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'process identity could not be rebound before inventory decisions',
      { retryable: false },
    );
  }
  assertOwnershipClosed(decisionIdentity, 'before-writer-decisions');
  for (const pid of decisionPids) {
    const record = verifiedExecutables.get(pid);
    const token = decisionIdentity.tokens.get(pid);
    const executable = decisionExecutables.executables.get(pid);
    const observation = decisionExecutables.observations.get(pid);
    const nodeRecord = isNodeExecutablePath(record.executable);
    let reason = null;
    if (!isStrongProcessStartToken(token, { platform })) {
      reason = processAlive(pid) ? 'process_identity_unavailable' : 'process_exited';
    } else if (token !== record.startToken) {
      reason = 'process_identity_changed';
    } else if (nodeRecord && !executable) {
      reason = decisionExecutables.misses.get(pid) || 'executable_identity_unknown';
    } else if (nodeRecord && executable !== record.executable) {
      reason = 'executable_changed';
    } else if (
      nodeRecord
      && observation?.startToken
      && observation.startToken !== token
    ) {
      reason = 'stale_executable_snapshot';
    }
    if (reason) unresolved.push({ pid, reason });
  }
  if (unresolved.length > 0) {
    const detail = unresolved
      .slice(0, 20)
      .map(({ pid, reason }) => `${pid}:${reason}`)
      .join(', ');
    coordinatorFailure(
      'writer_coverage_unknown',
      `process identity changed at the inventory decision boundary: ${detail}`,
      { retryable: false, unresolved },
    );
  }

  const finalNodePids = nodeClassifications.map(({ pid }) => pid);
  const finalCwdObservations = await observeCwdBatch(finalNodePids);
  const finalClassifications = [];
  for (const decision of nodeClassifications) {
    const {
      pid,
      record,
      cwdObservation: initialCwdObservation,
      argvObservation: initialArgvObservation,
      classification: initialClassification,
    } = decision;
    const command = finalCommands.get(pid) || null;
    const cwdObservation = requireCwdObservation({
      observation: finalCwdObservations.get(pid),
      pid,
      platform,
    });
    const cwd = cwdObservation.cwd;
    const argvObservation = requireArgvObservation({
      observation: await argvProbe(pid, { platform, signal }),
      pid,
      platform,
    });
    const argv = argvObservation.state === 'ok' ? argvObservation.argv : null;
    if (!command) {
      await fireBarrier('command-miss', { pid, command: null });
      const rebindIdentity = await strongIdentityInventory([pid], { platform, signal });
      const rebindExecutable = await processExecutableInventory([pid], {
        executableProbe,
        platform,
        darwinLsofCommand,
        darwinLibprocCommand,
        signal,
      });
      coordinatorFailure(
        'writer_coverage_unknown',
        !rebindIdentity.trusted || !rebindExecutable.trusted
          ? `final command decision identity is unavailable for pid ${pid}`
          : rebindIdentity.tokens.get(pid) !== record.startToken
            || rebindExecutable.executables.get(pid) !== record.executable
            ? `final command decision identity changed for pid ${pid}`
            : `final command identity is unavailable for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    if (!sameArgvObservation(initialArgvObservation, argvObservation)) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `raw argv changed at the inventory decision boundary for pid ${pid}`,
        { retryable: false, transient: true, pid },
      );
    }
    if (cwdObservation.cwd !== initialCwdObservation.cwd) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `cwd changed at the inventory decision boundary for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    const classification = await isDirectRelayEntryExecution(command, {
      argv,
      cwd,
      executable: record.executable,
    });
    if (
      classification.writer !== initialClassification.writer
      || classification.ambiguous !== initialClassification.ambiguous
    ) {
      if (!initialClassification.writer) {
        await fireBarrier('classification-false', { pid, command });
      }
      coordinatorFailure(
        'writer_coverage_unknown',
        `writer classification changed at the inventory decision boundary for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    finalClassifications.push({
      pid,
      record,
      cwd,
      cwdObservation,
      command,
      argv,
      argvObservation,
      classification,
    });
  }

  const postDecisionIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  if (!postDecisionIdentity.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'post-decision process identities are unavailable',
      { retryable: false },
    );
  }
  assertOwnershipClosed(postDecisionIdentity, 'post-decision');
  const postDecisionExecutables = await processExecutableInventory(verifiedNodePids, {
    executableProbe,
    platform,
    darwinLsofCommand,
    darwinLibprocCommand,
    signal,
  });
  if (!postDecisionExecutables.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'post-decision executable identities are unavailable',
      { retryable: false },
    );
  }
  for (const pid of verifiedPids) {
    const token = postDecisionIdentity.tokens.get(pid);
    const record = verifiedExecutables.get(pid);
    const executable = postDecisionExecutables.executables.get(pid);
    const observation = postDecisionExecutables.observations.get(pid);
    const nodeRecord = isNodeExecutablePath(record.executable);
    let reason = null;
    if (!isStrongProcessStartToken(token, { platform })) {
      reason = processAlive(pid) ? 'process_identity_unavailable' : 'process_exited';
    } else if (token && token !== record.startToken) {
      reason = 'process_identity_changed';
    } else if (nodeRecord && !executable) {
      reason = postDecisionExecutables.misses.get(pid) || 'executable_identity_unknown';
    } else if (nodeRecord && executable !== record.executable) {
      reason = 'executable_changed';
    } else if (
      nodeRecord
      && observation?.startToken
      && observation.startToken !== token
    ) {
      reason = 'stale_executable_snapshot';
    }
    if (reason) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `post-decision process identity changed for pid ${pid}: ${reason}`,
        { retryable: false, pid, reason },
      );
    }
  }

  const postDecisionList = await processListSnapshot(signal);
  const postDecisionCommands = assertProcessListClosed(
    postDecisionList,
    'post-decision',
  );
  const postDecisionKernelNames = await processKernelNameSnapshot(signal);
  assertKernelNamesClosed(
    postDecisionKernelNames,
    'post-decision-kernel-identity',
  );
  for (const pid of decisionPids) {
    if (finalCommands.get(pid) !== postDecisionCommands.get(pid)) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `post-decision command fingerprint changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
  }
  const postDecisionCwdObservations = await observeCwdBatch(
    finalClassifications.map(({ pid }) => pid),
  );
  for (const decision of finalClassifications) {
    const {
      pid,
      record,
      cwd,
      cwdObservation,
      command,
      classification,
    } = decision;
    const postCommand = postDecisionCommands.get(pid) || null;
    const postCwdObservation = requireCwdObservation({
      observation: postDecisionCwdObservations.get(pid),
      pid,
      platform,
    });
    const postCwd = postCwdObservation.cwd;
    const postArgvObservation = requireArgvObservation({
      observation: await argvProbe(pid, { platform, signal }),
      pid,
      platform,
    });
    const postArgv = postArgvObservation.state === 'ok'
      ? postArgvObservation.argv
      : null;
    const postClassification = postCommand
      ? await isDirectRelayEntryExecution(postCommand, {
          argv: postArgv,
          cwd: postCwd,
          executable: record.executable,
        })
      : null;
    if (
      !postCommand
      || postCommand !== command
      || postCwd !== cwd
      || postCwdObservation.cwd !== cwdObservation.cwd
      || !sameArgvObservation(postArgvObservation, decision.argvObservation)
      || postClassification.writer !== classification.writer
      || postClassification.ambiguous !== classification.ambiguous
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        sameArgvObservation(postArgvObservation, decision.argvObservation)
          ? `post-decision classification fingerprint changed for pid ${pid}`
          : `post-decision raw argv changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
  }

  const previousClosingList = await processListSnapshot(signal);
  assertProcessListClosed(previousClosingList, 'previous-closing-snapshot');
  const previousClosingKernelNames = await processKernelNameSnapshot(signal);
  assertKernelNamesClosed(
    previousClosingKernelNames,
    'previous-closing-kernel-identity',
  );
  await fireBarrier('after-previous-closing-pid-kernel-snapshot', {
    pids: [...verifiedExecutables.keys()],
  });
  const closingList = await processListSnapshot(signal);
  const closingCommands = assertProcessListClosed(
    closingList,
    'authoritative-closure',
  );
  const closingKernelNames = await processKernelNameSnapshot(signal);
  assertKernelNamesClosed(
    closingKernelNames,
    'authoritative-closure-kernel-identity',
  );
  const closingIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  if (!closingIdentity.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'authoritative-closure strong process identities are unavailable',
      { retryable: false },
    );
  }
  assertOwnershipClosed(closingIdentity, 'authoritative-closure');
  const closingExecutables = await processExecutableInventory(finalNodePids, {
    executableProbe,
    platform,
    darwinLsofCommand,
    darwinLibprocCommand,
    signal,
  });
  if (!closingExecutables.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'authoritative-closure executable identities are unavailable',
      { retryable: false },
    );
  }
  const closingCwdBatch = await observeCwdBatch(finalNodePids);
  const closingCwdObservations = new Map();
  for (const pid of finalNodePids) {
    closingCwdObservations.set(pid, requireCwdObservation({
      observation: closingCwdBatch.get(pid),
      pid,
      platform,
    }));
  }
  const closingArgv = new Map();
  for (const pid of finalNodePids) {
    closingArgv.set(pid, requireArgvObservation({
      observation: await argvProbe(pid, { platform, signal }),
      pid,
      platform,
    }));
  }
  for (const pid of decisionPids) {
    const record = verifiedExecutables.get(pid);
    const token = closingIdentity.tokens.get(pid);
    if (!isStrongProcessStartToken(token, { platform })) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `authoritative-closure strong process identity is unavailable for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    if (token !== record.startToken) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `authoritative-closure process identity changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
  }
  const authoritativeClassifications = [];
  for (const decision of finalClassifications) {
    const {
      pid,
      record,
      cwd,
      cwdObservation,
      command,
      argvObservation,
      classification,
    } = decision;
    const closingCommand = closingCommands.get(pid) ?? null;
    const closingCwdObservation = closingCwdObservations.get(pid);
    const closingCwd = closingCwdObservation.cwd;
    const closingProcessArgv = closingArgv.get(pid);
    const closingExecutable = closingExecutables.executables.get(pid);
    const closingObservation = closingExecutables.observations.get(pid);
    const closingArgvValue = closingProcessArgv.state === 'ok'
      ? closingProcessArgv.argv
      : null;
    if (
      closingCommand !== command
      || closingCwd !== cwd
      || closingCwdObservation.cwd !== cwdObservation.cwd
      || !sameArgvObservation(closingProcessArgv, argvObservation)
      || closingExecutable !== record.executable
      || (
        closingObservation?.startToken
        && closingObservation.startToken !== record.startToken
      )
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `authoritative-closure process state changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    const closingClassification = await isDirectRelayEntryExecution(closingCommand, {
      argv: closingArgvValue,
      cwd: closingCwd,
      executable: record.executable,
    });
    if (
      closingClassification.writer !== classification.writer
      || closingClassification.ambiguous !== classification.ambiguous
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `authoritative-closure classification changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    authoritativeClassifications.push({
      pid,
      record,
      cwd: closingCwd,
      cwdObservation: closingCwdObservation,
      command: closingCommand,
      argv: closingArgvValue,
      argvObservation: closingProcessArgv,
      classification: closingClassification,
    });
  }

  const terminalIdentity = await strongIdentityInventory(
    initialNodePids,
    { platform, signal },
  );
  if (!terminalIdentity.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'terminal seal strong process identities are unavailable',
      { retryable: false },
    );
  }
  assertOwnershipClosed(terminalIdentity, 'terminal-seal');
  const terminalExecutables = await processExecutableInventory(finalNodePids, {
    executableProbe,
    platform,
    darwinLsofCommand,
    darwinLibprocCommand,
    signal,
  });
  if (!terminalExecutables.trusted) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'terminal seal executable identities are unavailable',
      { retryable: false },
    );
  }
  const terminalCwdBatch = await observeCwdBatch(finalNodePids);
  const terminalCwdObservations = new Map();
  const terminalArgv = new Map();
  for (const pid of finalNodePids) {
    terminalCwdObservations.set(pid, requireCwdObservation({
      observation: terminalCwdBatch.get(pid),
      pid,
      platform,
    }));
    terminalArgv.set(pid, requireArgvObservation({
      observation: await argvProbe(pid, { platform, signal }),
      pid,
      platform,
    }));
  }
  const terminalKernelNames = await processKernelNameSnapshot(signal);
  const terminalList = await processListSnapshot(signal);
  assertKernelNamesClosed(
    terminalKernelNames,
    'terminal-seal-kernel-identity',
  );
  const terminalCommands = assertProcessListClosed(
    terminalList,
    'terminal-seal',
  );
  let terminalSealIdentity = null;
  if (platform === 'darwin') {
    terminalSealIdentity = await strongIdentityInventory(
      initialNodePids,
      { platform, signal },
    );
    if (!terminalSealIdentity.trusted) {
      coordinatorFailure(
        'writer_coverage_unknown',
        'terminal seal strong process identities are unavailable',
        { retryable: false },
      );
    }
    assertOwnershipClosed(terminalSealIdentity, 'terminal-seal-final');
  }
  for (const pid of decisionPids) {
    const record = verifiedExecutables.get(pid);
    const token = (terminalSealIdentity || terminalIdentity).tokens.get(pid);
    if (
      !isStrongProcessStartToken(token, { platform })
      || token !== record.startToken
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `terminal seal process identity changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
  }
  const terminalClassifications = [];
  for (const decision of authoritativeClassifications) {
    const {
      pid,
      record,
      cwd,
      cwdObservation,
      command,
      argvObservation,
      classification,
    } = decision;
    const terminalCommand = terminalCommands.get(pid) ?? null;
    const terminalCwdObservation = terminalCwdObservations.get(pid);
    const terminalCwd = terminalCwdObservation.cwd;
    const terminalProcessArgv = terminalArgv.get(pid);
    const terminalExecutable = terminalExecutables.executables.get(pid);
    const terminalObservation = terminalExecutables.observations.get(pid);
    const terminalArgvValue = terminalProcessArgv.state === 'ok'
      ? terminalProcessArgv.argv
      : null;
    if (
      terminalCommand !== command
      || terminalCwd !== cwd
      || terminalCwdObservation.cwd !== cwdObservation.cwd
      || !sameArgvObservation(terminalProcessArgv, argvObservation)
      || terminalExecutable !== record.executable
      || (
        terminalObservation?.startToken
        && terminalObservation.startToken !== record.startToken
      )
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `terminal seal process state changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    const terminalClassification = await isDirectRelayEntryExecution(terminalCommand, {
      argv: terminalArgvValue,
      cwd: terminalCwd,
      executable: record.executable,
    });
    if (
      terminalClassification.writer !== classification.writer
      || terminalClassification.ambiguous !== classification.ambiguous
    ) {
      coordinatorFailure(
        'writer_coverage_unknown',
        `terminal seal classification changed for pid ${pid}`,
        { retryable: false, pid },
      );
    }
    terminalClassifications.push({
      pid,
      record,
      cwd: terminalCwd,
      command: terminalCommand,
      classification: terminalClassification,
    });
  }

  return terminalClassifications
    .filter(({ classification }) => classification.writer)
    .map(({ pid, record, cwd, command, classification }) => ({
      pid,
      startToken: record.startToken,
      cwd,
      command,
      ambiguous: classification.ambiguous,
      ...(classification.ambiguous && controlRoot ? { controlRoot } : {}),
    }));
};

const registerCurrentWriter = async (controlRoot) => {
  const startToken = await strongProcessStartToken(process.pid);
  if (!startToken) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'current process start identity is unavailable; collaboration writes remain paused',
      { retryable: false },
    );
  }
  await registerLegacyWriter(controlRoot, {
    pid: process.pid,
    startToken,
  });
};

const processIdentityMatches = async (pid, startedAt) => {
  if (!processAlive(pid)) return false;
  if (!startedAt || startedAt === 'unknown') return true;
  const currentStartToken = await processStartToken(pid);
  if (!currentStartToken) return true;
  if (currentStartToken === startedAt) return true;
  return !(
    isStrongProcessStartToken(currentStartToken)
    && isStrongProcessStartToken(startedAt)
  );
};

const readLiveCoordinatorOwner = async (paths) => {
  const info = await lstat(paths.lockPath).catch(() => null);
  if (
    !info?.isFile()
    || info.isSymbolicLink()
    || (
      !isNativeWindows()
      && (
        (typeof process.getuid === 'function' && info.uid !== process.getuid())
        || (info.mode & 0o777) !== PRIVATE_FILE_MODE
      )
    )
  ) {
    return null;
  }
  let ownership;
  try {
    ownership = JSON.parse(await readFile(paths.lockPath, 'utf8'));
  } catch {
    return null;
  }
  if (
    ownership.ownerPid !== process.pid
    && await processIdentityMatches(ownership.ownerPid, ownership.ownerStartToken)
  ) {
    return ownership;
  }
  return null;
};

const safeTokenEqual = (left, right) => {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

const validateEndpoint = async (paths) => {
  if (paths.directoryIdentity) await assertPrivateEndpointLayout(paths);
  await ensurePrivateDirectory(path.dirname(paths.runtimeDir));
  await ensurePrivateDirectory(paths.runtimeDir);
  const info = await readJsonPrivate(paths.infoPath, 'coordinator_unavailable');
  const credential = await readJsonPrivate(paths.credentialPath, 'coordinator_unavailable');
  const ownership = await readJsonPrivate(paths.lockPath, 'coordinator_unavailable');
  if (paths.directoryIdentity) await assertPrivateEndpointLayout(paths);
  const recordedDirectoryIdentities = [
    info.directoryIdentity,
    credential.directoryIdentity,
    ownership.directoryIdentity,
  ];
  if (recordedDirectoryIdentities.some(Boolean)) {
    if (
      !paths.directoryIdentity
      || recordedDirectoryIdentities.some((identity) => (
        !directoryIdentityMatches(identity, paths.directoryIdentity)
      ))
    ) {
      coordinatorFailure(
        'endpoint_unsafe',
        'coordinator endpoint directory identity was replaced or is incomplete',
      );
    }
  }
  if (info.endpointIdentity && endpointIsExpired(info.endpointIdentity)) {
    coordinatorFailure('endpoint_expired', 'coordinator endpoint generation has expired', {
      retryable: false,
    });
  }
  const principalIdentity = await currentPrincipal();
  const expectedRootId = endpointRootId(paths.controlRoot);
  const expectedIdentity = info.endpointIdentity || createEndpointIdentity({
    principal: principalIdentity,
    rootSource: paths.controlRoot,
    ownerPid: info.ownerPid,
    ownerStartToken: info.ownerStartToken,
    generation: info.generation,
    expiresAt: info.expiresAt || new Date(Date.now() + DEFAULT_ENDPOINT_TTL_MS),
  });
  if (
    info.version !== PROTOCOL_VERSION
    || info.protocol !== PROTOCOL
    || info.controlRoot !== paths.controlRoot
    || info.ownerUid !== currentUid()
    || principalIdentity.id !== expectedIdentity.ownerPrincipal
    || expectedIdentity.rootId !== expectedRootId
    || expectedIdentity.ownerPid !== info.ownerPid
    || expectedIdentity.ownerStartToken !== info.ownerStartToken
    || expectedIdentity.generation !== info.generation
    || (info.endpointIdentity && expectedIdentity.expiresAt !== info.expiresAt)
    || expectedIdentity.localOnly !== true
    || (info.endpointIdentity && info.ownerPrincipal !== expectedIdentity.ownerPrincipal)
    || (info.endpointIdentity && info.rootId !== expectedIdentity.rootId)
    || info.socketPath !== paths.socketPath
    || credential.version !== PROTOCOL_VERSION
    || credential.controlRoot !== paths.controlRoot
    || credential.ownerUid !== currentUid()
    || (info.endpointIdentity
      && credential.ownerPrincipal !== expectedIdentity.ownerPrincipal)
    || (info.endpointIdentity && credential.rootId !== expectedIdentity.rootId)
    || credential.generation !== info.generation
    || (info.endpointIdentity
      && credential.ownerStartToken !== expectedIdentity.ownerStartToken)
    || (info.endpointIdentity && credential.expiresAt !== expectedIdentity.expiresAt)
    || (credential.endpointIdentity?.ownerPrincipal !== undefined
      && credential.endpointIdentity.ownerPrincipal !== expectedIdentity.ownerPrincipal)
    || ownership.controlRoot !== paths.controlRoot
    || ownership.ownerUid !== currentUid()
    || ownership.ownerPid !== info.ownerPid
    || ownership.ownerStartToken !== info.ownerStartToken
    || ownership.generation !== info.generation
    || (ownership.ownerPrincipal && ownership.ownerPrincipal !== expectedIdentity.ownerPrincipal)
    || (info.endpointIdentity && ownership.rootId !== expectedIdentity.rootId)
    || (info.endpointIdentity && ownership.expiresAt !== expectedIdentity.expiresAt)
    || (credential.endpointIdentity
      && !endpointIdentityMatches(credential.endpointIdentity, expectedIdentity))
    || (ownership.endpointIdentity
      && !endpointIdentityMatches(ownership.endpointIdentity, expectedIdentity))
  ) {
    coordinatorFailure('endpoint_identity_mismatch', 'coordinator endpoint identity does not match this root and uid');
  }
  assertPrivateEndpointAddress(paths.socketPath);
  if (isNativeWindows()) {
    if (!isWindowsNamedPipeAddress(paths.socketPath)) {
      coordinatorFailure(
        'endpoint_identity_mismatch',
        'coordinator endpoint address is not a private named pipe',
      );
    }
  } else {
    if (path.dirname(path.resolve(paths.socketPath)) !== path.resolve(paths.runtimeDir)) {
      coordinatorFailure('endpoint_identity_mismatch', 'coordinator endpoint address escaped its private root');
    }
    const socketInfo = await lstat(paths.socketPath).catch(() => null);
    if (!socketInfo?.isSocket()) {
      coordinatorFailure('coordinator_unavailable', 'coordinator socket is missing');
    }
    if (typeof process.getuid === 'function' && socketInfo.uid !== process.getuid()) {
      coordinatorFailure('endpoint_unsafe', 'coordinator socket is owned by another uid');
    }
    if ((socketInfo.mode & 0o777) !== PRIVATE_FILE_MODE) {
      coordinatorFailure('endpoint_unsafe', 'coordinator socket must have mode 0600');
    }
  }
  return {
    ...paths,
    ...info,
    endpointIdentity: expectedIdentity,
    token: credential.token,
  };
};

export const readCoordinatorEndpoint = async (controlRoot, {
  runtimeBaseDir = null,
} = {}) => {
  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  try {
    return await validateEndpoint(paths);
  } catch (error) {
    if (runtimeBaseDir || error?.code !== 'coordinator_unavailable') throw error;
    const legacyPaths = await legacyEndpointPaths(controlRoot);
    if (!await lstat(legacyPaths.infoPath).then(() => true, () => false)) throw error;
    return validateEndpoint(legacyPaths);
  }
};

const unixRequest = async ({
  socketPath,
  token,
  body,
  timeoutMs = 2_000,
}) => new Promise((resolve, reject) => {
  const socket = net.createConnection(socketPath);
  let settled = false;
  let buffer = '';
  const requiresPeerProof = isNativeWindows();
  const challenge = requiresPeerProof ? createWindowsPipeChallenge() : null;
  let awaitingPeerProof = requiresPeerProof;
  const finish = (error, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    if (error) reject(error);
    else resolve(value);
  };
  const timer = setTimeout(() => {
    finish(Object.assign(new CollabCoordinatorError(
      'coordinator_unavailable',
      'coordinator did not answer before the connection deadline',
      { retryable: true },
    )));
  }, timeoutMs);
  const writeRequest = () => {
    socket.write(`${JSON.stringify({
      protocol: PROTOCOL,
      version: PROTOCOL_VERSION,
      auth: {
        token,
        uid: currentUid(),
        pid: process.pid,
      },
      ...body,
    })}\n`);
  };
  socket.setEncoding('utf8');
  socket.on('connect', () => {
    if (awaitingPeerProof) {
      socket.write(`${JSON.stringify({
        protocol: PROTOCOL,
        version: PROTOCOL_VERSION,
        pipeAuthChallenge: challenge,
      })}\n`);
      return;
    }
    writeRequest();
  });
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_MESSAGE_BYTES) {
      finish(new CollabCoordinatorError('response_too_large', 'coordinator response exceeded the size limit'));
      return;
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    if (awaitingPeerProof) {
      awaitingPeerProof = false;
      let proofResponse;
      try {
        proofResponse = JSON.parse(buffer.slice(0, newline));
      } catch (error) {
        finish(new CollabCoordinatorError('invalid_coordinator_response', error.message));
        return;
      }
      if (
        proofResponse?.protocol !== PROTOCOL
        || proofResponse?.version !== PROTOCOL_VERSION
        || !verifyWindowsPipeServerProof(token, challenge, proofResponse?.authProof)
      ) {
        finish(new CollabCoordinatorError(
          'coordinator_unavailable',
          'coordinator named pipe peer did not prove private endpoint ownership',
          { retryable: true },
        ));
        return;
      }
      buffer = buffer.slice(newline + 1);
      writeRequest();
      return;
    }
    try {
      finish(null, JSON.parse(buffer.slice(0, newline)));
    } catch (error) {
      finish(new CollabCoordinatorError('invalid_coordinator_response', error.message));
    }
  });
  socket.on('error', (error) => {
    finish(Object.assign(new CollabCoordinatorError(
      'coordinator_unavailable',
      `cannot reach the local coordinator: ${error?.message || String(error)}`,
      { retryable: true },
    )));
  });
  socket.on('close', () => {
    if (!settled) {
      finish(new CollabCoordinatorError(
        'coordinator_unavailable',
        'coordinator closed before returning a response',
        { retryable: true },
      ));
    }
  });
});

export const callCoordinator = async (controlRoot, body, {
  token = null,
  timeoutMs = 2_000,
  runtimeBaseDir = null,
} = {}) => {
  const endpoint = await readCoordinatorEndpoint(controlRoot, { runtimeBaseDir });
  return unixRequest({
    socketPath: endpoint.socketPath,
    token: token ?? endpoint.token,
    body,
    timeoutMs,
  });
};

const receiptRejected = (action, code, message, requestId = null) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.REJECTED,
    code,
    message,
    requestId,
  });

const normalizeBrokerEntries = (brokers) => {
  if (!Array.isArray(brokers)) throw new TypeError('brokers must be an array');
  return brokers.map((broker, index) => {
    if (!broker || typeof broker !== 'object') {
      throw new TypeError(`brokers[${index}] must be an object`);
    }
    const id = String(broker.id || '').trim();
    if (!id) throw new TypeError(`brokers[${index}].id is required`);
    const identity = broker.identity;
    if (!identity || !['user', 'initiator', 'participant'].includes(identity.kind)) {
      throw new TypeError(`brokers[${index}].identity.kind is invalid`);
    }
    if (typeof identity.id !== 'string' || !identity.id.trim()) {
      throw new TypeError(`brokers[${index}].identity.id is required`);
    }
    if (
      identity.kind === 'participant'
      && (typeof identity.participantId !== 'string' || !identity.participantId.trim())
    ) {
      throw new TypeError(`brokers[${index}].identity.participantId is required`);
    }
    return {
      ...broker,
      id,
      identity: {
        ...identity,
        authenticated: true,
      },
      capabilities: broker.capabilities || {},
    };
  });
};

const ensureControlRun = async (store) => {
  try {
    await store.initializeRun(COORDINATOR_CONTROL_RUN, {
      startIntents: {},
    });
  } catch (error) {
    if (error?.code !== 'run_busy') throw error;
  }
};

const requestDigestOf = collabRequestDigest;

const startReceipt = (request, runId) =>
  makeCollabReceipt({
    action: 'start',
    status: COLLAB_STATUSES.ACCEPTED,
    requestId: request.requestId,
    details: {
      runId,
      statusLocation: null,
      request,
    },
  });

const kickScheduler = (scheduler, runId, pendingRuns) => {
  const tracked = new Promise((resolve) => {
    setImmediate(async () => {
      try {
        await scheduler.run(runId);
      } catch {
        // The scheduler persists effect_unknown or blocked state before returning errors.
      } finally {
        pendingRuns.delete(tracked);
        resolve();
      }
    });
  });
  pendingRuns.add(tracked);
};

const schedulerLifecycleReceipt = (action, request, result) => {
  if (result?.schemaVersion) return result;
  if (result?.status === 'blocked') {
    return makeCollabReceipt({
      action,
      status: result.blocked?.code === 'effect_unknown'
        ? COLLAB_STATUSES.EFFECT_UNKNOWN
        : COLLAB_STATUSES.WAITING,
      code: result.blocked?.code || 'blocked',
      message: result.blocked?.message || 'collaboration action is blocked',
      requestId: request.requestId || null,
      details: result,
    });
  }
  return makeCollabReceipt({
    action,
    status: result?.status === 'cancelled'
      ? COLLAB_STATUSES.CANCELLED
      : COLLAB_STATUSES.COMPLETED,
    requestId: request.requestId || null,
    details: {
      runId: result?.runId || request.runId,
      run: result,
    },
  });
};

const withoutCallRefs = (value) => {
  if (Array.isArray(value)) return value.map(withoutCallRefs);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !['callRef', 'call_ref'].includes(key))
      .map(([key, item]) => [key, withoutCallRefs(item)]),
  );
};

const projectStatusForIdentity = (snapshot, identity) => {
  const projected = clone(snapshot);
  const run = projected.run;
  if (!run || identity.kind !== 'participant') return projected;

  const participantId = identity.participantId || identity.id;
  const participant = (run.participants || []).find(
    (item) => item.participantId === participantId,
  ) || (run.constraints?.participants || []).find(
    (item) => item.participantId === participantId,
  );
  const allParticipants = (run.participants || []).length > 0
    ? run.participants
    : run.constraints?.participants || [];
  const uniqueSessionRef = participant?.sessionRef
    && allParticipants.filter((item) => item.sessionRef === participant.sessionRef).length === 1
    ? participant.sessionRef
    : null;
  const sessionKeys = new Set([
    participantId,
    uniqueSessionRef,
  ].filter(Boolean));
  const currentOwnNodeIds = new Set(
    (run.nodes || [])
      .filter((node) => node.participantId === participantId)
      .map((node) => node.nodeId),
  );
  const dependencyNodeIds = new Set();
  for (const node of run.nodes || []) {
    if (!currentOwnNodeIds.has(node.nodeId)) continue;
    for (const dependency of node.dependsOn || []) dependencyNodeIds.add(dependency);
    for (const dependency of node.inputRefs || []) dependencyNodeIds.add(dependency);
  }

  run.messages = (run.messages || []).filter(
    (message) => message.recipient === participantId,
  );
  run.turns = (run.turns || []).map((turn) => {
    if (turn.participantId === participantId) return turn;
    const shared = Object.fromEntries(
      [
        'turnId', 'nodeId', 'nodeRevision', 'participantId', 'attempt', 'status',
        'startedAt', 'completedAt', 'waitingOn', 'resultId',
      ].filter((key) => Object.hasOwn(turn, key)).map((key) => [key, turn[key]]),
    );
    return { ...shared, callRef: null };
  });
  run.results = (run.results || []).map((result) => {
    if (
      result.participantId === participantId
      || dependencyNodeIds.has(result.nodeId)
    ) {
      return result;
    }
    const shared = Object.fromEntries(
      [
        'resultId', 'nodeId', 'nodeRevision', 'participantId', 'turnId', 'attempt',
        'status', 'resultDigest', 'digest', 'artifactId', 'createdAt', 'acceptedAt',
      ].filter((key) => Object.hasOwn(result, key)).map((key) => [key, result[key]]),
    );
    return { ...shared, body: null };
  });
  if (run.scheduler) {
    run.scheduler.sessionHandles = Object.fromEntries(
      Object.entries(run.scheduler.sessionHandles || {})
        .filter(([sessionKey]) => sessionKeys.has(sessionKey)),
    );
    run.scheduler.executionSlots = Object.fromEntries(
      Object.entries(run.scheduler.executionSlots || {})
        .filter(([sessionKey]) => sessionKeys.has(sessionKey)),
    );
    run.scheduler.dispatchIntents = (run.scheduler.dispatchIntents || []).filter(
      (intent) => intent.participantId === participantId,
    );
  }
  return projected;
};

const invokeStart = async ({
  store,
  controlRoot,
  request,
  connection,
  authorizeStart,
}) => {
  const normalized = normalizeCollabRequest({ ...request, root: controlRoot });
  if (!normalized.ok) return normalized.receipt;
  const canonicalRequest = normalized.request;
  const idempotencyKey = collabIdempotencyKey({
    controlRoot,
    identity: connection.identity,
    request: canonicalRequest,
  });
  const controlDigest = requestDigestOf(canonicalRequest);
  await ensureControlRun(store);
  const control = await store.recover(COORDINATOR_CONTROL_RUN);
  let intent = control.state.startIntents?.[idempotencyKey] || null;
  if (intent && intent.requestDigest !== controlDigest) {
    return receiptRejected(
      'start',
      COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'start request digest changed for the same idempotency key',
      canonicalRequest.requestId,
    );
  }
  if (intent?.receipt?.status === COLLAB_STATUSES.ACCEPTED) {
    const recoveredRun = await store.recover(intent.runId);
    if (
      recoveredRun.state.run.status === 'preparing'
      || (intent.startGrant && !recoveredRun.state.startGrant)
    ) {
      await store.transact(intent.runId, {}, (state) => {
        state.run.status = 'active';
        if (!state.startGrant && intent.startGrant) {
          state.startGrant = clone(intent.startGrant);
          state.userId = intent.startGrant.userId;
        }
        return {
          state,
          events: [{ type: 'start_bound_recovered' }],
        };
      });
    }
    return clone(intent.receipt);
  }

  const approval = await authorizeStart({
    connection,
    request: canonicalRequest,
  });
  if (!approval?.approved) {
    return receiptRejected(
      'start',
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      approval?.message || 'protected broker did not approve this start request',
      canonicalRequest.requestId,
    );
  }
  if (canonicalRequest.constraints.returnTo === 'origin_chat') {
    return receiptRejected(
      'start',
      COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
      'this coordinator has no verified continuation for the initiating chat',
      canonicalRequest.requestId,
    );
  }
  const validated = validateCollabRequest(canonicalRequest, {
    trustedChannel: true,
    identity: connection.identity,
    capabilities: connection.capabilities,
    startGrant: approval.startGrant || null,
    requireStartGrantProof: connection.identity.kind === 'initiator',
    verifyStartGrant: approval.verifyStartGrant || null,
    now: Date.now(),
  });
  if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;

  if (
    validated.details.idempotencyKey !== idempotencyKey
    || requestDigestOf(validated.details.request) !== controlDigest
  ) {
    return receiptRejected(
      'start',
      COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'start request digest changed for the same idempotency key',
      canonicalRequest.requestId,
    );
  }
  let runId = intent?.runId || `run-${randomUUID()}`;
  if (!intent) {
    const prepared = await store.transact(COORDINATOR_CONTROL_RUN, {}, (state) => {
      const current = state.startIntents?.[idempotencyKey];
      if (current) {
        runId = current.runId;
        if (current.requestDigest !== controlDigest) {
          return {
            state,
            events: [],
            result: receiptRejected(
              'start',
              COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              'start request digest changed for the same idempotency key',
              canonicalRequest.requestId,
            ),
          };
        }
        return { state, events: [], result: clone(current) };
      }
      const next = {
        runId,
        status: 'preparing',
        request: validated.details.request,
        requestDigest: controlDigest,
        identity: {
          kind: connection.identity.kind,
          id: connection.identity.id,
        },
        startGrant: clone(approval.startGrant || null),
        userId: approval.startGrant?.userId || null,
        managedInitiator: createManagedInitiator(
          runId,
          connection.managedInitiator,
          canonicalRequest.constraints,
        ),
        preparedAt: new Date().toISOString(),
      };
      state.startIntents = {
        ...(state.startIntents || {}),
        [idempotencyKey]: next,
      };
      return {
        state,
        events: [{ type: 'start_preparing', runId }],
        result: clone(next),
      };
    });
    if (prepared?.schemaVersion) return prepared;
    intent = prepared;
  }
  runId = intent.runId;
  const approvedAt = Date.now();
  const approvalExpiresAt = Number.isSafeInteger(approval.startGrant?.expiresAt)
    ? approval.startGrant.expiresAt
    : approvedAt + 60_000;
  const startGrant = {
    userId: approval.startGrant?.userId
      || (connection.identity.kind === 'user' ? connection.identity.id : `broker:${connection.identity.id}`),
    initiatorId: connection.identity.id,
    controlRoot,
    constraintsDigest: collabConstraintsDigest(canonicalRequest.constraints),
    constraints: clone(canonicalRequest.constraints),
    expiresAt: Math.max(
      approvalExpiresAt + 1,
      approvedAt + COLLAB_RUN_GRANT_TTL_MS,
    ),
    generation: Number.isSafeInteger(approval.startGrant?.generation)
      ? approval.startGrant.generation
      : 1,
  };
  const startScope = approval.startScope
    ? clone(approval.startScope)
    : {
        mode: canonicalRequest.mode,
        task: canonicalRequest.task || null,
        taskTitle: null,
        constraintsDigest: startGrant.constraintsDigest,
      };
  if (
    startScope.mode !== canonicalRequest.mode
    || (startScope.task || null) !== (canonicalRequest.task || null)
    || startScope.constraintsDigest !== startGrant.constraintsDigest
  ) {
    return receiptRejected(
      'start',
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'protected broker approved a different collaboration scope',
      canonicalRequest.requestId,
    );
  }
  await store.initializeRun(runId, {
    run: {
      runId,
      controlRoot,
      mode: canonicalRequest.mode,
      task: canonicalRequest.task || null,
      initiatorId: connection.identity.id,
      userId: startGrant.userId,
      participantId: connection.identity.participantId || connection.identity.id,
      planRevision: 0,
      currentCandidateId: null,
      constraints: canonicalRequest.constraints,
      participants: [],
      nodes: [],
      turns: [],
      messages: [],
      results: [],
      candidates: [],
      status: 'preparing',
      blocked: null,
      capabilities: connection.capabilities || null,
      claimGeneration: null,
      ...(intent.managedInitiator ? { managedInitiator: clone(intent.managedInitiator) } : {}),
    },
    startGrant,
    userId: startGrant?.userId || null,
    startScope,
    startApprovalExpiresAt: approvalExpiresAt,
    acceptedCommands: {},
    sequence: 0,
    cancelled: false,
  });

  if (canonicalRequest.mode === 'worktree') {
    try {
      await publishRootBinding({
        controlRoot,
        runId,
        mode: canonicalRequest.mode,
        task: canonicalRequest.task,
        initiatorId: connection.identity.id,
        deriveBinding: ({ controlRoot: root, task }) =>
          deriveManagedWorktreeBinding(root, task),
      });
    } catch (error) {
      await store.transact(COORDINATOR_CONTROL_RUN, {}, (state) => {
        const current = state.startIntents?.[idempotencyKey];
        if (current) {
          current.status = 'waiting';
          current.lastError = {
            code: error?.code || 'binding_publish_failed',
            message: error?.message || String(error),
            at: new Date().toISOString(),
          };
        }
        return {
          state,
          events: [{
            type: 'start_binding_waiting',
            runId,
            code: error?.code || 'binding_publish_failed',
          }],
        };
      });
      return makeCollabReceipt({
        action: 'start',
        status: [
          'binding_registry_unavailable',
          'claim_generation_missing',
          'stale_claim_generation',
          'binding_busy',
        ].includes(error?.code)
          ? COLLAB_STATUSES.WAITING
          : COLLAB_STATUSES.REJECTED,
        code: error?.code || 'binding_publish_failed',
        message: error?.message || String(error),
        requestId: canonicalRequest.requestId,
        details: {
          runId,
          retryable: true,
        },
      });
    }
  }

  await store.transact(runId, {}, (state) => {
    if (!state.startGrant && approval.startGrant) {
      state.startGrant = clone(approval.startGrant);
      state.userId = approval.startGrant.userId;
    }
    if (state.run.status === 'active') {
      return { state, events: [] };
    }
    state.run.status = 'active';
    return {
      state,
      events: [{ type: 'start_bound' }],
    };
  });
  const finalized = await store.transact(
    COORDINATOR_CONTROL_RUN,
    { idempotencyKey, requestDigest: controlDigest },
    (state) => {
      const current = state.startIntents?.[idempotencyKey];
      if (current?.receipt) {
        return { state, events: [], result: clone(current.receipt) };
      }
      const accepted = startReceipt(canonicalRequest, runId);
      accepted.details.statusLocation = path.join(controlRoot, COLLAB_REL, runId);
      if (current?.managedInitiator) {
        accepted.details.returnTo = {
          kind: 'managed',
          recipient: connection.identity.id,
          adapterId: current.managedInitiator.participant.adapterId,
        };
      }
      state.startIntents = {
        ...(state.startIntents || {}),
        [idempotencyKey]: {
          ...(current || {}),
          runId,
          status: 'accepted',
          request: canonicalRequest,
          requestDigest: controlDigest,
          acceptedAt: new Date().toISOString(),
          receipt: accepted,
        },
      };
      return {
        state,
        events: [{ type: 'start_accepted', runId }],
        receipt: accepted,
        result: accepted,
      };
    },
  );
  return finalized;
};

const settleCancelledRunRootBinding = async ({
  controlRoot,
  store,
  scheduler,
  runId,
}) => {
  const reconciliation = await scheduler.reconcileCancelledTurns(runId);
  if (reconciliation?.status === 'blocked') {
    throw new CollabCoordinatorError(
      reconciliation.blocked?.code || 'cancel_termination_unknown',
      reconciliation.blocked?.message || `collaboration run ${runId} still has unresolved cancellation evidence`,
      { evidence: reconciliation.blocked?.evidence || null },
    );
  }
  const recovered = await store.recover(runId);
  const state = recovered.state;
  if (
    state.cancelled !== true
    || state.cancelling === true
    || state.run?.status !== 'cancelled'
    || state.run?.mode !== 'worktree'
  ) {
    return null;
  }
  if (state.finalize && state.finalize.status !== 'cancelled') {
    throw new CollabCoordinatorError(
      'cancel_finalize_pending',
      `collaboration run ${runId} still has finalizer status ${state.finalize.status}`,
    );
  }
  const unfinished = state.run.turns.find((turn) => (
    ['active', 'waiting', 'effect_unknown', 'permission_required', 'cancelling', 'capturing'].includes(turn.status)
    || (
      turn.status === 'cancelled'
      && !scheduler.hasValidTerminationProof(turn.terminationEvidence, {
        runId,
        turnId: turn.turnId,
        ...scheduler.terminationProofContext(state, turn.turnId),
      })
    )
  ));
  if (unfinished) {
    throw new CollabCoordinatorError('cancel_termination_unknown', `turn ${unfinished.turnId} has no terminal evidence`);
  }
  return settleRootBinding({
    controlRoot,
    runId,
    task: state.run.task,
    reason: 'coordinator verified cancellation',
    requireCurrentGeneration: true,
    allowMissing: true,
  });
};

const beginCancelSettlement = async ({
  store,
  runId,
  request,
}) => {
  const requestDigest = collabRequestDigest(request);
  const recovered = await store.recover(runId);
  const pending = recovered.state.cancelSettlement || null;
  const pendingRequest = (
    pending?.request
    && typeof pending.request === 'object'
    && !Array.isArray(pending.request)
    && pending.request.runId === runId
  ) ? pending.request : null;
  const pendingDigest = pendingRequest
    ? (pending.requestDigest || collabRequestDigest(pendingRequest))
    : null;
  if (pending?.status === 'settled' && pending.receipt) {
    if (pendingDigest && pendingDigest !== requestDigest) {
      return {
        conflict: true,
        current: clone(pending),
      };
    }
    return {
      intent: clone(pending),
      receipt: clone(pending.receipt),
    };
  }
  let indexed = null;
  if (pendingRequest && pendingDigest) {
    indexed = await recordSettlementIndexEntry({
      controlRoot: store.controlRoot,
      runId,
      request: pendingRequest,
      requestDigest: pendingDigest,
      status: 'pending',
    });
    if (
      indexed.conflict
      && indexed.current?.requestDigest !== pendingDigest
    ) {
      throw new CollabCoordinatorError(
        'cancel_settlement_index_conflict',
        `settlement index for ${runId} conflicts with its durable pending request`,
        {
          runId,
          pendingDigest,
          indexed: indexed.current || null,
        },
      );
    }
  }
  if (pendingDigest && pendingDigest !== requestDigest) {
    return {
      conflict: true,
      current: clone(pending),
    };
  }
  if (!indexed) {
    indexed = await recordSettlementIndexEntry({
      controlRoot: store.controlRoot,
      runId,
      request,
      requestDigest,
      status: 'pending',
    });
  }
  if (indexed?.conflict) {
    return {
      conflict: true,
      current: clone(indexed.current),
    };
  }
  const completed = await store.transact(runId, {}, (state) => {
    const current = state.cancelSettlement || null;
    if (
      current
      && current.requestDigest !== requestDigest
    ) {
      return {
        state,
        result: {
          conflict: true,
          current: clone(current),
        },
      };
    }
    if (current?.status === 'settled' && current.receipt) {
      return {
        state,
        result: {
          intent: clone(current),
          receipt: clone(current.receipt),
        },
      };
    }
    const now = new Date().toISOString();
    const next = {
      version: 1,
      requestId: request.requestId || null,
      requestDigest,
      status: 'pending',
      requestedAt: current?.requestedAt || now,
      lastAttemptAt: now,
      attempts: (current?.attempts || 0) + 1,
      settledAt: null,
      bindingStatus: null,
      bindingId: null,
      lastError: null,
      receipt: null,
      request: clone(request),
    };
    state.cancelSettlement = next;
    return {
      state,
      events: [{
        type: current ? 'cancel_settlement_retried' : 'cancel_settlement_pending',
        requestId: next.requestId,
        attempt: next.attempts,
      }],
      result: { intent: clone(next), receipt: null },
    };
  });
  return completed;
};

const completeCancelSettlement = async ({
  store,
  runId,
  request,
  receipt,
  binding,
}) => {
  const requestDigest = collabRequestDigest(request);
  const settledAt = binding?.settledAt || new Date().toISOString();
  const bindingStatus = binding?.absent === true
    ? 'absent'
    : binding?.replayed === true
      ? 'replayed'
      : 'settled';
  const finalReceipt = clone(receipt);
  finalReceipt.details = {
    ...(finalReceipt.details || {}),
    cancelSettlement: {
      status: 'settled',
      bindingStatus,
      bindingId: binding?.bindingId || null,
      settledAt,
    },
  };
  return store.transact(runId, {}, (state) => {
    const current = state.cancelSettlement || null;
    if (
      current
      && current.requestDigest !== requestDigest
    ) {
      coordinatorFailure(
        'cancel_settlement_conflict',
        'cancel settlement evidence belongs to a different request',
      );
    }
    if (current?.status === 'settled' && current.receipt) {
      return { state, result: clone(current.receipt) };
    }
    state.cancelSettlement = {
      ...(current || {}),
      version: 1,
      requestId: request.requestId || current?.requestId || null,
      requestDigest,
      status: 'settled',
      settledAt,
      bindingStatus,
      bindingId: binding?.bindingId || null,
      lastError: null,
      receipt: clone(finalReceipt),
    };
    return {
      state,
      events: [{
        type: 'cancel_settlement_completed',
        requestId: state.cancelSettlement.requestId,
        bindingStatus,
        bindingId: state.cancelSettlement.bindingId,
      }],
      result: clone(finalReceipt),
    };
  });
  await removeSettlementIndexEntry({
    controlRoot: store.controlRoot,
    runId,
  });
  return completed;
};

const markCancelSettlementWaiting = async ({
  store,
  runId,
  error,
}) => {
  const waiting = await store.transact(runId, {}, (state) => {
    const current = state.cancelSettlement || null;
    if (current?.status === 'settled') {
      return { state, result: clone(current) };
    }
    state.cancelSettlement = {
      ...(current || {}),
      version: 1,
      status: 'pending',
      lastAttemptAt: new Date().toISOString(),
      lastError: {
        code: error?.code || 'cancel_termination_unknown',
        message: error?.message || String(error),
      },
    };
    return {
      state,
      events: [{
        type: 'cancel_settlement_waiting',
        requestId: state.cancelSettlement.requestId || null,
        code: state.cancelSettlement.lastError.code,
      }],
      result: clone(state.cancelSettlement),
    };
  });
  const updated = await updateSettlementIndexEntry({
    controlRoot: store.controlRoot,
    runId,
    status: 'waiting',
    lastError: waiting.lastError || error,
  });
  if (updated.missing && waiting.request && waiting.requestDigest) {
    await recordSettlementIndexEntry({
      controlRoot: store.controlRoot,
      runId,
      request: waiting.request,
      requestDigest: waiting.requestDigest,
      status: 'waiting',
    });
  }
  return waiting;
};

const retryPendingCancelSettlements = async ({
  controlRoot,
  store,
  scheduler,
  finalizer,
}) => {
  const controlDir = await store.runDir(COORDINATOR_CONTROL_RUN);
  const controlLedger = await lstat(path.join(controlDir, 'ledger.log')).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (controlLedger) await store.recover(COORDINATOR_CONTROL_RUN);
  const census = await settlementRecoveryCensus(controlRoot);
  const results = [];
  for (const target of census.targets) {
    const runId = target.runId;
    let recovered;
    try {
      recovered = await store.recover(runId);
    } catch (error) {
      if (target.activeBinding) {
        throw new CollabCoordinatorError(
          'binding_recovery_census_failed',
          `active binding ${target.activeBinding.bindingId} points to an unrecoverable run ${runId}: ${error?.message || String(error)}`,
          { runId, binding: target.activeBinding, cause: error },
        );
      }
      if (target.indexEntry) {
        throw new CollabCoordinatorError(
          'cancel_settlement_census_failed',
          `cannot recover collaboration run ${runId} from the settlement index: ${error?.message || String(error)}`,
          { runId, settlement: target.indexEntry, cause: error },
        );
      }
      continue;
    }
    const settlement = recovered.state.cancelSettlement;
    if (settlement == null || settlement.status !== 'pending') {
      if (target.indexEntry) {
        if (!target.activeBinding) {
          await removeSettlementIndexEntry({ controlRoot, runId });
          continue;
        }
        if (
          !target.indexEntry.request
          || typeof target.indexEntry.request !== 'object'
          || target.indexEntry.request.runId !== runId
          || collabRequestDigest(target.indexEntry.request)
            !== target.indexEntry.requestDigest
        ) {
          throw new CollabCoordinatorError(
            'cancel_settlement_census_failed',
            `settlement index entry for ${runId} does not contain its exact durable request`,
            { runId, settlement: target.indexEntry },
          );
        }
        await store.transact(runId, {}, (state) => {
          if (state.cancelSettlement) {
            return {
              state,
              result: clone(state.cancelSettlement),
            };
          }
          state.cancelSettlement = {
            version: 1,
            requestId: target.indexEntry.requestId,
            requestDigest: target.indexEntry.requestDigest,
            status: 'pending',
            requestedAt: target.indexEntry.updatedAt,
            lastAttemptAt: null,
            attempts: target.indexEntry.attempts,
            settledAt: null,
            bindingStatus: null,
            bindingId: null,
            lastError: null,
            receipt: null,
            request: clone(target.indexEntry.request),
          };
          return {
            state,
            events: [{
              type: 'cancel_settlement_seeded_from_index',
              requestId: target.indexEntry.requestId,
            }],
            result: clone(state.cancelSettlement),
          };
        });
        recovered = await store.recover(runId);
      }
      if (recovered.state.cancelSettlement?.status !== 'pending') continue;
    }
    const pendingSettlement = recovered.state.cancelSettlement;
    if (
      !pendingSettlement.request
      || typeof pendingSettlement.request !== 'object'
      || pendingSettlement.request.runId !== runId
    ) {
      throw new CollabCoordinatorError(
        'cancel_settlement_census_failed',
        `pending settlement for ${runId} has no valid durable cancel request`,
        { runId, settlement: clone(pendingSettlement) },
      );
    }
    if (target.indexEntry) {
      await recordSettlementIndexEntry({
        controlRoot,
        runId,
        request: pendingSettlement.request,
        requestDigest: pendingSettlement.requestDigest || collabRequestDigest(pendingSettlement.request),
        status: 'pending',
      });
    }
    try {
      const schedulerResult = await scheduler.cancel(runId, {
        requestId: pendingSettlement.requestId || pendingSettlement.request.requestId || null,
      });
      let receipt = schedulerLifecycleReceipt('cancel', pendingSettlement.request, schedulerResult);
      if (receipt.status !== COLLAB_STATUSES.COMPLETED) {
        await markCancelSettlementWaiting({ store, runId, error: receipt });
        results.push({ runId, status: 'waiting' });
        continue;
      }
      const cancelledState = (await store.recover(runId)).state;
      if (
        cancelledState.finalize
        && cancelledState.finalize.status !== 'cancelled'
      ) {
        const finalizeCancel = await finalizer.cancel(runId, {
          requestId: pendingSettlement.requestId || pendingSettlement.request.requestId || null,
          reason: 'coordinator resumed cancellation settlement',
          settleBinding: false,
        });
        if (finalizeCancel?.status !== COLLAB_STATUSES.COMPLETED) {
          await markCancelSettlementWaiting({
            store,
            runId,
            error: {
              code: finalizeCancel?.code || 'cancel_finalize_pending',
              message: finalizeCancel?.message
                || `finalizer status ${cancelledState.finalize.status} is not cancelled`,
            },
          });
          results.push({ runId, status: 'waiting' });
          continue;
        }
      }
      const binding = await settleCancelledRunRootBinding({
        controlRoot,
        store,
        scheduler,
        runId,
      });
      if (!binding) {
        await markCancelSettlementWaiting({
          store,
          runId,
          error: {
            code: 'cancel_binding_settlement_pending',
            message: 'cancellation is committed but binding settlement is not complete',
          },
        });
        results.push({ runId, status: 'waiting' });
        continue;
      }
      receipt = await completeCancelSettlement({
        store,
        runId,
        request: pendingSettlement.request,
        receipt,
        binding,
      });
      results.push({ runId, status: receipt.status });
    } catch (error) {
      try {
        await markCancelSettlementWaiting({ store, runId, error });
      } catch (persistError) {
        throw new CollabCoordinatorError(
          'cancel_settlement_waiting_persist_failed',
          `cannot persist waiting cancellation settlement for ${runId}: ${persistError?.message || String(persistError)}`,
          {
            runId,
            cause: persistError,
            originalError: {
              code: error?.code || null,
              message: error?.message || String(error),
            },
          },
        );
      }
      results.push({
        runId,
        status: 'waiting',
        code: error?.code || 'cancel_settlement_retry_failed',
      });
    }
  }
  return results;
};

const invokeReceipt = async ({
  store,
  scheduler,
  finalizer,
  controlRoot,
  request,
  connection,
  authorizeStart,
  scheduleRun,
  trackBackground,
}) => {
  const normalized = normalizeCollabRequest({ ...request, root: controlRoot });
  if (!normalized.ok) return normalized.receipt;
  const canonicalRequest = normalized.request;
  if (canonicalRequest.action === 'start') {
    const receipt = await invokeStart({
      store,
      controlRoot,
      request,
      connection,
      authorizeStart,
    });
    if (receipt?.status === COLLAB_STATUSES.ACCEPTED && receipt.details.returnTo?.kind === 'managed') {
      scheduleRun(receipt.details.runId);
    }
    return receipt;
  }
  const identity = connection.identity;
  let receipt;
  switch (canonicalRequest.action) {
    case 'status': {
      const snapshot = await scheduler.status(canonicalRequest.runId);
      const validation = validateCollabRequest(canonicalRequest, {
        trustedChannel: true,
        identity,
        capabilities: connection.capabilities,
        run: snapshot.run,
        now: Date.now(),
      });
      if (validation.status !== COLLAB_STATUSES.VALIDATED) {
        receipt = validation;
        break;
      }
      receipt = makeCollabReceipt({
        action: 'status',
        status: COLLAB_STATUSES.COMPLETED,
        requestId: canonicalRequest.requestId || null,
        details: projectStatusForIdentity(snapshot, identity),
      });
      break;
    }
    case 'plan':
      receipt = await scheduler.plan(canonicalRequest, { identity, capabilities: connection.capabilities });
      if (receipt?.status === COLLAB_STATUSES.COMPLETED) {
        scheduleRun(canonicalRequest.runId);
      }
      break;
    case 'send':
      receipt = await scheduler.send(canonicalRequest, { identity });
      if (receipt?.status === COLLAB_STATUSES.COMPLETED) {
        scheduleRun(canonicalRequest.runId);
      }
      break;
    case 'inbox':
      receipt = await scheduler.inbox(canonicalRequest, { identity });
      break;
    case 'report':
      receipt = await scheduler.report(canonicalRequest, { identity });
      if (receipt?.status === COLLAB_STATUSES.COMPLETED) {
        scheduleRun(canonicalRequest.runId);
      }
      break;
    case 'confirm':
      receipt = await scheduler.confirm(canonicalRequest, { identity });
      if (
        receipt?.status === COLLAB_STATUSES.COMPLETED
        && canonicalRequest.decision === 'accept'
      ) {
        const recovered = await store.recover(canonicalRequest.runId);
        const candidate = (recovered.state.run.candidates || []).find(
          (item) => item.candidateId === canonicalRequest.candidateId,
        );
        if (candidate?.source === 'integration_result') {
          const finalization = finalizer.finalize({
            runId: canonicalRequest.runId,
            candidateId: canonicalRequest.candidateId,
            evidenceDigest: canonicalRequest.evidenceDigest,
            requestId: canonicalRequest.requestId,
          });
          trackBackground(finalization.catch(async (error) => {
            await store.transact(canonicalRequest.runId, {}, (state) => {
              if (state.finalize?.candidateId === canonicalRequest.candidateId) {
                state.finalize.lastError = {
                  code: error?.code || 'finalize_background_failed',
                  message: error?.message || String(error),
                  at: new Date().toISOString(),
                };
              }
              return {
                state,
                events: [{
                  type: 'finalize_background_failed',
                  candidateId: canonicalRequest.candidateId,
                }],
              };
            }).catch(() => {});
          }));
          receipt = makeCollabReceipt({
            action: 'confirm',
            status: COLLAB_STATUSES.ACCEPTED,
            requestId: canonicalRequest.requestId,
            details: {
              confirmation: receipt.details,
              candidateId: canonicalRequest.candidateId,
              evidenceDigest: canonicalRequest.evidenceDigest,
              finalize: {
                status: COLLAB_STATUSES.ACCEPTED,
                waitAction: 'status',
              },
              statusLocation: path.join(controlRoot, COLLAB_REL, canonicalRequest.runId),
            },
          });
        }
      }
      break;
    case 'authorize':
      receipt = await scheduler.authorize(canonicalRequest, { identity });
      if (receipt?.status === COLLAB_STATUSES.COMPLETED
        && receipt.details?.continuationStatus !== 'pending') {
        scheduleRun(canonicalRequest.runId);
      }
      break;
    case 'resume':
      receipt = schedulerLifecycleReceipt('resume', canonicalRequest, await scheduler.resume(canonicalRequest.runId, {
        nodeId: canonicalRequest.nodeId || null,
        requestId: canonicalRequest.requestId,
        identity,
      }));
      break;
    case 'resolve_cancel_effect': {
      const recovered = await store.recover(canonicalRequest.runId);
      const validation = validateCollabRequest(canonicalRequest, {
        trustedChannel: true,
        identity,
        capabilities: connection.capabilities,
        confirmation: recovered.state.confirmation || null,
        run: recovered.state.run,
        now: Date.now(),
      });
      if (validation.status !== COLLAB_STATUSES.VALIDATED) {
        receipt = validation;
        break;
      }
      receipt = await scheduler.resolveCancelEffect(canonicalRequest.runId, {
        turnId: canonicalRequest.turnId,
        effectGeneration: canonicalRequest.effectGeneration,
        resolution: canonicalRequest.resolution,
        evidence: canonicalRequest.evidence || null,
        evidenceIdentifier: canonicalRequest.evidenceIdentifier || null,
        confirm: canonicalRequest.confirm,
        publicRequest: validation.details.request,
        idempotencyKey: validation.details.idempotencyKey,
      });
      break;
    }
    case 'cancel': {
      const recovered = await store.recover(canonicalRequest.runId);
      const validation = validateCollabRequest(canonicalRequest, {
        trustedChannel: true,
        identity,
        capabilities: connection.capabilities,
        confirmation: recovered.state.confirmation || null,
        run: recovered.state.run,
        now: Date.now(),
      });
      if (validation.status !== COLLAB_STATUSES.VALIDATED) {
        receipt = validation;
        break;
      }
      const finalizeStatus = recovered.state.finalize?.status || null;
      if (
        !canonicalRequest.nodeId
        && ['publishing', 'published', 'completed'].includes(finalizeStatus)
      ) {
        receipt = await finalizer.cancel(canonicalRequest.runId, {
          requestId: canonicalRequest.requestId,
          reason: 'cancel requested while finalize owns publication',
        });
        break;
      }
      let cancelSettlementAttempt = null;
      if (!canonicalRequest.nodeId && recovered.state.run.mode === 'worktree') {
        cancelSettlementAttempt = await beginCancelSettlement({
          store,
          runId: canonicalRequest.runId,
          request: canonicalRequest,
        });
        if (cancelSettlementAttempt.conflict) {
          receipt = receiptRejected(
            'cancel',
            'cancel_settlement_conflict',
            'cancel settlement evidence belongs to a different request',
            canonicalRequest.requestId,
          );
          break;
        }
        if (cancelSettlementAttempt.receipt) {
          receipt = clone(cancelSettlementAttempt.receipt);
          break;
        }
      }
      const schedulerResult = await scheduler.cancel(canonicalRequest.runId, {
        nodeId: canonicalRequest.nodeId || null,
        requestId: canonicalRequest.requestId,
        identity,
      });
      receipt = schedulerLifecycleReceipt('cancel', canonicalRequest, schedulerResult);
      if (
        canonicalRequest.nodeId
        && schedulerResult?.status === COLLAB_STATUSES.COMPLETED
      ) {
        scheduleRun(canonicalRequest.runId);
      }
      if (!canonicalRequest.nodeId && schedulerResult?.status === COLLAB_STATUSES.COMPLETED) {
        const cancelled = await store.recover(canonicalRequest.runId);
        if (
          cancelled.state.cancelled === true
          && cancelled.state.run.status === 'cancelled'
          && cancelled.state.finalize
        ) {
          const finalizedCancel = await finalizer.cancel(canonicalRequest.runId, {
            requestId: canonicalRequest.requestId,
            reason: 'cancel committed by collaboration scheduler',
            settleBinding: false,
          });
          if (!finalizedCancel.ok) {
            receipt = makeCollabReceipt({
              action: 'cancel',
              status: finalizedCancel.status || COLLAB_STATUSES.EFFECT_UNKNOWN,
              code: finalizedCancel.code || 'finalize_cancel_failed',
              message: finalizedCancel.message || null,
              requestId: canonicalRequest.requestId,
              details: {
                scheduler: receipt,
                finalize: finalizedCancel,
              },
            });
          }
        }
      }
      if (!canonicalRequest.nodeId && schedulerResult?.status === COLLAB_STATUSES.COMPLETED) {
        try {
          const settledBinding = await settleCancelledRunRootBinding({
            controlRoot,
            store,
            scheduler,
            runId: canonicalRequest.runId,
          });
          if (cancelSettlementAttempt && !settledBinding) {
            const pendingError = {
              code: 'cancel_binding_settlement_pending',
              message: 'cancellation is committed but binding settlement is not complete',
            };
            await markCancelSettlementWaiting({
              store,
              runId: canonicalRequest.runId,
              error: pendingError,
            });
            receipt = makeCollabReceipt({
              action: 'cancel',
              status: COLLAB_STATUSES.EFFECT_UNKNOWN,
              code: pendingError.code,
              message: pendingError.message,
              requestId: canonicalRequest.requestId,
              details: {
                scheduler: receipt,
                binding: {
                  ...pendingError,
                  retryable: true,
                },
              },
            });
          } else if (cancelSettlementAttempt && settledBinding) {
            receipt = await completeCancelSettlement({
              store,
              runId: canonicalRequest.runId,
              request: canonicalRequest,
              receipt,
              binding: settledBinding,
            });
          }
        } catch (error) {
          let waitingPersistenceError = null;
          try {
            await markCancelSettlementWaiting({
              store,
              runId: canonicalRequest.runId,
              error,
            });
          } catch (persistError) {
            waitingPersistenceError = {
              code: persistError?.code || 'cancel_settlement_waiting_persist_failed',
              message: persistError?.message || String(persistError),
            };
          }
          receipt = makeCollabReceipt({
            action: 'cancel',
            status: COLLAB_STATUSES.EFFECT_UNKNOWN,
            code: 'binding_settlement_failed',
            message: `collaboration cancellation stopped before root binding settlement: ${error?.message || String(error)}`,
            requestId: canonicalRequest.requestId,
            details: {
              scheduler: receipt,
              binding: {
                code: error?.code || 'binding_settlement_failed',
                message: error?.message || String(error),
                retryable: true,
                diagnosticPersistenceError: waitingPersistenceError,
              },
            },
          });
        }
      }
      if (
        cancelSettlementAttempt
        && schedulerResult?.status !== COLLAB_STATUSES.COMPLETED
      ) {
        try {
          await markCancelSettlementWaiting({
            store,
            runId: canonicalRequest.runId,
            error: {
              code: receipt?.code || 'cancel_termination_unknown',
              message: receipt?.message || 'cancellation is waiting for terminal evidence',
            },
          });
        } catch (error) {
          receipt = makeCollabReceipt({
            action: 'cancel',
            status: COLLAB_STATUSES.EFFECT_UNKNOWN,
            code: 'cancel_settlement_waiting_persist_failed',
            message: `cancellation is pending but its waiting state could not be persisted: ${error?.message || String(error)}`,
            requestId: canonicalRequest.requestId,
            details: {
              scheduler: receipt,
              persistence: {
                code: error?.code || 'cancel_settlement_waiting_persist_failed',
                message: error?.message || String(error),
                retryable: false,
              },
            },
          });
        }
      }
      break;
    }
    default:
      receipt = receiptRejected(
        canonicalRequest.action,
        COLLAB_ERROR_CODES.UNSUPPORTED_ACTION,
        `unsupported collaboration action: ${canonicalRequest.action}`,
        canonicalRequest.requestId,
      );
  }
  return receipt;
};

const clone = (value) => structuredClone(value);

const dispatchRequest = async ({
  request,
  endpoint,
  store,
  scheduler,
  finalizer,
  brokerByToken,
  connections,
  authorizeStart,
  testMode,
  hostConfigGeneration,
  close,
  scheduleRun,
  trackBackground,
}) => {
  if (request?.protocol !== PROTOCOL || request?.version !== PROTOCOL_VERSION) {
    return { ok: false, code: 'protocol_mismatch', message: 'coordinator protocol/version mismatch' };
  }
  if (!safeTokenEqual(request?.auth?.token, endpoint.token)) {
    return { ok: false, code: 'unauthorized', message: 'coordinator credential is invalid' };
  }
  if (request?.auth?.uid !== currentUid()) {
    return { ok: false, code: 'unauthorized', message: 'coordinator uid binding mismatch' };
  }
  if (!Number.isSafeInteger(request?.auth?.pid) || request.auth.pid <= 0) {
    return { ok: false, code: 'unauthorized', message: 'coordinator pid binding is required' };
  }
  if (request.kind === 'ping') {
    return {
      ok: true,
      kind: 'ping',
      protocol: PROTOCOL,
      version: PROTOCOL_VERSION,
      controlRoot: endpoint.controlRoot,
      ownerPid: endpoint.ownerPid,
      generation: endpoint.generation,
      ...(hostConfigGeneration
        ? { hostConfigGeneration }
        : {}),
      uid: currentUid(),
      now: new Date().toISOString(),
    };
  }
  if (request.kind === 'broker_connect') {
    if (
      hostConfigGeneration
      && request.hostConfigGeneration !== hostConfigGeneration
    ) {
      return {
        ok: false,
        code: 'host_config_generation_mismatch',
        message: 'Host config generation changed while the daemon is running; the active daemon was not stopped',
        expectedHostConfigGeneration: hostConfigGeneration,
      };
    }
    const broker = brokerByToken.get(String(request.brokerToken || ''));
    if (!broker) {
      return { ok: false, code: 'unauthorized', message: 'broker credential is invalid' };
    }
    const now = Date.now();
    for (const [token, connection] of connections) {
      if (connection.expiresAt <= now) connections.delete(token);
    }
    if (connections.size >= MAX_BROKER_CONNECTIONS) {
      return {
        ok: false,
        code: 'broker_connection_capacity',
        message: `coordinator broker connection capacity ${MAX_BROKER_CONNECTIONS} is exhausted`,
        capacity: MAX_BROKER_CONNECTIONS,
        retryable: true,
      };
    }
    const connectionToken = randomBytes(32).toString('hex');
    connections.set(connectionToken, {
      token: connectionToken,
      brokerId: broker.id,
      identity: clone(broker.identity),
      capabilities: clone(broker.capabilities),
      managedInitiator: clone(broker.managedInitiator || null),
      pid: request.auth.pid,
      createdAt: now,
      expiresAt: now + BROKER_CONNECTION_TTL_MS,
    });
    return {
      ok: true,
      kind: 'broker_connect',
      connectionToken,
      identity: {
        kind: broker.identity.kind,
        id: broker.identity.id,
      },
    };
  }
  if (request.kind === 'broker_disconnect') {
    const connectionToken = String(request.connectionToken || '');
    const connection = connections.get(connectionToken);
    if (!connection) {
      return {
        ok: true,
        kind: 'broker_disconnect',
        disconnected: false,
        stale: true,
      };
    }
    if (connection.pid !== request.auth.pid) {
      return {
        ok: false,
        code: COLLAB_ERROR_CODES.UNAUTHORIZED,
        message: 'broker connection is bound to another process',
      };
    }
    connections.delete(connectionToken);
    return {
      ok: true,
      kind: 'broker_disconnect',
      disconnected: true,
      stale: connection.expiresAt <= Date.now(),
    };
  }
  if (request.kind === 'shutdown') {
    setImmediate(() => close('shutdown-request'));
    return { ok: true, kind: 'shutdown', accepted: true };
  }
  if (testMode && request.kind === 'internal_status') {
    try {
      const snapshot = await scheduler.status(request.runId);
      return {
        ok: true,
        kind: 'status',
        run: snapshot.run,
        confirmation: snapshot.confirmation,
        finalize: snapshot.finalize,
        boundary: snapshot.boundary,
        eventSeq: snapshot.eventSeq,
      };
    } catch (error) {
      return { ok: false, code: error?.code || 'status_failed', message: error?.message || String(error) };
    }
  }
  if (testMode && request.kind === 'internal_cancel') {
    const requestId = request.requestId || `cancel-${randomUUID()}`;
    try {
      const receipt = await scheduler.cancel(request.runId, {
        nodeId: request.nodeId || null,
        requestId,
      });
      return {
        ok: true,
        kind: 'cancel',
        cancelled: receipt.status === COLLAB_STATUSES.COMPLETED,
        receipt,
      };
    } catch (error) {
      return { ok: false, code: error?.code || 'cancel_failed', message: error?.message || String(error) };
    }
  }
  if (request.kind === 'invoke') {
    const connection = connections.get(String(request.connectionToken || ''));
    const rejectConnection = () => ({
      ok: false,
      code: COLLAB_ERROR_CODES.UNAUTHORIZED,
      receipt: receiptRejected(
        request.request?.action || null,
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        'verified broker connection is required',
        request.request?.requestId || null,
      ),
    });
    if (!connection) return rejectConnection();
    if (connection.pid !== request.auth.pid) return rejectConnection();
    if (connection.expiresAt <= Date.now()) {
      connections.delete(connection.token);
      return rejectConnection();
    }
    try {
      const receipt = await invokeReceipt({
        store,
        scheduler,
        finalizer,
        controlRoot: endpoint.controlRoot,
        request: request.request,
        connection,
        authorizeStart,
        scheduleRun,
        trackBackground,
      });
      return { ok: true, kind: 'invoke', receipt };
    } catch (error) {
      return {
        ok: false,
        code: error?.code || 'coordinator_error',
        message: error?.message || String(error),
      };
    }
  }
  if (!testMode) {
    return { ok: false, code: 'unknown_control_request', message: `unknown coordinator request: ${request.kind}` };
  }
  if (request.kind === 'test_receipt') {
    try {
      const recovered = await store.recover(request.runId);
      const entry = recovered.state.acceptedCommands?.[request.commandKey];
      if (!entry) return { ok: false, code: 'not_found', message: 'test receipt not found' };
      return { ok: true, kind: 'test_receipt', receipt: entry.receipt };
    } catch (error) {
      return { ok: false, code: error?.code || 'receipt_failed', message: error?.message || String(error) };
    }
  }
  if (request.kind === 'test_command') {
    try {
      const receipt = await store.transact(
        request.runId,
        {
          idempotencyKey: `test-command:${request.runId}:${request.commandKey}`,
          requestDigest: request.requestDigest,
        },
        (state) => {
          state.acceptedCommands = {
            ...(state.acceptedCommands || {}),
            [request.commandKey]: {
              receipt: request.receipt,
              requestDigest: request.requestDigest,
              acceptedAt: new Date().toISOString(),
            },
          };
          return {
            state,
            events: [{ type: 'command_accepted', commandKey: request.commandKey }],
            receipt: request.receipt,
          };
        },
      );
      await sleep(Math.max(0, Number(request.delayMs) || 0));
      return { ok: true, kind: 'test_command', receipt };
    } catch (error) {
      return { ok: false, code: error?.code || 'test_command_failed', message: error?.message || String(error) };
    }
  }
  return { ok: false, code: 'unknown_control_request', message: `unknown coordinator request: ${request.kind}` };
};

const acquireOwnership = async (paths, generation, {
  expiresAt,
  ownerPrincipal,
  rootId,
}) => {
  await assertPrivateEndpointLayout(paths);
  await ensurePrivateDirectory(path.dirname(paths.runtimeDir));
  await ensurePrivateDirectory(paths.runtimeDir);
  const ownerStartToken = (await processStartToken(process.pid)) || 'unknown';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let handle = null;
    try {
      handle = await open(paths.lockPath, 'wx', PRIVATE_FILE_MODE);
      await handle.writeFile(`${JSON.stringify({
        version: PROTOCOL_VERSION,
        protocol: PROTOCOL,
        controlRoot: paths.controlRoot,
        directoryIdentity: paths.directoryIdentity,
        ownerPid: process.pid,
        ownerStartToken,
        ownerUid: currentUid(),
        ownerPrincipal,
        rootId,
        generation,
        expiresAt,
        startedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      return ownerStartToken;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error?.code !== 'EEXIST') throw error;
      const raw = await readFile(paths.lockPath, 'utf8').catch(() => '');
      let existing = null;
      try { existing = JSON.parse(raw); } catch { /* in-flight exclusive-create writer */ }
      if (!existing) {
        const info = await lstat(paths.lockPath).catch(() => null);
        const ageMs = info ? Date.now() - info.mtimeMs : Number.POSITIVE_INFINITY;
        if (ageMs < 2_000) {
          await sleep(20);
          continue;
        }
      }
      if (
        existing
        && await processIdentityMatches(existing.ownerPid, existing.ownerStartToken)
        && existing.ownerPid !== process.pid
      ) {
        coordinatorFailure(
          'coordinator_owned',
          `root ${paths.controlRoot} is still owned by pid ${existing.ownerPid}`,
          { retryable: true, ownerPid: existing.ownerPid },
        );
      }
      if (existing && existing.ownerPid === process.pid) {
        coordinatorFailure('coordinator_owned', 'coordinator ownership lock belongs to this process');
      }
      await unlink(paths.lockPath).catch(() => {});
    }
  }
  coordinatorFailure('coordinator_owned', 'could not acquire coordinator ownership after stale-lock cleanup', {
    retryable: true,
  });
};

const removeEndpointFiles = async (paths, generation) => {
  await assertPrivateEndpointLayout(paths);
  const assertOwner = async () => {
    const owner = await readJsonPrivate(paths.lockPath, 'coordinator_unavailable');
    if (owner.ownerPid !== process.pid || owner.generation !== generation) {
      coordinatorFailure('coordinator_owned', 'coordinator ownership changed before cleanup');
    }
  };
  await assertOwner();
  // Only remove records published by this generation. A failed rename can
  // leave a pre-existing file or directory at the intended destination.
  for (const target of [paths.credentialPath, paths.infoPath]) {
    const info = await lstat(target).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!info?.isFile()) continue;
    const record = await readJsonPrivate(target, 'coordinator_unavailable');
    if (record.generation === generation) await unlink(target);
  }
  // Closing the listening server releases its socket. Never unlink an
  // unrelated path on listen failure. Release the owner lock last.
  await assertOwner();
  await unlink(paths.lockPath);
};

export const startCoordinator = async ({
  controlRoot,
  runtimeBaseDir = null,
  endpointTtlMs = DEFAULT_ENDPOINT_TTL_MS,
  store = null,
  writerInventory = discoverLegacyWriterInventory,
  startupId = null,
  ...options
} = {}) => {
  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  const inventoryBudget = { attempts: 0, maxAttempts: 6 };
  const runStartupStage = async (stage, operation) => {
    if (!startupId) return operation();
    await writeStartupProgress(paths, { startupId, stage });
    let heartbeatWrite = null;
    const heartbeat = setInterval(() => {
      if (heartbeatWrite) return;
      heartbeatWrite = writeStartupProgress(paths, { startupId, stage })
        .catch(() => {})
        .finally(() => { heartbeatWrite = null; });
    }, STARTUP_HEARTBEAT_MS);
    try {
      return await operation();
    } finally {
      clearInterval(heartbeat);
      if (heartbeatWrite) await heartbeatWrite;
    }
  };
  const generation = randomUUID();
  const boundedEndpointTtlMs = Number.isFinite(endpointTtlMs)
    ? Math.max(1_000, Math.min(endpointTtlMs, 7 * 24 * 60 * 60 * 1000))
    : DEFAULT_ENDPOINT_TTL_MS;
  const expiresAt = new Date(Date.now() + boundedEndpointTtlMs).toISOString();
  const principalIdentity = await currentPrincipal();
  const rootId = endpointRootId(paths.controlRoot);
  const collabStore = store || new CollabStore({ controlRoot: paths.controlRoot });
  const legacyOwner = await readLiveCoordinatorOwner(
    await legacyEndpointPaths(paths.controlRoot),
  );
  if (legacyOwner) {
    coordinatorFailure(
      'coordinator_owned',
      `root ${paths.controlRoot} is still owned by legacy coordinator pid ${legacyOwner.ownerPid}`,
      { retryable: true, ownerPid: legacyOwner.ownerPid },
    );
  }
  await runStartupStage(
    'inventory-initial',
    () => assertLegacyWriterCoverage(paths.controlRoot, { writerInventory, inventoryBudget }),
  );
  await runStartupStage('binding-ledger', () => ensureBindingLedger(paths.controlRoot));
  const admissionLock = await runStartupStage(
    'admission-lock',
    () => acquireRepoLock(
      paths.controlRoot,
      `collab-coordinator-admission:${process.pid}`,
    ),
  );
  if (!admissionLock.ok) {
    coordinatorFailure(
      'coordinator_admission_busy',
      `coordinator admission is held by ${admissionLock.holder || 'another writer'}`,
      { retryable: true },
    );
  }
  let ownerStartToken;
  let admissionOperationError = null;
  try {
    await runStartupStage(
      'inventory-admission',
      () => assertLegacyWriterCoverage(paths.controlRoot, { writerInventory, inventoryBudget }),
    );
    // This post-return scan closes the inventory callback boundary.
    // File-backed writes remain blocked by the same admission lock beyond it.
    await runStartupStage(
      'inventory-post-return',
      () => assertLegacyWriterCoverage(paths.controlRoot, { writerInventory, inventoryBudget }),
    );
    ownerStartToken = await runStartupStage(
      'ownership',
      () => collabStore.withCoordinatorAdmission({
        controlRoot: paths.controlRoot,
        lock: admissionLock,
      }, async () => acquireOwnership(paths, generation, {
        expiresAt,
        ownerPrincipal: principalIdentity.id,
        rootId,
      })),
    );
  } catch (error) {
    admissionOperationError = error;
    throw error;
  } finally {
    let release = null;
    let releaseError = null;
    try {
      release = await admissionLock.release();
    } catch (error) {
      releaseError = error;
    }
    if (!release?.ok || releaseError) {
      if (ownerStartToken) await removeEndpointFiles(paths, generation);
      coordinatorFailure(
        'collab_admission_busy',
        `coordinator admission could not be released safely: ${
          release?.warning || releaseError?.message || 'lock ownership changed during release'
        }`,
        {
          retryable: true,
          holder: release?.holder || null,
          cause: admissionOperationError || releaseError || null,
        },
      );
    }
  }
  try {
    const handle = await runStartupStage(
      'endpoint-publication',
      () => startOwnedCoordinator({
        paths, generation, ownerStartToken, expiresAt, principalIdentity, collabStore,
      }, options),
    );
    await removeStartupProgress(paths, startupId).catch(() => {});
    return handle;
  } catch (error) {
    try {
      await removeEndpointFiles(paths, generation);
    } catch (cleanupError) {
      if (error && typeof error === 'object') {
        error.cleanupErrors = [...(error.cleanupErrors || []), cleanupError];
      }
    }
    throw error;
  }
};

const startOwnedCoordinator = async ({
  paths, generation, ownerStartToken, expiresAt, principalIdentity, collabStore,
}, {
  hostConfigGeneration = null,
  testMode = false,
  onClose = null,
  brokers = [],
  adapters = {},
  finalizer = null,
  worktreeManager: suppliedWorktreeManager = null,
  runtimeFactory = null,
  schedulerLimits = {},
}) => {
  await assertPrivateEndpointLayout(paths);
  const processTreeRecovery = await recoverOwnedProcessTreesFromLedger({
    ledgerDir: paths.processLedgerDir,
    rootIdentity: paths.controlRoot,
    controllerGeneration: generation,
    terminationGraceMs: 500,
  });
  if (processTreeRecovery.preserved.length > 0) {
    coordinatorFailure(
      'process_tree_recovery_incomplete',
      'a previous collaboration process tree cannot be verified safely',
      {
        preserved: processTreeRecovery.preserved,
        results: processTreeRecovery.results,
      },
    );
  }
  await Promise.all([
    unlink(paths.socketPath).catch(() => {}),
    unlink(paths.infoPath).catch(() => {}),
    unlink(paths.credentialPath).catch(() => {}),
  ]);
  const token = randomBytes(32).toString('hex');
  const endpointIdentity = createEndpointIdentity({
    principal: principalIdentity,
    rootSource: paths.controlRoot,
    ownerStartToken,
    generation,
    expiresAt,
  });
  await assertPrivateEndpointLayout(paths);
  const endpointLayoutGuard = () => assertPrivateEndpointLayout(paths);
  await atomicPrivateWrite(paths.credentialPath, {
    version: PROTOCOL_VERSION,
    controlRoot: paths.controlRoot,
    directoryIdentity: paths.directoryIdentity,
    ownerStartToken,
    ownerUid: currentUid(),
    ownerPrincipal: endpointIdentity.ownerPrincipal,
    rootId: endpointIdentity.rootId,
    generation,
    expiresAt,
    endpointIdentity,
    processLedgerDir: paths.processLedgerDir,
    processTreeRecovery,
    token,
  }, {
    beforeWrite: endpointLayoutGuard,
    beforePublish: endpointLayoutGuard,
    afterPublish: endpointLayoutGuard,
  });
  const gitRoot = await gitRun(paths.controlRoot, 'rev-parse', '--git-dir');
  let worktreeManager = suppliedWorktreeManager;
  if (gitRoot.ok && !worktreeManager) {
    const worktreeManagerReceipt = await createCollabWorktreeManager({
      controlRoot: paths.controlRoot,
      captureAuthority: collabStore.captureVerifier || null,
    });
    if (!worktreeManagerReceipt?.ok || !worktreeManagerReceipt.manager) {
      coordinatorFailure(
        worktreeManagerReceipt?.code || 'worktree_manager_unavailable',
        worktreeManagerReceipt?.message || 'collaboration worktree manager is unavailable',
      );
    }
    worktreeManager = worktreeManagerReceipt.manager;
  }
  const collabFinalizer = finalizer || new CollabFinalizer({
    controlRoot: paths.controlRoot,
    store: collabStore,
  });
  const pendingWork = new Set();
  const trackBackground = (operation) => {
    pendingWork.add(operation);
    operation.finally(() => pendingWork.delete(operation)).catch(() => {});
  };
  const schedulerRuntime = typeof runtimeFactory === 'function'
    ? runtimeFactory({
        controlRoot: paths.controlRoot,
        store: collabStore,
        worktreeManager,
      })
    : null;
  const scheduler = new CollabScheduler({
    store: collabStore,
    adapters,
    limits: schedulerLimits,
    worktreeManager,
    runtime: schedulerRuntime,
    invokeInitiatorAction: (request, identity) => invokeReceipt({
      store: collabStore,
      scheduler,
      finalizer: collabFinalizer,
      controlRoot: paths.controlRoot,
      request,
      connection: { identity },
      scheduleRun: () => {},
      trackBackground,
    }),
    onResultAccepted: async ({ runId, nodeId, resultId }) => ({
      integration: await collabFinalizer.freezeFromRun({ runId, nodeId, resultId }),
    }),
  });
  const cancellationSettlementRecovery = await retryPendingCancelSettlements({
    controlRoot: paths.controlRoot,
    store: collabStore,
    scheduler,
    finalizer: collabFinalizer,
  });
  const scheduleRun = (runId) => kickScheduler(
    scheduler,
    runId,
    pendingWork,
  );
  const brokerEntries = normalizeBrokerEntries(brokers);
  const brokerTokens = Object.create(null);
  const brokerByToken = new Map();
  const connections = new Map();
  let grantGeneration = 0;
  const grantProofs = new Map();
  for (const broker of brokerEntries) {
    if (brokerTokens[broker.id]) {
      coordinatorFailure('invalid_broker', `duplicate broker id: ${broker.id}`);
    }
    const brokerToken = broker.brokerToken === undefined
      ? randomBytes(32).toString('hex')
      : String(broker.brokerToken);
    if (!/^[a-f0-9]{64}$/.test(brokerToken)) {
      coordinatorFailure('invalid_broker', `invalid broker credential for ${broker.id}`);
    }
    brokerTokens[broker.id] = brokerToken;
    brokerByToken.set(brokerToken, broker);
  }
  const authorizeStart = async ({ connection, request }) => {
    const broker = brokerEntries.find((item) => item.id === connection.brokerId);
    if (!broker) return { approved: false, message: 'broker registration disappeared' };
    const verdict = typeof broker.approveStart === 'function'
      ? await broker.approveStart({
          request: clone(request),
          identity: clone(connection.identity),
          capabilities: clone(connection.capabilities),
        })
      : connection.identity.kind === 'user';
    const approved = verdict === true || verdict?.approved === true;
    if (!approved) return { approved: false };
    grantGeneration += 1;
    const expiresAt = Date.now() + (
      Number.isFinite(broker.startGrantTtlMs)
        ? Math.max(1_000, broker.startGrantTtlMs)
        : 60_000
    );
    const grant = {
      userId: connection.identity.kind === 'user'
        ? connection.identity.id
        : String(broker.userId || `broker:${broker.id}`),
      initiatorId: connection.identity.id,
      controlRoot: paths.controlRoot,
      constraintsDigest: collabConstraintsDigest(request.constraints),
      constraints: clone(request.constraints),
      expiresAt,
      generation: grantGeneration,
    };
    if (connection.identity.kind !== 'initiator') {
      return {
        approved: true,
        startGrant: grant,
        startScope: verdict?.startScope || null,
      };
    }
    const proof = randomBytes(32).toString('hex');
    grantProofs.set(proof, {
      requestDigest: requestDigestOf({
        identity: {
          kind: connection.identity.kind,
          id: connection.identity.id,
        },
        request,
      }),
      used: false,
      expiresAt,
    });
    return {
      approved: true,
      startGrant: grant,
      startScope: verdict?.startScope || null,
      verifyStartGrant: ({ request: verifiedRequest, identity: verifiedIdentity }) => {
        const record = grantProofs.get(proof);
        if (!record || record.used || Date.now() >= record.expiresAt) return false;
        const digest = requestDigestOf({
          identity: {
            kind: verifiedIdentity.kind,
            id: verifiedIdentity.id,
          },
          request: verifiedRequest,
        });
        if (digest !== record.requestDigest) return false;
        record.used = true;
        grantProofs.delete(proof);
        return true;
      },
    };
  };
  let closing = false;
  let closeResolve;
  const closed = new Promise((resolve) => { closeResolve = resolve; });
  const endpoint = {
    ...paths,
    version: PROTOCOL_VERSION,
    protocol: PROTOCOL,
    controlRoot: paths.controlRoot,
    ownerPid: process.pid,
    ownerStartToken,
    ownerUid: currentUid(),
    ownerPrincipal: endpointIdentity.ownerPrincipal,
    generation,
    expiresAt,
    endpointIdentity,
    token,
  };
  let restoreProcessTreeEnvironment = () => {};
  let server = null;

  const close = async (reason) => {
    if (closing) return closed;
    closing = true;
    let failure = null;
    try {
      await new Promise((resolve) => server.close(() => resolve()));
      await onClose?.(reason);
      while (pendingWork.size > 0) {
        await Promise.all([...pendingWork]);
      }
    } catch (error) {
      failure = error;
    } finally {
      restoreProcessTreeEnvironment();
      try {
        await removeEndpointFiles(paths, generation);
      } finally {
        closeResolve();
      }
    }
    if (failure) throw failure;
    return closed;
  };
  let ready = false;
  const handleConnection = (socket) => {
    if (!ready) return socket.destroy();
    socket.on('error', () => { /* client may disconnect after a durable accept */ });
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;
    let pipeProofSent = false;
    socket.on('data', async (chunk) => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        handled = true;
        socket.end(`${JSON.stringify({ ok: false, code: 'request_too_large' })}\n`);
        return;
      }
      let request;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const frame = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          request = JSON.parse(frame);
        } catch {
          handled = true;
          socket.end(`${JSON.stringify({ ok: false, code: 'invalid_json' })}\n`);
          return;
        }
        if (
          isNativeWindows()
          && !pipeProofSent
          && request
          && typeof request === 'object'
          && request.auth === undefined
          && Object.hasOwn(request, 'pipeAuthChallenge')
        ) {
          if (
            request.protocol !== PROTOCOL
            || request.version !== PROTOCOL_VERSION
            || !isWindowsPipeChallenge(request.pipeAuthChallenge)
          ) {
            handled = true;
            socket.end(`${JSON.stringify({ ok: false, code: 'invalid_pipe_auth' })}\n`);
            return;
          }
          pipeProofSent = true;
          socket.write(`${JSON.stringify({
            ok: true,
            protocol: PROTOCOL,
            version: PROTOCOL_VERSION,
            authProof: windowsPipeServerProof(token, request.pipeAuthChallenge),
          })}\n`);
          continue;
        }
        break;
      }
      handled = true;
      let requestSettled;
      const requestWork = new Promise((resolve) => { requestSettled = resolve; });
      pendingWork.add(requestWork);
      try {
        let response;
        try {
          response = await dispatchRequest({
            request,
            endpoint,
            store: collabStore,
            scheduler,
            finalizer: collabFinalizer,
            brokerByToken,
            connections,
            authorizeStart,
            testMode,
            hostConfigGeneration,
            close,
            scheduleRun,
            trackBackground,
          });
        } catch (error) {
          response = {
            ok: false,
            code: error?.code || 'coordinator_error',
            message: error?.message || String(error),
          };
        }
        if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
      } finally {
        pendingWork.delete(requestWork);
        requestSettled();
      }
    });
  };

  try {
    await assertPrivateEndpointLayout(paths);
    if (isNativeWindows()) {
      server = await createWindowsNamedPipeServer({
        pipeAddress: paths.socketPath,
        onConnection: handleConnection,
      });
    } else {
      server = net.createServer(handleConnection);
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(paths.socketPath);
      });
      await chmod(paths.socketPath, PRIVATE_FILE_MODE);
    }
    await assertPrivateEndpointLayout(paths);
    await atomicPrivateWrite(paths.infoPath, {
      version: PROTOCOL_VERSION,
      protocol: PROTOCOL,
      controlRoot: paths.controlRoot,
      directoryIdentity: paths.directoryIdentity,
      ownerPid: process.pid,
      ownerStartToken,
      ownerUid: currentUid(),
      ownerPrincipal: endpointIdentity.ownerPrincipal,
      rootId: endpointIdentity.rootId,
      generation,
      expiresAt,
      endpointIdentity,
      socketPath: paths.socketPath,
      startedAt: new Date().toISOString(),
    }, {
      beforeWrite: endpointLayoutGuard,
      beforePublish: endpointLayoutGuard,
      afterPublish: endpointLayoutGuard,
    });
    restoreProcessTreeEnvironment = installProcessTreeEnvironment({
      ledgerDir: paths.processLedgerDir,
      rootIdentity: paths.controlRoot,
      controllerGeneration: generation,
    });
    ready = true;
  } catch (error) {
    if (server) await new Promise((resolve) => server.close(() => resolve())).catch(() => {});
    throw error;
  }

  return {
    ...endpoint,
    store: collabStore,
    scheduler,
    finalizer: collabFinalizer,
    brokerTokens,
    processTreeRecovery,
    cancellationSettlementRecovery,
    createBrokerClient: (brokerId, {
      persistent = false,
      timeoutMs = DEFAULT_WAIT_MS,
      disconnectTimeoutMs = DEFAULT_WAIT_MS,
    } = {}) => {
      const brokerToken = brokerTokens[brokerId];
      if (!brokerToken) throw new Error(`unknown broker id: ${brokerId}`);
      let heldConnectionToken = null;
      const connect = () => unixRequest({
        socketPath: endpoint.socketPath,
        token: endpoint.token,
        body: {
          kind: 'broker_connect',
          brokerToken,
        },
        timeoutMs,
      });
      const disconnect = (connectionToken) => unixRequest({
        socketPath: endpoint.socketPath,
        token: endpoint.token,
        body: {
          kind: 'broker_disconnect',
          connectionToken,
        },
        timeoutMs: disconnectTimeoutMs,
      });
      const invoke = (connectionToken, request) => unixRequest({
        socketPath: endpoint.socketPath,
        token: endpoint.token,
        body: {
          kind: 'invoke',
          connectionToken,
          request,
        },
        timeoutMs,
      });
      return {
        async invoke(request) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            let connectionToken = persistent ? heldConnectionToken : null;
            if (!connectionToken) {
              const brokerConnection = await connect();
              if (!brokerConnection.ok) return brokerConnection;
              connectionToken = brokerConnection.connectionToken;
              if (persistent) heldConnectionToken = connectionToken;
            }
            try {
              const response = await invoke(connectionToken, request);
              if (
                persistent
                && attempt === 0
                && response?.ok === false
                && response.code === COLLAB_ERROR_CODES.UNAUTHORIZED
              ) {
                if (heldConnectionToken === connectionToken) heldConnectionToken = null;
                continue;
              }
              if (!persistent) await disconnect(connectionToken);
              return response;
            } catch (error) {
              if (persistent && heldConnectionToken === connectionToken) {
                heldConnectionToken = null;
              }
              await disconnect(connectionToken).catch(() => null);
              throw error;
            }
          }
          return {
            ok: false,
            code: COLLAB_ERROR_CODES.UNAUTHORIZED,
            message: 'verified broker connection could not be renewed',
          };
        },
        async close() {
          if (!persistent || !heldConnectionToken) {
            return {
              ok: true,
              kind: 'broker_disconnect',
              disconnected: false,
              stale: true,
            };
          }
          const connectionToken = heldConnectionToken;
          const response = await disconnect(connectionToken);
          if (response?.ok) heldConnectionToken = null;
          return response;
        },
      };
    },
    ...(testMode ? {
      connectionCount: () => connections.size,
      expireBrokerConnections: () => {
        for (const connection of connections.values()) connection.expiresAt = 0;
      },
    } : {}),
    close,
    closed,
    server,
  };
};

export const ensureCoordinator = async (controlRoot, {
  timeoutMs = DEFAULT_STARTUP_PROGRESS_WAIT_MS,
  autoStart = true,
  runtimeBaseDir = null,
  writerInventory = discoverLegacyWriterInventory,
} = {}) => {
  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  await registerCurrentWriter(paths.controlRoot);
  await assertLegacyWriterCoverage(paths.controlRoot, { writerInventory });
  const startedAt = Date.now();
  let lastError = null;
  try {
    const endpoint = await readCoordinatorEndpoint(controlRoot, { runtimeBaseDir });
    const ping = await callCoordinator(controlRoot, { kind: 'ping' }, {
      timeoutMs: Math.min(1_000, Math.max(100, timeoutMs)),
      runtimeBaseDir,
    });
    if (ping.ok) return endpoint;
  } catch (error) {
    lastError = error;
    if (error?.ownerPid && await processIdentityMatches(error.ownerPid, error.ownerStartToken)) throw error;
  }

  const ownership = await readFile(paths.lockPath, 'utf8')
    .then(JSON.parse)
    .catch(() => null)
    || await readLiveCoordinatorOwner(
      await legacyEndpointPaths(paths.controlRoot),
    );
  const existingOwner = ownership
    && ownership.ownerPid !== process.pid
    && await processIdentityMatches(ownership.ownerPid, ownership.ownerStartToken);
  if (!autoStart) {
    coordinatorFailure(
      'coordinator_unavailable',
      existingOwner
        ? `coordinator endpoint for pid ${ownership.ownerPid} is not responding`
        : lastError?.message || 'coordinator is offline and autoStart is disabled',
      { retryable: true, ...(existingOwner ? { ownerPid: ownership.ownerPid } : {}) },
    );
  }

  let spawnedChild = null;
  let spawnedStartupId = null;
  let daemonExit = null;
  let daemonError = null;
  let daemonStderr = '';
  let followAnyStartup = Boolean(existingOwner);
  let lastProgressAt = Date.now();
  let lastProgressKey = null;
  let lastStartupStage = null;

  // A concurrent start can publish ownership before it publishes the socket.
  // Give the existing process the same readiness window without launching a rival.
  if (!existingOwner) {
    spawnedStartupId = randomUUID();
    const args = [
      MODULE_PATH,
      '--serve',
      '--root',
      paths.controlRoot,
      '--startup-id',
      spawnedStartupId,
    ];
    if (process.env.RELAY_COLLAB_HOST_CONFIG) {
      args.push('--host-config', process.env.RELAY_COLLAB_HOST_CONFIG);
    }
    if (runtimeBaseDir) args.push('--runtime-base-dir', paths.runtimeBaseDir);
    const daemonEnv = { ...process.env };
    delete daemonEnv.RELAY_COLLAB_BROKER_TOKEN;
    delete daemonEnv.RELAY_COLLAB_HOST_CONFIG;
    delete daemonEnv.RELAY_COLLAB_HOST_CONFIG_GENERATION;
    spawnedChild = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: daemonEnv,
    });
    spawnedChild.stderr.setEncoding('utf8');
    spawnedChild.stderr.on('data', (chunk) => {
      daemonStderr = `${daemonStderr}${chunk}`.slice(-MAX_DAEMON_STDERR_CHARS);
    });
    spawnedChild.once('error', (error) => { daemonError = error; });
    spawnedChild.once('close', (code, signal) => {
      daemonExit = { code, signal };
    });
    spawnedChild.unref();
    spawnedChild.stderr.unref?.();
    lastProgressAt = Date.now();
  }

  while (Date.now() - lastProgressAt < timeoutMs) {
    await sleep(20);
    const progress = await readStartupProgress(paths);
    const ownProgress = progress?.startupId === spawnedStartupId;
    const followedProgress = ownProgress || followAnyStartup;
    if (daemonError) {
      coordinatorFailure(
        'coordinator_unavailable',
        `coordinator daemon could not start: ${daemonError.message}`,
        {
          retryable: true,
          daemonPid: spawnedChild?.pid || null,
          daemonExitCode: null,
          daemonStderr: daemonStderr.trim(),
          cause: daemonError,
        },
      );
    }
    if (daemonExit && daemonExit.code !== 0) {
      const diagnostic = ownProgress && progress?.stage === 'failed'
        ? progress.error?.message
        : null;
      coordinatorFailure(
        'coordinator_unavailable',
        `coordinator daemon ${spawnedChild?.pid || 'unknown'} exited with ${
          daemonExit.code === null ? `signal ${daemonExit.signal || 'unknown'}` : `code ${daemonExit.code}`
        }: ${
          diagnostic || daemonStderr.trim() || 'no daemon diagnostic was written'
        }`,
        {
          retryable: true,
          daemonPid: spawnedChild?.pid || null,
          daemonExitCode: daemonExit.code,
          daemonSignal: daemonExit.signal || null,
          daemonStderr: daemonStderr.trim(),
          startupStage: progress?.stage || lastStartupStage,
        },
      );
    }
    if (daemonExit?.code === 0) {
      followAnyStartup = true;
      spawnedChild = null;
      daemonExit = null;
    }
    if (progress && followedProgress) {
      lastStartupStage = progress.stage;
      if (
        progress.stage === 'failed'
        && !spawnedChild
        && (ownProgress || processAlive(progress.pid))
      ) {
        coordinatorFailure(
          'coordinator_unavailable',
          `coordinator startup failed at ${progress.stage}: ${
            progress.error?.message || 'unknown daemon error'
          }`,
          {
            retryable: true,
            daemonPid: progress.pid,
            daemonExitCode: null,
            daemonStderr: daemonStderr.trim(),
            startupStage: progress.stage,
          },
        );
      }
      if (processAlive(progress.pid)) {
        const progressKey = `${progress.startupId}:${progress.updatedAt}:${progress.stage}`;
        if (progressKey !== lastProgressKey) {
          lastProgressKey = progressKey;
          lastProgressAt = Date.now();
        }
      }
    }
    try {
      const endpoint = await readCoordinatorEndpoint(controlRoot, { runtimeBaseDir });
      const ping = await callCoordinator(controlRoot, { kind: 'ping' }, {
        timeoutMs: Math.min(500, Math.max(80, timeoutMs - (Date.now() - startedAt))),
        runtimeBaseDir,
      });
      if (ping.ok) return endpoint;
    } catch (error) {
      lastError = error;
    }
  }
  coordinatorFailure(
    'coordinator_unavailable',
    `coordinator did not become ready; startup heartbeat stopped for ${timeoutMs}ms${
      lastStartupStage ? ` at ${lastStartupStage}` : ''
    }${lastError?.message ? `: ${lastError.message}` : ''}`,
    {
      retryable: true,
      ...(existingOwner ? { ownerPid: ownership.ownerPid } : {}),
      startupStage: lastStartupStage,
      ...(spawnedChild ? { daemonPid: spawnedChild.pid } : {}),
    },
  );
};

export const invokeCoordinator = async (controlRoot, {
  request,
  brokerToken = process.env.RELAY_COLLAB_BROKER_TOKEN || null,
}, {
  timeoutMs = 5_000,
  startupTimeoutMs = DEFAULT_STARTUP_PROGRESS_WAIT_MS,
  runtimeBaseDir = null,
  autoStart = process.env.RELAY_COLLAB_HOST_MANAGED !== '1',
} = {}) => {
  if (typeof brokerToken !== 'string' || !/^[a-f0-9]{64}$/.test(brokerToken)) {
    return {
      ok: false,
      code: COLLAB_ERROR_CODES.UNAUTHORIZED,
      receipt: receiptRejected(
        request?.action || null,
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        'protected broker connection is required',
        request?.requestId || null,
      ),
    };
  }
  await ensureCoordinator(controlRoot, {
    timeoutMs: startupTimeoutMs,
    autoStart,
    runtimeBaseDir,
  });
  const brokerConnection = await callCoordinator(controlRoot, {
    kind: 'broker_connect',
    brokerToken,
    ...(process.env.RELAY_COLLAB_HOST_CONFIG_GENERATION
      ? {
          hostConfigGeneration:
            process.env.RELAY_COLLAB_HOST_CONFIG_GENERATION,
        }
      : {}),
  }, {
    timeoutMs,
    runtimeBaseDir,
  });
  if (!brokerConnection.ok) {
    return {
      ok: false,
      code: brokerConnection.code || COLLAB_ERROR_CODES.UNAUTHORIZED,
      message: brokerConnection.message || 'protected broker connection failed',
    };
  }
  let invokeError = null;
  try {
    return await callCoordinator(controlRoot, {
      kind: 'invoke',
      connectionToken: brokerConnection.connectionToken,
      request,
    }, {
      timeoutMs,
      runtimeBaseDir,
    });
  } catch (error) {
    invokeError = error;
    throw error;
  } finally {
    try {
      await callCoordinator(controlRoot, {
        kind: 'broker_disconnect',
        connectionToken: brokerConnection.connectionToken,
      }, {
        timeoutMs,
        runtimeBaseDir,
      });
    } catch (error) {
      if (!invokeError) throw error;
    }
  }
};

export const stopCoordinatorDaemon = async (controlRoot, {
  timeoutMs = 2_000,
  runtimeBaseDir = null,
} = {}) => {
  let endpoint;
  try {
    endpoint = await readCoordinatorEndpoint(controlRoot, { runtimeBaseDir });
  } catch {
    return { stopped: false, alreadyOffline: true };
  }
  await unixRequest({
    socketPath: endpoint.socketPath,
    token: endpoint.token,
    body: { kind: 'shutdown' },
    timeoutMs,
  }).catch(() => null);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!await processIdentityMatches(endpoint.ownerPid, endpoint.ownerStartToken)) {
      return { stopped: true, alreadyOffline: false, ownerPid: endpoint.ownerPid };
    }
    await sleep(20);
  }
  coordinatorFailure(
    'coordinator_shutdown_timeout',
    `coordinator pid ${endpoint.ownerPid} did not stop before the deadline`,
    { ownerPid: endpoint.ownerPid },
  );
};

const parseArgs = (argv) => {
  const parsed = Object.create(null);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--serve') parsed.serve = true;
    else if (token === '--root') parsed.root = argv[++index];
    else if (token === '--host-config') parsed.hostConfig = argv[++index];
    else if (token === '--runtime-base-dir') parsed.runtimeBaseDir = argv[++index];
    else if (token === '--startup-id') parsed.startupId = argv[++index];
  }
  return parsed;
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(MODULE_PATH);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.serve || !args.root) {
    process.stderr.write('usage: node coordinator.mjs --serve --root <controlRoot> [--runtime-base-dir <dir>]\n');
    process.exit(2);
  }
  try {
    const hostConfigPath = args.hostConfig || process.env.RELAY_COLLAB_HOST_CONFIG || null;
    let handle;
    if (hostConfigPath) {
      const { loadConfiguredCoordinatorOptions } = await import('./host.mjs');
      const hostOptions = await loadConfiguredCoordinatorOptions({
        configPath: hostConfigPath,
        controlRoot: args.root,
      });
      handle = await startCoordinator({
        ...hostOptions,
        runtimeBaseDir: args.runtimeBaseDir || null,
        startupId: args.startupId || null,
      });
    } else {
      handle = await startCoordinator({
        controlRoot: args.root,
        runtimeBaseDir: args.runtimeBaseDir || null,
        startupId: args.startupId || null,
      });
    }
    const shutdown = async () => {
      await handle.close('signal');
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    if (error?.retryable && error?.code === 'coordinator_owned') process.exit(0);
    if (args.startupId) {
      const paths = await endpointPaths(args.root, args.runtimeBaseDir || null)
        .catch(() => null);
      if (paths) {
        await writeStartupProgress(paths, {
          startupId: args.startupId,
          stage: 'failed',
          error,
        }).catch(() => {});
      }
    }
    process.stderr.write(`[relay-collab-coordinator] ${error?.message || String(error)}\n`);
    process.exit(1);
  }
}
