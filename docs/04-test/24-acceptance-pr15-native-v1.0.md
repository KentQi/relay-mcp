---
title: "PR #15 实机验收与三端准入"
status: 待实测
---

# PR #15 实机验收与三端准入

## Windows 11 和 Ubuntu

两台机器使用同一份 Git 源码、Node 24 及其自带的 npm、Git 和普通用户会话；脚本会拒绝其他 Node 主版本或缺失自带 npm 的环境。使用独立检出，避免带入真实账号文件。若收到补丁，先核对补丁附带的基线 SHA 等于当前检出的 `git rev-parse HEAD`，再在该干净检出中运行 `git apply --index /path/to/T088.patch`；源码已包含改动时跳过这一步。

```sh
node scripts/accept-collab-platform.mjs
```

默认模式（`source.mode=commit`）要求暂存区与 HEAD 的树一致。验收补丁时，改用 `node scripts/accept-collab-platform.mjs --patch-tree <补丁提供方给出的完整树 ID>`。该模式会核对暂存区与预期树并标记 `source.mode=patch`，仅供补丁复核。

命令在系统临时目录生成 `report.json`，启动时打印位置。保存两份报告，核对 `source` 和 `endSource`，两台机器的 `head` 与 `tree` 都应一致。应用补丁时，`head` 仍为补丁基线，`tree` 表示包含补丁的暂存区。最终发布前须针对正式提交复跑。未暂存或未跟踪的文件会阻断检查。

| 环境 | 必查范围 | 结果边界 |
|---|---|---|
| Windows 11 x64，非提权终端 | 原生 core、junction、目录 ACL、管道对端证明、进程退出、取消与恢复、路径规范化、provider 启动拦截 | 可用于复核 N-30、PL-5、PL-7 和 V3-17 的 Windows 部分。Server CI、结构夹具和进程树拒绝路径均不能证明 Windows 真实协作可用。 |
| Ubuntu 24.04，非 root | `/usr/bin/bwrap` 可创建用户、PID 和网络命名空间。检查假凭据、回环服务、发布根三项负向，以及正常发布、暂存 npm 和原生 `/proc/self/fd` artifact 读取的正向验证 | 可用于复核 F-01、PL-3、V3-17 和 R-02 的候选验收部分。使用安装在用户主目录以外的 Node。缺少后端或系统策略不允许隔离时停止，保留诊断。 |

退出码 0 仅表示本机指定用例通过。检查各套件的 `failed`、`missing` 和 `skipped`。必跑项必须各通过一次。报告留在本机，分享前检查并清除私有路径。完整离线门另跑 `node scripts/smoke-collab.mjs`，保留平台限制。

## P8 和双根出场

```sh
node scripts/e2e-collab.mjs --check-p8
node scripts/e2e-collab.mjs --plan
```

第一条只检查隔离能力，不读取 profile，遇阻退出 1。第二条列出场景。即使预检没有阻断项，仍须通过完整验收。

| 项目 | 关闭条件 |
|---|---|
| F-02、F-03、V3-06 | Codex 的凭据代理和目标地址限制、Kimi 反向文件与终端操作隔离、Claude 官方服务出口均有受信实现和真实调用证据。保留同轮允许、拒绝和实际执行回执。 |
| N-02、P8 | 先解决跨平台用例跳过与严格门的冲突，并提供外部进程、网络隔离实证。逐端确认验收根、账号、目的地址、模型、effort、预算及超时。使用干净检出和仓库外的私有 profile，运行 `node scripts/smoke-collab.mjs --real --profiles <file>`，核对 E1–E3、P1、C1、六向派发与对话、结果消费、取消和恢复。 |
| N-14 | 真实验收与双根校验通过后，从登记的 executionRoot 执行 T088 的 `relay_session_end`，核对任务分支与控制面两个 SHA、TASKS 完成行、LOG 分支和事实段。 |

Linux 的候选测试隔离不提供真实 provider 出口。不得手改 `realAcceptanceEligible`、放宽平台跳过策略或用合成回执补足 P8。
