import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  createSyntheticAdapter,
  deferred,
} from './fixtures/collab/synthetic-scheduler-adapter.mjs';
import {
  createCliAdapter,
  defaultCommandRunner,
} from '../src/engines/collab/adapters/registry.mjs';
import { readLinuxProcessStartToken } from '../src/engines/collab/platform.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STORE_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs');
const SCHEDULER_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'scheduler.mjs');
const COORDINATOR_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'coordinator.mjs');
const FINALIZE_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'finalize.mjs');
const CLAUDE_BROKER_MODULE = path.join(
  ROOT,
  'src',
  'engines',
  'collab',
  'adapters',
  'claude-permission-broker.mjs',
);
const CONTRACT_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'contract.mjs');
const SESSION_MODULE = path.join(ROOT, 'src', 'engines', 'session.mjs');
const RESCUE_MODULE = path.join(ROOT, 'src', 'engines', 'rescue.mjs');
const CLI_PATH = path.join(ROOT, 'src', 'cli.mjs');
const MCP_PATH = path.join(ROOT, 'src', 'index.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const execFile = promisify(execFileCallback);
const supportsProcessStartIdentity = ['darwin', 'linux'].includes(process.platform);

const processStartToken = async (pid = process.pid) => {
  if (process.platform === 'darwin') {
    const { stdout } = await execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: {
        ...process.env,
        LANG: 'C',
        LC_ALL: 'C',
        LC_TIME: 'C',
        TZ: 'UTC',
      },
    });
    return `relay-process-start-v1:darwin:${stdout.trim()}`;
  }
  if (process.platform === 'linux') {
    const [bootIdSource, statSource] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readFile(`/proc/${pid}/stat`, 'utf8'),
    ]);
    const closeParen = statSource.lastIndexOf(')');
    const fields = statSource.slice(closeParen + 1).trim().split(/\s+/);
    return `relay-process-start-v1:linux:${bootIdSource.trim()}:${fields[19]}`;
  }
  assert.fail(`unsupported test platform for process identity: ${process.platform}`);
};

const load = async (specifier) => import(`${specifier}?test=${Date.now()}-${Math.random()}`);

const waitForPath = async (target, { timeoutMs = 10_000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(target);
      return;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${target}`);
};

const waitForFirstPath = async (targets, options) => Promise.any(
  targets.map((target) => waitForPath(target, options).then(() => target)),
);

const makeRoot = async (prefix = 'relay-collab-p2-') => {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(path.join(root, '.relay'), { recursive: true });
  await writeFile(path.join(root, 'START.md'), '# fixture\n', 'utf8');
  await writeFile(
    path.join(root, '.relay', 'manifest.json'),
    `${JSON.stringify({
      version: 1,
      projectName: 'collab-fixture',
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
  await writeFile(path.join(root, 'LOG.md'), '# 会话日志(最新在上)\n', 'utf8');
  return root;
};

const makeFakeWindowsPowerShell = async (body) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-fake-windows-root-'));
  const directory = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
  );
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'powershell.exe'),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o700 },
  );
  return systemRoot;
};

const makeClaimFixture = async (root, {
  task = 'T900',
  model = 'fixture-model',
  token = 'claim-token-1',
  acquiredAt = '2026-12-10T00:00:00.000Z',
} = {}) => {
  await mkdir(path.join(root, '.relay', 'claims'), { recursive: true });
  await writeFile(
    path.join(root, 'TASKS.md'),
    [
      '# 任务队列',
      '',
      '## 进行中',
      `- [~] ${task} fixture task  (${model}, 2026-12-10 08:00)`,
      '  验收: node --test fixture.mjs',
      '',
    ].join('\n'),
    'utf8',
  );
  const lock = {
    version: 2,
    holder: model,
    token,
    acquiredAt,
    ttlMinutes: 240,
  };
  await writeFile(
    path.join(root, '.relay', 'claims', `${task}.lock`),
    `${JSON.stringify(lock)}\n`,
    'utf8',
  );
  return lock;
};

const makePendingTaskFixture = async (root, {
  task = 'T950',
} = {}) => {
  await writeFile(
    path.join(root, 'TASKS.md'),
    [
      '# 任务队列',
      '',
      '## 待办',
      `- [ ] ${task} pending legacy task`,
      '  验收: node --test fixture.mjs',
      '',
    ].join('\n'),
    'utf8',
  );
};

const makeManagedWorktreeFixture = async (root, {
  task = 'T930',
  model = 'fixture-model',
} = {}) => {
  await execFile('git', ['init', '-q', root]);
  await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
  await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
  await writeFile(path.join(root, '.gitignore'), '.relay/worktrees/\n', 'utf8');
  await execFile('git', ['-C', root, 'add', '.']);
  await execFile('git', ['-C', root, 'commit', '-qm', 'fixture baseline']);
  const baseline = (await execFile('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  await makeClaimFixture(root, { task, model, token: `${task}-claim-token` });
  const recordPath = `.relay/worktrees/${task}`;
  const executionRoot = path.join(root, recordPath);
  await execFile('git', [
    '-C',
    root,
    'worktree',
    'add',
    '-q',
    '-b',
    `relay/${task}`,
    executionRoot,
    baseline,
  ]);
  await writeFile(
    path.join(root, '.relay', 'worktrees.json'),
    `${JSON.stringify({
      version: 1,
      worktrees: [{
        task,
        path: recordPath,
        branch: `relay/${task}`,
        baseSha: baseline,
        owner: model,
        status: 'active',
      }],
    }, null, 2)}\n`,
    'utf8',
  );
  return {
    baseline,
    executionRoot: await realpath(executionRoot),
    recordPath,
  };
};

const syntheticWorktreeManagerFor = (root) => ({
  async createWriterWorktree(request) {
    const workspacePath = path.join(
      root,
      '.relay',
      'collab',
      request.runId,
      'worktrees',
      request.nodeId,
    );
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
        executionFence: {
          ...fenceRecord,
          wrapInvocation({ binary, args }) {
            return { binary, args: [...args], argv: [binary, ...args] };
          },
          toRecord() {
            return structuredClone(fenceRecord);
          },
        },
        status: 'active',
      },
    };
  },
});

const initiatorBroker = ({
  id = 'initiator-1',
  brokerId = 'initiator',
  capabilities = {},
  approveStart = async () => true,
} = {}) => ({
  id: brokerId,
  identity: {
    kind: 'initiator',
    id,
  },
  capabilities,
  approveStart,
});

const participantBroker = (participantId, capabilities = {}) => ({
  id: `participant-${participantId}`,
  identity: {
    kind: 'participant',
    id: participantId,
    participantId,
    adapterId: participantId,
  },
  capabilities,
});

const withBrokerToken = async (token, callback) => {
  const previous = process.env.RELAY_COLLAB_BROKER_TOKEN;
  process.env.RELAY_COLLAB_BROKER_TOKEN = token;
  try {
    return await callback();
  } finally {
    if (previous === undefined) delete process.env.RELAY_COLLAB_BROKER_TOKEN;
    else process.env.RELAY_COLLAB_BROKER_TOKEN = previous;
  }
};

const runChild = (command, args, { input = '', env = {} } = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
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

const runManagedChild = (command, args, { env = {} } = {}) => {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const result = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, result };
};

const runCliCollab = async (args, brokerToken) => {
  const child = await runChild(process.execPath, [
    CLI_PATH,
    'relay_collab',
    '--json',
    JSON.stringify(args),
  ], {
    env: {
      RELAY_COLLAB_BROKER_TOKEN: brokerToken,
    },
  });
  let receipt = null;
  try {
    receipt = JSON.parse(child.stdout.trim());
  } catch {
    receipt = null;
  }
  return { ...child, receipt };
};

const runMcpCollab = async (args, brokerToken) => {
  const messages = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'collab-public-fixture', version: '1' },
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
  const child = await runChild(process.execPath, [MCP_PATH], {
    input: `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
    env: {
      RELAY_COLLAB_BROKER_TOKEN: brokerToken,
    },
  });
  const responses = child.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    ...child,
    response: responses.find((item) => item.id === 2),
  };
};

const connectOnce = ({ socketPath, token, body, timeoutMs = 2_000, destroyAfterMs = null }) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let complete = false;
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      if (!complete) {
        complete = true;
        reject(Object.assign(new Error('coordinator response timeout'), {
          code: 'coordinator_timeout',
          retryable: true,
        }));
      }
    }, timeoutMs);
    const finish = (error, value) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({
        protocol: 'relay-collab-coordinator',
        version: 1,
        auth: {
          token,
          uid: process.getuid?.() ?? 0,
          pid: process.pid,
        },
        ...body,
      })}\n`);
      if (destroyAfterMs != null) {
        setTimeout(() => socket.destroy(), destroyAfterMs);
      }
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', (error) => {
      if (!complete) finish(error);
    });
    socket.on('close', () => {
      if (!complete && destroyAfterMs != null) {
        finish(null, { ok: false, disconnected: true });
      } else if (!complete) {
        finish(Object.assign(new Error('coordinator closed without a response'), {
          code: 'coordinator_unavailable',
          retryable: true,
        }));
      }
    });
  });

const callPermissionBroker = ({ socketPath, payload, timeoutMs = 2_000 }) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(new Error('permission broker response timeout'));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', (error) => finish(error));
    socket.on('close', () => {
      if (!settled) finish(new Error('permission broker closed without a response'));
    });
  });

test('single_writer_per_root_uses_private_socket_and_survives_aliases', async () => {
  const root = await makeRoot();
  const alias = `${root}-alias`;
  await symlink(root, alias, 'dir');
  let endpoint = null;
  let paused = false;
  try {
    const {
      ensureCoordinator,
      callCoordinator,
      stopCoordinatorDaemon,
    } = await load(COORDINATOR_MODULE);
    const [first, second] = await Promise.all([
      ensureCoordinator(root, { timeoutMs: 5_000 }),
      ensureCoordinator(alias, { timeoutMs: 5_000 }),
    ]);
    endpoint = first;

    const canonicalRoot = await realpath(root);
    assert.equal(first.controlRoot, canonicalRoot);
    assert.equal(second.controlRoot, canonicalRoot);
    assert.equal(first.socketPath, second.socketPath);
    assert.equal(first.ownerPid, second.ownerPid);
    assert.notEqual(first.generation, '');

    const runtimeMode = (await stat(first.runtimeDir)).mode & 0o777;
    const socketInfo = await stat(first.socketPath);
    const credentialMode = (await stat(first.credentialPath)).mode & 0o777;
    assert.equal(runtimeMode, 0o700);
    assert.equal(socketInfo.isSocket(), true);
    assert.equal(credentialMode, 0o600);

    const ping = await callCoordinator(alias, { kind: 'ping' }, { timeoutMs: 1_000 });
    assert.equal(ping.ok, true);
    assert.equal(ping.controlRoot, canonicalRoot);
    assert.equal(ping.ownerPid, first.ownerPid);

    const denied = await callCoordinator(root, { kind: 'ping' }, {
      token: 'wrong-token',
      timeoutMs: 1_000,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'unauthorized');

    process.kill(first.ownerPid, 'SIGSTOP');
    paused = true;
    await assert.rejects(
      callCoordinator(root, { kind: 'ping' }, { timeoutMs: 120 }),
      (error) => error?.retryable === true,
    );
    await assert.rejects(
      ensureCoordinator(root, { timeoutMs: 120, autoStart: false }),
      (error) => error?.retryable === true,
    );

    process.kill(first.ownerPid, 'SIGCONT');
    paused = false;
    const resumed = await callCoordinator(root, { kind: 'ping' }, { timeoutMs: 1_000 });
    assert.equal(resumed.ownerPid, first.ownerPid);

    process.kill(first.ownerPid, 'SIGKILL');
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        process.kill(first.ownerPid, 0);
      } catch (error) {
        if (error?.code === 'ESRCH') break;
      }
      await sleep(10);
    }
    const restarted = await ensureCoordinator(root, { timeoutMs: 5_000 });
    assert.notEqual(restarted.ownerPid, first.ownerPid);
    assert.equal(
      (await callCoordinator(root, { kind: 'ping' }, { timeoutMs: 1_000 })).ownerPid,
      restarted.ownerPid,
    );

    await stopCoordinatorDaemon(root, { timeoutMs: 2_000 });
    await assert.rejects(
      callCoordinator(root, { kind: 'ping' }, { timeoutMs: 150 }),
      (error) => error?.code === 'coordinator_unavailable' && error?.retryable === true,
    );
  } finally {
    if (paused && endpoint?.ownerPid) {
      try { process.kill(endpoint.ownerPid, 'SIGCONT'); } catch { /* fixture process already exited */ }
    }
    try {
      const { stopCoordinatorDaemon } = await load(COORDINATOR_MODULE);
      await stopCoordinatorDaemon(root, { timeoutMs: 500 });
    } catch { /* best-effort fixture cleanup */ }
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('private_endpoint_is_per_user_root_and_generation', {
  skip: process.platform === 'win32'
    ? 'POSIX endpoint assertions run here; native Windows evidence is gated separately'
    : false,
  timeout: 30_000,
}, async () => {
  const root = await makeRoot('relay private endpoint 中文 ');
  const runtimeBase = await mkdtemp(path.join(os.tmpdir(), 'relay endpoint base 中文 '));
  const runtimeAlias = `${runtimeBase}-alias`;
  await symlink(runtimeBase, runtimeAlias, 'dir');
  const {
    readCoordinatorEndpoint,
    startCoordinator,
  } = await load(COORDINATOR_MODULE);
  const { createPermissionBroker } = await import(CLAUDE_BROKER_MODULE);
  const { collabConstraintsDigest } = await import(CONTRACT_MODULE);
  const {
    endpointIdentityMatches,
    endpointRootId,
    principalPathKey,
  } = await import(path.join(
    ROOT,
    'src',
    'engines',
    'collab',
    'platform.mjs',
  ));
  const previousLedgerEnvironment =
    process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR;
  let running = null;
  let broker = null;
  let legacyRoot = null;
  let legacyServer = null;
  let legacyOwnerProcess = null;
  try {
    running = await startCoordinator({
      controlRoot: root,
      runtimeBaseDir: runtimeAlias,
      endpointTtlMs: 10_000,
      writerInventory: async () => [],
    });
    assert.equal(
      running.endpointIdentity.ownerPrincipal,
      `uid:${process.getuid()}`,
    );
    assert.equal(running.endpointIdentity.localOnly, true);
    assert.equal(running.endpointIdentity.transport, 'unix-socket');
    assert.match(running.endpointIdentity.rootId, /^[a-f0-9]{24}$/);
    assert.equal(running.endpointIdentity.generation, running.generation);
    assert.ok(Date.parse(running.endpointIdentity.expiresAt) > Date.now());
    assert.ok(Buffer.byteLength(running.socketPath) <= 100);
    assert.equal(
      process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR,
      running.processLedgerDir,
    );
    assert.equal(running.server.address(), running.socketPath);
    assert.equal(Object.hasOwn(running.endpointIdentity, 'socketPath'), false);
    assert.notEqual(principalPathKey('uid:501'), principalPathKey('uid:502'));
    assert.equal(endpointIdentityMatches(
      running.endpointIdentity,
      running.endpointIdentity,
    ), true);
    assert.equal(endpointIdentityMatches(
      running.endpointIdentity,
      { ...running.endpointIdentity, generation: 'foreign-generation' },
    ), false);

    const byAlias = await readCoordinatorEndpoint(root, {
      runtimeBaseDir: runtimeAlias,
    });
    const byReal = await readCoordinatorEndpoint(root, {
      runtimeBaseDir: runtimeBase,
    });
    assert.equal(byAlias.socketPath, byReal.socketPath);
    assert.equal(byAlias.generation, byReal.generation);

    const ownerSource = await readFile(running.lockPath, 'utf8');
    await writeFile(running.lockPath, `${JSON.stringify({
      ...JSON.parse(ownerSource),
      ownerPrincipal: 'uid:different-principal',
    }, null, 2)}\n`, { mode: 0o600 });
    await assert.rejects(
      readCoordinatorEndpoint(root, { runtimeBaseDir: runtimeAlias }),
      (error) => error?.code === 'endpoint_identity_mismatch',
    );
    await writeFile(running.lockPath, ownerSource, { mode: 0o600 });

    for (const target of [running.infoPath]) {
      const descriptor = JSON.parse(await readFile(target, 'utf8'));
      const expiredAt = new Date(Date.now() - 1_000).toISOString();
      await writeFile(target, `${JSON.stringify({
        ...descriptor,
        expiresAt: expiredAt,
        endpointIdentity: {
          ...descriptor.endpointIdentity,
          expiresAt: expiredAt,
        },
      }, null, 2)}\n`, { mode: 0o600 });
    }
    for (const target of [running.credentialPath]) {
      const descriptor = JSON.parse(await readFile(target, 'utf8'));
      const expiredAt = new Date(Date.now() - 1_000).toISOString();
      await writeFile(target, `${JSON.stringify({
        ...descriptor,
        expiresAt: expiredAt,
        endpointIdentity: {
          ...descriptor.endpointIdentity,
          expiresAt: expiredAt,
        },
      }, null, 2)}\n`, { mode: 0o600 });
    }
    await assert.rejects(
      readCoordinatorEndpoint(root, { runtimeBaseDir: runtimeAlias }),
      (error) => error?.code === 'endpoint_expired',
    );
    assert.doesNotThrow(() => process.kill(running.ownerPid, 0));
    await assert.rejects(
      startCoordinator({
        controlRoot: root,
        runtimeBaseDir: runtimeAlias,
        endpointTtlMs: 10_000,
        writerInventory: async () => [],
      }),
      (error) => error?.code === 'coordinator_owned',
    );

    const firstGeneration = running.generation;
    const firstToken = running.token;
    await running.close('test-restart');
    if (previousLedgerEnvironment === undefined) {
      assert.equal(process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR, undefined);
    } else {
      assert.equal(
        process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR,
        previousLedgerEnvironment,
      );
    }
    running = null;
    running = await startCoordinator({
      controlRoot: root,
      runtimeBaseDir: runtimeBase,
      endpointTtlMs: 10_000,
      writerInventory: async () => [],
    });
    assert.equal(running.socketPath, byReal.socketPath);
    assert.notEqual(running.generation, firstGeneration);
    assert.notEqual(running.token, firstToken);

    broker = await createPermissionBroker({
      identity: {
        serverName: 'relay_permission',
        toolName: 'decide',
        runId: 'endpoint-run',
        nodeId: 'endpoint-node',
        sessionId: 'endpoint-session',
        turnId: 'endpoint-turn',
        allowedTools: ['Read'],
      },
      token: 'synthetic-permission-token',
      endpointRoot: root,
      endpointTtlMs: 50,
      connectionTimeoutMs: 1_000,
      onPermission: async () => ({ behavior: 'allow' }),
    });
    assert.equal(
      broker.endpointIdentity.ownerPrincipal,
      `uid:${process.getuid()}`,
    );
    assert.equal(broker.endpointIdentity.localOnly, true);
    assert.equal(broker.endpointIdentity.transport, 'unix-socket');
    assert.match(broker.endpointIdentity.rootId, /^[a-f0-9]{24}$/);
    assert.ok(Buffer.byteLength(broker.socketPath) <= 100);
    await sleep(80);
    const expired = await callPermissionBroker({
      socketPath: broker.socketPath,
      payload: {
        protocolVersion: 1,
        token: 'synthetic-permission-token',
        serverName: 'relay_permission',
        mcpToolName: 'decide',
        runId: 'endpoint-run',
        nodeId: 'endpoint-node',
        sessionId: 'endpoint-session',
        turnId: 'endpoint-turn',
        requestedToolName: 'Read',
        input: {},
        actionDigest: collabConstraintsDigest({ tool_name: 'Read', input: {} }),
      },
    });
    assert.equal(expired.error?.code, 'endpoint_expired');
    await broker.close();
    broker = null;

    legacyRoot = await makeRoot('relay legacy endpoint 中文 ');
    const legacyRootIdentity = await realpath(legacyRoot);
    const legacyRuntime = path.join(
      path.parse(os.tmpdir()).root,
      'tmp',
      `relay-collab-coordinator-${process.getuid()}`,
      endpointRootId(legacyRootIdentity).slice(0, 12),
    );
    await mkdir(legacyRuntime, { recursive: true, mode: 0o700 });
    await chmod(legacyRuntime, 0o700);
    const legacySocket = path.join(legacyRuntime, 'c.sock');
    const legacyToken = 'a'.repeat(64);
    legacyOwnerProcess = spawn(process.execPath, [
      '-e',
      'setInterval(() => {}, 1000);',
    ], { stdio: 'ignore' });
    const rawStart = (await execFile('/bin/ps', [
      '-o',
      'lstart=',
      '-p',
      String(legacyOwnerProcess.pid),
    ])).stdout.trim();
    await writeFile(path.join(legacyRuntime, 'cred.json'), `${JSON.stringify({
      version: 1,
      controlRoot: legacyRootIdentity,
      ownerStartToken: rawStart,
      ownerUid: process.getuid(),
      generation: 'legacy-generation',
      token: legacyToken,
    })}\n`, { mode: 0o600 });
    await writeFile(path.join(legacyRuntime, 'endpoint'), `${JSON.stringify({
      version: 1,
      protocol: 'relay-collab-coordinator',
      controlRoot: legacyRootIdentity,
      ownerPid: legacyOwnerProcess.pid,
      ownerStartToken: rawStart,
      ownerUid: process.getuid(),
      generation: 'legacy-generation',
      socketPath: legacySocket,
      startedAt: new Date().toISOString(),
    })}\n`, { mode: 0o600 });
    await writeFile(path.join(legacyRuntime, 'owner'), `${JSON.stringify({
      version: 1,
      protocol: 'relay-collab-coordinator',
      controlRoot: legacyRootIdentity,
      ownerPid: legacyOwnerProcess.pid,
      ownerStartToken: rawStart,
      ownerUid: process.getuid(),
      generation: 'legacy-generation',
      startedAt: new Date().toISOString(),
    })}\n`, { mode: 0o600 });
    legacyServer = net.createServer((socket) => socket.end('{"ok":true}\n'));
    await new Promise((resolve, reject) => {
      legacyServer.once('error', reject);
      legacyServer.listen(legacySocket, () => {
        legacyServer.off('error', reject);
        resolve();
      });
    });
    await chmod(legacySocket, 0o600);
    const legacyEndpoint = await readCoordinatorEndpoint(legacyRoot);
    assert.equal(legacyEndpoint.generation, 'legacy-generation');
    assert.equal(legacyEndpoint.token, legacyToken);
    await assert.rejects(
      startCoordinator({
        controlRoot: legacyRoot,
        writerInventory: async () => [],
      }),
      (error) => error?.code === 'coordinator_owned'
        && error?.ownerPid === legacyOwnerProcess.pid,
    );
    await new Promise((resolve) => legacyServer.close(() => resolve()));
    legacyServer = null;
    await rm(legacyRuntime, { recursive: true, force: true });
  } finally {
    if (legacyServer?.listening) {
      await new Promise((resolve) => legacyServer.close(() => resolve()));
    }
    if (legacyOwnerProcess && legacyOwnerProcess.exitCode == null) {
      legacyOwnerProcess.kill('SIGTERM');
      await new Promise((resolve) => legacyOwnerProcess.once('exit', resolve));
    }
    await broker?.close().catch(() => {});
    await running?.close('test-cleanup').catch(() => {});
    await rm(runtimeAlias, { force: true });
    await rm(runtimeBase, { recursive: true, force: true });
    if (legacyRoot) await rm(legacyRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('failed_process_tree_registration_is_not_reported_as_exited', {
  skip: process.platform === 'win32'
    ? 'native Windows process-tree evidence is gated separately'
    : false,
  timeout: 15_000,
}, async () => {
  const root = await makeRoot('relay-process-tree-registration-failure-');
  const blockedLedger = path.join(root, 'blocked-ledger');
  const environmentKeys = [
    'RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR',
    'RELAY_COLLAB_PROCESS_TREE_ROOT',
    'RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION',
  ];
  const previousEnvironment = new Map(
    environmentKeys.map((key) => [key, process.env[key]]),
  );
  try {
    await writeFile(blockedLedger, 'not a directory\n', { mode: 0o600 });
    process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR = blockedLedger;
    process.env.RELAY_COLLAB_PROCESS_TREE_ROOT = await realpath(root);
    process.env.RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION =
      'failed-registration-controller';

    const result = await defaultCommandRunner({
      binary: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: root,
      env: process.env,
      input: null,
      signal: null,
    });

    assert.equal(result.status, 'effect_unknown');
    assert.equal(result.code, 'effect_unknown');
    assert.equal(result.effect, 'effect_unknown');
    assert.equal(result.termination.exited, false);
    assert.equal(result.termination.effect, 'effect_unknown');
    assert.equal(result.termination.processTreeState, 'unconfirmable');
    assert.equal(result.termination.processTreeReason, 'registration_failed');
    assert.equal(result.termination.ownershipError, 'EEXIST');
    assert.equal(result.termination.processTree, null);
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('process_exit_observed_before_tree_registration_remains_exited', async () => {
  const root = await makeRoot('relay-process-tree-exit-before-registration-');
  const ledgerDir = await mkdtemp(path.join(os.tmpdir(), 'relay-empty-ledger-'));
  const environmentKeys = [
    'RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR',
    'RELAY_COLLAB_PROCESS_TREE_ROOT',
    'RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION',
  ];
  const previousEnvironment = new Map(
    environmentKeys.map((key) => [key, process.env[key]]),
  );
  try {
    process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR = ledgerDir;
    process.env.RELAY_COLLAB_PROCESS_TREE_ROOT = await realpath(root);
    process.env.RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION =
      'exit-before-registration-controller';

    const result = await defaultCommandRunner({
      binary: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: root,
      env: process.env,
      input: null,
      signal: null,
      registerTree: async () => Object.freeze({
        record: null,
        recordPath: null,
      }),
    });

    assert.equal(result.termination.exited, true);
    assert.equal(result.termination.effect, 'exited');
    assert.equal(result.termination.processTreeState, 'dead');
    assert.equal(
      result.termination.processTreeReason,
      'exit_observed_before_registration',
    );
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(ledgerDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('windows_process_start_probe_unavailability_preserves_tristate_and_diagnostic', async () => {
  const scenarios = [
    {
      body: [
        'case " $* " in',
        '  *" -InputFormat None -OutputFormat Text "*) ;;',
        '  *) echo "missing PowerShell format flags" >&2; exit 9 ;;',
        'esac',
        "printf 'synthetic powershell failure\\n' >&2",
        'exit 2',
      ].join('\n'),
      expected: {
        state: 'missing',
        exitCode: 2,
        stderr: 'synthetic powershell failure',
      },
    },
    {
      body: "printf 'not-a-start-token\\n'",
      expected: {
        state: 'invalid_output',
        exitCode: 0,
        stdout: 'not-a-start-token',
      },
    },
  ];
  for (const scenario of scenarios) {
    const systemRoot = await makeFakeWindowsPowerShell(scenario.body);
    try {
      const child = await runChild(process.execPath, [
        '--input-type=module',
        '-e',
        `
          Object.defineProperty(process, 'platform', { value: 'win32' });
          const {
            lastProcessStartTokenFailure,
            readProcessStartToken,
          } = await import(process.env.RELAY_PLATFORM_URL);
          let thrown = null;
          let value = 'not-called';
          try {
            value = await readProcessStartToken(process.pid);
          } catch (error) {
            thrown = {
              name: error?.name || null,
              code: error?.code || null,
              message: error?.message || String(error),
            };
          }
          const diagnostic = typeof lastProcessStartTokenFailure === 'function'
            ? lastProcessStartTokenFailure()
            : null;
          process.stdout.write(JSON.stringify({
            thrown,
            value: value === undefined ? 'undefined' : value,
            diagnostic,
            diagnosticFrozen: Boolean(diagnostic && Object.isFrozen(diagnostic)),
          }));
        `,
      ], {
        env: {
          RELAY_PLATFORM_URL: pathToFileURL(path.join(
            ROOT,
            'src',
            'engines',
            'collab',
            'platform.mjs',
          )).href,
          SystemRoot: systemRoot,
        },
      });
      assert.equal(child.code, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.thrown, null);
      assert.equal(result.value, 'undefined');
      assert.equal(result.diagnosticFrozen, true);
      assert.equal(result.diagnostic.state, scenario.expected.state);
      assert.equal(result.diagnostic.exitCode, scenario.expected.exitCode);
      if (scenario.expected.stderr) {
        assert.equal(result.diagnostic.stderr, scenario.expected.stderr);
      }
      if (scenario.expected.stdout) {
        assert.equal(result.diagnostic.stdout, scenario.expected.stdout);
      }
    } finally {
      await rm(systemRoot, { recursive: true, force: true });
    }
  }
});

test('linux_process_start_token_parses_boot_and_start_ticks_from_procfs', async () => {
  const bootId = '11111111-2222-3333-4444-555555555555';
  const statSource = (comm, startTicks) => (
    `4242 (${comm}) S 1 4242 4242 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 2 0 ${startTicks} 0`
  );
  const procfsReader = (files) => async (target) => {
    const content = files[target];
    if (content === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    if (content instanceof Error) throw content;
    return content;
  };

  const token = await readLinuxProcessStartToken(4242, {
    read: procfsReader({
      '/proc/sys/kernel/random/boot_id': `${bootId}\n`,
      '/proc/4242/stat': statSource('node Worker) with ) parens', '987654'),
    }),
  });
  assert.equal(token, `relay-process-start-v1:linux:${bootId}:987654`);

  assert.equal(
    await readLinuxProcessStartToken(4242, {
      read: procfsReader({
        '/proc/sys/kernel/random/boot_id': `${bootId}\n`,
        '/proc/4242/stat': statSource('node', 'not-a-number'),
      }),
    }),
    undefined,
    'a malformed start time must be unavailable, not an empty identity',
  );
  assert.equal(
    await readLinuxProcessStartToken(4242, {
      read: procfsReader({
        '/proc/sys/kernel/random/boot_id': `  \n`,
        '/proc/4242/stat': statSource('node', '987654'),
      }),
    }),
    undefined,
    'a missing boot id must be unavailable',
  );
  assert.equal(
    await readLinuxProcessStartToken(4242, {
      read: procfsReader({
        '/proc/sys/kernel/random/boot_id': `${bootId}\n`,
      }),
    }),
    null,
    'a process without a /proc entry is gone',
  );
  assert.equal(
    await readLinuxProcessStartToken(4242, {
      read: procfsReader({
        '/proc/sys/kernel/random/boot_id': `${bootId}\n`,
        '/proc/4242/stat': Object.assign(new Error('denied'), { code: 'EACCES' }),
      }),
    }),
    undefined,
    'an unreadable /proc entry is unavailable',
  );
});

test('windows_process_tree_identity_probe_failure_is_unconfirmable', async () => {
  const systemRoot = await makeFakeWindowsPowerShell(
    "printf 'tree identity probe unavailable\\n' >&2\nexit 2",
  );
  try {
    const child = await runChild(process.execPath, [
      '--input-type=module',
      '-e',
      `
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const { inspectProcessTree } = await import(process.env.RELAY_PLATFORM_URL);
        let thrown = null;
        let observed = null;
        try {
          observed = await inspectProcessTree({
            version: 1,
            protocol: 'relay-process-tree-v1',
            platform: 'win32',
            rootIdentity: process.env.RELAY_ROOT_IDENTITY,
            controllerGeneration: 'fixture-controller',
            launchGeneration: 'fixture-launch',
            leaderPid: process.pid,
            leaderStartToken: 'relay-process-start-v1:win32:133900000000000000',
            processGroupId: process.pid,
            transport: 'stdio',
          });
        } catch (error) {
          thrown = {
            name: error?.name || null,
            code: error?.code || null,
            message: error?.message || String(error),
          };
        }
        process.stdout.write(JSON.stringify({ thrown, observed }));
      `,
    ], {
      env: {
        RELAY_PLATFORM_URL: pathToFileURL(path.join(
          ROOT,
          'src',
          'engines',
          'collab',
          'platform.mjs',
        )).href,
        RELAY_ROOT_IDENTITY: ROOT,
        SystemRoot: systemRoot,
      },
    });
    assert.equal(child.code, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.thrown, null);
    assert.deepEqual(result.observed, {
      state: 'unconfirmable',
      reason: 'identity_probe_unavailable',
    });
  } finally {
    await rm(systemRoot, { recursive: true, force: true });
  }
});

test('process_tree_ownership_survives_controller_restart', {
  skip: process.platform === 'win32'
    ? 'native Windows process-tree evidence is gated separately'
    : false,
  timeout: 30_000,
}, async () => {
  const root = await makeRoot('relay process tree 中文 ');
  const ledgerDir = await mkdtemp(path.join(os.tmpdir(), 'relay process ledger 中文 '));
  let transportDir = null;
  let socketPath = null;
  const readyPath = path.join(root, 'tree.ready');
  const leaderPidPath = path.join(root, 'leader.pid');
  const unrelatedReady = path.join(root, 'unrelated.ready');
  let unrelated = null;
  let ownedLeaderPid = null;
  let ownedLaunchGeneration = null;
  let result = null;
  try {
    const { recoverOwnedProcessTrees } = await load(COORDINATOR_MODULE);
    const { preparePrivateEndpoint } = await import(path.join(
      ROOT,
      'src',
      'engines',
      'collab',
      'platform.mjs',
    ));
    assert.equal(typeof recoverOwnedProcessTrees, 'function');
    const transportEndpoint = await preparePrivateEndpoint({
      namespace: 'relay-process-tree-fixture',
      rootSource: await realpath(root),
      expiresAt: new Date(Date.now() + 60_000),
    });
    transportDir = transportEndpoint.runtimeDir;
    socketPath = transportEndpoint.socketPath;

    const grandchildSource = [
      "import net from 'node:net';",
      "import { writeFileSync } from 'node:fs';",
      'const server = net.createServer((socket) => socket.end("alive\\n"));',
      'server.listen(process.argv[1], () => writeFileSync(process.argv[2], String(process.pid)));',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const leaderSource = [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.env.LEADER_PID_PATH, String(process.pid));',
      'spawn(process.execPath, ["--input-type=module", "-e", process.env.GRANDCHILD_SOURCE, process.env.SOCKET_PATH, process.env.READY_PATH], {',
      '  stdio: "ignore",',
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const controllerSource = [
      'const { defaultCommandRunner } = await import(process.env.REGISTRY_MODULE);',
      'void defaultCommandRunner({',
      '  binary: process.execPath,',
      '  args: ["--input-type=module", "-e", process.env.LEADER_SOURCE],',
      '  cwd: process.env.REPO_ROOT,',
      '  env: process.env,',
      '  input: null,',
      '  signal: null,',
      '});',
      'await new Promise((resolve) => setTimeout(resolve, 500));',
      'process.stdout.write(JSON.stringify({ registered: true }));',
      'process.exit(0);',
    ].join('\n');
    const controller = spawn(process.execPath, ['--input-type=module', '-e', controllerSource], {
      cwd: ROOT,
      env: {
        ...process.env,
        LEADER_SOURCE: leaderSource,
        GRANDCHILD_SOURCE: grandchildSource,
        SOCKET_PATH: socketPath,
        READY_PATH: readyPath,
        LEADER_PID_PATH: leaderPidPath,
        LEDGER_DIR: ledgerDir,
        ROOT_IDENTITY: await realpath(root),
        CONTROLLER_GENERATION: 'controller-generation-old',
        RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR: ledgerDir,
        RELAY_COLLAB_PROCESS_TREE_ROOT: await realpath(root),
        RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION: 'controller-generation-old',
        REGISTRY_MODULE: path.join(
          ROOT,
          'src',
          'engines',
          'collab',
          'adapters',
          'registry.mjs',
        ),
        REPO_ROOT: ROOT,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let controllerStdout = '';
    let controllerStderr = '';
    controller.stdout.setEncoding('utf8');
    controller.stderr.setEncoding('utf8');
    controller.stdout.on('data', (chunk) => { controllerStdout += chunk; });
    controller.stderr.on('data', (chunk) => { controllerStderr += chunk; });
    const controllerExit = await new Promise((resolve, reject) => {
      controller.on('error', reject);
      controller.on('close', (code) => resolve(code));
    });
    assert.equal(controllerExit, 0, controllerStderr);
    const controllerReceipt = JSON.parse(controllerStdout);
    assert.equal(controllerReceipt.registered, true);
    await waitForPath(leaderPidPath);
    ownedLeaderPid = Number(await readFile(leaderPidPath, 'utf8'));
    const ledgerRecords = await Promise.all(
      (await readdir(ledgerDir))
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => JSON.parse(await readFile(path.join(ledgerDir, name), 'utf8'))),
    );
    const ownedRecord = ledgerRecords.find((record) => record.leaderPid === ownedLeaderPid);
    assert.ok(ownedRecord, 'defaultCommandRunner did not persist the provider process tree');
    ownedLaunchGeneration = ownedRecord.launchGeneration;
    await waitForPath(readyPath);
    const surviving = await new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let response = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { response += chunk; });
      socket.on('error', reject);
      socket.on('close', () => resolve(response.trim()));
    });
    assert.equal(surviving, 'alive');

    unrelated = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      [
        "import { writeFileSync } from 'node:fs';",
        'writeFileSync(process.env.READY, String(process.pid));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    ], {
      cwd: ROOT,
      env: {
        ...process.env,
        READY: unrelatedReady,
      },
      stdio: 'ignore',
    });
    await waitForPath(unrelatedReady);
    const unrelatedStartToken = await processStartToken(unrelated.pid);
    await writeFile(path.join(ledgerDir, 'reused.json'), `${JSON.stringify({
      version: 1,
      protocol: 'relay-process-tree-v1',
      rootIdentity: await realpath(root),
      controllerGeneration: 'controller-generation-old',
      launchGeneration: 'tree-generation-reused',
      leaderPid: unrelated.pid,
      leaderStartToken: 'relay-process-start-v1:darwin:reused-pid',
      processGroupId: unrelated.pid,
      platform: process.platform,
      transport: 'synthetic',
    })}\n`, { mode: 0o600 });
    await writeFile(path.join(ledgerDir, 'dead.json'), `${JSON.stringify({
      version: 1,
      protocol: 'relay-process-tree-v1',
      rootIdentity: await realpath(root),
      controllerGeneration: 'controller-generation-old',
      launchGeneration: 'tree-generation-dead',
      leaderPid: 2_147_483_646,
      leaderStartToken: 'relay-process-start-v1:darwin:already-dead',
      processGroupId: 2_147_483_646,
      platform: process.platform,
      transport: 'synthetic',
    })}\n`, { mode: 0o600 });
    await writeFile(path.join(ledgerDir, 'unknown.json'), `${JSON.stringify({
      version: 1,
      protocol: 'relay-process-tree-v1',
      rootIdentity: await realpath(root),
      controllerGeneration: 'controller-generation-old',
      launchGeneration: 'tree-generation-unknown',
      leaderPid: unrelated.pid,
      leaderStartToken: null,
      processGroupId: unrelated.pid,
      platform: process.platform,
      transport: 'synthetic',
    })}\n`, { mode: 0o600 });

    result = await recoverOwnedProcessTrees({
      ledgerDir,
      rootIdentity: await realpath(root),
      controllerGeneration: 'controller-generation-new',
      terminationGraceMs: 100,
    });
    assert.equal(result.reclaimed.includes(ownedLaunchGeneration), true);
    assert.equal(
      result.results.find((item) => item.launchGeneration === 'tree-generation-reused')?.state,
      'reused',
    );
    assert.equal(
      result.results.find((item) => item.launchGeneration === 'tree-generation-dead')?.state,
      'dead',
    );
    assert.equal(
      result.results.find((item) => item.launchGeneration === 'tree-generation-unknown')?.state,
      'unconfirmable',
    );
    assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
    assert.equal(
      await new Promise((resolve) => {
        const socket = net.createConnection(socketPath);
        socket.on('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.on('error', (error) => resolve(error?.code !== 'ECONNREFUSED'));
      }),
      false,
    );
    assert.ok(ownedLeaderPid > 0);
    assert.match(unrelatedStartToken, /^relay-process-start-v1:/);

    {
      const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-live-tree-'));
      const liveLedger = await mkdtemp(path.join(os.tmpdir(), 'relay-live-ledger-'));
      const scriptPath = path.join(fixtureRoot, 'leader.mjs');
      const leaderPids = [];
      const environmentKeys = [
        'RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR',
        'RELAY_COLLAB_PROCESS_TREE_ROOT',
        'RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION',
      ];
      const previousEnvironment = new Map(
        environmentKeys.map((key) => [key, process.env[key]]),
      );
      await writeFile(scriptPath, [
        "import { spawn } from 'node:child_process';",
        'const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {',
        '  stdio: "ignore",',
        '});',
        'descendant.unref();',
        'console.log(JSON.stringify({ type: "result", result: "done" }));',
        'console.log(JSON.stringify({ type: "turn.completed" }));',
      ].join('\n'));
      process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR = liveLedger;
      process.env.RELAY_COLLAB_PROCESS_TREE_ROOT = await realpath(fixtureRoot);
      process.env.RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION = 'live-tree-controller';
      try {
        const direct = await defaultCommandRunner({
          binary: process.execPath,
          args: [scriptPath],
          cwd: fixtureRoot,
          env: process.env,
          input: null,
          signal: null,
        });
        leaderPids.push(direct.termination.processTree.leaderPid);
        assert.equal(direct.termination.exited, false);
        assert.equal(direct.termination.effect, 'effect_unknown');

        const adapter = createCliAdapter({
          runCommand: defaultCommandRunner,
          adapterId: 'synthetic',
          binary: process.execPath,
          version: 'fixture-1',
          profile: {
            status: 'ready',
            verified: true,
            models: ['fixture-model'],
            supportsEffort: true,
            efforts: ['low'],
          },
          evidenceRef: 'fixture://live-descendant',
          requiresExecutionFence: false,
          buildStartArgs() {
            return [scriptPath];
          },
        });
        const opened = await adapter.openSession({
          cwd: fixtureRoot,
          participantId: 'participant-1',
          role: 'backend',
          model: 'fixture-model',
          effort: 'low',
          writeScope: ['**'],
        });
        assert.equal(opened.ok, true, opened.message);
        const turn = await adapter.startTurn(opened.session, {
          turnId: 'turn-live-descendant',
          messages: [],
          inputRefs: [],
        });
        leaderPids.push(turn.turn.processEvidence.processTree.leaderPid);
        assert.equal(turn.status, 'effect_unknown');
        assert.equal(turn.turn.processEvidence.exited, false);
        assert.equal(turn.turn.processEvidence.effect, 'effect_unknown');

        const records = await readdir(liveLedger);
        assert.equal(records.filter((name) => name.endsWith('.json')).length, 2);
        for (const leaderPid of leaderPids) {
          assert.doesNotThrow(() => process.kill(-leaderPid, 0));
        }
      } finally {
        for (const leaderPid of leaderPids) {
          try { process.kill(-leaderPid, 'SIGKILL'); } catch { /* already exited */ }
        }
        for (const [key, value] of previousEnvironment) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await rm(liveLedger, { recursive: true, force: true });
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    }
  } finally {
    if (unrelated && unrelated.exitCode == null) unrelated.kill('SIGKILL');
    if (ownedLeaderPid) {
      try { process.kill(-ownedLeaderPid, 'SIGKILL'); } catch { /* already reclaimed */ }
    }
    if (socketPath) await rm(socketPath, { force: true });
    await rm(readyPath, { force: true });
    await rm(leaderPidPath, { force: true });
    await rm(unrelatedReady, { force: true });
    await rm(ledgerDir, { recursive: true, force: true });
    if (transportDir) await rm(transportDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('coordinator_waits_for_a_live_owner_to_publish_the_endpoint', async () => {
  const root = await makeRoot();
  const { ensureCoordinator, stopCoordinatorDaemon } = await load(COORDINATOR_MODULE);
  let restoreEndpoint = null;
  try {
    const endpoint = await ensureCoordinator(root, { timeoutMs: 5_000 });
    const heldPath = `${endpoint.infoPath}.held`;
    await rename(endpoint.infoPath, heldPath);
    restoreEndpoint = (async () => {
      await sleep(250);
      await rename(heldPath, endpoint.infoPath);
    })();

    const observed = await ensureCoordinator(root, { timeoutMs: 5_000 });
    assert.equal(observed.ownerPid, endpoint.ownerPid);
    assert.equal(observed.generation, endpoint.generation);
  } finally {
    await restoreEndpoint;
    await stopCoordinatorDaemon(root, { timeoutMs: 2_000 }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('retry_returns_original_receipt_after_durable_boundary', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-idempotent', {
      run: {
        runId: 'run-idempotent',
        controlRoot: await realpath(root),
        planRevision: 0,
        initiatorId: 'initiator-1',
      },
      counter: 0,
    });

    let receipts = 0;
    const execute = () => store.transact(
      'run-idempotent',
      {
        idempotencyKey: 'receipt-key-1',
        requestDigest: 'request-digest-1',
      },
      (state) => {
        receipts += 1;
        state.counter += 1;
        return {
          state,
          events: [{ type: 'counter_incremented', value: state.counter }],
          receipt: {
            schemaVersion: 1,
            action: 'status',
            status: 'completed',
            code: null,
            requestId: 'request-1',
            details: { counter: state.counter },
          },
        };
      },
    );

    const original = await execute();
    const replayed = await execute();
    assert.deepEqual(replayed, original);
    assert.equal(receipts, 1);
    assert.equal((await store.recover('run-idempotent')).state.counter, 1);

    await assert.rejects(
      store.transact(
        'run-idempotent',
        {
          idempotencyKey: 'receipt-key-1',
          requestDigest: 'different-request',
        },
        () => assert.fail('idempotency conflicts must not execute the mutation'),
      ),
      (error) => error instanceof CollabStoreError
        && error.code === 'idempotency_conflict',
    );

    await assert.rejects(
      store.transact(
        'run-idempotent',
        {
          idempotencyKey: 'receipt-key-ack-lost',
          requestDigest: 'request-digest-ack-lost',
          faultAt: 'afterBoundaryBeforeAck',
        },
        (state) => {
          state.counter += 1;
          return {
            state,
            events: [{ type: 'ack_lost_mutation' }],
            receipt: {
              schemaVersion: 1,
              action: 'send',
              status: 'accepted',
              code: null,
              requestId: 'request-ack-lost',
              details: { counter: state.counter },
            },
          };
        },
      ),
      (error) => error instanceof CollabStoreError
        && error.code === 'ack_delivery_failed'
        && error.boundaryCommitted === true,
    );

    const replayAfterAckLoss = await store.transact(
      'run-idempotent',
      {
        idempotencyKey: 'receipt-key-ack-lost',
        requestDigest: 'request-digest-ack-lost',
      },
      () => assert.fail('a boundary-committed receipt must replay without rerunning'),
    );
    assert.equal(replayAfterAckLoss.status, 'accepted');
    assert.equal(replayAfterAckLoss.requestId, 'request-ack-lost');
    assert.equal((await store.recover('run-idempotent')).state.counter, 2);

    const boundary = await store.readBoundary('run-idempotent');
    const ledger = path.join(await store.runDir('run-idempotent'), 'ledger.log');
    assert.equal(boundary.offset, (await stat(ledger)).size);
    assert.match(boundary.headDigest, /^sha256:[a-f0-9]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects_truncated_committed_history_and_ignores_only_uncommitted_tail', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-recovery', {
      run: {
        runId: 'run-recovery',
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      value: 0,
    });

    const appendValue = (idempotencyKey, faultAt = null) =>
      store.transact(
        'run-recovery',
        {
          idempotencyKey,
          requestDigest: `digest:${idempotencyKey}`,
          ...(faultAt ? { faultAt } : {}),
        },
        (state) => {
          state.value += 1;
          return {
            state,
            events: [{ type: 'value_set', value: state.value }],
            receipt: {
              schemaVersion: 1,
              action: 'status',
              status: 'completed',
              code: null,
              requestId: idempotencyKey,
              details: { value: state.value },
            },
          };
        },
      );

    await appendValue('committed-1');
    await appendValue('committed-2');
    const beforeFault = await store.readBoundary('run-recovery');

    await assert.rejects(
      appendValue('tail-write', 'afterLedgerSync'),
      (error) => error instanceof CollabStoreError
        && error.code === 'boundary_publish_failed'
        && error.boundaryCommitted === false,
    );

    const inspected = await store.recover('run-recovery');
    assert.equal(inspected.state.value, 2);
    assert.ok(inspected.uncommittedTailBytes > 0);
    const cleaned = await store.recover('run-recovery', { truncateUncommitted: true });
    assert.equal(cleaned.uncommittedTailBytes, 0);
    assert.equal((await stat(path.join(await store.runDir('run-recovery'), 'ledger.log'))).size, beforeFault.offset);

    await assert.rejects(
      appendValue('write-before-boundary', 'afterAppendBeforeSync'),
      (error) => error instanceof CollabStoreError
        && error.code === 'ledger_sync_failed',
    );
    const afterWriteFault = await store.recover('run-recovery', { truncateUncommitted: true });
    assert.equal(afterWriteFault.state.value, 2);

    const ledger = path.join(await store.runDir('run-recovery'), 'ledger.log');
    const committedBoundary = await store.readBoundary('run-recovery');
    await truncate(ledger, committedBoundary.offset - 3);
    await assert.rejects(
      store.recover('run-recovery'),
      (error) => error instanceof CollabStoreError
        && error.code === 'committed_history_corrupt',
    );
    await assert.rejects(
      appendValue('must-not-write'),
      (error) => error instanceof CollabStoreError
        && error.code === 'store_halted',
    );
    const rawLedger = await readFile(ledger, 'utf8');
    assert.match(rawLedger, /"seq":\d+/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('initialize_refuses_missing_or_empty_committed_ledgers', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });

    for (const mode of ['missing', 'empty']) {
      const runId = `run-committed-${mode}`;
      const initialState = {
        run: {
          runId,
          controlRoot: await realpath(root),
          planRevision: 0,
        },
        marker: mode,
      };
      await store.initializeRun(runId, initialState);

      const runDir = await store.runDir(runId);
      const ledger = path.join(runDir, 'ledger.log');
      if (mode === 'missing') await rm(ledger);
      else await truncate(ledger, 0);

      await assert.rejects(
        store.initializeRun(runId, {
          run: {
            runId,
            controlRoot: await realpath(root),
            planRevision: 0,
          },
          marker: `replacement-${mode}`,
        }),
        (error) => error instanceof CollabStoreError
          && error.code === 'committed_history_corrupt',
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('initialize_fails_closed_when_committed_ledger_read_fails_after_stat', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-committed-read-failure';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        planRevision: 0,
      },
    });
    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    await rm(ledger);
    await mkdir(ledger);

    await assert.rejects(
      store.initializeRun(runId, {
        run: {
          runId,
          controlRoot: await realpath(root),
          planRevision: 0,
        },
        marker: 'must-not-replace',
      }),
      (error) => error instanceof CollabStoreError
        && error.code === 'committed_history_corrupt',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init_restores_valid_single_init_boundary_without_truncating', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-init-boundary-crash';
    const state = {
      run: {
        runId,
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      marker: 'retry-after-crash',
    };

    await store.initializeRun(runId, state);
    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    const boundary = path.join(runDir, 'boundary.json');
    assert.ok((await stat(ledger)).size > 0);
    const committedBytes = await readFile(ledger, 'utf8');

    await rm(boundary);
    await store.initializeRun(runId, state);
    assert.equal(await readFile(ledger, 'utf8'), committedBytes);
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.marker, state.marker);
    assert.equal((await store.readBoundary(runId)).offset, Buffer.byteLength(committedBytes));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init_rejects_multirecord_ledger_when_boundary_is_lost', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-first-init-crash';
    const state = {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    };
    await store.initializeRun(runId, state);
    await store.transact(runId, {}, (current) => ({
      state: { ...current, value: 1 },
      events: [{ type: 'value_set', value: 1 }],
    }));
    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    const committedBytes = await readFile(ledger, 'utf8');
    await rm(path.join(runDir, 'boundary.json'));
    await assert.rejects(
      store.initializeRun(runId, state),
      (error) => error instanceof CollabStoreError
        && error.code === 'committed_history_corrupt',
    );
    assert.equal(await readFile(ledger, 'utf8'), committedBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init_rejects_a_symlink_ledger_without_truncating_its_target', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-symlink-ledger';
    const runDir = await store.runDir(runId);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const external = path.join(root, 'external-target.txt');
    const original = 'must-not-be-truncated\n';
    await writeFile(external, original, 'utf8');
    await symlink(external, path.join(runDir, 'ledger.log'));
    await assert.rejects(
      store.initializeRun(runId, {
        run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      }),
      (error) => error instanceof CollabStoreError
        && error.code === 'committed_history_corrupt',
    );
    assert.equal(await readFile(external, 'utf8'), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('init_refuses_an_empty_ledger_linked_to_another_file', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-linked-ledger-init';
    const runDir = await store.runDir(runId);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const target = path.join(root, 'unrelated-file');
    await writeFile(target, '', { mode: 0o600 });
    await link(target, path.join(runDir, 'ledger.log'));

    await assert.rejects(
      store.initializeRun(runId, { value: 1 }),
      (error) => error instanceof CollabStoreError && error.code === 'committed_history_corrupt',
    );
    assert.equal(await readFile(target, 'utf8'), '');
    await assert.rejects(stat(path.join(runDir, 'boundary.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unverifiable_legacy_lock_is_preserved_after_aging', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-stale-lock', {
      run: {
        runId: 'run-stale-lock',
        controlRoot: await realpath(root),
      },
      value: 0,
    });
    const lockPath = path.join(root, '.relay', 'collab', '.locks', 'run-stale-lock.lock');
    await writeFile(lockPath, '', { mode: 0o600 });
    let completed = false;
    const pending = store.transact('run-stale-lock', {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'recovered_after_stale_lock' }],
      };
    }).then(
      (value) => {
        completed = true;
        return value;
      },
      (error) => {
        completed = true;
        throw error;
      },
    );
    pending.catch(() => {});
    await sleep(150);
    assert.equal(
      completed,
      false,
      'a fresh empty lock must retain its lease instead of being treated as abandoned',
    );
    assert.equal((await stat(lockPath)).size, 0);

    const staleAt = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(lockPath, staleAt, staleAt);

    await assert.rejects(pending, { code: 'run_recovery_incomplete' });
    assert.equal(await readFile(lockPath, 'utf8'), '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock_owner_publication_is_complete_and_rejects_nonregular_inputs', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-atomic-owner-publication';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      value: 0,
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const stalePid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const targetPath = path.join(root, '.relay', 'legacy-owner-target.json');
    const legacyOwner = {
      pid: stalePid,
      acquiredAt: '2026-12-10T00:00:00.000Z',
      runId,
    };
    await writeFile(targetPath, `${JSON.stringify(legacyOwner)}\n`, { mode: 0o600 });
    await symlink(targetPath, lockPath, 'file');

    await assert.rejects(
      store.transact(runId, {}, (state) => {
        state.value = 1;
        return { state };
      }),
      (error) => error instanceof CollabStoreError
        && error.code === 'run_lock_unsafe',
    );
    assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
    assert.equal(
      await readFile(targetPath, 'utf8'),
      `${JSON.stringify(legacyOwner)}\n`,
    );

    await rm(lockPath);
    const updated = await store.transact(runId, {}, async (state) => {
      const ownerInfo = await lstat(lockPath);
      assert.equal(ownerInfo.isFile(), true);
      const owner = JSON.parse(await readFile(lockPath, 'utf8'));
      assert.equal(owner.version, 2);
      assert.equal(owner.pid, process.pid);
      assert.equal(owner.startToken, await processStartToken());
      assert.equal(owner.startTokenVersion, 1);
      assert.equal(owner.runId, runId);
      assert.match(owner.token, /^[a-f0-9-]{36}$/);
      assert.equal(owner.generation, owner.token);
      assert.deepEqual(
        (await readdir(lockDir)).filter((name) => name.endsWith('.tmp')),
        [],
      );
      state.value = 2;
      return {
        state,
        events: [{ type: 'atomic_owner_published', value: state.value }],
      };
    });
    assert.equal(updated.value, 2);
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('run_lock_hardlink_capability_failure_blocks_before_transaction_effect', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-hardlink-capability-fault';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      value: 0,
    });

    const canonicalRoot = await realpath(root);
    const runDir = await store.runDir(runId);
    const lockDir = path.join(canonicalRoot, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const ledgerPath = path.join(runDir, 'ledger.log');
    const boundaryPath = path.join(runDir, 'boundary.json');
    const ledgerBefore = await readFile(ledgerPath, 'utf8');
    const boundaryBefore = await readFile(boundaryPath, 'utf8');

    const preloadPath = path.join(root, 'inject-hardlink-capability-failure.cjs');
    await writeFile(preloadPath, `
      const fsPromises = require('node:fs/promises');
      const { syncBuiltinESMExports } = require('node:module');
      const originalLink = fsPromises.link.bind(fsPromises);
      fsPromises.link = async function injectedLinkFailure(source, target) {
        if (String(target).endsWith(\`${'${process.env.RELAY_HARDLINK_RUN_ID}'}.lock\`)) {
          const error = new Error('synthetic filesystem rejects hard links');
          error.code = 'ENOTSUP';
          error.syscall = 'link';
          throw error;
        }
        return originalLink(source, target);
      };
      syncBuiltinESMExports();
    `, 'utf8');

    const child = await runChild(process.execPath, [
      '--require',
      preloadPath,
      '--input-type=module',
      '-e',
      `
        const { CollabStore } = await import(process.env.RELAY_HARDLINK_STORE_URL);
        const store = new CollabStore({ controlRoot: process.env.RELAY_HARDLINK_ROOT });
        const outcome = { ok: false, updaterEntered: false };
        try {
          await store.transact(process.env.RELAY_HARDLINK_RUN_ID, {}, (state) => {
            outcome.updaterEntered = true;
            state.value = 1;
            return { state };
          });
          outcome.ok = true;
        } catch (error) {
          outcome.error = {
            name: error?.name || null,
            code: error?.code || null,
            message: error?.message || String(error),
            capability: error?.capability || null,
            directory: error?.directory || null,
            target: error?.target || null,
            errorCode: error?.errorCode || null,
          };
        }
        process.stdout.write(JSON.stringify(outcome));
      `,
    ], {
      env: {
        RELAY_HARDLINK_ROOT: root,
        RELAY_HARDLINK_RUN_ID: runId,
        RELAY_HARDLINK_STORE_URL: pathToFileURL(STORE_MODULE).href,
      },
    });

    assert.equal(child.code, 0, child.stderr);
    const outcome = JSON.parse(child.stdout);
    assert.equal(outcome.ok, false, JSON.stringify(outcome));
    assert.equal(outcome.updaterEntered, false);
    assert.equal(outcome.error?.name, 'CollabStoreError');
    assert.equal(outcome.error?.code, 'run_lock_publish_capability_unavailable');
    assert.equal(outcome.error?.capability, 'same_directory_hard_link');
    assert.equal(outcome.error?.errorCode, 'ENOTSUP');
    assert.match(outcome.error?.message || '', /atomic hard-link publication/i);
    assert.match(outcome.error?.message || '', /ENOTSUP/);
    assert.doesNotMatch(
      JSON.stringify(outcome.error),
      new RegExp(canonicalRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
    assert.deepEqual(
      (await readdir(lockDir)).filter((name) => name.endsWith('.tmp')),
      [],
    );
    assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore);
    assert.equal(await readFile(boundaryPath, 'utf8'), boundaryBefore);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unverifiable_reclaimer_identity_is_preserved_and_fails_closed', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-interrupted-reclaimer';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      value: 0,
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const stalePid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const reclaimPath = path.join(lockDir, `${runId}.reclaim`);
    const legacyLock = {
      pid: stalePid,
      startToken: 'exited-owner-generation',
      acquiredAt: '2026-12-10T00:00:00.000Z',
      runId,
    };
    const abandonedRecovery = {
      version: 2,
      pid: stalePid,
      acquiredAt: '2026-12-10T00:00:01.000Z',
      runId,
      token: 'abandoned-reclaimer',
    };
    await writeFile(lockPath, `${JSON.stringify(legacyLock)}\n`, { mode: 0o600 });
    await writeFile(reclaimPath, `${JSON.stringify(abandonedRecovery)}\n`, { mode: 0o600 });
    await assert.rejects(
      store.transact(runId, {}, () => ({ state: { value: 1 } })),
      (error) => error instanceof CollabStoreError && error.code === 'run_recovery_incomplete',
    );
    assert.deepEqual(JSON.parse(await readFile(reclaimPath, 'utf8')), abandonedRecovery);
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), legacyLock);

    // After inspection and explicit cleanup, the dead run owner is reclaimable.
    await rm(reclaimPath);
    const updated = await store.transact(runId, {}, (state) => {
      state.value = 2;
      return {
        state,
        events: [{ type: 'legacy_stale_lock_reclaimed', value: state.value }],
      };
    });
    assert.equal(updated.value, 2);
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dead_reclaimer_with_reused_pid_is_recovered_by_start_identity', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-reused-reclaimer-pid';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const stalePid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const reclaimPath = path.join(lockDir, `${runId}.reclaim`);
    await writeFile(lockPath, `${JSON.stringify({
      version: 2,
      pid: stalePid,
      startToken: 'exited-owner-generation',
      acquiredAt: '2026-12-10T00:00:00.000Z',
      runId,
      token: 'exited-owner-token',
      generation: 'exited-owner-generation-id',
    })}\n`, { mode: 0o600 });
    await writeFile(reclaimPath, `${JSON.stringify({
      version: 2,
      pid: process.pid,
      startToken: 'crashed-reclaimer-generation',
      startTokenVersion: 1,
      acquiredAt: '2026-12-10T00:00:01.000Z',
      runId,
      generation: 'crashed-reclaimer-generation-id',
      token: 'crashed-reclaimer-generation-id',
    })}\n`, { mode: 0o600 });

    const updated = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'reused_reclaimer_pid_recovered' }],
      };
    });

    assert.equal(updated.value, 1);
    await assert.rejects(stat(reclaimPath), (error) => error?.code === 'ENOENT');
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dead_interrupted_reclaimer_cleanup_marker_is_recovered', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-interrupted-reclaimer-cleanup';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const reclaimPath = path.join(lockDir, `${runId}.reclaim`);
    const staleOwner = {
      version: 2,
      pid: deadPid,
      startToken: 'dead-run-owner-generation',
      startTokenVersion: 1,
      acquiredAt: '2026-12-10T00:00:00.000Z',
      runId,
      token: 'dead-run-owner-token',
      generation: 'dead-run-owner-generation',
    };
    const interruptedReclaimer = {
      version: 2,
      pid: deadPid,
      startToken: 'dead-reclaimer-generation',
      startTokenVersion: 1,
      acquiredAt: '2026-12-10T00:00:01.000Z',
      runId,
      token: 'dead-reclaimer-generation',
      generation: 'dead-reclaimer-generation',
    };
    await writeFile(lockPath, `${JSON.stringify(staleOwner)}\n`, { mode: 0o600 });
    await writeFile(reclaimPath, `${JSON.stringify(interruptedReclaimer)}\n`, { mode: 0o600 });
    const reclaimInfo = await lstat(reclaimPath);
    const markerIdentity = createHash('sha256')
      .update(`${reclaimInfo.dev}\0${reclaimInfo.ino}\0${collabStoreInternals.canonicalJson(interruptedReclaimer)}`)
      .digest('hex')
      .slice(0, 24);
    const cleanupPath = `${reclaimPath}.cleanup-${markerIdentity}`;
    await writeFile(cleanupPath, `${JSON.stringify({
      ...interruptedReclaimer,
      acquiredAt: '2026-12-10T00:00:02.000Z',
      token: 'interrupted-cleanup-generation',
      generation: 'interrupted-cleanup-generation',
    })}\n`, { mode: 0o600 });

    const updated = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'interrupted_cleanup_recovered' }],
      };
    });

    assert.equal(updated.value, 1);
    await assert.rejects(stat(reclaimPath), (error) => error?.code === 'ENOENT');
    await assert.rejects(stat(cleanupPath), (error) => error?.code === 'ENOENT');
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
    assert.deepEqual(
      (await readdir(lockDir)).filter((name) => name.includes('.cleanup-')),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reclaimer_release_preserves_a_same_token_replacement', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    const initialStore = new CollabStore({ controlRoot: root });
    const runId = 'run-reclaimer-release-cas';
    await initialStore.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const reclaimPath = path.join(lockDir, `${runId}.reclaim`);
    const staleOwner = {
      version: 2,
      pid: deadPid,
      startToken: 'dead-owner-for-release-cas',
      startTokenVersion: 1,
      acquiredAt: '2026-12-10T00:00:00.000Z',
      runId,
      token: 'dead-owner-token',
      generation: 'dead-owner-generation',
    };
    const interruptedReclaimer = {
      version: 2,
      pid: deadPid,
      startToken: 'dead-reclaimer-for-release-cas',
      startTokenVersion: 1,
      acquiredAt: '2026-12-10T00:00:01.000Z',
      runId,
      token: 'dead-reclaimer-generation',
      generation: 'dead-reclaimer-generation',
    };
    await writeFile(lockPath, `${JSON.stringify(staleOwner)}\n`, { mode: 0o600 });
    await writeFile(reclaimPath, `${JSON.stringify(interruptedReclaimer)}\n`, { mode: 0o600 });
    const reclaimInfo = await lstat(reclaimPath);
    const markerIdentity = createHash('sha256')
      .update(`${reclaimInfo.dev}\0${reclaimInfo.ino}\0${collabStoreInternals.canonicalJson(interruptedReclaimer)}`)
      .digest('hex')
      .slice(0, 24);
    const cleanupPath = `${reclaimPath}.cleanup-${markerIdentity}`;
    const cleanupRecord = {
      ...interruptedReclaimer,
      acquiredAt: '2026-12-10T00:00:02.000Z',
      token: 'interrupted-cleanup-generation',
      generation: 'interrupted-cleanup-generation',
    };
    await writeFile(cleanupPath, `${JSON.stringify(cleanupRecord)}\n`, { mode: 0o600 });

    let ownerReplacementPath = null;
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        async afterInterruptedReclaimerAcquire({ cleanupPath: acquiredPath }) {
          ownerReplacementPath = `${acquiredPath}.owner`;
          await rename(acquiredPath, ownerReplacementPath);
          await writeFile(acquiredPath, `${JSON.stringify(cleanupRecord, null, 2)}\n`, {
            mode: 0o600,
          });
        },
      },
    });
    const result = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    assert.equal(
      result.error?.code,
      'run_reclaimer_release_conflict',
      String(result.error?.stack || result.value?.value || ''),
    );
    assert.deepEqual(
      JSON.parse(await readFile(cleanupPath, 'utf8')),
      cleanupRecord,
    );
    const ownerRecord = JSON.parse(await readFile(ownerReplacementPath, 'utf8'));
    assert.equal(ownerRecord.runId, runId);
    assert.equal(ownerRecord.token, ownerRecord.generation);
    assert.equal((await lstat(cleanupPath)).ino === (await lstat(ownerReplacementPath)).ino, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('aged_lock_does_not_evict_live_owner_with_matching_start_identity', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-pid-reuse';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    await writeFile(lockPath, `${JSON.stringify({
      pid: process.pid,
      startToken: await processStartToken(),
      startTokenVersion: 1,
      acquiredAt: '2020-01-01T00:00:00.000Z',
      runId,
      token: 'reused-pid-owner',
    })}\n`, { mode: 0o600 });
    const staleAt = new Date('2020-01-01T00:00:00.000Z');
    await utimes(lockPath, staleAt, staleAt);
    await assert.rejects(
      store.transact(runId, {}, () => ({ state: { value: 1 } })),
      { code: 'run_busy' },
    );
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'reused-pid-owner');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('live_owner_keeps_lock_across_competing_process_timezone_and_locale', {
  timeout: 20_000,
  skip: !supportsProcessStartIdentity || process.platform === 'darwin',
}, async () => {
  const root = await makeRoot();
  const fixtureDir = path.join(root, '.relay', 'cross-environment-owner');
  let owner = null;
  let releasePath = null;
  const savedEnvironment = {
    TZ: process.env.TZ,
    LC_ALL: process.env.LC_ALL,
    LANG: process.env.LANG,
  };
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-cross-environment-owner';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      writers: [],
    });
    await mkdir(fixtureDir, { recursive: true });
    const readyPath = path.join(fixtureDir, 'owner-ready');
    releasePath = path.join(fixtureDir, 'owner-release');
    const ownerDonePath = path.join(fixtureDir, 'owner-callback-done');
    owner = runManagedChild(process.execPath, [
      '--input-type=module',
      '-e',
      `
        const { access, writeFile } = await import('node:fs/promises');
        const { CollabStore } = await import(process.env.RELAY_OWNER_STORE_URL);
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const exists = (target) => access(target).then(() => true, () => false);
        const store = new CollabStore({ controlRoot: process.env.RELAY_OWNER_ROOT });
        await store.transact(process.env.RELAY_OWNER_RUN_ID, {}, async (state) => {
          await writeFile(process.env.RELAY_OWNER_READY, \`\${process.pid}\\n\`, { mode: 0o600 });
          while (!(await exists(process.env.RELAY_OWNER_RELEASE))) await sleep(5);
          state.writers = [...(state.writers || []), 'owner'];
          await writeFile(process.env.RELAY_OWNER_DONE, 'done\\n', { mode: 0o600 });
          return {
            state,
            events: [{ type: 'cross_environment_owner_committed' }],
          };
        });
        process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }));
      `,
    ], {
      env: {
        RELAY_OWNER_ROOT: root,
        RELAY_OWNER_RUN_ID: runId,
        RELAY_OWNER_STORE_URL: pathToFileURL(STORE_MODULE).href,
        RELAY_OWNER_READY: readyPath,
        RELAY_OWNER_RELEASE: releasePath,
        RELAY_OWNER_DONE: ownerDonePath,
        TZ: 'Pacific/Honolulu',
        LC_ALL: 'C',
        LANG: 'C',
      },
    });
    await Promise.race([
      waitForPath(readyPath),
      owner.result.then(({ code, stderr }) => {
        assert.fail(`owner exited before acquiring the lock (${code}): ${stderr}`);
      }),
    ]);

    process.env.TZ = 'Asia/Tokyo';
    process.env.LC_ALL = 'en_US.UTF-8';
    process.env.LANG = 'en_US.UTF-8';
    let entrantRanBeforeOwnerRelease = false;
    const entrant = store.transact(runId, {}, async (state) => {
      entrantRanBeforeOwnerRelease = await stat(ownerDonePath).then(() => false, () => true);
      state.writers = [...(state.writers || []), 'entrant'];
      return {
        state,
        events: [{ type: 'cross_environment_entrant_committed' }],
      };
    });
    const ownerReleaseDeadline = Date.now() + 1_500;
    while (!entrantRanBeforeOwnerRelease && Date.now() < ownerReleaseDeadline) {
      await sleep(10);
    }
    await writeFile(releasePath, 'release\n', { mode: 0o600 });

    const [entrantResult, ownerResult] = await Promise.all([entrant, owner.result]);
    assert.equal(
      entrantRanBeforeOwnerRelease,
      false,
      'a competing process reclaimed a live lock after the timestamp changed with TZ and locale',
    );
    assert.equal(ownerResult.code, 0, ownerResult.stderr);
    assert.equal(JSON.parse(ownerResult.stdout).ok, true, ownerResult.stdout);
    assert.deepEqual(entrantResult.writers, ['owner', 'entrant']);
  } finally {
    for (const [name, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (releasePath) await writeFile(releasePath, 'release\n', { mode: 0o600 }).catch(() => {});
    if (owner?.child.exitCode == null) owner.child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  }
});

test('live_legacy_owner_identity_is_preserved_fail_closed', {
  skip: !supportsProcessStartIdentity,
}, async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-live-legacy-owner';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });

    const ownerEntered = deferred();
    const releaseOwner = deferred();
    const ownerTransaction = store.transact(runId, {}, async (state) => {
      ownerEntered.resolve();
      await releaseOwner.promise;
      state.value = 1;
      return { state };
    });
    await ownerEntered.promise;

    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    const legacyOwner = JSON.parse(await readFile(lockPath, 'utf8'));
    delete legacyOwner.startTokenVersion;
    legacyOwner.startToken = 'legacy-path-ps-timestamp';
    const legacyRecord = `${JSON.stringify(legacyOwner)}\n`;
    await writeFile(lockPath, legacyRecord, { mode: 0o600 });

    const contender = new CollabStore({ controlRoot: root });
    await assert.rejects(
      contender.transact(runId, {}, (state) => {
        state.value = 2;
        return { state };
      }),
      { code: 'run_recovery_incomplete' },
    );
    assert.equal(await readFile(lockPath, 'utf8'), legacyRecord);

    releaseOwner.resolve();
    await assert.rejects(ownerTransaction, { code: 'run_lock_lost' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('darwin_second_precision_owner_identity_fails_closed', {
  skip: process.platform !== 'darwin',
}, async () => {
  const root = await makeRoot();
  let child = null;
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-darwin-weak-start-token';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    await sleep(50);
    const startToken = await processStartToken(child.pid);
    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const owner = {
      version: 2,
      pid: child.pid,
      startToken,
      startTokenVersion: 1,
      acquiredAt: new Date().toISOString(),
      runId,
      token: 'darwin-weak-owner-generation',
      generation: 'darwin-weak-owner-generation',
    };
    await writeFile(lockPath, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
    await assert.rejects(
      store.transact(runId, {}, (state) => {
        state.value = 1;
        return { state };
      }),
      (error) => error?.code === 'run_recovery_incomplete',
    );
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), owner);
  } finally {
    if (child && child.exitCode == null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('local_process_start_identity_is_cached_across_locks', async () => {
  const root = await makeRoot();
  try {
    const preloadPath = path.join(root, 'identity-read-counter.cjs');
    await writeFile(preloadPath, `
      const childProcess = require('node:child_process');
      const fsPromises = require('node:fs/promises');
      const { syncBuiltinESMExports } = require('node:module');
      const originalSpawn = childProcess.spawn;
      const originalReadFile = fsPromises.readFile;
      globalThis.__relayIdentityReadCount = 0;
      childProcess.spawn = function countedSpawn(command, ...args) {
        if (command === '/bin/ps') globalThis.__relayIdentityReadCount += 1;
        return originalSpawn.call(this, command, ...args);
      };
      fsPromises.readFile = function countedReadFile(target, ...args) {
        if (/^\\/proc\\/\\d+\\/stat$/.test(String(target))) {
          globalThis.__relayIdentityReadCount += 1;
        }
        return originalReadFile.call(this, target, ...args);
      };
      syncBuiltinESMExports();
    `, 'utf8');
    const child = await runChild(process.execPath, [
      '--require',
      preloadPath,
      '--input-type=module',
      '-e',
      `
        const { CollabStore } = await import(process.env.RELAY_IDENTITY_STORE_URL);
        const store = new CollabStore({ controlRoot: process.env.RELAY_IDENTITY_ROOT });
        const runId = 'run-cached-local-process-identity';
        try {
          await store.initializeRun(runId, {
            run: { runId, controlRoot: process.env.RELAY_IDENTITY_ROOT, planRevision: 0 },
            value: 0,
          });
          for (let value = 1; value <= 3; value += 1) {
            await store.transact(runId, {}, (state) => {
              state.value = value;
              return { state };
            });
          }
          process.stdout.write(JSON.stringify({
            ok: true,
            identityReads: globalThis.__relayIdentityReadCount,
          }));
        } catch (error) {
          process.stdout.write(JSON.stringify({
            ok: false,
            code: error?.code || null,
            identityReads: globalThis.__relayIdentityReadCount,
          }));
        }
      `,
    ], {
      env: {
        RELAY_IDENTITY_ROOT: root,
        RELAY_IDENTITY_STORE_URL: pathToFileURL(STORE_MODULE).href,
      },
    });
    assert.equal(child.code, 0, child.stderr);
    assert.deepEqual(
      JSON.parse(child.stdout),
      supportsProcessStartIdentity
        ? { ok: true, identityReads: 1 }
        : { ok: false, code: 'run_lock_identity_unavailable', identityReads: 0 },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('store_process_start_probe_failure_is_collab_store_error', async () => {
  const root = await makeRoot();
  const systemRoot = await makeFakeWindowsPowerShell(
    "printf 'store identity probe unavailable\\n' >&2\nexit 2",
  );
  try {
    const child = await runChild(process.execPath, [
      '--input-type=module',
      '-e',
      `
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const { CollabStore } = await import(process.env.RELAY_STORE_URL);
        const store = new CollabStore({ controlRoot: process.env.RELAY_STORE_ROOT });
        let thrown = null;
        try {
          await store.transact('run-windows-store-identity-contract', {}, (state) => ({
            state,
          }));
        } catch (error) {
          thrown = {
            name: error?.name || null,
            code: error?.code || null,
            message: error?.message || String(error),
          };
        }
        process.stdout.write(JSON.stringify({ thrown }));
      `,
    ], {
      env: {
        RELAY_STORE_ROOT: root,
        RELAY_STORE_URL: pathToFileURL(STORE_MODULE).href,
        SystemRoot: systemRoot,
      },
    });
    assert.equal(child.code, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.thrown?.name, 'CollabStoreError');
    assert.equal(result.thrown?.code, 'run_lock_identity_unavailable');
    assert.match(result.thrown?.message || '', /cannot establish the process start identity/);
  } finally {
    await rm(systemRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('process_start_identity_retries_after_unavailable_probe_and_reuses_success', async () => {
  const { processStartTokenFor } = await load(path.join(
    ROOT,
    'src',
    'engines',
    'collab',
    'platform.mjs',
  ));
  const reads = [];
  const successfulToken = 'relay-process-start-v1:win32:133900000000000000';
  const readToken = async (pid) => {
    reads.push(pid);
    return reads.length === 1 ? undefined : successfulToken;
  };

  const first = await processStartTokenFor(process.pid, { readToken });
  const second = await processStartTokenFor(process.pid, { readToken });
  const third = await processStartTokenFor(process.pid, { readToken });

  assert.equal(first, undefined);
  assert.equal(second, successfulToken);
  assert.equal(third, successfulToken);
  assert.deepEqual(reads, [process.pid, process.pid]);
});

test('process_start_identity_retries_after_rejected_probe_and_reuses_success', async () => {
  const { processStartTokenFor } = await load(path.join(
    ROOT,
    'src',
    'engines',
    'collab',
    'platform.mjs',
  ));
  const reads = [];
  const successfulToken = 'relay-process-start-v1:win32:133900000000000000';
  const readToken = async (pid) => {
    reads.push(pid);
    if (reads.length === 1) {
      throw Object.assign(new Error('synthetic process identity probe timeout'), {
        code: 'run_lock_identity_unavailable',
        details: {
          state: 'timeout',
          timedOut: true,
          exitCode: null,
        },
      });
    }
    return successfulToken;
  };

  await assert.rejects(
    processStartTokenFor(process.pid, { readToken }),
    { code: 'run_lock_identity_unavailable' },
  );
  const second = await processStartTokenFor(process.pid, { readToken });
  const third = await processStartTokenFor(process.pid, { readToken });

  assert.equal(second, successfulToken);
  assert.equal(third, successfulToken);
  assert.deepEqual(reads, [process.pid, process.pid]);
});

test('reused_stale_owner_pid_is_reclaimed_by_process_start_identity', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-reused-owner-pid';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    await writeFile(lockPath, `${JSON.stringify({
      version: 2,
      pid: process.pid,
      startToken: 'different-process-generation',
      startTokenVersion: 1,
      acquiredAt: '2020-01-01T00:00:00.000Z',
      runId,
      token: 'stale-reused-pid-owner',
      generation: 'stale-reused-pid-generation',
    })}\n`, { mode: 0o600 });
    const staleAt = new Date('2020-01-01T00:00:00.000Z');
    await utimes(lockPath, staleAt, staleAt);

    const updated = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'reused_pid_owner_reclaimed' }],
      };
    });

    assert.equal(updated.value, 1);
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('owner_without_process_start_identity_is_preserved_fail_closed', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-unverifiable-stale-owner';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const stalePid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    const original = `${JSON.stringify({
      pid: stalePid,
      acquiredAt: '2026-12-10T00:00:00.000Z',
      runId,
      token: 'unverifiable-stale-owner',
    })}\n`;
    await writeFile(lockPath, original, { mode: 0o600 });
    const staleAt = new Date('2020-01-01T00:00:00.000Z');
    await utimes(lockPath, staleAt, staleAt);

    await assert.rejects(
      store.transact(runId, {}, (state) => {
        state.value = 1;
        return { state };
      }),
      { code: 'run_recovery_incomplete' },
    );
    assert.equal(await readFile(lockPath, 'utf8'), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('late_owner_cannot_append_after_lock_generation_changes', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-late-owner-write';
    const initialized = await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    const entered = deferred();
    const releaseUpdater = deferred();
    const pending = store.transact(runId, {}, async (state) => {
      entered.resolve();
      await releaseUpdater.promise;
      state.value = 1;
      return {
        state,
        events: [{ type: 'late_owner_write' }],
      };
    });

    await entered.promise;
    const replacement = `${JSON.stringify({
      version: 2,
      pid: process.pid,
      startToken: await processStartToken(),
      startTokenVersion: 1,
      acquiredAt: new Date().toISOString(),
      runId,
      token: 'replacement-lock-token',
      generation: 'replacement-lock-generation',
    })}\n`;
    await writeFile(lockPath, replacement, { mode: 0o600 });
    releaseUpdater.resolve();

    await assert.rejects(pending, { code: 'run_lock_lost' });
    assert.equal((await store.readBoundary(runId)).seq, initialized.boundary.seq);
    assert.equal(await readFile(lockPath, 'utf8'), replacement);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('release_failure_preserves_committed_result_and_owner_record', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    let fault = null;
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        nextFault: () => {
          const current = fault;
          fault = null;
          return current;
        },
      },
    });
    const runId = 'run-release-failure';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    fault = 'beforeLockRelease';

    const updated = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'release_failed_after_commit' }],
      };
    });

    assert.equal(updated.value, 1);
    assert.equal((await store.readBoundary(runId)).seq, 3);
    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    const owner = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.equal(owner.runId, runId);
    assert.equal(owner.pid, process.pid);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('run_lock_release_failure_is_recorded_in_the_recovery_receipt', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const runId = 'run-release-diagnostic';
    let injectReleaseFailure = false;
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        afterOwnedPathQuarantine: async ({ label }) => {
          if (
            injectReleaseFailure
            && label === `run lock for ${runId}`
          ) {
            injectReleaseFailure = false;
            const error = new Error('simulated durable lock release verification failure');
            error.code = 'SIMULATED_RELEASE_FAILURE';
            throw error;
          }
        },
      },
    });
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    injectReleaseFailure = true;

    const updated = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return {
        state,
        events: [{ type: 'release_failure_after_commit' }],
      };
    });
    assert.equal(updated.value, 1);

    const recovered = await store.recover(runId);
    assert.equal(recovered.state.value, 1);
    assert.equal(recovered.recoveryDiagnostics.length, 1);
    assert.equal(
      recovered.recoveryDiagnostics[0].code,
      'run_lock_release_failed',
    );
    assert.equal(
      recovered.recoveryDiagnostics[0].causeCode,
      'SIMULATED_RELEASE_FAILURE',
    );
    assert.equal(recovered.recoveryDiagnostics[0].runId, runId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('two_processes_cannot_both_acquire_stale_lock', {
  timeout: 30_000,
  skip: process.platform === 'darwin',
}, async () => {
  const root = await makeRoot();
  let reclaimer = null;
  let raceA = null;
  let raceB = null;
  try {
    const { CollabStore, CollabStoreError } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-stale-lock-race';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        planRevision: 0,
      },
      raceWriters: [],
    });

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const stalePid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });

    const raceDir = path.join(root, '.relay', 'stale-lock-race-fixture');
    await mkdir(raceDir, { recursive: true });
    const lockPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.lock`);
    const reclaimPath = path.join(root, '.relay', 'collab', '.locks', `${runId}.reclaim`);
    const paths = {
      start: path.join(raceDir, 'start'),
      releaseFirst: path.join(raceDir, 'release-first'),
    };

    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: stalePid,
        startToken: 'exited-owner-generation',
        acquiredAt: '2026-12-10T00:00:00.000Z',
        runId,
      })}\n`,
      { mode: 0o600 },
    );

    const reclaimerReady = path.join(raceDir, 'reclaimer-ready');
    reclaimer = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `
        const { writeFile } = await import('node:fs/promises');
        await writeFile(process.env.RELAY_RACE_READY, \`\${process.pid}\\n\`, { mode: 0o600 });
        setInterval(() => {}, 1_000);
        await new Promise(() => {});
      `,
    ], {
      cwd: ROOT,
      env: {
        ...process.env,
        RELAY_RACE_READY: reclaimerReady,
      },
      stdio: 'ignore',
    });
    await waitForPath(reclaimerReady);
    await writeFile(reclaimPath, `${JSON.stringify({
      version: 2,
      pid: reclaimer.pid,
      startToken: 'reused-reclaimer-generation',
      startTokenVersion: 1,
      acquiredAt: '2026-12-10T00:00:01.000Z',
      runId,
      generation: 'interrupted-reclaimer-generation',
      token: 'interrupted-reclaimer-generation',
    })}\n`, { mode: 0o600 });
    const reclaimerClosed = new Promise((resolve, reject) => {
      reclaimer.once('error', reject);
      reclaimer.once('close', resolve);
    });
    reclaimer.kill('SIGKILL');
    await reclaimerClosed;
    reclaimer = null;

    const childSource = `
      const { access, readFile, writeFile } = await import('node:fs/promises');
      const { CollabStore } = await import(process.env.RELAY_RACE_STORE_URL);
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const exists = (target) => access(target).then(() => true, () => false);
      const role = process.env.RELAY_RACE_ROLE;
      try {
        await writeFile(process.env.RELAY_RACE_READY, \`\${process.pid}\\n\`, { mode: 0o600 });
        while (!(await exists(process.env.RELAY_RACE_START))) await sleep(5);
        const store = new CollabStore({
          controlRoot: process.env.RELAY_RACE_ROOT,
          faults: {
            nextFault: () => 'beforeLockRelease',
          },
        });
        await store.transact(process.env.RELAY_RACE_RUN_ID, {}, async (state) => {
          const owner = JSON.parse(await readFile(process.env.RELAY_RACE_LOCK, 'utf8'));
          await writeFile(process.env.RELAY_RACE_WITNESS, JSON.stringify({
            role,
            pid: process.pid,
            owner,
          }), { mode: 0o600 });
          while (!(await exists(process.env.RELAY_RACE_RELEASE_FIRST))) await sleep(5);
          state.raceWriters = [...(state.raceWriters || []), role];
          return {
            state,
            events: [{ type: 'race_writer_acquired', writer: role }],
          };
        });
        process.stdout.write(JSON.stringify({ ok: true, role }));
      } catch (error) {
        process.stdout.write(JSON.stringify({
          ok: false,
          role,
          code: error?.code || null,
          message: error?.message || String(error),
        }));
      }
    `;
    const childEnv = (role) => ({
      RELAY_RACE_ROOT: root,
      RELAY_RACE_RUN_ID: runId,
      RELAY_RACE_STORE_URL: pathToFileURL(STORE_MODULE).href,
      RELAY_RACE_ROLE: role,
      RELAY_RACE_READY: path.join(raceDir, `${role.toLowerCase()}-ready`),
      RELAY_RACE_START: paths.start,
      RELAY_RACE_RELEASE_FIRST: paths.releaseFirst,
      RELAY_RACE_LOCK: lockPath,
      RELAY_RACE_WITNESS: path.join(raceDir, `${role.toLowerCase()}-witness.json`),
    });
    const childArgs = [
      '--input-type=module',
      '-e',
      childSource,
    ];

    raceA = runManagedChild(process.execPath, childArgs, {
      env: childEnv('A'),
    });
    raceB = runManagedChild(process.execPath, childArgs, {
      env: childEnv('B'),
    });
    await Promise.all([
      waitForPath(path.join(raceDir, 'a-ready')),
      waitForPath(path.join(raceDir, 'b-ready')),
    ]);
    await writeFile(paths.start, 'go\n', { mode: 0o600 });

    const firstWitnessPath = await waitForFirstPath([
      path.join(raceDir, 'a-witness.json'),
      path.join(raceDir, 'b-witness.json'),
    ]);
    const firstRole = path.basename(firstWitnessPath).startsWith('a-') ? 'A' : 'B';
    const firstWitness = JSON.parse(await readFile(firstWitnessPath, 'utf8'));
    assert.equal(firstWitness.role, firstRole);
    assert.equal(firstWitness.owner.pid, firstWitness.pid);

    await writeFile(lockPath, `${JSON.stringify({
      version: 2,
      pid: process.pid,
      startToken: 'replacement-owner-generation',
      startTokenVersion: 1,
      acquiredAt: new Date().toISOString(),
      runId,
      token: 'replacement-owner-token',
      generation: 'replacement-owner-generation',
    })}\n`, { mode: 0o600 });
    await writeFile(paths.releaseFirst, 'release\n', { mode: 0o600 });

    const [resultA, resultB] = await Promise.all([raceA.result, raceB.result]);
    const outcomeA = JSON.parse(resultA.stdout);
    const outcomeB = JSON.parse(resultB.stdout);
    const outcomes = { A: outcomeA, B: outcomeB };
    const secondRole = firstRole === 'A' ? 'B' : 'A';
    assert.equal(outcomes[firstRole].code, 'run_lock_lost');
    assert.equal(outcomes[secondRole].ok, true);
    const secondWitness = JSON.parse(await readFile(
      path.join(raceDir, `${secondRole.toLowerCase()}-witness.json`),
      'utf8',
    ));
    assert.equal(secondWitness.role, secondRole);
    assert.equal(secondWitness.owner.pid, secondWitness.pid);
    assert.match(secondWitness.owner.token, /^[a-f0-9-]{36}$/);
    assert.notEqual(secondWitness.owner.token, firstWitness.owner.token);

    let recoveryError = null;
    let recovered = null;
    try {
      recovered = await store.recover(runId, { truncateUncommitted: true });
    } catch (error) {
      recoveryError = error;
    }

    assert.equal(
      recoveryError instanceof CollabStoreError ? recoveryError.code : recoveryError?.message || null,
      null,
      `ledger recovery failed after the stale-lock race: ${recoveryError?.message || ''}`,
    );
    assert.deepEqual(
      recovered.state.raceWriters,
      [secondRole],
      'the late owner wrote after its lock generation was replaced',
    );
    const boundary = await store.readBoundary(runId);
    const ledger = path.join(await store.runDir(runId), 'ledger.log');
    const records = (await readFile(ledger, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(records.map((record) => record.seq), [1, 2, 3]);
    assert.equal(boundary.seq, 3);
    assert.equal(boundary.offset, (await stat(ledger)).size);
    assert.match(boundary.headDigest, /^sha256:[a-f0-9]{64}$/);
    await assert.rejects(stat(lockPath), (error) => error?.code === 'ENOENT');
  } finally {
    if (reclaimer && reclaimer.exitCode == null) reclaimer.kill('SIGKILL');
    if (raceA?.child.exitCode == null) raceA.child.kill('SIGKILL');
    if (raceB?.child.exitCode == null) raceB.child.kill('SIGKILL');
    await writeFile(path.join(root, '.relay', 'stale-lock-race-fixture', 'start'), '').catch(() => {});
    await writeFile(path.join(root, '.relay', 'stale-lock-race-fixture', 'release-first'), 'release\n').catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('managed_binding_guards_legacy_writers_even_when_coordinator_is_offline', async () => {
  const root = await makeRoot();
  try {
    const lock = await makeClaimFixture(root);
    const {
      readClaimGeneration,
      publishRootBinding,
      settleRootBinding,
      checkLegacyWriter,
      assertRootBindingCurrent,
      ensureBindingLedger,
      COLLAB_BINDING_REL,
    } = await load(STORE_MODULE);

    const generation = await readClaimGeneration(root, 'T900');
    assert.match(generation, /^claim:/);
    assert.notEqual(generation, `claim:${lock.token}`);
    await ensureBindingLedger(root);
    const executionRoot = path.join(root, '.relay', 'worktrees', 'T900');
    await mkdir(executionRoot, { recursive: true });
    await execFile('git', ['init', '-q', '-b', 'relay/T900', executionRoot]);

    await assert.rejects(
      publishRootBinding({
        controlRoot: root,
        runId: 'run-binding',
        mode: 'worktree',
        task: 'T900',
        initiatorId: 'initiator-1',
        executionRoot,
        executionBranch: 'relay/T900',
        baseSha: 'a'.repeat(40),
        claimGeneration: 'claim:wrong-generation',
      }),
      (error) => error?.code === 'stale_claim_generation',
    );

    const binding = await publishRootBinding({
      controlRoot: root,
      runId: 'run-binding',
      mode: 'worktree',
      task: 'T900',
      initiatorId: 'initiator-1',
      executionRoot,
      executionBranch: 'relay/T900',
      baseSha: 'a'.repeat(40),
      claimGeneration: generation,
    });
    assert.equal(binding.status, 'active');
    assert.equal(binding.claimGeneration, generation);

    const bindingFile = path.join(root, COLLAB_BINDING_REL);
    const bindingText = await readFile(bindingFile, 'utf8');
    assert.doesNotMatch(bindingText, new RegExp(lock.token));

    await assert.rejects(
      publishRootBinding({
        controlRoot: root,
        runId: 'run-binding-2',
        mode: 'worktree',
        task: 'T900',
        initiatorId: 'initiator-2',
        executionRoot,
        executionBranch: 'relay/T900',
        baseSha: 'a'.repeat(40),
        claimGeneration: generation,
      }),
      (error) => error?.code === 'binding_conflict',
    );

    for (const operation of [
      'claim',
      'session_end',
      'batch_session_end',
      'maintenance',
      'cleanup',
      'rescue_takeover',
      'rescue_drop',
    ]) {
      const verdict = await checkLegacyWriter({
        controlRoot: root,
        task: 'T900',
        operation,
      });
      assert.equal(verdict.allowed, false, operation);
      assert.equal(verdict.code, 'managed_binding_active', operation);
      assert.equal(verdict.runId, 'run-binding', operation);
    }

    assert.equal(
      (await assertRootBindingCurrent({
        controlRoot: root,
        runId: 'run-binding',
        task: 'T900',
      })).ok,
      true,
    );

    await writeFile(
      path.join(root, '.relay', 'claims', 'T900.lock'),
      `${JSON.stringify({ ...lock, token: 'replacement-token' })}\n`,
      'utf8',
    );
    await assert.rejects(
      assertRootBindingCurrent({
        controlRoot: root,
        runId: 'run-binding',
        task: 'T900',
      }),
      (error) => error?.code === 'stale_claim_generation',
    );

    const { relayClaim, relaySessionEnd } = await load(SESSION_MODULE);
    const claimBlocked = await relayClaim({
      root,
      task: 'T900',
      model: 'fixture-model',
    });
    assert.equal(claimBlocked.isError, true);
    assert.match(claimBlocked.content[0].text, /协作绑定|collab/i);

    const maintenanceBlocked = await relaySessionEnd({
      root,
      model: 'fixture-model',
      summary: 'legacy maintenance writer',
      maintenance: true,
    });
    assert.equal(maintenanceBlocked.isError, true);
    assert.match(maintenanceBlocked.content[0].text, /协作绑定|collab/i);

    await settleRootBinding({
      controlRoot: root,
      runId: 'run-binding',
      task: 'T900',
      reason: 'fixture completion',
    });
    const afterSettle = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'maintenance',
    });
    assert.equal(afterSettle.allowed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('coordinator_persists_accepted_commands_before_disconnect_and_control_plane_stays_responsive', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const {
      startCoordinator,
      readCoordinatorEndpoint,
      callCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore, ensureBindingLedger } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await ensureBindingLedger(root);
    await store.initializeRun('run-coordinator', {
      run: {
        runId: 'run-coordinator',
        controlRoot: await realpath(root),
        planRevision: 0,
        initiatorId: 'initiator-1',
      },
      acceptedCommands: {},
      cancelled: false,
    });

    handle = await startCoordinator({
      controlRoot: root,
      store,
      testMode: true,
    });
    const endpoint = await readCoordinatorEndpoint(root);

    const disconnectedAccept = await connectOnce({
      socketPath: endpoint.socketPath,
      token: endpoint.token,
      timeoutMs: 300,
      destroyAfterMs: 150,
      body: {
        kind: 'test_command',
        runId: 'run-coordinator',
        commandKey: 'accepted-before-disconnect',
        requestDigest: 'accepted-digest',
        receipt: {
          schemaVersion: 1,
          action: 'status',
          status: 'accepted',
          code: null,
          requestId: 'request-disconnect',
          details: { accepted: true },
        },
        delayMs: 500,
      },
    }).catch((error) => ({ ok: false, transportError: error?.message || String(error) }));

    await sleep(20);
    const replayed = await callCoordinator(root, {
      kind: 'test_receipt',
      runId: 'run-coordinator',
      commandKey: 'accepted-before-disconnect',
    }, { timeoutMs: 500 });
    assert.equal(
      replayed.ok,
      true,
      JSON.stringify({ replayed, disconnectedAccept }),
    );
    assert.equal(replayed.receipt.status, 'accepted');
    assert.equal(replayed.receipt.requestId, 'request-disconnect');

    const slow = connectOnce({
      socketPath: endpoint.socketPath,
      token: endpoint.token,
      timeoutMs: 2_000,
      body: {
        kind: 'test_command',
        runId: 'run-coordinator',
        commandKey: 'slow-command',
        requestDigest: 'slow-digest',
        receipt: {
          schemaVersion: 1,
          action: 'resume',
          status: 'accepted',
          code: null,
          requestId: 'request-slow',
          details: {},
        },
        delayMs: 350,
      },
    });
    await sleep(20);
    const startedAt = performance.now();
    const [ping, status, cancel] = await Promise.all([
      callCoordinator(root, { kind: 'ping' }, { timeoutMs: 250 }),
      callCoordinator(root, {
        kind: 'internal_status',
        runId: 'run-coordinator',
      }, { timeoutMs: 250 }),
      callCoordinator(root, {
        kind: 'internal_cancel',
        runId: 'run-coordinator',
        requestId: 'cancel-while-slow',
      }, { timeoutMs: 250 }),
    ]);
    const elapsed = performance.now() - startedAt;
    assert.equal(ping.ok, true);
    assert.equal(status.ok, true);
    assert.equal(cancel.ok, true);
    assert.equal(cancel.cancelled, true);
    assert.ok(elapsed < 250, `control-plane response took ${elapsed.toFixed(1)}ms`);
    assert.equal((await slow).ok, true);

    const recovered = await store.recover('run-coordinator');
    assert.equal(recovered.state.cancelled, true);
    assert.equal(
      recovered.state.acceptedCommands['accepted-before-disconnect'].receipt.requestId,
      'request-disconnect',
    );
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('production_endpoint_rejects_unscoped_raw_status_and_cancel', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const {
      startCoordinator,
      callCoordinator,
    } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-raw-production', {
      run: {
        runId: 'run-raw-production',
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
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
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      writerInventory: async () => [],
    });

    const status = await callCoordinator(root, {
      kind: 'status',
      runId: 'run-raw-production',
    }, { timeoutMs: 1_000 });
    assert.equal(status.ok, false);
    assert.equal(status.code, 'unknown_control_request');

    const cancel = await callCoordinator(root, {
      kind: 'cancel',
      runId: 'run-raw-production',
      requestId: 'raw-cancel-production',
    }, { timeoutMs: 1_000 });
    assert.equal(cancel.ok, false);
    assert.equal(cancel.code, 'unknown_control_request');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('broker_status_filters_messages_and_sessions_to_the_caller', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const controlRoot = await realpath(root);
    const participants = [
      {
        participantId: 'worker-a',
        adapterId: 'synthetic-a',
        role: 'worker',
        sessionRef: 'shared-session',
      },
      {
        participantId: 'worker-b',
        adapterId: 'synthetic-b',
        role: 'worker',
        sessionRef: 'shared-session',
      },
    ];
    const store = new CollabStore({ controlRoot });
    await store.initializeRun('run-status-projection', {
      run: {
        runId: 'run-status-projection',
        controlRoot,
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: { version: 1, participants },
        participants,
        nodes: [
          {
            nodeId: 'node-a',
            participantId: 'worker-a',
            dependsOn: ['node-dependency'],
            inputRefs: ['node-dependency'],
          },
          {
            nodeId: 'node-dependency',
            participantId: 'worker-b',
            dependsOn: [],
            inputRefs: [],
          },
          {
            nodeId: 'node-b',
            participantId: 'worker-b',
            dependsOn: [],
            inputRefs: [],
          },
        ],
        turns: [
          {
            turnId: 'turn-a',
            nodeId: 'node-a',
            participantId: 'worker-a',
            callRef: 'call-a-own',
          },
          {
            turnId: 'turn-dependency',
            nodeId: 'node-dependency',
            participantId: 'worker-b',
            callRef: 'call-dependency-visible',
          },
          {
            turnId: 'turn-b',
            nodeId: 'node-b',
            participantId: 'worker-b',
            callRef: 'call-b-private',
            terminationEvidence: {
              callRef: 'call-b-termination-private',
            },
            inputSnapshot: { secret: 'private-input-snapshot' },
            initiatorAction: { secret: 'private-initiator-action' },
            initiatorReceipt: { secret: 'private-initiator-receipt' },
            adapterEvidence: { secret: 'private-turn-evidence' },
          },
          {
            turnId: 'turn-a-historical',
            nodeId: 'node-a',
            participantId: 'worker-b',
            callRef: 'call-a-historical-private',
          },
        ],
        messages: [
          {
            messageId: 'message-a',
            seq: 1,
            sender: 'initiator-1',
            recipient: 'worker-a',
            body: 'visible-to-a',
          },
          {
            messageId: 'message-b',
            seq: 2,
            sender: 'initiator-1',
            recipient: 'worker-b',
            body: 'private-to-b',
          },
        ],
        results: [
          {
            resultId: 'result-a',
            nodeId: 'node-a',
            participantId: 'worker-a',
            status: 'accepted',
            body: { value: 'own-body' },
          },
          {
            resultId: 'result-dependency',
            nodeId: 'node-dependency',
            participantId: 'worker-b',
            status: 'accepted',
            body: { value: 'dependency-body' },
          },
          {
            resultId: 'result-b',
            nodeId: 'node-b',
            participantId: 'worker-b',
            status: 'accepted',
            body: { value: 'private-node-body' },
            officialResult: {
              body: { value: 'private-official-body' },
              adapterEvidence: { secret: 'private-result-evidence' },
            },
          },
          {
            resultId: 'result-a-historical',
            nodeId: 'node-a',
            participantId: 'worker-b',
            status: 'accepted',
            body: { value: 'historical-node-body' },
          },
        ],
        candidates: [],
        status: 'active',
        blocked: null,
        scheduler: {
          sessionHandles: {
            'shared-session': { officialRef: 'thread-shared-private' },
            'worker-a': { officialRef: 'thread-a-own' },
            'worker-b': { officialRef: 'thread-b-private' },
          },
          executionSlots: {
            'shared-session': 'turn-shared',
            'worker-a': 'turn-a',
            'worker-b': 'turn-b',
          },
          dispatchIntents: [
            { turnId: 'turn-a', participantId: 'worker-a' },
            { turnId: 'turn-b', participantId: 'worker-b' },
          ],
          turnCounter: 2,
          blocked: null,
        },
      },
      sequence: 2,
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [
        initiatorBroker(),
        participantBroker('worker-a'),
        participantBroker('worker-b'),
      ],
      writerInventory: async () => [],
    });

    const participantStatus = await handle.createBrokerClient('participant-worker-a').invoke({
      root,
      action: 'status',
      runId: 'run-status-projection',
    });
    assert.equal(participantStatus.receipt.status, 'completed');
    const participantRun = participantStatus.receipt.details.run;
    assert.deepEqual(
      participantRun.messages.map((message) => message.messageId),
      ['message-a'],
    );
    assert.deepEqual(
      Object.keys(participantRun.scheduler.sessionHandles),
      ['worker-a'],
    );
    assert.deepEqual(
      Object.keys(participantRun.scheduler.executionSlots),
      ['worker-a'],
    );
    assert.deepEqual(
      participantRun.scheduler.dispatchIntents.map((intent) => intent.turnId),
      ['turn-a'],
    );
    assert.equal(JSON.stringify(participantStatus).includes('private-to-b'), false);
    assert.equal(JSON.stringify(participantStatus).includes('thread-b-private'), false);
    assert.equal(JSON.stringify(participantStatus).includes('thread-shared-private'), false);
    assert.equal(JSON.stringify(participantStatus).includes('call-b-private'), false);
    assert.equal(JSON.stringify(participantStatus).includes('call-b-termination-private'), false);
    assert.equal(JSON.stringify(participantStatus).includes('call-dependency-visible'), false);
    assert.equal(JSON.stringify(participantStatus).includes('call-a-historical-private'), false);
    assert.equal(JSON.stringify(participantStatus).includes('historical-node-body'), false);
    for (const privateValue of [
      'private-input-snapshot',
      'private-initiator-action',
      'private-initiator-receipt',
      'private-turn-evidence',
      'private-official-body',
      'private-result-evidence',
    ]) {
      assert.equal(JSON.stringify(participantStatus).includes(privateValue), false, privateValue);
    }
    assert.deepEqual(
      participantRun.turns.map((turn) => [turn.turnId, turn.callRef ?? null]),
      [
        ['turn-a', 'call-a-own'],
        ['turn-dependency', null],
        ['turn-b', null],
        ['turn-a-historical', null],
      ],
    );
    assert.deepEqual(
      participantRun.results.map((result) => [result.resultId, result.body]),
      [
        ['result-a', { value: 'own-body' }],
        ['result-dependency', { value: 'dependency-body' }],
        ['result-b', null],
        ['result-a-historical', null],
      ],
    );

    const participantCancel = await handle.createBrokerClient('participant-worker-a').invoke({
      root,
      action: 'cancel',
      runId: 'run-status-projection',
      requestId: 'participant-cancel',
    });
    assert.equal(participantCancel.receipt.status, 'rejected');
    assert.equal(participantCancel.receipt.code, 'unauthorized');

    const initiatorStatus = await handle.createBrokerClient('initiator').invoke({
      root,
      action: 'status',
      runId: 'run-status-projection',
    });
    assert.equal(initiatorStatus.receipt.status, 'completed');
    assert.deepEqual(
      initiatorStatus.receipt.details.run.messages.map((message) => message.messageId),
      ['message-a', 'message-b'],
    );
    assert.deepEqual(
      Object.keys(initiatorStatus.receipt.details.run.scheduler.sessionHandles),
      ['shared-session', 'worker-a', 'worker-b'],
    );
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('public_broker_identity_ignores_self_reported_facade_and_replays_start_receipt', async () => {
  const root = await makeRoot();
  const alias = `${root}-alias`;
  let handle = null;
  try {
    await symlink(root, alias, 'dir');
    const {
      startCoordinator,
      invokeCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
    });
    assert.match(handle.brokerTokens.initiator, /^[a-f0-9]{64}$/);
    for (const endpointFile of [
      handle.credentialPath,
      handle.infoPath,
      handle.lockPath,
    ]) {
      const content = await readFile(endpointFile, 'utf8');
      assert.equal(content.includes(handle.brokerTokens.initiator), false, endpointFile);
    }
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'fixture',
      },
      requestId: 'start-public-facade',
    };
    process.env.RELAY_COLLAB_FACADE_JSON = JSON.stringify({
      identity: {
        kind: 'user',
        id: 'forged-user',
        authenticated: true,
      },
      capabilities: {},
    });
    const { relayCollab } = await load(CONTRACT_MODULE);
    const forged = await relayCollab(request);
    const forgedReceipt = JSON.parse(forged.content[0].text);
    assert.notEqual(forgedReceipt.status, 'accepted');

    const first = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    const aliasRequest = {
      ...request,
      root: alias,
    };
    const second = await invokeCoordinator(alias, {
      request: aliasRequest,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.receipt.status, 'accepted');
    assert.deepEqual(second.receipt, first.receipt);
    assert.equal(second.receipt.details.runId, first.receipt.details.runId);

    const publicResult = await withBrokerToken(
      handle.brokerTokens.initiator,
      () => relayCollab(request),
    );
    const publicReceipt = JSON.parse(publicResult.content[0].text);
    assert.deepEqual(publicReceipt, first.receipt);

    const recovered = await store.recover(publicReceipt.details.runId);
    assert.equal(recovered.state.run.initiatorId, 'initiator-1');

    const runDirs = await import('node:fs/promises')
      .then(({ readdir }) => readdir(path.join(root, '.relay', 'collab'), { withFileTypes: true }));
    assert.equal(
      runDirs.filter((entry) => entry.isDirectory() && entry.name.startsWith('run-')).length,
      1,
    );
  } finally {
    delete process.env.RELAY_COLLAB_FACADE_JSON;
    if (handle) await handle.close().catch(() => {});
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('start_replay_precedes_broker_approval_and_uses_the_authoritative_root', async () => {
  const root = await makeRoot();
  const alias = `${root}-alias`;
  await symlink(root, alias, 'dir');
  let handle = null;
  try {
    const {
      startCoordinator,
      invokeCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    let approvals = 0;
    let approve = true;
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker({
        approveStart: async () => {
          approvals += 1;
          return approve;
        },
      })],
      writerInventory: async () => [],
    });
    const request = {
      root,
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
      },
      requestId: 'start-replay-before-approval',
    };

    const first = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(first.receipt.status, 'accepted', JSON.stringify(first));
    approve = false;

    const replay = await invokeCoordinator(alias, {
      request: { ...request, root: alias },
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(replay.receipt.status, 'accepted', JSON.stringify(replay));
    assert.deepEqual(replay.receipt, first.receipt);
    assert.equal(approvals, 1);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('start_digest_conflict_precedes_broker_approval_and_replay', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const {
      startCoordinator,
      invokeCoordinator,
    } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    let approvals = 0;
    let approve = true;
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker({
        approveStart: async () => {
          approvals += 1;
          return approve;
        },
      })],
      writerInventory: async () => [],
    });
    const request = {
      root,
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
      },
      requestId: 'start-digest-before-approval',
    };
    const first = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(first.receipt.status, 'accepted', JSON.stringify(first));
    approve = false;

    const changed = await invokeCoordinator(root, {
      request: {
        ...request,
        constraints: {
          ...request.constraints,
          acceptance: 'changed-but-still-valid',
        },
      },
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(changed.receipt.status, 'rejected');
    assert.equal(changed.receipt.code, 'idempotency_conflict');
    assert.equal(approvals, 1);

    const replay = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(replay.receipt.status, 'accepted');
    assert.deepEqual(replay.receipt, first.receipt);
    assert.equal(approvals, 1);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('send_idempotency_conflicts_on_changed_body_and_replays_original_receipt', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-send-idempotency', {
      run: {
        runId: 'run-send-idempotency',
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: {
          version: 1,
          participants: [{
            participantId: 'worker-a',
            adapterId: 'synthetic',
            role: 'worker',
          }],
        },
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
        }],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      sequence: 0,
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
    });
    const client = handle.createBrokerClient('initiator');
    const request = {
      root,
      action: 'send',
      runId: 'run-send-idempotency',
      to: 'worker-a',
      body: 'original body',
      requestId: 'stable-send-request-id',
    };

    const first = await client.invoke(request);
    assert.equal(first.receipt.status, 'completed', JSON.stringify(first));

    const changed = await client.invoke({ ...request, body: 'changed body' });
    assert.equal(changed.ok, false);
    assert.equal(changed.code, 'idempotency_conflict');

    const replay = await client.invoke(request);
    assert.equal(replay.receipt.status, 'completed');
    assert.deepEqual(replay.receipt, first.receipt);
    const recovered = await store.recover('run-send-idempotency');
    assert.equal(recovered.state.run.messages.length, 1);
    assert.equal(recovered.state.run.messages[0].body, 'original body');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('close_waits_for_queued_scheduler_work_before_releasing_the_runtime_root', async () => {
  const root = await makeRoot();
  let handle = null;
  const runEntered = deferred();
  const runRelease = deferred();
  const runDone = deferred();
  const onCloseEntered = deferred();
  const onCloseRelease = deferred();
  let runStarted = false;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    }];
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-close-drains-scheduler', {
      run: {
        runId: 'run-close-drains-scheduler',
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: {
          version: 1,
          participants,
          allowedModes: ['result'],
        },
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
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
      onClose: async () => {
        onCloseEntered.resolve();
        await onCloseRelease.promise;
      },
    });
    const originalRun = handle.scheduler.run.bind(handle.scheduler);
    handle.scheduler.run = async (runId) => {
      runStarted = true;
      runEntered.resolve();
      await runRelease.promise;
      try {
        return await originalRun(runId);
      } finally {
        runDone.resolve();
      }
    };
    const client = handle.createBrokerClient('initiator');
    const planned = await client.invoke({
      root,
      action: 'plan',
      runId: 'run-close-drains-scheduler',
      expectedPlanRevision: 0,
      participants,
      nodes: [],
      requestId: 'plan-close-drains-scheduler',
    });
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned));
    await runEntered.promise;

    let closeResolved = false;
    const closing = handle.close().then(() => {
      closeResolved = true;
    });
    await onCloseEntered.promise;
    onCloseRelease.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      closeResolved,
      false,
      'coordinator close resolved while a queued scheduler run was still active',
    );

    runRelease.resolve();
    await closing;
    await runDone.promise;
  } finally {
    onCloseRelease.resolve();
    runRelease.resolve();
    if (handle) await handle.close().catch(() => {});
    if (runStarted) await runDone.promise;
    await rm(root, { recursive: true, force: true });
  }
});

test('close_waits_for_disconnected_inflight_authorization_before_releasing_runtime_root', async () => {
  const root = await makeRoot();
  let handle = null;
  const providerEntered = deferred();
  const providerRelease = deferred();
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [{
        id: 'user',
        identity: {
          kind: 'user',
          id: 'user-1',
        },
      }],
      writerInventory: async () => [],
    });
    handle.scheduler.authorize = async (request) => {
      providerEntered.resolve();
      await providerRelease.promise;
      return {
        schemaVersion: 1,
        ok: true,
        action: 'authorize',
        status: 'completed',
        requestId: request.requestId,
        details: {
          approvalId: request.approvalId,
        },
      };
    };
    const brokerConnection = await connectOnce({
      socketPath: handle.socketPath,
      token: handle.token,
      body: {
        kind: 'broker_connect',
        brokerToken: handle.brokerTokens.user,
      },
    });
    assert.equal(brokerConnection.ok, true, JSON.stringify(brokerConnection));

    const socket = net.createConnection(handle.socketPath);
    const connected = deferred();
    const socketClosed = deferred();
    socket.on('connect', connected.resolve);
    socket.on('close', socketClosed.resolve);
    socket.on('error', () => {});
    await connected.promise;
    socket.write(`${JSON.stringify({
      protocol: 'relay-collab-coordinator',
      version: 1,
      auth: {
        token: handle.token,
        uid: process.getuid?.() ?? 0,
        pid: process.pid,
      },
      kind: 'invoke',
      connectionToken: brokerConnection.connectionToken,
      request: {
        root,
        action: 'authorize',
        runId: 'run-disconnected-authorize',
        approvalId: 'approval-disconnected-authorize',
        decision: 'allow',
        requestId: 'authorize-disconnected-client',
      },
    })}\n`);
    await providerEntered.promise;
    socket.destroy();
    await socketClosed.promise;

    let closeResolved = false;
    const closing = handle.close().then(() => {
      closeResolved = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      closeResolved,
      false,
      'coordinator close resolved while an authorization callback still held the runtime root',
    );
    providerRelease.resolve();
    await closing;
  } finally {
    providerRelease.resolve();
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('completed_authorize_schedules_the_next_scheduler_iteration', async () => {
  const root = await makeRoot();
  let handle = null;
  let scheduledRunId = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    const runId = 'run-authorize-reschedule';
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: {
          version: 1,
          participants: [{
            participantId: 'worker-a',
            adapterId: 'synthetic',
            role: 'worker',
            writeScope: [],
          }],
          allowedModes: ['result'],
        },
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
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [
        {
          id: 'user',
          identity: { kind: 'user', id: 'user-1' },
        },
      ],
      writerInventory: async () => [],
    });
    handle.scheduler.authorize = async (request) => ({
      schemaVersion: 1,
      ok: true,
      action: 'authorize',
      status: 'completed',
      requestId: request.requestId,
      details: { approvalId: request.approvalId },
    });
    handle.scheduler.run = async (requestedRunId) => {
      scheduledRunId = requestedRunId;
      return { status: 'active' };
    };

    const authorized = await handle.createBrokerClient('user').invoke({
      root,
      action: 'authorize',
      runId,
      approvalId: 'approval-current',
      decision: 'allow',
      requestId: 'authorize-triggers-scheduler',
    });
    assert.equal(authorized.receipt.status, 'completed', JSON.stringify(authorized));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduledRunId, runId);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('node_scoped_cancel_schedules_the_run_loop', async () => {
  const root = await makeRoot();
  let handle = null;
  let scheduledRunId = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    const runId = 'run-node-cancel-reschedule';
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: {
          version: 1,
          participants: [{
            participantId: 'worker-a',
            adapterId: 'synthetic',
            role: 'worker',
            writeScope: [],
          }],
          allowedModes: ['result'],
        },
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        nodes: [{
          nodeId: 'n1',
          participantId: 'worker-a',
          role: 'worker',
          nodeRevision: 1,
          grantVersion: 1,
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
          status: 'active',
          attempt: 1,
        }],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      sequence: 0,
      cancelled: false,
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
    });
    handle.scheduler.cancel = async (requestedRunId, options) => ({
      status: 'completed',
      runId: requestedRunId,
      nodeId: options.nodeId,
      cancelled: true,
    });
    handle.scheduler.run = async (requestedRunId) => {
      scheduledRunId = requestedRunId;
      return { status: 'waiting' };
    };

    const cancelled = await handle.createBrokerClient('initiator').invoke({
      root,
      action: 'cancel',
      runId,
      nodeId: 'n1',
      requestId: 'node-cancel-triggers-scheduler',
    });
    assert.equal(cancelled.receipt.status, 'completed', JSON.stringify(cancelled));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduledRunId, runId);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('plan_replays_committed_receipt_before_mutable_revision_validation', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    }];
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-plan-replay', {
      run: {
        runId: 'run-plan-replay',
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: {
          version: 1,
          participants,
          allowedModes: ['result'],
        },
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
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
    });
    const client = handle.createBrokerClient('initiator');
    const request = {
      root,
      action: 'plan',
      runId: 'run-plan-replay',
      expectedPlanRevision: 0,
      participants,
      nodes: [],
      requestId: 'stable-plan-request-id',
    };

    const first = await client.invoke(request);
    assert.equal(first.receipt.status, 'completed', JSON.stringify(first));
    assert.equal(first.receipt.details.planRevision, 1);

    const replay = await client.invoke(request);
    assert.equal(replay.receipt.status, 'completed', JSON.stringify(replay));
    assert.deepEqual(replay.receipt, first.receipt);

    const changed = await client.invoke({
      ...request,
      nodes: [{ nodeId: 'node-a', participantId: 'worker-a' }],
    });
    assert.equal(changed.receipt.status, 'rejected');
    assert.equal(changed.receipt.code, 'idempotency_conflict');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('omitted_node_versions_reach_dispatch_and_stale_reports_are_rejected', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const dispatched = [];
    const adapter = createSyntheticAdapter({
      adapterId: 'synthetic-a',
      script: async ({ input }) => {
        dispatched.push({
          nodeRevision: input.node.nodeRevision,
          grantVersion: input.node.grantVersion,
        });
        return { outcome: 'propose', body: { ok: true } };
      },
    });
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [
        initiatorBroker(),
        participantBroker('worker-a'),
      ],
      adapters: { 'worker-a': adapter },
      writerInventory: async () => [],
    });
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic-a',
      role: 'worker',
      writeScope: [],
    }];
    const start = await handle.createBrokerClient('initiator').invoke({
      root,
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['result'],
      },
      requestId: 'start-effective-versions',
    });
    assert.equal(start.receipt.status, 'accepted', JSON.stringify(start));
    const runId = start.receipt.details.runId;

    const planned = await handle.createBrokerClient('initiator').invoke({
      root,
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes: [{ nodeId: 'node-a', participantId: 'worker-a' }],
      requestId: 'plan-effective-versions',
    });
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned));
    let snapshot = await handle.scheduler.status(runId);
    for (let attempt = 0; attempt < 100 && snapshot.run.status !== 'completed'; attempt += 1) {
      await sleep(10);
      snapshot = await handle.scheduler.status(runId);
    }
    assert.equal(snapshot.run.status, 'completed', JSON.stringify(snapshot.run));
    assert.deepEqual(dispatched, [{ nodeRevision: 1, grantVersion: 1 }]);

    assert.equal(snapshot.run.nodes[0].nodeRevision, 1);
    assert.equal(snapshot.run.nodes[0].grantVersion, 1);
    assert.equal(snapshot.run.turns[0].nodeRevision, 1);
    assert.equal(snapshot.run.turns[0].inputSnapshot.grantVersion, 1);

    const stale = await handle.createBrokerClient('participant-worker-a').invoke({
      root,
      action: 'report',
      runId,
      nodeId: 'node-a',
      attempt: 1,
      turnId: snapshot.run.turns[0].turnId,
      outcome: 'propose',
      requestId: 'report-stale-version',
    });
    assert.equal(stale.receipt.status, 'rejected');
    assert.equal(stale.receipt.code, 'stale_turn');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('start_persists_and_replays_the_trusted_start_grant_and_user_id', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
    });
    const request = {
      root,
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'fixture',
      },
      requestId: 'start-durable-trusted-grant',
    };
    const client = handle.createBrokerClient('initiator');
    const first = await client.invoke(request);
    assert.equal(first.receipt.status, 'accepted', JSON.stringify(first));
    const runId = first.receipt.details.runId;
    const initial = await store.recover(runId);
    assert.equal(initial.state.userId, 'broker:initiator');
    assert.equal(initial.state.startGrant.userId, 'broker:initiator');
    assert.equal(initial.state.startGrant.initiatorId, 'initiator-1');
    assert.equal(initial.state.startGrant.controlRoot, await realpath(root));
    assert.deepEqual(initial.state.startGrant.constraints, request.constraints);

    await store.transact(runId, {}, (state) => {
      state.run.status = 'preparing';
      return { state, events: [{ type: 'fixture_grant_replay_gap' }] };
    });
    const replay = await client.invoke(request);
    assert.equal(replay.receipt.status, 'accepted');
    assert.deepEqual(replay.receipt, first.receipt);
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.run.status, 'active');
    assert.equal(recovered.state.userId, initial.state.userId);
    assert.deepEqual(recovered.state.startGrant, initial.state.startGrant);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('direct_user_start_binds_the_canonical_identity_instead_of_the_broker_id', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [{
        id: 'local-user-broker',
        identity: {
          kind: 'user',
          id: 'user-1',
        },
      }],
      writerInventory: async () => [],
    });
    const started = await handle.createBrokerClient('local-user-broker').invoke({
      root,
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
      },
      requestId: 'start-direct-user-canonical-id',
    });
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started));

    const recovered = await store.recover(started.receipt.details.runId);
    assert.equal(recovered.state.userId, 'user-1');
    assert.equal(recovered.state.run.userId, 'user-1');
    assert.equal(recovered.state.startGrant.userId, 'user-1');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('accepted_start_replay_repairs_preparing_run_after_commit_gap', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator, invokeCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
    });
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'fixture',
      },
      requestId: 'start-commit-gap-replay',
    };
    const first = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(first.receipt.status, 'accepted', JSON.stringify(first));
    const runId = first.receipt.details.runId;
    await store.transact(runId, {}, (state) => {
      state.run.status = 'preparing';
      return { state, events: [{ type: 'fixture_commit_gap' }] };
    });

    const replay = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(replay.receipt.status, 'accepted');
    assert.deepEqual(replay.receipt, first.receipt);
    const repaired = await store.recover(runId);
    assert.equal(repaired.state.run.status, 'active');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('public_worktree_start_publishes_derived_binding_before_accept_and_guards_legacy_writers', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T930' });
  const alias = `${root}-alias`;
  await symlink(root, alias, 'dir');
  let handle = null;
  try {
    const {
      startCoordinator,
      invokeCoordinator,
    } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { relayClaim } = await load(SESSION_MODULE);
    const { relayRescue } = await load(RESCUE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
    });
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T930',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'start-worktree-derived-binding',
    };
    const first = await invokeCoordinator(root, {
      request,
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.receipt.status, 'accepted');

    const bindings = JSON.parse(await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'));
    const binding = bindings.bindings.find((item) => item.runId === first.receipt.details.runId);
    assert.equal(binding.executionRoot, managed.executionRoot);
    assert.equal(binding.baseSha, managed.baseline);
    assert.equal(
      binding.claimGeneration,
      await readClaimGeneration(root, 'T930'),
    );

    const legacyClaim = await relayClaim({
      root,
      task: 'T930',
      model: 'fixture-model',
    });
    assert.equal(legacyClaim.isError, true);
    assert.match(legacyClaim.content[0].text, /协作绑定|collab/i);

    const { dispatch } = await load(path.join(ROOT, 'src', 'contract.mjs'));
    const archiveFixture = [
      '# 会话日志(最新在上)',
      '',
      ...Array.from({ length: 6 }, (_, index) => [
        `## 2026-12-0${6 - index} 08:00 | model=fixture | task=T90${index} 完成`,
        `- 摘要: archive ${index}`,
        '',
      ]).flat(),
    ].join('\n');
    const controlLogPath = path.join(root, 'LOG.md');
    await writeFile(controlLogPath, archiveFixture, 'utf8');
    const beforeArchive = await readFile(controlLogPath, 'utf8');
    const linkedArchive = await dispatch('relay_archive_log', {
      root: managed.executionRoot,
      keep: 3,
      confirm: true,
    });
    assert.equal(linkedArchive.isError, true);
    assert.match(linkedArchive.content[0].text, /协作绑定|collab/i);
    assert.equal(await readFile(controlLogPath, 'utf8'), beforeArchive);

    const linkedSync = await dispatch('relay_sync', {
      root: managed.executionRoot,
    });
    assert.equal(linkedSync.isError, true);
    assert.match(linkedSync.content[0].text, /协作绑定|collab/i);

    const linkedRestructure = await dispatch('relay_restructure', {
      root: managed.executionRoot,
      confirm: true,
    });
    assert.equal(linkedRestructure.isError, true);
    assert.match(linkedRestructure.content[0].text, /协作绑定|collab/i);

    const legacySync = await dispatch('relay_sync', { root });
    assert.equal(legacySync.isError, true);
    assert.match(legacySync.content[0].text, /协作绑定|collab/i);

    for (const action of ['capture', 'checkpoint']) {
      const rescue = await relayRescue({
        root,
        action,
        id: 'missing-source',
        task: 'T930',
        confirm: true,
      });
      assert.equal(rescue.isError, true, action);
      assert.match(rescue.content[0].text, /协作绑定|collab/i, action);
    }

    await rm(path.join(root, '.relay', 'claims', 'T930.lock'), { force: true });
    const replayed = await invokeCoordinator(alias, {
      request: { ...request, root: alias },
      brokerToken: handle.brokerTokens.initiator,
    });
    assert.deepEqual(replayed.receipt, first.receipt);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('worktree_start_returns_structured_wait_when_registry_cannot_yield_binding', async () => {
  const root = await makeRoot();
  await makeClaimFixture(root, { task: 'T940' });
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
    });
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T940',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'start-worktree-missing-registry',
    };
    const first = await handle.createBrokerClient('initiator');
    const response = await first.invoke(request);
    assert.notEqual(response.receipt.status, 'accepted', JSON.stringify(response));
    assert.match(response.receipt.code, /binding|registry|worktree/);
    assert.equal(response.receipt.details?.retryable, true);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('failed_worktree_start_without_binding_does_not_lock_legacy_writers_across_retries', async () => {
  const root = await makeRoot();
  await makeClaimFixture(root, { task: 'T940' });
  await writeFile(
    path.join(root, 'TASKS.md'),
    [
      '# 任务队列',
      '',
      '## 进行中',
      '- [~] T940 fixture task  (fixture-model, 2026-12-10 08:00)',
      '  验收: node --test fixture.mjs',
      '',
      '## 待办',
      '- [ ] T941 unrelated legacy task',
      '  验收: node --test fixture.mjs',
      '',
    ].join('\n'),
    'utf8',
  );
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      checkLegacyWriter,
    } = await load(STORE_MODULE);
    const { relayClaim } = await load(SESSION_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
    });
    const client = handle.createBrokerClient('initiator');
    const request = {
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T940',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'start-worktree-missing-registry-retryable',
    };
    const first = await client.invoke(request);
    assert.equal(first.receipt.status, 'waiting', JSON.stringify(first));
    const firstRunId = first.receipt.details.runId;

    const sameRequest = await client.invoke(request);
    assert.equal(sameRequest.receipt.status, 'waiting', JSON.stringify(sameRequest));
    assert.equal(sameRequest.receipt.details.runId, firstRunId);

    await store.initializeRun('run-worktree-crash-before-binding', {
      run: {
        runId: 'run-worktree-crash-before-binding',
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T942',
        status: 'preparing',
      },
      sequence: 0,
      cancelled: false,
    });
    const guard = await checkLegacyWriter({
      controlRoot: root,
      task: 'T941',
      operation: 'claim',
    });
    assert.equal(guard.allowed, true, JSON.stringify(guard));
    const claimed = await relayClaim({
      root,
      task: 'T941',
      model: 'legacy-writer',
      worktree: false,
    });
    assert.notEqual(claimed.isError, true, claimed.content?.[0]?.text);

    const newRequest = await client.invoke({
      ...request,
      requestId: 'start-worktree-missing-registry-new-request',
    });
    assert.equal(newRequest.receipt.status, 'waiting', JSON.stringify(newRequest));
    assert.notEqual(newRequest.receipt.details.runId, firstRunId);
    const maintenance = await checkLegacyWriter({
      controlRoot: root,
      operation: 'maintenance',
    });
    assert.equal(maintenance.allowed, true, JSON.stringify(maintenance));
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('public_cli_and_mcp_share_socket_scheduler_and_adapter_path', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const adapter = createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async () => ({
        outcome: 'propose',
        body: { route: 'public' },
      }),
    });
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      adapters: { 'worker-a': adapter },
      brokers: [
        initiatorBroker(),
        participantBroker('worker-a'),
      ],
    });
    const startRequest = {
      root: await realpath(root),
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'fixture',
      },
      requestId: 'public-cli-start',
    };
    const started = await runCliCollab(startRequest, handle.brokerTokens.initiator);
    assert.equal(started.code, 0, started.stderr);
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started.receipt));
    const runId = started.receipt.details.runId;

    const planned = await runCliCollab({
      root: await realpath(root),
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants: startRequest.constraints.participants,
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
      requestId: 'public-cli-plan',
    }, handle.brokerTokens.initiator);
    assert.equal(planned.code, 0, planned.stderr);
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned.receipt));

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await store.recover(runId)).state.run.status === 'completed') break;
      await sleep(20);
    }
    assert.equal(adapter.calls, 1);
    const completed = await store.recover(runId);
    assert.equal(completed.state.run.status, 'completed');
    assert.equal(completed.state.run.results.filter((item) => item.status === 'accepted').length, 1);

    const status = await runMcpCollab({
      root: await realpath(root),
      action: 'status',
      runId,
    }, handle.brokerTokens.initiator);
    assert.equal(status.code, 0, status.stderr);
    assert.notEqual(status.response.result?.isError, true);
    const statusReceipt = JSON.parse(status.response.result.content[0].text);
    assert.equal(statusReceipt.status, 'completed');
    assert.equal(statusReceipt.details.run.status, 'completed');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('public_cancel_and_resume_route_through_the_same_scheduler_state_machine', async () => {
  const root = await makeRoot();
  let handle = null;
  const started = deferred();
  const releaseTurn = deferred();
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const adapter = createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async ({ attempt }) => {
        if (attempt === 1) {
          started.resolve();
          await releaseTurn.promise;
          return { outcome: 'propose', body: { cancelled: false } };
        }
        return { outcome: 'propose', body: { resumed: true } };
      },
    });
    adapter.cancelTurn = async () => {
      releaseTurn.resolve();
      return {
        status: 'unknown',
        callRef: 'call-synthetic-1',
        evidence: 'fixture cancellation state unknown',
      };
    };
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      adapters: { 'worker-a': adapter },
      brokers: [initiatorBroker()],
    });
    const startRequest = {
      root: await realpath(root),
      action: 'start',
      mode: 'result',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['result'],
        returnTo: 'managed',
        acceptance: 'fixture',
      },
      requestId: 'public-cancel-resume-start',
    };
    const startedReceipt = await runCliCollab(
      startRequest,
      handle.brokerTokens.initiator,
    );
    assert.equal(startedReceipt.code, 0, startedReceipt.stderr);
    const runId = startedReceipt.receipt.details.runId;
    const planned = await runCliCollab({
      root: await realpath(root),
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants: startRequest.constraints.participants,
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
      requestId: 'public-cancel-resume-plan',
    }, handle.brokerTokens.initiator);
    assert.equal(planned.code, 0, planned.stderr);
    await started.promise;

    const cancelled = await runCliCollab({
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'public-cancel-unknown',
    }, handle.brokerTokens.initiator);
    assert.equal(cancelled.code, 1, cancelled.stderr);
    assert.equal(cancelled.receipt.status, 'effect_unknown');
    assert.equal(cancelled.receipt.code, 'effect_unknown');
    const paused = await store.recover(runId);
    assert.equal(paused.state.run.turns[0].status, 'effect_unknown');
    assert.equal(paused.state.run.turns[0].callRef, 'call-synthetic-1');

    adapter.setStateProbe(() => ({
      status: 'terminated',
      callRef: 'call-synthetic-1',
      termination: {
        exited: true,
        reason: 'fixture terminated',
      },
    }));
    const resumed = await runCliCollab({
      root: await realpath(root),
      action: 'resume',
      runId,
      requestId: 'public-resume-terminated',
    }, handle.brokerTokens.initiator);
    assert.equal(resumed.code, 1, resumed.stderr);
    assert.equal(resumed.receipt.status, 'waiting');
    assert.equal(resumed.receipt.code, 'run_cancelled');
    assert.equal(adapter.calls, 1);
    const stillCancelling = await store.recover(runId);
    assert.equal(stillCancelling.state.cancelling, true);
    assert.notEqual(stillCancelling.state.cancelled, true);
  } finally {
    releaseTurn.resolve();
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('public_resolve_cancel_effect_requires_authority_and_replays_durably', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const rootReal = await realpath(root);
    const runId = 'run-public-resolve-cancel-effect';
    const turnId = 'turn-public-resolve';
    const callRef = 'call-public-resolve';
    const effectGeneration = 'effect-public-resolve-1';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: rootReal,
        mode: 'result',
        task: null,
        initiatorId: 'initiator-1',
        status: 'cancelling',
        planRevision: 1,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [{
          turnId,
          nodeId: 'node-public-resolve',
          participantId: 'worker-a',
          status: 'effect_unknown',
          callRef,
        }],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
        scheduler: {
          cancelIntents: {
            'cancel-public-resolve': {
              target: {
                runId,
                turnIds: [turnId],
              },
              cancelEffects: {
                [turnId]: {
                  version: 1,
                  owner: 'fixture-adapter',
                  generation: effectGeneration,
                  turnId,
                  callRef,
                  status: 'unknown',
                  acquiredAt: '2026-12-13T00:00:00.000Z',
                  leaseExpiresAt: '2026-12-13T00:01:00.000Z',
                },
              },
              manualResolutions: {},
            },
          },
        },
      },
      cancelled: false,
      cancelling: true,
    });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [
        initiatorBroker(),
        participantBroker('worker-a'),
      ],
      writerInventory: async () => [],
    });

    const malformedResponse = await runMcpCollab({
      root: rootReal,
      action: 'resolve_cancel_effect',
      runId,
      turnId,
      resolution: 'not_entered',
      evidenceIdentifier: 'operator-log-missing-generation',
      confirm: true,
      requestId: 'resolve-cancel-effect-malformed',
    }, handle.brokerTokens.initiator);
    assert.equal(malformedResponse.code, 0, malformedResponse.stderr);
    const malformed = JSON.parse(malformedResponse.response.result.content[0].text);
    assert.equal(malformed.status, 'rejected', JSON.stringify(malformed));
    assert.equal(malformed.code, 'invalid_request', JSON.stringify(malformed));

    const resolutionRequest = {
      root: rootReal,
      action: 'resolve_cancel_effect',
      runId,
      turnId,
      effectGeneration,
      resolution: 'not_entered',
      evidenceIdentifier: 'operator-verified-no-adapter-entry',
      confirm: true,
      requestId: 'resolve-cancel-effect-public-1',
    };
    const unauthorized = await handle.createBrokerClient('participant-worker-a').invoke(resolutionRequest);
    assert.equal(unauthorized.receipt.status, 'rejected', JSON.stringify(unauthorized));
    assert.equal(unauthorized.receipt.code, 'unauthorized', JSON.stringify(unauthorized));

    const resolved = await runCliCollab(
      resolutionRequest,
      handle.brokerTokens.initiator,
    );
    assert.equal(resolved.code, 1, resolved.stderr);
    assert.equal(resolved.receipt.status, 'effect_unknown', JSON.stringify(resolved.receipt));
    assert.equal(
      resolved.receipt.code,
      'cancel_effect_manual_resolution_recorded',
      JSON.stringify(resolved.receipt),
    );

    const replayResponse = await runMcpCollab(
      resolutionRequest,
      handle.brokerTokens.initiator,
    );
    assert.equal(replayResponse.code, 0, replayResponse.stderr);
    const replay = JSON.parse(replayResponse.response.result.content[0].text);
    assert.deepEqual(replay, resolved.receipt);
    const recovered = await store.recover(runId);
    const intent = Object.values(recovered.state.run.scheduler.cancelIntents)[0];
    assert.equal(intent.cancelEffects[turnId], undefined);
    assert.deepEqual(
      intent.manualResolutions[turnId].map((item) => ({
        effectGeneration: item.effectGeneration,
        resolution: item.resolution,
        evidenceIdentifier: item.evidenceIdentifier,
      })),
      [{
        effectGeneration,
        resolution: 'not_entered',
        evidenceIdentifier: 'operator-verified-no-adapter-entry',
      }],
    );
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_settlement_rejects_absent_after_active_binding_is_deleted', async () => {
  const root = await makeRoot();
  await makeManagedWorktreeFixture(root, { task: 'T980' });
  let handle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      COLLAB_BINDING_REL,
    } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
    });
    const client = handle.createBrokerClient('initiator');
    const started = await client.invoke({
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T980',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'cancel-missing-binding-start',
    });
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started));
    const runId = started.receipt.details.runId;

    const bindingPath = path.join(root, COLLAB_BINDING_REL);
    const bindingLedger = JSON.parse(await readFile(bindingPath, 'utf8'));
    bindingLedger.bindings = bindingLedger.bindings.filter((item) => item.runId !== runId);
    await writeFile(bindingPath, `${JSON.stringify(bindingLedger, null, 2)}\n`);

    const request = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'cancel-missing-binding',
    };
    const cancelled = await client.invoke(request);
    assert.equal(cancelled.receipt.status, 'effect_unknown', JSON.stringify(cancelled));
    assert.equal(cancelled.receipt.code, 'binding_settlement_failed');
    assert.equal(cancelled.receipt.details.binding.code, 'binding_history_corrupt');
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.cancelSettlement.status, 'pending');
    assert.notEqual(recovered.state.cancelSettlement.bindingStatus, 'absent');
    assert.equal(recovered.state.run.status, 'cancelled');

    const replay = await client.invoke(request);
    assert.equal(replay.receipt.status, 'effect_unknown', JSON.stringify(replay));
    assert.equal(replay.receipt.code, 'binding_settlement_failed');
    assert.equal(replay.receipt.details.binding.code, 'binding_history_corrupt');
    const afterReplay = await store.recover(runId);
    assert.equal(afterReplay.state.cancelSettlement.status, 'pending');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('binding_publication_arms_its_durable_intent_before_ledger_write', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T985' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-binding-intent-before-publish';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T985',
        status: 'preparing',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const published = await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T985',
      initiatorId: 'initiator-1',
      deriveBinding: async () => {
        const current = await store.recover(runId);
        assert.equal(current.state.rootBindingIntent.status, 'armed');
        assert.deepEqual(
          JSON.parse(await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8')).bindings,
          [],
        );
        return {
          executionRoot: managed.executionRoot,
          executionBranch: 'relay/T985',
          baseSha: managed.baseline,
          claimGeneration: await readClaimGeneration(root, 'T985'),
        };
      },
    });
    assert.equal(published.bindingId, (
      await store.recover(runId)
    ).state.rootBindingIntent.bindingId);
    assert.equal((await store.recover(runId)).state.rootBindingIntent.status, 'published');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('base_era_binding_migrates_idempotently_across_the_state_ledger_gap', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T991' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      readClaimGeneration,
      settleRootBinding,
    } = await load(STORE_MODULE);
    const { collabStoreInternals } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runId = 'run-base-era-binding-migration';
    const bindingId = 'binding-11111111-1111-4111-8111-111111111111';
    const baseBinding = {
      version: 1,
      bindingId,
      runId,
      mode: 'worktree',
      controlRoot: await realpath(root),
      initiatorId: 'initiator-1',
      status: 'active',
      task: 'T991',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T991',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T991'),
      createdAt: '2026-12-13T00:00:00.000Z',
      settledAt: null,
      settleReason: null,
    };
    const bindingPath = path.join(root, COLLAB_BINDING_REL);
    await writeFile(
      bindingPath,
      `${JSON.stringify({ version: 1, bindings: [baseBinding] }, null, 2)}\n`,
      'utf8',
    );
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T991',
        initiatorId: 'initiator-1',
        status: 'preparing',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
        repositoryIdentity: {
          version: 1,
          rootCommits: [managed.baseline],
        },
      },
      rootBindingIntent: undefined,
      rootBindingHistory: undefined,
      acceptedCommands: {},
      cancelled: false,
    });

    const restarted = new CollabStore({ controlRoot: root });
    const migrated = await restarted.initializeRun(runId, {});
    const migratedIntent = migrated.state.rootBindingIntent;
    assert.equal(migratedIntent.bindingId, bindingId);
    assert.equal(migratedIntent.generation, 1);
    assert.equal(migratedIntent.status, 'published');
    assert.deepEqual(migratedIntent.migration, {
      version: 1,
      kind: 'base-era-binding-v1',
      approved: true,
      sourceRecordDigest: collabStoreInternals.digestOf(baseBinding),
    });
    assert.deepEqual(
      migrated.state.rootBindingHistory.map((entry) => entry.status),
      ['published'],
    );
    assert.equal(migrated.state.run.repositoryIdentity.version, 3);

    const migratedLedger = JSON.parse(await readFile(bindingPath, 'utf8'));
    const migratedBinding = migratedLedger.bindings.find((item) => item.runId === runId);
    assert.equal(migratedBinding.generation, 1);
    assert.equal(migratedBinding.schemaVersion, 2);
    assert.deepEqual(migratedBinding.migration, migratedIntent.migration);

    delete migratedBinding.generation;
    delete migratedBinding.schemaVersion;
    delete migratedBinding.migration;
    await writeFile(bindingPath, `${JSON.stringify(migratedLedger, null, 2)}\n`, 'utf8');

    const settled = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T991',
      reason: 'base-era migration crash-gap replay',
      requireCurrentGeneration: true,
    });
    assert.equal(settled.status, 'settled');
    const after = await restarted.recover(runId);
    assert.equal(after.state.rootBindingIntent.status, 'settled');
    assert.deepEqual(
      after.state.rootBindingHistory.map((entry) => entry.status),
      ['published', 'settled'],
    );
    const finalLedger = JSON.parse(await readFile(bindingPath, 'utf8'));
    assert.equal(
      finalLedger.bindings.find((item) => item.runId === runId).generation,
      1,
    );

    const beforeReplay = await restarted.recover(runId);
    const replay = await restarted.initializeRun(runId, {});
    assert.deepEqual(
      replay.state.rootBindingIntent,
      beforeReplay.state.rootBindingIntent,
    );
    assert.deepEqual(
      replay.state.rootBindingHistory,
      beforeReplay.state.rootBindingHistory,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('base_era_binding_migration_rejects_missing_created_at', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T991' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runId = 'run-base-era-binding-missing-created-at';
    const baseBinding = {
      version: 1,
      bindingId: 'binding-11111111-1111-4111-8111-111111111111',
      runId,
      mode: 'worktree',
      controlRoot: await realpath(root),
      initiatorId: 'initiator-1',
      status: 'active',
      task: 'T991',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T991',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T991'),
      settledAt: null,
      settleReason: null,
    };
    const bindingPath = path.join(root, COLLAB_BINDING_REL);
    const bindingBytes = `${JSON.stringify({ version: 1, bindings: [baseBinding] }, null, 2)}\n`;
    await writeFile(bindingPath, bindingBytes, 'utf8');

    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T991',
        initiatorId: 'initiator-1',
        status: 'preparing',
        repositoryIdentity: {
          version: 1,
          rootCommits: [managed.baseline],
        },
      },
      rootBindingIntent: undefined,
      rootBindingHistory: undefined,
      acceptedCommands: {},
      cancelled: false,
    });

    const failed = await new CollabStore({ controlRoot: root })
      .initializeRun(runId, {})
      .then(() => null, (error) => error);
    assert.equal(failed?.code, 'binding_history_corrupt', String(failed?.stack || ''));
    assert.equal(await readFile(bindingPath, 'utf8'), bindingBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('base_era_binding_migration_rejects_invalid_settled_at', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T991' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runId = 'run-base-era-binding-invalid-settled-at';
    const baseBinding = {
      version: 1,
      bindingId: 'binding-22222222-2222-4222-8222-222222222222',
      runId,
      mode: 'worktree',
      controlRoot: await realpath(root),
      initiatorId: 'initiator-1',
      status: 'settled',
      task: 'T991',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T991',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T991'),
      createdAt: '2026-12-13T00:00:00.000Z',
      settledAt: 'not-a-timestamp',
      settleReason: 'fixture completed',
    };
    const bindingPath = path.join(root, COLLAB_BINDING_REL);
    const bindingBytes = `${JSON.stringify({ version: 1, bindings: [baseBinding] }, null, 2)}\n`;
    await writeFile(bindingPath, bindingBytes, 'utf8');

    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T991',
        initiatorId: 'initiator-1',
        status: 'completed',
        repositoryIdentity: {
          version: 1,
          rootCommits: [managed.baseline],
        },
      },
      rootBindingIntent: undefined,
      rootBindingHistory: undefined,
      acceptedCommands: {},
      cancelled: false,
    });

    const failed = await new CollabStore({ controlRoot: root })
      .initializeRun(runId, {})
      .then(() => null, (error) => error);
    assert.equal(failed?.code, 'binding_history_corrupt', String(failed?.stack || ''));
    assert.equal(await readFile(bindingPath, 'utf8'), bindingBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('repository_instance_identity_creation_is_atomic_under_256_way_concurrency', {
  timeout: 60_000,
}, async () => {
  const root = await makeRoot('relay-collab-identity-race-');
  try {
    await execFile('git', ['init', '-q', root]);
    await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await execFile('git', ['-C', root, 'add', '.']);
    await execFile('git', ['-C', root, 'commit', '-qm', 'identity race baseline']);

    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const settled = await Promise.allSettled(
      Array.from({ length: 256 }, (_, index) => {
        const runId = `run-identity-race-${String(index).padStart(3, '0')}`;
        return store.initializeRun(runId, {
          run: {
            runId,
            controlRoot: root,
            mode: 'result',
            task: null,
            status: 'active',
          },
          cancelled: false,
        });
      }),
    );
    const failures = settled
      .filter((result) => result.status === 'rejected')
      .map((result) => ({
        code: result.reason?.code || null,
        message: result.reason?.message || String(result.reason),
      }));
    assert.deepEqual(failures, []);
    const instanceIds = new Set(settled.map((result) => (
      result.value.state.run.repositoryIdentity.cloneInstanceId
    )));
    assert.equal(instanceIds.size, 1, JSON.stringify([...instanceIds]));
    assert.equal(settled[0].value.state.run.repositoryIdentity.version, 3);
    const commonDir = (await execFile('git', ['-C', root, 'rev-parse', '--git-common-dir']))
      .stdout.trim();
    const commonDirReal = await realpath(path.resolve(root, commonDir));
    const identity = JSON.parse(await readFile(
      path.join(commonDirReal, 'relay-mcp-repository-identity.json'),
      'utf8',
    ));
    assert.equal([...instanceIds][0], identity.instanceId);
    assert.deepEqual(
      (await readdir(commonDirReal)).filter((name) => name.includes('.tmp')),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('repository_identity_comparison_is_version_specific', async () => {
  const { collabStoreInternals } = await load(STORE_MODULE);
  const compare = collabStoreInternals.repositoryIdentityMatches;
  const rootA = 'a'.repeat(40);
  const rootB = 'b'.repeat(40);
  const common = `sha256:${'c'.repeat(64)}`;
  const cloneA = '11111111-1111-4111-8111-111111111111';
  const cloneB = '22222222-2222-4222-8222-222222222222';

  assert.equal(compare, typeof compare === 'function' ? compare : () => false);
  assert.equal(compare(
    { version: 1, rootCommits: [rootA] },
    { version: 1, rootCommits: [rootB] },
  ), false);
  assert.equal(compare(
    { version: 2, cloneInstanceId: cloneA, commonDirIdentity: common, rootCommits: [rootA] },
    { version: 2, cloneInstanceId: cloneB, commonDirIdentity: common, rootCommits: [rootA] },
  ), false);
  assert.equal(compare(
    { version: 2, cloneInstanceId: cloneA, commonDirIdentity: common, rootCommits: [rootA] },
    { version: 2, cloneInstanceId: cloneA, commonDirIdentity: common, rootCommits: [rootA] },
  ), true);
  assert.equal(compare(
    { version: 4, rootCommits: [rootA] },
    { version: 4, rootCommits: [rootA] },
  ), false);
});

test('binding_settlement_rejects_terminal_intent_and_history_chain_corruption', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T992' });
  try {
    const {
      CollabStore,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
      settleRootBinding,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runId = 'run-binding-history-state-machine';
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T992',
        initiatorId: 'initiator-1',
        status: 'active',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T992',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T992',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T992'),
    });
    await store.transact(runId, {}, (state) => {
      state.rootBindingIntent.status = 'settled';
      return { state };
    });

    const terminalIntent = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T992',
      reason: 'must reject premature terminal intent',
      requireCurrentGeneration: true,
    }).then(() => null, (error) => error);
    assert.equal(
      terminalIntent?.code,
      'binding_history_corrupt',
      String(terminalIntent?.stack || ''),
    );

    await store.transact(runId, {}, (state) => {
      state.rootBindingIntent.status = 'published';
      state.rootBindingHistory.at(-1).digest = `sha256:${'0'.repeat(64)}`;
      return { state };
    });
    const brokenDigest = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T992',
      reason: 'must reject broken history digest',
      requireCurrentGeneration: true,
    }).then(() => null, (error) => error);
    assert.equal(
      brokenDigest?.code,
      'binding_history_corrupt',
      String(brokenDigest?.stack || ''),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('binding_settlement_rejects_an_active_record_that_diverged_from_its_publication', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T993' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
      settleRootBinding,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runId = 'run-binding-publication-digest';
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T993',
        initiatorId: 'initiator-1',
        status: 'active',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T993',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T993',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T993'),
    });

    const bindingPath = path.join(root, COLLAB_BINDING_REL);
    const bindingLedger = JSON.parse(await readFile(bindingPath, 'utf8'));
    bindingLedger.bindings.find((entry) => entry.runId === runId).initiatorId = 'mutated-initiator';
    await writeFile(bindingPath, `${JSON.stringify(bindingLedger, null, 2)}\n`, { mode: 0o600 });
    const historyBefore = structuredClone(
      (await store.recover(runId)).state.rootBindingHistory,
    );

    const failed = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T993',
      reason: 'must reject changed active evidence',
      requireCurrentGeneration: true,
    }).then(() => null, (error) => error);
    assert.equal(failed?.code, 'binding_history_corrupt', String(failed?.stack || ''));

    const after = await store.recover(runId);
    assert.deepEqual(after.state.rootBindingHistory, historyBefore);
    assert.equal(after.state.rootBindingIntent.status, 'published');
    const activeBinding = JSON.parse(await readFile(bindingPath, 'utf8'))
      .bindings.find((entry) => entry.runId === runId);
    assert.equal(activeBinding.status, 'active');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('claim_refresh_crash_gap_replays_one_refreshed_transition_before_settlement', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T995' });
  const storeModule = await load(STORE_MODULE);
  const {
    CollabStore,
    COLLAB_BINDING_REL,
    ensureBindingLedger,
    publishRootBinding,
    readClaimGeneration,
    refreshRootBindingClaim,
    settleRootBinding,
    collabStoreInternals,
  } = storeModule;
  const originalTransact = CollabStore.prototype.transact;
  let injectedCrash = false;
  try {
    await ensureBindingLedger(root);
    const runId = 'run-claim-refresh-crash-gap';
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T995',
        initiatorId: 'initiator-1',
        status: 'active',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T995',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T995',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T995'),
    });

    const claimPath = path.join(root, '.relay', 'claims', 'T995.lock');
    const claim = JSON.parse(await readFile(claimPath, 'utf8'));
    await writeFile(
      claimPath,
      `${JSON.stringify({ ...claim, token: 'T995-refreshed-claim-token' })}\n`,
      'utf8',
    );

    CollabStore.prototype.transact = async function transactWithRefreshCrash(
      targetRunId,
      options,
      updater,
    ) {
      if (!injectedCrash && targetRunId === runId) {
        injectedCrash = true;
        const error = new Error('simulated crash after claim binding write');
        error.code = 'simulated_refresh_crash';
        throw error;
      }
      return originalTransact.call(this, targetRunId, options, updater);
    };
    const crashed = await refreshRootBindingClaim({
      controlRoot: root,
      runId,
      task: 'T995',
    }).then(() => null, (error) => error);
    assert.equal(crashed?.code, 'simulated_refresh_crash');
    assert.equal(injectedCrash, true);
    CollabStore.prototype.transact = originalTransact;

    const bindingPath = path.join(root, COLLAB_BINDING_REL);
    const bindingBytesAfterCrash = await readFile(bindingPath, 'utf8');
    const afterCrashBinding = JSON.parse(bindingBytesAfterCrash)
      .bindings.find((entry) => entry.runId === runId);
    const afterCrash = await store.recover(runId);
    assert.equal(
      afterCrashBinding.claimGeneration,
      await readClaimGeneration(root, 'T995'),
    );
    assert.equal(afterCrash.state.rootBindingIntent.status, 'published');
    assert.deepEqual(
      afterCrash.state.rootBindingHistory.map((entry) => entry.status),
      ['armed', 'published'],
    );

    const tampered = JSON.parse(bindingBytesAfterCrash);
    tampered.bindings.find((entry) => entry.runId === runId).createdAt =
      '2000-01-01T00:00:00.000Z';
    await writeFile(bindingPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    const rejected = await refreshRootBindingClaim({
      controlRoot: root,
      runId,
      task: 'T995',
    }).then(() => null, (error) => error);
    assert.equal(
      rejected?.code,
      'binding_history_corrupt',
      String(rejected?.stack || ''),
    );
    await writeFile(bindingPath, bindingBytesAfterCrash, 'utf8');

    const refreshed = await refreshRootBindingClaim({
      controlRoot: root,
      runId,
      task: 'T995',
    });
    assert.equal(refreshed.claimGeneration, afterCrashBinding.claimGeneration);
    const afterRetry = await store.recover(runId);
    assert.equal(afterRetry.state.rootBindingIntent.status, 'refreshed');
    assert.deepEqual(
      afterRetry.state.rootBindingHistory.map((entry) => entry.status),
      ['armed', 'published', 'refreshed'],
    );
    assert.equal(
      afterRetry.state.rootBindingHistory.at(-1).recordDigest,
      collabStoreInternals.digestOf(afterCrashBinding),
    );

    await refreshRootBindingClaim({
      controlRoot: root,
      runId,
      task: 'T995',
    });
    const afterRefreshReplay = await store.recover(runId);
    assert.equal(
      afterRefreshReplay.state.rootBindingHistory
        .filter((entry) => entry.status === 'refreshed')
        .length,
      1,
    );

    const settled = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T995',
      reason: 'claim refresh crash gap repaired',
      requireCurrentGeneration: true,
    });
    assert.equal(settled.status, 'settled');
    const afterSettlement = await store.recover(runId);
    assert.deepEqual(
      afterSettlement.state.rootBindingHistory.map((entry) => entry.status),
      ['armed', 'published', 'refreshed', 'settled'],
    );
  } finally {
    CollabStore.prototype.transact = originalTransact;
    await rm(root, { recursive: true, force: true });
  }
});

test('binding_absence_requires_never_armed_intent_and_replays_idempotently', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      ensureBindingLedger,
      settleRootBinding,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-binding-never-armed';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T986',
        status: 'preparing',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const absent = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T986',
      allowMissing: true,
    });
    assert.equal(absent.status, 'absent');
    assert.equal(absent.replayed, false);
    const replay = await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T986',
      allowMissing: true,
    });
    assert.deepEqual(
      { ...replay, replayed: false },
      absent,
    );
    assert.equal(replay.replayed, true);
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.rootBindingIntent.status, 'absent');
    assert.deepEqual(
      recovered.state.rootBindingHistory.map((entry) => entry.status),
      ['absent'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelled_turn_requires_structured_terminal_proof_before_settlement', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-terminal-proof';
    const turnId = 'turn-terminal-proof';
    const callRef = 'call-terminal-proof';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: { version: 1, participants: [participant] },
        participants: [participant],
        nodes: [{
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          status: 'cancelled',
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        }],
        turns: [{
          turnId,
          nodeId: 'node-a',
          nodeRevision: 1,
          participantId: 'worker-a',
          attempt: 1,
          status: 'cancelled',
          callRef,
          terminationEvidence: { status: 'terminated' },
        }],
        messages: [],
        results: [],
        candidates: [],
        status: 'cancelled',
        blocked: null,
      },
      cancelled: true,
    });
    const adapter = createSyntheticAdapter({ adapterId: 'synthetic' });
    adapter.setStateProbe((observedCallRef) => ({
      ok: true,
      status: 'terminated',
      callRef: observedCallRef,
      evidence: {
        turnId,
        terminalStatus: 'terminated',
      },
      termination: {
        exited: true,
        reason: 'operator verified process exit',
      },
    }));
    const scheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    const first = await scheduler.reconcileCancelledTurns(runId);
    assert.equal(first.status, 'completed', JSON.stringify(first));
    assert.equal(
      adapter.events.filter((event) => event.type === 'probeTurn').length,
      1,
    );
    const recovered = await store.recover(runId);
    const proof = recovered.state.run.turns[0].terminationEvidence;
    assert.equal(proof.version, 2);
    assert.equal(proof.runId, runId);
    assert.equal(proof.turnId, turnId);
    assert.equal(proof.callRef, callRef);
    assert.equal(proof.dispatchId, null);
    assert.equal(proof.effectGeneration, null);
    assert.equal(proof.status, 'terminated');
    assert.deepEqual(proof.terminal, {
      version: 1,
      source: 'provider',
      identifier: `synthetic:${callRef}`,
      terminalStatus: 'terminated',
    });
    assert.equal(proof.termination.exited, true);
    assert.equal(proof.termination.source, 'provider');
    assert.equal(proof.termination.terminalStatus, 'terminated');
    assert.equal(proof.isolation, null);
    assert.match(proof.digest, /^sha256:[a-f0-9]{64}$/);

    const repeated = await scheduler.reconcileCancelledTurns(runId);
    assert.equal(repeated.status, 'completed', JSON.stringify(repeated));
    assert.equal(
      adapter.events.filter((event) => event.type === 'probeTurn').length,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_replay_claims_one_durable_effect_and_probes_only', { timeout: 30_000 }, async () => {
  const root = await makeRoot();
  const entered = deferred();
  const release = deferred();
  let cancelCalls = 0;
  let probeCalls = 0;
  let firstCancellation = null;
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-cancel-effect-single-flight';
    const turnId = 'turn-cancel-effect-single-flight';
    const callRef = 'call-cancel-effect-single-flight';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: {
          version: 1,
          participants: [participant],
          allowedModes: ['result'],
        },
        participants: [participant],
        nodes: [{
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          status: 'active',
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        }],
        turns: [{
          turnId,
          nodeId: 'node-a',
          nodeRevision: 1,
          participantId: 'worker-a',
          attempt: 1,
          status: 'active',
          callRef,
        }],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    const adapter = createSyntheticAdapter({ adapterId: 'synthetic' });
    adapter.cancelTurn = async (turn) => {
      cancelCalls += 1;
      if (cancelCalls === 1) {
        entered.resolve();
        await release.promise;
      }
      return {
        status: 'unknown',
        callRef: turn.callRef,
        evidence: 'fixture cancellation remains in flight',
      };
    };
    adapter.setStateProbe((observedCallRef) => {
      probeCalls += 1;
      return {
        status: 'unknown',
        callRef: observedCallRef,
        evidence: {
          turnId,
          terminalStatus: 'unknown',
        },
      };
    });
    const identity = {
      kind: 'initiator',
      id: 'initiator-1',
      authenticated: true,
    };
    const request = {
      requestId: 'cancel-effect-single-flight',
    };
    const firstScheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    firstCancellation = firstScheduler.cancel(runId, {
      ...request,
      identity,
    });
    await entered.promise;

    const persisted = await store.recover(runId);
    const cancelIntents = Object.values(
      persisted.state.run.scheduler.cancelIntents || {},
    );
    assert.equal(cancelIntents.length, 1);
    const effect = cancelIntents[0].cancelEffects?.[turnId];
    assert.equal(effect?.version, 1);
    assert.equal(effect?.owner, firstScheduler.runnerId);
    assert.equal(effect?.turnId, turnId);
    assert.equal(effect?.callRef, callRef);
    assert.equal(effect?.status, 'in_flight');
    assert.match(effect?.generation, /^[0-9a-f-]{36}$/);
    assert.equal(Number.isNaN(Date.parse(effect?.acquiredAt)), false);
    assert.equal(Number.isNaN(Date.parse(effect?.leaseExpiresAt)), false);

    const replayScheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    const replay = await replayScheduler.cancel(runId, {
      ...request,
      identity,
    });
    assert.notEqual(replay.status, 'completed', JSON.stringify(replay));
    assert.equal(cancelCalls, 1);
    assert.ok(probeCalls >= 1);

    release.resolve();
    const firstResult = await firstCancellation;
    firstCancellation = null;
    assert.notEqual(firstResult.status, 'completed', JSON.stringify(firstResult));
  } finally {
    release.resolve();
    if (firstCancellation) await firstCancellation.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_restart_probes_a_persisted_effect_and_never_reissues_it', { timeout: 30_000 }, async () => {
  const root = await makeRoot();
  const entered = deferred();
  const release = deferred();
  let cancelCalls = 0;
  let probeCalls = 0;
  let firstCancellation = null;
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-cancel-effect-restart';
    const turnId = 'turn-cancel-effect-restart';
    const callRef = 'call-cancel-effect-restart';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: {
          version: 1,
          participants: [participant],
          allowedModes: ['result'],
        },
        participants: [participant],
        nodes: [{
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          status: 'active',
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        }],
        turns: [{
          turnId,
          nodeId: 'node-a',
          nodeRevision: 1,
          participantId: 'worker-a',
          attempt: 1,
          status: 'active',
          callRef,
        }],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    const adapter = createSyntheticAdapter({ adapterId: 'synthetic' });
    adapter.cancelTurn = async (turn) => {
      cancelCalls += 1;
      entered.resolve();
      await release.promise;
      return {
        status: 'unknown',
        callRef: turn.callRef,
        evidence: 'fixture process stopped after cancel entered',
      };
    };
    adapter.setStateProbe((observedCallRef) => {
      probeCalls += 1;
      return {
        status: 'unknown',
        callRef: observedCallRef,
        evidence: {
          turnId,
          terminalStatus: 'unknown',
        },
      };
    });
    const identity = {
      kind: 'initiator',
      id: 'initiator-1',
      authenticated: true,
    };
    const request = {
      requestId: 'cancel-effect-restart',
    };
    const firstScheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    firstCancellation = firstScheduler.cancel(runId, {
      ...request,
      identity,
    });
    await entered.promise;

    const beforeRestart = await store.recover(runId);
    const effect = Object.values(
      beforeRestart.state.run.scheduler.cancelIntents || {},
    )[0]?.cancelEffects?.[turnId];
    assert.equal(effect?.owner, firstScheduler.runnerId);
    assert.equal(effect?.status, 'in_flight');

    const restartedScheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    const restartWhileUnknown = await restartedScheduler.cancel(runId, {
      ...request,
      identity,
    });
    assert.notEqual(
      restartWhileUnknown.status,
      'completed',
      JSON.stringify(restartWhileUnknown),
    );
    assert.equal(cancelCalls, 1);
    assert.ok(probeCalls >= 1);

    release.resolve();
    await firstCancellation;
    firstCancellation = null;
    adapter.setStateProbe((observedCallRef) => {
      probeCalls += 1;
      return {
        ok: true,
        status: 'terminated',
        callRef: observedCallRef,
        evidence: {
          turnId,
          terminalStatus: 'terminated',
        },
        termination: {
          exited: true,
          reason: 'fixture termination observed after restart',
        },
      };
    });
    const completed = await restartedScheduler.cancel(runId, {
      ...request,
      identity,
    });
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(cancelCalls, 1);
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.run.status, 'cancelled');
    assert.equal(recovered.state.run.turns[0].terminationEvidence.status, 'terminated');
  } finally {
    release.resolve();
    if (firstCancellation) await firstCancellation.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_effect_generation_replacement_blocks_terminal_commit', { timeout: 30_000 }, async () => {
  const root = await makeRoot();
  const entered = deferred();
  const release = deferred();
  let cancellation = null;
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-cancel-effect-generation-cas';
    const turnId = 'turn-cancel-effect-generation-cas';
    const callRef = 'call-cancel-effect-generation-cas';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: {
          version: 1,
          participants: [participant],
          allowedModes: ['result'],
        },
        participants: [participant],
        nodes: [{
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          status: 'active',
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        }],
        turns: [{
          turnId,
          nodeId: 'node-a',
          nodeRevision: 1,
          participantId: 'worker-a',
          attempt: 1,
          status: 'active',
          callRef,
        }],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    const adapter = createSyntheticAdapter({ adapterId: 'synthetic' });
    adapter.cancelTurn = async (turn) => {
      entered.resolve();
      await release.promise;
      return {
        ok: true,
        status: 'terminated',
        callRef: turn.callRef,
        turn: {
          turnId,
          callRef: turn.callRef,
        },
        termination: {
          exited: true,
          reason: 'fixture terminal result arrived after effect replacement',
        },
      };
    };
    const scheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    cancellation = scheduler.cancel(runId, {
      requestId: 'cancel-effect-generation-cas',
      identity: {
        kind: 'initiator',
        id: 'initiator-1',
        authenticated: true,
      },
    });
    await entered.promise;

    await store.transact(runId, {}, (state) => {
      const intent = Object.values(
        state.run.scheduler.cancelIntents || {},
      )[0];
      intent.cancelEffects[turnId].generation = 'replacement-effect-generation';
      return { state };
    });
    release.resolve();
    const result = await cancellation;
    cancellation = null;
    assert.equal(result.status, 'blocked', JSON.stringify(result));
    assert.equal(result.blocked?.code, 'cancel_effect_identity_conflict');
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.run.status, 'cancelling');
    assert.notEqual(recovered.state.cancelled, true);
    assert.equal(
      recovered.state.run.scheduler.cancelIntents &&
        Object.values(recovered.state.run.scheduler.cancelIntents)[0]
          .cancelEffects[turnId].generation,
      'replacement-effect-generation',
    );
  } finally {
    release.resolve();
    if (cancellation) await cancellation.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_without_a_persisted_effect_attempt_can_enter_once_after_binding', async () => {
  const root = await makeRoot();
  let cancelCalls = 0;
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const { CollabScheduler } = await load(SCHEDULER_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-cancel-before-effect-attempt';
    const turnId = 'turn-cancel-before-effect-attempt';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        constraints: {
          version: 1,
          participants: [participant],
          allowedModes: ['result'],
        },
        participants: [participant],
        nodes: [{
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          status: 'active',
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        }],
        turns: [{
          turnId,
          nodeId: 'node-a',
          nodeRevision: 1,
          participantId: 'worker-a',
          attempt: 1,
          status: 'active',
          callRef: null,
        }],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    const adapter = createSyntheticAdapter({ adapterId: 'synthetic' });
    adapter.cancelTurn = async (turn) => {
      cancelCalls += 1;
      return {
        ok: true,
        status: 'terminated',
        callRef: turn.callRef,
        evidence: {
          turnId,
          terminalStatus: 'terminated',
        },
        turn: {
          turnId,
          callRef: turn.callRef,
        },
        termination: {
          exited: true,
          reason: 'fixture terminated',
        },
      };
    };
    const identity = {
      kind: 'initiator',
      id: 'initiator-1',
      authenticated: true,
    };
    const request = {
      requestId: 'cancel-before-effect-attempt',
    };
    const scheduler = new CollabScheduler({
      store,
      adapters: { 'worker-a': adapter },
    });
    const blocked = await scheduler.cancel(runId, {
      ...request,
      identity,
    });
    assert.notEqual(blocked.status, 'completed', JSON.stringify(blocked));
    assert.equal(cancelCalls, 0);
    const beforeBinding = await store.recover(runId);
    const intent = Object.values(
      beforeBinding.state.run.scheduler.cancelIntents || {},
    )[0];
    assert.equal(intent?.cancelEffects?.[turnId], undefined);

    await store.transact(runId, {}, (state) => {
      state.run.turns[0].callRef = 'call-bound-after-restart';
      return { state };
    });
    const completed = await scheduler.cancel(runId, {
      ...request,
      identity,
    });
    assert.equal(completed.status, 'completed', JSON.stringify(completed));
    assert.equal(cancelCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_settlement_recovers_missing_termination_evidence_after_restart', { timeout: 30_000 }, async () => {
  const root = await makeRoot();
  await makeManagedWorktreeFixture(root, { task: 'T982' });
  let firstHandle = null;
  let conflictHandle = null;
  let restartedHandle = null;
  const startedTurn = deferred();
  const releaseTurn = deferred();
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore, COLLAB_BINDING_REL } = await load(STORE_MODULE);
    const adapter = createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async () => {
        startedTurn.resolve();
        await releaseTurn.promise;
        return { outcome: 'propose', body: { stale: true } };
      },
    });
    adapter.cancelTurn = async (turn) => {
      releaseTurn.resolve();
      return {
        ok: false,
        status: 'unknown',
        callRef: turn.callRef,
        evidence: 'fixture cancellation remains unknown',
      };
    };
    const store = new CollabStore({ controlRoot: root });
    firstHandle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': adapter },
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const firstClient = firstHandle.createBrokerClient('initiator');
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    }];
    const started = await firstClient.invoke({
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T982',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'cancel-missing-evidence-start',
    });
    assert.equal(started.receipt?.status, 'accepted', JSON.stringify(started));
    const runId = started.receipt.details.runId;
    const planned = await firstClient.invoke({
      root: await realpath(root),
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes: [{
        nodeId: 'node-a',
        participantId: 'worker-a',
        role: 'worker',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: [],
        inputRefs: [],
        writeScope: [],
      }],
      requestId: 'cancel-missing-evidence-plan',
    });
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned));
    await startedTurn.promise;
    const cancelRequest = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'cancel-missing-evidence',
    };
    const firstCancel = await firstClient.invoke(cancelRequest);
    assert.equal(firstCancel.receipt.status, 'effect_unknown', JSON.stringify(firstCancel));

    const beforeRestart = await store.recover(runId);
    const turn = beforeRestart.state.run.turns[0];
    await store.transact(runId, {}, (state) => {
      const currentTurn = state.run.turns.find((item) => item.turnId === turn.turnId);
      const currentNode = state.run.nodes.find((item) => item.nodeId === currentTurn.nodeId);
      state.cancelling = false;
      state.cancelled = true;
      state.run.status = 'cancelled';
      currentTurn.status = 'cancelled';
      currentTurn.terminationEvidence = null;
      if (currentNode) currentNode.status = 'cancelled';
      state.cancelSettlement.status = 'pending';
      state.cancelSettlement.lastError = {
        code: 'cancel_termination_unknown',
        message: 'fixture crash before termination evidence was persisted',
      };
      return {
        state,
        events: [{ type: 'fixture_cancel_terminal_without_evidence' }],
      };
    });
    const pausedCancel = await firstClient.invoke(cancelRequest);
    assert.equal(pausedCancel.receipt.status, 'effect_unknown', JSON.stringify(pausedCancel));
    assert.equal(
      pausedCancel.receipt.details.binding.code,
      'cancel_termination_unknown',
      JSON.stringify(pausedCancel),
    );
    await firstHandle.close();
    firstHandle = null;

    adapter.setStateProbe((callRef) => ({
      ok: true,
      status: 'terminated',
      callRef: `wrong-${callRef}`,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'terminated',
      },
      termination: {
        exited: true,
        reason: 'fixture termination observed after restart',
      },
    }));
    const conflictStore = new CollabStore({ controlRoot: root });
    conflictHandle = await startCoordinator({
      controlRoot: root,
      store: conflictStore,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': adapter },
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const stillPending = await conflictStore.recover(runId);
    assert.equal(stillPending.state.cancelSettlement.status, 'pending');
    assert.equal(
      stillPending.state.cancelSettlement.lastError.code,
      'cancel_termination_unknown',
    );
    assert.equal(
      JSON.parse(await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'))
        .bindings.find((item) => item.runId === runId)?.status,
      'active',
    );
    await conflictHandle.close();
    conflictHandle = null;

    adapter.setStateProbe((callRef) => ({
      ok: true,
      status: 'terminated',
      callRef,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'terminated',
      },
      termination: {
        exited: true,
        reason: 'fixture termination observed after restart',
      },
    }));
    const restartedStore = new CollabStore({ controlRoot: root });
    restartedHandle = await startCoordinator({
      controlRoot: root,
      store: restartedStore,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': adapter },
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });

    const recovered = await restartedStore.recover(runId);
    assert.equal(recovered.state.cancelSettlement.status, 'settled', JSON.stringify(recovered.state.cancelSettlement));
    assert.equal(recovered.state.cancelSettlement.bindingStatus, 'settled');
    assert.equal(
      recovered.state.run.turns[0].terminationEvidence.status,
      'terminated',
    );
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    const settled = bindings.filter((item) => item.runId === runId && item.status === 'settled');
    assert.equal(settled.length, 1);
    const settledAt = settled[0].settledAt;
    assert.equal(recovered.state.cancelSettlement.settledAt, settledAt);

    const replay = await restartedHandle.createBrokerClient('initiator').invoke(cancelRequest);
    assert.equal(replay.receipt.status, 'completed', JSON.stringify(replay));
    assert.deepEqual(replay.receipt, recovered.state.cancelSettlement.receipt);
    const eventsAfterReplay = adapter.events.length;
    const repeated = await restartedHandle.createBrokerClient('initiator').invoke(cancelRequest);
    assert.deepEqual(repeated.receipt, replay.receipt);
    assert.equal(adapter.events.length, eventsAfterReplay);
    assert.equal(adapter.calls, 1);
    const finalBindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      finalBindings.filter((item) => item.runId === runId && item.status === 'settled').length,
      1,
    );
    assert.equal(finalBindings.find((item) => item.runId === runId)?.settledAt, settledAt);
  } finally {
    releaseTurn.resolve();
    if (firstHandle) await firstHandle.close().catch(() => {});
    if (conflictHandle) await conflictHandle.close().catch(() => {});
    if (restartedHandle) await restartedHandle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_replay_after_restart_consumes_new_termination_probe', { timeout: 30_000 }, async () => {
  const root = await makeRoot();
  await makeManagedWorktreeFixture(root, { task: 'T983' });
  let firstHandle = null;
  let restartedHandle = null;
  const startedTurn = deferred();
  const releaseTurn = deferred();
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore, COLLAB_BINDING_REL } = await load(STORE_MODULE);
    const adapter = createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async () => {
        startedTurn.resolve();
        await releaseTurn.promise;
        return { outcome: 'propose', body: { stale: true } };
      },
    });
    adapter.cancelTurn = async (turn) => {
      releaseTurn.resolve();
      return {
        ok: false,
        status: 'unknown',
        callRef: turn.callRef,
        evidence: 'fixture cancellation remains unknown',
      };
    };
    const store = new CollabStore({ controlRoot: root });
    firstHandle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': adapter },
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const firstClient = firstHandle.createBrokerClient('initiator');
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    }];
    const started = await firstClient.invoke({
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T983',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'cancel-probe-restart-start',
    });
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started));
    const runId = started.receipt.details.runId;
    const planned = await firstClient.invoke({
      root: await realpath(root),
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes: [{
        nodeId: 'node-a',
        participantId: 'worker-a',
        role: 'worker',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: [],
        inputRefs: [],
        writeScope: [],
      }],
      requestId: 'cancel-probe-restart-plan',
    });
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned));
    await startedTurn.promise;
    const cancelRequest = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'cancel-probe-restart',
    };
    const firstCancel = await firstClient.invoke(cancelRequest);
    assert.equal(firstCancel.receipt.status, 'effect_unknown', JSON.stringify(firstCancel));
    const pending = await store.recover(runId);
    const turn = pending.state.run.turns[0];
    assert.equal(turn.status, 'effect_unknown');
    assert.equal(pending.state.cancelSettlement.status, 'pending');
    await firstHandle.close();
    firstHandle = null;

    adapter.setStateProbe((callRef) => ({
      ok: true,
      status: 'terminated',
      callRef,
      evidence: {
        turnId: turn.turnId,
        terminalStatus: 'terminated',
      },
      termination: {
        exited: true,
        reason: 'fixture termination arrived before restart',
      },
    }));
    const restartedStore = new CollabStore({ controlRoot: root });
    restartedHandle = await startCoordinator({
      controlRoot: root,
      store: restartedStore,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': adapter },
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const recovered = await restartedStore.recover(runId);
    assert.equal(recovered.state.run.turns[0].status, 'cancelled');
    assert.equal(recovered.state.run.turns[0].terminationEvidence.status, 'terminated');
    assert.equal(recovered.state.cancelSettlement.status, 'settled');
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.filter((item) => item.runId === runId && item.status === 'settled').length,
      1,
    );

    const replay = await restartedHandle.createBrokerClient('initiator').invoke(cancelRequest);
    assert.equal(replay.receipt.status, 'completed', JSON.stringify(replay));
    const eventCount = adapter.events.length;
    const duplicate = await restartedHandle.createBrokerClient('initiator').invoke(cancelRequest);
    assert.deepEqual(duplicate.receipt, replay.receipt);
    assert.equal(adapter.events.length, eventCount);
    assert.equal(adapter.calls, 1);
  } finally {
    releaseTurn.resolve();
    if (firstHandle) await firstHandle.close().catch(() => {});
    if (restartedHandle) await restartedHandle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('first_pending_cancel_settlement_request_is_immutable', {
  timeout: 30_000,
}, async () => {
  const root = await makeRoot();
  await makeManagedWorktreeFixture(root, { task: 'T993' });
  let handle = null;
  const startedTurn = deferred();
  const releaseTurn = deferred();
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const {
      CollabStore,
      COLLAB_SETTLEMENT_INDEX_REL,
    } = await load(STORE_MODULE);
    const adapter = createSyntheticAdapter({
      adapterId: 'synthetic',
      script: async () => {
        startedTurn.resolve();
        await releaseTurn.promise;
        return { outcome: 'propose', body: { stale: true } };
      },
    });
    let cancelCalls = 0;
    adapter.cancelTurn = async (turn) => {
      cancelCalls += 1;
      return {
        status: 'unknown',
        callRef: turn.callRef,
        message: 'fixture cancellation remains pending',
      };
    };
    adapter.setStateProbe((callRef) => ({
      status: 'unknown',
      callRef,
      evidence: {
        turnId: 'turn-n1',
        terminalStatus: 'unknown',
      },
    }));
    const store = new CollabStore({ controlRoot: root });
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': adapter },
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const client = handle.createBrokerClient('initiator');
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    }];
    const started = await client.invoke({
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T993',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'immutable-settlement-start',
    });
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started));
    const runId = started.receipt.details.runId;
    const planned = await client.invoke({
      root: await realpath(root),
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes: [{
        nodeId: 'node-a',
        participantId: 'worker-a',
        role: 'worker',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: [],
        inputRefs: [],
        writeScope: [],
      }],
      requestId: 'immutable-settlement-plan',
    });
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned));
    await startedTurn.promise;

    const firstRequest = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'cancel-settlement-first-request',
    };
    const first = await client.invoke(firstRequest);
    assert.equal(first?.receipt?.status, 'effect_unknown', JSON.stringify(first));
    const afterFirst = await store.recover(runId);
    assert.equal(afterFirst.state.cancelSettlement.status, 'pending');
    assert.equal(
      afterFirst.state.cancelSettlement.requestId,
      firstRequest.requestId,
    );
    const firstIndex = JSON.parse(await readFile(
      path.join(root, COLLAB_SETTLEMENT_INDEX_REL),
      'utf8',
    ));
    assert.equal(firstIndex.entries.length, 1);
    assert.equal(firstIndex.entries[0].runId, runId);
    assert.equal(firstIndex.entries[0].requestId, firstRequest.requestId);
    assert.equal(firstIndex.entries[0].requestDigest, afterFirst.state.cancelSettlement.requestDigest);
    await rm(path.join(root, COLLAB_SETTLEMENT_INDEX_REL));

    const second = await client.invoke({
      ...firstRequest,
      requestId: 'cancel-settlement-second-request',
    });
    assert.equal(second.receipt.status, 'rejected', JSON.stringify(second));
    assert.equal(second.receipt.code, 'cancel_settlement_conflict');
    const afterSecond = await store.recover(runId);
    assert.equal(afterSecond.state.cancelSettlement.status, 'pending');
    assert.equal(
      afterSecond.state.cancelSettlement.requestId,
      firstRequest.requestId,
    );
    assert.equal(
      afterSecond.state.cancelSettlement.requestDigest,
      afterFirst.state.cancelSettlement.requestDigest,
    );
    assert.deepEqual(
      afterSecond.state.cancelSettlement.request,
      firstRequest,
    );
    const repairedIndex = JSON.parse(await readFile(
      path.join(root, COLLAB_SETTLEMENT_INDEX_REL),
      'utf8',
    ));
    assert.equal(repairedIndex.entries.length, 1);
    assert.equal(repairedIndex.entries[0].requestId, firstRequest.requestId);
    assert.equal(
      repairedIndex.entries[0].requestDigest,
      afterFirst.state.cancelSettlement.requestDigest,
    );
    assert.equal(cancelCalls, 1);
  } finally {
    releaseTurn.resolve();
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_settlement_restart_fails_closed_on_corrupt_control_ledger', async () => {
  const root = await makeRoot();
  await makeManagedWorktreeFixture(root, { task: 'T984' });
  let firstHandle = null;
  let restartedHandle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    firstHandle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const started = await firstHandle.createBrokerClient('initiator').invoke({
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T984',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'corrupt-control-ledger-start',
    });
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started));
    const runId = started.receipt.details.runId;
    await store.transact(runId, {}, (state) => {
      state.cancelled = true;
      state.run.status = 'cancelled';
      state.cancelSettlement = {
        version: 1,
        requestId: 'corrupt-control-ledger-cancel',
        requestDigest: 'fixture-request-digest',
        status: 'pending',
        request: {
          root: state.run.controlRoot,
          action: 'cancel',
          runId,
          requestId: 'corrupt-control-ledger-cancel',
        },
      };
      return {
        state,
        events: [{ type: 'fixture_pending_cancel_settlement' }],
      };
    });
    await firstHandle.close();
    firstHandle = null;

    const controlDir = await store.runDir('coordinator-control');
    const controlLedger = path.join(controlDir, 'ledger.log');
    const before = await stat(controlLedger);
    await truncate(controlLedger, Number(before.size) - 1);

    const restartedStore = new CollabStore({ controlRoot: root });
    const restart = await startCoordinator({
      controlRoot: root,
      store: restartedStore,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    }).then(
      (handle) => ({ handle }),
      (error) => ({ error }),
    );
    restartedHandle = restart.handle || null;
    assert.equal(
      restart.error?.code,
      'committed_history_corrupt',
      'coordinator start must not ignore pending cancel settlement recovery when its control ledger is corrupt',
    );
  } finally {
    if (firstHandle) await firstHandle.close().catch(() => {});
    if (restartedHandle) await restartedHandle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_restart_completes_staged_finalizer_before_binding_settlement', async () => {
  const root = await makeRoot();
  await makeManagedWorktreeFixture(root, { task: 'T987' });
  let firstHandle = null;
  let restartedHandle = null;
  try {
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore, COLLAB_BINDING_REL } = await load(STORE_MODULE);
    const { collabRequestDigest } = await load(CONTRACT_MODULE);
    const store = new CollabStore({ controlRoot: root });
    firstHandle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const started = await firstHandle.createBrokerClient('initiator').invoke({
      root: await realpath(root),
      action: 'start',
      mode: 'worktree',
      task: 'T987',
      constraints: {
        version: 1,
        participants: [{
          participantId: 'worker-a',
          adapterId: 'synthetic',
          role: 'worker',
          writeScope: [],
        }],
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'finalizer-restart-start',
    });
    assert.equal(started.receipt.status, 'accepted', JSON.stringify(started));
    const runId = started.receipt.details.runId;
    const settlementRequest = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'finalizer-restart-cancel',
    };
    await store.transact(runId, {}, (state) => {
      state.cancelled = true;
      state.cancelling = false;
      state.run.status = 'cancelled';
      state.finalize = {
        version: 1,
        finalizeId: 'finalize-staged-before-restart',
        status: 'prepared',
      };
      state.cancelSettlement = {
        version: 1,
        requestId: settlementRequest.requestId,
        requestDigest: collabRequestDigest(settlementRequest),
        status: 'pending',
        request: settlementRequest,
      };
      return {
        state,
        events: [{ type: 'fixture_scheduler_cancelled_before_finalizer' }],
      };
    });
    await firstHandle.close();
    firstHandle = null;

    const restartedStore = new CollabStore({ controlRoot: root });
    restartedHandle = await startCoordinator({
      controlRoot: root,
      store: restartedStore,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const recovered = await restartedStore.recover(runId);
    assert.equal(recovered.state.finalize.status, 'cancelled');
    assert.equal(
      recovered.state.cancelSettlement.status,
      'settled',
      JSON.stringify(recovered.state.cancelSettlement),
    );
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.filter((item) => item.runId === runId && item.status === 'settled').length,
      1,
    );
  } finally {
    if (firstHandle) await firstHandle.close().catch(() => {});
    if (restartedHandle) await restartedHandle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_census_recovers_a_run_without_start_intent', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T988' });
  let handle = null;
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { collabRequestDigest } = await load(CONTRACT_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-pending-without-start-intent';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T988',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: { version: 1, participants: [participant] },
        participants: [participant],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T988',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T988',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T988'),
    });
    const request = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'census-cancel-without-start-intent',
    };
    await store.transact(runId, {}, (state) => {
      state.cancelled = true;
      state.cancelling = false;
      state.run.status = 'cancelled';
      state.cancelSettlement = {
        version: 1,
        requestId: request.requestId,
        requestDigest: collabRequestDigest(request),
        status: 'pending',
        request,
      };
      return {
        state,
        events: [{ type: 'fixture_pending_without_start_intent' }],
      };
    });

    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.cancelSettlement.status, 'settled');
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.filter((item) => item.runId === runId && item.status === 'settled').length,
      1,
    );
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_census_seeds_state_from_the_durable_index_gap', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T990' });
  let handle = null;
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
      recordSettlementIndexEntry,
    } = await load(STORE_MODULE);
    const { collabRequestDigest } = await load(CONTRACT_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-index-before-settlement-state';
    const participant = {
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    };
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T990',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: { version: 1, participants: [participant] },
        participants: [participant],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T990',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T990',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T990'),
    });
    const request = {
      root: await realpath(root),
      action: 'cancel',
      runId,
      requestId: 'census-index-state-gap',
    };
    await recordSettlementIndexEntry({
      controlRoot: root,
      runId,
      request,
      requestDigest: collabRequestDigest(request),
      status: 'pending',
    });
    const before = await store.recover(runId);
    assert.equal(before.state.cancelSettlement, undefined);

    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    });
    const recovered = await store.recover(runId);
    assert.equal(
      recovered.state.cancelSettlement?.status,
      'settled',
      JSON.stringify(recovered.state.cancelSettlement),
    );
    assert.equal(
      recovered.state.cancelSettlement.requestId,
      request.requestId,
    );
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.filter((item) => item.runId === runId && item.status === 'settled').length,
      1,
    );
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('pending_cancel_census_fails_closed_on_a_bound_corrupt_run', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T989' });
  let handle = null;
  try {
    const {
      CollabStore,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-corrupt-census-binding';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T989',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T989',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T989',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T989'),
    });
    const runDir = await store.runDir(runId);
    await truncate(path.join(runDir, 'ledger.log'), 1);

    const startup = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    }).then(
      (startedHandle) => ({ startedHandle }),
      (error) => ({ error }),
    );
    handle = startup.startedHandle || null;
    assert.equal(
      startup.error?.code,
      'binding_recovery_census_failed',
      String(startup.error?.stack || ''),
    );
    assert.equal(startup.error?.runId, runId);
    assert.equal(startup.error?.cause?.code, 'committed_history_corrupt');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_settlement_census_ignores_unrelated_corrupt_runs', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const {
      CollabStore,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const unrelatedRunId = 'run-unrelated-corrupt-census';
    await store.initializeRun(unrelatedRunId, {
      run: {
        runId: unrelatedRunId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      cancelled: false,
    });
    const unrelatedDir = await store.runDir(unrelatedRunId);
    await truncate(path.join(unrelatedDir, 'ledger.log'), 1);

    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      writerInventory: async () => [],
    });
    assert.ok(handle);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_settlement_census_fails_closed_for_an_active_binding_with_no_run', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T994' });
  try {
    const {
      CollabStore,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-active-binding-without-ledger';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T994',
        initiatorId: 'initiator-1',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        status: 'active',
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T994',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T994',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T994'),
    });
    await rm(await store.runDir(runId), { recursive: true, force: true });

    const startup = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
      worktreeManager: syntheticWorktreeManagerFor(root),
      writerInventory: async () => [],
    }).then((started) => ({ started }), (error) => ({ error }));
    if (startup.started) await startup.started.close().catch(() => {});
    assert.equal(
      startup.error?.code,
      'binding_recovery_census_failed',
      String(startup.error?.stack || ''),
    );
    assert.equal(startup.error?.runId, runId);
    assert.equal(startup.error?.cause?.code, 'run_not_initialized');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_settlement_index_enforces_a_bounded_visible_backlog', async () => {
  const root = await makeRoot();
  try {
    const {
      COLLAB_SETTLEMENT_INDEX_REL,
      MAX_SETTLEMENT_INDEX_ENTRIES,
      readSettlementIndex,
    } = await load(STORE_MODULE);
    const rootReal = await realpath(root);
    await mkdir(path.dirname(path.join(root, COLLAB_SETTLEMENT_INDEX_REL)), {
      recursive: true,
      mode: 0o700,
    });
    const entries = Array.from(
      { length: MAX_SETTLEMENT_INDEX_ENTRIES + 1 },
      (_, index) => {
        const runId = `run-settlement-backlog-${index}`;
        return {
          version: 1,
          runId,
          requestId: `cancel-${index}`,
          requestDigest: `sha256:${'0'.repeat(64)}`,
          status: 'pending',
          attempts: 1,
          updatedAt: '2026-12-13T00:00:00.000Z',
          request: {
            root: rootReal,
            action: 'cancel',
            runId,
            requestId: `cancel-${index}`,
          },
        };
      },
    );
    await writeFile(
      path.join(root, COLLAB_SETTLEMENT_INDEX_REL),
      `${JSON.stringify({
        controlRoot: rootReal,
        version: 1,
        entries,
      }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await assert.rejects(
      readSettlementIndex(root),
      { code: 'cancel_settlement_index_limit' },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_settlement_census_bounds_the_active_binding_union', async () => {
  const root = await makeRoot();
  try {
    const {
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      settlementRecoveryCensus,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const controlRoot = await realpath(root);
    const bindings = Array.from({ length: 257 }, (_, index) => ({
      version: 1,
      bindingId: `binding-${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      runId: `run-active-binding-overflow-${index}`,
      mode: 'result',
      controlRoot,
      initiatorId: 'initiator-1',
      status: 'active',
      task: null,
      executionRoot: null,
      executionBranch: null,
      baseSha: null,
      claimGeneration: null,
      createdAt: '2026-12-13T00:00:00.000Z',
      settledAt: null,
      settleReason: null,
    }));
    await writeFile(
      path.join(root, COLLAB_BINDING_REL),
      `${JSON.stringify({ version: 1, bindings }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const failed = await settlementRecoveryCensus(root)
      .then(() => null, (error) => error);
    assert.equal(failed?.code, 'cancel_settlement_backlog_full', String(failed?.stack || ''));
    assert.equal(failed?.limit, 256);
    assert.equal(failed?.backlog, 257);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('binding_ledger_rejects_oversized_bytes_before_parsing', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      settlementRecoveryCensus,
    } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await ensureBindingLedger(root);
    const runId = 'run-oversized-binding-ledger';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        status: 'active',
      },
      cancelled: false,
    });
    await writeFile(
      path.join(root, COLLAB_BINDING_REL),
      JSON.stringify({
        version: 1,
        bindings: [{
          version: 1,
          bindingId: 'binding-33333333-3333-4333-8333-333333333333',
          runId,
          mode: 'result',
          controlRoot: await realpath(root),
          initiatorId: 'initiator-1',
          status: 'active',
          task: null,
          createdAt: '2026-12-13T00:00:00.000Z',
          settledAt: null,
          settleReason: null,
          oversizedPadding: 'x'.repeat(1024 * 1024 + 1),
        }],
      }),
      { mode: 0o600 },
    );

    const failed = await settlementRecoveryCensus(root)
      .then(() => null, (error) => error);
    assert.equal(failed?.code, 'binding_store_overflow', String(failed?.stack || ''));
    assert.equal(failed?.limit, 1024 * 1024);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unknown_legacy_writer_coverage_pauses_collaboration_start', async () => {
  const root = await makeRoot();
  try {
    const manifestPath = path.join(root, '.relay', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.collab;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { CollabStore } = await load(STORE_MODULE);
    await assert.rejects(
      startCoordinator({
        controlRoot: root,
        store: new CollabStore({ controlRoot: root }),
        brokers: [initiatorBroker()],
      }),
      (error) => error?.code === 'writer_coverage_unknown',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime_writer_inventory_blocks_unregistered_active_relay_processes', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const {
      registerLegacyWriter,
    } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const writerInventory = async () => ([{
      pid: 424242,
      startToken: 'fixture-start-token',
      cwd: root,
      command: 'node relay-mcp/src/index.mjs',
    }]);

    const blockedStartup = await startCoordinator({
      controlRoot: root,
      writerInventory,
      brokers: [initiatorBroker()],
    }).catch((error) => error);
    if (blockedStartup && typeof blockedStartup.close === 'function') {
      await blockedStartup.close();
    }
    assert.equal(blockedStartup?.code, 'writer_coverage_unknown');

    await registerLegacyWriter(root, {
      pid: 424242,
      startToken: 'fixture-start-token',
    });
    handle = await startCoordinator({
      controlRoot: root,
      writerInventory,
      brokers: [initiatorBroker()],
    });
    assert.ok(handle);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('default_runtime_inventory_detects_an_unregistered_same_repo_writer', async () => {
  const root = await makeRoot();
  let child = null;
  let handle = null;
  try {
    const { registerLegacyWriter } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const writerDir = path.join(root, 'src');
    const writerEntry = path.join(writerDir, 'index.mjs');
    await mkdir(writerDir, { recursive: true });
    await writeFile(writerEntry, 'setInterval(() => {}, 1000);\n', 'utf8');
    child = spawn(process.execPath, [writerEntry], {
      cwd: root,
      stdio: 'ignore',
    });

    const blockedStartup = await startCoordinator({ controlRoot: root })
      .catch((error) => error);
    if (blockedStartup && typeof blockedStartup.close === 'function') {
      await blockedStartup.close();
    }
    assert.equal(blockedStartup?.code, 'writer_coverage_unknown');

    const started = await execFile('ps', ['-o', 'lstart=', '-p', String(child.pid)]);
    await registerLegacyWriter(root, {
      pid: child.pid,
      startToken: started.stdout.trim(),
    });
    handle = await startCoordinator({ controlRoot: root });
    assert.ok(handle);
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (child && child.exitCode == null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('absolute_entry_writer_from_external_cwd_blocks_without_cross_repo_false_positive', async () => {
  const root = await makeRoot();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-external-cwd-'));
  const otherRoot = path.join(outside, 'other-repo');
  let targetWriter = null;
  let otherWriter = null;
  let handle = null;
  try {
    const { registerLegacyWriter } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const targetEntry = path.join(root, 'src', 'index.mjs');
    const otherEntry = path.join(otherRoot, 'src', 'index.mjs');
    await mkdir(path.dirname(targetEntry), { recursive: true });
    await mkdir(path.dirname(otherEntry), { recursive: true });
    await writeFile(targetEntry, 'setInterval(() => {}, 1000);\n', 'utf8');
    await writeFile(otherEntry, 'setInterval(() => {}, 1000);\n', 'utf8');

    targetWriter = spawn(process.execPath, [targetEntry], {
      cwd: outside,
      stdio: 'ignore',
    });
    otherWriter = spawn(process.execPath, [otherEntry], {
      cwd: outside,
      stdio: 'ignore',
    });
    await sleep(50);

    const blockedStartup = await startCoordinator({ controlRoot: root })
      .catch((error) => error);
    if (blockedStartup && typeof blockedStartup.close === 'function') {
      await blockedStartup.close();
    }
    assert.equal(blockedStartup?.code, 'writer_coverage_unknown');

    const targetStartedAt = await execFile('ps', [
      '-o',
      'lstart=',
      '-p',
      String(targetWriter.pid),
    ]);
    await registerLegacyWriter(root, {
      pid: targetWriter.pid,
      startToken: targetStartedAt.stdout.trim(),
    });
    handle = await startCoordinator({ controlRoot: root });
    assert.ok(handle);
  } finally {
    if (handle) await handle.close().catch(() => {});
    for (const child of [targetWriter, otherWriter]) {
      if (child && child.exitCode == null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('absolute_entry_writer_with_spaced_control_root_blocks_from_external_cwd', async () => {
  const root = await makeRoot('relay collab space-');
  const outside = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-external-cwd-'));
  const otherRoot = path.join(outside, 'other-repo');
  let targetWriter = null;
  let otherWriter = null;
  let handle = null;
  try {
    const { registerLegacyWriter } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const targetEntry = path.join(root, 'src', 'index.mjs');
    const otherEntry = path.join(otherRoot, 'src', 'index.mjs');
    await mkdir(path.dirname(targetEntry), { recursive: true });
    await mkdir(path.dirname(otherEntry), { recursive: true });
    await writeFile(targetEntry, 'setInterval(() => {}, 1000);\n', 'utf8');
    await writeFile(otherEntry, 'setInterval(() => {}, 1000);\n', 'utf8');

    targetWriter = spawn(process.execPath, [targetEntry], {
      cwd: outside,
      stdio: 'ignore',
    });
    otherWriter = spawn(process.execPath, [otherEntry], {
      cwd: outside,
      stdio: 'ignore',
    });
    await sleep(50);

    const blockedStartup = await startCoordinator({ controlRoot: root })
      .catch((error) => error);
    if (blockedStartup && typeof blockedStartup.close === 'function') {
      await blockedStartup.close();
    }
    assert.equal(blockedStartup?.code, 'writer_coverage_unknown');

    const targetStartedAt = await execFile('ps', [
      '-o',
      'lstart=',
      '-p',
      String(targetWriter.pid),
    ]);
    await registerLegacyWriter(root, {
      pid: targetWriter.pid,
      startToken: targetStartedAt.stdout.trim(),
    });
    handle = await startCoordinator({ controlRoot: root });
    assert.ok(handle);
  } finally {
    if (handle) await handle.close().catch(() => {});
    for (const child of [targetWriter, otherWriter]) {
      if (child && child.exitCode == null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('concurrent_public_reports_accept_the_active_turn_once', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    const { CollabStore, ensureBindingLedger } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { relayCollab } = await load(CONTRACT_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await ensureBindingLedger(root);
    const controlRoot = await realpath(root);
    const runId = 'run-public-concurrent-report';
    const participants = [{
      participantId: 'worker-a',
      adapterId: 'synthetic',
      role: 'worker',
      writeScope: [],
    }];
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot,
        mode: 'result',
        initiatorId: 'initiator-1',
        planRevision: 1,
        currentCandidateId: null,
        constraints: {
          version: 1,
          participants,
          allowedModes: ['result'],
          returnTo: 'managed',
          acceptance: 'fixture',
        },
        participants,
        nodes: [{
          nodeId: 'n1',
          participantId: 'worker-a',
          role: 'worker',
          nodeRevision: 1,
          grantVersion: 1,
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
          status: 'running',
          attempt: 1,
        }],
        turns: [{
          turnId: 'turn-public-report',
          nodeId: 'n1',
          nodeRevision: 1,
          participantId: 'worker-a',
          attempt: 1,
          status: 'active',
          inputSnapshot: {
            planRevision: 1,
            nodeRevision: 1,
            grantVersion: 1,
            dependencyVersions: [],
            messageIds: [],
          },
        }],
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
    handle = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [participantBroker('worker-a')],
    });
    const report = (requestId) => ({
      root: controlRoot,
      action: 'report',
      runId,
      nodeId: 'n1',
      attempt: 1,
      turnId: 'turn-public-report',
      outcome: 'propose',
      requestId,
    });
    const [first, second] = await withBrokerToken(
      handle.brokerTokens['participant-worker-a'],
      () => Promise.all([
        relayCollab(report('public-report-1')),
        relayCollab(report('public-report-2')),
      ]),
    );
    const firstReceipt = JSON.parse(first.content[0].text);
    const secondReceipt = JSON.parse(second.content[0].text);
    assert.equal(
      [firstReceipt.status, secondReceipt.status].filter((status) => status === 'completed').length,
      1,
      JSON.stringify({ firstReceipt, secondReceipt }),
    );
    assert.equal(
      [firstReceipt.code, secondReceipt.code].filter((code) => code === 'stale_turn').length,
      1,
      JSON.stringify({ firstReceipt, secondReceipt }),
    );
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.run.results.length, 1);
    assert.equal(recovered.state.run.turns[0].status, 'completed');
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('missing_binding_ledger_fails_closed_once_collaboration_store_exists', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      checkLegacyWriter,
    } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-binding-ledger-missing', {
      run: {
        runId: 'run-binding-ledger-missing',
        controlRoot: await realpath(root),
      },
    });
    await rm(path.join(root, COLLAB_BINDING_REL), { force: true });
    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T999',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false);
    assert.match(verdict.code, /binding.*missing|coverage|ambiguous/);

    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const startup = await startCoordinator({
      controlRoot: root,
      store,
      brokers: [initiatorBroker()],
    }).catch((error) => error);
    if (startup && typeof startup.close === 'function') await startup.close();
    assert.equal(startup?.code, 'binding_store_missing');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_returns_a_visible_backlog_at_the_global_run_limit', async () => {
  const root = await makeRoot();
  try {
    const { checkLegacyWriter, ensureBindingLedger } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    await Promise.all(Array.from({ length: 513 }, (_, index) => (
      mkdir(path.join(root, '.relay', 'collab', `run-global-budget-${index}`))
    )));

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T952',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'legacy_guard_backlog', JSON.stringify(verdict));
    assert.equal(verdict.resource, 'runs');
    assert.equal(verdict.limit, 512);
    assert.equal(verdict.used, 513);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_returns_a_visible_backlog_at_the_global_byte_limit', async () => {
  const root = await makeRoot();
  try {
    const { checkLegacyWriter, ensureBindingLedger } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runDir = path.join(root, '.relay', 'collab', 'run-global-byte-budget');
    await mkdir(runDir);
    await writeFile(
      path.join(runDir, 'ledger.log'),
      'x'.repeat(16 * 1024 * 1024 + 1),
      { mode: 0o600 },
    );

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T953',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'legacy_guard_backlog', JSON.stringify(verdict));
    assert.equal(verdict.resource, 'bytes');
    assert.equal(verdict.limit, 16 * 1024 * 1024);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_returns_a_visible_backlog_at_the_global_time_limit', async (t) => {
  const root = await makeRoot();
  try {
    const { checkLegacyWriter, ensureBindingLedger } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    await Promise.all(['one', 'two', 'three'].map((name) => (
      mkdir(path.join(root, '.relay', 'collab', `run-global-time-${name}`))
    )));
    let now = 1_000;
    t.mock.method(Date, 'now', () => {
      now += 5_000;
      return now;
    });

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T954',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'legacy_guard_backlog', JSON.stringify(verdict));
    assert.equal(verdict.resource, 'elapsed_ms');
    assert.equal(verdict.limit, 10_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_replay_cost_is_bounded', async (t) => {
  const root = await makeRoot();
  const { checkLegacyWriter, collabStoreInternals, ensureBindingLedger } = await load(STORE_MODULE);
  const canonical = await realpath(root);
  const guard = () => checkLegacyWriter({ controlRoot: root, task: 'T943', operation: 'claim' });
  const dir = (i) => path.join(root, '.relay', 'collab', `history-${i}`);
  let ledgerBytes = 0;
  const writeRun = async (i, mode = 'result') => {
    const runId = `history-${i}`;
    const run = { runId, controlRoot: canonical, mode, task: 'T943', status: 'completed' };
    const record = {
      version: 1, runId, seq: 1, at: new Date().toISOString(), kind: 'run_initialized',
      data: { state: { run }, event: { type: 'run_initialized' } }, prevDigest: '',
    };
    record.digest = collabStoreInternals.recordDigest(record);
    const bytes = Buffer.from(JSON.stringify(record) + '\n');
    ledgerBytes += bytes.length;
    await mkdir(dir(i), { recursive: true });
    await writeFile(path.join(dir(i), 'ledger.log'), bytes);
    await writeFile(path.join(dir(i), 'boundary.json'), JSON.stringify({
      version: 1, runId, seq: 1, offset: bytes.length, headDigest: record.digest,
    }));
  };
  try {
    await ensureBindingLedger(root);
    const parse = JSON.parse;
    let replayed = 0;
    let replayedRunIds = [];
    t.mock.method(JSON, 'parse', (...args) => {
      const value = parse(...args);
      if (value?.kind === 'run_initialized') {
        replayed++;
        replayedRunIds.push(value.runId);
      }
      return value;
    });
    let count = 0;
    let priorSize = 0;
    for (const size of [0, 120, 500]) {
      while (count < size) {
        await Promise.all(Array.from({ length: 20 }, () => writeRun(count++)));
      }
      for (const pass of ['first', 'repeat']) {
        replayed = 0;
        replayedRunIds = [];
        const start = performance.now();
        const result = await guard();
        t.diagnostic(JSON.stringify({
          size,
          pass,
          ledgerBytes,
          replayed,
          uniqueReplayed: new Set(replayedRunIds).size,
          unexpectedRunIds: replayedRunIds.filter((runId) => {
            const match = /^history-(\d+)$/.exec(runId);
            return !match || Number(match[1]) >= size;
          }),
          duplicateRunIds: replayedRunIds.filter(
            (runId, index) => replayedRunIds.indexOf(runId) !== index,
          ),
          ms: performance.now() - start,
        }));
        assert.equal(result.allowed, true, JSON.stringify(result));
        assert.equal(replayed, pass === 'first' ? size - priorSize : 0);
      }
      priorSize = size;
    }
    const file = path.join(dir(0), 'ledger.log');
    const before = await stat(file);
    const original = await readFile(file, 'utf8');
    await writeFile(file, original.replace('completed', 'corrupted'));
    await utimes(file, before.atime, before.mtime);
    assert.equal((await guard()).code, 'durable_run_authority_ambiguous');
    await writeRun(0, 'worktree');
    assert.equal((await guard()).code, 'binding_store_missing_durable_run');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_reuses_boundary_commits_without_replaying_ledger_bytes', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-repeat-io-cache';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const guard = () => checkLegacyWriter({
      controlRoot: root,
      task: 'T944',
      operation: 'claim',
    });
    assert.equal((await guard()).allowed, true);

    const probePath = path.join(root, '.read-probe');
    const probe = await open(probePath, 'w', 0o600);
    const handlePrototype = Object.getPrototypeOf(probe);
    await probe.close();
    const originalRead = handlePrototype.read;
    let committedReads = 0;
    handlePrototype.read = async function countCommittedRead(...args) {
      committedReads += 1;
      return originalRead.apply(this, args);
    };
    let repeated;
    try {
      repeated = await guard();
    } finally {
      handlePrototype.read = originalRead;
    }
    assert.equal(committedReads, 0, 'repeat legacy guard must use the exact boundary commit');
    assert.equal(repeated.allowed, true, JSON.stringify(repeated));

    const ledgerPath = path.join(root, '.relay', 'collab', runId, 'ledger.log');
    const originalLedger = await readFile(ledgerPath);
    await truncate(ledgerPath, 1);
    const truncated = await guard();
    assert.equal(truncated.allowed, false, JSON.stringify(truncated));
    assert.equal(truncated.code, 'durable_run_authority_ambiguous');

    await writeFile(ledgerPath, originalLedger, { mode: 0o600 });
    assert.equal((await guard()).allowed, true);
    const replacementPath = `${ledgerPath}.replacement`;
    await writeFile(replacementPath, originalLedger, { mode: 0o600 });
    await rename(replacementPath, ledgerPath);
    committedReads = 0;
    handlePrototype.read = async function countReplacementRead(...args) {
      committedReads += 1;
      return originalRead.apply(this, args);
    };
    let replaced;
    try {
      replaced = await guard();
    } finally {
      handlePrototype.read = originalRead;
    }
    assert.equal(committedReads, 1, 'ledger identity changes invalidate the bounded authority cache');
    assert.equal(replaced.allowed, true, JSON.stringify(replaced));

    const boundaryPath = path.join(path.dirname(ledgerPath), 'boundary.json');
    const boundary = JSON.parse(await readFile(boundaryPath, 'utf8'));
    boundary.headDigest = `sha256:${'0'.repeat(64)}`;
    await writeFile(boundaryPath, `${JSON.stringify(boundary)}\n`, { mode: 0o600 });
    const corrupted = await guard();
    assert.equal(corrupted.allowed, false, JSON.stringify(corrupted));
    assert.equal(corrupted.code, 'durable_run_authority_ambiguous');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('store_publication_removes_temp_files_on_enospc', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-enospc-temp-cleanup';
    await store.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const probe = await open(path.join(root, '.write-probe'), 'w', 0o600);
    const handlePrototype = Object.getPrototypeOf(probe);
    await probe.close();
    const originalWriteFile = handlePrototype.writeFile;
    try {
      handlePrototype.writeFile = async function enospcBoundaryWrite(...args) {
        if (typeof args[0] === 'string' && args[0].includes('"committedAt"')) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }
        return originalWriteFile.apply(this, args);
      };
      const boundaryError = await store.transact(runId, {}, (state) => {
        state.value = 1;
        return { state };
      }).then(() => null, (error) => error);
      assert.equal(boundaryError?.code, 'boundary_publish_failed', boundaryError?.stack);
    } finally {
      handlePrototype.writeFile = originalWriteFile;
    }
    const runDir = await store.runDir(runId);
    assert.deepEqual(
      (await readdir(runDir)).filter((name) => name.endsWith('.tmp')),
      [],
      'boundary publication failure must remove its private temp file',
    );

    try {
      handlePrototype.writeFile = async function enospcArtifactWrite() {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      };
      await assert.rejects(
        store.persistArtifact(runId, {
          artifactRef: 'enospc-artifact',
          data: 'artifact bytes',
        }),
        (error) => error?.code === 'ENOSPC',
      );
    } finally {
      handlePrototype.writeFile = originalWriteFile;
    }
    const artifactDir = path.join(runDir, 'artifacts');
    assert.deepEqual(
      (await readdir(artifactDir)).filter((name) => name.endsWith('.tmp')),
      [],
      'artifact publication failure must remove its private temp file',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('boundary_publication_preserves_a_replaced_temp_file', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const runId = 'run-boundary-temp-replacement';
    const initialStore = new CollabStore({ controlRoot: root });
    await initialStore.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const runDir = await initialStore.runDir(runId);
    const boundaryPath = path.join(runDir, 'boundary.json');
    const targetBefore = await readFile(boundaryPath);
    let hookReached = false;
    let ownerReplacementPath = null;
    let replacementBytes = null;
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        async afterBoundaryTempSync({ temp }) {
          hookReached = true;
          ownerReplacementPath = `${temp}.owner-replaced`;
          replacementBytes = Buffer.from('{"replacement":true}\n');
          await rename(temp, ownerReplacementPath);
          await writeFile(temp, replacementBytes, { mode: 0o600 });
        },
      },
    });
    const result = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    assert.equal(hookReached, true, 'publication fault barrier must be reached');
    assert.equal(
      result.error?.code,
      'publication_target_replaced',
      String(result.error?.stack || ''),
    );
    assert.equal(
      result.error?.cleanupFailures?.[0]?.code,
      'publication_cleanup_preserved_foreign_file',
      JSON.stringify(result.error?.cleanupFailures || []),
    );
    const ownerBytes = await readFile(ownerReplacementPath, 'utf8');
    assert.match(ownerBytes, /"seq": 2/);
    assert.deepEqual(await readFile(boundaryPath), targetBefore);
    const tempNames = (await readdir(runDir))
      .filter((name) => name.startsWith('.boundary.json.') && name.endsWith('.tmp'));
    assert.equal(tempNames.length, 0);
    const quarantineDir = path.join(runDir, '.quarantine');
    const quarantined = await readdir(quarantineDir);
    assert.equal(quarantined.length, 1, JSON.stringify(quarantined));
    assert.deepEqual(
      await readFile(path.join(quarantineDir, quarantined[0])),
      replacementBytes,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('boundary_cleanup_quarantines_a_replacement_after_identity_verification', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const runId = 'run-boundary-temp-post-check-replacement';
    const initialStore = new CollabStore({ controlRoot: root });
    await initialStore.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const runDir = await initialStore.runDir(runId);
    const replacementBytes = Buffer.from('{"replacement_after_check":true}\n');
    let removedPath = null;
    let ownedBytes = null;
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        async afterBoundaryTempSync() {
          throw Object.assign(new Error('stop after temporary file sync'), {
            code: 'fixture_stop_after_temp_sync',
          });
        },
        async beforeOwnedPathRemoval({ path: target, identity, label }) {
          if (label !== 'committed boundary temporary file') return;
          assert.equal(typeof identity.dev, 'string');
          assert.equal(typeof identity.ino, 'string');
          removedPath = target;
          await rename(target, `${target}.owner`);
          await writeFile(target, replacementBytes, { mode: 0o600 });
        },
      },
    });
    const result = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    }).then(() => null, (error) => error);
    assert.equal(result?.code, 'boundary_publish_failed', String(result?.stack || ''));
    assert.ok(removedPath);
    ownedBytes = await readFile(`${removedPath}.owner`, 'utf8');
    assert.match(ownedBytes, /"seq": 2/);
    await assert.rejects(stat(removedPath), (error) => error?.code === 'ENOENT');
    const quarantineDir = path.join(runDir, '.quarantine');
    const quarantined = await readdir(quarantineDir);
    assert.equal(quarantined.length, 1, JSON.stringify(quarantined));
    assert.deepEqual(
      await readFile(path.join(quarantineDir, quarantined[0])),
      replacementBytes,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reclaimer_release_quarantines_a_replacement_after_identity_verification', async () => {
  const root = await makeRoot();
  try {
    const { CollabStore } = await load(STORE_MODULE);
    const initialStore = new CollabStore({ controlRoot: root });
    const runId = 'run-reclaimer-post-check-replacement';
    await initialStore.initializeRun(runId, {
      run: { runId, controlRoot: await realpath(root), planRevision: 0 },
      value: 0,
    });
    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = exited.pid;
    await new Promise((resolve, reject) => {
      exited.once('error', reject);
      exited.once('close', resolve);
    });
    const lockDir = path.join(root, '.relay', 'collab', '.locks');
    const lockPath = path.join(lockDir, `${runId}.lock`);
    const reclaimPath = path.join(lockDir, `${runId}.reclaim`);
    await writeFile(lockPath, `${JSON.stringify({
      version: 2,
      pid: deadPid,
      startToken: 'dead-owner-before-reclaimer-window',
      startTokenVersion: 1,
      acquiredAt: '2026-12-13T00:00:00.000Z',
      runId,
      token: 'dead-owner-before-reclaimer-window',
      generation: 'dead-owner-before-reclaimer-window',
    })}\n`, { mode: 0o600 });
    const replacementBytes = Buffer.from('{"same_token_replacement":true}\n');
    let hookCalls = 0;
    const hookTargets = [];
    const quarantineResults = [];
    let replacementInode = null;
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        async beforeOwnedPathRemoval({ path: target, identity, label }) {
          hookCalls += 1;
          hookTargets.push(target);
          assert.equal(typeof identity.dev, 'string');
          assert.equal(typeof identity.ino, 'string');
          if (!target.endsWith(`.locks/${runId}.reclaim`)) return;
          assert.match(label, /reclaimer/);
          await rename(target, `${target}.owner`);
          await writeFile(target, replacementBytes, { mode: 0o600 });
          replacementInode = (await lstat(target, { bigint: true })).ino.toString();
          assert.notEqual(replacementInode, identity.ino);
        },
        async afterOwnedPathQuarantine(result) {
          quarantineResults.push({
            ...result,
            content: (await readFile(result.quarantinedPath)).toString('utf8'),
            replacementInode,
          });
        },
      },
    });
    const result = await store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    }).then(() => null, (error) => error);
    assert.ok(hookCalls >= 1);
    assert.equal(
      result?.code,
      'run_reclaimer_release_conflict',
      JSON.stringify({
        resultCode: result?.code || null,
        resultMessage: result?.message || null,
        hookTargets,
        quarantineResults,
      }),
    );
    await assert.rejects(stat(reclaimPath), (error) => error?.code === 'ENOENT');
    const quarantineDir = path.join(lockDir, '.quarantine');
    const quarantined = await readdir(quarantineDir);
    let replacementName = null;
    for (const name of quarantined) {
      if ((await readFile(path.join(quarantineDir, name))).equals(replacementBytes)) {
        replacementName = name;
        break;
      }
    }
    assert.ok(replacementName, JSON.stringify(quarantined));
    assert.deepEqual(
      await readFile(path.join(quarantineDir, replacementName)),
      replacementBytes,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_recovers_valid_single_init_record_without_boundary', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-single-init-boundary-recovery';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    const ledgerBefore = await readFile(ledger);
    await rm(path.join(runDir, 'boundary.json'));

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T943',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, true, JSON.stringify(verdict));
    assert.deepEqual(await readFile(ledger), ledgerBefore);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_allows_pure_root_move_with_stable_identity_and_rejects_identity_rewrite', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T960' });
  const movedRoot = `${root}-moved`;
  let cleanupRoot = root;
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
      settleRootBinding,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const runId = 'run-a-settled-root-move';
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T960',
        status: 'completed',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const guard = (operation) => checkLegacyWriter({ controlRoot: root, task: 'T960', operation });
    assert.equal((await guard('claim')).code, 'binding_store_missing_durable_run');
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T960',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T960',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T960'),
    });
    assert.equal((await guard('claim')).code, 'managed_binding_active');
    await settleRootBinding({
      controlRoot: root,
      runId,
      task: 'T960',
      reason: 'fixture settled before root move',
      requireCurrentGeneration: true,
    });
    assert.equal((await guard('claim')).allowed, true);
    assert.equal((await guard('unknown_write')).allowed, false);

    await rename(root, movedRoot);
    cleanupRoot = movedRoot;
    const movedStore = new CollabStore({ controlRoot: movedRoot });
    const stable = await checkLegacyWriter({
      controlRoot: movedRoot,
      task: 'T960',
      operation: 'claim',
    });
    assert.equal(stable.allowed, true, JSON.stringify(stable));

    assert.ok((await movedStore.recover(runId)).state.run.rootIdentity);
    await movedStore.transact(runId, {}, (state) => {
      delete state.run.rootIdentity;
      return { state };
    });
    const identityRewrite = await movedStore.recover(runId).then(
      () => null,
      (error) => error,
    );
    assert.equal(
      identityRewrite?.code,
      'committed_history_corrupt',
      String(identityRewrite?.stack || ''),
    );
    const rewrittenGuard = await checkLegacyWriter({
      controlRoot: movedRoot,
      task: 'T960',
      operation: 'claim',
    });
    assert.equal(rewrittenGuard.allowed, false, JSON.stringify(rewrittenGuard));
    assert.equal(rewrittenGuard.code, 'durable_run_authority_ambiguous');

  } finally {
    await rm(cleanupRoot, { recursive: true, force: true });
  }
});

test('cross_identity_copy_requires_explicit_repository_and_ledger_rebind', async () => {
  const root = await makeRoot();
  const movedRoot = `${root}-moved`;
  const unrelatedRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-unrelated-repo-'));
  const corruptRoot = `${root}-corrupt`;
  try {
    await execFile('git', ['init', '-q', root]);
    await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await writeFile(path.join(root, 'repo-marker.txt'), 'durable repository identity\n');
    await execFile('git', ['-C', root, 'add', '.']);
    await execFile('git', ['-C', root, 'commit', '-qm', 'repository identity baseline']);

    await execFile('git', ['init', '-q', unrelatedRoot]);
    await execFile('git', ['-C', unrelatedRoot, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', unrelatedRoot, 'config', 'user.email', 'relay@example.invalid']);
    await writeFile(path.join(unrelatedRoot, 'repo-marker.txt'), 'unrelated repository\n');
    await execFile('git', ['-C', unrelatedRoot, 'add', '.']);
    await execFile('git', ['-C', unrelatedRoot, 'commit', '-qm', 'unrelated repository baseline']);

    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
      rebindRunRoot,
      readRepositoryBindingEvidence,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-cross-identity-copy';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const original = await store.recover(runId);

    await cp(root, movedRoot, { recursive: true });
    await rm(root, { recursive: true, force: true });
    const movedEvidence = await readRepositoryBindingEvidence(movedRoot);
    const movedInfo = await lstat(movedRoot, { bigint: true });
    assert.notEqual(
      movedInfo.ino.toString(),
      original.state.run.rootIdentity.ino,
      'copy must change the persisted inode evidence',
    );

    const ambiguous = await checkLegacyWriter({
      controlRoot: movedRoot,
      task: 'T970',
      operation: 'claim',
    });
    assert.equal(ambiguous.allowed, false, JSON.stringify(ambiguous));
    assert.equal(ambiguous.code, 'durable_run_authority_ambiguous');

    await cp(path.join(movedRoot, '.relay'), path.join(unrelatedRoot, '.relay'), {
      recursive: true,
      force: true,
    });
    const unrelated = await rebindRunRoot({
      controlRoot: unrelatedRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: (await readRepositoryBindingEvidence(unrelatedRoot)).headDigest,
      confirm: true,
    }).then(() => null, (error) => error);
    assert.equal(unrelated?.code, 'root_rebind_repository_mismatch', unrelated?.stack);

    await cp(movedRoot, corruptRoot, { recursive: true });
    const corruptLedger = path.join(
      corruptRoot,
      '.relay',
      'collab',
      runId,
      'ledger.log',
    );
    const corruptText = await readFile(corruptLedger, 'utf8');
    await writeFile(corruptLedger, corruptText.replace('"status":"completed"', '"status":"corrupt"'));
    const corrupt = await rebindRunRoot({
      controlRoot: corruptRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: (await readRepositoryBindingEvidence(corruptRoot)).headDigest,
      confirm: true,
    }).then(() => null, (error) => error);
    assert.equal(corrupt?.code, 'committed_history_corrupt', corrupt?.stack);

    const wrongEvidence = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: `sha256:${'0'.repeat(64)}`,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: movedEvidence.headDigest,
      confirm: true,
    }).then(() => null, (error) => error);
    assert.equal(wrongEvidence?.code, 'root_rebind_evidence_mismatch', wrongEvidence?.stack);

    const missingRepositoryEvidence = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      confirm: true,
    }).then(() => null, (error) => error);
    assert.equal(
      missingRepositoryEvidence?.code,
      'root_rebind_evidence_required',
      String(missingRepositoryEvidence?.stack || ''),
    );

    const rebound = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: movedEvidence.headDigest,
      confirm: true,
    });
    assert.equal(rebound.ok, true);
    const recovered = await new CollabStore({ controlRoot: movedRoot }).recover(runId);
    assert.equal(recovered.state.run.controlRoot, await realpath(movedRoot));
    assert.equal(recovered.state.run.rootRebind.fromRootIdentity.ino, original.state.run.rootIdentity.ino);
    assert.equal(recovered.state.run.rootRebind.fromBoundaryHead, original.boundary.headDigest);
    assert.equal(
      recovered.state.run.rootRebind.repositoryDigest,
      collabStoreInternals.digestOf(original.state.run.repositoryIdentity),
    );
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: movedRoot,
        task: 'T970',
        operation: 'claim',
      })).allowed,
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(movedRoot, { recursive: true, force: true });
    await rm(unrelatedRoot, { recursive: true, force: true });
    await rm(corruptRoot, { recursive: true, force: true });
  }
});

test('root_rebind_cas_rejects_a_no_op_boundary_advance_at_the_transaction_window', async () => {
  const root = await makeRoot();
  const movedRoot = `${root}-rebind-cas`;
  let cleanupRoot = root;
  try {
    await execFile('git', ['init', '-q', root]);
    await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await writeFile(path.join(root, 'repo-marker.txt'), 'rebind CAS baseline\n');
    await execFile('git', ['-C', root, 'add', '.']);
    await execFile('git', ['-C', root, 'commit', '-qm', 'rebind CAS baseline']);

    const {
      CollabStore,
      ensureBindingLedger,
      rebindRunRoot,
      readRepositoryBindingEvidence,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-rebind-boundary-cas';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      cancelled: false,
    });
    const original = await store.recover(runId);
    await cp(root, movedRoot, { recursive: true });
    await rm(root, { recursive: true, force: true });
    cleanupRoot = movedRoot;
    const evidence = await readRepositoryBindingEvidence(movedRoot);
    const movedStore = new CollabStore({ controlRoot: movedRoot });
    let raceBoundary = null;
    const raced = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: evidence.headDigest,
      confirm: true,
      faults: {
        async beforeRebindTransaction() {
          await movedStore.transact(runId, {}, (state) => ({ state }));
          raceBoundary = await movedStore.recover(runId);
        },
      },
    }).then(() => null, (error) => error);
    assert.equal(
      raced?.code,
      'root_rebind_stale_evidence',
      String(raced?.stack || ''),
    );
    assert.ok(raceBoundary);
    assert.notEqual(raceBoundary.boundary.headDigest, original.boundary.headDigest);
    assert.equal(
      (await movedStore.recover(runId)).boundary.headDigest,
      raceBoundary.boundary.headDigest,
    );

    const retried = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: raceBoundary.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: evidence.headDigest,
      confirm: true,
    });
    assert.equal(retried.ok, true);
  } finally {
    await rm(cleanupRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(movedRoot, { recursive: true, force: true });
  }
});

test('root_rebind_accepts_unrelated_ref_churn_with_explicit_current_head_evidence', async () => {
  const root = await makeRoot();
  const movedRoot = `${root}-ref-churn`;
  let cleanupRoot = root;
  try {
    await execFile('git', ['init', '-q', root]);
    await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await writeFile(path.join(root, 'repo-marker.txt'), 'head evidence baseline\n');
    await execFile('git', ['-C', root, 'add', '.']);
    await execFile('git', ['-C', root, 'commit', '-qm', 'head evidence baseline']);

    const {
      CollabStore,
      ensureBindingLedger,
      rebindRunRoot,
      readRepositoryBindingEvidence,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-rebind-unrelated-ref-churn';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      cancelled: false,
    });
    const original = await store.recover(runId);
    const originalHeadEvidence = await readRepositoryBindingEvidence(root);
    await cp(root, movedRoot, { recursive: true });
    await rm(root, { recursive: true, force: true });
    cleanupRoot = movedRoot;

    const mainBranch = (await execFile('git', [
      '-C',
      movedRoot,
      'symbolic-ref',
      '--short',
      'HEAD',
    ])).stdout.trim();
    await execFile('git', ['-C', movedRoot, 'checkout', '-qb', 'unrelated']);
    await writeFile(path.join(movedRoot, 'unrelated.txt'), 'unrelated ref churn\n');
    await execFile('git', ['-C', movedRoot, 'add', 'unrelated.txt']);
    await execFile('git', ['-C', movedRoot, 'commit', '-qm', 'unrelated branch update']);
    await execFile('git', ['-C', movedRoot, 'checkout', '-q', mainBranch]);
    const currentHeadEvidence = await readRepositoryBindingEvidence(movedRoot);
    assert.notEqual(
      currentHeadEvidence.headDigest,
      originalHeadEvidence.headDigest,
    );

    const staleHead = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: originalHeadEvidence.headDigest,
      confirm: true,
    }).then(() => null, (error) => error);
    assert.equal(
      staleHead?.code,
      'root_rebind_head_evidence_mismatch',
      String(staleHead?.stack || ''),
    );

    const rebound = await rebindRunRoot({
      controlRoot: movedRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: currentHeadEvidence.headDigest,
      confirm: true,
    });
    assert.equal(rebound.ok, true);
    assert.equal(rebound.repositoryHeadDigest, currentHeadEvidence.headDigest);
    const recovered = await new CollabStore({ controlRoot: movedRoot }).recover(runId);
    assert.equal(
      recovered.state.run.rootRebind.repositoryHeadDigest,
      currentHeadEvidence.headDigest,
    );
  } finally {
    await rm(cleanupRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(movedRoot, { recursive: true, force: true });
  }
});

test('root_rebind_rejects_self_asserted_transition_against_prior_authority', async () => {
  const root = await makeRoot();
  const movedRoot = `${root}-forged-transition`;
  let cleanupRoot = root;
  try {
    await execFile('git', ['init', '-q', root]);
    await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await writeFile(path.join(root, 'repo-marker.txt'), 'transition binding\n');
    await execFile('git', ['-C', root, 'add', '.']);
    await execFile('git', ['-C', root, 'commit', '-qm', 'transition baseline']);

    const {
      CollabStore,
      ensureBindingLedger,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-forged-authority-transition';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      value: 0,
    });
    await store.transact(runId, {}, (state) => {
      state.value = 1;
      return { state };
    });
    const before = await store.recover(runId);
    const runDir = path.join(movedRoot, '.relay', 'collab', runId);
    const ledgerPath = path.join(runDir, 'ledger.log');

    await cp(root, movedRoot, { recursive: true });
    await rm(root, { recursive: true, force: true });
    cleanupRoot = movedRoot;
    const ledgerBefore = await readFile(ledgerPath);
    const movedInfo = await lstat(movedRoot, { bigint: true });
    const movedStore = new CollabStore({ controlRoot: movedRoot });
    const forgedState = structuredClone(before.state);
    forgedState.run.controlRoot = await realpath(movedRoot);
    forgedState.run.rootIdentity = {
      version: 1,
      dev: movedInfo.dev.toString(),
      ino: movedInfo.ino.toString(),
      birthtimeNs: movedInfo.birthtimeNs.toString(),
    };
    const forgedTransition = {
      fromControlRoot: before.state.run.controlRoot,
      fromRootIdentity: {
        version: 1,
        dev: 'forged-device',
        ino: 'forged-inode',
        birthtimeNs: 'forged-birthtime',
      },
      fromBoundaryHead: `sha256:${'0'.repeat(64)}`,
      toControlRoot: forgedState.run.controlRoot,
      toRootIdentity: forgedState.run.rootIdentity,
      repositoryDigest: collabStoreInternals.digestOf(
        forgedState.run.repositoryIdentity,
      ),
      reboundAt: new Date().toISOString(),
    };
    const record = {
      version: 1,
      runId,
      seq: before.boundary.seq + 1,
      at: new Date().toISOString(),
      kind: 'state_snapshot',
      data: {
        state: forgedState,
        authorityTransition: forgedTransition,
      },
      prevDigest: before.boundary.headDigest,
    };
    record.digest = collabStoreInternals.recordDigest(record);
    const payload = Buffer.from(`${JSON.stringify(record)}\n`);
    await writeFile(ledgerPath, Buffer.concat([ledgerBefore, payload]));
    await writeFile(path.join(runDir, 'boundary.json'), `${JSON.stringify({
      version: 1,
      runId,
      seq: record.seq,
      offset: ledgerBefore.length + payload.length,
      headDigest: record.digest,
      committedAt: new Date().toISOString(),
    }, null, 2)}\n`);

    const replay = await movedStore.recover(runId).then(
      () => null,
      (error) => error,
    );
    assert.equal(
      replay?.code,
      'committed_history_corrupt',
      String(replay?.stack || ''),
    );
  } finally {
    await rm(cleanupRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(movedRoot, { recursive: true, force: true });
  }
});

test('root_rebind_rejects_a_clone_with_the_same_root_commits', async () => {
  const root = await makeRoot();
  const cloneRoot = `${root}-clone`;
  try {
    await execFile('git', ['init', '-q', root]);
    await execFile('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await execFile('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await writeFile(path.join(root, 'repo-marker.txt'), 'clone identity\n');
    await execFile('git', ['-C', root, 'add', '.']);
    await execFile('git', ['-C', root, 'commit', '-qm', 'clone baseline']);
    await execFile('git', ['clone', '-q', root, cloneRoot]);

    const {
      CollabStore,
      ensureBindingLedger,
      rebindRunRoot,
      readRepositoryBindingEvidence,
      collabStoreInternals,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-same-root-clone';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'completed',
      },
      cancelled: false,
    });
    const original = await store.recover(runId);
    await cp(path.join(root, '.relay'), path.join(cloneRoot, '.relay'), {
      recursive: true,
      force: true,
    });
    await rm(root, { recursive: true, force: true });
    const cloneEvidence = await readRepositoryBindingEvidence(cloneRoot);

    const clone = await rebindRunRoot({
      controlRoot: cloneRoot,
      runId,
      expectedBoundaryHead: original.boundary.headDigest,
      expectedRepositoryDigest: collabStoreInternals.digestOf(
        original.state.run.repositoryIdentity,
      ),
      expectedRepositoryHeadDigest: cloneEvidence.headDigest,
      confirm: true,
    }).then(() => null, (error) => error);
    assert.equal(
      clone?.code,
      'root_rebind_repository_mismatch',
      String(clone?.stack || ''),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(cloneRoot, { recursive: true, force: true });
  }
});

test('legacy_guard_rejects_identityless_run_when_stored_root_is_live', async () => {
  const root = await makeRoot();
  const foreignRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-foreign-root-'));
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-identityless-live-foreign-root';
    const foreignControlRoot = await realpath(foreignRoot);
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: foreignControlRoot,
        mode: 'result',
        task: null,
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    await store.transact(runId, {}, (state) => {
      delete state.run.rootIdentity;
      return { state };
    });

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T962',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'durable_run_authority_ambiguous');
    assert.equal(verdict.runId, runId);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(foreignRoot, { recursive: true, force: true });
  }
});

test('explicit_null_root_identity_preserves_legacy_move_rules', async () => {
  const root = await makeRoot();
  const movedRoot = `${root}-moved`;
  let cleanupRoot = root;
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-explicit-null-root-identity';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        rootIdentity: null,
        mode: 'result',
        task: null,
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const initialized = await store.recover(runId);
    assert.equal(initialized.state.run.rootIdentity, null);

    await rename(root, movedRoot);
    cleanupRoot = movedRoot;
    const verdict = await checkLegacyWriter({
      controlRoot: movedRoot,
      task: 'T963',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, true, JSON.stringify(verdict));
  } finally {
    await rm(cleanupRoot, { recursive: true, force: true });
  }
});

test('public_result_start_and_control_ledger_coexist_with_actual_legacy_write_without_mutating_authority', async () => {
  const root = await makeRoot();
  let handle = null;
  try {
    await makePendingTaskFixture(root, { task: 'T950' });
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const { relayCollab } = await load(CONTRACT_MODULE);
    const { relayClaim } = await load(SESSION_MODULE);
    const {
      COLLAB_BINDING_REL,
      COLLAB_REL,
      checkLegacyWriter,
    } = await load(STORE_MODULE);
    handle = await startCoordinator({
      controlRoot: root,
      brokers: [initiatorBroker()],
    });
    const canonicalRoot = await realpath(root);
    const response = await withBrokerToken(
      handle.brokerTokens.initiator,
      () => relayCollab({
        root: canonicalRoot,
        action: 'start',
        mode: 'result',
        constraints: {
          version: 1,
          participants: [{
            participantId: 'worker-a',
            adapterId: 'synthetic',
            role: 'worker',
            writeScope: [],
          }],
          allowedModes: ['result'],
          returnTo: 'managed',
          acceptance: 'fixture',
        },
        requestId: 'public-result-start-after-legacy-guard',
      }),
    );
    assert.notEqual(response.isError, true, response.content?.[0]?.text);
    const receipt = JSON.parse(response.content[0].text);
    assert.equal(receipt.status, 'accepted', JSON.stringify(receipt));
    const resultRunId = receipt.details.runId;
    await handle.close();
    handle = null;

    const collabDir = path.join(root, COLLAB_REL);
    const authorityFiles = [
      path.join(collabDir, 'coordinator-control', 'ledger.log'),
      path.join(collabDir, 'coordinator-control', 'boundary.json'),
      path.join(collabDir, resultRunId, 'ledger.log'),
      path.join(collabDir, resultRunId, 'boundary.json'),
      path.join(root, COLLAB_BINDING_REL),
    ];
    const authorityBefore = await Promise.all(
      authorityFiles.map((file) => readFile(file)),
    );
    const entriesBefore = (await readdir(collabDir)).sort();

    const guard = await checkLegacyWriter({
      controlRoot: root,
      task: 'T950',
      operation: 'claim',
    });
    assert.equal(guard.allowed, true, JSON.stringify(guard));
    assert.deepEqual(
      await Promise.all(authorityFiles.map((file) => readFile(file))),
      authorityBefore,
    );
    assert.deepEqual((await readdir(collabDir)).sort(), entriesBefore);

    const claimed = await relayClaim({
      root,
      task: 'T950',
      model: 'legacy-writer',
      worktree: false,
    });
    assert.notEqual(claimed.isError, true, claimed.content?.[0]?.text);
    assert.match(
      await readFile(path.join(root, 'TASKS.md'), 'utf8'),
      /^- \[~\] T950 pending legacy task  \(legacy-writer,/m,
    );
    assert.deepEqual(
      await Promise.all(authorityFiles.map((file) => readFile(file))),
      authorityBefore,
    );
    assert.deepEqual((await readdir(collabDir)).sort(), entriesBefore);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_rejects_ambiguous_durable_worktree_authority_even_when_binding_claims_result_mode', async () => {
  const root = await makeRoot();
  try {
    await makePendingTaskFixture(root, { task: 'T900' });
    const {
      CollabStore,
      checkLegacyWriter,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    const { relayClaim } = await load(SESSION_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-ambiguous-authority';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T900',
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    await writeFile(path.join(root, COLLAB_BINDING_REL), `${JSON.stringify({
      version: 1,
      bindings: [{
        version: 1,
        bindingId: 'binding-ambiguous-result-claim',
        runId,
        mode: 'result',
        controlRoot: await realpath(root),
        initiatorId: 'initiator-1',
        status: 'active',
        task: null,
        createdAt: new Date().toISOString(),
        settledAt: null,
        settleReason: null,
      }],
    }, null, 2)}\n`, { mode: 0o600 });

    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    const boundary = path.join(runDir, 'boundary.json');
    const before = await Promise.all([readFile(ledger), readFile(boundary)]);
    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'durable_run_authority_ambiguous');
    assert.equal(verdict.runId, runId);
    assert.deepEqual(await Promise.all([readFile(ledger), readFile(boundary)]), before);

    const tasksBefore = await readFile(path.join(root, 'TASKS.md'), 'utf8');
    const claimed = await relayClaim({
      root,
      task: 'T900',
      model: 'legacy-writer',
      worktree: false,
    });
    assert.equal(claimed.isError, true);
    assert.equal(await readFile(path.join(root, 'TASKS.md'), 'utf8'), tasksBefore);
    assert.deepEqual(await Promise.all([readFile(ledger), readFile(boundary)]), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_keeps_unbound_durable_worktree_fail_closed_without_mutating_authority', async () => {
  const root = await makeRoot();
  try {
    await makePendingTaskFixture(root, { task: 'T910' });
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    const { relayClaim } = await load(SESSION_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-orphan-worktree';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T910',
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });

    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    const boundary = path.join(runDir, 'boundary.json');
    const before = await Promise.all([readFile(ledger), readFile(boundary)]);
    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T910',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'binding_store_missing_durable_run');
    assert.equal(verdict.runId, runId);
    assert.deepEqual(await Promise.all([readFile(ledger), readFile(boundary)]), before);

    const tasksBefore = await readFile(path.join(root, 'TASKS.md'), 'utf8');
    const claimed = await relayClaim({
      root,
      task: 'T910',
      model: 'legacy-writer',
      worktree: false,
    });
    assert.equal(claimed.isError, true);
    assert.equal(await readFile(path.join(root, 'TASKS.md'), 'utf8'), tasksBefore);
    assert.deepEqual(await Promise.all([readFile(ledger), readFile(boundary)]), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_keeps_unreadable_control_authority_fail_closed_without_mutating_it', async () => {
  const root = await makeRoot();
  try {
    await makePendingTaskFixture(root, { task: 'T920' });
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    const { relayClaim } = await load(SESSION_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('coordinator-control', {
      startIntents: {},
    });
    const runDir = await store.runDir('coordinator-control');
    const ledger = path.join(runDir, 'ledger.log');
    const boundary = path.join(runDir, 'boundary.json');
    const damagedBoundary = Buffer.from('{"version":1,"runId":"coordinator-control"}\n');
    await writeFile(boundary, damagedBoundary);
    const ledgerBefore = await readFile(ledger);

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T920',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.match(verdict.code || '', /unreadable|corrupt|ambiguous/);
    assert.deepEqual(await readFile(ledger), ledgerBefore);
    assert.deepEqual(await readFile(boundary), damagedBoundary);

    const tasksBefore = await readFile(path.join(root, 'TASKS.md'), 'utf8');
    const claimed = await relayClaim({
      root,
      task: 'T920',
      model: 'legacy-writer',
      worktree: false,
    });
    assert.equal(claimed.isError, true);
    assert.equal(await readFile(path.join(root, 'TASKS.md'), 'utf8'), tasksBefore);
    assert.deepEqual(await readFile(ledger), ledgerBefore);
    assert.deepEqual(await readFile(boundary), damagedBoundary);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_requires_reserved_coordinator_control_run_id_for_control_authority', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-control-looking';
    await store.initializeRun(runId, {
      startIntents: {},
    });
    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T930',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'durable_run_authority_ambiguous');
    assert.equal(verdict.runId, runId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_requires_verified_control_state_shape_at_reserved_run_id', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('coordinator-control', {
      startIntents: [],
    });
    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T931',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'durable_run_authority_ambiguous');
    assert.equal(verdict.runId, 'coordinator-control');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_rejects_committed_result_row_that_overrides_worktree_run_authority', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-worktree-authority-takeover';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T932',
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    await store.transact(runId, {}, (state) => {
      state.run = {
        ...state.run,
        mode: 'result',
        task: null,
      };
      return {
        state,
        events: [{ type: 'malformed_result_authority_override' }],
      };
    });

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T932',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, false, JSON.stringify(verdict));
    assert.equal(verdict.code, 'durable_run_authority_ambiguous');
    assert.equal(verdict.runId, runId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_guard_uses_boundary_snapshot_while_live_result_writer_has_an_uncommitted_mode_tail', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
    } = await load(STORE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({
      controlRoot: root,
      faults: {
        nextFault: () => 'afterAppendBeforeSync',
      },
    });
    const runId = 'run-result-live-boundary';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'result',
        task: null,
        status: 'active',
      },
      acceptedCommands: {},
      cancelled: false,
    });
    const runDir = await store.runDir(runId);
    const ledger = path.join(runDir, 'ledger.log');
    const interrupted = await store.transact(runId, {}, (state) => {
      state.run = {
        ...state.run,
        mode: 'worktree',
        task: 'T933',
      };
      return {
        state,
        events: [{ type: 'uncommitted_mode_change' }],
      };
    }).catch((error) => error);
    assert.equal(interrupted?.code, 'ledger_sync_failed');
    const boundary = await store.readBoundary(runId);
    assert.ok(
      (await stat(ledger)).size > boundary.offset,
      'the fixture must leave a live uncommitted ledger tail',
    );
    const before = await readFile(ledger);

    const verdict = await checkLegacyWriter({
      controlRoot: root,
      task: 'T933',
      operation: 'claim',
    });
    assert.equal(verdict.allowed, true, JSON.stringify(verdict));
    assert.deepEqual(await readFile(ledger), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('empty_collab_directory_and_verified_result_runs_keep_legacy_writer_usable', async () => {
  const root = await makeRoot();
  try {
    const {
      CollabStore,
      checkLegacyWriter,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);

    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        task: 'T900',
        operation: 'claim',
      })).allowed,
      true,
    );

    const collabDir = path.join(root, '.relay', 'collab');
    await mkdir(collabDir, { recursive: true, mode: 0o700 });
    await chmod(collabDir, 0o700);
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        task: 'T900',
        operation: 'claim',
      })).allowed,
      true,
    );

    const residualDir = path.join(collabDir, 'T088-briefs');
    await mkdir(residualDir, { recursive: true });
    await writeFile(path.join(residualDir, 'note.md'), 'residual only\n', 'utf8');
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        task: 'T900',
        operation: 'maintenance',
      })).allowed,
      true,
    );

    const store = new CollabStore({ controlRoot: root });
    await store.initializeRun('run-active-evidence', {
      run: {
        runId: 'run-active-evidence',
        controlRoot: await realpath(root),
        mode: 'result',
        task: 'T900',
        status: 'active',
      },
      sequence: 0,
      cancelled: false,
    });
    const affected = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'claim',
    });
    assert.equal(affected.allowed, true, JSON.stringify(affected));
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        task: 'T901',
        operation: 'claim',
      })).allowed,
      true,
    );

    const runDir = await store.runDir('run-active-evidence');
    const boundaryPath = path.join(runDir, 'boundary.json');
    await writeFile(boundaryPath, '{damaged boundary', 'utf8');
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        operation: 'maintenance',
      })).allowed,
      false,
    );
    await rm(boundaryPath);
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        task: 'T900',
        operation: 'claim',
      })).allowed,
      true,
    );
    await rm(runDir, { recursive: true, force: true });
    await writeFile(runDir, 'not a run directory', 'utf8');
    const corruptRun = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'claim',
    });
    assert.equal(corruptRun.allowed, true);
    assert.equal(corruptRun.runId, undefined);
    await rm(runDir);
    await ensureBindingLedger(root);

    await store.initializeRun('run-durable-with-empty-bindings', {
      run: {
        runId: 'run-durable-with-empty-bindings',
        controlRoot: await realpath(root),
        mode: 'result',
        task: 'T900',
        status: 'active',
      },
      cancelled: false,
    });
    const durableWithBindings = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'claim',
    });
    assert.equal(durableWithBindings.allowed, true, JSON.stringify(durableWithBindings));
    await rm(await store.runDir('run-durable-with-empty-bindings'), {
      recursive: true,
      force: true,
    });

    const lock = await makeClaimFixture(root, { task: 'T900' });
    const executionRoot = path.join(root, '.relay', 'worktrees', 'T900');
    await execFile('git', ['init', '-q', '-b', 'relay/T900', executionRoot]);
    const binding = await publishRootBinding({
      controlRoot: root,
      runId: 'run-active-binding',
      mode: 'worktree',
      task: 'T900',
      initiatorId: 'initiator-1',
      executionRoot,
      executionBranch: 'relay/T900',
      baseSha: 'b'.repeat(40),
      claimGeneration: await readClaimGeneration(root, 'T900'),
    });
    assert.equal(binding.status, 'active');
    assert.notEqual(binding.claimGeneration, `claim:${lock.token}`);

    const related = await checkLegacyWriter({
      controlRoot: root,
      task: 'T900',
      operation: 'session_end',
    });
    assert.equal(related.allowed, false);
    assert.equal(related.runId, 'run-active-binding');
    assert.equal(
      (await checkLegacyWriter({
        controlRoot: root,
        task: 'T901',
        operation: 'session_end',
      })).allowed,
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy_writer_guard_version_has_trusted_producer', async () => {
  const root = await makeRoot('rel-LtD2r8-');
  const initializedRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-init-config-'));
  let writer = null;
  try {
    const { dispatch } = await load(path.join(ROOT, 'src', 'contract.mjs'));
    const {
      assertLegacyWriterCoverage,
      registerLegacyWriter,
    } = await load(STORE_MODULE);

    const initialized = await dispatch('relay_init', {
      root: initializedRoot,
      name: 'collab manifest config',
      preset: 'minimal',
    });
    assert.notEqual(initialized.isError, true, initialized.content?.[0]?.text);
    const initializedManifest = JSON.parse(
      await readFile(path.join(initializedRoot, '.relay', 'manifest.json'), 'utf8'),
    );
    assert.equal(initializedManifest.collab?.legacyWriterGuardVersion, 1);
    await assert.rejects(
      stat(path.join(initializedRoot, '.relay', 'collab', 'writers.json')),
      (error) => error?.code === 'ENOENT',
    );

    const manifestPath = path.join(root, '.relay', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.collab;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const synced = await dispatch('relay_sync', { root });
    assert.notEqual(synced.isError, true, synced.content?.[0]?.text);
    const syncedManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(syncedManifest.collab?.legacyWriterGuardVersion, 1);
    const invalidCollab = `${JSON.stringify({ ...syncedManifest, collab: 'legacy-placeholder' }, null, 2)}\n`;
    await writeFile(manifestPath, invalidCollab);
    const legacySync = await dispatch('relay_sync', { root });
    assert.notEqual(legacySync.isError, true, legacySync.content?.[0]?.text);
    assert.equal(await readFile(manifestPath, 'utf8'), invalidCollab);
    const { readManifestConfig, writeManifestAtomic } = await load(path.join(ROOT, 'src', 'config.mjs'));
    const { manifestHash } = await readManifestConfig(root);
    await writeFile(manifestPath, `${JSON.stringify(syncedManifest, null, 2)}\n`);
    await assert.rejects(
      writeManifestAtomic(manifestPath, invalidCollab, { expectedHash: manifestHash }),
      { name: 'ProtocolConflictError' },
    );
    assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), syncedManifest);
    await assert.rejects(
      stat(path.join(root, '.relay', 'collab', 'writers.json')),
      (error) => error?.code === 'ENOENT',
    );

    const doctor = await dispatch('relay_doctor', { root });
    const doctorText = doctor.content?.[0]?.text || '';
    const manifestRows = doctorText.split('\n').filter((line) => /^\| D2 /.test(line));
    assert.equal(manifestRows.length, 1, doctorText);
    const [d2Line] = manifestRows;
    assert.match(d2Line || '', /OK/);
    assert.match(d2Line || '', /writers\.json|活进程/);
    assert.doesNotMatch(doctorText, /manifest.*未知键|未知键:collab/);

    const writerDir = path.join(root, 'src');
    const writerEntry = path.join(writerDir, 'index.mjs');
    await mkdir(writerDir, { recursive: true });
    await writeFile(writerEntry, 'setInterval(() => {}, 1000);\n', 'utf8');
    writer = spawn(process.execPath, [writerEntry], {
      cwd: root,
      stdio: 'ignore',
    });
    await sleep(50);
    const started = await execFile('ps', ['-o', 'lstart=', '-p', String(writer.pid)]);
    const startToken = started.stdout.trim();
    const writerInventory = async () => [{
      pid: writer.pid,
      startToken,
      cwd: root,
      command: `node ${writerEntry}`,
    }];

    await assert.rejects(
      assertLegacyWriterCoverage(root, { writerInventory }),
      (error) => error?.code === 'writer_coverage_unknown',
    );
    const advertised = await registerLegacyWriter(root, {
      pid: writer.pid,
      startToken,
    });
    assert.equal(advertised.guardVersion, 1);
    const coverage = await assertLegacyWriterCoverage(root, { writerInventory });
    assert.equal(coverage.ok, true);
    assert.equal(coverage.version, 1);
    const registry = JSON.parse(
      await readFile(path.join(root, '.relay', 'collab', 'writers.json'), 'utf8'),
    );
    assert.deepEqual(
      registry.writers.map((record) => [record.pid, record.guardVersion]),
      [[writer.pid, 1]],
    );
  } finally {
    if (writer && writer.exitCode == null) {
      writer.kill('SIGTERM');
      await new Promise((resolve) => writer.once('exit', resolve));
    }
    await rm(root, { recursive: true, force: true });
    await rm(initializedRoot, { recursive: true, force: true });
  }
});

test('finalizer_cancel_returns_effect_unknown_when_binding_settlement_fails', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T995' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { CollabFinalizer } = await load(FINALIZE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-finalizer-binding-settlement-failure';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T995',
        initiatorId: 'initiator-1',
        status: 'active',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T995',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T995',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T995'),
    });
    await store.transact(runId, {}, (state) => {
      state.finalize = {
        runId,
        finalizeId: 'finalize-binding-settlement-failure',
        candidateId: 'candidate-binding-settlement-failure',
        mode: 'worktree',
        task: 'T995',
        status: 'accepted',
      };
      state.rootBindingIntent.bindingId = 'binding-99999999-9999-4999-8999-999999999999';
      return { state };
    });

    const finalizer = new CollabFinalizer({ controlRoot: root, store });
    const cancelled = await finalizer.cancel(runId, {
      requestId: 'finalizer-binding-settlement-failure',
      reason: 'fixture settlement failure',
    });
    assert.equal(cancelled.status, 'effect_unknown', JSON.stringify(cancelled));
    assert.equal(cancelled.code, 'binding_settlement_failed');
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.finalize.status, 'cancelled');
    assert.equal(recovered.state.finalize.lastError.code, 'binding_settlement_failed');
    assert.equal(recovered.state.finalize.lastError.cause.code, 'binding_history_corrupt');
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.find((binding) => binding.runId === runId).status,
      'active',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('finalizer_cancel_without_finalize_attempts_binding_settlement', async () => {
  const root = await makeRoot();
  const managed = await makeManagedWorktreeFixture(root, { task: 'T996' });
  try {
    const {
      CollabStore,
      COLLAB_BINDING_REL,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { CollabFinalizer } = await load(FINALIZE_MODULE);
    await ensureBindingLedger(root);
    const store = new CollabStore({ controlRoot: root });
    const runId = 'run-finalizer-no-operation-settlement-failure';
    await store.initializeRun(runId, {
      run: {
        runId,
        controlRoot: await realpath(root),
        mode: 'worktree',
        task: 'T996',
        initiatorId: 'initiator-1',
        status: 'active',
        planRevision: 0,
        constraints: { version: 1, participants: [] },
        participants: [],
        nodes: [],
        turns: [],
        messages: [],
        results: [],
        candidates: [],
        blocked: null,
      },
      cancelled: false,
    });
    await publishRootBinding({
      controlRoot: root,
      runId,
      mode: 'worktree',
      task: 'T996',
      initiatorId: 'initiator-1',
      executionRoot: managed.executionRoot,
      executionBranch: 'relay/T996',
      baseSha: managed.baseline,
      claimGeneration: await readClaimGeneration(root, 'T996'),
    });
    await store.transact(runId, {}, (state) => {
      state.rootBindingIntent.generation = 2;
      return { state };
    });

    const finalizer = new CollabFinalizer({ controlRoot: root, store });
    const cancelled = await finalizer.cancel(runId, {
      requestId: 'finalizer-no-operation-settlement-failure',
      reason: 'fixture no-finalize settlement failure',
    });
    assert.equal(cancelled.status, 'effect_unknown', JSON.stringify(cancelled));
    assert.equal(cancelled.code, 'binding_settlement_failed');
    const bindings = JSON.parse(
      await readFile(path.join(root, COLLAB_BINDING_REL), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.find((binding) => binding.runId === runId).status,
      'active',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancel_without_finalize_releases_only_own_binding', async () => {
  const terminatedRoot = await makeRoot();
  const unknownRoot = await makeRoot();
  const publishingRoot = await makeRoot();
  let terminatedHandle = null;
  let unknownHandle = null;
  let publishingHandle = null;
  const startedUnknown = deferred();
  const releaseUnknown = deferred();
  try {
    const {
      CollabStore,
      ensureBindingLedger,
      publishRootBinding,
      readClaimGeneration,
    } = await load(STORE_MODULE);
    const { startCoordinator } = await load(COORDINATOR_MODULE);
    const controlRoot = await realpath(terminatedRoot);

    await makeManagedWorktreeFixture(terminatedRoot, { task: 'T900' });
    await mkdir(path.join(terminatedRoot, '.relay', 'claims'), { recursive: true });
    await writeFile(
      path.join(terminatedRoot, '.relay', 'claims', 'T901.lock'),
      `${JSON.stringify({
        version: 2,
        holder: 'fixture-model',
        token: 'second-binding-token',
        acquiredAt: '2026-12-10T00:00:00.000Z',
        ttlMinutes: 240,
      })}\n`,
      'utf8',
    );
    const secondExecutionRoot = path.join(terminatedRoot, '.relay', 'worktrees', 'T901');
    const baseline = (await execFile(
      'git',
      ['-C', terminatedRoot, 'rev-parse', 'HEAD'],
    )).stdout.trim();
    await execFile('git', [
      '-C',
      terminatedRoot,
      'worktree',
      'add',
      '-q',
      '-b',
      'relay/T901',
      secondExecutionRoot,
      baseline,
    ]);
    await ensureBindingLedger(terminatedRoot);
    await publishRootBinding({
      controlRoot: terminatedRoot,
      runId: 'run-other-binding',
      mode: 'worktree',
      task: 'T901',
      initiatorId: 'initiator-1',
      executionRoot: secondExecutionRoot,
      executionBranch: 'relay/T901',
      baseSha: baseline,
      claimGeneration: await readClaimGeneration(terminatedRoot, 'T901'),
    });

    const started = new Map([
      ['node-a', deferred()],
      ['node-b', deferred()],
    ]);
    const released = new Map([
      ['node-a', deferred()],
      ['node-b', deferred()],
    ]);
    const worktreeManagerFor = (root) => ({
      async createWriterWorktree(request) {
        const workspacePath = path.join(
          root, '.relay', 'collab', request.runId, 'worktrees', request.nodeId,
        );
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
    });
    const terminatedAdapter = (adapterId) => {
      const adapter = createSyntheticAdapter({
        adapterId,
        script: async ({ nodeId }) => {
          started.get(nodeId).resolve();
          await released.get(nodeId).promise;
          return { outcome: 'propose', body: { nodeId } };
        },
      });
      adapter.cancelTurn = async (turn) => {
        released.get(turn.nodeId).resolve();
        return {
          ok: true,
          status: 'terminated',
          callRef: turn.callRef,
          termination: { exited: true, reason: 'fixture terminated' },
        };
      };
      return adapter;
    };
    terminatedHandle = await startCoordinator({
      controlRoot: terminatedRoot,
      store: new CollabStore({ controlRoot: terminatedRoot }),
      brokers: [initiatorBroker()],
      adapters: {
        'worker-a': terminatedAdapter('synthetic-a'),
        'worker-b': terminatedAdapter('synthetic-b'),
      },
      worktreeManager: worktreeManagerFor(terminatedRoot),
      writerInventory: async () => [],
    });
    const terminatedClient = terminatedHandle.createBrokerClient('initiator');
    const participants = [
      {
        participantId: 'worker-a',
        adapterId: 'synthetic-a',
        role: 'worker',
        writeScope: [],
      },
      {
        participantId: 'worker-b',
        adapterId: 'synthetic-b',
        role: 'worker',
        writeScope: [],
      },
    ];
    const start = await terminatedClient.invoke({
      root: controlRoot,
      action: 'start',
      mode: 'worktree',
      task: 'T900',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'cancel-before-finalize-start',
    });
    assert.equal(start.receipt.status, 'accepted', JSON.stringify(start));
    const runId = start.receipt.details.runId;
    const planned = await terminatedClient.invoke({
      root: controlRoot,
      action: 'plan',
      runId,
      expectedPlanRevision: 0,
      participants,
      nodes: [
        {
          nodeId: 'node-a',
          participantId: 'worker-a',
          nodeRevision: 1,
          grantVersion: 1,
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        },
        {
          nodeId: 'node-b',
          participantId: 'worker-b',
          nodeRevision: 1,
          grantVersion: 1,
          dependsOn: [],
          inputRefs: [],
          writeScope: [],
        },
      ],
      requestId: 'cancel-before-finalize-plan',
    });
    assert.equal(planned.receipt.status, 'completed', JSON.stringify(planned));
    await Promise.all([...started.values()].map((item) => item.promise));

    const nodeCancel = await terminatedClient.invoke({
      root: controlRoot,
      action: 'cancel',
      runId,
      nodeId: 'node-a',
      requestId: 'cancel-individual-node',
    });
    assert.equal(nodeCancel.receipt.status, 'completed', JSON.stringify(nodeCancel));
    let bindings = JSON.parse(
      await readFile(path.join(terminatedRoot, '.relay', 'collab', 'bindings.json'), 'utf8'),
    ).bindings;
    assert.equal(bindings.find((item) => item.runId === runId)?.status, 'active');

    const cancelRequest = {
      root: controlRoot,
      action: 'cancel',
      runId,
      requestId: 'cancel-without-finalize',
    };
    const cancelled = await terminatedClient.invoke(cancelRequest);
    assert.equal(cancelled.receipt.status, 'completed', JSON.stringify(cancelled));
    bindings = JSON.parse(
      await readFile(path.join(terminatedRoot, '.relay', 'collab', 'bindings.json'), 'utf8'),
    ).bindings;
    const settled = bindings.find((item) => item.runId === runId);
    assert.equal(settled.status, 'settled');
    const settledAt = settled.settledAt;
    assert.equal(bindings.find((item) => item.runId === 'run-other-binding')?.status, 'active');

    const replay = await terminatedClient.invoke(cancelRequest);
    assert.deepEqual(replay.receipt, cancelled.receipt);
    bindings = JSON.parse(
      await readFile(path.join(terminatedRoot, '.relay', 'collab', 'bindings.json'), 'utf8'),
    ).bindings;
    assert.equal(
      bindings.filter((item) => item.runId === runId && item.status === 'settled').length,
      1,
    );
    assert.equal(bindings.find((item) => item.runId === runId)?.settledAt, settledAt);

    await makeManagedWorktreeFixture(unknownRoot, { task: 'T920' });
    const unknownAdapter = createSyntheticAdapter({
      adapterId: 'synthetic-a',
      script: async () => {
        startedUnknown.resolve();
        await releaseUnknown.promise;
        return { outcome: 'propose', body: { unknown: true } };
      },
    });
    unknownAdapter.cancelTurn = async (turn) => {
      releaseUnknown.resolve();
      return {
        ok: false,
        status: 'unknown',
        callRef: turn.callRef,
        evidence: 'fixture cancellation outcome is unknown',
      };
    };
    const unknownStore = new CollabStore({ controlRoot: unknownRoot });
    unknownHandle = await startCoordinator({
      controlRoot: unknownRoot,
      store: unknownStore,
      brokers: [initiatorBroker()],
      adapters: { 'worker-a': unknownAdapter },
      worktreeManager: worktreeManagerFor(unknownRoot),
      writerInventory: async () => [],
    });
    const unknownClient = unknownHandle.createBrokerClient('initiator');
    const unknownStart = await unknownClient.invoke({
      root: await realpath(unknownRoot),
      action: 'start',
      mode: 'worktree',
      task: 'T920',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'cancel-unknown-start',
    });
    assert.equal(unknownStart.receipt.status, 'accepted', JSON.stringify(unknownStart));
    const unknownRunId = unknownStart.receipt.details.runId;
    const unknownPlanned = await unknownClient.invoke({
      root: await realpath(unknownRoot),
      action: 'plan',
      runId: unknownRunId,
      expectedPlanRevision: 0,
      participants,
      nodes: [{
        nodeId: 'node-a',
        participantId: 'worker-a',
        nodeRevision: 1,
        grantVersion: 1,
        dependsOn: [],
        inputRefs: [],
        writeScope: [],
      }],
      requestId: 'cancel-unknown-plan',
    });
    assert.equal(unknownPlanned.receipt.status, 'completed', JSON.stringify(unknownPlanned));
    await startedUnknown.promise;
    for (const turnStatus of ['capturing', 'cancelling']) {
      await unknownStore.transact(unknownRunId, {}, (state) => {
        state.run.turns[0].status = turnStatus;
        return { state };
      });
      const interrupted = await unknownClient.invoke({
        root: await realpath(unknownRoot),
        action: 'cancel',
        runId: unknownRunId,
        requestId: 'cancel-with-interrupted-turn',
      });
      assert.equal(interrupted.receipt.status, 'effect_unknown', JSON.stringify(interrupted));
      const bindings = JSON.parse(
        await readFile(path.join(unknownRoot, '.relay', 'collab', 'bindings.json'), 'utf8'),
      ).bindings;
      assert.equal(bindings.find((binding) => binding.runId === unknownRunId)?.status, 'active');
    }
    await unknownStore.transact(unknownRunId, {}, (state) => {
      state.run.turns[0].status = 'active';
      return { state };
    });
    const unknownCancel = await unknownClient.invoke({
      root: await realpath(unknownRoot),
      action: 'cancel',
      runId: unknownRunId,
      requestId: 'cancel-with-interrupted-turn',
    });
    assert.equal(unknownCancel.receipt.status, 'effect_unknown', JSON.stringify(unknownCancel));
    const unknownBindings = JSON.parse(
      await readFile(path.join(unknownRoot, '.relay', 'collab', 'bindings.json'), 'utf8'),
    ).bindings;
    assert.equal(
      unknownBindings.find((item) => item.runId === unknownRunId)?.status,
      'active',
    );

    await makeManagedWorktreeFixture(publishingRoot, { task: 'T930' });
    const publishingStore = new CollabStore({ controlRoot: publishingRoot });
    publishingHandle = await startCoordinator({
      controlRoot: publishingRoot,
      store: publishingStore,
      brokers: [initiatorBroker()],
      worktreeManager: worktreeManagerFor(publishingRoot),
      writerInventory: async () => [],
    });
    const publishingClient = publishingHandle.createBrokerClient('initiator');
    const publishingStart = await publishingClient.invoke({
      root: await realpath(publishingRoot),
      action: 'start',
      mode: 'worktree',
      task: 'T930',
      constraints: {
        version: 1,
        participants,
        allowedModes: ['worktree'],
        returnTo: 'managed',
        acceptance: 'node --test fixture.mjs',
      },
      requestId: 'cancel-publishing-start',
    });
    assert.equal(publishingStart.receipt.status, 'accepted', JSON.stringify(publishingStart));
    const publishingRunId = publishingStart.receipt.details.runId;
    await publishingStore.transact(publishingRunId, {}, (state) => {
      state.finalize = {
        status: 'publishing',
        finalizeId: 'fixture-finalize',
        publishIntent: { marker: 'fixture-marker' },
      };
      return {
        state,
        events: [{ type: 'fixture_publishing' }],
      };
    });
    const publishingCancel = await publishingClient.invoke({
      root: await realpath(publishingRoot),
      action: 'cancel',
      runId: publishingRunId,
      requestId: 'cancel-during-publishing',
    });
    assert.equal(
      publishingCancel.receipt.status,
      'effect_unknown',
      JSON.stringify(publishingCancel),
    );
    assert.equal(publishingCancel.receipt.code, 'publish_in_progress');
    const publishingBindings = JSON.parse(
      await readFile(path.join(publishingRoot, '.relay', 'collab', 'bindings.json'), 'utf8'),
    ).bindings;
    assert.equal(
      publishingBindings.find((item) => item.runId === publishingRunId)?.status,
      'active',
    );
    await publishingStore.transact(publishingRunId, {}, (state) => {
      Object.assign(state.finalize, { status: 'prepared', mode: 'worktree', task: 'T930' });
      return { state };
    });
    const claimPath = path.join(publishingRoot, '.relay', 'claims', 'T930.lock');
    const claim = JSON.parse(await readFile(claimPath, 'utf8'));
    await writeFile(claimPath, `${JSON.stringify({ ...claim, token: 'new-claim-generation' })}\n`);
    const staleCancel = await publishingClient.invoke({
      root: await realpath(publishingRoot),
      action: 'cancel',
      runId: publishingRunId,
      requestId: 'cancel-after-claim-changed',
    });
    assert.equal(staleCancel.receipt.status, 'effect_unknown', JSON.stringify(staleCancel));
    assert.equal(staleCancel.receipt.details.binding.code, 'stale_claim_generation');
  } finally {
    releaseUnknown.resolve();
    if (terminatedHandle) await terminatedHandle.close().catch(() => {});
    if (unknownHandle) await unknownHandle.close().catch(() => {});
    if (publishingHandle) await publishingHandle.close().catch(() => {});
    await rm(terminatedRoot, { recursive: true, force: true });
    await rm(unknownRoot, { recursive: true, force: true });
    await rm(publishingRoot, { recursive: true, force: true });
  }
});

test('different_task_can_claim_during_active_run', async (t) => {
  const root = await makeRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const bound = await makeManagedWorktreeFixture(root);
  const { dispatch } = await import('../src/contract.mjs');
  const { ensureBindingLedger, publishRootBinding, readClaimGeneration } = await load(STORE_MODULE);
  const taskFile = path.join(root, 'TASKS.md');
  const before = await readFile(taskFile, 'utf8');
  await writeFile(taskFile, `${before}\n- [ ] T931 unrelated task\n  验收: node --test fixture.mjs\n`);

  await ensureBindingLedger(root);
  await publishRootBinding({
    controlRoot: root,
    runId: 'run-dispatch-task-scope',
    mode: 'worktree',
    task: 'T930',
    initiatorId: 'initiator-1',
    executionRoot: bound.executionRoot,
    executionBranch: 'relay/T930',
    baseSha: bound.baseline,
    claimGeneration: await readClaimGeneration(root, 'T930'),
  });

  const related = await dispatch('relay_claim', { root, task: 'T930', model: 'fixture-model' });
  assert.equal(related.isError, true);
  assert.match(related.content[0].text, /run-dispatch-task-scope/);

  const unrelated = await dispatch('relay_claim', { root, task: 'T931', model: 'other-model' });
  assert.notEqual(unrelated.isError, true, unrelated.content[0].text);
  assert.match(await readFile(taskFile, 'utf8'), /\[~\] T931.*other-model/);
});

test('writer_inventory_ignores_only_confirmed_exits_during_identity_lookup', async () => {
  const root = await makeRoot();
  try {
    const { pid } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      child.once('error', reject);
      child.once('exit', () => resolve(child));
    });
    // The initial process list still contains a now-exited writer. Identity
    // probes fail for both it and a live writer. Only ESRCH permits omission.
    const ps = path.join(root, 'ps');
    await writeFile(ps, [
      '#!/bin/sh',
      '[ "$1" = "-axo" ] || exit 1',
      `echo '${pid} node src/cli.mjs'`,
      `echo "${process.pid} node $PWD/src/index.mjs"`,
      '',
    ].join('\n'), { mode: 0o700 });
    const { stdout } = await execFile(process.execPath, ['--input-type=module', '-e', [
      `import { discoverLegacyWriterInventory } from ${JSON.stringify(pathToFileURL(COORDINATOR_MODULE).href)};`,
      'console.log(JSON.stringify(await discoverLegacyWriterInventory()));',
    ].join('\n')], { cwd: root, env: { PATH: root } });
    const writers = JSON.parse(stdout);
    assert.deepEqual(writers.map((writer) => writer.pid), [process.pid]);
    assert.equal(writers[0].startToken, null);
    const { assertLegacyWriterCoverage } = await load(STORE_MODULE);
    await assert.rejects(
      assertLegacyWriterCoverage(root, { writerInventory: async () => writers }),
      { code: 'writer_coverage_unknown' },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
