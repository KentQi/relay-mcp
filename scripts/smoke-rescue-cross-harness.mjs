#!/usr/bin/env node
// T083 验收:跨 harness 中断实验室 —— 可重跑的 A/B 场景矩阵。
//
// 实验室边界(全部离线、确定性、无真实账户/网络):
//   - 只用合成 harness-a / harness-b / eighth-harness 夹具;产品名只出现在 Step 5-2
//     的真实环境探测表里(标签),核心与场景逻辑不按产品名分支。
//   - 所有时间戳由复制夹具时的 <<NOW>> 替换为当前时间,外加 manifest.rescue.maxAgeDays=365;
//     不依赖墙钟窗口老化(见 T082 时间炸弹修复)。
//   - 临时目录 + 结束时清理;不扫描 home;不发起网络请求。
//
// 覆盖(brief Steps 1–5b):
//   1) 正常完成:scan 不列为可抢救,capture 拒绝;
//   2) 自行恢复:历史 429 后成功工具结果 + end_turn → complete,不误判 quota;
//   3) 进程被杀:receipt-only 编号 + 未提交改动 + 429;B fresh 接手引用编号、
//      看到快照 diff、保留修改并写完成标记;
//   4) worktree cleanup:checkpoint 后 B 可继续;未 checkpoint 且现场消失时 capture 明确失败;
//   5) 同 harness/跨 harness/原代理恢复/副作用一次矩阵;
//   5b) 真实 harness 只读探测:记录版本/入口/代表卡 hash/接手命令,结果一律“待验证”,
//       绝不用合成夹具冒充真实通过。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { relayRescue } from '../src/engines/rescue.mjs';
import { jsonlMessageProfile, parseWithFieldMap } from '../src/engines/rescue-profiles.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');
const FIXTURES = path.join(REPO, 'scripts', 'fixtures', 'rescue');
const RECEIPT_MARKER = 'ONLY-IN-RECEIPT-42';
const RECEIPT_B_MARKER = 'ONLY-IN-RECEIPT-B-7';
const PROOF_PATH = 'src/receipt-proof.txt';
const PROOF_CONTENT = 'proof from dead agent';
const ACCEPTANCE = 'test:scripts/lab-acceptance.mjs';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ` — ${String(extra).slice(0, 700)}` : ''}`); }
};
const tmpDirs = [];
const mkTmp = (tag) => {
  // macOS 的 tmpdir 是 /var → /private/var 符号链接;先用 realpath 归一,
  // 否则「现场已消失」时 realpath 回退到 /var 前缀,会与控制根的 /private/var 前缀
  // 不一致,导致归属判定把候选静默跳过(而不是走到「工作目录不存在」的明确失败)。
  let base = tmpdir();
  try { base = realpathSync(base); } catch { /* 保留原值 */ }
  const d = mkdtempSync(path.join(base, `relay-rescue-cross-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const cli = (root, tool, args = {}) => spawnSync(
  process.execPath,
  [CLI, tool, '--root', root, '--json', JSON.stringify(args)],
  { encoding: 'utf8', timeout: 120000 },
);
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60000 });
const gitOut = (cwd, ...args) => (git(cwd, ...args).stdout || '').trim();
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const read = (p) => readFileSync(p, 'utf8');
const writeJson = (p, v) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const readJson = (p) => JSON.parse(read(p));
const readJsonIfExists = (p) => {
  try { return JSON.parse(read(p)); } catch { return null; }
};

// 夹具复制:只替换显式 <<KEY>> 占位符;复制后把 mtime 设为当前时间,保证窗口判定与墙钟无关。
const copyFixture = (name, destRoot, vars) => {
  const src = path.join(FIXTURES, name);
  const now = new Date();
  const walk = (rel) => {
    const from = path.join(src, rel);
    const to = path.join(destRoot, rel);
    if (statSync(from).isDirectory()) {
      mkdirSync(to, { recursive: true });
      for (const e of readdirSync(from)) walk(path.join(rel, e));
      return;
    }
    let text = read(from);
    for (const [k, v] of Object.entries(vars)) text = text.split(`<<${k}>>`).join(v);
    writeFileSync(to, text);
    try { utimesSync(to, now, now); } catch { /* 仅影响窗口判定,失败时仍可用宽窗口 */ }
  };
  walk('');
};

const rescueRootOf = (controlRoot) => path.join(controlRoot, '.relay', 'rescue');
const rescueIds = (controlRoot) => (
  existsSync(rescueRootOf(controlRoot))
    ? readdirSync(rescueRootOf(controlRoot)).filter((n) => !n.startsWith('.')).sort()
    : []
);
const cardDir = (root, id) => path.join(rescueRootOf(root), id);
const readCard = (root, id) => readJsonIfExists(path.join(cardDir(root, id), 'card.json'));
const readState = (root, id) => readJsonIfExists(path.join(cardDir(root, id), 'state.json'));
const readDispatch = (root, id) => readJsonIfExists(path.join(cardDir(root, id), 'dispatch.json'));

const freshRepo = (tag, name) => {
  const dir = mkTmp(tag);
  const r = cli(dir, 'relay_init', { name });
  if (r.status !== 0) throw new Error(`relay_init 失败:${out(r).slice(0, 800)}`);
  return dir;
};
const makeRepo = (tag, name) => {
  const dir = freshRepo(tag, name);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'base.txt'), 'base\n');
  writeFileSync(path.join(dir, 'scripts', 'lab-acceptance.mjs'), '// synthetic lab acceptance fixture\nprocess.exit(0);\n');
  const add = git(dir, 'add', '-A');
  if (add.status !== 0) throw new Error(`git add 失败:${add.stderr}`);
  const commit = git(dir, '-c', 'user.name=lab', '-c', 'user.email=lab@local', 'commit', '-qm', 'lab base work');
  if (commit.status !== 0) throw new Error(`git commit 失败:${commit.stderr}`);
  return dir;
};

// manifest.rescue 单一配置点:maxAgeDays=365 是宽窗口保险;时间戳本身已在复制时动态化。
const setRescue = (root, { sources = [], profiles: profileSpecs = null, receivers = null } = {}) => {
  const p = path.join(root, '.relay', 'manifest.json');
  const mf = JSON.parse(read(p));
  mf.rescue = { ...(mf.rescue || {}), sources, maxAgeDays: 365 };
  if (profileSpecs) mf.rescue.profiles = profileSpecs;
  if (receivers) mf.rescue.receivers = receivers;
  mf.acceptance = { ...(mf.acceptance || {}), commands: ['node scripts/lab-acceptance.mjs'] };
  writeFileSync(p, `${JSON.stringify(mf, null, 2)}\n`);
};

const section = (text, name) => {
  const m = String(text).match(new RegExp(`## ${name}[^\\n]*\\n([\\s\\S]*?)(?=\\n## |$)`));
  return m ? m[1] : '';
};

const engine = async (args) => {
  const r = await relayRescue(args);
  return { status: r.isError === true ? 1 : 0, text: (r.content || []).map((x) => x.text || '').join('\n') };
};

const waitDispatch = async (root, id, want, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readDispatch(root, id);
    if (last && (Array.isArray(want) ? want.includes(last.status) : last.status === want)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  return last;
};

// ---------------------------------------------------------------------------
// 合成 harness 描述符:字段映射而不是产品名分支。
// harness-a:记录字段 kind/human|ai,prompt 在 payload;工具块 tool_call/tool_response。
// harness-b:记录字段 role/human|agent,内容直接在 content;工具块 action/action_result。
// ---------------------------------------------------------------------------
const A_FIELD_MAP = {
  role: 'kind',
  roleMap: { human: 'user', ai: 'assistant' },
  contentPath: 'payload',
  textTypes: ['text'],
  toolUseTypes: ['tool_call'],
  toolResultTypes: ['tool_response'],
  stopReasonPath: 'meta.stop',
  apiErrorMarker: 'err',
  apiErrorStatusPath: 'err.status',
  apiErrorCodePath: 'err.code',
  apiErrorTextPath: 'err.message',
  timestampField: 'at',
  cwdField: 'cwd',
  sessionField: 'session',
  agentField: 'agent',
  branchField: 'branch',
};
const B_FIELD_MAP = {
  role: 'role',
  roleMap: { human: 'user', agent: 'assistant' },
  contentPath: 'content',
  textTypes: ['text'],
  toolUseTypes: ['action'],
  toolResultTypes: ['action_result'],
  stopReasonPath: 'finishReason',
  apiErrorMarker: 'err',
  apiErrorStatusPath: 'err.status',
  apiErrorCodePath: 'err.code',
  apiErrorTextPath: 'err.message',
  timestampField: 'at',
  cwdField: 'cwd',
  sessionField: 'session',
  agentField: 'agent',
  branchField: 'branch',
};

const makeJsonlProfile = (id, kind, fieldMap) => {
  const base = jsonlMessageProfile(id, id, { roots: () => [], agentFilePattern: /^agent-(.+)\.jsonl$/ });
  return {
    ...base,
    kind,
    version: '1.0.0',
    entrypoint: `${id}-cli`,
    capabilities: { discover: true, export: true, liveness: false },
    parse: (text) => parseWithFieldMap(text, fieldMap),
  };
};
const aProfile = makeJsonlProfile('harness-a', 'harness-a', A_FIELD_MAP);
const bProfile = makeJsonlProfile('harness-b', 'harness-b', B_FIELD_MAP);
// 探针版 A:模拟“原代理已恢复并继续运行”;只用于原代理恢复场景。
const aliveProfile = {
  ...aProfile,
  id: 'harness-a-alive',
  title: 'harness-a (original agent resumed)',
  capabilities: { discover: true, export: true, liveness: true },
  probeLiveness: async () => ({ state: 'alive', evidence: ['fixture: original agent resumed and is running'] }),
};
const profiles = [aProfile, bProfile, aliveProfile];

// 声明式 receiver(manifest.rescue.receivers)统一构造:argv 只引用卡片路径;副作用 worker 是夹具。
const receiverSpec = ({ id, harness, worker, label, completion, sideEffects, extraArgs = [], cwd = '' }) => ({
  id,
  harness,
  versions: ['1.0.0'],
  capabilities: { validateCard: true, buildInvocation: true, nativeResume: false },
  command: process.execPath,
  args: [
    worker,
    '--card', '{{cardPath}}',
    '--label', label,
    '--completion', completion,
    '--side-effects', sideEffects,
    ...extraArgs,
  ],
  ...(cwd ? { cwd } : {}),
  env: { RELAY_LAB_RECEIVER: harness },
});
const workerA = path.join(FIXTURES, 'harness-a', 'receiver-worker.mjs');
const workerB = path.join(FIXTURES, 'harness-b', 'receiver-worker.mjs');

// Step 5-2:只读探测真实 harness 可执行文件(仅 PATH,不扫 home,不发起网络请求)。
const findExecutable = (name) => {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      const st = statSync(p);
      if (st.isFile() && (st.mode & 0o111)) return p;
    } catch { /* 继续找 */ }
  }
  return '';
};
const probeVersion = (bin) => {
  if (!bin) return '';
  // 只给真实二进制最小环境:不把本会话的密钥/代理变量带进子进程;--version 不需要账户。
  const r = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      TMPDIR: process.env.TMPDIR || '',
      LANG: process.env.LANG || 'en_US.UTF-8',
      CI: '1',
      NO_UPDATE_NOTIFIER: '1',
      DO_NOT_TRACK: '1',
    },
  });
  const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split('\n')[0] || '';
  if (!text) return '';
  return text.slice(0, 160);
};

const directionResults = {};

const previousTestProfiles = process.env.RELAY_RESCUE_TEST_PROFILES;
process.env.RELAY_RESCUE_TEST_PROFILES = '1';
const artifacts = mkTmp('artifacts');

try {
  // ==========================================================================
  console.log('\n== Step 1/2. 正常完成与自行恢复(scan 不得列为可抢救)==');
  // ==========================================================================
  const repo1 = makeRepo('s1', 'cross harness normal');
  const home1 = mkTmp('home1');
  copyFixture('harness-a', home1, { ROOT: repo1, NOW: new Date().toISOString() });
  setRescue(repo1, { sources: [{ profile: 'harness-a', root: home1 }] });

  const scan1 = await engine({ root: repo1, action: 'scan', _profiles: profiles });
  ok(scan1.status === 0, 'scan 成功', scan1.text.slice(0, 500));
  const rescuable1 = section(scan1.text, '可抢救');
  const done1 = section(scan1.text, '已正常完成');
  ok(/a-killed/.test(rescuable1) && /额度\/限流|quota/i.test(rescuable1),
    '被杀来源(429)列为可抢救', rescuable1.slice(0, 600));
  ok(!/a-complete/.test(rescuable1), 'Step 1:明确 end_turn 的正常完成不列为可抢救', rescuable1.slice(0, 600));
  ok(/a-complete/.test(done1), 'Step 1:正常完成出现在「已正常完成」小节', done1.slice(0, 400));
  ok(!/a-recovered/.test(rescuable1), 'Step 2:历史 429 后自行恢复的来源不列为可抢救', rescuable1.slice(0, 600));
  ok(/a-recovered/.test(done1), 'Step 2:自行恢复出现在「已正常完成」小节', done1.slice(0, 400));

  const capComplete = await engine({
    root: repo1, action: 'capture', id: 'a-complete', confirm: true, _profiles: profiles,
  });
  ok(capComplete.status === 1 && /正常完成/.test(capComplete.text),
    'Step 1:capture 拒绝正常完成来源', capComplete.text.slice(0, 400));

  const idsBeforeRecovered = rescueIds(repo1);
  const ckRecovered = await engine({
    root: repo1, action: 'checkpoint', id: 'a-recovered', confirm: true, _profiles: profiles,
  });
  ok(ckRecovered.status === 0, 'Step 2:自行恢复来源可 checkpoint(事前保存)', ckRecovered.text.slice(0, 500));
  const recoveredId = rescueIds(repo1).find((x) => !idsBeforeRecovered.includes(x)) || '';
  const recoveredCard = recoveredId ? readCard(repo1, recoveredId) : null;
  ok(recoveredCard && recoveredCard.interruption.kind === 'complete',
    'Step 2:分类为 complete(历史 429 不是当前停因)', recoveredCard && recoveredCard.interruption.kind);
  ok(recoveredCard && !/429|rate.?limit|额度/i.test((recoveredCard.interruption.evidence || []).join(' ')),
    'Step 2:complete 证据里没有把历史 429 当成停因', recoveredCard && JSON.stringify(recoveredCard.interruption.evidence));

  // ==========================================================================
  console.log('\n== Step 3. 进程被杀:receipt 编号 + 快照 diff + B fresh 接手 ==');
  // ==========================================================================
  writeFileSync(path.join(repo1, PROOF_PATH), `${PROOF_CONTENT}\n`);
  const idsBeforeKilled = rescueIds(repo1);
  const capKilled = await engine({
    root: repo1, action: 'capture', id: 'a-killed', confirm: true, _profiles: profiles,
  });
  ok(capKilled.status === 0, 'Step 3:被杀来源 capture 成功', capKilled.text.slice(0, 600));
  const killedId = rescueIds(repo1).find((x) => !idsBeforeKilled.includes(x)) || '';
  const killedState = killedId ? readState(repo1, killedId) : null;
  const killedCard = killedId ? readCard(repo1, killedId) : null;
  ok(!!killedId && !!killedState && !!killedCard, 'Step 3:接力单落盘且可读', killedId);
  const receipt = killedCard
    ? (killedCard.evidence.receipts || []).find((r) => String(r.excerpt || '').includes(RECEIPT_MARKER))
    : null;
  ok(!!receipt, 'Step 3:编号 ONLY-IN-RECEIPT-42 只存在于工具回执也进入卡片', killedCard && JSON.stringify((killedCard.evidence.receipts || []).map((r) => r.callId)));
  ok(killedCard && !JSON.stringify(killedCard.evidence.transcript.excerpt || '').includes(RECEIPT_MARKER),
    'Step 3:assistant 文本/transcript 摘要不含该编号(只存在于回执)', killedCard && killedCard.evidence.transcript.excerpt);
  ok(!!killedState.snapshotRef && /^refs\/relay\/rescue\//.test(killedState.snapshotRef),
    'Step 3:未提交改动进入快照', killedState && killedState.snapshotRef);
  const killedDiffNames = killedState.snapshotRef
    ? gitOut(repo1, 'diff', '--name-only', killedCard.workspace.headSha, killedState.snapshotRef)
    : '';
  ok(new RegExp(PROOF_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(killedDiffNames),
    'Step 3:快照 diff 包含未提交改动文件', killedDiffNames);
  ok(killedState.cardSha256 === sha256(read(path.join(cardDir(repo1, killedId), 'card.json'))),
    'Step 3:state.cardSha256 与卡片字节一致');

  const step3Dir = path.join(artifacts, 'step3');
  mkdirSync(step3Dir, { recursive: true });
  const step3Completion = path.join(step3Dir, 'harness-b-completion.json');
  const step3SideEffects = path.join(step3Dir, 'side-effects.log');
  const receiverB = receiverSpec({
    id: 'harness-b-receiver',
    harness: 'harness-b',
    worker: workerB,
    label: 'harness-b',
    completion: step3Completion,
    sideEffects: step3SideEffects,
    extraArgs: [
      '--expect-receipt', RECEIPT_MARKER,
      '--expect-path', PROOF_PATH,
      '--expect-content', PROOF_CONTENT,
    ],
  });
  setRescue(repo1, {
    sources: [{ profile: 'harness-a', root: home1 }],
    receivers: [receiverB],
  });
  const tk3 = await engine({
    root: repo1, action: 'takeover', id: killedId, model: 'harness-b-fresh',
    receiver: 'harness-b-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk3.status === 0, 'Step 3:B fresh takeover 成功', tk3.text.slice(0, 700));
  ok(tk3.text.includes(killedId) && /T\d{3}/.test(tk3.text), 'Step 3:takeover 引用卡片并登记任务号', tk3.text.slice(0, 600));
  const dispatch3 = await waitDispatch(repo1, killedId, 'completed');
  ok(dispatch3 && dispatch3.status === 'completed', 'Step 3:B receiver 完成', JSON.stringify(dispatch3).slice(0, 500));
  const marker3 = readJsonIfExists(step3Completion);
  ok(marker3 && marker3.receiptId === RECEIPT_MARKER,
    'Step 3:B 接手引用 ONLY-IN-RECEIPT-42', marker3 && JSON.stringify(marker3).slice(0, 700));
  ok(marker3 && (marker3.snapshotDiff || []).includes(PROOF_PATH),
    'Step 3:B 看到快照 diff 中的未提交文件', marker3 && JSON.stringify(marker3.snapshotDiff));
  // T087:takeover 会把接手身份写回卡片并重锚 state.cardSha256,所以 B 读到的是**当前**卡片 hash;
  // 不能用 takeover 前捕获的 killedState.cardSha256 做比较(那会要求卡片永远不变)。
  const killedStateAfterTk = readState(repo1, killedId);
  ok(marker3 && marker3.cardSha256 === (killedStateAfterTk && killedStateAfterTk.cardSha256)
    && killedStateAfterTk.cardSha256 === sha256(read(path.join(cardDir(repo1, killedId), 'card.json'))),
  'Step 3:B 校验卡片 hash(takeover 重锚后的当前卡片)', marker3 && marker3.cardSha256);
  const liveProof = existsSync(path.join(repo1, PROOF_PATH)) ? read(path.join(repo1, PROOF_PATH)) : '';
  ok(liveProof.includes(PROOF_CONTENT), 'Step 3:B 保留原有未提交修改(未被回滚)', liveProof);
  ok(existsSync(path.join(repo1, `${PROOF_PATH}.preserved-by-harness-b`)),
    'Step 3:B 写出保留副本作为接手证据');
  const step3Effects = existsSync(step3SideEffects)
    ? read(step3SideEffects).split('\n').filter(Boolean) : [];
  ok(step3Effects.length === 1 && step3Effects[0] === dispatch3.dispatchId,
    'Step 3:接手副作用严格为 1 次', JSON.stringify(step3Effects));
  const rep3 = await engine({
    root: repo1, action: 'report', id: killedId, model: 'harness-b-fresh',
    summary: 'B fresh 已接手并保留现场', confirm: true,
  });
  ok(rep3.status === 0, 'Step 3:B report 成功', rep3.text.slice(0, 500));

  // ==========================================================================
  console.log('\n== Step 4a. worktree cleanup:先 checkpoint,cleanup 后 B 仍可继续 ==');
  // ==========================================================================
  const repo4 = makeRepo('s4', 'cleanup checkpoint');
  const wt4Rel = '.relay/worktrees/T910';
  const wt4 = path.join(repo4, wt4Rel);
  const addWt4 = git(repo4, 'worktree', 'add', '-b', 'relay/T910', wt4, 'HEAD');
  ok(addWt4.status === 0, 'Step 4a:创建任务级 worktree', `${addWt4.stdout}${addWt4.stderr}`);
  const head4 = gitOut(repo4, 'rev-parse', 'HEAD');
  writeJson(path.join(repo4, '.relay', 'worktrees.json'), {
    version: 1,
    worktrees: [{
      task: 'T910', path: wt4Rel, branch: 'relay/T910', baseSha: head4,
      status: 'active', createdAt: new Date().toISOString(),
    }],
  });
  const home4 = mkTmp('home4');
  copyFixture('harness-a', home4, { ROOT: wt4, NOW: new Date().toISOString() });
  mkdirSync(path.join(wt4, 'src'), { recursive: true });
  writeFileSync(path.join(wt4, PROOF_PATH), `${PROOF_CONTENT}\n`);
  // 声明式来源(而不是显式 source):显式 source 会按 cfg.profiles 的第一个记录型描述符
  // (内置 jsonl-agent)解析,合成 harness 的字段映射不会被采用。这里走生产同款的 manifest.rescue.sources。
  setRescue(repo4, { sources: [{ profile: 'harness-a', root: home4 }] });
  const idsBeforeCk4 = rescueIds(repo4);
  const ck4 = await engine({
    root: wt4, action: 'checkpoint', id: 'a-cleanup',
    task: 'T910', confirm: true, _profiles: profiles,
  });
  ok(ck4.status === 0, 'Step 4a:cleanup 前 checkpoint 成功', ck4.text.slice(0, 700));
  const cleanupId = rescueIds(repo4).find((x) => !idsBeforeCk4.includes(x)) || '';
  const cleanupState = cleanupId ? readState(repo4, cleanupId) : null;
  const cleanupCard = cleanupId ? readCard(repo4, cleanupId) : null;
  ok(cleanupId && cleanupState && cleanupState.snapshotRef, 'Step 4a:checkpoint 记录快照 ref',
    cleanupState && cleanupState.snapshotRef);
  ok(cleanupCard && cleanupCard.workspace.attribution === 'dedicated',
    'Step 4a:registry 命中的任务 worktree → dedicated', cleanupCard && cleanupCard.workspace.attribution);
  const cleanupDiffNames = cleanupState && cleanupState.snapshotRef
    ? gitOut(wt4, 'diff', '--name-only', cleanupCard.workspace.headSha, cleanupState.snapshotRef)
    : '';
  ok(new RegExp(PROOF_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(cleanupDiffNames),
    'Step 4a:checkpoint 快照包含未提交改动', cleanupDiffNames);

  const rmWt4 = git(repo4, 'worktree', 'remove', '--force', wt4);
  ok(rmWt4.status === 0 && !existsSync(wt4), 'Step 4a:现场 worktree 已被 cleanup',
    `${rmWt4.stdout}${rmWt4.stderr}`);
  const wt4b = path.join(repo4, '.relay', 'worktrees', 'T910-b');
  const addWt4b = git(repo4, 'worktree', 'add', '-b', 'relay/T910-b', wt4b, 'HEAD');
  ok(addWt4b.status === 0, 'Step 4a:为 B 准备新的工作树', `${addWt4b.stdout}${addWt4b.stderr}`);

  const step4Dir = path.join(artifacts, 'step4');
  mkdirSync(step4Dir, { recursive: true });
  const step4Completion = path.join(step4Dir, 'harness-b-completion.json');
  const step4SideEffects = path.join(step4Dir, 'side-effects.log');
  const receiverCleanup = receiverSpec({
    id: 'harness-b-cleanup',
    harness: 'harness-b',
    worker: workerB,
    label: 'harness-b',
    completion: step4Completion,
    sideEffects: step4SideEffects,
    cwd: wt4b,
    extraArgs: [
      '--restore-from-snapshot', '--git-root', wt4b,
      '--expect-receipt', RECEIPT_MARKER,
      '--expect-path', PROOF_PATH,
      '--expect-content', PROOF_CONTENT,
    ],
  });
  setRescue(repo4, {
    sources: [{ profile: 'harness-a', root: home4 }],
    receivers: [receiverCleanup],
  });
  const tk4 = await engine({
    root: repo4, action: 'takeover', id: cleanupId, model: 'harness-b-cleanup',
    receiver: 'harness-b-cleanup', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk4.status === 0, 'Step 4a:cleanup 后 B 仍可 takeover(checkpoint 快照可复核)',
    tk4.text.slice(0, 700));
  const dispatch4 = await waitDispatch(repo4, cleanupId, 'completed');
  ok(dispatch4 && dispatch4.status === 'completed', 'Step 4a:B receiver 完成', JSON.stringify(dispatch4).slice(0, 500));
  const marker4 = readJsonIfExists(step4Completion);
  ok(marker4 && marker4.restoredFromSnapshot === true, 'Step 4a:B 从 checkpoint 快照恢复现场',
    marker4 && JSON.stringify(marker4).slice(0, 700));
  const restored4 = path.join(wt4b, PROOF_PATH);
  ok(existsSync(restored4) && read(restored4).includes(PROOF_CONTENT),
    'Step 4a:B 在新工作树恢复未提交改动并继续', existsSync(restored4) ? read(restored4) : '(missing)');
  const step4Effects = existsSync(step4SideEffects)
    ? read(step4SideEffects).split('\n').filter(Boolean) : [];
  ok(step4Effects.length === 1, 'Step 4a:接手副作用严格为 1 次', JSON.stringify(step4Effects));
  const rep4 = await engine({
    root: repo4, action: 'report', id: cleanupId, model: 'harness-b-cleanup',
    summary: 'cleanup 后按 checkpoint 快照继续', confirm: true,
  });
  ok(rep4.status === 0, 'Step 4a:B report 成功', rep4.text.slice(0, 500));

  // ==========================================================================
  console.log('\n== Step 4b. 未 checkpoint 且现场消失:capture 必须明确失败 ==');
  // ==========================================================================
  const repo5 = makeRepo('s5', 'cleanup uncheckpointed');
  const wt5Rel = '.relay/worktrees/T911';
  const wt5 = path.join(repo5, wt5Rel);
  const addWt5 = git(repo5, 'worktree', 'add', '-b', 'relay/T911', wt5, 'HEAD');
  ok(addWt5.status === 0, 'Step 4b:创建第二个任务 worktree', `${addWt5.stdout}${addWt5.stderr}`);
  const head5 = gitOut(repo5, 'rev-parse', 'HEAD');
  writeJson(path.join(repo5, '.relay', 'worktrees.json'), {
    version: 1,
    worktrees: [{
      task: 'T911', path: wt5Rel, branch: 'relay/T911', baseSha: head5,
      status: 'active', createdAt: new Date().toISOString(),
    }],
  });
  const home5 = mkTmp('home5');
  copyFixture('harness-a', home5, { ROOT: wt5, NOW: new Date().toISOString() });
  // 声明式来源:现场已被 cleanup,但来源 transcript 与 cwd 仍可解析;capture 必须在
  // 写入任何卡之前明确拒绝“没有现场”的抢救(不能拍出一张干净假快照)。
  setRescue(repo5, { sources: [{ profile: 'harness-a', root: home5 }] });
  const rmWt5 = git(repo5, 'worktree', 'remove', '--force', wt5);
  ok(rmWt5.status === 0 && !existsSync(wt5), 'Step 4b:现场在 capture 前已被 cleanup',
    `${rmWt5.stdout}${rmWt5.stderr}`);
  const idsBeforeNoCk = rescueIds(repo5);
  const capGone = await engine({
    root: repo5, action: 'capture', id: 'a-uncheckpointed',
    confirm: true, _profiles: profiles,
  });
  ok(capGone.status === 1 && /工作目录已不存在|拒绝伪造现场/.test(capGone.text),
    'Step 4b:没有 checkpoint 且现场消失 → capture 明确失败(不伪造现场)', capGone.text.slice(0, 700));
  ok(JSON.stringify(rescueIds(repo5)) === JSON.stringify(idsBeforeNoCk),
    'Step 4b:失败时没有落下接力单', rescueIds(repo5).join(','));

  // ==========================================================================
  console.log('\n== Step 5-1. 同 harness:harness-a → harness-a ==');
  // ==========================================================================
  const repo6 = makeRepo('s6', 'matrix same harness');
  const home6 = mkTmp('home6');
  copyFixture('harness-a', home6, { ROOT: repo6, NOW: new Date().toISOString() });
  writeFileSync(path.join(repo6, PROOF_PATH), `${PROOF_CONTENT}\n`);
  const dir6 = path.join(artifacts, 'matrix-same');
  mkdirSync(dir6, { recursive: true });
  const completion6 = path.join(dir6, 'completion.json');
  const effects6 = path.join(dir6, 'side-effects.log');
  const receiverA6 = receiverSpec({
    id: 'harness-a-receiver', harness: 'harness-a', worker: workerA, label: 'harness-a',
    completion: completion6, sideEffects: effects6,
    extraArgs: ['--expect-receipt', RECEIPT_MARKER, '--expect-path', PROOF_PATH, '--expect-content', PROOF_CONTENT],
  });
  setRescue(repo6, { sources: [{ profile: 'harness-a', root: home6 }], receivers: [receiverA6] });
  const cap6 = await engine({ root: repo6, action: 'capture', id: 'a-killed', confirm: true, _profiles: profiles });
  ok(cap6.status === 0, 'Step 5-1:capture 成功', cap6.text.slice(0, 500));
  const id6 = rescueIds(repo6)[0] || '';
  const state6 = id6 ? readState(repo6, id6) : null;
  const tk6 = await engine({
    root: repo6, action: 'takeover', id: id6, model: 'harness-a-original',
    receiver: 'harness-a-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk6.status === 0, 'Step 5-1:同 harness 方向 takeover 成功', tk6.text.slice(0, 600));
  const dispatch6 = await waitDispatch(repo6, id6, 'completed');
  ok(dispatch6 && dispatch6.status === 'completed', 'Step 5-1:同 harness worker 完成', JSON.stringify(dispatch6).slice(0, 400));
  const marker6 = readJsonIfExists(completion6);
  ok(marker6 && marker6.harness === 'harness-a' && marker6.receiptId === RECEIPT_MARKER,
    'Step 5-1:同 harness 接手引用 receipt 编号', marker6 && JSON.stringify(marker6).slice(0, 500));
  const effects6Lines = () => (existsSync(effects6) ? read(effects6).split('\n').filter(Boolean) : []);
  ok(effects6Lines().length === 1, 'Step 5-1:副作用计数严格为 1', JSON.stringify(effects6Lines()));
  directionResults.same = {
    kind: '同 harness', source: 'harness-a', receiver: 'harness-a', cardId: id6,
    cardSha256: state6 && state6.cardSha256, dispatchId: dispatch6 && dispatch6.dispatchId,
    sideEffects: effects6Lines().length, result: '通过',
  };

  // 原代理恢复/重取同一张卡:同 model 再次 takeover 不得重复派发。
  const dispatchMtime = statSync(path.join(cardDir(repo6, id6), 'dispatch.json')).mtimeMs;
  const tk6again = await engine({
    root: repo6, action: 'takeover', id: id6, model: 'harness-a-original',
    receiver: 'harness-a-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  await new Promise((r) => setTimeout(r, 300));
  const dispatchMtime2 = statSync(path.join(cardDir(repo6, id6), 'dispatch.json')).mtimeMs;
  ok(tk6again.status === 0 && /已有|不重复|completed|幂等/i.test(tk6again.text),
    'Step 5-1:原代理恢复后重取同一张卡是幂等重取', tk6again.text.slice(0, 600));
  ok(dispatchMtime === dispatchMtime2, 'Step 5-1:幂等重取未重写 dispatch(未启动第二个 worker)');
  ok(effects6Lines().length === 1, 'Step 5-1:幂等重取后副作用仍严格为 1', JSON.stringify(effects6Lines()));
  const rep6 = await engine({
    root: repo6, action: 'report', id: id6, model: 'harness-a-original',
    summary: '同 harness 完成', confirm: true,
  });
  ok(rep6.status === 0, 'Step 5-1:同 harness report 成功', rep6.text.slice(0, 400));

  // ==========================================================================
  console.log('\n== Step 5-2. 跨 harness:harness-a → harness-b ==');
  // ==========================================================================
  const repo7 = makeRepo('s7', 'matrix cross harness');
  const home7 = mkTmp('home7');
  copyFixture('harness-a', home7, { ROOT: repo7, NOW: new Date().toISOString() });
  writeFileSync(path.join(repo7, PROOF_PATH), `${PROOF_CONTENT}\n`);
  const dir7 = path.join(artifacts, 'matrix-cross');
  mkdirSync(dir7, { recursive: true });
  const completion7 = path.join(dir7, 'completion.json');
  const effects7 = path.join(dir7, 'side-effects.log');
  const receiverB7 = receiverSpec({
    id: 'harness-b-receiver', harness: 'harness-b', worker: workerB, label: 'harness-b',
    completion: completion7, sideEffects: effects7,
    extraArgs: ['--expect-receipt', RECEIPT_MARKER, '--expect-path', PROOF_PATH, '--expect-content', PROOF_CONTENT],
  });
  setRescue(repo7, { sources: [{ profile: 'harness-a', root: home7 }], receivers: [receiverB7] });
  const cap7 = await engine({ root: repo7, action: 'capture', id: 'a-killed-cross', confirm: true, _profiles: profiles });
  ok(cap7.status === 0, 'Step 5-2:跨 harness 来源 capture 成功', cap7.text.slice(0, 500));
  const id7 = rescueIds(repo7)[0] || '';
  const state7 = id7 ? readState(repo7, id7) : null;
  const tk7 = await engine({
    root: repo7, action: 'takeover', id: id7, model: 'harness-b-cross',
    receiver: 'harness-b-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk7.status === 0, 'Step 5-2:跨 harness 方向 takeover 成功', tk7.text.slice(0, 600));
  const dispatch7 = await waitDispatch(repo7, id7, 'completed');
  ok(dispatch7 && dispatch7.status === 'completed', 'Step 5-2:跨 harness worker 完成', JSON.stringify(dispatch7).slice(0, 400));
  const marker7 = readJsonIfExists(completion7);
  ok(marker7 && marker7.harness === 'harness-b' && marker7.receiptId === RECEIPT_MARKER,
    'Step 5-2:跨 harness 接手引用 receipt 编号', marker7 && JSON.stringify(marker7).slice(0, 500));
  const effects7Lines = existsSync(effects7) ? read(effects7).split('\n').filter(Boolean) : [];
  ok(effects7Lines.length === 1, 'Step 5-2:跨 harness 副作用计数严格为 1', JSON.stringify(effects7Lines));
  directionResults.cross = {
    kind: '跨 harness', source: 'harness-a', receiver: 'harness-b', cardId: id7,
    cardSha256: state7 && state7.cardSha256, dispatchId: dispatch7 && dispatch7.dispatchId,
    sideEffects: effects7Lines.length, result: '通过',
  };
  const rep7 = await engine({
    root: repo7, action: 'report', id: id7, model: 'harness-b-cross',
    summary: '跨 harness 完成', confirm: true,
  });
  ok(rep7.status === 0, 'Step 5-2:跨 harness report 成功', rep7.text.slice(0, 400));

  // ==========================================================================
  console.log('\n== Step 5-3. 反向跨 harness:harness-b → harness-a ==');
  // ==========================================================================
  const repo8 = makeRepo('s8', 'matrix reverse cross');
  const home8 = mkTmp('home8');
  copyFixture('harness-b', home8, { ROOT: repo8, NOW: new Date().toISOString() });
  writeFileSync(path.join(repo8, PROOF_PATH), `${PROOF_CONTENT}\n`);
  const dir8 = path.join(artifacts, 'matrix-reverse');
  mkdirSync(dir8, { recursive: true });
  const completion8 = path.join(dir8, 'completion.json');
  const effects8 = path.join(dir8, 'side-effects.log');
  const receiverA8 = receiverSpec({
    id: 'harness-a-receiver', harness: 'harness-a', worker: workerA, label: 'harness-a',
    completion: completion8, sideEffects: effects8,
    extraArgs: ['--expect-receipt', RECEIPT_B_MARKER, '--expect-path', PROOF_PATH, '--expect-content', PROOF_CONTENT],
  });
  setRescue(repo8, { sources: [{ profile: 'harness-b', root: home8 }], receivers: [receiverA8] });
  const cap8 = await engine({ root: repo8, action: 'capture', id: 'b-killed', confirm: true, _profiles: profiles });
  ok(cap8.status === 0, 'Step 5-3:B 来源 capture 成功', cap8.text.slice(0, 500));
  const id8 = rescueIds(repo8)[0] || '';
  const state8 = id8 ? readState(repo8, id8) : null;
  const tk8 = await engine({
    root: repo8, action: 'takeover', id: id8, model: 'harness-a-reverse',
    receiver: 'harness-a-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk8.status === 0, 'Step 5-3:反向跨 harness takeover 成功', tk8.text.slice(0, 600));
  const dispatch8 = await waitDispatch(repo8, id8, 'completed');
  ok(dispatch8 && dispatch8.status === 'completed', 'Step 5-3:反向 worker 完成', JSON.stringify(dispatch8).slice(0, 400));
  const marker8 = readJsonIfExists(completion8);
  ok(marker8 && marker8.harness === 'harness-a' && marker8.receiptId === RECEIPT_B_MARKER,
    'Step 5-3:反向接手引用 B 的 receipt 编号', marker8 && JSON.stringify(marker8).slice(0, 500));
  const effects8Lines = existsSync(effects8) ? read(effects8).split('\n').filter(Boolean) : [];
  ok(effects8Lines.length === 1, 'Step 5-3:反向副作用计数严格为 1', JSON.stringify(effects8Lines));
  directionResults.reverse = {
    kind: '跨 harness(反向)', source: 'harness-b', receiver: 'harness-a', cardId: id8,
    cardSha256: state8 && state8.cardSha256, dispatchId: dispatch8 && dispatch8.dispatchId,
    sideEffects: effects8Lines.length, result: '通过',
  };
  const rep8 = await engine({
    root: repo8, action: 'report', id: id8, model: 'harness-a-reverse',
    summary: '反向跨 harness 完成', confirm: true,
  });
  ok(rep8.status === 0, 'Step 5-3:反向 report 成功', rep8.text.slice(0, 400));

  // ==========================================================================
  console.log('\n== Step 5-4. 第八个合成 harness:只靠 manifest 描述符接入 ==');
  // ==========================================================================
  const repo9 = makeRepo('s9', 'matrix eighth harness');
  const home9 = mkTmp('home9');
  copyFixture('eighth-harness', home9, { ROOT: repo9, NOW: new Date().toISOString() });
  const dir9 = path.join(artifacts, 'matrix-eighth');
  mkdirSync(dir9, { recursive: true });
  const completion9 = path.join(dir9, 'completion.json');
  const effects9 = path.join(dir9, 'side-effects.log');
  const receiverA9 = receiverSpec({
    id: 'harness-a-receiver', harness: 'harness-a', worker: workerA, label: 'harness-a',
    completion: completion9, sideEffects: effects9,
  });
  setRescue(repo9, {
    sources: [{ profile: 'eighth-harness', root: home9 }],
    profiles: [{
      id: 'eighth-harness', title: 'synthetic eighth harness (metadata only)',
      kind: 'json-metadata', metaFile: 'metadata.json', version: '0.0.8', entrypoint: 'eighth-cli',
    }],
    receivers: [receiverA9],
  });
  const cap9 = await engine({ root: repo9, action: 'capture', id: 'eighth-quota', confirm: true, _profiles: profiles });
  ok(cap9.status === 0, 'Step 5-4:新 harness 仅靠 manifest 描述即可 capture', cap9.text.slice(0, 600));
  const id9 = rescueIds(repo9)[0] || '';
  const card9 = id9 ? readCard(repo9, id9) : null;
  ok(card9 && card9.source.profile === 'eighth-harness',
    'Step 5-4:卡片记录新 harness 的 profile id', card9 && card9.source.profile);
  const tk9 = await engine({
    root: repo9, action: 'takeover', id: id9, model: 'harness-a-eighth',
    receiver: 'harness-a-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk9.status === 0, 'Step 5-4:第八个 harness 的卡片可被标准 receiver 接手', tk9.text.slice(0, 600));
  const dispatch9 = await waitDispatch(repo9, id9, 'completed');
  ok(dispatch9 && dispatch9.status === 'completed', 'Step 5-4:第八个 harness worker 完成', JSON.stringify(dispatch9).slice(0, 400));
  const marker9 = readJsonIfExists(completion9);
  ok(marker9 && marker9.harness === 'harness-a', 'Step 5-4:完成标记落盘', marker9 && JSON.stringify(marker9).slice(0, 400));
  const effects9Lines = existsSync(effects9) ? read(effects9).split('\n').filter(Boolean) : [];
  ok(effects9Lines.length === 1, 'Step 5-4:第八个 harness 副作用严格为 1', JSON.stringify(effects9Lines));
  const state9 = id9 ? readState(repo9, id9) : null;
  directionResults.eighth = {
    kind: '跨 harness(新来源族)', source: 'eighth-harness', receiver: 'harness-a', cardId: id9,
    cardSha256: state9 && state9.cardSha256,
    dispatchId: dispatch9 && dispatch9.dispatchId, sideEffects: effects9Lines.length, result: '通过',
  };

  // ==========================================================================
  console.log('\n== Step 5-5. 原代理恢复:来源 alive 时不重复派发 ==');
  // ==========================================================================
  const repo10 = makeRepo('s10', 'original agent recovery');
  const home10 = mkTmp('home10');
  copyFixture('harness-a', home10, { ROOT: repo10, NOW: new Date().toISOString() });
  const dir10 = path.join(artifacts, 'original-recovery');
  mkdirSync(dir10, { recursive: true });
  const effects10 = path.join(dir10, 'side-effects.log');
  const receiverA10 = receiverSpec({
    id: 'harness-a-receiver', harness: 'harness-a', worker: workerA, label: 'harness-a',
    completion: path.join(dir10, 'completion.json'), sideEffects: effects10,
  });
  setRescue(repo10, { sources: [{ profile: 'harness-a-alive', root: home10 }], receivers: [receiverA10] });
  const scan10 = await engine({ root: repo10, action: 'scan', _profiles: profiles });
  const rescuable10 = section(scan10.text, '可抢救');
  const alive10 = section(scan10.text, '仍在运行');
  ok(!/a-recovered/.test(rescuable10), 'Step 5-5:原代理已恢复(alive)不列为可抢救', rescuable10.slice(0, 600));
  ok(/a-recovered/.test(alive10), 'Step 5-5:来源出现在「仍在运行」小节', alive10.slice(0, 500));
  const ck10 = await engine({
    root: repo10, action: 'checkpoint', id: 'a-recovered', confirm: true, _profiles: profiles,
  });
  ok(ck10.status === 0, 'Step 5-5:live 来源可 checkpoint 保留现场', ck10.text.slice(0, 500));
  const id10 = rescueIds(repo10)[0] || '';
  const tk10 = await engine({
    root: repo10, action: 'takeover', id: id10, model: 'harness-a-self',
    receiver: 'harness-a-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk10.status === 1 && /alive|仍在运行/.test(tk10.text),
    'Step 5-5:原代理仍在运行 → 默认拒绝 takeover,不重复派发', tk10.text.slice(0, 700));
  ok(!existsSync(path.join(cardDir(repo10, id10), 'dispatch.json')),
    'Step 5-5:被拒绝时没有启动 worker(无 dispatch.json)');
  ok(!existsSync(effects10), 'Step 5-5:被拒绝时副作用计数为 0');
  // 原代理恢复是来源侧事实;relay 侧只能验证「恢复后没有触发重复派发」。
  const state10 = readState(repo10, id10);
  ok(state10 && state10.takeover === null, 'Step 5-5:拒绝后接力单未写 takeover(派发权未转移)');
  const tk10again = await engine({
    root: repo10, action: 'takeover', id: id10, model: 'harness-a-self',
    receiver: 'harness-a-receiver', confirm: true, acceptance: ACCEPTANCE, _profiles: profiles,
  });
  ok(tk10again.status === 1 && /alive|仍在运行/.test(tk10again.text),
    'Step 5-5:再次尝试仍被拒绝(alive 未被洗成 dead)', tk10again.text.slice(0, 600));
  const scan10b = await engine({ root: repo10, action: 'scan', _profiles: profiles });
  ok(/a-recovered/.test(section(scan10b.text, '仍在运行')) && !/a-recovered/.test(section(scan10b.text, '可抢救')),
    'Step 5-5:拒绝后来源仍判 alive,不会转成可抢救');
  ok(!existsSync(path.join(cardDir(repo10, id10), 'dispatch.json')) && !existsSync(effects10),
    'Step 5-5:没有 dispatch.json / 副作用日志(恢复未触发第二次执行)');

  // ==========================================================================
  console.log('\n== Step 5-6. 方向矩阵汇总 ==');
  // ==========================================================================
  for (const [key, d] of Object.entries(directionResults)) {
    console.log(`- ${key}: ${d.kind} | ${d.source} → ${d.receiver} | card=${d.cardId} | dispatch=${d.dispatchId} | sideEffects=${d.sideEffects} | ${d.result}`);
  }
  ok(directionResults.same && directionResults.same.result === '通过', '矩阵:同 harness 方向通过');
  ok(directionResults.cross && directionResults.cross.result === '通过', '矩阵:跨 harness 方向通过');
  ok(Object.values(directionResults).every((d) => d.sideEffects === 1),
    '矩阵:每个方向副作用严格为 1', JSON.stringify(Object.fromEntries(Object.entries(directionResults).map(([k, v]) => [k, v.sideEffects]))));
  ok(Object.values(directionResults).every((d) => /^[0-9a-f]{64}$/.test(String(d.cardSha256 || ''))),
    '矩阵:每个方向都有可复核的卡片 hash');

  // ==========================================================================
  console.log('\n== Step 5b(真实 harness). 只读探测:结果一律“待验证” ==');
  // ==========================================================================
  const realCombos = [
    {
      id: 'claude-code->claude-code', kind: '同 harness', source: 'claude-code', receiver: 'claude-code',
      binary: 'claude', representative: directionResults.same, representativeKind: 'harness-a→harness-a(合成)',
    },
    {
      id: 'claude-code->codex', kind: '跨 harness', source: 'claude-code', receiver: 'codex',
      binary: 'codex', representative: directionResults.cross, representativeKind: 'harness-a→harness-b(合成)',
    },
    {
      id: 'zcode->claude-code', kind: '跨 harness(候选)', source: 'zcode', receiver: 'claude-code',
      binary: 'zcode', representative: directionResults.eighth, representativeKind: 'eighth-harness→harness-a(合成)',
    },
  ];
  const realMatrix = realCombos.map((c) => {
    const bin = findExecutable(c.binary);
    const version = probeVersion(bin);
    return {
      combo: c.id,
      kind: c.kind,
      sourceHarness: c.source,
      receiverHarness: c.receiver,
      binary: c.binary,
      entrypoint: bin || '(未在 PATH 找到)',
      version: version || '(未知)',
      representativeSyntheticCardSha256: c.representative && c.representative.cardSha256,
      representativeDirection: c.representativeKind,
      takeoverCommand: JSON.stringify({
        action: 'takeover', id: '<卡片 id>', receiver: `${c.receiver}-receiver`, mode: 'fresh', confirm: true,
      }),
      result: '待验证',
      reason: bin
        ? `已安装(${version || '版本未知'});真实接手需要真实账户/网络,本实验室只做只读探测,未发起真实派发`
        : `未安装:未在 PATH 找到 ${c.binary};无法启动真实接手端`,
    };
  });
  console.log(JSON.stringify({ realHarnessMatrix: realMatrix, note: '合成夹具通过不等于真实产品通过;本实验室未发送真实请求' }, null, 2));
  ok(realMatrix.length === 3, 'Step 5b:三条 Task 1 首批组合齐全', JSON.stringify(realMatrix.map((x) => x.combo)));
  ok(realMatrix.every((x) => x.result === '待验证'), 'Step 5b:真实接手结果一律标“待验证”,不冒充真实通过');
  ok(realMatrix.every((x) => /^[0-9a-f]{64}$/.test(String(x.representativeSyntheticCardSha256 || ''))),
    'Step 5b:每条组合记录代表卡片 hash(明确标注为合成)');
  ok(realMatrix.every((x) => x.entrypoint && x.takeoverCommand && x.reason),
    'Step 5b:每条组合记录入口、接手命令与原因');
  ok(!/真实通过/.test(JSON.stringify(realMatrix)), 'Step 5b:输出中没有“真实通过”的虚假声明');
  console.log('\n> 合成夹具通过 ≠ 真实产品通过;本实验室不对真实账户/网络发起请求。');
} catch (e) {
  fail += 1;
  console.log(`\n✗ FATAL: 实验室中途未捕获异常,判失败\n${e && e.stack ? e.stack : e}`);
} finally {
  if (previousTestProfiles == null) delete process.env.RELAY_RESCUE_TEST_PROFILES;
  else process.env.RELAY_RESCUE_TEST_PROFILES = previousTestProfiles;
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主结果 */ }
  }
  console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
}
