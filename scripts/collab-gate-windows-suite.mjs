#!/usr/bin/env node
// Window suite gate: run one collaboration suite through the structured node:test
// runner and enforce the declared case inventory, including platform skip policy.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NODE_TEST_RUNNER_RELATIVE_PATH,
  capabilityStatusesForPlatform,
  evaluateSuiteRun,
  loadCaseInventory,
} from './collab-gate-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SUITE = 'scripts/smoke-collab-coordinator.mjs';

const requestedSuite = process.argv[2]
  ? path.relative(ROOT, path.resolve(process.argv[2])).replaceAll('\\', '/')
  : DEFAULT_SUITE;
const inventory = loadCaseInventory({ root: ROOT });
const suite = inventory.suites.find((item) => item.path === requestedSuite);
if (!suite) {
  console.error(`collaboration gate suite is not declared: ${requestedSuite}`);
  process.exit(2);
}

const capabilityStatuses = capabilityStatusesForPlatform(inventory);
const allowedSkips = [];
for (const capability of Object.values(capabilityStatuses)) {
  if (capability.status === 'ready') continue;
  for (const caseId of capability.positiveCases) {
    if (!allowedSkips.includes(caseId) && suite.cases.includes(caseId)) {
      allowedSkips.push(caseId);
    }
  }
}

const evidenceRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-gate-suite-'));
const evidencePath = path.join(evidenceRoot, 'evidence.json');
let exitCode = 1;
let signal = null;
let timedOut = false;
try {
  const timeoutMs = Math.max(
    60_000,
    Number(process.env.RELAY_COLLAB_SUITE_TIMEOUT_MS || 900_000) || 900_000,
  );
  const child = spawn(
    process.execPath,
    [
      path.join(ROOT, NODE_TEST_RUNNER_RELATIVE_PATH),
      '--suite',
      path.join(ROOT, requestedSuite),
      '--output',
      evidencePath,
    ],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        RELAY_COLLAB_RUNNER_VERBOSE: '1',
        RELAY_COLLAB_CASE_TIMEOUT_MS: process.env.RELAY_COLLAB_CASE_TIMEOUT_MS || '300000',
      },
    },
  );
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, closeSignal) => {
        exitCode = code ?? 1;
        signal = closeSignal;
        resolve();
      });
    });
  } finally {
    clearTimeout(timer);
  }

  let evidence = null;
  try {
    evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  } catch {
    // evaluateSuiteRun reports missing structured evidence.
  }
  const evaluation = evaluateSuiteRun({
    suitePath: requestedSuite,
    requiredCases: suite.cases,
    allowedSkips,
    processResult: { exitCode, signal, timedOut },
    evidence,
  });
  if (!evaluation.ok) {
    console.error(
      `collaboration gate suite failed (${evaluation.code}): ${evaluation.message}`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `collaboration gate suite passed: ${evaluation.observedCases.length} passed, `
      + `${evaluation.notRunCases.length} declared skips, ${suite.cases.length} registered cases`,
    );
  }
} finally {
  await rm(evidenceRoot, { recursive: true, force: true });
}
