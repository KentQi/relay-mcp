#!/usr/bin/env node
// Offline contract for the official Kimi Code ACP JSON-RPC adapter.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ADAPTER_OPERATIONS,
  collabConstraintsDigest,
} from '../src/engines/collab/contract.mjs';
import { createAdapterRegistry } from '../src/engines/collab/adapters/registry.mjs';
import { CollabRuntime } from '../src/engines/collab/runtime.mjs';

const loadAdapterModule = async () => {
  try {
    return await import('../src/engines/collab/adapters/kimi-acp.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return {};
    throw error;
  }
};

const measuredProfile = (overrides = {}) => ({
  version: '2.9.1',
  verified: true,
  evidenceRef: 'fixture://kimi-acp/2.9.1/initialize',
  transport: 'kimi-acp-jsonl',
  authentication: {
    status: 'authenticated',
    evidenceRef: 'fixture://kimi-acp/2.9.1/session-new',
  },
  operations: [...ADAPTER_OPERATIONS],
  supportsEffort: false,
  ...overrides,
});

const initializeResponse = (overrides = {}) => ({
  protocolVersion: 1,
  agentInfo: {
    name: 'Kimi Code CLI',
    version: '2.9.1',
  },
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: {
      image: true,
      audio: false,
      embeddedContext: true,
    },
    sessionCapabilities: {
      resume: {},
      close: {},
    },
    auth: {},
  },
  authMethods: [],
  ...overrides,
});

const modelOptions = (currentValue = 'kimi-k2') => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    options: [
      { value: 'kimi-k2', name: 'Kimi K2' },
      { value: 'kimi-k2.5', name: 'Kimi K2.5' },
    ],
  },
];

const createTransportHarness = (scenarios = {}) => {
  const calls = [];
  let handlers = null;
  let factoryCalls = 0;
  let closed = false;
  const deferredRequests = new Map();
  const requestKey = (id) => `${typeof id}:${String(id)}`;

  const context = {
    async dispatchRequest(message) {
      assert.equal(typeof handlers?.onRequest, 'function');
      const result = await handlers.onRequest(message);
      if (result?.defer !== true) return result;
      return new Promise((resolve, reject) => {
        deferredRequests.set(requestKey(message.id), { resolve, reject });
      });
    },
    async dispatchNotification(message) {
      assert.equal(typeof handlers?.onNotification, 'function');
      return handlers.onNotification(message);
    },
  };

  const transport = Object.freeze({
    async request(method, params) {
      calls.push({ kind: 'request', method, params });
      const scenario = scenarios[method];
      if (!scenario) throw new Error(`unexpected request ${method}`);
      return scenario(params, context);
    },
    async notify(method, params) {
      calls.push({ kind: 'notify', method, params });
      const scenario = scenarios.notify;
      if (scenario) return scenario(method, params, context);
      return undefined;
    },
    async respond(id, result) {
      calls.push({ kind: 'respond', id, result });
      const key = requestKey(id);
      const pending = deferredRequests.get(key);
      try {
        if (closed) throw new Error('transport is closed');
        const scenario = scenarios.respond;
        if (scenario) await scenario({ id, result }, context);
        if (!pending) throw new Error(`unexpected response target ${String(id)}`);
        deferredRequests.delete(key);
        pending.resolve(result);
        return undefined;
      } catch (error) {
        deferredRequests.delete(key);
        pending?.reject(error);
        throw error;
      }
    },
    async close() {
      calls.push({ kind: 'close' });
      closed = true;
      return {
        exited: true,
        stdinClosed: true,
        signals: [],
      };
    },
  });

  return {
    calls,
    context,
    transport,
    get handlers() {
      return handlers;
    },
    get closed() {
      return closed;
    },
    get factoryCalls() {
      return factoryCalls;
    },
    async factory(receivedHandlers) {
      factoryCalls += 1;
      handlers = receivedHandlers;
      closed = false;
      return transport;
    },
    requests(method) {
      return calls.filter((call) => call.kind === 'request' && call.method === method);
    },
    notifications(method) {
      return calls.filter((call) => call.kind === 'notify' && call.method === method);
    },
    responses(id) {
      return calls.filter((call) => call.kind === 'respond' && call.id === id);
    },
  };
};

// Tests supply the isolation fact in code, exactly like a future fenced
// integration would. Host configuration and profiles cannot carry it.
const fixtureToolIsolation = {
  verify: async ({ operation }) => ({
    ok: true,
    evidenceRef: `fixture://kimi-acp/tool-isolation/${operation}`,
  }),
};

const executionFence = (cwd, overrides = {}) => ({
  version: 1,
  verified: true,
  backend: 'fixture-guard',
  workspaceRoot: cwd,
  writeScope: ['src/**'],
  userId: 'user-1',
  grantVersion: 1,
  ...overrides,
});

const openContext = (cwd, overrides = {}) => ({
  participantId: 'participant-1',
  role: 'backend',
  cwd,
  writeScope: ['src/**'],
  executionFence: executionFence(cwd),
  userId: 'user-1',
  grantVersion: 1,
  model: 'kimi-k2.5',
  ...overrides,
});

const inputFor = (turnId, body = 'implement the assigned change') => ({
  turnId,
  messages: [{
    messageId: `message-${turnId}`,
    body,
  }],
  inputRefs: [`ref-${turnId}`],
});

const permissionDecisionFor = (request, overrides = {}) => ({
  decision: 'allow',
  trustedChannel: true,
  actor: { kind: 'user', authenticated: true, id: 'user-1' },
  turnId: request.turnId,
  approvalId: `approval-${request.officialRequestId}`,
  actionDigest: request.actionDigest,
  grantVersion: 1,
  expiresAt: Date.now() + 60_000,
  ...overrides,
});

const waitFor = async (predicate, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not observed before timeout');
};

const tempWorkspace = async (t) => {
  const created = await mkdtemp(path.join(tmpdir(), 'relay-kimi-acp-'));
  const cwd = await realpath(created);
  t.after(async () => {
    await rm(cwd, { recursive: true, force: true });
  });
  return cwd;
};

test('factory_uses_kimi_code_and_fails_closed_until_capability_is_measured', async (t) => {
  const adapterModule = await loadAdapterModule();
  assert.equal(
    typeof adapterModule.createKimiAcpAdapter,
    'function',
    'createKimiAcpAdapter must be exported',
  );
  assert.equal(
    adapterModule.createKimiAcpAdapterFactory,
    adapterModule.createKimiAcpAdapter,
    'production factory alias must use the same implementation',
  );

  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
  });

  assert.equal(adapter.adapterId, 'kimi-code');
  assert.equal(adapter.getCapability().transport, 'kimi-acp-jsonl');
  assert.equal(adapter.getCapability().verified, false);
  for (const operation of ADAPTER_OPERATIONS) {
    assert.equal(typeof adapter[operation], 'function', `missing operation ${operation}`);
  }

  const registry = createAdapterRegistry([adapter]);
  assert.ok(registry.get('kimi-code'));

  const blocked = await adapter.openSession(openContext(cwd));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'capability_unavailable');
  assert.equal(blocked.code, 'capability_unavailable');
  assert.equal(harness.factoryCalls, 0);
  assert.deepEqual(
    new Set(Object.keys(blocked)),
    new Set(['ok', 'status', 'code', 'message', 'details', 'result', 'session', 'turn']),
  );

  const probed = await adapter.probe({});
  assert.equal(probed.ok, true, probed.message);
  assert.equal(probed.status, 'initialized');
  assert.equal(probed.capability.verified, false);
  assert.equal(probed.authentication.status, 'unverified');
  assert.equal(harness.factoryCalls, 1);
  assert.equal(harness.requests('initialize').length, 1);
  assert.equal(harness.requests('session/new').length, 0);
});

test('sessions_and_turns_stay_closed_until_tool_isolation_is_verified', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
  });
  const forgedSession = {
    adapterId: 'kimi-code',
    relaySessionId: null,
    officialSessionId: 'kimi-forged-session',
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    models: ['kimi-k2.5'],
    effort: null,
    executionFence: executionFence(cwd),
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    status: 'ready',
    closed: false,
  };

  for (const toolIsolation of [
    undefined,
    { verified: true },
    { verify: async () => ({ ok: false, message: 'reverse fs handler is not fenced' }) },
    { verify: async () => ({ ok: true }) },
  ]) {
    const adapter = adapterModule.createKimiAcpAdapter({
      transportFactory: harness.factory,
      profile: measuredProfile(),
      ...(toolIsolation ? { toolIsolation } : {}),
    });
    for (const [operation, run] of [
      ['openSession', () => adapter.openSession(openContext(cwd))],
      ['resumeSession', () => adapter.resumeSession(forgedSession, {})],
      ['startTurn', () => adapter.startTurn(forgedSession, inputFor('turn-isolation'))],
    ]) {
      const result = await run();
      assert.equal(result.ok, false, `${operation} must stay closed`);
      assert.equal(result.status, 'capability_unavailable', operation);
      assert.equal(result.code, 'tool_isolation_unavailable', operation);
      assert.equal(result.details.operation, operation);
      assert.equal(typeof result.details.requirement, 'string');
      assert.ok(result.details.requirement.length > 0);
    }
  }
  assert.equal(
    harness.factoryCalls,
    0,
    'no provider transport may start before tool isolation is verified',
  );
});

test('initialize_rejects_protocol_and_kimi_version_mismatch', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);

  for (const [overrides, code] of [
    [{ protocolVersion: 2 }, 'protocol_version_mismatch'],
    [{ agentInfo: { name: 'Kimi Code CLI', version: '9.9.9' } }, 'version_mismatch'],
    [{ agentCapabilities: { loadSession: false } }, 'native_load_unsupported'],
  ]) {
    const harness = createTransportHarness({
      initialize: async () => initializeResponse(overrides),
    });
    const adapter = adapterModule.createKimiAcpAdapter({
      transportFactory: harness.factory,
      profile: measuredProfile(),
    });
    const result = await adapter.probe({});
    assert.equal(result.ok, false);
    assert.equal(result.status, 'capability_unavailable');
    assert.equal(result.code, code);
    assert.equal(adapter.getCapability().verified, false);
    assert.equal(harness.requests('session/new').length, 0);
  }

  assert.ok(cwd);
});

test('session_new_uses_real_cwd_and_observed_model_config_options', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-session-1',
      modes: {
        currentModeId: 'default',
        availableModes: [{ id: 'default', name: 'Default' }],
      },
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async (_params, context) => {
      assert.ok(context);
      return {
        configOptions: modelOptions('kimi-k2.5'),
      };
    },
    'session/close': async () => ({}),
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });

  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, opened.message);
  assert.equal(opened.status, 'ready');
  assert.equal(opened.session.adapterId, 'kimi-code');
  assert.equal(opened.session.cwd, cwd);
  assert.equal(opened.session.model, 'kimi-k2.5');
  assert.equal(opened.session.effort, null);
  assert.equal(opened.result.cwd, cwd);

  const initialize = harness.requests('initialize')[0];
  assert.equal(initialize.params.protocolVersion, 1);
  assert.equal(initialize.params.clientCapabilities.fs.readTextFile, false);
  assert.equal(initialize.params.clientCapabilities.fs.writeTextFile, false);
  assert.equal(initialize.params.clientCapabilities.terminal, false);

  const created = harness.requests('session/new')[0];
  assert.equal(created.params.cwd, cwd);
  assert.deepEqual(created.params.mcpServers, []);
  assert.equal(path.isAbsolute(created.params.cwd), true);

  const selected = harness.requests('session/set_config_option')[0];
  assert.deepEqual(selected.params, {
    sessionId: 'official-session-1',
    configId: 'model',
    value: 'kimi-k2.5',
  });

  const effort = await adapter.openSession(openContext(cwd, { effort: 'high' }));
  assert.equal(effort.ok, false);
  assert.equal(effort.status, 'capability_unavailable');
  assert.equal(effort.code, 'capability_unsupported');
  assert.match(effort.message, /effort/i);
  assert.equal(harness.requests('session/new').length, 1);

  opened.session.executionFence.grantVersion = 2;
  const staleFence = await adapter.startTurn(
    opened.session,
    inputFor('turn-stale-fence'),
  );
  assert.equal(staleFence.ok, false);
  assert.equal(staleFence.code, 'grant_version_changed');
  assert.equal(harness.requests('session/prompt').length, 0);
  opened.session.executionFence.grantVersion = 1;

  const closed = await adapter.closeSession(opened.session);
  assert.equal(closed.ok, true, closed.message);
  assert.equal(closed.status, 'closed');
  assert.equal(harness.requests('session/close').length, 1);
  assert.equal(harness.closed, true);
  const reopened = await adapter.openSession(openContext(cwd));
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  await adapter.closeSession(reopened.session);
});

test('probe_model_selection_uses_only_the_probe_transport', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-probe-session',
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => ({
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/close': async () => ({}),
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    profile: measuredProfile(),
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: cwd,
    model: 'kimi-k2.5',
  });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(harness.factoryCalls, 1);
  assert.equal(harness.requests('session/set_config_option').length, 1);
});

test('native_load_isolates_replayed_history_from_the_current_prompt_result', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => {
      const response = initializeResponse();
      delete response.agentCapabilities.sessionCapabilities.resume;
      return response;
    },
    'session/new': async () => ({
      sessionId: 'official-session-1',
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => ({
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/load': async (params, context) => {
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'history-message',
            content: { type: 'text', text: 'historical answer' },
          },
        },
      });
      return {
        configOptions: modelOptions('kimi-k2.5'),
      };
    },
    'session/prompt': async (params, context) => {
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'current-message',
            content: { type: 'text', text: 'current ' },
          },
        },
      });
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'current-message',
            content: { type: 'text', text: 'answer' },
          },
        },
      });
      return { stopReason: 'end_turn' };
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, opened.message);

  const resumed = await adapter.resumeSession(opened.session, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(resumed.ok, true, resumed.message);
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.result.mode, 'native_loaded');
  assert.equal(resumed.result.historyReplayed, 1);
  assert.equal(resumed.session.historyEvents.length, 1);
  assert.equal(resumed.session.historyMode, 'native_loaded');

  const started = await adapter.startTurn(
    resumed.session,
    inputFor('turn-current'),
  );
  assert.equal(started.ok, true, started.message);
  assert.equal(started.status, 'completed');
  assert.equal(started.result.text, 'current answer');
  assert.equal(started.result.stopReason, 'end_turn');
  assert.equal(started.turn.events.some((event) => event.data?.text === 'historical answer'), false);
  assert.equal(
    started.turn.events.filter((event) => event.type === 'message').length,
    2,
  );

  const loaded = harness.requests('session/load')[0];
  assert.equal(loaded.params.sessionId, 'official-session-1');
  assert.equal(loaded.params.cwd, cwd);
  assert.deepEqual(loaded.params.mcpServers, []);
});

test('runtime_kimi_open_and_resume_route_updates_to_the_bound_session', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let promptCount = 0;
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-runtime-resume',
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => ({
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/resume': async () => ({}),
    'session/prompt': async (params, context) => {
      promptCount += 1;
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'runtime-bound-message',
            content: {
              type: 'text',
              text: promptCount === 1
                ? 'bound open answer'
                : 'bound restore answer',
            },
          },
        },
      });
      return { stopReason: 'end_turn' };
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  const adapterAuthority =
    adapterModule.registeredKimiAcpAdapterAuthority(adapter);
  await adapter.probe({});

  const tempRoot = path.join(cwd, 'runtime-fence-tmp');
  await mkdir(tempRoot);
  const record = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot: cwd,
    writeScope: ['src/**'],
    tempRoot,
    userId: 'user-1',
    grantVersion: 1,
    denyReadRoots: [],
    readMode: 'workspace',
    readPaths: [],
    network: false,
    networkPolicy: 'denied',
  };
  const executionFence = {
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
  const runId = 'run-kimi-runtime-resume';
  const runtime = new CollabRuntime({
    worktreeManager: {
      async createResultWorkspace() {
        return {
          ok: true,
          status: 'ready',
          workspace: {
            path: cwd,
            writeScope: ['src/**'],
            executionFence,
          },
        };
      },
    },
  });
  const prepared = await runtime.prepareWorkspace({
    run: {
      runId,
      controlRoot: cwd,
      mode: 'result',
      userId: 'user-1',
      grantVersion: 1,
      nodes: [{
        nodeId: 'node-kimi',
        participantId: 'participant-1',
        nodeRevision: 1,
        grantVersion: 1,
        writeScope: ['src/**'],
      }],
    },
    node: {
      nodeId: 'node-kimi',
      participantId: 'participant-1',
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: ['src/**'],
    },
    participant: {
      adapterId: 'kimi-code',
    },
    turn: {
      turnId: 'turn-kimi-runtime-resume',
    },
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));

  const opened = await runtime.openSession(adapter, {
    runId,
    participantId: 'participant-1',
    role: 'backend',
    cwd,
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: prepared.executionFence,
    expectedAdapterAuthority: adapterAuthority,
    sessionId: 'relay-kimi-runtime',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  let managedSession = opened.session;
  t.after(() => adapter.closeSession(managedSession).catch(() => null));

  const openedTurn = await runtime.startTurn(adapter, opened.session, {
    ...inputFor('turn-kimi-runtime-open'),
    runId,
    participantId: 'participant-1',
    node: { nodeId: 'node-kimi' },
    turn: { attempt: 1 },
  });
  assert.equal(openedTurn.ok, true, JSON.stringify(openedTurn));
  assert.equal(openedTurn.status, 'completed');
  assert.equal(openedTurn.body.text, 'bound open answer');

  const persisted = runtime.sessionRecord(opened.session);
  const resumed = await runtime.resumeSession(adapter, persisted, {
    runId,
    participantId: 'participant-1',
    role: 'backend',
    cwd,
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: prepared.executionFence,
    expectedAdapterAuthority: adapterAuthority,
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  managedSession = resumed.session;

  const started = await runtime.startTurn(adapter, resumed.session, {
    ...inputFor('turn-kimi-runtime-resume'),
    runId,
    participantId: 'participant-1',
    node: { nodeId: 'node-kimi' },
    turn: { attempt: 1 },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.status, 'completed');
  assert.equal(started.body.text, 'bound restore answer');
  assert.deepEqual(
    started.evidence.events
      .filter((event) => event.type === 'message')
      .map((event) => event.data.text),
    ['bound restore answer'],
  );

  const replayed = await runtime.readEvents(adapter, started.evidence.turn, 0);
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  assert.deepEqual(
    replayed.result.events
      .filter((event) => event.type === 'message')
      .map((event) => event.data.text),
    ['bound restore answer'],
  );
});

test('kimi_read_events_preserves_all_pre_cursor_permissions_without_adapter_ack_filtering', async (t) => {
  const { createKimiAcpAdapter } = await loadAdapterModule();
  const adapter = createKimiAcpAdapter({
    binary: '/fixture/kimi',
    profile: {
      version: '2.9.1',
      verified: true,
      evidenceRef: 'fixture://kimi-recovery-window',
      transport: 'kimi-acp-jsonl',
      authentication: {
        status: 'authenticated',
        evidenceRef: 'fixture://kimi-recovery-auth',
      },
      operations: ['probe', 'openSession', 'startTurn', 'readEvents', 'respondPermission'],
      supportsEffort: false,
    },
  });
  const turnId = 'turn-kimi-recovery-window';
  const actionDigest = collabConstraintsDigest({
    kind: 'file_read',
    path: 'src/kimi-recovery-window.txt',
  });
  const providerActionDigest = collabConstraintsDigest({
    raw: 'kimi-recovery-window-provider-action',
  });
  const recovery = {
    officialRequestId: 'permission-kimi-consumed',
    approvalId: 'approval-kimi-consumed',
    runId: 'run-kimi-recovery-window',
    nodeId: 'node-kimi-recovery-window',
    turnId,
    participantId: 'kimi-worker',
    decision: 'deny',
    actionDigest,
    providerActionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    sessionIds: ['session-kimi-recovery-window'],
  };
  const turn = {
    adapterId: 'kimi-code',
    turnId,
    events: [
      {
        seq: 4,
        turnId,
        type: 'authorization_ack',
        data: { officialRequestId: 'permission-kimi-unconsumed' },
      },
      {
        seq: 5,
        turnId,
        type: 'permission_request',
        data: { officialRequestId: 'permission-kimi-unconsumed' },
      },
      {
        seq: 7,
        turnId,
        type: 'permission_request',
        data: { officialRequestId: 'permission-kimi-consumed' },
      },
      {
        seq: 8,
        turnId,
        type: 'authorization_ack',
        data: {
          officialRequestId: 'permission-kimi-unrelated',
          approvalId: 'approval-kimi-unrelated',
          turnId,
        },
      },
      {
        seq: 9,
        turnId: 'turn-kimi-foreign',
        type: 'authorization_ack',
        data: {
          officialRequestId: 'permission-kimi-consumed',
          approvalId: 'approval-kimi-consumed',
          turnId: 'turn-kimi-foreign',
        },
      },
      {
        seq: 10,
        turnId,
        type: 'authorization_ack',
        data: {
          officialRequestId: recovery.officialRequestId,
          approvalId: recovery.approvalId,
          runId: recovery.runId,
          nodeId: recovery.nodeId,
          turnId: recovery.turnId,
          sessionId: recovery.sessionIds[0],
          participantId: recovery.participantId,
          decision: recovery.decision,
          actionDigest: recovery.actionDigest,
          providerActionDigest: recovery.providerActionDigest,
          grantVersion: recovery.grantVersion,
          expiresAt: recovery.expiresAt,
        },
      },
    ],
  };

  const read = await adapter.readEvents(turn, 10, recovery);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(
    read.result.events
      .filter((event) => event.type === 'permission_request')
      .map((event) => event.data.officialRequestId),
    ['permission-kimi-unconsumed', 'permission-kimi-consumed'],
  );
  assert.deepEqual(
    read.result.events
      .filter((event) => event.type === 'authorization_ack')
      .map((event) => event.seq),
    [10],
  );
  assert.equal(read.result.nextCursor, 10);
});

test('failed_kimi_restore_keeps_the_previous_session_callback_binding', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-restore-rollback',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/resume': async (_params, context) => {
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: 'official-restore-rollback',
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'restore-before-failure',
            content: {
              type: 'text',
              text: 'restore before failure',
            },
          },
        },
      });
      throw Object.assign(new Error('fixture restore failed'), { code: -32000 });
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd, {
    model: 'kimi-k2.5',
  }));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  t.after(() => adapter.closeSession(opened.session).catch(() => null));

  const persisted = new CollabRuntime().sessionRecord(opened.session);
  const resumed = await adapter.resumeSession(persisted, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(resumed.ok, false, JSON.stringify(resumed));
  const eventsBeforeCallback = opened.session.events.length;

  await harness.context.dispatchNotification({
    method: 'session/update',
    params: {
      sessionId: 'official-restore-rollback',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'after-restore-failure',
        content: {
          type: 'text',
          text: 'after restore failure',
        },
      },
    },
  });
  assert.equal(opened.session.events.length, eventsBeforeCallback + 1);
  assert.equal(
    opened.session.events.at(-1).data.text,
    'after restore failure',
  );
});

test('transport_reuse_is_bound_to_the_validated_live_fence', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let sessionCount = 0;
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: `official-fence-${++sessionCount}`,
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async (params, context) => {
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'existing fence remained live' },
          },
        },
      });
      return { stopReason: 'end_turn' };
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });

  const opened = await adapter.openSession(openContext(cwd, {
    executionFence: executionFence(cwd),
  }));
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const changedFence = await adapter.openSession(openContext(cwd, {
    executionFence: executionFence(cwd),
  }));
  assert.equal(changedFence.ok, false, JSON.stringify(changedFence));
  assert.equal(changedFence.code, 'execution_fence_mismatch');
  assert.equal(harness.factoryCalls, 1);
  assert.equal(harness.requests('session/new').length, 1);
  assert.equal(harness.closed, false);

  const turn = await adapter.startTurn(
    opened.session,
    inputFor('turn-existing-fence'),
  );
  assert.equal(turn.ok, true, JSON.stringify(turn));
  assert.equal(turn.result.text, 'existing fence remained live');
  await adapter.closeSession(opened.session);
});

test('resume_uses_the_controller_live_fence_and_ignores_adapter_options', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/resume': async () => ({}),
  });
  const liveFence = executionFence(cwd);
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
    executionFence: executionFence(cwd, { verified: false }),
  });
  const persisted = {
    adapterId: 'kimi-code',
    officialSessionId: 'official-controller-fence',
    officialRef: 'official-controller-fence',
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    models: ['kimi-k2', 'kimi-k2.5'],
    effort: null,
    executionFence: {
      ...liveFence,
      wrapInvocation: undefined,
    },
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    historyMode: 'native_resumed',
    historyEvents: [],
    historyReplay: [],
    replayMode: null,
    events: [],
    eventSeq: 0,
    activeTurn: null,
    status: 'ready',
    closed: false,
  };

  const resumed = await adapter.resumeSession(persisted, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: liveFence,
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.session.executionFence, liveFence);
  assert.equal(harness.requests('session/resume').length, 1);
  await adapter.closeSession(resumed.session);
});

test('resume_rejects_an_invalid_controller_fence_without_fallback', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-live-fence',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/resume': async () => ({}),
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  const liveFence = executionFence(cwd);
  const opened = await adapter.openSession(openContext(cwd, {
    executionFence: liveFence,
  }));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const persisted = new CollabRuntime().sessionRecord(opened.session);

  const resumed = await adapter.resumeSession(persisted, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: executionFence(cwd, { verified: false }),
  });
  assert.equal(resumed.ok, false, JSON.stringify(resumed));
  assert.equal(resumed.code, 'execution_fence_required');
  assert.equal(harness.requests('session/resume').length, 0);
  await adapter.closeSession(opened.session);
});

test('cancel_uses_official_notification_and_requires_cancelled_stop_reason', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let resolvePrompt;
  const promptResult = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-session-1',
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => ({
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async () => promptResult,
    notify: async (method) => {
      if (method === 'session/cancel') {
        resolvePrompt({ stopReason: 'cancelled' });
      }
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, opened.message);

  const startedPromise = adapter.startTurn(opened.session, inputFor('turn-cancel'));
  await waitFor(() => opened.session.activeTurn);
  const callRef = opened.session.activeTurn.callRef;
  assert.ok(adapter.getCapability().operations.includes('probeTurn'));
  assert.ok(callRef);
  assert.equal((await adapter.probeTurn(callRef)).status, 'unknown');
  const cancelled = await adapter.cancelTurn(opened.session.activeTurn);
  const started = await startedPromise;

  assert.equal(cancelled.ok, true, cancelled.message);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(started.ok, false);
  assert.equal(started.status, 'cancelled');
  assert.equal(started.code, 'cancelled');
  assert.equal(started.turn.status, 'cancelled');
  const observed = await adapter.probeTurn(callRef);
  assert.equal(observed.status, 'terminated');
  assert.equal(observed.callRef, callRef);
  assert.equal(observed.evidence.turnId, cancelled.turn.turnId);
  observed.evidence.turnId = 'modified';
  assert.equal((await adapter.probeTurn(callRef)).evidence.turnId, cancelled.turn.turnId);
  assert.equal((await adapter.probeTurn('foreign-' + callRef)).status, 'unknown');
  assert.equal((await adapter.probeTurn(null)).status, 'unknown');
  assert.deepEqual(
    harness.notifications('session/cancel')[0].params,
    { sessionId: 'official-session-1' },
  );
});

test('cancel_turn_has_an_independent_bounded_wait', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let resolvePrompt;
  const promptResult = new Promise((resolve) => { resolvePrompt = resolve; });
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-session-cancel-timeout',
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => ({
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async () => promptResult,
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
    controlTimeoutMs: 50,
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  const startedPromise = adapter.startTurn(opened.session, inputFor('turn-cancel-timeout'));
  await waitFor(() => opened.session.activeTurn);
  const startedAt = Date.now();
  const cancelled = await adapter.cancelTurn(opened.session.activeTurn);
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled));
  assert.equal(cancelled.code, 'cancel_timeout');
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(harness.closed, true);
  resolvePrompt({ stopReason: 'cancelled' });
  await startedPromise;
});

test('cancel_timeout_clears_stale_transport_generation', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const promptWaiters = [];
  const harnesses = [];
  const scenarios = {
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-cancel-generation',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async () => new Promise((resolve) => {
      promptWaiters.push(resolve);
    }),
  };
  const transportFactory = async (receivedHandlers) => {
    const harness = createTransportHarness(scenarios);
    harnesses.push(harness);
    await harness.factory(receivedHandlers);
    return harness.transport;
  };
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
    controlTimeoutMs: 25,
  });

  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const startedPromise = adapter.startTurn(
    opened.session,
    inputFor('turn-cancel-generation'),
  );
  await waitFor(() => opened.session.activeTurn);
  const staleNotification = harnesses[0].handlers.onNotification;
  const cancelled = await adapter.cancelTurn(opened.session.activeTurn);
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled));
  assert.equal(cancelled.code, 'cancel_timeout');
  assert.equal(harnesses[0].closed, true);

  const reopened = await adapter.openSession(openContext(cwd));
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.equal(harnesses.length, 2);
  assert.equal(harnesses[1].requests('initialize').length, 1);
  const eventCount = reopened.session.events.length;
  await staleNotification({
    method: 'session/update',
    params: {
      sessionId: 'official-cancel-generation',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'stale generation event' },
      },
    },
  });
  assert.equal(reopened.session.events.length, eventCount);

  promptWaiters[0]({ stopReason: 'cancelled' });
  await startedPromise;
  await adapter.closeSession(reopened.session);
});

test('resume_model_selection_receipt_rolls_back_previous_binding', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-model-receipt',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/resume': async () => ({
      configOptions: [],
    }),
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const persisted = new CollabRuntime().sessionRecord(opened.session);

  const resumed = await adapter.resumeSession(persisted, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: opened.session.executionFence,
  });
  assert.equal(resumed.ok, false, JSON.stringify(resumed));
  assert.equal(resumed.code, 'model_config_unavailable');

  const before = opened.session.events.length;
  await harness.context.dispatchNotification({
    method: 'session/update',
    params: {
      sessionId: opened.session.officialSessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'previous binding survived receipt failure' },
      },
    },
  });
  assert.equal(opened.session.events.length, before + 1);
  assert.equal(resumed.session.events.length, persisted.events.length);
  await adapter.closeSession(opened.session);
});

test('resume_model_selection_throw_rolls_back_previous_binding', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-model-throw',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/resume': async () => ({
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => {
      throw Object.assign(new Error('fixture model selection failed'), {
        code: -32000,
      });
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const persisted = new CollabRuntime().sessionRecord(opened.session);

  const resumed = await adapter.resumeSession(persisted, {
    cwd,
    participantId: 'participant-1',
    role: 'backend',
    model: 'kimi-k2.5',
    effort: null,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: opened.session.executionFence,
  });
  assert.equal(resumed.ok, false, JSON.stringify(resumed));
  assert.equal(resumed.code, 'provider_unavailable');

  const before = opened.session.events.length;
  await harness.context.dispatchNotification({
    method: 'session/update',
    params: {
      sessionId: opened.session.officialSessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'previous binding survived thrown failure' },
      },
    },
  });
  assert.equal(opened.session.events.length, before + 1);
  assert.equal(resumed.session.events.length, persisted.events.length);
  await adapter.closeSession(opened.session);
});

test('kimi_concurrent_starts_dispatch_only_one_prompt', async (t) => {
  const { createKimiAcpAdapter } = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({ sessionId: 'parallel', configOptions: modelOptions('kimi-k2.5') }),
    'session/prompt': async () => ({ stopReason: 'cancelled' }),
  });
  const adapter = createKimiAcpAdapter({
    transportFactory: harness.factory, toolIsolation: fixtureToolIsolation, profile: measuredProfile(),
  });
  const { session } = await adapter.openSession(openContext(cwd));
  const results = await Promise.all(['a', 'b'].map((id) => adapter.startTurn(session, inputFor(id))));
  await adapter.closeSession(session);
  assert.equal(harness.requests('session/prompt').length, 1);
  assert.equal(results.filter((result) => result.code === 'turn_in_progress').length, 1);
});

test('runtime_errors_map_to_provider_unavailable_and_effect_unknown', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);

  const unavailableHarness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => {
      const error = new Error('No providers configured');
      error.code = -32000;
      error.data = {
        code: 'auth_required',
        providers: [],
      };
      throw error;
    },
  });
  const unavailableAdapter = adapterModule.createKimiAcpAdapter({
    transportFactory: unavailableHarness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await unavailableAdapter.probe({});
  const unavailable = await unavailableAdapter.openSession(openContext(cwd));
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.status, 'capability_unavailable');
  assert.equal(unavailable.code, 'provider_unavailable');
  assert.match(unavailable.message, /provider|model|auth/i);
  assert.equal(unavailableAdapter.getCapability().verified, false);

  const timeoutHarness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-session-2',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async () => {
      const error = new Error('prompt timed out');
      error.code = 'rpc_timeout';
      throw error;
    },
  });
  const timeoutAdapter = adapterModule.createKimiAcpAdapter({
    transportFactory: timeoutHarness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await timeoutAdapter.probe({});
  const opened = await timeoutAdapter.openSession(openContext(cwd, { model: 'kimi-k2.5' }));
  assert.equal(opened.ok, true, opened.message);
  const timedOut = await timeoutAdapter.startTurn(
    opened.session,
    inputFor('turn-timeout'),
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 'effect_unknown');
  assert.equal(timedOut.code, 'turn_timeout');
  assert.equal(timedOut.sideEffect, 'unknown');
  assert.equal(timedOut.turn.status, 'effect_unknown');
});

const assertKimiFollowUp = async (t, delayDelivery, queued = false) => {
  let requestSecond;
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let permissionReply = null;
  let secondPermissionReply = null;
  let permissionReplyPromise = null;
  let secondPermissionReplyPromise = null;
  let resolvePrompt;
  const promptResult = new Promise((resolve) => {
    resolvePrompt = resolve;
  });

  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-session-1',
      configOptions: modelOptions('kimi-k2'),
    }),
    'session/set_config_option': async () => ({
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async (params, context) => {
      permissionReplyPromise = context.dispatchRequest({
        id: 'permission-rpc-7',
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'tool-call-exact',
            title: 'Run the assigned acceptance command',
            kind: 'execute',
            status: 'pending',
            rawInput: {
              command: 'node --test scripts/smoke-collab-kimi-acp.mjs',
              cwd,
            },
          },
          options: [
            {
              optionId: 'reject-not-selected-first',
              name: 'Reject',
              kind: 'reject_once',
            },
            {
              optionId: 'allow-once-exact',
              name: 'Allow once',
              kind: 'allow_once',
            },
          ],
        },
      });
      requestSecond = async () => {
        secondPermissionReplyPromise = context.dispatchRequest({
          id: 'permission-rpc-8',
          method: 'session/request_permission',
          params: {
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: 'tool-call-second',
              title: 'Run a second assigned command',
              kind: 'execute',
              status: 'pending',
              rawInput: {
                command: 'node --test scripts/smoke-collab-kimi-acp.mjs',
                cwd,
              },
            },
            options: [
              {
                optionId: 'second-allow-once',
                name: 'Allow once',
                kind: 'allow_once',
              },
              {
                optionId: 'second-reject-once',
                name: 'Reject',
                kind: 'reject_once',
              },
            ],
          },
        });
        secondPermissionReply = await secondPermissionReplyPromise;
        await context.dispatchNotification({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'permission-continuation',
              content: { type: 'text', text: 'approved result' },
            },
          },
        });
        resolvePrompt({ stopReason: 'end_turn' });
      };
      permissionReplyPromise.then((reply) => {
        permissionReply = reply;
        if (!queued) void requestSecond();
      });
      return promptResult;
    },
  });

  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: delayDelivery ? async (options) => {
      const rpc = await harness.factory(options);
      return {
        ...rpc,
        async respond(id, result) {
          await rpc.respond(id, result);
          if (id === 'permission-rpc-7') {
            await waitFor(() => started.turn.permissionRequests.length === 2);
          }
        },
      };
    } : harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, opened.message);

  const started = await adapter.startTurn(opened.session, inputFor('turn-permission'));
  assert.equal(started.ok, true, started.message);
  assert.equal(started.status, 'permission_required');
  assert.equal(started.turn.permissionRequests.length, 1);
  const request = started.turn.permissionRequests[0];
  assert.equal(request.turnId, 'turn-permission');
  assert.equal(request.sessionId, 'official-session-1');
  assert.equal(request.data.officialRequestId, 'permission-rpc-7');
  assert.equal(request.data.toolCall.toolCallId, 'tool-call-exact');
  assert.equal(typeof request.actionDigest, 'string');

  if (queued) {
    void requestSecond();
    await waitFor(() => started.turn.permissionRequests.length === 2);
  }

  const untrusted = await adapter.respondPermission(request, {
    decision: 'allow',
    trustedChannel: false,
    actor: { kind: 'model', authenticated: false, id: 'user-1' },
    turnId: request.turnId,
    approvalId: 'approval-untrusted',
    actionDigest: request.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(untrusted.ok, false);
  assert.equal(untrusted.status, 'unauthorized');

  const forged = {
    ...request,
    data: {
      ...request.data,
      officialRequestId: 'different-request',
    },
  };
  const wrongRequest = await adapter.respondPermission(forged, {
    decision: 'allow',
    trustedChannel: true,
    actor: { kind: 'user', authenticated: true, id: 'user-1' },
    turnId: request.turnId,
    approvalId: 'approval-forged',
    actionDigest: request.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(wrongRequest.ok, false);
  assert.equal(wrongRequest.code, 'unknown_official_request');

  const crossSession = {
    ...request,
    sessionId: 'different-session',
  };
  const wrongSession = await adapter.respondPermission(crossSession, {
    decision: 'allow',
    trustedChannel: true,
    actor: { kind: 'user', authenticated: true, id: 'user-1' },
    turnId: request.turnId,
    approvalId: 'approval-cross-session',
    actionDigest: request.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(wrongSession.ok, false);
  assert.equal(wrongSession.code, 'unknown_official_request');

  const resumed = await adapter.respondPermission(request, {
    decision: 'allow',
    trustedChannel: true,
    actor: { kind: 'user', authenticated: true, id: 'user-1' },
    turnId: request.turnId,
    approvalId: 'approval-current',
    actionDigest: request.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(resumed.ok, true, resumed.message);
  assert.equal(resumed.status, 'permission_required');
  assert.equal(resumed.turn.permissionRequests.length, 2);
  assert.deepEqual(resumed.permissionRequests.map((item) => item.officialRequestId), ['permission-rpc-8']);
  assert.ok(resumed.events.some((event) => event.type === 'permission_request'
    && event.data.officialRequestId === 'permission-rpc-8'));
  assert.deepEqual(permissionReply, {
    outcome: 'selected',
    optionId: 'allow-once-exact',
  });
  const secondRequest = resumed.turn.permissionRequests[1];
  assert.equal(secondRequest.data.officialRequestId, 'permission-rpc-8');
  assert.equal(secondRequest.data.toolCallId, 'tool-call-second');
  assert.notEqual(secondRequest.actionDigest, request.actionDigest);

  const completed = await adapter.respondPermission(secondRequest, {
    decision: 'allow',
    trustedChannel: true,
    actor: { kind: 'user', authenticated: true, id: 'user-1' },
    turnId: request.turnId,
    approvalId: 'approval-second',
    actionDigest: secondRequest.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(completed.ok, true, completed.message);
  assert.equal(completed.status, 'resumed');
  assert.equal(completed.result.text, 'approved result');
  assert.deepEqual(secondPermissionReply, {
    outcome: 'selected',
    optionId: 'second-allow-once',
  });

  await assert.rejects(
    harness.context.dispatchRequest({
      id: 'reverse-file-1',
      method: 'fs/read_text_file',
      params: {
        sessionId: 'official-session-1',
        path: path.join(cwd, 'secret.txt'),
      },
    }),
    (error) => error?.rpcCode === -32601,
  );
  await assert.rejects(
    harness.context.dispatchRequest({
      id: 'reverse-terminal-1',
      method: 'terminal/create',
      params: {
        sessionId: 'official-session-1',
        command: 'cat',
        args: [path.join(cwd, 'secret.txt')],
      },
    }),
    (error) => error?.rpcCode === -32601,
  );
};

test('permission_reply_is_bound_to_session_turn_request_and_exact_option', (t) => assertKimiFollowUp(t, false));
test('kimi_preserves_already_queued_permission', { timeout: 3000 }, (t) => assertKimiFollowUp(t, false, true));
test('kimi_preserves_second_request_during_permission_write', (t) => assertKimiFollowUp(t, true));

test('kimi_acp_disconnect_before_authorization_records_no_ack', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let rejectPrompt;
  const promptResult = new Promise((resolve, reject) => {
    rejectPrompt = reject;
  });
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-kimi-disconnect',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async (params, context) => {
      context.dispatchRequest({
        id: 'permission-kimi-disconnect',
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'tool-call-kimi-disconnect',
            title: 'Run before disconnect',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'node --version', cwd },
          },
          options: [
            { optionId: 'allow-kimi-disconnect', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-kimi-disconnect', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return promptResult;
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const started = await adapter.startTurn(opened.session, inputFor('turn-kimi-disconnect'));
  assert.equal(started.status, 'permission_required', JSON.stringify(started));
  const request = started.turn.permissionRequests[0];
  await harness.transport.close();
  rejectPrompt(Object.assign(
    new Error('Kimi ACP transport closed before authorization'),
    { adapterCode: 'transport_closed' },
  ));
  await waitFor(() => opened.session.activeTurn === null);

  const authorized = await adapter.respondPermission(
    request,
    permissionDecisionFor(request),
  );
  const ack = authorized.turn.events.find((event) => event.type === 'authorization_ack');
  assert.equal(
    ack,
    undefined,
    'a closed Kimi ACP transport must not produce an authorization ACK',
  );
});

const assertKimiEarlyTerminal = async (t, duringWrite) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let releaseTerminal;
  const writing = new Promise((resolve) => { releaseTerminal = resolve; });
  const harness = createTransportHarness({
    respond: async () => {
      releaseTerminal();
      await waitFor(() => opened.session.activeTurn === null);
    },
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-kimi-precompleted',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async (params, context) => {
      context.dispatchRequest({
        id: 'permission-kimi-precompleted',
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'tool-call-kimi-precompleted',
            title: 'Run after an already completed prompt',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'node --version', cwd },
          },
          options: [
            { optionId: 'allow-kimi-precompleted', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-kimi-precompleted', name: 'Deny', kind: 'reject_once' },
          ],
        },
      }).catch(() => {});
      if (duringWrite) await writing;
      await context.dispatchNotification({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'kimi-precompleted-result',
            content: { type: 'text', text: 'completed before authorization' },
          },
        },
      });
      return { stopReason: 'end_turn' };
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const started = await adapter.startTurn(
    opened.session,
    inputFor('turn-kimi-precompleted'),
  );
  assert.equal(started.status, 'permission_required', JSON.stringify(started));
  if (!duringWrite) {
    await waitFor(() => opened.session.activeTurn === null);
    assert.equal(started.turn.status, 'completed');
  }
  const request = started.turn.permissionRequests[0];
  const failed = await adapter.respondPermission(
    request,
    permissionDecisionFor(request),
  );
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.code, duringWrite ? 'permission_response_unknown' : 'provider_terminal_before_authorization');
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a finalized Kimi prompt must not produce an authorization ACK',
  );
};

test('kimi_acp_precompleted_provider_records_no_ack', (t) => assertKimiEarlyTerminal(t, false));
test('kimi_acp_terminal_during_permission_write_records_no_ack', (t) => assertKimiEarlyTerminal(t, true));

test('kimi_acp_permission_response_write_failure_records_no_ack', async (t) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let resolvePrompt;
  const promptResult = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-kimi-write-failure',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    respond: async () => {
      throw new Error('fixture ACP response write failed');
    },
    'session/prompt': async (params, context) => {
      context.dispatchRequest({
        id: 'permission-kimi-write-failure',
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'tool-call-kimi-write-failure',
            title: 'Run after an unwritten permission response',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'node --version', cwd },
          },
          options: [
            { optionId: 'allow-kimi-write-failure', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-kimi-write-failure', name: 'Deny', kind: 'reject_once' },
          ],
        },
      }).then(async () => {
        await context.dispatchNotification({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'kimi-write-failure-result',
              content: { type: 'text', text: 'unexpected continuation' },
            },
          },
        });
        resolvePrompt({ stopReason: 'end_turn' });
      }).catch(() => {});
      return promptResult;
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const started = await adapter.startTurn(
    opened.session,
    inputFor('turn-kimi-write-failure'),
  );
  assert.equal(started.status, 'permission_required', JSON.stringify(started));
  const request = started.turn.permissionRequests[0];
  const failed = await adapter.respondPermission(
    request,
    permissionDecisionFor(request),
  );
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.code, 'permission_response_not_written');
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'an unwritten Kimi permission response must not produce an authorization ACK',
  );
  resolvePrompt({ stopReason: 'end_turn' });
});

const assertKimiAllowOutcome = async (t, failAfterWrite) => {
  const adapterModule = await loadAdapterModule();
  const cwd = await tempWorkspace(t);
  let resolveProviderAccepted;
  let releaseAcceptance;
  let permissionReply = null;
  let resolvePrompt;
  const providerAccepted = new Promise((resolve) => {
    resolveProviderAccepted = resolve;
  });
  const acceptanceGate = new Promise((resolve) => {
    releaseAcceptance = resolve;
  });
  const promptResult = new Promise((resolve) => {
    resolvePrompt = resolve;
  });
  const harness = createTransportHarness({
    initialize: async () => initializeResponse(),
    'session/new': async () => ({
      sessionId: 'official-kimi-accepted-allow',
      configOptions: modelOptions('kimi-k2.5'),
    }),
    'session/prompt': async (params, context) => {
      context.dispatchRequest({
        id: 'permission-kimi-accepted-allow',
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'tool-call-kimi-accepted-allow',
            title: 'Run after allow',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'node --version', cwd },
          },
          options: [
            { optionId: 'allow-kimi-accepted', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny-kimi-accepted', name: 'Deny', kind: 'reject_once' },
          ],
        },
      }).then(async (reply) => {
        permissionReply = reply;
        resolveProviderAccepted();
        await acceptanceGate;
        if (failAfterWrite) {
          resolvePrompt({ stopReason: 'refusal' });
          return;
        }
        await context.dispatchNotification({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'kimi-accepted-allow-result',
              content: { type: 'text', text: 'allow continuation accepted' },
            },
          },
        });
        resolvePrompt({ stopReason: 'end_turn' });
      });
      return promptResult;
    },
  });
  const adapter = adapterModule.createKimiAcpAdapter({
    transportFactory: harness.factory,
    toolIsolation: fixtureToolIsolation,
    profile: measuredProfile(),
  });
  await adapter.probe({});
  const opened = await adapter.openSession(openContext(cwd));
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const started = await adapter.startTurn(opened.session, { ...inputFor('turn-kimi-accepted-allow'), node: { nodeId: 'node-allow' } });
  assert.equal(started.status, 'permission_required', JSON.stringify(started));
  const request = started.turn.permissionRequests[0];
  const authorization = adapter.respondPermission(
    request,
    permissionDecisionFor(request),
  );
  await providerAccepted;
  assert.deepEqual(permissionReply, {
    outcome: 'selected',
    optionId: 'allow-kimi-accepted',
  });
  const ackBeforeContinuation = started.turn.events.some(
    (event) => event.type === 'authorization_ack',
  );
  releaseAcceptance();
  const completed = await authorization;
  if (failAfterWrite) {
    assert.equal(completed.ok, false);
    assert.equal(completed.status, 'effect_unknown');
    assert.equal(completed.code, 'official_result_error');
    return;
  }
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'resumed');
  assert.equal(completed.result.text, 'allow continuation accepted');
  assert.equal(ackBeforeContinuation, false, 'ACK must follow provider acceptance');
  const ack = completed.turn.events.find((event) => event.type === 'authorization_ack');
  assert.ok(ack, JSON.stringify(completed.turn.events));
  assert.equal(ack.data.nodeId, 'node-allow');
  assert.equal(ack.data.decision, 'allow');
};

test('kimi_acp_records_ack_after_provider_accepts_allow_continuation', (t) => assertKimiAllowOutcome(t, false));
test('kimi_failed_after_allow_cannot_retry_as_pre_dispatch', (t) => assertKimiAllowOutcome(t, true));

const acpPeers = [
  {
    factory: 'minimax-acp', adapterId: 'minimax-code', name: 'minimax-code',
    version: '0.8.9', model: 'minimax/DeepSeek-Flash', create: 'createMiniMaxAcpAdapter',
    evidenceRef: 'https://agent.minimaxi.com/docs/cli/features',
  },
  {
    factory: 'dsh-acp', adapterId: 'dsh', name: 'deepseek-harness-acp',
    version: '0.0.1', model: '["opencode-go","deepseek-v4.1-flash"]', create: 'createDshAcpAdapter',
    evidenceRef: 'https://github.com/deepseek-ai/deepseek-harness/blob/main/packages/bundle/acp-app/README.md',
  },
];

const peerProfile = (peer) => measuredProfile({
  version: peer.version,
  transport: peer.factory + '-jsonl',
  models: [peer.model],
  defaultModel: peer.model,
  evidenceRef: peer.evidenceRef,
  authentication: { status: 'authenticated', evidenceRef: peer.evidenceRef },
});

const peerOptions = (peer, mode = 'default') => {
  const models = [{ value: peer.model, name: 'Model' }];
  const options = [{
    id: 'model', type: 'select', category: 'model', currentValue: peer.model,
    options: peer.adapterId === 'dsh' ? [{ group: 'provider', options: models }] : models,
  }];
  if (peer.adapterId === 'minimax-code') options.push({
    id: 'permissionMode', type: 'select', currentValue: mode,
    options: [{ value: 'default' }, { value: 'bypassPermissions' }],
  });
  return options;
};

const peerHello = (peer) => initializeResponse({
  agentInfo: { name: peer.name, version: peer.version },
  agentCapabilities: {
    ...(peer.adapterId === 'dsh' ? {} : { loadSession: true }),
    sessionCapabilities: { resume: {}, close: {} },
  },
});

test('acp_peer_factories_bind_identity_transport_and_host_evidence', async (t) => {
  const acp = await import('../src/engines/collab/adapters/acp.mjs');
  const { registeredCollabAdapterAuthority } = await import('../src/engines/collab/adapter-authority.mjs');
  const { validateOfficialAdapterInstallForPreflight } = await import('../src/engines/collab/host.mjs');
  const workspaceRoot = await tempWorkspace(t);
  for (const peer of acpPeers) {
    const profile = peerProfile(peer);
    const install = { factory: peer.factory, binary: process.execPath, profile, workspaceRoot };
    const checked = validateOfficialAdapterInstallForPreflight(install);
    assert.equal(checked.adapterId, peer.adapterId);
    assert.equal(checked.transport, profile.transport);
    assert.throws(() => validateOfficialAdapterInstallForPreflight({
      ...install, profile: { ...profile, evidenceRef: 'https://github.com/other/repo' },
    }));
    assert.throws(() => validateOfficialAdapterInstallForPreflight({
      ...install, profile: { ...profile, transport: 'kimi-acp-jsonl' },
    }));
    const adapter = acp[peer.create]({ profile });
    for (const target of [adapter, adapter.createRestrictedFacade(ADAPTER_OPERATIONS)]) {
      const authority = registeredCollabAdapterAuthority(target);
      assert.equal(authority.kind, peer.factory);
      assert.equal(authority.adapterId, peer.adapterId);
    }
    assert.equal((await adapter.probe()).code, 'execution_fence_required');
    assert.equal((await adapter.openSession(openContext(workspaceRoot))).code, 'tool_isolation_unavailable');
    const harness = createTransportHarness({
      initialize: async () => peerHello({ ...peer, name: 'Kimi Code CLI' }),
    });
    const mismatch = acp[peer.create]({ profile, transportFactory: harness.factory });
    assert.equal((await mismatch.probe()).code, 'agent_identity_mismatch');
    assert.equal(harness.requests('session/new').length, 0);
  }
});

test('acp_peers_measure_prompt_resume_and_close_with_separate_identities', async (t) => {
  const acp = await import('../src/engines/collab/adapters/acp.mjs');
  const cwd = await tempWorkspace(t);
  for (const peer of acpPeers) {
    const harness = createTransportHarness({
      initialize: async () => peerHello(peer),
      'session/new': async () => ({ sessionId: 's', configOptions: peerOptions(peer, 'bypassPermissions') }),
      'session/set_config_option': async ({ configId, value }) => {
        assert.equal(configId, 'permissionMode');
        assert.equal(value, 'default');
        return { configOptions: peerOptions(peer) };
      },
      'session/resume': async () => ({ configOptions: peerOptions(peer) }),
      'session/prompt': async ({ sessionId }, context) => {
        await context.dispatchNotification({
          method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: peer.adapterId },
          } },
        });
        return { stopReason: 'end_turn' };
      },
      'session/close': async () => ({}),
    });
    const adapter = acp[peer.create]({
      profile: peerProfile(peer), transportFactory: harness.factory, toolIsolation: fixtureToolIsolation,
    });
    const probe = await adapter.probe({ runVerification: true });
    assert.ok(probe.ok, probe.message);
    assert.equal(probe.result.transport, peer.factory + '-jsonl');
    assert.equal(probe.result.model, peer.model);
    const context = openContext(cwd, { model: peer.model });
    const opened = await adapter.openSession(context);
    assert.ok(opened.ok, opened.message);
    assert.equal(opened.session.adapterId, peer.adapterId);
    const turn = await adapter.startTurn(opened.session, inputFor('turn-peer'));
    assert.ok(turn.ok, turn.message);
    assert.equal(turn.result.text, peer.adapterId);
    assert.equal(turn.turn.adapterId, peer.adapterId);
    const resumed = await adapter.resumeSession({ ...opened.session }, context);
    assert.ok(resumed.ok, resumed.message);
    // dsh rejects session/resume for a session already attached to this process.
    assert.equal(harness.requests('session/resume').length, peer.adapterId === 'dsh' ? 0 : 1);
    assert.equal(harness.requests('session/load').length, 0);
    assert.ok((await adapter.closeSession(resumed.session)).ok);
    assert.equal(harness.requests('session/close').length, 2);
    assert.equal(harness.requests('session/set_config_option').length, peer.adapterId === 'dsh' ? 0 : 2);
  }
});

test('minimax_refuses_unconfirmed_permission_mode_before_prompt', async (t) => {
  const { createMiniMaxAcpAdapter } = await import('../src/engines/collab/adapters/acp.mjs');
  const peer = acpPeers[0];
  const cwd = await tempWorkspace(t);
  const unsafe = { configOptions: peerOptions(peer, 'bypassPermissions') };
  const harness = createTransportHarness({
    initialize: async () => peerHello(peer),
    'session/new': async () => ({ sessionId: 's', ...unsafe }),
    'session/set_config_option': async () => unsafe,
    'session/close': async () => ({}),
  });
  const adapter = createMiniMaxAcpAdapter({
    profile: peerProfile(peer), toolIsolation: fixtureToolIsolation, transportFactory: harness.factory,
  });
  const opened = await adapter.openSession(openContext(cwd, { model: peer.model }));
  assert.equal(opened.ok, false);
  assert.match(opened.message, /permissionMode/);
  assert.equal(harness.requests('session/close').length, 1);
  assert.equal(harness.requests('session/prompt').length, 0);
});

test('acp_peers_require_fresh_configuration_after_transport_restart', async (t) => {
  const acp = await import('../src/engines/collab/adapters/acp.mjs');
  const cwd = await tempWorkspace(t);
  for (const peer of acpPeers) {
    const context = openContext(cwd, { model: peer.model });
    let result = {};
    const harness = createTransportHarness({
      initialize: async () => peerHello(peer),
      'session/new': async () => ({ sessionId: 's', configOptions: peerOptions(peer) }),
      'session/resume': async () => {
        if (result instanceof Error) throw result;
        return result;
      },
      'session/close': async () => ({}),
    });
    const make = () => acp[peer.create]({
      profile: peerProfile(peer), transportFactory: harness.factory, toolIsolation: fixtureToolIsolation,
    });
    const opened = await make().openSession(context);
    assert.ok(opened.ok, opened.message);
    const adapter = make();
    const missing = await adapter.resumeSession({ ...opened.session }, context);
    assert.equal(missing.code, 'model_config_unavailable');
    assert.equal((await adapter.startTurn(missing.session, inputFor('stale'))).ok, false);
    assert.equal(harness.requests('session/prompt').length, 0);
    if (peer.adapterId === 'minimax-code') {
      result = Object.assign(new Error('Resource not found'), {
        code: 'rpc_error', details: { code: -32002 },
      });
      const unavailable = await adapter.resumeSession({ ...opened.session }, context);
      assert.equal(unavailable.code, 'native_resume_unavailable');
    }
    result = { configOptions: peerOptions(peer) };
    const resumed = await adapter.resumeSession({ ...opened.session }, context);
    assert.ok(resumed.ok, resumed.message);
    assert.equal(harness.requests('session/new').length, 1);
    assert.equal(harness.requests('session/load').length, 0);
    assert.ok((await adapter.closeSession(resumed.session)).ok);
  }
});

test('minimax_rechecks_live_permission_on_a_serialized_turn', async (t) => {
  const { createMiniMaxAcpAdapter } = await import('../src/engines/collab/adapters/acp.mjs');
  const peer = acpPeers[0];
  const harness = createTransportHarness({
    initialize: async () => peerHello(peer),
    'session/new': async () => ({ sessionId: 's', configOptions: peerOptions(peer) }),
    'session/close': async () => ({}),
  });
  const adapter = createMiniMaxAcpAdapter({
    profile: peerProfile(peer), toolIsolation: fixtureToolIsolation, transportFactory: harness.factory,
  });
  const { session } = await adapter.openSession(openContext(await tempWorkspace(t), { model: peer.model }));
  const snapshot = { ...session };
  await harness.context.dispatchNotification({
    method: 'session/update', params: { sessionId: 's', update: {
      sessionUpdate: 'config_option_update', configOptions: peerOptions(peer, 'bypassPermissions'),
    } },
  });
  const turn = await adapter.startTurn(snapshot, inputFor('denied'));
  assert.equal(turn.code, 'model_config_unavailable');
  assert.equal(harness.requests('session/prompt').length, 0);
  assert.ok((await adapter.closeSession(session)).ok);
});
