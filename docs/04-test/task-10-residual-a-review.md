---
title: "T088 v5 低危残余 A 独立审查"
version: "1.0"
status: 未通过
created: 2026-12-14
---

# T088 v5 低危残余 A 独立审查

- Candidate：`d3f281bfb809c615a50d886ff02976e27fbafd5f`
- Base：`02b8f396307d6e5831dc7f86264e950d018ec09d`
- 审查范围：F-64、F-63、L-16、L-17，以及新增文档、测试入口和兼容性
- 输入：`docs/04-test/task-10-residual-a-report.md`、V5 audit；工作区未提供同名 `.diff` 文件，因此按同一不可变区间执行 `git diff 02b8f39..d3f281b`
- 边界：只读代码审查；未修改候选代码、未派子代理、未运行真实 provider；唯一新增物是本审查报告

## 结论

- **Spec verdict: FAIL**
- **Quality verdict: FAIL**

F-63 尚未满足“连接 Map bounded”和“错误 PID 不删他人 conn”两项明确验收；F-64 对 `nodes[].participantId` 没有做到统一在 normalize 前拒绝，且没有 start 回归。更直接的是，新增 smoke case 未登记到生产协作 gate inventory，标准 `test:collab` 已实测失败。

## Critical

### C-1 新增 smoke case 未进入生产 gate，`npm run test:collab` 必然失败

- 新增 case：`scripts/smoke-collab-contract.mjs:1297`、`scripts/smoke-collab-coordinator.mjs:3262`、`scripts/smoke-collab-host.mjs:1198`
- 生产入口：`package.json:33-34` 的 `test:collab` 调用 `scripts/smoke-collab.mjs`
- Gate 对未登记 case 直接报错：`scripts/collab-gate-evidence.mjs:783-789`
- Inventory 的 contract、coordinator、host 三组分别从 `scripts/fixtures/collab/collab-gate-cases-v1.json:8`、`:46`、`:524` 开始，但均未包含上述三个新 case

实测 `npm run test:collab` 退出 1，首个失败为：

```text
unexpected_case: scripts/smoke-collab-contract.mjs executed unreviewed cases:
participant_ids_reject_unsafe_dynamic_keys_in_plan_and_cli
```

因此 `npm test` 不可能在当前提交上通过。独立直接运行三个 suite 所得 33/33、82/82、22/22 不能替代生产聚合入口。修复时须把三个 case 精确登记到 inventory，并重跑 `npm run test:collab` 与 `npm test`。

## Important

### I-1 F-63 的 connection Map 仍无界

- `src/engines/collab/coordinator.mjs:1381-1407` 每次 `broker_connect` 都向 `connections` 写入新 token，没有容量上限、过期清扫或同类连接数量上限
- `src/engines/collab/coordinator.mjs:1789` 仅创建普通 `Map`
- 独立生产 harness 连续执行 64 次 `broker_connect` 且不 disconnect，`connectionCount()` 返回 64

这保留了 F-63 的原始资源累积面。正常 one-shot 释放只覆盖守规客户端，崩溃或持续直接 connect 的客户端仍可使 Map 随调用线性增长。需要按 broker/PID/时间做有界收紧，并补容量与过期回收回归。

### I-2 F-63 的错误 PID `invoke` 会删除他人的 connection

- `src/engines/collab/coordinator.mjs:1488-1495` 把“token 不存在”“PID 不匹配”“已过期”合并处理后，只要 connection 存在就执行 `connections.delete(connection.token)`
- 对比 `src/engines/collab/coordinator.mjs:1429-1435`，`broker_disconnect` 的错误 PID 路径会正确保留 connection

独立跨进程探针结果：

```json
{
  "wrongDisconnect": { "ok": false, "code": "unauthorized" },
  "countAfterWrongDisconnect": 1,
  "wrongInvoke": { "ok": false, "code": "unauthorized" },
  "countAfterWrongInvoke": 0
}
```

即持有受害 connection token 的另一 PID 可通过一次 `invoke` 删除原 owner 的连接。该项违反“错误 PID/stale token 不删他人 conn”，且现有 coordinator smoke 未覆盖。修复应只在 owner 匹配且已过期等可证明无害的条件下删除，错误 PID 一律保留。

### I-3 F-64 的 `nodes[].participantId` 仍可绕过 normalize 阶段拒绝

- participant 对象已改用动态键校验：`src/engines/collab/contract.mjs:390-396`
- node 的 participantId 仍只走普通字符串校验：`src/engines/collab/contract.mjs:437-441`
- 新测试同时改 participants 与 nodes：`scripts/smoke-collab-contract.mjs:1301-1302`，但 participants 先失败，node 路径没有独立覆盖

独立 contract/CLI 探针显示，`__proto__`、`prototype`、`constructor` 在 start 与 plan 的 participants 中均返回 `invalid_request`；但“合法 participants + 原型键 nodes[].participantId”在 `normalizeCollabRequest` 返回 `ok: true`，CLI 未连 coordinator 时返回 `coordinator_unavailable`，没有按验收要求先拒绝。该路径后续会因 unknown reference 失败，不会复现原型污染或空转，但不满足“所有 participantId 均在 normalize 前拒绝”的字面验收。

## Minor

### M-1 F-64 回归没有覆盖 start

- `scripts/smoke-collab-contract.mjs:1297` 的 case 名和候选报告声称覆盖 plan/start
- 实际循环只构造 `planArgs()`：`scripts/smoke-collab-contract.mjs:1300`

实现层本次直接探针确认 start 的 participant 列表可正确拒绝三键，因此这是缺失回归，不是当前行为失败。

### M-2 L-16 的 40/64 说明只改了部分载体

- 已修正：`docs-design/CONTRACT.md:492`
- 仍只写 40 位：`docs-design/CONTRACT.md:221`、`templates/DECISIONS.md:26`、`skills/relay-protocol/SKILL.md:31`

R9 的运行时行为正确：64 位 evidence 实测 PASS，非法格式提示包含 40 与 64。剩余问题会继续向用户和其他模型传播旧限制。

### M-3 候选完成报告与当前证据不一致

- `docs/04-test/task-10-residual-a-report.md:22-25` 把 F-63/F-64 标为 FIXED
- 同报告 `:36-44` 只列直接 suite、core 与 verify，没有记录 `test:collab` 失败
- frontmatter `:4` 仍为 `status: 完成`

`docs/04-test/` 是既有审计/测试证据的正确位置，R3 也通过，因此报告本身应入库；当前内容在 C-1、I-1、I-2 修复前不应以“完成”状态合入。

## 逐项裁定

| 项 | 裁定 | 说明 |
|---|---|---|
| F-64 | PARTIAL | start/plan participants 的 contract/CLI 拒绝成立；node participantId、start 回归仍缺失 |
| F-63 | FAIL | 常规 success/failure/timeout、persistent close、host preflight 成立；Map 无界，错误 PID invoke 删连接 |
| L-16 | PASS（行为） / MINOR（文档） | 40/64 真实 R9 均可；仍有三处用户文档只写 40 |
| L-17 | PASS | 未知顶层键 usage 2；已知 action 非法组合返回结构化 `extra_field`；合法输入未误拒 |
| 兼容性 | PARTIAL | 源码路径表明旧 daemon 的未知 disconnect 回执不会覆盖 invoke 结果；缺少专门回归，且持久 close 对旧 daemon 只能保留 TTL 回收语义 |
| 测试生产入口 | FAIL | CLI/history 已进入 `test:core`；三份新增 collab case 未登记，导致 `test:collab` 失败 |
| docs report 入库 | 有条件通过 | 位置和 frontmatter 符合 R3，应作为审计证据入库；须先改状态并纳入本轮失败证据 |

## 实测

- `node --test scripts/smoke-collab-contract.mjs`：33/33 PASS
- `node --test scripts/smoke-collab-coordinator.mjs`：82/82 PASS
- `node --test scripts/smoke-collab-host.mjs`：22/22 PASS
- `node scripts/smoke-cli-io.mjs`：24/24 PASS
- `node scripts/smoke-history-correction.mjs`：23/23 PASS
- `npm run test:core`：exit 0
- `./verify`：0 ERROR；controlRoot R12 已有 WARN，executionRoot 无 ERROR
- `npm run test:collab`：exit 1，`unexpected_case`，见 C-1
- 额外只读探针：错误 PID disconnect 保留连接，错误 PID invoke 删除连接；64 次 connect 后 Map size 为 64

## 修复顺序

1. 把三个新 case 精确登记到 `collab-gate-cases-v1.json`，先恢复 `npm run test:collab`。
2. 修复 connection 过期/容量边界和错误 PID invoke 删除路径，补跨 PID 与 burst 回归。
3. 对 node participantId 使用同一 dynamic-key 校验，并分别补 start、plan participant、plan node 三组 contract/CLI 用例。
4. 同步 40/64 SHA 文案，更新候选报告状态与测试结果。
5. 重跑聚焦套件、`npm run test:collab`、`npm test` 和 `./verify`。
