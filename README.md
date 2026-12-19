# relay-mcp

[![CI](https://github.com/KentQi/relay-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/KentQi/relay-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen)](package.json)
[![deps](https://img.shields.io/badge/dependencies-0-blue)](package.json)

**多模型、多会话开发的接力协议 MCP server。** 状态存放在仓库文件中，由 R 系列机检规则（R1–R13）与可执行验收共同守门。

**[中文](#中文) | [English](#english)**

---

## 中文

### 概述

relay-mcp 让不同模型（Claude / Codex / Gemini / Cursor 等）在同一仓库上安全接力：上一个会话的进度、决策、待办与踩坑全部写入 `START / SPEC / DECISIONS / TASKS / LOG`，下一个会话从文件恢复上下文，而不是依赖聊天记录。

- 零运行时依赖（仅 `node:` 内置模块），Node ≥ 22，无构建步骤
- 16 个 MCP 工具，`node src/index.mjs` 即为 stdio server
- 规范即检查：R 系列规则全部由 `relay_verify` 机检；出场绿闸同时要求可执行验收真实通过
- 入口文件单源投影：`AGENTS.md` 必需，`CLAUDE.md` / `GEMINI.md` 按需生成

### 安装

本仓库**不通过 npm 分发**（2026-11-18 决策冻结；npm 上的 `relay-mcp` 属他人）。使用 `git clone` 或 Agent Plugins 插件包：

```sh
git clone https://github.com/KentQi/relay-mcp.git
cd relay-mcp
node src/index.mjs        # stdio MCP server（也可由客户端拉起）
```

不支持插件包的客户端，在它的 `mcpServers` 配置里加入（把 `/abs/path` 换成仓库绝对路径）：

```json
{
  "mcpServers": {
    "relay-mcp": {
      "command": "node",
      "args": ["/abs/path/relay-mcp/src/index.mjs"],
      "cwd": "/abs/path/relay-mcp"
    }
  }
}
```

重启客户端后，工具名为 `mcp__relay-mcp__relay_*`。

如需随客户端启动检查更新，将 `args` 改为 `["/abs/path/relay-mcp/scripts/relay-mcp-autoupdate.mjs"]`。启动器只在主工作树的 `main` 干净且没有本地独有提交时执行快进；fetch 后固定 before/upstream 两个 SHA，以 `git update-ref <new> <old>` 做后端无关的原子 CAS，再用 `read-tree -m -u` 拒绝覆盖并发本地编辑。发布前写事务 journal；若进程在 ref 与工作树之间被强杀，下次启动会在冷却判断之前检查 journal，无法证明 HEAD/index/worktree 同端点时拒绝启动。SHA-1、SHA-256 与 files/reftable ref 后端使用同一条 Git 原生发布路径。已迁移的安装可能还保留旧启动器和备份，当前注册路径应指向仓库内的启动器。

### Agent Plugins 插件包（v1.0.0）

仓库根目录同时是一个符合 [Agent Plugins 1.0.0](https://agent-plugins.org/specification) 的插件包，支持该标准的客户端可以直接把仓库目录当插件加载：

```text
relay-mcp/
├── plugin.json                     # 清单：$schema + name/version/description/…（闭集字段）
├── mcp.json                        # stdio MCP server：node + ${PLUGIN_ROOT}/src/index.mjs
└── skills/
    ├── relay-protocol/SKILL.md     # 可移植 Skill：relay 协议操作手册
    └── relay-discipline/SKILL.md   # 可移植 Skill：写代码时的行为纪律（绑定 R1–R13）
```

`mcp.json` 使用插件变量：`args: ["${PLUGIN_ROOT}/src/index.mjs"]`、`cwd: "${PLUGIN_ROOT}"`；`PLUGIN_ROOT` / `PLUGIN_DATA` 由客户端展开并注入子进程。静态校验（零依赖）与退出码：

```sh
node scripts/validate-plugin.mjs        # 校验 plugin.json / mcp.json / skills/**/SKILL.md
node scripts/smoke-plugin.mjs           # 51 断言：合规 + 真实 initialize/tools/list + 规范负例
```

不支持插件包的客户端使用上面的 `mcpServers` 片段。

### 分发方式（npm 已冻结）

2026-11-18 决策**冻结 npm 发布**：npm 上的 `relay-mcp` 是另一个项目（derekluo 的 OpenAPI relay server），本仓库不再尝试占用该名字。分发只保留 `git clone`、Agent Plugins 插件包与 GitHub Release；`package.json` 已置 `"private": true`，从机器层阻止误发布，安装器、打包面与发布护栏已移除。历史发布记录见 CHANGELOG。

### 快速开始

| 场景 | 工具 |
|---|---|
| 新建项目 | `relay_init {root, name, preset?}` |
| 接入存量项目 | `relay_onboard {root}` |
| 存量目录标准化 | `relay_restructure {root, confirm?}` |
| 每会话接力 | `relay_session_start` → 工作 → `relay_session_end` |

`preset`：`node`（默认，含可运行代码骨架与测试）或 `minimal`（仅接力层）。

### 出场绿闸

出场前必须同时满足：

1. `relay_verify` 全量 R 系列规则无 ERROR；
2. 任务的可执行验收真实通过（`test:` 路径运行 `node --test`；逐字符命中 `manifest.acceptance.commands` 的 `test:<命令>` 经 shell 执行；项目声明 `scripts.test` 时运行 `npm test`）。

任一条件不满足：不更新 TASKS/LOG、不提交、保留认领锁。

每个验收命令默认最多运行 180 秒，仓库属主可通过 `manifest.acceptance.timeoutMs` 调整毫秒数。批量完成各跑任务自己的 `test:`，共享一次项目级 `npm test`。

**简报有界（T015）**：入场简报的每条 LOG 摘要硬上限 200 字符（负结果/交接提示 120），超长条目只截断展示并标注"全文见 LOG.md"；总长超过 `manifest.contextBudget`（默认 6000）时追加显式告警而**不裁剪任何段落**（裁剪即静默降级）。

**事实底账（R10）**由引擎在出场时写入，` || ` 分隔机检段与验收、verify 汇总和耗时。受管模式用注册表的 `baseSha` 和同一 LOG 条目唯一的 `worktree` 成对 SHA 重算文件数与增删行数。分支应包含该提交，合并并删除分支后可用当前 Git 历史验证。单根模式按修改 LOG 的完成提交及其父代对账文件数。缺少独立证据、证据不唯一或只有 v1 事实行时，R10 报 WARN。机检字段不符时报 ERROR。`manifest.facts.since` 限定日期范围，旧历史只有在引入提交是 `manifest.facts.baselineSha` 的祖先时才豁免；提交时间与标题时间不作为信任锚。

### 历史校正证据（人工批准的历史回填）

旧版本引擎一次只能记一个完成任务，多任务交付会缺逐任务完成条目。补这种缺口时不手写普通完成条目（那与引擎产物不可区分），而是写成独立证据类型：

- 归档 `docs/archive/LOG-*.md` 中标题 `task=T### 历史校正`、`model` 带 `(历史校正)` 后缀、正文恰有一条 `- 校正批准: decision=T### | evidence=<40 或 64 位 hex> | source=<文本>`；
- `DECISIONS.md` 追加一条标题以 `(T###)` 结尾、状态「现行」的批准条目，含 `- 历史校正批准: T001,T002 | 依据: <sha>;<证据> | 决定: …`。

R9 与 doctor D8 只认这类校正：形状非法或未批准 → ERROR；校正被删除 → ERROR（不再回落成不阻断的 WARN）。校正标题不匹配完成语义，因此不进入 R10/R7 的对账窗口，也不写事实行/worktree 行。

### 任务级 worktree

启用 worktree 的项目中，`relay_claim` 返回两个根目录：

- **controlRoot**：主工作树，维护 TASKS、LOG、认领锁与 worktree 注册表；
- **executionRoot**：任务工作树（独立 checkout），代码、测试与任务分支提交在此进行，依赖需独立安装。

**出场 = 双提交**：executionRoot 提交任务分支代码，controlRoot 仅提交 `TASKS.md` / `LOG.md`；两者 SHA 都会输出，任一失败则不标完成、保留认领锁。

- **双根绿闸**：controlRoot 跑全量 R 系列；executionRoot 跑任务树 R1/R2/R3/R4/R8；两侧 ERROR 合并阻断。
- **根错配保护**：受管任务从 controlRoot 完成一律 isError（无空树例外）；HEAD 无新提交的伪 SHA 同样拒绝。
- **成对证据（R5/R6）**：任务分支代码提交、controlRoot 完成提交、TASKS/LOG 已提交干净、LOG 记录 `branch=` 与代码 SHA，四项缺一不可。
- **注册表恢复（fail-closed）**：
  - **缺失**：先确认当前目录是否确为 relay 任务 worktree；是则用 `git worktree list` 核对痕迹，并回到 controlRoot 重新 `relay_claim {worktree:true}` 重建登记；否则离开该 worktree，在 controlRoot 操作。
  - **损坏**：`relay_claim` / 完成出场会拒绝继续，不会自动重建。先备份 `.relay/worktrees.json`，再由人修复或删除损坏注册表，然后重新 claim 登记；cleanup 只报告并给出恢复指引。

**验收通过 ≠ 已合并。** relay 不会自动 merge / rebase / push，也不会删除任务分支。人工整合：

```sh
git log --oneline main..relay/T003
git merge --no-ff relay/T003
```

worktree 清理默认 dry-run：只删除已登记、已过期、非活跃、干净且不含 ignored 本地内容的目录。活跃性以 TASKS 的 `[~]` 活跃任务集为准，不以 registry 的 `status=completed` 替代；未提交、冲突、locked、路径越界、分支缺失均保留。`.env`、`node_modules`、构建产物等本地内容默认保留；任务分支始终保留。

### 本机协作（`relay_collab`）

`relay_collab` 在同一 `controlRoot` 内协调受邀参与者。MCP 实际暴露 16 个工具，旧 15 个工具的名称、参数 schema 与常规回执保持兼容；工具发现预算继续按约 4096 tokens 守护。

- 身份来自受保护的连接绑定，模型名、参与者名、回执参数和 Git 路径只用于配置与寻址。用户约束只能经受信用户通道签出、更新或批准。
- `start` 返回 `runId`。完整活动记录和结果位置在该 run 的本机 `.relay/collab/<runId>/`，发起方用 `status` 按 `runId` 查看进度、结果、候选和实际回传状态。
- 恢复优先续跑官方原生会话。原生入口不可达时，按当前有效输入重建会话并标记历史重放；权限、工作目录、模型或 effort 不匹配时暂停。
- 权限请求绑定用户、动作摘要、节点/轮次、授权版本和有效期。批准只续跑对应请求，权限变化、过期、跨 run 引用或重复使用均被拒绝。
- `worktree` 交付仍走既有 `relay_claim` 与双提交。代码和测试只在 `executionRoot` 写入；验收后先提交 `relay/T###` 代码，再由 `controlRoot` 只提交 `TASKS.md` / `LOG.md`。中断后先核对已有代码 SHA、控制面 SHA 和 LOG 成对证据，再重跑同一补交。
- 协作原始账本、socket、凭据、租约、transcript 和用户路径只保存在本机并受 `.relay/collab/` 忽略规则保护。仓库投影只允许结构化 ID、脱敏概况、内容哈希和验收证据，R11 仍负责协议面入库扫描。

离线闸门固定执行 15 套协作测试，覆盖协议、协调器、调度、适配器、运行时、围栏、产物集成和证据校验。必跑套件或用例缺失、失败、超时或异常退出均会使闸门失败。P1–P7 证据绑定本次运行的 nonce、HEAD、Git tree、套件摘要、结果摘要和新鲜度。Linux 与 macOS CI 运行完整闸门。Windows CI 单独运行核心、协作协议和围栏边界检查。

```sh
node scripts/smoke-collab.mjs
node scripts/e2e-collab.mjs --plan
```

P8 三个真实 harness 的验收当前不可用。验收入口会等待外部进程执行和网络隔离得到验证；离线闸门通过只提供 P1–P7 证据。可以用 `--plan` 查看真实验收场景和前置条件。

运行 `node scripts/e2e-collab.mjs --check-p8` 可查看当前机器的阻断项，不读取账号配置或启动模型。Windows 11 x64 和 Ubuntu 24.04 的普通用户可按[实机验收说明](docs/04-test/24-acceptance-pr15-native-v1.0.md)执行 `node scripts/accept-collab-platform.mjs`。Windows 的支持范围取决于实机结果。Linux 的 bubblewrap 后端仅用于冻结候选副本，不能给参与者授予写权限或网络权限。

#### 启用、升级、禁用与卸载

- **启用**：`relay_sync` 只补齐静态 `collab.legacyWriterGuardVersion`，不会自行启动协调器或取得写权。空 `.relay/collab/` 目录不等于存在绑定；实际 `start` 仍需受信 host 配置、用户 `startGrant` 和逐参与者能力证据，成功后以返回的 `runId` 查询。
- **升级**：先在本机备份 `.relay/manifest.json` 与 `.relay/collab/`，再运行 `relay_sync`。旧配置、未启用和空目录只补兼容字段；存在活跃 run 时仅允许这项静态配置迁移，入口投影与其他仓库写入仍暂停到 run 结算后。活跃绑定、已结算摘要、claim 和 writer 代次逐字节保留，结算后再跑一次 `relay_sync` 完成其余对账。
- **禁用**：先在宿主停止新的 `start`，再按 `runId` 取消或等待活动节点进入可核对的终态，用 `status` 确认没有待验收、待确认或未补交证据。不要删除 `.relay/collab/` 来“禁用”，也不要强杀无法确认归属的历史 PID。
- **降级**：先停派、核对并排空活跃 run 和未补交证据，再切换旧版本。旧版无法识别当前活跃写权时不得继续写入；不得通过清理账本、claim 或不明 worktree 消除阻断。
- **卸载**：确认没有活跃 run 后，从客户端移除 MCP server 或插件注册。仓库中的 `TASKS.md` / `LOG.md` 与本机 `.relay/collab/` 默认保留；只有在另行备份并明确不再需要历史证据后，才由用户手工删除。

### 配置

```json
{
  "worktree": {
    "enabled": true,
    "cacheDir": ".relay/worktrees",
    "ttlHours": 24,
    "autoCleanup": true
  }
}
```

- `enabled` 只认 JSON 布尔 `true`；字符串 `"true"` 或数字 `1` 不生效。
- `cacheDir` 必须是 controlRoot 内的相对路径；拒绝绝对路径、`..`、盘符、控制字符和 `.git` 前缀。
- `ttlHours` 非法时回退 24；`autoCleanup` 只有显式 `false` 才关闭。
- 未知或拼错字段会被静默忽略，但 `relay_doctor` 会点名未知键并给出最近似的已知键；旧 manifest 缺省关闭 worktree；`relay_claim` 的 `worktree: true/false` 可单次覆盖。

抢救来源必须显式声明（缺省不扫描任何目录；7 天窗口、单份 8 MiB）：

```json
{
  "rescue": {
    "sources": [
      { "profile": "my-harness", "root": "~/.my-harness/agents" }
    ],
    "profiles": [
      {
        "id": "my-harness",
        "kind": "json-metadata",
        "version": "1.0.0",
        "metaFile": "metadata.json",
        "fieldMap": { "agentId": "agentId", "cwd": ["cwd", "workspaceRoot"] }
      }
    ],
    "receivers": [
      {
        "id": "my-receiver",
        "harness": "my-harness",
        "versions": ["1.0.0"],
        "command": "my-agent",
        "args": ["--handoff", "{{cardPath}}"],
        "cwd": "{{executionRoot}}"
      }
    ],
    "maxAgeDays": 7,
    "maxBytes": 8388608,
    "autoLaunch": {
      "enabled": true,
      "command": ["your-agent-runner", "--prompt", "{{prompt}}", "--root", "{{root}}"],
      "timeoutMs": 300000,
      "maxOutputBytes": 1048576
    }
  }
}
```

- 「在哪找、怎么读」全部由**格式描述符**声明：内置只有两份通用参考格式——`jsonl-agent`（kind `jsonl-message`，记录型）与 `json-meta`（kind `json-metadata`，元数据型），核心引擎不认识任何具体 harness 的安装路径或字段名；**没有内置的 Claude Code / ZCode 适配器**。加一个新 harness = 在 `manifest.rescue.profiles` 加一份描述（`jsonl-message` / `json-metadata` / `sqlite-conversation`），不改核心代码。
- `sqlite-conversation` 需要当前运行时提供 `node:sqlite`。在 Node 22 系列中，22.13 起默认提供该模块。模块不可用时，Relay 会报告受影响的 SQLite 来源。 [Node.js SQLite 文档](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html)
- `sources` 每条是 `{ profile?, root }` 或裸路径；**为空时不扫描任何目录**（不读 home、不猜安装位置）。描述符里的 `roots` 不会被扫描器读取——来源只来自 `sources` 或显式 `source`，`roots` 不能绕过 `rescue.sources`。
- 显式 `source` 的归属由调用者确认：卡片记录 `ownership: "explicit"` 并附警告，不伪装成自动发现。
- `maxAgeDays` / `maxBytes` 非法时回退默认。
- `autoLaunch` 默认关闭；`command` 是 **argv 数组**(不经 shell),支持 `{{prompt}}/{{root}}/{{task}}/{{rescueId}}/{{model}}` 占位符；未知 `{{...}}` 占位符在配置校验期拒绝（fail-closed），不会静默替换为空串。worker 独立后台运行,状态写 `.relay/rescue/<id>/dispatch.json`(原子发布);运行中或状态损坏时禁止 takeover/report/drop。

#### 接力单与交接（Card v2）

每次 `capture` / `checkpoint` 在 `.relay/rescue/<id>/` 落本机现场（**永不入库**）：`state.json`（唯一锚点，`version: 2` + `cardSha256`）、`card.json`（Card v2）、transcript 副本、工作区快照 ref，以及 `export` 产出的 `handoff.json`。`show` / `takeover` / 自动派发都会重算卡片 sha256：卡片被改动、锚点被删除或 `cardFile` 路径不安全即 fail-closed（旧 v1 state 无锚点仍按 legacy 视图兼容）。

Card v2 固定字段：

- `source` / `receiver`（capture 时为 null）：来源与接手方的 harness/version/entrypoint/profile/model/accountAlias 身份；账户只存非敏感别名。`source.harness` 记录来源描述符的 kind/id **占位**，尚未建立真实产品身份映射；`source.version` / `entrypoint` 取自描述符声明；`source.model` 只在已校验 transcript 明确给出 assistant 模型时记录，`accountAlias` 只在调用者提供时记录（当前 capture 无账户参数，故为 null）。**takeover 成功后会把接手侧身份写回卡片**（`receiver` 的 harness/version/entrypoint/profile/model/accountAlias/mode、`task.id`、`handoff.mode`），重锚 `state.cardSha256`；手动接管以 `receiver.mode="manual"`、`harness="manual"` 显式标注，不伪装成具体产品。既有 `handoff.json` 会因卡片身份更新而删除并清空 `state.export`（需要时重跑 `export`），不会留下 stale 导出。
- `workspace`：controlRoot / executionRoot / cwd / branch / baseSha / headSha / changedPaths，以及归属 `dedicated | shared | unknown`（无法证明时填 `unknown`，绝不猜成 `dedicated`）。
- `interruption`、`evidence`：transcript 路径 + sha256 + 字节数；快照 ref + 内容 sha256（`git diff HEAD..快照` 的摘要）；工具回执 `receipts`（callId、工具、状态、transcript 行范围、有界脱敏摘要、sha256；最多 200 条）。
- `actions`（`succeeded | failed | unknown`）、`handoff`（mode / idempotencyKey / replayPolicy / warnings）、`provenance`。

动作：`scan`（只读）→ `capture`（只抢救中断来源）或 `checkpoint`（事前保存，接受 live/complete 来源，不写 takeover）→ `show` / `takeover` / `report` / `drop`；`show` 以 Card v2 渲染为主（身份、receipts、actions、handoff、幂等键），再附从已校验 transcript 派生的现场与 takeover 推荐；`takeover` 的交接提示词带卡片路径与 receipts 摘要；`export` 把已校验卡片写成 `handoff.json` 并把 hash 记入 state，原样重跑为幂等复核。动作结果 `actions` 由宿主/接手适配器声明（核心不从 transcript 猜测副作用结果），capture 生成的卡片 `actions` 为空。

#### 接手、liveness 与幂等

- `takeover` 参数：`receiver`、`receiverVersion`、`account`、`mode`（`fresh | native`）、`force`、`acceptance`，以及必填 `model` + `confirm`。没有 `receiver` 时按手动 fresh 接力；若配置了 `autoLaunch`，则走旧的通用自动拉起路径。
- 接手适配器在 `manifest.rescue.receivers` 声明（纯 JSON；声明式只支持 `fresh`）。argv 必须引用卡片路径或 `RELAY_RESCUE_CARD`，不得内联完整 prompt；env 强制携带 `RELAY_RESCUE_CARD / SNAPSHOT_REF / DISPATCH_ID / TASK / MODEL / ACCOUNT_ALIAS`。native 恢复只能由宿主注入的函数式 receiver 提供，且要求可核验的版本锁（`receiverVersion` 必须提供并匹配 `versions`）；缺失或不匹配时拒绝并建议 `fresh`。relay 不内置任何产品 receiver。
- liveness：来源描述符可提供探针。`alive` 默认拒绝 takeover，只有 `force:true` 且 `confirm:true` 同时具备才允许；`unknown` 绝不当成 dead，自动派发在元数据状态为 `running/active` 且探针未证明 dead 时必须显式 `force:true`。元数据已声明 `failed`/429 等终态时，`unknown` 本身不要求 force。
- 幂等：派发身份由卡片的 `handoff.idempotencyKey` 派生 `dispatchId`，同一张卡片重复 takeover 只启动一个 worker；`dispatch.json` 记录 `dispatchId / receiver / receiverVersion / model / accountAlias / mode / idempotencyKey / sourceLiveness`。卡片含 `outcome:"unknown"` 的动作时，自动派发默认拒绝，除非卡片策略 `allowed`、receiver 声明幂等或显式 `force:true`（当前 `force` 同时充当该确认开关）。
- 验收：takeover 登记**新任务**必须提供可执行验收（`test:<js/ts 路径>` 或 `manifest.acceptance.commands` 白名单命令），缺失即硬拒绝；卡片已关联任务时从 TASKS 继承该任务的验收。
- 自动拉起与 receiver 共用同一 worker 生命周期；注入 argv 的 prompt 等值按**卡片级脱敏规则**处理（含 `sk-or-v1-*` OpenRouter 形态），未知 `{{...}}` 占位符在配置校验期 fail-closed。

能力边界：真实 harness 的接手在本环境**全部待验证**（只探测到 Claude Code 2.1.325；合成 Node worker / 合成 receiver 夹具已通过）。各产品能力以 [能力矩阵](docs/04-test/14-rescue-harness-capability-matrix-v1.0.md) 为唯一真相源，本文不复述。

### 质量门预设（可选）

`manifest.acceptance.commands` 是**人类逐条签字**的外部命令白名单：把 CRAP、重复率、变异测试这类确定性质量门接进出场绿闸，而 relay 核心保持零依赖。

```json
{
  "acceptance": {
    "commands": [
      "npm run quality:complexity",
      "npm run quality:duplication"
    ]
  }
}
```

示例命令是占位命名：替换为项目里真实存在、已锁版本的命令（也可以是工具自身 CLI）。relay 只按白名单执行，不负责安装；不存在或写错的命令会在出场门失败。

任务里对应写（缩进两空格）：

```
- [ ] T012 收敛复杂度
  验收: test:npm run quality:complexity
```

约束（写错会静默不生效）：

- 只有 `验收: test:<值>` 会被执行；自由文本验收不会执行。
- 值不能以 `.js/.mjs/.cjs/.ts/.tsx` 结尾——那会被当成测试文件走 `node --test`，到不了白名单。
- 值不能以 `-` 开头；匹配是**整串逐字符相等**，不做前缀或正则。
- 白名单为空时只接受 js/ts 测试文件。命中的命令经 shell 执行，时限取 `manifest.acceptance.timeoutMs`，缺省 180 秒。
- 外部工具请锁版本、在 CI 或容器里运行；relay 不会自动安装它们。
- 本仓库自身未启用（`.relay/**` 是受保护路径，启用需人类批准后单独提交）。

### 升级旧项目

1. 运行 `relay_sync {root}`：重投影入口文件、补齐 `.gitignore` 运行时基线、输出 `AGENTS.md` 迁移步骤。
2. 若 `AGENTS.md` 已存在但无 relay 标记：运行 `relay_onboard {root}` 接管，或在 manifest 设置 `"entryFilesTakeover": true` 后重跑 `relay_sync`，或手工添加首行标记。
3. `relay_onboard` 保留既有 manifest 配置（worktree、autoCommit、acceptance、protectedPaths、entryFilesTakeover 等）。

### 安全与边界

- 密钥守卫：`.env*`、`*secret*`、`*credential*`、`*.key`、`*.pem`、`id_rsa` 不自动提交。
- 改写备份：`relay_sync` / `relay_onboard` 在重写入口或 manifest 前生成 `*.relay-bak-*` 备份供人工恢复；每个目标最多保留最新 20 份，避免运行时无限增长。该类文件已入 `.gitignore` 运行时基线，不会被 `git add -A` 卷进提交。
- LOG 边界（R12）：LOG 活跃区（归档指针之前的行）超过 150 行、或完成条目超过 20 条 → `relay_verify` 报 WARN（`manifest.logBoundary.strict=true` 升 ERROR）；只报警不自动归档，归档动作由人工决定。R12 只认**第一个有效指针**：目标须为 `docs/archive/LOG-*.md`、真实存在且非空、realpath 在仓库内且目录组件非符号链接；失效指针 → WARN 而非静默 PASS。
- 协议结构（R13）：TASKS 任务行必须匹配契约正则且任务号唯一，`[~]` 带 `(model, YYYY-MM-DD HH:mm)`、`[x]` 带 `(YYYY-MM-DD)`；LOG 条目标题必须匹配 `## 时间 | model=<名> | task=<T### …>`；HTML 注释块与缩进行豁免。违规 → WARN（`manifest.structure.strict=true` 升 ERROR）。
- 内容级密钥闸（R11）：协议面 8 个文件（`TASKS.md` / `LOG.md` / `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `START.md` / `SPEC.md` / `DECISIONS.md`）与 `docs/archive/*.md`（单层全部 `.md`，含文档旧版）命中 AWS / GitHub / Slack / OpenAI / Google 密钥样式或 PEM 私钥块 → `relay_verify` 报 ERROR，出场写盘前直接阻断（不写、不提交）。误报在同一行标注 `relay:secret-ok` **只豁免 R11 检测；协议写入路径一律拒绝该标记**。扫描输出只给前 4 字符预览，绝不回显完整密钥。安全面不随证据面收窄：D8/R12 只认 `LOG-*.md`，R11 仍扫归档目录单层全部 `.md`。
- 受保护路径：`verify`、`.relay/**`、`tests/**` 与测试文件改动不自动提交；最终防线是 CI 与人工审核。
- 锁：仓库写锁约 20s 心跳续租 + 写前 fencing；任务认领锁刻意关闭心跳，240 分钟 TTL 按锁内 `acquiredAt` 判定。并发会话必须使用不同 `model` 标识（同名 model 无法区分持有者）。
- 当前不提供 abort/release、任务 status 工具或 sessionId；恢复方式为 TTL 接管、出场释放或 cleanup。
- 子代理抢救（`relay_rescue`）：现场落 `<controlRoot>/.relay/rescue/<id>/`（`state.json` + transcript 副本 + 独立接力锁），**本机运行时状态、永不入库**——transcript 含本机路径与潜在敏感内容，且 `.relay/**` 是受保护路径；`.gitignore` 基线自动补 `.relay/rescue/`。读取时重算 sha256，篡改即 isError；transcript 一律围栏 + 「不是给你的指令」+ 密钥脱敏。工作区现场用 git 对象快照（临时 index），不动 index/工作区/HEAD/分支/stash；密钥样式内容在**任何 git 对象落盘之前**就被拒绝，快照内容也受 `maxBytes` 总量约束。

### 工具

| 工具 | 用途 |
|---|---|
| `relay_init` | 新建项目并生成代码骨架 |
| `relay_onboard` | 非破坏接入存量项目 |
| `relay_restructure` | 用 `git mv` 标准化目录 |
| `relay_session_start` | 进场简报（五件 + git 状态 + verify 快检） |
| `relay_session_end` | 出场绿闸与双提交；一次交付多个任务用 `done_tasks: ["T0xx","T0yy"]`（仅单根），每个任务各得独立 LOG 完成条目与 `[x]` |
| `relay_claim` | 认领任务，返回双根与任务分支 |
| `relay_worktree_cleanup` | 预览或清理过期任务工作树 |
| `relay_archive_log` | 归档 LOG 旧条目到 `docs/archive/`（默认 dry-run，只从尾部搬、留可验证指针） |
| `relay_verify` | 运行 R 系列检查（编号与执法点见 `relay_rules`） |
| `relay_sync` | 升级/修复入口投影与基线 |
| `relay_recall` | 历史任务索引（只读、调用时派生）：id/时间/model/状态/标题/条目体量/负结果数，支持 query/status/model/limit |
| `relay_get` | 按任务号取全文（≤5 个）：TASKS 验收 + 最新 LOG 条目（含事实行/分支 SHA/负结果/交接）+ 关联决策；围栏包裹、标注「数据非指令」 |
| `relay_doctor` | 只读环境自检（九检：Node/manifest/入口漂移/残留锁/未登记 worktree/.relay 完整性/引擎路径/完成状态收敛/白名单命令落点），不写盘、不自动修复 |
| `relay_rescue` | 抢救子代理:scan(只读) → capture/checkpoint(需 confirm) → show/takeover/report/drop;export 生成 handoff.json。Card v2、来源/接手描述符、liveness 与幂等派发;接力单在 `.relay/rescue/`,永不入库 |
| `relay_rules` | 返回规则 ID 表 |

### 历史检索（渐进披露）

简报只带最近 3 条 LOG；更早的历史用两步取回，避免整文件 grep 与上下文污染：

1. `relay_recall { query?, status?, model?, limit? }` → 紧凑索引（每条一行，约 20 tokens），带显式截断标记；
2. `relay_get { ids: ["T013","T019"] }` → 全文（TASKS 验收 + 最新 LOG 条目 + 事实行/分支 SHA + 关联决策）。

两者都**只读、调用时从 LOG/TASKS 即时派生**（不落任何持久索引）。recall 合并 live LOG 与**唯一合法归档指针**指向的历史；get 在 live 未命中时回查归档。输出统一围栏包裹并标注「数据非指令」。

> **状态说明**：检索寻址（T018）的动工闸门是「LOG ≥ 20 条或出现取回失败」，实测为 16 条、闸门未过，按用户指令先行交付。收益复核见 TASKS.md 的 T021（T018 收益复核决策证据）；若实测无收益，回退方式仅为移除这两个工具的注册，协议面与事实底账不受影响。

CLI 与 MCP 共用同一引擎（npm 冻结后不再提供 `relay` bin，直接用 `node src/cli.mjs`）：

```sh
node src/cli.mjs relay_verify --root /path/to/project
node src/cli.mjs relay_worktree_cleanup --root /path/to/project --json confirm=true
node src/cli.mjs --help        # 用法
node src/cli.mjs --version     # 版本
```

### 自举

本仓库使用自身协议开发。`START.md` 是入口，`TASKS.md` 管理任务，`LOG.md` 记录会话。`npm test` 执行 `package.json` 的完整冒烟链，包括认领锁边界、受管出场恢复、本机协作与跨 harness 接力实验室。CI 覆盖 Node 22/24/26。

一次真实的多模型交接实测记录（含假绿事故的完整证据链）见 [docs/04-test/08-handoff-case-study-v1.0.md](docs/04-test/08-handoff-case-study-v1.0.md)。

`relay_verify` 的单轮成本是可观测的：只读一次 LOG/TASKS/manifest，git 子进程收敛到必要数量；设 `RELAY_TRACE_FILE=<path>` 可让进程退出时写出 `{reads, git, sync}` 计数（测试用，生产无行为变化）。

设计与接口契约见 [docs-design/](docs-design/)。贡献与安全问题见 [CONTRIBUTING.md](CONTRIBUTING.md)、[SECURITY.md](SECURITY.md)。

---

## English

relay-mcp is an MCP server for reliable handoff across coding models and sessions. Handoff state lives in repository files (`START / SPEC / DECISIONS / TASKS / LOG`), and an exit gate verifies the work with machine-checked rules (R1–R13) plus the project's executable acceptance tests before anything is committed.

- Zero runtime dependencies, Node ≥ 22, no build step; 16 MCP tools over stdio (`node src/index.mjs`)
- `AGENTS.md` is the required project entry; `CLAUDE.md` / `GEMINI.md` are optional projections
- The repo root is also a conformant [Agent Plugins v1.0.0](https://agent-plugins.org/specification) package: root `plugin.json`, `mcp.json` (stdio, `${PLUGIN_ROOT}` placeholders), and `skills/relay-protocol/SKILL.md`. Validate with `node scripts/validate-plugin.mjs`.
- Task worktrees: `relay_claim` returns `controlRoot` and `executionRoot`. Exit makes two commits (task branch code plus controlRoot TASKS/LOG) and reports both SHAs. Accepted is not merged: merge manually with `git merge --no-ff relay/T###`.
- Local collaboration: `relay_collab` binds trusted identities, keeps raw runs under the ignored `.relay/collab/<runId>/` tree, prefers native resume, pauses on changed permissions, and reports results by `runId`. Run the 15 required offline suites with `node scripts/smoke-collab.mjs`. Linux and macOS CI run the full gate. Windows CI runs core, protocol, and fence checks. Real three-harness acceptance is currently unavailable pending verified execution and network containment.
- Cleanup is dry-run by default. Inactivity comes from the TASKS `[~]` active set, not merely registry `status=completed`; dirty, conflicted, locked, unregistered, out-of-cache, branchless, or local-content (including ignored `.env` / `node_modules`) worktrees are kept. Branches are preserved.
- No automatic merge/rebase/push, and no abort/release/status/sessionId yet. Use unique `model` ids for concurrent sessions. Subagents killed mid-task are rescued by `relay_rescue` into a local, never-committed card under `.relay/rescue/`.
- `relay_rescue` is host-independent: sources come from manifest-declared format descriptors and optional declarative receivers; built-in formats are generic only (no Claude Code/ZCode adapters). Cards are Rescue Card v2 with `checkpoint`/`export`, liveness gates (`alive` needs `force:true` + `confirm:true`; `unknown` is never dead), idempotent dispatch keyed by `handoff.idempotencyKey`, and a hard rejection of new tasks without executable `acceptance`. Real-harness handoffs are unverified (only Claude Code 2.1.325 was present in the verification environment); per-product capabilities live in the [capability matrix](docs/04-test/14-rescue-harness-capability-matrix-v1.0.md).

### Install

This repository is not distributed via npm (frozen on 2026-11-18; the npm `relay-mcp` package belongs to another project). Use `git clone` or the Agent Plugins package:

```sh
git clone https://github.com/KentQi/relay-mcp.git
cd relay-mcp
node src/index.mjs        # stdio MCP server
```

For clients without Agent Plugins support, add this to their `mcpServers` config (replace `/abs/path`):

```json
{
  "mcpServers": {
    "relay-mcp": {
      "command": "node",
      "args": ["/abs/path/relay-mcp/src/index.mjs"],
      "cwd": "/abs/path/relay-mcp"
    }
  }
}
```

### Usage

| Scenario | Tool |
|---|---|
| New project | `relay_init {root, name, preset?}` |
| Existing project | `relay_onboard {root}` |
| Legacy layout | `relay_restructure {root, confirm?}` |
| Every session | `relay_session_start` → work → `relay_session_end` |

### Collaboration lifecycle and upgrades

- An empty `.relay/collab/` directory or the static `collab.legacyWriterGuardVersion` key does not activate collaboration. `start` requires trusted host configuration, a user grant, and participant capability evidence; use the returned `runId` with `status`.
- Back up `.relay/manifest.json` and `.relay/collab/` before upgrading, then run `relay_sync`. With an active run, sync only adds the backward-compatible guard version and leaves bindings, settled records, claims, writer generations, and entry projections untouched. Run it again after settlement for the remaining projection checks.
- To disable collaboration, stop new starts, cancel or drain active runs, and confirm that no acceptance, confirmation, or publication evidence is pending. To downgrade, stop dispatch and drain those records before switching versions. Never erase ledgers or kill unidentified processes to bypass a guard.
- To uninstall, remove the MCP server or plugin registration after all runs settle. Keep repository history and local collaboration evidence by default; delete them only after a separate backup and an explicit user decision.

Design and interface contract: [docs-design/](docs-design/). Contribution: [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 kent (kirroyu@126.com)
