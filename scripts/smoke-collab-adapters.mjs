#!/usr/bin/env node
// P4 offline contract: official CLI adapters, normalized events, resume, permissions,
// cancellation, and the synthetic fourth-adapter registration path.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ADAPTER_OPERATIONS } from '../src/engines/collab/contract.mjs';
import { createAdapterRegistry } from '../src/engines/collab/adapters/registry.mjs';
import { createCodexAdapter } from '../src/engines/collab/adapters/codex.mjs';
import { createKimiAdapter } from '../src/engines/collab/adapters/kimi.mjs';
import { createClaudeAdapter } from '../src/engines/collab/adapters/claude.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-adapter.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLAUDE_SESSION_ID = '9fbb2f00-bf9b-468f-a7bb-44a9ac62b0fc';

const jsonl = (events) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

const profile = (overrides = {}) => ({
  status: 'ready',
  verified: true,
  models: ['fixture-model'],
  supportsEffort: true,
  efforts: ['low'],
  ...overrides,
});

const queuedRunner = (responses, invocations = []) => async (invocation) => {
  invocations.push(invocation);
  const response = responses.shift();
  if (typeof response === 'function') return response(invocation);
  return {
    exitCode: 0,
    signal: null,
    stdout: jsonl(response || []),
    stderr: '',
  };
};

const openFixtureSession = async (
  adapter,
  sessionId = 'fixture-session',
  overrides = {},
) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'relay-collab-adapter-'));
  const opened = await adapter.openSession({
    sessionId,
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'fixture-model',
    effort: 'low',
    writeScope: ['src/**'],
    ...overrides,
  });
  assert.equal(opened.ok, true, opened.message);
  assert.equal(opened.status, 'ready');
  return { cwd: opened.session.cwd, requestedCwd: cwd, session: opened.session };
};

const inputFor = (turnId, body = 'registered message body') => ({
  turnId,
  role: 'backend',
  instructions: 'Use relay_collab inbox and report structured data.',
  messages: [{ messageId: `message-${turnId}`, body }],
  inputRefs: [`ref-${turnId}`],
});

const CODEX_EVENTS = (threadId, turn = 1) => [
  { type: 'thread.started', thread_id: threadId },
  {
    type: 'item.completed',
    item: {
      id: `message-${turn}`,
      type: 'agent_message',
      text: JSON.stringify({ turn, outcome: 'propose', ref: `artifact-${turn}` }),
    },
  },
  { type: 'turn.completed', usage: { input_tokens: turn, output_tokens: turn } },
];

test('registry_accepts_three_official_adapters_and_synthetic_fourth', async () => {
  const runCommand = async (invocation) => ({
    exitCode: 0,
    signal: null,
    stdout: invocation.args.includes('--version') ? 'fixture 1.0.0\n' : '',
    stderr: '',
  });
  const adapters = [
    createCodexAdapter({ binary: '/fixture/codex', runCommand, profile: profile() }),
    createKimiAdapter({ binary: '/fixture/kimi', runCommand, profile: profile({ supportsEffort: false, efforts: undefined }) }),
    createClaudeAdapter({ binary: '/fixture/claude', runCommand, profile: profile() }),
    createSyntheticAdapter({ binary: '/fixture/synthetic', runCommand, profile: profile() }),
  ];
  const registry = createAdapterRegistry();

  for (const adapter of adapters) {
    const registered = registry.register(adapter);
    assert.equal(registered.ok, true, registered.message);
    for (const operation of ADAPTER_OPERATIONS) {
      assert.equal(typeof adapter[operation], 'function', `${adapter.adapterId}.${operation}`);
    }
    const probed = await registry.invoke(adapter.adapterId, 'probe', {});
    assert.equal(probed.ok, true, probed.message);
    assert.equal(probed.capability.verified, true);
    if (adapter.adapterId === 'synthetic') {
      assert.deepEqual(probed.capability.operations, ADAPTER_OPERATIONS);
    } else {
      assert.equal(probed.capability.operations.includes('respondPermission'), false);
      for (const operation of ADAPTER_OPERATIONS.filter((item) => item !== 'respondPermission')) {
        assert.equal(probed.capability.operations.includes(operation), true);
      }
    }
    assert.equal(probed.audit.argv[0], adapter.binary);
    assert.equal(probed.audit.cwd, ROOT);
    assert.equal(Object.hasOwn(probed.audit.env, 'PATH'), true);
    assert.equal(Object.hasOwn(probed.audit.env, 'RELAY_TEST_SECRET'), false);
  }

  assert.deepEqual(
    registry.capabilities().map((capability) => capability.adapterId).sort(),
    ['claude-code', 'codex', 'kimi-code', 'synthetic'],
  );
  assert.equal(registry.register(adapters[0]).code, 'duplicate_adapter');
});

test('registry_rejects_incomplete_capability_with_p1_receipt', () => {
  const adapter = createSyntheticAdapter({
    binary: '/fixture/synthetic',
    profile: profile({ operations: ['probe', 'openSession', 'startTurn'] }),
  });
  const registry = createAdapterRegistry();
  const registered = registry.register(adapter);

  assert.equal(registered.ok, false);
  assert.equal(registered.status, 'unsupported');
  assert.equal(registered.code, 'invalid_request');
  assert.match(registered.message, /readEvents|closeSession/);
});

test('real_adapters_do_not_advertise_a_missing_host_permission_transport', async () => {
  const runCommand = async () => ({
    exitCode: 0,
    signal: null,
    stdout: 'fixture\n',
    stderr: '',
  });
  const adapters = [
    createCodexAdapter({ binary: '/fixture/codex', runCommand }),
    createKimiAdapter({ binary: '/fixture/kimi', runCommand }),
    createClaudeAdapter({ binary: '/fixture/claude', runCommand }),
  ];
  const registry = createAdapterRegistry(adapters);

  for (const adapter of adapters) {
    assert.equal(adapter.getCapability().operations.includes('respondPermission'), false);
    const response = await registry.invoke(adapter.adapterId, 'respondPermission', {}, {});
    assert.equal(response.ok, false);
    assert.equal(response.status, 'unsupported');
  }

  const synthetic = createSyntheticAdapter({ binary: '/fixture/synthetic', runCommand });
  assert.equal(synthetic.getCapability().operations.includes('respondPermission'), true);
});

test('codex_first_turn_then_same_session_uses_native_resume_and_parses_events', async () => {
  const invocations = [];
  const runCommand = queuedRunner([
    CODEX_EVENTS('thread-1', 1),
    CODEX_EVENTS('thread-1', 2),
  ], invocations);
  const adapter = createCodexAdapter({
    binary: '/Applications/Codex',
    runCommand,
    profile: profile({ version: '0.174.0-alpha.17' }),
    env: {
      PATH: '/fixture/bin',
      HOME: '/fixture/home',
      CODEX_HOME: '/fixture/codex-home',
    },
  });
  const { cwd, session } = await openFixtureSession(adapter);

  const first = await adapter.startTurn(session, inputFor('turn-1'));
  assert.equal(first.ok, true, first.message);
  assert.equal(first.status, 'completed');
  assert.equal(first.turn.officialRef, 'thread-1');
  assert.equal(first.turn.result.text.includes('"turn":1'), true);
  assert.equal(first.events.some((event) => event.type === 'session'), true);
  assert.equal(first.events.some((event) => event.type === 'termination'), true);
  assert.equal(invocations[0].cwd, cwd);
  assert.deepEqual(invocations[0].argv.slice(0, 4), ['/Applications/Codex', 'exec', '--json', '-C']);
  assert.equal(invocations[0].argv.includes(cwd), true);
  assert.equal(invocations[0].env.PATH, '/fixture/bin');
  assert.equal(Object.hasOwn(invocations[0].env, 'RELAY_TEST_SECRET'), false);
  assert.match(invocations[0].input, /registered message body/);

  const resumed = await adapter.resumeSession(session, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'fixture-model',
    effort: 'low',
  });
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.mode, 'native');

  const second = await adapter.startTurn(session, inputFor('turn-2'));
  assert.equal(second.ok, true, second.message);
  assert.equal(second.turn.officialRef, 'thread-1');
  assert.equal(invocations[1].argv.includes('resume'), true);
  assert.equal(invocations[1].argv.includes('thread-1'), true);

  const replay = await adapter.readEvents(first.turn, 1);
  assert.equal(replay.ok, true);
  assert.ok(replay.nextCursor > 1);
  assert.ok(replay.events.every((event) => event.seq >= 1));
});

test('codex_successful_process_without_current_result_is_not_reported_as_success', async () => {
  const adapter = createCodexAdapter({
    binary: '/Applications/Codex',
    runCommand: queuedRunner([[
      { type: 'thread.started', thread_id: 'thread-empty' },
      { type: 'turn.completed', usage: {} },
    ]]),
    profile: profile(),
  });
  const { session } = await openFixtureSession(adapter);
  const result = await adapter.startTurn(session, inputFor('turn-missing-result'));

  assert.equal(result.ok, false);
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'missing_result');
});

test('kimi_blocks_without_provider_or_effort_instead_of_using_defaults', async () => {
  const invocations = [];
  const adapter = createKimiAdapter({
    binary: '/fixture/kimi',
    runCommand: queuedRunner([], invocations),
    profile: profile({
      status: 'capability_unavailable',
      verified: false,
      models: ['kimi-k2'],
      supportsEffort: false,
      efforts: undefined,
      authentication: 'missing_provider',
    }),
  });
  const unavailable = await adapter.probe({});
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, 'capability_unavailable');
  assert.equal(unavailable.capability.supportsEffort, false);
  assert.match(unavailable.message, /provider|model/i);

  const effort = await adapter.startTurn(
    { cwd: ROOT, participantId: 'participant-1', role: 'backend', model: 'kimi-k2', effort: 'high' },
    inputFor('turn-high'),
  );
  assert.equal(effort.ok, false);
  assert.equal(effort.status, 'capability_unavailable');
  assert.match(effort.message, /effort/i);
  assert.equal(invocations.length, 0);

  const resumed = await adapter.resumeSession({
    adapterId: 'kimi-code',
    officialRef: 'kimi-session-unavailable',
    cwd: ROOT,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2',
    effort: null,
    closed: false,
  }, {
    cwd: ROOT,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2',
  });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.status, 'capability_unavailable');
});

test('probe_override_recovers_a_newly_configured_profile_without_hiding_version_evidence', async () => {
  const invocations = [];
  const adapter = createKimiAdapter({
    binary: '/fixture/kimi',
    runCommand: queuedRunner([], invocations),
  });
  const before = await adapter.probe({});
  assert.equal(before.status, 'capability_unavailable');

  const recovered = await adapter.probe({
    status: 'ready',
    verified: true,
    version: '2.9.1',
    evidenceRef: 'probe:kimi:configured-after-p0',
    models: ['kimi-k2'],
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
  });
  assert.equal(recovered.ok, true, recovered.message);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.audit.executed, true);
  assert.equal(invocations.length, 1);
  assert.deepEqual(invocations[0].args, ['--version']);
});

test('claude_uses_stream_json_session_model_effort_and_surfaces_429', async () => {
  const invocations = [];
  const adapter = createClaudeAdapter({
    binary: '/fixture/claude',
    runCommand: queuedRunner([[
      { type: 'system', subtype: 'init', session_id: 'claude-session-1', cwd: ROOT },
      { type: 'result', subtype: 'error', is_error: true, error: '429 Token Plan exhaustion' },
    ]], invocations),
    profile: profile({
      models: ['sonnet'],
      efforts: ['low', 'medium', 'high'],
    }),
  });
  const { session } = await openFixtureSession(adapter, CLAUDE_SESSION_ID, { model: 'sonnet' });
  const invalid = await adapter.openSession({
    sessionId: 'not-a-uuid',
    cwd: session.cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'sonnet',
    effort: 'low',
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'invalid_request');
  const result = await adapter.startTurn(session, inputFor('turn-claude'));

  assert.equal(result.ok, false);
  assert.equal(result.status, 'capability_unavailable');
  assert.match(result.message, /429|quota|rate/i);
  assert.equal(result.events.some((event) => event.type === 'termination'), true);
  assert.equal(invocations[0].argv.includes('--output-format'), true);
  assert.equal(invocations[0].argv.includes('stream-json'), true);
  assert.equal(invocations[0].argv.includes('--session-id'), true);
  assert.equal(invocations[0].argv.includes(CLAUDE_SESSION_ID), true);
  assert.equal(invocations[0].argv.includes('--permission-prompts'), true);
  assert.equal(invocations[0].argv.includes('none'), true);
  assert.equal(invocations[0].argv.includes('--model'), true);
  assert.equal(invocations[0].argv.includes('sonnet'), true);
  assert.equal(invocations[0].argv.includes('--effort'), true);
  assert.equal(invocations[0].argv.includes('low'), true);
});

test('native_resume_is_preferred_and_rebuild_requires_explicit_unavailability', async () => {
  const adapter = createSyntheticAdapter({
    binary: '/fixture/synthetic',
    profile: profile(),
    nativeResumeAvailable: false,
    runCommand: queuedRunner([]),
  });
  const { cwd, session } = await openFixtureSession(adapter);
  session.officialRef = 'synthetic-session-1';
  const resumed = await adapter.resumeSession(session, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'fixture-model',
    effort: 'low',
  });

  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'rebuild_required');
  assert.equal(resumed.mode, 'rebuild');
  assert.match(resumed.reason, /not available|unavailable/i);
});

test('synthetic_adapter_exercises_permission_follow_up_cancel_and_close', async () => {
  const adapter = createSyntheticAdapter({
    binary: '/fixture/synthetic',
    profile: profile(),
    runCommand: queuedRunner([[
      { type: 'session.started', session_id: 'synthetic-session' },
      {
        type: 'permission.request',
        request_id: 'permission-1',
        action: { kind: 'file_write', path: 'src/output.txt' },
      },
      { type: 'assistant.message', content: 'working' },
      { type: 'turn.completed' },
    ]]),
  });
  const { session } = await openFixtureSession(adapter, 'synthetic-session');
  const pending = await adapter.startTurn(session, inputFor('turn-permission'));

  assert.equal(pending.status, 'permission_required');
  const permission = pending.events.find((event) => event.type === 'permission_request');
  assert.ok(permission);
  const denied = await adapter.respondPermission(permission, {
    decision: 'allow',
    actor: { kind: 'participant', id: 'participant-1' },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 'unauthorized');

  const forged = structuredClone(permission);
  forged.data.officialRequestId = 'permission-forged';
  const unknown = await adapter.respondPermission(forged, {
    decision: 'allow',
    actor: { kind: 'user', id: 'user-1', authenticated: true },
    trustedChannel: true,
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unknown_official_request');

  const allowed = await adapter.respondPermission(permission, {
    decision: 'allow',
    actor: { kind: 'user', id: 'user-1', authenticated: true },
    trustedChannel: true,
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.status, 'resumed');
  assert.equal(allowed.officialRequestId, 'permission-1');

  const reused = await adapter.respondPermission(permission, {
    decision: 'deny',
    actor: { kind: 'user', id: 'user-1', authenticated: true },
    trustedChannel: true,
  });
  assert.equal(reused.ok, false);
  assert.equal(reused.code, 'approval_consumed');

  let aborted = false;
  const cancelRunner = async (invocation) => new Promise((resolve) => {
    invocation.signal.addEventListener('abort', () => {
      aborted = true;
      resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' });
    }, { once: true });
  });
  const cancelling = createSyntheticAdapter({
    binary: '/fixture/synthetic',
    profile: profile(),
    runCommand: cancelRunner,
  });
  const opened = await openFixtureSession(cancelling, 'synthetic-cancel');
  const running = cancelling.startTurn(opened.session, inputFor('turn-cancel'));
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = await cancelling.cancelTurn(opened.session.activeTurn);
  const settled = await running;
  assert.equal(cancelled.status, 'cancel_requested');
  assert.equal(settled.status, 'cancelled');
  assert.equal(aborted, true);

  const closed = await cancelling.closeSession(opened.session);
  assert.equal(closed.ok, true);
  assert.equal(closed.status, 'closed');
});
