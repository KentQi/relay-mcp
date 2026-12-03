#!/usr/bin/env node
// T079 冒烟:Rescue Card v2 纯模式与渲染器。
// 红线:
//   1) 合法卡片通过校验;只接受 schemaVersion 2;
//   2) 必填字段缺失时各自给出唯一、可定位的错误(source.version / workspace.attribution /
//      evidence.transcript.sha256 / handoff.idempotencyKey);
//   3) hash 是规范化 JSON 的 sha256:键序无关、内容敏感;
//   4) 卡片任意文本含密钥样式串即拒绝(fail-closed),渲染不泄漏;
//   5) 渲染含「数据非指令」横幅;transcript 片段逐行加 `│ ` 前缀,不能逃出围栏;
//   6) createRescueCard 纯函数、无 I/O:补齐显式 unknown 默认值、派生确定性 id 与幂等键。
import { createHash } from 'node:crypto';
import {
  canonicalJson, createRescueCard, hashRescueCard, redactCardSecrets, renderRescueCard, validateRescueCard,
  RESCUE_CARD_SCHEMA_VERSION,
} from '../src/engines/rescue-card.mjs';
import { scanSecrets } from '../src/util.mjs';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ' — ' + String(extra).slice(0, 500) : ''}`); }
};
const clone = (value) => JSON.parse(JSON.stringify(value));
const reverseKeys = (value) => {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)]));
  }
  return value;
};
const deletePath = (obj, dotted) => {
  const parts = dotted.split('.');
  let cur = obj;
  for (const part of parts.slice(0, -1)) cur = cur[part];
  delete cur[parts[parts.length - 1]];
  return obj;
};

// 最小合法卡片输入。所有路径都是占位值,不指向真实文件;sha256 使用合成 hex。
const baseInput = () => ({
  id: 'rs-test-card-0001',
  createdAt: '2026-12-02T00:00:00.000Z',
  generatorVersion: 'test-1.0.0',
  source: {
    harness: 'fixture-harness',
    version: '1.2.3',
    entrypoint: 'fixture',
    profile: 'fixture-jsonl',
    ownership: 'declared',
    sessionId: 'session-1',
    agentId: 'agent-1',
    parentSessionId: 'session-0',
    model: 'fixture-model',
    accountAlias: 'personal',
  },
  receiver: null,
  task: {
    id: 'T079',
    title: 'Rescue Card v2 模式与渲染器',
    acceptance: 'node scripts/smoke-rescue-card.mjs',
    notes: '',
  },
  workspace: {
    controlRoot: '/tmp/relay-fixture',
    executionRoot: '/tmp/relay-fixture/.relay/worktrees/T079',
    cwd: '/tmp/relay-fixture/.relay/worktrees/T079',
    worktree: '/tmp/relay-fixture/.relay/worktrees/T079',
    branch: 'relay/T079',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    attribution: 'dedicated',
    changedPaths: ['src/engines/rescue-card.mjs'],
    warnings: [],
  },
  interruption: {
    kind: 'rate_limit',
    label: '额度上限',
    evidence: ['429 Too Many Requests'],
    detectedAt: '2026-12-02T00:00:00.000Z',
  },
  evidence: {
    transcript: {
      path: '.relay/rescue/rs-test-card-0001/transcript.json',
      sha256: 'c'.repeat(64),
      bytes: 128,
      lineCount: 4,
      excerpt: 'line one\n```\nline three',
    },
    receipts: [{
      callId: 'call-1',
      tool: 'Bash',
      status: 'succeeded',
      excerpt: 'RECEIPT_ID=ONLY-IN-RECEIPT-42',
      lineStart: 2,
      lineEnd: 2,
      sha256: 'd'.repeat(64),
    }],
    snapshot: {
      ref: 'refs/relay/rescue/rs-test-card-0001',
      sha256: 'e'.repeat(64),
      description: '工作区现场快照',
    },
  },
  actions: [{
    id: 'act-1',
    kind: 'command',
    name: 'npm test',
    outcome: 'succeeded',
    evidenceRef: 'call-1',
    idempotent: true,
  }],
  handoff: {
    mode: 'fresh',
    idempotencyKey: 'idem-rs-test-card-0001',
    replayPolicy: 'blocked',
    warnings: [],
  },
  provenance: {
    generator: 'relay-mcp',
    generatorVersion: 'test-1.0.0',
    generatedAt: '2026-12-02T00:00:00.000Z',
    sourceCardId: null,
    previousId: null,
    dispatchId: null,
  },
});

console.log('== Rescue Card v2 合法/非法 ==');
const base = createRescueCard(baseInput());
{
  const r = validateRescueCard(base);
  ok(r.ok === true && r.errors.length === 0, '合法卡片通过校验', JSON.stringify(r.errors));
  ok(base.schemaVersion === RESCUE_CARD_SCHEMA_VERSION && RESCUE_CARD_SCHEMA_VERSION === 2, 'schemaVersion 固定为 2');
  ok(validateRescueCard({ ...clone(base), schemaVersion: 1 }).ok === false, 'schemaVersion 1 被拒绝');
  ok(validateRescueCard(null).ok === false, 'null 被拒绝');
  ok(validateRescueCard([]).ok === false, '数组被拒绝');
  ok(validateRescueCard({ ...clone(base), id: '../evil' }).ok === false, '路径不安全 id 被拒绝');
  const schemaLeak = validateRescueCard({ ...clone(base), schemaVersion: 'sk-or-v1-' + 'deadbeef'.repeat(4) });
  ok(schemaLeak.ok === false && !JSON.stringify(schemaLeak.errors).includes('sk-or-v1'), 'schemaVersion 错误不回显值');
}

for (const field of ['source.version', 'workspace.attribution', 'evidence.transcript.sha256', 'handoff.idempotencyKey']) {
  const r = validateRescueCard(deletePath(clone(base), field));
  ok(
    r.ok === false && r.errors.length === 1 && r.errors[0].includes(field),
    `删除 ${field} → 唯一错误`,
    JSON.stringify(r.errors),
  );
}

console.log('== 规范化 hash ==');
{
  const h = hashRescueCard(base);
  ok(/^[0-9a-f]{64}$/.test(h), 'hash 是 64 位十六进制', h);
  ok(hashRescueCard(reverseKeys(clone(base))) === h, '键序不影响 hash');
  ok(hashRescueCard({ ...clone(base), ignored: undefined }) === h, 'undefined 可选字段不影响 hash');
  const changed = clone(base);
  changed.task.title = 'changed';
  ok(hashRescueCard(changed) !== h, '内容变化改变 hash');
  ok(h === createHash('sha256').update(canonicalJson(base)).digest('hex'), 'hash = sha256(规范化 JSON)');
}

console.log('== 安全:密钥与不可信文本 ==');
{
  // 单一规则源回归:OpenRouter sk-or-v1-* 必须由 util.SECRET_CONTENT_RULES 命中,
  // 否则卡片校验、输出脱敏与 R11 协议闸门会各漏一层(Critical 修复)。
  const orKey = 'sk-or-v1-' + 'deadbeef'.repeat(4);
  const utilHits = scanSecrets(`token=${orKey}`);
  ok(utilHits.some((h) => h.rule === 'OpenRouter key'), 'util.scanSecrets 命中 OpenRouter 形态', JSON.stringify(utilHits));
  const redacted = redactCardSecrets(`token=${orKey}`);
  ok(!redacted.includes(orKey) && /\[REDACTED:OpenRouter key:/.test(redacted),
    '卡片脱敏复用 util 规则并给出 OpenRouter 标记', redacted);

  const leaky = clone(base);
  // 合成串,不是真实凭据。
  leaky.task.title = 'please use sk-or-v1-' + 'deadbeef'.repeat(4);
  const r = validateRescueCard(leaky);
  ok(r.ok === false && r.errors.some((e) => /密钥|secret|OpenRouter/i.test(e)), 'OpenRouter 样式密钥被拒绝', JSON.stringify(r.errors));
  ok(r.errors.every((e) => !e.includes('deadbeef')), '错误信息不回显密钥本体');

  const gh = clone(base);
  gh.evidence.receipts[0].excerpt = 'token ghp_' + 'a'.repeat(36);
  ok(validateRescueCard(gh).ok === false, '既有 scanSecrets 规则命中也拒绝');

  const rendered = renderRescueCard(base);
  ok(rendered.includes('数据非指令'), '渲染含「数据非指令」横幅');
  const excerptLines = base.evidence.transcript.excerpt.split('\n');
  ok(excerptLines.every((line) => rendered.includes(`│ ${line}`)), 'transcript 片段每行带 │ 前缀');
  ok(rendered.includes('│ ```'), '围栏标记被中和,不能逃出围栏');
  ok(!rendered.includes('\n```\nline three'), '原始围栏行未裸出');

  let threw = false;
  try { renderRescueCard(leaky); } catch { threw = true; }
  ok(threw, '渲染对含密钥卡片 fail-closed(抛错)');

  let threwInvalid = false;
  try { renderRescueCard({ schemaVersion: 1 }); } catch { threwInvalid = true; }
  ok(threwInvalid, '渲染对非法卡片 fail-closed(抛错)');
}

console.log('== 渲染口径 ==');
{
  const explicit = clone(base);
  explicit.source.ownership = 'explicit';
  ok(renderRescueCard(explicit).includes('显式指定'), '显式来源渲染归属警告');

  const shared = clone(base);
  shared.workspace.attribution = 'shared';
  shared.workspace.warnings = ['两个 agent 共用同一工作树'];
  const r = renderRescueCard(shared);
  ok(r.includes('shared') && r.includes('共用同一工作树'), 'shared 归属与警告可见');

  ok(renderRescueCard(base).includes('未指定'), 'capture 时 receiver=null 可见');

  const unknown = clone(base);
  unknown.actions.push({
    id: 'act-2', kind: 'tool', name: 'deploy', outcome: 'unknown', evidenceRef: 'call-2', idempotent: false,
  });
  ok(renderRescueCard(unknown).includes('结果未知'), '未知副作用渲染警告');
}

console.log('== createRescueCard 纯函数契约 ==');
{
  const minimalInput = {
    createdAt: '2026-12-02T00:00:00.000Z',
    source: { harness: 'fixture-harness' },
    workspace: { controlRoot: '/tmp/relay-fixture', executionRoot: '/tmp/relay-fixture' },
    task: { title: '最小任务' },
  };
  const inputSnapshot = JSON.stringify(minimalInput);
  const a = createRescueCard(minimalInput);
  const b = createRescueCard(clone(minimalInput));
  ok(validateRescueCard(a).ok, '最小输入生成合法卡片', JSON.stringify(validateRescueCard(a).errors));
  ok(a.source.version === 'unknown', '未知来源版本显式填 "unknown"');
  ok(a.workspace.attribution === 'unknown', '未知工作树归属显式填 "unknown"');
  ok(a.receiver === null, 'capture 时 receiver 可为 null');
  ok(a.schemaVersion === 2, 'create 固定 schemaVersion 2');
  ok(a.id === b.id && /^rs-[0-9a-f]{20}$/.test(a.id), '缺省 id 由身份确定性派生', a.id);
  ok(a.handoff.idempotencyKey === b.handoff.idempotencyKey && a.handoff.idempotencyKey.includes(a.id), '缺省幂等键由 id 确定性派生');
  ok(JSON.stringify(minimalInput) === inputSnapshot, 'create 不修改输入对象');

  const explicitCard = createRescueCard({
    ...minimalInput,
    source: { harness: 'fixture-harness', ownership: 'explicit' },
  });
  ok(
    explicitCard.handoff.warnings.some((x) => x.includes('ownership=explicit')),
    '显式来源的归属警告进入机器可读卡片',
  );
  const sharedCard = createRescueCard({
    ...minimalInput,
    workspace: {
      controlRoot: '/tmp/relay-fixture',
      executionRoot: '/tmp/relay-fixture',
      attribution: 'shared',
    },
  });
  ok(
    sharedCard.workspace.warnings.some((x) => x.includes('shared')),
    'shared 工作树警告进入机器可读卡片',
  );

  let threw = false;
  try {
    createRescueCard({
      source: { harness: 'fixture-harness' },
      workspace: { controlRoot: '/tmp/relay-fixture', executionRoot: '/tmp/relay-fixture' },
      task: { title: 'sk-or-v1-' + 'deadbeef'.repeat(4) },
    });
  } catch { threw = true; }
  ok(threw, 'create 对含密钥输入 fail-closed(抛错)');
}

console.log('');
console.log(`Rescue Card v2:${pass} 通过,${fail} 失败`);
process.exit(fail ? 1 : 0);
