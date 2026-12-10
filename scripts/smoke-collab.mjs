#!/usr/bin/env node
// Stageable offline collaboration entrypoint. Suites run sequentially so a
// failure identifies the exact P-phase before later tests can alter shared
// process or filesystem state. Missing integration suites make the result
// explicitly partial; real harness runs require an explicit --real.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const childEnv = { ...process.env };
// Relay runs this entrypoint with node --test. Each suite needs its own
// test runner so the parent test context does not skip all of its files.
delete childEnv.NODE_TEST_CONTEXT;

if (argv.includes('--help') || argv.includes('-h')) {
  console.log([
    'Usage: node scripts/smoke-collab.mjs [--real]',
    '',
    'Default: run P1-P5 and P7 offline collaboration suites sequentially.',
    'P6 finalize, runtime ABI, and host-boundary suites run automatically when present.',
    'If any final suite is absent, output is a partial stage check, never P1-P7 acceptance.',
    '--real: after offline suites, run scripts/e2e-collab.mjs --real when the P8 suite exists.',
  ].join('\n'));
  process.exit(0);
}

const unsupported = argv.filter((arg) => arg !== '--real');
if (unsupported.length > 0) {
  console.error(`Unknown argument(s): ${unsupported.join(', ')}`);
  console.error('Run node scripts/smoke-collab.mjs --help for usage.');
  process.exit(2);
}

const runNodeTest = (relativePath) => {
  console.log(`\n== ${relativePath} ==`);
  const result = spawnSync(process.execPath, ['--test', relativePath], {
    cwd: ROOT,
    stdio: 'inherit',
    env: childEnv,
  });
  if (result.error) {
    console.error(`${relativePath}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
};

const suites = [
  'scripts/smoke-collab-contract.mjs',
  'scripts/smoke-collab-coordinator.mjs',
  'scripts/smoke-collab-scheduler.mjs',
  'scripts/smoke-collab-adapters.mjs',
  'scripts/smoke-collab-kimi-acp-stdio.mjs',
  'scripts/smoke-collab-boundaries.mjs',
];

let failures = 0;
for (const suite of suites) {
  failures += runNodeTest(suite) === 0 ? 0 : 1;
}

const finalSuites = [
  ['P6 finalize', 'scripts/smoke-collab-finalize.mjs'],
  ['runtime ABI', 'scripts/smoke-collab-runtime.mjs'],
  ['host boundary', 'scripts/smoke-collab-host.mjs'],
];
const missingFinalSuites = [];
for (const [label, suite] of finalSuites) {
  if (existsSync(path.join(ROOT, suite))) {
    failures += runNodeTest(suite) === 0 ? 0 : 1;
  } else {
    missingFinalSuites.push(suite);
    console.log(`\n== ${suite} (skipped for staged branch: ${label} not present) ==`);
  }
}

failures += runNodeTest('scripts/smoke-collab-security.mjs') === 0 ? 0 : 1;

if (argv.includes('--real')) {
  const realSuite = path.join(ROOT, 'scripts', 'e2e-collab.mjs');
  if (!existsSync(realSuite)) {
    console.error('\n--real requested, but scripts/e2e-collab.mjs is not present.');
    failures += 1;
  } else {
    console.log('\n== scripts/e2e-collab.mjs --real ==');
    const real = spawnSync(process.execPath, ['scripts/e2e-collab.mjs', '--real'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: childEnv,
    });
    if (real.error) {
      console.error(`scripts/e2e-collab.mjs: ${real.error.message}`);
      failures += 1;
    } else if (real.status !== 0) {
      failures += 1;
    }
  }
}

if (failures > 0) {
  console.error(`\nCollaboration stage checks failed in ${failures} suite(s).`);
  process.exit(1);
}

if (missingFinalSuites.length > 0) {
  console.log([
    '',
    'Staged offline collaboration checks passed.',
    'This is not P1-P7 final acceptance.',
    `Final integration must run and require: ${missingFinalSuites.join(', ')}`,
  ].join('\n'));
} else {
  console.log('\nCollaboration offline integration suites passed. Real harness acceptance still requires --real.');
}
