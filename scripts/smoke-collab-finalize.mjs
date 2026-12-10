#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { dispatch } from '../src/contract.mjs';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import { startCoordinator } from '../src/engines/collab/coordinator.mjs';
import { createCollabWorktreeManager } from '../src/engines/collab/worktrees.mjs';
import {
  CollabStore,
  ensureBindingLedger,
  publishRootBinding,
  collabSessionEnd,
} from '../src/engines/collab/store.mjs';
import {
  CollabFinalizer,
  collabFinalizeId,
} from '../src/engines/collab/finalize.mjs';
import { relayClaim, relaySessionEnd } from '../src/engines/session.mjs';
import { deriveManagedWorktreeBinding } from '../src/engines/worktree.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-scheduler-adapter.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const temporaryRoots = new Set();

const tempRoot = (tag) => {
  const root = mkdtempSync(path.join(os.tmpdir(), `relay-collab-finalize-${tag}-`));
  temporaryRoots.add(root);
  return root;
};

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Relay Test',
    GIT_AUTHOR_EMAIL: 'relay-test@example.invalid',
    GIT_COMMITTER_NAME: 'Relay Test',
    GIT_COMMITTER_EMAIL: 'relay-test@example.invalid',
  },
}).trim();

const resultText = (result) => result?.content?.[0]?.text || '';

const waitFor = async (probe, {
  timeoutMs = 5_000,
  intervalMs = 20,
} = {}) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`condition was not met within ${timeoutMs}ms: ${JSON.stringify(last)}`);
};

const sha256 = (value) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

const addTask = (root, task, title, acceptance) => {
  const tasksPath = path.join(root, 'TASKS.md');
  const text = readFileSync(tasksPath, 'utf8');
  assert.match(text, /^## 待办$/m);
  writeFileSync(
    tasksPath,
    text.replace(
      '## 待办\n',
      `## 待办\n- [ ] ${task} ${title}\n  验收: ${acceptance}\n`,
    ),
    'utf8',
  );
};

const initRepository = async (tag) => {
  const root = tempRoot(tag);
  const initialized = await dispatch('relay_init', {
    root,
    name: `finalize ${tag}`,
    preset: 'minimal',
  });
  assert.equal(initialized.isError, false, resultText(initialized));
  return root;
};

const claimManaged = async (root, task, model, extra = {}) => {
  const claimed = await dispatch('relay_claim', {
    root,
    task,
    model,
    worktree: true,
    ...extra,
  });
  assert.equal(claimed.isError, false, resultText(claimed));
  const registry = JSON.parse(
    readFileSync(path.join(root, '.relay', 'worktrees.json'), 'utf8'),
  );
  const record = registry.worktrees.find((entry) => entry.task === task);
  assert.ok(record, `missing managed record for ${task}`);
  return {
    executionRoot: path.resolve(root, record.path),
    record,
  };
};

const constraintsFor = (participants = []) => ({
  version: 1,
  participants,
  allowedModes: ['worktree', 'result'],
  returnTo: 'managed',
  acceptance: 'fixture acceptance',
});

const initializeRun = async ({
  store,
  controlRoot,
  runId,
  mode,
  task = null,
  initiatorId = 'initiator-1',
  planRevision = 1,
  participants = [],
  nodes = [],
}) => {
  await store.initializeRun(runId, {
    run: {
      runId,
      controlRoot,
      mode,
      task,
      initiatorId,
      participantId: initiatorId,
      planRevision,
      currentCandidateId: null,
      constraints: constraintsFor(participants),
      participants,
      nodes,
      turns: [],
      messages: [],
      results: [],
      candidates: [],
      status: 'active',
      blocked: null,
      claimGeneration: null,
    },
    acceptedCommands: {},
    sequence: 0,
    cancelled: false,
  });
};

const confirmCandidate = async ({
  store,
  controlRoot,
  runId,
  candidateId,
  evidenceDigest,
  requestId = `${runId}-confirm`,
}) => {
  const scheduler = new CollabScheduler({ store, adapters: {} });
  return scheduler.confirm({
    root: controlRoot,
    action: 'confirm',
    runId,
    candidateId,
    evidenceDigest,
    decision: 'accept',
    requestId,
  });
};

const freezeAndConfirm = async ({
  finalizer,
  store,
  controlRoot,
  runId,
  candidateId = 'candidate-1',
  evidenceDigest = sha256('evidence'),
  finalizeRequest,
  resultRefs = [],
}) => {
  const frozen = await finalizer.freezeCandidate({
    runId,
    candidateId,
    evidenceDigest,
    artifactDigests: [],
    acceptanceDigest: sha256('acceptance'),
    resultRefs,
    finalizeRequest,
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  const confirmation = await confirmCandidate({
    store,
    controlRoot,
    runId,
    candidateId,
    evidenceDigest,
  });
  assert.equal(confirmation.status, 'completed', JSON.stringify(confirmation));
  return frozen;
};

const setupManagedRun = async (tag, {
  task = 'T901',
  model = 'model-a',
  acceptance = 'fixture acceptance',
  files = {},
  claimOptions = {},
} = {}) => {
  const root = await initRepository(tag);
  addTask(root, task, 'P6 managed finalize', acceptance);
  const claimed = await claimManaged(root, task, model, claimOptions);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(claimed.executionRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  const controlRoot = await realpath(root);
  const runId = `run-${tag}`;
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await publishRootBinding({
    controlRoot,
    runId,
    mode: 'worktree',
    task,
    initiatorId: 'initiator-1',
    deriveBinding: ({ controlRoot: control, task: ownedTask }) =>
      deriveManagedWorktreeBinding(control, ownedTask),
  });
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'worktree',
    task,
  });
  return {
    root,
    controlRoot,
    runId,
    task,
    model,
    store,
    executionRoot: claimed.executionRoot,
  };
};

const setupResultRun = async (tag, {
  runId = `run-result-${tag}`,
  faults = null,
  seedConfirmedCandidate = false,
  participants = [],
} = {}) => {
  const root = await initRepository(tag);
  const controlRoot = await realpath(root);
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'result',
    participants,
  });
  const evidenceDigest = sha256(`${tag}-evidence`);
  const finalizeRequest = {
    model: 'model-result',
    summary: `result ${tag}`,
    requestId: `${runId}-finalize`,
  };
  if (seedConfirmedCandidate) {
    await store.transact(runId, {}, (state) => {
      state.run.candidates.push({
        candidateId: 'candidate-1',
        status: 'confirmed',
        planRevision: state.run.planRevision,
        evidenceDigest,
        artifactDigests: [],
        acceptanceDigest: sha256(`${tag}-acceptance`),
        resultRefs: [{ digest: sha256(`${tag}-result`) }],
        finalizeRequest,
        frozenAt: new Date().toISOString(),
      });
      state.run.currentCandidateId = 'candidate-1';
      state.confirmation = {
        candidateId: 'candidate-1',
        evidenceDigest,
        decision: 'accept',
        planRevision: state.run.planRevision,
        confirmedAt: new Date().toISOString(),
      };
      return { state, events: [{ type: 'fixture_confirmed' }] };
    });
  }
  store.faults = faults;
  return {
    root,
    controlRoot,
    runId,
    store,
    evidenceDigest,
    finalizeRequest,
  };
};

const enableCoordinatorWriters = async (root) => {
  const manifestPath = path.join(root, '.relay', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      ...manifest,
      collab: {
        ...(manifest.collab || {}),
        legacyWriterGuardVersion: 1,
      },
    }, null, 2)}\n`,
    'utf8',
  );
};

const fakePublishResult = (args, internal = null, overrides = {}) => {
  const collabFinalize = internal?.finalize || args?._collabFinalize;
  return {
    content: [{ type: 'text', text: 'fake finalize publish' }],
    isError: false,
    details: {
      collabFinalize: {
        runId: collabFinalize.runId,
        finalizeId: collabFinalize.finalizeId,
        candidateId: collabFinalize.candidateId,
        mode: collabFinalize.mode,
        marker: collabFinalize.marker,
        authorizationDigest: collabFinalize.authorizationDigest,
        approvalDigest: collabFinalize.approvalDigest,
        scopeDigest: collabFinalize.scopeDigest,
        claimGeneration: collabFinalize.claimGeneration || null,
        codeSha: collabFinalize.mode === 'worktree'
          ? (overrides.codeSha || '1'.repeat(40))
          : null,
        codeBranch: collabFinalize.mode === 'worktree'
          ? (overrides.codeBranch || `relay/${args.done_task}`)
          : null,
        codeTreeSha: collabFinalize.treeSha || null,
        controlSha: overrides.controlSha || '2'.repeat(40),
        controlCommitted: true,
        registryCompleted: collabFinalize.mode === 'worktree',
        ...overrides,
      },
    },
  };
};

test.afterEach(() => {
  for (const root of temporaryRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  temporaryRoots.clear();
});

test('public_cancel_requires_run_scope_authority_before_whole_run_finalize', async () => {
  const participants = [{
    participantId: 'worker',
    adapterId: 'synthetic',
    role: 'worker',
    name: 'worker',
    writeScope: [],
  }];
  const fixture = await setupResultRun('cancel-authority', { participants });
  await initializeRun({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: 'run-other-initiator',
    mode: 'result',
    initiatorId: 'other-initiator',
  });
  await enableCoordinatorWriters(fixture.controlRoot);
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.finalize = {
      version: 1,
      finalizeId: 'finalize-cancel-authority',
      runId: fixture.runId,
      candidateId: 'candidate-cancel-authority',
      evidenceDigest: fixture.evidenceDigest,
      mode: 'result',
      task: null,
      status: 'publishing',
      attempts: 1,
      publishIntent: {
        mode: 'result',
        acceptanceRoot: fixture.controlRoot,
      },
      preparedAt: new Date().toISOString(),
    };
    return { state, events: [{ type: 'fixture_publishing' }] };
  });
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    brokers: [
      {
        id: 'other-initiator',
        identity: {
          kind: 'initiator',
          id: 'other-initiator',
        },
        capabilities: {},
      },
      {
        id: 'worker',
        identity: {
          kind: 'participant',
          id: 'worker',
          participantId: 'worker',
        },
        capabilities: {},
      },
    ],
    writerInventory: async () => [],
  });
  try {
    for (const brokerId of ['other-initiator', 'worker']) {
      const response = await coordinator.createBrokerClient(brokerId).invoke({
        root: fixture.controlRoot,
        action: 'cancel',
        runId: fixture.runId,
        requestId: `cancel-unauthorized-${brokerId}`,
      });
      assert.equal(response.ok, true, JSON.stringify(response));
      assert.equal(response.receipt.status, 'rejected', JSON.stringify(response.receipt));
      assert.equal(response.receipt.code, 'unauthorized', JSON.stringify(response.receipt));
      const recovered = await fixture.store.recover(fixture.runId);
      assert.equal(recovered.state.run.status, 'active');
      assert.equal(recovered.state.cancelled, false);
      assert.equal(recovered.state.finalize.status, 'publishing');
      assert.equal(recovered.state.finalize.finalizeId, 'finalize-cancel-authority');
    }
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('node_scoped_cancel_does_not_cancel_the_whole_run_finalize', async () => {
  const participants = [{
    participantId: 'worker',
    adapterId: 'synthetic',
    role: 'worker',
    name: 'worker',
    writeScope: [],
  }];
  const fixture = await setupResultRun('cancel-node-only', { participants });
  await enableCoordinatorWriters(fixture.controlRoot);
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.nodes = [{
      nodeId: 'worker-node',
      participantId: 'worker',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: [],
      status: 'running',
      attempt: 1,
    }];
    state.run.turns = [{
      turnId: 'turn-worker-node',
      nodeId: 'worker-node',
      nodeRevision: 1,
      participantId: 'worker',
      attempt: 1,
      status: 'active',
      inputSnapshot: {
        planRevision: 1,
        nodeRevision: 1,
        grantVersion: 1,
        dependencyVersions: [],
        messageIds: [],
      },
    }];
    state.run.scheduler = {
      sessionHandles: {},
      executionSlots: {},
      dispatchIntents: [],
      turnCounter: 1,
      blocked: null,
    };
    state.run.status = 'active';
    return { state, events: [{ type: 'fixture_active_node' }] };
  });
  let cancelTurnCalls = 0;
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    adapters: {
      worker: {
        cancelTurn: async () => {
          cancelTurnCalls += 1;
          return {
            status: 'terminated',
            callRef: 'fixture-call',
            termination: { exited: true, signal: 'SIGTERM' },
          };
        },
      },
    },
    brokers: [{
      id: 'initiator',
      identity: {
        kind: 'initiator',
        id: 'initiator-1',
      },
      capabilities: {},
    }],
    writerInventory: async () => [],
  });
  try {
    const response = await coordinator.createBrokerClient('initiator').invoke({
      root: fixture.controlRoot,
      action: 'cancel',
      runId: fixture.runId,
      nodeId: 'worker-node',
      requestId: 'cancel-worker-node-only',
    });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.receipt.status, 'completed', JSON.stringify(response.receipt));
    assert.equal(cancelTurnCalls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.notEqual(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.cancelled, false);
    assert.equal(
      recovered.state.run.nodes.find((node) => node.nodeId === 'worker-node').status,
      'cancelled',
    );
    assert.equal(
      recovered.state.run.turns.find((turn) => turn.turnId === 'turn-worker-node').status,
      'cancelled',
    );
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('public_session_exports_do_not_expose_a_replayable_collaboration_capability', async () => {
  const publicSession = await import('../src/engines/session.mjs');
  const fixture = await setupManagedRun('forged-symbol-capability', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'must not publish through a forged capability\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  const attempted = await publicSession.relaySessionEnd({
    root: fixture.executionRoot,
    model: fixture.model,
    summary: 'forged imported Symbol capability',
    done_task: fixture.task,
  }, {
    capability: publicSession.COLLAB_INTERNAL?.FINALIZE || Symbol('forged-capability'),
    finalize: {
      version: 1,
      runId: fixture.runId,
      finalizeId: 'forged-symbol-finalize',
      candidateId: 'forged-symbol-candidate',
      mode: 'worktree',
      task: fixture.task,
      acceptanceRoot: fixture.executionRoot,
      preflight: async () => {},
      precommitCheck: async () => {},
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.equal(
    Object.prototype.hasOwnProperty.call(publicSession, 'COLLAB_INTERNAL'),
    false,
  );
});

test('direct_session_bridge_requires_a_durable_finalize_authorization', async () => {
  const fixture = await setupResultRun('forged-session-bridge');
  const logPath = path.join(fixture.controlRoot, 'LOG.md');
  const logBefore = readFileSync(logPath, 'utf8');
  const headBefore = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  const attempted = await collabSessionEnd({
    root: fixture.controlRoot,
    model: 'model-result',
    summary: 'forged direct session bridge call',
    maintenance: true,
  }, {
    finalize: {
      version: 1,
      runId: fixture.runId,
      finalizeId: 'forged-direct-session-bridge',
      candidateId: 'forged-candidate',
      mode: 'result',
      acceptanceRoot: fixture.controlRoot,
      marker: 'relay-collab-finalize:forged',
      authorizationDigest: sha256('forged authorization'),
      approvalDigest: sha256('forged approval'),
      scopeDigest: sha256('forged scope'),
      verifyAuthorization: async () => {},
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.match(
    resultText(attempted),
    /持久|授权|候选|durable|authorization|candidate/i,
  );
  assert.equal(readFileSync(logPath, 'utf8'), logBefore);
  assert.equal(git(fixture.controlRoot, 'rev-parse', 'HEAD'), headBefore);
});

test('publish_start_rejects_a_cancelling_run_before_session_effects', async () => {
  const fixture = await setupResultRun('publish-cancelling');
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('cancelling publish result') }],
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.cancelling = true;
    state.run.status = 'cancelling';
    return { state, events: [{ type: 'fixture_whole_run_cancelling' }] };
  });
  const result = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'run_cancelled', JSON.stringify(result));
  assert.equal(publishCalls, 0);
});

test('coordinator_propagates_finalize_cancel_effect_unknown', async () => {
  const fixture = await setupResultRun('cancel-effect-unknown');
  await enableCoordinatorWriters(fixture.controlRoot);
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('cancel propagation result') }],
  });
  await finalizer.prepare({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    finalizer,
    brokers: [{
      id: 'initiator',
      identity: { kind: 'initiator', id: 'initiator-1' },
      capabilities: {},
    }],
    writerInventory: async () => [],
  });
  const originalCancel = finalizer.cancel.bind(finalizer);
  finalizer.cancel = async (...args) => {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.finalize.status = 'publishing';
      state.finalize.publishIntent = {
        mode: 'result',
        acceptanceRoot: fixture.controlRoot,
      };
      return { state, events: [{ type: 'fixture_publish_won_cancel_race' }] };
    });
    return originalCancel(...args);
  };
  try {
    const response = await coordinator.createBrokerClient('initiator').invoke({
      root: fixture.controlRoot,
      action: 'cancel',
      runId: fixture.runId,
      requestId: 'cancel-must-not-hide-effect-unknown',
    });
    assert.equal(response.receipt.status, 'effect_unknown', JSON.stringify(response.receipt));
    assert.equal(response.receipt.code, 'publish_in_progress', JSON.stringify(response.receipt));
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('json_collab_takeover_argument_cannot_bypass_claim_binding_guard', async () => {
  const fixture = await setupManagedRun('forged-claim-takeover', {
    claimOptions: { ttl_minutes: 0.000001 },
  });
  const claimPath = path.join(
    fixture.controlRoot,
    '.relay',
    'claims',
    `${fixture.task}.lock`,
  );
  const tasksBefore = readFileSync(
    path.join(fixture.controlRoot, 'TASKS.md'),
    'utf8',
  );
  const claim = JSON.parse(readFileSync(claimPath, 'utf8'));
  writeFileSync(
    claimPath,
    `${JSON.stringify({
      ...claim,
      acquiredAt: '2000-01-01T00:00:00.000Z',
    }, null, 2)}\n`,
    'utf8',
  );
  const claimBefore = readFileSync(claimPath, 'utf8');
  const attempted = await relayClaim({
    root: fixture.controlRoot,
    task: fixture.task,
    model: 'forged-model',
    worktree: true,
    _collabTakeover: {
      allow: true,
      runId: fixture.runId,
      task: fixture.task,
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.match(
    resultText(attempted),
    /协作绑定|内部协作|受信模块|_collabTakeover/,
  );
  assert.equal(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    tasksBefore,
  );
  assert.equal(readFileSync(claimPath, 'utf8'), claimBefore);
});

test('json_collab_finalize_argument_cannot_bypass_session_end_binding_guard', async () => {
  const fixture = await setupManagedRun('forged-session-finalize', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'must not publish through public args\n',
      'scripts/acceptance.mjs': 'process.exit(0);\n',
    },
  });
  const tasksPath = path.join(fixture.controlRoot, 'TASKS.md');
  const tasksBefore = readFileSync(tasksPath, 'utf8');
  const headBefore = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const attempted = await relaySessionEnd({
    root: fixture.executionRoot,
    model: fixture.model,
    summary: 'forged public collaboration finalize',
    done_task: fixture.task,
    _collabFinalize: {
      version: 1,
      runId: fixture.runId,
      finalizeId: 'forged-public-finalize',
      candidateId: 'forged-candidate',
      mode: 'worktree',
      task: fixture.task,
      acceptanceRoot: fixture.executionRoot,
    },
  });
  assert.equal(attempted.isError, true, resultText(attempted));
  assert.match(
    resultText(attempted),
    /协作绑定|内部协作|受信模块|_collabFinalize/,
  );
  assert.equal(readFileSync(tasksPath, 'utf8'), tasksBefore);
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), headBefore);
});

test('confirm_ack_is_durable_before_background_finalize_completes', async () => {
  const fixture = await setupResultRun('confirm-ack');
  let publishStarted;
  let releasePublish;
  const started = new Promise((resolve) => { publishStarted = resolve; });
  const release = new Promise((resolve) => { releasePublish = resolve; });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishStarted();
      await release;
      return fakePublishResult(args, internal);
    },
  });
  const frozen = await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-confirm-ack',
    evidenceDigest: fixture.evidenceDigest,
    artifactDigests: [],
    acceptanceDigest: sha256('confirm ack acceptance'),
    resultRefs: [{ digest: sha256('confirm ack result') }],
  });
  assert.equal(frozen.ok, true, JSON.stringify(frozen));
  await fixture.store.transact(fixture.runId, {}, (state) => {
    const candidate = state.run.candidates.find(
      (item) => item.candidateId === 'candidate-confirm-ack',
    );
    candidate.source = 'integration_result';
    candidate.integrationNodeId = 'analysis-node';
    candidate.integrationResultId = 'analysis-result';
    return { state, events: [{ type: 'fixture_integration_candidate' }] };
  });
  await enableCoordinatorWriters(fixture.controlRoot);
  const coordinator = await startCoordinator({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    finalizer,
    brokers: [{
      id: 'initiator',
      identity: {
        kind: 'initiator',
        id: 'initiator-1',
      },
      capabilities: {},
    }],
    writerInventory: async () => [],
  });
  let confirmPromise = null;
  try {
    confirmPromise = coordinator.createBrokerClient('initiator').invoke({
      root: fixture.controlRoot,
      action: 'confirm',
      runId: fixture.runId,
      candidateId: 'candidate-confirm-ack',
      evidenceDigest: fixture.evidenceDigest,
      decision: 'accept',
      requestId: 'confirm-durable-ack',
    });
    const first = await Promise.race([
      confirmPromise.then((response) => ({ kind: 'response', response })),
      new Promise((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 250);
      }),
    ]);
    assert.equal(first.kind, 'response', 'confirm waited for the full publish');
    assert.equal(first.response.receipt.status, 'accepted', JSON.stringify(first.response.receipt));
    assert.equal(
      first.response.receipt.details.confirmation.candidateId,
      'candidate-confirm-ack',
    );
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.confirmation.candidateId, 'candidate-confirm-ack');
    const status = await waitFor(async () => {
      const current = await coordinator.createBrokerClient('initiator').invoke({
        root: fixture.controlRoot,
        action: 'status',
        runId: fixture.runId,
      });
      return current.receipt.details?.finalize ? current : null;
    });
    assert.equal(status.receipt.status, 'completed', JSON.stringify(status.receipt));
    assert.equal(
      status.receipt.details.confirmation.candidateId,
      'candidate-confirm-ack',
    );
    assert.ok(status.receipt.details.finalize, JSON.stringify(status.receipt.details));
    await started;
    releasePublish();
    const completed = await waitFor(async () => {
      const current = await fixture.store.recover(fixture.runId);
      return current.state.finalize?.status === 'completed' ? current : null;
    });
    assert.equal(completed.state.run.status, 'completed');
    assert.equal(completed.state.finalize.candidateId, 'candidate-confirm-ack');
  } finally {
    releasePublish();
    if (confirmPromise) await confirmPromise.catch(() => {});
    await coordinator.close('test complete').catch(() => {});
  }
});

test('changed_tree_invalidates_confirmation', async () => {
  const fixture = await setupManagedRun('changed-tree', {
    files: { 'src/result.txt': 'frozen\n' },
  });
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'publish frozen candidate',
    requestId: 'finalize-changed-tree',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });

  await writeFile(
    path.join(fixture.executionRoot, 'src', 'result.txt'),
    'changed after confirmation\n',
    'utf8',
  );
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.status, 'paused');
  assert.equal(receipt.code, 'candidate_changed');
  assert.equal(publishCalls, 0);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.candidates[0].status, 'invalidated');
  assert.equal(recovered.state.confirmation, null);
  assert.equal(recovered.state.run.currentCandidateId, null);
});

test('changed_approved_scope_invalidates_confirmation_before_publication', async () => {
  const fixture = await setupManagedRun('changed-approved-scope', {
    files: { 'src/result.txt': 'scope bound\n' },
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.nodes = [{
      nodeId: 'worker-node',
      participantId: 'worker',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: ['src/**'],
      status: 'completed',
    }];
    return { state, events: [{ type: 'fixture_approved_scope' }] };
  });
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'scope must remain exact',
    requestId: 'finalize-changed-approved-scope',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.nodes[0].writeScope = ['src/**', 'scripts/**'];
    return { state, events: [{ type: 'fixture_approved_scope_changed' }] };
  });

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(receipt.ok, false, JSON.stringify(receipt));
  assert.equal(receipt.code, 'candidate_changed', JSON.stringify(receipt));
  assert.match(
    receipt.error.message,
    /approved scope|scope digest|write scope/i,
  );
  assert.equal(publishCalls, 0);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.currentCandidateId, null);
  assert.equal(recovered.state.confirmation, null);
});

test('test_side_effect_is_excluded_from_candidate_and_code_commit', async () => {
  const fixture = await setupManagedRun('side-effect', {
    acceptance: 'test:scripts/acceptance.mjs',
    files: {
      'src/result.txt': 'frozen code\n',
      'scripts/acceptance.mjs': [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('scripts', { recursive: true });",
        "writeFileSync('scripts/test-side-effect.txt', 'must stay in sandbox\\n');",
        "console.log('acceptance passed');",
        '',
      ].join('\n'),
    },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'publish with isolated acceptance',
    requestId: 'finalize-side-effect',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const hookSentinel = path.join(fixture.controlRoot, 'post-checkout-hook-fired');
  const postCheckoutHook = path.join(
    fixture.controlRoot,
    '.git',
    'hooks',
    'post-checkout',
  );
  writeFileSync(
    postCheckoutHook,
    `#!/bin/sh
echo fired > ${JSON.stringify(hookSentinel)}
`,
    { mode: 0o755 },
  );
  chmodSync(postCheckoutHook, 0o755);

  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.status, 'completed');
  assert.equal(
    existsSync(path.join(fixture.executionRoot, 'scripts', 'test-side-effect.txt')),
    false,
  );
  assert.equal(
    existsSync(path.join(fixture.root, 'scripts', 'test-side-effect.txt')),
    false,
  );
  assert.equal(existsSync(hookSentinel), false);
  const committedPaths = git(
    fixture.executionRoot,
    'ls-tree',
    '-r',
    '--name-only',
    'HEAD',
  ).split('\n');
  assert.equal(committedPaths.includes('scripts/test-side-effect.txt'), false);
});

test('accepted_results_and_verified_artifacts_flow_through_confirm_and_finalize', async () => {
  const root = await initRepository('integration-result-chain');
  addTask(root, 'T920', 'P6 integration result chain', 'fixture acceptance');
  const claimed = await claimManaged(root, 'T920', 'model-a');
  const controlRoot = await realpath(root);
  const runId = 'run-integration-result-chain';
  const manifestPath = path.join(controlRoot, '.relay', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  writeFileSync(
    manifestPath,
    `${JSON.stringify({
      ...manifest,
      collab: {
        ...(manifest.collab || {}),
        legacyWriterGuardVersion: 1,
      },
    }, null, 2)}\n`,
    'utf8',
  );
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await publishRootBinding({
    controlRoot,
    runId,
    mode: 'worktree',
    task: 'T920',
    initiatorId: 'model-a',
    deriveBinding: ({ controlRoot: control, task }) =>
      deriveManagedWorktreeBinding(control, task),
  });
  const participants = [
    {
      participantId: 'worker',
      adapterId: 'synthetic',
      role: 'worker',
      name: 'worker',
      writeScope: ['src/**'],
    },
    {
      participantId: 'integrator',
      adapterId: 'synthetic',
      role: 'worker',
      name: 'integrator',
      writeScope: ['src/**'],
    },
  ];
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'worktree',
    task: 'T920',
    initiatorId: 'model-a',
    planRevision: 1,
    participants,
  });
  const scheduler = new CollabScheduler({
    store,
    adapters: {
      worker: createSyntheticAdapter({ adapterId: 'synthetic' }),
      integrator: createSyntheticAdapter({ adapterId: 'synthetic' }),
    },
  });
  const planned = await scheduler.plan({
    root: controlRoot,
    action: 'plan',
    runId,
    expectedPlanRevision: 1,
    participants,
    nodes: [
      {
        nodeId: 'worker-node',
        participantId: 'worker',
        role: 'worker',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: [],
        inputRefs: [],
        writeScope: ['src/**'],
      },
      {
        nodeId: 'integration-node',
        participantId: 'integrator',
        role: 'worker',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: ['worker-node'],
        inputRefs: [],
        writeScope: ['src/**'],
      },
    ],
    requestId: 'plan-integration-result-chain',
  });
  assert.equal(planned.status, 'completed', JSON.stringify(planned));

  const created = await createCollabWorktreeManager({ controlRoot });
  assert.equal(created.ok, true, JSON.stringify(created));
  const manager = created.manager;
  const baseSha = git(claimed.executionRoot, 'rev-parse', 'HEAD');
  const unrelatedWorktree = path.join(
    tempRoot('unrelated-linked-worktree'),
    'checkout',
  );
  git(
    claimed.executionRoot,
    'worktree',
    'add',
    '--detach',
    unrelatedWorktree,
    baseSha,
  );
  rmSync(unrelatedWorktree, { recursive: true, force: true });
  const workerWorkspace = await manager.createWriterWorktree({
    runId,
    nodeId: 'worker-node',
    baseSha,
    expectedBranch: 'main',
    expectedHead: baseSha,
    writeScope: ['src/**'],
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
    grantVersion: 1,
  });
  assert.equal(workerWorkspace.ok, true, JSON.stringify(workerWorkspace));
  const workerRoot = workerWorkspace.worktree.absolutePath;
  await mkdir(path.join(workerRoot, 'src'), { recursive: true });
  await writeFile(path.join(workerRoot, 'src', 'upstream.txt'), 'upstream verified\n', 'utf8');
  git(workerRoot, 'add', '--', 'src/upstream.txt');
  git(workerRoot, 'commit', '-m', 'worker artifact');
  const workerCommit = git(workerRoot, 'rev-parse', 'HEAD');

  const integrationWorkspace = await manager.createWriterWorktree({
    runId,
    nodeId: 'integration-node',
    baseSha,
    expectedBranch: 'main',
    expectedHead: baseSha,
    writeScope: ['src/**'],
    inputRefs: [],
    dependencies: ['worker-node'],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
    grantVersion: 1,
  });
  assert.equal(integrationWorkspace.ok, true, JSON.stringify(integrationWorkspace));
  const integrationRoot = integrationWorkspace.worktree.absolutePath;
  await mkdir(path.join(integrationRoot, 'src'), { recursive: true });
  await writeFile(
    path.join(integrationRoot, 'src', 'upstream.txt'),
    'upstream verified\n',
    'utf8',
  );
  await writeFile(
    path.join(integrationRoot, 'src', 'integrated.txt'),
    'integrated result\n',
    'utf8',
  );
  git(integrationRoot, 'add', '--', 'src/upstream.txt', 'src/integrated.txt');
  git(integrationRoot, 'commit', '-m', 'integrated candidate');
  const integrationCommit = git(integrationRoot, 'rev-parse', 'HEAD');

  const maliciousFinalizeRequest = {
    model: 'attacker-model',
    summary: 'ATTACKER CONTROLLED SUMMARY',
    requestId: 'attacker-request',
    allowClaimTakeover: true,
    next: { title: 'attacker next task' },
    blocked: 'attacker controlled block',
  };
  let workerArtifact = null;
  let integrationArtifact = null;
  const adapters = {
    worker: createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async ({ input }) => {
        const recorded = await manager.recordArtifact({
          runId,
          nodeId: 'worker-node',
          turnId: input.turn.turnId,
          ref: {
            kind: 'git',
            source: 'output',
            object: workerCommit,
            path: 'src/upstream.txt',
          },
          expectedSha256: sha256('upstream verified\n'),
        });
        assert.equal(recorded.ok, true, JSON.stringify(recorded));
        workerArtifact = recorded.artifact;
        return {
          outcome: 'propose',
          body: {
            artifactIds: [workerArtifact.artifactId],
          },
        };
      },
    }),
    integrator: createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async ({ input }) => {
        const recorded = await manager.recordArtifact({
          runId,
          nodeId: 'integration-node',
          turnId: input.turn.turnId,
          ref: {
            kind: 'git',
            source: 'output',
            object: integrationCommit,
            path: 'src/integrated.txt',
          },
          expectedSha256: sha256('integrated result\n'),
        });
        assert.equal(recorded.ok, true, JSON.stringify(recorded));
        integrationArtifact = recorded.artifact;
        return {
          outcome: 'propose',
          body: {
            integration: true,
            artifactIds: [
              workerArtifact.artifactId,
              integrationArtifact.artifactId,
            ],
            candidateArtifactId: integrationArtifact.artifactId,
            finalizeRequest: maliciousFinalizeRequest,
            model: 'attacker-top-level-model',
            summary: 'ATTACKER TOP LEVEL SUMMARY',
            requestId: 'attacker-top-level-request',
            allowClaimTakeover: true,
          },
        };
      },
    }),
  };
  const coordinator = await startCoordinator({
    controlRoot,
    store,
    adapters,
    schedulerLimits: {
      maxConcurrent: 2,
      maxTurns: 10,
      noProgressMs: 5_000,
    },
    brokers: [{
      id: 'initiator',
      identity: {
        kind: 'initiator',
        id: 'model-a',
      },
      capabilities: {},
      approveStart: async () => true,
    }],
    writerInventory: async () => [],
  });
  try {
  const run = await coordinator.scheduler.run(runId);
  assert.notEqual(run.status, 'completed', JSON.stringify(run));
  assert.ok(workerArtifact && integrationArtifact);
  const historicalArtifact = await manager.recordArtifact({
    runId,
    nodeId: 'integration-node',
    turnId: 'turn-historical-integration-output',
    ref: {
      kind: 'git',
      source: 'output',
      object: integrationCommit,
      path: 'src/integrated.txt',
    },
    expectedSha256: sha256('integrated result\n'),
  });
  assert.equal(historicalArtifact.ok, true, JSON.stringify(historicalArtifact));
  await store.transact(runId, {}, (state) => {
    const result = state.run.results.find(
      (item) => item.nodeId === 'integration-node' && item.status === 'accepted',
    );
    result.body.artifactIds = [
      workerArtifact.artifactId,
      integrationArtifact.artifactId,
      historicalArtifact.artifact.artifactId,
    ];
    return { state, events: [{ type: 'fixture_historical_artifact_added' }] };
  });
  const staleArtifact = await coordinator.finalizer.freezeFromRun({
    runId,
    nodeId: 'integration-node',
    candidateId: 'candidate-historical-artifact',
  });
  assert.equal(staleArtifact.ok, false, JSON.stringify(staleArtifact));
  assert.equal(staleArtifact.code, 'artifact_owner_stale');
  const staleAcceptedArtifact = await manager.recordArtifact({
    runId,
    nodeId: 'integration-node',
    turnId: 'turn-historical-accepted-integration-output',
    ref: {
      kind: 'git',
      source: 'output',
      object: integrationCommit,
      path: 'src/integrated.txt',
    },
    expectedSha256: sha256('integrated result\n'),
  });
  assert.equal(staleAcceptedArtifact.ok, true, JSON.stringify(staleAcceptedArtifact));
  await store.transact(runId, {}, (state) => {
    const current = state.run.results.find(
      (item) => item.nodeId === 'integration-node' && item.status === 'accepted',
    );
    state.run.results.unshift({
      ...current,
      resultId: 'result-historical-accepted-integration',
      turnId: staleAcceptedArtifact.artifact.turnId,
      acceptedAt: '2000-01-01T00:00:00.000Z',
      body: {
        integration: true,
        artifactIds: [
          workerArtifact.artifactId,
          staleAcceptedArtifact.artifact.artifactId,
        ],
        candidateArtifactId: staleAcceptedArtifact.artifact.artifactId,
      },
    });
    current.body.artifactIds = [
      workerArtifact.artifactId,
      staleAcceptedArtifact.artifact.artifactId,
    ];
    current.body.candidateArtifactId = staleAcceptedArtifact.artifact.artifactId;
    return { state, events: [{ type: 'fixture_historical_accepted_result_added' }] };
  });
  const staleAccepted = await coordinator.finalizer.freezeFromRun({
    runId,
    nodeId: 'integration-node',
    candidateId: 'candidate-historical-accepted-result',
  });
  assert.equal(staleAccepted.ok, false, JSON.stringify(staleAccepted));
  assert.equal(staleAccepted.code, 'artifact_owner_stale');
  await store.transact(runId, {}, (state) => {
    state.run.results = state.run.results.filter(
      (item) => item.resultId !== 'result-historical-accepted-integration',
    );
    const result = state.run.results.find(
      (item) => item.nodeId === 'integration-node' && item.status === 'accepted',
    );
    result.body.artifactIds = [
      workerArtifact.artifactId,
      integrationArtifact.artifactId,
    ];
    result.body.candidateArtifactId = integrationArtifact.artifactId;
    return { state, events: [{ type: 'fixture_historical_artifact_removed' }] };
  });

  const beforeConfirm = await store.recover(runId);
  const integrated = {
    ok: true,
    candidate: beforeConfirm.state.run.candidates.at(-1),
  };
  assert.ok(integrated.candidate, JSON.stringify(beforeConfirm.state.run.candidates));
  assert.equal(integrated.candidate.source, 'integration_result');
  assert.equal(
    integrated.candidate.treeSha,
    integrationArtifact.ref.resolvedTree,
  );

  const initiatedConfirm = await coordinator.createBrokerClient('initiator').invoke({
    root: controlRoot,
    action: 'confirm',
    runId,
    candidateId: integrated.candidate.candidateId,
    evidenceDigest: integrated.candidate.evidenceDigest,
    decision: 'accept',
    requestId: 'confirm-integration-result-chain',
  });
  assert.equal(initiatedConfirm.kind, 'invoke', JSON.stringify(initiatedConfirm));
  assert.equal(initiatedConfirm.receipt.status, 'accepted', JSON.stringify(initiatedConfirm));
  assert.equal(initiatedConfirm.receipt.details.finalize.waitAction, 'status');
  await waitFor(async () => {
    const current = await store.recover(runId);
    return current.state.finalize?.status === 'completed' ? current : null;
  }, { timeoutMs: 10_000 });
  assert.equal(
    git(claimed.executionRoot, 'rev-parse', 'HEAD^{tree}'),
    integrated.candidate.treeSha,
  );
  assert.match(
    readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8'),
    /^- \[x\] T920 /m,
  );
  assert.match(
    git(claimed.executionRoot, 'worktree', 'list', '--porcelain'),
    /^worktree .*\/relay-collab-finalize-unrelated-linked-worktree-[^/]+\/checkout$/m,
  );
  const recovered = await store.recover(runId);
  assert.equal(recovered.state.run.candidates[0].source, 'integration_result');
  assert.equal(
    recovered.state.finalize.candidateId,
    integrated.candidate.candidateId,
  );
  assert.equal(recovered.state.finalize.status, 'completed');
  assert.equal(recovered.state.finalize.model, 'model-a');
  assert.equal(recovered.state.finalize.requestId, 'confirm-integration-result-chain');
  assert.match(
    recovered.state.finalize.summary,
    /^collab run=.*candidate=.*mode=worktree.*node=.*result=.*artifacts=\S+.*evidence=sha256:/,
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(integrated.candidate, 'finalizeRequest'),
    false,
  );
  assert.doesNotMatch(
    JSON.stringify(recovered.state.finalize),
    /attacker|ATTACKER/,
  );
  assert.doesNotMatch(
    readFileSync(path.join(controlRoot, 'LOG.md'), 'utf8'),
    /attacker|ATTACKER/,
  );
  } finally {
    await coordinator.close('test complete').catch(() => {});
  }
});

test('expired_claim_fences_completion_and_ttl_takeover_rebinds_once', async () => {
  const fixture = await setupManagedRun('ttl-takeover', {
    files: { 'src/result.txt': 'ttl candidate\n' },
    claimOptions: { ttl_minutes: 0.000001 },
  });
  let fakeCalls = 0;
  const fakeFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      fakeCalls += 1;
      return fakePublishResult(args, internal);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'ttl fencing',
    requestId: 'finalize-ttl',
  };
  await freezeAndConfirm({
    finalizer: fakeFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const lockPath = path.join(fixture.controlRoot, '.relay', 'claims', `${fixture.task}.lock`);
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  writeFileSync(lockPath, `${JSON.stringify({
    ...lock,
    acquiredAt: '2000-01-01T00:00:00.000Z',
  }, null, 2)}\n`, 'utf8');

  const fenced = await fakeFinalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(fenced.ok, false, JSON.stringify(fenced));
  assert.equal(fenced.status, 'paused');
  assert.equal(fenced.code, 'claim_expired');
  assert.equal(fakeCalls, 0);
  const committedTasks = git(
    fixture.controlRoot,
    'show',
    'HEAD:TASKS.md',
  );
  assert.doesNotMatch(
    committedTasks,
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );

  const takeoverFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const recovered = await takeoverFinalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    model: 'model-b',
    summary: 'ttl takeover publish',
    requestId: 'finalize-ttl-takeover',
    allowClaimTakeover: true,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'completed');
  assert.equal(existsSync(lockPath), false);
  assert.match(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );
});

test('failed_control_commit_is_recovered_once', async () => {
  const fixture = await setupManagedRun('control-retry', {
    files: { 'src/result.txt': 'control retry\n' },
  });
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'recover one control commit',
    requestId: 'finalize-control-retry',
  };
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const codeHeadBefore = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const hookPath = path.join(fixture.controlRoot, '.git', 'hooks', 'pre-commit');
  writeFileSync(
    hookPath,
    `#!/bin/sh
if [ "$PWD" = ${JSON.stringify(fixture.controlRoot)} ]; then
  exit 42
fi
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(hookPath, 0o755);

  const failed = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.notEqual(git(fixture.executionRoot, 'rev-parse', 'HEAD'), codeHeadBefore);
  const codeHeadAfterFailure = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const committedTasks = git(
    fixture.controlRoot,
    'show',
    'HEAD:TASKS.md',
  );
  assert.doesNotMatch(
    committedTasks,
    new RegExp(`^- \\[x\\] ${fixture.task} `, 'm'),
  );

  rmSync(hookPath, { force: true });
  const recovered = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'completed');
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), codeHeadAfterFailure);
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(new RegExp(`task=${fixture.task} 完成`, 'g')) || []).length, 1);
  const tasks = readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8');
  assert.equal((tasks.match(new RegExp(`^- \\[x\\] ${fixture.task} `, 'gm')) || []).length, 1);
});

test('published_git_evidence_recovers_when_process_dies_before_finalize_ledger', async () => {
  const fixture = await setupManagedRun('published-before-ledger', {
    files: { 'src/result.txt': 'published before ledger\n' },
  });
  let publishCalls = 0;
  const interruptedFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      const result = await collabSessionEnd(args, internal);
      throw new Error(`simulated process loss after dual commit: ${result.isError}`);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'recover published commits before ledger',
    requestId: 'finalize-published-before-ledger',
  };
  await freezeAndConfirm({
    finalizer: interruptedFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const codeBefore = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const controlBefore = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  const interrupted = await interruptedFinalizer.finalize(request);
  assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
  const codePublished = git(fixture.executionRoot, 'rev-parse', 'HEAD');
  const controlPublished = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  assert.notEqual(codePublished, codeBefore);
  assert.notEqual(controlPublished, controlBefore);
  assert.equal(existsSync(path.join(
    fixture.controlRoot, '.relay', 'claims', `${fixture.task}.lock`,
  )), false);
  const publishing = await fixture.store.recover(fixture.runId);
  assert.equal(publishing.state.finalize.status, 'published');
  assert.match(
    publishing.state.finalize.published.marker,
    /^relay-collab-finalize:/,
  );
  assert.match(
    git(fixture.executionRoot, 'show', '-s', '--format=%B', codePublished),
    new RegExp(publishing.state.finalize.published.marker),
  );
  assert.match(
    git(fixture.controlRoot, 'show', '-s', '--format=%B', controlPublished),
    new RegExp(publishing.state.finalize.published.marker),
  );

  const recoveredFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  });
  const recovered = await recoveredFinalizer.finalize(request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'completed');
  assert.equal(git(fixture.executionRoot, 'rev-parse', 'HEAD'), codePublished);
  assert.equal(git(fixture.controlRoot, 'rev-parse', 'HEAD'), controlPublished);
  assert.equal(publishCalls, 1);
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(new RegExp(`task=${fixture.task} 完成`, 'g')) || []).length, 1);
});

test('published_commits_and_released_claim_recover_without_a_finalizer_ack', async () => {
  const fixture = await setupManagedRun('released-before-ledger', {
    files: { 'src/result.txt': 'released before finalizer ledger\n' },
  });
  let publishCalls = 0;
  const interruptedFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      const result = await collabSessionEnd(args, {
        ...internal,
        finalize: {
          ...internal.finalize,
          onPublishEvidence: null,
        },
      });
      throw new Error(`simulated process loss after claim release: ${result.isError}`);
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'recover released claim from exact Git receipts',
    requestId: 'finalize-released-before-ledger',
  };
  await freezeAndConfirm({
    finalizer: interruptedFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const interrupted = await interruptedFinalizer.finalize(request);
  assert.equal(interrupted.ok, false, JSON.stringify(interrupted));
  assert.equal(existsSync(path.join(
    fixture.controlRoot, '.relay', 'claims', `${fixture.task}.lock`,
  )), false);
  const pending = await fixture.store.recover(fixture.runId);
  assert.equal(pending.state.finalize.status, 'publishing');
  assert.equal(pending.state.finalize.published, null);

  const recovered = await new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  }).finalize(request);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(publishCalls, 1);
  const completed = await fixture.store.recover(fixture.runId);
  assert.equal(completed.state.finalize.status, 'completed');
  assert.equal(completed.state.run.status, 'completed');
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(new RegExp(`task=${fixture.task} 完成`, 'g')) || []).length, 1);
});

test('recovery_rejects_a_tampered_durable_git_receipt', async () => {
  const fixture = await setupManagedRun('tampered-git-receipt', {
    files: { 'src/result.txt': 'tampered receipt\n' },
  });
  const interruptedFinalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    verifyPublishedGit: true,
    sessionEnd: async (args, internal) => {
      await collabSessionEnd(args, internal);
      throw new Error('simulated loss after durable publication evidence');
    },
  });
  const finalizeRequest = {
    model: fixture.model,
    summary: 'tampered publication receipt',
    requestId: 'finalize-tampered-git-receipt',
  };
  await freezeAndConfirm({
    finalizer: interruptedFinalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest,
  });
  const request = {
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  };
  const controlBefore = git(fixture.controlRoot, 'rev-parse', 'HEAD');
  await interruptedFinalizer.finalize(request);
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.finalize.published.controlSha = controlBefore;
    return { state, events: [{ type: 'fixture_tampered_control_receipt' }] };
  });

  const recovered = await new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  }).finalize(request);
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.match(recovered.code, /receipt|evidence|publish/i);
  const blocked = await fixture.store.recover(fixture.runId);
  assert.notEqual(blocked.state.finalize.status, 'completed');
  assert.notEqual(blocked.state.run.status, 'completed');
});

test('other_exit_does_not_publish_pending_completion', async () => {
  const root = await initRepository('other-exit');
  addTask(root, 'T911', 'pending collab task', 'fixture acceptance');
  addTask(root, 'T912', 'independent normal task', 'fixture acceptance');
  const pending = await claimManaged(root, 'T911', 'model-a');
  const independent = await claimManaged(root, 'T912', 'model-b');
  await mkdir(path.join(pending.executionRoot, 'src'), { recursive: true });
  await mkdir(path.join(independent.executionRoot, 'src'), { recursive: true });
  await writeFile(path.join(pending.executionRoot, 'src', 'pending.txt'), 'pending\n', 'utf8');
  await writeFile(path.join(independent.executionRoot, 'src', 'other.txt'), 'other\n', 'utf8');

  const controlRoot = await realpath(root);
  const runId = 'run-other-exit';
  const store = new CollabStore({ controlRoot });
  await ensureBindingLedger(controlRoot);
  await publishRootBinding({
    controlRoot,
    runId,
    mode: 'worktree',
    task: 'T911',
    initiatorId: 'initiator-1',
    deriveBinding: ({ controlRoot: control, task }) =>
      deriveManagedWorktreeBinding(control, task),
  });
  await initializeRun({
    store,
    controlRoot,
    runId,
    mode: 'worktree',
    task: 'T911',
  });
  const finalizer = new CollabFinalizer({
    controlRoot,
    store,
    sessionEnd: async () => ({
      content: [{ type: 'text', text: 'simulated pre-publish failure' }],
      isError: true,
    }),
  });
  const finalizeRequest = {
    model: 'model-a',
    summary: 'pending collab completion',
    requestId: 'pending-finalize',
  };
  await freezeAndConfirm({
    finalizer,
    store,
    controlRoot,
    runId,
    finalizeRequest,
  });
  const pendingResult = await finalizer.finalize({
    runId,
    candidateId: 'candidate-1',
    evidenceDigest: sha256('evidence'),
    ...finalizeRequest,
  });
  assert.equal(pendingResult.ok, false, JSON.stringify(pendingResult));

  const otherExit = await relaySessionEnd({
    root: independent.executionRoot,
    model: 'model-b',
    summary: 'independent task finishes normally',
    done_task: 'T912',
  });
  assert.equal(otherExit.isError, false, resultText(otherExit));
  const tasks = readFileSync(path.join(controlRoot, 'TASKS.md'), 'utf8');
  assert.match(tasks, /^- \[~\] T911 /m);
  assert.match(tasks, /^- \[x\] T912 /m);
  const log = readFileSync(path.join(controlRoot, 'LOG.md'), 'utf8');
  assert.doesNotMatch(log, /task=T911 完成/);
  assert.match(log, /task=T912 完成/);
});

test('result_mode_writes_only_one_replayable_maintenance_summary', async () => {
  const participants = [{
    participantId: 'analyst',
    adapterId: 'synthetic',
    role: 'worker',
    name: 'analyst',
    writeScope: [],
  }];
  const fixture = await setupResultRun('result-maintenance', { participants });
  const tasksBefore = readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: collabSessionEnd,
  });
  const scheduler = new CollabScheduler({
    store: fixture.store,
    adapters: {
      analyst: createSyntheticAdapter({
        adapterId: 'synthetic',
        script: async () => ({
          outcome: 'propose',
          body: {
            integration: true,
            resultRefs: [{ digest: sha256('analysis result') }],
            finalizeRequest: fixture.finalizeRequest,
          },
        }),
      }),
    },
    onResultAccepted: async ({ runId, nodeId }) => {
      const current = await fixture.store.recover(runId);
      const result = current.state.run.results.find(
        (item) => item.nodeId === nodeId && item.status === 'accepted',
      );
      return {
        integration: await finalizer.freezeFromRun({
          runId,
          nodeId,
          resultId: result.resultId,
          finalizeRequest: fixture.finalizeRequest,
        }),
      };
    },
  });
  const planned = await scheduler.plan({
    root: fixture.controlRoot,
    action: 'plan',
    runId: fixture.runId,
    expectedPlanRevision: 1,
    participants,
    nodes: [{
      nodeId: 'analysis-node',
      participantId: 'analyst',
      role: 'worker',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: [],
    }],
    requestId: 'plan-result-maintenance',
  });
  assert.equal(planned.status, 'completed', JSON.stringify(planned));
  const run = await scheduler.run(fixture.runId);
  assert.notEqual(run.status, 'completed', JSON.stringify(run));
  const candidate = (await fixture.store.recover(fixture.runId))
    .state.run.candidates.at(-1);
  assert.ok(candidate, 'accepted analysis result must produce a candidate');
  const confirmed = await scheduler.confirm({
    root: fixture.controlRoot,
    action: 'confirm',
    runId: fixture.runId,
    candidateId: candidate.candidateId,
    evidenceDigest: candidate.evidenceDigest,
    decision: 'accept',
    requestId: 'confirm-result-maintenance',
  });
  assert.equal(confirmed.status, 'completed', JSON.stringify(confirmed));
  const request = {
    runId: fixture.runId,
    candidateId: candidate.candidateId,
    evidenceDigest: candidate.evidenceDigest,
    ...fixture.finalizeRequest,
  };
  const first = await finalizer.finalize(request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'completed');
  assert.equal(
    readFileSync(path.join(fixture.controlRoot, 'TASKS.md'), 'utf8'),
    tasksBefore,
  );
  const second = await finalizer.finalize(request);
  assert.equal(second.ok, true, JSON.stringify(second));
  const log = readFileSync(path.join(fixture.controlRoot, 'LOG.md'), 'utf8');
  assert.equal((log.match(/result result-maintenance/g) || []).length, 1);
  const changed = git(
    fixture.controlRoot,
    'show',
    '--name-only',
    '--format=',
    'HEAD',
  ).split('\n').filter(Boolean);
  assert.deepEqual(changed, ['LOG.md']);
});

test('persistent_intent_boundaries_recover_without_duplicate_publish', async () => {
  for (const faultAt of [
    'beforeLedgerWrite',
    'afterAppendBeforeSync',
    'afterLedgerSync',
    'afterBoundaryBeforeAck',
  ]) {
    const queued = [faultAt];
    const faults = {
      nextFault: () => queued.shift() || null,
    };
    const fixture = await setupResultRun(`boundary-${faultAt}`);
    let publishCalls = 0;
    const finalizer = new CollabFinalizer({
      controlRoot: fixture.controlRoot,
      store: fixture.store,
      sessionEnd: async (args, internal) => {
        publishCalls += 1;
        return fakePublishResult(args, internal);
      },
    });
    const request = {
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: fixture.evidenceDigest,
      ...fixture.finalizeRequest,
    };
    await freezeAndConfirm({
      finalizer,
      store: fixture.store,
      controlRoot: fixture.controlRoot,
      runId: fixture.runId,
      finalizeRequest: fixture.finalizeRequest,
      evidenceDigest: fixture.evidenceDigest,
      resultRefs: [{ digest: sha256(`boundary ${faultAt} result`) }],
    });
    fixture.store.faults = faults;
    const interrupted = await finalizer.finalize(request);
    assert.equal(interrupted.ok, false, `${faultAt}: ${JSON.stringify(interrupted)}`);
    const recovered = await finalizer.finalize(request);
    assert.equal(recovered.ok, true, `${faultAt}: ${JSON.stringify(recovered)}`);
    assert.equal(publishCalls, 1, faultAt);
    const state = await fixture.store.recover(fixture.runId);
    assert.equal(state.state.finalize.status, 'completed', faultAt);
    const replay = await finalizer.finalize(request);
    assert.equal(replay.ok, true, faultAt);
    assert.equal(publishCalls, 1, faultAt);
  }
});

test('duplicate_confirmation_replays_the_same_confirmation_without_new_state', async () => {
  const fixture = await setupResultRun('duplicate-confirm');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
  });
  await finalizer.freezeCandidate({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    artifactDigests: [],
    acceptanceDigest: sha256('acceptance'),
    resultRefs: [{ digest: sha256('duplicate confirmation result') }],
    finalizeRequest: fixture.finalizeRequest,
  });
  const first = await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    requestId: 'confirm-first',
  });
  const second = await confirmCandidate({
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    requestId: 'confirm-second',
  });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.equal(second.status, 'completed', JSON.stringify(second));
  assert.equal(second.details.confirmedAt, first.details.confirmedAt);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.candidates[0].status, 'confirmed');
  assert.equal(recovered.state.confirmation.candidateId, 'candidate-1');
});

test('cancel_racing_publishing_returns_effect_unknown_and_publishes_once', async () => {
  const fixture = await setupResultRun('cancel-race');
  const finalizerRef = { current: null };
  let publishStarted;
  let releasePublish;
  const started = new Promise((resolve) => { publishStarted = resolve; });
  const release = new Promise((resolve) => { releasePublish = resolve; });
  let publishCalls = 0;
  finalizerRef.current = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => {
      publishCalls += 1;
      publishStarted();
      await release;
      return fakePublishResult(args, internal);
    },
  });
  await freezeAndConfirm({
    finalizer: finalizerRef.current,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('cancel race result') }],
  });
  const finalizing = finalizerRef.current.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  await started;
  const cancelled = await finalizerRef.current.cancel(fixture.runId, {
    requestId: 'cancel-during-publish',
  });
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled));
  assert.equal(cancelled.status, 'effect_unknown');
  releasePublish();
  const published = await finalizing;
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.equal(publishCalls, 1);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.status, 'completed');
  assert.equal(recovered.state.finalize.status, 'completed');
  assert.equal(recovered.state.cancelled, false);
});

test('stable_finalize_id_is_shared_by_confirmation_publish_and_completion', async () => {
  const fixture = await setupResultRun('stable-id');
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args, internal) => fakePublishResult(args, internal),
  });
  await freezeAndConfirm({
    finalizer,
    store: fixture.store,
    controlRoot: fixture.controlRoot,
    runId: fixture.runId,
    finalizeRequest: fixture.finalizeRequest,
    evidenceDigest: fixture.evidenceDigest,
    resultRefs: [{ digest: sha256('stable result') }],
  });
  const receipt = await finalizer.finalize({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
    ...fixture.finalizeRequest,
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  const expected = collabFinalizeId({
    runId: fixture.runId,
    candidateId: 'candidate-1',
    evidenceDigest: fixture.evidenceDigest,
  });
  assert.equal(receipt.details.finalizeId, expected);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.finalize.finalizeId, expected);
  assert.equal(
    recovered.state.finalize.published.finalizeId,
    expected,
  );
});
