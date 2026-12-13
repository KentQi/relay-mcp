---
title: "T088 v5 低危残余 A：F-63/F-64/L-16/L-17 修复报告"
version: "1.0"
status: 完成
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
| F-64 | FIXED | `normalizeParticipant` 用动态键校验拒绝 `__proto__`、`prototype`、`constructor`，plan/start 的 participant 列表在进入 scheduler 前返回 `invalid_request`。 | contract 直接 normalize 与生产 CLI `relay_collab` 均覆盖三种名称，并断言不出现 `turn_budget_exhausted`。 |
| F-63 | FIXED | 新增向后兼容的 `broker_disconnect` control kind；`createBrokerClient().invoke`、`invokeCoordinator`、host 预检在 connect 后释放连接。默认 client 保持一次性调用语义，`{persistent:true}` 可显式持有多次连接并由 `close()` 释放。 | 覆盖成功、业务失败、超时、重复 disconnect、陈旧 token、persistent close，以及 hosted CLI/MCP 的 connect 计数归零。 |
| L-16 | FIXED | verify 的校正批准格式提示改为同时接受 SHA-1 40 位与 SHA-256 64 位。 | 64 位 evidence 通过 R9；非法格式提示同时包含 40/64。 |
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
| verify/SHA | `node scripts/smoke-history-correction.mjs` | 23/23 PASS |
| verify | `./verify` | 0 ERROR；既有 controlRoot R12 WARN |
| core | `npm run test:core` | exit 0 |

## 协议兼容

- 新 daemon 对旧客户端保持原 `broker_connect`/`invoke` 语义。
- 新客户端对旧 daemon 发送未知 `broker_disconnect` 时，旧 daemon 的未知请求回执不会覆盖原 invoke 结果；旧 daemon 的 token 仍只能依赖原 10 分钟 TTL 回收。
- 重复或陈旧 disconnect 幂等成功；连接绑定到另一 PID 时仍拒绝删除。
- 连接计数只通过 `testMode` handle 暴露，生产 handle 不增加可枚举的调试面。

## Concerns

- `./verify` 的 controlRoot R12 既有 WARN 仍为 153 行，本任务未归档 LOG。
- 该 worktree 按任务约束未登记 relay registry，因此 `session_end` 会 fail-closed；本报告不执行双提交出场。
- 本次代码提交 SHA 以任务最终返回为准。
