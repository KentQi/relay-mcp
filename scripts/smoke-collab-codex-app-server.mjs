#!/usr/bin/env node
// Offline contract for the official Codex app-server stdio adapter.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ADAPTER_OPERATIONS } from '../src/engines/collab/contract.mjs';
import { createAdapterRegistry } from '../src/engines/collab/adapters/registry.mjs';

const loadAdapterModule = async () => {
  try {
    return await import('../src/engines/collab/adapters/codex-app-server.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return {};
    throw error;
  }
};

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

const waitFor = async (predicate, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition was not observed before timeout');
};

const fixtureScript = (directory, source) => {
  const filename = path.join(directory, `fixture-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(filename, source, 'utf8');
  chmodSync(filename, 0o700);
  return filename;
};

test('factory_uses_codex_id_profile_transport_and_safe_binary_resolution', async () => {
  const adapterModule = await loadAdapterModule();
  assert.equal(
    typeof adapterModule.createCodexAppServerAdapter,
    'function',
    'createCodexAppServerAdapter must be exported for host registration',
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
  assert.deepEqual(registered.getCapability().operations, ADAPTER_OPERATIONS);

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
  const rpc = module.spawnJsonlRpc({
    command: process.execPath,
    args: [script, 'normal'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    maxLineBytes: 2048,
    requestTimeoutMs: 500,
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
  rpc.sendNotification('trigger', {});
  await waitFor(() => requests.length === 1);
  assert.equal(requests[0].id, 'server-request-1');
  await rpc.respond('server-request-1', { decision: 'accept' });
  await waitFor(() => notifications.some((item) => item.method === 'fixture/answered'));
  const closeEvidence = await rpc.close();
  assert.equal(closeEvidence.exited, true);
  assert.equal(closeEvidence.stdinClosed, true);

  const oversized = module.spawnJsonlRpc({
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

  const timedOut = module.spawnJsonlRpc({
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

  const stubborn = module.spawnJsonlRpc({
    command: process.execPath,
    args: [script, 'stubborn'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    closeTimeoutMs: 100,
  });
  const stubbornEvidence = await stubborn.close();
  assert.deepEqual(stubbornEvidence.signals, ['SIGTERM', 'SIGKILL']);
});
