// 审计修复回归(2026-12-03):单元级断言,覆盖 I-1 / I-3 / I-11 / P-1 / E1。
// 端到端行为(派发竞态、快照删除、身份继承)由 smoke-rescue-baseline / idempotency 覆盖。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const { classifyFromSignals } = await import(path.join(root, 'src/engines/rescue.mjs'));
const { resolveAllProfiles } = await import(path.join(root, 'src/engines/rescue-profiles.mjs'));
const {
  resolveReceiverProfiles, validateCardWithReceiver, buildReceiverInvocation,
} = await import(path.join(root, 'src/engines/rescue-receiver.mjs'));

let pass = 0;
let fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass += 1; console.log(`ok ${pass} - ${label}`); }
  else { fail += 1; console.error(`not ok ${pass + fail} - ${label}${detail ? ` | ${detail}` : ''}`); }
};

// --- I-11:分类顺序(未配对工具调用优先于行级损坏) ---
{
  const cls = classifyFromSignals({
    signals: {
      pendingToolUse: new Set(['call-1']),
      parseIssues: ['1/3 行 JSON 无法解析(数据不完整)'],
      lastRecordKind: 'assistant',
      explicitCompletion: false,
    },
    hasTranscript: true,
  });
  ok(cls.kind === 'interrupted', 'I-11:半写尾行 + 未配对工具调用 → interrupted(不是数据损坏)', JSON.stringify(cls));
  const corrupt = classifyFromSignals({
    signals: { pendingToolUse: new Set(), parseIssues: ['1/3 行 JSON 无法解析'], lastRecordKind: 'assistant' },
    hasTranscript: true,
  });
  ok(corrupt.kind === 'error', 'I-11:仅坏行、无悬空调用 → 数据损坏', JSON.stringify(corrupt));
}

// --- P-1:畸形 filePattern 只跳过自己 ---
{
  const list = await resolveAllProfiles({
    builtin: [],
    specs: [
      { id: 'bad-pattern', kind: 'jsonl-message', filePattern: 'agent-([' },
      { id: 'good-meta', kind: 'json-metadata', metaFile: 'metadata.json' },
    ],
  });
  const errors = list.errors || [];
  ok(errors.length === 1 && /bad-pattern/.test(errors[0].error), 'P-1:非法 filePattern 被逐条隔离', JSON.stringify(errors));
  ok(list.some((p) => p.id === 'good-meta') && !list.some((p) => p.id === 'bad-pattern'),
    'P-1:合法描述符仍然注册,非法描述符不出现');
}

// --- I-3:receiver 注册表逐条隔离 ---
{
  const list = await resolveReceiverProfiles({
    specs: [
      { id: 'good', versions: ['1.0'], command: 'echo', args: ['{{cardPath}}'] },
      { id: 'typo', command: 'echo' },
    ],
  });
  ok(list.some((r) => r.id === 'good'), 'I-3:一条坏 spec 不影响合法 receiver');
  ok((list.errors || []).length === 1 && /typo/.test(list.errors[0].error), 'I-3:坏 spec 的诊断保留在 errors', JSON.stringify(list.errors));
}

// --- E1:异步 validateCard 被等待 ---
{
  const asyncRx = {
    id: 'async-validate', harness: 'async-validate', versions: ['1.0'],
    validateCard: async () => ({ ok: true, errors: [] }),
    buildInvocation: async () => ({ argv: ['echo'], cwd: '/tmp', env: {}, mode: 'fresh' }),
  };
  const [rx] = await resolveReceiverProfiles({ fns: [asyncRx] });
  const check = await validateCardWithReceiver(rx, { schemaVersion: 2 });
  ok(check.ok === true, 'E1:async validateCard 返回的 Promise 被正确等待', JSON.stringify(check));
}

// --- I-1:空 accountAlias 回退到卡片记录值 ---
{
  const card = {
    schemaVersion: 2,
    receiver: { harness: 'recv-x', accountAlias: 'acct-a', model: 'agent-a' },
    workspace: { executionRoot: '/tmp' },
    evidence: { snapshot: { ref: '' } },
    task: { id: 'T900' },
    handoff: { idempotencyKey: 'idem-x' },
    provenance: {},
  };
  const [rx] = await resolveReceiverProfiles({
    specs: [{ id: 'recv-x', versions: ['1.0'], command: 'echo', args: ['{{accountAlias}}', '{{cardPath}}'] }],
  });
  const inv = await buildReceiverInvocation({
    receiver: rx,
    card,
    ctx: { cardPath: '/tmp/card.json', accountAlias: '' },
  });
  ok(inv.env.RELAY_RESCUE_ACCOUNT_ALIAS === 'acct-a', 'I-1:未传 account 时 env 回退卡片别名', inv.env.RELAY_RESCUE_ACCOUNT_ALIAS);
  ok(inv.argv.includes('acct-a'), 'I-1:{{accountAlias}} 占位符回退卡片别名', inv.argv.join(' '));
}

console.log(`\n${pass} passed / ${fail} failed`);
if (fail) process.exitCode = 1;
