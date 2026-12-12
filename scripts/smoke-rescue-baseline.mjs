#!/usr/bin/env node
// T077 冒烟:rescue 基线正确性与可观测性(计划 Task 0)。
//
// 覆盖 13 类回归,每类都对应一个曾经「静默错误 / 不可重试 / 不可审计」的现场:
//   1) 全 malformed JSONL 必须分类为 error,不能当成正常完成;
//   2) 损坏的 state.json 必须在 scan / session_start 简报里可见,show 必须明确报错;
//   3) scan {source} 与 capture 一样尊重显式来源;
//   4) 未知 descriptor kind 必须给出明确诊断;
//   5) capture 身份包含工作树内容指纹(同一 transcript、现场已变化 → 新卡/新快照);
//   6) previousId 按 task/parent/agent 作用域,而不是全局最近一张;
//   7) SQLite discover 应用 maxAgeMs,物化时间戳确定性(重复 capture 幂等);
//   8) worker 发布 pid 后死亡可判定 stale;活 pid 仍阻塞;
//   9) 终态 failed/timed_out 允许同 model 显式重试;
//  10) 不存在的 autoLaunch cwd 在写 TASKS 前拒绝;
//  11) autoLaunch {{task}} 拿到本次新登记的 T###;
//  12) 超长/含密钥 summary 的 report 重试幂等;
//  13) state 写盘 CAS(读改写之间被外部修改 → 拒绝覆盖);
//  14) 卡片敏感文件 0600;
//  15) session_start 简报从当前 state 派生来源与分类;
//  16) takeover 接收/校验 acceptance(test: 路径或 manifest.acceptance.commands 白名单),
//      旧卡已有 task 时继承其验收;Task 7 起新任务缺失 acceptance 是**硬拒绝**(T077 裁决)。
//
// 说明:旧调用(不带 acceptance)的兼容分支已在 Task 7 移除——现有 rescue smoke 的 takeover
// 调用点全部升级为显式 acceptance。本套件保留继承路径与硬拒绝两条回归,防止严格化被悄悄回退。
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from './fixtures/optional-node-sqlite.mjs';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(RELAY, 'src', 'cli.mjs');
// T077:新任务必须带可执行验收。
const TAKEOVER_ACCEPTANCE = 'test:scripts/baseline-acceptance.test.mjs';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + String(extra).slice(0, 700) : ''}`); }
};
const tmpDirs = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `relay-rescue-baseline-${tag}-`));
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
const writeJson = (p, v) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);
const freshRepo = (tag) => {
  const d = mkTmp(tag);
  const r = cli(d, 'relay_init', { name: `baseline ${tag}` });
  if (r.status !== 0) throw new Error(`relay_init 失败:${out(r).slice(0, 800)}`);
  return d;
};
const manifestPath = (root) => path.join(root, '.relay', 'manifest.json');
const mutateManifest = (root, fn) => {
  const m = JSON.parse(read(manifestPath(root)));
  fn(m);
  writeJson(manifestPath(root), m);
};
const rescueRootOf = (root) => path.join(root, '.relay', 'rescue');
const idsOf = (root) => (
  existsSync(rescueRootOf(root))
    ? readdirSync(rescueRootOf(root)).filter((n) => !n.startsWith('.')).sort()
    : []
);
const cardDir = (root, id) => path.join(rescueRootOf(root), id);
const stateOf = (root, id) => JSON.parse(read(path.join(cardDir(root, id), 'state.json')));
const sectionOf = (text, heading) => {
  const re = new RegExp(`## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=\\n## |\\n入场即|$)`);
  return (text.match(re) || ['', ''])[1];
};
const modeOf = (p) => statSync(p).mode & 0o777;
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60000 });
const gitOut = (cwd, ...args) => (git(cwd, ...args).stdout || '').trim();

const PROFILE_CC = { id: 'cc-ref', title: 'baseline jsonl transcripts', kind: 'jsonl-message', filePattern: '^agent-(.+)\\.jsonl$' };
const SQLITE_SPEC = {
  id: 'sqlite-baseline',
  title: 'baseline sqlite conversation store',
  kind: 'sqlite-conversation',
  tables: { session: 'session', message: 'message', part: 'part' },
  session: { id: 'id', directory: 'directory', parentId: 'parent_id', title: 'title' },
  message: { sessionId: 'session_id', data: 'data', sequence: 'sequence' },
  part: { sessionId: 'session_id', messageId: 'message_id', data: 'data', sequence: 'sequence' },
};

const pendingRecords = (cwd, agentId, sessionId) => [
  {
    type: 'user', uuid: 'u1', sessionId, agentId, cwd, timestamp: '2026-11-26T00:00:00.000Z',
    message: { role: 'user', content: `完成 ${agentId} 的基线任务` },
  },
  {
    type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId, agentId, cwd, timestamp: '2026-11-26T00:00:10.000Z',
    message: {
      role: 'assistant', model: 'm', stop_reason: 'tool_use',
      content: [{ type: 'text', text: '先读现场。' }, { type: 'tool_use', id: `tu-${agentId}`, name: 'Read', input: { file_path: '/x' } }],
    },
  },
];
const quotaRecords = (cwd, agentId, sessionId) => [
  ...pendingRecords(cwd, agentId, sessionId),
  {
    type: 'assistant', uuid: 'a2', parentUuid: 'a1', sessionId, agentId, cwd, timestamp: '2026-11-26T00:00:20.000Z',
    apiErrorStatus: 429, isApiErrorMessage: true, error: 'rate_limit',
    message: { role: 'assistant', model: 'm', stop_reason: 'error', content: [{ type: 'text', text: 'API Error: 429 rate_limit' }] },
  },
];
const writeJsonl = (file, records) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
};
// 目录形状:<root>/<parent>/<sess>/subagents/agent-<id>.jsonl
const jsonlSource = (tag, parent, sess, agentId, records) => {
  const root = path.join(mkTmp(`src-${tag}`), 'projects');
  const file = path.join(root, parent, sess, 'subagents', `agent-${agentId}.jsonl`);
  writeJsonl(file, records);
  return { root, file };
};
const useJsonlSource = (repo, root) => mutateManifest(repo, (m) => {
  m.rescue = { ...(m.rescue || {}), sources: [{ profile: PROFILE_CC.id, root }], profiles: [PROFILE_CC] };
});
const capturePending = (repo, sourceRoot, agentId) => {
  useJsonlSource(repo, sourceRoot);
  return cli(repo, 'relay_rescue', { action: 'capture', id: agentId, confirm: true });
};

// SQLite 夹具:sessions = [{ id, cwd, timeMs?, messages:[{role, data, parts:[...]}] }]
const buildSqlite = (dbPath, sessions) => {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT, sequence INTEGER);
  `);
  for (const s of sessions) {
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(s.id, s.cwd, null, s.title || s.id);
    let seq = 0;
    for (const m of s.messages || []) {
      seq += 1;
      const mid = `${s.id}-m${seq}`;
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(mid, s.id, JSON.stringify(m.data), seq);
      let pseq = 0;
      for (const p of m.parts || []) {
        pseq += 1;
        db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(`${mid}-p${pseq}`, s.id, mid, JSON.stringify(p), pseq);
      }
    }
  }
  db.close();
};
const useSqliteSource = (repo, dbPath, maxAgeDays = 7, maxRows = null) => mutateManifest(repo, (m) => {
  const spec = maxRows == null ? SQLITE_SPEC : { ...SQLITE_SPEC, maxRows };
  m.rescue = {
    ...(m.rescue || {}),
    maxAgeDays,
    sources: [{ profile: SQLITE_SPEC.id, root: dbPath }],
    profiles: [spec],
  };
});
const sqliteSession = (id, cwd, timeMs, extra = {}) => ({
  id, cwd, timeMs,
  messages: [
    { data: { role: 'user', time: { created: timeMs } }, parts: [{ type: 'text', text: `任务 ${id}` }] },
    {
      data: { role: 'assistant', time: { created: timeMs }, ...(extra.error ? { error: JSON.stringify(extra.error) } : {}) },
      parts: [{ type: 'tool', callID: `call-${id}`, tool: 'Read', state: { status: 'running', input: { filePath: '/x' } } }],
    },
  ],
});

const waitFor = async (fn, timeoutMs = 12000, interval = 50) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, interval));
  }
  return await fn();
};
const readDispatch = (root, id) => {
  const p = path.join(cardDir(root, id), 'dispatch.json');
  if (!existsSync(p)) return null;
  try { return JSON.parse(read(p)); } catch { return null; }
};

const setAutoLaunch = (root, autoLaunch) => mutateManifest(root, (m) => {
  m.rescue = { ...(m.rescue || {}), autoLaunch };
});

// acceptance 在 Task 0 只进入引擎契约(Task 7 才把它加入 MCP/CLI schema),
// 所以涉及 acceptance 的用例直接调用引擎,避免被 CLI 的未知参数校验提前拒绝。
const engine = await import(path.join(RELAY, 'src', 'engines', 'rescue.mjs'));
const engineText = (r) => (r.content || []).map((c) => c.text || '').join('\n');
const engineCall = async (root, args, env = {}) => {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try { return await engine.relayRescue({ root, ...args }); }
  finally {
    for (const k of Object.keys(env)) {
      if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
};

try {
  // ==========================================================================
  console.log('\n== 1. 全 malformed JSONL:必须是 error,不是 complete ==');
  // ==========================================================================
  {
    const repo = freshRepo('malformed');
    const dir = mkTmp('malformed-src');
    const file = path.join(dir, 'agent-bad.jsonl');
    writeFileSync(file, 'not json at all\n{"broken":\nstill not json\n');
    const scan = out(cli(repo, 'relay_rescue', { action: 'scan', source: file }));
    const rescuable = sectionOf(scan, '可抢救');
    ok(/bad/.test(rescuable), '全 malformed 的 agent 出现在可抢救区', scan.slice(0, 700));
    ok(/损坏|无法解析/.test(scan), '全 malformed 给出损坏诊断', scan.slice(0, 700));
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'bad', source: file, confirm: true });
    ok(cap.status === 0, '全 malformed 可 capture(旧实现会以「正常完成」拒绝)', out(cap).slice(0, 700));
  }

  // ==========================================================================
  console.log('\n== 2. 损坏 state.json:scan / brief 可见,show 明确报错 ==');
  // ==========================================================================
  {
    const repo = freshRepo('corrupt-state');
    const src = jsonlSource('corrupt-state', 'p1', 'sess-cs', 'cs-a', pendingRecords(repo, 'cs-a', 'sess-cs'));
    const cap = capturePending(repo, src.root, 'cs-a');
    ok(cap.status === 0, '损坏 state 夹具 capture', out(cap).slice(0, 500));
    const id = idsOf(repo)[0];
    writeFileSync(path.join(cardDir(repo, id), 'state.json'), '{ this is not json\n');
    const scan = out(cli(repo, 'relay_rescue', { action: 'scan' }));
    ok(new RegExp(id).test(scan) && /损坏/.test(scan), 'scan 列出损坏的 state.json(不静默消失)', scan.slice(0, 900));
    const brief = out(cli(repo, 'relay_session_start', {}));
    ok(new RegExp(id).test(brief) && /损坏/.test(brief), 'session_start 简报列出损坏的 state.json', brief.slice(0, 900));
    const show = cli(repo, 'relay_rescue', { id });
    ok(show.status === 1 && /损坏/.test(out(show)), 'show 对损坏 state 明确报错(不是「不存在」)', out(show).slice(0, 500));
  }

  // ==========================================================================
  console.log('\n== 3. scan {source} 尊重显式来源 ==');
  // ==========================================================================
  {
    const repo = freshRepo('explicit-scan');
    const dir = path.join(mkTmp('explicit-meta'), 'agents', 'p1', 'agent-exp');
    mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, 'metadata.json'), {
      agentId: 'exp-a', cwd: repo, workspaceRoot: repo, prompt: '显式来源任务',
      status: 'failed', error: '[1308][已达到 5 小时的使用上限。]',
      createdAt: '2026-11-26T00:00:00.000Z', updatedAt: '2026-11-26T00:00:10.000Z',
    });
    const scan = out(cli(repo, 'relay_rescue', { action: 'scan', source: dir }));
    ok(/exp-a/.test(scan), 'scan {source} 发现显式来源(旧实现忽略 source)', scan.slice(0, 700));
    ok(/显式|调用方/.test(scan), 'scan 标注来源由调用方显式指定', scan.slice(0, 700));
  }

  // ==========================================================================
  console.log('\n== 4. 未知 descriptor kind 给出明确诊断 ==');
  // ==========================================================================
  {
    const repo = freshRepo('unknown-kind');
    const root = mkTmp('unknown-kind-src');
    mutateManifest(repo, (m) => {
      m.rescue = {
        ...(m.rescue || {}),
        sources: [{ profile: 'mystery', root }],
        profiles: [{ id: 'mystery', kind: 'not-a-real-kind', roots: [root] }],
      };
    });
    const scan = out(cli(repo, 'relay_rescue', { action: 'scan' }));
    ok(/not-a-real-kind|不受支持|未注册/.test(scan), '未知 kind 在 scan 说明里明确可见', scan.slice(0, 800));
  }

  // ==========================================================================
  console.log('\n== 5. capture 身份包含工作树内容指纹 ==');
  // ==========================================================================
  {
    const repo = freshRepo('identity');
    writeFileSync(path.join(repo, 'f.txt'), 'base\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@l', 'commit', '-qm', 'base');
    const src = jsonlSource('identity', 'p1', 'sess-id', 'id-a', pendingRecords(repo, 'id-a', 'sess-id'));
    useJsonlSource(repo, src.root);
    writeFileSync(path.join(repo, 'f.txt'), 'worktree v1\n');
    const c1 = cli(repo, 'relay_rescue', { action: 'capture', id: 'id-a', confirm: true });
    ok(c1.status === 0, '身份夹具首次 capture', out(c1).slice(0, 500));
    const firstId = idsOf(repo)[0];
    const firstState = stateOf(repo, firstId);
    // 同一 transcript、同一 task/note,但现场内容变了(status 仍是 M)
    writeFileSync(path.join(repo, 'f.txt'), 'worktree v2\n');
    const c2 = cli(repo, 'relay_rescue', { action: 'capture', id: 'id-a', confirm: true });
    ok(c2.status === 0, '现场变化后 capture 成功', out(c2).slice(0, 500));
    ok(!/幂等重试/.test(out(c2)), '现场变化后不得返回旧快照的幂等重试', out(c2).slice(0, 700));
    const ids2 = idsOf(repo);
    ok(ids2.length === 2, '现场变化后生成第二张接力单', ids2.join(','));
    const second = ids2.find((x) => x !== firstId);
    if (second) {
      const secondState = stateOf(repo, second);
      ok(secondState.snapshotRef && secondState.snapshotRef !== firstState.snapshotRef,
        '第二张卡有独立快照 ref', `${firstState.snapshotRef} vs ${secondState.snapshotRef}`);
      const snapshotText = gitOut(repo, 'show', `${secondState.snapshotRef}:f.txt`);
      ok(snapshotText === 'worktree v2', '新快照包含变化后的现场内容', snapshotText);
    }
  }

  // ==========================================================================
  console.log('\n== 6. previousId 按 task/agent/parent 作用域 ==');
  // ==========================================================================
  {
    const repo = freshRepo('prev-scope');
    writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@l', 'commit', '-qm', 'base');
    const root = path.join(mkTmp('prev-src'), 'projects');
    writeJsonl(path.join(root, 'p1', 'sess-1', 'subagents', 'agent-prev-a.jsonl'), pendingRecords(repo, 'prev-a', 'sess-1'));
    writeJsonl(path.join(root, 'p2', 'sess-2', 'subagents', 'agent-prev-b.jsonl'), pendingRecords(repo, 'prev-b', 'sess-2'));
    useJsonlSource(repo, root);
    const a = cli(repo, 'relay_rescue', { action: 'capture', id: 'prev-a', confirm: true });
    ok(a.status === 0, '作用域夹具 capture A', out(a).slice(0, 400));
    const idA = idsOf(repo)[0];
    const b = cli(repo, 'relay_rescue', { action: 'capture', id: 'prev-b', confirm: true });
    ok(b.status === 0, '作用域夹具 capture B(不同 agent/parent)', out(b).slice(0, 400));
    const idB = idsOf(repo).find((x) => x !== idA);
    ok(stateOf(repo, idB).previousId === '', '不同 agent 的 B 不把 A 当上一棒(旧实现全局链接)', JSON.stringify(stateOf(repo, idB).previousId));
    writeJsonl(path.join(root, 'p1', 'sess-3', 'subagents', 'agent-prev-c.jsonl'), pendingRecords(repo, 'prev-c', 'sess-3'));
    const c = cli(repo, 'relay_rescue', { action: 'capture', id: 'prev-c', confirm: true });
    ok(c.status === 0, '作用域夹具 capture C(同 parent、不同 agent)', out(c).slice(0, 400));
    const idC = idsOf(repo).find((x) => x !== idA && x !== idB);
    ok(stateOf(repo, idC).previousId === '', '同 parent 但不同 agent 的 C 不与 A 互链', `${stateOf(repo, idC).previousId} vs ${idA}`);
    // 同一 agent 的重复抢救才构成接续链(agentId 是 JSONL transcript 文件名派生的标识)。
    const d = cli(repo, 'relay_rescue', { action: 'capture', id: 'prev-a', confirm: true, note: '第二棒' });
    ok(d.status === 0, '同 agent 的第二次抢救 capture', out(d).slice(0, 400));
    const idD = idsOf(repo).find((x) => ![idA, idB, idC].includes(x));
    ok(stateOf(repo, idD).previousId === idA, '同 agent 的重复抢救链接到上一棒', `${stateOf(repo, idD).previousId} vs ${idA}`);
  }

  // ==========================================================================
  console.log('\n== 7. SQLite maxAgeMs + 物化时间戳确定性 ==');
  // ==========================================================================
  if (!DatabaseSync) console.log('BLOCKED: SQLite time-window and materialization checks require node:sqlite.');
  if (DatabaseSync) {
    const repo = freshRepo('sqlite-age');
    const dbPath = path.join(mkTmp('sqlite-age-db'), 'conversations.sqlite');
    const now = Date.now();
    buildSqlite(dbPath, [
      sqliteSession('sess-old', repo, now - 30 * 86400000),
      sqliteSession('sess-new', repo, now),
    ]);
    useSqliteSource(repo, dbPath, 7);
    const scan = out(cli(repo, 'relay_rescue', { action: 'scan' }));
    ok(/sess-new/.test(scan), '窗口内 session 被 SQLite discover 发现', scan.slice(0, 700));
    ok(!/sess-old/.test(scan), '超窗 session 不得出现(maxAgeMs 未应用)', scan.slice(0, 700));
  }
  if (DatabaseSync) {
    const repo = freshRepo('sqlite-det');
    const dbPath = path.join(mkTmp('sqlite-det-db'), 'conversations.sqlite');
    buildSqlite(dbPath, [{
      id: 'sess-det', cwd: repo,
      messages: [
        // 故意不带 time.created:旧实现用 Date.now() 兜底 → 每次物化文本都不同
        { data: { role: 'user' }, parts: [{ type: 'text', text: '确定性任务' }] },
        { data: { role: 'assistant' }, parts: [{ type: 'tool', callID: 'call-det', tool: 'Read', state: { status: 'running', input: { filePath: '/x' } } }] },
      ],
    }]);
    useSqliteSource(repo, dbPath, 7);
    const c1 = cli(repo, 'relay_rescue', { action: 'capture', id: 'sess-det', confirm: true });
    ok(c1.status === 0, '确定性夹具首次 capture', out(c1).slice(0, 600));
    const firstId = idsOf(repo)[0];
    const c2 = cli(repo, 'relay_rescue', { action: 'capture', id: 'sess-det', confirm: true });
    ok(c2.status === 0 && /幂等重试/.test(out(c2)), '重复 capture 幂等(物化时间戳确定性)', out(c2).slice(0, 700));
    ok(idsOf(repo).length === 1 && idsOf(repo)[0] === firstId, '重复 capture 不新增接力单', idsOf(repo).join(','));
  }
  if (DatabaseSync) {
    // 长会话:消息数 > maxRows,最早的 maxRows+1 条都在窗口外,最后一条在窗口内。
    // 旧实现按 sequence 升序 LIMIT maxRows+1 取时间 → 得到旧时间 → 把活跃会话静默过滤。
    const repo = freshRepo('sqlite-long');
    const dbPath = path.join(mkTmp('sqlite-long-db'), 'conversations.sqlite');
    const now = Date.now();
    const old = now - 30 * 86400000;
    const messages = [];
    for (let i = 0; i < 5; i += 1) {
      messages.push({ data: { role: 'user', time: { created: old } }, parts: [{ type: 'text', text: `old ${i}` }] });
    }
    messages.push({
      data: { role: 'assistant', time: { created: now } },
      parts: [{ type: 'tool', callID: 'call-long', tool: 'Read', state: { status: 'running', input: {} } }],
    });
    buildSqlite(dbPath, [{ id: 'sess-long', cwd: repo, messages }]);
    useSqliteSource(repo, dbPath, 7, 3);
    const scan = out(cli(repo, 'relay_rescue', { action: 'scan' }));
    ok(/sess-long/.test(scan), '长会话(>maxRows)按最后一条消息时间判定窗口,不被静默过滤', scan.slice(0, 700));
  }

  // ==========================================================================
  console.log('\n== 8. dispatch 生命周期:死 pid 可 stale,活 pid 仍阻塞 ==');
  // ==========================================================================
  {
    const repo = freshRepo('dispatch-dead');
    const src = jsonlSource('dispatch-dead', 'p1', 'sess-dd', 'dd-a', pendingRecords(repo, 'dd-a', 'sess-dd'));
    ok(capturePending(repo, src.root, 'dd-a').status === 0, '死 pid 夹具 capture', '');
    const id = idsOf(repo)[0];
    ok(cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'dd-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE }).status === 0,
      '死 pid 夹具 takeover', '');
    writeJson(path.join(cardDir(repo, id), 'dispatch.json'), {
      status: 'running', pid: 999999, workerPid: 999999, cwd: repo,
      startedAt: new Date().toISOString(), finishedAt: '', exitCode: null, signal: null, error: '', outputBytes: 0,
    });
    const rep = cli(repo, 'relay_rescue', { action: 'report', id, model: 'dd-taker', summary: '死 pid 已 stale', confirm: true });
    ok(rep.status === 0, 'worker 发布 pid 后死亡 → report 不被永久阻塞', out(rep).slice(0, 700));
  }
  {
    const repo = freshRepo('dispatch-live');
    const src = jsonlSource('dispatch-live', 'p1', 'sess-dl', 'dl-a', pendingRecords(repo, 'dl-a', 'sess-dl'));
    ok(capturePending(repo, src.root, 'dl-a').status === 0, '活 pid 夹具 capture', '');
    const id = idsOf(repo)[0];
    ok(cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'dl-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE }).status === 0,
      '活 pid 夹具 takeover', '');
    writeJson(path.join(cardDir(repo, id), 'dispatch.json'), {
      status: 'running', pid: process.pid, workerPid: process.pid, cwd: repo,
      startedAt: new Date().toISOString(), finishedAt: '', exitCode: null, signal: null, error: '', outputBytes: 0,
    });
    const rep = cli(repo, 'relay_rescue', { action: 'report', id, model: 'dl-taker', summary: '活 pid 仍在跑', confirm: true });
    ok(rep.status === 1 && /运行|running|完成/.test(out(rep)), '活 pid 的 running 仍阻塞 report', out(rep).slice(0, 600));
  }
  {
    // 审计 I-4:子进程已退出、但 worker 仍活着(收尾窗口)→ 不得判 stale,report 必须继续阻塞,
    // 否则会放行第二次派发并与旧 worker 竞争同一个 dispatch.json。
    const repo = freshRepo('dispatch-worker-live');
    const src = jsonlSource('dispatch-worker-live', 'p1', 'sess-dw', 'dw-a', pendingRecords(repo, 'dw-a', 'sess-dw'));
    ok(capturePending(repo, src.root, 'dw-a').status === 0, 'worker 存活夹具 capture', '');
    const id = idsOf(repo)[0];
    ok(cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'dw-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE }).status === 0,
      'worker 存活夹具 takeover', '');
    writeJson(path.join(cardDir(repo, id), 'dispatch.json'), {
      status: 'running', pid: 999999, workerPid: process.pid, cwd: repo,
      startedAt: new Date().toISOString(), finishedAt: '', exitCode: null, signal: null, error: '', outputBytes: 0,
    });
    const rep = cli(repo, 'relay_rescue', { action: 'report', id, model: 'dw-taker', summary: 'worker 仍活', confirm: true });
    ok(rep.status === 1 && /运行|running|完成/.test(out(rep)), '子进程已死但 worker 尚活 → report 仍阻塞(不判 stale)', out(rep).slice(0, 600));
  }

  // ==========================================================================
  console.log('\n== 9. 终态 failed 允许同 model 显式重试 ==');
  // ==========================================================================
  {
    const repo = freshRepo('retry-failed');
    const src = jsonlSource('retry-failed', 'p1', 'sess-rf', 'rf-a', pendingRecords(repo, 'rf-a', 'sess-rf'));
    const marker = path.join(mkTmp('retry-marker'), 'launches.txt');
    const worker = path.join(mkTmp('retry-worker'), 'fail.mjs');
    writeFileSync(worker, `
import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], 'launch\\n');
process.exit(1);
`);
    useJsonlSource(repo, src.root);
    setAutoLaunch(repo, { enabled: true, command: [process.execPath, worker, marker], timeoutMs: 10000, maxOutputBytes: 65536 });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'rf-a', confirm: true }).status === 0, '重试夹具 capture', '');
    const id = idsOf(repo)[0];
    const t1 = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'rf-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(t1.status === 0, '重试夹具首次 takeover', out(t1).slice(0, 500));
    const failed = await waitFor(() => readDispatch(repo, id)?.status === 'failed');
    ok(failed, '首次自动拉起进入 failed 终态', JSON.stringify(readDispatch(repo, id)));
    const lines1 = existsSync(marker) ? read(marker).split('\n').filter(Boolean).length : 0;
    const t2 = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'rf-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(t2.status === 0, '同 model 对 failed 终态再次 takeover 成功', out(t2).slice(0, 700));
    const relaunched = await waitFor(() => existsSync(marker) && read(marker).split('\n').filter(Boolean).length >= 2);
    ok(relaunched, 'failed 终态允许同 model 显式重试(第二次启动 worker)', `lines=${lines1}->${existsSync(marker) ? read(marker).split('\n').filter(Boolean).length : 0}`);
  }

  // ==========================================================================
  console.log('\n== 10. 不存在的 autoLaunch cwd 在写 TASKS 前拒绝 ==');
  // ==========================================================================
  {
    const repo = freshRepo('cwd-missing');
    const src = jsonlSource('cwd-missing', 'p1', 'sess-cm', 'cm-a', pendingRecords(repo, 'cm-a', 'sess-cm'));
    useJsonlSource(repo, src.root);
    setAutoLaunch(repo, { enabled: true, command: [process.execPath, '-e', ''], cwd: 'missing-dir', timeoutMs: 5000, maxOutputBytes: 65536 });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'cm-a', confirm: true }).status === 0, 'cwd 夹具 capture', '');
    const id = idsOf(repo)[0];
    const tasksBefore = read(path.join(repo, 'TASKS.md'));
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'cm-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 1 && /cwd|目录|不存在/.test(out(tk)), '不存在的 cwd 被拒绝', out(tk).slice(0, 600));
    ok(read(path.join(repo, 'TASKS.md')) === tasksBefore, '拒绝时 TASKS.md 逐字节未变(无孤儿任务)');
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '拒绝时不启动 worker');
  }

  // ==========================================================================
  console.log('\n== 11. autoLaunch {{task}} 拿到新登记的 T### ==');
  // ==========================================================================
  {
    const repo = freshRepo('task-var');
    const src = jsonlSource('task-var', 'p1', 'sess-tv', 'tv-a', pendingRecords(repo, 'tv-a', 'sess-tv'));
    const marker = path.join(mkTmp('task-var-marker'), 'task.txt');
    const worker = path.join(mkTmp('task-var-worker'), 'task.mjs');
    writeFileSync(worker, `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], process.argv[3] || '');
`);
    useJsonlSource(repo, src.root);
    setAutoLaunch(repo, { enabled: true, command: [process.execPath, worker, marker, '{{task}}'], timeoutMs: 10000, maxOutputBytes: 65536 });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'tv-a', confirm: true }).status === 0, '{{task}} 夹具 capture', '');
    const id = idsOf(repo)[0];
    const tk = await engineCall(repo, { action: 'takeover', id, model: 'tv-taker', confirm: true, acceptance: 'test:scripts/tv.test.mjs' });
    ok(tk.isError !== true, '{{task}} 夹具 takeover', engineText(tk).slice(0, 600));
    const done = await waitFor(() => readDispatch(repo, id)?.status === 'completed');
    ok(done, '{{task}} worker 完成', JSON.stringify(readDispatch(repo, id)));
    const got = existsSync(marker) ? read(marker).trim() : '';
    const newTask = (read(path.join(repo, 'TASKS.md')).match(/^- \[ \] (T\d{3}) /m) || [])[1] || '';
    ok(/^T\d{3}$/.test(got), '{{task}} 注入的是新任务号(旧实现是空串)', `got=${JSON.stringify(got)}`);
    ok(got === newTask, '{{task}} 与 TASKS 新登记的任务号一致', `got=${got} task=${newTask}`);
  }

  // ==========================================================================
  console.log('\n== 12. report 超长/含密钥 summary 重试幂等 ==');
  // ==========================================================================
  {
    const repo = freshRepo('report-idem');
    const src = jsonlSource('report-idem', 'p1', 'sess-ri', 'ri-a', pendingRecords(repo, 'ri-a', 'sess-ri'));
    ok(capturePending(repo, src.root, 'ri-a').status === 0, 'report 幂等夹具 capture', '');
    const id = idsOf(repo)[0];
    ok(cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'ri-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE }).status === 0,
      'report 幂等夹具 takeover', '');
    const secret = 'sk-ant-api03-' + 'E'.repeat(28);
    // report summary 与 argv 同属「会把不可信文本回显」的路径:OpenRouter 形态也必须按卡片级规则脱敏。
    const orSecret = `sk-or-v1-${'E'.repeat(32)}`;
    const longSummary = `参考密钥 ${secret} 与 ${orSecret} ${'长'.repeat(2600)}`;
    const r1 = cli(repo, 'relay_rescue', { action: 'report', id, model: 'ri-taker', summary: longSummary, confirm: true });
    ok(r1.status === 0, '超长/含密钥 summary 首次 report 成功', out(r1).slice(0, 600));
    ok(!out(r1).includes(secret) && !out(r1).includes(orSecret), 'report 输出不回显密钥原文(Anthropic/OpenRouter)', out(r1).slice(0, 600));
    const r2 = cli(repo, 'relay_rescue', { action: 'report', id, model: 'ri-taker', summary: longSummary, confirm: true });
    ok(r2.status === 0 && /幂等重试/.test(out(r2)), '超长/含密钥 summary 原样重试幂等', out(r2).slice(0, 700));
    const stored = stateOf(repo, id).report || {};
    ok(typeof stored.summary === 'string' && Array.from(stored.summary).length <= 2000,
      'state.report.summary 有界(<=2000 code points)', String(stored.summary || '').length);
    ok(!stored.summary.includes(secret) && !stored.summary.includes(orSecret) && /REDACTED/.test(stored.summary),
      'state.report.summary 已脱敏(Anthropic/OpenRouter)', String(stored.summary || '').slice(-200));
    const r3 = cli(repo, 'relay_rescue', { action: 'report', id, model: 'ri-taker', summary: '完全不同的结果(短)', confirm: true });
    ok(r3.status === 1, '不同 summary 不得借幂等路径覆盖', out(r3).slice(0, 500));
  }

  // ==========================================================================
  console.log('\n== 13. state 写盘 CAS:读改写之间被外部修改 → 拒绝覆盖 ==');
  // ==========================================================================
  {
    const repo = freshRepo('state-cas');
    const src = jsonlSource('state-cas', 'p1', 'sess-sc', 'sc-a', pendingRecords(repo, 'sc-a', 'sess-sc'));
    ok(capturePending(repo, src.root, 'sc-a').status === 0, 'CAS 夹具 capture', '');
    const id = idsOf(repo)[0];
    ok(cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'sc-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE }).status === 0,
      'CAS 夹具 takeover', '');
    const statePath = path.join(cardDir(repo, id), 'state.json');
    const external = { ...stateOf(repo, id), note: 'external-writer', updatedAt: new Date().toISOString() };
    const externalRaw = `${JSON.stringify(external, null, 2)}\n`;
    const rep = cli(repo, 'relay_rescue', { action: 'report', id, model: 'sc-taker', summary: 'CAS 应拦下', confirm: true },
      { RELAY_RESCUE_TEST_MODE: '1', RELAY_TEST_EXTERNAL_STATE_WRITE: externalRaw });
    ok(rep.status === 1 && /CAS|冲突|被其他写入者/.test(out(rep)), '外部写入后 report 被 CAS 拒绝', out(rep).slice(0, 700));
    ok(read(statePath) === externalRaw, '外部写入被保留,没有被静默覆盖', read(statePath).slice(0, 300));
  }

  // ==========================================================================
  console.log('\n== 14. 卡片敏感文件 0600 ==');
  // ==========================================================================
  {
    const repo = freshRepo('mode');
    const src = jsonlSource('mode', 'p1', 'sess-md', 'md-a', pendingRecords(repo, 'md-a', 'sess-md'));
    useJsonlSource(repo, src.root);
    setAutoLaunch(repo, { enabled: true, command: [process.execPath, '-e', 'setTimeout(()=>{}, 400)'], timeoutMs: 10000, maxOutputBytes: 65536 });
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'md-a', confirm: true }).status === 0, '权限夹具 capture', '');
    const id = idsOf(repo)[0];
    ok(cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'md-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE }).status === 0,
      '权限夹具 takeover', '');
    const logPath = path.join(cardDir(repo, id), 'dispatch.log');
    await waitFor(() => existsSync(logPath), 8000);
    for (const [name, p] of [
      ['transcript.json', path.join(cardDir(repo, id), 'transcript.json')],
      ['state.json', path.join(cardDir(repo, id), 'state.json')],
      ['takeover.lock', path.join(cardDir(repo, id), 'takeover.lock')],
      ['dispatch.json', path.join(cardDir(repo, id), 'dispatch.json')],
      ['dispatch.log', logPath],
    ]) {
      ok(existsSync(p) && modeOf(p) === 0o600, `${name} 权限为 0600`, existsSync(p) ? modeOf(p).toString(8) : 'missing');
    }
  }

  // ==========================================================================
  console.log('\n== 15. session_start 简报从当前 state 派生来源与分类 ==');
  // ==========================================================================
  {
    const repo = freshRepo('brief');
    const src = jsonlSource('brief', 'p1', 'sess-br', 'br-a', quotaRecords(repo, 'br-a', 'sess-br'));
    ok(capturePending(repo, src.root, 'br-a').status === 0, '简报夹具 capture', '');
    const brief = out(cli(repo, 'relay_session_start', {}));
    const section = sectionOf(brief, '待接力');
    ok(/cc-ref/.test(section), '简报「待接力」显示来源 profile(不是 undefined)', section);
    ok(/额度|限流|quota/i.test(section), '简报「待接力」显示从 transcript 派生的分类', section);
    ok(!/undefined/.test(section), '简报「待接力」不出现 undefined', section);
  }

  // ==========================================================================
  console.log('\n== 16. takeover acceptance:校验、白名单、继承、兼容告警 ==');
  // ==========================================================================
  {
    // (a) 合法 test: 路径被原样写入 TASKS
    const repo = freshRepo('accept-test');
    const src = jsonlSource('accept-test', 'p1', 'sess-at', 'at-a', pendingRecords(repo, 'at-a', 'sess-at'));
    ok(capturePending(repo, src.root, 'at-a').status === 0, 'acceptance test: 夹具 capture', '');
    const id = idsOf(repo)[0];
    const tk = await engineCall(repo, {
      action: 'takeover', id, model: 'at-taker', confirm: true, acceptance: 'test:scripts/at.test.mjs',
    });
    ok(tk.isError !== true, '合法 test: acceptance 可 takeover', engineText(tk).slice(0, 600));
    ok(/验收: test:scripts\/at\.test\.mjs/.test(read(path.join(repo, 'TASKS.md'))), 'TASKS 写入传入的 test: 验收');
  }
  {
    // (b) 非法 acceptance 被拒绝,不写 TASKS/state/锁
    const repo = freshRepo('accept-bad');
    const src = jsonlSource('accept-bad', 'p1', 'sess-ab', 'ab-a', pendingRecords(repo, 'ab-a', 'sess-ab'));
    ok(capturePending(repo, src.root, 'ab-a').status === 0, '非法 acceptance 夹具 capture', '');
    const id = idsOf(repo)[0];
    const tasksBefore = read(path.join(repo, 'TASKS.md'));
    const tk = await engineCall(repo, {
      action: 'takeover', id, model: 'ab-taker', confirm: true, acceptance: 'rm -rf /',
    });
    ok(tk.isError === true && /acceptance|验收|白名单/.test(engineText(tk)), '非白名单命令 acceptance 被拒绝', engineText(tk).slice(0, 600));
    ok(read(path.join(repo, 'TASKS.md')) === tasksBefore, '拒绝时 TASKS.md 未变');
    ok(!stateOf(repo, id).takeover, '拒绝时 state.takeover 未写入');
    ok(!existsSync(path.join(cardDir(repo, id), 'takeover.lock')), '拒绝时未遗留接力锁');
  }
  {
    // (c) manifest.acceptance.commands 白名单命令可用
    const repo = freshRepo('accept-whitelist');
    mutateManifest(repo, (m) => { m.acceptance = { commands: ['npm test'] }; });
    const src = jsonlSource('accept-whitelist', 'p1', 'sess-aw', 'aw-a', pendingRecords(repo, 'aw-a', 'sess-aw'));
    ok(capturePending(repo, src.root, 'aw-a').status === 0, '白名单夹具 capture', '');
    const id = idsOf(repo)[0];
    const tk = await engineCall(repo, {
      action: 'takeover', id, model: 'aw-taker', confirm: true, acceptance: 'npm test',
    });
    ok(tk.isError !== true, 'manifest 白名单命令可 takeover', engineText(tk).slice(0, 600));
    ok(/验收: npm test/.test(read(path.join(repo, 'TASKS.md'))), 'TASKS 写入白名单命令验收');
  }
  {
    // (d) 旧卡已有 task:继承该任务在 TASKS 里的验收
    const repo = freshRepo('accept-inherit');
    const tasksPath = path.join(repo, 'TASKS.md');
    const tasks = read(tasksPath);
    const injected = tasks.replace('## 待办', '## 待办\n- [ ] T900 继承验收夹具\n  验收: test:scripts/inherit.test.mjs\n');
    writeFileSync(tasksPath, injected);
    const src = jsonlSource('accept-inherit', 'p1', 'sess-ai', 'ai-a', pendingRecords(repo, 'ai-a', 'sess-ai'));
    useJsonlSource(repo, src.root);
    ok(cli(repo, 'relay_rescue', { action: 'capture', id: 'ai-a', confirm: true, task: 'T900' }).status === 0,
      '继承夹具 capture(task=T900)', '');
    const id = idsOf(repo)[0];
    const tk = await engineCall(repo, { action: 'takeover', id, model: 'ai-taker', confirm: true });
    ok(tk.isError !== true, '已有 task 的卡 takeover 无需重复提供 acceptance', engineText(tk).slice(0, 700));
    ok(/继承|test:scripts\/inherit\.test\.mjs/.test(engineText(tk)), 'takeover 输出显示继承的验收', engineText(tk).slice(0, 700));
  }
  {
    // (e) T077 裁决:旧调用缺失 acceptance 已从「兼容告警」翻转为硬拒绝;
    // TASKS 必须逐字节不变,且不能留下半写状态。
    const repo = freshRepo('accept-legacy');
    const src = jsonlSource('accept-legacy', 'p1', 'sess-al', 'al-a', pendingRecords(repo, 'al-a', 'sess-al'));
    ok(capturePending(repo, src.root, 'al-a').status === 0, '严格化夹具 capture', '');
    const id = idsOf(repo)[0];
    const tasksBefore = read(path.join(repo, 'TASKS.md'));
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'al-taker', confirm: true });
    ok(tk.status === 1, '旧调用(无 acceptance)被硬拒绝(T077 翻转)', out(tk).slice(0, 600));
    ok(/acceptance|验收/.test(out(tk)) && /修复:/.test(out(tk)), '拒绝信息给出可执行 acceptance 指引', out(tk).slice(0, 700));
    ok(read(path.join(repo, 'TASKS.md')) === tasksBefore, '拒绝时 TASKS.md 逐字节未变(不再写默认验收)');
    ok(!stateOf(repo, id).takeover, '拒绝时 state.takeover 未写入');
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
