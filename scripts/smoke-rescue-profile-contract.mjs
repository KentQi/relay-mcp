#!/usr/bin/env node
// T080 冒烟:Source/Receiver 适配器契约 + 第八个合成 harness(fixture-echo)。
//
// 验收面(对应 task-3 brief 的 Step 1–5):
//   1) 第八个 harness 只通过测试注入 `fns` 注册:source 能发现 JSONL、解析 transcript;
//      receiver 能校验卡片并生成 fresh argv。核心与 receiver 注册表不出现任何产品专有名。
//   2) 接入成本:整个 fixture-echo 流程前后 `src/engines/rescue.mjs` 的 sha256 不变,
//      且该文件不含 `fixture-echo`。
//   3) 诊断:receiver 缺少 buildInvocation 能力、版本不匹配、spec 未知/畸形时给出
//      明确、可定位的错误(消息含 receiver id 与请求/支持版本)。
//   4) 旧 profile 行为不变:无新字段的 profile 缺省 capabilities 为
//      {discover:true, export:!transcriptless, liveness:false};discover/parse/legacy 别名照旧。
//   5) buildInvocation argv 不得内联完整 prompt;cwd 缺省 executionRoot;
//      env 至少带 RELAY_RESCUE_CARD / SNAPSHOT_REF / DISPATCH_ID / TASK / MODEL / ACCOUNT_ALIAS。
//
// 用法:node scripts/smoke-rescue-profile-contract.mjs
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_PROFILES,
  jsonlMessageProfile,
  legacyProfileFor,
  parseWithFieldMap,
  profileFromSpec,
  resolveAllProfiles,
} from '../src/engines/rescue-profiles.mjs';
import {
  BUILTIN_RECEIVERS,
  RescueReceiverError,
  buildReceiverInvocation,
  resolveReceiverProfiles,
  validateCardWithReceiver,
} from '../src/engines/rescue-receiver.mjs';
import { createRescueCard, validateRescueCard } from '../src/engines/rescue-card.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESCUE_CORE = path.join(REPO, 'src', 'engines', 'rescue.mjs');
const RECEIVER_MODULE = path.join(REPO, 'src', 'engines', 'rescue-receiver.mjs');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ FAIL ${label}${extra ? ` — ${String(extra).slice(0, 500)}` : ''}`); }
};

// 捕获同步/异步抛错,便于断言诊断文案。
const tryCall = async (fn) => {
  try {
    return { threw: false, value: await fn(), message: '' };
  } catch (e) {
    return { threw: true, value: null, message: String(e?.message || e), error: e };
  }
};

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

// 合成 transcript:user 提示词 → assistant 工具调用(编号只出现在回执)→ 工具结果 → assistant end_turn。
const transcriptRecords = () => [
  {
    type: 'user',
    sessionId: 'fixture-parent',
    cwd: '/tmp/fixture-execution-root',
    gitBranch: 'relay/T080',
    message: { content: [{ type: 'text', text: 'FIXTURE PROMPT: continue the fixture task' }] },
  },
  {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'echo RECEIPT_ID=ONLY-IN-RECEIPT-42' } }],
      stop_reason: 'tool_use',
    },
  },
  {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'RECEIPT_ID=ONLY-IN-RECEIPT-42', is_error: false }] },
  },
  {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'fixture done' }], stop_reason: 'end_turn' },
  },
];

const main = async () => {
  const hashBefore = sha256File(RESCUE_CORE);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-t080-'));
  try {
    const fixtureRoot = path.join(tmp, 'fixture-echo');
    const sessionDir = path.join(fixtureRoot, 'sessions', 'fixture-parent');
    await mkdir(sessionDir, { recursive: true });
    const transcriptPath = path.join(sessionDir, 'agent-fixture01.jsonl');
    await writeFile(transcriptPath, `${transcriptRecords().map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    /* ------------------------------------------------------------------ */
    console.log('== 1. source 契约:第八个 harness 只通过注入注册 ==');
    /* ------------------------------------------------------------------ */
    {
      const baseline = await resolveAllProfiles({});
      ok(!baseline.some((p) => p.id === 'fixture-echo'), '默认注册表不含 fixture-echo(未注入即不存在)');
      ok(Array.isArray(BUILTIN_PROFILES) && BUILTIN_PROFILES.length >= 2, 'BUILTIN_PROFILES 仍可用');

      // 旧 profile 缺省能力:只读注册结果,不要求旧描述符补字段。
      const jsonl = baseline.find((p) => p.id === 'jsonl-agent');
      const meta = baseline.find((p) => p.id === 'json-meta');
      ok(!!jsonl && !!meta, '内置 jsonl-agent / json-meta 仍存在');
      ok(jsonl.capabilities.discover === true && jsonl.capabilities.export === true && jsonl.capabilities.liveness === false,
        '旧记录型 profile 缺省 capabilities={discover:true, export:true, liveness:false}',
        JSON.stringify(jsonl.capabilities));
      ok(meta.capabilities.discover === true && meta.capabilities.export === false && meta.capabilities.liveness === false,
        '旧元数据型 profile 缺省 export=false(export=!transcriptless)',
        JSON.stringify(meta.capabilities));
      ok(jsonl.transcriptless === false && meta.transcriptless === true, 'transcriptless 旧语义未变');
      ok(legacyProfileFor('zcode') === 'json-meta' && legacyProfileFor('claude') === 'jsonl-agent',
        '旧 harness 别名映射未变');

      // 无 capabilities 的旧式注入 profile:默认值与 transcriptless 对齐。
      const plain = { id: 'legacy-plain', roots: () => [], discover: async () => [], parse: () => null };
      const plainMeta = { ...plain, id: 'legacy-plain-meta', transcriptless: true };
      const normalized = await resolveAllProfiles({ builtin: [], fns: [plain, plainMeta] });
      const np = normalized.find((p) => p.id === 'legacy-plain');
      const nm = normalized.find((p) => p.id === 'legacy-plain-meta');
      ok(np.capabilities.discover === true && np.capabilities.export === true && np.capabilities.liveness === false,
        '旧式注入 profile 缺省 capabilities(export=!transcriptless=true)', JSON.stringify(np.capabilities));
      ok(nm.capabilities.export === false, '旧式元数据 profile 缺省 export=false', JSON.stringify(nm.capabilities));

      // 提供 probeLiveness 但未声明 capabilities:按能力存在推导 liveness=true(旧 profile 无 probe → false)。
      const probeOnly = {
        id: 'probe-only', roots: () => [], discover: async () => [], parse: () => null,
        probeLiveness: async () => ({ state: 'unknown', evidence: [] }),
      };
      const [po] = await resolveAllProfiles({ builtin: [], fns: [probeOnly] });
      ok(po.capabilities.liveness === true, '提供 probeLiveness 的 profile 推导 liveness=true');

      // 声明式 spec 透传 version/entrypoint/capabilities;未知 kind 旧行为不变。
      const specProfiles = await resolveAllProfiles({
        builtin: [],
        specs: [
          {
            id: 'spec-source', kind: 'jsonl-message', filePattern: '^spec-(.+)\\.jsonl$',
            version: '2.0.0', entrypoint: 'spec run', capabilities: { liveness: true },
          },
          { id: 'meta-source', kind: 'json-metadata' },
          { id: 'mystery-source', kind: 'mystery' },
        ],
      });
      const spec = specProfiles.find((p) => p.id === 'spec-source');
      ok(spec.version === '2.0.0' && spec.entrypoint === 'spec run', '声明式 spec 透传 version/entrypoint',
        JSON.stringify({ version: spec.version, entrypoint: spec.entrypoint }));
      ok(spec.capabilities.discover === true && spec.capabilities.export === true && spec.capabilities.liveness === true,
        '声明式 spec 能力覆盖缺省值', JSON.stringify(spec.capabilities));
      const metaSpec = specProfiles.find((p) => p.id === 'meta-source');
      ok(metaSpec.capabilities.export === false, '声明式元数据 spec 缺省 export=false');
      const mystery = specProfiles.find((p) => p.id === 'mystery-source');
      ok(mystery._unsupportedKind === 'mystery', '未知 kind 仍显式标注(旧行为)');
      ok(typeof profileFromSpec === 'function' && typeof parseWithFieldMap === 'function',
        'profileFromSpec / parseWithFieldMap 仍导出');

      // 第八个 harness:source 描述符由测试注入,使用通用 JSONL 构造器(核心不认识它)。
      const fixtureSource = {
        ...jsonlMessageProfile('fixture-echo', 'Fixture echo JSONL harness', { roots: () => [fixtureRoot] }),
        version: '0.1.0',
        entrypoint: 'fixture-echo --transcript',
        capabilities: { discover: true, export: true, liveness: true },
        probeLiveness: async (candidate) => ({ state: 'dead', evidence: [`fixture probe:${candidate.agentId}`] }),
      };
      const fixtureProfiles = await resolveAllProfiles({ fns: [fixtureSource] });
      const src = fixtureProfiles.find((p) => p.id === 'fixture-echo');
      ok(!!src, 'fixture-echo 仅通过注入 fns 注册');
      ok(src.version === '0.1.0' && src.entrypoint === 'fixture-echo --transcript', '注入 profile 的 version/entrypoint 保留');
      ok(src.capabilities.discover === true && src.capabilities.export === true && src.capabilities.liveness === true,
        '注入 profile 的显式 capabilities 保留', JSON.stringify(src.capabilities));
      ok(typeof src.probeLiveness === 'function', 'probeLiveness 保留为可调用函数');

      const candidates = await src.discover(fixtureRoot, { maxAgeMs: 7 * 86400000, limit: 10 });
      ok(candidates.length === 1, 'fixture-echo 发现 1 个 JSONL 候选', JSON.stringify(candidates.map((c) => c.sourcePath)));
      ok(candidates.length === 1 && candidates[0].agentId === 'fixture01', 'agentId 从 transcript 文件名 stem 派生');
      ok(candidates.length === 1 && candidates[0].transcriptPath === transcriptPath, '候选指向真实 transcript 路径');

      const parsed = src.parse(readFileSync(transcriptPath, 'utf8'));
      ok(parsed.prompt.includes('FIXTURE PROMPT'), 'transcript 解析出用户提示词', parsed.prompt);
      ok(parsed.commands.some((c) => c.includes('RECEIPT_ID=ONLY-IN-RECEIPT-42')), 'transcript 解析出工具回执命令');
      ok(parsed.toolSignals.explicitCompletion === true, 'end_turn 被解析为明确完成');
      ok(parsed.toolSignals.parseIssues.length === 0, '合法 JSONL 无 parseIssues', JSON.stringify(parsed.toolSignals.parseIssues));
      ok(parsed.recordCount === 4 && parsed.cwd === '/tmp/fixture-execution-root', 'recordCount/cwd 解析正确',
        JSON.stringify({ recordCount: parsed.recordCount, cwd: parsed.cwd }));

      const live = await src.probeLiveness(candidates[0]);
      ok(live.state === 'dead' && live.evidence.length === 1 && live.evidence[0].includes('fixture01'),
        'probeLiveness 返回 {state,evidence}', JSON.stringify(live));
    }

    /* ------------------------------------------------------------------ */
    console.log('\n== 2. receiver 契约:注入 + 声明式注册 ==');
    /* ------------------------------------------------------------------ */
    const card = createRescueCard({
      createdAt: '2026-12-02T00:00:00.000Z',
      generatorVersion: 'fixture-1.0.0',
      source: {
        harness: 'fixture-echo', version: '0.1.0', entrypoint: 'fixture-echo --transcript',
        profile: 'fixture-echo', ownership: 'declared',
        sessionId: 'fixture-parent', agentId: 'fixture01', parentSessionId: 'fixture-root',
        model: 'source-model', accountAlias: 'source-account',
      },
      receiver: {
        harness: 'fixture-echo', version: '1.0.0', entrypoint: 'fixture-echo resume',
        profile: 'fixture-echo', model: 'receiver-model', accountAlias: 'receiver-account', mode: 'fresh',
      },
      task: {
        id: 'T080', title: '第八个 harness 适配器契约',
        acceptance: 'node scripts/smoke-rescue-profile-contract.mjs', notes: '',
      },
      workspace: {
        controlRoot: fixtureRoot,
        executionRoot: path.join(fixtureRoot, '.relay', 'worktrees', 'T080'),
        cwd: path.join(fixtureRoot, '.relay', 'worktrees', 'T080'),
        worktree: path.join(fixtureRoot, '.relay', 'worktrees', 'T080'),
        branch: 'relay/T080',
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        attribution: 'dedicated',
        changedPaths: ['src/engines/rescue-receiver.mjs'],
        warnings: [],
      },
      interruption: {
        kind: 'killed', label: 'fixture 进程被杀', evidence: ['fixture kill'],
        detectedAt: '2026-12-02T00:00:00.000Z',
      },
      evidence: {
        transcript: {
          path: '.relay/rescue/rs-fixture/transcript.jsonl', sha256: 'c'.repeat(64),
          bytes: 256, lineCount: 4, excerpt: 'RECEIPT_ID=ONLY-IN-RECEIPT-42',
        },
        receipts: [],
        snapshot: {
          ref: 'refs/relay/rescue/rs-fixture', sha256: 'd'.repeat(64), description: 'fixture snapshot',
        },
      },
      actions: [],
      handoff: {
        mode: 'fresh', idempotencyKey: 'idem-rs-fixture', replayPolicy: 'blocked', warnings: [],
      },
    });
    ok(validateRescueCard(card).ok === true, 'fixture 卡片是合法 Card v2');

    const fixtureReceiver = {
      id: 'fixture-echo',
      title: 'Fixture echo receiver',
      harness: 'fixture-echo',
      versions: ['1.0.0', '1.1.0'],
      capabilities: { validateCard: true, buildInvocation: true, nativeResume: false },
      validateCard: (c) => {
        const r = validateRescueCard(c);
        if (!r.ok) return r;
        if (c.source?.harness !== 'fixture-echo') return { ok: false, errors: ['source.harness 必须是 fixture-echo'] };
        return { ok: true, errors: [] };
      },
      buildInvocation: (c, ctx) => ({
        argv: ['fixture-echo', 'resume', '--card', ctx.cardPath],
        cwd: '',
        env: { RELAY_RESCUE_FIXTURE: '1' },
        mode: 'fresh',
      }),
    };

    {
      ok(Array.isArray(BUILTIN_RECEIVERS) && BUILTIN_RECEIVERS.length === 0,
        '默认 receiver 注册表不含任何产品适配器(独立注册表)');
      const empty = await resolveReceiverProfiles({});
      ok(Array.isArray(empty) && empty.length === 0, 'resolveReceiverProfiles({}) 返回空注册表');
      ok(!empty.some((r) => r.id === 'fixture-echo'), '默认注册表不含 fixture-echo(未注入即不存在)');

      const injected = await resolveReceiverProfiles({ fns: [fixtureReceiver] });
      const rx = injected.find((r) => r.id === 'fixture-echo');
      ok(!!rx, 'fixture-echo receiver 仅通过注入 fns 注册');
      ok(rx.harness === 'fixture-echo' && rx.versions.join(',') === '1.0.0,1.1.0', 'receiver harness/versions 保留');
      ok(rx.capabilities.validateCard === true && rx.capabilities.buildInvocation === true && rx.capabilities.nativeResume === false,
        'receiver 显式 capabilities 保留', JSON.stringify(rx.capabilities));

      // 声明式 receiver spec:纯 JSON + 模板占位符,不写产品分支。
      const declarative = await resolveReceiverProfiles({
        specs: [{
          id: 'json-echo', harness: 'json-echo', title: 'Declarative JSON echo',
          versions: ['1.0'],
          capabilities: { buildInvocation: true },
          command: 'json-echo',
          args: ['resume', '--card', '{{cardPath}}', '--task', '{{task}}', '--snapshot', '{{snapshotRef}}'],
          env: { RELAY_RESCUE_EXTRA: 'declarative' },
        }],
      });
      const decl = declarative.find((r) => r.id === 'json-echo');
      ok(!!decl, '声明式 receiver spec 注册成功');
      ok(decl.capabilities.validateCard === true && decl.capabilities.buildInvocation === true && decl.capabilities.nativeResume === false,
        '声明式 receiver 缺省 capabilities={validateCard:true, buildInvocation:true, nativeResume:false}',
        JSON.stringify(decl.capabilities));
      ok((await validateCardWithReceiver(decl, card)).ok === true, '声明式 receiver 的通用校验接受合法卡片');
      ok((await validateCardWithReceiver(decl, { ...card, schemaVersion: 1 })).ok === false,
        '声明式 receiver 的通用校验拒绝非法卡片');
      const declInv = await buildReceiverInvocation({
        receiver: decl,
        card,
        ctx: { cardPath: path.join(tmp, 'card.json'), dispatchId: 'dispatch-decl', model: 'm', accountAlias: 'a' },
      });
      ok(declInv.argv.join(' ').includes(card.evidence.snapshot.ref) && declInv.argv.includes('T080'),
        '声明式 receiver 模板占位符被替换', declInv.argv.join(' '));
      ok(declInv.env.RELAY_RESCUE_EXTRA === 'declarative', '声明式 receiver 自定义 env 保留');

      // 拒绝未知/畸形 spec。
      const rejectCases = [
        ['缺少 id', [{ versions: ['1.0'] }], /id/],
        ['versions 不是数组', [{ id: 'bad-versions', versions: '1.0' }], /versions/],
        ['versions 为空', [{ id: 'bad-versions-empty', versions: [] }], /versions/],
        ['未知 kind', [{ id: 'bad-kind', kind: 'mystery', versions: ['1.0'] }], /mystery/],
        ['声明 buildInvocation 但缺 command', [{ id: 'bad-cap', versions: ['1.0'], capabilities: { buildInvocation: true } }], /buildInvocation/],
        ['未知模板占位符', [{ id: 'bad-tpl', versions: ['1.0'], command: 'echo', args: ['{{nope}}'] }], /nope/],
        ['残缺左花括号', [{ id: 'bad-brace-l', versions: ['1.0'], command: 'echo', args: ['{{cardPath'] }], /花括号/],
        ['孤立右花括号', [{ id: 'bad-brace-r', versions: ['1.0'], command: 'echo', args: ['cardPath}}'] }], /花括号/],
      ];
      for (const [label, specs, pattern] of rejectCases) {
        // 审计 I-3:注册表逐条隔离——畸形 spec 不再抛错,而是跳过并记入 errors。
        const list = await resolveReceiverProfiles({ specs });
        const errs = list.errors || [];
        ok(errs.length === 1 && pattern.test(errs[0].error), `spec 拒绝:${label}`, JSON.stringify(errs));
      }
      const fnRejectCases = [
        ['fns 含 null', [null], /对象|object/],
        ['注入 receiver 缺 versions', [{ id: 'bad-fn' }], /versions/],
        ['注入 receiver 声明能力但无实现', [{ id: 'bad-fn2', versions: ['1.0'], capabilities: { buildInvocation: true } }], /buildInvocation/],
      ];
      for (const [label, fns, pattern] of fnRejectCases) {
        const list = await resolveReceiverProfiles({ fns });
        const errs = list.errors || [];
        ok(errs.length === 1 && pattern.test(errs[0].error), `注入拒绝:${label}`, JSON.stringify(errs));
      }
    }

    /* ------------------------------------------------------------------ */
    console.log('\n== 3. 卡片校验通过 receiver ==');
    /* ------------------------------------------------------------------ */
    {
      const [rx] = await resolveReceiverProfiles({ fns: [fixtureReceiver] });
      const good = await validateCardWithReceiver(rx, card);
      ok(good.ok === true && good.errors.length === 0, 'fixture receiver 接受合法卡片', JSON.stringify(good.errors));
      const badSource = await validateCardWithReceiver(rx, { ...card, source: { ...card.source, harness: 'other-harness' } });
      ok(badSource.ok === false && badSource.errors.some((e) => e.includes('source.harness')),
        'fixture receiver 拒绝来源不匹配的卡片', JSON.stringify(badSource.errors));
      const badSchema = await validateCardWithReceiver(rx, { ...card, schemaVersion: 1 });
      ok(badSchema.ok === false, 'fixture receiver 拒绝 schemaVersion 1');

      const observeOnly = {
        id: 'fixture-observe-only', harness: 'fixture-observe-only', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: false, nativeResume: false },
      };
      const [oo] = await resolveReceiverProfiles({ fns: [observeOnly] });
      const noValidate = await validateCardWithReceiver(oo, card);
      ok(noValidate.ok === false && noValidate.errors[0].includes('cannot validate cards'),
        '缺少 validateCard 能力 → 明确诊断', JSON.stringify(noValidate.errors));
    }

    /* ------------------------------------------------------------------ */
    console.log('\n== 4. fresh invocation:argv/cwd/env 与诊断 ==');
    /* ------------------------------------------------------------------ */
    {
      const [rx] = await resolveReceiverProfiles({ fns: [fixtureReceiver] });
      const cardPath = path.join(fixtureRoot, '.relay', 'rescue', 'card.json');
      const ctx = {
        cardPath,
        dispatchId: 'dispatch-fixture-1',
        model: 'receiver-model-2',
        accountAlias: 'receiver-account-2',
        prompt: 'FULL PROMPT: continue T080 with RECEIPT_ID=ONLY-IN-RECEIPT-42',
      };
      const inv = await buildReceiverInvocation({ receiver: rx, card, ctx });
      ok(inv.mode === 'fresh', 'fresh 模式', inv.mode);
      ok(inv.argv.includes(cardPath), 'argv 传卡片路径(不内联 prompt)', inv.argv.join(' '));
      ok(!inv.argv.some((a) => a.includes(ctx.prompt)), 'argv 不含完整 prompt');
      ok(inv.cwd === card.workspace.executionRoot, 'cwd 缺省取 card.workspace.executionRoot', inv.cwd);
      const requiredEnv = [
        'RELAY_RESCUE_CARD', 'RELAY_RESCUE_SNAPSHOT_REF', 'RELAY_RESCUE_DISPATCH_ID',
        'RELAY_RESCUE_TASK', 'RELAY_RESCUE_MODEL', 'RELAY_RESCUE_ACCOUNT_ALIAS',
      ];
      ok(requiredEnv.every((k) => Object.prototype.hasOwnProperty.call(inv.env, k)),
        'env 至少带六个 RELAY_RESCUE_* 键', JSON.stringify(Object.keys(inv.env)));
      ok(inv.env.RELAY_RESCUE_CARD === cardPath, 'env.RELAY_RESCUE_CARD = 卡片路径');
      ok(inv.env.RELAY_RESCUE_SNAPSHOT_REF === card.evidence.snapshot.ref, 'env.RELAY_RESCUE_SNAPSHOT_REF = 快照 ref');
      ok(inv.env.RELAY_RESCUE_DISPATCH_ID === 'dispatch-fixture-1', 'env.RELAY_RESCUE_DISPATCH_ID = ctx.dispatchId');
      ok(inv.env.RELAY_RESCUE_TASK === 'T080', 'env.RELAY_RESCUE_TASK = card.task.id');
      ok(inv.env.RELAY_RESCUE_MODEL === 'receiver-model-2', 'env.RELAY_RESCUE_MODEL = ctx.model');
      ok(inv.env.RELAY_RESCUE_ACCOUNT_ALIAS === 'receiver-account-2', 'env.RELAY_RESCUE_ACCOUNT_ALIAS = ctx.accountAlias');
      ok(inv.env.RELAY_RESCUE_FIXTURE === '1', 'receiver 自定义 env 保留');

      // 版本匹配/不匹配。
      const matched = await tryCall(() => buildReceiverInvocation({ receiver: rx, card, ctx: { ...ctx, receiverVersion: '1.1.0' } }));
      ok(!matched.threw, 'receiverVersion 在 versions 内 → 允许');
      const mismatched = await tryCall(() => buildReceiverInvocation({ receiver: rx, card, ctx: { ...ctx, receiverVersion: '9.9.9' } }));
      ok(mismatched.threw && /版本不匹配|version mismatch/i.test(mismatched.message)
        && mismatched.message.includes('9.9.9') && mismatched.message.includes('1.0.0') && mismatched.message.includes('1.1.0'),
      '版本不匹配 → 诊断同时点名请求版本与支持版本', mismatched.message);

      // 缺少 buildInvocation 能力。
      const observeOnly = {
        id: 'fixture-observe-only', harness: 'fixture-observe-only', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: false, nativeResume: false },
      };
      const [oo] = await resolveReceiverProfiles({ fns: [observeOnly] });
      const cannot = await tryCall(() => buildReceiverInvocation({ receiver: oo, card, ctx }));
      ok(cannot.threw && cannot.message.includes('cannot build invocations') && cannot.message.includes('fixture-observe-only'),
        '缺少 buildInvocation 能力 → 明确诊断', cannot.message);
      ok(cannot.error instanceof RescueReceiverError, '诊断使用 RescueReceiverError', cannot.error?.name);

      // 内联完整 prompt 的 argv 必须拒绝。
      const inliner = {
        id: 'fixture-inline-prompt', harness: 'fixture-inline-prompt', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: true, nativeResume: false },
        buildInvocation: (c, c2) => ({ argv: ['fixture', c2.prompt], env: {}, mode: 'fresh' }),
      };
      const [inlineRx] = await resolveReceiverProfiles({ fns: [inliner] });
      const inline = await tryCall(() => buildReceiverInvocation({ receiver: inlineRx, card, ctx }));
      ok(inline.threw && /prompt/.test(inline.message), 'argv 内联完整 prompt → 拒绝', inline.message);

      // argv 不引用卡片路径/RELAY_RESCUE_CARD 必须拒绝。
      const noRef = {
        id: 'fixture-no-card-ref', harness: 'fixture-no-card-ref', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: true, nativeResume: false },
        buildInvocation: () => ({ argv: ['fixture', 'resume'], env: {}, mode: 'fresh' }),
      };
      const [noRefRx] = await resolveReceiverProfiles({ fns: [noRef] });
      const noRefRes = await tryCall(() => buildReceiverInvocation({ receiver: noRefRx, card, ctx }));
      ok(noRefRes.threw && /RELAY_RESCUE_CARD/.test(noRefRes.message), 'argv 未引用卡片 → 拒绝', noRefRes.message);

      // 缺少 cardPath 必须拒绝。
      const noPath = await tryCall(() => buildReceiverInvocation({ receiver: rx, card, ctx: { ...ctx, cardPath: '' } }));
      ok(noPath.threw && /cardPath/.test(noPath.message), '缺少 ctx.cardPath → 拒绝', noPath.message);

      // native 模式必须带 nativeResumeRef。
      const native = {
        id: 'fixture-native', harness: 'fixture-native', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: true, nativeResume: true },
        buildInvocation: (c, c2) => ({
          argv: ['fixture', 'native', 'RELAY_RESCUE_CARD'], env: {}, mode: 'native', nativeResumeRef: 'native-session-42',
        }),
      };
      const [nativeRx] = await resolveReceiverProfiles({ fns: [native] });
      const nativeInv = await buildReceiverInvocation({ receiver: nativeRx, card, ctx });
      ok(nativeInv.mode === 'native' && nativeInv.nativeResumeRef === 'native-session-42',
        'native 模式携带 nativeResumeRef', JSON.stringify({ mode: nativeInv.mode, ref: nativeInv.nativeResumeRef }));
      // native 必须锁定可验证版本:显式 receiverVersion 或 card.receiver.version 至少一个。
      const cardNoReceiver = { ...card, receiver: null };
      const nativeNoLock = await tryCall(() => buildReceiverInvocation({ receiver: nativeRx, card: cardNoReceiver, ctx }));
      ok(nativeNoLock.threw && /版本锁|receiverVersion/.test(nativeNoLock.message) && /fresh/i.test(nativeNoLock.message),
        'native 无任何可验证版本锁 → 拒绝并建议 fresh', nativeNoLock.message);
      const nativeExplicit = await buildReceiverInvocation({
        receiver: nativeRx, card: cardNoReceiver, ctx: { ...ctx, receiverVersion: '1.0.0' },
      });
      ok(nativeExplicit.mode === 'native', 'native 显式 receiverVersion 锁定后可调用', JSON.stringify({ mode: nativeExplicit.mode }));
      // 未请求 mode、由适配器返回 native 时同样必须能验证版本锁。
      const nativeAuto = {
        id: 'fixture-native-auto', harness: 'fixture-native-auto', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: true, nativeResume: true },
        buildInvocation: () => ({
          argv: ['fixture', 'native-auto', 'RELAY_RESCUE_CARD'], env: {}, mode: 'native', nativeResumeRef: 'native-auto-1',
        }),
      };
      const [nativeAutoRx] = await resolveReceiverProfiles({ fns: [nativeAuto] });
      const nativeAutoRes = await tryCall(() => buildReceiverInvocation({ receiver: nativeAutoRx, card: cardNoReceiver, ctx }));
      ok(nativeAutoRes.threw && /版本锁|receiverVersion/.test(nativeAutoRes.message) && /fresh/i.test(nativeAutoRes.message),
        '适配器自行返回 native 且无版本锁 → 拒绝并建议 fresh', nativeAutoRes.message);
      const nativeNoRef = {
        id: 'fixture-native-no-ref', harness: 'fixture-native-no-ref', versions: ['1.0.0'],
        capabilities: { validateCard: false, buildInvocation: true, nativeResume: true },
        buildInvocation: () => ({ argv: ['fixture', 'native', 'RELAY_RESCUE_CARD'], env: {}, mode: 'native' }),
      };
      const [nativeNoRefRx] = await resolveReceiverProfiles({ fns: [nativeNoRef] });
      const nativeNoRefRes = await tryCall(() => buildReceiverInvocation({ receiver: nativeNoRefRx, card, ctx }));
      ok(nativeNoRefRes.threw && /nativeResumeRef/.test(nativeNoRefRes.message),
        'native 模式缺 nativeResumeRef → 拒绝', nativeNoRefRes.message);
    }

    /* ------------------------------------------------------------------ */
    console.log('\n== 5. 接入成本:rescue.mjs 零改动、注册表零产品名 ==');
    /* ------------------------------------------------------------------ */
    {
      const hashAfter = sha256File(RESCUE_CORE);
      ok(hashBefore === hashAfter, '整个 fixture-echo 流程前后 rescue.mjs sha256 不变',
        `${hashBefore} → ${hashAfter}`);
      const rescueSrc = readFileSync(RESCUE_CORE, 'utf8');
      ok(!rescueSrc.includes('fixture-echo'), 'rescue.mjs 不含 fixture-echo(第八 harness 零核心改动)');
      const receiverSrc = readFileSync(RECEIVER_MODULE, 'utf8');
      ok(!receiverSrc.includes('fixture-echo'), 'receiver 注册表不含 fixture-echo');
      const productRe = /\b(?:zcode|claude|codex|gemini|cursor|windsurf|opencode|kimi|qwen|deepseek|glm|antigravity|minimax|dsh)\b/i;
      ok(!productRe.test(receiverSrc), 'receiver 注册表零产品专有名');
      ok(!productRe.test(rescueSrc), 'rescue.mjs 零产品专有名(与既有架构测试同口径)');
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

try {
  await main();
} catch (e) {
  fail += 1;
  console.log(`\n✗ FATAL: 套件中途未捕获异常,判失败\n${e && e.stack ? e.stack : e}`);
}
console.log('');
console.log(`Source/Receiver 适配器契约:${pass} 通过,${fail} 失败`);
process.exit(fail ? 1 : 0);
