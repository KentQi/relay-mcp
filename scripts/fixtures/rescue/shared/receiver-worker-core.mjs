#!/usr/bin/env node
// 合成接手端共享实现(跨 harness 实验室夹具,不是产品适配器)。
//
// 契约(与 harness 无关):
//   - 只通过 CLI 参数 / RELAY_RESCUE_* 环境读取卡片;
//   - 副作用按 dispatchId 严格一次(即使被直接重放也拒绝第二次);
//   - 必须验证 receipt、快照 diff、现场改动后才写完成标记。
//
// 各 harness 的差异只保留在入口包装器传入的标签常量(--fail-tag/--ok-tag/默认 label);
// 来源 wire format 的差异在 fixtures/<harness>/ 的 transcript 与 profile fieldMap 里。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

export const runReceiver = ({
  defaultLabel = 'harness',
  failTag = 'RECEIVER_FAIL',
  okTag = 'HANDOFF_OK',
} = {}) => {
  const argv = process.argv.slice(2);
  const opt = (name, fallback = '') => {
    const i = argv.indexOf(name);
    return i >= 0 ? String(argv[i + 1] ?? '') : fallback;
  };
  const hasFlag = (name) => argv.includes(name);
  const fail = (msg, code = 2) => {
    process.stderr.write(`${failTag} ${msg}\n`);
    process.exit(code);
  };
  const sha256 = (s) => createHash('sha256').update(s).digest('hex');
  const runGit = (cwd, args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) fail(`git ${args.join(' ')} failed: ${(r.stderr || '').slice(0, 300)}`);
    return r.stdout || '';
  };

  const cardPath = opt('--card') || process.env.RELAY_RESCUE_CARD || '';
  const label = opt('--label', defaultLabel);
  const completionPath = opt('--completion');
  const sideEffectsPath = opt('--side-effects');
  const expectReceipt = opt('--expect-receipt');
  const expectPath = opt('--expect-path');
  const expectContent = opt('--expect-content');
  const restoreFromSnapshot = hasFlag('--restore-from-snapshot');
  const gitRootOpt = opt('--git-root');
  const dispatchId = process.env.RELAY_RESCUE_DISPATCH_ID || '';

  if (!dispatchId) fail('missing RELAY_RESCUE_DISPATCH_ID', 3);
  if (!cardPath || !existsSync(cardPath)) fail(`card not found: ${cardPath}`, 4);
  const raw = readFileSync(cardPath, 'utf8');
  let card;
  try { card = JSON.parse(raw); } catch { fail('card is not valid JSON', 4); }
  if (!card || card.schemaVersion !== 2) fail(`unsupported card schemaVersion: ${card && card.schemaVersion}`);
  if (!completionPath) fail('missing --completion');

  // 副作用去重:同一 dispatchId 的第二次执行必须被拒绝。
  if (sideEffectsPath && existsSync(sideEffectsPath)) {
    const seen = readFileSync(sideEffectsPath, 'utf8').split('\n').filter(Boolean);
    if (seen.includes(dispatchId)) {
      process.stderr.write(`DUPLICATE_DISPATCH_REFUSED ${dispatchId}\n`);
      process.exit(9);
    }
  }

  // receipt 级证据:编号只存在于回执里也必须能在卡片中复核。
  const receipts = (card.evidence && Array.isArray(card.evidence.receipts)) ? card.evidence.receipts : [];
  let receipt = null;
  if (expectReceipt) {
    receipt = receipts.find((r) => String((r && r.excerpt) || '').includes(expectReceipt)) || null;
    if (!receipt) fail(`receipt ${expectReceipt} not found in card`, 5);
  }

  // 快照 diff:接手端必须能看到原执行者留下的未提交改动。
  const snapshotRef = (card.evidence && card.evidence.snapshot && card.evidence.snapshot.ref)
    || process.env.RELAY_RESCUE_SNAPSHOT_REF || '';
  const gitRoot = gitRootOpt || card.workspace.executionRoot;
  let snapshotDiff = [];
  if (snapshotRef) {
    const base = card.workspace.headSha || 'HEAD';
    snapshotDiff = runGit(gitRoot, ['diff', '--name-only', base, snapshotRef]).split('\n').filter(Boolean);
  }

  // 保留现场:优先从 checkpoint 快照恢复(现场已 cleanup);否则验证 live 文件并写保留副本。
  let preservedPath = '';
  let restoredFromSnapshot = false;
  if (expectPath) {
    if (!snapshotRef) fail('expect-path requested but card has no snapshot ref');
    if (!snapshotDiff.includes(expectPath)) {
      fail(`snapshot diff missing ${expectPath}: ${snapshotDiff.join(',')}`);
    }
    if (restoreFromSnapshot) {
      const content = runGit(gitRoot, ['show', `${snapshotRef}:${expectPath}`]);
      if (expectContent && !content.includes(expectContent)) fail('restored content mismatch');
      const target = path.join(gitRoot, expectPath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
      preservedPath = target;
      restoredFromSnapshot = true;
    } else {
      const livePath = path.join(card.workspace.executionRoot, expectPath);
      if (!existsSync(livePath)) fail(`live workspace file missing: ${livePath}`);
      const content = readFileSync(livePath, 'utf8');
      if (expectContent && !content.includes(expectContent)) fail('live content mismatch');
      const preserved = `${livePath}.preserved-by-${label}`;
      writeFileSync(preserved, `${content}\nPRESERVED_BY=${label}\n`);
      preservedPath = preserved;
    }
  }

  // 完成标记:接手端可回写 state.report 的结构化证据。
  mkdirSync(path.dirname(completionPath), { recursive: true });
  writeFileSync(completionPath, `${JSON.stringify({
    status: 'completed',
    harness: label,
    cardId: card.id,
    cardSha256: sha256(raw),
    taskId: process.env.RELAY_RESCUE_TASK || (card.task && card.task.id) || '',
    dispatchId,
    model: process.env.RELAY_RESCUE_MODEL || '',
    receiptId: receipt ? expectReceipt : '',
    receiptCallId: receipt ? receipt.callId : '',
    snapshotRef,
    snapshotDiff,
    preservedPath,
    restoredFromSnapshot,
  }, null, 2)}\n`);

  // 副作用只发生一次:完成标记写成功后,才登记 dispatchId。
  if (sideEffectsPath) appendFileSync(sideEffectsPath, `${dispatchId}\n`);
  process.stdout.write(`${okTag} ${dispatchId}\n`);
};
