#!/usr/bin/env node
// T019 冒烟:relay_doctor 只读九检(9 类故障 fixture + 零写盘断言)。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(RELAY, 'src', 'cli.mjs');

let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + extra : ''}`); }
};

const tmp = mkdtempSync(path.join(tmpdir(), 'relay-doctor-'));
let fixtureWt = ''; // P3-30:异常时也要清理,不能把完整 checkout 遗留在系统 temp
const cli = (tool, args = {}, env = {}) => spawnSync('node', [CLI, tool, '--root', tmp, '--json', JSON.stringify(args)], { encoding: 'utf8', env: { ...process.env, ...env } });
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const mfPath = path.join(tmp, '.relay', 'manifest.json');

// .relay 零写盘快照:文件列表 + 大小 + mtime
const snapshot = (dir) => {
  const acc = [];
  const walk = (d, prefix) => {
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && e.name === '.git') continue; // .git 内部变动与 doctor 只读性无关
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { acc.push(`${rel}/dir`); walk(full, rel); }
      else { const st = statSync(full); acc.push(`${rel}|${st.size}|${st.mtimeMs}`); }
    }
  };
  walk(dir, '');
  return acc.join('\n');
};

try {
  console.log('== 健康仓库:全绿 + 零写盘 ==');
  const init = cli('relay_init', { name: 'doctor 演示' });
  ok(init.status === 0, 'relay_init 成功', out(init).slice(0, 300));
  // P2-22:快照整个仓库树(排除 .git),才能守住 check 模式对 AGENTS.md 等根目录文件的只读铁律
  const before = snapshot(tmp);
  const d0 = cli('relay_doctor', {});
  const t0 = out(d0);
  ok(d0.status === 0, '健康仓库 doctor 退出码 0', t0.slice(0, 300));
  for (let id = 1; id <= 9; id++) {
    const checkId = `D${id}`;
    const row = t0.split('\n').find((line) => new RegExp(`^\\| ${checkId} .*\\| OK \\|`).test(line));
    ok(!!row, `${checkId} 独立行存在且健康仓库判定为 OK`, row || t0.slice(0, 500));
  }
  ok(!t0.includes('修复:'), '健康仓库无「修复:」行');
  ok(snapshot(tmp) === before, 'doctor 零写盘(整棵仓库树快照不变,含根目录入口文件)');

  console.log('\n== fixture 1:manifest 缺失 ==');
  const mfBackup = readFileSync(mfPath, 'utf8');
  rmSync(mfPath);
  const d1 = cli('relay_doctor', {});
  ok(d1.status === 1, 'manifest 缺失 → isError', out(d1).slice(0, 200));
  ok(/D2[^\n]*ERROR/.test(out(d1)) && /修复:/.test(out(d1)), 'D2 ERROR + 修复指令');
  writeFileSync(mfPath, mfBackup);

  console.log('\n== fixture 2:manifest 损坏 ==');
  writeFileSync(mfPath, '{ not json');
  const d2 = cli('relay_doctor', {});
  ok(d2.status === 1, 'manifest 损坏 → isError');
  ok(/JSON 解析失败/.test(out(d2)) && /修复:/.test(out(d2)), '报告解析失败 + 修复指令');
  writeFileSync(mfPath, mfBackup);

  console.log('\n== fixture 2b:manifest 未知键 → D2 WARN + 改名建议 ==');
  {
    const mfUnknown = JSON.parse(mfBackup);
    mfUnknown.worktree = { ...(mfUnknown.worktree || {}), enable: true };
    writeFileSync(mfPath, JSON.stringify(mfUnknown, null, 2) + '\n');
    const du = cli('relay_doctor', {});
    ok(/D2[^\n]*WARN/.test(out(du)) && /worktree\.enable/.test(out(du)) && /enabled/.test(out(du)),
      'D2 WARN 点名未知键并建议 worktree.enabled', out(du).slice(0, 400));
    writeFileSync(mfPath, mfBackup);
  }
  console.log('\n== fixture 2b2:三级对象未知键 → D2 WARN + 精确建议 ==');
  {
    const mfUnknown = JSON.parse(mfBackup);
    mfUnknown.rescue = {
      ...(mfUnknown.rescue || {}),
      autoLaunch: { enabled: false, enabel: true },
    };
    writeFileSync(mfPath, JSON.stringify(mfUnknown, null, 2) + '\n');
    const du = cli('relay_doctor', {});
    ok(/D2[^\n]*WARN/.test(out(du)) && /rescue\.autoLaunch\.enabel/.test(out(du))
      && /rescue\.autoLaunch\.enabled/.test(out(du)), 'D2 点名 rescue.autoLaunch.enabel 并建议 enabled', out(du).slice(0, 500));
    writeFileSync(mfPath, mfBackup);
  }
  console.log('\n== fixture 2b3:数组对象未知键 → D2 WARN + 精确建议 ==');
  {
    const mfUnknown = JSON.parse(mfBackup);
    mfUnknown.rescue = {
      ...(mfUnknown.rescue || {}),
      sources: [{ profile: 'jsonl-agent', rooot: '/tmp/example' }],
      profiles: [{ id: 'custom', kind: 'jsonl-message', filePattern: 'x', extraField: true }],
    };
    writeFileSync(mfPath, JSON.stringify(mfUnknown, null, 2) + '\n');
    const du = cli('relay_doctor', {});
    ok(/D2[^\n]*WARN/.test(out(du))
      && /rescue\.sources\[0\]\.rooot/.test(out(du))
      && /rescue\.sources\[0\]\.root/.test(out(du))
      && /rescue\.profiles\[0\]\.extraField/.test(out(du)),
    'D2 检查 rescue.sources/profiles 数组对象并给精确路径', out(du).slice(0, 800));
    writeFileSync(mfPath, mfBackup);
  }

  console.log('\n== fixture 2b4:文档化的 profile 元数据键不再报未知 ==');
  {
    const mfUnknown = JSON.parse(mfBackup);
    mfUnknown.rescue = {
      ...(mfUnknown.rescue || {}),
      profiles: [{
        id: 'doc-profile',
        title: 'documented metadata keys',
        kind: 'jsonl-message',
        filePattern: '^agent-(.+)\\.jsonl$',
        roots: ['/tmp/example'],
        version: '1.2.3',
        entrypoint: 'fixture --resume',
        capabilities: { discover: true, export: true, liveness: false },
        maxRows: 10,
      }],
      sources: [{ profile: 'doc-profile', root: '/tmp/example' }],
    };
    writeFileSync(mfPath, JSON.stringify(mfUnknown, null, 2) + '\n');
    const du = cli('relay_doctor', {});
    const text = out(du);
    ok(/D2[^\n]*OK/.test(text), 'D2 对完整 profile 元数据判定 OK', text.slice(0, 800));
    ok(!/rescue\.profiles\[0\]\.(version|entrypoint|capabilities)/.test(text),
      'version/entrypoint/capabilities 不再被报未知键', text.slice(0, 800));
    writeFileSync(mfPath, mfBackup);
  }

  console.log('\n== fixture 2c:D8 完成状态收敛(TASKS [x] 无 LOG 完成条目)==');
  {
    const tasksP = path.join(tmp, 'TASKS.md');
    const tasksSaved = readFileSync(tasksP, 'utf8');
    writeFileSync(tasksP, `${tasksSaved}\n- [x] T998 幽灵完成  (2026-11-09)\n`);
    const d8 = cli('relay_doctor', {});
    ok(/D8[^\n]*WARN/.test(out(d8)) && /T998/.test(out(d8)), 'D8 WARN 点名 [x] 但无 LOG 完成条目的任务', out(d8).slice(0, 500));
    writeFileSync(tasksP, tasksSaved);
  }

  console.log('\n== fixture 2d:D9 白名单命令落点(仓库外路径)==');
  {
    const mfD9 = JSON.parse(mfBackup);
    mfD9.acceptance = { commands: ['../outside/tool --check', 'npm run guard'] };
    writeFileSync(mfPath, JSON.stringify(mfD9, null, 2) + '\n');
    const d9 = cli('relay_doctor', {});
    ok(/D9[^\n]*WARN/.test(out(d9)) && /仓库外/.test(out(d9)), 'D9 WARN 指出仓库外命令落点', out(d9).slice(0, 500));
    writeFileSync(mfPath, mfBackup);
  }

  console.log('\n== fixture 3:引擎路径错配 ==');
  const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
  mf.relayHome = '/nonexistent/relay-mcp';
  writeFileSync(mfPath, JSON.stringify(mf, null, 2) + '\n');
  const d3 = cli('relay_doctor', {});
  ok(/D7[^\n]*WARN/.test(out(d3)) && /修复:/.test(out(d3)), 'D7 WARN + 修复指令');
  writeFileSync(mfPath, mfBackup);

  console.log('\n== fixture 4:残留过期认领锁 ==');
  mkdirSync(path.join(tmp, '.relay', 'claims'), { recursive: true });
  const lockPath = path.join(tmp, '.relay', 'claims', 'T999.lock');
  writeFileSync(lockPath, JSON.stringify({ version: 2, holder: 'ghost', token: 'tok', acquiredAt: '2020-01-01T00:00:00.000Z' }) + '\n');
  const d4 = cli('relay_doctor', {});
  ok(/D4[^\n]*WARN/.test(out(d4)) && /过期/.test(out(d4)) && /修复:/.test(out(d4)), 'D4 WARN(过期锁)+ 修复指令');
  rmSync(lockPath);

  console.log('\n== fixture 5:未登记 relay 任务树 ==');
  const wtPath = path.join(tmp, '..', `doctor-wt-${process.pid}`);
  fixtureWt = wtPath;
  const add = spawnSync('git', ['-C', tmp, 'worktree', 'add', wtPath, '-b', 'relay/T999'], { encoding: 'utf8' });
  ok(add.status === 0, 'git worktree add 成功', (add.stderr || '').slice(0, 200));
  const d5 = cli('relay_doctor', {});
  ok(d5.status === 1, '未登记任务树 → isError');
  ok(/D5[^\n]*ERROR/.test(out(d5)) && /修复:/.test(out(d5)), 'D5 ERROR + 修复指令');
  spawnSync('git', ['-C', tmp, 'worktree', 'remove', '--force', wtPath], { encoding: 'utf8' });
  spawnSync('git', ['-C', tmp, 'branch', '-D', 'relay/T999'], { encoding: 'utf8' });

  console.log('\n== fixture 6:入口投影漂移 ==');
  appendFileSync(path.join(tmp, 'AGENTS.md'), '\n## 手工追加的漂移内容\n');
  const d6 = cli('relay_doctor', {});
  ok(/D3[^\n]*WARN/.test(out(d6)) && /修复:/.test(out(d6)), 'D3 WARN(漂移)+ 修复指令');
  writeFileSync(path.join(tmp, 'AGENTS.md'), readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8').replace('\n## 手工追加的漂移内容\n', ''));

  console.log('\n== fixture 7:.relay 注册表损坏 ==');
  writeFileSync(path.join(tmp, '.relay', 'worktrees.json'), '{ corrupt');
  const d7 = cli('relay_doctor', {});
  ok(d7.status === 1, '注册表损坏 → isError');
  ok(/D6[^\n]*ERROR/.test(out(d7)) && /修复:/.test(out(d7)), 'D6 ERROR + 修复指令');
  rmSync(path.join(tmp, '.relay', 'worktrees.json'));
} finally {
  if (fixtureWt) {
    spawnSync('git', ['-C', tmp, 'worktree', 'remove', '--force', fixtureWt], { encoding: 'utf8' });
    spawnSync('git', ['-C', tmp, 'branch', '-D', 'relay/T999'], { encoding: 'utf8' });
    rmSync(fixtureWt, { recursive: true, force: true });
  }
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
