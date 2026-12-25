#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ADAPTER_OPERATIONS } from '../src/engines/collab/contract.mjs';
import { createKimiAcpStdioTransport } from '../src/engines/collab/adapters/kimi-acp-stdio.mjs';
import {
  createJsonlRpcChildTransport,
  createJsonlRpcChildTransportFactory,
} from './fixtures/collab/jsonl-rpc-child-transport.mjs';

// Ordering and backpressure are properties, not latency budgets. Fixture process
// startup on a loaded runner can exceed one second, so the race below only has to
// prove the property holds within a generous bound; the gate runner still bounds
// the whole case.
const NOTIFICATION_BUDGET_MS = 15_000;

// The budget timer must not outlive the race, otherwise a pending timer keeps the
// suite process alive after the case has already settled.
const raceWithBudget = async (promise, budgetMs) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), budgetMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const fixtureToolIsolation = {
  verify: async ({ operation }) => ({
    ok: true,
    evidenceRef: `fixture://kimi-acp-stdio/tool-isolation/${operation}`,
  }),
};

const fixtureExecutionFence = (cwd) => ({
  version: 1,
  verified: true,
  backend: 'fixture-transport',
  workspaceRoot: cwd,
  writeScope: [],
  userId: 'user-1',
  grantVersion: 1,
  network: false,
  networkPolicy: 'denied',
});

const createKimiFixtureTransportFactory = (binary) =>
  createJsonlRpcChildTransportFactory({
    command: binary,
    args: ['acp'],
    env: {
      PATH: process.env.PATH,
    },
  });

const measuredProfile = (overrides = {}) => ({
  status: 'ready',
  verified: true,
  transport: 'kimi-acp-jsonl',
  version: '2.9.1',
  evidenceRef: 'fixture://kimi-acp/2.9.1/initialize',
  authentication: {
    status: 'authenticated',
    evidenceRef: 'fixture://kimi-acp/2.9.1/session-new',
  },
  operations: [...ADAPTER_OPERATIONS],
  models: ['kimi-k2', 'kimi-k2.5'],
  defaultModel: 'kimi-k2.5',
  supportsEffort: false,
  ...overrides,
});

const writeKimiFixture = async (
  directory,
  logPath,
  sessionNewResponse,
  { promptDelayMs = 0, failSessionNewWhen = null } = {},
) => {
  const binary = path.join(directory, 'kimi-fixture.mjs');
  await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync, readdirSync, statSync } from 'node:fs';
import readline from 'node:readline';

const cwd = process.cwd();
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  kind: 'launch',
  argv: process.argv.slice(2),
  cwd,
  mode: statSync(cwd).mode & 0o777,
  entries: readdirSync(cwd),
  privateSentinel: Boolean(process.env.RELAY_HOST_TEST_PRIVATE),
}) + '\\n');
if (process.argv[2] !== 'acp') process.exit(2);

const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    kind: 'request',
    jsonrpc: message.jsonrpc,
    method: message.method,
    params: message.params,
  }) + '\\n');
  if (message.method === 'initialize') {
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Kimi Code CLI', version: '2.9.1' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
        },
        authMethods: [],
      },
    });
    return;
  }
  if (message.method === 'session/new') {
    const failWhen = ${JSON.stringify(failSessionNewWhen)};
    if (failWhen && String(message.params?.cwd || '').startsWith(failWhen)) {
      send({ id: message.id, error: { code: -32000, message: 'No provider configured' } });
      return;
    }
    send({ id: message.id, ...${JSON.stringify(sessionNewResponse)} });
    return;
  }
  if (message.method === 'session/close') {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'session/prompt') {
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
      kind: 'prompt_started',
      sessionId: message.params.sessionId,
    }) + '\\n');
    send({
      method: 'session/update',
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'fixture-message',
          content: { type: 'text', text: 'fixture prompt completed' },
        },
      },
    });
    setTimeout(() => {
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
        kind: 'prompt_ended',
        sessionId: message.params.sessionId,
      }) + '\\n');
    }, ${promptDelayMs});
    return;
  }
  if (message.method === '$/cancelRequest') return;
  if (Object.hasOwn(message, 'id')) {
    send({
      id: message.id,
      error: { code: -32601, message: 'unexpected fixture request: ' + message.method },
    });
  }
});
`, { mode: 0o700 });
  await chmod(binary, 0o700);
  return binary;
};

const sessionConfig = () => ({
  sessionId: 'kimi-provider-session',
  modes: {
    currentModeId: 'default',
    availableModes: [{ id: 'default', name: 'Default' }],
  },
  configOptions: [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'kimi-k2.5',
    options: [
      { value: 'kimi-k2', name: 'Kimi K2' },
      { value: 'kimi-k2.5', name: 'Kimi K2.5' },
    ],
  }],
});

const readLog = async (filename) => {
  try {
    return (await readFile(filename, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
};

const waitForLogEntry = async (filename, predicate, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = await readLog(filename);
    const found = entries.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('fixture log entry was not observed before timeout');
};

const writeNotificationFixture = async (directory) => {
  const binary = path.join(directory, 'notification-fixture.mjs');
  await writeFile(binary, `#!/usr/bin/env node
import readline from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
send({ method: 'fixture/notification', params: { seq: 1 } });
send({ method: 'fixture/notification', params: { seq: 2 } });
send({ method: 'fixture/notification', params: { seq: 3 } });
readline.createInterface({ input: process.stdin });
`, { mode: 0o700 });
  await chmod(binary, 0o700);
  return binary;
};

test('official_kimi_transports_reject_untrusted_execution_boundary_before_spawn', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-boundary-'));
  const workspace = await realpath(directory);
  const marker = path.join(directory, 'child-started');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'boundary-fixture.mjs'), `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'started');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const binary = path.join(directory, 'boundary-fixture.mjs');

  let transport = null;
  try {
    assert.throws(
      () => {
        transport = createKimiAcpStdioTransport({
          binary,
          cwd: workspace,
          executionFence: {
            verified: true,
            fenceCustody: 'context',
            fenceEnforced: true,
            wrapInvocation: ({ binary: command, args }) => ({
              binary: command,
              args,
            }),
          },
        });
      },
      /trusted execution fence/i,
    );
  } finally {
    await transport?.close?.();
  }
  await assert.rejects(access(marker), (error) => error?.code === 'ENOENT');
});

test('official_kimi_probe_open_and_resume_reject_untrusted_boundary_without_spawn', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-launch-boundary-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-boundary-'));
  const logPath = path.join(directory, 'fixture.jsonl');
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const createAdapter = () => createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    toolIsolation: fixtureToolIsolation,
  });
  const forgedFence = {
    version: 1,
    verified: true,
    fenceCustody: 'context',
    fenceEnforced: true,
    backend: 'sandbox-exec',
    workspaceRoot: workspace,
    writeScope: [],
    tempRoot: directory,
    userId: 'user-1',
    grantVersion: 1,
    network: false,
    networkPolicy: 'denied',
    wrapInvocation: ({ binary: command, args }) => ({ binary: command, args }),
  };

  const probed = await createAdapter().probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, false);
  assert.equal(probed.code, 'execution_fence_required');
  assert.deepEqual(await readLog(logPath), []);

  const opened = await createAdapter().openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence: forgedFence,
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(opened.ok, false);
  assert.equal(opened.code, 'execution_fence_required');
  assert.deepEqual(await readLog(logPath), []);

  const resumed = await createAdapter().resumeSession({
    adapterId: 'kimi-code',
    officialSessionId: 'fixture-session',
    cwd: workspace,
    participantId: 'participant-1',
    role: 'worker',
    model: 'kimi-k2.5',
    models: ['kimi-k2', 'kimi-k2.5'],
    writeScope: [],
    executionFence: forgedFence,
    userId: 'user-1',
    grantVersion: 1,
    status: 'ready',
    closed: false,
  }, {
    cwd: workspace,
    participantId: 'participant-1',
    role: 'worker',
    model: 'kimi-k2.5',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.code, 'execution_fence_required');
  assert.deepEqual(await readLog(logPath), []);
});

test('default_kimi_transport_spawns_acp_and_verifies_provider_session_capability', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-stdio-'));
  const workspace = await realpath(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-root-'));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  });
  const previous = process.env.RELAY_HOST_TEST_PRIVATE;
  process.env.RELAY_HOST_TEST_PRIVATE = 'must-not-reach-child';
  t.after(() => {
    if (previous === undefined) delete process.env.RELAY_HOST_TEST_PRIVATE;
    else process.env.RELAY_HOST_TEST_PRIVATE = previous;
  });

  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: createKimiFixtureTransportFactory(binary),
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, true, probed.message);
  assert.equal(probed.status, 'ready');
  assert.equal(probed.capability.adapterId, 'kimi-code');
  assert.deepEqual(probed.capability.models, ['kimi-k2', 'kimi-k2.5']);
  assert.equal(
    probed.capability.authentication.status,
    'provider_session_accepted',
  );
  assert.equal(
    probed.result.configured.authentication.status,
    'authenticated',
  );
  assert.equal(
    probed.result.measured.authentication.status,
    'provider_session_accepted',
  );
  assert.notEqual(
    probed.result.configured.evidenceRef,
    probed.result.measured.evidenceRef,
  );

  const log = await readLog(logPath);
  const launch = log.find((entry) => entry.kind === 'launch');
  assert.notEqual(launch.cwd, workspace);
  assert.equal(path.dirname(launch.cwd), await realpath(probeScratchRoot));
  assert.equal(launch.mode, 0o700);
  assert.deepEqual(launch.entries, []);
  assert.deepEqual(launch.argv, ['acp']);
  for (const frame of log.filter((entry) => entry.kind === 'request')) {
    assert.equal(frame.jsonrpc, '2.0', frame.method);
  }
  assert.equal(launch.privateSentinel, false);
  assert.ok(log.some((entry) => entry.kind === 'request' && entry.method === 'initialize'));
  const created = log.find((entry) => entry.kind === 'request' && entry.method === 'session/new');
  assert.equal(created.params.cwd, launch.cwd);
  assert.deepEqual(created.params.mcpServers, []);
  await assert.rejects(access(launch.cwd), (error) => error?.code === 'ENOENT');
});

test('open_session_closes_provider_session_when_model_selection_fails', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-open-cleanup-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-open-cleanup-probe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  let providerTransport = null;
  const fixtureFactory = createKimiFixtureTransportFactory(binary);
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: (...args) => {
      providerTransport = fixtureFactory(...args);
      return providerTransport;
    },
    toolIsolation: fixtureToolIsolation,
  });
  const opened = await adapter.openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k3',
    writeScope: [],
    executionFence: fixtureExecutionFence(workspace),
  });
  assert.equal(opened.ok, false);
  assert.equal(opened.code, 'capability_unsupported');
  assert.equal(adapter.getCapability().verified, true);
  const log = await readLog(logPath);
  const closed = log.find((entry) => entry.kind === 'request' && entry.method === 'session/close');
  assert.ok(closed, 'failed openSession must close the provider session it created');
  assert.equal(closed.params.sessionId, 'kimi-provider-session');
  await providerTransport?.close();
});

test('open_session_failure_preserves_running_session_and_capability', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-open-preserve-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-open-preserve-probe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const fixtureFactory = createKimiFixtureTransportFactory(binary);
  let sessionNewCalls = 0;
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: (...args) => {
      const transport = fixtureFactory(...args);
      const request = transport.request.bind(transport);
      return {
        ...transport,
        request: async (method, params, requestOptions) => {
          if (method === 'session/new') {
            sessionNewCalls += 1;
            if (sessionNewCalls > 1) {
              const error = new Error('No provider configured');
              error.rpcCode = -32000;
              throw error;
            }
          }
          return request(method, params, requestOptions);
        },
      };
    },
    toolIsolation: fixtureToolIsolation,
  });
  const executionFence = fixtureExecutionFence(workspace);
  const opened = await adapter.openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence,
  });
  assert.equal(opened.ok, true, opened.message);
  t.after(async () => {
    await adapter.closeSession(opened.session).catch(() => {});
  });
  const failed = await adapter.openSession({
    participantId: 'participant-2',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence,
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.code, 'provider_unavailable', JSON.stringify(failed));
  assert.equal(adapter.getCapability().verified, true);
  assert.equal(adapter.getCapabilityError(), null);
  const turn = await adapter.startTurn(opened.session, {
    turnId: 'turn-after-open-session-failure',
    messages: [{ messageId: 'message-1', body: 'keep the existing session usable' }],
    inputRefs: [],
  });
  assert.equal(turn.ok, true, turn.message);
  assert.equal(turn.status, 'completed');
  const closed = await adapter.closeSession(opened.session);
  assert.equal(closed.ok, true, closed.message);
});

test('probe_failure_preserves_running_session_and_capability', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-preserve-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-preserve-root-'));
  const probeRoot = await realpath(probeScratchRoot);
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  }, {
    failSessionNewWhen: path.join(probeRoot, path.sep),
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: createKimiFixtureTransportFactory(binary),
    toolIsolation: fixtureToolIsolation,
  });
  const opened = await adapter.openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence: fixtureExecutionFence(workspace),
  });
  assert.equal(opened.ok, true, opened.message);

  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, false);
  assert.equal(probed.code, 'provider_unavailable');
  assert.equal(adapter.getCapability().verified, true);
  assert.equal(adapter.getCapabilityError(), null);

  const turn = await adapter.startTurn(opened.session, {
    turnId: 'turn-survives-probe',
    messages: [{ messageId: 'message-1', body: 'keep the production session usable' }],
    inputRefs: [],
  });
  assert.equal(turn.ok, true, turn.message);
  assert.equal(turn.status, 'completed');
  const closed = await adapter.closeSession(opened.session);
  assert.equal(closed.ok, true, closed.message);
  assert.equal(closed.result.transportClosed, true);
});

test('probe_cleanup_failure_does_not_revoke_verified_capability', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-cleanup-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-cleanup-root-'));
  const probeRoot = await realpath(probeScratchRoot);
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: createKimiFixtureTransportFactory(binary),
    toolIsolation: fixtureToolIsolation,
    removeProbeWorkspace: async (target) => {
      await rm(target, { recursive: true, force: true });
      throw new Error('simulated probe cleanup failure');
    },
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, false);
  assert.equal(probed.code, 'probe_cleanup_failed');
  assert.equal(adapter.getCapability().verified, true);
  assert.equal(adapter.getCapabilityError(), null);
  const launch = (await readLog(logPath)).find((entry) => entry.kind === 'launch');
  assert.equal(path.dirname(launch.cwd), probeRoot);
});

test('concurrent_probe_does_not_close_a_running_kimi_provider_session', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-concurrent-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-concurrent-probe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  }, {
    promptDelayMs: 150,
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: createKimiFixtureTransportFactory(binary),
    toolIsolation: fixtureToolIsolation,
  });
  const opened = await adapter.openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence: fixtureExecutionFence(workspace),
  });
  assert.equal(opened.ok, true, opened.message);

  const turnPromise = adapter.startTurn(opened.session, {
    turnId: 'turn-running',
    messages: [{ messageId: 'message-1', body: 'finish the active prompt' }],
    inputRefs: [],
  });
  await waitForLogEntry(logPath, (entry) => entry.kind === 'prompt_started');

  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, true, probed.message);
  const turn = await turnPromise;
  assert.equal(turn.ok, true, turn.message);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.result.text, 'fixture prompt completed');

  const log = await readLog(logPath);
  const launches = log.filter((entry) => entry.kind === 'launch');
  assert.equal(launches.length, 2);
  assert.equal(launches[0].cwd, workspace);
  assert.notEqual(launches[1].cwd, workspace);
  assert.equal(path.dirname(launches[1].cwd), await realpath(probeScratchRoot));
  await adapter.closeSession(opened.session);
});

test('prompt_deadline_is_independent_from_the_shorter_control_deadline', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-deadline-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-deadline-probe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  }, {
    promptDelayMs: 3_500,
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    requestTimeoutMs: 3_000,
    promptTimeoutMs: 6_000,
    transportFactory: createKimiFixtureTransportFactory(binary),
    toolIsolation: fixtureToolIsolation,
  });
  const opened = await adapter.openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence: fixtureExecutionFence(workspace),
  });
  assert.equal(opened.ok, true, opened.message);
  const turn = await adapter.startTurn(opened.session, {
    turnId: 'turn-deadline',
    messages: [{ messageId: 'message-1', body: 'use the prompt deadline' }],
    inputRefs: [],
  });
  assert.equal(turn.ok, true, turn.message);
  assert.equal(turn.status, 'completed');
  await adapter.closeSession(opened.session);
});

test('prompt_timeout_is_bounded_and_reports_an_unknown_side_effect', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-prompt-timeout-'));
  const workspace = await realpath(directory);
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-timeout-probe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    result: sessionConfig(),
  }, {
    promptDelayMs: 500,
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    requestTimeoutMs: 3_000,
    promptTimeoutMs: 100,
    transportFactory: createKimiFixtureTransportFactory(binary),
    toolIsolation: fixtureToolIsolation,
  });
  const opened = await adapter.openSession({
    participantId: 'participant-1',
    role: 'worker',
    cwd: workspace,
    model: 'kimi-k2.5',
    writeScope: [],
    executionFence: fixtureExecutionFence(workspace),
  });
  assert.equal(opened.ok, true, opened.message);
  const turn = await adapter.startTurn(opened.session, {
    turnId: 'turn-timeout',
    messages: [{ messageId: 'message-1', body: 'respect the bounded prompt deadline' }],
    inputRefs: [],
  });
  assert.equal(turn.ok, false);
  assert.equal(turn.status, 'effect_unknown');
  assert.equal(turn.code, 'turn_timeout');
  await adapter.closeSession(opened.session);
});

test('ordered_notifications_are_opt_in_and_bounded', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-jsonl-notifications-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = await writeNotificationFixture(directory);
  const completed = [];
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const transport = createJsonlRpcChildTransport({
    command: binary,
    args: [],
    orderedNotifications: true,
    maxPendingNotifications: 4,
    onNotification: async (message) => {
      await new Promise((resolve) => {
        setTimeout(resolve, (4 - message.params.seq) * 20);
      });
      completed.push(message.params.seq);
      if (completed.length === 3) resolveDone();
    },
    onProtocolError: (error) => resolveDone(error),
  });
  const result = await raceWithBudget(done, NOTIFICATION_BUDGET_MS);
  await transport.close({ force: true });
  assert.deepEqual(completed, [1, 2, 3], String(result));

  let protocolError = null;
  let resolveProtocolError;
  const backpressure = new Promise((resolve) => {
    resolveProtocolError = resolve;
  });
  const blocked = createJsonlRpcChildTransport({
    command: binary,
    args: [],
    orderedNotifications: true,
    maxPendingNotifications: 1,
    onNotification: () => new Promise(() => {}),
    onProtocolError: (error) => {
      protocolError = error;
      resolveProtocolError(error);
    },
  });
  const bounded = await raceWithBudget(backpressure, NOTIFICATION_BUDGET_MS);
  await blocked.close({ force: true });
  assert.notEqual(bounded, 'timeout');
  assert.equal(protocolError?.code, 'notification_backpressure');
  assert.match(protocolError?.message || '', /maxPendingNotifications|notification backlog/i);
});

test('request_timeout_races_a_blocked_stdin_write', async () => {
  const transport = createJsonlRpcChildTransport({
    command: process.execPath,
    args: ['-e', 'process.stdin.pause(); setInterval(() => {}, 1000);'],
    requestTimeoutMs: 100,
  });
  const startedAt = Date.now();
  try {
    await assert.rejects(
      transport.request('session/prompt', {
        prompt: [{ type: 'text', text: 'x'.repeat(8 * 1024 * 1024) }],
      }, { timeoutMs: 100 }),
      (error) => error?.code === 'rpc_timeout',
    );
    assert.ok(Date.now() - startedAt < 2_000, 'request remained blocked on stdin');
  } finally {
    await transport.close({ force: true });
  }
});

test('kimi_initialize_success_does_not_hide_session_new_provider_failure', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-stdio-fail-'));
  const workspace = await realpath(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const probeScratchRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-probe-fail-root-'));
  t.after(() => rm(probeScratchRoot, { recursive: true, force: true }));
  const logPath = path.join(directory, 'fixture.jsonl');
  const binary = await writeKimiFixture(directory, logPath, {
    error: { code: -32000, message: 'No provider configured' },
  });
  const { createKimiAcpAdapter } = await import(
    '../src/engines/collab/adapters/kimi-acp.mjs'
  );
  const adapter = createKimiAcpAdapter({
    binary,
    profile: measuredProfile(),
    workspaceRoot: workspace,
    probeScratchRoot,
    transportFactory: createKimiFixtureTransportFactory(binary),
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, false);
  assert.equal(probed.status, 'capability_unavailable');
  assert.equal(probed.code, 'provider_unavailable');
  assert.equal(adapter.getCapability().verified, false);

  const launch = (await readLog(logPath)).find((entry) => entry.kind === 'launch');
  assert.equal(launch.mode, 0o700);
  assert.deepEqual(launch.entries, []);
  await assert.rejects(access(launch.cwd), (error) => error?.code === 'ENOENT');
});
