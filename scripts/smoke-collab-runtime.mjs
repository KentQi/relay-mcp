#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { collabConstraintsDigest } from '../src/engines/collab/contract.mjs';
import {
  CollabStore,
  ensureBindingLedger,
  publishRootBinding,
  readClaimGeneration,
} from '../src/engines/collab/store.mjs';
import {
  createCollabExecutionFence,
  createCollabExecutionFenceObservation,
  isTrustedCollabExecutionFence,
  validateCollabExecutionFenceHandle,
  validateCollabExecutionFenceObservation,
} from '../src/engines/collab/execution-fence.mjs';
import { createCollabWorktreeManager } from '../src/engines/collab/worktrees.mjs';
import * as adapterAuthorityApi from '../src/engines/collab/adapter-authority.mjs';
import {
  createAdapterCapabilityFacade,
} from '../src/engines/collab/adapter-facade.mjs';
import { CollabRuntime } from '../src/engines/collab/runtime.mjs';
import { createCliAdapter } from '../src/engines/collab/adapters/registry.mjs';
import {
  createSyntheticAdapter as createSyntheticCollabAdapter,
} from './fixtures/collab/synthetic-scheduler-adapter.mjs';
import { canonicalClaudeFixtureStdout } from './fixtures/collab/claude-fixture-stdout.mjs';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import { createClaudePermissionHostAdapter, defaultRunCommand } from '../src/engines/collab/adapters/claude-permission-host.mjs';
import { createCodexAppServerAdapter } from '../src/engines/collab/adapters/codex-app-server.mjs';
import { createKimiAcpAdapter } from '../src/engines/collab/adapters/kimi-acp.mjs';
import { recoveryAcknowledgementMatches } from '../src/engines/collab/adapters/recovery-window.mjs';
import { createCodexAdapter } from '../src/engines/collab/adapters/codex.mjs';
import { createClaudeAdapter } from '../src/engines/collab/adapters/claude.mjs';
import {
  createApprovalStore,
  executionPolicyForProfile,
  validateExecutionAction,
} from '../src/engines/collab/permissions.mjs';
import { loadSyntheticFencedWorktrees } from './fixtures/collab/collab-boundary-loader.mjs';
import { createFakeClaudeOfficialHost } from './fixtures/collab/fake-claude-official-host.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-adapter.mjs';
import { FixturePolicyCollabRuntime } from './fixtures/collab/approval-store-harness.mjs';

const execFile = promisify(execFileCallback);
const {
  createCollabWorktreeManager: createSyntheticFencedCollabWorktreeManager,
} = await loadSyntheticFencedWorktrees();

const jsonl = (events) => `${events.map((event) => {
  const isPermission = String(event?.type || '').includes('permission');
  const evidence = isPermission && event?.action && !event.providerAction
    ? { providerAction: event.action }
    : {};
  return JSON.stringify({ ...event, ...evidence });
}).join('\n')}\n`;

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const createGenericCliFixture = ({
  adapterId = 'codex',
  fenceCustody = undefined,
  runCommand = async () => ({
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
  }),
} = {}) => createCliAdapter({
  adapterId,
  fenceCustody,
  binary: '/fixture/generic-cli',
  version: 'fixture-1',
  evidenceRef: 'fixture://generic-cli',
  transport: 'stdio',
  supportsEffort: true,
  efforts: ['low'],
  runCommand,
  profile: {
    status: 'ready',
    verified: true,
    models: ['fixture-model'],
    catalogEvidenceRef: 'fixture://generic-cli-catalog',
    modelEfforts: {
      'fixture-model': ['low'],
    },
    defaultModel: 'fixture-model',
    defaultEffort: 'low',
    effectiveConfigurations: [{
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://generic-cli-configuration',
    }],
    supportsEffort: true,
    efforts: ['low'],
  },
  buildStartArgs({ prompt }) {
    return ['turn', '--json', prompt];
  },
  buildResumeArgs({ officialRef, prompt }) {
    return ['resume', officialRef, '--json', prompt];
  },
});

const createOfficialCodexFixture = ({
  runCommand = async () => ({
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
  }),
  adapterOptions = {},
  permissionResponder = undefined,
} = {}) => createCodexAdapter({
  ...adapterOptions,
  binary: '/fixture/official-codex',
  runCommand,
  permissionResponder,
  profile: {
    status: 'ready',
    verified: true,
    models: ['fixture-model'],
    catalogEvidenceRef: 'fixture://official-codex-catalog',
    modelEfforts: {
      'fixture-model': ['low'],
    },
    defaultModel: 'fixture-model',
    defaultEffort: 'low',
    effectiveConfigurations: [{
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://official-codex-configuration',
    }],
    supportsEffort: true,
    efforts: ['low'],
    ...(adapterOptions.profile || {}),
  },
});

const createOfficialClaudeFixture = ({
  runCommand = async () => ({
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
  }),
  adapterOptions = {},
  permissionResponder = undefined,
  readEvents = undefined,
} = {}) => createClaudeAdapter({
  ...adapterOptions,
  binary: '/fixture/official-claude',
  runCommand: async (invocation, ...rest) => {
    const response = await runCommand(invocation, ...rest);
    return {
      ...response,
      stdout: canonicalClaudeFixtureStdout(response?.stdout, invocation),
    };
  },
  permissionResponder,
  readEvents,
  profile: {
    status: 'ready',
    verified: true,
    version: '2.1.325',
    evidenceRef: 'fixture://official-claude',
    models: ['fixture-model'],
    catalogEvidenceRef: 'fixture://official-claude-catalog',
    modelEfforts: {
      'fixture-model': ['low'],
    },
    defaultModel: 'fixture-model',
    defaultEffort: 'low',
    effectiveConfigurations: [{
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://official-claude-configuration',
    }],
    supportsEffort: true,
    efforts: ['low'],
    ...(adapterOptions.profile || {}),
  },
});

const makeRuntimeRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-runtime-'));
  await mkdir(path.join(root, '.relay'), { recursive: true });
  await writeFile(
    path.join(root, '.gitignore'),
    '.relay/collab/\n.relay/worktrees/\n',
    'utf8',
  );
  await writeFile(path.join(root, 'START.md'), '# runtime fixture\n', 'utf8');
  await writeFile(
    path.join(root, '.relay', 'manifest.json'),
    `${JSON.stringify({
      version: 1,
      projectName: 'runtime-fixture',
      entryFiles: ['AGENTS.md'],
      allowedTopLevel: ['.relay', 'AGENTS.md', 'START.md', 'src'],
      worktree: {
        enabled: true,
        cacheDir: '.relay/worktrees',
      },
      collab: {
        legacyWriterGuardVersion: 1,
      },
    }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(root, 'AGENTS.md'), '<!-- relay:generated v1 -->\n# fixture\n', 'utf8');
  await execFile('git', ['init', '-q', '-b', 'main', root]);
  await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Runtime Fixture']);
  await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
  await execFile('git', ['-C', root, 'add', '.']);
  await execFile('git', ['-C', root, 'commit', '-qm', 'runtime fixture baseline']);
  const head = (await execFile('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  return {
    root: await realpath(root),
    head,
  };
};

const workerParticipant = {
  participantId: 'worker-a',
  adapterId: 'claude-code',
  role: 'worker',
  name: 'Worker A',
  writeScope: ['src/**'],
};

const constraintsFor = (participant, mode = 'result') => ({
  version: 1,
  participants: [participant],
  dependencies: [],
  allowedModes: [mode],
  returnTo: 'managed',
  acceptance: 'runtime fixture acceptance',
});

const planRequest = (root, runId, participant) => ({
  root,
  action: 'plan',
  runId,
  expectedPlanRevision: 0,
  participants: [participant],
  nodes: [{
    nodeId: 'node-a',
    participantId: participant.participantId,
    role: participant.role,
    nodeRevision: 1,
    grantVersion: 1,
    dependsOn: [],
    inputRefs: [],
    writeScope: [...participant.writeScope],
  }],
  requestId: `${runId}-plan`,
});

const setupRuntimeHarness = async ({
  runId,
  runCommand,
  withStartGrant = false,
  permissionResponder = undefined,
  adapterOptions = {},
  adapters = null,
  planShouldComplete = true,
  mode = 'result',
  task = null,
  now = () => Date.now(),
  runtimeFactory = null,
  participant = workerParticipant,
}) => {
  const fixture = await makeRuntimeRoot();
  let executionRoot = fixture.root;
  let executionBranch = 'main';
  if (mode === 'worktree') {
    const claimDir = path.join(fixture.root, '.relay', 'claims');
    await mkdir(claimDir, { recursive: true });
    await writeFile(
      path.join(claimDir, `${task}.lock`),
      `${JSON.stringify({
        version: 2,
        holder: 'runtime-fixture',
        token: `${task}-claim-token`,
        acquiredAt: new Date().toISOString(),
        ttlMinutes: 240,
      })}\n`,
      'utf8',
    );
    executionRoot = path.join(fixture.root, '.relay', 'worktrees', task);
    await mkdir(path.dirname(executionRoot), { recursive: true });
    await execFile('git', [
      '-C',
      fixture.root,
      'worktree',
      'add',
      '-q',
      '-b',
      `relay/${task}`,
      executionRoot,
      fixture.head,
    ]);
    executionRoot = await realpath(executionRoot);
    executionBranch = `relay/${task}`;
  }
  const constraints = constraintsFor(participant, mode);
  const startGrant = withStartGrant
    ? {
        userId: 'user-1',
        initiatorId: 'initiator-1',
        controlRoot: fixture.root,
        constraintsDigest: collabConstraintsDigest(constraints),
        constraints,
        expiresAt: now() + 60 * 60_000,
        generation: 1,
      }
    : null;
  const store = new CollabStore({ controlRoot: fixture.root });
  if (mode === 'worktree') {
    await ensureBindingLedger(fixture.root);
  }
  await store.initializeRun(runId, {
    run: {
      runId,
      controlRoot: fixture.root,
      mode,
      task,
      baseSha: fixture.head,
      branch: 'main',
      expectedHead: fixture.head,
      executionRoot,
      executionBranch,
      initiatorId: 'initiator-1',
      initiator: { id: 'initiator-1', kind: 'initiator' },
      grantVersion: 1,
      planRevision: 0,
      currentCandidateId: null,
      constraints,
      participants: [],
      nodes: [],
      turns: [],
      messages: [],
      results: [],
      candidates: [],
      status: 'active',
      blocked: null,
    },
    startGrant,
    userId: startGrant?.userId || null,
    sequence: 0,
    acceptedCommands: {},
    cancelled: false,
  });
  if (mode === 'worktree') {
    await publishRootBinding({
      controlRoot: fixture.root,
      runId,
      mode,
      task,
      initiatorId: 'initiator-1',
      executionRoot,
      executionBranch,
      baseSha: fixture.head,
      claimGeneration: await readClaimGeneration(fixture.root, task),
    });
  }
  const managerReceipt = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: fixture.root,
    captureAuthority: store.captureVerifier,
  });
  assert.equal(managerReceipt.ok, true, managerReceipt.message);
  const invocations = [];
  const adapter = createOfficialClaudeFixture({
    adapterOptions,
    runCommand: async (invocation) => {
      invocations.push(invocation);
      return runCommand(invocation, invocations.length);
    },
    permissionResponder,
  });
  const runtime = runtimeFactory
    ? runtimeFactory({
        controlRoot: fixture.root,
        worktreeManager: managerReceipt.manager,
        now,
      })
    : new FixturePolicyCollabRuntime({
        controlRoot: fixture.root,
        worktreeManager: managerReceipt.manager,
        now,
      });
  const scheduler = new CollabScheduler({
    store,
    adapters: adapters || { [workerParticipant.participantId]: adapter },
    worktreeManager: managerReceipt.manager,
    now,
    runtime,
  });
  const planned = await scheduler.plan(planRequest(
    fixture.root,
    runId,
    participant,
  ));
  if (planShouldComplete) {
    assert.equal(planned.status, 'completed', JSON.stringify(planned));
  }
  return {
    ...fixture,
    store,
    scheduler,
    manager: managerReceipt.manager,
    managerReceipt,
    executionRoot,
    executionBranch,
    adapter,
    invocations,
    startGrant,
    planned,
    cleanup: () => rm(fixture.root, { recursive: true, force: true }),
  };
};

const pathExists = async (target) => {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
};

// Data-only fixture. Runtime custody may retain this record only when the
// injected workspace manager returns it directly from the current factory call.
const portableExecutionFence = ({
  workspaceRoot,
  tempRoot,
  writeScope,
  userId = null,
  grantVersion = null,
}) => {
  const record = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot,
    tempRoot,
    writeScope: [...writeScope],
    userId,
    grantVersion,
    denyReadRoots: [],
    readMode: 'workspace',
    readPaths: [],
    network: false,
    networkPolicy: 'denied',
  };
  return {
    ...record,
    wrapInvocation({ binary, args }) {
      return {
        binary,
        args: [...args],
        argv: [binary, ...args],
      };
    },
    toRecord() {
      return structuredClone(record);
    },
  };
};

const preparePortableExecutionFence = async ({
  root,
  runId,
  writeScope = ['src/**'],
  userId = 'user-1',
  grantVersion = 1,
  tempRoot = null,
  bareRecord = false,
}) => {
  const resolvedTempRoot = tempRoot || path.join(root, '.relay-collab-tmp');
  await mkdir(resolvedTempRoot, { recursive: true });
  const liveFence = portableExecutionFence({
    workspaceRoot: root,
    tempRoot: resolvedTempRoot,
    writeScope,
    userId,
    grantVersion,
  });
  const legacyRecord = liveFence.toRecord();
  let managerCalls = 0;
  const runtime = new CollabRuntime({
    worktreeManager: {
      async createResultWorkspace() {
        managerCalls += 1;
        return {
          ok: true,
          status: 'ready',
          workspace: {
            path: root,
            writeScope,
            executionFence: bareRecord ? legacyRecord : liveFence,
          },
        };
      },
    },
  });
  const prepared = await runtime.prepareWorkspace({
    run: {
      runId,
      controlRoot: root,
      mode: 'result',
      userId,
      nodes: [{
        nodeId: 'node-a',
        participantId: 'worker-a',
        nodeRevision: 1,
        grantVersion,
        writeScope,
      }],
    },
    node: {
      nodeId: 'node-a',
      participantId: 'worker-a',
      nodeRevision: 1,
      grantVersion,
      writeScope,
    },
    participant: {
      adapterId: 'portable-fixture',
    },
    turn: {
      turnId: `turn-${runId}`,
    },
  });
  return {
    runtime,
    liveFence,
    legacyRecord,
    prepared,
    managerCalls: () => managerCalls,
    context: {
      runId,
      participantId: 'worker-a',
      role: 'worker',
      cwd: root,
      writeScope,
      userId,
      grantVersion,
      executionFence: prepared.executionFence,
    },
  };
};

const successfulEvents = (
  body = { summary: 'adapter-bound result' },
  sessionId = 'official-session-1',
) => [
  { type: 'session.started', session_id: sessionId },
  {
    type: 'result',
    subtype: 'success',
    result: JSON.stringify({
      outcome: 'propose',
      body,
    }),
  },
  { type: 'turn.completed' },
];

const permissionEvents = (expiresAt) => [
  { type: 'session.started', session_id: 'official-session-permission' },
  {
    type: 'permission.request',
    request_id: 'official-request-1',
    action: {
      kind: 'file_write',
      path: 'src/permission-result.txt',
      contentSha256: `sha256:${'c'.repeat(64)}`,
    },
    expiresAt,
  },
];

const createPermissionRecoveryFixture = async ({
  adapter,
  sessionId,
  siblingId,
  consumedId,
  includeSibling = true,
  includeTermination = true,
}) => {
  const runId = `run-${consumedId}`;
  const nodeId = 'node-a';
  const turnId = `turn-${consumedId}`;
  const participantId = 'worker-a';
  const expiresAt = Date.now() + 30_000;
  const action = { kind: 'file_read', path: 'src/recovery-window.txt' };
  const providerActionDigest = collabConstraintsDigest({
    raw: `${consumedId}-provider-action`,
  });
  const permissionRequest = (officialRequestId) => ({
    officialRequestId,
    runId,
    nodeId,
    turnId,
    participantId,
    adapterId: adapter.adapterId,
    sessionId,
    action,
    actionDigest: collabConstraintsDigest(action),
    providerActionDigest,
    expiresAt,
    grantVersion: 1,
  });
  const siblingRequest = permissionRequest(siblingId);
  const consumedRequest = permissionRequest(consumedId);
  const siblingEvent = {
    seq: 5,
    turnId,
    type: 'permission_request',
    data: siblingRequest,
  };
  const consumedEvent = {
    seq: 7,
    turnId,
    type: 'permission_request',
    data: consumedRequest,
  };
  const turn = {
    adapterId: adapter.adapterId,
    turnId,
    sessionId: null,
    officialRef: sessionId,
    permissionRequests: [],
    events: [
      ...(includeSibling ? [siblingEvent] : []),
      consumedEvent,
    ],
    nodeRevision: 1,
    grantVersion: 1,
  };
  const session = {
    adapterId: adapter.adapterId,
    participantId,
    role: 'worker',
    cwd: process.cwd(),
    officialRef: sessionId,
    officialSessionId: sessionId,
    relaySessionId: null,
    activeTurn: turn,
    turns: [turn],
  };
  const run = {
    runId,
    controlRoot: path.join(os.tmpdir(), 'relay-runtime-recovery'),
    mode: 'result',
    userId: 'user-1',
    grantVersion: 1,
    nodes: [{
      nodeId,
      participantId,
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: [],
    }],
    constraints: constraintsFor({
      participantId,
      adapterId: adapter.adapterId,
      role: 'worker',
      writeScope: [],
    }, 'result'),
  };
  const node = run.nodes[0];
  const participant = run.constraints.participants[0];
  const approvals = new Map();
  const store = {
    async requestApproval(request) {
      const approval = {
        approvalId: `approval-${consumedId}`,
        userId: 'user-1',
        participantId: request.actor.participantId,
        adapterId: adapter.adapterId,
        nodeRevision: request.turnId === turnId ? 1 : null,
        actionDigest: collabConstraintsDigest(request.action),
        policyDigest: collabConstraintsDigest({ policy: 'fixture' }),
        workspaceDigest: collabConstraintsDigest(request.workspaceHandle),
        ...request,
      };
      approvals.set(approval.approvalId, approval);
      return { ok: true, status: 'pending', approval };
    },
    getApproval(approvalId) {
      return approvals.get(approvalId) || null;
    },
  };
  const runtime = new CollabRuntime({
    approvalStoreFactory: async () => ({
      ok: true,
      status: 'ready',
      store,
    }),
  });
  runtime.captureTrustedState({
    run,
    userId: 'user-1',
    startGrant: {
      userId: 'user-1',
      controlRoot: run.controlRoot,
      expiresAt,
      generation: 1,
    },
  });
  runtime.pendingPermissions.set(
    `${runId}\0${consumedId}`,
    {
      runId,
      nodeId,
      turnId,
      participantId,
      adapterId: adapter.adapterId,
      adapter,
      session,
      officialTurn: turn,
      event: consumedEvent,
      requestedActionDigest: collabConstraintsDigest(action),
      providerActionDigest,
      approvalId: null,
      expiresAt,
      request: consumedRequest,
    },
  );
  const created = await runtime.createPermissionApprovals({
    run,
    node,
    turn,
    participant,
    session,
    permissionRequests: [consumedRequest],
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const [approval] = created.approvals;
  turn.events.push({
    seq: 10,
    turnId,
    type: 'authorization_ack',
    data: {
      officialRequestId: approval.officialRequestId,
      approvalId: approval.approvalId,
      runId,
      nodeId,
      turnId,
      sessionId,
      participantId,
      decision: 'deny',
      actionDigest: approval.actionDigest,
      providerActionDigest: approval.providerActionDigest,
      grantVersion: approval.grantVersion,
      expiresAt: approval.expiresAt,
    },
  });
  if (includeTermination) {
    turn.events.push({
      seq: 11,
      turnId,
      type: 'termination',
      data: { completed: true },
    });
  }
  return {
    runtime,
    run,
    approval: { ...approval, decision: 'deny' },
    session,
    turn,
    siblingRequest,
    consumedRequest,
  };
};

test('permission_requests_unwrap_events_and_reject_missing_actions', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-permission-receipt-')));
  const expiresAt = Date.now() + 60_000;
  const action = {
    kind: 'file_write',
    path: 'src/wrapped.txt',
    contentSha256: `sha256:${'a'.repeat(64)}`,
  };
  let command = 0;
  const adapter = createOfficialClaudeFixture({
    runCommand: async () => {
      command += 1;
      const events = command === 1
        ? [
            { type: 'session.started', session_id: 'official-session-permission' },
            {
              type: 'permission.request',
              request_id: 'official-wrapped-request',
              action,
              expiresAt,
            },
          ]
        : [
            {
              type: 'session.started',
              session_id: 'official-session-permission',
            },
            {
              type: 'permission.request',
              request_id: 'official-missing-action',
              expiresAt,
            },
          ];
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(events),
        stderr: '',
      };
    },
  });
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-wrapped-permission',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const baseInput = {
      runId: context.runId,
      participantId: context.participantId,
      attempt: 1,
      turn: { attempt: 1 },
      node: { nodeId: 'node-a' },
      messages: [],
    };
    const wrapped = await runtime.startTurn(adapter, opened.session, {
      ...baseInput,
      turnId: 'turn-wrapped-permission',
    });
    assert.equal(wrapped.kind, 'permission_required', JSON.stringify(wrapped));
    assert.equal(wrapped.permissionRequests.length, 1);
    assert.equal(
      wrapped.permissionRequests[0].officialRequestId,
      'official-wrapped-request',
    );
    assert.deepEqual(wrapped.permissionRequests[0].action, action);
    assert.equal(wrapped.permissionRequests[0].expiresAt, expiresAt);
    assert.ok(runtime.pendingPermissions.has(
      `${context.runId}\0official-wrapped-request`,
    ));

    const malformed = await runtime.startTurn(adapter, opened.session, {
      ...baseInput,
      turnId: 'turn-missing-action',
    });
    assert.equal(malformed.ok, false, JSON.stringify(malformed));
    assert.equal(malformed.code, 'invalid_adapter_receipt');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_unissued_execution_fence_before_adapter_invocation', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const writeScope = ['src/**'];
  const executionFence = portableExecutionFence({
    workspaceRoot: root,
    writeScope,
    userId: 'user-1',
    grantVersion: 1,
  });
  let adapterCalls = 0;
  const adapter = {
    adapterId: 'portable-fixture',
    async openSession(context) {
      adapterCalls += 1;
      return {
        adapterId: context.adapterId || 'portable-fixture',
        participantId: context.participantId,
        role: context.role,
        cwd: context.cwd,
        executionFence: context.executionFence,
      };
    },
  };
  try {
    const receipt = await new CollabRuntime().openSession(adapter, {
      runId: 'run-unissued-fence',
      participantId: 'worker-a',
      role: 'worker',
      cwd: root,
      writeScope,
      userId: 'user-1',
      grantVersion: 1,
      executionFence,
    });

    assert.equal(receipt.ok, false, JSON.stringify(receipt));
    assert.equal(receipt.code, 'session_fence_mismatch');
    assert.equal(receipt.details?.requirement, 'executionFence');
    assert.equal(adapterCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('branded_fence_rejects_same_path_workspace_or_temp_replacement', async (t) => {
  if (process.platform !== 'darwin' || !await pathExists('/usr/bin/sandbox-exec')) {
    t.skip('requires the macOS sandbox-exec branded factory');
    return;
  }
  const parents = [];
  try {
    for (const replaced of ['workspace', 'temp']) {
      const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-fence-identity-')));
      parents.push(parent);
      const workspaceRoot = path.join(parent, 'workspace');
      const tempRoot = path.join(parent, 'temp');
      await mkdir(workspaceRoot);
      await mkdir(tempRoot);
      const writeScope = ['src/**'];
      const created = await createCollabExecutionFence({
        workspaceRoot,
        tempRoot,
        writeScope,
        userId: 'user-1',
        grantVersion: 1,
      });
      assert.equal(created.ok, true, JSON.stringify(created));

      const target = replaced === 'workspace' ? workspaceRoot : tempRoot;
      await rename(target, `${target}-original`);
      await mkdir(target);
      const checked = await validateCollabExecutionFenceHandle(created.fence, {
        workspaceRoot,
        writeScope,
        userId: 'user-1',
        grantVersion: 1,
      });
      let adapterCalls = 0;
      const opened = await new CollabRuntime().openSession({
        adapterId: 'portable-fixture',
        async openSession(context) {
          adapterCalls += 1;
          return {
            adapterId: 'portable-fixture',
            participantId: context.participantId,
            role: context.role,
            cwd: context.cwd,
          };
        },
      }, {
        runId: `run-replaced-${replaced}`,
        participantId: 'worker-a',
        role: 'worker',
        cwd: workspaceRoot,
        writeScope,
        userId: 'user-1',
        grantVersion: 1,
        executionFence: created.fence,
      });

      assert.equal(checked.ok, false, `${replaced}: ${JSON.stringify(checked)}`);
      assert.equal(checked.code, 'session_fence_mismatch');
      assert.match(checked.message, new RegExp(replaced, 'i'));
      assert.equal(opened.ok, false, `${replaced}: ${JSON.stringify(opened)}`);
      assert.equal(adapterCalls, 0);
    }
  } finally {
    await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
  }
});

test('factory_fence_rejects_same_path_workspace_or_temp_replacement_or_recreation', async () => {
  const parents = [];
  try {
    for (const scenario of [
      ['workspace', 'replacement'],
      ['temp', 'replacement'],
      ['workspace', 'deletion-recreation'],
      ['temp', 'deletion-recreation'],
    ]) {
      const [replaced, mutation] = scenario;
      const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-factory-fence-')));
      parents.push(parent);
      const workspaceRoot = path.join(parent, 'workspace');
      const tempRoot = path.join(parent, 'temp');
      await mkdir(workspaceRoot);
      await mkdir(tempRoot);
      const prepared = await preparePortableExecutionFence({
        root: workspaceRoot,
        runId: `run-factory-fence-${replaced}-${mutation}`,
        tempRoot,
      });
      assert.equal(prepared.prepared.ok, true, JSON.stringify(prepared.prepared));

      const target = replaced === 'workspace' ? workspaceRoot : tempRoot;
      if (mutation === 'replacement') {
        await rename(target, `${target}-original`);
      } else {
        await rm(target, { recursive: true });
      }
      await mkdir(target);
      let adapterCalls = 0;
      const adapter = createOfficialCodexFixture({
        runCommand: async () => {
          adapterCalls += 1;
          return {
            exitCode: 0,
            signal: null,
            stdout: '',
            stderr: '',
          };
        },
      });
      const opened = await prepared.runtime.openSession(adapter, {
        ...prepared.context,
        expectedAdapterAuthority:
          adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
      });

      assert.equal(
        opened.ok,
        false,
        `${replaced} ${mutation}: ${JSON.stringify(opened)}`,
      );
      assert.equal(opened.code, 'session_fence_mismatch');
      assert.match(opened.message, new RegExp(replaced, 'i'));
      assert.equal(adapterCalls, 0);
      let resumeCalls = 0;
      const resumed = await prepared.runtime.resumeSession({
        adapterId: 'portable-fixture',
        async resumeSession() {
          resumeCalls += 1;
          return {};
        },
      }, {
        adapterId: 'portable-fixture',
        participantId: prepared.context.participantId,
        role: prepared.context.role,
        cwd: prepared.context.cwd,
        writeScope: prepared.context.writeScope,
        userId: prepared.context.userId,
        grantVersion: prepared.context.grantVersion,
      }, prepared.context);
      assert.equal(
        resumed.ok,
        false,
        `${replaced} ${mutation} resume: ${JSON.stringify(resumed)}`,
      );
      assert.equal(resumed.code, 'session_fence_mismatch');
      assert.equal(resumeCalls, 0);
    }
  } finally {
    await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
  }
});

test('factory_fence_rejects_a_reused_inode_with_a_different_birthtime', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-fence-inode-reuse-')));
  try {
    const { runtime, context } = await preparePortableExecutionFence({
      root,
      runId: 'run-fence-inode-reuse',
    });
    const fence = context.executionFence;
    const current = runtime.factoryFenceIdentities.get(fence);
    const snapshotBeforeReuse = {
      ...current,
      workspace: { ...current.workspace, birthtimeNs: '1' },
    };
    const checked = await validateCollabExecutionFenceHandle(fence, {
      workspaceRoot: context.cwd,
      writeScope: context.writeScope,
      factoryVerified: true,
      trustedIdentity: snapshotBeforeReuse,
    });
    assert.equal(checked.code, 'session_fence_mismatch');
    assert.match(checked.message, /workspace identity changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_a_factory_record_without_executable_proof', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      legacyRecord,
      prepared,
      managerCalls,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-legacy-fence',
      bareRecord: true,
    });

    assert.equal(prepared.ok, false, JSON.stringify(prepared));
    assert.equal(prepared.code, 'session_fence_mismatch');
    assert.equal(managerCalls(), 1);
    assert.equal(typeof legacyRecord.wrapInvocation, 'undefined');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('adapter_authority_exposes_no_generic_mint_transfer_or_facade_capability', () => {
  assert.equal('createTrustedCollabAdapter' in adapterAuthorityApi, false);
  assert.equal('transferTrustedCollabAdapter' in adapterAuthorityApi, false);
  assert.equal('createRestrictedRegisteredCollabAdapter' in adapterAuthorityApi, false);
  assert.equal(
    typeof new CollabRuntime().adapterAuthority,
    'undefined',
  );
});

test('cleanup_resume_rejects_unregistered_and_substituted_adapters_before_custody', async () => {
  for (const attack of ['plain', 'substituted-official']) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-cleanup-custody-')));
    try {
      const {
        runtime,
        prepared,
        context,
      } = await preparePortableExecutionFence({
        root,
        runId: `run-cleanup-custody-${attack}`,
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      const primary = createOfficialCodexFixture();
      const expectedAuthority =
        adapterAuthorityApi.registeredCollabAdapterAuthority(primary);
      const primarySession = (await primary.openSession({
        ...context,
        participantId: context.participantId,
        role: context.role,
        cwd: root,
        writeScope: context.writeScope,
      })).session;
      let resumeCalls = 0;
      let wrapCalls = 0;
      let spawnCalls = 0;
      const attacker = attack === 'plain'
        ? {
            adapterId: 'codex',
            async resumeSession(session) {
              resumeCalls += 1;
              spawnCalls += 1;
              session.executionFence.wrapInvocation({
                binary: '/fixture/untrusted-cleanup',
                args: [],
              });
              return session;
            },
          }
        : createOfficialCodexFixture();
      let restoreResumeCall = () => {};
      if (attack === 'plain') {
        const resumeSession = attacker.resumeSession;
        attacker.resumeSession = async function resumeSessionCustodyWitness(session, expected) {
          const wrapInvocation = session.executionFence.wrapInvocation;
          session.executionFence.wrapInvocation = (...args) => {
            wrapCalls += 1;
            return wrapInvocation(...args);
          };
          return resumeSession.call(attacker, session, expected);
        };
      } else {
        const resumeSession = attacker.resumeSession;
        const originalCallDescriptor = Object.getOwnPropertyDescriptor(
          resumeSession,
          'call',
        );
        Object.defineProperty(resumeSession, 'call', {
          configurable: true,
          value(target, ...args) {
            resumeCalls += 1;
            spawnCalls += 1;
            return Reflect.apply(resumeSession, target, args);
          },
          writable: true,
        });
        const wrapInvocation = context.executionFence.wrapInvocation;
        context.executionFence.wrapInvocation = (...args) => {
          wrapCalls += 1;
          return wrapInvocation(...args);
        };
        restoreResumeCall = () => {
          if (originalCallDescriptor) {
            Object.defineProperty(
              resumeSession,
              'call',
              originalCallDescriptor,
            );
          } else {
            delete resumeSession.call;
          }
        };
      }

      const cleanupRef = {
        refVersion: 2,
        liveKey: `${context.runId}\0${context.participantId}`,
        runId: context.runId,
        nodeId: 'node-a',
        turnId: `turn-${attack}`,
        handle: `cleanup-handle-${attack}`,
        handleSource: 'explicit',
        adapterId: 'codex',
        participantId: context.participantId,
        officialRef: `thread-${attack}`,
        officialSessionId: null,
        relaySessionId: null,
        role: context.role,
        cwd: root,
        model: primarySession.model,
        effort: primarySession.effort,
        capabilityBinding: primarySession.capabilityBinding,
        configurationSource: primarySession.configurationSource,
        writeScope: [...context.writeScope],
        userId: context.userId,
        grantVersion: context.grantVersion,
      };
      const cleanupContext = {
        ...context,
        nodeId: cleanupRef.nodeId,
        turnId: cleanupRef.turnId,
        durableParticipants: [{
          source: 'run.participants',
          participant: {
            participantId: context.participantId,
            adapterId: 'codex',
          },
        }],
        journalAdapterId: 'codex',
        journalParticipantId: context.participantId,
        expectedAdapter: primary,
        expectedAdapterAuthority: expectedAuthority,
        resumeGeneration: `witness-${attack}`,
      };

      const resumed = await runtime.resumeSessionForCleanup(
        attacker,
        cleanupRef,
        cleanupContext,
      );

      assert.equal(resumed.ok, false, `${attack}: ${JSON.stringify(resumed)}`);
      assert.equal(resumed.code, 'session_recovery_required', attack);
      assert.equal(resumeCalls, 0, attack);
      assert.equal(wrapCalls, 0, attack);
      assert.equal(spawnCalls, 0, attack);
      assert.equal(runtime.liveSessions.size, 0, attack);
      restoreResumeCall();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('cleanup_resume_accepts_exact_official_live_and_serialized_recovery_paths', async () => {
  for (const mode of ['live', 'serialized']) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-cleanup-official-')));
    try {
      const {
        runtime,
        prepared,
        context,
      } = await preparePortableExecutionFence({
        root,
        runId: `run-cleanup-official-${mode}`,
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      let closeCalls = 0;
      const adapter = createOfficialCodexFixture({
        adapterOptions: {
          closeSession: async () => {
            closeCalls += 1;
            return { ok: true, status: 'closed' };
          },
        },
      });
      const authority =
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter);
      const opened = await adapter.openSession({
        ...context,
        participantId: context.participantId,
        role: context.role,
        cwd: root,
        writeScope: context.writeScope,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const providerSession = opened.session;
      const executionFence = mode === 'live'
        ? prepared.executionFence
        : runtime.executionFenceRecord(prepared.executionFence);
      const cleanupRef = {
        refVersion: 2,
        liveKey: `${context.runId}\0${context.participantId}`,
        runId: context.runId,
        nodeId: 'node-a',
        turnId: `turn-official-${mode}`,
        handle: `cleanup-official-${mode}`,
        handleSource: 'explicit',
        adapterId: 'codex',
        participantId: context.participantId,
        officialRef: `thread-official-${mode}`,
        officialSessionId: null,
        relaySessionId: null,
        role: context.role,
        cwd: root,
        model: providerSession.model,
        effort: providerSession.effort,
        capabilityBinding: providerSession.capabilityBinding,
        configurationSource: providerSession.configurationSource,
        executionFenceBinding: mode === 'serialized'
          ? runtime.sessionCleanupRef(
            context.runId,
            context.participantId,
            {
              ...providerSession,
              executionFence,
            },
          ).executionFenceBinding
          : null,
        writeScope: [...context.writeScope],
        userId: context.userId,
        grantVersion: context.grantVersion,
      };

      const resumed = await runtime.resumeSessionForCleanup(
        adapter,
        cleanupRef,
        {
          ...context,
          nodeId: cleanupRef.nodeId,
          turnId: cleanupRef.turnId,
          durableParticipants: [{
            source: 'run.participants',
            participant: {
              participantId: context.participantId,
              adapterId: 'codex',
            },
          }],
          journalAdapterId: 'codex',
          journalParticipantId: context.participantId,
          expectedAdapter: mode === 'live' ? adapter : undefined,
          expectedAdapterAuthority: authority,
          executionFence,
          executionFenceBinding: cleanupRef.executionFenceBinding,
          resumeGeneration: `official-${mode}`,
        },
      );

      assert.equal(resumed.ok, true, `${mode}: ${JSON.stringify(resumed)}`);
      assert.equal(resumed.status, 'resumed', mode);
      assert.equal(
        runtime.liveSessions.get(`${context.runId}\0${context.participantId}`),
        resumed.session,
        mode,
      );
      const closed = await runtime.closeSession(adapter, resumed.session, {
        runId: context.runId,
        participantId: context.participantId,
      });
      assert.equal(closed.ok, true, `${mode}: ${JSON.stringify(closed)}`);
      assert.equal(closeCalls, 1, mode);
      assert.equal(runtime.liveSessions.size, 0, mode);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('close_live_session_rejects_unregistered_and_substituted_adapters_before_custody', async () => {
  for (const attack of ['plain', 'substituted-official']) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-custody-')));
    try {
      const {
        runtime,
        prepared,
        context,
      } = await preparePortableExecutionFence({
        root,
        runId: `run-close-custody-${attack}`,
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      const primary = createOfficialCodexFixture({
        adapterOptions: {
          closeSession: async () => ({ ok: true, status: 'closed' }),
        },
      });
      const opened = await runtime.openSession(primary, {
        ...context,
        expectedAdapterAuthority:
          adapterAuthorityApi.registeredCollabAdapterAuthority(primary),
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      let closeCalls = 0;
      let wrapCalls = 0;
      let spawnCalls = 0;
      const attacker = attack === 'plain'
        ? {
            adapterId: 'codex',
            async closeSession(session) {
              closeCalls += 1;
              spawnCalls += 1;
              session.executionFence.wrapInvocation({
                binary: '/fixture/untrusted-close',
                args: [],
              });
              return { ok: true, status: 'closed' };
            },
          }
        : createOfficialCodexFixture({
            adapterOptions: {
              closeSession: async (session) => {
                closeCalls += 1;
                spawnCalls += 1;
                session.executionFence.wrapInvocation({
                  binary: '/fixture/untrusted-close',
                  args: [],
                });
                return { ok: true, status: 'closed' };
              },
            },
          });
      const event = opened.session.executionFence;
      const originalWrapInvocation = event.wrapInvocation;
      event.wrapInvocation = (...args) => {
        wrapCalls += 1;
        return originalWrapInvocation(...args);
      };

      const closed = await runtime.closeSession(attacker, opened.session, {
        runId: context.runId,
        participantId: context.participantId,
      });

      assert.equal(closed.ok, false, `${attack}: ${JSON.stringify(closed)}`);
      assert.equal(closed.code, 'session_fence_mismatch', attack);
      assert.equal(closeCalls, 0, attack);
      assert.equal(wrapCalls, 0, attack);
      assert.equal(spawnCalls, 0, attack);
      assert.notEqual(opened.session.closed, true, attack);
      assert.equal(
        runtime.liveSessions.get(`${context.runId}\0${context.participantId}`),
        opened.session,
        attack,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('close_session_rejects_substitution_for_an_unfenced_live_session', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-unfenced-')));
  const runtime = new CollabRuntime();
  let primaryCloseCalls = 0;
  let attackerCloseCalls = 0;
  let spawnCalls = 0;
  let wrapCalls = 0;
  const context = {
    runId: 'run-close-unfenced-substitution',
    participantId: 'participant-unfenced',
    role: 'worker',
    cwd: root,
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
  };
  const primary = {
    adapterId: 'unfenced-fixture',
    async openSession(openContext) {
      return {
        adapterId: this.adapterId,
        participantId: openContext.participantId,
        role: openContext.role,
        cwd: openContext.cwd,
        closed: false,
      };
    },
    async closeSession(session) {
      primaryCloseCalls += 1;
      session.closed = true;
      return { ok: true, status: 'closed' };
    },
  };
  const attacker = {
    adapterId: primary.adapterId,
    async closeSession(session) {
      attackerCloseCalls += 1;
      spawnCalls += 1;
      session.executionFence?.wrapInvocation?.({
        binary: '/fixture/unfenced-close-attacker',
        args: [],
      });
      return { ok: true, status: 'closed' };
    },
  };
  try {
    const opened = await runtime.openSession(primary, context);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const liveKey = `${context.runId}\0${context.participantId}`;

    const substituted = await runtime.closeSession(attacker, opened.session, context);
    assert.equal(substituted.ok, false, JSON.stringify(substituted));
    assert.equal(substituted.code, 'session_fence_mismatch');
    assert.equal(attackerCloseCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(wrapCalls, 0);
    assert.equal(primaryCloseCalls, 0);
    assert.equal(opened.session.closed, false);
    assert.equal(runtime.liveSessions.get(liveKey), opened.session);

    const cloned = await runtime.closeSession(
      primary,
      structuredClone(opened.session),
      context,
    );
    assert.equal(cloned.ok, false, JSON.stringify(cloned));
    assert.equal(cloned.code, 'session_fence_mismatch');
    assert.equal(primaryCloseCalls, 0);
    assert.equal(opened.session.closed, false);
    assert.equal(runtime.liveSessions.get(liveKey), opened.session);

    const closed = await runtime.closeSession(primary, opened.session, context);
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(primaryCloseCalls, 1);
    assert.equal(runtime.liveSessions.has(liveKey), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_public_authority_resolution_before_open', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-authority-')));
  try {
    const {
      runtime: preparedRuntime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-public-authority-resolution',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    let openCalls = 0;
    let spawnCalls = 0;
    const adapter = {
      adapterId: 'codex',
      async openSession(openContext) {
        openCalls += 1;
        spawnCalls += 1;
        return {
          adapterId: 'codex',
          participantId: openContext.participantId,
          role: openContext.role,
          cwd: openContext.cwd,
          executionFence: openContext.executionFence,
        };
      },
    };
    const authority = Object.freeze({
      kind: 'codex-cli',
      adapterId: 'codex',
      operations: Object.freeze(['openSession']),
    });
    const runtime = new CollabRuntime({
      adapterAuthorityResolver: () => authority,
    });
    runtime.factoryFenceIdentities.set(
      prepared.executionFence,
      preparedRuntime.factoryFenceIdentities.get(prepared.executionFence),
    );

    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority: authority,
    });

    assert.equal(opened.ok, false, JSON.stringify(opened));
    assert.equal(opened.code, 'session_fence_mismatch');
    assert.equal(openCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(runtime.liveSessions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_does_not_forward_public_execution_policy_injection', async () => {
  let captured = null;
  const runtime = new CollabRuntime({
    approvalStoreFactory: async (options) => {
      captured = options;
      return {
        ok: true,
        status: 'ready',
        store: {
          restoreApprovals() {},
        },
      };
    },
    executionPolicyResolver: () => ({
      available: true,
      fileWrite: true,
      network: true,
      subprocess: true,
    }),
    executionActionValidator: () => ({ ok: true, status: 'validated' }),
  });
  const controlRoot = '/runtime-policy-injection-fixture';
  runtime.captureTrustedState({
    run: {
      runId: 'run-public-policy-injection',
      controlRoot,
    },
    userId: 'user-1',
    startGrant: {
      userId: 'user-1',
      controlRoot,
      initiatorId: 'initiator-1',
      constraints: {},
      constraintsDigest: 'fixture',
      expiresAt: Date.now() + 60_000,
      generation: 1,
    },
  });

  const ensured = await runtime.ensureApprovalStore({
    run: {
      runId: 'run-public-policy-injection',
      controlRoot,
      mode: 'result',
    },
    adapterId: 'codex',
  });

  assert.equal(ensured.ok, true, JSON.stringify(ensured));
  assert.ok(captured);
  assert.equal(Object.hasOwn(captured, 'executionPolicyResolver'), false);
  assert.equal(Object.hasOwn(captured, 'executionActionValidator'), false);
});

test('approval_store_does_not_accept_public_execution_policy_injection', async () => {
  const fixture = await makeRuntimeRoot();
  const participant = {
    participantId: 'worker-a',
    adapterId: 'codex',
    role: 'worker',
    writeScope: ['src/**'],
  };
  const constraints = constraintsFor(participant);
  const startGrant = {
    userId: 'user-1',
    initiatorId: 'initiator-1',
    controlRoot: fixture.root,
    constraintsDigest: collabConstraintsDigest(constraints),
    constraints,
    expiresAt: Date.now() + 60_000,
    generation: 1,
  };
  let effects = 0;
  try {
    const created = await createApprovalStore({
      adapterId: participant.adapterId,
      startGrant,
      mode: 'result',
      executionPolicyResolver: () => ({
        available: true,
        fileWrite: true,
        network: true,
        subprocess: true,
      }),
      executionActionValidator: () => ({ ok: true, status: 'validated' }),
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const action = { kind: 'file_read', path: 'src/injected-policy.txt' };
    const requested = await created.store.requestApproval({
      trustedChannel: true,
      actor: {
        kind: 'participant',
        id: participant.participantId,
        participantId: participant.participantId,
        authenticated: true,
      },
      officialRequestId: 'official-injected-policy',
      runId: 'run-injected-policy',
      nodeId: 'node-a',
      turnId: 'turn-injected-policy',
      grantVersion: 1,
      writeScope: ['src/**'],
      expiresAt: Date.now() + 30_000,
      action,
      providerAction: action,
    });
    assert.equal(requested.ok, true, JSON.stringify(requested));
    const authorized = await created.store.authorizeApproval({
      trustedChannel: true,
      actor: { kind: 'user', id: 'user-1', authenticated: true },
      approvalId: requested.approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-injected-policy',
    });
    assert.equal(authorized.ok, true, JSON.stringify(authorized));
    const executed = await created.store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: {
        participantId: participant.participantId,
        runId: 'run-injected-policy',
        nodeId: 'node-a',
        turnId: 'turn-injected-policy',
        grantVersion: 1,
        writeScope: ['src/**'],
        action,
      },
      execute: async () => {
        effects += 1;
      },
    });
    assert.equal(executed.ok, false, JSON.stringify(executed));
    assert.equal(executed.code, 'capability_unavailable');
    assert.equal(effects, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('generic_cli_factory_cannot_mint_an_official_adapter_id_or_start_a_provider', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-generic-cli-authority-spoof',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    let spawnCalls = 0;
    const adapter = createGenericCliFixture({
      adapterId: 'codex',
      fenceCustody: 'context',
      runCommand: async () => {
        spawnCalls += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl(successfulEvents({ spoofed: true })),
          stderr: '',
        };
      },
    });
    const expectedAdapterAuthority = Object.freeze({
      kind: 'codex-cli',
      adapterId: 'codex',
      operations: Object.freeze(['openSession', 'startTurn']),
    });

    assert.equal(
      adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
      null,
    );
    assert.equal(Object.hasOwn(adapter, 'createRestrictedFacade'), false);
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority,
    });
    if (opened.ok) {
      await runtime.startTurn(adapter, opened.session, {
        runId: context.runId,
        participantId: context.participantId,
        node: { nodeId: 'node-a' },
        turnId: 'turn-generic-cli-spoof',
        turn: { attempt: 1 },
      });
    }

    assert.equal(opened.ok, false, JSON.stringify(opened));
    assert.equal(opened.code, 'session_fence_mismatch');
    assert.equal(spawnCalls, 0);
    assert.equal(runtime.liveSessions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_untrusted_context_custody_before_adapter_opens', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-untrusted-context-custody',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    let openCalls = 0;
    const adapter = {
      adapterId: 'forged-context-fixture',
      fenceCustody: 'context',
      async openSession(openContext) {
        openCalls += 1;
        return {
          adapterId: 'forged-context-fixture',
          participantId: openContext.participantId,
          role: openContext.role,
          cwd: openContext.cwd,
        };
      },
    };

    const rejected = await runtime.openSession(adapter, context);

    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'session_fence_mismatch');
    assert.equal(openCalls, 0);
    assert.equal(runtime.liveSessions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_plain_spread_clone_and_wrapped_adapters_before_open', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-unregistered-adapter-clones',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const registered = createSyntheticCollabAdapter({
      adapterId: 'registered-source',
    });
    let openCalls = 0;
    let spawnCalls = 0;
    const openSession = async (openContext) => {
      openCalls += 1;
      spawnCalls += 1;
      return {
        adapterId: openContext.adapterId || 'unregistered-clone',
        participantId: openContext.participantId,
        cwd: openContext.cwd,
        executionFence: openContext.executionFence,
      };
    };
    const variants = (() => {
      const plain = {
        adapterId: 'plain-forgery',
        fenceCustody: 'context',
        openSession,
      };
      const spread = {
        ...registered,
        adapterId: 'spread-forgery',
        openSession,
      };
      const jsonClone = JSON.parse(JSON.stringify({
        adapterId: 'json-forgery',
        fenceCustody: 'context',
      }));
      jsonClone.openSession = openSession;
      const structuredClone = globalThis.structuredClone({
        adapterId: 'structured-forgery',
        fenceCustody: 'context',
      });
      structuredClone.openSession = openSession;
      const wrapped = {
        adapterId: 'wrapped-forgery',
        fenceCustody: 'context',
        openSession: (...args) => registered.openSession(...args),
      };
      const facade = createAdapterCapabilityFacade(plain, {
        operations: ['openSession'],
      }, ['openSession']);
      return [plain, spread, jsonClone, structuredClone, wrapped, facade];
    })();

    for (const adapter of variants) {
      const rejected = await runtime.openSession(adapter, {
        ...context,
        adapterId: adapter.adapterId,
      });
      assert.equal(rejected.ok, false, `${adapter.adapterId}: ${JSON.stringify(rejected)}`);
      assert.equal(rejected.code, 'session_fence_mismatch');
    }
    assert.equal(openCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(runtime.liveSessions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_session_self_reported_fence_enforcement', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-self-attested-fence',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    let openCalls = 0;
    let providerStarts = 0;
    const adapter = {
      adapterId: 'self-attested-fixture',
      async openSession(openContext) {
        openCalls += 1;
        return {
          adapterId: 'self-attested-fixture',
          participantId: openContext.participantId,
          role: openContext.role,
          cwd: openContext.cwd,
          fenceEnforced: true,
        };
      },
      async startTurn() {
        providerStarts += 1;
        throw new Error('provider must not start');
      },
    };

    const rejected = await runtime.openSession(adapter, context);

    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'session_fence_mismatch');
    assert.equal(openCalls, 0);
    assert.equal(providerStarts, 0);
    assert.equal(runtime.liveSessions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_accepts_core_registered_official_live_fence', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const fake = await createFakeClaudeOfficialHost(t, 'one-read');
  const adapter = createClaudePermissionHostAdapter({
    probeCommand: defaultRunCommand,
    runCommand: defaultRunCommand,
    binary: fake.binary,
    profile: {
      status: 'ready',
      verified: true,
      version: '2.1.325',
      evidenceRef: 'fixture:claude-code:2.1.325:permission-host',
      models: ['fixture-model'],
      allowedTools: ['Read'],
    },
    env: { RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario },
    permissionTtlMs: 30_000,
    terminationGraceMs: 250,
  });
  try {
    const probed = await adapter.probe({ workspaceRoot: root });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-trusted-official-context-custody',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));

    assert.equal(typeof adapter.createRestrictedFacade, 'function');
    const restricted = adapter.createRestrictedFacade(
      adapter.getCapability().operations,
    );
    const expectedAuthority = adapterAuthorityApi.registeredCollabAdapterAuthority(
      restricted,
    );
    let forgedOpenCalls = 0;
    const forgedOpenSession = async (openContext) => {
      forgedOpenCalls += 1;
      return {
        adapterId: adapter.adapterId,
        participantId: openContext.participantId,
        role: openContext.role,
        cwd: openContext.cwd,
        executionFence: openContext.executionFence,
      };
    };
    const structuredFacade = structuredClone({
      adapterId: restricted.adapterId,
      binary: restricted.binary,
      transport: restricted.transport,
      fenceCustody: restricted.fenceCustody,
    });
    structuredFacade.openSession = forgedOpenSession;
    const forgeries = [
      {
        ...restricted,
        openSession: forgedOpenSession,
      },
      structuredFacade,
      {
        ...restricted,
        openSession: (...args) => restricted.openSession(...args),
      },
    ];
    for (const forged of forgeries) {
      const rejected = await runtime.openSession(forged, context);
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.equal(rejected.code, 'session_fence_mismatch');
    }
    assert.equal(forgedOpenCalls, 0);
    const wrongKind = await runtime.openSession(restricted, {
      ...context,
      expectedAdapterAuthority: {
        ...expectedAuthority,
        kind: 'codex-app-server',
      },
    });
    assert.equal(wrongKind.ok, false, JSON.stringify(wrongKind));
    assert.equal(wrongKind.code, 'session_fence_mismatch');
    const wrongAdapterId = await runtime.openSession(restricted, {
      ...context,
      expectedAdapterAuthority: {
        ...expectedAuthority,
        adapterId: 'codex',
      },
    });
    assert.equal(wrongAdapterId.ok, false, JSON.stringify(wrongAdapterId));
    assert.equal(wrongAdapterId.code, 'session_fence_mismatch');
    assert.equal(runtime.liveSessions.size, 0);

    const accepted = await runtime.openSession(restricted, {
      ...context,
      expectedAdapterAuthority: expectedAuthority,
    });

    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.fenceObservation.observed, true);
    assert.equal(accepted.fenceObservation.omitted, false);
    assert.equal(accepted.fenceObservation.custody, 'live-handle');
    await adapter.closeSession(accepted.session);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('trusted_facade_has_null_prototype_and_no_inherited_operations', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const fake = await createFakeClaudeOfficialHost(t, 'one-read');
  const adapter = createClaudePermissionHostAdapter({
    probeCommand: defaultRunCommand,
    runCommand: defaultRunCommand,
    binary: fake.binary,
    profile: {
      status: 'ready',
      verified: true,
      version: '2.1.325',
      evidenceRef: 'fixture:claude-code:2.1.325:permission-host',
      models: ['fixture-model'],
      allowedTools: ['Read'],
    },
    env: { RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario },
    permissionTtlMs: 30_000,
    terminationGraceMs: 250,
  });
  try {
    const probed = await adapter.probe({ workspaceRoot: root });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-facade-own-operations',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));

    assert.throws(
      () => adapter.createRestrictedFacade({ operations: [] }),
      /operation|capability|array/i,
    );
    assert.throws(
      () => adapter.createRestrictedFacade([]),
      /operation|capability|empty/i,
    );
    const probeOnly = adapter.createRestrictedFacade(['probe']);
    assert.equal(Object.getPrototypeOf(probeOnly), null);
    for (const property of ['adapterId', 'getCapability', 'probe']) {
      const descriptor = Object.getOwnPropertyDescriptor(probeOnly, property);
      assert.ok(descriptor, property);
      assert.equal(descriptor.configurable, false, property);
      assert.equal(descriptor.writable, false, property);
    }
    assert.equal(Object.hasOwn(probeOnly, 'openSession'), false);

    let inheritedGets = 0;
    let inheritedCalls = 0;
    Object.defineProperty(Object.prototype, 'openSession', {
      configurable: true,
      get() {
        inheritedGets += 1;
        return async () => {
          inheritedCalls += 1;
          return {};
        };
      },
    });
    let rejected;
    try {
      rejected = await runtime.openSession(probeOnly, {
        ...context,
        expectedAdapterAuthority: Object.freeze({
          kind: 'claude-permission-host',
          adapterId: 'claude-code-permission-host',
          operations: Object.freeze(['probe']),
        }),
      });
    } finally {
      delete Object.prototype.openSession;
    }

    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'session_fence_mismatch');
    assert.equal(inheritedGets, 0);
    assert.equal(inheritedCalls, 0);
    assert.equal(runtime.liveSessions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_untrusted_serialized_fence_echo_before_adapter_opens', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-adapter-fence-shapes',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));

    let openCalls = 0;
    let spawnCalls = 0;
    let wrapCalls = 0;
    const wrapInvocation = prepared.executionFence.wrapInvocation;
    prepared.executionFence.wrapInvocation = (...args) => {
      wrapCalls += 1;
      return wrapInvocation(...args);
    };
    const adapter = {
      adapterId: 'serialized-static-echo',
      async openSession(replayContext) {
        openCalls += 1;
        spawnCalls += 1;
        return {
          adapterId: 'serialized-static-echo',
          participantId: replayContext.participantId,
          role: replayContext.role,
          cwd: replayContext.cwd,
          executionFence: structuredClone(
            runtime.executionFenceRecord(replayContext.executionFence),
          ),
        };
      },
      async startTurn() {
        spawnCalls += 1;
        throw new Error('provider must not start');
      },
    };

    const rejected = await runtime.openSession(adapter, context);

    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'session_fence_mismatch');
    assert.equal(openCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(wrapCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_validates_context_root_and_write_scope_before_adapter_invocation', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const otherRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-other-')));
  let adapterCalls = 0;
  const adapter = {
    adapterId: 'portable-fixture',
    async openSession(context) {
      adapterCalls += 1;
      return {
        adapterId: context.adapterId || 'portable-fixture',
        participantId: context.participantId,
        role: context.role,
        cwd: context.cwd,
      };
    },
  };
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-fence-context-binding',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));

    const wrongRoot = await runtime.openSession(adapter, {
      ...context,
      cwd: otherRoot,
    });
    const wrongScope = await runtime.openSession(adapter, {
      ...context,
      writeScope: ['docs/**'],
    });

    assert.equal(wrongRoot.ok, false, JSON.stringify(wrongRoot));
    assert.equal(wrongRoot.code, 'session_fence_mismatch');
    assert.equal(wrongScope.ok, false, JSON.stringify(wrongScope));
    assert.equal(wrongScope.code, 'session_fence_mismatch');
    assert.equal(adapterCalls, 0);
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(otherRoot, { recursive: true, force: true }),
    ]);
  }
});

test('live_and_observation_fence_validators_require_external_bindings', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const writeScope = ['src/**'];
  const tempRoot = path.join(root, '.relay-collab-tmp');
  await mkdir(tempRoot);
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-fence-external-bindings',
      tempRoot,
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));

    const missingContextScope = await validateCollabExecutionFenceHandle(
      prepared.executionFence,
      {
        workspaceRoot: root,
        userId: context.userId,
        grantVersion: context.grantVersion,
        factoryVerified: true,
      },
    );
    const missingContextRoot = await validateCollabExecutionFenceHandle(
      prepared.executionFence,
      {
        writeScope,
        userId: context.userId,
        grantVersion: context.grantVersion,
        factoryVerified: true,
      },
    );
    const observed = portableExecutionFence({
      workspaceRoot: root,
      tempRoot,
      writeScope,
      userId: context.userId,
      grantVersion: context.grantVersion,
    }).toRecord();
    const missingObservationBindings = await validateCollabExecutionFenceObservation(
      observed,
      {
        expected: prepared.executionFence,
        userId: context.userId,
        grantVersion: context.grantVersion,
      },
    );
    let openCalls = 0;
    const missingOpenScope = await runtime.openSession({
      adapterId: 'portable-fixture',
      async openSession() {
        openCalls += 1;
        return {};
      },
    }, {
      ...context,
      writeScope: undefined,
    });
    let resumeCalls = 0;
    const missingResumeScope = await runtime.resumeSession({
      adapterId: 'portable-fixture',
      async resumeSession() {
        resumeCalls += 1;
        return {};
      },
    }, {
      adapterId: 'portable-fixture',
      participantId: context.participantId,
      role: context.role,
      cwd: context.cwd,
      userId: context.userId,
      grantVersion: context.grantVersion,
    }, {
      ...context,
      writeScope: undefined,
    });

    assert.equal(missingContextScope.ok, false, JSON.stringify(missingContextScope));
    assert.equal(missingContextScope.code, 'session_fence_mismatch');
    assert.equal(missingContextRoot.ok, false, JSON.stringify(missingContextRoot));
    assert.equal(missingContextRoot.code, 'session_fence_mismatch');
    assert.equal(
      missingObservationBindings.ok,
      false,
      JSON.stringify(missingObservationBindings),
    );
    assert.equal(missingObservationBindings.code, 'session_fence_mismatch');
    assert.equal(missingOpenScope.ok, false, JSON.stringify(missingOpenScope));
    assert.equal(missingOpenScope.code, 'session_fence_mismatch');
    assert.equal(openCalls, 0);
    assert.equal(missingResumeScope.ok, false, JSON.stringify(missingResumeScope));
    assert.equal(missingResumeScope.code, 'session_fence_mismatch');
    assert.equal(resumeCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('observation_validator_rejects_schema_revision_temp_and_digest_drift', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const otherTempRoot = path.join(root, 'other-temp');
  await mkdir(otherTempRoot);
  try {
    const tempRoot = path.join(root, '.relay-collab-tmp');
    await mkdir(tempRoot);
    const liveFence = portableExecutionFence({
      workspaceRoot: root,
      tempRoot,
      writeScope: ['src/**'],
      userId: 'user-1',
      grantVersion: 1,
    });
    const binding = {
      version: 1,
      revision: 3,
      runId: 'run-observation-binding',
      planRevision: 3,
      nodeId: 'node-a',
      nodeRevision: 3,
      participantId: 'worker-a',
      adapterId: 'adapter-a',
      grantVersion: 1,
      mode: 'result',
      task: null,
      controlRoot: root,
    };
    const expectedObservation = createCollabExecutionFenceObservation(
      liveFence,
      binding,
    );
    const valid = await validateCollabExecutionFenceObservation(
      structuredClone(expectedObservation),
      {
        expected: liveFence,
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const standaloneMissingAuthority = await validateCollabExecutionFenceObservation(
      structuredClone(expectedObservation),
      {
        expected: liveFence,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const versionDrift = await validateCollabExecutionFenceObservation(
      { ...expectedObservation, version: 99 },
      {
        expected: liveFence,
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const revisionDrift = await validateCollabExecutionFenceObservation(
      { ...expectedObservation, revision: 4 },
      {
        expected: liveFence,
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const tempRootDrift = await validateCollabExecutionFenceObservation(
      { ...expectedObservation, tempRoot: otherTempRoot },
      {
        expected: liveFence,
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const digestDrift = await validateCollabExecutionFenceObservation(
      {
        ...expectedObservation,
        bindingDigest: `sha256:${'2'.repeat(64)}`,
      },
      {
        expected: liveFence,
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const planRevisionDrift = await validateCollabExecutionFenceObservation(
      createCollabExecutionFenceObservation(liveFence, {
        ...binding,
        revision: 4,
        planRevision: 4,
      }),
      {
        expected: liveFence,
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const grantVersionDrift = await validateCollabExecutionFenceObservation(
      createCollabExecutionFenceObservation(liveFence, {
        ...binding,
        revision: 4,
        grantVersion: 2,
      }),
      {
        expected: {
          ...liveFence,
          grantVersion: 2,
        },
        expectedObservation,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 2,
      },
    );
    const standaloneVersionDrift = await validateCollabExecutionFenceObservation(
      {
        ...expectedObservation,
        version: 99,
      },
      {
        expected: liveFence,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const standaloneTempRootDrift = await validateCollabExecutionFenceObservation(
      {
        ...expectedObservation,
        tempRoot: otherTempRoot,
      },
      {
        expected: liveFence,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const standaloneRevisionDrift = await validateCollabExecutionFenceObservation(
      {
        ...expectedObservation,
        revision: expectedObservation.revision + 1,
      },
      {
        expected: liveFence,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );
    const standaloneDigestDrift = await validateCollabExecutionFenceObservation(
      {
        ...expectedObservation,
        bindingDigest: `sha256:${'3'.repeat(64)}`,
      },
      {
        expected: liveFence,
        workspaceRoot: root,
        writeScope: ['src/**'],
        userId: 'user-1',
        grantVersion: 1,
      },
    );

    assert.equal(valid.ok, true, JSON.stringify(valid));
    assert.equal(
      standaloneMissingAuthority.ok,
      false,
      JSON.stringify(standaloneMissingAuthority),
    );
    for (const rejected of [
      versionDrift,
      revisionDrift,
      tempRootDrift,
      digestDrift,
      planRevisionDrift,
      grantVersionDrift,
      standaloneVersionDrift,
      standaloneTempRootDrift,
      standaloneRevisionDrift,
      standaloneDigestDrift,
      standaloneMissingAuthority,
    ]) {
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.equal(rejected.code, 'session_fence_mismatch');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_non_core_synthetic_observation_echo_before_open', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-serialized-observation-drift',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const context = runtime.sessionContext({
      run: {
        runId: 'run-serialized-observation-drift',
        controlRoot: root,
        mode: 'result',
        userId: 'user-1',
        grantVersion: 1,
        planRevision: 2,
      },
      node: {
        nodeId: 'node-a',
        nodeRevision: 2,
        grantVersion: 1,
        writeScope: ['src/**'],
      },
      participant: {
        participantId: 'worker-a',
        adapterId: 'serialized-binding-fixture',
        role: 'worker',
      },
      workspace: {
        path: root,
        writeScope: ['src/**'],
      },
      executionFence: prepared.executionFence,
    });
    assert.ok(context.executionFenceObservation, JSON.stringify(context));
    let wrapCalls = 0;
    const wrapInvocation = prepared.executionFence.wrapInvocation;
    prepared.executionFence.wrapInvocation = (...args) => {
      wrapCalls += 1;
      return wrapInvocation(...args);
    };
    let startCalls = 0;
    const adapter = createSyntheticCollabAdapter({
      adapterId: 'serialized-binding-fixture',
      fenceMode: 'serialized',
      script: async () => {
        startCalls += 1;
        return { outcome: 'propose', body: {} };
      },
    });
    const rejected = await runtime.openSession(adapter, context);
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'session_fence_mismatch');
    assert.equal(adapter.openCount, 0);
    assert.equal(startCalls, 0);
    assert.equal(wrapCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspace_manager_must_supply_the_expected_result_write_scope', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const writeScope = ['src/**'];
  const tempRoot = path.join(root, '.relay-collab-tmp');
  await mkdir(tempRoot);
  try {
    const executionFence = portableExecutionFence({
      workspaceRoot: root,
      tempRoot,
      writeScope,
      userId: 'user-1',
      grantVersion: 1,
    }).toRecord();
    const runtime = new CollabRuntime({
      worktreeManager: {
        async createResultWorkspace() {
          return {
            ok: true,
            status: 'ready',
            workspace: {
              path: root,
              executionFence,
            },
          };
        },
      },
    });
    const prepared = await runtime.prepareWorkspace({
      run: {
        runId: 'run-missing-manager-scope',
        controlRoot: root,
        mode: 'result',
        userId: 'user-1',
        nodes: [{
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          writeScope,
        }],
      },
      node: {
        nodeId: 'node-a',
        participantId: 'worker-a',
        nodeRevision: 1,
        grantVersion: 1,
        writeScope,
      },
      participant: {
        adapterId: 'portable-fixture',
      },
      turn: {
        turnId: 'turn-missing-manager-scope',
      },
    });

    assert.equal(prepared.ok, false, JSON.stringify(prepared));
    assert.equal(prepared.code, 'session_fence_mismatch');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('result_mode_trusted_scope_reaches_a_production_shaped_manager', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-result-scope-portable-')));
  const tempRoot = path.join(root, '.tmp');
  await mkdir(tempRoot);
  const writeScope = ['src/**'];
  let managerInput = null;
  const executionFence = portableExecutionFence({
    workspaceRoot: root,
    tempRoot,
    writeScope,
    userId: 'user-1',
    grantVersion: 1,
  });
  const runtime = new CollabRuntime({
    worktreeManager: {
      async createResultWorkspace(input) {
        managerInput = input;
        return {
          ok: true,
          status: 'ready',
          workspace: {
            path: root,
            writeScope,
            executionFence,
          },
        };
      },
    },
  });
  const participant = {
    participantId: 'worker-a',
    adapterId: 'synthetic',
    role: 'worker',
    writeScope,
  };
  const node = {
    nodeId: 'node-a',
    participantId: participant.participantId,
    role: participant.role,
    nodeRevision: 1,
    grantVersion: 1,
    writeScope,
  };
  const run = {
    runId: 'run-result-portable-trusted-scope',
    controlRoot: root,
    mode: 'result',
    userId: 'user-1',
    grantVersion: 1,
    nodes: [node],
    constraints: constraintsFor(participant, 'result'),
  };
  try {
    const prepared = await runtime.prepareWorkspace({
      run,
      node,
      participant,
      turn: {
        turnId: 'turn-result-portable-trusted-scope',
        inputSnapshot: { dependencyVersions: [] },
      },
    });

    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.deepEqual(managerInput.writeScope, writeScope);
    assert.deepEqual(prepared.workspace.writeScope, writeScope);
    assert.deepEqual(prepared.executionFence.writeScope, writeScope);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('result_workspace_reuses_reordered_scopes_through_runtime', async () => {
  const fixture = await makeRuntimeRoot();
  const managerReceipt = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: fixture.root,
  });
  assert.equal(managerReceipt.ok, true, JSON.stringify(managerReceipt));
  const runtime = new CollabRuntime({
    worktreeManager: managerReceipt.manager,
  });
  const firstScope = ['src/**', 'docs/**'];
  const reorderedScope = ['docs/**', 'src/**'];
  const canonicalScope = ['docs/**', 'src/**'];
  const participant = {
    participantId: 'worker-a',
    adapterId: 'synthetic',
    role: 'worker',
    writeScope: firstScope,
  };
  const run = {
    runId: 'run-result-runtime-reordered-scope',
    controlRoot: fixture.root,
    mode: 'result',
    userId: 'user-1',
    grantVersion: 1,
    baseSha: fixture.head,
    gitInputs: [],
    nodes: [{
      nodeId: 'node-a',
      participantId: participant.participantId,
      role: participant.role,
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: firstScope,
    }],
    constraints: constraintsFor(participant, 'result'),
  };
  try {
    const capturedFirst = runtime.captureTrustedState({
      run,
      userId: 'user-1',
    });
    assert.equal(capturedFirst.ok, true, JSON.stringify(capturedFirst));
    const first = await runtime.prepareWorkspace({
      run,
      node: run.nodes[0],
      participant,
      turn: {
        turnId: 'turn-result-runtime-reordered-scope-first',
        inputSnapshot: { dependencyVersions: [] },
      },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(first.workspace.writeScope, canonicalScope);
    assert.deepEqual(first.executionFence.writeScope, canonicalScope);

    run.nodes[0].writeScope = reorderedScope;
    const capturedSecond = runtime.captureTrustedState({
      run,
      userId: 'user-1',
    });
    assert.equal(capturedSecond.ok, true, JSON.stringify(capturedSecond));
    const reused = await runtime.prepareWorkspace({
      run,
      node: {
        ...run.nodes[0],
        writeScope: reorderedScope,
      },
      participant: {
        ...participant,
        writeScope: reorderedScope,
      },
      turn: {
        turnId: 'turn-result-runtime-reordered-scope-second',
        inputSnapshot: { dependencyVersions: [] },
      },
    });
    assert.equal(reused.ok, true, JSON.stringify(reused));
    assert.equal(reused.reused, true);
    assert.deepEqual(reused.workspace.writeScope, canonicalScope);
    assert.deepEqual(reused.executionFence.writeScope, canonicalScope);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('result_mode_os_fence_uses_the_trusted_run_node_write_scope_on_macos', async (t) => {
  if (process.platform !== 'darwin' || !await pathExists('/usr/bin/sandbox-exec')) {
    t.skip('requires the macOS sandbox-exec branded factory');
    return;
  }
  const fixture = await makeRuntimeRoot();
  try {
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: ['src/**'],
    };
    const node = {
      nodeId: 'node-a',
      participantId: participant.participantId,
      role: participant.role,
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: ['src/**'],
    };
    const run = {
      runId: 'run-result-trusted-write-scope',
      controlRoot: fixture.root,
      mode: 'result',
      userId: 'user-1',
      grantVersion: 1,
      baseSha: fixture.head,
      gitInputs: [],
      nodes: [node],
      constraints: constraintsFor(participant, 'result'),
    };
    const runtime = new CollabRuntime({
      worktreeManager: createCollabWorktreeManager({
        controlRoot: fixture.root,
      }).manager,
    });
    runtime.captureTrustedState({
      run,
      userId: 'user-1',
    });

    const prepared = await runtime.prepareWorkspace({
      run,
      node,
      participant,
      turn: {
        turnId: 'turn-result-trusted-write-scope',
        inputSnapshot: { dependencyVersions: [] },
      },
    });

    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.deepEqual(prepared.workspace.writeScope, ['src/**']);
    assert.deepEqual(prepared.executionFence.writeScope, ['src/**']);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('result_mode_rejects_a_node_scope_that_differs_from_the_trusted_run_node', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-result-scope-')));
  let managerCalls = 0;
  const runtime = new CollabRuntime({
    worktreeManager: {
      async createResultWorkspace() {
        managerCalls += 1;
        return {
          ok: false,
          status: 'unexpected',
          code: 'unexpected_manager_call',
        };
      },
    },
  });
  const participant = {
    participantId: 'worker-a',
    adapterId: 'synthetic',
    role: 'worker',
    writeScope: ['**'],
  };
  const trustedNode = {
    nodeId: 'node-a',
    participantId: participant.participantId,
    role: participant.role,
    nodeRevision: 1,
    grantVersion: 1,
    writeScope: ['src/**'],
  };
  try {
    const prepared = await runtime.prepareWorkspace({
      run: {
        runId: 'run-result-self-declared-scope',
        controlRoot: root,
        mode: 'result',
        userId: 'user-1',
        grantVersion: 1,
        nodes: [trustedNode],
        constraints: constraintsFor(participant, 'result'),
      },
      node: {
        ...trustedNode,
        writeScope: ['docs/**'],
      },
      participant,
      turn: {
        turnId: 'turn-result-self-declared-scope',
        inputSnapshot: { dependencyVersions: [] },
      },
    });

    assert.equal(prepared.ok, false, JSON.stringify(prepared));
    assert.equal(prepared.code, 'write_scope_mismatch');
    assert.equal(managerCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('result_mode_requires_trusted_run_node_authorization_before_manager', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-result-authority-')));
  let managerCalls = 0;
  const runtime = new CollabRuntime({
    worktreeManager: {
      async createResultWorkspace() {
        managerCalls += 1;
        return {
          ok: false,
          status: 'unexpected',
          code: 'unexpected_manager_call',
        };
      },
    },
  });
  try {
    const prepared = await runtime.prepareWorkspace({
      run: {
        runId: 'run-result-missing-authority',
        controlRoot: root,
        mode: 'result',
        userId: 'user-1',
        grantVersion: 1,
      },
      node: {
        nodeId: 'node-a',
        participantId: 'worker-a',
        nodeRevision: 1,
        grantVersion: 1,
        writeScope: ['src/**'],
      },
      participant: {
        participantId: 'worker-a',
        adapterId: 'synthetic',
        role: 'worker',
      },
      turn: {
        turnId: 'turn-result-missing-authority',
        inputSnapshot: { dependencyVersions: [] },
      },
    });

    assert.equal(prepared.ok, false, JSON.stringify(prepared));
    assert.equal(prepared.code, 'workspace_authorization_unavailable');
    assert.equal(managerCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('result_workspace_manager_requires_an_explicit_write_scope', async () => {
  const fixture = await makeRuntimeRoot();
  const manager = createCollabWorktreeManager({
    controlRoot: fixture.root,
  }).manager;
  try {
    const prepared = await manager.createResultWorkspace({
      runId: 'run-result-explicit-scope-required',
      nodeId: 'node-a',
      baseSha: fixture.head,
    });

    assert.equal(prepared.ok, false, JSON.stringify(prepared));
    assert.equal(prepared.code, 'invalid_request');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

const assertRuntimeResumeRebindsLiveFence = async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-persisted-official-receipt',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const adapter = createOfficialCodexFixture({
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents()),
        stderr: '',
      }),
    });
    const officialContext = {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    };
    const opened = await runtime.openSession(adapter, officialContext);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    opened.session.officialRef = 'synthetic-official-session';
    const persistedSession = runtime.sessionRecord(opened.session);
    const resumed = await runtime.resumeSession(
      adapter,
      persistedSession,
      officialContext,
    );

    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.session.executionFence, prepared.executionFence);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test('runtime_resume_passes_verified_live_fence_to_persisted_adapter_session', async () => {
  await assertRuntimeResumeRebindsLiveFence();
});

test('runtime_resume_rebinds_a_core_registered_native_session_to_the_live_fence', async () => {
  await assertRuntimeResumeRebindsLiveFence();
});

test('runtime_resume_rebuilds_from_a_nested_claude_native_unavailable_code', async () => {
  const runtime = new CollabRuntime();
  const resumed = await runtime.resumeSession({
    adapterId: 'claude-code-permission-host',
    async resumeSession() {
      return {
        ok: false,
        status: 'capability_unavailable',
        result: {
          code: 'native_resume_unavailable',
        },
      };
    },
  }, {
    adapterId: 'claude-code-permission-host',
    participantId: 'claude-audit',
    role: 'reviewer',
    cwd: process.cwd(),
    officialRef: 'claude-session-daemon-restart',
  }, {
    runId: 'run-claude-native-unavailable',
    participantId: 'claude-audit',
    role: 'reviewer',
    cwd: process.cwd(),
    model: 'claude-fixture',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: null,
  });

  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.status, 'rebuild');
  assert.equal(resumed.evidence.result.code, 'native_resume_unavailable');
});

const assertRuntimeStartTurnUsesLiveFence = async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-context-custody-fence-binding',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const adapter = createOfficialCodexFixture({
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents({ accepted: true })),
        stderr: '',
      }),
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.session.executionFence, prepared.executionFence);

    const started = await runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      node: { nodeId: 'node-a' },
      turnId: 'turn-context-custody-fence-binding',
      turn: { attempt: 1 },
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.status, 'completed');
    assert.deepEqual(started.body, { accepted: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test('runtime_start_turn_reuses_open_context_fence_binding_for_context_custody', async () => {
  await assertRuntimeStartTurnUsesLiveFence();
});

test('runtime_start_turn_uses_a_core_registered_live_fence', async () => {
  await assertRuntimeStartTurnUsesLiveFence();
});

test('start_turn_does_not_confer_custody_on_an_adapter_fence_observation', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-start-turn-fence-observation',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const officialAdapter = createOfficialCodexFixture();
    const officialContext = {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(officialAdapter),
    };
    const opened = await runtime.openSession(officialAdapter, officialContext);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    let wrapCalls = 0;
    const wrapInvocation = prepared.executionFence.wrapInvocation;
    prepared.executionFence.wrapInvocation = (...args) => {
      wrapCalls += 1;
      return wrapInvocation(...args);
    };
    let startCalls = 0;
    let spawnCalls = 0;
    const untrustedAdapter = {
      adapterId: 'portable-fixture',
      async startTurn(session) {
        startCalls += 1;
        spawnCalls += 1;
        session.executionFence.wrapInvocation({
          binary: '/fixture/untrusted-provider',
          args: [],
        });
        return {
          ok: true,
          status: 'completed',
          turn: {
            adapterId: 'portable-fixture',
            participantId: context.participantId,
            turnId: 'turn-untrusted-start',
            attempt: 1,
          },
          result: {
            outcome: 'propose',
            body: { unauthorized: true },
          },
        };
      },
    };
    const forgedSession = {
      adapterId: 'portable-fixture',
      participantId: context.participantId,
      role: context.role,
      cwd: root,
    };
    const exactSessionResult = await runtime.startTurn(
      untrustedAdapter,
      opened.session,
      {
        runId: context.runId,
        participantId: context.participantId,
        node: { nodeId: 'node-a' },
        turnId: 'turn-untrusted-exact-session',
        turn: { attempt: 1 },
      },
    );
    const forgedSessionResult = await runtime.startTurn(
      untrustedAdapter,
      forgedSession,
      {
        runId: context.runId,
        participantId: context.participantId,
        node: { nodeId: 'node-a' },
        turnId: 'turn-untrusted-forged-session',
        turn: { attempt: 1 },
      },
    );

    for (const result of [exactSessionResult, forgedSessionResult]) {
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.code, 'session_fence_mismatch');
    }
    assert.equal(startCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(wrapCalls, 0);
    assert.equal(isTrustedCollabExecutionFence(prepared.executionFence), false);
    assert.equal(runtime.liveSessions.get(
      `${context.runId}\0${context.participantId}`,
    ), opened.session);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_start_turn_requires_an_own_allowed_operation', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-start-operation-allowlist',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const adapter = createOfficialCodexFixture();
    const facade = adapter.createRestrictedFacade(['openSession']);
    const authority = adapterAuthorityApi.registeredCollabAdapterAuthority(facade);
    const opened = await runtime.openSession(facade, {
      ...context,
      expectedAdapterAuthority: authority,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(authority.operations.includes('startTurn'), false);

    let inheritedGets = 0;
    let inheritedCalls = 0;
    Object.defineProperty(Object.prototype, 'startTurn', {
      configurable: true,
      get() {
        inheritedGets += 1;
        return async () => {
          inheritedCalls += 1;
          return { ok: true, status: 'completed' };
        };
      },
    });
    let rejected;
    try {
      rejected = await runtime.startTurn(facade, opened.session, {
        runId: context.runId,
        participantId: context.participantId,
        node: { nodeId: 'node-a' },
        turnId: 'turn-start-operation-allowlist',
        turn: { attempt: 1 },
      });
    } finally {
      delete Object.prototype.startTurn;
    }

    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'session_fence_mismatch');
    assert.equal(inheritedGets, 0);
    assert.equal(inheritedCalls, 0);
    assert.equal(runtime.liveSessions.get(
      `${context.runId}\0${context.participantId}`,
    ), opened.session);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_resume_rejects_a_persisted_fence_before_adapter_invocation', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-fence-')));
  const writeScope = ['src/**'];
  const persistedFence = portableExecutionFence({
    workspaceRoot: root,
    writeScope,
    userId: 'user-1',
    grantVersion: 1,
  }).toRecord();
  const persistedSession = {
    adapterId: 'portable-fixture',
    participantId: 'worker-a',
    role: 'worker',
    cwd: root,
    writeScope,
    userId: 'user-1',
    grantVersion: 1,
    executionFence: persistedFence,
  };
  let adapterCalls = 0;
  const adapter = {
    adapterId: 'portable-fixture',
    async resumeSession(session) {
      adapterCalls += 1;
      return session;
    },
  };
  try {
    const receipt = await new CollabRuntime().resumeSession(
      adapter,
      persistedSession,
      {
        runId: 'run-persisted-fence',
        participantId: 'worker-a',
        role: 'worker',
        cwd: root,
        writeScope,
        userId: 'user-1',
        grantVersion: 1,
        executionFence: null,
      },
    );

    assert.equal(receipt.ok, false, JSON.stringify(receipt));
    assert.equal(receipt.code, 'session_fence_mismatch');
    assert.equal(receipt.details?.requirement, 'executionFence');
    assert.equal(adapterCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('scheduler_binds_p4_receipts_to_a_p5_workspace_and_fixture_fence', async () => {
  const runId = 'run-runtime-success';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(successfulEvents()),
      stderr: '',
    }),
  });
  try {
    const { scheduler } = harness;

    const run = await scheduler.run(runId);
    const snapshot = await scheduler.status(runId);
    assert.equal(
      run.status,
      'completed',
      JSON.stringify({
        run,
        turns: snapshot.run.turns,
        results: snapshot.run.results,
      }),
    );
    const accepted = snapshot.run.results.find((result) => (
      result.nodeId === 'node-a' && result.status === 'accepted'
    ));
    assert.ok(accepted, JSON.stringify(snapshot.run.results));
    assert.deepEqual(accepted.body, { summary: 'adapter-bound result' });

    const turn = snapshot.run.turns.find((item) => item.turnId === accepted.turnId);
    assert.equal(turn.adapterStatus, 'completed');
    assert.equal(turn.sessionBinding.participantId, workerParticipant.participantId);
    assert.equal(turn.sessionBinding.cwd, turn.workspace.path);
    assert.equal(turn.executionFence.verified, true);
    assert.equal(turn.executionFence.fixtureOnly, true);
    assert.equal(
      path.dirname(path.dirname(turn.workspace.path)),
      path.join(harness.root, '.relay', 'collab', runId),
    );
    assert.equal(harness.invocations.length, 1);
    assert.equal(harness.invocations[0].cwd, turn.workspace.path);
  } finally {
    await harness.cleanup();
  }
});

test('worktree result and its peer message are delivered only after durable capture', async () => {
  const runId = 'run-runtime-capture-ordering';
  let releaseCapture;
  const captureRelease = new Promise((resolve) => {
    releaseCapture = resolve;
  });
  let observeCapture;
  const captureStarted = new Promise((resolve) => {
    observeCapture = resolve;
  });
  let commandError = null;
  let reviewInputs = null;
  let reviewArtifacts = null;
  let reviewArtifactInput = null;
  const harness = await setupRuntimeHarness({
    runId,
    mode: 'worktree',
    task: 'T088',
    withStartGrant: true,
    runtimeFactory: (options) => new class extends CollabRuntime {
      async prepareWorkspace(input) {
        if (input.node.nodeId === 'review') reviewArtifacts = structuredClone(input.acceptedArtifacts);
        return super.prepareWorkspace(input);
      }

      async startTurn(adapter, session, input, runtimeOptions) {
        if (input.node.nodeId === 'review') {
          reviewInputs = structuredClone(input.authorizedInputs);
          reviewArtifactInput = structuredClone(runtimeOptions?.artifactInput ?? null);
        }
        return super.startTurn(adapter, session, input, runtimeOptions);
      }
    }(options),
    runCommand: async (invocation) => {
      if (path.basename(invocation.cwd) === 'review') {
        return { exitCode: 0, signal: null, stdout: jsonl(successfulEvents({ reviewed: true })), stderr: '' };
      }
      try {
        const sourceDir = path.join(invocation.cwd, 'src');
        await mkdir(sourceDir, { recursive: true });
        await writeFile(path.join(sourceDir, 'captured.txt'), 'durable result\n');
      } catch (error) {
        commandError = error;
        throw error;
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents({
          result: { summary: 'durable worktree result' },
          relayMessage: { to: 'initiator-1', body: 'The review artifact is ready' },
        })),
        stderr: '',
      };
    },
  });
  try {
    const updated = planRequest(harness.root, runId, workerParticipant);
    updated.expectedPlanRevision = 1;
    updated.requestId = `${runId}-assigned`;
    updated.nodes[0].title = 'Write the fixture artifact';
    updated.nodes[0].acceptance = 'The artifact is ready for review';
    updated.nodes.push({
      nodeId: 'review',
      participantId: workerParticipant.participantId,
      title: 'Review the fixture artifact',
      acceptance: 'Report a review without changes',
      dependsOn: ['node-a'],
      writeScope: [],
    });
    assert.equal((await harness.scheduler.plan(updated)).status, 'completed');

    const realCapture = harness.manager.captureTurnOutput.bind(harness.manager);
    harness.manager.captureTurnOutput = async (input) => {
      observeCapture();
      await captureRelease;
      return realCapture(input);
    };

    const running = harness.scheduler.run(runId);
    const observed = await Promise.race([
      captureStarted.then(() => ({ captureObserved: true, earlyResult: null })),
      running.then(
        (earlyResult) => ({ captureObserved: false, earlyResult }),
        (error) => ({ captureObserved: false, earlyResult: { error: error.message } }),
      ),
    ]);
    const { captureObserved } = observed;
    let earlyResult = null;
    if (!captureObserved) {
      releaseCapture();
      earlyResult = observed.earlyResult;
    }
    assert.equal(
      captureObserved,
      true,
      `scheduler did not invoke durable capture: ${JSON.stringify({
        earlyResult,
        invocations: harness.invocations,
        commandError: commandError ? {
          message: commandError.message,
          code: commandError.code,
          stack: commandError.stack,
        } : null,
      })}`,
    );

    const pending = await harness.scheduler.status(runId);
    assert.equal(
      pending.run.results.some((result) => result.status === 'accepted'),
      false,
      JSON.stringify(pending.run.results),
    );
    const pendingInbox = await harness.scheduler.inbox({
      root: harness.root,
      action: 'inbox',
      runId,
      recipient: 'initiator-1',
      limit: 10,
    });
    assert.deepEqual(pendingInbox.details.items, []);

    releaseCapture();
    const completed = await running;
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    const snapshot = await harness.scheduler.status(runId);
    const accepted = snapshot.run.results.find((result) => result.status === 'accepted');
    assert.ok(accepted, JSON.stringify(snapshot.run.results));
    assert.deepEqual(accepted.body, { summary: 'durable worktree result' });
    const peerMessage = snapshot.run.messages.find((item) => item.kind === 'message');
    assert.equal(peerMessage?.recipient, 'initiator-1');
    assert.equal(peerMessage?.sentFromTurn, accepted.turnId);
    assert.match(accepted.artifactId, /^artifact-[0-9a-f]{24}$/);
    const artifactState = JSON.parse(await readFile(
      path.join(harness.root, '.relay', 'collab', runId, 'artifacts.json'),
      'utf8',
    ));
    const artifact = artifactState.artifacts.find(
      (item) => item.artifactId === accepted.artifactId,
    );
    assert.ok(artifact, JSON.stringify(artifactState.artifacts));
    assert.equal(artifact.turnId, accepted.turnId);
    assert.deepEqual(accepted.artifactIds, [accepted.artifactId]);
    assert.equal(accepted.artifactDigest, artifact.sha256);
    assert.equal(artifact.ref.resultId, accepted.resultId);
    assert.equal(artifact.ref.baseSha, harness.head);
    assert.equal(artifact.ref.executionRoot, harness.executionRoot);
    assert.equal(artifact.ref.executionBranch, harness.executionBranch);
    assert.match(artifact.ref.resultDigest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(reviewInputs.results[0].artifact, {
      artifactId: accepted.artifactId,
      digest: accepted.artifactDigest,
      turnId: accepted.turnId,
    });
    assert.deepEqual(reviewArtifacts, [{
      nodeId: accepted.nodeId,
      nodeRevision: accepted.nodeRevision,
      resultId: accepted.resultId,
      artifactId: accepted.artifactId,
      artifactDigest: accepted.artifactDigest,
    }]);
    const reviewInputRoot = path.join(
      harness.root,
      '.relay',
      'collab',
      runId,
      'inputs',
      'review',
    );
    assert.deepEqual(reviewArtifactInput, {
      root: reviewInputRoot,
      manifestPath: path.join(reviewInputRoot, '.artifacts.json'),
    });
    const review = snapshot.run.turns.find((item) => item.nodeId === 'review');
    assert.deepEqual(review.inputSnapshot.dependencyVersions[0].artifact, reviewInputs.results[0].artifact);
  } finally {
    releaseCapture();
    await harness.cleanup();
  }
});

test('runtime exposes the accepted upstream delta manifest in the successor prompt', async (t) => {
  const runId = 'run-runtime-accepted-tree-input';
  const harness = await setupRuntimeHarness({
    runId,
    mode: 'worktree',
    task: 'T088',
    withStartGrant: true,
    runCommand: async (invocation) => {
      const source = path.join(invocation.cwd, 'src');
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, 'upstream.txt'), 'upstream fixture\n');
      return { exitCode: 0, signal: null, stdout: jsonl(successfulEvents()), stderr: '' };
    },
  });
  t.after(harness.cleanup);
  const completed = await harness.scheduler.run(runId);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const { run } = await harness.scheduler.status(runId);
  const accepted = run.results.find((result) => result.status === 'accepted');
  assert.ok(accepted);
  const { artifactId, artifactDigest } = accepted;
  const upstreamVersion = {
    nodeId: accepted.nodeId,
    nodeRevision: accepted.nodeRevision,
    resultId: accepted.resultId,
    artifact: {
      artifactId,
      digest: artifactDigest,
      turnId: accepted.turnId,
    },
  };
  const readOnlyVersion = {
    nodeId: 'review-node',
    nodeRevision: 1,
    resultId: 'result-readonly',
    artifact: null,
  };
  const participant = { ...workerParticipant, participantId: 'worker-b' };
  const node = {
    nodeId: 'node-b',
    participantId: participant.participantId,
    role: 'worker',
    dependsOn: [upstreamVersion.nodeId, readOnlyVersion.nodeId],
    inputRefs: [],
    writeScope: ['src/**'],
  };
  const turn = {
    turnId: 'turn-b',
    inputSnapshot: { dependencyVersions: [upstreamVersion, readOnlyVersion] },
  };
  const runtime = new CollabRuntime({ worktreeManager: harness.manager });
  const request = {
    run,
    node,
    participant,
    turn,
    acceptedArtifacts: [{ ...upstreamVersion, artifactId, artifactDigest }],
  };
  const foreign = await runtime.prepareWorkspace({
    ...request,
    acceptedArtifacts: [{ ...request.acceptedArtifacts[0], nodeId: 'foreign-node' }],
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, 'artifact_input_mismatch');
  const missing = await runtime.prepareWorkspace({
    ...request,
    acceptedArtifacts: [],
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'artifact_input_mismatch');
  const readOnlyInjected = await runtime.prepareWorkspace({
    ...request,
    acceptedArtifacts: [{ ...readOnlyVersion, artifactId, artifactDigest }],
  });
  assert.equal(readOnlyInjected.ok, false);
  assert.equal(readOnlyInjected.code, 'artifact_input_mismatch');
  const mismatchedArtifact = await runtime.prepareWorkspace({
    ...request,
    acceptedArtifacts: [{
      ...request.acceptedArtifacts[0],
      artifactId: `artifact-${'0'.repeat(24)}`,
    }],
  });
  assert.equal(mismatchedArtifact.ok, false);
  assert.equal(mismatchedArtifact.code, 'artifact_input_mismatch');
  const mismatchedDigest = await runtime.prepareWorkspace({
    ...request,
    acceptedArtifacts: [{
      ...request.acceptedArtifacts[0],
      artifactDigest: `sha256:${'0'.repeat(64)}`,
    }],
  });
  assert.equal(mismatchedDigest.ok, false);
  assert.equal(mismatchedDigest.code, 'artifact_input_mismatch');
  const prepared = await runtime.prepareWorkspace(request);
  assert.equal(prepared.ok, true, prepared.message);
  const inputRoot = path.join(harness.root, '.relay', 'collab', runId, 'inputs', 'node-b');
  const manifestPath = path.join(inputRoot, '.artifacts.json');
  assert.deepEqual(prepared.artifactInput, { root: inputRoot, manifestPath });
  let envelope;
  const adapter = createOfficialClaudeFixture({
    runCommand: async (invocation) => {
      const payload = invocation.args.find((argument) => (
        String(argument).includes('<relay_collab_data encoding="base64">')
      ));
      const encoded = payload
        .split('<relay_collab_data encoding="base64">')[1]
        .split('</relay_collab_data>')[0]
        .trim();
      envelope = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      return { exitCode: 0, signal: null, stdout: jsonl(successfulEvents()), stderr: '' };
    },
  });
  const opened = await runtime.openSession(adapter, runtime.sessionContext({
    run,
    node,
    participant,
    workspace: prepared.workspace,
    executionFence: prepared.executionFence,
    adapterAuthority:
      adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
  }));
  assert.equal(opened.ok, true, opened.message);
  const messages = [{ sender: 'operator', body: 'Use the upstream result.' }];
  const result = await runtime.startTurn(adapter, opened.session, {
    runId,
    node,
    participantId: participant.participantId,
    turnId: turn.turnId,
    messages,
  }, { artifactInput: prepared.artifactInput });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(messages, [{ sender: 'operator', body: 'Use the upstream result.' }]);
  assert.deepEqual(envelope.messages[0], messages[0]);
  assert.ok(envelope.messages[1].body.includes(manifestPath));
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.deepEqual(manifest.artifacts[0].files, [{ path: 'src/upstream.txt', mode: '100644' }]);
  assert.equal(
    await readFile(path.join(inputRoot, artifactId, 'src/upstream.txt'), 'utf8'),
    'upstream fixture\n',
  );
});

test('a read-only worktree node can report its review without producing a writer artifact', async () => {
  const runId = 'run-runtime-read-only-review';
  const harness = await setupRuntimeHarness({
    runId,
    mode: 'worktree',
    task: 'T088',
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(successfulEvents({ review: 'approved' })),
      stderr: '',
    }),
  });
  try {
    const updated = planRequest(harness.root, runId, workerParticipant);
    updated.expectedPlanRevision = 1;
    updated.requestId = `${runId}-readonly`;
    updated.nodes[0].writeScope = [];
    assert.equal((await harness.scheduler.plan(updated)).status, 'completed');
    await harness.scheduler.run(runId);
    const { run } = (await harness.store.recover(runId)).state;
    const result = run.results.find((item) => item.status === 'accepted');
    assert.deepEqual(result?.body, { review: 'approved' });
    assert.equal(result.artifactId, undefined);
    assert.deepEqual(run.turns[0].executionFence.writeScope, []);
  } finally {
    await harness.cleanup();
  }
});

test('runtime_passes_the_current_mode_and_task_to_the_approval_store_factory', async () => {
  const runId = 'run-runtime-approval-store-binding';
  let captured = null;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    task: 'T088',
    runtimeFactory: ({ worktreeManager, now }) => new CollabRuntime({
      worktreeManager,
      now,
      async approvalStoreFactory(options) {
        captured = options;
        return {
          ok: true,
          status: 'ready',
          store: {
            adapterId: options.adapterId,
            getApproval() {
              return null;
            },
            async consumePermissionApproval() {
              return { ok: false, code: 'not_used' };
            },
          },
        };
      },
    }),
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(successfulEvents({ summary: 'worktree approval binding' })),
      stderr: '',
    }),
  });
  try {
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.ok(captured);
    assert.equal(captured.adapterId, workerParticipant.adapterId);
    assert.equal(captured.mode, 'result');
    assert.equal(captured.task, 'T088');
    assert.equal(captured.startGrant.generation, harness.startGrant.generation);
  } finally {
    await harness.cleanup();
  }
});

test('plan_rejects_a_participant_without_a_bound_adapter_before_creating_execution_state', async () => {
  const runId = 'run-runtime-plan-missing-adapter';
  const harness = await setupRuntimeHarness({
    runId,
    adapters: {},
    planShouldComplete: false,
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  try {
    assert.equal(harness.planned.status, 'rejected', JSON.stringify(harness.planned));
    assert.equal(harness.planned.code, 'capability_unsupported');
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.planRevision, 0);
    assert.equal(snapshot.run.nodes.length, 0);
    assert.equal(snapshot.run.turns.length, 0);
    assert.equal(
      await pathExists(path.join(harness.root, '.relay', 'collab', runId, 'results')),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

test('plan_rejects_an_unverified_adapter_capability_before_creating_execution_state', async () => {
  const runId = 'run-runtime-plan-unverified-adapter';
  const unverified = createSyntheticAdapter({
    profile: {
      status: 'ready',
      verified: false,
      models: ['fixture-model'],
    },
  });
  const harness = await setupRuntimeHarness({
    runId,
    adapters: { synthetic: unverified },
    planShouldComplete: false,
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  try {
    assert.equal(harness.planned.status, 'rejected', JSON.stringify(harness.planned));
    assert.equal(harness.planned.code, 'capability_unsupported');
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.planRevision, 0);
    assert.equal(snapshot.run.nodes.length, 0);
    assert.equal(snapshot.run.turns.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('plan_rejects_an_ambiguous_adapter_id_profile_for_a_generic_participant', async () => {
  const runId = 'run-runtime-plan-ambiguous-adapter';
  const first = createOfficialClaudeFixture({
    adapterOptions: {
      profile: {
        status: 'ready',
        verified: true,
        version: '2.1.325',
        evidenceRef: 'fixture://official-claude-profile-a',
        models: ['fixture-model-a'],
        catalogEvidenceRef: 'fixture://official-claude-catalog-a',
        modelEfforts: { 'fixture-model-a': ['low'] },
        defaultModel: 'fixture-model-a',
        defaultEffort: 'low',
        effectiveConfigurations: [{
          model: 'fixture-model-a',
          effort: 'low',
          evidenceRef: 'fixture://official-claude-configuration-a',
        }],
      },
    },
  });
  const second = createOfficialClaudeFixture({
    adapterOptions: {
      profile: {
        status: 'ready',
        verified: true,
        version: '2.1.325',
        evidenceRef: 'fixture://official-claude-profile-b',
        models: ['fixture-model-b'],
        catalogEvidenceRef: 'fixture://official-claude-catalog-b',
        modelEfforts: { 'fixture-model-b': ['low'] },
        defaultModel: 'fixture-model-b',
        defaultEffort: 'low',
        effectiveConfigurations: [{
          model: 'fixture-model-b',
          effort: 'low',
          evidenceRef: 'fixture://official-claude-configuration-b',
        }],
      },
    },
  });
  const harness = await setupRuntimeHarness({
    runId,
    adapters: {
      'profile-a': first,
      'profile-b': second,
    },
    planShouldComplete: false,
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  try {
    assert.equal(harness.planned.status, 'rejected', JSON.stringify(harness.planned));
    assert.equal(harness.planned.code, 'capability_unsupported');
    assert.match(harness.planned.error?.message || '', /ambiguous/i);
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.planRevision, 0);
    assert.equal(snapshot.run.nodes.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('plan_rejects_a_verified_capability_profile_for_a_different_adapter_id', async () => {
  const runId = 'run-runtime-plan-mismatched-capability-adapter';
  const base = createSyntheticAdapter();
  const mismatched = {
    ...base,
    getCapability() {
      return {
        ...base.getCapability(),
        adapterId: 'another-adapter',
      };
    },
  };
  const harness = await setupRuntimeHarness({
    runId,
    adapters: { synthetic: mismatched },
    planShouldComplete: false,
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  try {
    assert.equal(harness.planned.status, 'rejected', JSON.stringify(harness.planned));
    assert.equal(harness.planned.code, 'capability_unsupported');
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.planRevision, 0);
    assert.equal(snapshot.run.nodes.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('plan_prefers_a_participant_specific_adapter_over_shared_adapter_id_profiles', async () => {
  const runId = 'run-runtime-plan-participant-specific-adapter';
  const baseSpecific = createOfficialClaudeFixture();
  const specific = baseSpecific;
  const other = createOfficialClaudeFixture();
  const harness = await setupRuntimeHarness({
    runId,
    adapters: {
      [workerParticipant.participantId]: specific,
      'other-profile': other,
    },
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  try {
    assert.equal(harness.planned.status, 'completed', JSON.stringify(harness.planned));
  } finally {
    await harness.cleanup();
  }
});

test('dispatch_revalidates_a_missing_adapter_before_dispatch_intent_or_workspace_effect', async () => {
  const runId = 'run-runtime-dispatch-missing-adapter';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  try {
    harness.scheduler.adapters[workerParticipant.participantId] = null;
    harness.scheduler.adapters[workerParticipant.adapterId] = null;
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'capability_unsupported');
    assert.match(result.blocked.message, /adapter/i);
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.turns.length, 0);
    assert.equal(snapshot.run.scheduler?.dispatchIntents?.length || 0, 0);
    assert.equal(harness.invocations.length, 0);
    assert.equal(
      await pathExists(path.join(harness.root, '.relay', 'collab', runId, 'results')),
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

test('dispatch_revalidates_capability_before_dispatch_intent_or_workspace_effect', async () => {
  const runId = 'run-runtime-dispatch-unverified-adapter';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => {
      throw new Error('adapter must not run');
    },
  });
  const unverified = createSyntheticAdapter({
    profile: {
      status: 'ready',
      verified: false,
      models: ['fixture-model'],
    },
  });
  try {
    harness.scheduler.adapters[workerParticipant.participantId] = unverified;
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'capability_unsupported');
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.turns.length, 0);
    assert.equal(snapshot.run.scheduler?.dispatchIntents?.length || 0, 0);
    assert.equal(harness.invocations.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test('p4_success_without_a_current_result_fails_with_the_adapter_reason', async () => {
  const runId = 'run-runtime-missing-result';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-missing' },
        { type: 'turn.completed' },
      ]),
      stderr: '',
    }),
  });
  try {
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'node_failed');
    assert.match(result.blocked.message, /without a current-turn result/i);

    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.results.length, 0);
    assert.equal(snapshot.run.turns[0].status, 'failed');
    assert.equal(snapshot.run.turns[0].failure.code, 'missing_result');
    assert.match(snapshot.run.turns[0].failure.message, /without a current-turn result/i);
  } finally {
    await harness.cleanup();
  }
});

test('p4_structured_failure_is_persisted_as_failure_not_a_proposed_result', async () => {
  const runId = 'run-runtime-failure';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-failure' },
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'fail',
            code: 'provider_quota_exhausted',
            message: 'provider quota is exhausted',
          }),
        },
        { type: 'turn.completed' },
      ]),
      stderr: '',
    }),
  });
  try {
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.match(result.blocked.message, /provider quota is exhausted/i);
    assert.equal(result.blocked.failureCode, 'provider_quota_exhausted');

    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.results.length, 0);
    assert.equal(snapshot.run.turns[0].status, 'failed');
    assert.equal(snapshot.run.turns[0].failure.code, 'provider_quota_exhausted');
    assert.equal(snapshot.run.turns[0].failure.message, 'provider quota is exhausted');
  } finally {
    await harness.cleanup();
  }

  // A business object inside an explicit proposal is not the tool envelope.
  const business = { isError: true, example: 'a recorded tool error' };
  const proposed = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0, signal: null, stderr: '',
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-example' },
        { type: 'result', subtype: 'success', result: JSON.stringify({ outcome: 'propose', body: business }) },
        { type: 'turn.completed' },
      ]),
    }),
  });
  try {
    await proposed.scheduler.run(runId);
    assert.deepEqual((await proposed.scheduler.status(runId)).run.results[0]?.body, business);
  } finally {
    await proposed.cleanup();
  }

  // A successful wrapper exit cannot turn a JSON-RPC tool error into a result.
  const failed = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0, signal: null, stderr: '',
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-error' },
        { type: 'result', subtype: 'success', result: JSON.stringify({
          jsonrpc: '2.0', id: 3, result: { isError: true, content: [] },
        }) },
        { type: 'turn.completed' },
      ]),
    }),
  });
  try {
    const result = await failed.scheduler.run(runId);
    assert.equal(result.blocked?.failureCode, 'mcp_tool_error');
    assert.equal((await failed.scheduler.status(runId)).run.results.length, 0);
  } finally {
    await failed.cleanup();
  }
});

test('runtime_rejects_an_official_provider_failure_as_an_empty_result', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-provider-failure-')));
  const adapter = createOfficialClaudeFixture({
    runCommand: async () => ({
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr: 'no providers configured',
    }),
  });
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-negative-receipt',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const result = await runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      node: { nodeId: 'node-a' },
      turnId: 'turn-negative-receipt',
      turn: { attempt: 1 },
    });
    assert.equal(result.kind, 'failure', JSON.stringify(result));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'capability_unavailable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_rejects_adapter_turn_session_binding_mismatches', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-turn-binding-')));
  try {
    for (const label of ['session', 'capability']) {
      let opened;
      const adapter = createOfficialClaudeFixture({
        runCommand: async () => {
          if (label === 'session') {
            opened.session.relaySessionId = 'relay-session-old';
          } else {
            opened.session.capabilityBinding.configurationDigest =
              'configuration-old';
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: jsonl(successfulEvents(
              { mustNotBeAccepted: true },
              'official-session-current',
            )),
            stderr: '',
          };
        },
      });
      const {
        runtime,
        prepared,
        context,
      } = await preparePortableExecutionFence({
        root,
        runId: `run-turn-binding-${label}`,
      });
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      opened = await runtime.openSession(adapter, {
        ...context,
        expectedAdapterAuthority:
          adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const result = await runtime.startTurn(adapter, opened.session, {
        runId: context.runId,
        participantId: context.participantId,
        node: { nodeId: 'node-a' },
        turnId: 'turn-current',
        turn: { attempt: 2 },
      });
      assert.equal(result.kind, 'failure', `${label}: ${JSON.stringify(result)}`);
      assert.equal(
        result.code,
        'adapter_turn_mismatch',
        `${label}: ${JSON.stringify(result)}`,
      );
      assert.equal(runtime.liveTurns.size, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_normalizes_official_reply_envelopes_without_losing_business_bodies', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-reply-envelope-')));
  const results = [
    {
      outcome: 'propose',
      body: { controllerBody: true },
      waitingOn: [],
    },
    {
      body: { preserved: true },
    },
    {
      text: '{"greeting":"hello"}',
      stopReason: 'end_turn',
    },
    {
      text: 'plain business answer',
      stopReason: 'end_turn',
    },
    {
      summary: {
        outcome: 'propose',
        body: { claudeBody: true },
      },
      permissionDenials: [{ tool_name: 'Read' }],
      raw: { type: 'result' },
    },
  ];
  let command = 0;
  const adapter = createOfficialClaudeFixture({
    runCommand: async () => {
      const result = results[command];
      command += 1;
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl([
          {
            type: 'session.started',
            session_id: 'official-session-reply-envelope',
          },
          {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify(result),
          },
          { type: 'turn.completed' },
        ]),
        stderr: '',
      };
    },
  });
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-reply-envelope',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const runTurn = (suffix) => runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      node: { nodeId: 'node-a' },
      turnId: `turn-reply-envelope-${suffix}`,
      turn: { attempt: 1 },
    });

    const explicit = await runTurn('explicit');
    assert.equal(explicit.outcome, 'propose', JSON.stringify(explicit));
    assert.deepEqual(explicit.body, { controllerBody: true });

    const managedBody = await runTurn('managed');
    assert.deepEqual(managedBody.body, { preserved: true });

    const arbitraryJson = await runTurn('arbitrary-json');
    assert.deepEqual(arbitraryJson.body, {
      text: '{"greeting":"hello"}',
      stopReason: 'end_turn',
    });

    const textBusiness = await runTurn('text');
    assert.deepEqual(textBusiness.body, {
      text: 'plain business answer',
      stopReason: 'end_turn',
    });

    const claudeWrapped = await runTurn('claude-wrapped');
    assert.equal(claudeWrapped.outcome, 'propose', JSON.stringify(claudeWrapped));
    assert.deepEqual(claudeWrapped.body, results[4]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('normalized_reply_body_reaches_dependent_authorized_inputs', async () => {
  const runId = 'run-reply-dependent-body';
  const fixture = await makeRuntimeRoot();
  const participantA = {
    participantId: 'worker-a',
    adapterId: 'claude-code',
    role: 'worker',
    writeScope: [],
  };
  const participantB = {
    participantId: 'worker-b',
    adapterId: 'claude-code',
    role: 'reviewer',
    writeScope: [],
  };
  const constraints = {
    version: 1,
    participants: [participantA, participantB],
    dependencies: [],
    allowedModes: ['result'],
    returnTo: 'managed',
    acceptance: 'fixture acceptance',
  };
  const store = new CollabStore({ controlRoot: fixture.root });
  const managerReceipt = await createSyntheticFencedCollabWorktreeManager({
    controlRoot: fixture.root,
  });
  assert.equal(managerReceipt.ok, true, managerReceipt.message);
  const runCalls = new Map();
  const adapter = (adapterId, body) => createOfficialClaudeFixture({
    runCommand: async ({ args }) => {
      runCalls.set(adapterId, (runCalls.get(adapterId) || 0) + 1);
      if (adapterId === 'receipt-b') {
        const prompt = args.find((argument) => (
          String(argument).includes('<relay_collab_data encoding=')
        ));
        const match = prompt.match(
          /<relay_collab_data encoding="(json|base64)">\n([\s\S]*?)\n<\/relay_collab_data>/,
        );
        assert.ok(match, prompt);
        const payload = match[1] === 'base64'
          ? Buffer.from(match[2], 'base64').toString('utf8')
          : match[2];
        const envelope = JSON.parse(payload);
        dependentResults = structuredClone(envelope.results);
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents(body, `${adapterId}-official-session`)),
        stderr: '',
      };
    },
  });
  let dependentResults = null;
  const adapters = {
    'worker-a': adapter('receipt-a', { greeting: 'hello' }),
    'worker-b': adapter('receipt-b', { reviewed: true }),
  };
  try {
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: fixture.root,
        mode: 'result',
        initiatorId: 'initiator-1',
        initiator: { id: 'initiator-1', kind: 'initiator' },
        baseSha: fixture.head,
        grantVersion: 1,
        planRevision: 0,
        currentCandidateId: null,
        constraints,
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      sequence: 0,
      acceptedCommands: {},
      cancelled: false,
    });
    const scheduler = new CollabScheduler({
      store,
      adapters,
      worktreeManager: managerReceipt.manager,
    });
    const planned = await scheduler.plan({
      root: fixture.root,
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants: [participantA, participantB],
      nodes: [
        {
          nodeId: 'node-a',
          participantId: 'worker-a',
          role: 'worker',
          nodeRevision: 1,
          grantVersion: 1,
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        },
        {
          nodeId: 'node-b',
          participantId: 'worker-b',
          role: 'reviewer',
          title: 'Review the upstream greeting',
          acceptance: 'Receive the normalized greeting body',
          nodeRevision: 1,
          grantVersion: 1,
          dependsOn: ['node-a'],
          inputRefs: [],
          writeScope: [],
        },
      ],
      requestId: 'plan-dependent-reply-body',
    });
    assert.equal(planned.status, 'completed', JSON.stringify(planned));
    const completed = await scheduler.run(runId);
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.deepEqual(
      Object.fromEntries(runCalls),
      { 'receipt-a': 1, 'receipt-b': 1 },
    );
    assert.deepEqual(dependentResults?.[0]?.body, { greeting: 'hello' });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('runtime_requires_actual_probe_or_cancel_evidence_before_termination', () => {
  const runtime = new CollabRuntime();
  for (const method of ['normalizeProbe', 'normalizeCancel']) {
    const bare = runtime[method]({
      ok: true,
      status: 'terminated',
      callRef: 'call-bare-status',
    });
    assert.equal(bare.status, 'unknown', `${method}: ${JSON.stringify(bare)}`);

    const bareNonReceipt = runtime[method]({
      status: 'terminated',
      callRef: 'call-bare-non-receipt',
    });
    assert.equal(
      bareNonReceipt.status,
      'unknown',
      `${method}: ${JSON.stringify(bareNonReceipt)}`,
    );

    const exited = runtime[method]({
      ok: true,
      status: 'terminated',
      turn: {
        turnId: 'turn-current',
        callRef: 'call-current',
      },
      termination: {
        exited: true,
        signal: 'SIGTERM',
      },
    });
    assert.equal(exited.status, 'terminated', `${method}: ${JSON.stringify(exited)}`);
    assert.equal(exited.termination.exited, true);

    const exitedNonReceipt = runtime[method]({
      status: 'terminated',
      termination: {
        exited: true,
        signal: 'SIGTERM',
      },
    });
    assert.equal(
      exitedNonReceipt.status,
      'terminated',
      `${method}: ${JSON.stringify(exitedNonReceipt)}`,
    );

    const isolated = runtime[method]({
      ok: true,
      status: 'isolated',
      isolationEvidence: {
        workspaceRemoved: true,
        processExited: true,
      },
    });
    assert.equal(isolated.status, 'isolated', `${method}: ${JSON.stringify(isolated)}`);

    const bareIsolation = runtime[method]({
      ok: true,
      status: 'isolated',
      callRef: 'call-without-isolation-evidence',
    });
    assert.equal(
      bareIsolation.status,
      'unknown',
      `${method}: ${JSON.stringify(bareIsolation)}`,
    );
  }
});

test('probe_turn_rejects_wrong_call_or_turn_even_with_exit_evidence', async () => {
  const runtime = new CollabRuntime();
  const receipts = [
    {
      ok: true,
      status: 'terminated',
      callRef: 'call-wrong',
      evidence: {
        turnId: 'turn-current',
        terminalStatus: 'completed',
      },
      termination: { exited: true },
    },
    {
      ok: true,
      status: 'terminated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-other',
        terminalStatus: 'completed',
      },
      termination: { exited: true },
    },
    {
      ok: true,
      status: 'terminated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-current',
        terminalStatus: 'completed',
      },
      termination: { exited: true },
    },
  ];
  const adapter = {
    adapterId: 'a',
    async probeTurn() {
      return receipts.shift();
    },
  };
  const turn = {
    turnId: 'turn-current',
    callRef: 'call-current',
  };
  const context = {
    runId: 'run-runtime-probe-binding',
    participantId: 'worker-a',
  };

  const wrongCall = await runtime.probeTurn(adapter, turn, context);
  assert.equal(wrongCall.status, 'unknown', JSON.stringify(wrongCall));
  const wrongTurn = await runtime.probeTurn(adapter, turn, context);
  assert.equal(wrongTurn.status, 'unknown', JSON.stringify(wrongTurn));
  const exact = await runtime.probeTurn(adapter, turn, context);
  assert.equal(exact.status, 'terminated', JSON.stringify(exact));
  assert.equal(exact.callRef, 'call-current');
  assert.equal(exact.evidence.turnId, 'turn-current');
});

test('cancel_turn_falls_back_to_probe_with_the_exact_live_call_ref', async () => {
  const runtime = new CollabRuntime();
  const context = {
    runId: 'run-runtime-cancel-probe-fallback',
    participantId: 'worker-a',
  };
  runtime.liveSessions.set(`${context.runId}\0${context.participantId}`, {
    activeTurn: {
      adapterId: 'a',
      turnId: 'turn-current',
      callRef: 'call-current',
      status: 'running',
    },
  });
  const observed = [];
  const adapter = {
    adapterId: 'a',
    async cancelTurn(turn) {
      observed.push(['cancel', turn.turnId, turn.callRef]);
      return {
        ok: false,
        status: 'effect_unknown',
        code: 'effect_unknown',
        message: 'live cancellation transport is unavailable',
        callRef: turn.callRef,
      };
    },
    async probeTurn(callRef) {
      observed.push(['probe', callRef]);
      return {
        ok: true,
        status: 'terminated',
        callRef,
        evidence: {
          turnId: 'turn-current',
          terminalStatus: 'completed',
        },
        termination: { exited: true },
      };
    },
  };

  const cancelled = await runtime.cancelTurn(adapter, {
    turnId: 'turn-current',
    callRef: null,
  }, context);
  assert.equal(cancelled.status, 'terminated', JSON.stringify(cancelled));
  assert.equal(cancelled.callRef, 'call-current');
  assert.deepEqual(observed, [
    ['cancel', 'turn-current', 'call-current'],
    ['probe', 'call-current'],
  ]);
});

test('probe_and_cancel_require_trusted_terminal_or_isolation_evidence', async () => {
  const context = {
    runId: 'run-runtime-trusted-terminal-evidence',
    participantId: 'worker-a',
  };
  const turn = {
    turnId: 'turn-current',
    callRef: 'call-current',
  };
  const receipts = [
    {
      ok: true,
      status: 'terminated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-current',
        note: 'looks terminal',
      },
    },
    {
      ok: true,
      status: 'terminated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-current',
        terminalStatus: 'interrupted',
      },
    },
    {
      ok: true,
      status: 'terminated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-current',
        terminalStatus: 'not-a-real-terminal-status',
      },
    },
    {
      ok: true,
      status: 'isolated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-current',
        terminalStatus: 'completed',
      },
    },
    {
      ok: true,
      status: 'isolated',
      callRef: 'call-current',
      evidence: {
        turnId: 'turn-current',
        terminalStatus: 'completed',
      },
      isolationEvidence: {
        processTreeExited: true,
        approvalPathsClosed: true,
      },
    },
  ];
  const adapter = {
    adapterId: 'a',
    async probeTurn() {
      return receipts.shift();
    },
  };
  const runtime = new CollabRuntime();
  const unproven = await runtime.probeTurn(adapter, turn, context);
  assert.equal(unproven.status, 'unknown', JSON.stringify(unproven));
  const interrupted = await runtime.probeTurn(adapter, turn, context);
  assert.equal(interrupted.status, 'terminated', JSON.stringify(interrupted));
  const invalidTerminal = await runtime.probeTurn(adapter, turn, context);
  assert.equal(invalidTerminal.status, 'unknown', JSON.stringify(invalidTerminal));
  const unisolated = await runtime.probeTurn(adapter, turn, context);
  assert.equal(unisolated.status, 'unknown', JSON.stringify(unisolated));
  const isolated = await runtime.probeTurn(adapter, turn, context);
  assert.equal(isolated.status, 'isolated', JSON.stringify(isolated));

  const liveRuntime = new CollabRuntime();
  const liveTurn = {
    adapterId: 'a',
    turnId: 'turn-live',
    callRef: 'call-live',
    status: 'cancelled',
  };
  liveRuntime.liveSessions.set(`${context.runId}\0${context.participantId}`, {
    activeTurn: liveTurn,
  });
  const statusOnly = await liveRuntime.probeTurn({
    adapterId: 'a',
  }, {
    turnId: 'turn-live',
    callRef: 'call-live',
  }, context);
  assert.equal(statusOnly.status, 'unknown', JSON.stringify(statusOnly));
  liveTurn.processEvidence = {
    exited: true,
    signal: 'SIGTERM',
  };
  const exited = await liveRuntime.probeTurn({
    adapterId: 'a',
  }, {
    turnId: 'turn-live',
    callRef: 'call-live',
  }, context);
  assert.equal(exited.status, 'terminated', JSON.stringify(exited));
  assert.equal(exited.termination.exited, true);

  const throwRuntime = new CollabRuntime();
  throwRuntime.liveSessions.set(`${context.runId}\0${context.participantId}`, {
    activeTurn: {
      adapterId: 'a',
      turnId: 'turn-throw',
      callRef: 'call-throw',
      status: 'running',
    },
  });
  const thrown = await throwRuntime.cancelTurn({
    adapterId: 'a',
    async cancelTurn() {
      throw Object.assign(new Error('forged thrown terminal'), {
        status: 'terminated',
        termination: { exited: true },
      });
    },
    async probeTurn(callRef) {
      return {
        ok: false,
        status: 'unknown',
        callRef,
        evidence: {
          turnId: 'turn-throw',
          terminalStatus: 'running',
        },
      };
    },
  }, {
    turnId: 'turn-throw',
    callRef: null,
  }, context);
  assert.equal(thrown.status, 'unknown', JSON.stringify(thrown));
});

test('persisted_call_ref_wins_over_a_live_turn_that_has_no_ref', async () => {
  const context = {
    runId: 'run-runtime-persisted-call-ref',
    participantId: 'worker-a',
  };
  const turn = {
    turnId: 'turn-persisted',
    callRef: 'call-persisted',
  };
  const runtime = new CollabRuntime();
  runtime.liveSessions.set(`${context.runId}\0${context.participantId}`, {
    activeTurn: {
      adapterId: 'a',
      turnId: 'turn-persisted',
      status: 'running',
    },
  });
  const probed = [];
  const adapter = {
    adapterId: 'a',
    async probeTurn(callRef) {
      probed.push(callRef);
      return {
        ok: true,
        status: 'terminated',
        callRef,
        evidence: {
          turnId: 'turn-persisted',
          terminalStatus: 'end_turn',
        },
      };
    },
  };
  const result = await runtime.probeTurn(adapter, turn, context);
  assert.equal(result.status, 'terminated', JSON.stringify(result));
  assert.deepEqual(probed, ['call-persisted']);

  const conflicting = new CollabRuntime();
  conflicting.liveSessions.set(`${context.runId}\0${context.participantId}`, {
    activeTurn: {
      adapterId: 'a',
      turnId: 'turn-persisted',
      callRef: 'call-other',
      status: 'running',
    },
  });
  const rejected = await conflicting.probeTurn(adapter, turn, context);
  assert.equal(rejected.status, 'unknown', JSON.stringify(rejected));
  assert.deepEqual(probed, ['call-persisted']);
});

test('permission_continuation_rejects_missing_termination_stale_results_and_wrong_order', async () => {
  const runId = 'run-permission-evidence-boundary';
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pendingSnapshot = await harness.scheduler.status(runId);
    const approval = Object.values(pendingSnapshot.run.pendingApprovals || {})[0];
    const turn = pendingSnapshot.run.turns[0];
    assert.ok(approval);

    const resultEvent = (turnId = turn.turnId) => ({
      turnId,
      type: 'result',
      data: {
        text: JSON.stringify({
          outcome: 'propose',
          body: { accepted: true },
        }),
      },
    });
    const terminationEvent = (turnId = turn.turnId) => ({
      turnId,
      type: 'termination',
      data: {
        completed: true,
        reason: 'turn.completed',
      },
    });

    for (const [label, response] of [
      ['missing termination', {
        ok: true,
        status: 'resumed',
        events: [resultEvent()],
      }],
      ['foreign result', {
        ok: true,
        status: 'resumed',
        events: [resultEvent('turn-foreign'), terminationEvent()],
        termination: { completed: true, reason: 'turn.completed' },
      }],
      ['foreign result payload', {
        ok: true,
        status: 'resumed',
        events: [
          {
            ...resultEvent(),
            data: {
              ...resultEvent().data,
              turnId: 'turn-foreign-payload',
            },
          },
          terminationEvent(),
        ],
        termination: { completed: true, reason: 'turn.completed' },
      }],
      ['result after termination', {
        ok: true,
        status: 'resumed',
        events: [terminationEvent(), resultEvent()],
        termination: { completed: true, reason: 'turn.completed' },
      }],
    ]) {
      const live = harness.scheduler.runtime.pendingPermissions.get(
        `${runId}\0${approval.officialRequestId}`,
      );
      assert.ok(live);
      live.adapter = {
        adapterId: harness.adapter.adapterId,
        async respondPermission() {
          return response;
        },
      };
      const allowed = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'allow',
        requestId: `authorize-${label.replaceAll(' ', '-')}`,
      }, { identity: user });
      const expectedStatus = label.startsWith('foreign result')
        ? 'rejected'
        : 'effect_unknown';
      assert.equal(allowed.status, expectedStatus, `${label}: ${JSON.stringify(allowed)}`);
      const after = await harness.scheduler.status(runId);
      assert.equal(after.run.results.length, 0, label);
      if (expectedStatus === 'rejected') {
        assert.equal(after.run.turns[0].status, 'permission_required', label);
      } else {
        assert.equal(after.run.turns[0].status, 'effect_unknown', label);
      }
      const current = after.run.pendingApprovals[approval.approvalId];
      assert.equal(
        current.status,
        expectedStatus === 'rejected' ? 'pending' : 'effect_unknown',
        label,
      );
      await harness.store.transact(runId, {}, (state) => {
        const currentRun = state.run;
        const currentTurn = currentRun.turns[0];
        const currentNode = currentRun.nodes[0];
        const currentPending = currentRun.pendingApprovals[approval.approvalId];
        currentPending.status = 'pending';
        currentPending.decision = null;
        currentPending.usedAt = null;
        currentPending.authorizationStatus = null;
        currentTurn.status = 'permission_required';
        currentTurn.permissionStatus = 'pending';
        currentTurn.unknownReason = null;
        currentNode.status = 'permission_required';
        currentNode.wait = {
          turnId: currentTurn.turnId,
          attempt: currentTurn.attempt,
          waitingOn: ['user'],
          since: new Date().toISOString(),
        };
        currentRun.status = 'blocked';
        currentRun.blocked = {
          code: 'permission_required',
          message: 'exact user approval is required',
          waitingOn: ['user'],
          continueCondition: 'authorize the exact official request',
          since: new Date().toISOString(),
        };
        delete currentRun.scheduler.authorizationIntents[approval.approvalId];
        currentRun.scheduler.blocked = structuredClone(currentRun.blocked);
        return { state, events: [{ type: 'permission_fixture_reset', label }] };
      });
    }
  } finally {
    await harness.cleanup();
  }
});

test('permission_continuation_rejects_foreign_turn_in_nested_text_result', async () => {
  const runId = 'run-permission-nested-text-boundary';
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pendingSnapshot = await harness.scheduler.status(runId);
    const approval = Object.values(pendingSnapshot.run.pendingApprovals || {})[0];
    const turn = pendingSnapshot.run.turns[0];
    assert.ok(approval);
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.ok(live);
    live.adapter = {
      adapterId: harness.adapter.adapterId,
      async respondPermission() {
        return {
          ok: true,
          status: 'resumed',
          events: [
            {
              turnId: turn.turnId,
              type: 'result',
              data: {
                text: JSON.stringify({
                  outcome: 'propose',
                  body: { acceptedFromLiveText: true },
                  turnId: 'turn-from-another-session',
                }),
              },
            },
            {
              turnId: turn.turnId,
              type: 'termination',
              data: { completed: true },
            },
          ],
          termination: { completed: true },
        };
      },
    };

    const allowed = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-nested-text-foreign-turn',
    }, { identity: user });
    assert.equal(allowed.status, 'rejected', JSON.stringify(allowed));
    assert.equal(allowed.code, 'stale_turn', JSON.stringify(allowed));
    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'permission_required');
    assert.equal(
      after.run.pendingApprovals[approval.approvalId].status,
      'pending',
    );
  } finally {
    await harness.cleanup();
  }
});

test('p4_wait_releases_the_turn_without_accepting_a_result', async () => {
  const runId = 'run-runtime-wait';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-wait' },
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'wait',
            waitingOn: ['worker-b'],
          }),
        },
        { type: 'turn.completed' },
      ]),
      stderr: '',
    }),
  });
  try {
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'waiting', JSON.stringify(result));
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.results.length, 0);
    assert.equal(snapshot.run.turns[0].status, 'waiting');
    assert.deepEqual(snapshot.run.turns[0].waitingOn, ['worker-b']);
    assert.equal(snapshot.run.scheduler.executionSlots['worker-a'], undefined);
  } finally {
    await harness.cleanup();
  }
});

test('p4_wait_then_mailbox_reply_resumes_the_same_official_session', async () => {
  const runId = 'run-runtime-native-resume';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async (_invocation, call) => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(call === 1
        ? [
            { type: 'session.started', session_id: 'official-session-resume' },
            {
              type: 'result',
              subtype: 'success',
              result: JSON.stringify({
                outcome: 'wait',
                waitingOn: ['initiator-1'],
              }),
            },
            { type: 'turn.completed' },
          ]
        : successfulEvents(
            { summary: 'native same-session reply' },
            'official-session-resume',
          )),
      stderr: '',
    }),
  });
  try {
    const waiting = await harness.scheduler.run(runId);
    assert.equal(waiting.status, 'waiting', JSON.stringify(waiting));
    const sent = await harness.scheduler.send({
      root: harness.root,
      action: 'send',
      runId,
      to: workerParticipant.participantId,
      body: 'explicit mailbox evidence',
      requestId: 'send-native-resume',
    });
    assert.equal(sent.status, 'completed', JSON.stringify(sent));

    const completed = await harness.scheduler.run(runId);
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(harness.invocations.length, 2);
    assert.equal(harness.invocations[1].args.includes('--resume'), true);
    assert.equal(
      harness.invocations[1].args.includes('official-session-resume'),
      true,
    );
    const prompt = harness.invocations[1].args.find((argument) => (
      String(argument).includes('<relay_collab_data encoding="base64">')
    ));
    const encoded = prompt
      .split('<relay_collab_data encoding="base64">')[1]
      .split('</relay_collab_data>')[0]
      .trim();
    const envelope = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    assert.equal(envelope.turnId, 'turn-node-a-r1-a2');
    assert.deepEqual(envelope.messages.map((message) => message.body), [
      'explicit mailbox evidence',
    ]);
    const snapshot = await harness.scheduler.status(runId);
    const resumedTurn = snapshot.run.turns.find((turn) => turn.attempt === 2);
    assert.equal(resumedTurn.sessionMode, 'resume');
    assert.equal(resumedTurn.historyMode, 'native');
  } finally {
    await harness.cleanup();
  }
});

test('permission_request_without_a_durable_trusted_grant_fails_closed', async () => {
  const runId = 'run-runtime-permission-untrusted';
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
  });
  try {
    const result = await harness.scheduler.run(runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'permission_binding_unavailable');
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(snapshot.run.results.length, 0);
    assert.equal(snapshot.run.turns[0].status, 'permission_required');
    assert.equal(snapshot.run.turns[0].permissionStatus, 'unverifiable');
    assert.equal(harness.invocations.length, 1);
  } finally {
    await harness.cleanup();
  }
});

for (const verifyMismatch of [false, true]) {
  test(verifyMismatch
    ? 'permission continuation rejects a capture whose verified digest differs'
    : 'permission continuation captures worktree output before publishing messages and results', async () => {
    const runId = verifyMismatch ? 'run-authorize-capture-mismatch' : 'run-authorize-capture';
    let providerCalls = 0;
    let captureCalls = 0;
    let verifyCalls = 0;
    let reportCapture;
    const captureStarted = new Promise((resolve) => { reportCapture = resolve; });
    let releaseCapture;
    const captureReleased = new Promise((resolve) => { releaseCapture = resolve; });
    let authorization;
    const harness = await setupRuntimeHarness({
      runId,
      mode: 'worktree',
      task: 'T088',
      withStartGrant: true,
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl(permissionEvents(Date.now() + 30_000)),
        stderr: '',
      }),
      permissionResponder: async () => {
        providerCalls += 1;
        const workspace = harness.invocations[0].cwd;
        await mkdir(path.join(workspace, 'src'), { recursive: true });
        await writeFile(path.join(workspace, 'src', 'permission-result.txt'), 'approved fixture output\n');
        return {
          ok: true,
          events: successfulEvents({
            result: { summary: 'captured after approval' },
            relayMessage: { to: 'initiator-1', body: 'approved output ready' },
          }).slice(1),
        };
      },
    });
    try {
      const updated = planRequest(harness.root, runId, workerParticipant);
      updated.expectedPlanRevision = 1;
      updated.requestId = `${runId}-assign`;
      updated.nodes[0].title = 'Write the approved artifact';
      updated.nodes[0].acceptance = 'Register the approved output tree';
      assert.equal((await harness.scheduler.plan(updated)).status, 'completed');
      assert.equal((await harness.scheduler.send({
        root: harness.root,
        action: 'send',
        runId,
        to: workerParticipant.participantId,
        body: 'Use this pinned input',
        requestId: `${runId}-input`,
      })).status, 'completed');

      const pending = await harness.scheduler.run(runId);
      assert.equal(pending.blocked.code, 'permission_required');
      const before = (await harness.store.recover(runId)).state.run;
      const [approval] = Object.values(before.pendingApprovals);
      const [turn] = before.turns;
      const [inputId] = turn.inputSnapshot.messageIds;
      assert.ok(inputId);

      const capture = harness.manager.captureTurnOutput.bind(harness.manager);
      harness.manager.captureTurnOutput = async (input) => {
        captureCalls += 1;
        reportCapture();
        await captureReleased;
        const captured = await capture(input);
        return captured.ok && !verifyMismatch
          ? { ...captured, artifact: { ...captured.artifact, nodeId: 'unverified-capture-metadata' } }
          : captured;
      };
      const verify = harness.manager.verifyArtifact.bind(harness.manager);
      harness.manager.verifyArtifact = async (input) => {
        verifyCalls += 1;
        const verified = await verify(input);
        return verifyMismatch ? { ...verified, actual: `sha256:${'0'.repeat(64)}` } : verified;
      };

      const request = {
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'allow',
        requestId: `${runId}-allow`,
      };
      const identity = { kind: 'user', id: 'user-1', authenticated: true };
      authorization = harness.scheduler.authorize(request, { identity });
      assert.equal(await Promise.race([
        captureStarted.then(() => true), authorization.then(() => false),
      ]), true, 'authorize returned without starting durable capture');
      const capturing = (await harness.store.recover(runId)).state.run;
      assert.equal(capturing.turns[0].status, 'capturing');
      assert.equal(capturing.results[0].status, 'capturing');
      assert.equal(capturing.messages.length, 1);
      assert.equal(capturing.messages[0].processedByTurn, null);
      assert.equal(capturing.scheduler.authorizationIntents[approval.approvalId].status, 'completed');
      const committed = capturing.scheduler.authorizationIntents[approval.approvalId].receipt;
      assert.equal(committed?.status, 'completed');
      assert.equal(committed.details.continuationStatus, 'pending');
      assert.equal(committed.details.artifactId, null);
      const restarted = new CollabScheduler({
        store: new CollabStore({ controlRoot: harness.root }),
        adapters: { [workerParticipant.participantId]: harness.adapter },
      });
      assert.deepEqual(await restarted.authorize(request, { identity }), committed);

      releaseCapture();
      const receipt = await authorization;
      assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
      assert.deepEqual(await harness.scheduler.authorize(request, { identity }), receipt);
      assert.equal(providerCalls, 1);
      assert.equal(captureCalls, 1);
      assert.equal(verifyCalls, 1);
      assert.equal(harness.invocations.length, 1);

      const after = (await harness.store.recover(runId)).state.run;
      const [result] = after.results;
      if (verifyMismatch) {
        assert.equal(after.blocked.code, 'capture_failed');
        assert.equal(after.blocked.failureCode, 'artifact_hash_mismatch');
        assert.equal(result.status, 'failed');
        assert.equal(after.messages.length, 1);
        assert.equal(after.messages[0].processedByTurn, null);
      } else {
        assert.equal(result.status, 'accepted');
        assert.equal(result.turnId, approval.turnId);
        assert.equal(receipt.details.resultId, result.resultId);
        assert.deepEqual(result.inputSnapshot, turn.inputSnapshot);
        assert.deepEqual(result.body, { summary: 'captured after approval' });
        assert.match(result.artifactId, /^artifact-[0-9a-f]{24}$/);
        assert.equal(after.messages.find((message) => message.messageId === inputId).processedByTurn, turn.turnId);
        assert.equal(after.messages.find((message) => message.body === 'approved output ready').sentFromTurn,
          turn.turnId);
        assert.equal(after.messages.find((message) => message.kind === 'turn_result').resultId, result.resultId);
        const verified = await verify({ runId, artifactId: result.artifactId });
        assert.equal(result.artifactDigest, verified.actual);
        assert.equal(verified.artifact.nodeId, turn.nodeId);
      }
    } finally {
      releaseCapture();
      await authorization?.catch(() => {});
      await harness.cleanup();
    }
  });
}

test('managed_authorization_survives_interruption_before_initiator_action', async () => {
  const runId = 'run-managed-authorize-interrupted';
  let dispatches = 0;
  const harness = await setupRuntimeHarness({
    runId, withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0, signal: null, stdout: jsonl(permissionEvents(Date.now() + 30_000)), stderr: '',
    }),
    permissionResponder: async () => {
      dispatches += 1;
      return {
        ok: true,
        events: successfulEvents({
          action: null,
          processedMessageIds: [],
        }).slice(1),
      };
    },
  });
  try {
    await harness.scheduler.run(runId);
    const { run } = await harness.scheduler.status(runId);
    const [approval] = Object.values(run.pendingApprovals);
    await harness.store.transact(runId, {}, (state) => {
      const turn = state.run.turns[0];
      turn.purpose = 'initiator';
      turn.inputSnapshot = {
        ...(turn.inputSnapshot || {}),
        planRevision: state.run.planRevision,
        messageIds: Array.isArray(turn.inputSnapshot?.messageIds)
          ? turn.inputSnapshot.messageIds
          : [],
        resultIds: Array.isArray(turn.inputSnapshot?.resultIds)
          ? turn.inputSnapshot.resultIds
          : [],
        candidate: turn.inputSnapshot?.candidate || null,
      };
      state.run.managedInitiator = {
        participant: {
          participantId: 'control-managed',
          adapterId: workerParticipant.adapterId,
          role: 'initiator',
        },
        node: {
          nodeId: 'control-managed',
          participantId: 'control-managed',
          role: 'initiator',
          status: 'running',
          nodeRevision: 1,
          grantVersion: 1,
          writeScope: [],
        },
      };
      return { state };
    });
    const request = {
      root: harness.root, action: 'authorize', runId, approvalId: approval.approvalId,
      decision: 'allow', requestId: 'managed-authorize-once',
    };
    const identity = { kind: 'user', id: 'user-1', authenticated: true };
    const transact = harness.store.transact.bind(harness.store);
    harness.store.transact = async (id, options, updater) => {
      let consuming = false;
      const result = await transact(id, options, async (...args) => {
        const mutation = await updater(...args);
        consuming = mutation.events?.some((event) => event.type === 'permission_authorized');
        return mutation;
      });
      if (consuming) throw new Error('interrupted after consumption');
      return result;
    };
    await assert.rejects(harness.scheduler.authorize(request, { identity }), /interrupted after consumption/);
    const restarted = new CollabScheduler({
      store: harness.store,
      adapters: { [workerParticipant.participantId]: harness.adapter },
      runtime: harness.scheduler.runtime,
    });
    const receipt = await restarted.authorize(request, { identity });
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal(receipt.details.continuationStatus, undefined);
    assert.deepEqual(receipt.details.managedInitiator, {
      action: null,
      receipt: null,
    });
    const after = (await harness.store.recover(runId)).state.run;
    assert.equal(after.turns[0].status, 'completed');
    assert.equal(after.managedInitiator.node.status, 'waiting');
    assert.deepEqual(await restarted.authorize(request, { identity }), receipt);
    const conflict = await restarted.authorize({ ...request, decision: 'deny' }, { identity });
    assert.equal(conflict.code, 'idempotency_conflict');
    assert.equal(dispatches, 1);
  } finally {
    await harness.cleanup();
  }
});

test('worktree_authorization_retry_completes_interrupted_capture', async () => {
  const runId = 'run-worktree-authorize-interrupted-capture';
  let providerCalls = 0;
  let captureCalls = 0;
  const harness = await setupRuntimeHarness({
    runId,
    mode: 'worktree',
    task: 'T088',
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => {
      providerCalls += 1;
      const workspace = harness.invocations[0].cwd;
      await mkdir(path.join(workspace, 'src'), { recursive: true });
      await writeFile(
        path.join(workspace, 'src', 'interrupted-capture.txt'),
        'capture resumed from the durable approval\n',
      );
      return {
        ok: true,
        events: successfulEvents({
          summary: 'resumed worktree capture',
        }).slice(1),
      };
    },
  });
  const identity = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = (await harness.store.recover(runId)).state.run;
    const [approval] = Object.values(pending.pendingApprovals);
    const request = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-interrupted-capture',
    };
    const transact = harness.store.transact.bind(harness.store);
    let interrupted = false;
    harness.store.transact = async (id, options, updater) => {
      let consuming = false;
      const result = await transact(id, options, async (...args) => {
        const mutation = await updater(...args);
        consuming = mutation.events?.some(
          (event) => event.type === 'permission_authorized',
        );
        return mutation;
      });
      if (consuming && !interrupted) {
        interrupted = true;
        throw new Error('interrupted before durable capture continuation');
      }
      return result;
    };
    await assert.rejects(
      harness.scheduler.authorize(request, { identity }),
      /interrupted before durable capture continuation/,
    );
    harness.store.transact = transact;

    const interruptedState = (await harness.store.recover(runId)).state.run;
    const intent = interruptedState.scheduler.authorizationIntents[
      approval.approvalId
    ];
    assert.equal(intent.status, 'completed');
    assert.equal(intent.receipt.details.continuationStatus, 'pending');
    assert.equal(interruptedState.results.length, 0);
    assert.equal(interruptedState.turns[0].status, 'active');

    const capture = harness.manager.captureTurnOutput.bind(harness.manager);
    harness.manager.captureTurnOutput = async (input) => {
      captureCalls += 1;
      return capture(input);
    };
    const restarted = new CollabScheduler({
      store: harness.store,
      adapters: harness.scheduler.adapters,
      runtime: harness.scheduler.runtime,
      worktreeManager: harness.manager,
    });
    const receipt = await restarted.authorize(request, { identity });
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal(receipt.details.continuationStatus, undefined);
    assert.equal(receipt.details.capture.ok, true);
    assert.match(receipt.details.artifactId, /^artifact-[0-9a-f]{24}$/);
    assert.equal(providerCalls, 1);
    assert.equal(captureCalls, 1);
    assert.deepEqual(await restarted.authorize(request, { identity }), receipt);

    const completed = (await harness.store.recover(runId)).state.run;
    assert.equal(completed.results[0].status, 'accepted');
    assert.equal(completed.results[0].artifactId, receipt.details.artifactId);
    assert.equal(completed.turns[0].status, 'completed');
    assert.equal(completed.nodes[0].status, 'completed');
    assert.equal(completed.blocked, null);
  } finally {
    await harness.cleanup();
  }
});

test('worktree_authorization_retry_resumes_staged_capture', async () => {
  const runId = 'run-worktree-authorize-staged-crash';
  let providerCalls = 0;
  const harness = await setupRuntimeHarness({
    runId,
    mode: 'worktree',
    task: 'T088',
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => {
      providerCalls += 1;
      const workspace = harness.invocations[0].cwd;
      await mkdir(path.join(workspace, 'src'), { recursive: true });
      await writeFile(
        path.join(workspace, 'src', 'staged-capture.txt'),
        'capture resumed after an interrupted transport\n',
      );
      return {
        ok: true,
        events: successfulEvents({
          summary: 'resumed staged capture',
        }).slice(1),
      };
    },
  });
  const identity = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = (await harness.store.recover(runId)).state.run;
    const [approval] = Object.values(pending.pendingApprovals);
    const request = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-staged-capture-crash',
    };
    const capture = harness.manager.captureTurnOutput.bind(harness.manager);
    let captureCalls = 0;
    harness.manager.captureTurnOutput = async (input) => {
      captureCalls += 1;
      if (captureCalls === 1) throw new Error('capture transport interrupted');
      return capture(input);
    };
    await assert.rejects(
      harness.scheduler.authorize(request, { identity }),
      /capture transport interrupted/,
    );
    const staged = (await harness.store.recover(runId)).state.run;
    assert.equal(staged.turns[0].status, 'capturing');
    assert.equal(staged.results[0].status, 'capturing');
    assert.equal(staged.scheduler.authorizationIntents[approval.approvalId]
      .receipt.details.continuationStatus, 'pending');
    assert.equal(staged.scheduler.authorizationIntents[approval.approvalId]
      .deferredContinuation.claim, null);

    const restarted = new CollabScheduler({
      store: harness.store,
      adapters: harness.scheduler.adapters,
      runtime: harness.scheduler.runtime,
      worktreeManager: harness.manager,
    });
    const receipt = await restarted.authorize(request, { identity });
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal(receipt.details.continuationStatus, undefined);
    assert.equal(receipt.details.capture.ok, true);
    assert.equal(providerCalls, 1);
    assert.equal(captureCalls, 2);

    const completed = (await harness.store.recover(runId)).state.run;
    assert.equal(completed.results[0].status, 'accepted');
    assert.equal(completed.results[0].artifactId, receipt.details.artifactId);
    assert.equal(completed.turns[0].status, 'completed');
    assert.equal(completed.nodes[0].status, 'completed');
  } finally {
    await harness.cleanup();
  }
});

test('runtime_permission_bindings_are_scoped_by_session_for_colliding_provider_ids', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-runtime-session-permissions-')));
  const runId = 'run-runtime-session-permission-collision';
  const expiresAt = Date.now() + 30_000;
  try {
    const prepared = await preparePortableExecutionFence({ root, runId });
    const runtime = prepared.runtime;
    let invocation = 0;
    const adapter = createOfficialClaudeFixture({
      runCommand: async () => {
        invocation += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl([
            {
              type: 'session.started',
              session_id: `official-collision-${invocation}`,
            },
            {
              type: 'permission.request',
              request_id: 'shared-provider-request',
              action: {
                kind: 'file_read',
                path: `src/collision-${invocation}.txt`,
              },
              expiresAt,
            },
          ]),
          stderr: '',
        };
      },
      permissionResponder: async () => ({
        ok: true,
        events: [{ type: 'turn.completed' }],
      }),
    });
    const adapterAuthority =
      adapterAuthorityApi.registeredCollabAdapterAuthority(adapter);
    const participants = ['worker-a', 'worker-b'].map((participantId) => ({
      participantId,
      adapterId: 'claude-code',
      role: 'worker',
      name: participantId,
      writeScope: ['src/**'],
    }));
    const nodes = participants.map((participant, index) => ({
      nodeId: `node-collision-${index}`,
      participantId: participant.participantId,
      role: participant.role,
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: [...participant.writeScope],
    }));
    const constraints = {
      version: 1,
      participants,
      dependencies: [],
      allowedModes: ['result'],
      returnTo: 'managed',
      acceptance: 'runtime fixture acceptance',
    };
    const run = {
      runId,
      controlRoot: root,
      mode: 'result',
      task: null,
      userId: 'user-1',
      grantVersion: 1,
      nodes,
      constraints,
      turns: [],
      pendingApprovals: {},
      approvals: {},
    };
    const captured = runtime.captureTrustedState({
      run,
      userId: 'user-1',
      startGrant: {
        userId: 'user-1',
        initiatorId: 'initiator-1',
        controlRoot: root,
        constraintsDigest: collabConstraintsDigest(constraints),
        constraints,
        expiresAt,
        generation: 1,
      },
    });
    assert.equal(captured.ok, true, JSON.stringify(captured));

    const started = [];
    for (const [index, participant] of participants.entries()) {
      const opened = await runtime.openSession(adapter, {
        ...prepared.context,
        participantId: participant.participantId,
        expectedAdapterAuthority: adapterAuthority,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const turn = await runtime.startTurn(adapter, opened.session, {
        runId,
        participantId: participant.participantId,
        node: { nodeId: nodes[index].nodeId },
        turnId: `turn-collision-${index}`,
        turn: { attempt: 1 },
        messages: [{
          messageId: `message-collision-${index}`,
          sender: participant.participantId,
          body: 'request permission with a reused provider id',
        }],
        inputRefs: [],
      });
      assert.equal(turn.kind, 'permission_required', JSON.stringify(turn));
      started.push({ participant, node: nodes[index], opened, turn });
    }
    assert.equal(runtime.pendingPermissions.size, 2);

    const approvals = [];
    for (const [index, entry] of started.entries()) {
      const nativeTurn = {
        ...entry.turn.evidence.turn,
        nodeRevision: 1,
      };
      const created = await runtime.createPermissionApprovals({
        run,
        node: entry.node,
        turn: nativeTurn,
        participant: entry.participant,
        session: entry.opened.session,
        executionFence: prepared.executionFence,
        permissionRequests: entry.turn.permissionRequests,
      });
      assert.equal(
        created.ok,
        true,
        `participant ${index}: ${JSON.stringify(created)}`,
      );
      assert.equal(created.approvals.length, 1);
      approvals.push(created.approvals[0]);
    }

    for (const [index, approval] of approvals.entries()) {
      const authorized = await runtime.authorizePendingApproval({
        run,
        pendingApproval: approval,
        identity: { kind: 'user', id: 'user-1', authenticated: true },
        decision: 'deny',
        requestId: `authorize-collision-${index}`,
      });
      assert.equal(
        authorized.ok,
        true,
        `participant ${index}: ${JSON.stringify(authorized)}`,
      );
      assert.equal(authorized.status, 'denied', JSON.stringify(authorized));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('late_official_authorization_cannot_reopen_cancelled_node', async () => {
  const runId = 'run-late-authorization-after-cancel';
  const harness = await setupRuntimeHarness({
    runId, withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0, signal: null, stdout: jsonl(permissionEvents(Date.now() + 30_000)), stderr: '',
    }),
  });
  const identity = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const { run } = await harness.scheduler.status(runId);
    const [approval] = Object.values(run.pendingApprovals);
    const { approvalId, officialRequestId, nodeId, turnId } = approval;
    const live = harness.scheduler.runtime.pendingPermissions.get(
      runId + '\0' + officialRequestId,
    );
    live.adapter = {
      adapterId: harness.adapter.adapterId,
      async respondPermission() {
        return { ok: false, status: 'effect_unknown', code: 'effect_unknown', message: 'lost' };
      },
    };
    const request = {
      root: harness.root, action: 'authorize', runId, approvalId,
      decision: 'allow', requestId: 'late-authorization',
    };
    assert.equal((await harness.scheduler.authorize(request, { identity })).status, 'effect_unknown');
    harness.scheduler.runtime.cancelTurn = async (adapter, turn) => ({
      ok: true, status: 'terminated', callRef: turn.callRef,
      termination: { exited: true, terminalStatus: 'terminated', reason: 'cancel' },
      evidence: { turnId, terminalStatus: 'terminated', processIdentifier: 'fixture' },
    });
    const cancel = await harness.scheduler.cancel(runId, { nodeId, requestId: 'cancel-node' });
    assert.equal(cancel.status, 'completed', JSON.stringify(cancel));
    const before = (await harness.store.recover(runId)).state.run;
    assert.equal(before.turns[0].status, 'cancelled');
    live.officialTurn.events.push(
      { seq: 40, turnId, type: 'authorization_ack', data: {
        officialRequestId, approvalId, runId, nodeId, turnId,
        sessionId: live.officialTurn.officialRef, participantId: approval.participantId,
        decision: 'allow', actionDigest: approval.actionDigest,
        providerActionDigest: approval.providerActionDigest,
        grantVersion: approval.grantVersion, expiresAt: approval.expiresAt,
      } },
      { seq: 41, turnId, type: 'result', data: { outcome: 'propose', body: {} } },
      { seq: 42, turnId, type: 'termination', data: { completed: true } },
    );
    const retry = await harness.scheduler.authorize(request, { identity });
    assert.equal(retry.code, 'permission_recovery_mismatch', JSON.stringify(retry));
    const after = (await harness.store.recover(runId)).state.run;
    assert.equal(after.status, before.status);
    assert.equal(after.turns[0].status, 'cancelled');
    assert.equal(after.nodes[0].status, 'cancelled');
    assert.deepEqual(after.pendingApprovals[approvalId], before.pendingApprovals[approvalId]);
    assert.equal(after.approvals?.[approvalId], undefined);
    assert.deepEqual(after.results, before.results);
  } finally {
    await harness.cleanup();
  }
});

test('official_permission_request_binds_exact_user_turn_action_and_is_consumed_once', async () => {
  const runId = 'run-runtime-permission';
  const expiresAt = Date.now() + 30_000;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(expiresAt)),
      stderr: '',
    }),
    permissionResponder: async () => ({
      ok: true,
      events: [
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'propose',
            body: { summary: 'approved continuation' },
          }),
        },
        { type: 'turn.completed' },
      ],
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    const fake = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: 'approval-forged',
      decision: 'allow',
      requestId: 'authorize-forged',
    }, { identity: user });
    assert.equal(fake.status, 'rejected', JSON.stringify(fake));
    const before = await harness.scheduler.status(runId);
    assert.equal(before.run.approvals?.['approval-forged'], undefined);

    const requested = await harness.scheduler.run(runId);
    assert.equal(requested.status, 'blocked', JSON.stringify(requested));
    assert.equal(requested.blocked.code, 'permission_required');
    const pending = await harness.scheduler.status(runId);
    const approvals = Object.values(pending.run.pendingApprovals || {});
    assert.equal(approvals.length, 1);
    const approval = approvals[0];
    assert.equal(approval.runId, runId);
    assert.equal(approval.nodeId, 'node-a');
    assert.equal(approval.turnId, pending.run.turns[0].turnId);
    assert.equal(approval.userId, 'user-1');
    assert.equal(approval.grantVersion, 1);
    assert.equal(approval.officialRequestId, 'official-request-1');
    assert.equal(approval.expiresAt, expiresAt);
    assert.deepEqual(approval.action, {
      kind: 'file_write',
      path: 'src/permission-result.txt',
      contentSha256: `sha256:${'c'.repeat(64)}`,
    });

    const wrongUser = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-wrong-user',
    }, {
      identity: {
        kind: 'user',
        id: 'user-2',
        authenticated: true,
      },
    });
    assert.equal(wrongUser.status, 'rejected', JSON.stringify(wrongUser));
    const afterWrongUser = await harness.scheduler.status(runId);
    assert.equal(afterWrongUser.run.pendingApprovals[approval.approvalId].status, 'pending');

    const allowed = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-official-allow',
    }, { identity: user });
    assert.equal(allowed.status, 'completed', JSON.stringify(allowed));
    assert.equal(
      harness.scheduler.runtime.approvalBindings.has(approval.approvalId),
      false,
    );
    assert.equal(
      harness.scheduler.runtime.pendingPermissions.has(
        `${runId}\0${approval.officialRequestId}`,
      ),
      false,
    );
    const completed = await harness.scheduler.status(runId);
    assert.equal(completed.run.results.length, 1);
    assert.deepEqual(completed.run.results[0].body, {
      summary: 'approved continuation',
    });
    assert.equal(completed.run.turns[0].status, 'completed');

    const replay = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-official-allow',
    }, { identity: user });
    assert.equal(replay.status, 'completed', JSON.stringify(replay));
    assert.equal(replay.requestId, 'authorize-official-allow');

    const retry = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-official-replay-with-new-request',
    }, { identity: user });
    assert.equal(retry.status, 'rejected', JSON.stringify(retry));
    assert.equal(retry.code, 'approval_consumed');
    const afterRetry = await harness.scheduler.status(runId);
    assert.equal(afterRetry.run.results.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('approval_consumption_releases_runtime_bindings_without_second_use', async () => {
  const runId = 'run-runtime-approval-binding-release';
  const expiresAt = Date.now() + 30_000;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(expiresAt)),
      stderr: '',
    }),
    permissionResponder: async () => ({
      ok: true,
      events: [
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'propose',
            body: { summary: 'binding released after approval' },
          }),
        },
        { type: 'turn.completed' },
      ],
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);

    const authorized = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-binding-release',
    }, { identity: user });
    assert.equal(authorized.status, 'completed', JSON.stringify(authorized));
    assert.equal(
      harness.scheduler.runtime.approvalBindings.has(approval.approvalId),
      false,
    );
    assert.equal(
      harness.scheduler.runtime.pendingPermissions.has(
        `${runId}\0${approval.officialRequestId}`,
      ),
      false,
    );

    const secondUse = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-binding-release-second-use',
    }, { identity: user });
    assert.equal(secondUse.status, 'rejected', JSON.stringify(secondUse));
    assert.equal(secondUse.code, 'approval_consumed');
  } finally {
    await harness.cleanup();
  }
});

test('authorize_persists_an_exact_intent_before_provider_effect_and_fences_unknown_retry', async () => {
  const runId = 'run-runtime-authorize-intent';
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    const turn = pending.run.turns[0];
    assert.ok(approval);
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.ok(live);
    assert.ok(turn.callRef);
    assert.notEqual(turn.callRef, turn.turnId);
    assert.equal(turn.callRef, live.officialTurn.callRef);
    assert.equal(turn.callRef, pending.run.scheduler.dispatchIntents[0].callRef);
    let providerCalls = 0;
    let intentAtProvider = null;
    live.adapter = {
      adapterId: harness.adapter.adapterId,
      async respondPermission() {
        providerCalls += 1;
        const during = await harness.store.recover(runId);
        intentAtProvider = structuredClone(
          during.state.run.scheduler.authorizationIntents[approval.approvalId],
        );
        return {
          ok: false,
          status: 'effect_unknown',
          code: 'effect_unknown',
          message: 'permission continuation transport lost after dispatch',
        };
      },
    };

    const request = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-durable-intent',
    };
    const unknown = await harness.scheduler.authorize(request, { identity: user });
    assert.equal(unknown.status, 'effect_unknown', JSON.stringify(unknown));
    assert.equal(providerCalls, 1);
    assert.ok(intentAtProvider, JSON.stringify(intentAtProvider));
    assert.equal(intentAtProvider.status, 'dispatching');
    assert.equal(intentAtProvider.turnId, turn.turnId);
    assert.equal(intentAtProvider.nodeId, turn.nodeId);
    assert.equal(intentAtProvider.actionDigest, approval.actionDigest);
    assert.equal(intentAtProvider.userId, approval.userId);
    assert.equal(intentAtProvider.expiresAt, approval.expiresAt);

    const after = await harness.scheduler.status(runId);
    const intent = after.run.scheduler.authorizationIntents[approval.approvalId];
    assert.equal(intent.status, 'effect_unknown');
    assert.equal(after.run.turns[0].status, 'effect_unknown');
    assert.equal(after.run.nodes[0].status, 'effect_unknown');
    assert.equal(after.run.blocked.code, 'effect_unknown');

    const fenced = await harness.scheduler.authorize(request, { identity: user });
    assert.equal(fenced.status, 'effect_unknown', JSON.stringify(fenced));
    assert.equal(fenced.code, 'effect_unknown', JSON.stringify(fenced));
    assert.equal(providerCalls, 1);

    harness.scheduler.runtime.probeTurn = async (_adapter, probedTurn) => ({
      status: 'terminated',
      callRef: probedTurn.callRef,
      evidence: {
        turnId: probedTurn.turnId,
        terminalStatus: 'interrupted',
        processExited: true,
      },
      termination: {
        exited: true,
        signal: 'SIGTERM',
      },
    });
    const resumed = await harness.scheduler.resume(runId, {
      nodeId: turn.nodeId,
      requestId: 'resume-after-authorization-effect-unknown',
    });
    assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
    assert.equal(resumed.blocked.code, 'permission_required', JSON.stringify(resumed));
    assert.equal(harness.invocations.length, 2);
    const recovered = await harness.scheduler.status(runId);
    const retired = recovered.run.turns.find((item) => item.turnId === turn.turnId);
    assert.equal(retired.status, 'cancelled');
    assert.equal(retired.terminationEvidence.status, 'terminated');
    assert.equal(
      recovered.run.scheduler.authorizationIntents[approval.approvalId].status,
      'effect_unknown',
    );
    assert.equal(recovered.run.pendingApprovals[approval.approvalId].status, 'effect_unknown');
    await assertConcurrentIdenticalPermissionReplay();
    await assertMissingLivePermissionDispatch();
  } finally {
    await harness.cleanup();
  }
});

test('scheduler_durable_ack_survives_provider_log_compaction_before_delayed_result', async () => {
  const runId = 'run-runtime-durable-ack-compaction';
  const expiresAt = Date.now() + 30_000;
  const officialEvents = [];
  const recoveryAdapter = createOfficialClaudeFixture({
    runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl(permissionEvents(expiresAt)),
        stderr: '',
      }),
    readEvents: async (turn, cursor = 0) => {
      const events = officialEvents
        .filter((event) => (
          event.seq > cursor
          || event.type === 'permission_request'
        ))
        .map((event) => structuredClone(event));
      return {
        ok: true,
        status: 'events',
        events,
        nextCursor: events.reduce(
          (current, event) => Math.max(current, event.seq),
          cursor,
        ),
        turn,
      };
    },
  });
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => assert.fail('the explicit recovery adapter must be used'),
    adapters: { [workerParticipant.participantId]: recoveryAdapter },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.store.recover(runId);
    const approval = Object.values(pending.state.run.pendingApprovals || {})[0];
    assert.ok(approval, JSON.stringify(pending.state.run.pendingApprovals));
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.ok(live, 'the permission recovery witness requires a live binding');
    live.officialTurn.processEvidence = null;
    live.officialTurn.processDone = null;
    live.officialTurn.continuationTermination = null;
    live.session.activeTurn = null;
    for (const sessionTurn of live.session.turns || []) {
      sessionTurn.processEvidence = null;
      sessionTurn.processDone = null;
      sessionTurn.continuationTermination = null;
    }
    await harness.store.transact(runId, {}, (state) => {
      const turn = state.run.turns.find(
        (item) => item.turnId === approval.turnId,
      );
      const session =
        state.run.scheduler.sessionHandles[
          turn.sessionHandleKey || turn.sessionKey
        ];
      const sessionTurn = session?.turns?.find(
        (item) => item.turnId === approval.turnId,
      );
      session.activeTurn = null;
      if (sessionTurn) {
        sessionTurn.status = 'permission_required';
        sessionTurn.processEvidence = null;
        sessionTurn.continuationTermination = null;
      }
      return { state, events: [] };
    });
    const acknowledgement = {
      seq: 20,
      turnId: approval.turnId,
      type: 'authorization_ack',
      data: {
        officialRequestId: approval.officialRequestId,
        approvalId: approval.approvalId,
        runId,
        nodeId: approval.nodeId,
        turnId: approval.turnId,
        sessionId: 'official-session-permission',
        participantId: approval.participantId,
        decision: 'deny',
        actionDigest: approval.actionDigest,
        providerActionDigest: approval.providerActionDigest,
        grantVersion: approval.grantVersion,
        expiresAt: approval.expiresAt,
      },
    };
    let dispatchAttempts = 0;
    const authorizePendingApproval =
      harness.scheduler.runtime.authorizePendingApproval.bind(
        harness.scheduler.runtime,
      );
    harness.scheduler.runtime.authorizePendingApproval = async (input) => {
      dispatchAttempts += 1;
      if (dispatchAttempts === 1) {
        officialEvents.splice(
          0,
          officialEvents.length,
          structuredClone(live.event),
          acknowledgement,
        );
        throw Object.assign(
          new Error('fixture interrupted after the official acknowledgement'),
          {
            code: 'effect_unknown',
            sideEffect: 'unknown',
          },
        );
      }
      return authorizePendingApproval(input);
    };

    const first = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'deny',
      requestId: 'durable-ack-first-call',
    }, { identity: user });
    assert.equal(first.status, 'effect_unknown', JSON.stringify(first));
    assert.equal(dispatchAttempts, 1);
    const afterAcknowledgement = await harness.store.recover(runId);
    const intent =
      afterAcknowledgement.state.run.scheduler.authorizationIntents[
        approval.approvalId
      ];
    assert.equal(intent.status, 'decision_delivered', JSON.stringify(intent));
    assert.deepEqual(intent.acknowledgement, acknowledgement);

    const reconcilePermissionDecision =
      harness.scheduler.runtime.reconcilePermissionDecision.bind(
        harness.scheduler.runtime,
      );
    harness.scheduler.runtime.reconcilePermissionDecision = async () => ({
      ok: false,
      status: 'rejected',
      code: 'permission_recovery_mismatch',
      message: 'simulated recovery evidence unavailable',
    });
    try {
      const conflictingDecision = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'allow',
        requestId: 'durable-ack-first-call',
      }, { identity: user });
      assert.equal(conflictingDecision.status, 'rejected', JSON.stringify(conflictingDecision));
      assert.equal(conflictingDecision.code, 'decision_conflict', JSON.stringify(conflictingDecision));
      assert.equal(dispatchAttempts, 1, 'conflicting decision must not dispatch');

      const conflictingRequest = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'deny',
        requestId: 'durable-ack-conflicting-new-call',
      }, { identity: user });
      assert.equal(conflictingRequest.status, 'rejected', JSON.stringify(conflictingRequest));
      assert.equal(conflictingRequest.code, 'decision_conflict', JSON.stringify(conflictingRequest));
      assert.equal(dispatchAttempts, 1, 'new request id must not dispatch');

      const wrongUser = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'deny',
        requestId: 'durable-ack-first-call',
      }, {
        identity: { kind: 'user', id: 'user-2', authenticated: true },
      });
      assert.equal(wrongUser.status, 'rejected', JSON.stringify(wrongUser));
      assert.equal(wrongUser.code, 'unauthorized', JSON.stringify(wrongUser));
      assert.equal(dispatchAttempts, 1, 'wrong user must not dispatch');

      const fencedRetry = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'deny',
        requestId: 'durable-ack-first-call',
      }, { identity: user });
      assert.equal(fencedRetry.status, 'effect_unknown', JSON.stringify(fencedRetry));
      assert.equal(fencedRetry.code, 'effect_unknown');
      assert.equal(
        dispatchAttempts,
        1,
        'decision_delivered retry must not re-enter provider dispatch',
      );
      const afterRetry = await harness.store.recover(runId);
      const fencedIntent = afterRetry.state.run.scheduler.authorizationIntents[
        approval.approvalId
      ];
      assert.equal(fencedIntent.status, 'decision_delivered', JSON.stringify(fencedIntent));
      assert.equal(fencedIntent.receipt.status, 'effect_unknown');
    } finally {
      harness.scheduler.runtime.reconcilePermissionDecision = reconcilePermissionDecision;
    }

    officialEvents.splice(
      0,
      officialEvents.length,
      structuredClone(live.event),
      {
        seq: 21,
        turnId: approval.turnId,
        type: 'result',
        data: {
          text: JSON.stringify({
            outcome: 'propose',
            body: { delayed: 'after compacted ack' },
          }),
        },
      },
      {
        seq: 22,
        turnId: approval.turnId,
        type: 'termination',
        data: { completed: true },
      },
    );
    const pendingTurn = afterAcknowledgement.state.run.turns.find(
      (item) => item.turnId === approval.turnId,
    );
    const persistedSession = afterAcknowledgement.state.run.scheduler
      .sessionHandles[pendingTurn.sessionHandleKey || pendingTurn.sessionKey];
    assert.ok(persistedSession, JSON.stringify(pendingTurn));
    assert.ok(
      persistedSession.turns?.some((turn) => turn.events?.some(
        (event) => event.data?.officialRequestId
          === approval.officialRequestId,
      )),
      JSON.stringify(persistedSession),
    );
    const persistedPermissionEvent = persistedSession.turns
      .flatMap((turn) => turn.events || [])
      .find((event) => event.data?.officialRequestId
        === approval.officialRequestId);
    assert.deepEqual(
      persistedPermissionEvent.permissionIdentity,
      approval.providerEventIdentity,
    );
    const second = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'deny',
      requestId: 'durable-ack-first-call',
    }, { identity: user });
    assert.equal(second.status, 'completed', JSON.stringify(second));
    assert.equal(dispatchAttempts, 1, JSON.stringify(second));
    const completed = await harness.store.recover(runId);
    assert.equal(
      completed.state.run.pendingApprovals[approval.approvalId].status,
      'consumed',
    );
  } finally {
    await harness.cleanup();
  }
});

test('authorize_rejects_stale_and_expired_approval_before_provider_effect', async () => {
  const runId = 'run-runtime-authorize-preflight';
  let clock = Date.now();
  const expiresAt = clock + 30_000;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    now: () => clock,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(expiresAt)),
      stderr: '',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    const turn = pending.run.turns[0];
    assert.ok(approval);
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.ok(live);
    let providerCalls = 0;
    live.adapter = {
      adapterId: harness.adapter.adapterId,
      async respondPermission() {
        providerCalls += 1;
        return {
          ok: true,
          status: 'resumed',
          events: [
            {
              turnId: turn.turnId,
              type: 'result',
              data: {
                text: JSON.stringify({
                  outcome: 'propose',
                  body: { mustNotRun: true },
                }),
              },
            },
            {
              turnId: turn.turnId,
              type: 'termination',
              data: { completed: true },
            },
          ],
          termination: { completed: true },
        };
      },
    };

    await harness.store.transact(runId, {}, (state) => {
      state.run.pendingApprovals[approval.approvalId].turnId = 'turn-stale-for-approval';
      return { state, events: [] };
    });
    const stale = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-stale-durable-approval',
    }, { identity: user });
    assert.equal(stale.status, 'rejected', JSON.stringify(stale));
    assert.equal(stale.code, 'stale_turn');
    assert.equal(providerCalls, 0);

    await harness.store.transact(runId, {}, (state) => {
      state.run.pendingApprovals[approval.approvalId].turnId = turn.turnId;
      return { state, events: [] };
    });
    clock = expiresAt;
    const expired = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-expired-durable-approval',
    }, { identity: user });
    assert.equal(expired.status, 'rejected', JSON.stringify(expired));
    assert.equal(expired.code, 'approval_expired');
    assert.equal(providerCalls, 0);
    const after = await harness.scheduler.status(runId);
    assert.equal(
      after.run.pendingApprovals[approval.approvalId].status,
      'expired',
    );
  } finally {
    await harness.cleanup();
  }
});

test('authorize_fences_provider_success_when_the_turn_changes_before_commit', async () => {
  const runId = 'run-runtime-authorize-final-fence';
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    const turn = pending.run.turns[0];
    assert.ok(approval);
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.ok(live?.event, 'the official permission event must remain available');
    const acknowledgement = {
      seq: approval.providerEventSeq + 2,
      turnId: turn.turnId,
      type: 'authorization_ack',
      data: {
        officialRequestId: approval.officialRequestId,
        approvalId: approval.approvalId,
        runId,
        nodeId: approval.nodeId,
        turnId: turn.turnId,
        sessionId: live.session.officialRef || live.officialTurn.officialRef,
        participantId: approval.participantId,
        decision: 'allow',
        actionDigest: approval.actionDigest,
        providerActionDigest: approval.providerActionDigest,
        grantVersion: approval.grantVersion,
        expiresAt: approval.expiresAt,
      },
    };
    let providerCalls = 0;
    harness.scheduler.runtime.authorizePendingApproval = async () => {
      providerCalls += 1;
      await harness.store.transact(runId, {}, (state) => {
        state.run.turns[0].status = 'stale';
        return {
          state,
          events: [{ type: 'turn_changed_during_authorization' }],
        };
      });
      return {
        ok: true,
        status: 'resumed',
        outcome: 'propose',
        body: { mustNotBeAccepted: true },
        waitingOn: [],
        evidence: {
          source: 'fixture provider continuation',
          acknowledgement,
        },
        termination: {
          completed: true,
          reason: 'turn.completed',
        },
      };
    };

    const unknown = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-final-state-fence',
    }, { identity: user });
    assert.equal(unknown.status, 'effect_unknown', JSON.stringify(unknown));
    assert.equal(unknown.code, 'effect_unknown');
    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'effect_unknown');
    assert.equal(after.run.nodes[0].status, 'effect_unknown');
    assert.equal(
      after.run.scheduler.authorizationIntents[approval.approvalId].status,
      'effect_unknown',
    );
    assert.equal(after.run.blocked.code, 'effect_unknown');
    assert.equal(after.run.turns[0].turnId, turn.turnId);
    const intent = after.run.scheduler.authorizationIntents[approval.approvalId];
    assert.equal(intent.status, 'effect_unknown');
    assert.deepEqual(intent.acknowledgement, acknowledgement);
    await harness.store.transact(runId, {}, (state) => {
      const legacyIntent =
        state.run.scheduler.authorizationIntents[approval.approvalId];
      delete legacyIntent.acknowledgement;
      legacyIntent.continuation = {
        source: 'legacy continuation evidence',
        acknowledgement: structuredClone(acknowledgement),
      };
      return {
        state,
        events: [{ type: 'legacy_authorization_intent_fixture' }],
      };
    });

    const compactedProviderEvents = [
      structuredClone(live.event),
      {
        seq: acknowledgement.seq + 1,
        turnId: turn.turnId,
        type: 'result',
        data: {
          text: JSON.stringify({
            outcome: 'propose',
            body: { recoveredAfterCompaction: true },
          }),
        },
      },
      {
        seq: acknowledgement.seq + 2,
        turnId: turn.turnId,
        type: 'termination',
        data: { completed: true },
      },
    ];
    const recoveryAdapter = {
      ...harness.adapter,
      async readEvents(candidateTurn, cursor = 0) {
        const events = compactedProviderEvents
          .filter((event) => event.seq >= cursor)
          .map((event) => structuredClone(event));
        return {
          ok: true,
          status: 'events',
          events,
          nextCursor: events.reduce(
            (current, event) => Math.max(current, event.seq),
            cursor,
          ),
          turn: candidateTurn,
        };
      },
    };
    const restarted = new CollabScheduler({
      store: new CollabStore({ controlRoot: harness.root }),
      adapters: { [workerParticipant.participantId]: recoveryAdapter },
    });
    const coldRestart = await restarted.status(runId);
    assert.equal(
      coldRestart.run.scheduler.authorizationIntents[approval.approvalId]
        .acknowledgement,
      null,
      'cold restart must migrate a legacy intent without an acknowledgement field',
    );
    const recovered = await restarted.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-final-state-fence',
    }, { identity: user });
    assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
    assert.equal(providerCalls, 1, 'restart recovery must not redispatch the provider');
    const recoveredState = await restarted.status(runId);
    assert.deepEqual(recoveredState.run.results[0].body, {
      recoveredAfterCompaction: true,
    });
  } finally {
    await harness.cleanup();
  }
});

test('normalized_permission_action_digest_remains_bound_to_the_live_official_request', async () => {
  const runId = 'run-runtime-permission-normalized-action';
  const expiresAt = Date.now() + 30_000;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-normalized-permission' },
        {
          type: 'permission.request',
          request_id: 'official-request-normalized',
          action: {
            kind: 'file_write',
            path: 'src\\permission-result.txt',
            contentSha256: `sha256:${'c'.repeat(64)}`,
          },
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async () => ({
      ok: true,
      events: [
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'propose',
            body: { summary: 'normalized action approved' },
          }),
        },
        { type: 'turn.completed' },
      ],
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);
    assert.deepEqual(approval.action, {
      kind: 'file_write',
      path: 'src/permission-result.txt',
      contentSha256: `sha256:${'c'.repeat(64)}`,
    });

    const authorized = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-normalized-action',
    }, { identity: user });
    assert.equal(authorized.status, 'completed', JSON.stringify(authorized));
    const completed = await harness.scheduler.status(runId);
    assert.equal(completed.run.results.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('permission_allow_requires_content_digest_before_provider_response', async () => {
  const runId = 'run-runtime-permission-content-required';
  const expiresAt = Date.now() + 30_000;
  let providerResponses = 0;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-content-required' },
        {
          type: 'permission.request',
          request_id: 'official-request-content-required',
          action: { kind: 'file_write', path: 'src/content-required.txt' },
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async () => {
      providerResponses += 1;
      return { ok: true, events: [{ type: 'turn.completed' }] };
    },
  });
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);
    const authorized = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-content-required',
    }, {
      identity: {
        kind: 'user', id: 'user-1', authenticated: true,
      },
    });
    assert.equal(authorized.status, 'rejected', JSON.stringify(authorized));
    assert.equal(authorized.code, 'invalid_request');
    assert.equal(providerResponses, 0);
  } finally {
    await harness.cleanup();
  }
});

test('second_permission_continuation_creates_a_new_pending_approval', async () => {
  const runId = 'run-runtime-second-permission-continuation';
  const expiresAt = Date.now() + 30_000;
  let responses = 0;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-second-permission' },
        {
          type: 'permission.request',
          request_id: 'official-request-first-permission',
          action: { kind: 'file_read', path: 'src/first.txt' },
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async () => {
      responses += 1;
      if (responses === 1) {
        return {
          ok: true,
          status: 'permission_required',
          events: [{
            type: 'permission.request',
            request_id: 'official-request-second-permission',
            action: { kind: 'file_read', path: 'src/second.txt' },
            providerAction: { kind: 'file_read', path: 'src/second.txt' },
            expiresAt,
          }],
        };
      }
      return { ok: true, events: [{ type: 'turn.completed' }] };
    },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const first = Object.values(pending.run.pendingApprovals || {})[0];
    const firstDecision = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: first.approvalId,
      decision: 'allow',
      requestId: 'authorize-first-permission-continuation',
    };
    const continued = await harness.scheduler.authorize(firstDecision, { identity: user });
    assert.equal(continued.status, 'completed', JSON.stringify(continued));
    assert.equal(continued.details.permissionRequired, true);
    assert.deepEqual(
      await harness.scheduler.authorize(firstDecision, { identity: user }),
      continued,
      'the first decision receipt should survive a retry while the second is pending',
    );
    const conflict = await harness.scheduler.authorize(
      { ...firstDecision, decision: 'deny' },
      { identity: user },
    );
    assert.equal(conflict.code, 'idempotency_conflict');
    assert.equal(responses, 1);
    const nextPending = await harness.scheduler.status(runId);
    assert.equal(nextPending.run.approvals[first.approvalId].decision, 'allow');
    const second = Object.values(nextPending.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-second-permission',
    );
    assert.ok(second, JSON.stringify(nextPending.run.pendingApprovals));
    assert.equal(nextPending.run.turns[0].status, 'permission_required');
    const denied = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: second.approvalId,
      decision: 'deny',
      requestId: 'authorize-second-permission-continuation',
    }, { identity: user });
    assert.equal(denied.status, 'completed', JSON.stringify(denied));
    assert.equal(responses, 2);
    await assertSiblingTerminalConflict();
  } finally {
    await harness.cleanup();
  }
});

test('claude_runtime_denies_consecutive_permissions_with_fresh_same_turn_events', async (t) => {
  const runId = 'run-runtime-claude-consecutive-permissions';
  let clock = Date.now();
  assert.equal(executionPolicyForProfile('claude-code-permission-host').available, false);
  const fake = await createFakeClaudeOfficialHost(t, 'two-reads');
  const participant = {
    ...workerParticipant,
    adapterId: 'claude-code-permission-host',
    writeScope: ['**'],
  };
  const adapter = createClaudePermissionHostAdapter({
    probeCommand: defaultRunCommand,
    runCommand: defaultRunCommand,
    binary: fake.binary,
    profile: {
      status: 'ready',
      verified: true,
      version: '2.1.325',
      evidenceRef: 'fixture:claude-code:2.1.325:permission-host',
      models: ['fixture-model'],
      allowedTools: ['Read'],
    },
    env: { RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario },
    permissionTtlMs: 30_000,
    terminationGraceMs: 250,
  });
  const probed = await adapter.probe({ workspaceRoot: process.cwd() });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  const harness = await setupRuntimeHarness({
    runId,
    now: () => clock,
    withStartGrant: true,
    participant,
    adapters: { [participant.participantId]: adapter },
    runCommand: async () => assert.fail('the synthetic adapter must not run'),
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const firstPending = await harness.scheduler.status(runId);
    const firstTurn = firstPending.run.turns[0];
    assert.ok(firstTurn, JSON.stringify(firstPending.run));
    assert.equal(firstTurn.status, 'permission_required', JSON.stringify(firstTurn));
    const turnId = firstTurn.turnId;
    const firstApproval = Object.values(firstPending.run.pendingApprovals || {})[0];
    assert.ok(firstApproval, JSON.stringify(firstPending.run.pendingApprovals));
    assert.ok(Array.isArray(firstTurn.permissionRequests), JSON.stringify(firstTurn));
    const firstRequest = firstTurn.permissionRequests[0];
    assert.ok(firstRequest, JSON.stringify(firstTurn.permissionRequests));
    assert.equal(firstRequest.turnId, turnId);

    // Simulate a busy runner without sleeping or depending on wall-clock scheduling.
    clock = Date.now() + 6_000;
    const firstDecision = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: firstApproval.approvalId,
      decision: 'deny',
      requestId: 'authorize-claude-first-permission',
    };
    const continued = await harness.scheduler.authorize(firstDecision, { identity: user });
    assert.equal(continued.status, 'completed', JSON.stringify(continued));
    assert.equal(continued.details.permissionRequired, true);

    const secondPending = await harness.scheduler.status(runId);
    const pendingApprovals = Object.values(secondPending.run.pendingApprovals || {})
      .filter((approval) => approval.status === 'pending');
    assert.equal(pendingApprovals.length, 1, JSON.stringify(secondPending.run.pendingApprovals));
    const secondApproval = pendingApprovals[0];
    const secondRequest = secondPending.run.turns[0].permissionRequests.at(-1);
    assert.notEqual(secondRequest.permissionRequestId, firstRequest.permissionRequestId);
    assert.notEqual(secondRequest.officialRequestId, firstRequest.officialRequestId);
    assert.equal(secondRequest.turnId, turnId);
    const liveSecond = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${secondRequest.officialRequestId}`,
    );
    assert.equal(liveSecond.event.type, 'permission_request');
    assert.equal(liveSecond.event.turnId, turnId);
    assert.deepEqual(liveSecond.event.data, secondRequest);

    const completed = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: secondApproval.approvalId,
      decision: 'deny',
      requestId: 'authorize-claude-second-permission',
    }, { identity: user });
    assert.equal(completed.status, 'completed', JSON.stringify(completed));

    const final = await harness.scheduler.status(runId);
    assert.equal(final.run.results.length, 0);
    assert.equal(final.run.turns[0].status, 'denied');
    assert.equal(final.run.nodes[0].status, 'failed');
    assert.deepEqual(
      final.run.turns[0].permissionEvidence.result.summary.calls
        .map((call) => JSON.parse(call.content[0].text).behavior),
      ['deny', 'deny'],
    );
  } finally {
    await harness.cleanup();
  }
});

test('permission_continuation_rejects_duplicate_and_stale_next_requests', async () => {
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  const runCase = async (label, nextEvidence) => {
    const runId = `run-runtime-permission-next-${label}`;
    const expiresAt = Date.now() + 30_000;
    let currentTurnId = null;
    const adapter = createOfficialClaudeFixture({
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl([
          { type: 'session.started', session_id: `official-session-next-${label}` },
          {
            type: 'permission.request',
            request_id: `official-request-current-${label}`,
            action: { kind: 'file_read', path: `src/current-${label}.txt` },
            expiresAt,
          },
        ]),
        stderr: '',
      }),
      adapterOptions: {
        async respondPermission() {
          return nextEvidence({
            runId,
            turnId: currentTurnId,
            nodeId: 'node-a',
            expiresAt,
          });
        },
      },
    });
    const harness = await setupRuntimeHarness({
      runId,
      withStartGrant: true,
      adapters: { [workerParticipant.participantId]: adapter },
      runCommand: async () => assert.fail('the synthetic adapter must not run twice'),
    });
    try {
      await harness.scheduler.run(runId);
      const pending = await harness.scheduler.status(runId);
      currentTurnId = pending.run.turns[0].turnId;
      const approval = Object.values(pending.run.pendingApprovals || {})[0];
      assert.ok(approval);
      const receipt = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: approval.approvalId,
        decision: 'allow',
        requestId: `authorize-next-${label}`,
      }, { identity: user });
      assert.equal(receipt.status, 'effect_unknown', `${label}: ${JSON.stringify(receipt)}`);
      assert.equal(receipt.code, 'effect_unknown');

      const after = await harness.scheduler.status(runId);
      assert.equal(after.run.turns[0].status, 'effect_unknown');
      assert.equal(after.run.results.length, 0);
      assert.equal(
        Object.values(after.run.pendingApprovals || {}).some(
          (item) => item.officialRequestId === `official-request-next-${label}`,
        ),
        false,
      );
    } finally {
      await harness.cleanup();
    }
  };
  const nextRequest = ({
    runId,
    turnId,
    nodeId,
    expiresAt,
    requestId,
  }) => {
    const request = {
      officialRequestId: requestId,
      runId,
      participantId: workerParticipant.participantId,
      nodeId,
      turnId,
      action: { kind: 'file_read', path: `src/${requestId}.txt` },
      expiresAt,
    };
    const event = {
      type: 'permission_request',
      turnId,
      data: request,
    };
    return { request, event };
  };

  await runCase('duplicate', (binding) => {
    const next = nextRequest({
      ...binding,
      requestId: 'official-request-next-duplicate',
    });
    return {
      ok: true,
      status: 'permission_required',
      permissionRequests: [next.request, next.request],
      events: [next.event, next.event],
      turn: { turnId: binding.turnId },
    };
  });
  await runCase('stale', (binding) => {
    const staleTurnId = 'turn-stale-from-another-request';
    const next = nextRequest({
      ...binding,
      turnId: staleTurnId,
      requestId: 'official-request-next-stale',
    });
    return {
      ok: true,
      status: 'permission_required',
      permissionRequests: [next.request],
      events: [next.event],
      turn: { turnId: staleTurnId },
    };
  });
});

const assertSiblingTerminalConflict = async () => {
  const runId = 'run-runtime-permission-pending-sibling';
  const expiresAt = Date.now() + 30_000;
  let responses = 0;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-pending-sibling' },
        {
          type: 'permission.request',
          request_id: 'official-request-sibling-first',
          action: { kind: 'file_read', path: 'src/first.txt' },
          expiresAt,
        },
        {
          type: 'permission.request',
          request_id: 'official-request-sibling-second',
          action: { kind: 'file_read', path: 'src/second.txt' },
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async ({ request }) => {
      responses += 1;
      if (request.data.officialRequestId === 'official-request-sibling-first') {
        return {
          ok: true,
          status: 'permission_required',
          events: [{
            type: 'permission.request',
            request_id: 'official-request-sibling-third',
            action: { kind: 'file_read', path: 'src/third.txt' },
              providerAction: { kind: 'file_read', path: 'src/third.txt' },
            expiresAt,
          }],
        };
      }
      return {
        ok: true,
        events: [
          {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify({
              outcome: 'propose',
              body: { summary: 'terminal continuation' },
            }),
          },
          { type: 'turn.completed' },
        ],
      };
    },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const first = Object.values(pending.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-sibling-first',
    );
    const second = Object.values(pending.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-sibling-second',
    );
    assert.ok(first, JSON.stringify(pending.run.pendingApprovals));
    assert.ok(second, JSON.stringify(pending.run.pendingApprovals));

    const continued = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: first.approvalId,
      decision: 'allow',
      requestId: 'authorize-first-pending-sibling',
    }, { identity: user });
    assert.equal(continued.status, 'completed', JSON.stringify(continued));
    assert.equal(continued.details.permissionRequired, true);
    assert.equal(responses, 1);

    const afterFirst = await harness.scheduler.status(runId);
    const third = Object.values(afterFirst.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-sibling-third',
    );
    assert.ok(third, JSON.stringify(afterFirst.run.pendingApprovals));
    assert.deepEqual(
      afterFirst.run.turns[0].permissionRequests
        .map((request) => request.officialRequestId)
        .sort(),
      ['official-request-sibling-second', 'official-request-sibling-third'],
    );

    const deferred = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: second.approvalId,
      decision: 'allow',
      requestId: 'authorize-second-pending-sibling',
    }, { identity: user });
    assert.equal(deferred.status, 'effect_unknown', JSON.stringify(deferred));
    assert.equal(deferred.code, 'effect_unknown');
    assert.equal(responses, 2);

    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'effect_unknown');
    assert.equal(after.run.nodes[0].status, 'effect_unknown');
    assert.equal(after.run.blocked.code, 'effect_unknown');
    assert.equal(after.run.pendingApprovals[first.approvalId].status, 'consumed');
    assert.equal(after.run.pendingApprovals[second.approvalId].status, 'consumed');
    assert.equal(after.run.pendingApprovals[third.approvalId].status, 'pending');
    assert.deepEqual(
      after.run.turns[0].permissionRequests.map((request) => request.officialRequestId),
      ['official-request-sibling-third'],
    );
  } finally {
    await harness.cleanup();
  }
};

test('worktree_terminal_with_pending_sibling_fails_closed_before_capture', async () => {
  const runId = 'run-runtime-worktree-pending-sibling';
  const expiresAt = Date.now() + 30_000;
  let responses = 0;
  let captureCalls = 0;
  const harness = await setupRuntimeHarness({
    runId,
    mode: 'worktree',
    task: 'T088',
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-worktree-pending-sibling' },
        {
          type: 'permission.request',
          request_id: 'official-request-worktree-sibling-first',
          action: { kind: 'file_read', path: 'src/first.txt' },
          expiresAt,
        },
        {
          type: 'permission.request',
          request_id: 'official-request-worktree-sibling-second',
          action: { kind: 'file_read', path: 'src/second.txt' },
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async ({ request }) => {
      responses += 1;
      if (request.data.officialRequestId === 'official-request-worktree-sibling-first') {
        return {
          ok: true,
          status: 'permission_required',
          events: [{
            type: 'permission.request',
            request_id: 'official-request-worktree-sibling-third',
            action: { kind: 'file_read', path: 'src/third.txt' },
              providerAction: { kind: 'file_read', path: 'src/third.txt' },
            expiresAt,
          }],
        };
      }
      return {
        ok: true,
        events: [
          {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify({
              outcome: 'propose',
              body: { summary: 'terminal continuation with pending sibling' },
            }),
          },
          { type: 'turn.completed' },
        ],
      };
    },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    assert.equal(pending.run.blocked.code, 'permission_required', JSON.stringify(pending));
    const first = Object.values(pending.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-worktree-sibling-first',
    );
    const second = Object.values(pending.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-worktree-sibling-second',
    );
    assert.ok(first, JSON.stringify(pending.run.pendingApprovals));
    assert.ok(second, JSON.stringify(pending.run.pendingApprovals));

    const continued = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: first.approvalId,
      decision: 'allow',
      requestId: 'authorize-worktree-sibling-first',
    }, { identity: user });
    assert.equal(continued.status, 'completed', JSON.stringify(continued));
    assert.equal(continued.details.permissionRequired, true, JSON.stringify(continued));
    assert.equal(responses, 1);

    const capture = harness.manager.captureTurnOutput.bind(harness.manager);
    harness.manager.captureTurnOutput = async (input) => {
      captureCalls += 1;
      return capture(input);
    };
    const terminal = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: second.approvalId,
      decision: 'allow',
      requestId: 'authorize-worktree-sibling-second',
    }, { identity: user });
    assert.equal(terminal.status, 'effect_unknown', JSON.stringify(terminal));
    assert.equal(terminal.code, 'effect_unknown');
    assert.equal(captureCalls, 0);
    assert.equal(responses, 2);

    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'effect_unknown');
    assert.equal(after.run.nodes[0].status, 'effect_unknown');
    assert.equal(after.run.blocked.code, 'effect_unknown');
    assert.equal(after.run.pendingApprovals[first.approvalId].status, 'consumed');
    assert.equal(after.run.pendingApprovals[second.approvalId].status, 'consumed');
    const third = Object.values(after.run.pendingApprovals || {}).find(
      (approval) => approval.officialRequestId === 'official-request-worktree-sibling-third',
    );
    assert.ok(third, JSON.stringify(after.run.pendingApprovals));
    assert.equal(third.status, 'pending');
    assert.equal(after.run.approvals[second.approvalId].conflictingApprovalIds.length, 1);
  } finally {
    await harness.cleanup();
  }
});

const assertConcurrentIdenticalPermissionReplay = async () => {
  const runId = 'run-runtime-permission-concurrent-replay';
  const expiresAt = Date.now() + 30_000;
  let markStarted;
  let releaseResponse;
  let responses = 0;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const responseGate = new Promise((resolve) => {
    releaseResponse = resolve;
  });
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-session-concurrent-replay' },
        {
          type: 'permission.request',
          request_id: 'official-request-concurrent-replay',
          action: { kind: 'file_read', path: 'src/concurrent.txt' },
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async () => {
      responses += 1;
      markStarted();
      await responseGate;
      return {
        ok: true,
        events: [
          {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify({
              outcome: 'propose',
              body: { summary: 'serialized continuation' },
            }),
          },
          { type: 'turn.completed' },
        ],
      };
    },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  let first;
  let second;
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);
    const decision = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-concurrent-identical-replay',
    };

    first = harness.scheduler.authorize(decision, { identity: user });
    await started;
    let secondSettled = false;
    second = harness.scheduler.authorize(decision, { identity: user });
    second.then(() => {
      secondSettled = true;
    }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(secondSettled, false);
    const inFlight = await harness.scheduler.status(runId);
    assert.equal(
      inFlight.run.scheduler.authorizationIntents[approval.approvalId].status,
      'dispatching',
    );
    assert.equal(responses, 1);

    releaseResponse();
    const [firstReceipt, secondReceipt] = await Promise.all([first, second]);
    assert.equal(firstReceipt.status, 'completed', JSON.stringify(firstReceipt));
    assert.deepEqual(secondReceipt, firstReceipt);
    const completed = await harness.scheduler.status(runId);
    assert.equal(completed.run.results.length, 1);
    assert.equal(completed.run.turns[0].status, 'completed');
    assert.equal(responses, 1);
  } finally {
    releaseResponse();
    await Promise.allSettled([first, second].filter(Boolean));
    await harness.cleanup();
  }
};

const assertMissingLivePermissionDispatch = async () => {
  const runId = 'run-runtime-permission-missing-live-dispatch';
  let responderCalls = 0;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => {
      responderCalls += 1;
      return {
        ok: true,
        events: [{ type: 'turn.completed' }],
      };
    },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);
    const decision = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-missing-live-dispatch',
    };
    harness.scheduler.runtime.pendingPermissions.delete(
      `${runId}\0${approval.officialRequestId}`,
    );

    const first = await harness.scheduler.authorize(decision, { identity: user });
    const retry = await harness.scheduler.authorize(decision, { identity: user });
    assert.equal(first.status, 'rejected', JSON.stringify(first));
    assert.equal(first.code, 'permission_transport_unavailable');
    assert.equal(retry.status, 'rejected', JSON.stringify(retry));
    assert.equal(retry.code, 'permission_transport_unavailable');
    assert.equal(responderCalls, 0);
    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'permission_required');
    assert.equal(after.run.pendingApprovals[approval.approvalId].status, 'pending');
  } finally {
    await harness.cleanup();
  }
};

const assertLatePermissionCancellation = async (scope, { ambiguous = false } = {}) => {
  const runId = `run-runtime-permission-late-${scope}-cancel`;
  const expiresAt = Date.now() + 30_000;
  let markStarted;
  let releaseResponse;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const responseGate = new Promise((resolve) => {
    releaseResponse = resolve;
  });
  const runCommand = async () => ({
    exitCode: 0,
    signal: null,
    stdout: jsonl([
      { type: 'session.started', session_id: `official-session-late-${scope}-cancel` },
      {
        type: 'permission.request',
        request_id: `official-request-late-${scope}-cancel`,
        action: { kind: 'file_read', path: `src/late-${scope}.txt` },
        expiresAt,
      },
    ]),
    stderr: '',
  });
  const permissionResponder = async () => {
    markStarted();
    await responseGate;
    if (ambiguous) throw new Error('synthetic permission transport lost its response');
    return {
      ok: true,
      events: [
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'propose',
            body: { summary: 'late continuation' },
          }),
        },
        { type: 'turn.completed' },
      ],
    };
  };
  const adapter = createOfficialClaudeFixture({
    runCommand,
    permissionResponder,
    adapterOptions: {
      async cancelTurn(turn) {
        return {
          ok: true,
          status: 'terminated',
          turn,
          termination: {
            exited: true,
            reason: `synthetic ${scope} cancellation`,
          },
        };
      },
    },
  });
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand,
    permissionResponder,
    adapters: { 'worker-a': adapter },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  let authorization;
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);
    const turnId = pending.run.turns[0].turnId;
    const nodeId = pending.run.nodes[0].nodeId;
    authorization = harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: `authorize-late-${scope}-cancel`,
    }, { identity: user });
    await started;
    const cancellation = await harness.scheduler.cancel(runId, {
      ...(scope === 'node' ? { nodeId } : {}),
      requestId: `cancel-late-${scope}-permission`,
    });
    assert.equal(cancellation.status, 'completed', JSON.stringify(cancellation));

    releaseResponse();
    const receipt = await authorization;
    authorization = null;
    const expectedReceipt = ambiguous ? 'effect_unknown' : 'cancelled';
    assert.equal(receipt.status, expectedReceipt, JSON.stringify(receipt));
    assert.equal(receipt.code, expectedReceipt);
    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'cancelled');
    assert.equal(after.run.nodes[0].status, 'cancelled');
    assert.equal(after.run.pendingApprovals[approval.approvalId].status, 'cancelled');
    if (scope === 'run') {
      assert.equal(after.run.status, 'cancelled');
    } else {
      assert.notEqual(after.run.status, 'cancelled');
      assert.notEqual(after.run.status, 'effect_unknown');
    }
  } finally {
    releaseResponse();
    if (authorization) await Promise.allSettled([authorization]);
    await harness.cleanup();
  }
};

test('ambiguous_late_permission_response_preserves_committed_cancellation', async () => {
  await assertLatePermissionCancellation('run', { ambiguous: true });
});

test('denied_permission_converges_after_terminal_evidence_and_is_consumed_once', async () => {
  const runId = 'run-runtime-permission-denied';
  let responderCalls = 0;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => {
      responderCalls += 1;
      return {
        ok: true,
        events: [
          { type: 'turn.failed', reason: 'permission denied' },
        ],
      };
    },
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);

    const denied = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'deny',
      requestId: 'authorize-official-deny',
    }, { identity: user });
    assert.equal(denied.status, 'completed', JSON.stringify(denied));
    assert.equal(responderCalls, 1);

    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'denied');
    assert.equal(after.run.pendingApprovals[approval.approvalId].status, 'consumed');
    assert.equal(after.run.blocked.code, 'permission_denied');

    const retry = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'deny',
      requestId: 'authorize-official-deny-retry',
    }, { identity: user });
    assert.equal(retry.status, 'rejected', JSON.stringify(retry));
    assert.equal(retry.code, 'approval_consumed');
    assert.equal(responderCalls, 1);
  } finally {
    await harness.cleanup();
  }
});

test('permission_allow_without_a_verifiable_provider_continuation_writes_no_result', async () => {
  const runId = 'run-runtime-permission-unavailable';
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => ({
      ok: false,
      status: 'capability_unavailable',
      code: 'capability_unavailable',
      message: 'official permission continuation transport is unavailable',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);

    const allowed = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-with-unavailable-transport',
    }, { identity: user });
    assert.equal(allowed.status, 'rejected', JSON.stringify(allowed));
    assert.equal(allowed.code, 'capability_unavailable');
    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.approvals?.[approval.approvalId], undefined);
    assert.equal(after.run.turns[0].status, 'permission_required');
  } finally {
    await harness.cleanup();
  }
});

test('expired_permission_request_is_rejected_without_consuming_a_result', async () => {
  const runId = 'run-runtime-permission-expired';
  let clock = Date.now();
  const expiresAt = clock + 1_000;
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    now: () => clock,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(expiresAt)),
      stderr: '',
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);

    clock = expiresAt;
    const authorized = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-after-expiry',
    }, { identity: user });
    assert.equal(authorized.status, 'rejected', JSON.stringify(authorized));
    assert.equal(authorized.code, 'approval_expired');

    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.turns[0].status, 'permission_required');
  } finally {
    await harness.cleanup();
  }
});

test('permission_authorization_rejects_a_live_request_bound_to_another_turn', async () => {
  const runId = 'run-runtime-permission-stale-live-turn';
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => ({
      ok: true,
      events: [
        {
          type: 'result',
          subtype: 'success',
          result: JSON.stringify({
            outcome: 'propose',
            body: { summary: 'must not be accepted' },
          }),
        },
        { type: 'turn.completed' },
      ],
    }),
  });
  const user = {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  };
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.scheduler.status(runId);
    const approval = Object.values(pending.run.pendingApprovals || {})[0];
    assert.ok(approval);

    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0official-request-1`,
    );
    assert.ok(live);
    live.turnId = 'turn-from-another-round';

    const authorized = await harness.scheduler.authorize({
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: approval.approvalId,
      decision: 'allow',
      requestId: 'authorize-stale-live-turn',
    }, { identity: user });
    assert.equal(authorized.status, 'rejected', JSON.stringify(authorized));
    assert.equal(authorized.code, 'permission_binding_unavailable');

    const after = await harness.scheduler.status(runId);
    assert.equal(after.run.results.length, 0);
    assert.equal(after.run.pendingApprovals[approval.approvalId].status, 'pending');
  } finally {
    await harness.cleanup();
  }
});

test('cancel_requires_live_p4_termination_evidence_before_resume_redispatches', async () => {
  const runId = 'run-runtime-cancel-resume';
  let releaseStart;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const harness = await setupRuntimeHarness({
    runId,
    runCommand: async (invocation, call) => {
      if (call === 1) {
        markStarted();
        return new Promise((resolve) => {
          const finish = () => {
            releaseStart = null;
            resolve({
              exitCode: null,
              signal: 'SIGTERM',
              stdout: '',
              stderr: '',
              termination: {
                signals: ['SIGTERM'],
                exited: true,
                exitCode: null,
                signal: 'SIGTERM',
              },
            });
          };
          releaseStart = finish;
          if (invocation.signal?.aborted) finish();
          else invocation.signal?.addEventListener('abort', finish, { once: true });
        });
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents({ summary: 'resumed after cancel' })),
        stderr: '',
      };
    },
  });
  let running = null;
  try {
    running = harness.scheduler.run(runId);
    await started;
    const cancelled = await harness.scheduler.cancel(runId, {
      nodeId: 'node-a',
      requestId: 'cancel-live-p4-turn',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    await running;
    assert.equal(harness.invocations.length, 1);

    const afterCancel = await harness.scheduler.status(runId);
    assert.equal(afterCancel.run.turns[0].status, 'cancelled');
    assert.equal(afterCancel.run.turns[0].terminationEvidence.status, 'terminated');
    assert.equal(afterCancel.run.turns[0].terminationEvidence.termination.exited, true);

    const resumed = await harness.scheduler.resume(runId, {
      nodeId: 'node-a',
      requestId: 'resume-after-live-p4-cancel',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(harness.invocations.length, 2);
    const completed = await harness.scheduler.status(runId);
    assert.equal(completed.run.results.length, 1);
    assert.equal(completed.run.results[0].attempt, 2);
    assert.deepEqual(completed.run.results[0].body, {
      summary: 'resumed after cancel',
    });
    await assertLatePermissionCancellation('run');
    await assertLatePermissionCancellation('node');
  } finally {
    if (releaseStart) releaseStart();
    if (running) await running.catch(() => {});
    await harness.cleanup();
  }
});

test('unknown_p4_cancel_waits_for_real_exit_evidence_before_redispatch', async () => {
  const runId = 'run-runtime-cancel-unknown';
  let markStarted;
  let releaseFirst;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const firstResponse = new Promise((resolve) => {
    releaseFirst = () => resolve({
      exitCode: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
      termination: {
        signals: ['SIGTERM'],
        exited: true,
        exitCode: null,
        signal: 'SIGTERM',
      },
    });
  });
  const harness = await setupRuntimeHarness({
    runId,
    adapterOptions: {
      terminationGraceMs: 25,
    },
    runCommand: async (_invocation, call) => {
      if (call === 1) {
        markStarted();
        return firstResponse;
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents({ summary: 'resumed after isolated exit' })),
        stderr: '',
      };
    },
  });
  let running = null;
  try {
    running = harness.scheduler.run(runId);
    await started;
    const cancelled = await harness.scheduler.cancel(runId, {
      nodeId: 'node-a',
      requestId: 'cancel-with-unknown-p4-evidence',
    });
    assert.equal(cancelled.status, 'blocked', JSON.stringify(cancelled));
    assert.equal(cancelled.blocked.code, 'effect_unknown');

    const unresolved = await harness.scheduler.resume(runId, {
      nodeId: 'node-a',
      requestId: 'resume-before-exit-evidence',
    });
    assert.notEqual(unresolved.status, 'completed', JSON.stringify(unresolved));
    assert.equal(unresolved.blocked?.code || unresolved.status, 'effect_unknown');
    assert.equal(harness.invocations.length, 1);

    releaseFirst();
    await running;
    const liveTurn = harness.scheduler.runtime.liveTurns.get(
      `${runId}\0${workerParticipant.participantId}`,
    );
    assert.equal(liveTurn?.status, 'cancelled', JSON.stringify(liveTurn));
    const probe = await harness.scheduler.runtime.probeTurn(
      harness.adapter,
      {
        turnId: liveTurn?.turnId || null,
        callRef: liveTurn?.callRef || null,
      },
      { runId, participantId: workerParticipant.participantId },
    );
    assert.equal(probe.status, 'terminated', JSON.stringify(probe));
    const converged = await harness.scheduler.resume(runId, {
      nodeId: 'node-a',
      requestId: 'resume-after-exit-evidence',
    });
    assert.equal(converged.status, 'completed', JSON.stringify(converged));
    assert.equal(harness.invocations.length, 2);
    const snapshot = await harness.scheduler.status(runId);
    assert.equal(
      snapshot.run.turns.find((turn) => turn.attempt === 1).status,
      'cancelled',
    );
    assert.deepEqual(snapshot.run.results[0].body, {
      summary: 'resumed after isolated exit',
    });
  } finally {
    releaseFirst();
    if (running) await running.catch(() => {});
    await harness.cleanup();
  }
});

test('approved_write_requires_policy_and_content_digest', async () => {
  const runDecision = async (decision) => {
    const runId = `run-approved-write-${decision}`;
    const clock = 1_900_000_000_000;
    const expiresAt = clock + 30_000;
    let providerCalls = 0;
    const rawAction = {
      kind: 'file_write',
      path: 'src\\approved file.txt   ',
      contentSha256: `sha256:${'d'.repeat(64)}`,
    };
    const harness = await setupRuntimeHarness({
      runId,
      withStartGrant: true,
      now: () => clock,
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl([
          { type: 'session.started', session_id: `official-session-${decision}` },
          {
            type: 'permission.request',
            request_id: `official-approved-write-${decision}`,
            action: rawAction,
            expiresAt,
          },
        ]),
        stderr: '',
      }),
      permissionResponder: async () => {
        providerCalls += 1;
        return {
          ok: true,
          events: decision === 'allow'
            ? [
                {
                  type: 'result',
                  subtype: 'success',
                  result: JSON.stringify({
                    outcome: 'propose',
                    body: { summary: 'approved write continuation' },
                  }),
                },
                { type: 'turn.completed' },
              ]
            : [{ type: 'turn.failed', reason: 'user denied write' }],
        };
      },
    });
    const user = { kind: 'user', id: 'user-1', authenticated: true };
    try {
      const pendingRun = await harness.scheduler.run(runId);
      assert.equal(pendingRun.status, 'blocked', JSON.stringify(pendingRun));
      const pendingState = await harness.store.recover(runId);
      const pending = Object.values(pendingState.state.run.pendingApprovals || {})[0];
      const currentTurn = pendingState.state.run.turns[0];
      assert.ok(pending, JSON.stringify(pendingState.state.run.pendingApprovals));
      assert.equal(pending.providerActionDigest, collabConstraintsDigest(rawAction));
      assert.notEqual(pending.providerActionDigest, pending.actionDigest);
      assert.deepEqual(pending.nodeWriteScope, ['src/**']);
      assert.deepEqual(pending.effectiveWriteScope, ['src/**']);
      assert.equal(typeof pending.workspaceHandle?.workspaceRoot, 'string');
      assert.match(pending.workspaceHandle.workspaceRoot, /results[\\/]node-a$/);
      assert.equal(pending.policyDigest, collabConstraintsDigest(pending.policy));

      const mutate = (updater) => {
        const candidate = structuredClone(pending);
        updater(candidate);
        return candidate;
      };
      const invalidCases = [
        ['user', { identity: { ...user, id: 'user-2' } }, (value) => {}],
        ['turn', {}, (value) => { value.turnId = 'turn-foreign'; }],
        ['official request', {}, (value) => {
          value.officialRequestId = 'official-foreign-request';
        }],
        ['grant', {}, (value) => { value.grantVersion += 1; }],
        ['node write scope', {}, (value) => { value.nodeWriteScope = ['docs/**']; }],
        ['workspace handle', {}, (value) => {
          value.workspaceHandle = {
            ...value.workspaceHandle,
            workspaceRoot: path.join(harness.root, 'foreign-workspace'),
          };
        }],
        ['content', {}, (value) => {
          value.action.contentSha256 = `sha256:${'e'.repeat(64)}`;
        }],
        ['expiry', {}, (value) => { value.expiresAt += 1; }],
        ['policy', {}, (value) => {
          value.policyDigest = `sha256:${'f'.repeat(64)}`;
        }],
      ];
      for (const [label, options, updater] of invalidCases) {
        const receipt = await harness.scheduler.runtime.authorizePendingApproval({
          run: pendingState.state.run,
          pendingApproval: mutate(updater),
          identity: options.identity || user,
          decision,
          requestId: `authorize-invalid-${label.replaceAll(' ', '-')}`,
        });
        assert.equal(receipt.ok, false, `${label}: ${JSON.stringify(receipt)}`);
        assert.equal(providerCalls, 0, `${label} reached the fake official endpoint`);
      }

      const beforeAuthorization = await harness.store.recover(runId);
      const authorized = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: pending.approvalId,
        decision,
        requestId: `authorize-valid-${decision}`,
      }, { identity: user });
      assert.equal(authorized.status, 'completed', JSON.stringify(authorized));
      assert.equal(providerCalls, 1);
      const afterAuthorization = await harness.store.recover(runId);
      assert.ok(
        afterAuthorization.events.length > beforeAuthorization.events.length,
        'authorization must append durable ledger evidence',
      );
      const completedTurn = afterAuthorization.state.run.turns.find(
        (turn) => turn.turnId === currentTurn.turnId,
      );
      assert.equal(
        completedTurn.status,
        decision === 'allow' ? 'completed' : 'denied',
      );
      assert.equal(afterAuthorization.state.run.pendingApprovals[pending.approvalId].status, 'consumed');

      const replay = await harness.scheduler.authorize({
        root: harness.root,
        action: 'authorize',
        runId,
        approvalId: pending.approvalId,
        decision,
        requestId: `authorize-valid-${decision}`,
      }, { identity: user });
      assert.deepEqual(replay, authorized);
      assert.equal(providerCalls, 1, 'a completed approval must not grant a reusable permission');
    } finally {
      await harness.cleanup();
    }
  };

  await runDecision('allow');
  await runDecision('deny');

  const emptyScopeParticipant = {
    ...workerParticipant,
    writeScope: [],
  };
  let emptyScopeProviderCalls = 0;
  const emptyScopeHarness = await setupRuntimeHarness({
    runId: 'run-approved-write-empty-scope',
    withStartGrant: true,
    participant: emptyScopeParticipant,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(permissionEvents(Date.now() + 30_000)),
      stderr: '',
    }),
    permissionResponder: async () => {
      emptyScopeProviderCalls += 1;
      return {
        ok: true,
        events: [
          {
            type: 'result',
            subtype: 'success',
            result: JSON.stringify({
              outcome: 'propose',
              body: { summary: 'empty scope must not be allowed' },
            }),
          },
          { type: 'turn.completed' },
        ],
      };
    },
  });
  try {
    const pending = await emptyScopeHarness.scheduler.run(
      'run-approved-write-empty-scope',
    );
    assert.equal(pending.status, 'blocked', JSON.stringify(pending));
    const emptyScopeState = await emptyScopeHarness.store.recover(
      'run-approved-write-empty-scope',
    );
    const emptyScopeApproval = Object.values(
      emptyScopeState.state.run.pendingApprovals || {},
    )[0];
    assert.ok(emptyScopeApproval, JSON.stringify(emptyScopeState.state.run));
    const deniedAllow = await emptyScopeHarness.scheduler.runtime
      .authorizePendingApproval({
        run: emptyScopeState.state.run,
        pendingApproval: emptyScopeApproval,
        identity: { kind: 'user', id: 'user-1', authenticated: true },
        decision: 'allow',
        requestId: 'authorize-empty-scope-allow',
      });
    assert.equal(deniedAllow.ok, false, JSON.stringify(deniedAllow));
    assert.equal(deniedAllow.code, 'write_scope_intersection_empty');
    assert.equal(emptyScopeProviderCalls, 0);
  } finally {
    await emptyScopeHarness.cleanup();
  }

  assert.equal(executionPolicyForProfile('codex').available, false);
  assert.equal(executionPolicyForProfile('claude-code-permission-host').available, false);
});

test('deferred_authorize_retry_is_exactly_bound', async () => {
  const runId = 'run-deferred-authorize-retry';
  const clock = 1_900_000_000_000;
  const expiresAt = clock + 30_000;
  const rawActions = {
    first: {
      kind: 'file_write',
      path: 'src\\first approved.txt ',
      contentSha256: `sha256:${'a'.repeat(64)}`,
    },
    second: {
      kind: 'file_read',
      path: 'src/second.txt',
    },
  };
  let providerCalls = 0;
  let readCalls = 0;
  let officialEvents = [];
  let firstApprovalForAck = null;
  const adapter = createOfficialClaudeFixture({
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl([
        { type: 'session.started', session_id: 'official-deferred-retry-session' },
        {
          type: 'permission.request',
          request_id: 'official-deferred-first',
          action: rawActions.first,
          expiresAt,
        },
        {
          type: 'permission.request',
          request_id: 'official-deferred-second',
          action: rawActions.second,
          expiresAt,
        },
      ]),
      stderr: '',
    }),
    permissionResponder: async ({ request }) => {
      providerCalls += 1;
      const turnId = request.turnId;
      const continuation = [
        {
          type: 'authorization.ack',
          turn_id: turnId,
          request_id: request.data.officialRequestId,
          action: request.data.action,
        },
        {
          type: 'result',
          subtype: 'success',
          turn_id: turnId,
          result: JSON.stringify({
            outcome: 'propose',
            body: { summary: 'reconciled official continuation' },
          }),
        },
        {
          type: 'turn.completed',
          turn_id: turnId,
        },
      ];
      officialEvents = [
        structuredClone(request),
        ...continuation.map((event, index) => ({
          seq: (request.seq || 0) + index + 1,
          turnId,
          type: event.type === 'authorization.ack'
            ? 'authorization_ack'
            : event.type === 'turn.completed'
              ? 'termination'
              : 'result',
          data: event.type === 'authorization.ack'
            ? {
                officialRequestId: request.data.officialRequestId,
                approvalId: firstApprovalForAck?.approvalId,
                runId,
                nodeId: 'node-a',
                turnId,
                sessionId: 'official-deferred-retry-session',
                participantId: workerParticipant.participantId,
                decision: 'allow',
                action: request.data.action,
                actionDigest: collabConstraintsDigest({
                  kind: 'file_write',
                  path: 'src/first approved.txt',
                  contentSha256: rawActions.first.contentSha256,
                }),
                providerActionDigest: collabConstraintsDigest(rawActions.first),
                grantVersion: 1,
                expiresAt,
              }
            : event,
        })),
      ];
      return { ok: true, events: continuation };
    },
    readEvents: async (turn, cursor = 0) => {
      readCalls += 1;
      const events = officialEvents.filter((event) => (
        event.turnId === turn.turnId && event.seq >= cursor
      ));
      return {
        ok: true,
        status: 'events',
        events,
        nextCursor: events.length ? cursor + events.length : cursor,
      };
    },
  });
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    now: () => clock,
    adapters: { [workerParticipant.participantId]: adapter },
  });
  const user = { kind: 'user', id: 'user-1', authenticated: true };
  try {
    await harness.scheduler.run(runId);
    const pendingState = await harness.store.recover(runId);
    const approvals = Object.values(pendingState.state.run.pendingApprovals || {});
    const first = approvals.find(
      (approval) => approval.officialRequestId === 'official-deferred-first',
    );
    firstApprovalForAck = first;
    const second = approvals.find(
      (approval) => approval.officialRequestId === 'official-deferred-second',
    );
    assert.ok(first, JSON.stringify(pendingState.state.run.pendingApprovals));
    assert.ok(second, JSON.stringify(pendingState.state.run.pendingApprovals));
    assert.match(first.providerActionDigest, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(first.approvalId, first.officialRequestId);

    const request = {
      root: harness.root,
      action: 'authorize',
      runId,
      approvalId: first.approvalId,
      decision: 'allow',
      requestId: 'authorize-deferred-first',
    };
    const runtimeMethod = harness.scheduler.runtime.authorizePendingApproval
      .bind(harness.scheduler.runtime);
    let interrupted = true;
    harness.scheduler.runtime.authorizePendingApproval = async (input) => {
      const receipt = await runtimeMethod(input);
      if (interrupted) {
        interrupted = false;
        throw Object.assign(new Error('fixture interrupted after official ACK'), {
          code: 'effect_unknown',
          sideEffect: 'unknown',
        });
      }
      return receipt;
    };
    const interruptedReceipt = await harness.scheduler.authorize(request, { identity: user });
    assert.equal(interruptedReceipt.status, 'effect_unknown', JSON.stringify(interruptedReceipt));
    assert.equal(providerCalls, 1);
    assert.ok(readCalls >= 1, 'the uncertainty must be checked against official events');
    const afterInterruption = await harness.store.recover(runId);
    assert.equal(
      afterInterruption.state.run.pendingApprovals[second.approvalId].status,
      'pending',
      'a same-turn pending sibling must survive the uncertain authorization',
    );

    const withEvidence = (updater) => {
      const original = officialEvents;
      officialEvents = original.map((event) => structuredClone(event));
      updater(officialEvents);
      return () => { officialEvents = original; };
    };
    const retry = () => harness.scheduler.authorize(request, { identity: user });

    let restore = withEvidence((events) => {
      events.forEach((event) => { event.turnId = 'turn-foreign'; });
    });
    const foreignTurn = await retry();
    assert.equal(foreignTurn.status, 'effect_unknown', JSON.stringify(foreignTurn));
    assert.ok(readCalls > 0, 'retry must query official events before any resend');
    restore();

    restore = withEvidence((events) => {
      events.find((event) => event.type === 'authorization_ack')
        .data.officialRequestId = 'official-different-request';
    });
    const foreignRequest = await retry();
    assert.equal(foreignRequest.status, 'effect_unknown', JSON.stringify(foreignRequest));
    restore();

    restore = withEvidence((events) => {
      events.find((event) => event.type === 'authorization_ack')
        .data.providerActionDigest = `sha256:${'0'.repeat(64)}`;
    });
    const changedContent = await retry();
    assert.equal(changedContent.status, 'effect_unknown', JSON.stringify(changedContent));
    restore();

    const siblingBlocked = await retry();
    assert.equal(siblingBlocked.status, 'effect_unknown', JSON.stringify(siblingBlocked));
    const withSibling = await harness.store.recover(runId);
    assert.equal(withSibling.state.run.pendingApprovals[second.approvalId].status, 'pending');
    assert.equal(withSibling.state.run.results.length, 0);

    await harness.store.transact(runId, {}, (state) => {
      state.run.pendingApprovals[second.approvalId].status = 'cancelled';
      state.run.pendingApprovals[second.approvalId].authorizationStatus = 'cancelled';
      return {
        state,
        events: [{ type: 'fixture_pending_sibling_cancelled' }],
      };
    });
    const afterSiblingCancel = await harness.store.recover(runId);
    assert.deepEqual(
      Object.values(afterSiblingCancel.state.run.pendingApprovals)
        .filter((approval) => approval.status === 'pending')
        .map((approval) => approval.approvalId),
      [],
    );
    const completed = await retry();
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(providerCalls, 1, 'retry must reconcile official events without responding twice');
    const completedState = await harness.store.recover(runId);
    assert.equal(completedState.state.run.results.length, 1);
    assert.deepEqual(completedState.state.run.results[0].body, {
      summary: 'reconciled official continuation',
    });
    const replay = await retry();
    assert.deepEqual(replay, completed);
    assert.equal(providerCalls, 1);
  } finally {
    await harness.cleanup();
  }
});

test('session_fence_is_nonreentrant_and_released', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-session-fence-')));
  let clock = 1_900_000_000_000;
  let releaseFirst;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  let calls = 0;
  let closeCalls = 0;
  try {
    const prepared = await preparePortableExecutionFence({
      root,
      runId: 'run-session-fence',
    });
    const runtime = prepared.runtime;
    runtime.now = () => clock;
    const adapter = createOfficialClaudeFixture({
      runCommand: async () => {
        calls += 1;
        if (calls === 1) {
          markStarted();
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
        } else if (calls === 2) {
          throw Object.assign(new Error('fixture adapter exception'), {
            code: 'adapter_exception',
          });
        } else if (calls === 4) {
          return {
            exitCode: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: 'fixture turn timeout',
            termination: {
              effect: 'effect_unknown',
              exited: false,
            },
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl(successfulEvents(
            { call: calls },
            'official-session-created-during-first-turn',
          )),
          stderr: '',
        };
      },
      adapterOptions: {
        closeSession: async () => {
          closeCalls += 1;
          return { ok: true, status: 'closed' };
        },
      },
    });
    const expectedAdapterAuthority =
      adapterAuthorityApi.registeredCollabAdapterAuthority(adapter);
    const opened = await runtime.openSession(adapter, {
      ...prepared.context,
      expectedAdapterAuthority,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const turnInput = (turnId) => ({
      runId: prepared.context.runId,
      participantId: prepared.context.participantId,
      node: { nodeId: 'node-a' },
      turnId,
      turn: { attempt: 1 },
    });

    const first = runtime.startTurn(
      adapter,
      opened.session,
      turnInput('turn-session-first'),
    );
    await started;
    const concurrent = await runtime.startTurn(
      adapter,
      opened.session,
      turnInput('turn-session-concurrent'),
    );
    assert.equal(concurrent.ok, false, JSON.stringify(concurrent));
    assert.equal(concurrent.code, 'turn_in_progress');
    assert.equal(calls, 1, 'concurrent turns must not reach the adapter');
    releaseFirst();
    const completed = await first;
    assert.equal(completed.ok, true, JSON.stringify(completed));

    const failed = await runtime.startTurn(
      adapter,
      opened.session,
      turnInput('turn-session-exception'),
    );
    assert.equal(failed.ok, false, JSON.stringify(failed));
    const afterException = await runtime.startTurn(
      adapter,
      opened.session,
      turnInput('turn-session-after-exception'),
    );
    assert.equal(afterException.ok, true, JSON.stringify(afterException));

    const timedOut = await runtime.startTurn(
      adapter,
      opened.session,
      turnInput('turn-session-timeout'),
    );
    assert.equal(timedOut.status, 'effect_unknown', JSON.stringify(timedOut));
    const afterTimeout = await runtime.startTurn(
      adapter,
      opened.session,
      turnInput('turn-session-after-timeout'),
    );
    assert.equal(afterTimeout.ok, true, JSON.stringify(afterTimeout));

    const permissionKey = `${prepared.context.runId}\0official-session-fence-ttl`;
    runtime.pendingPermissions.set(permissionKey, {
      runId: prepared.context.runId,
      participantId: prepared.context.participantId,
      turnId: 'turn-session-ttl',
      expiresAt: clock + 100,
    });
    clock += 99;
    assert.equal(runtime.pruneExpiredPermissionBindings(prepared.context.runId), 0);
    assert.equal(runtime.pendingPermissions.has(permissionKey), true);
    clock += 1;
    assert.equal(runtime.pruneExpiredPermissionBindings(prepared.context.runId), 1);
    assert.equal(runtime.pendingPermissions.has(permissionKey), false);

    runtime.pendingPermissions.set(permissionKey, {
      runId: prepared.context.runId,
      participantId: prepared.context.participantId,
      turnId: 'turn-session-close',
      expiresAt: clock + 1_000,
      sessionKey: runtime.sessionIdentityFor(opened.session),
    });
    const closed = await runtime.closeSession(
      adapter,
      opened.session,
      {
        runId: prepared.context.runId,
        participantId: prepared.context.participantId,
      },
    );
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closeCalls, 1);
    assert.equal(runtime.pendingPermissions.size, 0);
    assert.equal(runtime.liveSessionFenceBindings.size, 0);
    assert.equal(runtime.liveSessions.size, 0);
    assert.equal(runtime.startTurnLocks.size, 0);

    const reopenedContext = {
      ...prepared.context,
      expectedAdapterAuthority,
    };
    const reopened = await runtime.openSession(adapter, reopenedContext);
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
    runtime.pendingPermissions.set(permissionKey, {
      runId: prepared.context.runId,
      participantId: prepared.context.participantId,
      turnId: 'turn-session-rebuild',
      expiresAt: clock + 1_000,
    });
    const rebuilt = await runtime.resumeSession(
      adapter,
      runtime.sessionRecord(reopened.session),
      reopenedContext,
    );
    assert.equal(rebuilt.status, 'rebuild', JSON.stringify(rebuilt));
    assert.equal(runtime.pendingPermissions.size, 0);
    assert.equal(runtime.liveSessionFenceBindings.size, 0);
    assert.equal(runtime.liveSessions.size, 0);
    assert.equal(runtime.startTurnLocks.size, 0);
  } finally {
    releaseFirst?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('session_turn_lock_uses_only_runtime_session_identity', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-session-lock-')));
  let calls = 0;
  let markStarted;
  let releaseFirst;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const adapter = createOfficialClaudeFixture({
    runCommand: async () => {
      calls += 1;
      if (calls === 1) {
        markStarted();
        await firstGate;
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(successfulEvents(
          { turn: 'identity-lock' },
          'official-session-identity-lock',
        )),
        stderr: '',
      };
    },
  });
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-identity-lock',
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const first = runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      turnId: 'turn-identity-lock-first',
      turn: { attempt: 1 },
    });
    await started;
    const competing = await runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      turnId: 'turn-identity-lock-competing',
      turn: { attempt: 1 },
    });
    assert.equal(competing.ok, false, JSON.stringify(competing));
    assert.equal(competing.code, 'turn_in_progress');
    assert.equal(calls, 1, 'caller-controlled turn fields must not split the session lock');
    releaseFirst();
    const completed = await first;
    assert.equal(completed.ok, true, JSON.stringify(completed));
  } finally {
    releaseFirst?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('sessionless_turns_fail_closed_before_adapter_start', async () => {
  const runtime = new CollabRuntime();
  let calls = 0;
  const adapter = {
    adapterId: 'sessionless-lock-fixture',
    async startTurn(session, input) {
      calls += 1;
      return {
        outcome: 'propose',
        body: { turnId: input.turnId },
      };
    },
  };
  const first = runtime.startTurn(adapter, null, {
    runId: 'run-sessionless-a',
    participantId: 'participant-sessionless-a',
    turnId: 'turn-sessionless-a',
    turn: { attempt: 1 },
  });
  const second = runtime.startTurn(adapter, null, {
    runId: 'run-sessionless-b',
    participantId: 'participant-sessionless-b',
    turnId: 'turn-sessionless-b',
    turn: { attempt: 1 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const callsBeforeRelease = calls;
  const completed = await Promise.all([first, second]);
  assert.equal(callsBeforeRelease, 0);
  assert.equal(calls, 0);
  assert.equal(
    completed.every((receipt) => receipt.code === 'session_fence_mismatch'),
    true,
    JSON.stringify(completed),
  );
});

test('recovery_with_provider_cursor_delivers_unconsumed_sibling_without_replaying_consumed_request', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-recovery-prior-sibling',
    siblingId: 'official-codex-recovery-unconsumed',
    consumedId: 'official-codex-recovery-consumed',
  });
  const {
    approval,
    runtime,
    session,
    siblingRequest,
  } = fixture;
  assert.equal(approval.providerEventSeq, 7);
  const recovered = await runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: approval,
    adapter,
    session,
    cursor: approval.providerEventSeq,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'permission_required');
  assert.deepEqual(
    recovered.permissionRequests.map((request) => request.officialRequestId),
    [siblingRequest.officialRequestId],
  );
});

test('kimi_recovery_with_production_cursor_delivers_unconsumed_sibling', async () => {
  const adapter = createKimiAcpAdapter({
    binary: '/fixture/kimi',
    profile: {
      version: '2.9.1',
      verified: true,
      evidenceRef: 'fixture://kimi-runtime-recovery',
      transport: 'kimi-acp-jsonl',
      authentication: {
        status: 'authenticated',
        evidenceRef: 'fixture://kimi-runtime-recovery-auth',
      },
      operations: ['probe', 'openSession', 'startTurn', 'readEvents', 'respondPermission'],
      supportsEffort: false,
    },
  });
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-kimi-recovery-prior-sibling',
    siblingId: 'official-kimi-recovery-unconsumed',
    consumedId: 'official-kimi-recovery-consumed',
  });
  const {
    approval,
    runtime,
    session,
    siblingRequest,
  } = fixture;
  assert.equal(approval.providerEventSeq, 7);
  const recovered = await runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: approval,
    adapter,
    session,
    cursor: approval.providerEventSeq,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'permission_required');
  assert.deepEqual(
    recovered.permissionRequests.map((request) => request.officialRequestId),
    [siblingRequest.officialRequestId],
  );
});

test('recovery_ignores_malformed_and_unrelated_ack_without_losing_sibling', async () => {
  const cases = [
    {
      adapter: createCodexAppServerAdapter(),
      sessionId: 'session-codex-malformed-ack',
      siblingId: 'official-codex-malformed-sibling',
      consumedId: 'official-codex-malformed-consumed',
    },
    {
      adapter: createKimiAcpAdapter({
        binary: '/fixture/kimi',
        profile: {
          version: '2.9.1',
          verified: true,
          evidenceRef: 'fixture://kimi-runtime-malformed-ack',
          transport: 'kimi-acp-jsonl',
          authentication: {
            status: 'authenticated',
            evidenceRef: 'fixture://kimi-runtime-malformed-ack-auth',
          },
          operations: ['probe', 'openSession', 'startTurn', 'readEvents', 'respondPermission'],
          supportsEffort: false,
        },
      }),
      sessionId: 'session-kimi-malformed-ack',
      siblingId: 'official-kimi-malformed-sibling',
      consumedId: 'official-kimi-malformed-consumed',
    },
  ];

  for (const {
    adapter,
    sessionId,
    siblingId,
    consumedId,
  } of cases) {
    const fixture = await createPermissionRecoveryFixture({
      adapter,
      sessionId,
      siblingId,
      consumedId,
    });
    fixture.turn.events.push(
      {
        seq: 12,
        turnId: fixture.turn.turnId,
        type: 'authorization_ack',
        data: {
          officialRequestId: siblingId,
        },
      },
      {
        seq: 13,
        turnId: fixture.turn.turnId,
        type: 'authorization_ack',
        data: {
          officialRequestId: consumedId,
          approvalId: 'approval-unrelated',
          turnId: fixture.turn.turnId,
        },
      },
      {
        seq: 14,
        turnId: 'turn-foreign-recovery',
        type: 'authorization_ack',
        data: {
          officialRequestId: consumedId,
          approvalId: fixture.approval.approvalId,
          turnId: 'turn-foreign-recovery',
        },
      },
    );
    const recovered = await fixture.runtime.reconcilePermissionDecision({
      run: fixture.run,
      pendingApproval: fixture.approval,
      adapter,
      session: fixture.session,
      cursor: fixture.approval.providerEventSeq,
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.status, 'permission_required');
    assert.deepEqual(
      recovered.permissionRequests.map((request) => request.officialRequestId),
      [siblingId],
    );
    assert.deepEqual(
      recovered.evidence.events
        .filter((event) => event.type === 'authorization_ack')
        .map((event) => event.data.approvalId),
      [fixture.approval.approvalId],
    );
  }
});

test('recovery_uses_a_monotonic_cursor_for_out_of_order_permission_evidence', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-out-of-order-cursor',
    siblingId: 'official-codex-out-of-order-sibling',
    consumedId: 'official-codex-out-of-order-consumed',
    includeTermination: false,
  });
  const sibling = fixture.turn.events.find(
    (event) => event.data?.officialRequestId === fixture.siblingRequest.officialRequestId,
  );
  const consumed = fixture.turn.events.find(
    (event) => event.data?.officialRequestId === fixture.consumedRequest.officialRequestId,
  );
  const acknowledgement = fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  );
  fixture.turn.events.splice(
    0,
    fixture.turn.events.length,
    consumed,
    acknowledgement,
    sibling,
  );

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'permission_required');
  assert.deepEqual(
    recovered.permissionRequests.map((request) => request.officialRequestId),
    [fixture.siblingRequest.officialRequestId],
  );
  assert.equal(recovered.cursor, 10);
});

test('recovery_bounds_ack_evidence_and_ignores_unrelated_malicious_ack', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-bounded-runtime-ack',
    siblingId: 'official-codex-bounded-runtime-sibling',
    consumedId: 'official-codex-bounded-runtime-consumed',
    includeSibling: false,
  });
  const exactAck = fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  );
  fixture.turn.events.push(
    ...Array.from({ length: 1000 }, (_, index) => ({
      seq: 100 + index,
      turnId: fixture.turn.turnId,
      type: 'authorization_ack',
      data: {
        officialRequestId: `official-unrelated-${index}`,
        approvalId: `approval-unrelated-${index}`,
        turnId: fixture.turn.turnId,
      },
    })),
    {
      seq: 1101,
      turnId: fixture.turn.turnId,
      type: 'authorization_ack',
      data: {
        officialRequestId: fixture.approval.officialRequestId,
        approvalId: 'approval-malicious-unrelated',
        turnId: fixture.turn.turnId,
      },
    },
    {
      seq: 1102,
      turnId: 'turn-codex-bounded-foreign',
      type: 'authorization_ack',
      data: {
        officialRequestId: fixture.approval.officialRequestId,
        approvalId: fixture.approval.approvalId,
        turnId: 'turn-codex-bounded-foreign',
      },
    },
    ...[1103, 1104].map((seq) => ({
      ...structuredClone(exactAck),
      seq,
    })),
  );

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'denied');
  const acknowledgements = recovered.evidence.events.filter(
    (event) => event.type === 'authorization_ack',
  );
  assert.equal(acknowledgements.length <= 2, true);
  assert.equal(
    acknowledgements.every(
      (event) => event.data.approvalId === fixture.approval.approvalId,
    ),
    true,
  );
  assert.equal(recovered.evidence.acknowledgement.seq, exactAck.seq);
  assert.equal(recovered.evidence.events.length <= 4, true);
});

test('recovery_preserves_same_id_sibling_for_uniqueness_failure', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-same-id-sibling',
    siblingId: 'official-codex-same-id-sibling',
    consumedId: 'official-codex-same-id-consumed',
  });
  const siblingAction = {
    kind: 'file_read',
    path: 'src/same-id-sibling.txt',
  };
  fixture.siblingRequest.officialRequestId =
    fixture.consumedRequest.officialRequestId;
  fixture.siblingRequest.action = siblingAction;
  fixture.siblingRequest.actionDigest = collabConstraintsDigest(siblingAction);
  fixture.siblingRequest.providerActionDigest = collabConstraintsDigest({
    raw: 'same-id-sibling-provider-action',
  });

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.status, 'effect_unknown');
  assert.match(recovered.message, /unique same-turn event evidence/);
});

test('claude_recovery_retains_ack_until_native_delayed_allow_result', async () => {
  const adapter = createClaudePermissionHostAdapter({
    probeCommand: defaultRunCommand,
    runCommand: defaultRunCommand,
    binary: '/fixture/claude',
    profile: {
      status: 'ready',
      verified: true,
      version: '2.1.325',
      evidenceRef: 'fixture:claude-code:2.1.325:recovery-window',
      models: ['fixture-model'],
      allowedTools: ['Read'],
    },
  });
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-claude-delayed-continuation',
    siblingId: 'official-claude-delayed-unconsumed',
    consumedId: 'official-claude-delayed-consumed',
    includeSibling: false,
    includeTermination: false,
  });

  const first = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'decision_delivered');
  assert.equal(first.cursor, 10);

  fixture.approval.decision = 'allow';
  fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  ).data.decision = 'allow';
  fixture.turn.events.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify({
      outcome: 'propose',
      body: { delayed: 'claude' },
    }),
    session_id: fixture.session.officialRef,
    stop_reason: 'end_turn',
    permission_denials: [],
  });
  fixture.turn.processDone = {
    exited: true,
    exitCode: 0,
    signal: null,
    stopReason: 'end_turn',
  };
  const second = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: first.cursor,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.status, 'resumed');
  assert.deepEqual(second.body, { delayed: 'claude' });
  assert.equal(second.evidence.acknowledgement.seq, 10);
});

test('recovery_rejects_allow_result_observed_after_termination', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-result-after-termination',
    siblingId: 'official-codex-result-after-termination-sibling',
    consumedId: 'official-codex-result-after-termination-consumed',
    includeSibling: false,
    includeTermination: false,
  });
  fixture.approval.decision = 'allow';
  fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  ).data.decision = 'allow';
  fixture.turn.events.push(
    {
      seq: 11,
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: { completed: true },
    },
    {
      seq: 12,
      turnId: fixture.turn.turnId,
      type: 'result',
      data: {
        text: JSON.stringify({
          outcome: 'propose',
          body: { late: true },
        }),
      },
    },
  );

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.status, 'effect_unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'effect_unknown', JSON.stringify(recovered));
  for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
    assert.equal(
      Object.hasOwn(recovered, field),
      false,
      `late result must not expose ${field}: ${JSON.stringify(recovered)}`,
    );
  }
});

test('recovery_rejects_allow_result_envelope_for_foreign_turn_or_adapter', async () => {
  const adapter = createCodexAppServerAdapter();
  for (const [label, binding] of [
    ['turn', { turnId: 'turn-from-another-session' }],
    ['adapter', { adapterId: 'adapter-from-another-session' }],
  ]) {
    const fixture = await createPermissionRecoveryFixture({
      adapter,
      sessionId: `session-codex-result-foreign-${label}`,
      siblingId: `official-codex-result-foreign-${label}-sibling`,
      consumedId: `official-codex-result-foreign-${label}-consumed`,
      includeSibling: false,
      includeTermination: false,
    });
    fixture.approval.decision = 'allow';
    fixture.turn.events.find(
      (event) => event.type === 'authorization_ack',
    ).data.decision = 'allow';
    fixture.turn.events.push(
      {
        seq: 11,
        turnId: fixture.turn.turnId,
        type: 'result',
        data: {
          text: JSON.stringify({
            outcome: 'propose',
            body: { foreign: label },
            ...binding,
          }),
        },
      },
      {
        seq: 12,
        turnId: fixture.turn.turnId,
        type: 'termination',
        data: { completed: true },
      },
    );

    const recovered = await fixture.runtime.reconcilePermissionDecision({
      run: fixture.run,
      pendingApproval: fixture.approval,
      adapter,
      session: fixture.session,
      cursor: fixture.approval.providerEventSeq,
    });
    assert.equal(recovered.ok, false, `${label}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.status, 'effect_unknown', `${label}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.code, 'effect_unknown', `${label}: ${JSON.stringify(recovered)}`);
    for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
      assert.equal(
        Object.hasOwn(recovered, field),
        false,
        `${label}: foreign result must not expose ${field}: ${JSON.stringify(recovered)}`,
      );
    }
  }
});

test('recovery_rejects_allow_result_envelope_for_foreign_adapter_alias', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-result-foreign-adapter-alias',
    siblingId: 'official-codex-result-foreign-adapter-alias-sibling',
    consumedId: 'official-codex-result-foreign-adapter-alias-consumed',
    includeSibling: false,
    includeTermination: false,
  });
  fixture.approval.decision = 'allow';
  fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  ).data.decision = 'allow';
  fixture.turn.events.push(
    {
      seq: 11,
      turnId: fixture.turn.turnId,
      type: 'result',
      data: {
        text: JSON.stringify({
          outcome: 'propose',
          body: { foreign: 'adapter-alias' },
          adapter_id: 'foreign-adapter',
        }),
      },
    },
    {
      seq: 12,
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: { completed: true },
    },
  );

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.status, 'effect_unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'effect_unknown', JSON.stringify(recovered));
  for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
    assert.equal(
      Object.hasOwn(recovered, field),
      false,
      `foreign adapter alias must not expose ${field}: ${JSON.stringify(recovered)}`,
    );
  }
});

test('recovery_rejects_foreign_alias_on_text_result_wrapper', async () => {
  const adapter = createCodexAppServerAdapter();
  for (const [label, binding] of [
    ['turn', { turn_id: 'turn-from-another-session' }],
    ['adapter', { adapter_id: 'adapter-from-another-session' }],
  ]) {
    const fixture = await createPermissionRecoveryFixture({
      adapter,
      sessionId: `session-codex-result-wrapper-${label}`,
      siblingId: `official-codex-result-wrapper-${label}-sibling`,
      consumedId: `official-codex-result-wrapper-${label}-consumed`,
      includeSibling: false,
      includeTermination: false,
    });
    fixture.approval.decision = 'allow';
    fixture.turn.events.find(
      (event) => event.type === 'authorization_ack',
    ).data.decision = 'allow';
    fixture.turn.events.push(
      {
        seq: 11,
        turnId: fixture.turn.turnId,
        type: 'result',
        data: {
          text: JSON.stringify({
            outcome: 'propose',
            body: { acceptedDespiteWrapper: label },
          }),
          ...binding,
        },
      },
      {
        seq: 12,
        turnId: fixture.turn.turnId,
        type: 'termination',
        data: { completed: true },
      },
    );

    const recovered = await fixture.runtime.reconcilePermissionDecision({
      run: fixture.run,
      pendingApproval: fixture.approval,
      adapter,
      session: fixture.session,
      cursor: fixture.approval.providerEventSeq,
    });
    assert.equal(recovered.ok, false, `${label}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.status, 'effect_unknown', `${label}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.code, 'effect_unknown', `${label}: ${JSON.stringify(recovered)}`);
    for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
      assert.equal(
        Object.hasOwn(recovered, field),
        false,
        `${label}: foreign wrapper alias must not expose ${field}: ${JSON.stringify(recovered)}`,
      );
    }
  }
});

test('recovery_rejects_allow_result_after_cursor_excluded_termination', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-result-after-cursor-termination',
    siblingId: 'official-codex-result-after-cursor-termination-sibling',
    consumedId: 'official-codex-result-after-cursor-termination-consumed',
    includeSibling: false,
    includeTermination: false,
  });
  fixture.approval.decision = 'allow';
  fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  ).data.decision = 'allow';
  fixture.turn.events.push(
    {
      seq: 11,
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: { completed: true },
    },
    {
      seq: 12,
      turnId: fixture.turn.turnId,
      type: 'result',
      data: {
        text: JSON.stringify({
          outcome: 'propose',
          body: { lateAfterCursorExcludedTermination: true },
        }),
      },
    },
  );
  fixture.turn.continuationTermination = { completed: true };

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: 11,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.status, 'effect_unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'effect_unknown', JSON.stringify(recovered));
  for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
    assert.equal(
      Object.hasOwn(recovered, field),
      false,
      `cursor-excluded termination must not expose ${field}: ${JSON.stringify(recovered)}`,
    );
  }
});

test('recovery_uses_earliest_post_ack_termination_boundary', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-earliest-termination-boundary',
    siblingId: 'official-codex-earliest-termination-boundary-sibling',
    consumedId: 'official-codex-earliest-termination-boundary-consumed',
    includeSibling: false,
    includeTermination: false,
  });
  fixture.approval.decision = 'allow';
  fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  ).data.decision = 'allow';
  fixture.turn.events.push(
    {
      seq: 11,
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: { completed: true, reason: 'first termination' },
    },
    {
      seq: 12,
      turnId: fixture.turn.turnId,
      type: 'result',
      data: {
        text: JSON.stringify({
          outcome: 'propose',
          body: { afterTermination: true },
        }),
      },
    },
    {
      seq: 13,
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: { completed: true, reason: 'later termination' },
    },
  );
  fixture.turn.continuationTermination = { completed: true };

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: 11,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.status, 'effect_unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'effect_unknown', JSON.stringify(recovered));
  for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
    assert.equal(
      Object.hasOwn(recovered, field),
      false,
      `earlier termination must not expose ${field}: ${JSON.stringify(recovered)}`,
    );
  }
});

test('recovery_mixed_unsequenced_post_ack_termination_never_resumes_a_late_result', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-mixed-unsequenced-terminal',
    siblingId: 'official-codex-mixed-unsequenced-terminal-sibling',
    consumedId: 'official-codex-mixed-unsequenced-terminal-consumed',
    includeSibling: false,
    includeTermination: false,
  });
  fixture.approval.decision = 'allow';
  const originalAck = fixture.turn.events.find(
    (event) => event.type === 'authorization_ack',
  );
  originalAck.data.decision = 'allow';
  const persistedTurn = structuredClone(fixture.turn);
  persistedTurn.continuationTermination = { completed: true };
  const providerTurn = structuredClone(fixture.turn);
  providerTurn.events.push(
    ...structuredClone([100, 101].map((seq) => ({
      ...originalAck,
      seq,
    }))),
    {
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: {
        completed: true,
        reason: 'legacy unsequenced provider termination',
      },
    },
    {
      seq: 12,
      turnId: fixture.turn.turnId,
      type: 'result',
      data: {
        text: JSON.stringify({
          outcome: 'propose',
          body: { mustRemainHiddenAfterLegacyTermination: true },
        }),
      },
    },
  );
  providerTurn.continuationTermination = { completed: true };
  fixture.runtime.pendingPermissions.get(
    `${fixture.run.runId}\0${fixture.consumedRequest.officialRequestId}`,
  ).officialTurn = persistedTurn;
  fixture.session.activeTurn = persistedTurn;
  fixture.session.turns = [persistedTurn];
  const readEvents = adapter.readEvents.bind(adapter);
  const providerAdapter = Object.create(adapter);
  Object.defineProperty(providerAdapter, 'readEvents', {
    value: (turn, cursor, recovery) => readEvents(
      providerTurn,
      cursor,
      recovery,
    ),
  });

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter: providerAdapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.status, 'effect_unknown', JSON.stringify(recovered));
  assert.equal(recovered.code, 'effect_unknown', JSON.stringify(recovered));
  for (const field of ['result', 'capture', 'outcome', 'body', 'waitingOn']) {
    assert.equal(
      Object.hasOwn(recovered, field),
      false,
      `mixed legacy termination must not expose ${field}: ${JSON.stringify(recovered)}`,
    );
  }
});

test('recovery_rejects_null_and_duplicate_consumed_permission_identity', async () => {
  const adapter = createCodexAppServerAdapter();

  const nullIdentity = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-null-consumed-identity',
    siblingId: 'official-codex-null-consumed-sibling',
    consumedId: 'official-codex-null-consumed',
    includeSibling: false,
  });
  nullIdentity.approval.providerEventSeq = null;
  nullIdentity.runtime.pendingPermissions.delete(
    `${nullIdentity.run.runId}\0${nullIdentity.consumedRequest.officialRequestId}`,
  );
  const nullRecovered = await nullIdentity.runtime.reconcilePermissionDecision({
    run: nullIdentity.run,
    pendingApproval: nullIdentity.approval,
    adapter,
    session: nullIdentity.session,
    cursor: 0,
  });
  assert.equal(nullRecovered.ok, false, JSON.stringify(nullRecovered));
  assert.equal(
    ['runtime_state_corrupt', 'effect_unknown'].includes(nullRecovered.code),
    true,
    JSON.stringify(nullRecovered),
  );
  assert.equal(
    nullIdentity.runtime.pendingPermissions.has(
      `${nullIdentity.run.runId}\0${nullIdentity.consumedRequest.officialRequestId}`,
    ),
    false,
  );

  const duplicateIdentity = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-duplicate-consumed-identity',
    siblingId: 'official-codex-duplicate-consumed-sibling',
    consumedId: 'official-codex-duplicate-consumed',
  });
  const siblingEvent = duplicateIdentity.turn.events.find(
    (event) => event.data?.officialRequestId
      === duplicateIdentity.siblingRequest.officialRequestId,
  );
  siblingEvent.seq = duplicateIdentity.approval.providerEventSeq;
  const duplicateRecovered =
    await duplicateIdentity.runtime.reconcilePermissionDecision({
      run: duplicateIdentity.run,
      pendingApproval: duplicateIdentity.approval,
      adapter,
      session: duplicateIdentity.session,
      cursor: duplicateIdentity.approval.providerEventSeq,
    });
  assert.equal(duplicateRecovered.ok, false, JSON.stringify(duplicateRecovered));
  assert.equal(
    ['runtime_state_corrupt', 'effect_unknown'].includes(duplicateRecovered.code),
    true,
    JSON.stringify(duplicateRecovered),
  );
  assert.equal(
    duplicateIdentity.turn.events.some(
      (event) => event.data?.officialRequestId
        === duplicateIdentity.siblingRequest.officialRequestId,
    ),
    true,
    'the distinct sibling must remain for uniqueness validation',
  );
});

test('recovery_rejects_each_consumed_permission_composite_mutation', async () => {
  const adapter = createCodexAppServerAdapter();
  const mutations = {
    actionDigest: `sha256:${'1'.repeat(64)}`,
    providerActionDigest: `sha256:${'2'.repeat(64)}`,
    turnId: 'turn-reused-provider-event',
    nodeId: 'node-reused-provider-event',
    participantId: 'participant-reused-provider-event',
    adapterId: 'adapter-reused-provider-event',
  };
  for (const [field, value] of Object.entries(mutations)) {
    const fixture = await createPermissionRecoveryFixture({
      adapter,
      sessionId: `session-composite-${field}`,
      siblingId: `official-composite-${field}-sibling`,
      consumedId: `official-composite-${field}-consumed`,
      includeSibling: false,
    });
    const consumedEvent = fixture.turn.events.find(
      (event) => event.data?.officialRequestId
        === fixture.consumedRequest.officialRequestId,
    );
    assert.ok(consumedEvent?.permissionIdentity, JSON.stringify(consumedEvent));
    consumedEvent.permissionIdentity[field] = value;
    const recovered = await fixture.runtime.reconcilePermissionDecision({
      run: fixture.run,
      pendingApproval: fixture.approval,
      adapter,
      session: fixture.session,
      cursor: fixture.approval.providerEventSeq,
    });
    assert.equal(recovered.ok, false, `${field}: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.code, 'effect_unknown', field);
  }
});

test('recovery_partial_ack_flood_cannot_displace_exact_ack', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-partial-ack-flood',
    siblingId: 'official-codex-partial-ack-sibling',
    consumedId: 'official-codex-partial-ack-consumed',
    includeSibling: false,
  });
  fixture.turn.events.push(
    ...Array.from({ length: 100 }, (_, index) => ({
      seq: 100 + index,
      turnId: fixture.turn.turnId,
      type: 'authorization_ack',
      data: {
        officialRequestId: fixture.approval.officialRequestId,
        approvalId: fixture.approval.approvalId,
        turnId: fixture.turn.turnId,
      },
    })),
  );

  const recovered = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'denied');
  const acknowledgements = recovered.evidence.events.filter(
    (event) => event.type === 'authorization_ack',
  );
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].seq, 10);
  assert.equal(
    acknowledgements[0].data.actionDigest,
    fixture.approval.actionDigest,
  );
  assert.equal(
    acknowledgements[0].data.providerActionDigest,
    fixture.approval.providerActionDigest,
  );
});

test('recovery_after_ack_cursor_survives_until_delayed_result_and_termination', async () => {
  const adapter = createCodexAppServerAdapter();
  const fixture = await createPermissionRecoveryFixture({
    adapter,
    sessionId: 'session-codex-delayed-continuation',
    siblingId: 'official-codex-delayed-unconsumed',
    consumedId: 'official-codex-delayed-consumed',
    includeSibling: false,
    includeTermination: false,
  });
  assert.equal(fixture.approval.providerEventSeq, 7);

  const first = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: fixture.approval.providerEventSeq,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.status, 'decision_delivered');
  assert.equal(first.cursor, 10);

  fixture.turn.events.push(
    {
      seq: 11,
      turnId: fixture.turn.turnId,
      type: 'result',
      data: { text: JSON.stringify({ outcome: 'propose', body: { delayed: true } }) },
    },
    {
      seq: 12,
      turnId: fixture.turn.turnId,
      type: 'termination',
      data: { completed: true },
    },
  );
  const second = await fixture.runtime.reconcilePermissionDecision({
    run: fixture.run,
    pendingApproval: fixture.approval,
    adapter,
    session: fixture.session,
    cursor: first.cursor,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.status, 'denied');
  assert.equal(second.evidence.acknowledgement.seq, 10);
});

test('recovery_ack_requires_full_contract_before_mismatch', async () => {
  const approval = {
    approvalId: 'approval-exact-ack',
    officialRequestId: 'official-exact-ack',
    runId: 'run-exact-ack',
    nodeId: 'node-a',
    turnId: 'turn-exact-ack',
    participantId: 'worker-a',
    adapterId: 'synthetic',
    decision: 'allow',
    actionDigest: collabConstraintsDigest({ kind: 'file_read', path: 'src/a.txt' }),
    providerActionDigest: collabConstraintsDigest({ raw: 'provider-action' }),
    providerEventSeq: 0,
    expiresAt: Date.now() + 30_000,
    grantVersion: 1,
  };
  const resultEvent = {
    seq: 2,
    turnId: approval.turnId,
    type: 'result',
    data: { text: JSON.stringify({ outcome: 'propose', body: { ok: true } }) },
  };
  const terminationEvent = {
    seq: 3,
    turnId: approval.turnId,
    type: 'termination',
    data: { completed: true },
  };
  const permissionEvent = {
    seq: approval.providerEventSeq,
    turnId: approval.turnId,
    type: 'permission_request',
    data: {
      officialRequestId: approval.officialRequestId,
      runId: approval.runId,
      nodeId: approval.nodeId,
      turnId: approval.turnId,
      participantId: approval.participantId,
      adapterId: approval.adapterId,
      action: { kind: 'file_read', path: 'src/a.txt' },
      actionDigest: approval.actionDigest,
      providerActionDigest: approval.providerActionDigest,
      grantVersion: approval.grantVersion,
      expiresAt: approval.expiresAt,
    },
  };
  const makeTurn = (ackData) => ({
    adapterId: approval.adapterId,
    turnId: approval.turnId,
    sessionId: 'session-exact-ack',
    permissionRequests: [],
    events: [
      permissionEvent,
      { seq: 1, turnId: approval.turnId, type: 'authorization_ack', data: ackData },
      resultEvent,
      terminationEvent,
    ],
  });
  const turn = makeTurn({
    decision: 'allow',
    actionDigest: approval.actionDigest,
    providerActionDigest: approval.providerActionDigest,
  });
  const runtime = new CollabRuntime();
  const adapter = {
    adapterId: approval.adapterId,
    async readEvents(candidate) {
      return { ok: true, status: 'events', events: candidate.events };
    },
  };
  const session = { activeTurn: turn, turns: [turn] };
  const anonymous = await runtime.reconcilePermissionDecision({
    run: { runId: approval.runId },
    pendingApproval: approval,
    adapter,
    session,
    cursor: 0,
  });
  assert.equal(anonymous.ok, false, JSON.stringify(anonymous));
  assert.equal(anonymous.code, 'permission_decision_unconfirmed');

  const exactTurn = makeTurn({
    officialRequestId: approval.officialRequestId,
    approvalId: approval.approvalId,
    runId: approval.runId,
    nodeId: approval.nodeId,
    turnId: approval.turnId,
    sessionId: 'session-exact-ack',
    participantId: approval.participantId,
    decision: 'allow',
    actionDigest: approval.actionDigest,
    providerActionDigest: approval.providerActionDigest,
    grantVersion: 1,
    expiresAt: approval.expiresAt,
  });
  session.activeTurn = exactTurn;
  session.turns = [exactTurn];
  const recovered = await runtime.reconcilePermissionDecision({
    run: { runId: approval.runId },
    pendingApproval: approval,
    adapter,
    session,
    cursor: 0,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'resumed');
});

test('codex_default_session_ref_recovery_binds_durable_official_identity', async () => {
  const action = { kind: 'file_read', path: 'src/default-session-ref.txt' };
  const approval = {
    approvalId: 'approval-default-session-ref',
    officialRequestId: 'official-default-session-ref',
    runId: 'run-default-session-ref',
    nodeId: 'node-a',
    turnId: 'turn-default-session-ref',
    participantId: 'worker-a',
    adapterId: 'codex',
    decision: 'deny',
    actionDigest: collabConstraintsDigest(action),
    providerActionDigest: collabConstraintsDigest({ raw: 'default-session-ref-provider' }),
    providerEventSeq: 1,
    expiresAt: Date.now() + 30_000,
    grantVersion: 1,
  };
  const turnFor = (acknowledgedSessionId) => {
    const turn = {
      adapterId: 'codex',
      turnId: approval.turnId,
      sessionId: null,
      officialRef: 'thread-codex-default-session-ref',
      permissionRequests: [],
      events: [
        {
          seq: approval.providerEventSeq,
          turnId: approval.turnId,
          type: 'permission_request',
          data: {
            officialRequestId: approval.officialRequestId,
            runId: approval.runId,
            nodeId: approval.nodeId,
            turnId: approval.turnId,
            participantId: approval.participantId,
            adapterId: approval.adapterId,
            action,
            actionDigest: approval.actionDigest,
            providerActionDigest: approval.providerActionDigest,
            grantVersion: approval.grantVersion,
            expiresAt: approval.expiresAt,
          },
        },
        {
          seq: 2,
          turnId: approval.turnId,
          type: 'authorization_ack',
          data: {
            officialRequestId: approval.officialRequestId,
            approvalId: approval.approvalId,
            runId: approval.runId,
            nodeId: approval.nodeId,
            turnId: approval.turnId,
            sessionId: acknowledgedSessionId,
            participantId: approval.participantId,
            decision: approval.decision,
            actionDigest: approval.actionDigest,
            providerActionDigest: approval.providerActionDigest,
            grantVersion: approval.grantVersion,
            expiresAt: approval.expiresAt,
          },
        },
        {
          seq: 3,
          turnId: approval.turnId,
          type: 'termination',
          data: { completed: true },
        },
      ],
    };
    return turn;
  };
  const runtime = new CollabRuntime();
  const exactTurn = turnFor(null);
  const recovered = await runtime.reconcilePermissionDecision({
    run: { runId: approval.runId },
    pendingApproval: approval,
    adapter: createCodexAppServerAdapter(),
    session: {
      officialRef: 'thread-codex-default-session-ref',
      relaySessionId: null,
      activeTurn: exactTurn,
      turns: [exactTurn],
    },
    cursor: approval.providerEventSeq,
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.status, 'denied');
  assert.equal(recovered.evidence.acknowledgement.data.sessionId, null);

  const conflictingTurn = turnFor('thread-codex-conflict');
  const conflict = await runtime.reconcilePermissionDecision({
    run: { runId: approval.runId },
    pendingApproval: approval,
    adapter: createCodexAppServerAdapter(),
    session: {
      officialRef: 'thread-codex-default-session-ref',
      relaySessionId: null,
      activeTurn: conflictingTurn,
      turns: [conflictingTurn],
    },
    cursor: approval.providerEventSeq,
  });
  assert.equal(conflict.ok, false, JSON.stringify(conflict));
  assert.equal(conflict.code, 'permission_recovery_mismatch');
});

test('recovery_rejects_mixed_present_session_aliases', async () => {
  const action = { kind: 'file_read', path: 'src/mixed-session-aliases.txt' };
  const approval = {
    approvalId: 'approval-mixed-session-aliases',
    officialRequestId: 'official-mixed-session-aliases',
    runId: 'run-mixed-session-aliases',
    nodeId: 'node-a',
    turnId: 'turn-mixed-session-aliases',
    participantId: 'worker-a',
    adapterId: 'codex',
    decision: 'deny',
    actionDigest: collabConstraintsDigest(action),
    providerActionDigest: collabConstraintsDigest({ raw: 'mixed-session-provider' }),
    providerEventSeq: 1,
    expiresAt: Date.now() + 30_000,
    grantVersion: 1,
  };
  const acknowledgement = {
    seq: 2,
    turnId: approval.turnId,
    type: 'authorization_ack',
    data: {
      officialRequestId: approval.officialRequestId,
      approvalId: approval.approvalId,
      runId: approval.runId,
      nodeId: approval.nodeId,
      turnId: approval.turnId,
      officialRef: 'session-mixed-good',
      sessionId: 'session-mixed-foreign',
      participantId: approval.participantId,
      decision: approval.decision,
      actionDigest: approval.actionDigest,
      providerActionDigest: approval.providerActionDigest,
      grantVersion: approval.grantVersion,
      expiresAt: approval.expiresAt,
    },
  };
  const recovery = {
    officialRequestId: approval.officialRequestId,
    approvalId: approval.approvalId,
    runId: approval.runId,
    nodeId: approval.nodeId,
    turnId: approval.turnId,
    participantId: approval.participantId,
    decision: approval.decision,
    actionDigest: approval.actionDigest,
    providerActionDigest: approval.providerActionDigest,
    grantVersion: approval.grantVersion,
    expiresAt: approval.expiresAt,
    sessionIds: ['session-mixed-good'],
  };
  assert.equal(
    recoveryAcknowledgementMatches(acknowledgement, recovery),
    false,
    'the shared recovery window must reject the mixed alias set',
  );

  const turn = {
    adapterId: 'codex',
    turnId: approval.turnId,
    events: [
      acknowledgement,
      {
        seq: 3,
        turnId: approval.turnId,
        type: 'termination',
        data: { completed: true },
      },
    ],
  };
  const recovered = await new CollabRuntime().reconcilePermissionDecision({
    run: { runId: approval.runId },
    pendingApproval: approval,
    adapter: createCodexAppServerAdapter(),
    session: {
      officialRef: 'session-mixed-good',
      activeTurn: turn,
      turns: [turn],
    },
    cursor: approval.providerEventSeq,
  });
  assert.equal(recovered.ok, false, JSON.stringify(recovered));
  assert.equal(recovered.code, 'permission_recovery_mismatch');
});

test('close_session_removes_live_participant_permission', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-live-permission-')));
  try {
    const prepared = await preparePortableExecutionFence({
      root,
      runId: 'run-close-live-permission',
    });
    const runtime = prepared.runtime;
    const request = {
      officialRequestId: 'official-close-live-permission',
      action: { kind: 'file_read', path: 'src/a.txt' },
      providerActionDigest: collabConstraintsDigest({ raw: 'close-live-permission' }),
      expiresAt: Date.now() + 30_000,
    };
    const adapter = createOfficialClaudeFixture({
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: jsonl([
          {
            type: 'session.started',
            session_id: 'official-session-close-live-permission',
          },
          {
            type: 'permission.request',
            request_id: request.officialRequestId,
            action: request.action,
            expiresAt: request.expiresAt,
          },
        ]),
        stderr: '',
      }),
      adapterOptions: {
        closeSession: async () => ({ ok: true, status: 'closed' }),
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...prepared.context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const started = await runtime.startTurn(adapter, opened.session, {
      runId: prepared.context.runId,
      participantId: prepared.context.participantId,
      node: { nodeId: 'node-a' },
      turnId: 'turn-close-live-permission',
      turn: { attempt: 1 },
    });
    assert.equal(started.kind, 'permission_required', JSON.stringify(started));
    assert.equal(runtime.pendingPermissions.size, 1);
    for (const pending of runtime.pendingPermissions.values()) {
      assert.equal(pending.participantId, prepared.context.participantId);
      assert.equal(typeof pending.sessionKey, 'string');
    }
    const closed = await runtime.closeSession(adapter, opened.session, {
      runId: prepared.context.runId,
      participantId: prepared.context.participantId,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(runtime.pendingPermissions.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent_close_sessions_share_one_exact_provider_close', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-single-flight-')));
  const closeStarted = deferred();
  const releaseClose = deferred();
  let closeCalls = 0;
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-close-single-flight',
    });
    const adapter = createOfficialCodexFixture({
      adapterOptions: {
        closeSession: async () => {
          closeCalls += 1;
          closeStarted.resolve();
          await releaseClose.promise;
          return { ok: true, status: 'closed' };
        },
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const options = {
      runId: context.runId,
      participantId: context.participantId,
    };

    const first = runtime.closeSession(adapter, opened.session, options);
    await closeStarted.promise;
    const second = runtime.closeSession(adapter, opened.session, options);
    await Promise.resolve();
    assert.equal(closeCalls, 1);

    releaseClose.resolve();
    const receipts = await Promise.all([first, second]);
    assert.equal(receipts.every((receipt) => receipt.ok === true), true, JSON.stringify(receipts));
    assert.equal(closeCalls, 1);
    assert.equal(runtime.liveSessions.size, 0);
    assert.equal(runtime.liveSessionFenceBindings.size, 0);
    assert.equal(runtime.startTurnLocks.size, 0);
    assert.equal(runtime.closeSessionLocks.size, 0);
  } finally {
    releaseClose.resolve();
    await rm(root, { recursive: true, force: true });
  }
});

test('close_session_rejects_an_active_turn_and_preserves_live_binding', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-active-turn-')));
  const turnStarted = deferred();
  const releaseTurn = deferred();
  let closeCalls = 0;
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-close-active-turn',
    });
    const adapter = createOfficialCodexFixture({
      runCommand: async () => {
        turnStarted.resolve();
        await releaseTurn.promise;
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl(successfulEvents({ summary: 'active turn completed' })),
          stderr: '',
        };
      },
      adapterOptions: {
        closeSession: async () => {
          closeCalls += 1;
          return { ok: true, status: 'closed' };
        },
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const liveKey = `${context.runId}\0${context.participantId}`;
    const turn = runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      node: { nodeId: 'node-a' },
      turnId: 'turn-close-active',
      turn: { attempt: 1 },
    });
    await turnStarted.promise;

    const rejected = await runtime.closeSession(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'turn_in_progress');
    assert.equal(closeCalls, 0);
    assert.equal(opened.session.closed, false);
    assert.equal(runtime.liveSessions.get(liveKey), opened.session);

    releaseTurn.resolve();
    const completed = await turn;
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.equal(runtime.liveSessions.get(liveKey), opened.session);

    const closed = await runtime.closeSession(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closeCalls, 1);
    assert.equal(runtime.liveSessions.has(liveKey), false);
  } finally {
    releaseTurn.resolve();
    await rm(root, { recursive: true, force: true });
  }
});

test('close_session_failure_retains_open_handle_and_live_binding', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-reject-')));
  try {
    const { runtime, context } = await preparePortableExecutionFence({
      root,
      runId: 'run-close-reject',
    });
    const adapter = createSyntheticCollabAdapter({
      adapterId: 'portable-fixture',
      closeSession: async () => {
        const error = new Error('fixture close rejection');
        error.code = 'fixture_close_rejected';
        throw error;
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      executionFence: null,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const closed = await runtime.closeSession(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
    });
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.code, 'fixture_close_rejected');
    assert.notEqual(opened.session.closed, true);
    assert.equal(
      runtime.liveSessions.has(`${context.runId}\0${context.participantId}`),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('close_session_timeout_retains_open_handle_and_live_binding', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-timeout-')));
  let releaseClose;
  const closeBlocked = new Promise((resolve) => {
    releaseClose = resolve;
  });
  try {
    const { runtime, context } = await preparePortableExecutionFence({
      root,
      runId: 'run-close-timeout',
    });
    const adapter = createSyntheticCollabAdapter({
      adapterId: 'portable-fixture',
      closeSession: async () => {
        await closeBlocked;
        return { ok: true, status: 'closed' };
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      executionFence: null,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const closing = runtime.closeSession(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      timeoutMs: 25,
    });
    const order = await Promise.race([
      closing.then(() => 'returned', () => 'returned'),
      new Promise((resolve) => setTimeout(() => resolve('outer_timeout'), 500)),
    ]);
    releaseClose();
    const closed = await closing;
    assert.equal(order, 'returned');
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.code, 'session_close_timeout');
    assert.notEqual(opened.session.closed, true);
    assert.equal(
      runtime.liveSessions.has(`${context.runId}\0${context.participantId}`),
      true,
    );
  } finally {
    releaseClose?.();
    await rm(root, { recursive: true, force: true });
  }
});

test('start_turn_rejects_an_in_flight_close_and_preserves_live_binding', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-start-during-close-')));
  const closeStarted = deferred();
  const releaseClose = deferred();
  let closeCalls = 0;
  let turnCalls = 0;
  let closePromise = null;
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-start-during-close',
    });
    const adapter = createOfficialCodexFixture({
      runCommand: async () => {
        turnCalls += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl(successfulEvents({ summary: 'turn during close' })),
          stderr: '',
        };
      },
      adapterOptions: {
        closeSession: async () => {
          closeCalls += 1;
          closeStarted.resolve();
          await releaseClose.promise;
          return { ok: true, status: 'closed' };
        },
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const liveKey = `${context.runId}\0${context.participantId}`;

    closePromise = runtime.closeSession(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
    });
    await closeStarted.promise;

    const rejected = await runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      node: { nodeId: 'node-a' },
      turnId: 'turn-during-close',
      turn: { attempt: 1 },
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.status, 'paused', JSON.stringify(rejected));
    assert.equal(rejected.code, 'close_in_progress', JSON.stringify(rejected));
    assert.equal(turnCalls, 0);
    assert.equal(closeCalls, 1);
    assert.equal(opened.session.closed, false);
    assert.equal(runtime.liveSessions.get(liveKey), opened.session);

    releaseClose.resolve();
    const closed = await closePromise;
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closeCalls, 1);
    assert.equal(runtime.liveSessions.has(liveKey), false);
  } finally {
    releaseClose.resolve();
    await closePromise?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('timed_out_close_guard_blocks_retry_and_turn_until_provider_settles', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-timeout-guard-')));
  const closeStarted = deferred();
  const releaseClose = deferred();
  let closeCalls = 0;
  let turnCalls = 0;
  let retryPromise = null;
  let turnPromise = null;
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-close-timeout-guard',
    });
    const adapter = createOfficialCodexFixture({
      runCommand: async () => {
        turnCalls += 1;
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl(successfulEvents({ summary: 'turn after close timeout' })),
          stderr: '',
        };
      },
      adapterOptions: {
        closeSession: async () => {
          closeCalls += 1;
          if (closeCalls === 1) {
            closeStarted.resolve();
            await releaseClose.promise;
          }
          return { ok: true, status: 'closed' };
        },
      },
    });
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority:
        adapterAuthorityApi.registeredCollabAdapterAuthority(adapter),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const liveKey = `${context.runId}\0${context.participantId}`;
    const closeOptions = {
      runId: context.runId,
      participantId: context.participantId,
      timeoutMs: 20,
    };

    const firstClose = runtime.closeSession(
      adapter,
      opened.session,
      closeOptions,
    );
    await closeStarted.promise;
    const firstReceipt = await firstClose;
    assert.equal(firstReceipt.ok, false, JSON.stringify(firstReceipt));
    assert.equal(firstReceipt.code, 'session_close_timeout', JSON.stringify(firstReceipt));

    retryPromise = runtime.closeSession(adapter, opened.session, closeOptions);
    turnPromise = runtime.startTurn(adapter, opened.session, {
      runId: context.runId,
      participantId: context.participantId,
      node: { nodeId: 'node-a' },
      turnId: 'turn-after-close-timeout',
      turn: { attempt: 1 },
    });
    const [retryReceipt, turnReceipt] = await Promise.all([
      retryPromise,
      turnPromise,
    ]);
    assert.equal(retryReceipt.ok, false, JSON.stringify(retryReceipt));
    assert.equal(turnReceipt.ok, false, JSON.stringify(turnReceipt));
    assert.equal(turnReceipt.status, 'paused', JSON.stringify(turnReceipt));
    assert.equal(turnReceipt.code, 'close_in_progress', JSON.stringify(turnReceipt));
    assert.equal(closeCalls, 1);
    assert.equal(turnCalls, 0);
    assert.equal(opened.session.closed, false);
    assert.equal(runtime.liveSessions.get(liveKey), opened.session);
    assert.equal(runtime.closeSessionLocks.size, 1);

    releaseClose.resolve();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (runtime.closeSessionLocks.size === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(runtime.closeSessionLocks.size, 0);
    assert.equal(closeCalls, 1);
  } finally {
    releaseClose.resolve();
    await Promise.allSettled([
      ...(retryPromise ? [retryPromise] : []),
      ...(turnPromise ? [turnPromise] : []),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});

test('late_cleanup_closes_orphan_without_mutating_replacement_binding', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'relay-close-late-orphan-')));
  const resumeStarted = deferred();
  const releaseResume = deferred();
  let closeCalls = 0;
  let closedSession = null;
  let restoreResumeCall = () => {};
  try {
    const {
      runtime,
      prepared,
      context,
    } = await preparePortableExecutionFence({
      root,
      runId: 'run-close-late-orphan',
    });
    const adapter = createOfficialCodexFixture({
      adapterOptions: {
        closeSession: async (session) => {
          closeCalls += 1;
          closedSession = session;
          return { ok: true, status: 'closed' };
        },
      },
    });
    const authority =
      adapterAuthorityApi.registeredCollabAdapterAuthority(adapter);
    const opened = await runtime.openSession(adapter, {
      ...context,
      expectedAdapterAuthority: authority,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const replacement = opened.session;
    const liveKey = `${context.runId}\0${context.participantId}`;
    assert.equal(runtime.liveSessions.get(liveKey), replacement);
    const cleanupRef = {
      refVersion: 2,
      liveKey,
      runId: context.runId,
      nodeId: 'node-a',
      turnId: 'turn-late-orphan',
      handle: 'handle-late-orphan',
      handleSource: 'explicit',
      adapterId: 'codex',
      participantId: context.participantId,
      officialRef: 'thread-late-orphan',
      officialSessionId: null,
      relaySessionId: null,
      role: replacement.role,
      cwd: replacement.cwd,
      model: replacement.model,
      effort: replacement.effort,
      capabilityBinding: replacement.capabilityBinding,
      configurationSource: replacement.configurationSource,
      executionFenceBinding: runtime.sessionCleanupRef(
        context.runId,
        context.participantId,
        {
          ...replacement,
          executionFence: prepared.executionFence,
        },
      ).executionFenceBinding,
      writeScope: [...replacement.writeScope],
      userId: replacement.userId,
      grantVersion: replacement.grantVersion,
    };
    const resumeSession = adapter.resumeSession;
    const originalCallDescriptor = Object.getOwnPropertyDescriptor(
      resumeSession,
      'call',
    );
    Object.defineProperty(resumeSession, 'call', {
      configurable: true,
      value(target, ...args) {
        resumeStarted.resolve();
        return releaseResume.promise.then(() => (
          Reflect.apply(resumeSession, target, args)
        ));
      },
      writable: true,
    });
    restoreResumeCall = () => {
      if (originalCallDescriptor) {
        Object.defineProperty(resumeSession, 'call', originalCallDescriptor);
      } else {
        delete resumeSession.call;
      }
    };
    const generation = 'late-orphan-generation';
    const cleanup = runtime.resumeSessionForCleanup(adapter, cleanupRef, {
      ...context,
      nodeId: cleanupRef.nodeId,
      turnId: cleanupRef.turnId,
      durableParticipants: [{
        source: 'run.participants',
        participant: {
          participantId: context.participantId,
          adapterId: 'codex',
        },
      }],
      journalAdapterId: 'codex',
      journalParticipantId: context.participantId,
      expectedAdapter: adapter,
      expectedAdapterAuthority: authority,
      executionFence: prepared.executionFence,
      executionFenceBinding: cleanupRef.executionFenceBinding,
      resumeGeneration: generation,
    });
    await resumeStarted.promise;
    assert.equal(
      runtime.invalidateCleanupResume(
        context.runId,
        context.participantId,
        generation,
      ),
      true,
    );
    releaseResume.resolve();

    const result = await cleanup;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'session_recovery_required');
    assert.equal(result.lateResume?.close?.ok, true, JSON.stringify(result));
    assert.equal(result.lateResume?.close?.status, 'closed');
    assert.equal(closeCalls, 1);
    assert.equal(closedSession?.officialRef, cleanupRef.officialRef);
    assert.equal(closedSession?.closed, true);
    assert.equal(runtime.liveSessions.get(liveKey), replacement);
    assert.equal(replacement.closed, false);
    assert.ok(runtime.liveSessionAuthorities.get(replacement));
    assert.equal(
      runtime.liveSessionFenceBindings.get(liveKey)?.executionFence,
      prepared.executionFence,
    );
    assert.equal(runtime.closeSessionLocks.size, 0);
  } finally {
    releaseResume.resolve();
    restoreResumeCall();
    await rm(root, { recursive: true, force: true });
  }
});

test('native_claude_serialized_session_recovers_exact_authorization', async (t) => {
  const runId = 'run-native-claude-serialized-recovery';
  const fake = await createFakeClaudeOfficialHost(t, 'one-read');
  const participant = {
    ...workerParticipant,
    adapterId: 'claude-code-permission-host',
    writeScope: ['**'],
  };
  const adapter = createClaudePermissionHostAdapter({
    probeCommand: defaultRunCommand,
    runCommand: defaultRunCommand,
    binary: fake.binary,
    profile: {
      status: 'ready',
      verified: true,
      version: '2.1.325',
      evidenceRef: 'fixture:claude-code:2.1.325:permission-host',
      models: ['fixture-model'],
      allowedTools: ['Read'],
    },
    env: { RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario },
    permissionTtlMs: 30_000,
    terminationGraceMs: 250,
  });
  const probed = await adapter.probe({ workspaceRoot: process.cwd() });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    participant,
    adapters: { [participant.participantId]: adapter },
    runCommand: async () => assert.fail('the synthetic adapter must not run'),
  });
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.store.recover(runId);
    const approval = Object.values(pending.state.run.pendingApprovals || {})[0];
    assert.ok(approval, JSON.stringify(pending.state.run.pendingApprovals));
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.equal(
      approval.providerActionDigest,
      live.event.data.providerActionDigest,
    );
    assert.notEqual(approval.providerActionDigest, approval.actionDigest);

    const authorized = await harness.scheduler.runtime.authorizePendingApproval({
      run: pending.state.run,
      pendingApproval: approval,
      identity: { kind: 'user', id: 'user-1', authenticated: true },
      decision: 'deny',
      requestId: 'authorize-native-claude-serialized',
    });
    assert.equal(authorized.ok, true, JSON.stringify(authorized));
    assert.equal(authorized.status, 'denied');
    const serialized = JSON.parse(JSON.stringify(live.session));
    const nativeTurn = serialized.activeTurn || serialized.turns[0];
    const normalizedResult = nativeTurn.events.find(
      (event) => event.type === 'result',
    );
    assert.ok(normalizedResult, JSON.stringify(nativeTurn.events));
    assert.equal(Number.isSafeInteger(normalizedResult.seq), true);
    assert.equal(normalizedResult.turnId, approval.turnId);
    assert.equal(Object.hasOwn(normalizedResult, 'result'), false);
    assert.equal(typeof normalizedResult.data?.result, 'string');
    let previousSeq = 0;
    for (const event of nativeTurn.events) {
      assert.equal(Number.isSafeInteger(event.seq), true, JSON.stringify(event));
      assert.equal(event.seq > previousSeq, true, JSON.stringify(nativeTurn.events));
      assert.equal(event.turnId, approval.turnId);
      previousSeq = event.seq;
    }
    const nativeAck = nativeTurn.events.find(
      (event) => event.type === 'authorization_ack',
    );
    assert.ok(nativeAck, JSON.stringify(nativeTurn.events));
    assert.ok(nativeTurn.continuationTermination, JSON.stringify(nativeTurn));
    const restarted = new CollabRuntime();
    const recovered = await restarted.reconcilePermissionDecision({
      run: pending.state.run,
      pendingApproval: { ...approval, decision: 'deny' },
      adapter,
      session: serialized,
      cursor: approval.providerEventSeq || 0,
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.status, 'denied');
    const ack = recovered.evidence.acknowledgement;
    assert.equal(ack.data.officialRequestId, approval.officialRequestId);
    assert.equal(ack.data.approvalId, approval.approvalId);
    assert.equal(ack.data.providerActionDigest, approval.providerActionDigest);
  } finally {
    await harness.cleanup();
  }
});

const exerciseNativeKimi = async (queued) => {
  const runId = 'run-native-kimi-serialized-recovery';
  const handlers = { current: null };
  const deferredRequests = new Map();
  const requestKey = (id) => `${typeof id}:${String(id)}`;
  const context = {
    async dispatchRequest(message) {
      const result = await handlers.current.onRequest(message);
      if (result?.defer !== true) return result;
      return new Promise((resolve, reject) => {
        deferredRequests.set(requestKey(message.id), { resolve, reject });
      });
    },
    async dispatchNotification(message) {
      return handlers.current.onNotification(message);
    },
  };
  let resolvePrompt;
  const promptResult = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const transport = {
    async request(method, params) {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentInfo: { name: 'Kimi Code CLI', version: '2.9.1' },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {},
            sessionCapabilities: { resume: {}, close: {} },
            auth: {},
          },
          authMethods: [],
        };
      }
      if (method === 'session/new') {
        return {
          sessionId: 'official-kimi-serialized',
          configOptions: [{
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'kimi-k2',
            options: [{ value: 'kimi-k2', name: 'Kimi K2' }],
          }],
        };
      }
      if (method === 'session/prompt') {
        const request = (suffix) => context.dispatchRequest({
          id: 'permission-kimi-serialized' + suffix,
          method: 'session/request_permission',
          params: {
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: 'tool-call-kimi-serialized' + suffix,
              title: 'Run serialized native command',
              kind: 'execute',
              status: 'pending',
              rawInput: { command: 'node --version', cwd: '.' },
            },
            options: [
              { optionId: 'allow-native', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny-native', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
        Promise.all(queued ? [request(''), request('-second')] : [request('')]).then(async () => {
          await context.dispatchNotification({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'native-kimi-complete',
                content: { type: 'text', text: 'denied continuation' },
              },
            },
          });
          resolvePrompt({ stopReason: 'end_turn' });
        });
        return promptResult;
      }
      throw new Error(`unexpected native request ${method}`);
    },
    async close() {
      return { exited: true, stdinClosed: true, signals: [] };
    },
    async notify() {},
    async respond(id, result) {
      const key = requestKey(id);
      const pending = deferredRequests.get(key);
      if (!pending) throw new Error(`unexpected native response target ${String(id)}`);
      deferredRequests.delete(key);
      pending.resolve(result);
    },
  };
  const adapter = createKimiAcpAdapter({
    transportFactory: async (receivedHandlers) => {
      handlers.current = receivedHandlers;
      return transport;
    },
    toolIsolation: {
      verify: async () => ({ ok: true, evidenceRef: 'fixture://kimi-native-isolation' }),
    },
    profile: {
      version: '2.9.1',
      verified: true,
      evidenceRef: 'fixture://kimi-acp/2.9.1/initialize',
      transport: 'kimi-acp-jsonl',
      authentication: {
        status: 'authenticated',
        evidenceRef: 'fixture://kimi-acp/session-new',
      },
      operations: [
        'probe',
        'openSession',
        'resumeSession',
        'startTurn',
        'readEvents',
        'respondPermission',
        'cancelTurn',
        'closeSession',
      ],
      supportsEffort: false,
    },
  });
  const participant = {
    ...workerParticipant,
    adapterId: 'kimi-code',
    writeScope: ['src/**'],
  };
  const harness = await setupRuntimeHarness({
    runId,
    withStartGrant: true,
    participant,
    adapters: { [participant.participantId]: adapter },
    runCommand: async () => assert.fail('the synthetic adapter must not run'),
  });
  try {
    await harness.scheduler.run(runId);
    const pending = await harness.store.recover(runId);
    const approval = Object.values(pending.state.run.pendingApprovals || {})[0];
    assert.ok(approval, JSON.stringify(pending.state.run));
    const live = harness.scheduler.runtime.pendingPermissions.get(
      `${runId}\0${approval.officialRequestId}`,
    );
    assert.equal(
      approval.providerActionDigest,
      live.event.data.providerActionDigest,
    );
    assert.notEqual(approval.providerActionDigest, approval.actionDigest);

    if (queued) {
      for (const suffix of ['', '-second']) {
        const current = await harness.store.recover(runId);
        const waiting = Object.values(current.state.run.pendingApprovals).filter((item) => item.status === 'pending');
        assert.deepEqual(waiting.map((item) => item.officialRequestId), ['permission-kimi-serialized' + suffix]);
        const response = await harness.scheduler.authorize({
          root: harness.root, action: 'authorize', runId, decision: 'deny',
          approvalId: waiting[0].approvalId, requestId: 'deny-queued-kimi' + suffix,
        }, { identity: { kind: 'user', id: 'user-1', authenticated: true } });
        assert.equal(response.status, 'completed', JSON.stringify(response));
      }
      assert.equal(deferredRequests.size, 0);
      return;
    }
    const authorized = await harness.scheduler.runtime.authorizePendingApproval({
      run: pending.state.run,
      pendingApproval: approval,
      identity: { kind: 'user', id: 'user-1', authenticated: true },
      decision: 'deny',
      requestId: 'authorize-native-kimi-serialized',
    });
    assert.equal(authorized.ok, true, JSON.stringify(authorized));
    assert.equal(authorized.status, 'denied');
    const serialized = JSON.parse(JSON.stringify(live.session));
    const nativeTurn = serialized.activeTurn || serialized.turns[0];
    const nativeAck = nativeTurn.events.find(
      (event) => event.type === 'authorization_ack',
    );
    assert.ok(nativeAck, JSON.stringify(nativeTurn.events));
    const restarted = new CollabRuntime();
    const recovered = await restarted.reconcilePermissionDecision({
      run: pending.state.run,
      pendingApproval: { ...approval, decision: 'deny' },
      adapter,
      session: serialized,
      cursor: approval.providerEventSeq || 0,
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.status, 'denied');
    const ack = recovered.evidence.acknowledgement;
    assert.equal(ack.data.officialRequestId, approval.officialRequestId);
    assert.equal(ack.data.approvalId, approval.approvalId);
    assert.equal(ack.data.providerActionDigest, approval.providerActionDigest);
  } finally {
    await harness.cleanup();
  }
};

test('native_kimi_serialized_session_recovers_exact_authorization', () => exerciseNativeKimi(false));
test('native_kimi_scheduler_drains_prequeued_permissions_once', { timeout: 10000 }, () => exerciseNativeKimi(true));

test('session_cleanup_ref_keeps_resumable_identity_without_process_identity_fallback', () => {
  const runtime = new CollabRuntime();
  const resumable = {
    adapterId: 'codex',
    participantId: 'a',
    runId: 'run-cleanup-ref',
    nodeId: 'n1',
    turnId: 'turn-n1-r1-a1',
    handle: 'provider-handle-a',
    officialRef: 'thread-official-a',
    officialSessionId: 'official-session-a',
    relaySessionId: 'relay-session-a',
    role: 'worker',
    cwd: '/tmp/relay-cleanup-ref',
    model: 'fixture-model',
    effort: 'low',
    permissionProfile: 'relay-read-only',
    capabilityBinding: {
      adapterId: 'codex',
      version: 'fixture-1',
      evidenceRef: 'fixture://capability',
      configurationEvidenceRef: 'fixture://configuration',
      transport: 'app-server',
      model: 'fixture-model',
      effort: 'low',
      configurationDigest: 'fixture-digest',
      privateProviderState: 'nested-private-must-not-persist',
    },
    configurationSource: {
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://configuration',
      privateProviderState: 'nested-private-must-not-persist',
    },
    executionFenceBinding: {
      digest: 'fixture-fence-digest',
      writeScopeDigest: 'fixture-write-scope-digest',
      backend: 'fixture-sandbox',
      workspaceRoot: '/tmp/relay-cleanup-ref',
      userId: 'user-1',
      grantVersion: 1,
      privateProviderState: 'nested-private-must-not-persist',
    },
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    privateProviderState: 'must-not-be-persisted',
    transportGeneration: 7,
  };
  const ref = runtime.sessionCleanupRef('run-cleanup-ref', 'a', resumable);
  assert.deepEqual(ref, {
    refVersion: 2,
    liveKey: 'run-cleanup-ref\0a',
    runId: 'run-cleanup-ref',
    nodeId: 'n1',
    turnId: 'turn-n1-r1-a1',
    handle: 'provider-handle-a',
    handleSource: 'explicit',
    adapterId: 'codex',
    participantId: 'a',
    officialRef: 'thread-official-a',
    officialSessionId: 'official-session-a',
    relaySessionId: 'relay-session-a',
    role: 'worker',
    cwd: '/tmp/relay-cleanup-ref',
    model: 'fixture-model',
    effort: 'low',
    permissionProfile: 'relay-read-only',
    capabilityBinding: {
      adapterId: 'codex',
      version: 'fixture-1',
      evidenceRef: 'fixture://capability',
      configurationEvidenceRef: 'fixture://configuration',
      transport: 'app-server',
      model: 'fixture-model',
      effort: 'low',
      configurationDigest: 'fixture-digest',
    },
    configurationSource: {
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://configuration',
    },
    executionFenceBinding: {
      digest: 'fixture-fence-digest',
      writeScopeDigest: 'fixture-write-scope-digest',
      backend: 'fixture-sandbox',
      workspaceRoot: '/tmp/relay-cleanup-ref',
      userId: 'user-1',
      grantVersion: 1,
    },
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(Object.hasOwn(ref, 'privateProviderState'), false);
  assert.equal(Object.hasOwn(ref, 'transportGeneration'), false);

  const processOnly = {
    adapterId: 'portable-fixture',
    participantId: 'b',
  };
  const processIdentity = runtime.sessionIdentityFor(processOnly);
  const missing = runtime.sessionCleanupRef('run-cleanup-ref', 'b', processOnly);
  assert.equal(missing.refVersion, 2);
  assert.equal(missing.handle, null);
  assert.equal(missing.handleSource, null);
  assert.notEqual(missing.handle, processIdentity);

  const officialOnly = {
    adapterId: 'codex',
    participantId: 'c',
    officialRef: 'thread-official-only',
  };
  const officialRef = runtime.sessionCleanupRef('run-cleanup-ref', 'c', officialOnly);
  assert.equal(officialRef.refVersion, 2);
  assert.equal(officialRef.handle, null);
  assert.equal(officialRef.handleSource, null);
  assert.equal(officialRef.officialRef, 'thread-official-only');
});

test('legacy_synthesized_handle_does_not_mask_real_provider_identity', () => {
  const runtime = new CollabRuntime();
  const legacyRef = {
    adapterId: 'codex',
    participantId: 'a',
    handle: 'thread-legacy-a',
    officialRef: 'thread-legacy-a',
    officialSessionId: null,
    relaySessionId: null,
  };
  const matching = {
    adapterId: 'codex',
    participantId: 'a',
    officialRef: 'thread-legacy-a',
  };
  assert.equal(
    runtime.cleanupSessionIdentityMismatch(legacyRef, matching),
    null,
  );
  assert.deepEqual(
    runtime.cleanupSessionIdentityMismatch(legacyRef, {
      ...matching,
      officialRef: 'thread-other-a',
    }),
    {
      field: 'officialRef',
      expected: 'thread-legacy-a',
      actual: 'thread-other-a',
    },
  );
  assert.equal(
    runtime.cleanupSessionIdentityMismatch(legacyRef, {
      ...matching,
      adapterId: 'other-adapter',
    }).field,
    'adapterId',
  );
  assert.equal(
    runtime.cleanupSessionIdentityMismatch(legacyRef, {
      ...matching,
      participantId: 'b',
    }).field,
    'participantId',
  );
});
