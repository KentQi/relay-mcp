import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createStartBarrier,
  createSyntheticAdapter,
  deferred,
} from './fixtures/collab/synthetic-scheduler-adapter.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STORE_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs');
const SCHEDULER_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'scheduler.mjs');

const load = async (specifier) => import(`${specifier}?test=${Date.now()}-${Math.random()}`);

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
}) => {
  const root = await makeRoot();
  const { CollabStore } = await load(STORE_MODULE);
  const { CollabScheduler } = await load(SCHEDULER_MODULE);
  const store = new CollabStore({ controlRoot: root });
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

test('initiator_can_execute_a_node_and_read_the_result_inbox', async () => {
  const adapter = createSyntheticAdapter({
    adapterId: 'self',
    script: async () => ({
      outcome: 'propose',
      body: { answer: 42 },
    }),
  });
  const fixture = await setupRun({
    participants: [participant('initiator-1', 'self')],
    nodes: [node('self-node', 'initiator-1')],
    adapters: { 'initiator-1': adapter },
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
      node('n1', 'a'),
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
        node('n1', 'a', { nodeRevision: 2 }),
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

    adapter.setStateProbe(() => ({ status: 'terminated' }));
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
    const { CollabStore, publishRootBinding, readClaimGeneration } = await load(STORE_MODULE);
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
    const claimGeneration = await readClaimGeneration(root, task);
    const store = new CollabStore({ controlRoot: root });
    const controlRoot = await realpath(root);
    const participants = [participant('a')];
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
      executionRoot: path.join(root, '.relay', 'worktrees', task),
      baseSha: 'a'.repeat(40),
      claimGeneration,
    });
    let calls = 0;
    const adapter = createSyntheticAdapter({
      adapterId: 'a',
      script: async () => {
        calls += 1;
        return { outcome: 'propose', body: { shouldNotRun: true } };
      },
    });
    const scheduler = new CollabScheduler({
      store,
      adapters: { a: adapter },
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
