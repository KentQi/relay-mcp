#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createCollabWorktreeManager } from '../src/engines/collab/worktrees.mjs';
import { CollabStore } from '../src/engines/collab/store.mjs';
import { CollabScheduler } from '../src/engines/collab/scheduler.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-adapter.mjs';

const execFile = promisify(execFileCallback);

const jsonl = (events) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

const makeRuntimeRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-runtime-'));
  await mkdir(path.join(root, '.relay'), { recursive: true });
  await writeFile(
    path.join(root, '.gitignore'),
    '.relay/collab/\n.relay/worktrees/\n',
    'utf8',
  );
  await writeFile(path.join(root, 'START.md'), '# runtime fixture\n', 'utf8');
  await writeFile(
    path.join(root, '.relay', 'manifest.json'),
    `${JSON.stringify({
      version: 1,
      projectName: 'runtime-fixture',
      entryFiles: ['AGENTS.md'],
      allowedTopLevel: ['.relay', 'AGENTS.md', 'START.md', 'src'],
      worktree: {
        enabled: true,
        cacheDir: '.relay/worktrees',
      },
      collab: {
        legacyWriterGuardVersion: 1,
      },
    }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(root, 'AGENTS.md'), '<!-- relay:generated v1 -->\n# fixture\n', 'utf8');
  await execFile('git', ['init', '-q', '-b', 'main', root]);
  await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Runtime Fixture']);
  await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
  await execFile('git', ['-C', root, 'add', '.']);
  await execFile('git', ['-C', root, 'commit', '-qm', 'runtime fixture baseline']);
  const head = (await execFile('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  return {
    root: await realpath(root),
    head,
  };
};

const workerParticipant = {
  participantId: 'worker-a',
  adapterId: 'synthetic',
  role: 'worker',
  name: 'Worker A',
  writeScope: ['src/**'],
};

const constraintsFor = (participant) => ({
  version: 1,
  participants: [participant],
  dependencies: [],
  allowedModes: ['result'],
  returnTo: 'managed',
  acceptance: 'runtime fixture acceptance',
});

const planRequest = (root, runId, participant) => ({
  root,
  action: 'plan',
  runId,
  expectedPlanRevision: 0,
  participants: [participant],
  nodes: [{
    nodeId: 'node-a',
    participantId: participant.participantId,
    role: participant.role,
    nodeRevision: 1,
    grantVersion: 1,
    dependsOn: [],
    inputRefs: [],
    writeScope: ['src/**'],
  }],
  requestId: `${runId}-plan`,
});

test('scheduler_binds_real_p4_receipts_to_a_real_p5_workspace_and_fence', async () => {
  const fixture = await makeRuntimeRoot();
  const runId = 'run-runtime-success';
  let managerReceipt = null;
  try {
    const store = new CollabStore({ controlRoot: fixture.root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: fixture.root,
        mode: 'result',
        initiatorId: 'initiator-1',
        initiator: { id: 'initiator-1', kind: 'initiator' },
        baseSha: fixture.head,
        grantVersion: 1,
        planRevision: 0,
        currentCandidateId: null,
        constraints: constraintsFor(workerParticipant),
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
    managerReceipt = await createCollabWorktreeManager({ controlRoot: fixture.root });
    assert.equal(managerReceipt.ok, true, managerReceipt.message);

    const invocations = [];
    const adapter = createSyntheticAdapter({
      runCommand: async (invocation) => {
        invocations.push(invocation);
        return {
          exitCode: 0,
          signal: null,
          stdout: jsonl([
            { type: 'session.started', session_id: 'official-session-1' },
            {
              type: 'result',
              subtype: 'success',
              result: JSON.stringify({
                outcome: 'propose',
                body: { summary: 'adapter-bound result' },
              }),
            },
            { type: 'turn.completed' },
          ]),
          stderr: '',
        };
      },
    });
    const scheduler = new CollabScheduler({
      store,
      adapters: { [workerParticipant.participantId]: adapter },
      worktreeManager: managerReceipt.manager,
    });
    const planned = await scheduler.plan(planRequest(fixture.root, runId, workerParticipant));
    assert.equal(planned.status, 'completed', JSON.stringify(planned));

    const run = await scheduler.run(runId);
    const snapshot = await scheduler.status(runId);
    assert.equal(
      run.status,
      'completed',
      JSON.stringify({
        run,
        turns: snapshot.run.turns,
        results: snapshot.run.results,
      }),
    );
    const accepted = snapshot.run.results.find((result) => (
      result.nodeId === 'node-a' && result.status === 'accepted'
    ));
    assert.ok(accepted, JSON.stringify(snapshot.run.results));
    assert.deepEqual(accepted.body, { summary: 'adapter-bound result' });

    const turn = snapshot.run.turns.find((item) => item.turnId === accepted.turnId);
    assert.equal(turn.adapterStatus, 'completed');
    assert.equal(turn.sessionBinding.participantId, workerParticipant.participantId);
    assert.equal(turn.sessionBinding.cwd, turn.workspace.path);
    assert.equal(turn.executionFence.verified, true);
    assert.equal(
      path.dirname(path.dirname(turn.workspace.path)),
      path.join(fixture.root, '.relay', 'collab', runId),
    );
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].cwd, turn.workspace.path);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
