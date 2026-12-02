#!/usr/bin/env node
// T078 验收:harness 能力矩阵的机器可读字段必须完整。
//
// 矩阵是 docs/04-test/14-rescue-harness-capability-matrix-v1.0.md;
// 本脚本只读它,不生成、不改写。缺任一必需字段 → 非零退出。
//
// 校验面(与矩阵 §3.3 的字段契约一一对应):
//   - 七个基线产品必须齐全;允许额外产品行,但额外行必须同样字段完整;
//   - 3.1 每行五项能力状态齐全且取值合法;
//   - 3.2 每行有版本、入口、D/S/U 证据等级、手动/自动模式;
//   - 4.x 每节有产品 ID、父子关系、项目/工作树关联、故障后残留、导出方式、接手入口;
//   - 4.x 的 `**证据**` 至少包含一个 http(s) 一手证据 URL。
//
// 产品 ID 是机器校验键:3.1、3.2 各有一列,4.x 每节有 `**产品 ID**`。
// 七个基线产品是证据/适配器样例,不是 relay 的支持边界;额外产品
// (如第八个合成 harness)只要字段完整即可通过。
//
// 用法:
//   node scripts/smoke-rescue-matrix.mjs                # 校验仓库内矩阵
//   node scripts/smoke-rescue-matrix.mjs <matrix-path>  # 校验副本(TDD 变异测试)
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MATRIX = path.join(REPO, 'docs', '04-test', '14-rescue-harness-capability-matrix-v1.0.md');
const matrixPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_MATRIX;

// 七个基线产品必须齐全;它们是证据/适配器样例,不是 relay 的支持边界。
const BASELINE_PRODUCTS = ['claude-code', 'codex', 'antigravity', 'zcode', 'kimi-code', 'minimax-code', 'dsh'];
const CAPABILITIES = ['发现中断', '导出现场', '接收卡片', '启动接手', '继续任务'];
// 四档是能力矩阵 §1 的唯一合法取值;已退役的「仓库实测」「文档/源码」不得再被接受,
// 否则旧的二义性标签会悄悄回到矩阵里。
const CAPABILITY_STATUS = new Set(['实测', '文档', '待验证', '受限']);
const MODES = new Set(['手动', '自动', '手动+自动']);
const EVIDENCE_GRADES = new Set(['D', 'S', 'U']);
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const REQUIRED_SECTION_FIELDS = [
  ['父子关系', 'parentRelation'],
  ['项目/工作树关联', 'projectWorktreeRelation'],
  ['故障后残留', 'survivingRecords'],
  ['导出方式', 'exportMechanism'],
  ['接手入口', 'takeoverEntry'],
  ['证据', 'evidence'],
];

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ FAIL ${label}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`);
  }
};

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let raw;
try {
  raw = readFileSync(matrixPath, 'utf8');
} catch (e) {
  console.error(`无法读取矩阵:${matrixPath}`);
  console.error(String(e?.message || e));
  process.exit(2);
}
const lines = raw.replace(/\r\n/g, '\n').split('\n');

const sliceBetween = (startRe, endRe) => {
  const start = lines.findIndex((l) => startRe.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (endRe.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end);
};

const parseTable = (block) => {
  if (!block) return null;
  const tableLines = block.filter((l) => /^\s*\|/.test(l));
  if (tableLines.length < 3) return null;
  const split = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const header = split(tableLines[0]);
  const rows = tableLines.slice(2).map(split);
  return { header, rows };
};

const colIndex = (header, needle) => header.findIndex((h) => h.includes(needle));
const fieldValue = (body, label) => {
  const re = new RegExp(`^-\\s*\\*\\*${escapeRe(label)}\\*\\*\\s*[：:]\\s*(.+)$`);
  for (const l of body) {
    const m = l.match(re);
    if (m) return m[1].trim();
  }
  return '';
};
const gradeLetters = (cell) => String(cell).match(/[A-Z]/g) || [];
const hasVersion = (cell) => /\d+\.\d+/.test(String(cell));
const hasUrl = (cell) => /https?:\/\/\S+/.test(String(cell));

console.log(`== harness 能力矩阵:字段完整性 ==\n   矩阵:${matrixPath}\n`);

// ---- §3.1 五项能力 -------------------------------------------------------
const capTable = parseTable(sliceBetween(/^### 3\.1\b/, /^### 3\.2\b/));
ok(!!capTable, '§3.1 五项能力表存在');
const capRecords = new Map();
let capNameCol = -1;
if (capTable) {
  const idCol = colIndex(capTable.header, '产品 ID');
  capNameCol = colIndex(capTable.header, '产品');
  ok(idCol >= 0, '§3.1 表头含「产品 ID」');
  ok(capNameCol >= 0, '§3.1 表头含「产品」');
  const capCols = CAPABILITIES.map((name) => colIndex(capTable.header, name));
  CAPABILITIES.forEach((name, i) => ok(capCols[i] >= 0, `§3.1 表头含能力「${name}」`));
  if (idCol >= 0) {
    for (const row of capTable.rows) {
      const id = String(row[idCol] ?? '').trim();
      if (!id) {
        ok(false, '§3.1 存在缺少产品 ID 的行', row.join(' | '));
        continue;
      }
      if (!ID_RE.test(id)) {
        ok(false, `§3.1 产品 ID 非法:${id}`);
        continue;
      }
      if (capRecords.has(id)) {
        ok(false, `§3.1 产品 ID 重复:${id}`);
        continue;
      }
      capRecords.set(id, row);
    }
  }
}

// ---- §3.2 版本/入口/证据等级/模式 ---------------------------------------
const recTable = parseTable(sliceBetween(/^### 3\.2\b/, /^### 3\.3\b|^## 4\./));
ok(!!recTable, '§3.2 版本/入口表存在');
const recRecords = new Map();
if (recTable) {
  const idCol = colIndex(recTable.header, '产品 ID');
  const versionCol = colIndex(recTable.header, '产品与调研版本');
  const entryCol = colIndex(recTable.header, '入口');
  const gradeCol = colIndex(recTable.header, '证据等级');
  const modeCol = colIndex(recTable.header, '模式');
  ok(idCol >= 0, '§3.2 表头含「产品 ID」');
  ok(versionCol >= 0, '§3.2 表头含「产品与调研版本」');
  ok(entryCol >= 0, '§3.2 表头含「入口」');
  ok(gradeCol >= 0, '§3.2 表头含「证据等级」');
  ok(modeCol >= 0, '§3.2 表头含「模式」');
  if (idCol >= 0) {
    for (const row of recTable.rows) {
      const id = String(row[idCol] ?? '').trim();
      if (!id) {
        ok(false, '§3.2 存在缺少产品 ID 的行', row.join(' | '));
        continue;
      }
      if (!ID_RE.test(id)) {
        ok(false, `§3.2 产品 ID 非法:${id}`);
        continue;
      }
      if (recRecords.has(id)) {
        ok(false, `§3.2 产品 ID 重复:${id}`);
        continue;
      }
      recRecords.set(id, row);
    }
  }
}

// ---- §4 逐产品证据小节 ---------------------------------------------------
const sections = new Map();
for (let i = 0; i < lines.length; i += 1) {
  const m = lines[i].match(/^### 4\.\d+\s+(.+)$/);
  if (!m) continue;
  let end = lines.length;
  for (let j = i + 1; j < lines.length; j += 1) {
    if (/^### 4\.\d+/.test(lines[j]) || /^## 5\./.test(lines[j])) { end = j; break; }
  }
  const title = m[1];
  const body = lines.slice(i + 1, end);
  const id = fieldValue(body, '产品 ID');
  if (!id) {
    ok(false, `§4 小节「${title}」缺少 **产品 ID**`);
    continue;
  }
  if (!ID_RE.test(id)) {
    ok(false, `§4 产品 ID 非法:${id}(${title})`);
    continue;
  }
  if (sections.has(id)) {
    ok(false, `§4 产品 ID 重复:${id}`);
    continue;
  }
  sections.set(id, { title, body });
}

// ---- 基线产品齐全 + 三处集合一致 ----------------------------------------
for (const id of BASELINE_PRODUCTS) {
  const missing = [];
  if (!capRecords.has(id)) missing.push('§3.1');
  if (!recRecords.has(id)) missing.push('§3.2');
  if (!sections.has(id)) missing.push('§4');
  ok(!missing.length, `基线产品 ${id} 在 §3.1/§3.2/§4 齐全`, missing.length ? `缺失:${missing.join(', ')}` : '');
}

const idsOf = (map) => [...map.keys()].sort();
const capIds = idsOf(capRecords);
const recIds = idsOf(recRecords);
const secIds = idsOf(sections);
ok(capIds.join('\u0000') === recIds.join('\u0000') && recIds.join('\u0000') === secIds.join('\u0000'),
  '§3.1/§3.2/§4 产品 ID 集合一致(额外产品也必须三处齐全)',
  `3.1=[${capIds.join(', ')}] 3.2=[${recIds.join(', ')}] 4=[${secIds.join(', ')}]`);

// ---- 逐产品字段完整性(基线 + 额外产品同一契约) -------------------------
console.log('\n-- 逐产品字段 --');
const allIds = [...new Set([...capIds, ...recIds, ...secIds])].sort();
for (const id of allIds) {
  const problems = [];
  const capRow = capRecords.get(id);
  const recRow = recRecords.get(id);
  const section = sections.get(id);
  const display = capRow && capNameCol >= 0
    ? String(capRow[capNameCol] ?? id).trim()
    : (section ? section.title : id);
  const isExtra = !BASELINE_PRODUCTS.includes(id);

  // 3.1 五项能力
  if (!capRow) {
    problems.push('§3.1 行缺失');
  } else {
    for (const name of CAPABILITIES) {
      const idx = colIndex(capTable.header, name);
      const value = String(capRow[idx] ?? '').trim();
      if (!value || value === '-') problems.push(`capability:${name} 缺失`);
      else if (!CAPABILITY_STATUS.has(value)) problems.push(`capability:${name} 非法值「${value}」`);
    }
  }

  // 3.2 版本/入口/证据等级/模式
  if (!recRow) {
    problems.push('§3.2 行缺失');
  } else {
    const versionCell = String(recRow[colIndex(recTable.header, '产品与调研版本')] ?? '').trim();
    const entryCell = String(recRow[colIndex(recTable.header, '入口')] ?? '').trim();
    const gradeCell = String(recRow[colIndex(recTable.header, '证据等级')] ?? '').trim();
    const modeCell = String(recRow[colIndex(recTable.header, '模式')] ?? '').trim();
    if (!hasVersion(versionCell)) problems.push('version 缺失');
    if (!entryCell || entryCell === '-') problems.push('entrypoint 缺失');
    const letters = gradeLetters(gradeCell);
    if (!letters.length) problems.push('evidenceGrade 缺失(D/S/U)');
    else if (!letters.every((c) => EVIDENCE_GRADES.has(c))) problems.push(`evidenceGrade 含非法等级「${gradeCell}」`);
    if (!MODES.has(modeCell)) problems.push(`mode 缺失或非法「${modeCell}」`);
  }

  // 4.x 六个必需字段
  if (!section) {
    problems.push('§4 小节缺失');
  } else {
    for (const [label, field] of REQUIRED_SECTION_FIELDS) {
      const value = fieldValue(section.body, label);
      if (!value) problems.push(`${field} 缺失`);
      else if (field === 'evidence' && !hasUrl(value)) problems.push('evidence 缺少 http(s) 一手证据 URL');
    }
  }

  if (problems.length) {
    ok(false, `${display} [${id}]${isExtra ? ' (额外产品)' : ''}: 字段完整`, problems.join('; '));
  } else {
    ok(true, `${display} [${id}]${isExtra ? ' (额外产品)' : ''}: version/entrypoint/5 capabilities/evidence/evidenceGrade/mode 齐全`);
  }
}

// 时间炸弹守卫:发现型 rescue 套件若在夹具里写死日历日期,必须同时声明宽扫描窗口
// (maxAgeDays;cross-harness 用 <<NOW>> 替换也算另一种解法——它没有固定日期,自然跳过)。
// 这条检查很便宜,但能防止 `2026-11-26` 这类夹具再次在某一天突然全部失效。
console.log('\n== 5. rescue 套件时间炸弹守卫 ==');
{
  const scriptsDir = path.join(REPO, 'scripts');
  const files = readdirSync(scriptsDir).filter((f) => /^smoke-rescue.*\.mjs$/.test(f)).sort();
  const fixedDate = /(?:createdAt|updatedAt|timestamp)\s*:\s*['"]20\d\d-\d\d-\d\dT/;
  const discoverySource = /rescue\.sources|sources:\s*\[/;
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(path.join(scriptsDir, file), 'utf8');
    if (!fixedDate.test(text) || !discoverySource.test(text)) continue;
    checked += 1;
    ok(/maxAgeDays/.test(text), `${file}: 固定时间戳 + 发现来源必须设置 maxAgeDays 宽窗口`);
  }
  ok(checked >= 2, '守卫至少覆盖两个发现型 rescue 套件', String(checked));
}

console.log(`\n===== 结果: ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
