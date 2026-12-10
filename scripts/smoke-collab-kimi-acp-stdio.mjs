#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  chmod,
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

const writeKimiFixture = async (directory, logPath, sessionNewResponse) => {
  const binary = path.join(directory, 'kimi-fixture.mjs');
  await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  kind: 'launch',
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  privateSentinel: Boolean(process.env.RELAY_HOST_TEST_PRIVATE),
}) + '\\n');
if (process.argv[2] !== 'acp') process.exit(2);

const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    kind: 'request',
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
    send({ id: message.id, ...${JSON.stringify(sessionNewResponse)} });
    return;
  }
  if (message.method === 'session/close') {
    send({ id: message.id, result: {} });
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

const readLog = async (filename) =>
  (await readFile(filename, 'utf8'))
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test('default_kimi_transport_spawns_acp_and_verifies_provider_session_capability', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-stdio-'));
  const workspace = await realpath(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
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
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, true, probed.message);
  assert.equal(probed.status, 'ready');
  assert.equal(probed.capability.adapterId, 'kimi-code');
  assert.deepEqual(probed.capability.models, ['kimi-k2', 'kimi-k2.5']);

  const log = await readLog(logPath);
  const launch = log.find((entry) => entry.kind === 'launch');
  assert.equal(launch.cwd, workspace);
  assert.deepEqual(launch.argv, ['acp']);
  assert.equal(launch.privateSentinel, false);
  assert.ok(log.some((entry) => entry.kind === 'request' && entry.method === 'initialize'));
  const created = log.find((entry) => entry.kind === 'request' && entry.method === 'session/new');
  assert.equal(created.params.cwd, workspace);
  assert.deepEqual(created.params.mcpServers, []);
});

test('kimi_initialize_success_does_not_hide_session_new_provider_failure', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-kimi-stdio-fail-'));
  const workspace = await realpath(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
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
  });
  const probed = await adapter.probe({
    runVerification: true,
    workspaceRoot: workspace,
  });
  assert.equal(probed.ok, false);
  assert.equal(probed.status, 'capability_unavailable');
  assert.equal(probed.code, 'provider_unavailable');
  assert.equal(adapter.getCapability().verified, false);
});
