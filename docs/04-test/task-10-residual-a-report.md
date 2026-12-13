---
title: "T088 v5 低危残余 A：F-63/F-64/L-16/L-17 修复报告"
version: "1.1"
status: 修复完成待复审
created: 2026-12-14
---

# T088 v5 低危残余 A 修复报告

## 范围

- executionRoot：`/Users/kent/.codex/worktrees/t088-v5-residual/relay-mcp`
- branch：`codex/t088-v5-residual`
- base：`02b8f396307d6e5831dc7f86264e950d018ec09d`
- 只读审计：`.relay/worktrees/T088/docs/04-test/22-audit-pr15-relay-collab-v5.0.md`
- 未运行真实 provider、`--real`、凭据或私有 profile；未修改中央 manifest，未 push、session_end 或 merge main。

## 修复结果

| ID | 状态 | 改动 | 回归 |
|---|---|---|---|
| F-64 | FIXED | `participantId` 统一走动态键校验，覆盖 start constraints、plan participants 与 plan nodes；非法名称在 coordinator/scheduler 前返回 `invalid_request`。 | contract 直接 normalize 与生产 CLI 分别覆盖三种名称的 start、plan participant、plan node，并断言不出现 `turn_budget_exhausted`。 |
| F-63 | FIXED | 新增向后兼容的 `broker_disconnect` control kind；一次性 client、`invokeCoordinator` 与 host 预检自动释放，`{persistent:true}` 由 `close()` 释放。daemon 全局最多保留 64 个活动连接，connect 前清理过期项，容量耗尽返回 `broker_connection_capacity` 且不驱逐存活 owner。 | 覆盖成功、业务失败、超时、重复 disconnect、陈旧 cleanup、64/65 burst、persistent close、hosted CLI/MCP 计数归零，以及真实子进程 wrong-PID invoke 保留 owner 连接。 |
| L-16 | FIXED | verify 的校正批准格式提示改为同时接受 SHA-1 40 位与 SHA-256 64 位，并同步全部用户可见载体。 | 64 位 evidence 通过 R9；非法格式提示和 README/CHANGELOG/DECISIONS/CONTRACT/template/skill 均覆盖 40/64。 |
| L-17 | FIXED | CLI 对 `relay_collab` 顶层未知键执行与 `inputSchema` 一致的校验，返回 usage exit 2。 | CLI 生产入口拒绝未知键；action 已知但组合非法的字段仍进入业务层返回结构化 `extra_field`。 |

## 红测证据

- F-64：plan 旧实现返回 `user_constraint_violation`，CLI 未在 normalize 阶段拒绝。
- F-63：broker handle 没有连接计数/释放路径，测试以 `connectionCount is not a function` 失败。
- L-16：R9 提示只含 `<40位hex>`，64 位提示断言失败。
- L-17：`relay_collab` 未知键旧 CLI 返回业务 exit 1，预期 usage exit 2。

## 绿测结果

| 面 | 命令 | 结果 |
|---|---|---|
| contract | `node --test scripts/smoke-collab-contract.mjs` | 33/33 PASS |
| coordinator | `node --test scripts/smoke-collab-coordinator.mjs` | 82/82 PASS |
| CLI | `node scripts/smoke-cli-io.mjs` | 24/24 PASS |
| MCP/host | `node --test scripts/smoke-collab-host.mjs` | 22/22 PASS |
| verify/SHA | `node scripts/smoke-history-correction.mjs` | 35/35 PASS |
| verify | `./verify` | 0 ERROR；既有 controlRoot R12 WARN |
| core | `npm run test:core` | exit 0 |
| collab aggregate | `npm run test:collab` | exit 1，唯一到点原因是 controller-owned inventory 未登记本分支新增 case |

## 协议兼容

- 新 daemon 对旧客户端保持原 `broker_connect`/`invoke` 语义。
- 新客户端对旧 daemon 发送未知 `broker_disconnect` 时，旧 daemon 的未知请求回执不会覆盖原 invoke 结果；旧 daemon 的 token 仍只能依赖原 10 分钟 TTL 回收。
- 重复或陈旧 disconnect 幂等成功；连接绑定到另一 PID 时仍拒绝删除。
- 连接计数只通过 `testMode` handle 暴露，生产 handle 不增加可枚举的调试面。

## Fix round 1（独立审查响应）

### 红测证据

- `I-2`：新增真实子进程 wrong-PID invoke witness。候选 `d3f281b` 上独立 probe 返回 unauthorized 后把 owner 连接从 1 删除到 0；primitive suite 在 `wrong-PID invoke must preserve the owner connection` 处得到 `0 !== 1`。
- `I-3`：先保留合法 participants，只把 `nodes[1].participantId` 改成 `__proto__`、`prototype` 或 `constructor`。候选 normalize 落到 `unknown_reference`，未在 normalize 前返回预期的 `invalid_request`。
- `M-1`：同一 case 内分别构造 start constraints、plan participants、plan nodes，三条路径都有直接 normalize 与生产 CLI 断言。
- `M-2`：新增用户可见 SHA 指引静态守卫，候选上 README、CHANGELOG、DECISIONS、CONTRACT、template、skill 共 11 条断言失败。
- `I-1`：独立审查探针在候选上连续 64 次 `broker_connect` 后 Map size 为 64，证明原实现没有容量上界。修复后 witness 建立 64 个 live connection，第 65 个返回 `broker_connection_capacity`，size 保持 64，且首个 owner token 仍可 invoke；过期 witness 将全部 live token 标为过期后，新 connect 先清扫再准入，size 为 1。
- `C-1`：未修改 `scripts/fixtures/collab/collab-gate-cases-v1.json`。当前 aggregate 在 contract suite 首项报 `unexpected_case`。

### 本轮绿测

| 面 | 命令 | 结果 |
|---|---|---|
| contract | `node --test scripts/smoke-collab-contract.mjs` | 33/33 PASS |
| coordinator | `node --test scripts/smoke-collab-coordinator.mjs` | 82/82 PASS |
| host/MCP | `node --test scripts/smoke-collab-host.mjs` | 22/22 PASS |
| CLI | `node scripts/smoke-cli-io.mjs` | 24/24 PASS |
| history/SHA | `node scripts/smoke-history-correction.mjs` | 35/35 PASS |
| core | `npm run test:core` | exit 0 |
| verify | `./verify` | 0 ERROR；既有 controlRoot R12 WARN |
| aggregate | `npm run test:collab` | exit 1；controller-owned inventory 未登记 |

### 待 controller 登记的精确 case 名

- `scripts/smoke-collab-contract.mjs`：`participant_ids_reject_unsafe_dynamic_keys_in_plan_and_cli`
- `scripts/smoke-collab-coordinator.mjs`：`broker_connections_release_after_one_shot_calls_timeouts_and_stale_tokens`
- `scripts/smoke-collab-host.mjs`：`hosted CLI and MCP release broker connections after preflight and invoke`

当前 `npm run test:collab` 的首个失败为：

```text
unexpected_case: scripts/smoke-collab-contract.mjs executed unreviewed cases:
participant_ids_reject_unsafe_dynamic_keys_in_plan_and_cli
```

`scripts/smoke-ci-workflow.mjs` 其余 26/27 case 通过，唯一的 1 项失败来自上述聚合 gate。该 inventory 由 controller 在 preflight 后登记，本分支不越权修改。

### 兼容回归

- capable daemon 的 `broker_disconnect` 回执为 `ok:true, disconnected:true`，one-shot client 连续两次 invoke 返回逐字段相同的业务结果，证明释放回执不改写 invoke receipt。
- 新客户端连接旧 daemon 时，未知 `broker_disconnect` 回执不会覆盖 invoke 结果。旧 daemon 不消费该 kind，残留连接由原 10 分钟 TTL 回收。
- wrong-PID invoke 与 disconnect 都保留 owner connection；owner token 在 wrong-PID 尝试后仍可成功 invoke。

### Commit

- Implementation commit：`0fce50e60eb231b12f9c0e12951961a5a755f1c7`

## Concerns

- `./verify` 的 controlRoot R12 既有 WARN 仍为 153 行，本任务未归档 LOG。
- 该 worktree 按任务约束未登记 relay registry，因此 `session_end` 会 fail-closed；本报告不执行双提交出场。
- 本次代码提交 SHA 以任务最终返回为准。
