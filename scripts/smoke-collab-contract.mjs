#!/usr/bin/env node
// P1 contract smoke: public tool compatibility, strict action validation,
// trusted identity boundaries, collaboration graph checks, and replayable data.
import { legacyToolsFor } from './fixtures/collab/legacy-tools.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TOOLS, dispatch } from '../src/contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_RECEIPTS_PATH = path.join(ROOT, 'scripts', 'fixtures', 'collab', 'legacy-receipts-v1.json');
const COLLAB_MODULE = new URL('../src/engines/collab/contract.mjs', import.meta.url);

const loadCollab = () => import(COLLAB_MODULE);

const canonicalForTest = (value) => {
  if (Array.isArray(value)) return value.map(canonicalForTest);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalForTest(value[key])]),
  );
};

const digestForTest = (value) =>
  `sha256:${createHash('sha256').update(JSON.stringify(canonicalForTest(value))).digest('hex')}`;

const FULL_ADAPTER_OPERATIONS = [
  'probe',
  'openSession',
  'resumeSession',
  'startTurn',
  'readEvents',
  'respondPermission',
  'cancelTurn',
  'closeSession',
];

const duties = () => ({
  version: 1,
  allowedModes: ['worktree', 'result'],
  participants: [
    {
      participantId: 'codex-backend',
      adapterId: 'codex',
      name: 'worker',
      role: 'backend',
      writeScope: ['src/backend/**'],
    },
    {
      participantId: 'kimi-frontend',
      adapterId: 'kimi-code',
      name: 'worker',
      role: 'frontend',
      writeScope: ['src/frontend/**'],
    },
    {
      participantId: 'claude-audit',
      adapterId: 'claude-code',
      name: 'reviewer',
      role: 'plan-audit-verify-review',
      writeScope: [],
    },
  ],
  dependencies: [
    { before: 'claude-audit', after: 'codex-backend' },
    { before: 'claude-audit', after: 'kimi-frontend' },
  ],
});

const planArgs = ({
  roleOverride = false,
  cycle = false,
  extra = false,
  writeOutOfScope = false,
  missingUserOrder = false,
} = {}) => ({
  root: '/tmp/relay-collab-fixture',
  action: 'plan',
  runId: 'run-1',
  expectedPlanRevision: 0,
  participants: [
    {
      participantId: 'codex-backend',
      adapterId: 'codex',
      name: 'worker',
      role: 'backend',
      writeScope: ['src/backend/**'],
    },
    {
      participantId: 'kimi-frontend',
      adapterId: 'kimi-code',
      name: 'worker',
      role: roleOverride ? 'backend' : 'frontend',
      writeScope: ['src/frontend/**'],
    },
    {
      participantId: 'claude-audit',
      adapterId: 'claude-code',
      name: 'reviewer',
      role: 'plan-audit-verify-review',
      writeScope: [],
    },
  ],
  nodes: [
    {
      nodeId: 'plan-audit',
      participantId: 'claude-audit',
      role: 'plan-audit-verify-review',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: [],
      inputRefs: [],
      writeScope: [],
    },
    {
      nodeId: 'backend-build',
      participantId: 'codex-backend',
      role: 'backend',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: cycle ? ['frontend-build'] : missingUserOrder ? [] : ['plan-audit'],
      inputRefs: missingUserOrder ? [] : ['plan-audit'],
      writeScope: ['src/backend/**'],
    },
    {
      nodeId: 'frontend-build',
      participantId: 'kimi-frontend',
      role: 'frontend',
      nodeRevision: 1,
      grantVersion: 1,
      dependsOn: cycle ? ['backend-build'] : ['plan-audit'],
      inputRefs: ['plan-audit'],
      writeScope: writeOutOfScope ? ['src/backend/**'] : ['src/frontend/**'],
    },
  ],
  requestId: 'request-plan-1',
  ...(extra ? { authority: 'model-self-declared' } : {}),
});

const runContext = () => ({
  trustedChannel: true,
  identity: {
    kind: 'initiator',
    id: 'initiator-1',
    authenticated: true,
  },
  run: {
    runId: 'run-1',
    mode: 'worktree',
    controlRoot: '/tmp/relay-collab-fixture',
    initiatorId: 'initiator-1',
    planRevision: 0,
    currentCandidateId: 'candidate-1',
    constraints: duties(),
    candidates: [
      {
        candidateId: 'candidate-1',
        evidenceDigest: 'sha256:new-candidate',
        status: 'frozen',
      },
    ],
    turns: {
      'turn-current': {
        turnId: 'turn-current',
        nodeId: 'backend-build',
        attempt: 2,
        participantId: 'codex-backend',
        status: 'active',
      },
    },
  },
});

const userContext = (capabilities = {}) => ({
  trustedChannel: true,
  identity: {
    kind: 'user',
    id: 'user-1',
    authenticated: true,
  },
  capabilities,
});

const startRequest = () => ({
  root: '/tmp/relay-collab-fixture',
  action: 'start',
  mode: 'result',
  constraints: duties(),
  requestId: 'request-start-grant',
});

const startGrantContext = ({
  initiatorId = 'initiator-1',
  controlRoot = '/tmp/relay-collab-fixture',
  constraints = duties(),
  expiresAt = 1_900_000_100_000,
  generation = 7,
  now = 1_900_000_000_000,
} = {}) => ({
  trustedChannel: true,
  now,
  identity: {
    kind: 'initiator',
    id: initiatorId,
    authenticated: true,
  },
  startGrant: {
    userId: 'user-1',
    initiatorId,
    controlRoot,
    constraintsDigest: digestForTest(constraints),
    constraints,
    expiresAt,
    generation,
  },
});

const withNodeWriteScope = (scope, allowedScope = 'src/backend/**') => {
  const args = planArgs();
  const context = runContext();
  args.nodes[1].writeScope = [scope];
  context.run.constraints.participants[0].writeScope = [allowedScope];
  return { args, context };
};

const parseToolReceipt = (result) => {
  const text = result?.content?.map((item) => item.text || '').join('\n') || '';
  return JSON.parse(text);
};

const assertRejected = (receipt, code) => {
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.status, 'rejected');
  assert.equal(receipt.code, code);
  assert.equal(receipt.error?.code, code);
};

const receiptText = (result) =>
  (result?.content || []).map((item) => item.text || '').join('\n');

const realpathIfPresent = (target) => {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
};

const jsonStringContents = (value) => JSON.stringify(String(value)).slice(1, -1);

const normalizeLegacyReceipt = (result, { root, executionRoot }) => {
  const replacements = [
    [executionRoot, '<EXECUTION_ROOT>'],
    [realpathIfPresent(executionRoot), '<EXECUTION_ROOT>'],
    [root, '<ROOT>'],
    [realpathIfPresent(root), '<ROOT>'],
  ].filter(([actual]) => actual)
    .flatMap(([actual, marker]) => [[actual, marker], [jsonStringContents(actual), marker]])
    .sort((left, right) => right[0].length - left[0].length);
  let normalizedText = receiptText(result);
  const seen = new Set();
  for (const [actual, marker] of replacements) {
    if (!actual || seen.has(actual)) continue;
    seen.add(actual);
    normalizedText = normalizedText.split(actual).join(marker);
  }
  return {
    isError: result?.isError === true,
    text: normalizedText,
  };
};

const normalizeSuccessfulClaim = (result, paths) => {
  const normalized = normalizeLegacyReceipt(result, paths);
  return {
    ...normalized,
    text: normalized.text
      .replace(/(认领: [^\n]+ @ )\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, '$1<TIMESTAMP>')
      .replace(/(baseSha: )[0-9a-f]{40}/, '$1<SHA>'),
  };
};

const normalizeLegacyRescueShow = (result, paths, rescueId) => {
  const normalized = normalizeLegacyReceipt(result, paths);
  return {
    ...normalized,
    text: normalized.text
      .split(rescueId).join('<RESCUE_ID>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<TIMESTAMP>')
      .replace(/(transcript\.json\()\d+( 字节)/g, '$1<BYTES>$2')
      .replace(/sha256 [0-9a-f]{12}…/g, 'sha256 <SHA256>'),
  };
};

const copyLegacyRescueFixture = (sourceRoot, targetRoot, replacementRoot) => {
  // <<ROOT>> sits inside JSON strings, so Windows path separators must be JSON-escaped.
  const jsonReplacementRoot = jsonStringContents(replacementRoot);
  const walk = (relativePath = '') => {
    const source = path.join(sourceRoot, relativePath);
    const target = path.join(targetRoot, relativePath);
    if (statSync(source).isDirectory()) {
      mkdirSync(target, { recursive: true });
      for (const entry of readdirSync(source)) walk(path.join(relativePath, entry));
      return;
    }
    const text = readFileSync(source, 'utf8').split('<<ROOT>>').join(jsonReplacementRoot);
    writeFileSync(target, text);
  };
  walk();
};

const collectLegacyReceiptCases = async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-legacy-receipts-'));
  const rescueRepo = mkdtempSync(path.join(tmpdir(), 'relay-legacy-rescue-repo-'));
  const rescueHome = mkdtempSync(path.join(tmpdir(), 'relay-legacy-rescue-home-'));
  const executionRoot = path.join(root, '.relay', 'worktrees', 'T900');
  const normalized = (result) => normalizeLegacyReceipt(result, { root, executionRoot });
  try {
    const initialized = await dispatch('relay_init', {
      root,
      name: 'legacy-receipts',
      preset: 'node',
    });
    assert.ok(!initialized.isError, receiptText(initialized));

    const cases = {
      relay_rules: normalized(await dispatch('relay_rules', {})),
      claim_parameter_error: normalized(
        await dispatch('relay_claim', { root, task: 'T002', model: '' }),
      ),
      claim_unknown_task: normalized(
        await dispatch('relay_claim', { root, task: 'T999', model: 'legacy-model' }),
      ),
      rescue_missing_card: normalized(
        await dispatch('relay_rescue', { root, action: 'show', id: 'rs-missing' }),
      ),
    };

    const rescueInitialized = await dispatch('relay_init', {
      root: rescueRepo,
      name: 'legacy-rescue-receipt',
      preset: 'node',
    });
    assert.ok(!rescueInitialized.isError, receiptText(rescueInitialized));
    const rescueHomeCc = path.join(rescueHome, 'cc');
    copyLegacyRescueFixture(
      path.join(ROOT, 'scripts', 'fixtures', 'rescue', 'claude'),
      rescueHomeCc,
      rescueRepo,
    );
    const rescueManifestPath = path.join(rescueRepo, '.relay', 'manifest.json');
    const rescueManifest = JSON.parse(readFileSync(rescueManifestPath, 'utf8'));
    rescueManifest.rescue = {
      ...(rescueManifest.rescue || {}),
      sources: [{ profile: 'legacy-jsonl', root: path.join(rescueHomeCc, 'projects') }],
      profiles: [
        {
          id: 'legacy-jsonl',
          title: 'legacy jsonl transcripts',
          kind: 'jsonl-message',
          filePattern: '^agent-(.+)\\.jsonl$',
        },
      ],
      maxAgeDays: 365,
    };
    writeFileSync(rescueManifestPath, `${JSON.stringify(rescueManifest, null, 2)}\n`);

    const rescued = await dispatch('relay_rescue', {
      root: rescueRepo,
      action: 'capture',
      id: 'claude-ok',
      confirm: true,
    });
    assert.ok(!rescued.isError, receiptText(rescued));
    const rescueRoot = path.join(rescueRepo, '.relay', 'rescue');
    const rescueId = readdirSync(rescueRoot)
      .filter((entry) => !entry.startsWith('.'))
      .sort()[0];
    const rescueDir = path.join(rescueRoot, rescueId);
    const rescueStatePath = path.join(rescueDir, 'state.json');
    const rescueState = JSON.parse(readFileSync(rescueStatePath, 'utf8'));
    rescueState.version = 1;
    delete rescueState.profile;
    delete rescueState.transcriptless;
    delete rescueState.cardFile;
    delete rescueState.cardSha256;
    delete rescueState.export;
    rescueState.harness = 'claude';
    writeFileSync(rescueStatePath, `${JSON.stringify(rescueState, null, 2)}\n`);
    rmSync(path.join(rescueDir, 'card.json'), { force: true });
    cases.rescue_legacy_card_show = normalizeLegacyRescueShow(
      await dispatch('relay_rescue', { root: rescueRepo, id: rescueId }),
      { root: rescueRepo, executionRoot: rescueDir },
      rescueId,
    );

    const tasksPath = path.join(root, 'TASKS.md');
    const tasks = readFileSync(tasksPath, 'utf8').replace(/\r?\n/g, '\r\n').replace(
      /^(## 待办)(\r?\n)/m,
      (_, heading, eol) => [heading, '- [ ] T900 Legacy acceptance failure', '  验收: npm test', ''].join(eol),
    );
    writeFileSync(tasksPath, tasks);

    const claimed = await dispatch('relay_claim', {
      root,
      task: 'T900',
      model: 'legacy-model',
    });
    assert.ok(!claimed.isError, receiptText(claimed));
    cases.claim_success = normalizeSuccessfulClaim(claimed, { root, executionRoot });

    writeFileSync(
      path.join(executionRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'legacy-acceptance-failure',
          private: true,
          scripts: { test: 'node -e "process.exit(1)"' },
        },
        null,
        2,
      )}\n`,
    );
    cases.session_end_acceptance_failure = normalized(
      await dispatch('relay_session_end', {
        root: executionRoot,
        model: 'legacy-model',
        summary: 'legacy acceptance failure baseline',
        done_task: 'T900',
      }),
    );
    return cases;
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(rescueRepo, { recursive: true, force: true });
    rmSync(rescueHome, { recursive: true, force: true });
  }
};

test('legacy_15_tools_unchanged_and_total_16', async () => {
  const baseline = legacyToolsFor(TOOLS);
  const baselineNames = baseline.map((tool) => tool.name);
  const currentByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

  assert.equal(baseline.length, 15);
  assert.equal(TOOLS.length, 16);
  assert.deepEqual(TOOLS.slice(0, 15).map((tool) => tool.name), baselineNames);
  for (const legacy of baseline) {
    assert.deepEqual(currentByName.get(legacy.name), legacy, `${legacy.name} schema changed`);
  }
  assert.deepEqual(
    TOOLS.map((tool) => tool.name),
    [...baselineNames, 'relay_collab'],
  );

  // Exercise both branches even when only one interface is installed.
  const original = legacyToolsFor([]);
  const extended = structuredClone(original);
  const entry = extended.find(tool => tool.name === 'relay_session_start');
  entry.description += ' Use readOnly=true for review without cleanup or lease updates.';
  entry.inputSchema.properties.readOnly = { type: 'boolean' };
  assert.deepEqual(legacyToolsFor(extended), extended);
  entry.inputSchema.properties.readOnly.type = 'string';
  assert.notDeepEqual(legacyToolsFor(extended), extended);

  const legacyReceipt = await dispatch('relay_rules', {});
  assert.equal(legacyReceipt.isError, undefined);
  assert.match(legacyReceipt.content[0].text, /R1/);

  const payload = JSON.stringify({ tools: TOOLS });
  let ascii = 0;
  let nonAscii = 0;
  for (const char of payload) {
    if (char.codePointAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  assert.ok(Math.ceil(ascii / 4 + nonAscii * 2) <= 4096, 'tools/list exceeds ~4096 tokens');
});

test('legacy_rescue_fixture_keeps_windows_paths_as_json_strings', () => {
  const targetRoot = mkdtempSync(path.join(tmpdir(), 'relay-legacy-rescue-path-'));
  const windowsRoot = String.raw`C:\ci\relay-mcp`;
  try {
    copyLegacyRescueFixture(
      path.join(ROOT, 'scripts', 'fixtures', 'rescue', 'claude'),
      targetRoot,
      windowsRoot,
    );
    const transcriptPath = path.join(
      targetRoot,
      'projects',
      '-repo',
      'sess-fixture-b',
      'subagents',
      'agent-claude-ok.jsonl',
    );
    const firstRecord = JSON.parse(readFileSync(transcriptPath, 'utf8').split('\n')[0]);
    assert.equal(firstRecord.cwd, windowsRoot);
    const executionRoot = `${windowsRoot}\\.relay\\worktrees\\T900`;
    const receipt = { content: [{ text: `- controlRoot: ${windowsRoot}\n${JSON.stringify({ root: executionRoot })}` }] };
    assert.equal(normalizeLegacyReceipt(receipt, { root: windowsRoot, executionRoot }).text,
      '- controlRoot: <ROOT>\n{"root":"<EXECUTION_ROOT>"}');
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test('legacy_representative_receipts_match_c7db361_baseline', async () => {
  const baseline = JSON.parse(readFileSync(LEGACY_RECEIPTS_PATH, 'utf8'));
  assert.equal(baseline.sourceCommit, 'c7db361');
  assert.deepEqual(await collectLegacyReceiptCases(), baseline.cases);
});

test('all_collab_actions_have_one_normalized_shape', async () => {
  const { COLLAB_ACTIONS, normalizeCollabRequest } = await loadCollab();
  const participant = {
    participantId: 'fixture-participant',
    adapterId: 'fixture-adapter',
    role: 'fixture-role',
  };
  const node = {
    nodeId: 'fixture-node',
    participantId: 'fixture-participant',
    role: 'fixture-role',
    nodeRevision: 1,
    grantVersion: 1,
    dependsOn: [],
    inputRefs: [],
    writeScope: [],
  };
  const inputs = {
    start: {
      mode: 'result',
      requestId: 'request-start',
      constraints: { version: 1, participants: [participant] },
    },
    plan: {
      runId: 'run-1',
      expectedPlanRevision: 0,
      participants: [participant],
      nodes: [node],
      requestId: 'request-plan',
    },
    status: { runId: 'run-1' },
    send: {
      runId: 'run-1',
      to: 'fixture-participant',
      body: 'fixture body',
      requestId: 'request-send',
    },
    inbox: { runId: 'run-1', recipient: 'fixture-participant' },
    report: {
      runId: 'run-1',
      nodeId: 'fixture-node',
      attempt: 1,
      turnId: 'turn-1',
      outcome: 'wait',
      requestId: 'request-report',
    },
    confirm: {
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:fixture',
      decision: 'accept',
      requestId: 'request-confirm',
    },
    authorize: {
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize',
    },
    resume: { runId: 'run-1', nodeId: 'fixture-node', requestId: 'request-resume' },
    cancel: { runId: 'run-1', requestId: 'request-cancel' },
  };

  assert.deepEqual(Object.keys(inputs), [...COLLAB_ACTIONS]);
  for (const action of COLLAB_ACTIONS) {
    const normalized = normalizeCollabRequest({ root: '/tmp/relay-collab-fixture', action, ...inputs[action] });
    assert.equal(normalized.ok, true, normalized.receipt?.error?.message);
    assert.equal(normalized.request.action, action);
  }
});

test('send_preserves_message_body_bytes', async () => {
  const { normalizeCollabRequest } = await loadCollab();
  const body = '  first line\n\tsecond line  \n';
  const normalized = normalizeCollabRequest({
    root: '/tmp/relay-collab-fixture',
    action: 'send',
    runId: 'run-1',
    to: 'fixture-participant',
    body,
    requestId: 'request-send-whitespace',
  });

  assert.equal(normalized.ok, true, normalized.receipt?.error?.message);
  assert.equal(normalized.request.body, body);
});

test('plan_rejects_role_override', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ roleOverride: true }), runContext());

  assertRejected(receipt, 'user_constraint_violation');
  assert.match(receipt.error.message, /role|role/i);
});

test('the initiator can assign a role to an allowed harness when the user left the role open', async () => {
  const { validateCollabRequest } = await loadCollab();
  const context = runContext();
  context.run.constraints = {
    version: 1,
    participants: [],
    allowedParticipants: [
      { participantId: 'kimi-frontend', adapterId: 'kimi-code', writeScope: ['src/frontend/**'] },
      { participantId: 'claude-audit', adapterId: 'claude-code' },
    ],
  };
  const args = planArgs();
  args.participants = [args.participants[1]];
  args.nodes = [{ ...args.nodes[2], dependsOn: [], inputRefs: [] }];
  assert.equal(validateCollabRequest(args, context).status, 'validated');

  const switched = structuredClone(args);
  switched.participants[0].adapterId = 'claude-code';
  assertRejected(validateCollabRequest(switched, context), 'user_constraint_violation');

  const foreignSession = structuredClone(args);
  foreignSession.participants[0].sessionRef = 'unapproved-native-session';
  assertRejected(validateCollabRequest(foreignSession, context), 'user_constraint_violation');
});

test('plan_rejects_cycles', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ cycle: true }), runContext());

  assertRejected(receipt, 'graph_cycle');
});

test('plan_rejects_cycles_formed_by_input_refs', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = planArgs();
  args.nodes.find((node) => node.nodeId === 'backend-build').inputRefs = [
    'plan-audit',
    'frontend-build',
  ];
  args.nodes.find((node) => node.nodeId === 'frontend-build').inputRefs = [
    'plan-audit',
    'backend-build',
  ];

  assertRejected(validateCollabRequest(args, runContext()), 'graph_cycle');
});

test('report_rejects_stale_turn', async () => {
  const { validateCollabRequest } = await loadCollab();
  const context = runContext();
  context.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const receipt = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'report',
      runId: 'run-1',
      nodeId: 'backend-build',
      attempt: 1,
      turnId: 'turn-stale',
      outcome: 'propose',
      requestId: 'request-report-1',
    },
    context,
  );

  assertRejected(receipt, 'stale_turn');
});

test('confirm_rejects_changed_candidate', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:old-candidate',
      decision: 'accept',
      requestId: 'request-confirm-1',
    },
    runContext(),
  );

  assertRejected(receipt, 'candidate_changed');

  const participantContext = runContext();
  participantContext.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const participantConfirmation = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:new-candidate',
      decision: 'accept',
      requestId: 'request-confirm-participant',
    },
    participantContext,
  );
  assertRejected(participantConfirmation, 'unauthorized');

  const frozenCurrent = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:new-candidate',
      decision: 'accept',
      requestId: 'request-confirm-frozen',
    },
    runContext(),
  );
  assert.equal(frozenCurrent.status, 'validated');

  const draftContext = runContext();
  draftContext.run.candidates[0].status = 'draft';
  const draft = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:new-candidate',
      decision: 'accept',
      requestId: 'request-confirm-draft',
    },
    draftContext,
  );
  assertRejected(draft, 'candidate_not_frozen');

  const staleCurrentContext = runContext();
  staleCurrentContext.run.currentCandidateId = 'candidate-2';
  const staleCurrent = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'confirm',
      runId: 'run-1',
      candidateId: 'candidate-1',
      evidenceDigest: 'sha256:new-candidate',
      decision: 'accept',
      requestId: 'request-confirm-not-current',
    },
    staleCurrentContext,
  );
  assertRejected(staleCurrent, 'candidate_changed');
});

test('same_name_participants_are_distinct_and_legal_plan_replays', async () => {
  const { validateCollabRequest } = await loadCollab();
  const first = validateCollabRequest(planArgs(), runContext());
  const reordered = Object.fromEntries(Object.entries(planArgs()).reverse());
  const second = validateCollabRequest(reordered, runContext());

  assert.equal(first.schemaVersion, 1);
  assert.equal(first.status, 'validated');
  assert.equal(first.code, null);
  assert.equal(first.details.request.participants.length, 3);
  assert.equal(
    first.details.request.participants.filter((participant) => participant.name === 'worker').length,
    2,
  );
  assert.equal(first.details.request.participants[0].participantId, 'codex-backend');
  assert.equal(first.details.request.participants[1].participantId, 'kimi-frontend');
  assert.equal(first.details.request.nodes[0].nodeRevision, 1);
  assert.equal(first.details.request.nodes[0].grantVersion, 1);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify(second), JSON.stringify(first));
  assert.match(first.details.idempotencyKey, /^[a-f0-9]{64}$/);
});

test('plan_assigns_effective_revisions_when_versions_are_omitted', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = planArgs();
  for (const node of args.nodes) {
    delete node.nodeRevision;
    delete node.grantVersion;
  }

  const receipt = validateCollabRequest(args, runContext());
  assert.equal(receipt.status, 'validated', receipt.error?.message);
  assert.ok(
    receipt.details.request.nodes.every((node) => (
      node.nodeRevision === 1 && node.grantVersion === 1
    )),
  );
});

test('idempotency_key_excludes_request_payload', async () => {
  const { collabIdempotencyKey } = await loadCollab();
  const identity = {
    kind: 'initiator',
    id: 'fixture-initiator',
    authenticated: true,
  };
  const sendA = {
    action: 'send',
    runId: 'run-idempotency',
    to: 'worker-a',
    body: 'body-a',
    requestId: 'same-request-id',
  };
  const sendB = { ...sendA, body: 'body-b' };
  const sendKeyArgs = (request) => ({
    controlRoot: '/tmp/relay-collab-fixture',
    identity,
    request,
  });

  assert.equal(
    collabIdempotencyKey(sendKeyArgs(sendA)),
    collabIdempotencyKey(sendKeyArgs(sendB)),
  );
  assert.notEqual(
    collabIdempotencyKey(sendKeyArgs(sendA)),
    collabIdempotencyKey(sendKeyArgs({ ...sendA, runId: 'run-other' })),
  );
  assert.notEqual(
    collabIdempotencyKey(sendKeyArgs(sendA)),
    collabIdempotencyKey(sendKeyArgs({ ...sendA, requestId: 'other-request-id' })),
  );

  const startA = {
    action: 'start',
    mode: 'result',
    constraints: {
      version: 1,
      participants: [{
        participantId: 'worker-a',
        adapterId: 'synthetic',
        role: 'worker',
      }],
    },
    requestId: 'same-start-request-id',
  };
  const startB = {
    ...startA,
    constraints: {
      ...startA.constraints,
      acceptance: 'changed-but-valid',
    },
  };
  assert.equal(
    collabIdempotencyKey(sendKeyArgs(startA)),
    collabIdempotencyKey(sendKeyArgs(startB)),
  );
  assert.notEqual(
    collabIdempotencyKey(sendKeyArgs(startA)),
    collabIdempotencyKey(sendKeyArgs({ ...startA, mode: 'worktree', task: 'T900' })),
  );
});

test('request_digest_covers_canonical_payload_changes', async () => {
  const { collabRequestDigest } = await loadCollab();
  assert.equal(typeof collabRequestDigest, 'function');
  const first = {
    action: 'send',
    runId: 'run-idempotency',
    to: 'worker-a',
    body: 'body-a',
    requestId: 'same-request-id',
  };
  const reordered = {
    requestId: first.requestId,
    body: first.body,
    to: first.to,
    runId: first.runId,
    action: first.action,
  };
  const changed = { ...first, body: 'body-b' };

  assert.equal(collabRequestDigest(first), collabRequestDigest(reordered));
  assert.notEqual(collabRequestDigest(first), collabRequestDigest(changed));
});

test('only_trusted_user_can_write_user_constraints', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = {
    root: '/tmp/relay-collab-fixture',
    action: 'start',
    mode: 'worktree',
    task: 'T900',
    constraints: duties(),
    requestId: 'request-start-1',
  };
  const modelContext = runContext();
  const denied = validateCollabRequest(args, modelContext);
  const allowed = validateCollabRequest(args, userContext());

  assertRejected(denied, 'unauthorized');
  assert.equal(allowed.status, 'validated');
  assert.equal(allowed.code, null);

  const authorizeContext = {
    ...userContext(),
    run: runContext().run,
  };
  const approval = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'authorize',
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize-1',
    },
    authorizeContext,
  );
  assert.equal(approval.status, 'validated');
  assert.equal(approval.code, null);

  const missingRun = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'authorize',
      runId: 'run-missing',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize-missing',
    },
    authorizeContext,
  );
  assertRejected(missingRun, 'not_found');

  const modelApproval = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'authorize',
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'allow',
      requestId: 'request-authorize-model',
    },
    runContext(),
  );
  assertRejected(modelApproval, 'unauthorized');
});

test('initiator_start_requires_user_bound_grant_and_immutable_constraints', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = startRequest();

  assertRejected(validateCollabRequest(args, runContext()), 'unauthorized');

  const boundContext = startGrantContext();
  const accepted = validateCollabRequest(args, boundContext);
  assert.equal(accepted.status, 'validated');
  assert.equal(accepted.code, null);

  const changed = startRequest();
  changed.constraints.participants[0].role = 'frontend';
  assertRejected(validateCollabRequest(changed, boundContext), 'start_grant_invalid');

  const expired = startGrantContext({
    now: 1_900_000_100_001,
    expiresAt: 1_900_000_100_000,
  });
  assertRejected(validateCollabRequest(args, expired), 'start_grant_expired');

  assertRejected(
    validateCollabRequest({ ...args, root: '/tmp/other-root' }, boundContext),
    'start_grant_invalid',
  );

  const wrongInitiator = startGrantContext();
  wrongInitiator.startGrant.initiatorId = 'kimi-frontend';
  assertRejected(validateCollabRequest(args, wrongInitiator), 'start_grant_invalid');

  assertRejected(
    validateCollabRequest({ ...args, user: { id: 'user-1' } }, boundContext),
    'extra_field',
  );
  assert.equal(validateCollabRequest(args, userContext()).status, 'validated');
});

test('unsupported_mode_and_action_extra_fields_are_rejected', async () => {
  const {
    COLLAB_STATUSES,
    normalizeCollabRequest,
    validateCollabRequest,
  } = await loadCollab();

  const unsupportedMode = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'start',
      mode: 'daemon',
      constraints: duties(),
      requestId: 'request-mode-1',
    },
    userContext(),
  );
  assertRejected(unsupportedMode, 'unsupported_mode');

  const unknownAction = normalizeCollabRequest({
    root: '/tmp/relay-collab-fixture',
    action: 'launch',
    requestId: 'request-action-1',
  });
  assertRejected(unknownAction.receipt, 'unsupported_action');

  const extraField = validateCollabRequest(planArgs({ extra: true }), runContext());
  assertRejected(extraField, 'extra_field');

  assert.equal(COLLAB_STATUSES.ACCEPTED, 'accepted');
  assert.equal(COLLAB_STATUSES.COMPLETED, 'completed');
  assert.equal(COLLAB_STATUSES.EFFECT_UNKNOWN, 'effect_unknown');
});

test('worktree_task_uses_the_core_task_identifier_shape', async () => {
  const { normalizeCollabRequest } = await loadCollab();

  for (const task of ['T1', 'T001', 'T9000']) {
    const normalized = normalizeCollabRequest({
      ...startRequest(),
      mode: 'worktree',
      task: ` ${task} `,
    });
    assert.equal(normalized.ok, true, `${task}: ${normalized.receipt?.error?.message}`);
    assert.equal(normalized.request.task, task);
  }

  for (const task of ['t001', '../T001', 'T001/child']) {
    const normalized = normalizeCollabRequest({
      ...startRequest(),
      mode: 'worktree',
      task,
    });
    assert.equal(normalized.ok, false, task);
    assertRejected(normalized.receipt, 'invalid_request');
    assert.match(normalized.receipt.error.message, /task/i);
  }
});

test('user_write_scope_override_is_rejected', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ writeOutOfScope: true }), runContext());

  assertRejected(receipt, 'user_constraint_violation');
});

test('write_scope_normalizes_safe_paths_and_rejects_containment_bypasses', async () => {
  const { validateCollabRequest } = await loadCollab();

  const subpath = withNodeWriteScope('src/backend/file.js');
  const normalizedSubpath = validateCollabRequest(subpath.args, subpath.context);
  assert.equal(normalizedSubpath.status, 'validated');
  assert.equal(
    normalizedSubpath.details.request.nodes[1].writeScope[0],
    'src/backend/file.js',
  );

  const doubled = withNodeWriteScope('src/backend//file.js');
  const normalizedDouble = validateCollabRequest(doubled.args, doubled.context);
  assert.equal(normalizedDouble.status, 'validated');
  assert.equal(
    normalizedDouble.details.request.nodes[1].writeScope[0],
    'src/backend/file.js',
  );

  const normalizedAllowed = withNodeWriteScope('src/backend/file.js', 'src//backend/**');
  assert.equal(validateCollabRequest(normalizedAllowed.args, normalizedAllowed.context).status, 'validated');

  const fileGlob = withNodeWriteScope('src/backend/file.js', 'src/backend/*.js');
  fileGlob.args.participants[0].writeScope = ['src/backend/file.js'];
  assert.equal(validateCollabRequest(fileGlob.args, fileGlob.context).status, 'validated');

  const globEscape = withNodeWriteScope('src/backend/nested/file.js', 'src/backend/*.js');
  globEscape.args.participants[0].writeScope = ['src/backend/nested/file.js'];
  assertRejected(
    validateCollabRequest(globEscape.args, globEscape.context),
    'user_constraint_violation',
  );

  for (const invalidScope of [
    'src/backend/../secret/**',
    'src/backend/../../secret/**',
    '/tmp/secret/**',
    'C:\\secret\\**',
  ]) {
    const invalid = withNodeWriteScope(invalidScope);
    assertRejected(validateCollabRequest(invalid.args, invalid.context), 'invalid_request');
  }

  const outOfBounds = withNodeWriteScope('src/frontend/file.js');
  assertRejected(
    validateCollabRequest(outOfBounds.args, outOfBounds.context),
    'user_constraint_violation',
  );
});

test('user_order_override_is_rejected', async () => {
  const { validateCollabRequest } = await loadCollab();
  const receipt = validateCollabRequest(planArgs({ missingUserOrder: true }), runContext());

  assertRejected(receipt, 'user_constraint_violation');
});

test('node_assignment_preserves_title_and_acceptance_in_the_normalized_plan', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = planArgs();
  args.nodes[1].title = 'Implement the backend handler';
  args.nodes[1].acceptance = 'The handler returns the agreed response shape';

  const receipt = validateCollabRequest(args, runContext());
  assert.equal(receipt.status, 'validated', JSON.stringify(receipt));
  assert.equal(receipt.details.request.nodes[1].title, args.nodes[1].title);
  assert.equal(receipt.details.request.nodes[1].acceptance, args.nodes[1].acceptance);

  args.nodes[1].acceptance = '   ';
  assertRejected(validateCollabRequest(args, runContext()), 'invalid_request');
  delete args.nodes[1].acceptance;
  assertRejected(validateCollabRequest(args, runContext()), 'invalid_request');
});

test('user_order_is_satisfied_by_input_refs_hard_edges', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = planArgs();
  args.nodes.find((node) => node.nodeId === 'backend-build').dependsOn = [];
  args.nodes.find((node) => node.nodeId === 'frontend-build').dependsOn = [];

  assert.equal(validateCollabRequest(args, runContext()).status, 'validated');
});

test('node_model_override_cannot_bypass_user_constraint', async () => {
  const { validateCollabRequest } = await loadCollab();
  const args = planArgs();
  args.participants[0] = {
    ...args.participants[0],
    model: 'user-selected-model',
    effort: 'high',
  };
  args.nodes[1] = {
    ...args.nodes[1],
    model: 'node-override-model',
    effort: 'high',
  };
  const context = runContext();
  context.run.constraints.participants[0] = {
    ...context.run.constraints.participants[0],
    model: 'user-selected-model',
    effort: 'high',
  };
  context.capabilities = {
    codex: {
      adapterId: 'codex',
      verified: true,
      version: 'fixture',
      evidenceRef: 'fixture://verified-capability',
      operations: [...FULL_ADAPTER_OPERATIONS],
      models: ['user-selected-model', 'node-override-model'],
      supportsEffort: true,
      efforts: ['high'],
    },
  };

  const receipt = validateCollabRequest(args, context);
  assertRejected(receipt, 'user_constraint_violation');
});

test('send_and_control_actions_enforce_recipient_and_operator_scope', async () => {
  const { validateCollabRequest } = await loadCollab();
  const unknownRecipient = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'send',
      runId: 'run-1',
      to: 'not-a-participant',
      body: 'fixture message',
      requestId: 'request-send-unknown',
    },
    runContext(),
  );
  assertRejected(unknownRecipient, 'unknown_reference');

  const participantContext = runContext();
  participantContext.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const participantCancel = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'cancel',
      runId: 'run-1',
      requestId: 'request-cancel-participant',
    },
    participantContext,
  );
  assertRejected(participantCancel, 'unauthorized');

  const wrongInbox = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'inbox',
      runId: 'run-1',
      recipient: 'claude-audit',
    },
    participantContext,
  );
  assertRejected(wrongInbox, 'unauthorized');
});

test('participant_ids_cannot_collide_with_the_initiator', async () => {
  const { validateCollabRequest } = await loadCollab();
  const start = validateCollabRequest(
    startRequest(),
    startGrantContext({ initiatorId: 'codex-backend' }),
  );
  assertRejected(start, 'invalid_request');

  const plan = planArgs();
  const planContext = runContext();
  planContext.identity.id = 'codex-backend';
  planContext.run.initiatorId = 'codex-backend';
  assertRejected(validateCollabRequest(plan, planContext), 'invalid_request');

  const inboxContext = runContext();
  inboxContext.run.initiatorId = 'codex-backend';
  inboxContext.run.participants = plan.participants;
  inboxContext.identity = {
    kind: 'participant',
    id: 'codex-backend',
    participantId: 'codex-backend',
    authenticated: true,
  };
  const inbox = validateCollabRequest({
    root: '/tmp/relay-collab-fixture',
    action: 'inbox',
    runId: 'run-1',
    recipient: 'codex-backend',
  }, inboxContext);
  assertRejected(inbox, 'unauthorized');
});

test('kimi_effort_preserves_capability_unsupported', async () => {
  const { validateCollabRequest } = await loadCollab();
  const constraints = duties();
  constraints.participants[1] = {
    ...constraints.participants[1],
    model: 'kimi-k2',
    effort: 'high',
  };
  const receipt = validateCollabRequest(
    {
      root: '/tmp/relay-collab-fixture',
      action: 'start',
      mode: 'result',
      constraints,
      requestId: 'request-capability-1',
    },
    userContext({
      'kimi-code': {
        verified: true,
        version: '2.9.1',
        evidenceRef: 'fixture://kimi-2.9.1-no-effort',
        operations: [...FULL_ADAPTER_OPERATIONS],
        models: ['kimi-k2'],
        supportsEffort: false,
      },
    }),
  );

  assertRejected(receipt, 'capability_unsupported');
  assert.match(receipt.error.message, /effort/i);
  assert.doesNotMatch(receipt.error.message, /default|fallback/i);
});

test('participant_ids_reject_unsafe_dynamic_keys_in_plan_and_cli', async () => {
  const { validateCollabRequest } = await loadCollab();
  const assertCliRejected = (args, expectedPath) => {
    const cli = spawnSync(
      process.execPath,
      [
        path.join(ROOT, 'src', 'cli.mjs'),
        'relay_collab',
        '--json',
        JSON.stringify(args),
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(cli.status, 1, cli.stderr);
    const cliReceipt = JSON.parse(cli.stdout);
    assertRejected(cliReceipt, 'invalid_request');
    assert.match(cliReceipt.error.message, /unsupported dynamic key/i);
    assert.equal(cliReceipt.details?.path, expectedPath);
    assert.doesNotMatch(cli.stdout, /turn_budget_exhausted/);
  };
  for (const participantId of ['__proto__', 'prototype', 'constructor']) {
    const planParticipantArgs = planArgs();
    planParticipantArgs.participants[0].participantId = participantId;

    const planParticipant = validateCollabRequest(planParticipantArgs, runContext());
    assertRejected(planParticipant, 'invalid_request');
    assert.match(planParticipant.error.message, /unsupported dynamic key/i);
    assert.equal(planParticipant.details?.path, 'participants[0].participantId');
    assertCliRejected(planParticipantArgs, 'participants[0].participantId');

    const startArgs = startRequest();
    startArgs.constraints.participants[0].participantId = participantId;
    const startParticipant = validateCollabRequest(startArgs, userContext());
    assertRejected(startParticipant, 'invalid_request');
    assert.match(startParticipant.error.message, /unsupported dynamic key/i);
    assert.equal(
      startParticipant.details?.path,
      'constraints.participants[0].participantId',
    );
    assertCliRejected(startArgs, 'constraints.participants[0].participantId');

    const planNodeArgs = planArgs();
    planNodeArgs.nodes[1].participantId = participantId;
    const planNode = validateCollabRequest(planNodeArgs, runContext());
    assertRejected(planNode, 'invalid_request');
    assert.match(planNode.error.message, /unsupported dynamic key/i);
    assert.equal(planNode.details?.path, 'nodes[1].participantId');
    assertCliRejected(planNodeArgs, 'nodes[1].participantId');
  }
});

test('mcp_and_cli_return_shared_machine_receipts_and_reject_extra_fields', async () => {
  const unavailable = await dispatch('relay_collab', { action: 'status', runId: 'run-1' });
  assert.equal(unavailable.isError, true);
  const unavailableReceipt = parseToolReceipt(unavailable);
  assert.equal(unavailableReceipt.schemaVersion, 1);
  assert.equal(unavailableReceipt.status, 'unavailable');
  assert.equal(unavailableReceipt.code, 'coordinator_unavailable');

  const unknown = await dispatch('relay_collab', { action: 'launch' });
  assert.equal(unknown.isError, true);
  assertRejected(parseToolReceipt(unknown), 'unsupported_action');

  const extra = await dispatch('relay_collab', {
    action: 'status',
    runId: 'run-1',
    thatWasNotInTheContract: true,
  });
  assert.equal(extra.isError, true);
  const extraReceipt = parseToolReceipt(extra);
  assertRejected(extraReceipt, 'extra_field');

  const cli = spawnSync(
    process.execPath,
    [path.join(ROOT, 'src', 'cli.mjs'), 'relay_collab', '--json', '{"action":"launch"}'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(cli.status, 1, cli.stderr);
  assertRejected(JSON.parse(cli.stdout), 'unsupported_action');

  const cliExtra = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'src', 'cli.mjs'),
      'relay_collab',
      '--json',
      '{"action":"status","runId":"run-1","thatWasNotInTheContract":true}',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(cliExtra.status, 2, cliExtra.stderr);
  assert.equal(cliExtra.stdout, '');
  assert.match(cliExtra.stderr, /unknown parameter|未知参数/i);
  assert.match(cliExtra.stderr, /thatWasNotInTheContract/);

  const legacyCliExtra = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'src', 'cli.mjs'),
      'relay_claim',
      '--json',
      '{"task":"T001","model":"fixture-model","thatWasNotInTheContract":true}',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(legacyCliExtra.status, 2);
  assert.match(legacyCliExtra.stderr, /unknown parameter|未知参数/i);
});

test('adapter_operation_contract_is_explicit_and_fail_closed', async () => {
  const {
    ADAPTER_OPERATIONS,
    REQUIRED_CAPABILITY_OPERATIONS,
    normalizeAdapterCapability,
  } = await loadCollab();

  assert.deepEqual(ADAPTER_OPERATIONS, FULL_ADAPTER_OPERATIONS);
  assert.deepEqual(REQUIRED_CAPABILITY_OPERATIONS, [
    'probe',
    'openSession',
    'startTurn',
    'readEvents',
    'closeSession',
  ]);
  const accepted = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    evidenceRef: 'fixture://capability-proof',
    operations: [...FULL_ADAPTER_OPERATIONS],
    models: ['fixture-model'],
    supportsEffort: true,
    efforts: ['low', 'high'],
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.capability.verified, true);
  assert.deepEqual(accepted.capability.efforts, ['low', 'high']);

  const missingEvidence = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    operations: [...FULL_ADAPTER_OPERATIONS],
  });
  assertRejected(missingEvidence.receipt, 'invalid_request');
  assert.match(missingEvidence.receipt.error.message, /evidenceRef/);

  const missingOperation = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    evidenceRef: 'fixture://capability-proof',
    operations: ['openSession', 'startTurn'],
  });
  assertRejected(missingOperation.receipt, 'invalid_request');
  assert.match(missingOperation.receipt.error.message, /probe/i);

  const missingEfforts = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    evidenceRef: 'fixture://capability-proof',
    operations: [...FULL_ADAPTER_OPERATIONS],
    supportsEffort: true,
  });
  assertRejected(missingEfforts.receipt, 'invalid_request');

  const unknownOperation = normalizeAdapterCapability({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: true,
    evidenceRef: 'fixture://capability-proof',
    operations: ['openSession', 'inventedOperation'],
  });
  assertRejected(unknownOperation.receipt, 'invalid_request');
  assert.match(unknownOperation.receipt.error.message, /inventedOperation/);
});

test('model_effort_keys_are_safe_and_capability_behavior_is_preserved', async () => {
  const {
    normalizeAdapterCapability,
    validateCollabRequest,
  } = await loadCollab();
  const capability = (modelEfforts, extra = {}) => ({
    adapterId: 'fixture',
    version: '1.0.0',
    verified: false,
    evidenceRef: 'fixture://model-fields',
    operations: ['probe'],
    modelEfforts,
    ...extra,
  });

  const unsafePrototypeKey = normalizeAdapterCapability(
    capability(JSON.parse('{"__proto__":["high"]}')),
  );
  assertRejected(unsafePrototypeKey.receipt, 'invalid_request');
  assert.match(unsafePrototypeKey.receipt.error.message, /__proto__/);

  const trimCollision = normalizeAdapterCapability(capability({
    'explicit-model': ['low'],
    ' explicit-model ': ['high'],
  }));
  assertRejected(trimCollision.receipt, 'invalid_request');
  assert.match(trimCollision.receipt.error.message, /duplicate|collid/i);

  const measured = normalizeAdapterCapability(capability({ 'explicit-model': ['low'] }));
  assert.equal(measured.ok, true, measured.receipt?.error?.message);
  assert.deepEqual(measured.capability.models, ['explicit-model']);
  assert.deepEqual(measured.capability.modelEfforts['explicit-model'], ['low']);

  const constraints = duties();
  constraints.participants[0] = {
    ...constraints.participants[0],
    model: 'explicit-model',
    effort: 'low',
  };
  const validated = validateCollabRequest(
    { ...startRequest(), constraints },
    userContext({
      codex: {
        verified: true,
        version: '1.0.0',
        evidenceRef: 'fixture://verified-model-efforts',
        operations: [...FULL_ADAPTER_OPERATIONS],
        models: ['explicit-model'],
        supportsEffort: true,
        modelEfforts: { 'explicit-model': ['low'] },
        catalogEvidenceRef: 'fixture://model-catalog',
        defaultModel: 'explicit-model',
        defaultEffort: 'low',
        effectiveConfigurations: [{
          model: 'explicit-model',
          effort: 'low',
          evidenceRef: 'fixture://effective-configuration',
        }],
      },
    }),
  );
  assert.equal(validated.status, 'validated', validated.error?.message);
});

test('model_and_effort_require_measured_capability_enums', async () => {
  const { validateCollabRequest } = await loadCollab();
  const constraints = duties();
  constraints.participants[1] = {
    ...constraints.participants[1],
    model: 'kimi-k2',
    effort: 'high',
  };
  const profile = {
    verified: true,
    version: '2.9.1',
    evidenceRef: 'fixture://kimi-capability',
    operations: [...FULL_ADAPTER_OPERATIONS],
    models: ['kimi-k2'],
    supportsEffort: true,
    efforts: ['low'],
  };
  const args = { ...startRequest(), constraints };

  assertRejected(
    validateCollabRequest(args, userContext({ 'kimi-code': profile })),
    'capability_unsupported',
  );
  assert.equal(
    validateCollabRequest(
      args,
      userContext({ 'kimi-code': { ...profile, efforts: ['low', 'high'] } }),
    ).status,
    'validated',
  );

  const unsupportedModel = structuredClone(args);
  unsupportedModel.constraints.participants[1].model = 'unlisted-model';
  assertRejected(
    validateCollabRequest(
      unsupportedModel,
      userContext({ 'kimi-code': { ...profile, efforts: ['low', 'high'] } }),
    ),
    'capability_unsupported',
  );
});
