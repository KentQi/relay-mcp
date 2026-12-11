#!/usr/bin/env node
// B5a native Windows feasibility fixture.
//
// The platform-neutral prefix runs on every host and proves only the MCP/core
// prefix. The full case is skipped outside native Windows, so a macOS/Linux
// pass is never evidence of Windows support. All repositories, rescue cards,
// commands, and process probes are local and synthetic.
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
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { release as osRelease, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_ENTRY = path.join(RELAY, 'src', 'index.mjs');
const LEGACY_TOOLS = path.join(RELAY, 'scripts', 'fixtures', 'collab', 'legacy-tools-v1.json');
const WINDOWS = process.platform === 'win32';
const PREFIX_CASE = 'windows_core_feasibility_platform_independent_prefix';
const WINDOWS_CASE = 'windows_native_core_claim_exit_cleanup_rescue';
const REPORT_TAG = 'WINDOWS_CORE_FEASIBILITY';

const clip = (value, limit = 4000) => {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}...[truncated]` : text;
};
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const normPathText = (value) => String(value).replaceAll('\\', '/');
const includesPath = (text, target) => normPathText(text).toLowerCase().includes(normPathText(target).toLowerCase());
const count = (text, expression) => (String(text).match(expression) || []).length;
const tempRoot = (label) => mkdtempSync(path.join(tmpdir(), `relay ${label} 中文 `));
const read = (target) => readFileSync(target, 'utf8');
const readJson = (target) => JSON.parse(read(target));
const writeJson = (target, value) => writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  timeout: 60_000,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

const gitBytes = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: null,
  timeout: 60_000,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

const gitStatus = (cwd) => git(cwd, 'status', '--porcelain=v1', '--untracked-files=all');

const openMcp = async () => {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    cwd: RELAY,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  const pending = new Map();
  const noise = [];
  let seq = 1;
  let stderr = '';
  let exited = false;
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => {
    exited = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP server exited before ${entry.method} completed`));
    }
    pending.clear();
    resolve({ code, signal });
  }));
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

  const request = async (method, params = {}, timeoutMs = 60_000) => {
    const id = seq++;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return response;
  };
  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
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
    if (!exited) child.stdin.end();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 10_000);
      timer.unref();
    });
    let outcome = await Promise.race([exitPromise, timeout]);
    clearTimeout(timer);
    if (!outcome) {
      child.kill();
      outcome = await exitPromise;
    }
    lines.close();
    assert.equal(outcome.code, 0, `MCP server exit code=${outcome.code}, signal=${outcome.signal}; ${stderr}`);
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
  },
  runtime: {
    node: process.version,
    execPath: process.execPath,
    git: null,
  },
  sourceSha: git(RELAY, 'rev-parse', 'HEAD'),
  outcomes: {},
  windowsProbes: {},
  limitations: [
    'The platform-neutral prefix proves only Node/Git/MCP discovery and a non-worktree core prefix.',
    'A non-Windows run does not execute or prove the native Windows case.',
    'Windows Server CI does not prove Windows 11 end-user behavior.',
    'No real harness, provider, account, credential, or network service is used.',
  ],
});

const assertRuntime = (report) => {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  assert.ok(nodeMajor >= 22, `Node ${process.version} is below the Node >=22 baseline`);
  report.runtime.git = execFileSync('git', ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  }).trim();
  assert.match(report.runtime.git, /^git version /);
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

const cleanupFixtures = (root, junctions) => {
  for (const junction of junctions.reverse()) {
    if (!existsSync(junction) || !lstatSync(junction).isSymbolicLink()) continue;
    try {
      unlinkSync(junction);
    } catch {
      rmSync(junction, { recursive: false, force: true, maxRetries: 4, retryDelay: 50 });
    }
  }
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
};

test(PREFIX_CASE, { timeout: 120_000 }, async (t) => {
  const report = baseReport(PREFIX_CASE);
  let root;
  let mcp;
  let failure;
  try {
    setStage(report, 'runtime-prerequisites', 'core');
    assertRuntime(report);
    root = tempRoot('mcp core prefix');
    mcp = await openMcp();
    setStage(report, 'mcp-prefix', 'core');
    report.outcomes.server = await initializeMcp(mcp);
    report.outcomes.tools = await toolDiscovery(mcp);
    await mcp.toolOk('relay_init', { root, name: 'MCP Prefix', preset: 'node' }, 180_000);
    const claimed = await mcp.toolOk('relay_claim', {
      root,
      task: 'T003',
      model: 'platform-prefix-model',
      worktree: false,
    }, 180_000);
    assert.match(claimed, /T003/);
    assert.match(read(path.join(root, 'TASKS.md')), /^- \[~\] T003 /m);
    const verified = await mcp.toolOk('relay_verify', { root, full: false }, 180_000);
    assert.match(verified, /\|\s*R1\s*\|\s*PASS\s*\|/);
    report.outcomes.prefix = {
      initialized: true,
      singleRootClaim: true,
      fastVerify: true,
      pathContainedSpacesAndChinese: true,
    };
    report.completedAt = new Date().toISOString();
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    if (mcp) {
      try {
        await mcp.close();
        report.mcpDiagnostics = mcp.diagnostics();
      } catch (error) {
        if (!failure) failure = error;
        if (!report.failure) recordFailure(report, error, true);
      }
    }
    try {
      cleanupFixtures(root, []);
    } catch (error) {
      if (!failure) failure = error;
      if (!report.failure) recordFailure(report, error, true);
    }
    t.diagnostic(`${REPORT_TAG} ${JSON.stringify(report)}`);
  }
  if (failure) throw failure;
});

test(WINDOWS_CASE, {
  skip: WINDOWS ? false : `native Windows required; current platform=${process.platform}`,
  timeout: 360_000,
}, async (t) => {
  const report = baseReport(WINDOWS_CASE);
  const junctions = [];
  let root;
  let mcp;
  let failure;
  try {
    setStage(report, 'runtime-prerequisites', 'core');
    assertRuntime(report);
    root = tempRoot('windows core feasibility');
    mcp = await openMcp();
    setStage(report, 'mcp-handshake', 'core');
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
    git(controlRoot, 'config', 'core.autocrlf', 'false');
    assert.equal(readJson(path.join(controlRoot, '.relay', 'manifest.json')).worktree?.enabled, true);

    const model = 'windows-feasibility-model';
    const claim1 = await mcp.toolOk('relay_claim', {
      root: controlRoot,
      task: 'T003',
      model,
      worktree: true,
    }, 180_000);
    assert.ok(includesPath(claim1, controlRoot));
    const registryPath = path.join(controlRoot, '.relay', 'worktrees.json');
    const record = readJson(registryPath).worktrees.find((item) => item.task === 'T003');
    assert.ok(record);
    const executionRoot = path.resolve(controlRoot, record.path);
    assert.ok(includesPath(claim1, executionRoot));
    assert.equal(record.branch, 'relay/T003');
    assert.equal(git(executionRoot, 'rev-parse', '--abbrev-ref', 'HEAD'), 'relay/T003');
    assert.equal(git(executionRoot, 'rev-parse', 'HEAD'), record.baseSha);
    const claim2 = await mcp.toolOk('relay_claim', {
      root: controlRoot,
      task: 'T003',
      model,
      worktree: true,
    }, 180_000);
    assert.match(claim2, /复用/);
    assert.ok(includesPath(claim2, executionRoot));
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
    const codeSha = git(executionRoot, 'rev-parse', 'HEAD');
    const controlSha = git(controlRoot, 'rev-parse', 'HEAD');
    assert.notEqual(codeSha, record.baseSha);
    assert.match(exitReceipt, new RegExp(codeSha));
    assert.match(exitReceipt, new RegExp(controlSha));
    assert.equal(gitStatus(executionRoot), '');
    assert.equal(gitStatus(controlRoot), '');

    const tasks = read(path.join(controlRoot, 'TASKS.md'));
    const log = read(path.join(controlRoot, 'LOG.md'));
    assert.equal(count(tasks, /^- \[x\] T003 /gm), 1);
    assert.equal(count(log, /task=T003 完成/g), 1);
    assert.match(log, /事实\(v2\)/);
    assert.match(log, new RegExp(`worktree: branch=relay/T003; sha=${codeSha}`));
    const controlPaths = git(controlRoot, 'show', '--name-only', '--format=', controlSha)
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    assert.deepEqual(controlPaths, ['LOG.md', 'TASKS.md']);
    assert.equal(
      spawnSync('git', ['-C', controlRoot, 'merge-base', '--is-ancestor', record.baseSha, codeSha], {
        windowsHide: true,
      }).status,
      0,
    );
    assert.deepEqual(gitBytes(executionRoot, 'show', `${codeSha}:${crlfRelative}`), crlf);
    assert.deepEqual(readFileSync(crlfPath), crlf);
    const completed = readJson(registryPath).worktrees.find((item) => item.task === 'T003');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.commitSha, codeSha);
    assert.equal(completed.controlSha, controlSha);
    assert.equal(completed.controlCommitted, true);
    assert.equal(existsSync(path.join(controlRoot, '.relay', 'claims', 'T003.lock')), false);
    const verify = await mcp.toolOk('relay_verify', { root: executionRoot, full: true }, 300_000);
    assert.match(verify, /\|\s*R10\s*\|\s*PASS\s*\|/);
    const numstat = git(executionRoot, 'diff', '--numstat', `${record.baseSha}..${codeSha}`)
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
    assert.equal(git(controlRoot, 'rev-parse', '--verify', 'refs/heads/relay/T003').length, 40);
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
    chmodSync(chmodTarget, 0o444);
    report.windowsProbes.chmod = {
      requested: '0444',
      observed: (statSync(chmodTarget).mode & 0o777).toString(8).padStart(3, '0'),
      readable: read(chmodTarget) === 'chmod\r\n',
      note: 'Windows does not expose POSIX ownership/mode semantics.',
    };
    chmodSync(chmodTarget, 0o666);

    setStage(report, 'windows-junction', 'os');
    const junctionTarget = path.join(root, 'junction target 目录');
    const junctionLink = path.join(root, 'junction link 目录');
    mkdirSync(junctionTarget);
    symlinkSync(junctionTarget, junctionLink, 'junction');
    junctions.push(junctionLink);
    assert.equal(lstatSync(junctionLink).isSymbolicLink(), true);
    assert.equal(realpathSync.native(junctionLink), realpathSync.native(junctionTarget));
    report.windowsProbes.junction = { created: true, realpathResolved: true };

    setStage(report, 'windows-cmd-launcher', 'os');
    const cmdMarker = path.join(root, 'cmd output 中文.txt');
    const cmdFile = path.join(root, 'launcher 中文.cmd');
    writeFileSync(cmdFile, [
      '@echo off',
      `>"${cmdMarker}" echo cmd-launched`,
      '',
    ].join('\r\n'));
    const cmd = spawnSync(`"${cmdFile}"`, [], {
      cwd: root,
      env: process.env,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      shell: true,
    });
    assert.equal(cmd.status, 0, clip(`${cmd.stdout || ''}${cmd.stderr || ''}`));
    assert.equal(read(cmdMarker).trim(), 'cmd-launched');
    report.windowsProbes.cmd = { launched: true, literalPath: true };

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
    const child = spawn(process.execPath, [handleHelper, heldFile], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    const [childCode] = await once(child, 'close', { signal: AbortSignal.timeout(15_000) });
    assert.equal(childCode, 0);
    rmSync(heldFile);
    assert.equal(existsSync(heldFile), false);
    report.windowsProbes.childHandle = { exitCode: childCode, releasedBeforeDelete: true };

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
    };
    const scan = await mcp.toolOk('relay_rescue', { root: rescueRoot, action: 'scan' }, 120_000);
    assert.match(scan, /rs-winlegacy01/);
    assert.match(scan, /synthetic-legacy-agent/);
    assert.equal(sha256(read(path.join(rescueRoot, 'TASKS.md'))), beforeScan.tasks);
    assert.equal(sha256(read(path.join(rescueRoot, 'LOG.md'))), beforeScan.log);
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
      noRealProvider: true,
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
    symlinkSync(outsideRescue, rescueJunction, 'junction');
    junctions.push(rescueJunction);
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
    report.completedAt = new Date().toISOString();
    report.outcome = 'native-windows-fixture-passed';
  } catch (error) {
    failure = error;
    recordFailure(report, error);
  } finally {
    if (mcp) {
      try {
        await mcp.close();
        report.mcpDiagnostics = mcp.diagnostics();
      } catch (error) {
        if (!failure) failure = error;
        if (!report.failure) recordFailure(report, error, true);
      }
    }
    try {
      cleanupFixtures(root, junctions);
    } catch (error) {
      if (!failure) failure = error;
      if (!report.failure) recordFailure(report, error, true);
    }
    report.fixtureRemoved = root ? !existsSync(root) : true;
    t.diagnostic(`${REPORT_TAG} ${JSON.stringify(report)}`);
  }
  if (failure) throw failure;
});
