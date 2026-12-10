#!/usr/bin/env node
// Offline contract for the official Codex app-server stdio adapter.
import assert from 'node:assert/strict';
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

const trustedProfile = () => ({
  verified: true,
  version: '0.176.0-alpha.10',
  evidenceRef: 'fixture://codex-app-server/0.176.0-alpha.10',
  models: ['gpt-6.2-sol'],
  efforts: ['low'],
  permissionProfile: 'relay_p0',
});

test('factory_exports_every_current_adapter_operation_without_preverified_capability', async () => {
  const adapterModule = await loadAdapterModule();
  assert.equal(
    typeof adapterModule.createCodexAppServerAdapter,
    'function',
    'createCodexAppServerAdapter must be exported for host registration',
  );

  const adapter = adapterModule.createCodexAppServerAdapter({
    binary: '/fixture/codex',
    trustedProfile: trustedProfile(),
    workspaceRoot: '/fixture/workspace',
  });

  for (const operation of ADAPTER_OPERATIONS) {
    assert.equal(typeof adapter[operation], 'function', `missing adapter operation ${operation}`);
  }
  assert.equal(adapter.getCapability().verified, false);

  const registry = createAdapterRegistry([adapter]);
  const registered = registry.get('codex-app-server');
  assert.ok(registered, 'host registry must accept the factory output');
  assert.deepEqual(registered.getCapability().operations, ADAPTER_OPERATIONS);
});
