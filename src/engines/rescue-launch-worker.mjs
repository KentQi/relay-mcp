// relay-mcp — 通用自动拉起 worker(T051)。
// 核心不绑定任何 harness:manifest.rescue.autoLaunch 只声明 argv 数组与 cwd/timeout/output 上限。
// worker 与 MCP server 解耦:即使调用方会话退出,子进程仍按配置运行并最终落 dispatch.json。
//
// 生命周期铁律:
//   - dispatch.json 只由 worker 写一次 running、一次终态;父进程**不再回写**(避免终态被 running 占位覆盖);
//   - 状态发布走 临时文件 + rename,读者永远看到完整 JSON,损坏态按 busy fail-closed;
//   - 超时终止整个进程组(POSIX detached + kill(-pid)),孙进程无法用继承的管道把 worker 拖成永久 running;
//   - 有界收尾:超时后 SIGTERM → SIGKILL → 最终强制 close 结算,不无限等待。
import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, fchmodSync, fdatasyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import path from 'node:path';

const [configPath] = process.argv.slice(2);
if (!configPath) process.exit(2);
const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
const outPath = path.join(cfg.cardDir, 'dispatch.log');
const statePath = path.join(cfg.cardDir, 'dispatch.json');
// 派发元数据(dispatchId/receiver/receiverVersion/model/accountAlias/mode/idempotencyKey/sourceLiveness)
// 由 takeover 决定并由第一个 running 占位开始持久化;worker 只原样携带,不解释。
const dispatchMeta = cfg.dispatch && typeof cfg.dispatch === 'object' && !Array.isArray(cfg.dispatch)
  ? cfg.dispatch
  : {};

// 审计 I-4:终态/running 落盘前确认 dispatch.json 仍属于本次派发。同卡重派发会在占位里
// 写入新的 startedAt;旧 worker 晚到的写入不得覆盖新派发的身份。
const ownedByThisRun = () => {
  let cur;
  try { cur = JSON.parse(readFileSync(statePath, 'utf8')); } catch { return true; }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return true;
  if (cur.startedAt && state.startedAt && cur.startedAt !== state.startedAt) return false;
  return true;
};

const atomicWriteState = () => {
  if (!ownedByThisRun()) return;
  const tmp = path.join(cfg.cardDir, `.dispatch-write-${process.pid}-${Date.now()}`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(state, null, 2)}\n`, null, 'utf8');
    fdatasyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try { renameSync(tmp, statePath); }
  finally { if (existsSync(tmp)) unlinkSync(tmp); }
};

const state = {
  ...dispatchMeta,
  status: 'running',
  pid: null,
  // worker 自己的 pid:worker 在发布子进程 pid 后死亡时,读者据此判断 running 已无收尾人。
  workerPid: process.pid,
  cwd: cfg.cwd,
  startedAt: cfg.startedAt || new Date().toISOString(),
  finishedAt: '',
  exitCode: null,
  signal: null,
  error: '',
  outputBytes: 0,
};
atomicWriteState();

const fd = openSync(outPath, 'a', 0o600);
// 已存在的 dispatch.log 可能是旧版本以 0644 创建的;显式收紧,避免子进程输出里的敏感内容被同机其他用户读取。
try { fchmodSync(fd, 0o600); } catch { /* 非 POSIX/权限不足时保持原状,不阻断执行 */ }
let outputBytes = 0;
const writeOutput = (buf) => {
  if (outputBytes >= cfg.maxOutputBytes) return;
  const room = cfg.maxOutputBytes - outputBytes;
  const chunk = buf.length > room ? buf.subarray(0, room) : buf;
  try { writeSync(fd, chunk); } catch { /* worker 退出后忽略 */ }
  outputBytes += chunk.length;
  state.outputBytes = outputBytes;
};

let child;
try {
  // 接收方的 RELAY_RESCUE_* 契约 env 由 buildReceiverInvocation 生成,放在最后覆盖:
  // 它们是从卡片/ctx 权威派生的,不能被宿主环境或 worker 默认值改写。
  const dispatchEnv = cfg.dispatchEnv && typeof cfg.dispatchEnv === 'object' && !Array.isArray(cfg.dispatchEnv)
    ? cfg.dispatchEnv
    : {};
  const childEnv = {
    ...process.env,
    RELAY_RESCUE_ID: cfg.rescueId,
    RELAY_RESCUE_TASK: cfg.task || '',
    RELAY_RESCUE_MODEL: cfg.model,
  };
  for (const [k, v] of Object.entries(dispatchEnv)) {
    if (typeof v === 'string') childEnv[k] = v;
  }
  child = spawn(cfg.command[0], cfg.command.slice(1), {
    cwd: cfg.cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    // POSIX:独立进程组,超时时能整组终止(含孙进程)
    detached: process.platform !== 'win32',
  });
} catch (e) {
  state.status = 'failed';
  state.error = `spawn failed: ${e?.message || String(e)}`;
  state.finishedAt = new Date().toISOString();
  atomicWriteState();
  closeSync(fd);
  // 临时配置含 argv 派生的 prompt 内容:失败路径也必须删掉,不能留在盘上。
  try { if (existsSync(configPath)) unlinkSync(configPath); } catch { /* ignore */ }
  process.exit(1);
}
state.pid = child.pid || null;
atomicWriteState();
if (child.stdout) child.stdout.on('data', writeOutput);
if (child.stderr) child.stderr.on('data', writeOutput);

const killTree = (signal) => {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-child.pid, signal); } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
};

let timedOut = false;
let settled = false;
let timeoutTimer = null;
let sigkillTimer = null;
let settleTimer = null;
const finish = (status, code, signal, error) => {
  if (settled) return;
  settled = true;
  clearTimeout(timeoutTimer);
  clearTimeout(sigkillTimer);
  clearTimeout(settleTimer);
  state.finishedAt = new Date().toISOString();
  state.exitCode = code ?? null;
  state.signal = signal || null;
  state.status = status;
  if (error) state.error = error;
  atomicWriteState();
  try { closeSync(fd); } catch { /* ignore */ }
  try { if (existsSync(configPath)) unlinkSync(configPath); } catch { /* ignore */ }
};
timeoutTimer = setTimeout(() => {
  timedOut = true;
  killTree('SIGTERM');
  sigkillTimer = setTimeout(() => killTree('SIGKILL'), 2000);
}, cfg.timeoutMs);
// 兜底:即使 close 事件永远不来(孙进程持有管道),也在宽限期后结算,避免永久 running。
settleTimer = setTimeout(() => {
  if (!settled) finish('timed_out', null, null, `自动拉起超时(${cfg.timeoutMs}ms)后仍有进程存活,已强制结算`);
}, cfg.timeoutMs + 8000);
settleTimer.unref?.();

child.on('error', (e) => {
  state.error = `child error: ${e?.message || String(e)}`;
});
child.on('close', (code, signal) => {
  if (timedOut) {
    finish('timed_out', code, signal, `自动拉起超时(${cfg.timeoutMs}ms),进程组已终止`);
  } else if (code === 0) {
    finish('completed', code, signal, '');
  } else {
    finish('failed', code, signal, state.error || `子进程退出码 ${code}${signal ? `,signal=${signal}` : ''}`);
  }
});
