---
title: "PR #15 最终独立审计报告（relay-collab / T088 / v7.0）"
status: 修复完成待复核
---

# PR #15 最终独立审计报告（relay-collab / T088 / v7.0）

- 审计日期：2026-12-19
- 审计对象：PR #15（https://github.com/KentQi/relay-mcp/pull/15），分支 `relay/T088`
- Base：`main`@`6e39dfce6dad2a26a77d93e7caf8b83a73fb3a53`（merge-base）
- Head：`b535b42ee4a43bee2261f7ee73ab52e864448349`（`fix(T088): close post-delivery audit findings`）
- PR 状态：OPEN / draft / mergeable clean；620 commits、134 changed files、+144,840 / -344
- 审计工作树：`/Users/kent/Desktop/projects/relay-mcp/.relay/worktrees/T088`（HEAD 与 origin/relay/T088 一致，审计前代码树干净）
- CI：run `50347140845`（relay-ci，attempt 3，head_sha=b535b42）conclusion=success，15/15 jobs success；`commits/b535b42/check-runs` 15/15 success
- 说明：本报告为新增未跟踪文件，未修改仓库任何源码、未提交、未 push；主检出 `/Users/kent/Desktop/projects/relay-mcp` 未被触碰

> **能力等价说明（pytest/xdist）**：本仓库是纯 Node.js 工程（`src/engines/collab/*.mjs` + `node --test scripts/smoke-collab-*.mjs`），不存在 Python/pytest，因而 `pytest -n auto / xdist` 不适用。本轮以 `node --test` + `xargs -P 4` 多套件并行执行作为等价加速手段；完整绿色证据以 CI 15/15 为准（本地受 MCode 沙箱限制，见 §5）。

---

## 1. 结论摘要

1. **历史阻断项与交付后 F1–F7 未回归**：v5 报告的 9 项阻断钉住用例名在当前树 9/9 存在；v6 项由 `7c6bb8d` 关闭；交付后 F1–F7 已由 `b535b42` 修复，CI 15/15 绿。
2. **本轮新增发现 5 项**（子专家因 Token Plan 2056 全部中断，下表均由主审静态核验或运行时探针确认）：

| 编号 | 等级 | 位置 | 问题 |
|---|---|---|---|
| **N1** | **P1 高（无 stub 运行时复现）** | `src/engines/collab/scheduler.mjs:2302-2350` | 已提交的**节点级取消**可被同一 `requestId` 的迟到 `authorize` 恢复覆盖：cancel 标记被改回 `pending`/`permission_required`，审批被消耗，turn/node 被推进至 `completed`，run 恢复 `active` |
| **N2** | **P2 中（静态确认）** | `src/engines/collab/scheduler.mjs:3205-3355`、`3357-3439`、`2050-2120` | 延迟授权 `finalize` 与收据 `#recordDeferredAuthorizationReceipt` 分属两个事务；首次 authorize 即走延迟分支时，两者之间崩溃后 intent 为 `completed` 但无 `receipt`，同 `requestId` 重试返回 `rejected approval_consumed`，完成收据永久缺失（非延迟路径无此窗口，已由探针验证单事务提交） |
| **N3** | **P2 中（静态确认）** | `src/engines/collab/coordinator.mjs:4588` 之后的初始化路径 | `startCoordinator` 发布 `cred.json`（含 token）与 `owner` 锁后，多条失败路径（worktree manager、cancel settlement recovery、broker 校验、`server.listen`、`info.json` 写入）直接抛错且不调用 `removeEndpointFiles`；同一长驻进程内重试会命中 `coordinator_owned`（锁属于本进程），残留凭据文件 |
| **N4** | **P3 低（静态确认）** | `scripts/accept-collab-platform.mjs:16-21` | 平台验收脚本 `source()` 用 `git diff --quiet --` 只检查工作区 vs 索引，**漏检 staged 改动**；已暂存但未提交的改动可通过干净性检查，且 `git write-tree` 记录的是含暂存内容、不对应任何已提交 HEAD 的树 |
| **N5** | **P3 低（静态确认）** | `src/engines/collab/worktrees.mjs:3824-3888` | result workspace 复用路径缺少 `previous.baseSha !== registeredBase` 校验（input worktree 路径在 `worktrees.mjs:3496-3498` 有 `base_changed` 守卫），不同 baseSha 会静默复用旧基线工作区 |

3. **建议**：至少修复 **N1** 后再合并 PR #15；建议同批修复 N2/N3；N4/N5 可随后续提交处理。
4. **人工/外部遗留（非代码缺陷）**：Windows 11 x64 与 Ubuntu 24.04（非 root，含 bubblewrap 正例）的 `node scripts/accept-collab-platform.mjs` 实机证据仍缺；P8 真实 provider 验收保持 blocked（按设计）；PR 保持 draft/open。

---

## 2. 审计范围与方法

- **只读约束**：不修改/创建/删除仓库源码文件，不 checkout/reset/stash/commit/push；仅本报告按用户要求落盘。临时探针与日志置于被 gitignore 的 `.superpowers/` 下。
- **五路并行独立角度子专家**（`verifier` 子代理）全部在执行中途因 **Token Plan 用量上限（错误码 2056）** 失败，未产出最终结构化结论：
  - 专家1 状态机/存储/权限：`bg_3588b9e5-0031-410c-ac2d-0e8d43fe5688`
  - 专家2 运行时/协调器/worktree：`bg_3ec2c44e-f71e-45ae-b80c-50717e4247fc`
  - 专家3 安全围栏/平台/finalize：`bg_50b09236-f896-45e5-a672-fa7866902684`
  - 专家4 适配器：`bg_3945e6a3-14d4-4260-9c25-f8e171830be9`
  - 专家5 证据链/CI/测试/文档：`bg_0f757c87-eeeb-4f57-b197-31aa1f47ac24`
- **主审核验方式**：
  - 对当前树 `b535b42` 静态逐条核对各子专家留下的候选线索（读源码 + `git diff 6e39dfc..HEAD`）。
  - 编写两段只读运行时探针（复制现有 runtime 夹具，不改仓库代码）：
    - `.superpowers/probe-cancel3.mjs`（N1 主证据，无 stub 真实事件复现）
    - `.superpowers/probe-cancel2.mjs`（N1 辅助对照，stub 恢复观测）
    - `.superpowers/probe-runtime.mjs`（N1 触发条件界定）
    - `.superpowers/probe-f2.mjs`（验证非延迟授权单事务提交、确认延迟路径拆分）
  - 本地并行测试（Node）与 CI 结果交叉核对。
- **历史闭环核对**：PR REST 元数据、`git diff --name-only 6e39dfc..HEAD`（134 文件与 GitHub files 列表一致）、历史 v5 钉住用例名 `grep` 9/9 命中、v6/交付后 F1–F7 修复点在当前树确认。

---

## 3. 发现明细

### N1（P1 高）已提交节点级取消被迟到 authorize 恢复覆盖并消耗审批

**位置**：`src/engines/collab/scheduler.mjs:2302-2350`（`recoveryObservation` 事务）；对照 `scheduler.mjs:2050-2120`、`2189-2295`、`5240-5355`；`src/engines/collab/runtime.mjs:3661-4085`。

**事实（静态）**：
- `#authorize` 在 replay 分支（`2050-2105`）或既有 intent 分支（`2130-2302`）调用 `#recoverOfficialAuthorization`（`1967-2030`）→ `runtime.reconcilePermissionDecision`。当结果为 `ok:true` 且 status 不为 `decision_delivered`（真实可达返回值：`resumed` / `denied` / `recovered`(permission_required)，见 `runtime.mjs:3920-4085` 的 `success(...)` 分支）时，`scheduler.mjs:2302` 赋值 `recoveryObservation = observed`。
- `scheduler.mjs:2306-2350` 的 `if (recoveryObservation)` 事务只校验 `currentPending / intent / turn / node` 存在及 `intent.requestDigest / intent.decision` 匹配，随后直接写入：
  - `intent.status = 'dispatching'`（2338）
  - `currentPending.status = 'pending'`（2342）
  - `turn.status = 'permission_required'`、`node.status = 'permission_required'`（2344、2345）
  **没有**校验 `currentPending.status === 'pending'`、`cancellationCommitted(state, turn, node)` 或 turn/node 是否已取消。
- 对比：同文件 `2271` 的 `decision_delivered` 恢复分支显式要求 `currentPending.status === 'pending'`，否则返回 `permission_recovery_mismatch`；`2189` 的分支也要求 `pendingApproval.status === 'pending'`。`recoveryObservation` 分支缺少同等守卫，且 `2108-2120` 的 `approval_consumed` 检查被 `!recoveryObservation` 旁路。
- cancel 提交逻辑（`scheduler.mjs:5240-5355`）：节点级取消把 `node.status='cancelled'`（5273）、`turn.status='cancelled'`（5283）、`turn.permissionStatus='cancelled'`（5284）；同时把状态仍为 `pending` 的审批置为 `cancelled`（5343-5347）。运行级取消额外设置 `state.cancelled=true`（5301）与 `run.status='cancelled'`。`cancellationCommitted`（389-400）依赖 `state.cancelled / run.status / turn.status / node.status`。节点级取消被上述恢复事务覆盖后，`turn/node` 的 cancelled 标记消失，后续 `cancellationCommitted`（2869、2934、2977）均判定为未取消；只有运行级取消因 `state.cancelled` 仍为 true 而能在最终事务被拦截（但 turn/node/pending 已在恢复事务中被改写）。

**运行时复现（主证据：`.superpowers/probe-cancel3.mjs`，无任何 stub）**：
- 场景：首次 authorize 的 `respondPermission` 返回 `effect_unknown`；随后把符合 `recovery-window.mjs` 校验的真实形状官方事件（`authorization_ack` seq=40、`result` seq=41 outcome=propose、`termination` seq=42）写入该回合官方事件日志（模拟 provider 实际已发出 ack+结果但首次响应丢失）；提交节点级 cancel；再用同一 `requestId` 重试 authorize。未替换 `reconcilePermissionDecision`，走真实 `adapter.readEvents`（registry.mjs:2554-2568）与真实 `CollabRuntime.reconcilePermissionDecision`。
```
FIRST effect_unknown effect_unknown
CANCEL completed null
AFTER_CANCEL blocked cancelled cancelled
OFFICIAL_TURN turn-node-a-r1-a1 sessionId= null officialRef= official-session-permission events= 2 ...
RETRY completed null  turn-node-a-r1-a1
AFTER_RETRY active completed completed pending= consumed approval= true blocked= null
```
- `AFTER_CANCEL`：cancel 已提交（`CANCEL completed`），run blocked、turn cancelled、node cancelled；pending 审批保持首次 authorize 写入的 `effect_unknown`（因为 cancel 只把 `pending` 状态的审批置 cancelled，5343-5347）。
- `RETRY`：同一 `requestId` 的 authorize 返回 `completed`；`AFTER_RETRY`：run 变回 active、turn/node 变 completed、pending 变 consumed、`run.approvals[approvalId]` 被写入、blocked 被清空。
- 辅助对照：`.superpowers/probe-cancel2.mjs` 用 stub 的 `success('resumed')` 得到相同结果；`.superpowers/probe-runtime.mjs` 不注入官方事件时 `reconcilePermissionDecision` 返回失败，`RETRY effect_unknown`、状态保持 cancelled，说明**触发条件是官方事件能被 reconcile 为 resumed/denied/permission_required**。

**影响**：已提交取消的状态机不变量被破坏；取消后本不应再产生的授权继续被消费并推进节点/回合，产生与取消语义相反的终态与 `run.approvals` 记录；属于状态机一致性、可审计性与安全边界问题。

**建议修复**：
1. 在 `2306-2350` 事务开头增加守卫：`currentPending.status !== 'pending' || cancellationCommitted(state, turn, node) || cancellationRequested(state, turn, node)` → 返回 `rejected('authorize', 'permission_recovery_mismatch' / 'cancelled', ...)`，不写任何状态。
2. 恢复路径写入前校验 `turn.status === 'permission_required'` 与 `node.status` 的合法前置状态，禁止从 `cancelled` 迁移。
3. 回归测试：节点级 cancel 提交后，用 `resumed` / `denied` / `permission_required` 三种恢复观测重试同一 `requestId`，断言返回 rejected、状态保持 cancelled、`PROVIDER_CALLS` 不增、未生成 `run.approvals`；并登记到 `scripts/fixtures/collab/collab-gate-cases-v1.json`。

### N2（P2 中）延迟授权 finalize 与收据两事务间崩溃窗口：重试返回 approval_consumed 且完成收据永久丢失

**位置**：`src/engines/collab/scheduler.mjs:3205-3355`（`#finalizeDeferredAuthorization`）、`3357-3439`（`#recordDeferredAuthorizationReceipt`）、`3441-3545`（`#completeDeferredAuthorizedProposal`）、`2050-2120`；`src/engines/collab/store.mjs:6358-6384`。

**事实（静态）**：
- `#finalizeDeferredAuthorization` 在一个事务内把 `intent.status='completed'`、`currentPending.status='consumed'`、写入 `run.approvals[approvalId]`、`turn.status='active'`、`node.status='running'`、`run.status='active'`，事件为 `permission_authorized`（3342），**返回 `result` 而非 `receipt`**（3341-3352）→ 根据 `store.mjs:6375-6384`，只有 `mutation.receipt` 才写 receipt 记录，该事务不留下 replay receipt。
- 随后 `#completeDeferredAuthorizedProposal` 执行 worktree 捕获（`#captureWorktreeProposal`）并调用 `#recordDeferredAuthorizationReceipt`（3357-3439），后者才设置 `intent.receipt = completed(...)` 并发出 `authorization_completed`（3429）。`#recordDeferredAuthorizationReceipt` 仅在 `#completeDeferredAuthorizedProposal` 内被调用（3506、3537），而后者只从 authorize 的 2831 进入。
- **首次 authorize 即走延迟分支**（此前无 `effect_unknown` replay 收据）时，若进程在 `finalize` 提交后、`recordDeferredAuthorizationReceipt` 提交前崩溃：
  - 持久化状态：`intent.status='completed'` 且 `intent.receipt === undefined`，`pending.status='consumed'`，`run.approvals[approvalId]` 存在。
  - 调用方用同一 `requestId` 重试 authorize：此前事务（prepared/finalize）均只返回 `result` 不返回 `receipt`，故 `recovered.receipts` 无该幂等键记录 → 不走 replay；`scheduler.mjs:2061` 的 `replayIntent?.status === 'completed' && replayIntent.receipt` 因缺 receipt 不返回；落到 `2108-2120`（`pendingApproval.status === 'consumed' || run.approvals[approvalId]`）→ `rejected('authorize', 'approval_consumed', ...)`。
  - 没有任何后台/恢复路径会补写 `intent.receipt`，completed 收据对该 `requestId` 永久丢失；调用方无法区分"已成功授权但收据未落"与"审批被别的请求消费"。
  - 若延迟分支是在 `recoveryObservation` 恢复重试中执行（幂等键为 `${key}:recovery:${attempt}`），此前若已存在 `effect_unknown` replay 收据，同一 `requestId` 重试会先进入 replay/恢复分支而非直接 `approval_consumed`，但同样拿不到 completed 收据；该子路径未单独做探针，行为以静态代码为准。
- **触发范围**：仅延迟分支（`managedProposal` 或 `writesTaskTree(...)` 为真，见 `scheduler.mjs:2809-2838` 的 `#completeDeferredAuthorizedProposal` 调用条件）。非延迟分支（`finalReceipt` 事务）在同一事务内返回 receipt，无此窗口——探针 `.superpowers/probe-f2.mjs` 已验证该分支输出 `TX_EVENTS permission_authorized receipt= true`；延迟分支未做运行时探针（现有 runtime 夹具未走 managed/writesTaskTree 分支），本条为静态确认。

**影响**：异步/延迟授权场景的幂等重试口径与持久状态不一致（状态已 completed/consumed，重试却 rejected approval_consumed）；收据缺失影响调用方/审计对授权完成的确认与后续补偿。

**建议修复**（二选一或组合）：
1. 把 completed receipt 的构造与 `intent.receipt` 写入并入 `#finalizeDeferredAuthorization` 同一事务（收据详情若依赖 worktree capture 可写成 `capture: pending` 后再更新，但 completion receipt 本身应在 finalize 时持久化）；或
2. 在 `#authorize` 入口容许 `replayIntent.status === 'completed' && !replayIntent.receipt` 时走恢复路径补写并返回 `completed` 收据（并保证 `#recordDeferredAuthorizationReceipt` 幂等可重入）。
3. 测试：利用 `store.transact` 的 `faultAt`（`store.mjs:6306`）在 finalize 后、receipt 前注入故障，重试同一 requestId 断言返回 `completed` 收据而不是 `approval_consumed`；覆盖 managed initiator 与 writesTaskTree 两种夹具。

### N3（P2 中）startCoordinator 发布凭据/所有权后多条失败路径未清理回滚

**位置**：`src/engines/collab/coordinator.mjs:4461-5060`（重点 4385-4460 `acquireOwnership`、4588 凭据发布、4624-4628、4668、4687-4691、4907-4920、4924；清理点 4536、4801）。

**事实（静态）**：
- `startCoordinator` 在 4518-4523 通过 `withCoordinatorAdmission` + `acquireOwnership` 写入 `paths.lockPath`（`owner` 文件）。
- 4588 `atomicPrivateWrite(paths.credentialPath, {...token...})` 发布含 token 的 `cred.json`。
- 之后存在多条直接 `throw`/`coordinatorFailure` 的失败路径，均未调用 `removeEndpointFiles(paths)`，也没有外层 try/catch 回滚：
  - worktree manager 不可用：`4624-4628`（`coordinatorFailure(worktree_manager_unavailable...)`）
  - `retryPendingCancelSettlements`（4668）抛错
  - broker 校验：`4687`（`duplicate broker id`）及后续 invalid broker credential `coordinatorFailure('invalid_broker', ...)`
  - `net.createServer`/`server.listen(paths.socketPath)` 失败（4907-4919）或 `chmod`（4920）失败
  - `atomicPrivateWrite(paths.infoPath, ...)` / `installProcessTreeEnvironment` 失败：`4923-4953` 有 try/catch，但 catch 仅 `server.close()` 后 rethrow（4950-4953），仍未清理 `cred.json`/`owner`/socket/info
- `removeEndpointFiles`（4449-4457：删除 info/cred/socket/lock）仅在 `close()`（4801）和 admission 释放失败分支（4536）被调用；`close()` 尚未返回给调用方时上述失败路径无法触发它。CLI 入口的 catch（`5270-5300`）仅输出 stderr 并 `process.exit(1)`，也无清理；`coordinator.mjs` 未注册 `process.on('exit')`，仅在 CLI 成功启动后注册 SIGTERM/SIGINT（5292-5293）。
- `acquireOwnership`（4385-4460）：若 `paths.lockPath` 已存在且 `existing.ownerPid === process.pid`，直接 `coordinatorFailure('coordinator_owned', 'coordinator ownership lock belongs to this process')`（4443-4445）；跨进程则视为 stale 并清理（其他分支）。

**影响**：
- 失败后磁盘残留 `cred.json`（含未过期 token，权限 0600/目录 0700）、`owner` 锁（可能还有 socket/info 半成品）。
- 长驻 MCP 进程内重试 `startCoordinator` 会在 `acquireOwnership` 处因"锁属于本进程"失败 `coordinator_owned`，直到进程退出后才能作为 stale 锁恢复；凭据文件在成功启动或人工清理前持续存在。
- 跨进程重启场景影响较小（死 pid 会被当作 stale 清理），但启动失败后的残留仍属于清理缺口。

**建议修复**：把 4588 之后直到成功返回前的全部初始化放入 `try { ... } catch (error) { await removeEndpointFiles(paths).catch(() => {}); throw error; }`（或抽取回滚函数同时清理 credential/info/socket/lock 并记录清理诊断），并加失败注入测试覆盖 worktree manager / broker / listen / info 写入四条路径。

### N4（P3 低）accept-collab-platform.mjs source() 漏检 staged 改动

**位置**：`scripts/accept-collab-platform.mjs:16-21`（调用点 65、126）。

**事实（静态）**：
```js
const source = () => {
  command('git', 'diff', '--quiet', '--');
  if (command('git', 'ls-files', '--others', '--exclude-standard')) {
    throw new Error('Use a separate checkout with no untracked files');
  }
  return { head: command('git', 'rev-parse', 'HEAD'), tree: command('git', 'write-tree') };
};
```
- `git diff --quiet --` 只比较工作区与索引，**不检查已暂存（staged）改动**（缺少 `git diff --cached --quiet --`）；`ls-files --others` 只查未跟踪文件。
- 返回的 `tree` 来自 `git write-tree`，会包含已暂存但未提交的内容，因此 `head`（HEAD commit）与 `tree` 不一致且 `tree` 不对应任何已提交提交。已暂存改动能通过"无未提交改动"检查，并被记录为平台验收基线。`source()` 在开始时（65）和结束时（126）各调用一次，两处均同样漏检。

**影响**：原生平台验收证据（Linux/Windows report.json）的源码基线可被已暂存未提交改动污染，证据可复现性/可信度受损（限定为验收脚本证据链，不影响产品运行时）。

**建议修复**：在 `source()` 增加 `command('git', 'diff', '--cached', '--quiet', '--')`（或直接要求 `git status --porcelain` 为空），并校验 `git rev-parse HEAD^{tree}` 与 `git write-tree` 一致。

### N5（P3 低）result workspace 复用路径缺少 baseSha 校验

**位置**：`src/engines/collab/worktrees.mjs:3760`（`registeredBase`）、`3824-3888`（result workspace 复用分支）、`3863`（`validateWorkspaceRecord({..., requireBaseHead:false})`）；对照 `3496-3498`（input worktree 的 `base_changed` 检查）。

**事实（静态）**：
- result workspace 复用时检查了 adapterId、mode、writeScope、inputRefs/gitInputs/dependencies/environment、workspace record 结构与物化输入，但没有比较 `previous.baseSha` 与本次 `registeredBase`（`baseSha || head.stdout.trim()`）。
- 而 input worktree 复用分支在 `3496-3498` 明确检查 `previous.baseSha !== baseSha` → `failure('paused','base_changed', ...)`。两条复用路径守卫不一致。

**影响**：调用方以不同 `baseSha`（或控制根 HEAD 已推进）再次请求同一 node 的 result workspace 时，会静默复用旧基线工作区，记录与执行基线不一致（限定 result workspace 复用路径，未观察到数据损坏路径）。

**建议修复**：在 result workspace 复用处增加 `if (previous.baseSha !== registeredBase) return failure('paused', 'base_changed', 'active result workspace was created from another base')`，并补对应回归用例。

---

## 4. 已核验并排除的候选（不计入缺陷）

1. **facts.mjs `literalGitOptions.env` 被 `trustedGitEnvironment` 过滤**：`src/util.mjs:162-165` 的 `LITERAL_GIT_ENV` 已固定包含 `GIT_NO_REPLACE_OBJECTS:'1'`、`GIT_OPTIONAL_LOCKS:'0'`，且 `trustedGitEnvironment`（`util.mjs:204-213`）最后展开 `...LITERAL_GIT_ENV`；`trustedGitOverrideEnvironment`（`util.mjs:195-197`）虽然丢弃 `facts.mjs:20-25` 传入的同名键，但最终环境仍含同值变量 → 无实际影响。
2. **`TRUSTED_PROCESS_ENV_KEYS`（`util.mjs:171-187`）不含 `GIT_TEMPLATE_DIR` 等**：属本 PR 对 git 子进程环境的白名单收紧，防止宿主环境注入模板 hooks/配置；非缺陷（本地测试因此需显式空模板 + `GIT_CONFIG_GLOBAL`，见 §5）。
3. **`canonicalRuntimeBase`（`platform.mjs:341-390`）首个候选失败即抛、无逐候选容错**：候选列表用于规避 Unix socket 路径长度上限，首个 `mkdir/ensurePrivateDirectory` 失败直接抛错（fail-closed）而非尝试后续候选；属设计取舍，未定级为缺陷（记为改进观察项）。
4. **SBPL 规则次序 / Kimi 与 Codex `authorization_ack` 构造**：静态初查未发现可证实的确定性矛盾（Kimi `adapters/kimi-acp.mjs:2364-2378` 使用 `approval?.nodeId ?? pending.turn.nodeId`；Codex `adapters/codex-app-server.mjs:2099-2113` 使用审批与 turn 绑定字段）；子专家无最终证据，不列为缺陷。
5. **`b535b42` F1–F7 修复与 CI**：当前树确认修复点存在；CI run `50347140845` attempt 3 15/15 success。

---

## 5. 测试与证据

### 5.1 静态门清单

- `node scripts/smoke-collab.mjs --plan`：**15 套 / 932 例**，capabilities 9 组。
- 分布：contract 33、coordinator 214、scheduler 108、managed-initiator 13、adapters 69、boundaries 72、finalize 120、security 7、gate 39、runtime 128、host 23、codex-app-server 28、claude-host 38、kimi-acp 27、kimi-acp-stdio 13。
- v5 报告的 9 项阻断钉住用例名在当前脚本中 9/9 存在；v6 的 916 例与 v5 的 574 例为历史快照数字。

### 5.2 CI（完整绿色证据）

- run `50347140845`（workflow `relay-ci`，event pull_request，head_sha `b535b42`，attempt 3）：conclusion **success**，15/15 jobs 全部 success（含 relay-core / relay-fence / relay-protocol 三平台矩阵、gate-self-test、workflow-hygiene、sqlite 矩阵）。
- `commits/b535b42/check-runs`：15/15 success。

### 5.3 本地并行测试（Node，等价替代 pytest/xdist）

环境修正（仅本地测试进程）：`TMPDIR=/Users/kent/Desktop/projects/relay-mcp/.relay/worktrees/T088/.superpowers/audit-tmp`；`GIT_CONFIG_GLOBAL` 指向空模板 `templateDir` 配置以绕开 MCode 沙箱中 `GIT_TEMPLATE_DIR` 被剥离导致的 Xcode 模板 `EPERM`。以 `xargs -P 4` 并发运行 `node --test scripts/smoke-collab-<suite>.mjs`：

- **全通过（rc=0）**：contract 33/33、adapters 69/69、managed-initiator 13/13、security 7/7、kimi-acp 27/27、kimi-acp-stdio 13/13。
- **部分失败（均可归因 MCode 嵌套沙箱/临时路径限制，非产品回归证据）**：
  - boundaries 65/72（7 失败：嵌套 `sandbox-exec: sandbox_apply: Operation not permitted`、`.gitconfig` EPERM）
  - claude-host 18/38（20 失败：`EPERM mkdir '/private/tmp/relay-ipc-...'` 等）
  - coordinator 125/214 pass、85 fail、4 skip（`/private/tmp/relay-ipc-*` EPERM 等）
  - finalize 101/120 pass、18 fail、1 skip（relay-ipc EPERM、sandbox-exec capability_unavailable、空模板缺 hooks 导致 ENOENT）
  - gate 29/39（10 失败，`scripts/e2e-collab.mjs:2896`，嵌套环境 `xcrun_db` 缓存 EPERM / git init 失败）
  - host 15/23（8 失败，relay-ipc EPERM）
  - runtime 124/128（4 失败，sandbox-exec / relay-ipc EPERM）
  - codex-app-server 26/28（2 失败，sandbox-exec）
  - scheduler 107/108（1 失败，sandbox-exec）
- 全量 `node scripts/smoke-collab.mjs` 本地两次均在 P1 contract 阶段因环境失败（`GIT_TEMPLATE_DIR` 被剥离 / gate 清理剥离 `GIT_CONFIG_GLOBAL` 导致长 TMPDIR 影响截断基线），不作产品回归结论。
- 本地日志：`.superpowers/audit-tmp/logs/`（gitignored，`*.log`、`*.rc`）。

### 5.4 运行时探针证据

- `.superpowers/probe-cancel3.mjs`：N1 主证据（无 stub，真实适配器 `readEvents` + 真实 `reconcilePermissionDecision`，注入真实形状 ack/result/termination 官方事件 → 取消被覆盖、状态复活）输出见 §3 N1。
- `.superpowers/probe-cancel2.mjs`：N1 辅助对照（stub 恢复观测 → 同样复活）。
- `.superpowers/probe-runtime.mjs`：未注入官方事件时取消后重试返回 `effect_unknown`、状态保持 cancelled（`PROVIDER_CALLS 1`），用于界定 N1 触发条件。
- `.superpowers/probe-f2.mjs`：非延迟授权路径 `permission_authorized` 事务带 `receipt=true`，确认 N2 仅限延迟两事务分支。
- 以上探针均位于被 gitignore 的 `.superpowers/`，不进入提交。

---

## 6. 子专家未完成候选（未验证，不作为结论）

五位 `verifier` 子专家均因 Token Plan 2056 中途失败，以下线索缺少最终复现步骤/行号，主审未能在本轮全部复核，仅登记待后续核实：

1. **状态机/存储/权限**：另有线索"transact 末尾 authority cache 写入失败是否影响已提交事务返回语义"（未验证）。
2. **运行时/协调器/worktree**：`session.mjs` / `util.mjs` 既有引擎改动的细节复核（除 env 过滤已排除外，未发现其他具体问题）。
3. **安全围栏/平台/finalize**：Windows 管道关闭未销毁未认证 socket；finalize cleanup 失败后可恢复性（未验证）。
4. **适配器**：Codex 跨 session permission request id 定位/碰撞；Kimi 传输死亡/超时后 zombie 会话与撤销抑制；Kimi `authorization_ack` 的 nodeId 来源；jsonl-rpc 显式 id 用法；并发 `startTurn` 的 activeTurn 守卫（专家称只读探针复现三项，但未留下具体结论与行号，未验证）。
5. **证据链/CI/测试/文档**：契约测试缺口、`--check-p8`、内存构造篡改是否被放行（未验证）。

---

## 7. 限制与遗留人工事项

- 本地 MCode 沙箱禁止嵌套 `sandbox-exec`、`/private/tmp/relay-ipc-*` 写入、`xcrun_db` 缓存写入等，故无法本地跑出全绿；完整门禁证据引用 CI run `50347140845` 15/15。
- 未执行实机验收：Windows 11 x64 与 Ubuntu 24.04 非 root 运行 `node scripts/accept-collab-platform.mjs`（Linux bubblewrap 正例仍缺执行证据，涉及 F4/F6 的 Linux 分支）。
- P8 真实 provider 验收需仓库外私有 profile 与额外授权；`--check-p8` 按设计保持 blocked。
- PR #15 保持 draft/open，未合并；归属人决策。

---

## 8. 交付与约束声明

- 本报告路径：`/Users/kent/Desktop/projects/relay-mcp/.relay/worktrees/T088/docs/04-test/25-audit-pr15-relay-collab-v7.0.md`（新增未跟踪文件，不提交）。
- 本轮未修改仓库任何代码文件，未执行 git add/commit/push、未 checkout/reset/stash；主检出 `/Users/kent/Desktop/projects/relay-mcp` 未触碰。
- 子专家失败情况已如实记录于 §2、§6；探针与日志均位于 T088 worktree 的 `.superpowers/`（gitignored），可按需清理。

---

## 9. 修复与复核记录（基于 `b535b42` 工作树，未提交）

> 说明：§1–§8 保留为审计时快照。以下为本轮在 `/Users/kent/Desktop/projects/relay-mcp/.relay/worktrees/T088` 工作树完成的修复与验证，未执行 commit、push、merge，未触碰主检出。

### 9.1 N1–N5 修复

| 编号 | 状态 | 修复点与回归 |
|---|---|---|
| **N1** | 已修复并复现回归 | `scheduler.mjs` 增加 `canObserveDecision`，并在 `recoveryObservation` 事务中校验取消状态、pending 状态、turn/node 状态、用户、轮次与修订/grant 绑定；迟到授权无法覆盖已提交的节点取消。回归 `late_official_authorization_cannot_reopen_cancelled_node`。 |
| **N2** | 已修复并补齐续作恢复 | `scheduler.mjs` 在 `#finalizeDeferredAuthorization` 同一事务持久化 `intent.receipt` 与 `deferredContinuation` 恢复载荷（`continuationStatus: 'pending'`）。后续续作使用进程身份租约防并发重入，崩溃重试可恢复 managed initiator 动作、worktree capture 及 staging 后中断；最终收据写回后移除 pending 标记。回归 `managed_authorization_survives_interruption_before_initiator_action`、`worktree_authorization_retry_completes_interrupted_capture`、`worktree_authorization_retry_resumes_staged_capture`，并保留并发 capture 时返回 pending 收据且不重复执行的既有回归。 |
| **N3** | 已修复并复现回归 | `coordinator.mjs` 将启动初始化包入清理边界，`removeEndpointFiles` 绑定 process/generation 所有权并校验运行时目录布局；凭据、info、owner 锁与监听 server 在后续 failure 路径均按安全所有权清理。回归 `coordinator_startup_failure_removes_credentials_and_allows_same_process_retry`。 |
| **N4** | 已修复并复现回归 | `scripts/accept-collab-platform.mjs` 改用 `collab-gate-evidence.mjs` 的 `inspectNativeSource`：默认 commit 模式要求 `git write-tree` 等于 `HEAD^{tree}`，阻断暂存改动；仅显式 `--patch-tree <完整树 ID>` 接受补丁模式并核对暂存树。`docs/04-test/24-acceptance-pr15-native-v1.0.md` 同步说明。回归在 `smoke-collab-gate.mjs` 覆盖 staged 与 patch-tree 正反例。 |
| **N5** | 已修复并复现回归 | `worktrees.mjs` 的 result workspace 复用分支新增 `previous.baseSha !== registeredBase` 的 `base_changed` 拒绝。回归在 `smoke-collab-boundaries.mjs` 覆盖默认 HEAD 与显式新 `baseSha`。 |

### 9.2 §6 候选复核与闭环

| 候选方向 | 复核结果 | 修复/证据 |
|---|---|---|
| authority cache 写失败掩盖已提交事务 | 已复现 | `store.mjs` 的 `initializeRun`/`transact` 将派生 cache 写失败局部降级，已同步 ledger 与 boundary 保持权威；回归 `authority_cache_failure_does_not_hide_a_committed_transaction`。 |
| Windows 命名管道关闭被未认证 socket 卡住 | 已修复，待 Windows 实机验证 | `windows-pipe-proxy.mjs` 在 `server.close` 时销毁全部 `trackedSockets`；在既有 Windows 专用集成用例补充空闲未认证客户端断言。本机 macOS 按平台跳过，须由 Windows CI 或用户 Windows 11 实机确认。 |
| completed finalize 清理失败不可恢复 | 已修复并复现回归 | `finalize.mjs` 在返回既有 completed receipt 或 completed operation 时重试已登记 candidate worktree 与 `.candidate-hooks-*` 清理，不改变持久收据；回归 `completed_finalize_retry_recovers_candidate_worktree_cleanup`。 |
| 跨 session 权限 ID 碰撞 | 已修复并复现回归 | `runtime.mjs` 将 pending permission key 按 session 作用域隔离，并保留旧 legacy key 的受限兼容查找。`adapters/registry.mjs` 将 `officialPermissions` 改为按 session 的 `WeakMap`。`adapters/codex-app-server.mjs` 按会话 runtime 与原始 RPC id 精确匹配并保留事件对象身份校验。回归 `runtime_permission_bindings_are_scoped_by_session_for_colliding_provider_ids`、`permission_follow_up_ids_are_scoped_to_each_session_in_the_same_run`、`codex_matches_reused_rpc_ids_to_the_original_session_event`。 |
| 并发 `startTurn` 守卫 | 已修复并复现回归 | `adapters/turn-observations.mjs` 新增带所有权 token 的 turn-start 租约封装，`registry.mjs`/Claude/Kimi 接入；Kimi 超时路径释放旧租约以允许恢复后启动新回合，同时不破坏既有超时/传输代际契约。回归 `cli_concurrent_starts_dispatch_only_one_command`、`claude_concurrent_starts_dispatch_only_one_command`、`kimi_concurrent_starts_dispatch_only_one_prompt`、`codex_concurrent_starts_dispatch_only_one_turn`、`kimi_prompt_timeout_cancels_and_retires_the_stale_transport_generation`。 |
| JSONL-RPC 显式 request id 用法 | 已修复并复现回归 | `adapters/jsonl-rpc.mjs` 校验显式 id 类型并拒绝 pending 重复 id，自动 id 跳过未完成的显式 id，写失败仅清理对应请求。Codex App Server 用例覆盖显式重复、自动 id 与响应归属。 |
| Kimi `authorization_ack` 的 nodeId 来源 | 已修复并复现回归 | `adapters/kimi-acp.mjs` 将 turn 的 `nodeId` 绑定自实际输入节点，并在 acknowledgement 回归中断言 `ack.data.nodeId`。 |
| `--check-p8` / 真实 provider 边界 | 复核保持设计阻断 | `node scripts/e2e-collab.mjs --check-p8` 返回 1，`status: blocked`，`providerRunsStarted: false`，`profileRead: false`，`realAcceptanceEligible: false`，三项能力均 blocked；未读取私有 profile，未启动真实 provider。 |
| `session.mjs` / `util.mjs` 既有改动 | 未发现可复现新增缺陷 | 本轮未改动这两个文件，未新增结论。 |

### 9.3 最终验证结果

- **Gate 清单**：`node scripts/smoke-collab.mjs --plan`：15 suites / **946 cases** / 9 capabilities，digest `1ae4c4ac65671ea9f44e78961a4baf9e9aaf2628e84c8e3c1e254e6e99077f5f`。
- **自检**：`node scripts/smoke-collab.mjs --self-test` passed；`node scripts/e2e-collab.mjs --self-test` passed；`git diff --check` passed；全部改动 JS/MJS 文件 `node --check` passed。
- **串行 `node --test --test-concurrency=1` 套件结果**：
  - contract 33/33、adapters 71/71、managed-initiator 13/13、security 7/7、kimi-acp 28/28、kimi-acp-stdio 13/13、boundaries 72/72、runtime 133/133、scheduler 108/108、gate 39/39、claude-host 39/39、codex-app-server 30/30。
  - coordinator 212 pass / 4 platform skip / 0 fail（216 项）。
  - finalize 120 pass / 1 platform skip / 0 fail（121 项）。
  - host 15 pass / 8 fail（23 项）。8 项失败均由本机 Codex Desktop 常驻的两个 `npm exec @openai/codex-security --mcp` 进程触发 `writer_coverage_unknown` fail-closed 检查（`active relay writers without the current collaboration guard: 64585, 67226`），非产品回归；该 writer 检查按设计不允许为测试放宽。完整 CI 证据仍引用 `b535b42` 的 run `50347140845` 15/15 success。
- **未完成的外部验证**：Windows 11 x64 实机、Ubuntu 24.04 非 root 实机验收仍由用户按约定自行执行；尤其 Windows 命名管道关闭回归在 macOS 本地按平台跳过，必须在 Windows CI/实机验证。P8 真实 provider 与 `--real` 成功路径仍保持 blocked/未授权。
- **变更状态**：本轮修复均保留在工作树，未 commit、未 push、未 merge；主检出 `/Users/kent/Desktop/projects/relay-mcp` 未触碰。
