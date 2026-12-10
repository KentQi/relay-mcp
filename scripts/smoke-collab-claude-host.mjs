#!/usr/bin/env node
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = realpathSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'));
const HOST_SESSION_ID = '9fbb2f00-bf9b-468f-a7bb-44a9ac62b0fc';
const RECEIPT_KEYS = ['ok', 'result', 'session', 'status', 'turn'];

const loadHostAdapter = async () => {
  let module;
  try {
    module = await import('../src/engines/collab/adapters/claude-permission-host.mjs');
  } catch (error) {
    assert.fail(`Claude permission host adapter is missing: ${error?.message || error}`);
  }
  assert.equal(typeof module.createClaudePermissionHostAdapter, 'function');
  return module;
};

const trustedProfile = () => ({
  status: 'ready',
  verified: true,
  version: '2.1.325',
  evidenceRef: 'measured:claude-code:2.1.325:permission-host',
  authentication: {
    status: 'authenticated',
    evidenceRef: 'measured:claude-code:2.1.325:authentication',
  },
  models: ['fixture-model'],
  allowedTools: ['Read'],
});

const executionFence = () => ({
  verified: true,
  backend: 'fixture-execution-fence',
  workspaceRoot: ROOT,
  writeScope: ['src/**'],
  userId: 'user-1',
  grantVersion: 7,
  wrapInvocation({ binary, args, argv }) {
    return { binary, args: [...args], argv: [...argv] };
  },
});

const jsonl = (events) =>
  `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

const completionEvents = (sessionId, text = 'proposal') => [
  { type: 'system', subtype: 'init', session_id: sessionId },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify({ outcome: 'propose', body: { text } }),
    session_id: sessionId,
    permission_denials: [],
  },
];

const openSession = async (adapter) => {
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence(),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, opened.message);
  assert.equal(opened.status, 'ready');
  assert.deepEqual(Object.keys(opened).sort(), RECEIPT_KEYS);
  assert.equal(opened.session.officialRef, HOST_SESSION_ID);
  assert.equal(opened.turn, null);
  assert.equal(opened.result, null);
  return opened.session;
};

const promptDecision = (mcpResult) => {
  assert.equal(Array.isArray(mcpResult.content), true);
  assert.equal(mcpResult.content[0].type, 'text');
  return JSON.parse(mcpResult.content[0].text);
};

const trustedDecision = (permission, overrides = {}) => ({
  decision: 'allow',
  trustedChannel: true,
  actor: { kind: 'user', id: 'user-1', authenticated: true },
  runId: permission.runId,
  turnId: permission.turnId,
  approvalId: permission.permissionRequestId,
  grantVersion: permission.grantVersion,
  actionDigest: permission.actionDigest,
  expiresAt: permission.expiresAt,
  ...overrides,
});

test('claude_host_builds_locked_down_argv_and_reuses_native_session', async () => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const invocations = [];
  const adapter = createClaudePermissionHostAdapter({
    binary: '/fixture/claude',
    profile: trustedProfile(),
    runCommand: async (invocation) => {
      invocations.push(invocation);
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl(completionEvents(HOST_SESSION_ID, `turn-${invocations.length}`)),
        stderr: '',
      };
    },
  });
  const session = await openSession(adapter);
  const capability = adapter.getCapability();
  assert.equal(capability.operations.includes('respondPermission'), true);
  assert.equal(capability.operations.includes('cancelTurn'), false);

  const first = await adapter.startTurn(session, {
    runId: 'run-1',
    turnId: 'turn-1',
    messages: [{ messageId: 'msg-1', body: 'audit the fixture' }],
    inputRefs: [],
  });
  assert.equal(first.ok, true, first.message);
  assert.equal(first.status, 'completed');
  assert.deepEqual(Object.keys(first).sort(), RECEIPT_KEYS);
  assert.equal(first.session.officialRef, HOST_SESSION_ID);
  assert.equal(first.turn.turnId, 'turn-1');
  assert.equal(first.result.summary.body.text, 'turn-1');

  const resumed = await adapter.resumeSession(session, {
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
  });
  assert.equal(resumed.ok, true, resumed.message);
  assert.equal(resumed.status, 'resumed');
  assert.deepEqual(Object.keys(resumed).sort(), RECEIPT_KEYS);
  assert.deepEqual(resumed.result, { mode: 'native', officialRef: HOST_SESSION_ID });

  const second = await adapter.startTurn(resumed.session, {
    runId: 'run-1',
    turnId: 'turn-2',
    messages: [{ messageId: 'msg-2', body: 'audit again' }],
    inputRefs: [],
  });
  assert.equal(second.ok, true, second.message);
  assert.equal(second.status, 'completed');

  const firstArgs = invocations[0].args;
  assert.equal(firstArgs.includes('--session-id'), true);
  assert.equal(firstArgs.includes(HOST_SESSION_ID), true);
  assert.equal(firstArgs.includes('--resume'), false);
  assert.equal(firstArgs.includes('--permission-mode'), true);
  assert.equal(firstArgs[firstArgs.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(firstArgs[firstArgs.indexOf('--permission-prompts') + 1], 'host');
  assert.equal(
    firstArgs[firstArgs.indexOf('--permission-prompt-tool') + 1],
    'mcp__fixture__decide',
  );
  assert.equal(firstArgs[firstArgs.indexOf('--tools') + 1], 'Read');
  assert.equal(firstArgs[firstArgs.indexOf('--setting-sources') + 1], 'user');
  assert.equal(firstArgs.includes('--strict-mcp-config'), true);
  assert.equal(firstArgs.includes('--dangerously-skip-permissions'), false);
  assert.equal(firstArgs.includes('Bash'), false);

  const settings = JSON.parse(firstArgs[firstArgs.indexOf('--settings') + 1]);
  assert.deepEqual(settings, {
    disableAllHooks: true,
    permissions: { ask: ['Read'] },
  });
  const mcpConfig = JSON.parse(firstArgs[firstArgs.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['fixture']);
  assert.equal(mcpConfig.mcpServers.fixture.command, process.execPath);
  assert.equal(mcpConfig.mcpServers.fixture.args.at(-1), '--mcp-broker');
  const brokerToken =
    mcpConfig.mcpServers.fixture.env.RELAY_CLAUDE_PERMISSION_TOKEN;
  assert.equal(first.turn.audit.argv.includes(brokerToken), false);
  assert.equal(JSON.stringify(first.turn.audit).includes(brokerToken), false);

  const secondArgs = invocations[1].args;
  assert.equal(secondArgs.includes('--resume'), true);
  assert.equal(secondArgs[secondArgs.indexOf('--resume') + 1], HOST_SESSION_ID);
  assert.equal(secondArgs.includes('--session-id'), false);
});

test('claude_host_probe_verifies_the_local_binary_and_returns_capability_evidence', async () => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const invocations = [];
  const adapter = createClaudePermissionHostAdapter({
    binary: '/fixture/claude',
    profile: trustedProfile(),
    runCommand: async (invocation) => {
      invocations.push(invocation);
      return {
        exitCode: 0,
        signal: null,
        stdout: '2.1.325 (Claude Code)\n',
        stderr: '',
      };
    },
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: ROOT,
  });
  assert.equal(probed.ok, true, probed.result?.message);
  assert.equal(probed.status, 'ready');
  assert.deepEqual(invocations[0].args, ['--version']);
  assert.equal(invocations[0].cwd, ROOT);
  assert.equal(probed.capability.adapterId, 'claude-code-permission-host');
  assert.equal(probed.capability.version, '2.1.325');
  assert.equal(probed.capability.evidenceRef, trustedProfile().evidenceRef);
  assert.equal(probed.capability.operations.includes('cancelTurn'), false);
});

test('claude_host_rejects_session_bindings_that_disagree_with_the_execution_guard', async () => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const adapter = createClaudePermissionHostAdapter({
    binary: '/fixture/claude',
    profile: trustedProfile(),
    runCommand: async () => assert.fail('a rejected session must not start a transport'),
  });
  const base = {
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence(),
    sessionId: HOST_SESSION_ID,
  };

  const changedUser = await adapter.openSession({ ...base, userId: 'user-2' });
  assert.equal(changedUser.ok, false);
  assert.equal(changedUser.result.code, 'user_constraint_violation');

  const changedGrant = await adapter.openSession({ ...base, grantVersion: 8 });
  assert.equal(changedGrant.ok, false);
  assert.equal(changedGrant.result.code, 'grant_version_changed');

  const changedScope = await adapter.openSession({ ...base, writeScope: ['test/**'] });
  assert.equal(changedScope.ok, false);
  assert.equal(changedScope.result.code, 'write_scope_changed');
});

test('claude_host_allows_one_read_and_denies_another_in_the_same_turn', async () => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const firstInput = { file_path: `${ROOT}/a.txt` };
  const secondInput = { file_path: `${ROOT}/b.txt` };
  const returnedDecisions = [];
  const adapter = createClaudePermissionHostAdapter({
    binary: '/fixture/claude',
    profile: trustedProfile(),
    runCommand: async (invocation) => {
      returnedDecisions.push(promptDecision(await invocation.permissionRequest({
        tool_name: 'Read',
        input: firstInput,
      })));
      returnedDecisions.push(promptDecision(await invocation.permissionRequest({
        tool_name: 'Read',
        input: secondInput,
      })));
      return {
        exitCode: 0,
        signal: null,
        stdout: jsonl([
          { type: 'system', subtype: 'init', session_id: HOST_SESSION_ID },
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: JSON.stringify({ outcome: 'propose', body: { audited: 1 } }),
            session_id: HOST_SESSION_ID,
            permission_denials: [{
              tool_name: 'Read',
              tool_use_id: 'toolu-denied',
              input: secondInput,
            }],
          },
        ]),
        stderr: '',
      };
    },
  });
  const session = await openSession(adapter);

  const pending = await adapter.startTurn(session, {
    runId: 'run-1',
    turnId: 'turn-permissions',
    messages: [{ messageId: 'msg-permissions', body: 'read two fixture files' }],
    inputRefs: [],
  });
  assert.equal(pending.ok, true, JSON.stringify(pending));
  assert.equal(pending.status, 'permission_required');
  assert.deepEqual(Object.keys(pending).sort(), RECEIPT_KEYS);
  assert.equal(pending.result, null);
  assert.equal(pending.turn.permissionRequests.length, 1);

  const first = pending.turn.permissionRequests[0];
  assert.equal(first.toolName, 'Read');
  assert.deepEqual(first.input, firstInput);
  assert.equal(first.runId, 'run-1');
  assert.equal(first.turnId, 'turn-permissions');
  assert.equal(first.grantVersion, 7);
  assert.match(first.actionDigest, /^sha256:[a-f0-9]{64}$/);

  const next = await adapter.respondPermission(
    first,
    trustedDecision(first),
  );
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.status, 'permission_required');
  assert.equal(next.turn.permissionRequests.length, 2);
  const second = next.turn.permissionRequests[1];
  assert.equal(second.toolName, 'Read');
  assert.deepEqual(second.input, secondInput);
  assert.notEqual(second.actionDigest, first.actionDigest);

  const completed = await adapter.respondPermission(second, trustedDecision(second, {
    decision: 'deny',
  }));
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.result.permissionDenials, [{
    tool_name: 'Read',
    tool_use_id: 'toolu-denied',
    input: secondInput,
  }]);

  assert.deepEqual(returnedDecisions, [
    { behavior: 'allow', updatedInput: firstInput },
    { behavior: 'deny', message: 'Denied by Relay user' },
  ]);

  const reused = await adapter.respondPermission(second, trustedDecision(second, {
    decision: 'deny',
  }));
  assert.equal(reused.ok, false);
  assert.equal(reused.result.code, 'approval_consumed');
});
