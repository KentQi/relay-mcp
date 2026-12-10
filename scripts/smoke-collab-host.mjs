#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile as execFileCallback, fork } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createSyntheticAdapter, deferred } from './fixtures/collab/synthetic-scheduler-adapter.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'src', 'cli.mjs');
const MCP_PATH = path.join(ROOT, 'src', 'index.mjs');
const HOST_PATH = path.join(ROOT, 'src', 'engines', 'collab', 'host.mjs');
const COORDINATOR_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'coordinator.mjs');
const execFile = promisify(execFileCallback);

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeRoot = async (prefix = 'relay-collab-host-') => {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(path.join(root, '.relay'), { recursive: true });
  await writeFile(
    path.join(root, '.relay', 'manifest.json'),
    `${JSON.stringify({
      version: 1,
      projectName: 'collab-host-fixture',
      entryFiles: ['AGENTS.md'],
      allowedTopLevel: ['.relay', 'AGENTS.md', 'LOG.md', 'TASKS.md', 'src'],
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
  await writeFile(path.join(root, 'LOG.md'), '# fixture log\n', 'utf8');
  await writeFile(
    path.join(root, 'TASKS.md'),
    [
      '# fixture tasks',
      '',
      '## 待办',
      '- [ ] T910 host primary task',
      '  验收: node --test fixture.mjs',
      '- [ ] T911 host other task',
      '  验收: node --test fixture.mjs',
      '',
    ].join('\n'),
    'utf8',
  );
  await execFile('git', ['init', '-q', root]);
  await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
  await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
  await execFile('git', ['-C', root, 'add', '.']);
  await execFile('git', ['-C', root, 'commit', '-qm', 'host fixture baseline']);
  return realpath(root);
};

const constraints = () => ({
  version: 1,
  participants: [{
    participantId: 'worker-a',
    adapterId: 'synthetic',
    role: 'worker',
    writeScope: [],
  }],
  allowedModes: ['result', 'worktree'],
  returnTo: 'managed',
  acceptance: 'fixture',
});

const makeHostFixture = async ({
  root,
  adapter = null,
} = {}) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-host-config-'));
  const configPath = path.join(home, 'collab-host.json');
  const fixedConstraints = constraints();
  const config = {
    version: 1,
    controlRoot: root,
    bindings: [
      {
        id: 'local-user',
        version: 1,
        role: 'user',
      },
      {
        id: 'codex-initiator',
        version: 1,
        role: 'initiator',
        userId: 'local-user',
        preAuthorizedStarts: [{
          mode: 'result',
          task: 'T910',
          taskTitle: 'host primary task',
          constraints: fixedConstraints,
        }],
      },
      {
        id: 'worker-a',
        version: 1,
        role: 'participant',
        participantId: 'worker-a',
        adapterId: 'synthetic',
        ...(adapter ? { adapter } : {}),
      },
    ],
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600);
  return {
    config,
    configPath,
    fixedConstraints,
    home,
  };
};

const runHostedArgv = (argv, {
  configPath,
  broker,
  input = '',
  env = {},
} = {}) => new Promise((resolve, reject) => {
  const childArgs = [
    'run',
    '--config',
    configPath,
    '--broker',
    broker,
    '--',
    process.execPath,
    ...argv,
  ];
  const child = fork(HOST_PATH, childArgs, {
    cwd: ROOT,
    env: {
      ...process.env,
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code, stdout, stderr }));
  child.stdin.end(input);
});

const runHosted = (kind, args, options = {}) => {
  const script = kind === 'mcp' ? MCP_PATH : CLI_PATH;
  return runHostedArgv([
    script,
    ...(kind === 'cli'
      ? ['relay_collab', '--json', JSON.stringify(args)]
      : []),
  ], options);
};

const parseCliReceipt = (result) => {
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    return null;
  }
};

const runHostedCli = async (args, options) => {
  const result = await runHosted('cli', args, options);
  return { ...result, receipt: parseCliReceipt(result) };
};

const runHostedMcp = async (args, options) => {
  const messages = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'collab-host-fixture', version: '1' },
        capabilities: {},
      },
    },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'relay_collab',
        arguments: args,
      },
    },
  ];
  const result = await runHosted('mcp', args, {
    ...options,
    input: `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
  });
  const responses = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    ...result,
    response: responses.find((item) => item.id === 2),
  };
};

const stopDaemon = async (root) => {
  const { stopCoordinatorDaemon } = await import(COORDINATOR_MODULE);
  await stopCoordinatorDaemon(root, { timeoutMs: 2_000 }).catch(() => {});
};

test('installed host config survives daemon restart and rejects unbound starts', async () => {
  const root = await makeRoot();
  const fixture = await makeHostFixture({ root });
  const startRequest = {
    root,
    action: 'start',
    mode: 'result',
    task: 'T910',
    constraints: fixture.fixedConstraints,
    requestId: 'host-start-1',
  };
  try {
    const started = await runHostedCli(startRequest, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(started.code, 0, started.stderr || started.stdout);
    assert.equal(started.receipt?.status, 'accepted', JSON.stringify(started.receipt));
    const runId = started.receipt.details.runId;

    const { CollabStore } = await import(
      path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs')
    );
    const recoveredStart = await new CollabStore({ controlRoot: root }).recover(runId);
    assert.equal(recoveredStart.state.run.userId, 'local-user');
    assert.deepEqual(
      Object.keys(recoveredStart.state.startGrant || {}).sort(),
      [
        'constraints',
        'constraintsDigest',
        'controlRoot',
        'expiresAt',
        'generation',
        'initiatorId',
        'userId',
      ],
    );
    assert.equal(recoveredStart.state.startGrant.userId, 'local-user');
    assert.equal(recoveredStart.state.startGrant.initiatorId, 'codex-initiator');
    assert.equal(recoveredStart.state.startGrant.controlRoot, root);
    assert.equal(
      recoveredStart.state.startGrant.constraintsDigest,
      digestForTest(fixture.fixedConstraints),
    );
    assert.deepEqual(recoveredStart.state.startGrant.constraints, fixture.fixedConstraints);
    assert.ok(Number.isSafeInteger(recoveredStart.state.startApprovalExpiresAt));
    assert.ok(
      recoveredStart.state.startGrant.expiresAt
        > recoveredStart.state.startApprovalExpiresAt,
    );
    assert.deepEqual(recoveredStart.state.startScope, {
      mode: 'result',
      task: 'T910',
      taskTitle: 'host primary task',
      constraintsDigest: digestForTest(fixture.fixedConstraints),
    });

    const status = await runHostedMcp({
      root,
      action: 'status',
      runId,
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(status.code, 0, status.stderr);
    assert.notEqual(status.response?.result?.isError, true);
    const statusReceipt = JSON.parse(status.response.result.content[0].text);
    assert.equal(statusReceipt.status, 'completed');
    assert.equal(statusReceipt.details.run.runId, runId);

    const unboundStart = await runHostedCli({
      ...startRequest,
      requestId: 'host-start-unbound',
      constraints: {
        ...fixture.fixedConstraints,
        acceptance: 'different',
      },
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(unboundStart.code, 1);
    assert.equal(unboundStart.receipt?.status, 'rejected');
    assert.equal(unboundStart.receipt?.code, 'unauthorized');

    const differentTask = await runHostedCli({
      ...startRequest,
      requestId: 'host-start-different-task',
      task: 'T911',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(differentTask.code, 1);
    assert.equal(differentTask.receipt?.status, 'rejected');
    assert.equal(differentTask.receipt?.code, 'unauthorized');

    const differentMode = await runHostedCli({
      ...startRequest,
      requestId: 'host-start-different-mode',
      mode: 'worktree',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(differentMode.code, 1);
    assert.equal(differentMode.receipt?.status, 'rejected');
    assert.equal(differentMode.receipt?.code, 'unauthorized');

    const tasksPath = path.join(root, 'TASKS.md');
    const tasksText = await readFile(tasksPath, 'utf8');
    await writeFile(
      tasksPath,
      tasksText.replace('T910 host primary task', 'T910 changed trusted title'),
      'utf8',
    );
    const changedTitle = await runHostedCli({
      ...startRequest,
      requestId: 'host-start-changed-title',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(changedTitle.code, 1);
    assert.equal(changedTitle.receipt?.status, 'rejected');
    assert.equal(changedTitle.receipt?.code, 'unauthorized');

    const participantStart = await runHostedCli({
      ...startRequest,
      requestId: 'host-start-participant',
    }, {
      configPath: fixture.configPath,
      broker: 'worker-a',
    });
    assert.equal(participantStart.code, 1);
    assert.equal(participantStart.receipt?.status, 'rejected');
    assert.equal(participantStart.receipt?.code, 'unauthorized');

    await stopDaemon(root);

    const restartedStatus = await runHostedCli({
      root,
      action: 'status',
      runId,
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(restartedStatus.code, 0, restartedStatus.stderr);
    assert.equal(restartedStatus.receipt?.status, 'completed');
    assert.equal(restartedStatus.receipt.details.run.runId, runId);

    const noBroker = await new Promise((resolve, reject) => {
      const child = fork(CLI_PATH, [
        'relay_collab',
        '--json',
        JSON.stringify({ root, action: 'status', runId }),
      ], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(noBroker.code, 1, noBroker.stderr);
    const noBrokerReceipt = JSON.parse(noBroker.stdout.trim());
    assert.equal(noBrokerReceipt.status, 'unavailable');
    assert.equal(noBrokerReceipt.code, 'coordinator_unavailable');
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('same host runtime entry serves configured synthetic adapters through CLI and MCP', async () => {
  const root = await makeRoot('relay-collab-host-runtime-');
  const fixture = await makeHostFixture({ root });
  const turnStarted = deferred();
  const releaseTurn = deferred();
  const adapter = createSyntheticAdapter({
    adapterId: 'synthetic',
    script: async () => {
      turnStarted.resolve();
      await releaseTurn.promise;
      return {
        outcome: 'propose',
        body: { route: 'host-runtime' },
      };
    },
  });
  let handle = null;
  try {
    const { startConfiguredCoordinator } = await import(HOST_PATH);
    handle = await startConfiguredCoordinator({
      configPath: fixture.configPath,
      controlRoot: root,
      adapters: { 'worker-a': adapter },
    });

    const started = await runHostedCli({
      root,
      action: 'start',
      mode: 'result',
      task: 'T910',
      constraints: fixture.fixedConstraints,
      requestId: 'host-runtime-start',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(started.code, 0, started.stderr || started.stdout);
    assert.equal(started.receipt?.status, 'accepted');
    const runId = started.receipt.details.runId;

    const planned = await runHostedCli({
      root,
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants: fixture.fixedConstraints.participants,
      nodes: [{
        nodeId: 'n1',
        participantId: 'worker-a',
        role: 'worker',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: [],
        inputRefs: [],
        writeScope: [],
      }],
      requestId: 'host-runtime-plan',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(planned.code, 0, planned.stderr);
    assert.equal(planned.receipt?.status, 'completed');
    await turnStarted.promise;
    releaseTurn.resolve();

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { CollabStore } = await import(
        path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs')
      );
      const store = new CollabStore({ controlRoot: root });
      const recovered = await store.recover(runId);
      if (recovered.state.run.status === 'completed') break;
      await sleep(20);
    }
    assert.equal(adapter.calls, 1);

    const status = await runHostedMcp({
      root,
      action: 'status',
      runId,
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(status.code, 0, status.stderr);
    assert.notEqual(status.response?.result?.isError, true);
    const statusReceipt = JSON.parse(status.response.result.content[0].text);
    assert.equal(statusReceipt.status, 'completed');
    assert.equal(statusReceipt.details.run.status, 'completed');
    assert.equal(statusReceipt.details.run.results[0].body.route, 'host-runtime');
  } finally {
    releaseTurn.resolve();
    if (handle) await handle.close('test-cleanup').catch(() => {});
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('participant launcher does not inherit the user environment', async () => {
  const root = await makeRoot('relay-collab-host-env-');
  const fixture = await makeHostFixture({ root });
  const probe = [
    "-e",
    "console.log(JSON.stringify({sentinel:Boolean(process.env.RELAY_HOST_TEST_PRIVATE),"
      + "token:Boolean(process.env.RELAY_COLLAB_BROKER_TOKEN),"
      + "config:Boolean(process.env.RELAY_COLLAB_HOST_CONFIG)}))",
  ];
  try {
    const result = await runHostedArgv(probe, {
      configPath: fixture.configPath,
      broker: 'worker-a',
      env: {
        RELAY_HOST_TEST_PRIVATE: 'fixture-sentinel',
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), {
      sentinel: false,
      token: true,
      config: true,
    });
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('official adapter factory pauses an unverified profile', async () => {
  const root = await makeRoot('relay-collab-host-factory-');
  const fixture = await makeHostFixture({
    root,
    adapter: {
      factory: 'kimi-code',
      binary: '/fixture/kimi',
      expected: {
        version: 'config-expectation-only',
        models: ['config-expectation-only'],
      },
    },
  });
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_PATH);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'adapter_capability_unavailable'
        && /kimi-code/.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});
