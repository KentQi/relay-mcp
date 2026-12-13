#!/usr/bin/env node
// T075 冒烟:历史校正证据(人工批准的历史回填)必须可机检——
//   形状合法 + DECISIONS 有现行批准锚点 + 锚点与条目一致 → 才算完成证据;
//   形状非法 / 未批准 / 指向不存在或已废弃的决定 / 重复 / 锚点不一致 → R9 ERROR(阻断出场);
//   校正被删除或改名 → R9 ERROR(不再回落成不阻断的 WARN,T055–T057 硬编码例外已移除)。
// 校正标题不匹配 DONE_TASK_RE,因此不进入 R7/R10 的完成语义,也不冒充引擎完成条目。
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DONE_TASK_RE, CORRECTION_TASK_RE } from '../src/engines/verify.mjs';

const RELAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const SHA256 = 'c'.repeat(64);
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
const row = (text, id) => (text.match(new RegExp('^\\| ' + id + ' .*$', 'm')) || [''])[0];
const read = (p) => readFileSync(p, 'utf8');
const write = (p, t) => writeFileSync(p, t);
const edit = (dir, file, fn) => write(path.join(dir, file), fn(read(path.join(dir, file))));
const fresh = (name) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-history-correction-'));
  tmpDirs.push(dir);
  const r = cli('relay_init', { root: dir, name });
  if (r.status !== 0) throw new Error('relay_init 失败:' + out(r).slice(0, 800));
  return dir;
};
const markDone = (dir, id, date = '2026-01-01') => edit(dir, 'TASKS.md', (t) => t
  .split('\n')
  .map((line) => {
    const m = line.match(/^- \[ \] (T\d+) (.*)$/);
    return m && m[1] === id ? `- [x] ${id} ${m[2]}  (${date})` : line;
  })
  .join('\n'));
const addArchive = (dir, name, entryText) => {
  mkdirSync(path.join(dir, 'docs', 'archive'), { recursive: true });
  write(path.join(dir, 'docs', 'archive', name), '# LOG 归档\n\n' + entryText + '\n');
};
const pointer = (dir, rel) => edit(dir, 'LOG.md', (t) => t + `\n<!-- relay:log-archive: ${rel} -->\n`);
const appendDecisions = (dir, text) => edit(dir, 'DECISIONS.md', (t) => t + '\n' + text + '\n');
const approval = (ids, decision = 'T900', basisSha = SHA, status = '现行') =>
  `## 2026-01-02 — 批准历史校正(${decision})\n`
  + `- 历史校正批准: ${ids} | 依据: ${basisSha};批次完成条目 | 决定: 承认为历史校正证据\n`
  + `- 状态: ${status}\n`;
const correction = (id, opts = {}) => {
  const {
    decision = 'T900', evidence = SHA, model = 'tester(历史校正)', body = null,
  } = opts;
  const approve = body === null
    ? `- 校正批准: decision=${decision} | evidence=${evidence} | source=夹具批次完成条目`
    : body;
  return `## 2026-01-01 10:00 | model=${model} | task=${id} 历史校正\n${approve}\n- 备注: 夹具条目。`;
};
const doctor = (dir) => out(cli('relay_doctor', { root: dir }));
const verify = (dir) => out(cli('relay_verify', { root: dir }));

try {
  console.log('== 1. 有效校正 → R9 PASS / D8 OK(且注明历史校正)==');
  {
    const dir = fresh('hc-valid');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002'));
    addArchive(dir, 'LOG-2026-01.md', correction('T002'));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    const r9 = row(verify(dir), 'R9');
    ok(/\| R9 \| PASS/.test(r9) && /历史校正/.test(r9), '有效校正 → R9 PASS 且注明历史校正', r9);
    const d8 = row(doctor(dir), 'D8');
    ok(/D8 .*\|\s*OK/.test(d8) && /历史校正/.test(d8), '有效校正 → D8 OK 且注明历史校正', d8);
    const r10 = row(verify(dir), 'R10');
    ok(!/历史校正/.test(r10), 'R10 不以校正条目为对账目标', r10);
  }
  {
    const dir = fresh('hc-valid-sha256');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002', 'T900', SHA256));
    addArchive(dir, 'LOG-2026-01.md', correction('T002', { evidence: SHA256 }));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    const r9 = row(verify(dir), 'R9');
    ok(/\| R9 \| PASS/.test(r9) && /历史校正/.test(r9), 'SHA-256 64 位 evidence → R9 PASS', r9);
  }

  console.log('\n== 2. 缺校正批准行 → R9 ERROR(不是放行)==');
  {
    const dir = fresh('hc-no-approval');
    markDone(dir, 'T002');
    addArchive(dir, 'LOG-2026-01.md', correction('T002', { body: '- 备注: 没有任何校正批准行' }));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    const r9 = row(verify(dir), 'R9');
    ok(/\| R9 \| ERROR/.test(r9) && /历史校正条目无效/.test(r9) && /校正批准行数量异常/.test(r9), '缺校正批准行 → R9 ERROR(点名校正条目无效)', r9);
    const d8 = row(doctor(dir), 'D8');
    ok(/D8 .*\|\s*WARN/.test(d8) && /历史校正条目无效/.test(d8), '缺校正批准行 → D8 WARN 并点名', d8);
  }
  {
    const dir = fresh('hc-invalid-evidence-hint');
    markDone(dir, 'T002');
    addArchive(dir, 'LOG-2026-01.md', correction('T002', {
      body: '- 校正批准: decision=T900 | evidence=not-a-hash | source=夹具',
    }));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    const r9 = row(verify(dir), 'R9');
    ok(
      /\| R9 \| ERROR/.test(r9) && /40/.test(r9) && /64/.test(r9),
      '校正批准格式提示同时接受 SHA-1 40 位与 SHA-256 64 位',
      r9,
    );
  }

  console.log('\n== 3. 指向不存在/已废弃的决定 → R9 ERROR ==');
  {
    const dir = fresh('hc-bad-decision');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002', 'T900'));
    addArchive(dir, 'LOG-2026-01.md', correction('T002', { decision: 'T901' }));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')) && /批准锚点不匹配/.test(row(verify(dir), 'R9')), 'decision 指向不存在的决定 → R9 ERROR(锚点不匹配)', row(verify(dir), 'R9'));
  }
  {
    const dir = fresh('hc-deprecated-decision');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002', 'T900', SHA, '已废弃(被T901取代,2026-01-03)'));
    addArchive(dir, 'LOG-2026-01.md', correction('T002'));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')) && /没有现行的/.test(row(verify(dir), 'R9')), 'decision 已废弃 → R9 ERROR(无现行批准)', row(verify(dir), 'R9'));
  }

  console.log('\n== 4. evidence 与批准依据不一致 → R9 ERROR ==');
  {
    const dir = fresh('hc-evidence-mismatch');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002', 'T900', SHA));
    addArchive(dir, 'LOG-2026-01.md', correction('T002', { evidence: OTHER_SHA }));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')) && /evidence 不在批准条目的依据文本中/.test(row(verify(dir), 'R9')), 'evidence 不在批准依据中 → R9 ERROR', row(verify(dir), 'R9'));
  }

  console.log('\n== 5. model 缺 (历史校正) 后缀 → R9 ERROR ==');
  {
    const dir = fresh('hc-model-suffix');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002'));
    addArchive(dir, 'LOG-2026-01.md', correction('T002', { model: 'tester' }));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')) && /model 缺少/.test(row(verify(dir), 'R9')), '缺 (历史校正) 后缀 → R9 ERROR', row(verify(dir), 'R9'));
  }

  console.log('\n== 6. 同一任务两条校正 → R9 ERROR(不静默去重)==');
  {
    const dir = fresh('hc-duplicate');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002'));
    addArchive(dir, 'LOG-2026-01-a.md', correction('T002'));
    addArchive(dir, 'LOG-2026-01-b.md', correction('T002'));
    pointer(dir, 'docs/archive/LOG-2026-01-a.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')) && /同一任务已有校正条目/.test(row(verify(dir), 'R9')), '重复校正 → R9 ERROR', row(verify(dir), 'R9'));
  }

  console.log('\n== 7. 校正指向未标 [x] 的任务 → R9 ERROR(反向对账)==');
  {
    const dir = fresh('hc-not-done');
    appendDecisions(dir, approval('T002'));
    addArchive(dir, 'LOG-2026-01.md', correction('T002'));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')) && /声明完成但 TASKS 未标/.test(row(verify(dir), 'R9')), '未标 [x] 的校正 → R9 ERROR(反向对账)', row(verify(dir), 'R9'));
  }

  console.log('\n== 8. 校正被删除或改名 → R9 ERROR(不再回落 WARN)==');
  {
    const dir = fresh('hc-deleted');
    markDone(dir, 'T002');
    const r9 = row(verify(dir), 'R9');
    ok(/\| R9 \| ERROR/.test(r9) && !/\| R9 \| WARN/.test(r9) && /缺少 LOG\/归档完成证据/.test(r9), '无校正证据 → R9 ERROR(无 legacy WARN 回落)', r9);
  }
  {
    const dir = fresh('hc-renamed');
    markDone(dir, 'T002');
    appendDecisions(dir, approval('T002'));
    addArchive(dir, 'LOG-2026-01.md', correction('T099'));
    pointer(dir, 'docs/archive/LOG-2026-01.md');
    ok(/\| R9 \| ERROR/.test(row(verify(dir), 'R9')), '校正改名(指向别的任务) → 目标任务仍 ERROR', row(verify(dir), 'R9'));
  }

  console.log('\n== 9. 校正标题不进入完成语义(R7/R10 不受影响)==');
  {
    ok(!DONE_TASK_RE.test('T002 历史校正'), '校正标题不匹配 DONE_TASK_RE');
    ok(CORRECTION_TASK_RE.test('T002 历史校正'), '校正标题匹配专用正则');
    ok(DONE_TASK_RE.test('T002 完成'), '普通完成标题仍匹配 DONE_TASK_RE');
  }

  console.log('\n== 10. 真实仓库:T055–T057 校正有效、证据 commit 真实存在 ==');
  {
    const r9 = row(verify(RELAY), 'R9');
    ok(/\| R9 \| PASS/.test(r9) && /历史校正/.test(r9), '本仓 R9 PASS 且认得历史校正', r9);
    const d8 = row(doctor(RELAY), 'D8');
    ok(/D8 .*\|\s*OK/.test(d8), '本仓 D8 OK', d8);
    const archiveText = read(path.join(RELAY, 'docs', 'archive', 'LOG-2026-09-11.md'));
    ok(/task=T055 历史校正/.test(archiveText) && /task=T056 历史校正/.test(archiveText) && /task=T057 历史校正/.test(archiveText),
      '归档中存在 T055/T056/T057 三条校正记录');
    const decisionsText = read(path.join(RELAY, 'DECISIONS.md'));
    ok(/历史校正批准: T055,T056,T057/.test(decisionsText) && /\(T075\)/.test(decisionsText), 'DECISIONS 含 T075 批准锚点');
    const cat = spawnSync('git', ['cat-file', '-e', '0e7a544f1ae0ec1ccb6de47e1b8089a9c463e734'], { cwd: RELAY, encoding: 'utf8' });
    ok(cat.status === 0, '证据提交 0e7a544 在仓库对象库中真实存在', out(cat));
  }

  console.log('\n== 11. 用户可见 SHA 指引同时覆盖 SHA-1 40 位与 SHA-256 64 位 ==');
  for (const relativePath of [
    'README.md',
    'CHANGELOG.md',
    'DECISIONS.md',
    'docs-design/CONTRACT.md',
    'templates/DECISIONS.md',
    'skills/relay-protocol/SKILL.md',
  ]) {
    const text = read(path.join(RELAY, relativePath));
    const stale = text
      .split('\n')
      .filter((line) => /<40位hex>|<40-hex>/.test(line));
    ok(stale.length === 0, `${relativePath} 不再只写 40 位 SHA`, stale.join('\n'));
    ok(
      /40[\s\S]{0,40}64|64[\s\S]{0,40}40/.test(text),
      `${relativePath} 明示 40/64 两种对象格式`,
    );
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
