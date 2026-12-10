import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STORE_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs');
const COORDINATOR_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'coordinator.mjs');
const CONTRACT_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'contract.mjs');
const SESSION_MODULE = path.join(ROOT, 'src', 'engines', 'session.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const load = async (specifier) => import(`${specifier}?test=${Date.now()}-${Math.random()}`);

const makeRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-p2-'));
  await mkdir(path.join(root, '.relay'), { recursive: true });
  await writeFile(path.join(root, 'START.md'), '# fixture\n', 'utf8');
  await writeFile(
    path.join(root, '.relay', 'manifest.json'),
    `${JSON.stringify({
      version: 1,
      projectName: 'collab-fixture',
      entryFiles: ['AGENTS.md'],
      allowedTopLevel: ['.relay', 'AGENTS.md', 'LOG.md', 'TASKS.md', 'src'],
      worktree: {
        enabled: true,
        cacheDir: '.relay/worktrees',
      },
    }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(root, 'AGENTS.md'), '<!-- relay:generated v1 -->\n# fixture\n', 'utf8');
  await writeFile(path.join(root, 'LOG.md'), '# 会话日志(最新在上)\n', 'utf8');
  return root;
};

const makeClaimFixture = async (root, {
  task = 'T900',
  model = 'fixture-model',
  token = 'claim-token-1',
  acquiredAt = '2026-12-10T00:00:00.000Z',
} = {}) => {
  await mkdir(path.join(root, '.relay', 'claims'), { recursive: true });
  await writeFile(
    path.join(root, 'TASKS.md'),
    [
      '# 任务队列',
      '',
      '## 进行中',
      `- [~] ${task} fixture task  (${model}, 2026-12-10 08:00)`,
      '  验收: node --test fixture.mjs',
      '',
    ].join('\n'),
    'utf8',
  );
  const lock = {
    version: 2,
    holder: model,
    token,
    acquiredAt,
    ttlMinutes: 240,
  };
  await writeFile(
    path.join(root, '.relay', 'claims', `${task}.lock`),
    `${JSON.stringify(lock)}\n`,
    'utf8',
  );
  return lock;
};

const connectOnce = ({ socketPath, token, body, timeoutMs = 2_000, destroyAfterMs = null }) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let complete = false;
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      if (!complete) {
        complete = true;
        reject(Object.assign(new Error('coordinator response timeout'), {
          code: 'coordinator_timeout',
          retryable: true,
        }));
      }
    }, timeoutMs);
    const finish = (error, value) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({
        protocol: 'relay-collab-coordinator',
        version: 1,
        auth: {
          token,
          uid: process.getuid?.() ?? 0,
          pid: process.pid,
        },
        ...body,
      })}\n`);
      if (destroyAfterMs != null) {
        setTimeout(() => socket.destroy(), destroyAfterMs);
      }
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', (error) => {
      if (!complete) finish(error);
    });
    socket.on('close', () => {
      if (!complete && destroyAfterMs != null) {
        finish(null, { ok: false, disconnected: true });
      } else if (!complete) {
        finish(Object.assign(new Error('coordinator closed without a response'), {
          code: 'coordinator_unavailable',
          retryable: true,
        }));
      }
    });
  });

test('single_writer_per_root_uses_private_socket_and_survives_aliases', async () => {
  const root = await makeRoot();
  const alias = `${root}-alias`;
  await symlink(root, alias, 'dir');
  let endpoint = null;
  let paused = false;
  try {
    const {
      ensureCoordinator,
      callCoordinator,
      stopCoordinatorDaemon,
    } = await load(COORDINATOR_MODULE);
    const [first, second] = await Promise.all([
      ensureCoordinator(root, { timeoutMs: 5_000 }),
      ensureCoordinator(alias, { timeoutMs: 5_000 }),
    ]);
    endpoint = first;

    const canonicalRoot = await realpath(root);
    assert.equal(first.controlRoot, canonicalRoot);
    assert.equal(second.controlRoot, canonicalRoot);
    assert.equal(first.socketPath, second.socketPath);
    assert.equal(first.ownerPid, second.ownerPid);
    assert.notEqual(first.generation, '');

    const runtimeMode = (await stat(first.runtimeDir)).mode & 0o777;
    const socketInfo = await stat(first.socketPath);
    const credentialMode = (await stat(first.credentialPath)).mode & 0o777;
    assert.equal(runtimeMode, 0o700);
    assert.equal(socketInfo.isSocket(), true);
    assert.equal(credentialMode, 0o600);

    const ping = await callCoordinator(alias, { kind: 'ping' }, { timeoutMs: 1_000 });
    assert.equal(ping.ok, true);
    assert.equal(ping.controlRoot, canonicalRoot);
    assert.equal(ping.ownerPid, first.ownerPid);

    const denied = await callCoordinator(root, { kind: 'ping' }, {
      token: 'wrong-token',
      timeoutMs: 1_000,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'unauthorized');

    process.kill(first.ownerPid, 'SIGSTOP');
    paused = true;
    await assert.rejects(
      callCoordinator(root, { kind: 'ping' }, { timeoutMs: 120 }),
      (error) => error?.retryable === true,
    );
    await assert.rejects(
      ensureCoordinator(root, { timeoutMs: 120, autoStart: false }),
      (error) => error?.retryable === true,
    );

    process.kill(first.ownerPid, 'SIGCONT');
    paused = false;
    const resumed = await callCoordinator(root, { kind: 'ping' }, { timeoutMs: 1_000 });
    assert.equal(resumed.ownerPid, first.ownerPid);

    process.kill(first.ownerPid, 'SIGKILL');
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        process.kill(first.ownerPid, 0);
      } catch (error) {
        if (error?.code === 'ESRCH') break;
      }
      await sleep(10);
    }
    const restarted = await ensureCoordinator(root, { timeoutMs: 5_000 });
    assert.notEqual(restarted.ownerPid, first.ownerPid);
    assert.equal(
      (await callCoordinator(root, { kind: 'ping' }, { timeoutMs: 1_000 })).ownerPid,
      restarted.ownerPid,
    );

    await stopCoordinatorDaemon(root, { timeoutMs: 2_000 });
    await assert.rejects(
      callCoordinator(root, { kind: 'ping' }, { timeoutMs: 150 }),
      (error) => error?.code === 'coordinator_unavailable' && error?.retryable === true,
    );
  } finally {
    if (paused && endpoint?.ownerPid) {
      try { process.kill(endpoint.ownerPid, 'SIGCONT'); } catch { /* fixture process already exited */ }
    }
    try {
      const { stopCoordinatorDaemon } = await load(COORDINATOR_MODULE);
      await stopCoordinatorDaemon(root, { timeoutMs: 500 });
    } catch { /* best-effort fixture cleanup */ }
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('retry_returns_original_receipt_after_durable_boundary', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-idempotent', {
      run: {
        runId: 'run-idempotent',
        controlRoot: await realpath(root),
        planRevision: 0,
        initiatorId: 'initiator-1',
      },
      counter: 0,
    });

    let receipts = 0;
    const execute = () => store.transact(
      'run-idempotent',
      {
        idempotencyKey: 'receipt-key-1',
        requestDigest: 'request-digest-1',
      },
      (state) => {
        receipts += 1;
        state.counter += 1;
        return {
          state,
          events: [{ type: 'counter_incremented', value: state.counter }],
          receipt: {
            schemaVersion: 1,
            action: 'status',
            status: 'completed',
            code: null,
            requestId: 'request-1',
            details: { counter: state.counter },
          },
        };
      },
    );

    const original = await execute();
    const replayed = await execute();
    assert.deepEqual(replayed, original);
    assert.equal(receipts, 1);
    assert.equal((await store.recover('run-idempotent')).state.counter, 1);

    await assert.rejects(
      store.transact(
        'run-idempotent',
        {
          idempotencyKey: 'receipt-key-1',
          requestDigest: 'different-request',
        },
        () => assert.fail('idempotency conflicts must not execute the mutation'),
      ),
      (error) => error instanceof CollabStoreError
        && error.code === 'idempotency_conflict',
    );

    await assert.rejects(
      store.transact(
        'run-idempotent',
        {
          idempotencyKey: 'receipt-key-ack-lost',
          requestDigest: 'request-digest-ack-lost',
          faultAt: 'afterBoundaryBeforeAck',
        },
        (state) => {
          state.counter += 1;
          return {
            state,
            events: [{ type: 'ack_lost_mutation' }],
            receipt: {
              schemaVersion: 1,
              action: 'send',
              status: 'accepted',
              code: null,
              requestId: 'request-ack-lost',
              details: { counter: state.counter },
            },
          };
        },
      ),
      (error) => error instanceof CollabStoreError
        && error.code === 'ack_delivery_failed'
        && error.boundaryCommitted === true,
    );

    const replayAfterAckLoss = await store.transact(
      'run-idempotent',
      {
        idempotencyKey: 'receipt-key-ack-lost',
        requestDigest: 'request-digest-ack-lost',
      },
      () => assert.fail('a boundary-committed receipt must replay without rerunning'),
    );
    assert.equal(replayAfterAckLoss.status, 'accepted');
    assert.equal(replayAfterAckLoss.requestId, 'request-ack-lost');
    assert.equal((await store.recover('run-idempotent')).state.counter, 2);

    const boundary = await store.readBoundary('run-idempotent');
    const ledger = path.join(await store.runDir('run-idempotent'), 'ledger.log');
    assert.equal(boundary.offset, (await stat(ledger)).size);
    assert.match(boundary.headDigest, /^sha256:[a-f0-9]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects_truncated_committed_history_and_ignores_only_uncommitted_tail', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-recovery', {
      run: {
        runId: 'run-recovery',
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      value: 0,
    });

    const appendValue = (idempotencyKey, faultAt = null) =>
      store.transact(
        'run-recovery',
        {
          idempotencyKey,
          requestDigest: `digest:${idempotencyKey}`,
          ...(faultAt ? { faultAt } : {}),
        },
        (state) => {
          state.value += 1;
          return {
            state,
            events: [{ type: 'value_set', value: state.value }],
            receipt: {
              schemaVersion: 1,
              action: 'status',
              status: 'completed',
              code: null,
              requestId: idempotencyKey,
              details: { value: state.value },
            },
          };
        },
      );

    await appendValue('committed-1');
    await appendValue('committed-2');
    const beforeFault = await store.readBoundary('run-recovery');

    await assert.rejects(
      appendValue('tail-write', 'afterLedgerSync'),
      (error) => error instanceof CollabStoreError
        && error.code === 'boundary_publish_failed'
        && error.boundaryCommitted === false,
    );

    const inspected = await store.recover('run-recovery');
    assert.equal(inspected.state.value, 2);
    assert.ok(inspected.uncommittedTailBytes > 0);
    const cleaned = await store.recover('run-recovery', { truncateUncommitted: true });
    assert.equal(cleaned.uncommittedTailBytes, 0);
    assert.equal((await stat(path.join(await store.runDir('run-recovery'), 'ledger.log'))).size, beforeFault.offset);

    await assert.rejects(
      appendValue('write-before-boundary', 'afterAppendBeforeSync'),
      (error) => error instanceof CollabStoreError
        && error.code === 'ledger_sync_failed',
    );
    const afterWriteFault = await store.recover('run-recovery', { truncateUncommitted: true });
    assert.equal(afterWriteFault.state.value, 2);

    const ledger = path.join(await store.runDir('run-recovery'), 'ledger.log');
    const committedBoundary = await store.readBoundary('run-recovery');
    await truncate(ledger, committedBoundary.offset - 3);
    await assert.rejects(
      store.recover('run-recovery'),
      (error) => error instanceof CollabStoreError
        && error.code === 'committed_history_corrupt',
    );
    await assert.rejects(
      appendValue('must-not-write'),
      (error) => error instanceof CollabStoreError
        && error.code === 'store_halted',
    );
    const rawLedger = await readFile(ledger, 'utf8');
    assert.match(rawLedger, /"seq":\d+/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recovers_an_empty_stale_store_lock_after_a_process_interruption', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-stale-lock', {
      run: {
        runId: 'run-stale-lock',
        controlRoot: await realpath(root),
      },
      value: 0,
    });
    const lockPath = path.join(root, '.relay', 'collab', '.locks', 'run-stale-lock.lock');
    await writeFile(lockPath, '', { mode: 0o600 });
    const staleAt = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(lockPath, staleAt, staleAt);

    const updated = await store.transact('run-stale-lock', {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'recovered_after_stale_lock' }],
      };
    });
    assert.equal(updated.value, 1);
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('managed_binding_guards_legacy_writers_even_when_coordinator_is_offline', async () => {
  const root = await makeRoot();
  try {
    const lock = await makeClaimFixture(root);
    const {
      readClaimGeneration,
      publishRootBinding,
      settleRootBinding,
      checkLegacyWriter,
      assertRootBindingCurrent,
      COLLAB_BINDING_REL,
    } = await load(STORE_MODULE);

    const generation = await readClaimGeneration(root, 'T900');
    assert.match(generation, /^claim:/);
    assert.notEqual(generation, `claim:${lock.token}`);

    await assert.rejects(
      publishRootBinding({
        controlRoot: root,
        runId: 'run-binding',
        mode: 'worktree',
        task: 'T900',
        initiatorId: 'initiator-1',
        executionRoot: path.join(root, '.relay', 'worktrees', 'T900'),
        baseSha: 'a'.repeat(40),
        claimGeneration: 'claim:wrong-generation',
      }),
      (error) => error?.code === 'stale_claim_generation',
    );

    const binding = await publishRootBinding({
      controlRoot: root,
      runId: 'run-binding',
      mode: 'worktree',
      task: 'T900',
      initiatorId: 'initiator-1',
      executionRoot: path.join(root, '.relay', 'worktrees', 'T900'),
      baseSha: 'a'.repeat(40),
      claimGeneration: generation,
    });
    assert.equal(binding.status, 'active');
    assert.equal(binding.claimGeneration, generation);

    const bindingFile = path.join(root, COLLAB_BINDING_REL);
    const bindingText = await readFile(bindingFile, 'utf8');
    assert.doesNotMatch(bindingText, new RegExp(lock.token));

    await assert.rejects(
      publishRootBinding({
        controlRoot: root,
        runId: 'run-binding-2',
        mode: 'worktree',
        task: 'T900',
        initiatorId: 'initiator-2',
        executionRoot: path.join(root, '.relay', 'worktrees', 'T900'),
        baseSha: 'a'.repeat(40),
        claimGeneration: generation,
      }),
      (error) => error?.code === 'binding_conflict',
    );

    for (const operation of [
      'claim',
      'session_end',
      'batch_session_end',
      'maintenance',
      'cleanup',
      'rescue_takeover',
      'rescue_drop',
    ]) {
      const verdict = await checkLegacyWriter({
        controlRoot: root,
        task: 'T900',
        operation,
      });
      assert.equal(verdict.allowed, false, operation);
      assert.equal(verdict.code, 'managed_binding_active', operation);
      assert.equal(verdict.runId, 'run-binding', operation);
    }

    assert.equal(
      (await assertRootBindingCurrent({
        controlRoot: root,
        runId: 'run-binding',
        task: 'T900',
      })).ok,
      true,
    );

    await writeFile(
      path.join(root, '.relay', 'claims', 'T900.lock'),
      `${JSON.stringify({ ...lock, token: 'replacement-token' })}\n`,
      'utf8',
    );
    await assert.rejects(
      assertRootBindingCurrent({
        controlRoot: root,
        runId: 'run-binding',
        task: 'T900',
      }),
      (error) => error?.code === 'stale_claim_generation',
    );

    const { relayClaim, relaySessionEnd } = await load(SESSION_MODULE);
    const claimBlocked = await relayClaim({
      root,
      task: 'T900',
      model: 'fixture-model',
    });
    assert.equal(claimBlocked.isError, true);
    assert.match(claimBlocked.content[0].text, /协作绑定|collab/i);

    const maintenanceBlocked = await relaySessionEnd({
      root,
      model: 'fixture-model',
      summary: 'legacy maintenance writer',
      maintenance: true,
    });
    assert.equal(maintenanceBlocked.isError, true);
    assert.match(maintenanceBlocked.content[0].text, /协作绑定|collab/i);

    await settleRootBinding({
      controlRoot: root,
      runId: 'run-binding',
      task: 'T900',
      reason: 'fixture completion',
    });
    const afterSettle = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'maintenance',
    });
    assert.equal(afterSettle.allowed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('coordinator_persists_accepted_commands_before_disconnect_and_control_plane_stays_responsive', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const {
      startCoordinator,
      readCoordinatorEndpoint,
      callCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-coordinator', {
      run: {
        runId: 'run-coordinator',
        controlRoot: await realpath(root),
        planRevision: 0,
        initiatorId: 'initiator-1',
      },
      acceptedCommands: {},
      cancelled: false,
    });

    handle = await startCoordinator({
      controlRoot: root,
      store,
      testMode: true,
    });
    const endpoint = await readCoordinatorEndpoint(root);

    const disconnectedAccept = await connectOnce({
      socketPath: endpoint.socketPath,
      token: endpoint.token,
      timeoutMs: 300,
      destroyAfterMs: 150,
      body: {
        kind: 'test_command',
        runId: 'run-coordinator',
        commandKey: 'accepted-before-disconnect',
        requestDigest: 'accepted-digest',
        receipt: {
          schemaVersion: 1,
          action: 'status',
          status: 'accepted',
          code: null,
          requestId: 'request-disconnect',
          details: { accepted: true },
        },
        delayMs: 500,
      },
    }).catch((error) => ({ ok: false, transportError: error?.message || String(error) }));

    await sleep(20);
    const replayed = await callCoordinator(root, {
      kind: 'test_receipt',
      runId: 'run-coordinator',
      commandKey: 'accepted-before-disconnect',
    }, { timeoutMs: 500 });
    assert.equal(
      replayed.ok,
      true,
      JSON.stringify({ replayed, disconnectedAccept }),
    );
    assert.equal(replayed.receipt.status, 'accepted');
    assert.equal(replayed.receipt.requestId, 'request-disconnect');

    const slow = connectOnce({
      socketPath: endpoint.socketPath,
      token: endpoint.token,
      timeoutMs: 2_000,
      body: {
        kind: 'test_command',
        runId: 'run-coordinator',
        commandKey: 'slow-command',
        requestDigest: 'slow-digest',
        receipt: {
          schemaVersion: 1,
          action: 'resume',
          status: 'accepted',
          code: null,
          requestId: 'request-slow',
          details: {},
        },
        delayMs: 350,
      },
    });
    await sleep(20);
    const startedAt = performance.now();
    const [ping, status, cancel] = await Promise.all([
      callCoordinator(root, { kind: 'ping' }, { timeoutMs: 250 }),
      callCoordinator(root, {
        kind: 'status',
        runId: 'run-coordinator',
      }, { timeoutMs: 250 }),
      callCoordinator(root, {
        kind: 'cancel',
        runId: 'run-coordinator',
        requestId: 'cancel-while-slow',
      }, { timeoutMs: 250 }),
    ]);
    const elapsed = performance.now() - startedAt;
    assert.equal(ping.ok, true);
    assert.equal(status.ok, true);
    assert.equal(cancel.ok, true);
    assert.equal(cancel.cancelled, true);
    assert.ok(elapsed < 250, `control-plane response took ${elapsed.toFixed(1)}ms`);
    assert.equal((await slow).ok, true);

    const recovered = await store.recover('run-coordinator');
    assert.equal(recovered.state.cancelled, true);
    assert.equal(
      recovered.state.acceptedCommands['accepted-before-disconnect'].receipt.requestId,
      'request-disconnect',
    );
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('public_facade_reuses_the_single_coordinator_and_replays_start_receipt', async () => {
  const root = await makeRoot();
  const alias = `${root}-alias`;
  let handle = null;
  try {
    await symlink(root, alias, 'dir');
    const {
      startCoordinator,
      invokeCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
    });
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'fixture',
      },
      requestId: 'start-public-facade',
    };
    const facade = {
      identity: {
        kind: 'user',
        id: 'user-1',
        authenticated: true,
      },
      capabilities: {},
    };
    const first = await invokeCoordinator(root, {
      ...facade,
      request,
    });
    const aliasRequest = {
      ...request,
      root: alias,
    };
    const second = await invokeCoordinator(alias, {
      ...facade,
      request: aliasRequest,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.receipt.status, 'accepted');
    assert.deepEqual(second.receipt, first.receipt);
    assert.equal(second.receipt.details.runId, first.receipt.details.runId);

    process.env.RELAY_COLLAB_FACADE_JSON = JSON.stringify(facade);
    const { relayCollab } = await load(CONTRACT_MODULE);
    const publicResult = await relayCollab(request);
    const publicReceipt = JSON.parse(publicResult.content[0].text);
    assert.notEqual(publicResult.isError, true);
    assert.deepEqual(publicReceipt, first.receipt);

    const runDirs = await import('node:fs/promises')
      .then(({ readdir }) => readdir(path.join(root, '.relay', 'collab'), { withFileTypes: true }));
    assert.equal(
      runDirs.filter((entry) => entry.isDirectory() && entry.name.startsWith('run-')).length,
      1,
    );
  } finally {
    delete process.env.RELAY_COLLAB_FACADE_JSON;
    if (handle) await handle.close().catch(() => {});
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('worktree_start_replay_survives_claim_generation_loss', async () => {
  const root = await makeRoot();
  await makeClaimFixture(root, { task: 'T920', token: 'worktree-start-generation' });
  const alias = `${root}-alias`;
  await symlink(root, alias, 'dir');
  let handle = null;
  try {
    const {
      startCoordinator,
      invokeCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
    });
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T920',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'start-worktree-replay',
    };
    const facade = {
      identity: {
        kind: 'user',
        id: 'user-1',
        authenticated: true,
      },
      capabilities: {},
    };
    const first = await invokeCoordinator(root, { ...facade, request });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.receipt.status, 'accepted');

    await rm(path.join(root, '.relay', 'claims', 'T920.lock'), { force: true });
    const replayed = await invokeCoordinator(alias, { ...facade, request });
    assert.deepEqual(replayed.receipt, first.receipt);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
