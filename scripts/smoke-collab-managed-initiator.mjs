import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertConfirmedReview, candidateReview } from '../src/engines/collab/contract.mjs';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import {
  CollabStore,
  collabApprovedScopeDigest,
  collabCandidateApprovalDigest,
} from '../src/engines/collab/store.mjs';
import {
  createSyntheticAdapter,
  deferred,
} from './fixtures/collab/synthetic-scheduler-adapter.mjs';
import { FixtureSchedulerRuntime } from './fixtures/collab/fixture-scheduler-runtime.mjs';

const worker = {
  participantId: 'reviewer',
  adapterId: 'fixture-worker',
  role: 'review',
  writeScope: [],
};

const plan = {
  action: 'plan',
  expectedPlanRevision: 0,
  participants: [worker],
  nodes: [{
    nodeId: 'review',
    participantId: worker.participantId,
    title: 'Review the fixture',
    acceptance: 'Return the number of accepted items',
    writeScope: [],
  }],
};

const asOfficialReceipt = (adapter) => {
  const startTurn = adapter.startTurn.bind(adapter);
  adapter.startTurn = async (session, input) => {
    const result = await startTurn(session, input);
    const status = result.outcome === 'wait' ? 'waiting' : 'completed';
    return {
      ok: true,
      status,
      turn: { turnId: input.turnId, callRef: result.callRef, status },
      result: { outcome: result.outcome || 'propose', body: result.body, waitingOn: result.waitingOn },
    };
  };
  return adapter;
};

const setup = async (t, script, options = {}) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-managed-initiator-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(path.join(root, '.relay'));
  const runId = 'run-managed';
  const store = new CollabStore({ controlRoot: root });
  const initiator = options.initiator
    || asOfficialReceipt(createSyntheticAdapter({ adapterId: 'fixture-initiator', script }));
  await store.initializeRun(runId, {
    run: {
      runId,
      mode: 'result',
      controlRoot: root,
      initiatorId: 'initiator-1',
      planRevision: 0,
      constraints: {
        version: 1,
        participants: options.participants || [worker],
        acceptance: 'Review the fixture',
      },
      status: 'active',
      managedInitiator: {
        participant: {
          participantId: 'control-run-managed',
          adapterId: initiator.adapterId,
          role: 'initiator',
        },
        node: {
          nodeId: 'control-run-managed',
          participantId: 'control-run-managed',
          role: 'initiator',
          status: 'waiting',
          nodeRevision: 1,
          grantVersion: 1,
          writeScope: [],
        },
      },
    },
    sequence: 0,
  });
  const scheduler = new CollabScheduler({
    store,
    runtime: new FixtureSchedulerRuntime({
      controlRoot: root,
      store,
      worktreeManager: options.worktreeManager,
    }),
    adapters: {
      'control-run-managed': initiator,
      reviewer: createSyntheticAdapter({
        adapterId: worker.adapterId,
        script: async () => ({ outcome: 'propose', body: { count: 3 } }),
      }),
      ...options.adapters,
    },
    worktreeManager: options.worktreeManager,
  });
  return { root, store, runId, scheduler, initiator };
};

test('managed_initiator_result_workspace_uses_its_trusted_control_node', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-managed-manager-'));
  t.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const workspaceRoot = await realpath(await mkdtemp(path.join(fixtureRoot, 'workspace-')));
  const tempRoot = path.join(workspaceRoot, '.tmp');
  await mkdir(tempRoot);
  let managerCalls = 0;
  const manager = {
    async createResultWorkspace(input) {
      managerCalls += 1;
      assert.deepEqual(input.writeScope, []);
      const record = {
        version: 1,
        verified: true,
        backend: 'sandbox-exec',
        workspaceRoot,
        tempRoot,
        writeScope: [],
        userId: input.userId ?? null,
        grantVersion: input.grantVersion,
        denyReadRoots: [],
        readMode: 'workspace',
        readPaths: [],
        network: false,
        networkPolicy: 'denied',
      };
      return {
        ok: true,
        status: 'ready',
        reused: managerCalls > 1,
        workspace: {
          path: workspaceRoot,
          writeScope: [],
          executionFence: {
            ...record,
            wrapInvocation({ binary, args }) {
              return { binary, args: [...args], argv: [binary, ...args] };
            },
            toRecord() {
              return structuredClone(record);
            },
          },
        },
      };
    },
    async releaseWorkspace() {
      return { ok: true, status: 'released' };
    },
  };
  let calls = 0;
  const fixture = await setup(t, async ({ input }) => {
    calls += 1;
    if (calls === 1) return { body: { action: plan, processedMessageIds: [] } };
    return {
      body: {
        action: null,
        processedMessageIds: input.inputSnapshot.messageIds,
      },
    };
  }, {
    worktreeManager: manager,
  });

  await fixture.scheduler.run(fixture.runId);
  const { run } = (await fixture.store.recover(fixture.runId)).state;
  assert.equal(managerCalls > 0, true);
  assert.equal(run.planRevision, 1);
  assert.notEqual(run.blocked?.code, 'stale_turn');
});

test('scheduler_authorize_blocks_an_invalid_trusted_projection_after_a_valid_capture', async (t) => {
  const fixture = await setup(t, async () => ({
    body: { action: null, processedMessageIds: [] },
  }));
  const initial = await fixture.store.recover(fixture.runId);
  const captured = fixture.scheduler.runtime.captureTrustedState(initial.state);
  assert.equal(captured.ok, true, JSON.stringify(captured));

  await fixture.store.transact(fixture.runId, {}, (state) => {
    state.run.managedInitiator.node.writeScope = ['src/**', 7];
    return { state, events: [] };
  });
  const rejected = await fixture.scheduler.authorize({
    root: initial.state.run.controlRoot,
    action: 'authorize',
    runId: fixture.runId,
    approvalId: 'approval-after-invalid-trusted-state',
    decision: 'allow',
    requestId: 'authorize-after-invalid-trusted-state',
  }, {
    identity: {
      kind: 'user',
      id: 'user-1',
      authenticated: true,
    },
  });

  assert.equal(rejected.status, 'rejected', JSON.stringify(rejected));
  assert.equal(rejected.code, 'runtime_state_corrupt');
  assert.equal(fixture.scheduler.runtime.trustedStates.has(fixture.runId), false);
  const recovered = await fixture.store.recover(fixture.runId);
  assert.equal(recovered.state.run.blocked?.code, 'runtime_state_corrupt');
});

test('scheduler_dispatch_blocks_invalid_managed_and_ordinary_projections_before_manager', async (t) => {
  for (const projection of ['ordinary', 'managed']) {
    let managerCalls = 0;
    const fixture = await setup(t, async () => ({
      body: { action: null, processedMessageIds: [] },
    }), {
      worktreeManager: {
        async createResultWorkspace() {
          managerCalls += 1;
          return {
            ok: false,
            status: 'paused',
            code: 'unexpected_manager_call',
            message: 'manager must not run after trusted projection failure',
          };
        },
      },
    });
    const initial = await fixture.store.recover(fixture.runId);
    const captured = fixture.scheduler.runtime.captureTrustedState(initial.state);
    assert.equal(captured.ok, true, JSON.stringify(captured));

    await fixture.store.transact(fixture.runId, {}, (state) => {
      if (projection === 'ordinary') {
        state.run.nodes = [{
          nodeId: 'ordinary-invalid',
          participantId: 'forged-ordinary-participant',
          nodeRevision: 1,
          grantVersion: 1,
          writeScope: ['src/**', 7],
        }];
      } else {
        state.run.managedInitiator.node.nodeRevision = 1.5;
      }
      return { state, events: [] };
    });

    await fixture.scheduler.run(fixture.runId);
    const recovered = await fixture.store.recover(fixture.runId);
    assert.equal(managerCalls, 0, projection);
    assert.equal(recovered.state.run.blocked?.code, 'runtime_state_corrupt');
    assert.equal(fixture.scheduler.runtime.trustedStates.has(fixture.runId), false);
  }
});

test('a managed initiator plans and consumes a worker result without an execution node', async (t) => {
  const calls = [];
  const fixture = await setup(t, async ({ input }) => {
    calls.push(input);
    if (calls.length === 1) return { body: { action: plan, processedMessageIds: [] } };
    return {
      body: {
        action: null,
        processedMessageIds: input.inputSnapshot.messageIds,
      },
    };
  });
  await fixture.scheduler.run(fixture.runId);
  const { run } = (await fixture.store.recover(fixture.runId)).state;
  assert.equal(run.planRevision, 1);
  assert.deepEqual(run.nodes.map((node) => node.nodeId), ['review']);
  assert.equal(calls.length, 2);
  assert.equal(fixture.initiator.openCount, 1);
  assert.equal(fixture.initiator.resumeCount, 1);
  const result = run.results[0];
  const message = run.messages.find((item) => item.resultId === result.resultId);
  const consumer = run.turns.find((turn) => turn.turnId === message.processedByTurn);
  assert.equal(consumer.participantId, 'control-run-managed');
  assert.deepEqual(consumer.inputSnapshot.messageIds, [message.messageId]);
  assert.deepEqual(calls[1].authorizedInputs.results[0].body, { count: 3 });
  assert.notEqual(run.status, 'completed');
  await fixture.scheduler.run(fixture.runId);
  assert.equal(fixture.initiator.calls, 2);
});

test('a managed initiator cannot apply user authorization or acknowledge invented deliveries', async (t) => {
  for (const body of [
    { action: { action: 'authorize', approvalId: 'other', decision: 'allow' }, processedMessageIds: [] },
    { action: plan, processedMessageIds: ['message-from-another-turn'] },
  ]) {
    const fixture = await setup(t, async () => ({ body }));
    await fixture.scheduler.run(fixture.runId);
    const { run } = (await fixture.store.recover(fixture.runId)).state;
    assert.equal(run.planRevision, 0);
    assert.equal(run.blocked?.code, 'initiator_reply_invalid');
    assert.equal(run.turns.length, 1);
    assert.equal(fixture.initiator.calls, 1);
  }
});

test('resuming a blocked managed initiator retries its plan in a new official turn', async (t) => {
  let first = true;
  const fixture = await setup(t, async ({ input }) => {
    if (first) {
      first = false;
      return { body: { action: null, processedMessageIds: [] } };
    }
    return {
      body: {
        action: input.inputSnapshot.planRevision === 0 ? plan : null,
        processedMessageIds: input.inputSnapshot.messageIds,
      },
    };
  });
  await fixture.scheduler.run(fixture.runId);
  const blocked = (await fixture.store.recover(fixture.runId)).state.run;
  assert.equal(blocked.blocked.code, 'initiator_reply_invalid');
  assert.equal(blocked.planRevision, 0);
  await fixture.scheduler.resume(fixture.runId, { requestId: 'retry-managed-plan' });
  const { run } = (await fixture.store.recover(fixture.runId)).state;
  assert.equal(run.planRevision, 1);
  const controlTurns = run.turns.filter((turn) => turn.purpose === 'initiator');
  assert.equal(controlTurns[0].status, 'failed');
  assert.equal(controlTurns[1].initiatorAction.action, 'plan');
  assert.notEqual(controlTurns[0].turnId, controlTurns[1].turnId);
});

test('managed_failure_is_not_unknown_effect', async (t) => {
  const initiator = createSyntheticAdapter({
    adapterId: 'fixture-initiator',
    script: async () => ({
      kind: 'failure',
      ok: false,
      status: 'failed',
      code: 'fixture_known_failure',
      message: 'the managed initiator failed before side effects',
      sideEffect: 'none',
    }),
  });
  const fixture = await setup(t, null, { initiator });
  await fixture.scheduler.run(fixture.runId);
  const { state } = await fixture.store.recover(fixture.runId);
  const { run } = state;
  const turn = run.turns.find((item) => item.purpose === 'initiator');
  assert.equal(turn.status, 'failed');
  assert.equal(turn.failure.code, 'fixture_known_failure');
  assert.equal(turn.failureRecordedBy.kind, 'managed-initiator');
  assert.equal(turn.failureRecordedBy.authenticated, true);
  assert.equal(turn.failureRecordedBy.source, 'scheduler');
  assert.equal(run.managedInitiator.node.status, 'failed');
  assert.equal(run.blocked.code, 'node_failed');
  assert.notEqual(run.blocked.code, 'effect_unknown');

  const forged = await fixture.scheduler.report({
    root: run.controlRoot,
    action: 'report',
    runId: fixture.runId,
    nodeId: turn.nodeId,
    attempt: turn.attempt,
    turnId: turn.turnId,
    outcome: 'fail',
    requestId: 'forged-managed-failure-report',
  }, {
    identity: {
      kind: 'participant',
      id: 'control-run-managed',
      participantId: 'control-run-managed',
      adapterId: initiator.adapterId,
      authenticated: true,
    },
  });
  assert.equal(forged.status, 'rejected');
  assert.equal(forged.code, 'unauthorized');
});

test('managed_effect_unknown_remains_blocked', async (t) => {
  const initiator = createSyntheticAdapter({
    adapterId: 'fixture-initiator',
    script: async () => ({
      kind: 'effect_unknown',
      ok: false,
      status: 'effect_unknown',
      code: 'fixture_unknown_effect',
      message: 'the managed initiator side effect is unknown',
      sideEffect: 'unknown',
    }),
  });
  const fixture = await setup(t, null, { initiator });
  await fixture.scheduler.run(fixture.runId);
  const { run } = (await fixture.store.recover(fixture.runId)).state;
  const turn = run.turns.find((item) => item.purpose === 'initiator');
  assert.equal(turn.status, 'effect_unknown');
  assert.equal(run.managedInitiator.node.status, 'effect_unknown');
  assert.equal(run.blocked.code, 'effect_unknown');
});

test('a recovered integration result is frozen and confirmed by the managed initiator', async (t) => {
  const candidate = {
    candidateId: 'candidate-review',
    status: 'frozen',
    planRevision: 1,
    evidenceDigest: 'a'.repeat(64),
    acceptanceDigest: 'b'.repeat(64),
    artifactDigests: [{ artifactId: 'review-output', digest: 'c'.repeat(64) }],
    resultRefs: [{ ref: 'review-summary', digest: 'd'.repeat(64) }],
  };
  let offered = null;
  const integrator = { ...worker, role: 'integrator' };
  const fixture = await setup(t, async ({ input }) => {
    let action = input.inputSnapshot.planRevision === 0 ? { ...plan, participants: [integrator] } : null;
    if (input.managedInitiator.candidate) {
      offered = input.managedInitiator.candidate;
      action = {
        action: 'confirm',
        candidateId: offered.candidateId,
        evidenceDigest: offered.evidenceDigest,
        decision: 'accept',
      };
    }
    return { body: { action, processedMessageIds: input.inputSnapshot.messageIds } };
  }, {
    participants: [integrator],
    adapters: {
      reviewer: createSyntheticAdapter({
        adapterId: worker.adapterId,
        script: async () => ({ outcome: 'propose', body: { integration: true, count: 3 } }),
      }),
    },
  });

  await fixture.scheduler.run(fixture.runId);
  const before = (await fixture.store.recover(fixture.runId)).state.run;
  assert.equal(before.results[0].status, 'accepted');
  assert.equal(before.candidates.length, 0);
  let integrations = 0;
  const recoveredScheduler = new CollabScheduler({
    store: fixture.store,
    runtime: new FixtureSchedulerRuntime({
      controlRoot: fixture.root,
      store: fixture.store,
    }),
    adapters: fixture.scheduler.adapters,
    onResultAccepted: async ({ runId, resultId }) => {
      assert.equal(resultId, before.results[0].resultId);
      integrations += 1;
      await fixture.store.transact(runId, {}, (state) => {
        const frozen = {
          ...candidate,
          integrationResultId: resultId,
          scopeDigest: collabApprovedScopeDigest(state.run),
        };
        frozen.approvalDigest = collabCandidateApprovalDigest(runId, frozen);
        state.run.candidates.push(frozen);
        state.run.currentCandidateId = candidate.candidateId;
        return { state, events: [{ type: 'fixture_candidate_frozen' }] };
      });
      return { integration: { ok: true } };
    },
  });
  await recoveredScheduler.run(fixture.runId);
  assert.equal(integrations, 1);
  assert.equal(offered?.integrationResultId, before.results[0].resultId);
  assert.equal(offered.acceptanceDigest, candidate.acceptanceDigest);
  assert.deepEqual(offered.artifactDigests, candidate.artifactDigests);
  assert.deepEqual(offered.resultRefs, candidate.resultRefs);
  const { state } = await fixture.store.recover(fixture.runId);
  const confirmingTurn = state.run.turns.find((turn) => turn.initiatorAction?.action === 'confirm');
  assert.equal(confirmingTurn.inputSnapshot.candidate.evidenceDigest, candidate.evidenceDigest);
  assert.equal(state.confirmation?.candidateId, candidate.candidateId);
  assert.equal(state.confirmation?.evidenceDigest, candidate.evidenceDigest);
  assert.notEqual(state.run.status, 'completed');
  await recoveredScheduler.run(fixture.runId);
  assert.equal(integrations, 1);
});

test('official worker replies wake peers and are committed with their turn outcomes', async (t) => {
  const writer = { ...worker, participantId: 'writer', adapterId: 'fixture-writer', role: 'author' };
  const peerPlan = {
    ...plan,
    participants: [worker, writer],
    nodes: [...plan.nodes, {
      nodeId: 'draft',
      participantId: 'writer',
      title: 'Draft a statement',
      acceptance: 'Apply the reviewer answer',
    }],
  };
  const fixture = await setup(t, async ({ input }) => ({
    body: {
      action: input.inputSnapshot.planRevision === 0 ? peerPlan : null,
      processedMessageIds: input.inputSnapshot.messageIds,
    },
  }), {
    participants: peerPlan.participants,
    adapters: {
      writer: asOfficialReceipt(createSyntheticAdapter({
        adapterId: writer.adapterId,
        script: async ({ input }) => {
          const answer = input.messages.find((message) => message.body === 'accepted wording');
          return answer
            ? { outcome: 'propose', body: { wording: answer.body } }
            : {
                outcome: 'wait',
                waitingOn: ['reviewer'],
                body: { relayMessage: { to: 'reviewer', body: 'please review wording' } },
              };
        },
      })),
      reviewer: asOfficialReceipt(createSyntheticAdapter({
        adapterId: worker.adapterId,
        script: async ({ input }) => {
          const request = input.messages.find((message) => message.body === 'please review wording');
          return request
            ? {
                outcome: 'propose',
                body: {
                  result: { reviewed: true },
                  relayMessage: { to: 'writer', body: 'accepted wording', inReplyTo: request.messageId },
                },
              }
            : { outcome: 'wait', waitingOn: ['writer'] };
        },
      })),
    },
  });
  await fixture.scheduler.run(fixture.runId);
  const { run } = (await fixture.store.recover(fixture.runId)).state;
  const direct = run.messages.filter((message) => message.kind === 'message');
  assert.deepEqual(direct.map((message) => [message.sender, message.recipient]), [
    ['writer', 'reviewer'], ['reviewer', 'writer'],
  ]);
  assert.equal(direct[1].inReplyTo, direct[0].messageId);
  for (const message of direct) {
    const sender = run.turns.find((turn) => turn.turnId === message.sentFromTurn);
    const reader = run.turns.find((turn) => turn.turnId === message.processedByTurn);
    assert.equal(sender.participantId, message.sender);
    assert.equal(reader.participantId, message.recipient);
    assert.ok(reader.inputSnapshot.messageIds.includes(message.messageId));
  }
  assert.deepEqual(run.results.find((item) => item.nodeId === 'review').body, { reviewed: true });
  assert.deepEqual(run.results.find((item) => item.nodeId === 'draft').body, { wording: 'accepted wording' });
});

const builder = {
  participantId: 'builder',
  adapterId: 'fixture-builder',
  role: 'author',
  writeScope: [],
};

const gatedReviewPlan = {
  action: 'plan',
  expectedPlanRevision: 0,
  participants: [builder, worker],
  nodes: [{
    nodeId: 'build',
    participantId: builder.participantId,
    title: 'Build the fixture',
    acceptance: 'Return the integration result',
    writeScope: [],
  }, {
    nodeId: 'review',
    participantId: worker.participantId,
    title: 'Audit the built fixture',
    acceptance: 'Return the audit verdict',
    dependsOn: ['build'],
    writeScope: [],
  }],
};

const waitFor = async (read, label) => {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// The candidate freezes as soon as the build result is accepted. The review
// node stays active until the test releases the gate.
const setupGatedReview = async (t, { decision, offered, auditGate, review = { verdict: 'pass' }, retry = false }) => {
  const candidate = {
    candidateId: 'candidate-gated-review',
    status: 'frozen',
    planRevision: 1,
    evidenceDigest: 'e'.repeat(64),
    acceptanceDigest: 'f'.repeat(64),
    artifactDigests: [],
    resultRefs: [],
  };
  const fixture = await setup(t, async ({ input }) => {
    const snapshot = input.inputSnapshot;
    const current = input.managedInitiator.candidate;
    offered.push(input.managedInitiator);
    if (snapshot.planRevision === 0) {
      return { body: { action: gatedReviewPlan, processedMessageIds: [] } };
    }
    if (retry && input.authorizedInputs.results.some(item => item.body.verdict === 'NOT_MERGEABLE')) {
      const action = structuredClone(gatedReviewPlan);
      action.expectedPlanRevision = snapshot.planRevision;
      action.nodes[0].title = 'Fix F1 and rerun acceptance';
      return { body: { action, processedMessageIds: snapshot.messageIds } };
    }
    return {
      body: {
        action: current ? {
          action: 'confirm',
          candidateId: current.candidateId,
          evidenceDigest: current.evidenceDigest,
          decision,
        } : null,
        processedMessageIds: snapshot.messageIds,
      },
    };
  }, {
    participants: gatedReviewPlan.participants,
    adapters: {
      builder: asOfficialReceipt(createSyntheticAdapter({
        adapterId: builder.adapterId,
        script: async () => ({ outcome: 'propose', body: { integration: true, built: true } }),
      })),
      reviewer: asOfficialReceipt(createSyntheticAdapter({
        adapterId: worker.adapterId,
        script: async ({ input }) => {
          await auditGate.promise;
          if (retry && input.inputSnapshot.planRevision === 1) {
            return { outcome: 'propose', body: { verdict: 'NOT_MERGEABLE', findings: [{ id: 'F1', severity: 'P0' }] } };
          }
          return { outcome: 'propose', body: review };
        },
      })),
    },
  });
  const scheduler = new CollabScheduler({
    store: fixture.store,
    runtime: new FixtureSchedulerRuntime({
      controlRoot: fixture.root,
      store: fixture.store,
    }),
    adapters: fixture.scheduler.adapters,
    // Initiator actions apply between dispatch batches, so one slot makes the
    // confirm land before the review node is dispatched.
    limits: { maxConcurrent: 1 },
    onResultAccepted: async ({ runId, resultId }) => {
      await fixture.store.transact(runId, {}, (state) => {
        const frozen = {
          ...candidate,
          candidateId: retry ? 'round-' + state.run.planRevision : candidate.candidateId,
          planRevision: state.run.planRevision,
          integrationNodeId: 'build',
          integrationResultId: resultId,
          scopeDigest: collabApprovedScopeDigest(state.run),
        };
        frozen.approvalDigest = collabCandidateApprovalDigest(runId, frozen);
        state.run.candidates.push(frozen);
        state.run.currentCandidateId = frozen.candidateId;
        return { state, events: [{ type: 'fixture_candidate_frozen' }] };
      });
      return { integration: { ok: true } };
    },
  });
  return { ...fixture, candidate, scheduler };
};

test('an early accept waits until every planned node has an accepted result', async (t) => {
  const auditGate = deferred();
  t.after(() => auditGate.resolve());
  const offered = [];
  const fixture = await setupGatedReview(t, { decision: 'accept', offered, auditGate });
  let finished = false;
  const running = fixture.scheduler.run(fixture.runId).then((run) => {
    finished = true;
    return run;
  });
  t.after(async () => {
    auditGate.resolve();
    await running.catch(() => {});
  });

  const early = await waitFor(async () => {
    const { state } = await fixture.store.recover(fixture.runId);
    return (state.run.turns || []).find((turn) => (
      turn.initiatorAction?.action === 'confirm' && turn.initiatorReceipt
    )) || null;
  }, 'the early confirm receipt');
  assert.equal(finished, false, 'the run ended before the early confirm was recorded');
  assert.equal(early.initiatorReceipt.status, 'waiting', JSON.stringify(early.initiatorReceipt));
  assert.equal(early.initiatorReceipt.code, 'candidate_acceptance_pending');
  assert.deepEqual(
    early.initiatorReceipt.details.unfinishedNodes.map((node) => node.nodeId),
    ['review'],
  );
  assert.deepEqual(offered.find((input) => input.candidate)?.pendingNodes, ['review']);
  const held = (await fixture.store.recover(fixture.runId)).state;
  assert.equal(held.confirmation ?? null, null);
  assert.equal(held.run.candidates[0].status, 'frozen');
  assert.equal(held.run.blocked, null);
  assert.equal(held.run.managedInitiator.node.status, 'waiting');

  auditGate.resolve();
  await running;
  const { state } = await fixture.store.recover(fixture.runId);
  assert.deepEqual(offered.filter((input) => input.candidate).at(-1)?.pendingNodes, []);
  assert.equal(state.confirmation?.candidateId, fixture.candidate.candidateId);
  // The review turn records the frozen candidate it was dispatched against.
  const [frozen] = state.run.candidates;
  assert.deepEqual(
    state.run.turns.find(turn => turn.nodeId === 'review').inputSnapshot.reviewCandidate,
    {
      candidateId: frozen.candidateId,
      approvalDigest: frozen.approvalDigest,
      treeSha: null,
      evidenceDigest: frozen.evidenceDigest,
    },
  );
  assert.equal(state.confirmation?.decision, 'accept');
  assert.equal(state.run.candidates[0].status, 'confirmed');
  assert.equal(state.run.results.find((result) => result.nodeId === 'review')?.status, 'accepted');
  assert.notEqual(state.run.status, 'completed');

  const changed = structuredClone(state.run);
  changed.results.find(result => result.nodeId === 'review').body.findings = [{ id: 'F2', severity: 'P3' }];
  assert.throws(() => assertConfirmedReview(changed, changed.candidates[0], state.confirmation,
    (code, message) => { throw new Error(code + ': ' + message); }),
  /review_required: review evidence changed after confirmation/);

  for (const review of [
    { verdict: 'NOT_MERGEABLE' },
    { verdict: 'MERGEABLE', findings: [{ id: 'F1', severity: 'P0' }] },
    { note: 'no verdict' },
    { verdict: 'MERGEABLE', blocking: 'true' },
    { verdict: 'MERGEABLE', isError: 'true' },
    { verdict: 'MERGEABLE', findings: [{ severity: 'P2', blocking: 'yes' }] },
  ]) {
    const attempt = await setupGatedReview(t, { decision: 'accept', offered: [], auditGate, review });
    await attempt.scheduler.run(attempt.runId);
    const after = (await attempt.store.recover(attempt.runId)).state;
    assert.equal(after.confirmation ?? null, null, JSON.stringify(review));
    assert.equal(after.run.candidates[0].status, 'frozen');
    assert.ok(after.run.turns.some(turn => turn.initiatorReceipt?.code === 'review_required'));
  }
});

test('revise stays available while review nodes are pending', async (t) => {
  const auditGate = deferred();
  t.after(() => auditGate.resolve());
  const fixture = await setupGatedReview(t, { decision: 'revise', offered: [], auditGate });
  auditGate.resolve();
  await fixture.scheduler.run(fixture.runId);
  const { state } = await fixture.store.recover(fixture.runId);
  assert.equal(state.confirmation?.decision, 'revise');
  assert.equal(state.run.candidates[0].status, 'revising');
  assert.equal(state.run.blocked, null);
  assert.equal(state.run.results.find((result) => result.nodeId === 'review')?.status, 'accepted');

  const retried = await setupGatedReview(t, { decision: 'accept', offered: [], auditGate, retry: true });
  await retried.scheduler.run(retried.runId);
  const last = (await retried.store.recover(retried.runId)).state;
  assert.equal(last.confirmation?.candidateId, 'round-2', JSON.stringify(last.run.blocked));
  assert.deepEqual(last.run.candidates.map(c => c.status), ['invalidated', 'confirmed']);
  assert.deepEqual(last.run.results.filter(r => r.nodeId === 'review').map(r => r.status),
    ['invalidated', 'accepted']);
});

test('failed_managed_delivery_keeps_unacknowledged_worker_result_pending', async (t) => {
  const fixture = await setup(t, async () => ({
    body: { action: plan, processedMessageIds: [] },
  }));
  const startTurn = fixture.initiator.startTurn.bind(fixture.initiator);
  fixture.initiator.startTurn = async (session, input) => (
    input.inputSnapshot.messageIds.length === 0
      ? startTurn(session, input)
      : { ok: false, status: 'failed', code: 'delivery_failed', sideEffect: 'none' }
  );
  await fixture.scheduler.run(fixture.runId);
  const { run } = (await fixture.store.recover(fixture.runId)).state;
  const message = run.messages.find((item) => item.resultId === run.results[0].resultId);
  const delivery = run.turns.find((turn) => turn.inputSnapshot.messageIds.includes(message.messageId));
  assert.equal(delivery.status, 'failed');
  assert.equal(message.processedByTurn ?? null, null);
  assert.equal(message.processedAt ?? null, null);
});

test('candidate_review_refuses_stale_targets_and_reports_bound_to_other_content', async () => {
  const reviewer = { participantId: 'reviewer', adapterId: 'fixture-worker', role: 'reviewer' };
  const candidate = {
    candidateId: 'candidate-1',
    status: 'frozen',
    planRevision: 1,
    evidenceDigest: 'e'.repeat(64),
    approvalDigest: 'a'.repeat(64),
    treeSha: 't'.repeat(40),
    integrationResultId: 'result-integration',
  };
  const runWith = ({ recorded = {}, nodeStatus = 'completed' } = {}) => ({
    runId: 'run-review-binding',
    planRevision: 1,
    currentCandidateId: 'candidate-1',
    constraints: { participants: [reviewer] },
    participants: [reviewer],
    nodes: [{ nodeId: 'review', participantId: 'reviewer', nodeRevision: 1, status: nodeStatus, writeScope: [] }],
    results: [{
      nodeId: 'review',
      nodeRevision: 1,
      participantId: 'reviewer',
      status: 'accepted',
      runId: 'run-review-binding',
      resultId: 'result-review',
      inputSnapshot: {
        planRevision: 1,
        reviewCandidate: {
          candidateId: 'candidate-1',
          approvalDigest: 'a'.repeat(64),
          treeSha: 't'.repeat(40),
          evidenceDigest: 'e'.repeat(64),
          ...recorded,
        },
        dependencyVersions: [{ resultId: 'result-integration' }],
      },
      body: { verdict: 'pass' },
    }],
    candidates: [candidate],
  });

  const accepted = candidateReview(runWith(), candidate);
  assert.equal(accepted.error, undefined);
  assert.match(accepted.digest, /^sha256:/);

  // A verdict is only about the current frozen or confirmed candidate.
  for (const stale of [
    { ...candidate, status: 'invalidated' },
    { ...candidate, status: 'revising' },
    { ...candidate, candidateId: 'candidate-0' },
  ]) {
    assert.match(
      candidateReview(runWith(), stale).error || '',
      /review target is not the current frozen or confirmed candidate/,
      JSON.stringify(stale),
    );
  }
  assert.equal(candidateReview(runWith(), { ...candidate, status: 'confirmed' }).error, undefined);

  // A report has to be about the candidate's tree and evidence, not only its id.
  assert.match(
    candidateReview(runWith({ recorded: { treeSha: 'f'.repeat(40) } }), candidate).error,
    /reviewer reviewer: review must depend on the current frozen integration result/,
  );
  assert.match(
    candidateReview(runWith({ recorded: { evidenceDigest: 'f'.repeat(64) } }), candidate).error,
    /reviewer reviewer: review must depend on the current frozen integration result/,
  );
  // Reports dispatched before those fields were recorded still verify.
  for (const recorded of [{ treeSha: undefined }, { evidenceDigest: undefined }]) {
    const run = runWith({ recorded });
    assert.equal(candidateReview(JSON.parse(JSON.stringify(run)), candidate).error, undefined);
  }
  // Reports about another candidate revision are still refused.
  assert.match(
    candidateReview(runWith({ recorded: { approvalDigest: 'b'.repeat(64) } }), candidate).error,
    /reviewer reviewer: review must depend on the current frozen integration result/,
  );
  assert.match(
    candidateReview(runWith({ nodeStatus: 'running' }), candidate).error,
    /reviewer reviewer: expected one current read-only report/,
  );
});
