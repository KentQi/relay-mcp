import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createStartBarrier,
  createSyntheticAdapter,
  deferred,
} from './fixtures/collab/synthetic-scheduler-adapter.mjs';
import {
  createCodexAdapter,
} from '../src/engines/collab/adapters/codex.mjs';
import {
  createClaudeAdapter,
} from '../src/engines/collab/adapters/claude.mjs';
import {
  createCollabExecutionFence,
} from '../src/engines/collab/execution-fence.mjs';
import { FixtureSchedulerRuntime } from './fixtures/collab/fixture-scheduler-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs');
const SCHEDULER_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'scheduler.mjs');

const load = async (specifier) => {
  const moduleUrl = new URL(pathToFileURL(specifier).href);
  moduleUrl.searchParams.set('test', `${Date.now()}-${Math.random()}`);
  const loaded = await import(moduleUrl.href);
  if (specifier !== SCHEDULER_MODULE) return loaded;
  class FixtureCollabScheduler extends loaded.CollabScheduler {
    constructor(options = {}) {
      super({
        ...options,
        runtime: options.runtime || new FixtureSchedulerRuntime({
          controlRoot: options.store?.controlRoot || null,
          worktreeManager: options.worktreeManager || null,
          now: options.now || (() => Date.now()),
        }),
      });
    }
  }
  return {
    ...loaded,
    CollabScheduler: FixtureCollabScheduler,
  };
};

const makeRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-p3-'));
  await mkdir(path.join(root, '.relay'), { recursive: true });
  await writeFile(path.join(root, 'START.md'), '# fixture\n', 'utf8');
  await writeFile(
    path.join(root, '.relay', 'manifest.json'),
    `${JSON.stringify({
      version: 1,
      projectName: 'scheduler-fixture',
      entryFiles: ['AGENTS.md'],
      allowedTopLevel: ['.relay', 'AGENTS.md', 'START.md'],
    }, null, 2)}\n`,
    'utf8',
  );
  return root;
};

const participant = (participantId, adapterId = participantId, role = 'worker') => ({
  participantId,
  adapterId,
  role,
  name: participantId,
  writeScope: [],
});

const node = (nodeId, participantId, overrides = {}) => ({
  nodeId,
  participantId,
  role: 'worker',
  nodeRevision: 1,
  grantVersion: 1,
  dependsOn: [],
  inputRefs: [],
  writeScope: [],
  ...overrides,
});

const constraintsFor = (participants, dependencies = []) => ({
  version: 1,
  participants,
  dependencies,
  allowedModes: ['result'],
  returnTo: 'managed',
  acceptance: 'fixture acceptance',
});

const setupRun = async ({
  runId = 'run-scheduler',
  initiatorId = 'initiator-1',
  participants,
  nodes,
  adapters,
  limits = {},
  dependencies = [],
  faults = null,
  authorizeDispatch = null,
  worktreeManager = null,
  cleanupTimeoutMs = 5_000,
  cleanupLeaseMs = null,
}) => {
  const root = await makeRoot();
  const { CollabStore } = await load(STORE_MODULE);
  const { CollabScheduler } = await load(SCHEDULER_MODULE);
  const store = new CollabStore({ controlRoot: root, faults });
  const controlRoot = await realpath(root);
  const constraints = constraintsFor(participants, dependencies);
  await store.initializeRun(runId, {
    run: {
      runId,
      controlRoot,
      mode: 'result',
      initiatorId,
      initiator: { id: initiatorId, kind: 'initiator' },
      planRevision: 0,
      currentCandidateId: null,
      constraints,
      participants: [],
      nodes: [],
      turns: [],
      messages: [],
      results: [],
      candidates: [],
      status: 'active',
      blocked: null,
    },
    sequence: 0,
    acceptedCommands: {},
    cancelled: false,
  });
  const scheduler = new CollabScheduler({
    store,
    adapters,
    authorizeDispatch,
    worktreeManager,
    cleanupTimeoutMs,
    ...(cleanupLeaseMs ? { cleanupLeaseMs } : {}),
    limits: {
      maxConcurrent: 4,
      maxTurns: 20,
      noProgressMs: 1_000,
      ...limits,
    },
  });
  const planReceipt = await scheduler.plan({
    root: controlRoot,
    action: 'plan',
    runId,
    expectedPlanRevision: 0,
    participants,
    nodes,
    requestId: `${runId}-plan-1`,
  });
  assert.equal(planReceipt.status, 'completed', JSON.stringify(planReceipt));
  return {
    root,
    controlRoot,
    store,
    scheduler,
    runId,
    constraints,
  };
};

// 该夹具直接创建真实 sandbox-exec 围栏并断言 ok,只有 macOS 提供围栏后端;
// 其它平台 capability_unavailable 是预期行为,平台差以 CI 为准。
const requiresSandbox = {
  skip: existsSync('/usr/bin/sandbox-exec') ? false : 'requires macOS sandbox-exec',
};

test('official_adapter_runs_with_exact_factory_identity_custody', requiresSandbox, async () => {
  const participants = [participant('codex', 'codex')];
  let runtimeRoot = null;
  const fixture = await setupRun({
    runId: 'run-official-exact-factory',
    participants,
    nodes: [node('n1', 'codex')],
    worktreeManager: {
      async createResultWorkspace({ runId, nodeId }) {
        const tempRoot = path.join(runtimeRoot, '.relay', 'collab', runId, 'tmp', nodeId);
        await mkdir(tempRoot, { recursive: true });
        const fenced = await createCollabExecutionFence({
          workspaceRoot: runtimeRoot,
          writeScope: [],
          tempRoot,
          grantVersion: 1,
        });
        assert.equal(fenced.ok, true, JSON.stringify(fenced));
        return {
          ok: true,
          status: 'ready',
          workspace: {
            path: runtimeRoot,
            writeScope: [],
            executionFence: fenced.fence,
          },
        };
      },
    },
    adapters: {
      codex: createCodexAdapter({
        binary: '/fixture/official-codex',
        runCommand: async () => ({
          exitCode: 0,
          signal: null,
          stdout: [
            {
              type: 'session.started',
              session_id: 'official-eight-owner-session',
            },
            {
              type: 'result',
              subtype: 'success',
              result: JSON.stringify({
                outcome: 'propose',
                body: { official: true },
              }),
            },
            { type: 'turn.completed' },
          ].map((event) => JSON.stringify(event)).join('\n') + '\n',
          stderr: '',
        }),
        profile: {
          status: 'ready',
          verified: true,
          models: ['fixture-model'],
          catalogEvidenceRef: 'fixture://official-codex-catalog',
          modelEfforts: {
            'fixture-model': ['low'],
          },
          defaultModel: 'fixture-model',
          defaultEffort: 'low',
          effectiveConfigurations: [{
            model: 'fixture-model',
            effort: 'low',
            evidenceRef: 'fixture://official-codex-configuration',
          }],
          supportsEffort: true,
          efforts: ['low'],
        },
      }),
    },
  });
  runtimeRoot = fixture.root;
  try {
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.deepEqual(
      snapshot.run.results.find((item) => item.status === 'accepted')?.body,
      { official: true },
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('three_independent_nodes_overlap_through_start_barrier', async () => {
  const participants = [
    participant('a'),
    participant('b'),
    participant('c'),
  ];
  const barrier = createStartBarrier(3);
  const adapters = Object.fromEntries(participants.map((item) => [
    item.participantId,
    createSyntheticAdapter({
      adapterId: item.adapterId,
      barrier,
      script: async ({ nodeId }) => ({
        outcome: 'propose',
        body: { nodeId },
      }),
    }),
  ]));
  let fixture;
  try {
    fixture = await setupRun({
      participants,
      nodes: [
        node('n1', 'a'),
        node('n2', 'b'),
        node('n3', 'c'),
      ],
      adapters,
      limits: { maxConcurrent: 3 },
    });

    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(barrier.arrived, 3);
    assert.equal(barrier.released, true);
    assert.equal(Object.values(adapters).every((adapter) => adapter.calls === 1), true);

    const snapshot = await fixture.scheduler.status(fixture.runId);
    const accepted = snapshot.run.results.filter((item) => item.status === 'accepted');
    assert.equal(accepted.length, 3);
    assert.deepEqual(
      accepted.map((item) => item.nodeId).sort(),
      ['n1', 'n2', 'n3'],
    );

    const inbox = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'initiator-1',
      limit: 10,
    });
    assert.equal(inbox.status, 'completed');
    assert.equal(inbox.details.items.filter((item) => item.kind === 'turn_result').length, 3);
  } finally {
    if (fixture) await rm(fixture.root, { recursive: true, force: true });
  }
});

test('plan_receipt_names_roles_that_only_look_like_review_roles', async () => {
  const participants = [
    participant('a', 'a', 'code-reviewer'),
    participant('b', 'b', 'Review'),
    participant('c', 'c', 'reviewer'),
    participant('d', 'd', 'preview'),
  ];
  const nodes = participants.map((item, index) => node(`n${index + 1}`, item.participantId, { role: item.role }));
  const adapters = Object.fromEntries(participants.map((item) => [
    item.participantId,
    createSyntheticAdapter({
      adapterId: item.adapterId,
      script: async () => ({ outcome: 'propose', body: { ok: true } }),
    }),
  ]));
  let fixture;
  try {
    fixture = await setupRun({ participants, nodes, adapters });
    const receipt = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes,
      requestId: `${fixture.runId}-plan-2`,
    });
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    // Only the exact roles require a verdict. The receipt says when a label misses
    // them, so the gate cannot be off without the initiator knowing.
    assert.deepEqual(receipt.details.reviewRoleWarnings, [
      'participant a has role "code-reviewer": independent review is not required; '
        + 'declare the exact role "review" or "reviewer" to require it',
      'participant b has role "Review": independent review is not required; '
        + 'declare the exact role "review" or "reviewer" to require it',
    ]);
  } finally {
    if (fixture) await rm(fixture.root, { recursive: true, force: true });
  }
});

test('plan_receipt_is_silent_when_every_role_is_exact_or_unrelated', async () => {
  const participants = [
    participant('a', 'a', 'reviewer'),
    participant('b', 'b', 'preview'),
  ];
  const nodes = [node('n1', 'a', { role: 'reviewer' }), node('n2', 'b', { role: 'preview' })];
  const adapters = Object.fromEntries(participants.map((item) => [
    item.participantId,
    createSyntheticAdapter({
      adapterId: item.adapterId,
      script: async () => ({ outcome: 'propose', body: { ok: true } }),
    }),
  ]));
  let fixture;
  try {
    fixture = await setupRun({ participants, nodes, adapters });
    const receipt = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes,
      requestId: `${fixture.runId}-plan-2`,
    });
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal('reviewRoleWarnings' in receipt.details, false);
  } finally {
    if (fixture) await rm(fixture.root, { recursive: true, force: true });
  }
});

test('wait_and_reply_are_committed_together_in_both_arrival_orders', async () => {
  const makeReplyFixture = async (runId, replyFirst) => {
    const started = deferred();
    const release = deferred();
    const adapter = createSyntheticAdapter({
      adapterId: 'a',
      script: async ({ attempt }) => {
        if (attempt === 1) {
          started.resolve();
          if (replyFirst) await release.promise;
          return { outcome: 'wait' };
        }
        return {
          outcome: 'propose',
          body: { replied: true },
        };
      },
    });
    const fixture = await setupRun({
      runId,
      participants: [participant('a')],
      nodes: [node('n1', 'a')],
      adapters: { a: adapter },
    });
    if (!replyFirst) return { ...fixture, adapter };
    const running = fixture.scheduler.run(runId);
    await started.promise;
    await fixture.scheduler.send({
      root: fixture.controlRoot,
      action: 'send',
      runId,
      to: 'a',
      body: JSON.stringify({ reply: 'arrived-before-wait' }),
      requestId: `${runId}-reply`,
    }, { from: 'initiator-1' });
    release.resolve();
    await running;
    return { ...fixture, adapter };
  };

  const replyFirst = await makeReplyFixture('run-reply-first', true);
  const waitFirst = await makeReplyFixture('run-wait-first', false);
  try {
    assert.equal(replyFirst.adapter.calls, 2);
    assert.equal(waitFirst.adapter.calls, 0);
    await waitFirst.scheduler.run(waitFirst.runId);
    assert.equal(waitFirst.adapter.calls, 1);
    assert.equal(
      (await waitFirst.scheduler.status(waitFirst.runId)).run.status,
      'waiting',
    );

    await waitFirst.scheduler.send({
      root: waitFirst.controlRoot,
      action: 'send',
      runId: waitFirst.runId,
      to: 'a',
      body: JSON.stringify({ reply: 'arrived-after-wait' }),
      requestId: `${waitFirst.runId}-reply`,
    }, { from: 'initiator-1' });
    await waitFirst.scheduler.run(waitFirst.runId);

    assert.equal(waitFirst.adapter.calls, 2);
    for (const fixture of [replyFirst, waitFirst]) {
      const snapshot = await fixture.scheduler.status(fixture.runId);
      assert.equal(
        snapshot.run.results.filter((item) => item.status === 'accepted').length,
        1,
      );
      assert.equal(
        snapshot.run.turns.filter((turn) => turn.status === 'active').length,
        0,
      );
      assert.equal(
        Object.values(snapshot.run.scheduler?.executionSlots || {}).filter(Boolean).length,
        0,
      );
    }
  } finally {
    await rm(replyFirst.root, { recursive: true, force: true });
    await rm(waitFirst.root, { recursive: true, force: true });
  }
});

test('inbox_pagination_is_repeatable_and_each_reply_wakes_once', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => attempt === 1
      ? { outcome: 'wait' }
      : { outcome: 'propose', body: { processed: true } },
  });
  const fixture = await setupRun({
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    for (let index = 1; index <= 3; index += 1) {
      await fixture.scheduler.send({
        root: fixture.controlRoot,
        action: 'send',
        runId: fixture.runId,
        to: 'a',
        body: JSON.stringify({ index }),
        requestId: `message-${index}`,
      }, { from: 'initiator-1' });
    }

    const firstPage = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'a',
      cursor: '0',
      limit: 2,
    });
    assert.equal(firstPage.details.items.length, 2);
    assert.equal(firstPage.details.hasMore, true);
    const secondPage = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'a',
      cursor: firstPage.details.nextCursor,
      limit: 2,
    });
    assert.equal(secondPage.details.items.length, 1);
    const repeated = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'a',
      cursor: '0',
      limit: 2,
    });
    assert.deepEqual(repeated, firstPage);
    const participantView = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'a',
      cursor: '0',
      limit: 2,
    }, { from: 'a' });
    assert.deepEqual(participantView, firstPage);

    await fixture.scheduler.run(fixture.runId);
    await fixture.scheduler.run(fixture.runId);
    assert.equal(adapter.calls, 2);
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.equal(snapshot.run.turns.filter((turn) => turn.status === 'active').length, 0);
    assert.equal(
      snapshot.run.results.filter((item) => item.status === 'accepted').length,
      1,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('mutual_wait_escalates_and_unrelated_messages_do_not_extend_no_progress', async () => {
  const adapters = {
    a: createSyntheticAdapter({
      adapterId: 'a',
      script: async () => ({ outcome: 'wait', waitingOn: ['b'] }),
    }),
    b: createSyntheticAdapter({
      adapterId: 'b',
      script: async () => ({ outcome: 'wait', waitingOn: ['a'] }),
    }),
  };
  const fixture = await setupRun({
    participants: [participant('a'), participant('b')],
    nodes: [node('n1', 'a'), node('n2', 'b')],
    adapters,
    limits: { noProgressMs: 0 },
  });
  try {
    const first = await fixture.scheduler.run(fixture.runId);
    assert.equal(first.status, 'blocked');
    assert.ok(first.blocked, JSON.stringify(first));
    assert.equal(first.blocked.code, 'mutual_wait');
    assert.match(first.blocked.continueCondition, /message|revision|resume|cancel/i);
    const since = first.blocked.since;

    await fixture.scheduler.send({
      root: fixture.controlRoot,
      action: 'send',
      runId: fixture.runId,
      to: 'initiator-1',
      body: JSON.stringify({ unrelated: true }),
      requestId: 'unrelated-message',
    }, { from: 'initiator-1' });
    const second = await fixture.scheduler.run(fixture.runId);
    assert.equal(second.status, 'blocked');
    assert.equal(second.blocked.since, since);
    assert.deepEqual(new Set(second.blocked.waitingOn), new Set(['a', 'b']));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('initiator_receives_result_from_same_harness_under_a_distinct_participant_id', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'self',
    script: async () => ({
      outcome: 'propose',
      body: { answer: 42 },
    }),
  });
  const fixture = await setupRun({
    participants: [participant('self-worker', 'self')],
    nodes: [node('self-node', 'self-worker')],
    adapters: { 'self-worker': adapter },
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    const inbox = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'initiator-1',
      limit: 20,
    });
    assert.equal(inbox.status, 'completed', JSON.stringify(inbox));
    const turnResults = inbox.details.items.filter((item) => item.kind === 'turn_result');
    assert.equal(
      turnResults.length,
      1,
      JSON.stringify({
        adapterCalls: adapter.calls,
        inbox,
        snapshot: await fixture.scheduler.status(fixture.runId),
      }),
    );
    assert.equal(turnResults[0].result.nodeId, 'self-node');
    assert.deepEqual(turnResults[0].result.body, { answer: 42 });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('revision_invalidates_downstream_results_and_candidates_but_preserves_unrelated', async () => {
  const participants = [participant('a'), participant('b'), participant('c')];
  const adapters = {
    a: createSyntheticAdapter({
      adapterId: 'a',
      script: async () => ({ outcome: 'propose', body: { stage: 'upstream' } }),
    }),
    b: createSyntheticAdapter({
      adapterId: 'b',
      script: async () => ({ outcome: 'propose', body: { stage: 'downstream' } }),
    }),
    c: createSyntheticAdapter({
      adapterId: 'c',
      script: async () => ({ outcome: 'propose', body: { stage: 'unrelated' } }),
    }),
  };
  const fixture = await setupRun({
    participants,
    nodes: [
      node('n1', 'a', { title: 'Deliver upstream', acceptance: 'First acceptance' }),
      node('n2', 'b', { dependsOn: ['n1'], inputRefs: ['n1'] }),
      node('n3', 'c'),
    ],
    adapters,
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.candidates.push({
        candidateId: 'candidate-downstream',
        status: 'frozen',
        nodeId: 'n2',
        planRevision: 1,
        evidenceDigest: 'sha256:fixture',
      });
      state.run.currentCandidateId = 'candidate-downstream';
      return {
        state,
        events: [{ type: 'candidate_registered' }],
      };
    });

    const revised = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes: [
        node('n1', 'a', { title: 'Deliver upstream', acceptance: 'Revised acceptance' }),
        node('n2', 'b', { dependsOn: ['n1'], inputRefs: ['n1'] }),
        node('n3', 'c'),
      ],
      requestId: 'revision-2',
    });
    assert.equal(revised.status, 'completed', JSON.stringify(revised));

    const snapshot = await fixture.scheduler.status(fixture.runId);
    const n1 = snapshot.run.results.find((item) => item.nodeId === 'n1');
    const n2 = snapshot.run.results.find((item) => item.nodeId === 'n2');
    const n3 = snapshot.run.results.find((item) => item.nodeId === 'n3');
    assert.equal(n1.status, 'invalidated');
    assert.equal(n2.status, 'invalidated');
    assert.equal(n3.status, 'accepted');
    assert.equal(
      snapshot.run.candidates.find((item) => item.candidateId === 'candidate-downstream').status,
      'invalidated',
    );
    assert.equal(
      snapshot.run.nodes.find((item) => item.nodeId === 'n3').status,
      'completed',
    );
    assert.equal(
      snapshot.run.nodes.find((item) => item.nodeId === 'n2').status,
      'pending',
    );
    assert.deepEqual(
      snapshot.run.nodes.map((item) => [item.nodeId, item.nodeRevision]),
      [['n1', 2], ['n2', 2], ['n3', 1]],
    );
    const replan = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 2,
      participants,
      nodes: [
        node('n1', 'a', { title: 'Deliver upstream', acceptance: 'Revised acceptance' }),
        node('n2', 'b', { dependsOn: ['n1'], inputRefs: ['n1'] }),
        node('n3', 'c'),
      ],
      requestId: 'revision-3-unchanged',
    });
    assert.equal(replan.status, 'completed', JSON.stringify(replan));
    assert.deepEqual(replan.details.invalidatedNodes, []);

    const oldTurn = snapshot.run.turns.find((turn) => turn.nodeId === 'n1');
    const late = await fixture.scheduler.report({
      root: fixture.controlRoot,
      action: 'report',
      runId: fixture.runId,
      nodeId: 'n1',
      attempt: oldTurn.attempt,
      turnId: oldTurn.turnId,
      outcome: 'propose',
      requestId: 'late-report',
    });
    assert.equal(late.status, 'rejected');
    assert.equal(late.code, 'stale_turn');
    assert.equal(
      snapshot.run.results.filter((item) => item.nodeId === 'n1' && item.status === 'accepted').length,
      0,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('revision_invalidates_an_integration_candidate_through_its_integration_node', async () => {
  const fixture = await setupRun({
    runId: 'run-integration-candidate-revision',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: {
      a: createSyntheticAdapter({
        adapterId: 'a',
        script: async () => ({ outcome: 'propose', body: { integrated: true } }),
      }),
    },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.candidates.push({
        candidateId: 'candidate-integration',
        status: 'frozen',
        source: 'integration_result',
        integrationNodeId: 'n1',
        planRevision: 1,
        evidenceDigest: `sha256:${'a'.repeat(64)}`,
        scopeDigest: `sha256:${'b'.repeat(64)}`,
        approvalDigest: `sha256:${'c'.repeat(64)}`,
      });
      state.run.currentCandidateId = 'candidate-integration';
      return { state, events: [{ type: 'fixture_integration_candidate' }] };
    });

    const revised = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants: [participant('a')],
      nodes: [node('n1', 'a', { nodeRevision: 2 })],
      requestId: 'revision-invalidates-integration-candidate',
    });
    assert.equal(revised.status, 'completed', JSON.stringify(revised));
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(
      recovered.state.run.candidates.find(
        (candidate) => candidate.candidateId === 'candidate-integration',
      ).status,
      'invalidated',
    );
    assert.equal(recovered.state.run.currentCandidateId, null);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('confirmation_replay_requires_the_same_scope_and_approval_digests', async () => {
  const fixture = await setupRun({
    runId: 'run-confirm-digest-replay',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: {
      a: createSyntheticAdapter({
        adapterId: 'a',
        script: async () => ({ outcome: 'propose', body: { value: true } }),
      }),
    },
  });
  try {
    const evidenceDigest = `sha256:${'a'.repeat(64)}`;
    const scopeDigest = `sha256:${'b'.repeat(64)}`;
    const approvalDigest = `sha256:${'c'.repeat(64)}`;
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.candidates.push({
        candidateId: 'candidate-confirmed',
        status: 'confirmed',
        planRevision: state.run.planRevision,
        evidenceDigest,
        scopeDigest,
        approvalDigest,
      });
      state.run.currentCandidateId = 'candidate-confirmed';
      state.confirmation = {
        candidateId: 'candidate-confirmed',
        evidenceDigest,
        decision: 'accept',
        planRevision: state.run.planRevision,
        scopeDigest: `sha256:${'d'.repeat(64)}`,
        approvalDigest,
        confirmedAt: new Date().toISOString(),
      };
      return { state, events: [{ type: 'fixture_mismatched_confirmation' }] };
    });

    const replayed = await fixture.scheduler.confirm({
      root: fixture.controlRoot,
      action: 'confirm',
      runId: fixture.runId,
      candidateId: 'candidate-confirmed',
      evidenceDigest,
      decision: 'accept',
      requestId: 'confirm-digest-replay',
    });
    assert.equal(replayed.status, 'rejected', JSON.stringify(replayed));
    assert.equal(replayed.code, 'candidate_changed', JSON.stringify(replayed));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('unknown_side_effect_pauses_then_requires_termination_evidence_before_native_resume', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => {
      if (attempt === 1) {
        const error = new Error('turn timed out after dispatch');
        error.code = 'turn_timeout';
        error.sideEffect = 'unknown';
        error.callRef = 'call-a-1';
        throw error;
      }
      return { outcome: 'propose', body: { recovered: true } };
    },
  });
  const fixture = await setupRun({
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const queued = await fixture.scheduler.send({
      root: fixture.controlRoot,
      action: 'send',
      runId: fixture.runId,
      to: 'a',
      body: JSON.stringify({ directive: 'keep-this-input' }),
      requestId: 'message-before-unknown-dispatch',
    }, { from: 'initiator-1' });
    const queuedMessageId = queued.details.messageId;
    const paused = await fixture.scheduler.run(fixture.runId);
    assert.equal(paused.status, 'blocked');
    assert.equal(paused.blocked.code, 'effect_unknown');
    assert.equal(adapter.calls, 1);
    const initial = await fixture.scheduler.status(fixture.runId);
    assert.equal(
      initial.run.turns.find((turn) => turn.nodeId === 'n1').status,
      'effect_unknown',
    );
    assert.equal(initial.run.results.length, 0);
    assert.equal(
      initial.run.scheduler.dispatchIntents[0].turnId,
      initial.run.turns[0].turnId,
    );

    adapter.setStateProbe(() => ({ status: 'unknown' }));
    const stillUnknown = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-unknown',
    });
    assert.equal(stillUnknown.status, 'blocked');
    assert.equal(stillUnknown.blocked.code, 'effect_unknown');
    assert.equal(adapter.calls, 1);

    adapter.setStateProbe(() => ({
      status: 'terminated',
      callRef: 'call-a-1',
      evidence: {
        turnId: 'turn-n1-r1-a1',
        terminalStatus: 'interrupted',
      },
      termination: {
        exited: true,
        reason: 'fixture terminated',
      },
    }));
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-terminated',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapter.calls, 2);
    assert.ok(adapter.resumeCount >= 1);
    assert.equal(adapter.openCount, 1);
    const final = await fixture.scheduler.status(fixture.runId);
    assert.equal(
      final.run.results.filter((item) => item.status === 'accepted').length,
      1,
    );
    assert.equal(final.run.results[0].inputSnapshot.dependencyVersions.length, 0);
    assert.deepEqual(final.run.results[0].inputSnapshot.messageIds, [queuedMessageId]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('one_official_session_never_runs_two_turns_at_once', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'shared',
    script: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { outcome: 'propose', body: {} };
    },
  });
  const fixture = await setupRun({
    participants: [participant('a', 'shared')],
    nodes: [node('n1', 'a'), node('n2', 'a')],
    adapters: { a: adapter },
    limits: { maxConcurrent: 4 },
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    assert.equal(adapter.maxActive, 1);
    assert.equal(adapter.calls, 2);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('concurrent_run_requests_for_one_run_are_serialized', async () => {
  const started = deferred();
  const release = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => {
      if (attempt === 1) {
        started.resolve();
        await release.promise;
      }
      return {
        outcome: 'propose',
        body: { attempt },
      };
    },
  });
  const fixture = await setupRun({
    runId: 'run-concurrent-run-requests',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const first = fixture.scheduler.run(fixture.runId);
    await started.promise;
    let secondResolved = false;
    const second = fixture.scheduler.run(fixture.runId).then((result) => {
      secondResolved = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      secondResolved,
      false,
      'a second scheduler run resolved while the first still held the adapter turn',
    );

    release.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.status, 'completed', JSON.stringify(firstResult));
    assert.equal(secondResult.status, 'completed', JSON.stringify(secondResult));
    assert.equal(adapter.calls, 1);
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.equal(snapshot.run.turns.length, 1);
    assert.equal(snapshot.run.results.length, 1);
  } finally {
    release.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('permission_required_turn_is_included_in_cancel_termination', async () => {
  let cancellationCalls = 0;
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      throw new Error('permission-paused turn must not redispatch during cancellation');
    },
  });
  adapter.cancelTurn = async (turn) => {
    cancellationCalls += 1;
    return {
      ok: true,
      status: 'terminated',
      turn,
      termination: {
        exited: true,
        reason: 'permission host closed',
      },
    };
  };
  const fixture = await setupRun({
    runId: 'run-cancel-permission-required',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const turnId = 'turn-n1-permission-required';
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const run = state.run;
      const scheduler = run.scheduler;
      const currentNode = run.nodes[0];
      currentNode.status = 'permission_required';
      currentNode.attempt = 1;
      currentNode.wait = {
        turnId,
        attempt: 1,
        waitingOn: ['user'],
      };
      run.turns.push({
        turnId,
        nodeId: currentNode.nodeId,
        nodeRevision: currentNode.nodeRevision,
        participantId: currentNode.participantId,
        attempt: 1,
        sessionKey: currentNode.participantId,
        inputSnapshot: {
          planRevision: run.planRevision,
          messageIds: [],
          dependencyVersions: [],
        },
        status: 'permission_required',
        startedAt: new Date().toISOString(),
        callRef: 'call-permission-required',
      });
      scheduler.executionSlots[currentNode.participantId] = turnId;
      scheduler.blocked = {
        code: 'permission_required',
        message: 'exact user approval is required',
        waitingOn: ['user'],
        continueCondition: 'authorize or cancel',
        since: new Date().toISOString(),
      };
      run.status = 'blocked';
      run.blocked = structuredClone(scheduler.blocked);
      return {
        state,
        events: [{ type: 'permission_required_fixture' }],
      };
    });

    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-permission-required',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    assert.equal(cancellationCalls, 1);
    const snapshot = await fixture.scheduler.status(fixture.runId);
    const turn = snapshot.run.turns.find((item) => item.turnId === turnId);
    assert.equal(turn.status, 'cancelled', JSON.stringify(turn));
    assert.equal(turn.terminationEvidence.status, 'terminated');
    assert.equal(turn.terminationEvidence.termination.exited, true);
    assert.equal(
      snapshot.run.scheduler.executionSlots.a,
      undefined,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_requires_adapter_termination_evidence_and_blocks_late_results', async () => {
  const started = deferred();
  const release = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      started.resolve();
      await release.promise;
      return { outcome: 'wait' };
    },
  });
  const fixture = await setupRun({
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const running = fixture.scheduler.run(fixture.runId);
    await started.promise;
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-active-turn',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    assert.equal(
      adapter.events.some((event) => event.type === 'cancelTurn'),
      true,
    );
    release.resolve();
    await running;

    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.equal(snapshot.run.status, 'cancelled');
    assert.equal(snapshot.run.turns[0].status, 'cancelled');
    assert.equal(snapshot.run.results.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('node_cancel_preserves_global_scheduling_and_sibling_result_acceptance', async () => {
  const started = deferred();
  const release = deferred();
  const adapterA = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      started.resolve();
      await release.promise;
      return { outcome: 'propose', body: { node: 'a' } };
    },
  });
  const adapterB = createSyntheticAdapter({
    adapterId: 'b',
    script: async () => ({ outcome: 'propose', body: { node: 'b' } }),
  });
  const fixture = await setupRun({
    runId: 'run-node-cancel-sibling',
    participants: [participant('a'), participant('b')],
    nodes: [node('n1', 'a'), node('n2', 'b')],
    adapters: { a: adapterA, b: adapterB },
    limits: { maxConcurrent: 1 },
  });
  try {
    const running = fixture.scheduler.run(fixture.runId);
    await started.promise;
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: 'cancel-only-n1',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    release.resolve();
    await running;

    await fixture.scheduler.run(fixture.runId);
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.notEqual(snapshot.run.status, 'cancelling');
    assert.equal(snapshot.cancelled, undefined);
    assert.equal(adapterB.calls, 1);
    assert.equal(
      snapshot.run.results.some((result) => (
        result.nodeId === 'n2' && result.status === 'accepted'
      )),
      true,
    );
  } finally {
    release.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancelled_node_requires_replan_before_completion', async () => {
  const adapterA = createSyntheticAdapter({ adapterId: 'a' });
  const adapterB = createSyntheticAdapter({
    adapterId: 'b',
    script: async () => ({ outcome: 'propose', body: { completed: 'b' } }),
  });
  const fixture = await setupRun({
    runId: 'run-node-cancel-terminal',
    participants: [participant('a'), participant('b')],
    nodes: [node('n1', 'a'), node('n2', 'b')],
    adapters: { a: adapterA, b: adapterB },
  });
  try {
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: 'cancel-n1-terminal',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));

    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'required_node_cancelled');
    assert.deepEqual(result.blocked.waitingOn, ['n1']);
    const { run } = await fixture.scheduler.status(fixture.runId);
    assert.equal(run.nodes.find((item) => item.nodeId === 'n1').status, 'cancelled');
    assert.equal(run.nodes.find((item) => item.nodeId === 'n2').status, 'completed');
    assert.equal(adapterA.calls, 0);
    assert.equal(adapterB.calls, 1);

    const revised = await fixture.scheduler.plan({
      root: fixture.controlRoot, action: 'plan', runId: fixture.runId,
      expectedPlanRevision: 1, requestId: 'drop-cancelled-node',
      participants: [participant('a'), participant('b')],
      nodes: [node('n2', 'b')],
    });
    assert.equal(revised.status, 'completed', JSON.stringify(revised));
    assert.equal((await fixture.scheduler.run(fixture.runId)).status, 'completed');
    assert.equal(adapterB.calls, 1);
    const beforeReplay = await fixture.store.readBoundary(fixture.runId);
    const replay = await fixture.scheduler.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: 'cancel-n1-terminal',
    });
    assert.deepEqual(replay, cancelled);
    assert.deepEqual(await fixture.store.readBoundary(fixture.runId), beforeReplay);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('rejected_capture_cancel_does_not_persist_cancelling_state', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-rejected-capture-cancel',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.nodes[0].status = 'capturing';
      state.run.turns = [{
        turnId: 'turn-capturing-live',
        nodeId: 'n1',
        nodeRevision: 1,
        participantId: 'a',
        attempt: 1,
        status: 'capturing',
        runnerId: fixture.scheduler.runnerId,
      }];
      return { state };
    });
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-live-capture',
    });
    assert.equal(cancelled.status, 'blocked');
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.notEqual(snapshot.cancelling, true);
    assert.equal(snapshot.run.status, 'active');
    assert.equal(snapshot.run.turns[0].status, 'capturing');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('resume_reconciles_orphaned_capturing_and_cancelling_turns', async () => {
  for (const orphanedStatus of ['capturing', 'cancelling']) {
    const turnId = `turn-${orphanedStatus}-orphan`;
    const callRef = `call-${orphanedStatus}-orphan`;
    const adapter = createSyntheticAdapter({
      adapterId: 'a',
      script: async () => ({ outcome: 'propose', body: { recovered: orphanedStatus } }),
    });
    adapter.setStateProbe(() => ({
      status: 'terminated',
      callRef,
      evidence: {
        turnId,
        terminalStatus: 'interrupted',
      },
      termination: {
        exited: true,
        reason: 'old runner exited',
      },
    }));
    const fixture = await setupRun({
      runId: `run-orphan-${orphanedStatus}`,
      participants: [participant('a')],
      nodes: [node('n1', 'a')],
      adapters: { a: adapter },
    });
    try {
      await fixture.store.transact(fixture.runId, {}, (state) => {
        state.run.nodes[0].status = orphanedStatus;
        state.run.turns = [{
          turnId,
          nodeId: 'n1',
          nodeRevision: 1,
          participantId: 'a',
          attempt: 1,
          status: orphanedStatus,
          runnerId: 'crashed-runner',
          sessionKey: 'a',
          callRef,
        }];
        state.run.scheduler.dispatchIntents.push({
          dispatchId: `dispatch-${turnId}`,
          turnId,
          nodeId: 'n1',
          participantId: 'a',
          runnerId: 'crashed-runner',
          callRef,
        });
        return { state };
      });
      const resumed = await fixture.scheduler.resume(fixture.runId, {
        requestId: `resume-${orphanedStatus}-orphan`,
      });
      assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
      assert.equal(adapter.calls, 1);
      const snapshot = await fixture.scheduler.status(fixture.runId);
      assert.equal(snapshot.run.turns[0].status, 'cancelled');
      assert.equal(snapshot.run.results.filter((item) => item.status === 'accepted').length, 1);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test('cancelled_run_cannot_resume_without_a_binding', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-cancelled-resume',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.cancelled = true;
      state.run.status = 'cancelled';
      return { state };
    });
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      requestId: 'resume-cancelled-run',
    });
    assert.equal(resumed.status, 'blocked');
    assert.equal(resumed.blocked.code, 'run_cancelled');
    const snapshot = await fixture.scheduler.status(fixture.runId);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.cancelled, true);
    assert.equal(snapshot.run.status, 'cancelled');
    assert.equal(adapter.calls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_replay_preserves_committed_run_and_boundary', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-cancel-replay-state',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const options = { requestId: 'cancel-replay-state' };
    const first = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(first.status, 'completed');
    const before = await fixture.store.recover(fixture.runId);

    const replay = await fixture.scheduler.cancel(fixture.runId, options);
    const after = await fixture.store.recover(fixture.runId);
    assert.deepEqual(replay, first);
    assert.equal(after.state.run.status, 'cancelled');
    assert.equal(after.state.cancelling, false);
    assert.deepEqual(after.boundary, before.boundary);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_rejects_completed_run_without_rewriting_state', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({ outcome: 'propose', body: { completed: true } }),
  });
  const fixture = await setupRun({
    runId: 'run-cancel-after-completion',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const completed = await fixture.scheduler.run(fixture.runId);
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    const before = await fixture.store.recover(fixture.runId);

    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-completed-run',
    });
    assert.equal(cancelled.status, 'rejected', JSON.stringify(cancelled));
    assert.equal(cancelled.code, 'run_completed', JSON.stringify(cancelled));

    const after = await fixture.store.recover(fixture.runId);
    assert.deepEqual(after.state, before.state);
    assert.deepEqual(after.boundary, before.boundary);
    assert.equal(
      adapter.events.filter((event) => event.type === 'cancelTurn').length,
      0,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_replay_repairs_a_legacy_polluted_cancellation', async () => {
  const fixture = await setupRun({
    runId: 'run-cancel-recover-polluted',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: createSyntheticAdapter({ adapterId: 'a' }) },
  });
  try {
    const options = { requestId: 'cancel-recover-polluted' };
    const cancelled = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(cancelled.status, 'completed');
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.cancelling = true;
      state.run.status = 'cancelling';
      return { state };
    });
    assert.deepEqual(await fixture.scheduler.cancel(fixture.runId, options), cancelled);
    const repaired = await fixture.store.recover(fixture.runId);
    assert.equal(repaired.state.cancelled, true);
    assert.equal(repaired.state.cancelling, false);
    assert.equal(repaired.state.run.status, 'cancelled');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_replay_repairs_polluted_cancellation_for_run_status_variants', async () => {
  for (const pollutedStatus of ['blocked', 'active']) {
    const fixture = await setupRun({
      runId: `run-cancel-repair-${pollutedStatus}`,
      participants: [participant('a')],
      nodes: [node('n1', 'a')],
      adapters: { a: createSyntheticAdapter({ adapterId: 'a' }) },
    });
    try {
      const options = { requestId: `cancel-repair-${pollutedStatus}` };
      const cancelled = await fixture.scheduler.cancel(fixture.runId, options);
      assert.equal(cancelled.status, 'completed');
      await fixture.store.transact(fixture.runId, {}, (state) => {
        state.cancelling = true;
        state.run.status = pollutedStatus;
        return { state };
      });

      assert.deepEqual(await fixture.scheduler.cancel(fixture.runId, options), cancelled);
      const repaired = await fixture.store.recover(fixture.runId);
      assert.equal(repaired.state.cancelled, true, pollutedStatus);
      assert.equal(repaired.state.cancelling, false, pollutedStatus);
      assert.equal(repaired.state.run.status, 'cancelled', pollutedStatus);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test('replanning_a_cancelled_run_preserves_terminal_state', async () => {
  const participants = [participant('a')];
  const nodes = [node('n1', 'a')];
  const fixture = await setupRun({
    runId: 'run-replan-cancelled',
    participants,
    nodes,
    adapters: { a: createSyntheticAdapter({ adapterId: 'a' }) },
  });
  try {
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-before-replan',
    });
    assert.equal(cancelled.status, 'completed');
    const before = await fixture.store.recover(fixture.runId);

    const replanned = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: before.state.run.planRevision,
      participants,
      nodes,
      requestId: 'replan-after-cancel',
    });
    assert.equal(replanned.status, 'rejected', JSON.stringify(replanned));
    assert.equal(replanned.code, 'run_cancelled', JSON.stringify(replanned));

    const after = await fixture.store.recover(fixture.runId);
    assert.equal(after.state.cancelled, true);
    assert.equal(after.state.cancelling, false);
    assert.equal(after.state.run.status, 'cancelled');
    assert.equal(after.state.run.planRevision, before.state.run.planRevision);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('resume_probe_cannot_revive_a_run_cancelled_during_the_probe', async () => {
  const probeStarted = deferred();
  const probeReleased = deferred();
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.setStateProbe(async () => {
    probeStarted.resolve();
    await probeReleased.promise;
    return {
      status: 'terminated',
      callRef: 'old-call',
      evidence: {
        turnId: 'old-turn',
        terminalStatus: 'completed',
      },
      termination: {
        exited: true,
        reason: 'fixture exit',
      },
    };
  });
  const fixture = await setupRun({
    runId: 'run-resume-racing-cancel',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let resuming;
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.nodes[0].status = 'effect_unknown';
      state.run.turns = [{
        turnId: 'old-turn',
        nodeId: 'n1',
        nodeRevision: 1,
        participantId: 'a',
        status: 'effect_unknown',
        callRef: 'old-call',
        attempt: 1,
      }];
      return { state };
    });
    resuming = fixture.scheduler.resume(fixture.runId, { requestId: 'resume-racing-cancel' });
    await Promise.race([
      probeStarted.promise,
      resuming.then((receipt) => assert.fail(`resume did not probe: ${JSON.stringify(receipt)}`)),
    ]);
    const cancelled = await fixture.scheduler.cancel(fixture.runId, { requestId: 'cancel-wins' });
    assert.equal(cancelled.status, 'completed');
    const before = await fixture.store.recover(fixture.runId);

    probeReleased.resolve();
    const resumed = await resuming;
    const after = await fixture.store.recover(fixture.runId);
    assert.equal(resumed.status, 'blocked');
    assert.equal(resumed.blocked.code, 'run_cancelled');
    assert.equal(after.state.run.status, 'cancelled');
    assert.equal(after.state.run.turns[0].status, 'cancelled');
    assert.deepEqual(after.state, before.state);
    assert.equal(adapter.calls, 0);
  } finally {
    probeReleased.resolve();
    await resuming?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('resume_without_probe_checks_cancellation_inside_its_commit', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-resume-before-cancel-commit',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const transact = fixture.store.transact.bind(fixture.store);
    fixture.store.transact = async (...args) => {
      fixture.store.transact = transact;
      const cancelled = await fixture.scheduler.cancel(fixture.runId, { requestId: 'cancel-before-resume' });
      assert.equal(cancelled.status, 'completed');
      return transact(...args);
    };
    const resumed = await fixture.scheduler.resume(fixture.runId, { requestId: 'resume-no-probe' });
    assert.equal(resumed.status, 'blocked');
    assert.equal(resumed.blocked.code, 'run_cancelled');
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(adapter.calls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('expired_turn_budget_and_stale_late_results_fail_closed', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { outcome: 'wait' };
    },
  });
  const fixture = await setupRun({
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    limits: { maxTurns: 1, noProgressMs: 0 },
  });
  try {
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'blocked');
    assert.ok(result.blocked, JSON.stringify(result));
    assert.equal(result.blocked.code, 'turn_budget_exhausted');
    const snapshot = await fixture.scheduler.status(fixture.runId);
    const turn = snapshot.run.turns[0];
    const stale = await fixture.scheduler.report({
      root: fixture.controlRoot,
      action: 'report',
      runId: fixture.runId,
      nodeId: turn.nodeId,
      attempt: turn.attempt,
      turnId: turn.turnId,
      outcome: 'propose',
      requestId: 'stale-after-budget',
    });
    assert.equal(stale.status, 'rejected');
    assert.equal(stale.code, 'stale_turn');
    assert.equal(snapshot.run.results.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('stale_root_binding_generation_cannot_start_a_new_adapter_side_effect', async () => {
  const root = await makeRoot();
  const runId = 'run-stale-binding';
  const task = 'T910';
  try {
    const {
      CollabStore,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    await mkdir(path.join(root, '.relay', 'claims'), { recursive: true });
    const originalLock = {
      version: 2,
      holder: 'fixture-model',
      token: 'fixture-generation-1',
      acquiredAt: '2026-12-10T00:00:00.000Z',
      ttlMinutes: 240,
    };
    await writeFile(
      path.join(root, '.relay', 'claims', `${task}.lock`),
      `${JSON.stringify(originalLock)}\n`,
      'utf8',
    );
    const executionRoot = path.join(root, '.relay', 'worktrees', task);
    await mkdir(executionRoot, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', `relay/${task}`, executionRoot]);
    const claimGeneration = await readClaimGeneration(root, task);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const controlRoot = await realpath(root);
    const participants = [participant('a', 'claude-code')];
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot,
        mode: 'worktree',
        task,
        initiatorId: 'initiator-1',
        planRevision: 0,
        currentCandidateId: null,
        constraints: {
          ...constraintsFor(participants),
          allowedModes: ['worktree', 'result'],
        },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
        claimGeneration,
      },
      sequence: 0,
      acceptedCommands: {},
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot,
      runId,
      mode: 'worktree',
      task,
      initiatorId: 'initiator-1',
      executionRoot,
      executionBranch: `relay/${task}`,
      baseSha: 'a'.repeat(40),
      claimGeneration,
    });
    let calls = 0;
    const adapter = createClaudeAdapter({
      binary: '/fixture/official-claude',
      profile: {
        status: 'ready',
        verified: true,
        version: '2.1.325',
        evidenceRef: 'fixture://official-claude-stale-binding',
        models: ['fixture-model'],
        catalogEvidenceRef: 'fixture://official-claude-catalog',
        modelEfforts: {
          'fixture-model': ['low'],
        },
        defaultModel: 'fixture-model',
        defaultEffort: 'low',
        effectiveConfigurations: [{
          model: 'fixture-model',
          effort: 'low',
          evidenceRef: 'fixture://official-claude-configuration',
        }],
        supportsEffort: true,
        efforts: ['low'],
      },
      runCommand: async (invocation) => {
        calls += 1;
        const sessionArgIndex = invocation.args.indexOf('--session-id');
        const sessionId = sessionArgIndex >= 0
          ? invocation.args[sessionArgIndex + 1]
          : 'stale-root-official-session';
        return {
          exitCode: 0,
          signal: null,
          stdout: [
            {
              type: 'session.started',
              session_id: sessionId,
            },
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: sessionId,
              uuid: '00000000-0000-4000-8000-000000000910',
              duration_ms: 0,
              duration_api_ms: 0,
              num_turns: 1,
              stop_reason: null,
              total_cost_usd: 0,
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                cache_creation: null,
                server_tool_use: null,
                service_tier: null,
              },
              modelUsage: {},
              permission_denials: [],
              result: JSON.stringify({
                outcome: 'propose',
                body: { shouldNotRun: true },
              }),
            },
            { type: 'turn.completed' },
          ].map((event) => JSON.stringify(event)).join('\n') + '\n',
          stderr: '',
        };
      },
    });
    const workspacePath = path.join(
      root,
      '.relay',
      'collab',
      runId,
      'worktrees',
      'n1',
    );
    const worktreeManager = {
      async createWriterWorktree(request) {
        await mkdir(workspacePath, { recursive: true });
        const tempRoot = path.join(workspacePath, '.tmp');
        await mkdir(tempRoot, { recursive: true });
        const fenceRecord = {
          version: 1,
          verified: true,
          backend: 'sandbox-exec',
          workspaceRoot: workspacePath,
          tempRoot,
          writeScope: request.writeScope,
          userId: request.userId,
          grantVersion: request.grantVersion,
          network: false,
          networkPolicy: 'denied',
        };
        const executionFence = {
          ...fenceRecord,
          wrapInvocation({ binary, args }) {
            return { binary, args: [...args], argv: [binary, ...args] };
          },
          toRecord() {
            return structuredClone(fenceRecord);
          },
        };
        return {
          ok: true,
          status: 'ready',
          worktree: {
            runId: request.runId,
            nodeId: request.nodeId,
            mode: 'worktree',
            path: workspacePath,
            absolutePath: workspacePath,
            baseSha: request.baseSha,
            executionRoot: request.executionRoot,
            executionBranch: request.executionBranch,
            writeScope: request.writeScope,
            executionFence,
            status: 'active',
          },
        };
      },
      async captureTurnOutput({ capability }) {
        const facts = store.captureVerifier.read(capability);
        const artifactId = `artifact-${'b'.repeat(24)}`;
        return {
          ok: true,
          artifactId,
          artifact: {
            artifactId,
            runId: facts.runId,
            nodeId: facts.nodeId,
            turnId: facts.turnId,
            ref: {
              kind: 'git_tree',
              source: 'output',
              baseSha: facts.baseSha,
              executionRoot: facts.executionRoot,
              executionBranch: facts.executionBranch,
              grantVersion: facts.grantVersion,
              planRevision: facts.planRevision,
              nodeRevision: facts.nodeRevision,
              attempt: facts.attempt,
              inputSnapshot: facts.inputSnapshot,
              resultId: facts.resultId,
              resultDigest: facts.resultDigest,
              resolvedTree: 'c'.repeat(40),
              durableRef: `refs/relay/collab/${runId}/artifacts/${artifactId}`,
            },
            sha256: `sha256:${'d'.repeat(64)}`,
            bytes: 1,
          },
        };
      },
      async verifyArtifact({ artifactId }) {
        return {
          ok: true,
          artifactId,
          resolvedTree: 'c'.repeat(40),
        };
      },
    };
    const scheduler = new CollabScheduler({
      store,
      adapters: { a: adapter },
      worktreeManager,
    });
    const planned = await scheduler.plan({
      root: controlRoot,
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes: [node('n1', 'a')],
      requestId: 'stale-binding-plan',
    });
    assert.equal(planned.status, 'completed', JSON.stringify(planned));
    await writeFile(
      path.join(root, '.relay', 'claims', `${task}.lock`),
      `${JSON.stringify({ ...originalLock, token: 'fixture-generation-2' })}\n`,
      'utf8',
    );

    const result = await scheduler.run(runId);
    assert.equal(result.status, 'blocked');
    assert.equal(result.blocked.code, 'stale_claim_generation');
    assert.equal(calls, 0);

    await writeFile(
      path.join(root, '.relay', 'claims', `${task}.lock`),
      `${JSON.stringify(originalLock)}\n`,
      'utf8',
    );
    const recovered = await scheduler.resume(runId, {
      nodeId: 'n1',
      requestId: 'resume-after-binding-repair',
    });
    assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
    assert.equal(calls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent_report_and_unknown_cancel_converge_on_effect_unknown', async () => {
  const started = deferred();
  const turnRelease = deferred();
  const cancelStarted = deferred();
  const cancelRelease = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      started.resolve();
      await turnRelease.promise;
      return { outcome: 'propose', body: { late: true } };
    },
  });
  adapter.cancelTurn = async (turn) => {
    adapter.events.push({ type: 'cancelTurn', callRef: turn.callRef || null });
    cancelStarted.resolve();
    await cancelRelease.promise;
    return {
      status: 'unknown',
      callRef: turn.callRef || 'call-a-1',
      evidence: 'process state unavailable',
    };
  };
  const fixture = await setupRun({
    runId: 'run-report-cancel-race',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    const running = fixture.scheduler.run(fixture.runId);
    await started.promise;
    const beforeCancel = await fixture.scheduler.status(fixture.runId);
    const turn = beforeCancel.run.turns.find((item) => item.status === 'active');
    assert.ok(turn);
    const cancelling = fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-unknown-race',
    });
    await cancelStarted.promise;
    const racedReport = await fixture.scheduler.report({
      root: fixture.controlRoot,
      action: 'report',
      runId: fixture.runId,
      nodeId: 'n1',
      attempt: turn.attempt,
      turnId: turn.turnId,
      outcome: 'propose',
      requestId: 'report-during-cancel',
    });
    assert.equal(racedReport.status, 'rejected');
    assert.equal(racedReport.code, 'stale_turn');
    cancelRelease.resolve();
    const cancelled = await cancelling;
    assert.equal(cancelled.status, 'blocked');
    assert.equal(cancelled.blocked.code, 'effect_unknown');
    turnRelease.resolve();
    await running;

    const paused = await fixture.scheduler.status(fixture.runId);
    const unknownTurn = paused.run.turns.find((item) => item.turnId === turn.turnId);
    assert.equal(unknownTurn.status, 'effect_unknown');
    assert.equal(
      unknownTurn.unknownReason.includes('cancellation'),
      true,
      JSON.stringify(unknownTurn),
    );
    assert.equal(unknownTurn.terminationEvidence.status, 'unknown');
    assert.equal(paused.run.results.length, 0);

    adapter.setStateProbe((observedCallRef) => ({
      status: 'terminated',
      callRef: observedCallRef,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'completed',
      },
      termination: {
        exited: true,
        reason: 'fixture terminated',
      },
    }));
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-after-unknown-cancel',
    });
    assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
    assert.equal(resumed.blocked.code, 'run_cancelled');
    assert.equal(adapter.calls, 1);
    assert.equal(
      adapter.events.filter((event) => event.type === 'probeTurn').length,
      1,
    );
    const pending = await fixture.store.recover(fixture.runId);
    assert.equal(pending.state.cancelling, true);
    assert.equal(pending.state.run.turns[0].status, 'effect_unknown');

    adapter.cancelTurn = async (cancelledTurn) => ({
      ok: true,
      status: 'terminated',
      callRef: cancelledTurn.callRef,
      evidence: {
        turnId: cancelledTurn.turnId,
        terminalStatus: 'completed',
      },
      termination: {
        exited: true,
        reason: 'fixture proved termination',
      },
    });
    const retried = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-unknown-race',
    });
    assert.equal(retried.status, 'completed', JSON.stringify(retried));
    assert.equal(adapter.calls, 1);
    assert.equal((await fixture.store.recover(fixture.runId)).state.run.status, 'cancelled');
  } finally {
    cancelRelease.resolve();
    turnRelease.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('post_adapter_persistence_failure_is_recorded_as_effect_unknown_with_call_ref', async () => {
  let nextFault = null;
  const faults = {
    nextFault: () => {
      const value = nextFault;
      nextFault = null;
      return value;
    },
  };
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => {
      if (attempt === 1) nextFault = 'afterLedgerSync';
      return {
        outcome: 'propose',
        body: { persisted: false },
      };
    },
  });
  const fixture = await setupRun({
    runId: 'run-post-effect-persistence-failure',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    faults,
  });
  try {
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'effect_unknown');
    assert.equal(adapter.calls, 1);
    const paused = await fixture.scheduler.status(fixture.runId);
    const turn = paused.run.turns.find((item) => item.nodeId === 'n1');
    assert.equal(turn.status, 'effect_unknown');
    assert.equal(turn.callRef, 'call-a-1');
    assert.match(turn.unknownReason, /ledger|boundary|persist/i);
    assert.equal(paused.run.results.length, 0);

    adapter.setStateProbe(() => ({
      status: 'terminated',
      callRef: 'call-a-1',
      evidence: {
        turnId: 'turn-n1-r1-a1',
        terminalStatus: 'completed',
      },
      termination: {
        exited: true,
        reason: 'fixture terminated',
      },
    }));
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-after-persistence-failure',
    });
    assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
    assert.equal(resumed.blocked.code, 'effect_unknown');
    assert.equal(adapter.calls, 1);
    const afterResume = await fixture.scheduler.status(fixture.runId);
    assert.equal(afterResume.run.results.length, 0);
    assert.equal(afterResume.run.turns[0].status, 'effect_unknown');
    assert.equal(afterResume.run.turns[0].callRef, 'call-a-1');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('committed_report_ack_loss_replays_receipt_without_unknown_or_duplicate_result', async () => {
  let nextFault = null;
  const faults = {
    nextFault: () => {
      const value = nextFault;
      nextFault = null;
      return value;
    },
  };
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => {
      if (attempt === 1) nextFault = 'afterBoundaryBeforeAck';
      return {
        outcome: 'propose',
        body: { attempt },
      };
    },
  });
  const fixture = await setupRun({
    runId: 'run-report-ack-loss',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    faults,
  });
  try {
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(adapter.calls, 1);
    const completed = await fixture.scheduler.status(fixture.runId);
    assert.equal(completed.run.turns[0].status, 'completed');
    assert.equal(completed.run.results.filter((item) => item.status === 'accepted').length, 1);
    assert.equal(completed.run.results[0].nodeRevision, 1);
    assert.equal(completed.run.blocked, null);

    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-after-committed-ack-loss',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapter.calls, 1);
    const afterResume = await fixture.scheduler.status(fixture.runId);
    assert.equal(afterResume.run.results.filter((item) => item.status === 'accepted').length, 1);
    assert.deepEqual(
      afterResume.run.turns.map((turn) => turn.status),
      ['completed'],
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('ack_loss_after_concurrent_replan_preserves_committed_turn_and_invalidated_result', async () => {
  let nextFault = null;
  const faults = {
    nextFault: () => {
      const value = nextFault;
      nextFault = null;
      return value;
    },
  };
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      nextFault = 'afterBoundaryBeforeAck';
      return {
        outcome: 'propose',
        body: { committed: true },
      };
    },
  });
  const fixture = await setupRun({
    runId: 'run-report-ack-loss-replan',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    faults,
  });
  const originalTransact = fixture.store.transact.bind(fixture.store);
  let interleaved = false;
  fixture.store.transact = async (runId, options, updater) => {
    try {
      return await originalTransact(runId, options, updater);
    } catch (error) {
      if (!interleaved && error?.boundaryCommitted === true) {
        interleaved = true;
        const planned = await fixture.scheduler.plan({
          root: fixture.controlRoot,
          action: 'plan',
          runId: fixture.runId,
          expectedPlanRevision: 1,
          participants: [participant('a')],
          nodes: [],
          requestId: 'replan-between-report-boundary-and-ack-handler',
        });
        assert.equal(planned.status, 'completed', JSON.stringify(planned));
        assert.equal(planned.details.planRevision, 2);
      }
      throw error;
    }
  };
  try {
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'no_runnable_nodes');
    assert.equal(adapter.calls, 1);

    const recovered = await fixture.store.recover(fixture.runId);
    const run = recovered.state.run;
    assert.equal(run.planRevision, 2);
    assert.equal(run.turns.length, 1);
    assert.equal(run.turns[0].status, 'completed');
    assert.equal(run.turns[0].nodeRevision, 1);
    assert.equal(run.results.length, 1);
    assert.equal(run.results[0].status, 'invalidated');
    assert.equal(run.results[0].turnId, run.turns[0].turnId);
    assert.notEqual(run.blocked?.code, 'effect_unknown');
    const reportReceipts = [...recovered.receipts.values()]
      .map((entry) => entry.receipt)
      .filter((receipt) => (
        receipt.action === 'report'
        && receipt.details?.turnId === run.turns[0].turnId
      ));
    assert.equal(reportReceipts.length, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('resume_repairs_an_already_accepted_turn_before_probe_or_redispatch', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({ outcome: 'propose', body: { once: true } }),
  });
  const fixture = await setupRun({
    runId: 'run-resume-accepted-repair',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const run = state.run;
      const scheduler = run.scheduler;
      run.status = 'blocked';
      run.blocked = {
        code: 'effect_unknown',
        message: 'legacy inconsistent state',
        waitingOn: [],
        continueCondition: 'resume',
        since: new Date(0).toISOString(),
      };
      scheduler.blocked = structuredClone(run.blocked);
      run.turns[0].status = 'effect_unknown';
      run.nodes[0].status = 'effect_unknown';
      return { state, events: [{ type: 'fixture_legacy_inconsistent_state' }] };
    });

    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-repair-accepted',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapter.calls, 1);
    const repaired = await fixture.scheduler.status(fixture.runId);
    assert.equal(repaired.run.turns[0].status, 'completed');
    assert.equal(repaired.run.nodes[0].status, 'completed');
    assert.equal(repaired.run.results.filter((item) => item.status === 'accepted').length, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('input_refs_alone_invalidate_downstream_results_and_project_stale_inbox_results', async () => {
  const participants = [participant('a'), participant('b'), participant('c')];
  const adapters = {
    a: createSyntheticAdapter({
      adapterId: 'a',
      script: async () => ({ outcome: 'propose', body: { stage: 'upstream' } }),
    }),
    b: createSyntheticAdapter({
      adapterId: 'b',
      script: async () => ({ outcome: 'propose', body: { stage: 'input-ref-only' } }),
    }),
    c: createSyntheticAdapter({
      adapterId: 'c',
      script: async () => ({ outcome: 'propose', body: { stage: 'unrelated' } }),
    }),
  };
  const nodes = [
    node('n1', 'a'),
    node('n2', 'b', { dependsOn: [], inputRefs: ['n1'] }),
    node('n3', 'c'),
  ];
  const fixture = await setupRun({
    runId: 'run-input-refs-only',
    participants,
    nodes,
    adapters,
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    const revised = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes: [
        node('n1', 'a', { nodeRevision: 2 }),
        node('n2', 'b', { dependsOn: [], inputRefs: ['n1'] }),
        node('n3', 'c'),
      ],
      requestId: 'input-refs-only-revision',
    });
    assert.equal(revised.status, 'completed', JSON.stringify(revised));
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.equal(snapshot.run.results.find((item) => item.nodeId === 'n1').status, 'invalidated');
    assert.equal(snapshot.run.results.find((item) => item.nodeId === 'n2').status, 'invalidated');
    assert.equal(snapshot.run.results.find((item) => item.nodeId === 'n3').status, 'accepted');
    const inbox = await fixture.scheduler.inbox({
      root: fixture.controlRoot,
      action: 'inbox',
      runId: fixture.runId,
      recipient: 'initiator-1',
      limit: 20,
    });
    const n2Delivery = inbox.details.items.find((item) => (
      item.kind === 'turn_result' && item.resultId === snapshot.run.results.find(
        (result) => result.nodeId === 'n2',
      ).resultId
    ));
    assert.ok(n2Delivery, JSON.stringify(inbox));
    assert.equal(n2Delivery.result.status, 'invalidated');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('relevant_messages_reset_no_progress_and_non_finite_limits_are_rejected', async () => {
  let now = 0;
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => attempt === 1
      ? { outcome: 'wait' }
      : { outcome: 'propose', body: { woke: true } },
  });
  const fixture = await setupRun({
    runId: 'run-relevant-wake-budget',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    limits: { noProgressMs: 1_000 },
  });
  fixture.scheduler.now = () => now;
  try {
    await fixture.scheduler.run(fixture.runId);
    now = 900;
    await fixture.scheduler.send({
      root: fixture.controlRoot,
      action: 'send',
      runId: fixture.runId,
      to: 'a',
      body: JSON.stringify({ relevant: true }),
      requestId: 'relevant-message-resets-budget',
    }, { from: 'initiator-1' });
    const afterWake = await fixture.scheduler.status(fixture.runId);
    assert.equal(
      Date.parse(afterWake.run.scheduler.noProgressSince),
      now,
      JSON.stringify(afterWake.run.scheduler),
    );
    now = 1_000;
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'completed', JSON.stringify(result));

    for (const limits of [
      { maxConcurrent: Number.NaN },
      { maxTurns: Number.POSITIVE_INFINITY },
      { noProgressMs: -1 },
    ]) {
      assert.throws(
        () => new fixture.scheduler.constructor({
          store: fixture.store,
          limits,
        }),
        /maxConcurrent|maxTurns|noProgressMs/,
      );
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('resume_and_replan_reset_no_progress_budget_so_work_can_continue', async () => {
  let now = 0;
  const resumeAdapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => attempt === 1
      ? { outcome: 'wait' }
      : { outcome: 'propose', body: { resumed: true } },
  });
  const resumeFixture = await setupRun({
    runId: 'run-no-progress-resume',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: resumeAdapter },
    limits: { noProgressMs: 10 },
  });
  const replanAdapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({ outcome: 'wait' }),
  });
  const replanFixture = await setupRun({
    runId: 'run-no-progress-replan',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: replanAdapter },
    limits: { noProgressMs: 10 },
  });
  resumeFixture.scheduler.now = () => now;
  replanFixture.scheduler.now = () => now;
  try {
    assert.equal((await resumeFixture.scheduler.run(resumeFixture.runId)).status, 'waiting');
    now = 20;
    const blocked = await resumeFixture.scheduler.run(resumeFixture.runId);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.blocked.code, 'no_progress');
    now = 100;
    const resumed = await resumeFixture.scheduler.resume(resumeFixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-after-no-progress',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(resumeAdapter.calls, 2);

    now = 0;
    assert.equal((await replanFixture.scheduler.run(replanFixture.runId)).status, 'waiting');
    now = 20;
    const replanBlocked = await replanFixture.scheduler.run(replanFixture.runId);
    assert.equal(replanBlocked.status, 'blocked');
    assert.equal(replanBlocked.blocked.code, 'no_progress');
    now = 100;
    const revised = await replanFixture.scheduler.plan({
      root: replanFixture.controlRoot,
      action: 'plan',
      runId: replanFixture.runId,
      expectedPlanRevision: 1,
      participants: [participant('a')],
      nodes: [node('n1', 'a', { nodeRevision: 2 })],
      requestId: 'replan-resets-no-progress',
    });
    assert.equal(revised.status, 'completed', JSON.stringify(revised));
    const afterReplan = await replanFixture.scheduler.run(replanFixture.runId);
    assert.notEqual(afterReplan.status, 'blocked', JSON.stringify(afterReplan));
    assert.equal(replanAdapter.calls, 2);
  } finally {
    await rm(resumeFixture.root, { recursive: true, force: true });
    await rm(replanFixture.root, { recursive: true, force: true });
  }
});

test('rebuild_mode_history_owner_and_actual_dispatch_mode_are_persisted', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    resumeSupported: false,
    script: async ({ attempt }) => {
      if (attempt === 1) {
        const error = new Error('dispatch result was persisted ambiguously');
        error.sideEffect = 'unknown';
        error.callRef = 'call-a-1';
        throw error;
      }
      return { outcome: 'propose', body: { rebuilt: true } };
    },
  });
  const fixture = await setupRun({
    runId: 'run-rebuild-history',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.scheduler.run(fixture.runId);
    adapter.setStateProbe(() => ({
      status: 'terminated',
      callRef: 'call-a-1',
      evidence: {
        turnId: 'turn-n1-r1-a1',
        terminalStatus: 'interrupted',
      },
      termination: {
        exited: true,
        reason: 'fixture terminated',
      },
    }));
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-with-rebuild',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    const snapshot = await fixture.scheduler.status(fixture.runId);
    const rebuiltTurn = snapshot.run.turns.find((item) => item.attempt === 2);
    const rebuiltIntent = snapshot.run.scheduler.dispatchIntents.find(
      (item) => item.turnId === rebuiltTurn.turnId,
    );
    assert.equal(rebuiltTurn.sessionMode, 'rebuild');
    assert.equal(rebuiltTurn.historyMode, 'authorized-current');
    assert.equal(rebuiltTurn.historyOwner, 'a');
    assert.equal(rebuiltIntent.sessionMode, 'rebuild');
    assert.equal(rebuiltIntent.historyMode, 'authorized-current');
    assert.equal(rebuiltIntent.historyOwner, 'a');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('new_scheduler_process_pauses_orphaned_active_dispatch_before_redispatch', async () => {
  let calls = 0;
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      calls += 1;
      return { outcome: 'propose', body: { resumed: true } };
    },
  });
  const fixture = await setupRun({
    runId: 'run-orphaned-active-dispatch',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const run = state.run;
      const schedulerState = run.scheduler;
      const activeTurn = {
        turnId: 'turn-orphaned-active',
        nodeId: 'n1',
        nodeRevision: 1,
        participantId: 'a',
        attempt: 1,
        sessionKey: 'a',
        runnerId: 'dead-scheduler-process',
        inputSnapshot: {
          planRevision: 1,
          nodeRevision: 1,
          grantVersion: 1,
          dependencyVersions: [],
          messageIds: [],
        },
        status: 'active',
        startedAt: new Date().toISOString(),
        callRef: 'call-orphaned',
      };
      run.turns.push(activeTurn);
      run.nodes[0].status = 'running';
      run.nodes[0].attempt = 1;
      schedulerState.executionSlots.a = activeTurn.turnId;
      schedulerState.dispatchIntents.push({
        dispatchId: 'dispatch-orphaned',
        turnId: activeTurn.turnId,
        nodeId: 'n1',
        participantId: 'a',
        attempt: 1,
        sessionMode: 'open',
        callRef: activeTurn.callRef,
      });
      return { state, events: [{ type: 'fixture_orphan_created' }] };
    });
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const nextProcess = new CollabScheduler({
      store: new fixture.store.constructor({ controlRoot: fixture.root }),
      adapters: { a: adapter },
    });
    const paused = await nextProcess.run(fixture.runId);
    assert.equal(paused.status, 'blocked', JSON.stringify(paused));
    assert.equal(paused.blocked.code, 'effect_unknown');
    assert.equal(calls, 0);
    const state = await nextProcess.status(fixture.runId);
    const orphan = state.run.turns.find((item) => item.turnId === 'turn-orphaned-active');
    assert.equal(orphan.status, 'effect_unknown');
    assert.equal(orphan.callRef, 'call-orphaned');

    adapter.setStateProbe(() => ({
      status: 'terminated',
      callRef: 'call-orphaned',
      evidence: {
        turnId: 'turn-orphaned-active',
        terminalStatus: 'interrupted',
      },
      termination: {
        exited: true,
        reason: 'fixture terminated',
      },
    }));
    const resumed = await nextProcess.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-orphaned-active',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(calls, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// --- t088-cancel-intent regressions ---
const seedActiveCancelTurns = async (fixture, targets) => {
  await fixture.store.transact(fixture.runId, {}, (state) => {
    const run = state.run;
    const scheduler = run.scheduler;
    for (const { turnId, nodeId, participantId, runnerId = fixture.scheduler.runnerId } of targets) {
      const current = run.nodes.find((item) => item.nodeId === nodeId);
      const dispatchId = `dispatch-${turnId}`;
      current.status = 'running';
      current.attempt = 1;
      run.turns.push({
        turnId,
        dispatchId,
        nodeId,
        nodeRevision: current.nodeRevision,
        participantId,
        sessionKey: participantId,
        runnerId,
        attempt: 1,
        status: 'active',
        startedAt: new Date().toISOString(),
        callRef: `call-${turnId}`,
      });
      scheduler.dispatchIntents.push({
        dispatchId,
        turnId,
        nodeId,
        participantId,
        attempt: 1,
        runnerId,
        callRef: `call-${turnId}`,
      });
      scheduler.executionSlots[participantId] = turnId;
    }
    return { state };
  });
};

test('missing_live_session_does_not_prove_isolation', async () => {
  let cancelCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.cancelTurn = async () => {
    cancelCalls += 1;
    return {
      ok: false,
      status: 'invalid_request',
      code: 'unknown_turn',
      message: 'turn is not bound to an open adapter session',
    };
  };
  const fixture = await setupRun({
    runId: 'run-cancel-no-live-adapter-session',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let child = null;
  let childExited = null;
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const witness = path.join(fixture.root, 'surviving-child.witness');
    child = spawn(process.execPath, [
      '-e',
      [
        "const { writeFileSync } = require('node:fs');",
        `const witness = ${JSON.stringify(witness)};`,
        'writeFileSync(witness, String(Date.now()));',
        "setInterval(() => writeFileSync(witness, String(Date.now())), 20);",
      ].join(' '),
    ], {
      stdio: 'ignore',
    });
    childExited = new Promise((resolve) => child.once('exit', resolve));

    const waitFor = async (check) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        try {
          return await check();
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      throw new Error('timed out waiting for a fixture child');
    };
    await waitFor(async () => {
      await access(witness);
      return true;
    });
    const firstStamp = await readFile(witness, 'utf8');

    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: new fixture.store.constructor({ controlRoot: fixture.root }),
      adapters: { a: adapter },
    });
    adapter.setStateProbe((callRef) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return {
          ok: true,
          status: 'terminated',
          callRef,
          evidence: {
            turnId: 'turn-n1',
            terminalStatus: 'completed',
          },
          termination: {
            exited: true,
            reason: 'fixture child exited',
          },
        };
      }
      return {
        ok: false,
        status: 'unknown',
        callRef,
        evidence: {
          turnId: 'turn-n1',
          terminalStatus: 'running',
        },
      };
    });

    const blocked = await restarted.cancel(fixture.runId, {
      requestId: 'cancel-no-live-adapter-session',
    });
    assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
    assert.equal(blocked.blocked.code, 'effect_unknown', JSON.stringify(blocked));
    await waitFor(async () => {
      const stamp = await readFile(witness, 'utf8');
      if (stamp === firstStamp) throw new Error('witness has not advanced');
      return stamp;
    });

    const pending = await restarted.status(fixture.runId);
    assert.equal(pending.run.turns[0].status, 'effect_unknown');
    assert.equal(pending.run.turns[0].callRef, 'call-turn-n1');
    assert.equal(pending.run.scheduler.executionSlots.a, 'turn-n1');
    assert.equal(adapter.calls, 0);
    assert.equal(cancelCalls, 1);

    child.kill('SIGTERM');
    await childExited;
    const cancelled = await restarted.cancel(fixture.runId, {
      requestId: 'cancel-no-live-adapter-session',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    assert.equal(cancelCalls, 1);
    const completed = await restarted.status(fixture.runId);
    assert.equal(completed.run.status, 'cancelled');
    assert.equal(completed.run.turns[0].status, 'cancelled');
    assert.equal(completed.run.turns[0].callRef, 'call-turn-n1');
    assert.equal(completed.run.turns[0].terminationEvidence.status, 'terminated');
    assert.equal(completed.run.turns[0].terminationEvidence.turnId, 'turn-n1');
    assert.equal(adapter.calls, 0);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await childExited;
    }
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('probe_rejects_wrong_call_or_turn_until_exact_cancel_retry_recovers', async () => {
  let probeCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.cancelTurn = async (turn) => ({
    ok: false,
    status: 'effect_unknown',
    code: 'effect_unknown',
    message: 'process state unavailable during cancellation',
    callRef: turn.callRef,
  });
  adapter.setStateProbe((callRef) => {
    probeCalls += 1;
    if (probeCalls === 1) {
      return {
        ok: true,
        status: 'terminated',
        callRef: 'call-wrong',
        evidence: {
          turnId: 'turn-n1',
          terminalStatus: 'completed',
        },
        termination: { exited: true },
      };
    }
    if (probeCalls === 2) {
      return {
        ok: true,
        status: 'terminated',
        callRef,
        evidence: {
          turnId: 'turn-other',
          terminalStatus: 'completed',
        },
        termination: { exited: true },
      };
    }
    return {
      ok: true,
      status: 'terminated',
      callRef,
      evidence: {
        turnId: 'turn-n1',
        terminalStatus: 'completed',
      },
      termination: { exited: true },
    };
  });
  const fixture = await setupRun({
    runId: 'run-cancel-wrong-probe-binding',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const options = { requestId: 'cancel-exact-probe-binding' };
    const wrongCall = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(wrongCall.status, 'blocked', JSON.stringify(wrongCall));
    assert.equal(wrongCall.blocked.code, 'effect_unknown');
    const afterWrongCall = await fixture.scheduler.status(fixture.runId);
    assert.equal(afterWrongCall.run.turns[0].status, 'effect_unknown');
    assert.equal(afterWrongCall.run.turns[0].callRef, 'call-turn-n1');
    assert.equal(afterWrongCall.run.scheduler.executionSlots.a, 'turn-n1');
    assert.equal(adapter.calls, 0);

    const unrelated = await fixture.scheduler.cancel(fixture.runId, { requestId: 'new-unknown-retry' });
    assert.equal(unrelated.status, 'blocked');
    assert.match(unrelated.blocked.continueCondition, /cancel-exact-probe-binding/);
    assert.equal(probeCalls, 1);

    const wrongTurn = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(wrongTurn.status, 'blocked', JSON.stringify(wrongTurn));
    assert.equal(wrongTurn.blocked.code, 'effect_unknown');
    const afterWrongTurn = await fixture.scheduler.status(fixture.runId);
    assert.equal(afterWrongTurn.run.turns[0].callRef, 'call-turn-n1');
    assert.equal(afterWrongTurn.run.scheduler.executionSlots.a, 'turn-n1');
    assert.equal(adapter.calls, 0);

    const recovered = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
    const completed = await fixture.scheduler.status(fixture.runId);
    assert.equal(completed.run.status, 'cancelled');
    assert.equal(completed.run.turns[0].status, 'cancelled');
    assert.equal(completed.run.turns[0].callRef, 'call-turn-n1');
    assert.equal(completed.run.turns[0].terminationEvidence.turnId, 'turn-n1');
    assert.equal(probeCalls, 3);
    assert.equal(adapter.calls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('stored_terminal_proof_with_wrong_call_ref_cannot_suppress_exact_probe', async () => {
  const callRef = 'call-turn-n1';
  const wrongCallRef = 'call-wrong-terminal-proof';
  let probeCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.setStateProbe((observedCallRef) => {
    probeCalls += 1;
    return {
      ok: true,
      status: 'terminated',
      callRef: observedCallRef,
      evidence: {
        turnId: 'turn-n1',
        terminalStatus: 'terminated',
        terminalSource: 'provider',
        terminalIdentifier: `provider-effect:${observedCallRef}`,
      },
      termination: {
        exited: true,
        reason: 'fixture provider reports terminal state',
        terminalStatus: 'terminated',
        processIdentifier: 'process-fixture-1',
      },
    };
  });
  const fixture = await setupRun({
    runId: 'run-wrong-stored-terminal-proof',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const { collabStoreInternals } = await load(STORE_MODULE);
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const turn = state.run.turns.find((item) => item.turnId === 'turn-n1');
      const currentNode = state.run.nodes.find((item) => item.nodeId === 'n1');
      const wrongCore = {
        version: 1,
        runId: fixture.runId,
        turnId: 'turn-n1',
        callRef: wrongCallRef,
        status: 'terminated',
        reason: 'self-consistent but wrong effect',
        termination: { exited: true },
        isolation: null,
      };
      turn.status = 'cancelled';
      turn.callRef = callRef;
      turn.terminationEvidence = {
        ...wrongCore,
        digest: collabStoreInternals.digestOf(wrongCore),
      };
      currentNode.status = 'cancelled';
      state.cancelled = true;
      state.cancelling = false;
      state.run.status = 'cancelled';
      return {
        state,
        events: [{ type: 'fixture_wrong_terminal_proof_seeded' }],
      };
    });

    const reconciled = await fixture.scheduler.reconcileCancelledTurns(fixture.runId);
    assert.equal(reconciled.status, 'completed', JSON.stringify(reconciled));
    assert.equal(probeCalls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    const proof = recovered.state.run.turns[0].terminationEvidence;
    assert.equal(proof.callRef, callRef);
    assert.equal(proof.terminal.source, 'provider');
    assert.equal(proof.terminal.identifier, `provider-effect:${callRef}`);
    assert.equal(proof.termination.processIdentifier, 'process-fixture-1');
    assert.match(proof.digest, /^sha256:[a-f0-9]{64}$/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('stored_terminal_proof_must_match_exact_dispatch_and_cancel_effect_context', async () => {
  const callRef = 'call-turn-n1';
  let probeCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.setStateProbe((observedCallRef) => {
    probeCalls += 1;
    return {
      ok: true,
      status: 'terminated',
      callRef: observedCallRef,
      evidence: {
        turnId: 'turn-n1',
        terminalStatus: 'terminated',
        terminalSource: 'provider',
        terminalIdentifier: `provider-effect:${observedCallRef}`,
      },
      termination: {
        exited: true,
        reason: 'fixture provider reports terminal state',
        terminalStatus: 'terminated',
      },
    };
  });
  const fixture = await setupRun({
    runId: 'run-unbound-stored-terminal-proof',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const { collabStoreInternals } = await load(STORE_MODULE);
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const turn = state.run.turns.find((item) => item.turnId === 'turn-n1');
      const currentNode = state.run.nodes.find((item) => item.nodeId === 'n1');
      const wrongCore = {
        version: 2,
        runId: fixture.runId,
        turnId: 'turn-n1',
        callRef,
        dispatchId: 'dispatch-from-an-unrelated-turn',
        effectGeneration: 'effect-generation-that-was-never-claimed',
        status: 'terminated',
        reason: 'self-consistent terminal shape with the wrong effect context',
        terminal: {
          version: 1,
          source: 'provider',
          identifier: `provider-effect:${callRef}`,
          terminalStatus: 'terminated',
        },
        termination: {
          version: 1,
          exited: true,
          source: 'provider',
          terminalStatus: 'terminated',
          reason: 'fixture terminal state',
        },
        isolation: null,
      };
      turn.status = 'cancelled';
      turn.terminationEvidence = {
        ...wrongCore,
        digest: collabStoreInternals.digestOf(wrongCore),
      };
      currentNode.status = 'cancelled';
      state.cancelled = true;
      state.cancelling = false;
      state.run.status = 'cancelled';
      return {
        state,
        events: [{ type: 'fixture_unbound_terminal_proof_seeded' }],
      };
    });

    const reconciled = await fixture.scheduler.reconcileCancelledTurns(fixture.runId);
    assert.equal(reconciled.status, 'completed', JSON.stringify(reconciled));
    assert.equal(probeCalls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    const proof = recovered.state.run.turns[0].terminationEvidence;
    assert.equal(proof.dispatchId, 'dispatch-turn-n1');
    assert.equal(proof.effectGeneration, null);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('terminal_proof_rejects_unknown_fields_and_mismatched_isolation_identifier', async () => {
  const runId = 'run-strict-terminal-proof';
  const turnId = 'turn-strict';
  const callRef = 'call-strict';
  const fixture = await setupRun({
    runId,
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: createSyntheticAdapter({ adapterId: 'a' }) },
  });
  try {
    const { collabStoreInternals } = await load(STORE_MODULE);
    const turn = {
      turnId,
      callRef,
      dispatchId: null,
    };
    const exactCore = {
      version: 2,
      runId,
      turnId,
      callRef,
      dispatchId: null,
      effectGeneration: null,
      status: 'isolated',
      reason: 'fixture effects isolated',
      terminal: {
        version: 1,
        source: 'process',
        identifier: 'process-identity-1',
        terminalStatus: 'interrupted',
      },
      termination: null,
      isolation: {
        version: 1,
        isolated: true,
        source: 'process',
        terminalStatus: 'interrupted',
        isolationIdentifier: 'process-identity-1',
        reason: 'fixture effects isolated',
      },
    };
    const exact = {
      ...exactCore,
      digest: collabStoreInternals.digestOf(exactCore),
    };
    assert.equal(
      fixture.scheduler.hasValidTerminationProof(exact, {
        runId,
        turnId,
        turn,
        dispatchIntent: null,
        cancelEffect: null,
      }),
      true,
    );

    const mismatchedCore = {
      ...exactCore,
      isolation: {
        ...exactCore.isolation,
        isolationIdentifier: 'process-identity-other',
      },
    };
    assert.equal(
      fixture.scheduler.hasValidTerminationProof({
        ...mismatchedCore,
        digest: collabStoreInternals.digestOf(mismatchedCore),
      }, {
        runId,
        turnId,
        turn,
        dispatchIntent: null,
        cancelEffect: null,
      }),
      false,
    );

    const extraCore = {
      ...exactCore,
      unreviewedAuthorityClaim: true,
    };
    assert.equal(
      fixture.scheduler.hasValidTerminationProof({
        ...extraCore,
        digest: collabStoreInternals.digestOf(extraCore),
      }, {
        runId,
        turnId,
        turn,
        dispatchIntent: null,
        cancelEffect: null,
      }),
      false,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('completed_probe_without_captured_result_never_redispatches', async () => {
  for (const terminalStatus of ['completed', 'end_turn']) {
    let calls = 0;
    const turnId = `turn-uncaptured-${terminalStatus}`;
    const callRef = `call-uncaptured-${terminalStatus}`;
    const adapter = createSyntheticAdapter({
      adapterId: 'a',
      script: async () => {
        calls += 1;
        return { outcome: 'propose', body: { shouldNotRun: true } };
      },
    });
    adapter.setStateProbe((observedCallRef) => ({
      ok: true,
      status: 'terminated',
      callRef: observedCallRef,
      evidence: {
        turnId,
        terminalStatus,
      },
    }));
    const fixture = await setupRun({
      runId: `run-uncaptured-${terminalStatus}`,
      participants: [participant('a')],
      nodes: [node('n1', 'a')],
      adapters: { a: adapter },
    });
    try {
      await fixture.store.transact(fixture.runId, {}, (state) => {
        const run = state.run;
        const scheduler = run.scheduler;
        run.nodes[0].status = 'effect_unknown';
        run.nodes[0].attempt = 1;
        run.turns.push({
          turnId,
          dispatchId: `dispatch-${turnId}`,
          nodeId: 'n1',
          nodeRevision: 1,
          participantId: 'a',
          attempt: 1,
          sessionKey: 'a',
          runnerId: 'dead-scheduler-process',
          status: 'effect_unknown',
          callRef,
        });
        scheduler.executionSlots.a = turnId;
        scheduler.dispatchIntents.push({
          dispatchId: `dispatch-${turnId}`,
          turnId,
          nodeId: 'n1',
          participantId: 'a',
          attempt: 1,
          runnerId: 'dead-scheduler-process',
          callRef,
        });
        run.status = 'blocked';
        run.blocked = {
          code: 'effect_unknown',
          message: 'official outcome needs reconciliation',
          waitingOn: [],
          continueCondition: 'reconcile the official outcome',
          since: new Date().toISOString(),
        };
        scheduler.blocked = structuredClone(run.blocked);
        return { state };
      });

      const resumed = await fixture.scheduler.resume(fixture.runId, {
        nodeId: 'n1',
        requestId: `resume-uncaptured-${terminalStatus}`,
      });
      assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
      assert.equal(resumed.blocked.code, 'effect_unknown', JSON.stringify(resumed));
      assert.equal(calls, 0);
      const afterResume = await fixture.scheduler.status(fixture.runId);
      assert.equal(afterResume.run.turns[0].status, 'effect_unknown');
      assert.equal(afterResume.run.turns[0].callRef, callRef);
      assert.equal(afterResume.run.scheduler.executionSlots.a, turnId);
      await fixture.scheduler.run(fixture.runId);
      assert.equal(calls, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test('run_cancel_accepts_probe_terminal_evidence_for_a_persisted_turn', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.cancelTurn = async (turn) => ({
    ok: false,
    status: 'effect_unknown',
    code: 'effect_unknown',
    message: `live process state for ${turn.turnId} is unavailable`,
    callRef: turn.callRef,
  });
  adapter.setStateProbe((callRef) => ({
    ok: true,
    status: 'terminated',
    callRef,
    evidence: {
      turnId: 'turn-n1',
      terminalStatus: 'completed',
    },
    termination: { exited: true, reason: 'process exited' },
  }));
  const fixture = await setupRun({
    runId: 'run-cancel-probe-terminal',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-probe-terminal',
    });
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));

    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.equal(snapshot.run.status, 'cancelled');
    assert.equal(snapshot.run.turns[0].status, 'cancelled');
    assert.equal(snapshot.run.turns[0].terminationEvidence.status, 'terminated');
    assert.equal(
      snapshot.run.turns[0].terminationEvidence.termination.exited,
      true,
    );
    assert.equal(
      adapter.events.filter((event) => event.type === 'probeTurn').length,
      1,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('node_scoped_staged_cancel_survives_orphan_reconcile', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-node-cancel-orphan-reconcile',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const transact = fixture.store.transact.bind(fixture.store);
    let interrupted = false;
    fixture.store.transact = async (...args) => {
      const result = await transact(...args);
      if (!interrupted && args[1]?.idempotencyKey) {
        interrupted = true;
        fixture.store.transact = transact;
        const error = new Error('simulated process exit after node cancel staging');
        error.code = 'simulated_process_exit';
        throw error;
      }
      return result;
    };
    const options = {
      nodeId: 'n1',
      requestId: 'interrupted-node-cancel',
    };
    await assert.rejects(
      fixture.scheduler.cancel(fixture.runId, options),
      (error) => error.code === 'simulated_process_exit',
    );

    const staged = await fixture.store.recover(fixture.runId);
    assert.equal(staged.state.run.turns[0].status, 'cancelling');
    assert.equal(staged.state.run.nodes[0].status, 'cancelling');
    assert.notEqual(staged.state.cancelling, true);

    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: new fixture.store.constructor({ controlRoot: fixture.root }),
      adapters: { a: adapter },
    });
    const preserved = await restarted.run(fixture.runId);
    assert.notEqual(preserved.blocked?.code, 'effect_unknown', JSON.stringify(preserved));
    assert.equal(preserved.turns[0].status, 'cancelling');
    assert.equal(preserved.nodes[0].status, 'cancelling');

    const retried = await restarted.cancel(fixture.runId, options);
    assert.equal(retried.status, 'completed', JSON.stringify(retried));
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.turns[0].status, 'cancelled');
    assert.equal(recovered.state.run.nodes[0].status, 'cancelled');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('staged_node_cancel_requires_the_original_request_id', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-node-cancel-lost-request-id',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const transact = fixture.store.transact.bind(fixture.store);
    let interrupted = false;
    fixture.store.transact = async (...args) => {
      const result = await transact(...args);
      if (!interrupted && args[1]?.idempotencyKey) {
        interrupted = true;
        fixture.store.transact = transact;
        const error = new Error('simulated process exit after node cancel staging');
        error.code = 'simulated_process_exit';
        throw error;
      }
      return result;
    };
    const originalRequestId = 'original-node-cancel-request';
    await assert.rejects(
      fixture.scheduler.cancel(fixture.runId, {
        nodeId: 'n1',
        requestId: originalRequestId,
      }),
      (error) => error.code === 'simulated_process_exit',
    );

    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: new fixture.store.constructor({ controlRoot: fixture.root }),
      adapters: { a: adapter },
    });
    const blocked = await restarted.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: 'different-node-cancel-request',
    });
    assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
    assert.match(
      blocked.blocked.continueCondition,
      new RegExp(`original requestId.*${originalRequestId}`),
      JSON.stringify(blocked),
    );

    const retried = await restarted.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: originalRequestId,
    });
    assert.equal(retried.status, 'completed', JSON.stringify(retried));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});


// --- t088-cancel-runloop regressions ---
const fallbackLimits = (fallback) => {
  if (['turn_budget', 'loop_tail'].includes(fallback)) return { maxTurns: 1 };
  if (fallback === 'no_progress') return { noProgressMs: 0 };
  if (fallback === 'waiting') return { noProgressMs: 60_000 };
  return {};
};

const prepareFallbackRun = async (fixture, fallback) => {
  await fixture.store.transact(fixture.runId, {}, (state) => {
    const run = state.run;
    const scheduler = run.scheduler;
    const onlyNode = run.nodes[0];
    state.cancelled = false;
    state.cancelling = false;
    run.status = 'active';
    run.blocked = null;
    onlyNode.status = 'pending';
    onlyNode.wait = null;
    scheduler.blocked = null;
    scheduler.executionSlots = {};
    scheduler.turnCounter = 0;
    scheduler.noProgressSince = new Date(fixture.scheduler.now()).toISOString();

    if (fallback === 'turn_budget') scheduler.turnCounter = 1;
    if (fallback === 'no_progress') {
      onlyNode.status = 'waiting';
      scheduler.noProgressSince = new Date(0).toISOString();
    }
    if (fallback === 'waiting') onlyNode.status = 'waiting';
    if (fallback === 'no_runnable') onlyNode.status = 'blocked';
    return { state };
  });
};


test('same_cancel_request_id_for_a_different_node_conflicts_without_cancelling_residue', async () => {
  const firstCancelStarted = deferred();
  const releaseFirstCancel = deferred();
  let firstCancelCalls = 0;
  let secondCancelCalls = 0;
  const adapterA = createSyntheticAdapter({ adapterId: 'a' });
  adapterA.cancelTurn = async (turn) => {
    firstCancelCalls += 1;
    firstCancelStarted.resolve();
    await releaseFirstCancel.promise;
    return {
      ok: true,
      status: 'terminated',
      turn,
      termination: { exited: true, signal: 'SIGTERM' },
    };
  };
  const adapterB = createSyntheticAdapter({ adapterId: 'b' });
  adapterB.cancelTurn = async (turn) => {
    secondCancelCalls += 1;
    return {
      ok: true,
      status: 'terminated',
      turn,
      termination: { exited: true, signal: 'SIGTERM' },
    };
  };
  const fixture = await setupRun({
    runId: 'run-cancel-intent-conflict',
    participants: [participant('a'), participant('b')],
    nodes: [node('n1', 'a'), node('n2', 'b')],
    adapters: { a: adapterA, b: adapterB },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
      { turnId: 'turn-n2', nodeId: 'n2', participantId: 'b' },
    ]);
    const first = fixture.scheduler.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: 'shared-node-cancel',
    });
    await firstCancelStarted.promise;
    const second = await fixture.scheduler.cancel(fixture.runId, {
      nodeId: 'n2',
      requestId: 'shared-node-cancel',
    });
    releaseFirstCancel.resolve();
    let firstReceipt;
    let firstError;
    try {
      firstReceipt = await first;
    } catch (error) {
      firstError = error;
    }

    assert.equal(second.status, 'rejected', JSON.stringify(second));
    assert.equal(second.code, 'idempotency_conflict', JSON.stringify(second));
    assert.equal(secondCancelCalls, 0);
    assert.equal(firstError, undefined);
    assert.equal(firstReceipt?.status, 'completed', JSON.stringify(firstReceipt));
    assert.equal(firstCancelCalls, 1);
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.notEqual(snapshot.cancelling, true);
    assert.notEqual(snapshot.run.status, 'cancelling');
    assert.equal(
      snapshot.run.turns.some((turn) => turn.status === 'cancelling'),
      false,
      JSON.stringify(snapshot.run.turns),
    );
    assert.equal(
      snapshot.run.nodes.some((item) => item.status === 'cancelling'),
      false,
      JSON.stringify(snapshot.run.nodes),
    );
    assert.equal(
      snapshot.run.nodes.find((item) => item.nodeId === 'n1').status,
      'cancelled',
    );
    assert.equal(
      snapshot.run.nodes.find((item) => item.nodeId === 'n2').status,
      'running',
    );
  } finally {
    releaseFirstCancel.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_retry_after_interrupted_first_transaction_reaches_adapter_and_cancels', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-cancel-intent-crash-retry',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const transact = fixture.store.transact.bind(fixture.store);
    let cancelTransactions = 0;
    fixture.store.transact = async (...args) => {
      const result = await transact(...args);
      if (args[1]?.idempotencyKey) {
        cancelTransactions += 1;
        if (cancelTransactions === 1) {
          fixture.store.transact = transact;
          const error = new Error('simulated process exit after cancel staging');
          error.code = 'simulated_process_exit';
          throw error;
        }
      }
      return result;
    };
    const options = { requestId: 'interrupted-cancel' };
    await assert.rejects(
      fixture.scheduler.cancel(fixture.runId, options),
      (error) => error.code === 'simulated_process_exit',
    );
    const interrupted = await fixture.store.recover(fixture.runId);
    assert.equal(interrupted.state.run.status, 'cancelling');
    assert.equal(
      adapter.events.some((event) => event.type === 'cancelTurn'),
      false,
    );

    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: adapter },
    });
    const retried = await restarted.cancel(fixture.runId, options);
    assert.equal(retried.status, 'completed', JSON.stringify(retried));
    assert.equal(
      adapter.events.filter((event) => event.type === 'cancelTurn').length,
      1,
      JSON.stringify(adapter.events),
    );
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.cancelled, true);
    assert.equal(recovered.state.cancelling, false);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.run.turns[0].status, 'cancelled');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('terminal_intents_are_compacted_without_losing_replay', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-bounded-cancel-intents',
    participants: [participant('a')],
    nodes: [node('n1', 'a'), node('n2', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const options = { nodeId: 'n1', requestId: 'first-node-cancel' };
    const first = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(first.status, 'completed');
    // Simulate a pre-compaction snapshot with an already receipted intent.
    const saved = await fixture.store.recover(fixture.runId);
    const [key, row] = [...saved.receipts].find(([, item]) => item.receipt.requestId === options.requestId);
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.scheduler.cancelIntents = {
        [key]: { requestId: options.requestId, requestDigest: row.requestDigest,
          target: { runId: fixture.runId, nodeId: 'n1', turnIds: ['turn-n1'] } },
      };
      return { state };
    });
    for (let i = 0; i < 20; i++) {
      const next = await fixture.scheduler.cancel(fixture.runId, {
        nodeId: 'n1', requestId: `repeat-cancel-${i}`,
      });
      assert.equal(next.status, 'completed');
    }
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const store = new fixture.store.constructor({ controlRoot: fixture.root });
    const restarted = new CollabScheduler({ store, adapters: { a: adapter } });
    const recovered = await store.recover(fixture.runId);
    assert.deepEqual(Object.keys(recovered.state.run.scheduler.cancelIntents), []);
    assert.deepEqual(await restarted.cancel(fixture.runId, options), first);
    const conflict = await restarted.cancel(fixture.runId, { ...options, nodeId: 'n2' });
    assert.equal(conflict.code, 'idempotency_conflict');
    assert.equal(adapter.events.filter((event) => event.type === 'cancelTurn').length, 1);
    assert.deepEqual((await store.recover(fixture.runId)).boundary, recovered.boundary);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cancel_compaction_and_receipt_share_the_final_commit_boundary', async () => {
  const { CollabScheduler } = await load(SCHEDULER_MODULE);
  for (const fault of ['afterLedgerSync', 'afterBoundaryBeforeAck']) {
    const adapter = createSyntheticAdapter({ adapterId: 'a' });
    const fixture = await setupRun({
      runId: 'run-cancel-commit-fault',
      participants: [participant('a')],
      nodes: [node('n1', 'a')],
      adapters: { a: adapter },
    });
    try {
      await seedActiveCancelTurns(fixture, [
        { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
      ]);
      const transact = fixture.store.transact.bind(fixture.store);
      fixture.store.transact = (id, options, update) => transact(id, options, async (state) => {
        const change = await update(state);
        if (change.events?.some((event) => event.type === 'cancel_committed')) {
          fixture.store.faults = { nextFault: () => fault };
        }
        return change;
      });
      const options = { requestId: 'final-boundary-retry' };
      const published = fault === 'afterBoundaryBeforeAck';
      await assert.rejects(fixture.scheduler.cancel(fixture.runId, options), {
        code: published ? 'ack_delivery_failed' : 'boundary_publish_failed',
      });
      const store = new fixture.store.constructor({ controlRoot: fixture.root });
      const restarted = new CollabScheduler({ store, adapters: { a: adapter } });
      const snapshot = await store.recover(fixture.runId);
      const hasReceipt = [...snapshot.receipts.values()].some(
        ({ receipt }) => receipt.requestId === options.requestId,
      );
      assert.equal(hasReceipt, published);
      assert.equal(Object.keys(snapshot.state.run.scheduler.cancelIntents).length, published ? 0 : 1);
      if (!published) {
        const intent = Object.values(snapshot.state.run.scheduler.cancelIntents)[0];
        const effect = intent.cancelEffects['turn-n1'];
        const resolution = await restarted.resolveCancelEffect(fixture.runId, {
          turnId: 'turn-n1',
          effectGeneration: effect.generation,
          resolution: 'terminated',
          evidence: {
            terminalStatus: 'terminated',
            source: 'provider',
            identifier: 'fixture-terminal-receipt-after-boundary-failure',
            reason: 'adapter returned terminal evidence before the failed final commit',
          },
          confirm: true,
        });
        assert.equal(resolution.status, 'effect_unknown', JSON.stringify(resolution));
      }
      const retried = await restarted.cancel(fixture.runId, options);
      assert.equal(retried.status, 'completed', JSON.stringify({ fault, retried }));
      const after = await store.recover(fixture.runId);
      assert.deepEqual(after.state.run.scheduler.cancelIntents, {});
      if (published) {
        assert.deepEqual(after.boundary, snapshot.boundary);
        assert.equal(adapter.events.filter((event) => event.type === 'cancelTurn').length, 1);
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test('cancel_replay_after_commit_does_not_call_adapter_again_or_rewrite_state', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-cancel-intent-idempotent-replay',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const options = { requestId: 'idempotent-cancel' };
    const first = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    const before = await fixture.store.recover(fixture.runId);
    const cancelCallsBeforeReplay = adapter.events
      .filter((event) => event.type === 'cancelTurn').length;
    assert.equal(cancelCallsBeforeReplay, 1);

    const replay = await fixture.scheduler.cancel(fixture.runId, options);
    const after = await fixture.store.recover(fixture.runId);
    assert.deepEqual(replay, first);
    assert.equal(
      adapter.events.filter((event) => event.type === 'cancelTurn').length,
      cancelCallsBeforeReplay,
    );
    assert.deepEqual(after.state, before.state);
    assert.deepEqual(after.boundary, before.boundary);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});


const cancellationState = (state, requested) => {
  const run = state.run;
  run.blocked = null;
  run.scheduler.blocked = null;
  if (requested) {
    state.cancelled = false;
    state.cancelling = true;
    run.status = 'cancelling';
    run.nodes[0].status = 'cancelling';
  } else {
    state.cancelled = true;
    state.cancelling = false;
    run.status = 'cancelled';
    run.nodes[0].status = 'cancelled';
  }
  return { state };
};

const installFirstTransactionCancellation = (fixture, requested) => {
  const transact = fixture.store.transact.bind(fixture.store);
  let armed = true;
  fixture.store.transact = async (...args) => {
    if (armed) {
      armed = false;
      await transact(fixture.runId, {}, (state) => cancellationState(state, requested));
    }
    return transact(...args);
  };
  return () => {
    fixture.store.transact = transact;
  };
};

const installLoopTailCancellation = (fixture, requested) => {
  const transact = fixture.store.transact.bind(fixture.store);
  let noOpDispatches = 0;
  let cancellationInjected = false;
  fixture.store.transact = async (runId, options, updater) => {
    if (noOpDispatches < 3) {
      noOpDispatches += 1;
      return transact(runId, options, (state) => {
        const onlyNode = state.run.nodes[0];
        const status = onlyNode.status;
        const wait = onlyNode.wait;
        onlyNode.status = 'waiting';
        onlyNode.wait = null;
        const mutation = updater(state);
        onlyNode.status = status;
        onlyNode.wait = wait;
        return mutation;
      });
    }
    if (!cancellationInjected && requested !== null) {
      cancellationInjected = true;
      await transact(fixture.runId, {}, (state) => cancellationState(state, requested));
    }
    cancellationInjected = true;
    return transact(runId, options, updater);
  };
  return () => {
    fixture.store.transact = transact;
  };
};

const runFallbackWithCancellation = async (fallback, requested) => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: `run-loop-cancellation-${fallback}-${requested === null ? 'none' : requested ? 'requested' : 'committed'}`,
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    limits: fallbackLimits(fallback),
  });
  let restore = () => {};
  try {
    await prepareFallbackRun(fixture, fallback);
    if (fallback === 'loop_tail') {
      restore = installLoopTailCancellation(fixture, requested);
    } else if (requested !== null) {
      restore = installFirstTransactionCancellation(fixture, requested);
    }
    const result = await fixture.scheduler.run(fixture.runId);
    restore();
    const recovered = await fixture.store.recover(fixture.runId);
    return { result, recovered, adapter };
  } finally {
    restore();
    await rm(fixture.root, { recursive: true, force: true });
  }
};

test('run_loop_fallback_preserves_committed_cancellation_instead_of_writing_blocked', async () => {
  for (const fallback of ['turn_budget', 'no_progress', 'waiting', 'no_runnable', 'loop_tail']) {
    const { result, recovered } = await runFallbackWithCancellation(fallback, false);
    assert.equal(recovered.state.cancelled, true, fallback);
    assert.equal(recovered.state.run.status, 'cancelled', fallback);
    assert.equal(result.status, 'cancelled', fallback);
  }
});

test('run_loop_fallback_preserves_requested_cancelling_instead_of_overwriting_it', async () => {
  for (const fallback of ['turn_budget', 'no_progress', 'waiting', 'no_runnable', 'loop_tail']) {
    const { result, recovered } = await runFallbackWithCancellation(fallback, true);
    assert.equal(recovered.state.cancelling, true, fallback);
    assert.equal(recovered.state.run.status, 'cancelling', fallback);
    assert.equal(recovered.state.run.blocked, null, fallback);
    assert.equal(result.status, 'cancelling', fallback);
  }
});

test('run_loop_fallback_still_blocks_without_a_cancellation_request', async () => {
  const expected = {
    turn_budget: 'turn_budget_exhausted',
    no_progress: 'no_progress',
    no_runnable: 'no_runnable_nodes',
    loop_tail: 'turn_budget_exhausted',
  };
  for (const [fallback, code] of Object.entries(expected)) {
    const { result, recovered, adapter } = await runFallbackWithCancellation(fallback, null);
    assert.equal(result.status, 'blocked', fallback);
    assert.equal(result.blocked.code, code, fallback);
    assert.equal(recovered.state.cancelled, false, fallback);
    assert.equal(recovered.state.cancelling, false, fallback);
    assert.equal(recovered.state.run.status, 'blocked', fallback);
    assert.equal(adapter.calls, 0, fallback);
  }
});

test('resume_returns_run_cancelled_when_cancel_commits_after_its_initial_read', async () => {
  const initialRead = deferred();
  const releaseInitialRead = deferred();
  const cancelStarted = deferred();
  const releaseCancel = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({ outcome: 'propose', body: { resumedAfterCancel: true } }),
  });
  adapter.setStateProbe(() => ({
    status: 'terminated',
    callRef: 'call-turn-before-resume-cancel',
    evidence: {
      turnId: 'turn-before-resume-cancel',
      terminalStatus: 'completed',
    },
    termination: { exited: true, reason: 'fixture terminated' },
  }));
  adapter.cancelTurn = async (turn) => {
    cancelStarted.resolve();
    await releaseCancel.promise;
    return {
      ok: true,
      status: 'terminated',
      callRef: turn.callRef,
      termination: { exited: true, reason: 'fixture cancellation completed' },
    };
  };
  const fixture = await setupRun({
    runId: 'run-resume-cancel-after-read',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let resuming;
  let cancelling;
  try {
    await seedActiveCancelTurns(fixture, [
      {
        turnId: 'turn-before-resume-cancel',
        nodeId: 'n1',
        participantId: 'a',
      },
    ]);

    const recover = fixture.store.recover.bind(fixture.store);
    let pausedInitialRead = false;
    fixture.store.recover = async (...args) => {
      const recovered = await recover(...args);
      if (!pausedInitialRead) {
        pausedInitialRead = true;
        initialRead.resolve();
        await releaseInitialRead.promise;
      }
      return recovered;
    };

    resuming = fixture.scheduler.resume(fixture.runId, {
      requestId: 'resume-before-cancel-commit',
    });
    await initialRead.promise;

    cancelling = fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-after-resume-read',
    });
    await cancelStarted.promise;

    releaseCancel.resolve();
    const cancelled = await cancelling;
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));

    releaseInitialRead.resolve();
    const resumed = await resuming;
    assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
    assert.equal(resumed.blocked.code, 'run_cancelled', JSON.stringify(resumed));
    assert.equal(adapter.calls, 0);

    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.cancelled, true);
    assert.equal(recovered.state.cancelling, false);
  } finally {
    releaseInitialRead.resolve();
    releaseCancel.resolve();
    await resuming?.catch(() => {});
    await cancelling?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('orphan_reconcile_cannot_downgrade_a_staged_cancellation_before_resume', async () => {
  const cancelStarted = deferred();
  const releaseCancel = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({ outcome: 'propose', body: { resumedAfterReconcile: true } }),
  });
  adapter.setStateProbe(() => ({
    status: 'terminated',
    callRef: 'call-orphaned-cancel',
    evidence: {
      turnId: 'turn-orphaned-cancel',
      terminalStatus: 'completed',
    },
    termination: { exited: true, reason: 'fixture terminated' },
  }));
  adapter.cancelTurn = async (turn) => {
    cancelStarted.resolve();
    await releaseCancel.promise;
    return {
      ok: true,
      status: 'terminated',
      callRef: turn.callRef,
      termination: { exited: true, reason: 'fixture cancellation completed' },
    };
  };
  const fixture = await setupRun({
    runId: 'run-resume-after-orphan-cancel',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let cancelling;
  try {
    await seedActiveCancelTurns(fixture, [
      {
        turnId: 'turn-orphaned-cancel',
        nodeId: 'n1',
        participantId: 'a',
        runnerId: 'crashed-scheduler-process',
      },
    ]);

    cancelling = fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-before-orphan-reconcile',
    });
    await cancelStarted.promise;

    const nextProcess = new fixture.scheduler.constructor({
      store: new fixture.store.constructor({ controlRoot: fixture.root }),
      adapters: { a: adapter },
    });
    const cancellingRun = await nextProcess.run(fixture.runId);
    assert.equal(cancellingRun.status, 'cancelling');
    const resumed = await nextProcess.resume(fixture.runId, {
      requestId: 'resume-after-orphan-reconcile',
    });
    assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
    assert.equal(resumed.blocked.code, 'run_cancelled', JSON.stringify(resumed));
    assert.equal(adapter.calls, 0);

    releaseCancel.resolve();
    const cancelled = await cancelling;
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.cancelled, true);
    assert.equal(recovered.state.cancelling, false);
  } finally {
    releaseCancel.resolve();
    await cancelling?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('normal_resume_without_cancellation_still_dispatches_a_turn', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({ outcome: 'propose', body: { resumedNormally: true } }),
  });
  const fixture = await setupRun({
    runId: 'run-normal-resume',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const blocked = {
        code: 'no_progress',
        message: 'fixture blocked before normal resume',
        waitingOn: [],
        continueCondition: 'resume',
        since: new Date().toISOString(),
      };
      state.run.nodes[0].status = 'blocked';
      state.run.status = 'blocked';
      state.run.blocked = structuredClone(blocked);
      state.run.scheduler.blocked = structuredClone(blocked);
      return { state };
    });

    const resumed = await fixture.scheduler.resume(fixture.runId, {
      requestId: 'resume-without-cancellation',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapter.calls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.status, 'completed');
    assert.notEqual(recovered.state.cancelled, true);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('run_loop_reports_waiting_after_another_node_was_cancelled', async () => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-node-cancel-with-unrelated-wait',
    participants: [participant('a')],
    nodes: [node('n1', 'a'), node('n2', 'a')],
    adapters: { a: adapter },
  });
  try {
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      nodeId: 'n1',
      requestId: 'cancel-first-node',
    });
    assert.equal(cancelled.status, 'completed');
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.nodes[1].status = 'waiting';
      return { state };
    });
    const result = await fixture.scheduler.run(fixture.runId);
    assert.equal(result.status, 'waiting');
    assert.equal(result.nodes[0].status, 'cancelled');
    assert.equal(adapter.calls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('late_unknown_cancel_retry_requires_manual_resolution_and_never_reissues', async () => {
  const firstCancelStarted = deferred();
  const releaseFirstCancel = deferred();
  let cancelCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.cancelTurn = async (turn) => {
    cancelCalls += 1;
    if (cancelCalls === 1) {
      firstCancelStarted.resolve();
      await releaseFirstCancel.promise;
      return { status: 'unknown', callRef: turn.callRef };
    }
    return {
      ok: true,
      status: 'terminated',
      callRef: turn.callRef,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'completed',
      },
      termination: {
        exited: true,
        reason: 'fixture proved termination',
      },
    };
  };
  const fixture = await setupRun({
    runId: 'run-late-unknown-cancel',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let first;
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const options = { requestId: 'cancel-with-delayed-evidence' };
    first = fixture.scheduler.cancel(fixture.runId, options);
    await firstCancelStarted.promise;
    const concurrentRetry = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(concurrentRetry.status, 'blocked', JSON.stringify(concurrentRetry));
    assert.equal(concurrentRetry.blocked.code, 'effect_unknown');
    assert.equal(concurrentRetry.blocked.manualResolutionRequired, true);
    assert.equal(cancelCalls, 1);

    releaseFirstCancel.resolve();
    assert.equal((await first).status, 'blocked');
    const pending = await fixture.store.recover(fixture.runId);
    const pendingIntent = Object.values(
      pending.state.run.scheduler.cancelIntents,
    )[0];
    const pendingEffect = pendingIntent.cancelEffects['turn-n1'];
    const resolution = await fixture.scheduler.resolveCancelEffect(fixture.runId, {
      turnId: 'turn-n1',
      effectGeneration: pendingEffect.generation,
      resolution: 'terminated',
      evidence: {
        terminalStatus: 'completed',
        source: 'provider',
        identifier: 'fixture-late-provider-terminal',
        reason: 'operator verified the late terminal response',
      },
      confirm: true,
    });
    assert.equal(resolution.status, 'effect_unknown');
    const completed = await fixture.scheduler.cancel(fixture.runId, options);
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(cancelCalls, 1);
    const after = await fixture.store.recover(fixture.runId);
    assert.equal(after.state.run.status, 'cancelled');
    assert.equal(after.state.run.turns[0].status, 'cancelled');
  } finally {
    releaseFirstCancel.resolve();
    await first?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('pre_entry_cancel_effect_requires_explicit_manual_resolution_before_retry', async () => {
  let cancelCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.cancelTurn = async (turn) => {
    cancelCalls += 1;
    if (cancelCalls === 1) {
      return {
        status: 'unknown',
        callRef: turn.callRef,
        message: 'fixture stopped after the durable claim',
      };
    }
    return {
      ok: true,
      status: 'terminated',
      callRef: turn.callRef,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'terminated',
      },
      termination: {
        exited: true,
        reason: 'fixture retried after manual not-entered resolution',
      },
    };
  };
  const fixture = await setupRun({
    runId: 'run-cancel-manual-pre-entry',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [
      { turnId: 'turn-n1', nodeId: 'n1', participantId: 'a' },
    ]);
    const requestId = 'cancel-manual-pre-entry';
    const blocked = await fixture.scheduler.cancel(fixture.runId, { requestId });
    assert.equal(blocked.status, 'blocked', JSON.stringify(blocked));
    const pending = await fixture.store.recover(fixture.runId);
    const intent = Object.values(pending.state.run.scheduler.cancelIntents)[0];
    const effect = intent.cancelEffects['turn-n1'];
    assert.equal(effect.status, 'unknown');
    assert.equal(cancelCalls, 1);

    const resolved = await fixture.scheduler.resolveCancelEffect(fixture.runId, {
      turnId: 'turn-n1',
      effectGeneration: effect.generation,
      resolution: 'not_entered',
      confirm: true,
      evidenceIdentifier: 'operator-observed-process-log',
    });
    assert.equal(resolved.status, 'effect_unknown', JSON.stringify(resolved));
    const afterResolution = await fixture.store.recover(fixture.runId);
    const resolvedIntent = Object.values(
      afterResolution.state.run.scheduler.cancelIntents,
    )[0];
    assert.equal(resolvedIntent.cancelEffects['turn-n1'], undefined);
    assert.deepEqual(
      resolvedIntent.manualResolutions['turn-n1'].map((item) => ({
        effectGeneration: item.effectGeneration,
        resolution: item.resolution,
        evidenceIdentifier: item.evidenceIdentifier,
      })),
      [{
        effectGeneration: effect.generation,
        resolution: 'not_entered',
        evidenceIdentifier: 'operator-observed-process-log',
      }],
    );

    const completed = await fixture.scheduler.cancel(fixture.runId, { requestId });
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(cancelCalls, 2);
    const final = await fixture.store.recover(fixture.runId);
    assert.equal(final.state.run.status, 'cancelled');
    assert.equal(final.state.run.turns[0].terminationEvidence.status, 'terminated');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

const assertUnobservedCallBlocked = async (withLiveTurn) => {
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'unobserved-call', participants: [participant('a')],
    nodes: [node('n1', 'a')], adapters: { a: adapter },
  });
  try {
    await seedActiveCancelTurns(fixture, [{ turnId: 'orphan', nodeId: 'n1', participantId: 'a' }]);
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.turns[0].callRef = null;
      state.run.scheduler.dispatchIntents[0].callRef = null;
      return { state };
    });
    const live = { adapterId: 'a', turnId: 'orphan', status: 'active' };
    if (withLiveTurn) fixture.scheduler.runtime.rememberLiveTurn(fixture.runId, 'a', live);
    const result = await fixture.scheduler.cancel(fixture.runId, { requestId: 'unknown-call' });
    assert.equal(live.callRef, undefined);
    assert.equal(result.status, 'blocked');
    assert.equal(result.blocked.code, 'effect_unknown');
    assert.equal(adapter.events.some(({ type }) => ['cancelTurn', 'probeTurn'].includes(type)), false);
    const { run } = await fixture.scheduler.status(fixture.runId);
    assert.equal(run.turns[0].callRef, null);
    assert.equal(run.scheduler.dispatchIntents[0].callRef, null);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
};

test('orphaned_dispatch_without_any_observed_call_ref_never_invents_one', () => (
  assertUnobservedCallBlocked(false)
));

test('live_turn_id_cannot_substitute_for_an_unobserved_call_ref', () => (
  assertUnobservedCallBlocked(true)
));

test('unrelated_replan_preserves_active_turn_report_compatibility', async () => {
  const started = deferred();
  const release = deferred();
  const adapters = {
    a: createSyntheticAdapter({
      adapterId: 'a',
      script: async () => {
        started.resolve();
        await release.promise;
        return { outcome: 'propose', body: { node: 'n1' } };
      },
    }),
    b: createSyntheticAdapter({
      adapterId: 'b',
      script: async () => ({ outcome: 'propose', body: { node: 'n2' } }),
    }),
  };
  const participants = [participant('a'), participant('b')];
  const fixture = await setupRun({
    runId: 'run-unrelated-active-replan',
    participants,
    nodes: [
      node('n1', 'a'),
      node('n2', 'b', { dependsOn: ['n1'] }),
    ],
    adapters,
  });
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await started.promise;
    const planned = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes: [
        node('n1', 'a'),
        node('n2', 'b', {
          dependsOn: ['n1'],
          title: 'revised downstream work',
          acceptance: 'fixture acceptance',
        }),
      ],
      requestId: 'replan-unrelated-active-turn',
    });
    assert.equal(planned.status, 'completed', JSON.stringify(planned));
    release.resolve();

    const result = await running;
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const snapshot = await fixture.scheduler.status(fixture.runId);
    const first = snapshot.run.results.find((item) => item.nodeId === 'n1');
    assert.equal(first.status, 'accepted');
    assert.equal(first.inputSnapshot.planRevision, 1);
    assert.equal(snapshot.run.planRevision, 2);
    const firstNode = snapshot.run.nodes.find((item) => item.nodeId === 'n1');
    const firstTurn = snapshot.run.turns.find((turn) => turn.nodeId === 'n1');
    assert.equal(firstNode.nodeRevision, 1);
    assert.equal(firstTurn.compatiblePlanRevision, 2);
    assert.equal(firstTurn.status, 'completed');
  } finally {
    release.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('dispatch_transaction_rechecks_readiness_after_adapter_selection', async () => {
  const selectionStarted = deferred();
  const releaseSelection = deferred();
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const participants = [participant('a')];
  const fixture = await setupRun({
    runId: 'run-dispatch-readiness-transaction',
    participants,
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let running = null;
  try {
    const getCapability = adapter.getCapability.bind(adapter);
    let capabilityCalls = 0;
    adapter.getCapability = async () => {
      capabilityCalls += 1;
      if (capabilityCalls === 1) {
        selectionStarted.resolve();
        await releaseSelection.promise;
      }
      return getCapability();
    };
    running = fixture.scheduler.run(fixture.runId);
    await selectionStarted.promise;
    const planned = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes: [node('n1', 'a', { grantVersion: 2 })],
      requestId: 'grant-raised-after-adapter-selection',
    });
    assert.equal(planned.status, 'completed', JSON.stringify(planned));
    releaseSelection.resolve();

    const result = await running;
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked.code, 'no_runnable_nodes');
    assert.equal(adapter.calls, 0);
    const snapshot = await fixture.scheduler.status(fixture.runId);
    assert.equal(snapshot.run.nodes[0].status, 'pending');
    assert.equal(snapshot.run.nodes[0].grantVersion, 2);
    assert.equal(snapshot.run.turns.length, 0);
  } finally {
    releaseSelection.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('removed_effect_unknown_node_remains_probeable_until_resolved', async () => {
  const adapterA = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      const error = new Error('turn timed out with unknown effects');
      error.code = 'turn_timeout';
      error.sideEffect = 'unknown';
      error.callRef = 'call-removed-unknown';
      throw error;
    },
  });
  const adapterB = createSyntheticAdapter({
    adapterId: 'b',
    script: async () => ({ outcome: 'propose', body: { replacement: true } }),
  });
  const participants = [participant('a'), participant('b')];
  const fixture = await setupRun({
    runId: 'run-removed-effect-unknown',
    participants,
    nodes: [node('n1', 'a')],
    adapters: { a: adapterA, b: adapterB },
  });
  try {
    const paused = await fixture.scheduler.run(fixture.runId);
    assert.equal(paused.status, 'blocked', JSON.stringify(paused));
    assert.equal(paused.blocked.code, 'effect_unknown');
    const beforePlan = await fixture.scheduler.status(fixture.runId);
    const unresolved = beforePlan.run.turns.find((turn) => turn.nodeId === 'n1');
    assert.equal(unresolved.status, 'effect_unknown');

    adapterA.setStateProbe(() => ({
      status: 'terminated',
      callRef: unresolved.callRef,
      evidence: {
        turnId: unresolved.turnId,
        terminalStatus: 'interrupted',
      },
      termination: {
        exited: true,
        reason: 'fixture termination verified',
      },
    }));

    const planned = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId: fixture.runId,
      expectedPlanRevision: 1,
      participants,
      nodes: [node('n2', 'b')],
      requestId: 'remove-effect-unknown-node',
    });
    assert.equal(planned.status, 'completed', JSON.stringify(planned));
    const afterPlan = await fixture.scheduler.status(fixture.runId);
    assert.equal(afterPlan.run.status, 'blocked');
    assert.equal(afterPlan.run.blocked.code, 'effect_unknown');
    assert.equal(afterPlan.run.scheduler.blocked.code, 'effect_unknown');
    assert.equal(afterPlan.run.turns.find((turn) => turn.nodeId === 'n1').status, 'effect_unknown');
    const removed = afterPlan.run.scheduler.removedNodes.find((item) => item.nodeId === 'n1');
    assert.ok(removed, JSON.stringify(afterPlan.run.scheduler));
    assert.deepEqual(removed.turnIds, [unresolved.turnId]);
    assert.equal(removed.nodeRevision, unresolved.nodeRevision);

    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-removed-effect-unknown',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapterA.calls, 1);
    assert.equal(adapterB.calls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(
      recovered.state.run.turns.find((turn) => turn.nodeId === 'n1').status,
      'cancelled',
    );
    assert.equal(
      recovered.state.run.scheduler.removedNodes
        .find((item) => item.nodeId === 'n1').resolution.status,
      'terminated',
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('plan_replay_preserves_active_node_cancel_and_prior_receipt', async () => {
  const turnStarted = deferred();
  const cancelStarted = deferred();
  const releaseTurn = deferred();
  const releaseCancel = deferred();
  let cancelCalls = 0;
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      turnStarted.resolve();
      await releaseTurn.promise;
      return { outcome: 'propose', body: { late: true } };
    },
  });
  adapter.cancelTurn = async (turn) => {
    cancelCalls += 1;
    cancelStarted.resolve();
    await releaseCancel.promise;
    return {
      ok: true,
      status: 'terminated',
      callRef: turn.callRef,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'interrupted',
      },
      termination: {
        exited: true,
        reason: 'fixture cancellation committed',
      },
    };
  };
  const participants = [participant('a')];
  const nodes = [node('n1', 'a')];
  const runId = 'run-plan-active-node-cancel';
  const fixture = await setupRun({
    runId,
    participants,
    nodes,
    adapters: { a: adapter },
  });
  let running = null;
  let cancelling = null;
  try {
    running = fixture.scheduler.run(runId);
    await turnStarted.promise;
    cancelling = fixture.scheduler.cancel(runId, {
      nodeId: 'n1',
      requestId: 'cancel-active-node-before-plan',
    });
    await cancelStarted.promise;

    const boundaryBeforeReplay = await fixture.store.readBoundary(runId);
    const priorReplay = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes,
      requestId: `${runId}-plan-1`,
    });
    assert.equal(priorReplay.status, 'completed', JSON.stringify(priorReplay));
    assert.deepEqual(await fixture.store.readBoundary(runId), boundaryBeforeReplay);

    const racingPlan = await fixture.scheduler.plan({
      root: fixture.controlRoot,
      action: 'plan',
      runId,
      expectedPlanRevision: 1,
      participants,
      nodes,
      requestId: 'plan-during-active-node-cancel',
    });
    assert.equal(racingPlan.status, 'rejected', JSON.stringify(racingPlan));
    assert.equal(racingPlan.code, 'run_cancelled', JSON.stringify(racingPlan));
    const staged = await fixture.scheduler.status(runId);
    assert.equal(staged.run.planRevision, 1);
    assert.equal(staged.run.turns[0].status, 'cancelling');
    assert.equal(staged.run.nodes[0].status, 'cancelling');

    releaseCancel.resolve();
    const cancelledReceipt = await cancelling;
    assert.equal(cancelledReceipt.status, 'completed', JSON.stringify(cancelledReceipt));
    const replay = await fixture.scheduler.cancel(runId, {
      nodeId: 'n1',
      requestId: 'cancel-active-node-before-plan',
    });
    assert.deepEqual(replay, cancelledReceipt);
    assert.equal(cancelCalls, 1);

    releaseTurn.resolve();
    const result = await running;
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    const after = await fixture.store.recover(runId);
    assert.equal(after.state.run.planRevision, 1);
    assert.equal(after.state.run.turns[0].status, 'cancelled');
    assert.equal(after.state.run.nodes[0].status, 'cancelled');
  } finally {
    releaseTurn.resolve();
    releaseCancel.resolve();
    await cancelling?.catch(() => {});
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('committed_cancel_ignores_a_late_adapter_report', async () => {
  const started = deferred();
  const releaseTurn = deferred();
  const reportReady = deferred();
  const releaseReport = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => {
      started.resolve();
      await releaseTurn.promise;
      return { outcome: 'propose', body: { late: true } };
    },
  });
  const fixture = await setupRun({
    runId: 'run-committed-cancel-late-report',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await started.promise;
    const before = await fixture.scheduler.status(fixture.runId);
    const activeTurn = before.run.turns.find((turn) => turn.status === 'active');
    assert.ok(activeTurn);
    assert.equal(before.run.scheduler.executionSlots.a, activeTurn.turnId);

    const report = fixture.scheduler.report.bind(fixture.scheduler);
    let delayed = false;
    fixture.scheduler.report = async (request, options) => {
      if (!delayed && request.requestId === `adapter-report-${activeTurn.turnId}`) {
        delayed = true;
        reportReady.resolve();
        await releaseReport.promise;
      }
      return report(request, options);
    };

    releaseTurn.resolve();
    await reportReady.promise;
    // The adapter report passed its active-turn read and is now racing this
    // committed cancellation transaction.
    const cancellation = await fixture.store.transact(fixture.runId, {}, (state) => {
      state.cancelled = true;
      state.cancelling = false;
      state.run.status = 'cancelled';
      state.run.blocked = null;
      state.run.scheduler.executionSlots = {};
      state.run.scheduler.blocked = null;
      for (const turn of state.run.turns) {
        if (turn.status === 'active') {
          turn.status = 'cancelled';
          turn.permissionStatus = 'cancelled';
          turn.terminationEvidence = {
            status: 'terminated',
            callRef: turn.callRef,
            termination: { exited: true, reason: 'fixture cancellation committed' },
          };
        }
      }
      for (const item of state.run.nodes) item.status = 'cancelled';
      return {
        state,
        events: [{ type: 'cancel_committed' }],
      };
    });
    assert.equal(cancellation.run.status, 'cancelled');
    releaseReport.resolve();
    const result = await running;
    assert.equal(result.status, 'cancelled', JSON.stringify(result));

    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.cancelled, true);
    assert.equal(recovered.state.cancelling, false);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.run.turns[0].status, 'cancelled');
    assert.equal(recovered.state.run.nodes[0].status, 'cancelled');
    assert.equal(recovered.state.run.scheduler.executionSlots.a, undefined);
    assert.equal(recovered.state.run.results.length, 0);
    assert.equal(
      recovered.events.some((event) => (
        event.type === 'late_effect_unknown_ignored_after_cancellation'
        && event.turnId === activeTurn.turnId
      )),
      true,
      JSON.stringify(recovered.events),
    );
  } finally {
    releaseTurn.resolve();
    releaseReport.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('resume_retries_an_explicitly_failed_node_within_turn_budget', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => {
      if (attempt === 1) {
        return {
          outcome: 'fail',
          body: {
            error: {
              code: 'retryable_fixture_failure',
              message: 'retry after an explicit resume',
            },
          },
        };
      }
      return { outcome: 'propose', body: { retriedOnAttempt: attempt } };
    },
  });
  const fixture = await setupRun({
    runId: 'run-resume-failed-node',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    limits: { maxTurns: 2 },
  });
  try {
    const failedRun = await fixture.scheduler.run(fixture.runId);
    assert.equal(failedRun.status, 'blocked', JSON.stringify(failedRun));
    assert.equal(failedRun.blocked.code, 'node_failed', JSON.stringify(failedRun));
    const failed = await fixture.store.recover(fixture.runId);
    assert.equal(failed.state.run.turns[0].status, 'failed');
    assert.equal(failed.state.run.nodes[0].status, 'failed');
    assert.equal(failed.state.run.scheduler.turnCounter, 1);
    assert.equal(adapter.calls, 1);

    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-failed-node',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapter.calls, 2);

    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.status, 'completed');
    assert.equal(recovered.state.run.nodes[0].status, 'completed');
    assert.equal(recovered.state.run.turns[0].status, 'failed');
    assert.equal(recovered.state.run.turns[1].status, 'completed');
    assert.equal(recovered.state.run.scheduler.turnCounter, 2);
    assert.equal(recovered.state.run.results.length, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('failed_node_resume_does_not_waive_the_turn_budget', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({
      outcome: 'fail',
      body: {
        error: {
          code: 'fixture_failure',
          message: 'fixture failure consumes the turn budget',
        },
      },
    }),
  });
  const fixture = await setupRun({
    runId: 'run-resume-failed-node-budget',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    limits: { maxTurns: 1 },
  });
  try {
    const failedRun = await fixture.scheduler.run(fixture.runId);
    assert.equal(failedRun.status, 'blocked');
    assert.equal(failedRun.blocked.code, 'node_failed');

    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-failed-node-without-budget',
    });
    assert.equal(resumed.status, 'blocked', JSON.stringify(resumed));
    assert.equal(resumed.blocked.code, 'turn_budget_exhausted', JSON.stringify(resumed));
    assert.equal(adapter.calls, 1);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.scheduler.turnCounter, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('close_in_progress_dispatch_pauses_without_materializing_adapter_failure', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({
      outcome: 'propose',
      body: { resumedAfterClose: true },
    }),
  });
  const fixture = await setupRun({
    runId: 'run-close-in-progress-pause',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    limits: { maxTurns: 1 },
  });
  const closeStarted = deferred();
  const releaseClose = deferred();
  let closeSettled = false;
  let pauseNextStart = true;
  let closePromise = null;
  const startTurn = fixture.scheduler.runtime.startTurn.bind(
    fixture.scheduler.runtime,
  );
  fixture.scheduler.runtime.startTurn = async (...args) => {
    if (!pauseNextStart) return startTurn(...args);
    pauseNextStart = false;
    closePromise = (async () => {
      closeStarted.resolve();
      await releaseClose.promise;
      closeSettled = true;
      return { ok: true, status: 'closed' };
    })();
    await closeStarted.promise;
    return {
      kind: 'failure',
      ok: false,
      status: 'paused',
      code: 'close_in_progress',
      message: 'the managed session cannot start a turn while close is in progress',
      details: null,
    };
  };
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    const paused = await running;
    assert.equal(paused.status, 'blocked', JSON.stringify(paused));
    assert.equal(paused.blocked.code, 'close_in_progress', JSON.stringify(paused));
    assert.equal(adapter.calls, 0);
    assert.equal(closeSettled, false);

    const deferredState = await fixture.store.recover(fixture.runId);
    const deferredRun = deferredState.state.run;
    assert.equal(deferredRun.nodes[0].status, 'pending', JSON.stringify(deferredRun.nodes[0]));
    assert.equal(deferredRun.nodes[0].failure, undefined);
    assert.equal(deferredRun.results.length, 0);
    assert.equal(
      deferredRun.turns.some((turn) => turn.status === 'failed'),
      false,
      JSON.stringify(deferredRun.turns),
    );
    assert.equal(deferredRun.scheduler.turnCounter, 0);
    assert.equal(deferredRun.scheduler.executionSlots.a, undefined);
    assert.equal(
      deferredRun.scheduler.abandonedDispatches?.length || 0,
      0,
    );

    releaseClose.resolve();
    assert.deepEqual(await closePromise, { ok: true, status: 'closed' });
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-after-close-in-progress',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapter.calls, 1);

    const completed = await fixture.store.recover(fixture.runId);
    assert.equal(completed.state.run.status, 'completed');
    assert.equal(completed.state.run.nodes[0].status, 'completed');
    assert.equal(completed.state.run.scheduler.turnCounter, 1);
    assert.equal(completed.state.run.results.length, 1);
  } finally {
    releaseClose.resolve();
    await running?.catch(() => {});
    await closePromise?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('close_pause_rolls_back_sibling_between_session_open_and_start', async () => {
  const adapterA = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({
      outcome: 'propose',
      body: { participant: 'a' },
    }),
  });
  const adapterB = createSyntheticAdapter({
    adapterId: 'b',
    script: async () => ({
      outcome: 'propose',
      body: { participant: 'b' },
    }),
  });
  const fixture = await setupRun({
    runId: 'run-close-pause-sibling',
    participants: [participant('a'), participant('b')],
    nodes: [node('n1', 'a'), node('n2', 'b')],
    adapters: { a: adapterA, b: adapterB },
    limits: { maxTurns: 2 },
  });
  const closeStarted = deferred();
  const releaseClose = deferred();
  const siblingOpenStarted = deferred();
  const releaseSiblingOpen = deferred();
  let closeSettled = false;
  let pauseSessionA = true;
  let closePromise = null;
  const openSessionB = adapterB.openSession.bind(adapterB);
  adapterB.openSession = async (context) => {
    siblingOpenStarted.resolve();
    await releaseSiblingOpen.promise;
    return openSessionB(context);
  };
  const openSession = fixture.scheduler.runtime.openSession.bind(
    fixture.scheduler.runtime,
  );
  fixture.scheduler.runtime.openSession = async (adapter, context) => {
    if (adapter === adapterA) {
      await siblingOpenStarted.promise;
    }
    return openSession(adapter, context);
  };
  const startTurn = fixture.scheduler.runtime.startTurn.bind(
    fixture.scheduler.runtime,
  );
  fixture.scheduler.runtime.startTurn = async (adapter, session, input, options) => {
    if (input.participantId !== 'a' || !pauseSessionA) {
      return startTurn(adapter, session, input, options);
    }
    pauseSessionA = false;
    closePromise = (async () => {
      closeStarted.resolve();
      await releaseClose.promise;
      closeSettled = true;
      return { ok: true, status: 'closed' };
    })();
    await closeStarted.promise;
    return {
      kind: 'failure',
      ok: false,
      status: 'paused',
      code: 'close_in_progress',
      message: 'the managed session cannot start a turn while close is in progress',
      details: null,
    };
  };
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await Promise.all([closeStarted.promise, siblingOpenStarted.promise]);

    let deferredState = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      deferredState = await fixture.store.recover(fixture.runId);
      if (deferredState.state.run.scheduler.blocked?.code === 'close_in_progress') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      deferredState.state.run.scheduler.blocked?.code,
      'close_in_progress',
      JSON.stringify(deferredState.state.run.scheduler.blocked),
    );

    releaseSiblingOpen.resolve();
    const paused = await running;
    assert.equal(paused.status, 'blocked', JSON.stringify(paused));
    assert.equal(paused.blocked.code, 'close_in_progress', JSON.stringify(paused));
    assert.equal(adapterA.calls, 0);
    assert.equal(adapterB.calls, 0);
    assert.equal(closeSettled, false);

    deferredState = await fixture.store.recover(fixture.runId);
    const deferredRun = deferredState.state.run;
    assert.deepEqual(
      deferredRun.nodes.map((item) => [item.nodeId, item.status, item.attempt]),
      [
        ['n1', 'pending', 0],
        ['n2', 'pending', 0],
      ],
      JSON.stringify(deferredRun.nodes),
    );
    assert.equal(
      deferredRun.turns.some((turn) => turn.status === 'active'),
      false,
      JSON.stringify(deferredRun.turns),
    );
    assert.equal(deferredRun.scheduler.executionSlots.a, undefined);
    assert.equal(deferredRun.scheduler.executionSlots.b, undefined);
    assert.equal(deferredRun.scheduler.turnCounter, 0);
    assert.equal(deferredRun.scheduler.abandonedDispatches?.length || 0, 0);
    assert.equal(deferredRun.results.length, 0);

    releaseClose.resolve();
    assert.deepEqual(await closePromise, { ok: true, status: 'closed' });
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      requestId: 'resume-after-sibling-close-pause',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapterA.calls, 1);
    assert.equal(adapterB.calls, 1);

    const completed = await fixture.store.recover(fixture.runId);
    assert.equal(completed.state.run.status, 'completed');
    assert.deepEqual(
      completed.state.run.nodes.map((item) => [item.nodeId, item.status]),
      [
        ['n1', 'completed'],
        ['n2', 'completed'],
      ],
    );
    assert.equal(completed.state.run.scheduler.turnCounter, 2);
    assert.equal(completed.state.run.results.length, 2);
  } finally {
    releaseSiblingOpen.resolve();
    releaseClose.resolve();
    await running?.catch(() => {});
    await closePromise?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('close_pause_blocks_sibling_before_dispatch_reservation', async () => {
  const adapterA = createSyntheticAdapter({
    adapterId: 'a',
    script: async () => ({
      outcome: 'propose',
      body: { participant: 'a' },
    }),
  });
  const adapterB = createSyntheticAdapter({
    adapterId: 'b',
    script: async () => ({
      outcome: 'propose',
      body: { participant: 'b' },
    }),
  });
  const fixture = await setupRun({
    runId: 'run-close-pause-before-reservation',
    participants: [participant('a'), participant('b')],
    nodes: [node('n1', 'a'), node('n2', 'b')],
    adapters: { a: adapterA, b: adapterB },
    limits: { maxTurns: 2 },
  });
  const closeStarted = deferred();
  const releaseClose = deferred();
  const siblingSelectionStarted = deferred();
  const releaseSiblingSelection = deferred();
  let closeSettled = false;
  let closePromise = null;
  let pauseSessionA = true;
  let bCapabilityCalls = 0;
  const getCapabilityB = adapterB.getCapability.bind(adapterB);
  adapterB.getCapability = async (...args) => {
    bCapabilityCalls += 1;
    if (bCapabilityCalls === 2) {
      siblingSelectionStarted.resolve();
      await releaseSiblingSelection.promise;
    }
    return getCapabilityB(...args);
  };
  const startTurn = fixture.scheduler.runtime.startTurn.bind(
    fixture.scheduler.runtime,
  );
  fixture.scheduler.runtime.startTurn = async (adapter, session, input, options) => {
    if (input.participantId !== 'a' || !pauseSessionA) {
      return startTurn(adapter, session, input, options);
    }
    pauseSessionA = false;
    if (!closePromise) {
      closePromise = (async () => {
        closeStarted.resolve();
        await releaseClose.promise;
        closeSettled = true;
        return { ok: true, status: 'closed' };
      })();
    }
    await closeStarted.promise;
    return {
      kind: 'failure',
      ok: false,
      status: 'paused',
      code: 'close_in_progress',
      message: 'the managed session cannot start a turn while close is in progress',
      details: null,
    };
  };
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await Promise.all([closeStarted.promise, siblingSelectionStarted.promise]);

    let deferredState = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      deferredState = await fixture.store.recover(fixture.runId);
      if (deferredState.state.run.scheduler.blocked?.code === 'close_in_progress') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      deferredState.state.run.scheduler.blocked?.code,
      'close_in_progress',
      JSON.stringify(deferredState.state.run.scheduler.blocked),
    );

    releaseSiblingSelection.resolve();
    const paused = await running;
    assert.equal(paused.status, 'blocked', JSON.stringify(paused));
    assert.equal(paused.blocked.code, 'close_in_progress', JSON.stringify(paused));
    assert.equal(adapterA.calls, 0);
    assert.equal(adapterB.calls, 0);
    assert.equal(closeSettled, false);

    deferredState = await fixture.store.recover(fixture.runId);
    const deferredRun = deferredState.state.run;
    assert.equal(deferredState.state.run.scheduler.blocked?.code, 'close_in_progress');
    assert.deepEqual(
      deferredRun.nodes.map((item) => [item.nodeId, item.status, item.attempt]),
      [
        ['n1', 'pending', 0],
        ['n2', 'pending', 0],
      ],
      JSON.stringify(deferredRun.nodes),
    );
    assert.equal(
      deferredRun.turns.some((turn) => turn.nodeId === 'n2'),
      false,
      JSON.stringify(deferredRun.turns),
    );
    assert.equal(
      deferredRun.scheduler.dispatchIntents.some((intent) => intent.nodeId === 'n2'),
      false,
      JSON.stringify(deferredRun.scheduler.dispatchIntents),
    );
    assert.equal(deferredRun.scheduler.executionSlots.a, undefined);
    assert.equal(deferredRun.scheduler.executionSlots.b, undefined);
    assert.equal(deferredRun.scheduler.turnCounter, 0);
    assert.equal(deferredRun.scheduler.abandonedDispatches?.length || 0, 0);
    assert.equal(deferredRun.results.length, 0);

    releaseClose.resolve();
    assert.deepEqual(await closePromise, { ok: true, status: 'closed' });
    const resumed = await fixture.scheduler.resume(fixture.runId, {
      requestId: 'resume-after-pre-reservation-close-pause',
    });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(adapterA.calls, 1);
    assert.equal(adapterB.calls, 1);

    const completed = await fixture.store.recover(fixture.runId);
    assert.equal(completed.state.run.status, 'completed');
    assert.deepEqual(
      completed.state.run.nodes.map((item) => [item.nodeId, item.status]),
      [
        ['n1', 'completed'],
        ['n2', 'completed'],
      ],
    );
    assert.equal(completed.state.run.scheduler.turnCounter, 2);
    assert.equal(completed.state.run.results.length, 2);
  } finally {
    releaseSiblingSelection.resolve();
    releaseClose.resolve();
    await running?.catch(() => {});
    await closePromise?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

const commitCancellationAtDispatchBoundary = async (fixture) => (
  fixture.store.transact(fixture.runId, {}, (state) => {
    state.cancelled = true;
    state.cancelling = false;
    state.run.status = 'cancelled';
    state.run.blocked = null;
    state.run.scheduler.executionSlots = {};
    state.run.scheduler.blocked = null;
    for (const turn of state.run.turns) {
      turn.status = 'cancelled';
      turn.permissionStatus = 'cancelled';
      turn.terminationEvidence = {
        status: 'terminated',
        callRef: turn.callRef,
        termination: { exited: true, reason: 'fixture cancellation committed' },
      };
    }
    for (const item of state.run.nodes) item.status = 'cancelled';
    return {
      state,
      events: [{ type: 'cancel_committed' }],
    };
  })
);

const createRetryableCleanupFixture = async ({
  runId,
  adapterId,
  session,
}) => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const seedAdapter = createSyntheticAdapter({ adapterId });
  seedAdapter.openSession = async () => {
    openStarted.resolve();
    await releaseOpen.promise;
    return structuredClone(session);
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId,
    participants: [participant('a', adapterId)],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  const running = fixture.scheduler.run(fixture.runId);
  await openStarted.promise;
  await commitCancellationAtDispatchBoundary(fixture);
  releaseOpen.resolve();
  await running;
  const recovered = await fixture.store.recover(fixture.runId);
  const record = recovered.state.run.scheduler.abandonedDispatches[0];
  assert.equal(record.cleanup.status, 'retryable');
  return { fixture, record, seedAdapter };
};

test('pre_start_guard_authorize_public_cancel_effect_unknown', async () => {
  const authorizeStarted = deferred();
  const releaseAuthorize = deferred();
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  const fixture = await setupRun({
    runId: 'run-authorize-public-cancel',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    authorizeDispatch: async () => {
      authorizeStarted.resolve();
      await releaseAuthorize.promise;
      return true;
    },
  });
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await authorizeStarted.promise;
    const cancelled = await fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-during-authorize',
    });
    assert.equal(cancelled.status, 'blocked', JSON.stringify(cancelled));
    assert.equal(cancelled.blocked.code, 'effect_unknown', JSON.stringify(cancelled));

    releaseAuthorize.resolve();
    await running;
    assert.equal(adapter.calls, 0);
    assert.equal(adapter.openCount, 0);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.cancelling, true);
    assert.equal(recovered.state.run.turns[0].status, 'effect_unknown');
  } finally {
    releaseAuthorize.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

for (const boundary of ['authorize', 'workspace', 'session']) {
  test(`pre_start_guard_committed_cancel_${boundary}`, async () => {
    const boundaryStarted = deferred();
    const releaseBoundary = deferred();
    let closeCount = 0;
    let releaseCount = 0;
    let workspacePath = null;
    const adapter = createSyntheticAdapter({ adapterId: 'a' });
    adapter.closeSession = async () => {
      closeCount += 1;
      return { ok: true };
    };
    const worktreeManager = boundary === 'workspace'
      ? {
          async releaseWriterWorktree() {
            releaseCount += 1;
            if (workspacePath) await rm(workspacePath, { recursive: true, force: true });
            return { ok: true, status: 'released' };
          },
        }
      : null;
    const fixture = await setupRun({
      runId: `run-committed-cancel-${boundary}`,
      participants: [participant('a')],
      nodes: [node('n1', 'a')],
      adapters: { a: adapter },
      worktreeManager,
      authorizeDispatch: boundary === 'authorize'
        ? async () => {
            boundaryStarted.resolve();
            await releaseBoundary.promise;
            return true;
          }
        : null,
    });
    if (boundary === 'workspace') {
      workspacePath = path.join(fixture.root, 'abandoned-result-workspace');
      fixture.scheduler.runtime.prepareWorkspace = async () => {
        await mkdir(workspacePath, { recursive: true });
        boundaryStarted.resolve();
        await releaseBoundary.promise;
        return {
          ok: true,
          status: 'ready',
          workspace: {
            path: workspacePath,
            writeScope: [],
            executionFence: {},
          },
          executionFence: {},
        };
      };
    }
    if (boundary === 'session') {
      const openSession = adapter.openSession.bind(adapter);
      adapter.openSession = async (context) => {
        boundaryStarted.resolve();
        await releaseBoundary.promise;
        return openSession(context);
      };
    }

    let running = null;
    try {
      running = fixture.scheduler.run(fixture.runId);
      await boundaryStarted.promise;
      const cancellation = await commitCancellationAtDispatchBoundary(fixture);
      assert.equal(cancellation.run.status, 'cancelled');

      releaseBoundary.resolve();
      await running;
      assert.equal(adapter.calls, 0);
      assert.equal(adapter.openCount, boundary === 'session' ? 1 : 0);
      assert.equal(releaseCount, boundary === 'workspace' ? 1 : 0);
      assert.equal(closeCount, boundary === 'session' ? 1 : 0);
      assert.equal(fixture.scheduler.runtime.liveSessions.size, 0);
      if (workspacePath) {
        await assert.rejects(access(workspacePath), { code: 'ENOENT' });
      }
      const recovered = await fixture.store.recover(fixture.runId);
      assert.equal(recovered.state.cancelled, true);
      assert.equal(recovered.state.cancelling, false);
      assert.equal(recovered.state.run.status, 'cancelled');
      assert.equal(recovered.state.run.turns[0].status, 'cancelled');
      assert.equal(recovered.state.run.nodes[0].status, 'cancelled');
      assert.equal(recovered.state.run.scheduler.executionSlots.a, undefined);
      if (boundary !== 'authorize') {
        assert.equal(recovered.state.run.scheduler.abandonedDispatches.length, 1);
        assert.equal(
          recovered.events.some((event) => (
            event.type === 'dispatch_abandoned'
            && event.cleanup?.[boundary === 'workspace' ? 'workspace' : 'session']?.ok === true
          )),
          true,
          JSON.stringify(recovered.events),
        );
      }
    } finally {
      releaseBoundary.resolve();
      await running?.catch(() => {});
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test('pre_start_guard_committed_cancel_resume_closes_reopened_session', async () => {
  const resumeStarted = deferred();
  const releaseResume = deferred();
  let closeCount = 0;
  let resumeCount = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.resumeSession = async (handle, expected) => {
    resumeCount += 1;
    resumeStarted.resolve();
    await releaseResume.promise;
    return {
      ...handle,
      expected,
      native: true,
    };
  };
  adapter.closeSession = async () => {
    closeCount += 1;
    return { ok: true };
  };
  const fixture = await setupRun({
    runId: 'run-committed-cancel-resume',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.scheduler.sessionHandles.a = {
      handle: 'seed-session-a',
      participantId: 'a',
      adapterId: 'a',
      expectedRoot: fixture.controlRoot,
      cwd: fixture.controlRoot,
    };
    return { state };
  });
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await resumeStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);

    releaseResume.resolve();
    await running;
    assert.equal(resumeCount, 1);
    assert.equal(adapter.calls, 0);
    assert.equal(closeCount, 1);
    assert.equal(fixture.scheduler.runtime.liveSessions.size, 0);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.run.turns[0].status, 'cancelled');
    assert.equal(recovered.state.run.scheduler.abandonedDispatches.length, 1);
    assert.equal(
      recovered.state.run.scheduler.abandonedDispatches[0].cleanup.session.ok,
      true,
    );
  } finally {
    releaseResume.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('dispatch_admission_blocks_cancel_until_startTurn_entry', async () => {
  const preludeStarted = deferred();
  const releasePrelude = deferred();
  const adapterEffectStarted = deferred();
  const releaseAdapterEffect = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'a',
    script: async ({ attempt }) => {
      if (attempt === 1) {
        return {
          outcome: 'fail',
          body: {
            error: {
              code: 'retryable_fixture_failure',
              message: 'resume after the first failure',
            },
          },
        };
      }
      adapterEffectStarted.resolve();
      await releaseAdapterEffect.promise;
      return { outcome: 'propose', body: { attempt } };
    },
  });
  const fixture = await setupRun({
    runId: 'run-dispatch-admission-cancel',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
  });
  let resumePromise = null;
  let cancelPromise = null;
  try {
    const failed = await fixture.scheduler.run(fixture.runId);
    assert.equal(failed.status, 'blocked', JSON.stringify(failed));
    assert.equal(failed.blocked.code, 'node_failed', JSON.stringify(failed));
    assert.equal(adapter.calls, 1);

    const startTurn = fixture.scheduler.runtime.startTurn.bind(fixture.scheduler.runtime);
    fixture.scheduler.runtime.startTurn = async (...args) => {
      preludeStarted.resolve();
      await releasePrelude.promise;
      return startTurn(...args);
    };

    resumePromise = fixture.scheduler.resume(fixture.runId, {
      nodeId: 'n1',
      requestId: 'resume-before-dispatch-admission-cancel',
    });
    await preludeStarted.promise;
    cancelPromise = fixture.scheduler.cancel(fixture.runId, {
      requestId: 'cancel-before-adapter-entry',
    });
    const cancellationOrder = await Promise.race([
      cancelPromise.then(() => 'settled', () => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 75)),
    ]);
    assert.equal(cancellationOrder, 'waiting');

    releasePrelude.resolve();
    await adapterEffectStarted.promise;
    const cancelled = await cancelPromise;
    assert.equal(cancelled.status, 'completed', JSON.stringify(cancelled));
    assert.equal(cancelled.details.cancelled, true);
    releaseAdapterEffect.resolve();
    const resumed = await resumePromise;
    assert.equal(resumed.status, 'cancelled', JSON.stringify(resumed));
    assert.equal(adapter.calls, 2);
    assert.equal(
      adapter.events.filter((event) => event.type === 'startTurn').length,
      2,
    );
  } finally {
    releasePrelude.resolve();
    releaseAdapterEffect.resolve();
    await Promise.allSettled([resumePromise, cancelPromise].filter(Boolean));
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('store_with_run_effect_serializes_transactions_until_effect_entry', async () => {
  const effectStarted = deferred();
  const releaseEffect = deferred();
  const fixture = await setupRun({
    runId: 'run-store-effect-lock',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: createSyntheticAdapter({ adapterId: 'a' }) },
  });
  let transactionEntered = false;
  try {
    const effect = fixture.store.withRunEffect(fixture.runId, async ({
      state,
      assertOwned,
    }) => {
      assert.equal(state.run.runId, fixture.runId);
      effectStarted.resolve();
      await releaseEffect.promise;
      await assertOwned();
      return { entered: true };
    });
    await effectStarted.promise;
    const transaction = fixture.store.transact(fixture.runId, {}, (state) => {
      transactionEntered = true;
      return { state };
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(transactionEntered, false);

    releaseEffect.resolve();
    assert.deepEqual(await effect, { entered: true });
    await transaction;
    assert.equal(transactionEntered, true);
  } finally {
    releaseEffect.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('abandonment_journal_precedes_bounded_session_cleanup_and_retries_original_handle', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const closeStarted = deferred();
  const releaseClose = deferred();
  const receivedHandles = [];
  let closeAttempts = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.openSession = async (context) => {
    openStarted.resolve();
    await releaseOpen.promise;
    return {
      handle: 'journal-session-a',
      expectedRoot: context.controlRoot,
      participantId: 'a',
      adapterId: 'a',
      cwd: context.cwd || null,
    };
  };
  adapter.closeSession = async (session) => {
    closeAttempts += 1;
    receivedHandles.push(structuredClone(session));
    if (closeAttempts === 1) {
      closeStarted.resolve();
      await releaseClose.promise;
    }
    return { ok: true, status: 'closed' };
  };
  const fixture = await setupRun({
    runId: 'run-cleanup-journal-session',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    cleanupTimeoutMs: 250,
  });
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await closeStarted.promise;

    const pending = await fixture.store.recover(fixture.runId);
    const pendingRecord = pending.state.run.scheduler.abandonedDispatches?.[0];
    assert.ok(pendingRecord, JSON.stringify(pending.state.run.scheduler));
    assert.equal(pendingRecord.cleanup.status, 'pending');
    assert.equal(pendingRecord.session.handle, 'journal-session-a');

    const bounded = await Promise.race([
      running.then(() => 'settled', () => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 1_000)),
    ]);
    assert.equal(bounded, 'settled');
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');
    assert.equal(failedRecord.cleanup.session.code, 'session_close_timeout');
    assert.equal(failedRecord.session.handle, 'journal-session-a');
    assert.equal(fixture.scheduler.runtime.liveSessions.size, 1);
    assert.notEqual(
      [...fixture.scheduler.runtime.liveSessions.values()][0].closed,
      true,
    );

    releaseClose.resolve();
    const retried = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
    assert.equal(closeAttempts, 2);
    assert.equal(receivedHandles[0].handle, 'journal-session-a');
    assert.equal(receivedHandles[1].handle, 'journal-session-a');
    assert.equal(fixture.scheduler.runtime.liveSessions.size, 0);
    const completed = await fixture.store.recover(fixture.runId);
    const completedRecord = completed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(completedRecord.cleanup.status, 'completed');
    assert.equal(completedRecord.cleanup.session.status, 'closed');
  } finally {
    releaseOpen.resolve();
    releaseClose.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('abandonment_journal_precedes_bounded_workspace_release_and_retries_original_handle', async () => {
  const prepareStarted = deferred();
  const releasePrepare = deferred();
  const releaseStarted = deferred();
  const releaseFirst = deferred();
  let releaseAttempts = 0;
  let workspacePath = null;
  const worktreeManager = {
    async releaseWriterWorktree() {
      releaseAttempts += 1;
      if (releaseAttempts === 1) {
        releaseStarted.resolve();
        await releaseFirst.promise;
      }
      await rm(workspacePath, { recursive: true, force: true });
      return { ok: true, status: 'released' };
    },
  };
  const fixture = await setupRun({
    runId: 'run-cleanup-journal-workspace',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: createSyntheticAdapter({ adapterId: 'a' }) },
    worktreeManager,
    cleanupTimeoutMs: 250,
  });
  workspacePath = path.join(fixture.root, 'journal-result-workspace');
  fixture.scheduler.runtime.prepareWorkspace = async () => {
    await mkdir(workspacePath, { recursive: true });
    prepareStarted.resolve();
    await releasePrepare.promise;
    return {
      ok: true,
      status: 'ready',
      workspace: {
        path: workspacePath,
        writeScope: [],
        executionFence: {},
      },
      executionFence: {},
    };
  };
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await prepareStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releasePrepare.resolve();
    await releaseStarted.promise;

    const pending = await fixture.store.recover(fixture.runId);
    const pendingRecord = pending.state.run.scheduler.abandonedDispatches?.[0];
    assert.ok(pendingRecord, JSON.stringify(pending.state.run.scheduler));
    assert.equal(pendingRecord.cleanup.status, 'pending');
    assert.equal(pendingRecord.workspace.path, workspacePath);

    const bounded = await Promise.race([
      running.then(() => 'settled', () => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 1_000)),
    ]);
    assert.equal(bounded, 'settled');
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');
    assert.equal(failedRecord.cleanup.workspace.code, 'workspace_release_timeout');
    assert.equal(failedRecord.workspace.path, workspacePath);
    await access(workspacePath);

    releaseFirst.resolve();
    const retried = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
    assert.equal(releaseAttempts, 2);
    await assert.rejects(access(workspacePath), { code: 'ENOENT' });
  } finally {
    releasePrepare.resolve();
    releaseFirst.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cleanup_close_uses_the_original_live_session_object_for_weak_map_adapters', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const sessionRuntimes = new WeakMap();
  let closeCalls = 0;
  let closeSawOriginal = false;
  let providerClosed = false;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.openSession = async (context) => {
    const session = {
      handle: 'weakmap-session-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
      privateProviderState: 'must-not-enter-journal',
    };
    sessionRuntimes.set(session, { providerClosed: false });
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  adapter.closeSession = async (session) => {
    closeCalls += 1;
    const runtime = sessionRuntimes.get(session);
    closeSawOriginal ||= Boolean(runtime);
    if (!runtime) {
      return {
        ok: false,
        code: 'weakmap_session_missing',
        message: 'cleanup must receive the original live session object',
      };
    }
    runtime.providerClosed = true;
    providerClosed = true;
    return { ok: true, status: 'closed' };
  };
  const fixture = await setupRun({
    runId: 'run-cleanup-weakmap-session',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    cleanupTimeoutMs: 250,
  });
  let running = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await running;

    assert.equal(closeCalls, 1);
    assert.equal(closeSawOriginal, true);
    assert.equal(providerClosed, true);
    const recovered = await fixture.store.recover(fixture.runId);
    const record = recovered.state.run.scheduler.abandonedDispatches[0];
    assert.equal(record.cleanup.status, 'completed', JSON.stringify(record));
    assert.equal(record.session.privateProviderState, undefined);
  } finally {
    releaseOpen.resolve();
    await running?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('concurrent_cleanup_retries_are_claim_fenced_and_completed_is_terminal', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const firstRetryStarted = deferred();
  const releaseFirstRetry = deferred();
  let closeCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.openSession = async (context) => {
    const session = {
      handle: 'claim-fence-session-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  adapter.closeSession = async () => {
    closeCalls += 1;
    if (closeCalls === 1) {
      return {
        ok: false,
        code: 'seed_cleanup_failure',
        message: 'seed retryable cleanup',
      };
    }
    if (closeCalls === 2) {
      firstRetryStarted.resolve();
      await releaseFirstRetry.promise;
      return {
        ok: false,
        code: 'late_failure',
        message: 'late cleanup failure',
      };
    }
    return { ok: true, status: 'closed' };
  };
  const fixture = await setupRun({
    runId: 'run-cleanup-claim-fence',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    cleanupTimeoutMs: 1_000,
  });
  let running = null;
  let firstRetry = null;
  let competingRetry = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await running;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    firstRetry = fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    await firstRetryStarted.promise;
    const active = await fixture.store.recover(fixture.runId);
    const activeRecord = active.state.run.scheduler.abandonedDispatches[0];
    assert.equal(typeof activeRecord.claim.attemptId, 'string');
    assert.equal(typeof activeRecord.claim.fence, 'string');
    assert.ok(activeRecord.claim.leaseUntil);

    competingRetry = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(competingRetry.status, 'rejected');
    assert.equal(competingRetry.code, 'cleanup_claim_busy');
    assert.equal(closeCalls, 2);

    releaseFirstRetry.resolve();
    const firstResult = await firstRetry;
    assert.equal(firstResult.cleanup.status, 'retryable');
    const finalRetry = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(finalRetry.cleanup.status, 'completed');
    const terminal = await fixture.store.recover(fixture.runId);
    const terminalRecord = terminal.state.run.scheduler.abandonedDispatches[0];
    assert.equal(terminalRecord.cleanup.status, 'completed');
    const replay = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(replay.cleanup.status, 'completed');
    assert.equal(closeCalls, 3);
  } finally {
    releaseOpen.resolve();
    releaseFirstRetry.resolve();
    await running?.catch(() => {});
    await Promise.allSettled([firstRetry, competingRetry].filter(Boolean));
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('expired_cleanup_lease_rejects_stale_attempt_results_after_retry_completion', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const oldAttemptStarted = deferred();
  const releaseOldAttempt = deferred();
  let closeCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.openSession = async (context) => {
    const session = {
      handle: 'lease-fence-session-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  adapter.closeSession = async () => {
    closeCalls += 1;
    if (closeCalls === 1) {
      return {
        ok: false,
        code: 'seed_cleanup_failure',
        message: 'seed retryable cleanup',
      };
    }
    if (closeCalls === 2) {
      oldAttemptStarted.resolve();
      await releaseOldAttempt.promise;
      return {
        ok: false,
        code: 'late_cleanup_failure',
        message: 'old attempt failed after its lease expired',
      };
    }
    return { ok: true, status: 'closed' };
  };
  const fixture = await setupRun({
    runId: 'run-cleanup-lease-fence',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    cleanupTimeoutMs: 250,
    cleanupLeaseMs: 25,
  });
  let running = null;
  let oldAttempt = null;
  try {
    running = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await running;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    oldAttempt = fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    await oldAttemptStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const replacement = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(replacement.cleanup.status, 'completed', JSON.stringify(replacement));

    releaseOldAttempt.resolve();
    const stale = await oldAttempt;
    assert.equal(stale.status, 'rejected', JSON.stringify(stale));
    assert.equal(stale.code, 'cleanup_attempt_stale');
    const terminal = await fixture.store.recover(fixture.runId);
    const terminalRecord = terminal.state.run.scheduler.abandonedDispatches[0];
    assert.equal(terminalRecord.cleanup.status, 'completed');
    assert.equal(closeCalls, 3);
  } finally {
    releaseOpen.resolve();
    releaseOldAttempt.resolve();
    await running?.catch(() => {});
    await oldAttempt?.catch(() => {});
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cleanup_claim_lease_starts_after_waiting_for_the_store_lock', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const retryCloseStarted = deferred();
  const releaseRetryClose = deferred();
  let closeCalls = 0;
  const adapter = createSyntheticAdapter({ adapterId: 'a' });
  adapter.openSession = async (context) => {
    const session = {
      handle: 'lock-wait-session-a',
      officialRef: 'thread-lock-wait-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  adapter.closeSession = async () => {
    closeCalls += 1;
    if (closeCalls === 1) {
      return {
        ok: false,
        code: 'seed_cleanup_failure',
        message: 'seed retryable cleanup',
      };
    }
    if (closeCalls === 2) {
      retryCloseStarted.resolve();
      await releaseRetryClose.promise;
    }
    return { ok: true, status: 'closed' };
  };
  const fixture = await setupRun({
    runId: 'run-cleanup-lock-wait-lease',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: adapter },
    cleanupTimeoutMs: 500,
    cleanupLeaseMs: 200,
  });
  const lockEntered = deferred();
  const releaseLock = deferred();
  let lockEffect = null;
  let retry = null;
  let competingRetry = null;
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    lockEffect = fixture.store.withRunEffect(fixture.runId, async () => {
      lockEntered.resolve();
      await releaseLock.promise;
      return { released: true };
    });
    await lockEntered.promise;
    retry = fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const lockReleasedAt = Date.now();
    releaseLock.resolve();
    await lockEffect;
    await retryCloseStarted.promise;

    const active = await fixture.store.recover(fixture.runId);
    const activeRecord = active.state.run.scheduler.abandonedDispatches[0];
    const claimedAt = Date.parse(activeRecord.claim.claimedAt);
    const leaseUntil = Date.parse(activeRecord.claim.leaseUntil);
    assert.ok(claimedAt >= lockReleasedAt, JSON.stringify(activeRecord.claim));
    assert.equal(leaseUntil - claimedAt, 200);

    competingRetry = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(competingRetry.status, 'rejected', JSON.stringify(competingRetry));
    assert.equal(competingRetry.code, 'cleanup_claim_busy');
    assert.equal(closeCalls, 2);

    releaseRetryClose.resolve();
    const completed = await retry;
    assert.equal(completed.cleanup.status, 'completed');
    assert.equal(closeCalls, 2);
  } finally {
    releaseOpen.resolve();
    releaseLock.resolve();
    releaseRetryClose.resolve();
    await lockEffect?.catch(() => {});
    await retry?.catch(() => {});
    await Promise.allSettled([competingRetry].filter(Boolean));
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('restart_cleanup_resumes_persisted_session_before_close', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const seedAdapter = createSyntheticAdapter({ adapterId: 'a' });
  seedAdapter.openSession = async (context) => {
    const session = {
      handle: 'restart-resume-session-a',
      officialRef: 'thread-restart-resume-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId: 'run-cleanup-restart-resume',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    let resumeCalls = 0;
    let closeCalls = 0;
    let resumedHandle = null;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'a' });
    restartedAdapter.resumeSession = async (session) => {
      resumeCalls += 1;
      resumedHandle = structuredClone(session);
      return {
        ...session,
        resumed: true,
      };
    };
    restartedAdapter.closeSession = async (session) => {
      closeCalls += 1;
      return {
        ok: session?.officialRef === 'thread-restart-resume-a',
        status: 'closed',
      };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });
    assert.equal(restarted.runtime.liveSessions.size, 0);

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
    assert.equal(resumeCalls, 1);
    assert.equal(closeCalls, 1);
    assert.equal(resumedHandle.handle, 'restart-resume-session-a');
    assert.equal(resumedHandle.officialRef, 'thread-restart-resume-a');
    assert.equal(
      restarted.runtime.liveSessions.has(`${fixture.runId}\0a`),
      false,
    );
  } finally {
    releaseOpen.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('restart_cleanup_resume_unavailable_becomes_terminal_recovery_required', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const seedAdapter = createSyntheticAdapter({ adapterId: 'a' });
  seedAdapter.openSession = async (context) => {
    const session = {
      handle: 'restart-unavailable-session-a',
      officialRef: 'thread-restart-unavailable-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId: 'run-cleanup-restart-unavailable',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    let resumeCalls = 0;
    let closeCalls = 0;
    const restartedAdapter = createSyntheticAdapter({
      adapterId: 'a',
      resumeSupported: false,
    });
    restartedAdapter.resumeSession = async () => {
      resumeCalls += 1;
      const error = new Error('persisted provider continuation is unavailable');
      error.code = 'native_resume_unavailable';
      throw error;
    };
    restartedAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });

    const first = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(first.cleanup.status, 'recovery_required', JSON.stringify(first));
    assert.equal(first.cleanup.retryable, false);
    assert.equal(first.cleanup.session.code, 'session_recovery_required');
    const replay = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(replay.cleanup.status, 'recovery_required', JSON.stringify(replay));
    assert.equal(replay.cleanup.retryable, false);
    assert.equal(resumeCalls, 1);
    assert.equal(closeCalls, 0);
  } finally {
    releaseOpen.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('restart_cleanup_rejects_mismatched_resumed_official_identity_before_close', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const seedAdapter = createSyntheticAdapter({ adapterId: 'a' });
  seedAdapter.openSession = async (context) => {
    const session = {
      handle: 'identity-mismatch-session-a',
      officialRef: 'thread-identity-original-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId: 'run-cleanup-identity-mismatch',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    let closeCalls = 0;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'a' });
    restartedAdapter.resumeSession = async (session) => ({
      ...session,
      officialRef: 'thread-identity-wrong-a',
    });
    restartedAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
    assert.equal(retried.cleanup.session.code, 'session_recovery_required');
    assert.equal(
      retried.cleanup.session.evidence.mismatchedField,
      'officialRef',
      JSON.stringify(retried.cleanup.session),
    );
    assert.equal(closeCalls, 0);
    assert.equal(
      restarted.runtime.liveSessions.has(`${fixture.runId}\0a`),
      false,
    );

    const terminal = await fixture.store.recover(fixture.runId);
    const terminalRecord = terminal.state.run.scheduler.abandonedDispatches[0];
    assert.equal(terminalRecord.cleanup.status, 'recovery_required');
    assert.equal(terminalRecord.cleanup.session.closed, undefined);
  } finally {
    releaseOpen.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cleanup_rejects_mismatched_live_official_identity_before_close', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const seedAdapter = createSyntheticAdapter({ adapterId: 'a' });
  seedAdapter.openSession = async (context) => {
    const session = {
      handle: 'live-identity-session-a',
      officialRef: 'thread-live-identity-original-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId: 'run-cleanup-live-identity',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    let closeCalls = 0;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'a' });
    restartedAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });
    restarted.runtime.liveSessions.set(`${fixture.runId}\0a`, {
      handle: 'live-identity-session-a',
      officialRef: 'thread-live-identity-wrong-a',
      adapterId: 'a',
      participantId: 'a',
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
    assert.equal(retried.cleanup.session.code, 'session_recovery_required');
    assert.equal(
      retried.cleanup.session.evidence.mismatchedField,
      'officialRef',
      JSON.stringify(retried.cleanup.session),
    );
    assert.equal(closeCalls, 0);
  } finally {
    releaseOpen.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

for (const scenario of [{
  field: 'adapterId',
  value: 'other-adapter',
  label: 'adapter',
}, {
  field: 'participantId',
  value: 'b',
  label: 'participant',
}]) {
  test(`cleanup_rejects_mismatched_live_${scenario.label}_identity_before_close`, async () => {
    const { fixture, record } = await createRetryableCleanupFixture({
      runId: `run-cleanup-live-${scenario.label}-identity`,
      adapterId: 'cleanup-a',
      session: {
        handle: 'live-composite-session-a',
        officialRef: 'thread-live-composite-a',
        adapterId: 'cleanup-a',
        participantId: 'a',
        cwd: null,
      },
    });
    try {
      let closeCalls = 0;
      const restartedAdapter = createSyntheticAdapter({ adapterId: 'cleanup-a' });
      restartedAdapter.closeSession = async () => {
        closeCalls += 1;
        return { ok: true, status: 'closed' };
      };
      const { CollabScheduler } = await load(SCHEDULER_MODULE);
      const restarted = new CollabScheduler({
        store: fixture.store,
        adapters: { a: restartedAdapter },
        cleanupTimeoutMs: 500,
      });
      restarted.runtime.liveSessions.set(`${fixture.runId}\0a`, {
        ...structuredClone(record.session),
        [scenario.field]: scenario.value,
      });

      const retried = await restarted.retryAbandonedDispatch(
        fixture.runId,
        record.cleanupId,
      );
      assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
      assert.equal(retried.cleanup.session.code, 'session_recovery_required');
      assert.equal(
        retried.cleanup.session.evidence.mismatchedField,
        scenario.field,
        JSON.stringify(retried.cleanup.session),
      );
      assert.equal(closeCalls, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test('legacy_synthesized_cleanup_handle_does_not_block_matching_provider_identity', async () => {
  const { fixture, record } = await createRetryableCleanupFixture({
    runId: 'run-cleanup-legacy-synthesized-handle',
    adapterId: 'codex',
    session: {
      officialRef: 'thread-legacy-cleanup-a',
      adapterId: 'codex',
      participantId: 'a',
      cwd: null,
    },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const current = state.run.scheduler.abandonedDispatches.find(
        (item) => item.cleanupId === record.cleanupId,
      );
      current.session.handle = current.session.officialRef;
      delete current.session.refVersion;
      delete current.session.handleSource;
      return { state };
    });

    let closeCalls = 0;
    let receivedSession = null;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'codex' });
    restartedAdapter.resumeSession = async (session) => {
      receivedSession = structuredClone(session);
      const { handle, ...providerSession } = session;
      return providerSession;
    };
    restartedAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      record.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
    assert.equal(receivedSession.officialRef, 'thread-legacy-cleanup-a');
    assert.equal(receivedSession.adapterId, 'codex');
    assert.equal(receivedSession.participantId, 'a');
    assert.equal(closeCalls, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cleanup_journal_uses_scheduler_adapter_when_provider_session_omits_adapter_id', async () => {
  const { fixture, record, seedAdapter } = await createRetryableCleanupFixture({
    runId: 'run-cleanup-provider-omits-adapter-id',
    adapterId: 'cleanup-a',
    session: {
      handle: 'provider-omits-adapter-session-a',
      officialRef: 'thread-provider-omits-adapter-a',
      participantId: 'a',
      cwd: null,
    },
  });
  try {
    assert.equal(record.session.adapterId, 'cleanup-a');
    assert.equal(record.session.participantId, 'a');
    seedAdapter.closeSession = async () => ({ ok: true, status: 'closed' });
    const retried = await fixture.scheduler.retryAbandonedDispatch(
      fixture.runId,
      record.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

for (const adapterField of ['adapterId', 'id']) {
  test(`cleanup_rejects_wrong_actual_adapter_${adapterField}`, async () => {
    const { fixture, record } = await createRetryableCleanupFixture({
      runId: `run-cleanup-wrong-adapter-${adapterField}`,
      adapterId: 'cleanup-a',
      session: {
        handle: 'wrong-actual-adapter-session-a',
        officialRef: 'thread-wrong-actual-adapter-a',
        adapterId: 'cleanup-a',
        participantId: 'a',
        cwd: null,
      },
    });
    try {
      let resumeCalls = 0;
      let closeCalls = 0;
      const wrongAdapter = createSyntheticAdapter({ adapterId: 'cleanup-a' });
      if (adapterField === 'adapterId') {
        wrongAdapter.adapterId = 'other-adapter';
      } else {
        delete wrongAdapter.adapterId;
        wrongAdapter.id = 'other-adapter';
      }
      wrongAdapter.resumeSession = async (session) => {
        resumeCalls += 1;
        return session;
      };
      wrongAdapter.closeSession = async () => {
        closeCalls += 1;
        return { ok: true, status: 'closed' };
      };
      const { CollabScheduler } = await load(SCHEDULER_MODULE);
      const restarted = new CollabScheduler({
        store: fixture.store,
        adapters: { a: wrongAdapter },
        cleanupTimeoutMs: 500,
      });

      const retried = await restarted.retryAbandonedDispatch(
        fixture.runId,
        record.cleanupId,
      );
      assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
      assert.equal(retried.cleanup.session.code, 'session_recovery_required');
      assert.equal(resumeCalls, 0);
      assert.equal(closeCalls, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test('cleanup_rejects_actual_adapter_without_object_identity', async () => {
  const { fixture, record } = await createRetryableCleanupFixture({
    runId: 'run-cleanup-adapter-object-identity-missing',
    adapterId: 'cleanup-a',
    session: {
      handle: 'adapter-object-identity-missing-session-a',
      officialRef: 'thread-adapter-object-identity-missing-a',
      adapterId: 'cleanup-a',
      participantId: 'a',
      cwd: null,
    },
  });
  try {
    let resumeCalls = 0;
    let closeCalls = 0;
    const adapterWithoutIdentity = createSyntheticAdapter({ adapterId: 'cleanup-a' });
    delete adapterWithoutIdentity.adapterId;
    adapterWithoutIdentity.resumeSession = async (session) => {
      resumeCalls += 1;
      return session;
    };
    adapterWithoutIdentity.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: adapterWithoutIdentity },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      record.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
    assert.equal(retried.cleanup.session.code, 'session_recovery_required');
    assert.equal(resumeCalls, 0);
    assert.equal(closeCalls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('legacy_cleanup_rejects_missing_durable_participant_adapter_binding', async () => {
  const { fixture, record } = await createRetryableCleanupFixture({
    runId: 'run-cleanup-participant-adapter-missing',
    adapterId: 'cleanup-a',
    session: {
      handle: 'participant-adapter-missing-session-a',
      officialRef: 'thread-participant-adapter-missing-a',
      participantId: 'a',
      cwd: null,
    },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const current = state.run.scheduler.abandonedDispatches.find(
        (item) => item.cleanupId === record.cleanupId,
      );
      current.session.adapterId = null;
      const participant = state.run.participants[0];
      participant.adapterId = null;
      participant.adapterBinding = 'a';
      return { state };
    });
    let resumeCalls = 0;
    let closeCalls = 0;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'cleanup-a' });
    restartedAdapter.resumeSession = async (session) => {
      resumeCalls += 1;
      return session;
    };
    restartedAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      record.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
    assert.equal(retried.cleanup.session.code, 'session_recovery_required');
    assert.equal(resumeCalls, 0);
    assert.equal(closeCalls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('legacy_cleanup_adapter_identity_rejects_ambiguous_durable_reconstruction', async () => {
  const { fixture, record } = await createRetryableCleanupFixture({
    runId: 'run-cleanup-legacy-ambiguous-adapter',
    adapterId: 'cleanup-a',
    session: {
      handle: 'legacy-ambiguous-adapter-session-a',
      officialRef: 'thread-legacy-ambiguous-adapter-a',
      participantId: 'a',
      cwd: null,
    },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const current = state.run.scheduler.abandonedDispatches.find(
        (item) => item.cleanupId === record.cleanupId,
      );
      current.session.adapterId = null;
      return { state };
    });
    let resumeCalls = 0;
    let closeCalls = 0;
    const wrongAdapter = createSyntheticAdapter({ adapterId: 'other-adapter' });
    wrongAdapter.resumeSession = async (session) => {
      resumeCalls += 1;
      return session;
    };
    wrongAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: wrongAdapter },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      record.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'recovery_required', JSON.stringify(retried));
    assert.equal(retried.cleanup.session.code, 'session_recovery_required');
    assert.equal(resumeCalls, 0);
    assert.equal(closeCalls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('legacy_cleanup_adapter_identity_uses_durable_participant_and_adapter_object_id', async () => {
  const { fixture, record } = await createRetryableCleanupFixture({
    runId: 'run-cleanup-legacy-valid-adapter',
    adapterId: 'cleanup-a',
    session: {
      handle: 'legacy-valid-adapter-session-a',
      officialRef: 'thread-legacy-valid-adapter-a',
      participantId: 'a',
      cwd: null,
    },
  });
  try {
    await fixture.store.transact(fixture.runId, {}, (state) => {
      const current = state.run.scheduler.abandonedDispatches.find(
        (item) => item.cleanupId === record.cleanupId,
      );
      current.session.adapterId = null;
      state.run.participants = [];
      return { state };
    });
    let resumeCalls = 0;
    let closeCalls = 0;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'cleanup-a' });
    delete restartedAdapter.adapterId;
    restartedAdapter.id = 'cleanup-a';
    restartedAdapter.resumeSession = async (session) => {
      resumeCalls += 1;
      const { adapterId, ...providerSession } = session;
      return providerSession;
    };
    restartedAdapter.closeSession = async () => {
      closeCalls += 1;
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      record.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
    assert.equal(resumeCalls, 1);
    assert.equal(closeCalls, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

for (const scenario of [{
  name: 'participants_missing',
  mutate(state, record) {
    state.run.participants = [];
    state.run.constraints.participants = [];
    return record;
  },
}, {
  name: 'participant_lists_conflict',
  mutate(state, record) {
    const constrained = state.run.constraints.participants.find(
      (item) => item.participantId === 'a',
    );
    constrained.adapterId = 'conflicting-adapter';
    return record;
  },
}, {
  name: 'top_level_adapter_conflict',
  mutate(state, record) {
    const current = state.run.scheduler.abandonedDispatches.find(
      (item) => item.cleanupId === record.cleanupId,
    );
    current.adapterId = 'conflicting-adapter';
    return current;
  },
}]) {
  for (const mode of ['live', 'rehydrate']) {
    test(`cleanup_${mode}_rejects_${scenario.name}_durable_identity`, async () => {
      const created = await createRetryableCleanupFixture({
        runId: `run-cleanup-${mode}-${scenario.name}`,
        adapterId: 'cleanup-a',
        session: {
          handle: `${mode}-${scenario.name}-session-a`,
          officialRef: `thread-${mode}-${scenario.name}-a`,
          adapterId: 'cleanup-a',
          participantId: 'a',
          cwd: null,
        },
      });
      const { fixture, record, seedAdapter } = created;
      try {
        let mutatedRecord = null;
        await fixture.store.transact(fixture.runId, {}, (state) => {
          mutatedRecord = scenario.mutate(state, record);
          return { state };
        });

        let resumeCalls = 0;
        let closeCalls = 0;
        let scheduler = fixture.scheduler;
        if (mode === 'live') {
          seedAdapter.resumeSession = async (session) => {
            resumeCalls += 1;
            return session;
          };
          seedAdapter.closeSession = async () => {
            closeCalls += 1;
            return { ok: true, status: 'closed' };
          };
        } else {
          const restartedAdapter = createSyntheticAdapter({ adapterId: 'cleanup-a' });
          restartedAdapter.resumeSession = async (session) => {
            resumeCalls += 1;
            return session;
          };
          restartedAdapter.closeSession = async () => {
            closeCalls += 1;
            return { ok: true, status: 'closed' };
          };
          const { CollabScheduler } = await load(SCHEDULER_MODULE);
          scheduler = new CollabScheduler({
            store: fixture.store,
            adapters: { a: restartedAdapter },
            cleanupTimeoutMs: 500,
          });
        }

        const retried = await scheduler.retryAbandonedDispatch(
          fixture.runId,
          mutatedRecord.cleanupId,
        );
        assert.equal(
          retried.cleanup.status,
          'recovery_required',
          JSON.stringify(retried),
        );
        assert.equal(retried.cleanup.session.code, 'session_recovery_required');
        assert.equal(resumeCalls, 0);
        assert.equal(closeCalls, 0);
      } finally {
        await rm(fixture.root, { recursive: true, force: true });
      }
    });
  }
}

test('timed_out_cleanup_resume_cannot_restore_live_map_and_closes_late_session', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const seedAdapter = createSyntheticAdapter({ adapterId: 'a' });
  seedAdapter.openSession = async (context) => {
    const session = {
      handle: 'late-resume-session-a',
      officialRef: 'thread-late-resume-a',
      adapterId: 'a',
      participantId: 'a',
      cwd: context.cwd || null,
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId: 'run-cleanup-late-resume',
    participants: [participant('a')],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  const resumeStarted = deferred();
  const releaseResume = deferred();
  const lateCloseStarted = deferred();
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    await openStarted.promise;
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');

    let closeCalls = 0;
    let returnedSession = null;
    let closedSession = null;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'a' });
    restartedAdapter.resumeSession = async (session) => {
      resumeStarted.resolve();
      await releaseResume.promise;
      returnedSession = {
        ...structuredClone(session),
        resumed: true,
      };
      return returnedSession;
    };
    restartedAdapter.closeSession = async (session) => {
      closeCalls += 1;
      closedSession = session;
      lateCloseStarted.resolve();
      return { ok: true, status: 'closed' };
    };
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 30,
    });

    const first = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(first.cleanup.status, 'recovery_required', JSON.stringify(first));
    await resumeStarted.promise;
    releaseResume.resolve();
    await Promise.race([
      lateCloseStarted.promise,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('late resumed session was not closed')),
        500,
      )),
    ]);

    assert.equal(closeCalls, 1);
    assert.equal(closedSession, returnedSession);
    assert.equal(
      restarted.runtime.liveSessions.has(`${fixture.runId}\0a`),
      false,
    );
    const deadline = Date.now() + 1_000;
    let terminal = null;
    let lateSettlementFound = false;
    while (Date.now() < deadline) {
      terminal = await fixture.store.recover(fixture.runId);
      lateSettlementFound = terminal.events.some((event) => (
        event.type === 'dispatch_cleanup_late_resume_settled'
        && event.cleanupId === failedRecord.cleanupId
        && event.closeStatus === 'closed'
      ));
      if (lateSettlementFound) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const terminalRecord = terminal.state.run.scheduler.abandonedDispatches[0];
    assert.equal(terminalRecord.cleanup.status, 'recovery_required');
    assert.equal(terminalRecord.cleanup.session.closed, undefined);
    assert.equal(lateSettlementFound, true, JSON.stringify(terminal.events));
  } finally {
    releaseOpen.resolve();
    releaseResume.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('restart_cleanup_rehydrates_codex_resume_binding_from_durable_state', async () => {
  const openStarted = deferred();
  const releaseOpen = deferred();
  const capabilityBinding = {
    adapterId: 'codex',
    version: 'codex-fixture-1',
    evidenceRef: 'fixture://codex-capability',
    configurationEvidenceRef: 'fixture://codex-configuration',
    transport: 'app-server',
    model: 'fixture-model',
    effort: 'low',
    configurationDigest: 'fixture-configuration-digest',
  };
  const permissionProfile = 'relay-read-only';
  let workspace = null;
  let executionFence = null;
  let executionFenceBinding = null;
  const seedAdapter = createSyntheticAdapter({ adapterId: 'codex' });
  seedAdapter.fenceCustody = 'context';
  const baseCapability = await seedAdapter.getCapability();
  seedAdapter.getCapability = async () => ({
    ...baseCapability,
    models: ['fixture-model'],
    supportsEffort: true,
    efforts: ['low'],
    modelEfforts: { 'fixture-model': ['low'] },
    defaultModel: 'fixture-model',
    defaultEffort: 'low',
    transport: 'app-server',
    catalogEvidenceRef: 'fixture://codex-catalog',
    configurationEvidenceRef: 'fixture://codex-configuration',
    effectiveConfigurations: [{
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://codex-configuration',
    }],
  });
  seedAdapter.openSession = async (context) => {
    const session = {
      handle: 'codex-resume-session-a',
      officialRef: 'thread-codex-resume-a',
      adapterId: 'codex',
      participantId: 'a',
      cwd: context.cwd || null,
      role: context.role,
      model: 'fixture-model',
      effort: 'low',
      permissionProfile,
      capabilityBinding,
      configurationSource: {
        model: 'fixture-model',
        effort: 'low',
        evidenceRef: 'fixture://codex-configuration',
      },
      executionFenceBinding,
      writeScope: [...(context.writeScope || [])],
      userId: context.userId,
      grantVersion: context.grantVersion,
      privateProviderState: 'must-not-enter-the-journal',
    };
    openStarted.resolve();
    await releaseOpen.promise;
    return session;
  };
  seedAdapter.closeSession = async () => ({
    ok: false,
    code: 'seed_cleanup_failure',
    message: 'seed retryable cleanup before restart',
  });
  const fixture = await setupRun({
    runId: 'run-cleanup-codex-binding',
    participants: [participant('a', 'codex')],
    nodes: [node('n1', 'a')],
    adapters: { a: seedAdapter },
    cleanupTimeoutMs: 500,
  });
  workspace = path.join(fixture.root, 'codex-cleanup-workspace');
  await mkdir(workspace, { recursive: true });
  executionFence = {
    version: 1,
    verified: true,
    backend: 'fixture-sandbox',
    workspaceRoot: workspace,
    writeScope: [],
    userId: null,
    grantVersion: 1,
    network: false,
    networkPolicy: 'denied',
  };
  executionFenceBinding = {
    digest: 'fixture-fence-digest',
    writeScopeDigest: 'fixture-write-scope-digest',
    backend: executionFence.backend,
    workspaceRoot: workspace,
    userId: executionFence.userId,
    grantVersion: executionFence.grantVersion,
  };
  try {
    const openRun = fixture.scheduler.run(fixture.runId);
    const openBoundary = await Promise.race([
      openStarted.promise.then(() => ({ status: 'opened' })),
      openRun.then((run) => ({ status: 'run_settled', run })),
      new Promise((resolve) => setTimeout(
        () => resolve({ status: 'timed_out' }),
        1_000,
      )),
    ]);
    assert.equal(openBoundary.status, 'opened', JSON.stringify(openBoundary));
    await commitCancellationAtDispatchBoundary(fixture);
    releaseOpen.resolve();
    await openRun;
    const failed = await fixture.store.recover(fixture.runId);
    const failedRecord = failed.state.run.scheduler.abandonedDispatches[0];
    assert.equal(failedRecord.cleanup.status, 'retryable');
    assert.deepEqual(failedRecord.session.capabilityBinding, capabilityBinding);
    assert.equal(failedRecord.session.permissionProfile, permissionProfile);
    assert.equal(failedRecord.session.runId, fixture.runId);
    assert.equal(failedRecord.session.nodeId, 'n1');
    assert.equal(failedRecord.session.turnId, failedRecord.turnId);
    assert.deepEqual(
      failedRecord.session.executionFenceBinding,
      executionFenceBinding,
    );
    assert.equal(
      Object.hasOwn(failedRecord.session, 'privateProviderState'),
      false,
    );
    await fixture.store.transact(fixture.runId, {}, (state) => {
      state.run.scheduler.workspaceHandles.n1 = {
        runId: fixture.runId,
        nodeId: 'n1',
        workspace: {
          path: workspace,
          writeScope: [],
          executionFence,
        },
        executionFence,
      };
      return { state };
    });

    let receivedSession = null;
    let receivedExpected = null;
    const restartedAdapter = createSyntheticAdapter({ adapterId: 'codex' });
    restartedAdapter.resumeSession = async (session, expected) => {
      receivedSession = structuredClone(session);
      receivedExpected = structuredClone(expected);
      return {
        ...session,
        resumed: true,
      };
    };
    restartedAdapter.closeSession = async () => ({ ok: true, status: 'closed' });
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const restarted = new CollabScheduler({
      store: fixture.store,
      adapters: { a: restartedAdapter },
      cleanupTimeoutMs: 500,
    });

    const retried = await restarted.retryAbandonedDispatch(
      fixture.runId,
      failedRecord.cleanupId,
    );
    assert.equal(retried.cleanup.status, 'completed', JSON.stringify(retried));
    assert.deepEqual(receivedSession.capabilityBinding, capabilityBinding);
    assert.equal(receivedSession.permissionProfile, permissionProfile);
    assert.equal(receivedSession.model, 'fixture-model');
    assert.equal(receivedSession.effort, 'low');
    assert.deepEqual(receivedSession.executionFence, executionFence);
    assert.deepEqual(
      receivedSession.executionFenceBinding,
      executionFenceBinding,
    );
    assert.equal(receivedSession.runId, fixture.runId);
    assert.equal(receivedSession.nodeId, 'n1');
    assert.equal(receivedSession.turnId, failedRecord.turnId);
    assert.deepEqual(receivedExpected.capabilityBinding, capabilityBinding);
    assert.equal(receivedExpected.permissionProfile, permissionProfile);
    assert.deepEqual(receivedExpected.executionFence, executionFence);
    assert.equal(receivedExpected.runId, fixture.runId);
    assert.equal(receivedExpected.nodeId, 'n1');
    assert.equal(receivedExpected.turnId, failedRecord.turnId);
  } finally {
    releaseOpen.resolve();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
