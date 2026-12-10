#!/usr/bin/env node
// Final P1-P7 collaboration gate. Every required suite must exist and pass
// before the optional real P8 acceptance entrypoint can run.
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const DEFAULT_SUITE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_REAL_TIMEOUT_MS = 6 * 60 * 60_000;

if (argv.includes('--help') || argv.includes('-h')) {
  console.log([
    'Usage: node scripts/smoke-collab.mjs [--real]',
    '',
    'Runs the mandatory P1-P7 collaboration suites sequentially.',
    'A missing suite, failed suite, timeout, signal, or nonzero exit fails the gate.',
    '--real runs scripts/e2e-collab.mjs only after every offline suite passes.',
    '',
    'Environment:',
    '  RELAY_COLLAB_SUITE_TIMEOUT_MS  Per-suite timeout (default 30 minutes).',
    '  RELAY_COLLAB_REAL_TIMEOUT_MS   Real acceptance timeout (default 6 hours).',
  ].join('\n'));
  process.exit(0);
}

const unsupported = argv.filter((arg) => arg !== '--real');
if (unsupported.length > 0) {
  console.error(`Unknown argument(s): ${unsupported.join(', ')}`);
  console.error('Run node scripts/smoke-collab.mjs --help for usage.');
  process.exit(2);
}

const parseTimeout = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) {
    console.error(`${name} must be a positive number of milliseconds.`);
    process.exit(2);
  }
  return Math.trunc(value);
};

const suiteTimeoutMs = parseTimeout(
  'RELAY_COLLAB_SUITE_TIMEOUT_MS',
  DEFAULT_SUITE_TIMEOUT_MS,
);
const realTimeoutMs = parseTimeout(
  'RELAY_COLLAB_REAL_TIMEOUT_MS',
  DEFAULT_REAL_TIMEOUT_MS,
);

const requiredSuites = [
  ['P1 contract', 'scripts/smoke-collab-contract.mjs'],
  ['P2 coordinator', 'scripts/smoke-collab-coordinator.mjs'],
  ['P3 scheduler', 'scripts/smoke-collab-scheduler.mjs'],
  ['P4 adapters', 'scripts/smoke-collab-adapters.mjs'],
  ['P5 boundaries', 'scripts/smoke-collab-boundaries.mjs'],
  ['P7 security', 'scripts/smoke-collab-security.mjs'],
  ['P6 finalize', 'scripts/smoke-collab-finalize.mjs'],
  ['runtime ABI', 'scripts/smoke-collab-runtime.mjs'],
  ['host boundary', 'scripts/smoke-collab-host.mjs'],
  ['official Codex App Server', 'scripts/smoke-collab-codex-app-server.mjs'],
  ['official Claude permission host', 'scripts/smoke-collab-claude-host.mjs'],
  ['official Kimi ACP', 'scripts/smoke-collab-kimi-acp.mjs'],
  ['official Kimi ACP stdio', 'scripts/smoke-collab-kimi-acp-stdio.mjs'],
];

const suitePaths = requiredSuites.map(([, suite]) => suite);
if (new Set(suitePaths).size !== suitePaths.length) {
  console.error('Internal error: a collaboration suite was listed more than once.');
  process.exit(1);
}

const missing = requiredSuites.filter(([, relativePath]) => {
  const absolutePath = path.join(ROOT, relativePath);
  try {
    return !existsSync(absolutePath) || !statSync(absolutePath).isFile();
  } catch {
    return true;
  }
});

if (missing.length > 0) {
  console.error('Collaboration gate is incomplete. Missing required suite(s):');
  for (const [label, relativePath] of missing) {
    console.error(`- ${label}: ${relativePath}`);
  }
  console.error('The P1-P7 gate fails closed until every required suite is present.');
  process.exit(1);
}

const childEnv = { ...process.env };
// Relay itself may be launched by node --test. Each child must start as an
// independent test runner instead of inheriting the parent test file context.
delete childEnv.NODE_TEST_CONTEXT;

const signalProcessGroup = (child, signal) => {
  if (process.platform === 'win32') {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') child.kill(signal);
  }
};

const runChild = (label, command, args, { timeoutMs }) => new Promise((resolve) => {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: childEnv,
    detached: process.platform !== 'win32',
    stdio: 'inherit',
  });
  let settled = false;
  let timedOut = false;
  let forceKillTimer = null;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    clearTimeout(forceKillTimer);
    resolve(result);
  };
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    console.error(`\n${label} timed out after ${timeoutMs}ms; terminating its process group.`);
    signalProcessGroup(child, 'SIGTERM');
    forceKillTimer = setTimeout(() => {
      signalProcessGroup(child, 'SIGKILL');
    }, 2_000);
  }, timeoutMs);
  child.on('error', (error) => finish({
    ok: false,
    code: 1,
    signal: null,
    timedOut,
    error,
  }));
  child.on('close', (code, signal) => finish({
    ok: code === 0 && signal === null && !timedOut,
    code,
    signal,
    timedOut,
  }));
});

const runNodeTest = async (label, relativePath) => {
  console.log(`\n== ${label}: ${relativePath} ==`);
  const result = await runChild(
    label,
    process.execPath,
    ['--test', relativePath],
    { timeoutMs: suiteTimeoutMs },
  );
  if (!result.ok) {
    const reason = result.error
      ? result.error.message
      : result.timedOut
        ? 'timeout'
        : result.signal
          ? `terminated by ${result.signal}`
          : `exit code ${result.code ?? 1}`;
    console.error(`${relativePath}: FAILED (${reason})`);
    return false;
  }
  return true;
};

let offlineFailed = false;
for (const [label, suite] of requiredSuites) {
  if (!await runNodeTest(label, suite)) {
    offlineFailed = true;
    break;
  }
}

if (offlineFailed) {
  console.error('\nCollaboration P1-P7 gate failed. Real acceptance was not started.');
  process.exit(1);
}

console.log('\nCollaboration P1-P7 offline gate passed.');

if (!argv.includes('--real')) {
  process.exit(0);
}

const e2ePath = path.join(ROOT, 'scripts', 'e2e-collab.mjs');
if (!existsSync(e2ePath) || !statSync(e2ePath).isFile()) {
  console.error('--real requested, but scripts/e2e-collab.mjs is missing.');
  process.exit(1);
}

const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-p8-'));
const reportPath = path.join(acceptanceRoot, 'report.json');
childEnv.RELAY_COLLAB_OFFLINE_ACCEPTED = '1';
try {
  console.log(`\n== P8 real acceptance ==\nAcceptance root: ${acceptanceRoot}`);
  const result = await runChild(
    'P8 real acceptance',
    process.execPath,
    [
      'scripts/e2e-collab.mjs',
      '--real',
      '--acceptance-root',
      acceptanceRoot,
      '--report',
      reportPath,
    ],
    { timeoutMs: realTimeoutMs },
  );
  if (!result.ok) {
    const reason = result.error
      ? result.error.message
      : result.timedOut
        ? 'timeout'
        : result.signal
          ? `terminated by ${result.signal}`
          : `exit code ${result.code ?? 1}`;
    console.error(`P8 real acceptance failed (${reason}).`);
    console.error(`Local report: ${reportPath}`);
    process.exitCode = 1;
  } else {
    console.log(`\nP8 real acceptance passed.\nLocal report: ${reportPath}`);
  }
} finally {
  delete childEnv.RELAY_COLLAB_OFFLINE_ACCEPTED;
  console.log(`Acceptance artifacts retained for review: ${acceptanceRoot}`);
}
