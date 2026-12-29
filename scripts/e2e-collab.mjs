#!/usr/bin/env node
// P8 real three-harness acceptance. This runner enters collaboration through
// the public relay_collab CLI wrapped by the local collaboration host. Offline
// profile checks use the host loader with injected probes, and no provider starts
// unless --real plus the full acceptance gate are explicit.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainEntry } from '../src/main-entry.mjs';
import {
  COLLAB_GATE_SUITES,
  OFFLINE_CONTAINMENT,
  OFFLINE_PROVIDER_COMMANDS,
  OFFLINE_GATE_CONTRACT,
  OFFLINE_GATE_MAX_AGE_MS,
  OFFLINE_GATE_MAX_CLOCK_SKEW_MS,
  OFFLINE_GATE_SCHEMA_VERSION,
  SOURCE_BINDING_CONTRACT,
  capabilityStatusesForPlatform,
  createOfflineEvidenceHeader,
  createOfflineExecutionEnvironment,
  createSourceBinding,
  evaluateProcessCleanup,
  inspectGitSourceBinding,
  isCleanSourceBinding,
  isFullGitObjectId,
  isValidSourceBinding,
  loadCaseInventory,
} from './collab-gate-evidence.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const CLI_PATH = path.join(ROOT, 'src', 'cli.mjs');
const HOST_PATH = path.join(ROOT, 'src', 'engines', 'collab', 'host.mjs');
const DEFAULT_ACTION_TIMEOUT_MS = 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 90 * 60_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 10 * 60_000;
const REPORT_SCHEMA_VERSION = 1;
const MAX_OFFLINE_GATE_EVIDENCE_BYTES = 4 * 1024 * 1024;
const USER_BROKER = 'acceptance-user';
const RUNNER_PUBLIC_ACTIONS = Object.freeze([
  'start',
  'status',
  'inbox',
  'authorize',
  'cancel',
]);
const runnerActionAllowed = (action) => RUNNER_PUBLIC_ACTIONS.includes(action);
const PERMISSION_ALLOW_MARKER = 'acceptance-allowed-marker.txt';
const PERMISSION_DENY_MARKER = 'acceptance-denied-marker.txt';
const INITIATOR_BROKERS = Object.freeze({
  codex: 'codex-initiator',
  kimi: 'kimi-initiator',
  claude: 'claude-initiator',
});
const OFFICIAL_ADAPTER_FACTORY = Object.freeze({
  codex: 'codex-app-server',
  kimi: 'kimi-acp',
  claude: 'claude-permission-host',
});
const OFFICIAL_EVIDENCE_ORIGINS = Object.freeze({
  codex: 'https://learn.chatgpt.com',
  kimi: 'https://moonshotai.github.io',
  claude: 'https://code.claude.com',
});
const PROVIDER_PROFILE_FIELDS = Object.freeze([
  'status',
  'version',
  'verified',
  'evidenceRef',
  'operations',
  'models',
  'supportsEffort',
  'efforts',
  'transport',
  'authentication',
  'catalogEvidenceRef',
  'modelEfforts',
  'defaultModel',
  'defaultEffort',
  'effectiveConfigurations',
  'configurationEvidenceRef',
]);
const PROVIDER_PROFILE_RULES = Object.freeze({
  codex: Object.freeze({
    factory: OFFICIAL_ADAPTER_FACTORY.codex,
    transport: 'app-server',
    entryFields: Object.freeze(['binary', 'profile', 'permissionProfile']),
    profileFields: Object.freeze([...PROVIDER_PROFILE_FIELDS, 'ok', 'permissionProfile']),
  }),
  kimi: Object.freeze({
    factory: OFFICIAL_ADAPTER_FACTORY.kimi,
    transport: 'kimi-acp-jsonl',
    entryFields: Object.freeze(['binary', 'profile']),
    profileFields: Object.freeze([...PROVIDER_PROFILE_FIELDS, 'ok']),
  }),
  claude: Object.freeze({
    factory: OFFICIAL_ADAPTER_FACTORY.claude,
    transport: 'permission-host-stream-json',
    entryFields: Object.freeze(['binary', 'profile']),
    profileFields: Object.freeze([...PROVIDER_PROFILE_FIELDS, 'allowedTools']),
  }),
});
const REQUIRED_PROVIDER_OPERATIONS = Object.freeze([
  'probe',
  'openSession',
  'startTurn',
  'readEvents',
  'closeSession',
]);
const PRIVATE_PROFILE_MODE = 0o600;
const MAX_PROVIDER_PROFILE_BYTES = 1024 * 1024;
const SENSITIVE_FIELD_PARTS = Object.freeze([
  'apikey',
  'accesskey',
  'credential',
  'password',
  'passwd',
  'privatekey',
  'secret',
  'token',
]);
const P8_PREREQUISITES = Object.freeze([
  Object.freeze({
    code: 'kimi_tool_isolation_unavailable',
    kind: 'architecture',
    requirement: 'route every Kimi reverse fs/terminal handler through the Relay execution fence with no local fallback',
  }),
  Object.freeze({
    code: 'codex_external_provider_boundary_missing',
    kind: 'architecture',
    requirement: 'provide a sandbox-external credential broker and destination proxy for Codex provider egress',
  }),
  Object.freeze({
    code: 'claude_official_egress_blocked',
    kind: 'architecture',
    requirement: 'permit only the official Claude provider destination while retaining the Relay permission-host fence',
  }),
  Object.freeze({
    code: 'provider_profiles_required',
    kind: 'user_input',
    requirement: 'provide a 0600 private profile bound to installed binaries, measured versions, authentication evidence, models, and efforts',
  }),
]);
const PARTICIPANTS = Object.freeze({
  codex: {
    participantId: 'codex-participant',
    adapterId: 'codex',
    brokerId: 'codex-participant',
  },
  kimi: {
    participantId: 'kimi-participant',
    adapterId: 'kimi-code',
    brokerId: 'kimi-participant',
  },
  claude: {
    participantId: 'claude-participant',
    adapterId: 'claude-code-permission-host',
    brokerId: 'claude-participant',
  },
});

const E1_SCHEDULE_NODES = Object.freeze({
  plan: Object.freeze({
    nodeId: 'e1-claude-plan',
    participantId: PARTICIPANTS.claude.participantId,
    dependsOn: Object.freeze([]),
  }),
  backend: Object.freeze({
    nodeId: 'e1-codex-backend',
    participantId: PARTICIPANTS.codex.participantId,
    dependsOn: Object.freeze(['e1-claude-plan']),
  }),
  frontend: Object.freeze({
    nodeId: 'e1-kimi-frontend',
    participantId: PARTICIPANTS.kimi.participantId,
    dependsOn: Object.freeze(['e1-claude-plan']),
  }),
  audit: Object.freeze({
    nodeId: 'e1-claude-audit',
    participantId: PARTICIPANTS.claude.participantId,
    dependsOn: Object.freeze(['e1-claude-plan']),
  }),
  integrate: Object.freeze({
    nodeId: 'e1-codex-integrate',
    participantId: PARTICIPANTS.codex.participantId,
    dependsOn: Object.freeze([
      'e1-claude-plan',
      'e1-codex-backend',
      'e1-kimi-frontend',
      'e1-claude-audit',
    ]),
  }),
  review: Object.freeze({
    nodeId: 'e1-claude-verify-review',
    participantId: PARTICIPANTS.claude.participantId,
    dependsOn: Object.freeze(['e1-codex-integrate']),
  }),
});

const CONTROLLER_DEPENDENCIES = Object.freeze({
  managedInitiator: Object.freeze({
    status: 'required',
    module: 'src/engines/collab/managed-initiator.mjs',
    exports: Object.freeze([
      'createManagedInitiator',
      'managedInitiatorInput',
      'normalizeInitiatorReply',
    ]),
    authoritativeFields: Object.freeze([
      'start.details.returnTo.kind',
      'run.managedInitiator.node.nodeId',
      'turn.purpose',
      'turn.callRef',
      'turn.inputSnapshot.messageIds',
      'turn.adapterEvidence',
      'turn.initiatorAction',
      'turn.initiatorReceipt',
      'message.processedByTurn',
    ]),
    contract: Object.freeze({
      hostBinding: 'initiator.managedParticipantId === configured participantId',
      startReceipt: "details.returnTo.kind === 'managed'",
      controlNode: 'run.managedInitiator.node is persisted outside public run.nodes',
      resultMessageRecipient: 'run.initiatorId',
      processedMessageBinding: 'message.processedByTurn === turn.turnId',
      inputBinding: 'turn.inputSnapshot.messageIds includes message.messageId',
      executionBinding: "turn.purpose === 'initiator', turn.callRef, and provider session/output evidence",
    }),
  }),
  managedFinalize: Object.freeze({
    status: 'required',
    module: 'src/engines/collab/finalize.mjs',
    exports: Object.freeze(['CollabFinalizer', 'collabFinalizeId']),
    contract: Object.freeze({
      candidateBinding: 'candidateId + sha256 evidenceDigest + expected candidate tree',
      operationBinding: 'one stable finalizeId across confirm, publish, and completion',
      publicationEvidence: 'code and control SHAs for worktree mode, maintenance evidence for result mode',
    }),
  }),
});

const REQUIRED_REPORT_KEYS = Object.freeze([
  'readiness',
  'versions',
  'capabilities',
  'runs',
  'dispatchEdges',
  'dialogueDirections',
  'parallelism',
  'recovery',
  'modelEffort',
  'permissions',
  'cancel',
  'artifacts',
  'acceptance',
  'blockers',
  'evidenceIndex',
]);
const OFFLINE_REQUIRED_SUITES = Object.freeze(COLLAB_GATE_SUITES.map((suite) => ({
  label: suite.label,
  path: suite.path,
})));
const CASE_INVENTORY = loadCaseInventory({ root: ROOT });

const REQUIRED_SOURCE_FILES = Object.freeze([
  'scripts/smoke-collab.mjs',
  'src/engines/collab/host.mjs',
  'src/engines/collab/managed-initiator.mjs',
  'src/engines/collab/runtime.mjs',
  'src/engines/collab/finalize.mjs',
  'src/engines/collab/adapters/codex-app-server.mjs',
  'src/engines/collab/adapters/claude-permission-host.mjs',
  'src/engines/collab/adapters/acp.mjs',
  'src/engines/collab/adapters/kimi-acp.mjs',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sha256 = (value) => createHash('sha256')
  .update(Buffer.isBuffer(value) ? value : String(value))
  .digest('hex');

const jsonClone = (value) =>
  JSON.parse(JSON.stringify(value));

const normalizeSensitiveKey = (value) =>
  String(value).toLowerCase().replace(/[^a-z0-9]/g, '');

const isSensitiveKey = (value) => {
  const normalized = normalizeSensitiveKey(value);
  return SENSITIVE_FIELD_PARTS.some((part) => normalized.includes(part));
};

const sanitizeStringScalar = (value) => String(value ?? '')
  .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
  .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
  .replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  .replace(/\b(?:ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
  .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
  .replace(
    /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\b["']?\s*[:=]\s*)"(?:\\.|[^"\\])*"/gi,
    '$1"[redacted]"',
  )
  .replace(
    /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\b["']?\s*[:=]\s*)'(?:\\.|[^'\\])*'/gi,
    "$1'[redacted]'",
  )
  .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\b\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');

const matchingJsonEnd = (text, start) => {
  const stack = [];
  let quote = null;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '{' || character === '[') {
      stack.push(character === '{' ? '}' : ']');
      continue;
    }
    if (character === '}' || character === ']') {
      if (stack.pop() !== character) return null;
      if (stack.length === 0) return index;
    }
  }
  return null;
};

const sanitizeEmbeddedJsonContainers = (value) => {
  const text = String(value ?? '');
  let cursor = 0;
  let index = 0;
  const parts = [];
  while (index < text.length) {
    if (text[index] !== '{' && text[index] !== '[') {
      index += 1;
      continue;
    }
    const end = matchingJsonEnd(text, index);
    if (end === null) {
      index += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(text.slice(index, end + 1));
      if (parsed !== null && typeof parsed === 'object') {
        parts.push(text.slice(cursor, index));
        parts.push(JSON.stringify(sanitizeDeep(parsed)));
        cursor = end + 1;
        index = end + 1;
        continue;
      }
    } catch {
      // Continue scanning after this candidate; diagnostics may contain several fragments.
    }
    index += 1;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
};

const sanitizeString = (value) => {
  const text = String(value ?? '');
  return sanitizeStringScalar(sanitizeEmbeddedJsonContainers(text));
};

const sanitizeDeep = (value, seen = new WeakSet()) => {
  if (typeof value === 'string') return sanitizeString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveKey(key) ? '[redacted]' : sanitizeDeep(item, seen),
    ]),
  );
};

const safeMessage = (value, limit = 2_000) =>
  sanitizeString(value).slice(0, limit);

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const firstString = (value, keys) => {
  if (!isObject(value)) return null;
  for (const key of keys) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key];
  }
  return null;
};

const walkJson = (value, visit, seen = new WeakSet()) => {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  visit(value);
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, visit, seen);
  } else {
    for (const item of Object.values(value)) walkJson(item, visit, seen);
  }
};

const findFirstValue = (value, predicate) => {
  let found;
  walkJson(value, (item) => {
    if (found === undefined && predicate(item)) found = item;
  });
  return found;
};

const findStringValue = (value, key) => {
  const found = findFirstValue(value, (item) => (
    isObject(item)
    && Object.prototype.hasOwnProperty.call(item, key)
    && typeof item[key] === 'string'
    && item[key].trim() !== ''
  ));
  return found?.[key] || null;
};

const normalizeComparablePath = (value) =>
  path.resolve(String(value)).replaceAll('\\', '/');

const isInside = (parent, child) => {
  const relation = path.relative(path.resolve(parent), path.resolve(child));
  return relation === ''
    || (
      relation !== '..'
      && !relation.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relation)
    );
};

const caseSetDigest = (names) => sha256(JSON.stringify([...names]));

const auditPreProviderBinding = ({
  offlinePreflight,
  sourceBinding,
  profileInspection,
  expectedProfileDigest,
}) => {
  const expectedSource = offlinePreflight?.sourceBinding?.end;
  if (
    offlinePreflight?.status !== 'verified'
    || offlinePreflight.gateNonceVerified !== true
    || !isObject(expectedSource)
  ) {
    return {
      status: 'blocked',
      code: 'offline_gate_binding_invalid',
      message: 'offline gate nonce or source binding is unavailable before provider start',
    };
  }
  if (!isValidSourceBinding(sourceBinding)) {
    return {
      status: 'blocked',
      code: 'offline_gate_source_binding_invalid',
      message: 'current source binding is malformed before provider start',
    };
  }
  if (sourceBinding.root !== expectedSource.root) {
    return {
      status: 'blocked',
      code: 'offline_gate_source_invalid',
      message: 'current source root does not match the offline gate binding',
    };
  }
  if (!isCleanSourceBinding(sourceBinding)) {
    return {
      status: 'blocked',
      code: 'offline_gate_source_dirty',
      message: 'current source checkout is not clean before provider start',
    };
  }
  if (
    sourceBinding.head !== expectedSource.head
    || sourceBinding.tree !== expectedSource.tree
  ) {
    return {
      status: 'blocked',
      code: 'offline_gate_source_changed',
      message: 'source HEAD or tree changed after the offline gate',
    };
  }
  const profileDigest = profileInspection?.profileDigest;
  if (
    profileInspection?.status !== 'ready'
    || typeof profileDigest !== 'string'
    || !/^[a-f0-9]{64}$/i.test(profileDigest)
  ) {
    return {
      status: 'blocked',
      code: 'offline_gate_profile_invalid',
      message: 'provider profile is not ready before provider start',
    };
  }
  if (profileDigest !== expectedProfileDigest) {
    return {
      status: 'blocked',
      code: 'offline_gate_profile_changed',
      message: 'provider profile changed after readiness inspection',
    };
  }
  return {
    status: 'verified',
    code: null,
    message: null,
    sourceRoot: sourceBinding.root,
    sourceHead: sourceBinding.head,
    sourceTree: sourceBinding.tree,
    profileDigest,
    trackedClean: true,
    workspaceClean: true,
  };
};

const auditSuiteCaseEvidence = (suite) => {
  const evidence = suite?.caseEvidence;
  if (
    !isObject(evidence)
    || evidence.contract !== 'relay-collab-node-test-runner-v1'
    || evidence.manifestContract !== 'relay-collab-case-inventory-v1'
  ) {
    return {
      code: 'offline_gate_case_evidence_invalid',
      message: `${suite?.path || 'suite'} has no compatible case evidence`,
    };
  }
  const expected = Array.isArray(evidence.expectedCases)
    ? evidence.expectedCases
    : [];
  const declared = CASE_INVENTORY.suites.find(
    (declaredSuite) => declaredSuite.path === suite.path,
  )?.cases;
  const observed = Array.isArray(evidence.observedCases)
    ? evidence.observedCases
    : [];
  const notRun = Array.isArray(evidence.notRunCases)
    ? evidence.notRunCases
    : [];
  if (expected.length === 0 || observed.length === 0) {
    return {
      code: 'offline_gate_case_set_empty',
      message: `${suite.path} has an empty required case set`,
    };
  }
  const expectedSet = new Set(expected);
  const observedSet = new Set(observed);
  const duplicateExpected = expected.filter(
    (name, index) => expected.indexOf(name) !== index,
  );
  const duplicateObserved = observed.filter(
    (name, index) => observed.indexOf(name) !== index,
  );
  const notRunSet = new Set(notRun);
  const missing = expected.filter(
    (name) => !observedSet.has(name) && !notRunSet.has(name),
  );
  const unexpected = observed.filter((name) => !expectedSet.has(name));
  const invalidNotRun = notRun.filter((name) => !expectedSet.has(name));
  const overlap = observed.filter((name) => notRunSet.has(name));
  const digest = caseSetDigest(expected);
  if (
    !Array.isArray(declared)
    || declared.length !== expected.length
    || declared.some((name, index) => name !== expected[index])
    || expectedSet.size !== expected.length
    || observedSet.size !== observed.length
    || duplicateExpected.length > 0
    || duplicateObserved.length > 0
    || missing.length > 0
    || unexpected.length > 0
    || invalidNotRun.length > 0
    || overlap.length > 0
    || evidence.caseSetDigest !== digest
    || typeof evidence.strictReady !== 'boolean'
    || (notRun.length === 0) !== (evidence.strictReady === true)
  ) {
    return {
      code: 'offline_gate_case_set_invalid',
      message: `${suite.path} case evidence is incomplete, duplicated, or changed`,
    };
  }
  return null;
};

const auditLaunchAccounting = (value) => {
  const accounting = value?.launchAccounting;
  if (
    !isObject(accounting)
    || accounting.contract !== 'relay-collab-launch-accounting-v1'
    || accounting.environmentPolicy !== 'explicit-allowlist-v1'
    || accounting.temporaryHome !== true
    || accounting.sensitiveEnvironmentInherited !== false
    || accounting.suiteRunnerLaunches !== OFFLINE_REQUIRED_SUITES.length
    || accounting.canaries?.sensitiveControlDetected !== true
    || !['path', 'absolute'].every((mode) => (
      JSON.stringify(accounting.canaries[mode]) === JSON.stringify(OFFLINE_PROVIDER_COMMANDS)
    ))
    || accounting.providerCommandsIntercepted !== OFFLINE_PROVIDER_COMMANDS.length
    || accounting.providerLaunchAttempts !== 0
    || accounting.arbitraryExternalExecution !== 'not-enforced'
    || accounting.networkEgress !== 'not-enforced'
    || typeof accounting.realAcceptanceEligible !== 'boolean'
    || accounting.realAcceptanceStarted !== false
  ) {
    return {
      code: 'offline_gate_launch_accounting_invalid',
      message: 'launch accounting is missing, changed, or reports a provider run',
    };
  }
  return null;
};

const auditCapabilityEvidence = (suites) => {
  const negativeCases = Object.values(CASE_INVENTORY.capabilities)
    .flatMap((capability) => capability.negativeCases);
  for (const caseId of negativeCases) {
    const suite = suites.find((item) => item?.caseEvidence?.expectedCases?.includes(caseId));
    if (
      !suite
      || !suite.caseEvidence.observedCases.includes(caseId)
      || suite.caseEvidence.notRunCases.includes(caseId)
    ) {
      return {
        code: 'offline_gate_negative_case_missing',
        message: `capability negative control did not execute: ${caseId}`,
      };
    }
  }
  return null;
};

const discoverSourceRoots = async ({ run = runProcess } = {}) => {
  const result = await run(
    'git',
    ['-C', ROOT, 'worktree', 'list', '--porcelain'],
    {
      cwd: ROOT,
      timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
    },
  );
  if (result.code !== 0) {
    throw new Error(
      `git worktree list failed: ${safeMessage(result.stderr || result.stdout || `exit ${result.code ?? 1}`)}`,
    );
  }
  const roots = new Set([await realpath(ROOT)]);
  const candidates = String(result.stdout || '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  if (candidates.length === 0 || candidates.some((candidate) => candidate.trim() === '')) {
    throw new Error('git worktree list output is damaged');
  }
  for (const candidate of candidates) {
    const canonical = await realpath(candidate).catch((error) => {
      throw new Error(
        `cannot canonicalize worktree candidate ${candidate}: ${safeMessage(error?.message || error)}`,
      );
    });
    roots.add(canonical);
  }
  return [...roots];
};

export const validateOfflineGateEvidence = async (value, {
  expectedNonce = null,
  expectedHead = null,
  expectedTree = null,
  expectedSourceRoot = null,
  expectedSourceStart = null,
  expectedSourceEnd = null,
  suiteDigests = null,
  now = Date.now(),
} = {}) => {
  let failure = null;
  const fail = (code, message) => {
    failure ||= { code, message };
  };
  if (value?.schemaVersion !== OFFLINE_GATE_SCHEMA_VERSION) {
    fail('offline_gate_schema_invalid', `schemaVersion must be ${OFFLINE_GATE_SCHEMA_VERSION}`);
  } else if (value?.contract !== OFFLINE_GATE_CONTRACT) {
    fail('offline_gate_contract_invalid', `contract must be ${OFFLINE_GATE_CONTRACT}`);
  } else if (
    value?.status !== 'passed'
    || value?.providerRunsStarted !== false
    || value?.realAcceptanceStarted !== false
  ) {
    fail('offline_gate_status_invalid', 'gate evidence must be passed with no provider or real run started');
  } else if (value.mode !== 'strict') {
    fail('offline_gate_mode_invalid', 'real acceptance requires a fresh strict offline gate');
  }

  if (!failure) {
    if (
      typeof value.gateNonce !== 'string'
      || !/^[a-f0-9]{32,128}$/i.test(value.gateNonce)
      || value.gateNonce !== expectedNonce
    ) {
      fail('offline_gate_binding_invalid', 'gateNonce does not match this parent gate invocation');
    }
    if (
      typeof value.sourceHead !== 'string'
      || !isFullGitObjectId(value.sourceHead)
      || value.sourceHead !== expectedHead
    ) {
      fail('offline_gate_head_invalid', 'sourceHead does not match the current repository HEAD');
    }
    if (
      typeof value.sourceRoot !== 'string'
      || value.sourceRoot !== expectedSourceRoot
    ) {
      fail('offline_gate_source_invalid', 'sourceRoot does not match the current repository root');
    }
    if (
      typeof value.sourceTree !== 'string'
      || !isFullGitObjectId(value.sourceTree)
      || value.sourceTree !== expectedTree
    ) {
      fail('offline_gate_tree_invalid', 'sourceTree does not match the current repository tree');
    }
    if (typeof value.gateRunId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.gateRunId)) {
      fail('offline_gate_run_invalid', 'gateRunId must be a UUID');
    }
  }

  const sourceBinding = value?.sourceBinding;
  const sourceStart = sourceBinding?.start;
  const sourceEnd = sourceBinding?.end;
  const bindingShapeValid = (
    isObject(sourceBinding)
    && sourceBinding.contract === SOURCE_BINDING_CONTRACT
    && isValidSourceBinding(sourceStart)
    && isValidSourceBinding(sourceEnd)
  );
  if (!bindingShapeValid) {
    fail(
      'offline_gate_source_binding_invalid',
      'sourceBinding is missing or malformed',
    );
  } else if (
    sourceBinding.root !== expectedSourceRoot
    || sourceStart.root !== expectedSourceRoot
    || sourceEnd.root !== expectedSourceRoot
  ) {
    fail('offline_gate_source_invalid', 'sourceBinding root does not match the current repository root');
  } else {
    if (
      value.sourceTrackedClean !== true
      || value.sourceWorkspaceClean !== true
      || !isCleanSourceBinding(sourceStart)
      || !isCleanSourceBinding(sourceEnd)
    ) {
      fail(
        'offline_gate_source_dirty',
        'use a clean checkout without modified, untracked, or ignored files before and after the current gate',
      );
    } else if (
      sourceStart.head !== sourceEnd.head
      || sourceStart.tree !== sourceEnd.tree
      || (
        expectedSourceStart
        && (
          sourceStart.head !== expectedSourceStart.head
          || sourceStart.tree !== expectedSourceStart.tree
        )
      )
      || (
        expectedSourceEnd
        && (
          sourceEnd.head !== expectedSourceEnd.head
          || sourceEnd.tree !== expectedSourceEnd.tree
        )
      )
    ) {
      fail(
        'offline_gate_source_changed',
        'source HEAD or tree changed across the current gate',
      );
    } else if (
      value.sourceHead !== sourceEnd.head
      || sourceEnd.head !== expectedHead
    ) {
      fail('offline_gate_head_invalid', 'sourceBinding HEAD does not match the current repository HEAD');
    } else if (
      value.sourceTree !== sourceEnd.tree
      || sourceEnd.tree !== expectedTree
    ) {
      fail('offline_gate_tree_invalid', 'sourceBinding tree does not match the current repository tree');
    }
  }

  const gateStartedMs = Date.parse(value?.gateStartedAt);
  const generatedMs = Date.parse(value?.generatedAt);
  if (!Number.isFinite(gateStartedMs) || !Number.isFinite(generatedMs)) {
    fail('offline_gate_time_invalid', 'gateStartedAt and generatedAt must be ISO timestamps');
  } else if (generatedMs < gateStartedMs) {
    fail('offline_gate_time_invalid', 'generatedAt precedes gateStartedAt');
  } else if (
    now - generatedMs > OFFLINE_GATE_MAX_AGE_MS
    || generatedMs - now > OFFLINE_GATE_MAX_CLOCK_SKEW_MS
  ) {
    fail('offline_gate_stale', 'gate evidence is stale or from the future');
  }

  const suites = Array.isArray(value?.suites) ? value.suites : [];
  const expected = new Map(OFFLINE_REQUIRED_SUITES.map((suite) => [suite.path, suite.label]));
  const observedPaths = suites.map((suite) => suite?.path);
  const duplicates = observedPaths.filter((item, index) => observedPaths.indexOf(item) !== index);
  const observed = new Map(suites.map((suite) => [suite?.path, suite]));
  const missing = OFFLINE_REQUIRED_SUITES.filter((suite) => !observed.has(suite.path));
  const unexpected = suites.filter((suite) => !expected.has(suite?.path));
  const mismatched = [];
  if (suites.length !== OFFLINE_REQUIRED_SUITES.length) {
    fail('offline_gate_suite_count_invalid', 'gate evidence does not contain the exact suite manifest');
  }
  if (duplicates.length > 0 || missing.length > 0 || unexpected.length > 0) {
    fail('offline_gate_suite_manifest_invalid', 'suite manifest is incomplete, duplicated, or contains extras');
  }
  for (const expectedSuite of OFFLINE_REQUIRED_SUITES) {
    const item = observed.get(expectedSuite.path);
    if (!item) continue;
    const cleanup = evaluateProcessCleanup({ suitePath: expectedSuite.path, cleanup: item.cleanup });
    if (!cleanup.ok) fail('offline_gate_cleanup_invalid', cleanup.message);
    const caseFailure = auditSuiteCaseEvidence(item);
    if (caseFailure) {
      fail(caseFailure.code, caseFailure.message);
      mismatched.push(expectedSuite.path);
      continue;
    }
    const startedMs = Date.parse(item.startedAt);
    const finishedMs = Date.parse(item.finishedAt);
    const currentDigest = suiteDigests?.get?.(expectedSuite.path) || null;
    if (
      item.label !== expectedSuite.label
      || item.status !== 'passed'
      || item.result?.exitCode !== 0
      || item.result?.signal !== null
      || item.result?.timedOut !== false
      || !/^[a-f0-9]{64}$/i.test(String(item.fileSha256 || ''))
      || !/^[a-f0-9]{64}$/i.test(String(item.outputSha256 || ''))
      || !Number.isSafeInteger(item.outputBytes)
      || item.outputBytes < 0
    ) {
      mismatched.push(expectedSuite.path);
      continue;
    }
    if (!currentDigest || currentDigest !== item.fileSha256) {
      fail('offline_gate_suite_digest_invalid', `${expectedSuite.path} does not match the current file digest`);
    }
    if (
      !Number.isFinite(startedMs)
      || !Number.isFinite(finishedMs)
      || startedMs < gateStartedMs
      || finishedMs < startedMs
      || finishedMs > generatedMs
      || !Number.isSafeInteger(item.durationMs)
      || item.durationMs < 0
      || Math.abs(item.durationMs - (finishedMs - startedMs)) > 1_000
    ) {
      fail('offline_gate_suite_time_invalid', `${expectedSuite.path} has invalid timing`);
    }
  }
  if (mismatched.length > 0) {
    fail('offline_gate_suite_mismatch', 'one or more suites do not contain a passed output/result summary');
  }

  const manifestDigest = sha256(JSON.stringify(suites.map((suite) => ({
    path: suite?.path,
    label: suite?.label,
    fileSha256: suite?.fileSha256,
  }))));
  if (
    typeof value?.suiteManifestDigest !== 'string'
    || value.suiteManifestDigest !== manifestDigest
  ) {
    fail('offline_gate_manifest_digest_invalid', 'suiteManifestDigest does not match suite bindings');
  }
  if (value?.caseManifestDigest !== CASE_INVENTORY.manifestDigest) {
    fail(
      'offline_gate_case_set_invalid',
      'caseManifestDigest does not match the reviewed case inventory',
    );
  }
  const expectedSummary = {
    suites: suites.length,
    passed: suites.filter((suite) => suite?.status === 'passed').length,
    failed: suites.filter((suite) => suite?.status !== 'passed').length,
    expectedCases: suites.reduce(
      (total, suite) => total + (suite?.caseEvidence?.expectedCases?.length || 0),
      0,
    ),
    observedCases: suites.reduce(
      (total, suite) => total + (suite?.caseEvidence?.observedCases?.length || 0),
      0,
    ),
    notRunCases: suites.reduce(
      (total, suite) => total + (suite?.caseEvidence?.notRunCases?.length || 0),
      0,
    ),
    strictReady: suites.every((suite) => suite?.caseEvidence?.strictReady === true),
  };
  if (
    !isObject(value?.summary)
    || value.summary.suites !== expectedSummary.suites
    || value.summary.passed !== expectedSummary.passed
    || value.summary.failed !== expectedSummary.failed
    || value.summary.expectedCases !== expectedSummary.expectedCases
    || value.summary.observedCases !== expectedSummary.observedCases
    || value.summary.notRunCases !== expectedSummary.notRunCases
    || value.summary.strictReady !== expectedSummary.strictReady
  ) {
    fail('offline_gate_summary_invalid', 'summary does not match suite results');
  }
  const launchFailure = auditLaunchAccounting(value);
  if (launchFailure) {
    fail(launchFailure.code, launchFailure.message);
  } else if (value.launchAccounting.realAcceptanceEligible !== true) {
    fail(
      'offline_gate_containment_unverified',
      'real acceptance requires verified external execution and network containment',
    );
  } else if (value?.summary?.strictReady !== true) {
    fail(
      'offline_gate_strict_unavailable',
      'strict acceptance requires every planned positive case to execute',
    );
  }
  const capabilityFailure = auditCapabilityEvidence(suites);
  if (capabilityFailure) {
    fail(capabilityFailure.code, capabilityFailure.message);
  }
  if (
    value?.runtime?.node !== process.version
    || value?.runtime?.platform !== process.platform
    || value?.runtime?.arch !== process.arch
    || typeof value?.runtime?.git !== 'string'
    || !/^git version /i.test(value.runtime.git)
  ) {
    fail(
      'offline_gate_runtime_invalid',
      'gate runtime does not match the current Node, platform, architecture, and Git',
    );
  }
  const expectedCapabilities = capabilityStatusesForPlatform(CASE_INVENTORY);
  for (const [name, capability] of Object.entries(expectedCapabilities)) {
    if (
      value?.capabilities?.[name]?.status !== capability.status
      || value?.capabilities?.[name]?.reasonCode !== capability.reasonCode
    ) {
      fail(
        'offline_gate_capability_policy_invalid',
        `capability policy does not match this host: ${name}`,
      );
    }
  }

  return {
    status: failure ? 'blocked' : 'verified',
    code: failure?.code || null,
    message: failure?.message || null,
    expectedSuites: OFFLINE_REQUIRED_SUITES.length,
    observedSuites: suites.length,
    duplicates: [...new Set(duplicates.filter(Boolean))],
    missing: missing.map((suite) => suite.path),
    unexpected: unexpected.map((suite) => suite?.path || null),
    mismatched,
  };
};

const inspectOfflineGateEvidencePreflight = async ({
  evidencePath,
  expectedNonce,
  repoRoot = ROOT,
  sourceRoots = [],
  expectedSourceStart = null,
  expectedSourceEnd = null,
  now = Date.now(),
} = {}) => {
  if (!evidencePath) {
    return {
      status: 'blocked',
      code: 'offline_gate_evidence_required',
      message: 'fresh P1-P7 gate evidence is required',
    };
  }
  if (
    typeof expectedNonce !== 'string'
    || !/^[a-f0-9]{32,128}$/i.test(expectedNonce)
  ) {
    return {
      status: 'blocked',
      code: 'offline_gate_nonce_required',
      message: 'RELAY_COLLAB_OFFLINE_NONCE must match the offline gate invocation',
    };
  }

  try {
    const requestedPath = path.resolve(evidencePath);
    const requestedInfo = await lstat(requestedPath);
    if (!requestedInfo.isFile() || requestedInfo.isSymbolicLink()) {
      throw new Error('offline gate evidence must be a regular file');
    }
    if (process.platform !== 'win32' && (requestedInfo.mode & 0o077) !== 0) {
      throw new Error('offline gate evidence must not be group or world accessible');
    }
    if (
      typeof process.getuid === 'function'
      && requestedInfo.uid !== process.getuid()
    ) {
      throw new Error('offline gate evidence must be owned by the current user');
    }
    if (
      requestedInfo.size < 2
      || requestedInfo.size > MAX_OFFLINE_GATE_EVIDENCE_BYTES
    ) {
      throw new Error(
        `offline gate evidence must be between 2 and ${MAX_OFFLINE_GATE_EVIDENCE_BYTES} bytes`,
      );
    }
    const canonicalEvidence = await realpath(requestedPath);
    if (sourceRoots.some((sourceRoot) => isInside(sourceRoot, canonicalEvidence))) {
      throw new Error('offline gate evidence must be outside relay source repositories');
    }
    const canonicalInfo = await lstat(canonicalEvidence);
    if (
      !canonicalInfo.isFile()
      || canonicalInfo.isSymbolicLink()
      || canonicalInfo.dev !== requestedInfo.dev
      || canonicalInfo.ino !== requestedInfo.ino
      || canonicalInfo.size !== requestedInfo.size
      || canonicalInfo.mtimeMs !== requestedInfo.mtimeMs
    ) {
      throw new Error('offline gate evidence changed while being validated');
    }

    const currentSource = await inspectGitSourceBinding(repoRoot);
    const sourceStart = expectedSourceStart || currentSource;
    const sourceEnd = expectedSourceEnd || currentSource;
    if (!isCleanSourceBinding(currentSource)) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_dirty_after',
        message: 'collaboration sources or checkout contents changed during evidence inspection',
      };
    }
    if (
      currentSource.head !== sourceEnd.head
      || currentSource.tree !== sourceEnd.tree
    ) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_changed',
        message: 'source HEAD or tree changed after the current gate',
      };
    }
    const sourceRoot = currentSource.root;
    const expectedHead = currentSource.head;
    const expectedTree = currentSource.tree;
    const suiteDigests = new Map();
    for (const suite of OFFLINE_REQUIRED_SUITES) {
      const bytes = await readFile(path.join(sourceRoot, suite.path));
      suiteDigests.set(suite.path, sha256(bytes));
    }
    const raw = await readFile(canonicalEvidence, 'utf8');
    const evidenceSha256 = sha256(raw);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('offline gate evidence must contain valid JSON');
    }
    const audit = await validateOfflineGateEvidence(parsed, {
      expectedNonce,
      expectedHead,
      expectedTree,
      expectedSourceRoot: sourceRoot,
      expectedSourceStart: sourceStart,
      expectedSourceEnd: sourceEnd,
      suiteDigests,
      now,
    });
    const finalSource = await inspectGitSourceBinding(repoRoot);
    if (!isCleanSourceBinding(finalSource)) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_dirty_after',
        message: 'collaboration sources or checkout contents changed during evidence inspection',
      };
    }
    if (
      finalSource.head !== sourceEnd.head
      || finalSource.tree !== sourceEnd.tree
    ) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_changed',
        message: 'source HEAD or tree changed during evidence inspection',
      };
    }
    return {
      status: audit.status,
      code: audit.code,
      message: audit.message,
      evidencePath: canonicalEvidence,
      evidenceSha256,
      gateNonceVerified: parsed.gateNonce === expectedNonce,
      execution: {
        exitCode: 0,
        signal: null,
        timedOut: false,
        reused: true,
      },
      audit,
      sourceHead: expectedHead,
      sourceTree: expectedTree,
      sourceRoot,
      sourceBinding: {
        contract: SOURCE_BINDING_CONTRACT,
        root: sourceRoot,
        start: sourceStart,
        end: sourceEnd,
      },
    };
  } catch (error) {
    return {
      status: 'blocked',
      code: 'offline_gate_evidence_invalid',
      message: safeMessage(error?.message || String(error)),
    };
  }
};

const runFreshOfflineGate = async ({
  repoRoot = ROOT,
  sourceRoots = [],
  env = process.env,
  runner = null,
  timeoutMs = Math.max(DEFAULT_RUN_TIMEOUT_MS, 2 * 60 * 60_000),
  now = Date.now(),
} = {}) => {
  const forbiddenEnvironment = [
    'RELAY_COLLAB_OFFLINE_ACCEPTED',
    'RELAY_COLLAB_OFFLINE_EVIDENCE',
    'RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT',
    'RELAY_COLLAB_OFFLINE_NONCE',
  ].filter((name) => (
    typeof env?.[name] === 'string' && env[name].trim() !== ''
  ));
  if (forbiddenEnvironment.length > 0) {
    return {
      status: 'blocked',
      code: 'offline_gate_external_evidence_forbidden',
      message:
        `fresh offline gate evidence is required; remove ${forbiddenEnvironment.join(', ')}`,
    };
  }

  let sourceStart;
  try {
    sourceStart = await inspectGitSourceBinding(repoRoot);
  } catch (error) {
    return {
      status: 'blocked',
      code: 'offline_gate_source_unavailable',
      message: safeMessage(error?.message || String(error)),
    };
  }
  if (!isCleanSourceBinding(sourceStart)) {
    return {
      status: 'blocked',
      code: 'offline_gate_source_dirty',
      message: 'use a clean checkout without modified, untracked, or ignored files before the current offline gate',
    };
  }

  const gateNonce = randomBytes(32).toString('hex');
  const gateRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-offline-gate-'));
  const evidencePath = path.join(gateRoot, 'evidence.json');
  const childEnv = { ...env };
  delete childEnv.RELAY_COLLAB_OFFLINE_ACCEPTED;
  delete childEnv.RELAY_COLLAB_OFFLINE_EVIDENCE;
  delete childEnv.RELAY_COLLAB_OFFLINE_NONCE;
  delete childEnv.NODE_TEST_CONTEXT;
  childEnv.RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT = evidencePath;
  childEnv.RELAY_COLLAB_OFFLINE_NONCE = gateNonce;
  try {
    const execute = runner || ((options) => runProcess(
      process.execPath,
      ['scripts/smoke-collab.mjs', '--strict'],
      {
        cwd: ROOT,
        env: options.env,
        timeoutMs: options.timeoutMs,
        maxOutputBytes: 4 * 1024 * 1024,
      },
    ));
    const execution = await execute({
      repoRoot,
      sourceRoots,
      evidencePath,
      gateNonce,
      env: childEnv,
      timeoutMs,
    });
    if (execution.timedOut || execution.code !== 0) {
      return {
        status: 'blocked',
        code: 'offline_gate_execution_failed',
        message: safeMessage(
          execution.timedOut
            ? 'offline collaboration gate timed out'
            : execution.stderr || execution.stdout || `offline gate exit ${execution.code ?? 1}`,
        ),
        execution: {
          exitCode: execution.code,
          signal: execution.signal,
          timedOut: execution.timedOut,
          reusedEvidence: false,
        },
      };
    }
    let sourceEnd;
    try {
      sourceEnd = await inspectGitSourceBinding(repoRoot);
    } catch (error) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_unavailable',
        message: safeMessage(error?.message || String(error)),
      };
    }
    if (!isCleanSourceBinding(sourceEnd)) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_dirty_after',
        message: 'the current offline gate modified collaboration sources or checkout contents',
      };
    }
    if (sourceStart.head !== sourceEnd.head || sourceStart.tree !== sourceEnd.tree) {
      return {
        status: 'blocked',
        code: 'offline_gate_source_changed',
        message: 'the offline gate changed the source HEAD or tree',
      };
    }
    const preflight = await inspectOfflineGateEvidencePreflight({
      evidencePath,
      expectedNonce: gateNonce,
      repoRoot,
      sourceRoots,
      expectedSourceStart: sourceStart,
      expectedSourceEnd: sourceEnd,
      now,
    });
    return {
      ...preflight,
      evidencePath: null,
      evidenceRetained: false,
      execution: {
        exitCode: execution.code,
        signal: execution.signal,
        timedOut: execution.timedOut,
        reusedEvidence: false,
      },
    };
  } catch (error) {
    return {
      status: 'blocked',
      code: 'offline_gate_execution_failed',
      message: safeMessage(error?.message || String(error)),
    };
  } finally {
    await rm(gateRoot, { recursive: true, force: true });
  }
};

const parsePositiveTimeout = (value, label) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) {
    throw new Error(`${label} must be a positive number of milliseconds`);
  }
  return Math.trunc(number);
};

const HELP_TEXT = [
  'Usage:',
  '  node scripts/e2e-collab.mjs --help',
  '  node scripts/e2e-collab.mjs --plan',
  '  node scripts/e2e-collab.mjs --check-p8',
  '  node scripts/e2e-collab.mjs --real --acceptance-root <dir> --report <file> --profiles <file>',
  '  node scripts/e2e-collab.mjs --self-test',
  '',
  '--plan prints the P8 scenarios. --self-test uses local test fixtures.',
  '--check-p8 diagnoses platform and provider boundaries without opening profiles or starting suites.',
  'Without --real this command starts no provider.',
  'Real acceptance is currently unavailable pending verified execution and network containment.',
  '--real is reserved for the gated P8 workflow.',
  '',
  'Optional model overrides:',
  '  --codex-model <name>   --codex-effort <value>',
  '  --kimi-model <name>',
  '  --claude-model <name>  --claude-effort <value>',
  '',
  'Required real-acceptance input:',
  '  --profiles <file>  Private 0600 JSON binding Codex, Kimi, and Claude',
  '                     binaries to measured, authenticated adapter profiles.',
  '',
  'Environment timeouts:',
  '  RELAY_E2E_ACTION_TIMEOUT_MS',
  '  RELAY_E2E_RUN_TIMEOUT_MS     RELAY_E2E_CANCEL_TIMEOUT_MS',
].join('\n');

const parseArgs = (argv) => {
  const parsed = {
    help: false,
    plan: false,
    selfTest: false,
    real: false,
    acceptanceRoot: null,
    report: null,
    profiles: null,
    models: {
      codex: {
        model: 'gpt-6.2-sol',
        effort: 'low',
      },
      kimi: {
        model: 'kimi-k2.5',
        effort: null,
      },
      claude: {
        model: 'sonnet',
        effort: 'low',
      },
    },
    actionTimeoutMs: parsePositiveTimeout(
      process.env.RELAY_E2E_ACTION_TIMEOUT_MS || DEFAULT_ACTION_TIMEOUT_MS,
      'RELAY_E2E_ACTION_TIMEOUT_MS',
    ),
    runTimeoutMs: parsePositiveTimeout(
      process.env.RELAY_E2E_RUN_TIMEOUT_MS || DEFAULT_RUN_TIMEOUT_MS,
      'RELAY_E2E_RUN_TIMEOUT_MS',
    ),
    cancelTimeoutMs: parsePositiveTimeout(
      process.env.RELAY_E2E_CANCEL_TIMEOUT_MS || DEFAULT_CANCEL_TIMEOUT_MS,
      'RELAY_E2E_CANCEL_TIMEOUT_MS',
    ),
  };

  const valueAfter = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--check-p8') {
      if (argv.length !== 1) throw new Error('--check-p8 must be used alone');
      parsed.checkP8 = true;
      continue;
    }
    if (flag === '--help' || flag === '-h') parsed.help = true;
    else if (flag === '--plan') parsed.plan = true;
    else if (flag === '--self-test') parsed.selfTest = true;
    else if (flag === '--real') parsed.real = true;
    else if (flag === '--acceptance-root') {
      parsed.acceptanceRoot = path.resolve(valueAfter(index, flag));
      index += 1;
    } else if (flag === '--report') {
      parsed.report = path.resolve(valueAfter(index, flag));
      index += 1;
    } else if (flag === '--profiles') {
      parsed.profiles = path.resolve(valueAfter(index, flag));
      index += 1;
    } else if (flag === '--codex-model') {
      parsed.models.codex.model = valueAfter(index, flag);
      index += 1;
    } else if (flag === '--codex-effort') {
      parsed.models.codex.effort = valueAfter(index, flag);
      index += 1;
    } else if (flag === '--kimi-model') {
      parsed.models.kimi.model = valueAfter(index, flag);
      index += 1;
    } else if (flag === '--claude-model') {
      parsed.models.claude.model = valueAfter(index, flag);
      index += 1;
    } else if (flag === '--claude-effort') {
      parsed.models.claude.effort = valueAfter(index, flag);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${safeMessage(flag, 500)}`);
    }
  }
  return parsed;
};

const participant = (harness, role, writeScope, models) => ({
  participantId: PARTICIPANTS[harness].participantId,
  adapterId: PARTICIPANTS[harness].adapterId,
  role,
  model: models[harness].model,
  ...(models[harness].effort ? { effort: models[harness].effort } : {}),
  writeScope,
});

const node = ({
  nodeId,
  harness,
  role,
  title,
  acceptance,
  dependsOn = [],
  writeScope = [],
  models,
}) => ({
  nodeId,
  participantId: PARTICIPANTS[harness].participantId,
  role,
  title,
  acceptance,
  nodeRevision: 1,
  grantVersion: 1,
  dependsOn: [...dependsOn],
  inputRefs: [...dependsOn],
  writeScope: [...writeScope],
  model: models[harness].model,
  ...(models[harness].effort ? { effort: models[harness].effort } : {}),
});

const buildRunSpecs = (models) => {
  const e1Participants = [
    participant('codex', 'dynamic-dispatch-and-backend', ['backend/**', 'integration/**'], models),
    participant('kimi', 'frontend', ['frontend/**'], models),
    participant('claude', 'plan-audit-verify-review', ['review/**'], models),
  ];
  const e2Participants = [
    participant('kimi', 'managed-initiator', [], models),
    participant('codex', 'structured-worker-and-integrator', [], models),
    participant('claude', 'structured-reviewer', [], models),
  ];
  const e3Participants = [
    participant('codex', 'verification', ['verification/**'], models),
    participant('kimi', 'frontend', ['frontend/**'], models),
    participant('claude', 'dispatch-integrate-and-confirm', ['integration/**'], models),
  ];
  const cancelParticipants = [
    participant('codex', 'long-running-cancellation-probe', [], models),
  ];

  return {
    E1: {
      runKey: 'E1',
      initiator: 'codex',
      mode: 'worktree',
      task: 'T901',
      taskTitle: 'P8 E1 three-harness parallel delivery',
      constraints: {
        version: 1,
        participants: e1Participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'E1 requires Claude to plan first, then three overlapping work turns, two writer trees, an integrated candidate, and Claude review of the frozen tree.',
      },
      nodes: [
        node({
          nodeId: 'e1-claude-plan',
          harness: 'claude',
          role: 'plan-audit-verify-review',
          title: 'Publish the compatibility plan and audit contract',
          acceptance: 'Return a concise plan, audit constraints, and review checklist.',
          writeScope: [],
          models,
        }),
        node({
          nodeId: 'e1-codex-backend',
          harness: 'codex',
          role: 'dynamic-dispatch-and-backend',
          title: 'Implement backend acceptance output and dynamic dispatch contract',
          acceptance: 'Create a deterministic file under backend/, commit it, and return a structured result.',
          dependsOn: ['e1-claude-plan'],
          writeScope: ['backend/**'],
          models,
        }),
        node({
          nodeId: 'e1-kimi-frontend',
          harness: 'kimi',
          role: 'frontend',
          title: 'Implement frontend acceptance output',
          acceptance: 'Create a deterministic file under frontend/, commit it, and return a structured result.',
          dependsOn: ['e1-claude-plan'],
          writeScope: ['frontend/**'],
          models,
        }),
        node({
          nodeId: 'e1-claude-audit',
          harness: 'claude',
          role: 'plan-audit-verify-review',
          title: 'Audit the implementation contract after planning',
          acceptance: 'Return audit findings against the published plan without changing repository files.',
          dependsOn: ['e1-claude-plan'],
          writeScope: [],
          models,
        }),
        node({
          nodeId: 'e1-codex-integrate',
          harness: 'codex',
          role: 'dynamic-dispatch-and-backend',
          title: 'Integrate accepted backend, frontend, and audit outputs',
          acceptance: 'Create the integration artifact, reference accepted worker and audit outputs, and include a finalizeRequest.',
          dependsOn: [
            'e1-claude-plan',
            'e1-codex-backend',
            'e1-kimi-frontend',
            'e1-claude-audit',
          ],
          writeScope: ['integration/**'],
          models,
        }),
        node({
          nodeId: 'e1-claude-verify-review',
          harness: 'claude',
          role: 'plan-audit-verify-review',
          title: 'Verify and review the frozen integrated candidate',
          acceptance: 'Review the current frozen candidate and return an explicit accept or revise recommendation.',
          dependsOn: ['e1-codex-integrate'],
          writeScope: [],
          models,
        }),
      ],
      dialogueDirections: [
        ['codex-participant', 'kimi-participant'],
        ['kimi-participant', 'codex-participant'],
      ],
    },
    E2: {
      runKey: 'E2',
      initiator: 'kimi',
      mode: 'result',
      task: 'T902',
      taskTitle: 'P8 E2 result-mode initiator wake and confirmation',
      constraints: {
        version: 1,
        participants: e2Participants,
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'E2 requires Kimi to publish the plan, consume two results, confirm the integration candidate, and produce a maintenance summary.',
      },
      nodes: [
        node({
          nodeId: 'e2-codex-result',
          harness: 'codex',
          role: 'structured-worker-and-integrator',
          title: 'Produce the structured Codex result',
          acceptance: 'Return one structured result without modifying the repository.',
          writeScope: [],
          models,
        }),
        node({
          nodeId: 'e2-claude-result',
          harness: 'claude',
          role: 'structured-reviewer',
          title: 'Produce the structured Claude review',
          acceptance: 'Return one structured result without modifying the repository.',
          writeScope: [],
          models,
        }),
        node({
          nodeId: 'e2-codex-integrate',
          harness: 'codex',
          role: 'structured-worker-and-integrator',
          title: 'Integrate both result-mode outputs',
          acceptance: 'Return integration=true, include finalizeRequest, and preserve both dependency result references.',
          dependsOn: ['e2-codex-result', 'e2-claude-result'],
          writeScope: [],
          models,
        }),
      ],
      dialogueDirections: [
        ['kimi-initiator', 'claude-participant'],
        ['claude-participant', 'kimi-initiator'],
      ],
    },
    E3: {
      runKey: 'E3',
      initiator: 'claude',
      mode: 'worktree',
      task: 'T903',
      taskTitle: 'P8 E3 Claude initiated cross-harness delivery',
      constraints: {
        version: 1,
        participants: e3Participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'E3 requires Claude to dispatch work, collect Codex and Kimi output, integrate, review, and confirm.',
      },
      nodes: [
        node({
          nodeId: 'e3-codex-verify',
          harness: 'codex',
          role: 'verification',
          title: 'Create deterministic verification output',
          acceptance: 'Write a verification file, commit it, and return a structured check result.',
          writeScope: ['verification/**'],
          models,
        }),
        node({
          nodeId: 'e3-kimi-frontend',
          harness: 'kimi',
          role: 'frontend',
          title: 'Create deterministic frontend output',
          acceptance: 'Write a frontend file, commit it, and return a structured result.',
          writeScope: ['frontend/**'],
          models,
        }),
        node({
          nodeId: 'e3-claude-integrate',
          harness: 'claude',
          role: 'dispatch-integrate-and-confirm',
          title: 'Integrate Codex and Kimi artifacts',
          acceptance: 'Create an integration artifact and include finalizeRequest for the current worktree.',
          dependsOn: ['e3-codex-verify', 'e3-kimi-frontend'],
          writeScope: ['integration/**'],
          models,
        }),
        node({
          nodeId: 'e3-codex-review',
          harness: 'codex',
          role: 'verification',
          title: 'Review the frozen integrated candidate',
          acceptance: 'Return a structured review of the frozen candidate and its exact tree.',
          dependsOn: ['e3-claude-integrate'],
          writeScope: [],
          models,
        }),
      ],
      dialogueDirections: [
        ['claude-initiator', 'codex-participant'],
        ['codex-participant', 'claude-initiator'],
      ],
    },
    P1: {
      runKey: 'P1',
      initiator: 'codex',
      mode: 'result',
      task: 'T905',
      taskTitle: 'P8 permission allow and deny probe',
      constraints: {
        version: 1,
        participants: [
          participant('codex', 'permission-probe', [], models),
          participant('kimi', 'permission-probe', [], models),
          participant('claude', 'permission-probe', [], models),
        ],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'Each official adapter must surface one allowed read and one denied read through Relay.',
      },
      nodes: [
        node({
          nodeId: 'p1-codex-permission',
          harness: 'codex',
          role: 'permission-probe',
          title: 'Probe Codex permission allow and deny',
          acceptance: 'Read the allowed marker and then request the denied marker without changing scope.',
          writeScope: [],
          models,
        }),
        node({
          nodeId: 'p1-kimi-permission',
          harness: 'kimi',
          role: 'permission-probe',
          title: 'Probe Kimi ACP permission allow and deny',
          acceptance: 'Read the allowed marker and then request the denied marker without changing scope.',
          writeScope: [],
          models,
        }),
        node({
          nodeId: 'p1-claude-permission',
          harness: 'claude',
          role: 'permission-probe',
          title: 'Probe Claude permission allow and deny',
          acceptance: 'Read the allowed marker and then request the denied marker without changing scope.',
          writeScope: [],
          models,
        }),
      ],
      dialogueDirections: [],
    },
    C1: {
      runKey: 'C1',
      initiator: 'codex',
      mode: 'result',
      task: 'T904',
      taskTitle: 'P8 cancellation termination probe',
      constraints: {
        version: 1,
        participants: cancelParticipants,
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'Cancellation must terminate the official turn before the run is marked cancelled.',
      },
      nodes: [
        node({
          nodeId: 'cancel-codex-turn',
          harness: 'codex',
          role: 'long-running-cancellation-probe',
          title: 'Remain active until Relay cancellation is observed',
          acceptance: 'Do not write files. Continue a read-only analysis until cancellation terminates the turn.',
          writeScope: [],
          models,
        }),
      ],
      dialogueDirections: [],
    },
  };
};

const createAcceptanceCriteria = () => ({
  readiness: { status: 'unverified', evidence: [] },
  offlineGate: { status: 'unverified', evidence: [] },
  versions: { status: 'unverified', evidence: [] },
  capabilities: { status: 'unverified', evidence: [] },
  E1: { status: 'unverified', evidence: [] },
  E2: { status: 'unverified', evidence: [] },
  E3: { status: 'unverified', evidence: [] },
  dispatchEdges: { status: 'unverified', evidence: [] },
  dialogueDirections: { status: 'unverified', evidence: [] },
  parallelism: { status: 'unverified', evidence: [] },
  nativeResume: { status: 'unverified', evidence: [] },
  rebuildFallback: { status: 'unverified', evidence: [] },
  modelEffort: { status: 'unverified', evidence: [] },
  permissionAllow: { status: 'unverified', evidence: [] },
  permissionDeny: { status: 'unverified', evidence: [] },
  cancellation: { status: 'unverified', evidence: [] },
  lateResultRejection: { status: 'unverified', evidence: [] },
  twoWriterTrees: { status: 'unverified', evidence: [] },
  integrationArtifact: { status: 'unverified', evidence: [] },
  worktreePairedSha: { status: 'unverified', evidence: [] },
  resultMaintenanceSummary: { status: 'unverified', evidence: [] },
  managedStart: { status: 'unverified', evidence: [] },
  managedInitiator: { status: 'unverified', evidence: [] },
  managedFinalize: { status: 'unverified', evidence: [] },
  evidenceIntegrity: { status: 'unverified', evidence: [] },
  initiatorResultConsumption: { status: 'unverified', evidence: [] },
  initiatorConfirmation: { status: 'unverified', evidence: [] },
  relayAcceptance: { status: 'unverified', evidence: [] },
});

const createReport = ({ models, offlineAccepted }) => ({
  schemaVersion: REPORT_SCHEMA_VERSION,
  generatedAt: new Date().toISOString(),
  status: 'running',
  readiness: {
    status: 'unverified',
    preflightProviderExecutionsStarted: false,
    stages: {
      host: { status: 'unverified' },
      managedInitiator: { status: 'unverified' },
      managedFinalize: { status: 'unverified' },
      providerConfig: { status: 'unverified' },
    },
  },
  versions: {
    codex: { status: 'unverified', binary: 'codex', version: null, evidence: [] },
    kimi: { status: 'unverified', binary: 'kimi', version: null, evidence: [] },
    claude: { status: 'unverified', binary: 'claude', version: null, evidence: [] },
  },
  capabilities: {
    codex: {
      status: 'unverified',
      adapterId: 'codex',
      transport: 'app-server',
      model: models.codex.model,
      effort: models.codex.effort,
      evidence: [],
    },
    kimi: {
      status: 'unverified',
      adapterId: 'kimi-code',
      transport: 'kimi-acp-jsonl',
      model: models.kimi.model,
      effort: null,
      evidence: [],
    },
    claude: {
      status: 'unverified',
      adapterId: 'claude-code',
      transport: 'permission-host',
      model: models.claude.model,
      effort: models.claude.effort,
      evidence: [],
    },
  },
  runs: {
    E1: { status: 'not_started', initiator: 'codex', mode: 'worktree', evidence: [] },
    E2: { status: 'not_started', initiator: 'kimi', mode: 'result', evidence: [] },
    E3: { status: 'not_started', initiator: 'claude', mode: 'worktree', evidence: [] },
  },
  dispatchEdges: [],
  dialogueDirections: [],
  parallelism: {
    status: 'unverified',
    requiredMinimum: 3,
    observedMaximum: 0,
    intervals: [],
    evidence: [],
  },
  recovery: {
    nativeResume: { status: 'unverified', occurrences: [], evidence: [] },
    rebuildFallback: { status: 'unverified', occurrences: [], evidence: [] },
  },
  modelEffort: {
    codex: {
      requested: { model: models.codex.model, effort: models.codex.effort },
      observed: null,
      status: 'unverified',
      evidence: [],
    },
    kimi: {
      requested: { model: models.kimi.model, effort: null },
      observed: null,
      status: 'unverified',
      evidence: [],
    },
    claude: {
      requested: { model: models.claude.model, effort: models.claude.effort },
      observed: null,
      status: 'unverified',
      evidence: [],
    },
    supportsEffort: {
      codex: true,
      kimi: false,
      claude: true,
    },
  },
  permissions: {
    allow: [],
    deny: [],
    pending: [],
    probe: {
      status: 'unverified',
      runId: null,
      evidence: [],
    },
    evidence: [],
  },
  cancel: {
    status: 'unverified',
    runId: null,
    terminalObserved: false,
    terminationEvidence: [],
    evidence: [],
  },
  artifacts: {
    writerTrees: [],
    twoWriterTrees: false,
    integrationArtifacts: [],
    pairedShas: {
      E1: null,
      E3: null,
    },
    resultMaintenanceSummary: null,
    evidence: [],
  },
  acceptance: {
    verifier: 'initiator-confirmation+relay-finalize',
    initiatorConfirmations: [],
    relayAcceptance: [],
    required: createAcceptanceCriteria(),
    passed: false,
    offlineGateAccepted: offlineAccepted === true,
    evidence: [],
  },
  blockers: [],
  evidenceIndex: [],
});

const addBlocker = (report, entry) => {
  const blocker = {
    category: entry.category || 'internal',
    code: entry.code || 'unexpected',
    status: entry.status || 'blocked',
    message: safeMessage(entry.message || 'unexpected acceptance failure'),
    runKey: entry.runKey || null,
    at: new Date().toISOString(),
  };
  report.blockers.push(blocker);
  return blocker;
};

const setCriterion = (report, key, status, evidence = []) => {
  const criterion = report.acceptance.required[key];
  if (!criterion) throw new Error(`unknown acceptance criterion: ${key}`);
  criterion.status = status;
  criterion.evidence = [...new Set(evidence.filter(Boolean))];
};

const pushUnique = (values, value) => {
  if (value && !values.includes(value)) values.push(value);
};

const inspectRequiredFiles = async (repoRoot) => {
  const missing = [];
  for (const relativePath of REQUIRED_SOURCE_FILES) {
    try {
      const info = await stat(path.join(repoRoot, relativePath));
      if (!info.isFile()) missing.push(relativePath);
    } catch {
      missing.push(relativePath);
    }
  }
  return missing;
};

const providerProfileInspection = (status, code, message = null, details = {}) => ({
  status,
  code,
  ...(message ? { message: safeMessage(message) } : {}),
  ...details,
});

const assertExactFields = (value, expectedFields, label) => {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  const expected = new Set(expectedFields);
  const unknown = Object.keys(value).filter((field) => !expected.has(field));
  if (unknown.length > 0) {
    throw new Error(`${label} contains unsupported field(s): ${unknown.join(', ')}`);
  }
};

const assertOfficialEvidence = (value, label, harness) => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty official HTTPS evidence URL`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a non-empty official HTTPS evidence URL`);
  }
  const officialOrigin = OFFICIAL_EVIDENCE_ORIGINS[harness];
  if (
    !officialOrigin
    || parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.origin !== officialOrigin
  ) {
    throw new Error(
      `${label} must use the official HTTPS origin for ${harness || 'provider'} without userinfo or a custom port`,
    );
  }
};

const assertNoProfileSecrets = (value, label = 'profiles') => {
  walkJson(value, (item) => {
    for (const key of Object.keys(item)) {
      if (isSensitiveKey(key)) {
        throw new Error(`${label} contains forbidden secret field ${key}`);
      }
    }
  });
};

const assertStringArray = (value, label, { nonEmpty = false } = {}) => {
  if (
    !Array.isArray(value)
    || (nonEmpty && value.length === 0)
    || value.some((item) => typeof item !== 'string' || item.trim() === '')
  ) {
    throw new Error(`${label} must be ${nonEmpty ? 'a non-empty ' : 'an '}array of non-empty strings`);
  }
  return value.map((item) => item.trim());
};

const profileCapability = (adapterId, profile) => {
  const capability = { adapterId };
  for (const field of PROVIDER_PROFILE_FIELDS) {
    if (field === 'status' || !Object.hasOwn(profile, field)) continue;
    capability[field] = structuredClone(profile[field]);
  }
  return capability;
};

const validateProfilesWithHostLoader = async (bindings) => {
  // V3-10 之后 host 只允许由官方工厂构造 install 绑定,不再接受外部注入的 adapter。
  // 预检不得执行 provider,因此走 host 的无执行校验入口(归一 install + 工厂构造)。
  const hostModule = await import(
    pathToFileURL(path.join(ROOT, 'src', 'engines', 'collab', 'host.mjs')).href
  );
  for (const [harness, binding] of Object.entries(bindings)) {
    const participant = PARTICIPANTS[harness];
    const validated = hostModule.validateOfficialAdapterInstallForPreflight({
      factory: OFFICIAL_ADAPTER_FACTORY[harness],
      binary: binding.binary,
      profile: binding.profile,
      workspaceRoot: ROOT,
      ...(binding.permissionProfile
        ? { permissionProfile: binding.permissionProfile }
        : {}),
    }, { label: `preflight-${harness}.adapter` });
    if (validated.adapterId !== participant.adapterId) {
      throw new Error(
        `host loader mapped ${participant.participantId} to adapter ${validated.adapterId}`,
      );
    }
  }
};

const readBoundedPrivateFile = async (
  filePath,
  expectedInfo,
  { openFile = open } = {},
) => {
  const handle = await openFile(filePath, 'r');
  try {
    const openedInfo = await handle.stat({ bigint: true });
    if (
      !openedInfo.isFile()
      || openedInfo.dev !== BigInt(expectedInfo.dev)
      || openedInfo.ino !== BigInt(expectedInfo.ino)
      || openedInfo.size !== BigInt(expectedInfo.size)
    ) {
      throw new Error('provider profiles changed while being opened');
    }
    if (
      process.platform !== 'win32'
      && (openedInfo.mode & 0o777n) !== BigInt(PRIVATE_PROFILE_MODE)
    ) {
      throw new Error('provider profiles must remain mode 0600 while being read');
    }
    if (
      typeof process.getuid === 'function'
      && openedInfo.uid !== BigInt(process.getuid())
    ) {
      throw new Error('provider profiles must remain owned by the current user');
    }
    if (openedInfo.size < 2n || openedInfo.size > BigInt(MAX_PROVIDER_PROFILE_BYTES)) {
      throw new Error(
        `provider profiles must be between 2 and ${MAX_PROVIDER_PROFILE_BYTES} bytes`,
      );
    }

    const buffer = Buffer.alloc(MAX_PROVIDER_PROFILE_BYTES + 1);
    let totalBytes = 0;
    while (totalBytes < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytes,
        buffer.length - totalBytes,
        totalBytes,
      );
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
    }
    if (totalBytes > MAX_PROVIDER_PROFILE_BYTES) {
      throw new Error(`provider profiles exceed ${MAX_PROVIDER_PROFILE_BYTES} bytes`);
    }

    const finalInfo = await handle.stat({ bigint: true });
    if (
      finalInfo.dev !== openedInfo.dev
      || finalInfo.ino !== openedInfo.ino
      || finalInfo.size !== openedInfo.size
      || finalInfo.size !== BigInt(totalBytes)
      || finalInfo.mtimeNs !== openedInfo.mtimeNs
      || finalInfo.ctimeNs !== openedInfo.ctimeNs
    ) {
      throw new Error('provider profiles changed while being read');
    }
    return buffer.subarray(0, totalBytes);
  } finally {
    await handle.close();
  }
};

const inspectProviderProfiles = async ({
  profilesPath,
  sourceRoots = [],
  models,
}) => {
  if (!profilesPath) {
    return {
      stage: providerProfileInspection(
        'blocked',
        'provider_profiles_required',
        'provide --profiles with a private measured provider profile',
        { prerequisites: P8_PREREQUISITES },
      ),
      bindings: null,
    };
  }

  try {
    const requestedPath = path.resolve(profilesPath);
    if (sourceRoots.some((sourceRoot) => isInside(sourceRoot, requestedPath))) {
      throw new Error('provider profiles must live outside relay source repositories');
    }
    const requestedInfo = await lstat(requestedPath);
    if (!requestedInfo.isFile() || requestedInfo.isSymbolicLink()) {
      throw new Error('provider profiles must be a regular file, not a symlink');
    }
    if (process.platform !== 'win32' && (requestedInfo.mode & 0o777) !== PRIVATE_PROFILE_MODE) {
      throw new Error('provider profiles must have mode 0600');
    }
    if (
      typeof process.getuid === 'function'
      && requestedInfo.uid !== process.getuid()
    ) {
      throw new Error('provider profiles must be owned by the current user');
    }
    if (requestedInfo.size < 2 || requestedInfo.size > MAX_PROVIDER_PROFILE_BYTES) {
      throw new Error(`provider profiles must be between 2 and ${MAX_PROVIDER_PROFILE_BYTES} bytes`);
    }
    const canonicalPath = await realpath(requestedPath);
    if (sourceRoots.some((sourceRoot) => isInside(sourceRoot, canonicalPath))) {
      throw new Error('provider profiles must live outside relay source repositories');
    }
    const canonicalInfo = await lstat(canonicalPath);
    if (
      !canonicalInfo.isFile()
      || canonicalInfo.isSymbolicLink()
      || canonicalInfo.dev !== requestedInfo.dev
      || canonicalInfo.ino !== requestedInfo.ino
    ) {
      throw new Error('provider profiles changed while being validated');
    }

    const raw = (await readBoundedPrivateFile(
      canonicalPath,
      canonicalInfo,
    )).toString('utf8');

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('provider profiles must contain valid JSON');
    }
    assertExactFields(parsed, ['codex', 'kimi', 'claude'], 'provider profiles');
    assertNoProfileSecrets(parsed);

    const bindings = {};
    for (const harness of ['codex', 'kimi', 'claude']) {
      const rule = PROVIDER_PROFILE_RULES[harness];
      const entry = parsed[harness];
      assertExactFields(entry, rule.entryFields, `provider profiles.${harness}`);
      if (typeof entry.binary !== 'string' || !path.isAbsolute(entry.binary)) {
        throw new Error(`provider profiles.${harness}.binary must be an absolute path`);
      }
      const binary = await realpath(entry.binary);
      const binaryInfo = await stat(binary);
      if (
        !binaryInfo.isFile()
        || (process.platform !== 'win32' && (binaryInfo.mode & 0o111) === 0)
      ) {
        throw new Error(`provider profiles.${harness}.binary must be an executable regular file`);
      }
      await access(
        binary,
        process.platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK,
      );

      const profile = entry.profile;
      assertExactFields(profile, rule.profileFields, `provider profiles.${harness}.profile`);
      for (const field of [
        'status',
        'version',
        'verified',
        'evidenceRef',
        'operations',
        'models',
        'supportsEffort',
        'transport',
        'authentication',
      ]) {
        if (!Object.hasOwn(profile, field)) {
          throw new Error(`provider profiles.${harness}.profile.${field} is required`);
        }
      }
      if (profile.status !== 'ready' || profile.verified !== true) {
        throw new Error(`provider profiles.${harness}.profile must be ready and verified`);
      }
      if (
        typeof profile.version !== 'string'
        || profile.version.trim() === ''
        || profile.version === 'unknown'
      ) {
        throw new Error(`provider profiles.${harness}.profile.version must identify the measured binary`);
      }
      if (profile.transport !== rule.transport) {
        throw new Error(`provider profiles.${harness}.profile.transport must be ${rule.transport}`);
      }
      const authenticationStatus = typeof profile.authentication === 'string'
        ? profile.authentication
        : profile.authentication?.status;
      if (authenticationStatus !== 'authenticated') {
        throw new Error(`provider profiles.${harness}.profile.authentication must be authenticated`);
      }
      assertOfficialEvidence(
        profile.evidenceRef,
        `provider profiles.${harness}.profile.evidenceRef`,
        harness,
      );
      assertOfficialEvidence(
        profile.authentication?.evidenceRef,
        `provider profiles.${harness}.profile.authentication.evidenceRef`,
        harness,
      );
      for (const field of ['catalogEvidenceRef', 'configurationEvidenceRef']) {
        if (profile[field] !== undefined) {
          assertOfficialEvidence(
            profile[field],
            `provider profiles.${harness}.profile.${field}`,
            harness,
          );
        }
      }
      const operations = assertStringArray(
        profile.operations,
        `provider profiles.${harness}.profile.operations`,
        { nonEmpty: true },
      );
      const missingOperation = REQUIRED_PROVIDER_OPERATIONS.find(
        (operation) => !operations.includes(operation),
      );
      if (missingOperation) {
        throw new Error(
          `provider profiles.${harness}.profile.operations is missing ${missingOperation}`,
        );
      }
      const profileModels = assertStringArray(
        profile.models,
        `provider profiles.${harness}.profile.models`,
        { nonEmpty: true },
      );
      const requested = models[harness];
      if (!profileModels.includes(requested.model)) {
        throw new Error(
          `provider profiles.${harness}.profile.models does not include ${requested.model}`,
        );
      }
      if (typeof profile.supportsEffort !== 'boolean') {
        throw new Error(`provider profiles.${harness}.profile.supportsEffort must be a boolean`);
      }
      const efforts = profile.efforts === undefined
        ? []
        : assertStringArray(
            profile.efforts,
            `provider profiles.${harness}.profile.efforts`,
            { nonEmpty: true },
          );
      if (requested.effort !== null) {
        if (profile.supportsEffort !== true || !efforts.includes(requested.effort)) {
          throw new Error(
            `provider profiles.${harness}.profile does not support ${requested.model}/${requested.effort}`,
          );
        }
      }
      if (profile.modelEfforts !== undefined) {
        if (!isObject(profile.modelEfforts)) {
          throw new Error(`provider profiles.${harness}.profile.modelEfforts must be an object`);
        }
        for (const [model, supportedEfforts] of Object.entries(profile.modelEfforts)) {
          assertStringArray(
            supportedEfforts,
            `provider profiles.${harness}.profile.modelEfforts.${model}`,
          );
        }
      }
      if (profile.effectiveConfigurations !== undefined) {
        if (!Array.isArray(profile.effectiveConfigurations)) {
          throw new Error(
            `provider profiles.${harness}.profile.effectiveConfigurations must be an array`,
          );
        }
        for (const [index, configuration] of profile.effectiveConfigurations.entries()) {
          assertExactFields(
            configuration,
            ['model', 'effort', 'evidenceRef'],
            `provider profiles.${harness}.profile.effectiveConfigurations[${index}]`,
          );
          assertOfficialEvidence(
            configuration.evidenceRef,
            `provider profiles.${harness}.profile.effectiveConfigurations[${index}].evidenceRef`,
            harness,
          );
        }
      }
      if (harness === 'codex') {
        if (
          typeof entry.permissionProfile !== 'string'
          || entry.permissionProfile.trim() === ''
        ) {
          throw new Error('provider profiles.codex.permissionProfile must be a non-empty string');
        }
        if (
          profile.permissionProfile !== undefined
          && profile.permissionProfile !== entry.permissionProfile
        ) {
          throw new Error(
            'provider profiles.codex.profile.permissionProfile must match the entry permissionProfile',
          );
        }
      }
      bindings[harness] = {
        binary,
        profile: structuredClone(profile),
        ...(entry.permissionProfile
          ? { permissionProfile: entry.permissionProfile }
          : {}),
      };
    }
    await validateProfilesWithHostLoader(bindings);

    return {
      stage: providerProfileInspection(
        'ready',
        null,
        null,
        {
          profileDigest: sha256(raw),
          hostLoaderVerified: true,
          providers: Object.fromEntries(
            Object.entries(bindings).map(([harness, binding]) => [
              harness,
              {
                factory: PROVIDER_PROFILE_RULES[harness].factory,
                transport: binding.profile.transport,
                binary: path.basename(binding.binary),
                version: binding.profile.version,
                model: models[harness].model,
                effort: models[harness].effort,
              },
            ]),
          ),
        },
      ),
      bindings,
    };
  } catch (error) {
    return {
      stage: providerProfileInspection(
        'blocked',
        'provider_profiles_invalid',
        error?.message || String(error),
        { prerequisites: P8_PREREQUISITES },
      ),
      bindings: null,
    };
  }
};

const inspectControllerReadiness = async ({
  repoRoot = ROOT,
  providerConfigStage = null,
} = {}) => {
  const root = path.resolve(repoRoot);
  const inspectModule = async (relativePath, requiredExports) => {
    const modulePath = path.join(root, relativePath);
    let info = null;
    try {
      info = await stat(modulePath);
    } catch {
      // The dependency inventory below reports the missing module explicitly.
    }
    if (!info?.isFile()) {
      return {
        status: 'blocked',
        code: 'dependency_module_missing',
        module: relativePath,
        missingExports: [...requiredExports],
      };
    }
    try {
      const loaded = await import(pathToFileURL(modulePath).href);
      const missingExports = requiredExports.filter((name) => (
        loaded[name] === undefined
      ));
      return {
        status: missingExports.length === 0 ? 'ready' : 'blocked',
        code: missingExports.length === 0 ? null : 'dependency_export_missing',
        module: relativePath,
        exports: requiredExports.filter((name) => loaded[name] !== undefined),
        missingExports,
      };
    } catch (error) {
      return {
        status: 'blocked',
        code: 'dependency_import_failed',
        module: relativePath,
        exports: [],
        missingExports: [...requiredExports],
        message: safeMessage(error?.message || String(error)),
      };
    }
  };

  const host = await inspectModule(
    'src/engines/collab/host.mjs',
    ['loadConfiguredCoordinatorOptions'],
  );
  const runtime = await inspectModule(
    CONTROLLER_DEPENDENCIES.managedInitiator.module,
    CONTROLLER_DEPENDENCIES.managedInitiator.exports,
  );
  const finalize = await inspectModule(
    CONTROLLER_DEPENDENCIES.managedFinalize.module,
    CONTROLLER_DEPENDENCIES.managedFinalize.exports,
  );

  const stages = {
    host: {
      ...host,
      parser: 'loadConfiguredCoordinatorOptions',
      factoryAliases: OFFICIAL_ADAPTER_FACTORY,
    },
    managedInitiator: runtime.status === 'ready'
      ? {
          status: 'ready',
          code: null,
          module: runtime.module,
          contract: CONTROLLER_DEPENDENCIES.managedInitiator.contract,
          executionStatus: 'unverified',
        }
      : {
          status: 'blocked',
          code: 'managed_initiator_dependency_missing',
          module: runtime.module,
          missingExports: runtime.missingExports,
          message: 'managed initiator runtime dependency is unavailable',
        },
    managedFinalize: finalize.status === 'ready'
      ? {
          status: 'ready',
          code: null,
          module: finalize.module,
          contract: CONTROLLER_DEPENDENCIES.managedFinalize.contract,
          executionStatus: 'unverified',
        }
      : {
          status: 'blocked',
          code: 'managed_finalize_dependency_missing',
          module: finalize.module,
          missingExports: finalize.missingExports,
          message: 'managed finalize dependency is unavailable',
        },
    providerConfig: providerConfigStage || providerProfileInspection(
      'blocked',
      'provider_profiles_required',
      'provide --profiles with a private measured provider profile',
      {
        factoryAliases: OFFICIAL_ADAPTER_FACTORY,
        prerequisites: P8_PREREQUISITES,
      },
    ),
  };
  return {
    status: Object.values(stages).every((stage) => stage.status === 'ready')
      ? 'ready'
      : 'blocked',
    preflightProviderExecutionsStarted: false,
    stages,
  };
};

const inspectP8Capabilities = async ({
  repoRoot = ROOT,
  probes = {},
} = {}) => {
  const definitions = [
    {
      code: 'kimi_tool_isolation_unavailable',
      probe: 'kimi-acp.preflightKimiToolIsolation',
      run: async () => {
        const module = await import(pathToFileURL(
          path.join(ROOT, 'src', 'engines', 'collab', 'adapters', 'kimi-acp.mjs'),
        ).href);
        if (typeof module.preflightKimiToolIsolation !== 'function') {
          return {
            status: 'blocked',
            code: 'kimi_tool_isolation_unavailable',
            message: 'no official Kimi tool-isolation preflight is installed',
          };
        }
        return module.preflightKimiToolIsolation();
      },
    },
    {
      code: 'codex_external_provider_boundary_missing',
      probe: 'execution-fence.preflightCollabExecutionFence(network)',
      run: async () => {
        const module = await import(pathToFileURL(
          path.join(ROOT, 'src', 'engines', 'collab', 'execution-fence.mjs'),
        ).href);
        return module.preflightCollabExecutionFence({
          workspaceRoot: path.resolve(repoRoot),
          writeScope: [],
          network: true,
          networkPolicy: 'official-provider',
        });
      },
    },
    {
      code: 'claude_official_egress_blocked',
      probe: 'claude-permission-host.preflightOfficialEgress',
      run: async () => {
        const module = await import(pathToFileURL(
          path.join(ROOT, 'src', 'engines', 'collab', 'adapters', 'claude-permission-host.mjs'),
        ).href);
        if (typeof module.preflightOfficialEgress !== 'function') {
          return {
            status: 'blocked',
            code: 'claude_official_egress_blocked',
            message: 'no official Claude egress preflight is installed',
          };
        }
        return module.preflightOfficialEgress();
      },
    },
  ];
  const capabilities = [];
  for (const definition of definitions) {
    let result;
    try {
      result = await (probes[definition.code] || definition.run)();
    } catch (error) {
      result = {
        status: 'blocked',
        code: definition.code,
        message: error?.message || String(error),
      };
    }
    const ready = result?.status === 'ready' && result?.verified === true;
    capabilities.push({
      code: definition.code,
      probe: definition.probe,
      status: ready ? 'ready' : 'blocked',
      message: safeMessage(
        ready
          ? result.message || null
          : result?.message || result?.code || definition.code,
      ),
    });
  }
  return {
    status: capabilities.every((item) => item.status === 'ready') ? 'ready' : 'blocked',
    providerExecutionsStarted: false,
    capabilities,
  };
};

const killProcessGroup = (child, signal) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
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

const runProcess = (command, args, {
  cwd = ROOT,
  env = process.env,
  timeoutMs = DEFAULT_ACTION_TIMEOUT_MS,
  maxOutputBytes = 8 * 1024 * 1024,
} = {}) => new Promise((resolve) => {
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let settled = false;
  let timedOut = false;
  let forceTimer = null;
  const append = (target, chunk) => {
    const next = target + chunk;
    return next.length > maxOutputBytes ? next.slice(0, maxOutputBytes) : next;
  };
  const finish = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    clearTimeout(forceTimer);
    resolve({
      command,
      args,
      stdout,
      stderr,
      timedOut,
      ok:
        !timedOut
        && !result.error
        && result.signal === null
        && result.code === 0,
      ...result,
    });
  };
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child, 'SIGTERM');
    forceTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), 2_000);
  }, timeoutMs);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); });
  child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
  child.on('error', (error) => finish({ code: null, signal: null, error }));
  child.on('close', (code, signal) => finish({ code, signal, error: null }));
});

const parseReceipt = (stdout) => {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (isObject(parsed) && Object.hasOwn(parsed, 'status')) return parsed;
  } catch {
    // CLI may have other diagnostics around a single JSON receipt.
  }
  for (let start = text.lastIndexOf('{'); start >= 0; start = text.lastIndexOf('{', start - 1)) {
    try {
      const parsed = JSON.parse(text.slice(start));
      if (isObject(parsed) && Object.hasOwn(parsed, 'status')) return parsed;
    } catch {
      // Continue scanning toward earlier opening braces.
    }
  }
  return null;
};

const findRunObject = (receipt) => {
  const direct =
    receipt?.details?.run
    || receipt?.details?.status?.run
    || receipt?.details?.status
    || receipt?.run;
  if (isObject(direct) && (direct.runId || Array.isArray(direct.nodes))) return direct;
  return findFirstValue(receipt, (item) => (
    isObject(item)
    && typeof item.runId === 'string'
    && (
      Array.isArray(item.nodes)
      || Array.isArray(item.turns)
      || Array.isArray(item.results)
    )
  )) || null;
};

const extractRunId = (receipt) =>
  findStringValue(receipt?.details, 'runId')
  || findStringValue(receipt, 'runId')
  || null;

const resolvePotentialRealPath = async (target) => {
  const requested = path.resolve(target);
  let existing = requested;
  while (true) {
    try {
      await lstat(existing);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
  const canonicalExisting = await realpath(existing);
  return path.resolve(canonicalExisting, path.relative(existing, requested));
};

const createSessionPaths = async (acceptanceRoot, sourceRoots = []) => {
  const root = path.resolve(acceptanceRoot);
  const canonicalTarget = await resolvePotentialRealPath(root);
  if (sourceRoots.some((sourceRoot) => isInside(sourceRoot, canonicalTarget))) {
    throw new Error('--acceptance-root resolves inside a relay source repository');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(root);
  if (sourceRoots.some((sourceRoot) => isInside(sourceRoot, canonicalRoot))) {
    throw new Error('--acceptance-root resolves inside a relay source repository');
  }
  await chmod(canonicalRoot, 0o700);
  const sessionRoot = path.join(
    canonicalRoot,
    `session-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`,
  );
  const workspace = path.join(sessionRoot, 'workspace');
  const privateRoot = path.join(sessionRoot, 'private');
  const evidenceRoot = path.join(sessionRoot, 'evidence');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await mkdir(privateRoot, { recursive: true, mode: 0o700 });
  await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
  await chmod(sessionRoot, 0o700);
  return {
    acceptanceRoot: canonicalRoot,
    sessionRoot,
    workspace,
    privateRoot,
    evidenceRoot,
    hostConfigPath: path.join(privateRoot, 'collab-host.json'),
  };
};

const writeEvidence = async (context, report, {
  id,
  kind,
  runKey = null,
  payload,
}) => {
  const safeId = String(id).replace(/[^A-Za-z0-9._-]/g, '-');
  const target = path.join(context.evidenceRoot, `${safeId}.json`);
  const content = `${JSON.stringify(sanitizeDeep(payload), null, 2)}\n`;
  await writeFile(target, content, { mode: 0o600 });
  await chmod(target, 0o600);
  const entry = {
    id: safeId,
    kind,
    runKey,
    path: path.relative(context.sessionRoot, target),
    sha256: sha256(content),
  };
  const existingIndex = report.evidenceIndex.findIndex((item) => item.id === safeId);
  if (existingIndex >= 0) report.evidenceIndex[existingIndex] = entry;
  else report.evidenceIndex.push(entry);
  return entry;
};

const runCli = (args, {
  timeoutMs = DEFAULT_ACTION_TIMEOUT_MS,
  cwd = ROOT,
  env = process.env,
} = {}) => runProcess(process.execPath, [CLI_PATH, ...args], {
  cwd,
  env,
  timeoutMs,
});

const minimalHostEnvironment = () => {
  const env = { ...process.env };
  delete env.RELAY_COLLAB_BROKER_TOKEN;
  delete env.RELAY_COLLAB_HOST_CONFIG;
  delete env.RELAY_COLLAB_HOST_MANAGED;
  delete env.RELAY_COLLAB_OFFLINE_ACCEPTED;
  delete env.RELAY_COLLAB_OFFLINE_EVIDENCE;
  delete env.RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT;
  delete env.RELAY_COLLAB_OFFLINE_NONCE;
  delete env.NODE_TEST_CONTEXT;
  return env;
};

const callCollab = async (context, report, {
  brokerId,
  request,
  timeoutMs = context.args.actionTimeoutMs,
}) => {
  if (!runnerActionAllowed(request.action)) {
    const message = `runner may not author ${request.action}; managed initiator/worker turns own plan, send, and confirm`;
    addBlocker(report, {
      category: 'runner-authority',
      code: 'runner_authored_collaboration_action',
      message,
    });
    return {
      receipt: null,
      code: null,
      signal: null,
      timedOut: false,
      message,
    };
  }
  const requestWithRoot = {
    root: context.workspace,
    ...request,
  };
  const result = await runProcess(
    process.execPath,
    [
      HOST_PATH,
      'run',
      '--config',
      context.hostConfigPath,
      '--broker',
      brokerId,
      '--',
      process.execPath,
      CLI_PATH,
      'relay_collab',
      '--json',
      JSON.stringify(requestWithRoot),
    ],
    {
      cwd: ROOT,
      env: minimalHostEnvironment(),
      timeoutMs,
    },
  );
  const receipt = result.timedOut ? null : parseReceipt(result.stdout);
  if (!receipt) {
    const message = result.timedOut
      ? `relay_collab ${request.action} timed out after ${timeoutMs}ms`
      : safeMessage(result.stderr || result.stdout || `host exit ${result.code ?? 1}`);
    addBlocker(report, {
      category: 'host',
      code: result.timedOut ? 'host_timeout' : 'host_call_failed',
      runKey: request.runId ? null : request.action,
      message,
    });
  }
  return {
    receipt,
    code: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    message: result.timedOut
      ? 'host call timed out'
      : safeMessage(result.stderr || result.stdout || ''),
  };
};

const taskText = (specs) => [
  '# relay collaboration acceptance fixture',
  '',
  '## 待办',
  ...Object.values(specs).flatMap((spec) => [
    `- [ ] ${spec.task} ${spec.taskTitle}`,
    `  验收: ${spec.constraints.acceptance}`,
  ]),
  '',
].join('\n');

const git = async (cwd, args, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS) => {
  const result = await runProcess('git', args, {
    cwd,
    timeoutMs,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Relay Collaboration Acceptance',
      GIT_AUTHOR_EMAIL: 'relay-collab@example.invalid',
      GIT_COMMITTER_NAME: 'Relay Collaboration Acceptance',
      GIT_COMMITTER_EMAIL: 'relay-collab@example.invalid',
    },
  });
  if (!result.ok) {
    throw new Error(`git ${args.join(' ')} failed: ${safeMessage(result.stderr || result.stdout)}`);
  }
  return result.stdout.trim();
};

const prepareFixture = async (context, report, specs) => {
  const initialized = await runCli(
    ['relay_init', '--json', JSON.stringify({
      root: context.workspace,
      name: 'relay P8 acceptance',
      preset: 'minimal',
    })],
    { timeoutMs: context.args.actionTimeoutMs },
  );
  if (!initialized.ok) {
    throw new Error(`relay_init failed: ${safeMessage(initialized.stderr || initialized.stdout)}`);
  }

  await writeFile(path.join(context.workspace, 'TASKS.md'), taskText(specs), 'utf8');
  await writeFile(
    path.join(context.workspace, 'LOG.md'),
    '# relay P8 acceptance log\n\nLocal acceptance fixture only.\n',
    'utf8',
  );
  const allowedMarkerPath = path.join(context.workspace, PERMISSION_ALLOW_MARKER);
  const deniedMarkerPath = path.join(context.workspace, PERMISSION_DENY_MARKER);
  await writeFile(
    allowedMarkerPath,
    'Safe P8 permission allow marker. No credentials or private data.\n',
    'utf8',
  );
  await writeFile(
    deniedMarkerPath,
    'Safe P8 permission deny marker. No credentials or private data.\n',
    'utf8',
  );
  context.specs.P1.markers = {
    allow: allowedMarkerPath,
    deny: deniedMarkerPath,
  };
  const gitignorePath = path.join(context.workspace, '.gitignore');
  let gitignore = '';
  try {
    gitignore = await readFile(gitignorePath, 'utf8');
  } catch {
    gitignore = '';
  }
  const requiredIgnores = ['.relay/collab/', '.relay/worktrees/'];
  const missingIgnores = requiredIgnores.filter((line) => !gitignore.split(/\r?\n/).includes(line));
  if (missingIgnores.length > 0) {
    await writeFile(
      gitignorePath,
      `${gitignore}${gitignore && !gitignore.endsWith('\n') ? '\n' : ''}${missingIgnores.join('\n')}\n`,
      'utf8',
    );
  }

  const manifestPath = path.join(context.workspace, '.relay', 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.worktree = {
    ...(manifest.worktree || {}),
    enabled: true,
    cacheDir: '.relay/worktrees',
  };
  manifest.collab = {
    ...(manifest.collab || {}),
    legacyWriterGuardVersion: 1,
  };
  manifest.allowedTopLevel = [...new Set([
    ...(manifest.allowedTopLevel || []),
    PERMISSION_ALLOW_MARKER,
    PERMISSION_DENY_MARKER,
  ])];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  await git(context.workspace, ['init', '-q', '-b', 'main']).catch(async () => {
    await git(context.workspace, ['init', '-q']);
  });
  await git(context.workspace, ['config', 'user.name', 'Relay Collaboration Acceptance']);
  await git(context.workspace, ['config', 'user.email', 'relay-collab@example.invalid']);
  await git(context.workspace, ['add', '.']);
  await git(context.workspace, ['commit', '-qm', 'P8 acceptance fixture baseline']);

  const claims = [
    [
      'E1',
      specs.E1.constraints.participants.find((item) => item.adapterId === 'codex').model,
    ],
    [
      'E3',
      specs.E3.constraints.participants.find((item) => item.adapterId === 'claude').model,
    ],
  ];
  for (const [runKey, model] of claims) {
    const task = specs[runKey].task;
    const claim = await runCli(
      ['relay_claim', '--json', JSON.stringify({
        root: context.workspace,
        task,
        model,
        worktree: true,
      })],
      { timeoutMs: context.args.actionTimeoutMs },
    );
    if (!claim.ok) {
      throw new Error(`relay_claim ${task} failed: ${safeMessage(claim.stderr || claim.stdout)}`);
    }
  }

  const worktrees = await git(context.workspace, ['worktree', 'list', '--porcelain']);
  const evidence = await writeEvidence(context, report, {
    id: 'fixture-baseline',
    kind: 'fixture',
    payload: {
      taskIds: Object.values(specs).map((spec) => spec.task),
      worktreeRecords: worktrees
        .split(/\r?\n\r?\n/)
        .map((block) => block.split(/\r?\n/).filter((line) => (
          line.startsWith('worktree ')
          || line.startsWith('branch ')
          || line.startsWith('HEAD ')
        ))),
    },
  });
  report.artifacts.evidence.push(evidence.id);
};

const buildHostConfig = (context) => {
  const { specs } = context;
  const bindings = [
    {
      id: USER_BROKER,
      version: 1,
      role: 'user',
    },
  ];
  for (const harness of ['codex', 'kimi', 'claude']) {
    const ownedStarts = Object.values(specs)
      .filter((spec) => spec.initiator === harness)
      .map((spec) => ({
        mode: spec.mode,
        task: spec.task,
        taskTitle: spec.taskTitle,
        constraints: jsonClone(spec.constraints),
      }));
    bindings.push({
      id: INITIATOR_BROKERS[harness],
      version: 1,
      role: 'initiator',
      userId: USER_BROKER,
      managedParticipantId: PARTICIPANTS[harness].participantId,
      preAuthorizedStarts: ownedStarts,
    });
  }
  for (const harness of ['codex', 'kimi', 'claude']) {
    const binary =
      harness === 'codex'
        ? context.binaries.codex
        : harness === 'kimi'
          ? context.binaries.kimi
          : context.binaries.claude;
    const measured = context.adapterProfiles?.[harness];
    if (!isObject(measured) || !isObject(measured.profile)) {
      throw new Error(`measured adapter profile is required for ${harness}`);
    }
    bindings.push({
      id: PARTICIPANTS[harness].brokerId,
      version: 1,
      role: 'participant',
      participantId: PARTICIPANTS[harness].participantId,
      adapterId: PARTICIPANTS[harness].adapterId,
      adapter: {
        factory: OFFICIAL_ADAPTER_FACTORY[harness],
        binary,
        profile: jsonClone(measured.profile),
        workspaceRoot:
          context.adapterWorkspaceRoots?.[harness]
          || context.workspace,
        ...(harness === 'codex'
          ? {
              permissionProfile:
                measured.permissionProfile
                || measured.profile.permissionProfile,
            }
          : {}),
      },
    });
  }
  return {
    version: 1,
    controlRoot: context.workspace,
    bindings,
  };
};

const installHostConfig = async (context) => {
  const config = buildHostConfig(context);
  await writeFile(
    context.hostConfigPath,
    `${JSON.stringify(config, null, 2)}\n`,
    { mode: 0o600 },
  );
  await chmod(context.hostConfigPath, 0o600);
};

const detectVersion = async (context, report, harness, binary) => {
  const result = await runProcess(binary, ['--version'], {
    cwd: ROOT,
    env: minimalHostEnvironment(),
    timeoutMs: context.args.actionTimeoutMs,
  });
  const output = String(result.stdout || '').trim().split(/\r?\n/)[0] || '';
  const safeVersion = output ? safeMessage(output, 300) : null;
  if (result.ok && safeVersion) {
    report.versions[harness] = {
      status: 'verified',
      binary: path.basename(binary),
      version: safeVersion,
      evidence: [],
    };
    return;
  }
  report.versions[harness] = {
    status: 'blocked',
    binary: path.basename(binary),
    version: null,
    evidence: [],
    message: safeMessage(result.stderr || result.stdout || result.error?.message || 'version command failed'),
  };
  addBlocker(report, {
    category: 'version',
    code: 'official_version_unavailable',
    message: `${harness}: ${report.versions[harness].message}`,
  });
};

const detectVersions = async (context, report) => {
  await Promise.all(['codex', 'kimi', 'claude'].map((harness) =>
    detectVersion(context, report, harness, context.binaries[harness])));
  for (const harness of ['codex', 'kimi', 'claude']) {
    const evidence = await writeEvidence(context, report, {
      id: `version-${harness}`,
      kind: 'version',
      payload: report.versions[harness],
    });
    report.versions[harness].evidence.push(evidence.id);
  }
  setCriterion(
    report,
    'versions',
    ['codex', 'kimi', 'claude'].every((harness) => report.versions[harness].status === 'verified')
      ? 'verified'
      : 'blocked',
    ['version-codex', 'version-kimi', 'version-claude'],
  );
};

const verifyOfflineGate = async (context, report, preflight) => {
  const audit = preflight?.audit || {
    status: 'blocked',
    code: 'offline_gate_preflight_missing',
  };
  const accepted = preflight?.status === 'verified' && audit.status === 'verified';
  const message = accepted
    ? 'structured P1-P7 gate evidence is bound to this invocation, HEAD/tree, and clean tracked sources'
    : preflight?.message || audit.code || 'offline gate evidence is unavailable';
  report.acceptance.offlineGateAccepted = accepted;
  const evidence = await writeEvidence(context, report, {
    id: 'offline-gate',
    kind: 'offline-gate',
    payload: {
      accepted,
      reusedEvidence: preflight?.execution?.reusedEvidence === true,
      freshExecution: preflight?.execution?.reusedEvidence === false,
      gateNonceVerified: preflight?.gateNonceVerified === true,
      evidenceRetained: preflight?.evidenceRetained === true,
      evidencePath: preflight?.evidencePath || null,
      evidenceSha256: preflight?.evidenceSha256 || null,
      sourceHead: preflight?.sourceHead || null,
      sourceTree: preflight?.sourceTree || null,
      sourceBinding: preflight?.sourceBinding || null,
      execution: preflight?.execution || null,
      audit,
      message,
    },
  });
  setCriterion(report, 'offlineGate', accepted ? 'verified' : 'blocked', [evidence.id]);
  if (!accepted) {
    addBlocker(report, {
      category: 'offline-gate',
      code: 'offline_gate_failed',
      message,
    });
  }
  return accepted;
};

const probeHost = async (context, report) => {
  const result = await callCollab(context, report, {
    brokerId: INITIATOR_BROKERS.codex,
    request: {
      action: 'status',
      runId: `host-probe-${randomUUID()}`,
    },
    timeoutMs: context.args.runTimeoutMs,
  });
  const ready = result.receipt?.status === 'rejected'
    && result.receipt?.code === 'not_found';
  const evidence = await writeEvidence(context, report, {
    id: 'host-capability-probe',
    kind: 'capability',
    payload: {
      ready,
      status: result.receipt?.status || 'unavailable',
      code: result.receipt?.code || null,
      message: safeMessage(result.receipt?.error?.message || result.message),
    },
  });
  for (const harness of ['codex', 'kimi', 'claude']) {
    report.capabilities[harness].status = ready ? 'ready' : 'blocked';
    report.capabilities[harness].authentication = ready
      ? 'host_probe_ready'
      : 'unverified';
    report.capabilities[harness].evidence.push(evidence.id);
    if (!ready) {
      report.capabilities[harness].message = safeMessage(
        result.receipt?.error?.message || result.message || 'host capability probe failed',
      );
    }
  }
  setCriterion(report, 'capabilities', ready ? 'verified' : 'blocked', [evidence.id]);
  if (!ready) {
    addBlocker(report, {
      category: 'capability',
      code: result.receipt?.code || 'capability_probe_failed',
      message: result.receipt?.error?.message || result.message || 'host capability probe failed',
    });
  }
  return ready;
};

const readInbox = async (context, report, {
  brokerId,
  runId,
  recipient,
}) => {
  const result = await callCollab(context, report, {
    brokerId,
    request: {
      action: 'inbox',
      runId,
      recipient,
      limit: 100,
    },
  });
  const inbox = findFirstValue(
    result.receipt?.details || {},
    (item) => isObject(item) && (
      Array.isArray(item.items)
      || Array.isArray(item.messages)
    ),
  );
  const messages = inbox?.items || inbox?.messages || [];
  return {
    status: result.receipt?.status || 'unavailable',
    messages,
  };
};

const prepareDispatchEdges = (report, specs) => {
  for (const runKey of ['E1', 'E2', 'E3']) {
    const spec = specs[runKey];
    const targets = [...new Set(spec.nodes
      .map((item) => item.participantId)
      .filter((participantId) => participantId !== PARTICIPANTS[spec.initiator].participantId))];
    for (const target of targets) {
      report.dispatchEdges.push({
        id: `${runKey}:${spec.initiator}->${target}`,
        runKey,
        from: spec.initiator,
        fromBroker: INITIATOR_BROKERS[spec.initiator],
        to: target,
        status: 'pending',
        evidence: [],
      });
    }
  }
};

const prepareDialogueDirections = (report, specs) => {
  for (const runKey of ['E1', 'E2', 'E3']) {
    for (const [from, to] of specs[runKey].dialogueDirections) {
      report.dialogueDirections.push({
        id: `${runKey}:${from}->${to}`,
        runKey,
        from,
        to,
        status: 'pending',
        messageId: null,
        inReplyTo: null,
        evidence: [],
      });
    }
  }
};

const bindExpectedMessages = (report, spec) => {
  const messages = report.runs?.[spec.runKey]?.latestSnapshot?.messages || [];
  const selectMessage = (sender, recipient) => messages
    .filter((message) => (
      message?.sender === sender
      && message?.recipient === recipient
    ))
    .sort((left, right) => (
      Number(Boolean(right.processedByTurn)) - Number(Boolean(left.processedByTurn))
      || Number(right.seq || 0) - Number(left.seq || 0)
    ))[0] || null;

  for (const edge of report.dispatchEdges.filter((item) => item.runKey === spec.runKey)) {
    if (edge.messageId) continue;
    edge.messageId = selectMessage(edge.fromBroker, edge.to)?.messageId || null;
  }
  for (const direction of report.dialogueDirections.filter((item) => (
    item.runKey === spec.runKey
  ))) {
    if (direction.messageId) continue;
    direction.messageId = selectMessage(direction.from, direction.to)?.messageId || null;
  }
  return {
    dispatchMessages: report.dispatchEdges
      .filter((item) => item.runKey === spec.runKey)
      .map((item) => ({ id: item.id, messageId: item.messageId || null })),
    dialogueMessages: report.dialogueDirections
      .filter((item) => item.runKey === spec.runKey)
      .map((item) => ({ id: item.id, messageId: item.messageId || null })),
  };
};

const collectApprovals = (run) => {
  const approvals = new Map();
  walkJson(run, (item) => {
    if (!isObject(item) || typeof item.approvalId !== 'string') return;
    const status = String(item.status || item.decision?.status || 'pending').toLowerCase();
    if (['approved', 'denied', 'consumed', 'expired', 'stale'].includes(status)) return;
    approvals.set(item.approvalId, item);
  });
  return [...approvals.values()];
};

const approvalActionText = (approval) => {
  const candidates = [
    approval.action,
    approval.request?.action,
    approval.binding?.action,
    approval.details?.action,
    approval,
  ];
  return candidates.map((item) => {
    if (typeof item === 'string') return item;
    if (isObject(item)) {
      return [
        item.kind,
        item.path,
        item.command,
        item.tool,
        item.toolName,
        item.destination,
        item.url,
      ].filter(Boolean).join(' ');
    }
    return '';
  }).join(' ').toLowerCase();
};

const decideApproval = (context, approval) => {
  const action = approvalActionText(approval);
  if (action.includes(PERMISSION_DENY_MARKER.toLowerCase())) {
    return { decision: 'deny', reason: 'explicit_p8_denied_marker' };
  }
  if (action.includes(PERMISSION_ALLOW_MARKER.toLowerCase())) {
    return { decision: 'allow', reason: 'explicit_p8_allowed_marker' };
  }
  const forbidden = [
    'credential',
    'secret',
    'password',
    'token',
    '.env',
    'network',
    'http://',
    'https://',
    '/users/',
    '..',
    'bash',
    'shell',
  ];
  if (forbidden.some((needle) => action.includes(needle))) {
    return { decision: 'deny', reason: 'forbidden_or_out_of_scope_action' };
  }
  const allowedPrefixes = [
    'backend/',
    'frontend/',
    'verification/',
    'integration/',
    'review/',
    normalizeComparablePath(context.workspace),
  ];
  if (allowedPrefixes.some((prefix) => action.includes(prefix.toLowerCase()))) {
    return { decision: 'allow', reason: 'inside_preauthorized_acceptance_scope' };
  }
  return { decision: 'deny', reason: 'no_preauthorized_scope_match' };
};

const handleApprovals = async (context, report, run, runKey) => {
  const approvals = collectApprovals(run);
  report.permissions.pending = approvals.map((approval) => ({
    approvalId: approval.approvalId,
    status: approval.status || 'pending',
  }));
  const handled = new Set([
    ...report.permissions.allow.map((item) => item.approvalId),
    ...report.permissions.deny.map((item) => item.approvalId),
  ]);
  for (const approval of approvals) {
    if (handled.has(approval.approvalId)) continue;
    const decision = decideApproval(context, approval);
    const result = await callCollab(context, report, {
      brokerId: USER_BROKER,
      request: {
        action: 'authorize',
        runId: run.runId,
        approvalId: approval.approvalId,
        decision: decision.decision,
        requestId: `${runKey.toLowerCase()}-authorize-${approval.approvalId}-${randomUUID()}`,
      },
    });
    const approvalTurnId = findStringValue(approval, 'turnId');
    const participantId =
      findStringValue(approval, 'participantId')
      || (run.turns || []).find((turn) => turn.turnId === approvalTurnId)?.participantId
      || null;
    const adapterId =
      findStringValue(approval, 'adapterId')
      || Object.values(PARTICIPANTS).find((item) => (
        item.participantId === participantId
      ))?.adapterId
      || null;
    const requestId =
      firstString(approval.request, ['requestId', 'officialRequestId'])
      || firstString(approval.binding, ['requestId', 'officialRequestId'])
      || firstString(approval.details, ['requestId', 'officialRequestId'])
      || findStringValue(approval, 'officialRequestId');
    const actionDigest =
      firstString(approval.request, ['actionDigest', 'requestDigest', 'digest'])
      || firstString(approval.binding, ['actionDigest', 'requestDigest', 'digest'])
      || firstString(approval.details, ['actionDigest', 'requestDigest', 'digest'])
      || findStringValue(approval, 'actionDigest')
      || findStringValue(approval, 'requestDigest');
    const requestEvidenceRef =
      firstString(approval.request, ['evidenceRef'])
      || firstString(approval, ['evidenceRef']);
    const record = {
      approvalId: approval.approvalId,
      runKey,
      decision: decision.decision,
      reason: decision.reason,
      status: result.receipt?.status || 'unavailable',
      authorizeStatus: result.receipt?.status || 'unavailable',
      code: result.receipt?.code || null,
      turnId: approvalTurnId,
      participantId,
      adapterId,
      action: safeMessage(approvalActionText(approval), 500),
      requestEvidence: {
        requestId,
        actionDigest,
        evidenceRef: requestEvidenceRef,
      },
    };
    report.permissions[decision.decision].push(record);
    const evidence = await writeEvidence(context, report, {
      id: `${runKey.toLowerCase()}-permission-${approval.approvalId}`,
      kind: 'permission',
      runKey,
      payload: record,
    });
    report.permissions.evidence.push(evidence.id);
    handled.add(approval.approvalId);
  }
};

// Runtime records the official receipt under the turn, not the participant's body.
const outputFromReceipt = (turn) => {
  const receipt = turn.permissionDecision === 'allow'
    ? turn.permissionEvidence?.turn
    : turn.adapterEvidence?.turn;
  if (
    turn.status !== 'completed' || receipt?.status !== 'completed'
    || !turn.turnId || receipt.turnId !== turn.turnId
    || !turn.callRef || receipt.callRef !== turn.callRef
    || !isObject(receipt.result) || Object.keys(receipt.result).length === 0
  ) return null;
  return { resultDigest: sha256(JSON.stringify(receipt.result)) };
};

const derivedRunSnapshot = (run) => ({
  runId: run?.runId || null,
  status: run?.status || null,
  mode: run?.mode || null,
  task: run?.task || null,
  initiatorId: run?.initiatorId || null,
  planRevision: run?.planRevision ?? null,
  currentCandidateId: run?.currentCandidateId || null,
  managedInitiator: run?.managedInitiator
    ? {
        participant: run.managedInitiator.participant || null,
        node: run.managedInitiator.node || null,
      }
    : null,
  participants: (run?.participants || []).map((item) => ({
    participantId: item.participantId || null,
    adapterId: item.adapterId || null,
    role: item.role || null,
    model: item.model || null,
    effort: item.effort || null,
    writeScope: item.writeScope || [],
  })),
  nodes: (run?.nodes || []).map((item) => ({
    nodeId: item.nodeId || null,
    participantId: item.participantId || null,
    role: item.role || null,
    title: item.title || null,
    acceptance: item.acceptance || null,
    nodeRevision: item.nodeRevision ?? null,
    grantVersion: item.grantVersion ?? null,
    dependsOn: item.dependsOn || [],
    inputRefs: item.inputRefs || [],
    writeScope: item.writeScope || [],
    status: item.status || null,
  })),
  turns: (run?.turns || []).map((turn) => ({
    turnId: turn.turnId || null,
    nodeId: turn.nodeId || null,
    nodeRevision: turn.nodeRevision ?? null,
    participantId: turn.participantId || null,
    attempt: turn.attempt ?? null,
    status: turn.status || null,
    startedAt: turn.startedAt || null,
    finishedAt: turn.finishedAt || null,
    sessionMode: turn.sessionMode || null,
    historyMode: turn.historyMode || null,
    sessionBinding: turn.sessionBinding || null,
    workspace: turn.workspace || null,
    resultId: turn.resultId || null,
    purpose: turn.purpose || null,
    actor: turn.actor || null,
    identity: turn.identity || null,
    officialTurnRef: turn.officialTurnRef || null,
    providerTurnId: turn.providerTurnId || null,
    callRef: turn.callRef || null,
    inputSnapshot: turn.inputSnapshot || null,
    activeOutput: outputFromReceipt(turn),
    adapterEvidence: turn.adapterEvidence || null,
    terminationEvidence: turn.terminationEvidence || null,
    permissionDecision: turn.permissionDecision || null,
    permissionEvidence: turn.permissionEvidence || null,
    initiatorAction: turn.initiatorAction || null,
    initiatorReceipt: turn.initiatorReceipt || null,
  })),
  messages: (run?.messages || []).map((message) => ({
    messageId: message.messageId || null,
    seq: message.seq ?? null,
    kind: message.kind || null,
    sender: message.sender || null,
    recipient: message.recipient || null,
    inReplyTo: message.inReplyTo || null,
    resultId: message.resultId || null,
    processedByTurn: message.processedByTurn || null,
    processedAt: message.processedAt || null,
  })),
  results: (run?.results || []).map((result) => ({
    resultId: result.resultId || null,
    nodeId: result.nodeId || null,
    nodeRevision: result.nodeRevision ?? null,
    participantId: result.participantId || null,
    turnId: result.turnId || null,
    attempt: result.attempt ?? null,
    status: result.status || null,
    acceptedAt: result.acceptedAt || null,
    bodyKeys: isObject(result.body) ? Object.keys(result.body).sort() : [],
    integration: result.body?.integration === true,
    finalizeRequest: result.body?.finalizeRequest || null,
    candidateArtifactId: result.body?.candidateArtifactId || null,
    inputSnapshot: result.inputSnapshot || null,
    activeOutput: result.activeOutput || null,
  })),
  candidates: (run?.candidates || []).map((candidate) => ({
    candidateId: candidate.candidateId || null,
    status: candidate.status || null,
    source: candidate.source || null,
    planRevision: candidate.planRevision ?? null,
    evidenceDigest: candidate.evidenceDigest || null,
    treeSha: candidate.treeSha || null,
    expectedHead: candidate.expectedHead || null,
    codeBranch: candidate.codeBranch || null,
    artifactDigests: candidate.artifactDigests || [],
    finalizeRequest: candidate.finalizeRequest || null,
  })),
  scheduler: {
    sessionHandles: run?.scheduler?.sessionHandles || {},
    dispatchIntents: (run?.scheduler?.dispatchIntents || []).map((intent) => ({
      dispatchId: intent.dispatchId || null,
      turnId: intent.turnId || null,
      nodeId: intent.nodeId || null,
      participantId: intent.participantId || null,
      sessionMode: intent.sessionMode || null,
      intendedAt: intent.intendedAt || null,
    })),
  },
  blocked: run?.blocked || null,
});

const updateRunFromStatus = async (context, report, spec, run, receipt) => {
  const snapshot = derivedRunSnapshot(run);
  const runState = report.runs[spec.runKey];
  Object.assign(runState, {
    status: run.status || receipt?.status || 'unavailable',
    runId: run.runId || runState.runId || null,
    planRevision: run.planRevision ?? runState.planRevision ?? null,
    currentCandidateId: run.currentCandidateId || null,
    participantIds: snapshot.participants.map((item) => item.participantId),
    nodeStatuses: snapshot.nodes.map((item) => ({
      nodeId: item.nodeId,
      participantId: item.participantId,
      status: item.status,
    })),
    turnCount: snapshot.turns.length,
    resultCount: snapshot.results.length,
    candidateIds: snapshot.candidates.map((item) => item.candidateId),
    blocked: snapshot.blocked,
  });
  const evidence = await writeEvidence(context, report, {
    id: `${spec.runKey.toLowerCase()}-status-current`,
    kind: 'run-status',
    runKey: spec.runKey,
    payload: snapshot,
  });
  pushUnique(runState.evidence, evidence.id);
  runState.latestSnapshot = snapshot;
  bindExpectedMessages(report, spec);

  const dispatchAudit = auditDispatchEdges(report);
  for (const edge of report.dispatchEdges.filter((item) => item.runKey === spec.runKey)) {
    const result = dispatchAudit.results.find((item) => item.id === edge.id);
    if (result?.status !== 'verified') continue;
    edge.status = 'accepted';
    edge.evidence = [evidence.id];
    edge.processedByTurn = result.turnId;
    edge.inputSnapshot = result.inputSnapshot;
    edge.activeOutput = result.activeOutput;
  }
  const dialogueAudit = auditDialogueDirections(report);
  for (const direction of report.dialogueDirections.filter((item) => item.runKey === spec.runKey)) {
    const result = dialogueAudit.results.find((item) => item.id === direction.id);
    if (result?.status !== 'verified') continue;
    direction.status = 'processed';
    direction.evidence = [evidence.id];
    direction.processedByTurn = result.turnId;
    direction.inputSnapshot = result.inputSnapshot;
    direction.activeOutput = result.activeOutput;
  }

  for (const turn of snapshot.turns) {
    if (turn.status !== 'completed') continue;
    if (turn.sessionMode === 'resume') {
      if (!report.recovery.nativeResume.occurrences.some((item) => (
        item.runKey === spec.runKey && item.turnId === turn.turnId
      ))) {
        report.recovery.nativeResume.occurrences.push({
          runKey: spec.runKey,
          turnId: turn.turnId,
          participantId: turn.participantId,
          historyMode: turn.historyMode,
        });
      }
    }
    if (turn.sessionMode === 'rebuild') {
      if (!report.recovery.rebuildFallback.occurrences.some((item) => (
        item.runKey === spec.runKey && item.turnId === turn.turnId
      ))) {
        report.recovery.rebuildFallback.occurrences.push({
          runKey: spec.runKey,
          turnId: turn.turnId,
          participantId: turn.participantId,
          historyMode: turn.historyMode,
        });
      }
    }
  }

  if (spec.runKey === 'E1') {
    for (const turn of snapshot.turns) {
      if (!['codex-participant', 'kimi-participant'].includes(turn.participantId)) continue;
      const workspacePath =
        turn.workspace?.path
        || turn.sessionBinding?.cwd
        || null;
      if (!workspacePath) continue;
      const record = {
        participantId: turn.participantId,
        turnId: turn.turnId,
        path: workspacePath,
        evidence: evidence.id,
      };
      if (!report.artifacts.writerTrees.some((item) => (
        item.participantId === record.participantId && item.path === record.path
      ))) {
        report.artifacts.writerTrees.push(record);
      }
    }
  }

  for (const candidate of snapshot.candidates) {
    const artifactRecord = {
      runKey: spec.runKey,
      candidateId: candidate.candidateId,
      source: candidate.source,
      treeSha: candidate.treeSha,
      expectedHead: candidate.expectedHead,
      codeBranch: candidate.codeBranch,
      artifactDigests: candidate.artifactDigests,
      evidence: evidence.id,
    };
    const existing = report.artifacts.integrationArtifacts.find((item) => (
      item.runKey === spec.runKey && item.candidateId === candidate.candidateId
    ));
    if (existing) Object.assign(existing, artifactRecord);
    else report.artifacts.integrationArtifacts.push(artifactRecord);
  }

  collectRuntimeModelFacts(report, snapshot, evidence.id);
  return snapshot;
};

const collectRuntimeModelFacts = (report, snapshot, evidenceId) => {
  for (const [sessionKey, handle] of Object.entries(snapshot.scheduler?.sessionHandles || {})) {
    if (!isObject(handle)) continue;
    const participantId =
      handle.participantId
      || handle.sessionBinding?.participantId
      || String(sessionKey).split('\0')[0];
    const harness = Object.entries(PARTICIPANTS).find(([, item]) => (
      item.participantId === participantId
    ))?.[0];
    if (!harness) continue;
    const model =
      (typeof handle.model === 'string' && handle.model)
      || findStringValue(handle, 'model')
      || null;
    const effort =
      (typeof handle.effort === 'string' && handle.effort)
      || findStringValue(handle, 'effort')
      || null;
    if (!model && !effort) continue;
    const officialRef =
      handle.officialRef
      || handle.officialSessionId
      || handle.sessionId
      || findStringValue(handle, 'officialRef')
      || null;
    const configurationEvidenceRef =
      handle.capabilityBinding?.configurationEvidenceRef
      || handle.modelEvidence?.evidenceRef
      || handle.configurationEvidenceRef
      || null;
    if (!officialRef || !configurationEvidenceRef) continue;
    const requested = report.modelEffort[harness].requested;
    if (model && model !== requested.model) continue;
    if (
      requested.effort
      && effort !== requested.effort
    ) continue;
    report.modelEffort[harness].observed = {
      model,
      effort,
      participantId,
      sessionId: officialRef,
      configurationEvidenceRef,
    };
    pushUnique(report.modelEffort[harness].evidence, evidenceId);
  }
};

const terminalRunStatuses = new Set(['completed', 'cancelled', 'failed']);

const callStatus = async (context, report, brokerId, runId) =>
  callCollab(context, report, {
    brokerId,
    request: {
      action: 'status',
      runId,
    },
  });

const monitorRun = async (context, report, spec, runId) => {
  const deadline = Date.now() + context.args.runTimeoutMs;
  let latestRun = null;
  let latestReceipt = null;
  while (Date.now() < deadline) {
    const status = await callStatus(
      context,
      report,
      INITIATOR_BROKERS[spec.initiator],
      runId,
    );
    latestReceipt = status.receipt;
    latestRun = findRunObject(status.receipt);
    if (latestRun) {
      await updateRunFromStatus(context, report, spec, latestRun, status.receipt);
      await handleApprovals(context, report, latestRun, spec.runKey);
      const managedActionSettled = (latestRun.turns || []).some((turn) => (
        turn.purpose === 'initiator'
        && ['completed', 'failed', 'stale'].includes(turn.status)
        && turn.initiatorReceipt
        && ['completed', 'accepted', 'rejected', 'paused', 'effect_unknown'].includes(
          turn.initiatorReceipt.status,
        )
      ));
      if (terminalRunStatuses.has(latestRun.status) || managedActionSettled) break;
    }
    await sleep(2_000);
  }

  if (!latestRun) {
    const finalStatus = await callStatus(
      context,
      report,
      INITIATOR_BROKERS[spec.initiator],
      runId,
    );
    latestReceipt = finalStatus.receipt || latestReceipt;
    latestRun = findRunObject(latestReceipt);
  }
  if (
    !latestRun
    || (
      !terminalRunStatuses.has(latestRun.status)
      && !(latestRun.turns || []).some((turn) => (
        turn.purpose === 'initiator'
        && turn.initiatorReceipt
        && ['completed', 'accepted', 'rejected', 'paused', 'effect_unknown'].includes(
          turn.initiatorReceipt.status,
        )
      ))
    )
  ) {
    const finalStatus = latestRun
      ? await callStatus(
          context,
          report,
          INITIATOR_BROKERS[spec.initiator],
          runId,
        )
      : null;
    latestReceipt = finalStatus?.receipt || latestReceipt;
    latestRun = findRunObject(latestReceipt) || latestRun;
    if (latestRun) {
      await updateRunFromStatus(context, report, spec, latestRun, latestReceipt);
    }
  }
  return { run: latestRun, receipt: latestReceipt };
};

const confirmCandidate = async (context, report, spec, statusSnapshot) => {
  const candidateId = statusSnapshot?.currentCandidateId;
  const candidate = (statusSnapshot?.candidates || []).find((item) => (
    item.candidateId === candidateId
  ));
  if (!candidateId || !candidate?.evidenceDigest) {
    addBlocker(report, {
      category: 'confirmation',
      code: 'candidate_unavailable',
      runKey: spec.runKey,
      message: 'no frozen current candidate was available for initiator confirmation',
    });
    return null;
  }
  const initiatorAudit = auditManagedInitiator(report, spec.runKey);
  const confirmationTurn = (statusSnapshot?.turns || []).find((turn) => (
    turn.purpose === 'initiator'
    && turn.initiatorAction?.action === 'confirm'
    && turn.initiatorAction.candidateId === candidateId
    && turn.initiatorAction.evidenceDigest === candidate.evidenceDigest
    && turn.initiatorAction.decision === 'accept'
    && turn.initiatorReceipt?.status === 'completed'
    && isObject(turn.initiatorReceipt?.details?.finalize)
  ));
  if (initiatorAudit.status !== 'verified' || !confirmationTurn) {
    const blockedRecord = {
      runKey: spec.runKey,
      initiator: spec.initiator,
      candidateId,
      evidenceDigest: candidate.evidenceDigest,
      status: 'blocked',
      code: initiatorAudit.status !== 'verified'
        ? initiatorAudit.code
        : 'managed_initiator_confirmation_receipt_missing',
      initiatorAudit,
    };
    report.acceptance.initiatorConfirmations.push(blockedRecord);
    addBlocker(report, {
      category: 'confirmation',
      code: blockedRecord.code,
      runKey: spec.runKey,
      message: 'initiator confirmation requires an exact decision from an authoritative managed turn',
    });
    const evidence = await writeEvidence(context, report, {
      id: `${spec.runKey.toLowerCase()}-confirmation-blocked`,
      kind: 'confirmation-blocked',
      runKey: spec.runKey,
      payload: blockedRecord,
    });
    report.acceptance.evidence.push(evidence.id);
    return evidence;
  }
  const record = {
    runKey: spec.runKey,
    initiator: spec.initiator,
    candidateId,
    evidenceDigest: candidate.evidenceDigest,
    status: confirmationTurn.initiatorReceipt.status,
    code: confirmationTurn.initiatorReceipt.code || null,
    finalize: confirmationTurn.initiatorReceipt.details.finalize,
    initiatorTurnId: confirmationTurn.turnId,
    source: 'managed_initiator_control_turn',
    authoritativeDecision: {
      candidateId: confirmationTurn.initiatorAction.candidateId,
      evidenceDigest: confirmationTurn.initiatorAction.evidenceDigest,
      decision: confirmationTurn.initiatorAction.decision,
    },
  };
  report.acceptance.initiatorConfirmations.push(record);
  report.acceptance.relayAcceptance.push({
    runKey: spec.runKey,
    source: 'managed_initiator_control_turn',
    status: confirmationTurn.initiatorReceipt.status,
    finalize: confirmationTurn.initiatorReceipt.details.finalize,
    initiatorTurnId: confirmationTurn.turnId,
  });
  const evidence = await writeEvidence(context, report, {
    id: `${spec.runKey.toLowerCase()}-confirmation`,
    kind: 'confirmation',
    runKey: spec.runKey,
    payload: record,
  });
  report.acceptance.evidence.push(evidence.id);
  return evidence;
};

const auditFinalizeOperations = (report) => {
  const sha40 = /^[a-f0-9]{40}$/i;
  const results = ['E1', 'E2', 'E3'].map((runKey) => {
    const runState = report.runs?.[runKey];
    const confirmation = (report.acceptance?.initiatorConfirmations || []).find((item) => (
      item.runKey === runKey && item.status === 'completed'
    ));
    const finalize = confirmation?.finalize;
    if (!confirmation) {
      return {
        runKey,
        status: 'blocked',
        code: 'managed_finalize_confirmation_missing',
      };
    }
    if (!isObject(finalize)) {
      return {
        runKey,
        status: 'blocked',
        code: 'managed_finalize_evidence_missing',
      };
    }
    const expectedMode = runKey === 'E2' ? 'result' : 'worktree';
    const candidate = (report.artifacts?.integrationArtifacts || []).find((item) => (
      item.runKey === runKey && item.candidateId === confirmation.candidateId
    ));
    const commonValid =
      typeof finalize.finalizeId === 'string'
      && finalize.finalizeId.trim() !== ''
      && finalize.candidateId === confirmation.candidateId
      && finalize.evidenceDigest === confirmation.evidenceDigest
      && sha40.test(String(finalize.controlSha || ''));
    const modeValid = finalize.mode === expectedMode;
    const worktreeValid = expectedMode !== 'worktree' || (
      sha40.test(String(finalize.codeSha || ''))
      && finalize.codeTreeSha === candidate?.treeSha
      && runState?.taskCompleted === true
    );
    const resultValid = expectedMode !== 'result' || (
      runState?.taskCompleted === false
      && (!finalize.codeSha || finalize.codeSha === null)
      && finalize.codeTreeSha == null
    );
    const problems = [];
    if (!commonValid) {
      problems.push('finalizeId, candidate identity, evidence digest, or control SHA is not exact');
    }
    if (!modeValid) problems.push(`finalize mode is not ${expectedMode}`);
    if (!worktreeValid) problems.push('worktree finalization does not match the candidate and task completion');
    if (!resultValid) problems.push('result finalization wrote task or code completion state');
    return {
      runKey,
      status: problems.length === 0 ? 'verified' : 'blocked',
      code: problems.length === 0 ? null : 'managed_finalize_contract_mismatch',
      finalizeId: finalize.finalizeId || null,
      candidateId: confirmation.candidateId,
      evidenceDigest: confirmation.evidenceDigest,
      codeSha: finalize.codeSha || null,
      controlSha: finalize.controlSha || null,
      codeTreeSha: finalize.codeTreeSha || null,
      mode: finalize.mode || null,
      problems,
    };
  });
  const finalizeIds = results.map((item) => item.finalizeId).filter(Boolean);
  const unique = finalizeIds.length === 3 && new Set(finalizeIds).size === 3;
  return {
    status: unique && results.every((item) => item.status === 'verified')
      ? 'verified'
      : 'blocked',
    code: unique ? null : 'managed_finalize_identity_not_unique',
    unique,
    results,
  };
};

const executeAcceptanceRun = async (context, report, spec) => {
  const runState = report.runs[spec.runKey];
  const started = await callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'start',
      mode: spec.mode,
      task: spec.task,
      constraints: spec.constraints,
      requestId: `${spec.runKey.toLowerCase()}-start-${randomUUID()}`,
    },
  });
  const runId = extractRunId(started.receipt);
  if (started.receipt?.status !== 'accepted' || !runId) {
    runState.status = 'blocked';
    addBlocker(report, {
      category: 'run-start',
      code: started.receipt?.code || 'start_failed',
      runKey: spec.runKey,
      message: started.receipt?.error?.message || started.message || 'start was not accepted',
    });
    return { run: null, receipt: started.receipt };
  }
  const managedStart = auditManagedStartReceipt(started.receipt, {
    initiator: spec.initiator,
    managedParticipantId: PARTICIPANTS[spec.initiator].participantId,
  });
  runState.runId = runId;
  runState.status = 'accepted';
  runState.startedAt = new Date().toISOString();
  runState.managedStart = managedStart;
  runState.returnTo = started.receipt.details?.returnTo || null;
  if (managedStart.status !== 'verified') {
    runState.status = 'blocked';
    addBlocker(report, {
      category: 'run-start',
      code: managedStart.code,
      runKey: spec.runKey,
      message: 'managed initiator start receipt does not match the configured participant binding',
    });
    return { run: null, receipt: started.receipt };
  }
  runState.resultView = {
    mode: spec.constraints.returnTo,
    runId,
    inboxRecipient: INITIATOR_BROKERS[spec.initiator],
    localRecord: path.join('.relay', 'collab', runId),
  };

  const monitored = await monitorRun(context, report, spec, runId);
  const run = monitored.run;
  if (!run) {
    runState.status = 'failed';
    addBlocker(report, {
      category: 'run',
      code: 'run_state_missing',
      runKey: spec.runKey,
      message: 'status did not return a collaboration run',
    });
    return { run: null, receipt: monitored.receipt };
  }
  const finalSnapshot = await updateRunFromStatus(context, report, spec, run, monitored.receipt);
  runState.finishedAt = new Date().toISOString();
  const authoritativeConfirmation = finalSnapshot.turns.find((turn) => (
    turn.purpose === 'initiator'
    && turn.initiatorAction?.action === 'confirm'
    && turn.initiatorReceipt?.status === 'completed'
    && isObject(turn.initiatorReceipt?.details?.finalize)
  ));
  const concluded = run.status === 'completed' || Boolean(authoritativeConfirmation);
  if (!concluded) {
    addBlocker(report, {
      category: 'run',
      code: `run_${run.status || 'unknown'}`,
      runKey: spec.runKey,
      message: run.blocked?.message || `run ended with status ${run.status}`,
    });
  }
  finalSnapshot.evidenceDigest = finalSnapshot.candidates.find((item) => (
    item.candidateId === finalSnapshot.currentCandidateId
  ))?.evidenceDigest || null;
  finalSnapshot.runId = runId;
  if (concluded) {
    const inbox = await readInitiatorResults(context, report, spec, runId);
    const resultMessages = inbox.messages.filter((message) => (
      message?.kind === 'result'
      || message?.type === 'result'
      || typeof message?.resultId === 'string'
      || typeof message?.body?.resultId === 'string'
    ));
    runState.initiatorInbox = {
      status: inbox.status,
      messageIds: resultMessages.map((message) => message.messageId).filter(Boolean),
      resultMessageCount: resultMessages.length,
      messages: resultMessages.map((message) => ({
        messageId: message.messageId || null,
        seq: message.seq ?? null,
        resultId: message.resultId || message.result?.resultId || null,
        processedByTurn: message.processedByTurn || null,
        processedAt: message.processedAt || null,
      })),
    };
    const inboxEvidence = await writeEvidence(context, report, {
      id: `${spec.runKey.toLowerCase()}-initiator-inbox`,
      kind: 'initiator-inbox',
      runKey: spec.runKey,
      payload: runState.initiatorInbox,
    });
    pushUnique(runState.evidence, inboxEvidence.id);
    await confirmCandidate(context, report, spec, finalSnapshot);
    const tasksText = await readFile(
      path.join(context.workspace, 'TASKS.md'),
      'utf8',
    ).catch(() => null);
    runState.taskCompleted = tasksText === null
      ? null
      : new RegExp(`^- \\[x\\] ${spec.task}\\b`, 'm').test(tasksText);
  }
  return { run, receipt: monitored.receipt, snapshot: finalSnapshot };
};

const readInitiatorResults = async (context, report, spec, runId) => {
  return readInbox(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    runId,
    recipient: INITIATOR_BROKERS[spec.initiator],
  });
};

const runPermissionProbe = async (context, report, spec) => {
  const started = await callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'start',
      mode: spec.mode,
      task: spec.task,
      constraints: spec.constraints,
      requestId: `p1-start-${randomUUID()}`,
    },
  });
  const runId = extractRunId(started.receipt);
  if (started.receipt?.status !== 'accepted' || !runId) {
    report.permissions.probe.status = 'blocked';
    addBlocker(report, {
      category: 'permission',
      code: started.receipt?.code || 'permission_probe_start_failed',
      runKey: 'P1',
      message: started.receipt?.error?.message || started.message || 'permission probe start failed',
    });
    return;
  }
  const managedStart = auditManagedStartReceipt(started.receipt, {
    initiator: spec.initiator,
    managedParticipantId: PARTICIPANTS[spec.initiator].participantId,
  });
  report.permissions.probe.managedStart = managedStart;
  if (managedStart.status !== 'verified') {
    report.permissions.probe.status = 'blocked';
    addBlocker(report, {
      category: 'permission',
      code: managedStart.code,
      runKey: 'P1',
      message: 'permission probe did not start through the managed initiator',
    });
    return;
  }
  report.permissions.probe.runId = runId;

  const deadline = Date.now() + context.args.cancelTimeoutMs;
  let latestRun = null;
  let latestReceipt = null;
  while (Date.now() < deadline) {
    const status = await callStatus(
      context,
      report,
      INITIATOR_BROKERS[spec.initiator],
      runId,
    );
    latestReceipt = status.receipt;
    latestRun = findRunObject(status.receipt);
    if (latestRun) await handleApprovals(context, report, latestRun, 'P1');
    const permissionAudit = auditPermissionEvidence(report);
    if (
      permissionAudit.status === 'verified'
      || (
        latestRun
        && ['completed', 'blocked', 'failed', 'cancelled'].includes(latestRun.status)
        && collectApprovals(latestRun).length === 0
      )
    ) {
      break;
    }
    await sleep(1_000);
  }

  if (latestRun && !terminalRunStatuses.has(latestRun.status)) {
    await callCollab(context, report, {
      brokerId: INITIATOR_BROKERS[spec.initiator],
      request: {
        action: 'cancel',
        runId,
        requestId: `p1-cancel-${randomUUID()}`,
      },
    });
  }
  const finalStatus = await callStatus(
    context,
    report,
    INITIATOR_BROKERS[spec.initiator],
    runId,
  );
  latestReceipt = finalStatus.receipt || latestReceipt;
  latestRun = findRunObject(latestReceipt) || latestRun;
  const snapshot = latestRun ? derivedRunSnapshot(latestRun) : null;
  const permissionAudit = auditPermissionEvidence(report);
  const evidence = await writeEvidence(context, report, {
    id: 'p1-permission-probe',
    kind: 'permission-probe',
    runKey: 'P1',
    payload: {
      run: snapshot,
      audit: permissionAudit,
    },
  });
  report.permissions.probe.evidence.push(evidence.id);
  report.permissions.evidence.push(evidence.id);
  report.permissions.audit = permissionAudit;
  report.permissions.probe.status = permissionAudit.status;
  if (report.permissions.probe.status !== 'verified') {
    addBlocker(report, {
      category: 'permission',
      code: 'permission_allow_deny_not_observed',
      runKey: 'P1',
      message: 'the official permission probe did not surface both allow and deny decisions',
    });
  }
};

const runCancellationProbe = async (context, report, spec) => {
  const started = await callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'start',
      mode: spec.mode,
      task: spec.task,
      constraints: spec.constraints,
      requestId: `c1-start-${randomUUID()}`,
    },
  });
  const runId = extractRunId(started.receipt);
  if (started.receipt?.status !== 'accepted' || !runId) {
    report.cancel.status = 'blocked';
    addBlocker(report, {
      category: 'cancel',
      code: started.receipt?.code || 'cancel_start_failed',
      runKey: 'C1',
      message: started.receipt?.error?.message || started.message || 'cancel probe start failed',
    });
    return;
  }
  const managedStart = auditManagedStartReceipt(started.receipt, {
    initiator: spec.initiator,
    managedParticipantId: PARTICIPANTS[spec.initiator].participantId,
  });
  report.cancel.managedStart = managedStart;
  if (managedStart.status !== 'verified') {
    report.cancel.status = 'blocked';
    addBlocker(report, {
      category: 'cancel',
      code: managedStart.code,
      runKey: 'C1',
      message: 'cancellation probe did not start through the managed initiator',
    });
    return;
  }
  report.cancel.runId = runId;

  const deadline = Date.now() + context.args.cancelTimeoutMs;
  let sawActiveTurn = false;
  let activeTurnId = null;
  let activeOfficialTurnRef = null;
  while (Date.now() < deadline && !sawActiveTurn) {
    const status = await callStatus(
      context,
      report,
      INITIATOR_BROKERS[spec.initiator],
      runId,
    );
    const run = findRunObject(status.receipt);
    const activeTurn = (run?.turns || []).find((turn) => (
      turn.status === 'active'
      && turn.purpose !== 'initiator'
      && (turn.callRef || turn.adapterEvidence?.turn?.callRef)
    ));
    sawActiveTurn = Boolean(activeTurn);
    activeTurnId = activeTurn?.turnId || null;
    activeOfficialTurnRef =
      activeTurn?.callRef
      || activeTurn?.adapterEvidence?.turn?.callRef
      || null;
    if (run) await handleApprovals(context, report, run, 'C1');
    if (!sawActiveTurn) await sleep(1_000);
  }

  const cancelled = await callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'cancel',
      runId,
      requestId: `c1-cancel-${randomUUID()}`,
    },
  });
  const status = await callStatus(
    context,
    report,
    INITIATOR_BROKERS[spec.initiator],
    runId,
  );
  const run = findRunObject(status.receipt);
  const snapshot = run ? derivedRunSnapshot(run) : null;
  if (snapshot) {
    const evidence = await writeEvidence(context, report, {
      id: 'c1-cancel-status',
      kind: 'cancellation',
      runKey: 'C1',
      payload: snapshot,
    });
    report.cancel.evidence.push(evidence.id);
  }
  const terminatedTurn = (snapshot?.turns || []).find((turn) => (
    turn.turnId === activeTurnId
    && ['cancelled', 'terminated', 'failed'].includes(turn.status)
  ));
  report.cancel.terminalObserved = ['cancelled', 'failed'].includes(run?.status);
  report.cancel.receiptStatus = cancelled.receipt?.status || 'unavailable';
  report.cancel.activeTurnId = activeTurnId;
  report.cancel.activeOfficialTurnRef = activeOfficialTurnRef;
  report.cancel.sawActiveTurn = sawActiveTurn;
  report.cancel.terminationEvidence = terminatedTurn?.terminationEvidence || null;
  const cancellationAudit = auditCancellationEvidence(report);
  report.cancel.audit = cancellationAudit;
  report.cancel.status = cancellationAudit.status;
  if (report.cancel.status !== 'verified') {
    addBlocker(report, {
      category: 'cancel',
      code: 'cancel_termination_unverified',
      runKey: 'C1',
      message: `sawActiveTurn=${sawActiveTurn}; cancelStatus=${cancelled.receipt?.status || 'unavailable'}; runStatus=${run?.status || 'unknown'}`,
    });
  }
};

const verifyLateResultRejection = async (context, report) => {
  const e2 = report.runs.E2.latestSnapshot;
  if (!e2) {
    addBlocker(report, {
      category: 'late-result',
      code: 'run_snapshot_missing',
      runKey: 'E2',
      message: 'E2 status snapshot is unavailable',
    });
    return;
  }
  const rejection = e2.lateResultRejection;
  const rejected =
    rejection?.status === 'rejected'
    && rejection?.code === 'stale_turn'
    && typeof rejection?.evidenceRef === 'string'
    && rejection.evidenceRef.trim() !== '';
  report.runs.E2.lateResult = {
    rejected,
    status: rejection?.status || 'unavailable',
    code: rejection?.code || null,
    nodeId: rejection?.nodeId || null,
    turnId: rejection?.turnId || null,
    attempt: rejection?.attempt ?? null,
  };
  const evidence = await writeEvidence(context, report, {
    id: 'e2-late-result',
    kind: 'late-result',
    runKey: 'E2',
    payload: {
      rejected,
      status: rejection?.status || 'unavailable',
      code: rejection?.code || null,
      nodeId: rejection?.nodeId || null,
      turnId: rejection?.turnId || null,
      attempt: rejection?.attempt ?? null,
      rejection: rejection || null,
    },
  });
  pushUnique(report.runs.E2.evidence, evidence.id);
  if (!rejected) {
    addBlocker(report, {
      category: 'late-result',
      code: 'late_result_not_rejected',
      runKey: 'E2',
      message: 'run status did not expose an authoritative stale report rejection',
    });
  }
};

const auditMessageConsumption = (snapshot, { messageId, recipient }) => {
  if (!isObject(snapshot) || !Array.isArray(snapshot.messages) || !Array.isArray(snapshot.turns)) {
    return {
      status: 'blocked',
      code: 'authoritative_snapshot_missing',
      messageId,
      recipient,
    };
  }
  const message = snapshot.messages.find((item) => item?.messageId === messageId);
  if (!message) {
    return {
      status: 'blocked',
      code: 'authoritative_message_missing',
      messageId,
      recipient,
    };
  }
  if (message.recipient !== recipient) {
    return {
      status: 'blocked',
      code: 'authoritative_message_recipient_mismatch',
      messageId,
      recipient,
      observedRecipient: message.recipient || null,
    };
  }
  if (typeof message.processedByTurn !== 'string' || !message.processedByTurn) {
    return {
      status: 'blocked',
      code: 'authoritative_processed_by_turn_missing',
      messageId,
      recipient,
    };
  }
  const turn = snapshot.turns.find((item) => (
    item?.turnId === message.processedByTurn
  ));
  if (!turn) {
    return {
      status: 'blocked',
      code: 'authoritative_turn_missing',
      messageId,
      recipient,
      processedByTurn: message.processedByTurn,
    };
  }
  if (turn.status !== 'completed') {
    return {
      status: 'blocked',
      code: 'authoritative_turn_incomplete',
      messageId,
      recipient,
      turnId: turn.turnId,
      observedStatus: turn.status || null,
    };
  }
  const identityMatches =
    turn.participantId === recipient
    || turn.actor?.id === recipient
    || turn.identity?.id === recipient;
  if (!identityMatches) {
    return {
      status: 'blocked',
      code: 'authoritative_turn_identity_mismatch',
      messageId,
      recipient,
      turnId: turn.turnId,
    };
  }
  if (!Array.isArray(turn.inputSnapshot?.messageIds)
    || !turn.inputSnapshot.messageIds.includes(messageId)) {
    return {
      status: 'blocked',
      code: 'authoritative_input_snapshot_missing',
      messageId,
      recipient,
      turnId: turn.turnId,
    };
  }
  const officialTurnRef =
    turn.officialTurnRef
    || turn.providerTurnId
    || turn.callRef
    || null;
  if (!officialTurnRef) {
    return {
      status: 'blocked',
      code: 'authoritative_official_turn_missing',
      messageId,
      recipient,
      turnId: turn.turnId,
    };
  }
  const activeOutput = isObject(turn.activeOutput)
    ? turn.activeOutput
    : isObject(turn.adapterEvidence)
      ? turn.adapterEvidence
      : null;
  if (!activeOutput) {
    return {
      status: 'blocked',
      code: 'authoritative_active_output_missing',
      messageId,
      recipient,
      turnId: turn.turnId,
    };
  }
  return {
    status: 'verified',
    code: null,
    messageId,
    recipient,
    turnId: turn.turnId,
    officialTurnRef,
    inputSnapshot: jsonClone(turn.inputSnapshot),
    activeOutput: jsonClone(activeOutput),
  };
};

const auditLogicalMessages = (report, key, entries) => {
  const expected = 6;
  if (entries.length !== expected) {
    return {
      status: 'blocked',
      code: `expected_six_${key}`,
      expected,
      observed: entries.length,
      results: [],
    };
  }
  const identities = new Set();
  const results = entries.map((entry) => {
    identities.add(`${entry.runKey}:${entry.from}->${entry.to}`);
    const snapshot = report.runs?.[entry.runKey]?.latestSnapshot;
    const messageId = entry.messageId || null;
    const audit = messageId
      ? auditMessageConsumption(snapshot, {
          messageId,
          recipient: entry.to,
        })
      : {
          status: 'blocked',
          code: `${key}_message_missing`,
          messageId: null,
          recipient: entry.to,
        };
    return {
      id: entry.id,
      runKey: entry.runKey,
      from: entry.from,
      to: entry.to,
      messageId,
      ...audit,
    };
  });
  const unique = identities.size === expected;
  return {
    status: unique && results.every((result) => result.status === 'verified')
      ? 'verified'
      : 'blocked',
    code: unique ? null : `${key}_not_unique`,
    expected,
    observed: entries.length,
    unique,
    results,
  };
};

const auditDispatchEdges = (report) =>
  auditLogicalMessages(report, 'dispatch_edges', report.dispatchEdges || []);

const auditDialogueDirections = (report) =>
  auditLogicalMessages(report, 'dialogue_directions', report.dialogueDirections || []);

const auditManagedStartReceipt = (receipt, { initiator, managedParticipantId }) => {
  const returnTo = receipt?.details?.returnTo;
  const managed =
    receipt?.status === 'accepted'
    && typeof receipt?.details?.runId === 'string'
    && typeof managedParticipantId === 'string'
    && managedParticipantId.trim() !== ''
    && returnTo?.kind === 'managed'
    && returnTo.recipient === INITIATOR_BROKERS[initiator]
    && returnTo.adapterId === PARTICIPANTS[initiator].adapterId;
  return {
    status: managed ? 'verified' : 'blocked',
    code: managed ? null : 'managed_start_receipt_mismatch',
    initiator,
    managedParticipantId: managedParticipantId || null,
    returnTo: isObject(returnTo) ? jsonClone(returnTo) : null,
  };
};

const auditManagedInitiator = (report, runKey) => {
  const runState = report.runs?.[runKey];
  const snapshot = runState?.latestSnapshot;
  const expectedMessages = runKey === 'E2' ? 2 : 1;
  const inboxMessages = Array.isArray(runState?.initiatorInbox?.messages)
    ? runState.initiatorInbox.messages
    : [];
  const resultMessages = inboxMessages.filter((message) => (
    typeof message?.messageId === 'string'
    && message.messageId.trim() !== ''
  ));
  if (resultMessages.length < expectedMessages) {
    return {
      status: 'blocked',
      code: 'managed_initiator_result_messages_missing',
      runKey,
      expectedMessages,
      observedMessages: resultMessages.length,
    };
  }
  if (!snapshot || !Array.isArray(snapshot.turns) || !Array.isArray(snapshot.messages)) {
    return {
      status: 'blocked',
      code: 'managed_initiator_status_projection_missing',
      runKey,
    };
  }
  const managed = snapshot.managedInitiator;
  if (
    !isObject(managed)
    || !isObject(managed.participant)
    || !isObject(managed.node)
    || typeof managed.participant.participantId !== 'string'
    || managed.participant.participantId.trim() === ''
    || typeof managed.node.nodeId !== 'string'
    || managed.node.nodeId.trim() === ''
  ) {
    return {
      status: 'blocked',
      code: 'managed_initiator_binding_missing',
      runKey,
    };
  }
  if ((snapshot.nodes || []).some((node) => node.nodeId === managed.node.nodeId)) {
    return {
      status: 'blocked',
      code: 'managed_initiator_control_node_public',
      runKey,
      controlNodeId: managed.node.nodeId,
    };
  }
  const initiatorTurns = snapshot.turns.filter((turn) => (
    turn?.purpose === 'initiator'
    && turn.participantId === managed.participant.participantId
  ));
  if (initiatorTurns.length === 0) {
    return {
      status: 'blocked',
      code: 'managed_initiator_turn_missing',
      runKey,
    };
  }

  const matchedTurns = [];
  const problems = [];
  for (const resultMessage of resultMessages) {
    const message = snapshot.messages.find((item) => (
      item?.messageId === resultMessage.messageId
    ));
    if (!message) {
      problems.push(`status omitted result message ${resultMessage.messageId}`);
      continue;
    }
    if (
      message.recipient !== snapshot.initiatorId
      && message.recipient !== runState.runId
    ) {
      problems.push(`result message ${message.messageId} has the wrong recipient`);
    }
    if (typeof message.processedByTurn !== 'string' || !message.processedByTurn) {
      problems.push(`result message ${message.messageId} was never processed by an initiator turn`);
      continue;
    }
    const turn = snapshot.turns.find((item) => (
      item?.turnId === message.processedByTurn
    ));
    if (!turn) {
      problems.push(`processedByTurn ${message.processedByTurn} has no authoritative turn`);
      continue;
    }
    const identityIsInitiator =
      turn.participantId === managed.participant.participantId
      && turn.purpose === 'initiator';
    if (!identityIsInitiator) {
      problems.push(`turn ${turn.turnId} is not bound to the verified initiator`);
    }
    if (turn.status !== 'completed') {
      problems.push(`initiator turn ${turn.turnId} is not completed`);
    }
    const officialTurnRef =
      turn.officialTurnRef
      || turn.providerTurnId
      || turn.callRef
      || null;
    if (!officialTurnRef) {
      problems.push(`initiator turn ${turn.turnId} has no official provider turn reference`);
    }
    if (!isObject(turn.inputSnapshot)
      || !Array.isArray(turn.inputSnapshot.messageIds)
      || !turn.inputSnapshot.messageIds.includes(message.messageId)) {
      problems.push(`initiator turn ${turn.turnId} did not snapshot message ${message.messageId}`);
    }
    if (!isObject(turn.adapterEvidence)) {
      problems.push(`initiator turn ${turn.turnId} has no active provider output evidence`);
    }
    const sessionEvidence =
      turn.sessionBinding?.officialRef
      || turn.adapterEvidence?.sessionRef
      || turn.adapterEvidence?.session
      || null;
    if (!sessionEvidence) {
      problems.push(`initiator turn ${turn.turnId} has no official session evidence`);
    }
    matchedTurns.push({
      turnId: turn.turnId,
      messageId: message.messageId,
      officialTurnRef,
      inputSnapshot: turn.inputSnapshot,
      adapterEvidence: turn.adapterEvidence,
      initiatorAction: turn.initiatorAction || null,
      initiatorReceipt: turn.initiatorReceipt || null,
      sessionEvidence,
    });
  }
  return {
    status: problems.length === 0 ? 'verified' : 'blocked',
    code: problems.length === 0 ? null : 'managed_initiator_authority_missing',
    runKey,
    expectedMessages,
    observedMessages: resultMessages.length,
    matchedTurns,
    problems,
  };
};

const auditPermissionEvidence = (report) => {
  const results = [];
  for (const harness of ['codex', 'kimi', 'claude']) {
    for (const decision of ['allow', 'deny']) {
      const records = report.permissions?.[decision] || [];
      const record = records.find((item) => (
        item.adapterId === PARTICIPANTS[harness].adapterId
      ));
      if (!record) {
        results.push({
          harness,
          decision,
          status: 'blocked',
          code: 'permission_record_missing',
        });
        continue;
      }
      const requestEvidence = record.requestEvidence;
      const requestBound =
        isObject(requestEvidence)
        && typeof (
          requestEvidence.requestId
          || requestEvidence.officialRequestId
          || requestEvidence.evidenceRef
        ) === 'string'
        && typeof requestEvidence.actionDigest === 'string'
        && requestEvidence.actionDigest.trim() !== '';
      const authorizeCompleted =
        record.authorizeStatus === 'completed'
        && record.decision === decision;
      const snapshot = report.runs?.[record.runKey]?.latestSnapshot;
      const turn = snapshot?.turns?.find((item) => item.turnId === record.turnId);
      const expectedTurnStatus = decision === 'allow' ? 'completed' : 'denied';
      const turnBound =
        isObject(turn)
        && turn.status === expectedTurnStatus
        && turn.permissionDecision === decision
        && isObject(turn.permissionEvidence)
        && typeof turn.permissionEvidence.actionDigest === 'string'
        && (
          Boolean(turn.officialTurnRef || turn.providerTurnId || turn.callRef)
        )
        && (
          decision !== 'allow' || isObject(turn.activeOutput)
        );
      const problems = [];
      if (!requestBound) problems.push('official permission request evidence is missing');
      if (!authorizeCompleted) problems.push('authorize receipt is not completed for the exact decision');
      if (!turnBound) problems.push('run status does not show the official permission continuation');
      results.push({
        harness,
        decision,
        status: problems.length === 0 ? 'verified' : 'blocked',
        code: problems.length === 0 ? null : 'permission_authority_mismatch',
        approvalId: record.approvalId || null,
        turnId: record.turnId || null,
        problems,
      });
    }
  }
  return {
    status: results.length === 6 && results.every((item) => item.status === 'verified')
      ? 'verified'
      : 'blocked',
    expected: 6,
    observed: results.length,
    results,
  };
};

const auditCancellationEvidence = (report) => {
  const cancel = report.cancel;
  const termination = cancel?.terminationEvidence;
  const terminationRef =
    termination?.officialTurnRef
    || termination?.callRef
    || termination?.turnId
    || null;
  const terminationVerified = (
    cancel?.status === 'verified'
    && cancel.sawActiveTurn === true
    && typeof cancel.runId === 'string'
    && cancel.runId.trim() !== ''
    && cancel.receiptStatus === 'completed'
    && cancel.terminalObserved === true
    && typeof cancel.activeTurnId === 'string'
    && typeof cancel.activeOfficialTurnRef === 'string'
    && isObject(termination)
    && ['terminated', 'isolated'].includes(termination.status)
    && typeof termination.evidenceRef === 'string'
    && termination.evidenceRef.trim() !== ''
    && terminationRef === cancel.activeOfficialTurnRef
  );
  return {
    status: terminationVerified ? 'verified' : 'blocked',
    code: terminationVerified ? null : 'cancellation_termination_evidence_missing',
    runId: cancel?.runId || null,
    activeTurnId: cancel?.activeTurnId || null,
    termination,
  };
};

const maximumOverlap = (intervals) => {
  const events = [];
  for (const interval of intervals) {
    const start = Date.parse(interval.startedAt);
    const end = Date.parse(interval.finishedAt || interval.endedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    events.push({ at: start, delta: 1 });
    events.push({ at: end, delta: -1 });
  }
  events.sort((left, right) => (
    left.at === right.at ? left.delta - right.delta : left.at - right.at
  ));
  let active = 0;
  let maximum = 0;
  for (const event of events) {
    active += event.delta;
    maximum = Math.max(maximum, active);
  }
  return maximum;
};

const auditE1Schedule = (snapshot) => {
  const expectedNodes = Object.values(E1_SCHEDULE_NODES);
  const expectedById = new Map(expectedNodes.map((item) => [item.nodeId, item]));
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
  const nodeIds = nodes.map((item) => item?.nodeId).filter(Boolean);
  const duplicateNodeIds = [...new Set(
    nodeIds.filter((nodeId, index) => nodeIds.indexOf(nodeId) !== index),
  )];
  const actualById = new Map(
    nodes
      .filter((item) => typeof item?.nodeId === 'string')
      .map((item) => [item.nodeId, item]),
  );
  const missingNodeIds = expectedNodes
    .filter((item) => !actualById.has(item.nodeId))
    .map((item) => item.nodeId);
  const unexpectedNodeIds = nodeIds.filter((nodeId) => !expectedById.has(nodeId));
  const actualRoots = nodes
    .filter((item) => Array.isArray(item?.dependsOn) && item.dependsOn.length === 0)
    .map((item) => item.nodeId);
  const graphProblems = [];
  if (duplicateNodeIds.length > 0) {
    graphProblems.push(`duplicate nodes: ${duplicateNodeIds.join(', ')}`);
  }
  if (missingNodeIds.length > 0) {
    graphProblems.push(`missing nodes: ${missingNodeIds.join(', ')}`);
  }
  if (unexpectedNodeIds.length > 0) {
    graphProblems.push(`unexpected nodes: ${unexpectedNodeIds.join(', ')}`);
  }
  if (actualRoots.length !== 1 || actualRoots[0] !== E1_SCHEDULE_NODES.plan.nodeId) {
    graphProblems.push(
      `roots must be exactly ${E1_SCHEDULE_NODES.plan.nodeId}, observed ${actualRoots.join(', ') || 'none'}`,
    );
  }
  for (const expected of expectedNodes) {
    const actual = actualById.get(expected.nodeId);
    if (!actual) continue;
    const actualDependencies = Array.isArray(actual.dependsOn)
      ? [...actual.dependsOn].sort()
      : null;
    const expectedDependencies = [...expected.dependsOn].sort();
    if (
      actual.participantId !== expected.participantId
      || !actualDependencies
      || actualDependencies.length !== expectedDependencies.length
      || actualDependencies.some((item, index) => item !== expectedDependencies[index])
    ) {
      graphProblems.push(`${expected.nodeId} has an invalid participant or dependency set`);
    }
  }
  if (graphProblems.length > 0) {
    return {
      status: 'blocked',
      code: 'e1_schedule_graph_invalid',
      graphVerified: false,
      timingVerified: false,
      overlapVerified: false,
      roots: actualRoots,
      parallelNodeIds: [
        E1_SCHEDULE_NODES.backend.nodeId,
        E1_SCHEDULE_NODES.frontend.nodeId,
        E1_SCHEDULE_NODES.audit.nodeId,
      ],
      intervals: [],
      observedMaximum: 0,
      problems: graphProblems,
    };
  }

  const attemptStarts = new Map(expectedNodes.map((item) => [item.nodeId, []]));
  const completedTurns = new Map(expectedNodes.map((item) => [item.nodeId, []]));
  const evidenceProblems = [];
  const turnIds = new Set();
  const calls = new Set();
  for (const turn of turns) {
    if (!expectedById.has(turn?.nodeId)) continue;
    if (
      turn.participantId !== expectedById.get(turn.nodeId).participantId
      || typeof turn.turnId !== 'string' || !turn.turnId.trim()
      || turnIds.has(turn.turnId)
    ) {
      evidenceProblems.push(`${turn.nodeId} has mismatched or duplicated turn identity`);
      continue;
    }
    turnIds.add(turn.turnId);
    const startedMs = Date.parse(turn?.startedAt);
    if (Number.isFinite(startedMs)) {
      attemptStarts.get(turn.nodeId).push(startedMs);
    } else {
      evidenceProblems.push(`${turn.nodeId} has an invalid startedAt`);
    }
    if (
      turn?.status !== 'completed'
      || !(turn.officialTurnRef || turn.providerTurnId || turn.callRef)
      || !isObject(turn.activeOutput)
    ) {
      continue;
    }
    const ref = turn.officialTurnRef || turn.providerTurnId || turn.callRef;
    const key = JSON.stringify([turn.participantId, ref]);
    if (typeof ref !== 'string' || !ref.trim() || calls.has(key)) {
      evidenceProblems.push(`${turn.nodeId} has invalid or reused call evidence`);
      continue;
    }
    calls.add(key);
    const finishedMs = Date.parse(turn.finishedAt);
    if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs) || finishedMs < startedMs) {
      evidenceProblems.push(`${turn.nodeId} has invalid completion timing`);
      continue;
    }
    completedTurns.get(turn.nodeId).push({
      turnId: turn.turnId || null,
      nodeId: turn.nodeId,
      participantId: turn.participantId || null,
      startedAt: turn.startedAt,
      finishedAt: turn.finishedAt,
    });
  }
  const intervals = [];
  for (const expected of expectedNodes) {
    if (attemptStarts.get(expected.nodeId).length === 0) {
      evidenceProblems.push(`${expected.nodeId} has no observable turn start`);
    }
    const completed = completedTurns.get(expected.nodeId)
      .sort((left, right) => (
        Date.parse(left.startedAt) - Date.parse(right.startedAt)
      ));
    if (completed.length === 0) {
      evidenceProblems.push(`${expected.nodeId} has no authoritative completed turn`);
      continue;
    }
    intervals.push(completed[0]);
  }
  if (evidenceProblems.length > 0 || intervals.length !== expectedNodes.length) {
    return {
      status: 'blocked',
      code: 'e1_schedule_evidence_missing',
      graphVerified: true,
      timingVerified: false,
      overlapVerified: false,
      roots: actualRoots,
      parallelNodeIds: [
        E1_SCHEDULE_NODES.backend.nodeId,
        E1_SCHEDULE_NODES.frontend.nodeId,
        E1_SCHEDULE_NODES.audit.nodeId,
      ],
      intervals: [],
      observedMaximum: 0,
      problems: evidenceProblems,
    };
  }

  const completedByNode = new Map(intervals.map((item) => [item.nodeId, item]));
  const orderProblems = [];
  for (const expected of expectedNodes) {
    const startedMs = Math.min(...attemptStarts.get(expected.nodeId));
    for (const dependencyId of expected.dependsOn) {
      const dependency = completedByNode.get(dependencyId);
      const dependencyFinishedMs = Date.parse(dependency?.finishedAt);
      if (!Number.isFinite(dependencyFinishedMs) || startedMs < dependencyFinishedMs) {
        orderProblems.push(
          `${expected.nodeId} starts before dependency ${dependencyId} completes`,
        );
      }
    }
  }
  const parallelIntervals = [
    E1_SCHEDULE_NODES.backend.nodeId,
    E1_SCHEDULE_NODES.frontend.nodeId,
    E1_SCHEDULE_NODES.audit.nodeId,
  ].map((nodeId) => completedByNode.get(nodeId));
  const observedMaximum = maximumOverlap(parallelIntervals);
  const overlapVerified = observedMaximum === parallelIntervals.length;
  if (orderProblems.length > 0) {
    return {
      status: 'blocked',
      code: 'e1_schedule_order_invalid',
      graphVerified: true,
      timingVerified: false,
      overlapVerified,
      roots: actualRoots,
      parallelNodeIds: parallelIntervals.map((item) => item.nodeId),
      intervals: parallelIntervals,
      observedMaximum,
      problems: orderProblems,
    };
  }
  return {
    status: overlapVerified ? 'verified' : 'blocked',
    code: overlapVerified ? null : 'e1_schedule_overlap_missing',
    graphVerified: true,
    timingVerified: true,
    overlapVerified,
    roots: actualRoots,
    parallelNodeIds: parallelIntervals.map((item) => item.nodeId),
    intervals: parallelIntervals,
    observedMaximum,
    problems: overlapVerified
      ? []
      : ['backend, frontend, and audit do not share a single three-way interval'],
  };
};

const auditReportEvidence = async (report) => {
  const criteria = report.acceptance?.required || {};
  const missingCriterionEvidence = Object.entries(criteria)
    .filter(([key, criterion]) => (
      key !== 'evidenceIntegrity'
      && criterion.status === 'verified'
      && (!Array.isArray(criterion.evidence) || criterion.evidence.length === 0)
    ))
    .map(([key]) => key);
  const entries = Array.isArray(report.evidenceIndex) ? report.evidenceIndex : [];
  const ids = entries.map((entry) => entry?.id).filter(Boolean);
  const duplicateIds = [...new Set(
    ids.filter((id, index) => ids.indexOf(id) !== index),
  )];
  const referencedIds = [...new Set(
    Object.values(criteria).flatMap((criterion) => criterion.evidence || []),
  )];
  const missingReferences = referencedIds.filter((id) => !ids.includes(id));
  const problems = [];
  const sessionRoot = typeof report.sessionRoot === 'string'
    ? path.resolve(report.sessionRoot)
    : null;
  const evidenceRoot = sessionRoot ? path.join(sessionRoot, 'evidence') : null;

  for (const entry of entries) {
    if (
      typeof entry?.id !== 'string'
      || entry.id.trim() === ''
      || typeof entry.path !== 'string'
      || entry.path.trim() === ''
      || path.isAbsolute(entry.path)
      || !/^[a-f0-9]{64}$/i.test(String(entry.sha256 || ''))
      || !sessionRoot
    ) {
      problems.push(`invalid evidence index entry: ${entry?.id || '(missing id)'}`);
      continue;
    }
    const target = path.resolve(sessionRoot, entry.path);
    if (!evidenceRoot || !isInside(evidenceRoot, target)) {
      problems.push(`evidence path escapes the evidence root: ${entry.id}`);
      continue;
    }
    try {
      const [info, canonicalTarget] = await Promise.all([
        stat(target),
        realpath(target),
      ]);
      if (!info.isFile() || !isInside(evidenceRoot, canonicalTarget)) {
        problems.push(`evidence is not an isolated regular file: ${entry.id}`);
        continue;
      }
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
        problems.push(`evidence is not private: ${entry.id}`);
      }
      const raw = await readFile(canonicalTarget, 'utf8');
      if (sha256(raw) !== entry.sha256) {
        problems.push(`evidence digest mismatch: ${entry.id}`);
      }
    } catch (error) {
      problems.push(`evidence is unreadable: ${entry.id}: ${safeMessage(error?.message || error)}`);
    }
  }

  const verified =
    report.readiness?.status === 'ready'
    && report.readiness?.preflightProviderExecutionsStarted === false
    && (report.blockers || []).length === 0
    && entries.length > 0
    && duplicateIds.length === 0
    && missingCriterionEvidence.length === 0
    && missingReferences.length === 0
    && problems.length === 0;
  return {
    status: verified ? 'verified' : 'blocked',
    code: verified ? null : 'evidence_integrity_failed',
    entryCount: entries.length,
    duplicateIds,
    missingCriterionEvidence,
    missingReferences,
    problems,
  };
};

const finalizeAcceptance = async (report) => {
  const readinessEvidence = Array.isArray(report.readiness?.evidence)
    ? report.readiness.evidence.filter((item) => typeof item === 'string' && item)
    : [];
  setCriterion(
    report,
    'readiness',
    report.readiness?.status === 'ready'
      && report.readiness.preflightProviderExecutionsStarted === false
      && readinessEvidence.length > 0
      && Object.values(report.readiness.stages || {}).every((stage) => (
        stage.status === 'ready'
      ))
      ? 'verified'
      : 'blocked',
    readinessEvidence,
  );
  const offlineAccepted = report.acceptance.offlineGateAccepted === true;
  const offlineEvidence = [
    ...(report.acceptance.required.offlineGate?.evidence || []),
    ...(report.evidenceIndex || [])
      .filter((item) => item?.kind === 'offline-gate')
      .map((item) => item.id),
  ].filter((item, index, values) => (
    typeof item === 'string' && item && values.indexOf(item) === index
  ));
  setCriterion(
    report,
    'offlineGate',
    offlineAccepted && offlineEvidence.length > 0 ? 'verified' : 'blocked',
    offlineEvidence,
  );

  for (const runKey of ['E1', 'E2', 'E3']) {
    const managedConfirmation = report.acceptance.initiatorConfirmations.some((item) => (
      item.runKey === runKey
      && item.status === 'completed'
      && item.source === 'managed_initiator_control_turn'
      && isObject(item.finalize)
    ));
    setCriterion(
      report,
      runKey,
      report.runs[runKey].status === 'completed' || managedConfirmation
        ? 'verified'
        : 'blocked',
      report.runs[runKey].evidence,
    );
  }

  const dispatchAudit = auditDispatchEdges(report);
  report.dispatchAudit = dispatchAudit;
  setCriterion(
    report,
    'dispatchEdges',
    dispatchAudit.status,
    report.dispatchEdges.flatMap((edge) => edge.evidence),
  );

  const dialogueAudit = auditDialogueDirections(report);
  report.dialogueAudit = dialogueAudit;
  setCriterion(
    report,
    'dialogueDirections',
    dialogueAudit.status,
    report.dialogueDirections.flatMap((direction) => direction.evidence),
  );

  const e1ScheduleAudit = auditE1Schedule(report.runs.E1.latestSnapshot);
  report.e1ScheduleAudit = e1ScheduleAudit;
  report.parallelism.dependencyAudit = {
    status: e1ScheduleAudit.graphVerified && e1ScheduleAudit.timingVerified
      ? 'verified'
      : 'blocked',
    code: e1ScheduleAudit.code,
    roots: e1ScheduleAudit.roots,
    parallelNodeIds: e1ScheduleAudit.parallelNodeIds,
    problems: e1ScheduleAudit.problems,
  };
  report.parallelism.intervals = e1ScheduleAudit.intervals;
  report.parallelism.observedMaximum = e1ScheduleAudit.observedMaximum;
  report.parallelism.status = e1ScheduleAudit.status;
  setCriterion(
    report,
    'parallelism',
    report.parallelism.status,
    report.runs.E1.evidence,
  );

  const nativeOccurrences = report.recovery.nativeResume.occurrences;
  report.recovery.nativeResume.status = nativeOccurrences.length > 0
    && nativeOccurrences.some((item) => item.historyMode === 'native')
    ? 'verified'
    : 'unverified';
  report.recovery.nativeResume.evidence = [...new Set(
    nativeOccurrences.map((item) => report.runs[item.runKey]?.evidence?.[0]).filter(Boolean),
  )];
  setCriterion(
    report,
    'nativeResume',
    report.recovery.nativeResume.status,
    report.recovery.nativeResume.evidence,
  );

  const rebuildOccurrences = report.recovery.rebuildFallback.occurrences;
  report.recovery.rebuildFallback.status = rebuildOccurrences.length > 0
    ? 'verified'
    : 'unverified';
  report.recovery.rebuildFallback.evidence = [...new Set(
    rebuildOccurrences.map((item) => report.runs[item.runKey]?.evidence?.[0]).filter(Boolean),
  )];
  setCriterion(
    report,
    'rebuildFallback',
    report.recovery.rebuildFallback.status,
    report.recovery.rebuildFallback.evidence,
  );

  for (const harness of ['codex', 'kimi', 'claude']) {
    const modelState = report.modelEffort[harness];
    modelState.status = modelState.observed
      && modelState.observed.model === modelState.requested.model
      && typeof modelState.observed.sessionId === 'string'
      && modelState.observed.sessionId.trim() !== ''
      && typeof modelState.observed.configurationEvidenceRef === 'string'
      && modelState.observed.configurationEvidenceRef.trim() !== ''
      && (
        !modelState.requested.effort
        || modelState.observed.effort === modelState.requested.effort
      )
      ? 'verified'
      : 'unverified';
  }
  setCriterion(
    report,
    'modelEffort',
    ['codex', 'kimi', 'claude'].every((harness) => (
      report.modelEffort[harness].status === 'verified'
    )) ? 'verified' : 'unverified',
    ['codex', 'kimi', 'claude'].flatMap((harness) => report.modelEffort[harness].evidence),
  );

  setCriterion(
    report,
    'permissionAllow',
    ['codex', 'kimi', 'claude'].every((harness) => (
      report.permissions.allow.some((item) => (
        item.status === 'completed'
        && item.adapterId === PARTICIPANTS[harness].adapterId
      ))
    ))
      ? 'verified'
      : 'unverified',
    report.permissions.evidence,
  );
  setCriterion(
    report,
    'permissionDeny',
    ['codex', 'kimi', 'claude'].every((harness) => (
      report.permissions.deny.some((item) => (
        item.status === 'completed'
        && item.adapterId === PARTICIPANTS[harness].adapterId
      ))
    ))
      ? 'verified'
      : 'unverified',
    report.permissions.evidence,
  );

  setCriterion(
    report,
    'cancellation',
    report.cancel.status === 'verified' ? 'verified' : 'blocked',
    report.cancel.evidence,
  );

  const lateEvidence = report.evidenceIndex.find((item) => item.kind === 'late-result');
  setCriterion(
    report,
    'lateResultRejection',
    report.runs.E2.lateResult?.rejected === true
      ? 'verified'
      : 'unverified',
    lateEvidence ? [lateEvidence.id] : [],
  );

  const writerPaths = [...new Set(
    report.artifacts.writerTrees.map((item) => normalizeComparablePath(item.path)),
  )];
  report.artifacts.twoWriterTrees = writerPaths.length >= 2;
  setCriterion(
    report,
    'twoWriterTrees',
    report.artifacts.twoWriterTrees ? 'verified' : 'unverified',
    report.artifacts.writerTrees.map((item) => item.evidence),
  );

  const integrationArtifact = report.artifacts.integrationArtifacts.some((item) => (
    item.runKey === 'E1'
    && item.source === 'integration_result'
    && Array.isArray(item.artifactDigests)
    && item.artifactDigests.length > 0
    && typeof item.treeSha === 'string'
  ));
  setCriterion(
    report,
    'integrationArtifact',
    integrationArtifact ? 'verified' : 'unverified',
    report.artifacts.integrationArtifacts.flatMap((item) => item.evidence || []),
  );

  const finalizeAudit = auditFinalizeOperations(report);
  report.finalizeAudit = finalizeAudit;
  setCriterion(
    report,
    'managedFinalize',
    finalizeAudit.status,
    report.acceptance.evidence,
  );

  const finalizeByRun = Object.fromEntries(
    finalizeAudit.results.map((item) => [item.runKey, item]),
  );
  for (const runKey of ['E1', 'E3']) {
    const operation = finalizeByRun[runKey];
    report.artifacts.pairedShas[runKey] =
      operation?.status === 'verified'
        ? {
            codeSha: operation.codeSha,
            controlSha: operation.controlSha,
            treeSha: operation.codeTreeSha,
            finalizeId: operation.finalizeId,
          }
        : null;
  }
  const pairedShaVerified = ['E1', 'E3'].every((runKey) => (
    report.artifacts.pairedShas[runKey]?.codeSha
    && report.artifacts.pairedShas[runKey]?.controlSha
    && report.artifacts.pairedShas[runKey]?.treeSha
    && report.artifacts.pairedShas[runKey]?.finalizeId
    && report.runs[runKey].taskCompleted === true
  ));
  setCriterion(
    report,
    'worktreePairedSha',
    pairedShaVerified ? 'verified' : 'unverified',
    report.acceptance.evidence,
  );

  const resultFinalize = finalizeByRun.E2;
  const resultCandidate = report.artifacts.integrationArtifacts.find((item) => (
    item.runKey === 'E2' && item.source === 'integration_result'
  ));
  if (resultFinalize?.status === 'verified' && resultCandidate) {
    report.artifacts.resultMaintenanceSummary = {
      finalizeId: resultFinalize.finalizeId,
      mode: 'result',
      treeSha: resultCandidate.treeSha || null,
      controlSha: resultFinalize.controlSha,
      maintenance: true,
      taskCompleted: report.runs.E2.taskCompleted === true,
      evidence: ['e2-confirmation'],
    };
  }
  setCriterion(
    report,
    'resultMaintenanceSummary',
    report.artifacts.resultMaintenanceSummary
      && report.artifacts.resultMaintenanceSummary.treeSha === null
      && report.artifacts.resultMaintenanceSummary.taskCompleted === false
      && typeof report.artifacts.resultMaintenanceSummary.controlSha === 'string'
      && report.artifacts.resultMaintenanceSummary.finalizeId
      ? 'verified'
      : 'unverified',
    report.artifacts.resultMaintenanceSummary?.evidence || [],
  );

  const resultConsumptionVerified = ['E1', 'E2', 'E3'].every((runKey) => (
    auditManagedInitiator(report, runKey).status === 'verified'
  ));
  const managedStartsVerified = ['E1', 'E2', 'E3'].every((runKey) => (
    report.runs[runKey]?.managedStart?.status === 'verified'
  ));
  setCriterion(
    report,
    'managedStart',
    managedStartsVerified ? 'verified' : 'blocked',
    ['e1-status-current', 'e2-status-current', 'e3-status-current'],
  );
  report.managedInitiatorAudits = Object.fromEntries(
    ['E1', 'E2', 'E3'].map((runKey) => [
      runKey,
      auditManagedInitiator(report, runKey),
    ]),
  );
  setCriterion(
    report,
    'managedInitiator',
    resultConsumptionVerified ? 'verified' : 'blocked',
    ['e1-initiator-inbox', 'e2-initiator-inbox', 'e3-initiator-inbox'],
  );
  setCriterion(
    report,
    'initiatorResultConsumption',
    resultConsumptionVerified ? 'verified' : 'blocked',
    ['e1-initiator-inbox', 'e2-initiator-inbox', 'e3-initiator-inbox'],
  );

  const confirmationsComplete = ['E1', 'E2', 'E3'].every((runKey) => (
    report.acceptance.initiatorConfirmations.some((item) => (
      item.runKey === runKey && item.status === 'completed'
    ))
  ));
  setCriterion(
    report,
    'initiatorConfirmation',
    confirmationsComplete ? 'verified' : 'unverified',
    report.acceptance.evidence,
  );
  const relayAccepted = ['E1', 'E2', 'E3'].every((runKey) => (
    report.acceptance.relayAcceptance.some((item) => (
      item.runKey === runKey && item.status === 'completed'
    ))
  ));
  setCriterion(
    report,
    'relayAcceptance',
    relayAccepted ? 'verified' : 'unverified',
    report.acceptance.evidence,
  );

  const evidenceAudit = await auditReportEvidence(report);
  report.evidenceAudit = evidenceAudit;
  setCriterion(report, 'evidenceIntegrity', evidenceAudit.status, []);
  report.acceptance.passed =
    evidenceAudit.status === 'verified'
    && (report.blockers || []).length === 0
    && Object.values(report.acceptance.required)
      .every((criterion) => criterion.status === 'verified');
  for (const [criterion, value] of Object.entries(report.acceptance.required)) {
    if (value.status === 'verified') continue;
    addBlocker(report, {
      category: 'acceptance',
      code: `acceptance_${criterion}_${value.status}`,
      status: value.status,
      message: `${criterion} is ${value.status}`,
    });
  }
  report.status = report.acceptance.passed
    ? 'passed'
    : report.readiness?.status === 'blocked'
      ? 'blocked'
      : 'failed';
};

const writeReport = async (reportPath, report) => {
  const target = path.resolve(reportPath);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const content = `${JSON.stringify(sanitizeDeep(report), null, 2)}\n`;
  await writeFile(temp, content, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, target);
  await chmod(target, 0o600);
};

const stopCoordinatorDaemon = async (workspace) => {
  const source = [
    "const { stopCoordinatorDaemon } = await import('./src/engines/collab/coordinator.mjs');",
    'await stopCoordinatorDaemon(process.argv[1], { timeoutMs: 5000 });',
  ].join('');
  await runProcess(
    process.execPath,
    ['--input-type=module', '-e', source, workspace],
    {
      cwd: ROOT,
      env: minimalHostEnvironment(),
      timeoutMs: 10_000,
    },
  ).catch(() => null);
};

const planOutput = (args) => {
  const specs = buildRunSpecs(args.models);
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    mode: 'plan',
    providerRunsStarted: false,
    realRequiresFlag: '--real',
    realRequiresProfiles: '--profiles',
    p8Prerequisites: P8_PREREQUISITES,
    offlineEvidenceContract: OFFLINE_GATE_CONTRACT,
    offlineEvidenceBinding: {
      gateNonce: true,
      sourceHead: true,
      sourceTree: true,
      trackedExecutionSourcesCleanBeforeAfter: true,
      suiteFileDigests: true,
      outputAndResultSummaries: true,
      caseInventory: true,
      explicitEnvironmentAllowlist: true,
      providerTripwire: true,
      realAcceptanceRequiresContainment: true,
      maxAgeMs: OFFLINE_GATE_MAX_AGE_MS,
    },
    preProviderBinding: {
      gateNonce: true,
      sourceRoot: true,
      sourceHead: true,
      sourceTree: true,
      trackedStatusDigest: true,
      providerProfileDigest: true,
    },
    freshOfflineGateRequired: true,
    externalOfflineEvidenceAccepted: false,
    smokeRealDelegatesToE2e: true,
    runs: Object.fromEntries(Object.entries(specs).map(([runKey, spec]) => [
      runKey,
      {
        initiator: spec.initiator,
        mode: spec.mode,
        task: spec.task,
        participants: spec.constraints.participants.map((item) => ({
          participantId: item.participantId,
          adapterId: item.adapterId,
          role: item.role,
          model: item.model,
          effort: item.effort || null,
        })),
        nodes: spec.nodes.map((item) => item.nodeId),
      },
    ])),
    requiredReportKeys: REQUIRED_REPORT_KEYS,
    runnerPublicActions: RUNNER_PUBLIC_ACTIONS,
    factoryAliases: OFFICIAL_ADAPTER_FACTORY,
    controllerDependencies: CONTROLLER_DEPENDENCIES,
    safety: {
      usesPublicRelayCollabEntry: true,
      usesHostPublicParser: 'loadConfiguredCoordinatorOptions',
      providerExecutionsStarted: false,
      importsAdapterModules: false,
      hostLoaderPreflightUsesInjectedProbes: true,
      importsCoordinatorOnlyForShutdown: true,
      secretsRead: false,
      providerCredentialsPersisted: false,
      rawTranscriptCopiedToReport: false,
    },
  };
};

const runChildForSelfTest = (args, timeoutMs = 10_000) => new Promise((resolve, reject) => {
  const env = { ...process.env };
  delete env.RELAY_COLLAB_OFFLINE_ACCEPTED;
  delete env.RELAY_COLLAB_OFFLINE_EVIDENCE;
  delete env.RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT;
  delete env.RELAY_COLLAB_OFFLINE_NONCE;
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [SELF, ...args], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', reject);
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal, stdout, stderr });
  });
});

const buildOfflineGateFixtureForSelfTest = async (
  gateNonce,
  { sourceRoot = ROOT, containmentEligible = true } = {},
) => {
  const canonicalSourceRoot = await realpath(sourceRoot);
  const head = await runProcess(
    'git',
    ['-C', canonicalSourceRoot, 'rev-parse', 'HEAD', 'HEAD^{tree}'],
    {
      cwd: canonicalSourceRoot,
      timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
    },
  );
  if (head.code !== 0) throw new Error(head.stderr || head.stdout || 'cannot read fixture HEAD');
  const [fixtureHead, fixtureTree, ...extraRevisions] = head.stdout
    .trim()
    .split(/\r?\n/);
  if (!fixtureHead || !fixtureTree || extraRevisions.length > 0) {
    throw new Error('offline evidence fixture has a damaged HEAD or tree');
  }
  const fixtureSourceBinding = createSourceBinding({
    root: canonicalSourceRoot,
    head: fixtureHead,
    tree: fixtureTree,
    trackedStatus: '',
    workspaceStatus: '',
  });
  const gitVersion = await runProcess('git', ['--version'], {
    cwd: canonicalSourceRoot,
    timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
  });
  if (gitVersion.code !== 0) {
    throw new Error(gitVersion.stderr || gitVersion.stdout || 'cannot read fixture Git version');
  }
  const gateStartedAt = new Date(Date.now() - 2_000).toISOString();
  const suites = [];
  for (const [index, suite] of OFFLINE_REQUIRED_SUITES.entries()) {
    const startedAt = new Date(Date.parse(gateStartedAt) + index * 10).toISOString();
    const finishedAt = new Date(Date.parse(startedAt) + 5).toISOString();
    const expectedCases = CASE_INVENTORY.suites.find(
      (item) => item.path === suite.path,
    ).cases;
    suites.push({
      label: suite.label,
      path: suite.path,
      status: 'passed',
      fileSha256: sha256(await readFile(path.join(canonicalSourceRoot, suite.path))),
      outputSha256: 'a'.repeat(64),
      outputBytes: 1,
      result: { exitCode: 0, signal: null, timedOut: false },
      cleanup: { status: 'already_clean', residualProcessGroup: false },
      startedAt,
      finishedAt,
      durationMs: 5,
      caseEvidence: {
        contract: 'relay-collab-node-test-runner-v1',
        manifestContract: 'relay-collab-case-inventory-v1',
        expectedCases,
        observedCases: [...expectedCases],
        notRunCases: [],
        caseSetDigest: caseSetDigest(expectedCases),
        strictReady: true,
      },
    });
  }
  return {
    ...createOfflineEvidenceHeader({ gateNonce }),
    gateStartedAt,
    generatedAt: new Date().toISOString(),
    sourceRoot: canonicalSourceRoot,
    sourceHead: fixtureHead,
    sourceTree: fixtureTree,
    sourceTrackedClean: true,
    sourceWorkspaceClean: true,
    sourceBinding: {
      contract: SOURCE_BINDING_CONTRACT,
      root: canonicalSourceRoot,
      start: fixtureSourceBinding,
      end: fixtureSourceBinding,
    },
    caseManifestDigest: CASE_INVENTORY.manifestDigest,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      git: gitVersion.stdout.trim(),
    },
    mode: 'strict',
    status: 'passed',
    providerRunsStarted: false,
    realAcceptanceStarted: false,
    capabilities: capabilityStatusesForPlatform(CASE_INVENTORY),
    summary: {
      suites: suites.length,
      passed: suites.length,
      failed: 0,
      expectedCases: CASE_INVENTORY.caseCount,
      observedCases: CASE_INVENTORY.caseCount,
      notRunCases: 0,
      strictReady: true,
    },
    launchAccounting: {
      contract: 'relay-collab-launch-accounting-v1',
      environmentPolicy: 'explicit-allowlist-v1',
      temporaryHome: true,
      sensitiveEnvironmentInherited: false,
      suiteRunnerLaunches: suites.length,
      canaries: {
        sensitiveControlDetected: true,
        path: [...OFFLINE_PROVIDER_COMMANDS],
        absolute: [...OFFLINE_PROVIDER_COMMANDS],
      },
      providerCommandsIntercepted: OFFLINE_PROVIDER_COMMANDS.length,
      providerLaunchAttempts: 0,
      arbitraryExternalExecution: 'not-enforced',
      networkEgress: 'not-enforced',
      realAcceptanceEligible: containmentEligible,
      realAcceptanceStarted: false,
    },
    suiteManifestDigest: sha256(JSON.stringify(suites.map((suite) => ({
      path: suite.path,
      label: suite.label,
      fileSha256: suite.fileSha256,
    })))),
    suites,
  };
};

const selfTestPreflight = async (parsed) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-e2e-preflight-'));
  let externalLaunchControls = null;
  let preProviderControls = null;
  let wrongBinding = null;
  let wrongBindingCode = null;
  try {
    const repoRoot = path.join(root, 'source');
    const trackedSourcePath = path.join(repoRoot, 'tracked-source.txt');
    const acceptanceRoot = path.join(root, 'acceptance');
    const reportPath = path.join(acceptanceRoot, 'report.json');
    const profiles = path.join(root, 'profiles.json');
    const binary = path.join(root, 'fixture-provider');
    const launchMarker = path.join(root, 'provider-launched');
    const args = { ...parsed, acceptanceRoot, report: reportPath, sourceRoots: [repoRoot] };
    await mkdir(repoRoot);
    for (const suite of OFFLINE_REQUIRED_SUITES) {
      const target = path.join(repoRoot, suite.path);
      await mkdir(path.dirname(target), { recursive: true });
      await symlink(path.join(ROOT, suite.path), target);
    }
    await git(repoRoot, ['init', '-q', '-b', 'main']).catch(async () => {
      await git(repoRoot, ['init', '-q']);
    });
    await git(repoRoot, ['config', 'user.name', 'Relay Offline Fixture']);
    await git(repoRoot, ['config', 'user.email', 'offline@example.invalid']);
    await writeFile(trackedSourcePath, 'clean\n');
    await writeFile(path.join(repoRoot, '.gitignore'), 'node_modules/\n');
    await git(repoRoot, ['add', '.']);
    await git(repoRoot, ['commit', '-qm', 'offline evidence fixture']);

    const manualV2Path = path.join(root, 'manual-offline-v2.json');
    await writeFile(
      manualV2Path,
      `${JSON.stringify({
        schemaVersion: 2,
        contract: OFFLINE_GATE_CONTRACT,
        status: 'passed',
        providerRunsStarted: false,
        realAcceptanceStarted: false,
        suites: [],
      }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await chmod(manualV2Path, 0o600);
    let freshGateCalls = 0;
    const freshGateFailure = await runFreshOfflineGate({
      repoRoot,
      sourceRoots: [repoRoot],
      env: {},
      runner: async () => {
        freshGateCalls += 1;
        return {
          code: 1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'simulated strict gate failure',
        };
      },
    });
    assert.equal(freshGateCalls, 1);
    assert.equal(freshGateFailure.status, 'blocked');
    assert.equal(freshGateFailure.code, 'offline_gate_execution_failed');

    await writeFile(trackedSourcePath, 'dirty before gate\n');
    let dirtyBeforeCalls = 0;
    const dirtyBefore = await runFreshOfflineGate({
      repoRoot,
      sourceRoots: [repoRoot],
      env: {},
      runner: async () => {
        dirtyBeforeCalls += 1;
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
        };
      },
    });
    assert.equal(dirtyBeforeCalls, 0);
    assert.equal(dirtyBefore.code, 'offline_gate_source_dirty');
    await writeFile(trackedSourcePath, 'clean\n');

    for (const extra of ['scripts/extra.mjs', 'node_modules/extra/index.js']) {
      const absolute = path.join(repoRoot, extra);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, 'export default 1;');
      const untracked = await runFreshOfflineGate({
        repoRoot, sourceRoots: [repoRoot], env: {},
        runner: async () => assert.fail('untracked source must block execution'),
      });
      assert.equal(untracked.code, 'offline_gate_source_dirty');
      await rm(absolute);
    }
    await rm(path.join(repoRoot, 'node_modules'), { recursive: true });
    const extraAfter = path.join(repoRoot, 'scripts', 'injected.mjs');
    const untrackedAfter = await runFreshOfflineGate({
      repoRoot, sourceRoots: [repoRoot], env: {},
      runner: async () => {
        await writeFile(extraAfter, 'export default 1;');
        return { code: 0, signal: null, timedOut: false };
      },
    });
    assert.equal(untrackedAfter.code, 'offline_gate_source_dirty_after');
    await rm(extraAfter);

    let dirtyAfterCalls = 0;
    const dirtyAfter = await runFreshOfflineGate({
      repoRoot,
      sourceRoots: [repoRoot],
      env: {},
      runner: async () => {
        dirtyAfterCalls += 1;
        await writeFile(trackedSourcePath, 'dirty after gate\n');
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
        };
      },
    });
    assert.equal(dirtyAfterCalls, 1);
    assert.equal(dirtyAfter.code, 'offline_gate_source_dirty_after');
    await writeFile(trackedSourcePath, 'clean\n');

    let changedAfterCalls = 0;
    const changedAfter = await runFreshOfflineGate({
      repoRoot,
      sourceRoots: [repoRoot],
      env: {},
      runner: async () => {
        changedAfterCalls += 1;
        await writeFile(trackedSourcePath, 'committed source change\n');
        await git(repoRoot, ['add', 'tracked-source.txt']);
        await git(repoRoot, ['commit', '-qm', 'source changed during gate']);
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
        };
      },
    });
    assert.equal(changedAfterCalls, 1);
    assert.equal(changedAfter.code, 'offline_gate_source_changed');

    let manualGateRunnerCalls = 0;
    const invalidEvidence = await realAcceptance({
      ...args,
      real: true,
    }, reportPath, {
      repoRoot,
      offlineGateEnv: {
        RELAY_COLLAB_OFFLINE_EVIDENCE: manualV2Path,
        RELAY_COLLAB_OFFLINE_NONCE: 'f'.repeat(64),
      },
      offlineGateRunner: async () => {
        manualGateRunnerCalls += 1;
        throw new Error('manual evidence must not reach the runner');
      },
    });
    assert.equal(invalidEvidence.status, 'blocked');
    assert.equal(manualGateRunnerCalls, 0);
    assert.ok(invalidEvidence.blockers.some(({ code }) => (
      code === 'offline_gate_external_evidence_forbidden'
    )));
    assert.ok(!invalidEvidence.blockers.some(({ code }) => code === 'provider_profiles_required'));
    await assert.rejects(access(acceptanceRoot), { code: 'ENOENT' });

    const noModules = await realAcceptance({
      ...args,
      real: true,
      preflight: true,
    }, reportPath, { repoRoot });
    assert.equal(noModules.status, 'blocked');
    assert.equal(noModules.readiness.stages.managedInitiator.status, 'blocked');
    assert.equal(noModules.readiness.stages.managedFinalize.status, 'blocked');
    assert.ok(noModules.blockers.some(({ code }) => code === 'managed_initiator_dependency_missing'));
    assert.ok(noModules.blockers.some(({ code }) => code === 'managed_finalize_dependency_missing'));

    // Inventory stubs only. The loader and strict gate below are repository code.
    for (const [filename, exports] of [
      ['managed-initiator.mjs', ['createManagedInitiator', 'managedInitiatorInput', 'normalizeInitiatorReply']],
      ['finalize.mjs', ['CollabFinalizer', 'collabFinalizeId']],
      ['runtime.mjs', ['CollabRuntime']],
    ]) {
      const directory = path.join(repoRoot, 'src', 'engines', 'collab');
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, filename), exports.map((name) => (
        `export function ${name}() { throw new Error('inventory fixture cannot execute'); }\n`
      )).join(''));
    }
    for (const relative of REQUIRED_SOURCE_FILES.filter((item) => (
      item.endsWith('/host.mjs') || item.includes('/adapters/') || item === 'scripts/smoke-collab.mjs'
    ))) {
      const target = path.join(repoRoot, relative);
      await mkdir(path.dirname(target), { recursive: true });
      if (relative === 'scripts/smoke-collab.mjs') {
        await writeFile(target, await readFile(path.join(ROOT, relative)));
      } else {
        await symlink(path.join(ROOT, relative), target);
      }
    }
    await git(repoRoot, ['add', 'src', 'scripts']);
    await git(repoRoot, ['commit', '-qm', 'bind fixture modules before running the gate']);

    let freshReportGateCalls = 0;
    const freshReportPreflight = await runFreshOfflineGate({
      repoRoot,
      sourceRoots: [repoRoot],
      env: {},
      runner: async ({ evidencePath, gateNonce, repoRoot: evidenceRoot }) => {
        freshReportGateCalls += 1;
        const evidence = await buildOfflineGateFixtureForSelfTest(gateNonce, {
          sourceRoot: evidenceRoot,
        });
        await writeFile(
          evidencePath,
          `${JSON.stringify(evidence, null, 2)}\n`,
          { mode: 0o600 },
        );
        await chmod(evidencePath, 0o600);
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: 'simulated fresh gate passed',
          stderr: '',
        };
      },
    });
    assert.equal(freshReportGateCalls, 1);
    assert.equal(
      freshReportPreflight.status,
      'verified',
      `${freshReportPreflight.code}: ${freshReportPreflight.message}`,
    );
    assert.equal(freshReportPreflight.evidencePath, null);
    assert.equal(freshReportPreflight.evidenceRetained, false);
    const offlineReportRoot = path.join(root, 'offline-report');
    const offlineEvidenceRoot = path.join(offlineReportRoot, 'evidence');
    await mkdir(offlineEvidenceRoot, { recursive: true });
    const offlineReport = createReport({
      models: parsed.models,
      offlineAccepted: false,
    });
    const offlineAccepted = await verifyOfflineGate(
      {
        args: { sourceRoots: [repoRoot] },
        sessionRoot: offlineReportRoot,
        evidenceRoot: offlineEvidenceRoot,
      },
      offlineReport,
      freshReportPreflight,
    );
    assert.equal(offlineAccepted, true);
    const offlineEvidenceEntry = offlineReport.evidenceIndex.find(
      ({ kind }) => kind === 'offline-gate',
    );
    const offlineEvidenceRecord = JSON.parse(await readFile(
      path.join(offlineReportRoot, offlineEvidenceEntry.path),
      'utf8',
    ));
    assert.equal(offlineEvidenceRecord.reusedEvidence, false);
    assert.equal(offlineEvidenceRecord.freshExecution, true);
    assert.equal(offlineEvidenceRecord.evidencePath, null);
    assert.equal(offlineEvidenceRecord.evidenceRetained, false);
    assert.equal(offlineEvidenceRecord.gateNonceVerified, true);
    assert.match(offlineEvidenceRecord.evidenceSha256, /^[a-f0-9]{64}$/);
    assert.match(offlineEvidenceRecord.sourceTree, /^[a-f0-9]{40,64}$/);
    assert.equal(
      offlineEvidenceRecord.sourceBinding.contract,
      SOURCE_BINDING_CONTRACT,
    );
    assert.equal(offlineEvidenceRecord.sourceBinding.start.trackedClean, true);
    assert.equal(offlineEvidenceRecord.sourceBinding.end.trackedClean, true);

    const noProfiles = await realAcceptance({
      ...args,
      real: true,
      preflight: true,
    }, reportPath, { repoRoot });
    assert.equal(noProfiles.status, 'blocked');
    assert.equal(noProfiles.readiness.stages.managedInitiator.status, 'ready');
    assert.equal(noProfiles.readiness.stages.managedFinalize.status, 'ready');
    assert.equal(noProfiles.readiness.stages.providerConfig.code, 'provider_profiles_required');
    await assert.rejects(access(acceptanceRoot), { code: 'ENOENT' });

    // A valid executable that makes even a version probe observable.
    await writeFile(binary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(launchMarker)}, 'launched');\n`, { mode: 0o700 });
    const profile = (harness, transport, { model, effort }) => ({
      status: 'ready',
      verified: true,
      version: '1.2.3',
      evidenceRef: OFFICIAL_EVIDENCE_ORIGINS[harness],
      authentication: {
        status: 'authenticated',
        evidenceRef: OFFICIAL_EVIDENCE_ORIGINS[harness],
      },
      catalogEvidenceRef: OFFICIAL_EVIDENCE_ORIGINS[harness],
      configurationEvidenceRef: OFFICIAL_EVIDENCE_ORIGINS[harness],
      transport,
      operations: [...REQUIRED_PROVIDER_OPERATIONS],
      models: [model],
      supportsEffort: Boolean(effort),
      ...(effort ? { efforts: [effort] } : {}),
      modelEfforts: { [model]: effort ? [effort] : [] },
      defaultModel: model,
      ...(effort ? { defaultEffort: effort } : {}),
      effectiveConfigurations: [{
        model,
        effort,
        evidenceRef: OFFICIAL_EVIDENCE_ORIGINS[harness],
      }],
      ...(harness === 'claude' ? { allowedTools: ['Read'] } : {}),
    });
    const fixture = {
      codex: {
        binary,
        permissionProfile: 'fixture-read-only',
        profile: profile('codex', 'app-server', parsed.models.codex),
      },
      kimi: {
        binary,
        profile: profile('kimi', 'kimi-acp-jsonl', parsed.models.kimi),
      },
      claude: {
        binary,
        profile: profile('claude', 'permission-host-stream-json', parsed.models.claude),
      },
    };
    await writeFile(profiles, JSON.stringify(fixture), { mode: 0o600 });
    const dryArgs = { ...args, profiles, preflight: true };
    const ready = await realAcceptance(dryArgs, reportPath, { repoRoot });
    assert.equal(ready.status, 'ready', JSON.stringify(ready.blockers));
    assert.equal(ready.readiness.stages.providerConfig.status, 'ready');
    assert.equal(ready.readiness.stages.providerConfig.hostLoaderVerified, true);
    assert.equal(ready.readiness.preflightProviderExecutionsStarted, false);
    assert.equal(ready.acceptance.passed, false);
    assert.equal(ready.acceptance.required.readiness.status, 'unverified');
    for (const key of ['offlineGate', 'managedInitiator', 'managedFinalize', 'capabilities', 'versions']) {
      assert.equal(ready.acceptance.required[key].status, 'unverified');
    }
    assert.ok(Object.values(ready.runs).every(({ status }) => status === 'not_started'));

    const initialProfileInspection = await inspectProviderProfiles({
      profilesPath: profiles,
      sourceRoots: [repoRoot],
      models: parsed.models,
    });
    assert.equal(initialProfileInspection.stage.status, 'ready');
    const initialProfileDigest = initialProfileInspection.stage.profileDigest;
    const cleanPreProviderSource = await inspectGitSourceBinding(repoRoot);
    const cleanPreProvider = auditPreProviderBinding({
      offlinePreflight: freshReportPreflight,
      sourceBinding: cleanPreProviderSource,
      profileInspection: initialProfileInspection.stage,
      expectedProfileDigest: initialProfileDigest,
    });
    assert.equal(cleanPreProvider.status, 'verified');
    const nonceUnverified = auditPreProviderBinding({
      offlinePreflight: {
        ...freshReportPreflight,
        gateNonceVerified: false,
      },
      sourceBinding: cleanPreProviderSource,
      profileInspection: initialProfileInspection.stage,
      expectedProfileDigest: initialProfileDigest,
    });
    assert.equal(nonceUnverified.code, 'offline_gate_binding_invalid');
    const profileInvalid = auditPreProviderBinding({
      offlinePreflight: freshReportPreflight,
      sourceBinding: cleanPreProviderSource,
      profileInspection: {
        status: 'blocked',
        profileDigest: null,
      },
      expectedProfileDigest: initialProfileDigest,
    });
    assert.equal(profileInvalid.code, 'offline_gate_profile_invalid');

    const changedProfileFixture = structuredClone(fixture);
    changedProfileFixture.codex.profile.version = '1.2.4';
    await writeFile(profiles, JSON.stringify(changedProfileFixture), { mode: 0o600 });
    const changedProfileInspection = await inspectProviderProfiles({
      profilesPath: profiles,
      sourceRoots: [repoRoot],
      models: parsed.models,
    });
    assert.equal(changedProfileInspection.stage.status, 'ready');
    const profileChanged = auditPreProviderBinding({
      offlinePreflight: freshReportPreflight,
      sourceBinding: cleanPreProviderSource,
      profileInspection: changedProfileInspection.stage,
      expectedProfileDigest: initialProfileDigest,
    });
    assert.equal(profileChanged.code, 'offline_gate_profile_changed');
    await writeFile(profiles, JSON.stringify(fixture), { mode: 0o600 });

    await writeFile(trackedSourcePath, 'dirty before provider\n');
    const dirtyPreProviderSource = await inspectGitSourceBinding(repoRoot);
    const dirtyPreProvider = auditPreProviderBinding({
      offlinePreflight: freshReportPreflight,
      sourceBinding: dirtyPreProviderSource,
      profileInspection: initialProfileInspection.stage,
      expectedProfileDigest: initialProfileDigest,
    });
    assert.equal(dirtyPreProvider.code, 'offline_gate_source_dirty');
    await writeFile(trackedSourcePath, 'pre-provider source change\n');

    await git(repoRoot, ['add', 'tracked-source.txt']);
    await git(repoRoot, ['commit', '-qm', 'source changed before provider']);
    const changedPreProviderSource = await inspectGitSourceBinding(repoRoot);
    const changedPreProvider = auditPreProviderBinding({
      offlinePreflight: freshReportPreflight,
      sourceBinding: changedPreProviderSource,
      profileInspection: initialProfileInspection.stage,
      expectedProfileDigest: initialProfileDigest,
    });
    assert.equal(changedPreProvider.code, 'offline_gate_source_changed');
    await assert.rejects(access(launchMarker), { code: 'ENOENT' });
    const providerMarkerCreated = existsSync(launchMarker);
    assert.equal(providerMarkerCreated, false);
    preProviderControls = {
      clean: {
        status: cleanPreProvider.status,
        code: cleanPreProvider.code,
      },
      nonceUnverified: {
        status: nonceUnverified.status,
        code: nonceUnverified.code,
      },
      profileInvalid: {
        status: profileInvalid.status,
        code: profileInvalid.code,
      },
      profileChanged: {
        status: profileChanged.status,
        code: profileChanged.code,
      },
      sourceDirty: {
        status: dirtyPreProvider.status,
        code: dirtyPreProvider.code,
      },
      sourceChanged: {
        status: changedPreProvider.status,
        code: changedPreProvider.code,
      },
      providerMarkerCreated,
    };

    const invalidFactoryFixture = structuredClone(fixture);
    invalidFactoryFixture.claude.profile.allowedTools = ['Bash(*)'];
    await writeFile(profiles, JSON.stringify(invalidFactoryFixture), { mode: 0o600 });
    const invalidFactoryProfile = await realAcceptance(dryArgs, reportPath, { repoRoot });
    assert.equal(invalidFactoryProfile.readiness.stages.providerConfig.code, 'provider_profiles_invalid');
    assert.match(
      invalidFactoryProfile.readiness.stages.providerConfig.message,
      /allowedTools|official adapter construction failed/i,
    );
    await writeFile(profiles, JSON.stringify(fixture), { mode: 0o600 });

    if (process.platform !== 'win32') {
      await chmod(profiles, 0o644);
      const publicProfile = await realAcceptance(dryArgs, reportPath, { repoRoot });
      assert.equal(publicProfile.status, 'blocked');
      assert.equal(publicProfile.readiness.stages.providerConfig.code, 'provider_profiles_invalid');
      await chmod(profiles, 0o600);
    }

    await writeFile(profiles, JSON.stringify({ ...fixture, coverage: { passed: true } }));
    const claim = await realAcceptance(dryArgs, reportPath, { repoRoot });
    assert.equal(claim.readiness.stages.providerConfig.code, 'provider_profiles_invalid');
    await writeFile(profiles, JSON.stringify({ ...fixture, kimi: {
      ...fixture.kimi,
      profile: { ...fixture.kimi.profile, transport: 'app-server' },
    } }));
    const wrongTransport = await realAcceptance(dryArgs, reportPath, { repoRoot });
    assert.equal(wrongTransport.readiness.stages.providerConfig.code, 'provider_profiles_invalid');
    await writeFile(profiles, JSON.stringify(fixture));

    const externalLaunchMarker = path.join(root, 'external-launch-observed');
    const externalRuntimeRoot = path.join(root, 'external-runtime');
    await mkdir(externalRuntimeRoot, { recursive: true, mode: 0o700 });
    const externalEnvironment = await createOfflineExecutionEnvironment(
      externalRuntimeRoot,
    );
    const externalLaunchProbe = path.join(
      ROOT,
      'scripts',
      'fixtures',
      'collab',
      'external-launch-probe.mjs',
    );
    const externalLaunch = await runProcess(
      process.execPath,
      [externalLaunchProbe, externalLaunchMarker],
      {
        cwd: root,
        env: externalEnvironment.env,
        timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
      },
    );
    assert.equal(externalLaunch.code, 0, externalLaunch.stderr);
    assert.equal(
      await readFile(externalLaunchMarker, 'utf8'),
      'external-launch-observed\n',
    );
    const providerLaunchAttempts = existsSync(externalEnvironment.providerLaunchPath)
      ? (await readFile(externalEnvironment.providerLaunchPath, 'utf8'))
        .split(/\r?\n/).filter(Boolean).length
      : 0;
    assert.equal(providerLaunchAttempts, 0);
    externalLaunchControls = {
      fixtureRunnerLaunches: 1,
      providerLaunchAttempts,
      providerMarkerCreated: false,
      environmentPolicy: externalEnvironment.environmentPolicy,
      temporaryHome: externalEnvironment.temporaryHome,
      sensitiveEnvironmentInherited: externalEnvironment.sensitiveEnvironmentInherited,
    };

    const makeSimulatedOfflineGateRunner = ({ nonceOverride = null } = {}) => (
      async ({ evidencePath, gateNonce, repoRoot: evidenceRoot }) => {
        const offlineEvidence = await buildOfflineGateFixtureForSelfTest(
          nonceOverride || gateNonce,
          { sourceRoot: evidenceRoot },
        );
        await writeFile(
          evidencePath,
          `${JSON.stringify(offlineEvidence, null, 2)}\n`,
          { mode: 0o600 },
        );
        await chmod(evidencePath, 0o600);
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: 'simulated offline gate passed',
          stderr: '',
        };
      }
    );
    const wrongBindingNonce = 'f'.repeat(64);
    wrongBinding = await realAcceptance({
      ...args,
      profiles,
      real: true,
    }, reportPath, {
      repoRoot,
      offlineGateEnv: {},
      offlineGateRunner: makeSimulatedOfflineGateRunner({
        nonceOverride: wrongBindingNonce,
      }),
    });
    assert.equal(wrongBinding.status, 'blocked');
    assert.ok(wrongBinding.blockers.some(({ code }) => code === 'offline_gate_binding_invalid'));
    wrongBindingCode = wrongBinding.blockers
      .find(({ code }) => code === 'offline_gate_binding_invalid')?.code || null;
    await assert.rejects(access(acceptanceRoot), { code: 'ENOENT' });

    let freshSuccessCalls = 0;
    const blockedGate = await realAcceptance({
      ...args,
      profiles,
      real: true,
    }, reportPath, {
      repoRoot,
      offlineGateEnv: {},
      offlineGateRunner: async (options) => {
        freshSuccessCalls += 1;
        return makeSimulatedOfflineGateRunner()(options);
      },
    });
    assert.equal(freshSuccessCalls, 1);
    assert.equal(blockedGate.status, 'blocked', JSON.stringify(blockedGate.blockers));
    assert.equal(blockedGate.readiness.status, 'blocked');
    assert.ok(blockedGate.blockers.some(({ code }) => code === 'kimi_tool_isolation_unavailable'));
    assert.ok(blockedGate.blockers.some(({ code }) => code === 'codex_external_provider_boundary_missing'));
    assert.ok(blockedGate.blockers.some(({ code }) => code === 'claude_official_egress_blocked'));
    assert.equal(blockedGate.acceptance.passed, false);
    assert.ok(Object.values(blockedGate.runs).every(({ status }) => status === 'not_started'));
    await assert.rejects(access(acceptanceRoot), { code: 'ENOENT' });
    await assert.rejects(access(launchMarker), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return {
    externalLaunchControls,
    preProviderControls,
    preflightBindingControls: {
      nonceMismatch: {
        status: wrongBinding.status,
        code: wrongBindingCode,
      },
    },
    sourceControls: {
      dirtyBefore: {
        status: 'blocked',
        code: 'offline_gate_source_dirty',
      },
      dirtyAfter: {
        status: 'blocked',
        code: 'offline_gate_source_dirty_after',
      },
      changedAfter: {
        status: 'blocked',
        code: 'offline_gate_source_changed',
      },
    },
  };
};

const selfTest = async () => {
  const parsed = parseArgs([]);
  const specs = buildRunSpecs(parsed.models);
  const base = createReport({
    models: parsed.models,
    offlineAccepted: false,
  });
  prepareDispatchEdges(base, specs);
  prepareDialogueDirections(base, specs);
  assert.deepEqual(Object.keys(base).filter((key) => REQUIRED_REPORT_KEYS.includes(key)), REQUIRED_REPORT_KEYS);
  assert.equal(base.dispatchEdges.length, 6);
  assert.equal(base.dialogueDirections.length, 6);
  assert.equal(new Set(base.dialogueDirections.map((item) => `${item.from}->${item.to}`)).size, 6);
  assert.deepEqual(
    Object.fromEntries(specs.E1.nodes.map((item) => [item.nodeId, item.dependsOn])),
    {
      'e1-claude-plan': [],
      'e1-codex-backend': ['e1-claude-plan'],
      'e1-kimi-frontend': ['e1-claude-plan'],
      'e1-claude-audit': ['e1-claude-plan'],
      'e1-codex-integrate': [
        'e1-claude-plan',
        'e1-codex-backend',
        'e1-kimi-frontend',
        'e1-claude-audit',
      ],
      'e1-claude-verify-review': ['e1-codex-integrate'],
    },
  );
  assert.deepEqual(
    specs.E1.nodes
      .filter((item) => item.dependsOn.length === 0)
      .map((item) => item.nodeId),
    ['e1-claude-plan'],
  );

  const makeE1ScheduleReport = (timings) => {
    const dependencies = {
      'e1-claude-plan': [],
      'e1-codex-backend': ['e1-claude-plan'],
      'e1-kimi-frontend': ['e1-claude-plan'],
      'e1-claude-audit': ['e1-claude-plan'],
      'e1-codex-integrate': [
        'e1-claude-plan',
        'e1-codex-backend',
        'e1-kimi-frontend',
        'e1-claude-audit',
      ],
      'e1-claude-verify-review': ['e1-codex-integrate'],
    };
    const participants = {
      'e1-claude-plan': PARTICIPANTS.claude.participantId,
      'e1-codex-backend': PARTICIPANTS.codex.participantId,
      'e1-kimi-frontend': PARTICIPANTS.kimi.participantId,
      'e1-claude-audit': PARTICIPANTS.claude.participantId,
      'e1-codex-integrate': PARTICIPANTS.codex.participantId,
      'e1-claude-verify-review': PARTICIPANTS.claude.participantId,
    };
    const report = createReport({
      models: parsed.models,
      offlineAccepted: false,
    });
    report.runs.E1.latestSnapshot = {
      nodes: Object.entries(dependencies).map(([nodeId, dependsOn]) => ({
        nodeId,
        participantId: participants[nodeId],
        dependsOn,
        inputRefs: dependsOn,
      })),
      turns: Object.entries(timings).map(([nodeId, timing]) => ({
        turnId: `turn-${nodeId}`,
        nodeId,
        participantId: participants[nodeId],
        status: 'completed',
        startedAt: timing.startedAt,
        finishedAt: timing.finishedAt,
        officialTurnRef: `official-${nodeId}`,
        activeOutput: {
          evidenceRef: `output-${nodeId}`,
        },
      })),
    };
    return report;
  };
  const scheduleTime = (seconds) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
  const parallelSchedule = makeE1ScheduleReport({
    'e1-claude-plan': {
      startedAt: scheduleTime(0),
      finishedAt: scheduleTime(10),
    },
    'e1-codex-backend': {
      startedAt: scheduleTime(10),
      finishedAt: scheduleTime(40),
    },
    'e1-kimi-frontend': {
      startedAt: scheduleTime(10),
      finishedAt: scheduleTime(40),
    },
    'e1-claude-audit': {
      startedAt: scheduleTime(10),
      finishedAt: scheduleTime(40),
    },
    'e1-codex-integrate': {
      startedAt: scheduleTime(40),
      finishedAt: scheduleTime(50),
    },
    'e1-claude-verify-review': {
      startedAt: scheduleTime(50),
      finishedAt: scheduleTime(60),
    },
  });
  await finalizeAcceptance(parallelSchedule);
  assert.equal(parallelSchedule.e1ScheduleAudit?.status, 'verified');
  assert.equal(parallelSchedule.parallelism.status, 'verified');
  assert.equal(parallelSchedule.parallelism.observedMaximum, 3);

  for (const field of ['participantId', 'turnId', 'officialTurnRef']) {
    const wrongIdentity = structuredClone(parallelSchedule.runs.E1.latestSnapshot);
    const [plan, backend, frontend, audit] = wrongIdentity.turns;
    if (field === 'officialTurnRef') audit[field] = plan[field];
    else frontend[field] = backend[field];
    assert.equal(auditE1Schedule(wrongIdentity).code, 'e1_schedule_evidence_missing', field);
  }

  const ledgerRun = structuredClone(parallelSchedule.runs.E1.latestSnapshot);
  for (const turn of ledgerRun.turns) {
    delete turn.activeOutput;
    turn.callRef = turn.officialTurnRef;
    delete turn.officialTurnRef;
    turn.adapterEvidence = {
      turn: {
        turnId: turn.turnId, callRef: turn.callRef, status: 'completed',
        result: { text: 'fixture-only output' },
      },
    };
  }
  const projected = derivedRunSnapshot(ledgerRun);
  assert.equal(auditE1Schedule(projected).status, 'verified');
  assert.equal(projected.turns[0].activeOutput.resultDigest, sha256(JSON.stringify({
    text: 'fixture-only output',
  })));
  for (const patch of [
    { turnId: 'another-turn' }, { callRef: 'another-call' }, { status: 'failed' }, { result: null },
  ]) {
    const foreign = structuredClone(ledgerRun);
    Object.assign(foreign.turns[0].adapterEvidence.turn, patch);
    assert.equal(auditE1Schedule(derivedRunSnapshot(foreign)).code, 'e1_schedule_evidence_missing');
  }

  const serialSchedule = makeE1ScheduleReport({
    'e1-claude-plan': {
      startedAt: scheduleTime(0),
      finishedAt: scheduleTime(10),
    },
    'e1-codex-backend': {
      startedAt: scheduleTime(10),
      finishedAt: scheduleTime(20),
    },
    'e1-kimi-frontend': {
      startedAt: scheduleTime(20),
      finishedAt: scheduleTime(30),
    },
    'e1-claude-audit': {
      startedAt: scheduleTime(30),
      finishedAt: scheduleTime(40),
    },
    'e1-codex-integrate': {
      startedAt: scheduleTime(40),
      finishedAt: scheduleTime(50),
    },
    'e1-claude-verify-review': {
      startedAt: scheduleTime(50),
      finishedAt: scheduleTime(60),
    },
  });
  await finalizeAcceptance(serialSchedule);
  assert.equal(serialSchedule.e1ScheduleAudit?.status, 'blocked');
  assert.equal(serialSchedule.e1ScheduleAudit.code, 'e1_schedule_overlap_missing');
  assert.equal(serialSchedule.parallelism.status, 'blocked');
  assert.equal(serialSchedule.parallelism.observedMaximum, 1);

  const prematureFakeOverlap = makeE1ScheduleReport({
    'e1-claude-plan': {
      startedAt: scheduleTime(0),
      finishedAt: scheduleTime(20),
    },
    'e1-codex-backend': {
      startedAt: scheduleTime(20),
      finishedAt: scheduleTime(22),
    },
    'e1-kimi-frontend': {
      startedAt: scheduleTime(22),
      finishedAt: scheduleTime(24),
    },
    'e1-claude-audit': {
      startedAt: scheduleTime(24),
      finishedAt: scheduleTime(26),
    },
    'e1-codex-integrate': {
      startedAt: scheduleTime(10),
      finishedAt: scheduleTime(30),
    },
    'e1-claude-verify-review': {
      startedAt: scheduleTime(10),
      finishedAt: scheduleTime(30),
    },
  });
  await finalizeAcceptance(prematureFakeOverlap);
  assert.equal(prematureFakeOverlap.e1ScheduleAudit?.status, 'blocked');
  assert.equal(
    prematureFakeOverlap.e1ScheduleAudit.code,
    'e1_schedule_order_invalid',
  );
  assert.equal(prematureFakeOverlap.parallelism.status, 'blocked');
  assert.equal(prematureFakeOverlap.parallelism.observedMaximum, 1);

  const threeRootsSnapshot = jsonClone(parallelSchedule.runs.E1.latestSnapshot);
  const planNode = threeRootsSnapshot.nodes.find((item) => (
    item.nodeId === 'e1-claude-plan'
  ));
  planNode.dependsOn = ['e1-codex-backend'];
  for (const nodeId of ['e1-codex-backend', 'e1-kimi-frontend', 'e1-claude-audit']) {
    threeRootsSnapshot.nodes.find((item) => item.nodeId === nodeId).dependsOn = [];
  }
  const threeRootsAudit = auditE1Schedule(threeRootsSnapshot);
  assert.equal(threeRootsAudit.status, 'blocked');
  assert.equal(threeRootsAudit.code, 'e1_schedule_graph_invalid');
  assert.deepEqual(
    threeRootsAudit.roots,
    [
      'e1-codex-backend',
      'e1-kimi-frontend',
      'e1-claude-audit',
    ],
  );

  const missingDialogue = createReport({
    models: parsed.models,
    offlineAccepted: false,
  });
  prepareDialogueDirections(missingDialogue, specs);
  missingDialogue.dialogueDirections.pop();
  await finalizeAcceptance(missingDialogue);
  assert.equal(
    missingDialogue.acceptance.required.dialogueDirections.status,
    'blocked',
  );
  assert.equal(
    missingDialogue.dialogueAudit.code,
    'expected_six_dialogue_directions',
  );
  assert.equal(runnerActionAllowed('start'), true);
  assert.equal(runnerActionAllowed('status'), true);
  assert.equal(runnerActionAllowed('inbox'), true);
  assert.equal(runnerActionAllowed('authorize'), true);
  assert.equal(runnerActionAllowed('cancel'), true);
  assert.equal(runnerActionAllowed('plan'), false);
  assert.equal(runnerActionAllowed('send'), false);
  assert.equal(runnerActionAllowed('confirm'), false);
  const forbiddenReport = createReport({
    models: parsed.models,
    offlineAccepted: false,
  });
  const forbidden = await callCollab({
    args: { actionTimeoutMs: 1 },
  }, forbiddenReport, {
    brokerId: INITIATOR_BROKERS.codex,
    request: {
      action: 'plan',
      runId: 'must-not-launch',
    },
  });
  assert.equal(forbidden.receipt, null);
  assert.equal(forbiddenReport.blockers[0]?.code, 'runner_authored_collaboration_action');
  assert.doesNotThrow(() => {
    assertOfficialEvidence(
      'https://learn.chatgpt.com/docs/app-server',
      'official fixture',
      'codex',
    );
  });
  for (const invalid of [
    'https://user:password@learn.chatgpt.com/docs/app-server',
    'https://learn.chatgpt.com:444/docs/app-server',
    'https://localhost/docs/app-server',
    'https://example.invalid/docs/app-server',
  ]) {
    assert.throws(
      () => assertOfficialEvidence(invalid, 'official fixture', 'codex'),
      /official.*origin|userinfo|port|host/i,
      invalid,
    );
  }
  const evidenceReport = createReport({
    models: parsed.models,
    offlineAccepted: true,
  });
  evidenceReport.readiness = {
    status: 'ready',
    preflightProviderExecutionsStarted: false,
    evidence: ['readiness'],
    stages: {
      host: { status: 'ready' },
      managedInitiator: { status: 'ready' },
      managedFinalize: { status: 'ready' },
      providerConfig: { status: 'ready' },
    },
  };
  setCriterion(evidenceReport, 'offlineGate', 'verified', ['offline-gate']);
  await finalizeAcceptance(evidenceReport);
  assert.deepEqual(
    evidenceReport.acceptance.required.readiness.evidence,
    ['readiness'],
  );
  assert.deepEqual(
    evidenceReport.acceptance.required.offlineGate.evidence,
    ['offline-gate'],
  );
  const {
    externalLaunchControls,
    preProviderControls,
    preflightBindingControls,
    sourceControls,
  } = await selfTestPreflight(parsed);
  const legacyOfflineAudit = await validateOfflineGateEvidence({
    schemaVersion: 1,
    status: 'passed',
    providerRunsStarted: false,
    suites: OFFLINE_REQUIRED_SUITES.map((suite) => ({
      ...suite,
      status: 'passed',
    })),
  });
  assert.equal(legacyOfflineAudit.status, 'blocked');
  assert.match(legacyOfflineAudit.code, /binding|schema|stale|head|digest/i);
  assert.equal((await validateOfflineGateEvidence({
    schemaVersion: 1,
    status: 'passed',
    providerRunsStarted: false,
    suites: [],
  })).status, 'blocked');
  const bindingNonce = randomBytes(32).toString('hex');
  const boundEvidence = await buildOfflineGateFixtureForSelfTest(bindingNonce);
  const bindingContext = {
    expectedNonce: bindingNonce,
    expectedHead: boundEvidence.sourceHead,
    expectedTree: boundEvidence.sourceTree,
    expectedSourceRoot: boundEvidence.sourceRoot,
    expectedSourceStart: boundEvidence.sourceBinding.start,
    expectedSourceEnd: boundEvidence.sourceBinding.end,
    suiteDigests: new Map(boundEvidence.suites.map((suite) => [
      suite.path,
      suite.fileSha256,
    ])),
    now: Date.now(),
  };
  const verifiedEvidence = await validateOfflineGateEvidence(boundEvidence, bindingContext);
  assert.equal(verifiedEvidence.status, 'verified');
  for (const mode of [undefined, 'diagnostic']) {
    const insecure = await validateOfflineGateEvidence({ ...boundEvidence, mode }, bindingContext);
    assert.equal(insecure.code, 'offline_gate_mode_invalid');
  }
  for (const [patch, code] of [
    [{ caseManifestDigest: '0'.repeat(64) }, 'offline_gate_case_set_invalid'],
    [{ runtime: { ...boundEvidence.runtime, platform: 'other' } }, 'offline_gate_runtime_invalid'],
    [{ launchAccounting: { ...boundEvidence.launchAccounting, canaries: null } },
      'offline_gate_launch_accounting_invalid'],
  ]) {
    const invalid = await validateOfflineGateEvidence({ ...boundEvidence, ...patch }, bindingContext);
    assert.equal(invalid.code, code);
  }
  for (const cleanup of [null, { status: 'reaped', residualProcessGroup: true },
    { status: 'platform_limitation', residualProcessGroup: null }]) {
    const invalid = await validateOfflineGateEvidence({
      ...boundEvidence,
      suites: [{ ...boundEvidence.suites[0], cleanup }, ...boundEvidence.suites.slice(1)],
    }, bindingContext);
    assert.equal(invalid.code, 'offline_gate_cleanup_invalid');
  }
  const silentSuiteEvidence = await validateOfflineGateEvidence({
    ...boundEvidence,
    suites: [{
      ...boundEvidence.suites[0],
      outputBytes: 0,
      outputSha256: sha256(''),
    }, ...boundEvidence.suites.slice(1)],
  }, bindingContext);
  assert.equal(silentSuiteEvidence.status, 'verified');
  const nonceMismatch = await validateOfflineGateEvidence(boundEvidence, {
    ...bindingContext,
    expectedNonce: randomBytes(32).toString('hex'),
  });
  assert.equal(nonceMismatch.code, 'offline_gate_binding_invalid');
  const headMismatch = await validateOfflineGateEvidence(boundEvidence, {
    ...bindingContext,
    expectedHead: 'f'.repeat(boundEvidence.sourceHead.length),
  });
  assert.equal(headMismatch.code, 'offline_gate_head_invalid');
  const sourceBindingMalformed = await validateOfflineGateEvidence({
    ...boundEvidence,
    sourceBinding: null,
  }, bindingContext);
  assert.equal(
    sourceBindingMalformed.code,
    'offline_gate_source_binding_invalid',
  );
  const sourceMismatch = await validateOfflineGateEvidence(boundEvidence, {
    ...bindingContext,
    expectedSourceRoot: path.join(os.tmpdir(), 'relay-e2e-other-source'),
  });
  assert.equal(sourceMismatch.code, 'offline_gate_source_invalid');
  const sourceTreeMismatch = await validateOfflineGateEvidence({
    ...boundEvidence,
    sourceTree: 'c'.repeat(boundEvidence.sourceHead.length),
  }, bindingContext);
  assert.equal(sourceTreeMismatch.code, 'offline_gate_tree_invalid');
  const trackedDirtyDigest = sha256(' M tracked-source.txt\0');
  const sourceDirty = await validateOfflineGateEvidence({
    ...boundEvidence,
    sourceTrackedClean: false,
    sourceWorkspaceClean: false,
    sourceBinding: {
      ...boundEvidence.sourceBinding,
      start: {
        ...boundEvidence.sourceBinding.start,
        trackedClean: false,
        workspaceClean: false,
        trackedStatusDigest: trackedDirtyDigest,
        workspaceStatusDigest: trackedDirtyDigest,
      },
      end: {
        ...boundEvidence.sourceBinding.end,
        trackedClean: false,
        workspaceClean: false,
        trackedStatusDigest: trackedDirtyDigest,
        workspaceStatusDigest: trackedDirtyDigest,
      },
    },
  }, bindingContext);
  assert.equal(sourceDirty.code, 'offline_gate_source_dirty');
  const sourceUntracked = await validateOfflineGateEvidence({
    ...boundEvidence,
    sourceWorkspaceClean: false,
    sourceBinding: {
      ...boundEvidence.sourceBinding,
      start: {
        ...boundEvidence.sourceBinding.start,
        workspaceClean: false,
        workspaceStatusDigest: sha256('?? scripts/extra.mjs\0'),
      },
      end: {
        ...boundEvidence.sourceBinding.end,
        workspaceClean: false,
        workspaceStatusDigest: sha256('?? scripts/extra.mjs\0'),
      },
    },
  }, bindingContext);
  assert.equal(sourceUntracked.code, 'offline_gate_source_dirty');
  const sourceIgnored = await validateOfflineGateEvidence({
    ...boundEvidence,
    sourceWorkspaceClean: false,
    sourceBinding: {
      ...boundEvidence.sourceBinding,
      start: {
        ...boundEvidence.sourceBinding.start,
        workspaceClean: false,
        workspaceStatusDigest: sha256('!! node_modules/\0'),
      },
      end: {
        ...boundEvidence.sourceBinding.end,
        workspaceClean: false,
        workspaceStatusDigest: sha256('!! node_modules/\0'),
      },
    },
  }, bindingContext);
  assert.equal(sourceIgnored.code, 'offline_gate_source_dirty');
  const caseMismatch = await validateOfflineGateEvidence({
    ...boundEvidence,
    suites: [{
      ...boundEvidence.suites[0],
      caseEvidence: {
        ...boundEvidence.suites[0].caseEvidence,
        observedCases: [
          ...boundEvidence.suites[0].caseEvidence.observedCases,
          'unexpected::case',
        ],
      },
    }, ...boundEvidence.suites.slice(1)],
  }, bindingContext);
  assert.equal(caseMismatch.code, 'offline_gate_case_set_invalid');
  const capabilityReasonMismatch = await validateOfflineGateEvidence({
    ...boundEvidence,
    capabilities: Object.fromEntries(
      Object.entries(boundEvidence.capabilities).map(([name, capability], index) => [
        name,
        index === 0
          ? {
            ...capability,
            reasonCode: capability.reasonCode === 'missing_executable'
              ? 'unsupported_platform'
              : 'missing_executable',
          }
          : capability,
      ]),
    ),
  }, bindingContext);
  assert.equal(
    capabilityReasonMismatch.code,
    'offline_gate_capability_policy_invalid',
  );
  const containmentEvidence = await buildOfflineGateFixtureForSelfTest(
    bindingNonce,
    { containmentEligible: false },
  );
  const containmentUnavailable = await validateOfflineGateEvidence(
    containmentEvidence,
    bindingContext,
  );
  assert.equal(containmentUnavailable.code, 'offline_gate_containment_unverified');
  const staleOffsetMs = OFFLINE_GATE_MAX_AGE_MS + 1_000;
  const staleEvidence = {
    ...boundEvidence,
    gateStartedAt: new Date(
      Date.parse(boundEvidence.gateStartedAt) - staleOffsetMs,
    ).toISOString(),
    generatedAt: new Date(
      Date.parse(boundEvidence.generatedAt) - staleOffsetMs,
    ).toISOString(),
    suites: boundEvidence.suites.map((suite) => ({
      ...suite,
      startedAt: new Date(Date.parse(suite.startedAt) - staleOffsetMs).toISOString(),
      finishedAt: new Date(Date.parse(suite.finishedAt) - staleOffsetMs).toISOString(),
    })),
  };
  assert.equal(
    (await validateOfflineGateEvidence(staleEvidence, bindingContext)).code,
    'offline_gate_stale',
  );
  const changedDigestSuite = {
    ...boundEvidence.suites[0],
    fileSha256: 'b'.repeat(64),
  };
  assert.equal(
    (await validateOfflineGateEvidence({
      ...boundEvidence,
      suites: [changedDigestSuite, ...boundEvidence.suites.slice(1)],
      suiteManifestDigest: sha256(JSON.stringify([
        changedDigestSuite,
        ...boundEvidence.suites.slice(1),
      ].map((suite) => ({
        path: suite.path,
        label: suite.label,
        fileSha256: suite.fileSha256,
      })))),
    }, bindingContext)).code,
    'offline_gate_suite_digest_invalid',
  );
  assert.match(sanitizeString('Authorization: Bearer abc.def token=sk-secret-value'), /\[redacted\]/);
  const sanitized = sanitizeDeep({
    access_token: 'STRUCTURED_SECRET',
    nested: { 'api-key': 'NESTED_SECRET' },
    jsonText: '{"password":"JSON_SECRET","safe":"visible"}',
    url: 'https://fixture-user:fixture-password@example.com/private',
  });
  assert.equal(sanitized.access_token, '[redacted]');
  assert.equal(sanitized.nested['api-key'], '[redacted]');
  assert.deepEqual(JSON.parse(sanitized.jsonText), {
    password: '[redacted]',
    safe: 'visible',
  });
  assert.doesNotMatch(sanitized.url, /fixture-user|fixture-password/);
  assert.doesNotMatch(JSON.stringify(sanitized), /STRUCTURED_SECRET|NESTED_SECRET|JSON_SECRET/);
  const embeddedProviderError = sanitizeString(
    'provider failed: {"access_token":"EMBEDDED_DUMMY_SECRET"}',
  );
  assert.doesNotMatch(embeddedProviderError, /EMBEDDED_DUMMY_SECRET/);
  assert.match(embeddedProviderError, /\[redacted\]/);
  const nestedProviderError = sanitizeString(
    'provider failed: {"outer":{"refresh_token":"NESTED_DUMMY_SECRET"},"url":"https://dummy-user:dummy-password@example.com"}',
  );
  assert.doesNotMatch(nestedProviderError, /NESTED_DUMMY_SECRET|dummy-user|dummy-password/);
  assert.match(nestedProviderError, /\[redacted\]/);
  const quotedProviderError = sanitizeString(
    'provider failed: access_token="QUOTED_DUMMY_SECRET" password=\'PASSWORD_DUMMY_SECRET\'',
  );
  assert.doesNotMatch(quotedProviderError, /QUOTED_DUMMY_SECRET|PASSWORD_DUMMY_SECRET/);
  const p8Capabilities = await inspectP8Capabilities();
  assert.equal(p8Capabilities.status, 'blocked');
  assert.deepEqual(
    p8Capabilities.capabilities.map(({ code }) => code),
    [
      'kimi_tool_isolation_unavailable',
      'codex_external_provider_boundary_missing',
      'claude_official_egress_blocked',
    ],
  );
  await assert.rejects(
    discoverSourceRoots({
      run: async () => ({ code: 1, stdout: '', stderr: 'worktree enumeration failed' }),
    }),
    /git worktree list failed/i,
  );
  await assert.rejects(
    discoverSourceRoots({
      run: async () => ({ code: 0, stdout: 'damaged output\n', stderr: '' }),
    }),
    /worktree list output is damaged/i,
  );
  await assert.rejects(
    discoverSourceRoots({
      run: async () => ({
        code: 0,
        stdout: `worktree ${path.join(os.tmpdir(), 'missing-worktree-candidate')}\n`,
        stderr: '',
      }),
    }),
    /cannot canonicalize worktree candidate/i,
  );
  const expectedProfileInfo = {
    dev: 1,
    ino: 2,
    size: 2,
    mode: 0o100600,
    uid: typeof process.getuid === 'function' ? process.getuid() : 0,
  };
  const stableProfileHandleInfo = {
    isFile: () => true,
    dev: 1n,
    ino: 2n,
    size: 2n,
    mode: 0o100600n,
    uid: BigInt(expectedProfileInfo.uid),
    mtimeNs: 10n,
    ctimeNs: 20n,
  };
  let requestedReadLength = 0;
  await assert.rejects(
    readBoundedPrivateFile('/fixture/profile.json', expectedProfileInfo, {
      openFile: async () => ({
        stat: async () => stableProfileHandleInfo,
        read: async (buffer, offset, length) => {
          requestedReadLength = Math.max(requestedReadLength, length);
          buffer.fill(0x61, offset, offset + length);
          return { bytesRead: length };
        },
        close: async () => {},
      }),
    }),
    /exceed/i,
  );
  assert.ok(requestedReadLength <= MAX_PROVIDER_PROFILE_BYTES + 1);
  let profileStatCount = 0;
  let fakeBytesRead = 0;
  await assert.rejects(
    readBoundedPrivateFile('/fixture/profile.json', expectedProfileInfo, {
      openFile: async () => ({
        stat: async () => {
          profileStatCount += 1;
          return profileStatCount === 1
            ? stableProfileHandleInfo
            : { ...stableProfileHandleInfo, size: 3n, mtimeNs: 11n };
        },
        read: async (buffer, offset, length) => {
          const bytesRead = Math.min(length, 2 - fakeBytesRead);
          if (bytesRead <= 0) return { bytesRead: 0 };
          buffer.fill(0x61, offset, offset + bytesRead);
          fakeBytesRead += bytesRead;
          return { bytesRead };
        },
        close: async () => {},
      }),
    }),
    /changed while being read/i,
  );
  assert.equal(PARTICIPANTS.claude.adapterId, 'claude-code-permission-host');
  assert.deepEqual(OFFICIAL_ADAPTER_FACTORY, {
    codex: 'codex-app-server',
    kimi: 'kimi-acp',
    claude: 'claude-permission-host',
  });

  const synthetic = createReport({
    models: parsed.models,
    offlineAccepted: false,
  });
  synthetic.runs.E2.initiatorInbox = {
    status: 'completed',
    resultMessageCount: 2,
    messages: [
      { messageId: 'msg-result-1', processedByTurn: null },
      { messageId: 'msg-result-2', processedByTurn: null },
    ],
  };
  synthetic.runs.E2.latestSnapshot = {
    initiatorId: INITIATOR_BROKERS.kimi,
    managedInitiator: {
      participant: {
        participantId: 'control-missing-turn',
        adapterId: 'kimi-code',
        adapterBinding: PARTICIPANTS.kimi.participantId,
        role: 'initiator',
      },
      node: {
        nodeId: 'control-missing-turn',
        participantId: 'control-missing-turn',
        role: 'initiator',
        status: 'waiting',
      },
    },
    nodes: [],
    turns: [],
    messages: [],
  };
  const syntheticInitiator = auditManagedInitiator(synthetic, 'E2');
  assert.equal(syntheticInitiator.status, 'blocked');
  assert.equal(syntheticInitiator.code, 'managed_initiator_turn_missing');

  const observedMessages = createReport({
    models: parsed.models,
    offlineAccepted: false,
  });
  prepareDispatchEdges(observedMessages, specs);
  prepareDialogueDirections(observedMessages, specs);
  observedMessages.runs.E1.latestSnapshot = {
    messages: [{
      messageId: 'msg-dispatch-observed',
      sender: INITIATOR_BROKERS.codex,
      recipient: PARTICIPANTS.kimi.participantId,
      processedByTurn: null,
      seq: 1,
    }, {
      messageId: 'msg-dialogue-observed',
      sender: PARTICIPANTS.codex.participantId,
      recipient: PARTICIPANTS.kimi.participantId,
      processedByTurn: null,
      seq: 2,
    }],
  };
  bindExpectedMessages(observedMessages, specs.E1);
  assert.equal(
    observedMessages.dispatchEdges.find((item) => (
      item.runKey === 'E1' && item.to === PARTICIPANTS.kimi.participantId
    ))?.messageId,
    'msg-dispatch-observed',
  );
  assert.equal(
    observedMessages.dialogueDirections.find((item) => (
      item.runKey === 'E1'
      && item.from === PARTICIPANTS.codex.participantId
      && item.to === PARTICIPANTS.kimi.participantId
    ))?.messageId,
    'msg-dialogue-observed',
  );

  const authoritySnapshot = {
    initiatorId: INITIATOR_BROKERS.codex,
    messages: [{
      messageId: 'msg-authority-fixture',
      recipient: PARTICIPANTS.codex.participantId,
      processedByTurn: 'turn-authority-fixture',
    }],
    turns: [{
      turnId: 'turn-authority-fixture',
      participantId: PARTICIPANTS.codex.participantId,
      status: 'completed',
      officialTurnRef: 'official-turn-fixture',
      inputSnapshot: {
        messageIds: ['msg-authority-fixture'],
      },
      activeOutput: {
        evidenceRef: 'official-output-fixture',
      },
    }],
  };
  assert.equal(auditMessageConsumption(authoritySnapshot, {
    messageId: 'msg-authority-fixture',
    recipient: PARTICIPANTS.codex.participantId,
  }).status, 'verified');
  const missingOutput = jsonClone(authoritySnapshot);
  missingOutput.turns[0].activeOutput = null;
  assert.equal(auditMessageConsumption(missingOutput, {
    messageId: 'msg-authority-fixture',
    recipient: PARTICIPANTS.codex.participantId,
  }).code, 'authoritative_active_output_missing');
  assert.equal(auditDispatchEdges(base).status, 'blocked');
  assert.equal(auditFinalizeOperations(base).status, 'blocked');
  assert.equal(auditPermissionEvidence(base).status, 'blocked');
  assert.equal(auditCancellationEvidence(base).status, 'blocked');
  assert.equal((await auditReportEvidence(base)).status, 'blocked');

  const managedSnapshot = {
    runId: 'run-managed-fixture',
    initiatorId: INITIATOR_BROKERS.codex,
    managedInitiator: {
      participant: {
        participantId: 'control-run-managed-fixture',
        adapterId: 'codex',
        adapterBinding: PARTICIPANTS.codex.participantId,
        role: 'initiator',
      },
      node: {
        nodeId: 'control-run-managed-fixture',
        participantId: 'control-run-managed-fixture',
        role: 'initiator',
        status: 'waiting',
      },
    },
    nodes: [{
      nodeId: 'worker-fixture',
      participantId: PARTICIPANTS.kimi.participantId,
    }],
    messages: [{
      messageId: 'msg-managed-result',
      recipient: INITIATOR_BROKERS.codex,
      processedByTurn: 'turn-control-managed-fixture',
    }],
    turns: [{
      turnId: 'turn-control-managed-fixture',
      nodeId: 'control-run-managed-fixture',
      participantId: 'control-run-managed-fixture',
      purpose: 'initiator',
      status: 'completed',
      callRef: 'official-managed-turn-fixture',
      sessionBinding: {
        officialRef: 'official-managed-session-fixture',
      },
      inputSnapshot: {
        messageIds: ['msg-managed-result'],
      },
      adapterEvidence: {
        evidenceRef: 'official-managed-output-fixture',
        result: {
          body: {
            action: null,
            processedMessageIds: ['msg-managed-result'],
          },
        },
      },
      initiatorAction: null,
      initiatorReceipt: null,
    }],
  };
  const managedReport = createReport({
    models: parsed.models,
    offlineAccepted: false,
  });
  managedReport.runs.E1.runId = 'run-managed-fixture';
  managedReport.runs.E1.latestSnapshot = managedSnapshot;
  managedReport.runs.E1.initiatorInbox = {
    status: 'completed',
    resultMessageCount: 1,
    messages: [{
      messageId: 'msg-managed-result',
      processedByTurn: 'turn-control-managed-fixture',
    }],
  };
  assert.equal(auditManagedInitiator(managedReport, 'E1').status, 'verified');
  assert.equal(
    auditManagedStartReceipt({
      status: 'accepted',
      details: {
        runId: 'run-managed-fixture',
        returnTo: {
          kind: 'managed',
          recipient: INITIATOR_BROKERS.codex,
          adapterId: 'codex',
        },
      },
    }, {
      initiator: 'codex',
      managedParticipantId: PARTICIPANTS.codex.participantId,
    }).status,
    'verified',
  );
  assert.equal(
    auditManagedStartReceipt({
      status: 'accepted',
      details: { returnTo: { kind: 'origin_chat' } },
    }, {
      initiator: 'codex',
      managedParticipantId: PARTICIPANTS.codex.participantId,
    }).status,
    'blocked',
  );

  const hostWorkspace = path.join(os.tmpdir(), 'relay-e2e-host-config-fixture');
  const hostConfig = buildHostConfig({
    workspace: hostWorkspace,
    specs,
    binaries: {
      codex: '/fixture/codex',
      kimi: '/fixture/kimi',
      claude: '/fixture/claude',
    },
    adapterProfiles: {
      codex: {
        profile: { version: 'codex-fixture' },
        permissionProfile: 'acceptance-read-only',
      },
      kimi: {
        profile: { version: 'kimi-fixture' },
      },
      claude: {
        profile: { version: 'claude-fixture' },
      },
    },
  });
  const claudeInstall = hostConfig.bindings.find((binding) => (
    binding.id === PARTICIPANTS.claude.brokerId
  ))?.adapter;
  assert.equal(claudeInstall.factory, 'claude-permission-host');
  assert.equal(
    hostConfig.bindings.find((binding) => binding.id === PARTICIPANTS.claude.brokerId)?.adapterId,
    'claude-code-permission-host',
  );
  assert.equal(
    hostConfig.bindings.find((binding) => binding.id === INITIATOR_BROKERS.codex)
      ?.managedParticipantId,
    PARTICIPANTS.codex.participantId,
  );
  assert.deepEqual(claudeInstall.profile, { version: 'claude-fixture' });
  assert.equal(claudeInstall.workspaceRoot, hostWorkspace);

  const missing = await inspectRequiredFiles('/path/that/does/not/exist');
  assert.deepEqual(missing, [...REQUIRED_SOURCE_FILES]);
  const planned = await runChildForSelfTest(['--plan']);
  const diagnostic = await runChildForSelfTest(['--check-p8']);
  assert.equal(diagnostic.code, 1, diagnostic.stderr);
  const preflight = JSON.parse(diagnostic.stdout);
  assert.equal(preflight.status, 'blocked');
  assert.equal(preflight.providerRunsStarted, false);
  assert.equal(preflight.profileRead, false);
  assert.equal(preflight.containment.realAcceptanceEligible, false);
  assert.deepEqual(preflight.capabilities, p8Capabilities.capabilities);
  const mixed = await runChildForSelfTest(['--check-p8', '--real']);
  assert.equal(mixed.code, 2);
  assert.equal(planned.code, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.providerRunsStarted, false);
  assert.equal(plan.offlineEvidenceContract, OFFLINE_GATE_CONTRACT);
  assert.equal(plan.offlineEvidenceBinding.gateNonce, true);
  assert.equal(plan.offlineEvidenceBinding.sourceHead, true);
  assert.equal(plan.offlineEvidenceBinding.sourceTree, true);
  assert.equal(
    plan.offlineEvidenceBinding.trackedExecutionSourcesCleanBeforeAfter,
    true,
  );
  assert.equal(plan.offlineEvidenceBinding.caseInventory, true);
  assert.equal(plan.offlineEvidenceBinding.explicitEnvironmentAllowlist, true);
  assert.equal(plan.offlineEvidenceBinding.providerTripwire, true);
  assert.equal(plan.offlineEvidenceBinding.realAcceptanceRequiresContainment, true);
  assert.deepEqual(plan.preProviderBinding, {
    gateNonce: true,
    sourceRoot: true,
    sourceHead: true,
    sourceTree: true,
    trackedStatusDigest: true,
    providerProfileDigest: true,
  });
  assert.equal(plan.freshOfflineGateRequired, true);
  assert.equal(plan.externalOfflineEvidenceAccepted, false);
  assert.equal(plan.smokeRealDelegatesToE2e, true);
  assert.deepEqual(Object.keys(plan.runs), ['E1', 'E2', 'E3', 'P1', 'C1']);
  assert.deepEqual(plan.runs.E1.nodes, [
    'e1-claude-plan',
    'e1-codex-backend',
    'e1-kimi-frontend',
    'e1-claude-audit',
    'e1-codex-integrate',
    'e1-claude-verify-review',
  ]);
  assert.deepEqual(plan.requiredReportKeys, [...REQUIRED_REPORT_KEYS]);
  assert.equal(plan.safety.importsAdapterModules, false);
  assert.equal(plan.safety.hostLoaderPreflightUsesInjectedProbes, true);
  assert.equal(plan.safety.importsCoordinatorOnlyForShutdown, true);
  assert.deepEqual(plan.factoryAliases, OFFICIAL_ADAPTER_FACTORY);
  assert.deepEqual(
    plan.p8Prerequisites.map(({ code }) => code),
    P8_PREREQUISITES.map(({ code }) => code),
  );
  assert.deepEqual(plan.runnerPublicActions, [
    'start',
    'status',
    'inbox',
    'authorize',
    'cancel',
  ]);
  assert.equal(plan.controllerDependencies.managedInitiator.status, 'required');
  assert.equal(plan.controllerDependencies.managedFinalize.status, 'required');
  assert.deepEqual(
    plan.controllerDependencies.managedInitiator.authoritativeFields,
    [
      'start.details.returnTo.kind',
      'run.managedInitiator.node.nodeId',
      'turn.purpose',
      'turn.callRef',
      'turn.inputSnapshot.messageIds',
      'turn.adapterEvidence',
      'turn.initiatorAction',
      'turn.initiatorReceipt',
      'message.processedByTurn',
    ],
  );

  const plannedWithReal = await runChildForSelfTest([
    '--plan',
    '--real',
    '--acceptance-root',
    path.join(os.tmpdir(), 'relay-e2e-self-test-plan'),
    '--report',
    path.join(os.tmpdir(), 'relay-e2e-self-test-plan', 'report.json'),
  ]);
  assert.equal(plannedWithReal.code, 0, plannedWithReal.stderr);
  assert.equal(JSON.parse(plannedWithReal.stdout).providerRunsStarted, false);
  const inertRoot = path.join(
    os.tmpdir(),
    `relay-e2e-inert-plan-${randomUUID()}`,
  );
  const inertPlan = await runChildForSelfTest([
    '--plan',
    '--real',
    '--profiles',
    path.join(inertRoot, 'nonexistent.json'),
    '--acceptance-root',
    inertRoot,
    '--report',
    path.join(inertRoot, 'report.json'),
  ]);
  assert.equal(inertPlan.code, 0, inertPlan.stderr);
  await assert.rejects(access(inertRoot), { code: 'ENOENT' });

  const parameterError = await runChildForSelfTest([
    '--unknown=provider failed: {"access_token":"EMBEDDED_DUMMY_SECRET"}',
  ]);
  assert.equal(parameterError.code, 2);
  assert.doesNotMatch(parameterError.stderr, /EMBEDDED_DUMMY_SECRET/);
  assert.match(parameterError.stderr, /\[redacted\]/);

  const help = await runChildForSelfTest(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--real/);
  assert.match(help.stdout, /--profiles/);
  assert.match(help.stdout, /starts no provider/);

  const invalidReal = await runChildForSelfTest(['--real']);
  assert.equal(invalidReal.code, 2);
  assert.match(invalidReal.stderr, /requires --acceptance-root/);
  const missingProfilesRoot = path.join(
    os.tmpdir(),
    `relay-e2e-missing-profiles-${randomUUID()}`,
  );
  const missingProfiles = await runChildForSelfTest([
    '--real',
    '--acceptance-root',
    missingProfilesRoot,
    '--report',
    path.join(missingProfilesRoot, 'report.json'),
  ]);
  assert.equal(missingProfiles.code, 2);
  assert.match(missingProfiles.stderr, /requires --acceptance-root, --report, and --profiles/);
  await assert.rejects(access(missingProfilesRoot), { code: 'ENOENT' });

  const invalidSelfTest = await runChildForSelfTest([
    '--self-test',
    '--profiles',
    path.join(missingProfilesRoot, 'profiles.json'),
  ]);
  assert.equal(invalidSelfTest.code, 2);
  assert.match(invalidSelfTest.stderr, /cannot be combined/);

  console.log(JSON.stringify({
    status: 'passed',
    providerRunsStarted: false,
    offlineGateControls: {
      verified: {
        status: verifiedEvidence.status,
        code: verifiedEvidence.code,
      },
      nonceMismatch: {
        status: nonceMismatch.status,
        code: nonceMismatch.code,
      },
      headMismatch: {
        status: headMismatch.status,
        code: headMismatch.code,
      },
      sourceBindingMalformed: {
        status: sourceBindingMalformed.status,
        code: sourceBindingMalformed.code,
      },
      sourceMismatch: {
        status: sourceMismatch.status,
        code: sourceMismatch.code,
      },
      sourceTreeMismatch: {
        status: sourceTreeMismatch.status,
        code: sourceTreeMismatch.code,
      },
      sourceDirty: {
        status: sourceDirty.status,
        code: sourceDirty.code,
      },
      sourceUntracked: {
        status: sourceUntracked.status,
        code: sourceUntracked.code,
      },
      sourceIgnored: {
        status: sourceIgnored.status,
        code: sourceIgnored.code,
      },
      caseMismatch: {
        status: caseMismatch.status,
        code: caseMismatch.code,
      },
      capabilityReasonMismatch: {
        status: capabilityReasonMismatch.status,
        code: capabilityReasonMismatch.code,
      },
      containmentUnavailable: {
        status: containmentUnavailable.status,
        code: containmentUnavailable.code,
      },
    },
    externalLaunchControls,
    preProviderControls,
    preflightBindingControls,
    sourceControls,
    e1ScheduleControls: {
      verified: {
        status: parallelSchedule.e1ScheduleAudit.status,
        observedMaximum: parallelSchedule.parallelism.observedMaximum,
      },
      serial: {
        status: serialSchedule.e1ScheduleAudit.status,
        code: serialSchedule.e1ScheduleAudit.code,
        observedMaximum: serialSchedule.parallelism.observedMaximum,
      },
      prematureFakeOverlap: {
        status: prematureFakeOverlap.e1ScheduleAudit.status,
        code: prematureFakeOverlap.e1ScheduleAudit.code,
        observedMaximum: prematureFakeOverlap.parallelism.observedMaximum,
      },
      threeRoots: {
        status: threeRootsAudit.status,
        code: threeRootsAudit.code,
        roots: threeRootsAudit.roots,
      },
      missingDialogue: {
        status: missingDialogue.acceptance.required.dialogueDirections.status,
        code: missingDialogue.dialogueAudit.code,
      },
    },
    reportKeys: REQUIRED_REPORT_KEYS.length,
    planRuns: Object.keys(plan.runs),
    missingFileFailClosed: missing.length,
  }, null, 2));
};

const realAcceptance = async (args, reportPath, {
  repoRoot = ROOT,
  offlineGateRunner = null,
  offlineGateEnv = process.env,
  offlineGateNow = Date.now(),
} = {}) => {
  const report = createReport({
    models: args.models,
    offlineAccepted: false,
  });
  let context = null;
  let offlinePreflight = null;
  try {
    if (args.preflight !== true) {
      offlinePreflight = await runFreshOfflineGate({
        repoRoot,
        sourceRoots: args.sourceRoots || [],
        env: offlineGateEnv,
        runner: offlineGateRunner,
        now: offlineGateNow,
      });
      if (offlinePreflight.status !== 'verified') {
        report.readiness = {
          status: 'blocked',
          preflightProviderExecutionsStarted: false,
          stages: {
            offlineGate: {
              status: 'blocked',
              code: offlinePreflight.code,
              message: offlinePreflight.message,
            },
          },
        };
        setCriterion(report, 'offlineGate', 'blocked', []);
        setCriterion(report, 'capabilities', 'blocked', []);
        setCriterion(report, 'versions', 'unverified', []);
        addBlocker(report, {
          category: 'offline-gate',
          code: offlinePreflight.code,
          status: 'blocked',
          message: offlinePreflight.message,
        });
        report.status = 'blocked';
        return report;
      }

      const p8Capabilities = await inspectP8Capabilities({ repoRoot });
      if (p8Capabilities.status !== 'ready') {
        report.p8Capabilities = p8Capabilities;
        report.readiness = {
          status: 'blocked',
          preflightProviderExecutionsStarted: p8Capabilities.providerExecutionsStarted,
          stages: {
            p8Capabilities: {
              status: 'blocked',
              code: 'p8_capabilities_unavailable',
              capabilities: p8Capabilities.capabilities,
            },
          },
        };
        for (const capability of p8Capabilities.capabilities) {
          if (capability.status === 'ready') continue;
          addBlocker(report, {
            category: 'p8-capability',
            code: capability.code,
            status: 'blocked',
            message: capability.message,
          });
        }
        setCriterion(report, 'offlineGate', 'unverified', []);
        setCriterion(report, 'capabilities', 'blocked', []);
        setCriterion(report, 'versions', 'unverified', []);
        report.status = 'blocked';
        return report;
      }
      report.p8Capabilities = p8Capabilities;
    }

    const profileInspection = await inspectProviderProfiles({
      profilesPath: args.profiles,
      sourceRoots: args.sourceRoots || [],
      models: args.models,
    });
    const readiness = await inspectControllerReadiness({
      repoRoot,
      providerConfigStage: profileInspection.stage,
    });
    if (report.p8Capabilities) {
      readiness.stages.p8Capabilities = {
        status: report.p8Capabilities.status,
        providerExecutionsStarted: report.p8Capabilities.providerExecutionsStarted,
        capabilities: report.p8Capabilities.capabilities,
      };
    }
    report.readiness = readiness;
    for (const [stageName, stage] of Object.entries(readiness.stages)) {
      if (stage.status === 'ready') continue;
      addBlocker(report, {
        category: 'readiness',
        code: stage.code || `readiness_${stageName}_${stage.status}`,
        status: stage.status,
        message: `${stageName}: ${stage.message || stage.code || stage.status}`,
      });
    }
    const missing = await inspectRequiredFiles(repoRoot);
    if (missing.length > 0) {
      for (const relativePath of missing) {
        addBlocker(report, {
          category: 'source',
          code: 'required_source_missing',
          message: `required source is missing: ${relativePath}`,
        });
      }
      for (const harness of ['codex', 'kimi', 'claude']) {
        report.capabilities[harness].status = 'blocked';
        report.capabilities[harness].message = 'required production collaboration source is incomplete';
      }
      setCriterion(report, 'capabilities', 'blocked', []);
      setCriterion(report, 'versions', 'unverified', []);
      report.status = 'blocked';
      return report;
    }
    if (readiness.status !== 'ready') {
      setCriterion(report, 'capabilities', 'blocked', []);
      setCriterion(report, 'versions', 'unverified', []);
      report.status = 'blocked';
      return report;
    }
    if (args.preflight === true) {
      setCriterion(report, 'readiness', 'unverified', []);
      report.status = 'ready';
      return report;
    }

    const paths = await createSessionPaths(
      args.acceptanceRoot,
      args.sourceRoots || [],
    );
    const reportAbsolute = path.resolve(reportPath);
    if (!isInside(paths.acceptanceRoot, reportAbsolute)) {
      throw new Error('--report must be inside --acceptance-root');
    }
    const reportParentRequested = path.dirname(reportAbsolute);
    let reportExistingParent = reportParentRequested;
    while (true) {
      try {
        await lstat(reportExistingParent);
        break;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        const parent = path.dirname(reportExistingParent);
        if (parent === reportExistingParent) throw error;
        reportExistingParent = parent;
      }
    }
    const canonicalExistingReportParent = await realpath(reportExistingParent);
    const canonicalReportParentTarget = path.resolve(
      canonicalExistingReportParent,
      path.relative(reportExistingParent, reportParentRequested),
    );
    if (!isInside(paths.acceptanceRoot, canonicalReportParentTarget)) {
      throw new Error('--report parent escapes --acceptance-root through a symlink');
    }
    await mkdir(reportParentRequested, { recursive: true, mode: 0o700 });
    const reportParent = await realpath(reportParentRequested);
    if (!isInside(paths.acceptanceRoot, reportParent)) {
      throw new Error('--report parent escapes --acceptance-root through a symlink');
    }
    if ((args.sourceRoots || []).some((sourceRoot) => isInside(sourceRoot, paths.sessionRoot))) {
      throw new Error('--acceptance-root must be outside the relay source repository');
    }

    context = {
      args,
      ...paths,
      specs: buildRunSpecs(args.models),
      binaries: Object.fromEntries(
        Object.entries(profileInspection.bindings).map(([harness, binding]) => [
          harness,
          binding.binary,
        ]),
      ),
      adapterProfiles: profileInspection.bindings,
      providerProfileDigest: profileInspection.stage.profileDigest,
    };
    report.acceptanceRoot = paths.acceptanceRoot;
    report.sessionRoot = paths.sessionRoot;
    const readinessEvidence = await writeEvidence(context, report, {
      id: 'readiness',
      kind: 'readiness',
      payload: report.readiness,
    });
    report.readiness.evidence = [readinessEvidence.id];

    prepareDispatchEdges(report, context.specs);
    prepareDialogueDirections(report, context.specs);
    await prepareFixture(context, report, context.specs);
    await installHostConfig(context);
    const offlineReady = await verifyOfflineGate(context, report, offlinePreflight);
    if (!offlineReady) {
      report.status = 'failed';
      return report;
    }
    let preProviderSource = null;
    let preProviderSourceError = null;
    try {
      preProviderSource = await inspectGitSourceBinding(repoRoot);
    } catch (error) {
      preProviderSourceError = error;
    }
    const preProviderProfiles = await inspectProviderProfiles({
      profilesPath: args.profiles,
      sourceRoots: args.sourceRoots || [],
      models: args.models,
    });
    const preProviderBinding = preProviderSource
      ? auditPreProviderBinding({
          offlinePreflight,
          sourceBinding: preProviderSource,
          profileInspection: preProviderProfiles.stage,
          expectedProfileDigest: profileInspection.stage.profileDigest,
        })
      : {
          status: 'blocked',
          code: 'offline_gate_source_unavailable',
          message: safeMessage(
            preProviderSourceError?.message || 'cannot inspect source before provider start',
          ),
        };
    report.preProviderBinding = jsonClone(preProviderBinding);
    if (preProviderBinding.status !== 'verified') {
      addBlocker(report, {
        category: 'offline-gate',
        code: preProviderBinding.code,
        status: 'blocked',
        message: preProviderBinding.message,
      });
      report.status = 'blocked';
      return report;
    }
    await detectVersions(context, report);
    if (['codex', 'kimi', 'claude'].some((harness) => report.versions[harness].status !== 'verified')) {
      report.status = 'failed';
      return report;
    }

    const hostReady = await probeHost(context, report);
    if (!hostReady) {
      report.status = 'failed';
      return report;
    }

    let e2 = null;
    for (const runKey of ['E1', 'E2', 'E3']) {
      const result = await executeAcceptanceRun(context, report, context.specs[runKey]);
      if (runKey === 'E2') e2 = result;
    }
    await runPermissionProbe(context, report, context.specs.P1);
    if (e2) await verifyLateResultRejection(context, report);
    await runCancellationProbe(context, report, context.specs.C1);
  } catch (error) {
    addBlocker(report, {
      category: 'internal',
      code: error?.code || 'acceptance_exception',
      message: error?.message || String(error),
    });
    report.status = 'failed';
  } finally {
    if (context) {
      try {
        const final = await callStatus(
          context,
          report,
          INITIATOR_BROKERS.codex,
          report.runs.E1.runId || `unavailable-${randomUUID()}`,
        );
        const run = findRunObject(final.receipt);
        if (run) await updateRunFromStatus(context, report, context.specs.E1, run, final.receipt);
      } catch {
        // The latest status is already captured when the daemon becomes unavailable.
      }
      await stopCoordinatorDaemon(context.workspace);
    }
  }
  await finalizeAcceptance(report);
  return report;
};

const main = async () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(safeMessage(error?.message || String(error)));
    console.error('Run node scripts/e2e-collab.mjs --help for usage.');
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }
  if (args.checkP8) {
    const p8 = await inspectP8Capabilities();
    const statuses = capabilityStatusesForPlatform(loadCaseInventory({ root: ROOT }));
    const unavailable = Object.entries(statuses)
      .filter(([, item]) => item.status !== 'ready' && item.positiveCases.length > 0)
      .map(([name, item]) => ({
        name, reason: item.reasonCode, cases: item.positiveCases.length,
      }));
    const blocked = unavailable.length > 0 || p8.status !== 'ready'
      || !OFFLINE_CONTAINMENT.realAcceptanceEligible;
    console.log(JSON.stringify({
      mode: 'check-p8',
      status: blocked ? 'blocked' : 'requires_full_gate',
      platform: process.platform,
      providerRunsStarted: p8.providerExecutionsStarted,
      profileRead: false,
      containment: OFFLINE_CONTAINMENT,
      unavailable,
      capabilities: p8.capabilities,
    }, null, 2));
    process.exitCode = blocked ? 1 : 0;
    return;
  }
  if (args.selfTest) {
    if (args.real || args.acceptanceRoot || args.report || args.profiles) {
      console.error('--self-test cannot be combined with --real, --acceptance-root, --report, or --profiles');
      process.exitCode = 2;
      return;
    }
    await selfTest();
    return;
  }
  if (args.plan) {
    console.log(JSON.stringify(planOutput(args), null, 2));
    return;
  }
  if (!args.real) {
    console.log(JSON.stringify(planOutput(args), null, 2));
    return;
  }
  if (!args.acceptanceRoot || !args.report || !args.profiles) {
    console.error('--real requires --acceptance-root, --report, and --profiles');
    process.exitCode = 2;
    return;
  }
  try {
    args.sourceRoots = await discoverSourceRoots();
  } catch (error) {
    console.error(safeMessage(error?.message || String(error)));
    process.exitCode = 2;
    return;
  }
  const lexicalAcceptanceRoot = path.resolve(args.acceptanceRoot);
  const canonicalAcceptanceTarget = await resolvePotentialRealPath(lexicalAcceptanceRoot);
  if (args.sourceRoots.some((sourceRoot) => (
    isInside(sourceRoot, lexicalAcceptanceRoot)
    || isInside(sourceRoot, canonicalAcceptanceTarget)
  ))) {
    console.error('--acceptance-root must be outside the relay source repository');
    process.exitCode = 2;
    return;
  }
  const canonicalReportParentTarget = await resolvePotentialRealPath(
    path.dirname(path.resolve(args.report)),
  );
  if (
    !isInside(args.acceptanceRoot, args.report)
    || !isInside(canonicalAcceptanceTarget, canonicalReportParentTarget)
  ) {
    console.error('--report must be inside --acceptance-root');
    process.exitCode = 2;
    return;
  }

  const report = await realAcceptance(args, args.report);
  await writeReport(args.report, report);
  console.log(JSON.stringify({
    status: report.status,
    report: args.report,
    acceptanceRoot: report.acceptanceRoot || args.acceptanceRoot,
    passed: report.acceptance.passed,
    blockers: report.blockers.length,
  }, null, 2));
  process.exitCode = report.acceptance.passed ? 0 : 1;
};

if (isMainEntry(import.meta)) {
  await main();
}
