# 会话日志(最新在上)

## 2026-12-25 21:44 | model=kimi-code-t097-t100-1225 | task=T100 完成
- 摘要: 基于当前 main 迁移通用 ACP 核心与 Kimi 兼容入口，新增 MiniMax/dsh 工厂、Host 身份与证据校验；五个快照用例先以缺少 acp.mjs 全部红灯，再转为 5/5，Kimi ACP/stdio 46/46、闸门自测 39/39、插件 59/59、宿主与适配器串行 94/94。README 明确 MiniMax/dsh 仅有离线夹具证据。
- 事实(v2): mode=managed | 文件 15 | ± +3075/-2619 | base=fdcd9ef14b5ac2615ef77407daf06258c1982783 | sha=989bab5167962d3faee0947a9aa8acc8b1710a65 | branch=relay/T100 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 1564s
- worktree: branch=relay/T100; sha=989bab5167962d3faee0947a9aa8acc8b1710a65; 已验收,未合并(是否合并由人工决定)
- 负结果: 宿主与适配器两个文件以 node:test 默认文件并行执行时为 93/94，宿主 restart 因同批测试进程变化耗尽共享清点尝试；改用 --test-concurrency=1 后 94/94，未改产品代码。
- 负结果: MiniMax/dsh 未做真实握手或真实派发，只验证离线 JSON-RPC 夹具；实际使用仍需当前安装、账号、模型、围栏和用户授权证据。

## 2026-12-25 21:01 | model=kimi-code-t097-t100-1225 | task=T099 完成
- 摘要: 定位并修复测试设施时序偶发：用真实事务完成事件替代 Windows 慢命令 store 轮询并保留早期响应；用分支 ref 文件事件替代 finalize 1ms Git 轮询；宿主重启严格等待停止；abort PID 文件使用共享有界等待并暴露早期失败；no-git 删除使用有界异步重试。协调器 234 通过 4 跳过、闸门 39/39。
- 事实(v2): mode=managed | 文件 5 | ± +149/-78 | base=a5dc7a839015fcb6771ecc1aca35592e83bb7c22 | sha=7429e4eac3787d24b8ac8440810469f16bb6ebc8 | branch=relay/T099 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 1537s
- worktree: branch=relay/T099; sha=7429e4eac3787d24b8ac8440810469f16bb6ebc8; 已验收,未合并(是否合并由人工决定)
- 负结果: 基线 finalize 恢复用例耗时 35.2 秒，文件事件改造后连续 3 次约 2.7–2.9 秒；宿主 restart 连续 2 次通过。
- 负结果: abort 探针 10 次压测中多次超过旧 1 秒等待上限但均通过；worktree 227/227 连续两轮通过。
- 负结果: Windows 实机证据须在合并后由 CI 重复运行确认，本机未声称覆盖。

## 2026-12-25 20:12 | model=kimi-code-t097-t100-1225 | task=T098 完成
- 摘要: 收口 N-2～N-5：Linux Z/X 与空 cmdline 归一退出，新增 20 秒心跳常量兼容别名和准确诊断，信号死亡报告 signal，进程捕获在 kill 后无 close 时有界结算且避免重复 kill。聚焦用例全绿，宿主 23/23、闸门 39/39，双根 ERROR 0。
- 事实(v2): mode=managed | 文件 4 | ± +242/-12 | base=bb68111ec6de8dea6d38c476e0599149035dea1e | sha=39368a45404bce9c17b564a70116796fb109edfb | branch=relay/T098 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 1644s
- worktree: branch=relay/T098; sha=39368a45404bce9c17b564a70116796fb109edfb; 已验收,未合并(是否合并由人工决定)
- 负结果: 完整协调器一次在既有 writer_inventory_abort_kills_and_reaps_process_probe 假 ps PID 文件 1 秒等待处超时，233 通过 4 跳过 1 失败；精确单跑随即通过。该等待发生在 abort 前，根因纳入 T099。

## 2026-12-25 19:20 | model=kimi-code-t097-t100-1225 | task=T097 完成
- 摘要: 收口写入者清点重试：保留逐次失败诊断，100/200ms 有界退避计入原 4 秒预算；三次启动覆盖共享 6 次清点上限；补 raw argv 持续变化拒绝与诊断回归。协调器 234 例 230 通过 4 跳过，闸门自测 39/39，双根 ERROR 0。
- 事实(v2): mode=managed | 文件 5 | ± +302/-4 | base=5035866a66363c9e3b6ae1e1828bfff1711938ea | sha=5e4c0794d440f2f3a0f80177ded4bb5c160ab481 | branch=relay/T097 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 1681s
- worktree: branch=relay/T097; sha=5e4c0794d440f2f3a0f80177ded4bb5c160ab481; 已验收,未合并(是否合并由人工决定)
- 负结果: 两次独立完整 npm test 分别在未改动的 smoke-worktrees 临时 .git 删除 ENOTEMPTY、writer_inventory_abort_kills_and_reaps_process_probe 假 ps PID 文件等待超时处失败；精确单跑分别 227/227 和 1/1 通过，根因纳入 T099。
- 负结果: raw argv 持续变化用例在隔离基线 5035866 因缺 inventoryFailures 红灯，在实现树通过；未修改 raw argv 守卫。

## 2026-12-25 16:52 | model=kimi-code-closeout-1225 | task=无
- 摘要: PR #15/#17/#16 已全部合并，merge commits 依次为 4ec1ec8、75bfb5d、dd6f272；三份正文已更新。T096 由引擎完成出场，T088 按用户批准以真实 merge commit 和分别通过的验收做历史校正。登记 T097–T100 覆盖剩余 minor、时序偶发与 ACP 快照迁移。
- 事实(v2): mode=single | 文件 1 | ± +9/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 10·WARN 2·ERROR 0 | 耗时: 1431s
- 负结果: T088 同场串联验收未伪称全绿：完整协作闸门通过，独立完整 npm test 25 分 52 秒通过；同场继续跑 npm test 时两次出现宿主 daemon restart 时序失败，归入 T099。
- 负结果: Windows G-14 与 macOS 容量取消只重跑对应作业，未修改无关代码；G-14 根因仍由 T099 跟踪。
- 负结果: T088 旧工作树未提交的 ACP 重构没有并入 PR #15，已保存在本地快照分支并登记 T100。

## 2026-12-25 14:58 | model=kimi-code-closeout-1225 | task=T096 完成
- 摘要: G-15 已修复并随 PR #15 合并，最终代码 d7fe85e；协调器 230 例、宿主 23/23、指定 npm exec 验收 3/3、完整 npm test 与 main CI 15/15 均通过。本次完成 T096 控制面结算。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 9·WARN 3·ERROR 0 | 耗时: 1619s

## 2026-12-24 18:50 | model=opencode-pr151617-relay-1224 | task=维护
- 摘要: 维护出场,接力记录:三个 PR 的修复已全部推送、CI 全绿(#15 c769708 15/15、#17 6a28928 15/15、#16 3657983 6/6),未合并;新发现 G-15 未修:#15 的写入者清点在 macOS 上有 34 个子进程、约 1 秒的窗口,期间任一 node 进程出现或退出就整体拒绝(retryable:false),本机完整 npm test 失败、单跑宿主用例 5 次失败 4 次;主仓库和 T088 工作树未被写入。机制、证据、打算的修法见 .relay/audits/2026-12-23-pr15-16-17-round2-atomic-audit/REPORT.md §10.8。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 10·WARN 2·ERROR 0 | 耗时: 144s
- 负结果: G-15:不要把「单个宿主用例在 npm 包装下通过一次」当成 npm test 通过。#15 的写入者清点(discoverLegacyWriterInventory)在 macOS 上一轮起 34 个子进程、约 1 秒,期间全机任何一个 node 进程出现或退出就以 writer_coverage_unknown(retryable:false)放弃;每次托管 CLI 调用清点两遍。
- 负结果: 修 G-15 不能直接在 assertLegacyWriterCoverage 外面套一层重试就完事:scripts/smoke-collab-coordinator.mjs 有 12 处测试用 onInventoryBarrier 制造一次变动,并经 startCoordinator 期望 writer_coverage_unknown;重试会让第二次尝试成功。要先定重试放在哪一层,或者有意识地改这些期望。
- 负结果: 不要用 node scripts/collab-gate-cases.mjs --write 来加用例:它会跑完整套件(约 21 分钟)并不断拉起 node 进程,旁边的清点会因进程表变动而失败;手工在 scripts/fixtures/collab/collab-gate-cases-v1.json 里加 ID 即可,Windows 上跳过的用例还要列进 posix-only-coordinator-fixtures 的 positiveCases。
- 负结果: 机器被别的会话压到高负载(负载 26–166)时不要跑完整 npm test 或时序对照:finalize 和协调器套件会超时,三次结果全废。G-02 的负载对照因此没有留下原始日志。
- 负结果: Windows CI 上协调器时序用例 8 次失败 3 次(G-14):把受理等待放宽到 10 秒、改回原作者的断开流程都没用;没有 Windows 机器,原因未定位,只加了失败诊断。别再盲改等待时间。
- 负结果: 临时隔离区 /tmp/relay-fix-20261223 还在(主仓库对象库只读借用),里面的 p15-final 有一处未提交的诊断改动。对主仓库的 git 读取用 git --no-optional-locks -c core.fsmonitor=false;不要写 .relay/worktrees/T088,那里有 13 个未提交修改。
- 负结果: 本机 .relay/audits/ 的未跟踪证据会让 check-public-tree(在 npm test 的 smoke-compat 里)失败;已用主仓库本地的 .git/info/exclude 忽略,不改受控 .gitignore。
- 留给下一个: 在独立克隆里 checkout relay/T088 修,不要用主仓库,也不要用 .relay/worktrees/T088(落后且带 13 个未提交修改)。先读 .relay/audits/2026-12-23-pr15-16-17-round2-atomic-audit/REPORT.md §10.8:机制、5 次带诊断的单跑、候选位置(store.mjs 的 assertLegacyWriterCoverage)和冲突点(12 处 onInventoryBarrier 测试)。先写红灯用例再动手;保持「必须有一次完整闭合的证明」,不重试已查明不安全的结论。修完跑协调器套件、宿主套件、机器安静时的完整 npm test,再推送看 CI;验收命令(在 relay/T088 的检出里跑):for i in 1 2 3; do npm exec -- node --test --test-name-pattern='installed host config survives daemon restart' scripts/smoke-collab-host.mjs || exit 1; done

## 2026-12-22 22:51 | model=codex-review-fix-095 | task=T095 完成
- 摘要: 复核进场支持 readOnly，跳过工作树续期和清理。清理时将双提交证据转存至注册表 completed，R10 独立复算。覆盖双根只读及清理后对账。
- 事实(v2): mode=managed | 文件 6 | ± +39/-13 | base=e5bfb965409e9874e4f7c6cb7fdd506d3dc2c72d | sha=079a4e57b49574435751fd2554d005f25badf072 | branch=relay/T095 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 144s
- worktree: branch=relay/T095; sha=079a4e57b49574435751fd2554d005f25badf072; 已验收,未合并(是否合并由人工决定)
- 负结果: 原先读取进场简报会自动回收过期登记，使 R10 失去独立锚点。

## 2026-12-21 16:18 | model=codex-homepage-layout-094 | task=T094 完成
- 摘要: 修复项目首页章节编号与标题重叠：将只适用于双栏 section-header 网格的负 margin-bottom 收窄到 .section-header .section-index，消除对 architecture-head、install-head、safety-intro 单栏编号的样式泄漏；在 smoke-compat 中按 CSS 选择器解析规则，断言基础类无负边距且负边距只允许用于标题网格。Playwright 实测 320/390/768/1024/1440 五个视口，六个章节编号与标题间距均为正且无横向溢出；npm test 全绿、双根 verify 无 ERROR。
- 事实(v2): mode=managed | 文件 2 | ± +21/-1 | base=355871d587630650a76a99bbbc1d4070195b0a9f | sha=b0994fed2a01e2dc0759ea42b838c99984c742df | branch=relay/T094 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 119s
- worktree: branch=relay/T094; sha=b0994fed2a01e2dc0759ea42b838c99984c742df; 已验收,未合并(是否合并由人工决定)
- 负结果: 只适用于某个布局子元素的负边距不能挂到共享基础类上，否则单栏标题会继承并发生重叠。
- 负结果: CSS 回归断言必须按选择器集合判断；直接用正则搜索 .section-index { 会误命中 .section-header .section-index，造成测试假红或漏判。

## 2026-12-21 15:54 | model=codex-original-assets-093 | task=T093 完成
- 摘要: 彻底清除当前树中的第三方生成器内容：删除两份生成源 JSON 与专用说明文件，将 README 两张示意图替换为项目原创手写 SVG（仅系统字体，无脚本、外链、嵌入字体或生成器元数据），更新贡献指南、CHANGELOG、分发说明、文档资产声明与 DECISIONS。移除忽略项和历史任务叙述中的品牌字样，不改事实行、SHA 与完成证据。重写公开树检查，扫描文件名与所有文本文件并接入 npm test 与 CI，负向夹具验证内容回流与非法图表文件名都会失败。
- 事实(v2): mode=managed | 文件 13 | ± +336/-3491 | base=31d493d3a5d1dae5c8fadda95d6c26155bef51a4 | sha=5ef3587cf1f0b61a33e9f1fa17391a48e8c9b8dd | branch=relay/T093 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 132s
- worktree: branch=relay/T093; sha=5ef3587cf1f0b61a33e9f1fa17391a48e8c9b8dd; 已验收,未合并(是否合并由人工决定)
- 负结果: 公开树守卫最初把明文禁用词写进自身导致自检失败，检测标记改为运行时解码后才能扫描整个仓库
- 负结果: 受管 worktree 的 TASKS/LOG 是旧控制面快照，主分支必须严格扫描全部文件，linked worktree 仅对协议日志留品牌扫描例外

## 2026-12-21 15:37 | model=codex-homepage-092 | task=T092 完成
- 摘要: 按 apple-design 规范将 docs/index.html 重构为项目原创的原生单文件主页：新增可拖动接力棒、验收门状态切换、安装方式标签、复制按钮、主题切换和移动导航，支持减少动态效果、减少透明度与高对比模式；移除第三方生成器的播放器、品牌、导出和反馈入口。同步 README、CHANGELOG、贡献指南、分发与第三方声明，收紧公开树检查并暂时保留两张旧 SVG 示意图的第三方许可。已通过公开树、插件、兼容、41 套 npm test、verify，以及 Chrome 桌面/手机/320px/浅深色/减少动态效果与交互验收。
- 事实(v2): mode=managed | 文件 7 | ± +3256/-5650 | base=3702b79e5d70417a068955178cb6ecd6b239b1bc | sha=e29f5daac25e82b0db4806035327c2e5ff8ad7c4 | branch=relay/T092 || 验收: 通过 | verify: PASS 15·WARN 0·ERROR 0 | 耗时: 129s
- worktree: branch=relay/T092; sha=e29f5daac25e82b0db4806035327c2e5ff8ad7c4; 已验收,未合并(是否合并由人工决定)
- 负结果: 第三方生成器的 finalize 流程会重新注入推广、导出与反馈 UI，首页不能再走该生成链路
- 负结果: 同一移动端标题字号在 320px 会把第二行挤成两行，需在 380px 以下单独收紧字号

## 2026-12-21 15:15 | model=codex-pages-091 | task=T091 完成
- 摘要: 启用 GitHub Pages，从 main 的 docs 目录部署，设置仓库 About 网址和中英文 README 入口，增加首页链接检查。线上 HTTPS 返回 200，页面与 docs/index.html 逐字节一致。
- 事实(v2): mode=managed | 文件 2 | ± +4/-3 | base=6f12c54670b8a27d1befee963fc17ceea27816ed | sha=7366916b32a5ca14fba23abcff556c58b8934b0a | branch=relay/T091 || 验收: 通过 | verify: PASS 15·WARN 0·ERROR 0 | 耗时: 144s
- worktree: branch=relay/T091; sha=7366916b32a5ca14fba23abcff556c58b8934b0a; 已验收,未合并(是否合并由人工决定)
- 负结果: 首次构建期间访问返回 404，构建完成后复测通过。

## 2026-12-21 15:01 | model=codex-public-readme-090 | task=T090 完成
- 摘要: 重构中英文 README，将进阶配置迁至 docs/operations.md，实测临时项目试用流程。清理 3 份审计文档的本机路径，加入公开文件 CI 检查与投稿提醒。T088 草稿分支另推仅涉及路径的文档提交，保持独立。
- 事实(v2): mode=managed | 文件 15 | ± +410/-372 | base=f147a336d33a20224f3a5c1f496c14f74de81a56 | sha=82d8909255519cd061f47d3721a4d31ae8e82ba7 | branch=relay/T090 || 验收: 通过 | verify: PASS 15·WARN 0·ERROR 0 | 耗时: 137s
- worktree: branch=relay/T090; sha=82d8909255519cd061f47d3721a4d31ae8e82ba7; 已验收,未合并(是否合并由人工决定)
- 负结果: 公开历史扫描命中 15 处测试样例，核对后在主线改用运行时构造，保留检测断言。候选快照扫描无命中，历史与既有标签未改写。

## 2026-12-21 14:38 | model=codex-diagrams-t089 | task=T089 完成
- 摘要: 基于主线 15 个工具，绘制源码可查的技术路线和业务交接图，更新 GitHub README 与 docs/index.html。迁移项目、插件和两个 Skill 至 Apache-2.0，保留历史 MIT、NOTICE 与当时导入的第三方材料声明，补充分发与贡献说明。实测桌面及手机布局、交互图和离线加载，实际打包核对许可文件。T088 独立开发，未合并、推送或发布。
- 事实(v2): mode=managed | 文件 21 | ± +9505/-40 | base=15ca500271939278486a3e5b138fb002c674cfaa | sha=1047d155f7952fc63f72af42499df6c7cda27def | branch=relay/T089 || 验收: 通过 | verify: PASS 16·WARN 0·ERROR 0 | 耗时: 132s
- worktree: branch=relay/T089; sha=1047d155f7952fc63f72af42499df6c7cda27def; 已验收,未合并(是否合并由人工决定)
- 负结果: npm pack 会自动收录许可目录下名为 README.md 的文档。分发说明改用 distribution.md 后，包中 docs 仅保留 NOTICE 与原 MIT 全文。
- 负结果: GitHub 仓库文件视图展示 HTML 源码。README 已内嵌静态图，项目页可本地打开，未启用线上 Pages。

## 2026-12-02 11:40 | model=claude-fable-release-v2.1.3 | task=维护
- 摘要: 维护出场:CI 回退到 GitHub 托管 runner 已生效并验证。处置:gh variable delete CI_RUNNER -R KentQi/relay-mcp(工作流文件未改,runs-on 表达式原样保留),随后 gh run rerun --failed 46798386067——重跑会重新求值 runs-on,于是该 job 派发到 GitHub 托管 runner(Image: ubuntu-26.04,Version: 20261122.9.1),attempt 3 三个 job(test 22/24/26)全绿,main 恢复绿。决定与依据已写入 DECISIONS.md(2026-12-02 条目)。v2.1.3 发布本身不受影响:tag v2.1.3 → 941ece1(CI 全绿提交),GitHub Release 已为 Latest。
- 事实(v2): mode=single | 文件 1 | ± +10/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 12·WARN 0·ERROR 0 | 耗时: 102s
- 负结果: 删掉 CI_RUNNER 变量后重跑同一个 run 就能换到托管 runner:重跑会重新求值 runs-on 表达式,不必改文件、不必推新提交——这是验证回退路径最省事的手法。
- 负结果: 托管 runner 上 checkout 不再复现 TLS 断连(attempt 3 全绿);自托管 runner 那台机器的出网链路问题并未修复,切回 ci-local 前需要单独诊断,别把这次回退当成问题已解决。

## 2026-12-02 10:52 | model=claude-fable-release-v2.1.3 | task=维护
- 摘要: 维护出场:v2.1.3 已发布。T076 完成提交 941ece1 已推 origin/main;CI run 46794996623 第 1 次尝试中 test(22)/test(24) 死在 actions/checkout 的拉仓库阶段(GnuTLS recv error -110 / SSL connection timeout / curl 16 HTTP2 framing error,零测试输出),判定为自托管 runner 到 github.com 的网络抖动而非代码缺陷,gh run rerun --failed 后 attempt 2 三个 job 全绿(Node 22/24/26)。tag v2.1.3 打在 941ece1(= CI 绿提交),GitHub Release「v2.1.3 — 历史校正证据机制与 CI runner 开关」已发布(非草稿、非预发布,publishedAt 2026-12-02T02:50:22Z,无附件)。发布后复核:远端 tag 剥离后指向 941ece1,sh ./verify 在该提交 PASS 10/WARN 0/ERROR 0。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 12·WARN 0·ERROR 0 | 耗时: 98s
- 负结果: CI 红灯先分辨是代码缺陷还是基础设施抖动:run 46794996623 的两个 job 零测试输出、全部死在 actions/checkout 的 Fetching the repository,重试三次同样报错,是链路问题;处置是 gh run rerun --failed 重跑同一提交,不是在红灯提交上打 tag。
- 负结果: GnuTLS 报错签名说明 ci-local 是 Linux runner;同机(macOS)的 git push 与 git ls-remote 同时正常,说明故障只在 runner 那条网络路径——排查要往 runner 侧走,不要改仓库代码。
- 负结果: 自托管 runner 的 checkout 阶段对 github.com 的稳定性不足,发布前应预留重跑余量;发布规则仍是 tag 必须打在 CI 全绿的提交上。

## 2026-12-02 10:25 | model=claude-fable-release-v2.1.3 | task=T076 完成
- 摘要: T076 完成 v2.1.3 定版与发布前验证：package.json/plugin.json 同步为 2.1.3，CHANGELOG 的 [Unreleased] 定版为 [2.1.3] - 2026-12-02，并补记 7194581 的 CI runner 开关。发布前取证：npm test 32 套 0 失败、relay_verify full PASS 12/WARN 0/ERROR 0、doctor 9 检全 OK、插件校验 0 fatal（plugin.json version=2.1.3）、npm pack dry-run 56 文件 249.3 kB、git diff --check 干净。按用户授权，出场后推送 main，待 Node 22/24/26 CI 全绿再打 tag v2.1.3 并创建 GitHub Release。
- 事实(v2): mode=single | 文件 3 | ± +6/-3 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 12·WARN 0·ERROR 0 | 耗时: 105s
- 负结果: 发布 tag 必须打在 main 三矩阵 CI 全绿后的提交上，不能先打 tag 再等 CI。
- 负结果: npm 分发仍冻结（package.json private:true），v2.1.3 的发布面只有 git clone、Agent Plugins 插件包与 GitHub Release，不发 npm。
- 负结果: CI 的 runs-on 现由仓库变量 CI_RUNNER 决定：变量设为 ci-local 时 CI 跑本机自托管 runner（不再消耗 GitHub 托管分钟），但校验矩阵仍是 Node 22/24/26，验证强度不变。

## 2026-11-29 14:25 | model=claude-fable-push-t075 | task=维护
- 摘要: 维护出场:T075(清零 T055–T057 历史证据 WARN)已按用户指示推送 origin/main(9dcd6be,bc5da61..9dcd6be);CI run 46233084529 在 Node 22/24/26 三矩阵全绿(relay verify + smoke tests 均过);本地 main 与 origin/main 同步,工作区干净。推送前重新取证:npm test 32 套 0 失败、relay_verify full PASS 12/WARN 0/ERROR 0、doctor D8 OK 0 WARN。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 12·WARN 0·ERROR 0 | 耗时: 97s
- 留给下一个: T075 的变更仍在 CHANGELOG 的 [Unreleased] 段,未打 tag、未发 Release;下次发布按 v2.1.3 定版即可。当前跑着的 MCP server 进程仍持有旧引擎代码(本次校验走 CLI),客户端重启后加载新引擎。

## 2026-11-29 12:55 | model=hungerg-history-correction | task=T075 完成
- 摘要: T075 完成:清零 T055-T057 历史证据 WARN。新增可机检的第三类证据「历史校正」——归档 LOG-* 里的 task=T### 历史校正 条目(model 带 (历史校正) 后缀、正文恰有一条「- 校正批准: decision=T### | evidence=<40位hex> | source=<文本>」),由 DECISIONS 里状态「现行」、标题以 (T###) 结尾的批准条目背书;R9/D8 只认形状合法且锚点一致的校正,非法/未批准/重复/指向不存在或已废弃的决定一律 ERROR。移除 R9 的 T055-T057 硬编码例外(删除或写错校正不再回落成不阻断的 WARN)。写入归档三条校正记录与 DECISIONS T075 批准锚点;新增 scripts/smoke-history-correction.mjs(21 断言)接入 npm test(32 套)。验证:npm test 32 套全绿,relay_verify full PASS 12 / WARN 0 / ERROR 0,doctor D8 OK 且 0 WARN,git diff --check 干净。
- 事实(v2): mode=single | 文件 14 | ± +170/-29 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 12·WARN 0·ERROR 0 | 耗时: 97s
- 负结果: 机器只能校验批准锚点与证据形状,不能证明人工批准本身;证据 commit 的存在性由校正任务自带的验收脚本核对,引擎不额外起 git 子进程(守 R-perf 预算)。
- 负结果: 校正只写 docs/archive/LOG-*.md:写进 live LOG 会成为 R10 的最新完成目标并逼出假事实行(与 T006/T007 留下的负结果同型)。
- 负结果: R9 的 T055-T057 硬编码例外是 fail-open:只要那行 DECISIONS 标题还在,回填被删或写错也只报不阻断的 WARN;必须靠机制而不是靠豁免来兜底。

## 2026-11-29 00:31 | model=hungerg-release-v2.1.2 | task=T074 完成
- 摘要: T074 完成 v2.1.2 定版与发布前验证：package.json/plugin.json/CHANGELOG 同步为 2.1.2，31 套测试、全量 R 系列、插件校验和打包 dry-run 均通过。按用户授权，出场后推送 main，待 Node 22/24/26 CI 全绿再创建 v2.1.2 tag 与 GitHub Release。
- 事实(v2): mode=single | 文件 3 | ± +3/-3 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 11·WARN 1·ERROR 0 | 耗时: 96s
- 负结果: T055–T057 的 R9 WARN 是 DECISIONS 已批准的历史缺口，不回填或伪造完成证据。
- 负结果: 发布 tag 必须打在 main 三矩阵 CI 全绿后的提交上，不能先打 tag 再等 CI。

## 2026-11-28 02:05 | model=codex-audit-followup-final | task=维护
- 摘要: T073 最终续作已合并：PR #12 终稿代码 dfe39d1，GitHub merge commit 738240c，Node 22/24/26 两事件矩阵 6 个 CI job 全绿；本地在合并后的 main 上 npm test 31 套全绿（0 失败），双根 verify 为 controlRoot PASS 9/WARN 1/ERROR 0、executionRoot PASS 4/WARN 0/ERROR 0，插件校验 0 fatal，npm pack dry-run 56 文件，git diff --check 通过。MAX 审计确认项已全部落地并有行为回归；T055–T057 仍按 DECISIONS 有意保留 R9 WARN。T073 既有完成证据不改写，本次以维护出场记录后续修复、PR 合并与最终验证。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 10·WARN 1·ERROR 0 | 耗时: 113s
- 负结果: 不要用 done_task=T073 重跑完成出场：T073 已是 [x]，registry 仍保存 ecad5e4/b95ecf0 的旧成对证据；最终续作应走无 done_task 维护出场。
- 负结果: T055–T057 是经批准保留的历史 R9 缺口，不得回填或伪造完成证据。
- 负结果: 便携 Node 自更新仍保留已写入 CONTRACT 的最终内容 CAS rename 与锁释放 unlink 两个不可完全原子化窗口，不应在本任务中扩展架构重写。

## 2026-11-27 17:12 | model=codex-audit-followup | task=T073 完成
- 摘要: 复核 PR #12 基线 4203d78，Node 22/24/26 共 6 个 CI job 成功。补齐 R9/R10 完成证据、半写与重复出场恢复、同日归档保全、不可读配置、验收输出与时限、原始文件名守卫、并发接力和启动器冷却。认领锁与出场恢复冒烟已接入 npm test。审计逐项结果见任务分支 docs/04-test/13-audit-deep-scan-v2.1.md 第 12 节。任务分支 relay/T073 待人工复核。
- 事实(v2): mode=managed | 文件 67 | ± +4200/-1902 | base=0d8764b11b886c748c6b04544d0c97d95d8d4cd9 | sha=ecad5e455b8f9e1e21ed961388f4ff4d34b5eced | branch=relay/T073 || 验收: 通过 | verify: PASS 15·WARN 1·ERROR 0 | 耗时: 111s
- worktree: branch=relay/T073; sha=ecad5e455b8f9e1e21ed961388f4ff4d34b5eced; 已验收,未合并(是否合并由人工决定)
- 负结果: v1 事实行的非 ERROR 结果只证明兼容降级，不能作为分支前移回归。新夹具使用真实受管出场和追加提交，并要求 R10 PASS。

## 2026-11-27 15:46 | model=hungerg-audit-fix | task=T072 完成
- 摘要: T072 推进:推送 T071 的三个 CI 修复(813d148 TDZ、27fc10a 分支名假设、4f5b81a R10 锚点改用 LOG 成对证据行)到 origin/relay/T071;PR #12 已更新。等待三矩阵 CI(22/24/26)结果。
- 事实(v2): mode=single | 文件 1 | ± +7/-1 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 12·WARN 0·ERROR 0 | 耗时: 114s
- 留给下一个: CI 结果见 gh pr checks 12;若仍红用 gh run view --log-failed 定位。审计报告在分支 docs/04-test/13-audit-deep-scan-v2.1.md。

## 2026-11-27 14:15 | model=hungerg-audit-fix | task=T071 完成
- 摘要: T071 全面修复深层审计确认项：R10 独立锚定重写（任务分支 tip + registry.baseSha 祖先，字段对账先于分支归属）、R9 全局化并给本会话收尾任务崩溃恢复豁免、R2 改 readdir+git 并集并用 manifest.runtimeTopLevel 显式声明运行时目录、进程组终止修正（child.detached 恒为 undefined 导致只杀直接子进程）、认领锁 claimLockExpiry 单一真相源与 ttl_minutes 覆盖、CLI schema 校验与 stdout 不截断、recall 纳入无 LOG 待办并合并归档、archive 与 R12 共用合法指针且保留 3 个任务会话、sync/restructure/rescue 符号链接防线与 writeProtocolFile、自更新启动器 fail-closed 与并发锁、退役 scripts/audit 与死代码、pack 纳入启动器、文档口径与版式修正。29/29 套件全绿，verify 双层 PASS 10/WARN 1(历史 T055-T057 已批准缺口)/ERROR 0。
- 事实(v2): mode=managed | 文件 59 | ± +2849/-1157 | base=0d8764b11b886c748c6b04544d0c97d95d8d4cd9 | sha=e3f660d9871b96ff100092fbe86c7c1c9c2a92a0 | branch=relay/T071 || 验收: 通过 | verify: PASS 14·WARN 1·ERROR 0 | 耗时: 100s
- worktree: branch=relay/T071; sha=e3f660d9871b96ff100092fbe86c7c1c9c2a92a0; 已验收,未合并(是否合并由人工决定)
- 留给下一个: PR 待你复核。R9 的历史 T055–T057 WARN 按 DECISIONS 2026-11-26 T061 有意保留，不得回填。manifest.runtimeTopLevel 已在 controlRoot 与本 worktree 声明 .claude/.v2c/.zcode/out。

## 2026-11-27 06:32 | model=hungerg-free | task=T068 完成
- 摘要: T068 发布 v2.1.1。内容:v2.1.0 之后的 T064(LOG 归档 + worktree/分支清理)+T065/T067(自更新启动器 scripts/relay-mcp-autoupdate.mjs 入库、仓库路径自推导、四重守卫[main 分支/非 linked worktree/工作区干净/无独有提交]、rev-list fail-closed、merge SIGTERM 宽限+postMergeCheck+入口健康复核、状态原子写、预算夹取、DECISIONS ff-merge 授权边界、隔离夹具行为断言 18 条)+T066(14 个 harness 注册面切换到仓库内启动器,新增 smoke-harness-paths.mjs 39 断言本机验收)。版本三方同步:package.json/plugin.json 2.1.1,CHANGELOG [2.1.1] - 2026-11-27(由 [Unreleased] 定版)。验证:npm test 27 套 1122 断言全绿,verify 双根 PASS 10·WARN 0·ERROR 0 / PASS 4·WARN 0·ERROR 0。前置确认:当前 HEAD(8c9d550)的三矩阵 CI 45868154259 success(Node 22/24/26)。推送/tag/Release 为用户已授权的外向动作,出场合并后执行。
- 事实(v2): mode=managed | 文件 3 | ± +3/-3 | base=8c9d550f1645a2fac47ee81481bf316f388ff8cc | sha=b5d4551662c3d06eedcf3603ddb553548cbf7136 | branch=relay/T068 || 验收: 通过 | verify: PASS 16·WARN 0·ERROR 0 | 耗时: 63s
- worktree: branch=relay/T068; sha=b5d4551662c3d06eedcf3603ddb553548cbf7136; 已验收,未合并(是否合并由人工决定)
- 负结果: 发布 tag 只能打在三矩阵 CI 全绿的提交上:本机只有 Node 26,44 个提交的跨版本行为差异(如 node --test 的 NODE_TEST_CONTEXT 注入)只有 CI 矩阵能暴露;先 push 看 CI 再 tag,顺序不能反
- 负结果: 版本号三方必须同步:package.json、plugin.json、CHANGELOG 的 [x.y.z] - 日期段,任一漂移都会让 tag 与制品声明脱节
- 负结果: 发布后出现的修复要进 CHANGELOG 新段而不是塞回已发布的 [2.1.0]:本节 [2.1.1] 记 T064–T067(自更新启动器入库/加固/harness 注册面切换)
- 留给下一个: v2.1.1 已发布(待确认推送后 CI)。仓库无待办;新工作需先与人类定义任务。若再修问题,版本号顺延 2.1.2 并在 CHANGELOG 新段记录。

## 2026-11-27 01:28 | model=hungerg-free | task=T066 完成
- 摘要: T066 收尾 harness 注册面切换并补可执行验收。切换本身在上一轮已执行完毕(逐个备份 .relay-bak-20261127-004651 后纯文本替换,JSON 校验合法),本任务补齐审计指出的两个缺口:(1) T065 完成态标题曾声称「已切换全部 harness」,已在 TASKS 收窄为实际交付并加注说明切换顺延至 T066(历史提交不改写);(2) T066 原验收 git push origin main 不可判定——远端已同步时 Everything up-to-date 退出 0,零交付即绿。改为新增 scripts/smoke-harness-paths.mjs(39 断言,本机专用验收,不接入 npm test 以免 CI 因缺 home 配置而红):14 个注册面逐个断言指向 scripts/relay-mcp-autoupdate.mjs、无 ~/.relay-mcp 旧路径残留、12 个 JSON 配置解析合法。实测 39/0。同时澄清 LOG 历史 T065 条目的 PASS 10(手写快检口径)与 PASS 16(出场全量机检口径)差异。出场前 npm test 27 套 1122 断言全绿、verify PASS 10/WARN 0/ERROR 0。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 11·WARN 0·ERROR 0 | 耗时: 66s
- 负结果: 外向动作完成后把「推送+tag」写进 next 会生成已完成的重复任务;已完成的工作应据实关闭而非空跑
- 负结果: 验收行写 git push origin main 不可判定:远端已同步时 Everything up-to-date 退出 0,零交付即绿;交付物是外部配置时验收必须写成可执行检查(本任务改为 test:scripts/smoke-harness-paths.mjs,39 断言钉住 14 个注册面指向仓库内启动器且无旧路径残留、JSON 仍合法)
- 负结果: 任务完成态标题不得声称超出实际交付的内容:T065 曾在切换未做时盖 [x] 声称已切换,下一会话会据此跳过真正的后续任务;事后只能收窄表述并加注,历史提交不改写
- 负结果: 批量替换外部配置文件必须逐个先备份(.relay-bak-时间戳)再替换,JSON 替换后立即校验合法性;纯文本路径替换能保留原格式,JSON.stringify 全量重写会搅动无关字段
- 负结果: 旧路径残留检查要区分活跃配置与备份文件:备份(.relay-bak-*)含旧路径是预期,只证明备份做过
- 留给下一个: T066 已闭环:14 个 harness 注册面全部指向 scripts/relay-mcp-autoupdate.mjs(启动器已随 T067 加固并入库),无旧路径残留,JSON 全部合法,备份在各配置旁(.relay-bak-20261127-004651)。~/.relay-mcp/ 旧启动器已无引用,目录保留。注意事项:LOG 历史 T065 条目摘要的「PASS 10」是手写快检口径,事实行「PASS 16」是出场全量机检口径,以事实行为准。仓库当前无待办,远端已同步;新工作需先与人类定义任务。

## 2026-11-27 01:25 | model=hungerg-free | task=T067 完成
- 摘要: T067 修复自更新启动器 max 级审计的全部 4 major 与可修 minor,并把冒烟重写为隔离夹具行为断言。Major:(1) 分支/worktree 守卫——此前 ff-only 会移动「当前分支」引用,任何落后且无独有提交的任务分支/release 分支/detached HEAD(bisect 现场)都会被静默快进;现在要求 symbolic-ref 必须是 main、git-dir 与 git-common-dir 相同(非 linked worktree)才更新,否则跳过。(2) rev-list 失败曾折算成 0 并 finish(ok) 写 6 小时成功静默;现在「无法判定」一律 fail 并冷却。(3) merge 超时曾 SIGKILL 直杀,残留 index.lock 与半更新工作树后仍启动 MCP;改为 SIGTERM→SIGKILL 并等 close 结算,失败后 postMergeCheck 复核 HEAD ∈ {更新前,origin/main} 且无 index.lock,可疑的树直接拒绝启动 MCP 并给人工恢复命令。(4) TASKS.md T065 完成态夸大(标题声称已切换 14 个 harness,当时实际未做)——标题收窄为实际交付,加注说明切换顺延至 T066 且已于本轮完成。Minor 一并修:git stdout/stderr 分流(porcelain 判定不再被 warning 污染)、状态原子写(临时文件+rename)、预算 NaN/越界夹取([1s,60s])、信号转发后 process.exit 替代自递归重投递(修复 wrapper 永不退出)、merge 后入口存在性+node --check 健康复核(坏上游拒绝启动并给人工恢复命令)、fallback 状态按仓库指纹分目录(worktree 不再共用节流)、stderr 同步写防截断、超时只杀直接 git 子进程的边界写入注释、DECISIONS 补「自动 ff-merge 授权边界」条目(main 自身 vs 任务分支的区分与四重守卫)。冒烟重写为隔离夹具行为断言(18 断言):bare origin+clone+最小 MCP 应答器,覆盖干净落后真快进、本地独有提交不动、预算耗尽不动、非 main 分支不动、无效 REPO exit 2、无参数自推导、合并调用点精确 --ff-only(不再是源码 grep 假绿);probe 超时杀整组并立即结算。另新增 scripts/smoke-harness-paths.mjs(39 断言,本机验收)钉住 14 个注册面指向仓库内启动器,作为 T066 的可执行验收(原「git push origin main」不可判定)。过程中修掉自己三处错误:夹具把启动器提交在 work 侧导致分叉、ff 场景测不到;ESM 套件误用 require;probe 的 scriptPath 需显式参数以测无效 REPO。最终 npm test 27 套 1122 断言全绿(autoupdate 18),verify 双根全绿。
- 事实(v2): mode=managed | 文件 5 | ± +395/-109 | base=73c53671148192b8b6ea492419aacf1ac87f2290 | sha=18d032a7e1353c2ab1c3815560ea63f4332059d1 | branch=relay/T067 || 验收: 通过 | verify: PASS 15·WARN 0·ERROR 0 | 耗时: 64s
- worktree: branch=relay/T067; sha=18d032a7e1353c2ab1c3815560ea63f4332059d1; 已验收,未合并(是否合并由人工决定)
- 负结果: 「无法判定」必须 fail-closed:rev-list 失败/预算耗尽曾把 behind 折算成 0 并 finish(ok),写 6 小时成功静默,更新通道静默失效;对照 fetch 失败路径的正确写法可见这是遗漏
- 负结果: ff-only 会移动『当前分支』的引用:不校验当前分支是否 main,任何落后且无独有提交的分支(任务分支/release 分支/detached HEAD 的 bisect 现场)都会被静默快进,用户检出现场被换掉;linked worktree 的任务分支尤其不能自动指到 origin/main(验收通过 ≠ 已合并)
- 负结果: merge 超时不能直接 SIGKILL:git 被杀无法捕获信号,.git/index.lock 残留+工作树新旧混合,后续 session_end 全部失败;必须 SIGTERM 留宽限、等 close 结算,并在失败后复核 HEAD ∈ {更新前, origin/main} 且无 index.lock,可疑的树拒绝启动 MCP
- 负结果: git 的 stdout/stderr 必须分流域收集:混进一条 warning 就会把干净工作树判成 dirty,启动器从此每 10 分钟重试永不更新;计数解析也可能变 NaN
- 负结果: 状态文件必须原子写(临时文件+rename):截断写被并发/被杀打断会丢全部节流;fallback 状态要以仓库路径指纹分目录,否则多个 worktree 共用一份节流互相干扰
- 负结果: 信号转发后不能 process.kill(process.pid, sig) 重投递:它会再次进入自己注册的 handler,wrapper 永不退出,留下孤儿 node 进程;转发后直接 process.exit(按信号定退出码)
- 负结果: 自更新启动器合并后的树不可信:启动 MCP 前必须复核入口存在性 + node --check;坏上游提交不自动 reset(不自动改写用户仓库),给出人工恢复命令并拒绝启动
- 负结果: 冒烟测自更新必须用隔离夹具(bare origin + clone + 最小 MCP 应答器)做行为断言:源码 grep /ff-only/ 是假绿(注释里就有这个词);且启动器提交必须放在 origin 侧再 clone,留在 work 侧会让 work 分叉、wrapper 正确拒绝合并,ff 场景永远测不到(实测踩过)
- 负结果: probe 超时要杀整组并立即结算:wrapper 以 inherit stdio 拉起 MCP 孙进程,只杀 wrapper 时孙进程持有管道,close 永不触发,套件无限挂起
- 负结果: 预算环境变量必须夹取:RELAY_AUTOUPDATE_BUDGET_MS=NaN 会让 setTimeout 退化 ~1ms,每条 git 被立即杀,自动更新静默失效
- 留给下一个: T067 已闭环(max 审计 4 major + 全部可修 minor)。T066(切抰 14 个 harness 注册面)已在上一轮完成,正在本轮一并出账:其验收已改为可执行的 test:scripts/smoke-harness-paths.mjs(39 断言,本机专用,不接入 npm test)。注意 LOG 历史条目 T065 摘要写「verify 双根 PASS 10/WARN 0」而事实行写 PASS 16:前者是 summary 手写口径,后者是出场全量机检口径,以此为准;下不为例。~/.relay-mcp/ 旧启动器已无任何配置引用,目录保留(含历史备份与回滚脚本)。

## 2026-11-27 00:46 | model=hungerg-free | task=T065 完成
- 摘要: T065 把承担全部 harness 更新通道的自更新启动器纳入 relay-mcp 仓库版本控制。背景:14 个 harness 注册面(Claude Code/Desktop/3p、Codex、DeepSeek desktop+web、Gemini、Kimi/Kimi Code、Mavis、MiniMax x2、VS Code、ZCode)的 relay MCP 条目都指向 ~/.relay-mcp/relay-mcp-autoupdate.mjs——一个手工文件,不在版本控制里,换机无法迁移、改动无法 review,且硬编码仓库路径。改动:(1) 复制为 scripts/relay-mcp-autoupdate.mjs,新增「argv[2] 缺席时按 import.meta.url 自推导仓库路径(scripts/../)」,显式传参向后兼容;(2) 新增 scripts/smoke-autoupdate.mjs 11 断言接入 npm test(第 27 套):启动器在位、含 ff-only 逻辑与预算环境变量、可自推导路径、经包装器 initialize 应答 relay-mcp + 语义化版本、无效 REPO exit 2 且报错明确、无参数自推导可启动;SPEC/README 套数同步 26→27,CHANGELOG 新增 [Unreleased] 段。测试要点:冒烟用 RELAY_AUTOUPDATE_BUDGET_MS=1 强制自检快速失败,保证 npm test 期间不会真的 ff-merge origin/main;并清掉 NODE_TEST_CONTEXT(T063 同款教训)。最终 npm test 27 套 1115 断言全绿(新增 11),verify 双根 PASS 10/WARN 0/ERROR 0。剩余(下一步,非本任务):把 14 处 harness 配置的脚本路径切到仓库内新路径——纯配置变更,须逐个备份后替换并实测。
- 事实(v2): mode=managed | 文件 6 | ± +316/-3 | base=fb21ac6498839e0ed002697b7953a7aa10af91c8 | sha=edd5a08e39a2eb531f1ed8deb9ab93185206bbd5 | branch=relay/T065 || 验收: 通过 | verify: PASS 16·WARN 0·ERROR 0 | 耗时: 107s
- worktree: branch=relay/T065; sha=edd5a08e39a2eb531f1ed8deb9ab93185206bbd5; 已验收,未合并(是否合并由人工决定)
- 负结果: 承担全部 harness 更新通道的启动器必须进版本控制:它在 ~/.relay-mcp/ 里时换机无法迁移、改动无法 review、git log 查不到为什么改
- 负结果: 启动器必须能从 import.meta.url 自推导仓库路径:否则仓库移动或 worktree 场景下,harness 配置里的第二个参数就变成第二处要同步维护的硬编码
- 负结果: ESM 套件里不能用 require:第一版 smoke-autoupdate 在 ESM 中调 require 读取脚本内容,抛 ReferenceError 被 try 吞成空串,第 1 段 4 条断言全假红;用顶层 import 读取才正确
- 负结果: 冒烟测自更新必须用 RELAY_AUTOUPDATE_BUDGET_MS=1 强制快速失败:否则 npm test 期间会真的 ff-merge origin/main,同一进程树里后面的套件可能跑在新版文件上
- 负结果: 外层 node --test 的 NODE_TEST_CONTEXT 必须在冒烟里清掉:T063 的教训在自更新套件同样适用,子进程退出码语义会被污染
- 留给下一个: 启动器已纳入仓库(scripts/relay-mcp-autoupdate.mjs)并已出验收入库。剩余步骤:合并 relay/T065 到 main 后,把 14 个 harness 注册面(~/.claude.json、~/.zcode/cli/config.json、~/.gemini/settings.json、~/.minimax/mcp.json x2、~/.kimi/mcp.json、~/.kimi-code/mcp.json、~/.mavis/mcp.json、~/Library/Application Support/Code/User/mcp.json、Claude/Claude-3p 的 claude_desktop_config.json、~/.codex/config.toml、~/.dsh/profiles/{desktop,web}/plugins/dsh-mcp-relay-mcp/cordis.patch.yml)里 relay 条目的脚本路径从 ~/.relay-mcp/relay-mcp-autoupdate.mjs 改为 <repo>/scripts/relay-mcp-autoupdate.mjs;逐个先备份 .relay-bak-时间戳再改,改完 grep 确认无残留旧路径并实测 MCP initialize 返回 2.1.0。~/.relay-mcp/ 目录保留(含历史备份与回滚脚本),旧启动器文件不再被引用。

## 2026-11-27 00:12 | model=hungerg-free | task=T064 完成
- 摘要: T064 收尾发布后的清理与状态收拢。(1) 核实 T064 验收四项已全部达成:未推送提交 0、tag v2.1.0 指向 HEAD(ae4af52)、GitHub Release 已发布(非 draft)、CI 三矩阵 22/24/26 全 success——该任务本是上一轮 next 字段自动生成的重复登记,据实关闭而非空跑。(2) worktree 清理:11 个任务 worktree 全部删除(先手工移除 T048/T061 里 relay_sync 遗留的 *.relay-bak-* 备份,它们是唯一让 cleanup 判定不干净的 ignored 内容),registry 清空为 worktrees:[],空的 .relay/worktrees/ 目录一并移除。(3) 分支清理:15 个 relay/* 分支逐个确认 ahead=0 后用 git branch -d 安全删除(T031–T034、T048、T050–T054、T058–T063);git worktree list 现只剩主工作树。(4) R12 的 LOG 边界超限(156 行 > 150)用 relay_archive_log 归档 7 条历史条目到 docs/archive/LOG-2026-09-11.md,活跃区降到 96 行/8 条,指针保留且归档只移动不删除。(5) 清理后 verify 全绿 PASS 10/WARN 0/ERROR 0,R10 正确识别「分支已合并删除」并给 PASS 带注记,npm test 26 套 1104 断言通过。仓库现已收拢到 v2.1.0 且无残留分支/worktree。
- 事实(v2): mode=single | 文件 0 | ± +0/-0 | base=- | sha=- | branch=main || 验收: 通过 | verify: PASS 11·WARN 0·ERROR 0 | 耗时: 103s
- 负结果: relay_session_end 的 next 字段会生成新任务行:发布完成后若把「推送+tag+Release」写进 next,下一轮会拿到一个已经做完的重复任务;外向动作完成后应收尾成「无待办」而不是留给下一棒
- 负结果: worktree 清理会保留含 ignored 本地内容的目录:relay_sync 每次重投影入口都会生成 *.relay-bak-* 备份(已在 .gitignore 基线),它们会让 cleanup 判定「不干净」而保留;确认无价值后先手工删备份再重跑 cleanup
- 负结果: git branch -d 是删除已合并分支的安全闸:全部 15 个 relay/* 分支 ahead=0 才批量删除,-d 会在未合并时拒绝而不是强删
- 负结果: R10 能正确识别「分支已合并但已删除」:完成提交仍在当前分支历史时给 PASS 并带注记,不需要保留分支来维持事实对账
- 留给下一个: v2.1.0 已发布(远端 main 同步,三矩阵 CI 全绿,GitHub Release 已建)。worktree 与 relay 分支已全部清理,registry 为空。R12 已通过归档降到 96 行/8 条。仓库当前无待办;下一个会话可直接 relay_session_start 查看状态,若要开新工作先与人类定义任务。

## 2026-11-26 22:55 | model=hungerg-free | task=T060 完成
- 摘要: T060 完成发布前可做的全部代码面工作:CHANGELOG 从 [Unreleased] 定版为 [2.1.0] - 2026-11-26,并把本轮全部实质修复写进 Fixed(T061–T063) 段——重点是三条安全/正确性修复:验收门 NODE_TEST_CONTEXT 绕过(relay 跑在 node --test 里时嵌套 runner 跳过执行并 exit 0,失败/伪装测试文件反而变绿,整道 H-A 防线失效)、提交消息锚点被 80 字上限截断导致 R10 反查失败、以及 done_tasks[] 的三条 fail-open;另含旧接力单 harness 兼容回归、快照密钥扫描文件名旁路、dispatch 状态卡死、report 锁释放顺序。规模段同步为真实数字(smoke 124、rescue 174、sqlite 27、autolaunch 53、budget 37;npm test 26 套 1104 断言)。版本号三方一致(package.json 2.1.0、plugin.json 2.1.0、CHANGELOG [2.1.0] - 2026-11-26)。verify 双根全绿(R3 11 个 md 合规、R11 无密钥),npm test 26 套 1104 断言通过。未执行(需人工授权的外向动作):git push、打 tag v2.1.0、建 GitHub Release、观察 Node 22/24/26 三矩阵 CI。本机只有 Node 26,矩阵验证必须靠 CI。
- 事实(v2): mode=managed | 文件 1 | ± +10/-3 | base=3fa1539eba7f23bfbecda963c9b6cdd95b6e1b75 | sha=af2c779db0e326579b64a7d53d729d8aa1058631 | branch=relay/T060 || 验收: 通过 | verify: PASS 15·WARN 0·ERROR 0 | 耗时: 92s
- worktree: branch=relay/T060; sha=af2c779db0e326579b64a7d53d729d8aa1058631; 已验收,未合并(是否合并由人工决定)
- 负结果: 发布链分两步:CHANGELOG 定版与版本号同步属于代码面(可以走任务分支),推送/tag/GitHub Release 是外向动作,必须单独获授权后执行
- 负结果: CHANGELOG 必须把「验收门 NODE_TEST_CONTEXT 绕过」写进 Fixed 段:它是 2.1.0 里唯一的安全级修复,漏写会让升级方无从判断是否需要立即跟进
- 负结果: 版本号同步要核对三个面:package.json、plugin.json、CHANGELOG 的 [x.y.z] - 日期段;三者不一致会让发布 tag 与制品声明脱节
- 负结果: 发布前不得只依赖本机 Node 26:CI 矩阵 22/24/26 是唯一能证明跨版本行为的证据,node --test 这类行为差异正是版本矩阵该捕获的
- 留给下一个: CHANGELOG 已定版 [2.1.0] - 2026-11-26,package.json/plugin.json 均为 2.1.0。推送后需观察 Node 22/24/26 三矩阵 CI(.github/workflows/ci.yml),三绿后在 GitHub 建 v2.1.0 Release(正文引用 docs/04-test/10、11、12 三份审计报告与本轮 T061–T063 修复)。出隔断确认:本机只有 Node 26,三矩阵必须靠 CI。

<!-- relay:log-archive: docs/archive/LOG-2026-09-11.md -->
