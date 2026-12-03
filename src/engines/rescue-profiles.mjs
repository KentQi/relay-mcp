// relay-mcp — 来源格式描述符(profile)契约。
//
// 设计铁律:**核心引擎不认识任何具体 harness**。
//   rescue.mjs 只依赖本文件定义的描述符接口;具体 harness 的目录布局、文件命名、字段映射、
//   记录格式全部收敛为「一份声明式描述」(profile)。
//   新增一个 harness = 新增一份描述,不改核心代码;用户也可以在自己的项目里写描述符。
//
// 一个 profile 的形状:
//   {
//     id:      string          唯一名(写入接力单 state.profile)
//     title:   string          人类可读名(仅用于输出,不参与逻辑)
//     roots:   (home) => string[]   该格式在哪些根目录下找候选(空数组 = 需要显式 source)
//     discover(root, ctx) => Promise<Candidate[]>   在单个 root 下枚举候选
//     parse(text) => Parsed|null                    把 transcript 文本解析成结构化摘要
//     loadTranscript?(candidate) => Promise<Buffer|string>  可选:来源不是文件时用它读取字节
//     transcriptless?: boolean  true = 该格式不提供可复制的 transcript(只有元数据)
//     version?: string          可选:适配器/格式版本(写卡片 source.version)
//     entrypoint?: string       可选:人类可读入口(写卡片 source.entrypoint)
//     capabilities?: {discover:boolean, export:boolean, liveness:boolean}
//                               可选能力声明;缺省 {discover:true, export:!transcriptless, liveness:false}
//     probeLiveness?(candidate) => Promise<{state:'alive'|'dead'|'unknown', evidence:string[]}>
//                               可选探活;提供探针且未显式声明 liveness 时缺省 liveness=true
//   }
//
//   Candidate 统一字段(引擎只读这些,不读 harness 私有字段):
//     { sourcePath, agentId, parentSessionId, transcriptPath?, source?, cwd?, status?, error?,
//       prompt?, description?, profile?, createdAt?, updatedAt?, mtimeMs? }
//   非文件来源可以用 `source` 传给 loadTranscript(如 sqlite 的 session id),
//   同时保留 transcriptPath(通常为空)。
//
//   Parsed 统一字段:
//     { prompt, cwd, gitBranch, sessionId, agentId, model, edits[], commands[], todos[],
//       narrative, recordCount, toolSignals }
//     model 只在 transcript 明确给出 assistant 模型时非空(来源侧模型身份),解析不到为空串。
//     toolSignals = { pendingToolUse, lastRecordKind, trailingToolError, apiError, anyToolError,
//                     explicitCompletion, parseIssues[] }
//     —— 引擎只根据 toolSignals 做**确定性分类**,不含任何 harness 语义。
//     parseIssues 是描述符自报的「行数据损坏」信号(如 SQLite 行内 JSON 非法):
//     只要非空,分类就降级为 error,绝不当成正常完成。
//
// 本文件只放「格式描述符的实现」与「注册表」;通用规则(归属判定、分类、快照、锁)留在 rescue.mjs。

import { readdir, stat as fsStat } from 'node:fs/promises';
import path from 'node:path';
import { readFileSafe, sha256Hex } from '../util.mjs';
import { redactCardSecrets } from './rescue-card.mjs';

export const MAX_RESCUE_SCAN_CANDIDATES = 400;
export const MAX_RESCUE_DISCOVERY_CANDIDATES = MAX_RESCUE_SCAN_CANDIDATES * 10;

// T081:工具回执进入卡片的上限。摘要只保留有界脱敏片段;sha256 覆盖**完整**不可信内容,
// 完整原文仍由已校验 transcript 承载(卡片不是第二真相源)。
export const MAX_RECEIPT_ENTRIES = 200;
export const MAX_RECEIPT_EXCERPT_CODE_POINTS = 4000;

const clip = (s, n) => {
  const cps = Array.from(String(s ?? ''));
  return cps.length > n ? cps.slice(0, n).join('') : cps.join('');
};

/* ------------------------------------------------------------------ */
/* 通用 JSONL 记录遍历器:大多数 harness 的 transcript 都是「一行一条 JSON」*/
/* ------------------------------------------------------------------ */

// 解析 JSONL,返回 { records(可解析对象数组), entries(带物理行号,1-based), total, badLines }
// 行号用于 receipt 的 transcript 行范围:空行与坏行也计入物理行号,保证引用与原文一致。
const readJsonl = (text) => {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const records = [];
  const entries = [];
  let total = 0;
  let bad = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    total += 1;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object') {
        records.push(v);
        entries.push({ record: v, line: i + 1 });
      } else bad += 1;
    } catch { bad += 1; }
  }
  return { records, entries, total, badLines: bad };
};

// 从一条记录里取出「消息外壳」:不同 harness 会把内容放在 message/content/parts 等不同位置。
// 这里只做**结构性**归一(不猜语义):返回 { role, content } 或 null。
const asMessage = (rec, { roleField = 'type', roleMap = {}, contentPath = 'message.content' } = {}) => {
  const roleRaw = rec[roleField];
  const role = roleMap[roleRaw] ?? roleRaw;
  if (!role) return null;
  let content = rec;
  for (const seg of String(contentPath).split('.')) content = content == null ? null : content[seg];
  if (content === undefined) content = rec.content;
  return { role: String(role), content };
};

// 内容块归一:支持 string / [{type,...}] 两种常见形态
const asBlocks = (content) => {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content.filter((c) => c && typeof c === 'object');
  return [];
};

/* ------------------------------------------------------------------ */
/* 通用 transcript 解析器:基于「字段映射」而不是硬编码 harness 语义      */
/* ------------------------------------------------------------------ */

// fieldMap 描述「从一条记录里怎么取字段」,全部可选,缺省用通用缺省:
//   role:       记录级别的角色字段名(默认 'type')
//   roleMap:    角色值映射({ user:'user', assistant:'assistant' })
//   userIds:    视为 user 的角色值数组(默认 ['user','human'])
//   assistantIds:视为 assistant 的角色值数组(默认 ['assistant','ai','agent'])
//   contentPath:内容在记录里的点路径(默认 'message.content')
//   textTypes:  文本块 type 值(默认 ['text','output_text'])
//   toolUseTypes:工具调用块 type 值(默认 ['tool_use','tool_call'])
//   toolResultTypes:工具结果块 type 值(默认 ['tool_result','tool_response'])
//   toolNamePath/toolInputPath/toolIdPath:块内字段名
//   filePathKeys:视为「写文件」的工具参数键(默认 ['file_path','path','notebook_path'])
//   writeTools:  视为写文件的工具名(默认 Write/Edit/MultiEdit/NotebookEdit)
//   shellTools:  视为执行命令的工具名(默认 Bash/Shell)
//   apiErrorMarker:标记「这条记录是 API 错误」的字段名(默认 'isApiErrorMessage')
//   apiErrorCodePath / apiErrorStatusPath / apiErrorTextPath
//   timestampField, cwdField, sessionField, agentField, branchField
//
// 返回值里的 toolSignals 是引擎做分类的唯一依据(见文件头注释)。
const parseWithFieldMap = (text, map = {}) => {
  const m = {
    role: 'type', contentPath: 'message.content',
    userIds: ['user', 'human'],
    assistantIds: ['assistant', 'ai', 'agent'],
    textTypes: ['text', 'output_text'],
    toolUseTypes: ['tool_use', 'tool_call'],
    toolResultTypes: ['tool_result', 'tool_response'],
    toolNamePath: 'name', toolInputPath: 'input', toolIdPath: 'id',
    filePathKeys: ['file_path', 'path', 'notebook_path'],
    writeTools: ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'],
    shellTools: ['Bash', 'Shell'],
    apiErrorMarker: 'isApiErrorMessage',
    apiErrorCodePath: 'error', apiErrorStatusPath: 'apiErrorStatus', apiErrorTextPath: 'message.content',
    roleMap: {}, stopReasonPath: 'message.stop_reason',
    timestampField: 'timestamp', cwdField: 'cwd', sessionField: 'sessionId', agentField: 'agentId', branchField: 'gitBranch',
    modelPath: 'message.model',
    ...map,
  };
  const { records, entries, total, badLines } = readJsonl(text);
  const first = records[0] || {};
  const sig = {
    pendingToolUse: new Set(),
    lastRecordKind: '',
    trailingToolError: false,
    anyToolError: false,
    explicitCompletion: false,
    apiError: null,
    parseIssues: [],
  };
  // 行级损坏必须进入 parseIssues:分类器看到非空 parseIssues 就降级为 error。
  // 旧实现把坏行只计入 badLines 后丢弃,全 malformed 的 transcript 会以「无悬空调用」被判正常完成。
  if (badLines > 0) sig.parseIssues.push(`${badLines}/${total} 行 JSON 无法解析(数据不完整)`);
  if (total === 0) sig.parseIssues.push('transcript 为空(0 行,无法判定状态)');
  const edits = [];
  const commands = [];
  const toolCalls = [];
  const todos = [];
  const receipts = [];
  // callId → {name, line}:receipt 用 tool_use 的行号作为 lineStart、结果行作为 lineEnd。
  const callMeta = new Map();
  let prompt = '';
  let narrative = '';
  let model = '';
  let lastSignalIndex = -1;
  let apiErrorIndex = -1;

  const readPath = (obj, dotted) => {
    let cur = obj;
    for (const seg of String(dotted).split('.')) { cur = cur == null ? null : cur[seg]; }
    return cur;
  };

  // 工具结果块的完整文本(不可信):字符串原样;数组按 text 拼接;对象序列化兜底。
  const toolResultText = (block) => {
    const raw = block && block.content !== undefined ? block.content : (block ? block.output : undefined);
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
      const parts = [];
      for (const c of raw) {
        if (typeof c === 'string') parts.push(c);
        else if (c && typeof c === 'object' && typeof c.text === 'string') parts.push(c.text);
      }
      return parts.join('\n');
    }
    if (raw === undefined || raw === null) return '';
    try { return JSON.stringify(raw); } catch { return String(raw); }
  };
  const receiptStatus = (block, full) => {
    const s = String((block && block.status) || '').toLowerCase();
    if (block && block.is_error === true) return 'failed';
    if (s === 'error' || s === 'failed') return 'failed';
    if (block && block.is_error === false) return 'succeeded';
    if (['completed', 'succeeded', 'success', 'ok'].includes(s)) return 'succeeded';
    if (['running', 'pending', 'in_progress'].includes(s)) return 'unknown';
    return full ? 'succeeded' : 'unknown';
  };

  for (let i = 0; i < entries.length; i++) {
    const { record: rec, line: recordLine } = entries[i];
    // 描述符可以在物化记录里标注 parseIssue(如来源行 JSON 损坏):这是损坏信号,不是内容。
    if (typeof rec.parseIssue === 'string' && rec.parseIssue) sig.parseIssues.push(clip(rec.parseIssue, 200));
    const msg = asMessage(rec, { roleField: m.role, roleMap: m.roleMap || {}, contentPath: m.contentPath });
    if (!msg) continue;
    const { role, content } = msg;
    // 记录级 API 错误标记:按「最后一个有效轮次」判定,后续恢复轮次会覆盖它。
    // 标记可以是布尔 true,也可以直接是一个错误对象(声明式 fieldMap 里更自然)。
    const markerVal = readPath(rec, m.apiErrorMarker);
    const isApiErrorRec = markerVal === true
      || (markerVal != null && typeof markerVal === 'object' && !Array.isArray(markerVal));
    if (isApiErrorRec) {
      sig.lastRecordKind = 'api-error';
      let errText = '';
      const cur = readPath(rec, m.apiErrorTextPath);
      if (typeof cur === 'string') errText = cur;
      else {
        const blocks = asBlocks(content).filter((b) => m.textTypes.includes(b.type));
        errText = blocks.map((b) => String(b.text ?? '')).join(' ');
      }
      let code = '';
      let status = null;
      const c2 = readPath(rec, m.apiErrorCodePath);
      if (typeof c2 === 'string') code = c2;
      const statusRaw = readPath(rec, m.apiErrorStatusPath);
      const st = Number(statusRaw);
      if (Number.isFinite(st)) status = st;
      sig.apiError = { code, status, text: clip(errText, 400) };
      apiErrorIndex = i;
      lastSignalIndex = i;
      continue;
    }
    const isAssistant = m.assistantIds.includes(role);
    const isUser = m.userIds.includes(role);
    if (isAssistant) {
      sig.lastRecordKind = 'assistant';
      lastSignalIndex = i;
      // 来源模型身份:只取 transcript 里 assistant 记录显式声明的模型,最后一条有效值生效。
      const recModel = readPath(rec, m.modelPath);
      if (typeof recModel === 'string' && recModel) model = recModel;
      // 完成信号只认**最后一条 assistant** 自己的 stop 原因:早期轮次的 end_turn 不能掩盖后续中断。
      const stopReason = String(readPath(rec, m.stopReasonPath) ?? rec.stop_reason ?? '');
      const completed = ['end_turn', 'completed', 'stop'].includes(stopReason);
      sig.explicitCompletion = completed;
      for (const b of asBlocks(content)) {
        if (m.textTypes.includes(b.type) && b.text) {
          narrative = String(b.text);
          const plan = narrative.match(/计划[:：]([\s\S]*)$/);
          if (plan) todos.push(clip(plan[1].trim(), 300));
        }
        if (m.toolUseTypes.includes(b.type)) {
          const name = String(b[m.toolNamePath] ?? '');
          const input = b[m.toolInputPath] && typeof b[m.toolInputPath] === 'object' ? b[m.toolInputPath] : {};
          const id = b[m.toolIdPath];
          if (id) sig.pendingToolUse.add(String(id));
          if (id != null && String(id) && !callMeta.has(String(id))) {
            callMeta.set(String(id), { name: name || 'unknown', line: recordLine });
          }
          toolCalls.push({ name: name || '(unknown)', input });
          if (m.writeTools.includes(name)) {
            const fp = m.filePathKeys.map((k) => input[k]).find((v) => typeof v === 'string' && v);
            if (fp) edits.push({ tool: name, path: String(fp) });
          }
          if (m.shellTools.includes(name) && typeof input.command === 'string') {
            commands.push(clip(input.command, 400));
          }
          if (Array.isArray(input.todos)) {
            for (const t of input.todos) if (t && t.content) todos.push(clip(t.content, 200));
          }
        } else if (b.type === 'step_finish' && ['stop', 'completed', 'end_turn'].includes(String(b.reason))) {
          sig.explicitCompletion = true;
        }
      }
    } else if (isUser) {
      lastSignalIndex = i;
      const blocks = asBlocks(content).filter((b) => m.toolResultTypes.includes(b.type));
      if (blocks.length) {
        sig.lastRecordKind = 'user-result';
        let hadError = false;
        for (const b of blocks) {
          const id = b[m.toolIdPath] ?? b.tool_use_id;
          if (id) sig.pendingToolUse.delete(String(id));
          if (b.is_error === true) hadError = true;
          // receipt 级证据:编号可能只出现在工具结果里(assistant 文本从未提及)。
          // 摘要脱敏 + 有界;sha256 覆盖完整不可信内容;行范围引用 transcript 原文。
          if (id != null && String(id)) {
            const callId = String(id);
            const full = toolResultText(b);
            const meta = callMeta.get(callId);
            receipts.push({
              callId,
              tool: (meta && meta.name) || 'unknown',
              status: receiptStatus(b, full),
              excerpt: clip(redactCardSecrets(full), MAX_RECEIPT_EXCERPT_CODE_POINTS),
              lineStart: meta && Number.isInteger(meta.line) ? meta.line : recordLine,
              lineEnd: recordLine,
              sha256: sha256Hex(full),
            });
          }
        }
        if (hadError) { sig.anyToolError = true; sig.trailingToolError = true; }
        else sig.trailingToolError = false;
      } else {
        // 纯文本 user 记录:第一条是任务提示词
        if (!prompt) {
          const tb = asBlocks(content).filter((b) => m.textTypes.includes(b.type));
          prompt = tb.length ? tb.map((b) => String(b.text ?? '')).join('\n') : '';
        }
      }
    }
  }
  // 历史 API 错误只在其后没有新轮次时才算「当前停因」;恢复后的会话不再被判 quota。
  if (sig.apiError && lastSignalIndex > apiErrorIndex) {
    sig.recoveredApiError = sig.apiError;
    sig.apiError = null;
  }
  return {
    prompt,
    cwd: String(first[m.cwdField] || ''),
    gitBranch: String(first[m.branchField] || ''),
    sessionId: String(first[m.sessionField] || ''),
    agentId: String(first[m.agentField] || ''),
    model: model || '',
    edits,
    commands,
    toolCalls,
    todos: [...new Set(todos)],
    // 只保留最近 200 条:长会话里最后发生的工具回执才是接手者最需要的;顺序保持 transcript 顺序。
    receipts: receipts.slice(-MAX_RECEIPT_ENTRIES),
    narrative,
    recordCount: records.length,
    toolSignals: sig,
    parseIssues: sig.parseIssues,
  };
};

/* ------------------------------------------------------------------ */
/* 内置格式描述符(仅两份等价参考描述;核心不依赖它们的具体语义)           */
/* ------------------------------------------------------------------ */

// 描述符 A:「一条记录一行 JSON,内容在 message.content」的通用形态。
// 记录级 cwd / sessionId / agentId / gitBranch 直接读取。
const jsonlMessageProfile = (id, title, { roots, agentFilePattern = /^agent-(.+)\.jsonl$/ } = {}) => ({
  id,
  title,
  kind: 'jsonl-message',
  roots: typeof roots === 'function' ? roots : () => roots || [],
  transcriptless: false,
  async discover(root, {
    maxAgeMs = 7 * 86400000,
    limit = MAX_RESCUE_DISCOVERY_CANDIDATES,
    match = null,
  } = {}) {
    const cutoff = Date.now() - maxAgeMs;
    const out = [];
    // 递归到底(最多 MAX_DEPTH 层):不预设 harness 的目录层数,只认文件名模式。
    const MAX_DEPTH = 6;
    const walk = async (dir, depth) => {
      if (depth > MAX_DEPTH || out.length >= limit) return;
      let entries = [];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { await walk(p, depth + 1); continue; }
        if (!e.isFile()) continue;
        const mm = e.name.match(agentFilePattern);
        if (!mm) continue;
        let st;
        try { st = await fsStat(p); } catch { continue; }
        if (maxAgeMs > 0 && st.mtimeMs < cutoff) continue;
        const candidate = {
          sourcePath: p,
          transcriptPath: p,
          agentId: mm[1],
          parentSessionId: path.basename(path.dirname(path.dirname(dir))),
          mtimeMs: st.mtimeMs,
        };
        if (match && !match(candidate)) continue;
        out.push(candidate);
        if (out.length >= limit) return;
      }
    };
    await walk(root, 0);
    return out;
  },
  parse: (text) => parseWithFieldMap(text, {}),
});

// 描述符 B:「一层目录一份元数据」的通用形态(不提供可复制的对话,只有结构化元数据)。
// 目录形状:root/<parent>/<agent>/<metaFile>,字段由 fieldMap 指定。
const jsonMetadataProfile = (id, title, { roots, metaFile = 'metadata.json', fieldMap = {} } = {}) => ({
  id,
  title,
  kind: 'json-metadata',
  metaFile,
  fieldMap,
  roots: typeof roots === 'function' ? roots : () => roots || [],
  transcriptless: true,
  readMetadata(meta, { sourcePath = '', fallbackId = '', parentSessionId = '' } = {}) {
    const map = {
      agentId: 'agentId', parentSessionId: 'parentSessionId',
      cwd: ['cwd', 'workspaceRoot'], status: 'status', error: 'error',
      prompt: 'prompt', description: 'description', profile: 'profileId',
      createdAt: 'createdAt', updatedAt: ['updatedAt', 'completedAt'],
      ...fieldMap,
    };
    const pick = (obj, spec) => {
      const keys = Array.isArray(spec) ? spec : [spec];
      for (const k of keys) {
        const v = obj && obj[k];
        if (typeof v === 'string' && v) return v;
      }
      return '';
    };
    return {
      sourcePath,
      transcriptPath: '',
      agentId: pick(meta, map.agentId) || String(fallbackId || '').replace(/^agent[_-]/, ''),
      parentSessionId: pick(meta, map.parentSessionId) || parentSessionId,
      cwd: pick(meta, map.cwd),
      status: pick(meta, map.status),
      error: pick(meta, map.error),
      prompt: pick(meta, map.prompt),
      description: pick(meta, map.description),
      agentType: pick(meta, map.profile),
      createdAt: pick(meta, map.createdAt),
      updatedAt: pick(meta, map.updatedAt),
    };
  },
  async discover(root, {
    maxAgeMs = 7 * 86400000,
    limit = MAX_RESCUE_DISCOVERY_CANDIDATES,
    match = null,
  } = {}) {
    const cutoff = Date.now() - maxAgeMs;
    const map = {
      agentId: 'agentId', parentSessionId: 'parentSessionId',
      cwd: ['cwd', 'workspaceRoot'], status: 'status', error: 'error',
      prompt: 'prompt', description: 'description', profile: 'profileId',
      createdAt: 'createdAt', updatedAt: ['updatedAt', 'completedAt'],
      ...fieldMap,
    };
    const pick = (obj, spec) => {
      const keys = Array.isArray(spec) ? spec : [spec];
      for (const k of keys) {
        const v = obj && obj[k];
        if (typeof v === 'string' && v) return v;
      }
      return '';
    };
    const out = [];
    let parents = [];
    try { parents = await readdir(root, { withFileTypes: true }); } catch { return out; }
    for (const parent of parents) {
      if (!parent.isDirectory()) continue;
      let agents = [];
      try { agents = await readdir(path.join(root, parent.name), { withFileTypes: true }); } catch { continue; }
      for (const agent of agents) {
        if (!agent.isDirectory()) continue;
        const metaPath = path.join(root, parent.name, agent.name, metaFile);
        const raw = await readFileSafe(metaPath, null);
        if (raw == null) continue;
        let meta;
        try { meta = JSON.parse(raw); } catch { continue; }
        const updated = Date.parse(pick(meta, map.updatedAt) || pick(meta, map.createdAt) || '');
        if (Number.isFinite(updated) && maxAgeMs > 0 && updated < cutoff) continue;
        const candidate = {
          ...this.readMetadata(meta, {
            sourcePath: metaPath,
            fallbackId: agent.name,
            parentSessionId: parent.name,
          }),
          mtimeMs: Number.isFinite(updated) ? updated : 0,
        };
        if (match && !match(candidate)) continue;
        out.push(candidate);
        if (out.length >= limit) return out;
      }
    }
    return out;
  },
  parse: (text) => parseWithFieldMap(text, {}),
});

/* ------------------------------------------------------------------ */
/* 可选能力字段:旧描述符不需要改形状,注册时统一补齐缺省值             */
/* ------------------------------------------------------------------ */

// 能力声明是可选的:旧 profile(只有 discover/parse/transcriptless)在注册时得到
//   { discover:true, export:!transcriptless, liveness:false }
// —— discover/parse/roots 等行为原样保留,只是把隐含能力显式化。
// 提供 probeLiveness 但未显式声明 liveness 的适配器按「能力存在」推导为 true;
// 显式 false 仍然尊重(例如探针存在但当前版本禁用)。
export const withProfileDefaults = (profile) => {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) || !profile.id) return profile;
  const declared = profile.capabilities && typeof profile.capabilities === 'object' && !Array.isArray(profile.capabilities)
    ? profile.capabilities
    : {};
  const pick = (key, fallback) => (typeof declared[key] === 'boolean' ? declared[key] : fallback);
  return {
    ...profile,
    capabilities: {
      discover: pick('discover', true),
      export: pick('export', !profile.transcriptless),
      liveness: pick('liveness', typeof profile.probeLiveness === 'function'),
    },
  };
};

/* ------------------------------------------------------------------ */
/* 注册表                                                             */
/* ------------------------------------------------------------------ */

// 内置描述符**不含硬编码 home 路径**——roots 由调用方注入或为空(需显式 source)。
// 这样核心不需要知道任何 harness 的安装位置。
export const BUILTIN_PROFILES = Object.freeze([
  // 作为「记录型」与「元数据类型」两种形态的参考实现;id 与 title 可被用户覆盖。
  jsonlMessageProfile('jsonl-agent', 'JSONL agent transcript (one JSON object per line)'),
  jsonMetadataProfile('json-meta', 'JSON metadata-only agent (no copyable transcript)'),
]);

export { parseWithFieldMap, jsonlMessageProfile, jsonMetadataProfile, readJsonl, clip };

/* ------------------------------------------------------------------ */
/* 声明式描述符(manifest 里只能放 JSON,不能放函数)                     */
/* ------------------------------------------------------------------ */

// 把 manifest.rescue.profiles 里的**纯数据**描述转成可执行描述符。
// 支持两种声明:
//   { id, kind: 'jsonl-message', roots?, filePattern?, fieldMap? }   记录型
//   { id, kind: 'json-metadata',  roots?, metaFile?, fieldMap? }     元数据型
// 需要更复杂逻辑时,调用方(嵌入 relay 的宿主)可用 _profiles 注入真函数。
// 声明式 spec 可选的适配器元数据(纯 JSON):version / entrypoint / capabilities。
// 能力值在 withProfileDefaults 里统一合并缺省;非布尔值按「未声明」处理,保持旧 spec 宽容。
const specMeta = (spec) => {
  const meta = {};
  if (typeof spec.version === 'string' && spec.version) meta.version = spec.version;
  if (typeof spec.entrypoint === 'string' && spec.entrypoint) meta.entrypoint = spec.entrypoint;
  if (spec.capabilities && typeof spec.capabilities === 'object' && !Array.isArray(spec.capabilities)) {
    meta.capabilities = spec.capabilities;
  }
  return meta;
};

export const profileFromSpec = (spec) => {
  if (!spec || typeof spec !== 'object' || !spec.id) return null;
  const roots = Array.isArray(spec.roots) ? spec.roots : (typeof spec.roots === 'string' ? [spec.roots] : []);
  const kind = String(spec.kind || '');
  if (kind === 'jsonl-message' || (!kind && spec.filePattern)) {
    let pattern;
    if (spec.filePattern) {
      // 审计 P-1:manifest 里的正则笔误必须在注册期变成可定位的错误,
      // 而不是让 SyntaxError 逃到所有 action(连带 scan 报「engine 模块加载失败」)。
      try { pattern = new RegExp(spec.filePattern); }
      catch (e) { throw new Error(`profile ${spec.id} 的 filePattern 不是合法正则:${e?.message || e}`); }
    }
    const base = jsonlMessageProfile(spec.id, spec.title || spec.id, { roots, agentFilePattern: pattern });
    const map = spec.fieldMap || {};
    return { ...base, ...specMeta(spec), parse: (text) => parseWithFieldMap(text, map) };
  }
  if (kind === 'json-metadata' || (!kind && spec.metaFile)) {
    return {
      ...jsonMetadataProfile(spec.id, spec.title || spec.id, {
        roots, metaFile: spec.metaFile || 'metadata.json', fieldMap: spec.fieldMap || {},
      }),
      ...specMeta(spec),
    };
  }
  if (kind === 'sqlite-conversation') {
    // 懒加载:没有配置 SQLite 来源的项目不需要为它付出 import/可用性检查成本。
    // 这里用同步 createRequire 不合适(ESM),改为动态 import 在 resolveAllProfiles 里完成。
    return { ...spec, __lazySqlite: true };
  }
  // 未知 kind:保留为不可发现的占位,但明确标注(不静默当成可用)
  return {
    id: spec.id, title: spec.title || spec.id, roots: () => roots,
    transcriptless: true, discover: async () => [], parse: () => null,
    ...specMeta(spec),
    _unsupportedKind: kind || '(missing)',
  };
};

// 合并:内置 + 声明式(manifest)+ 函数式(宿主注入)。
// 异步是为了懒加载可选的 SQLite 描述符;未配置该 kind 的项目不会 import 它。
export const resolveAllProfiles = async ({ builtin = BUILTIN_PROFILES, specs = [], fns = [] } = {}) => {
  const list = [...builtin];
  const errors = [];
  const upsert = (p) => {
    if (!p || !p.id) return;
    const i = list.findIndex((x) => x.id === p.id);
    if (i >= 0) list[i] = { ...list[i], ...p }; else list.push(p);
  };
  for (const spec of Array.isArray(specs) ? specs : []) {
    try {
      const p = profileFromSpec(spec);
      if (p && p.__lazySqlite) {
        const mod = await import('./rescue-sqlite-profile.mjs');
        // sqlite 工厂只负责执行逻辑;spec 声明的适配器元数据(version/entrypoint/capabilities)在这里补回。
        upsert({ ...mod.sqliteConversationProfile(spec), ...specMeta(spec) });
      } else {
        upsert(p);
      }
    } catch (e) {
      // 审计 P-1:单条畸形描述符只跳过自己并记录诊断,不影响其余描述符与只读动作。
      errors.push({ id: String((spec && spec.id) || ''), error: e?.message || String(e) });
    }
  }
  for (const fn of Array.isArray(fns) ? fns : []) upsert(fn);
  // 注册即补能力缺省:旧 profile 行为不变,新字段只是显式化。
  const resolved = list.map(withProfileDefaults);
  Object.defineProperty(resolved, 'errors', { value: errors, enumerable: false, configurable: true });
  return resolved;
};

/* ------------------------------------------------------------------ */
/* 旧接力单兼容(T058 之前用 state.harness 记来源)                        */
/* ------------------------------------------------------------------ */

// T058 之前的 state.harness 真实取值(按 T048 实现 d33d7b2 逐行核对):
//   'zcode'  → 一层目录一份 metadata.json,无可复制对话 → 元数据型   【真实写入过】
//   'claude' → 一行一条 JSON 的 transcript 文件       → 记录型     【真实写入过】
//   'explicit' 只在读取分支里被比较过(state.harness === 'explicit'),**从无赋值点**:
//   T048 的显式 source 会按文件形态落成 'zcode' 或 'claude'。这里保留该键只为兼容
//   可能存在的第三方/历史变体,不宣称它是官方持久化值。
// 放在描述符层而不是核心:核心不认识任何具体来源名,只问「这个旧值对应哪个描述符」。
const LEGACY_HARNESS_ALIASES = Object.freeze({
  zcode: 'json-meta',
  claude: 'jsonl-agent',
  explicit: 'jsonl-agent', // 从未被本引擎写入;兼容未知变体
});

// 把旧 harness 值映射到内置描述符 id;非旧值返回 ''(调用方据此判定「未注册」并显式报错)。
export const legacyProfileFor = (value) => {
  const key = String(value || '').toLowerCase();
  return LEGACY_HARNESS_ALIASES[key] || '';
};
