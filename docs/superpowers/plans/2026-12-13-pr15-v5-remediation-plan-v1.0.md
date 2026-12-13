---
title: "PR #15 v5 复审整改计划"
version: "1.0"
status: 进行中
created: 2026-12-13
---

# PR #15 v5 复审整改计划

## 目标

以 `5235615a36cf0ffd1223db612f1390731f61fef2` 为基线，逐项复核并修复 `docs/04-test/22-audit-pr15-relay-collab-v5.0.md` 的 9 项阻断、中危缺陷、覆盖缺口与可复现低危项。所有行为修复先取得生产路径红灯，再实现最小修复并运行对应套件。最终由主会话合并、交叉复审、统一登记用例并跑三平台 CI。

## 全局约束

- PR #15 保持 draft，T088 保持 `[~]`，不执行 `relay_session_end`，不合 main，不发布。
- 禁止真实 provider、`--real`、真实凭据、私有 profile 和付费调用。
- 临时证据仅放各执行树的 `.relay/collab/T088-logs/` 或 SDD ignored workspace。
- 子代理不得再派子代理，不得修改中央 `scripts/fixtures/collab-gate-cases-v1.json`，不得 push。每个子代理只写任务列出的文件并提交到自己的工作分支。
- 保留现有协议和持久记录兼容性。不确定效果使用 `effect_unknown`，已提交的取消等终态不得被迟到事件覆写。
- macOS、Windows、Linux 路径与进程语义必须分别处理。无法实机验证的能力保持 fail-closed 并明确记录。
- 主会话负责合并预检、合并后测试、中央用例登记和最终审查。子代理的绿灯报告不代替主会话验证。

## Task 1 — 围栏字面路径与 scope 渲染

修复 V5-01、V5-17。工作树 `/Users/kent/.codex/worktrees/t088-v5-fence/relay-mcp`。

- 只写 `src/engines/collab/execution-fence.mjs`、`scripts/smoke-collab-boundaries.mjs` 及必要的专属测试 helper。
- 用生产 fence API 先复现根含字面 `*` 时兄弟目录可写、`src/*.mjs` 与 `src/*/**` 合法写被拒。
- 根路径按字面路径处理，scope 的 glob 语义与 `collabWriteScopeAllows` 一致。禁止通过简单拒绝全部含元字符根来逃避合法路径支持。
- 运行边界套件，提交并返回红绿证据、修改文件和遗留限制。

## Task 2 — 调度取消终态与失败恢复

修复 V5-02、V5-09。工作树 `/Users/kent/.codex/worktrees/t088-v5-scheduler/relay-mcp`。

- 只写 `src/engines/collab/scheduler.mjs`、`scripts/smoke-collab-scheduler.mjs`。
- 先复现取消提交后迟到 report 将 run/turn 覆写并留下 active binding，以及确定 failed 节点 resume 零调用。
- 已提交取消是终态，迟到结果只能形成诊断或不确定证据，不得重开 run/turn。显式 resume 应按既有用户意图允许确定 failed 节点重试，同时保留预算和取消约束。
- 运行调度套件，提交并返回红绿证据。

## Task 3 — 适配器超时隔离与进程退出观测

修复 V5-04、V5-07、V5-27、V5-28。工作树 `/Users/kent/.codex/worktrees/t088-v5-adapters/relay-mcp`。

- 只写 `src/engines/collab/adapters/kimi-acp.mjs`、`jsonl-rpc.mjs`、`codex-app-server.mjs`、`registry.mjs`、`src/engines/collab/platform.mjs` 与对应 adapter 测试。
- Kimi prompt 超时使用 ACP `session/cancel`，旧回合迟到 update 不得进入新回合。无法确认终止时关闭并重建传输/会话代次。
- Codex cancelTurn 超时同样隔离 activeTurn 与 transport，后续会话可恢复。
- registry EPIPE/stdio close 不等于 child exit。Windows 正常 close 必须写入可供 completeProcessTree 消费的退出观测，不能伪造 alive/exited。
- 每项先红灯，运行 adapters、runtime ABI 与平台相关套件，提交并返回证据。

## Task 4 — finalize 验收与持久 intent

修复 V5-03、V5-14、V5-15、V5-16。工作树 `/Users/kent/.codex/worktrees/t088-v5-finalize/relay-mcp`。

- 只写 `src/engines/collab/finalize.mjs`、`src/engines/session.mjs`、`scripts/smoke-collab-finalize.mjs`。
- 覆盖 result 模式含 `scripts.test` 的维护出场、`autoCommit:false`、旧 finalize 重试不得 invalidate 新候选、失效 intent 可被新 finalize 替换。
- 验收必须绑定当前候选与执行源。禁用自动提交时应有明确可完成或可取消的持久状态，重试不得重复写 LOG。
- 运行 finalize/session 相关套件，提交并返回证据。

## Task 5 — CI 与离线闸门语义证据

修复 V5-10、V5-11、V5-29、V5-30、V5-31、V5-32。工作树 `/Users/kent/.codex/worktrees/t088-v5-gate/relay-mcp`。

- 只写 `scripts/smoke-ci-workflow.mjs`、`scripts/collab-gate-evidence.mjs`、`scripts/smoke-collab.mjs`、`scripts/smoke-collab-gate.mjs` 与必要的独立测试 helper。
- 所有 required job/step 均检查禁用与 continue-on-error，YAML 引号键与未引号键语义一致。使用仓库已有 YAML 解析能力或明确的受限解析方案，不新增运行依赖。
- 用真实生产 runner、node-test 包装模式、剩余预算与 cleanup 调用点做变异红灯，禁止只断言 plan 字面量或自实现替代 runner。
- 运行 CI workflow、gate self-test 和离线闸门，提交并返回证据。

## Task 6 — Git 配置继承与 filter 禁用

修复 V5-12、V5-13。工作树 `/Users/kent/.codex/worktrees/t088-v5-gitconfig/relay-mcp`。

- 只写 `src/util.mjs` 与直接覆盖 Git 配置的现有测试文件。
- 先复现全局身份/忽略被切断和 `[include]` required filter 仍执行。
- 保留用户全局身份、签名与忽略语义，同时在自动暂存/提交边界禁用会执行外部命令的 filter，包括 include 展开后的配置。不得读取或输出真实凭据。
- 覆盖 POSIX 与 Windows 配置空设备路径策略，运行相关套件，提交并返回证据。

## Task 7 — 第二轮 runtime 与 scope 接缝

在首轮合流后修复 V5-05、V5-06、V5-18、V5-26，并复核 L-08。恢复时保留 decision 前后的 sibling 审批，统一 Claude nested result code，result OS fence 消费 node.writeScope，Codex 默认序列化恢复使用正式会话身份。

## Task 8 — 第二轮持久恢复与 writer 边界

在首轮合流后修复 V5-08、V5-19 至 V5-24、V5-33，以及可复现的 L-01、L-12。覆盖 cancel settle 幂等、viewer inventory、taskless rescue、跨卷恢复、reclaimer 中断、孤儿进程组、私有 endpoint 属主与模式、复检缓存和临时文件清理。

## Task 9 — 第二轮 artifact 与 custody

在首轮合流后修复 V5-25，并复核 V3-10。artifact 读取需消除 realpath→readFile 路径替换窗口，fence custody 不得由静态属性或节点自声明授权。更新 R-02 的审计结论，记录可验证的边界。

## Task 10 — 残余低危与整体验收

逐项处理 L-02 至 L-20 中仍可复现且属于本 PR 的项。主会话统一登记新增用例，合并所有分支并跑合并后套件、全量 npm test、双根 full verify、干净检出 Node 22/24/26 和三平台 CI。再派独立专家按同一报告复核，保留 P8 等需单独授权的外部验收边界。
