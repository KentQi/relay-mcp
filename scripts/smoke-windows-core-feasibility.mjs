#!/usr/bin/env node
// B5a native Windows feasibility fixture.
//
// The platform-neutral prefix runs on every host and proves only the MCP/core
// prefix. The full case targets Windows x64. Set
// RELAY_WINDOWS_FEASIBILITY_REQUIRE_NATIVE=1 to fail on an unsupported host.
// Repositories, rescue cards, and process probes are local fixtures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { release as osRelease, tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_ENTRY = path.join(RELAY, 'src', 'index.mjs');
const LEGACY_TOOLS = path.join(RELAY, 'scripts', 'fixtures', 'collab', 'legacy-tools-v1.json');
const WINDOWS = process.platform === 'win32';
const NATIVE_TARGET = WINDOWS && process.arch === 'x64';
const REQUIRE_NATIVE = process.env.RELAY_WINDOWS_FEASIBILITY_REQUIRE_NATIVE === '1';
const NATIVE_REQUIREMENT = `native Windows x64 required; current platform=${process.platform}/${process.arch}`;
const PREFIX_CASE = 'windows_core_feasibility_platform_independent_prefix';
const CLEAN_CHECKOUT_CASE = 'native_core_from_clean_checkout';
const IPC_CASE = 'local_ipc_round_trip_is_bounded_on_every_platform';
const SOURCE_STATUS_CASE = 'source_worktree_status_follows_the_ambient_checkout_configuration';
const WINDOWS_CASE = 'windows_native_core_claim_exit_cleanup_rescue';
const REPORT_TAG = 'WINDOWS_CORE_FEASIBILITY';

const clip = (value, limit = 4000) => {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}...[truncated]` : text;
};
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const assertReceiptRoot = (receipt, field, expected) => {
  const prefix = `- ${field}: `;
  const line = receipt.split(/\r?\n/).find((value) => value.startsWith(prefix));
  assert.ok(line, `missing ${field} in claim receipt:\n${clip(receipt)}`);
  const actual = line.slice(prefix.length);
  assert.equal(realpathSync.native(actual), realpathSync.native(expected),
    `claim ${field} refers to a different directory:\n${clip(receipt)}`);
};
const count = (text, expression) => (String(text).match(expression) || []).length;
const tempRoot = (label) => mkdtempSync(path.join(path.resolve(tmpdir()), `relay ${label} 中文 `));
const read = (target) => readFileSync(target, 'utf8');
const readJson = (target) => JSON.parse(read(target));
const writeJson = (target, value) => writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);

const gitBytes = (env, cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  env,
  timeout: 60_000,
  killSignal: 'SIGKILL',
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

const git = (env, cwd, ...args) => gitBytes(env, cwd, ...args).toString('utf8').trim();
const gitStatus = (env, cwd) => gitBytes(env, cwd,
  '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=all')
  .toString('utf8')
  .trimEnd();

const fixtureEnvironment = (root) => {
  const home = path.join(root, 'home');
  const config = path.join(home, 'config');
  const cache = path.join(home, 'cache');
  const temp = path.join(root, 'tmp');
  for (const directory of [config, cache, temp]) mkdirSync(directory, { recursive: true });

  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1',
    ...(WINDOWS && {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.SystemRoot,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: home,
      APPDATA: config,
      LOCALAPPDATA: cache,
    }),
  };
};

const assertChildEnvironment = (root, env) => {
  const result = execFileSync(process.execPath, ['-p', `JSON.stringify({
    home: require('node:os').homedir(),
    globalGitConfig: process.env.GIT_CONFIG_GLOBAL,
    systemGitConfigDisabled: process.env.GIT_CONFIG_NOSYSTEM === '1',
    inheritedSentinel: Object.hasOwn(process.env, 'RELAY_FEASIBILITY_AMBIENT_SENTINEL'),
  })`], { cwd: root, env, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', windowsHide: true });
  assert.deepEqual(JSON.parse(result), {
    home: path.join(root, 'home'),
    globalGitConfig: path.join(root, 'home', '.gitconfig'),
    systemGitConfigDisabled: true,
    inheritedSentinel: false,
  });
};

// Wait for stdio to close as well as the direct child. Bound both waits so a
// stuck process or inherited pipe cannot block the report.
const watchChild = (child) => {
  let spawnError;
  child.once('error', (error) => { spawnError = error; });
  const closed = new Promise((resolve) => child.once('close', (code, signal) => {
    resolve({ code, signal, error: spawnError?.message });
  }));
  const wait = async (ms) => {
    let timer;
    try {
      return await Promise.race([closed, new Promise((resolve) => {
        timer = setTimeout(resolve, ms, null);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
  const stop = async (graceMs) => {
    const normal = await wait(graceMs);
    if (normal) return { closed: true, forced: false, ...normal };
    let killError;
    try {
      child.kill('SIGKILL');
    } catch (error) {
      killError = error.message;
    }
    const forced = await wait(2_000);
    if (!forced) {
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
    }
    return { closed: Boolean(forced), forced: true, ...forced, killError };
  };
  return { closed, wait, stop };
};

const openMcp = (root, env, actions, signal) => {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  const processHandle = watchChild(child);
  const pending = new Map();
  const noise = [];
  let seq = 1;
  let stderr = '';
  const rejectPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${error} before ${entry.method} completed`));
    }
    pending.clear();
  };
  processHandle.closed.then(({ error }) => rejectPending(error || 'MCP server closed'));
  child.stdin.on('error', (error) => rejectPending(error.message));
  signal.addEventListener('abort', () => rejectPending('MCP test aborted'), { once: true });
  child.stderr.on('data', (chunk) => { stderr = clip(stderr + chunk.toString('utf8'), 16_000); });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      noise.push(clip(line, 500));
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`JSON-RPC ${message.error.code}: ${message.error.message}`));
    else entry.resolve(message.result);
  });

  const send = (message) => {
    const { method, params } = message;
    const action = { method };
    if (method === 'tools/call') {
      action.tool = params.name;
      if (params.arguments.action) action.action = params.arguments.action;
      if ('confirm' in params.arguments || params.name === 'relay_worktree_cleanup') {
        action.confirm = params.arguments.confirm === true;
      }
    }
    actions.push(action);
    // Printed when submitted so a cancelled case still shows its last request.
    console.log(`${REPORT_TAG}_CALL ${JSON.stringify(action)}`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const request = async (method, params = {}, timeoutMs = 60_000) => {
    signal.throwIfAborted();
    const id = seq++;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
    });
    send({ id, method, params });
    return response;
  };
  const notify = (method, params = {}) => send({ method, params });
  const tool = async (name, args = {}, timeoutMs = 120_000) => {
    const result = await request('tools/call', { name, arguments: args }, timeoutMs);
    return {
      isError: result?.isError === true,
      text: result?.content?.[0]?.text || '',
    };
  };
  const toolOk = async (name, args = {}, timeoutMs = 120_000) => {
    const result = await tool(name, args, timeoutMs);
    assert.equal(result.isError, false, `${name} returned isError\n${clip(result.text)}`);
    return result.text;
  };
  const close = async () => {
    rejectPending('MCP client closed');
    child.stdin.end();
    try {
      return await processHandle.stop(10_000);
    } finally {
      lines.close();
    }
  };
  return {
    request,
    notify,
    tool,
    toolOk,
    close,
    diagnostics: () => ({ stderr, protocolNoise: noise }),
  };
};

const initializeMcp = async (mcp) => {
  const initialized = await mcp.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'relay-windows-feasibility', version: '1.0.0' },
  });
  mcp.notify('notifications/initialized');
  assert.equal(initialized?.serverInfo?.name, 'relay-mcp');
  return initialized.serverInfo;
};

const toolDiscovery = async (mcp) => {
  const listed = await mcp.request('tools/list', {});
  const tools = listed?.tools || [];
  assert.equal(tools.length, 16);
  assert.deepEqual(tools.slice(0, 15), readJson(LEGACY_TOOLS).tools);
  const payload = JSON.stringify({ tools });
  let ascii = 0;
  let nonAscii = 0;
  for (const char of payload) {
    if (char.codePointAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  const tokens = Math.ceil(ascii / 4 + nonAscii * 2);
  assert.ok(tokens <= 4096, `tools/list budget exceeded: ~${tokens} tokens`);
  return { count: tools.length, legacyPreserved: 15, estimatedTokens: tokens };
};

const baseReport = (testCase) => ({
  case: testCase,
  startedAt: new Date().toISOString(),
  platform: {
    os: process.platform,
    arch: process.arch,
    release: osRelease(),
    nativeWindows: WINDOWS,
    nativeTarget: NATIVE_TARGET,
    requireNative: REQUIRE_NATIVE,
  },
  runtime: {
    node: process.version,
    execPath: process.execPath,
    git: null,
  },
  evidence: 'local-untrusted',
  mcpActions: [],
  outcomes: {},
  windowsProbes: {},
  limitations: [
    'The platform-neutral prefix proves only Node/Git/MCP discovery and a non-worktree core prefix.',
    'The native case targets win32/x64. Results are fixture diagnostics.',
    'Windows Server CI does not prove Windows 11 end-user behavior.',
    'MCP actions record requests submitted by the fixture. The child environment is allowlisted and network access is outside this probe.',
  ],
});

const assertRuntime = (report, env) => {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  assert.ok(nodeMajor >= 22, `Node ${process.version} is below the Node >=22 baseline`);
  report.runtime.git = git(env, RELAY, '--version');
  assert.match(report.runtime.git, /^git version /);
  report.sourceSha = git(env, RELAY, 'rev-parse', 'HEAD');
  report.sourceTree = git(env, RELAY, 'rev-parse', `${report.sourceSha}^{tree}`);
  const sourceStatus = sourceWorktreeStatus(RELAY);
  report.sourceWorktree = sourceStatus.status;
  report.sourceWorktreeChanges = sourceStatus.changes;
};

const recordFailure = (report, error, cleanup = false) => {
  report.failure = {
    stage: cleanup ? 'cleanup' : report.stage,
    layer: cleanup ? 'fixture' : report.layer,
    name: error?.name || 'Error',
    code: error?.code || null,
    message: clip(error?.message || String(error), 6000),
  };
};

const setStage = (report, name, layer) => {
  report.stage = name;
  report.layer = layer;
  // Printed immediately: a cancelled (timed-out) case never prints its report.
  console.log(`${REPORT_TAG}_STAGE ${JSON.stringify({
    case: report.case,
    stage: name,
    elapsedMs: Date.now() - Date.parse(report.startedAt),
  })}`);
};

const writeLegacyRescueState = ({ controlRoot, rescueDirectory, id, agentId }) => {
  const cardDirectory = path.join(rescueDirectory, id);
  mkdirSync(cardDirectory, { recursive: true });
  const statePath = path.join(cardDirectory, 'state.json');
  writeJson(statePath, {
    id,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    harness: 'claude',
    agentId,
    parentSessionId: 'synthetic-parent',
    sourcePath: 'fixture://no-real-provider',
    transcriptFile: '',
    bytes: 0,
    sha256: '',
    cwd: controlRoot,
    controlRoot,
    executionRoot: controlRoot,
    task: '',
    branch: '',
    sourceStatus: 'failed',
    sourceError: '429 synthetic quota stop; no provider was contacted',
    snapshotRef: '',
    snapshotSha: '',
    snapshotNote: 'synthetic fixture',
    snapshotRoot: controlRoot,
    snapshotExcluded: [],
    previousId: '',
    note: 'Synthetic pre-v2 rescue card',
    takeover: null,
    report: null,
  });
  return { cardDirectory, statePath };
};

const removeJunction = async (junction) => {
  for (let attempt = 0; ; attempt++) {
    const entry = lstatSync(junction, { throwIfNoEntry: false });
    if (!entry) return;
    assert.ok(entry.isSymbolicLink(), `fixture junction changed type: ${junction}`);
    try {
      if (process.platform === 'win32') rmdirSync(junction);
      else unlinkSync(junction);
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      await delay(50);
    }
  }
};

const cleanupFixtures = async (report, { root, mcp, handleProbe, junctions = [] }) => {
  const cleanup = { children: {}, errors: [], incomplete: false };
  const attempt = async (name, action) => {
    try {
      return await action();
    } catch (error) {
      cleanup.errors.push({ resource: name, message: clip(error.message) });
      return null;
    }
  };
  for (const [name, stop] of [
    ['mcp', mcp && (() => mcp.close())],
    ['handleProbe', handleProbe && (() => handleProbe.stop(0))],
  ]) {
    if (!stop) continue;
    const result = await attempt(name, stop);
    cleanup.children[name] = result;
    if (!result?.closed) cleanup.incomplete = true;
    if (result && (result.forced || result.code !== 0 || result.error)) {
      cleanup.errors.push({ resource: name, message: 'child did not close normally' });
    }
  }
  if (mcp) report.mcpDiagnostics = mcp.diagnostics();
  for (const junction of junctions.toReversed()) {
    if (!await attempt(junction, async () => {
      await removeJunction(junction);
      return true;
    })) cleanup.incomplete = true;
  }
  if (root && !cleanup.incomplete) {
    await attempt(root, () => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  }
  if (root) {
    report.fixtureRemoved = Boolean(await attempt(root, () => !lstatSync(root, { throwIfNoEntry: false })));
    if (!report.fixtureRemoved) {
      cleanup.incomplete = true;
      cleanup.remainingRoot = root;
    }
  }
  report.cleanup = cleanup;
  if (cleanup.incomplete || cleanup.errors.length) {
    throw new Error('fixture cleanup did not complete normally; see cleanup diagnostics');
  }
};

const finishFixture = async (t, report, resources, failure, outcome) => {
  try {
    await cleanupFixtures(report, resources);
  } catch (error) {
    if (!failure) {
      failure = error;
      recordFailure(report, error, true);
    }
  }
  if (!failure) {
    report.completedAt = new Date().toISOString();
    report.outcome = outcome;
  }
  t.diagnostic(`${REPORT_TAG} ${JSON.stringify(report)}`);
  if (failure) throw failure;
};

test(PREFIX_CASE, { timeout: 120_000 }, async (t) => {
  const report = baseReport(PREFIX_CASE);
  let root;
  let mcp;
  let failure;
  try {
    setStage(report, 'child-environment', 'fixture');
    root = tempRoot('mcp core prefix');
    const env = fixtureEnvironment(root);
    assertChildEnvironment(root, env);
    setStage(report, 'runtime-prerequisites', 'core');
    assertRuntime(report, env);
    setStage(report, 'mcp-prefix', 'core');
    mcp = openMcp(root, env, report.mcpActions, t.signal);
    const project = path.join(root, 'project');
    mkdirSync(project);
    report.outcomes.server = await initializeMcp(mcp);
    report.outcomes.tools = await toolDiscovery(mcp);
    await mcp.toolOk('relay_init', { root: project, name: 'MCP Prefix', preset: 'node' }, 180_000);
    git(env, project, 'rev-parse', '--verify', 'HEAD');
    const claimed = await mcp.toolOk('relay_claim', {
      root: project,
      task: 'T003',
      model: 'platform-prefix-model',
      worktree: false,
    }, 180_000);
    assert.match(claimed, /T003/);
    assertReceiptRoot(claimed, 'controlRoot', project);
    assertReceiptRoot(claimed, 'executionRoot', project);
    assert.match(read(path.join(project, 'TASKS.md')), /^- \[~\] T003 /m);
    const verified = await mcp.toolOk('relay_verify', { root: project, full: false }, 180_000);
    assert.match(verified, /\|\s*R1\s*\|\s*PASS\s*\|/);
    report.outcomes.prefix = {
      initialized: true,
      gitCommitCreated: true,
      singleRootClaim: true,
      fastVerify: true,
      pathContainedSpacesAndChinese: true,
    };
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    await finishFixture(t, report, { root, mcp }, failure, 'platform-independent-prefix-passed');
  }
});

test(CLEAN_CHECKOUT_CASE, { timeout: 240_000 }, async (t) => {
  const report = baseReport(CLEAN_CHECKOUT_CASE);
  let root;
  let mcp;
  let failure;
  try {
    setStage(report, 'child-environment', 'fixture');
    root = tempRoot('native clean checkout');
    const env = fixtureEnvironment(root);
    assertChildEnvironment(root, env);
    setStage(report, 'runtime-prerequisites', 'core');
    assertRuntime(report, env);

    setStage(report, 'mcp-stdio', 'core');
    mcp = openMcp(root, env, report.mcpActions, t.signal);
    report.outcomes.server = await initializeMcp(mcp);
    report.outcomes.tools = await toolDiscovery(mcp);

    const project = path.join(root, 'clean checkout 中文 with spaces');
    mkdirSync(project);
    writeFileSync(path.join(project, 'README.md'), '# Clean checkout\r\n');
    mkdirSync(path.join(project, 'tests'));
    mkdirSync(path.join(project, 'src'));
    mkdirSync(path.join(project, 'docs', 'archive'), { recursive: true });
    writeFileSync(path.join(project, 'docs', 'archive', '.gitkeep'), '');
    writeFileSync(path.join(project, 'src', 'clean-checkout.js'), 'export const value = 1;\n');
    writeFileSync(
      path.join(project, 'tests', 'clean-checkout.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
        + "test('clean checkout acceptance', () => assert.equal(1 + 1, 2));\n",
    );
    git(env, project, 'init', '-q');
    git(env, project, 'config', 'user.name', 'Relay Clean Checkout');
    git(env, project, 'config', 'user.email', 'relay@example.invalid');
    git(env, project, 'add', '.');
    git(env, project, 'commit', '-qm', 'clean checkout baseline');
    const cli = (tool, args) => execFileSync(process.execPath, [
      path.join(RELAY, 'src', 'cli.mjs'),
      tool,
      '--json',
      JSON.stringify(args),
    ], {
      cwd: project,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    setStage(report, 'cli-onboard', 'core');
    const onboarded = cli('relay_onboard', { root: project });
    assert.match(onboarded, /relay:onboard/);
    assert.equal(existsSync(path.join(project, 'AGENTS.md')), true);

    setStage(report, 'cli-and-mcp-sync', 'core');
    const syncedCli = cli('relay_sync', { root: project });
    const syncedMcp = await mcp.toolOk('relay_sync', { root: project }, 120_000);
    assert.match(`${syncedCli}\n${syncedMcp}`, /AGENTS\.md/);
    assert.match(read(path.join(project, 'AGENTS.md')), /relay:generated v1/);
    const tasksPath = path.join(project, 'TASKS.md');
    writeFileSync(
      tasksPath,
      `${read(tasksPath).trimEnd()}\n\n- [ ] T012 clean checkout regression  \n  验收: test:tests/clean-checkout.test.mjs\n`,
    );

    setStage(report, 'claim-reuse', 'core');
    const firstClaim = await mcp.toolOk('relay_claim', {
      root: project,
      task: 'T012',
      model: 'native-clean-checkout-model',
      worktree: false,
    }, 180_000);
    const secondClaim = await mcp.toolOk('relay_claim', {
      root: project,
      task: 'T012',
      model: 'native-clean-checkout-model',
      worktree: false,
    }, 180_000);
    assertReceiptRoot(firstClaim, 'controlRoot', project);
    assertReceiptRoot(secondClaim, 'executionRoot', project);
    assert.match(secondClaim, /复用|已持有/);

    setStage(report, 'fast-verify', 'core');
    const verified = await mcp.toolOk('relay_verify', {
      root: project,
      full: false,
    }, 180_000);
    assert.match(verified, /\|\s*R1\s*\|\s*PASS\s*\|/);

    setStage(report, 'single-root-delivery', 'core');
    writeFileSync(path.join(project, 'src', 'clean-checkout.js'), 'export const value = 2;\n');
    const singleExit = await mcp.toolOk('relay_session_end', {
      root: project,
      model: 'native-clean-checkout-model',
      summary: 'Complete the clean-checkout single-root delivery.',
      done_task: 'T012',
    }, 300_000);
    assert.match(singleExit, /T012/);
    const singleVerify = await mcp.toolOk('relay_verify', {
      root: project,
      full: true,
    }, 300_000);
    assert.match(singleVerify, /\|\s*R10\s*\|\s*PASS\s*\|/);

    setStage(report, 'double-root-delivery', 'core');
    writeFileSync(
      tasksPath,
      `${read(tasksPath).trimEnd()}\n\n- [ ] T013 clean checkout managed delivery  \n  验收: test:tests/clean-checkout.test.mjs\n`,
    );
    const managedClaim = await mcp.toolOk('relay_claim', {
      root: project,
      task: 'T013',
      model: 'native-clean-checkout-managed-model',
      worktree: true,
    }, 180_000);
    const registry = readJson(path.join(project, '.relay', 'worktrees.json'));
    const managed = registry.worktrees.find((record) => record.task === 'T013');
    assert.ok(managed, managedClaim);
    const executionRoot = path.resolve(project, managed.path);
    assertReceiptRoot(managedClaim, 'executionRoot', executionRoot);
    writeFileSync(path.join(executionRoot, 'src', 'clean-checkout.js'), 'export const value = 3;\n');
    const managedExit = await mcp.toolOk('relay_session_end', {
      root: executionRoot,
      model: 'native-clean-checkout-managed-model',
      summary: 'Complete the clean-checkout managed delivery.',
      done_task: 'T013',
    }, 300_000);
    assert.match(managedExit, /T013/);
    const managedVerify = await mcp.toolOk('relay_verify', {
      root: executionRoot,
      full: true,
    }, 300_000);
    assert.match(managedVerify, /\|\s*R10\s*\|\s*PASS\s*\|/);
    const cleanup = await mcp.toolOk('relay_worktree_cleanup', {
      root: project,
      ttl_hours: 0,
      confirm: true,
    }, 120_000);
    assert.match(cleanup, /T013/);
    assert.equal(existsSync(executionRoot), false);

    setStage(report, 'plugin-load', 'core');
    const validation = execFileSync(process.execPath, [
      path.join(RELAY, 'scripts', 'validate-plugin.mjs'),
    ], {
      cwd: RELAY,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.match(validation, /valid|PASS|通过/i);
    report.outcomes.cleanCheckout = {
      ordinaryFixtureEnvironment: true,
      mcpStdio: true,
      cliOnboard: true,
      cliAndMcpSync: true,
      claimReuse: true,
      singleRootDelivery: true,
      doubleRootDelivery: true,
      r10: true,
      cleanup: true,
      pluginValidation: true,
    };
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    await finishFixture(t, report, { root, mcp }, failure, 'clean-checkout-prefix-passed');
  }
});

// One bounded local IPC round trip. The deadline and forced teardown keep a
// stalled peer from holding the listener, the fixture root, or the report open.
const localIpcRoundTrip = (address, timeoutMs = 15_000) => {
  const accepted = new Set();
  const server = net.createServer((socket) => {
    accepted.add(socket);
    socket.on('close', () => accepted.delete(socket));
    socket.on('error', () => {});
    // Answer, then close this end: the caller never half-closes its request,
    // and Windows named pipes do not promise Unix half-close behaviour.
    socket.once('data', () => socket.end('local-pipe\r\n', () => socket.destroy()));
  });
  server.on('error', () => {});
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`local IPC round trip timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  const exchange = async () => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const response = await new Promise((resolve, reject) => {
      const socket = net.createConnection(address);
      let response = '';
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.write('ping\r\n'));
      socket.on('data', (chunk) => { response += chunk; });
      socket.on('error', reject);
      socket.on('close', () => resolve(response));
    });
    // The listener is released only after every accepted peer closed its own
    // end, so a half-open peer is reported instead of being hidden by cleanup.
    await new Promise((resolve) => server.close(resolve));
    return response;
  };
  return (async () => {
    const pending = exchange();
    // The loser of the race can still settle after the deadline rejected.
    pending.catch(() => {});
    try {
      return await Promise.race([pending, deadline]);
    } finally {
      clearTimeout(timer);
      for (const socket of accepted) socket.destroy();
      if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
    }
  })();
};

test(IPC_CASE, { timeout: 60_000 }, async (t) => {
  const report = baseReport(IPC_CASE);
  let root;
  let failure;
  try {
    setStage(report, 'local-ipc-round-trip', 'os');
    root = tempRoot('local ipc');
    const address = WINDOWS
      ? `\\\\.\\pipe\\relay-feasibility-${process.pid}-${Date.now()}`
      : path.join(root, 'ipc.sock');
    const startedAt = Date.now();
    const response = await localIpcRoundTrip(address);
    assert.equal(response, 'local-pipe\r\n');
    const sampleSid = 'S-1-5-21-305700462-3032579219-2959144209-500';
    const utf16Bom = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        'private acl 中文\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)\r\n',
        'utf16le',
      ),
    ]);
    assert.equal(
      assertProtectedPrincipalSddl(decodeIcaclsSave(utf16Bom), sampleSid).trustee,
      'LA',
    );
    const nonAdminSid = 'S-1-5-21-305700462-3032579219-2959144209-1001';
    assert.equal(
      assertProtectedPrincipalSddl(
        `private acl\r\nD:P(A;OICI;FA;;;${nonAdminSid})(A;OICI;FA;;;SY)\r\n`,
        nonAdminSid,
      ).trustee,
      nonAdminSid,
    );
    assert.throws(
      () => assertProtectedPrincipalSddl(
        `private acl\r\nD:(A;OICI;FA;;;${nonAdminSid})\r\n`,
        nonAdminSid,
      ),
      /did not record a protected DACL/,
    );
    assert.throws(
      () => assertProtectedPrincipalSddl(
        `private acl\r\nD:P(A;OICI;FA;;;${nonAdminSid})(A;OICI;FA;;;BU)\r\n`,
        nonAdminSid,
      ),
      /unexpected ACE trustee BU/,
    );
    assert.throws(
      () => assertProtectedPrincipalSddl(
        `private acl\r\nD:PAI(A;OICIID;FA;;;${nonAdminSid})(A;OICI;FA;;;${nonAdminSid})\r\n`,
        nonAdminSid,
      ),
      /inherited ACE survived/,
    );
    report.windowsProbes.localIpc = {
      addressKind: WINDOWS ? 'named-pipe' : 'unix-socket',
      roundTripMs: Date.now() - startedAt,
    };
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    await finishFixture(t, report, { root }, failure, 'local-ipc-round-trip-passed');
  }
});

const decodeIcaclsSave = (bytes) => {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString('utf16le');
  }
  return bytes.includes(0) ? bytes.toString('utf16le') : bytes.toString('utf8');
};

test(SOURCE_STATUS_CASE, { timeout: 60_000 }, async (t) => {
  const report = baseReport(SOURCE_STATUS_CASE);
  const savedEnvironment = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  let root;
  let failure;
  try {
    root = tempRoot('source status');
    const env = fixtureEnvironment(root);
    const repo = path.join(root, 'source repo 中文');
    const autocrlfConfig = path.join(root, 'autocrlf.gitconfig');
    const plainConfig = path.join(root, 'plain.gitconfig');
    mkdirSync(repo);
    writeFileSync(autocrlfConfig, '[core]\n\tautocrlf = true\n');
    writeFileSync(plainConfig, '');
    const checkoutEnv = { ...env, GIT_CONFIG_GLOBAL: autocrlfConfig };
    writeFileSync(path.join(repo, 'line-endings.txt'), 'alpha\r\nbeta\r\n');
    git(checkoutEnv, repo, 'init', '-q');
    git(checkoutEnv, repo, 'config', 'user.name', 'Relay Source Status');
    git(checkoutEnv, repo, 'config', 'user.email', 'relay@example.invalid');
    git(checkoutEnv, repo, 'add', '.');
    git(checkoutEnv, repo, 'commit', '-qm', 'source status baseline');
    // Force a content comparison, as happens for index entries whose cached
    // stat data no longer matches the file.
    const touched = new Date(Date.now() + 2_000);
    utimesSync(path.join(repo, 'line-endings.txt'), touched, touched);
    assert.equal(gitStatus(checkoutEnv, repo), '');
    assert.match(
      gitStatus(env, repo),
      /^ M line-endings\.txt$/m,
      'a scrubbed Git environment reports an autocrlf checkout as modified',
    );

    process.env.GIT_CONFIG_GLOBAL = autocrlfConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    assert.deepEqual(sourceWorktreeStatus(repo), { status: 'clean', changes: [] });
    process.env.GIT_CONFIG_GLOBAL = plainConfig;
    assert.deepEqual(sourceWorktreeStatus(repo), {
      status: 'dirty',
      changes: [' M line-endings.txt'],
    });
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await finishFixture(t, report, { root }, failure, 'source-status-follows-checkout-config');
  }
});

// Read the source checkout with the configuration that produced it. The
// scrubbed fixture environment drops the runner's Git configuration, so a
// line-ending conversion made at checkout time would be reported as a
// modification of every text file.
const sourceWorktreeStatus = (cwd, { env = process.env } = {}) => {
  const changes = gitStatus(env, cwd).split(/\r?\n/).filter(Boolean);
  return {
    status: changes.length > 0 ? 'dirty' : 'clean',
    changes: changes.slice(0, 8),
  };
};

// icacls /save abbreviates well-known SIDs. LA is the built-in Administrator
// account (-500). SY (SYSTEM) and BA (Administrators) remain as explicit ACEs
// from the default DACL of an elevated token; both can always take ownership
// and are outside the per-user boundary this probe measures.
const WINDOWS_SYSTEM_TRUSTEES = ['SY', 'BA'];

const parseProtectedDacl = (sddlText) => {
  const lines = String(sddlText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const daclLine = lines.find((line) => /^D:P/i.test(line));
  assert.ok(daclLine, `icacls /save did not record a protected DACL: ${clip(sddlText)}`);
  assert.match(
    daclLine,
    /^D:P(AI)?(\(|$)/i,
    `DACL is not protected from inheritance: ${clip(daclLine)}`,
  );
  return {
    daclLine,
    aces: [...daclLine.matchAll(/\(([^)]+)\)/g)].map((match) => {
      const [type, flags = '', rights, , , trustee = ''] = match[1].split(';');
      return { raw: match[0], type, flags, rights, trustee };
    }),
  };
};

const assertProtectedPrincipalSddl = (sddlText, principalSid) => {
  const { daclLine, aces } = parseProtectedDacl(sddlText);
  const principalTrustees = principalSid.endsWith('-500') ? [principalSid, 'LA'] : [principalSid];
  assert.ok(aces.length > 0, `protected DACL has no ACEs: ${clip(daclLine)}`);
  for (const ace of aces) {
    assert.equal(ace.type, 'A', `unexpected ACE type: ${ace.raw}`);
    assert.match(ace.flags, /OI/, `missing OI flag: ${ace.raw}`);
    assert.match(ace.flags, /CI/, `missing CI flag: ${ace.raw}`);
    assert.doesNotMatch(ace.flags, /ID/, `inherited ACE survived /inheritance:r: ${ace.raw}`);
    assert.equal(ace.rights, 'FA', `expected full access (FA): ${ace.raw}`);
  assert.ok(
      principalTrustees.includes(ace.trustee) || WINDOWS_SYSTEM_TRUSTEES.includes(ace.trustee),
      `unexpected ACE trustee ${ace.trustee} for principal ${principalSid}: ${clip(daclLine)}`,
  );
  }
  const granted = aces.filter((ace) => principalTrustees.includes(ace.trustee));
  assert.equal(
    granted.length,
    1,
    `expected exactly one ACE for the principal: ${clip(daclLine)}`,
  );
  return { daclLine, trustee: granted[0].trustee };
};

test(WINDOWS_CASE, {
  skip: NATIVE_TARGET || REQUIRE_NATIVE ? false : NATIVE_REQUIREMENT,
  timeout: 360_000,
}, async (t) => {
  const report = baseReport(WINDOWS_CASE);
  const junctions = [];
  let root;
  let mcp;
  let handleProbe;
  let failure;
  try {
    setStage(report, 'native-platform', 'fixture');
    assert.ok(NATIVE_TARGET, NATIVE_REQUIREMENT);
    setStage(report, 'child-environment', 'fixture');
    root = tempRoot('windows core feasibility');
    const env = fixtureEnvironment(root);
    assertChildEnvironment(root, env);
    setStage(report, 'runtime-prerequisites', 'core');
    assertRuntime(report, env);
    setStage(report, 'windows-private-ipc', 'os');
    const systemRoot = env.SystemRoot;
    assert.match(systemRoot || '', /^[A-Za-z]:\\/, 'SystemRoot must be a drive-absolute path');
    const pipeAddress = `\\\\.\\pipe\\relay-feasibility-${process.pid}-${Date.now()}`;
    const pipeResponse = await localIpcRoundTrip(pipeAddress);
    assert.equal(pipeResponse.trim(), 'local-pipe');

    const sidOutput = execFileSync(
      path.join(realpathSync.native(systemRoot), 'System32', 'whoami.exe'),
      ['/user', '/fo', 'csv', '/nh'],
      {
        env,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        shell: false,
      },
    );
    const sidMatch = /"(S-\d(?:-\d+){2,})"/.exec(sidOutput);
    assert.ok(sidMatch, `whoami did not return a SID: ${clip(sidOutput)}`);
    const principalSid = sidMatch[1];
    const aclDirectory = path.join(root, 'private acl 中文');
    mkdirSync(aclDirectory);
    const icacls = path.join(realpathSync.native(systemRoot), 'System32', 'icacls.exe');
    execFileSync(icacls, [
      aclDirectory,
      '/inheritance:r',
      '/grant:r',
      `*${principalSid}:(OI)(CI)F`,
    ], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Read back with native icacls instead of WindowsPowerShell Get-Acl, which
    // cold-starts .NET 4.8 and can exceed 30s on Windows Server CI runners.
    const aclOutput = execFileSync(icacls, [aclDirectory], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.match(aclOutput, /\(OI\)\(CI\)\(F\)/);
    assert.doesNotMatch(aclOutput, /\(I\)/);
    const aclSavePath = path.join(root, 'private-acl.sddl');
    execFileSync(icacls, [aclDirectory, '/save', aclSavePath], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const sddl = assertProtectedPrincipalSddl(
      decodeIcaclsSave(readFileSync(aclSavePath)),
      principalSid,
    );
    report.windowsProbes.privateIpc = {
      localNamedPipe: true,
      principalSid,
      inheritanceRemoved: true,
      principalAclObserved: true,
      sddlTrustee: sddl.trustee,
      pipeAclEvidence: 'libuv-default-not-claimed',
    };
    setStage(report, 'mcp-handshake', 'core');
    mcp = openMcp(root, env, report.mcpActions, t.signal);
    report.outcomes.server = await initializeMcp(mcp);
    report.outcomes.tools = await toolDiscovery(mcp);

    setStage(report, 'claim-and-worktree-reuse', 'core');
    const controlRoot = path.join(root, 'control root 中文');
    mkdirSync(controlRoot);
    await mcp.toolOk('relay_init', {
      root: controlRoot,
      name: 'Windows Feasibility 中文',
      preset: 'node',
    }, 180_000);
    git(env, controlRoot, 'config', 'core.autocrlf', 'false');
    assert.equal(readJson(path.join(controlRoot, '.relay', 'manifest.json')).worktree?.enabled, true);

    const model = 'windows-feasibility-model';
    const claim1 = await mcp.toolOk('relay_claim', {
      root: controlRoot,
      task: 'T003',
      model,
      worktree: true,
    }, 180_000);
    assertReceiptRoot(claim1, 'controlRoot', controlRoot);
    const registryPath = path.join(controlRoot, '.relay', 'worktrees.json');
    const record = readJson(registryPath).worktrees.find((item) => item.task === 'T003');
    assert.ok(record);
    const executionRoot = path.resolve(controlRoot, record.path);
    assertReceiptRoot(claim1, 'executionRoot', executionRoot);
    const exitExample = /`relay_session_end (\{[^\r\n]+\})`/.exec(claim1);
    assert.ok(exitExample, 'claim receipt must include a session_end example');
    const exitArgs = JSON.parse(exitExample[1]);
    assert.equal(realpathSync.native(exitArgs.root), realpathSync.native(executionRoot));
    assert.equal(exitArgs.model, model);
    assert.equal(exitArgs.done_task, 'T003');
    assert.equal(record.branch, 'relay/T003');
    assert.equal(git(env, executionRoot, 'rev-parse', '--abbrev-ref', 'HEAD'), 'relay/T003');
    assert.equal(git(env, executionRoot, 'rev-parse', 'HEAD'), record.baseSha);
    const claim2 = await mcp.toolOk('relay_claim', {
      root: controlRoot,
      task: 'T003',
      model,
      worktree: true,
    }, 180_000);
    assert.match(claim2, /复用/);
    assertReceiptRoot(claim2, 'executionRoot', executionRoot);
    report.outcomes.claim = {
      controlRoot,
      executionRoot,
      branch: record.branch,
      baseSha: record.baseSha,
      reused: true,
    };

    setStage(report, 'session-end-paired-evidence', 'core');
    const crlfRelative = 'src/windows-feasibility-crlf.txt';
    const crlf = Buffer.from('alpha\r\nbeta\r\n', 'utf8');
    const crlfPath = path.join(executionRoot, crlfRelative);
    writeFileSync(crlfPath, crlf);
    const exitReceipt = await mcp.toolOk('relay_session_end', {
      root: executionRoot,
      model,
      summary: 'Native Windows feasibility: paired exit and CRLF preservation.',
      done_task: 'T003',
    }, 300_000);
    const codeSha = git(env, executionRoot, 'rev-parse', 'HEAD');
    const controlSha = git(env, controlRoot, 'rev-parse', 'HEAD');
    assert.notEqual(codeSha, record.baseSha);
    assert.match(exitReceipt, new RegExp(codeSha));
    assert.match(exitReceipt, new RegExp(controlSha));
    assert.equal(gitStatus(env, executionRoot), '');
    assert.equal(gitStatus(env, controlRoot), '');

    const tasks = read(path.join(controlRoot, 'TASKS.md'));
    const log = read(path.join(controlRoot, 'LOG.md'));
    assert.equal(count(tasks, /^- \[x\] T003 /gm), 1);
    assert.equal(count(log, /task=T003 完成/g), 1);
    assert.match(log, /事实\(v2\)/);
    assert.match(log, new RegExp(`worktree: branch=relay/T003; sha=${codeSha}`));
    const controlPaths = git(env, controlRoot, 'show', '--name-only', '--format=', controlSha)
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    assert.deepEqual(controlPaths, ['LOG.md', 'TASKS.md']);
    git(env, controlRoot, 'merge-base', '--is-ancestor', record.baseSha, codeSha);
    assert.deepEqual(gitBytes(env, executionRoot, 'show', `${codeSha}:${crlfRelative}`), crlf);
    assert.deepEqual(readFileSync(crlfPath), crlf);
    const completed = readJson(registryPath).worktrees.find((item) => item.task === 'T003');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.commitSha, codeSha);
    assert.equal(completed.controlSha, controlSha);
    assert.equal(completed.controlCommitted, true);
    assert.equal(existsSync(path.join(controlRoot, '.relay', 'claims', 'T003.lock')), false);
    const verify = await mcp.toolOk('relay_verify', { root: executionRoot, full: true }, 300_000);
    assert.match(verify, /\|\s*R10\s*\|\s*PASS\s*\|/);
    const numstat = git(env, executionRoot, 'diff', '--numstat', `${record.baseSha}..${codeSha}`)
      .split(/\r?\n/)
      .filter(Boolean);
    report.outcomes.sessionEnd = {
      codeSha,
      controlSha,
      controlPaths,
      changedFiles: numstat.length,
      additions: numstat.reduce((sum, line) => sum + (Number(line.split('\t')[0]) || 0), 0),
      deletions: numstat.reduce((sum, line) => sum + (Number(line.split('\t')[1]) || 0), 0),
      uniqueTasksCompletion: 1,
      uniqueLogCompletion: 1,
      crlfPreserved: true,
      r10: 'PASS',
    };

    setStage(report, 'bounded-cleanup', 'core');
    await mcp.toolOk('relay_claim', {
      root: controlRoot,
      task: 'T004',
      model: 'windows-feasibility-active-model',
      worktree: true,
    }, 180_000);
    const active = readJson(registryPath).worktrees.find((item) => item.task === 'T004');
    const activeRoot = path.resolve(controlRoot, active.path);
    const dry = await mcp.toolOk('relay_worktree_cleanup', {
      root: controlRoot,
      ttl_hours: 0,
    }, 120_000);
    assert.equal(existsSync(executionRoot), true);
    assert.equal(existsSync(activeRoot), true);
    const cleaned = await mcp.toolOk('relay_worktree_cleanup', {
      root: controlRoot,
      ttl_hours: 0,
      confirm: true,
    }, 120_000);
    assert.equal(existsSync(executionRoot), false);
    assert.equal(existsSync(activeRoot), true);
    assert.equal(git(env, controlRoot, 'rev-parse', '--verify', 'refs/heads/relay/T003').length, 40);
    assert.match(`${dry}\n${cleaned}`, /T003/);
    report.outcomes.cleanup = {
      dryRunKeptEligible: true,
      removedEligibleOnly: true,
      activeWorktreePreserved: activeRoot,
      branchPreserved: 'relay/T003',
    };

    setStage(report, 'windows-chmod', 'os');
    const chmodTarget = path.join(root, 'chmod 语义.txt');
    writeFileSync(chmodTarget, 'chmod\r\n');
    const originalMode = statSync(chmodTarget).mode & 0o777;
    try {
      chmodSync(chmodTarget, 0o444);
      report.windowsProbes.chmod = {
        requested: '0444',
        observed: (statSync(chmodTarget).mode & 0o777).toString(8).padStart(3, '0'),
        readable: read(chmodTarget) === 'chmod\r\n',
        note: 'Windows does not expose POSIX ownership/mode semantics.',
      };
    } finally {
      chmodSync(chmodTarget, originalMode);
    }

    setStage(report, 'windows-junction', 'os');
    const junctionTarget = path.join(root, 'junction target 目录');
    const junctionLink = path.join(root, 'junction link 目录');
    mkdirSync(junctionTarget);
    junctions.push(junctionLink);
    symlinkSync(junctionTarget, junctionLink, 'junction');
    assert.equal(lstatSync(junctionLink).isSymbolicLink(), true);
    assert.equal(realpathSync.native(junctionLink), realpathSync.native(junctionTarget));
    report.windowsProbes.junction = { created: true, realpathResolved: true };

    setStage(report, 'windows-cmd-launcher', 'os');
    const expectedCmd = path.join(realpathSync.native(systemRoot), 'System32', 'cmd.exe');
    const interpreter = realpathSync.native(expectedCmd);
    assert.equal(interpreter.toLowerCase(), expectedCmd.toLowerCase());
    assert.ok(statSync(interpreter).isFile());
    const cmdCwd = realpathSync.native(root);
    writeFileSync(path.join(cmdCwd, 'launcher.cmd'), '@echo off\r\n>cmd-marker.txt echo cmd-launched\r\n');
    const cmd = spawnSync(interpreter, ['/d', '/c', '.\\launcher.cmd'], {
      cwd: cmdCwd,
      env,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      windowsVerbatimArguments: true,
      shell: false,
    });
    assert.ifError(cmd.error);
    assert.equal(cmd.status, 0, clip(`${cmd.stdout || ''}${cmd.stderr || ''}`));
    assert.equal(read(path.join(cmdCwd, 'cmd-marker.txt')).trim(), 'cmd-launched');
    report.windowsProbes.cmd = { interpreter, launched: true, fixedCommand: true };

    setStage(report, 'windows-child-handle', 'os');
    const handleHelper = path.join(root, 'hold-handle.mjs');
    const heldFile = path.join(root, 'held file 中文.txt');
    writeFileSync(handleHelper, [
      "import { openSync, writeSync } from 'node:fs';",
      'const fd = openSync(process.argv[2], "w");',
      'writeSync(fd, "held\\r\\n");',
      'setTimeout(() => process.exit(0), 150);',
      'void fd;',
      '',
    ].join('\n'));
    handleProbe = watchChild(spawn(process.execPath, [handleHelper, heldFile], {
      cwd: root,
      env,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    }));
    const childOutcome = await handleProbe.wait(15_000);
    assert.ok(childOutcome, 'handle probe timed out');
    assert.equal(childOutcome.error, undefined);
    assert.equal(childOutcome.code, 0);
    assert.equal(read(heldFile), 'held\r\n');
    rmSync(heldFile);
    assert.equal(existsSync(heldFile), false);
    report.windowsProbes.childHandle = { exitCode: childOutcome.code, releasedBeforeDelete: true };

    setStage(report, 'windows-long-path', 'os');
    let deep = path.join(root, 'long path diagnosis');
    while (deep.length < 310) deep = path.join(deep, 'segment-0123456789');
    const deepLeaf = path.join(deep, 'leaf 中文.txt');
    try {
      mkdirSync(deep, { recursive: true });
      writeFileSync(deepLeaf, 'long-path\r\n');
      report.windowsProbes.longPath = { length: deepLeaf.length, supported: true };
    } catch (error) {
      assert.ok(
        ['ENAMETOOLONG', 'ENOENT', 'EINVAL', 'EPERM', 'EACCES'].includes(error?.code),
        `unexpected long-path failure ${error?.code}: ${error?.message}`,
      );
      report.windowsProbes.longPath = {
        length: deepLeaf.length,
        supported: false,
        errorCode: error.code,
        diagnostic: clip(error.message),
      };
    }

    setStage(report, 'rescue-synthetic-old-card', 'core');
    const rescueRoot = path.join(root, 'rescue repo 合成旧卡');
    mkdirSync(rescueRoot);
    await mcp.toolOk('relay_init', {
      root: rescueRoot,
      name: 'Synthetic Rescue',
      preset: 'minimal',
    }, 180_000);
    const synthetic = writeLegacyRescueState({
      controlRoot: rescueRoot,
      rescueDirectory: path.join(rescueRoot, '.relay', 'rescue'),
      id: 'rs-winlegacy01',
      agentId: 'synthetic-legacy-agent',
    });
    assert.equal(existsSync(path.join(synthetic.cardDirectory, 'card.json')), false);
    const beforeScan = {
      tasks: sha256(read(path.join(rescueRoot, 'TASKS.md'))),
      log: sha256(read(path.join(rescueRoot, 'LOG.md'))),
      state: sha256(read(synthetic.statePath)),
    };
    const scan = await mcp.toolOk('relay_rescue', { root: rescueRoot, action: 'scan' }, 120_000);
    assert.match(scan, /`rs-winlegacy01` status=failed/);
    const captureExample = /```json\r?\n(\{[^\r\n]+\})\r?\n```/.exec(scan);
    assert.ok(captureExample, 'rescue scan must include a capture example');
    const captureArgs = JSON.parse(captureExample[1]);
    assert.equal(realpathSync.native(captureArgs.root), realpathSync.native(rescueRoot));
    assert.equal(captureArgs.action, 'capture');
    assert.equal(sha256(read(path.join(rescueRoot, 'TASKS.md'))), beforeScan.tasks);
    assert.equal(sha256(read(path.join(rescueRoot, 'LOG.md'))), beforeScan.log);
    assert.equal(sha256(read(synthetic.statePath)), beforeScan.state);
    const takeover = await mcp.toolOk('relay_rescue', {
      root: rescueRoot,
      action: 'takeover',
      id: 'rs-winlegacy01',
      model: 'windows-rescue-taker',
      confirm: true,
      acceptance: 'test:scripts/windows-rescue-acceptance.test.mjs',
    }, 180_000);
    const rescueState = readJson(synthetic.statePath);
    assert.equal(rescueState.takeover?.model, 'windows-rescue-taker');
    assert.match(takeover, new RegExp(rescueState.task));
    assert.match(read(path.join(rescueRoot, 'TASKS.md')), new RegExp(`- \\[ \\] ${rescueState.task} `));
    assert.equal(existsSync(path.join(synthetic.cardDirectory, 'takeover.lock')), true);
    report.outcomes.rescue = {
      syntheticOldStateWithoutV2Card: true,
      scanReadOnly: true,
      takeoverTask: rescueState.task,
    };

    setStage(report, 'windows-junction-core-boundary', 'core');
    const junctionRepo = path.join(root, 'junction repo 中文');
    mkdirSync(junctionRepo);
    await mcp.toolOk('relay_init', {
      root: junctionRepo,
      name: 'Junction Boundary',
      preset: 'minimal',
    }, 180_000);
    const outsideRescue = path.join(root, 'outside rescue 中文');
    mkdirSync(outsideRescue);
    const rescueJunction = path.join(junctionRepo, '.relay', 'rescue');
    junctions.push(rescueJunction);
    symlinkSync(outsideRescue, rescueJunction, 'junction');
    writeLegacyRescueState({
      controlRoot: junctionRepo,
      rescueDirectory: outsideRescue,
      id: 'rs-winjunction01',
      agentId: 'synthetic-junction-agent',
    });
    const tasksBefore = read(path.join(junctionRepo, 'TASKS.md'));
    const rejected = await mcp.tool('relay_rescue', {
      root: junctionRepo,
      action: 'takeover',
      id: 'rs-winjunction01',
      model: 'junction-taker',
      confirm: true,
      acceptance: 'test:scripts/windows-rescue-acceptance.test.mjs',
    }, 180_000);
    assert.equal(rejected.isError, true, clip(rejected.text));
    assert.match(rejected.text, /符号链接|symlink|junction/i);
    assert.equal(read(path.join(junctionRepo, 'TASKS.md')), tasksBefore);
    assert.equal(readJson(path.join(outsideRescue, 'rs-winjunction01', 'state.json')).takeover, null);
    report.outcomes.junctionBoundary = { publicEntryRejected: true, outsideStateUnchanged: true };
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    await finishFixture(t, report, { root, mcp, handleProbe, junctions }, failure, 'native-windows-fixture-passed');
  }
});
