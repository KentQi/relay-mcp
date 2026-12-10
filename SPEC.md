# SPEC — 意图与验收标准

> relay-mcp · 创建:2026-09-29 · 状态:现行
> 本文件定义"做什么 / 做到什么算完",是完成的唯一裁判。
> 每条验收必须可判定:要么是一条可执行命令,要么走红灯协议——`test:<失败测试文件路径>`(交班者留下失败测试,接班者让它变绿)。

## 1. 意图

- 为谁、解决什么问题:让任意大模型(Claude / Codex / Gemini / GLM / …)在任意项目上**接力开发**——新会话只读仓库文件(START → TASKS → SPEC → DECISIONS → LOG)就能接过上一棒,不依赖聊天记录、口头约定或"问上一个人"。
- 现状为什么不行(痛点):模型会话上下文清零且互不可见;不同 harness 入口文件各异且副本漂移;不同模型 0→1 建仓风格发散;"完成"没有裁判,文档陈述与代码事实脱节。
- 仓库与运行通道的分工:仓库继续承载跨会话接力的持久事实(任务、验收、决策、日志和结构化摘要)。经批准的本机 `relay_collab` 通道只在规范化的 `controlRoot` 上协调活动 run,完整记录留在 `.relay/collab/<runId>/`,仓库只投影必要 ID、脱敏概况、产物哈希和验收证据。用户指定的参与方、职责、先后关系、可写范围和模型/effort 是硬约束,只能由受信用户通道更新;获得用户 `startGrant` 的模型发起方只能按已验证身份和不可修改的 constraints 快照创建 run。
- 交付职责:`worktree` run 沿用既有 claim、`executionRoot`、R 系列验收和代码/控制面双提交,并且只有它能更新根任务完成状态;`result` run 用于分析、讨论和无需改仓的交付,以冻结结果和验收证据结算,仓库最多投影一条受控维护摘要。发起方确认具体候选,Relay 执行验收,发布前候选、确认依据或权限变化必须重新确认。
- 非目标(明确不做,防范围膨胀):不强制技术栈(preset 可插拔);不替代人类——验收标准的语义权威、护栏批准、发散仲裁永远在人(信任链的终点是人,测试只是验收标准的机器投影);活动协作记录不直接入库,未经实测的 harness 能力不得写成已支持。

## 2. 验收标准(编号,供 TASKS 与交付报告引用)

- AC1: `npm test` 在 Node 22 / 24 / 26 三个运行时全绿。
- AC2: 从未见过本项目的新模型,只说一句"按 START.md 干活"即可正确接力:进场简报 → 认领 → 小步实现 → 自验 → 出场盖戳,全程不绿不提交。
- AC3: 每次引擎改动经 `relay_session_end` 出场:结构检查(R 系列)+ 验收执行门(npm test)双绿才入库;引擎自举,吃自己的狗粮。
- AC4: 疑似密钥与受保护路径(verify / .relay / tests)的改动永不自动入库,人工批准通道常在。
- AC5: AGENTS.md 是必需的项目规范入口,`entryFiles: []` 不能豁免;CLAUDE.md/GEMINI.md 是可选适配入口。
- AC6: 启用 worktree 后,claim 创建或复用 `relay/T###` 任务目录;controlRoot 唯一维护 TASKS/LOG,executionRoot 执行代码与验收;活跃性按 TASKS `[~]` 活跃集判定,过期、非活跃且无未提交/冲突/ignored 本地内容的受管目录可清理,分支保留,不自动 merge/rebase/push。
- AC7: 任务 TTL 接管、完成权限与锁释放均验证持有者;提交失败不得将 controlRoot 的任务标为完成。
- AC8: 中途被额度上限 / 429 / 悬空杀死的子代理可被抢救:现场(transcript + 未提交改动的 git 对象快照)落成本机接力单,另一个模型能凭 `relay_rescue` 的 takeover 接管续跑;接力单永不入库,读取时校验 sha256,篡改即拒绝。
- AC9: `node --test scripts/smoke-collab-contract.mjs` 验证 `relay_collab` 的 `schemaVersion: 1` 回执、逐 action 严格校验和 MCP/CLI 共用语义,包括顶层未知字段的同义 machine receipt;旧 15 个工具的名称、schema 与代表性回执逐项匹配基线,新增后总数恰为 16 且 `tools/list` 仍不超过约 4096 tokens。测试还须验证用户 `startGrant` 的绑定与过期、writeScope 的路径规范化/glob containment、capability 的 evidence/operations/models/efforts 证据边界,拒绝角色、写入范围、用户固定先后关系及节点模型/effort 的越权,拒绝任务图环、旧轮次报告、非当前或非冻结候选,并验证同名参与者按 `participantId` 区分、未受信身份不能写用户约束、Kimi effort 缺少能力证据时返回 `capability_unsupported`。

## 3. 边界约束

- 零运行时依赖:仅 `node:` 内置模块,Node ≥ 22,`node src/index.mjs` 即跑,无构建步骤。
- 模板在运行时从 `templates/` 读取,绝不硬编码模板内容(规范的单源在模板)。
