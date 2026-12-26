---
name: relay-protocol
description: >
  用 relay-mcp 的仓库接力协议接续多模型 / 多会话开发。开工先 relay_session_start 拿简报,
  按 TASKS 认领任务,代码小步实现后 relay_verify 自检,收尾用 relay_session_end 过 R1–R13
  绿闸并留下事实底账。需要新建 / 接入 / 标准化项目时用 relay_init / relay_onboard /
  relay_restructure。适用于长任务交接、会话中断恢复、多 agent 并行与人类审计场景。
license: Apache-2.0
compatibility: 需要 Node.js >= 22;MCP server relay-mcp 必须可用
---

# relay-protocol — 仓库即交接棒

relay-mcp 把交接状态写进仓库文件(START / SPEC / DECISIONS / TASKS / LOG),由 R1–R13 机检规则与可执行验收共同守门。本技能是使用这套协议的操作手册。

## 何时用

- 长任务跨会话 / 跨模型接力,或会话可能中断、需要从文件恢复上下文
- 多 agent 并行改同一仓库,需要认领锁、写入竞争治理与原子出场
- 需要人类可审计的决策记录、事实底账与可回放的任务历史

## 六步循环

1. **进场**:`relay_session_start {root}` → 读简报(当前任务、最近 LOG、verify 快检、下一个建议动作)。
2. **认领**:`relay_claim {root, task, model}` → TASKS 标 `[~]` 并加认领锁;启用 worktree 时返回 controlRoot / executionRoot,代码只在 executionRoot 写。
3. **实现**:小步改代码,红灯优先;一轮只做一个任务,边做边写负结果。
4. **自验**:`relay_verify {root, full:true}` → 全量 R 系列无 ERROR;错误行以「修复:」开头,照做即可。
5. **出场**:`relay_session_end {root, model, summary, done_task?, done_tasks?, next?}` → 绿闸 + 可执行验收都通过才提交;失败不写 TASKS/LOG、不提交、保留认领锁。一次交付多个任务用 `done_tasks: ["T055","T056"]`(仅单根):每个任务各得独立 LOG 完成条目与 `[x]`,否则 D8/R9 不认;每个额外任务必须有自己的实执行通过的 `test:` 验收,不能借主任务测试或共享 `npm test` 盖章。`next.acceptance` 的白名单命令只核验登记与安检,交接时不执行。
6. **交接**:LOG 记录负结果与下一步;下一个会话从简报恢复,而不是从聊天记录恢复。

**历史校正(人工批准的历史回填)**:任务在旧版本引擎里已交付、但没有逐任务完成条目时,不手写普通完成条目,而是写成独立证据类型——归档 `docs/archive/LOG-*.md` 里标题 `task=T### 历史校正`、`model` 带 `(历史校正)` 后缀、正文一条 `- 校正批准: decision=T### | evidence=<40 或 64 位 hex> | source=<文本>`,并由 DECISIONS 里状态「现行」、标题以 `(T###)` 结尾的条目批准。R9/D8 只认这种校正:形状非法或未批准 → ERROR,校正被删 → ERROR。它不匹配 `DONE_TASK_RE`,因此不进入 R7/R10 的完成语义。

## 工具速查

| 场景 | 工具 |
|---|---|
| 新建项目(0→1) | `relay_init`(preset: `node` / `minimal`) |
| 接入存量项目 | `relay_onboard` |
| 存量目录标准化 | `relay_restructure` |
| 进场简报 | `relay_session_start` |
| 认领任务 | `relay_claim` |
| 出场绿闸 | `relay_session_end` |
| 规则自检 | `relay_verify`(全量)/ `relay_rules` |
| 检索历史 | `relay_recall` / `relay_get` |
| 只读环境诊断 | `relay_doctor` |
| 入口文件重投影 | `relay_sync` |
| LOG 归档(默认 dry-run) | `relay_archive_log` |
| worktree 清理(默认 dry-run) | `relay_worktree_cleanup` |
| 子代理抢救(scan 只读;写操作需 confirm) | `relay_rescue` |

## 本机多 harness 协作(relay_collab)

- `start` 返回 `runId`,后续 `status/send/inbox/report/confirm/authorize/resume/cancel` 都以它定位;所有消息与任务经 Relay 协调,完整记录留在本机 `.relay/collab/<runId>/`,仓库只写脱敏摘要。
- 用户指定的参与方、职责、顺序、写范围、模型和 effort 优先,发起方只补空白。原生会话恢复优先,上下文重建兜底;权限或范围变化先暂停。
- 空目录或静态 guard 配置不等于活跃绑定。升级先备份再 `relay_sync`;活跃 run 下只做兼容配置迁移,结算后再完成其余投影。禁用、降级和卸载先停派、核对并排空,不能删除账本或强杀不明进程绕过保护。
- P8 真实 provider 验收需单独授权;离线套件通过只证明 P1–P7,不得把假端结果写成真实三端通过。

## 子代理接力(relay_rescue)

- 动作:`scan`(只读)→ `capture` / `checkpoint`(需 `confirm:true`)→ `show` / `takeover` / `report` / `drop`;`export` 生成 hash 可复核的 `handoff.json`。
- 来源与接手方都由声明式描述符定义:内置只有通用 `jsonl-agent` / `json-meta`,没有具体产品 adapter;来源只来自 `rescue.sources` 或显式 `source`,`profiles[].roots` 不会被扫描。
- 接力单是 Card v2(`.relay/rescue/<id>/card.json`),本机状态、永不入库;读取/导出复核 sha256。
- `takeover` 需 `model` + `confirm:true`。来源 liveness=`alive` 默认拒绝,只有 `force:true` 且 `confirm:true` 才放行;`unknown` 不当 dead,自动派发在 running/active 且未证明 dead 时需 `force:true`。
- 登记新任务必须传 `acceptance`(`test:<js/ts 路径>` 或 manifest 白名单命令);`.js/.mjs/.cjs` 文件会在出场时执行,其他受识别 JS/TS 后缀只查文件存在,硬门应使用前者或白名单命令。卡片已有关联任务时从 TASKS 继承。
- 同一卡片重复 takeover 只启动一个 worker(按 `handoff.idempotencyKey` 派生 dispatchId);`outcome:"unknown"` 的动作默认不得自动重放。
- 真实 harness 接手待验证;各产品能力以[能力矩阵](../../docs/04-test/14-rescue-harness-capability-matrix-v1.0.md)为唯一真相源。

## 关键约束

- **不绿不提交**:verify 有 ERROR 或验收不通过 → 不更新 TASKS/LOG、不提交、保留认领锁。
- **受保护路径**:`verify` 脚本、`.relay/**`、`tests/**` 与测试文件改动不自动提交,需人类批准。
- **密钥闸(R11)**:协议面文件命中密钥样式内容会在任何写盘前阻断;密钥不要写进协议文件。
- **任务认领**:一个任务一个认领;并发会话必须用不同 `model` 标识,否则无法区分持有者。
- **LOG 边界(R12)**:活跃区 >150 行或完成条目 >20 → WARN;用 `relay_archive_log` 归档旧条目(只从尾部搬)。
- **事实底账(R10)**:`事实(v2)` 行由引擎写入,模型不得手写或改写;伪造/无法定位 → WARN 或 ERROR,永不假绿。
- **双根语义**:managed 出场要求「任务分支代码提交 + controlRoot 控制面提交」成对存在;任务分支验收通过 ≠ 已合并。

## 失败处理

- 认领锁残留:等待 240 分钟 TTL 到期接管,或由原会话出场释放;`relay_doctor` 可诊断。
- 出场报内容冲突:说明 TASKS/LOG 被外部改过;重跑 `relay_session_end` 会重读后重建,不要手工合并。
- 入口漂移(R1):运行 `relay_sync` 重投影;无标记的既有 AGENTS.md 用 `relay_onboard` 接管。
- 子代理被额度/429/悬空打断:先 `relay_rescue`(scan,只读)找到它,再 `capture {confirm:true}` 落成接力单,由另一个模型 `takeover` 接手续跑;接力单在 `.relay/rescue/`,不入库。需要事前保存或工作树即将清理时用 `checkpoint`;接管被 liveness=alive 拒绝时,先确认来源已停止,确需覆盖才同时传 `force:true` + `confirm:true`。
