---
title: 跨 Harness 子代理接力设计基线 v1.0
version: "1.0"
created: 2026-12-02
status: 已实现（合成实验室通过；真实 harness 待验证）
---

# 跨 Harness 子代理接力设计基线 v1.0

日期：2026-12-02
状态：已实现（2026-12-02，T079–T087）；受控合成实验室通过，真实 harness 接手全部待验证。本文件把用户简报固化为已实现的设计基线。具体 harness 的版本与能力必须以 `docs/04-test/14-rescue-harness-capability-matrix-v1.0.md` 的一手证据为准。首批组合与否决项见 `DECISIONS.md` 2026-12-02 条目。

## 1. 问题

子代理因 Token Plan 额度耗尽、HTTP 429、进程被杀或工作树被清理而停止时，已读文件、工具回执、未提交修改和待办可能只存在于原 harness 的私有记录中。relay 现有 `relay_rescue` 已能扫描、捕获、移交和回写，但当前接力单主要是面向人的文本，来源与接手方没有独立的 harness/version/model/account 身份，工具回执没有被结构化保留，自动拉起把提示词内联进 argv，且无法判断原代理是否仍存活或副作用是否已经执行。

## 2. 目标

1. 建立 **host-independent rescue runtime + per-harness adapters**：relay 核心可在任意 harness 内运行，只依赖统一来源/接手适配器契约。Claude Code、Codex、Antigravity、ZCode、Kimi Code、MiniMax Code、dsh 是证据矩阵与适配器样例，不是支持边界。
2. 保留现有 `scan → capture → takeover → report` 工具面，不新增 MCP 工具；通过可选参数和新 action 扩展 `relay_rescue`。
3. 通用接力单成为跨 harness 的可移植载体；来源描述符负责发现和解析，接手适配器负责校验、原生恢复和启动。
4. 复现“编号只出现在工具回执、现场有未提交修改、随后 429”的中断，并让另一模型在正确工作树引用该编号、保留修改、完成下一步。
5. 对正常完成、限流后自行恢复、进程被杀、工作树被清理、原代理恢复、重复派发和副作用重放建立可重跑测试。
6. 用第八个合成 harness 验证接入成本：只增加描述符/夹具，不修改 rescue 核心。

## 3. 非目标

- 不把七个固定产品当成支持边界；它们只是首批证据矩阵与适配器样例。新增 harness 应只增加描述符/适配器与夹具，不修改 rescue 核心。
- 不绕过任何 harness 的登录、授权、额度或加密机制。
- 不承诺任意副作用的 exactly-once；只能记录已知结果、未知结果和幂等键，并在无法证明时阻止自动重放。
- 不自动扫描 home 或猜测 harness 安装路径；来源必须由 manifest 或显式 `source` 声明。
- 不自动 merge/rebase/push，不自动删除任务分支，不改写 harness 私有存储。
- 不把营销名称当成能力证据；没有官方文档、版本化源码或脱敏可重跑样例的能力标为“待验证”或“受限”。
- 不引入第三方运行时依赖，不增加构建步骤，不改变现有 MCP 工具数量。

## 4. 核心模型

### 4.1 四元组身份

每次接力分别记录：

- **来源 harness**：产品、版本、入口、来源 profile、session/agent/parent 标识、来源归属方式（`declared` / `explicit`）。
- **接手 harness**：产品、版本、入口、receiver profile、启动模式。
- **模型**：来源模型与接手模型分别记录，不再用一个 `model` 字段掩盖两者。
- **额度账户**：只记录用户提供的非敏感别名，分别记录来源账户与接手账户；绝不记录 token、cookie 或密钥。

实现注记（2026-12-02，T087 收口）：Card v2 的 `source.harness` 目前记录来源描述符的 `kind`/`id`（占位），`source.version`/`entrypoint` 取自描述符声明；尚未建立真实产品身份映射。`source.model` 从已校验 transcript 的 assistant 记录中提取（解析不到为 null）；`source.accountAlias` 只在调用者提供时记录（当前 capture 无账户参数，故为 null；口径是“known/supplied 才记录”）。**takeover 成功后会改写已落盘卡片**：补齐 `receiver`（harness/version/entrypoint/profile/model/accountAlias/mode）、`task.id`、`handoff.mode`，并重锚 `state.cardSha256`；手动接管以 `mode=manual` 显式标注。既有 `handoff.json` 因卡片身份变化而失效（state.export 清空、文件删除，需要时重跑 export）。

### 4.2 三层适配

1. **通用接力单（Rescue Card v2）**：跨 harness 的机器可读 JSON 与面向人的渲染视图。
2. **来源描述符（Source Profile）**：现有 `discover/parse/loadTranscript` 的扩展，增加版本、能力和可选 liveness probe。
3. **接手适配器（Receiver Profile）**：校验接力单、选择 fresh/native 模式、生成 argv/cwd/env，并记录实际启动元数据。

### 4.3 能力矩阵

每个 harness 版本必须填写：

| 能力 | 状态 |
|---|---|
| 发现中断 | 实测 / 文档 / 待验证 / 受限 |
| 导出现场 | 实测 / 文档 / 待验证 / 受限 |
| 接收接力单 | 实测 / 文档 / 待验证 / 受限 |
| 启动接手方 | 实测 / 文档 / 待验证 / 受限 |
| 继续完成任务 | 实测 / 文档 / 待验证 / 受限 |

每行必须附产品、版本、入口、父子关系、项目/工作树关联、故障后残留、导出方式、接手入口、证据 URL/源码位置/脱敏样例、手动或自动触发。

## 5. 状态清单与归属

接力单至少盘点：

- 原任务与关键结论；
- 工具回执编号与结果片段；
- 已执行命令及结果；
- 未提交与未跟踪改动；
- 待办；
- 结果未知的副作用；
- 来源 harness/version/model/account；
- 来源归属方式：manifest 声明发现或显式 `source`；显式来源必须记录“由调用者确认归属”，不能伪装成自动归属；
- `controlRoot`、`executionRoot`、worktree 路径、分支、`baseSha`、`headSha`；
- 工作树归属：`dedicated` / `shared` / `unknown`。

共用工作树时不得声称改动可自动归属到某一子代理；必须列出全部变更并给出警告。精确归属以任务级 worktree 或事前 checkpoint 为前提。

## 6. 接力单 v2

机器可读卡片包含：

- `schemaVersion`、`id`、`createdAt`、`generatorVersion`；
- `source`、`receiver`（capture 时可为 `null`，takeover 时补齐）、`task`、`workspace`、`interruption`；
- `evidence.transcript`（路径、sha256、字节数）；
- `evidence.receipts`（callId、工具、状态、有界摘要、transcript 行范围、sha256）；
- `evidence.snapshot`（ref、sha256、说明）；
- `actions`（命令/工具、结果 `succeeded|failed|unknown`、证据引用）；
- `handoff`（模式、幂等键、未知结果警告）；
- `provenance`。

实现口径（T087）：

- `actions` 由宿主/接手适配器填充（`outcome` 不能从 transcript 猜测）；capture 生成的卡片 `actions` 为空，未知副作用闸门因此由适配器提供的动作结果驱动。
- `receiver` 在 capture/checkpoint 时为 `null`；takeover 成功后写回接手身份、`task.id` 与 `handoff.mode`，并重锚 `state.cardSha256`。手动接管写 `harness="manual"`、`mode="manual"`。
- v2 state 写 `version: 2`；卡片锚点（`cardFile`/`cardSha256`）被删除或卡片被改动时，`show`/`takeover`/自动派发一律 fail-closed，不会降级成 v1 视图。

卡片仍是本机运行时状态，落在 `.relay/rescue/`，不入库；读取时复核 sha256，非法或未校验即 fail-closed。面向人的输出继续围栏、横幅和脱敏。

## 7. 中断分类、liveness 与重复派发

- 分类保持确定性，不引入 LLM。
- 元数据 `running` 本身不是中断证据；必须结合 liveness/stagnation probe。没有探针时标 `unknown`，不得直接自动派发。
- 来源描述符可提供 `probeLiveness(candidate) -> {state:'alive'|'dead'|'unknown', evidence}`。
- `alive` 时默认拒绝 takeover；只有显式 `force:true` 且 `confirm:true` 才允许人工覆盖。
- `unknown` 不被当作 dead；自动拉起前必须显式 `force:true`，或由 receiver 适配器给出可证明的探针。
- 每次派发生成 `dispatchId` 与幂等键；重复 takeover 不重复启动 worker。
- 原代理恢复时，可通过 liveness probe 与派发锁避免第二次副作用。

实现口径（2026-12-02）：

- 探针缺失/抛错/返回非法值一律 `unknown`，绝不折算为 `dead`。
- takeover 的硬闸门只针对 `alive`：仅 `force:true` 且 `confirm:true` 同时具备才放行。
- `unknown` 不阻止人工 takeover；自动派发在元数据 status 为 `running/active` 且 liveness 不为 `dead` 时要求显式 `force:true`。元数据已声明 `failed`/429 等终态时，`unknown` 本身不要求 force（控制器裁决）。
- `force:true` 当前同时充当「结果未知动作」的显式确认；专用开关列入 follow-up。
- 派发身份由 `handoff.idempotencyKey` 派生 `dispatchId`；同一卡片重复 takeover 只启动一个 worker，副作用夹具按 `RELAY_RESCUE_DISPATCH_ID` 拒绝第二次执行。

## 8. Checkpoint 与原生恢复

- **通用接力单**是基线，适用于所有能导出 transcript/元数据的来源。
- **原生恢复**只在官方文档或版本化源码证明能恢复同一任务与工作树时启用，并且必须锁定版本。
- **事前 checkpoint**适用于宿主提供退出钩子或用户能显式触发保存的场景；否则只做事后 capture，并明确记录已消失状态。
- fresh 启动是默认降级：接收方读取卡片，在正确工作树继续，不伪装成原生会话恢复。

实现状态（2026-12-02）：没有内置 native receiver。声明式 `manifest.rescue.receivers` 只支持 fresh；native 只能由宿主注入的函数式 receiver 提供，且必须提供可核验版本锁（`receiverVersion` 必填并精确匹配 `versions`）；缺失或不匹配时拒绝并建议 fresh。

## 9. 验收场景

1. 正常完成：不被列为可抢救。
2. 429 后自行恢复：历史 API 错误不成为当前停因。
3. 进程杀掉：A 的工具回执编号与未提交修改进入卡片；B 引用编号、保留修改并完成下一步。
4. 工作树清理：cleanup 前 checkpoint 可恢复；cleanup 后 capture 明确失败，不伪造现场。
5. 同一 harness 与跨 harness 各至少一条通过方向。
6. 有副作用的动作重复派发只执行一次；结果未知时默认不自动重放。
7. 原代理恢复时不重复派发。
8. 第八个合成 harness 只增加描述符和夹具即可接入。

## 10. 证据门与首批组合

Task 1 完成后，按以下门槛选择首批实现组合：

- 来源有可重跑的脱敏导出样例；
- 接手方有官方或源码验证的 fresh 启动入口；
- 两者能在独立测试项目中完成上述验收场景；
- 不依赖私有未文档化字段；若必须依赖，标为“受限”并只提供手动导出。

满足门槛的默认候选是 Claude Code → Codex 的 fresh 接力，以及 Claude Code → Claude Code 的同 harness 接力；ZCode → Claude Code 仅在 ZCode 的元数据/数据库样例可重跑时纳入。原生恢复组合必须单独过证据门。

2026-12-02 的一手调研补充：

- 只有 Kimi Code 明确文档化 foreign-session import（Claude Code/Codex 父会话），且跳过 subagent，因此不能作为子代理接力基线。
- Antigravity App↔CLI、ZCode share-link、dsh ZIP 都是 first-party portability，不是跨产品 session importer。
- Codex app-server、Kimi KAP/ACP、MiniMax SDK/ACP、dsh SDK/ACP 是控制面，不是 foreign-session 格式导入器。
- 因此首批实现仍以“通用 Card v2 + fresh launch”为准；native resume/import 作为版本受限 follow-up。

2026-12-02 批准（T078）：按上述证据门，首批组合定为 Claude Code → Claude Code（同 harness）、Claude Code → Codex（跨 harness fresh）、ZCode → Claude Code（第二来源族候选）；Claude Code 父会话 → Kimi Code 仅作为 native import 受限 follow-up（跳过 subagent）。矩阵校验要求七个基线产品齐全，同时允许额外产品行（字段完整即可）；七个产品是基线证据样本，不是 relay 的支持边界。完整理由与否决项见 `DECISIONS.md` 同日条目；本设计基线状态改为“已批准”。

## 11. 实现状态与已知限制（2026-12-02）

已实现（T079–T087）：

- **Card v2**：`src/engines/rescue-card.mjs` 纯函数校验/哈希/渲染；capture/checkpoint 落 `.relay/rescue/<id>/card.json`，`state.cardSha256` 锚定文件字节。
- **动作与参数**：`checkpoint`、`export` 两个新 action；takeover 新增 `receiver` / `receiverVersion` / `account` / `mode` / `force` / `acceptance`。
- **来源适配器**：描述符可选 `version` / `entrypoint` / `capabilities` / `probeLiveness`；内置仅 `jsonl-agent` / `json-meta` 两份通用格式，具体产品来源由 `manifest.rescue.sources` + `profiles` 声明。
- **接手适配器**：`manifest.rescue.receivers` 声明式 spec（fresh）+ 宿主函数注入（native）；`BUILTIN_RECEIVERS` 为空。native 要求可核验版本锁（`receiverVersion` 必填且匹配 `versions`），缺失或不匹配即拒绝并建议 fresh。
- **liveness / 幂等 / 验收**：按 §7 实现口径；新任务缺 `acceptance` 硬拒绝，已有任务从 TASKS 继承。
- **证据**：`evidence.receipts` 最多 200 条（callId、工具、状态、行范围、有界摘要、sha256）；快照 sha256 绑定 `git diff HEAD..快照` 内容。
- **兼容**：旧 state v1 / `state.harness=claude|zcode` 仍支持 show/takeover/report；v1 `export` fail-closed。

验证：

- `scripts/smoke-rescue-card.mjs`、`smoke-rescue-profile-contract.mjs`、`smoke-rescue-checkpoint.mjs`、`smoke-rescue-idempotency.mjs`、`smoke-rescue-cross-harness.mjs`、`smoke-rescue-compat.mjs`、`smoke-rescue-matrix.mjs` 已接入 `npm test`。
- 合成实验室覆盖正常完成、自行恢复、进程被杀、worktree cleanup、同/跨 harness、原代理恢复与副作用一次；真实产品接手全部标“待验证”。

已知限制（不隐藏）：

- 真实 harness 接手全部待验证；验证环境只探测到 Claude Code 2.1.325，Codex/ZCode 未安装。
- `source.harness` 是描述符 kind/id 占位，真实产品身份映射待后续任务。
- `actions` 不由核心从 transcript 推断；capture 卡片为空，需由宿主/接手适配器填充动作结果后，未知副作用闸门才有输入。
- `source.accountAlias` 采用「known/supplied 才记录」口径；当前 capture 无账户参数，故为 null。
- MCP 传输不做未知键校验（CLI 按 `inputSchema` 拒绝），为预存缺口。
- 各产品能力以能力矩阵为唯一真相源；本文件不复述逐产品状态。
