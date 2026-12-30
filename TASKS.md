# 任务队列

<!--
行格式(解析器只认以下三种任务行,两空格+括号勿动):
  - [ ] T004 任务名                              ← 未认领
  - [~] T003 任务名  (model, YYYY-MM-DD HH:mm)       ← 已认领(relay_claim 标注,锁在 .relay/claims/,TTL 4 小时)
  - [x] T002 任务名  (YYYY-MM-DD)                        ← 已完成(relay_session_end 盖戳;完成提交反查 git log --grep "T### 完成")
任务行下一行可写验收(完成判定,二选一):
  验收: <一条可执行命令>
  验收: test:<失败测试文件路径>   ← 红灯协议:交班者留下失败测试,接班者让它变绿
-->

## 进行中

## 待办

## 已冻结
  冻结任务 T030:发布 npm — 决策冻结,不执行(见 DECISIONS 2026-11-18 Tier 2);原发布面已移除,分发改为 git clone / Agent Plugins / GitHub Release。冻结任务不进入 session_start 派发;解冻需先在 DECISIONS 记录新决定并恢复为 [ ] 任务行。

## 已完成
- [x] T107 修复 PR#19 审计的 P1 与优先 P2 缺口  (2026-12-30)
  验收: npm test
  备注: 依据 docs/04-test/27-audit-pr19-relay-t105-entry-guards-v1.0.md：P1-1 makeHostFixture 失败同时回收 root/home；P1-2 增加 Windows preset 真实入口 CI；P1-3 增加 Node 22.0–22.17 legacy 真实运行覆盖；P1-4 对账 verify 口径；优先 P2 统一脚本侧与产品侧 NODE_OPTIONS 清洗，并让 symlink skip 可审计。
- [x] T106 人工复核并合并 T105  (2026-12-30)
  验收: npm test
  备注: 代码只在 relay/T105，需人工复核合并；远端发布与 npm 发布不在本任务授权内。
- [x] T105 统一主模块入口守卫并修复模板 preset 启动入口  (2026-12-29)
  验收: npm test
  备注: 依据 .relay/audits/2026-12-26-t103-t104-atomic-audit/REPORT.md §5：用统一主模块 helper（raw 与 realpath 双比较并加 try/catch）修复 F1 preserve-symlinks-main 与 F2 import ENOENT；同批修复四处 F3 同类残留和 templates/presets/node/src/index.js 的 F4 特殊路径、symlink 与 Windows 启动失效，先补红灯行为测试。顺带收 F5 测试清理与 F6 CHANGELOG 措辞。不得运行 collab-gate-cases.mjs --write；用例清单有变化须手工同步并核能力豁免。远端 v3.0.1 发布另行授权：T104 合并并 push main、CI 全绿后，仍须人类明确授权才创建 tag 和 GitHub Release；npm 发布冻结不变。
- [x] T104 人工审核并合并 T103，决定是否发布补丁版本  (2026-12-26)
  验收: npm test
- [x] T103 修复符号链接路径下脚本入口判断失效  (2026-12-26)
  验收: npm test
  备注: `validate-plugin.mjs` 与 `collab-gate-cases.mjs` 经符号链接调用时主程序被跳过并静默 exit 0，`official-host-process.mjs` 经符号链接 fork 时不发送 ready。先补真实路径与符号链接路径行为一致的红灯用例，再用 realpath 统一入口比较；不得运行 `collab-gate-cases.mjs --write`。
- [x] T102 定版并发布 v3.0.0，验证用户分发与升级路径  (2026-12-26)
  验收: npm test && ./verify
  备注: 当前 v2.1.3 之后包含 relay_collab、Rescue Card v2、许可迁移与验收行为破坏性变更。同步 package/plugin/CHANGELOG，完整测试与 main CI 全绿后创建 tag 和 GitHub Release；npm 冻结不变。从干净临时克隆验证 MCP 握手、16 工具、初始化/简报和公开 Pages。
  T069/T070 曾用于提示队列为空。发布和 harness 注册的实际记录见 T068/T066。
- [x] T101 收口验收执行与同步投影的既有机制缺口  (2026-12-26)
  验收: test:scripts/smoke.mjs
  备注: 依据 PR #18 复核 I1/I3/M2：done_tasks 额外任务必须有自己的实执行验收；next 白名单命令的红灯核验不得重复执行；relay_sync 对 START.md 模板漂移给出手工合并提示且不自动改写；跨日仅生成日期变化时不重写入口或新增备份。先补红灯行为用例，同步操作手册、契约与 CHANGELOG。
- [x] T100 评审并迁移 T088 遗留 ACP 适配器重构快照  (2026-12-25)
  验收: test:scripts/smoke-collab-kimi-acp.mjs
  备注: 原工作树的 13 个修改和 1 个未跟踪文件已完整保存在本地分支 `local/T088-acp-snapshot-20261225`（快照提交 5fba9a950d02aa4260e1f8d57a3f415d2c47aa75）。先审查拆分通用 ACP 模块的意图与差异，再基于当前 main 重做红灯验证；不得直接从旧基线继续开发。
- [x] T099 定位完整套件与 Windows 协调器的时序偶发  (2026-12-25)
  验收: npm test
  备注: 跟踪 finalize `failed_control_commit_is_recovered_once`、宿主 daemon restart 用例，以及 Windows G-14 `coordinator_persists_accepted_commands_before_disconnect...`。先保存完整失败日志并做事件级定位，不再盲调等待时间；Windows 以真实 CI 证据复核。
- [x] T098 收口协调器与守护进程的四项 minor 边界  (2026-12-25)
  验收: test:scripts/smoke-collab-coordinator.mjs
  备注: 对应 N-2～N-5：Linux 僵尸进程归一、心跳窗口语义、信号死亡文案、abort/timeout 的 kill-settle 兜底。各项补行为回归，不放宽 fail-closed 判定。
- [x] T097 收口写入者清点重试的诊断、退避、工作量与 raw argv 拒绝侧覆盖  (2026-12-25)
  验收: test:scripts/smoke-collab-coordinator.mjs
  备注: 对应 PR #15 审计 M-5～M-9：保留首次失败诊断、定义有界退避与启动级工作量上限、增强重试可观测性，并补 raw argv 持续变化的永久拒绝用例。保持完整闭合证明与永久错误不重试语义。
- [x] T088 实现 relay_collab 跨 harness 协作与三端真实验收  (2026-12-25)
  验收: test:scripts/smoke-collab.mjs
  备注: 按 docs/superpowers/plans/2026-12-10-relay-harness-collaboration.md v1.3 执行；保留旧 15 工具契约，TDD 覆盖协议、协调器、调度、三端 adapter、权限、worktree 结算和兼容；真实 Kimi/Claude 验收不得以离线夹具替代。代码随 PR #15 合并；完成证据为 2026-12-25 历史校正，批准与分别验收记录见 DECISIONS(T088)。
- [x] T096 在 PR #15(relay/T088)修 G-15:写入者清点因进程表变动失败时有界重试,让协调器在开发机上能启动  (2026-12-25)
  验收: test:scripts/smoke-collab-coordinator.mjs
  备注: 在独立克隆里 checkout relay/T088 修,不要用主仓库,也不要用 .relay/worktrees/T088(落后且带 13 个未提交修改)。先读 .relay/audits/2026-12-23-pr15-16-17-round2-atomic-audit/REPORT.md §10.8:机制、5 次带诊断的单跑、候选位置(store.mjs 的 assertLegacyWriterCoverage)和冲突点(12 处 onInventoryBarrier 测试)。先写红灯用例再动手;保持「必须有一次完整闭合的证明」,不重试已查明不安全的结论。修完跑协调器套件、宿主套件、机器安静时的完整 npm test,再推送看 CI;验收命令(在 relay/T088 的检出里跑):for i in 1 2 3; do npm exec -- node --test --test-name-pattern='installed host config survives daemon restart' scripts/smoke-collab-host.mjs || exit 1; done
- [x] T095 提供只读进场简报并保留清理后的 R10 完成证据  (2026-12-22)
  验收: test:scripts/smoke-worktrees.mjs
- [x] T094 修复项目首页章节编号与标题重叠，并补多视口回归检查  (2026-12-21)
  验收: node scripts/smoke-compat.mjs
- [x] T093 清除项目内全部第三方生成器内容，替换为项目原创图表并建立防回流检查  (2026-12-21)
  验收: node scripts/check-public-tree.mjs
- [x] T092 按 Apple Design 重构项目首页，移除生成器推广与第三方反馈入口，保留许可并防止回归  (2026-12-21)
  验收: node scripts/check-public-tree.mjs
- [x] T091 启用 GitHub Pages 项目首页，更新 README 和仓库 About，验证线上交互  (2026-12-21)
  验收: node scripts/smoke-compat.mjs
- [x] T090 重构双语 README，审查公开仓库内容并清理本机信息  (2026-12-21)
  验收: node scripts/smoke-compat.mjs
- [x] T089 绘制技术与业务交接图，更新 GitHub 首页，迁移至 Apache-2.0 并核验分发  (2026-12-21)
  验收: node scripts/smoke-plugin.mjs
- [x] T080 扩展 Source/Receiver 适配器契约并用第八个 harness 验证  (2026-12-03)
  验收: test:scripts/smoke-rescue-profile-contract.mjs
  备注: 对应计划 Task 3；依赖 T079 卡片接口；source 能力/liveness 与 receiver registry/buildInvocation，合成 fixture-echo 零核心改动。
- [x] T081 实现 Capture/Checkpoint、receipt 级证据与工作树归属  (2026-12-03)
  验收: test:scripts/smoke-rescue-checkpoint.mjs
  备注: 对应计划 Task 4；依赖 T079/T080；新增 checkpoint/export action、receipts、dedicated/shared/unknown 归属、SQLite maxAgeMs 与 running/stagnation。
- [x] T082 实现 Receiver 调用、liveness、幂等派发与未知副作用  (2026-12-03)
  验收: test:scripts/smoke-rescue-idempotency.mjs
  备注: 对应计划 Task 5；依赖 T079–T081；receiver invocation、dispatchId、source liveness、重复派发与 unknown 副作用守卫。
- [x] T083 建立跨 harness 中断实验室  (2026-12-03)
  验收: test:scripts/smoke-rescue-cross-harness.mjs
  备注: 对应计划 Task 6；依赖 T077–T082；正常完成、自行恢复、进程被杀、cleanup、同/跨 harness、原代理恢复、副作用一次。
- [x] T084 完成 relay_rescue 公共 API、schema 与旧卡兼容  (2026-12-03)
  验收: npm test
  备注: 对应计划 Task 7；依赖 T077–T083；新 action/参数、旧 state v1/harness/autoLaunch 兼容、MCP 工具数保持 15。
- [x] T085 同步 rescue 文档、能力声明与发布收口  (2026-12-03)
  验收: npm test && ./verify
  备注: 对应计划 Task 8；依赖 T084；README/CONTRACT/SKILL/CHANGELOG/矩阵只声明已实测或文档验证能力。
- [x] T086 全量验证与跨 harness 对抗性复审  (2026-12-03)
  验收: npm test && ./verify
  备注: 对应计划 Task 9；依赖 T085；安全、路径、归属、liveness、native 版本、重复 dispatch、未知副作用、旧卡兼容与性能预算。
- [x] T087 集成 rescue 基础分支并承载后续依赖任务  (2026-12-03)
  验收: npm test
  备注: 控制器集成任务；在独立 worktree 中按顺序承载 T077–T079 的已审查代码并完成审计修复；已按人类决定随 PR #13 合入 main（`6e39dfc`，2026-12-03），作为 T080–T086 线性依赖链的基线。完成证据为历史校正补记(2026-12-16),批准与依据见 DECISIONS(T088)。
- [x] T079 实现 Rescue Card v2 模式与渲染器  (2026-12-02)
  验收: test:scripts/smoke-rescue-card.mjs
  备注: 对应计划 Task 2；新增 src/engines/rescue-card.mjs 与 smoke-rescue-card.mjs，纯函数、schemaVersion 2、hash、脱敏围栏渲染。完成证据为历史校正补记(2026-12-16),批准与依据见 DECISIONS(T088)。
- [x] T078 建立七 harness 能力矩阵校验与首批组合决策  (2026-12-02)
  验收: test:scripts/smoke-rescue-matrix.mjs
  备注: 对应计划 Task 1；校验七个样例产品的版本/入口/五项能力/D-S-U 证据/手动自动标记，记录首批组合与否决项（DECISIONS 2026-12-02 条目）。完成证据为历史校正补记(2026-12-16),批准与依据见 DECISIONS(T088)。
- [x] T077 修复 rescue 基线正确性与可观测性  (2026-12-02)
  验收: test:scripts/smoke-rescue-baseline.mjs
  备注: 对应计划 Task 0；修复 malformed JSONL 误判、损坏卡消失、capture 身份不含工作树、previousId 全局链、worker 永久 busy、终态不可重试、cwd 校验、report 幂等、0600 权限、session_start 简报与可执行验收。完成证据为历史校正补记(2026-12-16),批准与依据见 DECISIONS(T088)。
- [x] T076 把 T075 的历史校正证据机制打进下个版本发布  (2026-12-02)
  验收: npm test
  备注: T075 的变更仍在 CHANGELOG 的 [Unreleased] 段,未打 tag、未发 Release;下次发布按 v2.1.3 定版即可。当前跑着的 MCP server 进程仍持有旧引擎代码(本次校验走 CLI),客户端重启后加载新引擎。
- [x] T075 清零 T055–T057 历史证据 WARN：新增可机检的「历史校正」证据类型  (2026-11-29)
  验收: test:scripts/smoke-history-correction.mjs
  备注: 按用户明确批准与 T046/T061 先例，把 T055–T057 的历史完成证据写成可与引擎完成条目区分的「历史校正」记录（task=T### 历史校正 + 批准锚点），由 R9/D8 机检强制校验：格式非法或未批准即 ERROR，删除校正即 ERROR（不再回落 WARN）。同步契约/模板/技能文档，新增负向测试套件并接入 npm test。不写事实行/worktree 行，不改 T061 原文，不打新 tag/Release。
- [x] T074 发布 v2.1.2（CHANGELOG 定版、三矩阵 CI、tag 与 GitHub Release）  (2026-11-29)
  验收: npm test && ./verify
  备注: 将当前 main 的 [Unreleased] 定版为 2.1.2；package.json/plugin.json 同步；推送 main 后等待 Node 22/24/26 CI 全绿，再打 tag v2.1.2 并创建 GitHub Release。用户已授权发布动作。
- [x] T073 复核 PR #12 的 CI 与深层审计，修复验证仍成立的遗漏  (2026-11-27)
  验收: npm test && ./verify
  备注: 以 PR 当前提交 4203d78 为复核基线。报告在任务分支的 `docs/04-test/13-audit-deep-scan-v2.1.md`。修复期间按影响面验证，出场执行项目绿闸。
- [x] T072 推送 relay/T071 的 CI 修复并更新 PR #12  (2026-11-27)
  验收: npm test && ./verify
  备注: 推送 CI 修复已完成，PR #12 留待人工合并。R9 的历史 T055–T057 WARN 按 DECISIONS 2026-11-26 T061 有意保留，不得回填。manifest.runtimeTopLevel 已在 controlRoot 与本 worktree 声明 .claude/.v2c/.zcode/out。
- [x] T071 全面修复深层审计确认项：核心安全/一致性、自更新、CLI/检索、测试假绿与文档漂移  (2026-11-27)
  验收: npm test && ./verify
  备注: 依据 docs/04-test/13-audit-deep-scan-v2.1.md(工作会话审计快照)。修复 H1–H10 与自更新 HIGH,以及已确认的 CLI/recall/占位任务/归档/测试假绿/文档版式问题;每项补行为回归,保持核心 harness 无关。历史 T055–T057 的 D8 WARN 不回填、不伪造完成证据。交付独立 relay/T071 分支并开 PR,由人类复核合并。
- [x] T068 发布 v2.1.1（版本号/CHANGELOG 定版/tag/GitHub Release）  (2026-11-27)
  验收: npm test && ./verify
  备注: 内容 = v2.1.0 之后的 T064(归档/清理)+T065/T067(自更新启动器入库与审计加固,含验收门环境变量绕过的行为级回归)+T066(harness 注册面切换)。经用户授权执行 tag 与 Release;发布前确认当前 HEAD 的三矩阵 CI 已全绿(45868154259 success)。
  备注: T067 已闭环(max 审计 4 major + 全部可修 minor)。T066(切抰 14 个 harness 注册面)已在上一轮完成,正在本轮一并出账:其验收已改为可执行的 test:scripts/smoke-harness-paths.mjs(39 断言,本机专用,不接入 npm test)。注意 LOG 历史条目 T065 摘要写「verify 双根 PASS 10/WARN 0」而事实行写 PASS 16:前者是 summary 手写口径,后者是出场全量机检口径,以此为准;下不为例。~/.relay-mcp/ 旧启动器已无任何配置引用,目录保留(含历史备份与回滚脚本)。
- [x] T066 切换 14 个 harness 注册面到仓库内启动器路径并推送  (2026-11-27)
  验收: test:scripts/smoke-harness-paths.mjs
  备注: 启动器已纳入仓库(scripts/relay-mcp-autoupdate.mjs)并已出验收入库。剩余步骤:合并 relay/T065 到 main 后,把 14 个 harness 注册面(~/.claude.json、~/.zcode/cli/config.json、~/.gemini/settings.json、~/.minimax/mcp.json x2、~/.kimi/mcp.json、~/.kimi-code/mcp.json、~/.mavis/mcp.json、~/Library/Application Support/Code/User/mcp.json、Claude/Claude-3p 的 claude_desktop_config.json、~/.codex/config.toml、~/.dsh/profiles/{desktop,web}/plugins/dsh-mcp-relay-mcp/cordis.patch.yml)里 relay 条目的脚本路径从 ~/.relay-mcp/relay-mcp-autoupdate.mjs 改为 <repo>/scripts/relay-mcp-autoupdate.mjs;逐个先备份 .relay-bak-时间戳再改,改完 grep 确认无残留旧路径并实测 MCP initialize 返回 2.1.0。~/.relay-mcp/ 目录保留(含历史备份与回滚脚本),旧启动器文件不再被引用。
- [x] T067 修复自更新启动器 max 审计 4 major+minor(分支守卫/rev-list fail-closed/merge 安全终止/流分离等)  (2026-11-27)
  验收: test:scripts/smoke-autoupdate.mjs
  备注: 见审查会话 446b3766 和 DECISIONS 的 T067 条目。major:超时 SIGKILL 可截断 merge 留 index.lock;rev-list 失败折算 0 → 假「已是最新」+6h 静默;ff-merge 不校验当前分支/游离 HEAD/linked worktree;另需 DECISIONS 补自动 ff-merge 的授权边界。minor 一并修:stdout/stderr 混流致脏树误判、状态非原子写、预算 NaN 不校验、信号自递归不退出、merge 后无健康检查、冒烟非隔离且 probe 孙进程可致挂起、ff-only 断言为源码 grep 假绿。
- [x] T065 将自更新启动器纳入仓库(scripts/relay-mcp-autoupdate.mjs)+ 自推导仓库路径 + 第 27 套冒烟  (2026-11-27)
  验收: npm test && ./verify
  备注: 现状:14 个 harness 注册面(Claude Code/Desktop/3p、Codex、DeepSeek desktop+web、Gemini、Kimi/Kimi Code、Mavis、MiniMax x2、VS Code、ZCode)都指向 ~/.relay-mcp/relay-mcp-autoupdate.mjs——该启动器承担全部更新通道却不在版本控制里,换机无法迁移、改动无法 review,且硬编码仓库路径。实际交付:(1) 启动器复制为 scripts/relay-mcp-autoupdate.mjs 并支持 argv[2] 缺席时自推导;(2) 新增 scripts/smoke-autoupdate.mjs 接入 npm test(27 套);SPEC/README 套数同步。注:标题首版误写「并把全部 harness 切换到仓库内路径」——该切换在出场后才执行,已顺延至 T066 并于 2026-11-27 完成(证据见 T066 条目与 scripts/smoke-harness-paths.mjs);当时盖 [x] 属顺序失误,此处收窄表述,历史提交不改写。~/.relay-mcp/ 目录保留不删(含历史备份与回滚脚本)。
- [x] T064 推送 main + 打 tag v2.1.0 + 建 GitHub Release,并等三矩阵 CI 全绿  (2026-11-27)
  验收: git push origin main && git tag -a v2.1.0 -m 'v2.1.0' && git push origin v2.1.0
  备注: CHANGELOG 已定版 [2.1.0] - 2026-11-26,package.json/plugin.json 均为 2.1.0。推送后需观察 Node 22/24/26 三矩阵 CI(.github/workflows/ci.yml),三绿后在 GitHub 建 v2.1.0 Release(正文引用 docs/04-test/10、11、12 三份审计报告与本轮 T061–T063 修复)。出隔断确认:本机只有 Node 26,三矩阵必须靠 CI。
- [x] T060 发布 v2.1.0：三矩阵 CI 验证 + CHANGELOG 定版 + tag + GitHub Release  (2026-11-26)
  验收: npm test && ./verify
  备注: T052–T058 的功能与第二轮审计修复均已合并到 main 并通过本机 26 套测试(1056 断言)。发布前需人工决定:版本号是否维持 2.1.0、CHANGELOG 是否把本轮修复并入同一版本、是否推送并观察 Node 22/24/26 三矩阵 CI(本机只有 Node 26,CI 未覆盖当前 HEAD)。tag/Release 属人工授权动作。排在 T061 之后:带着 D8 的文档/工具矛盾发版不体面。
- [x] T063 收口 T062 复验的三条残留：LOG 摘要被原地手改无 DECISIONS 记录、多任务 ≥7 时提交消息截断末尾任务号、旧 harness 历史值表述不准  (2026-11-26)
  验收: test:scripts/smoke.mjs
  备注: 见 docs/04-test/12-audit-t062-v1.0.md。(1) D1(中) 475d2f8 原地替换了引擎写的 LOG「摘要」行并手写追加 7 条「负结果」,R10 的机检面只到事实行、摘要与负结果无任何机检,故 R1–R13 全绿也发现不了;按 T046 建立的处置口径应二选一——回退原行由引擎重写,或在 DECISIONS 明确记录本次校正与依据,本次两者皆未做 → 补 DECISIONS 条目,并给「引擎写的行不得原地改」补机检(行内摘要或 commit sha)。(2) D2(低-中) DEFAULT_COMMIT_TEMPLATE 上限 80 字,多任务 head 长度 10N+21,N=7 起末尾任务号被截断,实测 T907 起 grep 不到 → 上限按任务数放开或改用独立 ref,并补 ≥7 任务回归断言。(3) D3(轻微) T048 真实持久化过的 state.harness 只有 zcode/claude 两个,'explicit' 仅出现在比较分支、从无赋值点,映射表多留一条无害但注释与 LOG 负结果里的「三种」表述要更正。
- [x] T062 修复 done_tasks[] 三条缺陷：done_task 缺席时的静默无操作、幽灵任务号的假完成条目、额外任务完成提交无法被 R10 反查  (2026-11-26)
  验收: npm test
  备注: 见 docs/04-test/11-audit-t061-donetasks-v1.0.md。(1) done_tasks 非空而 done_task 缺失 → isError 拒收(fail-closed);现状是验收门照跑但 TASKS 不盖戳/LOG 只写 task=无/认领锁不释放,工具仍报「绿闸:通过」——正是 done_tasks[] 要消灭的证据缺口换路径复现。(2) done_tasks 含 TASKS 里不存在的任务号 → isError 拒收;现状会写假条目「task=T### 完成」,而 R9 只查 entries[0](verify.mjs:355)看不见它,R7 反而把它计为一次完成。(3) 提交消息带全部任务号(或 R10 改用不依赖 task 号的定位);现状额外任务条目一旦顶到 LOG 首位,R10 因 git log --grep "T### 完成" 无命中而退化为 WARN「无法定位对应提交」。验收须覆盖:拒收后 TASKS/LOG 逐字节未变且认领锁仍在;git log --grep "T902 完成" 有命中。排在 T060 之前。
  注: 原验收写 test:scripts/smoke.mjs,但该套件测的正是「验收门拒绝伪装/逃逸的测试文件」,在 node --test 下自指干扰,基线即有 2 条 H-A 假红(已用 git stash 在改动前复现)。改用 npm test(内含该套件,117 断言全绿)。
- [x] T061 收尾第二轮审计遗留：autoLaunch 传入 prompt 的密钥脱敏 + D8 证据缺口处置  (2026-11-26)
  验收: test:scripts/smoke-rescue-autolaunch.mjs
  备注: 两件事。(1) Finding #2 的 argv 半句仍成立:autoLaunch 的 {{prompt}} 直接用 transcript 派生原文,未经 redactSecrets;argv 在 ps/进程审计可见,密钥会扩散到比 .relay/rescue 更难清理的地方。修法:替换占位符前对 prompt 过 redactSecrets,并对注入 argv 的变量做长度约束;补「prompt 含密钥时 argv 无原文」断言。(2) D8 报 T055–T057 缺完成条目,根因是 relay_session_end 只收单个 done_task,一次交付多任务无法留下逐任务证据;处置二选一:接受 WARN 并把能力缺口记入 DECISIONS,或给 session_end 增加 done_tasks[] 数组(需同步 CONTRACT/README/模板/机检)。报告见 docs/04-test/10-audit-rescue-fixes-v1.0.md 附录 C。
- [x] T059 复核并发布 relay-mcp 下一版本（包含 T048–T058 的抢救/通用化/SQLite/自动拉起）  (2026-11-26)
  验收: npm test && ./verify
  备注: 所有功能与审计修复已合并 main。发布版本/tag/GitHub Release 属人工授权动作;当前 package.json/plugin.json 为 2.1.0,发布前需人工确认版本策略与 CHANGELOG 定版。
- [x] T051 抢救后自动拉起备用模型接力（不再依赖编排会话手动拉起）  (2026-11-26)
  验收: test:scripts/smoke-rescue-autolaunch.mjs
  备注: T048 只交付「接力单 + 可派发的接力提示词」,由编排会话或人用 harness 原生手段换模型拉起。自动化需先决定:命令执行面(信任边界,参考 acceptance.commands 的逐字符签字)、后台进程生命周期与回收、重试上限、以及与 relay 认领锁/接力锁的衔接。开工前先记 DECISIONS(减法问:能否复用 acceptance 白名单与 harness 原生 Agent 能力)。本条合并了原 T049 登记项(同一件事,勿重复成立)。
- [x] T050 ZCode 完整对话抢救（只读 ~/.zcode/cli/db/db.sqlite 的 message/part 行，默认关闭、manifest.rescue.sources 显式开启）  (2026-11-26)
  验收: test:scripts/smoke-rescue-zcode-db.mjs
  备注: 实测 ZCode 失败子代理只留 metadata.json + 错误文本，持久对话在 SQLite（message/part 两表，data.error 带 code=model_rate_limited/statusCode=429）。读该库需人类授权；实现须只读打开（node:sqlite readOnly）并在不可用时降级。注意 data.error 是嵌套 JSON **字符串**，需二次 JSON.parse（json_extract 单层取不到 code/statusCode，实测 193 条全空）。
- [x] T058 抢救引擎通用化：抽出格式描述符层，核心零 harness 耦合（默认不扫任何目录，来源全显式）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 现状 src/engines/rescue.mjs 有 31 处具体 harness 耦合（ZCode 的目录布局/字段、Claude Code 的 projects 编码/subagents 布局/记录格式解析），这会阻碍通用性。目标：核心只懂「格式描述符」（目录布局、文件命名、字段映射、记录类型），具体 harness 变成声明式描述（内置两个作为等价的参考描述，用户可加自己的）；引擎里不再出现任何 harness 专有名；默认不扫描任何 home 目录，来源一律显式（source 路径或 manifest.rescue.sources）。新增 harness = 加一份描述，不改核心代码。
- [x] T057 审计修复·测试有效性与文档漂移（审计 #15 + Notes）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 与 T054–T056 同一分支完成（0e7a544）。ttl_hours 默认值改为「manifest.worktree.ttlHours,else 24」；relay_recall status " " 约定恢复；CHANGELOG/CONTRACT 的 T049→T051；CONTRACT 配置面补 manifest.rescue；package.json/plugin.json 同步 2.1.0；新增 6e 契约一致性断言。
- [x] T056 审计修复·锁与生命周期（审计 #6 #7 #10 #14）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 与 T054/T055/T057 同一分支完成（0e7a544）。report 改用 takeover 存下的真实 token 释放接力锁；takeover 所有提前 return 与 state 写盘失败都释放接力锁；拒收占位符 model；drop 加持有者守卫 + 符号链接防线。
- [x] T055 审计修复·配置与快照（审计 #4 #8 #9 #13）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 与 T054/T056/T057 同一分支完成（0e7a544）。修 manifest.rescue.* 读取层级（此前恒 undefined → 7 天窗口失效）；快照失败原因落盘并区分「无改动」/「失败」；commit-tree 补身份兜底；快照密钥改 fail-closed + 内容级 scanSecrets；快照根用被救子代理 cwd。另修接续链同毫秒排序缺陷（改用 (createdAt,id) 复合键）。
- [x] T054 审计修复·takeover 直写 TASKS.md 绕过密钥闸与内容 CAS（审计 #5）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 见报告 #5。rescue.mjs:802 用裸 writeFileAtomic 写 TASKS.md,违反 util.mjs:346「TASKS/LOG 只能经由 writeProtocolFile 落盘」。后果:密钥样式串可入 git 历史且此后 relay_claim/session_end 全被 ProtocolSecretError 锁死;读改写之间的人工改动被静默覆盖。改用 writeProtocolFile + expectedHash + fencing。补「密钥串被拒」「并发手改不被覆盖」用例。
- [x] T053 审计修复·中断分类双向错判（审计 #3）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 见报告 #3。(a) 子代理死在「tool_result 已落盘、下一轮 assistant 未开口」时末条是 user 记录,现判为 complete → 不可抢救,正是本工具的核心场景;(b) 只要历史出现过一次 is_error 就判 error → 正常完成的也被列为可抢救。修法:danglingToolUse 改为「末条 assistant 前存在未配对 tool_use」;末条为 user(tool_result) 且无后续 assistant 回应 → interrupted;toolError 只看末尾相邻。夹具补「末条是 user」与「历史报错但正常完成」。
- [x] T052 审计修复·信任边界：state.json 只存锚点 + 围栏转义 + 命令脱敏 + agentId 净化（审计 #1 #2 #11 #12）  (2026-11-26)
  验收: test:scripts/smoke-rescue.mjs
  备注: 见 docs/04-test/09-audit-rescue-t048-v1.0.md 的 #1/#2/#11/#12。(a) 从 state.json 删除 prompt/lastNarrative/classification,一律从已校验 transcript 派生,且 sha256 为空时 fail-closed(现 if(state.sha256 && …) 静默跳过);(b) fence() 转义 payload 里的 ```,防围栏被提前闭合把注入文本推到指令位;(c) commands 与 edits[].path 同样过 redactSecrets(现三处出口裸奔);(d) 写 TASKS 前对 agentId 等外部串做 hasControlChars + 单行化(现仅 model 有检查)。夹具需补:prompt 含 ```、命令含密钥、agentId 含换行。
- [x] T048 子代理抢救与接力：relay_rescue（scan/capture/show/takeover/report/drop，接力单存 .relay/rescue/、git 对象快照工作区、自动发现 ZCode+Claude Code+显式路径、确定性中断分类、接力互斥）  (2026-11-25)
  验收: test:scripts/smoke-rescue.mjs
  备注: 抢救因 Token Plan 额度/429/悬空被杀的子代理现场（transcript + 未提交改动），供另一模型凭接力单接管续跑。ZCode 的完整对话在 SQLite 库内，归 T050。tools/list 预算维持 10 KiB（压缩低频工具描述）。
- [x] T037 发布 v2.0.0（Node>=22 / npm 冻结 / 归档收窄）  (2026-11-18)
  验收: npm test
  备注: 破坏性变更：Node >=22、npm 冻结、归档机检收窄。发布版本/tag/GitHub Release 需人类授权；发布前跑 npm test 与 ./verify。排在 T038–T047 之后：多专家审计已确认 15 条缺陷（其中 3 条会真实阻断协议行为），不应带着它们发 v2.0.0。
- [x] T047 让 T030 冻结态与 DECISIONS 一致  (2026-11-18)
  验收: npm test
  备注: 覆盖审计发现 14：TASKS.md:20 冻结的 T030 仍以 [ ] 留在待办区，relay_session_start 实测仍把它列入「待办(前 3)」当可执行任务，而 DECISIONS 写的是「T030 以冻结关闭」——两个权威互相矛盾。要求：队列与账本一致（移入明确的冻结分区，或补机检禁止把冻结任务当待办派发）。
- [x] T046 事实行手工改写的协议处置  (2026-11-18)
  验收: npm test
  备注: 覆盖审计发现 13：LOG.md:13 引擎派生的 T035 事实行文件数被手工从 7 改成 6，违反协议「事实(v2) 由引擎确定性派生、模型不得手写或改写」，该行此后无法与其它引擎产物区分。要求：决定是回退原行并由引擎重写，还是在 DECISIONS 明确记录本次校正与依据；并为「事实行不得手改」补机检。
- [x] T045 CHANGELOG 归档收窄改为 Breaking 并补存量项目迁移说明  (2026-11-18)
  验收: npm test
  备注: 覆盖审计发现 15：CHANGELOG.md:15 把 R11/D8/R12 的归档收窄记在 Changed 段，但已接入项目的指针判定与密钥面会静默变化。要求：移入 Breaking 段，写明非 LOG 归档不再被扫、旧指针不再被承认，以及无迁移指引时的处置方式。
- [x] T044 分发面文案同步：Node 下界与已删除的 relay bin  (2026-11-18)
  验收: npm test
  备注: 覆盖审计发现 8/9/10/12：src/cli.mjs:16 的 USAGE 主用法仍是 relay bin（已删，照做 command not found）；templates/verify.sh:8 仍让用户「安装 relay-mcp」（npm 已冻结，新接入项目照做必然失败）；README.md:5 的 Node 徽章仍写 ≥18（engines 已 >=22）；docs/04-test/08-handoff-case-study-v1.0.md:86 仍让读者 npm i -g . 后跑已删 bin；docs-design/CONTRACT.md:10/125 仍写 Node >= 18 与 bin relay。要求：统一改为「node src/cli.mjs + git clone 引擎 + RELAY_HOME」，并加一致性断言防止再次漂移。
- [x] T042 恢复 engines 与零依赖等协议不变量的机检  (2026-11-18)
  验收: npm test
  备注: 覆盖审计发现 11：删除 scripts/smoke-pack.mjs 后，engines.node >=22、零运行时依赖、两个入口的 shebang、cli --version 与 package.json 同步、files 白名单边界全部失去机检——engines 被误改回 >=18 或 >=20 不会让任何测试变红，零依赖也违反 SPEC「零运行时依赖」边界约束却无人拦。要求：新增一套协议不变量断言并接入 npm test。
- [x] T043 打包边界收口：恢复 files 白名单或明确不再产出 npm 制品  (2026-11-18)
  验收: npm test
  备注: 覆盖审计发现 7：删除 files 白名单后 npm pack --dry-run 实测 104 文件/371KB，含 .relay/manifest.json、LOG.md、TASKS.md、DECISIONS.md、整个 docs/ 与 docs-design/ 及 25 个冒烟脚本——正是 CONTRACT T020 明令排除的内容（private:true 只挡 publish，挡不住本地打包分发）。要求：恢复白名单，或明确声明不再产出 npm 制品并删除相关断言，避免契约与现实脱节。
- [x] T041 修复 R12 悬空指针夹具命错分支  (2026-11-18)
  验收: test:scripts/smoke-security.mjs
  备注: 覆盖审计发现 4：scripts/smoke-security.mjs:108 的指针写成 docs/archive/missing.md，被新正则 ARCHIVE_REL_RE 挡在「路径不合规」分支，「指针合法但目标缺失或为空」这条 fail-closed 路径自此失去覆盖。要求：夹具改指 docs/archive/LOG-missing.md，并补「目标存在但为空」的用例。
- [x] T040 R11 密钥扫描面收窄的显式化与回归  (2026-11-18)
  验收: test:scripts/smoke-security.mjs
  备注: 覆盖审计发现 3：src/engines/verify.mjs:573 只扫 docs/archive/LOG-*.md，非 LOG 归档里的密钥不再被发现（A/B 复现：同一密钥在 LOG-*.md 报 ERROR、在 notes.md 或 ARCHIVED-*.md 放行），反转了 2026-11-01 审计 P2-2 的保证。要求：先在 DECISIONS 明确「文档旧版归档是否属于密钥扫描面」的取舍，再同步 R11 规则行/README/契约文案与用例；若决定回退全量扫描，同步 R12/D8 口径。
- [x] T039 事实行文件数口径统一：重命名与大小写  (2026-11-18)
  验收: test:scripts/smoke-facts.mjs
  备注: 覆盖审计发现 2 与 6：src/engines/facts.mjs:70 写入侧按 porcelain 计行数而校验侧按 numstat --no-renames（实测 git mv 时 1 行 vs 2 行，差 1 → 做过重命名的任务会被 R10 ERROR 拦死在出场门外）；src/engines/facts.mjs:19 归档谓词区分大小写而 verify/doctor 用 /i（同一仓库在 macOS 与 Linux CI 上结论不同）。要求：写入侧与校验侧同口径；归档谓词的大小写策略统一，并有用例钉住。
- [x] T038 归档指针口径统一：写侧收窄到 LOG-* + D8 修复文案可执行  (2026-11-18)
  验收: test:scripts/smoke-archive-log.mjs
  备注: 覆盖审计发现 1 与 5：src/engines/archive.mjs:17 归档目标仍用宽松正则（已复现：22 条历史被追加进 docs/archive/notes.md，写出的指针立刻被 R12 判「未被承认」，边界失效且 LOG 继续膨胀）；src/engines/doctor.mjs:126 的 D8 修复文案指向 relay_archive_log「会自动维护」，而该工具按旧正则继续写同一非法指针 → 照指引操作不会自愈。要求：归档目标只认 docs/archive/LOG-*.md；旧式非 LOG 指针改为新建 LOG 归档并保留旧文件不动；D8 文案改为真能生效的动作；补「旧式指针」冒烟用例。
- [x] T036 Tier 2 决策：npm 方向 / Node 下界 / 归档约定  (2026-11-18)
  验收: npm test
  备注: 决策已落 DECISIONS(2026-11-18 Tier 2):npm 冻结 / Node >=22 / 归档机检收窄到 docs/archive/LOG-*;代码、文档、模板、冒烟已同步。
- [x] T035 Tier 1：facts.strict 废弃标注 + 死导出清理 + 归档头注  (2026-11-18)
  验收: npm test
  备注: 保留 facts.strict 解析与 KNOWN_NESTED_KEYS 兼容，仅从简报回显与文档移除并记 DECISIONS；recomputeCommitFileCount/lockTiming 删除或标 @internal；归档文件加内容区间头注，不重命名。
- [x] T034 发布 v1.9.0(版本/CHANGELOG/tag/GitHub Release)+ 文档漂移修正  (2026-11-09)
  验收: npm test 25 套全绿 且 ./verify 无 ERROR 且 package.json/plugin.json 版本同步 1.9.0 且 CHANGELOG 定版 [1.9.0] - 2026-11-09 且 tag v1.9.0 指向发布提交并推送 且 GitHub Release v1.9.0 出现;历史 tag v1.7.0/v1.8.0 的缺失 Release 一并补建
  备注: 发布为人工授权动作;完成后 T030 的 npm 发布目标版本更新为 1.9.0
- [x] T033 relay_doctor D8 完成状态证据面纳入 docs/archive(归档后不再对旧 [x] 永久 WARN)  (2026-11-09)
  验收: test:scripts/smoke-doctor-archive.mjs
  备注: 证据:T031 会话 relay_doctor D8 对 T007/T006/T001/T002/T026/T021/T024 等 24 条已归档任务报 WARN,而 docs/archive/LOG-*.md 确有对应完成条目(T001/T026/T024 可抽查);当前 D8 只扫 LOG.md。修复须识别归档指针并扫描 archive 完成条目,同时保持 fail-closed:指针悬空/档案不可验证时不得静默 PASS(同 R12 指针风格);验收覆盖『归档含完成条目→D8 OK;LOG+archive 均无→WARN;悬空指针→WARN 并给修复指令』。
- [x] T032 relay_sync 漂移备份不得被自动提交(入 .gitignore 基线 / 移到 .relay/ 备份区)  (2026-11-09)
  验收: test:scripts/smoke-sync-backup.mjs
  备注: 证据:本会话 relay_sync 在任务树生成 AGENTS.md.relay-bak-<ts> 未跟踪文件;session_end 的 git add -A 会把它(含旧入口内容)卷进任务分支,且 R11 协议面扫描不覆盖该文件。方案二选一:(a) GITIGNORE_BASELINE 加 *.relay-bak-*;(b) 备份改写到 .relay/backups/ 并保留恢复指引。验收覆盖『制造漂移→relay_sync→git status 无备份→git add -A 后备份不在暂存区』,同时确认备份仍可供人工恢复。
- [x] T031 R13 协议结构机检:任务行/LOG 标题契约校验(WARN 起步,strict 升 ERROR)  (2026-11-09)
  验收: test:scripts/smoke-structure.mjs
  备注: 先按减法问登记理由(不扩展 R9 因语义污染,不放 doctor D10 因不在绿闸路径);只查列首协议形状行,剥离 HTML 注释并豁免缩进,避免模板示例误报;WARN 起步,manifest.structure.strict=true 升 ERROR;controlRoot-only,不做续行键白名单;修宪面=CONTRACT 规则表+relay_rules+AGENTS 模板+README R1–R13,并更新 smoke-r12-boundary 的 R1–R12 断言;新增 scripts/smoke-structure.mjs 夹具。
- [x] T029 发布 v1.6.0(GitHub Release + npm 发布)并定版 CHANGELOG  (2026-11-03)
  验收: package.json 与 plugin.json 版本同步 1.6.0;CHANGELOG 定版 1.6.0(2026-11-03);tag v1.6.0 指向发布提交并推送;GitHub Release v1.6.0 出现
  备注: 用户 2026-11-03 授权发布;查 npm registry 后发现 `relay-mcp` 包属他人(derekluo 的 OpenAPI relay),且本机无 npm 账号——npm 发布拆到 T030(GitHub 部分本轮完成)
- [x] T028 Agent Plugins v1.0.0 兼容:根 plugin.json + mcp.json + skills/relay-protocol + 校验冒烟  (2026-11-03)
  验收: node scripts/validate-plugin.mjs 通过 且 npm test 全绿 且 ./verify 无 ERROR
  备注: 修宪 .relay/manifest.json allowedTopLevel 增加 plugin.json/mcp.json/skills(protected,单独提交);plugin version 与 package.json 同步
- [x] T027 发布 v1.5.0 与 GitHub Release(不发布 npm;人类修宪级动作,已获批准)  (2026-11-02)
  验收: package.json 版本为 1.5.0 且 CHANGELOG 已定版;git tag v1.5.0 指向 T027 完成提交并推送;GitHub Releases 出现 v1.5.0 且说明引用 docs/04-test/05 与 07;npm publish 明确不做
  备注: 用户 2026-11-02 决策「不做 npm,只把项目更新到 GitHub」;发布前人工复核 07 报告 §5 已知边界
- [x] T011 第五轮复验审计(约第三方独立视角验证 P0+P1 修复)  (2026-11-02)
  验收: 复验方独立实测:P0 安检(选项注入/目录逃逸/密钥)、并发回归、幂等、维护语义全部复现通过
  备注: 审计范围另含 5 视角报告中的中低危残留(模板占位符注入/symlink/root 校验/manifest 版本路径);修复与复验证据见 docs/04-test/07-audit-round5-v1.5.0.md
- [x] T005 CI 矩阵三绿确认与 README badge 补链  (2026-11-02)
  验收: GitHub Actions node 22/24/26 三个 job 全绿后,把 badge 链接到实际 Actions 页
  备注: 2026-11-02 复核:README 顶部 CI badge 已链接 https://github.com/KentQi/relay-mcp/actions/workflows/ci.yml;CI matrix node 22/24/26 三个 job 全绿(最近 main push run 41401631868:3/3 success);首跑失败日志(git commit fatal 无身份)由 gitIdentityArgs 兜底,现已稳定
- [x] T001 LOG 归档机制:新增 relay_archive_log(默认 dry-run;只从尾部搬、live≥3、边界早于最新完成条目、归档文件只追加;控制面白名单/PROTOCOL_FILES/R11 扫描面同步扩展)  (2026-11-02)
  验收: test:scripts/smoke-archive-log.mjs
  断言: dry-run 不写盘;confirm 后 R12 PASS、指针目标存在、条目守恒、live≥3、幂等 no-op;verify 全绿且 npm test 通过
  备注: 2026-11-02 已人工归档一次(20 条旧条目 → docs/archive/LOG-2026-09-11.md);自动化工具 relay_archive_log 已落地,默认 dry-run + confirm 才写盘
- [x] T002 认领/出场写入竞争治理(仓库锁+fencing 已覆盖并发 relay 进程;补内容 CAS 防非协作写入者 + 确定性并发回归;三轮审计 N7)  (2026-11-02)
  验收: verify 全绿 且 `npm test` 通过 且 新增并发认领回归断言(两模型同时 claim 不同任务,两条认领均不丢失)
- [x] T026 session_start 读放大收敛(PR #8 审计 P1-6 残留):session_start 实测 manifest 读 6 次 / git 7 次,relay_verify 已 1/1/1;把 manifest 配置在 session_start 内单轮只读一次(collectMeta 预加载 + 沿调用链传递),不引入跨调用缓存  (2026-11-02)
  验收: test:scripts/smoke-session-perf.mjs
  备注: 同步 spawn 已在 PR #8 审计修复中清零(整棵 src 静态断言),本任务只处理读/子进程放大;不要为了省读引入模块级缓存(manifest 在会话之间可能被改,跨调用缓存=第二真相源)
- [x] T021 检索寻址(T018)收益复核:数据闸未过(LOG 16 < 20),按实测决定去留  (2026-11-02)
  验收: test:scripts/smoke-t021-decision.mjs
  备注: 完成动作 = 在 DECISIONS.md 追加一条标题含 T018 的决策条目,且必须锚定不可变证据(T017 的提交 sha + 对应 LOG 条目原文)与可测复评阈值(如 LOG ≥ 30 条),断言脚本会用 git log 反查 sha 是否真实存在——只写「保留」两个字不算通过;调用次数与「取回失败」无法机检(recall 零持久化、无遥测),只作为决策理由的人工依据;回退方式 = 移除 relay_recall/relay_get 注册,协议面与事实底账不受影响;数据闸现状如实记录:实测 16 条 → 当前 20 条,已自然越过闸门
- [x] T025 补 package.json 的 repository / bugs 字段(provenance 发布前置)  (2026-11-01)
  验收: test:scripts/smoke-pack.mjs
  断言: package.json 含 repository(指向 github.com/KentQi/relay-mcp)与 bugs(指向 /issues);现有 46 文件/129kB 打包断言不回归
  备注: 原验收脚本已于 2026-11-18 npm 冻结时移除;该任务的历史证据见提交记录。
- [x] T024 LOG 边界规则(P3-32 / T001 最小触发):新增 R12,LOG 活跃区 >150 行或完成条目 >20 → WARN(facts.strict 同款 strict 可升 ERROR);归档动作留人工  (2026-11-01)
  验收: test:scripts/smoke-r12-boundary.mjs
  断言: 151 行 LOG fixture → R12 WARN;120 行 → 全绿;CONTRACT.md 规则表含 `| R12 |` 行且 README 规则清单提及 R12(修宪三处一致:CONTRACT + relay_rules + AGENTS 模板)
  备注: 阈值按现状设定——本仓库当前 117 行 / 20 完成条目,低于阈值,落地即绿,避免"裁判刚立就响"稀释真警报(审计方实测指出原 100 行阈值今天已越过);不做归档引擎;完整归档的触发条件 = R12 WARN 连续两次或完成条目 >20。归档实现时的硬约束(protocol-eng):只从尾部搬、永不触碰头部;边界严格早于最新完成条目(否则 R10 逃逸);live 保留 ≥3 条任务会话(R7 窗口不退化);控制面提交白名单/PROTOCOL_FILES/R11 扫描面必须同步扩展,否则归档文件进不了控制提交=新漂移;归档只能 git move+指针,不压缩不删历史
- [x] T023 事实行 v2 + R10 去 fail-open(P3-31):按「可复算性」拆机检段/叙述段——机检段=文件数、±行数(managed)、range/base、sha、分支(检查时点全部从 git 重算);叙述段=验收结果、耗时、verify 汇总(写时快照,不可重算,仅结构校验、不构成交接证据);verify.mjs:381 的「无可定位提交→PASS」改为 WARN/SKIP,永不 PASS  (2026-11-01)
  验收: test:scripts/smoke-facts.mjs
  断言: 篡改机检段任一字段(文件数/±/mode/branch)→ R10 红;改叙述段 → 不误红;伪造 sha/base → WARN 而非 PASS;CONTRACT 机检段/叙述段字段清单与 v2 一致(修宪三处一致:CONTRACT + relay_rules + AGENTS 模板)
  备注: 拒绝"8 项全对账"(protocol-eng 复核):验收/耗时/verify 汇总是写时快照,检查时点重算不出,强行对账只能产假绿或死锁;R10 当前是装饰绿——"未验证的确信"比空白更危险
- [x] T022 runChecks 单快照 + git 收敛 + 根解析快路径(P3-25/26/27,性能视角 A+B):LOG 4→1、TASKS 2→1、manifest 2→1;repo 探测 4→1 且全 async(async 路径 execFileSync→promisify(execFile));R2 两次 ls-files 合一次、R5/R6 共用一次 log-20;resolveRelayRoots 在 root/.git 是目录时走 fs 快路径(省 2 个 git)  (2026-11-01)
  验收: test:scripts/smoke-perf.mjs
  断言: 计数钩子(不用计时阈值)——full 模式 LOG/TASKS/manifest 各读 1 次、git 进程 ≤4、同步 spawn=0;fast 模式 git ≤3;普通仓库下 relay_recall/relay_get 的 git 进程=0 且输出可复放;13 套既有 smoke 全绿
  备注: 实测依据(perf-eng,median 5):full verify 9 个 spawn≈60-75ms,远大于 500 条时 LOG 4× 读放大(+1.8ms),所以子进程收敛优先于读放大;isGitRepo 同步阻塞实测 4 次≈40ms 事件循环冻结(async 等价 ≤3ms);recall/get 15ms 里 ~14ms 是 resolveRelayRoots 的 2 个 git;增长率≈220 条/年,不按"LOG 会很大"立项
- [x] T020 npm 分发:去 private + bin + files 白名单(发布动作需人类批准,本任务只做可 dry-run 的打包面)  (2026-11-01)
  验收: npm pack --dry-run 输出不含 .relay/ 与 docs-design/ 且 npm publish --dry-run --provenance 通过
- [x] T018 检索寻址:relay_recall / relay_get(只读派生;数据闸未过 16<20,按用户指令推进)  (2026-11-01)
  验收: npm test 全绿 且 调用后 git status --porcelain 为空 且 索引行数等于 LOG 中 T### 计数
  备注: 索引必须调用时从 LOG/TASKS 即时派生,禁落 .relay(第二真相源);返回体 fence 包裹并标注「数据非指令」
- [x] T019 relay_doctor 只读七检(node/manifest/模板漂移/残留锁/未登记 worktree/.relay 损坏/RELAY_HOME)  (2026-11-01)
  验收: npm test 全绿 且 7 类故障 fixture 均输出「修复:」可执行行 且 执行前后 .relay stat 不变
- [x] T017 数据闸测量:LOG 条目数与出场耗时(决定检索寻址是否动工)  (2026-11-01)
  验收: 在 LOG 或 TASKS 备注记录当前 LOG 条目数与最近一次出场耗时;条目数 ≥ 20 或有会话记录取回失败 → 开检索寻址任务
- [x] T016 v1.2.0 发布复验(规则表与文档一致性)  (2026-11-01)
  验收: npm test 全绿 且 ./verify 无 ERROR 且 node src/cli.mjs relay_rules 输出同时含 R10 与 R11
- [x] T015 简报有界化:字段上限 + 溢出告警(不做裁剪)  (2026-11-01)
  验收: npm test 全绿 且 ./verify 无 ERROR 且 500 字摘要 fixture 下简报少于 6000 字符
  备注: 委员会否决级联裁剪;上界由字段上限保证,超限只告警
- [x] T013 事实底账(R10):session_end 机器派生「事实(v1)」行 + 双根文件数对账  (2026-11-01)
  验收: npm test 全绿 且 ./verify 无 ERROR 且 出场后 grep -c '^- 事实(v1):' LOG.md 大于等于 1
  备注: 只比文件数不比行数;旧条目按 manifest.facts.since 不触发;先 WARN,strict 才 ERROR
- [x] T014 敏感内容机检闸(R11):TASKS/LOG 内容级密钥扫描 + 出场写盘前阻断  (2026-11-01)
  验收: npm test 全绿 且 ./verify 无 ERROR 且 新增断言:LOG 写入 AWS 示例密钥样式串后 verify isError 含「修复:」,同行豁免标记放行
  备注: 现有 findSensitiveChanges 是路径级,本任务补内容级;这是 T013 的前置(A 必须绑 I)
- [x] T012 任务级 worktree 生命周期与 AGENTS.md 硬约束  (2026-10-29)
  验收: `npm test`(三套冒烟)全绿 且 `./verify` 无 ERROR;覆盖创建/复用、TTL、安全清理、双根提交与锁所有权
  备注: 新 init 默认启用,既有项目缺省关闭;保留任务分支,完成不等于合并;分支 PR 交人工审核
- [x] T010 P1 一致性加固:TASKS/LOG 写串行化(引入仓库级出场锁)+ 幂等出场 + TTL 接管原子化  (2026-09-29)
  验收: npm test 全绿且新增并发双进程回归断言(两会话并发 session_end 不丢更新)
  备注: 第三方审计 H-C/H-D/H-E 与幂等项;审计报告第五轮待用户约
- [x] T009 第三方审计 P0 安全修复(验收门选项注入/目录逃逸安检 + init/onboard/restructure 密钥安检 + CI 最小权限 + 指南死链)  (2026-09-29)
  验收: npm test 全绿(含新增安检回归断言)且 ./verify 无 ERROR
- [x] T008 发布 v1.0.0 tag 与 Release(重打到含 R7 修复的 HEAD)  (2026-09-29)
  验收: git tag v1.0.0 指向当前 HEAD 并推送;GitHub Releases 出现 v1.0.0;CI 三矩阵全绿
  备注: 此前 tag 打在 R7 误报的提交上,需删除重建
- [x] T007 发布 v1.0.0 tag  (2026-09-29)
  备注: 审计 P0 项;零 fork 窗口内与历史清洗同批完成
- [x] T006 git 历史身份重写  (2026-09-29)
  备注: 零 fork 窗口期内一次性完成;重写后旧 commit sha 全部变化
- [x] T004 CI 真机核验(GitHub Actions 首跑结果确认)  (2026-09-29)
  验收: GitHub 仓库 Actions 页三个矩阵 job 全绿;如红,按日志修复
  备注: 已本地预演两步全绿;badge 待 CI 绿后补进 README
- [x] T003 CI workflow 真机验证(模板仅本地推演,未在 GitHub Actions 实跑)  (2026-09-29)
  验收: 推送 GitHub 后 Actions 双版本矩阵(node 22/24)全绿

<!-- relay:maintenance-next: tag、GitHub Release 与 npm 发布仍需另行授权。 -->
