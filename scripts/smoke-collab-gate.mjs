#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'scripts', 'smoke-collab.mjs');

const run = (args, env = {}) => {
  const childEnv = {
    ...process.env,
    NODE_TEST_CONTEXT: '',
    ...env,
  };
  if (childEnv.NODE_TEST_CONTEXT === '') delete childEnv.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: childEnv,
  });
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

test('gate_help_is_inert', () => {
  const result = run([GATE, '--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--plan/);
  assert.match(result.stdout, /--self-test/);
  assert.match(
    result.stdout,
    /node scripts\/smoke-collab\.mjs --real --profiles <file>/,
  );
  assert.doesNotMatch(result.stdout, /^== /m);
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

test('gate_self_test_rejects_missing_or_duplicate_suites_without_launching_children', () => {
  const result = run([GATE, '--self-test']);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.status, 'passed');
  assert.equal(summary.providerRunsStarted, false);
  assert.equal(summary.childProcessesStarted, false);
  assert.equal(summary.missingSuiteFailureClosed, true);
  assert.equal(summary.duplicateSuiteFailureClosed, true);
  assert.equal(summary.offlineEvidenceContract, 'relay-collab-offline-gate-v2');
  assert.equal(summary.gateNonceBinding, true);
  assert.equal(summary.realDelegatesToE2e, true);
});

test('node_test_invocation_runs_only_gate_self_tests', () => {
  const result = run(['--test', GATE]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /gate_plan_is_inert/);
  assert.match(output, /gate_missing_suites_fail_closed/);
  assert.doesNotMatch(output, /Collaboration gate is incomplete/);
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
