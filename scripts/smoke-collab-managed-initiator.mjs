import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import {
  CollabStore,
  collabApprovedScopeDigest,
  collabCandidateApprovalDigest,
} from '../src/engines/collab/store.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-scheduler-adapter.mjs';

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
  const initiator = asOfficialReceipt(createSyntheticAdapter({ adapterId: 'fixture-initiator', script }));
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
    adapters: {
      'control-run-managed': initiator,
      reviewer: createSyntheticAdapter({
        adapterId: worker.adapterId,
        script: async () => ({ outcome: 'propose', body: { count: 3 } }),
      }),
      ...options.adapters,
    },
  });
  return { store, runId, scheduler, initiator };
};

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
  const fixture = await setup(t, async ({ input }) => {
    let action = input.inputSnapshot.planRevision === 0 ? plan : null;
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
