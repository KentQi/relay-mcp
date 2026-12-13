import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs';
import {
  chmod,
  mkdir,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const COLLAB_GATE_SUITES = Object.freeze([
  Object.freeze({ label: 'P1 contract', path: 'scripts/smoke-collab-contract.mjs' }),
  Object.freeze({ label: 'P2 coordinator', path: 'scripts/smoke-collab-coordinator.mjs' }),
  Object.freeze({ label: 'P3 scheduler', path: 'scripts/smoke-collab-scheduler.mjs' }),
  Object.freeze({ label: 'managed initiator', path: 'scripts/smoke-collab-managed-initiator.mjs' }),
  Object.freeze({ label: 'P4 adapters', path: 'scripts/smoke-collab-adapters.mjs' }),
  Object.freeze({ label: 'P5 boundaries', path: 'scripts/smoke-collab-boundaries.mjs' }),
  Object.freeze({ label: 'P6 finalize', path: 'scripts/smoke-collab-finalize.mjs' }),
  Object.freeze({ label: 'P7 security', path: 'scripts/smoke-collab-security.mjs' }),
  Object.freeze({ label: 'P7 aggregator', path: 'scripts/smoke-collab-gate.mjs' }),
  Object.freeze({ label: 'runtime ABI', path: 'scripts/smoke-collab-runtime.mjs' }),
  Object.freeze({ label: 'host boundary', path: 'scripts/smoke-collab-host.mjs' }),
  Object.freeze({ label: 'official Codex App Server', path: 'scripts/smoke-collab-codex-app-server.mjs' }),
  Object.freeze({ label: 'official Claude permission host', path: 'scripts/smoke-collab-claude-host.mjs' }),
  Object.freeze({ label: 'official Kimi ACP', path: 'scripts/smoke-collab-kimi-acp.mjs' }),
  Object.freeze({ label: 'official Kimi ACP stdio', path: 'scripts/smoke-collab-kimi-acp-stdio.mjs' }),
]);

const CASE_MANIFEST_RELATIVE_PATH = path.join(
  'scripts',
  'fixtures',
  'collab',
  'collab-gate-cases-v1.json',
);
const CAPABILITY_SUPPLEMENT_RELATIVE_PATH = path.join(
  'scripts',
  'fixtures',
  'collab',
  'process-tree-capability-v1.json',
);

const sha256Value = (value) => createHash('sha256')
  .update(String(value))
  .digest('hex');

export const SOURCE_BINDING_CONTRACT = 'relay-collab-source-binding-v1';
export const NODE_TEST_RUNNER_CONTRACT = 'relay-collab-node-test-runner-v1';
export const NODE_TEST_RUNNER_RELATIVE_PATH = 'scripts/collab-gate-node-test-runner.mjs';
export const ACCEPTED_PROCESS_CLEANUP_STATUSES = Object.freeze([
  'already_clean',
  'reaped',
]);
const FULL_GIT_OBJECT_ID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export const isFullGitObjectId = (value) => (
  typeof value === 'string' && FULL_GIT_OBJECT_ID_RE.test(value)
);

export const processCleanupEvidence = (cleanup) => ({
  status: typeof cleanup?.status === 'string' && cleanup.status.trim() !== ''
    ? cleanup.status
    : null,
  residualProcessGroup: typeof cleanup?.residualProcessGroup === 'boolean'
    ? cleanup.residualProcessGroup
    : null,
});

export const evaluateProcessCleanup = ({
  suitePath,
  cleanup,
} = {}) => {
  const evidence = processCleanupEvidence(cleanup);
  let code = null;
  if (evidence.status === 'residual') {
    code = 'suite_cleanup_residual';
  } else if (evidence.status === 'platform_limitation') {
    code = 'suite_cleanup_platform_limitation';
  } else if (!ACCEPTED_PROCESS_CLEANUP_STATUSES.includes(evidence.status)) {
    code = 'suite_cleanup_unverified';
  } else if (evidence.residualProcessGroup !== false) {
    code = 'suite_cleanup_unverified';
  }
  const subject = typeof suitePath === 'string' && suitePath.trim() !== ''
    ? suitePath
    : 'collaboration suite';
  return {
    ok: code === null,
    code,
    message: code === null
      ? null
      : `${subject} cleanup is not clean: ${evidence.status || 'missing'}`
        + `${evidence.residualProcessGroup === null
          ? ''
          : ` (residualProcessGroup=${evidence.residualProcessGroup})`}`,
    cleanup: evidence,
  };
};

export const createSourceBinding = ({
  root,
  head,
  tree,
  trackedStatus,
}) => {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('source binding root must be non-empty');
  }
  if (!path.isAbsolute(root) || root !== path.normalize(root)) {
    throw new Error('source binding root must be a normalized absolute root');
  }
  if (!isFullGitObjectId(head)) {
    throw new Error('source binding HEAD must be a full Git object ID');
  }
  if (!isFullGitObjectId(tree)) {
    throw new Error('source binding tree must be a full Git object ID');
  }
  if (typeof trackedStatus !== 'string') {
    throw new Error('source binding tracked status must be a string');
  }
  return {
    contract: SOURCE_BINDING_CONTRACT,
    root,
    head,
    tree,
    trackedClean: trackedStatus.length === 0,
    trackedStatusDigest: sha256Value(trackedStatus),
  };
};

const canonicalManifest = (manifest) => ({
  schemaVersion: manifest.schemaVersion,
  contract: manifest.contract,
  suites: manifest.suites.map((suite) => ({
    path: suite.path,
    label: suite.label,
    cases: suite.cases,
  })),
  capabilities: manifest.capabilities,
});

export const loadCaseInventory = ({
  root = process.cwd(),
  readFile = readFileSync,
  fileExists = existsSync,
  statFile = statSync,
} = {}) => {
  const manifestPath = path.join(root, CASE_MANIFEST_RELATIVE_PATH);
  const capabilitySupplementPath = path.join(root, CAPABILITY_SUPPLEMENT_RELATIVE_PATH);
  if (!fileExists(manifestPath) || !statFile(manifestPath).isFile()) {
    throw new Error(`collaboration case inventory is missing: ${CASE_MANIFEST_RELATIVE_PATH}`);
  }
  if (!fileExists(capabilitySupplementPath) || !statFile(capabilitySupplementPath).isFile()) {
    throw new Error(
      `collaboration capability supplement is missing: ${CAPABILITY_SUPPLEMENT_RELATIVE_PATH}`,
    );
  }
  let manifest;
  let capabilitySupplement;
  try {
    manifest = JSON.parse(readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`collaboration case inventory is invalid JSON: ${error?.message || error}`);
  }
  try {
    capabilitySupplement = JSON.parse(readFile(capabilitySupplementPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `collaboration capability supplement is invalid JSON: ${error?.message || error}`,
    );
  }
  if (manifest?.schemaVersion !== 1 || manifest?.contract !== 'relay-collab-case-inventory-v1') {
    throw new Error('collaboration case inventory has an unsupported contract');
  }
  if (
    capabilitySupplement?.schemaVersion !== 1
    || capabilitySupplement?.contract !== 'relay-collab-capability-supplement-v1'
    || !capabilitySupplement?.capabilities
    || typeof capabilitySupplement.capabilities !== 'object'
    || Array.isArray(capabilitySupplement.capabilities)
  ) {
    throw new Error('collaboration capability supplement has an unsupported contract');
  }
  if (!Array.isArray(manifest.suites) || manifest.suites.length !== COLLAB_GATE_SUITES.length) {
    throw new Error('collaboration case inventory must declare exactly 15 suites');
  }
  const expectedSuites = new Map(COLLAB_GATE_SUITES.map((suite) => [suite.path, suite.label]));
  const observedPaths = manifest.suites.map((suite) => suite?.path);
  if (new Set(observedPaths).size !== observedPaths.length) {
    throw new Error('collaboration case inventory contains duplicate suites');
  }
  if (manifest.suites.some((suite) => expectedSuites.get(suite.path) !== suite.label)) {
    throw new Error('collaboration case inventory suite paths or labels changed');
  }
  const allCases = [];
  for (const suite of manifest.suites) {
    if (
      !Array.isArray(suite.cases)
      || suite.cases.length === 0
      || suite.cases.some((name) => typeof name !== 'string' || name.trim() === '')
      || new Set(suite.cases).size !== suite.cases.length
    ) {
      throw new Error(`collaboration case inventory is invalid for ${suite.path}`);
    }
    allCases.push(...suite.cases);
  }
  const knownCases = new Set(allCases);
  const capabilities = {
    ...(manifest.capabilities || {}),
  };
  for (const [name, capability] of Object.entries(capabilitySupplement.capabilities)) {
    if (
      capabilities[name] !== undefined
      && !isDeepStrictEqual(capabilities[name], capability)
    ) {
      throw new Error(`collaboration capability supplement conflicts with inventory: ${name}`);
    }
    capabilities[name] = capability;
  }
  for (const [name, capability] of Object.entries(capabilities)) {
    if (
      !Array.isArray(capability?.platforms)
      || !Array.isArray(capability?.positiveCases)
      || !Array.isArray(capability?.negativeCases)
      || capability.positiveCases.length === 0
      || capability.negativeCases.length === 0
    ) {
      throw new Error(`collaboration capability policy is invalid: ${name}`);
    }
    for (const caseId of [...capability.positiveCases, ...capability.negativeCases]) {
      if (!knownCases.has(caseId)) {
        throw new Error(`collaboration capability ${name} references unknown case: ${caseId}`);
      }
    }
  }
  const canonical = canonicalManifest({
    ...manifest,
    capabilities,
  });
  return {
    ...canonical,
    manifestPath,
    manifestDigest: sha256Value(JSON.stringify(canonical)),
    suiteCount: canonical.suites.length,
    caseCount: allCases.length,
  };
};

export const capabilityStatusesForPlatform = (inventory, {
  platform = process.platform,
  executableExists = existsSync,
} = {}) => Object.fromEntries(
  Object.entries(inventory.capabilities || {}).map(([name, capability]) => {
    const platformSupported = capability.platforms.includes(platform);
    const executableSupported = !capability.executable
      || executableExists(capability.executable);
    const reasonCode = !platformSupported
      ? 'unsupported_platform'
      : !executableSupported
        ? 'missing_executable'
        : null;
    return [name, {
      status: platformSupported && executableSupported ? 'ready' : 'blocked',
      strictBlocking: capability.strictBlocking === true,
      reasonCode,
      reason: !platformSupported
        ? `unsupported platform ${platform}`
        : !executableSupported
          ? `missing ${capability.executable}`
          : null,
      platforms: capability.platforms,
      positiveCases: capability.positiveCases,
      negativeCases: capability.negativeCases,
    }];
  }),
);

export const strictBlockingCapabilities = (statuses) => Object.entries(statuses || {})
  .filter(([, status]) => status?.status !== 'ready' && status?.strictBlocking === true)
  .map(([capability, status]) => ({
    capability,
    reasonCode: status.reasonCode || null,
    cases: [...(status.positiveCases || [])],
  }));

export const offlineGateStatus = ({
  strict = false,
  strictReady = false,
  strictBlocking = [],
} = {}) => {
  const blocked = strict && (
    strictReady !== true
    || !Array.isArray(strictBlocking)
    || strictBlocking.length > 0
  );
  return {
    mode: strict ? 'strict' : 'diagnostic',
    status: blocked ? 'blocked' : 'passed',
    strictReady: strictReady === true,
    ok: !blocked,
    exitCode: blocked ? 1 : 0,
  };
};

const OFFLINE_ENVIRONMENT_ALLOWLIST = Object.freeze([
  'PATH',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'CI',
  'GITHUB_ACTIONS',
  'GITHUB_ACTOR',
  'GITHUB_BASE_REF',
  'GITHUB_HEAD_REF',
  'GITHUB_REF',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_RUN_ID',
  'GITHUB_SHA',
  'GITHUB_WORKFLOW',
  'GITHUB_WORKSPACE',
  'RUNNER_ARCH',
  'RUNNER_NAME',
  'RUNNER_OS',
  'RUNNER_TEMP',
  'FORCE_COLOR',
  'NO_COLOR',
  'NODE_NO_WARNINGS',
  'PATHEXT',
  'ComSpec',
  'SystemDrive',
  'SystemRoot',
  'WINDIR',
]);

// Inspect names only in a separate process. No environment values cross the pipe.
const observeSensitiveEnvironment = (env) => {
  const child = spawnSync(process.execPath, ['-e', `
    const sensitive = /token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|auth|openai|anthropic|moonshot/i;
    process.stdout.write(Object.keys(process.env).some(key => sensitive.test(key)) ? 'yes' : 'no');
  `], { env, encoding: 'utf8', timeout: 5000 });
  if (child.status !== 0 || !['yes', 'no'].includes(child.stdout)) {
    throw new Error('offline child environment could not be observed');
  }
  return child.stdout === 'yes';
};

export const observeOfflineCanaries = ({ env, root, providerCommands }) => {
  const sensitiveControlDetected = observeSensitiveEnvironment({
    ...env, RELAY_CANARY_API_KEY: 'synthetic-only',
  });
  if (!sensitiveControlDetected || observeSensitiveEnvironment(env)) {
    throw new Error('offline sensitive environment control failed');
  }
  // Never fall through to an installed command if a fixture is missing.
  const bin = path.join(root, 'provider-tripwire');
  const evidence = { sensitiveControlDetected };
  for (const mode of ['path', 'absolute']) {
    const log = path.join(root, `control-${mode}.log`);
    for (const provider of providerCommands) {
      const windows = process.platform === 'win32';
      const target = path.join(bin, windows ? `${provider}.cmd` : provider);
      const command = mode === 'path' ? provider : target;
      const child = spawnSync(
        windows ? path.join(env.SystemRoot, 'System32', 'cmd.exe') : command,
        windows ? ['/d', '/c', mode === 'path' ? provider : '"%RELAY_CONTROL_TARGET%"'] : [],
        {
          cwd: root,
          windowsVerbatimArguments: windows,
          env: {
            ...env, PATH: bin, RELAY_CONTROL_TARGET: target,
            RELAY_COLLAB_PROVIDER_LAUNCH_PATH: log,
          },
          timeout: 5000,
          stdio: 'ignore',
        },
      );
      if (child.status !== 86) throw new Error(`offline ${mode} tripwire failed for ${provider}`);
    }
    const observed = existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/) : [];
    if (observed.join(',') !== 'codex,claude,kimi') {
      throw new Error(`offline ${mode} tripwire did not observe every provider`);
    }
    evidence[mode] = observed;
  }
  return evidence;
};

export const createOfflineExecutionEnvironment = async (
  root,
  { processEnv = process.env } = {},
) => {
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  const cache = path.join(root, 'cache');
  const data = path.join(root, 'data');
  const temp = path.join(root, 'tmp');
  const bin = path.join(root, 'provider-tripwire');
  const providerLaunchPath = path.join(root, 'provider-launch-attempts.log');
  const tripwireScript = path.join(bin, 'provider-tripwire.mjs');
  const providers = ['codex', 'claude', 'kimi'];
  await Promise.all([
    mkdir(home, { recursive: true, mode: 0o700 }),
    mkdir(config, { recursive: true, mode: 0o700 }),
    mkdir(cache, { recursive: true, mode: 0o700 }),
    mkdir(data, { recursive: true, mode: 0o700 }),
    mkdir(temp, { recursive: true, mode: 0o700 }),
    mkdir(bin, { recursive: true, mode: 0o700 }),
  ]);
  await writeFile(tripwireScript, [
    "import { appendFileSync } from 'node:fs';",
    'const provider = process.argv[2];',
    "if (!['codex', 'claude', 'kimi'].includes(provider)) process.exit(64);",
    'appendFileSync(process.env.RELAY_COLLAB_PROVIDER_LAUNCH_PATH, `${provider}\\n`);',
    'process.exit(86);',
    '',
  ].join('\n'), { mode: 0o700 });
  for (const provider of providers) {
    if (process.platform === 'win32') {
      await writeFile(
        path.join(bin, `${provider}.cmd`),
        [
          '@echo off',
          '"%RELAY_COLLAB_TRIPWIRE_NODE%" "%RELAY_COLLAB_TRIPWIRE_SCRIPT%" ' + provider,
          '@exit /b 86',
          '',
        ].join('\r\n'),
        { mode: 0o700 },
      );
    } else {
      const target = path.join(bin, provider);
      await writeFile(
        target,
        `#!/bin/sh\nexec "$RELAY_COLLAB_TRIPWIRE_NODE" "$RELAY_COLLAB_TRIPWIRE_SCRIPT" ${provider}\n`,
        { mode: 0o700 },
      );
      await chmod(target, 0o700);
    }
  }
  const env = {};
  for (const name of OFFLINE_ENVIRONMENT_ALLOWLIST) {
    if (processEnv[name] !== undefined) env[name] = processEnv[name];
  }
  Object.assign(env, {
    PATH: `${bin}${path.delimiter}${processEnv.PATH || ''}`,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    NO_PROXY: '*',
    no_proxy: '*',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_TERMINAL_PROMPT: '0',
    RELAY_COLLAB_OFFLINE_TEST: '1',
    RELAY_COLLAB_PROVIDER_LAUNCH_PATH: providerLaunchPath,
    RELAY_COLLAB_TRIPWIRE_NODE: process.execPath,
    RELAY_COLLAB_TRIPWIRE_SCRIPT: tripwireScript,
  });
  return {
    root,
    env,
    providerLaunchPath,
    providerCommands: [...providers],
    sensitiveEnvironmentInherited: observeSensitiveEnvironment(env),
    environmentPolicy: 'explicit-allowlist-v1',
    temporaryHome: true,
    arbitraryExternalExecution: 'not-enforced',
    networkEgress: 'not-enforced',
    realAcceptanceEligible: false,
  };
};

const normalizePath = (value) =>
  path.resolve(String(value || '')).replaceAll('\\', '/');

export const isLeafTestEvent = (data) => {
  if (typeof data?.name !== 'string') return false;
  if (typeof data.file !== 'string') return true;
  return normalizePath(data.name) !== normalizePath(data.file);
};

const isTestMarkerSet = (value) =>
  value === true || (typeof value === 'string' && value.trim() !== '');

const normalizedCase = (data, status) => ({
  name: data.name,
  caseId: data.name,
  file: data.file || null,
  nesting: data.nesting ?? null,
  testId: data.testId ?? null,
  parentId: data.parentId ?? null,
  status,
  durationMs: data.details?.duration_ms ?? null,
  skip: isTestMarkerSet(data.skip),
  todo: isTestMarkerSet(data.todo),
  signal: data.details?.error?.signal || null,
  exitCode: data.details?.error?.exitCode ?? null,
  failureType: data.details?.error?.failureType || null,
  failureMessage: data.details?.error?.cause?.message
    || data.details?.error?.message
    || null,
});

export const createNodeTestEvidenceAccumulator = ({
  suitePath,
  root = process.cwd(),
} = {}) => {
  const startedAt = new Date().toISOString();
  const completions = new Map();
  const activeCaseNames = new Map();
  const diagnosticCounts = {};
  let diagnosticDurationMs = null;
  const evidence = {
    schemaVersion: 1,
    contract: NODE_TEST_RUNNER_CONTRACT,
    suitePath,
    root: path.resolve(root),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    startedAt,
    finishedAt: null,
    enqueued: [],
    cases: [],
    runnerFailures: [],
    summary: null,
    diagnostics: {
      stdoutBytes: 0,
      stderrBytes: 0,
    },
  };

  const updateDiagnostics = (kind, message) => {
    evidence.diagnostics[kind] += Buffer.byteLength(String(message || ''));
  };

  const observe = (event) => {
    const data = event?.data;
    if (event?.type === 'test:start' && isLeafTestEvent(data)) {
      const nesting = Number.isInteger(data.nesting) ? data.nesting : 0;
      activeCaseNames.set(nesting, data.name);
      for (const level of activeCaseNames.keys()) {
        if (level > nesting) activeCaseNames.delete(level);
      }
      return;
    }
    if (event?.type === 'test:enqueue' && isLeafTestEvent(data)) {
      evidence.enqueued.push(normalizedCase(data, 'enqueued'));
      return;
    }
    if (event?.type === 'test:pass' && isLeafTestEvent(data)) {
      const item = normalizedCase(
        data,
        isTestMarkerSet(data.todo)
          ? 'todo'
          : isTestMarkerSet(data.skip)
            ? 'skipped'
            : 'passed',
      );
      if (data.parentId === undefined) {
        const nesting = Number.isInteger(data.nesting) ? data.nesting : 0;
        item.parentCaseId = Array.from({ length: nesting }, (_, level) => (
          activeCaseNames.get(level)
        )).filter(Boolean).join(' > ') || null;
      }
      evidence.cases.push(item);
      return;
    }
    if (event?.type === 'test:complete' && isLeafTestEvent(data)) {
      completions.set(`${data.name}\0${data.parentId ?? ''}`, data);
      return;
    }
    if (event?.type === 'test:fail' && isLeafTestEvent(data)) {
      const item = normalizedCase(data, 'failed');
      if (data.parentId === undefined) {
        const nesting = Number.isInteger(data.nesting) ? data.nesting : 0;
        item.parentCaseId = Array.from({ length: nesting }, (_, level) => (
          activeCaseNames.get(level)
        )).filter(Boolean).join(' > ') || null;
      }
      evidence.cases.push(item);
      return;
    }
    if (event?.type === 'test:fail') {
      evidence.runnerFailures.push({
        name: data?.name || null,
        file: data?.file || null,
        signal: data?.details?.error?.signal || null,
        exitCode: data?.details?.error?.exitCode ?? null,
        failureType: data?.details?.error?.failureType || null,
      });
      return;
    }
    if (event?.type === 'test:summary' && data?.counts) {
      evidence.summary = data;
      return;
    }
    if (event?.type === 'test:diagnostic') {
      const match = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\S+)\s*$/
        .exec(String(data?.message || ''));
      if (match) {
        const value = Number(match[2]);
        if (Number.isFinite(value) && value >= 0) {
          if (match[1] === 'duration_ms') diagnosticDurationMs = value;
          else diagnosticCounts[match[1]] = Math.trunc(value);
        }
      }
      return;
    }
    if (event?.type === 'test:stdout') {
      updateDiagnostics('stdoutBytes', data?.message);
      return;
    }
    if (event?.type === 'test:stderr') {
      updateDiagnostics('stderrBytes', data?.message);
    }
  };

  const finish = () => {
    const enqueuedById = new Map(
      evidence.enqueued
        .filter((item) => item.testId !== null)
        .map((item) => [item.testId, item]),
    );
    const withCaseId = (item) => {
      const names = [item.name];
      const visited = new Set();
      let parentId = item.parentId;
      while (enqueuedById.has(parentId) && !visited.has(parentId)) {
        visited.add(parentId);
        const parent = enqueuedById.get(parentId);
        names.unshift(parent.name);
        parentId = parent.parentId;
      }
      if (item.parentCaseId) names.unshift(item.parentCaseId);
      item.caseId = names.join(' > ');
      return item;
    };
    evidence.enqueued.forEach(withCaseId);
    evidence.cases.forEach(withCaseId);
    const casesByName = new Map();
    for (const item of evidence.cases) {
      if (!casesByName.has(item.name)) casesByName.set(item.name, []);
      casesByName.get(item.name).push(item);
    }
    const enqueuedOccurrences = new Map();
    for (const item of evidence.enqueued) {
      if (item.parentId !== null) continue;
      const occurrence = enqueuedOccurrences.get(item.name) || 0;
      enqueuedOccurrences.set(item.name, occurrence + 1);
      const completed = casesByName.get(item.name)?.[occurrence];
      if (!completed) continue;
      item.parentCaseId = completed.parentCaseId;
      item.caseId = completed.caseId;
    }
    for (const item of evidence.cases) {
      const completion = completions.get(`${item.name}\0${item.parentId ?? ''}`);
      if (!completion) continue;
      item.skip ||= completion.skip === true;
      item.todo ||= completion.todo === true;
      if (item.skip) item.status = 'skipped';
      if (item.todo) item.status = 'todo';
      item.signal ||= completion.details?.error?.signal || null;
      item.exitCode ??= completion.details?.error?.exitCode ?? null;
    }
    evidence.finishedAt = new Date().toISOString();
    evidence.missingTerminal = evidence.enqueued
      .filter((enqueued) => !evidence.cases.some((item) => item.caseId === enqueued.caseId))
      .map((item) => item.caseId);
    evidence.duplicates = [...new Set(
      evidence.cases
        .map((item) => item.caseId)
        .filter((caseId, index, values) => values.indexOf(caseId) !== index),
    )];
    if (
      !evidence.summary
      && ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']
        .every((name) => Number.isSafeInteger(diagnosticCounts[name]))
    ) {
      evidence.summary = {
        success: diagnosticCounts.fail === 0 && diagnosticCounts.cancelled === 0,
        counts: {
          tests: diagnosticCounts.tests,
          suites: diagnosticCounts.suites,
          passed: diagnosticCounts.pass,
          failed: diagnosticCounts.fail,
          cancelled: diagnosticCounts.cancelled,
          skipped: diagnosticCounts.skipped,
          todo: diagnosticCounts.todo,
          topLevel: diagnosticCounts.tests,
        },
        duration_ms: diagnosticDurationMs,
      };
    }
    return evidence;
  };

  return { evidence, observe, finish };
};

const evidenceFailure = (code, message, evidence = null) => ({
  ok: false,
  code,
  message,
  evidence,
});

export const evaluateSuiteRun = ({
  suitePath,
  requiredCases,
  allowedSkips = [],
  processResult = {},
  evidence = null,
} = {}) => {
  if (processResult.timedOut === true) {
    return evidenceFailure('suite_timeout', `${suitePath} exceeded its test budget`, evidence);
  }
  if (processResult.signal) {
    return evidenceFailure(
      'suite_signal',
      `${suitePath} terminated by ${processResult.signal}`,
      evidence,
    );
  }
  if (!evidence) {
    return evidenceFailure(
      'structured_evidence_missing',
      `${suitePath} produced no structured runner evidence`,
    );
  }
  if (
    evidence.contract !== NODE_TEST_RUNNER_CONTRACT
    || evidence.suitePath !== suitePath
    || !Array.isArray(evidence.cases)
    || !Array.isArray(evidence.enqueued)
    || !Array.isArray(evidence.missingTerminal)
    || !Array.isArray(evidence.duplicates)
  ) {
    return evidenceFailure(
      'structured_evidence_invalid',
      `${suitePath} produced invalid structured runner evidence`,
      evidence,
    );
  }
  const terminalStatuses = new Set(['passed', 'failed', 'skipped', 'todo']);
  const nonterminal = evidence.cases.filter((item) => (
    !terminalStatuses.has(item?.status)
  ));
  if (nonterminal.length > 0) {
    return evidenceFailure(
      'case_terminal_missing',
      `${suitePath} has cases without terminal events: ${nonterminal
        .map((item) => item.caseId || item.name)
        .join(', ')}`,
      evidence,
    );
  }
  const innerSignal = evidence.cases.find((item) => item.signal)?.signal
    || evidence.runnerFailures?.find((item) => item.signal)?.signal;
  if (innerSignal) {
    return evidenceFailure(
      'suite_signal',
      `${suitePath} terminated by ${innerSignal}`,
      evidence,
    );
  }
  if (processResult.exitCode !== 0) {
    return evidenceFailure(
      'suite_exit_nonzero',
      `${suitePath} exited with code ${processResult.exitCode}`,
      evidence,
    );
  }
  if (!evidence.summary?.counts || evidence.summary.success !== true) {
    return evidenceFailure(
      'structured_evidence_incomplete',
      `${suitePath} is missing a successful runner summary`,
      evidence,
    );
  }
  if (Array.isArray(evidence.missingTerminal) && evidence.missingTerminal.length > 0) {
    return evidenceFailure(
      'case_terminal_missing',
      `${suitePath} has cases without terminal events: ${evidence.missingTerminal.join(', ')}`,
      evidence,
    );
  }
  if (evidence.cases.length === 0 || evidence.summary.counts.tests === 0) {
    return evidenceFailure('case_set_empty', `${suitePath} executed no test cases`, evidence);
  }
  if ((evidence.duplicates || []).length > 0) {
    return evidenceFailure(
      'duplicate_case',
      `${suitePath} reported duplicate cases: ${evidence.duplicates.join(', ')}`,
      evidence,
    );
  }
  const expected = new Set(requiredCases.map((item) => (
    typeof item === 'string' ? item : item.caseId || item.name
  )));
  const observed = new Set(evidence.cases.map((item) => item.caseId));
  const skipped = evidence.cases.filter((item) => item.skip).map((item) => item.caseId);
  const allowedSkipSet = new Set(allowedSkips);
  const blockedParents = skipped.filter((caseId) => allowedSkipSet.has(caseId));
  const unobserved = [...expected].filter((name) => !observed.has(name));
  const blockedChildren = unobserved.filter((name) => (
    blockedParents.some((parent) => name.startsWith(`${parent} > `))
  ));
  const missing = unobserved.filter((name) => !blockedChildren.includes(name));
  if (missing.length > 0) {
    return evidenceFailure(
      'required_case_missing',
      `${suitePath} did not execute required cases: ${missing.join(', ')}`,
      evidence,
    );
  }
  const unexpected = [...observed].filter((name) => !expected.has(name));
  if (unexpected.length > 0) {
    return evidenceFailure(
      'unexpected_case',
      `${suitePath} executed unreviewed cases: ${unexpected.join(', ')}`,
      evidence,
    );
  }
  const todo = evidence.cases.filter((item) => item.todo).map((item) => item.caseId);
  if (todo.length > 0 || evidence.summary.counts.todo > 0) {
    return evidenceFailure(
      'case_todo',
      `${suitePath} contains todo cases${todo.length > 0 ? `: ${todo.join(', ')}` : ''}`,
      evidence,
    );
  }
  const disallowedNamedSkips = skipped.filter((caseId) => !allowedSkipSet.has(caseId));
  const skippedCount = evidence.summary.counts.skipped;
  if (
    disallowedNamedSkips.length > 0
    || skippedCount > allowedSkipSet.size
  ) {
    return evidenceFailure(
      'case_skipped',
      `${suitePath} skipped required cases${disallowedNamedSkips.length > 0
        ? `: ${disallowedNamedSkips.join(', ')}`
        : ''}`,
      evidence,
    );
  }
  const failed = evidence.cases.filter((item) => item.status === 'failed');
  if (failed.length > 0 || evidence.summary.counts.failed > 0) {
    return evidenceFailure(
      'case_failed',
      `${suitePath} contains failed cases`,
      evidence,
    );
  }
  return {
    ok: true,
    code: null,
    message: null,
    evidence,
    observedCases: evidence.cases.map((item) => item.caseId),
    notRunCases: [...blockedParents, ...blockedChildren],
    strictReady: allowedSkipSet.size === 0,
  };
};

const workflowJobBlock = (workflow, jobName) => {
  const lines = workflow.split(/\r?\n/);
  const start = lines.indexOf(`  ${jobName}:`);
  if (start === -1) return null;
  const next = lines.findIndex((line, index) => (
    index > start && /^  [A-Za-z0-9_-]+:$/.test(line)
  ));
  return lines.slice(start, next === -1 ? undefined : next).join('\n');
};

const isLiteralFalse = (value) => (
  /^false(?:\s+#.*)?$/i.test(value.trim())
);

export const evaluateRequiredWorkflowJob = (
  workflow,
  {
    jobName,
    requiredRun,
  } = {},
) => {
  const failure = (code, message) => ({
    ok: false,
    code,
    message,
    stepCount: null,
  });
  if (
    typeof workflow !== 'string'
    || typeof jobName !== 'string'
    || jobName.trim() === ''
    || typeof requiredRun !== 'string'
    || requiredRun.trim() === ''
  ) {
    return failure(
      'required_job_contract_invalid',
      'required workflow job contract needs workflow text, jobName, and requiredRun',
    );
  }
  const job = workflowJobBlock(workflow, jobName);
  if (!job) {
    return failure('required_job_missing', `required workflow job is missing: ${jobName}`);
  }
  if (/^ {4}if\s*:/m.test(job)) {
    return failure(
      'required_job_conditional',
      `required workflow job is conditional: ${jobName}`,
    );
  }
  const jobContinueOnError = /^ {4}continue-on-error\s*:\s*(.*?)\s*$/m.exec(job);
  if (jobContinueOnError && !isLiteralFalse(jobContinueOnError[1])) {
    return failure(
      'required_job_continue_on_error',
      `required workflow job is allowed to continue on error: ${jobName}`,
    );
  }

  const steps = job.split(/^ {6}- /m).slice(1);
  let foundRequiredRun = false;
  for (const step of steps) {
    const firstLine = step.split(/\r?\n/, 1)[0].trim();
    const label = firstLine || 'unnamed step';
    if (/^ {8}if\s*:/m.test(step)) {
      return failure(
        'required_step_conditional',
        `required workflow step is conditional: ${label}`,
      );
    }
    const continueOnError = /^ {8}continue-on-error\s*:\s*(.*?)\s*$/m.exec(step);
    if (continueOnError && !isLiteralFalse(continueOnError[1])) {
      return failure(
        'required_step_continue_on_error',
        `required workflow step is allowed to continue on error: ${label}`,
      );
    }
    const run = /^ {8}run\s*:\s*(.*?)\s*$/m.exec(step);
    if (run?.[1] === requiredRun) foundRequiredRun = true;
  }
  if (!foundRequiredRun) {
    return failure(
      'required_step_missing',
      `required workflow run command is missing: ${requiredRun}`,
    );
  }
  return {
    ok: true,
    code: null,
    message: null,
    stepCount: steps.length,
  };
};
