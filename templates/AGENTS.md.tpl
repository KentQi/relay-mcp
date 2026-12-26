<!-- relay:generated v1 -->
# {{PROJECT_NAME}} — 规范入口(canonical)

本文件由 relay-mcp 单源投影生成({{TODAY}});CLAUDE.md 与 GEMINI.md 只是它的指针副本。
规则要改:改 relay 引擎模板后运行 `relay_sync` 重投影;不要只手改其中一份(会漂移,R1 拦)。

## 项目身份
- 项目:{{PROJECT_NAME}}
- 规范的可执行形式:`./verify`(委托 relay 引擎机检 R 系列规则,编号与执法点以 `relay_rules` 为准)

## 开工必读
先读 `./START.md`(三步引导:验状态 → 领任务 → 按协议干)。任务与验收看 `TASKS.md`,意图与验收标准看 `SPEC.md`,既定决策看 `DECISIONS.md`(勿重复论证),上个会话的产出与踩坑看 `LOG.md`。

## 六步会话协议(一句话版)
进场简报(session_start)→ 领任务/定验收(claim,启用 worktree 时返回 controlRoot/executionRoot)→ 小步实现(红灯优先,代码只在 executionRoot 写)→ 自验(verify)→ 出场绿闸(session_end:全绿才双提交——executionRoot 任务分支代码 + controlRoot 仅 TASKS/LOG)→ 留给下一个(LOG 记负结果与下一步)。

- **绿闸验收执行范围**:session_end 只自动执行三类入口——`验收: test:<路径>` 指向 `.js/.mjs/.cjs` 文件(跑 `node --test`)、`验收: test:<命令>` 逐字符命中 `manifest.acceptance.commands` 白名单(经 shell 执行)、项目 `package.json` 的 `scripts.test`(跑 `npm test`)。`.ts/.tsx/.jsx/.mts/.cts` 等其他 JS/TS 后缀只查文件存在、不执行,不构成该测试通过的机器证据。
  `test:` 后既不是可识别的测试文件路径、也未命中白名单 → 出场直接被拒:不写 TASKS/LOG、不提交。不带 `test:` 的自由文本(如 `pytest -q`)本身不执行;若没有其他已执行入口,LOG 事实行记 `验收: 未要求`。
  要让 pytest 等外部命令成为硬门:先把完整命令逐字符登记进 `manifest.acceptance.commands`,再写 `验收: test:<命令>`;不走白名单时须人工跑绿并把实测命令与结果写进 LOG。验收不可执行或跑不绿 → 写负结果、换路或拆任务。

## 任务级 worktree(启用时)
- **双根**:`relay_claim` 返回 controlRoot(协议控制面:TASKS/LOG/认领锁/注册表)与 executionRoot(独立检出:代码/测试/任务分支提交);代码与测试只在 executionRoot 执行。
- **独立依赖**:executionRoot 是独立 checkout,`node_modules`/`.env` 不与主工作树共享;在其中装好依赖再跑 R8/测试。
- **双提交出场**:绿闸通过后先在 executionRoot 提交代码到 `relay/T###`,再在 controlRoot 只提交 `TASKS.md`+`LOG.md`;输出两个 SHA(代码 + 控制面)。控制面提交失败 → 重跑出场补交;成对证据要求两提交 + LOG 记录 branch/sha 齐备。
- **双根绿闸**:controlRoot 全量 R 系列;executionRoot R1/R2/R3/R4/R8(跳过 R7/R9/R10/R11/R12);两侧 ERROR 合并阻断。
- **根错配(严格)**:任务仍有 registry 未完成记录时,从 controlRoot 完成**一律被拒**(无空树例外),须在 executionRoot 出场;注册表缺失/损坏/记录丢失时用 `git worktree list` 反查 `relay/<task>` checkout 与受管缓存路径,命中同样拒绝;未登记 linked worktree 完成出场 fail-closed。
- **未合并语义**:任务分支验收通过 ≠ 已合并;relay 不自动 merge/rebase/push/删分支。人工流程:`git log <controlRoot>..relay/T###` 复核 → `git merge --no-ff relay/T###` → 需要时 `git branch -d`。
- **清理保护**:`relay_worktree_cleanup` 默认 dry-run;含未跟踪/ignored 本地内容(`.env`、`node_modules`、构建产物)的 worktree 默认保留;只删干净、过期、非活跃、已登记的目录,分支保留。
- **升级/迁移**:旧项目先跑 `relay_sync`(重投影入口 + 幂等补 .gitignore 运行时基线 + AGENTS 迁移指引);仅生成日期跨日变化不改写入口、不新增备份;`START.md` 由项目手工维护,与模板有差异时输出人工合并提示且不自动改写。`relay_onboard` 保留既有 manifest 配置;无标记 AGENTS.md 用 onboard 接管或手工加标记后 sync。
- **配置面**:`manifest.worktree.enabled` 只认 JSON 布尔 `true`;`cacheDir` 只允许 controlRoot 内相对路径;未知/拼错字段静默忽略(不报错,改完建议跑一次 claim/cleanup 验证)。
- **锁语义**:仓库写锁 `.relay/relay.lock` 约 20s 心跳 + 写前 fencing(长 cleanup/出场不被 120s 误判);任务认领锁 `.relay/claims/T###.lock` **不心跳**,保留 240min TTL 崩溃恢复(agent 崩溃后到期可接管);model 含换行/控制字符会被拒收。
- **能力边界**:暂无 claim 的 abort/release、按任务查询 status、sessionId;恢复靠认领锁 240min TTL 到期接管 / relay_session_end 释放 / relay_worktree_cleanup。并发会话必须用不同 model 标识。一次交付多个任务用 `relay_session_end` 的 `done_tasks: ["T0xx","T0yy"]`(仅单根):每个任务各得独立 LOG 完成条目与 `[x]`;额外任务必须有自己的实执行通过的 `test:` 验收,主任务测试与共享 `npm test` 不代替;只写在摘要正文里 D8/R9 不认。
- **子代理抢救**:被额度上限 / 429 / 悬空杀死的子代理用 `relay_rescue` 抢救——现场 transcript + 未提交改动的 git 快照落本机接力单 `.relay/rescue/`(**永不入库**),另一个模型 `takeover` 接管续跑;`scan` 只读,写操作需 `confirm`。

## 规则速查(R 编号即规则 ID)
| ID | 一句话 |
|---|---|
| R1 | AGENTS.md 必需;其与已配置适配入口均须存在且首行带 relay 生成标记(缺失→relay_sync;已存在无标记→onboard 接管 / `entryFilesTakeover:true` / 手工加标记) |
| R2 | 顶层结构白名单:git 用 `ls-files` 已跟踪+未跟踪并集,非 git 用 `readdir`;均排除 `.git`、`node_modules`、`*.relay-bak-*` 与明确运行时目录 `.v2c/`、`.zcode/`、`out/`;其余越界须显式修 `.relay/manifest.json`(修宪) |
| R3 | docs 默认宽松模式只查 frontmatter 的 title+status;`strictDocs:true` 时同时强制 `NN-类型-主题-vX.Y.md` 命名;docs/templates、docs/archive、docs/README.md 与 docsIgnore 豁免 |
| R4 | AGENTS.md 必查,另查 manifest.entryFiles 其余入口与 START.md;user-rules 保留区豁免;入口/START 不得出现时变词汇 |
| R5 | 动了 src/lib/app 且最近一次提交未同步 TASKS/LOG → WARN(提交原子性);双根下由成对证据兜底:任务分支代码提交+controlRoot 完成提交;最新提交是 merge → skip(不假 PASS) |
| R6 | 代码连动而文档未动 → staleness 提醒 |
| R7 | 会话日志连续 3 条任务会话(task=维护/无 不计入)无「T### 完成」→ 停机,人类仲裁 |
| R8 | 项目配了 format 工具链就跑;没配不硬加 |
| R9 | 全局核对 TASKS `[x]` 与 live LOG 及 `docs/archive/LOG-*.md` 的完成标题;另认「历史校正」证据:`task=T### 历史校正` + DECISIONS 现行批准锚点,校正非法/未批准即 ERROR |
| R10 | 对账范围内最新的完成条目须带「事实(v2)」;managed 用 registry.baseSha 与同一条目唯一的 worktree 成对 SHA 重算文件数及 ±,校验分支归属;single 按修改 LOG 的完成提交及其父代对账文件数;证据缺失或不唯一、v1 旧格式 → WARN,字段不符 → ERROR;叙述段不对账 |
| R11 | 协议面 8 文件与 `docs/archive/*.md`(单层全部 .md)不得含密钥样式;出场写盘前阻断;`relay:secret-ok` 只豁免 R11 检测,写入路径一律拒绝 |
| R12 | LOG 活跃区(归档指针之前的行)>150 行或活跃区内完成条目 >20 → WARN(manifest.logBoundary.strict 升 ERROR);只认第一个有效指针:格式为 docs/archive/LOG-*.md、真实存在且非空、realpath 在仓库内、目录组件非符号链接;失效指针 → WARN;归档动作留人工 |
| R13 | 协议结构:任务行/LOG 标题必须匹配契约正则(任务号唯一;`[~]` 带 model+时间;`[x]` 带完成日期;HTML 注释/缩进行豁免);违规 → WARN(manifest.structure.strict 升 ERROR)——防拼错的行被解析器静默跳过 |

细则与执法点:`relay_rules`;完整规范见 relay-mcp 仓库与全局 CLAUDE-PROJECT-RULES。

<!-- relay:user-rules-start(本区为项目自定义规范:relay_sync 只原样保留本区,模板重投影不会冲掉) -->
<!-- relay:user-rules-end -->

