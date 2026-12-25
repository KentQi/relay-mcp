#!/usr/bin/env node
// Offline contract for the official Codex app-server stdio adapter.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createJsonlRpc } from '../src/engines/collab/adapters/jsonl-rpc.mjs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ADAPTER_OPERATIONS,
  collabConstraintsDigest,
} from '../src/engines/collab/contract.mjs';
import { createAdapterRegistry } from '../src/engines/collab/adapters/registry.mjs';
import { createCollabExecutionFence } from '../src/engines/collab/execution-fence.mjs';
import { CollabRuntime } from '../src/engines/collab/runtime.mjs';
import {
  createJsonlRpcChildTransport,
  createJsonlRpcChildTransportFactory,
} from './fixtures/collab/jsonl-rpc-child-transport.mjs';

const loadAdapterModule = async () => {
  try {
    return await import('../src/engines/collab/adapters/codex-app-server.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return {};
    throw error;
  }
};

const expectedCodexAuthority = async (adapter) => (
  (await loadAdapterModule()).registeredCodexAppServerAdapterAuthority?.(adapter)
  || null
);

const measuredProfile = () => ({
  ok: true,
  status: 'ready',
  verified: true,
  transport: 'app-server',
  version: '0.176.0-alpha.10',
  evidenceRef: 'fixture://codex-app-server/0.176.0-alpha.10',
  authentication: {
    status: 'authenticated',
    evidenceRef: 'fixture://codex-app-server/authentication',
  },
  models: ['gpt-6.2-sol'],
  modelEfforts: {
    'gpt-6.2-sol': ['low'],
  },
  supportsEffort: true,
  defaultModel: 'gpt-6.2-sol',
  defaultEffort: 'low',
  catalogEvidenceRef: 'fixture://codex-app-server/model-catalog',
  effectiveConfigurations: [{
    model: 'gpt-6.2-sol',
    effort: 'low',
    evidenceRef: 'fixture://codex-app-server/thread-start-and-turn-completed',
  }],
  efforts: ['low'],
  permissionProfile: 'relay_p0',
});

// Allow cold fixture processes to start under CI load. Timeout-specific
// cases set their own short deadline independently of startup.
const FIXTURE_STARTUP_MS = 5_000;
const waitFor = async (predicate, timeoutMs = FIXTURE_STARTUP_MS) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition was not observed before timeout');
};

const fixtureScript = (directory, source) => {
  const filename = path.join(directory, `fixture-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(
    filename,
    source.startsWith('#!') ? source : `#!/usr/bin/env node\n${source}`,
    'utf8',
  );
  chmodSync(filename, 0o700);
  return filename;
};

const readFixtureLog = (filename) => {
  if (!filename) return [];
  try {
    return readFileSync(filename, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
};

const inputFor = (turnId, body = 'registered collaboration message') => ({
  turnId,
  messages: [{
    messageId: `message-${turnId}`,
    sender: 'participant-1',
    body,
  }],
  inputRefs: [`ref-${turnId}`],
});

const makeAppServerFixture = (
  t,
  scenario = 'success',
  {
    fenceTempRootName = null,
    failureMessage = 'fixture provider rejected the turn',
  } = {},
) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'relay-codex-app-server-'));
  const workspace = path.join(directory, 'workspace');
  const fenceTempRoot = fenceTempRootName
    ? path.join(directory, fenceTempRootName)
    : null;
  if (fenceTempRoot) mkdirSync(fenceTempRoot, { recursive: true });
  const logPath = path.join(fenceTempRoot || directory, 'fixture.jsonl');
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const script = fixtureScript(directory, `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.FIXTURE_LOG;
const scenario = process.env.FIXTURE_SCENARIO || 'success';
const log = (value) => appendFileSync(logPath, JSON.stringify(value) + '\\n');

if (process.argv[2] === '--version') {
  log({ kind: 'version' });
  process.stdout.write('codex-cli 0.176.0-alpha.10\\n');
  process.exit(0);
}

if (process.argv[2] !== 'app-server') {
  log({ kind: 'unexpected_argv', argv: process.argv.slice(2) });
  process.exit(2);
}

const argv = process.argv.slice(2);
log({ kind: 'launch', argv, cwd: process.cwd() });
const configs = [];
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '-c') configs.push(argv[index + 1]);
}
const cwd = process.cwd();
const requiredConfigs = [
  'default_permissions="relay_p0"',
  'permissions.relay_p0.network.enabled=false',
  'mcp_servers={}',
  'hooks={}',
  'features.apps=false',
  'features.hooks=false',
  'features.plugins=false',
  'web_search="disabled"',
  'model_reasoning_effort="low"',
];
const filesystemConfig = configs.find((value) =>
  value.startsWith('permissions.relay_p0.filesystem='));
const safeConfig =
  requiredConfigs.every((value) => configs.includes(value))
  && filesystemConfig?.includes('":minimal" = "read"')
  && filesystemConfig.includes(JSON.stringify(cwd) + ' = "read"')
  && !configs.some((value) => /danger|readOnly|sandboxPolicy/i.test(value));
if (!safeConfig) {
  log({ kind: 'unsafe_config', configs });
  process.exit(3);
}

let initialized = false;
let turnNumber = 0;
let activeTurn = null;
const permissions = new Map();
const threadId = 'thread-fixture-1';
const send = (message) => {
  log({ kind: 'sent', message });
  process.stdout.write(JSON.stringify(message) + '\\n');
};
const response = (message, result) => send({ id: message.id, result });
const notify = (method, params) => send({ method, params });
const fail = (message, detail) => {
  response(message, null);
  send({
    id: message.id,
    error: { code: -32000, message: detail },
  });
};
const emitSuccess = () => {
  notify('item/started', {
    threadId,
    turnId: activeTurn.id,
    item: { id: 'foreign-message', type: 'agentMessage', text: 'foreign result' },
  });
  notify('item/completed', {
    threadId,
    turnId: 'turn-foreign',
    item: { id: 'foreign-message', type: 'agentMessage', text: 'foreign result' },
  });
  notify('item/completed', {
    threadId,
    turnId: activeTurn.id,
    item: {
      id: 'current-message',
      type: 'agentMessage',
      text: JSON.stringify({ outcome: 'propose', turn: turnNumber }),
    },
  });
  notify('turn/completed', {
    threadId,
    turn: {
      id: activeTurn.id,
      status: 'completed',
      items: [],
      error: null,
    },
  });
};
const emitFailure = () => {
  notify('turn/completed', {
    threadId,
    turn: {
      id: activeTurn.id,
      status: 'failed',
      items: [],
      error: { message: ${JSON.stringify(failureMessage)} },
    },
  });
};
const emitMissingResult = () => {
  notify('turn/completed', {
    threadId,
    turn: {
      id: activeTurn.id,
      status: 'completed',
      items: [],
      error: null,
    },
  });
};
const emitInterrupted = () => {
  notify('turn/completed', {
    threadId,
    turn: {
      id: activeTurn.id,
      status: 'interrupted',
      items: [],
      error: null,
    },
  });
};

const requestSecond = () => {
  const requestId = 'permission-request-2';
  permissions.set(requestId, activeTurn.id);
  send({
    id: requestId,
    method: 'item/commandExecution/requestApproval',
    params: {
      itemId: 'command-2',
      threadId,
      turnId: activeTurn.id,
      command: 'touch second.txt',
      cwd,
      availableDecisions: ['accept', 'decline', 'cancel'],
    },
  });
};

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  log({ kind: 'received', message });
  if (message.method === 'initialize') {
    if (message.params?.capabilities?.experimentalApi !== true) {
      send({
        id: message.id,
        error: { code: -32000, message: 'experimentalApi was not enabled' },
      });
      return;
    }
    initialized = true;
    response(message, {
      userAgent: 'relay-codex-app-server-fixture',
      platformFamily: 'unix',
      platformOs: 'macos',
    });
    return;
  }
  if (message.method === 'initialized') return;
  if (!initialized) {
    send({
      id: message.id,
      error: { code: -32000, message: 'not initialized' },
    });
    return;
  }
  if (message.method === 'permissionProfile/list') {
    if (message.params?.cwd !== cwd) {
      send({
        id: message.id,
        error: { code: -32000, message: 'permission profile cwd mismatch' },
      });
      return;
    }
    response(message, {
      data: [
        { id: 'relay_p0', allowed: true, description: 'Relay read-only node' },
        { id: ':workspace', allowed: true, description: 'workspace' },
      ],
      nextCursor: null,
    });
    return;
  }
  if (message.method === 'thread/start' || message.method === 'thread/resume') {
    const params = message.params || {};
    if (
      params.permissions !== 'relay_p0'
      || Object.hasOwn(params, 'sandbox')
      || Object.hasOwn(params, 'sandboxPolicy')
      || params.cwd !== cwd
      || params.approvalPolicy !== 'on-request'
      || params.approvalsReviewer !== 'user'
    ) {
      send({
        id: message.id,
        error: { code: -32000, message: 'unsafe or mismatched thread configuration' },
      });
      return;
    }
    response(message, {
      thread: {
        id: threadId,
        sessionId: threadId,
        cwd,
        cliVersion: '0.176.0-alpha.10',
        modelProvider: message.method === 'thread/resume' && scenario === 'provider-drift' ? 'custom' : 'openai',
        ephemeral: false,
        preview: '',
        projectId: null,
        source: 'appServer',
        status: { type: 'idle' },
        turns: [],
        createdAt: 1,
        updatedAt: 1,
      },
      model: 'gpt-6.2-sol',
      reasoningEffort: 'low',
      cwd,
      activePermissionProfile: { id: 'relay_p0', extends: null },
      approvalPolicy: message.method === 'thread/resume' && scenario === 'policy-drift' ? 'never' : 'on-request',
      approvalsReviewer: message.method === 'thread/resume' && scenario === 'reviewer-drift' ? 'other' : 'user',
      sandbox: { type: 'readOnly', access: { type: 'fullAccess' } },
      modelProvider: message.method === 'thread/resume' && scenario === 'provider-drift' ? 'custom' : 'openai',
      instructionSources: [],
    });
    return;
  }
  if (message.method === 'turn/start') {
    const params = message.params || {};
    if (
      params.threadId !== threadId
      || params.permissions !== 'relay_p0'
      || params.cwd !== cwd
      || params.model !== 'gpt-6.2-sol'
      || params.effort !== 'low'
      || params.approvalPolicy !== 'on-request'
      || Object.hasOwn(params, 'sandboxPolicy')
      || Object.hasOwn(params, 'sandbox')
    ) {
      send({
        id: message.id,
        error: { code: -32000, message: 'unsafe or mismatched turn configuration' },
      });
      return;
    }
    turnNumber += 1;
    activeTurn = { id: 'turn-fixture-' + turnNumber, responseId: message.id };
    response(message, {
      turn: {
        id: activeTurn.id,
        status: 'inProgress',
        items: [],
        error: null,
      },
    });
    notify('turn/started', {
      threadId,
      turn: { id: activeTurn.id, status: 'inProgress', items: [], error: null },
    });
    setTimeout(() => {
      if (['permission', 'double-permission', 'queued-permission', 'failed-after-allow', 'precompleted-permission'].includes(scenario)) {
        const requestId = 'permission-request-' + turnNumber;
        permissions.set(String(requestId), activeTurn.id);
        send({
          id: requestId,
          method: 'item/commandExecution/requestApproval',
          params: {
            itemId: 'command-' + turnNumber,
            startedAtMs: Date.now(),
            threadId,
            turnId: activeTurn.id,
            command: 'touch forbidden.txt',
            cwd,
            reason: 'fixture write request',
            availableDecisions: ['accept', 'decline', 'cancel'],
          },
        });
        if (scenario === 'queued-permission') requestSecond();
        if (scenario === 'precompleted-permission') {
          setTimeout(emitSuccess, 50);
        }
      } else if (scenario === 'failed') {
        emitFailure();
      } else if (scenario === 'missing-result') {
        emitMissingResult();
      } else if (!['cancel', 'hang'].includes(scenario)) {
        emitSuccess();
      }
    }, 5);
    return;
  }
  if (message.method === 'turn/interrupt') {
    if (message.params?.threadId !== threadId || message.params?.turnId !== activeTurn?.id) {
      send({
        id: message.id,
        error: { code: -32600, message: 'interrupt did not target the current turn' },
      });
      return;
    }
    response(message, {});
    setTimeout(emitInterrupted, 5);
    return;
  }
  if (Object.hasOwn(message, 'id') && !Object.hasOwn(message, 'method')) {
    const permissionTurnId = permissions.get(String(message.id));
    if (permissionTurnId) {
      permissions.delete(String(message.id));
      notify('serverRequest/resolved', {
        threadId,
        requestId: message.id,
      });
      if (scenario === 'double-permission' && String(message.id) === 'permission-request-1') {
        setTimeout(() => {
          requestSecond();
        }, 5);
      } else if (scenario === 'failed-after-allow') {
        setTimeout(emitFailure, 5);
      } else if (scenario !== 'precompleted-permission' && permissions.size === 0) {
        setTimeout(emitSuccess, 5);
      }
      return;
    }
    send({
      id: message.id,
      error: { code: -32600, message: 'unknown response target' },
    });
  }
});
`);

  const adapterModulePromise = loadAdapterModule();
  const adapterOptions = {
    binary: script,
    workspaceRoot: workspace,
    profile: measuredProfile(),
    versionProbe: async () => ({
      exitCode: 0,
      signal: null,
      stdout: 'codex-cli 0.176.0-alpha.10\n',
      stderr: '',
      timedOut: false,
      argv: [script, '--version'],
    }),
    transportFactory: createJsonlRpcChildTransportFactory(),
    env: {
      FIXTURE_LOG: logPath,
      FIXTURE_SCENARIO: scenario,
    },
    requestTimeoutMs: FIXTURE_STARTUP_MS,
    turnTimeoutMs: 1500,
    closeTimeoutMs: 250,
  };
  return {
    directory,
    workspace: realpathSync(workspace),
    fenceTempRoot,
    logPath,
    binary: script,
    adapterOptions,
    async createAdapter(module = null, overrides = {}) {
      const loaded = module || await adapterModulePromise;
      return loaded.createCodexAppServerAdapter({
        ...adapterOptions,
        ...overrides,
      });
    },
    async createUntrustedAdapter(module = null) {
      const loaded = module || await adapterModulePromise;
      return loaded.createCodexAppServerAdapter({
        binary: script,
        workspaceRoot: workspace,
        profile: measuredProfile(),
        env: {
          FIXTURE_LOG: logPath,
          FIXTURE_SCENARIO: scenario,
        },
        requestTimeoutMs: FIXTURE_STARTUP_MS,
        turnTimeoutMs: 1500,
        closeTimeoutMs: 250,
      });
    },
    log() {
      return readFixtureLog(logPath);
    },
  };
};

test('forged_codex_execution_evidence_starts_zero_children', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createUntrustedAdapter();
  const probed = await adapter.probe({
    runVerification: true,
    executionFence: {
      version: 1,
      verified: true,
      fenceCustody: 'context',
      fenceEnforced: true,
      backend: 'sandbox-exec',
      workspaceRoot: fixture.workspace,
      writeScope: [],
      tempRoot: fixture.directory,
      network: false,
      networkPolicy: 'denied',
    },
  });
  assert.equal(probed.ok, false);
  assert.equal(probed.code, 'execution_fence_required');
  assert.deepEqual(fixture.log(), []);
});

test('factory_uses_codex_id_profile_transport_and_safe_binary_resolution', async () => {
  const adapterModule = await loadAdapterModule();
  assert.equal(
    typeof adapterModule.createCodexAppServerAdapter,
    'function',
    'createCodexAppServerAdapter must be exported for host registration',
  );
  assert.equal(adapterModule.codexAppServerAdapterRegistration.adapterId, 'codex');
  assert.equal(
    adapterModule.codexAppServerAdapterRegistration.transport,
    'app-server',
  );
  assert.equal(
    adapterModule.codexAppServerAdapterRegistration.matchesProfile(measuredProfile()),
    true,
  );
  assert.equal(
    adapterModule.codexAppServerAdapterRegistration.matchesProfile({
      ...measuredProfile(),
      transport: 'exec-json',
    }),
    false,
  );
  assert.throws(
    () => adapterModule.createCodexAppServerAdapter({
      profile: { ...measuredProfile(), transport: 'exec-json' },
      workspaceRoot: '/fixture/workspace',
    }),
    /transport/i,
  );

  const adapter = adapterModule.createCodexAppServerAdapter({
    binary: '/fixture/codex',
    profile: measuredProfile(),
    workspaceRoot: '/fixture/workspace',
  });

  assert.equal(adapter.adapterId, 'codex');
  assert.equal(adapter.binary, '/fixture/codex');
  assert.equal(adapter.getCapability().transport, 'app-server');
  for (const operation of ADAPTER_OPERATIONS) {
    assert.equal(typeof adapter[operation], 'function', `missing adapter operation ${operation}`);
  }
  assert.equal(adapter.getCapability().verified, false);

  const registry = createAdapterRegistry([adapter]);
  const registered = registry.get('codex');
  assert.ok(registered, 'host registry must accept the factory output');
  assert.deepEqual(registered.getCapability().operations, [...ADAPTER_OPERATIONS, 'probeTurn']);
  const factoryRegistry = createAdapterRegistry();
  const factoryRegistered = adapterModule.codexAppServerAdapterRegistration.register(
    factoryRegistry,
    {
      binary: '/fixture/codex',
      profile: measuredProfile(),
      workspaceRoot: '/fixture/workspace',
    },
  );
  assert.equal(factoryRegistered.ok, true, factoryRegistered.message);
  assert.ok(factoryRegistry.get('codex'));

  const previous = process.env.RELAY_CODEX_BIN;
  process.env.RELAY_CODEX_BIN = '/verified/codex';
  try {
    assert.equal(
      adapterModule.createCodexAppServerAdapter().binary,
      '/verified/codex',
    );
  } finally {
    if (previous === undefined) delete process.env.RELAY_CODEX_BIN;
    else process.env.RELAY_CODEX_BIN = previous;
  }
  const unprofiled = adapterModule.createCodexAppServerAdapter();
  assert.equal(unprofiled.getCapability().verified, false);
  assert.equal(unprofiled.getCapability().models, undefined);
  assert.equal(unprofiled.getCapability().efforts, undefined);
});

test('jsonl_rpc_has_bounded_lines_timeouts_deferred_requests_and_explicit_close_evidence', async (t) => {
  const module = await import('../src/engines/collab/adapters/jsonl-rpc.mjs')
    .catch((error) => {
      if (error?.code === 'ERR_MODULE_NOT_FOUND') return {};
      throw error;
    });
  assert.equal(typeof module.spawnJsonlRpc, 'function');

  const directory = mkdtempSync(path.join(tmpdir(), 'relay-jsonl-rpc-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = fixtureScript(directory, `
import readline from 'node:readline';

const mode = process.argv[2];
if (mode === 'oversize') {
  process.stdout.write('x'.repeat(4096) + '\\n');
}
if (mode === 'stubborn') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'echo') {
    process.stdout.write(JSON.stringify({ id: message.id, result: { echoed: message.params } }) + '\\n');
    return;
  }
  if (message.method === 'never') return;
  if (message.method === 'trigger') {
    process.stdout.write(JSON.stringify({ method: 'fixture/notice', params: { value: 1 } }) + '\\n');
    process.stdout.write(JSON.stringify({
      id: 'server-request-1',
      method: 'fixture/ask',
      params: { value: 2 },
    }) + '\\n');
  }
  if (message.id === 'server-request-1') {
    process.stdout.write(JSON.stringify({
      method: 'fixture/answered',
      params: message.result,
    }) + '\\n');
  }
});
`);

  const notifications = [];
  const requests = [];
  const rpc = createJsonlRpcChildTransport({
    command: process.execPath,
    args: [script, 'normal'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    maxLineBytes: 2048,
    requestTimeoutMs: FIXTURE_STARTUP_MS,
    closeTimeoutMs: 250,
    onNotification(message) {
      notifications.push(message);
    },
    onRequest(message) {
      requests.push(message);
      return { defer: true };
    },
  });

  const echoed = await rpc.request('echo', { value: 7 });
  assert.deepEqual(echoed, { echoed: { value: 7 } });
  const first = rpc.request('echo', { value: 8 }, { id: 2 });
  const duplicate = rpc.request('echo', { value: 9 }, { id: 2 });
  const auto = rpc.request('echo', { value: 10 });
  t.after(() => rpc.close());
  const results = await Promise.race([
    Promise.allSettled([first, duplicate, auto]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('lost RPC response')), FIXTURE_STARTUP_MS).unref()),
  ]);
  assert.equal(results[1].reason?.code, 'duplicate_request_id');
  assert.deepEqual(results[0].value, { echoed: { value: 8 } });
  assert.deepEqual(results[2].value, { echoed: { value: 10 } });
  rpc.sendNotification('trigger', {});
  await waitFor(() => requests.length === 1);
  assert.equal(requests[0].id, 'server-request-1');
  await rpc.respond('server-request-1', { decision: 'accept' });
  await waitFor(() => notifications.some((item) => item.method === 'fixture/answered'));
  const closeEvidence = await rpc.close();
  assert.equal(closeEvidence.exited, true);
  assert.equal(closeEvidence.stdinClosed, true);

  const oversized = createJsonlRpcChildTransport({
    command: process.execPath,
    args: [script, 'oversize'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    maxLineBytes: 512,
    requestTimeoutMs: 1000,
    closeTimeoutMs: 100,
  });
  await assert.rejects(
    oversized.request('echo', {}),
    (error) => error.code === 'line_too_large',
  );
  await oversized.close();

  const timedOut = createJsonlRpcChildTransport({
    command: process.execPath,
    args: [script, 'normal'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    requestTimeoutMs: 50,
    closeTimeoutMs: 100,
  });
  await assert.rejects(
    timedOut.request('never', {}),
    (error) => error.code === 'rpc_timeout',
  );
  await timedOut.close();

  const stubborn = createJsonlRpcChildTransport({
    command: process.execPath,
    args: [script, 'stubborn'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    closeTimeoutMs: 100,
  });
  const stubbornEvidence = await stubborn.close();
  assert.deepEqual(stubbornEvidence.signals, ['SIGTERM', 'SIGKILL']);
});

test('jsonl_rpc_stalled_permission_write_is_bounded_and_late_success_is_ignored', async () => {
  for (const reason of ['timeout', 'close', 'exit', 'stdin']) {
    let finishWrite;
    const child = Object.assign(new EventEmitter(), {
      stdin: new Writable({ write(chunk, encoding, done) { finishWrite = done; } }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill(signal) { this.emit('close', null, signal); },
    });
    const rpc = createJsonlRpc({
      child,
      requestTimeoutMs: reason === 'timeout' ? 40 : 5000,
      closeTimeoutMs: 10,
    });
    const response = rpc.respond('approval', { decision: 'allow' });
    assert.equal(typeof finishWrite, 'function');
    let guard;
    const bounded = Promise.race([response, new Promise((resolve) => {
      guard = setTimeout(() => resolve('delivery did not settle'), 1000);
    })]);
    try {
      if (reason === 'close') void rpc.close({ force: true });
      if (reason === 'exit') child.emit('close', 0, null);
      if (reason === 'stdin') child.stdin.destroy();
      const code = { timeout: 'write_timeout', close: 'rpc_closed', exit: 'process_exited', stdin: 'write_failed' }[reason];
      await assert.rejects(bounded, { code });
      finishWrite();
      await assert.rejects(response, { code });
      if (reason === 'timeout') assert.equal(rpc.getEvidence().exited, true);
    } finally {
      clearTimeout(guard);
      await rpc.close({ force: true });
    }
  }
});

test('jsonl_rpc_rejects_untrusted_execution_fence_before_spawn', async (t) => {
  const module = await import('../src/engines/collab/adapters/jsonl-rpc.mjs');
  const directory = mkdtempSync(path.join(tmpdir(), 'relay-jsonl-rpc-boundary-'));
  const marker = path.join(directory, 'child-started');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = fixtureScript(directory, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'started');
setInterval(() => {}, 1000);
`);
  let rpc = null;
  try {
    assert.throws(
      () => {
        rpc = module.spawnJsonlRpc({
          command: process.execPath,
          args: [script],
          cwd: directory,
          executionFence: {
            verified: true,
            fenceCustody: 'context',
            fenceEnforced: true,
            wrapInvocation: ({ binary, args }) => ({ binary, args }),
          },
        });
      },
      /trusted execution fence/i,
    );
  } finally {
    await rpc?.close?.();
  }
  assert.equal(existsSync(marker), false);
});

test('probe_open_turns_and_native_resume_use_exact_profile_without_sandbox_policy', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  assert.equal(probed.status, 'ready');
  assert.equal(probed.capability.verified, true);
  assert.equal(probed.capability.transport, 'app-server');
  assert.equal(probed.result.workspace, fixture.workspace);
  assert.equal(probed.result.permissionProfile, 'relay_p0');

  const opened = await adapter.openSession({
    sessionId: 'session-1',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
  });
  assert.equal(opened.ok, true, opened.message);
  assert.equal(opened.status, 'ready');
  assert.equal(opened.session.officialRef, 'thread-fixture-1');
  assert.equal(opened.session.model, 'gpt-6.2-sol');
  assert.equal(opened.session.effort, 'low');
  assert.equal(opened.session.permissionProfile, 'relay_p0');
  assert.equal(opened.session.cwd, fixture.workspace);
  assert.equal(opened.turn, null);

  const first = await adapter.startTurn(opened.session, inputFor('relay-turn-1'));
  assert.equal(first.ok, true, first.message);
  assert.equal(first.status, 'completed');
  assert.equal(first.turn.officialTurnId, 'turn-fixture-1');
  assert.equal(first.result.text, '{"outcome":"propose","turn":1}');
  assert.equal(first.session, opened.session);

  const second = await adapter.startTurn(opened.session, {
    ...inputFor('relay-turn-2'),
    inputSnapshot: { reviewCandidate: { candidateId: 'review-current' } },
    authorizedInputs: { results: [{ resultId: 'integration-current' }] },
  });
  assert.equal(second.ok, true, second.message);
  assert.equal(second.turn.officialTurnId, 'turn-fixture-2');
  assert.equal(second.result.text, '{"outcome":"propose","turn":2}');
  const replayed = await adapter.readEvents(second.turn, 0);
  assert.equal(replayed.ok, true);
  assert.equal(replayed.events.length > 0, true);
  assert.equal(replayed.nextCursor, replayed.events.at(-1).seq);

  const snapshot = structuredClone(opened.session);
  const closed = await adapter.closeSession(opened.session);
  assert.equal(closed.ok, true);
  assert.equal(closed.status, 'closed');

  const resumedAdapter = await fixture.createAdapter();
  const resumedProbe = await resumedAdapter.probe({ runVerification: true });
  assert.equal(resumedProbe.ok, true, resumedProbe.message);
  const resumed = await resumedAdapter.resumeSession(structuredClone(snapshot), {
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
  });
  assert.equal(resumed.ok, true, resumed.message);
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.session.officialRef, 'thread-fixture-1');
  assert.equal(resumed.result.activePermissionProfile.id, 'relay_p0');
  assert.equal(resumed.result.cwd, fixture.workspace);
  assert.equal(resumed.result.model, 'gpt-6.2-sol');
  assert.equal(resumed.result.reasoningEffort, 'low');
  const resumedTurn = await resumedAdapter.startTurn(
    resumed.session,
    inputFor('relay-turn-3'),
  );
  assert.equal(resumedTurn.ok, true, resumedTurn.message);
  assert.equal(resumedTurn.result.text, '{"outcome":"propose","turn":1}');
  await resumedAdapter.closeSession(resumed.session);

  const log = fixture.log();
  const launches = log.filter((entry) => entry.kind === 'launch');
  assert.equal(launches.length >= 3, true);
  for (const launch of launches) {
    assert.deepEqual(launch.argv.slice(0, 1), ['app-server']);
    assert.equal(launch.cwd, fixture.workspace);
  }
  const initialize = log.find(
    (entry) => entry.kind === 'received'
      && entry.message?.method === 'initialize',
  );
  assert.equal(initialize.message.params.capabilities.experimentalApi, true);
  assert.equal(initialize.message.params.clientInfo.name, 'relay_mcp_collab');
  const profileList = log.find(
    (entry) => entry.kind === 'received'
      && entry.message?.method === 'permissionProfile/list',
  );
  assert.equal(profileList.message.params.cwd, fixture.workspace);
  const threadRequests = log
    .filter((entry) => entry.kind === 'received'
      && ['thread/start', 'thread/resume', 'turn/start'].includes(entry.message?.method))
    .map((entry) => entry.message);
  assert.equal(threadRequests.length >= 5, true);
  const reviewPrompt = threadRequests.filter(row => row.method === 'turn/start')[1].params.input[0].text;
  assert.match(reviewPrompt, /review-current/);
  assert.match(reviewPrompt, /integration-current/);
  assert.match(reviewPrompt, /NOT_MERGEABLE/);
  for (const request of threadRequests) {
    assert.equal(request.params.permissions, 'relay_p0');
    assert.equal(Object.hasOwn(request.params, 'sandbox'), false);
    assert.equal(Object.hasOwn(request.params, 'sandboxPolicy'), false);
  }
  assert.equal(
    log.some((entry) =>
      entry.kind === 'received'
      && entry.message?.method === 'thread/resume'),
    true,
  );
  assert.equal(log.some((entry) => entry.kind === 'unsafe_config'), false);

  for (const scenario of ['provider-drift', 'policy-drift', 'reviewer-drift']) {
    const changed = await fixture.createAdapter(null, {
      env: { ...fixture.adapterOptions.env, FIXTURE_SCENARIO: scenario },
    });
    assert.equal((await changed.probe({ runVerification: true })).ok, true);
    const retry = await changed.resumeSession(structuredClone(snapshot), {
      cwd: fixture.workspace, participantId: 'participant-1', role: 'backend',
      model: 'gpt-6.2-sol', effort: 'low',
    });
    if (retry.ok) await changed.closeSession(retry.session);
    assert.equal(retry.code, 'configuration_mismatch', scenario);
  }
});

test('codex_concurrent_starts_dispatch_only_one_turn', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const opened = await adapter.openSession({
    sessionId: 'session-codex-concurrent',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    permissionApprovals: [],
  });
  assert.equal(opened.ok, true, opened.message);
  const results = await Promise.all(['a', 'b'].map((id) => (
    adapter.startTurn(opened.session, inputFor(`relay-concurrent-${id}`))
  )));
  assert.equal(results.filter((result) => result.code === 'turn_in_progress').length, 1);
  assert.equal(results.filter((result) => result.ok === true).length, 1);
  const turnStarts = fixture.log().filter((entry) => (
    entry.kind === 'received'
    && entry.message?.method === 'turn/start'
  ));
  assert.equal(turnStarts.length, 1);
  await adapter.closeSession(opened.session);
});

test('read_events_preserves_all_pre_cursor_permissions_without_adapter_ack_filtering', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const turnId = 'turn-codex-prior-permission-cursor';
  const actionDigest = collabConstraintsDigest({
    kind: 'file_read',
    path: 'src/codex-recovery-window.txt',
  });
  const providerActionDigest = collabConstraintsDigest({
    raw: 'codex-recovery-window-provider-action',
  });
  const recovery = {
    officialRequestId: 'permission-request-consumed',
    approvalId: 'approval-permission-request-consumed',
    runId: 'run-codex-recovery-window',
    nodeId: 'node-codex-recovery-window',
    turnId,
    participantId: 'codex-worker',
    decision: 'deny',
    actionDigest,
    providerActionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    sessionIds: ['session-codex-recovery-window'],
  };
  const exactAcknowledgement = (seq) => ({
    seq,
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
  });
  const turn = {
    adapterId: 'codex',
    turnId,
    events: [
      {
        seq: 4,
        turnId,
        type: 'authorization_ack',
        data: {
          officialRequestId: 'permission-request-unconsumed',
        },
      },
      {
        seq: 5,
        turnId,
        type: 'permission_request',
        data: {
          officialRequestId: 'permission-request-unconsumed',
        },
      },
      {
        seq: 7,
        turnId,
        type: 'permission_request',
        data: {
          officialRequestId: 'permission-request-consumed',
        },
      },
      {
        seq: 8,
        turnId,
        type: 'authorization_ack',
        data: {
          officialRequestId: 'permission-unrelated',
          approvalId: 'approval-unrelated',
          turnId,
        },
      },
      {
        seq: 9,
        turnId: 'turn-codex-foreign',
        type: 'authorization_ack',
        data: {
          officialRequestId: 'permission-request-consumed',
          approvalId: 'approval-permission-request-consumed',
          turnId: 'turn-codex-foreign',
        },
      },
      exactAcknowledgement(10),
    ],
  };

  const read = await adapter.readEvents(turn, 10, recovery);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(
    read.events
      .filter((event) => event.type === 'permission_request')
      .map((event) => event.data.officialRequestId),
    ['permission-request-unconsumed', 'permission-request-consumed'],
  );
  assert.deepEqual(
    read.events
      .filter((event) => event.type === 'authorization_ack')
      .map((event) => event.seq),
    [10],
  );
  assert.equal(read.nextCursor, 10);
});

test('read_events_bounds_recovery_ack_evidence_to_the_current_binding', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const turnId = 'turn-codex-bounded-ack-evidence';
  const actionDigest = collabConstraintsDigest({
    kind: 'file_read',
    path: 'src/codex-bounded-recovery.txt',
  });
  const providerActionDigest = collabConstraintsDigest({
    raw: 'codex-bounded-provider-action',
  });
  const recovery = {
    officialRequestId: 'permission-current',
    approvalId: 'approval-current',
    runId: 'run-codex-bounded-ack-evidence',
    nodeId: 'node-codex-bounded-ack-evidence',
    turnId,
    participantId: 'codex-worker',
    decision: 'deny',
    actionDigest,
    providerActionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    sessionIds: ['session-codex-bounded-ack-evidence'],
  };
  const exactAcknowledgement = (seq) => ({
    seq,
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
  });
  const unrelatedAcks = Array.from({ length: 1000 }, (_, index) => ({
    seq: index + 1,
    turnId,
    type: 'authorization_ack',
    data: {
      officialRequestId: `permission-unrelated-${index}`,
      approvalId: `approval-unrelated-${index}`,
      turnId,
    },
  }));
  const turn = {
    adapterId: 'codex',
    turnId,
    events: [
      ...unrelatedAcks,
      ...[1001, 1002, 1003].map(exactAcknowledgement),
      {
        seq: 1004,
        turnId: 'turn-codex-foreign',
        type: 'authorization_ack',
        data: {
          officialRequestId: 'permission-current',
          approvalId: 'approval-current',
          turnId: 'turn-codex-foreign',
        },
      },
    ],
  };

  const read = await adapter.readEvents(turn, 1004, recovery);
  assert.equal(read.ok, true, JSON.stringify(read));
  const acknowledgements = read.events.filter(
    (event) => event.type === 'authorization_ack',
  );
  assert.equal(acknowledgements.length, 2);
  assert.deepEqual(
    acknowledgements.map((event) => event.seq),
    [1002, 1003],
  );
  assert.equal(
    acknowledgements.every((event) => event.turnId === turnId),
    true,
  );
  assert.equal(read.nextCursor, 1004);
});

test('runtime_open_preserves_codex_session_identity_for_turn_and_events', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const adapterAuthority = await expectedCodexAuthority(adapter);

  const tempRoot = path.join(fixture.directory, 'runtime-fence-tmp');
  mkdirSync(tempRoot);
  const record = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot: fixture.workspace,
    writeScope: [],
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
  const runId = 'run-codex-runtime-identity';
  const runtime = new CollabRuntime({
    worktreeManager: {
      async createResultWorkspace() {
        return {
          ok: true,
          status: 'ready',
          workspace: {
            path: fixture.workspace,
            writeScope: [],
            executionFence,
          },
        };
      },
    },
  });
  const prepared = await runtime.prepareWorkspace({
    run: {
      runId,
      controlRoot: fixture.directory,
      mode: 'result',
      userId: 'user-1',
      grantVersion: 1,
      nodes: [{
        nodeId: 'node-codex',
        participantId: 'participant-1',
        nodeRevision: 1,
        grantVersion: 1,
        writeScope: [],
      }],
    },
    node: {
      nodeId: 'node-codex',
      participantId: 'participant-1',
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: [],
    },
    participant: {
      adapterId: 'codex',
    },
    turn: {
      turnId: 'turn-codex-runtime-identity',
    },
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));

  const opened = await runtime.openSession(adapter, {
    runId,
    participantId: 'participant-1',
    role: 'backend',
    cwd: fixture.workspace,
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: prepared.executionFence,
    expectedAdapterAuthority: adapterAuthority,
    sessionId: 'session-codex-runtime-identity',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(
    runtime.liveSessions.get(`${runId}\0participant-1`),
    opened.session,
  );
  t.after(() => (
    opened.session
      ? adapter.closeSession(opened.session).catch(() => null)
      : null
  ));

  const started = await runtime.startTurn(adapter, opened.session, {
    ...inputFor('turn-codex-runtime-identity'),
    runId,
    participantId: 'participant-1',
    node: { nodeId: 'node-codex' },
    turn: { attempt: 1 },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.status, 'completed');
  assert.equal(started.outcome, 'propose');
  assert.equal(
    started.evidence.turn.result.text,
    '{"outcome":"propose","turn":1}',
  );

  const replayed = await runtime.readEvents(adapter, started.evidence.turn, 0);
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  assert.equal(
    replayed.events.some((event) =>
      event.type === 'result'
      && event.data?.text === '{"outcome":"propose","turn":1}'),
    true,
  );
});

test('codex_start_turn_validates_the_serialized_fence_record_not_live_fields', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);

  const tempRoot = path.join(fixture.directory, 'digest-fence-tmp');
  mkdirSync(tempRoot);
  const record = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot: fixture.workspace,
    writeScope: ['src/**'],
    tempRoot,
    userId: 'user-1',
    grantVersion: 7,
    denyReadRoots: [],
    readMode: 'workspace',
    readPaths: [],
    network: false,
    networkPolicy: 'denied',
  };
  const liveFence = {
    ...record,
    profile: '(version 1)',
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
  const opened = await adapter.openSession({
    sessionId: 'session-codex-live-fence-digest',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence: liveFence,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  t.after(() => adapter.closeSession(opened.session).catch(() => null));

  opened.session.executionFence = liveFence;
  const started = await adapter.startTurn(
    opened.session,
    inputFor('turn-codex-live-fence-digest'),
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.status, 'completed');
  assert.equal(started.result.text, '{"outcome":"propose","turn":1}');
});

test('turn_failures_and_success_without_current_agent_message_are_not_completed', async (t) => {
  for (const [scenario, expectedCode] of [
    ['failed', 'turn_failed'],
    ['missing-result', 'missing_result'],
  ]) {
    const fixture = makeAppServerFixture(t, scenario);
    const adapter = await fixture.createAdapter();
    const probed = await adapter.probe({ runVerification: true });
    assert.equal(probed.ok, true, probed.message);
    const opened = await adapter.openSession({
      sessionId: `session-${scenario}`,
      cwd: fixture.workspace,
      participantId: 'participant-1',
      role: 'backend',
      model: 'gpt-6.2-sol',
      effort: 'low',
      writeScope: [],
    });
    assert.equal(opened.ok, true, opened.message);
    const failed = await adapter.startTurn(opened.session, inputFor(`relay-${scenario}`));
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 'error');
    assert.equal(failed.code, expectedCode);
    assert.equal(failed.result, null);
    assert.equal(failed.turn.status === 'failed' || failed.turn.status === 'error', true);
    await adapter.closeSession(opened.session);
  }
});

test('codex_app_server_human_auth_rate_limit_text_is_not_capability_evidence', async (t) => {
  const fixture = makeAppServerFixture(t, 'failed', {
    failureMessage:
      'Business validation failed while documenting auth, login, unauthorized, quota, and HTTP 429 rate limit handling.',
  });
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const opened = await adapter.openSession({
    sessionId: 'session-codex-human-failure-text',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
  });
  assert.equal(opened.ok, true, opened.message);
  t.after(() => adapter.closeSession(opened.session).catch(() => null));

  const failed = await adapter.startTurn(
    opened.session,
    inputFor('relay-codex-human-failure-text'),
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'error');
  assert.equal(failed.code, 'turn_failed');
  assert.equal(adapter.getCapability().verified, true);
  assert.equal(adapter.getCapability().operations.includes('openSession'), true);
  assert.equal(adapter.getCapability().operations.includes('startTurn'), true);
  assert.equal(adapter.getCapability().operations.includes('resumeSession'), true);
});

test('codex_matches_reused_rpc_ids_to_the_original_session_event', async (t) => {
  const fixture = makeAppServerFixture(t, 'permission');
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const open = async (id) => {
    const opened = await adapter.openSession({
      sessionId: id, cwd: fixture.workspace, participantId: id, role: 'backend',
      model: 'gpt-6.2-sol', effort: 'low', writeScope: [], userId: 'user-1',
      grantVersion: 1, permissionApprovals: [],
    });
    assert.equal(opened.ok, true, opened.message);
    t.after(() => adapter.closeSession(opened.session));
    const pending = await adapter.startTurn(opened.session, inputFor('turn-' + id));
    assert.equal(pending.status, 'permission_required', pending.message);
    return { session: opened.session, request: pending.turn.permissionRequests[0] };
  };
  const first = await open('session-one');
  const second = await open('session-two');
  assert.equal(first.request.data.officialRequestId, second.request.data.officialRequestId);
  for (const { session, request } of [second, first]) {
    const approval = {
      approvalId: 'approval-' + session.participantId, userId: session.userId,
      officialRequestId: request.data.officialRequestId, turnId: request.turnId,
      actionDigest: request.data.actionDigest, grantVersion: 1, expiresAt: Date.now() + 30_000,
    };
    session.permissionApprovals.push(approval);
    const decision = {
      ...approval, trustedChannel: true, decision: 'deny',
      actor: { kind: 'user', id: session.userId, authenticated: true },
    };
    const forged = await adapter.respondPermission(structuredClone(request), decision);
    assert.equal(forged.code, 'unknown_official_request');
    const denied = await adapter.respondPermission(request, decision);
    assert.equal(denied.status, 'denied', denied.message);
  }
});

test('permission_responses_are_bound_to_the_current_turn_and_official_request', async (t) => {
  const fixture = makeAppServerFixture(t, 'permission');
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const opened = await adapter.openSession({
    sessionId: 'session-permission',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    permissionApprovals: [],
  });
  assert.equal(opened.ok, true, opened.message);
  const session = opened.session;

  const pending = await adapter.startTurn(session, inputFor('relay-permission-1'));
  assert.equal(pending.ok, true, pending.message);
  assert.equal(pending.status, 'permission_required');
  const permission = pending.turn.permissionRequests[0];
  assert.equal(permission.type, 'permission_request');
  assert.equal(permission.data.officialRequestId, 'permission-request-1');
  assert.equal(permission.data.officialMethod, 'item/commandExecution/requestApproval');
  assert.equal(permission.data.params.turnId, 'turn-fixture-1');
  assert.equal(typeof permission.data.actionDigest, 'string');

  const forged = structuredClone(permission);
  forged.data.officialRequestId = 'permission-forged';
  session.permissionApprovals.push({
    approvalId: 'approval-1',
    officialRequestId: permission.data.officialRequestId,
    turnId: pending.turn.turnId,
    actionDigest: permission.data.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    userId: 'user-1',
    adapterId: 'codex',
    participantId: 'participant-1',
  });
  const decision = {
    trustedChannel: true,
    actor: { kind: 'user', id: 'user-1', authenticated: true },
    turnId: pending.turn.turnId,
    approvalId: 'approval-1',
    actionDigest: permission.data.actionDigest,
    grantVersion: 1,
    expiresAt: session.permissionApprovals[0].expiresAt,
    decision: 'allow',
  };
  const rejectedForgery = await adapter.respondPermission(forged, decision);
  assert.equal(rejectedForgery.ok, false);
  assert.equal(rejectedForgery.code, 'unknown_official_request');

  const allowed = await adapter.respondPermission(permission, decision);
  assert.equal(
    allowed.ok,
    true,
    `${JSON.stringify(allowed, null, 2)}\n${JSON.stringify(fixture.log().slice(-20), null, 2)}`,
  );
  assert.equal(allowed.status, 'resumed');
  assert.equal(allowed.result.text, '{"outcome":"propose","turn":1}');
  assert.equal(allowed.turn.status, 'completed');

  const pendingDenied = await adapter.startTurn(session, inputFor('relay-permission-2'));
  assert.equal(pendingDenied.status, 'permission_required', pendingDenied.message);
  const deniedPermission = pendingDenied.turn.permissionRequests[0];
  const deniedApproval = {
    approvalId: 'approval-2',
    officialRequestId: deniedPermission.data.officialRequestId,
    turnId: pendingDenied.turn.turnId,
    actionDigest: deniedPermission.data.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    userId: 'user-1',
    adapterId: 'codex',
    participantId: 'participant-1',
  };
  session.permissionApprovals.push(deniedApproval);
  const denied = await adapter.respondPermission(deniedPermission, {
    ...decision,
    turnId: pendingDenied.turn.turnId,
    approvalId: deniedApproval.approvalId,
    actionDigest: deniedApproval.actionDigest,
    expiresAt: deniedApproval.expiresAt,
    decision: 'deny',
  });
  assert.equal(denied.ok, true, denied.message);
  assert.equal(denied.status, 'denied');
  assert.equal(denied.turn.status, 'denied');
  await adapter.closeSession(session);

  const approvalResponses = fixture.log().filter(
    (entry) => entry.kind === 'received'
      && Object.hasOwn(entry.message || {}, 'id')
      && !Object.hasOwn(entry.message || {}, 'method'),
  );
  assert.deepEqual(
    approvalResponses.map((entry) => entry.message.result),
    [{ decision: 'accept' }, { decision: 'decline' }],
  );
});

const assertCodexEarlyTerminal = async (t, duringWrite) => {
  const fixture = makeAppServerFixture(t, duringWrite ? 'permission' : 'precompleted-permission');
  const adapter = await fixture.createAdapter(null, duringWrite ? {
    transportFactory: (options) => ({
      ...fixture.adapterOptions.transportFactory(options),
      async respond() {
        await options.onNotification({
          method: 'turn/completed',
          params: { turn: { id: pending.turn.officialTurnId, status: 'completed' } },
        });
      },
    }),
  } : {});
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const opened = await adapter.openSession({
    sessionId: 'session-codex-precompleted-permission',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    permissionApprovals: [],
  });
  assert.equal(opened.ok, true, opened.message);
  t.after(async () => {
    await adapter.closeSession(opened.session).catch(() => null);
  });

  const pending = await adapter.startTurn(
    opened.session,
    inputFor('relay-precompleted-permission'),
  );
  assert.equal(pending.status, 'permission_required', JSON.stringify(pending));
  const permission = pending.turn.permissionRequests[0];
  if (!duringWrite) await waitFor(() => pending.turn.terminal?.status === 'completed');
  const approval = {
    approvalId: 'approval-precompleted-permission',
    officialRequestId: permission.data.officialRequestId,
    turnId: pending.turn.turnId,
    actionDigest: permission.data.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    userId: 'user-1',
    adapterId: 'codex',
    participantId: 'participant-1',
  };
  opened.session.permissionApprovals.push(approval);
  const failed = await adapter.respondPermission(permission, {
    trustedChannel: true,
    actor: { kind: 'user', id: 'user-1', authenticated: true },
    turnId: pending.turn.turnId,
    approvalId: approval.approvalId,
    actionDigest: approval.actionDigest,
    grantVersion: approval.grantVersion,
    expiresAt: approval.expiresAt,
    decision: 'allow',
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.code, duringWrite ? 'permission_response_unknown' : 'provider_terminal_before_authorization');
  assert.equal(
    failed.turn.events.some((event) => event.type === 'authorization_ack'),
    false,
    'a terminal Codex turn observed before authorization must not produce an ACK',
  );
};

test('codex_app_server_terminal_before_authorization_records_no_ack', (t) => assertCodexEarlyTerminal(t, false));
test('codex_app_server_terminal_during_permission_write_records_no_ack', (t) => assertCodexEarlyTerminal(t, true));

test('cancel_interrupts_the_current_official_turn_and_returns_terminal_evidence', async (t) => {
  const fixture = makeAppServerFixture(t, 'cancel');
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const opened = await adapter.openSession({
    sessionId: 'session-cancel',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
  });
  assert.equal(opened.ok, true, opened.message);
  const running = adapter.startTurn(opened.session, inputFor('relay-cancel'));
  await waitFor(() => opened.session.activeTurn?.officialTurnId === 'turn-fixture-1');
  const callRef = opened.session.activeTurn.callRef;
  assert.ok(adapter.getCapability().operations.includes('probeTurn'));
  assert.ok(callRef);
  assert.equal((await adapter.probeTurn(callRef)).status, 'unknown');
  const cancelled = await adapter.cancelTurn(opened.session.activeTurn);
  assert.equal(cancelled.ok, true, cancelled.message);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.termination.requested, true);
  assert.equal(cancelled.termination.terminalStatus, 'interrupted');
  assert.equal(cancelled.termination.turnId, 'turn-fixture-1');
  const observed = await adapter.probeTurn(callRef);
  assert.equal(observed.status, 'terminated');
  assert.equal(observed.callRef, callRef);
  assert.equal(observed.evidence.turnId, cancelled.turn.turnId);
  observed.evidence.turnId = 'modified';
  assert.equal((await adapter.probeTurn(callRef)).evidence.turnId, cancelled.turn.turnId);
  assert.equal((await adapter.probeTurn('foreign-' + callRef)).status, 'unknown');
  assert.equal((await adapter.probeTurn(null)).status, 'unknown');
  const settled = await running;
  assert.equal(settled.ok, false);
  assert.equal(settled.status, 'cancelled');
  await adapter.closeSession(opened.session);

  const interrupt = fixture.log().find(
    (entry) => entry.kind === 'received'
      && entry.message?.method === 'turn/interrupt',
  );
  assert.deepEqual(interrupt.message.params, {
    threadId: 'thread-fixture-1',
    turnId: 'turn-fixture-1',
  });
});

const assertCodexFollowUp = async (t, { delayDelivery, queued, failAfterWrite } = {}) => {
  const scenario = queued ? 'queued-permission' : 'double-permission';
  const fixture = makeAppServerFixture(t, failAfterWrite ? 'failed-after-allow' : scenario);
  fixture.adapterOptions.continuationTimeoutMs = 100;
  const adapter = await fixture.createAdapter(null, delayDelivery ? {
    transportFactory: (options) => {
      const rpc = fixture.adapterOptions.transportFactory(options);
      return {
        ...rpc,
        async respond(id, result) {
          await rpc.respond(id, result);
          if (id === 'permission-request-1') {
            await waitFor(() => pending.turn.permissionRequests.length === 2);
          }
        },
      };
    },
  } : {});
  await adapter.probe({ runVerification: true });
  const opened = await adapter.openSession({
    sessionId: 'session-double-permission',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    permissionApprovals: [],
  });
  const session = opened.session;
  const pending = await adapter.startTurn(session, inputFor('relay-double-permission'));
  const first = pending.turn.permissionRequests[0];
  const approvalFor = (permission, id) => ({
    approvalId: id,
    officialRequestId: permission.data.officialRequestId,
    turnId: pending.turn.turnId,
    actionDigest: permission.data.actionDigest,
    grantVersion: 1,
    expiresAt: Date.now() + 30_000,
    userId: 'user-1',
    adapterId: 'codex',
    participantId: 'participant-1',
  });
  const decisionFor = (permission, approval, decision) => ({
    trustedChannel: true,
    actor: { kind: 'user', id: 'user-1', authenticated: true },
    turnId: pending.turn.turnId,
    approvalId: approval.approvalId,
    actionDigest: approval.actionDigest,
    grantVersion: 1,
    expiresAt: approval.expiresAt,
    decision,
  });
  if (queued) await waitFor(() => pending.turn.permissionRequests.length === 2);
  const firstApproval = approvalFor(first, 'approval-double-1');
  session.permissionApprovals.push(firstApproval);
  const next = await adapter.respondPermission(
    first,
    decisionFor(first, firstApproval, 'allow'),
  );
  if (failAfterWrite) {
    await adapter.closeSession(session);
    assert.equal(next.ok, false);
    assert.equal(next.status, 'effect_unknown');
    assert.equal(next.code, 'turn_failed');
    return;
  }
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.status, 'permission_required');
  const second = next.permissionRequests[0];
  assert.equal(second.data.officialRequestId, 'permission-request-2');
  const secondApproval = approvalFor(second, 'approval-double-2');
  session.permissionApprovals.push(secondApproval);
  const completed = await adapter.respondPermission(
    second,
    decisionFor(second, secondApproval, 'deny'),
  );
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.status, 'denied');
  await adapter.closeSession(session);
};

test('second_permission_request_is_returned_for_authorization', (t) => assertCodexFollowUp(t));
test('codex_failed_after_allow_cannot_retry_as_pre_dispatch', (t) => assertCodexFollowUp(t, { failAfterWrite: true }));
test('codex_preserves_already_queued_permission', (t) => assertCodexFollowUp(t, { queued: true }));
test('codex_preserves_second_request_during_permission_write', (t) => assertCodexFollowUp(t, { delayDelivery: true }));

const assertCodexRuntimeFollowUp = async (t, scenario) => {
  const fixture = makeAppServerFixture(t, scenario);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const adapterAuthority = await expectedCodexAuthority(adapter);

  const runId = 'run-codex-runtime-double-permission';
  const controlRoot = realpathSync(fixture.directory);
  const participant = {
    participantId: 'participant-1',
    adapterId: 'codex',
    role: 'backend',
    name: 'Codex fixture',
    writeScope: [],
  };
  const constraints = {
    version: 1,
    participants: [participant],
    dependencies: [],
    allowedModes: ['result'],
    returnTo: 'managed',
    acceptance: 'Codex double-permission runtime fixture',
  };
  const run = {
    runId,
    controlRoot,
    mode: 'result',
    executionRoot: fixture.workspace,
    userId: 'user-1',
    grantVersion: 1,
    constraints,
  };
  const node = {
    nodeId: 'node-codex',
    participantId: participant.participantId,
    role: participant.role,
    grantVersion: 1,
    nodeRevision: 1,
    writeScope: [],
  };
  const runtime = new CollabRuntime({ controlRoot });
  runtime.captureTrustedState({
    run,
    userId: 'user-1',
    startGrant: {
      userId: 'user-1',
      initiatorId: 'initiator-1',
      controlRoot,
      constraintsDigest: collabConstraintsDigest(constraints),
      constraints,
      expiresAt: Date.now() + 60_000,
      generation: 1,
    },
  });
  const store = await runtime.ensureApprovalStore({
    run,
    adapterId: adapter.adapterId,
  });
  assert.equal(store.ok, true, JSON.stringify(store));

  const opened = await runtime.openSession(adapter, {
    runId,
    participantId: participant.participantId,
    role: participant.role,
    cwd: fixture.workspace,
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    expectedAdapterAuthority: adapterAuthority,
    sessionId: 'session-codex-runtime-double-permission',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.session;

  try {
    const turnId = 'turn-codex-runtime-double-permission';
    const started = await runtime.startTurn(adapter, session, {
      ...inputFor(turnId, 'approve two permissions in one Codex turn'),
      runId,
      participantId: participant.participantId,
      attempt: 1,
      turn: { attempt: 1 },
      node,
    });
    assert.equal(started.kind, 'permission_required', JSON.stringify(started));

    const firstApprovals = await runtime.createPermissionApprovals({
      run,
      node,
      turn: { turnId, nodeRevision: node.nodeRevision },
      participant,
      session,
      permissionRequests: started.permissionRequests,
    });
    assert.equal(firstApprovals.ok, true, JSON.stringify(firstApprovals));
    const firstAuthorization = await runtime.authorizePendingApproval({
      run,
      pendingApproval: firstApprovals.approvals[0],
      identity: { kind: 'user', id: 'user-1', authenticated: true },
      decision: 'deny',
      requestId: 'authorize-codex-runtime-first',
    });
    assert.equal(firstAuthorization.ok, true, JSON.stringify(firstAuthorization));
    assert.equal(firstAuthorization.status, 'permission_required');
    assert.deepEqual(
      firstAuthorization.evidence.events
        .filter((event) => event.type === 'permission_request')
        .map((event) => event.data.officialRequestId),
      ['permission-request-1', 'permission-request-2'],
    );

    const secondApprovals = await runtime.createPermissionApprovals({
      run,
      node,
      turn: { turnId, nodeRevision: node.nodeRevision },
      participant,
      session,
      permissionRequests: firstAuthorization.permissionRequests,
    });
    assert.equal(secondApprovals.ok, true, JSON.stringify(secondApprovals));
    assert.equal(secondApprovals.approvals[0].officialRequestId, 'permission-request-2');
    const secondAuthorization = await runtime.authorizePendingApproval({
      run,
      pendingApproval: secondApprovals.approvals[0],
      identity: { kind: 'user', id: 'user-1', authenticated: true },
      decision: 'deny',
      requestId: 'authorize-codex-runtime-second',
    });
    assert.equal(secondAuthorization.ok, true, JSON.stringify(secondAuthorization));
    assert.equal(secondAuthorization.status, 'denied');
  } finally {
    await adapter.closeSession(session).catch(() => null);
  }
};

test('runtime_codex_second_permission_uses_unique_official_request_evidence', (t) => assertCodexRuntimeFollowUp(t, 'double-permission'));
test('runtime_codex_drains_prequeued_permissions_once', (t) => assertCodexRuntimeFollowUp(t, 'queued-permission'));

test('turn_timeout_clears_active_turn_and_closes_the_session_transport', async (t) => {
  const fixture = makeAppServerFixture(t, 'hang');
  fixture.adapterOptions.turnTimeoutMs = 50;
  const adapter = await fixture.createAdapter();
  await adapter.probe({ runVerification: true });
  const opened = await adapter.openSession({
    sessionId: 'session-turn-timeout',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
  });
  const failed = await adapter.startTurn(opened.session, inputFor('relay-turn-timeout'));
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.code, 'turn_timeout');
  assert.equal(opened.session.activeTurn, null);
  assert.equal(opened.session.closed, true);
});

test('legacy_read_only_access_and_caller_sandbox_fields_are_rejected_before_thread_start', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const base = {
    sessionId: 'session-invalid-permission',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
  };
  const legacy = await adapter.openSession({
    ...base,
    readOnlyAccess: { type: 'restricted' },
  });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.status, 'unavailable');
  assert.match(legacy.message, /readOnlyAccess|legacy|permission/i);
  const sandbox = await adapter.openSession({
    ...base,
    sandboxPolicy: { type: 'readOnly' },
  });
  assert.equal(sandbox.ok, false);
  assert.equal(sandbox.status, 'unavailable');
  assert.match(sandbox.message, /sandbox|legacy|permission/i);
  assert.equal(
    fixture.log().some((entry) =>
      entry.kind === 'received'
      && entry.message?.method === 'thread/start'),
    false,
  );
});

test('runtime_session_fence_contract_is_persisted_and_revalidated_before_each_turn', async (t) => {
  const fixture = makeAppServerFixture(t);
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const executionFence = {
    version: 1,
    verified: true,
    backend: 'sandbox-exec',
    workspaceRoot: fixture.workspace,
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
  };
  const opened = await adapter.openSession({
    sessionId: 'session-runtime-fence',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: ['src/**'],
    userId: 'user-1',
    grantVersion: 7,
    executionFence,
  });
  t.after(() => adapter.closeSession(opened.session).catch(() => null));
  assert.equal(opened.ok, true, opened.message);
  assert.deepEqual(opened.session.executionFence, executionFence);
  assert.equal(opened.session.userId, 'user-1');
  assert.equal(opened.session.grantVersion, 7);
  assert.deepEqual(opened.session.writeScope, ['src/**']);

  const fenceRoot = realpathSync(opened.session.executionFence.workspaceRoot);
  assert.equal(fenceRoot, fixture.workspace);
  assert.equal(opened.session.executionFence.backend, 'sandbox-exec');

  opened.session.executionFence.grantVersion = 8;
  const grantChanged = await adapter.startTurn(
    opened.session,
    inputFor('runtime-fence-grant'),
  );
  assert.equal(grantChanged.ok, false);
  assert.equal(grantChanged.code, 'grant_version_changed');
  assert.equal(
    fixture.log().some((entry) =>
      entry.kind === 'received'
      && entry.message?.method === 'turn/start'),
    false,
  );

  opened.session.executionFence.grantVersion = 7;
  opened.session.executionFence.userId = 'user-2';
  const userChanged = await adapter.startTurn(
    opened.session,
    inputFor('runtime-fence-user'),
  );
  assert.equal(userChanged.ok, false);
  assert.equal(userChanged.code, 'user_constraint_violation');

  opened.session.executionFence.userId = 'user-1';
  opened.session.executionFence.writeScope = ['test/**'];
  const scopeChanged = await adapter.startTurn(
    opened.session,
    inputFor('runtime-fence-scope'),
  );
  assert.equal(scopeChanged.ok, false);
  assert.equal(scopeChanged.code, 'write_scope_changed');

  opened.session.executionFence.writeScope = ['src/**'];
  opened.session.executionFence.backend = 'changed-backend';
  const backendChanged = await adapter.startTurn(
    opened.session,
    inputFor('runtime-fence-backend'),
  );
  assert.equal(backendChanged.ok, false);
  assert.equal(backendChanged.code, 'execution_fence_mismatch');
  assert.equal(
    fixture.log().some((entry) =>
      entry.kind === 'received'
      && entry.message?.method === 'turn/start'),
    false,
  );
});

test('codex_resume_uses_live_runtime_fence_without_injected_transport', async (t) => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) {
    t.skip('requires the macOS sandbox-exec execution fence');
    return;
  }
  const fixture = makeAppServerFixture(t, 'success', {
    fenceTempRootName: 'fence-temp',
  });
  const created = await createCollabExecutionFence({
    workspaceRoot: fixture.workspace,
    writeScope: [],
    tempRoot: fixture.fenceTempRoot,
    readPaths: [fixture.binary],
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(created.ok, true, created.message);

  const sessionInput = {
    sessionId: 'session-live-fence-resume',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: created.fence,
  };
  const openedAdapter = await fixture.createAdapter();
  const openedProbe = await openedAdapter.probe({
    runVerification: true,
    executionFence: created.fence,
  });
  assert.equal(openedProbe.ok, true, openedProbe.message);
  const opened = await openedAdapter.openSession(sessionInput);
  assert.equal(opened.ok, true, opened.message);
  const persisted = structuredClone(opened.session);
  await openedAdapter.closeSession(opened.session);

  const resumedAdapter = await fixture.createAdapter(null, {
    transportFactory: undefined,
  });
  const resumedProbe = await resumedAdapter.probe({
    runVerification: true,
    executionFence: created.fence,
  });
  assert.equal(
    resumedProbe.ok,
    true,
    `${resumedProbe.message}\n${JSON.stringify(fixture.log())}`,
  );

  const launchesBefore = fixture.log().filter((entry) => entry.kind === 'launch').length;
  const resumed = await resumedAdapter.resumeSession(persisted, {
    participantId: sessionInput.participantId,
    role: sessionInput.role,
    cwd: sessionInput.cwd,
    model: sessionInput.model,
    effort: sessionInput.effort,
    writeScope: sessionInput.writeScope,
    userId: sessionInput.userId,
    grantVersion: sessionInput.grantVersion,
    executionFence: created.fence,
  });
  t.after(() => (
    resumed.session
      ? resumedAdapter.closeSession(resumed.session).catch(() => null)
      : null
  ));

  assert.equal(resumed.ok, true, resumed.message);
  assert.equal(resumed.status, 'resumed');
  assert.equal(resumed.result.thread.id, persisted.officialRef);
  assert.equal(
    fixture.log().filter((entry) => entry.kind === 'launch').length,
    launchesBefore + 1,
  );
});

test('codex_resume_rejects_a_live_fence_that_does_not_match_the_persisted_binding', async (t) => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) {
    t.skip('requires the macOS sandbox-exec execution fence');
    return;
  }
  const fixture = makeAppServerFixture(t, 'success', {
    fenceTempRootName: 'persisted-fence-temp',
  });
  const extraReadPath = path.join(fixture.directory, 'extra-read.txt');
  writeFileSync(extraReadPath, 'fixture only\n', 'utf8');
  const persistedFence = await createCollabExecutionFence({
    workspaceRoot: fixture.workspace,
    writeScope: [],
    tempRoot: fixture.fenceTempRoot,
    readPaths: [fixture.binary],
    userId: 'user-1',
    grantVersion: 1,
  });
  const otherFence = await createCollabExecutionFence({
    workspaceRoot: fixture.workspace,
    writeScope: [],
    tempRoot: fixture.fenceTempRoot,
    readPaths: [fixture.binary, extraReadPath],
    userId: 'user-1',
    grantVersion: 1,
  });
  assert.equal(persistedFence.ok, true, persistedFence.message);
  assert.equal(otherFence.ok, true, otherFence.message);

  const sessionInput = {
    sessionId: 'session-mismatched-live-fence-resume',
    cwd: fixture.workspace,
    participantId: 'participant-1',
    role: 'backend',
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    executionFence: persistedFence.fence,
  };
  const openedAdapter = await fixture.createAdapter();
  const openedProbe = await openedAdapter.probe({
    runVerification: true,
    executionFence: persistedFence.fence,
  });
  assert.equal(openedProbe.ok, true, openedProbe.message);
  const opened = await openedAdapter.openSession(sessionInput);
  assert.equal(opened.ok, true, opened.message);
  const persisted = structuredClone(opened.session);
  await openedAdapter.closeSession(opened.session);

  const resumedAdapter = await fixture.createAdapter(null, {
    transportFactory: undefined,
  });
  const resumedProbe = await resumedAdapter.probe({
    runVerification: true,
    executionFence: otherFence.fence,
  });
  assert.equal(resumedProbe.ok, true, resumedProbe.message);

  const launchesBefore = fixture.log().filter((entry) => entry.kind === 'launch').length;
  const resumed = await resumedAdapter.resumeSession(persisted, {
    participantId: sessionInput.participantId,
    role: sessionInput.role,
    cwd: sessionInput.cwd,
    model: sessionInput.model,
    effort: sessionInput.effort,
    writeScope: sessionInput.writeScope,
    userId: sessionInput.userId,
    grantVersion: sessionInput.grantVersion,
    executionFence: otherFence.fence,
  });

  assert.equal(resumed.ok, false, resumed.message);
  assert.equal(resumed.code, 'execution_fence_mismatch');
  assert.equal(
    fixture.log().filter((entry) => entry.kind === 'launch').length,
    launchesBefore,
  );
});

test('native_codex_serialized_session_recovers_exact_authorization', async (t) => {
  const fixture = makeAppServerFixture(t, 'permission');
  const adapter = await fixture.createAdapter();
  const probed = await adapter.probe({ runVerification: true });
  assert.equal(probed.ok, true, probed.message);
  const adapterAuthority = await expectedCodexAuthority(adapter);

  const runId = 'run-native-codex-serialized-recovery';
  const controlRoot = realpathSync(fixture.directory);
  const participant = {
    participantId: 'participant-1',
    adapterId: 'codex',
    role: 'backend',
    name: 'Codex fixture',
    writeScope: [],
  };
  const constraints = {
    version: 1,
    participants: [participant],
    dependencies: [],
    allowedModes: ['result'],
    returnTo: 'managed',
    acceptance: 'Codex serialized recovery fixture',
  };
  const run = {
    runId,
    controlRoot,
    mode: 'result',
    executionRoot: fixture.workspace,
    userId: 'user-1',
    grantVersion: 1,
    constraints,
  };
  const node = {
    nodeId: 'node-codex',
    participantId: participant.participantId,
    role: participant.role,
    grantVersion: 1,
    nodeRevision: 1,
    writeScope: [],
  };
  const runtime = new CollabRuntime({ controlRoot });
  runtime.captureTrustedState({
    run,
    userId: 'user-1',
    startGrant: {
      userId: 'user-1',
      initiatorId: 'initiator-1',
      controlRoot,
      constraintsDigest: collabConstraintsDigest(constraints),
      constraints,
      expiresAt: Date.now() + 60_000,
      generation: 1,
    },
  });
  const opened = await runtime.openSession(adapter, {
    runId,
    participantId: participant.participantId,
    role: participant.role,
    cwd: fixture.workspace,
    model: 'gpt-6.2-sol',
    effort: 'low',
    writeScope: [],
    userId: 'user-1',
    grantVersion: 1,
    expectedAdapterAuthority: adapterAuthority,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.session.relaySessionId, null);
  assert.equal(typeof opened.session.officialRef, 'string');
  assert.notEqual(opened.session.officialRef, '');

  try {
    const turnId = 'turn-codex-serialized-recovery';
    const started = await runtime.startTurn(adapter, opened.session, {
      ...inputFor(turnId, 'authorize a native serialized decision'),
      runId,
      participantId: participant.participantId,
      attempt: 1,
      turn: { attempt: 1 },
      node,
    });
    assert.equal(started.kind, 'permission_required', JSON.stringify(started));
    const nativeRequest = started.permissionRequests[0];
    assert.equal(typeof nativeRequest.providerActionDigest, 'string');
    const live = runtime.pendingPermissions.get(
      `${runId}\0${nativeRequest.officialRequestId}`,
    );
    const originalDigest = live.providerActionDigest;
    live.providerActionDigest = `sha256:${'0'.repeat(64)}`;
    const forged = await runtime.createPermissionApprovals({
      run,
      node,
      turn: { turnId, nodeRevision: node.nodeRevision },
      participant,
      session: opened.session,
      permissionRequests: started.permissionRequests,
    });
    assert.equal(forged.ok, false, JSON.stringify(forged));
    live.providerActionDigest = originalDigest;

    const created = await runtime.createPermissionApprovals({
      run,
      node,
      turn: { turnId, nodeRevision: node.nodeRevision },
      participant,
      session: opened.session,
      permissionRequests: started.permissionRequests,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const approval = created.approvals[0];
    assert.equal(approval.providerActionDigest, nativeRequest.providerActionDigest);
    assert.notEqual(approval.providerActionDigest, approval.actionDigest);

    const authorized = await runtime.authorizePendingApproval({
      run,
      pendingApproval: approval,
      identity: { kind: 'user', id: 'user-1', authenticated: true },
      decision: 'deny',
      requestId: 'authorize-native-codex-serialized',
    });
    assert.equal(authorized.ok, true, JSON.stringify(authorized));
    assert.equal(authorized.status, 'denied');
    const nativeAck = opened.session.turns[0].events.find(
      (event) => event.type === 'authorization_ack',
    );
    assert.equal(nativeAck.data.sessionId, null);

    const serialized = JSON.parse(JSON.stringify(opened.session));
    const restarted = new CollabRuntime({ controlRoot });
    const recovered = await restarted.reconcilePermissionDecision({
      run,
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
    await adapter.closeSession(opened.session).catch(() => null);
  }
});
