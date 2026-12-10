import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COLLAB_ERROR_CODES,
  COLLAB_STATUSES,
  makeCollabReceipt,
  normalizeCollabRequest,
  validateCollabRequest,
} from './contract.mjs';
import {
  COLLAB_REL,
  CollabStore,
  CollabStoreError,
  publishRootBinding,
  readClaimGeneration,
} from './store.mjs';

const PROTOCOL = 'relay-collab-coordinator';
const PROTOCOL_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_WAIT_MS = 5_000;
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const COORDINATOR_CONTROL_RUN = 'coordinator-control';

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

const rootKey = (controlRoot) =>
  createHash('sha256').update(controlRoot).digest('hex').slice(0, 24);

const defaultRuntimeBase = () =>
  path.join('/tmp', `relay-collab-coordinator-${currentUid()}`);

const endpointPaths = async (controlRoot, runtimeBaseDir = null) => {
  const root = await canonicalControlRoot(controlRoot);
  const base = path.resolve(runtimeBaseDir || defaultRuntimeBase());
  const runtimeRoot = path.join(base, rootKey(root).slice(0, 12));
  return {
    controlRoot: root,
    runtimeBaseDir: base,
    runtimeDir: runtimeRoot,
    socketPath: path.join(runtimeRoot, 'c.sock'),
    credentialPath: path.join(runtimeRoot, 'cred.json'),
    infoPath: path.join(runtimeRoot, 'endpoint'),
    lockPath: path.join(runtimeRoot, 'owner'),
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
    return error?.code === 'EPERM';
  }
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
  if (
    info.version !== PROTOCOL_VERSION
    || info.protocol !== PROTOCOL
    || info.controlRoot !== paths.controlRoot
    || info.ownerUid !== currentUid()
    || info.socketPath !== paths.socketPath
    || credential.version !== PROTOCOL_VERSION
    || credential.controlRoot !== paths.controlRoot
    || credential.ownerUid !== currentUid()
    || credential.generation !== info.generation
    || ownership.controlRoot !== paths.controlRoot
    || ownership.ownerUid !== currentUid()
    || ownership.ownerPid !== info.ownerPid
    || ownership.generation !== info.generation
  ) {
    coordinatorFailure('endpoint_identity_mismatch', 'coordinator endpoint identity does not match this root and uid');
  }
  const socketInfo = await lstat(paths.socketPath).catch(() => null);
  if (!socketInfo?.isSocket()) {
    coordinatorFailure('coordinator_unavailable', 'coordinator socket is missing');
  }
  if ((socketInfo.mode & 0o777) !== PRIVATE_FILE_MODE) {
    coordinatorFailure('endpoint_unsafe', 'coordinator socket must have mode 0600');
  }
  return {
    ...paths,
    ...info,
    token: credential.token,
  };
};

export const readCoordinatorEndpoint = async (controlRoot, {
  runtimeBaseDir = null,
} = {}) => {
  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  return validateEndpoint(paths);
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

const ensureControlRun = async (store) => {
  try {
    await store.initializeRun(COORDINATOR_CONTROL_RUN, {
      startIntents: {},
    });
  } catch (error) {
    if (error?.code !== 'run_busy') throw error;
  }
};

const runSummary = (run, recovered) => ({
  runId: run.runId,
  status: run.status || (recovered.receipts.size > 0 ? 'active' : 'pending'),
  planRevision: run.planRevision || 0,
  mode: run.mode,
  task: run.task || null,
  controlRoot: run.controlRoot,
  currentSeq: recovered.boundary.seq,
  uncommittedTailBytes: recovered.uncommittedTailBytes,
  blocked: run.blocked || null,
});

const invokeReceipt = async ({
  store,
  controlRoot,
  request,
  identity,
  startGrant = null,
  capabilities = null,
}) => {
  const canonicalRequest = request && typeof request === 'object'
    ? { ...request, root: controlRoot }
    : request;
  const canonicalStartGrant = startGrant && typeof startGrant === 'object'
    ? { ...startGrant, controlRoot }
    : startGrant;
  const normalized = normalizeCollabRequest(canonicalRequest);
  if (!normalized.ok) return normalized.receipt;
  const action = normalized.action;
  const requestId = normalized.requestId;
  if (action === 'start') {
    const validated = validateCollabRequest(canonicalRequest, {
      trustedChannel: true,
      identity,
      startGrant: canonicalStartGrant,
      capabilities,
      now: Date.now(),
    });
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const runId = `run-${randomUUID()}`;
    const idempotencyKey = validated.details.idempotencyKey;
    const controlRequestDigest = createHash('sha256')
      .update(JSON.stringify(validated.details.request))
      .digest('hex');
    await ensureControlRun(store);
    const mode = normalized.request.mode;
    const task = normalized.request.task || null;
    let claimGeneration = null;
    const acceptedReceipt = makeCollabReceipt({
      action,
      status: COLLAB_STATUSES.ACCEPTED,
      requestId,
      details: {
        runId,
        statusLocation: path.join(controlRoot, COLLAB_REL, runId),
        request: normalized.request,
      },
    });
    const receipt = await store.transact(
      COORDINATOR_CONTROL_RUN,
      {
        idempotencyKey,
        requestDigest: controlRequestDigest,
      },
      (state) => {
        state.startIntents = {
          ...(state.startIntents || {}),
          [runId]: {
            runId,
            request: normalized.request,
            acceptedAt: new Date().toISOString(),
          },
        };
        return {
          state,
          events: [{ type: 'start_accepted', runId }],
          receipt: acceptedReceipt,
        };
      },
    );
    const persistedRunId = receipt.details.runId;
    if (mode === 'worktree') {
      try {
        claimGeneration = await readClaimGeneration(controlRoot, task);
      } catch {
        // The accepted start intent is durable even when the claim generation
        // disappeared before P5 could attach the execution root.
      }
    }
    const run = {
      runId: persistedRunId,
      controlRoot,
      mode,
      task,
      initiatorId: identity.id,
      participantId: identity.participantId || identity.id,
      planRevision: 0,
      currentCandidateId: null,
      constraints: normalized.request.constraints,
      participants: [],
      nodes: [],
      turns: [],
      messages: [],
      results: [],
      candidates: [],
      status: 'active',
      blocked: null,
      capabilities: capabilities || null,
      claimGeneration,
    };
    await store.initializeRun(persistedRunId, {
      run,
      acceptedCommands: {},
      sequence: 0,
      cancelled: false,
    });
    if (mode === 'worktree') {
      try {
        await publishRootBinding({
          controlRoot,
          runId: persistedRunId,
          mode,
          task,
          initiatorId: identity.id,
          executionRoot: '',
          baseSha: request.baseSha || '',
          claimGeneration,
        });
      } catch {
        // The run remains visible as a local pending intent. P5/P6 must attach the
        // concrete execution root and base SHA before dispatch can open.
      }
    }
    return receipt;
  }

  let recovered;
  try {
    recovered = await store.recover(normalized.request.runId);
  } catch (error) {
    return receiptRejected(
      action,
      CollabStoreError && error instanceof CollabStoreError ? error.code : 'not_found',
      error?.message || String(error),
      requestId,
    );
  }
  const context = {
    trustedChannel: true,
    identity,
    startGrant,
    capabilities: capabilities || recovered.state.run.capabilities || null,
    run: recovered.state.run,
    now: Date.now(),
  };
    const validated = validateCollabRequest(canonicalRequest, context);
  if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;

  if (action === 'status') {
    return makeCollabReceipt({
      action,
      status: COLLAB_STATUSES.COMPLETED,
      requestId,
      details: runSummary(recovered.state.run, recovered),
    });
  }
  if (action === 'inbox') {
    const recipient = normalized.request.recipient;
    const cursor = Number.isSafeInteger(normalized.request.cursor)
      ? normalized.request.cursor
      : 0;
    const limit = Math.min(
      50,
      Number.isSafeInteger(normalized.request.limit)
        ? Math.max(1, normalized.request.limit)
        : 20,
    );
    const messages = (recovered.state.run.messages || [])
      .filter((message) => message.recipient === recipient && message.seq > cursor)
      .sort((left, right) => left.seq - right.seq);
    const page = messages.slice(0, limit);
    return makeCollabReceipt({
      action,
      status: COLLAB_STATUSES.COMPLETED,
      requestId,
      details: {
        messages: page,
        nextCursor: page.length ? page.at(-1).seq : cursor,
        hasMore: messages.length > page.length,
      },
    });
  }

  const idempotencyKey = validated.details.idempotencyKey;
  const requestDigest = createHash('sha256').update(JSON.stringify(validated.details.request)).digest('hex');
  return store.transact(
    normalized.request.runId,
    { idempotencyKey, requestDigest },
    (state) => {
      const run = state.run;
      let receipt;
      if (action === 'plan') {
        run.participants = normalized.request.participants;
        run.nodes = normalized.request.nodes;
        run.planRevision = normalized.request.expectedPlanRevision + 1;
        receipt = makeCollabReceipt({
          action,
          status: COLLAB_STATUSES.COMPLETED,
          requestId,
          details: { planRevision: run.planRevision },
        });
      } else if (action === 'send') {
        state.sequence = (state.sequence || 0) + 1;
        const message = {
          messageId: `msg-${randomUUID()}`,
          seq: state.sequence,
          sender: identity.id,
          recipient: normalized.request.to,
          body: normalized.request.body,
          inReplyTo: normalized.request.inReplyTo || null,
          createdAt: new Date().toISOString(),
        };
        run.messages.push(message);
        receipt = makeCollabReceipt({
          action,
          status: COLLAB_STATUSES.COMPLETED,
          requestId,
          details: { messageId: message.messageId, seq: message.seq },
        });
      } else if (action === 'report') {
        const turn = run.turns.find((item) => item.turnId === normalized.request.turnId);
        turn.status = normalized.request.outcome === 'wait' ? 'waiting' : 'completed';
        run.results.push({
          resultId: `result-${randomUUID()}`,
          ...normalized.request,
          acceptedAt: new Date().toISOString(),
        });
        receipt = makeCollabReceipt({
          action,
          status: COLLAB_STATUSES.COMPLETED,
          requestId,
          details: { resultId: run.results.at(-1).resultId },
        });
      } else if (action === 'confirm') {
        state.confirmation = {
          candidateId: normalized.request.candidateId,
          evidenceDigest: normalized.request.evidenceDigest,
          decision: normalized.request.decision,
          confirmedAt: new Date().toISOString(),
        };
        receipt = makeCollabReceipt({
          action,
          status: COLLAB_STATUSES.COMPLETED,
          requestId,
          details: clone(state.confirmation),
        });
      } else if (action === 'authorize') {
        const approvals = { ...(state.approvals || {}) };
        approvals[normalized.request.approvalId] = {
          decision: normalized.request.decision,
          decidedAt: new Date().toISOString(),
        };
        state.approvals = approvals;
        receipt = makeCollabReceipt({
          action,
          status: COLLAB_STATUSES.COMPLETED,
          requestId,
          details: approvals[normalized.request.approvalId],
        });
      } else if (action === 'cancel' || action === 'resume') {
        state.cancelled = action === 'cancel';
        run.status = action === 'cancel' ? 'cancelled' : 'active';
        receipt = makeCollabReceipt({
          action,
          status: COLLAB_STATUSES.COMPLETED,
          requestId,
          details: { runId: run.runId, cancelled: state.cancelled === true },
        });
      } else {
        return {
          state,
          events: [],
          receipt: receiptRejected(
            action,
            COLLAB_ERROR_CODES.UNSUPPORTED_ACTION,
            `coordinator state transition is not implemented for ${action}`,
            requestId,
          ),
        };
      }
      return {
        state,
        events: [{ type: `${action}_committed`, requestId }],
        receipt,
      };
    },
  );
};

const clone = (value) => structuredClone(value);

const dispatchRequest = async ({
  request,
  endpoint,
  store,
  testMode,
  close,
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
  if (request.kind === 'ping') {
    return {
      ok: true,
      kind: 'ping',
      protocol: PROTOCOL,
      version: PROTOCOL_VERSION,
      controlRoot: endpoint.controlRoot,
      ownerPid: endpoint.ownerPid,
      generation: endpoint.generation,
      uid: currentUid(),
      now: new Date().toISOString(),
    };
  }
  if (request.kind === 'shutdown') {
    setImmediate(() => close('shutdown-request'));
    return { ok: true, kind: 'shutdown', accepted: true };
  }
  if (request.kind === 'status') {
    try {
      const recovered = await store.recover(request.runId);
      return {
        ok: true,
        kind: 'status',
        ...runSummary(recovered.state.run, recovered),
      };
    } catch (error) {
      return { ok: false, code: error?.code || 'status_failed', message: error?.message || String(error) };
    }
  }
  if (request.kind === 'cancel') {
    const requestId = request.requestId || `cancel-${randomUUID()}`;
    try {
      const receipt = await store.transact(
        request.runId,
        {
          idempotencyKey: `cancel:${request.runId}:${requestId}`,
          requestDigest: createHash('sha256').update(JSON.stringify({
            runId: request.runId,
            requestId,
          })).digest('hex'),
        },
        (state) => {
          state.cancelled = true;
          state.run.status = 'cancelled';
          return {
            state,
            events: [{ type: 'cancel_committed', requestId }],
            receipt: makeCollabReceipt({
              action: 'cancel',
              status: COLLAB_STATUSES.COMPLETED,
              requestId,
              details: { runId: request.runId, cancelled: true },
            }),
          };
        },
      );
      return { ok: true, kind: 'cancel', cancelled: true, receipt };
    } catch (error) {
      return { ok: false, code: error?.code || 'cancel_failed', message: error?.message || String(error) };
    }
  }
  if (request.kind === 'invoke') {
    const identity = request.identity;
    if (!identity || identity.authenticated !== true) {
      return {
        ok: false,
        code: COLLAB_ERROR_CODES.UNAUTHORIZED,
        receipt: receiptRejected(
          request.request?.action || null,
          COLLAB_ERROR_CODES.UNAUTHORIZED,
          'authenticated facade identity is required',
          request.request?.requestId || null,
        ),
      };
    }
    try {
      const receipt = await invokeReceipt({
        store,
        controlRoot: endpoint.controlRoot,
        request: request.request,
        identity,
        startGrant: request.startGrant || null,
        capabilities: request.capabilities || null,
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

const acquireOwnership = async (paths, generation) => {
  await ensurePrivateDirectory(path.dirname(paths.runtimeDir));
  await ensurePrivateDirectory(paths.runtimeDir);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let handle = null;
    try {
      handle = await open(paths.lockPath, 'wx', PRIVATE_FILE_MODE);
      await handle.writeFile(`${JSON.stringify({
        version: PROTOCOL_VERSION,
        protocol: PROTOCOL,
        controlRoot: paths.controlRoot,
        ownerPid: process.pid,
        ownerUid: currentUid(),
        generation,
        startedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      return;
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
      if (existing && processAlive(existing.ownerPid) && existing.ownerPid !== process.pid) {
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
  store = null,
  testMode = false,
  onClose = null,
} = {}) => {
  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  const generation = randomUUID();
  await acquireOwnership(paths, generation);
  await Promise.all([
    unlink(paths.socketPath).catch(() => {}),
    unlink(paths.infoPath).catch(() => {}),
    unlink(paths.credentialPath).catch(() => {}),
  ]);
  const token = randomBytes(32).toString('hex');
  await atomicPrivateWrite(paths.credentialPath, {
    version: PROTOCOL_VERSION,
    controlRoot: paths.controlRoot,
    ownerUid: currentUid(),
    generation,
    token,
  });
  const collabStore = store || new CollabStore({ controlRoot: paths.controlRoot });
  let closing = false;
  let closeResolve;
  const closed = new Promise((resolve) => { closeResolve = resolve; });
  const endpoint = {
    ...paths,
    version: PROTOCOL_VERSION,
    protocol: PROTOCOL,
    controlRoot: paths.controlRoot,
    ownerPid: process.pid,
    ownerUid: currentUid(),
    generation,
    token,
  };

  const close = async (reason) => {
    if (closing) return closed;
    closing = true;
    await new Promise((resolve) => server.close(() => resolve()));
    await removeEndpointFiles(paths);
    await onClose?.(reason);
    closeResolve();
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
          testMode,
          close,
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
    ownerUid: currentUid(),
    generation,
    socketPath: paths.socketPath,
    startedAt: new Date().toISOString(),
  });

  return {
    ...endpoint,
    store: collabStore,
    close,
    closed,
    server,
  };
};

export const ensureCoordinator = async (controlRoot, {
  timeoutMs = DEFAULT_WAIT_MS,
  autoStart = true,
  runtimeBaseDir = null,
} = {}) => {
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
    if (error?.ownerPid && processAlive(error.ownerPid)) throw error;
  }

  const paths = await endpointPaths(controlRoot, runtimeBaseDir);
  const ownership = await readFile(paths.lockPath, 'utf8')
    .then(JSON.parse)
    .catch(() => null);
  if (ownership && processAlive(ownership.ownerPid) && ownership.ownerPid !== process.pid) {
    coordinatorFailure(
      'coordinator_unavailable',
      `coordinator is owned by a paused or unresponsive process ${ownership.ownerPid}`,
      { retryable: true, ownerPid: ownership.ownerPid },
    );
  }
  if (!autoStart) {
    coordinatorFailure(
      'coordinator_unavailable',
      lastError?.message || 'coordinator is offline and autoStart is disabled',
      { retryable: true },
    );
  }

  const args = [MODULE_PATH, '--serve', '--root', paths.controlRoot];
  if (runtimeBaseDir) args.push('--runtime-base-dir', paths.runtimeBaseDir);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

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
    lastError?.message || 'coordinator did not become ready before the timeout',
    { retryable: true },
  );
};

export const invokeCoordinator = async (controlRoot, {
  request,
  identity,
  startGrant = null,
  capabilities = null,
}, {
  timeoutMs = 5_000,
  runtimeBaseDir = null,
  autoStart = true,
} = {}) => {
  if (!identity || identity.authenticated !== true) {
    return {
      ok: false,
      code: COLLAB_ERROR_CODES.UNAUTHORIZED,
      receipt: receiptRejected(
        request?.action || null,
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        'authenticated local facade identity is required',
        request?.requestId || null,
      ),
    };
  }
  await ensureCoordinator(controlRoot, {
    timeoutMs,
    autoStart,
    runtimeBaseDir,
  });
  return callCoordinator(controlRoot, {
    kind: 'invoke',
    request,
    identity,
    startGrant,
    capabilities,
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
    if (!processAlive(endpoint.ownerPid)) {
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
    const handle = await startCoordinator({
      controlRoot: args.root,
      runtimeBaseDir: args.runtimeBaseDir || null,
    });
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
