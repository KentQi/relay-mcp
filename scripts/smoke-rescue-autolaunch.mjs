#!/usr/bin/env node
// T051 冒烟:manifest 声明的通用自动拉起(argv,不经 shell,不绑定任何 harness)。
//
// 红线:
//   1) 默认关闭:未配置 autoLaunch 时 takeover 只生成接力单,不启动任何进程;
//   2) 配置 {enabled:true, command:[...]} 后,takeover 自动启动**独立后台 worker**;
//   3) command 是 argv 数组,不经 shell;prompt 里的 `; touch ...` 不会被当命令执行;
//   4) worker 把子进程输出写入 .relay/rescue/<id>/dispatch.log,退出状态写 dispatch.json;
//   5) 同一 model 重复 takeover 不重复启动;report/drop 在 dispatch running 时被拒;
//   6) 超时/输出超限会终止子进程并写明确状态;
//   7) 配置非法(非数组/NUL/危险 cwd)在启动前拒绝,不留半写;
//   8) 核心仍零 harness 专有名。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const RELAY = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(RELAY, 'src', 'cli.mjs');
// T077:新任务必须带可执行验收。
const TAKEOVER_ACCEPTANCE = 'test:scripts/launch-acceptance.test.mjs';
let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + String(extra).slice(0, 600) : ''}`); }
};
const tmpDirs = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `relay-launch-${tag}-`));
  tmpDirs.push(d);
  return d;
};
const cli = (root, tool, args = {}) => spawnSync(process.execPath, [CLI, tool, '--root', root, '--json', JSON.stringify(args)], {
  encoding: 'utf8', timeout: 120000,
});
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const fresh = (tag) => {
  const d = mkTmp(tag);
  const r = cli(d, 'relay_init', { name: `launch ${tag}` });
  if (r.status !== 0) throw new Error(`relay_init 失败:${out(r).slice(0, 600)}`);
  return d;
};
const idsOf = (root) => {
  const d = path.join(root, '.relay', 'rescue');
  return existsSync(d) ? readdirSync(d).filter((x) => !x.startsWith('.')).sort() : [];
};
import { readdirSync } from 'node:fs';
const cardDir = (root, id) => path.join(root, '.relay', 'rescue', id);
const readDispatch = (root, id) => {
  const p = path.join(cardDir(root, id), 'dispatch.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
};
const waitDispatch = async (root, id, status, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const d = readDispatch(root, id);
    if (d && d.status === status) return d;
    await new Promise((r) => setTimeout(r, 50));
  }
  return readDispatch(root, id);
};
const setAutoLaunch = (root, autoLaunch) => {
  const p = path.join(root, '.relay', 'manifest.json');
  const m = JSON.parse(readFileSync(p, 'utf8'));
  m.rescue = { ...(m.rescue || {}), autoLaunch };
  writeFileSync(p, JSON.stringify(m, null, 2) + '\n');
};
const makeSource = (root, sourceRoot, agentId = 'launch-agent') => {
  const d = path.join(sourceRoot, 'parent', `agent-${agentId}`);
  mkdirSync(d, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(path.join(d, 'metadata.json'), JSON.stringify({
    agentId, cwd: root, workspaceRoot: root, prompt: '完成被中断的任务', status: 'failed',
    error: '[1308][已达到 5 小时的使用上限。]', parentSessionId: 'parent',
    createdAt: now, updatedAt: now,
  }));
  const mp = path.join(root, '.relay', 'manifest.json');
  const m = JSON.parse(readFileSync(mp, 'utf8'));
  m.rescue = {
    ...(m.rescue || {}),
    sources: [{ profile: 'launch-meta', root: sourceRoot }],
    profiles: [{ id: 'launch-meta', kind: 'json-metadata', metaFile: 'metadata.json' }],
    // 夹具时间戳已是相对时间;365 天窗口是额外保险,防止套件随墙钟老化。
    maxAgeDays: 365,
  };
  writeFileSync(mp, JSON.stringify(m, null, 2) + '\n');
};

const workerScript = path.join(mkTmp('worker'), 'worker.mjs');
writeFileSync(workerScript, `
import { writeFileSync } from 'node:fs';
const [prompt, marker] = process.argv.slice(2);
writeFileSync(marker, prompt);
process.stdout.write('LAUNCHED:' + prompt);
`);

try {
  console.log('== 1. 默认关闭 ==');
  {
    const repo = fresh('off');
    const src = mkTmp('src');
    makeSource(repo, src);
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id: 'launch-agent', model: 'taker-off', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    // takeover 需要先 capture;这里先 capture 再 takeover
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    ok(cap.status === 0, 'capture 成功', out(cap).slice(0, 300));
    const id = idsOf(repo)[0];
    const tk2 = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'taker-off', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk2.status === 0, '默认配置下 takeover 成功', out(tk2).slice(0, 300));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '默认不启动后台 worker');
    ok(!/自动拉起|dispatch/i.test(out(tk2)), '输出明确未配置自动拉起(或静默跳过)');
    void tk;
  }

  console.log('\n== 2. argv 自动拉起 + 占位符 + 不经 shell ==');
  {
    const repo = fresh('on');
    const src = mkTmp('src');
    makeSource(repo, src);
    const marker = path.join(mkTmp('marker'), 'prompt.txt');
    const sentinel = path.join(mkTmp('sentinel'), 'must-not-exist');
    const injected = `完成被中断的任务; touch ${sentinel}`;
    // 改元数据 prompt 注入串
    const metaPath = path.join(src, 'parent', 'agent-launch-agent', 'metadata.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.prompt = injected;
    writeFileSync(metaPath, JSON.stringify(meta));
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, workerScript, '{{prompt}}', marker],
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    });
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    ok(cap.status === 0, 'capture 成功', out(cap).slice(0, 300));
    const id = idsOf(repo)[0];
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'taker-on', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 0, 'takeover 自动拉起成功', out(tk).slice(0, 500));
    ok(/自动拉起|dispatch|后台/i.test(out(tk)), 'takeover 输出报告自动拉起状态', out(tk).slice(0, 500));
    const done = await waitDispatch(repo, id, 'completed');
    ok(done && done.status === 'completed', 'worker 完成并写 dispatch.json', JSON.stringify(done));
    ok(done && done.exitCode === 0, '记录子进程 exitCode=0', JSON.stringify(done));
    ok(existsSync(marker), '子进程收到 prompt 参数');
    ok(existsSync(marker) && readFileSync(marker, 'utf8') === injected, 'prompt 原样传递(含 shell 元字符)');
    ok(!existsSync(sentinel), 'shell 元字符未被执行(不经 shell)');
    const log = readFileSync(path.join(cardDir(repo, id), 'dispatch.log'), 'utf8');
    ok(log.includes('LAUNCHED:'), '子进程 stdout 写入 dispatch.log', log.slice(0, 200));
    const shown = out(cli(repo, 'relay_rescue', { id }, {}));
    ok(/dispatch|自动拉起|completed/i.test(shown), 'show 展示自动拉起状态', shown.slice(0, 500));

    // 同 model 再次 takeover:不重复启动
    const before = statSync(path.join(cardDir(repo, id), 'dispatch.json')).mtimeMs;
    const again = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'taker-on', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    const after = statSync(path.join(cardDir(repo, id), 'dispatch.json')).mtimeMs;
    ok(again.status === 0 && before === after, '同 model 重复 takeover 不重复启动', out(again).slice(0, 300));
  }

  console.log('\n== 3. 运行中 report/drop 被拒 + 失败状态 ==');
  {
    const repo = fresh('running');
    const src = mkTmp('src');
    makeSource(repo, src);
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, '-e', 'setTimeout(()=>{}, 60000)'],
      timeoutMs: 30000,
      maxOutputBytes: 65536,
    });
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'runner', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 0, '长任务自动拉起成功', out(tk).slice(0, 300));
    // 等 worker 写 running
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (!readDispatch(repo, id) || readDispatch(repo, id).status !== 'running')) {
      await new Promise((r) => setTimeout(r, 50));
    }
    ok(readDispatch(repo, id)?.status === 'running', 'dispatch.json 进入 running', JSON.stringify(readDispatch(repo, id)));
    const rep = cli(repo, 'relay_rescue', { action: 'report', id, model: 'runner', summary: 'too early', confirm: true });
    ok(rep.status === 1 && /运行|running|完成/.test(out(rep)), 'dispatch running 时 report 被拒', out(rep).slice(0, 400));
    const drop = cli(repo, 'relay_rescue', { action: 'drop', id, model: 'runner', confirm: true });
    ok(drop.status === 1 && /运行|running|完成/.test(out(drop)), 'dispatch running 时 drop 被拒', out(drop).slice(0, 400));
    // 用 worker 的 pid 结束它,模拟外部取消
    const d = readDispatch(repo, id);
    if (d && d.pid) {
      try { process.kill(d.pid, 'SIGTERM'); } catch { /* already exited */ }
    }
    const final = await waitDispatch(repo, id, 'failed', 10000);
    ok(final && final.status === 'failed', '子进程被终止后写 failed 状态', JSON.stringify(final));
  }

  console.log('\n== 4. 超时 ==');
  {
    const repo = fresh('timeout');
    const src = mkTmp('src');
    makeSource(repo, src);
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, '-e', 'setTimeout(()=>{}, 60000)'],
      timeoutMs: 300,
      maxOutputBytes: 65536,
    });
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'timeout-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    const d = await waitDispatch(repo, id, 'timed_out', 10000);
    ok(d && d.status === 'timed_out', '超时写 timed_out', JSON.stringify(d));
    ok(d && /timeout|超时/i.test(d.error || ''), '超时状态带明确原因', JSON.stringify(d));
  }

  console.log('\n== 5. 非法配置 fail-closed ==');
  {
    const repo = fresh('bad');
    const src = mkTmp('src');
    makeSource(repo, src);
    setAutoLaunch(repo, { enabled: true, command: 'node worker.mjs' });
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const r = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'bad-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(r.status === 1 && /command|argv|数组/.test(out(r)), 'command 非数组被拒', out(r).slice(0, 400));
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '非法配置不启动 worker');
  }
  {
    const repo = fresh('badcwd');
    const src = mkTmp('src');
    makeSource(repo, src);
    setAutoLaunch(repo, { enabled: true, command: [process.execPath, '-e', ''], cwd: '/tmp' });
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const r = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'badcwd-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(r.status === 1 && /cwd|目录|仓库/.test(out(r)), 'cwd 逃出仓库被拒', out(r).slice(0, 400));
  }

  {
    const repo = fresh('badplaceholder');
    const src = mkTmp('src');
    makeSource(repo, src);
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const tasksBefore = readFileSync(path.join(repo, 'TASKS.md'), 'utf8');
    // 拼错的占位符不得静默替换为空串:否则会生成语义错误的 argv 而没有诊断。
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, '-e', 'process.exit(0)', '{{bogus}}'],
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    });
    const r = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'badplaceholder-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(r.status === 1 && /未知占位符|bogus/.test(out(r)), '未知占位符 fail-closed(诊断点名占位符)', out(r).slice(0, 500));
    ok(readFileSync(path.join(repo, 'TASKS.md'), 'utf8') === tasksBefore, '未知占位符被拒时 TASKS.md 逐字节未变');
    ok(!existsSync(path.join(cardDir(repo, id), 'dispatch.json')), '未知占位符被拒时不启动 worker');
    const st = JSON.parse(readFileSync(path.join(cardDir(repo, id), 'state.json'), 'utf8'));
    ok(!st.takeover, '未知占位符被拒时 state.takeover 未写入');
  }

  console.log('\n== 7. 第二轮审计:半写状态、快速退出竞态、孙进程 ==');
  {
    // (a) dispatch.json 损坏必须 fail-closed(busy),不能当成「没有任务」
    const repo = fresh('corruptdispatch');
    const src = mkTmp('src');
    makeSource(repo, src);
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    ok(!!id, '损坏状态夹具已 capture', id || '');
    // 先 takeover 取得派发权——否则 report 会在「不持有派发权」处就返回,
    // 根本走不到 dispatchBusy 守卫(那是假绿)。自动拉起先关闭,确保卡上无 dispatch。
    const tkPre = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'corrupt-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tkPre.status === 0, '损坏状态夹具已 takeover(取得派发权)', out(tkPre).slice(0, 300));
    writeFileSync(path.join(cardDir(repo, id), 'dispatch.json'), '{"status":"run');
    const repCorrupt = cli(repo, 'relay_rescue', { action: 'report', id, model: 'corrupt-taker', summary: 'y', confirm: true });
    ok(repCorrupt.status === 1 && /运行|running|损坏/.test(out(repCorrupt)),
      'dispatch.json 半写时 report 被拒(审计 #6 回归)', out(repCorrupt).slice(0, 300));
    const dropCorrupt = cli(repo, 'relay_rescue', { action: 'drop', id, model: 'corrupt-taker', confirm: true });
    ok(dropCorrupt.status === 1 && /运行|running|损坏/.test(out(dropCorrupt)),
      'dispatch.json 半写时 drop 被拒(审计 #6 回归)', out(dropCorrupt).slice(0, 300));
    const tkCorrupt = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'corrupt-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tkCorrupt.status === 1, 'dispatch.json 半写时不重复启动(审计 #6 回归)', out(tkCorrupt).slice(0, 300));
    // 无法识别的 status(如 {})也必须 fail-closed,不能被当成「没有任务」
    writeFileSync(path.join(cardDir(repo, id), 'dispatch.json'), '{}');
    const repUnknown = cli(repo, 'relay_rescue', { action: 'report', id, model: 'corrupt-taker', summary: 'y', confirm: true });
    ok(repUnknown.status === 1, '无法识别的 dispatch status 也 fail-closed', out(repUnknown).slice(0, 300));
  }
  {
    // (a2) 无 pid 的 running 占位超过宽限期后不得永久锁死
    const repo = fresh('stalepid');
    const src = mkTmp('src');
    makeSource(repo, src);
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'stale-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 0, '占位夹具 takeover 成功', out(tk).slice(0, 300));
    const dp = path.join(cardDir(repo, id), 'dispatch.json');
    writeFileSync(dp, JSON.stringify({
      status: 'running', pid: null, cwd: repo, startedAt: new Date().toISOString(),
      finishedAt: '', exitCode: null, signal: null, error: '', outputBytes: 0,
    }, null, 2));
    const { utimesSync } = await import('node:fs');
    const old = new Date(Date.now() - 10 * 60000);
    utimesSync(dp, old, old);
    const repStale = cli(repo, 'relay_rescue', { action: 'report', id, model: 'stale-taker', summary: '占位已失效', confirm: true });
    ok(repStale.status === 0, '无 pid 的 running 占位超龄后不再永久阻塞 report(T061 复审)', out(repStale).slice(0, 400));
  }
  {
    // (b) 极快退出的命令:终态不得被父进程的 running 占位覆盖
    const repo = fresh('fast');
    const src = mkTmp('src');
    makeSource(repo, src);
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, '-e', 'process.exit(0)'],
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    });
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'fast-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 0, '快速命令 takeover 成功', out(tk).slice(0, 300));
    const done = await waitDispatch(repo, id, 'completed', 10000);
    ok(done && done.status === 'completed', '快速命令终态保持 completed(审计 #5 回归)', JSON.stringify(done));
    await new Promise((r) => setTimeout(r, 500));
    ok(readDispatch(repo, id)?.status === 'completed', '500ms 后仍是 completed(无占位覆盖)',
      JSON.stringify(readDispatch(repo, id)));
  }
  {
    // (c) 超时必须终止孙进程,worker 不能永久 running
    const repo = fresh('grandchild');
    const src = mkTmp('src');
    makeSource(repo, src);
    const script = path.join(mkTmp('gc'), 'grandchild.mjs');
    writeFileSync(script, `
import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'inherit' });
process.exit(0);
`);
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, script],
      timeoutMs: 1200,
      maxOutputBytes: 65536,
    });
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'gc-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    let final = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const d = readDispatch(repo, id);
      if (d && d.status !== 'running') { final = d; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    ok(!!final, '孙进程持有管道时 worker 仍有界结算(审计 #7 回归)', JSON.stringify(readDispatch(repo, id)));
    ok(final && final.status !== 'running', '终态不是永久 running', JSON.stringify(final));
  }
  {
    // (d) 非法 autoLaunch 配置不得留下孤儿 TASKS 待办
    const repo = fresh('orphan');
    const src = mkTmp('src');
    makeSource(repo, src);
    cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    const id = idsOf(repo)[0];
    const tasksBefore = readFileSync(path.join(repo, 'TASKS.md'), 'utf8');
    const beforePending = (tasksBefore.match(/^- \[ \] T\d+/gm) || []).length;
    setAutoLaunch(repo, { enabled: true, command: 'node worker.mjs' });
    const r = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'orphan-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(r.status === 1, '非法 autoLaunch 被拒', out(r).slice(0, 300));
    const tasksAfter = readFileSync(path.join(repo, 'TASKS.md'), 'utf8');
    const afterPending = (tasksAfter.match(/^- \[ \] T\d+/gm) || []).length;
    ok(afterPending === beforePending, '被拒后没有遗留孤儿待办(附录 #3 回归)', `${beforePending} -> ${afterPending}`);
    ok(tasksAfter === tasksBefore, 'TASKS.md 逐字节未变');
    const st = JSON.parse(readFileSync(path.join(cardDir(repo, id), 'state.json'), 'utf8'));
    ok(!st.takeover, 'state.takeover 未被写入(无半写)', JSON.stringify(st.takeover));
    ok(!existsSync(path.join(cardDir(repo, id), 'takeover.lock')), '接力锁未被遗留');
  }

  console.log('\n== 9. 注入 argv 的 prompt 必须脱敏(T061)==');
  {
    const repo = fresh('redact');
    const src = mkTmp('src');
    makeSource(repo, src);
    const marker = path.join(mkTmp('marker'), 'prompt.txt');
    const SECRET = 'sk-ant-api03-DDDDDDDDDDDDDDDDDDDDDDDDDDDD';
    // OpenRouter 形态:util 的 sk-[A-Za-z0-9]{20,} 规则匹配不到(连字符),必须走卡片级规则。
    const OR_SECRET = `sk-or-v1-${'deadbeef'.repeat(4)}`;
    const promptWithSecret = `完成任务。参考密钥 ${SECRET} 与 ${OR_SECRET} 不要外传。`;
    const metaPath = path.join(src, 'parent', 'agent-launch-agent', 'metadata.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.prompt = promptWithSecret;
    writeFileSync(metaPath, JSON.stringify(meta));
    setAutoLaunch(repo, {
      enabled: true,
      command: [process.execPath, workerScript, '{{prompt}}', marker],
      timeoutMs: 10000,
      maxOutputBytes: 65536,
    });
    const cap = cli(repo, 'relay_rescue', { action: 'capture', id: 'launch-agent', confirm: true });
    ok(cap.status === 0, '含密钥 prompt 的 capture 成功', out(cap).slice(0, 300));
    const id = idsOf(repo)[0];
    const tk = cli(repo, 'relay_rescue', { action: 'takeover', id, model: 'redact-taker', confirm: true, acceptance: TAKEOVER_ACCEPTANCE });
    ok(tk.status === 0, '含密钥 prompt 仍可自动拉起', out(tk).slice(0, 400));
    ok(/脱敏/.test(out(tk)), 'takeover 输出明确报告已脱敏(不静默改写)', out(tk).slice(0, 600));
    await waitDispatch(repo, id, 'completed', 10000);
    ok(existsSync(marker), '子进程仍收到 prompt 参数');
    const got = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
    ok(!got.includes(SECRET), '注入 argv 的 prompt 不含 Anthropic 密钥原文(T061 回归)', got.slice(0, 200));
    ok(!got.includes(OR_SECRET), '注入 argv 的 prompt 不含 OpenRouter 密钥原文(卡片级脱敏)', got.slice(0, 200));
    ok(/REDACTED/.test(got), '密钥位置被替换为脱敏标记', got.slice(0, 200));
    ok(/\[REDACTED:OpenRouter key:/.test(got), 'OpenRouter 形态使用显式卡片级脱敏标记', got.slice(0, 200));
    ok(got.includes('完成任务'), '非密钥部分保留(脱敏不破坏任务语义)', got.slice(0, 200));
    const dispatchRaw = readFileSync(path.join(cardDir(repo, id), 'dispatch.json'), 'utf8');
    ok(!dispatchRaw.includes(SECRET) && !dispatchRaw.includes(OR_SECRET), 'dispatch.json 不含密钥原文');
    const logRaw = existsSync(path.join(cardDir(repo, id), 'dispatch.log'))
      ? readFileSync(path.join(cardDir(repo, id), 'dispatch.log'), 'utf8') : '';
    ok(!logRaw.includes(SECRET) && !logRaw.includes(OR_SECRET), 'dispatch.log 不含密钥原文');
  }

  console.log('\n== 8. 架构:核心零 harness ==');
  {
    const core = readFileSync(path.join(RELAY, 'src', 'engines', 'rescue.mjs'), 'utf8');
    const hits = core.split('\n').filter((l) => /zcode|claude|codex|gemini|cursor|opencode|kimi|deepseek|glm/i.test(l));
    ok(hits.length === 0, '自动拉起未在核心引入 harness 名', hits.slice(0, 2).join(' | '));
  }
} catch (e) {
  fail += 1;
  console.log(`\n✗ FATAL: 套件中途未捕获异常,判失败\n${e && e.stack ? e.stack : e}`);
} finally {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主结果 */ }
  }
}
console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
