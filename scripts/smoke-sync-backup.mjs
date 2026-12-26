#!/usr/bin/env node
// T032 冒烟:relay_sync/onboard 的漂移备份(*.relay-bak-*)不得被自动提交。
// 红线:制造入口漂移 → relay_sync 重写并留下可恢复备份;备份不得出现在 git status / git add -A 暂存区;
// 旧项目(基线缺该行)运行 relay_sync 后基线被幂等补齐;重复或跨日 sync 不产生多余备份;嵌套 .relay 备份同样忽略;
// START.md 由项目手工维护,真实模板漂移只提示不覆盖,初始化日期与换行差异不误报。
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { backupFile, MAX_BACKUP_FILES } from '../src/util.mjs';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATTERN = '*.relay-bak-*';
const tmpDirs = [];
let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + label); }
  else { fail += 1; console.log('  ✗ FAIL ' + label + (extra ? ' — ' + String(extra).slice(0, 500) : '')); }
};

const cli = (tool, args) => spawnSync(
  process.execPath,
  [path.join(RELAY, 'src/cli.mjs'), tool, '--json', JSON.stringify(args)],
  { encoding: 'utf8', timeout: 120000, env: { ...process.env, npm_config_cache: process.env.npm_config_cache || '/tmp/npm-cache' } },
);
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60000 });
const read = (p) => readFileSync(p, 'utf8');
const write = (p, t) => writeFileSync(p, t);
const edit = (dir, file, fn) => write(path.join(dir, file), fn(read(path.join(dir, file))));
const backupsOf = (dir, prefix = 'AGENTS.md.relay-bak-') =>
  readdirSync(dir).filter((f) => f.startsWith(prefix));
const fresh = (name) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-sync-bak-'));
  tmpDirs.push(dir);
  const r = cli('relay_init', { root: dir, name });
  if (r.status !== 0) throw new Error('relay_init 失败:' + out(r).slice(0, 800));
  return dir;
};
const drift = (dir) => edit(dir, 'AGENTS.md', (t) => t + '\n<!-- sync-drift-fixture -->\n');
const statusNoBackup = (dir) => {
  const st = git(dir, ['status', '--porcelain']);
  return { status: st.status, text: st.stdout || '', leaked: /relay-bak/.test(st.stdout || '') };
};

try {
  console.log('== 1. 新旧基线都含 *.relay-bak-*(init 与 sync 两入口)==');
  {
    const dir = fresh('sync-backup-fixture');
    const ignore = read(path.join(dir, '.gitignore'));
    ok(ignore.includes(PATTERN), 'relay_init 生成的 .gitignore 含备份忽略行', ignore);
    const initStatus = statusNoBackup(dir);
    ok(!initStatus.leaked, 'init 后工作区无备份泄漏', initStatus.text);
  }

  console.log('\n== 2. 漂移 → sync → 备份可恢复但不进 git ==');
  {
    const dir = fresh('sync-backup-drift');
    drift(dir);
    const sy = cli('relay_sync', { root: dir });
    ok(sy.status === 0, 'relay_sync 成功', out(sy).slice(0, 300));
    ok(/备份/.test(out(sy)), 'sync 报告给出备份路径(可恢复)', out(sy).slice(0, 300));
    const baks = backupsOf(dir);
    ok(baks.length === 1, '恰好产生 1 个 AGENTS 漂移备份', String(baks.length));
    if (baks.length === 1) {
      const bakText = read(path.join(dir, baks[0]));
      ok(bakText.includes('sync-drift-fixture'), '备份保留原内容(人工可恢复)');
    }
    const st = statusNoBackup(dir);
    ok(!st.leaked, '备份未出现在 git status', st.text);
    const add = git(dir, ['add', '-A']);
    ok(add.status === 0, 'git add -A 成功');
    const staged = git(dir, ['diff', '--cached', '--name-only']).stdout || '';
    ok(!/relay-bak/.test(staged), '备份未进入 git add -A 暂存区', staged);
    ok(!read(path.join(dir, 'AGENTS.md')).includes('sync-drift-fixture'), 'AGENTS.md 被重写回规范投影(漂移已修复)');
  }

  console.log('\n== 3. 旧项目升级:基线缺行 → sync 幂等补齐 ==');
  {
    const dir = fresh('sync-backup-upgrade');
    edit(dir, '.gitignore', (t) => t.split('\n').filter((l) => l.trim() !== PATTERN).join('\n'));
    ok(!read(path.join(dir, '.gitignore')).includes(PATTERN), '夹具已移除旧基线行');
    drift(dir);
    const sy = cli('relay_sync', { root: dir });
    ok(sy.status === 0, '旧项目 relay_sync 成功');
    ok(read(path.join(dir, '.gitignore')).includes(PATTERN), 'sync 幂等补齐 *.relay-bak-* 基线行');
    ok(!statusNoBackup(dir).leaked, '升级后备份同样不进 git status');
    // 重复 sync:入口已一致,不再产生新备份
    const before = backupsOf(dir).length;
    const sy2 = cli('relay_sync', { root: dir });
    ok(sy2.status === 0, '重复 relay_sync 成功');
    ok(backupsOf(dir).length === before, '无漂移时不产生多余备份', `before=${before}, after=${backupsOf(dir).length}`);
  }

  console.log('\n== 3b. manifest 补 collab 时保留原有 JSON 格式与幂等 ==');
  {
    const dir = fresh('sync-effective-collab');
    const manifestPath = path.join(dir, '.relay', 'manifest.json');
    const initial = JSON.parse(read(manifestPath));
    delete initial.collab;
    const prefix = JSON.stringify(initial).slice(0, -1)
      + ',"collab":{"old":true},"nested":{"collab":{}},"coll\\u0061b":';
    const body = '{ "user" : ["}", {"x":1}]';
    write(manifestPath, prefix + body + '}}\r\n');
    const result = cli('relay_sync', { root: dir });
    ok(result.status === 0 && read(manifestPath) === prefix + body + ',"legacyWriterGuardVersion":1}}\r\n',
      'N-41: 更新最后生效的顶层 collab，保留重复键和对象内已有字节', out(result));
  }
  {
    const cases = [
      { name: 'compact + 无尾随换行', indent: null, eol: '', trailing: '' },
      { name: '2 空格 + LF + 尾随换行', indent: 2, eol: '\n', trailing: '\n' },
      { name: '4 空格 + CRLF + 尾随 CRLF', indent: 4, eol: '\r\n', trailing: '\r\n' },
      { name: '2 空格 + LF + 无尾随换行', indent: 2, eol: '\n', trailing: '' },
      { name: 'compact 既有 collab 缺子字段', indent: null, eol: '', trailing: '', collab: { mode: 'legacy' } },
      {
        name: '4 空格 CRLF 既有 collab 缺子字段',
        indent: 4,
        eol: '\r\n',
        trailing: '\r\n',
        collab: { mode: 'legacy', nested: { keep: true } },
      },
    ];
    for (const formatCase of cases) {
      const dir = fresh(`sync-manifest-format-${formatCase.name}`);
      const manifestPath = path.join(dir, '.relay', 'manifest.json');
      const manifest = JSON.parse(read(manifestPath));
      if (formatCase.collab) manifest.collab = formatCase.collab;
      else delete manifest.collab;
      const before = `${JSON.stringify(manifest, null, formatCase.indent)
        .replace(/\n/g, formatCase.eol)}${formatCase.trailing}`;
      write(manifestPath, before);
      const beforeBackups = readdirSync(path.join(dir, '.relay'))
        .filter((f) => f.startsWith('manifest.json.relay-bak-')).length;
      const synced = cli('relay_sync', { root: dir });
      ok(synced.status === 0, `N-41: relay_sync 成功(${formatCase.name})`, out(synced).slice(0, 500));

      const after = read(manifestPath);
      let expected;
      if (formatCase.collab) {
        const renderNested = (value) => JSON.stringify(value, null, formatCase.indent)
          .replace(/\n/g, `${formatCase.eol}${' '.repeat(formatCase.indent)}`);
        const collabBefore = renderNested(formatCase.collab);
        const collabAfter = renderNested({
          ...formatCase.collab,
          legacyWriterGuardVersion: 1,
        });
        ok(before.includes(collabBefore), `N-41: 测试夹具包含原 collab(${formatCase.name})`);
        expected = before.replace(collabBefore, collabAfter);
      } else {
        const close = before.lastIndexOf('}');
        const beforeClose = before.slice(0, close);
        const trailingWhitespace = beforeClose.match(/[ \t\r\n]*$/)?.[0] || '';
        const insertAt = beforeClose.length - trailingWhitespace.length;
        const insertion = formatCase.indent == null
          ? ',"collab":{"legacyWriterGuardVersion":1}'
          : `,${formatCase.eol}${' '.repeat(formatCase.indent)}"collab": {${formatCase.eol}`
            + `${' '.repeat(formatCase.indent * 2)}"legacyWriterGuardVersion": 1${formatCase.eol}`
            + `${' '.repeat(formatCase.indent)}}`;
        expected = `${before.slice(0, insertAt)}${insertion}${before.slice(insertAt)}`;
      }
      ok(after === expected, `N-41: 只插入缺失字段，保留 ${formatCase.name}`, after);
      ok(after.endsWith(`}${formatCase.trailing}`), `N-41: 保留末尾换行形状(${formatCase.name})`, JSON.stringify(after.slice(-8)));
      ok(JSON.parse(after).collab?.legacyWriterGuardVersion === 1, `N-41: collab guard 可解析(${formatCase.name})`);

      const afterBackups = readdirSync(path.join(dir, '.relay'))
        .filter((f) => f.startsWith('manifest.json.relay-bak-')).length;
      const repeated = cli('relay_sync', { root: dir });
      ok(repeated.status === 0 && read(manifestPath) === after,
        `N-41: 第二次 sync 字节幂等(${formatCase.name})`, out(repeated).slice(0, 500));
      ok(readdirSync(path.join(dir, '.relay'))
        .filter((f) => f.startsWith('manifest.json.relay-bak-')).length === afterBackups,
      `N-41: 幂等重跑不新增 manifest 备份(${formatCase.name})`,
      `before=${beforeBackups}, after=${afterBackups}`);
    }
  }

  console.log('\n== 4. .relay 下的 manifest 备份同样被忽略(嵌套路径)==');
  {
    const dir = fresh('sync-backup-nested');
    write(path.join(dir, '.relay', 'manifest.json.relay-bak-20260101000000'), '{}\n');
    const st = statusNoBackup(dir);
    ok(!st.leaked, '嵌套 .relay 备份不出现在 git status', st.text);
    git(dir, ['add', '-A']);
    const staged = git(dir, ['diff', '--cached', '--name-only']).stdout || '';
    ok(!/relay-bak/.test(staged), '嵌套 .relay 备份未进入暂存区', staged);
  }

  console.log('\n== 4b. 自动备份保留上限 ==');
  {
    const dir = fresh('sync-backup-retention');
    const target = path.join(dir, 'AGENTS.md');
    for (let i = 0; i < MAX_BACKUP_FILES + 5; i += 1) {
      write(target, `backup ${i}\n`);
      await backupFile(target);
    }
    const baks = backupsOf(dir);
    ok(baks.length === MAX_BACKUP_FILES, `自动备份最多保留 ${MAX_BACKUP_FILES} 份`, `actual=${baks.length}`);
    ok(baks.some((name) => read(path.join(dir, name)).includes(`backup ${MAX_BACKUP_FILES + 4}`)),
      '最新备份不会被保留策略删掉');
  }
  {
    const dir = fresh('sync-backup-manual-preserve');
    const target = path.join(dir, 'AGENTS.md');
    const manual = [];
    for (let i = 0; i < MAX_BACKUP_FILES; i += 1) {
      const p = path.join(dir, `AGENTS.md.relay-bak-manual-${String(i).padStart(2, '0')}`);
      write(p, `manual ${i}\n`);
      manual.push(p);
    }
    write(target, 'engine backup\n');
    await backupFile(target);
    ok(manual.every((p) => existsSync(p)),
      '备份 retention 只收口引擎生成文件,不删除人工 relay-bak 命名');
  }
  console.log('\n== 4c. onboard manifest 原子备份同样受上限约束 ==');
  {
    const dir = fresh('onboard-manifest-retention');
    const manifestPath = path.join(dir, '.relay', 'manifest.json');
    let allRunsOk = true;
    let lastFailure = '';
    for (let i = 0; i < MAX_BACKUP_FILES + 5; i += 1) {
      const manifest = JSON.parse(read(manifestPath));
      manifest.projectName = `onboard-retention-${i}`;
      write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const r = cli('relay_onboard', { root: dir });
      if (r.status !== 0) {
        allRunsOk = false;
        lastFailure = `run ${i + 1}: ${out(r).slice(0, 300)}`;
      }
    }
    ok(allRunsOk, `onboard 连续 ${MAX_BACKUP_FILES + 5} 次 manifest 重写成功`, lastFailure);
    const baks = readdirSync(path.join(dir, '.relay')).filter((f) => f.startsWith('manifest.json.relay-bak-'));
    ok(baks.length === MAX_BACKUP_FILES, `manifest 原子备份最多保留 ${MAX_BACKUP_FILES} 份`, `actual=${baks.length}`);
  }

  console.log('\n== 5. 引擎模板缺失时不得谎报全部一致 ==');
  {
    const dir = fresh('sync-missing-template');
    const engine = mkdtempSync(path.join(tmpdir(), 'relay-sync-engine-'));
    tmpDirs.push(engine);
    cpSync(path.join(RELAY, 'src'), path.join(engine, 'src'), { recursive: true });
    cpSync(path.join(RELAY, 'templates'), path.join(engine, 'templates'), { recursive: true });
    rmSync(path.join(engine, 'templates', 'AGENTS.md.tpl'));
    const importUrl = pathToFileURL(path.join(engine, 'src', 'engines', 'sync.mjs')).href;
    const runner = [
      `const { relaySync } = await import(${JSON.stringify(importUrl)});`,
      `const result = await relaySync({ root: ${JSON.stringify(dir)} });`,
      'process.stdout.write(JSON.stringify(result));',
    ].join('\n');
    const r = spawnSync(process.execPath, ['--input-type=module', '--eval', runner], {
      encoding: 'utf8',
      timeout: 120000,
    });
    let text = '';
    try {
      const result = JSON.parse(r.stdout || '{}');
      text = result?.content?.[0]?.text || '';
    } catch { /* 下面的断言会带出原始输出 */ }
    ok(r.status === 0, '隔离引擎中的 relay_sync 成功返回', out(r).slice(0, 500));
    ok(/templates\/AGENTS\.md\.tpl 缺失/.test(text), '报告缺失的是引擎自身模板', text.slice(0, 500));
    ok(/有模板缺失被跳过/.test(text), '摘要明确说明存在跳过项', text.slice(-500));
    ok(!/全部入口文件与模板再生内容一致,无漂移/.test(text), '同一次输出不再谎报全部一致');
  }

  console.log('\n== 6. 跨日幂等与 START.md 手工维护漂移 ==');
  {
    const dir = fresh('sync-cross-day');
    const agentsPath = path.join(dir, 'AGENTS.md');
    const dated = read(agentsPath).replace(/\d{4}-\d{2}-\d{2}/, '2000-01-01');
    write(agentsPath, dated);
    const beforeBackups = backupsOf(dir).length;
    const synced = cli('relay_sync', { root: dir });
    ok(synced.status === 0, '跨日 sync 成功', out(synced).slice(0, 500));
    ok(read(agentsPath) === dated, '仅生成日期跨日时 AGENTS.md 字节不变');
    ok(backupsOf(dir).length === beforeBackups, '仅生成日期跨日时不新增备份',
      `before=${beforeBackups}, after=${backupsOf(dir).length}`);
  }
  {
    const dir = fresh('sync-start-drift');
    const startPath = path.join(dir, 'START.md');
    const stale = read(startPath) + '\n<!-- stale-start-fixture -->\n';
    write(startPath, stale);
    const synced = cli('relay_sync', { root: dir });
    ok(synced.status === 0, 'START 漂移时 sync 成功', out(synced).slice(0, 500));
    ok(out(synced).includes('START.md 手工合并'), 'START 漂移给出手工合并小节', out(synced).slice(0, 800));
    ok(read(startPath) === stale, 'START 漂移提示不自动改写用户文件');
  }
  {
    const dir = fresh('sync-start-crlf');
    const startPath = path.join(dir, 'START.md');
    const current = read(startPath).replace(/\d{4}-\d{2}-\d{2}/, '2000-01-01').replace(/\r?\n/g, '\r\n');
    write(startPath, current);
    const synced = cli('relay_sync', { root: dir });
    ok(synced.status === 0 && !out(synced).includes('START.md 手工合并'),
      '与渲染模板一致的跨日 CRLF START 不误报漂移', out(synced).slice(0, 500));
    ok(read(startPath) === current, '一致 CRLF START 保持字节不变');
  }
} catch (e) {
  fail += 1;
  console.log('\n✗ FATAL: 套件中途未捕获异常,判失败\n' + (e && e.stack ? e.stack : e));
} finally {
  for (const dir of tmpDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖主结果 */ }
  }
  console.log('\n===== 结果: ' + pass + ' 通过 / ' + fail + ' 失败 =====');
  process.exit(fail ? 1 : 0);
}
