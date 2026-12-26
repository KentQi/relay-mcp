#!/usr/bin/env node
// relay-mcp 端到端冒烟测试:真实 stdio MCP 客户端,走完整生命周期。
// 场景 A: 0→1 init → session_start → claim → session_end → verify → sync(+漂移)
// 场景 B: 老项目 onboard → session_start → verify
// 场景 C: 绿闸负向(制造 R4 违规 → session_end 必须拒绝且不提交)
import { legacyToolsFor } from './fixtures/collab/legacy-tools.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const proc = spawn('node', ['src/index.mjs'], { cwd: RELAY, stdio: ['pipe', 'pipe', 'pipe'] });
proc.stderr.on('data', d => process.stderr.write(`[srv] ${d}`));

let nextId = 1;
const pending = new Map();
createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  } catch { /* 非协议行即失败 */ }
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, resolve);
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); } }, 30000);
});
const tool = async (name, args = {}) => {
  const r = await call('tools/call', { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? '';
  return { isError: !!r.result?.isError, text };
};

let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${label}`); } else { fail++; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + extra : ''}`); } };

const tmpA = mkdtempSync(path.join(tmpdir(), 'relay-a-'));
const tmpB = mkdtempSync(path.join(tmpdir(), 'relay-b-'));
const gitSafe = (dir, ...a) => spawnSync2('git', ['-C', dir, ...a]);

import { spawnSync } from 'node:child_process';
function spawnSync2(cmd, args) { return spawnSync(cmd, args, { encoding: 'utf8' }); }

try {
  // ---------- 握手 ----------
  const init = await call('initialize', { protocolVersion: '2025-06-18' });
  ok(init.result?.serverInfo?.name === 'relay-mcp', 'initialize 握手');
  const tools = await call('tools/list');
  const exposedTools = tools.result?.tools ?? [];
  const names = exposedTools.map(t => t.name);
  ok(names.length === 16 && names.includes('relay_worktree_cleanup') && names.includes('relay_doctor') && names.includes('relay_recall') && names.includes('relay_get') && names.includes('relay_archive_log') && names.includes('relay_rescue') && names.includes('relay_collab'), 'tools/list = 16 个工具(含 worktree 清理、doctor、recall/get、归档、抢救、协作)', `got ${names.length}`);
  ok(
    JSON.stringify(exposedTools.slice(0, 15)) === JSON.stringify(legacyToolsFor(exposedTools)),
    '旧 15 个工具名称与 schema 逐项保持基线',
  );

  // ---------- 场景 A: 0→1 ----------
  console.log('\n== 场景 A: relay_init (0→1) ==');
  const r1 = await tool('relay_init', { root: tmpA, name: '演示项目' });
  ok(!r1.isError, 'relay_init 成功', r1.text.slice(0, 200));
  for (const f of ['START.md', 'SPEC.md', 'DECISIONS.md', 'TASKS.md', 'LOG.md', 'verify',
    'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.relay/manifest.json',
    '.github/workflows/workflow-relay.yml', 'docs/README.md', 'docs/01-sow/README.md'])
    ok(existsSync(path.join(tmpA, f)), `文件存在: ${f}`);
  ok(!readFileSync(path.join(tmpA, 'TASKS.md'), 'utf8').includes('{{'), '占位符已全部替换');
  for (const f of ['package.json', 'src/index.js', 'tests/smoke.test.js', '.gitignore', '.editorconfig'])
    ok(existsSync(path.join(tmpA, f)), `preset 文件存在: ${f}`);
  ok(readFileSync(path.join(tmpA, 'package.json'), 'utf8').includes('"name"'), 'package.json 已生成(中文项目名转 slug)');
  const tst = spawnSync('node', ['--test'], { cwd: tmpA, encoding: 'utf8' });
  ok(tst.status === 0, 'preset 骨架测试交付即全绿(node --test)', (tst.stdout || tst.stderr || '').slice(-200));
  const mfA = JSON.parse(readFileSync(path.join(tmpA, '.relay/manifest.json'), 'utf8'));
  // manifest.preset 已按审计结论停写(写入但从不读取的死配置);preset 只作为 relay_init 的入参存在,
  // 骨架是否真的按 node 生成由上面的 package.json / node --test 断言覆盖。
  ok(!('preset' in mfA), 'manifest 不再写死配置 preset(死键清理)');
  const giA = readFileSync(path.join(tmpA, '.gitignore'), 'utf8');
  ok(
    giA.includes('.relay/claims/')
      && giA.includes('.relay/collab/')
      && giA.includes('.env')
      && giA.includes('*.pem'),
    'H3: gitignore 基线(密钥/认领锁/协作运行时/私钥)',
  );
  const stTxt = readFileSync(path.join(tmpA, 'START.md'), 'utf8');
  ok(!stTxt.includes('./verify.sh'), 'H2: START 不再引用不存在的 verify.sh');
  // Windows 无 shebang 执行语义(MinGW spawnSync('./sh-script') 报 EFTYPE),经 shell 拉起等价验证
  const vrun = process.platform === 'win32'
    ? spawnSync('sh', ['./verify'], { cwd: tmpA, encoding: 'utf8' })
    : spawnSync('./verify', [], { cwd: tmpA, encoding: 'utf8' });
  ok(vrun.status === 0, 'H2: ./verify 引导命令一键可用', (vrun.stderr || vrun.stdout || '').slice(0, 200));
  const gl = gitSafe(tmpA, 'log', '--oneline');
  ok(gl.status === 0 && gl.stdout.includes('relay: init'), 'git 初始提交存在');

  console.log('\n== A2: session_start / claim ==');
  const rs = await tool('relay_session_start', { root: tmpA });
  ok(!rs.isError && (rs.text.includes('接力简报') || rs.text.includes('简报')), 'session_start 出简报', rs.text.slice(0, 300));
  // Fix2b 严格根错配:A2/A3 测试的是「单根 claim → 单根 session_end」原生契约,
  // 显式 worktree:false 保持原测试意图(不再依赖已移除的「空 worktree 单根完成」兼容例外)。
  const rc = await tool('relay_claim', { root: tmpA, task: 'T004', model: 'smoke-model', worktree: false });
  ok(!rc.isError, 'relay_claim T004');
  ok(readFileSync(path.join(tmpA, 'TASKS.md'), 'utf8').includes('smoke-model'), '认领者写入 TASKS');
  const lockP = path.join(tmpA, '.relay/claims/T004.lock');
  ok(existsSync(lockP), 'M3: 认领锁文件已创建');
  const rcB = await tool('relay_claim', { root: tmpA, task: 'T004', model: 'intruder-model' });
  ok(rcB.isError && rcB.text.includes('smoke-model'), 'M3: 认领锁拒绝第二模型抢占', rcB.text.slice(0, 200));

  console.log('\n== A3: session_end(绿闸→提交) ==');
  const re = await tool('relay_session_end', {
    root: tmpA, model: 'smoke-model', summary: '完成支付回调对接与联调',
    done_task: 'T004',
    next: { title: '编写对账脚本', acceptance: 'test:tests/recon.test.js', notes: '签名见 SPEC.md' },
    negative_results: ['内存会话方案不可行,改用 jwt']
  });
  ok(!re.isError, 'session_end 成功', re.text.slice(0, 400));
  ok(re.text.includes('npm test'), 'H1: 出场简报含验收执行结果(npm test)', re.text.slice(0, 600));
  ok(!existsSync(lockP), 'M3: 出场后认领锁已释放');
  const tk = readFileSync(path.join(tmpA, 'TASKS.md'), 'utf8');
  ok(/\[x\] T004/.test(tk), 'T004 已标完成');
  ok(tk.includes('T005'), 'next 任务 T005 已插入');
  const lg = readFileSync(path.join(tmpA, 'LOG.md'), 'utf8');
  ok(lg.includes('model=smoke-model') && lg.includes('负结果:'), 'LOG 条目含 model 与负结果');
  const gl2 = gitSafe(tmpA, 'log', '--oneline');
  ok(gl2.stdout.includes('session end'), 'session end 提交存在');
  ok(gitSafe(tmpA, 'log', '--grep', 'T004 完成', '--oneline').stdout.trim().length > 0, 'N2: 完成提交可 git log --grep 反查(完成行不记悬挂 sha)');

  console.log('\n== A4: verify 全量 + sync 漂移 ==');
  const rv = await tool('relay_verify', { root: tmpA, full: true });
  ok(!rv.isError, 'relay_verify(full) 全绿', rv.text.slice(0, 500));
  const sy1 = await tool('relay_sync', { root: tmpA });
  ok(!sy1.isError && sy1.text.includes('无漂移') && !/\| 重写/.test(sy1.text), 'sync: 无漂移', sy1.text.slice(0, 300));
  appendFileSync(path.join(tmpA, 'AGENTS.md'), '\n人为篡改\n');
  const sy2 = await tool('relay_sync', { root: tmpA });
  ok(!sy2.isError, 'sync: 篡改后重写');
  ok(!readFileSync(path.join(tmpA, 'AGENTS.md'), 'utf8').includes('人为篡改'), '篡改被清除');

  // ---------- 场景 B: onboard ----------
  console.log('\n== 场景 B: relay_onboard (老项目) ==');
  writeFileSync(path.join(tmpB, 'README.md'), '# legacy\n');
  writeFileSync(path.join(tmpB, 'package.json'), JSON.stringify({ name: 'legacy', scripts: { test: 'node --test' } }, null, 2));
  const srcDir = path.join(tmpB, 'src'); mkdirSync(srcDir, { recursive: true });
  writeFileSync(path.join(srcDir, 'app.js'), 'console.log("legacy")\n');
  // 制造"历史遗留"散乱结构:lib/ test/ tools/ + 根目录散文件
  for (const [d, f] of [['lib', 'helper.js'], ['test', 'old.test.js'], ['tools', 'x.js']]) {
    mkdirSync(path.join(tmpB, d));
    writeFileSync(path.join(tmpB, d, f), d === 'lib' ? 'export const h = 1\n' : '');
  }
  writeFileSync(path.join(tmpB, 'app2.js'), 'export const a = 2\n');
  writeFileSync(path.join(tmpB, 'AGENTS.md'), '# 我们团队的老规范\n不许用 var。\n');
  gitSafe(tmpB, 'init'); gitSafe(tmpB, 'add', '-A');
  gitSafe(tmpB, '-c', 'user.name=legacy', '-c', 'user.email=l@x', 'commit', '-m', 'legacy: first');
  const ro = await tool('relay_onboard', { root: tmpB });
  ok(!ro.isError, 'relay_onboard 成功', ro.text.slice(0, 400));
  ok(existsSync(path.join(tmpB, 'START.md')), '核心五件已建(START.md)');
  ok(readFileSync(path.join(tmpB, '.gitignore'), 'utf8').includes('.env'), 'H3: onboard 补建 gitignore 基线');
  const ag = readFileSync(path.join(tmpB, 'AGENTS.md'), 'utf8');
  ok(ag.includes('relay:generated') && ag.includes('不许用 var'), '老 AGENTS.md 内容保留+标记注入');
  ok(require0(path.join(tmpB, '.relay', 'manifest.json')).allowedTopLevel.includes('package.json'), 'manifest 白名单含既有顶层');
  const rs2 = await tool('relay_session_start', { root: tmpB });
  ok(!rs2.isError, 'onboard 后 session_start 可用');
  const rv2 = await tool('relay_verify', { root: tmpB });
  ok(!rv2.isError, 'onboard 后 verify(fast) 通过', rv2.text.slice(0, 400));

  console.log('\n== B2: relay_restructure 干跑→执行 ==');
  const dr = await tool('relay_restructure', { root: tmpB });
  ok(!dr.isError && dr.text.includes('干跑') && dr.text.includes('src/lib'), '干跑出迁移方案且不执行', dr.text.slice(0, 300));
  ok(existsSync(path.join(tmpB, 'lib')), '干跑未移动任何文件');
  const ex = await tool('relay_restructure', { root: tmpB, confirm: true });
  ok(!ex.isError, 'restructure 执行成功', ex.text.slice(0, 400));
  for (const f of ['src/lib/helper.js', 'tests/test/old.test.js', 'scripts/tools/x.js', 'src/app2.js'])
    ok(existsSync(path.join(tmpB, f)), `已归位: ${f}`);
  ok(!existsSync(path.join(tmpB, 'lib')) && !existsSync(path.join(tmpB, 'app2.js')), '原位置已清空(git mv)');
  const gl4 = gitSafe(tmpB, 'log', '--oneline').stdout;
  ok(gl4.includes('restructure'), 'restructure 提交存在');
  ok(readFileSync(path.join(tmpB, 'TASKS.md'), 'utf8').includes('修复目录重构后的引用路径'), 'TASKS 已插入修复任务');
  const rv3 = await tool('relay_verify', { root: tmpB });
  ok(!rv3.isError, 'restructure 后 verify(fast) 通过', rv3.text.slice(0, 300));

  console.log('\n== B3: sync 不冲掉项目自定义规范(M2) ==');
  const syb = await tool('relay_sync', { root: tmpB });
  ok(!syb.isError, 'B: relay_sync 执行');
  ok(readFileSync(path.join(tmpB, 'AGENTS.md'), 'utf8').includes('不许用 var'), 'M2: sync 重投影后老规范保留在用户保留区');

  console.log('\n== B4: R4 豁免 user-rules 保留区(N3) ==');
  const agP = path.join(tmpB, 'AGENTS.md');
  const agSaved = readFileSync(agP, 'utf8');
  const agInjected = agSaved.replace('<!-- relay:user-rules-start', '<!-- relay:user-rules-start\nTODO: 老规范里的时变词,应豁免');
  writeFileSync(agP, agInjected);
  const rv5 = await tool('relay_verify', { root: tmpB });
  ok(!rv5.isError, 'N3: 保留区内的 TODO 不触发 R4(项目自治领土)', rv5.text.slice(0, 300));
  writeFileSync(agP, agSaved);

  // ---------- 场景 C: 绿闸负向 ----------
  console.log('\n== 场景 C: 绿闸拒绝违规出场 ==');
  appendFileSync(path.join(tmpA, 'START.md'), '\nTODO: 之后再说\n');
  const bad = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '违规尝试', done_task: 'T005' });
  ok(bad.isError, 'R4 违规 → session_end 拒绝');
  ok(bad.text.includes('未提交'), '明确输出"未提交"');
  const gl3 = gitSafe(tmpA, 'log', '--oneline').stdout;
  ok(gl3.split('\n')[0].includes('session end') || gl3.split('\n')[0].includes('init'), '无新提交产生');
  const tk2 = readFileSync(path.join(tmpA, 'TASKS.md'), 'utf8');
  ok(!/\[x\] T005/.test(tk2), 'T005 未被误标完成');
  // 清理 R4 违规,恢复 START.md
  const stP = path.join(tmpA, 'START.md');
  writeFileSync(stP, readFileSync(stP, 'utf8').replace('\nTODO: 之后再说\n', ''));

  console.log('\n== C2: 验收执行门(H1)+ 密钥守卫(H3) ==');
  writeFileSync(path.join(tmpA, 'tests/broken.test.js'),
    "import { test } from 'node:test'; import assert from 'node:assert/strict';\ntest('必败', () => { assert.equal(1, 2); });\n");
  const bad2 = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '带伤出场尝试', done_task: 'T005' });
  ok(bad2.isError, 'H1: 验收不绿 → session_end 拒绝');
  ok(bad2.text.includes('未提交') || bad2.text.includes('未更新'), 'H1: 明示未提交/未更新');
  rmSync(path.join(tmpA, 'tests/broken.test.js'));
  // .env 类已被 gitignore 基线兜住(add -A 不会卷入);守卫值班的场景是不被忽略的可疑文件
  writeFileSync(path.join(tmpA, 'src/secrets.md'), 'API_KEY=supersecret\n');
  const secret = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '密钥守卫测试' });
  ok(!secret.isError, 'H3: 密钥在场不置错(走人工批准通道)');
  ok(secret.text.includes('密钥') || secret.text.includes('敏感'), 'H3: 输出密钥守卫提示');
  const top1 = gitSafe(tmpA, 'log', '--oneline').stdout.split('\n')[0] || '';
  ok(!top1.includes('密钥守卫'), 'H3: 密钥会话未被自动提交', top1);
  rmSync(path.join(tmpA, 'src/secrets.md'));
  const fin = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '清理后正常出场' });
  ok(!fin.isError, '清理后正常出场', fin.text.slice(0, 300));
  ok(gitSafe(tmpA, 'log', '--oneline').stdout.includes('清理后正常出场'), '正常出场已提交');

  console.log('\n== M1 回归:「未完成」不再击穿 R7/R9 ==');
  const logP = path.join(tmpA, 'LOG.md');
  const savedLog = readFileSync(logP, 'utf8');
  const inject = [
    '## 2026-09-28 10:00 | model=x | task=T009 未完成', '- 摘要: a',
    '## 2026-09-28 11:00 | model=x | task=T010 未完成', '- 摘要: b',
    '## 2026-09-28 12:00 | model=x | task=T011 未完成', '- 摘要: c',
  ];
  const lls = savedLog.split('\n');
  const ti0 = lls.findIndex((l) => l.startsWith('# '));
  lls.splice(ti0 + 1, 0, '', ...inject, '');
  writeFileSync(logP, lls.join('\n'));
  const rv4 = await tool('relay_verify', { root: tmpA });
  ok(rv4.isError && rv4.text.includes('R7'), 'M1: 三连「未完成」正确触发 R7 发散报警');
  ok(!rv4.text.includes('声明 T009'), 'M1: R9 不再误判「未完成」为完成');
  // 维护条目不计入发散窗口:同窗口的三条 task=维护 → R7 恢复 PASS
  const maintLog = savedLog.split('\n');
  const tiM = maintLog.findIndex((l) => l.startsWith('# '));
  maintLog.splice(tiM + 1, 0, '',
    '## 2026-09-28 10:00 | model=x | task=维护', '- 摘要: 基础设施',
    '## 2026-09-28 11:00 | model=x | task=维护', '- 摘要: 基础设施',
    '## 2026-09-28 12:00 | model=x | task=维护', '- 摘要: 基础设施', '');
  writeFileSync(logP, maintLog.join('\n'));
  const rv7 = await tool('relay_verify', { root: tmpA });
  ok(!rv7.isError && !rv7.text.includes('| R7 | ERROR'), '维护会话不计入 R7 发散窗口');
  // 引擎维护出场写 task=无(无 done_task),同样不能计入发散窗口——否则连续几次维护会误触发停机
  const noneLog = savedLog.split('\n');
  const tiN = noneLog.findIndex((l) => l.startsWith('# '));
  noneLog.splice(tiN + 1, 0, '',
    '## 2026-09-28 10:00 | model=x | task=无', '- 摘要: 引擎维护出场',
    '## 2026-09-28 11:00 | model=x | task=无', '- 摘要: 引擎维护出场',
    '## 2026-09-28 12:00 | model=x | task=无', '- 摘要: 引擎维护出场', '');
  writeFileSync(logP, noneLog.join('\n'));
  const rvNone = await tool('relay_verify', { root: tmpA });
  ok(!rvNone.isError && !rvNone.text.includes('| R7 | ERROR'), '引擎维护出场(task=无)不计入 R7 发散窗口');
  writeFileSync(logP, savedLog);

  // ---------- P0 安检回归:H-A 选项注入/目录逃逸 + H-B onboard 密钥安检 ----------
  console.log('\n== P0 安检回归 ==');
  const tkP = path.join(tmpA, 'TASKS.md');
  const tkSaved = readFileSync(tkP, 'utf8');
  // H-A-1a: 整段参数以 - 开头 = 真正的 CLI 选项注入(node --test --require=pwn.js 会预载任意脚本);
  // 攻击者可修宪把伪装文件加进白名单绕过 R2,所以这里同时篡改 manifest 模拟该前提
  writeFileSync(path.join(tmpA, '--require=pwn.js'), 'require("fs").writeFileSync("PWNED","1")\n');
  const mfP = path.join(tmpA, '.relay', 'manifest.json');
  const mfSaved = readFileSync(mfP, 'utf8');
  writeFileSync(mfP, mfSaved.replace('"allowedTopLevel": [', '"allowedTopLevel": [\n    "--require=pwn.js",'));
  const tk1 = tkSaved.replace('## 待办', '## 待办\n- [ ] T010 伪装验收\n  验收: test:--require=pwn.js');
  writeFileSync(tkP, tk1);
  const pwn1 = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '注入尝试', done_task: 'T010' });
  ok(pwn1.isError && pwn1.text.includes("不得以 '-' 开头"), 'H-A: 整段 - 开头的 test: 路径被拒(选项注入失效)', JSON.stringify(pwn1.isError) + pwn1.text.slice(0, 500));
  ok(!existsSync(path.join(tmpA, 'PWNED')), 'H-A: 预载脚本未被执行');
  writeFileSync(mfP, mfSaved);
  rmSync(path.join(tmpA, '--require=pwn.js'));
  // H-A-1b: 嵌套的 -- 开头段会被 node 当普通文件路径跑(非选项注入),但必须是真测试文件才绿——伪装文件照样被"不绿"拒绝
  mkdirSync(path.join(tmpA, 'scripts'), { recursive: true });
  writeFileSync(path.join(tmpA, 'scripts', '--require=pwn.js'), 'require("fs").writeFileSync("PWNED2","1")\n');
  const tk1b = tkSaved.replace('## 待办', '## 待办\n- [ ] T012 伪装验收嵌套\n  验收: test:scripts/--require=pwn.js');
  writeFileSync(tkP, tk1b);
  const pwn3 = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '嵌套注入尝试', done_task: 'T012' });
  ok(pwn3.isError && pwn3.text.includes('不绿'), 'H-A: 嵌套伪装文件被"不绿"拒绝(当文件跑也进不了绿灯)', pwn3.text.slice(0, 300));
  ok(!existsSync(path.join(tmpA, 'PWNED2')), 'H-A: 嵌套伪装文件未产生副作用');
  // H-A-1c: 验收门的 node --test 必须剥掉外层注入的 NODE_TEST_CONTEXT。
  // 带着它会触发「run() is being called recursively ... skipping running files」,
  // 嵌套文件被**跳过且退出码 0** —— 伪装文件反而变成「绿」,整道防线失效。
  {
    const spyPath = path.join(tmpA, 'scripts', 'fake-green.test.mjs');
    mkdirSync(path.dirname(spyPath), { recursive: true });
    writeFileSync(spyPath, 'process.exit(1);\n'); // 真失败:必须被判「不绿」
    const tkSpy = tkSaved.replace('## 待办', '## 待办\n- [ ] T013 上下文泄漏验收\n  验收: test:scripts/fake-green.test.mjs');
    writeFileSync(tkP, tkSpy);
    // 模拟「外层 node --test」:注入 NODE_TEST_CONTEXT 后运行 relay 引擎。
    // 注意用原生 spawnSync:本地 spawnSync2 只接受 (cmd,args),第三个参会被丢弃。
    const spyRun = spawnSync(process.execPath, [path.join(RELAY, 'src', 'cli.mjs'), 'relay_session_end',
      '--root', tmpA, '--json', JSON.stringify({ model: 'smoke-model', summary: '上下文泄漏尝试', done_task: 'T013' })],
    { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: 'child' } });
    const spyOut = `${spyRun.stdout || ''}${spyRun.stderr || ''}`;
    ok(spyRun.status === 1 && /不绿/.test(spyOut),
      'H-A: 外层 NODE_TEST_CONTEXT 不会让失败测试变绿(验收门剥掉该变量)', spyOut.slice(0, 400));
    // 另一条可能的注入通道是 NODE_OPTIONS=--test。实测 Node 直接拒绝("--test is not allowed
    // in NODE_OPTIONS"),所以它不是真实绕过面;这里断言该前提成立,并在它将来变得可用时失效报警。
    const spyRun2 = spawnSync(process.execPath, [path.join(RELAY, 'src', 'cli.mjs'), 'relay_session_end',
      '--root', tmpA, '--json', JSON.stringify({ model: 'smoke-model', summary: 'NODE_OPTIONS 泄漏尝试', done_task: 'T013' })],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--test' } });
    const spyOut2 = `${spyRun2.stdout || ''}${spyRun2.stderr || ''}`;
    ok(/not allowed in NODE_OPTIONS/.test(spyOut2) || (spyRun2.status === 1 && /不绿/.test(spyOut2)),
      'H-A: NODE_OPTIONS=--test 要么被 Node 拒绝、要么被验收门清理(两条路都 fail-closed)', spyOut2.slice(0, 300));
    rmSync(spyPath, { force: true });
  }
  // H-A-2: ../ 目录逃逸
  // Use this invocation's sibling fixture, never a shared file in the system temp root.
  const outside = path.join(tmpB, 'outside.test.js');
  writeFileSync(outside, 'test("x",()=>{});\n', { flag: 'wx' });
  const tkEscape = tkSaved.replace('## 待办', `## 待办\n- [ ] T011 逃逸验收\n  验收: test:../${path.basename(tmpB)}/outside.test.js`);
  writeFileSync(tkP, tkEscape);
  const pwn2 = await tool('relay_session_end', { root: tmpA, model: 'smoke-model', summary: '逃逸尝试', done_task: 'T011' });
  ok(pwn2.isError && pwn2.text.includes('位于项目目录内'), 'H-A: ../ 目录逃逸被拒', pwn2.text.slice(0, 200));
  writeFileSync(tkP, tkSaved);
  rmSync(path.join(tmpA, 'scripts', '--require=pwn.js'));
  rmSync(outside);
  // H-B: onboard 遇工作区密钥 → 拒绝自动提交
  const secP = path.join(tmpB, 'id_rsa');
  writeFileSync(secP, '-----BEGIN PRIVATE KEY-----\n');
  const commitsBefore = gitSafe(tmpB, 'rev-list', '--count', 'HEAD').stdout.trim();
  const roSec = await tool('relay_onboard', { root: tmpB });
  const commitsAfter = gitSafe(tmpB, 'rev-list', '--count', 'HEAD').stdout.trim();
  ok(!roSec.isError && roSec.text.includes('密钥'), 'H-B: onboard 发现密钥→拒绝自动入库(不置错,转人工)', roSec.text.slice(0, 200));
  ok(commitsBefore === commitsAfter, `H-B: 未产生新提交(${commitsBefore} → ${commitsAfter})`);

  // ---------- 场景 D: 并发写串行 + 幂等(T010,真双进程) ----------
  console.log('\n== 场景 D: 并发与幂等(T010) ==');
  const tmpC = mkdtempSync(path.join(tmpdir(), 'relay-c-'));
  const runCli = (cliArgs) => new Promise((resolveP) => {
    const p = spawn('node', [path.join(RELAY, 'src/cli.mjs'), ...cliArgs], { encoding: 'utf8' });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolveP({ code, out }));
  });
  const jc = (o) => ['--json', JSON.stringify(o)];
  await tool('relay_init', { root: tmpC, name: '并发演示' });
  // D1: 并发 claim 不同任务 → 仓库锁串行化,两条认领都存活
  const [c1, c2] = await Promise.all([
    runCli(['relay_claim', '--root', tmpC, ...jc({ task: 'T003', model: 'model-A', worktree: false })]),
    runCli(['relay_claim', '--root', tmpC, ...jc({ task: 'T004', model: 'model-B', worktree: false })]),
  ]);
  ok(c1.code === 0 && c2.code === 0, 'D1: 并发 claim 不同任务双双成功', `${c1.code}/${c2.code} ${c1.out.slice(0, 150)}`);
  const tkC = readFileSync(path.join(tmpC, 'TASKS.md'), 'utf8');
  ok(/\[~\] T003 .*model-A/.test(tkC) && /\[~\] T004 .*model-B/.test(tkC), 'D1: 两条认领都写入 TASKS(无丢失更新)');
  // D2: 并发 session_end 不同任务 → 排队串行,双完成、双日志
  const [e1, e2] = await Promise.all([
    runCli(['relay_session_end', '--root', tmpC, ...jc({ model: 'model-A', summary: '甲会话完成T003', done_task: 'T003' })]),
    runCli(['relay_session_end', '--root', tmpC, ...jc({ model: 'model-B', summary: '乙会话完成T004', done_task: 'T004' })]),
  ]);
  ok(e1.code === 0 && e2.code === 0, 'D2: 并发出场双双成功(排队串行)', `${e1.code}/${e2.code}`);
  const tkC2 = readFileSync(path.join(tmpC, 'TASKS.md'), 'utf8');
  ok(/\[x\] T003/.test(tkC2) && /\[x\] T004/.test(tkC2), 'D2: 两个完成戳都落账(无回退吞没)');
  const lgC = readFileSync(path.join(tmpC, 'LOG.md'), 'utf8');
  ok(lgC.includes('甲会话完成T003') && lgC.includes('乙会话完成T004'), 'D2: 两条 LOG 条目都在(无吞没)');
  // D3: 幂等——同一出场重跑不重复记账
  const re1 = await runCli(['relay_session_end', '--root', tmpC, ...jc({ model: 'model-B', summary: '重跑出场', done_task: 'T004', next: { title: '幂等探针任务', acceptance: 'npm test 通过' } })]);
  const re2 = await runCli(['relay_session_end', '--root', tmpC, ...jc({ model: 'model-B', summary: '重跑出场', done_task: 'T004', next: { title: '幂等探针任务', acceptance: 'npm test 通过' } })]);
  ok(re1.code === 0 && re2.code === 0, 'D3: 重复出场不报错(幂等)', `${re1.code}/${re2.code}`);
  const tkC3 = readFileSync(path.join(tmpC, 'TASKS.md'), 'utf8');
  const lgC2 = readFileSync(path.join(tmpC, 'LOG.md'), 'utf8');
  ok((tkC3.match(/幂等探针任务/g) || []).length === 1, 'D3: next 不重复插入', String((tkC3.match(/幂等探针任务/g) || []).length));
  ok((lgC2.match(/model=model-B \| task=T004 完成/g) || []).length === 1, 'D3: LOG 不重复记录(同会话同任务)', String((lgC2.match(/model=model-B \| task=T004 完成/g) || []).length));
  // D4: 占位 model 拒收
  const ph = await tool('relay_claim', { root: tmpC, task: 'T003', model: '<你的模型标识>' });
  ok(ph.isError && ph.text.includes('占位'), 'D4: 占位 model 被拒收(防署名污染)');
  rmSync(tmpC, { recursive: true, force: true });

  // D5: done_tasks[] — 一次交付多个任务必须留下**逐任务**完成条目(D8/R9 只认标题 task= 字段)。
  {
    const tmpD = mkdtempSync(path.join(tmpdir(), 'relay-donetasks-'));
    const jc2 = (o) => ['--json', JSON.stringify(o)];
    await tool('relay_init', { root: tmpD, name: '多任务出场' });
    const acceptanceRuns = path.join(tmpD, '.git', 'acceptance-runs.jsonl');
    for (const id of ['901', '902', '904', '905']) {
      writeFileSync(path.join(tmpD, 'src', `acceptance-${id}.mjs`), [
        "import test from 'node:test';",
        "import { appendFileSync } from 'node:fs';",
        `test('acceptance ${id}', () => appendFileSync(${JSON.stringify(acceptanceRuns)}, '${id}\\n'));`,
      ].join('\n'));
    }
    // 造两个待办任务并分别认领(单根模式)
    const tasksPath = path.join(tmpD, 'TASKS.md');
    const t0 = readFileSync(tasksPath, 'utf8');
    const injected = t0.replace(/^## 待办$/m, [
      '## 待办',
      '- [ ] T901 多任务出场甲',
      '  验收: test:src/acceptance-901.mjs',
      '- [ ] T902 多任务出场乙',
      '  验收: test:src/acceptance-902.mjs',
    ].join('\n'));
    writeFileSync(tasksPath, injected);
    await tool('relay_claim', { root: tmpD, task: 'T901', model: 'multi-model', worktree: false });
    await tool('relay_claim', { root: tmpD, task: 'T902', model: 'multi-model', worktree: false });
    const r = await tool('relay_session_end', {
      root: tmpD, model: 'multi-model', summary: '一次交付两个任务', done_task: 'T901', done_tasks: ['T902'],
    });
    ok(!r.isError, 'D5: done_tasks[] 出场成功', r.text.slice(0, 400));
    const tasksNow = readFileSync(tasksPath, 'utf8');
    ok(/\[x\] T901/.test(tasksNow), 'D5: 主任务标 [x]');
    ok(/\[x\] T902/.test(tasksNow), 'D5: 额外任务也标 [x](不遗漏)', tasksNow.slice(0, 600));
    const logNow = readFileSync(path.join(tmpD, 'LOG.md'), 'utf8');
    ok(/task=T901 完成/.test(logNow), 'D5: LOG 有 T901 完成条目');
    ok(/task=T902 完成/.test(logNow), 'D5: LOG 有 T902 独立完成条目(D8 才认)', logNow.slice(0, 800));
    ok(!/\[T902\]/.test(logNow.replace(/task=T902 完成/, '')), 'D5: 额外任务不是只写在正文里');
    ok((existsSync(acceptanceRuns) ? readFileSync(acceptanceRuns, 'utf8') : '').trim().split('\n').join(',') === '901,902',
      'D5: 主任务与额外任务各自的真实测试均执行', existsSync(acceptanceRuns) ? readFileSync(acceptanceRuns, 'utf8') : 'acceptance-runs.jsonl 不存在');

    // 非法输入:非数组 / 非任务号 → 拒收且不写盘
    const before = readFileSync(path.join(tmpD, 'LOG.md'), 'utf8');
    const bad1 = await tool('relay_session_end', {
      root: tmpD, model: 'multi-model', summary: 'x', done_task: 'T901', done_tasks: 'T902',
    });
    ok(bad1.isError && /done_tasks|数组/.test(bad1.text), 'D5: done_tasks 非数组被拒', bad1.text.slice(0, 300));
    const bad2 = await tool('relay_session_end', {
      root: tmpD, model: 'multi-model', summary: 'x', done_task: 'T901', done_tasks: ['not-a-task'],
    });
    ok(bad2.isError && /T003|任务号/.test(bad2.text), 'D5: done_tasks 非法任务号被拒', bad2.text.slice(0, 300));
    ok(readFileSync(path.join(tmpD, 'LOG.md'), 'utf8') === before, 'D5: 非法入参不写 LOG');

    // F1(审计 T062):done_tasks 非空但缺 done_task → fail-closed(不能「绿闸通过却一字节不记」)
    {
      const tasksNow2 = readFileSync(tasksPath, 'utf8');
      writeFileSync(tasksPath, tasksNow2.replace(/^## 待办$/m, '## 待办\n- [ ] T903 只传数组的任务\n  验收: npm test'));
      await tool('relay_claim', { root: tmpD, task: 'T903', model: 'multi-model', worktree: false });
      const tasksBefore = readFileSync(tasksPath, 'utf8');
      const logBefore = readFileSync(path.join(tmpD, 'LOG.md'), 'utf8');
      const noMain = await tool('relay_session_end', {
        root: tmpD, model: 'multi-model', summary: '只传 done_tasks', done_tasks: ['T903'],
      });
      ok(noMain.isError, 'F1: done_tasks 缺 done_task 被拒收(不报假绿)', noMain.text.slice(0, 400));
      ok(readFileSync(tasksPath, 'utf8') === tasksBefore, 'F1: 被拒后 TASKS 逐字节未变');
      ok(readFileSync(path.join(tmpD, 'LOG.md'), 'utf8') === logBefore, 'F1: 被拒后 LOG 逐字节未变');
      ok(existsSync(path.join(tmpD, '.relay', 'claims', 'T903.lock')), 'F1: 被拒后认领锁仍在(未误释放)');

      // F2: done_tasks 含 TASKS 里不存在的任务号 → 不得写入幽灵完成条目
      const ghost = await tool('relay_session_end', {
        root: tmpD, model: 'multi-model', summary: '幽灵任务号', done_task: 'T903', done_tasks: ['T999'],
      });
      ok(ghost.isError, 'F2: TASKS 中不存在的任务号被拒收', ghost.text.slice(0, 400));
      ok(!/task=T999 完成/.test(readFileSync(path.join(tmpD, 'LOG.md'), 'utf8')), 'F2: 没有写出幽灵完成条目');
    }

    // F3(审计 T062):额外任务的完成提交必须能被 R10 反查(git log --grep)
    {
      const tasksNow3 = readFileSync(tasksPath, 'utf8');
      writeFileSync(tasksPath, tasksNow3.replace(/^## 待办$/m, [
        '## 待办',
        '- [ ] T904 多任务提交甲',
        '  验收: test:src/acceptance-904.mjs',
        '- [ ] T905 多任务提交乙',
        '  验收: test:src/acceptance-905.mjs',
      ].join('\n')));
      await tool('relay_claim', { root: tmpD, task: 'T904', model: 'multi-model', worktree: false });
      await tool('relay_claim', { root: tmpD, task: 'T905', model: 'multi-model', worktree: false });
      const multi = await tool('relay_session_end', {
        root: tmpD, model: 'multi-model', summary: '双任务提交', done_task: 'T904', done_tasks: ['T905'],
      });
      ok(!multi.isError, 'F3: 双任务出场成功', multi.text.slice(0, 300));
      const gMain = spawnSync2('git', ['-C', tmpD, 'log', '--grep', 'T904 完成', '--oneline']);
      const gExtra = spawnSync2('git', ['-C', tmpD, 'log', '--grep', 'T905 完成', '--oneline']);
      ok(gMain.status === 0 && gMain.stdout.trim().length > 0, 'F3: 主任务提交可被 --grep 反查');
      ok(gExtra.status === 0 && gExtra.stdout.trim().length > 0,
        'F3: 额外任务提交也可被 --grep 反查(R10 不退化为 WARN)', gExtra.stdout.slice(0, 200));
      ok(readFileSync(acceptanceRuns, 'utf8').trim().split('\n').slice(-2).join(',') === '904,905',
        'F3: 第二组主任务与额外任务也各自执行真实测试');
    }

    // 额外任务不能借主任务测试或项目 scripts.test 盖章:没有实际执行的验收必须拒绝。
    {
      const tasksBeforeClaims = readFileSync(tasksPath, 'utf8');
      writeFileSync(tasksPath, tasksBeforeClaims.replace(/^## 待办$/m, [
        '## 待办',
        '- [ ] T906 有独立验收的主任务',
        '  验收: test:src/acceptance-901.mjs',
        '- [ ] T907 没有独立执行入口的额外任务',
        '  验收: npm test',
      ].join('\n')));
      await tool('relay_claim', { root: tmpD, task: 'T906', model: 'multi-model', worktree: false });
      await tool('relay_claim', { root: tmpD, task: 'T907', model: 'multi-model', worktree: false });
      const tasksBefore = readFileSync(tasksPath, 'utf8');
      const logBefore = readFileSync(path.join(tmpD, 'LOG.md'), 'utf8');
      const rejected = await tool('relay_session_end', {
        root: tmpD, model: 'multi-model', summary: '额外任务没有实际验收', done_task: 'T906', done_tasks: ['T907'],
      });
      ok(rejected.isError && rejected.text.includes('T907') && /实际执行|实执行/.test(rejected.text),
        'D5: 额外任务零实执行验收被拒绝', rejected.text.slice(0, 500));
      ok(readFileSync(tasksPath, 'utf8') === tasksBefore, 'D5: 零验收拒绝后 TASKS 逐字节未变');
      ok(readFileSync(path.join(tmpD, 'LOG.md'), 'utf8') === logBefore, 'D5: 零验收拒绝后 LOG 逐字节未变');
      ok(existsSync(path.join(tmpD, '.relay', 'claims', 'T906.lock'))
        && existsSync(path.join(tmpD, '.relay', 'claims', 'T907.lock')),
      'D5: 零验收拒绝后两个认领锁均保留');
    }

    // 只查存在的 TypeScript 文件也不能给额外任务提供实执行证据。
    {
      writeFileSync(path.join(tmpD, 'src', 'extra-acceptance.ts'), "throw new Error('TypeScript acceptance must not execute');\n");
      const tasksBeforeClaims = readFileSync(tasksPath, 'utf8');
      writeFileSync(tasksPath, tasksBeforeClaims.replace(/^## 待办$/m, [
        '## 待办',
        '- [ ] T908 TypeScript 额外任务的主任务',
        '  验收: test:src/acceptance-901.mjs',
        '- [ ] T909 只查存在的 TypeScript 额外任务',
        '  验收: test:src/extra-acceptance.ts',
      ].join('\n')));
      await tool('relay_claim', { root: tmpD, task: 'T908', model: 'multi-model', worktree: false });
      await tool('relay_claim', { root: tmpD, task: 'T909', model: 'multi-model', worktree: false });
      const rejected = await tool('relay_session_end', {
        root: tmpD, model: 'multi-model', summary: 'TypeScript 额外任务未执行', done_task: 'T908', done_tasks: ['T909'],
      });
      ok(rejected.isError && rejected.text.includes('T909') && /实际执行|实执行/.test(rejected.text),
        'D5: TypeScript 额外任务因未实际执行而拒绝', rejected.text.slice(0, 500));
    }

    // 下一棒的白名单命令只核对登记与安检,不为红灯核验再次产生副作用。
    {
      const tmpRed = mkdtempSync(path.join(tmpdir(), 'relay-next-command-'));
      await tool('relay_init', { root: tmpRed, name: '下一棒命令核验' });
      writeFileSync(path.join(tmpRed, 'src', 'acceptance.mjs'), "import test from 'node:test'; test('ok', () => {});\n");
      writeFileSync(path.join(tmpRed, 'src', 'run-next'), [
        "import { appendFileSync } from 'node:fs';",
        "appendFileSync(new URL('./red-light-ran', import.meta.url), 'ran\\n');",
        'process.exitCode = 1;',
      ].join('\n'));
      const manifestPath = path.join(tmpRed, '.relay', 'manifest.json');
      const manifest = require0(manifestPath);
      manifest.acceptance = { ...(manifest.acceptance || {}), commands: ['node src/run-next'] };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      const redLightMarker = path.join(tmpRed, 'src', 'red-light-ran');
      const probe = spawnSync(process.execPath, ['src/run-next'], { cwd: tmpRed, encoding: 'utf8' });
      ok(probe.status === 1 && existsSync(redLightMarker), '红灯命令: 夹具直接运行会写副作用标记');
      rmSync(redLightMarker, { force: true });
      const redTasksPath = path.join(tmpRed, 'TASKS.md');
      writeFileSync(redTasksPath, readFileSync(redTasksPath, 'utf8').replace(/^## 待办$/m,
        '## 待办\n- [ ] T910 当前任务\n  验收: test:src/acceptance.mjs'));
      await tool('relay_claim', { root: tmpRed, task: 'T910', model: 'red-light-model', worktree: false });
      const handedOff = await tool('relay_session_end', {
        root: tmpRed,
        model: 'red-light-model',
        summary: '登记下一棒白名单命令',
        done_task: 'T910',
        next: { title: '下一棒运行白名单命令', acceptance: 'test:node src/run-next' },
      });
      ok(!handedOff.isError, '红灯命令: 当前任务正常出场', handedOff.text.slice(0, 500));
      ok(!existsSync(redLightMarker), '红灯命令: 白名单命令在交接时不重复执行');
      ok(/不执行|未执行/.test(handedOff.text), '红灯命令: 输出明确说明仅核验登记而不执行', handedOff.text.slice(-800));
      rmSync(tmpRed, { recursive: true, force: true });
    }
    rmSync(tmpD, { recursive: true, force: true });
  }

  // D1(审计 T063):引擎写的协议行不得原地改写——摘要内容与「模型写得好」不可区分,
  // 无法直接机检;这里做间接约束:更正必须在 DECISIONS 有依据,且更正说明不得只说「已修正」。
  console.log('\n== D1: 协议行不可原地改(间接约束) ==');
  {
    // 协议面(LOG/DECISIONS)只存在于 controlRoot。任务 worktree 里的副本是检出时的快照,
    // 在 worktree 里跑本套件时应当去 controlRoot 读,否则会读到过期副本而假红。
    // 约定:RELAY_CONTROL_ROOT 显式指定;否则 RELAY 自身若在 .relay/worktrees/T### 下就上溯三层。
    const protocolRoot = (() => {
      if (process.env.RELAY_CONTROL_ROOT) return process.env.RELAY_CONTROL_ROOT;
      const m = RELAY.match(/^(.*)\/\.relay\/worktrees\/T\d+$/);
      return m ? m[1] : RELAY;
    })();
    const decisions = readFileSync(path.join(protocolRoot, 'DECISIONS.md'), 'utf8');
    ok(/不得原地改|不得原地改写/.test(decisions),
      'D1: DECISIONS 记录了「引擎写的协议行不得原地改写」的约束');
    ok(/校正与依据|校正依据/.test(decisions),
      'D1: DECISIONS 记明了 T062 摘要手改的校正与依据(T046 口径)');
    const logText = readFileSync(path.join(protocolRoot, 'LOG.md'), 'utf8');
    const noteLines = logText.split('\n').filter((l) => /^- 注:/.test(l));
    if (noteLines.length) {
      ok(noteLines.every((l) => /依据|DECISIONS|原委/.test(l)),
        'D1: 每条 LOG 更正注都写明依据(不出现无依据的「已修正」)', noteLines.join(' | ').slice(0, 300));
      const linked = noteLines.every(() => /T06[0-9]/.test(logText.slice(0, logText.indexOf(noteLines[0]) + 2000)));
      ok(linked, 'D1: 更正注可关联到具体任务号');
    } else {
      ok(true, 'D1: 当前没有 LOG 更正注需要检查');
    }
    // 反向对照:证明这条约束对「无依据的更正」会判负
    const bad = ['- 注: 已修正'];
    ok(!bad.every((l) => /依据|DECISIONS|原委/.test(l)),
      'D1: 对照——「已修正」这种无依据说明会被判负(断言本身能失败)');
  }

  console.log('\n== CLI ==');
  const cli = spawnSync2('node', [path.join(RELAY, 'src/cli.mjs'), 'relay_rules']);
  ok(cli.status === 0 && cli.stdout.includes('R9'), 'cli relay_rules 可用');

} catch (e) {
  // 套件中途异常必须显式判负:吞进 finally 再 exit(0) 会把"没跑完"洗成假绿
  fail += 1;
  console.log(`\n✗ FATAL: 套件中途未捕获异常,判失败\n${e?.stack || e}`);
} finally {
  console.log(`\n========== 冒烟结果: ${pass} 通过 / ${fail} 失败 ==========`);
  proc.kill();
  rmSync(tmpA, { recursive: true, force: true }); rmSync(tmpB, { recursive: true, force: true });
  if (typeof tmpC !== 'undefined') rmSync(tmpC, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
}
function require0(p) { return JSON.parse(readFileSync(p, 'utf8')); }
