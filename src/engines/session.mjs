// relay-mcp — 会话协议引擎:入场简报 / 出场绿闸 / 任务认领。
// 依据 CONTRACT.md「仓库文件格式」与「安全与降级」。
// 任务行/日志条目正则统一取自 verify.mjs(与契约逐字符一致)。
// 出场绿闸铁律:verify 全量有 ERROR → 不改任何文件、不提交;
//   此外绿闸实际执行可执行验收(H1):test: 路径跑 node --test、package.json 有 scripts.test 就跑 npm test。
//   安全边界:只执行这两类已知入口,绝不解析执行「验收:」行里的自由文本命令。
// 受保护路径(verify/.relay//tests//*.test.*/*.spec.*):文件照常更新,但不自动 commit(需人类批准,isError 不置位)。
//   注意:护栏只看未提交 diff——模型中途自行 git commit 即可绕过,该边界写明在 README。
// 疑似密钥文件(.env*/*secret*/*credential*/*.key/*.pem/id_rsa)在场:同护栏处理,不自动提交(H3)。
import {
  acquireFileLock, acquireRepoLock, checkProtocolFilesSafe, parseLockContent, readFileSafe, isGitRepoAsync, gitIdentityArgs,
  gitRun, gitStatusPaths, findSensitivePaths, releaseFileLock, stamp, nowIso, templatesDir,
  writeProtocolFile, scanSecrets, sha256Hex, assertNotSymlinkFile, assertNoSymlinkComponents, DEFAULT_CLAIM_TTL_MINUTES,
  readTextOrNull as readText, writeFileAtomic,
} from '../util.mjs';
import {
  stat as fsStat, writeFile as fsWriteFile, mkdir as fsMkdir, lstat as fsLstat, realpath as fsRealpath,
  unlink as fsUnlink, cp as fsCp,
} from 'node:fs/promises';
import {
  basename, dirname, join, resolve, sep, isAbsolute as pathIsAbsolute,
} from 'node:path';
import { spawn } from 'node:child_process';
import { rebuildNodeOptions, tokenizeNodeOptions } from '../node-options.mjs';
import { runChecks, formatChecks, runTaskTreeChecks, TASK_LINE_RE, LOG_TITLE_RE, parseLogEntries, collectCompletionEvidence, completedTaskIds, completionWorktreePair } from './verify.mjs';
import { readManifestConfig, DEFAULT_ACCEPTANCE_TIMEOUT_MS, DEFAULT_COMMIT_TEMPLATE } from '../config.mjs';
import {
  GIT_OBJECT_ID_RE,
  deriveFacts,
  formatFactLine,
} from './facts.mjs';
import {
  cleanupWorktrees, ensureTaskWorktree, ensureWorktreeGitignore, findManagedWorktreeEvidence, formatUnmergedBranchesNote,
  listUnmergedTaskBranches, managedRecordBaseError, readWorktreeConfig, readWorktreeConfigRaw, readWorktreeRegistryState, registryRecoveryHint,
  resolveRelayRoots, rollbackTaskWorktree, touchWorktree, upsertWorktreeRecord,
} from './worktree.mjs';
import {
  CollabStore,
  checkLegacyWriter,
  registerCollabSessionBridge,
  verifyCollabPublishAuthorization,
} from './collab/store.mjs';
import { validateCollabExecutionFenceHandle } from './collab/execution-fence.mjs';

const SECTION_ORDER = ['进行中', '待办', '已完成'];
const COLLAB_INTERNAL = Object.freeze({
  CLAIM_TAKEOVER: Symbol('relay-collab-claim-takeover'),
  FINALIZE: Symbol('relay-collab-session-finalize'),
});

// —— 小助手(一切读取走 readFileSafe,缺文件全部防御)——
const readLines = async (p) => {
  const t = await readText(p);
  return t == null ? null : t.replace(/\r\n/g, '\n').split('\n');
};
const tidy = (lines) => `${lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`;
const jsonStringLiteral = (value) => JSON.stringify(String(value));

// —— 输入净化(R-05/P2-14)——
// model / 任务标题 / 验收 / 备注 / 负结果 会原样进入锁文件、TASKS 任务行、LOG 条目:
// 换行或控制字符可以伪造额外的 `[x]` 任务行 / `- 负结果:` 行 / 破坏锁文件字段定位。
// 这类身份与结构字段一律拒绝;自由文本 summary/blocked 则扁平化为单行(不拒绝,保留可读性)。
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const hasControlChars = (value) => CONTROL_CHAR_RE.test(String(value ?? ''));
const controlCharError = (label) =>
  `\`${label}\` 含换行/控制字符(可伪造协议行或破坏锁文件结构),已拒绝。修复:改为单行纯文本后重试。`;
const flattenText = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
const safeStatusPath = (value) => {
  const safe = flattenText(value);
  return safe.length > 160 ? `${safe.slice(0, 157)}...` : safe;
};
const statusPathCodeSpan = (value) => {
  const safe = safeStatusPath(value) || '(空)';
  const tickRuns = safe.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(1, ...tickRuns.map((run) => run.length + 1)));
  return `${fence} ${safe} ${fence}`;
};
const formatRepeatedExitStatusPaths = (paths) => {
  const current = Array.isArray(paths) ? paths : [];
  return [
    ...current.slice(0, 50).map((p) => `- ${statusPathCodeSpan(p)}`),
    ...(current.length > 50
      ? [`- … 另 ${current.length - 50} 条路径未显示`]
      : []),
  ];
};

// —— 敏感内容闸(T014/R11)——
// 协议文件写盘前扫描:summary/next/负结果 是模型自由文本,一旦写入就进 git 历史,事后不可撤回。
// 命中即阻断本次出场(不写、不提交、不释放认领锁),输出只含前 4 字符预览。
const secretGateBlock = (label, text) => {
  const hits = scanSecrets(text);
  if (!hits.length) return null;
  return [
    '## 敏感内容闸:已阻断 — 未写入',
    '',
    `${label} 含疑似密钥内容(${hits.length} 处):`,
    ...hits.slice(0, 5).map((h) => `- 第 ${h.line} 行 命中 ${h.rule} ${h.preview}`),
    ...(hits.length > 5 ? [`- 等 ${hits.length} 处`] : []),
    '',
    '修复:把该串替换为 [REDACTED](或移出协议文件);若该串曾进入 git 历史,立即轮换该密钥。',
    '',
    '本次未写入任何文件、未提交、未释放认领锁。',
  ].join('\n');
};

const parseTaskLine = (line) => {
  const m = String(line).match(TASK_LINE_RE);
  if (!m) return null;
  return { status: m[1], id: m[2], title: m[3], meta: m[4] || '' };
};
// 历史「无待办」占位行用于表达空队列,不是可执行工作;不得成为简报队首或被 claim 认领。
const isPlaceholderTask = (title) => String(title ?? '').trim().startsWith('无待办');
const findTaskIdx = (lines, id) => {
  for (let i = 0; i < lines.length; i++) {
    const p = parseTaskLine(lines[i]);
    if (p && p.id === id) return i;
  }
  return -1;
};
// 任务块 = 任务行 + 紧随的两空格缩进续行(验收:/备注:/阻塞:)
const taskBlockRange = (lines, idx) => {
  let end = idx + 1;
  while (end < lines.length && /^ {2}\S/.test(lines[end])) end++;
  return { start: idx, end };
};
const findSection = (lines, name) => {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === `## ${name}`) return i;
  }
  return -1;
};
const insertIntoSection = (lines, name, blockLines) => {
  const h = findSection(lines, name);
  if (h >= 0) { lines.splice(h + 1, 0, ...blockLines); return; }
  const pos = SECTION_ORDER.indexOf(name);
  for (const later of SECTION_ORDER.slice(pos + 1)) {
    const i = findSection(lines, later);
    if (i >= 0) { lines.splice(i, 0, `## ${name}`, ...blockLines, ''); return; }
  }
  lines.push('', `## ${name}`, ...blockLines);
};
const nextTaskId = (lines) => {
  let max = 0;
  for (const l of lines) {
    const m = l.match(TASK_LINE_RE);
    if (m) max = Math.max(max, parseInt(m[2].slice(1), 10) || 0);
  }
  return `T${String(max + 1).padStart(3, '0')}`;
};
// 模板兜底:运行时读 templates/,绝不硬编码模板内容(读不到才用最小骨架降级)
const baseTemplateLines = async (name) => {
  const t = await readText(join(templatesDir(), name));
  if (t != null) return t.replace(/\r\n/g, '\n').split('\n');
  if (name === 'TASKS.md') return ['# 任务队列', '', '## 进行中', '', '## 待办', '', '## 已完成', ''];
  return ['# 会话日志(最新在上)', ''];
};

// —— 受保护路径(护栏):本会话改动 → 不自动 commit ——
const PROTECTED_RULES = [
  ['verify 脚本', (p) => p === 'verify' || p === 'verify.sh'],
  ['.relay/**', (p) => (p === '.relay' || p.startsWith('.relay/')) && !p.startsWith('.relay/claims/')],
  ['tests/**', (p) => p.split('/').includes('tests')],
  ['*.test.*', (p) => (p.split('/').pop() || '').includes('.test.')],
  ['*.spec.*', (p) => (p.split('/').pop() || '').includes('.spec.')],
];
// P2:manifest.protectedPaths 追加在 PROTECTED_RULES 之后(合并,非替换)——
// 内置 5 条护栏任何时候都生效,manifest 只能加严不能放松。
const findProtectedChanges = (statusPaths, extra = []) => {
  const rules = [
    ...PROTECTED_RULES.map(([name, f]) => [name, f]),
    ...extra.map(({ pattern, re }) => [`manifest.protectedPaths(${pattern})`, (p) => re.test(p)]),
  ];
  const hits = new Map();
  for (const p of statusPaths) {
    const rule = rules.find(([, f]) => f(p));
    if (rule) hits.set(p, rule[0]);
  }
  return [...hits.entries()].map(([path, why]) => ({ path, why })).sort((a, b) => a.path.localeCompare(b.path));
};

// —— 受保护路径细则:认领锁是本地运行时文件,不算护栏事件 ——
// (PROTECTED_RULES 的 .relay/** 规则在上方定义处排除 .relay/claims/)

// —— 命令执行(仅限两类已知入口;自由文本验收绝不执行)——
// 验收门必须看到子进程的**真实**退出码。几种环境变量会让 node --test 的行为被外层污染:
//   · NODE_TEST_CONTEXT:外层 `node --test` 注入,带它会触发
//     「run() is being called recursively ... skipping running files」→ 嵌套文件被跳过且 exit 0,
//     伪装/失败的测试文件反而变绿(实测),整道 H-A 防线失效;
//   · NODE_OPTIONS 里的 --test / --experimental-test-*:同样能把子进程拉回测试上下文。
// 这里显式清理,只保留与 node 常规运行相关的选项。
// 与 Node 22/24/26 选项表对齐：这些测试选项未写 =value 时，下一个 token 是独立值。
const TEST_CONTEXT_VALUE_OPTIONS = new Set([
  '--experimental-test-isolation',
  '--experimental-test-tag-filter',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
]);

const normalizeNodeOptionName = (value) => {
  const eq = value.indexOf('=');
  return (eq === -1 ? value : value.slice(0, eq)).replaceAll('_', '-');
};

const isTestContextOptionName = (name) => (
  /^--test(?:-|$)/.test(name) || /^--experimental-test-/.test(name)
);

const sanitizeAcceptanceNodeOptions = (raw) => {
  const tokens = tokenizeNodeOptions(raw);
  if (tokens === null) return raw;
  if (tokens.length === 0) return '';
  const keep = new Array(tokens.length).fill(true);
  for (let index = 0; index < tokens.length; index += 1) {
    if (!keep[index]) continue;
    const value = tokens[index].value;
    const name = normalizeNodeOptionName(value);
    if (!isTestContextOptionName(name)) continue;
    keep[index] = false;
    if (!value.includes('=') && TEST_CONTEXT_VALUE_OPTIONS.has(name)) {
      const next = tokens[index + 1];
      if (next && !next.value.startsWith('--')) {
        keep[index + 1] = false;
        index += 1;
      }
    }
  }
  return rebuildNodeOptions(raw, tokens, keep);
};

const sanitizeAcceptanceEnv = () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  if (typeof env.NODE_OPTIONS === 'string') {
    const cleaned = sanitizeAcceptanceNodeOptions(env.NODE_OPTIONS);
    if (cleaned !== env.NODE_OPTIONS) {
      if (cleaned) env.NODE_OPTIONS = cleaned;
      else delete env.NODE_OPTIONS;
    }
  }
  return env;
};
const MAX_ACCEPTANCE_OUTPUT = 4 * 1024 * 1024;
const terminateProcessTree = async (child, platform = process.platform) => {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await new Promise((resolve) => { killer.once('error', resolve); killer.once('close', resolve); });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程组已退出 */ }
};
const processGroupExists = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};
// Only inspect and signal the process group relay created for this command.
// A descendant that creates a new session/group is outside this ownership boundary.
const reapCandidateProcessGroup = async (child, platform = process.platform) => {
  if (!child?.pid) {
    return {
      ok: false,
      terminated: false,
      reason: 'candidate process group has no leader pid',
    };
  }
  if (platform === 'win32') {
    return {
      ok: false,
      terminated: false,
      reason: 'candidate process-group containment cannot be verified on Windows',
    };
  }
  const hadResidualGroup = processGroupExists(child.pid);
  await terminateProcessTree(child, platform);
  if (hadResidualGroup) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  const remaining = processGroupExists(child.pid);
  return {
    ok: !remaining,
    terminated: hadResidualGroup,
    pid: child.pid,
    reason: remaining
      ? `candidate process group ${child.pid} survived SIGKILL`
      : null,
  };
};
const containmentEvidence = (containment) => {
  if (!containment.ok) {
    return `candidate process-tree containment failed: ${containment.reason || 'not verified'}`;
  }
  if (containment.terminated) {
    return `candidate command left a surviving POSIX process-group member after exit; process group ${containment.pid} was terminated`;
  }
  return null;
};
const appendAcceptanceEvidence = (result, evidence) => {
  if (!evidence) return result;
  return {
    ...result,
    ok: false,
    out: [result.out, evidence].filter(Boolean).join('\n'),
  };
};
// POSIX 杀独立进程组,Windows 用 taskkill /T /F。给 close 有限时间,避免进程遗留的管道挂住出场。
const executeAcceptance = (command, args, {
  cwd,
  timeoutMs,
  shell = false,
  env,
  processGroupPolicy = null,
}) => new Promise((resolve) => {
  const platform = processGroupPolicy?.platform || process.platform;
  if (processGroupPolicy?.requireClean && platform === 'win32') {
    resolve({
      ok: false,
      out: 'candidate process-group containment cannot be verified on Windows; command was not started',
    });
    return;
  }
  let child;
  try {
    child = spawn(command, args, {
      cwd, env, shell, detached: platform !== 'win32', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    resolve({ ok: e?.code === 'ENOENT' ? null : false, out: e?.code === 'ENOENT' ? `未找到可执行文件 ${command}` : String(e?.message || e) });
    return;
  }
  let timedOut = false;
  let spawnError = null;
  let settled = false;
  let closeTimer;
  let remainingBytes = MAX_ACCEPTANCE_OUTPUT;
  const stdout = [];
  const stderr = [];
  const capture = (chunks) => (chunk) => {
    if (remainingBytes <= 0) return;
    const retained = chunk.subarray(0, remainingBytes);
    remainingBytes -= retained.length;
    chunks.push(retained);
  };
  const timeoutResult = (confirmed) => ({
    ok: false,
    timedOut: true,
    out: `超时(${timeoutMs / 1000}s)${confirmed ? '，已终止验收进程' : '，等待进程退出超时，请检查残留进程'}`,
  });
  const timer = setTimeout(() => {
    timedOut = true;
    closeTimer = setTimeout(() => {
      settled = true;
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve(timeoutResult(false));
    }, 1000);
    void terminateProcessTree(child, platform).catch(() => {
      try { child.kill('SIGKILL'); } catch { /* 进程已退出 */ }
    });
  }, timeoutMs);
  timer.unref();
  child.stdout.on('data', capture(stdout));
  child.stderr.on('data', capture(stderr));
  child.once('error', (e) => { spawnError = e; });
  child.once('close', async (code, signal) => {
    clearTimeout(timer);
    clearTimeout(closeTimer);
    if (settled) return;
    settled = true;
    if (timedOut) {
      const containment = processGroupPolicy?.requireClean
        ? await reapCandidateProcessGroup(child, platform)
        : { ok: true, terminated: false, reason: null };
      resolve(appendAcceptanceEvidence(
        timeoutResult(true),
        containmentEvidence(containment),
      ));
      return;
    }
    if (spawnError?.code === 'ENOENT') { resolve({ ok: null, out: `未找到可执行文件 ${command}` }); return; }
    if (spawnError) { resolve({ ok: false, out: String(spawnError.message || spawnError) }); return; }
    const out = `${Buffer.concat(stdout).toString()}\n${Buffer.concat(stderr).toString()}`.trim();
    const result = {
      ok: code === 0,
      out: out || (code === 0 ? '' : `执行失败(exit=${code ?? '?'},signal=${signal || '无'})`),
    };
    if (processGroupPolicy?.requireClean) {
      const containment = await reapCandidateProcessGroup(child, platform);
      resolve(appendAcceptanceEvidence(result, containmentEvidence(containment)));
      return;
    }
    resolve(result);
  });
});
const runCmd = (cmd, args, cwd, timeoutMs = DEFAULT_ACCEPTANCE_TIMEOUT_MS) => executeAcceptance(cmd, args, {
  cwd, timeoutMs, env: sanitizeAcceptanceEnv(),
});
// —— 白名单命令执行器(P1):仅当命令串「逐字符」命中 manifest.acceptance.commands 才走到这里 ——
// runCmd 用 argv(无 shell,不解析元字符);白名单复合命令显式开 shell,授权边界由 manifest 定义。
const runWhitelistedCmd = (cmdStr, cwd, timeoutMs = DEFAULT_ACCEPTANCE_TIMEOUT_MS) => executeAcceptance(cmdStr, [], {
  cwd, timeoutMs, shell: true, env: sanitizeAcceptanceEnv(),
});
const candidateRuntimeError = (message) => Object.assign(
  new Error(message),
  { code: 'candidate_runtime_unavailable' },
);
// The fence denies the host home. Stage only the bundled npm runtime into the
// already-readable private TMPDIR instead of widening host filesystem access.
const stageCandidateNpmRuntime = async (env) => {
  const tempDir = env?.TMPDIR;
  if (typeof tempDir !== 'string' || !pathIsAbsolute(tempDir)) {
    throw candidateRuntimeError('candidate npm runtime requires an absolute private TMPDIR');
  }
  const installedCli = resolve(
    dirname(process.execPath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  let npmCli;
  try {
    const stat = await fsStat(installedCli);
    if (!stat.isFile()) throw new Error('npm CLI is not a file');
    npmCli = await fsRealpath(installedCli);
  } catch (error) {
    throw candidateRuntimeError(`candidate npm runtime is unavailable: ${error?.message || error}`);
  }
  if (basename(npmCli) !== 'npm-cli.js') {
    throw candidateRuntimeError('candidate npm runtime resolved to an unexpected executable');
  }
  const packageRoot = dirname(dirname(npmCli));
  const packageJson = join(packageRoot, 'package.json');
  const packageInfo = await fsStat(packageJson).catch(() => null);
  if (!packageInfo?.isFile()) {
    throw candidateRuntimeError('candidate npm runtime is missing its package metadata');
  }
  const runtimeRoot = resolve(tempDir, 'relay-candidate-runtime');
  const stagedPackage = join(runtimeRoot, 'node_modules', 'npm');
  try {
    await fsMkdir(dirname(stagedPackage), { recursive: true, mode: 0o700 });
    await fsCp(packageRoot, stagedPackage, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
  } catch (error) {
    throw candidateRuntimeError(`candidate npm runtime could not be staged: ${error?.message || error}`);
  }
  const stagedCli = join(stagedPackage, 'bin', 'npm-cli.js');
  const stagedStat = await fsStat(stagedCli).catch(() => null);
  if (!stagedStat?.isFile()) {
    throw candidateRuntimeError('candidate npm runtime staging did not produce npm-cli.js');
  }
  return stagedCli;
};
const runCandidateCmd = (
  cmd,
  args,
  cwd,
  timeoutMs = DEFAULT_ACCEPTANCE_TIMEOUT_MS,
  {
    platform = process.platform,
  } = {},
) => executeAcceptance(cmd, args, {
  cwd,
  timeoutMs,
  env: sanitizeAcceptanceEnv(),
  processGroupPolicy: {
    platform,
    requireClean: true,
  },
});
// @internal 仅供隔离冒烟验证进程组超时;生产调用走上面的验收门。
export const __runAcceptanceForTest = { runCmd, runWhitelistedCmd, runCandidateCmd };

const tailOf = (s, n = 500) => {
  const t = String(s || '').trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
};
const existsFile = async (p) => (await readFileSafe(p, null)) !== null;

// —— 双根辅助:协议文件名判定 / 任务 worktree 证据 / 成对证据校验 ——
const PROTOCOL_FILES = new Set(['TASKS.md', 'LOG.md']);
// T001:控制面提交白名单 = 协议文件 + 归档目录(relay_archive_log 搬出的历史条目要能入库,
// 否则指针指向的文件不在 git 里 = 新漂移;归档文件只增不改,不卷入其它改动)。
const CONTROL_PLANE_PATHS = ['TASKS.md', 'LOG.md', 'docs/archive'];
// registry 记录对应 worktree 的当前证据:脏改动 / 分支是否有新提交(用于根错配 fail-closed)。
const taskWorktreeEvidence = async (controlRoot, record) => {
  const relPath = typeof record?.path === 'string' ? record.path : '';
  const absPath = relPath ? resolve(controlRoot, relPath) : '';
  const branch = typeof record?.branch === 'string' ? record.branch : '';
  const baseSha = typeof record?.baseSha === 'string' ? record.baseSha : '';
  let exists = false;
  let dirtyCount = null;
  let statusError = '';
  if (absPath) {
    const st = await fsStat(absPath).catch(() => null);
    exists = !!(st && st.isDirectory());
    if (exists) {
      const r = await gitRun(absPath, '-c', 'core.quotePath=false', 'status', '--porcelain', '-uall');
      if (r.ok) dirtyCount = r.stdout.split('\n').map((s) => s.replace(/\r$/, '')).filter((s) => s.length >= 3).length;
      else statusError = r.stderr || r.stdout || '未知原因';
    }
  }
  let headSha = '';
  if (branch) {
    const h = await gitRun(controlRoot, 'rev-parse', '--verify', `refs/heads/${branch}`);
    if (h.ok) headSha = h.stdout.trim();
  }
  const ahead = !!(headSha && baseSha && headSha !== baseSha);
  return {
    exists, absPath, branch, baseSha, dirtyCount, statusError, headSha, ahead,
    hazard: ahead || (dirtyCount != null && dirtyCount > 0),
  };
};

// 成对证据:managed 完成必须同时具备「任务分支代码提交」与「controlRoot 控制面提交」,
// 且 LOG 记录 branch+代码 SHA。任何一项不满足都不得盖完成章。
const verifyDualEvidence = async ({ controlRoot, executionRoot, doneTask, codeSha, controlSha, branch, historical = false }) => {
  const fails = [];
  const lines = [];
  if (!GIT_OBJECT_ID_RE.test(codeSha || '') || !GIT_OBJECT_ID_RE.test(controlSha || '')) {
    return { fails: ['缺少有效的代码或控制面提交 SHA'], lines };
  }
  const exHead = historical
    ? await gitRun(executionRoot, 'merge-base', '--is-ancestor', codeSha, `refs/heads/${branch}`)
    : await gitRun(executionRoot, 'rev-parse', 'HEAD');
  if (!exHead.ok || (!historical && exHead.stdout.trim() !== codeSha)) {
    fails.push('任务分支无法验证原代码提交');
  }
  if (historical) {
    const inHistory = await gitRun(controlRoot, 'merge-base', '--is-ancestor', controlSha, 'HEAD');
    if (!inHistory.ok) fails.push('控制面当前历史缺少原完成提交');
  } else {
    const cStat = await gitRun(controlRoot, 'status', '--porcelain', '--', 'TASKS.md', 'LOG.md');
    if (!cStat.ok || cStat.stdout.trim()) fails.push('controlRoot 的 TASKS.md/LOG.md 未提交干净');
  }
  const cMsg = await gitRun(controlRoot, 'log', '-1', '--format=%s', controlSha);
  if (!cMsg.ok || !cMsg.stdout.includes(`${doneTask} 完成`)) fails.push(`控制面提交消息未含「${doneTask} 完成」`);
  const ledger = await gitRun(controlRoot, 'show', `${controlSha}:LOG.md`);
  const pair = ledger.ok ? completionWorktreePair(ledger.stdout, doneTask) : null;
  if (!pair || pair[1] !== branch || pair[2] !== codeSha) fails.push('控制面提交的对应 LOG 条目缺少匹配的成对证据');
  if (!fails.length) {
    lines.push(`- 成对证据: branch=${branch}; codeSha=${codeSha}; controlSha=${controlSha}; LOG 记录 branch+sha; controlRoot TASKS/LOG 已提交`);
  }
  return { fails, lines };
};

// 崩溃恢复时 control HEAD 可能已经越过当时有效的完成提交。完成 SHA 只能由
// “提交消息含 T### 完成 + 该提交中的 LOG 成对证据匹配 branch/codeSha”反查,
// 不能盲取当前 HEAD,也不能信任注册表里尚未写入的 controlSha。
const findControlCompletionCommit = async (controlRoot, executionRoot, doneTask, { branch, codeSha }) => {
  const candidates = await gitRun(
    controlRoot, 'log', 'HEAD', '--fixed-strings', '--format=%H%x09%s', '--grep', `${doneTask} 完成`, '--', 'LOG.md',
  );
  if (!candidates.ok) return { sha: '', error: candidates.stderr || candidates.stdout || 'git log 失败' };
  const ancestors = [];
  for (const line of candidates.stdout.split('\n')) {
    const [sha, subject = ''] = line.split('\t');
    if (!GIT_OBJECT_ID_RE.test(sha || '') || !subject.includes(`${doneTask} 完成`)) continue;
    const committedLog = await gitRun(controlRoot, 'show', `${sha}:LOG.md`);
    if (!committedLog.ok) continue;
    const pair = completionWorktreePair(committedLog.stdout, doneTask);
    if (!pair || pair[1] !== branch) continue;
    if (pair[2] === codeSha) return { sha, codeSha: pair[2], branch: pair[1], error: '' };
    const ancestor = await gitRun(executionRoot, 'merge-base', '--is-ancestor', pair[2], codeSha);
    if (ancestor.ok) ancestors.push({ sha, codeSha: pair[2], branch: pair[1] });
  }
  if (ancestors.length === 1) return { ...ancestors[0], error: '' };
  if (ancestors.length > 1) {
    return { sha: '', error: `找到 ${ancestors.length} 个可匹配的历史完成提交,无法确定唯一 codeSha` };
  }
  return { sha: '', error: '当前 HEAD 历史中找不到与 branch/当前任务历史匹配的完成提交' };
};

const commitMessageWithCollabMarker = (message, collabFinalize) => (
  collabFinalize?.marker
    ? `${message}\n\nRelay-Collab-Finalize: ${collabFinalize.marker}`
    : message
);

const findCollabMarkerCommits = async (root, marker) => {
  if (typeof marker !== 'string' || !marker) return [];
  const found = await gitRun(
    root,
    'log',
    '--all',
    '--format=%H',
    '--fixed-strings',
    '--grep',
    marker,
  );
  return found.ok
    ? found.stdout.split('\n').map((item) => item.trim()).filter(Boolean)
    : [];
};

const findCollabControlMarkerCommits = async (root, marker, allowedPaths) => {
  const matches = [];
  for (const commit of await findCollabMarkerCommits(root, marker)) {
    const changed = await gitRun(
      root,
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--name-only',
      '-r',
      commit,
      '--',
    );
    if (!changed.ok) continue;
    const paths = changed.stdout.split('\n').map((item) => item.trim()).filter(Boolean);
    if (
      paths.length > 0
      && paths.every((relative) => allowedPaths.includes(relative))
      && allowedPaths.some((relative) => paths.includes(relative))
    ) {
      matches.push(commit);
    }
  }
  return matches;
};

// —— 验收测试路径安检(H-A):交接单上的 test: 路径必须是一枚"真测试文件"——
// 不能是伪装成路径的命令行选项(--require=… 会让 node 加载任意预载脚本,绿灯语义被击穿),
// 也不能用 ../ 逃出项目目录。安检不过 = 拒绝出场,而不是降级人工。
const inspectTestPath = (root, p) => {
  const raw = String(p || '').trim();
  if (!raw) return { bad: '验收 test: 路径为空' };
  if (raw.startsWith('-')) return { bad: `路径不得以 '-' 开头(会被当作 node 命令行选项执行): ${raw}` };
  const abs = resolve(root, raw);
  const rootAbs = resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) return { bad: `路径必须位于项目目录内: ${raw}` };
  // 非测试文件后缀 → 不再直接判死,交白名单裁决(白名单缺席时行为与补丁前逐字符一致)
  if (!/\.(m|c)?[jt]sx?$/i.test(raw)) return { abs, raw, isPath: false };
  return { abs, raw, isPath: true };
};

// 白名单裁决(P1):命令串必须在 manifest.acceptance.commands 里「原样」登记才可执行。
// 未登记的一律拒绝 —— 这比补丁前更宽松?不,更窄:补丁前只会拒绝,现在多了一条放行通道,
// 而放行通道的钥匙在仓库属主手里,不在验收行里。
const classifyAcceptance = (raw, cfg) => {
  if (String(raw).startsWith('-')) return { bad: `验收命令不得以 - 开头(防 CLI 选项注入),与 js/ts 路径安检同规: ${raw}` };
  const cmds = (cfg && cfg.acceptanceCommands) || [];
  if (cmds.includes(raw)) return { cmd: raw };
  return {
    bad: cmds.length
      ? `${raw} 既不是 js/ts 测试文件,也不在 manifest.acceptance.commands 白名单内(裁判只执行签过字的命令);白名单: ${cmds.join(' / ')}`
      : `只接受 js/ts 测试文件,其他类型不予执行: ${raw}`,
  };
};

// —— 验收执行门(H1):完成声明必须有可执行的绿灯背书 ——
// 返回 { lines: string[](已执行并通过), fails: string[](任何一条即拒绝出场), executed: number, notes: string[] }
const acceptanceGate = async (root, doneTask, cfg, executionRoot = root, {
  runProjectTest = true,
  requireExecution = false,
  commandRunner = null,
} = {}) => {
  const lines = [];
  const fails = [];
  const notes = [];
  let executed = 0;
  let succeeded = 0;
  let testPath = null;
  let structuredCode = null;
  const timeoutMs = cfg.acceptanceTimeoutMs;
  const runCommand = (kind, command, args, cwd, timeout, shell = false) => (
    typeof commandRunner === 'function'
      ? commandRunner({ kind, command, args, cwd, timeoutMs: timeout, shell })
      : shell
        ? runWhitelistedCmd(command, cwd, timeout)
        : runCmd(command, args, cwd, timeout)
  );
  const failure = (cmd, context, result) => {
    const code = result?.code ? ` ${result.code}:` : '';
    const codeTag = result?.code ? ` [relay-code:${result.code}]` : '';
    if (result.timedOut) {
      return `\`${cmd}\` ${result.out}。核对实际耗时;确需延长时,由仓库属主调整 manifest.acceptance.timeoutMs。${codeTag}`;
    }
    // Legacy core acceptance keeps its original multiline receipt. The tagged
    // single-line form is reserved for the candidate command runner.
    if (!commandRunner) return `\`${cmd}\` 失败(${context}):\n${tailOf(result.out)}`;
    return `\`${cmd}\` 失败(${context}${code}): ${flattenText(tailOf(result.out))}${codeTag}`;
  };
  const recordFailure = (cmd, context, result) => {
    if (
      structuredCode == null
      && typeof result?.code === 'string'
      && /^[a-z0-9_]+$/.test(result.code)
    ) {
      structuredCode = result.code;
    }
    fails.push(failure(cmd, context, result));
  };
  const recordCommandEvidence = (result) => {
    if (!result?.acceptance) return;
    notes.push(
      `执行隔离:${result.acceptance.kind} backend=${result.acceptance.backend}`
        + ` network=${result.acceptance.networkPolicy}`
        + ` deps=${result.acceptance.dependencyPolicy}`
        + ` scope=${result.acceptance.scopeDigest}`,
    );
  };
  if (doneTask) {
    const tLines = await readLines(join(root, 'TASKS.md'));
    if (tLines) {
      const idx = findTaskIdx(tLines, doneTask);
      if (idx >= 0) {
        // 验收行可在任务块的任一续行(备注/阻塞行不挡在前面),扫整个任务块
        const range = taskBlockRange(tLines, idx);
        for (let k = idx + 1; k < range.end; k++) {
          const am = String(tLines[k]).match(/^ {2}验收:\s*(.*)$/);
          if (am && am[1].trim().startsWith('test:')) { testPath = am[1].trim().slice(5).trim(); break; }
        }
      }
    }
  }
  // a) test: 验收——先过安检(H-A),再查存在;js 系用 node --test 实跑,完成时必须绿(红灯协议的"绿"端执法)
  if (doneTask && testPath) {
    const chk = inspectTestPath(executionRoot, testPath);
    const verdict = chk.bad ? { bad: chk.bad }
      : chk.isPath ? { isPath: true }
        : classifyAcceptance(chk.raw, cfg); // P1 分支
    if (verdict.cmd) {
      executed += 1;
      const r = await runCommand(
        'acceptance-test',
        verdict.cmd,
        [],
        executionRoot,
        timeoutMs,
        true,
      );
      recordCommandEvidence(r);
      if (r.ok === null && !commandRunner) {
        notes.push(`验收 test:${testPath} 命中白名单,但无法执行(${r.out})——人工确认`);
      } else if (!r.ok) recordFailure(verdict.cmd, '验收 test: 不绿', r);
      else {
        succeeded += 1;
        lines.push(`- 验收 \`test:\`:\`${verdict.cmd}\`(manifest.acceptance.commands 白名单)通过`);
      }
    } else if (verdict.bad) {
      fails.push(`验收 test: 安检未通过——${verdict.bad}(裁判只执行真正的测试文件)`);
    } else if (!(await existsFile(chk.abs))) {
      fails.push(`验收 \`${testPath}\` 的测试文件不存在——完成声明无法证实(红灯协议:完成时该测试必须存在且通过)`);
    } else if (/\.(m|c)?js$/i.test(chk.raw)) {
      executed += 1;
      const r = await runCommand(
        'acceptance-test',
        'node',
        ['--test', chk.raw],
        executionRoot,
        timeoutMs,
      );
      recordCommandEvidence(r);
      if (r.ok === null && !commandRunner) {
        notes.push(`验收 test:${testPath} 存在,但无法执行(${r.out})——人工确认`);
      } else if (!r.ok) {
        recordFailure(`node --test ${testPath}`, '验收 test: 不绿', r);
      }
      else {
        succeeded += 1;
        lines.push(`- 验收 \`test:\`:node --test ${testPath} 通过`);
      }
    } else {
      lines.push(`- 验收 \`test:\`:${testPath} 存在(ts 系测试,未自动执行,人工确认其通过)`);
    }
  }
  // b) 项目测试入口:package.json scripts.test → npm test
  const pkg = runProjectTest ? await readText(join(executionRoot, 'package.json')) : null;
  let hasTestScript = false;
  if (pkg) { try { hasTestScript = typeof JSON.parse(pkg)?.scripts?.test === 'string'; } catch { /* 非法 package.json 不影响本门 */ } }
  if (hasTestScript) {
    executed += 1;
    // 命令串由引擎自造(常量),不是验收行里的自由文本。Windows 下 execFile 拉不起 npm.cmd(ENOENT)必须走 shell;
    // POSIX 保留 execFile(不经 shell),防 ~/.bashrc 的 alias npm=... 劫持语义
    const r = process.platform === 'win32'
      ? await runCommand(
        'project-test',
        'npm test --silent',
        [],
        executionRoot,
        timeoutMs,
        true,
      )
      : await runCommand(
        'project-test',
        'npm',
        ['test', '--silent'],
        executionRoot,
        timeoutMs,
      );
    recordCommandEvidence(r);
    if (r.ok === null && !commandRunner) {
      notes.push(`发现 scripts.test 但无法执行(${r.out})——人工跑测试后手动提交`);
    } else if (!r.ok) recordFailure('npm test', '项目测试入口不绿', r);
    else {
      succeeded += 1;
      lines.push('- 项目测试入口:`npm test` 通过');
    }
  }
  if (requireExecution && !succeeded && !fails.length) {
    fails.push(`额外任务 ${doneTask || '(未知)'} 没有实际执行并通过的独立验收——请在 TASKS.md 为该任务配置 test:<.js/.mjs/.cjs 路径> 或白名单 test:<命令>`);
  }
  if (runProjectTest && !executed) notes.push('未发现可执行验收(无 test: 路径、无 package.json scripts.test)——本次绿闸仅做结构检查,代码事实由人工验收兜底');
  if (fails.length && typeof commandRunner === 'function' && structuredCode == null) {
    structuredCode = 'candidate_command_failed';
  }
  return { lines, fails, executed, notes, code: structuredCode };
};

// —— 红灯核验(出场时对 next.acceptance=test: 的提示,不阻断)——
const redLightCheck = async (root, next, cfg, executionRoot = root, {
  commandRunner = null,
} = {}) => {
  if (!next || !String(next.acceptance ?? '').trim().startsWith('test:')) return [];
  const runCommand = (kind, command, args, cwd, timeout = DEFAULT_ACCEPTANCE_TIMEOUT_MS, shell = false) => (
    typeof commandRunner === 'function'
      ? commandRunner({ kind, command, args, cwd, timeoutMs: timeout, shell })
      : shell
        ? runWhitelistedCmd(command, cwd, timeout)
        : runCmd(command, args, cwd, timeout)
  );
  const p = String(next.acceptance).trim().slice(5).trim();
  const chk = inspectTestPath(executionRoot, p);
  if (chk.bad) {
    return [`- 红灯 \`${p}\`:安检未通过(${chk.bad})——请先修正 TASKS 中的验收行`];
  }
  if (!chk.isPath) {
    const v = classifyAcceptance(chk.raw, cfg);
    if (v.bad) return [`- 红灯 \`${p}\`:安检未通过(${v.bad})——请先修正 TASKS 中的验收行`];
    return [`- 红灯 \`${p}\`(\`${v.cmd}\`):已命中白名单,交接时不执行(避免重复副作用)——接班者完成时必须实际运行并通过`];
  }
  if (!(await existsFile(chk.abs))) {
    return [`- 红灯 \`${p}\`:测试文件尚不存在——接班者第一件事是编写该失败测试(先红后绿)`];
  }
  if (/\.(m|c)?js$/i.test(chk.raw)) {
    const r = await runCommand('red-light', 'node', ['--test', chk.raw], executionRoot);
    if (r.ok === true) return [`- 红灯 \`${p}\`:当前是绿的——下一任务可能已被完成,请人工确认意图`];
    return [`- 红灯 \`${p}\`:确认当前为失败状态(接班者以让它变绿为目标)`];
  }
  return [];
};

// —— 认领锁(M3):.relay/claims/T###.lock,O_EXCL 原子创建,TTL 到期可接管 ——
// 与仓库写锁共用 util 的锁协议:JSON v2(兼容旧文本)、写失败清理、空/半初始化锁安全接管、
// token fencing。认领锁刻意关闭心跳(heartbeat:false):它的 TTL(240min)是崩溃恢复语义,
// 持续续租会让「agent 崩溃但 server 仍存活」的认领永不过期;仓库写锁才需要心跳。
const claimLockRel = (task) => `.relay/claims/${task}.lock`;
const lockPathOf = (root, task) => join(root, claimLockRel(task));
const acquireClaimLock = async (root, task, model, explicitTtl = null) => {
  const ttlMin = explicitTtl ?? DEFAULT_CLAIM_TTL_MINUTES;
  let lock;
  try {
    lock = await acquireFileLock(root, claimLockRel(task), model, {
      staleMs: Math.max(0, ttlMin) * 60000,
      waitMs: 0,
      sameHolder: (holder) => holder === model,
      label: `任务 ${task} 认领锁`,
      heartbeat: false,
      ttlMinutes: explicitTtl,
    });
  } catch (e) {
    return { ok: false, holder: '(锁路径异常)', ageMin: 0, ttlMin, warning: e?.message || String(e) };
  }
  if (!lock.ok) return { ok: false, holder: lock.holder, ageMin: lock.ageMin, ttlMin: lock.ttlMin ?? ttlMin, warning: lock.warning };
  return { ok: true, created: lock.created, token: lock.token, tookOver: lock.tookOver, handle: lock };
};
const releaseClaimLock = async (root, task, token) => releaseFileLock(root, claimLockRel(task), token, `任务 ${task} 认领锁`);
const ownedClaimToken = async (root, task, model) => {
  const raw = await readFileSafe(lockPathOf(root, task), null);
  if (raw == null) return '';
  const info = parseLockContent(raw);
  return info.holder === model ? (info.token || '') : '';
};
const claimLockCheck = async (lock, task) => {
  const verdict = await lock.check();
  return verdict.held ? '' : `任务 ${task} 的认领锁已不属于当前会话(${verdict.warning || '已被接管'})`;
};

// 只有未提交的完成戳且无完成 LOG/归档证据,并且仍有原认领锁,才可走正常 TTL 接管。
const interruptedCompletion = async (root, task) => {
  const lockPath = lockPathOf(root, task);
  await assertNoSymlinkComponents(root, '.relay/claims', '任务认领锁');
  await assertNotSymlinkFile(lockPath, '任务认领锁');
  const lock = parseLockContent(await readFileSafe(lockPath, null, { onlyMissing: true }));
  if (lock.corrupt || !lock.token || !lock.holder) return false;
  const committedTasks = await gitRun(root, 'show', 'HEAD:TASKS.md');
  if (!committedTasks.ok || completedTaskIds(committedTasks.stdout).includes(task)) return false;
  const liveLog = await readFileSafe(join(root, 'LOG.md'), null, { onlyMissing: true });
  if (liveLog == null) return false;
  const evidence = await collectCompletionEvidence(root, liveLog);
  return !evidence.archiveUnreadable && !evidence.completed.has(task) && !evidence.archived.has(task) && !evidence.corrections.has(task);
};

const text = (s) => (Array.isArray(s) ? s.join('\n') : s);

// ============================================================
// relay_session_start — 入场简报
// ============================================================
export const relaySessionStart = async (args = {}) => {
  if (args.readOnly !== undefined && typeof args.readOnly !== 'boolean') {
    return { isError: true, content: [{ type: 'text', text: 'readOnly 必须是布尔值' }] };
  }
  const roots = await resolveRelayRoots(args.root || process.cwd());
  const root = roots.controlRoot;
  const executionRoot = roots.executionRoot;
  // 简报预算(T015):只读配置,用于「字段上限 + 溢出显式告警」;绝不裁剪段落。
  // T026:manifest / LOG / TASKS 在本轮只读一次——后续 worktree 配置、自动清理、
  // 依赖隔离回显、verify 快检全部复用这份内存快照(不引入跨调用缓存,只在本函数内传递)。
  const briefCfg = await readManifestConfig(root);
  const manifest = briefCfg.manifest;
  const logText = await readText(join(root, 'LOG.md'));
  const tasksText = await readText(join(root, 'TASKS.md'));
  // 生效配置回显(P2-23):worktree 由 worktree.mjs 单独解析,必须回显真实生效值,
  // 否则 manifest 写成字符串 "true"(静默失效)时简报会误导 agent 以为 worktree 已开启。
  let briefWt = null;
  if (!briefCfg.manifestCorrupt) {
    try { briefWt = await readWorktreeConfig(root, { manifest }); } catch { briefWt = null; }
  }
  const startText = await readText(join(root, 'START.md'));
  if (startText == null) {
    return {
      content: [{ type: 'text', text: text([
        `# 接力简报 — ${root}`,
        '',
        '未找到 START.md:该仓库尚未接入接力协议。',
        '',
        `- 0→1 新项目:先 \`relay_init { "root": "${root}", "name": "<项目名>" }\``,
        `- 已有项目:先 \`relay_onboard { "root": "${root}" }\``,
        '',
        '接入完成后重新运行 relay_session_start。',
      ]) }],
      isError: true,
    };
  }

  const lifecycleNotes = [];
  if (args.readOnly === true) {
    lifecycleNotes.push('- 只读复核：跳过自动清理和工作树续期。');
    if (briefCfg.manifestCorrupt) lifecycleNotes.push(`- ${briefCfg.manifestError}`);
  } else if (briefCfg.manifestCorrupt) {
    lifecycleNotes.push(`- ${briefCfg.manifestError};修复配置后才执行 worktree 维护`);
  } else if (roots.managed) {
    try { await touchWorktree(root, executionRoot); }
    catch (e) { lifecycleNotes.push(`- worktree 活跃时间更新失败(不阻断): ${e?.message || String(e)}`); }
  } else {
    if (roots.linkedWorktree) {
      // fail-closed 提示:linked worktree 未登记时,完成出场会被拒绝,不再静默按单根处理
      lifecycleNotes.push(`- ⚠ linked worktree 未登记(registryState=${roots.registryState}):完成出场将被 fail-closed 拒绝;${registryRecoveryHint(root, roots.registryState)}`);
    }
    try {
      if (briefWt?.enabled && briefWt.autoCleanup) {
        const cleaned = await cleanupWorktrees(root, { confirm: true, currentRoot: executionRoot, manifest, tasksText });
        lifecycleNotes.push(`- 自动清理: 移除 ${cleaned.removed.length} 个,保留 ${cleaned.kept.length} 个,错误 ${cleaned.errors.length} 个${cleaned.errors.length ? '(不阻断简报)' : ''}`);
      }
    } catch (e) {
      lifecycleNotes.push(`- 自动清理失败(不阻断简报): ${e?.message || String(e)}`);
    }
  }
  // 依赖隔离 + 未合并分支:双根的核心认知,必须在进场时就说清
  if (briefWt?.enabled) {
    lifecycleNotes.push('- 依赖隔离:任务 worktree 不携带 node_modules/.env 等 gitignored 文件;需要依赖时在 executionRoot 内安装(或 symlink),不要依赖 controlRoot 的旧依赖(嵌套目录可能被 Node 向上解析到 controlRoot/node_modules)');
  }
  let unmergedBranches = [];
  try { unmergedBranches = await listUnmergedTaskBranches(root); } catch { /* 只读提示,失败不阻断 */ }

  const specText = await readText(join(root, 'SPEC.md'));
  const tasksLines = tasksText == null ? [] : tasksText.replace(/\r\n/g, '\n').split('\n');
  const decisionsText = await readText(join(root, 'DECISIONS.md'));

  // START/SPEC 摘录
  const startBrief = startText.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim())
    .filter((l) => l && !/^#/.test(l)).slice(0, 2).join(' / ') || '(无正文)';
  const specBriefLines = () => {
    if (specText == null) return ['(SPEC.md 缺失:验收标准无处安放,尽快补齐)'];
    const lines = specText.replace(/\r\n/g, '\n').split('\n');
    let picked = [];
    const h = lines.findIndex((l) => /^#+\s*意图/.test(l));
    const from = h >= 0 ? h + 1 : 0;
    for (let i = from; i < lines.length && picked.length < 5; i++) {
      const t = lines[i].trim();
      if (/^#/.test(t)) { if (picked.length) break; continue; }
      if (t) picked.push(t);
    }
    if (!picked.length) picked = lines.filter((l) => l.trim() && !/^#/.test(l)).slice(0, 5).map((l) => l.trim());
    const title = (lines.find((l) => /^#\s/.test(l)) || '').replace(/^#\s*/, '');
    return [title, ...picked].filter(Boolean).slice(0, 6);
  };

  // TASKS:进行中 + 待办前 3(带验收行)
  const inProgress = [];
  const todos = [];
  for (let i = 0; i < tasksLines.length; i++) {
    const p = parseTaskLine(tasksLines[i]);
    if (!p || isPlaceholderTask(p.title)) continue;
    let acceptance = '';
    if (i + 1 < tasksLines.length) {
      const am = tasksLines[i + 1].match(/^ {2}验收:\s*(.*)$/);
      if (am) acceptance = am[1];
    }
    if (p.status === '~') inProgress.push(p);
    else if (p.status === ' ') todos.push({ ...p, acceptance });
  }
  const firstTodo = todos[0] || null;

  // LOG 最近 3 条(标题 + 摘要)
  // T015:摘要有硬上限——单条超长摘要不得把简报撑爆;完整内容仍在 LOG.md,可取回。
  const SUMMARY_CAP = 200;
  // 按码点截断(Array.from),避免 slice 把代理对劈成半个高代理渲染成 U+FFFD。
  const clip = (s, n) => {
    const cps = Array.from(String(s));
    return cps.length > n ? `${cps.slice(0, n).join('')}…[截断 ${cps.length - n} 字,全文见 LOG.md]` : String(s);
  };
  const logBrief = () => {
    if (logText == null) return ['(LOG.md 缺失)'];
    const entries = parseLogEntries(logText);
    if (!entries.length) return ['(尚无日志条目)'];
    const lines = logText.replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let count = 0;
    for (let i = 0; i < lines.length && count < 3; i++) {
      const m = lines[i].match(LOG_TITLE_RE);
      if (!m) continue;
      count++;
      let summary = '';
      let neg = '';
      let handoff = '';
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        if (/^## /.test(lines[j])) break;
        const sm = lines[j].match(/^- 摘要:\s*(.*)$/);
        if (sm && !summary) summary = sm[1];
        // 负结果/留给下一个是 LOG 的存在理由(认知审计 H-E):接班者大概率不重开 LOG.md,
        // 至少把最新一条带进简报,防止重踩坑
        const ng = lines[j].match(/^- 负结果:\s*(.*)$/);
        if (ng && !neg) neg = ng[1];
        const hf = lines[j].match(/^- 留给下一个:\s*(.*)$/);
        if (hf && !handoff) handoff = hf[1];
      }
      out.push(`- ${m[1]} | ${m[2]} | ${m[3]}${summary ? ` — ${clip(summary, SUMMARY_CAP)}` : ''}`);
      if (neg) out.push(`  ⚠ 负结果: ${neg.slice(0, 120)}`);
      if (handoff) out.push(`  → 留给下一个: ${handoff.slice(0, 120)}`);
    }
    return out;
  };

  // DECISIONS 最近 3 条(按条目日期倒序)
  const decisionBrief = () => {
    if (decisionsText == null) return [];
    const heads = decisionsText.replace(/\r\n/g, '\n').split('\n')
      .filter((l) => /^## /.test(l)).map((l) => l.replace(/^##\s*/, ''));
    heads.sort((a, b) => String(b.match(/\d{4}-\d{2}-\d{2}/) || '').localeCompare(String(a.match(/\d{4}-\d{2}-\d{2}/) || '')));
    return heads.slice(0, 3);
  };

  // git 对账:代码状态属于 executionRoot,协议检查仍使用 controlRoot。
  const isRepo = await isGitRepoAsync(executionRoot);
  let dirty = null;
  let recentCommits = [];
  if (isRepo) {
    const st = await gitRun(executionRoot, '--no-optional-locks', '-c', 'core.quotePath=false', 'status', '--porcelain', '-uall');
    if (st.ok) dirty = st.stdout.split('\n').map((s) => s.replace(/\r$/, '')).filter((s) => s.length >= 3);
    const lg = await gitRun(executionRoot, 'log', '--oneline', '-5');
    if (lg.ok) recentCommits = lg.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  // verify 快检(fast:跳过 R5/R6/R8);复用本函数已读的 manifest/LOG/TASKS(单轮读取各 1 次)
  const checks = await runChecks(root, { full: false, meta: { manifest, cfg: briefCfg }, texts: { logText, tasksText } });
  const errors = checks.filter((c) => c.result === 'ERROR');
  // P3-1:上次失败签名 vs 本次 fast verify 的 ERROR 集合
  const curSig = failureSignature(checks);
  const prevFail = await readFailureMark(root);
  const failureNote = prevFail
    ? (curSig && prevFail.signature === curSig
      ? `- ⚠ 与上次失败签名相同(${curSig}):同一前提连续失败——先重述前提或升级人类,不要再用同一修法`
      : `- 上次出场失败于 ${prevFail.at || '(未知时间)'}(签名 ${prevFail.signature || '?'});本次失败签名 ${curSig || '(无)'}`)
    : '';
  // P3-4:任务跨会话计数(LOG 中同一 T### 的条目数);≥3 提示拆分任务粒度
  const sessionCounts = {};
  for (const e of parseLogEntries(String(logText || ''))) {
    const m = String(e.task || '').match(/^(T\d+)/);
    if (m) sessionCounts[m[1]] = (sessionCounts[m[1]] || 0) + 1;
  }
  const watchTask = inProgress[0]?.id || firstTodo?.id;
  const taskSizeNote = watchTask && (sessionCounts[watchTask] || 0) >= 3
    ? `- ⚠ 任务 ${watchTask} 已跨 ${sessionCounts[watchTask]} 个会话:粒度可能过大,拆成可在一个会话内验收的小步(验收行用 test: 红灯)`
    : '';
  // SKIP 项折叠为单行(认知审计:R5/R6/R8 三条重复提示占简报中部注意力,信息增益≈0)
  const skips = checks.filter((c) => c.result === 'SKIP');
  const briefChecks = [
    ...checks.filter((c) => c.result !== 'SKIP').map((c) => {
      const d = c.result === 'PASS' ? '' : ` — ${c.detail}${c.fix ? `。${c.fix}` : ''}`;
      return `- \`${c.id}\` ${c.result}${d}`;
    }),
    ...(skips.length ? [`- \`${skips.map((s) => s.id).join('/')}\` SKIP(出场时全量执行)`].map((l) => l) : []),
  ].join('\n');

  // 待接力小节(T048):只读 .relay/rescue/ 的状态文件,不新增 git 子进程、不重读 LOG/TASKS/manifest。
  // 懒加载:rescue 引擎缺失/损坏时简报照常生成(与 contract 的懒加载口径一致)。
  let rescueSection = [];
  try {
    const { listRescueBrief } = await import('./rescue.mjs');
    const brief = await listRescueBrief(root);
    if (brief.pending.length) {
      rescueSection = brief.pending.slice(0, 4).map((st) => {
        const c = st.classification || {};
        return `- \`${st.id}\` | ${c.label || '未知'} | ${st.source || st.profile || '未知'} | ${st.agentId || ''}${st.task ? ` | task=${st.task}` : ''}`;
      });
      const more = brief.pending.length > 4 ? `(另有 ${brief.pending.length - 4} 张)` : '';
      rescueSection.push(`- ${more}接手:\`relay_rescue { "action": "show", "id": "<上面的 rs-...>" }\`,再由另一模型 \`takeover\`。共 ${brief.total} 张接力单。`);
    }
  } catch { rescueSection = []; }

  // 建议第一动作
  let firstAction;
  if (errors.length) {
    firstAction = ['检查存在 ERROR,先修复再开工:', ...errors.map((e) => `- ${e.id}:${e.fix}`)].join('\n');
  } else if (inProgress.length) {
    // 崩溃恢复优先(认知审计 H-E):进行中任务 + 崩溃的持有者 = 孤儿任务,简报不得静默绕过
    const t = inProgress[0];
    const metaTime = (t.meta || '').match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    const heldHours = metaTime ? ((Date.now() - new Date(metaTime[0].replace(' ', 'T') + ':00').getTime()) / 3600000) : null;
    const stale = heldHours != null && !Number.isNaN(heldHours) && heldHours >= 4;
    firstAction = [
      `⚠ 存在进行中任务 **${t.id} ${t.title}**(${t.meta || '认领信息缺失'})——这是上一棒留下的现场,先处理它再谈新任务:`,
      `- 若持有者还活着(并行会话):不要动,选待办区其他任务;`,
      stale
        ? `- 认领已超过 TTL(4 小时):持有者大概率已崩溃,**可直接 relay_claim 接管**(自动覆盖过期锁,认领时注明接管):`
        : `- 认领未超 TTL:联系/等待持有者;确信崩溃需等满 4 小时后 relay_claim 接管;`,
      '',
      '```json',
      `{ "root": "${root}", "task": "${t.id}", "model": "<你的模型标识>" }`,
      '```',
    ].join('\n');
  } else if (rescueSection.length) {
    firstAction = [
      '存在**待接力**的抢救单:先把上一棒被中断的现场接过来,再开新任务。',
      ...rescueSection,
    ].join('\n');
  } else if (firstTodo) {
    firstAction = [
      `认领待办区第一条 **${firstTodo.id} ${firstTodo.title}** —— 调用 relay_claim(注意把 model 换成你的真实模型标识,占位符会被拒收):`,
      '',
      '```json',
      `{ "root": "${root}", "task": "${firstTodo.id}", "model": "<你的模型标识>" }`,
      '```',
      '',
      `认领后该任务标记为 \`[~]\` 并附 (model, 时间);并行会话中其他人不得再动此任务。完成判定:见任务行「验收:」→ ${firstTodo.acceptance || '(未写验收行,认领前先补)'}`,
    ].join('\n');
  } else {
    firstAction = '待办区与进行中区均空:与人类确认下一步,在 TASKS 待办区定义新任务(必须带「验收:」行)后再 relay_claim。';
  }

  const out = [
    `# 接力简报 — ${root}`,
    `生成于 ${stamp()}`,
    `- controlRoot: ${root}`,
    `- executionRoot: ${executionRoot}`,
    // 生效配置回显(T015):manifest 未知字段静默忽略是已文档化的漂移陷阱,一行回显让配置错误当场可见。
    `- 生效配置: worktree=${briefWt ? `enabled=${briefWt.enabled},cacheDir=${briefWt.cacheDir},ttl=${briefWt.ttlHours}h,autoCleanup=${briefWt.autoCleanup}` : '不可读'} facts=${briefCfg.facts.enabled ? `on(since=${briefCfg.facts.since || '未设'})` : 'off'} contextBudget=${briefCfg.contextBudget}`,
    ...lifecycleNotes,
    ...(failureNote ? [failureNote] : []),
    ...(taskSizeNote ? [taskSizeNote] : []),
    '',
    '## 目标',
    ...specBriefLines().map((l) => `- ${l}`),
    `- 引导(START.md): ${startBrief}`,
    ...decisionBrief().map((d) => `- 决策: ${d}`),
    '',
    '## 当前任务',
    ...(inProgress.length ? inProgress.map((t) => `- [~] ${t.id} ${t.title}${t.meta ? `  (${t.meta})` : ''}`) : ['- 无(无并行持有任务)']),
    '待办(前 3):',
    ...(todos.slice(0, 3).map((t) => `- [ ] ${t.id} ${t.title}${t.acceptance ? `(验收: ${t.acceptance})` : ''}`)),
    ...(todos.length === 0 ? ['- 无——待办区空,出场时必须留 next'] : []),
    '',
    '## 最近日志',
    ...logBrief(),
    '',
    '## git 状态',
    `- 仓库: ${isRepo ? '是' : '否(非 git 仓库,出场将降级为只更新文件)'}`,
    ...(isRepo
      ? [
          `- 工作区: ${dirty == null ? '无法读取 status' : dirty.length === 0 ? '干净' : `${dirty.length} 处未提交改动`}`,
          ...dirty?.slice(0, 5).map((l) => `  - \`${l}\``),
          ...(recentCommits.length ? recentCommits.map((c) => `- 提交: ${c}`) : ['- 提交: 尚无提交']),
        ]
      : []),
    '',
    '## 任务分支(完成≠合并)',
    ...formatUnmergedBranchesNote(unmergedBranches),
    '',
    ...(rescueSection.length ? ['## 待接力(子代理抢救单)', ...rescueSection, ''] : []),
    '## 检查结果(fast 模式,跳过 R5/R6/R8)',
    briefChecks,
    // ERROR 提示对只读复核同样适用:复核者要能从检查表直接定位「修复:」指令;只读模式只省略行动建议。
    ...(errors.length ? ['', '> 存在 ERROR:按上方「修复:」指令处理后重跑 relay_verify,再开工。'] : []),
    ...(args.readOnly ? ['', '只读复核仅报告发现，不认领、修改或出场。'] : [
      '',
      '## 建议第一动作',
      firstAction,
      '',
      '入场即核对了 git 与 verify;改代码前先认领,出场前必过绿闸。',
    ]),
  ];
  // T015:超预算只告警、不裁剪(裁剪=静默降级,违反公理);上界由字段上限保证。
  const briefText = out.join('\n');
  if (briefText.length > briefCfg.contextBudget) {
    out.push('', `> ⚠ 简报 ${briefText.length} 字符超出预算 ${briefCfg.contextBudget}(manifest.contextBudget):`
      + '已按字段上限截断日志摘要;完整内容请读 LOG.md / TASKS.md,不要据此省略交接。');
  }
  return { content: [{ type: 'text', text: out.join('\n') }], isError: false };
};

// ============================================================
// relay_claim — 并行模式任务认领
// ============================================================
const relayClaimInternal = async (args = {}, internal = null) => {
  const task = String(args.task ?? '').trim();
  const model = String(args.model ?? '').trim();
  const fail = (msg, extra = []) => ({
    content: [{ type: 'text', text: [`# 任务认领 — ${task || '(空)'}`, '', msg, ...extra].join('\n') }],
    isError: true,
  });
  if (Object.prototype.hasOwnProperty.call(args, '_collabTakeover')) {
    return fail('公开 `_collabTakeover` 参数不受支持:协作认领接管只能由受信模块通过不可 JSON 构造的内部能力调用。');
  }
  const collabTakeover = internal?.capability === COLLAB_INTERNAL.CLAIM_TAKEOVER
    ? internal?.takeover
    : null;
  const collabTakeoverActive = !!(
    collabTakeover?.allow === true
    && collabTakeover.task === task
    && typeof collabTakeover.runId === 'string'
  );
  if (!task || !model) {
    return fail('`task` 与 `model` 均必填:task 形如 "T004",model 为你的模型标识(认领即署名)。');
  }
  // 占位符拒收(认知审计):简报里的示例参数被原样照抄会静默成功,署名被污染
  if (/[<>]/.test(model) || /你的模型|your model/i.test(model)) {
    return fail(`model="${model}" 是简报里的占位示例,不能直接使用。`, ['', '修复: 把 model 替换为你的真实模型标识(如 "claude"、"gpt-5.2"、"glm-4.7")再认领。']);
  }
  // R-05/P2-14:model/task 会写入锁文件与 TASKS 任务行,换行/控制字符可伪造协议行或破坏锁结构 → 拒收
  if (hasControlChars(model)) return fail(controlCharError('model'));
  if (hasControlChars(task)) return fail(controlCharError('task'));
  const roots = await resolveRelayRoots(args.root || process.cwd());
  const root = roots.controlRoot;
  if (!collabTakeoverActive) {
    const collabGuard = await checkLegacyWriter({
      controlRoot: root,
      task,
      operation: 'claim',
    });
    if (!collabGuard.allowed) {
      return fail(`协作绑定阻止 legacy 认领:${collabGuard.message}`, [
        '',
        `- runId: ${collabGuard.runId || '(未知)'}`,
        `- 绑定任务: ${collabGuard.task || task}`,
        '',
        '修复:由该协作 run 的受管执行路径继续处理,或在 run 结算后重试;不要删除 .relay/collab/bindings.json 绕过守卫。',
      ]);
    }
  }
  // R-08:symlink 防线。TASKS.md/LOG.md/.relay 写成符号链接时,协议读写会被引到仓库外,
  // 认领/出场这类状态变更必须先 fail-closed。
  const protoSafety = await checkProtocolFilesSafe(root);
  if (!protoSafety.ok) {
    return fail(`协议文件安全校验失败,拒绝认领:${protoSafety.error}`, [
      '', '修复:TASKS.md / LOG.md / .relay 必须是仓库内普通文件与目录(移除符号链接后重试)。',
    ]);
  }
  // registry fail-closed:注册表损坏时状态变更操作必须明确报错并给恢复指引,
  // 不能静默按「非受管」继续(会丢失受管 worktree 的提交/状态语义)。
  const regStatePre = await readWorktreeRegistryState(root);
  // P3-01:这里只读「是否启用」,不校验 cacheDir——显式 worktree:false 时配置非法也不能连累普通认领。
  let wtRawPre;
  try { wtRawPre = await readWorktreeConfigRaw(root); }
  catch (e) { return fail(e?.message || 'manifest 无法读取'); }
  const useWorktreePre = typeof args.worktree === 'boolean' ? args.worktree : wtRawPre.enabled;
  if (useWorktreePre && regStatePre.state === 'corrupt') {
    return fail(`worktree 注册表损坏,拒绝认领(无法安全判定受管状态):${regStatePre.error}`, [
      '', `修复:${registryRecoveryHint(root, 'corrupt')}`,
    ]);
  }
  // 仓库级写锁:TASKS、注册表和 Git worktree 的读改写必须独占。
  let claimLock;
  try {
    claimLock = await acquireRepoLock(root, `claim:${model}`);
  } catch (e) {
    return fail(`获取仓库写锁失败(可能是 .relay 目录/锁路径异常):${e?.message || String(e)}`, [
      '', '修复:确认 .relay 是仓库内普通目录、锁文件不是符号链接后重试。',
    ]);
  }
  if (!claimLock.ok) {
    return fail(`另一会话(**${claimLock.holder}**)正在本仓库出场/认领,请稍后重试(锁持有约 ${Math.round(claimLock.ageMs / 1000)}s;超 2 分钟自动可接管)。`);
  }
  let lock = null;
  let taskWorktree = null;
  try {
    const fence0 = await claimLock.check();
    if (!fence0.held) return fail(`仓库写锁在认领期间被接管(${fence0.warning || '锁已不属于当前会话'}),未做任何写入;请重试。`);
    if (!collabTakeoverActive) {
      const collabGuardLocked = await checkLegacyWriter({
        controlRoot: root,
        task,
        operation: 'claim',
      });
      if (!collabGuardLocked.allowed) {
        return fail(`协作绑定在仓库锁内阻止 legacy 认领:${collabGuardLocked.message}`, [
          '',
          `- runId: ${collabGuardLocked.runId || '(未知)'}`,
          '修复:由该协作 run 的受管执行路径继续处理,或在 run 结算后重试。',
        ]);
      }
    }
    // T002:读一次原文并留哈希,写入前做内容 CAS(防人类手改 / 旧版本进程 / 接管窗口的丢更新)。
    const tasksRaw = await readText(join(root, 'TASKS.md'));
    const tasksHash = sha256Hex(tasksRaw == null ? '' : tasksRaw);
    const lines = tasksRaw == null ? null : tasksRaw.replace(/\r\n/g, '\n').split('\n');
    if (lines == null) {
      return fail('未找到 TASKS.md:该仓库尚未接入接力协议。', ['', '修复: 先 relay_init(0→1)或 relay_onboard(老项目)。']);
    }
    const idx = findTaskIdx(lines, task);
    if (idx < 0) {
      return fail(`TASKS.md 中未找到任务 ${task}:任务行须匹配契约正则 \`/^- \\[( |~|x)\\] (T\\d+) (.*?)(?:  \\((.*)\\))?$/\`。`, ['', `修复: 核对任务号(注意补零,如 T004 不是 T4);若任务尚不存在,先在待办区定义并写明「验收:」行。`]);
    }
    const p = parseTaskLine(lines[idx]);
    if (isPlaceholderTask(p.title)) {
      return fail(`${task} 是「无待办」空队列占位行,不是可认领任务。`, ['', '修复: 与人类定义真实任务(含验收行)后再认领;不要认领占位行。']);
    }
    if (p.status === 'x') {
      if (regStatePre.state === 'corrupt' || !(await interruptedCompletion(root, task))) {
        return fail(`${task} 已完成(${p.meta || '无完成信息'}),不能认领。`, ['', '修复: 从待办区选择其他任务,或让人类定义新任务。']);
      }
      if (!useWorktreePre) {
        const evidence = await findManagedWorktreeEvidence(root, task, { registry: regStatePre.registry });
        if (evidence.found) return fail(`${task} 的中断出场来自受管 worktree。修复:传 worktree:true 重新认领并在任务树补交。`);
      }
    }
    // 是否可接管由认领锁的 TTL 裁决;TASKS.md 的持有者文本不能抢先把过期接管拒掉。
    const range = taskBlockRange(lines, idx);
    // 认领锁(M3):O_EXCL 原子创建,同模型幂等,TTL 到期可接管;防并行 read-modify-write 竞态
    const requestedTtl = Number(args.ttl_minutes);
    const explicitTtl = Number.isFinite(requestedTtl) && requestedTtl > 0 ? requestedTtl : null;
    const ttlMin = explicitTtl ?? DEFAULT_CLAIM_TTL_MINUTES;
    const sameClaimant = p.meta === model || p.meta.startsWith(`${model}, `);
    if (p.status === '~' && !sameClaimant && !(await existsFile(lockPathOf(root, task)))) {
      // 锁文件被人为清理或崩溃恢复丢失时,TASKS 时间戳是仅剩的接管依据。
      const claimedAt = p.meta.match(/(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s*$/);
      const claimedMs = claimedAt ? new Date(`${claimedAt[1].replace(' ', 'T')}:00`).getTime() : NaN;
      const ageMin = (Date.now() - claimedMs) / 60000;
      if (!Number.isFinite(ageMin) || ageMin < ttlMin) {
        return fail(`${task} 的认领锁不在场,TASKS.md 仍显示持有者为 **${p.meta || '(未知)'}**,且尚无证据证明认领已过期。`, [
          '', `修复:等待认领超过 TTL(${ttlMin} 分钟)后重试;不要通过删除锁绕过持有权。`,
        ]);
      }
    }
    lock = await acquireClaimLock(root, task, model, explicitTtl);
    if (!lock.ok) {
      return fail(`${task} 的认领锁被 **${lock.holder}** 持有(已持有约 ${Math.round(lock.ageMin)} 分钟,TTL ${lock.ttlMin} 分钟)。并行协议下不得抢占。`, [
        '',
        `修复: 选择待办区其他未被认领的任务;确信持有方已崩溃,等锁超过 TTL(${lock.ttlMin} 分钟)后自动可接管,或传 ttl_minutes 覆盖。`,
        ...(lock.warning ? ['', `锁诊断:${lock.warning}`] : []),
      ]);
    }
    // P3-01 / R-06 / R-07:worktree 的三个前置条件互不连累——
    //   · 显式 worktree:false 完全不读/校验 worktree 配置(非法 cacheDir 不连累普通认领)
    //   · 无 Git / 无可用 HEAD → 降级单根 + WARN(不硬失败,保持补丁前的单根可用性)
    //   · 启用时先幂等补 .gitignore(实际 cacheDir + 注册表 + 锁),再创建缓存目录
    const worktreeNotes = [];
    const useWorktree = useWorktreePre;
    if (useWorktree) {
      let wtConfig = null;
      try {
        wtConfig = await readWorktreeConfig(root);
      } catch (e) {
        let releaseWarning = '';
        // 配置非法 = 本次认领没有成立,任何由本会话持有的锁都必须释放(含同 model 幂等沿用的旧锁);
        // 否则一次失败会留下锁,后续同 model 重试沿用该锁且永不再走释放分支 → 持续泄漏。
        if (lock?.token) {
          const rel = await releaseClaimLock(root, task, lock.token);
          if (!rel.ok && rel.warning) releaseWarning = rel.warning;
        }
        return fail(`worktree 配置非法,拒绝创建任务 worktree:${e?.message || String(e)}`, [
          '',
          '修复: 按提示修正 .relay/manifest.json 的 worktree.cacheDir(controlRoot 内相对路径,不含 ..、控制字符、绝对/盘符路径、.git 前缀)后重试;',
          '或传 `worktree: false` 显式走单根认领(该路径完全不读取 cacheDir 配置)。',
          ...(releaseWarning ? ['', `锁告警:${releaseWarning}`] : []),
        ]);
      }
      const headCheck = (await isGitRepoAsync(root)) ? await gitRun(root, 'rev-parse', '--verify', 'HEAD') : { ok: false, stdout: '' };
      if (!headCheck.ok || !String(headCheck.stdout || '').trim()) {
        worktreeNotes.push('- ⚠ worktree 降级单根: 当前仓库不是 Git 仓库或尚无可用 HEAD(无提交),未创建 executionRoot;完成首次提交后重新 relay_claim 即可获得任务 worktree');
      } else {
        try {
          const gi = await ensureWorktreeGitignore(root, wtConfig);
          if (gi.added.length) worktreeNotes.push(`- .gitignore: 已幂等补 ${gi.added.length} 条运行时忽略行(${gi.added.join(', ')}),避免缓存目录被 controlRoot 的提交卷入`);
          taskWorktree = await ensureTaskWorktree(root, task, model, wtConfig, {
            fencing: async () => {
              const verdict = await claimLock.check();
              return verdict.held ? { ok: true } : { ok: false, warning: verdict.warning };
            },
          });
          if (taskWorktree.rescuedOrphan) {
            worktreeNotes.push(`- ⚠ 发现未被 Git 登记的孤儿目录,已安全移至 \`${taskWorktree.rescuedOrphan}\` 后按分支重建;确认无未提交价值后可手工删除该 orphan 目录`);
          }
        } catch (e) {
          const msg = e?.message || String(e);
          if (/无法读取当前 HEAD|not a git repository/i.test(msg)) {
            // R-06:Git 环境不可用属于环境问题,降级单根而不是让认领硬失败
            worktreeNotes.push(`- ⚠ worktree 降级单根: ${msg}。未创建 executionRoot;修复 Git 环境后重新 relay_claim 即可获得任务 worktree`);
          } else {
            throw e;
          }
        }
      }
    }
    // fencing:worktree 创建等耗时步骤期间仓库锁可能被接管;写 TASKS 前复核 token 仍是自己的,
    // 否则宁可整次认领失败回滚,也不能把任务行写进别人的锁窗口。
    const fenceBeforeWrite = await claimLock.check();
    if (!fenceBeforeWrite.held) {
      throw new Error(`仓库写锁在认领期间被接管(${fenceBeforeWrite.warning || '锁已不属于当前会话'}),未写入 TASKS`);
    }
    const claimLease = await claimLockCheck(lock.handle, task);
    if (claimLease) throw new Error(claimLease);
    const blockLines = [`- [~] ${p.id} ${p.title}  (${model}, ${stamp()})`, ...lines.slice(idx + 1, range.end)];
    lines.splice(idx, range.end - idx);
    insertIntoSection(lines, '进行中', blockLines);
    // 测试专用(T002):模拟「读完 TASKS 后被外部写入者修改」,用于确定性验证内容 CAS;
    // 仅当 RELAY_TEST_EXTERNAL_TASKS_WRITE 存在时生效,生产路径无此变量、行为不变。
    if (process.env.RELAY_TEST_EXTERNAL_TASKS_WRITE) {
      await fsWriteFile(join(root, 'TASKS.md'), process.env.RELAY_TEST_EXTERNAL_TASKS_WRITE, 'utf8');
    }
    // TASKS.md 原子写(tmp+rename)并带 fencing + 内容 CAS:TASKS 是任务队列唯一事实源,
    // 不能被半写截断,也不能用旧快照覆写别人的更新。
    await writeProtocolFile(root, 'TASKS.md', tidy(lines), { token: claimLock.token, lockLabel: '仓库写锁', expectedHash: tasksHash });
    const executionRoot = taskWorktree?.path || root;
    let unmergedBranches = [];
    try { unmergedBranches = await listUnmergedTaskBranches(root); } catch { /* 只读提示,失败不阻断认领 */ }
    // 成功路径显式释放仓库锁;失败返回告警而不是静默吞掉(token 不匹配 = 锁已被接管)。
    const claimRepoRelease = await claimLock.release();
    const releaseNote = claimRepoRelease.ok ? [] : ['', `> ⚠ 仓库写锁释放告警:${claimRepoRelease.warning}`];
    return {
      content: [{ type: 'text', text: [
        `# 任务认领 — ${task}`,
        '',
        `- 任务: ${p.id} ${p.title}`,
        `- 认领: ${model} @ ${stamp()}`,
        `- controlRoot: ${root}`,
        `- executionRoot: ${executionRoot}`,
        ...worktreeNotes,
        ...(taskWorktree ? [`- branch: ${taskWorktree.branch}`, `- baseSha: ${taskWorktree.baseSha}`, `- worktree: ${taskWorktree.reused ? '复用' : '新建'}`] : []),
        `- 认领锁: \`.relay/claims/${task}.lock\`${lock.created ? '(已创建' : '(同模型复领,已持有'}${lock.tookOver ? `,接管自 ${lock.tookOver}` : ''},TTL ${ttlMin} 分钟)`,
        '- 状态: controlRoot 的任务行已改为 `[~]` 并挪入「进行中」区(认领不产生 git 提交)',
        ...formatUnmergedBranchesNote(unmergedBranches).map((l) => l.replace(/^- 未合并/, '- 未合并').replace(/^  -/, '  -')),
        ...releaseNote,
        '',
        '提醒(并行模式):',
        `- 自此刻起,其他会话不得修改 ${task} 的任务行与相关代码;冲突以认领锁 + TASKS.md 认领标记为准。`,
        `- 在 executionRoot 修改代码并运行测试;TASKS.md / LOG.md 只由 relay 写回 controlRoot。`,
        ...(taskWorktree ? [
          '- 依赖隔离: 新 worktree 不携带 node_modules/.env 等 gitignored 文件;需要依赖时在 executionRoot 内安装(或 symlink),不要依赖 controlRoot 的旧依赖',
          '- 完成≠合并: 出场只提交任务分支并更新 controlRoot 协议面,不会自动 merge/rebase/push',
        ] : []),
        `- 完成时出场:\`relay_session_end { "root": ${jsonStringLiteral(executionRoot)}, "model": ${jsonStringLiteral(model)}, "summary": "…", "done_task": ${jsonStringLiteral(task)}, "next": { "title": "…", "acceptance": "…" } }\`(出场成功自动释放认领锁)`,
      ].join('\n') }],
      isError: false,
    };
  } catch (e) {
    let rollbackError = '';
    if (taskWorktree) {
      try {
        await rollbackTaskWorktree(root, task, taskWorktree, {
          fencing: async () => {
            const verdict = await claimLock.check();
            return verdict.held ? { ok: true } : { ok: false, warning: verdict.warning };
          },
        });
      }
      catch (rollback) { rollbackError = rollback?.message || String(rollback); }
    }
    let releaseWarning = '';
    if (lock?.token && (lock.created || lock.tookOver)) {
      const rel = await releaseClaimLock(root, task, lock.token);
      if (!rel.ok && rel.warning) releaseWarning = `认领锁释放告警:${rel.warning}`;
    }
    const extras = [];
    if (rollbackError) extras.push('', `回滚警告:${rollbackError}`);
    if (releaseWarning) extras.push('', `锁告警:${releaseWarning}`);
    return fail(`认领失败:${e?.message || String(e)}。未保留本次半认领状态。`, extras);
  } finally {
    const finalRelease = await claimLock.release();
    if (!finalRelease.ok && finalRelease.warning) process.stderr.write(`[relay] claim 仓库锁释放告警:${finalRelease.warning}\n`);
  }
};

// 完成权限既要在验收前快速拒绝,也必须在仓库写锁内重验,堵住等待锁期间的接管竞态。
const completionOwnershipError = async (root, doneTask, model) => {
  const lines = await readLines(join(root, 'TASKS.md'));
  const idx = lines ? findTaskIdx(lines, doneTask) : -1;
  if (idx < 0) return `TASKS.md 中未找到任务 ${doneTask}。修复:核对任务号后重跑,或省略 done_task 进行维护出场。`;
  const p = parseTaskLine(lines[idx]);
  if (isPlaceholderTask(p.title)) return `${doneTask} 是空队列占位行。修复:省略 done_task 进行维护出场。`;
  const ownsClaim = p.meta === model || p.meta.startsWith(`${model}, `);
  if (p.status === '~' && !ownsClaim) {
    return `${doneTask} 的认领者是 **${p.meta || '(未知)'}**,当前 model=${model} 不是持有者。\n\n修复:由认领者出场;持有者崩溃时先按 TTL 接管,再完成任务。`;
  }
  if (p.status === 'x') {
    const log = await readText(join(root, 'LOG.md'));
    const entries = log != null ? parseLogEntries(log) : [];
    const hasCompletionLog = entries.some((e) => e.model === model && e.task === `${doneTask} 完成`);
    if (!hasCompletionLog) {
      // 半写恢复:出场在 TASKS 写完后、LOG 写前崩溃 → 完成戳在、完成日志缺席。
      // 只允许仍持有该任务认领锁的原模型补写(防他人冒领);锁不在则维持拒绝,交给人工。
      const lockRaw = await readFileSafe(lockPathOf(root, doneTask), null);
      const lockRec = lockRaw ? parseLockContent(lockRaw) : null;
      const holdsClaim = !!(lockRec && !lockRec.corrupt && lockRec.token && lockRec.holder === model);
      if (!holdsClaim) {
        return `${doneTask} 已完成;只有原完成模型可以幂等重跑,当前 model=${model} 无对应完成日志。\n\n修复:由原作者重跑,或省略 done_task 进行普通维护出场。`;
      }
    }
  }
  return null;
};

export const relayClaim = async (args = {}) => relayClaimInternal(args);

// ============================================================
// relay_session_end — 出场协议(绿闸铁律)
// ============================================================

// 提交信息模板渲染(v1.7.0):{{task}}/{{taskId}}/{{summary}}/{{evidence}} 一处实现,managed 与单根共用。
// 默认模板(不含 {{evidence}})上限仍是 80 字符——与 v1.0.0 逐字符一致;显式使用 {{evidence}} 时
// 放宽到 240,否则证据会被截断成无意义前缀。codePointSafe 用于人工命令串(避免切碎代理对)。
//
// 截断不得切掉结构字段(v1.8.1):`{{task}}`(多任务时的「T901 完成 · T902 完成 · …」)与
// `{{taskId}}` 是 R10 用 `git log --grep "<task> 完成"` 反查完成提交的唯一锚点。旧实现按字符数
// 一刀切,多任务时 head 长度随任务数线性增长,7 个任务起末尾任务号就被截掉 → 那些任务条目
// 在 R10 眼里「无法定位对应提交」。现在把结构字段视为不可截断前缀,只截 summary 部分。
export const renderCommitMessage = (tpl, vars, { maxLen = 80, codePointSafe = false } = {}) => {
  const clip = (s, n) => (codePointSafe ? Array.from(s).slice(0, n).join('') : s.slice(0, n));
  const len = (s) => (codePointSafe ? Array.from(s).length : s.length);
  const tplStr = String(tpl);
  const fill = (summary, evidence) => tplStr
    .replaceAll('{{task}}', vars.task || '')
    .replaceAll('{{taskId}}', vars.taskId || '')
    .replaceAll('{{summary}}', summary)
    .replaceAll('{{evidence}}', evidence);
  const summaryStr = String(vars.summary || '');
  const evidenceStr = String(vars.evidence || '');
  const rendered = fill(summaryStr, evidenceStr);
  if (len(rendered) <= maxLen) return rendered;
  // 只有 {{task}}/{{taskId}} 是不可裁剪的锚点(R10 靠它反查提交);summary 与 evidence 都可裁剪。
  const anchorsOnly = fill('', '');
  if (len(anchorsOnly) >= maxLen) return `${anchorsOnly}…`;
  // 先裁 evidence(它是可再生的计数摘要),不够再裁 summary。
  let ev = evidenceStr;
  let sm = summaryStr;
  let out = fill(sm, ev);
  if (len(out) > maxLen) {
    const roomForEv = Math.max(0, maxLen - len(fill('', '')));
    const evLen = len(ev);
    if (evLen > roomForEv) {
      ev = roomForEv > 1 ? `${clip(ev, roomForEv - 1)}…` : clip(ev, roomForEv);
      out = fill(sm, ev);
    }
  }
  if (len(out) > maxLen) {
    const room = maxLen - len(fill('', ev));
    sm = room > 1 ? `${clip(sm, room - 1)}…` : clip(sm, Math.max(0, room));
    out = fill(sm, ev);
  }
  // 兜底:仍超限就硬裁(理论上到不了这里)。
  return len(out) <= maxLen ? out : clip(out, maxLen);
};
// 供机检/测试使用:模板里是否引用了 {{task}}/{{taskId}} 这两个 R10 锚点
export const commitTemplateUsesAnchors = (tpl) => /\{\{task(Id)?\}\}/.test(String(tpl || ''));

// 事实行/提交信息共用的证据摘要:verify 三态计数 + 验收执行数(不包含规则条文,保持一行可读)
export const evidenceSummary = (controlResults, taskResults, acc) => {
  const rows = [...(controlResults || []), ...(taskResults || [])];
  const count = (state) => rows.filter((r) => r.result === state).length;
  const parts = [`verify ${count('PASS')}P/${count('WARN')}W/${count('ERROR')}E`];
  if (acc && Number.isFinite(acc.executed)) parts.push(`验收 ${acc.executed} 项`);
  return parts.join(' · ');
};

// 失败签名(P3-1):只记 ERROR 规则 ID 集合,不写协议文件;`.relay/last-failure.json` 是运行时诊断,
// 在 .gitignore 基线里(不入库、不参与 R1–R13)。同一签名连续出现 = 同一前提连续失败。
const FAILURE_MARK = '.relay/last-failure.json';
const failureSignature = (results) => [...new Set((results || [])
  .filter((r) => r.result === 'ERROR')
  .map((r) => String(r.id || '').trim())
  .filter(Boolean))].sort().join(',');
const readFailureMark = async (root) => {
  const file = join(root, FAILURE_MARK);
  try {
    await assertNoSymlinkComponents(root, '.relay', '.relay 目录');
    await assertNotSymlinkFile(file, FAILURE_MARK);
  } catch {
    return null;
  }
  const raw = await readFileSafe(file, null);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};
const writeFailureMark = async (root, signature, extra = {}) => {
  try {
    await fsMkdir(join(root, '.relay'), { recursive: true });
    const file = join(root, FAILURE_MARK);
    await assertNoSymlinkComponents(root, '.relay', '.relay 目录');
    await assertNotSymlinkFile(file, FAILURE_MARK);
    await writeFileAtomic(file, `${JSON.stringify({ signature, at: stamp(), ...extra }, null, 2)}\n`, {
      label: FAILURE_MARK,
    });
  } catch { /* 运行时诊断写失败不改变出场语义 */ }
};
const clearFailureMark = async (root) => {
  try {
    await assertNoSymlinkComponents(root, '.relay', '.relay 目录');
    const rootReal = await fsRealpath(root);
    const relayReal = await fsRealpath(join(root, '.relay'));
    if (relayReal !== join(rootReal, '.relay')) return;
    const file = join(root, FAILURE_MARK);
    const st = await fsLstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return;
    await assertNotSymlinkFile(file, FAILURE_MARK);
    await fsUnlink(file);
  } catch { /* 缺失/被替换/不可读都不清理,运行时诊断宁留不误删 */ }
};

const relaySessionEndInternal = async (args = {}, internal = null) => {
  const startedAt = Date.now(); // 事实行的「耗时」:从进场到出场的墙钟时间
  const roots = await resolveRelayRoots(args.root || process.cwd());
  const root = roots.controlRoot;
  const executionRoot = roots.executionRoot;
  const managed = roots.managed;
  const linkedWorktree = roots.linkedWorktree === true;
  const registryState = roots.registryState || 'not-applicable';
  const model = String(args.model ?? '').trim().replace(/\|/g, '/') || 'unknown';
  const forgedCollabFinalize = Object.prototype.hasOwnProperty.call(args, '_collabFinalize');
  const collabFinalize = internal?.capability === COLLAB_INTERNAL.FINALIZE
    && internal?.finalize
    && typeof internal.finalize === 'object'
    ? internal.finalize
    : null;
  const collabFinalizeActive = !!(
    collabFinalize
    && collabFinalize.version === 1
    && typeof collabFinalize.runId === 'string'
    && typeof collabFinalize.finalizeId === 'string'
    && typeof collabFinalize.candidateId === 'string'
    && typeof collabFinalize.marker === 'string'
    && /^sha256:[a-f0-9]{64}$/.test(String(collabFinalize.authorizationDigest || ''))
    && /^sha256:[a-f0-9]{64}$/.test(String(collabFinalize.approvalDigest || ''))
    && /^sha256:[a-f0-9]{64}$/.test(String(collabFinalize.scopeDigest || ''))
    && typeof collabFinalize.verifyAuthorization === 'function'
    && ['worktree', 'result'].includes(collabFinalize.mode)
  );
  const collabResultOnly = collabFinalizeActive && collabFinalize.mode === 'result';
  const controlPlanePaths = collabResultOnly ? ['LOG.md'] : CONTROL_PLANE_PATHS;
  const gateExecutionRoot = collabFinalizeActive
    && typeof collabFinalize.acceptanceRoot === 'string'
    && pathIsAbsolute(collabFinalize.acceptanceRoot)
    ? resolve(collabFinalize.acceptanceRoot)
    : executionRoot;
  const candidateAcceptanceRunner = collabFinalizeActive
    ? async ({
      kind,
      command,
      args = [],
      cwd,
      timeoutMs = DEFAULT_ACCEPTANCE_TIMEOUT_MS,
      shell = false,
    }) => {
      if (
        typeof collabFinalize.createAcceptance !== 'function'
        || resolve(cwd) !== gateExecutionRoot
      ) {
        return {
          ok: false,
          code: 'candidate_acceptance_unavailable',
          fenceFailure: true,
          out: 'candidate acceptance requires a live frozen-input factory for the current candidate root',
        };
      }
      let isolation = null;
      let result = {
        ok: false,
        code: 'candidate_acceptance_failed',
        fenceFailure: true,
        out: 'candidate acceptance did not start',
      };
      try {
        isolation = await collabFinalize.createAcceptance({ kind });
        if (
          !isolation
          || typeof isolation.workspaceRoot !== 'string'
          || !pathIsAbsolute(isolation.workspaceRoot)
          || !Array.isArray(isolation.writeScope)
          || !isolation.env
          || typeof isolation.env !== 'object'
          || typeof isolation.cleanup !== 'function'
        ) {
          throw Object.assign(
            new Error('candidate acceptance factory returned an incomplete private environment'),
            { code: 'candidate_environment_invalid' },
          );
        }
        const checked = await validateCollabExecutionFenceHandle(isolation.fence, {
          candidateAcceptance: true,
          workspaceRoot: isolation.workspaceRoot,
          writeScope: isolation.writeScope,
          factoryVerified: isolation.fenceFactoryVerified === true,
          trustedIdentity: isolation.fenceIdentity || null,
        });
        if (!checked.ok) {
          throw Object.assign(
            new Error(checked.message || 'candidate acceptance fence did not validate'),
            {
              code: 'execution_fence_required',
              details: checked.details || null,
            },
          );
        }
        let invocation = shell
          ? {
              binary: process.platform === 'win32'
                ? process.env.ComSpec || 'cmd.exe'
                : '/bin/sh',
              args: process.platform === 'win32'
                ? ['/d', '/s', '/c', command]
                : ['-c', command],
            }
          : {
              binary: command === 'node' ? process.execPath : command,
              args: [...args],
            };
        if (
          process.platform !== 'win32'
          && (
            (!shell && command === 'npm')
            || (shell && command === 'npm test')
          )
        ) {
          invocation = {
            binary: process.execPath,
            args: [
              await stageCandidateNpmRuntime(isolation.env),
              ...(shell ? ['test'] : args),
            ],
          };
        }
        const wrapped = isolation.fence.wrapInvocation({
          ...invocation,
          cwd: isolation.workspaceRoot,
        });
        if (
          !wrapped
          || typeof wrapped.binary !== 'string'
          || !Array.isArray(wrapped.args)
        ) {
          throw Object.assign(
            new Error('candidate acceptance fence did not return a valid invocation'),
            { code: 'execution_fence_required' },
          );
        }
        result = await executeAcceptance(wrapped.binary, wrapped.args, {
          cwd: isolation.workspaceRoot,
          timeoutMs,
          env: { ...isolation.env },
          processGroupPolicy: {
            requireClean: true,
          },
        });
        result.code = result.ok
          ? null
          : result.ok === null
            ? 'candidate_command_unavailable'
            : 'candidate_command_failed';
        result.fenceFailure = !result.ok;
        result.acceptance = {
          kind,
          backend: checked.backend || isolation.fence.backend,
          workspaceRoot: checked.workspaceRoot,
          scopeDigest: checked.scopeDigest,
          dependencyPolicy: isolation.dependencyPolicy || 'unavailable',
          network: isolation.fence.network,
          networkPolicy: isolation.fence.networkPolicy,
        };
      } catch (error) {
        const normalizedCode = (
          typeof error?.code === 'string'
          && /^[a-z0-9_]+$/.test(error.code)
        )
          ? error.code
          : 'candidate_environment_failed';
        result = {
          ok: false,
          code: normalizedCode,
          fenceFailure: true,
          out: error?.message || String(error),
          details: error?.details || null,
        };
      } finally {
        if (isolation) {
          try {
            await isolation.cleanup();
          } catch (error) {
            result = {
              ...result,
              ok: false,
              code: 'candidate_acceptance_cleanup_failed',
              fenceFailure: true,
              out: [
                result.out,
                `candidate acceptance cleanup failed: ${error?.message || String(error)}`,
              ].filter(Boolean).join('\n'),
            };
          }
        }
      }
      return result;
    }
    : null;
  // summary/blocked 是自由文本:扁平化为单行(不拒绝),避免把多行内容注入 LOG/TASKS;
  // model/next.*/negative_results 是结构字段:换行/控制字符可伪造协议行,一律拒收。
  const summary = typeof args.summary === 'string' ? flattenText(args.summary) : '';
  const out = [`# relay 出场 — ${root}`, '', `- controlRoot: ${root}`, `- executionRoot: ${executionRoot}`, ''];
  out.push(`- 模式: ${managed ? 'managed(受管任务 worktree,registry 已登记)' : linkedWorktree ? `linked worktree 未登记(registryState=${registryState})` : '单根(controlRoot == executionRoot)'}`);

  // 1. 参数校验(summary 必填 / 结构字段净化)
  if (forgedCollabFinalize) {
    out.push('## 协作候选校验失败 — 未提交', '',
      '公开 `_collabFinalize` 参数不受支持:协作出场只能由受信模块通过不可 JSON 构造的内部能力调用。', '',
      '本次未执行验收、未更新 TASKS/LOG、未提交、未释放认领。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (hasControlChars(model)) {
    out.push('## 参数校验失败', '', controlCharError('model'));
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (!summary) {
    out.push('## 参数校验失败', '', '`summary` 必填:出场必须留下会话摘要——这是无信任交接的最低要求。', '', '修复: 补上 summary(做了什么/结果如何/留给下一棒什么)后重跑 relay_session_end。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (collabFinalize && !collabFinalizeActive) {
    out.push('## 协作候选校验失败 — 未提交', '',
      '内部协作出场缺少当前候选、批准范围或持久授权凭据。', '',
      '修复:由当前协作 finalizer 重新构造候选出场,不要手工拼接内部参数。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (collabFinalizeActive) {
    try {
      await verifyCollabPublishAuthorization({
        controlRoot: root,
        finalize: collabFinalize,
      });
      await collabFinalize.verifyAuthorization();
    } catch (error) {
      out.push('## 协作候选校验失败 — 未提交', '',
        `持久出场授权与当前候选或只读状态不一致:${flattenText(error?.message || String(error)).slice(0, 500)}`, '',
        '本次未执行验收、未更新 TASKS/LOG、未提交、未释放认领。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  const doneTask = String(args.done_task ?? '').trim();
  if (doneTask && !/^T\d+$/.test(doneTask)) {
    out.push('## 参数校验失败', '', `\`done_task\` 须形如 T003,收到:“${doneTask}”。`, '', '修复: 传入 TASKS.md 中存在的任务号,或省略 done_task(无完成任务的会话)。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // done_tasks[]:一次交付多个任务时逐个留完成证据(D8/R9 只认 LOG 条目标题里的 task= 字段,
  // 「摘要正文提到别的任务号」不参与取证)。done_task 是主任务,与数组去重后一起处理。
  const extraTasks = [];
  if (args.done_tasks != null && !Array.isArray(args.done_tasks)) {
    out.push('## 参数校验失败', '', '`done_tasks` 必须是任务号数组(如 ["T055","T056"])。', '', '修复: 改为数组,或省略该参数只用 done_task。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  for (const raw of Array.isArray(args.done_tasks) ? args.done_tasks : []) {
    const t = String(raw ?? '').trim();
    if (!/^T\d+$/.test(t)) {
      out.push('## 参数校验失败', '', `\`done_tasks\` 的每一项须形如 T003,收到:“${t}”。`, '', '修复: 只放纯任务号,如 ["T055","T056"]。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
    if (t !== doneTask && !extraTasks.includes(t)) extraTasks.push(t);
  }
  // 受管 worktree 的成对证据是「一个任务 = 一条分支 + 一条 registry 记录」,
  // 多个任务无法在同一次出场里各自凑齐代码提交与完成提交,因此必须先拒绝而不是留下半套证据。
  if (extraTasks.length && managed) {
    out.push('## 参数校验失败 — 未提交', '',
      '受管 worktree 出场不支持 `done_tasks[]`:成对证据要求「一个任务 = 一条任务分支 + 一条完成提交」。',
      `当前执行树登记的是 ${(roots.record && roots.record.task) || '(未知)'},请只传该任务的 \`done_task\`。`,
      '', '修复:在受管树里一次只完成一个任务;其余任务在各自 claim 出来的 executionRoot 里分别出场。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // 多任务出场要求每个任务都有「可执行验收」的背书;这里是唯一的实现路径:逐任务跑各自的验收行。
  // (下面的 acceptanceGate 仍按主任务跑,额外任务在 TASKS 盖戳前统一校验。)
  // D8/R9 只读**标题行**的 task= 字段(DONE_TASK_RE = ^T\d+\s*完成$),所以 done_tasks[] 必须
  // 落成多条独立完成条目,否则「摘要正文提到别的任务号」不构成证据。主任务排最前。
  // 在参数校验后立即定型:后面 TASKS 盖戳、LOG 条目、提交消息、锁释放都要用同一份清单。
  const doneTaskIds = doneTask ? [doneTask, ...extraTasks] : [...extraTasks];
  // done_tasks[] 非空而 done_task 缺席 → 拒收。否则 TASKS 不盖戳、LOG 只写 task=无、认领锁不释放,
  // 工具却照样报「绿闸:通过」——那是把 done_tasks[] 要消灭的证据缺口换条路径复现。
  if (extraTasks.length && !doneTask) {
    out.push('## 参数校验失败 — 未提交', '',
      '提供了 `done_tasks[]` 但缺少主任务 `done_task`。', '',
      '修复:把其中一个任务作为 `done_task` 传入(`done_tasks` 只放**额外**任务),或改用单任务出场。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (
    collabFinalizeActive
    && (
      (collabFinalize.mode === 'worktree'
        && (doneTask !== collabFinalize.task || extraTasks.length))
      || (collabFinalize.mode === 'result' && doneTask)
    )
  ) {
    out.push('## 协作候选校验失败 — 未提交', '',
      '内部协作出场模式与目标任务不一致。', '',
      '修复:由当前协作 finalizer 重新构造候选出场。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (collabFinalizeActive && typeof collabFinalize.preflight === 'function') {
    try {
      await collabFinalize.preflight();
    } catch (error) {
      out.push('## 协作候选校验失败 — 未提交', '',
        `候选树、确认依据或认领代次在出场前发生变化:${flattenText(error?.message || String(error)).slice(0, 500)}`, '',
        '本次未执行验收、未更新 TASKS/LOG、未提交、未释放认领。',
        '修复:重新生成并确认当前候选,或恢复原候选树后重试。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  const collabGuardTasks = doneTaskIds.length ? doneTaskIds : [''];
  for (const guardedTask of collabGuardTasks) {
    if (collabFinalizeActive && guardedTask === (collabFinalize.task || '')) continue;
    const operation = doneTaskIds.length
      ? (doneTaskIds.length > 1 ? 'batch_session_end' : 'session_end')
      : 'maintenance';
    const collabGuard = await checkLegacyWriter({
      controlRoot: root,
      task: guardedTask,
      operation,
    });
    if (!collabGuard.allowed) {
      out.push('## 协作绑定阻止 legacy 出场 — 未提交', '',
        collabGuard.message,
        '',
        `- runId: ${collabGuard.runId || '(未知)'}`,
        `- 绑定任务: ${collabGuard.task || guardedTask || '(根级维护)'}`,
        `- operation: ${operation}`,
        '',
        '本次未更新 TASKS/LOG、未提交、未释放认领锁。',
        '修复:由该协作 run 的受管出场流程处理,或在 run 结算后重试;不要删除绑定文件绕过守卫。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  // 任务号必须真实存在于 TASKS:否则会写出一条「task=T### 完成」的幽灵完成条目,
  // 而 R9 只比对最新条目的任务号、看不见它,R7 反而把它计成一次完成。
  if (extraTasks.length) {
    const tLinesNow = await readFileSafe(join(root, 'TASKS.md'), null);
    const known = new Set(
      String(tLinesNow ?? '').split('\n')
        .map((l) => (l.match(TASK_LINE_RE) || [])[2])
        .filter(Boolean),
    );
    const ghost = extraTasks.filter((t) => !known.has(t));
    if (ghost.length) {
      out.push('## 参数校验失败 — 未提交', '',
        `\`done_tasks\` 含 TASKS.md 中不存在的任务号:${ghost.join(', ')}。`, '',
        '修复:只在 `done_tasks` 里放 TASKS.md 真实存在的任务号;拼错会导致伪造的完成条目进入 LOG。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  const blocked = String(args.blocked ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  const next = args.next && typeof args.next === 'object' ? args.next : null;
  if (next) {
    for (const key of ['title', 'acceptance', 'notes']) {
      if (next[key] != null && hasControlChars(next[key])) {
        out.push('## 参数校验失败', '', controlCharError(`next.${key}`));
        return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
      }
    }
    // 审计 P2:next.acceptance 里的 test: 路径必须在**写入 TASKS 之前**做与出场同款安检,
    // 否则 -rf、绝对路径、../ 会先被写进任务队列,等下一棒出场才被拒(把危险值持久化)。
    const accStr = String(next.acceptance ?? '').trim();
    if (accStr.startsWith('test:')) {
      const p = accStr.slice(5).trim();
      if (!p || p.startsWith('-') || p.includes('..') || pathIsAbsolute(p)) {
        out.push('## 参数校验失败', '', `\`next.acceptance\` 的 test: 路径非法:“${p}”(不得为空/以 - 开头/含 .. /绝对路径)。`, '',
          '修复: 用项目内相对路径(如 scripts/smoke-x.mjs),或改为自由文本验收。');
        return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
      }
    }
  }
  if (next && (!String(next.title ?? '').trim() || !String(next.acceptance ?? '').trim())) {
    out.push('## 参数校验失败', '', '`next` 需同时提供 `title` 与 `acceptance`(验收是下一任务的完成判定,不可为空)。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  const negatives = Array.isArray(args.negative_results)
    ? args.negative_results.map((s) => String(s).trim()).filter(Boolean)
    : [];
  // 敏感内容前置闸(T014/R11 + P0-1):summary/next/负结果 是模型自由文本,必须在**任何提交或写入之前**拦截。
  // managed 模式的代码提交消息会内嵌 summary 首行,闸门若放在提交之后,密钥会先进入 git 历史(不可撤回)。
  {
    const modelText = [model, summary, blocked, doneTask, next && next.title, next && next.acceptance, next && next.notes, ...(negatives || [])]
      .filter((x) => typeof x === 'string' && x).join('\n');
    const inputSecret = secretGateBlock('本次出场输入(summary / next / 负结果)', modelText);
    if (inputSecret) {
      out.push(inputSecret);
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  const badNegative = negatives.find((s) => hasControlChars(s));
  if (badNegative != null) {
    out.push('## 参数校验失败', '', controlCharError('negative_results 条目'));
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // R-08:协议文件/运行时目录 symlink 防线——先于绿闸、测试与任何写入。
  const protoSafety = await checkProtocolFilesSafe(root);
  if (!protoSafety.ok) {
    out.push('## 协议文件安全校验失败 — 未提交', '',
      `协议文件/运行时目录不安全,拒绝出场:${protoSafety.error}`, '',
      '修复:TASKS.md / LOG.md / .relay 必须是仓库内普通文件与目录(移除符号链接后重试)。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }

  // 完成权限先于绿闸:越权请求不得执行测试、提交或改动协议文件。
  // 同时对 done_tasks[] 逐个校验:每个任务都必须由当前 model 持有认领权。
  const allDoneTasks = doneTask ? [doneTask, ...extraTasks] : [...extraTasks];
  for (const t of allDoneTasks) {
    const ownershipError = await completionOwnershipError(root, t, model);
    if (ownershipError) {
      out.push('## 完成权限校验失败 — 未提交', '', ownershipError);
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }

  const cfg = await readManifestConfig(root); // P1/P2/P6 的配置面在此一次性读入
  if (cfg.manifestCorrupt) {
    out.push('## manifest 损坏 — 未提交', '',
      `无法安全读取 .relay/manifest.json:${cfg.manifestError || '未知解析错误'}`, '',
      '修复:人工修正 manifest JSON 语法;无法还原时先备份,再重新 relay_onboard。修复后重跑出场。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }

  // 1.5 根错配 / 注册表 fail-closed(先于任何测试与写入)
  const regState = await readWorktreeRegistryState(root);
  if (doneTask && regState.state === 'corrupt') {
    out.push('## worktree 注册表损坏 — 未提交', '',
      `无法安全判定 ${doneTask} 的受管 worktree 状态:${regState.error}`, '',
      '受管身份依赖 `.relay/worktrees.json`;注册表损坏时 relay 不会猜测受管状态,也不会按单根静默完成(那会绕过 executionRoot 的代码提交与验收)。', '',
      `修复:${registryRecoveryHint(root, 'corrupt')}`);
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (!managed && linkedWorktree && doneTask) {
    out.push('## 根错配 — 未提交', '',
      `当前目录是 controlRoot 的 linked worktree,但没有可用的 relay 登记(registryState=${registryState}`
        + `${roots.registryError ? `;原因:${roots.registryError}` : ''});无法确认它对应哪个任务/分支。`, '',
      '本次未更新 TASKS/LOG、未提交、未释放认领锁。', '',
      `修复:${registryRecoveryHint(root, registryState)}`);
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (!managed && linkedWorktree && !doneTask) {
    out.push('', `> ⚠ 当前目录是未登记的 linked worktree(registryState=${registryState}):本次按维护出场处理;`
      + `完成出场将被 fail-closed 拒绝。${registryRecoveryHint(root, registryState)}`);
  }
  // 从 controlRoot 完成「仍有受管 worktree」的任务 = 假完成(F3):**一律** fail-closed。
  // Lead 决策:移除“空 worktree 保留单根兼容”的例外——不再以「工作树干净 / 分支仍等于 baseSha」
  // 放行;受管任务必须在 executionRoot 出场,才能拿到「代码提交 + 控制面提交」的成对证据。
  let registryScanNote = '';
  if (!managed && doneTask) {
    const record = regState.state === 'ok' ? regState.registry.worktrees.find((w) => w && w.task === doneTask) : null;
    if (record && record.status !== 'completed') {
      const ev = await taskWorktreeEvidence(root, record);
      out.push('## 根错配 — 未提交', '',
        `任务 ${doneTask} 由 relay 管理的 executionRoot 仍登记为未完成:${ev.absPath || '(注册表缺路径)'}(分支 ${ev.branch || '?'},status=${record.status})。`,
        `- 工作树:${ev.exists ? (ev.dirtyCount ? `${ev.dirtyCount} 处未提交改动` : '干净') : '目录不存在'}`
          + `${ev.ahead ? `;分支 HEAD(${ev.headSha.slice(0, 12)})≠baseSha(${ev.baseSha.slice(0, 12)}),已有未合并提交` : ''}`,
        '',
        '从 controlRoot 完成会绕过 executionRoot 的代码提交与验收,属于假完成(无论工作树是否干净、分支是否仍等于 baseSha);'
          + '本次未更新 TASKS/LOG、未提交、未释放认领锁。', '',
        `修复:cd ${ev.absPath || '<executionRoot>'} 后重跑 relay_session_end { "root": ${jsonStringLiteral(ev.absPath || '<executionRoot>')}, "model": ${jsonStringLiteral(model)}, "summary": "…", "done_task": ${jsonStringLiteral(doneTask)} };`
          + '若确认该任务确实没有代码内容,也必须在 executionRoot 完成(受管模式要求成对证据),不要从 controlRoot 单根完成。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
    // 注册表缺失/损坏/记录已丢失时:不能因为「注册表里查不到」就按单根静默完成。
    // 用 git worktree list(relay/<task> 是否仍被某个 worktree checkout)+ 受管缓存路径存在性反查,
    // 存在受管痕迹即 fail-closed,并给出重建登记 / 从 executionRoot 出场的可执行指引。
    if (!record) {
      const evidence = await findManagedWorktreeEvidence(root, doneTask, { registry: regState.registry, manifest: cfg.manifest });
      if (evidence.found) {
        const suggestedRoot = evidence.worktreePath || path.join(root, '.relay', 'worktrees', doneTask);
        out.push('## 根错配 — 未提交', '',
          `任务 ${doneTask} 仍存在受管 worktree 痕迹(registryState=${regState.state}),但当前出场根是 controlRoot:`,
          ...evidence.reasons.map((r) => `- ${r}`),
          '',
          '注册表记录可能丢失/损坏,relay 不会按单根静默完成(那会绕过 executionRoot 的代码提交与验收);'
            + '本次未更新 TASKS/LOG、未提交、未释放认领锁。', '',
          `修复:1) 在 controlRoot 运行 relay_claim { "root": "${root}", "task": "${doneTask}", "worktree": true } 重建登记;`
            + `2) cd "${suggestedRoot}" 后从 executionRoot 重跑 relay_session_end;`
            + '3) 若确认该任务不再需要 worktree,先 relay_worktree_cleanup 处理后再完成。');
        return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
      }
      if (regState.state !== 'ok') {
        registryScanNote = `registryState=${regState.state},且未发现该任务的受管 worktree 痕迹:按单根维护出场处理`;
      }
    }
  }

  // 已经完成的任务重跑只复核历史成对证据。分支可以继续前进,原出场不再写盘或重跑验收。
  const previous = roots.record;
  if (managed && doneTask && previous?.task === doneTask && previous.status === 'completed' && previous.controlCommitted === true) {
    const ev = await verifyDualEvidence({
      controlRoot: root, executionRoot, doneTask, codeSha: previous.commitSha,
      controlSha: previous.controlSha, branch: previous.branch, historical: true,
    });
    if (ev.fails.length) {
      out.push('## 原完成记录无法复核', '', ...ev.fails, '', '修复:核对注册表和 Git 中的成对证据后重试。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
    out.push('## 已有完成记录', '', ...ev.lines);
    const currentStatus = await gitStatusPaths(executionRoot);
    if (currentStatus.ok && currentStatus.paths.length) {
      out.push(
        '',
        '## 出场后未提交改动',
        '',
        ...formatRepeatedExitStatusPaths(currentStatus.paths),
        '',
        '上述路径保留在工作区,本次重复出场未提交、未改写。',
      );
    } else if (!currentStatus.ok) {
      out.push('', `> 无法读取当前 worktree 状态:${currentStatus.stderr || currentStatus.stdout || 'git status 失败'}`);
    }
    return { content: [{ type: 'text', text: out.join('\n') }], isError: false };
  }
  // 受管完成的最小证据是「任务分支代码提交 + controlRoot 协议提交」。autoCommit=false
  // 只能用于中途维护;若允许它走到写盘后再报成功/失败,会留下 controlSha=null 的假完成。
  if (managed && allDoneTasks.length && cfg.autoCommit === false) {
    out.push('## 受管完成被拒 — 未写入', '',
      'manifest.autoCommit=false 与受管完成的双提交契约冲突:控制面未提交时不能生成有效的成对证据。',
      '',
      '本次未更新 TASKS/LOG、未提交、未释放认领锁。',
      '',
      '修复:由仓库属主将 manifest.autoCommit 设为 true 后重跑;若必须走人工提交,请改用非受管单根流程并明确承担证据责任。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (collabFinalizeActive && cfg.autoCommit === false) {
    out.push('## 协作发布未开始 — 需要自动提交', '',
      'manifest.autoCommit=false 无法生成协作 finalize 的持久发布证据。',
      '',
      '本次未执行验收、未更新 LOG、未提交。finalize intent 将保持可重试或可取消状态。',
      '',
      '修复:由仓库属主启用 autoCommit 后重试同一 finalize,或显式取消该 finalize。');
    return {
      content: [{ type: 'text', text: out.join('\n') }],
      isError: true,
      details: { collabFinalizeErrorCode: 'auto_commit_disabled' },
    };
  }

  // 2. 绿闸:controlRoot 全量 + executionRoot 任务树结构检查(R1/R2/R3/R4/R8);
  //    任一 ERROR → 不更新任何文件、不提交。
  // 同一份 manifest/config 贯穿 verify、任务树检查和验收/提交策略,避免撕裂读取。
  const checkMeta = { manifest: cfg.manifest, cfg };
  const controlResults = await runChecks(root, { full: true, meta: checkMeta, pendingTasks: doneTaskIds });
  let taskResults = [];
  let taskGateNote = '';
  if (gateExecutionRoot !== root) {
    if (await isGitRepoAsync(gateExecutionRoot)) {
      taskResults = await runTaskTreeChecks(gateExecutionRoot, root, { meta: checkMeta });
    } else {
      taskGateNote = '候选验收树不是 Git 工作树,跳过任务树结构检查(managed 提交会随后拒绝)';
    }
  }
  const controlErrors = controlResults.filter((c) => c.result === 'ERROR');
  const taskErrors = taskResults.filter((c) => c.result === 'ERROR');
  const errors = [...controlErrors, ...taskErrors];
  const warns = [...controlResults.filter((c) => c.result === 'WARN'), ...taskResults.filter((c) => c.result === 'WARN')];
  const taskGateSummary = taskResults.length ? `executionRoot 任务树 ${taskResults.length} 项(R1/R2/R3/R4/R8)` : '';
  if (errors.length) {
    out.push('## 绿闸:未通过 — 未提交', '',
      `controlRoot 全量 ${controlResults.length} 项(ERROR ${controlErrors.length})`
        + (taskGateSummary ? `;${taskGateSummary}(ERROR ${taskErrors.length})` : '')
        + '。按出场协议:**未更新任何文件,未提交**。', '',
      '修复清单:', '');
    for (const e of controlErrors) {
      out.push(`- **${e.id}**(controlRoot) ${e.detail}`);
      if (e.fix) out.push(`  ${e.fix}`);
    }
    for (const e of taskErrors) {
      out.push(`- **${e.id}**(候选验收树) ${e.detail}`);
      if (e.fix) out.push(`  ${e.fix}`);
    }
    out.push('', '逐条修复后重跑 `relay_session_end`(任务树违规必须在 executionRoot 修好并提交)。');
    if (warns.length) {
      out.push('', '另附 WARN(不阻断,建议一并处理):');
      for (const w of warns) out.push(`- ${w.id} ${w.detail}`);
    }
    // P3-1:同一 ERROR 集合连续两次 → 提示同一前提连续失败(只写运行时诊断,不碰协议文件)
    const failSig = failureSignature([...controlResults, ...taskResults]);
    const prevFailMark = await readFailureMark(root);
    if (prevFailMark && failSig && prevFailMark.signature === failSig) {
      out.push('', `⚠ 与上次失败签名相同(${failSig}):同一前提连续失败——先重述前提或升级人类,不要再用同一修法。`);
    }
    await writeFailureMark(root, failSig, { task: doneTask || null, scope: 'verify' });
    out.push('', '---', '', formatChecks(controlResults, { root, full: true }));
    if (taskResults.length) {
      out.push('', formatChecks(taskResults, { root: gateExecutionRoot, full: false, mode: '候选验收树(R7/R9/R10/R11/R12 只在 controlRoot 跑)' }));
    }
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }

  // 2.5 验收执行门(H1):完成声明必须有可执行的绿灯背书;不绿 → 不改任何文件、不提交
  const acceptanceOptions = candidateAcceptanceRunner
    ? { commandRunner: candidateAcceptanceRunner }
    : {};
  const acc = await acceptanceGate(
    root,
    doneTask || null,
    cfg,
    gateExecutionRoot,
    acceptanceOptions,
  );
  // done_tasks[]:每个额外任务也要各自通过它自己的「验收:」行——不能借主任务的测试蒙混。
  for (const t of extraTasks) {
    const extraAcc = await acceptanceGate(root, t, cfg, gateExecutionRoot, {
      ...acceptanceOptions,
      runProjectTest: false,
      requireExecution: true,
    });
    if (extraAcc.fails.length) {
      out.push('## 验收执行门:未通过 — 未提交', '',
        `完成声明 \`${t}\` 缺少可执行验收的绿灯背书。按出场协议:**未更新任何文件,未提交**。`, '',
        '失败明细:', '');
      for (const f of extraAcc.fails) out.push(`- ${f.split('\n').join('\n  ')}`);
      out.push('', '修复:处理上述失败明细后,重跑 relay_session_end。');
      await writeFailureMark(root, 'ACCEPTANCE', { task: t, scope: 'acceptance' });
      return {
        content: [{ type: 'text', text: out.join('\n') }],
        isError: true,
        details: {
          collabFinalizeErrorCode: (
            collabFinalizeActive
              ? extraAcc.code
              : (extraAcc.fails.join('\n').match(/\[relay-code:([a-z0-9_]+)\]/) || [])[1]
          ) || null,
        },
      };
    }
    acc.fails.push(...extraAcc.fails);
    acc.lines.push(...extraAcc.lines.map((l) => `[${t}] ${l}`));
    acc.notes.push(...extraAcc.notes.map((n) => `[${t}] ${n}`));
    acc.executed += extraAcc.executed;
    if (acc.code == null && extraAcc.code != null) acc.code = extraAcc.code;
  }
  if (acc.fails.length) {
    out.push('## 验收执行门:未通过 — 未提交', '',
      `完成声明 \`${doneTask || '(本次会话)'}\` 缺少可执行验收的绿灯背书。按出场协议:**未更新任何文件,未提交**。`, '',
      '失败明细:', '');
    for (const f of acc.fails) out.push(`- ${f.split('\n').join('\n  ')}`);
    out.push('', '修复:处理上述失败明细后,重跑 relay_session_end。');
    if (acc.lines.length) out.push('', '已通过的验收:', ...acc.lines);
    // P3-1:验收失败也记签名(ACCEPTANCE),连续两次同样失败同样提示
    const prevAccMark = await readFailureMark(root);
    if (prevAccMark && prevAccMark.signature === 'ACCEPTANCE') {
      out.push('', '⚠ 与上次失败签名相同(ACCEPTANCE):第一次是修复无效,不要再用同一前提——先重述失败根因或升级人类。');
    }
    await writeFailureMark(root, 'ACCEPTANCE', { task: doneTask || null, scope: 'acceptance' });
    return {
      content: [{ type: 'text', text: out.join('\n') }],
      isError: true,
      details: {
        collabFinalizeErrorCode: (
          collabFinalizeActive
            ? acc.code
            : (acc.fails.join('\n').match(/\[relay-code:([a-z0-9_]+)\]/) || [])[1]
        ) || null,
      },
    };
  }
  const redLights = await redLightCheck(
    root,
    next,
    cfg,
    gateExecutionRoot,
    acceptanceOptions,
  );
  // {{evidence}} 的数据源:此刻 verify 与验收均已通过(否则已提前返回),它们就是提交信息的证据
  const evidenceLine = evidenceSummary(controlResults, taskResults, acc);

  // 2.6 仓库级写锁(H-C):TASKS/LOG 的读改写从此处到提交完成必须独占——
  // 两个会话并发出场时,败者的更新曾基于旧快照覆写胜者(实测丢更新)。持锁期间心跳(util 锁协议)
  // 让长临界区不再被 120s stale 规则误判;关键写点前用 fencing 复核锁仍属于本会话。
  let exitLock;
  try {
    exitLock = await acquireRepoLock(root, `session-end:${model}`);
  } catch (e) {
    out.push('## 并发出场:被拒 — 未提交', '',
      `获取仓库写锁失败(可能是 .relay 目录/锁路径异常):${e?.message || String(e)}`, '',
      '修复:确认 .relay 是仓库内普通目录、锁文件不是符号链接后重试。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (!exitLock.ok) {
    out.push('## 并发出场:被拒 — 未提交', '',
      `另一会话(**${exitLock.holder}**)正在本仓库出场/认领(锁已持有约 ${Math.round(exitLock.ageMs / 1000)}s)。`, '',
      '修复:等待对方出场完成后重跑 relay_session_end;若确认对方已崩溃,锁超过 2 分钟会自动可接管。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }

  const sessionAdmissionStore = new CollabStore({ controlRoot: root });
  const withSessionStoreAdmission = (callback) =>
    sessionAdmissionStore.withSessionEndAdmission({
      controlRoot: root,
      lock: exitLock,
    }, callback);

  try {
    return await withSessionStoreAdmission(async () => {
  const fenceAtStart = await exitLock.check();
  if (!fenceAtStart.held) {
    out.push('## 并发出场:被拒 — 未提交', '', `仓库写锁在出场前被接管(${fenceAtStart.warning || '锁已不属于当前会话'}),未做任何写入;请重试。`);
    await exitLock.release();
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  if (collabFinalizeActive && typeof collabFinalize.onAcceptance === 'function') {
    try {
      await withSessionStoreAdmission(() => collabFinalize.onAcceptance({
        candidateId: collabFinalize.candidateId,
        treeSha: collabFinalize.treeSha || null,
        acceptanceRoot: gateExecutionRoot,
        sourceRoot: collabFinalize.sourceRoot,
        sourceHead: collabFinalize.sourceHead,
        sourceTree: collabFinalize.sourceTree,
        executed: acc.executed,
        acceptanceDigest: sha256Hex(JSON.stringify({
          acceptance: {
            executed: acc.executed,
            lines: acc.lines,
            notes: acc.notes,
          },
          controlChecks: controlResults.map((item) => ({
            id: item.id,
            result: item.result,
          })),
          taskChecks: taskResults.map((item) => ({
            id: item.id,
            result: item.result,
          })),
        })),
        acceptedAt: nowIso(),
      }));
    } catch (error) {
      out.push('## 协作验收落账失败 — 未提交', '',
        `候选验收通过,但持久化验收证据失败:${flattenText(error?.message || String(error)).slice(0, 500)}`, '',
        '本次未更新 TASKS/LOG、未提交、未释放认领。修复存储后重跑同一 finalizeId。');
      return {
        content: [{ type: 'text', text: out.join('\n') }],
        isError: true,
        details: {
          collabFinalizeErrorCode: error?.code === 'candidate_changed'
            ? 'candidate_changed'
            : null,
        },
      };
    }
  }
  if (collabFinalizeActive && typeof collabFinalize.preflight === 'function') {
    try {
      await withSessionStoreAdmission(() => collabFinalize.preflight());
    } catch (error) {
      out.push('## 协作候选校验失败 — 未提交', '',
        `获得仓库写锁后复核失败:${flattenText(error?.message || String(error)).slice(0, 500)}`, '',
        '本次未执行验收、未更新 TASKS/LOG、未提交、未释放认领。');
      await exitLock.release();
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  for (const guardedTask of collabGuardTasks) {
    if (collabFinalizeActive && guardedTask === (collabFinalize.task || '')) continue;
    const operation = doneTaskIds.length
      ? (doneTaskIds.length > 1 ? 'batch_session_end' : 'session_end')
      : 'maintenance';
    const collabGuardLocked = await checkLegacyWriter({
      controlRoot: root,
      task: guardedTask,
      operation,
    });
    if (!collabGuardLocked.allowed) {
      out.push('## 协作绑定在仓库锁内阻止 legacy 出场 — 未提交', '',
        collabGuardLocked.message,
        '',
        `- runId: ${collabGuardLocked.runId || '(未知)'}`,
        `- operation: ${operation}`,
        '',
        '本次未更新 TASKS/LOG、未提交、未释放认领锁。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  // 锁内二次校验:done_tasks[] 的每一项都必须仍由当前 model 持有。
  for (const t of allDoneTasks) {
    const ownershipError = await completionOwnershipError(root, t, model);
    if (ownershipError) {
      out.push('## 完成权限校验失败 — 未提交', '', ownershipError);
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  const tasksRawBefore = await readFileSafe(join(root, 'TASKS.md'), null, { onlyMissing: true });
  const logRawBefore = await readFileSafe(join(root, 'LOG.md'), null, { onlyMissing: true });
  const unsafeContent = secretGateBlock('TASKS.md', tasksRawBefore) || secretGateBlock('LOG.md', logRawBefore);
  if (unsafeContent) {
    out.push(unsafeContent);
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // 受保护路径检测:代码改动只从 executionRoot 读取。
  const isRepo = await isGitRepoAsync(executionRoot);
  let statusPaths = [];
  if (isRepo) {
    const status = await gitStatusPaths(executionRoot);
    if (!status.ok) {
      out.push('## 无法检查待提交路径', '', '修复:恢复 Git 工作区状态后重跑出场。未写入协议文件,认领锁保留。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
    statusPaths = status.paths;
  }
  if (collabFinalizeActive && typeof collabFinalize.precommitCheck === 'function') {
    try {
      await withSessionStoreAdmission(() => collabFinalize.precommitCheck());
    } catch (error) {
      out.push('## 协作候选校验失败 — 未提交', '',
        `正式提交前复核失败:${flattenText(error?.message || String(error)).slice(0, 500)}`, '',
        '本次未更新 TASKS/LOG、未提交、未释放认领。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
  }
  const commitStatusPaths = collabResultOnly
    ? statusPaths.filter((entry) => entry === 'LOG.md')
    : statusPaths;
  let candidateDiffPaths = [];
  if (
    collabFinalizeActive
    && collabFinalize.mode === 'worktree'
    && GIT_OBJECT_ID_RE.test(String(collabFinalize.treeSha || ''))
    && GIT_OBJECT_ID_RE.test(String(collabFinalize.expectedHead || ''))
  ) {
    const diff = await gitRun(
      executionRoot,
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-only',
      collabFinalize.expectedHead,
      collabFinalize.treeSha,
    );
    if (!diff.ok) {
      out.push('## 协作候选校验失败 — 未提交', '',
        `无法列出冻结候选相对基线改动的路径:${(diff.stderr || diff.stdout || 'git diff 失败').slice(0, 500)}`, '',
        '本次未更新 TASKS/LOG、未提交、未释放认领。');
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
    candidateDiffPaths = diff.stdout.split('\n').map((item) => item.trim()).filter(Boolean);
  }
  const reviewedPaths = [...new Set([...commitStatusPaths, ...candidateDiffPaths])];
  const protectedHits = findProtectedChanges(reviewedPaths, cfg.protectedPaths);
  const sensitiveHits = findSensitivePaths(reviewedPaths);

  // controlRoot 只允许提交协议路径;其他路径保留在工作区。
  let controlExtras = [];
  let controlStatusError = '';
  if (isRepo && root !== executionRoot) {
    const status = await gitStatusPaths(root);
    if (status.ok) controlExtras = status.paths.filter((p) => !PROTOCOL_FILES.has(p));
    else controlStatusError = status.stderr || '未知原因';
  }

  // fencing:代码提交/TASKS 写入前复核仓库锁仍属于本会话;被接管时立即停手(宁可不提交,
  // 也不能让两套出场流程同时改协议面)。此检查在 managed 代码提交之前与 TASKS 写入之前各做一次。
  const fenceBeforeCommit = await exitLock.check();
  if (!fenceBeforeCommit.held) {
    out.push('## 并发出场:被拒 — 未提交', '', `仓库写锁在出场期间被接管(${fenceBeforeCommit.warning || '锁已不属于当前会话'}),未做任何写入;请重试。`);
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }

  // managed 出场:先落 executionRoot 代码提交,再落 controlRoot 控制面提交(双提交);
  // 任何一步失败都不得盖完成章,也不得释放认领锁。
  let managedCommit = null;
  let controlCommit = null;
  let controlCommitSkipped = '';
  let managedEvidence = [];
  if (managed) {
    const record = roots.record || null;
    const branch = record?.branch || '';
    const managedHead = doneTask ? `${doneTask} 完成 · ` : '';
    const managedTpl = (cfg && cfg.commitMessageTemplate) || DEFAULT_COMMIT_TEMPLATE;
    const managedMessage = commitMessageWithCollabMarker(
      renderCommitMessage(managedTpl, {
        task: managedHead,
        taskId: doneTask,
        summary: summary.split('\n')[0].trim(),
        evidence: evidenceLine,
      }, { maxLen: managedTpl.includes('{{evidence}}') ? 240 : 80 }),
      collabFinalizeActive ? collabFinalize : null,
    );
    const rejectCommit = (reason) => {
      out.push('## 代码提交失败 — 未更新 TASKS/LOG', '', reason, '',
        `controlRoot 的 ${doneTask || '(本次会话)'} 保持原状态,认领锁保留。修复 executionRoot 后重跑出场。`);
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    };
    if (!isRepo) return rejectCommit('executionRoot 不是 Git 工作树,无法持久化任务代码。');
    if (controlStatusError) return rejectCommit(`无法读取 controlRoot 的 git status,不能安全做控制面提交:${controlStatusError}`);
    if (doneTask && (!record || !branch)) return rejectCommit(`executionRoot 的任务目录与 ${doneTask} 的注册记录不匹配。`);
    // roots.record 是按 executionRoot 路径反查的;必须显式核对 doneTask 否则会在 T003 的
    // executionRoot 里把 T004 标完成(跨任务串改,成对证据会记到错误任务上)。
    if (doneTask && record && record.task !== doneTask) {
      return rejectCommit(`executionRoot 登记的是 ${record.task},与 done_task=${doneTask} 不一致:受管任务必须在本人的 executionRoot 出场。`);
    }
    if (doneTask && record && record.branch !== `relay/${doneTask}`) {
      return rejectCommit(`受管记录分支 ${record.branch || '(空)'} 与任务 ${doneTask} 不匹配;期望 relay/${doneTask}。请修复注册表后重试。`);
    }
    // baseSha 是「任务分支是否有新提交」的唯一基准;记录缺失时不能靠 HEAD 自证完成(fail-closed)。
    if (doneTask && !record.baseSha) {
      return rejectCommit(`受管记录缺少 baseSha,无法校验任务分支相对基点是否有新提交(注册表可能被手工篡改或来自旧版本);`
        + '请在 controlRoot 修复注册表或重新 claim 后再出场。');
    }
    if (doneTask && record) {
      const baseError = await managedRecordBaseError(root, executionRoot, record);
      if (baseError) return rejectCommit(`受管记录的 baseSha 无法独立验证:${baseError}`);
    }
    const actualBranch = await gitRun(executionRoot, 'branch', '--show-current');
    if (doneTask) {
      if (!actualBranch.ok || actualBranch.stdout.trim() !== branch) {
        return rejectCommit(`executionRoot 的任务分支与 ${doneTask} 不匹配:预期 ${branch},实际 ${actualBranch.stdout.trim() || '(未知)'}。`);
      }
    } else if (!actualBranch.ok || !actualBranch.stdout.trim()) {
      return rejectCommit('executionRoot 处于 detached HEAD,无法提交代码;请先切到任务分支再出场。');
    }
    const committedProtocolDrift = await gitRun(
      executionRoot, 'rev-list', `${record.baseSha}..HEAD`, '--', ...PROTOCOL_FILES,
    );
    if (!committedProtocolDrift.ok) {
      return rejectCommit(`无法检查任务分支历史中的协议文件漂移:${committedProtocolDrift.stderr || committedProtocolDrift.stdout || 'git rev-list 失败'}`);
    }
    const committedProtocolCommits = committedProtocolDrift.stdout.split('\n').filter(Boolean);
    if (committedProtocolCommits.length) {
      return rejectCommit(`任务分支 ${record.baseSha.slice(0, 12)}..HEAD 的历史提交触碰 TASKS.md/LOG.md(${committedProtocolCommits.map((s) => s.slice(0, 12)).join(', ')}):`
        + 'TASKS.md/LOG.md 只能由 relay 写 controlRoot。请从任务分支历史重写/回退这些改动后重跑。');
    }
    // 协议文件只能由 relay 写 controlRoot;任务树里出现 TASKS/LOG 改动必须拒绝,
    // 否则会把「控制面副本」混进代码提交,造成双根状态分叉。
    const protocolInTaskTree = reviewedPaths.filter((p) => PROTOCOL_FILES.has(p));
    if (protocolInTaskTree.length) {
      return rejectCommit(`executionRoot 出现协议文件改动(${protocolInTaskTree.join(', ')}):`
        + 'TASKS.md/LOG.md 只能由 relay 写 controlRoot。请在任务树还原这两个文件后重跑。');
    }
    const conf = await gitRun(executionRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U');
    if (conf.ok && conf.stdout.trim()) return rejectCommit(`存在未解决冲突:${conf.stdout.trim().split('\n').join(', ')}`);
    if (protectedHits.length || sensitiveHits.length) {
      return rejectCommit(`受保护或敏感路径需人工提交:${[...protectedHits, ...sensitiveHits].map((h) => h.path).join(', ')}`);
    }
    if (statusPaths.length && cfg.autoCommit === false) {
      return rejectCommit('manifest.autoCommit=false,且 executionRoot 尚有未提交代码;请人工提交后重跑。');
    }
    const frozenTree = collabFinalizeActive
      && collabFinalize.mode === 'worktree'
      && GIT_OBJECT_ID_RE.test(String(collabFinalize.treeSha || ''))
      ? collabFinalize.treeSha
      : null;
    let collabCodeSha = null;
    if (frozenTree) {
      const currentHead = await gitRun(executionRoot, 'rev-parse', 'HEAD');
      const currentTree = await gitRun(executionRoot, 'rev-parse', `${frozenTree}^{tree}`);
      if (!currentHead.ok || !currentTree.ok) {
        return rejectCommit('无法读取冻结候选或任务分支树。');
      }
      const currentHeadSha = currentHead.stdout.trim();
      let existingMarkerCommit = '';
      for (const commit of await findCollabMarkerCommits(
        executionRoot,
        collabFinalize.marker,
      )) {
        const tree = await gitRun(executionRoot, 'rev-parse', `${commit}^{tree}`);
        const inBranch = await gitRun(
          executionRoot,
          'merge-base',
          '--is-ancestor',
          commit,
          currentHeadSha,
        );
        if (tree.ok && tree.stdout.trim() === frozenTree && inBranch.ok) {
          existingMarkerCommit = commit;
          break;
        }
      }
      if (existingMarkerCommit) {
        collabCodeSha = existingMarkerCommit;
      } else {
        if (currentHeadSha !== collabFinalize.expectedHead) {
          return rejectCommit(
            `任务分支头在发布前变化:预期 ${collabFinalize.expectedHead},实际 ${currentHeadSha}。`,
          );
        }
        const treeCommit = await gitRun(
          executionRoot,
          ...(await gitIdentityArgs(executionRoot)),
          'commit-tree',
          frozenTree,
          '-p',
          currentHeadSha,
          '-m',
          managedMessage,
        );
        if (!treeCommit.ok || !GIT_OBJECT_ID_RE.test(treeCommit.stdout.trim())) {
          return rejectCommit(
            `git commit-tree 失败:${treeCommit.stderr || treeCommit.stdout}`,
          );
        }
        const newCommit = treeCommit.stdout.trim();
        const updated = await gitRun(
          executionRoot,
          'update-ref',
          `refs/heads/${branch}`,
          newCommit,
          currentHeadSha,
        );
        if (!updated.ok) {
          return rejectCommit(
            `git update-ref 失败:${updated.stderr || updated.stdout}`,
          );
        }
        const materialized = await gitRun(
          executionRoot,
          'read-tree',
          '--reset',
          '-u',
          frozenTree,
        );
        if (!materialized.ok) {
          return rejectCommit(
            `冻结树已提交但工作树物化失败:${materialized.stderr || materialized.stdout}`,
          );
        }
        collabCodeSha = newCommit;
      }
    } else if (statusPaths.length) {
      const added = await gitRun(executionRoot, 'add', '-A');
      if (!added.ok) return rejectCommit(`git add 失败:${added.stderr || added.stdout}`);
      const committed = await gitRun(executionRoot, ...(await gitIdentityArgs(executionRoot)), 'commit', '-m', managedMessage);
      if (!committed.ok) return rejectCommit(`git commit 失败:${committed.stderr || committed.stdout}`);
    }
    const sha = await gitRun(executionRoot, 'rev-parse', 'HEAD');
    if (!sha.ok || !sha.stdout.trim()) return rejectCommit(`无法读取任务分支提交 SHA:${sha.stderr || sha.stdout}`);
    const codeSha = collabCodeSha || sha.stdout.trim();
    // 伪 SHA 闸:HEAD 仍等于 baseSha 且本次无任何改动 → 没有可验收的代码提交。
    if (doneTask && !statusPaths.length && record?.baseSha && codeSha === record.baseSha) {
      return rejectCommit(`伪 SHA:任务分支 HEAD 仍等于 baseSha(${codeSha.slice(0, 12)}),本次没有任何新提交或改动;`
        + '禁止把 base SHA 当作完成证据。请在 executionRoot 提交代码(或确认任务确实产生了已提交改动)后重跑。');
    }
    managedCommit = {
      branch: branch || actualBranch.stdout.trim(),
      sha: codeSha, message: managedMessage,
      hadChanges: codeSha !== (record?.baseSha || '') || statusPaths.length > 0,
      baseSha: record?.baseSha || '',
    };
  }

  // 3. 更新 TASKS.md
  const changes = [];
  // T002:对锁内读取的原文做内容 CAS,防外部写入者被覆盖。
  const tasksHashBefore = sha256Hex(tasksRawBefore == null ? '' : tasksRawBefore);
  let tLines = tasksRawBefore == null ? null : tasksRawBefore.replace(/\r\n/g, '\n').split('\n');
  if (tLines == null) { tLines = await baseTemplateLines('TASKS.md'); changes.push('TASKS.md 不存在,已按模板重建'); }
  const date = stamp().slice(0, 10);

  const markTaskDone = (taskId) => {
    const idx = findTaskIdx(tLines, taskId);
    if (idx < 0) {
      changes.push(`警告: TASKS.md 未找到任务行 ${taskId},未能标 [x](请核对任务号)`);
      return;
    }
    const p = parseTaskLine(tLines[idx]);
    if (p.status === 'x') {
      // 幂等(B5):重跑同一出场不重复盖戳
      changes.push(`${taskId} 已是完成态,跳过重复盖戳`);
      return;
    }
    const range = taskBlockRange(tLines, idx);
    // 完成戳不记 sha:单提交内"盖戳+提交"自指无解(amend 会再换 sha,记录值变悬挂对象)。
    // 考古路径:完成动作的提交消息含「T### 完成」,git log --grep 反查即得。
    const doneLines = [`- [x] ${p.id} ${p.title}  (${date})`];
    if (blocked) doneLines.push(`  阻塞: ${blocked}`);
    doneLines.push(...tLines.slice(idx + 1, range.end)); // 保留「验收:」等续行
    tLines.splice(idx, range.end - idx);
    insertIntoSection(tLines, '已完成', doneLines);
    changes.push(`TASKS.md: ${taskId} → \`[x]\` (${date}),挪入「已完成」区${blocked ? '〔附阻塞说明〕' : ''}`);
  };
  if (doneTaskIds.length) {
    // 主任务 + done_tasks[] 统一遍历:主任务缺席时额外任务也必须盖戳(不能只走 doneTask 分支)。
    for (const t of doneTaskIds) markTaskDone(t);
  } else if (blocked) {
    changes.push('警告: 提供了 blocked 但无 done_task,阻塞说明改写入 LOG(留给下一个)');
  }

  if (next) {
    // 「无待办…」只表达空队列,保存为维护注释,绝不生成新的可认领占位任务。
    if (isPlaceholderTask(next.title)) {
      const note = String(next.notes || next.title).trim();
      tLines.push('', `<!-- relay:maintenance-next: ${note} -->`);
      changes.push(`维护说明:${note}(未生成可认领占位任务)`);
    } else {
      // 幂等(B5):待办区已有同标题任务 → 不重复插入
      const dup = tLines.findIndex((l) => { const m = l.match(TASK_LINE_RE); return m && m[1] === ' ' && !isPlaceholderTask(m[3]) && m[3].trim() === String(next.title).trim(); });
      if (dup >= 0) {
        const existId = tLines[dup].match(TASK_LINE_RE)[2];
        changes.push(`待办区已存在同标题任务 ${existId}(跳过重复插入)`);
      } else {
        const id = nextTaskId(tLines);
        const nextLines = [`- [ ] ${id} ${String(next.title).trim()}`, `  验收: ${String(next.acceptance).trim()}`];
        if (next.notes && String(next.notes).trim()) nextLines.push(`  备注: ${String(next.notes).trim()}`);
        insertIntoSection(tLines, '待办', nextLines);
        changes.push(`TASKS.md: 待办区顶部插入 \`${id} ${String(next.title).trim()}\`(含验收行)`);
      }
    }
  }
  // fencing + 原子写:TASKS.md 是任务队列唯一事实源,tmp+rename 防半写截断,写前复核锁归属。
  const fenceBeforeTasks = await exitLock.check();
  if (!fenceBeforeTasks.held) {
    out.push('## 并发出场:被拒 — 未提交', '', `仓库写锁在出场期间被接管(${fenceBeforeTasks.warning || '锁已不属于当前会话'}),未更新 TASKS/LOG;请重试。`);
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  const tasksText = tidy(tLines);
  const tasksSecret = secretGateBlock('TASKS.md', tasksText);
  if (tasksSecret) {
    out.push(tasksSecret);
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // 4. 先读 LOG.md 原文(与 TASKS 一起做 CAS 预检;LOG 条目在下方构造)
  const logHashBefore = sha256Hex(logRawBefore == null ? '' : logRawBefore);
  let lLines = logRawBefore == null ? null : logRawBefore.replace(/\r\n/g, '\n').split('\n');
  if (lLines == null) { lLines = await baseTemplateLines('LOG.md'); changes.push('LOG.md 不存在,已按模板重建'); }
  // 测试专用(T002):模拟读完 TASKS/LOG 之后被外部写入者修改;仅当 RELAY_TEST_EXTERNAL_* 存在时生效。
  if (process.env.RELAY_TEST_EXTERNAL_TASKS_WRITE) {
    await fsWriteFile(join(root, 'TASKS.md'), process.env.RELAY_TEST_EXTERNAL_TASKS_WRITE, 'utf8');
  }
  if (process.env.RELAY_TEST_EXTERNAL_LOG_WRITE) {
    await fsWriteFile(join(root, 'LOG.md'), process.env.RELAY_TEST_EXTERNAL_LOG_WRITE, 'utf8');
  }
  // T002:写前对 TASKS/LOG 同时做内容 CAS 预检——任一文件在读取后被外部改过就整体拒绝,
  // 避免「TASKS 已写、LOG 冲突」的半写状态。
  const casCheck = async (name, expected) => {
    const cur = await readFileSafe(join(root, name), null);
    const actual = sha256Hex(cur == null ? '' : cur);
    return actual === expected ? null : { name, expected, actual };
  };
  const conflict = (await casCheck('TASKS.md', tasksHashBefore)) || (await casCheck('LOG.md', logHashBefore));
  if (conflict) {
    out.push('## 出场冲突:未提交 — TASKS/LOG 已被其他写入者修改', '',
      `${conflict.name} 在本次出场读取后被修改(内容 CAS 失败:期望 ${conflict.expected.slice(0, 12)}… 实际 ${conflict.actual.slice(0, 12)}…)。按 fail-closed **未写入任何文件、未提交**。`, '',
      '修复:重新运行 relay_session_end(会重读 TASKS/LOG 后重建本次更新);不要手工合并或覆盖对方改动。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // 5. 构造 LOG 条目:必须在写任何文件之前完成,且与 TASKS 一起过密钥闸——
  //    否则「TASKS 已写、LOG 被密钥闸拦」会留下半写状态(审计 P1:实测 TASKS 被改而 LOG 未写)。
  // 注意:未完成时的 task 字段不得包含「完成」子串,否则会干扰 R7/R9 的判定
  // 维护会话(onboard/开源化/引擎迁移等基础设施工作)不对应 TASKS 任务:
  // task=维护 且不计入 R7 发散窗口(否则探测类会话挂 task=无 会被误判为停滞)
  const maintenance = args.maintenance === true;
  const taskField = doneTask ? `${doneTask} 完成` : (maintenance ? '维护' : '无');
  const summaryFlat = summary.split('\n').map((s) => s.trim()).filter(Boolean).join('; ');
  // 事实底账(T013/R10):由引擎确定性派生并写入,模型不得手写/改写。
  // managed 用 baseSha..HEAD(任务分支);单根用工作区 vs HEAD;非 git 退化为 statusPaths 文件数。
  const factsEnabled = !!(cfg && cfg.facts && cfg.facts.enabled);
  const factLine = factsEnabled ? formatFactLine(await deriveFacts({
    executionRoot,
    managed,
    baseSha: (roots.record && roots.record.baseSha) || '',
    statusPaths,
    verifyResults: [...controlResults, ...taskResults],
    acceptance: acc,
    branch: managedCommit
      ? managedCommit.branch
      : (isRepo ? (await gitRun(executionRoot, 'branch', '--show-current')).stdout.trim() : ''),
    codeSha: managedCommit ? managedCommit.sha : '',
    startedAt,
  })) : null;
  // 多任务出场:为每个额外任务各写一条**独立**完成条目,标题行 task= 才能被 D8/R9 识别。
  // 条目正文完全相同(同一份摘要/事实/负结果),只有标题的任务号不同——这是「一次交付多任务」的
  // 唯一可机检表达方式,不引入新的证据类型。主任务条目保持与单任务出场逐字符一致。
  const entries = [];
  const buildEntry = (field, withWorktreeLine) => {
    const e = [
      `## ${stamp()} | model=${model} | task=${field}`,
      `- 摘要: ${summaryFlat}`,
      ...(factLine ? [factLine] : []),
    ];
    if (withWorktreeLine && managedCommit && doneTask) e.push(`- worktree: branch=${managedCommit.branch}; sha=${managedCommit.sha}; 已验收,未合并(是否合并由人工决定)`);
    for (const n of negatives) e.push(`- 负结果: ${n}`);
    if (next && next.notes && String(next.notes).trim()) e.push(`- 留给下一个: ${String(next.notes).trim()}`);
    if (blocked && !doneTask) e.push(`- 留给下一个: 当前受阻:${blocked}`);
    return e;
  };
  const fields = doneTaskIds.length
    ? doneTaskIds.map((t) => `${t} 完成`)
    : [taskField];
  fields.forEach((f, i) => entries.push(buildEntry(f, i === 0)));
  let titleIdx = lLines.findIndex((l) => /^# /.test(l));
  if (titleIdx < 0) { lLines.unshift('# 会话日志(最新在上)'); titleIdx = 0; }
  // 幂等(B5):同一会话重复出场(同 model + 同完成条目)不重复记日志;
  // 查重键扫全表——最新条目可能是其他会话的。多任务时逐个判断,只补缺的那些。
  // 幂等(B5)只在「任务已完成」时才用 (model, task) 查重——维护出场(task=维护/无)可以
  // 在同一仓库重复出现,不能因为同 model 就跳过记录。
  const existingEntries = parseLogEntries(lLines.join('\n'));
  const taskAlreadyDone = (field) => {
    if (!doneTaskIds.length) return false;
    const id = field.replace(/\s*完成$/, '');
    return doneTaskIds.includes(id) && existingEntries.some((x) => x.model === model && x.task === field);
  };
  const missingEntries = entries.filter((e) => {
    const field = e[0].replace(/^## .+? \| model=.+? \| task=/, '');
    return !taskAlreadyDone(field);
  });
  let logTextOut = null;
  if (missingEntries.length) {
    const payload = missingEntries.flatMap((e) => [...e, '']);
    if (lLines[titleIdx + 1] === '') lLines.splice(titleIdx + 2, 0, ...payload);
    else lLines.splice(titleIdx + 1, 0, '', ...payload);
    logTextOut = tidy(lLines);
    const logSecret = secretGateBlock('LOG.md', logTextOut);
    if (logSecret) {
      out.push(logSecret);
      return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
    }
    changes.push(`LOG.md: 顶部新增条目「${missingEntries.map((e) => e[0]).join('」「')}」`);
  } else {
    changes.push('LOG.md: 最新条目即本次出场(幂等跳过,不重复记录)');
  }
  // 两个文件都通过密钥闸 + CAS 预检后才落盘:先 TASKS,后 LOG。
  if (!collabResultOnly) {
    await writeProtocolFile(root, 'TASKS.md', tasksText, { token: exitLock.token, lockLabel: '仓库写锁', expectedHash: tasksHashBefore });
  }
  if (logTextOut != null) {
    await writeProtocolFile(root, 'LOG.md', logTextOut, { token: exitLock.token, lockLabel: '仓库写锁', expectedHash: logHashBefore });
  }
  // 崩溃点矩阵(测试钩子):两个协议文件已写、提交尚未发生 —— 验证重跑能补交且不重复记账
  if (process.env.RELAY_TEST_HOOKS === '1' && process.env.RELAY_CRASH_BEFORE_COMMIT === '1') process.exit(137);
  // 5/6. 提交分支:护栏 → 不提交;否则 add -A + commit;失败 → 降级
  // 提交消息携带「T### 完成」token:TASKS 完成行不记 sha(自指无解),考古靠 git log --grep。
  // 多任务出场时每个任务号都必须出现在消息里,否则额外任务的完成条目无法被 R10 反查到提交
  // (R10 用 `git log --grep "<task> 完成"` 定位;只写主任务号会让额外任务条目退化成 WARN)。
  const firstLine = summary.split('\n')[0].trim();
  const head = doneTaskIds.length ? `${doneTaskIds.map((t) => `${t} 完成`).join(' · ')} · ` : '';
  // P6 模板变量:{{task}} = 任务前缀(含「 · 」分隔符,单任务时与补丁前 head 逐字符一致),
  // {{taskId}} = 纯任务号(多任务时逗号分隔),{{summary}} = 摘要首行,
  // {{evidence}} = verify 三态计数 + 验收执行数(v1.7.0;只有显式使用时才放宽到 240 字符)。
  const tpl = (cfg && cfg.commitMessageTemplate) || DEFAULT_COMMIT_TEMPLATE;
  const tplVars = {
    task: head,
    taskId: doneTaskIds.length ? doneTaskIds.join(',') : doneTask,
    summary: firstLine,
    evidence: evidenceLine,
  };
  const commitMaxLen = tpl.includes('{{evidence}}') ? 240 : 80;
  const commitMsgWithMarker = commitMessageWithCollabMarker(
    renderCommitMessage(tpl, tplVars, { maxLen: commitMaxLen }),
    collabFinalizeActive ? collabFinalize : null,
  );
  const commitMsg = commitMsgWithMarker;
  const collabMarkerSuffix = collabFinalizeActive
    ? `\n\nRelay-Collab-Finalize: ${collabFinalize.marker}`
    : '';
  const commitMsgBase = collabMarkerSuffix
    ? commitMsg.slice(0, -collabMarkerSuffix.length)
    : commitMsg;
  // 人工建议命令串专用:码点安全截断 + POSIX 双引号内元字符转义(防 summary 自由文本注入);
  // 自动提交不走此串(gitRun 以 argv 传参,无 shell 解析)
  const commitMsgSh = renderCommitMessage(tpl, tplVars, { maxLen: commitMaxLen, codePointSafe: true })
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\`');
  let commitSection = null;
  let guardSection = null;
  let degradeReason = null;
  let commitError = null;
  let commitSha = managedCommit?.sha || '';

  // P6 冲突守卫优先于一切护栏:护栏章节附带的「git add -A && git commit」人工指令,
  //   在有未解决冲突时会把冲突态写进历史 —— 冲突必须先说、且只说冲突。
  let conflictGuard = null;
  if (!managedCommit && isRepo) {
    const conf = await gitRun(executionRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U');
    const conflicted = (conf.ok ? conf.stdout : '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (conflicted.length) {
      conflictGuard = [
        '## 护栏:存在未解决的合并冲突,未自动提交', '',
        'git 检出未合并路径(U = unmerged)。把冲突态自动提交会让历史不可复现,必须人工先解决:', '',
        ...conflicted.map((p) => `- \`${p}\``), '',
        '处理建议:人工解决冲突并 git add 对应路径后重新出场;或自行 git merge --abort / git rebase --abort 回退。', '',
        `TASKS.md / LOG.md 已照常更新。解决冲突后人工提交:`, '',
        '```sh',
        `git add -A && git commit -m "${commitMsgSh}"`,
        '```',
      ];
    }
  }

  if (managed) {
    // 双提交的第二步:controlRoot 只提交 TASKS.md / LOG.md(路径限定,绝不卷入其它改动),
    // 随后校验「成对证据」——任务分支代码提交 + 控制面提交 + LOG 记录 branch+sha。
    if (cfg && cfg.autoCommit === false) {
      controlCommitSkipped = 'manifest.autoCommit = false(控制面未提交)';
    } else {
      // TASKS 完成行不记 sha(自指无解),考古靠提交消息 token:自定义模板若不含任务号则补前缀
      const controlCommitMsg = commitMessageWithCollabMarker(
        doneTask && !commitMsgBase.includes(`${doneTask} 完成`)
          ? `${doneTask} 完成 · ${commitMsgBase}`.slice(0, 80)
          : commitMsgBase,
        collabFinalizeActive ? collabFinalize : null,
      );
      const markerCommits = collabFinalizeActive
        ? await findCollabControlMarkerCommits(
            root,
            collabFinalize.marker,
            ['TASKS.md', 'LOG.md'],
          )
        : [];
      if (markerCommits.length > 1) {
        out.push('## 控制面提交失败 — 未落完成状态', '',
          `同一协作 finalize 在 controlRoot 出现多个标记提交:${markerCommits.join(', ')}`, '',
          '本次未更新注册表状态、未释放认领锁。请人工核对后只保留一个精确完成提交。');
        return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
      }
      if (markerCommits.length === 1) {
        controlCommit = {
          sha: markerCommits[0],
          message: controlCommitMsg,
          committed: false,
          recovered: true,
        };
      } else {
        const added = await gitRun(root, 'add', '--', ...controlPlanePaths);
        if (!added.ok) {
          out.push('## 控制面提交失败 — 未落完成状态', '',
            `executionRoot 代码已提交(${managedCommit?.sha || '?'}),但 controlRoot 的 TASKS/LOG 暂存失败:${added.stderr || added.stdout}`, '',
            '本次未更新注册表完成状态、未释放认领锁;TASKS.md/LOG.md 已在工作区更新。修复后重跑 relay_session_end 补交(幂等)。');
          return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
        }
        const staged = await gitRun(root, 'diff', '--cached', '--name-only', '--', ...controlPlanePaths);
        const stagedNames = staged.ok ? staged.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
        if (stagedNames.length) {
          const cR = await gitRun(root, ...(await gitIdentityArgs(root)), 'commit', '-m', controlCommitMsg, '--', ...controlPlanePaths);
          if (!cR.ok) {
            out.push('## 控制面提交失败 — 未落完成状态', '',
              `git commit(TASKS.md/LOG.md)失败:${(cR.stderr || cR.stdout || '').split('\n').find(Boolean) || '未知原因'}`, '',
              'executionRoot 代码提交保留;controlRoot 协议面未提交、注册表未更新、认领锁保留。修复后重跑出场补交(幂等)。');
            return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
          }
          const shaR = await gitRun(root, 'rev-parse', 'HEAD');
          controlCommit = {
            sha: shaR.ok ? shaR.stdout.trim() : '',
            message: controlCommitMsg,
            committed: true,
          };
        } else {
          const recovered = await findControlCompletionCommit(root, executionRoot, doneTask, {
            branch: managedCommit?.branch || '',
            codeSha: managedCommit?.sha || '',
          });
          if (!recovered.sha) {
            out.push('## 控制面完成提交缺失 — 未落完成状态', '',
              `TASKS.md/LOG.md 没有待提交内容,但无法反查到 ${doneTask} 的有效完成提交:${recovered.error}`, '',
              '本次未更新注册表状态、未释放认领锁。修复控制面提交历史后重跑出场。');
            return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
          }
          controlCommit = {
            sha: recovered.sha,
            message: controlCommitMsg,
            committed: false,
            recovered: true,
          };
          if (managedCommit && recovered.codeSha && recovered.codeSha !== managedCommit.sha) {
            managedCommit = { ...managedCommit, sha: recovered.codeSha, recoveredHistorical: true };
          }
        }
      }
    }
    if (doneTask && !controlCommitSkipped) {
      const ev = await verifyDualEvidence({
        controlRoot: root, executionRoot, doneTask,
        codeSha: managedCommit?.sha, controlSha: controlCommit?.sha, branch: managedCommit?.branch,
        historical: controlCommit?.recovered === true,
      });
      if (ev.fails.length) {
        out.push('## 成对证据校验失败 — 未落完成状态', '',
          'managed 完成要求「任务分支代码提交 + controlRoot 控制面提交」成对存在:', '',
          ...ev.fails.map((f) => `- ${f}`), '',
          'TASKS.md/LOG.md 已在工作区更新但未更新注册表;修复后重跑 relay_session_end 补交。');
        return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
      }
      managedEvidence = ev.lines;
    }
    if (managedCommit) {
      commitSection = [
        `- 代码(executionRoot): \`${managedCommit.sha}\` ${managedCommit.message}${managedCommit.hadChanges ? '' : '(本次无新改动,复用既有提交)'}`
          + `${managedCommit.recoveredHistorical ? '(从控制面成对证据恢复历史完成 SHA;任务分支之后继续前进)' : ''}`,
        ...(controlCommit
          ? [`- 控制面(controlRoot): \`${controlCommit.sha}\` ${controlCommit.message}${controlCommit.committed ? '' : '(控制面已是最新,无新提交)'}`]
          : []),
        '- 任务分支已验收,未合并;是否合并由人工决定',
        ...managedEvidence,
      ];
      if (controlCommitSkipped) {
        commitSection.push(`- ⚠ ${controlCommitSkipped}:TASKS.md/LOG.md 已更新但未进入 git,完成记录不具持久性,请人工提交`);
      }
    }
  } else if (conflictGuard) {
    guardSection = conflictGuard;
    if (protectedHits.length || sensitiveHits.length) {
      guardSection.push('', `(另有 ${protectedHits.length} 个受保护路径改动、${sensitiveHits.length} 个疑似敏感文件在场,解决冲突后一并按护栏流程人工过目)`);
    }
  } else if (protectedHits.length || sensitiveHits.length) {
    const parts = ['## 护栏:需人类批准,未自动提交', ''];
    if (protectedHits.length) {
      parts.push(`本会话改动了受保护路径(内置:verify 脚本 / .relay/** / tests/** / *.test.* / *.spec.*${(cfg.protectedPaths || []).length ? `;另加 manifest.protectedPaths ${(cfg.protectedPaths || []).map((x) => `\`${x.pattern}\``).join(' ')}` : ''}):`,
        ...protectedHits.map((h) => `- \`${h.path}\`(命中规则: ${h.why})`), '');
    }
    if (sensitiveHits.length) {
      parts.push('工作区存在疑似密钥/敏感文件,拒绝将其卷入 git 历史(H3):',
        ...sensitiveHits.map((h) => `- \`${h.path}\`(命中规则: ${h.why})`),
        '',
        '处理建议:确认是否应入库——密钥应移入未跟踪位置并依赖 .gitignore;确属可提交的误报,人工提交即可。', '');
    }
    parts.push(`TASKS.md / LOG.md 已照常更新${doneTask ? '(认领锁保留,待人工批准提交后由下一会话接管或到期自动释放)' : ''}。需人类批准后手动提交:`,
      '',
      '```sh',
      `git add -A && git commit -m "${commitMsgSh}"`,
      '```');
    guardSection = parts;
  } else if (!isRepo) {
    degradeReason = '非 git 仓库';
  } else if (cfg && cfg.autoCommit === false) {
    degradeReason = 'manifest.autoCommit = false(只更新文件,不自动提交)';
  } else {
    const addR = collabResultOnly
      ? await gitRun(executionRoot, 'add', '--', 'LOG.md')
      : await gitRun(executionRoot, 'add', '-A');
    if (!addR.ok) {
      commitError = `git add 失败: ${(addR.stderr || addR.stdout || '').split('\n').find(Boolean) || '未知原因'}`;
    } else {
      // 幂等(审计 P2):重复出场或本次没有实际改动时没有可提交内容,这不是失败,不降级报错。
      const pendingR = collabResultOnly
        ? await gitRun(executionRoot, 'diff', '--cached', '--name-only', '-z', '--', 'LOG.md')
        : await gitRun(executionRoot, 'diff', '--cached', '--name-only', '-z');
      if (!pendingR.ok) {
        commitError = '无法读取 Git 暂存区';
      } else if (!pendingR.stdout) {
        if (collabResultOnly) {
          const markerCommits = await findCollabControlMarkerCommits(
            root,
            collabFinalize.marker,
            ['LOG.md'],
          );
          if (markerCommits.length === 1) {
            commitSha = markerCommits[0];
            commitSection = [
              `- \`${commitSha.slice(0, 7)}\` ${commitMsg}(复用已落盘的协作摘要提交)`,
            ];
          } else {
            commitError = markerCommits.length
              ? `协作摘要出现多个标记提交:${markerCommits.join(', ')}`
              : '协作摘要标记提交缺失';
          }
        } else {
          commitSection = ['- (无变更可提交:重复出场或本次未产生改动,幂等跳过)'];
        }
      } else {
      const cR = collabResultOnly
        ? await gitRun(
            executionRoot,
            ...(await gitIdentityArgs(executionRoot)),
            'commit',
            '-m',
            commitMsg,
            '--',
            'LOG.md',
          )
        : await gitRun(executionRoot, ...(await gitIdentityArgs(executionRoot)), 'commit', '-m', commitMsg);
      if (!cR.ok) {
        commitError = `git commit 失败: ${(cR.stderr || cR.stdout || '').split('\n').find(Boolean) || '未知原因'}`;
      } else {
        const shaR = await gitRun(executionRoot, 'rev-parse', 'HEAD');
        commitSha = shaR.ok ? shaR.stdout.trim() : '';
        commitSection = [`- \`${commitSha.slice(0, 7)}\` ${commitMsg}`];
        if (doneTask) commitSection.push(`- 完成提交可反查:\`git log --grep "${doneTask} 完成"\``);
        if (root !== executionRoot) {
          // 未登记的 linked worktree(维护出场):代码提交在任务分支,协议面写 controlRoot;
          // 再把 TASKS/LOG 作为独立控制面提交,避免把主工作树留成脏状态。
          const cAdd = await gitRun(root, 'add', '--', ...controlPlanePaths);
          const cStaged = cAdd.ok ? await gitRun(root, 'diff', '--cached', '--name-only', '--', ...controlPlanePaths) : null;
          const cNames = cStaged && cStaged.ok ? cStaged.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
          if (!cAdd.ok) {
            commitSection.push(`- ⚠ 控制面(controlRoot)未提交:git add 失败(${cAdd.stderr || cAdd.stdout})`);
          } else if (cNames.length) {
            const cR2 = await gitRun(root, ...(await gitIdentityArgs(root)), 'commit', '-m', commitMsg, '--', ...controlPlanePaths);
            if (!cR2.ok) {
              commitSection.push(`- ⚠ 控制面(controlRoot)未提交:git commit 失败(${(cR2.stderr || cR2.stdout || '').split('\n').find(Boolean) || '未知原因'})`);
            } else {
              const cs = await gitRun(root, 'rev-parse', '--short', 'HEAD');
              commitSection.push(`- 控制面(controlRoot): \`${cs.ok ? cs.stdout.trim() : ''}\` ${commitMsg}(仅 TASKS.md/LOG.md)`);
            }
          }
        }
      }
      }
    }
  }
  if (commitError) {
    out.push('## 提交失败 — 待补交', '', commitError, '',
      'TASKS.md/LOG.md 已写到工作区,认领锁保留。修复 Git 错误后用原 model 和任务号重跑 relay_session_end。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  }
  // 认领锁释放:提交成功或降级(非 git)即任务已落定;护栏/根错配路径保留锁(见 guardSection)。
  // 注册表完成状态只在「代码提交(+控制面提交)都成立」后落账,避免崩溃窗口留下完成假象。
  // 注:strict 根错配已移除「空 worktree 单根完成」路径,所以这里不再有 completedFrom=controlRoot 分支。
  const settled = !!(commitSection || degradeReason);
  let lockNote = '';
  const registryWarnings = [];
  if (process.env.RELAY_TEST_HOOKS === '1' && process.env.RELAY_CRASH_BEFORE_REGISTRY === '1') process.exit(137);
  if (doneTask) {
    if (managedCommit && settled) {
      try {
        await upsertWorktreeRecord(root, doneTask, {
          status: 'completed',
          commitSha: managedCommit.sha,
          controlSha: controlCommit?.sha || null,
          controlCommitted: !!controlCommit,
          lastUsedAt: nowIso(),
        }, {
          fencing: async () => {
            const verdict = await exitLock.check();
            return verdict.held ? { ok: true } : { ok: false, warning: verdict.warning };
          },
        });
      } catch (e) {
        out.push('## 注册表收尾失败 — 待补交', '',
          `代码 ${managedCommit.sha} 与控制面 ${controlCommit?.sha || '(手动提交)'} 的记录已写入,认领锁保留。`,
          `诊断:${flattenText(e?.message || '未知错误').slice(0, 240)}`, '',
          '修复:恢复注册表可写后用原 model 和任务号重跑 relay_session_end。');
        return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
      }
    }
  }
  if (
    collabFinalizeActive
    && settled
    && typeof collabFinalize.onPublishEvidence === 'function'
  ) {
    const codeSha = managedCommit?.sha || null;
    const codeTreeSha = codeSha
      ? (await gitRun(executionRoot, 'rev-parse', `${codeSha}^{tree}`)).stdout.trim() || null
      : null;
    const resultHead = collabResultOnly
      ? await gitRun(root, 'rev-parse', 'HEAD')
      : null;
    await withSessionStoreAdmission(() => collabFinalize.onPublishEvidence({
      runId: collabFinalize.runId,
      finalizeId: collabFinalize.finalizeId,
      candidateId: collabFinalize.candidateId,
      mode: collabFinalize.mode,
      task: doneTask || null,
      marker: collabFinalize.marker,
      authorizationDigest: collabFinalize.authorizationDigest,
      approvalDigest: collabFinalize.approvalDigest,
      scopeDigest: collabFinalize.scopeDigest,
      claimGeneration: collabFinalize.claimGeneration || null,
      codeSha,
      codeBranch: managedCommit?.branch || null,
      codeTreeSha,
      controlSha: collabResultOnly
        ? (commitSha || (resultHead?.ok ? resultHead.stdout.trim() : null))
        : (controlCommit?.sha || null),
      controlCommitted: collabResultOnly
        ? !!(resultHead?.ok && commitSection)
        : !!controlCommit,
      registryCompleted: collabResultOnly || !!(doneTask && managedCommit),
      acceptedAt: nowIso(),
    }));
  }
  if (doneTask) {
    const claimTokens = doneTaskIds.length ? doneTaskIds : [];
    const releasedNotes = [];
    for (const t of claimTokens) {
      const claimToken = await ownedClaimToken(root, t, model);
      const claimRelease = settled
        ? await releaseClaimLock(root, t, claimToken)
        : { ok: true, released: false, warning: '' };
      if (!claimRelease.ok && claimRelease.warning) registryWarnings.push(`[${t}] ${claimRelease.warning}`);
      if (claimRelease.released) releasedNotes.push(`\`.relay/claims/${t}.lock\``);
    }
    lockNote = releasedNotes.length
      ? `认领锁 ${releasedNotes.join(' / ')} 已释放`
      : (guardSection ? `认领锁保留(待人工批准提交)` : `认领锁不在场或不属于当前模型(无需释放)`);
  }

  // 7. 汇总输出
  const controlWarns = controlResults.filter((c) => c.result === 'WARN');
  out.push('## 绿闸:通过', '',
    `- controlRoot 全量 ${controlResults.length} 项 — ERROR 0${controlWarns.length ? ` · WARN ${controlWarns.length}(建议处理,不阻断)` : ' · 无 WARN'}`);
  if (taskResults.length) out.push(`- executionRoot 任务树 ${taskResults.length} 项(R1/R2/R3/R4/R8)— ERROR 0`);
  if (taskGateNote) out.push(`- 注:${taskGateNote}`);
  for (const w of controlWarns) out.push(`- WARN ${w.id}: ${w.detail}`);
  for (const w of taskResults.filter((c) => c.result === 'WARN')) out.push(`- WARN ${w.id}@executionRoot: ${w.detail}`);
  if (controlExtras.length) {
    out.push('', '## 注意:controlRoot 另有未提交改动(不属于本出场,未提交)', '',
      ...controlExtras.map((l) => `- \`${l}\``), '',
      '代码改动必须提交在 executionRoot;上述改动留在 controlRoot,请人工处理(不要把它们算作本次出场提交)。');
  }
  if (registryScanNote) out.push('', '## 注意:注册表不可用但无受管痕迹', `- ${registryScanNote}`);
  if (registryWarnings.length) out.push('', '## 注册表/锁告警', ...registryWarnings.map((w) => `- ⚠ ${w}`));
  if (acc.lines.length || acc.notes.length) {
    out.push('', '## 验收执行门(实际执行)', ...acc.lines.map((l) => `- ${l.replace(/^- /, '')}`));
    for (const n of acc.notes) out.push(`- 注: ${n}`);
  }
  if (redLights.length) out.push('', '## 红灯核验(下一棒)', ...redLights);
  out.push('', '## 文件更新', ...changes.map((c) => `- ${c}`), ...(lockNote ? [`- ${lockNote}`] : []));
  if (commitSection) {
    out.push('', '## 提交', ...commitSection);
  } else if (guardSection) {
    out.push('', ...guardSection);
  } else {
    out.push('', '## 提交:跳过(降级,不置错)', '',
      `- 原因: ${degradeReason}`,
      '- 文件已全部更新;可稍后手动提交:',
      '',
      '```sh',
      `git add -A && git commit -m "${commitMsgSh}"`,
      '```');
  }
  out.push('', '## 下一棒');
  if (next) {
    const acc = String(next.acceptance).trim();
    if (isPlaceholderTask(next.title)) {
      out.push('- 维护说明:当前无待办;已保存为注释,未生成可认领占位任务。请与人类定义真实任务(含验收行)。');
    } else if (acc.startsWith('test:')) {
      out.push(
        `- 下一任务(已入待办区):${nextTaskIdFromLines(tLines)} ${String(next.title).trim()} — 红灯协议,验收 \`${acc}\``,
        `  - 若该失败测试已存在:接力者以把它变绿为目标;`,
        `  - 若不存在:接班者第一件事是编写该失败测试(先红后绿),再实现至变绿。`);
    } else {
      out.push(`- 下一任务(已入待办区):${nextTaskIdFromLines(tLines)} ${String(next.title).trim()} — 验收: \`${acc}\``);
    }
  } else {
    out.push('- 未指定 next:下一棒 relay_session_start 后从 TASKS 待办区取任务;若待办区为空,先与人类定义新任务再动代码。');
  }
  // 成功路径显式释放仓库锁:失败(token 不匹配 = 已被接管 / 释放 IO 错误)必须在输出里告警,
  // 不能像旧实现那样静默返回 false 让调用方以为锁已释放。
  const exitRelease = await exitLock.release();
  if (!exitRelease.ok && exitRelease.warning) {
    out.push('', '## 锁释放告警', `- ⚠ ${exitRelease.warning}(本会话写入已完成;若锁已被接管,请检查是否有并发出场)`);
  }
  out.push('', `- 出场时间: ${stamp()}(ISO ${nowIso()})`);
  await clearFailureMark(root); // 出场成功:清掉失败签名,下一次失败重新计数
  const success = { content: [{ type: 'text', text: out.join('\n') }], isError: false };
  if (collabFinalizeActive) {
    const codeSha = managedCommit?.sha || null;
    const codeTreeSha = codeSha
      ? (await gitRun(executionRoot, 'rev-parse', `${codeSha}^{tree}`)).stdout.trim() || null
      : null;
    const resultHead = collabResultOnly
      ? await gitRun(root, 'rev-parse', 'HEAD')
      : null;
    success.details = {
      collabFinalize: {
        runId: collabFinalize.runId,
        finalizeId: collabFinalize.finalizeId,
        candidateId: collabFinalize.candidateId,
        mode: collabFinalize.mode,
        task: doneTask || null,
        marker: collabFinalize.marker,
        authorizationDigest: collabFinalize.authorizationDigest,
        approvalDigest: collabFinalize.approvalDigest,
        scopeDigest: collabFinalize.scopeDigest,
        claimGeneration: collabFinalize.claimGeneration || null,
        codeSha,
        codeBranch: managedCommit?.branch || null,
        codeTreeSha,
        controlSha: collabResultOnly
          ? (commitSha || (resultHead?.ok ? resultHead.stdout.trim() : null))
          : (controlCommit?.sha || null),
        controlCommitted: collabResultOnly
          ? !!(resultHead?.ok && commitSection)
          : !!controlCommit,
        registryCompleted: !!(doneTask && managedCommit && settled),
        acceptedAt: nowIso(),
      },
    };
  }
  return success;
    });
  } catch (e) {
    // 临界区异常不得把 JS 栈/绝对路径泄给调用方;finally 仍释放锁,原模型可幂等重跑补交。
    out.push('## 出场异常 — 未完成提交', '',
      '会话引擎在写出场临界区时发生异常。可能已写入部分协议文件,但不会向调用方泄露堆栈或绝对路径。', '',
      `诊断:${flattenText(e?.message || '未知错误').slice(0, 240)}`, '',
      '修复:检查 TASKS.md/LOG.md 与工作区状态后,使用相同 model 和 done_task 重跑 relay_session_end;引擎会按完成条目查重并补交。若同一错误复现,请先修复根因再重试。');
    return { content: [{ type: 'text', text: out.join('\n') }], isError: true };
  } finally {
    const fallbackRelease = await exitLock.release();
    if (!fallbackRelease.ok && fallbackRelease.warning && !fallbackRelease.released) {
      // 早期 return 分支的告警无处可写:至少留在服务端 stderr 便于排查,不吞掉。
      process.stderr.write(`[relay] session_end 仓库锁释放告警:${fallbackRelease.warning}\n`);
    }
  }
};

// 取刚插入的下一任务号(待办区顶部第一条 [ ] 行)
const nextTaskIdFromLines = (lines) => {
  for (const l of lines) {
    const m = l.match(TASK_LINE_RE);
    if (m && m[1] === ' ' && !isPlaceholderTask(m[3])) return m[2];
  }
  return '(见 TASKS.md 待办区)';
};


export const relaySessionEnd = async (args = {}) => relaySessionEndInternal(args);
export const __formatRepeatedExitStatusPathsForTest = formatRepeatedExitStatusPaths;

registerCollabSessionBridge({
  claim: (args, internal = {}) => relayClaimInternal(args, {
    ...internal,
    capability: COLLAB_INTERNAL.CLAIM_TAKEOVER,
  }),
  sessionEnd: (args, internal = {}) => relaySessionEndInternal(args, {
    ...internal,
    capability: COLLAB_INTERNAL.FINALIZE,
  }),
});
