// relay-mcp — relay_sync + 入口文件生成(供 init/onboard 复用)
// 依据 CONTRACT.md「仓库文件格式」「安全与降级」「工具清单」:
// - 入口文件模板在运行时从 templates/<name>.tpl 读取,占位符
//   {{PROJECT_NAME}} / {{TODAY}} / __RELAY_HOME__ 由本引擎替换,.tpl 去后缀落盘;
// - relay 标记 = `<!-- relay:generated`(R1 只认这个前缀);
// - sync:对 manifest.entryFiles 逐个对账,缺失→重建,漂移/缺标记→先备份再重写并给差异摘要;
// - 非破坏:任何重写前先 backupFile,永不删除用户文件;manifest 缺失/损坏 → isError。
// 零依赖:仅 node: 内置。

import { basename, join, dirname, relative, resolve } from 'node:path';
import {
  acquireRepoLock, assertNoSymlinkComponents, assertNotSymlinkFile, backupFile, firstLine, readFileSafe,
  releaseRepoLock, stamp, templatesDir, toolError as err, toolOk as ok, writeFileAtomic,
} from '../util.mjs';
import {
  ensureCollabManifestConfig,
  ensureGitignoreBaseline,
  readManifestConfig,
  writeManifestAtomic,
} from '../config.mjs';
import { resolveRelayRoots, selectRelayWriteRoot } from './worktree.mjs';
import { checkLegacyWriter } from './collab/store.mjs';

const MARKER_PREFIX = '<!-- relay:generated';
const MARKER = '<!-- relay:generated v1 -->';
const USER_START_PREFIX = '<!-- relay:user-rules-start';
const USER_END_PREFIX = '<!-- relay:user-rules-end';
const USER_START_LINE = '<!-- relay:user-rules-start(本区为项目自定义规范,relay_sync 只保留不改写) -->';
const USER_END_LINE = '<!-- relay:user-rules-end -->';
const DEFAULT_ENTRY_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

const collabWriteBlocked = (guard) => err([
  'relay_sync 被协作绑定阻止。',
  guard?.message || 'active collaboration binding owns the control plane',
  `runId: ${guard?.runId || '(未知)'}`,
  `绑定任务: ${guard?.task || '(根级协议面)'}`,
  '修复:由受管协作 run 完成该写入,或在 run 结算后重试。',
].join('\n'));

const relaySyncCollabConfigUpgrade = async (root, initialGuard) => {
  const sLock = await acquireRepoLock(root, 'sync-collab-config-upgrade');
  if (!sLock.ok) return err(`另一会话(**${sLock.holder}**)正在本仓库出场/认领,请稍后重试。`);
  try {
    const guard = await checkLegacyWriter({
      controlRoot: root,
      operation: 'legacy_protocol_write',
    });
    if (!guard.allowed && guard.code !== 'managed_binding_active') {
      return collabWriteBlocked(guard);
    }
    const { manifest, manifestHash, manifestCorrupt, manifestError } = await readManifestConfig(root);
    if (manifestCorrupt) return err(`${manifestError}。修复:恢复可读的 manifest JSON 后重跑 relay_sync。`);
    if (!manifest) return collabWriteBlocked(initialGuard);
    const collabConfig = ensureCollabManifestConfig(manifest);
    if (collabConfig.invalid) {
      return err('manifest.collab 必须是 JSON 对象;修复该配置后重跑 relay_sync。');
    }
    if (!collabConfig.updated) return collabWriteBlocked(initialGuard);
    manifest.collab = collabConfig.manifest.collab;
    const manifestPath = join(root, '.relay', 'manifest.json');
    const manifestRaw = await readFileSafe(manifestPath, null);
    if (manifestRaw == null) throw new Error('manifest 在升级期间消失');
    const backup = await writeManifestAtomic(
      manifestPath,
      manifestWithCollabText(manifestRaw, manifest.collab),
      {
        expectedHash: manifestHash,
        fencing: async () => {
          const { held, warning } = await sLock.check();
          return { ok: held, warning };
        },
      },
    );
    return ok([
      '## relay:sync — 协作配置兼容升级',
      '',
      `manifest 补入 collab.legacyWriterGuardVersion=${manifest.collab.legacyWriterGuardVersion}(备份: ${relOf(root, backup)})。`,
      `活跃协作绑定 ${initialGuard.runId || '(未知)'} 保持不变,未修改协作账本、claim 或 writer 代次。`,
      '入口投影与其他仓库写入仍受活跃绑定保护;请在 run 结算后重跑 relay_sync 完成其余对账。',
    ].join('\n'));
  } finally {
    await releaseRepoLock(root, sLock.token);
  }
};

// 提取用户保留区(标记对及其内容,不含尾随换行);无标记返回 null
const extractUserBlock = (text) => {
  const i = String(text || '').indexOf(USER_START_PREFIX);
  if (i < 0) return null;
  const j = String(text).indexOf(USER_END_PREFIX, i);
  if (j < 0) return null;
  const nl = String(text).indexOf('\n', j);
  if (nl < 0) return String(text).slice(i);
  const end = text[nl - 1] === '\r' ? nl - 1 : nl;
  return String(text).slice(i, end);
};

// 投影合成(M2):模板再生结果 + 现有文件中的用户保留区。
// 模板自带空保留区则原位替换;无标记区(纯指针文件)则不加;用户区存在而模板无区则追加。
const composeProjection = (generated, current, eol) => {
  const cur = extractUserBlock(current);
  if (!cur) return generated;
  const gen = extractUserBlock(generated);
  if (gen != null) return gen === cur ? generated : generated.replace(gen, () => cur);
  return `${generated.trimEnd()}${eol}${eol}${cur}`;
};

const existingEol = (text) => {
  const value = String(text ?? '');
  const crlf = (value.match(/\r\n/g) || []).length;
  const lf = (value.match(/\n/g) || []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
};

const jsonStringEnd = (source, start) => {
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === '\\') i += 1;
    else if (source[i] === '"') return i;
  }
  throw new Error('manifest JSON 字符串未闭合');
};

const skipJsonValue = (source, start) => {
  const first = source[start];
  if (first === '"') return jsonStringEnd(source, start) + 1;
  if (first === '{' || first === '[') {
    const stack = [first];
    for (let i = start + 1; i < source.length; i += 1) {
      if (source[i] === '"') {
        i = jsonStringEnd(source, i);
        continue;
      }
      if (source[i] === '{' || source[i] === '[') stack.push(source[i]);
      else if (source[i] === '}' || source[i] === ']') {
        stack.pop();
        if (!stack.length) return i + 1;
      }
    }
    throw new Error('manifest JSON 复合值未闭合');
  }
  let i = start;
  while (i < source.length && !/[\s,}\]]/.test(source[i])) i += 1;
  return i;
};

const findTopLevelJsonProperty = (source, key) => {
  let depth = 0;
  for (let i = 0; i < source.length;) {
    if (source[i] === '"') {
      const end = jsonStringEnd(source, i);
      if (depth === 1) {
        let colon = end + 1;
        while (/\s/.test(source[colon])) colon += 1;
        if (source[colon] === ':') {
          let valueStart = colon + 1;
          while (/\s/.test(source[valueStart])) valueStart += 1;
          if (JSON.parse(source.slice(i, end + 1)) === key) {
            return { valueStart, valueEnd: skipJsonValue(source, valueStart) };
          }
        }
      }
      i = end + 1;
      continue;
    }
    if (source[i] === '{' || source[i] === '[') depth += 1;
    else if (source[i] === '}' || source[i] === ']') depth -= 1;
    i += 1;
  }
  return null;
};

// manifest 升级只补 collab。既有 collab 仅替换其值文本，缺失时在原顶层对象末尾插入；
// 两者都按原文件的 compact/缩进/EOL 渲染，保留外层字节与尾随空白。
const manifestWithCollabText = (raw, collab) => {
  const source = String(raw);
  const eol = existingEol(source);
  const rootClose = source.lastIndexOf('}');
  if (rootClose < 0) throw new Error('manifest 顶层对象缺少结束花括号');
  const rootOpen = source.indexOf('{');
  const compact = !/[\r\n]/.test(source.slice(rootOpen + 1, rootClose));
  const indentMatch = source.match(/(?:^|\r?\n)([ \t]+)"/);
  const indent = compact ? '' : (indentMatch?.[1] || '  ');
  const rendered = JSON.stringify(collab, null, indent).replace(/\n/g, eol);
  const nested = indent ? rendered.replaceAll(eol, `${eol}${indent}`) : rendered;
  const existing = findTopLevelJsonProperty(source, 'collab');
  if (existing) {
    return `${source.slice(0, existing.valueStart)}${nested}${source.slice(existing.valueEnd)}`;
  }

  let insertAt = rootClose;
  while (insertAt > 0 && /[\t\n\r ]/.test(source[insertAt - 1])) insertAt -= 1;
  const body = source.slice(rootOpen + 1, insertAt);
  if (!/[\r\n]/.test(body)) {
    const separator = body.trim() ? ',' : '';
    return `${source.slice(0, insertAt)}${separator}${JSON.stringify('collab')}:${rendered}${source.slice(insertAt)}`;
  }

  const property = `${indent}${JSON.stringify('collab')}: ${nested}`;
  const separator = body.trim() ? ',' : '';
  return `${source.slice(0, insertAt)}${separator}${eol}${property}${source.slice(insertAt)}`;
};

const relOf = (root, p) => (p ? relative(root, p) : '(无)');

const buildVars = (root, ctx = {}) => ({
  projectName: ctx.projectName || basename(resolve(root || process.cwd())),
  today: ctx.today || stamp().slice(0, 10),
  relayHome: ctx.relayHome || dirname(templatesDir()),
});

// check 模式(relay_doctor)比较前把日期归一化:模板里的 {{TODAY}} 会让健康仓库从次日起每天报漂移,
// 而 D3 的修复建议(relay_sync 重投影)会重写 AGENTS.md 并留下 .relay-bak 备份。
const normalizeDates = (s) => String(s ?? '').replace(/\d{4}-\d{2}-\d{2}/g, '<DATE>');

const render = (raw, vars) => raw
  .replaceAll('{{PROJECT_NAME}}', vars.projectName)
  .replaceAll('{{TODAY}}', vars.today)
  .replaceAll('__RELAY_HOME__', vars.relayHome);

const renderTemplate = async (tplRel, vars) => {
  const raw = await readFileSafe(join(templatesDir(), tplRel), null);
  return raw === null ? null : render(raw, vars);
};

// 行级差异摘要:掐掉公共前后缀,报告中间变动段(示例最多 3 行,每行截 80 字符)
const diffSummary = (oldText, newText) => {
  const a = String(oldText).split('\n');
  const b = String(newText).split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - suf
    && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;
  const oldMid = a.slice(pre, a.length - suf);
  const newMid = b.slice(pre, b.length - suf);
  const sample = (lines) => {
    const shown = lines.filter((l) => l.trim() !== '').slice(0, 3)
      .map((l) => `  ${l.trim().slice(0, 80)}`);
    return shown.length ? shown.join('\n') : '  (空)';
  };
  const parts = [`第 ${pre + 1} 行起:旧 ${oldMid.length} 行 / 新 ${newMid.length} 行`];
  if (oldMid.length) parts.push(`旧:\n${sample(oldMid)}`);
  if (newMid.length) parts.push(`新:\n${sample(newMid)}`);
  return parts.join('\n');
};

// 生成/接管入口文件(init 与 onboard 的公共路径)。
// ctx:
//   mode      'init' | 'onboard' | 'sync'(默认 'init')
//   force     bool,仅 init 模式生效:已存在的入口文件备份后重写
//   entryFiles 入口文件名列表,默认 ['AGENTS.md','CLAUDE.md','GEMINI.md'](sync 传 manifest.entryFiles)
//   projectName / today / relayHome 可选,缺省按 root 与 templatesDir() 推导
// 返回 { created: string[], kept: {file,reason}[], rewritten: {file,backup,note,diff?}[], notes: string[] }
export const generateEntryFiles = async (root, ctx = {}) => {
  const mode = ctx.mode || 'init';
  const force = ctx.force === true;
  const takeover = ctx.takeover === true;
  const vars = buildVars(root, ctx);
  // P5:空数组是合法取值(「本仓不投影任何入口文件」),不再被当成「未配置」回落默认三份
  const files = Array.isArray(ctx.entryFiles) ? ctx.entryFiles : [...DEFAULT_ENTRY_FILES];
  const result = { created: [], kept: [], rewritten: [], drift: [], notes: [] };

  for (const name of files) {
    if (typeof name !== 'string' || !name) continue;
    const portable = name.replace(/\\/g, '/');
    if (portable.startsWith('/') || /^[A-Za-z]:/.test(portable) || portable.split('/').includes('..') || portable.includes('\0')) {
      throw new Error(`入口文件名非法(${JSON.stringify(name)}):必须是仓库内相对路径`);
    }
    const parentRel = dirname(name);
    if (parentRel !== '.') await assertNoSymlinkComponents(root, parentRel, `${name} 所在目录`);
    await assertNotSymlinkFile(join(root, name), name);
    const generated = await renderTemplate(`${name}.tpl`, vars);
    if (generated === null) {
      result.notes.push(`templates/${name}.tpl 缺失,${name} 跳过`);
      continue;
    }
    const target = join(root, name);
    const current = await readFileSafe(target, null);
    const eol = current === null ? '\n' : existingEol(current);

    if (current === null) {
      if (mode === 'check') { // 只读模式(relay_doctor):报告缺失,绝不落盘
        result.drift.push({ file: name, diff: '文件缺失(未生成)' });
        continue;
      }
      await writeFileAtomic(target, generated, { label: name });
      result.created.push(name);
      continue;
    }
    const hasMarker = current.includes(MARKER_PREFIX);
    // M2:重投影永不冲掉项目自定义规范——先合成(模板 + 用户保留区)再比较/落盘
    const projection = composeProjection(generated.replace(/\r?\n/g, eol), current, eol);
    if (current === projection) {
      result.kept.push({ file: name, reason: '与模板再生内容一致(含用户保留区)' });
      continue;
    }
    if (mode === 'check') { // 只读模式(relay_doctor):报告漂移,绝不落盘
      if (normalizeDates(current) === normalizeDates(projection)) {
        result.kept.push({ file: name, reason: '与模板投影一致(仅生成日期不同,已归一化)' });
      } else {
        result.drift.push({ file: name, diff: diffSummary(current, projection) });
      }
      continue;
    }

    if (mode === 'init') {
      if (force) {
        const backup = await backupFile(target);
        await writeFileAtomic(target, projection, { label: name });
        result.rewritten.push({ file: name, backup, note: 'force 重新初始化,原文件已备份(用户保留区已携带)' });
      } else {
        result.kept.push({ file: name, reason: '已存在,未改动(非破坏)' });
      }
    } else if (mode === 'onboard') {
      if (hasMarker) {
        result.kept.push({ file: name, reason: '已带 relay 标记,视为已接管' });
      } else if (name === 'AGENTS.md') {
        // 规范入口(canonical):备份后,原正文整体包进「用户保留区」——relay_sync 重投影时只保留不改写
        const backup = await backupFile(target);
        const merged = [
          MARKER,
          '开工前先读 ./START.md',
          '',
          '# 项目自定义规范(下方保留区:relay_sync 重投影时原样保留)',
          USER_START_LINE,
          String(current).trimEnd(),
          USER_END_LINE,
          '',
        ].join(eol);
        await writeFileAtomic(target, merged, { label: name });
        result.rewritten.push({
          file: name,
          backup,
          note: '备份后将原正文包进用户保留区(user-rules),顶部插入 relay 标记与「开工前先读 ./START.md」',
        });
      } else {
        result.kept.push({ file: name, reason: '已存在,未接管(仅在缺失时生成)' });
      }
    } else if (!hasMarker && !takeover) {
      // P5 默认路径:已存在但无 relay 标记 = 项目自有文件,relay 不接管。
      // 改写它会把老规范(如 2000+ 行 CLAUDE.md)冲成 2 行指针,而用户从未要求过投影 ——
      // 契约「非破坏:永不删除用户文件」在此被提升为「不主动改写」。
      result.kept.push({ file: name, reason: '已存在且无 relay 标记,未接管(非破坏)' });
      result.drift.push({ file: name, diff: diffSummary(current, projection) });
    } else { // sync:带标记 → 强制对齐模板投影(用户保留区原样携带);重写前必先备份
      const backup = await backupFile(target);
      await writeFileAtomic(target, projection, { label: name });
      result.rewritten.push({
        file: name,
        backup,
        note: `${hasMarker ? '带 relay 标记但与模板投影漂移' : 'manifest.entryFilesTakeover=true,强制接管(无标记)'}${extractUserBlock(current) ? '(用户保留区已携带)' : ''}`,
        diff: diffSummary(current, projection),
      });
    }
  }
  return result;
};

export const relaySync = async (args = {}) => {
  const roots = await resolveRelayRoots((args && args.root) || process.cwd());
  const root = selectRelayWriteRoot(roots);
  try {
    const guard = await checkLegacyWriter({
      controlRoot: root,
      operation: 'legacy_protocol_write',
    });
    if (!guard.allowed && guard.code === 'managed_binding_active') {
      return relaySyncCollabConfigUpgrade(root, guard);
    }
    if (!guard.allowed) return collabWriteBlocked(guard);
    // 仓库级写锁与认领、出场和协作绑定发布共用，锁内读取待升级的配置。
    const sLock = await acquireRepoLock(root, 'sync');
    if (!sLock.ok) return err(`另一会话(**${sLock.holder}**)正在本仓库出场/认领,请稍后重试。`);
    try {
    const lockedGuard = await checkLegacyWriter({
      controlRoot: root,
      operation: 'legacy_protocol_write',
    });
    if (!lockedGuard.allowed) return collabWriteBlocked(lockedGuard);
    const { manifest, manifestHash, manifestCorrupt, manifestError } = await readManifestConfig(root);
    if (manifestCorrupt) return err(`${manifestError}。修复:恢复可读的 manifest JSON 后重跑 relay_sync。`);
    if (!manifest) {
      return err([
        '未找到 .relay/manifest.json,无法对账入口文件。',
        '- 新项目请先运行 relay_init',
        '- 现有项目请先运行 relay_onboard',
      ].join('\n'));
    }
    const collabConfig = ensureCollabManifestConfig(manifest);
    // AGENTS.md 永远必需;entryFiles 只控制其他适配入口,空数组不再表示「不投影任何入口」。
    const configured = Array.isArray(manifest.entryFiles) ? manifest.entryFiles : DEFAULT_ENTRY_FILES;
    const entryFiles = [...new Set(['AGENTS.md', ...configured])];
    const takeover = manifest.entryFilesTakeover === true;

    // 升级/修复入口的职责之一:旧项目(升级前接入)补齐 .gitignore 运行时基线,
    // 否则嵌套任务目录会被 controlRoot 的 git add -A 当成分离仓库(gitlink)或在护栏处误报。
    // 幂等:只追加缺失行,绝不删改用户条目。Fix2 起 claim 也会做同样的事作为双保险。
    const gi = await ensureGitignoreBaseline(root);
    let collabConfigNote = collabConfig.invalid
      ? 'manifest.collab 保留原值。启用协作前需将其改为 JSON 对象。'
      : null;
    if (collabConfig.updated) {
      const manifestPath = join(root, '.relay', 'manifest.json');
      manifest.collab = collabConfig.manifest.collab;
      const manifestRaw = await readFileSafe(manifestPath, null);
      if (manifestRaw == null) throw new Error('manifest 在升级期间消失');
      const backup = await writeManifestAtomic(
        manifestPath,
        manifestWithCollabText(manifestRaw, manifest.collab),
        {
          expectedHash: manifestHash,
          fencing: async () => {
            const { held, warning } = await sLock.check();
            return { ok: held, warning };
          },
        },
      );
      collabConfigNote = `manifest 补入 collab.legacyWriterGuardVersion=${manifest.collab.legacyWriterGuardVersion}(备份: ${relOf(root, backup)})`;
    }
    const res = await generateEntryFiles(root, {
      mode: 'sync',
      entryFiles,
      takeover,
      projectName: typeof manifest.projectName === 'string' && manifest.projectName
        ? manifest.projectName : undefined,
      relayHome: typeof manifest.relayHome === 'string' && manifest.relayHome
        ? manifest.relayHome : undefined,
    });

    const rows = [];
    for (const f of res.created) rows.push(`| ${f} | 重建(原缺失) |`);
    for (const k of res.kept) rows.push(`| ${k.file} | 一致(${k.reason}) |`);
    for (const r of res.rewritten) rows.push(`| ${r.file} | 重写(${r.note};备份: ${relOf(root, r.backup)}) |`);
    for (const n of res.notes) rows.push(`| — | 跳过:${n} |`);
    if (collabConfigNote) rows.push(`| .relay/manifest.json | ${collabConfigNote} |`);

    // P1-15:契约承诺「旧项目缺席即旧行为(不写事实行、R10 跳过),relay_sync 输出升级提示」。
    const factsEnabled = !!(manifest.facts && manifest.facts.enabled === true);
    const factsHint = factsEnabled
      ? []
      : ['', '- 事实底账未启用(manifest.facts.enabled 缺失):出场不会写「事实(v2)」行,R10 会一直 SKIP。',
        '  - 如需启用:在 .relay/manifest.json 写入 \"facts\": {\"enabled\": true, \"since\": \"' + stamp() + '\"} 后重跑 relay_verify。'];

    const lines = [
      `## relay:sync — 入口文件对账(${entryFiles.length} 个)`,
      '',
      '| 文件 | 结果 |',
      '|---|---|',
      ...rows,
    ];
    lines.push(...factsHint);
    if (gi.status === 'created') {
      lines.push('', '- `.gitignore` 已按基线新建(含 `.relay/worktrees/`、`.relay/worktrees.json` 等运行时忽略项)');
    } else if (gi.status === 'appended') {
      lines.push('', `- \`.gitignore\` 已幂等补 ${gi.added.length} 条基线:${gi.added.slice(0, 6).join(', ')}${gi.added.length > 6 ? '…' : ''}`);
    }
    if (gi.status !== 'unchanged') {
      lines.push('  - 旧项目升级提示:worktree 配置缺省关闭,需要时在 `.relay/manifest.json` 的 `worktree.enabled` 显式开启(**只认 JSON 布尔 true**);claim 时也会再补一次基线。');
    }
    if (res.drift.length) {
      lines.push('', '### 未接管(已存在、无 relay 标记)—— relay 未改写这些文件', '',
        ...res.drift.map((d) => `- ${d.file}:与模板投影有出入,relay 未改写。如需接管:先加 \`<!-- relay:generated v1 -->\` 或在 manifest 置 \`"entryFilesTakeover": true\`,再跑 relay_sync`));
    }
    // AGENTS.md 是 R1 必需入口:未接管时 R1 一定 ERROR,必须给出可执行迁移步骤,
    // 否则「verify→按修复跑 relay_sync→verify 仍 ERROR」会空转(审计 P2-04)。
    if (res.drift.some((d) => d.file === 'AGENTS.md')) {
      lines.push('', '### AGENTS.md 迁移(必须处理:R1 会拦,出场绿闸会阻断)',
        '`AGENTS.md` 已存在但首行没有 relay 标记,relay 按非破坏原则未改写它。三选一(推荐 A):',
        '',
        `- **A(推荐,原文不丢)**:运行 \`relay_onboard {root:"${root}"}\` —— 仅接管入口文件:\`AGENTS.md\` 先备份为 \`*.relay-bak-*\`,原正文整体包进 \`user-rules\` 保留区,后续 \`relay_sync\` 原样携带;其余既有文件与 manifest 配置不动;`,
        '- **B(快,原文只留备份)**:在 `.relay/manifest.json` 置 `"entryFilesTakeover": true` 后重跑 `relay_sync` —— 原文件备份后按模板重投影;',
        '- **C(手工)**:在 `AGENTS.md` 首行加入 `<!-- relay:generated v1 -->`,并用 `<!-- relay:user-rules-start ... -->` / `<!-- relay:user-rules-end -->` 包住自定义正文,再跑 `relay_sync`。',
        '',
        '处理完运行 `relay_verify`(或直接在出场时看绿闸)复核 R1。');
    }
    if (res.rewritten.length) {
      lines.push('', '### 漂移摘要');
      for (const r of res.rewritten) {
        lines.push(`- ${r.file}(原文件已备份至 ${relOf(root, r.backup)})`);
        if (r.diff) lines.push(...r.diff.split('\n').map((l) => `  ${l}`));
      }
    } else if (!res.created.length) {
      // P5:存在「未接管但与模板有出入」的项时,不得谎报「全部一致,无漂移」
      lines.push('', res.drift.length
        ? '未新建任何入口文件;其余入口文件要么已被 relay 投影,要么按非破坏原则保持原样(见上方「未接管」小节)。'
        : res.notes.length
          ? '入口文件处理已完成,但有模板缺失被跳过(见上方说明),不能宣称全部与模板一致。'
          : '全部入口文件与模板再生内容一致,无漂移。');
    } else {
      lines.push('', '存在缺失文件,已按模板重建。');
    }
    if (res.notes.length) lines.push('', '### 说明', ...res.notes.map((n) => `- ${n}`));
    lines.push('', '下一步:可运行 relay_verify 复核 R1(入口文件标记)。');
    return ok(lines.join('\n'));
    } finally {
      await releaseRepoLock(root, sLock.token);
    }
  } catch (e) {
    return err(`relay_sync 执行失败:${firstLine(e && e.message) || String(e)}`);
  }
};
