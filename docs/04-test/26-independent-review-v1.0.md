---
title: "T088 独立复核与重新送审"
status: 离线回归
---

# 独立复核与重新送审

在受信的 `constraints.participants` 中指定固定复核人。角色精确使用 `reviewer` 或 `review`，参与者和节点都设 `writeScope: []`。复核人不能使用受管发起方自己的参与者绑定。普通讨论请使用其他角色，`Review`、`code-reviewer` 或任务描述中的“复核”均不会启用门槛。

1. 编写和验收后集成。复核节点的 `dependsOn` 直接包含集成节点。复核必须在候选冻结后执行，提前给出的建议不能批准后续版本。
2. 调度器在输入快照中记录 `reviewCandidate`，包括候选 ID、批准摘要和可用的 Git 树标识。复核方核对授权范围内的候选和验证证据。材料不足时明确拒绝。
3. 每个复核节点交回结构化结果。下面的例子会阻止确认，即使发起方随后请求 `accept`。

```json
{
  "outcome": "propose",
  "body": {
    "verdict": "NOT_MERGEABLE",
    "findings": [
      {"id": "F1", "severity": "P0", "evidence": "必要的回归测试失败"}
    ]
  }
}
```

收到报告后，复核结果的状态可以是 `accepted`。是否允许确认由报告内容单独判定。全部复核节点都必须对当前候选给出 `MERGEABLE`（兼容 `pass`）。若提供 `findings`，仅允许非阻断的 P2、P3。报告或单项发现中的 `blocking`、`isError` 若存在，必须是布尔值 `false` 才能通过。拒绝、缺失判定、阻断项或过期报告都会阻止接受。

发起方收到 `review_required` 后应修订计划，保留问题编号和证据，重新修改、测试、集成并送审。新候选需要新报告。确认时保存报告摘要，出场和发布授权时再次核对。确认后修改报告也会阻止交付。通过本地复核不代表远端分支可以合并。

## 离线复验

在 T088 工作树中运行以下命令。测试使用模拟适配器和临时仓库，无需账号。

```sh
node --test --test-name-pattern='codex_cancel_timeout_retires|probe_open_turns|p4_structured_failure|an early accept|revise stays available|accepted_results_and_verified_artifacts_flow|a recovered integration result' scripts/smoke-collab-adapters.mjs scripts/smoke-collab-codex-app-server.mjs scripts/smoke-collab-runtime.mjs scripts/smoke-collab-managed-initiator.mjs scripts/smoke-collab-finalize.mjs
node scripts/e2e-collab.mjs --check-p8
```

第一条覆盖否决、重新送审、确认后报告变更、发布授权、提交树一致性、错误封装及会话恢复。第二条仅检查真实验收的前置条件，不能作为真实模型已运行的证据。
