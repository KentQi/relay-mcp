---
title: "T107 · PR #19 审计修复复核"
version: "1.0"
status: 本地审计通过
created: 2026-12-30
---

# T107 · PR #19 审计修复复核

**范围**　`T107` 对 `docs/04-test/27-audit-pr19-relay-t105-entry-guards-v1.0.md` 中四条 P1、P2-13 与 P2-6 的修复。

**结论**　`T107` 范围内未发现 P0 或阻断合并的问题。审计另发现两处文档与输出一致性问题，已在提交前修复。

---

## 1. 审计前状态

`T107` 最初在未提交工作树中完成了以下改动：

- `makeHostFixture` 初始化失败时回收 root 与 home，新增配置写入失败回归。
- Windows 核心 CI 执行 Node preset 入口回归，Node 22.0.0 CI 执行真实 legacy 入口回归。
- 共享入口 helper、校验器副本和 Node preset 副本按同一组输入核对；符号链接跳过在必需环境判失败。
- 验收门与协作测试脚本共用测试选项清洗器，直接过滤 CI workflow 时对账已执行测试数。
- 事实行明确单根或双根合计，并记录 SKIP。

## 2. 本轮审计发现与处置

| 编号 | 级别 | 发现 | 处置 |
|---|---|---|---|
| A1 | P2 | `docs-design/CONTRACT.md` 与 `docs/operations.md` 仍记录旧 verify 叙述段格式，与新事实行不一致。 | 已同步为“单根/双根合计 + PASS/WARN/ERROR/SKIP”。 |
| A2 | P2 | 符号链接覆盖被跳过时，失败数在汇总打印后才递增，输出会先显示 `0 失败` 再报失败。 | 已调整为先计入失败，再打印最终汇总。 |

修复后复核：

- 强制模拟符号链接不可用并开启必需覆盖，输出 `97 通过 / 1 失败 / 14 跳过`，退出码 1。
- `CONTRACT` 与事实格式一致性由 `smoke-facts` 覆盖，均为 83/83。

## 3. 验证证据

| 检查 | 结果 |
|---|---|
| `node scripts/smoke-entrypoints.mjs` | 128/128 |
| `npx -y node@22.0.0 scripts/smoke-entrypoints.mjs` | 128/128 |
| `node --test scripts/smoke-collab-host.mjs` | 27/27 |
| `node scripts/smoke-collab-gate.mjs` | 40/40 |
| `node scripts/smoke-facts.mjs` | 83/83 |
| `node scripts/smoke-session-recovery.mjs` | 11/11 |
| `node scripts/smoke-plugin.mjs` | 61/61 |
| `node scripts/smoke-compat.mjs` | 172/172 |
| `RELAY_SKIP_FULL_GATE=1 node --test scripts/smoke-ci-workflow.mjs` | 26 pass / 1 skip / 0 fail |
| `node scripts/check-public-tree.mjs` | 272 publishable files pass |

Windows 运行态由新增 CI 步骤提供证据；本地审计可确认的是 workflow 契约与对应执行条件。完整 `npm test` 与 PR CI 结果以出场和远端记录为准。

## 4. 范围外遗留

`T107` 不包含审计报告中的其余 P2，以及既有 `X-1`、`X-2`。这些项目保留在后续任务中，不构成本次提交的合并阻断项。
