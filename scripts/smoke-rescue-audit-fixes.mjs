// 审计修复回归:适配器契约与临时仓库中的接管、恢复、快照和发现行为。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './fixtures/optional-node-sqlite.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const { classifyFromSignals, relayRescue } = await import(path.join(root, 'src/engines/rescue.mjs'));
const { dispatch } = await import(path.join(root, 'src/contract.mjs'));
const { parseWithFieldMap, resolveAllProfiles } = await import(path.join(root, 'src/engines/rescue-profiles.mjs'));
const {
  resolveReceiverProfiles, validateCardWithReceiver, buildReceiverInvocation,
} = await import(path.join(root, 'src/engines/rescue-receiver.mjs'));

const { sqliteConversationProfile } = await import(path.join(root, 'src/engines/rescue-sqlite-profile.mjs'));

let pass = 0;
let fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass += 1; console.log(`ok ${pass} - ${label}`); }
  else { fail += 1; console.error(`not ok ${pass + fail} - ${label}${detail ? ` | ${detail}` : ''}`); }
};

// --- I-11:分类顺序(未配对工具调用优先于行级损坏) ---
{
  const cls = classifyFromSignals({
    signals: {
      pendingToolUse: new Set(['call-1']),
      parseIssues: ['1/3 行 JSON 无法解析(数据不完整)'],
      lastRecordKind: 'assistant',
      explicitCompletion: false,
    },
    hasTranscript: true,
  });
  ok(cls.kind === 'interrupted', 'I-11:半写尾行 + 未配对工具调用 → interrupted(不是数据损坏)', JSON.stringify(cls));
  const corrupt = classifyFromSignals({
    signals: { pendingToolUse: new Set(), parseIssues: ['1/3 行 JSON 无法解析'], lastRecordKind: 'assistant' },
    hasTranscript: true,
  });
  ok(corrupt.kind === 'error', 'I-11:仅坏行、无悬空调用 → 数据损坏', JSON.stringify(corrupt));
}

// --- P-1:畸形 filePattern 只跳过自己 ---
{
  const list = await resolveAllProfiles({
    builtin: [],
    specs: [
      { id: 'bad-pattern', kind: 'jsonl-message', filePattern: 'agent-([' },
      { id: 'good-meta', kind: 'json-metadata', metaFile: 'metadata.json' },
    ],
  });
  const errors = list.errors || [];
  ok(errors.length === 1 && /bad-pattern/.test(errors[0].error), 'P-1:非法 filePattern 被逐条隔离', JSON.stringify(errors));
  ok(list.some((p) => p.id === 'good-meta') && !list.some((p) => p.id === 'bad-pattern'),
    'P-1:合法描述符仍然注册,非法描述符不出现');
}

// --- I-3:receiver 注册表逐条隔离 ---
{
  const list = await resolveReceiverProfiles({
    specs: [
      { id: 'good', versions: ['1.0'], command: 'echo', args: ['{{cardPath}}'] },
      { id: 'typo', command: 'echo' },
    ],
  });
  ok(list.some((r) => r.id === 'good'), 'I-3:一条坏 spec 不影响合法 receiver');
  ok((list.errors || []).length === 1 && /typo/.test(list.errors[0].error), 'I-3:坏 spec 的诊断保留在 errors', JSON.stringify(list.errors));
}

// --- E1:异步 validateCard 被等待 ---
{
  const asyncRx = {
    id: 'async-validate', harness: 'async-validate', versions: ['1.0'],
    validateCard: async () => ({ ok: true, errors: [] }),
    buildInvocation: async () => ({ argv: ['echo'], cwd: '/tmp', env: {}, mode: 'fresh' }),
  };
  const [rx] = await resolveReceiverProfiles({ fns: [asyncRx] });
  const check = await validateCardWithReceiver(rx, { schemaVersion: 2 });
  ok(check.ok === true, 'E1:async validateCard 返回的 Promise 被正确等待', JSON.stringify(check));
}

// --- I-1:空 accountAlias 回退到卡片记录值 ---
{
  const card = {
    schemaVersion: 2,
    receiver: { harness: 'recv-x', accountAlias: 'acct-a', model: 'agent-a' },
    workspace: { executionRoot: '/tmp' },
    evidence: { snapshot: { ref: '' } },
    task: { id: 'T900' },
    handoff: { idempotencyKey: 'idem-x' },
    provenance: {},
  };
  const [rx] = await resolveReceiverProfiles({
    specs: [{ id: 'recv-x', versions: ['1.0'], command: 'echo', args: ['{{accountAlias}}', '{{cardPath}}'] }],
  });
  const inv = await buildReceiverInvocation({
    receiver: rx,
    card,
    ctx: { cardPath: '/tmp/card.json', accountAlias: '' },
  });
  ok(inv.env.RELAY_RESCUE_ACCOUNT_ALIAS === 'acct-a', 'I-1:未传 account 时 env 回退卡片别名', inv.env.RELAY_RESCUE_ACCOUNT_ALIAS);
  ok(inv.argv.includes('acct-a'), 'I-1:{{accountAlias}} 占位符回退卡片别名', inv.argv.join(' '));
}

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value) + '\n');
const content = (result) => result.content.map(({ text }) => text).join('\n');
const runCli = (repo, tool, args = {}) => {
  const result = spawnSync(process.execPath, [path.join(root, 'src/cli.mjs'), tool, '--root', repo, '--json', JSON.stringify(args)],
    { encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) throw new Error(result.error?.message || result.stdout + result.stderr);
  return result.stdout;
};
const fixture = async (name, test) => {
  const temp = mkdtempSync(path.join(tmpdir(), `relay-audit-${name}-`));
  try {
    const repo = path.join(temp, 'repo');
    mkdirSync(repo);
    runCli(repo, 'relay_init', { name });
    const manifestPath = path.join(repo, '.relay', 'manifest.json');
    const configure = (rescue) => {
      const manifest = json(manifestPath);
      writeJson(manifestPath, { ...manifest, rescue: { ...manifest.rescue, ...rescue } });
    };
    const source = path.join(temp, 'agent-audit.jsonl');
    writeFileSync(source, JSON.stringify({ type: 'user', cwd: repo, message: { role: 'user', content: 'fixture' } }) + '\ninvalid fixture line\n');
    const rescue = (args) => relayRescue({ root: repo, ...args });
    const cardDir = () => {
      const cards = path.join(repo, '.relay', 'rescue');
      return path.join(cards, readdirSync(cards).find((name) => name.startsWith('rs-')));
    };
    const capture = async () => {
      const result = await rescue({ action: 'capture', source, id: 'audit', confirm: true });
      if (result.isError) throw new Error(content(result));
      return cardDir();
    };
    await test({ repo, temp, source, rescue, configure, capture, cardDir });
  } catch (error) {
    ok(false, `${name} fixture`, error.message);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};
const takeoverArgs = (dir) => ({ action: 'takeover', id: path.basename(dir), model: 'audit-model', confirm: true, acceptance: 'test:scripts/audit.test.mjs' });
const receiver = { id: 'fixture', versions: ['1.0'], command: process.execPath, args: ['-e', '0', '{{cardPath}}'] };
const installActiveBinding = (repo, task = 'T900') => {
  const executionRoot = path.join(repo, '.relay', 'worktrees', task);
  mkdirSync(executionRoot, { recursive: true });
  const bindingsPath = path.join(repo, '.relay', 'collab', 'bindings.json');
  mkdirSync(path.dirname(bindingsPath), { recursive: true });
  writeJson(bindingsPath, {
    version: 1,
    bindings: [{
      version: 1,
      bindingId: 'binding-t088',
      runId: 'run-t088',
      mode: 'worktree',
      controlRoot: repo,
      initiatorId: 'initiator-t088',
      status: 'active',
      task,
      executionRoot,
      executionBranch: `relay/${task}`,
      baseSha: 'a'.repeat(40),
      claimGeneration: `claim:${'b'.repeat(64)}`,
    }],
  });
  return executionRoot;
};

await fixture('reanchor', async ({ repo, rescue, configure, capture }) => {
  configure({ receivers: [receiver] });
  const dir = await capture();
  const args = takeoverArgs(dir);
  // 在原子 rename 的边界退出,让真实 takeover 留下每一阶段的磁盘状态。
  const interrupt = `
    import { readFileSync } from 'node:fs';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const [stage, args] = process.argv.slice(1);
    const rename = fs.rename;
    fs.rename = async (src, target) => {
      const name = path.basename(target);
      if (stage === 'commit' && name === 'state.json') {
        const state = JSON.parse(readFileSync(src, 'utf8'));
        if (state.takeover && !state.cardPendingSha256) process.exit(81);
      }
      if (stage === 'card' && name === 'card.json') process.exit(82);
      return rename(src, target);
    };
    syncBuiltinESMExports();
    const { relayRescue } = await import('./src/engines/rescue.mjs');
    const result = await relayRescue(JSON.parse(args));
    throw new Error(JSON.stringify(result.content));
  `;
  const stopAt = (stage, extra = {}) => spawnSync(process.execPath,
    ['--input-type=module', '-e', interrupt, stage, JSON.stringify({ root: repo, ...args, ...extra })],
    { cwd: root, encoding: 'utf8', timeout: 10000 });
  const first = stopAt('commit');
  const show = () => rescue({ action: 'show', id: args.id });
  ok(first.status === 81 && !(await show()).isError, 'I-2:第一次中断后的 pending 锚点可用', first.stderr);
  const second = stopAt('card', { receiver: receiver.id });
  ok(second.status === 82 && !(await show()).isError, 'I-2:重试预写后再中断,原卡仍可读取', second.stderr);
  const resumed = await rescue(args);
  const state = json(path.join(dir, 'state.json'));
  const sha = createHash('sha256').update(readFileSync(path.join(dir, 'card.json'))).digest('hex');
  ok(!resumed.isError && state.cardSha256 === sha && !state.cardPendingSha256, 'I-2:再次重试完成提交并清掉 pending');
});

await fixture('dispatch', async ({ rescue, configure, capture }) => {
  configure({ receivers: [receiver] });
  const dir = await capture();
  const args = takeoverArgs(dir);
  const dispatchPath = path.join(dir, 'dispatch.json');
  const statePath = path.join(dir, 'state.json');
  const first = await rescue({ ...args, receiver: receiver.id, receiverVersion: '1.0' });
  if (first.isError) throw new Error(content(first));
  const deadline = Date.now() + 5000;
  while (json(dispatchPath).status === 'running' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  if (json(dispatchPath).status !== 'completed') throw new Error('fixture receiver did not complete');
  const retry = await rescue({ ...args, receiver: receiver.id });
  ok(!retry.isError && json(statePath).takeover.receiverVersion === '1.0' && json(path.join(dir, 'card.json')).receiver.version === '1.0',
    'I-1:同 model 和 receiver 省略版本时卡片与 state 都保留版本');
  const mismatched = json(statePath);
  mismatched.takeover.receiverVersion = null;
  writeJson(statePath, mismatched);
  const repaired = await rescue({ ...args, receiver: receiver.id });
  ok(!repaired.isError && json(statePath).takeover.receiverVersion === '1.0',
    'I-1:同接手方从已校验卡片补回旧状态缺失的版本');
  // 换 receiver id、同 harness、省略版本:卡片与 state 必须继承同一版本(复验残留口径)。
  configure({ receivers: [receiver, { ...receiver, id: 'fixture-b', harness: 'fixture' }] });
  const switched = await rescue({ ...args, receiver: 'fixture-b' });
  ok(!switched.isError && json(statePath).takeover.receiverVersion === '1.0'
    && json(path.join(dir, 'card.json')).receiver.version === '1.0',
    'I-1:换 receiver(同 harness)省略版本时卡片与 state 继承同一版本');
  const aged = new Date(Date.now() - 180000);
  writeJson(dispatchPath, { status: 'running', pid: null, workerPid: process.pid, startedAt: aged.toISOString() });
  utimesSync(dispatchPath, aged, aged);
  const report = await rescue({ action: 'report', id: args.id, model: args.model, summary: 'fixture complete', confirm: true });
  ok(report.isError && /仍在运行/.test(content(report)) && json(statePath).takeover?.model === args.model,
    'I-4:未发布子进程 PID 的占位超龄但 worker 存活时禁止 report');
});

await fixture('profile', async ({ repo, temp, source, rescue, configure, cardDir }) => {
  configure({ sources: [{ profile: 'probe', root: temp }], profiles: [{ id: 'bad-fixture', kind: 'jsonl-message', filePattern: '([' }] });
  let probes = 0;
  const profile = {
    id: 'probe', title: 'disabled probe fixture', roots: () => [], capabilities: { liveness: false },
    async discover() { return [{ profile: this.id, agentId: 'audit', cwd: repo, sourcePath: source, transcriptPath: source }]; },
    parse: (text) => parseWithFieldMap(text, {}),
    async probeLiveness() { probes++; return { state: 'alive', evidence: [] }; },
  };
  const saved = process.env.RELAY_RESCUE_TEST_PROFILES;
  process.env.RELAY_RESCUE_TEST_PROFILES = '1';
  const run = (args) => rescue({ ...args, _profiles: [profile] });
  try {
    const scan = await run({ action: 'scan' });
    ok(!scan.isError && /描述符声明被跳过\(bad-fixture\)/.test(content(scan)), 'P-1:scan 输出无效来源描述符诊断');
    const cap = await run({ action: 'capture', id: 'audit', confirm: true });
    if (cap.isError) throw new Error(content(cap));
    const dir = cardDir();
    const show = await run({ action: 'show', id: path.basename(dir) });
    const takeover = await run(takeoverArgs(dir));
    ok(!show.isError && !takeover.isError && probes === 0, 'I-6:scan/capture/show/takeover 尊重 liveness:false');
  } finally {
    if (saved === undefined) delete process.env.RELAY_RESCUE_TEST_PROFILES;
    else process.env.RELAY_RESCUE_TEST_PROFILES = saved;
  }
});

await fixture('large-deletion', async ({ repo, capture }) => {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  const deleted = path.join(repo, 'large fixture.txt');
  writeFileSync(deleted, ('a'.repeat(1023) + '\n').repeat(35 * 1024));
  const replacedDir = path.join(repo, 'replaced');
  mkdirSync(replacedDir);
  writeFileSync(path.join(replacedDir, 'child.txt'), 'tracked child\n');
  git('add', 'large fixture.txt', 'replaced');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'large tracked fixture');
  unlinkSync(deleted);
  rmSync(replacedDir, { recursive: true });
  writeFileSync(replacedDir, 'now a file\n');
  writeFileSync(path.join(repo, 'small.txt'), 'small worktree update\n');
  const dir = await capture();
  const state = json(path.join(dir, 'state.json'));
  const changes = state.snapshotRef ? git('diff', '--name-status', 'HEAD', state.snapshotRef).toString() : '';
  ok(/D\s+large fixture\.txt/.test(changes) && /A\s+small\.txt/.test(changes),
    'I-7:大体积删除与小文件修改共同进入快照', state.snapshotNote);
  ok(/D\s+replaced\/child\.txt/.test(changes) && /A\s+replaced(?:\n|$)/.test(changes),
    'I-7:目录替换为普通文件时仍保留全部变更', state.snapshotNote);
});

await fixture('legacy-binding-dry-run', async ({ repo, source, rescue, cardDir }) => {
  const captured = await rescue({
    action: 'capture', source, id: 'audit', task: 'T900', confirm: true,
  });
  if (captured.isError) throw new Error(content(captured));
  const dir = cardDir();
  const id = path.basename(dir);
  const taken = await rescue(takeoverArgs(dir));
  if (taken.isError) throw new Error(content(taken));
  installActiveBinding(repo, 'T900');

  const statePath = path.join(dir, 'state.json');
  const stateBefore = readFileSync(statePath, 'utf8');
  const entriesBefore = readdirSync(dir).sort().join('\n');
  const dryCases = [
    ['capture', { action: 'capture', source, id: 'audit' }],
    ['checkpoint', { action: 'checkpoint', source, id: 'audit' }],
    ['takeover', { action: 'takeover', id, model: 'audit-model', acceptance: 'test:scripts/audit.test.mjs' }],
    ['report', { action: 'report', id, model: 'audit-model', summary: 'dry-run report' }],
    ['drop', { action: 'drop', id, model: 'audit-model' }],
  ];
  for (const [action, args] of dryCases) {
    const viaDispatch = await dispatch('relay_rescue', { root: repo, ...args });
    ok(!/active collaboration run|legacy .* writes are blocked|被协作绑定阻止/.test(content(viaDispatch))
      && /dry-run/.test(content(viaDispatch)),
    `legacy binding: dispatch 对 ${action} dry-run 不触发写守卫`, content(viaDispatch));

    const direct = await rescue(args);
    ok(!/active collaboration run|legacy .* writes are blocked/.test(content(direct))
      && /dry-run/.test(content(direct)),
    `legacy binding: rescue 引擎对 ${action} 在 confirm 校验后返回 dry-run`, content(direct));
  }
  ok(readFileSync(statePath, 'utf8') === stateBefore && readdirSync(dir).sort().join('\n') === entriesBefore,
    'legacy binding: rescue dry-run 不写 state 或新增接力单文件');

  const restructureDry = await dispatch('relay_restructure', { root: repo });
  ok(!/active collaboration run|legacy .* writes are blocked|被协作绑定阻止/.test(content(restructureDry))
    && /干跑/.test(content(restructureDry)),
  'legacy binding: relay_restructure dry-run 不受写守卫误伤', content(restructureDry));
  const restructureConfirm = await dispatch('relay_restructure', { root: repo, confirm: true });
  ok(/active collaboration run|legacy .* writes are blocked|被协作绑定阻止/.test(content(restructureConfirm)),
    'legacy binding: relay_restructure confirm 仍被写守卫拒绝', content(restructureConfirm));

  const scan = await dispatch('relay_rescue', { root: repo, action: 'scan' });
  const show = await dispatch('relay_rescue', { root: repo, action: 'show', id });
  ok(!scan.isError && !show.isError
    && !/active collaboration run|legacy .* writes are blocked|被协作绑定阻止/.test(content(scan) + content(show)),
  'legacy binding: scan/show 只读动作保持可用', content(scan).slice(0, 300) + content(show).slice(0, 300));

  const confirmCases = [
    ['capture', { action: 'capture', source, id: 'audit', confirm: true }],
    ['checkpoint', { action: 'checkpoint', source, id: 'audit', confirm: true }],
    ['takeover', { ...takeoverArgs(dir) }],
    ['report', { action: 'report', id, model: 'audit-model', summary: 'confirmed report', confirm: true }],
    ['drop', { action: 'drop', id, model: 'audit-model', confirm: true }],
  ];
  for (const [action, args] of confirmCases) {
    const viaDispatch = await dispatch('relay_rescue', { root: repo, ...args });
    ok(viaDispatch.isError && /active collaboration run run-t088 owns T900/.test(content(viaDispatch)),
      `legacy binding: dispatch 对 ${action} confirm 维持写守卫`, content(viaDispatch));

    const direct = await rescue(args);
    ok(direct.isError && /active collaboration run|legacy rescue_.* writes are blocked/.test(content(direct)),
      `legacy binding: rescue 引擎对 ${action} confirm 维持写前复核`, content(direct));
  }
  ok(readFileSync(statePath, 'utf8') === stateBefore && readdirSync(dir).sort().join('\n') === entriesBefore,
    'legacy binding: 被拒绝的 confirm 不写 state 或接力单目录');
});

await fixture('legacy-binding-export', async ({ repo, source, rescue, cardDir }) => {
  const captured = await rescue({
    action: 'capture', source, id: 'audit', task: 'T900', confirm: true,
  });
  if (captured.isError) throw new Error(content(captured));
  const dir = cardDir();
  const id = path.basename(dir);
  installActiveBinding(repo, 'T900');

  const statePath = path.join(dir, 'state.json');
  const handoffPath = path.join(dir, 'handoff.json');
  const stateBefore = readFileSync(statePath, 'utf8');
  const dryDispatch = await dispatch('relay_rescue', { root: repo, action: 'export', id });
  ok(!/active collaboration run|legacy .* writes are blocked|被协作绑定阻止/.test(content(dryDispatch))
    && /dry-run/.test(content(dryDispatch)) && !existsSync(handoffPath)
    && readFileSync(statePath, 'utf8') === stateBefore,
  'legacy binding: dispatch export dry-run 不被写守卫误伤且零写盘', content(dryDispatch));
  const dryDirect = await rescue({ action: 'export', id });
  ok(!/active collaboration run|legacy .* writes are blocked/.test(content(dryDirect))
    && /dry-run/.test(content(dryDirect)) && !existsSync(handoffPath)
    && readFileSync(statePath, 'utf8') === stateBefore,
  'legacy binding: rescue 引擎 export dry-run 在首次写盘前返回', content(dryDirect));

  const confirmDispatch = await dispatch('relay_rescue', {
    root: repo, action: 'export', id, confirm: true,
  });
  ok(confirmDispatch.isError && /被协作绑定阻止/.test(content(confirmDispatch))
    && !existsSync(handoffPath) && readFileSync(statePath, 'utf8') === stateBefore,
  'legacy binding: dispatch export confirm 在写 handoff/state 前被拒绝', content(confirmDispatch));

  rmSync(handoffPath, { force: true });
  writeFileSync(statePath, stateBefore);
  const confirmDirect = await rescue({ action: 'export', id, confirm: true });
  ok(confirmDirect.isError && /active collaboration run|legacy .* writes are blocked/.test(content(confirmDirect))
    && !existsSync(handoffPath) && readFileSync(statePath, 'utf8') === stateBefore,
  'legacy binding: rescue 引擎 export confirm 在首次写盘前复核并拒绝', content(confirmDirect));
});

await fixture('sqlite', async ({ temp }) => {
  if (!DatabaseSync) {
    console.log('BLOCKED: SQLite query and fallback checks require node:sqlite.');
    return;
  }
  const file = path.join(temp, 'fixture.db');
  const db = new DatabaseSync(file);
  const now = Math.floor(Date.now() / 1000);
  try {
    db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER);`);
    const addSession = db.prepare('INSERT INTO session (id) VALUES (?)');
    const addMessage = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    for (const sid of ['a', 'b', 'c', 'd']) addSession.run(sid);
    addMessage.run('a1', 'a', JSON.stringify({ time: { created: now - 864000 } }), 2);
    addMessage.run('a2', 'a', JSON.stringify({ time: { created: now } }), 2);
    addMessage.run('b1', 'b', JSON.stringify({ time: { created: now - 864000 } }), 1);
    addMessage.run('d1', 'd', 'not JSON', 1);
    db.exec(`CREATE TABLE numeric_session (id INTEGER PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT);
      INSERT INTO numeric_session (id) VALUES (1);
      CREATE TABLE real_session (id REAL PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT);
      INSERT INTO real_session (id) VALUES (1.0);`);
    addMessage.run('n1', '001', JSON.stringify({ time: { created: now - 100 } }), 1);
    addMessage.run('n2', '1', JSON.stringify({ time: { created: now } }), 1);
  } finally { db.close(); }
  const profile = sqliteConversationProfile({ id: 'audit-db' });
  const prepare = DatabaseSync.prototype.prepare;
  let queries = 0;
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql);
    for (const method of ['get', 'all', 'iterate']) {
      const execute = stmt[method].bind(stmt);
      stmt[method] = (...params) => { queries++; return execute(...params); };
    }
    return stmt;
  };
  try {
    const found = await profile.discover(file);
    ok(queries <= 2 && found.map((c) => c.agentId).join() === 'a,c,d' && found[0].mtimeMs === now * 1000,
      'I-10:无索引全量发现批量查询,保留末条排序、时窗与 mtime 兜底', `queries=${queries}`);
    queries = 0;
    const matched = await profile.discover(file, { match: (c) => c.agentId === 'a' });
    ok(queries <= 2 && matched[0]?.mtimeMs === now * 1000, 'I-10:按 ID 查询只读取匹配会话的消息');
    for (const session of ['numeric_session', 'real_session']) {
      const numeric = sqliteConversationProfile({ id: 'numeric-db', tables: { session } });
      const numericFound = await numeric.discover(file);
      const numericMatched = await numeric.discover(file, { match: (c) => c.agentId === '1' });
      ok(numericFound.length === 1 && numericFound[0].mtimeMs === numericMatched[0]?.mtimeMs,
        `I-10:${session} 会话 ID 按原参数语义匹配文本消息 ID`);
    }
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql.includes('ROW_NUMBER()')) throw new Error('no such function: row_number');
      return prepare.call(this, sql);
    };
    const fallback = await profile.discover(file);
    ok(JSON.stringify(fallback) === JSON.stringify(found), 'I-10:窗口函数不可用时回退并保留发现结果');
  } finally { DatabaseSync.prototype.prepare = prepare; }
});

console.log(`\n${pass} passed / ${fail} failed`);
if (fail) process.exitCode = 1;
