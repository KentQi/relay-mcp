#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile as execFileCallback, fork } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureHostOptions } from './fixtures/collab/official-host-process.mjs';
import { canonicalClaudeFixtureStdout } from './fixtures/collab/claude-fixture-stdout.mjs';
import {
  sanitizedChildEnv,
  sanitizedChildExecArgv,
} from './fixtures/collab/node-options-env.mjs';
import { ADAPTER_OPERATIONS } from '../src/engines/collab/contract.mjs';
import { loadSyntheticFencedWorktrees } from './fixtures/collab/collab-boundary-loader.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-adapter.mjs';
import {
  createSyntheticAdapter as createSchedulerSyntheticAdapter,
  deferred,
} from './fixtures/collab/synthetic-scheduler-adapter.mjs';
import { FixtureSchedulerRuntime } from './fixtures/collab/fixture-scheduler-runtime.mjs';
import {
  createClaudeAdapter,
} from '../src/engines/collab/adapters/claude.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'src', 'cli.mjs');
const MCP_PATH = path.join(ROOT, 'src', 'index.mjs');
const HOST_PATH = path.join(ROOT, 'src', 'engines', 'collab', 'host.mjs');
const HOST_URL = pathToFileURL(HOST_PATH).href;
const COORDINATOR_MODULE = path.join(ROOT, 'src', 'engines', 'collab', 'coordinator.mjs');
const COORDINATOR_URL = pathToFileURL(COORDINATOR_MODULE).href;
const STORE_URL = pathToFileURL(path.join(ROOT, 'src', 'engines', 'collab', 'store.mjs')).href;
const WINDOWS_SECURITY_URL = pathToFileURL(
  path.join(ROOT, 'src', 'engines', 'collab', 'windows-security.mjs'),
).href;
const execFile = promisify(execFileCallback);
const HOST_SUITE = 'scripts/smoke-collab-host.mjs';
const observedRequiredCases = new Set();
const requiredSuite = String(process.env.RELAY_COLLAB_REQUIRED_SUITE || '')
  .replaceAll('\\', '/');
const requiredCases = String(process.env.RELAY_COLLAB_REQUIRED_CASE || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
if (requiredSuite && requiredCases.length > 0) {
  process.on('exit', () => {
    if (requiredSuite !== HOST_SUITE) return;
    const missing = requiredCases.filter((item) => !observedRequiredCases.has(item));
    if (missing.length === 0) return;
    for (const item of missing) {
      console.error(`Required collaboration host case did not execute: ${item}`);
    }
    process.exitCode = 1;
  });
}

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

const syntheticCliResult = (body, sessionId) => `${[
  { type: 'session.started', session_id: sessionId },
  {
    type: 'result',
    subtype: 'success',
    result: JSON.stringify({
      outcome: 'propose',
      body,
    }),
  },
  { type: 'turn.completed' },
].map((event) => JSON.stringify(event)).join('\n')}\n`;

const measuredSyntheticCapability = async () => ({
  ok: true,
  status: 'ready',
  verified: true,
  version: '1.0.0',
  transport: 'stdio',
  authentication: {
    status: 'authenticated',
    evidenceRef: 'fixture://synthetic-authentication',
  },
  evidenceRef: 'fixture://synthetic-capability',
  catalogEvidenceRef: 'fixture://synthetic-catalog',
  models: ['fixture-model'],
  modelEfforts: {
    'fixture-model': ['low'],
  },
  defaultModel: 'fixture-model',
  defaultEffort: 'low',
  effectiveConfigurations: [{
    model: 'fixture-model',
    effort: 'low',
    evidenceRef: 'fixture://synthetic-configuration',
  }],
});

const createOfficialClaudeHostFixture = (runCommand) => createClaudeAdapter({
  binary: '/fixture/official-claude',
  runCommand: async (invocation, ...rest) => {
    const response = await runCommand(invocation, ...rest);
    return {
      ...response,
      stdout: canonicalClaudeFixtureStdout(response?.stdout, invocation),
    };
  },
  probeVerifier: async () => ({
    ok: true,
    status: 'ready',
    verified: true,
    version: '2.1.325',
    transport: 'stream-json',
    evidenceRef: 'fixture://official-claude-host-runtime',
    authentication: {
      status: 'authenticated',
      evidenceRef: 'fixture://official-claude-host-authentication',
    },
    catalogEvidenceRef: 'fixture://official-claude-host-catalog',
    operations: [...ADAPTER_OPERATIONS],
    models: ['fixture-model'],
    modelEfforts: {
      'fixture-model': ['low'],
    },
    defaultModel: 'fixture-model',
    defaultEffort: 'low',
    supportsEffort: true,
    efforts: ['low'],
    effectiveConfigurations: [{
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://official-claude-host-configuration',
    }],
  }),
  profile: {
    status: 'ready',
    verified: true,
    version: '2.1.325',
    evidenceRef: 'fixture://official-claude-host-runtime',
    models: ['fixture-model'],
    modelEfforts: {
      'fixture-model': ['low'],
    },
    defaultModel: 'fixture-model',
    defaultEffort: 'low',
    supportsEffort: true,
    efforts: ['low'],
    effectiveConfigurations: [{
      model: 'fixture-model',
      effort: 'low',
      evidenceRef: 'fixture://official-claude-host-configuration',
    }],
  },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const removeTempTree = (target) => rm(target, {
  recursive: true,
  force: true,
  maxRetries: process.platform === 'win32' ? 5 : 0,
  retryDelay: 100,
});

const removeTempTreeAfterFailure = async (target, error) => {
  try {
    await removeTempTree(target);
  } catch (cleanupError) {
    if (error && typeof error === 'object') error.cleanupError = cleanupError;
  }
};

const makeRoot = async (prefix = 'relay-collab-host-', runGit = execFile) => {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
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
    await runGit('git', ['init', '-q', root]);
    await runGit('git', ['-C', root, 'config', 'user.name', 'Relay Fixture']);
    await runGit('git', ['-C', root, 'config', 'user.email', 'relay@example.invalid']);
    await runGit('git', ['-C', root, 'add', '.']);
    await runGit('git', ['-C', root, 'commit', '-qm', 'host fixture baseline']);
    return await realpath(root);
  } catch (error) {
    await removeTempTreeAfterFailure(root, error);
    throw error;
  }
};

const constraints = (adapterId = 'codex') => ({
  version: 1,
  participants: [{
    participantId: 'worker-a',
    adapterId,
    role: 'worker',
    writeScope: [],
  }],
  allowedModes: ['result', 'worktree'],
  returnTo: 'managed',
  acceptance: 'fixture',
});

const makeHostFixture = async ({
  root,
  participantAdapterId = 'codex',
  participantAdapter = undefined,
  additionalParticipants = [],
  writeConfigFile = writeFile,
} = {}) => {
  let home = '';
  try {
    home = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-host-config-'));
    const configPath = path.join(home, 'collab-host.json');
    const binaries = await officialAdapterBinaries(home, root);
    const { codex: adapterBinary } = binaries;
    const profiles = officialHostProfiles(root);
    const fixedConstraints = constraints(participantAdapterId);
    const install = participantAdapter === undefined
      ? {
          factory: 'codex-app-server',
          binary: adapterBinary,
          profile: profiles.codex,
          workspaceRoot: root,
          permissionProfile: 'relay_p0',
        }
      : participantAdapter;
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
          adapterId: participantAdapterId,
          ...(install ? { adapter: install } : {}),
        },
        ...additionalParticipants,
      ],
    };
    await writeConfigFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(configPath, 0o600);
    return {
      config,
      configPath,
      adapterBinary,
      binaries,
      fixedConstraints,
      home,
    };
  } catch (error) {
    if (home) await removeTempTreeAfterFailure(home, error);
    await removeTempTreeAfterFailure(root, error);
    throw error;
  }
};

const officialHostProfiles = (workspaceRoot) => ({
  codex: {
    ok: true,
    status: 'ready',
    verified: true,
    transport: 'app-server',
    version: '0.176.0-alpha.10',
    evidenceRef: 'https://learn.chatgpt.com/docs/app-server',
    authentication: {
      status: 'authenticated',
      evidenceRef: 'https://learn.chatgpt.com/docs/app-server',
    },
    operations: [...ADAPTER_OPERATIONS],
    models: ['gpt-6.2-sol'],
    modelEfforts: {
      'gpt-6.2-sol': ['low'],
    },
    supportsEffort: true,
    efforts: ['low'],
    defaultModel: 'gpt-6.2-sol',
    defaultEffort: 'low',
    catalogEvidenceRef: 'https://learn.chatgpt.com/docs/app-server',
    effectiveConfigurations: [{
      model: 'gpt-6.2-sol',
      effort: 'low',
      evidenceRef: 'https://learn.chatgpt.com/docs/app-server',
    }],
    permissionProfile: 'relay_p0',
  },
  kimi: {
    status: 'ready',
    verified: true,
    transport: 'kimi-acp-jsonl',
    version: '2.9.1',
    evidenceRef: 'https://moonshotai.github.io/kimi-code/en/reference/kimi-acp',
    authentication: {
      status: 'authenticated',
      evidenceRef: 'https://moonshotai.github.io/kimi-code/en/reference/kimi-acp',
    },
    operations: [...ADAPTER_OPERATIONS],
    models: ['kimi-k2', 'kimi-k2.5'],
    defaultModel: 'kimi-k2.5',
    supportsEffort: false,
  },
  claude: {
    status: 'ready',
    verified: true,
    transport: 'permission-host-stream-json',
    version: '2.1.325',
    evidenceRef: 'https://code.claude.com/docs/en/headless',
    authentication: {
      status: 'authenticated',
      evidenceRef: 'https://code.claude.com/docs/en/headless',
    },
    operations: [...ADAPTER_OPERATIONS],
    models: ['fixture-model'],
    supportsEffort: false,
    allowedTools: ['Read'],
  },
});

const writeExecutable = async (target, source) => {
  await writeFile(target, source.startsWith('#!') ? source : `#!/usr/bin/env node\n${source}`, 'utf8');
  await chmod(target, 0o700);
  return target;
};

const officialAdapterBinaries = async (directory, workspaceRoot) => {
  const kimiLogPath = path.join(directory, 'kimi-host-fixture.jsonl');
  const codex = await writeExecutable(
    path.join(directory, 'codex-fixture.mjs'),
    `
import readline from 'node:readline';

if (process.argv[2] === '--version') {
  process.stdout.write('codex-cli 0.176.0-alpha.10\\n');
  process.exit(0);
}
if (process.argv[2] !== 'app-server') process.exit(2);

const workspace = ${JSON.stringify(workspaceRoot)};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send({
      id: message.id,
      result: {
        userAgent: 'relay-codex-host-fixture',
        platformFamily: 'unix',
        platformOs: 'macos',
      },
    });
    return;
  }
  if (message.method === 'initialized') return;
  if (message.method === 'permissionProfile/list') {
    send({
      id: message.id,
      result: {
        data: [{ id: 'relay_p0', allowed: true, description: 'host fixture' }],
        nextCursor: null,
      },
    });
    return;
  }
  send({
    id: message.id,
    error: { code: -32000, message: 'unexpected host codex request: ' + message.method },
  });
});
`,
  );
  const kimi = await writeExecutable(
    path.join(directory, 'kimi-fixture.mjs'),
    `
import readline from 'node:readline';
import { appendFileSync, readdirSync, statSync } from 'node:fs';

if (process.argv[2] !== 'acp') process.exit(2);
const cwd = process.cwd();
appendFileSync(${JSON.stringify(kimiLogPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd,
  mode: statSync(cwd).mode & 0o777,
  entries: readdirSync(cwd),
}) + '\\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Kimi Code CLI', version: '2.9.1' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
        },
        authMethods: [],
      },
    });
    return;
  }
  if (message.method === 'session/new') {
    send({
      id: message.id,
      result: {
        sessionId: 'kimi-host-probe-session',
        modes: {
          currentModeId: 'default',
          availableModes: [{ id: 'default', name: 'Default' }],
        },
        configOptions: [{
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'kimi-k2.5',
          options: [
            { value: 'kimi-k2', name: 'Kimi K2' },
            { value: 'kimi-k2.5', name: 'Kimi K2.5' },
          ],
        }],
      },
    });
    return;
  }
  if (message.method === 'session/close') {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === '$/cancelRequest') return;
  if (Object.hasOwn(message, 'id')) {
    send({
      id: message.id,
      error: { code: -32000, message: 'unexpected host kimi request: ' + message.method },
    });
  }
});
`,
  );
  const claude = await writeExecutable(
    path.join(directory, 'claude-fixture.mjs'),
    `
if (process.argv[2] === '--version') {
  process.stdout.write('2.1.325 (Claude Code)\\n');
  process.exit(0);
}
process.exit(2);
`,
  );
  return { codex, kimi, claude, kimiLogPath, workspaceRoot };
};

const makeOfficialAdaptersHostFixture = async (root) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-host-official-'));
  try {
    const configPath = path.join(home, 'collab-host.json');
    const binaries = await officialAdapterBinaries(home, root);
    const profiles = officialHostProfiles(root);
    const config = {
      version: 1,
      controlRoot: root,
      bindings: [
        { id: 'local-user', version: 1, role: 'user' },
        {
          id: 'codex-initiator',
          version: 1,
          role: 'initiator',
          userId: 'local-user',
          preAuthorizedStarts: [],
        },
        {
          id: 'codex-participant',
          version: 1,
          role: 'participant',
          participantId: 'codex-participant',
          adapterId: 'codex',
          adapter: {
            factory: 'codex-app-server',
            binary: binaries.codex,
            profile: profiles.codex,
            workspaceRoot: root,
            permissionProfile: 'relay_p0',
          },
        },
        {
          id: 'kimi-participant',
          version: 1,
          role: 'participant',
          participantId: 'kimi-participant',
          adapterId: 'kimi-code',
          adapter: {
            factory: 'kimi-acp',
            binary: binaries.kimi,
            profile: profiles.kimi,
            workspaceRoot: root,
          },
        },
        {
          id: 'claude-participant',
          version: 1,
          role: 'participant',
          participantId: 'claude-participant',
          adapterId: 'claude-code-permission-host',
          adapter: {
            factory: 'claude-permission-host',
            binary: binaries.claude,
            profile: profiles.claude,
            workspaceRoot: root,
          },
        },
      ],
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(configPath, 0o600);
    return { config, configPath, home, binaries, profiles };
  } catch (error) {
    await removeTempTreeAfterFailure(home, error);
    throw error;
  }
};

const writeFixtureConfig = async (fixture) => {
  await writeFile(
    fixture.configPath,
    `${JSON.stringify(fixture.config, null, 2)}\n`,
    { mode: 0o600 },
  );
  await chmod(fixture.configPath, 0o600);
};

const configureKimiParticipant = (fixture, root) => {
  const participant = fixture.config.bindings.find(
    (binding) => binding.role === 'participant',
  );
  participant.adapterId = 'kimi-code';
  participant.adapter = {
    factory: 'kimi-acp',
    binary: fixture.binaries.kimi,
    profile: officialHostProfiles(root).kimi,
    workspaceRoot: root,
  };
  return participant;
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
    env: sanitizedChildEnv(env),
    execArgv: sanitizedChildExecArgv(),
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

const FIXTURE_HOST_START_TIMEOUT_MS = 10_000;
const FIXTURE_HOST_TERM_GRACE_MS = 1_000;
const FIXTURE_HOST_KILL_WAIT_MS = 1_000;

const fixtureHostExited = (child) => Boolean(
  child && (child.exitCode !== null || child.signalCode !== null),
);

const waitForFixtureHostExit = (child, timeoutMs) => new Promise((resolve) => {
  if (fixtureHostExited(child)) {
    resolve(true);
    return;
  }
  let settled = false;
  let timer = null;
  const finish = (exited) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    child.off('exit', onExit);
    child.off('close', onClose);
    resolve(exited);
  };
  const onExit = () => finish(true);
  const onClose = () => finish(true);
  child.once('exit', onExit);
  child.once('close', onClose);
  timer = setTimeout(() => finish(false), Math.max(25, timeoutMs));
});

const signalFixtureHost = (child, signal) => {
  if (!child?.pid || fixtureHostExited(child)) return false;
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
};

const terminateFixtureHost = async (child) => {
  if (!child || !child.pid || fixtureHostExited(child)) return true;
  const graceful = waitForFixtureHostExit(child, FIXTURE_HOST_TERM_GRACE_MS);
  if (child.connected) {
    try {
      child.disconnect();
    } catch {
      // IPC 通道可能已被子进程关闭
    }
  }
  signalFixtureHost(child, 'SIGTERM');
  if (await graceful) return true;
  const forced = waitForFixtureHostExit(child, FIXTURE_HOST_KILL_WAIT_MS);
  signalFixtureHost(child, 'SIGKILL');
  if (await forced) return true;
  try {
    child.unref();
    child.channel?.unref?.();
  } catch {
    // 极端不可杀场景释放 IPC 句柄，避免拖住测试进程退出
  }
  return false;
};

const startFixtureHost = async (
  { configPath, binaries },
  root,
  entryPath = new URL('./fixtures/collab/official-host-process.mjs', import.meta.url),
) => {
  const child = fork(entryPath, [], {
    cwd: ROOT,
    env: sanitizedChildEnv(),
    execArgv: sanitizedChildExecArgv(),
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  await new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const swallowLateError = () => {};
    const attachErrorSink = () => {
      child.on('error', swallowLateError);
      child.once('close', () => child.off('error', swallowLateError));
    };
    const cleanupStartup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      child.off('error', onError);
      child.off('exit', onExit);
      child.off('message', onMessage);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanupStartup();
      attachErrorSink();
      resolve();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanupStartup();
      attachErrorSink();
      void terminateFixtureHost(child).then(
        () => reject(error),
        () => reject(error),
      );
    };
    const onError = (error) => fail(error);
    const onExit = (code, signal) => fail(
      new Error(`fixture host exited before readiness: ${code ?? signal}`),
    );
    const onMessage = (message) => {
      if (message === 'ready') succeed();
      else fail(new Error('invalid fixture host readiness'));
    };
    timer = setTimeout(
      () => fail(new Error('fixture host did not become ready')),
      FIXTURE_HOST_START_TIMEOUT_MS,
    );
    child.on('error', onError);
    child.on('exit', onExit);
    child.on('message', onMessage);
    try {
      child.send({ fixture: { configPath, binaries }, root }, (error) => {
        if (error) fail(error);
      });
    } catch (error) {
      fail(error);
    }
  });
};

const stopDaemon = async (root, { strict = false } = {}) => {
  const { stopCoordinatorDaemon } = await import(COORDINATOR_URL);
  if (strict) {
    const stopped = await stopCoordinatorDaemon(root, { timeoutMs: 5_000 });
    assert.ok(stopped.stopped || stopped.alreadyOffline, JSON.stringify(stopped));
    return stopped;
  }
  return stopCoordinatorDaemon(root, { timeoutMs: 2_000 }).catch(() => {});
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
    await startFixtureHost(fixture, root);
    const started = await runHostedCli(startRequest, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(started.code, 0, started.stderr || started.stdout);
    assert.equal(started.receipt?.status, 'accepted', JSON.stringify(started.receipt));
    const runId = started.receipt.details.runId;

    const { CollabStore } = await import(STORE_URL);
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

    await stopDaemon(root, { strict: true });

    await startFixtureHost(fixture, root);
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
        env: sanitizedChildEnv(),
        execArgv: sanitizedChildExecArgv(),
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

test('first_host_key_is_atomic', async () => {
  const root = await makeRoot('relay-collab-host-key-');
  const fixture = await makeHostFixture({
    root,
    participantAdapterId: 'synthetic',
    participantAdapter: null,
  });
  const keyPath = `${fixture.configPath}.key`;
  const adapter = createSyntheticAdapter({
    adapterId: 'synthetic',
    probeVerifier: measuredSyntheticCapability,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: 'synthetic 1.0.0\n',
      stderr: '',
    }),
  });
  const load = () => import(HOST_URL).then(({ loadConfiguredCoordinatorOptions }) =>
    loadConfiguredCoordinatorOptions({
      configPath: fixture.configPath,
      controlRoot: root,
      adapters: { synthetic: adapter },
    }));
  try {
    const initialEntries = new Set(await readdir(fixture.home));
    const observedKeyRecords = new Set();
    let observing = true;
    const observer = (async () => {
      while (observing) {
        try {
          observedKeyRecords.add(readFileSync(keyPath, 'utf8'));
        } catch {
          // The formal path is absent until publication.
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    let concurrent;
    try {
      concurrent = await Promise.all(
        Array.from({ length: 256 }, () => load()),
      );
    } finally {
      observing = false;
      await observer;
    }
    assert.equal(
      new Set(concurrent.map((options) => options.hostConfigGeneration)).size,
      1,
    );
    assert.deepEqual(
      [...observedKeyRecords].filter((record) => !/^[a-f0-9]{64}$/.test(record)),
      [],
    );

    const initialKey = await readFile(keyPath, 'utf8');
    assert.match(initialKey, /^[a-f0-9]{64}$/);
    assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
    assert.deepEqual(
      (await readdir(fixture.home)).filter((entry) => !initialEntries.has(entry)),
      [path.basename(keyPath)],
    );

    const user = fixture.config.bindings.find((binding) => binding.role === 'user');
    const initiator = fixture.config.bindings.find(
      (binding) => binding.role === 'initiator',
    );
    user.id = 'local-user-rotated';
    initiator.userId = user.id;
    await writeFixtureConfig(fixture);
    const rotated = await load();
    assert.notEqual(rotated.hostConfigGeneration, concurrent[0].hostConfigGeneration);
    assert.equal(await readFile(keyPath, 'utf8'), initialKey);
    const originalMode = (await stat(fixture.home)).mode & 0o777;
    try {
      await chmod(fixture.home, 0o500);
      assert.equal((await load()).hostConfigGeneration, rotated.hostConfigGeneration);
    } finally {
      await chmod(fixture.home, originalMode);
    }

    await writeFile(keyPath, 'incomplete', { mode: 0o600 });
    await chmod(keyPath, 0o600);
    await assert.rejects(load(), (error) => error?.code === 'invalid_host_config'
      && /host key is invalid/.test(error.message));
    assert.equal(await readFile(keyPath, 'utf8'), 'incomplete');

    const replacementPath = path.join(fixture.home, 'replacement.key');
    await writeFile(replacementPath, initialKey, { mode: 0o600 });
    await chmod(replacementPath, 0o600);
    await rm(keyPath, { force: true });
    await symlink(replacementPath, keyPath);
    await assert.rejects(load(), (error) => error?.code === 'invalid_host_config'
      && /host key.*regular file|host key.*replaced/.test(error.message));
    assert.equal(await readFile(replacementPath, 'utf8'), initialKey);

    await rm(keyPath, { force: true });
    await mkdir(keyPath);
    const failedPublicationEntries = new Set(await readdir(fixture.home));
    await assert.rejects(load(), (error) => error?.code === 'invalid_host_config');
    assert.deepEqual(
      (await readdir(fixture.home)).filter(
        (entry) => !failedPublicationEntries.has(entry),
      ),
      [],
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host config requires the exact private 0600 file mode', async () => {
  const root = await makeRoot('relay-collab-host-mode-');
  const fixture = await makeHostFixture({ root });
  try {
    await chmod(fixture.configPath, 0o700);
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /host config.*0600|mode 0600/i.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host profile rejects secret-like metadata and non-official evidence', async () => {
  const root = await makeRoot('relay-collab-host-profile-evidence-');
  const fixture = await makeHostFixture({ root });
  const participant = fixture.config.bindings.find(
    (binding) => binding.role === 'participant',
  );
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    participant.adapter.profile.evidenceRef =
      `https://learn.chatgpt.com/docs/app-server/sk-ant-${'A'.repeat(28)}`;
    await writeFixtureConfig(fixture);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /secret-like content/.test(error.message),
    );

    participant.adapter.profile.evidenceRef =
      'http://learn.chatgpt.com/docs/app-server';
    await writeFixtureConfig(fixture);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /evidenceRef.*HTTPS|official.*HTTPS/i.test(error.message),
    );

    participant.adapter.profile.evidenceRef = 'https://learn.chatgpt.com/docs/app-server';
    for (const invalid of [
      'https://user:password@learn.chatgpt.com/docs/app-server',
      'https://learn.chatgpt.com:444/docs/app-server',
      'https://localhost/docs/app-server',
      'https://example.invalid/docs/app-server',
    ]) {
      participant.adapter.profile.evidenceRef = invalid;
      await writeFixtureConfig(fixture);
      await assert.rejects(
        loadConfiguredCoordinatorOptions({
          configPath: fixture.configPath,
          controlRoot: root,
        }),
        (error) => error?.code === 'invalid_host_config'
          && /official.*origin|userinfo|host|port/i.test(error.message),
        invalid,
      );
    }
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('make root removes temporary directory when fixture setup fails', async () => {
  const prefix = `relay-collab-host-setup-failure-${process.pid}-`;
  await assert.rejects(
    makeRoot(prefix, async () => {
      throw new Error('simulated git init failure');
    }),
    /simulated git init failure/,
  );
  const leftovers = (await readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
  assert.deepEqual(leftovers, []);
});

test('make host fixture removes root and home when config setup fails', async () => {
  const root = await makeRoot('relay-collab-host-config-failure-');
  const injected = new Error('simulated host config write failure');
  let home = '';
  try {
    await assert.rejects(
      makeHostFixture({
        root,
        writeConfigFile: async (configPath) => {
          home = path.dirname(configPath);
          throw injected;
        },
      }),
      (error) => error === injected,
    );
    assert.ok(home, 'failure injection reached the host config write');
    assert.equal(existsSync(root), false, 'fixture root must be removed');
    assert.equal(existsSync(home), false, 'fixture home must be removed');
  } finally {
    await rm(root, { recursive: true, force: true });
    if (home) await rm(home, { recursive: true, force: true });
  }
});

test('official host fixture becomes ready through a symlink entry', async (t) => {
  const aliasRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-host-entry-'));
  let root = null;
  let fixture = null;
  try {
    const aliasPath = path.join(aliasRoot, 'official-host-process.mjs');
    const sourcePath = fileURLToPath(new URL('./fixtures/collab/official-host-process.mjs', import.meta.url));
    try {
      await symlink(sourcePath, aliasPath, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error?.code === 'EPERM') {
        t.skip('Windows symbolic-link privilege is unavailable');
        return;
      }
      throw error;
    }
    root = await makeRoot('relay-collab-host-entry-root-');
    fixture = await makeHostFixture({ root });
    await startFixtureHost(fixture, root, aliasPath);
  } finally {
    if (root) await stopDaemon(root);
    if (fixture) await rm(fixture.home, { recursive: true, force: true });
    if (root) await rm(root, { recursive: true, force: true });
    await rm(aliasRoot, { recursive: true, force: true });
  }
});

test('host permits executable symlinks after canonical validation and rejects non-executable targets', async () => {
  const root = await makeRoot('relay-collab-host-binary-');
  const fixture = await makeHostFixture({ root });
  const participant = fixture.config.bindings.find(
    (binding) => binding.role === 'participant',
  );
  const symlinkPath = path.join(fixture.home, 'codex-current');
  await symlink(fixture.binaries.codex, symlinkPath);
  participant.adapter.binary = symlinkPath;
  try {
    await writeFixtureConfig(fixture);
    const options = await fixtureHostOptions(fixture, root);
    assert.equal(
      options.adapters['worker-a'].binary,
      await realpath(fixture.binaries.codex),
    );

    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await chmod(fixture.binaries.codex, 0o600);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /executable/.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('offline official Kimi daemon probes from an isolated private scratch state', async () => {
  const root = await makeRoot('relay-collab-host-kimi-daemon-');
  const fixture = await makeHostFixture({ root });
  configureKimiParticipant(fixture, root);
  try {
    await writeFixtureConfig(fixture);
    await startFixtureHost(fixture, root);
    const result = await runHostedCli({
      root,
      action: 'status',
      runId: 'missing-kimi-host-run',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.doesNotMatch(
      result.stderr,
      /configured_daemon_unavailable|adapter_capability_unavailable/,
      result.stderr,
    );
    assert.equal(result.receipt?.code, 'run_not_initialized');
    const launches = (await readFile(fixture.binaries.kimiLogPath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(launches.length >= 1, JSON.stringify({ result, launches }));
    for (const launch of launches) {
      assert.notEqual(launch.cwd, root);
      assert.equal(launch.mode, 0o700);
      assert.deepEqual(launch.entries, []);
    }
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host config rotation reports a generation mismatch without stopping the active daemon', async () => {
  const root = await makeRoot('relay-collab-host-rotation-');
  const fixture = await makeHostFixture({ root });
  configureKimiParticipant(fixture, root);
  try {
    await writeFixtureConfig(fixture);
    await startFixtureHost(fixture, root);
    await runHostedCli({
      root,
      action: 'status',
      runId: 'missing-before-rotation',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    const { callCoordinator, readCoordinatorEndpoint } = await import(COORDINATOR_URL);
    const before = await readCoordinatorEndpoint(root);
    const firstPing = await callCoordinator(root, { kind: 'ping' });
    assert.equal(firstPing.ok, true, JSON.stringify(firstPing));

    const user = fixture.config.bindings.find((binding) => binding.role === 'user');
    const initiator = fixture.config.bindings.find(
      (binding) => binding.role === 'initiator',
    );
    user.id = 'local-user-rotated';
    initiator.userId = user.id;
    await writeFixtureConfig(fixture);
    const rotated = await runHostedCli({
      root,
      action: 'status',
      runId: 'missing-after-rotation',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(rotated.code, 1, rotated.stdout);
    assert.match(
      rotated.stderr,
      /host_config_generation_mismatch|config generation changed/i,
    );
    assert.match(rotated.stderr, /restart|not.*stop|active daemon/i);

    const after = await readCoordinatorEndpoint(root);
    const secondPing = await callCoordinator(root, { kind: 'ping' });
    assert.equal(after.ownerPid, before.ownerPid);
    assert.equal(secondPing.ok, true, JSON.stringify(secondPing));
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

const createHostFixtureWorktreeManager = async (controlRoot) => {
  const { createCollabWorktreeManager } = await loadSyntheticFencedWorktrees();
  const created = await createCollabWorktreeManager({ controlRoot });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.manager;
};

test('same host runtime entry serves trusted injected official adapters through CLI and MCP', async () => {
  const root = await makeRoot('relay-collab-host-runtime-');
  const fixture = await makeHostFixture({
    root,
    participantAdapterId: 'claude-code',
    participantAdapter: null,
  });
  const turnStarted = deferred();
  const releaseTurn = deferred();
  let commandCalls = 0;
  const adapter = createOfficialClaudeHostFixture(
    async ({ args }) => {
      if (args.includes('--version')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: '2.1.325\n',
          stderr: '',
        };
      }
      commandCalls += 1;
      turnStarted.resolve();
      return {
        exitCode: 0,
        signal: null,
        stdout: syntheticCliResult(
          { route: 'host-runtime' },
          'host-runtime-session',
        ),
        stderr: '',
      };
    },
  );
  let handle = null;
  try {
    const { startConfiguredCoordinator } = await import(HOST_URL);
    handle = await startConfiguredCoordinator({
      configPath: fixture.configPath,
      controlRoot: root,
      adapters: { 'worker-a': adapter },
      worktreeManager: await createHostFixtureWorktreeManager(root),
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
    let observedTimer;
    try {
      await Promise.race([
        turnStarted.promise,
        new Promise((_, reject) => {
          observedTimer = setTimeout(() => reject(new Error('synthetic host adapter did not start')), 5_000);
        }),
      ]);
    } catch (error) {
      const { CollabStore } = await import(STORE_URL);
      const recovered = await new CollabStore({ controlRoot: root }).recover(runId);
      throw new Error(
        `${error.message}: ${JSON.stringify(recovered.state.run.blocked || recovered.state.run.turns)}`,
      );
    } finally {
      clearTimeout(observedTimer);
    }
    releaseTurn.resolve();

    let recoveredRun = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { CollabStore } = await import(STORE_URL);
      const store = new CollabStore({ controlRoot: root });
      const recovered = await store.recover(runId);
      recoveredRun = recovered.state.run;
      if (recovered.state.run.status === 'completed') break;
      await sleep(20);
    }
    assert.equal(
      commandCalls,
      1,
      JSON.stringify(recoveredRun?.blocked || recoveredRun?.turns || null),
    );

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

test('hosted CLI and MCP release broker connections after preflight and invoke', async () => {
  const root = await makeRoot('relay-collab-host-connection-lifecycle-');
  const fixture = await makeHostFixture({
    root,
    participantAdapterId: 'synthetic',
    participantAdapter: null,
  });
  const adapter = createSchedulerSyntheticAdapter({ adapterId: 'synthetic' });
  let handle = null;
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    const { startCoordinator } = await import(COORDINATOR_URL);
    const options = await loadConfiguredCoordinatorOptions({
      configPath: fixture.configPath,
      controlRoot: root,
      adapters: { 'worker-a': adapter },
      runtimeFactory: (runtimeOptions) => new FixtureSchedulerRuntime(runtimeOptions),
    });
    handle = await startCoordinator({
      ...options,
      testMode: true,
      writerInventory: async () => [],
    });
    assert.equal(handle.connectionCount(), 0);

    const cli = await runHostedCli({
      root,
      action: 'status',
      runId: 'missing-host-connection-cli',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(cli.code, 1, cli.stderr || cli.stdout);
    assert.equal(cli.receipt?.code, 'run_not_initialized');
    assert.equal(handle.connectionCount(), 0, 'hosted CLI preflight and invoke must release connections');

    const mcp = await runHostedMcp({
      root,
      action: 'status',
      runId: 'missing-host-connection-mcp',
    }, {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(mcp.code, 0, mcp.stderr);
    const receipt = JSON.parse(mcp.response.result.content[0].text);
    assert.equal(receipt.code, 'run_not_initialized');
    assert.equal(handle.connectionCount(), 0, 'hosted MCP preflight and invoke must release connections');
  } finally {
    if (handle) await handle.close('test-cleanup').catch(() => {});
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host launch isolates credentials and keeps a fail-closed daemon boundary', async () => {
  const root = await makeRoot('relay-collab-host-env-');
  const fixture = await makeHostFixture({ root });
  const environmentProbe = [
    "const env=process.env;",
    "let endpoint=false;",
    "try{const {readCoordinatorEndpoint}=await import(process.argv[2]);",
    "await readCoordinatorEndpoint(process.argv[3]);endpoint=true}catch{}",
    "const tokenKeys=Object.keys(env).filter((key)=>key.startsWith('RELAY_COLLAB_')&&key.endsWith('_TOKEN')).sort();",
    "console.log(JSON.stringify({sentinel:Boolean(env.RELAY_HOST_TEST_PRIVATE),",
    "token:Boolean(env.RELAY_COLLAB_BROKER_TOKEN),tokenKeys,marker:env.RELAY_COLLAB_HOST_MANAGED,",
    "configKey:Object.hasOwn(env,'RELAY_COLLAB_HOST_CONFIG'),",
    "configValue:Object.values(env).some((value)=>String(value).includes('collab-host.json')),endpoint}));",
  ].join('');
  const failClosedProbe = [
    "import { spawn } from 'node:child_process';",
    "const { stopCoordinatorDaemon } = await import(process.argv[2]);",
    "const root=process.argv[3],cli=process.argv[4];",
    "await stopCoordinatorDaemon(root,{timeoutMs:2000});",
    "const child=spawn(process.execPath,[cli,'relay_collab','--json',",
    "JSON.stringify({root,action:'status',runId:'missing-host-run'})],",
    "{env:process.env,stdio:['ignore','pipe','pipe']});",
    "let out='';child.stdout.setEncoding('utf8');child.stdout.on('data',(chunk)=>out+=chunk);",
    "const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve)});",
    "console.log(JSON.stringify({code,receipt:JSON.parse(out.trim())}));",
  ].join('');
  const probe = [
    '--input-type=module',
    '-e',
    environmentProbe,
    'host-env-probe',
    COORDINATOR_MODULE,
    root,
  ];
  try {
    await startFixtureHost(fixture, root);
    for (const [broker, sentinel] of [
      ['local-user', true],
      ['codex-initiator', true],
      ['worker-a', false],
    ]) {
      const result = await runHostedArgv(probe, {
        configPath: fixture.configPath,
        broker,
        env: {
          RELAY_HOST_TEST_PRIVATE: 'fixture-sentinel',
          RELAY_COLLAB_OTHER_BROKER_TOKEN: 'decoy-token',
          RELAY_COLLAB_HOST_CONFIG: fixture.configPath,
          RELAY_COLLAB_HOST_CONFIG_COPY: fixture.configPath,
        },
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim()), {
        sentinel,
        token: true,
        tokenKeys: ['RELAY_COLLAB_BROKER_TOKEN'],
        marker: '1',
        configKey: false,
        configValue: false,
        endpoint: true,
      });
    }

    const stopped = await runHostedArgv([
      '--input-type=module',
      '-e',
      failClosedProbe,
      'host-fail-closed-probe',
      COORDINATOR_MODULE,
      root,
      CLI_PATH,
    ], {
      configPath: fixture.configPath,
      broker: 'codex-initiator',
    });
    assert.equal(stopped.code, 0, stopped.stderr);
    const failedClosed = JSON.parse(stopped.stdout.trim());
    assert.equal(failedClosed.code, 1);
    assert.equal(failedClosed.receipt.status, 'unavailable');
    assert.equal(failedClosed.receipt.code, 'coordinator_unavailable');
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('a hosted start automatically runs the configured initiator and consumes a result', async () => {
  const root = await makeRoot('relay-collab-managed-host-');
  const fixture = await makeHostFixture({
    root,
    participantAdapterId: 'claude-code',
    participantAdapter: null,
  });
  fixture.config.bindings.find((binding) => binding.role === 'initiator').managedParticipantId = 'worker-a';
  await writeFile(fixture.configPath, JSON.stringify(fixture.config));
  let commandCalls = 0;
  const adapter = createOfficialClaudeHostFixture(async ({ args }) => {
      if (args.includes('--version')) {
        return {
          exitCode: 0,
          signal: null,
          stdout: '2.1.325\n',
          stderr: '',
        };
      }
      commandCalls += 1;
      const prompt = args.find((argument) => (
        String(argument).includes('<relay_collab_data encoding=')
      ));
      const encoded = prompt
        .split('<relay_collab_data encoding="json">')[1]
        .split('</relay_collab_data>')[0];
      const envelope = JSON.parse(encoded);
      const processedMessageIds = (envelope.messages || [])
        .map((message) => message.messageId)
        .filter(Boolean);
      const body = envelope.role !== 'initiator'
        ? { worked: 1 }
        : {
            action: commandCalls === 1
              ? {
                  action: 'plan',
                  expectedPlanRevision: 0,
                  participants: fixture.fixedConstraints.participants,
                  nodes: [{
                    nodeId: 'only-worker',
                    participantId: 'worker-a',
                    title: 'Work on the managed fixture',
                    acceptance: 'Return a count of one',
                  }],
                }
              : null,
            processedMessageIds,
          };
      return {
        exitCode: 0,
        signal: null,
        stdout: syntheticCliResult(
          body,
          `managed-session-${envelope.participantId}`,
        ),
        stderr: '',
      };
  });
  let handle;
  try {
    const { startConfiguredCoordinator } = await import(HOST_URL);
    handle = await startConfiguredCoordinator({
      configPath: fixture.configPath,
      controlRoot: root,
      adapters: { 'worker-a': adapter },
      worktreeManager: await createHostFixtureWorktreeManager(root),
    });
    const auth = { configPath: fixture.configPath, broker: 'codex-initiator' };
    const started = await runHostedCli({
      root,
      action: 'start',
      mode: 'result',
      task: 'T910',
      constraints: fixture.fixedConstraints,
      requestId: 'host-managed-start',
    }, auth);
    assert.equal(started.receipt?.status, 'accepted', started.stderr || started.stdout);
    assert.equal(started.receipt.details.returnTo.kind, 'managed');
    const runId = started.receipt.details.runId;
    const { CollabStore } = await import(STORE_URL);
    const store = new CollabStore({ controlRoot: root });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { run } = (await store.recover(runId)).state;
      if (run.messages.some((message) => message.processedByTurn)) break;
      await sleep(20);
    }
    const status = await runHostedMcp({ root, action: 'status', runId }, auth);
    const { details } = JSON.parse(status.response.result.content[0].text);
    assert.equal(details.run.planRevision, 1);
    assert.equal(details.run.results[0].body.worked, 1);
    assert.ok(details.run.messages[0].processedByTurn);
    assert.equal(
      commandCalls,
      3,
      JSON.stringify(details.run.blocked || details.run.turns || null),
    );
  } finally {
    await handle?.close('test-cleanup');
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('official adapter factory pauses an unverified profile', async () => {
  const root = await makeRoot('relay-collab-host-factory-');
  const fixture = await makeHostFixture({ root });
  const participant = configureKimiParticipant(fixture, root);
  participant.adapter.profile.verified = false;
  await writeFixtureConfig(fixture);
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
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

test('host constructed Kimi adapter stays closed until tool isolation is verified', async () => {
  const root = await makeRoot('relay-collab-host-kimi-isolation-');
  const fixture = await makeOfficialAdaptersHostFixture(root);
  let adapter = null;
  let opened = null;
  try {
    const options = await fixtureHostOptions(fixture, root);
    const kimiLaunches = async () => (
      await readFile(fixture.binaries.kimiLogPath, 'utf8')
    ).split('\n').filter(Boolean).length;
    const launchesBefore = await kimiLaunches();
    adapter = options.adapters['kimi-participant'];
    const forgedSession = {
      adapterId: 'kimi-code',
      officialSessionId: 'kimi-forged-session',
      cwd: root,
      closed: false,
    };

    for (const [operation, run] of [
      ['openSession', () => adapter.openSession({
        participantId: 'kimi-participant',
        role: 'backend',
        cwd: root,
        writeScope: [],
        executionFence: {
          version: 1,
          verified: true,
          backend: 'fixture-guard',
          workspaceRoot: root,
          writeScope: [],
          userId: 'user-1',
          grantVersion: 1,
        },
      })],
      ['startTurn', () => adapter.startTurn(forgedSession, {
        turnId: 'turn-isolation',
        messages: [{ body: 'review the fixture' }],
        inputRefs: [],
      })],
    ]) {
      const result = await run();
      if (operation === 'openSession' && result.ok) opened = result;
      assert.equal(result.ok, false, operation);
      assert.equal(result.status, 'capability_unavailable', operation);
      assert.equal(result.code, 'tool_isolation_unavailable', operation);
      assert.equal(result.details.operation, operation);
    }
    assert.equal(
      await kimiLaunches(),
      launchesBefore,
      'no Kimi provider process may start for a closed session',
    );

    const kimiBinding = fixture.config.bindings.find(
      (binding) => binding.id === 'kimi-participant',
    );
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    kimiBinding.adapter.toolIsolation = { verify: 'allow' };
    await writeFixtureConfig(fixture);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /toolIsolation/.test(error.message),
    );
  } finally {
    if (opened) await adapter.closeSession(opened.session).catch(() => {});
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host constructs each official adapter factory with the mapped adapterId and bound probe input', async () => {
  const root = await makeRoot('relay-collab-host-official-route-');
  const fixture = await makeOfficialAdaptersHostFixture(root);
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({ configPath: fixture.configPath, controlRoot: root }),
      (error) => error.code === 'adapter_capability_unavailable' && /fence/i.test(error.message),
    );
    const options = await fixtureHostOptions(fixture, root);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(options.adapters).map(([participantId, adapter]) => [
          participantId,
          adapter.adapterId,
        ]),
      ),
      {
        'codex-participant': 'codex',
        'kimi-participant': 'kimi-code',
        'claude-participant': 'claude-code-permission-host',
      },
    );
    assert.equal(options.adapters['codex-participant'].transport, 'app-server');
    assert.equal(
      options.brokers.find((broker) => broker.id === 'claude-participant')
        .capabilities['claude-code-permission-host'].operations.includes('cancelTurn'),
      true,
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host config rejects synthetic factories secret fields and cross-factory profile fields', async () => {
  const root = await makeRoot('relay-collab-host-official-config-');
  const fixture = await makeOfficialAdaptersHostFixture(root);
  const codex = fixture.config.bindings.find((binding) => binding.id === 'codex-participant');
  const kimi = fixture.config.bindings.find((binding) => binding.id === 'kimi-participant');
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    codex.adapter.factory = 'synthetic';
    await writeFixtureConfig(fixture);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /known official adapter factory/.test(error.message),
    );

    codex.adapter.factory = 'codex-app-server';
    codex.adapter.profile.apiToken = 'must-not-be-accepted';
    await writeFixtureConfig(fixture);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /forbidden secret field/.test(error.message),
    );

    delete codex.adapter.profile.apiToken;
    kimi.adapter.profile.allowedTools = ['Read'];
    await writeFixtureConfig(fixture);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /allowedTools/.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host rejects trusted profile authentication, capability drift, and missing evidence before start', async () => {
  const root = await makeRoot('relay-collab-host-official-capability-');
  const fixture = await makeOfficialAdaptersHostFixture(root);
  const codex = fixture.config.bindings.find((binding) => binding.id === 'codex-participant');
  const originalProfile = structuredClone(codex.adapter.profile);
  try {
    codex.adapter.profile.authentication.status = 'expired';
    await writeFixtureConfig(fixture);
    await assert.rejects(
      fixtureHostOptions(fixture, root),
      (error) => error?.code === 'adapter_capability_unavailable'
        && /authenticated/.test(error.message),
    );

    codex.adapter.profile.authentication = structuredClone(
      originalProfile.authentication,
    );
    codex.adapter.profile.version = '0.176.0-alpha.9';
    await writeFixtureConfig(fixture);
    await assert.rejects(
      fixtureHostOptions(fixture, root),
      (error) => error?.code === 'adapter_capability_unavailable'
        && /version|capability/.test(error.message),
    );

    codex.adapter.profile.version = '0.176.0-alpha.10';
    codex.adapter.profile.operations = codex.adapter.profile.operations.filter(
      (operation) => operation !== 'cancelTurn',
    );
    await writeFixtureConfig(fixture);
    await assert.doesNotReject(
      fixtureHostOptions(fixture, root),
    );
    codex.adapter.profile.operations = [...originalProfile.operations];

    delete codex.adapter.profile.evidenceRef;
    await writeFixtureConfig(fixture);
    await assert.rejects(
      fixtureHostOptions(fixture, root),
      (error) => error?.code === 'invalid_host_config'
        && /evidenceRef/.test(error.message),
    );

    codex.adapter.profile.evidenceRef = originalProfile.evidenceRef;
    delete codex.adapter.profile.models;
    await writeFixtureConfig(fixture);
    await assert.rejects(
      fixtureHostOptions(fixture, root),
      (error) => error?.code === 'invalid_host_config'
        && /models/.test(error.message),
    );

    codex.adapter.profile.models = [...originalProfile.models];
    delete codex.adapter.profile.transport;
    await writeFixtureConfig(fixture);
    await assert.rejects(
      fixtureHostOptions(fixture, root),
      (error) => error?.code === 'invalid_host_config'
        && /transport/.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host accepts a reordered required operation subset and publishes no extras', async () => {
  const root = await makeRoot('relay-collab-host-required-operations-');
  const fixture = await makeHostFixture({ root });
  const participant = fixture.config.bindings.find(
    (binding) => binding.id === 'worker-a',
  );
  const requiredOperations = [
    'cancelTurn',
    'closeSession',
    'readEvents',
    'startTurn',
    'probe',
    'openSession',
  ];
  participant.adapter.profile.operations = [...requiredOperations];
  await writeFixtureConfig(fixture);
  try {
    const options = await fixtureHostOptions(fixture, root);
    const participantBroker = options.brokers.find(
      (broker) => broker.id === 'worker-a',
    );
    const published = participantBroker.capabilities.codex.operations;
    assert.deepEqual(
      [...published].sort(),
      [...requiredOperations].sort(),
    );
    assert.equal(published.includes('resumeSession'), false);
    assert.equal(published.includes('respondPermission'), false);
    assert.equal(published.includes('probeTurn'), false);
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host rejects injected adapters for installed factories before adapter side effects', async () => {
  const root = await makeRoot('relay-collab-host-runtime-operations-');
  const fixture = await makeHostFixture({ root });
  const participant = fixture.config.bindings.find(
    (binding) => binding.id === 'worker-a',
  );
  const requiredOperations = [
    'probe',
    'openSession',
    'startTurn',
    'readEvents',
    'closeSession',
  ];
  participant.adapter.profile.operations = [...requiredOperations];

  const {
    ok,
    status,
    permissionProfile,
    ...profileCapabilityFields
  } = participant.adapter.profile;
  const measuredCapability = {
    adapterId: 'codex',
    ...structuredClone(profileCapabilityFields),
    operations: [...ADAPTER_OPERATIONS, 'probeTurn'],
  };
  let observedThis = null;
  const injectedAdapter = {
    adapterId: 'codex',
    createRestrictedFacade() {
      observedThis = 'forged-facade';
      return this;
    },
    getCapability: () => structuredClone(measuredCapability),
    async probe() {
      return structuredClone(measuredCapability);
    },
    async probeTurn() {
      return { status: 'unknown' };
    },
    async openSession() {
      observedThis = this;
      return { ok: true };
    },
    async resumeSession() {
      return { ok: true };
    },
    async startTurn() {
      return { ok: true };
    },
    async readEvents() {
      return [];
    },
    async respondPermission() {
      return { ok: true };
    },
    async cancelTurn() {
      return { ok: true };
    },
    async closeSession() {
      return { ok: true };
    },
  };

  await writeFixtureConfig(fixture);
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
        adapters: { 'worker-a': injectedAdapter },
      }),
      /created by the configured core factory/i,
    );
    assert.equal(observedThis, null);
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host rejects a factory profile that omits a required operation', async () => {
  const root = await makeRoot('relay-collab-host-missing-operation-');
  const fixture = await makeHostFixture({ root });
  const participant = fixture.config.bindings.find(
    (binding) => binding.id === 'worker-a',
  );
  participant.adapter.profile.operations = participant.adapter.profile.operations.filter(
    (operation) => operation !== 'closeSession',
  );
  await writeFixtureConfig(fixture);
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /operations|closeSession/.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('host rejects adapter factory mismatches and removed expected fields', async () => {
  const root = await makeRoot('relay-collab-host-adapter-config-');
  const profiles = officialHostProfiles(root);
  const mismatch = await makeHostFixture({
    root,
    participantAdapter: {
      factory: 'kimi-acp',
      binary: '/fixture/kimi',
      profile: profiles.kimi,
      workspaceRoot: root,
    },
  });
  const expected = await makeHostFixture({ root });
  const expectedParticipant = expected.config.bindings.find(
    (binding) => binding.role === 'participant',
  );
  expectedParticipant.adapter.expected = {
    version: 'config-expectation-only',
  };
  await writeFixtureConfig(expected);
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: mismatch.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /factory.*adapterId|adapterId.*factory/i.test(error.message),
    );
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: expected.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /expected/.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(mismatch.home, { recursive: true, force: true });
    await rm(expected.home, { recursive: true, force: true });
  }
});

test('production participants require an adapter install while explicit injection is exempt', async () => {
  const root = await makeRoot('relay-collab-host-adapter-required-');
  const fixture = await makeHostFixture({
    root,
    participantAdapterId: 'synthetic',
    participantAdapter: null,
  });
  const injectedAdapter = createSyntheticAdapter({
    adapterId: 'synthetic',
    probeVerifier: measuredSyntheticCapability,
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      stdout: 'synthetic 1.0.0\n',
      stderr: '',
    }),
  });
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'adapter_install_required'
        && /worker-a/.test(error.message),
    );
    const injected = await loadConfiguredCoordinatorOptions({
      configPath: fixture.configPath,
      controlRoot: root,
      adapters: {
        'worker-a': injectedAdapter,
      },
    });
    assert.equal(injected.adapters['worker-a'], injectedAdapter);
    assert.equal(
      injectedAdapter.getCapability().operations.includes('cancelTurn'),
      true,
    );
    assert.equal(typeof injectedAdapter.cancelTurn, 'function');
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('configured_host_entry_starts_and_restarts_with_private_config_and_key', async () => {
  observedRequiredCases.add('configured_host_entry_starts_and_restarts_with_private_config_and_key');
  const root = await makeRoot('relay-collab-host-entry-');
  const home = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-host-entry-config-'));
  const configPath = path.join(home, 'collab-host.json');
  const config = {
    version: 1,
    controlRoot: root,
    bindings: [
      { id: 'local-user', version: 1, role: 'user' },
      {
        id: 'local-initiator',
        version: 1,
        role: 'initiator',
        userId: 'local-user',
      },
    ],
  };
  try {
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(configPath, 0o600);
    if (process.platform === 'win32') {
      const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
      await assert.rejects(
        loadConfiguredCoordinatorOptions({ configPath, controlRoot: root }),
        (error) => error?.code === 'invalid_host_config',
        'host entry must reject a config file without a private DACL',
      );
      const { applyWindowsPrivateFileAcl } = await import(WINDOWS_SECURITY_URL);
      const verdict = await applyWindowsPrivateFileAcl(configPath);
      assert.equal(verdict.ok, true, JSON.stringify(verdict));
    }
    const { startConfiguredCoordinator } = await import(HOST_URL);
    const { callCoordinator } = await import(COORDINATOR_URL);
    const keyPath = `${configPath}.key`;
    let first = null;
    let second = null;
    let third = null;
    try {
      first = await startConfiguredCoordinator({ configPath, controlRoot: root });
      const initialKey = await readFile(keyPath, 'utf8');
      assert.match(initialKey, /^[a-f0-9]{64}$/);
      if (process.platform === 'win32') {
        const { assertWindowsPrivateFile } = await import(WINDOWS_SECURITY_URL);
        const securedKey = await assertWindowsPrivateFile(keyPath);
        assert.equal(securedKey.ok, true, JSON.stringify(securedKey));
      }
      const firstPing = await callCoordinator(root, { kind: 'ping' });
      assert.equal(firstPing.ok, true, JSON.stringify(firstPing));
      await first.close('test-restart');
      first = null;
      second = await startConfiguredCoordinator({ configPath, controlRoot: root });
      assert.equal(await readFile(keyPath, 'utf8'), initialKey);
      const secondPing = await callCoordinator(root, { kind: 'ping' });
      assert.equal(secondPing.ok, true, JSON.stringify(secondPing));
      await second.close('test-cleanup');
      second = null;
      if (process.platform === 'win32') {
        const {
          applyWindowsPrivateFileAcl,
          assertWindowsPrivateFile,
          windowsPowerShellEnv,
          windowsPowerShellPath,
        } = await import(WINDOWS_SECURITY_URL);
        const script = [
          "$ErrorActionPreference='Stop'",
          `$p='${keyPath.replaceAll("'", "''")}'`,
          '$acl=[System.IO.File]::GetAccessControl($p)',
          "$sid=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')",
          '$rule=[System.Security.AccessControl.FileSystemAccessRule]::new('
            + '$sid,[System.Security.AccessControl.FileSystemRights]::Read,'
            + '[System.Security.AccessControl.InheritanceFlags]::None,'
            + '[System.Security.AccessControl.PropagationFlags]::None,'
            + '[System.Security.AccessControl.AccessControlType]::Allow)',
          '[void]$acl.AddAccessRule($rule)',
          '[System.IO.File]::SetAccessControl($p,$acl)',
        ].join('; ');
        await execFile(windowsPowerShellPath(), [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ], {
          env: windowsPowerShellEnv(),
          timeout: 30_000,
          windowsHide: true,
        });
        assert.equal(
          (await assertWindowsPrivateFile(keyPath)).ok,
          false,
          'tampered key ACL must be rejected',
        );
        const outcome = await startConfiguredCoordinator({ configPath, controlRoot: root })
          .then((handle) => ({ handle }), (error) => ({ error }));
        if (outcome.handle) {
          await outcome.handle.close('test-cleanup').catch(() => {});
          assert.fail('host entry must reject a key file without a private DACL');
        }
        assert.equal(outcome.error?.code, 'invalid_host_config', JSON.stringify(outcome.error));
        const restored = await applyWindowsPrivateFileAcl(keyPath);
        assert.equal(restored.ok, true, JSON.stringify(restored));
        third = await startConfiguredCoordinator({ configPath, controlRoot: root });
        assert.equal(await readFile(keyPath, 'utf8'), initialKey);
        const thirdPing = await callCoordinator(root, { kind: 'ping' });
        assert.equal(thirdPing.ok, true, JSON.stringify(thirdPing));
        await third.close('test-cleanup');
        third = null;
      }
    } finally {
      await first?.close('test-cleanup').catch(() => {});
      await second?.close('test-cleanup').catch(() => {});
      await third?.close('test-cleanup').catch(() => {});
    }
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('host rejects conflicting installs for the same adapter id', async () => {
  const root = await makeRoot('relay-collab-host-adapter-conflict-');
  const profiles = officialHostProfiles(root);
  const fixture = await makeHostFixture({ root });
  const secondBinary = path.join(fixture.home, 'codex-fixture-2.mjs');
  await writeFile(
    secondBinary,
    '#!/usr/bin/env node\nconsole.log("codex-cli 0.174.0-alpha.17");\n',
    'utf8',
  );
  await chmod(secondBinary, 0o755);
  fixture.config.bindings.push({
    id: 'worker-b',
    version: 1,
    role: 'participant',
    participantId: 'worker-b',
    adapterId: 'codex',
    adapter: {
      factory: 'codex-app-server',
      binary: secondBinary,
      profile: profiles.codex,
      workspaceRoot: root,
      permissionProfile: 'relay_p0',
    },
  });
  await writeFixtureConfig(fixture);
  try {
    const { loadConfiguredCoordinatorOptions } = await import(HOST_URL);
    await assert.rejects(
      loadConfiguredCoordinatorOptions({
        configPath: fixture.configPath,
        controlRoot: root,
      }),
      (error) => error?.code === 'invalid_host_config'
        && /adapterId|adapter id/i.test(error.message),
    );
  } finally {
    await stopDaemon(root);
    await rm(root, { recursive: true, force: true });
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test('fixture host startup failure terminates and waits for the child', async () => {
  let dir = null;
  let pidFile = null;
  let pid = null;
  try {
    dir = await mkdtemp(path.join(os.tmpdir(), 'relay-collab-host-startup-failure-'));
    pidFile = path.join(dir, 'child.pid');
    const stubPath = path.join(dir, 'stub-host.mjs');
    await writeFile(
      stubPath,
      [
        "import { renameSync, writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        "process.on('SIGINT', () => {});",
        `const tmpPid = ${JSON.stringify(`${pidFile}.tmp`)};`,
        'writeFileSync(tmpPid, String(process.pid));',
        `renameSync(tmpPid, ${JSON.stringify(pidFile)});`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const serializationFails = {
      toJSON() {
        const deadline = Date.now() + 5000;
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(pidFile) && Date.now() < deadline) {
          Atomics.wait(sleeper, 0, 0, 10);
        }
        if (!existsSync(pidFile)) throw new Error('stub host did not start');
        const circular = {};
        circular.self = circular;
        return circular;
      },
    };
    const startedAt = Date.now();
    await assert.rejects(
      startFixtureHost({
        configPath: serializationFails,
        binaries: { codex: 'x', kimi: 'y', claude: 'z' },
      }, dir, stubPath),
      /circular/i,
    );
    assert.ok(Date.now() - startedAt < 12000, 'startup failure cleanup must be bounded');
    pid = Number((await readFile(pidFile, 'utf8')).trim());
    assert.ok(Number.isInteger(pid) && pid > 0, 'stub host must record its pid');
    assert.throws(
      () => process.kill(pid, 0),
      (error) => error?.code === 'ESRCH',
      `fixture host child ${pid} must be terminated before rejection`,
    );
  } finally {
    if (!pid && pidFile && existsSync(pidFile)) {
      try {
        pid = Number((await readFile(pidFile, 'utf8')).trim()) || null;
      } catch {
        pid = null;
      }
    }
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await sleep(20);
      }
    }
    if (dir) await removeTempTree(dir);
  }
});
