import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  truncate,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import {
  acquireRepoLock,
  assertNoSymlinkComponents,
  assertNotSymlinkFile,
  nowIso,
  writeFileAtomic,
} from '../../util.mjs';

export const COLLAB_REL = '.relay/collab';
export const COLLAB_BINDING_REL = path.join(COLLAB_REL, 'bindings.json');
export const COLLAB_BINDING_VERSION = 1;

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const BOUNDARY_VERSION = 1;
const RECORD_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_REPLAY_BYTES = 64 * 1024 * 1024;
const MAX_REPLAY_RECORDS = 100_000;

const clone = (value) => structuredClone(value);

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
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await chmod(dir, PRIVATE_DIR_MODE);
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

const parseBoundary = async (target, runId) => {
  const raw = await readFile(target, 'utf8').catch((error) => {
    fail('committed_history_corrupt', `committed boundary is unreadable: ${error?.message || String(error)}`);
  });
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

const reduceRecords = (records) => {
  let state = null;
  const events = [];
  const receipts = new Map();
  for (const record of records) {
    if (record.kind === 'run_initialized') {
      state = clone(record.data.state);
      events.push({ seq: record.seq, at: record.at, ...record.data.event });
    } else if (record.kind === 'event') {
      events.push({ seq: record.seq, at: record.at, ...record.data });
    } else if (record.kind === 'state_snapshot') {
      state = clone(record.data.state);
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

const withRunLock = async (root, runId, callback) => {
  const collabDir = path.join(root, COLLAB_REL);
  const lockDir = path.join(collabDir, '.locks');
  const lockPath = path.join(lockDir, `${runId}.lock`);
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作记录目录');
  await ensurePrivateDirectory(collabDir, 'collaboration record directory');
  await ensurePrivateDirectory(lockDir, 'collaboration lock directory');

  let acquired = false;
  for (let attempt = 0; attempt < 100 && !acquired; attempt += 1) {
    let handle;
    try {
      handle = await open(lockPath, 'wx', PRIVATE_FILE_MODE);
      await handle.writeFile(`${JSON.stringify({
        pid: process.pid,
        acquiredAt: nowIso(),
        runId,
      })}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      acquired = true;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error?.code !== 'EEXIST') throw error;
      const lockInfo = await readFile(lockPath, 'utf8').catch(() => null);
      let ownerPid = null;
      try { ownerPid = JSON.parse(lockInfo || '{}').pid; } catch { /* corrupt lock stays closed */ }
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
        const lockStat = await stat(lockPath).catch(() => null);
        const ageMs = lockStat ? Date.now() - lockStat.mtimeMs : Number.POSITIVE_INFINITY;
        if (ageMs >= 120_000) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      }
      if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
        try {
          process.kill(ownerPid, 0);
        } catch (killError) {
          if (killError?.code === 'ESRCH') {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + attempt));
    }
  }
  if (!acquired) {
    fail('run_busy', `collaboration run ${runId} is busy`);
  }
  try {
    return await callback();
  } finally {
    await unlink(lockPath).catch(() => {});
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
      && /^[a-f0-9]{40,64}$/.test(String(record.baseSha || ''))
      && /^claim:[a-f0-9]{64}$/.test(String(record.claimGeneration || ''));
  }
  return true;
};

const readBindings = async (controlRoot) => {
  const root = await canonicalRoot(controlRoot);
  const target = path.join(root, COLLAB_BINDING_REL);
  await assertNoSymlinkComponents(root, COLLAB_REL, '协作绑定目录');
  let info = null;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings: [] };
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
  await writeFileAtomic(
    target,
    `${JSON.stringify({ version: COLLAB_BINDING_VERSION, bindings }, null, 2)}\n`,
    { mode: PRIVATE_FILE_MODE, label: 'collaboration binding ledger' },
  );
  await chmod(target, PRIVATE_FILE_MODE);
  await syncDirectory(collabDir);
  return { controlRoot: root, version: COLLAB_BINDING_VERSION, bindings };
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
  baseSha = '',
  claimGeneration = '',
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
    if (!/^[a-f0-9]{40,64}$/.test(String(baseSha || ''))) {
      fail('invalid_binding', 'worktree binding requires a full baseSha');
    }
    const actualGeneration = await readClaimGeneration(root, task);
    if (claimGeneration !== actualGeneration) {
      fail('stale_claim_generation', `binding for ${task} was not published from the current claim generation`);
    }
  }

  const lock = await acquireRepoLock(root, `collab-binding:${runId}`);
  if (!lock.ok) {
    fail('binding_busy', `repository write lock is held by ${lock.holder || 'another writer'}`);
  }
  try {
    if (mode === 'worktree') {
      const actualGeneration = await readClaimGeneration(root, task);
      if (claimGeneration !== actualGeneration) {
        fail('stale_claim_generation', `claim generation changed before ${task} binding publication`);
      }
    }
    const current = await readBindings(root);
    const activeConflict = current.bindings.find((record) => (
      record.status === 'active'
      && (
        record.runId === runId
        || (mode === 'worktree' && record.mode === 'worktree' && record.task === task)
      )
    ));
    if (activeConflict) {
      fail(
        'binding_conflict',
        `active collaboration binding already owns ${mode === 'worktree' ? task : runId}: ${activeConflict.runId}`,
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
    ));
    if (index < 0) fail('binding_not_found', `active collaboration binding not found for ${runId}`);
    const settled = {
      ...current.bindings[index],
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

export const assertRootBindingCurrent = async ({
  controlRoot,
  runId,
  task = '',
}) => {
  const root = await canonicalRoot(controlRoot);
  const current = await readBindings(root);
  const binding = current.bindings.find((record) => (
    record.runId === runId
    && record.status === 'active'
    && (!task || record.task === task)
  ));
  if (!binding) fail('binding_not_found', `active collaboration binding not found for ${runId}`);
  if (binding.mode === 'worktree') {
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
  try {
    const root = await canonicalRoot(controlRoot);
    current = await readBindings(root);
  } catch (error) {
    return {
      allowed: false,
      code: 'binding_store_corrupt',
      message: error?.message || String(error),
    };
  }
  const rootOperations = new Set(['maintenance', 'cleanup']);
  const taskOperations = new Set([
    'claim',
    'session_end',
    'batch_session_end',
    'rescue_takeover',
    'rescue_drop',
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
  return { allowed: true, code: null, operation };
};

export class CollabStore {
  constructor({ controlRoot, faults = null } = {}) {
    if (typeof controlRoot !== 'string' || !controlRoot.trim()) {
      throw new TypeError('controlRoot is required');
    }
    this.controlRoot = path.resolve(controlRoot);
    this.faults = faults;
    this.halted = new Map();
  }

  async runDir(runId) {
    const root = await canonicalRoot(this.controlRoot);
    return path.join(root, COLLAB_REL, ensureRunId(runId));
  }

  async initializeRun(runId, state) {
    const id = ensureRunId(runId);
    const dir = await this.runDir(id);
    await assertNoSymlinkComponents(
      await canonicalRoot(this.controlRoot),
      COLLAB_REL,
      'collaboration record directory',
    );
    await ensurePrivateDirectory(path.join(await canonicalRoot(this.controlRoot), COLLAB_REL), 'collaboration record directory');
    await ensurePrivateDirectory(dir, `collaboration run ${id}`);

    return withRunLock(await canonicalRoot(this.controlRoot), id, async () => {
      const ledger = path.join(dir, 'ledger.log');
      const boundary = path.join(dir, 'boundary.json');
      try {
        const ledgerInfo = await stat(ledger);
        if (ledgerInfo.size > 0) {
          const recovered = await this.#recoverUnlocked(id, { truncateUncommitted: false });
          return recovered;
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }

      const record = {
        version: RECORD_VERSION,
        runId: id,
        seq: 1,
        at: nowIso(),
        kind: 'run_initialized',
        data: {
          state: clone(state),
          event: { type: 'run_initialized' },
        },
        prevDigest: '',
      };
      record.digest = recordDigest(record);
      const payload = `${JSON.stringify(record)}\n`;
      const handle = await open(ledger, 'w', PRIVATE_FILE_MODE);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(ledger, PRIVATE_FILE_MODE);
      await syncDirectory(dir);
      await writeBoundary(boundary, makeBoundary({
        runId: id,
        seq: 1,
        offset: Buffer.byteLength(payload),
        headDigest: record.digest,
      }));
      return {
        state: clone(state),
        boundary: await parseBoundary(boundary, id),
        events: [{ seq: 1, at: record.at, type: 'run_initialized' }],
        uncommittedTailBytes: 0,
      };
    });
  }

  async transact(runId, options, updater) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    if (this.halted.has(id)) {
      fail('store_halted', `collaboration store for ${id} is halted after an ambiguous history error`);
    }
    return withRunLock(root, id, async () => {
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
      let mutation;
      try {
        mutation = await updater(nextState);
      } catch (error) {
        throw error;
      }
      if (!mutation || typeof mutation !== 'object' || mutation.state == null) {
        fail('invalid_transaction', 'transaction updater must return {state, events?, receipt?}');
      }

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

      if (effectiveFault === 'afterBoundaryBeforeAck') {
        fail('ack_delivery_failed', 'fault injection dropped the acknowledgement after boundary publication', {
          boundaryCommitted: true,
          seq,
        });
      }
      if (mutation.receipt != null) return clone(mutation.receipt);
      if (mutation.result !== undefined) return clone(mutation.result);
      return clone(mutation.state);
    });
  }

  async recover(runId, options = {}) {
    const id = ensureRunId(runId);
    const root = await canonicalRoot(this.controlRoot);
    return withRunLock(root, id, async () => {
      try {
        return await this.#recoverUnlocked(id, options);
      } catch (error) {
        this.halted.set(id, error);
        throw error;
      }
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
  }

  async #recoverUnlocked(runId, { truncateUncommitted = false } = {}) {
    const dir = await this.runDir(runId);
    const ledgerPath = path.join(dir, 'ledger.log');
    const boundaryPath = path.join(dir, 'boundary.json');
    const ledgerInfo = await stat(ledgerPath).catch((error) => {
      if (error?.code === 'ENOENT') fail('run_not_initialized', `collaboration run ${runId} is not initialized`);
      fail('committed_history_corrupt', `ledger is unreadable: ${error?.message || String(error)}`);
    });
    const boundary = await parseBoundary(boundaryPath, runId);
    if (ledgerInfo.size > MAX_REPLAY_BYTES) {
      fail('replay_limit_exceeded', `ledger exceeds the ${MAX_REPLAY_BYTES}-byte bounded replay limit`);
    }
    if (boundary.offset > ledgerInfo.size) {
      fail('committed_history_corrupt', 'committed boundary points beyond the truncated ledger');
    }
    const allBytes = await readFile(ledgerPath);
    const committedBytes = allBytes.subarray(0, boundary.offset);
    if (committedBytes.length !== boundary.offset || committedBytes.at(-1) !== 0x0a) {
      fail('committed_history_corrupt', 'committed ledger range is incomplete or does not end at a record boundary');
    }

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
        || record.runId !== runId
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
    const reduced = reduceRecords(records);
    const tailBytes = ledgerInfo.size - boundary.offset;
    if (tailBytes > 0 && truncateUncommitted) {
      await truncate(ledgerPath, boundary.offset);
      const handle = await open(ledgerPath, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
    return {
      state: reduced.state,
      events: reduced.events,
      receipts: reduced.receipts,
      boundary,
      uncommittedTailBytes: truncateUncommitted ? 0 : Math.max(0, tailBytes),
    };
  }
}

export const collabStoreInternals = Object.freeze({
  canonicalJson,
  recordDigest,
  digestOf,
});
