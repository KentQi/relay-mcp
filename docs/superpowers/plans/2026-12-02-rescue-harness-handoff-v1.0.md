---
title: 跨 Harness 子代理接力实施计划 v1.0
version: "1.0"
created: 2026-12-02
status: 已实现（T079–T087，2026-12-02；实现与限制见 docs/superpowers/specs/02-rescue-harness-handoff-design-v1.0.md）
---

# 跨 Harness 子代理接力 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 relay 能把七个 coding harness 中中断的子代理现场导出为可校验、跨工具可消费的接力单，并由另一模型在正确工作树继续任务，同时避免重复派发和副作用重放。

**Architecture:** 首要原则是 **host-independent rescue runtime + per-harness adapters**：relay 核心只依赖统一的来源/接手适配器契约，不认识也不绑定任何具体产品。Claude Code、Codex、Antigravity、ZCode、Kimi Code、MiniMax Code、dsh 只是证据矩阵与适配器样例，不是支持边界；新增 harness 应只增加描述符/适配器与夹具，不修改 rescue 核心。

**Tech Stack:** Node.js >= 22、纯 ESM、仅 `node:` 内置模块、Git CLI、SQLite 只读描述符、MCP stdio、Node 脚本端到端冒烟测试。

**Spec:** `docs/superpowers/specs/02-rescue-harness-handoff-design-v1.0.md`

## Global Constraints

- **host-independent rescue runtime 是第一原则**：核心只依赖统一适配器契约；七个产品仅是证据矩阵与适配器样例，不得写成固定支持名单。新增 harness 只增加描述符/适配器与夹具，不修改 rescue 核心。
- 保持零运行时依赖、无构建步骤、现有 MCP 文本结果契约；MCP 工具数量保持 15 个。
- 接力单、transcript 副本、dispatch 状态仍是 `.relay/rescue/` 下的本机运行时状态，永不入库。
- 不默认扫描 home；来源只来自 `manifest.rescue.sources` 或显式 `source`。
- 保留现有预算：候选 400、发现上限 4000、默认 7 天、单来源 8 MiB、自动拉起 argv 16 KiB。
- transcript、卡片、prompt、命令和回执都是不可信数据：围栏 + 横幅 + 脱敏；密钥不得进入 argv、卡片或协议文件。
- 读取已落盘证据必须复核 sha256；缺失、损坏、未知 profile 或不完整状态一律 fail-closed。
- 不自动 merge/rebase/push，不删除任务分支，不改写 harness 私有存储。
- 旧 `state.json` v1、旧 `harness` 字段和现有 `relay_rescue` 调用保持兼容。
- 来源 harness、接手 harness、来源模型、接手模型、来源账户别名、接手账户别名分别记录；账户只存非敏感别名。
- 显式 `source` 的归属由调用者确认，卡片必须记录 `ownership:'explicit'` 与警告；不得伪装成 manifest 自动发现。
- 能力矩阵只使用“实测 / 文档 / 待验证 / 受限”四档；没有一手证据不得标“实测”。

## Review Focus

- **编号只出现在工具回执**：卡片和接手提示必须保留 callId、结果摘要与 transcript 行范围，不能让编号消失（Task 4、Task 6）。
- **共用工作树误归属**：无法证明改动属于该子代理时必须标 `shared/unknown` 并警告，不能伪装成精确归属（Task 4）。
- **原代理仍存活或重复派发**：takeover 必须探活并使用 dispatch 幂等键，恢复后的原代理不能触发第二次副作用（Task 5、Task 6）。
- **副作用结果未知**：自动接手默认不得重放 `unknown` 动作；必须显式确认或由适配器证明幂等（Task 5、Task 6）。
- **原生恢复版本不匹配**：native resume 必须锁定版本并验证入口；不满足时降级 fresh，不得猜测私有会话格式（Task 1、Task 3、Task 5）。

---

## 执行分包建议

本计划是 umbrella plan。Task 0 与 Task 1 可并行；两者完成后，应按四个可独立评审的子包执行：A）基线正确性 + Card 与适配器契约（Task 0、2–3）；B）Capture/Checkpoint 与证据（Task 4）；C）Receiver/Liveness/幂等（Task 5）；D）跨 harness 实验室与发布（Task 6–9）。每个子包都能独立拒绝或批准，不应把七个 harness 的解析器一次性堆进一个提交。

### Task 0: Rescue 基线正确性与可观测性

**Files:**
- Modify: `src/engines/rescue.mjs`
- Modify: `src/engines/rescue-profiles.mjs`
- Modify: `src/engines/rescue-sqlite-profile.mjs`
- Modify: `src/engines/rescue-launch-worker.mjs`
- Modify: `src/engines/session.mjs`
- Modify: `src/util.mjs`（仅文件权限/原子写helper）
- Create: `scripts/smoke-rescue-baseline.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: 现有 rescue 公共 API 与 v1 接力单。
- Produces: 不改变 action 名称的修正语义；所有错误状态可见、可重试、可审计，为 Task 1 之后的 Card/Adapter 工作提供可信基线。

- [ ] **Step 1: 写解析与可观测性失败测试**：全 malformed JSONL 必须分类为 error 而不是 complete；损坏 `state.json` 必须在 scan/brief 中可见；`scan {source}` 必须与 capture 一样 honoring explicit source；未知 descriptor kind 必须给出明确诊断。
- [ ] **Step 2: 写身份与窗口失败测试**：capture 身份必须包含工作树 tree/hash，同一 transcript 但现场已变化不得返回旧快照；`previousId` 按 task/agent 作用域而不是全局；SQLite discover 必须应用 `maxAgeMs` 且物化时间戳确定性。
- [ ] **Step 3: 写派发生命周期失败测试**：worker 发布 pid 后死亡必须可判定 stale；终态 `failed/timed_out` 允许同 model 显式重试；不存在的 cwd 必须在 takeover 前拒绝；autoLaunch `{{task}}` 必须拿到新登记的 T###。
- [ ] **Step 4: 写状态与权限失败测试**：超长/含密钥 summary 的 report 重试必须幂等；state 转换必须 CAS/锁序列化；卡片敏感文件必须 `0600`；session_start 简报必须从当前 state 派生来源与分类；takeover 新建任务必须接收并校验 `acceptance`（`test:<path>` 或 manifest 白名单命令），缺失即拒绝，旧卡已有 task 时继承其验收。
- [ ] **Step 5: 实现最小修复并重跑全部 rescue 冒烟**：确认旧行为兼容、错误可见、重试安全，然后接入 `npm test`。

### Task 1: 建立七 harness 能力矩阵与首批组合决策

**Files:**
- Modify/Complete: `docs/04-test/14-rescue-harness-capability-matrix-v1.0.md`
- Create: `scripts/smoke-rescue-matrix.mjs`
- Modify: `docs/superpowers/specs/02-rescue-harness-handoff-design-v1.0.md`
- Modify: `DECISIONS.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: 用户简报、现有 rescue 审计文档、官方文档、版本化源码、脱敏样例。
- Produces: `HarnessCapabilityRecord[]`；每条至少包含 `product`、`version`、`entrypoint`、`parentRelation`、`projectWorktreeRelation`、`survivingRecords`、`exportMechanism`、`takeoverEntry`、`capabilities`、`evidence[]`、`evidenceGrade`（D/S/U）、`mode`。
- Produces: 首批实现组合与明确否决项，写入 DECISIONS。

- [ ] **Step 1: 写失败校验测试**：新建 `scripts/smoke-rescue-matrix.mjs`，断言矩阵至少覆盖七个基线产品、每行有版本/入口/五项能力/至少一条一手证据/D-S-U 证据等级/手动或自动标记；允许额外产品行，但额外行也必须字段完整。缺字段即失败。
- [ ] **Step 2: 运行 `node scripts/smoke-rescue-matrix.mjs`，确认当前矩阵通过；再临时删除某行的 version/evidence/evidenceGrade，确认校验器按预期失败。**
- [ ] **Step 3: 复核现状链路与矩阵**：沿 `scan → capture → takeover → report` 核对手工/自动拉起实际拿到的 prompt、卡片、快照、cwd、env 和持久化/派生字段；用官方文档、版本化源码或脱敏样例更新矩阵。对 Antigravity、ZCode、Kimi Code、MiniMax Code、dsh 保持产品消歧；无法证明的项标“待验证”或“受限”，不写推测。
- [ ] **Step 4: 选择首批组合**：按 Spec §10 的证据门选择至少一条同 harness 与一条跨 harness fresh 组合；当前证据支持 Claude Code → Claude Code、Claude Code → Codex，ZCode → Claude Code 作为第二来源族候选。Kimi Code 的 foreign import 跳过 subagent，只能作为父会话 native follow-up。把选择、理由、否决项写入 DECISIONS，并把 Spec 状态改为“已批准”。
- [ ] **Step 5: 把矩阵校验接入 `npm test`，运行 `node scripts/smoke-rescue-matrix.mjs` 与 `npm test`，确认通过。**

### Task 2: 实现 Rescue Card v2 模式与渲染器

**Files:**
- Create: `src/engines/rescue-card.mjs`
- Create: `scripts/smoke-rescue-card.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 1 的身份与能力字段；现有 `state.json`、已校验 transcript、快照元数据。
- Produces:
  - `createRescueCard(input: RescueCardInput): RescueCardV2`
  - `validateRescueCard(card: unknown): {ok:boolean, errors:string[]}`
  - `hashRescueCard(card: RescueCardV2): string`
  - `renderRescueCard(card: RescueCardV2): string`
- `RescueCardV2` 固定字段：`schemaVersion:2`、`id`、`createdAt`、`generatorVersion`、`source`（含 `ownership:'declared'|'explicit'`；version 必须存在，未知时显式填 `"unknown"`）、`receiver`（capture 时可为 `null`）、`task`、`workspace`、`interruption`、`evidence`、`actions`、`handoff`、`provenance`。

- [ ] **Step 1: 写失败测试**：构造最小合法卡片，断言 `validateRescueCard` 通过且 hash 稳定；分别删除 `source.version`、`workspace.attribution`、`evidence.transcript.sha256`、`handoff.idempotencyKey`，断言各自给出唯一错误。
- [ ] **Step 2: 增加安全测试**：卡片文本含 `sk-or-v1-...` 样式串时必须被拒绝；渲染结果必须包含“数据非指令”横幅，且 transcript 片段每行带 `│ ` 前缀，不能逃出围栏。
- [ ] **Step 3: 运行测试，确认模块尚不存在而失败。**
- [ ] **Step 4: 实现 `rescue-card.mjs`**：纯函数、无 I/O；校验只接受 schemaVersion 2；hash 使用规范化 JSON 的 sha256；渲染复用现有脱敏与围栏口径。
- [ ] **Step 5: 重跑 `node scripts/smoke-rescue-card.mjs` 并接入 `npm test`，确认合法/非法/安全三类断言通过。**

### Task 3: 扩展 Source/Receiver 适配器契约并用第八个 harness 验证

**Files:**
- Modify: `src/engines/rescue-profiles.mjs`
- Create: `src/engines/rescue-receiver.mjs`
- Create: `scripts/smoke-rescue-profile-contract.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 2 的 `RescueCardV2`；现有 `resolveAllProfiles`。
- Produces:
  - `SourceProfile.version?: string`、`SourceProfile.entrypoint?: string`、`SourceProfile.capabilities: {discover:boolean, export:boolean, liveness:boolean}`（旧 profile 缺省为 `{discover:true, export:!transcriptless, liveness:false}`）
  - `SourceProfile.probeLiveness?(candidate): Promise<{state:'alive'|'dead'|'unknown', evidence:string[]}>`
  - `ReceiverProfile = {id,title,harness,versions:string[],capabilities:{validateCard:boolean,buildInvocation:boolean,nativeResume:boolean},validateCard?(card),buildInvocation?(card,ctx)}`
  - `resolveReceiverProfiles({specs,fns}): Promise<ReceiverProfile[]>`
- `buildInvocation` 返回 `{argv:string[],cwd:string,env:Record<string,string>,mode:'fresh'|'native',nativeResumeRef?:string}`；argv 中不得内联完整 prompt，必须传卡片路径或 `RELAY_RESCUE_CARD`。cwd 默认取 `card.workspace.executionRoot`，env 至少带 `RELAY_RESCUE_CARD`、`RELAY_RESCUE_SNAPSHOT_REF`、`RELAY_RESCUE_DISPATCH_ID`、`RELAY_RESCUE_TASK`、`RELAY_RESCUE_MODEL`、`RELAY_RESCUE_ACCOUNT_ALIAS`。

- [ ] **Step 1: 写失败测试**：新增合成 `fixture-echo` source + receiver，只通过测试注入注册；断言能发现 JSONL、解析 transcript、校验卡片并生成 `fresh` argv。
- [ ] **Step 2: 写接入成本断言**：记录 `src/engines/rescue.mjs` 的 hash；新增第八 harness 后该文件必须不变。缺少 `buildInvocation` 或版本不匹配时必须给出明确诊断。
- [ ] **Step 3: 运行测试，确认 receiver 模块与能力字段不存在而失败。**
- [ ] **Step 4: 实现适配器契约**：source 侧只加可选能力与 liveness；receiver 侧独立注册表，不为七个产品硬编码分支；声明式 spec 继续支持纯 JSON，复杂适配器走函数注入或内置版本化实现。
- [ ] **Step 5: 重跑契约测试与现有 rescue 冒烟，确认旧 profile 行为不变且第八 harness 零核心改动。**

### Task 4: Capture/Checkpoint、receipt 级证据与工作树归属

**Files:**
- Modify: `src/engines/rescue.mjs`
- Modify: `src/engines/rescue-profiles.mjs`
- Modify: `src/engines/rescue-card.mjs`
- Create: `scripts/smoke-rescue-checkpoint.mjs`
- Create: `scripts/fixtures/rescue/receipt-only/`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 2 卡片、Task 3 source 能力、现有 `snapshotWorktree`。
- Produces:
  - `Parsed.receipts: Array<{callId,tool,status,excerpt,lineStart,lineEnd,sha256}>`（最多 200 条，单条摘要最多 4000 code points）
  - `attributeWorkspace({controlRoot,executionRoot,task,registry}): {mode:'dedicated'|'shared'|'unknown',changedPaths:string[],warnings:string[]}`
  - `relay_rescue action:"checkpoint"`：允许 live/complete 来源，不要求中断分类，不写 takeover。
  - `relay_rescue action:"export"`：从已校验卡片导出 `handoff.json`，state 记录导出 hash。

- [ ] **Step 1: 写失败夹具**：A 的 JSONL 中，工具结果包含 `RECEIPT_ID=ONLY-IN-RECEIPT-42`，assistant 文本不含该编号；A 留下 `src/receipt-proof.txt` 未提交修改，然后写 429 API error。
- [ ] **Step 2: 写失败断言**：checkpoint/capture 后，卡片 `evidence.receipts` 必须包含该编号、callId、行范围和 sha256；快照 diff 必须包含未提交文件；render 必须展示 receipt。
- [ ] **Step 3: 写归属与来源边界断言**：dedicated worktree 标 `dedicated`；两个 agent 共用同一工作树时标 `shared` 并含警告；无法读取 registry 时标 `unknown`，不得猜测。显式 `source` 的卡片必须标 `ownership:'explicit'` 并提示归属未自动核验。
- [ ] **Step 3b: 写 running/stagnation 与 SQLite 窗口测试**：元数据 `running` 且 liveness 为 `alive` 时不得列为可抢救；`unknown` 时只报告不自动派发。SQLite discover 必须应用 `maxAgeMs`，超窗 session 不得出现。
- [ ] **Step 4: 运行测试确认失败，然后实现 receipt 提取、checkpoint/export action 与归属函数**；receipt 只保留有界脱敏摘要，完整内容仍由已校验 transcript 承载。
- [ ] **Step 5: 重跑 checkpoint 测试、现有 rescue 测试并接入 `npm test`；确认 cleanup 后 capture 明确失败，不伪造现场。**

### Task 5: Receiver 调用、liveness、幂等派发与未知副作用

**Files:**
- Create: `src/engines/rescue-receiver.mjs`
- Modify: `src/engines/rescue.mjs`
- Modify: `src/engines/rescue-launch-worker.mjs`
- Create: `scripts/smoke-rescue-idempotency.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 2 卡片、Task 3 receiver profile、Task 4 checkpoint/export。
- Produces:
  - `probeSourceLiveness(profile,candidate): Promise<{state,evidence}>`
  - `buildReceiverInvocation({card,receiver,mode,model,accountAlias}): Promise<Invocation>`
  - dispatch 新增 `dispatchId`、`receiver`、`receiverVersion`、`model`、`accountAlias`、`mode`、`idempotencyKey`、`sourceLiveness`。
- takeover 新增可选参数：`receiver`、`receiverVersion`、`account`、`mode`、`force`。

- [ ] **Step 1: 写失败测试**：receiver 生成的 argv 必须包含 `RELAY_RESCUE_CARD` 路径，不包含完整 prompt；native 模式在版本不匹配时拒绝并建议 fresh。
- [ ] **Step 2: 写 liveness 测试**：source probe 返回 `alive` 时默认 takeover 失败；`force:true` 且 `confirm:true` 才允许；`unknown` 不得被当成 dead，自动拉起还必须显式 `force:true`。
- [ ] **Step 3: 写幂等测试**：同一卡片连续 takeover 两次只启动一个 worker；副作用夹具读取 `RELAY_RESCUE_DISPATCH_ID`，第二次派发必须拒绝执行。
- [ ] **Step 4: 写未知结果测试**：卡片含 `outcome:'unknown'` 的副作用时，自动拉起默认拒绝，除非 receiver 声明该动作幂等或用户显式确认。
- [ ] **Step 5: 运行测试确认失败，然后实现 receiver 编排、dispatch 元数据与 liveness/幂等守卫；重跑测试并接入 `npm test`。**

### Task 6: 建立跨 harness 中断实验室

**Files:**
- Create: `scripts/smoke-rescue-cross-harness.mjs`
- Create: `scripts/fixtures/rescue/harness-a/`
- Create: `scripts/fixtures/rescue/harness-b/`
- Create: `scripts/fixtures/rescue/eighth-harness/`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 1 选定的首批组合；Task 2–5 的最终接口。
- Produces: 可重跑的 A/B 测试项目与场景矩阵；不调用真实外部账户，不发送真实请求。

- [ ] **Step 1: 写正常完成场景**：A 明确 `end_turn`，scan 不得列为可抢救。
- [ ] **Step 2: 写自行恢复场景**：A 先出现 429，后续成功工具结果和明确 completion；分类必须是 complete，历史 429 不得成为当前停因。
- [ ] **Step 3: 写进程被杀场景**：A 得到 `ONLY-IN-RECEIPT-42` 并留下未提交修改后被杀；B fresh 接手必须引用该编号、看到快照 diff、保留修改并写出完成标记。
- [ ] **Step 4: 写 worktree cleanup 场景**：cleanup 前 checkpoint 后 B 可继续；未 checkpoint 且现场已消失时 capture 必须明确失败。
- [ ] **Step 5: 写同 harness/跨 harness/原代理恢复/副作用一次矩阵**：至少一条同 harness 与一条跨 harness 方向通过；原代理恢复时不重复派发；副作用计数严格为 1。
- [ ] **Step 5b: 写真实 harness 验证**：在独立测试项目中运行 Task 1 选定的真实组合，记录二进制版本、入口、卡片 hash、接手命令与结果；环境未安装时明确标“待验证”，不得用合成夹具冒充真实通过。
- [ ] **Step 6: 运行 `node scripts/smoke-rescue-cross-harness.mjs`，确认全部场景通过并接入 `npm test`。**

### Task 7: 公共 API、schema 与旧接力单兼容

**Files:**
- Modify: `src/contract.mjs`
- Modify: `src/cli.mjs`（仅在 schema 解析需要时）
- Modify: `scripts/smoke-rescue.mjs`
- Modify: `scripts/smoke-rescue-autolaunch.mjs`
- Modify: `scripts/smoke-rescue-zcode-db.mjs`
- Create: `scripts/smoke-rescue-compat.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: Task 2–6 的 action/参数最终形态。
- Produces: `relay_rescue` 新 action `checkpoint/export` 与可选参数 `receiver/receiverVersion/account/mode/force/acceptance`；旧调用默认行为不变。
- Produces: 旧 state v1、`state.harness`、旧 autoLaunch `{{prompt}}` 的兼容路径。

- [ ] **Step 1: 写失败 schema 测试**：新 action 和参数必须出现在 MCP/CLI schema；未知键仍拒绝；旧调用不含新字段时通过。
- [ ] **Step 2: 写旧卡兼容测试**：v1 `state.harness=claude|zcode` 仍能 show/takeover/report；新卡缺 receiver 时按 manual/fresh 降级。
- [ ] **Step 3: 写工具数量测试**：MCP tools/list 仍为 15；没有新增工具。
- [ ] **Step 4: 运行测试确认失败，然后更新契约、CLI schema 和兼容分支；重跑全部 rescue 冒烟并接入 `npm test`。**

### Task 8: 文档、能力声明与发布收口

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `docs-design/CONTRACT.md`
- Modify: `skills/relay-protocol/SKILL.md`
- Modify: `docs/04-test/14-rescue-harness-capability-matrix-v1.0.md`
- Modify: `docs/superpowers/specs/02-rescue-harness-handoff-design-v1.0.md`

**Interfaces:**
- Consumes: Task 1–7 的实际行为与证据。
- Produces: 与实现一致的公开契约、能力矩阵、限制和迁移说明。

- [ ] **Step 1: 更新 README 的 rescue 章节**：说明 Card v2、source/receiver 四元组、manual/fresh/native 模式、checkpoint、liveness 与幂等边界。
- [ ] **Step 2: 更新契约与技能文档**：只声明已实测或文档验证的能力；每个 harness 链接到矩阵，不复制第二份能力真相。清理 T058 之后仍残留的“Claude Code/ZCode 内置”旧表述，明确当前只有通用内置格式与用户声明描述符；说明 `profiles[].roots` 不会绕过 `rescue.sources` 自动扫描。
- [ ] **Step 3: 更新 CHANGELOG 与 Spec 状态**：记录新增 action/参数、兼容性和已知限制。
- [ ] **Step 4: 运行 `node scripts/validate-plugin.mjs`、`node scripts/smoke-rescue-matrix.mjs` 和 `git diff --check`，确认文档与打包面一致。**

### Task 9: 全量验证与对抗性复审

**Files:**
- Modify: 仅修复复审确认的问题所涉及文件。

**Interfaces:**
- Consumes: Task 1–8 的完整分支。
- Produces: 可发布的 rescue 跨 harness 能力与最终审计记录。

- [ ] **Step 1: 运行 `npm test`，确认所有 rescue 新旧套件通过。**
- [ ] **Step 2: 运行 `node src/cli.mjs relay_verify --root . --json full=true` 与 `node src/cli.mjs relay_doctor --root .`，确认无 ERROR/WARN 引入。**
- [ ] **Step 3: 运行 `node scripts/validate-plugin.mjs` 与 `npm pack --dry-run`，确认新模块进入包、fixture/运行时卡片不进入包。**
- [ ] **Step 4: 做对抗性复审**：重点检查 receipt/卡片密钥泄漏、路径逃逸、shared worktree 误归属、liveness 陈旧、native 版本错配、重复 dispatch、未知副作用重放、旧卡兼容与性能预算。
- [ ] **Step 5: 修复确认项并重跑全量门；把证据、否决项和剩余限制写入 LOG/DECISIONS。**

## Spec 覆盖映射

| Spec 章节 | 实现任务 |
|---|---|
| §4.1 四元组身份 | Task 2、Task 5 |
| §4.2 三层适配 | Task 2、Task 3 |
| §4.3 能力矩阵 | Task 1、Task 8 |
| §5 状态清单与归属 | Task 4 |
| §6 接力单 v2 | Task 2、Task 4 |
| §7 liveness 与重复派发 | Task 5、Task 6 |
| §8 Checkpoint 与原生恢复 | Task 1、Task 4、Task 5 |
| §9 验收场景 | Task 6、Task 9 |
| §10 证据门与首批组合 | Task 1 |
| 跨章节基线正确性 | Task 0 |

## Definition of Done

- 七个 harness 均有版本化能力矩阵，所有“实测”都有可重跑脱敏样例。
- 至少一条同 harness 和一条跨 harness 方向通过完整中断实验室。
- receipt-only 编号、未提交修改、正确工作树、副作用一次、原代理恢复、cleanup 失败均有回归测试。
- 旧 relay_rescue 调用与 v1 接力单兼容，MCP 工具仍为 15 个。
- `npm test`、全量 verify、doctor、插件校验、pack dry-run 全部通过。
