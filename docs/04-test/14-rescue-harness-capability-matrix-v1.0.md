---
title: 跨 Harness 子代理接力能力矩阵 v1.0
version: "1.0"
created: 2026-12-02
status: 能力基线（2026-12-02；relay 侧合成实测；真实 harness 待验证；机器校验通过）
---

# 跨 Harness 子代理接力能力矩阵 v1.0

调研日期：2026-12-02
状态：外部一手证据已补齐；relay 侧已完成 Card v2、来源/接手适配器契约与合成跨 harness 实验室。七个基线产品的真实接手仍全部待验证；本矩阵只声明有证据的能力。

机器校验：`node scripts/smoke-rescue-matrix.mjs`（字段契约见 §3.3；缺字段即失败）。

## 1. 证据口径

能力状态只使用四档：

- **实测**：本仓库有可重跑脱敏样例或自动化断言。本矩阵中的「实测」只指 relay 侧集成冒烟（通用描述符 + fixture），**不代表真实产品已运行验证**。
- **文档**：官方文档明确记载产品原生能力。
- **待验证**：缺少一手证据，或只有营销/第三方资料；不得据此声称 relay 已支持。
- **受限**：只能人工导出/粘贴、跳过子代理、依赖私有格式、版本敏感或仅限同产品。

证据等级（`evidenceGrade`）与能力状态分开，只描述**产品原生证据来源**：`D` = 官方文档，`S` = 版本化源码/发布产物核对，`U` = 缺失一手证据。relay 侧实测不再混入 `evidenceGrade`；relay 侧实测写在能力列与 §3.2 的「relay 来源发现/导出」列。

**模式（`mode`）**：`手动` = relay 当前只能人工/编排器派发；`自动` = 真实 harness 的 `manifest.rescue.receivers` 或 `autoLaunch` 已实测；`手动+自动` = 两者都可用。七个基线产品当前均为手动；自动派发目前只在合成 Node worker / 合成 receiver 夹具上实测。

本矩阵把“产品原生能力”和“relay 当前集成度”分开，避免把官方 resume 文档误写成 relay 已支持。七个基线产品是证据/适配器样例，不是 relay 的支持边界。

## 2. 现有 relay 链路基线

| 环节 | 手动接管 | receiver 派发（声明式） | legacy autoLaunch |
|---|---|---|---|
| 触发 | `relay_rescue show` 渲染 Card v2（身份/receipts/actions/handoff/幂等键）；`takeover` 输出卡片路径、receipts 摘要与交接说明，由人/编排器派发 | `takeover { receiver }` 解析 `manifest.rescue.receivers`、校验卡片/版本后启动 detached worker | `manifest.rescue.autoLaunch.command` 启动 detached worker |
| 接手方拿到的提示 | Card v2（source/receiver 身份、任务、workspace、transcript 摘要、receipts、actions、handoff） | argv 必须引用卡片路径或 `RELAY_RESCUE_CARD`；卡片路径与快照 ref 等六个 `RELAY_RESCUE_*` env 注入，不内联完整 prompt | argv 内联卡片级规则脱敏后的 `{{prompt}}`（含 OpenRouter 形态）与 root/task/rescueId/model 占位符；未知占位符拒绝；worker env 只加 `RELAY_RESCUE_ID/TASK/MODEL`，不传卡片路径或快照，继承环境 |
| 接力单 | `.relay/rescue/<id>/card.json` + `state.json`（本机锚点）；`export` 可生成 `handoff.json` | 同一张卡片，argv/env 拿到卡片路径 | 不传卡片路径；只有内联 prompt 与 env ID，没有结构化卡片交接 |
| 快照 | 卡片记录快照 ref + 内容 sha256；输出 `git diff HEAD..<ref>` 命令，不自动恢复 | `RELAY_RESCUE_SNAPSHOT_REF` 传给接手方，不自动恢复 | 不传快照，不恢复 |
| cwd | 由接手方选择 | 缺省取 `card.workspace.executionRoot`（被救子代理自己的 cwd） | `manifest.rescue.autoLaunch.cwd` 或 `controlRoot`；不会自动等于 executionRoot |
| 身份 | 来源/接手 harness/version/model/accountAlias 分别记录（`source.harness` 当前是描述符 kind/id 占位；`source.model` 取自 transcript，accountAlias 仅在有输入时记录）；takeover 成功后把接手侧身份写回卡片并重锚 `state.cardSha256`，手动接管显式标 `mode=manual` | `dispatch.json` 记录 dispatchId/receiver/receiverVersion/model/accountAlias/mode/idempotencyKey/sourceLiveness | `dispatch.json` 记录 dispatchId/model/accountAlias/mode/sourceLiveness（receiver=null）；worker env 仅 ID/TASK/MODEL，不记录真实 harness/version/account |
| 原生恢复 | 无内置 native receiver | 只能由宿主注入的函数式 receiver 提供；声明式只支持 fresh，且 native 要求可核验版本锁（`receiverVersion` 必填且匹配 `versions`），缺失或不匹配即拒绝并建议 fresh | 无 |

当前核心是 descriptor-driven：内置只有通用 `jsonl-agent` / `json-meta`；来源与接手方都由 manifest 声明，没有内置的具体产品 adapter。合成实验室（harness-a / harness-b / eighth-harness）已通过；真实 harness 的 relay 接管仍只能手工完成，autoLaunch 只用合成 Node worker 验证，未验证真实产品。

### 2.1 T078–T087 链路复核（源码核对，2026-12-02）

沿 `scan → capture/checkpoint → export/show → takeover → report` 核对当前事实（源码位置：`src/engines/rescue.mjs`、`src/engines/rescue-card.mjs`、`src/engines/rescue-receiver.mjs`、`src/engines/rescue-launch-worker.mjs`）：

- **scan**：只读；候选来自 `manifest.rescue.sources` 声明的描述符或显式 `source`，核心不扫描任何默认 home 路径；`cwd` 不在 controlRoot/executionRoot 内的候选被跳过。描述符可提供 `probeLiveness`；`alive` 归入「仍在运行」、不列为可抢救；`unknown` 只报告，且仅当元数据为 running/active 时禁止自动派发（failed/429 等终态不要求 force）。
- **capture / checkpoint**：`state.json`（`version: 2`）持久化 `profile/agentId/parentSessionId/sourcePath/transcriptFile/bytes/sha256/cwd/controlRoot/executionRoot/task/branch/sourceStatus/sourceError/snapshotRef/snapshotSha/snapshotNote/snapshotRoot/snapshotExcluded/previousId/note/takeover/report/cardFile/cardSha256/export`；`prompt/narrative/classification` 每次读取时从已校验 transcript 派生，不落盘。Card v2 落 `card.json`，`source.model` 取自 transcript，`evidence.receipts` 最多 200 条，工作区归属 `dedicated/shared/unknown`；`actions` 为空，动作结果只能由宿主/适配器声明。`checkpoint` 接受 live/complete，`capture` 拒绝 complete/alive。v2 状态的卡片锚点被删除/改动即 fail-closed，不会降级成 v1。
- **export / show**：`export` 复核 `state.cardSha256` 后写 `handoff.json`，写后读回校验并记录导出 hash；原样重跑为幂等复核，篡改 fail-closed。`show` 以 Card v2 渲染为主（身份/receipts/actions/handoff/幂等键），再附已校验 transcript 派生的现场；旧 v1 state 无锚点时才回退 legacy 视图。对 alive 或 running+unknown 来源不推荐直接 takeover。
- **takeover（手动）**：交接提示词包含 v2 卡片路径与 receipts 摘要、原始 prompt、已改文件、跑过的命令、最后叙述、快照 ref 与 `git diff HEAD..<ref>` 命令；成功后把接手身份写回卡片（手动接管 `mode=manual`）并重锚 `state.cardSha256`，既有 `handoff.json` 明确失效并删除。不自动 checkout/reset。新任务缺 `acceptance` 硬拒绝；已有任务从 TASKS 继承。
- **takeover（receiver）**：声明式 receiver 只支持 fresh；argv 必须引用卡片路径/`RELAY_RESCUE_CARD`，env 强制六个 `RELAY_RESCUE_*` 键；native 要求函数式 receiver 且提供可核验版本锁（`receiverVersion` 必填且精确匹配 `versions`），缺失或不匹配即拒绝并建议 fresh。派发身份由 `handoff.idempotencyKey` 派生，同一卡片只启动一个 worker。
- **takeover（自动拉起）**：`validateAutoLaunch` 只替换 `{{prompt}}/{{root}}/{{task}}/{{rescueId}}/{{model}}`，未知 `{{...}}` 占位符在配置校验期 fail-closed；`cwd` 默认 controlRoot，不会自动等于 executionRoot；worker 注入 `RELAY_RESCUE_ID/TASK/MODEL` 并继承环境。argv 注入的 prompt 等值按卡片级脱敏规则处理（含 `sk-or-v1-*` OpenRouter 形态）。
- **liveness**：`alive` 默认拒绝 takeover，`force:true` + `confirm:true` 同时具备才放行；`unknown` 绝不当 dead；running/active + 未知时自动派发需 `force:true`；元数据 failed/429 终态本身不要求 force。
- **report**：要求与 takeover 相同的 `model`；写入 `report` 后释放接力锁；同 model + 同 summary 为幂等重试；自动拉起仍在 running 时拒绝回写。

## 3. 七 harness 总表

### 3.1 五项能力状态

| 产品 ID | 产品 | 发现中断 | 导出现场 | 接收卡片 | 启动接手 | 继续任务 |
|---|---|---|---|---|---|---|
| claude-code | Claude Code | 实测 | 实测 | 待验证 | 文档 | 文档 |
| codex | Codex | 文档 | 文档 | 待验证 | 文档 | 文档 |
| antigravity | Antigravity | 文档 | 文档 | 待验证 | 文档 | 文档 |
| zcode | ZCode | 实测 | 实测 | 待验证 | 文档 | 文档 |
| kimi-code | Kimi Code | 文档 | 文档 | 待验证 | 文档 | 受限 |
| minimax-code | MiniMax Code | 文档 | 文档 | 待验证 | 文档 | 待验证 |
| dsh | dsh | 文档 | 文档 | 待验证 | 文档 | 文档 |

> 产品 ID 是机器校验键；七个基线产品必须齐全，额外产品行允许，但必须同时登记到 §3.1、§3.2 和 §4.x 且字段完整。

> 能力状态只取四档（§1）。「实测」仅指 relay 侧通用描述符 + fixture 冒烟（当前只有 Claude Code / ZCode），不是真实产品运行验证；「接收卡片」当前均为手动（Card v2 的 Markdown/JSON 可人工转交），真实接手方读取尚未验证，故统一为「待验证」。Kimi 的「受限」来自 `kimi import-sessions` 跳过 subagent，影响跨工具**继续任务**，不影响接收 relay 卡片。

### 3.2 版本、入口与跨工具结论

| 产品 ID | 产品与调研版本 | 入口 | relay 来源发现/导出 | 原生恢复/导入 | 跨工具接手结论 | 证据等级 | 模式 |
|---|---|---|---|---|---|---|---|
| claude-code | Claude Code 2.1.334 | `claude` | **实测**：通用 JSONL descriptor + fixture | `--continue`、`--resume`、`/resume`、`/branch`、`--fork-session`、`/rewind`；子代理 transcript 独立保留 | 无原生 foreign importer；JSONL 官方明确为内部不稳定格式，外部解析只能受限 | D | 手动 |
| codex | OpenAI Codex CLI rust-v0.173.0 | `codex`、`codex exec`、`codex app-server` | 待验证：无仓库 fixture | `codex resume`、`codex fork`、`codex exec resume`、`/resume`、`/fork`、`/worktree`；rollout JSONL 源码可核对 | app-server 可编程控制，但不是 foreign-session importer；fresh + card 是基线 | D / S | 手动 |
| antigravity | Google Antigravity CLI 1.5.21（App 文档引用 v2.30.0+） | `agy` | 待验证：仓库无证据 | `agy -c`、`agy --conversation`、`/resume`、`/fork`、`/rewind`；App ↔ CLI 可迁移 | 仅 first-party App/CLI 可移植；无 Claude/Codex/ZCode 原生导入 | D / S / U | 手动 |
| zcode | ZCode 4.1.2（源码 tag v4.0.0） | `zcode`、`zcode --web`、Desktop | **实测**：metadata + SQLite descriptor | `zcode --resume <id> --cwd ... --json`、`--continue`、`/resume`；share-link 可 import 到 ZCode | share-link 仅 ZCode→ZCode；无 foreign session importer | D / S | 手动 |
| kimi-code | Kimi Code 2.8.1（Desktop 1.5.1；2.9.0 canary） | `kimi`、`kimi web`、`kimi acp` | 待验证：无仓库 fixture | `--continue`、`--session`、`/sessions`、`/fork`、`kimi export` ZIP、`/export-md` | **唯一明确文档化 foreign import**：`kimi import-sessions` 导入 Claude Code/Codex **父会话**；跳过子代理 | D | 手动 |
| minimax-code | MiniMax Code v0.7.2 | `mcode`、`mcode exec`、`mcode acp` | 待验证：无仓库 fixture | `--continue`、`--session`、`--resume`、`/sessions`、`/fork`、`/rewind`、`/export`、`/transcript` | SDK/ACP 可驱动同一 runtime；无 native foreign importer | D / S / U | 手动 |
| dsh | DeepSeek Harness（dsh）dsh-v0.2.3-alpha.3 | `dsh tui/web/headless/acp/sdk` | 待验证：无仓库 fixture | `dsh tui --resume`、`dsh headless --session-id`、Python `resume_session()`；Web ZIP 含子代理 | SDK/ACP 可驱动同一 runtime；无 native foreign importer；pre-release | D / S / U | 手动 |

> 模式口径见 §1。七个基线产品当前均为手动；relay 侧没有内置 receiver，真实产品的自动接手待验证。自动派发只在合成 Node worker / 合成 receiver 夹具上实测（`scripts/smoke-rescue-autolaunch.mjs`、`scripts/smoke-rescue-idempotency.mjs`）。
>
> 证据等级只含 D/S/U，与能力状态分列：Claude Code/ZCode 的「实测」是 relay 侧通用描述符冒烟，不是产品原生运行证据。

### 3.3 机器可读字段契约

`scripts/smoke-rescue-matrix.mjs` 只读本文件，按以下映射校验；七个基线产品必须齐全，额外产品行必须同样字段完整；缺字段即失败：

| 字段 | 载体 |
|---|---|
| product | 3.1 / 3.2 的「产品 ID」列 + 4.x `**产品 ID**` |
| version | 3.2「产品与调研版本」列 |
| entrypoint | 3.2「入口」列 |
| capabilities | 3.1 五个能力列 |
| parentRelation | 4.x `**父子关系**` |
| projectWorktreeRelation | 4.x `**项目/工作树关联**` |
| survivingRecords | 4.x `**故障后残留**` |
| exportMechanism | 4.x `**导出方式**` |
| takeoverEntry | 4.x `**接手入口**` |
| evidence[] | 4.x `**证据**`（至少一个 http(s) URL） |
| evidenceGrade | 3.2「证据等级」列（D/S/U） |
| mode | 3.2「模式」列（手动/自动/手动+自动） |

七个基线产品是 `claude-code`、`codex`、`antigravity`、`zcode`、`kimi-code`、`minimax-code`、`dsh`；它们必须齐全。额外产品行允许，但必须同样字段完整。七个产品是证据/适配器样例，不是 relay 的支持边界。`capabilities` 只取四档 `实测|文档|待验证|受限`；`evidenceGrade` 只取 `D|S|U`，两者不混用。

## 4. 逐产品证据

### 4.1 Claude Code

- **产品 ID**：claude-code
- **身份/版本**：Anthropic 官方 terminal coding agent；调研时 changelog 2.1.334；入口 `claude`，npm `@anthropic-ai/claude-code`。
- **父子关系**：非 fork 子代理使用独立上下文，transcript 位于 `~/.claude/projects/<project>/<session-id>/subagents/agent-<agent-id>.jsonl`；恢复父会话可恢复可恢复子代理。
- **项目/工作树关联**：session 绑定项目/工作树；fork 可用 `isolation: "worktree"` 创建独立工作树。
- **故障后残留**：JSONL 对话/工具历史；恢复消息、工具调用/结果、模型、权限模式、active goal、scheduled tasks；中断工具调用不会自动重跑；checkpoint 保留最近 100 个、通常约 30 天，子代理 transcript 独立保留。
- **导出方式**：`/export` 导出对话；子代理 transcript 为上述 JSONL 文件。
- **接手入口**：`claude --continue`、`claude --resume <id|name|path>`、`/resume`、`/branch`、`--fork-session`、`/rewind`；无 native foreign importer。
- **relay 现状**：仓库内用通用 `jsonl-agent`（kind `jsonl-message`）描述符实测发现、分类、捕获、checkpoint 与 Card v2 导出；无内置 Claude adapter/receiver，真实 CLI 接手与自动拉起待验证。
- **限制**：JSONL 是内部不稳定格式；跨 harness 解析/接手只能标为受限，不能承诺版本兼容。
- **证据**：D；[sessions](https://code.claude.com/docs/en/sessions)、[sub-agents](https://code.claude.com/docs/en/sub-agents)、[checkpointing](https://code.claude.com/docs/en/checkpointing)、[CLI](https://code.claude.com/docs/en/cli-reference)、[changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)。

### 4.2 OpenAI Codex CLI

- **产品 ID**：codex
- **身份/版本**：官方 `openai/codex` Rust CLI；调研时最新 release `rust-v0.173.0`（2026-12-02）；入口 `codex` / `codex exec` / `codex app-server`。
- **父子关系**：subagent 是独立 thread；rollout metadata 带 `parent_thread_id` 与 fork lineage；继承父 sandbox/approval；主线程收集摘要；`/subagents` 可切换/检查/继续 thread。
- **项目/工作树关联**：session fork/exec 可创建 managed worktree。
- **故障后残留**：源码确认 append-only rollout：`~/.codex/sessions/rollout-<timestamp>-<thread-id>.jsonl`，另有 `archived_sessions`；recorder 有 flush/persist，记录 parent/fork metadata；`codex exec --ephemeral` 不持久化 rollout。
- **导出方式**：`/export` Markdown；rollout JSONL 为 append-only 文件。
- **接手入口**：`codex resume [SESSION_ID]`、`--last`、`--all`；`codex fork`；`codex exec resume`；`/resume`；`/fork`；`/worktree`；app-server 可编程控制但不是 foreign-session importer。
- **relay 现状**：无 Codex rescue descriptor/fixture/receiver；可用通用 `jsonl-message` 描述符声明来源，真实接手待验证。
- **限制**：app-server 是控制面，不是 foreign-session importer；Markdown export 不是文档化 re-import 格式。
- **证据**：D/S；[CLI](https://learn.chatgpt.com/docs/developer-commands?surface=cli)、[subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents?surface=cli)、[rollout recorder](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/rollout/src/recorder.rs)、[cold-resume test](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/core/tests/suite/multi_agent_resume.rs)、[release](https://github.com/openai/codex/releases/tag/rust-v0.173.0)。

### 4.3 Google Antigravity

- **产品 ID**：antigravity
- **身份/版本**：Google Antigravity App + Antigravity CLI，不是同名第三方项目；CLI 1.5.21，入口 `agy`；App 版本未由 cited page 固定，部分功能文档引用 App v2.30.0+。
- **父子关系**：subagent 可 `inherit`、`branch` worktree 或 `share` directory storage；空闲子代理带上下文重新唤醒；被杀子代理留下可读 JSONL。
- **项目/工作树关联**：project 组一个或多个 folder/workspace；conversation 可在当前 folder 或新 Git worktree 运行。
- **故障后残留**：CLI persistent history + SQLite conversation DB；`last_conversations.json` 映射 workspace→最新 conversation；Remote Agents 在 Google managed isolated environment 继续运行并保存 conversation。
- **导出方式**：CLI persistent history/SQLite conversation DB；App thread 可导入 CLI；CLI→App Session Export 有文档但确切命令未找到。
- **接手入口**：`agy -c`、`agy --conversation <id>`、`/resume`、`/fork`、`/rewind`、`agy conversations list|clean|compact`；仅 first-party App/CLI 可移植，无 Claude/Codex/ZCode 原生导入。
- **relay 现状**：仓库无 Antigravity rescue 证据；可用通用描述符声明来源，无内置 adapter/receiver，真实接手待验证。
- **限制**：App↔CLI 是 first-party portability；无 Claude/Codex/ZCode 原生导入。
- **证据**：D/S/U；[resume](https://antigravity.google/docs/cli/commands/resume)、[conversations](https://antigravity.google/docs/cli/conversations)、[subagents](https://antigravity.google/docs/subagents?tab=cli)、[projects](https://antigravity.google/docs/projects)、[remote agents](https://antigravity.google/docs/remote-agents)、[tagged README](https://github.com/google-antigravity/antigravity-cli/blob/1.5.21/README.md)、[release](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.21)。

### 4.4 ZCode

- **产品 ID**：zcode
- **身份/版本**：Z.ai 开源 coding workbench `zai-org/ZCode`；changelog 4.1.2（2026-12-01），源码核对 tag v4.0.0；入口 `zcode` / `zcode --web` / Desktop。
- **父子关系**：SQLite `session.parent_id` 连接 fork/child；subagent 独立上下文、可检查 child-session、无嵌套 subagent。
- **项目/工作树关联**：session 属于 project/workspace；支持 `isolation: "worktree"`；UI fork 可建新 worktree 并包含未提交改动。
- **故障后残留**：`~/.zcode/cli/db/db.sqlite` 的 `session/message/part`、todos、projections；runtime-only busy/cancel/shell state 不持久化；restart 从 persisted messages/parts 检测半完成 turn；child sessions 与 recovery records 保留；archive retention 可配 3/7/14/30 天。
- **导出方式**：SQLite `session/message/part` 可只读描述；无文档化 Markdown/JSON session export；DB backup 必须 SQLite backup API 或带 WAL。
- **接手入口**：`zcode --resume <sessionId> --cwd ... --json`、`--continue`、`/resume`；share-link 可“import and continue”到接收方 ZCode workspace（仅 ZCode→ZCode）。
- **relay 现状**：实测（relay 侧）metadata 与 SQLite 描述符（发现、分类、捕获、checkpoint）；无内置 adapter/receiver/native resume，真实 CLI autoLaunch 待验证。
- **限制**：share-link 仅 ZCode→ZCode；未找到文档化 Markdown/JSON session export；SQLite descriptor 的 part 语义仍是 ZCode-shaped，不是任意 SQLite 通用解析器。
- **证据**：D/S；[Agent](https://zcode.z.ai/en/docs/agents)、[subagents](https://zcode.z.ai/en/docs/subagents)、[task management](https://zcode.z.ai/en/docs/task-management)、[persistence design](https://github.com/zai-org/ZCode/blob/v4.0.0/apps/zcode-cli/docs/design/v2/session-persistence.md)、[subagent design](https://github.com/zai-org/ZCode/blob/v4.0.0/apps/zcode-cli/docs/design/v2/tool/07-subagent.md)、[changelog](https://zcode.z.ai/en/changelog)、[release](https://github.com/zai-org/ZCode/releases/tag/v4.0.0)。

### 4.5 Kimi Code

- **产品 ID**：kimi-code
- **身份/版本**：Moonshot AI 当前 `MoonshotAI/kimi-code`，区别于旧 `kimi-cli`；stable CLI 2.8.1、Desktop 1.5.1，另有 2.9.0 canary；入口 `kimi` / `kimi web` / `kimi acp`。
- **父子关系**：main/subagent 各有 `agents/<id>/wire.jsonl`；subagent 独立上下文、只返回 final result；实验性 Tower mission 的 workers/reviewers 在 restart 后需重新 spawn。
- **项目/工作树关联**：session 按 working directory 分组；普通 subagent 共享 session workspace；Tower mission 各自 branch/worktree，restart 后 `.tower/`、branches、worktrees 保留。
- **故障后残留**：`state.json`、`session_index.jsonl`、per-agent `wire.jsonl`、plans、background-task records、cron state；resume 恢复 bound agent/history；torn-write/crash-repair 精确语义未文档化。
- **导出方式**：`kimi export <id>` ZIP、`/export-md`。
- **接手入口**：`--continue`、`--session`、`/sessions`、`/resume`、`/fork`；`kimi import-sessions` 可导入 Claude Code/Codex **父会话**（跳过 subagent，不能作为子代理接力）。
- **跨工具能力**：`kimi import-sessions` 本地导入最近 Claude Code/Codex **父会话**，保留近期轮次与完整原始 history/files；跳过 subagent、non-interactive、active/missing-project 与部分 Codex fork。KAP 文档化与 Claude Code/Codex/Cursor 双向 handoff；ACP 可用。
- **relay 现状**：无 Kimi rescue descriptor/fixture/receiver；可用通用描述符声明来源，真实接手待验证。
- **限制**：foreign import 不覆盖 subagent，不能直接作为本项目的子代理接力方案。
- **证据**：D；[sessions](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/sessions.html)、[commands](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html)、[agents](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/agents.html)、[other agents/KAP](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/other-agents.html)、[Tower](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/tower.html)、[releases](https://github.com/MoonshotAI/kimi-code/releases)。

### 4.6 MiniMax Code

- **产品 ID**：minimax-code
- **身份/版本**：MiniMax AI 开源 `MiniMax-AI/minimax-code`，不是通用 MiniMax assistant；最新 release v0.7.2；入口 `mcode` / `mcode exec` / `mcode acp`；npm `@minimax-ai/code`。
- **父子关系**：源码 schema 有 `parent_session_id`、`session_kind`、agent identity；普通 subagent 用户语义与自动 worktree 隔离未文档化（待验证）。
- **项目/工作树关联**：schema 记录 workspace/project ID；fork recovery 可准备/恢复 owned Git worktrees。
- **故障后残留**：SQLite session/message/agent state；canonical history 另存 JSONL；recovery 处理 `interrupted-tool-round` 与 `pending-tool-call-tail`；数据根 `~/.minimax` 或 `MINIMAX_DATA_DIR`。
- **导出方式**：SQLite session/message/agent state + canonical history JSONL；`/export [path.md]`、`/transcript`。
- **接手入口**：`mcode --continue`、`mcode --session [id]`、兼容 `--resume <id>`、`/sessions`、`/fork`、`/rewind`；SDK/ACP 可驱动同一 runtime，但无 native foreign importer。
- **relay 现状**：无 MiniMax rescue descriptor/fixture/receiver；可用通用描述符声明来源，真实接手待验证。
- **限制**：SDK/ACP 可驱动同一 runtime，但无 native foreign importer；subagent recovery 语义待验证。
- **证据**：D/S/U；[features](https://agent.minimaxi.com/docs/cli/features)、[workflows](https://agent.minimaxi.com/docs/cli/workflows)、[SDK](https://agent.minimaxi.com/docs/cli/sdk)、[SQLite schema](https://github.com/MiniMax-AI/minimax-code/blob/v0.7.2/packages/local-runtime-v2/src/infra/db/migrations/session/migration-0006-session-storage-ddl.ts)、[history recovery](https://github.com/MiniMax-AI/minimax-code/blob/v0.7.2/packages/local-runtime-v2/src/service/session-system/messages/history/canonical-history-recovery.ts)、[release](https://github.com/MiniMax-AI/minimax-code/releases/tag/v0.7.2)。

### 4.7 DeepSeek Harness（dsh）

- **产品 ID**：dsh
- **身份/版本**：`deepseek-ai/deepseek-harness`，不是 generic shell；最新 tag `dsh-v0.2.3-alpha.3`（pre-release）；入口 `dsh`，提供 `tui/web/headless/acp/sdk/sdk-minimal` profiles。
- **父子关系**：Session 是 append-only event log；header 持久化 `parentSession`、`delegationDepth`、`origin`、fork seed cut；subagent 是 child Session；普通 fork 复制 exact inherited prefix。
- **项目/工作树关联**：worktree 由 `enter_worktree` 显式创建，不是自动 subagent isolation。
- **故障后残留**：`<root>/--<normalized-cwd>--/<encoded-id>/session.vN.jsonl[.zstd]`；append fsync；torn tail 可恢复；interrupted final turn 保留并在 resume 时补 synthetic closer；shell/browser/external process 不恢复。
- **导出方式**：session JSONL 文件；Web `/export` ZIP 含 session/subagents/attachments；Copy Session as Markdown。
- **接手入口**：`dsh tui --resume <session>`、`dsh headless --session-id <id>`、Python `resume_session()`、`ctx.agents.resume()`；SDK/ACP 可驱动同一 runtime，但无 native foreign importer；pre-release 版本敏感。
- **relay 现状**：无 dsh rescue descriptor/fixture/receiver；可用通用描述符声明来源，真实接手待验证。
- **限制**：SDK/ACP 可驱动同一 runtime，但无 native foreign importer；pre-release 版本敏感。
- **证据**：D/S/U；[CLI help](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/cli-help.md)、[persistence](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/subsystems/persistence.md)、[JSONL provider](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/session/session-persistence-jsonl/README.md)、[export](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/session-query/session-log-export/README.md)、[Python SDK](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/python/sdk/README.md)、[release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)。

## 5. 跨 harness 结论

1. **Native foreign-session import**：只有 Kimi Code 明确文档化导入 Claude Code/Codex 父会话；其 importer 跳过 subagent。
2. **First-party portability**：Antigravity App↔CLI；ZCode share-link import 到 ZCode；dsh ZIP 含 subagent logs。
3. **Protocol-level control**：Codex app-server、Kimi KAP/ACP、MiniMax SDK/ACP、dsh SDK/ACP 可编程驱动同一 runtime，但不是 foreign-session format importer。
4. **Subagent recovery 是产品特定能力**：Claude Code、Codex、ZCode、dsh 持久化 child/subagent 记录；Kimi 持久化 subagent wire logs 但排除在 Claude/Codex importer 外；MiniMax 用户态 subagent recovery 待验证。
5. **relay 基线 therefore**：通用 Card v2 + fresh launch 是跨 harness 子代理接力的可交付基线，已在合成 A/B/第八 harness 实验室通过；真实 harness 接手全部待验证。native resume/import 只能作为版本受限的可选优化，relay 不内置 native adapter。

## 6. 首批组合建议

| 组合 | 目标 | 证据门 | 限制 |
|---|---|---|---|
| Claude Code → Claude Code | 同 harness 基线，验证 receipt/快照/正确工作树 | 仓库 fixture + 官方 `claude --resume`/fresh 入口 | 原生 resume 可选，不能替代 card 回归 |
| Claude Code → Codex | 跨 harness fresh 基线 | Claude 来源实测 + Codex 官方 `codex resume`/`codex exec`/app-server 入口 | Codex 无 foreign importer，必须 fresh + card |
| ZCode → Claude Code | 第二来源族验证 | ZCode metadata/SQLite 实测（relay 侧）+ Claude fresh 入口 | ZCode share-link 不能跨产品 |
| Claude Code 父会话 → Kimi Code | native import 受限 follow-up | `kimi import-sessions` 官方文档 | **跳过 subagent**，不是子代理接力 |

> 截至 2026-12-02，上述组合只在合成实验室（`scripts/smoke-rescue-cross-harness.mjs`）通过；真实产品接手全部待验证（验证环境只探测到 Claude Code 2.1.325，Codex/ZCode 未安装）。合成通过不等于真实产品通过。

## 7. 仓库内已知缺口

1. 真实 harness 接手全部待验证；本环境只探测到 Claude Code 2.1.325，合成夹具通过不代表真实产品通过。
2. 没有针对具体产品的来源/接手 adapter（设计上由 `rescue.profiles` / `rescue.receivers` 声明）；真实产品字段映射与版本证据仍待补齐。
3. `source.harness` 当前记录来源描述符的 kind/id 占位，真实产品身份映射待后续任务；`source.version`/`entrypoint` 取决于描述符声明。
4. MCP 传输不做未知键校验（CLI 按 `inputSchema` 拒绝），为预存缺口。
5. native 恢复没有内置 adapter：声明式 receiver 只支持 fresh，native 只能由宿主注入函数式 receiver，且必须提供可核验版本锁（`receiverVersion` 必填且匹配 `versions`）；缺失或不匹配即拒绝并建议 fresh。
6. liveness 探针由描述符可选提供；没有探针时一律 `unknown`（不视为 dead），running/active 来源的自动派发需要显式 `force:true`。
