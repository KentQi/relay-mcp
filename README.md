# relay-mcp

**换个 AI 编程助手，接着上次的任务做。** Relay 把任务、决策和验收结果保存在 Git 仓库里。下一个会话能查到谁在负责、哪些办法试过了，以及还差什么才能交付。

[![CI](https://github.com/KentQi/relay-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/KentQi/relay-mcp/actions/workflows/ci.yml)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-38783e)](package.json)
[![Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue)](LICENSE)

[项目首页](https://kentqi.github.io/relay-mcp/) · [快速试用](#安装) · [接入已有项目](#接入已有项目) · [工具速查](#工具速查) · [操作手册](docs/operations.md) · [English](#english)

## 一次交接如何完成

假设一个助手修复了 CSV 导出的乱码，但回归测试仍然失败。Relay 保留任务认领，不登记完成。修复并通过验收后，助手把修改结果、失败尝试和下一步写进交接记录。另一位助手打开仓库就能沿着记录继续。

![业务逻辑图。读取交接记录，认领任务，完成改动，检查交付。未通过则修复重试，通过后登记结果，交给下一位。](docs/diagrams/workflow.svg)

| 你想知道 | 打开文件 | 让助手做什么 |
| --- | --- | --- |
| 从哪开始，什么算完成？ | `START.md`、`SPEC.md` | 读取项目简报和验收条件 |
| 谁在做这件事？ | `TASKS.md` | 选取待办、认领任务，按需创建独立工作树 |
| 当时为什么这样做？ | `DECISIONS.md`、`LOG.md` | 搜索历史任务，按任务号取回决策和试错记录 |

## 安装

需要 **Git 和 Node.js 22+**。无需构建，也无需安装运行时依赖。请从本仓库克隆，或用支持 [Agent Plugins](plugin.json) 的客户端加载仓库根目录。npm 上的同名包属于其他项目。

```sh
git clone https://github.com/KentQi/relay-mcp.git
cd relay-mcp
node src/cli.mjs relay_doctor --root .
```

最后一条命令只检查环境。想先体验一次交接，可以在 macOS 或 Linux 终端中创建临时项目。下面的命令只在临时目录里初始化 Git、生成示例任务并创建首次提交。

```sh
demo="$(mktemp -d)" || exit 1
node src/cli.mjs relay_init --root "$demo" --json preset=minimal
node src/cli.mjs relay_session_start --root "$demo"
node src/cli.mjs relay_verify --root "$demo"
```

你会看到项目简报、建议认领的任务和规则检查汇总。再次运行 `relay_session_start` 即可从同一项目恢复上下文。项目文件和 Git 记录随仓库共享，原始聊天记录保留在本机。

## 接入 MCP 客户端

支持 `mcpServers` 的客户端可使用以下配置。把路径改成 **relay-mcp 安装目录**下的绝对路径，重启客户端后查找 `relay_session_start`。

```json
{
  "mcpServers": {
    "relay-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/relay-mcp/src/index.mjs"]
    }
  }
}
```

## 接入已有项目

**先确认目标仓库的工作区干净。** `relay_onboard` 会写入项目文件，改写既有入口前会备份。在 Git 仓库中，它会尝试用 `git add -A` 暂存全部改动并创建本地提交。

在 relay-mcp 安装目录运行下面的命令。把 `/path/to/project` 换成**要接力开发的项目目录**。也可以让助手调用同名工具并显式传入 `root`。省略 `root` 时会使用服务进程的工作目录。

```sh
node src/cli.mjs relay_onboard --root /path/to/project
node src/cli.mjs relay_session_start --root /path/to/project
```

接入后检查 `git status` 和 `git show --stat`，按项目需求补齐真实的待办及验收条件。

### 第一项任务

1. 在 `TASKS.md` 的待办区写下任务和可执行验收。任务号必须唯一，测试路径相对于项目根目录。
2. 让助手调用 `relay_claim`，传入任务号和本次会话独有的 `model` 标识。在返回的 `executionRoot` 中实现并测试。
3. 运行 `relay_verify`。确认改动后，调用 `relay_session_end`，提供同一 `model`、`done_task` 和 `summary`。可用 `negative_results` 记录失败尝试。

例如，项目已有对应回归测试时，可以这样写任务。

```text
- [ ] T012 修复 CSV 导出的中文乱码
  验收: test:tests/export.test.mjs
```

**提交前请检查执行范围。** 出场会执行 `.js/.mjs/.cjs` 测试文件、白名单命令和项目的 `npm test`；其他 JS/TS 后缀只查文件存在。未登记白名单的 `test:<命令>` 会阻断出场，裸自由文本验收本身不会执行。单根 `done_tasks` 的每个额外任务必须有自己的实执行通过的 `test:` 验收，不能借主任务测试或共享 `npm test` 盖章；下一棒的白名单命令只核验登记与安检，交接时不执行。只在信任项目脚本和命令白名单后使用。详情见[验收与安全边界](docs/operations.md#出场绿闸)。

## 工具速查

MCP 和 CLI 共用以下 16 个工具。CLI 参数可用 `node src/cli.mjs --help` 查看。

| 场景 | 工具 |
| --- | --- |
| 初始化与迁移 | `relay_init` 新建 · `relay_onboard` 接入 · `relay_sync` 修复入口 · `relay_restructure` 预览目录调整 |
| 日常开发 | `relay_session_start` 读简报 · `relay_claim` 领任务 · `relay_session_end` 验收并交接 |
| 核对项目 | `relay_doctor` 查环境 · `relay_verify` 查规则 · `relay_rules` 看 R1–R13 说明 |
| 追溯历史 | `relay_recall` 搜索任务 · `relay_get` 取回详情 · `relay_archive_log` 预览日志归档 |
| 本机协作 | `relay_collab` 规划、派发、复核与恢复受邀参与者的任务 |
| 处理中断 | `relay_rescue` 查找现场和交接记录 · `relay_worktree_cleanup` 预览过期工作树清理 |

**助手中途退出了？** 先用 `relay_recall` 和 `relay_get` 找已登记的工作。需要取回未提交的现场时，按[中断恢复指南](docs/operations.md#中断恢复)配置来源。默认不扫描个人目录。接力单可能包含敏感信息，请勿上传 `.relay/rescue/` 或把原始记录粘贴到公开 Issue。

<details>
<summary>本机协作的启用、验收与升级</summary>

`relay_collab` 在同一项目内协调受邀的编程助手。需要受信的本机宿主和用户授权。

- 身份来自受保护的连接绑定，模型名、参与者名、回执参数和 Git 路径只用于配置与寻址。用户约束只能经受信用户通道签出、更新或批准。
- `start` 返回 `runId`。完整活动记录和结果位置在该 run 的本机 `.relay/collab/<runId>/`，发起方用 `status` 按 `runId` 查看进度、结果、候选和实际回传状态。
- 恢复优先续跑官方原生会话。原生入口不可达时，按当前有效输入重建会话并标记历史重放；权限、工作目录、模型或 effort 不匹配时暂停。
- 权限请求绑定用户、动作摘要、节点/轮次、授权版本和有效期。批准只续跑对应请求，权限变化、过期、跨 run 引用或重复使用均被拒绝。
- `worktree` 交付仍走既有 `relay_claim` 与双提交。代码和测试只在 `executionRoot` 写入；验收后先提交 `relay/T###` 代码，再由 `controlRoot` 只提交 `TASKS.md` / `LOG.md`。中断后先核对已有代码 SHA、控制面 SHA 和 LOG 成对证据，再重跑同一补交。
- 协作原始账本、socket、凭据、租约、transcript 和用户路径只保存在本机并受 `.relay/collab/` 忽略规则保护。仓库投影只允许结构化 ID、脱敏概况、内容哈希和验收证据，R11 仍负责协议面入库扫描。

离线闸门固定执行 15 套协作测试，覆盖协议、协调器、调度、适配器、运行时、围栏、产物集成和证据校验。必跑套件或用例缺失、失败、超时或异常退出均会使闸门失败。P1–P7 证据绑定本次运行的 nonce、HEAD、Git tree、套件摘要、结果摘要和新鲜度。Linux 与 macOS CI 运行完整闸门。Windows CI 不运行核心回归套件和完整闸门,单独运行核心可行性检查、协作协议契约、围栏边界检查和 Windows 专项协作套件。

```sh
node scripts/smoke-collab.mjs
node scripts/e2e-collab.mjs --plan
```

P8 三个真实 harness 的验收当前不可用。验收入口会等待外部进程执行和网络隔离得到验证；离线闸门通过只提供 P1–P7 证据。可以用 `--plan` 查看真实验收场景和前置条件。

运行 `node scripts/e2e-collab.mjs --check-p8` 可查看当前机器的阻断项，不读取账号配置或启动模型。Windows 11 x64 和 Ubuntu 24.04 的普通用户可按[实机验收说明](docs/04-test/24-acceptance-pr15-native-v1.0.md)执行 `node scripts/accept-collab-platform.mjs`。Windows 的支持范围取决于实机结果。Linux 的 bubblewrap 后端仅用于冻结候选副本，不能给参与者授予写权限或网络权限。

#### ACP 客户端

受信 Host 可选择以下工厂。每个工厂固定启动参数 `acp`，使用 ACP v1 和 JSON-RPC 2.0。Host 配置中的 `binary` 填本机可执行文件的绝对路径，`profile.version` 与握手返回的 `agentInfo.version` 一致。

| 客户端 | factory | adapterId | profile.transport | 启动命令 | 离线夹具的 `agentInfo.version` |
|---|---|---|---|---|---|
| Kimi Code | `kimi-acp` | `kimi-code` | `kimi-acp-jsonl` | `kimi acp` | 2.9.1 |
| MiniMax Code | `minimax-acp` | `minimax-code` | `minimax-acp-jsonl` | `mcode acp` | 0.8.9 |
| DeepSeek Harness | `dsh-acp` | `dsh` | `dsh-acp-jsonl` | `dsh acp` | 0.0.1 |

MiniMax 新建或恢复会话时必须确认 `permissionMode=default`，发任务前再次核对。dsh 使用 `session/resume` 恢复会话，对已连接的活动会话复用原绑定。模型 ID 原样使用 `configOptions` 中的字符串，包括 dsh 的分组模型值。三端均未启用 `effort`。协议入口见 [Kimi Code ACP](https://moonshotai.github.io/kimi-code/en/reference/kimi-acp)、[MiniMax Code CLI](https://agent.minimaxi.com/docs/cli/features) 和 [dsh ACP](https://github.com/deepseek-ai/deepseek-harness/blob/main/packages/bundle/acp-app/README.md)。

表中 MiniMax Code 与 dsh 的版本仅用于离线 JSON-RPC 夹具，不表示本机真实握手结果；当前安装的 Host profile 必须来自实测。新增工厂不会自动注册本机账号。握手只核对协议、客户端身份和版本。实际派发仍需受信的账号与模型证据、执行围栏、工具隔离和用户授权。P8 仍按 Codex、Claude Code、Kimi Code 三端验收。

#### 启用、升级、禁用与卸载

- **启用**：`relay_sync` 只补齐静态 `collab.legacyWriterGuardVersion`，不会自行启动协调器或取得写权。空 `.relay/collab/` 目录不等于存在绑定；实际 `start` 仍需受信 host 配置、用户 `startGrant` 和逐参与者能力证据，成功后以返回的 `runId` 查询。
- **升级**：先在本机备份 `.relay/manifest.json` 与 `.relay/collab/`，再运行 `relay_sync`。旧配置、未启用和空目录只补兼容字段；存在活跃 run 时仅允许这项静态配置迁移，入口投影与其他仓库写入仍暂停到 run 结算后。活跃绑定、已结算摘要、claim 和 writer 代次逐字节保留，结算后再跑一次 `relay_sync` 完成其余对账。
- **禁用**：先在宿主停止新的 `start`，再按 `runId` 取消或等待活动节点进入可核对的终态，用 `status` 确认没有待验收、待确认或未补交证据。不要删除 `.relay/collab/` 来“禁用”，也不要强杀无法确认归属的历史 PID。
- **降级**：先停派、核对并排空活跃 run 和未补交证据，再切换旧版本。旧版无法识别当前活跃写权时不得继续写入；不得通过清理账本、claim 或不明 worktree 消除阻断。
- **卸载**：确认没有活跃 run 后，从客户端移除 MCP server 或插件注册。仓库中的 `TASKS.md` / `LOG.md` 与本机 `.relay/collab/` 默认保留；只有在另行备份并明确不再需要历史证据后，才由用户手工删除。

</details>

## 技术路线

MCP 服务通过标准输入输出接收请求，命令行直接调用同一套[工具分发逻辑](src/contract.mjs)。会话引擎读写项目文件，出场时核对规则与验收结果。

![技术路线图。MCP 或 CLI 经工具分发进入会话引擎，读写项目记录并选择执行目录。检查失败时阻止提交，通过后按配置走单根或双提交路径。](docs/diagrams/architecture.svg)

启用任务工作树后，代码先提交到任务分支，主工作区再提交任务清单和日志。两次提交可按 SHA 核对。**合并和推送由维护者决定。** [工作树配置与恢复](docs/operations.md#任务级-worktree)

[项目首页](https://kentqi.github.io/relay-mcp/)提供可拖动的接力演示、验收门示例与接入命令。离线使用时，克隆仓库后用浏览器打开 [docs/index.html](docs/index.html)；交接流程与技术路线仍可查看上面的两张示意图。

## 参与项目

- [贡献指南](CONTRIBUTING.md) · [设计契约](docs-design/CONTRACT.md) · [交接案例](docs/04-test/08-handoff-case-study-v1.0.md) · [变更日志](CHANGELOG.md)
- 补记[历史校正证据](docs/operations.md#历史校正证据人工批准的历史回填)时，请使用完整提交 ID。SHA-1 为 40 位十六进制，SHA-256 为 64 位。
- 提交前运行 `npm test` 和 `./verify`。本地检查只覆盖约定范围，仍需 CI 与人工复核。
- 公开反馈请先删除个人路径、凭据和会话原文。安全问题请按[安全政策](SECURITY.md)私下报告。

## English

**Continue a coding task across assistants and sessions.** Relay stores the task queue, decisions and handoff notes in your Git repository. It runs locally on Node.js 22+ with no runtime dependencies. Explore the [interactive project overview](https://kentqi.github.io/relay-mcp/) for a draggable handoff demo and quick-start, or view the [workflow](docs/diagrams/workflow.svg) and [architecture](docs/diagrams/architecture.svg) diagrams.

1. Clone this repository using the [installation commands](#安装). The npm package with the same name belongs to a different project.
2. Set the MCP command to `node` and pass the absolute path to `src/index.mjs` as its argument. The [configuration example](#接入-mcp-客户端) uses the common `mcpServers` format.
3. Start with a clean working tree. Run `relay_onboard` once with `root` set to your project. It writes project files and can stage all changes with `git add -A` and create a local commit.
4. Start with `relay_session_start`, claim a task using a unique session identifier in `model`, and work in the returned `executionRoot`. Use `relay_verify` to check R1–R13.
5. Review the project's scripts before calling `relay_session_end`. It runs configured checks and can create local commits. When worktrees are enabled, review the task branch before merging. Relay leaves merging and pushing to you.

Session recovery needs explicitly configured sources. Keep local rescue cards and transcripts private. See [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).

<details>
<summary>Local collaboration and upgrades</summary>

`relay_collab` coordinates invited assistants in one project. Native sessions resume when possible and pause on permission changes. Run `node scripts/e2e-collab.mjs --check-p8` to inspect prerequisites without starting a model. Real three-harness acceptance is pending verified execution and network isolation.

- An empty `.relay/collab/` directory or the static `collab.legacyWriterGuardVersion` key does not activate collaboration. `start` requires trusted host configuration, a user grant, and participant capability evidence; use the returned `runId` with `status`.
- Back up `.relay/manifest.json` and `.relay/collab/` before upgrading, then run `relay_sync`. With an active run, sync only adds the backward-compatible guard version and leaves bindings, settled records, claims, writer generations, and entry projections untouched. Run it again after settlement for the remaining projection checks.
- To disable collaboration, stop new starts, cancel or drain active runs, and confirm that no acceptance, confirmation, or publication evidence is pending. To downgrade, stop dispatch and drain those records before switching versions. Never erase ledgers or kill unidentified processes to bypass a guard.
- To uninstall, remove the MCP server or plugin registration after all runs settle. Keep repository history and local collaboration evidence by default; delete them only after a separate backup and an explicit user decision.

</details>

## License

[Apache-2.0](LICENSE) · Copyright © 2026 kent (kirroyu@126.com)

本次迁移保留历史版本与原有贡献的 [MIT 授权](docs/legal/LICENSE-MIT)。再分发时请一并查看[项目声明](docs/legal/NOTICE)和[许可范围与分发检查](docs/legal/distribution.md)。

Earlier MIT releases retain their original terms. See the [distribution and contribution notes](CONTRIBUTING.md#许可与再分发).
