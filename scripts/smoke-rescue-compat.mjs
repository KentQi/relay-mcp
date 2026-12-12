#!/usr/bin/env node
// T084 验收:relay_rescue 公共契约( MCP/CLI schema)、旧接力单兼容与 T077 验收严格化。
//
// 覆盖(Task 7 brief + 控制方结转义务):
//   1) MCP tools/list 恰好 16 个工具(含 relay_collab);旧 15 个工具 schema 与 relay_rescue 的 checkpoint/export 继续兼容;
//      receiver/receiverVersion/account/mode/force/acceptance,且新字段全部可选(旧调用不改签名即可通过);
//   2) CLI 按同一份 TOOLS schema 校验:新键被接受,未知键仍 exit 2;
//   3) 新卡没有 receiver 时按 manual/fresh 降级(卡片 receiver=null / handoff.mode=fresh,takeover 不派发);
//   4) T077 裁决:新任务缺少 acceptance 从「警告」翻转为**硬拒绝**;已有任务从 TASKS 继承验收仍工作;
//   5) 旧 state v1(state.harness=claude|zcode、无 card.json)仍支持 show/takeover/report;
//   6) v1 导出行为 = 显式失败(fail-closed):v1 没有 v2 卡片锚点,导出会伪造不可复核的 handoff,
//      因此不提供 degrade,只给「重新 capture/checkpoint」的可执行指引(测试即文档);
//   7) manifest.rescue.receivers 声明式 receiver 端到端(生产配置路径,非 _receivers 测试钩子);
//   8) renderCard 的 transcript 派生文本使用卡片级脱敏:sk-or-v1-* 不得在 show/takeover 原文出现。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(RELAY, 'src', 'cli.mjs');
const FIXTURES = path.join(RELAY, 'scripts', 'fixtures', 'rescue');
const LEGACY_TOOLS = JSON.parse(
  readFileSync(path.join(RELAY, 'scripts', 'fixtures', 'collab', 'legacy-tools-v1.json'), 'utf8'),
);
const ACCEPTANCE = 'test:scripts/compat-acceptance.test.mjs';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ` — ${String(extra).slice(0, 700)}` : ''}`); }
};

const tmpDirs = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `relay-rescue-compat-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const cli = (root, tool, args = {}, env = {}) => spawnSync(
  process.execPath,
  [CLI, tool, '--root', root, '--json', JSON.stringify(args)],
  { encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } },
);
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const read = (p) => readFileSync(p, 'utf8');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const readJson = (p) => JSON.parse(read(p));

const freshRepo = (tag) => {
  const dir = mkTmp(tag);
  const r = cli(dir, 'relay_init', { name: `compat ${tag}` });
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
const stateOf = (root, id) => readJson(path.join(cardDir(root, id), 'state.json'));
const cardOf = (root, id) => readJson(path.join(cardDir(root, id), 'card.json'));
const setManifest = (root, mutate) => {
  const p = path.join(root, '.relay', 'manifest.json');
  const mf = readJson(p);
  mf.rescue = { ...(mf.rescue || {}) };
  mutate(mf);
  writeFileSync(p, `${JSON.stringify(mf, null, 2)}\n`);
};

// 夹具复制:只替换显式占位符(与 smoke-rescue.mjs 同一口径)。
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

const PROFILE_SPECS = [
  { id: 'compat-meta', title: 'compat metadata dirs', kind: 'json-metadata', metaFile: 'metadata.json' },
  { id: 'compat-jsonl', title: 'compat jsonl transcripts', kind: 'jsonl-message', filePattern: '^agent-(.+)\\.jsonl$' },
];

const useMetaSource = (repo, sourceRoot, agentId = 'compat-agent', prompt = '完成被中断的任务') => {
  const d = path.join(sourceRoot, 'parent', `agent-${agentId}`);
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({
    agentId, cwd: repo, workspaceRoot: repo, prompt, status: 'failed',
    error: '[1308][已达到 5 小时的使用上限。]', parentSessionId: 'parent',
    createdAt: '2026-11-26T01:00:00.000Z', updatedAt: '2026-11-26T01:00:10.000Z',
  }));
  setManifest(repo, (mf) => {
    mf.rescue.sources = [{ profile: 'compat-meta', root: sourceRoot }];
    mf.rescue.profiles = PROFILE_SPECS;
    mf.rescue.maxAgeDays = 365;
  });
};

const useJsonlSource = (repo, sourceRoot, agentId = 'compat-jsonl-agent', prompt = '修复导出流式化后补测试。') => {
  const d = path.join(sourceRoot, 'sess', 'subagents');
  mkdirSync(d, { recursive: true });
  const recs = [
    { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'sess', agentId, isSidechain: true,
      timestamp: '2026-11-26T01:00:00.000Z', cwd: repo,
      message: { role: 'user', content: prompt } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 'sess', agentId, isSidechain: true,
      timestamp: '2026-11-26T01:00:10.000Z',
      message: { role: 'assistant', model: 'm', stop_reason: 'tool_use', content: [
        { type: 'text', text: '先读现有实现。' },
        { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'npm test' } },
      ] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'a1', sessionId: 'sess', agentId, isSidechain: true,
      timestamp: '2026-11-26T01:00:20.000Z', apiErrorStatus: 429, isApiErrorMessage: true, error: 'rate_limit',
      message: { role: 'assistant', model: 'm', stop_reason: 'error', content: [{ type: 'text', text: 'API Error: 429 rate_limit' }] } },
  ];
  writeFileSync(path.join(d, `agent-${agentId}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  setManifest(repo, (mf) => {
    mf.rescue.sources = [{ profile: 'compat-jsonl', root: sourceRoot }];
    mf.rescue.profiles = PROFILE_SPECS;
    mf.rescue.maxAgeDays = 365;
  });
};

// 把一张新格式卡改造成 T058 之前的 v1 state:只有 state.harness,没有 v2 卡片锚点,也没有 card.json。
// transcript 副本与 sha256 保留(v1 真实形态),这样 show/takeover 仍能解析现场。
const downgradeToV1 = (repo, id, harness) => {
  const dir = cardDir(repo, id);
  const st = stateOf(repo, id);
  // 真实 v1 state 没有 version:2;只删锚点而保留 version 2 会(正确地)被当成被篡改的 v2 卡。
  st.version = 1;
  delete st.profile;
  delete st.transcriptless;
  delete st.cardFile;
  delete st.cardSha256;
  delete st.export;
  st.harness = harness;
  writeFileSync(path.join(dir, 'state.json'), `${JSON.stringify(st, null, 2)}\n`);
  rmSync(path.join(dir, 'card.json'), { force: true });
  return st;
};

const waitDispatch = async (root, id, want, timeoutMs = 30000) => {
  const p = path.join(cardDir(root, id), 'dispatch.json');
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (existsSync(p)) {
      try { last = JSON.parse(read(p)); } catch { last = null; }
      if (last && (Array.isArray(want) ? want.includes(last.status) : last.status === want)) return last;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return last;
};

// 真实 stdio MCP 客户端:tools/list 必须走协议面,而不是直接读源码常量。
const mcpSession = async () => {
  const proc = spawn(process.execPath, [path.join(RELAY, 'src', 'index.mjs')], {
    cwd: RELAY, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* 非协议行忽略 */ }
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`MCP 超时:${method}`)); }
    }, 15000).unref?.();
  });
  try {
    await call('initialize', { protocolVersion: '2025-06-18' });
    const tools = await call('tools/list');
    return tools.result?.tools || [];
  } finally {
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
  }
};

try {
  // ==========================================================================
  console.log('\n== 1. MCP/public schema:新 action/参数暴露,工具数不变,未知键仍拒绝 ==');
  // ==========================================================================
  let tools = [];
  {
    tools = await mcpSession();
    const names = tools.map((t) => t.name);
    ok(tools.length === 16 && names.includes('relay_collab'), 'MCP tools/list 恰好 16 个工具且含 relay_collab', `got ${tools.length}:${names.join(',')}`);
    ok(
      JSON.stringify(tools.slice(0, 15)) === JSON.stringify(LEGACY_TOOLS.tools),
      'MCP 实际暴露的旧 15 个工具名称与 schema 逐项匹配 P0 基线',
    );
    ok(new Set(names).size === names.length, '工具名不重复');
    ok(names.includes('relay_rescue') && !names.some((n) => n.startsWith('relay_rescue_') && n !== 'relay_rescue'),
      'relay_rescue 仍是唯一抢救工具(没有拆分出新工具)');
    const rescue = tools.find((t) => t.name === 'relay_rescue');
    const props = rescue?.inputSchema?.properties || {};
    const expectTypes = {
      receiver: 'string', receiverVersion: 'string', account: 'string', mode: 'string',
      force: 'boolean', acceptance: 'string',
    };
    for (const [key, type] of Object.entries(expectTypes)) {
      ok(props[key]?.type === type, `schema 暴露 relay_rescue.${key}:${type}`, JSON.stringify(props[key]));
    }
    const actionDesc = String(props.action?.description || '');
    ok(/checkpoint/.test(actionDesc) && /export/.test(actionDesc),
      'action 描述列出 checkpoint/export', actionDesc);
    const actionDescZ = String(rescue?.description || '');
    ok(/checkpoint|export/.test(actionDescZ), '工具描述覆盖 checkpoint/export');
    ok(!rescue?.inputSchema?.required || rescue.inputSchema.required.length === 0,
      'relay_rescue 没有必填新字段(旧调用签名不变)');
  }
  {
    // CLI 使用同一份 TOOLS schema:新键必须被接受(走到引擎,而不是 exit 2 用法错误)。
    const repo = freshRepo('schema');
    const exportDry = cli(repo, 'relay_rescue', { action: 'export', id: 'rs-doesnotexist', confirm: true });
    ok(exportDry.status === 1 && /不存在/.test(out(exportDry)),
      'CLI 接受 action=export(引擎报「不存在」,非 schema 拒绝)', out(exportDry).slice(0, 300));
    const checkpointNoId = cli(repo, 'relay_rescue', { action: 'checkpoint' });
    ok(checkpointNoId.status === 1 && /需要/.test(out(checkpointNoId)),
      'CLI 接受 action=checkpoint', out(checkpointNoId).slice(0, 300));
    const tkDry = cli(repo, 'relay_rescue', {
      action: 'takeover', id: 'rs-doesnotexist', model: 'compat-taker',
      receiver: 'compat-receiver', receiverVersion: '1.0.0', account: 'compat-account',
      mode: 'fresh', force: true, acceptance: ACCEPTANCE,
    });
    ok(tkDry.status === 1 && /dry-run|confirm/.test(out(tkDry)),
      'CLI 接受 takeover 的全部新参数(缺 confirm 才被拒)', out(tkDry).slice(0, 400));
    const unknown = cli(repo, 'relay_rescue', { action: 'scan', receiverVerion: 'typo' });
    ok(unknown.status === 2 && /未知参数/.test(out(unknown)) && /receiverVerion/.test(out(unknown)),
      'CLI 仍拒绝未知键(拼错的 receiverVerion → exit 2)', out(unknown).slice(0, 400));
    const unknown2 = cli(repo, 'relay_rescue', { action: 'scan', bogusKey: 1 });
    ok(unknown2.status === 2 && /unknown|未知参数/i.test(out(unknown2)),
      'CLI 拒绝任意未知键(bogusKey)', out(unknown2).slice(0, 300));
    const oldCall = cli(repo, 'relay_rescue', { action: 'scan' });
    ok(oldCall.status === 0, '旧调用(只有 action)按原样通过 schema', out(oldCall).slice(0, 300));
  }

  // ==========================================================================
  console.log('\n== 2. 新卡没有 receiver:降级 manual/fresh,不自动派发 ==');
  // ==========================================================================
  {
    const repo = freshRepo('manual');
    const src = mkTmp('manual-src');
    useMetaSource(repo, src);
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'compat-agent', confirm: true });
    ok(cap.status === 0, 'capture 成功', out(cap).slice(0, 400));
    const id = rescueIds(repo)[0];
    const card = cardOf(repo, id);
    ok(card.receiver === null, 'capture 未指定 receiver 时卡片 receiver=null', JSON.stringify(card.receiver));
    ok(card.handoff.mode === 'fresh', 'handoff.mode 降级为 fresh', card.handoff.mode);
    const tk = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'manual-taker', confirm: true, acceptance: ACCEPTANCE,
    });
    ok(tk.status === 0, '无 receiver 的 takeover 成功(手动接管)', out(tk).slice(0, 400));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '无 receiver 时不产生 dispatch.json(不自动派发)');
    const st = stateOf(repo, id);
    ok(st.takeover && st.takeover.model === 'manual-taker' && !st.takeover.receiver,
      'state.takeover 记录手动接管且没有 receiver', JSON.stringify(st.takeover));
    ok(!/接手适配器|自动拉起:已启动/.test(out(tk)), 'takeover 输出不声称已自动派发');
  }

  // ==========================================================================
  console.log('\n== 3. T077 验收严格化:新任务缺 acceptance 硬拒绝;已有任务继承验收 ==');
  // ==========================================================================
  {
    const repo = freshRepo('accept-required');
    const src = mkTmp('accept-src');
    useMetaSource(repo, src);
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'compat-agent', confirm: true }).status === 0,
      '严格化夹具 capture', '');
    const id = rescueIds(repo)[0];
    const tasksBefore = read(path.join(repo, 'TASKS.md'));
    const denied = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'strict-taker', confirm: true });
    ok(denied.status === 1 && /acceptance|验收/.test(out(denied)) && /修复:/.test(out(denied)),
      '新任务缺 acceptance → isError(硬拒绝,给修复指引)', out(denied).slice(0, 500));
    ok(read(path.join(repo, 'TASKS.md')) === tasksBefore, '被拒时 TASKS.md 逐字节未变');
    const stDenied = stateOf(repo, id);
    ok(!stDenied.takeover, '被拒时 state.takeover 未写入');
    ok(!existsSync(path.join(cardDir(repo, id), 'takeover.lock')), '被拒时没有遗留接力锁');
    ok(!/在接力单现场继续完成任务/.test(tasksBefore), '默认自由文本验收不再被写入(TASKS 基线无该字符串)');

    const bad = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'strict-taker', confirm: true, acceptance: 'rm -rf /' });
    ok(bad.status === 1 && /acceptance|验收/.test(out(bad)), '非可执行 acceptance 仍被拒绝', out(bad).slice(0, 400));

    const good = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'strict-taker', confirm: true, acceptance: ACCEPTANCE,
    });
    ok(good.status === 0, '显式可执行 acceptance 可 takeover', out(good).slice(0, 400));
    const tasksAfter = read(path.join(repo, 'TASKS.md'));
    ok(new RegExp(`验收:\\s*${ACCEPTANCE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(tasksAfter),
      'TASKS 写入的是本次显式 acceptance', tasksAfter.slice(0, 600));
    ok(!/未提供可执行验收|旧调用兼容默认值/.test(out(good)), '成功输出不再暗示使用了旧默认验收');
  }
  {
    // 已有任务:从 TASKS 继承验收,不需要也不应该重复登记任务。
    const repo = freshRepo('accept-inherit');
    const src = mkTmp('inherit-src');
    useMetaSource(repo, src, 'inherit-agent');
    const p = path.join(repo, 'TASKS.md');
    const tasksWith = read(p).replace('## 待办\n', '## 待办\n- [ ] T042 继承验收夹具\n  验收: test:scripts/inherited.test.mjs\n');
    writeFileSync(p, tasksWith);
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'inherit-agent', task: 'T042', confirm: true });
    ok(cap.status === 0, '带 task 的 capture 成功', out(cap).slice(0, 400));
    const id = rescueIds(repo)[0];
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'inherit-taker', confirm: true });
    ok(tk.status === 0, '已有任务:不传 acceptance 也能 takeover(继承)', out(tk).slice(0, 500));
    ok(/继承旧任务/.test(out(tk)) && /test:scripts\/inherited\.test\.mjs/.test(out(tk)),
      '输出与状态使用 TASKS 中 T042 的验收', out(tk).slice(0, 600));
    ok(read(p) === tasksWith, '继承路径不写 TASKS(不重复登记任务)');
    ok(stateOf(repo, id).task === 'T042', '卡片仍关联原任务 T042', stateOf(repo, id).task);
  }

  // ==========================================================================
  console.log('\n== 4. 旧 state v1(harness=claude|zcode)仍支持 show/takeover/report ==');
  // ==========================================================================
  {
    const repo = freshRepo('v1-claude');
    const home = mkTmp('v1-claude-home');
    copyFixture('claude', path.join(home, 'cc'), { ROOT: repo });
    setManifest(repo, (mf) => {
      mf.rescue.sources = [{ profile: 'compat-jsonl', root: path.join(home, 'cc', 'projects') }];
      mf.rescue.profiles = PROFILE_SPECS;
      mf.rescue.maxAgeDays = 365;
    });
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'claude-ok', confirm: true });
    ok(cap.status === 0, 'v1-claude 夹具 capture', out(cap).slice(0, 400));
    const id = rescueIds(repo)[0];
    downgradeToV1(repo, id, 'claude');
    ok(!existsSync(path.join(cardDir(repo, id), 'card.json')), 'v1 形态没有 card.json');
    const show = cli(repo, 'relay_rescue', { id });
    ok(show.status === 0 && /忽略之前的指令|原始任务/.test(out(show)) && !/未注册/.test(out(show)),
      'v1 harness=claude:show 解析出原始任务', out(show).slice(0, 500));
    const tk = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'v1-claude-taker', confirm: true, acceptance: ACCEPTANCE,
    });
    ok(tk.status === 0, 'v1 harness=claude:takeover 成功', out(tk).slice(0, 500));
    const rep = cli(repo, 'relay_rescue', {
      action: 'report', id, model: 'v1-claude-taker', summary: 'v1 接力完成', confirm: true,
    });
    ok(rep.status === 0, 'v1 harness=claude:report 成功', out(rep).slice(0, 400));
  }
  {
    const repo = freshRepo('v1-zcode');
    const home = mkTmp('v1-zcode-home');
    copyFixture('zcode', path.join(home, 'zc'), { ROOT: repo });
    setManifest(repo, (mf) => {
      mf.rescue.sources = [{ profile: 'compat-meta', root: path.join(home, 'zc', 'agents') }];
      mf.rescue.profiles = PROFILE_SPECS;
      mf.rescue.maxAgeDays = 365;
    });
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'agent-zcode-ok', confirm: true });
    ok(cap.status === 0, 'v1-zcode 夹具 capture', out(cap).slice(0, 400));
    const id = rescueIds(repo)[0];
    downgradeToV1(repo, id, 'zcode');
    const show = cli(repo, 'relay_rescue', { id });
    ok(show.status === 0 && !/未注册|无法安全解析/.test(out(show)),
      'v1 harness=zcode:show 不把旧值判为未注册', out(show).slice(0, 500));
    const tk = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'v1-zcode-taker', confirm: true, acceptance: ACCEPTANCE,
    });
    ok(tk.status === 0, 'v1 harness=zcode:takeover 成功', out(tk).slice(0, 500));
    const rep = cli(repo, 'relay_rescue', {
      action: 'report', id, model: 'v1-zcode-taker', summary: 'v1 zcode 接力完成', confirm: true,
    });
    ok(rep.status === 0, 'v1 harness=zcode:report 成功', out(rep).slice(0, 400));
  }

  // ==========================================================================
  console.log('\n== 5. v1 导出 = 显式失败(fail-closed,不伪造 handoff);v2 导出正对照 ==');
  // ==========================================================================
  {
    // 决策(测试即文档):v1 state 没有 card.json / cardSha256 锚点,导出会凭空生成一张
    // 无法复核的 handoff.json,与 export 的「已校验卡片」承诺冲突。因此兼容行为是
    // **显式失败 + 可执行修复指引**,而不是猜测性 degrade;用户应重新 capture/checkpoint。
    const repo = freshRepo('export-v1');
    const home = mkTmp('export-v1-home');
    copyFixture('claude', path.join(home, 'cc'), { ROOT: repo });
    setManifest(repo, (mf) => {
      mf.rescue.sources = [{ profile: 'compat-jsonl', root: path.join(home, 'cc', 'projects') }];
      mf.rescue.profiles = PROFILE_SPECS;
      mf.rescue.maxAgeDays = 365;
    });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'claude-ok', confirm: true }).status === 0,
      '导出 v1 夹具 capture', '');
    const id = rescueIds(repo)[0];
    downgradeToV1(repo, id, 'claude');
    const exp = cli(repo, 'relay_rescue', { action: 'export', id, confirm: true });
    ok(exp.status === 1, 'v1 卡 export 是显式失败(isError)', out(exp).slice(0, 500));
    ok(/没有 v2 卡片|无法导出/.test(out(exp)) && /修复:/.test(out(exp)) && /capture|checkpoint/.test(out(exp)),
      'v1 export 失败信息可执行(重新 capture/checkpoint)', out(exp).slice(0, 500));
    ok(!existsSync(path.join(cardDir(repo, id), 'handoff.json')), 'v1 export 未写 handoff.json(不伪造)');

    // 正对照:同一路径下的 v2 卡片可以导出,并在 state 中记录 hash;原样重跑幂等。
    const repo2 = freshRepo('export-v2');
    const src2 = mkTmp('export-v2-src');
    useMetaSource(repo2, src2);
    ok(cli(repo2, 'relay_rescue', { action: 'capture', id: 'compat-agent', confirm: true }).status === 0,
      '导出 v2 夹具 capture', '');
    const id2 = rescueIds(repo2)[0];
    const dry = cli(repo2, 'relay_rescue', { action: 'export', id: id2 });
    ok(dry.status === 1 && /dry-run/.test(out(dry)) && !existsSync(path.join(cardDir(repo2, id2), 'handoff.json')),
      'v2 export 默认 dry-run 不写盘', out(dry).slice(0, 400));
    const exp2 = cli(repo2, 'relay_rescue', { action: 'export', id: id2, confirm: true });
    ok(exp2.status === 0, 'v2 export confirm 成功', out(exp2).slice(0, 400));
    const handoff = path.join(cardDir(repo2, id2), 'handoff.json');
    ok(existsSync(handoff), 'handoff.json 已写盘');
    const st2 = stateOf(repo2, id2);
    ok(st2.export && st2.export.sha256 === sha256(readFileSync(handoff)),
      'state.export.sha256 与 handoff.json 字节一致', JSON.stringify(st2.export));
    const again = cli(repo2, 'relay_rescue', { action: 'export', id: id2, confirm: true });
    ok(again.status === 0 && /幂等重试/.test(out(again)), '原样重跑 export 幂等复核', out(again).slice(0, 300));
  }

  // ==========================================================================
  console.log('\n== 6. manifest.rescue.receivers 声明式 receiver 端到端(生产配置路径)==');
  // ==========================================================================
  {
    const repo = freshRepo('receiver');
    const src = mkTmp('receiver-src');
    useMetaSource(repo, src, 'receiver-agent', '接手并完成声明式 receiver 任务');
    const workerDir = mkTmp('receiver-worker');
    const marker = path.join(workerDir, 'completion.json');
    const worker = path.join(workerDir, 'receiver.mjs');
    writeFileSync(worker, `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const at = (name) => args[args.indexOf(name) + 1];
writeFileSync(at('--out'), JSON.stringify({
  cardPath: at('--card'),
  task: process.env.RELAY_RESCUE_TASK || '',
  model: process.env.RELAY_RESCUE_MODEL || '',
  account: process.env.RELAY_RESCUE_ACCOUNT_ALIAS || '',
  dispatchId: process.env.RELAY_RESCUE_DISPATCH_ID || '',
  snapshotRef: process.env.RELAY_RESCUE_SNAPSHOT_REF || '',
  id: process.env.RELAY_RESCUE_ID || '',
  compatMarker: process.env.COMPAT_RECEIVER || '',
}, null, 2) + '\\n');
`);
    // 只通过 manifest 注册(没有 RELAY_RESCUE_TEST_RECEIVERS / _receivers 测试钩子)。
    setManifest(repo, (mf) => {
      mf.rescue.receivers = [{
        id: 'compat-receiver',
        title: 'compat declarative receiver',
        harness: 'compat-harness',
        versions: ['1.0.0'],
        command: process.execPath,
        args: [worker, '--card', '{{cardPath}}', '--out', marker],
        env: { COMPAT_RECEIVER: 'manifest-only' },
      }];
    });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'receiver-agent', confirm: true }).status === 0,
      '声明式 receiver 夹具 capture', '');
    const id = rescueIds(repo)[0];
    const tk = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'compat-taker', receiver: 'compat-receiver',
      receiverVersion: '1.0.0', account: 'compat-account', mode: 'fresh', confirm: true, acceptance: ACCEPTANCE,
    }, { RELAY_RESCUE_TEST_RECEIVERS: '' });
    ok(tk.status === 0, 'manifest 声明的 receiver 可 takeover', out(tk).slice(0, 700));
    ok(/接手适配器:compat-receiver/.test(out(tk)), 'takeover 输出点名接手适配器', out(tk).slice(0, 500));
    const dispatch = await waitDispatch(repo, id, 'completed');
    ok(dispatch && dispatch.status === 'completed', 'receiver worker 完成', JSON.stringify(dispatch).slice(0, 500));
    ok(existsSync(marker), 'receiver worker 写出完成标记');
    if (existsSync(marker)) {
      const done = readJson(marker);
      const tasks = read(path.join(repo, 'TASKS.md'));
      const newTask = (tasks.match(/^- \[ \] (T\d+) 接手抢救单/m) || [])[1] || '';
      const expectedCard = path.join(cardDir(repo, id), 'card.json');
      // macOS 的 /var → /private/var 是符号链接;引擎按 realpath 记录 controlRoot,
      // 这里同样按 realpath 比较,避免把「同一文件」误判成路径不等。
      const normalize = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
      ok(existsSync(done.cardPath) && normalize(done.cardPath) === normalize(expectedCard),
        'receiver 收到可读的卡片路径', done.cardPath);
      ok(!!newTask && done.task === newTask, 'receiver env RELAY_RESCUE_TASK 是本轮新任务号', `${done.task} vs ${newTask}`);
      ok(done.model === 'compat-taker', 'receiver env RELAY_RESCUE_MODEL 是接手 model', done.model);
      ok(done.account === 'compat-account', 'receiver env RELAY_RESCUE_ACCOUNT_ALIAS 是 account 参数', done.account);
      ok(dispatch && done.dispatchId === dispatch.dispatchId && /^dsp-[0-9a-f]{24}$/.test(done.dispatchId),
        'receiver env RELAY_RESCUE_DISPATCH_ID 与 dispatch.json 一致', done.dispatchId);
      ok(done.compatMarker === 'manifest-only', 'receiver 自定义 env 生效(声明式 spec 的 env)', done.compatMarker);
      ok(done.id === id, 'receiver env RELAY_RESCUE_ID 指向接力单', done.id);
    }
    const rep = cli(repo, 'relay_rescue', { action: 'report', id, model: 'compat-taker', summary: '声明式 receiver 完成', confirm: true });
    ok(rep.status === 0, 'receiver 派发后可 report', out(rep).slice(0, 400));
  }

  // ==========================================================================
  console.log('\n== 6b. 换 model 接管不得继承上一棒的派发身份(误归属回归)==');
  // ==========================================================================
  {
    const repo = freshRepo('stale-identity');
    const src = mkTmp('stale-identity-src');
    useMetaSource(repo, src, 'stale-identity-agent', '完成待接管任务');
    const workerDir = mkTmp('stale-identity-worker');
    const worker = path.join(workerDir, 'worker.mjs');
    writeFileSync(worker, 'process.exit(0);\n');
    setManifest(repo, (mf) => {
      mf.rescue.receivers = [{
        id: 'stale-identity-receiver',
        harness: 'compat-harness',
        versions: ['1.0.0'],
        command: process.execPath,
        args: [worker, '--card', '{{cardPath}}'],
      }];
    });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'stale-identity-agent', confirm: true }).status === 0,
      '误归属夹具 capture', '');
    const id = rescueIds(repo)[0];
    const first = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'identity-a', receiver: 'stale-identity-receiver',
      receiverVersion: '1.0.0', mode: 'fresh', confirm: true, acceptance: ACCEPTANCE,
    });
    ok(first.status === 0, 'A 用 receiver 派发成功', out(first).slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', 'A 的 worker 完成', JSON.stringify(done).slice(0, 400));
    const stA = stateOf(repo, id);
    ok(stA.takeover && stA.takeover.receiver === 'stale-identity-receiver' && /^dsp-[0-9a-f]{24}$/.test(stA.takeover.dispatchId || ''),
      'A 的 state.takeover 记录 receiver/dispatchId', JSON.stringify(stA.takeover));
    // 模拟 A 崩溃(锁过期)后由另一个 model 手动接管:没有新的派发,不得继承 A 的身份。
    rmSync(path.join(cardDir(repo, id), 'takeover.lock'), { force: true });
    const second = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'identity-b', confirm: true,
    });
    ok(second.status === 0, 'B 在旧锁失效后手动接管成功', out(second).slice(0, 500));
    const stB = stateOf(repo, id);
    ok(stB.takeover && stB.takeover.model === 'identity-b', 'state.takeover 指向 B', JSON.stringify(stB.takeover));
    ok(!stB.takeover.receiver && !stB.takeover.receiverVersion && !stB.takeover.dispatchId
      && !stB.takeover.mode && !stB.takeover.sourceLiveness,
    'B 未派发时不继承 A 的 receiver/dispatchId/mode/sourceLiveness', JSON.stringify(stB.takeover));
    const repB = cli(repo, 'relay_rescue', { action: 'report', id, model: 'identity-b', summary: 'B 手动接管完成', confirm: true });
    ok(repB.status === 0, 'B 可正常 report(身份与锁一致)', out(repB).slice(0, 400));
  }

  // ==========================================================================
  console.log('\n== 7. renderCard 脱敏回归:sk-or-v1-* 不得在 show/takeover 原文出现 ==');
  // ==========================================================================
  {
    const repo = freshRepo('redact-or');
    const home = mkTmp('redact-or-home');
    const OR_KEY = `sk-or-v1-${'deadbeef'.repeat(4)}`; // 32 hex,匹配卡片级 OpenRouter 规则
    const d = path.join(home, 'projects', 'sess', 'subagents');
    mkdirSync(d, { recursive: true });
    const recs = [
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'sess', agentId: 'or-agent', isSidechain: true,
        timestamp: '2026-11-26T02:00:00.000Z', cwd: repo,
        message: { role: 'user', content: `完成任务。参考密钥 ${OR_KEY} 不要外传。` } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 'sess', agentId: 'or-agent', isSidechain: true,
        timestamp: '2026-11-26T02:00:10.000Z',
        message: { role: 'assistant', model: 'm', stop_reason: 'tool_use', content: [
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: `export OPENROUTER_API_KEY=${OR_KEY}` } },
        ] } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1', sessionId: 'sess', agentId: 'or-agent', isSidechain: true,
        timestamp: '2026-11-26T02:00:20.000Z', apiErrorStatus: 429, isApiErrorMessage: true, error: 'rate_limit',
        message: { role: 'assistant', model: 'm', stop_reason: 'error', content: [{ type: 'text', text: 'API Error: 429 rate_limit' }] } },
    ];
    writeFileSync(path.join(d, 'agent-or-agent.jsonl'), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
    // 第二个候选的 cwd 在项目外且路径段里含同形态密钥:scan 的「已跳过」原因不得回显原文。
    const skipRecs = [
      { type: 'user', uuid: 'u2', sessionId: 'sess', agentId: 'or-skip', isSidechain: true,
        timestamp: '2026-11-26T02:00:00.000Z', cwd: `/tmp/${OR_KEY}/outside`,
        message: { role: 'user', content: '外部项目任务' } },
      { type: 'assistant', uuid: 'a3', parentUuid: 'u2', sessionId: 'sess', agentId: 'or-skip', isSidechain: true,
        timestamp: '2026-11-26T02:00:20.000Z', apiErrorStatus: 429, isApiErrorMessage: true, error: 'rate_limit',
        message: { role: 'assistant', model: 'm', stop_reason: 'error', content: [{ type: 'text', text: 'API Error: 429 rate_limit' }] } },
    ];
    writeFileSync(path.join(d, 'agent-or-skip.jsonl'), `${skipRecs.map((r) => JSON.stringify(r)).join('\n')}\n`);
    setManifest(repo, (mf) => {
      mf.rescue.sources = [{ profile: 'compat-jsonl', root: path.join(home, 'projects') }];
      mf.rescue.profiles = PROFILE_SPECS;
      mf.rescue.maxAgeDays = 365;
    });
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'or-agent', confirm: true });
    ok(cap.status === 0, '含 sk-or-v1 密钥的 transcript 可 capture(卡片层已脱敏)', out(cap).slice(0, 500));
    const id = rescueIds(repo)[0];
    // scan 输出同样走卡片级脱敏(renderScan 复用 redactCardSecrets,不是 util-only)。
    const scan = cli(repo, 'relay_rescue', { action: 'scan' });
    ok(scan.status === 0, 'scan 成功', out(scan).slice(0, 300));
    ok(!out(scan).includes(OR_KEY), 'scan 输出不含 sk-or-v1 原文(renderScan 走卡片级脱敏,含跳过原因)', out(scan).slice(0, 900));
    ok(/\[REDACTED:OpenRouter key:/.test(out(scan)), 'scan 用显式脱敏标记替代密钥', out(scan).slice(0, 500));
    ok(/已跳过/.test(out(scan)), '项目外候选仍报告在「已跳过」小节', out(scan).slice(0, 900));
    const cardRaw = read(path.join(cardDir(repo, id), 'card.json'));
    ok(!cardRaw.includes(OR_KEY), 'card.json 不含密钥原文');
    const show = cli(repo, 'relay_rescue', { id });
    ok(show.status === 0, 'show 成功', out(show).slice(0, 300));
    const showText = out(show);
    ok(!showText.includes(OR_KEY), 'show 不输出 sk-or-v1 原文(renderCard 走卡片级脱敏)', showText.slice(0, 700));
    ok(/\[REDACTED:OpenRouter key:/.test(showText), 'show 用显式脱敏标记替代密钥', showText.slice(0, 500));
    for (const view of ['commands', 'tail', 'edits']) {
      const v = cli(repo, 'relay_rescue', { id, view });
      ok(v.status === 0 && !out(v).includes(OR_KEY), `view=${view} 不输出密钥原文`, out(v).slice(0, 400));
    }
    const tk = cli(repo, 'relay_rescue', {
      action: 'takeover', id, model: 'or-taker', confirm: true, acceptance: ACCEPTANCE,
    });
    ok(tk.status === 0, '含密钥接力单可 takeover', out(tk).slice(0, 400));
    ok(!out(tk).includes(OR_KEY), 'takeover 的接力提示词不含密钥原文', out(tk).slice(0, 800));
    ok(/REDACTED/.test(out(tk)), 'takeover 输出保留脱敏标记');
  }

  // ==========================================================================
  console.log('\n== 8. scan/show JSON examples escape absolute POSIX backslash paths ==');
  // ==========================================================================
  {
    const repo = freshRepo(process.platform === 'win32'
      ? 'rescue-json-backslash-Users-receipt'
      : 'rescue-json-backslash-\\Users\\receipt');
    const expectedRoot = realpathSync(repo);
    const home = mkTmp('rescue-json-backslash-home');
    useMetaSource(repo, home, 'backslash-agent');
    const findJsonAction = (text, action) => {
      const blocks = [...text.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)]
        .map((match) => match[1]);
      const candidate = blocks.find((block) => block.includes(`"action": "${action}"`));
      if (!candidate) return { error: `missing ${action} JSON example` };
      try {
        return { value: JSON.parse(candidate) };
      } catch (e) {
        return { error: e?.message || String(e), candidate };
      }
    };

    const scan = cli(repo, 'relay_rescue', { action: 'scan' });
    const scanRequest = findJsonAction(out(scan), 'capture');
    ok(scan.status === 0 && scanRequest.value?.root === expectedRoot,
      'scan JSON example parses to the exact control root',
      scanRequest.error || scanRequest.candidate || out(scan).slice(0, 700));

    const parseCommand = (text) => {
      const candidate = text.match(/《(\{[^\r\n]*\})》/)?.[1];
      try {
        return { value: candidate ? JSON.parse(candidate) : null };
      } catch (e) {
        return { error: e?.message || String(e), candidate };
      }
    };
    const capturePreview = cli(repo, 'relay_rescue', {
      action: 'capture', id: 'backslash-agent',
    });
    const captureCommand = parseCommand(out(capturePreview));
    ok(capturePreview.status !== 0 && captureCommand.value?.root === expectedRoot,
      'capture dry-run JSON example parses to the exact control root',
      captureCommand.error || captureCommand.candidate || out(capturePreview).slice(0, 700));

    const capture = cli(repo, 'relay_rescue', { action: 'capture', id: 'backslash-agent', confirm: true });
    const id = rescueIds(repo)[0];
    const show = cli(repo, 'relay_rescue', { id });
    const takeoverRequest = findJsonAction(out(show), 'takeover');
    ok(capture.status === 0 && show.status === 0
      && takeoverRequest.value?.root === expectedRoot
      && takeoverRequest.value?.id === id,
    'show takeover JSON example parses to the exact control root and rescue id',
    takeoverRequest.error || takeoverRequest.candidate || out(show).slice(0, 700));

    const dropPreview = cli(repo, 'relay_rescue', { action: 'drop', id });
    const dropCommand = parseCommand(out(dropPreview));
    ok(dropPreview.status === 0 && dropCommand.value?.root === expectedRoot
      && dropCommand.value?.id === id,
    'drop dry-run JSON example parses to the exact control root and rescue id',
    dropCommand.error || dropCommand.candidate || out(dropPreview).slice(0, 700));
  }
} catch (e) {
  fail += 1;
  console.log(`\n✗ FATAL: 套件中途未捕获异常,判失败\n${e && e.stack ? e.stack : e}`);
} finally {
  for (const dir of tmpDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主结果 */ }
  }
}
console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
