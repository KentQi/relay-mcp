#!/usr/bin/env node
// Final P1-P7 collaboration gate. Every required suite must exist and pass
// before the optional real P8 acceptance entrypoint can run.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  COLLAB_GATE_SUITES,
  EMPTY_SOURCE_STATUS_DIGEST,
  NODE_TEST_RUNNER_CONTRACT,
  NODE_TEST_RUNNER_RELATIVE_PATH,
  OFFLINE_GATE_CONTRACT,
  SOURCE_BINDING_CONTRACT,
  capabilityStatusesForPlatform,
  createOfflineEvidenceHeader,
  createOfflineExecutionEnvironment,
  createSourceBinding,
  evaluateProcessCleanup,
  evaluateSuiteRun,
  inspectGitSourceBinding,
  isCleanSourceBinding,
  isValidSourceBinding,
  loadCaseInventory,
  offlineGateStatus,
  observeOfflineCanaries,
  processCleanupEvidence,
  strictBlockingCapabilities,
} from './collab-gate-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const DEFAULT_SUITE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_REAL_TIMEOUT_MS = 6 * 60 * 60_000;
const PROCESS_CLEANUP_CONTRACT = 'relay-collab-process-cleanup-v1';
const PROCESS_CLEANUP_GRACE_MS = 250;
const PROCESS_CLEANUP_DEADLINE_MS = 2_000;
const PROCESS_CLEANUP_POLL_MS = 25;
const requiredSuites = COLLAB_GATE_SUITES.map(({ label, path: relativePath }) => (
  [label, relativePath]
));

if (argv.includes('--help') || argv.includes('-h')) {
  console.log([
    'Usage:',
    '  node scripts/smoke-collab.mjs [--plan|--self-test] [--strict]',
    '  node scripts/smoke-collab.mjs --real --profiles <file> [--strict]',
    '',
    'Runs the mandatory P1-P7 collaboration suites sequentially.',
    'A missing suite, failed suite, timeout, signal, nonzero exit, or unclean process cleanup fails the gate.',
    '--plan prints the strict suite manifest without starting child processes.',
    '--self-test checks the gate contract using local test fixtures.',
    '--strict fails when any required collaboration case does not run.',
    'Process-tree reaping is supported on macOS and Linux; Windows is explicitly blocked.',
    'Real acceptance is currently unavailable pending verified execution and network containment.',
    '--real and --profiles are reserved for the gated P8 workflow.',
    '',
    'Environment:',
    '  RELAY_COLLAB_GATE_TIMEOUT_MS   Offline job budget including cleanup (default 30 minutes).',
    '  RELAY_COLLAB_SUITE_TIMEOUT_MS  Per-suite timeout (default 30 minutes).',
    '  RELAY_COLLAB_REAL_TIMEOUT_MS   Real acceptance timeout (default 6 hours).',
  ].join('\n'));
  process.exit(0);
}

const supported = new Set(['--plan', '--self-test', '--strict', '--real']);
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

let caseInventory;
try {
  caseInventory = loadCaseInventory({ root: ROOT });
} catch (error) {
  console.error(error?.message || String(error));
  process.exit(1);
}

const suiteManifest = requiredSuites.map(([label, relativePath]) => ({
  label,
  path: relativePath,
  cases: caseInventory.suites.find((suite) => suite.path === relativePath).cases.length,
}));

const planOutput = () => ({
  schemaVersion: 1,
  mode: 'plan',
  strictRequested: argv.includes('--strict'),
  providerRunsStarted: false,
  childProcessesStarted: false,
  realRequiresFlag: '--real',
  profilesProvided: profilesPath !== null,
  nodeTestModeRunsFullGate: true,
  selfTestUsesIsolatedFixtures: true,
  caseInventory: {
    contract: caseInventory.contract,
    suiteCount: caseInventory.suiteCount,
    caseCount: caseInventory.caseCount,
    manifestDigest: caseInventory.manifestDigest,
    capabilities: caseInventory.capabilities,
  },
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

const processGroupExists = (pid) => {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const signalProcessGroup = (pid, signal) => {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    process.kill(-pid, signal);
    return null;
  } catch (error) {
    return error?.code === 'ESRCH' ? null : error;
  }
};

const wait = (milliseconds) => new Promise((resolve) => {
  setTimeout(resolve, milliseconds);
});

const waitForProcessGroupExit = async (pid, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (processGroupExists(pid) && Date.now() < deadline) {
    await wait(PROCESS_CLEANUP_POLL_MS);
  }
  return processGroupExists(pid) === false;
};

const reapManagedProcessGroup = async (pid, reason) => {
  const base = {
    contract: PROCESS_CLEANUP_CONTRACT,
    platform: process.platform,
    reason,
    pid: Number.isSafeInteger(pid) ? pid : null,
  };
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return {
      ...base,
      supported: true,
      status: 'already_clean',
      residualProcessGroup: false,
      signals: [],
    };
  }
  if (process.platform === 'win32') {
    return {
      ...base,
      supported: false,
      status: 'platform_limitation',
      residualProcessGroup: null,
      signals: [],
      limitation: 'native Windows process-tree termination is not implemented in this runner',
    };
  }
  if (!processGroupExists(pid)) {
    return {
      ...base,
      supported: true,
      status: 'already_clean',
      residualProcessGroup: false,
      signals: [],
    };
  }

  const signals = ['SIGTERM'];
  const signalErrors = [];
  const termError = signalProcessGroup(pid, 'SIGTERM');
  if (termError) signalErrors.push({ signal: 'SIGTERM', code: termError.code || null });
  let clean = await waitForProcessGroupExit(pid, PROCESS_CLEANUP_GRACE_MS);
  if (!clean) {
    signals.push('SIGKILL');
    const killError = signalProcessGroup(pid, 'SIGKILL');
    if (killError) signalErrors.push({ signal: 'SIGKILL', code: killError.code || null });
    clean = await waitForProcessGroupExit(pid, PROCESS_CLEANUP_DEADLINE_MS);
  }
  return {
    ...base,
    supported: true,
    status: clean ? 'reaped' : 'residual',
    residualProcessGroup: !clean,
    signals,
    signalErrors,
  };
};

const reserveTcpPort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen({ host: '127.0.0.1', port: 0 }, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : null;
    server.close((error) => {
      if (error) reject(error);
      else if (!Number.isSafeInteger(port)) reject(new Error('failed to reserve a TCP port'));
      else resolve(port);
    });
  });
});

const tcpPortIsReusable = (port) => new Promise((resolve) => {
  const server = net.createServer();
  server.once('error', () => resolve(false));
  server.listen({ host: '127.0.0.1', port }, () => {
    server.close((error) => resolve(error === undefined));
  });
});

const waitForTcpPortReuse = async (port, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tcpPortIsReusable(port)) return true;
    await wait(PROCESS_CLEANUP_POLL_MS);
  }
  return false;
};

const runFixtureSuite = async (
  mode,
  requiredCases,
  {
    command = process.execPath,
    runnerPath = path.join(ROOT, NODE_TEST_RUNNER_RELATIVE_PATH),
    fixturePath = path.join(
      ROOT,
      'scripts',
      'fixtures',
      'collab',
      'gate-runner-cases.mjs',
    ),
    timeoutMs = 10_000,
    caseTimeoutMs = null,
    environment = {},
  } = {},
) => {
  const root = await mkdtemp(path.join(os.tmpdir(), `relay-gate-${mode}-`));
  const evidencePath = path.join(root, 'evidence.json');
  try {
    const suitePath = path.resolve(fixturePath);
    const relativeSuitePath = path.relative(ROOT, suitePath).replaceAll('\\', '/');
    const offlineEnvironment = await createOfflineExecutionEnvironment(root);
    const env = {
      ...offlineEnvironment.env,
      RELAY_GATE_FIXTURE_MODE: mode,
      ...(caseTimeoutMs
        ? { RELAY_COLLAB_CASE_TIMEOUT_MS: String(caseTimeoutMs) }
        : {}),
      ...environment,
    };
    const execution = await new Promise((resolve) => {
      let timedOut = false;
      let finishing = false;
      let timeoutTimer = null;
      const child = spawn(
        command,
        [runnerPath, '--suite', suitePath, '--output', evidencePath],
        {
          cwd: ROOT,
          detached: process.platform !== 'win32',
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
      const finish = async ({ exitCode = null, signal = null, spawnError = null }) => {
        if (finishing) return;
        finishing = true;
        clearTimeout(timeoutTimer);
        const cleanup = await reapManagedProcessGroup(
          child.pid,
          spawnError ? 'spawn_failure' : timedOut ? 'suite_timeout' : 'child_exit',
        );
        resolve({
          exitCode,
          signal,
          timedOut,
          spawnError,
          cleanup,
          stdout,
          stderr,
        });
      };
      child.on('error', (error) => {
        void finish({ spawnError: error });
      });
      child.on('close', (exitCode, signal) => {
        void finish({ exitCode, signal });
      });
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32') {
          child.kill('SIGKILL');
        } else {
          signalProcessGroup(child.pid, 'SIGKILL');
        }
      }, timeoutMs);
    });
    let evidence = null;
    try {
      evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    } catch {
      // The evaluator reports missing structured evidence.
    }
    const evaluation = execution.spawnError
      ? {
        ok: false,
        code: 'suite_spawn_failed',
        message: `failed to spawn ${relativeSuitePath}: ${execution.spawnError.message}`,
        evidence,
      }
      : evaluateSuiteRun({
        suitePath: relativeSuitePath,
        requiredCases,
        processResult: execution,
        evidence,
      });
    const providerLaunchAttempts = existsSync(offlineEnvironment.providerLaunchPath)
      ? (await readFile(offlineEnvironment.providerLaunchPath, 'utf8'))
        .split(/\r?\n/).filter(Boolean).length
      : 0;
    const result = {
      ...evaluation,
      runnerPath: path.relative(ROOT, runnerPath).replaceAll(path.sep, '/'),
      canaries: mode === 'empty' ? observeOfflineCanaries(offlineEnvironment) : null,
      providerLaunchAttempts,
      environmentPolicy: offlineEnvironment.environmentPolicy,
      temporaryHome: offlineEnvironment.temporaryHome,
      sensitiveEnvironmentInherited: offlineEnvironment.sensitiveEnvironmentInherited,
      cleanup: execution.cleanup,
    };
    await rm(root, { recursive: true, force: true });
    return {
      ...result,
      temporaryRootRemoved: !existsSync(root),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const runProcessCleanupSelfTest = async () => {
  const probeRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-gate-cleanup-'));
  try {
    const processTreeStatus = capabilityStatusesForPlatform(caseInventory)['posix-process-tree'];
    if (!processTreeStatus) {
      throw new Error('posix-process-tree capability is not registered');
    }
    const capabilityEvidence = {
      name: 'posix-process-tree',
      status: processTreeStatus.status,
      reasonCode: processTreeStatus.reasonCode,
      platforms: [...processTreeStatus.platforms],
      positiveCases: [...processTreeStatus.positiveCases],
    };
    const spawnFailure = await runFixtureSuite(
      'spawn-failure',
      [],
      { command: path.join(probeRoot, 'missing-command') },
    );
    const spawnFailureControl = {
      status: (
        spawnFailure.code === 'suite_spawn_failed'
        && spawnFailure.temporaryRootRemoved === true
        && spawnFailure.cleanup?.residualProcessGroup === false
      ) ? 'passed' : 'failed',
      code: spawnFailure.code,
      temporaryRootRemoved: spawnFailure.temporaryRootRemoved,
      cleanupStatus: spawnFailure.cleanup?.status || null,
      residualProcessGroup: spawnFailure.cleanup?.residualProcessGroup ?? null,
    };

    if (process.platform === 'win32') {
      return {
        contract: PROCESS_CLEANUP_CONTRACT,
        platform: process.platform,
        capability: capabilityEvidence,
        descendantReaping: 'blocked',
        policy: {
          status: 'blocked',
          reasonCode: 'unsupported_platform',
          limitation: 'native Windows process-tree reaping is not implemented by this runner',
        },
        timeout: {
          caseName: 'timed_out_suite_reaps_descendants',
          status: 'blocked',
          reasonCode: 'unsupported_platform',
          evidencePresent: false,
          endpointReusable: null,
          residualProcessGroup: null,
        },
        spawnFailure: spawnFailureControl,
      };
    }

    const port = await reserveTcpPort();
    const fixturePath = path.join(probeRoot, 'timeout-descendant.mjs');
    const readyPath = path.join(probeRoot, 'descendant-ready');
    await writeFile(fixturePath, [
      "import { spawn } from 'node:child_process';",
      "import { access } from 'node:fs/promises';",
      "import test from 'node:test';",
      '',
      "const readyPath = process.env.RELAY_DESCENDANT_READY;",
      'const waitForReady = async () => {',
      '  const deadline = Date.now() + 2_000;',
      '  while (Date.now() < deadline) {',
      '    try {',
      '      await access(readyPath);',
      '      return;',
      '    } catch {',
      '      await new Promise((resolve) => setTimeout(resolve, 10));',
      '    }',
      '  }',
      "  throw new Error('descendant did not become ready');",
      '};',
      '',
      "test('timed_out_suite_reaps_descendants', { timeout: 30_000 }, async () => {",
      '  const descendantEnvironment = { ...process.env };',
      '  delete descendantEnvironment.NODE_TEST_CONTEXT;',
      '  const descendantSource = [',
      "    \"const net = require('node:net');\",",
      "    \"const fs = require('node:fs');\",",
      "    \"process.on('SIGTERM', () => {});\",",
      "    \"const server = net.createServer();\",",
      "    \"server.listen({ host: '127.0.0.1', port: Number(process.env.RELAY_DESCENDANT_PORT) }, () => {\",",
      "    \"  fs.writeFileSync(process.env.RELAY_DESCENDANT_READY, 'ready');\",",
      "    '});',",
      "    'setInterval(() => {}, 1000);',",
      "  ].join('\\n');",
      "  spawn(process.execPath, ['-e', descendantSource], {",
      '    env: descendantEnvironment,',
      "    stdio: 'ignore',",
      '  });',
      '  await waitForReady();',
      '  await new Promise(() => {});',
      '});',
      '',
    ].join('\n'), { mode: 0o600 });
    const timeout = await runFixtureSuite(
      'timeout-cleanup',
      ['timed_out_suite_reaps_descendants'],
      {
        fixturePath,
        timeoutMs: 5_000,
        caseTimeoutMs: 1_000,
        environment: {
          RELAY_DESCENDANT_PORT: String(port),
          RELAY_DESCENDANT_READY: readyPath,
        },
      },
    );
    const endpointReusable = await waitForTcpPortReuse(port);
    const failedCase = timeout.evidence?.cases?.find((item) => (
      item.status === 'failed'
    ));
    const timeoutControl = {
      caseName: failedCase?.name || null,
      status: (
        timeout.code === 'suite_exit_nonzero'
        && failedCase?.name === 'timed_out_suite_reaps_descendants'
        && timeout.evidence?.processCleanup?.status === 'parent_reap_required'
        && timeout.cleanup?.status === 'reaped'
        && timeout.cleanup?.residualProcessGroup === false
        && endpointReusable
        && timeout.temporaryRootRemoved === true
      ) ? 'passed' : 'failed',
      evidencePresent: timeout.evidence !== null,
      failureCode: timeout.code,
      cleanupStatus: timeout.cleanup?.status || null,
      endpointReusable,
      residualProcessGroup: timeout.cleanup?.residualProcessGroup ?? null,
      temporaryRootRemoved: timeout.temporaryRootRemoved,
    };
    return {
      contract: PROCESS_CLEANUP_CONTRACT,
      platform: process.platform,
      capability: capabilityEvidence,
      descendantReaping: 'process_group',
      timeout: timeoutControl,
      spawnFailure: spawnFailureControl,
    };
  } finally {
    await rm(probeRoot, { recursive: true, force: true });
  }
};

const realGateArguments = (acceptanceRoot, reportPath, profiles) => [
  'scripts/e2e-collab.mjs',
  '--real',
  '--acceptance-root',
  acceptanceRoot,
  '--report',
  reportPath,
  '--profiles',
  profiles,
];

const checkOfflineDelegation = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-delegation-'));
  try {
    const { env } = await createOfflineExecutionEnvironment(root);
    const [target, ...args] = realGateArguments(root, path.join(root, 'report.json'), 'fixture');
    const inspect = (flag) => JSON.parse(execFileSync(process.execPath, [target, flag], {
      cwd: ROOT, env, encoding: 'utf8', timeout: 30000,
    }));
    const plan = inspect('--plan');
    const checks = inspect('--self-test');
    const nonce = randomBytes(32).toString('hex');
    const mismatchedNonce = randomBytes(32).toString('hex');
    const { validateOfflineGateEvidence } = await import(
      pathToFileURL(path.join(ROOT, 'scripts', 'e2e-collab.mjs')).href
    );
    const probeEvidence = {
      ...createOfflineEvidenceHeader({ gateNonce: nonce }),
      status: 'passed',
      providerRunsStarted: false,
      realAcceptanceStarted: false,
      mode: 'strict',
      gateStartedAt: new Date().toISOString(),
      generatedAt: new Date().toISOString(),
    };
    const nonceAccepted = await validateOfflineGateEvidence(probeEvidence, {
      expectedNonce: nonce,
      now: Date.now(),
    });
    const nonceRejected = await validateOfflineGateEvidence(probeEvidence, {
      expectedNonce: mismatchedNonce,
      now: Date.now(),
    });
    const nonceMismatch = checks.offlineGateControls?.nonceMismatch?.code;
    const preflightNonceMismatch = checks.preflightBindingControls?.nonceMismatch?.code;
    const gateNonceBinding = plan.offlineEvidenceBinding?.gateNonce === true
      && checks.offlineGateControls?.verified?.status === 'verified'
      && nonceMismatch === 'offline_gate_binding_invalid'
      && preflightNonceMismatch === 'offline_gate_binding_invalid'
      && nonceRejected.code === 'offline_gate_binding_invalid'
      && nonceAccepted.code !== 'offline_gate_binding_invalid';
    const realDelegatesToE2e = plan.mode === 'plan'
      && plan.providerRunsStarted === false && checks.providerRunsStarted === false
      && checks.status === 'passed' && plan.offlineEvidenceContract === OFFLINE_GATE_CONTRACT
      && args[0] === plan.realRequiresFlag && args[5] === plan.realRequiresProfiles;
    if (!gateNonceBinding || !realDelegatesToE2e) {
      throw new Error('offline gate and e2e evidence contracts disagree');
    }
    return {
      offlineEvidenceContract: OFFLINE_GATE_CONTRACT,
      gateNonceBinding,
      realDelegatesToE2e,
      gateEvidenceBinding: {
        verified: checks.offlineGateControls?.verified?.status || null,
        nonceMismatch,
        preflightNonceMismatch,
        acceptedCode: nonceAccepted.code,
        rejectedCode: nonceRejected.code,
      },
      delegationControl: {
        target, mode: plan.mode, providerRunsStarted: checks.providerRunsStarted, nonceMismatch,
      },
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const runProductionRunnerSelfTest = async () => {
  const probeRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-production-runner-'));
  try {
    const offlineEnvironment = await createOfflineExecutionEnvironment(probeRoot);
    const fixturePath = path.join(
      ROOT,
      'scripts',
      'fixtures',
      'collab',
      'gate-runner-cases.mjs',
    );
    const relativeFixture = path.relative(ROOT, fixturePath).replaceAll('\\', '/');
    const summarize = (result) => ({
      ok: result.ok,
      failureCode: result.failureCode,
      timeoutMs: result.timeoutMs,
      budgetRemainingMs: result.budgetRemainingMs,
      cleanup: processCleanupEvidence(result.cleanup),
      cleanupEvaluation: result.cleanupEvaluation,
      temporaryRootRemoved: result.temporaryRootRemoved,
    });
    const success = await runNodeTest(
      'production runner success probe',
      relativeFixture,
      offlineEnvironment,
      5_000,
      {
        requiredCases: ['gate_fixture_required_pass'],
        quiet: true,
      },
    );
    const timeout = await runNodeTest(
      'production runner timeout probe',
      relativeFixture,
      offlineEnvironment,
      250,
      {
        requiredCases: ['gate_fixture_required_timeout'],
        environment: { RELAY_GATE_FIXTURE_MODE: 'timeout' },
        quiet: true,
      },
    );
    const missingOutput = await runNodeTest(
      'production runner missing evidence probe',
      relativeFixture,
      offlineEnvironment,
      5_000,
      {
        requiredCases: [],
        runnerPath: path.join(
          ROOT,
          'scripts',
          'fixtures',
          'collab',
          'gate-missing-output-runner.mjs',
        ),
        quiet: true,
      },
    );
    const successAccepted = process.platform === 'win32'
      ? (
        success.failureCode === 'suite_cleanup_platform_limitation'
        && success.cleanup?.status === 'platform_limitation'
      )
      : success.ok === true && success.cleanupEvaluation?.ok === true;
    const timeoutCleanupAccepted = process.platform === 'win32'
      ? timeout.cleanup?.status === 'platform_limitation'
      : timeout.cleanupEvaluation?.ok === true;
    const missingOutputCleanupAccepted = process.platform === 'win32'
      ? missingOutput.cleanup?.status === 'platform_limitation'
      : missingOutput.cleanupEvaluation?.ok === true;
    if (
      !successAccepted
      || timeout.failureCode !== 'suite_timeout'
      || !timeoutCleanupAccepted
      || timeout.temporaryRootRemoved !== true
      || missingOutput.failureCode !== 'structured_evidence_missing'
      || !missingOutputCleanupAccepted
      || missingOutput.temporaryRootRemoved !== true
    ) {
      throw new Error(`production runner self-test failed: ${JSON.stringify({
        success: summarize(success),
        timeout: summarize(timeout),
        missingOutput: summarize(missingOutput),
      })}`);
    }
    return {
      success: summarize(success),
      timeout: {
        ...summarize(timeout),
        cleanupAccepted: timeoutCleanupAccepted,
      },
      missingOutput: {
        ...summarize(missingOutput),
        cleanupAccepted: missingOutputCleanupAccepted,
      },
    };
  } finally {
    await rm(probeRoot, { recursive: true, force: true });
  }
};

const runProductionBudgetSelfTest = async () => {
  const fixturePath = path.join(
    ROOT,
    'scripts',
    'fixtures',
    'collab',
    'gate-runner-cases.mjs',
  );
  const fixture = path.relative(ROOT, fixturePath).replaceAll('\\', '/');
  const casesByPath = new Map([
    [fixture, new Set(['gate_fixture_required_pass'])],
  ]);
  const gateBudgetMs = 10_000;
  const suiteBudgetMs = 60_000;
  const result = await executeOfflineGate({
    gateBudgetMs,
    suiteBudgetMs,
    suites: [
      ['production budget probe one', fixture],
      ['production budget probe two', fixture],
    ],
    casesByPath,
    allowedSkipsByPath: new Map(),
    quiet: true,
    acceptPlatformLimitation: true,
  });
  const suites = (result.evidence?.suites || []).map((suite) => ({
    status: suite.status,
    timeoutMs: suite.timeoutMs,
    budgetRemainingMs: suite.budgetRemainingMs,
  }));
  const cleanupReserveMs = PROCESS_CLEANUP_GRACE_MS + PROCESS_CLEANUP_DEADLINE_MS;
  const status = (
    result.ok === true
    && suites.length === 2
    && suites.every((suite) => (
      suite.status === 'passed'
      && Number.isInteger(suite.timeoutMs)
      && suite.timeoutMs > 0
      && suite.timeoutMs <= suiteBudgetMs
      && suite.timeoutMs <= suite.budgetRemainingMs
    ))
    && suites[0].timeoutMs < suiteBudgetMs
    && suites[1].timeoutMs <= suites[0].timeoutMs
    && suites[0].budgetRemainingMs <= gateBudgetMs - cleanupReserveMs
  ) ? 'passed' : 'failed';
  if (status !== 'passed') {
    throw new Error(`production budget self-test failed: ${JSON.stringify({
      status,
      gateBudgetMs,
      suiteBudgetMs,
      cleanupReserveMs,
      suites,
      result: {
        ok: result.ok,
        exitCode: result.exitCode,
        message: result.message,
      },
    })}`);
  }
  return {
    status,
    gateBudgetMs,
    suiteBudgetMs,
    cleanupReserveMs,
    suites,
  };
};

const runGateSelfTest = async () => {
  const fixtureRoot = realpathSync(ROOT);
  const processCleanup = await runProcessCleanupSelfTest();
  const productionRunner = await runProductionRunnerSelfTest();
  const productionBudget = await runProductionBudgetSelfTest();
  const cleanSource = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '',
  });
  const dirtySource = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: ' M scripts/smoke-collab.mjs\0',
    workspaceStatus: ' M scripts/smoke-collab.mjs\0',
  });
  const untrackedSource = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '?? scripts/extra.mjs\0',
  });
  const ignoredSource = createSourceBinding({
    root: fixtureRoot,
    head: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '!! node_modules/\0',
  });
  const changedSource = createSourceBinding({
    root: fixtureRoot,
    head: 'c'.repeat(40),
    tree: 'b'.repeat(40),
    trackedStatus: '',
    workspaceStatus: '',
  });
  const sourceEvidence = (start, end = start) => ({
    evidence: {
      sourceBinding: {
        contract: SOURCE_BINDING_CONTRACT,
        root: start.root === end.root ? end.root : null,
        start,
        end,
      },
    },
  });
  const sourceEligibility = {
    clean: inspectRealSourceEligibility(sourceEvidence(cleanSource)),
    dirty: inspectRealSourceEligibility(sourceEvidence(dirtySource)),
    untracked: inspectRealSourceEligibility(sourceEvidence(untrackedSource)),
    ignored: inspectRealSourceEligibility(sourceEvidence(ignoredSource)),
    changed: inspectRealSourceEligibility(sourceEvidence(cleanSource, changedSource)),
    invalid: inspectRealSourceEligibility({ evidence: { sourceBinding: null } }),
  };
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
  const controlEvidence = {
    empty: await runFixtureSuite(
      'empty',
      ['gate_fixture_required_pass'],
    ),
    skipped: await runFixtureSuite(
      'skipped',
      ['gate_fixture_required_pass', 'gate_fixture_required_skip'],
    ),
    duplicate: await runFixtureSuite(
      'duplicate',
      ['gate_fixture_required_pass', 'gate_fixture_duplicate'],
    ),
    timeout: await runFixtureSuite(
      'timeout',
      ['gate_fixture_required_timeout'],
      { timeoutMs: 250 },
    ),
    caseTimeout: await runFixtureSuite(
      'timeout',
      ['gate_fixture_required_timeout'],
      { timeoutMs: 5_000, caseTimeoutMs: 100 },
    ),
    signal: await runFixtureSuite(
      'signal',
      ['gate_fixture_required_signal'],
    ),
    missingOutput: await runFixtureSuite(
      'missing-output',
      ['gate_fixture_required_pass'],
      {
        runnerPath: path.join(
          ROOT,
          'scripts',
          'fixtures',
          'collab',
          'gate-missing-output-runner.mjs',
        ),
      },
    ),
  };
  const controlCodes = {
    empty: 'case_set_empty',
    skipped: 'case_skipped',
    duplicate: 'duplicate_case',
    timeout: 'suite_timeout',
    caseTimeout: 'suite_exit_nonzero',
    // Windows has no POSIX signal exit metadata; an abruptly terminated
    // fixture surfaces as a nonzero suite exit instead.
    signal: process.platform === 'win32' ? 'suite_exit_nonzero' : 'suite_signal',
    missingOutput: 'structured_evidence_missing',
  };
  const productionNegativeEvidence = [
    'empty',
    'skipped',
    'duplicate',
    'timeout',
    'caseTimeout',
    'signal',
  ];
  const runnerIntegrity = {
    contract: NODE_TEST_RUNNER_CONTRACT,
    path: NODE_TEST_RUNNER_RELATIVE_PATH,
    mandatory: true,
    negativeEvidence: Object.fromEntries([
      ...productionNegativeEvidence,
      'missingOutput',
    ].map((name) => [
      name,
      {
        path: 'scripts/fixtures/collab/gate-runner-cases.mjs',
        runnerPath: controlEvidence[name].runnerPath,
        status: controlEvidence[name].ok ? 'accepted' : 'rejected',
        code: controlEvidence[name].code,
        ...(name === 'caseTimeout' ? {
          cases: controlEvidence[name].evidence?.cases?.map(({ name, status }) => ({ name, status })),
        } : {}),
      },
    ])),
  };
  const cleanupPolicyResult = (cleanup) => {
    const evaluation = evaluateProcessCleanup({
      suitePath: 'scripts/fixtures/collab/gate-runner-cases.mjs',
      cleanup,
    });
    return {
      status: evaluation.ok ? 'accepted' : 'rejected',
      code: evaluation.code,
    };
  };
  const cleanupPolicyControls = {
    reaped: cleanupPolicyResult({
      status: 'reaped',
      residualProcessGroup: false,
    }),
    alreadyClean: cleanupPolicyResult({
      status: 'already_clean',
      residualProcessGroup: false,
    }),
    residual: cleanupPolicyResult({
      status: 'residual',
      residualProcessGroup: true,
    }),
    platformLimitation: cleanupPolicyResult({
      status: 'platform_limitation',
      residualProcessGroup: null,
    }),
    unknown: cleanupPolicyResult({
      status: 'future_status',
      residualProcessGroup: false,
    }),
  };
  if (
    !kimiStdioRequired
    || missingFixture.ok !== false
    || missingFixture.missing.length !== requiredSuites.length
    || duplicateFixture.ok !== false
    || duplicateFixture.duplicates.length !== 1
    || Object.entries(controlCodes).some(([name, code]) => (
      controlEvidence[name].code !== code
    ))
    || controlEvidence.caseTimeout.evidence?.cases?.find((item) => item.status === 'failed')?.name
      !== 'gate_fixture_required_timeout'
    || !/timed out|timeout/i.test(
      controlEvidence.caseTimeout.evidence?.cases?.find((item) => item.status === 'failed')?.failureMessage || '',
    )
    || sourceEligibility.clean !== null
    || sourceEligibility.dirty?.code !== 'offline_gate_source_dirty'
    || sourceEligibility.untracked?.code !== 'offline_gate_source_dirty'
    || sourceEligibility.ignored?.code !== 'offline_gate_source_dirty'
    || sourceEligibility.changed?.code !== 'offline_gate_source_changed'
    || sourceEligibility.invalid?.code !== 'offline_gate_source_binding_invalid'
    || cleanupPolicyControls.reaped.status !== 'accepted'
    || cleanupPolicyControls.alreadyClean.status !== 'accepted'
    || cleanupPolicyControls.residual.code !== 'suite_cleanup_residual'
    || cleanupPolicyControls.platformLimitation.code !== 'suite_cleanup_platform_limitation'
    || cleanupPolicyControls.unknown.code !== 'suite_cleanup_unverified'
    || Object.values(controlEvidence).some(({ providerLaunchAttempts }) => (
      providerLaunchAttempts > 0
    ))
    || processCleanup.spawnFailure.status !== 'passed'
    || processCleanup.capability?.name !== 'posix-process-tree'
    || (
      process.platform === 'win32'
        ? (
          processCleanup.capability.status !== 'blocked'
          || processCleanup.capability.reasonCode !== 'unsupported_platform'
          || processCleanup.descendantReaping !== 'blocked'
          || processCleanup.timeout.status !== 'blocked'
        )
        : (
          processCleanup.capability.status !== 'ready'
          || processCleanup.capability.reasonCode !== null
          || processCleanup.descendantReaping !== 'process_group'
          || processCleanup.timeout.status !== 'passed'
        )
    )
    || productionNegativeEvidence.some((name) => (
      controlEvidence[name].runnerPath !== NODE_TEST_RUNNER_RELATIVE_PATH
      || controlEvidence[name].ok !== false
    ))
  ) {
    throw new Error(
      `strict collaboration gate self-test failed: ${JSON.stringify(
        {
          controls: Object.fromEntries(Object.entries(controlEvidence).map(([name, result]) => [
            name,
            {
              code: result.code,
              providerLaunchAttempts: result.providerLaunchAttempts,
            },
          ])),
          cleanupPolicyControls,
          processCleanup,
        },
      )}`,
    );
  }
  return {
    status: 'passed',
    providerRunsStarted: false,
    childProcessesStarted: true,
    businessProcessesStarted: false,
    missingSuiteFailureClosed: missingFixture.ok === false,
    duplicateSuiteFailureClosed: duplicateFixture.ok === false,
    ...await checkOfflineDelegation(),
    productionRunner,
    productionBudget,
    processCleanup,
    cleanupPolicyControls,
    offlineCleanupEvidence: {
      reaped: processCleanupEvidence({
        status: 'reaped',
        residualProcessGroup: false,
      }),
      platformLimitation: processCleanupEvidence({
        status: 'platform_limitation',
        residualProcessGroup: null,
      }),
    },
    runnerIntegrity,
    fixtureProcessesStarted: Object.keys(controlEvidence).length
      + (processCleanup.timeout.status === 'passed' ? 1 : 0),
    controls: {
      empty: {
        status: 'rejected',
        code: controlEvidence.empty.code,
      },
      skipped: {
        status: 'rejected',
        code: controlEvidence.skipped.code,
      },
      missingSuite: {
        status: 'rejected',
        code: 'suite_manifest_missing',
      },
      duplicateCase: {
        status: 'rejected',
        code: controlEvidence.duplicate.code,
      },
      timeout: {
        status: 'rejected',
        code: controlEvidence.timeout.code,
      },
      signal: {
        status: 'rejected',
        code: controlEvidence.signal.code,
      },
      missingOutput: {
        status: 'rejected',
        code: controlEvidence.missingOutput.code,
      },
    },
    sourceBindingControls: {
      clean: {
        status: 'allowed',
        code: null,
      },
      dirty: {
        status: 'blocked',
        code: sourceEligibility.dirty?.code || null,
      },
      untracked: {
        status: 'blocked',
        code: sourceEligibility.untracked?.code || null,
      },
      ignored: {
        status: 'blocked',
        code: sourceEligibility.ignored?.code || null,
      },
      changed: {
        status: 'blocked',
        code: sourceEligibility.changed?.code || null,
      },
      invalid: {
        status: 'blocked',
        code: sourceEligibility.invalid?.code || null,
      },
    },
    externalLaunchAccounting: {
      fixtureRunnerLaunches: Object.keys(controlEvidence).length
        + (processCleanup.timeout.status === 'passed' ? 1 : 0),
      canaries: controlEvidence.empty.canaries,
      providerCommandsIntercepted: controlEvidence.empty.canaries.path.length,
      providerLaunchAttempts: Object.values(controlEvidence)
        .reduce((total, result) => total + result.providerLaunchAttempts, 0),
      environmentPolicy: 'explicit-allowlist-v1',
      temporaryHome: Object.values(controlEvidence).every(({ temporaryHome }) => temporaryHome),
      sensitiveEnvironmentInherited: Object.values(controlEvidence).some(({
        sensitiveEnvironmentInherited,
      }) => sensitiveEnvironmentInherited),
      networkEgress: 'not-enforced',
      arbitraryExternalExecution: 'not-enforced',
      realAcceptanceEligible: false,
    },
    requiredSuites: suiteManifest,
  };
};

const nodeTestMode = Boolean(process.env.NODE_TEST_CONTEXT);
if (nodeTestMode && argv.length > 0) {
  console.error('NODE_TEST_CONTEXT mode accepts no business arguments.');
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

const gateTimeoutMs = parseTimeout('RELAY_COLLAB_GATE_TIMEOUT_MS', 30 * 60_000);
const suiteTimeoutMs = parseTimeout(
  'RELAY_COLLAB_SUITE_TIMEOUT_MS',
  DEFAULT_SUITE_TIMEOUT_MS,
);
const realTimeoutMs = parseTimeout(
  'RELAY_COLLAB_REAL_TIMEOUT_MS',
  DEFAULT_REAL_TIMEOUT_MS,
);

const readiness = inspectSuiteManifest(requiredSuites);
if (readiness.duplicates.length > 0) {
  console.error('Internal error: a collaboration suite was listed more than once.');
  process.exit(1);
}

if (readiness.missing.length > 0) {
  console.error('Collaboration gate is incomplete. Missing required suite(s):');
  for (const [label, relativePath] of readiness.missing) {
    console.error(`- ${label}: ${relativePath}`);
  }
  console.error('The P1-P7 gate fails closed until every required suite is present.');
  process.exit(1);
}

const realChildEnv = { ...process.env };
for (const name of [
  'NODE_TEST_CONTEXT',
  'RELAY_COLLAB_OFFLINE_ACCEPTED',
  'RELAY_COLLAB_OFFLINE_EVIDENCE',
  'RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT',
  'RELAY_COLLAB_OFFLINE_NONCE',
]) {
  delete realChildEnv[name];
}

const runChild = (label, command, args, {
  timeoutMs,
  env = realChildEnv,
  emitOutput = true,
}) => new Promise((resolve) => {
  const child = spawn(command, args, {
    cwd: ROOT,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let settled = false;
  let finishing = false;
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
    if (emitOutput) {
      (stream === 'stdout' ? process.stdout : process.stderr).write(buffer);
    }
  };
  child.stdout?.on('data', (chunk) => forwardOutput('stdout', chunk));
  child.stderr?.on('data', (chunk) => forwardOutput('stderr', chunk));
  const finish = async (result) => {
    if (finishing || settled) return;
    finishing = true;
    clearTimeout(timeoutTimer);
    clearTimeout(forceKillTimer);
    const cleanup = await reapManagedProcessGroup(
      child.pid,
      result.error ? 'spawn_failure' : timedOut ? 'suite_timeout' : 'child_exit',
    );
    settled = true;
    resolve({
      ...result,
      cleanup,
      output: {
        sha256: outputHash.digest('hex'),
        bytes: outputBytes,
      },
    });
  };
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    if (emitOutput) {
      console.error(`\n${label} timed out after ${timeoutMs}ms; terminating its process group.`);
    }
    if (process.platform === 'win32') child.kill('SIGTERM');
    else signalProcessGroup(child.pid, 'SIGTERM');
    forceKillTimer = setTimeout(() => {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else signalProcessGroup(child.pid, 'SIGKILL');
    }, 2_000);
  }, timeoutMs);
  child.on('error', (error) => {
    void finish({
      ok: false,
      code: 1,
      signal: null,
      timedOut,
      error,
    });
  });
  child.on('close', (code, signal) => {
    void finish({
      ok: code === 0 && signal === null && !timedOut,
      code,
      signal,
      timedOut,
    });
  });
});

const suiteCases = new Map(caseInventory.suites.map((suite) => [suite.path, new Set(suite.cases)]));
const capabilityStatuses = capabilityStatusesForPlatform(caseInventory);
const allowedSkipsBySuite = new Map();
for (const capability of Object.values(capabilityStatuses)) {
  if (capability.status === 'ready') continue;
  for (const caseId of capability.positiveCases) {
    const suite = caseInventory.suites.find((item) => item.cases.includes(caseId));
    if (!suite) continue;
    if (!allowedSkipsBySuite.has(suite.path)) allowedSkipsBySuite.set(suite.path, []);
    allowedSkipsBySuite.get(suite.path).push(caseId);
  }
}

const runNodeTest = async (
  label,
  relativePath,
  offlineEnvironment,
  timeoutMs,
  {
    requiredCases = null,
    allowedSkips = null,
    environment = {},
    runnerPath = path.join(ROOT, NODE_TEST_RUNNER_RELATIVE_PATH),
    quiet = false,
    budgetRemainingMs = null,
    acceptPlatformLimitation = false,
  } = {},
) => {
  if (!quiet) console.log(`\n== ${label}: ${relativePath} ==`);
  const startedAt = new Date().toISOString();
  const evidenceRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-suite-evidence-'));
  const evidencePath = path.join(evidenceRoot, 'evidence.json');
  const result = await runChild(
    label,
    process.execPath,
    [runnerPath, '--suite', relativePath, '--output', evidencePath],
    {
      timeoutMs,
      env: {
        ...offlineEnvironment.env,
        ...environment,
      },
      emitOutput: !quiet,
    },
  );
  let evidence = null;
  try {
    evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
  } catch {
    // The evaluator reports missing structured output.
  } finally {
    await rm(evidenceRoot, { recursive: true, force: true });
  }
  const cases = new Set(requiredCases ?? suiteCases.get(relativePath) ?? []);
  const expectedSkips = allowedSkips
    ?? allowedSkipsBySuite.get(relativePath)
    ?? [];
  const evaluation = evaluateSuiteRun({
    suitePath: relativePath,
    requiredCases: [...cases],
    allowedSkips: expectedSkips,
    processResult: {
      exitCode: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
    },
    evidence,
  });
  const cleanupEvaluation = evaluateProcessCleanup({
    suitePath: relativePath,
    cleanup: result.cleanup,
  });
  const acceptedPlatformLimitation = (
    acceptPlatformLimitation === true
    && process.platform === 'win32'
    && cleanupEvaluation.code === 'suite_cleanup_platform_limitation'
  );
  const finalEvaluation = evaluation.ok && !cleanupEvaluation.ok && !acceptedPlatformLimitation
    ? cleanupEvaluation
    : evaluation;
  if (!finalEvaluation.ok) {
    if (!quiet) {
      console.error(
        `${relativePath}: FAILED (${finalEvaluation.code}: ${finalEvaluation.message})`,
      );
      for (const item of evidence?.cases || []) {
        if (item.status === 'failed') {
          console.error(`  ✖ ${item.caseId}: ${item.failureMessage || 'test failed'}`);
        }
      }
    }
    await rm(evidenceRoot, { recursive: true, force: true });
    return {
      ...result,
      ok: false,
      label,
      path: relativePath,
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      failure: finalEvaluation.message,
      failureCode: finalEvaluation.code,
      evidence,
      timeoutMs,
      budgetRemainingMs,
      cleanupEvaluation: {
        ok: cleanupEvaluation.ok,
        code: cleanupEvaluation.code,
        residualProcessGroup: cleanupEvaluation.cleanup.residualProcessGroup,
        acceptedPlatformLimitation,
      },
      temporaryRootRemoved: !existsSync(evidenceRoot),
      caseEvidence: {
        expectedCases: [...cases],
        observedCases: evidence?.cases?.map((item) => item.caseId) || [],
        notRunCases: expectedSkips,
        caseSetDigest: sha256Value(JSON.stringify([...cases])),
        strictReady: expectedSkips.length === 0,
      },
    };
  }
  await rm(evidenceRoot, { recursive: true, force: true });
  return {
    ...result,
    ok: true,
    label,
    path: relativePath,
    status: 'passed',
    failure: null,
    failureCode: null,
    evidence,
    timeoutMs,
    budgetRemainingMs,
    cleanupEvaluation: {
      ok: cleanupEvaluation.ok,
      code: cleanupEvaluation.code,
      residualProcessGroup: cleanupEvaluation.cleanup.residualProcessGroup,
      acceptedPlatformLimitation,
    },
    temporaryRootRemoved: !existsSync(evidenceRoot),
    caseEvidence: {
      contract: evidence.contract,
      manifestContract: caseInventory.contract,
      expectedCases: [...cases],
      observedCases: evaluation.observedCases,
      notRunCases: evaluation.notRunCases,
      caseSetDigest: sha256Value(JSON.stringify([...cases])),
      strictReady: evaluation.strictReady,
    },
    startedAt,
    finishedAt: new Date().toISOString(),
  };
};

const sha256Value = (value) => createHash('sha256')
  .update(Buffer.isBuffer(value) ? value : String(value))
  .digest('hex');

const readSourceBinding = () => inspectGitSourceBinding(ROOT);

const buildOfflineEvidence = async (
  suiteResults,
  {
    gateNonce,
    gateStartedAt,
    launchAccounting,
    sourceStart,
    strict = false,
  },
) => {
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
      timeoutMs: result.timeoutMs,
      budgetRemainingMs: result.budgetRemainingMs,
      result: {
        exitCode: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
      },
      cleanup: processCleanupEvidence(result.cleanup),
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      durationMs: Math.max(
        0,
        Date.parse(result.finishedAt) - Date.parse(result.startedAt),
      ),
      caseEvidence: result.caseEvidence,
      runtime: result.evidence?.runtime || null,
    });
  }
  let sourceEnd = null;
  try {
    sourceEnd = readSourceBinding();
  } catch {
    // Offline diagnostics remain available even when source identity cannot be bound.
  }
  const sourceRoot = sourceEnd?.root || sourceStart?.root || realpathSync(ROOT);
  const sourceHead = sourceEnd?.head || sourceStart?.head || null;
  const sourceTree = sourceEnd?.tree || sourceStart?.tree || null;
  const sourceTrackedClean = Boolean(
    sourceStart?.trackedClean === true
    && sourceEnd?.trackedClean === true,
  );
  const sourceWorkspaceClean = Boolean(
    sourceStart?.workspaceClean === true
    && sourceEnd?.workspaceClean === true,
  );
  const generatedAt = new Date().toISOString();
  const suiteManifestDigest = sha256Value(JSON.stringify(suites.map((suite) => ({
    path: suite.path,
    label: suite.label,
    fileSha256: suite.fileSha256,
  }))));
  const strictReady = suites.every((suite) => suite.caseEvidence.strictReady === true);
  const strictBlocking = strictBlockingCapabilities(capabilityStatuses);
  const gateStatus = offlineGateStatus({ strict, strictReady, strictBlocking });
  return {
    ...createOfflineEvidenceHeader({ gateNonce }),
    gateStartedAt,
    generatedAt,
    sourceRoot,
    sourceHead,
    sourceTree,
    sourceTrackedClean,
    sourceWorkspaceClean,
    sourceBinding: sourceStart && sourceEnd
      ? {
        contract: SOURCE_BINDING_CONTRACT,
        root: sourceStart.root === sourceEnd.root ? sourceEnd.root : null,
        start: sourceStart,
        end: sourceEnd,
      }
      : null,
    caseManifestDigest: caseInventory.manifestDigest,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      git: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(),
    },
    mode: gateStatus.mode,
    status: gateStatus.status,
    providerRunsStarted: false,
    realAcceptanceStarted: false,
    capabilities: capabilityStatuses,
    summary: {
      suites: suites.length,
      passed: suites.filter((suite) => suite.status === 'passed').length,
      failed: suites.filter((suite) => suite.status !== 'passed').length,
      expectedCases: suites.reduce(
        (total, suite) => total + suite.caseEvidence.expectedCases.length,
        0,
      ),
      observedCases: suites.reduce(
        (total, suite) => total + suite.caseEvidence.observedCases.length,
        0,
      ),
      notRunCases: suites.reduce(
        (total, suite) => total + suite.caseEvidence.notRunCases.length,
        0,
      ),
      strictReady,
      strictBlocking,
      notRunCaseIds: suites.flatMap((suite) => suite.caseEvidence.notRunCases),
    },
    launchAccounting,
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

const executeOfflineGate = async ({
  strict = false,
  gateBudgetMs = gateTimeoutMs,
  suiteBudgetMs = suiteTimeoutMs,
  suites = requiredSuites,
  casesByPath = suiteCases,
  allowedSkipsByPath = allowedSkipsBySuite,
  quiet = false,
  acceptPlatformLimitation = false,
} = {}) => {
  const log = (...args) => {
    if (!quiet) console.log(...args);
  };
  const logError = (...args) => {
    if (!quiet) console.error(...args);
  };
  const deadline = performance.now() + gateBudgetMs;
  const remaining = () => Math.floor(deadline - performance.now()
    - PROCESS_CLEANUP_GRACE_MS - PROCESS_CLEANUP_DEADLINE_MS);
  const expired = () => {
    const message = 'gate_timeout: offline budget exhausted before cleanup';
    logError(message);
    return { ok: false, exitCode: 1, message };
  };
  if (remaining() <= 0) return expired();
  const requestedGateNonce = String(process.env.RELAY_COLLAB_OFFLINE_NONCE || '').trim();
  if (requestedGateNonce && !/^[a-f0-9]{32,128}$/i.test(requestedGateNonce)) {
    return {
      ok: false,
      exitCode: 2,
      message: 'RELAY_COLLAB_OFFLINE_NONCE must be 32-128 hexadecimal characters.',
    };
  }
  const gateNonce = requestedGateNonce || randomBytes(32).toString('hex');
  const gateStartedAt = new Date().toISOString();
  let sourceStart = null;
  try {
    sourceStart = readSourceBinding();
  } catch {
    // A dirty worktree can still produce useful offline diagnostics.
  }
  // Keep the temporary root short enough for Unix-domain sockets on macOS.
  const offlineRoot = await mkdtemp(path.join(os.tmpdir(), 'rel-'));
  const offlineEnvironment = await createOfflineExecutionEnvironment(offlineRoot);
  const suiteResults = [];
  try {
    const canaries = observeOfflineCanaries(offlineEnvironment);
    for (const [label, suite] of suites) {
      const budgetRemainingMs = remaining();
      const timeoutMs = Math.min(suiteBudgetMs, budgetRemainingMs);
      if (timeoutMs <= 0) return expired();
      const result = await runNodeTest(
        label,
        suite,
        offlineEnvironment,
        timeoutMs,
        {
          requiredCases: [...(casesByPath.get(suite) || [])],
          allowedSkips: [...(allowedSkipsByPath.get(suite) || [])],
          quiet,
          budgetRemainingMs,
          acceptPlatformLimitation,
        },
      );
      suiteResults.push(result);
      if (!result.ok) {
        logError('\nCollaboration P1-P7 gate failed. Real acceptance was not started.');
        return {
          ok: false,
          exitCode: 1,
          message: `${suite} failed (${result.failureCode}: ${result.failure})`,
          suiteResults,
        };
      }
    }

    const providerLaunchAttempts = existsSync(offlineEnvironment.providerLaunchPath)
      ? (await readFile(offlineEnvironment.providerLaunchPath, 'utf8'))
        .split(/\r?\n/).filter(Boolean).length
      : 0;
    if (
      providerLaunchAttempts > 0
      || offlineEnvironment.sensitiveEnvironmentInherited
    ) {
      return {
        ok: false,
        exitCode: 1,
        message: providerLaunchAttempts > 0
          ? `offline suites attempted ${providerLaunchAttempts} provider-name launch(es)`
          : 'offline suite environment inherited sensitive variables',
        suiteResults,
      };
    }
    const launchAccounting = {
      contract: 'relay-collab-launch-accounting-v1',
      environmentPolicy: offlineEnvironment.environmentPolicy,
      temporaryHome: offlineEnvironment.temporaryHome,
      sensitiveEnvironmentInherited: offlineEnvironment.sensitiveEnvironmentInherited,
      suiteRunnerLaunches: suiteResults.length,
      canaries,
      providerCommandsIntercepted: canaries.path.length,
      providerLaunchAttempts,
      arbitraryExternalExecution: offlineEnvironment.arbitraryExternalExecution,
      networkEgress: offlineEnvironment.networkEgress,
      realAcceptanceEligible: offlineEnvironment.realAcceptanceEligible,
      realAcceptanceStarted: false,
    };
    const offlineEvidence = await buildOfflineEvidence(suiteResults, {
      gateNonce,
      gateStartedAt,
      launchAccounting,
      sourceStart,
      strict,
    });
    if (performance.now() >= deadline) return expired();
    const requestedEvidencePath = process.env.RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT;
    if (requestedEvidencePath) {
      await writeOfflineEvidence(path.resolve(requestedEvidencePath), offlineEvidence);
    }
    const gateStatus = offlineGateStatus({
      strict,
      strictReady: offlineEvidence.summary.strictReady,
      strictBlocking: offlineEvidence.summary.strictBlocking,
    });
    if (!gateStatus.ok) {
      logError('\nCollaboration P1-P7 strict gate failed.');
      for (const blocker of offlineEvidence.summary.strictBlocking) {
        logError(
          `- ${blocker.capability} is ${blocker.reasonCode || 'blocked'}: ${blocker.cases.join(', ')}`,
        );
      }
      if (offlineEvidence.summary.notRunCaseIds.length > 0) {
        logError(
          `Required cases that did not run: ${offlineEvidence.summary.notRunCaseIds.join(', ')}`,
        );
      }
      return {
        ok: false,
        exitCode: gateStatus.exitCode,
        evidence: offlineEvidence,
        suiteResults,
        message: 'one or more required collaboration cases did not run in strict mode',
      };
    }
    if (offlineEvidence.summary.strictReady) {
      log('\nCollaboration P1-P7 offline gate passed.');
    } else {
      log([
        '',
        'Collaboration P1-P7 offline contract passed.',
        'Strict real acceptance is blocked because one or more platform fence positives did not run.',
      ].join('\n'));
    }
    return {
      ok: true,
      exitCode: 0,
      evidence: offlineEvidence,
      suiteResults,
    };
  } finally {
    await rm(offlineRoot, { recursive: true, force: true });
  }
};

function inspectRealSourceEligibility(offline) {
  const sourceBinding = offline?.evidence?.sourceBinding;
  const sourceStart = sourceBinding?.start;
  const sourceEnd = sourceBinding?.end;
  if (
    sourceBinding?.contract !== SOURCE_BINDING_CONTRACT
    || !isValidSourceBinding(sourceStart)
    || !isValidSourceBinding(sourceEnd)
  ) {
    return {
      code: 'offline_gate_source_binding_invalid',
      message: 'the offline source binding is missing',
    };
  }
  if (
    !isCleanSourceBinding(sourceStart)
    || !isCleanSourceBinding(sourceEnd)
  ) {
    return {
      code: 'offline_gate_source_dirty',
      message: 'modified, untracked, or ignored files are only allowed for offline diagnosis',
    };
  }
  if (
    sourceBinding.root !== sourceEnd.root
    || sourceStart.root !== sourceEnd.root
  ) {
    return {
      code: 'offline_gate_source_invalid',
      message: 'the source root changed during the offline gate',
    };
  }
  if (
    sourceStart.head !== sourceEnd.head
    || sourceStart.tree !== sourceEnd.tree
  ) {
    return {
      code: 'offline_gate_source_changed',
      message: 'source HEAD or tree changed during the offline gate',
    };
  }
  return null;
}

const executeRealGate = async (offline) => {
  const sourceFailure = inspectRealSourceEligibility(offline);
  if (sourceFailure) {
    console.error(
      `Strict real acceptance is blocked (${sourceFailure.code}): ${sourceFailure.message}.`,
    );
    return 1;
  }
  if (!offline.evidence.summary.strictReady) {
    console.error(
      'Strict real acceptance is blocked until every declared platform fence case executes.',
    );
    return 1;
  }
  if (offline.evidence.launchAccounting.realAcceptanceEligible !== true) {
    console.error(
      'Strict real acceptance is blocked because arbitrary external execution and network containment were not verified.',
    );
    return 1;
  }
  const e2ePath = path.join(ROOT, 'scripts', 'e2e-collab.mjs');
  if (!existsSync(e2ePath) || !statSync(e2ePath).isFile()) {
    console.error('--real requested, but scripts/e2e-collab.mjs is missing.');
    return 1;
  }

  const acceptanceRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-p8-'));
  const reportPath = path.join(acceptanceRoot, 'report.json');
  console.log(`\n== P8 real acceptance ==\nAcceptance root: ${acceptanceRoot}`);
  const result = await runChild(
    'P8 real acceptance',
    process.execPath,
    realGateArguments(acceptanceRoot, reportPath, profilesPath),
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
    return 1;
  }
  console.log(`\nP8 real acceptance passed.\nLocal report: ${reportPath}`);
  console.log(`Acceptance artifacts retained for review: ${acceptanceRoot}`);
  return 0;
};

const strict = argv.includes('--strict') || argv.includes('--real');
if (argv.includes('--self-test')) {
  console.log(JSON.stringify(await runGateSelfTest(), null, 2));
  process.exit(0);
}
if (nodeTestMode) {
  const { default: test } = await import('node:test');
  test('collaboration_gate_runs_all_required_cases', async () => {
    const result = await executeOfflineGate({ strict });
    if (!result.ok) {
      throw new Error(result.message);
    }
  });
} else {
  const offline = await executeOfflineGate({ strict });
  if (!offline.ok) {
    process.exit(offline.exitCode);
  }
  if (argv.includes('--real')) {
    process.exit(await executeRealGate(offline));
  }
  process.exit(0);
}
