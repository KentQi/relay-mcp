#!/usr/bin/env node
// T082 冒烟:receiver 派发、来源 liveness 闸门、幂等派发与未知副作用守卫。
//
// 红线:
//   1) receiver 生成的 argv 必须引用卡片路径(或 RELAY_RESCUE_CARD),绝不内联完整 prompt;
//   2) native 模式版本不匹配必须明确拒绝,并建议改用 fresh;
//   3) 来源探针 alive → 默认拒绝 takeover,只有 force:true + confirm:true 才允许;
//      unknown 不得当成 dead;running/active + unknown 时自动派发必须显式 force:true;
//   4) 同一卡片连续 takeover 只启动一个 worker;副作用夹具按 RELAY_RESCUE_DISPATCH_ID 拒绝第二次执行;
//   5) 卡片含 outcome:'unknown' 的动作时默认不得自动派发,除非动作/receiver 声明幂等或用户显式 force;
//   6) dispatch.json 记录 dispatchId/receiver/receiverVersion/model/accountAlias/mode/idempotencyKey/sourceLiveness;
//   7) show 不得对 alive / running+unknown 来源继续推荐直接 takeover(与闸门口径一致)。
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(RELAY, 'src', 'cli.mjs');
const PROMPT_MARKER = 'PROMPT-MARKER-ONLY-IN-TRANSCRIPT-7f3c';
// T077:新任务必须带可执行验收(Task 7 把缺省验收从警告翻转为硬拒绝)。
const TAKEOVER_ACCEPTANCE = 'test:scripts/idempotency-acceptance.test.mjs';
const nowIso = () => new Date().toISOString();

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + String(extra).slice(0, 800) : ''}`); }
};
const tmpDirs = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `relay-rescue-idem-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const cli = (root, tool, args = {}) => spawnSync(
  process.execPath,
  [CLI, tool, '--root', root, '--json', JSON.stringify(args)],
  { encoding: 'utf8', timeout: 120000 },
);
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const read = (p) => readFileSync(p, 'utf8');
const writeJson = (p, v) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const readJsonIfExists = (p) => {
  try { return JSON.parse(read(p)); } catch { return null; }
};
const freshRepo = (tag) => {
  const dir = mkTmp(tag);
  const r = cli(dir, 'relay_init', { name: `idempotency ${tag}` });
  if (r.status !== 0) throw new Error(`relay_init 失败:${out(r).slice(0, 800)}`);
  return dir;
};
const rescueRootOf = (root) => path.join(root, '.relay', 'rescue');
const rescueIds = (root) => (
  existsSync(rescueRootOf(root))
    ? readdirSync(rescueRootOf(root)).filter((n) => !n.startsWith('.')).sort()
    : []
);
const cardDir = (root, id) => path.join(rescueRootOf(root), id);
const readCard = (root, id) => readJsonIfExists(path.join(cardDir(root, id), 'card.json'));
const readState = (root, id) => readJsonIfExists(path.join(cardDir(root, id), 'state.json'));
const readDispatch = (root, id) => readJsonIfExists(path.join(cardDir(root, id), 'dispatch.json'));
const waitDispatch = async (root, id, want, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readDispatch(root, id);
    if (last && (Array.isArray(want) ? want.includes(last.status) : last.status === want)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  return last;
};
const setRescue = (root, { sources = [], profiles = null } = {}) => {
  const p = path.join(root, '.relay', 'manifest.json');
  const mf = JSON.parse(read(p));
  // 夹具时间戳是相对当前时间写入的;365 天窗口是额外保险,避免任何固定日期再次变成时间炸弹。
  mf.rescue = { ...(mf.rescue || {}), sources, maxAgeDays: 365 };
  if (profiles) mf.rescue.profiles = profiles;
  writeFileSync(p, JSON.stringify(mf, null, 2) + '\n');
};

// ---------------------------------------------------------------------------
// 来源夹具:元数据型(无探针)与带探针的 JSONL 型。
// ---------------------------------------------------------------------------
const META_SPEC = { id: 'idem-meta', kind: 'json-metadata', metaFile: 'metadata.json' };
const makeMetaSource = (repo, srcRoot, agentId, { status = 'failed', error = '[1308] usage limit', prompt = `原任务 ${PROMPT_MARKER}` } = {}) => {
  const d = path.join(srcRoot, 'parent', `agent-${agentId}`);
  mkdirSync(d, { recursive: true });
  writeJson(path.join(d, 'metadata.json'), {
    agentId,
    cwd: repo,
    workspaceRoot: repo,
    prompt,
    status,
    error,
    parentSessionId: 'parent',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  });
  setRescue(repo, { sources: [{ profile: META_SPEC.id, root: srcRoot }], profiles: [META_SPEC] });
};

const { parseWithFieldMap } = await import('../src/engines/rescue-profiles.mjs');
const makeProbeSource = (repo, srcRoot, agentId, probeState, status = 'running') => {
  const file = path.join(srcRoot, `${agentId}.jsonl`);
  writeFileSync(file, [
    JSON.stringify({
      type: 'user', uuid: 'u1', sessionId: 's-probe', agentId, cwd: repo,
      timestamp: nowIso(), message: { role: 'user', content: `任务 ${PROMPT_MARKER}` },
    }),
    JSON.stringify({
      type: 'assistant', uuid: 'a1', sessionId: 's-probe', agentId, cwd: repo,
      timestamp: nowIso(),
      message: { role: 'assistant', model: 'fixture', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'pending-1', name: 'Read', input: {} }] },
    }),
  ].join('\n') + '\n');
  const profile = {
    id: `probe-${probeState}-${agentId}`,
    title: `probe ${probeState}`,
    roots: () => [],
    transcriptless: false,
    capabilities: { discover: true, export: true, liveness: true },
    async discover(root) {
      return [{
        profile: this.id,
        sourcePath: path.join(root, `${agentId}.jsonl`),
        transcriptPath: path.join(root, `${agentId}.jsonl`),
        agentId,
        cwd: repo,
        status,
      }];
    },
    parse: (text) => parseWithFieldMap(text, {}),
    async probeLiveness() { return { state: probeState, evidence: [`fixture probe=${probeState}`] }; },
  };
  setRescue(repo, { sources: [{ profile: profile.id, root: srcRoot }] });
  return profile;
};

// ---------------------------------------------------------------------------
// receiver 夹具:函数式注入(RELAY_RESCUE_TEST_RECEIVERS=1 + _receivers)。
// ---------------------------------------------------------------------------
let FIXTURE = null;
const fixturePaths = () => {
  if (FIXTURE) return FIXTURE;
  const dir = mkTmp('fixture');
  const script = path.join(dir, 'side-effect-worker.mjs');
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ''; };
const card = opt('--card');
const record = opt('--record');
const marker = process.env.RELAY_FIXTURE_MARKER || '';
const dispatchId = process.env.RELAY_RESCUE_DISPATCH_ID || '';
if (!dispatchId) { console.error('missing RELAY_RESCUE_DISPATCH_ID'); process.exit(3); }
if (!marker) { console.error('missing RELAY_FIXTURE_MARKER'); process.exit(4); }
const seen = existsSync(marker) ? readFileSync(marker, 'utf8').split('\\n').filter(Boolean) : [];
if (seen.includes(dispatchId)) {
  console.error('DUPLICATE_DISPATCH_REFUSED ' + dispatchId);
  process.exit(9);
}
appendFileSync(marker, dispatchId + '\\n');
if (record) {
  writeFileSync(record, JSON.stringify({
    argv: [process.argv[1], ...argv],
    card,
    env: {
      RELAY_RESCUE_CARD: process.env.RELAY_RESCUE_CARD || '',
      RELAY_RESCUE_SNAPSHOT_REF: process.env.RELAY_RESCUE_SNAPSHOT_REF || '',
      RELAY_RESCUE_DISPATCH_ID: dispatchId,
      RELAY_RESCUE_TASK: process.env.RELAY_RESCUE_TASK || '',
      RELAY_RESCUE_MODEL: process.env.RELAY_RESCUE_MODEL || '',
      RELAY_RESCUE_ACCOUNT_ALIAS: process.env.RELAY_RESCUE_ACCOUNT_ALIAS || '',
    },
  }, null, 2) + '\\n');
}
process.stdout.write('FIXTURE_EXECUTED ' + dispatchId + '\\n');
`);
  FIXTURE = { dir, script };
  return FIXTURE;
};

const makeReceiver = (id, {
  versions = ['1.0.0'], nativeResume = false, mode = 'fresh', idempotentActions = null,
  env = {}, argvExtra = [],
} = {}) => ({
  id,
  title: id,
  harness: id,
  versions,
  ...(idempotentActions ? { idempotentActions } : {}),
  capabilities: { validateCard: true, buildInvocation: true, nativeResume },
  validateCard: (card) => {
    // 延迟 import,避免顶层重复加载。
    return globalThis.__relayValidateCard(card);
  },
  buildInvocation: (card, ctx) => ({
    argv: [
      process.execPath, fixturePaths().script,
      '--card', ctx.cardPath,
      ...(ctx.recordPath ? ['--record', ctx.recordPath] : []),
      ...argvExtra,
    ],
    cwd: '',
    env,
    mode,
    ...(mode === 'native' ? { nativeResumeRef: 'native-ref-fixture' } : {}),
  }),
});

const { relayRescue, probeSourceLiveness, listRescueBrief } = await import('../src/engines/rescue.mjs');
const { validateRescueCard } = await import('../src/engines/rescue-card.mjs');
globalThis.__relayValidateCard = validateRescueCard;

const engine = async (args) => {
  const r = await relayRescue(args);
  return { status: r.isError === true ? 1 : 0, text: (r.content || []).map((x) => x.text || '').join('\n') };
};

// 给卡片注入动作/交接策略,并同步 state.cardSha256(takeover 会按 hash 复核卡片)。
const patchCard = (repo, id, { actions, handoff } = {}) => {
  const p = path.join(cardDir(repo, id), 'card.json');
  const card = JSON.parse(read(p));
  if (actions) card.actions = actions;
  if (handoff) card.handoff = { ...card.handoff, ...handoff };
  const raw = `${JSON.stringify(card, null, 2)}\n`;
  writeFileSync(p, raw);
  const sp = path.join(cardDir(repo, id), 'state.json');
  const state = JSON.parse(read(sp));
  state.cardSha256 = sha256(Buffer.from(raw, 'utf8'));
  writeJson(sp, state);
  return card;
};

process.env.RELAY_RESCUE_TEST_PROFILES = '1';
process.env.RELAY_RESCUE_TEST_RECEIVERS = '1';

try {
  // ==========================================================================
  console.log('\n== 1. fresh argv 契约:引用卡片路径,不内联 prompt ==');
  // ==========================================================================
  {
    const repo = freshRepo('fresh');
    const src = mkTmp('fresh-src');
    makeMetaSource(repo, src, 'fresh-agent');
    const cap = await engine({ root: repo, action: 'capture', id: 'fresh-agent', confirm: true });
    ok(cap.status === 0, 'capture 成功', cap.text.slice(0, 500));
    const id = rescueIds(repo)[0] || '';
    const cardPath = path.join(cardDir(repo, id), 'card.json');
    const recordPath = path.join(mkTmp('fresh-record'), 'record.json');
    const marker = path.join(mkTmp('fresh-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-fresh', { env: { RELAY_FIXTURE_MARKER: marker } });
    const tk = await engine({
      root: repo, action: 'takeover', id, model: 'taker-fresh', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-fresh', receiverVersion: '1.0.0', account: 'acct-1',
      _receivers: [{ ...receiver, buildInvocation: (card, ctx) => receiver.buildInvocation(card, { ...ctx, recordPath }) }],
    });
    ok(tk.status === 0, 'takeover(receiver)成功', tk.text.slice(0, 600));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', 'fixture worker 完成', JSON.stringify(done));
    const rec = readJsonIfExists(recordPath);
    ok(!!rec, 'fixture 记录到执行现场', recordPath);
    ok(rec && rec.argv.some((a) => a.includes(cardPath)), 'argv 引用卡片路径', rec && rec.argv.join(' '));
    ok(rec && !rec.argv.some((a) => a.includes(PROMPT_MARKER)), 'argv 不含完整 prompt');
    ok(rec && rec.env.RELAY_RESCUE_CARD === rec.card && rec.card.endsWith(`${path.sep}card.json`),
      'env.RELAY_RESCUE_CARD = 卡片路径', rec && JSON.stringify({ env: rec.env.RELAY_RESCUE_CARD, arg: rec.card }));
    ok(rec && rec.env.RELAY_RESCUE_MODEL === 'taker-fresh', 'env.RELAY_RESCUE_MODEL = takeover model');
    ok(rec && rec.env.RELAY_RESCUE_ACCOUNT_ALIAS === 'acct-1', 'env.RELAY_RESCUE_ACCOUNT_ALIAS = account 参数');
    ok(rec && rec.env.RELAY_RESCUE_DISPATCH_ID === done.dispatchId, 'env.RELAY_RESCUE_DISPATCH_ID = dispatch.dispatchId');
    ok(done && done.receiver === 'fixture-fresh' && done.receiverVersion === '1.0.0',
      'dispatch 记录 receiver/receiverVersion', JSON.stringify(done));
    ok(done && done.model === 'taker-fresh' && done.accountAlias === 'acct-1' && done.mode === 'fresh',
      'dispatch 记录 model/accountAlias/mode', JSON.stringify(done));
    ok(done && typeof done.dispatchId === 'string' && done.dispatchId.length > 0
      && typeof done.idempotencyKey === 'string' && done.idempotencyKey.length > 0,
    'dispatch 记录 dispatchId/idempotencyKey', JSON.stringify(done));
    ok(done && ['alive', 'dead', 'unknown'].includes(done.sourceLiveness),
      'dispatch 记录 sourceLiveness', JSON.stringify(done));

    // 四元组身份 + 卡片重锚(Important #2):takeover 后卡片必须补齐接手侧身份与任务号,
    // state.cardSha256 必须指向新落盘字节,而不是旧卡 hash。
    const cardAfter = readCard(repo, id);
    const stateAfter = readState(repo, id);
    const tasksAfterTk = read(path.join(repo, 'TASKS.md'));
    const newTaskId = (tasksAfterTk.match(/^- \[ \] (T\d{3}) /m) || [])[1] || '';
    ok(cardAfter && cardAfter.receiver && cardAfter.receiver.harness === 'fixture-fresh'
      && cardAfter.receiver.profile === 'fixture-fresh' && cardAfter.receiver.model === 'taker-fresh'
      && cardAfter.receiver.accountAlias === 'acct-1' && cardAfter.receiver.mode === 'fresh'
      && cardAfter.receiver.version === '1.0.0',
    'takeover 后卡片补齐 receiver harness/version/profile/model/account/mode', JSON.stringify(cardAfter && cardAfter.receiver));
    ok(cardAfter && cardAfter.task.id === newTaskId && cardAfter.handoff.mode === 'fresh',
      'takeover 后卡片补齐 task.id 与 handoff.mode', JSON.stringify({ task: cardAfter && cardAfter.task, handoff: cardAfter && cardAfter.handoff }));
    ok(stateAfter && stateAfter.cardSha256 === sha256(Buffer.from(`${JSON.stringify(cardAfter, null, 2)}\n`, 'utf8')),
      'state.cardSha256 已按新卡片字节重锚', String(stateAfter && stateAfter.cardSha256).slice(0, 12));
    ok(/v2 卡片/.test(tk.text) && tk.text.includes(cardPath), 'takeover 输出包含卡片路径', tk.text.slice(0, 500));
    const shownV2 = await engine({ root: repo, action: 'show', id });
    ok(shownV2.status === 0 && /schema:v2/.test(shownV2.text) && /幂等键/.test(shownV2.text),
      'show 渲染 v2 卡片(含 schema 与幂等键)', shownV2.text.slice(0, 600));
    ok(shownV2.text.includes(cardPath), 'show 的接手说明包含卡片路径', shownV2.text.slice(-600));

    // 导出失效:卡片身份更新后,旧 handoff.json 必须被明确失效,不能留下 stale 导出。
    const exportRepo = freshRepo('fresh-export');
    const exportSrc = mkTmp('fresh-export-src');
    makeMetaSource(exportRepo, exportSrc, 'export-agent');
    await engine({ root: exportRepo, action: 'capture', id: 'export-agent', confirm: true });
    const exportId = rescueIds(exportRepo)[0] || '';
    const exported = await engine({ root: exportRepo, action: 'export', id: exportId, confirm: true });
    ok(exported.status === 0, '导出夹具生成 handoff.json', exported.text.slice(0, 400));
    const handoffPath = path.join(cardDir(exportRepo, exportId), 'handoff.json');
    ok(existsSync(handoffPath), '导出后 handoff.json 存在');
    const exportReceiver = makeReceiver('fixture-export', { env: {} });
    const exportTk = await engine({
      root: exportRepo, action: 'takeover', id: exportId, model: 'taker-export', confirm: true,
      acceptance: TAKEOVER_ACCEPTANCE, receiver: 'fixture-export', _receivers: [exportReceiver],
    });
    ok(exportTk.status === 0, '已导出卡片仍可 takeover', exportTk.text.slice(0, 500));
    ok(!existsSync(handoffPath), 'takeover 更新卡片后旧 handoff.json 已删除(明确失效)');
    ok((readState(exportRepo, exportId) || {}).export === null, 'state.export 已清空');
    ok(/handoff\.json/.test(exportTk.text) && /失效|export/.test(exportTk.text),
      'takeover 输出说明既有导出已失效', exportTk.text.slice(0, 800));
  }

  // ==========================================================================
  console.log('\n== 2. native 模式版本不匹配 → 拒绝并建议 fresh ==');
  // ==========================================================================
  {
    const repo = freshRepo('native');
    const src = mkTmp('native-src');
    makeMetaSource(repo, src, 'native-agent');
    await engine({ root: repo, action: 'capture', id: 'native-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    const mismatch = await engine({
      root: repo, action: 'takeover', id, model: 'taker-native', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-native', receiverVersion: '9.9.9', mode: 'native',
      _receivers: [makeReceiver('fixture-native', { versions: ['1.0.0'], nativeResume: true, mode: 'native' })],
    });
    ok(mismatch.status === 1, 'native 版本不匹配被拒绝', mismatch.text.slice(0, 600));
    ok(/9\.9\.9/.test(mismatch.text) && /1\.0\.0/.test(mismatch.text),
      '诊断点名请求版本与支持版本', mismatch.text.slice(0, 600));
    ok(/fresh/i.test(mismatch.text), '诊断建议改用 fresh', mismatch.text.slice(0, 600));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '拒绝时不启动 worker');
    ok((readState(repo, id) || {}).takeover === null, '拒绝时未写 takeover 状态');

    // native 必须锁定可验证版本:既没有 receiverVersion,卡片也没有 receiver.version → 拒绝。
    const noLock = await engine({
      root: repo, action: 'takeover', id, model: 'taker-native-nolock', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-native', mode: 'native',
      _receivers: [makeReceiver('fixture-native', { versions: ['1.0.0'], nativeResume: true, mode: 'native' })],
    });
    ok(noLock.status === 1, 'native 无版本锁被拒绝', noLock.text.slice(0, 600));
    ok(/native/i.test(noLock.text) && /版本|receiverVersion|version/i.test(noLock.text) && /fresh/i.test(noLock.text),
      '诊断要求版本锁并建议 fresh', noLock.text.slice(0, 600));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), 'native 无版本锁被拒时不启动 worker');
    ok((readState(repo, id) || {}).takeover === null, 'native 无版本锁被拒时未写 takeover 状态');

    const noNative = await engine({
      root: repo, action: 'takeover', id, model: 'taker-native2', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-no-native', receiverVersion: '1.0.0', mode: 'native',
      _receivers: [makeReceiver('fixture-no-native', { versions: ['1.0.0'], nativeResume: false })],
    });
    ok(noNative.status === 1 && /native/i.test(noNative.text) && /fresh/i.test(noNative.text),
      'receiver 不支持 native → 拒绝并建议 fresh', noNative.text.slice(0, 600));
  }

  // ==========================================================================
  console.log('\n== 3. liveness=alive 默认拒绝 takeover;force+confirm 才允许 ==');
  // ==========================================================================
  {
    const repo = freshRepo('alive');
    const src = mkTmp('alive-src');
    const profile = makeProbeSource(repo, src, 'probe-alive-agent', 'alive');
    const ck = await engine({ root: repo, action: 'checkpoint', id: 'probe-alive-agent', confirm: true, _profiles: [profile] });
    ok(ck.status === 0, 'checkpoint 接受 live 来源', ck.text.slice(0, 400));
    const id = rescueIds(repo)[0] || '';

    const show = await engine({ root: repo, action: 'show', id, _profiles: [profile] });
    ok(show.status === 0 && !/"action": "takeover"/.test(show.text),
      'show 对 alive 来源不推荐直接 takeover', show.text.slice(-700));
    ok(/alive/.test(show.text) && /force/.test(show.text), 'show 说明 alive 与 force 条件', show.text.slice(-700));

    const blocked = await engine({ root: repo, action: 'takeover', id, model: 'taker-alive', confirm: true, acceptance: TAKEOVER_ACCEPTANCE, _profiles: [profile] });
    ok(blocked.status === 1, 'alive 默认拒绝 takeover', blocked.text.slice(0, 600));
    ok(/alive|liveness/.test(blocked.text) && /force/.test(blocked.text),
      '拒绝信息说明 alive 与 force 条件', blocked.text.slice(0, 600));
    ok((readState(repo, id) || {}).takeover === null, '拒绝时未写 takeover 状态');

    const forceOnlyConfirmMissing = await engine({ root: repo, action: 'takeover', id, model: 'taker-alive', force: true, acceptance: TAKEOVER_ACCEPTANCE, _profiles: [profile] });
    ok(forceOnlyConfirmMissing.status === 1 && /confirm/.test(forceOnlyConfirmMissing.text),
      '仅 force 无 confirm 仍不写盘', forceOnlyConfirmMissing.text.slice(0, 400));

    const forced = await engine({ root: repo, action: 'takeover', id, model: 'taker-alive', confirm: true, force: true, acceptance: TAKEOVER_ACCEPTANCE, _profiles: [profile] });
    ok(forced.status === 0, 'force:true + confirm:true 允许 takeover', forced.text.slice(0, 400));
    ok((readState(repo, id) || {}).takeover?.model === 'taker-alive', '强制接管已写 takeover 状态');
  }

  // ==========================================================================
  console.log('\n== 4. liveness=unknown 不是 dead;自动派发需显式 force ==');
  // ==========================================================================
  {
    const repo = freshRepo('unknown');
    const src = mkTmp('unknown-src');
    const profile = makeProbeSource(repo, src, 'probe-unknown-agent', 'unknown');
    await engine({ root: repo, action: 'checkpoint', id: 'probe-unknown-agent', confirm: true, _profiles: [profile] });
    const id = rescueIds(repo)[0] || '';
    const marker = path.join(mkTmp('unknown-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-unknown', { env: { RELAY_FIXTURE_MARKER: marker } });

    const show = await engine({ root: repo, action: 'show', id, _profiles: [profile] });
    ok(show.status === 0 && !/"action": "takeover"/.test(show.text),
      'show 对 running+unknown 不推荐直接 takeover', show.text.slice(-700));
    ok(/unknown/.test(show.text) && /force/.test(show.text), 'show 说明 unknown 与 force 条件', show.text.slice(-700));

    const tk = await engine({
      root: repo, action: 'takeover', id, model: 'taker-unknown', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-unknown', _profiles: [profile], _receivers: [receiver],
    });
    ok(tk.status === 0, 'unknown 来源允许手动 takeover(不当作 dead 拒绝)', tk.text.slice(0, 600));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), 'unknown + 无 force:不自动派发');
    ok(/unknown/.test(tk.text) && /force/.test(tk.text), '输出说明自动派发需要 force', tk.text.slice(0, 800));

    const forced = await engine({
      root: repo, action: 'takeover', id, model: 'taker-unknown', confirm: true, force: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-unknown', _profiles: [profile], _receivers: [receiver],
    });
    ok(forced.status === 0, 'unknown + force 允许自动派发', forced.text.slice(0, 600));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', 'force 后 worker 完成', JSON.stringify(done));
    ok(done && done.sourceLiveness === 'unknown', 'dispatch.sourceLiveness=unknown(未伪造 dead)', JSON.stringify(done));
  }

  // ==========================================================================
  console.log('\n== 5. 幂等派发:同一卡片只启动一个 worker;夹具拒绝第二次执行 ==');
  // ==========================================================================
  {
    const repo = freshRepo('idem');
    const src = mkTmp('idem-src');
    makeMetaSource(repo, src, 'idem-agent');
    await engine({ root: repo, action: 'capture', id: 'idem-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    const marker = path.join(mkTmp('idem-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-idem', { env: { RELAY_FIXTURE_MARKER: marker } });
    const first = await engine({
      root: repo, action: 'takeover', id, model: 'taker-idem', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-idem', _receivers: [receiver],
    });
    ok(first.status === 0, '首次 takeover 成功', first.text.slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', '首次 worker 完成', JSON.stringify(done));
    ok(existsSync(marker) && read(marker).trim().split('\n').length === 1, '副作用只执行一次');
    const dispatchId = done && done.dispatchId;
    const beforeMtime = statSync(path.join(cardDir(repo, id), 'dispatch.json')).mtimeMs;

    const again = await engine({
      root: repo, action: 'takeover', id, model: 'taker-idem', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-idem', _receivers: [receiver],
    });
    await new Promise((r) => setTimeout(r, 300));
    const afterMtime = statSync(path.join(cardDir(repo, id), 'dispatch.json')).mtimeMs;
    ok(again.status === 0, '同 model 重复 takeover 幂等成功', again.text.slice(0, 500));
    ok(beforeMtime === afterMtime, '重复 takeover 未重写 dispatch.json(未启动第二个 worker)');
    ok(read(marker).trim().split('\n').length === 1, '重复 takeover 后副作用仍只执行一次');
    ok(/已有|不重复|已完成|completed/.test(again.text), '重复 takeover 输出说明未重复派发', again.text.slice(0, 800));

    // 即使有人拿同一个 dispatchId 直接重放,夹具也必须拒绝执行(不产生第二次副作用)。
    const replay = spawnSync(process.execPath, [fixturePaths().script, '--card', path.join(cardDir(repo, id), 'card.json')], {
      encoding: 'utf8',
      env: { ...process.env, RELAY_FIXTURE_MARKER: marker, RELAY_RESCUE_DISPATCH_ID: String(dispatchId) },
    });
    ok(replay.status === 9 && /DUPLICATE_DISPATCH_REFUSED/.test(`${replay.stderr}${replay.stdout}`),
      '同一 dispatchId 的第二次执行被夹具拒绝', `${replay.status}:${replay.stderr}`.slice(0, 500));
    ok(read(marker).trim().split('\n').length === 1, '夹具拒绝后副作用未再次发生');
  }

  // ==========================================================================
  console.log('\n== 6. outcome=unknown 的副作用默认阻止自动派发 ==');
  // ==========================================================================
  const unknownAction = (idempotent) => [{
    id: 'act-1', kind: 'tool', name: 'deploy', outcome: 'unknown', evidenceRef: '', idempotent,
  }];
  {
    const repo = freshRepo('unknown-action');
    const src = mkTmp('unknown-action-src');
    makeMetaSource(repo, src, 'action-agent');
    await engine({ root: repo, action: 'capture', id: 'action-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    patchCard(repo, id, { actions: unknownAction(false) });
    const marker = path.join(mkTmp('action-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-action', { env: { RELAY_FIXTURE_MARKER: marker } });

    const blocked = await engine({
      root: repo, action: 'takeover', id, model: 'taker-action', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-action', _receivers: [receiver],
    });
    ok(blocked.status === 0, '未知动作不阻止 takeover 本身', blocked.text.slice(0, 500));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '未知动作 + 无确认:不自动派发');
    ok(/unknown|未知/.test(blocked.text) && /副作用|动作|force|确认/.test(blocked.text),
      '输出说明未知副作用与确认条件', blocked.text.slice(0, 900));

    const forced = await engine({
      root: repo, action: 'takeover', id, model: 'taker-action', confirm: true, force: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-action', _receivers: [receiver],
    });
    ok(forced.status === 0, '用户显式 force 后允许派发', forced.text.slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', 'force 后 worker 执行', JSON.stringify(done));
    ok(existsSync(marker), 'force 后副作用执行');
  }
  {
    const repo = freshRepo('idempotent-action');
    const src = mkTmp('idempotent-action-src');
    makeMetaSource(repo, src, 'idem-action-agent');
    await engine({ root: repo, action: 'capture', id: 'idem-action-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    patchCard(repo, id, { actions: unknownAction(false) });
    const marker = path.join(mkTmp('idem-action-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-idem-action', {
      env: { RELAY_FIXTURE_MARKER: marker }, idempotentActions: ['act-1'],
    });
    const tk = await engine({
      root: repo, action: 'takeover', id, model: 'taker-idem-action', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-idem-action', _receivers: [receiver],
    });
    ok(tk.status === 0, 'receiver 声明动作幂等 → takeover 成功', tk.text.slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed' && existsSync(marker),
      'receiver 声明幂等后无需 force 即派发', JSON.stringify(done));
  }
  {
    const repo = freshRepo('replay-policy');
    const src = mkTmp('replay-policy-src');
    makeMetaSource(repo, src, 'replay-agent');
    await engine({ root: repo, action: 'capture', id: 'replay-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    patchCard(repo, id, { actions: unknownAction(false), handoff: { replayPolicy: 'allowed' } });
    const marker = path.join(mkTmp('replay-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-replay', { env: { RELAY_FIXTURE_MARKER: marker } });
    const tk = await engine({
      root: repo, action: 'takeover', id, model: 'taker-replay', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-replay', _receivers: [receiver],
    });
    ok(tk.status === 0, 'handoff.replayPolicy=allowed → takeover 成功', tk.text.slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed' && existsSync(marker),
      '卡片声明可重放后无需 force 即派发', JSON.stringify(done));
  }
  {
    const repo = freshRepo('action-idempotent');
    const src = mkTmp('action-idempotent-src');
    makeMetaSource(repo, src, 'self-idem-agent');
    await engine({ root: repo, action: 'capture', id: 'self-idem-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    patchCard(repo, id, { actions: unknownAction(true) });
    const marker = path.join(mkTmp('self-idem-marker'), 'executed.txt');
    const receiver = makeReceiver('fixture-self-idem', { env: { RELAY_FIXTURE_MARKER: marker } });
    const tk = await engine({
      root: repo, action: 'takeover', id, model: 'taker-self-idem', confirm: true, acceptance: TAKEOVER_ACCEPTANCE,
      receiver: 'fixture-self-idem', _receivers: [receiver],
    });
    const done = await waitDispatch(repo, id, 'completed');
    ok(tk.status === 0 && done && done.status === 'completed' && existsSync(marker),
      '动作自身 idempotent=true → 无需 force 即派发', JSON.stringify(done));
  }

  // ==========================================================================
  console.log('\n== 7. legacy autoLaunch:v2 卡不可校验必须 fail-closed;v1 无锚点保持兼容 ==');
  // ==========================================================================
  const setAutoLaunch = (repo, autoLaunch) => {
    const p = path.join(repo, '.relay', 'manifest.json');
    const mf = JSON.parse(read(p));
    mf.rescue = { ...(mf.rescue || {}), autoLaunch };
    writeFileSync(p, JSON.stringify(mf, null, 2) + '\n');
  };
  const autoWorker = () => {
    const d = mkTmp('auto-worker');
    const script = path.join(d, 'auto-worker.mjs');
    writeFileSync(script, `import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], 'ran\\n');\n`);
    return script;
  };
  const autoLaunchFor = (repo, marker) => setAutoLaunch(repo, {
    enabled: true,
    command: [process.execPath, autoWorker(), marker],
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  {
    // (a) v2 state + 卡片被改动(hash 不一致):绝不能把载入失败当成「没有未知动作」而放行派发。
    const repo = freshRepo('legacy-tamper');
    const src = mkTmp('legacy-tamper-src');
    makeMetaSource(repo, src, 'tamper-agent');
    await engine({ root: repo, action: 'capture', id: 'tamper-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    const marker = path.join(mkTmp('legacy-tamper-marker'), 'ran.txt');
    autoLaunchFor(repo, marker);
    const cardPath = path.join(cardDir(repo, id), 'card.json');
    writeFileSync(cardPath, `${read(cardPath)} `);
    const tk = await engine({ root: repo, action: 'takeover', id, model: 'taker-tamper', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 1, '卡片被改动 → takeover 直接拒绝(fail-closed)', tk.text.slice(0, 500));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), 'v2 卡 hash 不一致 + autoLaunch:不派发');
    ok(!existsSync(marker), 'v2 卡 hash 不一致:副作用未执行');
    ok((readState(repo, id) || {}).takeover === null, 'v2 卡 hash 不一致:未写 takeover 状态');
    ok(/卡片|校验|不可|改动|card/i.test(tk.text), '输出可见 card 校验 blocker', tk.text.slice(0, 900));
  }
  {
    // (b) v2 state + 卡片是非法 JSON(hash 与 state 一致,走到解析失败分支)。
    const repo = freshRepo('legacy-malformed');
    const src = mkTmp('legacy-malformed-src');
    makeMetaSource(repo, src, 'malformed-agent');
    await engine({ root: repo, action: 'capture', id: 'malformed-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    const marker = path.join(mkTmp('legacy-malformed-marker'), 'ran.txt');
    autoLaunchFor(repo, marker);
    const cardPath = path.join(cardDir(repo, id), 'card.json');
    const badRaw = '{ not a valid card\n';
    writeFileSync(cardPath, badRaw);
    const statePath = path.join(cardDir(repo, id), 'state.json');
    const state = JSON.parse(read(statePath));
    state.cardSha256 = sha256(Buffer.from(badRaw, 'utf8'));
    writeJson(statePath, state);
    const tk = await engine({ root: repo, action: 'takeover', id, model: 'taker-malformed', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 1, '非法卡片 → takeover 直接拒绝(fail-closed)', tk.text.slice(0, 500));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), 'v2 卡非法 JSON + autoLaunch:不派发');
    ok(!existsSync(marker), 'v2 卡非法 JSON:副作用未执行');
    ok((readState(repo, id) || {}).takeover === null, 'v2 卡非法 JSON:未写 takeover 状态');
    ok(/卡片|JSON|校验|不可/i.test(tk.text), '输出可见卡片解析 blocker', tk.text.slice(0, 900));
  }
  {
    // (c) v1 state(无 cardFile/cardSha256 锚点):legacy autoLaunch 不因缺 v2 卡片被阻断。
    const repo = freshRepo('legacy-v1');
    const src = mkTmp('legacy-v1-src');
    makeMetaSource(repo, src, 'v1-agent');
    await engine({ root: repo, action: 'capture', id: 'v1-agent', confirm: true });
    const id = rescueIds(repo)[0] || '';
    const marker = path.join(mkTmp('legacy-v1-marker'), 'ran.txt');
    autoLaunchFor(repo, marker);
    const cardPath = path.join(cardDir(repo, id), 'card.json');
    rmSync(cardPath, { force: true });
    const statePath = path.join(cardDir(repo, id), 'state.json');
    const state = JSON.parse(read(statePath));
    // 真实 v1 state 没有 version:2,也没有任何卡片锚点;把三者一起还原成 v1 形态。
    state.version = 1;
    delete state.cardFile;
    delete state.cardSha256;
    writeJson(statePath, state);
    const tk = await engine({ root: repo, action: 'takeover', id, model: 'taker-v1', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 0, 'v1 无卡片锚点:takeover 成功', tk.text.slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', 'v1 无卡片锚点:legacy autoLaunch 保持可用', JSON.stringify(done));
    ok(existsSync(marker), 'v1 无卡片锚点:副作用正常执行');
  }
  {
    // (d) v2 锚点被删除/篡改:不能降级成 v1 绕过卡片 hash 与 unknown-action 闸门。
    //     三个变体都必须拒绝 takeover,且不派发、不写 state.takeover。
    const tamperAnchor = async (tag, mutate) => {
      const repo = freshRepo(tag);
      const src = mkTmp(`${tag}-src`);
      makeMetaSource(repo, src, `${tag}-agent`);
      await engine({ root: repo, action: 'capture', id: `${tag}-agent`, confirm: true });
      const id = rescueIds(repo)[0] || '';
      const marker = path.join(mkTmp(`${tag}-marker`), 'ran.txt');
      autoLaunchFor(repo, marker);
      const sp = path.join(cardDir(repo, id), 'state.json');
      const state = JSON.parse(read(sp));
      mutate(state);
      writeJson(sp, state);
      const tk = await engine({ root: repo, action: 'takeover', id, model: `${tag}-taker`, confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
      return { tk, repo, id, marker };
    };
    {
      const { tk, repo, id, marker } = await tamperAnchor('anchor-missing-sha', (s) => { delete s.cardSha256; });
      ok(tk.status === 1 && /卡片|sha256|锚点/i.test(tk.text), 'v2 state 删除 cardSha256 → takeover 拒绝', tk.text.slice(0, 500));
      ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')) && !existsSync(marker),
        'v2 state 删除 cardSha256 → 不派发');
      ok((readState(repo, id) || {}).takeover === null, 'v2 state 删除 cardSha256 → 未写 takeover');
    }
    {
      const { tk, repo, id, marker } = await tamperAnchor('anchor-deleted', (s) => {
        delete s.cardFile;
        delete s.cardSha256;
      });
      ok(tk.status === 1 && /卡片|锚点|v2/i.test(tk.text),
        'v2 state(version=2)删除全部锚点 → 仍 fail-closed,不降级为 v1', tk.text.slice(0, 500));
      ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')) && !existsSync(marker),
        'v2 state 删除全部锚点 → 不派发');
      ok((readState(repo, id) || {}).takeover === null, 'v2 state 删除全部锚点 → 未写 takeover');
    }
    {
      const { tk, repo, id, marker } = await tamperAnchor('anchor-path', (s) => { s.cardFile = '../../evil.json'; });
      ok(tk.status === 1 && /cardFile|文件名|安全/i.test(tk.text),
        'state.cardFile 路径逃逸 → takeover 拒绝', tk.text.slice(0, 500));
      ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')) && !existsSync(marker),
        'state.cardFile 路径逃逸 → 不派发');
    }
  }

  // ==========================================================================
  console.log('\n== 8. session 简报:密钥型 agentId 在引擎边界前脱敏 ==');
  // ==========================================================================
  {
    const repo = freshRepo('brief-redact');
    const src = mkTmp('brief-redact-src');
    const KEY = `sk-or-v1-${'C'.repeat(32)}`;
    makeMetaSource(repo, src, `leak-${KEY}`);
    const cap = await engine({ root: repo, action: 'capture', id: `leak-${KEY}`, confirm: true });
    ok(cap.status === 0, '简报夹具 capture 成功', cap.text.slice(0, 400));
    const brief = await listRescueBrief(repo);
    const raw = JSON.stringify(brief);
    ok(brief.pending.length === 1, '简报列出待接力卡', raw.slice(0, 400));
    ok(!raw.includes(KEY), '简报对象不含密钥原文(agentId/sourcePath/cwd/evidence 均已脱敏)', raw.slice(0, 600));
    ok(/REDACTED/.test(String(brief.pending[0] && brief.pending[0].agentId)),
      '简报 agentId 保留可见脱敏标记', String(brief.pending[0] && brief.pending[0].agentId));
  }

  // ==========================================================================
  console.log('\n== 8b. probeSourceLiveness 永远向 unknown 失败,不向 dead ==');
  // ==========================================================================
  {
    const noProbe = await probeSourceLiveness({ id: 'none' }, {});
    ok(noProbe.state === 'unknown' && Array.isArray(noProbe.evidence), '无探针 → unknown');
    const thrown = await probeSourceLiveness({ id: 'boom', probeLiveness: async () => { throw new Error('probe exploded'); } }, {});
    ok(thrown.state === 'unknown' && thrown.evidence.some((e) => /probe exploded/.test(e)), '探针抛错 → unknown + 证据');
    const garbage = await probeSourceLiveness({ id: 'junk', probeLiveness: async () => ({ state: 'zombie' }) }, {});
    ok(garbage.state === 'unknown', '探针返回无法识别的状态 → unknown');
    const dead = await probeSourceLiveness({ id: 'dead', probeLiveness: async () => ({ state: 'dead', evidence: ['no pid'] }) }, {});
    ok(dead.state === 'dead' && dead.evidence[0] === 'no pid', '显式 dead 保留');
  }
} finally {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
}

console.log(`\n== 汇总:${pass} 通过,${fail} 失败 ==`);
process.exitCode = fail ? 1 : 0;
