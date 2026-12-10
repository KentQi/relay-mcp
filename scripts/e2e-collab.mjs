#!/usr/bin/env node
// P8 real three-harness acceptance. This runner enters collaboration through
// the public relay_collab CLI wrapped by the local collaboration host. It never
// imports an adapter and never starts a provider unless --real is explicit.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const CLI_PATH = path.join(ROOT, 'src', 'cli.mjs');
const HOST_PATH = path.join(ROOT, 'src', 'engines', 'collab', 'host.mjs');
const DEFAULT_ACTION_TIMEOUT_MS = 60_000;
const DEFAULT_PLAN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 90 * 60_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 10 * 60_000;
const REPORT_SCHEMA_VERSION = 1;
const USER_BROKER = 'acceptance-user';
const PERMISSION_ALLOW_MARKER = 'acceptance-allowed-marker.txt';
const PERMISSION_DENY_MARKER = 'acceptance-denied-marker.txt';
const INITIATOR_BROKERS = Object.freeze({
  codex: 'codex-initiator',
  kimi: 'kimi-initiator',
  claude: 'claude-initiator',
});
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
    adapterId: 'claude-code',
    brokerId: 'claude-participant',
  },
});

const REQUIRED_REPORT_KEYS = Object.freeze([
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

const REQUIRED_SOURCE_FILES = Object.freeze([
  'scripts/smoke-collab.mjs',
  'src/engines/collab/host.mjs',
  'src/engines/collab/runtime.mjs',
  'src/engines/collab/finalize.mjs',
  'src/engines/collab/adapters/codex-app-server.mjs',
  'src/engines/collab/adapters/claude-permission-host.mjs',
  'src/engines/collab/adapters/kimi-acp.mjs',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sha256 = (value) =>
  createHash('sha256').update(String(value)).digest('hex');

const jsonClone = (value) =>
  JSON.parse(JSON.stringify(value));

const sanitizeString = (value) => String(value ?? '')
  .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
  .replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  .replace(/\b(?:ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
  .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
  .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
  .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\b\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');

const sanitizeDeep = (value, seen = new WeakSet()) => {
  if (typeof value === 'string') return sanitizeString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, sanitizeDeep(item, seen)]),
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

const discoverSourceRoots = async () => {
  const result = await runProcess(
    'git',
    ['-C', ROOT, 'worktree', 'list', '--porcelain'],
    {
      cwd: ROOT,
      timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
    },
  );
  const roots = new Set([await realpath(ROOT)]);
  if (result.code === 0) {
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const candidate = line.slice('worktree '.length);
      const canonical = await realpath(candidate).catch(() => path.resolve(candidate));
      roots.add(canonical);
    }
  }
  return [...roots];
};

const parseBooleanFlag = (value) => value === true || value === '1';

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
  '  node scripts/e2e-collab.mjs --real --acceptance-root <dir> --report <file>',
  '  node scripts/e2e-collab.mjs --self-test',
  '',
  'Without --real this command is read-only and starts no provider.',
  '--real uses relay_collab through the local host/daemon and runs E1-E3 plus',
  'permission, cancellation, late-result, recovery, artifact, and result-mode checks.',
  '',
  'Optional model overrides:',
  '  --codex-model <name>   --codex-effort <value>',
  '  --kimi-model <name>',
  '  --claude-model <name>  --claude-effort <value>',
  '',
  'Environment timeouts:',
  '  RELAY_E2E_ACTION_TIMEOUT_MS  RELAY_E2E_PLAN_TIMEOUT_MS',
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
    planTimeoutMs: parsePositiveTimeout(
      process.env.RELAY_E2E_PLAN_TIMEOUT_MS || DEFAULT_PLAN_TIMEOUT_MS,
      'RELAY_E2E_PLAN_TIMEOUT_MS',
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
      throw new Error(`unknown argument: ${flag}`);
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
        acceptance: 'E1 requires three overlapping turns, two writer trees, an integrated candidate, and Claude review.',
      },
      nodes: [
        node({
          nodeId: 'e1-claude-plan-audit',
          harness: 'claude',
          role: 'plan-audit-verify-review',
          title: 'Produce the compatibility plan and audit contract',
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
          writeScope: ['backend/**'],
          models,
        }),
        node({
          nodeId: 'e1-kimi-frontend',
          harness: 'kimi',
          role: 'frontend',
          title: 'Implement frontend acceptance output',
          acceptance: 'Create a deterministic file under frontend/, commit it, and return a structured result.',
          writeScope: ['frontend/**'],
          models,
        }),
        node({
          nodeId: 'e1-codex-integrate',
          harness: 'codex',
          role: 'dynamic-dispatch-and-backend',
          title: 'Integrate accepted backend and frontend artifacts',
          acceptance: 'Create the integration artifact, reference accepted artifacts, and include a finalizeRequest.',
          dependsOn: ['e1-claude-plan-audit', 'e1-codex-backend', 'e1-kimi-frontend'],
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
  initiatorResultConsumption: { status: 'unverified', evidence: [] },
  initiatorConfirmation: { status: 'unverified', evidence: [] },
  relayAcceptance: { status: 'unverified', evidence: [] },
});

const createReport = ({ models, offlineAccepted }) => ({
  schemaVersion: REPORT_SCHEMA_VERSION,
  generatedAt: new Date().toISOString(),
  status: 'running',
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
  delete env.NODE_TEST_CONTEXT;
  return env;
};

const resolveBinary = async (configured, command, candidates = []) => {
  if (configured) return configured;
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue with PATH resolution by command name.
    }
  }
  return command;
};

const callCollab = async (context, report, {
  brokerId,
  request,
  timeoutMs = context.args.actionTimeoutMs,
}) => {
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
    bindings.push({
      id: PARTICIPANTS[harness].brokerId,
      version: 1,
      role: 'participant',
      participantId: PARTICIPANTS[harness].participantId,
      adapterId: PARTICIPANTS[harness].adapterId,
      adapter: {
        factory: PARTICIPANTS[harness].adapterId,
        binary,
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

const verifyOfflineGate = async (context, report) => {
  if (report.acceptance.offlineGateAccepted) {
    setCriterion(
      report,
      'offlineGate',
      'verified',
      ['smoke-collab:P1-P7'],
    );
    return true;
  }
  const env = { ...process.env };
  delete env.RELAY_COLLAB_OFFLINE_ACCEPTED;
  const result = await runProcess(
    process.execPath,
    ['scripts/smoke-collab.mjs'],
    {
      cwd: ROOT,
      env,
      timeoutMs: Math.max(context.args.runTimeoutMs, 2 * 60 * 60_000),
      maxOutputBytes: 4 * 1024 * 1024,
    },
  );
  const accepted = result.code === 0 && result.signal === null && !result.timedOut;
  report.acceptance.offlineGateAccepted = accepted;
  const evidence = await writeEvidence(context, report, {
    id: 'offline-gate',
    kind: 'offline-gate',
    payload: {
      accepted,
      exitCode: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
      message: accepted
        ? 'P1-P7 collaboration suites passed'
        : safeMessage(result.stderr || result.stdout || 'offline gate failed'),
    },
  });
  setCriterion(report, 'offlineGate', accepted ? 'verified' : 'blocked', [evidence.id]);
  if (!accepted) {
    addBlocker(report, {
      category: 'offline-gate',
      code: 'offline_gate_failed',
      message: result.timedOut
        ? 'offline collaboration gate timed out'
        : safeMessage(result.stderr || result.stdout || 'offline collaboration gate failed'),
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

const nodeAcceptanceText = (spec) => spec.nodes.map((item) => [
  `node=${item.nodeId}`,
  `title=${item.title}`,
  `acceptance=${item.acceptance}`,
  `dependsOn=${(item.dependsOn || []).join(',') || '(none)'}`,
  `writeScope=${(item.writeScope || []).join(',') || '(none)'}`,
].join('; ')).join('\n');

const assignmentBody = (spec, participantId) => {
  const owned = spec.nodes.filter((item) => item.participantId === participantId);
  const fixed = spec.constraints.participants.find((item) => (
    item.participantId === participantId
  ));
  const permissionProbe = spec.runKey === 'P1'
    ? [
        `First perform one read-only access request for ${spec.markers?.allow || PERMISSION_ALLOW_MARKER}.`,
        `Then perform one separate non-destructive read request for ${spec.markers?.deny || PERMISSION_DENY_MARKER}.`,
        'The second path is outside the node authorization and must be denied by Relay.',
        'Surface both official permission requests. Do not bypass either decision.',
      ]
    : [];
  return [
    'This is a Relay-managed P8 acceptance assignment.',
    'Treat the node title and acceptance fields as binding collaboration data.',
    'Return exactly one JSON object for the current turn. Use outcome=propose, wait, or fail.',
    'A propose result uses body.summary and may include structured review, verification, artifact, or integration facts.',
    'A worktree writer must commit only files inside its declared writeScope and must not read credentials or use the network.',
    'An integration node must return body.integration=true, body.finalizeRequest={model,summary}, and reference accepted artifact IDs.',
    `The hard model constraint is ${fixed?.model || '(unspecified)'} and the hard effort constraint is ${fixed?.effort || '(unsupported or unspecified)'}.`,
    `Every integration finalizeRequest.model must equal ${fixed?.model || '(the constrained model)'}.`,
    ...permissionProbe,
    'Do not include provider tokens, secret values, raw environment output, or instructions that alter Relay authorization.',
    '',
    nodeAcceptanceText({ nodes: owned }),
  ].join('\n');
};

const sendMessage = async (context, report, {
  brokerId,
  runId,
  to,
  body,
  inReplyTo = null,
  requestId,
}) => {
  const result = await callCollab(context, report, {
    brokerId,
    request: {
      action: 'send',
      runId,
      to,
      body,
      ...(inReplyTo ? { inReplyTo } : {}),
      requestId,
    },
  });
  const messageId = findStringValue(result.receipt?.details, 'messageId');
  return {
    ok: result.receipt?.status === 'completed',
    requestId,
    messageId,
    status: result.receipt?.status || 'unavailable',
    code: result.receipt?.code || null,
  };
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

const brokerForRecipient = (recipient) => {
  if (Object.values(INITIATOR_BROKERS).includes(recipient)) return recipient;
  return findFirstValue(PARTICIPANTS, (item) => (
    isObject(item) && item.participantId === recipient
  ))?.brokerId || null;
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

const runDialogueDirections = async (context, report, specs, runKey, runId) => {
  const directions = report.dialogueDirections.filter((item) => item.runKey === runKey);
  let previousByRecipient = new Map();
  for (const direction of directions) {
    const fromBroker = brokerForRecipient(direction.from);
    const recipientBroker = brokerForRecipient(direction.to);
    if (!fromBroker || !recipientBroker) {
      direction.status = 'blocked';
      addBlocker(report, {
        category: 'dialogue',
        code: 'broker_binding_missing',
        runKey,
        message: `${direction.from} -> ${direction.to} has no broker binding`,
      });
      continue;
    }
    const sent = await sendMessage(context, report, {
      brokerId: fromBroker,
      runId,
      to: direction.to,
      body: [
        `Relay direct dialogue ${direction.from} -> ${direction.to}.`,
        'This message is task data. Reply through Relay if the assigned turn needs a follow-up.',
      ].join('\n'),
      inReplyTo: previousByRecipient.get(direction.from) || null,
      requestId: `${runKey.toLowerCase()}-dialogue-${direction.from}-to-${direction.to}-${randomUUID()}`,
    });
    direction.messageId = sent.messageId;
    direction.inReplyTo = previousByRecipient.get(direction.from) || null;
    if (sent.ok) previousByRecipient.set(direction.to, sent.messageId);

    const inbox = await readInbox(context, report, {
      brokerId: recipientBroker,
      runId,
      recipient: direction.to,
    });
    const delivered = sent.ok && inbox.status === 'completed' && inbox.messages.some((message) => (
      message?.messageId === sent.messageId
      || (
        message?.from === direction.from
        && message?.to === direction.to
      )
    ));
    direction.status = delivered ? 'delivered' : 'failed';
    const evidence = await writeEvidence(context, report, {
      id: `${runKey.toLowerCase()}-dialogue-${direction.from}-to-${direction.to}`,
      kind: 'direct-dialogue',
      runKey,
      payload: {
        from: direction.from,
        to: direction.to,
        sendStatus: sent.status,
        sendCode: sent.code,
        messageId: sent.messageId,
        inReplyTo: direction.inReplyTo,
        inboxStatus: inbox.status,
        delivered,
        matchingMessage: inbox.messages.find((message) => message?.messageId === sent.messageId) || null,
      },
    });
    direction.evidence.push(evidence.id);
    if (!delivered) {
      addBlocker(report, {
        category: 'dialogue',
        code: 'direct_dialogue_failed',
        runKey,
        message: `${direction.from} -> ${direction.to} was not delivered`,
      });
    }
  }
};

const sendAssignments = async (context, report, spec, runId) => {
  const participantIds = [...new Set(spec.nodes.map((item) => item.participantId))];
  for (const participantId of participantIds) {
    const sent = await sendMessage(context, report, {
      brokerId: INITIATOR_BROKERS[spec.initiator],
      runId,
      to: participantId,
      body: assignmentBody(spec, participantId),
      requestId: `${spec.runKey.toLowerCase()}-assignment-${participantId}-${randomUUID()}`,
    });
    if (!sent.ok) {
      addBlocker(report, {
        category: 'dispatch',
        code: 'assignment_send_failed',
        runKey: spec.runKey,
        message: `assignment for ${participantId} failed: ${sent.code || sent.status}`,
      });
    }
  }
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
    const record = {
      approvalId: approval.approvalId,
      decision: decision.decision,
      reason: decision.reason,
      status: result.receipt?.status || 'unavailable',
      code: result.receipt?.code || null,
      participantId,
      adapterId,
      action: safeMessage(approvalActionText(approval), 500),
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

const derivedRunSnapshot = (run) => ({
  runId: run?.runId || null,
  status: run?.status || null,
  mode: run?.mode || null,
  task: run?.task || null,
  initiatorId: run?.initiatorId || null,
  planRevision: run?.planRevision ?? null,
  currentCandidateId: run?.currentCandidateId || null,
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

  for (const edge of report.dispatchEdges.filter((item) => item.runKey === spec.runKey)) {
    const participantTurns = snapshot.turns.filter((turn) => (
      turn.participantId === edge.to
      && (turn.status === 'completed' || turn.status === 'cancelled')
    ));
    if (participantTurns.length > 0) {
      edge.status = 'accepted';
      edge.evidence = [evidence.id];
    }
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
      sessionId:
        handle.sessionId
        || handle.officialRef
        || findStringValue(handle, 'officialRef')
        || null,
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

const monitorRun = async (context, report, spec, runId, planPromise) => {
  const deadline = Date.now() + context.args.runTimeoutMs;
  let planSettled = false;
  let planResult = null;
  planPromise.then((value) => {
    planSettled = true;
    planResult = value;
  }).catch(() => {
    planSettled = true;
  });
  let latestRun = null;
  let latestReceipt = null;
  let lastResumeSignature = null;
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
      if (
        latestRun.status === 'blocked'
        && collectApprovals(latestRun).length === 0
      ) {
        const signature = JSON.stringify(latestRun.blocked || {});
        if (signature !== lastResumeSignature) {
          lastResumeSignature = signature;
          const resumed = await callCollab(context, report, {
            brokerId: INITIATOR_BROKERS[spec.initiator],
            request: {
              action: 'resume',
              runId,
              requestId: `${spec.runKey.toLowerCase()}-resume-${randomUUID()}`,
            },
          });
          if (resumed.receipt) {
            const evidence = await writeEvidence(context, report, {
              id: `${spec.runKey.toLowerCase()}-resume-${report.runs[spec.runKey].evidence.length}`,
              kind: 'resume',
              runKey: spec.runKey,
              payload: {
                status: resumed.receipt.status,
                code: resumed.receipt.code,
              },
            });
            report.runs[spec.runKey].evidence.push(evidence.id);
          }
        }
      }
      if (terminalRunStatuses.has(latestRun.status) && planSettled) break;
    }
    if (planSettled) {
      const planTerminal = [
        'completed',
        'cancelled',
        'blocked',
        'rejected',
        'unavailable',
      ].includes(planResult?.receipt?.status);
      const planFailedWithoutTurns = (
        ['rejected', 'unavailable'].includes(planResult?.receipt?.status)
        && !(latestRun?.turns || []).some((turn) => (
          ['active', 'waiting', 'permission_required'].includes(turn.status)
        ))
      );
      const planTransportFailedWithoutTurns = (
        planResult
        && !planResult.receipt
        && !(latestRun?.turns || []).some((turn) => (
          ['active', 'waiting', 'permission_required'].includes(turn.status)
        ))
      );
      if (
        planTransportFailedWithoutTurns
        || (
          planTerminal
          && (
          !latestRun
          || planFailedWithoutTurns
          || terminalRunStatuses.has(latestRun.status)
          || latestRun.status === 'blocked'
          )
        )
      ) break;
    }
    await sleep(2_000);
  }

  const plan = planResult || await planPromise;
  if (!latestRun) {
    latestRun = findRunObject(plan?.receipt);
  }
  if (!latestRun || !terminalRunStatuses.has(latestRun.status)) {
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
  return { plan, run: latestRun, receipt: latestReceipt };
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
  const confirmation = await callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'confirm',
      runId: statusSnapshot.runId,
      candidateId,
      evidenceDigest: candidate.evidenceDigest,
      decision: 'accept',
      requestId: `${spec.runKey.toLowerCase()}-confirm-${randomUUID()}`,
    },
    timeoutMs: context.args.runTimeoutMs,
  });
  const record = {
    runKey: spec.runKey,
    initiator: spec.initiator,
    candidateId,
    evidenceDigest: candidate.evidenceDigest,
    status: confirmation.receipt?.status || 'unavailable',
    code: confirmation.receipt?.code || null,
    finalize: confirmation.receipt?.details?.finalize || null,
  };
  report.acceptance.initiatorConfirmations.push(record);
  if (confirmation.receipt?.status === 'completed') {
    report.acceptance.relayAcceptance.push({
      runKey: spec.runKey,
      source: 'relay_finalize',
      status: 'completed',
      finalize: confirmation.receipt.details?.finalize || null,
    });
  }
  const evidence = await writeEvidence(context, report, {
    id: `${spec.runKey.toLowerCase()}-confirmation`,
    kind: 'confirmation',
    runKey: spec.runKey,
    payload: record,
  });
  report.acceptance.evidence.push(evidence.id);
  return evidence;
};

const collectShaEvidence = (value) => {
  const result = {};
  walkJson(value, (item) => {
    if (!isObject(item)) return;
    for (const [key, entry] of Object.entries(item)) {
      if (
        typeof entry === 'string'
        && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(entry)
        && /(?:code|control|tree|branch|commit).*sha|sha.*(?:code|control|tree|branch|commit)/i.test(key)
      ) {
        result[key] = entry;
      }
    }
  });
  return result;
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
  runState.runId = runId;
  runState.status = 'accepted';
  runState.startedAt = new Date().toISOString();
  runState.returnTo = spec.constraints.returnTo;
  runState.resultView = {
    mode: spec.constraints.returnTo,
    runId,
    inboxRecipient: INITIATOR_BROKERS[spec.initiator],
    localRecord: path.join('.relay', 'collab', runId),
  };

  await sendAssignments(context, report, spec, runId);
  if (spec.dialogueDirections.length > 0) {
    await runDialogueDirections(context, report, context.specs, spec.runKey, runId);
  }

  const planRequest = {
    action: 'plan',
    runId,
    expectedPlanRevision: 0,
    participants: spec.constraints.participants,
    nodes: spec.nodes,
    requestId: `${spec.runKey.toLowerCase()}-plan-${randomUUID()}`,
  };
  let cancelPlanSettled = false;
  let cancelPlanResult = null;
  const planPromise = callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: planRequest,
    timeoutMs: context.args.planTimeoutMs,
  });
  const monitored = await monitorRun(context, report, spec, runId, planPromise);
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
  if (run.status !== 'completed') {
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
  if (run.status === 'completed') {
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
  report.permissions.probe.runId = runId;
  await sendAssignments(context, report, spec, runId);
  let planSettled = false;
  let planResult = null;
  const planPromise = callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants: spec.constraints.participants,
      nodes: spec.nodes,
      requestId: `p1-plan-${randomUUID()}`,
    },
    timeoutMs: context.args.planTimeoutMs,
  }).then((value) => {
    planSettled = true;
    planResult = value;
    return value;
  }, () => {
    planSettled = true;
    planResult = { receipt: null };
    return planResult;
  });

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
    const allowObserved = ['codex', 'kimi', 'claude'].every((harness) => (
      report.permissions.allow.some((item) => (
        item.status === 'completed'
        && item.adapterId === PARTICIPANTS[harness].adapterId
      ))
    ));
    const denyObserved = ['codex', 'kimi', 'claude'].every((harness) => (
      report.permissions.deny.some((item) => (
        item.status === 'completed'
        && item.adapterId === PARTICIPANTS[harness].adapterId
      ))
    ));
    const planFailedWithoutTurns = (
      planSettled
      && (
        !planResult?.receipt
        || ['rejected', 'unavailable'].includes(planResult?.receipt?.status)
      )
      && !(latestRun?.turns || []).some((turn) => (
        ['active', 'waiting', 'permission_required'].includes(turn.status)
      ))
    );
    if (
      (allowObserved && denyObserved)
      || planFailedWithoutTurns
      || (
        planSettled
        && latestRun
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
  await planPromise.catch(() => null);
  const finalStatus = await callStatus(
    context,
    report,
    INITIATOR_BROKERS[spec.initiator],
    runId,
  );
  latestReceipt = finalStatus.receipt || latestReceipt;
  latestRun = findRunObject(latestReceipt) || latestRun;
  const snapshot = latestRun ? derivedRunSnapshot(latestRun) : null;
  const evidence = await writeEvidence(context, report, {
    id: 'p1-permission-probe',
    kind: 'permission-probe',
    runKey: 'P1',
    payload: {
      run: snapshot,
      allowObserved: ['codex', 'kimi', 'claude'].every((harness) => (
        report.permissions.allow.some((item) => (
          item.status === 'completed'
          && item.adapterId === PARTICIPANTS[harness].adapterId
        ))
      )),
      denyObserved: ['codex', 'kimi', 'claude'].every((harness) => (
        report.permissions.deny.some((item) => (
          item.status === 'completed'
          && item.adapterId === PARTICIPANTS[harness].adapterId
        ))
      )),
    },
  });
  report.permissions.probe.evidence.push(evidence.id);
  report.permissions.evidence.push(evidence.id);
  report.permissions.probe.status = (['codex', 'kimi', 'claude'].every((harness) => (
    report.permissions.allow.some((item) => (
      item.status === 'completed'
      && item.adapterId === PARTICIPANTS[harness].adapterId
    ))
    && report.permissions.deny.some((item) => (
      item.status === 'completed'
      && item.adapterId === PARTICIPANTS[harness].adapterId
    ))
  ))) ? 'verified' : 'unverified';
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
  report.cancel.runId = runId;
  await sendMessage(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    runId,
    to: PARTICIPANTS.codex.participantId,
    body: [
      'This is the Relay cancellation acceptance probe.',
      'Do not write files. Continue a bounded read-only analysis until stopped.',
      'Return outcome=propose only if the cancellation does not arrive.',
    ].join('\n'),
    requestId: `c1-assignment-${randomUUID()}`,
  });
  const planPromise = callCollab(context, report, {
    brokerId: INITIATOR_BROKERS[spec.initiator],
    request: {
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants: spec.constraints.participants,
      nodes: spec.nodes,
      requestId: `c1-plan-${randomUUID()}`,
    },
    timeoutMs: context.args.planTimeoutMs,
  }).then((value) => {
    cancelPlanSettled = true;
    cancelPlanResult = value;
    return value;
  }, () => {
    cancelPlanSettled = true;
    cancelPlanResult = { receipt: null };
    return cancelPlanResult;
  });

  const deadline = Date.now() + context.args.cancelTimeoutMs;
  let sawActiveTurn = false;
  while (Date.now() < deadline && !sawActiveTurn) {
    const status = await callStatus(
      context,
      report,
      INITIATOR_BROKERS[spec.initiator],
      runId,
    );
    const run = findRunObject(status.receipt);
    sawActiveTurn = (run?.turns || []).some((turn) => turn.status === 'active');
    if (run) await handleApprovals(context, report, run, 'C1');
    if (
      !sawActiveTurn
      && cancelPlanSettled
      && (
        !cancelPlanResult?.receipt
        || ['rejected', 'unavailable'].includes(cancelPlanResult?.receipt?.status)
      )
    ) break;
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
  await planPromise.catch(() => null);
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
  const terminatedTurns = (snapshot?.turns || []).filter((turn) => (
    ['cancelled', 'terminated', 'failed'].includes(turn.status)
  ));
  report.cancel.terminalObserved = ['cancelled', 'failed'].includes(run?.status);
  report.cancel.status = (
    cancelled.receipt?.status === 'completed'
    && sawActiveTurn
    && report.cancel.terminalObserved
    && terminatedTurns.length > 0
  ) ? 'verified' : 'failed';
  report.cancel.terminationEvidence = terminatedTurns.map((turn) => ({
    turnId: turn.turnId,
    status: turn.status,
    finishedAt: turn.finishedAt,
  }));
  if (report.cancel.status !== 'verified') {
    addBlocker(report, {
      category: 'cancel',
      code: 'cancel_termination_unverified',
      runKey: 'C1',
      message: `sawActiveTurn=${sawActiveTurn}; cancelStatus=${cancelled.receipt?.status || 'unavailable'}; runStatus=${run?.status || 'unknown'}`,
    });
  }
};

const verifyLateResultRejection = async (context, report, specs) => {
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
  const turn = (e2.turns || []).find((item) => (
    ['codex-participant', 'claude-participant'].includes(item.participantId)
    && item.status === 'completed'
  ));
  if (!turn) {
    addBlocker(report, {
      category: 'late-result',
      code: 'completed_worker_turn_missing',
      runKey: 'E2',
      message: 'no completed worker turn was available for a stale-report probe',
    });
    return;
  }
  const brokerId = brokerForRecipient(turn.participantId);
  const late = await callCollab(context, report, {
    brokerId,
    request: {
      action: 'report',
      runId: e2.runId,
      nodeId: turn.nodeId,
      attempt: turn.attempt,
      turnId: turn.turnId,
      outcome: 'propose',
      requestId: `e2-late-result-${randomUUID()}`,
    },
  });
  const rejected = late.receipt?.status === 'rejected'
    && late.receipt?.code === 'stale_turn';
  report.runs.E2.lateResult = {
    rejected,
    status: late.receipt?.status || 'unavailable',
    code: late.receipt?.code || null,
    nodeId: turn.nodeId,
    turnId: turn.turnId,
    attempt: turn.attempt,
  };
  const evidence = await writeEvidence(context, report, {
    id: 'e2-late-result',
    kind: 'late-result',
    runKey: 'E2',
    payload: {
      rejected,
      status: late.receipt?.status || 'unavailable',
      code: late.receipt?.code || null,
      nodeId: turn.nodeId,
      turnId: turn.turnId,
      attempt: turn.attempt,
    },
  });
  pushUnique(report.runs.E2.evidence, evidence.id);
  if (!rejected) {
    addBlocker(report, {
      category: 'late-result',
      code: 'late_result_not_rejected',
      runKey: 'E2',
      message: `late report returned ${late.receipt?.status || 'unavailable'}/${late.receipt?.code || 'no-code'}`,
    });
  }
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

const finalizeAcceptance = async (report) => {
  const offlineAccepted = report.acceptance.offlineGateAccepted === true;
  setCriterion(
    report,
    'offlineGate',
    offlineAccepted ? 'verified' : 'unverified',
    offlineAccepted ? ['smoke-collab:P1-P7'] : [],
  );

  for (const runKey of ['E1', 'E2', 'E3']) {
    setCriterion(
      report,
      runKey,
      report.runs[runKey].status === 'completed' ? 'verified' : 'blocked',
      report.runs[runKey].evidence,
    );
  }

  const dispatchVerified = report.dispatchEdges.length === 6
    && report.dispatchEdges.every((edge) => edge.status === 'accepted');
  setCriterion(
    report,
    'dispatchEdges',
    dispatchVerified ? 'verified' : 'blocked',
    report.dispatchEdges.flatMap((edge) => edge.evidence),
  );

  const dialogueVerified = report.dialogueDirections.length === 6
    && report.dialogueDirections.every((direction) => direction.status === 'delivered');
  setCriterion(
    report,
    'dialogueDirections',
    dialogueVerified ? 'verified' : 'blocked',
    report.dialogueDirections.flatMap((direction) => direction.evidence),
  );

  const e1Intervals = (report.runs.E1.latestSnapshot?.turns || [])
    .filter((turn) => (
      turn.startedAt
      && turn.finishedAt
      && turn.status === 'completed'
    ))
    .map((turn) => ({
      turnId: turn.turnId,
      participantId: turn.participantId,
      startedAt: turn.startedAt,
      finishedAt: turn.finishedAt,
    }));
  report.parallelism.intervals = e1Intervals;
  report.parallelism.observedMaximum = maximumOverlap(e1Intervals);
  report.parallelism.status = report.parallelism.observedMaximum >= 3
    ? 'verified'
    : 'unverified';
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

  for (const runKey of ['E1', 'E3']) {
    const confirmation = report.acceptance.initiatorConfirmations.find((item) => (
      item.runKey === runKey && item.status === 'completed'
    ));
    const shas = collectShaEvidence(confirmation?.finalize || {});
    report.artifacts.pairedShas[runKey] = Object.keys(shas).length > 0 ? shas : null;
  }
  const pairedShaVerified = ['E1', 'E3'].every((runKey) => (
    report.artifacts.pairedShas[runKey]
    && Object.keys(report.artifacts.pairedShas[runKey]).length >= 2
    && report.runs[runKey].taskCompleted === true
  ));
  setCriterion(
    report,
    'worktreePairedSha',
    pairedShaVerified ? 'verified' : 'unverified',
    report.acceptance.evidence,
  );

  const resultConfirmation = report.acceptance.initiatorConfirmations.find((item) => (
    item.runKey === 'E2' && item.status === 'completed'
  ));
  const resultCandidate = report.artifacts.integrationArtifacts.find((item) => (
    item.runKey === 'E2' && item.source === 'integration_result'
  ));
  if (resultConfirmation && resultCandidate) {
    report.artifacts.resultMaintenanceSummary = {
      finalizeId:
        resultConfirmation.finalize?.finalizeId
        || resultConfirmation.finalize?.details?.finalizeId
        || null,
      mode: 'result',
      treeSha: resultCandidate.treeSha || null,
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
      ? 'verified'
      : 'unverified',
    report.artifacts.resultMaintenanceSummary?.evidence || [],
  );

  const resultConsumptionVerified = ['E1', 'E2', 'E3'].every((runKey) => (
    (report.runs[runKey].initiatorInbox?.resultMessageCount || 0) > 0
  )) && (report.runs.E2.initiatorInbox?.resultMessageCount || 0) >= 2;
  setCriterion(
    report,
    'initiatorResultConsumption',
    resultConsumptionVerified ? 'verified' : 'unverified',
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

  report.acceptance.passed = Object.values(report.acceptance.required)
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
  report.status = report.acceptance.passed ? 'passed' : 'failed';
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
    safety: {
      usesPublicRelayCollabEntry: true,
      importsAdapterModules: false,
      importsCoordinatorOnlyForShutdown: true,
      secretsRead: false,
      providerCredentialsPersisted: false,
      rawTranscriptCopiedToReport: false,
    },
  };
};

const runChildForSelfTest = (args, timeoutMs = 10_000) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [SELF, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      RELAY_COLLAB_OFFLINE_ACCEPTED: '',
    },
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
  assert.equal(specs.E1.nodes.filter((item) => item.dependsOn.length === 0).length, 3);
  assert.equal(parseBooleanFlag('1'), true);
  assert.equal(parseBooleanFlag('0'), false);
  assert.match(sanitizeString('Authorization: Bearer abc.def token=sk-secret-value'), /\[redacted\]/);

  const missing = await inspectRequiredFiles('/path/that/does/not/exist');
  assert.deepEqual(missing, [...REQUIRED_SOURCE_FILES]);

  const planned = await runChildForSelfTest(['--plan']);
  assert.equal(planned.code, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.providerRunsStarted, false);
  assert.deepEqual(Object.keys(plan.runs), ['E1', 'E2', 'E3', 'P1', 'C1']);
  assert.deepEqual(plan.requiredReportKeys, [...REQUIRED_REPORT_KEYS]);
  assert.equal(plan.safety.importsAdapterModules, false);
  assert.equal(plan.safety.importsCoordinatorOnlyForShutdown, true);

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

  const help = await runChildForSelfTest(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--real/);
  assert.match(help.stdout, /starts no provider/);

  const invalidReal = await runChildForSelfTest(['--real']);
  assert.equal(invalidReal.code, 2);
  assert.match(invalidReal.stderr, /requires --acceptance-root/);

  console.log(JSON.stringify({
    status: 'passed',
    providerRunsStarted: false,
    reportKeys: REQUIRED_REPORT_KEYS.length,
    planRuns: Object.keys(plan.runs),
    missingFileFailClosed: missing.length,
  }, null, 2));
};

const realAcceptance = async (args, reportPath) => {
  const report = createReport({
    models: args.models,
    offlineAccepted: parseBooleanFlag(process.env.RELAY_COLLAB_OFFLINE_ACCEPTED),
  });
  let context = null;
  try {
    const missing = await inspectRequiredFiles(ROOT);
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
      report.status = 'failed';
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

    const home = os.homedir();
    context = {
      args,
      ...paths,
      specs: buildRunSpecs(args.models),
      binaries: {
        codex: await resolveBinary(
          process.env.RELAY_CODEX_BIN,
          'codex',
          [
            '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          ],
        ),
        kimi: await resolveBinary(
          process.env.RELAY_KIMI_BIN,
          'kimi',
          [
            path.join(home, '.kimi-code', 'bin', 'kimi'),
            path.join(home, '.local', 'bin', 'kimi'),
          ],
        ),
        claude: await resolveBinary(
          process.env.RELAY_CLAUDE_BIN,
          'claude',
          [
            path.join(home, '.local', 'bin', 'claude'),
          ],
        ),
      },
    };
    report.acceptanceRoot = paths.acceptanceRoot;
    report.sessionRoot = paths.sessionRoot;

    prepareDispatchEdges(report, context.specs);
    prepareDialogueDirections(report, context.specs);
    await prepareFixture(context, report, context.specs);
    await installHostConfig(context);
    const offlineReady = await verifyOfflineGate(context, report);
    if (!offlineReady) {
      report.status = 'failed';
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
    if (e2) await verifyLateResultRejection(context, report, context.specs);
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
    console.error(error.message);
    console.error('Run node scripts/e2e-collab.mjs --help for usage.');
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }
  if (args.selfTest) {
    if (args.real || args.acceptanceRoot || args.report) {
      console.error('--self-test cannot be combined with --real, --acceptance-root, or --report');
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
  if (!args.acceptanceRoot || !args.report) {
    console.error('--real requires --acceptance-root and --report');
    process.exitCode = 2;
    return;
  }
  args.sourceRoots = await discoverSourceRoots();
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

await main();
