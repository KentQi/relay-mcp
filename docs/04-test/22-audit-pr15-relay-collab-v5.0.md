---
title: "PR #15 · relay_collab 第 6 轮多专家原子级复审（v5）"
version: "5.0"
status: 完成
created: 2026-12-13
---

# PR #15 · relay_collab v5 复审报告

审计对象：[PR #15](https://github.com/KentQi/relay-mcp/pull/15)，head `5235615a36cf0ffd1223db612f1390731f61fef2`（draft / OPEN / mergeable）。基线 v4 head `4feadf6`。中间 182 个提交，增量 73 文件、+23,156 / -1,641。对照材料为用户提交的 `docs/04-test/21-audit-pr15-closure-v1.0.md`（203 行）。

## 0. 结论

**不可合入。** v4 之后的大批整改多数为真：203 行中 139 行确认 FIXED，140 条“待用户复审”中 95 条确认修复。但仍存在 9 项阻断（安全越界、取消终态覆写、finalize 新回归、审批丢失、重启 rebuild 失效、Windows 全量不可用等），以及 20 余项中危缺陷和验证缺口。对照表把其中至少 20 项标成“已修复待用户复审”，实测为 REMAINING 或 REFUTED：

- **5 项 REFUTED（表称已修复，实测原缺陷仍在）**：F-52、F-53、F-54、N-40、V3-10。
- **15 项 REMAINING**：F-15、F-34、F-42、F-46、F-47、F-62、F-63、F-64、N-21、P-03、U-01、V3-09、V3-13、V3-24.8、V4-19.5。
- 另有 25 项“待复审”实为 PARTIAL（机制部分成立、覆盖面或变体不足）。

终审分布（203 行）：

| 终审 | 数量 | 其中原“待复审” | 其中原“已复核” | 其中原“部分修复” | 原“排除” |
|---|---:|---:|---:|---:|---:|
| FIXED | 139 | 95 | 44 | 0 | 0 |
| PARTIAL | 42 | 25 | 6 | 11 | 0 |
| REMAINING | 15 | 15 | 0 | 0 | 0 |
| REFUTED（缺陷仍在） | 5 | 5 | 0 | 0 | 0 |
| 排除维持 / 重开未解 | 1 / 1 | 0 | 0 | 0 | 2 |

原“已复核”的 50 条中有 6 条降为 PARTIAL：F-16、F-27、F-55、N-10、N-20、N-22。

CI 事实已核：push run `49112118485` 与 PR run `49112124051` 均为 15/15 success，`headSha` 均等于 `5235615`；此前转红的 `relay-core-macos-arm64-node24` 已绿，`relay-collab-gate-self-test` 绿。GitHub Actions 的 Node 20 弃用提示是平台级 warning，不构成本轮失败。

## 1. 审计方法与证据强度

- 10 个独立模块专家：store/coordinator、scheduler、runtime/permissions、adapters、fence/platform、finalize/session、gate runner、CI/inventory、host/contract、横向集成。
- 7 个独立证伪复核员，互不共享结论：围栏四项、CI 自测变异、Git 配置隔离、Kimi 迟到消息、host/gate 四项、finalize 三项、scheduler/runtime 三项。高风险结论至少经过一次独立复现才写入本报告。
- 所有测试与探针在 `/tmp` 克隆或临时目录执行；主仓库与 T088 worktree 未被修改、未运行测试。
- 机械核验（主控）：
  - 对照表 203 行、10 列结构完整；状态分布 = 140 待复审 / 50 已复核 / 11 部分修复 / 2 排除。
  - 表中引用的 **129 个提交 SHA 全部存在，且全部是 head `5235615` 的祖先**。
  - 表中 **224 组 `脚本::用例`** 全部可在源码或 574 条静态清单中找到；其中 15 个协作套件内的用例全部命中 `collab-gate-cases-v1.json`，5 个非协作脚本（worktrees / ci-workflow / compat / windows-core / plugin）的 24 个用例字面量全部存在。
  - 清单为 15 套件、574 用例（v4 为 430）。
- 方法限制：
  - 增量 diff 含中间提交的实现痕迹，最终判定一律以 `5235615` 树为准。
  - 表内不少“修复提交”早于 v4 基线（属历史修复），不是 182 提交增量内的提交；这是归因口径问题，不是造假。
  - 未在 GitHub Actions 真实 runner 上复跑；Windows 专属分支依赖 CI 结果与静态代码路径。
  - 真实 provider（P8）、Linux 生产隔离后端、Windows 11 实机仍无证据，与用户声明一致。

## 2. 阻断项（高）

### V5-01 围栏根含字面 `*` 时可写出围栏根（安全）
- 文件：`src/engines/collab/execution-fence.mjs:350-364`
- 机制：`path.resolve(root, scope)` 整体进入 glob 渲染，根路径中的字面 `*` 被转成 `[^/]*`；`createCollabExecutionFence` 只校验 realpath 与目录身份，不拒绝含 glob 元字符的根。
- 复现（独立复核员，生产 API + sandbox-exec）：根 `.../ws*star`、scope `['src/*']`，写兄弟目录 `.../wsEVILstar/src/escaped.txt` 返回 ok，文件存在。
- 后果：围栏内写入越出工作区根。controlRoot 可合法含 `*`，前置条件可达。
- 对照表：F-53 标“已修复待用户复审”，实测 REFUTED。

### V5-02 已提交取消被迟到 adapter 结果覆写，binding 永久 active
- 文件：`src/engines/collab/scheduler.mjs:4695-4723`（`#markEffectUnknown` 无取消守卫）、`5515-5553`；`src/engines/collab/coordinator.mjs:1071-1078`
- 机制：cancel 已完成（run/turn=cancelled、termination evidence=terminated）后，迟到的 report 被判 `stale_turn`，随后 `#markEffectUnknown` 无条件把 turn 写回 `effect_unknown`、run 写回 `blocked`。协调器结算要求 `run.status==='cancelled'`，于是跳过结算，worktree binding 永久 active；重放 cancel 在 scheduler 层直接返回已提交回执，不修复。
- 复现（独立复核员，真实 worktree binding + 事务边界注入）：cancel 后 `{cancelled:true, runStatus:cancelled, turnStatus:cancelled}`；迟到 report 后 `{runStatus:blocked, turnStatus:effect_unknown, bindingStatus:active, settledAt:null}`。
- 对照表：V3-13 标“已修复待用户复审”，实测 REMAINING。

### V5-03 result 模式 finalize 在含 `scripts.test` 的仓库永久失败（v5 新回归）
- 文件：`src/engines/collab/finalize.mjs:2739-2745`（`createAcceptance` 对 `mode!=='worktree'` 直接 `candidate_acceptance_unavailable`）、`2846-2888`；`src/engines/session.mjs:1626-1634, 1739-1752, 2150-2160`
- 机制：无 doneTask 的维护出场仍执行 `package.json scripts.test` 验收门；result 模式没有冻结 worktree，`createAcceptance` 直接拒绝，finalize 回执 paused。所有重试确定性失败，只能 cancel。
- 复现（独立复核员）：fixture 用 `relay_init preset:minimal` 后提交含 `scripts.test` 的 package.json，生产 `CollabFinalizer` + `collabSessionEnd`：v5 `paused/candidate_acceptance_unavailable`，v4 同场景 `completed`。现有 result 维护用例固定 `preset:'minimal'`（无 package.json）而掩盖。
- 后果：relay-mcp 自身及任何有 `scripts.test` 的仓库，result 协作无法完成。

### V5-04 Kimi 提示超时后复用同一传输/会话，旧回合文本污染新回合
- 文件：`src/engines/collab/adapters/kimi-acp.mjs:2016-2026, 2027-2042, 1320-1339, 1280-1294`；`src/engines/collab/adapters/jsonl-rpc.mjs:461-468`
- 机制：`session/prompt` 超时只发通用 `$/cancelRequest`（ACP 取消应为 `session/cancel`，仅 `cancelTurn` 使用）；失败分支只清 `activeTurn`，transport/session/generation 保留；下一回合被接受，`session/update` 只按 activeTurn 归属，旧回合迟到 chunk 直接 push 进新回合 `runtime.messageChunks`。
- 复现（独立复核员，生产 adapter + 脚本化 ACP peer）：turn1 `turn_timeout/effect_unknown`；turn2 `completed`，结果文本为 `STALE_TURN1_TEXT FRESH_TURN2_TEXT`；`SKIP_STALE=1` 对照为 `FRESH_TURN2_TEXT`。574 清单无“超时→复用→迟到 chunk”组合用例；Codex 有超时关闭 transport 的保护，Kimi 没有。

### V5-05 恢复路径丢弃 decision 之前到达的 sibling 审批
- 文件：`src/engines/collab/runtime.mjs:2030-2034`（`seq > exactAcknowledgement.seq` 过滤）、`2117-2126`；调用点 `scheduler.mjs:1479`
- 机制：同 turn 两个待批请求，批准第一个且 ack 已记后崩溃；重试 authorize 触发 `reconcilePermissionDecision`，readEvents 已返回 sibling，但前置过滤把 decision 之前的 sibling 丢掉，返回 `decision_delivered` 且无 permissionRequests，第二个请求永久 stranded，scheduler 报 `effect_unknown` 阻塞。
- 复现（独立复核员）：sibling(seq 5)+ack(seq 10) → `decision_delivered`、无 pending；ack(10)+sibling(15) → `permission_required`、sibling 在列。
- 对照表：V4-12 标“已修复待用户复审”，实测 PARTIAL（正常 continuation 已修，恢复路径未修）。

### V5-06 Claude daemon 重启后 rebuild 永不触发
- 文件：`src/engines/collab/runtime.mjs:1024-1036`；`src/engines/collab/adapters/claude-permission-host.mjs:49-56, 1354-1360`
- 机制：adapter 返回 `{ok:false,status:'capability_unavailable',result:{code:'native_resume_unavailable'}}`，runtime 只读顶层 `receipt.code`，得到 undefined → `adapter_error`，不进入 rebuild，也不重开会话。
- 复现（独立复核员）：nested 形状 → `adapter_error`；把 code 提到顶层 → `status:rebuild`。具名用例只断言 `result.code`，runtime 侧用例用 synthetic `rebuild_required`，均未覆盖真实 host 形状。
- 对照表：F-15 / V3-09 标“已修复待用户复审”，实测 REMAINING。

### V5-07 Windows 正常退出的 provider 一律被判 effect_unknown（Windows 协作不可用）
- 文件：`src/engines/collab/platform.mjs:603-628`；`src/engines/collab/adapters/registry.mjs:145-175, 309-330`；`src/engines/collab/coordinator.mjs:147-172`
- 机制：coordinator 在 Windows 安装 `RELAY_COLLAB_PROCESS_TREE_*`；child close 后 `completeProcessTree` → `windowsTreeProbe` 读 leader token 得 null，而 `record.exitObservedAt` 全仓库只读不写（仅 platform.mjs:617/624 读取）→ unconfirmable → runner 返回 effect_unknown。
- 后果：Windows 下每个 provider turn 阻塞。CI 的 Windows 作业不含进程树阶段，故 15/15 不能反证。
- 证据强度：代码路径 CONFIRMED；未在 Windows 实机复现。

### V5-08 无 binding / 缺终止证据时 cancel 结算被永久包装成可重试 effect_unknown
- 文件：`src/engines/collab/coordinator.mjs:1080-1086, 1305-1321`；`src/engines/collab/store.mjs:1939-1947`；`scheduler.mjs:3574/3577`
- 机制：settle 抛 `binding_not_found` 或 `cancel_termination_unknown`，被包成 retryable effect_unknown；重放 cancel 因 cancellationCommitted 直接返回回执，不补证据，每次重试重复同一错误。
- 复现（独立复核员，真实 startCoordinator + broker，两场景各重放两次）：缺证据 `cancel_termination_unknown`，无 binding `binding_not_found`，state 不变。
- 对照表：N-21 标“已修复待用户复审”，实测 REMAINING。

### V5-09 resume 不复活确定失败的节点
- 文件：`src/engines/collab/scheduler.mjs:3233-3254`
- 机制：resume 重置列表只含 blocked/waiting/effect_unknown/cancelled-with-evidence，不含 failed；adapter 明确 fail 后 node/turn=failed、run=blocked，显式 resume 返回 blocked/no_runnable_nodes，adapter 零新调用；“revise the plan, resume the node”提示不可执行。
- 复现（模块专家探针）：adapter fail 后 resume，adapter.calls 仍为 1；引用用例 seed 的是 blocked 而非 failed。
- 对照表：F-42 标“已修复待用户复审”，实测 REMAINING。

## 3. 重要（中）

### V5-10 CI 契约自测只保护 gate job，其它 job/step 可被静默禁用
- 文件：`scripts/smoke-ci-workflow.mjs:139-171, 198-233`；`scripts/collab-gate-evidence.mjs` 的 `evaluateRequiredWorkflowJob` 仅用于 `collab-gate-self-test`（smoke-ci-workflow.mjs:76-79）
- 复核：基线 10/10；给 core job 加 `if: false`、给 collab-protocol 或 collab-fence 的 step 加 `if: false`，自测仍 10/10 全绿。删除 core 的 Windows include 行、给 gate 全量 step 加 `if: false` 则会被抓（阳性对照）。`matrix.exclude` 向量被证伪：include-only 矩阵按 GitHub 语义仍运行。
- 后果：Windows/协议/围栏套件可被静默移除或跳过，required check 空跑。

### V5-11 工作流契约守卫可被 YAML 引号键绕过
- 文件：`scripts/collab-gate-evidence.mjs:875-909`
- 复核：step/job 级 `'if': false`、`"if": false`、`'continue-on-error': true`、`"continue-on-error": true` 共 6 个引号变体全部 `ok:true`；3 个未引号变体被拒。PyYAML 6.0.3 解析同一变异文件确认引号键语义生效。守卫是行式正则，不是 YAML 解析。
- 对照表：V3-22 / V4-14 标“已修复待用户复审”，实测 PARTIAL。

### V5-12 全局 Git 配置被整体切断（v5 新回归）
- 文件：`src/util.mjs:192-193, 335-336`
- 复核（隔离 HOME，v4 vs v5）：v5 强制 `GIT_CONFIG_GLOBAL=/dev/null` + `GIT_CONFIG_NOSYSTEM=1`，删除 v4 的 `process.env` 继承。
  - 全局 `core.excludesFile` 失效：v4 `gitStatusPaths=[]`，v5 列出被全局忽略的文件；v4 `add -A` 暂存为空，v5 暂存该文件；`session.mjs:2966` 的 `add -A` 可把本应忽略的产物带进提交。
  - 全局身份不可见：v4 `gitIdentityArgs=[]`，v5 返回 `-c user.name=relay-bot`；自动提交作者从用户身份变为 `relay-bot`。
- 后果：所有 init/session_end/restructure/rescue 自动提交作者与忽略规则被改变；全局签名配置同时被忽略。

### V5-13 `[include]` 引入的 filter 不会被禁用
- 文件：`src/util.mjs:264-277`
- 复核：`git config --local` 默认不展开 `[include]`；被引入文件定义 required filter 时 `disabledFilterArgs` 返回 []，`git add` 执行 filter 命令并创建 marker；直接写在 `.git/config` 的 filter 则被正确禁用。
- 性质：不是 v4→v5 回归，是 v5 新防护覆盖不完整。嵌套 root 的同类问题被证伪为当前流程不可达（`isGitRepo` 闸门挡住自动提交），仅留函数级注释与实现不符的隐患。

### V5-14 `autoCommit:false` 的 result finalize 永久卡 publishing，重试污染 LOG
- 文件：`src/engines/collab/finalize.mjs:2846-2921, 2985-2998`；`src/engines/session.mjs:2962, 3045`
- 复核：三次回执均 `paused/invalid_publish_evidence`；durable `state.finalize` 依次 `publishing attempts=1/2/3`，`lastError=null`；LOG 从 14→17→20→23 行，每次追加一条未提交维护摘要；cancel 返回 `effect_unknown/publish_in_progress`，永不发布。
- 对照表：F-34 标“已修复待用户复审”，实测 REMAINING。

### V5-15 失败 finalize 的 invalidate 命中新冻结候选
- 文件：`src/engines/collab/finalize.mjs:1117-1131, 2612-2616`
- 复核：candidate-1 paused 后冻结并确认 candidate-2（成为 currentCandidateId），用 candidate-1 旧参数重试 → 回执 `candidate_changed`，但 candidate-2 被置 invalidated，`currentCandidateId=null`。
- 对照表：F-46 标“已修复待用户复审”，实测 REMAINING。

### V5-16 `state.finalize` 失效后永不清除，新 finalize 永久冲突
- 文件：`src/engines/collab/finalize.mjs:1610-1641, 1197-1203`
- 复现：旧 intent invalidated 后冻结并确认新候选，再次 finalize → `paused/finalize_conflict`；该 run 永远无法发布新候选，只能取消换 run。表中的 persistent intent 用例只恢复同一 finalizeId。
- 对照表：F-47 标“已修复待用户复审”，实测 REMAINING。

### V5-17 SBPL 双重转义与混合 scope 渲染错误（fail-closed）
- 文件：`src/engines/collab/execution-fence.mjs:296-300, 352-362`
- 复核：scope `src/*.mjs` 生成两个反斜杠的 `.mjs` 正则，写 `src/a.mjs` 被 sandbox 拒绝；单层转义对照可写。scope `src/*/**` 被 `endsWith('/**')` 分支渲染成字面 subpath，协议 `collabWriteScopeAllows` 允许 `src/foo/bar.txt` 但 sandbox 拒绝。
- 性质：合法写入被拒（fail-closed），协议与围栏不一致；不是越权。
- 对照表：F-52 / F-54 标“已修复待用户复审”，实测 REFUTED（原缺陷仍在）。

### V5-18 result 模式的 OS 围栏 scope 固定 `['**']`，node.writeScope 被忽略
- 文件：`src/engines/collab/worktrees.mjs:2666-2677, 2733-2739, 2871-2880, 2896`；`src/engines/collab/runtime.mjs:566-578, 598-612`
- 复核：manager/fence 均 `['**']` 时，node 声明 `['src/**']` 或 `['docs/**']` 都 `ok=true`；只有 manager 与 fence 不一致才报 `session_fence_mismatch`。所称“scheduler/manager/fence 交叉校验”不存在；权限时点确有 participant/node/fence 交集，但 OS 围栏层不消费 node scope。
- 对照表：N-40 标“已修复待用户复审”，实测 REFUTED。

### V5-19 writer inventory 仍把查看器误判为 Relay writer
- 文件：`src/engines/collab/coordinator.mjs:283-311`；`src/engines/collab/store.mjs:1534-1607, 1728-1742`
- 复核：`tail -f /dev/null <root>/src/index.mjs`（cwd 在仓库外）被列入 inventory，`startCoordinator` 抛 `writer_coverage_unknown`，协作无法启动。具名用例只 spawn node 入口进程。
- 对照表：U-01 标“已修复待用户复审”，实测 REMAINING。

### V5-20 taskless rescue takeover 绕过活跃绑定根写守卫
- 文件：`src/engines/rescue.mjs:1085-1092, 2482-2496`；`src/engines/collab/store.mjs:2110-2131`
- 复核：T003 活跃 binding 下，`state.task=''` 的 takeover 以 task='' 调 `checkLegacyWriter`，只匹配 `record.task===''` 的 binding（worktree binding 必有 task）→ allowed；实测写入 `controlRoot/TASKS.md`。`task:'T003'` 则正确返回 `managed_binding_active`。
- 对照表：V3-24.8 / V4-19.5 标“已修复待用户复审”，实测 REMAINING。

### V5-21 跨卷搬迁/备份恢复后所有 run 永久 ambiguous
- 文件：`src/engines/collab/store.mjs:919-944`
- 复现：`cp` 整仓到新路径后删原路径（dev/ino/birthtime 全变），checkLegacyWriter 返回 `durable_run_authority_ambiguous`，claim/session_end/sync 全被拒；无产品内恢复路径。
- 对照表：V4-04 标“已修复待用户复审”，实测 PARTIAL（同 inode rename 已放行）。

### V5-22 reclaimer 清理标记自锁死（新回归）
- 文件：`src/engines/collab/store.mjs:590-606, 647-665`
- 复现：进程在 `link(cleanup)` 后、`unlink(reclaim)` 前被 SIGKILL；后续恢复对同名 `.reclaim.cleanup-<hash>` 得 EEXIST 返回 false，循环 100 次后 `run_recovery_incomplete`，该 run 的 withRunLock 永久无法自动恢复（手动删标记可解）。
- 影响：崩溃恢复路径本身制造新的不可恢复态。

### V5-23 崩溃恢复无法回收 leader 已死但进程组存活的树
- 文件：`src/engines/collab/platform.mjs:631-669, 681-719, 721-802`；`coordinator.mjs:1664-1681`
- 机制：leader 退出而孙进程存活 → inspect 返回 unconfirmable，reclaim 不 kill，recovery 记 preserved → coordinator 启动抛 `process_tree_recovery_incomplete`。
- 后果：孤儿进程常驻，协作需人工清理才能启动。

### V5-24 私有 endpoint 基目录未校验属主/模式
- 文件：`src/engines/collab/platform.mjs:128-162, 66-86`；`coordinator.mjs:100-123`
- 机制：Linux 默认 `os.tmpdir()/relay-collab-coordinator` 为固定名，先创建者拥有；只对子目录做 lstat/chmod，属主可在检查后 rename 子目录。
- 后果：本地 DoS / 路径替换；credential 有 assertPrivateFile/ownerUid 兜底，未证跨用户冒充。

### V5-25 R-02 排除前提失效：artifact 内容已被物化，且存在 realpath→readFile TOCTOU
- 文件：`src/engines/collab/worktrees.mjs` 的 artifact descriptor reader、durable artifact reader、`recordArtifact`/`verifyArtifact`
- 事实：v5 新增 artifact-bytes 内容物化（写 `.relay/collab/<run>/artifact-bytes/<id>.blob`，0400），原排除依据“只存摘要与长度、生产不物化内容”不再成立；`recordArtifact`/`verifyArtifact` 在 realpath 校验后按路径 readFile，节点可在窗口内替换 symlink，以宿主权限读取同 UID 任意文件并把内容写入 artifact store。
- 现有边界用例只测静态 symlink/hardlink，无竞态。
- Task 9A 裁决：R-02 保持 reopened/unresolved。它已重新纳入威胁模型，但尚未取得原生 Linux capability-ready 正例，不能再次关闭或称为不可达。
- 实现边界：file content 只允许使用 dirfd-relative atomically-bound open。Linux 上将 `/proc/self/fd/<dirfd>/<child>` 作为 anchored 路径逐层打开目录和叶节点，并保持 parent/child fd；不再使用 pathname leaf open 后做事后 identity 证明。
- 当前平台：macOS 与 Windows 没有这一 Node primitive，file artifact 注册、durable file verification 与 legacy metadata-only file verification 均以 `artifact_read_capability_unavailable` fail closed，绝不物化 bytes。Git artifact 继续可用。
- 证据：Darwin 已确定性验证 pathname 对象替换直接 fail closed；注入式 capability seam 覆盖安全正例、metadata-only verification 和 durable parent swap 命中实际 `openFileAt` authority。原生 Linux `/proc/self/fd` 正例仍需在 Linux runner 取得后才可解除 R-02。
- 测试矩阵：所有 file artifact 正例按能力分支。安全原语可用时走 anchored seam 成功路径；no-UID/Windows 条件下显式断言 `artifact_read_capability_unavailable` 且无 artifact registry/durable bytes。Node 26 Darwin 正常矩阵与 no-UID 模拟均为 `67/67`。
- 兼容口径：metadata-only 文件记录仅在 capability 可用的平台保持兼容；在 macOS/Windows 当前同样 blocked。

### V5-26 Codex 序列化恢复在默认配置必然失败
- 文件：`src/engines/collab/adapters/codex-app-server.mjs:1457, 1728, 2077`；`runtime.mjs:812, 1963-1967, 1986`
- 机制：scheduler 传 `sessionId: participant.sessionRef || null`，全仓无默认 sessionRef；ack.data.sessionId=null；恢复时要求 `data.sessionId && data.sessionId===expected`，永久不匹配 → `permission_recovery_mismatch`。
- 复核：删除原绿用例中的 `sessionId` 后，该用例失败于 `permission_recovery_mismatch`；Claude/Kimi 用 officialRef，默认路径通过，Codex 例外。
- 对照表：V4-18.3 标“已修复待用户复审”，实测 PARTIAL。

### V5-27 registry EPIPE 仍伪造 exited:true
- 文件：`src/engines/collab/adapters/registry.mjs:301-308, 184-241`
- 复现：未注册 process-tree 时关闭 fd0，21ms 返回 `exited:true`、`exitCode:null`，子进程仍存活（childAlive=true）。
- 对照表：V3-16 标“已修复待用户复审”，实测 PARTIAL。

### V5-28 Codex cancelTurn 终止超时仍残留 activeTurn/transport
- 文件：`src/engines/collab/adapters/codex-app-server.mjs:2219-2233`
- 机制：turn/interrupt 成功但 continuationTimeoutMs 内无 terminal 时，只置 effect_unknown，不清 activeTurn、不关传输；后续 startTurn 永远 `turn_in_progress`，只能 closeSession。
- 对照表：F-23 的 startTurn 超时已修，cancelTurn 变体未修、无用例。

### V5-29 N-31 生产 runNodeTest/offline gate 失败路径仍无测试
- 文件：`scripts/smoke-collab.mjs:291-417, 1078-1169`
- 事实：runnerIntegrity 全部来自 `runFixtureSuite` 自实现 spawn/超时/回收；`gate_production_runner_negative_evidence_is_mandatory` 只读 JSON。改坏生产 runNodeTest 的 cleanup/timedOut/evidence 分支，全部测试仍绿。

### V5-30 F-68 的 node-test 全门分支只由 plan 字面量自证
- 文件：`scripts/smoke-collab.mjs:116-117, 1577-1585`；`scripts/smoke-collab-gate.mjs:1130-1136`；`.github/workflows/ci.yml:196`
- 事实：无测试以真实 `NODE_TEST_CONTEXT` 运行 `node --test scripts/smoke-collab.mjs` 并断言全门测试/用例数；只有 plan 字面量与参数拒绝。把 nodeTestMode 分支换成两个小测试仍 exit 0。

### V5-31 V3-19 预算回归空转
- 文件：`scripts/smoke-collab-gate.mjs:1015-1023`；`scripts/smoke-collab.mjs:1332-1341, 1365`
- 事实：具名用例用 1ms 预算在首套件前就 expired，未覆盖“每个套件使用剩余预算、启动前预留清理”；把 `Math.min(suiteTimeoutMs, remaining())` 退回固定值，测试仍绿。

### V5-32 N-29 具名 cleanup 用例不触达生产路径
- 文件：`scripts/smoke-collab-gate.mjs:220-264`；生产调用点 `scripts/smoke-collab.mjs:1084-1100`
- 事实：两个具名用例直接构造合成对象调 `evaluateProcessCleanup`，生产调用点未被它们引用；只有 self-test 的 `timed_out_suite_reaps_descendants` 能发现生产回归。

### V5-33 V4-15 的 I/O 成本仍随历史线性增长
- 文件：`src/engines/collab/store.mjs:1196-1221`
- 事实：进程内复检 replayed=0，但每次仍重读并哈希全部已提交字节；实测 0/100/1000 个已完成 run 复检约 0.2/20/197ms。表内已自述，维持 PARTIAL。

## 4. 提示（低）

- L-01 F-62 临时文件泄漏仍在：`store.mjs:259-275, 2598-2622`；同形态 `coordinator.mjs:205-221`、`platform.mjs:513-545`。ENOSPC 注入实测 boundary/artifact 两处 tmp 泄漏；表称已修复不成立。
- L-02 Kimi `closeSession` 在传输退出未证明时仍报 closed 并清空代次：`kimi-acp.mjs:2446-2450`、`jsonl-rpc.mjs:436-442`；与 probe 路径的 cleanup 口径不一致。
- L-03 Kimi `openSession` 在 session/new 成功后选模失败会遗留 provider 会话：`kimi-acp.mjs:1649-1671`。
- L-04 probe 失败/清理失败会全局撤销 capability，波及并存生产会话：`kimi-acp.mjs:1527-1534, 1598-1606, 395-404`。
- L-05 JSONL 写超时被报成 `rpc_closed` 而非 `write_timeout`：`jsonl-rpc.mjs:158-178, 460-489`。
- L-06 CLI registry 传输仍按块 `toString('utf8')`，多字节字符被撕裂：`registry.mjs:269-276`；可达性受 host 不安装 CLI adapter 限制。
- L-07 Claude host `pendingPermissions` 只增不删（存量）：`claude-permission-host.mjs:601, 723, 1056, 1642`。
- L-08 `releaseApprovalBinding` 是死代码，审批消费后 Map 不清理：`runtime.mjs:685-694, 696-721`；V3-15 的“消费时清理”未实现。
- L-09 `decision_delivered` 之后的再次 authorize 会重新进入 dispatch：`scheduler.mjs:1582-1627, 1684-1903, 2019-2049`；当前适配器守卫阻止了真实重复副作用，状态可循环重试（PLAUSIBLE）。
- L-10 N-35 hooks 清理仅 `.catch(()=>{})` 吞错，无“有界上报”，用例未注入 rmdir 失败：`finalize.mjs:672-685`。
- L-11 precommitCheck 后的分支头漂移窄竞态可留下错误父提交的 marker 并循环 effect_unknown：`session.mjs:2513-2563`；`finalize.mjs:2292-2301, 2389-2434`（PLAUSIBLE）。
- L-12 darwin 进程 start token 为秒级 `ps lstart`，同一秒内 PID 复用会误判 alive：`platform.mjs:474-489`；`store.mjs:501-521`（转 run_busy，非双写）。
- L-13 preparing worktree 允许同 task 的 legacy claim/exit（V4-01 修复的副作用）：`store.mjs:1362-1364, 2127-2151`；`coordinator.mjs:925-1008`（PLAUSIBLE）。
- L-14 `gateNonceBinding` 近恒真，gate 证据未被 e2e 消费：`smoke-collab.mjs:583-617, 1525-1575`；`e2e-collab.mjs:1243-1385, 6888-6892`。
- L-15 source binding 生产者/消费者无交叉验证，`trackedClean` 实际包含 untracked/ignored：`smoke-collab.mjs:1175-1209, 1211-1321`；`smoke-collab-gate.mjs:502-567`。
- L-16 `verify` 修复提示仍写“40 位 hex”，SHA-256 仓库需要 64 位：`src/engines/verify.mjs:406, 490`。
- L-17 CLI 对 `relay_collab` 跳过未知键校验，与 CONTRACT.md:513 矛盾：`src/cli.mjs:148`。
- L-18 N-26 用例用 `skipRelease` 而非真正抛错的 release，未直接覆盖 catch 分支：`store.mjs:756-769`。
- L-19 F-57 单 run 损坏仍折叠为 `durable_run_authority_ambiguous`（message 保留内因），用例正则未校验 inner code：`store.mjs:2096-2101`。
- L-20 归因/覆盖备注：F-24/F-25 所引用例并不测试声明点（实际覆盖在 `kimi-acp.mjs:373-452` 与 stdio:430-487）；F-60 的修复提交归因错误；F-33/V3-24.9/V4-19.6 的具名用例均为 task-less；F-50/P-02/U-03 存在交叉覆盖缺口；F-69/F-70/N-45 等多项引用提交早于 v4 基线。

## 5. 非 FIXED 声明逐条终审

### 5.1 REFUTED（表称已修复，实测原缺陷仍在）

| 案号 | 终审 | 关键证据 |
|---|---|---|
| F-52 | REFUTED | SBPL 双重转义，`src/*.mjs` 合法写被 sandbox 拒绝；单层转义对照可写 |
| F-53 | REFUTED | 根含字面 `*` 时写兄弟目录成功（安全越界） |
| F-54 | REFUTED | `src/*/**` 协议允许、sandbox 拒绝 |
| N-40 | REFUTED | result 模式 expected=manager 回填的 `['**']`，node.writeScope 被忽略 |
| V3-10 | REFUTED | custody 仍由 adapter 静态属性 `fenceCustody:'context'` 或自声明 `fenceEnforced:true` 授权；fixture adapter 不消费 fence 仍通过 |

### 5.2 REMAINING（15）

| 案号 | 终审 | 关键证据 |
|---|---|---|
| F-15 | REMAINING | rebuild code 形状不匹配，runtime 只读 receipt.code → adapter_error（复核） |
| F-34 | REMAINING | autoCommit:false 永久 publishing，重试追加 LOG（复核） |
| F-42 | REMAINING | resume 重置列表不含 failed，adapter 零新调用 |
| F-46 | REMAINING | invalidate 命中新冻结 candidate（复核） |
| F-47 | REMAINING | state.finalize 无清除路径 → 永久 finalize_conflict |
| F-62 | REMAINING | ENOSPC 注入泄漏 tmp（boundary/artifact） |
| F-63 | REMAINING | 成功 invoke 不删连接，Map 随调用累积 |
| F-64 | REMAINING | participantId `__proto__` 被接受，run 空转到 turn_budget_exhausted |
| N-21 | REMAINING | 无 binding/缺终止证据 → 永久 retryable effect_unknown（复核） |
| P-03 | REMAINING | registry 仍按 stderr 文本匹配 auth 撤销，无健康输出对照 |
| U-01 | REMAINING | `tail <root>/src/index.mjs` 被误判 writer，startCoordinator 阻塞（复核） |
| V3-09 | REMAINING | 同 F-15 |
| V3-13 | REMAINING | 迟到 report 覆写已提交取消，binding 永久 active（复核） |
| V3-24.8 | REMAINING | taskless rescue takeover 绕过根写守卫（复核） |
| V4-19.5 | REMAINING | 同 V3-24.8 |

### 5.3 PARTIAL（42）

| 案号 | 终审 | 缺口 |
|---|---|---|
| F-01 | PARTIAL | macOS 三类负向实跑；Linux/Windows 生产后端无证据 |
| F-02 | PARTIAL | 伪造 fence 零 spawn；真实 Codex 通道未跑 |
| F-03 | PARTIAL | 传输前校验零 spawn；真实 Kimi 未跑 |
| F-16 | PARTIAL | jsonl 已用 StringDecoder；具名用例无跨块多字节；registry CLI 仍按块解码 |
| F-23 | PARTIAL | startTurn 超时已清；cancelTurn 超时仍泄漏 activeTurn/transport |
| F-27 | PARTIAL | jsonl 不伪造退出；registry 无 process-tree 时仍伪造 exited:true |
| F-45 | PARTIAL | 锁定字段齐全；发布期新冻结无用例，freezeCandidate 无 publishing 守卫 |
| F-50 | PARTIAL | SHA-256 单元链通过；worktree collab 真实发布未交叉覆盖 |
| F-55 | PARTIAL | 空/重复/skip 有回归；todo 无端到端，fixture todo 模式死代码 |
| F-68 | PARTIAL | node-test 全门分支只由 plan 字面量守护 |
| N-02 | PARTIAL | 预检可达；真实成功路径被 realAcceptanceEligible:false 阻断 |
| N-10 | PARTIAL | 省略回显仍接受 `session.fenceEnforced===true` 自声明 |
| N-14 | PARTIAL | 控制根 T088 仍 `[~]`，无完成提交/LOG |
| N-18 | PARTIAL | 结算靠客户端同 requestId 重放，无持久 settle 意图/启动扫描 |
| N-20 | PARTIAL | 叶子 symlink 拒绝；无 tempRoot/workspace 为 symlink 的具名用例 |
| N-22 | PARTIAL | rescue 证据用例实为 relay_claim；capture/checkpoint 仍受任何活跃绑定阻断 |
| N-28 | PARTIAL | dry-run 不查 guard，也不提示 confirm 会因 active binding 被拒 |
| N-29 | PARTIAL | 具名 cleanup 用例传合成对象，未走生产 runNodeTest |
| N-30 | PARTIAL | Server 2025 CI 通过；Windows 11 未验，生产 junction cleanup 未驱动 |
| N-31 | PARTIAL | runnerIntegrity 走 runFixtureSuite；生产 runNodeTest 失败路径无测试 |
| N-35 | PARTIAL | hooks 清理仅 catch 吞错，无有界上报，未注入失败 |
| N-38 | PARTIAL | dev/ino/birthtime 联合校验；用例只篡改记录 birthtime，未真实复现 inode 复用 |
| P-02 | PARTIAL | diff-tree 分支未被具名用例执行 |
| U-03 | PARTIAL | expectedHead 锁定；无分支头漂移用例，precommitCheck 后窄竞态存在 |
| V3-06 | PARTIAL | 离线 fail-closed；真实 allow/egress 无 P8 证据 |
| V3-12 | PARTIAL | deny 无 sibling 收敛；deny+待决 sibling 仍 effect_unknown |
| V3-15 | PARTIAL | close/rebuild 清理通过；审批消费时清理未实现 |
| V3-16 | PARTIAL | registry EPIPE 仍伪造 exited:true |
| V3-17 | PARTIAL | runtime 用例仍用 portable/no-op fence；Linux 生产后端缺 |
| V3-19 | PARTIAL | 预算回归空转（1ms 在首套件前过期） |
| V3-22 | PARTIAL | 未引号变体已拒；引号键可绕过 |
| V3-23 | PARTIAL | 缺字段 capability+fail-closed；NFS/SMB 未测，真实修复提交未列 |
| V4-04 | PARTIAL | 同 inode rename 放行；跨卷 cp/mv 后永久 ambiguous |
| V4-12 | PARTIAL | 正常 continuation 已修；reconcile 丢弃 decision 前 sibling |
| V4-14 | PARTIAL | 同 V3-22 |
| V4-15 | PARTIAL | 进程内复检 0 重放；磁盘 I/O 仍线性 |
| V4-18.3 | PARTIAL | Claude/Kimi 默认通过；Codex 默认 sessionId=null 恢复必失败 |
| PL-1 | PARTIAL | 固定矩阵与 CI_RUNNER 隔离；ruleset/required 提升无仓库载体 |
| PL-3 | PARTIAL | macOS 三类负向实跑；Linux/Windows blocked |
| PL-5 | PARTIAL | Server 2025 原生 core 通过；Windows 11 无证据，且 Windows provider 受 V5-07 阻断 |
| PL-7 | PARTIAL | 文档已限定 Windows；Windows 协作仍不可用 |
| PL-9 | PARTIAL | 逐案列命令；证据列自指，双根验收仍挂 N-14 |

### 5.4 排除项

| 案号 | 终审 | 说明 |
|---|---|---|
| R-01 | 排除维持 | 未新增跨身份 token 通道；同 UID 主动伪造仍在威胁模型外 |
| R-02 | 重开，未解决 | v5 已物化 artifact 内容；Linux dirfd authority 已实现但尚无原生 capability-ready evidence，macOS/Windows file bytes blocked |

## 6. FIXED 清单（139）

按模块分组，均经代码核对；带具名用例的已在克隆中实跑（除 Windows 专属）。

- store/coordinator（19）：F-29、F-30、F-31、F-35、F-36、F-57、F-61、N-07、N-08、N-09、N-17、N-23、N-25、N-26、V3-01、V4-01、V4-05、PL-2、PL-4。
- scheduler（22）：F-32、F-37、F-38、F-39、F-41、F-44、N-04、N-05、N-06、N-24、V3-03、V3-05、V3-24.2、V4-03、V4-06、V4-07、V4-08、V4-09、V4-10、V4-11、V4-18.1、V4-19.1。
- runtime/审批（20）：F-11、F-12、F-13、F-14、F-22、F-43、V3-02、V3-04、V3-07、V3-08、V3-11、V3-24.1、V3-24.13、V4-02、V4-16、V4-18.2、V4-18.4、V4-18.5、V4-18.6、V4-19.10。
- adapters（11）：F-17、F-19、F-20、F-21、F-24、F-25、F-26、F-28、N-12、V3-14、V4-17。
- fence/platform（3）：F-51、N-11、N-39。
- finalize/session（19）：F-33、F-48、F-49、N-13、N-34、N-36、N-37、N-41、U-02、P-01、V3-24.9、V3-24.10、V3-24.11、V4-19.6、V4-19.7、V4-19.8、PL-8、F-59、F-60。
- gate（14）：F-56、F-66、F-67、N-01、N-15、N-16、N-27、N-32、V3-18、V3-20、V4-19.4、V3-24.6、V3-24.7、V4-19.3。
- CI/inventory（17）：F-69、F-70、P-04、N-03、N-19、N-33、N-43、N-44、N-45、N-46、V3-21、V3-24.4、V3-24.5、V3-24.12、V4-13、V4-19.2、V4-19.9。
- host/contract（14）：F-04、F-05、F-06、F-07、F-08、F-09、F-10、F-18、F-40、F-58、F-65、V3-24.3、PL-6、N-42。

## 7. FIXED 但证据/归因有保留

- F-17：具名用例名与声明不符，实际覆盖在 `claude-host.mjs:440-511`；机制成立。
- F-24/F-25：所引用例不测“关闭最后会话重置缓存”/“probe 与生产传输区分”，强覆盖在其他用例（`kimi-acp.mjs:373-452`、stdio:430-487）。
- F-57：单 run 损坏仍折叠为 `durable_run_authority_ambiguous`，用例正则未校验内因。
- N-08：reclaimer 恢复本身成立，但同路径新增 V5-22 自锁死。
- N-23：darwin token 秒级；Windows 仅合成验证。
- N-26：用例用 skipRelease，未直接覆盖 finally 抛错分支。
- F-66/N-27：`gateNonceBinding` 近恒真，self-test 计数有漏算。
- F-69/F-70/N-45/V4-19.4/V3-24.7：机制在 head 成立，但多项引用提交早于 v4 基线；“三版 Node 各三轮”无仓库产物。
- F-33/V3-24.9/V4-19.6：具名用例均 task-less，带 task 变体无用例。
- F-50/P-02/U-03：SHA-256、diff-tree、分支漂移的交叉覆盖缺口。
- F-60：修复提交归因错误（实现与用例在 4feadf6 已存在）。
- N-13/V3-24.10/V4-19.7：contract 用例只测夹具 helper，生产修复在 rescue/session。
- F-45：freezeCandidate 无 publishing 守卫，发布期新冻结无实测。
- N-22：rescue 路径无具名用例，证据用的是 relay_claim。
- F-29/F-30 等：引用提交多为 v4 前历史修复，属“已入树”而非本轮增量。

## 8. 长期边界与验收状态

- **P8 真实三端验收仍未授权**：本轮只有离线假端与合成证据；真实 provider、`--real`、凭据、私有 profile 均未运行。E1–E3、P1、C1 与六向派发/对话矩阵无真实证据。
- **Linux 生产隔离后端未实测**：代码只有 macOS sandbox-exec；Linux/Windows 一律 capability_unavailable（fail-closed）。Linux 生产 candidate/writer 保持 blocked。
- **Windows 11 实机无证据**：Server 2025 CI 的 15/15 不能替代 Windows 11；且 V5-07 表明 Windows provider turn 当前不可用。
- **Windows 私有 endpoint DACL 未证**：named-pipe DACL/owner/non-local connection/handle inheritance 均无原生证据，生产私有 endpoint 保持关闭。
- **自行 `setsid` 脱组后代**：仍无整树死亡证据；V5-23 进一步表明 leader 死后组存活时恢复会失败关闭。
- 控制根仅既有 R12 警告；CI 另有 GitHub Actions Node 20 弃用提示。T088 保持 `[~]`，PR 保持 draft。

## 9. 建议整改顺序

1. **先修 9 项阻断**：V5-01（围栏根元字符/转义）、V5-02（取消终态守卫）、V5-03（result finalize 验收路径）、V5-04（Kimi 超时隔离）、V5-05（恢复保留 sibling）、V5-06（rebuild code 归一）、V5-07（Windows exit 观测）、V5-08（settle 缺证据恢复）、V5-09（failed 节点 resume）。
2. 再修中危中的“永久锁死/错误终态”类：V5-14、V5-15、V5-16、V5-20、V5-21、V5-22、V5-23、V5-26、V5-27。
3. 安全与验证面：V5-25（R-02 重开，等待 Linux capability-ready 正例）、V5-17/V5-18（fail-closed 与 scope 一致性）、V5-10/V5-11（CI 自测语义化 + YAML 解析）、V5-12/V5-13（Git 隔离取舍）。
4. 覆盖缺口：V5-29、V5-30、V5-31、V5-32 及 §7 的具名化补强。
5. 修完后按同一分片再做一轮独立复核；P8 三端验收另行授权。

## 10. 证据与文件位置

- 本报告：`docs/04-test/22-audit-pr15-relay-collab-v5.0.md`（T088 executionRoot 内，未跟踪、未提交）。
- 用户对照表：`docs/04-test/21-audit-pr15-closure-v1.0.md`（head 内已跟踪）。
- 上轮报告：`docs/04-test/20-audit-pr15-relay-collab-v4.0.md`（主仓库）。
- 复现树：v5 `/tmp/relay-pr15-v5`；v4 `/tmp/relay-pr15-v4`；增量 diff `/tmp/relay-pr15-v5-delta.diff`。
- 本轮未修改任何代码、未运行项目全量测试、未提交。

## 11. 终态（2026-12-15）

验证树：`relay/T088` @ `acc7dd2`（已合并 `7ded2c3`）。每项列出钉住该缺陷的具名用例，均已在本地通过。

| 编号 | 处置 | 回归用例 | 套件 | 结果 |
|---|---|---|---|---|
| V5-01 | 已修 | `fence_treats_root_metacharacters_and_glob_scope_as_literal_paths` | `smoke-collab-boundaries.mjs` | 通过 |
| V5-02 | 已修 | `committed_cancel_ignores_a_late_adapter_report` | `smoke-collab-scheduler.mjs` | 通过 |
| V5-03 | 已修 | `result_maintenance_executes_scripts_test_from_captured_control_root`、`result_maintenance_red_scripts_test_blocks_publication_without_log_write` | `smoke-collab-finalize.mjs` | 通过 |
| V5-04 | 已修 | `kimi_prompt_timeout_cancels_and_retires_the_stale_transport_generation` | `smoke-collab-adapters.mjs` | 通过 |
| V5-05 | 已修 | `recovery_with_provider_cursor_delivers_unconsumed_sibling_without_replaying_consumed_request`、`kimi_recovery_with_production_cursor_delivers_unconsumed_sibling` | `smoke-collab-runtime.mjs` | 通过 |
| V5-06 | 已修 | `runtime_resume_rebuilds_from_a_nested_claude_native_unavailable_code` | `smoke-collab-runtime.mjs` | 通过 |
| V5-07 | 已修，待 CI 确认 | `windows_normal_close_observation_is_consumed_by_process_tree_completion` | `smoke-collab-adapters.mjs` | 通过（macOS） |
| V5-08 | 已修 | `cancel_settlement_recovers_missing_termination_evidence_after_restart`、`cancel_settlement_rejects_absent_after_active_binding_is_deleted` | `smoke-collab-coordinator.mjs` | 通过 |
| V5-09 | 已修 | `resume_retries_an_explicitly_failed_node_within_turn_budget` | `smoke-collab-scheduler.mjs` | 通过 |

- V5-01 与 V5-17 的断言原先折叠在 `native_execution_backend_observation_is_explicit` 内，本次补了上面的具名用例，原用例不变。
- 中危 V5-10 至 V5-33：全部由 `docs/superpowers/plans/2026-12-13-pr15-v5-remediation-plan-v1.0.md` 分派到整改任务并已合并；本轮未逐项复核，平台专属项以 CI 为准。
- 仍未解决：hosted 启动在清单窗口内遇到 node 进程新增或退出时 fail-closed 且不可重试。这是设计内行为（见 `writer_inventory_fails_closed_on_any_complete_pid_set_change`），在 node 进程频繁变动的开发机上约十分之一的启动会失败，待设计决定后处理。
