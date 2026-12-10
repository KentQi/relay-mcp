import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import { CollabStore } from '../src/engines/collab/store.mjs';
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

const setup = async (t, script) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-managed-initiator-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(path.join(root, '.relay'));
  const runId = 'run-managed';
  const store = new CollabStore({ controlRoot: root });
  const initiator = createSyntheticAdapter({ adapterId: 'fixture-initiator', script });
  const startTurn = initiator.startTurn.bind(initiator);
  initiator.startTurn = async (session, input) => {
    const business = await startTurn(session, input);
    return {
      ok: true,
      status: 'completed',
      turn: { turnId: input.turnId, callRef: business.callRef, status: 'completed' },
      result: { outcome: 'propose', body: business.body },
    };
  };
  await store.initializeRun(runId, {
    run: {
      runId,
      mode: 'result',
      controlRoot: root,
      initiatorId: 'initiator-1',
      planRevision: 0,
      constraints: { version: 1, participants: [worker], acceptance: 'Review the fixture' },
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
