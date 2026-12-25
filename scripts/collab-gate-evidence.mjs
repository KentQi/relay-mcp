import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {
  chmod,
  mkdir,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

export const CASE_MANIFEST_RELATIVE_PATH = path.join(
  'scripts',
  'fixtures',
  'collab',
  'collab-gate-cases-v1.json',
);

const sha256Value = (value) => createHash('sha256')
  .update(String(value))
  .digest('hex');

export const SOURCE_BINDING_CONTRACT = 'relay-collab-source-binding-v2';
export const OFFLINE_GATE_SCHEMA_VERSION = 2;
export const OFFLINE_GATE_CONTRACT = 'relay-collab-offline-gate-v2';
export const OFFLINE_GATE_MAX_AGE_MS = 10 * 60_000;
export const OFFLINE_GATE_MAX_CLOCK_SKEW_MS = 60_000;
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

export const EMPTY_SOURCE_STATUS_DIGEST = sha256Value('');
export const GIT_SOURCE_STATUS_ARGS = Object.freeze({
  tracked: Object.freeze([
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=no',
    '--ignore-submodules=none',
  ]),
  workspace: Object.freeze([
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignored=matching',
    '--ignore-submodules=none',
  ]),
});

export const createOfflineEvidenceHeader = ({
  gateNonce,
  gateRunId = randomUUID(),
} = {}) => {
  if (typeof gateNonce !== 'string' || !/^[a-f0-9]{32,128}$/i.test(gateNonce)) {
    throw new Error('offline gate nonce must be 32-128 hexadecimal characters');
  }
  if (typeof gateRunId !== 'string' || !/^[0-9a-f-]{36}$/i.test(gateRunId)) {
    throw new Error('offline gate run id must be a UUID');
  }
  return {
    schemaVersion: OFFLINE_GATE_SCHEMA_VERSION,
    contract: OFFLINE_GATE_CONTRACT,
    gateRunId,
    gateNonce,
  };
};

export const createSourceBinding = ({
  root,
  head,
  tree,
  trackedStatus,
  workspaceStatus,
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
  if (typeof workspaceStatus !== 'string') {
    throw new Error('source binding workspace status must be a string');
  }
  return {
    contract: SOURCE_BINDING_CONTRACT,
    root,
    head,
    tree,
    trackedClean: trackedStatus.length === 0,
    trackedStatusDigest: sha256Value(trackedStatus),
    workspaceClean: workspaceStatus.length === 0,
    workspaceStatusDigest: sha256Value(workspaceStatus),
  };
};

export const isValidSourceBinding = (binding) => (
  binding !== null
  && typeof binding === 'object'
  && !Array.isArray(binding)
  && binding.contract === SOURCE_BINDING_CONTRACT
  && typeof binding.root === 'string'
  && binding.root.trim() !== ''
  && isFullGitObjectId(binding.head)
  && isFullGitObjectId(binding.tree)
  && typeof binding.trackedClean === 'boolean'
  && typeof binding.workspaceClean === 'boolean'
  && typeof binding.trackedStatusDigest === 'string'
  && /^[a-f0-9]{64}$/i.test(binding.trackedStatusDigest)
  && typeof binding.workspaceStatusDigest === 'string'
  && /^[a-f0-9]{64}$/i.test(binding.workspaceStatusDigest)
);

export const isCleanSourceBinding = (binding) => (
  isValidSourceBinding(binding)
  && binding.trackedClean === true
  && binding.workspaceClean === true
  && binding.trackedStatusDigest === EMPTY_SOURCE_STATUS_DIGEST
  && binding.workspaceStatusDigest === EMPTY_SOURCE_STATUS_DIGEST
);

const truncateGitOutput = (value) => String(value || '').trim().slice(0, 500);

export const inspectGitSourceBinding = (repoRoot, { timeoutMs = 60_000 } = {}) => {
  // Use the native resolver so Windows 8.3 short temp paths match fs.promises.realpath.
  const sourceRoot = realpathSync.native(path.resolve(repoRoot));
  const runGit = (args) => spawnSync('git', ['-C', sourceRoot, ...args], {
    cwd: sourceRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const revision = runGit(['rev-parse', 'HEAD', 'HEAD^{tree}']);
  if (revision.status !== 0 || revision.error) {
    throw new Error(
      `cannot resolve current source identity: ${truncateGitOutput(revision.stderr || revision.stdout || revision.error?.message)}`,
    );
  }
  const [head, tree, ...extraRevisions] = String(revision.stdout || '')
    .trim()
    .split(/\r?\n/);
  if (!head || !tree || extraRevisions.length > 0) {
    throw new Error('git rev-parse HEAD and tree returned a damaged value');
  }
  const inspectStatus = (args, label) => {
    const result = runGit(args);
    if (result.status !== 0 || result.error) {
      throw new Error(
        `cannot inspect ${label} source status: ${truncateGitOutput(result.stderr || result.stdout || result.error?.message)}`,
      );
    }
    return String(result.stdout || '');
  };
  const trackedStatus = inspectStatus(GIT_SOURCE_STATUS_ARGS.tracked, 'tracked');
  const workspaceStatus = inspectStatus(GIT_SOURCE_STATUS_ARGS.workspace, 'workspace');
  return createSourceBinding({
    root: sourceRoot,
    head,
    tree,
    trackedStatus,
    workspaceStatus,
  });
};

export const inspectNativeSource = (root, expectedTree = null) => {
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  }).trim();
  git('diff', '--quiet', '--');
  if (git('ls-files', '--others', '--exclude-standard')) {
    throw new Error('Use a separate checkout with no untracked files');
  }
  const head = git('rev-parse', 'HEAD');
  const tree = git('write-tree');
  if (expectedTree !== null) {
    if (!isFullGitObjectId(expectedTree) || tree !== expectedTree) {
      throw new Error('Staged patch does not match the expected tree');
    }
    return { head, tree, mode: 'patch' };
  }
  if (tree !== git('rev-parse', head + '^{tree}')) {
    throw new Error('Commit acceptance does not allow staged changes');
  }
  return { head, tree, mode: 'commit' };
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
  if (!fileExists(manifestPath) || !statFile(manifestPath).isFile()) {
    throw new Error(`collaboration case inventory is missing: ${CASE_MANIFEST_RELATIVE_PATH}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`collaboration case inventory is invalid JSON: ${error?.message || error}`);
  }
  if (manifest?.schemaVersion !== 1 || manifest?.contract !== 'relay-collab-case-inventory-v1') {
    throw new Error('collaboration case inventory has an unsupported contract');
  }
  if (!Array.isArray(manifest.suites) || manifest.suites.length !== COLLAB_GATE_SUITES.length) {
    throw new Error(
      `collaboration case inventory must declare exactly ${COLLAB_GATE_SUITES.length} suites`,
    );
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
  for (const [name, capability] of Object.entries(manifest.capabilities || {})) {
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
  const canonical = canonicalManifest(manifest);
  return {
    ...canonical,
    manifestPath,
    manifestDigest: sha256Value(JSON.stringify(canonical)),
    suiteCount: canonical.suites.length,
    caseCount: allCases.length,
  };
};

// Replaces each suite's registered cases with the cases a full run observed.
// Capabilities and the contract are kept as written; the result must still be
// a loadable inventory, so a renamed capability case is an error, not a silent drop.
export const mergeObservedCaseInventory = (inventory, observedBySuite) => {
  const suitePaths = inventory.suites.map((suite) => suite.path).sort();
  const observedPaths = [...observedBySuite.keys()].sort();
  if (
    suitePaths.length !== observedPaths.length
    || suitePaths.some((suitePath, index) => suitePath !== observedPaths[index])
  ) {
    throw new Error('collaboration case inventory suite set changed');
  }
  const merged = {
    ...inventory,
    suites: inventory.suites.map((suite) => ({
      ...suite,
      cases: [...new Set(observedBySuite.get(suite.path))].sort(),
    })),
  };
  loadCaseInventory({
    readFile: () => JSON.stringify(merged),
    fileExists: () => true,
    statFile: () => ({ isFile: () => true }),
  });
  return merged;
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
  'OS',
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

export const OFFLINE_PROVIDER_COMMANDS = Object.freeze(['codex', 'claude', 'kimi', 'mcode', 'dsh']);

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
    if (observed.join(',') !== OFFLINE_PROVIDER_COMMANDS.join(',')) {
      throw new Error(`offline ${mode} tripwire did not observe every provider`);
    }
    evidence[mode] = observed;
  }
  return evidence;
};

export const OFFLINE_CONTAINMENT = Object.freeze({
  arbitraryExternalExecution: 'not-enforced',
  networkEgress: 'not-enforced',
  realAcceptanceEligible: false,
});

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
  const gitConfig = path.join(root, 'gitconfig');
  const providers = OFFLINE_PROVIDER_COMMANDS;
  await Promise.all([
    mkdir(home, { recursive: true, mode: 0o700 }),
    mkdir(config, { recursive: true, mode: 0o700 }),
    mkdir(cache, { recursive: true, mode: 0o700 }),
    mkdir(data, { recursive: true, mode: 0o700 }),
    mkdir(temp, { recursive: true, mode: 0o700 }),
    mkdir(bin, { recursive: true, mode: 0o700 }),
  ]);
  await writeFile(gitConfig, '', { mode: 0o600 });
  await writeFile(tripwireScript, [
    "import { appendFileSync } from 'node:fs';",
    'const provider = process.argv[2];',
    `if (!${JSON.stringify(providers)}.includes(provider)) process.exit(64);`,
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
    GIT_CONFIG_GLOBAL: gitConfig,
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
    ...OFFLINE_CONTAINMENT,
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
    observedCases: evidence.cases
      .filter((item) => !item.skip)
      .map((item) => item.caseId),
    notRunCases: [...blockedParents, ...blockedChildren],
    strictReady: allowedSkipSet.size === 0,
  };
};

const isLiteralFalse = (value) => (
  /^false(?:\s+#.*)?$/i.test(value.trim())
);

// This restricted parser handles only workflow mappings and step sequences while
// preserving YAML key and scalar quoting semantics needed by the contract guard.
const stripYamlComment = (value) => {
  let quote = null;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote === "'") {
      if (character === "'" && value[index + 1] === "'") {
        index += 1;
      } else if (character === "'") {
        quote = null;
      }
    } else if (quote === '"') {
      if (character === '\\') {
        index += 1;
      } else if (character === '"') {
        quote = null;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '#' && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index);
    }
  }
  return value;
};

const parseYamlQuotedString = (value) => {
  if (value.startsWith('"')) {
    try {
      const decoded = JSON.parse(value);
      return typeof decoded === 'string' ? decoded : null;
    } catch {
      return null;
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return null;
};

const parseYamlScalar = (raw) => {
  const value = stripYamlComment(raw).trim();
  if (value.startsWith('"') || value.startsWith("'")) {
    return {
      raw: value,
      value: parseYamlQuotedString(value),
      quoted: true,
    };
  }
  if (/^false$/i.test(value)) return { raw: value, value: false, quoted: false };
  if (/^true$/i.test(value)) return { raw: value, value: true, quoted: false };
  if (/^(?:null|~)$/i.test(value) || value === '') {
    return { raw: value, value: null, quoted: false };
  }
  return { raw: value, value, quoted: false };
};

const splitYamlMapping = (content) => {
  const trimmed = content.trimEnd();
  if (trimmed === '') return null;
  let keyEnd = -1;
  let key = null;
  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let index = 1; index < trimmed.length; index += 1) {
      const character = trimmed[index];
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        keyEnd = index + 1;
        break;
      }
    }
    if (keyEnd !== -1) key = parseYamlQuotedString(trimmed.slice(0, keyEnd));
  } else if (trimmed.startsWith("'")) {
    for (let index = 1; index < trimmed.length; index += 1) {
      if (trimmed[index] !== "'") continue;
      if (trimmed[index + 1] === "'") {
        index += 1;
      } else {
        keyEnd = index + 1;
        break;
      }
    }
    if (keyEnd !== -1) key = parseYamlQuotedString(trimmed.slice(0, keyEnd));
  } else {
    keyEnd = trimmed.indexOf(':');
    if (keyEnd !== -1) key = trimmed.slice(0, keyEnd).trim();
  }
  if (keyEnd === -1 || typeof key !== 'string' || key === '') return null;
  const remainder = trimmed.slice(keyEnd);
  const colon = remainder.indexOf(':');
  if (colon === -1 || remainder.slice(0, colon).trim() !== '') return null;
  return {
    key,
    value: parseYamlScalar(remainder.slice(colon + 1)),
  };
};

const maskYamlQuotedSegments = (value) => {
  let quote = null;
  let masked = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote === "'") {
      masked += ' ';
      if (character === "'" && value[index + 1] === "'") {
        masked += ' ';
        index += 1;
      } else if (character === "'") {
        quote = null;
      }
    } else if (quote === '"') {
      masked += ' ';
      if (character === '\\') {
        masked += ' ';
        index += 1;
      } else if (character === '"') {
        quote = null;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
      masked += ' ';
    } else {
      masked += character;
    }
  }
  return masked;
};

const hasUnquotedYamlTag = (value) => {
  const mappingColon = value.indexOf(':');
  const keyContext = mappingColon === -1 ? value : value.slice(0, mappingColon);
  if (keyContext.includes('!')) return true;
  if (mappingColon === -1) return false;

  const scalarContext = value.slice(mappingColon + 1);
  for (let index = 0; index < scalarContext.length; index += 1) {
    if (scalarContext[index] !== '!') continue;
    if (scalarContext[index + 1] !== '=') return true;
    const expressionPrefix = scalarContext.slice(0, index).trimEnd();
    if (expressionPrefix === '' || /[({[,:?+-]$/.test(expressionPrefix)) {
      return true;
    }
  }
  return false;
};

const scanWorkflowYamlPreflight = (workflow) => {
  const lines = workflow.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const indentMatch = /^( *)/.exec(line);
    const indent = indentMatch?.[1].length ?? 0;
    if (line.slice(indent).startsWith('\t')) {
      return `workflow line ${index + 1} uses unsupported tab indentation`;
    }
    const content = stripYamlComment(line.slice(indent)).trimEnd();
    const trimmed = content.trim();
    if (trimmed === '') continue;
    if (indent === 0 && /^(?:---|\.\.\.)(?:\s|$)/.test(trimmed)) {
      return `workflow line ${index + 1} uses an unsupported YAML document marker`;
    }
    if (indent === 0 && trimmed.startsWith('%')) {
      return `workflow line ${index + 1} uses an unsupported YAML directive`;
    }
    const unmasked = maskYamlQuotedSegments(content);
    const sequenceAdjusted = content.trim().replace(/^-\s*/, '');
    if (splitYamlMapping(sequenceAdjusted)?.key === '<<') {
      return `workflow line ${index + 1} uses an unsupported YAML merge key`;
    }
    if (
      /(?:^|[\s[{,:])(?:&[A-Za-z0-9_-]+|\*[A-Za-z0-9_-]+)/.test(unmasked)
      || hasUnquotedYamlTag(unmasked)
    ) {
      return `workflow line ${index + 1} uses an unsupported YAML anchor, alias, or tag`;
    }
  }
  return null;
};

const findUnsafeParsedKey = (value, location = 'workflow') => {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const error = findUnsafeParsedKey(item, `${location}[${index}]`);
      if (error) return error;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [key, item] of Object.entries(value)) {
    if (key === '<<' || /^[&*!]/.test(key)) {
      return `${location} contains unsupported YAML key ${key}`;
    }
    const error = findUnsafeParsedKey(item, `${location}.${key}`);
    if (error) return error;
  }
  return null;
};

const validateParsedWorkflowStructure = (parsed) => {
  if (parsed.documentCount !== 1) {
    return 'workflow must contain exactly one YAML document';
  }
  return findUnsafeParsedKey({
    environment: parsed.environment,
    jobs: parsed.jobs,
  });
};

const parseYamlEnvironment = (
  entries,
  headerIndex,
  endIndex,
  label,
) => {
  const header = entries[headerIndex];
  const parsedHeader = header?.invalid ? null : splitYamlMapping(header?.content || '');
  if (!parsedHeader || parsedHeader.key !== 'env') {
    return { error: `${label} env header is invalid`, environment: null };
  }
  if (!['', '{}'].includes(parsedHeader.value.raw)) {
    return { error: `${label} env must use restricted block mapping syntax`, environment: null };
  }
  const environment = {};
  for (const entry of entries.slice(headerIndex + 1, endIndex)) {
    if (entry.indent <= header.indent) break;
    if (entry.indent !== header.indent + 2) {
      return { error: `${label} env contains unsupported nested structure`, environment: null };
    }
    const parsed = entry.invalid ? null : splitYamlMapping(entry.content);
    if (!parsed) {
      return { error: `${label} env entry ${entry.index + 1} is invalid`, environment: null };
    }
    if (parsed.key === '<<' || /^[&*!]/.test(parsed.key)) {
      return { error: `${label} env uses unsupported YAML key ${parsed.key}`, environment: null };
    }
    if (Object.hasOwn(environment, parsed.key)) {
      return { error: `${label} env contains duplicate key ${parsed.key}`, environment: null };
    }
    environment[parsed.key] = parsed.value;
  }
  return { error: null, environment };
};

const parseWorkflowStructure = (workflow) => {
  const preflightError = scanWorkflowYamlPreflight(workflow);
  if (preflightError) {
    return { error: preflightError, jobs: null, environment: null, documentCount: 0 };
  }
  const lines = workflow.replace(/^\uFEFF/, '').split(/\r?\n/);
  const entries = lines.map((line, index) => {
    const indentMatch = /^( *)/.exec(line);
    const indent = indentMatch?.[1].length ?? 0;
    if (line.slice(indent).startsWith('\t')) {
      return { index, indent, content: '', invalid: true };
    }
    const content = stripYamlComment(line.slice(indent)).trimEnd();
    return {
      index,
      indent,
      content,
      invalid: false,
    };
  }).filter((entry) => entry.invalid || entry.content.trim() !== '');
  const invalidEntry = entries.find((entry) => entry.invalid);
  if (invalidEntry) {
    return {
      error: `workflow line ${invalidEntry.index + 1} uses unsupported tab indentation`,
      jobs: null,
      environment: null,
      documentCount: 1,
    };
  }
  const rootEnvironmentHeaders = entries
    .map((entry, entryIndex) => ({ entry, entryIndex }))
    .filter(({ entry }) => (
      entry.indent === 0 && splitYamlMapping(entry.content)?.key === 'env'
    ));
  if (rootEnvironmentHeaders.length > 1) {
    return {
      error: 'workflow has duplicate root env mappings',
      jobs: null,
      environment: null,
      documentCount: 1,
    };
  }
  let environment = {};
  if (rootEnvironmentHeaders.length === 1) {
    const { entry, entryIndex } = rootEnvironmentHeaders[0];
    const nextRoot = entries.findIndex((item, index) => (
      index > entryIndex && item.indent === 0
    ));
    const parsedEnvironment = parseYamlEnvironment(
      entries,
      entryIndex,
      nextRoot === -1 ? entries.length : nextRoot,
      'workflow',
    );
    if (parsedEnvironment.error) {
      return {
        error: parsedEnvironment.error,
        jobs: null,
        environment: null,
        documentCount: 1,
      };
    }
    environment = parsedEnvironment.environment;
  }
  const jobsHeader = entries.find((entry) => (
    entry.indent === 0 && splitYamlMapping(entry.content)?.key === 'jobs'
  ));
  let jobsEntries = entries;
  if (jobsHeader) {
    const jobsStart = entries.findIndex((entry) => entry.index === jobsHeader.index);
    const documentEnd = entries.findIndex((entry, index) => (
      index > jobsStart && entry.indent === 0
    ));
    jobsEntries = entries.slice(
      jobsStart + 1,
      documentEnd === -1 ? undefined : documentEnd,
    );
  } else if (entries.some((entry) => entry.indent === 0)) {
    return {
      error: 'workflow jobs mapping is missing',
      jobs: null,
      environment: null,
      documentCount: 1,
    };
  }
  const jobHeaders = jobsEntries
    .map((entry, entryIndex) => ({ entry, entryIndex }))
    .filter(({ entry }) => entry.indent === 2);
  const jobs = {};
  for (const [jobIndex, { entry, entryIndex }] of jobHeaders.entries()) {
    const parsedHeader = entry.invalid ? null : splitYamlMapping(entry.content);
    if (!parsedHeader) {
      return {
        error: `job header ${entry.index + 1} is invalid`,
        jobs: null,
        environment: null,
        documentCount: 1,
      };
    }
    if (Object.hasOwn(jobs, parsedHeader.key)) {
      return {
        error: `duplicate job: ${parsedHeader.key}`,
        jobs: null,
        environment: null,
        documentCount: 1,
      };
    }
    const nextHeader = jobHeaders[jobIndex + 1]?.entryIndex ?? jobsEntries.length;
    const jobLines = jobsEntries.slice(entryIndex + 1, nextHeader);
    const job = {
      if: undefined,
      continueOnError: undefined,
      env: undefined,
      steps: [],
      stepCount: 0,
      invalid: null,
    };
    for (const property of jobLines.filter((item) => item.indent === 4)) {
      const parsed = property.invalid ? null : splitYamlMapping(property.content);
      if (!parsed) {
        job.invalid = `job ${parsedHeader.key} property ${property.index + 1} is invalid`;
        break;
      }
      if (parsed.key === 'if') {
        if (job.if !== undefined) {
          job.invalid = `job ${parsedHeader.key} has duplicate if keys`;
          break;
        }
        job.if = parsed.value;
      } else if (parsed.key === 'continue-on-error') {
        if (job.continueOnError !== undefined) {
          job.invalid = `job ${parsedHeader.key} has duplicate continue-on-error keys`;
          break;
        }
        job.continueOnError = parsed.value;
      } else if (parsed.key === 'env') {
        if (job.env !== undefined) {
          job.invalid = `job ${parsedHeader.key} has duplicate env keys`;
          break;
        }
        const localIndex = jobLines.findIndex((line) => line.index === property.index);
        const parsedEnvironment = parseYamlEnvironment(
          jobLines,
          localIndex,
          jobLines.length,
          `job ${parsedHeader.key}`,
        );
        if (parsedEnvironment.error) {
          return {
            error: parsedEnvironment.error,
            jobs: null,
            environment: null,
            documentCount: 1,
          };
        }
        job.env = parsedEnvironment.environment;
      }
    }
    if (job.invalid) {
      return {
        error: job.invalid,
        jobs: null,
        environment: null,
        documentCount: 1,
      };
    }
    job.env ||= {};
    const stepHeaders = jobLines
      .map((line, lineIndex) => ({ line, lineIndex }))
      .filter(({ line }) => line.indent === 6 && /^- (?:\S|$)/.test(line.content));
    for (const [stepIndex, { line: stepHeader, lineIndex }] of stepHeaders.entries()) {
      const nextStep = stepHeaders[stepIndex + 1]?.lineIndex ?? jobLines.length;
      const step = {
        name: undefined,
        uses: undefined,
        run: undefined,
        if: undefined,
        continueOnError: undefined,
        env: undefined,
      };
      const mappingLines = [{
        ...stepHeader,
        indent: 8,
        content: stepHeader.content.slice(2),
      }];
      const stepEntries = jobLines.slice(lineIndex, nextStep);
      for (const line of jobLines.slice(lineIndex + 1, nextStep)) {
        if (line.indent === 8) mappingLines.push(line);
      }
      for (const mappingLine of mappingLines) {
        if (mappingLine.content.trim() === '') continue;
        const parsed = mappingLine.invalid ? null : splitYamlMapping(mappingLine.content);
        if (!parsed) {
          return {
            error: `job ${parsedHeader.key} step ${stepIndex} has an invalid property`,
            jobs: null,
            environment: null,
            documentCount: 1,
          };
        }
        const field = {
          name: 'name',
          uses: 'uses',
          run: 'run',
          if: 'if',
          'continue-on-error': 'continueOnError',
          env: 'env',
        }[parsed.key];
        if (!field) continue;
        if (step[field] !== undefined) {
          return {
            error: `job ${parsedHeader.key} step ${stepIndex} has duplicate ${parsed.key} keys`,
            jobs: null,
            environment: null,
            documentCount: 1,
          };
        }
        if (field === 'env') {
          const localIndex = stepEntries.findIndex((line) => (
            line.index === mappingLine.index
          ));
          const parsedEnvironment = parseYamlEnvironment(
            stepEntries,
            localIndex,
            stepEntries.length,
            `job ${parsedHeader.key} step ${stepIndex}`,
          );
          if (parsedEnvironment.error) {
            return {
              error: parsedEnvironment.error,
              jobs: null,
              environment: null,
              documentCount: 1,
            };
          }
          step.env = parsedEnvironment.environment;
        } else {
          step[field] = parsed.value;
        }
      }
      step.env ||= {};
      job.steps.push(step);
    }
    job.stepCount = job.steps.length;
    jobs[parsedHeader.key] = job;
  }
  return {
    error: null,
    jobs,
    environment,
    documentCount: 1,
  };
};

const workflowStepLabel = (step, index) => (
  step.name?.value
  || step.uses?.value
  || step.run?.value
  || `step ${index}`
);

const requiredStepMatches = (actual, required) => {
  if (required.name !== undefined && actual.name?.value !== required.name) return false;
  if (required.uses !== undefined && actual.uses?.value !== required.uses) return false;
  if (required.run !== undefined && actual.run?.value !== required.run) return false;
  return true;
};

export const evaluateRequiredWorkflowJob = (
  workflow,
  {
    jobName,
    requiredRun,
    requiredSteps = null,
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
    || (
      (typeof requiredRun !== 'string' || requiredRun.trim() === '')
      && (!Array.isArray(requiredSteps) || requiredSteps.length === 0)
    )
  ) {
    return failure(
      'required_job_contract_invalid',
      'required workflow job contract needs workflow text, jobName, and required steps',
    );
  }
  const parsedWorkflow = parseWorkflowStructure(workflow);
  if (parsedWorkflow.error) {
    return failure('required_workflow_yaml_invalid', parsedWorkflow.error);
  }
  const parsedStructureError = validateParsedWorkflowStructure(parsedWorkflow);
  if (parsedStructureError) {
    return failure('required_workflow_yaml_invalid', parsedStructureError);
  }
  const job = parsedWorkflow.jobs[jobName];
  if (!job) {
    return failure('required_job_missing', `required workflow job is missing: ${jobName}`);
  }
  if (job.if !== undefined) {
    return failure(
      'required_job_conditional',
      `required workflow job is conditional: ${jobName}`,
    );
  }
  if (job.continueOnError && !isLiteralFalse(job.continueOnError.raw)) {
    return failure(
      'required_job_continue_on_error',
      `required workflow job is allowed to continue on error: ${jobName}`,
    );
  }

  if (Array.isArray(requiredSteps)) {
    if (job.steps.length !== requiredSteps.length) {
      return failure(
        'required_step_count_mismatch',
        `${jobName} has ${job.steps.length} steps; expected ${requiredSteps.length}`,
      );
    }
    for (const [index, required] of requiredSteps.entries()) {
      const step = job.steps[index];
      const label = workflowStepLabel(step, index);
      if (!requiredStepMatches(step, required)) {
        return failure(
          'required_step_missing',
          `required workflow step is missing or changed: ${jobName} step ${index}`,
        );
      }
      if (step.continueOnError && !isLiteralFalse(step.continueOnError.raw)) {
        return failure(
          'required_step_continue_on_error',
          `required workflow step is allowed to continue on error: ${label}`,
        );
      }
      if (required.if === undefined) {
        if (step.if !== undefined) {
          return failure(
            'required_step_conditional',
            `required workflow step is conditional: ${label}`,
          );
        }
      } else if (step.if?.value !== required.if) {
        return failure(
          'required_step_conditional',
          `required workflow step condition changed: ${label}`,
        );
      }
      if (Array.isArray(required.environmentAllowlist)) {
        const allowedEnvironment = new Set(required.environmentAllowlist);
        const inheritedEnvironment = [
          ['workflow', parsedWorkflow.environment],
          [`job ${jobName}`, job.env],
          [label, step.env],
        ];
        for (const [scope, environment] of inheritedEnvironment) {
          const disallowedKey = Object.keys(environment || {})
            .find((key) => !allowedEnvironment.has(key));
          if (disallowedKey) {
            return failure(
              'required_step_environment_injection',
              `${label} inherits disallowed env ${disallowedKey} from ${scope}`,
            );
          }
        }
      }
    }
    return {
      ok: true,
      code: null,
      message: null,
      stepCount: job.stepCount,
    };
  }

  let foundRequiredRun = false;
  for (const [index, step] of job.steps.entries()) {
    const label = workflowStepLabel(step, index);
    if (step.if !== undefined) {
      return failure(
        'required_step_conditional',
        `required workflow step is conditional: ${label}`,
      );
    }
    if (step.continueOnError && !isLiteralFalse(step.continueOnError.raw)) {
      return failure(
        'required_step_continue_on_error',
        `required workflow step is allowed to continue on error: ${label}`,
      );
    }
    if (step.run?.value === requiredRun) foundRequiredRun = true;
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
    stepCount: job.stepCount,
  };
};
