#!/usr/bin/env node
// harness-b 合成接手端(夹具,不是产品适配器)。
// 与 harness-a 的正式契约相同:argv 只引用卡片路径;副作用按 dispatchId 严格一次;
// 必须复核 receipt、快照 diff 与现场改动后才写完成标记。记录格式刻意不同(Wire 不是 ABI)。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i >= 0 ? String(argv[i + 1] ?? '') : fallback;
};
const hasFlag = (name) => argv.includes(name);
const fail = (msg, code = 2) => {
  process.stderr.write(`HARNESS_B_RECEIVER_FAIL ${msg}\n`);
  process.exit(code);
};
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const runGit = (cwd, args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) fail(`git ${args.join(' ')} failed: ${(r.stderr || '').slice(0, 300)}`);
  return r.stdout || '';
};

const cardPath = opt('--card') || process.env.RELAY_RESCUE_CARD || '';
const label = opt('--label', 'harness-b');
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

if (sideEffectsPath && existsSync(sideEffectsPath)) {
  const seen = readFileSync(sideEffectsPath, 'utf8').split('\n').filter(Boolean);
  if (seen.includes(dispatchId)) {
    process.stderr.write(`DUPLICATE_DISPATCH_REFUSED ${dispatchId}\n`);
    process.exit(9);
  }
}

const receipts = (card.evidence && Array.isArray(card.evidence.receipts)) ? card.evidence.receipts : [];
let receipt = null;
if (expectReceipt) {
  receipt = receipts.find((r) => String((r && r.excerpt) || '').includes(expectReceipt)) || null;
  if (!receipt) fail(`receipt ${expectReceipt} not found in card`, 5);
}

const snapshotRef = (card.evidence && card.evidence.snapshot && card.evidence.snapshot.ref)
  || process.env.RELAY_RESCUE_SNAPSHOT_REF || '';
const gitRoot = gitRootOpt || card.workspace.executionRoot;
let snapshotDiff = [];
if (snapshotRef) {
  const base = card.workspace.headSha || 'HEAD';
  snapshotDiff = runGit(gitRoot, ['diff', '--name-only', base, snapshotRef]).split('\n').filter(Boolean);
}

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

if (sideEffectsPath) appendFileSync(sideEffectsPath, `${dispatchId}\n`);
process.stdout.write(`HARNESS_B_HANDOFF_OK ${dispatchId}\n`);
