import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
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
import { gitRun } from '../../util.mjs';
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
  assertPrivateEndpointAddress,
  createEndpointIdentity,
  currentPrincipal,
  endpointIdentityMatches,
  endpointIsExpired,
  endpointRootId,
  preparePrivateEndpoint,
  recoverOwnedProcessTrees as recoverOwnedProcessTreesFromLedger,
  registerProcessTree as registerProcessTreeInLedger,
} from './platform.mjs';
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
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const COORDINATOR_CONTROL_RUN = 'coordinator-control';
const DEFAULT_ENDPOINT_TTL_MS = 24 * 60 * 60 * 1000;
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
    endpointIdentity: layout.endpointIdentity,
    principal: layout.principal,
    runtimeBaseDir: layout.runtimeBaseDir,
    runtimeDir: layout.runtimeDir,
    socketPath: layout.socketPath,
    processLedgerDir: path.join(layout.runtimeDir, 'processes'),
    credentialPath: path.join(layout.runtimeDir, 'cred.json'),
    infoPath: path.join(layout.runtimeDir, 'endpoint'),
    lockPath: path.join(layout.runtimeDir, 'owner'),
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
  if (typeof process.getuid === 'function' && info.uid !== currentUid()) {
    coordinatorFailure('endpoint_unsafe', `${target} is owned by another uid`);
  }
  if ((info.mode & 0o777) !== mode) {
    coordinatorFailure('endpoint_unsafe', `${target} must have mode 0${mode.toString(8)}`);
  }
  return info;
};

const atomicPrivateWrite = async (target, value) => {
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', PRIVATE_FILE_MODE);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, target);
    await chmod(target, PRIVATE_FILE_MODE);
  } finally {
    await unlink(temp).catch(() => {});
  }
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

const processAlive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};

const spawnCapture = async (command, args, { timeoutMs = 5_000 } = {}) => new Promise((resolve) => {
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let output = '';
  let settled = false;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(result);
  };
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    finish({ ok: false, output });
  }, timeoutMs);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.on('error', () => finish({ ok: false, output }));
  child.on('close', (code) => finish({ ok: code === 0, output }));
});

const processStartToken = async (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = await spawnCapture('ps', ['-o', 'lstart=', '-p', String(pid)]);
  return result.ok ? result.output.trim() || null : null;
};

const processCwd = async (pid) => {
  if (process.platform === 'linux') {
    return readlink(`/proc/${pid}/cwd`).catch(() => null);
  }
  const result = await spawnCapture('lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-Fn']);
  if (!result.ok) return null;
  const row = result.output.split('\n').find((line) => line.startsWith('n'));
  return row ? row.slice(1) : null;
};

const isRelayWriterCommand = (command) => (
  /(?:^|[\s/\\])src[/\\](?:index|cli)\.mjs(?:\s|$)/.test(command)
);

export const discoverLegacyWriterInventory = async () => {
  const result = await spawnCapture('ps', ['-axo', 'pid=,command=']);
  if (!result.ok) {
    coordinatorFailure(
      'writer_coverage_unknown',
      'process inventory is unavailable; cannot prove all active relay writers are guarded',
      { retryable: false },
    );
  }
  const writers = [];
  for (const line of result.output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    if (pid === process.pid || !isRelayWriterCommand(command)) continue;
    const startToken = await processStartToken(pid);
    const cwd = await processCwd(pid);
    // A short-lived CLI can exit between ps and either identity probe.
    // Only a confirmed exit removes the entry. Unknown identities still block.
    if (!processAlive(pid)) continue;
    writers.push({ pid, startToken, cwd, command });
  }
  return writers;
};

const registerCurrentWriter = async (controlRoot) => {
  const startToken = await processStartToken(process.pid);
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
  return await processStartToken(pid) === startedAt;
};

const readLiveCoordinatorOwner = async (paths) => {
  const info = await lstat(paths.lockPath).catch(() => null);
  if (
    !info?.isFile()
    || info.isSymbolicLink()
    || (typeof process.getuid === 'function' && info.uid !== process.getuid())
    || (info.mode & 0o777) !== PRIVATE_FILE_MODE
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
  await ensurePrivateDirectory(path.dirname(paths.runtimeDir));
  await ensurePrivateDirectory(paths.runtimeDir);
  const info = await readJsonPrivate(paths.infoPath, 'coordinator_unavailable');
  const credential = await readJsonPrivate(paths.credentialPath, 'coordinator_unavailable');
  const ownership = await readJsonPrivate(paths.lockPath, 'coordinator_unavailable');
  if (info.endpointIdentity && endpointIsExpired(info.endpointIdentity)) {
    coordinatorFailure('endpoint_expired', 'coordinator endpoint generation has expired', {
      retryable: false,
    });
  }
  const principalIdentity = currentPrincipal();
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
  socket.setEncoding('utf8');
  socket.on('connect', () => {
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
  });
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_MESSAGE_BYTES) {
      finish(new CollabCoordinatorError('response_too_large', 'coordinator response exceeded the size limit'));
      return;
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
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
      if (receipt?.status === COLLAB_STATUSES.COMPLETED) {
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
    const connectionToken = randomBytes(32).toString('hex');
    connections.set(connectionToken, {
      token: connectionToken,
      brokerId: broker.id,
      identity: clone(broker.identity),
      capabilities: clone(broker.capabilities),
      managedInitiator: clone(broker.managedInitiator || null),
      pid: request.auth.pid,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60_000,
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
      const recovered = await store.recover(request.runId);
      const identity = {
        kind: 'initiator',
        id: recovered.state.run.initiatorId,
        authenticated: true,
      };
      const receipt = await scheduler.cancel(request.runId, {
        nodeId: request.nodeId || null,
        requestId,
        identity,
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
    if (
      !connection
      || connection.pid !== request.auth.pid
      || connection.expiresAt <= Date.now()
    ) {
      if (connection) connections.delete(connection.token);
      return {
        ok: false,
        code: COLLAB_ERROR_CODES.UNAUTHORIZED,
        receipt: receiptRejected(
          request.request?.action || null,
          COLLAB_ERROR_CODES.UNAUTHORIZED,
          'verified broker connection is required',
          request.request?.requestId || null,
        ),
      };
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

const removeEndpointFiles = async (paths) => {
  await Promise.all([
    unlink(paths.infoPath).catch(() => {}),
    unlink(paths.credentialPath).catch(() => {}),
    unlink(paths.socketPath).catch(() => {}),
    unlink(paths.lockPath).catch(() => {}),
  ]);
};

export const startCoordinator = async ({
  controlRoot,
  runtimeBaseDir = null,
  endpointTtlMs = DEFAULT_ENDPOINT_TTL_MS,
  hostConfigGeneration = null,
  store = null,
  testMode = false,
  onClose = null,
  brokers = [],
  adapters = {},
  finalizer = null,
  worktreeManager: suppliedWorktreeManager = null,
  schedulerLimits = {},
  writerInventory = discoverLegacyWriterInventory,
} = {}) => {
  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  const generation = randomUUID();
  const boundedEndpointTtlMs = Number.isFinite(endpointTtlMs)
    ? Math.max(1_000, Math.min(endpointTtlMs, 7 * 24 * 60 * 60 * 1000))
    : DEFAULT_ENDPOINT_TTL_MS;
  const expiresAt = new Date(Date.now() + boundedEndpointTtlMs).toISOString();
  const principalIdentity = currentPrincipal();
  const rootId = endpointRootId(paths.controlRoot);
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
  await assertLegacyWriterCoverage(paths.controlRoot, { writerInventory });
  await ensureBindingLedger(paths.controlRoot);
  const ownerStartToken = await acquireOwnership(paths, generation, {
    expiresAt,
    ownerPrincipal: principalIdentity.id,
    rootId,
  });
  let processTreeRecovery;
  try {
    processTreeRecovery = await recoverOwnedProcessTreesFromLedger({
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
  } catch (error) {
    await unlink(paths.lockPath).catch(() => {});
    throw error;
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
  await atomicPrivateWrite(paths.credentialPath, {
    version: PROTOCOL_VERSION,
    controlRoot: paths.controlRoot,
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
  });
  const collabStore = store || new CollabStore({ controlRoot: paths.controlRoot });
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
  const scheduler = new CollabScheduler({
    store: collabStore,
    adapters,
    limits: schedulerLimits,
    worktreeManager,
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
      await removeEndpointFiles(paths);
      closeResolve();
    }
    if (failure) throw failure;
    return closed;
  };
  const server = net.createServer((socket) => {
    socket.on('error', () => { /* client may disconnect after a durable accept */ });
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;
    socket.on('data', async (chunk) => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        handled = true;
        socket.end(`${JSON.stringify({ ok: false, code: 'request_too_large' })}\n`);
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      let request;
      try {
        request = JSON.parse(buffer.slice(0, newline));
      } catch {
        socket.end(`${JSON.stringify({ ok: false, code: 'invalid_json' })}\n`);
        return;
      }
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
    });
  });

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
  await atomicPrivateWrite(paths.infoPath, {
    version: PROTOCOL_VERSION,
    protocol: PROTOCOL,
    controlRoot: paths.controlRoot,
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
  });
  restoreProcessTreeEnvironment = installProcessTreeEnvironment({
    ledgerDir: paths.processLedgerDir,
    rootIdentity: paths.controlRoot,
    controllerGeneration: generation,
  });

  return {
    ...endpoint,
    store: collabStore,
    scheduler,
    finalizer: collabFinalizer,
    brokerTokens,
    processTreeRecovery,
    cancellationSettlementRecovery,
    createBrokerClient: (brokerId) => {
      const brokerToken = brokerTokens[brokerId];
      if (!brokerToken) throw new Error(`unknown broker id: ${brokerId}`);
      return {
        async invoke(request) {
          const brokerConnection = await unixRequest({
            socketPath: endpoint.socketPath,
            token: endpoint.token,
            body: {
              kind: 'broker_connect',
              brokerToken,
            },
            timeoutMs: DEFAULT_WAIT_MS,
          });
          if (!brokerConnection.ok) return brokerConnection;
          return unixRequest({
            socketPath: endpoint.socketPath,
            token: endpoint.token,
            body: {
              kind: 'invoke',
              connectionToken: brokerConnection.connectionToken,
              request,
            },
            timeoutMs: DEFAULT_WAIT_MS,
          });
        },
      };
    },
    close,
    closed,
    server,
  };
};

export const ensureCoordinator = async (controlRoot, {
  timeoutMs = DEFAULT_WAIT_MS,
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

  // A concurrent start can publish ownership before it publishes the socket.
  // Give the existing process the same readiness window without launching a rival.
  if (!existingOwner) {
    const args = [MODULE_PATH, '--serve', '--root', paths.controlRoot];
    if (process.env.RELAY_COLLAB_HOST_CONFIG) {
      args.push('--host-config', process.env.RELAY_COLLAB_HOST_CONFIG);
    }
    if (runtimeBaseDir) args.push('--runtime-base-dir', paths.runtimeBaseDir);
    const daemonEnv = { ...process.env };
    delete daemonEnv.RELAY_COLLAB_BROKER_TOKEN;
    delete daemonEnv.RELAY_COLLAB_HOST_CONFIG;
    delete daemonEnv.RELAY_COLLAB_HOST_CONFIG_GENERATION;
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: daemonEnv,
    });
    child.unref();
  }

  while (Date.now() - startedAt < timeoutMs) {
    await sleep(20);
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
    existingOwner
      ? `coordinator endpoint for pid ${ownership.ownerPid} did not become ready before the timeout`
      : lastError?.message || 'coordinator did not become ready before the timeout',
    { retryable: true, ...(existingOwner ? { ownerPid: ownership.ownerPid } : {}) },
  );
};

export const invokeCoordinator = async (controlRoot, {
  request,
  brokerToken = process.env.RELAY_COLLAB_BROKER_TOKEN || null,
}, {
  timeoutMs = 5_000,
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
    timeoutMs,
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
  return callCoordinator(controlRoot, {
    kind: 'invoke',
    connectionToken: brokerConnection.connectionToken,
    request,
  }, {
    timeoutMs,
    runtimeBaseDir,
  });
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
      });
    } else {
      handle = await startCoordinator({
        controlRoot: args.root,
        runtimeBaseDir: args.runtimeBaseDir || null,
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
    process.stderr.write(`[relay-collab-coordinator] ${error?.message || String(error)}\n`);
    process.exit(1);
  }
}
