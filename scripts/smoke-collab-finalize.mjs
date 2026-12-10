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
} from '../src/engines/collab/store.mjs';
import {
  CollabFinalizer,
  collabFinalizeId,
} from '../src/engines/collab/finalize.mjs';
import { relaySessionEnd } from '../src/engines/session.mjs';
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

const fakePublishResult = (args, overrides = {}) => ({
  content: [{ type: 'text', text: 'fake finalize publish' }],
  isError: false,
  details: {
    collabFinalize: {
      runId: args._collabFinalize.runId,
      finalizeId: args._collabFinalize.finalizeId,
      candidateId: args._collabFinalize.candidateId,
      mode: args._collabFinalize.mode,
      codeSha: args._collabFinalize.mode === 'worktree'
        ? (overrides.codeSha || '1'.repeat(40))
        : null,
      codeBranch: args._collabFinalize.mode === 'worktree'
        ? (overrides.codeBranch || `relay/${args.done_task}`)
        : null,
      codeTreeSha: args._collabFinalize.treeSha || null,
      controlSha: overrides.controlSha || '2'.repeat(40),
      registryCompleted: args._collabFinalize.mode === 'worktree',
      ...overrides,
    },
  },
});

test.afterEach(() => {
  for (const root of temporaryRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  temporaryRoots.clear();
});

test('changed_tree_invalidates_confirmation', async () => {
  const fixture = await setupManagedRun('changed-tree', {
    files: { 'src/result.txt': 'frozen\n' },
  });
  let publishCalls = 0;
  const finalizer = new CollabFinalizer({
    controlRoot: fixture.controlRoot,
    store: fixture.store,
    sessionEnd: async (args) => {
      publishCalls += 1;
      return fakePublishResult(args);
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
    sessionEnd: relaySessionEnd,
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
  const scheduler = new CollabScheduler({ store, adapters: {} });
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

  const finalizeRequest = {
    model: 'model-a',
    summary: 'publish accepted integration result',
    requestId: 'finalize-integration-result-chain',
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
            finalizeRequest,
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
  assert.equal(run.status, 'completed', JSON.stringify(run));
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
    finalizeRequest,
  });
  assert.equal(staleArtifact.ok, false, JSON.stringify(staleArtifact));
  assert.equal(staleArtifact.code, 'artifact_owner_stale');
  await store.transact(runId, {}, (state) => {
    const result = state.run.results.find(
      (item) => item.nodeId === 'integration-node' && item.status === 'accepted',
    );
    result.body.artifactIds = [
      workerArtifact.artifactId,
      integrationArtifact.artifactId,
    ];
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
  assert.equal(initiatedConfirm.receipt.status, 'completed', JSON.stringify(initiatedConfirm));
  assert.equal(initiatedConfirm.receipt.details.finalize.status, 'completed');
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
    sessionEnd: async (args) => {
      fakeCalls += 1;
      return fakePublishResult(args);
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
    sessionEnd: relaySessionEnd,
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
    sessionEnd: relaySessionEnd,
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
    sessionEnd: relaySessionEnd,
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
  assert.equal(run.status, 'completed', JSON.stringify(run));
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
    const fixture = await setupResultRun(`boundary-${faultAt}`, {
      faults,
      seedConfirmedCandidate: true,
    });
    let publishCalls = 0;
    const finalizer = new CollabFinalizer({
      controlRoot: fixture.controlRoot,
      store: fixture.store,
      sessionEnd: async (args) => {
        publishCalls += 1;
        return fakePublishResult(args);
      },
    });
    const request = {
      runId: fixture.runId,
      candidateId: 'candidate-1',
      evidenceDigest: fixture.evidenceDigest,
      ...fixture.finalizeRequest,
    };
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
    sessionEnd: async (args) => {
      publishCalls += 1;
      publishStarted();
      await release;
      return fakePublishResult(args);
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
    sessionEnd: async (args) => fakePublishResult(args),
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
