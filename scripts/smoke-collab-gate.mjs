#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  COLLAB_GATE_SUITES,
  EMPTY_SOURCE_STATUS_DIGEST,
  SOURCE_BINDING_CONTRACT,
  capabilityStatusesForPlatform,
  createOfflineExecutionEnvironment,
  createNodeTestEvidenceAccumulator,
  createSourceBinding,
  evaluateSuiteRun,
  inspectGitSourceBinding,
  isCleanSourceBinding,
  isValidSourceBinding,
  loadCaseInventory,
  mergeObservedCaseInventory,
} from './collab-gate-evidence.mjs';
import * as gateEvidenceApi from './collab-gate-evidence.mjs';
import { regenerateCaseInventory } from './collab-gate-cases.mjs';
import { sanitizedChildEnv } from './fixtures/collab/node-options-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'scripts', 'smoke-collab.mjs');
const E2E = path.join(ROOT, 'scripts', 'e2e-collab.mjs');
const GATE_SUITE = 'scripts/smoke-collab-gate.mjs';
const GATE_SUITE_PATH = fileURLToPath(import.meta.url);
const CI_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'ci.yml');
const WINDOWS_PROVIDER_CASE = 'gate_provider_tripwire_uses_argv_and_observes_every_provider';
const PROCESS_TREE_POLICY_CASE = 'gate_plan_binds_static_case_inventory_and_platform_policy';
const observedRequiredCases = new Set();
const requiredSuite = String(process.env.RELAY_COLLAB_REQUIRED_SUITE || '')
  .replaceAll('\\', '/');
const requiredCases = String(process.env.RELAY_COLLAB_REQUIRED_CASE || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
let e2eSelfTestPromise = null;

if (requiredSuite && requiredCases.length > 0) {
  process.on('exit', () => {
    if (requiredSuite !== GATE_SUITE) return;
    const missing = requiredCases.filter((item) => !observedRequiredCases.has(item));
    if (missing.length === 0) return;
    for (const item of missing) {
      console.error(`Required collaboration gate case did not execute: ${item}`);
    }
    process.exitCode = 1;
  });
}

const run = (args, env = {}) => {
  const childEnv = sanitizedChildEnv({
    NODE_TEST_CONTEXT: '',
    ...env,
  });
  if (childEnv.NODE_TEST_CONTEXT === '') delete childEnv.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: childEnv,
  });
};

const runE2ESelfTest = () => {
  e2eSelfTestPromise ||= run([E2E, '--self-test']);
  return e2eSelfTestPromise;
};

const jobBlock = (workflow, name) => {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `missing workflow job: ${name}`);
  const next = lines.findIndex((line, index) => (
    index > start && /^  [A-Za-z0-9_-]+:$/.test(line)
  ));
  return lines.slice(start, next === -1 ? undefined : next).join('\n');
};

test('gate_plan_is_inert_and_lists_the_strict_required_suites', () => {
  const result = run([GATE, '--plan']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.providerRunsStarted, false);
  assert.equal(plan.childProcessesStarted, false);
  assert.ok(plan.requiredSuites.some((item) => item.label === 'P6 finalize'));
  assert.ok(plan.requiredSuites.some((item) => item.label === 'runtime ABI'));
  assert.ok(plan.requiredSuites.some((item) => item.label === 'official Kimi ACP stdio'));
  assert.ok(plan.requiredSuites.some((item) => item.label === 'P7 aggregator'));
  assert.ok(plan.requiredSuites.some((item) => item.label === 'managed initiator'));
});

test('gate_strict_plan_is_inert_and_declares_release_policy', () => {
  const result = run([GATE, '--plan', '--strict']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.strictRequested, true);
  assert.equal(plan.providerRunsStarted, false);
  assert.equal(plan.childProcessesStarted, false);
});

test('gate_plan_binds_static_case_inventory_and_platform_policy', () => {
  observedRequiredCases.add(PROCESS_TREE_POLICY_CASE);
  const result = run([GATE, '--plan']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  const inventory = loadCaseInventory({ root: ROOT });
  assert.equal(plan.caseInventory.contract, 'relay-collab-case-inventory-v1');
  assert.equal(plan.caseInventory.suiteCount, COLLAB_GATE_SUITES.length);
  assert.equal(plan.caseInventory.caseCount, inventory.caseCount);
  assert.equal(plan.caseInventory.manifestDigest, inventory.manifestDigest);
  assert.match(plan.caseInventory.manifestDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    plan.requiredSuites.map((suite) => suite.path).sort(),
    COLLAB_GATE_SUITES.map((suite) => suite.path).sort(),
  );
  for (const suite of inventory.suites) {
    assert.equal(
      plan.requiredSuites.find((item) => item.path === suite.path)?.cases,
      suite.cases.length,
      suite.path,
    );
  }
  assert.deepEqual(
    plan.caseInventory.capabilities['posix-process-tree'].platforms,
    ['darwin', 'linux'],
  );
  assert.equal(
    plan.caseInventory.capabilities['posix-process-tree'].strictBlocking,
    true,
  );
  assert.deepEqual(
    plan.caseInventory.capabilities['posix-process-tree'].positiveCases,
    ['timed_out_suite_reaps_descendants'],
  );
  const processTreeStatusFor = (platform) => capabilityStatusesForPlatform(
    { capabilities: plan.caseInventory.capabilities },
    { platform, executableExists: () => true },
  )['posix-process-tree'];
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(
      {
        status: processTreeStatusFor(platform).status,
        reasonCode: processTreeStatusFor(platform).reasonCode,
      },
      {
        status: 'ready',
        reasonCode: null,
      },
    );
  }
  assert.deepEqual(
    {
      status: processTreeStatusFor('win32').status,
      reasonCode: processTreeStatusFor('win32').reasonCode,
    },
    {
      status: 'blocked',
      reasonCode: 'unsupported_platform',
    },
  );
  const registered = new Set(inventory.suites.flatMap((suite) => suite.cases));
  for (const capability of Object.values(inventory.capabilities)) {
    assert.ok(capability.positiveCases.length > 0);
    assert.ok(capability.negativeCases.length > 0);
    for (const caseId of [...capability.positiveCases, ...capability.negativeCases]) {
      assert.ok(registered.has(caseId), caseId);
    }
  }
});

const makeInventoryRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-case-inventory-test-'));
  const manifestPath = path.join(
    root,
    'scripts',
    'fixtures',
    'collab',
    'collab-gate-cases-v1.json',
  );
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const source = await readFile(
    path.join(ROOT, 'scripts', 'fixtures', 'collab', 'collab-gate-cases-v1.json'),
    'utf8',
  );
  await writeFile(manifestPath, source, 'utf8');
  return { root, manifestPath, source, inventory: loadCaseInventory({ root }) };
};

const planFor = (inventory) => ({
  requiredSuites: inventory.suites.map((suite) => ({
    path: suite.path,
    label: suite.label,
    cases: suite.cases.length,
  })),
});

const observedRun = (inventory, {
  failingSuite = null,
  extraCase = null,
  incompleteSuite = null,
} = {}) => async (suitePath, evidencePath) => {
  const suite = inventory.suites.find((item) => item.path === suitePath);
  const cases = suite.cases.map((caseId) => ({ caseId, status: 'passed', skip: false, todo: false }));
  if (extraCase && suitePath === inventory.suites[0].path) {
    cases.push({ caseId: extraCase, status: 'skipped', skip: true, todo: false });
  }
  const incomplete = suitePath === incompleteSuite;
  await writeFile(evidencePath, JSON.stringify({
    contract: gateEvidenceApi.NODE_TEST_RUNNER_CONTRACT,
    suitePath,
    enqueued: incomplete ? ['orphan-case'] : cases.map((item) => item.caseId),
    missingTerminal: incomplete ? ['orphan-case'] : [],
    cases: incomplete ? [] : cases,
  }), 'utf8');
  return { code: suitePath === failingSuite ? 1 : 0, signal: null };
};

test('gate_fails_when_a_suite_reports_an_unregistered_case', () => {
  const suitePath = 'scripts/fixtures/collab/gate-runner-cases.mjs';
  const evaluation = evaluateSuiteRun({
    suitePath,
    requiredCases: ['gate_fixture_required_pass'],
    processResult: { exitCode: 0, signal: null },
    evidence: {
      contract: gateEvidenceApi.NODE_TEST_RUNNER_CONTRACT,
      suitePath,
      cases: [
        { caseId: 'gate_fixture_required_pass', status: 'passed', skip: false, todo: false },
        { caseId: 'gate_fixture_unregistered', status: 'passed', skip: false, todo: false },
      ],
      enqueued: [],
      missingTerminal: [],
      duplicates: [],
      summary: { success: true, counts: { tests: 2, failed: 0, skipped: 0, todo: 0 } },
    },
  });
  assert.equal(evaluation.ok, false);
  assert.equal(evaluation.code, 'unexpected_case');
});

test('gate_case_inventory_merge_rejects_a_changed_suite_set', () => {
  const inventory = loadCaseInventory({ root: ROOT });
  const observed = new Map(
    inventory.suites.slice(1).map((suite) => [suite.path, suite.cases]),
  );
  assert.throws(() => mergeObservedCaseInventory(inventory, observed), /suite set changed/);
});

test('gate_case_inventory_merge_registers_platform_skipped_cases', async () => {
  const { root, inventory } = await makeInventoryRoot();
  try {
    const extraCase = 'gate_fixture_platform_skipped_case';
    const result = await regenerateCaseInventory({
      root,
      plan: planFor(inventory),
      run: observedRun(inventory, { extraCase }),
    });
    assert.equal(result.ok, true);
    const merged = loadCaseInventory({ root });
    assert.ok(merged.suites[0].cases.includes(extraCase));
    assert.deepEqual(merged.capabilities, inventory.capabilities);
    assert.equal(merged.contract, inventory.contract);
    assert.equal(merged.schemaVersion, inventory.schemaVersion);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('gate_case_writer_registers_a_failed_suite_with_complete_evidence', async () => {
  const { root, inventory } = await makeInventoryRoot();
  try {
    const extraCase = 'gate_fixture_platform_skipped_case';
    const failingSuite = inventory.suites[1].path;
    const result = await regenerateCaseInventory({
      root,
      plan: planFor(inventory),
      run: observedRun(inventory, { extraCase, failingSuite }),
    });
    assert.equal(result.ok, true, result.incompleteSuites?.join(', '));
    assert.deepEqual(result.failedSuites, [failingSuite]);
    const merged = loadCaseInventory({ root });
    assert.ok(merged.suites[0].cases.includes(extraCase));
    assert.deepEqual(merged.suites[1].cases, [...inventory.suites[1].cases].sort());
    assert.deepEqual(merged.capabilities, inventory.capabilities);
    assert.equal(merged.contract, inventory.contract);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('gate_case_writer_keeps_manifest_when_suite_evidence_is_incomplete', async () => {
  const { root, manifestPath, source, inventory } = await makeInventoryRoot();
  try {
    const incompleteSuite = inventory.suites[1].path;
    const result = await regenerateCaseInventory({
      root,
      plan: planFor(inventory),
      run: observedRun(inventory, { incompleteSuite }),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.incompleteSuites, [incompleteSuite]);
    assert.equal(await readFile(manifestPath, 'utf8'), source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('gate_case_writer_symlink_entry_preserves_usage_and_exit_code', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-case-entry-'));
  const source = path.join(ROOT, 'scripts', 'collab-gate-cases.mjs');
  const link = path.join(root, 'collab-gate-cases.mjs');
  try {
    try {
      await symlink(source, link, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error?.code === 'EPERM') {
        t.skip('Windows symbolic-link privilege is unavailable');
        return;
      }
      throw error;
    }
    const direct = run([source]);
    assert.equal(direct.status, 2, direct.stderr);
    const aliased = run([link]);
    assert.equal(aliased.status, 2, aliased.stderr);
    assert.match(aliased.stderr, /usage: node scripts\/collab-gate-cases\.mjs --write/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('gate_live_codex_fence_cases_follow_macos_sandbox_platform_policy', () => {
  const requiredCase = 'gate_live_codex_fence_cases_follow_macos_sandbox_platform_policy';
  observedRequiredCases.add(requiredCase);
  const inventory = gateEvidenceApi.loadCaseInventory({ root: ROOT });
  const liveFenceCases = [
    'codex_resume_uses_live_runtime_fence_without_injected_transport',
    'codex_resume_rejects_a_live_fence_that_does_not_match_the_persisted_binding',
  ];
  const allowedSkipsFor = (platform, executableExists) => Object.values(
    capabilityStatusesForPlatform(inventory, { platform, executableExists }),
  ).filter((capability) => capability.status !== 'ready')
    .flatMap((capability) => capability.positiveCases);

  const linuxAllowedSkips = allowedSkipsFor('linux', () => false);
  for (const caseId of liveFenceCases) {
    assert.ok(
      linuxAllowedSkips.includes(caseId),
      `${caseId} must be allowed to skip when the macOS sandbox is unavailable`,
    );
  }

  const macosAllowedSkips = allowedSkipsFor('darwin', () => true);
  for (const caseId of liveFenceCases) {
    assert.equal(
      macosAllowedSkips.includes(caseId),
      false,
      `${caseId} must remain required when the macOS sandbox is ready`,
    );
  }
});

test('gate_distinguishes_capability_unavailable_reasons', () => {
  const inventory = {
    capabilities: {
      fixture: {
        platforms: ['darwin'],
        executable: '/missing/fixture',
        positiveCases: ['positive'],
        negativeCases: ['negative'],
      },
    },
  };
  const unsupported = capabilityStatusesForPlatform(inventory, {
    platform: 'linux',
    executableExists: () => true,
  }).fixture;
  const missingExecutable = capabilityStatusesForPlatform(inventory, {
    platform: 'darwin',
    executableExists: () => false,
  }).fixture;

  assert.equal(unsupported.status, 'blocked');
  assert.equal(unsupported.reasonCode, 'unsupported_platform');
  assert.equal(missingExecutable.status, 'blocked');
  assert.equal(missingExecutable.reasonCode, 'missing_executable');
  assert.notEqual(unsupported.reasonCode, missingExecutable.reasonCode);
});

test('gate_rejects_residual_suite_cleanup', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.productionRunner?.success?.cleanupEvaluation?.ok, true);
  assert.deepEqual(summary.cleanupPolicyControls?.residual, {
    status: 'rejected',
    code: 'suite_cleanup_residual',
  });
});

test('gate_rejects_platform_limitation_suite_cleanup', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.productionRunner?.success?.cleanupEvaluation?.residualProcessGroup, false);
  assert.deepEqual(summary.cleanupPolicyControls?.platformLimitation, {
    status: 'rejected',
    code: 'suite_cleanup_platform_limitation',
  });
});

test('gate_strict_policy_consumes_strict_blocking_capabilities', () => {
  const inventory = {
    capabilities: {
      mandatory: {
        platforms: ['darwin'],
        strictBlocking: true,
        positiveCases: ['mandatory_positive'],
        negativeCases: ['mandatory_negative'],
      },
      diagnostic: {
        platforms: ['darwin'],
        strictBlocking: false,
        positiveCases: ['diagnostic_positive'],
        negativeCases: ['diagnostic_negative'],
      },
    },
  };
  const statuses = capabilityStatusesForPlatform(inventory, {
    platform: 'linux',
    executableExists: () => true,
  });
  assert.equal(statuses.mandatory.strictBlocking, true);
  assert.equal(statuses.diagnostic.strictBlocking, false);
  assert.equal(
    typeof gateEvidenceApi.strictBlockingCapabilities,
    'function',
    'strict blocking capability evaluator is missing',
  );
  assert.deepEqual(gateEvidenceApi.strictBlockingCapabilities(statuses), [{
    capability: 'mandatory',
    reasonCode: 'unsupported_platform',
    cases: ['mandatory_positive'],
  }]);
});

test('gate_provider_tripwire_uses_argv_and_observes_every_provider', async () => {
  observedRequiredCases.add(WINDOWS_PROVIDER_CASE);
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-tripwire-control-'));
  const specialRoot = path.join(fixtureRoot, "provider-'-&-%TEMP%-root");
  const providers = ['codex', 'claude', 'kimi', 'mcode', 'dsh'];
  try {
    const offline = await createOfflineExecutionEnvironment(specialRoot, {
      processEnv: {
        PATH: process.env.PATH || '',
        ...(process.platform === 'win32' ? {
          PATHEXT: process.env.PATHEXT,
          ComSpec: process.env.ComSpec,
          SystemRoot: process.env.SystemRoot,
        } : {}),
      },
    });
    for (const provider of providers) {
      const result = spawnSync(provider, [], {
        cwd: ROOT,
        env: offline.env,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
      assert.equal(
        result.status,
        86,
        `${provider}: ${result.error || result.stderr || result.stdout}`,
      );
    }
    const observed = (await readFile(offline.providerLaunchPath, 'utf8'))
      .split(/\r?\n/).filter(Boolean);
    assert.deepEqual(observed, providers);
    assert.deepEqual(offline.providerCommands, providers);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('offline_canaries_are_observed_from_child', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-canary-'));
  try {
    const offline = await createOfflineExecutionEnvironment(root, {
      processEnv: { ...process.env, RELAY_CANARY_API_KEY: 'synthetic-only' },
    });
    assert.equal(offline.sensitiveEnvironmentInherited, false);
    const evidence = gateEvidenceApi.observeOfflineCanaries(offline);
    assert.deepEqual(evidence, {
      sensitiveControlDetected: true,
      path: ['codex', 'claude', 'kimi', 'mcode', 'dsh'],
      absolute: ['codex', 'claude', 'kimi', 'mcode', 'dsh'],
    });
    await assert.rejects(readFile(offline.providerLaunchPath), { code: 'ENOENT' });
    offline.env.RELAY_CANARY_API_KEY = 'synthetic-only';
    assert.throws(() => gateEvidenceApi.observeOfflineCanaries(offline), /sensitive/);
    delete offline.env.RELAY_CANARY_API_KEY;
    await rm(offline.env.RELAY_COLLAB_TRIPWIRE_SCRIPT);
    assert.throws(() => gateEvidenceApi.observeOfflineCanaries(offline), /tripwire/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('gate_windows_tripwire_requires_registered_case_execution', async () => {
  const renamedPattern = '^gate_provider_tripwire_missing_after_rename$';
  const result = run([
    '--test',
    `--test-name-pattern=${renamedPattern}`,
    GATE_SUITE_PATH,
  ], {
    RELAY_COLLAB_REQUIRED_SUITE: GATE_SUITE,
    RELAY_COLLAB_REQUIRED_CASE: WINDOWS_PROVIDER_CASE,
  });
  assert.notEqual(
    result.status,
    0,
    `zero matching provider tests must fail\n${result.stdout}\n${result.stderr}`,
  );
  assert.match(
    `${result.stdout}\n${result.stderr}`,
    /required.*case.*did not execute/i,
  );

  const partial = run([
    '--test',
    `--test-name-pattern=${renamedPattern}`,
    GATE_SUITE_PATH,
  ], {
    RELAY_COLLAB_REQUIRED_SUITE: GATE_SUITE,
    RELAY_COLLAB_REQUIRED_CASE: `${WINDOWS_PROVIDER_CASE},gate_reserves_cleanup_time_before_starting_another_suite`,
  });
  assert.notEqual(
    partial.status,
    0,
    `any missing required case in a list must fail\n${partial.stdout}\n${partial.stderr}`,
  );
  assert.match(
    `${partial.stdout}\n${partial.stderr}`,
    /Required collaboration gate case did not execute: gate_reserves_cleanup_time_before_starting_another_suite/,
  );

  const host = run([
    '--test',
    '--test-name-pattern=^configured_host_entry_missing_after_rename$',
    path.join(ROOT, 'scripts', 'smoke-collab-host.mjs'),
  ], {
    RELAY_COLLAB_REQUIRED_SUITE: 'scripts/smoke-collab-host.mjs',
    RELAY_COLLAB_REQUIRED_CASE: 'configured_host_entry_starts_and_restarts_with_private_config_and_key',
  });
  assert.notEqual(
    host.status,
    0,
    `zero matching host entry tests must fail\n${host.stdout}\n${host.stderr}`,
  );
  assert.match(
    `${host.stdout}\n${host.stderr}`,
    /Required collaboration host case did not execute: configured_host_entry_starts_and_restarts_with_private_config_and_key/,
  );

  const fence = jobBlock(await readFile(CI_WORKFLOW_PATH, 'utf8'), 'collab-fence');
  assert.match(
    fence,
    /^ {4}env:\r?\n {6}RELAY_COLLAB_REQUIRED_SUITE: scripts\/smoke-collab-gate\.mjs\r?\n {6}RELAY_COLLAB_REQUIRED_CASE: gate_provider_tripwire_uses_argv_and_observes_every_provider$/m,
  );
  assert.match(
    fence,
    new RegExp(
      '^ {6}- name: Windows provider tripwire\\r?\\n'
      + " {8}if: runner\\.os == 'Windows'\\r?\\n"
      + ' {8}run: node --test --test-name-pattern=gate_provider_tripwire_uses_argv_and_observes_every_provider scripts/smoke-collab-gate\\.mjs$',
      'm',
    ),
  );
  assert.match(
    fence,
    new RegExp(
      '^ {6}- name: Assert Windows process-tree policy is blocked\\r?\\n'
      + " {8}if: runner\\.os == 'Windows'\\r?\\n"
      + ' {8}env:\\r?\\n'
      + ' {10}RELAY_COLLAB_REQUIRED_SUITE: scripts/smoke-collab-gate\\.mjs\\r?\\n'
      + ' {10}RELAY_COLLAB_REQUIRED_CASE: gate_plan_binds_static_case_inventory_and_platform_policy\\r?\\n'
      + ' {8}run: node --test --test-name-pattern=gate_plan_binds_static_case_inventory_and_platform_policy scripts/smoke-collab-gate\\.mjs$',
      'm',
    ),
  );
  assert.doesNotMatch(
    fence,
    /^ {6}- name: Full collaboration gate[^\r\n]*\r?\n {8}if: runner\.os == 'Windows'$/m,
  );
  const processTreePolicyResult = run([
    '--test',
    '--test-name-pattern=gate_plan_binds_static_case_inventory_and_platform_policy',
    GATE_SUITE_PATH,
  ], {
    RELAY_COLLAB_REQUIRED_SUITE: GATE_SUITE,
    RELAY_COLLAB_REQUIRED_CASE: 'gate_plan_binds_static_case_inventory_and_platform_policy',
  });
  assert.equal(
    processTreePolicyResult.status,
    0,
    `Windows process-tree policy case must register its execution\n${processTreePolicyResult.stdout}\n${processTreePolicyResult.stderr}`,
  );
});

test('gate_required_workflow_job_rejects_continue_on_error', async () => {
  assert.equal(
    typeof gateEvidenceApi.evaluateRequiredWorkflowJob,
    'function',
    'required workflow contract evaluator is missing',
  );
  const workflow = await readFile(CI_WORKFLOW_PATH, 'utf8');
  const options = {
    jobName: 'collab-gate-self-test',
    requiredRun: 'node --test scripts/smoke-collab.mjs',
  };
  const evaluate = (source) => gateEvidenceApi.evaluateRequiredWorkflowJob(source, options);
  const fullGateRun = '        run: node --test scripts/smoke-collab.mjs';
  const dependencyRun = '        run: node scripts/e2e-collab.mjs --self-test';

  const clean = evaluate(workflow);
  assert.equal(clean.ok, true, clean.message);
  const explicitlyBlocking = evaluate(
    workflow.replace(
      fullGateRun,
      `        continue-on-error: false\n${fullGateRun}`,
    ),
  );
  assert.equal(explicitlyBlocking.ok, true, explicitlyBlocking.message);

  const quotedFalse = evaluate(
    workflow.replace(
      fullGateRun,
      `        continue-on-error: "false"\n${fullGateRun}`,
    ),
  );
  assert.equal(quotedFalse.ok, false);
  assert.equal(quotedFalse.code, 'required_step_continue_on_error');

  const fullGateOptional = evaluate(
    workflow.replace(
      fullGateRun,
      `        continue-on-error: true\n${fullGateRun}`,
    ),
  );
  assert.equal(fullGateOptional.ok, false);
  assert.equal(fullGateOptional.code, 'required_step_continue_on_error');

  const dependencyOptional = evaluate(
    workflow.replace(
      dependencyRun,
      `        continue-on-error: true\n${dependencyRun}`,
    ),
  );
  assert.equal(dependencyOptional.ok, false);
  assert.equal(dependencyOptional.code, 'required_step_continue_on_error');

  const jobOptional = evaluate(
    workflow.replace(
      '  collab-gate-self-test:\n',
      '  collab-gate-self-test:\n    continue-on-error: true\n',
    ),
  );
  assert.equal(jobOptional.ok, false);
  assert.equal(jobOptional.code, 'required_job_continue_on_error');

  const withOptionalJob = `${workflow}
  optional-report:
    runs-on: ubuntu-24.04
    continue-on-error: true
    steps:
      - name: Optional report
        continue-on-error: true
        run: node scripts/optional-report.mjs
`;
  const optionalJobIgnored = evaluate(withOptionalJob);
  assert.equal(optionalJobIgnored.ok, true, optionalJobIgnored.message);
});

test('gate_source_binding_records_head_tree_and_tracked_cleanliness', () => {
  const fixtureRoot = path.resolve('/fixture/repository');
  const clean = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '',
  });
  const dirty = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: ' M scripts/smoke-collab.mjs\0',
    workspaceStatus: ' M scripts/smoke-collab.mjs\0',
  });
  const untracked = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '?? scripts/extra.mjs\0',
  });
  const ignored = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '!! node_modules/\0',
  });

  assert.deepEqual(
    {
      contract: clean.contract,
      head: clean.head,
      tree: clean.tree,
      trackedClean: clean.trackedClean,
      workspaceClean: clean.workspaceClean,
    },
    {
      contract: SOURCE_BINDING_CONTRACT,
      head: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      trackedClean: true,
      workspaceClean: true,
    },
  );
  assert.equal(SOURCE_BINDING_CONTRACT, 'relay-collab-source-binding-v2');
  assert.equal(dirty.trackedClean, false);
  assert.equal(dirty.workspaceClean, false);
  assert.equal(untracked.trackedClean, true);
  assert.equal(untracked.workspaceClean, false);
  assert.equal(ignored.trackedClean, true);
  assert.equal(ignored.workspaceClean, false);
  assert.equal(isValidSourceBinding(clean), true);
  assert.equal(isCleanSourceBinding(clean), true);
  assert.equal(isValidSourceBinding(untracked), true);
  assert.equal(isCleanSourceBinding(untracked), false);
  assert.equal(isCleanSourceBinding(ignored), false);
  assert.equal(clean.trackedStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
  assert.equal(clean.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
  assert.equal(untracked.trackedStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
  assert.notEqual(untracked.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
  assert.notEqual(ignored.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
  assert.match(clean.trackedStatusDigest, /^[a-f0-9]{64}$/);
  assert.match(dirty.trackedStatusDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(clean.trackedStatusDigest, dirty.trackedStatusDigest);

  assert.doesNotThrow(() => createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(64),
    tree: 'b'.repeat(64),
    trackedStatus: '',
    workspaceStatus: '',
  }));
  for (const partialIdLength of [41, 63]) {
    assert.throws(() => createSourceBinding({
      root: fixtureRoot,
      head: 'a'.repeat(partialIdLength),
      tree: 'b'.repeat(40),
      trackedStatus: '',
      workspaceStatus: '',
    }), /full Git object ID/);
    assert.throws(() => createSourceBinding({
      root: fixtureRoot,
      head: 'a'.repeat(40),
      tree: 'b'.repeat(partialIdLength),
      trackedStatus: '',
      workspaceStatus: '',
    }), /full Git object ID/);
  }
  assert.throws(() => createSourceBinding({
    root: 'relative/repository',
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '',
  }), /absolute root/);
  assert.throws(() => createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    workspaceStatus: '',
  }), /tracked status must be a string/);
  assert.throws(() => createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
  }), /workspace status must be a string/);
});

test('gate_source_binding_producer_classifies_real_git_tracked_untracked_and_ignored_state', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'relay-source-binding-'));
  try {
    const git = (...args) => {
      const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return result.stdout;
    };
    git('init', '-q');
    git('config', 'user.name', 'Relay Source Binding Fixture');
    git('config', 'user.email', 'source-binding@example.invalid');
    await writeFile(path.join(repo, '.gitignore'), 'ignored.txt\n');
    await writeFile(path.join(repo, 'tracked.txt'), 'clean\n');
    git('add', '.');
    git('commit', '-qm', 'initial');

    const head = git('rev-parse', 'HEAD').trim();
    const headTree = git('rev-parse', 'HEAD^{tree}').trim();
    const inspect = gateEvidenceApi.inspectNativeSource;
    assert.deepEqual(inspect(repo), { head, tree: headTree, mode: 'commit' });
    await writeFile(path.join(repo, 'tracked.txt'), 'patch\n');
    git('add', 'tracked.txt');
    const patchTree = git('write-tree').trim();
    assert.throws(() => inspect(repo), /staged/);
    assert.throws(() => inspect(repo, headTree), /expected tree/);
    assert.deepEqual(inspect(repo, patchTree), { head, tree: patchTree, mode: 'patch' });
    git('restore', '--source=HEAD', '--staged', '--worktree', 'tracked.txt');

    const clean = inspectGitSourceBinding(repo);
    assert.equal(clean.root, await realpath(repo));
    assert.equal(clean.contract, SOURCE_BINDING_CONTRACT);
    assert.equal(clean.trackedClean, true);
    assert.equal(clean.workspaceClean, true);
    assert.equal(clean.trackedStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.equal(clean.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.equal(isCleanSourceBinding(clean), true);

    await writeFile(path.join(repo, 'untracked.txt'), 'extra\n');
    const untracked = inspectGitSourceBinding(repo);
    assert.equal(untracked.trackedClean, true);
    assert.equal(untracked.workspaceClean, false);
    assert.equal(untracked.trackedStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.notEqual(untracked.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.equal(isValidSourceBinding(untracked), true);
    assert.equal(isCleanSourceBinding(untracked), false);
    assert.equal(untracked.head, clean.head);
    assert.equal(untracked.tree, clean.tree);

    await rm(path.join(repo, 'untracked.txt'));
    await writeFile(path.join(repo, 'ignored.txt'), 'ignored\n');
    const ignored = inspectGitSourceBinding(repo);
    assert.equal(ignored.trackedClean, true);
    assert.equal(ignored.workspaceClean, false);
    assert.equal(ignored.trackedStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.notEqual(ignored.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.equal(isCleanSourceBinding(ignored), false);

    await rm(path.join(repo, 'ignored.txt'));
    await writeFile(path.join(repo, 'tracked.txt'), 'modified\n');
    const modified = inspectGitSourceBinding(repo);
    assert.equal(modified.trackedClean, false);
    assert.equal(modified.workspaceClean, false);
    assert.notEqual(modified.trackedStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.notEqual(modified.workspaceStatusDigest, EMPTY_SOURCE_STATUS_DIGEST);
    assert.equal(isCleanSourceBinding(modified), false);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('gate_normalizes_node22_runner_diagnostics_and_string_skips', () => {
  const accumulator = createNodeTestEvidenceAccumulator({
    suitePath: 'scripts/fixtures/collab/gate-runner-cases.mjs',
    root: ROOT,
  });
  for (const event of [
    { type: 'test:enqueue', data: { name: 'required_pass', file: '/fixture.mjs' } },
    { type: 'test:pass', data: { name: 'required_pass', file: '/fixture.mjs' } },
    {
      type: 'test:enqueue',
      data: { name: 'required_skip', file: '/fixture.mjs', skip: 'controlled skip' },
    },
    {
      type: 'test:pass',
      data: { name: 'required_skip', file: '/fixture.mjs', skip: 'controlled skip' },
    },
    { type: 'test:diagnostic', data: { message: 'tests 2' } },
    { type: 'test:diagnostic', data: { message: 'suites 0' } },
    { type: 'test:diagnostic', data: { message: 'pass 1' } },
    { type: 'test:diagnostic', data: { message: 'fail 0' } },
    { type: 'test:diagnostic', data: { message: 'cancelled 0' } },
    { type: 'test:diagnostic', data: { message: 'skipped 1' } },
    { type: 'test:diagnostic', data: { message: 'todo 0' } },
    { type: 'test:diagnostic', data: { message: 'duration_ms 4' } },
  ]) {
    accumulator.observe(event);
  }
  const evidence = accumulator.finish();

  assert.deepEqual(evidence.summary.counts, {
    tests: 2,
    suites: 0,
    passed: 1,
    failed: 0,
    cancelled: 0,
    skipped: 1,
    todo: 0,
    topLevel: 2,
  });
  assert.equal(evidence.summary.success, true);
  assert.equal(evidence.cases[1].skip, true);
  assert.equal(evidence.cases[1].status, 'skipped');

  const evaluationInput = {
    suitePath: evidence.suitePath,
    requiredCases: ['required_pass', 'required_skip', 'required_skip > nested'],
    allowedSkips: ['required_skip'],
    processResult: { exitCode: 0, signal: null },
    evidence,
  };
  const blocked = evaluateSuiteRun(evaluationInput);
  assert.equal(blocked.ok, true, blocked.message);
  assert.deepEqual(blocked.notRunCases, ['required_skip', 'required_skip > nested']);
  assert.equal(blocked.strictReady, false);
  assert.equal(evaluateSuiteRun({
    ...evaluationInput,
    requiredCases: [...evaluationInput.requiredCases, 'required_pass > nested'],
  }).code, 'required_case_missing');
});

test('gate_offline_evidence_status_matches_diagnostic_and_strict_outcomes', () => {
  assert.equal(
    typeof gateEvidenceApi.offlineGateStatus,
    'function',
    'offline gate status policy is missing',
  );
  assert.deepEqual(
    gateEvidenceApi.offlineGateStatus({ strict: false, strictReady: false }),
    {
      mode: 'diagnostic',
      status: 'passed',
      strictReady: false,
      ok: true,
      exitCode: 0,
    },
  );
  assert.deepEqual(
    gateEvidenceApi.offlineGateStatus({ strict: true, strictReady: false }),
    {
      mode: 'strict',
      status: 'blocked',
      strictReady: false,
      ok: false,
      exitCode: 1,
    },
  );
  assert.deepEqual(
    gateEvidenceApi.offlineGateStatus({ strict: true, strictReady: true }),
    {
      mode: 'strict',
      status: 'passed',
      strictReady: true,
      ok: true,
      exitCode: 0,
    },
  );
  assert.deepEqual(
    gateEvidenceApi.offlineGateStatus({
      strict: true,
      strictReady: true,
      strictBlocking: [{
        capability: 'mandatory',
        reasonCode: 'unsupported_platform',
        cases: ['mandatory_positive'],
      }],
    }),
    {
      mode: 'strict',
      status: 'blocked',
      strictReady: true,
      ok: false,
      exitCode: 1,
    },
  );
});

test('gate_runner_negative_evidence_rejects_nonterminal_case_status', () => {
  const suitePath = 'scripts/fixtures/collab/gate-runner-cases.mjs';
  const evidence = {
    schemaVersion: 1,
    contract: 'relay-collab-node-test-runner-v1',
    suitePath,
    enqueued: [{
      name: 'gate_fixture_required_pass',
      caseId: 'gate_fixture_required_pass',
      status: 'enqueued',
      skip: false,
      todo: false,
    }],
    cases: [{
      name: 'gate_fixture_required_pass',
      caseId: 'gate_fixture_required_pass',
      status: 'enqueued',
      skip: false,
      todo: false,
      signal: null,
    }],
    runnerFailures: [],
    missingTerminal: [],
    duplicates: [],
    summary: {
      success: true,
      counts: {
        tests: 1,
        suites: 0,
        passed: 1,
        failed: 0,
        cancelled: 0,
        skipped: 0,
        todo: 0,
        topLevel: 1,
      },
    },
  };
  const result = evaluateSuiteRun({
    suitePath,
    requiredCases: ['gate_fixture_required_pass'],
    processResult: { exitCode: 0, signal: null, timedOut: false },
    evidence,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'case_terminal_missing');
});

test('gate_node22_diagnostic_fallback_remains_failed_on_nonzero_exit_counts', () => {
  const accumulator = createNodeTestEvidenceAccumulator({
    suitePath: 'scripts/fixtures/collab/gate-runner-cases.mjs',
    root: ROOT,
  });
  for (const event of [
    { type: 'test:diagnostic', data: { message: 'tests 1' } },
    { type: 'test:diagnostic', data: { message: 'suites 0' } },
    { type: 'test:diagnostic', data: { message: 'pass 0' } },
    { type: 'test:diagnostic', data: { message: 'fail 1' } },
    { type: 'test:diagnostic', data: { message: 'cancelled 0' } },
    { type: 'test:diagnostic', data: { message: 'skipped 0' } },
    { type: 'test:diagnostic', data: { message: 'todo 0' } },
  ]) {
    accumulator.observe(event);
  }
  const evidence = accumulator.finish();

  assert.equal(evidence.summary.counts.failed, 1);
  assert.equal(evidence.summary.success, false);
});

test('gate_qualifies_node22_nested_cases_by_active_parent', () => {
  const accumulator = createNodeTestEvidenceAccumulator({
    suitePath: 'scripts/smoke-collab-finalize.mjs',
    root: ROOT,
  });
  for (const event of [
    { type: 'test:enqueue', data: { name: 'parent-a', file: '/fixture.mjs', nesting: 0 } },
    { type: 'test:enqueue', data: { name: 'parent-b', file: '/fixture.mjs', nesting: 0 } },
    { type: 'test:enqueue', data: { name: 'same-leaf', file: '/fixture.mjs', nesting: 1 } },
    { type: 'test:enqueue', data: { name: 'same-leaf', file: '/fixture.mjs', nesting: 1 } },
    { type: 'test:start', data: { name: 'parent-a', file: '/fixture.mjs', nesting: 0 } },
    { type: 'test:start', data: { name: 'same-leaf', file: '/fixture.mjs', nesting: 1 } },
    { type: 'test:pass', data: { name: 'same-leaf', file: '/fixture.mjs', nesting: 1 } },
    { type: 'test:pass', data: { name: 'parent-a', file: '/fixture.mjs', nesting: 0 } },
    { type: 'test:start', data: { name: 'parent-b', file: '/fixture.mjs', nesting: 0 } },
    { type: 'test:start', data: { name: 'same-leaf', file: '/fixture.mjs', nesting: 1 } },
    { type: 'test:pass', data: { name: 'same-leaf', file: '/fixture.mjs', nesting: 1 } },
    { type: 'test:pass', data: { name: 'parent-b', file: '/fixture.mjs', nesting: 0 } },
    { type: 'test:diagnostic', data: { message: 'tests 4' } },
    { type: 'test:diagnostic', data: { message: 'suites 0' } },
    { type: 'test:diagnostic', data: { message: 'pass 4' } },
    { type: 'test:diagnostic', data: { message: 'fail 0' } },
    { type: 'test:diagnostic', data: { message: 'cancelled 0' } },
    { type: 'test:diagnostic', data: { message: 'skipped 0' } },
    { type: 'test:diagnostic', data: { message: 'todo 0' } },
  ]) {
    accumulator.observe(event);
  }
  const evidence = accumulator.finish();

  assert.deepEqual(
    evidence.cases.filter(({ name }) => name === 'same-leaf').map(({ caseId }) => caseId),
    ['parent-a > same-leaf', 'parent-b > same-leaf'],
  );
  assert.deepEqual(evidence.duplicates, []);
});

test('gate_qualifies_nested_enqueue_with_test_id_and_without_parent_id', () => {
  const accumulator = createNodeTestEvidenceAccumulator({
    suitePath: 'scripts/smoke-collab-runtime.mjs',
    root: ROOT,
  });
  for (const event of [
    { type: 'test:enqueue', data: { name: 'parent', file: '/fixture.mjs', nesting: 0, testId: 'parent-id', parentId: null } },
    { type: 'test:enqueue', data: { name: 'child', file: '/fixture.mjs', nesting: 1, testId: 'child-id' } },
    { type: 'test:start', data: { name: 'parent', file: '/fixture.mjs', nesting: 0, testId: 'parent-id', parentId: null } },
    { type: 'test:start', data: { name: 'child', file: '/fixture.mjs', nesting: 1, testId: 'child-id', parentId: 'parent-id' } },
    { type: 'test:pass', data: { name: 'child', file: '/fixture.mjs', nesting: 1, testId: 'child-id', parentId: 'parent-id' } },
    { type: 'test:pass', data: { name: 'parent', file: '/fixture.mjs', nesting: 0, testId: 'parent-id', parentId: null } },
  ]) {
    accumulator.observe(event);
  }
  const evidence = accumulator.finish();

  assert.equal(
    evidence.enqueued.find(({ name }) => name === 'child')?.caseId,
    'parent > child',
  );
  assert.deepEqual(evidence.missingTerminal, []);
});

test('gate_help_is_inert', () => {
  const result = run([GATE, '--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--plan/);
  assert.match(result.stdout, /--self-test/);
  assert.match(result.stdout, /--strict/);
  assert.match(
    result.stdout,
    /node scripts\/smoke-collab\.mjs --real --profiles <file>/,
  );
  assert.doesNotMatch(result.stdout, /^== /m);
  assert.match(result.stdout, /real acceptance is currently unavailable/i);
  const e2eHelp = run([E2E, '--help']);
  assert.equal(e2eHelp.status, 0, e2eHelp.stderr);
  assert.match(e2eHelp.stdout, /real acceptance is currently unavailable/i);
});

test('gate_real_plan_accepts_explicit_profile_input_without_reading_it', () => {
  const result = run([GATE, '--plan', '--real', '--profiles', '/nonexistent/relay-e2e-profiles.json']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.childProcessesStarted, false);
  assert.equal(plan.providerRunsStarted, false);
});

test('gate_real_without_profiles_fails_before_starting_suites', () => {
  const result = run([GATE, '--real'], {
    RELAY_COLLAB_SUITE_TIMEOUT_MS: '1',
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--real requires --profiles/);
  assert.doesNotMatch(result.stdout, /^== /m);
});

test('gate_self_test_rejects_missing_or_duplicate_suites_with_fixture_only_children', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.status, 'passed');
  assert.equal(summary.providerRunsStarted, false);
  assert.equal(summary.childProcessesStarted, true);
  assert.equal(summary.missingSuiteFailureClosed, true);
  assert.equal(summary.duplicateSuiteFailureClosed, true);
  assert.equal(summary.offlineEvidenceContract, 'relay-collab-offline-gate-v2');
  assert.equal(summary.gateNonceBinding, true);
  assert.equal(summary.realDelegatesToE2e, true);
  assert.deepEqual(summary.delegationControl, {
    target: 'scripts/e2e-collab.mjs',
    mode: 'plan',
    providerRunsStarted: false,
    nonceMismatch: 'offline_gate_binding_invalid',
  });
  assert.deepEqual(summary.gateEvidenceBinding, {
    verified: 'verified',
    nonceMismatch: 'offline_gate_binding_invalid',
    preflightNonceMismatch: 'offline_gate_binding_invalid',
    acceptedCode: 'offline_gate_head_invalid',
    rejectedCode: 'offline_gate_binding_invalid',
  });
  assert.equal(summary.sourceBindingControls.clean.status, 'allowed');
  assert.equal(summary.processCleanup.capability.name, 'posix-process-tree');
  assert.equal(
    summary.processCleanup.capability.status,
    process.platform === 'win32' ? 'blocked' : 'ready',
  );
  if (process.platform === 'win32') {
    assert.equal(
      summary.processCleanup.capability.reasonCode,
      'unsupported_platform',
    );
    assert.equal(summary.processCleanup.descendantReaping, 'blocked');
    assert.equal(summary.processCleanup.timeout.status, 'blocked');
  } else {
    assert.equal(summary.processCleanup.capability.reasonCode, null);
    assert.equal(summary.processCleanup.descendantReaping, 'process_group');
    assert.equal(summary.processCleanup.timeout.status, 'passed');
  }
  assert.equal(summary.cleanupPolicyControls.reaped.status, 'accepted');
  assert.equal(summary.cleanupPolicyControls.alreadyClean.status, 'accepted');
  assert.equal(summary.cleanupPolicyControls.residual.status, 'rejected');
  assert.equal(summary.cleanupPolicyControls.residual.code, 'suite_cleanup_residual');
  assert.equal(summary.cleanupPolicyControls.platformLimitation.status, 'rejected');
  assert.equal(
    summary.cleanupPolicyControls.platformLimitation.code,
    'suite_cleanup_platform_limitation',
  );
  assert.equal(summary.cleanupPolicyControls.unknown.status, 'rejected');
  assert.equal(summary.cleanupPolicyControls.unknown.code, 'suite_cleanup_unverified');
  assert.deepEqual(summary.offlineCleanupEvidence.reaped, {
    status: 'reaped',
    residualProcessGroup: false,
  });
  assert.deepEqual(summary.offlineCleanupEvidence.platformLimitation, {
    status: 'platform_limitation',
    residualProcessGroup: null,
  });
  assert.equal(
    summary.sourceBindingControls.dirty.code,
    'offline_gate_source_dirty',
  );
  assert.equal(
    summary.sourceBindingControls.untracked.code,
    'offline_gate_source_dirty',
  );
  assert.equal(
    summary.sourceBindingControls.ignored.code,
    'offline_gate_source_dirty',
  );
  assert.equal(
    summary.sourceBindingControls.changed.code,
    'offline_gate_source_changed',
  );
  assert.equal(
    summary.sourceBindingControls.invalid.code,
    'offline_gate_source_binding_invalid',
  );
});

test('gate_production_runner_negative_evidence_is_mandatory', () => {
  observedRequiredCases.add('gate_production_runner_negative_evidence_is_mandatory');
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.runnerIntegrity?.mandatory, true);
  assert.equal(
    summary.runnerIntegrity?.path,
    'scripts/collab-gate-node-test-runner.mjs',
  );
  assert.equal(
    summary.runnerIntegrity?.contract,
    'relay-collab-node-test-runner-v1',
  );
  for (const [name, expectedCode] of Object.entries({
    empty: 'case_set_empty',
    skipped: 'case_skipped',
    duplicate: 'duplicate_case',
    timeout: 'suite_timeout',
    caseTimeout: 'suite_exit_nonzero',
    // Windows does not expose POSIX signal exit metadata for self-terminated
    // fixture suites; the abrupt termination becomes a nonzero exit.
    signal: process.platform === 'win32' ? 'suite_exit_nonzero' : 'suite_signal',
  })) {
    assert.equal(
      summary.runnerIntegrity?.negativeEvidence?.[name]?.path,
      'scripts/fixtures/collab/gate-runner-cases.mjs',
    );
    assert.equal(
      summary.runnerIntegrity.negativeEvidence[name].runnerPath,
      'scripts/collab-gate-node-test-runner.mjs',
    );
    assert.equal(
      summary.runnerIntegrity.negativeEvidence[name].status,
      'rejected',
    );
    assert.equal(
      summary.runnerIntegrity.negativeEvidence[name].code,
      expectedCode,
    );
  }
  assert.equal(
    summary.runnerIntegrity.negativeEvidence.missingOutput.status,
    'rejected',
  );
  assert.equal(
    summary.runnerIntegrity.negativeEvidence.missingOutput.code,
    'structured_evidence_missing',
  );
  assert.deepEqual(summary.runnerIntegrity.negativeEvidence.caseTimeout.cases, [
    { name: 'gate_fixture_required_timeout', status: 'failed' },
  ]);
  assert.equal(summary.productionRunner?.timeout?.failureCode, 'suite_timeout');
  assert.equal(summary.productionRunner?.timeout?.cleanupAccepted, true);
  assert.equal(summary.productionRunner?.timeout?.temporaryRootRemoved, true);
  assert.equal(
    summary.productionRunner?.missingOutput?.failureCode,
    'structured_evidence_missing',
  );
  assert.equal(summary.productionRunner?.missingOutput?.cleanupAccepted, true);
  assert.equal(summary.productionRunner?.missingOutput?.temporaryRootRemoved, true);
});

test('timed_out_suite_reaps_descendants', {
  skip: process.platform === 'win32'
    ? 'posix-process-tree is blocked on win32: native process-tree reaping is unsupported'
    : false,
}, () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(
    summary.processCleanup?.contract,
    'relay-collab-process-cleanup-v1',
  );
  assert.equal(
    summary.processCleanup.timeout.caseName,
    'timed_out_suite_reaps_descendants',
  );
  assert.equal(summary.processCleanup.timeout.status, 'passed');
  assert.equal(summary.processCleanup.timeout.evidencePresent, true);
  assert.equal(summary.processCleanup.timeout.endpointReusable, true);
  assert.equal(summary.processCleanup.timeout.residualProcessGroup, false);
  assert.equal(summary.processCleanup.spawnFailure.status, 'passed');
  assert.equal(summary.processCleanup.spawnFailure.code, 'suite_spawn_failed');
  assert.equal(summary.processCleanup.spawnFailure.temporaryRootRemoved, true);
});

test('gate_rejects_empty_or_skipped_required_case', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.controls.empty.status, 'rejected');
  assert.equal(summary.controls.empty.code, 'case_set_empty');
  assert.equal(summary.controls.skipped.status, 'rejected');
  assert.equal(summary.controls.skipped.code, 'case_skipped');
});

test('gate_rejects_missing_suite_and_duplicate_case', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.controls.missingSuite.status, 'rejected');
  assert.equal(summary.controls.missingSuite.code, 'suite_manifest_missing');
  assert.equal(summary.controls.duplicateCase.status, 'rejected');
  assert.equal(summary.controls.duplicateCase.code, 'duplicate_case');
});

test('gate_reserves_cleanup_time_before_starting_another_suite', () => {
  observedRequiredCases.add('gate_reserves_cleanup_time_before_starting_another_suite');
  const result = run([GATE], {
    RELAY_COLLAB_GATE_TIMEOUT_MS: '1',
    RELAY_COLLAB_SUITE_TIMEOUT_MS: '1',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /gate_timeout/);
  assert.doesNotMatch(result.stdout, /^== /m);

  const selfTest = run([GATE, '--self-test']);
  assert.equal(selfTest.status, 0, selfTest.stderr);
  const summary = JSON.parse(selfTest.stdout);
  assert.equal(summary.productionBudget?.status, 'passed');
  assert.equal(summary.productionBudget.suites.length, 2);
  assert.ok(
    summary.productionBudget.suites.every(({ timeoutMs, budgetRemainingMs }) => (
      timeoutMs > 0 && timeoutMs <= budgetRemainingMs
    )),
  );
  assert.ok(
    summary.productionBudget.suites[1].timeoutMs
      <= summary.productionBudget.suites[0].timeoutMs,
  );
});

test('gate_fails_on_timeout_signal_or_missing_output', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.controls.timeout.status, 'rejected');
  assert.equal(summary.controls.timeout.code, 'suite_timeout');
  assert.equal(summary.controls.signal.status, 'rejected');
  assert.equal(
    summary.controls.signal.code,
    process.platform === 'win32' ? 'suite_exit_nonzero' : 'suite_signal',
  );
  assert.equal(summary.controls.missingOutput.status, 'rejected');
  assert.equal(summary.controls.missingOutput.code, 'structured_evidence_missing');
});

test('real_entry_refuses_mismatched_source_and_evidence', () => {
  const result = runE2ESelfTest();
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(
    summary.offlineGateControls.nonceMismatch.code,
    'offline_gate_binding_invalid',
  );
  assert.equal(
    summary.offlineGateControls.headMismatch.code,
    'offline_gate_head_invalid',
  );
  assert.equal(
    summary.offlineGateControls.sourceBindingMalformed.code,
    'offline_gate_source_binding_invalid',
  );
  assert.equal(summary.offlineGateControls.sourceMismatch.code, 'offline_gate_source_invalid');
  assert.equal(
    summary.offlineGateControls.sourceTreeMismatch.code,
    'offline_gate_tree_invalid',
  );
  assert.equal(
    summary.offlineGateControls.sourceDirty.code,
    'offline_gate_source_dirty',
  );
  assert.equal(summary.offlineGateControls.caseMismatch.code, 'offline_gate_case_set_invalid');
  assert.equal(
    summary.offlineGateControls.capabilityReasonMismatch.code,
    'offline_gate_capability_policy_invalid',
  );
  assert.equal(
    summary.offlineGateControls.containmentUnavailable.code,
    'offline_gate_containment_unverified',
  );
  assert.equal(summary.sourceControls.dirtyBefore.code, 'offline_gate_source_dirty');
  assert.equal(
    summary.sourceControls.dirtyAfter.code,
    'offline_gate_source_dirty_after',
  );
  assert.equal(
    summary.sourceControls.changedAfter.code,
    'offline_gate_source_changed',
  );
  assert.equal(summary.preProviderControls.clean.status, 'verified');
  assert.equal(
    summary.preProviderControls.nonceUnverified.code,
    'offline_gate_binding_invalid',
  );
  assert.equal(
    summary.preProviderControls.profileInvalid.code,
    'offline_gate_profile_invalid',
  );
  assert.equal(
    summary.preProviderControls.profileChanged.code,
    'offline_gate_profile_changed',
  );
  assert.equal(
    summary.preProviderControls.sourceDirty.code,
    'offline_gate_source_dirty',
  );
  assert.equal(
    summary.preProviderControls.sourceChanged.code,
    'offline_gate_source_changed',
  );
  assert.equal(summary.preProviderControls.providerMarkerCreated, false);
  assert.equal(summary.providerRunsStarted, false);
});

test('offline_gate_accounts_for_external_launches', () => {
  const gateResult = run([GATE, '--self-test'], {
    OPENAI_API_KEY: 'must-not-reach-offline-child',
    ANTHROPIC_API_KEY: 'must-not-reach-offline-child',
  });
  assert.equal(gateResult.status, 0, gateResult.stderr);
  const gateSummary = JSON.parse(gateResult.stdout);
  assert.equal(gateSummary.externalLaunchAccounting.environmentPolicy, 'explicit-allowlist-v1');
  assert.equal(gateSummary.externalLaunchAccounting.temporaryHome, true);
  assert.equal(gateSummary.externalLaunchAccounting.sensitiveEnvironmentInherited, false);
  assert.equal(gateSummary.externalLaunchAccounting.providerLaunchAttempts, 0);
  assert.deepEqual(gateSummary.externalLaunchAccounting.canaries, {
    sensitiveControlDetected: true,
    path: ['codex', 'claude', 'kimi', 'mcode', 'dsh'],
    absolute: ['codex', 'claude', 'kimi', 'mcode', 'dsh'],
  });

  const e2eResult = runE2ESelfTest();
  assert.equal(e2eResult.status, 0, e2eResult.stderr);
  const e2eSummary = JSON.parse(e2eResult.stdout);
  assert.equal(e2eSummary.externalLaunchControls.environmentPolicy, 'explicit-allowlist-v1');
  assert.equal(e2eSummary.externalLaunchControls.temporaryHome, true);
  assert.equal(e2eSummary.externalLaunchControls.providerLaunchAttempts, 0);
});

test('gate_plan_declares_node_test_mode_runs_full_gate', () => {
  const result = run([GATE, '--plan']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.nodeTestModeRunsFullGate, true);
  assert.equal(plan.selfTestUsesIsolatedFixtures, true);
});

test('node_test_context_rejects_real_workflow_arguments_before_gate_self_tests', () => {
  const result = run(
    [GATE, '--real', '--profiles', '/nonexistent/relay-e2e-profiles.json'],
    { NODE_TEST_CONTEXT: '1' },
  );
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /NODE_TEST_CONTEXT.*business argument/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /gate_plan_is_inert/);
});
