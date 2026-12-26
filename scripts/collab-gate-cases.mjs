#!/usr/bin/env node
// Regenerates the static collaboration case inventory from a full observed run.
// The offline gate stays the check: it fails a suite that executes an
// unregistered case or skips a registered one.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CASE_MANIFEST_RELATIVE_PATH,
  NODE_TEST_RUNNER_CONTRACT,
  NODE_TEST_RUNNER_RELATIVE_PATH,
  mergeObservedCaseInventory,
} from './collab-gate-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const runNode = (args, cwd) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, RELAY_COLLAB_CASE_TIMEOUT_MS: '180000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.once('error', reject);
  child.once('exit', (code, signal) => {
    resolve({ code, signal, stdout, stderr });
  });
});

const runSuite = (suitePath, evidencePath) => runNode(
  [path.join(ROOT, NODE_TEST_RUNNER_RELATIVE_PATH), '--suite', suitePath, '--output', evidencePath],
  ROOT,
);

// The inventory records which cases exist, not which pass: a suite whose run
// failed but whose evidence is structurally complete (every enqueued case
// reached a terminal event) still yields a trustworthy case set. Only missing
// or incomplete evidence can hide cases, so that alone blocks the write.
const observedCasesAreComplete = (evidence) => (
  evidence?.contract === NODE_TEST_RUNNER_CONTRACT
  && Array.isArray(evidence.enqueued)
  && Array.isArray(evidence.missingTerminal)
  && evidence.missingTerminal.length === 0
  && Array.isArray(evidence.cases)
  && evidence.cases.length > 0
);

export const regenerateCaseInventory = async ({
  root = ROOT,
  plan = null,
  run = runSuite,
  log = () => {},
} = {}) => {
  const gatePlan = plan || JSON.parse((await runNode(['scripts/smoke-collab.mjs', '--plan'], root)).stdout);
  const evidenceRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-case-inventory-'));
  const observed = new Map();
  const failedSuites = [];
  const incompleteSuites = [];
  try {
    for (const suite of gatePlan.requiredSuites) {
      const evidencePath = path.join(evidenceRoot, `${path.basename(suite.path, '.mjs')}.json`);
      const result = await run(suite.path, evidencePath);
      let evidence = null;
      try {
        evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
      } catch {
        evidence = null;
      }
      const cases = observedCasesAreComplete(evidence)
        ? [...new Set(evidence.cases.map((item) => item.caseId))].sort()
        : [];
      const outcome = result.code !== 0 || result.signal ? `failed (exit=${result.code}${result.signal ? `, signal=${result.signal}` : ''})` : 'passed';
      log(`${suite.path}: ${cases.length} cases, ${outcome}`);
      if (cases.length === 0) incompleteSuites.push(suite.path);
      else {
        observed.set(suite.path, cases);
        if (result.code !== 0 || result.signal) failedSuites.push(suite.path);
      }
    }
  } finally {
    await rm(evidenceRoot, { recursive: true, force: true });
  }
  if (incompleteSuites.length > 0) {
    return { ok: false, failedSuites, incompleteSuites, observed };
  }
  const manifestPath = path.join(root, CASE_MANIFEST_RELATIVE_PATH);
  const inventory = JSON.parse(await readFile(manifestPath, 'utf8'));
  const merged = mergeObservedCaseInventory(inventory, observed);
  await writeFile(manifestPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return { ok: true, failedSuites, incompleteSuites, observed };
};

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;

if (isMain) {
  if (!process.argv.includes('--write')) {
    console.error('usage: node scripts/collab-gate-cases.mjs --write');
    process.exitCode = 2;
  } else {
    regenerateCaseInventory({ log: (line) => console.log(line) })
      .then((result) => {
        if (!result.ok) {
          console.error(`suite evidence incomplete; inventory unchanged: ${result.incompleteSuites.join(', ')}`);
          process.exitCode = 1;
          return;
        }
        if (result.failedSuites.length > 0) {
          console.error(`suites failed but reported complete case evidence: ${result.failedSuites.join(', ')}`);
        }
      })
      .catch((error) => {
        console.error(error?.message || error);
        process.exitCode = 1;
      });
  }
}
