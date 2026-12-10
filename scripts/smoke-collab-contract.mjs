#!/usr/bin/env node
// P1 contract smoke: public tool compatibility, strict action validation,
// trusted identity boundaries, collaboration graph checks, and replayable data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TOOLS, dispatch } from '../src/contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = JSON.parse(
  readFileSync(path.join(ROOT, 'scripts', 'fixtures', 'collab', 'legacy-tools-v1.json'), 'utf8'),
);
const COLLAB_MODULE = new URL('../src/engines/collab/contract.mjs', import.meta.url);

const loadCollab = () => import(COLLAB_MODULE);

const duties = () => ({
  version: 1,
  allowedModes: ['worktree', 'result'],
  participants: [
    {
      participantId: 'codex-backend',
      adapterId: 'codex',
      name: 'worker',
      role: 'backend',
      writeScope: ['src/backend/**'],
    },
    {
      participantId: 'kimi-frontend',
      adapterId: 'kimi-code',
      name: 'worker',
      role: 'frontend',
      writeScope: ['src/frontend/**'],
    },
    {
      participantId: 'claude-audit',
      adapterId: 'claude-code',
      name: 'reviewer',
      role: 'plan-audit-verify-review',
      writeScope: [],
    },
  ],
  dependencies: [
    { before: 'claude-audit', after: 'codex-backend' },
    { before: 'claude-audit', after: 'kimi-frontend' },
  ],
});

const planArgs = ({
  roleOverride = false,
  cycle = false,
  extra = false,
  writeOutOfScope = false,
  missingUserOrder = false,
} = {}) => ({
  root: '/tmp/relay-collab-fixture',
  action: 'plan',
  runId: 'run-1',
  expectedPlanRevision: 0,
  participants: [
    {
      participantId: 'codex-backend',
      adapterId: 'codex',
      name: 'worker',
      role: 'backend',
      writeScope: ['src/backend/**'],
    },
    {
      participantId: 'kimi-frontend',
      adapterId: 'kimi-code',
      name: 'worker',
      role: roleOverride ? 'backend' : 'frontend',
      writeScope: ['src/frontend/**'],
    },
    {
      participantId: 'claude-audit',
      adapterId: 'claude-code',
      name: 'reviewer',
      role: 'plan-audit-verify-review',
      writeScope: [],
    },
  ],
  nodes: [
    {
      nodeId: 'plan-audit',
      participantId: 'claude-audit',
      role: 'plan-audit-verify-review',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: [],
    },
    {
      nodeId: 'backend-build',
      participantId: 'codex-backend',
      role: 'backend',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: cycle ? ['frontend-build'] : missingUserOrder ? [] : ['plan-audit'],
      inputRefs: missingUserOrder ? [] : ['plan-audit'],
      writeScope: ['src/backend/**'],
    },
    {
      nodeId: 'frontend-build',
      participantId: 'kimi-frontend',
      role: 'frontend',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: cycle ? ['backend-build'] : ['plan-audit'],
      inputRefs: ['plan-audit'],
      writeScope: writeOutOfScope ? ['src/backend/**'] : ['src/frontend/**'],
    },
  ],
  requestId: 'request-plan-1',
  ...(extra ? { authority: 'model-self-declared' } : {}),
});

const runContext = () => ({
  trustedChannel: true,
  identity: {
    kind: 'initiator',
    id: 'codex-backend',
    authenticated: true,
  },
  run: {
    runId: 'run-1',
    mode: 'worktree',
    controlRoot: '/tmp/relay-collab-fixture',
    initiatorId: 'codex-backend',
    planRevision: 0,
    constraints: duties(),
    candidates: [
      {
        candidateId: 'candidate-1',
        evidenceDigest: 'sha256:new-candidate',
        status: 'frozen',
      },
    ],
    turns: {
      'turn-current': {
        turnId: 'turn-current',
        nodeId: 'backend-build',
        attempt: 2,
        participantId: 'codex-backend',
        status: 'active',
      },
    },
  },
});

const userContext = (capabilities = {}) => ({
  trustedChannel: true,
  identity: {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  },
  capabilities,
});

const parseToolReceipt = (result) => {
  const text = result?.content?.map((item) => item.text || '').join('\n') || '';
  return JSON.parse(text);
};

const assertRejected = (receipt, code) => {
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.status, 'rejected');
  assert.equal(receipt.code, code);
  assert.equal(receipt.error?.code, code);
};

test('legacy_15_tools_unchanged_and_total_16', async () => {
  const baselineNames = BASELINE.tools.map((tool) => tool.name);
  const currentByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

  assert.equal(BASELINE.tools.length, 15);
  assert.equal(TOOLS.length, 16);
  assert.deepEqual(TOOLS.slice(0, 15).map((tool) => tool.name), baselineNames);
  for (const legacy of BASELINE.tools) {
    assert.deepEqual(currentByName.get(legacy.name), legacy, `${legacy.name} schema changed`);
  }
  assert.deepEqual(
    TOOLS.map((tool) => tool.name),
    [...baselineNames, 'relay_collab'],
  );

  const legacyReceipt = await dispatch('relay_rules', {});
  assert.equal(legacyReceipt.isError, undefined);
  assert.match(legacyReceipt.content[0].text, /R1/);

  const payload = JSON.stringify({ tools: TOOLS });
  let ascii = 0;
  let nonAscii = 0;
  for (const char of payload) {
    if (char.codePointAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  assert.ok(Math.ceil(ascii / 4 + nonAscii * 2) <= 4096, 'tools/list exceeds ~4096 tokens');
});

test('all_collab_actions_have_one_normalized_shape', async () => {
  const { COLLAB_ACTIONS, normalizeCollabRequest } = await loadCollab();
  const participant = {
    participantId: 'fixture-participant',
    adapterId: 'fixture-adapter',
    role: 'fixture-role',
  };
  const node = {
    nodeId: 'fixture-node',
    participantId: 'fixture-participant',
    role: 'fixture-role',
    nodeRevision: 1,
    grantVersion: 1,
    dependsOn: [],
    inputRefs: [],
    writeScope: [],
  };
  const inputs = {
    start: {
      mode: 'result',
      requestId: 'request-start',
      constraints: { version: 1, participants: [participant] },
    },
    plan: {
      runId: 'run-1',
      expectedPlanRevision: 0,
      participants: [participant],
      nodes: [node],
      requestId: 'request-plan',
    },
    status: { runId: 'run-1' },
    send: {
      runId: 'run-1',
      to: 'fixture-participant',
      body: 'fixture body',
      requestId: 'request-send',
    },
    inbox: { runId: 'run-1', recipient: 'fixture-participant' },
    report: {
      runId: 'run-1',
      nodeId: 'fixture-node',
      attempt: 1,
      turnId: 'turn-1',
      outcome: 'wait',
      requestId: 'request-report',
    },
    confirm: {
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:fixture',
      decision: 'accept',
      requestId: 'request-confirm',
    },
    authorize: {
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize',
    },
    resume: { runId: 'run-1', nodeId: 'fixture-node', requestId: 'request-resume' },
    cancel: { runId: 'run-1', requestId: 'request-cancel' },
  };

  assert.deepEqual(Object.keys(inputs), [...COLLAB_ACTIONS]);
  for (const action of COLLAB_ACTIONS) {
    const normalized = normalizeCollabRequest({ root: '/tmp/relay-collab-fixture', action, ...inputs[action] });
    assert.equal(normalized.ok, true, normalized.receipt?.error?.message);
    assert.equal(normalized.request.action, action);
  }
});

test('plan_rejects_role_override', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ roleOverride: true }), runContext());

  assertRejected(receipt, 'user_constraint_violation');
  assert.match(receipt.error.message, /role|role/i);
});

test('plan_rejects_cycles', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ cycle: true }), runContext());

  assertRejected(receipt, 'graph_cycle');
});

test('report_rejects_stale_turn', async () => {
  const { validateCollabRequest } = await loadCollab();
  const context = runContext();
  context.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const receipt = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'report',
      runId: 'run-1',
      nodeId: 'backend-build',
      attempt: 1,
      turnId: 'turn-stale',
      outcome: 'propose',
      requestId: 'request-report-1',
    },
    context,
  );

  assertRejected(receipt, 'stale_turn');
});

test('confirm_rejects_changed_candidate', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:old-candidate',
      decision: 'accept',
      requestId: 'request-confirm-1',
    },
    runContext(),
  );

  assertRejected(receipt, 'candidate_changed');

  const participantContext = runContext();
  participantContext.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const participantConfirmation = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:new-candidate',
      decision: 'accept',
      requestId: 'request-confirm-participant',
    },
    participantContext,
  );
  assertRejected(participantConfirmation, 'unauthorized');
});

test('same_name_participants_are_distinct_and_legal_plan_replays', async () => {
  const { validateCollabRequest } = await loadCollab();
  const first = validateCollabRequest(planArgs(), runContext());
  const reordered = Object.fromEntries(Object.entries(planArgs()).reverse());
  const second = validateCollabRequest(reordered, runContext());

  assert.equal(first.schemaVersion, 1);
  assert.equal(first.status, 'validated');
  assert.equal(first.code, null);
  assert.equal(first.details.request.participants.length, 3);
  assert.equal(
    first.details.request.participants.filter((participant) => participant.name === 'worker').length,
    2,
  );
  assert.equal(first.details.request.participants[0].participantId, 'codex-backend');
  assert.equal(first.details.request.participants[1].participantId, 'kimi-frontend');
  assert.equal(first.details.request.nodes[0].nodeRevision, 1);
  assert.equal(first.details.request.nodes[0].grantVersion, 1);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify(second), JSON.stringify(first));
  assert.match(first.details.idempotencyKey, /^[a-f0-9]{64}$/);
});

test('only_trusted_user_can_write_user_constraints', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = {
    root: '/tmp/relay-collab-fixture',
    action: 'start',
    mode: 'worktree',
    task: 'T900',
    constraints: duties(),
    requestId: 'request-start-1',
  };
  const modelContext = runContext();
  const denied = validateCollabRequest(args, modelContext);
  const allowed = validateCollabRequest(args, userContext());

  assertRejected(denied, 'unauthorized');
  assert.equal(allowed.status, 'validated');
  assert.equal(allowed.code, null);

  const authorizeContext = {
    ...userContext(),
    run: runContext().run,
  };
  const approval = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'authorize',
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize-1',
    },
    authorizeContext,
  );
  assert.equal(approval.status, 'validated');
  assert.equal(approval.code, null);

  const missingRun = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'authorize',
      runId: 'run-missing',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize-missing',
    },
    authorizeContext,
  );
  assertRejected(missingRun, 'not_found');

  const modelApproval = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'authorize',
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize-model',
    },
    runContext(),
  );
  assertRejected(modelApproval, 'unauthorized');
});

test('unsupported_mode_and_action_extra_fields_are_rejected', async () => {
  const {
    COLLAB_STATUSES,
    normalizeCollabRequest,
    validateCollabRequest,
  } = await loadCollab();

  const unsupportedMode = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'start',
      mode: 'daemon',
      constraints: duties(),
      requestId: 'request-mode-1',
    },
    userContext(),
  );
  assertRejected(unsupportedMode, 'unsupported_mode');

  const unknownAction = normalizeCollabRequest({
    root: '/tmp/relay-collab-fixture',
    action: 'launch',
    requestId: 'request-action-1',
  });
  assertRejected(unknownAction.receipt, 'unsupported_action');

  const extraField = validateCollabRequest(planArgs({ extra: true }), runContext());
  assertRejected(extraField, 'extra_field');

  assert.equal(COLLAB_STATUSES.ACCEPTED, 'accepted');
  assert.equal(COLLAB_STATUSES.COMPLETED, 'completed');
  assert.equal(COLLAB_STATUSES.EFFECT_UNKNOWN, 'effect_unknown');
});

test('user_write_scope_override_is_rejected', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ writeOutOfScope: true }), runContext());

  assertRejected(receipt, 'user_constraint_violation');
});

test('user_order_override_is_rejected', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ missingUserOrder: true }), runContext());

  assertRejected(receipt, 'user_constraint_violation');
});

test('node_model_override_cannot_bypass_user_constraint', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = planArgs();
  args.participants[0] = {
    ...args.participants[0],
    model: 'user-selected-model',
    effort: 'high',
  };
  args.nodes[1] = {
    ...args.nodes[1],
    model: 'node-override-model',
    effort: 'high',
  };
  const context = runContext();
  context.run.constraints.participants[0] = {
    ...context.run.constraints.participants[0],
    model: 'user-selected-model',
    effort: 'high',
  };
  context.capabilities = {
    codex: {
      adapterId: 'codex',
      verified: true,
      version: 'fixture',
      evidenceRef: 'fixture://verified-capability',
      models: ['user-selected-model', 'node-override-model'],
      supportsEffort: true,
      efforts: ['high'],
    },
  };

  const receipt = validateCollabRequest(args, context);
  assertRejected(receipt, 'user_constraint_violation');
});

test('send_and_control_actions_enforce_recipient_and_operator_scope', async () => {
  const { validateCollabRequest } = await loadCollab();
  const unknownRecipient = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'send',
      runId: 'run-1',
      to: 'not-a-participant',
      body: 'fixture message',
      requestId: 'request-send-unknown',
    },
    runContext(),
  );
  assertRejected(unknownRecipient, 'unknown_reference');

  const participantContext = runContext();
  participantContext.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const participantCancel = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'cancel',
      runId: 'run-1',
      requestId: 'request-cancel-participant',
    },
    participantContext,
  );
  assertRejected(participantCancel, 'unauthorized');

  const wrongInbox = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'inbox',
      runId: 'run-1',
      recipient: 'claude-audit',
    },
    participantContext,
  );
  assertRejected(wrongInbox, 'unauthorized');
});

test('kimi_effort_preserves_capability_unsupported', async () => {
  const { validateCollabRequest } = await loadCollab();
  const constraints = duties();
  constraints.participants[1] = {
    ...constraints.participants[1],
    model: 'kimi-k2',
    effort: 'high',
  };
  const receipt = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'start',
      mode: 'result',
      constraints,
      requestId: 'request-capability-1',
    },
    userContext({
      'kimi-code': {
        verified: true,
        version: '2.9.1',
        models: ['kimi-k2'],
        supportsEffort: false,
      },
    }),
  );

  assertRejected(receipt, 'capability_unsupported');
  assert.match(receipt.error.message, /effort/i);
  assert.doesNotMatch(receipt.error.message, /default|fallback/i);
});

test('mcp_and_cli_return_shared_machine_receipts_and_reject_extra_fields', async () => {
  const unavailable = await dispatch('relay_collab', { action: 'status', runId: 'run-1' });
  assert.equal(unavailable.isError, true);
  const unavailableReceipt = parseToolReceipt(unavailable);
  assert.equal(unavailableReceipt.schemaVersion, 1);
  assert.equal(unavailableReceipt.status, 'unavailable');
  assert.equal(unavailableReceipt.code, 'coordinator_unavailable');

  const unknown = await dispatch('relay_collab', { action: 'launch' });
  assert.equal(unknown.isError, true);
  assertRejected(parseToolReceipt(unknown), 'unsupported_action');

  const extra = await dispatch('relay_collab', {
    action: 'status',
    runId: 'run-1',
    thatWasNotInTheContract: true,
  });
  assert.equal(extra.isError, true);
  assertRejected(parseToolReceipt(extra), 'extra_field');

  const cli = spawnSync(
    process.execPath,
    [path.join(ROOT, 'src', 'cli.mjs'), 'relay_collab', '--json', '{"action":"launch"}'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(cli.status, 1, cli.stderr);
  assertRejected(JSON.parse(cli.stdout), 'unsupported_action');

  const cliExtra = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'src', 'cli.mjs'),
      'relay_collab',
      '--json',
      '{"action":"status","runId":"run-1","thatWasNotInTheContract":true}',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(cliExtra.status, 2);
  assert.match(cliExtra.stderr, /unknown parameter|未知参数/i);
  assert.match(cliExtra.stderr, /thatWasNotInTheContract/);
});

test('adapter_operation_contract_is_explicit_and_fail_closed', async () => {
  const {
    ADAPTER_OPERATIONS,
    normalizeAdapterCapability,
  } = await loadCollab();

  assert.deepEqual(ADAPTER_OPERATIONS, [
    'probe',
    'openSession',
    'resumeSession',
    'startTurn',
    'readEvents',
    'respondPermission',
    'cancelTurn',
    'closeSession',
  ]);
  const accepted = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    operations: [...ADAPTER_OPERATIONS],
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.capability.verified, true);
  const rejected = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    operations: ['openSession', 'inventedOperation'],
  });
  assertRejected(rejected.receipt, 'invalid_request');
  assert.match(rejected.receipt.error.message, /inventedOperation/);
});
