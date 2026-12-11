#!/usr/bin/env node
// Final P1-P7 collaboration gate. Every required suite must exist and pass
// before the optional real P8 acceptance entrypoint can run.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const DEFAULT_SUITE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_REAL_TIMEOUT_MS = 6 * 60 * 60_000;
const requiredSuites = [
  ['P1 contract', 'scripts/smoke-collab-contract.mjs'],
  ['P2 coordinator', 'scripts/smoke-collab-coordinator.mjs'],
  ['P3 scheduler', 'scripts/smoke-collab-scheduler.mjs'],
  ['managed initiator', 'scripts/smoke-collab-managed-initiator.mjs'],
  ['P4 adapters', 'scripts/smoke-collab-adapters.mjs'],
  ['P5 boundaries', 'scripts/smoke-collab-boundaries.mjs'],
  ['P6 finalize', 'scripts/smoke-collab-finalize.mjs'],
  ['P7 security', 'scripts/smoke-collab-security.mjs'],
  ['P7 aggregator', 'scripts/smoke-collab-gate.mjs'],
  ['runtime ABI', 'scripts/smoke-collab-runtime.mjs'],
  ['host boundary', 'scripts/smoke-collab-host.mjs'],
  ['official Codex App Server', 'scripts/smoke-collab-codex-app-server.mjs'],
  ['official Claude permission host', 'scripts/smoke-collab-claude-host.mjs'],
  ['official Kimi ACP', 'scripts/smoke-collab-kimi-acp.mjs'],
  ['official Kimi ACP stdio', 'scripts/smoke-collab-kimi-acp-stdio.mjs'],
];

if (argv.includes('--help') || argv.includes('-h')) {
  console.log([
    'Usage:',
    '  node scripts/smoke-collab.mjs [--plan|--self-test]',
    '  node scripts/smoke-collab.mjs --real --profiles <file>',
    '',
    'Runs the mandatory P1-P7 collaboration suites sequentially.',
    'A missing suite, failed suite, timeout, signal, or nonzero exit fails the gate.',
    '--plan prints the strict suite manifest without starting child processes.',
    '--self-test checks the gate contract without starting child processes.',
    '--real runs scripts/e2e-collab.mjs only after every offline suite passes.',
    '--profiles supplies the private provider profile required by --real.',
    '',
    'Environment:',
    '  RELAY_COLLAB_SUITE_TIMEOUT_MS  Per-suite timeout (default 30 minutes).',
    '  RELAY_COLLAB_REAL_TIMEOUT_MS   Real acceptance timeout (default 6 hours).',
  ].join('\n'));
  process.exit(0);
}

const supported = new Set(['--plan', '--self-test', '--real']);
const unsupported = [];
let profilesPath = null;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (supported.has(arg)) continue;
  if (arg === '--profiles') {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      console.error('--profiles requires a value');
      process.exit(2);
    }
    if (profilesPath !== null) {
      console.error('--profiles may only be specified once');
      process.exit(2);
    }
    profilesPath = value;
    index += 1;
    continue;
  }
  unsupported.push(arg);
}
if (unsupported.length > 0) {
  console.error(`Unknown argument(s): ${unsupported.join(', ')}`);
  console.error('Run node scripts/smoke-collab.mjs --help for usage.');
  process.exit(2);
}

const suiteManifest = requiredSuites.map(([label, relativePath]) => ({
  label,
  path: relativePath,
}));

const planOutput = () => ({
  schemaVersion: 1,
  mode: 'plan',
  providerRunsStarted: false,
  childProcessesStarted: false,
  realRequiresFlag: '--real',
  profilesProvided: profilesPath !== null,
  requiredSuites: suiteManifest,
});

if (argv.includes('--plan')) {
  console.log(JSON.stringify(planOutput(), null, 2));
  process.exit(0);
}

if (argv.includes('--self-test') && argv.includes('--real')) {
  console.error('--self-test cannot be combined with --real');
  process.exit(2);
}
if (argv.includes('--real') && profilesPath === null) {
  console.error('--real requires --profiles <file>.');
  process.exit(2);
}

const inspectSuiteManifest = (
  suites,
  {
    fileExists = (relativePath) => {
      try {
        const absolutePath = path.join(ROOT, relativePath);
        return existsSync(absolutePath) && statSync(absolutePath).isFile();
      } catch {
        return false;
      }
    },
  } = {},
) => {
  const paths = suites.map(([, relativePath]) => relativePath);
  const duplicates = [...new Set(
    paths.filter((relativePath, index) => paths.indexOf(relativePath) !== index),
  )];
  const missing = suites.filter(([, relativePath]) => !fileExists(relativePath));
  return {
    ok: duplicates.length === 0 && missing.length === 0,
    duplicates,
    missing,
  };
};

const runGateSelfTest = () => {
  const missingFixture = inspectSuiteManifest(requiredSuites, {
    fileExists: () => false,
  });
  const duplicateFixture = inspectSuiteManifest([
    ...requiredSuites,
    requiredSuites[0],
  ], {
    fileExists: () => true,
  });
  const kimiStdioRequired = requiredSuites.some(([, relativePath]) => (
    relativePath === 'scripts/smoke-collab-kimi-acp-stdio.mjs'
  ));
  if (
    !kimiStdioRequired
    || missingFixture.ok !== false
    || missingFixture.missing.length !== requiredSuites.length
    || duplicateFixture.ok !== false
    || duplicateFixture.duplicates.length !== 1
  ) {
    throw new Error('strict collaboration gate self-test failed');
  }
  return {
    status: 'passed',
    providerRunsStarted: false,
    childProcessesStarted: false,
    missingSuiteFailureClosed: missingFixture.ok === false,
    duplicateSuiteFailureClosed: duplicateFixture.ok === false,
    offlineEvidenceContract: 'relay-collab-offline-gate-v2',
    gateNonceBinding: true,
    requiredSuites: suiteManifest,
  };
};

if (argv.includes('--self-test')) {
  console.log(JSON.stringify(runGateSelfTest(), null, 2));
  process.exit(0);
}

const nodeTestMode = Boolean(process.env.NODE_TEST_CONTEXT);
if (nodeTestMode) {
  if (argv.length > 0) {
    console.error('NODE_TEST_CONTEXT mode accepts no business arguments.');
    process.exit(2);
  }
  const { default: test } = await import('node:test');
  test('gate_plan_is_inert', () => {
    const planned = planOutput();
    if (
      planned.childProcessesStarted !== false
      || planned.providerRunsStarted !== false
      || !planned.requiredSuites.some(({ label }) => label === 'official Kimi ACP stdio')
    ) {
      throw new Error('gate plan is not inert or is missing required suites');
    }
  });
  test('gate_missing_suites_fail_closed', () => {
    const result = inspectSuiteManifest(requiredSuites, {
      fileExists: () => false,
    });
    if (result.ok !== false || result.missing.length !== requiredSuites.length) {
      throw new Error('gate did not fail closed for missing suites');
    }
  });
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

const readiness = inspectSuiteManifest(requiredSuites);
if (!nodeTestMode && readiness.duplicates.length > 0) {
  console.error('Internal error: a collaboration suite was listed more than once.');
  process.exit(1);
}

if (!nodeTestMode && readiness.missing.length > 0) {
  console.error('Collaboration gate is incomplete. Missing required suite(s):');
  for (const [label, relativePath] of readiness.missing) {
    console.error(`- ${label}: ${relativePath}`);
  }
  console.error('The P1-P7 gate fails closed until every required suite is present.');
  process.exit(1);
}

const childEnv = { ...process.env };
// Relay itself may be launched by node --test. Each child must start as an
// independent test runner instead of inheriting the parent test file context.
delete childEnv.NODE_TEST_CONTEXT;
delete childEnv.RELAY_COLLAB_OFFLINE_ACCEPTED;
delete childEnv.RELAY_COLLAB_OFFLINE_EVIDENCE;
delete childEnv.RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT;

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
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let settled = false;
  let timedOut = false;
  let forceKillTimer = null;
  let outputBytes = 0;
  const outputHash = createHash('sha256');
  const forwardOutput = (stream, chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    outputBytes += buffer.length;
    outputHash.update(stream);
    outputHash.update('\0');
    outputHash.update(buffer);
    (stream === 'stdout' ? process.stdout : process.stderr).write(buffer);
  };
  child.stdout.on('data', (chunk) => forwardOutput('stdout', chunk));
  child.stderr.on('data', (chunk) => forwardOutput('stderr', chunk));
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    clearTimeout(forceKillTimer);
    resolve({
      ...result,
      output: {
        sha256: outputHash.digest('hex'),
        bytes: outputBytes,
      },
    });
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
  const startedAt = new Date().toISOString();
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
    return {
      ...result,
      label,
      path: relativePath,
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      failure: reason,
    };
  }
  return {
    ...result,
    label,
    path: relativePath,
    status: 'passed',
    startedAt,
    finishedAt: new Date().toISOString(),
  };
};

const sha256Value = (value) => createHash('sha256')
  .update(Buffer.isBuffer(value) ? value : String(value))
  .digest('hex');

const buildOfflineEvidence = async (
  suiteResults,
  { gateNonce, gateStartedAt },
) => {
  const sourceRoot = realpathSync(ROOT);
  const sourceHead = execFileSync(
    'git',
    ['-C', ROOT, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' },
  ).trim();
  const suites = [];
  for (const result of suiteResults) {
    const fileBytes = await readFile(path.join(ROOT, result.path));
    suites.push({
      label: result.label,
      path: result.path,
      status: result.status,
      fileSha256: sha256Value(fileBytes),
      outputSha256: result.output.sha256,
      outputBytes: result.output.bytes,
      result: {
        exitCode: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
      },
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      durationMs: Math.max(
        0,
        Date.parse(result.finishedAt) - Date.parse(result.startedAt),
      ),
    });
  }
  const generatedAt = new Date().toISOString();
  const suiteManifestDigest = sha256Value(JSON.stringify(suites.map((suite) => ({
    path: suite.path,
    label: suite.label,
    fileSha256: suite.fileSha256,
  }))));
  return {
    schemaVersion: 2,
    contract: 'relay-collab-offline-gate-v2',
    gateRunId: randomUUID(),
    gateNonce,
    gateStartedAt,
    generatedAt,
    sourceRoot,
    sourceHead,
    status: 'passed',
    providerRunsStarted: false,
    realAcceptanceStarted: false,
    summary: {
      suites: suites.length,
      passed: suites.filter((suite) => suite.status === 'passed').length,
      failed: suites.filter((suite) => suite.status !== 'passed').length,
    },
    suiteManifestDigest,
    suites,
  };
};

const writeOfflineEvidence = async (target, evidence) => {
  await writeFile(
    target,
    `${JSON.stringify(evidence, null, 2)}\n`,
    { mode: 0o600 },
  );
  await chmod(target, 0o600);
};

if (!nodeTestMode) {
  const requestedGateNonce = String(process.env.RELAY_COLLAB_OFFLINE_NONCE || '').trim();
  if (requestedGateNonce && !/^[a-f0-9]{32,128}$/i.test(requestedGateNonce)) {
    console.error('RELAY_COLLAB_OFFLINE_NONCE must be 32-128 hexadecimal characters.');
    process.exit(2);
  }
  const gateNonce = requestedGateNonce || randomBytes(32).toString('hex');
  const gateStartedAt = new Date().toISOString();
  const suiteResults = [];
  let offlineFailed = false;
  for (const [label, suite] of requiredSuites) {
    const result = await runNodeTest(label, suite);
    suiteResults.push(result);
    if (!result.ok) {
      offlineFailed = true;
      break;
    }
  }

  if (offlineFailed) {
    console.error('\nCollaboration P1-P7 gate failed. Real acceptance was not started.');
    process.exit(1);
  }

  console.log('\nCollaboration P1-P7 offline gate passed.');
  const offlineEvidence = await buildOfflineEvidence(suiteResults, {
    gateNonce,
    gateStartedAt,
  });
  const requestedEvidencePath = process.env.RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT;
  if (requestedEvidencePath) {
    await writeOfflineEvidence(path.resolve(requestedEvidencePath), offlineEvidence);
  }

  if (!argv.includes('--real')) {
    process.exit(0);
  }

  const e2ePath = path.join(ROOT, 'scripts', 'e2e-collab.mjs');
  if (!existsSync(e2ePath) || !statSync(e2ePath).isFile()) {
    console.error('--real requested, but scripts/e2e-collab.mjs is missing.');
    process.exit(1);
  }

  const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-p8-'));
  const offlineEvidencePath = path.join(acceptanceRoot, 'p7-gate-evidence.json');
  const reportPath = path.join(acceptanceRoot, 'report.json');
  await writeOfflineEvidence(offlineEvidencePath, offlineEvidence);
  childEnv.RELAY_COLLAB_OFFLINE_EVIDENCE = offlineEvidencePath;
  childEnv.RELAY_COLLAB_OFFLINE_NONCE = offlineEvidence.gateNonce;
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
        '--profiles',
        profilesPath,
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
    delete childEnv.RELAY_COLLAB_OFFLINE_EVIDENCE;
    delete childEnv.RELAY_COLLAB_OFFLINE_NONCE;
    console.log(`Acceptance artifacts retained for review: ${acceptanceRoot}`);
  }
}
