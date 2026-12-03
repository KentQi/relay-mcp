// relay-mcp — 接手适配器(receiver)契约。
//
// 设计铁律(与 rescue-profiles.mjs 对称):
//   **核心与注册表不认识任何具体 harness**。接手方的启动方式、版本约束、原生恢复能力
//   全部收敛为一份 receiver 描述;新增一个 harness = 新增描述符/函数注入,不改核心。
//
// ReceiverProfile 形状:
//   {
//     id:      string            唯一名
//     title:   string            人类可读名(仅用于输出,不参与逻辑)
//     harness: string            接手 harness 标识(卡片 receiver.harness)
//     versions: string[]         该适配器支持的版本(空数组/非字符串即非法)
//     capabilities: {validateCard:boolean, buildInvocation:boolean, nativeResume:boolean, idempotentReplay?:boolean}
//     idempotentActions?: string[]  该适配器能安全重放的动作 id(卡片 actions[].outcome=unknown 时据此放行)
//     validateCard?(card) => {ok:boolean, errors:string[]} | boolean
//     buildInvocation?(card, ctx) => {argv:string[], cwd:string, env:object, mode:'fresh'|'native', nativeResumeRef?}
//                                   (允许返回 Promise)
//   }
//
// 声明式 spec(纯 JSON,可放 manifest)支持:
//   { id, kind?:'declarative', title?, harness?, versions,
//     capabilities?, command?, args?, env?, cwd? }
//   command/args/env/cwd 中的 {{cardPath}} / {{executionRoot}} / {{cardId}} / {{task}} /
//   {{dispatchId}} / {{model}} / {{accountAlias}} / {{snapshotRef}} 在调用时替换;
//   未知占位符在注册期即拒绝,不会静默传空。
//   声明式 receiver 只支持 fresh;原生恢复必须用函数注入的 receiver 实现。
//
// 启动安全(全部 fail-closed):
//   - argv 不得内联完整 prompt,必须引用卡片路径或 RELAY_RESCUE_CARD;
//   - cwd 缺省取 card.workspace.executionRoot;
//   - env 强制带 RELAY_RESCUE_CARD / RELAY_RESCUE_SNAPSHOT_REF / RELAY_RESCUE_DISPATCH_ID /
//     RELAY_RESCUE_TASK / RELAY_RESCUE_MODEL / RELAY_RESCUE_ACCOUNT_ALIAS,receiver 不能覆盖;
//   - receiverVersion 不在 versions 内 → 明确拒绝(不做版本猜测);
//   - 能力未声明/为 false 时调用 → 明确诊断,不静默降级;
//   - spec/注入描述非法 → 注册期抛 RescueReceiverError,消息点名 id 与字段。
import { validateRescueCard } from './rescue-card.mjs';

export class RescueReceiverError extends Error {
  constructor(message, { code = 'RECEIVER_CONTRACT' } = {}) {
    super(message);
    this.name = 'RescueReceiverError';
    this.code = code;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = (v) => typeof v === 'string' && v.trim() !== '';
const boolOr = (v, fallback) => (typeof v === 'boolean' ? v : fallback);

export const RECEIVER_SPEC_KINDS = Object.freeze(['declarative']);

// 内置注册表为空:不为任何产品硬编码适配器。receiver 只能来自项目 manifest 的声明式 spec,
// 或宿主/测试显式注入的函数式 receiver —— 新增 harness 不需要改本文件。
export const BUILTIN_RECEIVERS = Object.freeze([]);

// buildReceiverInvocation 的 env 必带键(顺序即契约顺序)。
export const RESCUE_INVOCATION_ENV_KEYS = Object.freeze([
  'RELAY_RESCUE_CARD',
  'RELAY_RESCUE_SNAPSHOT_REF',
  'RELAY_RESCUE_DISPATCH_ID',
  'RELAY_RESCUE_TASK',
  'RELAY_RESCUE_MODEL',
  'RELAY_RESCUE_ACCOUNT_ALIAS',
]);

/* ---------------------------- 注册与规范化 ---------------------------- */

const normalizeVersions = (versions, id) => {
  if (!Array.isArray(versions) || versions.length === 0 || versions.some((v) => !nonEmptyStr(v))) {
    throw new RescueReceiverError(`receiver ${id || '(缺少 id)'} 非法:versions 必须是非空字符串数组`);
  }
  return versions.map((v) => String(v));
};

// 可选:适配器声明「这些动作 id 可以安全重放」。非数组/空串一律拒绝,不静默忽略。
const normalizeIdempotentActions = (actions, id) => {
  if (actions === undefined || actions === null) return undefined;
  if (!Array.isArray(actions) || actions.some((a) => !nonEmptyStr(a))) {
    throw new RescueReceiverError(`receiver ${id} 非法:idempotentActions 必须是非空字符串数组`);
  }
  return actions.map(String);
};

// 规范化任意 receiver 描述(函数注入或声明式构造的结果),并校验能力声明与实现一致。
const normalizeReceiverProfile = (receiver) => {
  if (!isObj(receiver)) throw new RescueReceiverError('receiver 描述非法:必须是对象');
  const id = nonEmptyStr(receiver.id) ? receiver.id : '';
  if (!id) throw new RescueReceiverError('receiver 描述非法:缺少非空字符串 id');
  const versions = normalizeVersions(receiver.versions, id);
  const idempotentActions = normalizeIdempotentActions(receiver.idempotentActions, id);
  const declared = isObj(receiver.capabilities) ? receiver.capabilities : {};
  const capabilities = {
    validateCard: boolOr(declared.validateCard, typeof receiver.validateCard === 'function'),
    buildInvocation: boolOr(declared.buildInvocation, typeof receiver.buildInvocation === 'function'),
    nativeResume: boolOr(declared.nativeResume, false),
    idempotentReplay: boolOr(declared.idempotentReplay, false),
  };
  if (capabilities.validateCard && typeof receiver.validateCard !== 'function') {
    throw new RescueReceiverError(`receiver ${id} 声明 capabilities.validateCard=true 但未实现 validateCard`);
  }
  if (capabilities.buildInvocation && typeof receiver.buildInvocation !== 'function') {
    throw new RescueReceiverError(`receiver ${id} 声明 capabilities.buildInvocation=true 但未实现 buildInvocation`);
  }
  return {
    ...receiver,
    ...(idempotentActions ? { idempotentActions } : {}),
    id,
    title: nonEmptyStr(receiver.title) ? receiver.title : id,
    harness: nonEmptyStr(receiver.harness) ? receiver.harness : id,
    versions,
    capabilities,
  };
};

/* ---------------------------- 声明式 spec 与模板 ---------------------------- */

// 模板占位符:值只从卡片与调用上下文派生,spec 不能借占位符读任意环境。
const PLACEHOLDERS = Object.freeze({
  cardPath: (card, ctx) => String(ctx.cardPath ?? ''),
  executionRoot: (card) => String(card?.workspace?.executionRoot ?? ''),
  cardId: (card) => String(card?.id ?? ''),
  task: (card) => String(card?.task?.id ?? ''),
  dispatchId: (card, ctx) => String(ctx.dispatchId ?? card?.provenance?.dispatchId ?? ''),
  model: (card, ctx) => String(ctx.model ?? card?.receiver?.model ?? ''),
  // 空串按「未提供」处理(审计 I-1):调用方把未传的 account 规范成 '',而 ?? 只拦
  // null/undefined;不显式判空会屏蔽卡片上已记录的账户别名。
  accountAlias: (card, ctx) => String(
    (typeof ctx.accountAlias === 'string' && ctx.accountAlias) ? ctx.accountAlias : (card?.receiver?.accountAlias ?? ''),
  ),
  snapshotRef: (card) => String(card?.evidence?.snapshot?.ref ?? ''),
});

export const RECEIVER_TEMPLATE_PLACEHOLDERS = Object.freeze(Object.keys(PLACEHOLDERS));

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

const assertKnownPlaceholders = (id, text, where) => {
  if (typeof text !== 'string') return;
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    if (!Object.prototype.hasOwnProperty.call(PLACEHOLDERS, m[1])) {
      const available = RECEIVER_TEMPLATE_PLACEHOLDERS.map((x) => `{{${x}}}`).join(' ');
      throw new RescueReceiverError(
        `receiver ${id} 的 ${where} 含未知占位符 {{${m[1]}}};可用:${available}`,
      );
    }
  }
  // 已知占位符之外残留的 {{ / }} 是拼写错误(如 `{{cardPath` 或 `cardPath}}`)。
  // 旧实现只匹配完整占位符,残缺花括号会原样进入 argv;这里在注册期 fail-closed。
  const stripped = String(text).replace(PLACEHOLDER_RE, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    const available = RECEIVER_TEMPLATE_PLACEHOLDERS.map((x) => `{{${x}}}`).join(' ');
    throw new RescueReceiverError(
      `receiver ${id} 的 ${where} 含无法解析的花括号(仅支持完整占位符);可用:${available}`,
    );
  }
};

const renderTemplate = (text, card, ctx) => String(text).replace(PLACEHOLDER_RE, (m, name) => PLACEHOLDERS[name](card, ctx));

// 把纯 JSON spec 转成可执行 receiver。能力缺省:
//   validateCard=true(通用 Card v2 校验),buildInvocation=Boolean(command),nativeResume=false。
export const receiverFromSpec = (spec) => {
  if (!isObj(spec)) throw new RescueReceiverError('receiver spec 非法:必须是对象');
  const id = nonEmptyStr(spec.id) ? spec.id : '';
  if (!id) throw new RescueReceiverError('receiver spec 非法:缺少非空字符串 id');
  const kind = spec.kind === undefined || spec.kind === null || spec.kind === '' ? 'declarative' : spec.kind;
  if (!RECEIVER_SPEC_KINDS.includes(kind)) {
    throw new RescueReceiverError(
      `receiver spec ${id} 的 kind "${String(kind)}" 不受支持;支持的 kind:${RECEIVER_SPEC_KINDS.join(', ')}`,
    );
  }
  const versions = normalizeVersions(spec.versions, id);
  const idempotentActions = normalizeIdempotentActions(spec.idempotentActions, id);
  const declared = isObj(spec.capabilities) ? spec.capabilities : {};
  const hasCommand = nonEmptyStr(spec.command);
  const capabilities = {
    validateCard: boolOr(declared.validateCard, true),
    buildInvocation: boolOr(declared.buildInvocation, hasCommand),
    nativeResume: boolOr(declared.nativeResume, false),
    idempotentReplay: boolOr(declared.idempotentReplay, false),
  };
  if (capabilities.buildInvocation && !hasCommand) {
    throw new RescueReceiverError(`receiver ${id} 声明 capabilities.buildInvocation=true 但缺少 command 模板`);
  }
  if (capabilities.nativeResume) {
    throw new RescueReceiverError(`receiver ${id} 是声明式 spec,不支持 nativeResume;原生恢复请用函数注入的 receiver`);
  }
  if (spec.args !== undefined && (!Array.isArray(spec.args) || spec.args.some((a) => typeof a !== 'string'))) {
    throw new RescueReceiverError(`receiver ${id} 非法:args 必须是字符串数组`);
  }
  if (spec.env !== undefined && (!isObj(spec.env) || Object.values(spec.env).some((v) => typeof v !== 'string'))) {
    throw new RescueReceiverError(`receiver ${id} 非法:env 必须是字符串映射`);
  }
  if (spec.cwd !== undefined && typeof spec.cwd !== 'string') {
    throw new RescueReceiverError(`receiver ${id} 非法:cwd 必须是字符串`);
  }
  // 占位符在注册期校验:拼错不会在启动期静默变成空串。
  assertKnownPlaceholders(id, spec.command, 'command');
  for (const [i, a] of (spec.args || []).entries()) assertKnownPlaceholders(id, a, `args[${i}]`);
  assertKnownPlaceholders(id, spec.cwd, 'cwd');
  for (const [k, v] of Object.entries(spec.env || {})) assertKnownPlaceholders(id, v, `env.${k}`);

  const profile = {
    id,
    title: nonEmptyStr(spec.title) ? spec.title : id,
    harness: nonEmptyStr(spec.harness) ? spec.harness : id,
    versions,
    capabilities,
    ...(idempotentActions ? { idempotentActions } : {}),
  };
  if (capabilities.validateCard) {
    profile.validateCard = (card) => validateRescueCard(card);
  }
  if (capabilities.buildInvocation) {
    profile.buildInvocation = (card, ctx = {}) => {
      const renderArg = (text, where) => {
        const out = renderTemplate(text, card, ctx);
        // 替换后仍有 {{/}}:模板残缺或来源值自带花括号。argv 里静默保留字面量会误导接手方,
        // 因此无论哪种来源都 fail-closed。
        if (out.includes('{{') || out.includes('}}')) {
          throw new RescueReceiverError(
            `receiver ${id} 的 ${where} 替换后仍含 {{ 或 }}(模板残缺或卡片值含花括号),拒绝生成 argv`,
          );
        }
        return out;
      };
      const argv = [renderArg(spec.command, 'command')];
      for (const [i, a] of (spec.args || []).entries()) argv.push(renderArg(a, `args[${i}]`));
      const env = {};
      for (const [k, v] of Object.entries(spec.env || {})) env[k] = renderArg(v, `env.${k}`);
      return {
        argv,
        cwd: typeof spec.cwd === 'string' && spec.cwd ? renderArg(spec.cwd, 'cwd') : '',
        env,
        mode: 'fresh',
      };
    };
  }
  return normalizeReceiverProfile(profile);
};

// 注册表:内置(默认为空)+ 声明式 spec + 函数式注入;同 id 后者覆盖前者(与 resolveAllProfiles 同语义)。
// 逐条隔离(审计 I-3):单条畸形声明只记入 errors,不再让整张注册表抛错——否则一条拼错的
// manifest 条目会让所有 takeover(含不需要 receiver 的手动交接)在读卡之前全部失败。
// 调用方按 id 取用;找不到目标时查 errors,把该条目的真实诊断回给用户。
export const resolveReceiverProfiles = async ({ builtin = BUILTIN_RECEIVERS, specs = [], fns = [] } = {}) => {
  const list = [];
  const errors = [];
  const upsert = (p) => {
    if (!p || !p.id) return;
    const i = list.findIndex((x) => x.id === p.id);
    if (i >= 0) list[i] = normalizeReceiverProfile({ ...list[i], ...p }); else list.push(p);
  };
  const add = (item, build) => {
    try { upsert(build(item)); }
    catch (e) {
      errors.push({ id: String((item && item.id) || ''), error: e?.message || String(e) });
    }
  };
  for (const b of Array.isArray(builtin) ? builtin : []) add(b, normalizeReceiverProfile);
  for (const spec of Array.isArray(specs) ? specs : []) add(spec, receiverFromSpec);
  for (const fn of Array.isArray(fns) ? fns : []) add(fn, normalizeReceiverProfile);
  Object.defineProperty(list, 'errors', { value: errors, enumerable: false, configurable: true });
  return list;
};

/* ---------------------------- 卡片校验 ---------------------------- */

// 通过 receiver 校验卡片:能力缺失/实现缺失/抛错都变成可定位的 {ok:false, errors}。
// 异步(审计 E1):适配器的 validateCard 可能是 async,必须等待其结果后再判断形状,
// 否则 Promise 会被当成非法返回值;异步抛错也会被这里捕获而不是成为 unhandled rejection。
export const validateCardWithReceiver = async (receiver, card) => {
  if (!isObj(receiver) || !nonEmptyStr(receiver.id)) {
    return { ok: false, errors: ['validateCardWithReceiver 需要 receiver 描述'] };
  }
  const capabilities = isObj(receiver.capabilities) ? receiver.capabilities : {};
  if (capabilities.validateCard !== true || typeof receiver.validateCard !== 'function') {
    return { ok: false, errors: [`receiver ${receiver.id} cannot validate cards(capabilities.validateCard=false)`] };
  }
  let result;
  try {
    result = await receiver.validateCard(card);
  } catch (e) {
    return { ok: false, errors: [`receiver ${receiver.id} 校验卡片失败:${e?.message || e}`] };
  }
  if (result === true) return { ok: true, errors: [] };
  if (result === false) return { ok: false, errors: [`receiver ${receiver.id} 拒绝卡片`] };
  if (!isObj(result) || typeof result.ok !== 'boolean') {
    return { ok: false, errors: [`receiver ${receiver.id} 的 validateCard 返回非法(应为 {ok,errors} 或布尔值)`] };
  }
  const errors = Array.isArray(result.errors) ? result.errors.map(String) : [];
  if (result.ok && errors.length === 0) return { ok: true, errors: [] };
  return { ok: false, errors: errors.length ? errors : [`receiver ${receiver.id} 拒绝卡片`] };
};

/* ---------------------------- 启动调用 ---------------------------- */

// 生成接手调用。ctx 可平铺传入(Task 5 的 {mode,model,accountAlias,...})或放 ctx 子对象;
// 关键安全不变量在这里统一强制,receiver 只负责 argv 形态。
export const buildReceiverInvocation = async ({ receiver, card, ctx = {}, ...flat } = {}) => {
  const context = { ...flat, ...(isObj(ctx) ? ctx : {}) };
  if (!isObj(receiver) || !nonEmptyStr(receiver.id)) {
    throw new RescueReceiverError('buildReceiverInvocation 需要 receiver 描述');
  }
  const capabilities = isObj(receiver.capabilities) ? receiver.capabilities : {};
  if (capabilities.buildInvocation !== true || typeof receiver.buildInvocation !== 'function') {
    throw new RescueReceiverError(`receiver ${receiver.id} cannot build invocations(capabilities.buildInvocation=false)`);
  }
  const requestedMode = context.mode === undefined || context.mode === null ? '' : String(context.mode);
  if (requestedMode && requestedMode !== 'fresh' && requestedMode !== 'native') {
    throw new RescueReceiverError(`receiver ${receiver.id} 请求的 mode "${requestedMode}" 非法:必须是 fresh|native`);
  }
  // native 恢复是精确能力:未声明就拒绝,并明确建议 fresh,不静默降级。
  if (requestedMode === 'native' && capabilities.nativeResume !== true) {
    throw new RescueReceiverError(
      `receiver ${receiver.id} 不支持 native 恢复(capabilities.nativeResume=false);建议改用 mode:"fresh"`,
    );
  }
  // native 恢复必须锁定可验证版本:显式 receiverVersion 优先,其次卡片记录的 receiver.version。
  // 没有版本锁就不能 native(设计:必须锁定版本并验证入口,否则降级 fresh)。
  const explicitVersion = context.receiverVersion;
  const cardVersion = card && card.receiver && typeof card.receiver.version === 'string'
    ? card.receiver.version.trim()
    : '';
  const lockVersion = (explicitVersion !== undefined && explicitVersion !== null && String(explicitVersion).trim() !== '')
    ? String(explicitVersion).trim()
    : cardVersion;
  const versions = Array.isArray(receiver.versions) ? receiver.versions.map(String) : [];
  const rejectVersionMismatch = (version, native) => {
    const adoptFresh = native
      ? ';native 恢复要求精确版本匹配,建议改用 mode:"fresh"(或安装匹配版本的接手方)'
      : '';
    throw new RescueReceiverError(
      `receiver ${receiver.id} 版本不匹配:请求 "${version}",支持 [${versions.join(', ')}]${adoptFresh}`,
    );
  };
  const rejectMissingNativeLock = (returnedByAdapter = false) => {
    const prefix = returnedByAdapter ? '返回 mode="native" 但' : '的 native 恢复';
    throw new RescueReceiverError(
      `receiver ${receiver.id} ${prefix}要求可验证的版本锁`
      + '(receiverVersion 或 card.receiver.version);当前没有版本锁;'
      + '建议改用 mode:"fresh"(或补全版本后再 native)',
    );
  };
  if (requestedMode === 'native' && !lockVersion) rejectMissingNativeLock();
  if (explicitVersion !== undefined && explicitVersion !== null && String(explicitVersion).trim() !== '') {
    if (!versions.includes(String(explicitVersion).trim())) rejectVersionMismatch(String(explicitVersion).trim(), requestedMode === 'native');
  }
  if (requestedMode === 'native' && lockVersion && !versions.includes(lockVersion)) {
    rejectVersionMismatch(lockVersion, true);
  }
  const cardPath = typeof context.cardPath === 'string' ? context.cardPath : '';
  if (!cardPath) throw new RescueReceiverError('buildReceiverInvocation 缺少 ctx.cardPath(接力单落盘路径)');

  let raw;
  try {
    raw = await receiver.buildInvocation(card, context);
  } catch (e) {
    if (e instanceof RescueReceiverError) throw e;
    throw new RescueReceiverError(`receiver ${receiver.id} 构建调用失败:${e?.message || e}`);
  }
  if (!isObj(raw)) throw new RescueReceiverError(`receiver ${receiver.id} 返回的调用描述非法:必须是对象`);
  const argv = raw.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
    throw new RescueReceiverError(`receiver ${receiver.id} 返回的调用描述非法:argv 必须是非空字符串数组`);
  }
  // 占位符替换后不得残留字面量 {{/}}:否则 argv 会带着模板语法启动,接手方看到的是假值。
  if (argv.some((a) => a.includes('{{') || a.includes('}}'))) {
    throw new RescueReceiverError(`receiver ${receiver.id} 的 argv 替换后仍含 {{ 或 }}(模板残缺或卡片值含花括号),拒绝启动`);
  }
  const mode = raw.mode === undefined || raw.mode === null ? 'fresh' : raw.mode;
  if (mode !== 'fresh' && mode !== 'native') {
    throw new RescueReceiverError(`receiver ${receiver.id} 返回的调用描述非法:mode 必须是 fresh|native`);
  }
  if (requestedMode && mode !== requestedMode) {
    throw new RescueReceiverError(
      `receiver ${receiver.id} 返回的 mode=${mode},与请求的 mode="${requestedMode}" 不一致;`
      + (requestedMode === 'native' ? '建议改用 mode:"fresh"' : '请改用 mode:"native" 或修正适配器'),
    );
  }
  // 适配器自行选择 native 时也必须能验证版本锁(不能绕过显式请求的检查)。
  if (mode === 'native') {
    if (!lockVersion) rejectMissingNativeLock(true);
    if (!versions.includes(lockVersion)) rejectVersionMismatch(lockVersion, true);
  }
  if (mode === 'native' && !nonEmptyStr(raw.nativeResumeRef)) {
    throw new RescueReceiverError(`receiver ${receiver.id} 声明 native 模式但缺少 nativeResumeRef`);
  }
  // argv 不得内联完整 prompt:prompt 只能经卡片路径/RELAY_RESCUE_CARD 传给接手方。
  const prompt = typeof context.prompt === 'string' ? context.prompt : '';
  if (prompt && argv.some((a) => a.includes(prompt))) {
    throw new RescueReceiverError(`receiver ${receiver.id} 的 argv 内联了完整 prompt;必须传卡片路径或 RELAY_RESCUE_CARD`);
  }
  const referencesCard = argv.some((a) => a.includes(cardPath)) || argv.some((a) => a.includes('RELAY_RESCUE_CARD'));
  if (!referencesCard) {
    throw new RescueReceiverError(`receiver ${receiver.id} 的 argv 未引用卡片路径或 RELAY_RESCUE_CARD`);
  }
  const cwd = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : String(card?.workspace?.executionRoot ?? '');
  if (!cwd) {
    throw new RescueReceiverError(`receiver ${receiver.id} 返回的调用描述非法:缺少 cwd 且 card.workspace.executionRoot 为空`);
  }
  // 六个必带键由卡片/ctx 权威派生,receiver 自定义 env 不能覆盖它们。
  const env = {};
  if (isObj(raw.env)) {
    for (const [k, v] of Object.entries(raw.env)) env[k] = String(v);
  }
  env.RELAY_RESCUE_CARD = cardPath;
  env.RELAY_RESCUE_SNAPSHOT_REF = String(card?.evidence?.snapshot?.ref ?? '');
  env.RELAY_RESCUE_DISPATCH_ID = String(context.dispatchId ?? card?.provenance?.dispatchId ?? '');
  env.RELAY_RESCUE_TASK = String(card?.task?.id ?? '');
  env.RELAY_RESCUE_MODEL = String(context.model ?? card?.receiver?.model ?? '');
  // 同 PLACEHOLDERS.accountAlias:空串视为未提供,回退到卡片已记录的别名(审计 I-1)。
  env.RELAY_RESCUE_ACCOUNT_ALIAS = String(
    (typeof context.accountAlias === 'string' && context.accountAlias) ? context.accountAlias : (card?.receiver?.accountAlias ?? ''),
  );

  const invocation = { argv: argv.slice(), cwd, env, mode };
  if (mode === 'native') invocation.nativeResumeRef = raw.nativeResumeRef;
  return invocation;
};
