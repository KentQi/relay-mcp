#!/usr/bin/env node
// T081 冒烟:relay rescue 的 Capture/Checkpoint、receipt 级证据、工作树归属与导出。
// 红线:
//   1) receipt-only 编号只存在于工具回执里也必须进入卡片:callId、行范围、sha256、有界脱敏摘要;
//   2) 未提交现场必须进入快照,卡片记录快照内容 sha256(与 git diff 输出逐字节一致);
//   3) render 必须展示 receipt(编号、callId、行范围),完整内容仍由已校验 transcript 承载;
//   4) checkpoint 接受 live/complete 来源、不写 takeover;capture 仍拒绝 complete/alive;
//   5) 工作树归属 dedicated/shared/unknown 由 registry 决定,读不到就 unknown,不猜测;
//      显式 source 必须标 ownership=explicit 并提示归属未自动核验;
//   6) running + liveness=alive 不得列为可抢救;unknown 只报告并标注不自动派发;
//   7) SQLite discover 必须应用 maxAgeMs(回归);
//   8) 工作树被 cleanup 后 capture 必须明确失败,不伪造现场;
//   9) export 从已校验卡片写 handoff.json 并把 hash 记进 state;读回篡改必须 fail-closed。
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from './fixtures/optional-node-sqlite.mjs';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(RELAY, 'src', 'cli.mjs');
const FIXTURES = path.join(RELAY, 'scripts', 'fixtures', 'rescue');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + String(extra).slice(0, 700) : ''}`); }
};
const tmpDirs = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `relay-rescue-checkpoint-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const cli = (root, tool, args = {}, env = {}) => spawnSync(
  process.execPath,
  [CLI, tool, '--root', root, '--json', JSON.stringify(args)],
  { encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } },
);
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60000 });
const gitOut = (cwd, ...args) => (git(cwd, ...args).stdout || '').trim();
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const read = (p) => readFileSync(p, 'utf8');
const writeJson = (p, v) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const freshRepo = (tag, name) => {
  const dir = mkTmp(tag);
  const r = cli(dir, 'relay_init', { name: name || `checkpoint ${tag}` });
  if (r.status !== 0) throw new Error(`relay_init 失败:${out(r).slice(0, 800)}`);
  return dir;
};
const rescueRootOf = (controlRoot) => path.join(controlRoot, '.relay', 'rescue');
const rescueIds = (controlRoot) => (
  existsSync(rescueRootOf(controlRoot))
    ? readdirSync(rescueRootOf(controlRoot)).filter((n) => !n.startsWith('.')).sort()
    : []
);
const cardDir = (root, id) => path.join(rescueRootOf(root), id);
const readJsonIfExists = (p) => {
  try { return JSON.parse(read(p)); } catch { return null; }
};
const readCard = (root, id) => (id ? readJsonIfExists(path.join(cardDir(root, id), 'card.json')) : null);
const readState = (root, id) => (id ? readJsonIfExists(path.join(cardDir(root, id), 'state.json')) : null);
const setRescueSources = (root, sources, profiles = null) => {
  const p = path.join(root, '.relay', 'manifest.json');
  const mf = JSON.parse(read(p));
  mf.rescue = { ...(mf.rescue || {}), sources };
  if (profiles) mf.rescue.profiles = profiles;
  writeFileSync(p, JSON.stringify(mf, null, 2) + '\n');
};
const copyFixture = (name, destRoot, vars) => {
  const src = path.join(FIXTURES, name);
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
  };
  walk('');
};

const { relayRescue, attributeWorkspace } = await import('../src/engines/rescue.mjs');
const cardMod = await import('../src/engines/rescue-card.mjs');
const { validateRescueCard, renderRescueCard } = cardMod;
const { parseWithFieldMap } = await import('../src/engines/rescue-profiles.mjs');

const engine = async (args) => {
  const r = await relayRescue(args);
  return { status: r.isError === true ? 1 : 0, text: (r.content || []).map((x) => x.text || '').join('\n') };
};

// 夹具里的两段完整工具回执内容(sha256 必须覆盖**完整**不可信内容,而不是摘要)。
const RECEIPT1_FULL = 'RECEIPT_ID=ONLY-IN-RECEIPT-42\nproof line 1';
const RECEIPT2_FULL = 'wrote src/receipt-proof.txt\nAPI_KEY=sk-ant-api03-DDDDDDDDDDDDDDDDDDDDDDDDDD\nOR_KEY=sk-or-v1-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
const CC_SPEC = { id: 'cc-ref', title: 'reference jsonl', kind: 'jsonl-message', filePattern: '^agent-(.+)\\.jsonl$' };

try {
  // ==========================================================================
  console.log('\n== 1. receipt-only:checkpoint 卡片保留只存在于回执里的编号 ==');
  // ==========================================================================
  const repo = freshRepo('receipt', 'receipt evidence');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  writeFileSync(path.join(repo, 'src', 'base.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@l', 'commit', '-qm', 'base work');
  const HOME = mkTmp('receipt-home');
  copyFixture('receipt-only', path.join(HOME, 'receipt'), { ROOT: repo });
  const transcriptSrc = path.join(HOME, 'receipt', 'agents', 'sess-receipt', 'agent-receipt-only.jsonl');
  setRescueSources(repo, [{ profile: 'cc-ref', root: path.join(HOME, 'receipt', 'agents') }], [CC_SPEC]);
  // A 留下的未提交现场:文件被改但从未 commit。
  writeFileSync(path.join(repo, 'src', 'receipt-proof.txt'), 'proof from dead agent\n');

  const ck = await engine({ root: repo, action: 'checkpoint', id: 'receipt-only', confirm: true, task: 'T900' });
  ok(ck.status === 0, 'checkpoint 成功(中止来源)', ck.text);
  ok(/下一步:.*takeover/.test(ck.text) && !/不要直接 takeover/.test(ck.text),
    '普通中断来源仍给出 takeover 下一步', ck.text.slice(-500));
  ok(/## 安全警告/.test(ck.text), '人读输出展示卡片里的安全警告');
  const ids1 = rescueIds(repo);
  ok(ids1.length === 1, 'checkpoint 恰好落下一张接力单', ids1.join(','));
  const ckId = ids1[0] || '';
  const ckState = ckId ? readState(repo, ckId) : null;
  const ckCard = ckId ? readCard(repo, ckId) : null;
  ok(!!ckState && ckState.cardFile === 'card.json' && /^[0-9a-f]{64}$/.test(ckState.cardSha256 || ''),
    'state 记录 v2 卡片文件与 sha256', JSON.stringify(ckState && { cardFile: ckState.cardFile, cardSha256: ckState.cardSha256 }));
  ok(ckState && ckState.takeover === null, 'checkpoint 不写 takeover 状态', JSON.stringify(ckState && ckState.takeover));
  ok(ckId && !existsSync(path.join(cardDir(repo, ckId), 'takeover.lock')), 'checkpoint 不加接力锁');
  ok(ckCard && validateRescueCard(ckCard).ok, '卡片通过 v2 校验', ckCard ? validateRescueCard(ckCard).errors.join(';') : 'no card');

  const receipts = (ckCard && ckCard.evidence && ckCard.evidence.receipts) || [];
  const r1 = receipts.find((x) => x.callId === 'call-receipt-1');
  ok(!!r1, 'receipt 按 callId 记录(call-receipt-1)', JSON.stringify(receipts.map((x) => x.callId)));
  ok(r1 && r1.tool === 'Bash' && r1.status === 'succeeded', 'receipt 记录工具与状态', JSON.stringify(r1));
  ok(r1 && r1.excerpt.includes('ONLY-IN-RECEIPT-42'), '编号只存在于工具回执也进入卡片摘要', r1 && r1.excerpt);
  ok(r1 && r1.lineStart === 2 && r1.lineEnd === 3, 'receipt 行范围 = tool_use 行 .. 结果行', r1 && `L${r1.lineStart}-L${r1.lineEnd}`);
  ok(r1 && r1.sha256 === sha256(RECEIPT1_FULL), 'receipt sha256 覆盖完整回执内容', r1 && r1.sha256);
  const r2 = receipts.find((x) => x.callId === 'call-receipt-2');
  ok(!!r2 && r2.tool === 'Write', '第二个 receipt 记录 Write 工具', JSON.stringify(r2));
  ok(r2 && r2.sha256 === sha256(RECEIPT2_FULL), 'receipt2 sha256 覆盖含密钥的完整内容', r2 && r2.sha256);
  ok(r2 && !r2.excerpt.includes('sk-ant-api03-DDDD') && /REDACTED/.test(r2.excerpt),
    'receipt 摘要落盘前脱敏(Anthropic 形态)', r2 && r2.excerpt);
  ok(r2 && !r2.excerpt.includes('sk-or-v1-EEEE') && /\[REDACTED:OpenRouter key:/.test(r2.excerpt),
    'OpenRouter 形态密钥同样在 receipt 摘要中脱敏(复用卡片级规则)', r2 && r2.excerpt);
  const cardText = JSON.stringify(ckCard);
  ok(!cardText.includes('sk-ant-api03-DDDDDDDDDDDDDDDDDDDDDDDDDD')
    && !cardText.includes('sk-or-v1-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE'),
    '卡片任何字段都不含原始密钥(Anthropic/OpenRouter)');

  ok(ckCard && !String(ckCard.evidence.transcript.excerpt || '').includes('ONLY-IN-RECEIPT-42'),
    'assistant 文本/transcript 摘要不含该编号(只存在于回执)', ckCard && ckCard.evidence.transcript.excerpt);
  ok(ckCard && ckCard.evidence.transcript.lineCount === 6, 'transcript 行数记录正确', ckCard && ckCard.evidence.transcript.lineCount);

  // 快照:未提交文件必须进入现场,卡片 sha256 与 git diff 输出逐字节绑定。
  ok(ckState && /^refs\/relay\/rescue\//.test(ckState.snapshotRef || ''), 'checkpoint 生成工作区快照 ref', ckState && ckState.snapshotRef);
  const diffNames = ckState && ckState.snapshotRef
    ? gitOut(repo, 'diff', '--name-only', 'HEAD', ckState.snapshotRef)
    : '';
  ok(/src\/receipt-proof\.txt/.test(diffNames), '快照 diff 包含未提交改动的文件', diffNames);
  const snapshotDiffSha = ckState && ckState.snapshotRef
    ? sha256(git(repo, 'diff', '--no-color', ckCard.workspace.headSha, ckState.snapshotSha).stdout || '')
    : '';
  ok(ckCard && ckCard.evidence.snapshot.ref === ckState.snapshotRef, '卡片记录快照 ref');
  ok(ckCard && ckCard.evidence.snapshot.sha256 === snapshotDiffSha,
    '快照 sha256 = git diff HEAD..快照 的 sha256(内容证据)', ckCard && `${ckCard.evidence.snapshot.sha256} vs ${snapshotDiffSha}`);
  ok(ckCard && ckCard.workspace.changedPaths.includes('src/receipt-proof.txt'), '卡片记录未提交变更路径', JSON.stringify(ckCard && ckCard.workspace.changedPaths));

  const rendered = ckCard ? renderRescueCard(ckCard) : '';
  ok(/ONLY-IN-RECEIPT-42/.test(rendered), 'render 展示 receipt 摘要里的编号');
  ok(/call-receipt-1/.test(rendered) && /L2-L3/.test(rendered), 'render 展示 callId 与行范围');
  ok(/工具回执/.test(rendered), 'render 有工具回执小节');

  // ==========================================================================
  console.log('\n== 2. capture 同样产出 receipt 证据;checkpoint 接受 complete,capture 拒绝 ==');
  // ==========================================================================
  const cap = await engine({ root: repo, action: 'capture', id: 'receipt-only', confirm: true, task: 'T901', note: 'capture card' });
  ok(cap.status === 0, 'capture 成功', cap.text);
  const capId = rescueIds(repo).find((x) => x !== ckId) || '';
  const capCard = capId ? readCard(repo, capId) : null;
  ok(capCard && (capCard.evidence.receipts || []).some((x) => x.excerpt.includes('ONLY-IN-RECEIPT-42')),
    'capture 卡片同样保留 receipt-only 编号', capId);
  ok(capCard && capCard.evidence.snapshot.ref && capCard.evidence.snapshot.sha256, 'capture 卡片记录快照 ref + sha256');

  const completeDir = path.join(HOME, 'complete', 'agents', 'sess-complete');
  mkdirSync(completeDir, { recursive: true });
  writeFileSync(path.join(completeDir, 'agent-complete.jsonl'), [
    JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'sess-complete', agentId: 'complete', isSidechain: true, cwd: repo, timestamp: '2026-12-02T00:00:00.000Z', message: { role: 'user', content: '任务' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: 'sess-complete', agentId: 'complete', isSidechain: true, cwd: repo, timestamp: '2026-12-02T00:00:10.000Z', message: { role: 'assistant', model: 'fixture', stop_reason: 'end_turn', content: [{ type: 'text', text: '完成。' }] } }),
  ].join('\n') + '\n');
  setRescueSources(repo, [
    { profile: 'cc-ref', root: path.join(HOME, 'receipt', 'agents') },
    { profile: 'cc-ref', root: path.join(HOME, 'complete', 'agents') },
  ], [CC_SPEC]);
  const capComplete = await engine({ root: repo, action: 'capture', id: 'complete', confirm: true });
  ok(capComplete.status === 1 && /正常完成/.test(capComplete.text), 'capture 仍拒绝正常完成来源', capComplete.text.slice(0, 400));
  const ckComplete = await engine({ root: repo, action: 'checkpoint', id: 'complete', confirm: true, note: 'complete checkpoint' });
  ok(ckComplete.status === 0, 'checkpoint 接受正常完成来源', ckComplete.text.slice(0, 400));
  const completeId = rescueIds(repo).find((x) => x !== ckId && x !== capId) || '';
  const completeCard = completeId ? readCard(repo, completeId) : null;
  ok(completeCard && completeCard.interruption.kind === 'complete', 'complete 卡片记录 interruption.kind=complete',
    completeCard && completeCard.interruption.kind);

  // ==========================================================================
  console.log('\n== 3. attributeWorkspace:dedicated / shared / unknown(不猜测)==');
  // ==========================================================================
  if (typeof attributeWorkspace !== 'function') {
    ok(false, 'attributeWorkspace 已从引擎导出');
  } else {
    writeFileSync(path.join(repo, 'src', 'attr-dirty.txt'), 'dirty for attribution\n');
    const head40 = gitOut(repo, 'rev-parse', 'HEAD');
    const rec = (task, p) => ({ task, path: p, branch: `relay/${task}`, baseSha: head40, status: 'active' });
    const dedicated = await attributeWorkspace({
      controlRoot: repo, executionRoot: repo, task: 'T900', registry: { worktrees: [rec('T900', '.')] },
    });
    ok(dedicated.mode === 'dedicated', '单条本任务活跃记录 → dedicated', JSON.stringify(dedicated));
    ok(dedicated.changedPaths.includes('src/receipt-proof.txt') && dedicated.changedPaths.includes('src/attr-dirty.txt'),
      'dedicated 归属同时列出全部变更路径', JSON.stringify(dedicated.changedPaths));
    const shared = await attributeWorkspace({
      controlRoot: repo, executionRoot: repo, task: 'T900',
      registry: { worktrees: [rec('T900', '.'), rec('T901', '.')] },
    });
    ok(shared.mode === 'shared', '两个活跃任务共用同一工作树 → shared', JSON.stringify(shared));
    ok(shared.warnings.length > 0 && shared.warnings.some((w) => /共用|shared|归属/.test(w)), 'shared 携带警告');
    const mismatch = await attributeWorkspace({
      controlRoot: repo, executionRoot: repo, task: 'T900', registry: { worktrees: [rec('T999', '.')] },
    });
    ok(mismatch.mode === 'shared' && mismatch.warnings.length > 0, '工作树登记给别的任务 → shared + 警告', JSON.stringify(mismatch));
    const unknown = await attributeWorkspace({ controlRoot: repo, executionRoot: repo, task: 'T900', registry: null });
    ok(unknown.mode === 'unknown' && unknown.warnings.some((w) => /无法|不可读|未知|unknown/i.test(w)),
      'registry 不可读 → unknown + 警告,不猜测', JSON.stringify(unknown));
    const corrupt = await attributeWorkspace({
      controlRoot: repo, executionRoot: repo, task: 'T900', registry: { worktrees: 'not-an-array' },
    });
    ok(corrupt.mode === 'unknown', 'registry 形状损坏 → unknown', JSON.stringify(corrupt));
    const noMatch = await attributeWorkspace({
      controlRoot: repo, executionRoot: path.join(tmpdir(), 'not-a-managed-worktree'), task: 'T900',
      registry: { worktrees: [rec('T900', '.')] },
    });
    ok(noMatch.mode === 'unknown', 'executionRoot 未登记 → unknown(不猜成 dedicated)', JSON.stringify(noMatch));
  }

  // ==========================================================================
  console.log('\n== 4. 专用 worktree 归属、显式 source 归属提示、cleanup 后 capture 失败 ==');
  // ==========================================================================
  {
    const wtRepo = freshRepo('wt', 'worktree attribution');
    mkdirSync(path.join(wtRepo, 'src'), { recursive: true });
    writeFileSync(path.join(wtRepo, 'src', 'base.txt'), 'base\n');
    git(wtRepo, 'add', '-A');
    git(wtRepo, '-c', 'user.name=t', '-c', 'user.email=t@l', 'commit', '-qm', 'base');
    const wtPath = path.join(wtRepo, '.relay', 'worktrees', 'T900');
    const addWt = git(wtRepo, 'worktree', 'add', '-b', 'relay/T900', wtPath, 'HEAD');
    ok(addWt.status === 0, '创建任务级 worktree', `${addWt.stdout}${addWt.stderr}`);
    const head40 = gitOut(wtRepo, 'rev-parse', 'HEAD');
    writeJson(path.join(wtRepo, '.relay', 'worktrees.json'), {
      version: 1,
      worktrees: [{ task: 'T900', path: '.relay/worktrees/T900', branch: 'relay/T900', baseSha: head40, status: 'active', createdAt: new Date().toISOString() }],
    });
    const H = mkTmp('wt-home');
    copyFixture('receipt-only', path.join(H, 'receipt'), { ROOT: wtPath });
    const wtTranscript = path.join(H, 'receipt', 'agents', 'sess-receipt', 'agent-receipt-only.jsonl');
    mkdirSync(path.join(wtPath, 'src'), { recursive: true });
    writeFileSync(path.join(wtPath, 'src', 'receipt-proof.txt'), 'proof from dead agent\n');

    const ck = await engine({
      root: wtPath, action: 'checkpoint', id: 'receipt-only', source: wtTranscript, confirm: true, task: 'T900',
    });
    ok(ck.status === 0, '在专用 worktree 内 checkpoint 成功', ck.text.slice(0, 500));
    ok(/不要直接 takeover/.test(ck.text) && !/"action": "takeover"/.test(ck.text),
      '显式来源不无条件推荐 takeover(归属未核验)', ck.text.slice(-700));
    ok(/未自动核验/.test(ck.text), '人读输出展示「归属未自动核验」警告');
    const wtIds = rescueIds(wtRepo);
    const wtId = wtIds.find((x) => !ids1.includes(x) && x !== capId && x !== completeId) || wtIds[0] || '';
    const wtCard = wtId ? readCard(wtRepo, wtId) : null;
    const wtState = wtId ? readState(wtRepo, wtId) : null;
    ok(wtCard && wtCard.workspace.attribution === 'dedicated', 'registry 命中的任务 worktree → dedicated',
      wtCard && wtCard.workspace.attribution);
    ok(wtCard && wtCard.source.ownership === 'explicit', '显式 source → ownership=explicit', wtCard && wtCard.source.ownership);
    ok(wtCard && (wtCard.handoff.warnings || []).some((w) => /未自动核验|显式指定/.test(w)),
      '显式来源携带「归属未自动核验」警告', wtCard && JSON.stringify(wtCard.handoff.warnings));
    ok(wtCard && renderRescueCard(wtCard).includes('未自动核验'), 'render 明示显式来源归属未自动核验');
    ok(wtState && wtState.takeover === null && !existsSync(path.join(cardDir(wtRepo, wtId), 'takeover.lock')),
      'checkpoint 不写 takeover、不加锁');
    ok(wtCard && wtCard.workspace.changedPaths.includes('src/receipt-proof.txt'), '专用 worktree 的未提交变更进入卡片');

    // 模拟 worktree cleanup:现场目录被移除后,capture 必须明确失败,不能拍出「干净」的假现场。
    const beforeIds = rescueIds(wtRepo);
    const rmWt = git(wtRepo, 'worktree', 'remove', '--force', wtPath);
    ok(rmWt.status === 0 && !existsSync(wtPath), 'worktree 已被 cleanup(目录消失)', `${rmWt.stdout}${rmWt.stderr}`);
    const afterCleanup = await engine({
      root: wtRepo, action: 'capture', id: 'receipt-only', source: wtTranscript, confirm: true, note: 'after cleanup',
    });
    ok(afterCleanup.status === 1 && /现场|工作树|不存在|已消失|清理/.test(afterCleanup.text),
      'cleanup 后 capture 明确失败(不伪造现场)', afterCleanup.text.slice(0, 600));
    ok(JSON.stringify(rescueIds(wtRepo)) === JSON.stringify(beforeIds), '失败时没有落下新接力单');
  }

  // ==========================================================================
  console.log('\n== 5. running + liveness:alive 不可抢救,unknown 只报告不自动派发 ==');
  // ==========================================================================
  {
    const liveRepo = freshRepo('liveness', 'liveness');
    const srcDir = mkTmp('liveness-src');
    const mkJsonl = (agentId) => {
      writeFileSync(path.join(srcDir, `${agentId}.jsonl`), [
        JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 's-live', agentId, cwd: liveRepo, timestamp: '2026-12-02T00:00:00.000Z', message: { role: 'user', content: '任务' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: 's-live', agentId, cwd: liveRepo, timestamp: '2026-12-02T00:00:10.000Z', message: { role: 'assistant', model: 'fixture', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'pending-1', name: 'Read', input: {} }] } }),
      ].join('\n') + '\n');
    };
    mkJsonl('probe-alive');
    mkJsonl('probe-unknown');
    setRescueSources(liveRepo, [
      { profile: 'probe-alive', root: srcDir },
      { profile: 'probe-unknown', root: srcDir },
      { profile: 'probe-stale-failed', root: srcDir },
    ]);
    const mkProbe = (id, state, { status = 'running' } = {}) => ({
      id,
      title: id,
      roots: () => [],
      transcriptless: false,
      capabilities: { discover: true, export: true, liveness: true },
      async discover(root) {
        return [{
          profile: id,
          sourcePath: path.join(root, `${id}.jsonl`),
          transcriptPath: path.join(root, `${id}.jsonl`),
          agentId: id,
          cwd: liveRepo,
          status,
        }];
      },
      parse: (text) => parseWithFieldMap(text, {}),
      async probeLiveness() { return { state, evidence: [`fixture probe=${state}`] }; },
    });
    mkJsonl('probe-stale-failed');
    const probes = [
      mkProbe('probe-alive', 'alive'),
      mkProbe('probe-unknown', 'unknown'),
      mkProbe('probe-stale-failed', 'alive', { status: 'failed' }),
    ];
    const prev = process.env.RELAY_RESCUE_TEST_PROFILES;
    process.env.RELAY_RESCUE_TEST_PROFILES = '1';
    try {
      const scan = await engine({ root: liveRepo, action: 'scan', _profiles: probes });
      const rescuable = (scan.text.match(/## 可抢救\(\d+\)([\s\S]*?)(?=\n## )/) || ['', ''])[1];
      ok(!/probe-alive/.test(rescuable), 'liveness=alive 不列为可抢救', rescuable.slice(0, 500));
      ok(/仍在运行/.test(scan.text), 'scan 单独报告仍在运行的来源');
      ok(/probe-unknown/.test(rescuable), 'liveness=unknown 仍被报告(可抢救小节)', rescuable.slice(0, 500));
      ok(/不自动派发/.test(scan.text), 'unknown 标注不自动派发');
      // 过期元数据(status=failed)不能掩盖探针的 alive:探针优先,scan 与 capture 都不信任元数据。
      ok(!/probe-stale-failed/.test(rescuable), '元数据 failed 但探针 alive:仍不列为可抢救', rescuable.slice(0, 500));
      ok(/probe-stale-failed/.test(scan.text), '过期元数据 + alive 的来源在「仍在运行」小节可见', scan.text.slice(0, 800));
      const staleCap = await engine({ root: liveRepo, action: 'capture', id: 'probe-stale-failed', confirm: true, _profiles: probes });
      ok(staleCap.status === 1 && /仍在运行|alive/.test(staleCap.text),
        '元数据 failed 但探针 alive:capture 拒绝(不信任过期元数据)', staleCap.text.slice(0, 400));

      const liveCk = await engine({ root: liveRepo, action: 'checkpoint', id: 'probe-alive', confirm: true, _profiles: probes });
      ok(liveCk.status === 0, 'checkpoint 接受 live 来源', liveCk.text.slice(0, 400));
      ok(/不要直接 takeover/.test(liveCk.text) && !/"action": "takeover"/.test(liveCk.text),
        'live 来源不推荐 takeover(可能重复副作用)', liveCk.text.slice(-700));
      ok(/可能仍在运行/.test(liveCk.text), 'live 来源的 handoff 警告进入人读输出');
      const liveId = rescueIds(liveRepo)[0] || '';
      const liveCard = liveId ? readCard(liveRepo, liveId) : null;
      ok(liveCard && liveCard.interruption.kind === 'alive', 'live 卡片 interruption.kind=alive', liveCard && liveCard.interruption.kind);
      ok(liveCard && (liveCard.handoff.warnings || []).some((w) => /alive|仍在运行/.test(w)),
        'live 卡片携带「可能仍在运行」警告');
      const liveCap = await engine({ root: liveRepo, action: 'capture', id: 'probe-alive', confirm: true, _profiles: probes });
      ok(liveCap.status === 1 && /仍在运行|alive/.test(liveCap.text), 'capture 拒绝 liveness=alive 来源', liveCap.text.slice(0, 400));

      const unknownCk = await engine({ root: liveRepo, action: 'checkpoint', id: 'probe-unknown', confirm: true, _profiles: probes });
      ok(unknownCk.status === 0, 'checkpoint 接受 liveness=unknown 来源', unknownCk.text.slice(0, 400));
      ok(/不要直接 takeover/.test(unknownCk.text) && !/"action": "takeover"/.test(unknownCk.text),
        'running+unknown 来源不推荐 takeover', unknownCk.text.slice(-700));
      ok(/liveness=unknown/.test(unknownCk.text), 'unknown 来源的「仅报告不自动派发」警告进入人读输出');
      const unknownId = rescueIds(liveRepo).find((x) => x !== liveId) || '';
      const unknownCard = unknownId ? readCard(liveRepo, unknownId) : null;
      ok(unknownCard && (unknownCard.handoff.warnings || []).some((w) => /unknown/.test(w) && /自动派发/.test(w)),
        'unknown 卡片写明「仅报告,不自动派发」', unknownCard && JSON.stringify(unknownCard.handoff.warnings));
    } finally {
      if (prev == null) delete process.env.RELAY_RESCUE_TEST_PROFILES;
      else process.env.RELAY_RESCUE_TEST_PROFILES = prev;
    }
  }

  // ==========================================================================
  console.log('\n== 6. SQLite discover 必须应用 maxAgeMs(回归)==');
  // ==========================================================================
  if (DatabaseSync) {
    const dbDir = mkTmp('sqlite-window');
    const dbPath = path.join(dbDir, 'conversations.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT, sequence INTEGER);
    `);
    const now = Date.now();
    const addSession = (sid, createdMs) => {
      db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(sid, repo, null, sid);
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(`${sid}-m`, sid, JSON.stringify({ role: 'user', time: { created: createdMs } }), 1);
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(`${sid}-p`, sid, `${sid}-m`, JSON.stringify({ type: 'text', text: '任务' }), 1);
    };
    addSession('sess-old', now - 30 * 86400000);
    addSession('sess-new', now);
    db.close();
    const { sqliteConversationProfile } = await import('../src/engines/rescue-sqlite-profile.mjs');
    const prof = sqliteConversationProfile({
      id: 'sqlite-window-ref',
      kind: 'sqlite-conversation',
      tables: { session: 'session', message: 'message', part: 'part' },
    });
    const cands = await prof.discover(dbPath, { maxAgeMs: 7 * 86400000, limit: 10 });
    ok(cands.some((c) => c.agentId === 'sess-new'), '窗口内 session 被发现', JSON.stringify(cands.map((c) => c.agentId)));
    ok(!cands.some((c) => c.agentId === 'sess-old'), '超窗 session 不出现(maxAgeMs 生效)', JSON.stringify(cands.map((c) => c.agentId)));
  } else {
    console.log('BLOCKED: SQLite discovery window requires node:sqlite.');
  }

  // ==========================================================================
  console.log('\n== 7. export:handoff.json + state hash,读回篡改 fail-closed ==');
  // ==========================================================================
  {
    const id = ckId;
    const handoff = id ? path.join(cardDir(repo, id), 'handoff.json') : '';
    const dry = await engine({ root: repo, action: 'export', id });
    ok(dry.status === 1 && /confirm/i.test(dry.text), 'export 缺 confirm 被拒绝', dry.text.slice(0, 300));
    ok(!id || !existsSync(handoff), 'dry-run 未写 handoff.json');
    const exp = await engine({ root: repo, action: 'export', id, confirm: true });
    ok(exp.status === 0, 'export confirm 成功', exp.text.slice(0, 500));
    ok(existsSync(handoff), 'handoff.json 已写入卡片目录');
    const bytes = existsSync(handoff) ? readFileSync(handoff) : Buffer.from('');
    const st = readState(repo, id);
    ok(st.export && st.export.file === 'handoff.json' && st.export.sha256 === sha256(bytes),
      'state 记录导出 hash', JSON.stringify(st.export));
    const exported = existsSync(handoff) ? JSON.parse(bytes.toString('utf8')) : null;
    ok(exported && validateRescueCard(exported).ok, 'handoff.json 是可校验的 v2 卡片');
    ok(exported && JSON.stringify(exported) === JSON.stringify(readCard(repo, id)), '导出内容与已校验卡片一致');

    writeFileSync(handoff, '{"tampered":true}\n');
    const tampered = await engine({ root: repo, action: 'export', id, confirm: true });
    ok(tampered.status === 1 && /sha256|不一致|篡改|校验/.test(tampered.text),
      '读回 hash 不一致 → fail-closed', tampered.text.slice(0, 500));
    ok(read(handoff) === '{"tampered":true}\n', 'fail-closed 时不静默覆盖被篡改的导出文件');

    writeFileSync(handoff, bytes);
    const again = await engine({ root: repo, action: 'export', id, confirm: true });
    ok(again.status === 0 && /幂等|已导出/.test(again.text), '原样重复 export 幂等', again.text.slice(0, 400));
  }

  // ==========================================================================
  console.log('\n== 8. receipts 有界:最多 200 条、摘要最多 4000 code points ==');
  // ==========================================================================
  {
    const recs = [
      { type: 'user', uuid: 'u1', sessionId: 's', agentId: 'bounds', cwd: repo, message: { role: 'user', content: '任务' } },
    ];
    const longText = 'X'.repeat(9000);
    for (let i = 0; i < 250; i += 1) {
      recs.push({
        type: 'assistant', uuid: `a${i}`, sessionId: 's', agentId: 'bounds', cwd: repo,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: `c${i}`, name: 'Read', input: {} }] },
      });
      recs.push({
        type: 'user', uuid: `r${i}`, sessionId: 's', agentId: 'bounds', cwd: repo,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, is_error: false, content: `${i}:${longText}` }] },
      });
    }
    const parsed = parseWithFieldMap(recs.map((r) => JSON.stringify(r)).join('\n') + '\n', {});
    ok(parsed.receipts.length === 200, 'receipts 最多 200 条', String(parsed.receipts.length));
    ok(Array.from(parsed.receipts[0].excerpt).length <= 4000, 'receipt 摘要最多 4000 code points',
      String(Array.from(parsed.receipts[0].excerpt).length));
    ok(parsed.receipts[parsed.receipts.length - 1].sha256 === sha256(`249:${longText}`),
      '保留最近 200 条且 sha256 仍覆盖完整内容');
    ok(parsed.receipts[0].callId === 'c50', '超出上限时保留最近 200 条', parsed.receipts[0].callId);
  }
} catch (e) {
  fail += 1;
  console.log(`\n✗ FATAL: 套件中途未捕获异常,判失败\n${e && e.stack ? e.stack : e}`);
} finally {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主结果 */ }
  }
  console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
}
