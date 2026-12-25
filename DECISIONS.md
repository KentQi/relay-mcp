# DECISIONS — 追加式决策日志(最新在上)

## 2026-12-25 — 人工批准已合并 T088 的历史校正完成证据(T088)

- 历史校正批准: T088 | 依据: 4ec1ec889356a53032f3a33732017bf14a45e994，最终代码 d7fe85ed323972eb1d028220e823b028031d5aad，PR/main CI 15/15，以及分别通过的完整协作闸门和完整 npm test | 决定: 按用户本次全部收尾的指示，以历史校正补齐已合并任务的完成记录
- 范围: 只校正 T088；T096 已由引擎完成出场，不重复回填。T088 的代码、审查和合并均真实完成，原受管 worktree 已在保存未提交 ACP 快照后退役。
- 验收: 同场出场的 `node --test scripts/smoke-collab.mjs` 多次通过；独立完整 `npm test` 于 2026-12-25 运行 25 分 52 秒、退出码 0。PR #15 与合并后 main 的 CI 均为 15/15。
- 负结果: 同场串联执行协作闸门后再跑 `npm test`，两次出现既有宿主时序用例失败；未把它洗成同场全绿，也不为此修改无关代码。后续由 T099 跟踪完整套件与 Windows 时序偶发。
- 形式: 校正条目只写 `docs/archive/LOG-*.md`，不写事实行/worktree 行，不冒充引擎完成条目，也不进入 live LOG 的 R10 完成语义。
- 状态: 现行

## 2026-12-21 — 清除第三方图表生成器痕迹并禁止回流(T093)

- 决定: 项目当前树不再保留第三方图表生成器的品牌、生成物、模板、嵌入字体、许可残留、忽略项或再生成命令。README 的两张示意图改为项目原创手写 SVG，仅使用系统字体并随项目 Apache-2.0 分发。
- 理由: 用户明确要求项目内不得出现该生成器内容，也不得成为第三方推广入口。删除生成器产物后，其运行时与字体许可不再适用于这些文档资产，继续保留相关声明只会制造错误归属和推广痕迹。
- 历史叙述: 依用户明确要求，删除 `TASKS.md`、live `LOG.md` 与 `CHANGELOG.md` 中旧任务的生成器品牌名与生成器命令；不改任何「事实(v2)」行、提交 SHA、任务号或完成证据，也不改写既有 Git 历史。
- 防回流: `scripts/check-public-tree.mjs` 扫描已跟踪与未忽略文件的文件名和内容，拒绝生成器品牌、运行时标记、生成源文件、嵌入字体和反馈控件；CI 每次 push/PR 执行该检查，主分支检出不豁免协议文件。
- 状态: 现行


## 2026-12-21 — 补记 PR #13 已交付的 T080–T086 (T088)

- 历史校正批准: T080,T081,T082,T083,T084,T085,T086 | 依据: 6e39dfce6dad2a26a77d93e7caf8b83a73fb3a53，七个任务分支的末次提交均为该合并的祖先 | 决定: 按用户本次全部处理本地待办的指示，以历史校正补齐交付记录
- 范围: 只校正这七条任务，沿用 PR #13 合并日 2026-12-03。T088 保持进行中，真实调用与发布留待确认。
- 验收: 在 main 的独立检出 `5c0e4566f1888d2d950a96f77b38d28331daf195` 以 Node 26.12.1 运行 `npm test`，退出码为 0，包含 T080–T083 的四项脚本。`./verify` 通过，R12 超限已另行归档处理。原始分支提交逐条列于归档。
- 状态: 现行

## 2026-12-16 — 人工批准 T077–T079、T087 历史校正证据(T088)

- 历史校正批准: T077,T078,T079,T087 | 依据: 6e39dfce6dad2a26a77d93e7caf8b83a73fb3a53;TASKS 认领戳(2026-12-02);PR #13 merge 提交(2026-12-03) | 决定: 承认为历史校正证据
- 理由: 四任务的交付代码经 relay/T087 集成并随 PR #13 合入 main(`6e39dfc`,2026-12-03),但当时控制面账本未写:TASKS 无完成行、live LOG 无完成条目,认领锁过期悬挂至今。T088 收口会话按用户指示逐条复跑验收——`smoke-rescue-baseline`(T077)、`smoke-rescue-matrix`(T078)、`smoke-rescue-card`(T079)三套件在合并后 main 本地绿,`npm test` 全链(T087 验收)exit 0——据实补记,不在红灯或无证据状态下回填。
- 形式: 校正条目只写 `docs/archive/LOG-*.md`,标题 `task=T### 历史校正`、`model` 带 `(历史校正)` 后缀、正文恰有一条「- 校正批准: decision=T088 | evidence=<40 或 64 位 hex> | source=<文本>」;不写事实行/worktree 行,不冒充引擎完成条目,也不写进 live LOG(否则会成为 R10 的最新完成目标并逼出假事实行)。
- 机检: R9/D8 只认「形状合法 + 本条为现行批准 + 锚点与条目一致」的校正;形状非法或未批准 → R9 ERROR(阻断出场);删除或改名校正 → R9 ERROR。
- 减法: 不新增工具、不放宽完成取证口径、不改 R10/R7/R13;复用 T075 既有「历史校正」证据类型,不另立机制。
- 边界: 机器校验的是批准锚点与证据形状,**不能证明人工批准本身**;证据 commit 的存在性由校正任务自身的验收脚本核对,引擎不额外起 git 子进程。
- 状态: 现行

## 2026-12-10 — 批准受限的本机跨 harness 协作通道(P1)

- 背景: 用户于 2026-12-10 批准按 TDD 实施 `docs/superpowers/plans/2026-12-10-relay-harness-collaboration.md`。仓库接力仍是跨会话持久事实源;新协作只在同一规范化 `controlRoot` 的本机协调进程中处理活动 run,P1 只冻结公共契约,不提前实现协调器。
- 决定: 新增公共工具 `relay_collab`,沿用 `root + action`,支持 `start / plan / status / send / inbox / report / confirm / authorize / resume / cancel`。所有机器回执带 `schemaVersion: 1`、稳定错误码和状态;`accepted / completed / effect_unknown` 分别表示已接纳、已完成与副作用未知。MCP 与 CLI 走同一 action/schema 校验,`relay_collab` 顶层未知字段在两种入口均返回同义 machine receipt;实际执行必须经受信本机绑定。
- 身份与约束: 模型名、参与者名、路径和回执字段只用于配置与寻址。发起方、执行者和用户授权者身份来自协调器校验后的受信上下文;用户约束只能经用户通道更新。模型发起方可用用户签出的短期 `startGrant` 在不可修改的 constraints 快照内创建 run;grant 至少绑定用户、发起身份、规范控制根、constraints digest、有效期和代次,任一不匹配或过期即拒绝。职责、adapter、用户指定的先后关系、模型/effort 和可写范围不得被计划覆盖;同名参与者以唯一 `participantId` 区分。writeScope 按仓库相对路径规范化后做 glob containment,绝对路径、`..` 越界和不支持的模式 fail-closed。任务图必须是 DAG,`report` 只接纳当前活动轮次,`confirm` 只接受 run 当前且 `status=frozen` 的候选并匹配 `evidenceDigest`。
- 能力边界: 模型和 effort 只有在 adapter profile 带有实际版本、非空 `evidenceRef`、必要 session/turn operations 及实测枚举时才可启用。`efforts` 是请求 effort 的白名单,模型也必须在 `models` 实测枚举内。Kimi Code 2.9.1 未公开 effort 参数,请求 effort 必须返回 `capability_unsupported` 并暂停;不得用模型默认值冒充生效配置,也不得把待验证能力写成真实支持。
- 仓库职责: 活动协作原始记录只写 `.relay/collab/<runId>/`。`worktree` 模式的代码交付仍走既有 claim、`executionRoot`、验收和代码/控制面双提交,只有它更新根任务完成状态;`result` 模式按冻结结果与验收证据结算,仓库最多生成一条受控维护摘要。发起方确认候选,Relay 执行验收,权限、候选或确认依据变化时重新确认。
- 兼容与边界: P1 保持旧 15 个工具的名称和参数 schema 逐项不变,新增后实际暴露 16 个工具,`tools/list` 预算继续按约 4096 tokens 守护。旧 15 的代表性回执另以 `c7db361` 生成稳定、脱敏、规范化 fixture,测试只读 fixture 并与当前出口比较。P1 未附协调器时,合法请求只返回 `coordinator_unavailable`,不伪造接纳或 harness 能力。coordinator/store/scheduler/adapters/delivery 留给后续任务。
- 否决: 信任请求里的模型自报角色或用户身份;把活动 transcript/完整协作记录直接入库;模型/effort 无证据时静默取默认值;以本机协作通道替代仓库验收与接力事实;为容纳新字段修改旧 15 个工具 schema。
- 状态: 现行。

## 2026-12-02 — T078 首批跨 harness 接力组合:同族与跨族 fresh 各一条,ZCode 为第二来源族候选

- 背景: Task 1 完成七 harness 能力矩阵(`docs/04-test/14-rescue-harness-capability-matrix-v1.0.md`)与机器校验(`scripts/smoke-rescue-matrix.mjs`)。矩阵显示:七项 relay 接管当前都只能手动;autoLaunch 仅有合成 Node worker 冒烟;除 Kimi Code 的 `kimi import-sessions` 外,没有产品文档化 foreign-session import,而它只导入 Claude Code/Codex **父会话**并跳过 subagent。Codex app-server、Kimi KAP/ACP、MiniMax/dsh SDK/ACP 是控制面,不是 foreign-session 格式导入器。
- 决定(首批组合,按 Spec §10 证据门):
  1. **Claude Code → Claude Code**(同 harness fresh):仓库有 JSONL fixture 与 capture/takeover 冒烟,Claude 有官方 fresh/`--resume` 入口;用于验证 receipt、快照、正确工作树与 card 回归。
  2. **Claude Code → Codex**(跨 harness fresh):Claude 来源已仓库实测,Codex 有官方 `codex exec`/`codex resume`/app-server 入口;Codex 无 foreign importer,必须 fresh + Card v2。
  3. **ZCode → Claude Code**(第二来源族候选):ZCode metadata + SQLite 已有仓库实测 fixture(`scripts/smoke-rescue.mjs`、`scripts/smoke-rescue-zcode-db.mjs`),Claude 有 fresh 入口;只在 ZCode 样例保持可重跑时纳入。
- 决定(受限 follow-up): **Claude Code 父会话 → Kimi Code** 只作为 `kimi import-sessions` 的 native import 受限 follow-up,不纳入子代理接力基线,因为该 importer 跳过 subagent。
- 理由: 三条首批组合都满足「来源有可重跑脱敏样例 + 接手方有官方/源码验证的 fresh 入口 + 不依赖私有未文档化字段」;同 harness 与跨 harness 各至少一条。Antigravity、MiniMax Code、dsh 只有 D/S/U 文档/源码证据,没有 relay fixture,也没有 foreign importer,不进入首批。
- 否决: 把 native resume/import 当基线(版本锁定且无跨产品 importer);把 Kimi 作为子代理接力方案(跳过 subagent);把 app-server/SDK/ACP 当 session importer(控制面,不是格式导入器);首批同时接七个产品(除 Claude/ZCode 外没有 relay 侧 fixture,会把「文档能力」误当「已支持」);为具体 harness 写死核心分支(违背 T058 的通用描述符原则)。
- 状态: 现行

## 2026-12-02 — CI 回退到 GitHub 托管 runner(自托管 checkout 链路不稳)

- 背景: 2026-11-30 起设仓库变量 `CI_RUNNER=ci-local`,CI 切到自托管 runner(`local-ci-relay-mcp`,Linux X64,label `ci-local`)。v2.1.3 发布窗口内,该 runner 的 `actions/checkout` 连续三次死于拉仓库阶段:`GnuTLS recv error (-110): The TLS connection was non-properly terminated`、`SSL connection timeout`、`RPC failed; curl 16 Error in the HTTP2 framing layer`;每次重试三次同样报错,**零测试输出**——失败发生在 checkout 之前,不是代码缺陷。
- 事实: 故障只在 checkout 的「Fetching the repository」;同期本机(macOS)的 `git push` 与 `git ls-remote` 均正常;托管 runner 时代(2026-11-30 之前)连续 5 个 run 全绿,从无此现象。唯一自托管 runner 一度显示 offline;矩阵 3 个 job 在单台 runner 上串行执行,等于每次推送有 3 次机会撞上这条链路。
- 决定: 删除仓库变量 `CI_RUNNER`,CI 回落到 GitHub 托管 runner(走 `runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}` 的默认分支)。**工作流文件不改**——回退路径本就写在 `.github/workflows/ci.yml` 的注释里。
- 理由: 发布门禁依赖 CI 绿灯。一个约 2/3 概率在 checkout 崩掉的 runner,会把基础设施缺陷变成每次发布的例行开销;托管分钟的成本低于这个摩擦。用户已明确选择回退。
- 否决: 继续用自托管并靠 `gh run rerun --failed` 救场(把基建缺陷常态化);先修 runner 链路再谈发布(修链路仍可另起任务,但在修好前不该让发布门禁挂在它上面)。
- 保留: `${{ vars.CI_RUNNER || 'ubuntu-latest' }}` 表达式原样保留——修好 runner 的出网链路后,重新设上 `CI_RUNNER=ci-local` 即可切回,无需改代码。
- 状态: 现行

## 2026-11-29 — 人工批准 T055–T057 历史校正证据(T075)

- 历史校正批准: T055,T056,T057 | 依据: 0e7a544f1ae0ec1ccb6de47e1b8089a9c463e734;TASKS 完成戳(2026-11-26);T054 批量完成条目 | 决定: 承认为历史校正证据
- 理由: T054–T057 在同一提交 `0e7a544` 交付,但当时 `relay_session_end` 只支持单个 `done_task`,只有 T054 留下完成条目。T061 保留 WARN 是有意的诚实偏差;用户已明确批准按 T046 先例补记并在本文件记录校正依据,本次以独立的「历史校正」证据类型补齐。
- 形式: 校正条目只写 `docs/archive/LOG-*.md`,标题 `task=T### 历史校正`、`model` 带 `(历史校正)` 后缀、正文恰有一条「- 校正批准: decision=T075 | evidence=<40 或 64 位 hex> | source=<文本>」;不写事实行/worktree 行,不冒充引擎完成条目,也不写进 live LOG(否则会成为 R10 的最新完成目标并逼出假事实行)。
- 机检: R9/D8 只认「形状合法 + 本条为现行批准 + 锚点与条目一致」的校正;形状非法或未批准 → R9 ERROR(阻断出场);删除或改名校正 → R9 ERROR(不再回落成不阻断的 WARN)。
- 减法: 不新增工具、不放宽完成取证口径、不改 R10/R7/R13;只新增一类证据与一种批准锚点格式,并移除 R9 里 T055–T057 的硬编码例外。
- 边界: 机器校验的是批准锚点与证据形状,**不能证明人工批准本身**;证据 commit 的存在性由校正任务自身的验收脚本核对,引擎不额外起 git 子进程。
- 状态: 现行

## 2026-11-27 — 自更新启动器的自动 ff-merge 授权边界(T067)

- 背景: `scripts/relay-mcp-autoupdate.mjs` 是 14 个 harness 注册面共用的更新通道,每次 harness 启动都会自动 `git fetch origin main` + `merge --ff-only`。这与 DECISIONS 2026-10-29 的「否决:自动 merge/rebase/push 或删分支(验收不等于合并,整合由人工决定)」字面冲突——但两者的对象不同:被否决的是**任务分支**(relay/T### 的验收通过 ≠ 已合并,整合必须人工 `git log` 复核后 `--no-ff` 合并);自更新快进的是 **main 自身**,即把用户自己推到远端的 main 同步回本机,不产生任何未经人工审查的新提交。
- 决定: 自更新允许且仅允许对 **main 分支**做 `--ff-only` 快进。四重守卫缺一不可:当前分支必须是 main;不是 linked worktree(任务分支由人工整合);工作区已跟踪文件无改动;本地相对 origin/main 无独有提交。任何「无法判定」(rev-list 失败、预算耗尽)一律按失败处理并进入 10 分钟冷却,绝不折算成「已是最新」。
- 附加保护: merge 超时走 SIGTERM→SIGKILL 且等 close 结算;结算后复核 HEAD ∈ {更新前, origin/main} 且无 index.lock,可疑的树拒绝启动 MCP 并给出人工恢复命令;入口存在性与 `node --check` 在启动前复核。
- 否决: 扩大到任意分支/linked worktree(会把任务分支快进到 main,消灭人工整合点);自动 reset 回滚坏上游(不自动改写用户仓库,改为 exit + 人工恢复命令);把失败折叠成成功(fail-open 会写 6 小时静默)。
- 状态: 现行
## 2026-11-26 — T062 条目摘要原地手改的校正与依据;提交消息锚点不可截断(T063)

- 背景(校正): 提交 `475d2f8` 用脚本**原地替换**了 `dc67d24` 那条引擎写出的 LOG「摘要」行(原文只有「验收诊断2」),并手写追加 7 条「负结果」。起因是我把 `relay_session_end` 当成只读的验收检查复跑,它实际是出场动作,于是真实出场且摘要被写成了无信息量的占位文本。
- 事由: 该摘要不是模型自由发挥,而是**引擎从本次出场的 summary 参数生成的协议记录**。按 T046 建立的处置口径,改动引擎写出的行必须二选一——回退原行由引擎重写,或在本文件明确记录校正与依据。当时两者都没做,只是原地改写并加了 `- 注:` 披露。R10 的机检面只到「事实(v2)」行,摘要与负结果**没有任何机检**,所以 R1–R13 全绿也发现不了这类改动。
- 决定: 保留 `475d2f8` 的更正后内容(它比原文更准确、且已披露原委),同时在本条记录校正依据;并明确约束——**引擎写的协议行(条目标题、摘要、事实行、worktree 行)不得原地改写**。需要更正时:另起一条回填/更正条目,或回退交引擎重写,并在本文件记录。
- 为什么不回退重写: 原文「验收诊断2」没有任何保留价值,重写会再动一次协议面且无法恢复原文之外的额外信息;保留现有内容 + 记录依据,信息量最大且历史(git)保留原文。
- 机检(T063): 引擎写的摘要行本身**无法机检是否被原地改过**(内容与「模型写得好」不可区分,R10 的机检面只到事实行)。能做到的是**间接约束**,已落地在 `scripts/smoke.mjs` 的 immutable-log 段:
  (a) 本文件必须存在覆盖「引擎写行不得原地改」的决策条目(按关键字扫描);
  (b) LOG 里出现 `- 注:` 更正行时,同一提交必须能在本文件找到对应任务号;
  (c) 更正类说明不得只写「已修正」而无依据(要求出现「依据」或「DECISIONS」字样)。
  这些都不能证明某一行没被改过,只能提高「改了但没记录」的成本——审计报告 D1 也指出没有任何机检能覆盖它。
- 背景(锚点): 提交消息模板默认上限 80 字符,多任务时 `{{task}}` 前缀长度随任务数线性增长(约 10N+21),**7 个任务起末尾任务号被截断**;R10 用 `git log --grep "<task> 完成"` 反查完成提交,被截掉的任务号因此退化为「无法定位对应提交」的 WARN。
- 决定: `renderCommitMessage` 把 `{{task}}`/`{{taskId}}` 视为**不可截断锚点**,只裁 `{{summary}}`(其次 `{{evidence}}` 这类可再生内容)。宁可让消息超 80 字符,也不牺牲可反查性;单任务渲染结果逐字符不变(向后兼容)。
- 减法: 不引入新的提交指纹文件、不改 R10 定位算法、不加额外 ref。锚点就在提交消息里,`git log --grep` 已经够用。
- 否决: 按任务数动态放宽上限(仍是「够用就好」的猜测,任务数再多会重演);把任务号写进 commit trailer(需要改 R10 与所有既有提交的考古方式);截断后补一条「另有 N 个任务」的说明(说明不可反查,等于没记)。

## 2026-11-26 — 多任务出场用 `done_tasks[]` 落逐任务证据;历史 T055–T057 缺口保持可见(T061)

- 背景: `relay_doctor` D8 报 `TASKS 标 [x] 但 LOG/归档无完成条目:T057, T056, T055`。核实 `src/engines/doctor.mjs:62` 的 `completionIdsOf` **只读 LOG 标题行的 `task=` 字段**(`DONE_TASK_RE = /^T\d+\s*完成$/`),摘要正文提到的任务号不参与取证。根因不是记录者疏忽,而是 `relay_session_end` 只接受单个 `done_task`——一个会话交付多个任务时,协议无法产出多条独立完成条目。
- 决定(代码): `relay_session_end` 新增可选 `done_tasks: string[]`。每个任务各自得到 TASKS `[x]`、独立 LOG 完成条目、认领锁释放与该任务自己的验收门。**仅单根**:受管 worktree 的成对证据是「一个任务 = 一条分支 + 一条 registry 记录」,多任务无法同时凑齐,故 `managed` 下直接 isError。
- 决定(历史证据): **不回填 T055–T057 的完成条目,保留 D8 的 WARN 可见**。手写 `## ... | task=T055 完成` 与引擎写出的条目不可区分,正是 R10/D8 要防的假绿;历史先例(`docs/archive/LOG-2026-09-11.md` 的 T006/T007 回填)也要求「人工批准」。两件事分开:机制已补(新交付不再复现),旧缺口如实暴露。
- 理由: 「工具说没闭环」比「文档说已闭环」可信。让 WARN 留着,等同于在协议面上留一条诚实的已知偏差,而不是用一条无法机检的补记把它抹掉。
- 减法: 不新增工具、不改 D8 取证口径(放宽成扫正文会让「摘要里随口提一句」也变成完成证据)。复用既有 TASKS 盖戳/LOG 写入/验收门路径,`done_task` 单任务行为逐字符不变。
- 否决: 放宽 D8 扫描正文(证据面失控);自动为额外任务生成空壳条目(等于伪造证据);把 `done_tasks` 也允许在受管 worktree(会产生半套成对证据)。
- 状态: 现行;若要消除该 WARN,须由人批准后按 T046 先例补记并在本文件记录校正依据。

## 2026-11-26 — 自动拉起采用 manifest 声明的通用 argv,不绑定任何 harness(T051)

- 背景: T048 只交付接力单与提示词,需编排会话/人工换模型拉起。用户要求继续,同时明确 relay 是通用的、不要为具体 harness 开发。
- 决定: `manifest.rescue.autoLaunch {enabled, command:[argv...], cwd?, timeoutMs?, maxOutputBytes?}`。默认关闭;启用后 takeover 自动启动独立 detached worker,worker 再按 argv 拉起子进程并记录 `dispatch.json`/`dispatch.log`。
- 理由: argv + `shell:false` 是跨平台、跨 harness 的最小通用执行面;不在核心认识任何 CLI。占位符只做字符串替换,shell 元字符保持字面量。
- 减法: 不新增 MCP 工具、不加 harness 适配器;复用 takeover/report/drop 与既有接力锁。worker 独立文件,核心只负责校验配置与启动 worker。
- 安全: command 非空字符串数组、拒 NUL;cwd realpath 必须在仓库内;超时/输出上限;运行中禁 report/drop;非法配置撤销移交并释放锁。
- 否决: 在核心写死某 harness 的启动命令(违背 T058);默认自动扫描/启动(意外执行风险);经 shell 执行(prompt 注入会变命令执行)。
- 状态: 现行

## 2026-11-26 — SQLite 会话抢救实现为通用描述符,不写具体 harness 特例(T050)

- 背景: 首个用户的会话记录持久在 SQLite(message/part),失败时磁盘元数据只有原始 prompt 与笼统错误,完整过程会丢。但 T058 已决定核心不为任何具体 harness 开发。
- 决定: 实现 `kind: "sqlite-conversation"` 通用描述符;表名、列名、字段映射全部由 manifest 纯 JSON 声明,核心只依赖 `discover`/`loadTranscript`/`parse`/`toolSignals` 接口。
- 安全: `node:sqlite` 只读打开、查询后关闭;受控标识符白名单(SQL 关键字/非法字符拒绝);message/part 行数与物化字节双重上限;库损坏/缺表/模块不可用显式报告。
- 减法: 不新增工具、不在核心加 SQLite 分支;复用已有 JSONL 物化与分类器。首个用户的 schema 只作为一份 manifest 描述示例。
- 否决: 在核心写具体库路径/表名/错误字段(违背 T058);默认自动扫描 SQLite(来源必须显式);静默截断超限会话(会丢现场)。
- 状态: 现行

## 2026-11-26 — 抢救引擎通用化:核心只依赖格式描述符,不为任何具体 harness 开发(T058)

- 背景: T048 的实现把两个具体 harness 的目录布局、文件命名、字段映射与记录格式硬编码在核心引擎里(31 处耦合)。用户明确要求「不要对具体 harness 开发,这是通用的」——硬编码会让每接一个新 harness 都要改核心,与 relay「任意模型/任意项目接力」的定位冲突。
- 决定: 抽出 `src/engines/rescue-profiles.mjs` 描述符层。核心 `rescue.mjs` 只依赖描述符接口(`discover`/`parse`/`toolSignals`),**零 harness 专有名、零硬编码安装路径**;具体 harness 变成「一份声明」。同时**默认不扫描任何目录**——来源一律显式(`source` 或 `manifest.rescue.sources`)。
- 理由: 判断「一条记录是不是 API 错误、有没有悬空工具调用」是**结构问题**而非 harness 语义问题;把语义抽到描述符后,核心的分类、快照、锁、协议写入全部与 harness 无关。
- 减法: 不新增工具、不新增规则编号——只是把已有的 4 个专有函数收敛成 1 个通用契约。内置描述符从「两个 harness 的适配器」降级为「两种形态的参考实现」,与用户自写的描述符完全平等。
- 三种接入方式: 声明式(manifest 纯 JSON,推荐)、函数式(宿主注入,复杂逻辑)、内置参考(开箱即用)。
- 机检: `smoke-rescue` 6f 段对核心跑正则扫描(命中 harness 名即红)+ 用一份从未见过的描述符验证「加描述即可发现」。
- 否决: 保留内置适配器「作为参考但仍在核心」(用户明确不要);核心只认一个自定义标准格式(会强迫每个 harness 先写转换器);默认仍扫描 home(会让 relay 依赖对某 harness 安装位置的假设)。
- 状态: 现行

## 2026-11-25 — 子代理抢救落成本机接力单,而不是把 transcript 写进仓库(T048)

- 背景: 子代理被 Token Plan 额度上限 / 429 / 悬空杀死后「白跑」——它读过的文件、改到一半的代码、已得的结论只存在于自己的 transcript 里。实证:LOG 记录一次并行扇出有 31 个代理被 429 截断;本机 ZCode 有 140 个 failed 子代理;Claude Code 子代理 transcript 内有 70 条 API 错误记录(62 条 rate_limit)。relay 现有恢复全是会话级:claim 只写 `[~]` + 锁,session_end 过绿闸才写 LOG——任务中途被杀,现场没有任何落盘手段。
- 决定: 新增 `relay_rescue`,把现场抢救成 `<controlRoot>/.relay/rescue/<id>/` 的**本机接力单**(state.json + transcript 副本 + 独立接力锁),另一个模型凭 `takeover` 接管续跑。接力单永不入库。
- 理由: transcript 含本机路径与潜在敏感内容,入库与「公开仓库的接力信息脱敏」决策直接冲突,还会撞 R2(顶层白名单)与 R11(密钥扫描面);`.relay/**` 本就是受保护路径,定位与 `.relay/claims/` 一致,是**运行时诊断**而非协议面(同 `.relay/last-failure.json` 的先例)。
- 减法: 不新增规则编号、不新增第二套任务/日志格式——接管任务仍走 TASKS 待办区与 `relay_claim`/`relay_session_end`,接力单只是「现场的证据包」。`state.json` 只存不可派生的锚点,prompt/中断类别/改动/命令每次从 transcript 即时派生(复用 relay_recall 的零持久索引铁律),因此没有第二真相源。工具做成单个 action 驱动,而不是 scan/capture/takeover 三个工具——`tools/list` 每会话固定成本,预算维持 10 KiB。
- 工作区现场: 用 git 对象快照(临时 index + commit-tree + update-ref),不 stash、不 checkout、不动 index/HEAD——「备份不得改变现场」,恢复由人决定。
- ZCode 完整对话: 实测其失败子代理只留 metadata + 错误文本,持久对话在 `~/.zcode/cli/db/db.sqlite`;读它需人类授权,登记为 T050,本任务只抢救元数据 + 工作区现场,并在接力单里显式标注(不假装完整)。
- 否决: 把 transcript 直接写进仓库(泄密与 R2/R11 冲突);stash 工作区(会改变现场、且 stash 是全局栈,并发会话互相干扰);用 LLM 压缩 transcript 当交接(引幻觉、破零依赖);把 takeover 与 relay 认领锁合成一把锁(派发权属于「谁接手这张单」,认领权属于「谁写这个任务」,混在一起会让崩溃的接力者永久占住任务)。
- 状态: 现行

## 2026-11-18 — 事实行手工校正的处置:记录依据并收敛根因

- 事实: T035 与 T040 两条引擎派生的事实行被手工校正过(T035 7→6、T040 10→9),原因是 single 模式写入侧按 porcelain 状态行计数,与提交侧 `git diff --numstat --no-renames` 的口径在归档/重命名场景下多计 1。协议明文规定事实行由引擎派生、模型不得手写或改写,这两次校正削弱了该保证。
- 决定: 保留校正后的值(与 git 实测一致),并在本条记录依据和影响范围;不伪造引擎重写,也不回退为已知错误的数字。
- 根因收敛: T039 已修 rename 展开与大小写;剩余的单根「多计 1」需改为从暂存区(`git add -A` 之后)的 numstat 派生文件数,而不是从 porcelain 状态行派生。该改动列入后续修复项。
- 否决: 再次手改事实行而不记录(会让「引擎产物」彻底失去可信度);直接把 R10 降级为 WARN(会放过真正的篡改)。
- 不可机检: 手改为正确值与引擎输出不可区分;R10 只能发现数值不一致,无法证明作者。约束只能落在流程(事实行只由 session_end 写)与本条记录上。
- 状态: 现行

## 2026-11-18 — 审计复核修正:R11 安全面不随证据面收窄

- 背景: 审计发现 R11 只扫 `docs/archive/LOG-*.md` 后,非 LOG 归档里的密钥不再被发现(A/B 复现:同一 AKIA 串放进 `notes.md` 放行、放进 `LOG-*.md` 报 ERROR),反转了 2026-11-01 审计 P2-2 的保证。
- 决定: 维持 Tier 2 的「证据面收窄」——D8 完成态证据与 R12 指针只认 `docs/archive/LOG-*.md`;但 R11 是安全面,扫描 `docs/archive/*.md`(单层全部 `.md`,含 `ARCHIVED-*` 文档旧版),不随证据面收窄。
- 理由: 证据面收窄是为了避免文档旧版被误当协议历史;密钥扫描没有这个语义负担,漏扫的代价是密钥进入 git 历史且不可撤回。实现采用单层 `readdir`,不承诺递归扫描子目录。
- 同步: `verify.mjs` 的 archiveFiles 过滤恢复 `/.md$/i`;R11 规则行/README/AGENTS 模板/CONTRACT/CHANGELOG 与 `smoke-security` 用例同步;D8/R12 文案保持不变。
- 否决: 让 R11 继续只扫 `LOG-*`(安全面为语义隔离让路,代价不可接受);把文档旧版归档移出 `docs/archive`(会破坏既有文档归档约定)。
- 状态: 现行

## 2026-11-18 — 多专家并行审计确认 15 条缺陷：全部登记为 T038–T047，修复排在 v2.0.0 发布之前

- 背景: 对 Tier 0/1/2 三个提交（origin/main...HEAD，33 文件 +215/-820）做 14 个角度的并行独立审计，产出 69 条候选；逐条验证后保留 15 条，其中 4 条由可复现实验坐实（归档指针写读口径分裂、R11 密钥面收窄、事实行重命名口径差 1、npm pack 边界失守）。
- 决定: 15 条全部登记为任务，按「同一根因合并」分组——归档指针口径 T038、事实行口径 T039、R11 密钥面 T040、R12 悬空夹具 T041、协议不变量机检 T042、打包边界 T043、分发面文案 T044、CHANGELOG 归类 T045、事实行手工改写处置 T046、T030 冻结态 T047。
- 决定: T037（发布 v2.0.0）排在 T038–T047 之后——审计确认的 3 条会真实阻断协议行为的缺陷（归档写侧产出非法指针、重命名任务被 R10 拦死、R11 密钥面逃逸）不应随 v2.0.0 一起发布。
- 根因判断: 本次缺陷集中于「同一语义被复制成多份、只改了其中几份」——归档路径正则四份（archive/verify/doctor/facts）、协议文件判定两份（session/facts）、Node 下界七处（engines/doctor/徽章/契约/CLI/模板/skills）。后续新增规则须先定单一真源，再做修宪同步；这是比逐条修补更重要的结构性结论。
- 否决: 在审计会话内直接修（审计与修复须分离，修复各带可执行验收与回归用例）；只把发现留在报告里不落任务（下一棒无法从仓库读到待办，违反最小充分状态）；把 15 条并成一个大任务（验收不可判定）。
- 后续: 第二轮审计的逐条验证与补漏扫仍在进行，若产出新增发现，按同一格式追加任务与报告增量。
- 状态: 现行

## 2026-11-18 — Tier 2 三项决策:npm 冻结、Node >=22、归档机检收窄

- npm: **正式冻结**。理由:npm 上 `relay-mcp` 属他人,且没有第二个真实消费者;半开火状态(打包面就绪但永不发布)只增加维护面与误发布风险。动作:`package.json` 置 `private: true`,移除 `bin` / `files` / 安装器 / 发布护栏 / 打包与安装器冒烟;README 改为 `git clone` + Agent Plugins + `mcpServers` 片段;T030 以「冻结」关闭。
- Node: **下界 18 → 22**。理由:CI 实测矩阵为 22/24/26,Node 18/20 已 EOL 且从未被 CI 覆盖;声明支持未测试的运行时比破坏性变更更危险。动作:`engines.node`、doctor D1、bootstrap 提示、skills、preset、CI 模板、README 与 SPEC 同步;建议下一个 major 发版时明确标注。
- 归档: **R11/D8 扫描面与 R12 指针收窄到 `docs/archive/LOG-*.md`**。理由:`docs/archive/` 同时承载 LOG 历史与文档旧版,全量扫描会把 `ARCHIVED-*` 文档版本误当协议证据。代价:非 LOG 文件不再过密钥闸,已在 CONTRACT Tier 2 段明示。(后续 2026-11-18 决策已反转本条的 R11 安全面部分:R11 扫描单层全部 `.md`;D8/R12 证据面仍只认 `LOG-*.md`。)
- 注:归档收窄是对 2026-11-01 P2-2「归档目录任何 .md 都扫」的有意反转——语义隔离优先于全量覆盖;两处规则表、README、模板与冒烟已同步。(R11 部分随后被 2026-11-18「R11 安全面不随证据面收窄」取代,当前以该决策的 `docs/archive/*.md` 为准。)
- 否决: 保持 npm 半开火(维护面与误发布风险);保持 Node >=18(声明未测的 EOL 运行时);维持 `docs/archive` 全量扫描(语义混用)。
- 状态: 现行

## 2026-11-18 — Tier 1 真相清理:facts.strict 废弃、零调用导出标 @internal、归档头注

- 背景: Tier 0 考古确认 `facts.strict` 自 T023 起已无消费者——R10 机检段篡改默认 ERROR,不再依赖该键;实验 A 证明 `strict=false/true` 的 R10 输出逐字相同。
- 决定: 保留 `facts.strict` 的解析与 `KNOWN_NESTED_KEYS` 白名单(旧 manifest 不触发 D2 未知键),但简报不再回显、CONTRACT 明确标注废弃;计划 v2.0 移除。直接删除会让旧项目收到 doctor WARN,收益低于兼容成本。
- 决定: `recomputeCommitFileCount`(facts.mjs)与 `lockTiming`(util.mjs)零调用;标 `@internal` 保留而不删除——包外 import 不可观测,删除的收益低于潜在破坏;v2.0 再删。
- 决定: `docs/archive/LOG-2026-09-11.md` 只补内容区间与顺序头注(实际覆盖 2026-09-29 ~ 2026-11-02,多次归档拼接、非全局有序),不重命名、不重排、不改历史条目;文件名保留首次归档日期。
- 否决: 硬删 `facts.strict`(旧 manifest 会 D2 WARN);重命名归档文件(牵动 R12 指针、D8 证据面与历史引用);删除零调用导出(包外 import 不可观测)。
- 状态: 现行

## 2026-11-09 — ub-mode 借鉴裁定:只取协议结构机检,质量门登记为观察项(T031)

- 背景: 对照 ub-mode(先跑通→再做对→留下证据 + CRAP/重复度/变异测试)评估 relay。其 Practice 与「First make it work」多数已被 R1–R12、事实行、有界简报、worktree 清理覆盖;真正空白是协议结构本身的 fail-open。
- 质量门取舍: 现有 `acceptance.commands` 白名单已可把质量命令作为**硬验收**执行(`验收: test:<命令>`,整串逐字符签字、shell 180s、失败与测试失败同权,v1.8 D9 补落点体检);专用 `quality` 段(每次出场 + 默认 WARN + 结果进叙述段)不建——质量指标是写时快照,检查时点不可复算,写进 R10 机检段只会产假绿(同 2026-11-01 否决「8 项全对账」)。触发条件: 第二个真实消费者项目提出需求,或出现一次「测试全绿但质量事故」。
- 现状修正: README 质量门预设原示例 `npx --no-install crapper/dryer` 不可执行(crapper 在 npm 上不存在,ub-mode 工具是 Python CLI),已改为项目脚本占位;CONTRACT 信任边界段原称「relay_doctor 不做命令落点体检」与同节 D9 矛盾,已改。
- 状态: 现行

## 2026-11-09 — 否决「发散窗口内负结果必填」:失败签名已由引擎计算

- 现状: v1.8.0 P3-1 失败签名已落地——出场失败把 ERROR 规则 ID 集合写入 `.relay/last-failure.json`(运行时诊断,不入库、不参与 R1–R12),同一签名连续出现 → 出场与入场简报均提示「同一前提连续失败,先重述前提或升级人类」;验收失败记 `ACCEPTANCE`,成功清标记。提示由引擎派生,不依赖 agent 自述。
- 否决: 把 LOG 负结果在发散窗口内改为必填。机检分不清真负结果与表演性负结果,存在性强检会把唯一诚实通道变成投机(同 2026-11-01 否决「动 tests 必须有负结果」);保留负结果为高价值建议即可。
- 否决: 另加「前提陈述」字段——失败签名已是更小、更可信的载体;再加字段属重复执法。
- 状态: 现行

## 2026-11-09 — 采纳「减法问」进 DECISIONS 模板:先减后加

- 理由: 规则面到 R12 后边际成本上升(修宪多处一致 + 冒烟 + 文档);新增规则/工具/机制前必须先回答「它移除或合并了什么复杂度?能否由现有规则扩展代替?」,否则复杂度只增不减。
- 落地: `templates/DECISIONS.md` 格式块新增可选字段 `- 减法:`;旧条目不回填;新增规则/工具/机制必须回答,纯登记类决策可写「无」。
- 自证: T031(R13 协议结构机检)按此问回答——不扩展 R9(会把「最新完成条目对账」语义污染成两件事)、不放 doctor D10(不在绿闸路径且默认不跑),故选 R13 且 WARN 起步。
- 否决: 把减法问做成机检——判断依赖语义,只能当流程纪律,不能当裁判。
- 状态: 现行

## 2026-11-03 — npm 发布阻塞更正:relay-mcp 包名属他人,需账号 + 改名(T029 拆出 T030)
- 事实更正: 之前读到 npm 上 `relay-mcp@1.2.0` 就误以为「用户早年发布过」——查 registry 元数据后确认:该包 maintainer = derekluo,description = Universal OpenAPI to MCP relay server,与本仓库无关;用户从未发布过 npm。
- 现状: 本机无 npm 登录(`npm whoami` → ENEEDAUTH),用户也确认「之前没登录过」;npm 上 `relay-mcp` 名字已被占用(除非对方转让),本仓库不能直接 `npm publish relay-mcp`。
- 决策修正: 本轮只完成 GitHub v1.6.0(tag + Release);npm 发布拆到 TASKS T030,待人类注册/登录 npm 后二选一:(a) 发 scoped 包 `@<npm-username>/relay-mcp`(需 `--access public`);(b) 改用新的非 scoped 包名(先查可用性)+ 同步 README/安装器文案。
- 认证边界不变: npm 账号/登录/token 属用户凭据,agent 不代持;用户完成后由 agent 执行发布命令与 registry 复核。
- 状态: 现行

## 2026-11-03 — T029 发布 v1.6.0:GitHub Release + 同步 npm(用户全权授权)
- 决策: 用户明确「版本号变成 1.6.0,GitHub 上面的都更新掉,也帮我上传 npm,全权交给你操作」——推翻 2026-11-02「不做 npm」的决定,本次执行 npm publish。
- 范围: 版本 1.6.0(`package.json` + `plugin.json` 同步)、CHANGELOG 定版 1.6.0(2026-11-03)、tag v1.6.0 + push、GitHub Release v1.6.0、npm registry 发布 relay-mcp@1.6.0。
- 发布面差异: npm 上此前最新为 1.2.0,1.6.0 是首次把 1.3.0–1.5.0 的全部变更一次性带上;npm 发布不可逆,发布前必须 `npm test` 绿 + `RELAY_ALLOW_PUBLISH=1` 显式放行。
- 授权与认证: 用户全权授权发布操作;npm 认证是账号级动作(本机 `npm login` 或 granular token),agent 不代持用户凭据——登录由用户完成,发布命令由 agent 执行。
- 状态: 现行

## 2026-11-03 — Agent Plugins v1.0.0 兼容:仓库根即插件包(plugin.json + mcp.json + skills/)
- 背景: 用户要求按 agent-plugins.org 规范优化 relay-mcp;规范 1.0.0 只定义插件包(根 plugin.json 闭集 + skills/ + mcp.json),SKILL.md 格式与 MCP 线协议分别以 Agent Skills / MCP 规范为准。
- 取舍: **仓库根直接作为插件根**(而不是 plugin/ 子目录或另一个分发仓)——git clone 即插件,与现有 npm / installer 分发面并存;代价是顶层新增 3 个条目,必须修宪 allowedTopLevel 并单独提交(protected 路径)。
- 取舍: **mcp.json 用裸 `node` + `${PLUGIN_ROOT}/src/index.mjs`**,不做 ./bin 包装——裸 command 由客户端按平台搜索解析,Windows/macOS/Linux 行为一致;插件未打包可执行文件,故不触发「必须用插件相对 command」的要求(规范 §7.2.1)。
- 取舍: **加 skills/relay-protocol**——插件包同时展示 skills + MCP 两个组件;skill 只写操作手册,不含工具实现,避免第二真相源。
- 取舍: **校验器零依赖、只做静态 + 握手两层**——静态查 manifest/MCP/skill 结构与 realpath 逃逸,握手用真实 initialize/tools/list 证明 mcp.json 可加载;不实现客户端宿主(non-goal,宿主行为由客户端规范约束)。
- 否决: 把 plugin.json 放 templates/ 或子目录(破坏「plugin root = 目录根」);为插件包删减 npm files 白名单里的开发文档(与既有打包边界冲突,收益低);为 plugin 单独发 npm 包(引入第二分发面)。
- 状态: 现行

## 2026-11-02 — T027 发布决策:npm 不发布,只做 GitHub Release(用户拍板)
- 决策: 用户明确「不做 npm,只把项目更新到 GitHub」;v1.5.0 走 GitHub tag + Release 分发,npm registry 保持最新 1.2.0。
- 理由: npm 发布不可逆,且本机无 npm 认证(实测 ENEEDAUTH);用户只要求 GitHub 更新,发布面收敛为版本号 / CHANGELOG 定版 / tag / Release 四项。
- 执行: `package.json` 1.4.1 → 1.5.0;CHANGELOG 的 Unreleased 定版为 `1.5.0(2026-11-02)`;`tag v1.5.0` 指向 T027 完成提交;GitHub Release 说明引用 `docs/04-test/05` 与 `07`。
- 后续: 若未来要发 npm,需复评 T020 的 provenance 前置与版本跳跃(1.2.0 → 1.5.0),重新登记任务并由人类执行 `npm publish`。
- 状态: 已废弃(被 2026-11-03「T029 发布 v1.6.0:GitHub Release + 同步 npm」取代,2026-11-03;npm 实际因包名阻塞未发布,见 T030)

## 2026-11-02 — 第五轮独立复验审计:三条 P0 + 两条 P1 全部修复,裁判只认可复算事实
- 背景: PR #8 合并后(T001/T002/T026 已落地)以独立视角复验,实测 3 条 P0(init/onboard/archive 符号链接写穿;项目名注入/密钥进史;归档搬移方向反了)、2 条 P1(归档可洗绿 R7;出场半写)与 6 项 P2 残留。判定「不可发布」→ 全部修复并 1:1 收编回归断言。
- 取舍: **写盘前布局闸拒绝**,而不是写入后再检测——root/目录组件是符号链接时,事后无法判定「文件到底在哪」;拒绝是唯一不产生不可信状态的方案。仅拦已存在组件,写入瞬间换链(TOCTOU)记为已知边界,不为单机协作模型做 O_NOFOLLOW 级重构。
- 取舍: **项目名净化保留可用性,密钥内容 fail-closed**——全拒绝非常规名会误伤正常项目;净化控制字符/花括号后仍含密钥样式则整次初始化失败(它会进首个提交,不可撤回)。
- 取舍: **归档边界拒绝而不是自动调整 keep**——边界覆盖最新完成条目时直接 isError 给「增大 keep」指令;自动挪边界 = 工具替人决定历史,且可能把发散证据搬进归档(洗绿 R7)。
- 取舍: **R10 候选按 diff 文件数匹配**,而不是扩大 grep 或改 TASKS 记录——完成提交的身份必须由可复算事实(文件数)决定;消息 token 只是索引,不是证据。
- 取舍: **R11 扫描面 = 协议面全集 + 全部归档 md**;**R12 失效指针 → WARN 而非 PASS**——消音比误报危险,「指针存在但目标不可验证」本身就是需要修的漂移。
- 取舍: **幂等属于正确性**:无变更提交不降级报错、onboard 内容未变不重写、同一秒备份不互覆盖——否则 CI/脚本循环会让绿闸假红或丢备份。
- 否决: 不改 `relay:secret-ok` 豁免机制(前轮已 fail-closed + 可见化);本轮不新增规则编号(只补执行面,不动规则语义);不做自动修复(修复动作留人类或显式工具)。
- 状态: 现行

## 2026-11-02 — T001 LOG 归档机制:独立工具 + 默认 dry-run(双钢人论证)
- 钢人 A(独立工具 relay_archive_log):归档是全仓唯一不可逆的「移动历史」动作,做成显式工具=把人类决策点显式化;默认 dry-run + confirm,失败不污染绿闸;与 R12「只报警不归档」的定位一致。
- 钢人 B(session_end 内自动归档):归档与写新条目同一临界区、同一把锁,不依赖人记得;但不可逆操作写进绿闸,且「归档已写、控制提交失败」会成半完成态,幂等/回滚复杂;更根本的是把「历史边界由谁定」交给模型。
- 取舍:采纳 A。归档频率极低(R12 阈值触发),人工确认成本可忽略;A2 自动归档会让绿闸变成历史改写器,与 fail-closed/人类决策原则冲突。
- 实现:只从尾部搬、live≥3(默认 8)、边界严格早于最新完成条目;归档文件只追加、过密钥闸;LOG 写入走内容 CAS+fencing;控制面白名单/PROTOCOL_FILES/R11 扫描面同步扩展(否则归档文件进不了控制提交 = 新漂移)。
- 状态: 现行

## 2026-11-02 — T002 认领/出场写入竞争治理:仓库锁 + 内容 CAS(双钢人论证)
- 前提更正:claim/session_end 早已用 acquireRepoLock 包裹 TASKS/LOG 读改写并在写前 fencing(T010),旧任务描述的「无仓库级互斥」已不成立;真实缺口是「无内容 CAS + 无确定性并发回归」。
- 钢人 A(只靠锁):锁已覆盖全部守规矩的 relay 写入者,fencing 已防接管,再加 CAS 是重复保护、增加写路径复杂度。
- 钢人 B(加 CAS):锁只约束守规矩的 relay 进程——人类手改、旧版本进程、TTL 接管窗口都能绕过锁;CAS 是唯一能覆盖非协作写入者的廉价手段,且与 fencing 互补(fence 管锁归属,CAS 管文件版本)。
- 取舍:采纳 B。否决「claim 改追加式」(破坏 TASKS 唯一事实源,两套真相);「延长锁等待」只治可用性不治正确性,不在本任务。
- 确定性回归:新增 `RELAY_TEST_EXTERNAL_TASKS_WRITE` / `RELAY_TEST_EXTERNAL_LOG_WRITE` 测试钩子模拟「读后被外部修改」,零 sleep、零竞速;并发认领用两个子进程并行,断言两条 `[~]` 都在。
- 状态: 现行

## 2026-11-02 — LOG 归档执行(T001 触发条件满足):手动归档一次,引擎自动化仍推迟
- 触发: R12 自 T025 起连续多次 WARN(阈值 150 行 / 20 完成条目),DECISIONS 登记的「归档引擎 = R12 边界 WARN 连续两次」条件早已满足;人类指示执行归档。
- 动作: 把 LOG.md 尾部 20 条历史条目(2026-09-29 ~ 2026-11-01,含 T020 及更早)搬入 `docs/archive/LOG-2026-09-11.md`;LOG.md 留一行指针 `<!-- relay:log-archive: docs/archive/LOG-2026-09-11.md -->`。live 保留最近 9 条(T017–T025 与全部维护条目)。
- 约束核对: 只从尾部搬、未触碰头部;边界严格早于最新完成条目(T021);live 保留 ≥3 条任务会话(R7 窗口不退化);归档文件位于 `docs/archive/`(R3 豁免目录,R12 只在指针目标真实存在时承认边界)。
- 残留: 归档引擎自动化仍推迟——本次是人工归档,控制面提交白名单/PROTOCOL_FILES/R11 扫描面尚未扩展,引擎自动搬移会与这些面漂移;下次触发条件 = R12 再次连续两次 WARN。
- 后续: 归档引擎 T001 已落地(`src/engines/archive.mjs`),控制面白名单/PROTOCOL_FILES/R11 扫描面均已扩展;本条为一次性人工归档记录,不再代表当前机制。
- 状态: 现行

## 2026-11-02 — T018 检索寻址收益复核(T021):保留,登记复评阈值
- 结论: **保留** `relay_recall` / `relay_get`。数据闸已过:LOG 28 条(其中完成条目 18 条),T017 的决策锚点提交为 `8a1ed24`。
- 证据: T017 完成提交 `8a1ed24` 记录了当时的数据闸测量(LOG 16 条);T018 落地后 LOG 增长到 28 条,检索为调用时派生、零持久索引,未引入第二真相源;本次复核未发现取回失败、也未观察到出场耗时异常。
- 复评阈值: LOG 达到 30 条,或任一真实项目反馈「检索不到 / 取回失败」时复评;回退方式 = 移除 relay_recall / relay_get 注册(协议面与事实底账不受影响)。
- 否决: 立即回退(无失败证据,且工具已随 v1.4.0 发布);把调用次数 / 取回失败做成机检(recall 零持久化、无遥测,机检不了,只能作为人工依据)。
- 后续: 2026-11-18 核对:复评阈值(LOG≥30)已越过(活跃 15 + 归档 34 = 49 条),复评待做;本条结论「保留」仍现行。
- 状态: 现行

## 2026-11-02 — PR #8 审计修复:裁判的可信度优先于覆盖率的表面完整
- 理由: 审计实测两条 HIGH——①`__COMMIT__` 文本哨兵可被同名文件伪造,让 R5 静默失效;②v1 事实行用行自带的 base/sha 自选 range,R10 报 PASS。两者都是「看起来在裁判、实际没裁判」,比没有规则更危险。
- 取舍: **v1 旧格式不再对数字**(只结构校验 + WARN),而不是想办法给 v1 找可信 range——旧格式没有可信来源,强行对账只能产假绿;数字权威收敛到 v2 机检段,升级路径 = 下一次出场自动写 v2。
- 取舍: **branch 归属**用 `git branch --contains <sha>` 而非「分支存在性」——分支存在但不含该提交才是真正的篡改信号;分支已删除属不可验证(合并后人工删分支是合法流程),降 WARN 不锁死。
- 取舍: **R12 归档指针必须可验证**:一行字能把活跃区归零,比调大阈值更容易消音;指针目标必须真实存在且非空,否则不承认边界。
- 取舍: **同步 isGitRepo 彻底删除**(不是只换调用点):长驻 MCP 进程里任何 execFileSync 都是事件循环冻结,留着就会被下一个人再调用;静态断言覆盖整棵 src/。
- 否决: 用「提交头行 sha 长度=40」判定提交边界(文件名可以是 40 位 hex,仍可伪造);NUL 是文件系统层面不可出现的字节,是唯一稳的边界。
- 状态: 现行

## 2026-11-01 — v1.5.0 路线:只做「裁判加固」,发布线与归档引擎推迟并登记触发条件
- 理由: 8 个独立视角(协议/性能/架构/运维/ROI + 三个重复席位)收敛——真痛只有三类:①子进程与同步阻塞(P3-25/26:perf 实测 full verify 9 个 spawn≈60-75ms、4 次同步 isGitRepo 冻结事件循环≈40ms,而 500 条 LOG 的 4× 读放大仅 +1.8ms → 子进程收敛优先于读放大);②事实行账本失真(P3-31:8 项声明仅 1 项对账,且 R10 在无法定位提交时直接 PASS,是 fail-open 的「装饰绿」);③LOG 无界(P3-32:perf 实测增长率≈220 条/年、500 条约需 2 年,按性能立项不成立,归为协议/可读性边界问题,只设裁判不做归档引擎)。其余为审计凑数(P3-29 全量去重)或超前(发布线、归档引擎)
- 修正(protocol-eng 复核):P3-31 的正确解不是"8 项全对账"——验收结果/耗时/verify 汇总属写时快照,检查时点不可重算,强行对账只能产假绿或死锁。改为按「可复算性」拆段:机检段=文件数/±/range/base/sha/分支;叙述段=其余(仅结构校验,不构成交接证据)
- T021 补强:决策条目必须锚定不可变证据(T017 提交 sha + LOG 原文)与可测阈值,脚本用 git log 反查;数据闸现状如实记录 16→20 条(已自然越过)
- 否决: 现在建 publish workflow(从未发布、无第二个消费者,跑道未建先建机场);完整归档引擎(引擎只设裁判不替人归档,符合「合并由人决定」);全量 harness 去重(无实际分叉事故,且共享夹具=共模假绿);protocol-text 叶子模块(值得做,但应等下一次协议格式变更时作为该变更的载体);worker 线程池/recall 增量索引/微基准框架(违零依赖或引入第二真相源)
- 触发条件: 发布线 = 出现第二个要从 npm 拉 relay 的真实项目,或首次发布排期;归档引擎 = R12 边界 WARN 连续两次;harness 抽取 = 任两套 smoke 真实分叉出 bug;protocol-text = 下一次协议格式变更
- 后续: 发布线与归档引擎两个推迟项均已完成(v1.5.0/v1.6.0/v1.9.0 已发,T001 归档引擎已落地);本条作为当时路线记录保留。
- 状态: 现行

## 2026-11-01 — 用户指令覆盖「检索寻址」数据闸
- 理由: T017 实测 LOG 16 条 < 闸门 20 条、无取回失败记录,按计划应推迟;用户明确要求"按计划全部做完",故推进 T018。闸门结论已在 T017 的 LOG 中如实留档
- 否决: 严格按闸门推迟(会让 v1.4.0 无法一次交付审计)
- 风险与回退: 若后续真实使用数据不支持检索收益,T018 应回退为实验分支而非长期功能;判据是 LOG 条目数、取回调用次数与出场耗时
- 状态: 现行

## 2026-11-01 — 吸收 claude-mem 的机制层(事实底账/检索寻址/有界简报/自愈诊断)
- 理由: 对照项目 claude-mem 的四个机制可移植且不破坏公理——①observation 自动落账→事实行由引擎确定性派生(零 LLM);②三层渐进披露→relay_recall/relay_get 调用时派生、不落盘;③ContextBudget→字段上限构成结构上界+溢出显式告警(不做丢弃状态机);④doctor/repair→relay_doctor 只读七检。直击 SPEC 自述痛点「文档陈述与代码事实脱节」与 T001 的历史不可寻址
- 否决: LLM 压缩当真相源(引幻觉、破零依赖、AI 判断不能当裁判);云同步/账号/订阅/代币(与仓库即唯一总线冲突);Bun+uv+Chroma+sharp 依赖栈;hash 去重机制(LOG 每会话单写,重复率天然低,且静默去重破 fail-closed);viewer(第三呈现面,维护大于价值);「动 tests 必须有负结果」的存在性强检(机检分不清真负结果与表演性负结果,会把唯一诚实通道变成投机,比不检查更糟);简报级联裁剪(在 3.2k/6000 下是死代码且属静默降级)
- 边采条件: 事实落账必须与密钥内容闸同批(否则把路径/密钥形状永久写进 git 历史);双根对账只比文件数且用 --no-renames(行级计数会被 CRLF/重命名污染);检索索引必须调用时派生、禁落 .relay(否则成第二真相源);类型标签只查格式不查存在,允许「负结果: 显式无」;所有输出/预算/脱敏边界必须显式可见,fail-closed 优先于优雅降级
- 后续: doctor 已于 v1.8.0 扩为九检(D8/D9);正文「七检」为当时状态。
- 状态: 现行

## 2026-10-29 — 采用完整任务级 worktree 生命周期(方案 B)
- 理由: controlRoot 独占 TASKS/LOG、认领锁与注册表,executionRoot 负责代码、测试和任务分支提交,避免任务分支内的协议副本漂移;过期清理只针对已登记、非活跃、干净且路径受管的 worktree,保留分支
- 否决: 只加清理器(缺少创建、复用和恢复能力);自动 merge/rebase/push 或删分支(验收不等于合并,整合由人工决定)
- 兼容: 新 init 默认启用;既有项目缺少 worktree.enabled 时默认关闭,可在 manifest 显式开启;claim 可用 worktree:true/false 单次覆盖
- 状态: 现行

## 2026-10-29 — AGENTS.md 是不可绕过的项目规范入口
- 理由: 每个接入项目必须有统一规范入口;CLAUDE.md/GEMINI.md 是可选适配入口,entryFiles:[] 不再豁免 AGENTS.md
- 否决: 允许空入口文件列表(会绕过 R1 与规范投影)
- 状态: 现行

## 2026-09-29 — 接入 relay-mcp 接力协议
- 理由: 交接依赖聊天记录不可靠;改为最小充分状态 + 机检执法
- 否决: 纯口头/聊天交接(不可机检);每会话重写规范(必漂移)
- 状态: 现行

---

<!--
条目格式(新条目追加在标题行之后、既有条目之上;只追加不改历史,
推翻旧决策 = 新增一条,并把旧条的"状态"改为 已废弃(被X取代,YYYY-MM-DD)):

  ## YYYY-MM-DD — <决定>
  - 理由: <为什么选它>
  - 否决: <备选方案与放弃原因>
  - 状态: 现行 | 已废弃(被X取代,YYYY-MM-DD)
-->

## 2026-09-29 — 公开仓库的接力信息脱敏
- 理由: 仓库公开后,LOG/提交消息是项目门面;本机路径与本机专属操作细节对读者是噪声,且泄露环境信息
- 否决: 把 LOG.md 设为 gitignore——失去跨机持久性,也失去"仓库自己跑协议"的公开演示价值
- 状态: 现行(在公开仓库出场时,session_end 摘要与 LOG 条目必须机器无关;本机细节只留在本机)
