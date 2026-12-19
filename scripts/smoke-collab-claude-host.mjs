#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {
  collabConstraintsDigest,
  normalizeAdapterCapability,
} from '../src/engines/collab/contract.mjs';
import {
  createPermissionBroker,
} from '../src/engines/collab/adapters/claude-permission-broker.mjs';
import {
  createFakeClaudeOfficialHost as createFakeClaude,
} from './fixtures/collab/fake-claude-official-host.mjs';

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
  return {
    ...module,
    createClaudePermissionHostAdapter: (options) => module.createClaudePermissionHostAdapter({
      probeCommand: module.defaultRunCommand,
      runCommand: module.defaultRunCommand,
      ...options,
    }),
  };
};

const trustedProfile = () => ({
  status: 'ready',
  verified: true,
  version: '2.1.325',
  evidenceRef: 'measured:claude-code:2.1.325:permission-host',
  models: ['fixture-model'],
  allowedTools: ['Read'],
  supportsEffort: true,
  efforts: ['high'],
});

const executionFence = (onInvocation = null) => ({
  verified: true,
  backend: 'fixture-execution-fence',
  workspaceRoot: ROOT,
  writeScope: ['src/**'],
  userId: 'user-1',
  grantVersion: 7,
  wrapInvocation({ binary, args, argv }) {
    const invocation = { binary, args: [...args], argv: [...argv] };
    onInvocation?.(invocation);
    return invocation;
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

const measureAdapter = async (adapter) => {
  if (adapter.getCapability().verified === true) return;
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.status, 'ready');
};

const openSession = async (adapter) => {
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    effort: 'high',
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

const waitFor = async (
  predicate,
  { timeoutMs = 4000, intervalMs = 25, message = 'condition was not met' } = {},
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(message);
};

const within = async (value, timeoutMs, message) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    Promise.resolve(value).then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const mcpServerFromAudit = (turn) => {
  const argv = turn?.audit?.argv;
  assert.equal(Array.isArray(argv), true);
  const index = argv.indexOf('--mcp-config');
  assert.notEqual(index, -1);
  const config = JSON.parse(argv[index + 1]);
  const [serverName] = Object.keys(config.mcpServers);
  return {
    config,
    serverName,
    server: config.mcpServers[serverName],
  };
};

const callBrokerSocket = ({ socketPath, payload }) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)));
    });
    socket.on('error', reject);
  });

const connectBrokerProvider = ({ socketPath, payload }) => {
  const socket = net.createConnection({ path: socketPath });
  let buffer = '';
  let settled = false;
  const response = new Promise((resolve, reject) => {
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0 || settled) return;
      settled = true;
      resolve(JSON.parse(buffer.slice(0, newline)));
    });
    socket.on('error', (error) => {
      if (!settled) reject(error);
    });
    socket.on('close', () => {
      if (!settled) reject(new Error('permission provider closed before broker response'));
    });
  });
  return { socket, response };
};

const beginClaudeBrokerPermission = async ({
  adapter,
  session,
  invocations,
  turnId,
  nodeId,
}) => {
  const turnPromise = adapter.startTurn(session, {
    runId: 'run-1',
    nodeId,
    turnId,
    messages: [{ messageId: `msg-${turnId}`, body: 'request the controlled permission' }],
    inputRefs: [],
  });
  await waitFor(
    () => invocations.length > 0,
    { message: 'Claude turn did not create its permission broker' },
  );
  const { server, serverName } = mcpServerFromAudit({
    audit: { argv: invocations.at(-1).argv },
  });
  const input = { file_path: path.join(ROOT, `${turnId}.txt`) };
  const provider = connectBrokerProvider({
    socketPath: server.env.RELAY_CLAUDE_PERMISSION_SOCKET,
    payload: {
      protocolVersion: 1,
      token: server.env.RELAY_CLAUDE_PERMISSION_TOKEN,
      serverName,
      mcpToolName: server.env.RELAY_CLAUDE_PERMISSION_TOOL,
      runId: server.env.RELAY_CLAUDE_PERMISSION_RUN,
      nodeId: server.env.RELAY_CLAUDE_PERMISSION_NODE,
      sessionId: server.env.RELAY_CLAUDE_PERMISSION_SESSION,
      turnId: server.env.RELAY_CLAUDE_PERMISSION_TURN,
      requestedToolName: 'Read',
      input,
      mcpToolUseId: `toolu-${turnId}`,
      actionDigest: collabConstraintsDigest({ tool_name: 'Read', input }),
    },
  });
  const pending = await turnPromise;
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  return { pending, provider };
};

const createDeferredPermissionBroker = ({
  request,
  closeDelayMs = 0,
}) => {
  let permissionHandler = null;
  let responseWriteObserver = null;
  let resolveCreated;
  const created = new Promise((resolve) => {
    resolveCreated = resolve;
  });
  const brokerFactory = async ({ onPermission }) => {
    permissionHandler = onPermission;
    resolveCreated();
    return {
      socketPath: path.join(os.tmpdir(), 'relay-deferred-permission.sock'),
      statePath: null,
      directory: null,
      close: async () => {
        if (closeDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, closeDelayMs));
        }
      },
    };
  };
  const issuePermission = async () => {
    await created;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof permissionHandler, 'function');
    return permissionHandler(request, (observer) => {
      responseWriteObserver = observer;
    });
  };
  return {
    brokerFactory,
    issuePermission,
    reportResponseWrite(evidence) {
      responseWriteObserver?.(evidence);
    },
  };
};

test('claude_host_builds_locked_down_argv_and_reuses_native_session', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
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
  assert.equal(capability.operations.includes('cancelTurn'), true);

  const first = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-1',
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
    nodeId: 'node-1',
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
    'mcp__relay_permission__decide',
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
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['relay_permission']);
  assert.equal(mcpConfig.mcpServers.relay_permission.command, process.execPath);
  assert.equal(mcpConfig.mcpServers.relay_permission.args.at(-1), '--mcp-broker');
  const brokerToken =
    mcpConfig.mcpServers.relay_permission.env.RELAY_CLAUDE_PERMISSION_TOKEN;
  assert.equal(first.turn.audit.argv.includes(brokerToken), false);
  assert.equal(JSON.stringify(first.turn.audit).includes(brokerToken), false);

  const secondArgs = invocations[1].args;
  assert.equal(secondArgs.includes('--resume'), true);
  assert.equal(secondArgs[secondArgs.indexOf('--resume') + 1], HOST_SESSION_ID);
  assert.equal(secondArgs.includes('--session-id'), false);
});

test('claude_host_rejects_session_bindings_that_disagree_with_the_execution_guard', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => assert.fail('a rejected session must not start a transport'),
  });
  await measureAdapter(adapter);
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

test('claude_permission_broker_cli_answers_mcp_initialize_and_lists_relay_tool', async () => {
  const modulePath = path.join(
    ROOT,
    'src/engines/collab/adapters/claude-permission-host.mjs',
  );
  const messages = [
    {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/list',
      params: { padding: 'x'.repeat(512 * 1024) },
    },
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'relay-focused-test', version: '1.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ];
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [modulePath, '--mcp-broker'], {
      cwd: ROOT,
      env: {
        ...process.env,
        RELAY_CLAUDE_PERMISSION_SOCKET: path.join(ROOT, '.missing-broker.sock'),
        RELAY_CLAUDE_PERMISSION_TOKEN: 'red-test-token',
        RELAY_CLAUDE_PERMISSION_SERVER: 'relay_permission',
        RELAY_CLAUDE_PERMISSION_TOOL: 'decide',
        RELAY_CLAUDE_PERMISSION_RUN: 'run-red',
        RELAY_CLAUDE_PERMISSION_NODE: 'node-red',
        RELAY_CLAUDE_PERMISSION_SESSION: HOST_SESSION_ID,
        RELAY_CLAUDE_PERMISSION_TURN: 'turn-red',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (exitCode, signal) => {
      resolve({ stdout, stderr, exitCode, signal });
    });
    child.stdin.end(`${messages.map((message) => JSON.stringify(message)).join('\n')}\n`);
  });

  assert.equal(result.stderr, '');
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  const responses = result.stdout.map((line) => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].error.code, -32600);
  assert.equal(responses[1].id, 1);
  assert.deepEqual(
    responses[1].result.capabilities.tools,
    {},
  );
  assert.equal(responses[2].id, 2);
  assert.deepEqual(
    responses[2].result.tools.map((tool) => tool.name),
    ['decide'],
  );
});

test('claude_host_rehydrates_a_structured_clone_of_the_managed_session', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => assert.fail('rehydrate must not start a transport'),
  });
  const session = await openSession(adapter);
  const ledgerSession = structuredClone(session);
  const resumed = await adapter.resumeSession(ledgerSession, {
    runId: ledgerSession.runId,
    participantId: ledgerSession.participantId,
    role: ledgerSession.role,
    cwd: ledgerSession.cwd,
    writeScope: ledgerSession.writeScope,
    grantVersion: ledgerSession.grantVersion,
    userId: ledgerSession.userId,
    model: ledgerSession.model,
    effort: ledgerSession.effort,
    officialRef: ledgerSession.officialRef,
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.session.sessionIdentity, session.sessionIdentity);
});

test('claude_host_resume_after_daemon_restart_requests_context_rebuild', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const first = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
  });
  const session = await openSession(first);
  const restarted = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
  });
  await measureAdapter(restarted);
  const resumed = await restarted.resumeSession(structuredClone(session), {
    runId: session.runId,
    participantId: session.participantId,
    role: session.role,
    cwd: session.cwd,
  });
  assert.equal(resumed.ok, false, JSON.stringify(resumed));
  assert.equal(resumed.result.code, 'native_resume_unavailable');
});

test('claude_host_declares_cancel_turn_and_rejects_an_unknown_turn', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => assert.fail('invalid cancellation must not start a transport'),
  });
  await openSession(adapter);

  const rejected = await adapter.cancelTurn(null);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.result.code, 'invalid_request');
  assert.equal(adapter.getCapability().operations.includes('cancelTurn'), true);
});

const assertClaudeFollowUp = async (t, delayDelivery) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'two-reads');
  let releaseFirst;
  const permissionBrokerFactory = (options) => createPermissionBroker({
    ...options,
    onPermission(request, observe) {
      if (!releaseFirst) {
        return options.onPermission(request, (observer) => observe((evidence) => {
          releaseFirst = () => observer(evidence);
        }));
      }
      const response = options.onPermission(request, observe);
      releaseFirst();
      return response;
    },
  });
  const adapter = createClaudePermissionHostAdapter({
    ...(delayDelivery ? { permissionBrokerFactory } : {}),
    binary: fake.binary,
    profile: trustedProfile(),
    env: { RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario },
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  const session = await openSession(adapter);
  const pending = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-1',
    turnId: 'turn-real-broker',
    messages: [{ messageId: 'msg-real', body: 'request two reads' }],
    inputRefs: [],
  });
  assert.equal(pending.ok, true, JSON.stringify(pending));
  assert.equal(
    pending.status,
    'permission_required',
    JSON.stringify(pending.result || pending.turn?.events),
  );
  assert.equal(pending.turn.permissionRequests.length, 1);
  assert.equal(adapter.getPendingPermissionCount(), 1);

  const first = pending.turn.permissionRequests[0];
  assert.equal(pending.permissionRequests.length, 1);
  assert.equal(pending.permissionRequests[0], first);
  assert.equal(first.action.kind, 'file_read');
  assert.ok(pending.turn.events.some(
    (event) => event.type === 'permission_request' && event.data === first,
  ));
  const changedDigest = await adapter.respondPermission(
    first,
    trustedDecision(first, { actionDigest: `sha256:${'0'.repeat(64)}` }),
  );
  assert.equal(changedDigest.ok, false);
  assert.equal(changedDigest.result.code, 'permission_binding_mismatch');
  const changedActor = await adapter.respondPermission(
    first,
    trustedDecision(first, {
      actor: { kind: 'user', id: 'user-2', authenticated: true },
    }),
  );
  assert.equal(changedActor.ok, false);
  assert.equal(changedActor.result.code, 'unauthorized');
  const next = await adapter.respondPermission(first, trustedDecision(first));
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(
    next.status,
    'permission_required',
    JSON.stringify({
      status: next.status,
      requests: next.turn?.permissionRequests,
      result: next.result,
      events: next.turn?.events,
    }),
  );

  const second = next.turn.permissionRequests[1];
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].type, 'permission_request');
  assert.equal(next.events[0].turnId, pending.turn.turnId);
  assert.deepEqual(next.events[0].data, second);
  assert.deepEqual(next.permissionRequests, [second]);
  assert.equal(next.permissionRequests[0], second);
  assert.equal(next.turn.events.filter((event) => event.type === 'authorization_ack').length, 1);
  const completed = await adapter.respondPermission(second, trustedDecision(second, {
    decision: 'deny',
  }));
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result.summary.outcome, 'propose');
  assert.equal(completed.turn.continuationRequestId, second.permissionRequestId);
  assert.equal(completed.turn.sessionId, session.relaySessionId);
  assert.equal(completed.turn.continuationTermination.exited, true);
  assert.equal(completed.turn.continuationTermination.stopReason, 'end_turn');
  assert.equal(adapter.getPendingPermissionCount(), 0);
  assert.equal(
    completed.turn.permissionRequests.every((item) => item.status !== 'pending'),
    true,
  );

  const calls = completed.result.summary.calls;
  assert.equal(calls.length, 2);
  assert.deepEqual(
    JSON.parse(calls[0].content[0].text),
    {
      behavior: 'allow',
      updatedInput: { file_path: `${ROOT}/a.txt` },
    },
  );
  assert.deepEqual(
    JSON.parse(calls[1].content[0].text),
    {
      behavior: 'deny',
      message: 'Denied by Relay user',
    },
  );
  const reused = await adapter.respondPermission(
    second,
    trustedDecision(second, { decision: 'deny' }),
  );
  assert.equal(reused.ok, false);
  assert.equal(reused.result.code, 'approval_consumed');
};

test('claude_host_bridges_real_mcp_tools_calls_to_exact_permission_decisions', (t) => assertClaudeFollowUp(t, false));
test('claude_preserves_second_request_during_permission_write', (t) => assertClaudeFollowUp(t, true));

test('claude_host_disconnect_before_authorization_records_no_ack', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  let settleRun;
  const runResult = new Promise((resolve) => {
    settleRun = resolve;
  });
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => runResult,
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const { pending, provider } = await beginClaudeBrokerPermission({
    adapter,
    session: opened.session,
    invocations,
    turnId: 'turn-disconnect-before-ack',
    nodeId: 'node-disconnect-before-ack',
  });
  provider.response.catch(() => {});
  const providerClosed = new Promise((resolve) => provider.socket.once('close', resolve));
  provider.socket.destroy();
  await providerClosed;

  const permission = pending.turn.permissionRequests[0];
  const authorization = adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'allow' }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  settleRun({
    exitCode: 1,
    signal: null,
    stdout: jsonl([{
      type: 'system',
      subtype: 'init',
      session_id: HOST_SESSION_ID,
    }]),
    stderr: 'provider socket closed before authorization',
  });
  const failed = await authorization;
  assert.equal(failed.status, 'effect_unknown', JSON.stringify(failed));
  assert.equal(failed.result.code, 'permission_response_not_written');
  assert.equal(failed.result.details.written, false);
  const ack = failed.turn.events.find((event) => event.type === 'authorization_ack');
  assert.equal(
    ack,
    undefined,
    'a closed provider connection must not produce an authorization ACK',
  );
});

test('claude_permission_delivery_is_bounded_when_broker_never_reports', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  const turnId = 'turn-delivery-timeout';
  const toolUseId = 'toolu-delivery-timeout';
  const deferredBroker = createDeferredPermissionBroker({
    request: {
      tool_name: 'Read',
      input: { file_path: path.join(ROOT, 'delivery-timeout.txt') },
      tool_use_id: toolUseId,
    },
  });
  let settleRun;
  let runSettled = false;
  const runResult = new Promise((resolve) => {
    settleRun = resolve;
  });
  const finishRun = () => {
    if (runSettled) return;
    runSettled = true;
    settleRun({
      exitCode: 0,
      signal: null,
      stdout: jsonl([{
        type: 'system',
        subtype: 'init',
        session_id: HOST_SESSION_ID,
      }]),
      stderr: '',
    });
  };
  t.after(finishRun);
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async (invocation) => {
      invocations.push(invocation);
      return runResult;
    },
    permissionBrokerFactory: deferredBroker.brokerFactory,
    responseDeliveryTimeoutMs: 80,
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const startTurn = adapter.startTurn(opened.session, {
    runId: 'run-1',
    nodeId: 'node-delivery-timeout',
    turnId,
    messages: [{ messageId: 'msg-delivery-timeout', body: 'wait for a bounded delivery' }],
    inputRefs: [],
  });
  const permissionResponse = deferredBroker.issuePermission();
  permissionResponse.catch(() => {});
  const pending = await within(
    startTurn,
    1000,
    'deferred permission broker was not invoked',
  );
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const permission = pending.turn.permissionRequests[0];

  const startedAt = Date.now();
  const authorization = adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'allow' }),
  );
  const failed = await within(
    authorization,
    600,
    'permission response delivery was not bounded by its independent timeout',
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.status, 'effect_unknown', JSON.stringify(failed));
  assert.equal(failed.result.code, 'permission_response_not_written');
  assert.equal(failed.result.details.error, 'response_delivery_timeout');
  assert.ok(elapsedMs >= 50, `delivery settled too early: ${elapsedMs}ms`);
  assert.ok(elapsedMs < 500, `delivery exceeded its bounded window: ${elapsedMs}ms`);
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a timed-out delivery must not produce an authorization ACK',
  );

  deferredBroker.reportResponseWrite({
    written: true,
    toolUseId,
    officialRequestId: toolUseId,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a late delivery result must not overwrite the timeout',
  );

  finishRun();
  await waitFor(() => opened.session.activeTurn === null);
});

test('claude_permission_delivery_fails_closed_when_broker_terminates', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  const turnId = 'turn-delivery-cancelled';
  const toolUseId = 'toolu-delivery-cancelled';
  const closeDelayMs = 500;
  const deferredBroker = createDeferredPermissionBroker({
    request: {
      tool_name: 'Read',
      input: { file_path: path.join(ROOT, 'delivery-cancelled.txt') },
      tool_use_id: toolUseId,
    },
    closeDelayMs,
  });
  let settleRun;
  let runSettled = false;
  const runResult = new Promise((resolve) => {
    settleRun = resolve;
  });
  const finishRun = () => {
    if (runSettled) return;
    runSettled = true;
    settleRun({
      exitCode: null,
      signal: 'SIGTERM',
      stdout: jsonl([{
        type: 'system',
        subtype: 'init',
        session_id: HOST_SESSION_ID,
      }]),
      stderr: '',
    });
  };
  t.after(finishRun);
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async (invocation) => {
      invocations.push(invocation);
      invocation.onSpawn?.({
        pid: 424242,
        terminate: () => finishRun(),
        evidence: () => ({
          pid: 424242,
          exited: runSettled,
          exitCode: null,
          signal: 'SIGTERM',
        }),
      });
      return runResult;
    },
    permissionBrokerFactory: deferredBroker.brokerFactory,
    responseDeliveryTimeoutMs: 3000,
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const startTurn = adapter.startTurn(opened.session, {
    runId: 'run-1',
    nodeId: 'node-delivery-cancelled',
    turnId,
    messages: [{ messageId: 'msg-delivery-cancelled', body: 'cancel during delivery' }],
    inputRefs: [],
  });
  const permissionResponse = deferredBroker.issuePermission();
  permissionResponse.catch(() => {});
  const pending = await within(
    startTurn,
    1000,
    'deferred permission broker was not invoked',
  );
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const permission = pending.turn.permissionRequests[0];

  const startedAt = Date.now();
  let authorizationSettledAt = null;
  const authorization = adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'allow' }),
  ).then((value) => {
    authorizationSettledAt = Date.now();
    return value;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await within(
    adapter.cancelTurn(pending.turn),
    1500,
    'cancellation did not terminate the managed turn',
  );
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  const failed = await within(
    authorization,
    400,
    'turn termination did not immediately settle the pending response delivery',
  );
  const elapsedMs = authorizationSettledAt - startedAt;
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.status, 'effect_unknown', JSON.stringify(failed));
  assert.equal(failed.result.code, 'permission_response_not_written');
  assert.equal(failed.result.details.error, 'turn_cancelled');
  assert.ok(
    elapsedMs < closeDelayMs,
    `delivery settlement waited for broker close: ${elapsedMs}ms`,
  );
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'terminated delivery must not produce an authorization ACK',
  );

  deferredBroker.reportResponseWrite({
    written: true,
    toolUseId,
    officialRequestId: toolUseId,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a delivery reported after cancellation must not produce an ACK',
  );
});

test('claude_host_records_ack_after_provider_accepts_allow_continuation', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  let settleRun;
  const runResult = new Promise((resolve) => {
    settleRun = resolve;
  });
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => runResult,
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const { pending, provider } = await beginClaudeBrokerPermission({
    adapter,
    session: opened.session,
    invocations,
    turnId: 'turn-accepted-allow',
    nodeId: 'node-accepted-allow',
  });
  const permission = pending.turn.permissionRequests[0];
  const authorization = adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'allow' }),
  );
  const providerReceipt = await provider.response;
  const providerDecision = JSON.parse(providerReceipt.result.content[0].text);
  assert.equal(providerDecision.behavior, 'allow');
  const ackBeforeContinuation = pending.turn.events.some(
    (event) => event.type === 'authorization_ack',
  );

  settleRun({
    exitCode: 0,
    signal: null,
    stdout: jsonl(completionEvents(HOST_SESSION_ID, 'allow continuation accepted')),
    stderr: '',
  });
  const completed = await authorization;
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'completed');
  assert.equal(ackBeforeContinuation, false, 'ACK must follow provider acceptance');
  const ack = completed.turn.events.find((event) => event.type === 'authorization_ack');
  assert.ok(ack, JSON.stringify(completed.turn.events));
  assert.equal(ack.data.decision, 'allow');
});

test('claude_host_post_decision_terminal_failure_is_effect_unknown', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  let rejectRun;
  let runSettled = false;
  const runResult = new Promise((resolve, reject) => {
    rejectRun = reject;
  });
  t.after(() => {
    if (runSettled) return;
    runSettled = true;
    rejectRun(new Error('test cleanup'));
  });
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => runResult,
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const { pending, provider } = await beginClaudeBrokerPermission({
    adapter,
    session: opened.session,
    invocations,
    turnId: 'turn-terminal-after-write',
    nodeId: 'node-terminal-after-write',
  });
  const permission = pending.turn.permissionRequests[0];
  const authorization = adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'allow' }),
  );
  const providerReceipt = await provider.response;
  assert.equal(
    JSON.parse(providerReceipt.result.content[0].text).behavior,
    'allow',
    'the decision must reach the provider before terminal failure is observed',
  );

  runSettled = true;
  rejectRun(new Error('provider failed after permission write'));
  const failed = await within(authorization, 1000, 'authorization did not settle');
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.status, 'effect_unknown', JSON.stringify(failed));
  assert.equal(failed.result.code, 'turn_failed');
  assert.deepEqual(failed.result.details, {
    exitCode: null,
    signal: null,
    stderr: 'provider failed after permission write',
  });
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a terminal provider failure must not produce an authorization ACK',
  );
});

test('claude_host_terminal_before_authorization_records_no_ack', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const invocations = [];
  let settleRun;
  const runResult = new Promise((resolve) => {
    settleRun = resolve;
  });
  const stdoutBeforePermission = jsonl(completionEvents(
    HOST_SESSION_ID,
    'provider completed before authorization',
  ));
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async (invocation) => {
      invocations.push(invocation);
      for (const line of stdoutBeforePermission.trim().split(/\r?\n/)) {
        invocation.onStdoutLine?.(line);
      }
      return runResult;
    },
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const { pending, provider } = await beginClaudeBrokerPermission({
    adapter,
    session: opened.session,
    invocations,
    turnId: 'turn-terminal-before-authorization',
    nodeId: 'node-terminal-before-authorization',
  });
  provider.response.catch(() => {});
  const permission = pending.turn.permissionRequests[0];
  const authorization = adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'allow' }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  settleRun({
    exitCode: 0,
    signal: null,
    stdout: stdoutBeforePermission,
    stderr: '',
  });

  const failed = await authorization;
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.status, 'error', JSON.stringify(failed));
  assert.equal(failed.result.code, 'provider_terminal_before_authorization');
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a provider result observed before authorization must not produce an ACK',
  );
  assert.deepEqual(
    failed.turn.events
      .filter((event) => ['system', 'result', 'permission_request'].includes(event.type))
      .map((event) => event.type),
    ['system', 'result', 'permission_request'],
  );
  provider.socket.destroy();
  await waitFor(() => opened.session.activeTurn === null);
});

test('claude_host_returns_pending_event_that_predates_the_decision_cursor', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'two-reads');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    env: { RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario },
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  const session = await openSession(adapter);
  const pending = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-1',
    turnId: 'turn-predecided-sibling',
    messages: [{ messageId: 'msg-predecided-sibling', body: 'read two fixture files' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));

  const first = pending.turn.permissionRequests[0];
  const siblingPath = `${ROOT}/sibling.txt`;
  const siblingAction = { kind: 'file_read', path: siblingPath };
  const sibling = {
    ...structuredClone(first),
    permissionRequestId: 'permission-predecided-sibling',
    officialRequestId: 'toolu-predecided-sibling',
    input: { file_path: siblingPath },
    action: siblingAction,
    actionDigest: collabConstraintsDigest(siblingAction),
    issuedAt: first.issuedAt + 1,
    status: 'pending',
  };
  const siblingEvent = {
    type: 'permission_request',
    turnId: pending.turn.turnId,
    data: sibling,
  };

  // The shared fake host serializes two-reads, so seed the sibling at the
  // pre-decision turn state produced when another broker call arrives first.
  pending.turn.permissionRequests.push(sibling);
  pending.turn.events.push(siblingEvent);

  try {
    const continued = await adapter.respondPermission(
      first,
      trustedDecision(first, { decision: 'deny' }),
    );
    assert.equal(continued.ok, true, JSON.stringify(continued));
    assert.equal(continued.status, 'permission_required', JSON.stringify(continued));
    assert.deepEqual(continued.permissionRequests, [sibling]);
    assert.deepEqual(continued.events, [siblingEvent]);
  } finally {
    await adapter.closeSession(session).catch(() => null);
  }
});

test('claude_host_probe_rejects_a_version_that_differs_from_the_profile', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused', { version: '2.1.324' });
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
  });

  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, false);
  assert.equal(probed.status, 'capability_unavailable');
  assert.equal(probed.result.code, 'version_mismatch');
  assert.match(probed.result.message, /2\.1\.325/);
  assert.match(probed.result.message, /2\.1\.324/);
  assert.deepEqual(probed.result.details.versionEvidence, {
    source: 'claude --version',
    expectedVersion: '2.1.325',
    observedVersion: '2.1.324',
    matched: false,
  });
  assert.equal(probed.result.details.provider.started, false);
  assert.equal(probed.result.details.provider.status, 'not_tested');
});

test('claude_host_probe_measures_version_and_bridge_without_starting_a_provider_turn', async (t) => {
  const {
    CLAUDE_PERMISSION_HOST_DEFAULT_BINARY,
    CLAUDE_PERMISSION_HOST_DEFAULT_TOOL,
    CLAUDE_PERMISSION_HOST_SERVER_NAME,
    createClaudePermissionHostAdapter,
  } = await loadHostAdapter();
  assert.equal(CLAUDE_PERMISSION_HOST_DEFAULT_BINARY, 'claude');
  assert.equal(CLAUDE_PERMISSION_HOST_SERVER_NAME, 'relay_permission');
  assert.equal(CLAUDE_PERMISSION_HOST_DEFAULT_TOOL, 'mcp__relay_permission__decide');

  const fake = await createFakeClaude(t, 'one-read');
  const marker = path.join(path.dirname(fake.binary), 'provider-started');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    env: { RELAY_FAKE_PROVIDER_MARKER: marker },
  });
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.status, 'ready');
  assert.equal(probed.result.version, '2.1.325');
  assert.deepEqual(probed.result.versionEvidence, {
    source: 'claude --version',
    expectedVersion: '2.1.325',
    observedVersion: '2.1.325',
    matched: true,
  });
  assert.deepEqual(probed.result.provider, {
    configured: false,
    configurationEvidenceRef: null,
    status: 'not_tested',
    started: false,
    authenticated: null,
    evidenceRef: null,
  });
  assert.equal(probed.result.permissionBridge.implemented, true);
  assert.equal(probed.result.permissionBridge.protocol, 'mcp-stdio+unix-socket');
  assert.equal(adapter.getCapability().verified, true);
  assert.equal(await access(marker).then(() => true, () => false), false);
});

test('claude_host_probe_reports_provider_configuration_without_credentials', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const providerCredential = 'provider-credential-must-not-leak';
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: {
      ...trustedProfile(),
      provider: {
        status: 'configured',
        evidenceRef: 'measured:claude-provider:configuration',
        apiKey: providerCredential,
      },
    },
  });
  const probed = await adapter.probe();
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.deepEqual(probed.result.provider, {
    configured: true,
    configurationEvidenceRef: 'measured:claude-provider:configuration',
    status: 'not_tested',
    started: false,
    authenticated: null,
    evidenceRef: null,
  });
  assert.equal(JSON.stringify(probed).includes(providerCredential), false);
});

test('claude_host_auto_denies_and_cleans_up_an_expired_real_mcp_request', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    permissionTtlMs: 1000,
    terminationGraceMs: 250,
  });
  const session = await openSession(adapter);
  const pending = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-expiry',
    turnId: 'turn-expiry',
    messages: [{ messageId: 'msg-expiry', body: 'expire the permission' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const request = pending.turn.permissionRequests[0];
  const broker = mcpServerFromAudit(pending.turn).server;
  const brokerPath = broker.env.RELAY_CLAUDE_PERMISSION_SOCKET;

  await waitFor(
    () => session.activeTurn === null,
    { timeoutMs: 3500, message: 'expired permission did not converge' },
  );
  assert.equal(request.status, 'expired');
  assert.equal(request.decision, 'deny');
  assert.equal(pending.turn.status, 'completed');
  assert.equal(adapter.getPendingPermissionCount(), 0);
  const expiredCall = pending.turn.result.summary.calls[0];
  const expiredDecision = JSON.parse(expiredCall.content[0].text);
  assert.equal(expiredDecision.behavior, 'deny');
  assert.match(expiredDecision.message, /expired/i);
  assert.equal(await access(brokerPath).then(() => true, () => false), false);
  const lateDecision = await adapter.respondPermission(
    request,
    trustedDecision(request),
  );
  assert.equal(lateDecision.ok, false);
  assert.equal(lateDecision.result.code, 'approval_expired');
});

test('claude_concurrent_starts_dispatch_only_one_command', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  let commands = 0;
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary, profile: trustedProfile(),
    async runCommand() {
      commands += 1;
      return { exitCode: 0, signal: null, stdout: jsonl(completionEvents(HOST_SESSION_ID)), stderr: '' };
    },
  });
  const session = await openSession(adapter);
  const results = await Promise.all(['a', 'b'].map((id) => adapter.startTurn(session, {
    runId: 'run-1', nodeId: 'node-' + id, turnId: 'turn-' + id,
    messages: [{ messageId: 'msg-' + id, body: 'one command' }], inputRefs: [],
  })));
  assert.equal(commands, 1);
  assert.equal(results.filter((entry) => entry.result?.code === 'turn_in_progress').length, 1);
});

test('claude_host_releases_a_permission_registered_during_broker_close', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  let closeInjected = false;
  const permissionBrokerFactory = async (options) => {
    const broker = await createPermissionBroker(options);
    return {
      ...broker,
      async close() {
        if (!closeInjected) {
          closeInjected = true;
          const response = options.onPermission({
            tool_name: 'Read',
            input: { file_path: path.join(ROOT, 'registered-during-close.txt') },
            tool_use_id: 'toolu-registered-during-close',
          }, () => {});
          response.catch(() => {});
        }
        await new Promise((resolve) => setImmediate(resolve));
        return broker.close();
      },
    };
  };
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: jsonl(completionEvents(HOST_SESSION_ID)),
      stderr: '',
    }),
    permissionBrokerFactory,
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  const session = await openSession(adapter);
  const result = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-close-permission',
    turnId: 'turn-close-permission',
    messages: [{ messageId: 'msg-close-permission', body: 'finish while a late frame arrives' }],
    inputRefs: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(closeInjected, true);
  assert.equal(adapter.getPendingPermissionCount(), 0);
  assert.equal(result.turn.permissionRequests.length, 0);
  assert.equal(
    result.turn.events.some((event) => event.type === 'permission_request'),
    false,
  );
});

test('claude_host_cancels_the_process_group_and_cleans_the_broker', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    env: { RELAY_FAKE_IGNORE_SIGTERM: '1' },
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  const session = await openSession(adapter);
  const pending = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-cancel',
    turnId: 'turn-cancel',
    messages: [{ messageId: 'msg-cancel', body: 'cancel this turn' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const permission = pending.turn.permissionRequests[0];
  const broker = mcpServerFromAudit(pending.turn).server;
  const socketPath = broker.env.RELAY_CLAUDE_PERMISSION_SOCKET;

  const callRef = pending.turn.callRef;
  assert.ok(adapter.getCapability().operations.includes('probeTurn'));
  assert.ok(callRef);
  assert.equal((await adapter.probeTurn(callRef)).status, 'unknown');
  const cancelled = await adapter.cancelTurn(pending.turn);
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.status, 'terminated');
  assert.equal(cancelled.termination.exited, true);
  const observed = await adapter.probeTurn(callRef);
  assert.equal(observed.status, 'terminated');
  assert.equal(observed.callRef, callRef);
  assert.equal(observed.evidence.turnId, cancelled.turn.turnId);
  observed.evidence.turnId = 'modified';
  assert.equal((await adapter.probeTurn(callRef)).evidence.turnId, cancelled.turn.turnId);
  assert.equal((await adapter.probeTurn('foreign-' + callRef)).status, 'unknown');
  assert.equal((await adapter.probeTurn(null)).status, 'unknown');
  assert.equal(typeof cancelled.termination.pid, 'number');
  assert.throws(
    () => process.kill(cancelled.termination.pid, 0),
    /ESRCH/,
  );
  assert.equal(cancelled.termination.signal, 'SIGKILL');
  assert.deepEqual(cancelled.termination.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(cancelled.termination.stopReason, 'cancelled');
  assert.equal(permission.status, 'denied');
  assert.equal(permission.decision, 'deny');
  assert.equal(pending.turn.status, 'cancelled');
  assert.equal(session.activeTurn, null);
  assert.equal(await access(socketPath).then(() => true, () => false), false);
});

test('claude_host_uses_per_turn_private_broker_state_without_leaking_tokens', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const invocations = [];
  const fence = executionFence((invocation) => invocations.push(invocation));
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: fence,
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true);

  const runTurn = async (turnId) => {
    const pending = await adapter.startTurn(opened.session, {
      runId: 'run-1',
      nodeId: 'node-private',
      turnId,
      messages: [{ messageId: `msg-${turnId}`, body: 'read once' }],
      inputRefs: [],
    });
    assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
    const invocation = invocations.at(-1);
    const mcpConfigIndex = invocation.args.indexOf('--mcp-config');
    const config = JSON.parse(invocation.args[mcpConfigIndex + 1]);
    const server = config.mcpServers.relay_permission;
    const token = server.env.RELAY_CLAUDE_PERMISSION_TOKEN;
    const socketPath = server.env.RELAY_CLAUDE_PERMISSION_SOCKET;
    const directory = path.dirname(socketPath);
    const statePath = path.join(directory, 'state.json');
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(Object.hasOwn(state, 'token'), false);
    assert.match(state.tokenDigest, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(pending).includes(token), false);
    const permission = pending.turn.permissionRequests[0];
    const completed = await adapter.respondPermission(permission, trustedDecision(permission, {
      decision: 'deny',
    }));
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(JSON.stringify(completed).includes(token), false);
    assert.equal(await access(directory).then(() => true, () => false), false);
    return { token, socketPath, directory };
  };

  const first = await runTurn('turn-private-1');
  const second = await runTurn('turn-private-2');
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.socketPath, second.socketPath);
  assert.notEqual(first.directory, second.directory);

  {
    const broker = await createPermissionBroker({
      identity: {
        serverName: 'relay_permission',
        toolName: 'decide',
        runId: 'replacement-run',
        nodeId: 'replacement-node',
        sessionId: HOST_SESSION_ID,
        turnId: 'replacement-turn',
        allowedTools: ['Read'],
      },
      token: 'synthetic-replacement-token',
      onPermission: async () => ({ behavior: 'allow' }),
    });
    const originalDirectory = `${broker.directory}.original`;
    const replacementSentinel = path.join(broker.directory, 'replacement-sentinel');
    try {
      await rename(broker.directory, originalDirectory);
      await mkdir(broker.directory, { recursive: true });
      await writeFile(replacementSentinel, 'preserve replacement');
      await assert.rejects(
        broker.close(),
        (error) => error?.code === 'permission_broker_cleanup_identity_mismatch',
      );
      assert.equal(
        await access(replacementSentinel).then(() => true, () => false),
        true,
      );
      assert.equal(
        await access(originalDirectory).then(() => true, () => false),
        true,
      );
    } finally {
      await broker.close().catch(() => {});
      await rm(originalDirectory, { recursive: true, force: true });
      await rm(broker.directory, { recursive: true, force: true });
    }
  }
});

test('claude_permission_broker_denies_wrong_token_tool_turn_and_late_socket_calls', async (t) => {
  const identity = {
    serverName: 'relay_permission',
    toolName: 'decide',
    runId: 'run-security',
    nodeId: 'node-security',
    sessionId: HOST_SESSION_ID,
    turnId: 'turn-security',
    allowedTools: ['Read'],
  };
  const calls = [];
  const broker = await createPermissionBroker({
    identity,
    token: 'broker-security-token',
    onPermission: async (request) => {
      calls.push(request);
      return {
        content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow' }) }],
        isError: false,
      };
    },
  });
  t.after(() => broker.close());
  const input = { file_path: `${ROOT}/secure.txt` };
  const valid = {
    protocolVersion: 1,
    token: 'broker-security-token',
    serverName: identity.serverName,
    mcpToolName: identity.toolName,
    runId: identity.runId,
    nodeId: identity.nodeId,
    sessionId: identity.sessionId,
    turnId: identity.turnId,
    requestedToolName: 'Read',
    input,
    actionDigest: collabConstraintsDigest({ tool_name: 'Read', input }),
  };
  const invalid = [
    { ...valid, token: 'wrong-token' },
    { ...valid, serverName: 'wrong_server' },
    { ...valid, mcpToolName: 'wrong_tool' },
    { ...valid, runId: 'run-other' },
    { ...valid, nodeId: 'node-other' },
    { ...valid, sessionId: '6ef4d826-1cd2-4d84-b628-31006f211079' },
    { ...valid, turnId: 'turn-other' },
    { ...valid, actionDigest: `sha256:${'0'.repeat(64)}` },
  ];
  for (const payload of invalid) {
    const response = await callBrokerSocket({
      socketPath: broker.socketPath,
      payload,
    });
    assert.equal(response.error.code, 'denied');
  }
  assert.equal(calls.length, 0);

  const allowed = await callBrokerSocket({
    socketPath: broker.socketPath,
    payload: valid,
  });
  assert.equal(allowed.result.isError, false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, input);

  await broker.close();
  await assert.rejects(
    callBrokerSocket({ socketPath: broker.socketPath, payload: valid }),
    /ENOENT|ECONNREFUSED/,
  );
});

test('claude_permission_broker_reports_disconnected_socket_as_unwritten', async (t) => {
  const identity = {
    serverName: 'relay_permission',
    toolName: 'decide',
    runId: 'run-broker-write',
    nodeId: 'node-broker-write',
    sessionId: HOST_SESSION_ID,
    turnId: 'turn-broker-write',
    allowedTools: ['Read'],
  };
  let releasePermission;
  let resolveWriteEvidence;
  const writeEvidence = new Promise((resolve) => {
    resolveWriteEvidence = resolve;
  });
  let permissionStarted;
  const permissionStartedPromise = new Promise((resolve) => {
    permissionStarted = resolve;
  });
  let allowObserverRegistration;
  const observerRegistration = new Promise((resolve) => {
    allowObserverRegistration = resolve;
  });
  let writeObserverRegistered = false;
  const broker = await createPermissionBroker({
    identity,
    token: 'broker-write-token',
    onPermission: async (_request, observeResponseWrite) => {
      permissionStarted();
      await observerRegistration;
      observeResponseWrite?.((evidence) => {
        resolveWriteEvidence(evidence);
      });
      writeObserverRegistered = typeof observeResponseWrite === 'function';
      return new Promise((resolve) => {
        releasePermission = resolve;
      });
    },
  });
  t.after(async () => {
    releasePermission?.({
      content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: 'cleanup' }) }],
      isError: true,
    });
    await broker.close().catch(() => {});
  });
  const input = { file_path: path.join(ROOT, 'disconnected.txt') };
  const { socket, response } = connectBrokerProvider({
    socketPath: broker.socketPath,
    payload: {
      protocolVersion: 1,
      token: 'broker-write-token',
      serverName: identity.serverName,
      mcpToolName: identity.toolName,
      runId: identity.runId,
      nodeId: identity.nodeId,
      sessionId: identity.sessionId,
      turnId: identity.turnId,
      requestedToolName: 'Read',
      input,
      mcpToolUseId: 'toolu-broker-write',
      actionDigest: collabConstraintsDigest({ tool_name: 'Read', input }),
    },
  });
  response.catch(() => {});
  await permissionStartedPromise;
  const socketClosed = new Promise((resolve) => socket.once('close', resolve));
  socket.destroy();
  await socketClosed;
  await broker.close();
  allowObserverRegistration();
  await waitFor(() => typeof releasePermission === 'function');
  assert.equal(writeObserverRegistered, true);
  releasePermission({
    content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow' }) }],
    isError: false,
  });
  const evidence = await Promise.race([
    writeEvidence,
    new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
  ]);
  assert.ok(evidence, 'broker must report response write completion');
  assert.equal(evidence.written, false);
  assert.equal(evidence.toolUseId, 'toolu-broker-write');
  assert.equal(evidence.officialRequestId, 'toolu-broker-write');
  assert.equal(evidence.error, 'socket_closed_before_write');
});

test('claude_permission_broker_closes_idle_socket_clients', async (t) => {
  let permissionCalls = 0;
  const broker = await createPermissionBroker({
    identity: {
      serverName: 'relay_permission',
      toolName: 'decide',
      runId: 'run-idle',
      nodeId: 'node-idle',
      sessionId: HOST_SESSION_ID,
      turnId: 'turn-idle',
      allowedTools: ['Read'],
    },
    token: 'idle-token',
    connectionTimeoutMs: 75,
    onPermission: async () => {
      permissionCalls += 1;
      return {
        content: [{ type: 'text', text: '{}' }],
        isError: false,
      };
    },
  });
  t.after(() => broker.close());

  const closed = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: broker.socketPath });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 500);
    socket.on('connect', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
    socket.on('error', (error) => {
      if (error.code === 'EPIPE' || error.code === 'ECONNRESET') return;
      clearTimeout(timer);
      reject(error);
    });
  });
  assert.equal(closed, true);
  assert.equal(permissionCalls, 0);
});

test('claude_permission_broker_cli_enforces_mcp_lifecycle_and_reports_protocol_errors', async () => {
  const modulePath = path.join(
    ROOT,
    'src/engines/collab/adapters/claude-permission-host.mjs',
  );
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    '{not-json}',
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'relay-protocol-test', version: '1.0.0' },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'unknown/method', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
  ].join('\n');
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [modulePath, '--mcp-broker'], {
      cwd: ROOT,
      env: {
        ...process.env,
        RELAY_CLAUDE_PERMISSION_SOCKET: path.join(ROOT, '.closed.sock'),
        RELAY_CLAUDE_PERMISSION_TOKEN: 'protocol-test-token',
        RELAY_CLAUDE_PERMISSION_SERVER: 'relay_permission',
        RELAY_CLAUDE_PERMISSION_TOOL: 'decide',
        RELAY_CLAUDE_PERMISSION_RUN: 'run-protocol',
        RELAY_CLAUDE_PERMISSION_NODE: 'node-protocol',
        RELAY_CLAUDE_PERMISSION_SESSION: HOST_SESSION_ID,
        RELAY_CLAUDE_PERMISSION_TURN: 'turn-protocol',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (exitCode, signal) => {
      resolve({ stdout, stderr, exitCode, signal });
    });
    child.stdin.end(input);
  });
  assert.equal(result.stderr, '');
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  const messages = result.stdout.map((line) => JSON.parse(line));
  assert.equal(messages[0].id, 1);
  assert.equal(messages[0].error.code, -32600);
  assert.equal(messages[1].id, null);
  assert.equal(messages[1].error.code, -32700);
  assert.equal(messages[2].id, 2);
  assert.deepEqual(messages[2].result.capabilities.tools, {});
  assert.equal(messages[3].id, 3);
  assert.equal(messages[3].error.code, -32601);
  assert.equal(messages[4].id, 4);
  assert.deepEqual(messages[4].result.tools.map((tool) => tool.name), ['decide']);
});

test('claude_host_rejects_forged_clones_and_resumes_the_active_then_next_turn', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const invocations = [];
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    env: { RELAY_FAKE_OUTCOME: 'wait' },
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const open = (runId, participantId, sessionId) => adapter.openSession({
    runId,
    participantId,
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId,
  });
  const opened = await open('run-1', 'claude-audit', HOST_SESSION_ID);
  const other = await open(
    'run-2',
    'claude-other',
    '6ef4d826-1cd2-4d84-b628-31006f211079',
  );
  assert.equal(opened.ok, true);
  assert.equal(other.ok, true);

  const ledgerSession = structuredClone(opened.session);
  const tampered = [
    { runId: 'run-forged' },
    { participantId: 'participant-forged' },
    { role: 'owner' },
    { cwd: path.join(ROOT, 'src') },
    { writeScope: ['test/**'] },
    { grantVersion: 8 },
    { userId: 'user-2' },
    { model: 'other-model' },
    { effort: 'high' },
    { officialRef: '4ef51396-f80d-4fea-a152-42051957eb37' },
  ];
  for (const change of tampered) {
    const resumed = await adapter.resumeSession(
      { ...structuredClone(ledgerSession), ...change },
      {},
    );
    assert.equal(resumed.ok, false, JSON.stringify(change));
    assert.equal(resumed.result.code, 'invalid_session');
  }

  const crossRun = await adapter.resumeSession({
    ...structuredClone(opened.session),
    sessionIdentity: other.session.sessionIdentity,
  }, {});
  assert.equal(crossRun.ok, false);
  assert.equal(crossRun.result.code, 'invalid_session');

  const expectedMismatch = await adapter.resumeSession(structuredClone(opened.session), {
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    writeScope: ['src/**'],
    grantVersion: 7,
    userId: 'user-1',
    model: 'fixture-model',
    effort: null,
    officialRef: HOST_SESSION_ID,
  });
  assert.equal(expectedMismatch.ok, true, JSON.stringify(expectedMismatch));

  const pending = await adapter.startTurn(opened.session, {
    runId: 'run-1',
    nodeId: 'node-clone',
    turnId: 'turn-clone-active',
    messages: [{ messageId: 'msg-clone-active', body: 'read during clone' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const activeClone = structuredClone(opened.session);
  const resumedActive = await adapter.resumeSession(activeClone, {
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    writeScope: ['src/**'],
    grantVersion: 7,
    userId: 'user-1',
    model: 'fixture-model',
    effort: null,
    officialRef: HOST_SESSION_ID,
  });
  assert.equal(resumedActive.ok, true, JSON.stringify(resumedActive));
  assert.equal(
    resumedActive.session.activeTurn.turnId,
    'turn-clone-active',
  );
  const concurrent = await adapter.startTurn(resumedActive.session, {
    runId: 'run-1',
    nodeId: 'node-clone',
    turnId: 'turn-concurrent',
    messages: [{ messageId: 'msg-concurrent', body: 'must reject' }],
    inputRefs: [],
  });
  assert.equal(concurrent.ok, false);
  assert.equal(concurrent.result.code, 'turn_in_progress');

  const firstPermission = pending.turn.permissionRequests[0];
  const completed = await adapter.respondPermission(
    firstPermission,
    trustedDecision(firstPermission, { decision: 'deny' }),
  );
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  assert.equal(completed.result.summary.outcome, 'wait');

  const nextLedger = structuredClone(resumedActive.session);
  const resumedNext = await adapter.resumeSession(nextLedger, {
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    writeScope: ['src/**'],
    grantVersion: 7,
    userId: 'user-1',
    model: 'fixture-model',
    effort: null,
    officialRef: HOST_SESSION_ID,
  });
  assert.equal(resumedNext.ok, true, JSON.stringify(resumedNext));
  const second = await adapter.startTurn(resumedNext.session, {
    runId: 'run-1',
    nodeId: 'node-clone',
    turnId: 'turn-clone-next',
    messages: [{ messageId: 'msg-clone-next', body: 'read after resume' }],
    inputRefs: [],
  });
  assert.equal(second.status, 'permission_required', JSON.stringify(second));
  const secondPermission = second.turn.permissionRequests[0];
  const secondCompleted = await adapter.respondPermission(
    secondPermission,
    trustedDecision(secondPermission, { decision: 'deny' }),
  );
  assert.equal(secondCompleted.status, 'completed', JSON.stringify(secondCompleted));
  assert.equal(secondCompleted.session.turns.length, 2);
  const secondArgs = invocations.at(-1).args;
  assert.equal(secondArgs.includes('--resume'), true);
  assert.equal(
    secondArgs[secondArgs.indexOf('--resume') + 1],
    HOST_SESSION_ID,
  );
});

test('claude_host_run_command_bounds_output_and_reports_spawn_errors', async (t) => {
  const { defaultRunCommand } = await loadHostAdapter();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-claude-command-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputBinary = path.join(directory, 'bounded-output');
  await writeFile(outputBinary, `#!/usr/bin/env node
process.stdout.write('o'.repeat(200));
process.stderr.write('e'.repeat(200));
setTimeout(() => process.exit(0), 20);
`, 'utf8');
  await chmod(outputBinary, 0o755);

  const bounded = await defaultRunCommand({
    binary: outputBinary,
    args: [],
    cwd: ROOT,
    env: { PATH: process.env.PATH },
    stdoutLimitBytes: 32,
    stderrLimitBytes: 16,
    timeoutMs: 1000,
  });
  assert.equal(bounded.exitCode, 0);
  assert.equal(bounded.termination.exited, true);
  assert.equal(bounded.stdoutTruncated, true);
  assert.equal(bounded.stderrTruncated, true);
  assert.equal(Buffer.byteLength(bounded.stdout, 'utf8'), 32);
  assert.equal(Buffer.byteLength(bounded.stderr, 'utf8'), 16);

  const missing = await defaultRunCommand({
    binary: path.join(directory, 'missing-binary'),
    args: [],
    cwd: ROOT,
    env: { PATH: process.env.PATH },
    timeoutMs: 1000,
  });
  assert.equal(missing.exitCode, null);
  assert.equal(missing.termination.exited, false);
  assert.match(missing.error, /ENOENT/);
});

test('claude_host_run_command_escalates_abort_and_timeout_to_sigkill', async (t) => {
  const { defaultRunCommand } = await loadHostAdapter();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-claude-command-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = path.join(directory, 'ignore-sigterm.mjs');
  const readyPath = path.join(directory, 'ready');
  await writeFile(binary, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(process.env.RELAY_READY_PATH, 'ready');
setInterval(() => {}, 1000);
`, 'utf8');
  await chmod(binary, 0o755);

  const controller = new AbortController();
  let spawned;
  const spawnedPromise = new Promise((resolve) => {
    spawned = resolve;
  });
  const abortedRun = defaultRunCommand({
    binary,
    args: [],
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      RELAY_READY_PATH: readyPath,
    },
    signal: controller.signal,
    terminationGraceMs: 100,
    timeoutMs: 5000,
    onSpawn: spawned,
  });
  await spawnedPromise;
  await waitFor(
    () => access(readyPath).then(() => true, () => false),
    { timeoutMs: 2000, message: 'signal-ignore child did not initialize' },
  );
  controller.abort();
  const aborted = await abortedRun;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.timedOut, false);
  assert.equal(aborted.termination.exited, true);
  assert.equal(aborted.termination.signal, 'SIGKILL');
  assert.deepEqual(aborted.termination.signals, ['SIGTERM', 'SIGKILL']);

  const timedOut = await defaultRunCommand({
    binary,
    args: [],
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      RELAY_READY_PATH: path.join(directory, 'ready-timeout'),
    },
    terminationGraceMs: 100,
    timeoutMs: 500,
  });
  assert.equal(timedOut.aborted, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.termination.exited, true);
  assert.equal(timedOut.termination.signal, 'SIGKILL');
  assert.deepEqual(timedOut.termination.signals, ['SIGTERM', 'SIGKILL']);
});

test('claude_host_close_session_reuses_cancellation_and_socket_cleanup', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    env: { RELAY_FAKE_IGNORE_SIGTERM: '1' },
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  const session = await openSession(adapter);
  const pending = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-close',
    turnId: 'turn-close',
    messages: [{ messageId: 'msg-close', body: 'close during permission' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const permission = pending.turn.permissionRequests[0];
  const socketPath = mcpServerFromAudit(pending.turn)
    .server.env.RELAY_CLAUDE_PERMISSION_SOCKET;

  const closed = await adapter.closeSession(session);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.status, 'closed');
  assert.equal(closed.result.cancellation.status, 'terminated');
  assert.equal(closed.result.cancellation.termination.exited, true);
  assert.equal(closed.result.cancellation.termination.signal, 'SIGKILL');
  assert.equal(permission.status, 'denied');
  assert.equal(session.closed, true);
  assert.equal(session.activeTurn, null);
  assert.equal(await access(socketPath).then(() => true, () => false), false);
});

test('claude_host_times_out_and_kills_a_real_cli_process_group', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'hang');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    env: {
      RELAY_FAKE_CLAUDE_SCENARIO: fake.scenario,
      RELAY_FAKE_IGNORE_SIGTERM: '1',
    },
    timeoutMs: 500,
    terminationGraceMs: 100,
  });
  const session = await openSession(adapter);
  const result = await adapter.startTurn(session, {
    runId: 'run-1',
    nodeId: 'node-timeout',
    turnId: 'turn-timeout',
    messages: [{ messageId: 'msg-timeout', body: 'hang until timeout' }],
    inputRefs: [],
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.status, 'error');
  assert.equal(result.turn.finished, true);
  assert.equal(result.turn.processDone.exited, true);
  assert.equal(result.turn.processDone.signal, 'SIGKILL');
  assert.deepEqual(result.turn.processDone.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(result.turn.processDone.stopReason, 'timeout');
  assert.equal(session.activeTurn, null);
  assert.throws(
    () => process.kill(result.turn.processDone.pid, 0),
    /ESRCH/,
  );
});

test('claude_host_open_session_accepts_the_scheduler_participant_shape', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    executionFence: executionFence(),
    env: { RELAY_FAKE_OUTCOME: 'wait' },
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-scheduler-shape',
    participant: {
      participantId: 'worker-claude',
      role: 'worker',
      model: 'fixture-model',
      effort: 'high',
      writeScope: ['src/**'],
    },
    nodeRevision: 3,
    planRevision: 2,
    inputSnapshot: { snapshotId: 'snapshot-1' },
    authorizedInputs: [],
    relaySessionId: '47b70de9-eec2-44f1-a7dd-9de81f281c93',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.session.participantId, 'worker-claude');
  assert.equal(opened.session.role, 'worker');
  assert.equal(opened.session.model, 'fixture-model');
  assert.equal(opened.session.effort, 'high');
  assert.deepEqual(opened.session.writeScope, ['src/**']);
  assert.equal(opened.session.userId, 'user-1');
  assert.equal(opened.session.grantVersion, 7);
  assert.equal(opened.session.officialRef, '47b70de9-eec2-44f1-a7dd-9de81f281c93');

  const normalizedCapability = normalizeAdapterCapability(adapter.getCapability());
  assert.equal(normalizedCapability.ok, true, JSON.stringify(normalizedCapability));
  const pending = await adapter.startTurn(opened.session, {
    runId: 'run-scheduler-shape',
    participant: {
      participantId: 'worker-claude',
    },
    node: {
      nodeId: 'node-scheduler',
      participantId: 'worker-claude',
      role: 'worker',
      grantVersion: 7,
      writeScope: ['src/**'],
    },
    turn: {
      turnId: 'turn-scheduler',
      attempt: 1,
    },
    messages: [{ messageId: 'msg-scheduler', body: 'return structured wait' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const permission = pending.turn.permissionRequests[0];
  const completed = await adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'deny' }),
  );
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  assert.equal(completed.turn.turnId, 'turn-scheduler');
  assert.equal(completed.result.summary.outcome, 'wait');
  const schedulerEnvelope = {
    callRef: completed.turn.continuationRequestId,
    outcome: completed.result.summary.outcome,
    body: completed.result.summary,
    waitingOn: [],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(schedulerEnvelope)), schedulerEnvelope);
});

test('claude_host_rejects_turn_nodes_that_change_role_scope_or_grant', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => assert.fail('a rejected turn must not start a transport'),
  });
  const session = await openSession(adapter);
  const base = {
    runId: 'run-1',
    nodeId: 'node-binding',
    turnId: 'turn-binding',
    node: {
      nodeId: 'node-binding',
      role: 'audit',
      grantVersion: 7,
      writeScope: ['src/**'],
    },
    messages: [{ messageId: 'msg-binding', body: 'must reject' }],
    inputRefs: [],
  };

  const changedRole = await adapter.startTurn(session, {
    ...base,
    node: { ...base.node, role: 'owner' },
  });
  assert.equal(changedRole.ok, false);
  assert.equal(changedRole.result.code, 'role_mismatch');

  const changedGrant = await adapter.startTurn(session, {
    ...base,
    node: { ...base.node, grantVersion: 8 },
  });
  assert.equal(changedGrant.ok, false);
  assert.equal(changedGrant.result.code, 'grant_version_changed');

  const changedScope = await adapter.startTurn(session, {
    ...base,
    node: { ...base.node, writeScope: ['test/**'] },
  });
  assert.equal(changedScope.ok, false);
  assert.equal(changedScope.result.code, 'write_scope_changed');
});

test('claude_host_honors_custom_mcp_server_and_permission_tool_names', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'one-read');
  const invocations = [];
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    mcpServerName: 'host_relay',
    permissionToolName: 'approve',
    permissionTtlMs: 5000,
    terminationGraceMs: 250,
  });
  await measureAdapter(adapter);
  const opened = await adapter.openSession({
    runId: 'run-custom',
    participantId: 'custom-claude',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    effort: 'high',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence((invocation) => invocations.push(invocation)),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, true);
  const pending = await adapter.startTurn(opened.session, {
    runId: 'run-custom',
    nodeId: 'node-custom',
    turnId: 'turn-custom',
    messages: [{ messageId: 'msg-custom', body: 'use the host override' }],
    inputRefs: [],
  });
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const args = invocations[0].args;
  assert.equal(
    args[args.indexOf('--permission-prompt-tool') + 1],
    'mcp__host_relay__approve',
  );
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(config.mcpServers), ['host_relay']);
  assert.equal(
    config.mcpServers.host_relay.env.RELAY_CLAUDE_PERMISSION_TOOL,
    'approve',
  );
  const permission = pending.turn.permissionRequests[0];
  const completed = await adapter.respondPermission(
    permission,
    trustedDecision(permission, { decision: 'deny' }),
  );
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
});

test('claude_host_rejects_unsafe_mcp_server_and_permission_tool_overrides', async () => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  assert.throws(
    () => createClaudePermissionHostAdapter({
      profile: trustedProfile(),
      mcpServerName: 'bad__server',
    }),
    /mcpServerName/,
  );
  assert.throws(
    () => createClaudePermissionHostAdapter({
      profile: trustedProfile(),
      permissionToolName: 'bad tool',
    }),
    /permissionToolName/,
  );
  assert.throws(
    () => createClaudePermissionHostAdapter({
      profile: {
        ...trustedProfile(),
        efforts: [],
      },
    }),
    /efforts/,
  );
});

test('claude_host_requires_authenticated_user_and_integer_grant_bindings', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    runCommand: async () => assert.fail('invalid bindings must not start a transport'),
  });
  await measureAdapter(adapter);
  const missingUser = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    executionFence: {
      ...executionFence(),
      userId: undefined,
    },
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(missingUser.ok, false);
  assert.equal(missingUser.result.code, 'user_identity_required');

  const invalidGrant = await adapter.openSession({
    runId: 'run-1',
    participantId: 'claude-audit',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    executionFence: {
      ...executionFence(),
      grantVersion: 1.5,
    },
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(invalidGrant.ok, false);
  assert.equal(invalidGrant.result.code, 'grant_version_invalid');
});

test('claude_host_blocks_sessions_until_measurement_has_passed', async (t) => {
  const { createClaudePermissionHostAdapter } = await loadHostAdapter();
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
  });
  assert.equal(adapter.getCapability().verified, false);
  const opened = await adapter.openSession({
    runId: 'run-unprobed',
    participantId: 'claude-unprobed',
    role: 'audit',
    cwd: ROOT,
    model: 'fixture-model',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: executionFence(),
    sessionId: HOST_SESSION_ID,
  });
  assert.equal(opened.ok, false);
  assert.equal(opened.status, 'capability_unavailable');
  assert.equal(opened.result.code, 'probe_required');
});

test('claude_probe_never_starts_an_unfenced_configured_binary', async (t) => {
  const { createClaudePermissionHostAdapter } = await import(
    '../src/engines/collab/adapters/claude-permission-host.mjs'
  );
  const fake = await createFakeClaude(t, 'unused');
  const adapter = createClaudePermissionHostAdapter({
    binary: fake.binary,
    profile: trustedProfile(),
    executionFence: executionFence(),
  });
  const receipt = await adapter.probe({ workspaceRoot: ROOT, runVerification: true });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.result.code, 'execution_guard_required');
  assert.equal(adapter.getCapability().verified, false);
});
