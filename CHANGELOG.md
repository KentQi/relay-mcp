# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式;
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Fixed（PR#19 审计回归 T107）

- 协作宿主 fixture 在任意初始化失败时同时回收 root 与 home，并新增配置写入失败的真实清理回归。
- Windows CI 现在执行 Node preset 与入口回归，Node 22.0.0 CI 执行真实 legacy 分支；共享 helper、校验器内联副本和 preset 模板按同一组输入核对。要求符号链接覆盖的环境中出现 skip 会明确失败。
- 验收门与协作测试共用测试选项清洗器，`NODE_OPTIONS` 过滤 CI workflow 时不再产生文件级假绿。事实日志的 verify 汇总明确标注单根或双根合计，并记录 SKIP 数。

### Fixed（脚本入口 T105）

- 通过符号链接启动协作脚本和 Node 项目模板时能正确执行主程序。模板支持中文、空格、`#`、`%` 和 Windows 路径。通过标准输入或 `node -e` 导入模块时，位置参数即使指向入口或不存在的文件，也不会触发主程序或路径解析错误。
- 主模块判定优先使用 `import.meta.main`，旧版 Node 回退到原始路径和真实路径比较。使用 `--preserve-symlinks-main` 时，含相对导入的脚本仍需保持依赖的相对位置。独立校验器和 Node 模板可跨目录链接，Node 22.0–22.6 在项目外可使用 `.mjs` 别名。
- 验收子进程清理 `NODE_OPTIONS` 中的测试选项及其参数，同时保留路径内的连续空格和转义字符，避免跳过失败测试。协作测试隔离继承的符号链接选项，宿主启动失败时回收子进程并清理临时目录。

## [3.0.1] - 2026-12-26

### Fixed（符号链接脚本入口 T103）

- `validate-plugin.mjs`、`collab-gate-cases.mjs` 与协作宿主 fixture 经符号链接路径调用时，先解析入口真实路径再判断是否执行主程序。合法插件校验成功后退出 0，无效插件或用法错误不再静默退出 0，宿主 fixture 能正常发送 `ready`。

## [3.0.0] - 2026-12-26

### Fixed（验收执行与同步投影 T101）

- 单根 `done_tasks` 的每个额外任务必须有自己的实执行通过的 `test:` 验收；自由文本、只查存在的 TypeScript 路径或无法启动的命令不再能借主任务测试和共享 `npm test` 盖章。拒绝时不写 TASKS/LOG、不提交并保留认领锁。
- `next.acceptance` 中的白名单命令只核验登记与安检，交接时不再为红灯检查重复执行；下一任务完成时仍须实际运行并通过。
- `relay_sync` 对只有生成日期不同的入口保持字节不变且不新增备份；真实内容漂移仍备份后重投影。
- 现存 `START.md` 与当前渲染模板有差异时，同步报告人工合并小节和模板路径，不自动改写项目文件。本仓 START 已合并现行模板说明。

### Added（只读进场与完成证据 T095）

- `relay_session_start` 新增可选布尔参数 `readOnly`，开启后跳过工作树续期和自动清理。进场查询 Git 状态时禁用可选锁。
- 已完成且双提交记录齐全的工作树清理后，注册表的 `completed` 区保留 R10 对账证据。
- 升级时先暂停同一仓库的写入和清理，更新并重启所有 Relay 服务，再按[运维指南](docs/operations.md)检查只读能力。旧引擎可能静默忽略参数并在写回时丢失完成证据。

### Fixed（只读进场与完成证据 T095）

- 只读简报在检查结果存在 ERROR 时照常给出「> 存在 ERROR」提示行，只省略行动建议；`.relay/manifest.json` 损坏时，只读简报同样报告损坏的配置。
- 已清理的任务被重新打开并再次认领时，移除注册表 `completed` 区里上一次完成的证据行；清理转存时同一任务也只保留最新一行。此前同一任务会在两区各有一行，R10 因「不唯一」拒绝复核，任务再次完成后也无法恢复。
- 清理写回前注册表被并发删除时不再用旧快照重建，与注册表损坏同样报告错误并停止写回。
- `worktree` 冒烟新增回归用例：配置损坏时的只读简报、只读进场不写 `.relay` 下的文件、清理写回前注册表被删除或损坏、重新认领已清理的任务。

### Changed（项目介绍与许可）

- GitHub Pages 项目首页重构为项目自行维护的原生交互页面，提供可拖动接力演示、验收门状态切换、接入命令与本地运行边界。页面不含第三方生成器运行时、模板、推广或反馈入口。
- README 的两张示意图改为项目原创手写 SVG，只使用系统字体。删除第三方生成器源文件、嵌入字体与许可残留，并在公开树检查中阻止同类内容再次进入仓库。
- 本次变更起，项目、插件及两个 Skill 的许可统一为 [Apache-2.0](LICENSE)。已发布的 MIT 版本保留原许可。分发包附带[项目声明](docs/legal/NOTICE)和[原 MIT 全文](docs/legal/LICENSE-MIT)。

### Added（本机多 harness 协作 T088）

- 计划或约束中声明 `review` 或 `reviewer` 角色时，确认、出场和发布均校验当前候选的只读复核报告。否决、阻断项、类型错误的标志和失效报告均不能批准候选。
- 复核判定期望的候选必须是当前已冻结或已确认的候选；复核报告的分发快照另记 `evidenceDigest`，与 `treeSha` 一同参与绑定校验。
- 计划回执在参与方角色形似复核角色（如 `Review`、`code-reviewer`）却不是精确的 `review` / `reviewer` 时，于 `details.reviewRoleWarnings` 提示本 run 不要求独立复核。
- Codex 会话创建及恢复时核对审批设置，恢复时还核对线程和服务方。MCP 工具错误和 JSON-RPC 错误按调用失败处理，显式提案正文中的业务数据保留原义。

- 新增第 16 个工具 `relay_collab`,由 Relay 居中协调本机 harness 的任务规划、派发、任务内对话、结果回传、权限审批、取消恢复和独立 worktree 集成;旧 15 个工具的名称、schema 与代表回执保持兼容。
- 完整活动记录保存在本机 `.relay/collab/<runId>/`,仓库只投影结构化 ID、脱敏摘要、内容哈希和验收证据。固定 15 套离线门禁按清单绑定源码与平台能力,真实 provider 验收入口继续受 P8 单独授权与执行/网络隔离前置约束。
- 补充安装包精确工具集、旧配置和活跃/已结算记录升级验证,以及启用、禁用、降级、卸载指引。活跃 run 下 `relay_sync` 只迁移向后兼容的静态 guard 配置,不改写绑定、claim、writer 代次或入口投影。

### Added（跨 harness 子代理接力 T079–T087）

- **Rescue Card v2**：`capture`/`checkpoint` 在 `.relay/rescue/<id>/card.json` 落固定字段卡片（`source` / `receiver` / `task` / `workspace` / `interruption` / `evidence` / `actions` / `handoff` / `provenance`）；`state.cardSha256` 以文件字节 sha256 锚定卡片，读取与导出都复核。
- **新 action**：`checkpoint`（事前保存：接受 live/complete 来源、不要求中断分类、不写 takeover）与 `export`（从已校验卡片写 `handoff.json`，state 记录导出 hash；原样重跑为幂等复核，被篡改 fail-closed）。
- **takeover 新参数**：`receiver`、`receiverVersion`、`account`、`mode`（`fresh|native`）、`force`、`acceptance`。
- **来源/接手适配器契约**：来源描述符可选 `version` / `entrypoint` / `capabilities` / `probeLiveness`；接手适配器支持 `manifest.rescue.receivers` 声明式 spec（纯 JSON，仅 fresh）与宿主函数注入（native，要求可核验版本锁：`receiverVersion` 必填且匹配 `versions`）。`BUILTIN_RECEIVERS` 为空，核心与注册表不认识任何具体产品。
- **liveness 闸门**：`alive` 默认拒绝 takeover，仅 `force:true` + `confirm:true` 同时具备才放行；`unknown` 绝不当成 dead；元数据为 `running/active` 且探针未证明 dead 时自动派发需显式 `force:true`；元数据 `failed`/429 等终态本身不要求 force。
- **幂等派发**：按 `handoff.idempotencyKey` 派生 `dispatchId`；同一卡片重复 takeover 只启动一个 worker；副作用夹具按 `RELAY_RESCUE_DISPATCH_ID` 拒绝第二次执行。`dispatch.json` 记录 `dispatchId / receiver / receiverVersion / model / accountAlias / mode / idempotencyKey / sourceLiveness`。
- **receipt 级证据与工作树归属**：`evidence.receipts` 保存 callId、工具、状态、transcript 行范围、有界脱敏摘要与 sha256（最多 200 条）；`workspace.attribution` 为 `dedicated|shared|unknown`，无法证明时显式 `unknown`；显式 `source` 记录 `ownership:"explicit"`。
- **能力矩阵与跨 harness 实验室**：矩阵机器校验（四档能力 + D/S/U 证据等级）、合成 A/B/第八 harness 实验室、公共契约与旧卡兼容套件接入 `npm test`（40 套）。

### Changed

- `relay_rescue` 主流程改为落 Card v2；`show`/`takeover` 对 `alive` 或 running+unknown 来源不再推荐直接 takeover。
- `manifest.rescue.profiles` 接受 `version` / `entrypoint` / `capabilities`；新增 `manifest.rescue.receivers` 配置键。
- 内置来源格式仍只有通用 `jsonl-agent` / `json-meta`；具体产品来源一律由 `rescue.sources` + `rescue.profiles` 声明。`profiles[].roots` 不参与扫描，不能绕过 `rescue.sources`；文档同步清除“Claude Code/ZCode 内置适配器”旧表述。

### Breaking

- **`done_tasks` 额外任务必须有独立实执行证据**：v2.1.3 可让只有自由文本、只查存在的 TypeScript 路径或无法启动命令的额外任务随主任务一起完成；v3.0.0 起整次出场硬拒绝，不写 TASKS/LOG、不提交并保留认领锁。每个额外任务需配置自己的 `.js/.mjs/.cjs` 测试或白名单命令。
- **takeover 登记新任务缺少 `acceptance` 改为硬拒绝**：此前只给可见警告并回退到自由文本默认验收；现在必须提供可执行验收（`test:<测试路径>` 或 `manifest.acceptance.commands` 白名单命令）。卡片已关联任务时从 TASKS 继承该任务的验收，不受此变更影响。

### Fixed（接力基线 T080/T082）

- malformed JSONL 分类为 `error` 而不是 `complete`；损坏 `state.json` 在 scan 与进场简报中可见；显式 `source` 在 scan 中也生效。
- SQLite discover 应用 `maxAgeMs`；capture 幂等身份包含工作树内容指纹（同一 transcript 但现场已变化不会返回旧卡）；`previousId` 按 task/agent/parent 作用域链接。
- worker 发布 pid 后死亡可判 stale；`failed|timed_out` 终态允许同 model 显式重试；不存在的 cwd 在 takeover 前拒绝；`{{task}}` 使用本次新登记的 T###。
- `report` 对脱敏/截断后的 summary 做幂等比较；state/卡片写入走 CAS + fencing，敏感文件 `0600`。

### Fixed（T086 对抗性复审）

- **autoLaunch argv 脱敏**：注入 argv 的 prompt 等值改用卡片级脱敏规则（`redactCardSecrets`，含 `sk-or-v1-*` OpenRouter 形态），密钥不再进入 worker argv。
- **未知占位符 fail-closed**：`autoLaunch.command` 中未知的 `{{...}}` 占位符在配置校验期拒绝，不再静默替换为空串。
- **native 版本锁**：native 模式要求可核验的 `receiverVersion`（必填且与 `versions` 精确匹配）；缺失或不匹配即拒绝并建议 fresh。

### Fixed（本机多 harness 协作 T088）

- 写入者清点不再把 `npm` / `npx` 包装进程计为未受保护的 relay 写入者。它们会改写自己的命令行,此前在 macOS 上只要有一个在运行(包括 `npm test` 自己),协调器就以 `writer_coverage_unknown` 拒绝启动;其它看不到命令行的进程仍按可能写入者处理。

### Compatibility

- 旧 `state.json` v1（`state.harness=claude|zcode`、无 `card.json`）仍支持 show/takeover/report；v1 的 `export` 显式失败并提示重新 capture/checkpoint（没有卡片锚点，不伪造可复核导出）。
- 不含新字段的旧 `relay_rescue` 调用行为不变；新增 `relay_collab` 后 MCP 工具总数为 16，旧 15 个名称与 schema 保持兼容。

### Known limitations

- 真实 harness 接手全部**待验证**（验证环境只探测到 Claude Code 2.1.325）；合成实验室通过 ≠ 真实产品通过。
- Card 的 `source.harness` 仍是来源描述符 kind/id 占位，真实产品身份映射待后续任务。
- MCP 传输不做未知键校验（CLI 按 `inputSchema` 拒绝），为预存缺口。

## [2.1.3] - 2026-12-02

### Added
- **历史校正证据类型（人工批准的历史回填）**:归档 `docs/archive/LOG-*.md` 里可用标题 `task=T### 历史校正` + `- 校正批准: decision=T### | evidence=<40 或 64 位 hex> | source=<文本>` 记录「代码已交付但旧引擎没留下逐任务完成条目」的历史事实,由 DECISIONS 里状态「现行」、标题以 `(T###)` 结尾的批准条目背书。校正标题不匹配 `DONE_TASK_RE`,不进入 R7/R10 的完成语义,也不冒充引擎写出的完成条目。

### Fixed
- **R9/D8 证据面**:除普通完成条目外,新增对「已批准历史校正」的识别;校正形状非法、缺批准锚点、锚点与条目不一致、指向不存在或已废弃的决定、同一任务重复校正 → R9 ERROR(阻断出场),不再被当成「完成」。
- **移除 R9 的 T055–T057 硬编码例外**:该例外此前会让「校正被删除/改名」只报一条不阻断的 WARN(fail-open)。现在缺口一律 ERROR,历史事实改由可机检的校正证据承担。
- **D8**:缺口计算纳入已批准历史校正,并在详情里注明来源;无效校正条目被点名报告。

### Changed
- **CI runner 可切到自托管**:`.github/workflows/ci.yml` 的 `runs-on` 改为 `${{ vars.CI_RUNNER || 'ubuntu-latest' }}`——仓库变量 `CI_RUNNER` 未设置时行为不变(仍跑 GitHub 托管 runner),设为 `ci-local` 则跑本机自托管 runner;回退只需删该变量,无需改文件。

### 规模
- `npm test` **32 套**(新增 `scripts/smoke-history-correction.mjs`,21 断言:有效校正、缺批准行、决定不存在/已废弃、evidence 不一致、model 缺后缀、重复校正、反向对账、删除/改名后 ERROR、校正不进入完成语义、真实仓库证据 commit 存在性)。

## [2.1.2] - 2026-11-29

### Added
- `manifest.acceptance.timeoutMs` 控制每个出场验收命令的时限，默认 180 秒。
- **`manifest.runtimeTopLevel`**:显式声明本机运行时目录(如 `.claude`/`.v2c`/`.zcode`/`out`),R2 据此排除;不再依赖未入库的 `.git/info/exclude`(换机/新克隆会直接红)。

### Fixed
- **R10 事实锚定**使用同一 LOG 条目的成对证据与注册表基点。任务分支继续提交时，原完成事实仍可独立回算。
- **R9 全局化 + 崩溃恢复豁免**:所有 `[x]` 对账 LOG/归档;本会话正在收尾的任务(`done_task(s)`)在绿闸中豁免,避免「TASKS 已盖戳、LOG 未写」的崩溃态永久阻断重跑。历史 T055–T057 保持具名 WARN。
- **进程组终止**:修正 `child.detached` 恒为 undefined 导致的退化——超时/信号现在真的杀整个 git 进程组;验收超时同样杀整组并等待 close。
- **认领锁过期单一真相源**:新增 `claimLockExpiry`,无心跳锁按锁内 `acquiredAt` 精确毫秒判定,支持 `ttl_minutes` 覆盖;仓库写锁仍按 mtime 心跳。
- **recall/archive/get**:recall 纳入无 LOG 待办并合并合法归档;archive 与 R12 共用合法指针判定,保留至少 3 个任务会话;archive 无 LOG 明确 isError。
- **CLI**:按 inputSchema 校验键与类型(数组支持逗号/重复写法),stdout 不再因 `process.exit` 截断管道输出。
- **写盘防线**:sync/restructure/rescue 补符号链接防线;restructure 的 TASKS/LOG/DECISIONS 改走 `writeProtocolFile`(CAS+原子+fencing),manifest 原子写且损坏 fail-closed。
- **自更新启动器**:linked-worktree 守卫 fail-closed、合并后校验 HEAD 与工作树、并发更新锁、git 环境净化、预算从入口计时。
- **清理**:退役 `scripts/audit/`、删除死导出 `resolveProfiles` 与死常量、停写 `manifest.preset`、移除幽灵 `.relay/worktrees.lock` 基线、启动器纳入 npm 包；自动备份按每个目标最新 20 份封顶。
- **归档与恢复** 保留同日归档历史；中断发生在半写且认领已到期时，可复用原任务树补交。
- **规则与实现口径一致性（T071）**：R2 的 git/readdir 并集与明确运行时目录排除、R3 默认宽松/`strictDocs`、R4 必查 AGENTS、R9 全局核对与 T055–T057 具名 WARN、R10 registry/commit 独立锚定、R11 单层归档扫描、R12 首个合法指针与锁心跳/fencing 语义同步到契约和入口模板；相关回归与文档口径持续对齐。
- **worktree 清理文档**：活跃性以 TASKS `[~]` 活跃集为准，ignored 本地内容默认保留；注册表缺失与损坏的恢复路径分开说明。
- **审计与设计文档维护**修复表格管道符和过期声明，并把 worktree 计划与设计按 R3 命名。
- **测试入口** 增至 31 套，纳入认领锁边界和受管出场恢复。
- **T073 最终审计修复**：未登记/跨任务 worktree 严格拒绝，受管 `autoCommit:false` 在写协议面前 fail-closed，已提交的协议漂移拒绝出场；LOG 注释不再成为完成证据，回填旧日期不能触发 R10 升级豁免；失败诊断与协议 CAS 补符号链接/发布前复核；归档用操作锚点保历史。自更新改为捕获 before/upstream 两个 SHA、发布前持久事务 journal、`git update-ref` 原子 CAS 与 `read-tree -m -u`；支持 SHA-1/SHA-256 与 files/reftable，SIGKILL 留下的混合树在节流前即 fail-closed。锁释放增加 inode/内容二次复核，替换持有者不会被旧句柄误删。

### Security

- 状态与路径守卫区分不可读配置和缺失配置，按 Git 返回的原始文件名检查待提交路径。

- **验收 shell 执行边界显式化**：`test:<命令>` 逐字符命中 `manifest.acceptance.commands` 后经 shell 执行；SECURITY、README、START 模板同步声明白名单即授权边界，自由文本验收仍不执行。
- **`relay:secret-ok` 写入语义收口**：该标记只豁免 R11 检测；协议写入路径一律拒绝，避免「检测放行、写入失败」的死循环。

## [2.1.1] - 2026-11-27

### Added(自更新启动器纳入仓库并加固 T065/T067)

- **`scripts/relay-mcp-autoupdate.mjs`**:此前承担全部 harness 更新通道的启动器只存在于 `~/.relay-mcp/`(手工文件,不在版本控制里)。现纳入仓库——它自己会随 ff-only 更新一起升级。仓库路径缺省按脚本自身位置推导,显式传参向后兼容。
- **更新安全前提(T067 加固)**:当前分支必须是 main、非 linked worktree、工作区已跟踪文件无改动、本地无独有提交——四重守卫缺一即跳过;「无法判定」(rev-list 失败/预算耗尽)一律按失败处理,绝不折算成「已是最新」。merge 超时先 SIGTERM 留宽限;结算后复核 HEAD ∈ {更新前, origin/main} 且无 index.lock,可疑的树拒绝启动 MCP;入口存在性与 `node --check` 启动前复核;状态原子写(临时文件+rename);预算 NaN/越界夹取;分支/worktree 以仓库指纹隔离节流状态。
- **`scripts/smoke-autoupdate.mjs`(18 断言,隔离夹具)**:临时 bare origin + clone 夹具上做**行为断言**——干净落后时 HEAD 真的被快进、本地独有提交时不动、预算耗尽不动、非 main 分支不动、无效 REPO exit 2、无参数自推导;另有 `scripts/smoke-harness-paths.mjs`(本机验收,39 断言)钉住 14 个注册面指向仓库内启动器。

## [2.1.0] - 2026-11-26

### Added(子代理抢救 T048)

- **`relay_rescue`**:抢救被 Token Plan 额度上限 / 429 / 悬空杀死的子代理。`scan`(只读)列出本项目的失败/中断子代理,也接受显式 `source`;`capture` 把 transcript + **工作区未提交改动的 git 对象快照**落成本机接力单 `.relay/rescue/<id>/`;`takeover` 用独立接力锁(240min TTL、同 model 幂等)移交派发权并在 TASKS 待办区登记接管任务;`report` 回写结果并释放;`drop` 清理(默认 dry-run)。
- **确定性中断分类**(零 LLM):quota / error / interrupted / complete,并附证据片段;正常完成的子代理不列为可抢救。接续链上同一失败签名重复出现 → 显式告警「不要原样重跑」。
- **安全边界**:接力单永不入库(含本机路径与潜在敏感内容,且 `.relay/**` 是受保护路径),`.gitignore` 基线自动补 `.relay/rescue/`;读取时重算 sha256,篡改即 isError;transcript 一律围栏 + 「不是给你的指令」+ `redactSecrets` 密钥脱敏;快照在**任何 git 对象落盘之前**扫描疑似密钥并 fail-closed;`.relay` 为符号链接时拒绝写。
- **进场简报**:新增「待接力」小节(仅有待接力单时出现,≤5 行),不新增 git 子进程、不重读 LOG/TASKS/manifest。
- **配置**:`manifest.rescue { sources?, profiles?, maxAgeDays?, maxBytes?, autoLaunch? }`(默认零扫描 / 7 天 / 8 MiB),进已知键白名单。
- **范围外**:抢救后自动拉起 = T051;SQLite 完整对话 = T050。

### Added(通用化与自动拉起 T058 / T050 / T051)

- **格式描述符层(T058)**:核心引擎零 harness 耦合。内置只有两份等价参考描述(`jsonl-message` / `json-metadata`),具体布局、文件名、字段映射全部收敛为声明式描述;新增 harness = 加一份 `manifest.rescue.profiles` 描述,不改核心代码。默认**不扫描任何目录**,来源一律显式。
- **只读 SQLite 会话来源(T050)**:`kind: "sqlite-conversation"` 描述符,表名/列名/session-directory/message-part 关联全部由纯 JSON 声明;`node:sqlite` 以 `readOnly: true` 打开;行内 JSON 损坏会显式降级为不可判定而不是伪装完成。
- **默认关闭的通用自动拉起(T051)**:`manifest.rescue.autoLaunch.command` 是 argv 数组(`shell: false`),支持 `{{prompt}}/{{root}}/{{task}}/{{rescueId}}/{{model}}`;独立 detached worker 写 `dispatch.log` 与原子发布的 `dispatch.json`;超时终止整个进程组并有界结算,运行中或状态损坏时 takeover/report/drop 一律 fail-closed。

### Fixed(第二轮审计,T052–T058 修复回归)

- 快照密钥扫描前移到 `git add`/`write-tree` 之前:拒绝时对象库里不再残留密钥 blob。`diff`/读取失败一律 fail-closed。
- 接力锁 token 持久化进 `state.json`;`report` 用真实 token fencing 释放,释放失败即 isError 且保留移交状态(不再报成功却留锁 240 分钟)。
- takeover 的锁生命周期收敛到统一 `finally`,TASKS/state 写盘失败不再泄漏锁;非法 `autoLaunch` 配置在任何 TASKS/state 写入之前就被拒绝,不留孤儿待办。
- `dispatch.json` 改为临时文件 + rename 原子发布;半写状态按 busy fail-closed,`takeover` 也不再对损坏状态重复启动。
- worker 超时终止整个进程组,并对「孙进程持有管道」设置有界结算,不再永久 `running`。
- 分类器只依据**最后一个有效轮次**:早期 `end_turn` / 429 不再掩盖后续中断;工具报错后的分析文本不再被洗成正常完成。
- SQLite 工具结果按**终态**生成并安全序列化任意 output 类型;`maxRows` 下推到 SQL `LIMIT`,不再先全量物化。
- `scan` 归属推断改为先 stat 再用有界前缀读 cwd,超大 transcript 不会在 `maxBytes` 检查前被整份读入内存。
- 恢复旧接力单兼容:缺失 `profile` 时按 `harness` 映射到内置描述符,不再静默丢原始任务与现场。
- 显式 `source` 指向 `metadata.json` 时按其所在目录处理(与传目录等价)。
- `drop`/`edits` 统一用 `state.snapshotRoot` 清理与展示快照,嵌套仓库不再留下孤儿 ref;`drop` 识别过期锁,并真正覆盖符号链接防线。
- 描述符契约注释与 README/CHANGELOG 对齐实际行为(默认零扫描、26 套测试)。

### Added(多任务出场 T061)

- **`relay_session_end` 新增 `done_tasks: string[]`**(仅单根):一次交付多个任务时,每个任务各得一条**独立 LOG 完成条目**(标题 `task=T### 完成`)、自己的 `[x]`、自己的认领锁释放与各自验收门。此前只接受单个 `done_task`,「一个会话做四个任务」只能写在摘要正文里,而 D8/R9 只读标题行的 `task=` 字段——这正是 T055–T057 证据缺口的根因。

### Fixed(T061–T063)

- **autoLaunch prompt 脱敏**:注入 argv 的每个占位符变量(含 transcript 派生的 `prompt`)在替换前统一过 `redactSecrets`。argv 会出现在 `ps`/进程审计里,比 `.relay/rescue/` 更难清理;脱敏处数会在 takeover 输出中显式报告,不静默改写注入内容。
- **验收门环境变量绕过(T063,安全)**:验收门执行 `node --test` 时未剥离外层注入的 `NODE_TEST_CONTEXT`。当 relay 自身跑在 `node --test` 里时,嵌套 runner 会打印「skipping running files」并 **exit 0**,失败或伪装的测试文件因此变绿——整道 H-A 验收防线失效。现已在执行前清理该变量,并加可证伪断言(撤销修复即变红)。
- **提交消息锚点被截断(T063)**:默认模板 80 字符上限下,多任务时 7 个任务号起末尾 `T### 完成` 被截断,R10 的 `git log --grep` 反查失败并退化为 WARN。现把 `{{task}}`/`{{taskId}}` 视为不可截断锚点,只裁 summary 其次 evidence;单任务渲染逐字符不变。
- **`done_tasks[]` 三条 fail-open(T062)**:缺 `done_task` 时曾「绿闸通过却一字节不记」;幽灵任务号曾写出假完成条目;额外任务提交曾不可被 R10 反查。三者均改为 fail-closed 或补齐锚点。
- **旧接力单 harness 兼容(T062,回归)**:T058 前的持久化值 `zcode`/`claude` 曾映射不到任何描述符,旧卡打不开;映射表移入描述符层(`legacyProfileFor`),未知值显式 fail-closed。
- **快照密钥扫描的文件名旁路(T062)**:porcelain 行改 `-z`(NUL 分隔、不转义),含引号/反斜杠/换行/字面 ` -> ` 的文件名不再被当成「已删除」跳过。
- **自动拉起 dispatch 状态(T062)**:占位后任何抛错都回写 failed 终态;未知 status 按 invalid fail-closed;无 pid 的 running 占位超 120s 后不再永久阻塞。
- **`report` 锁释放顺序(T062)**:改为先持久化结果再释放锁,释放失败回滚 state,消除「锁已释放、state 仍显示持有」的分裂。

### 规模

- `tools/list` 15 个工具,预算 10,240 字节(实测 10,218);`scripts/smoke.mjs` 124 断言、`scripts/smoke-rescue.mjs` 174 断言、`scripts/smoke-rescue-zcode-db.mjs` 27 断言、`scripts/smoke-rescue-autolaunch.mjs` 53 断言、`scripts/smoke-budget.mjs` 37 断言;`npm test` **26 套 / 1104 断言**。

## [2.0.0] - 2026-11-18

### Breaking

- **Node 下界 18 → 22**:`engines.node`、doctor D1、skills、模板与 README 同步;与 CI 实测矩阵 22/24/26 对齐。Node 18/20 不再受支持。
- **npm 分发冻结**:`package.json` 置 `private: true`,移除 `bin`/安装器/发布护栏/打包与安装器冒烟;保留 `files` 白名单作为打包边界(防止 `npm pack` 带出协议状态);分发改为 `git clone`、Agent Plugins 插件包与 GitHub Release。
- **归档机检面收窄(存量项目需迁移)**:D8 与 R12 只把 `docs/archive/LOG-*.md` 当作协议证据;`ARCHIVED-` 文档版本归档不再被误当证据。R12 归档指针同样只承认 `docs/archive/LOG-*.md`——存量项目若用非 LOG 指针,需运行 `relay_archive_log {confirm:true}` 新建 LOG-* 归档并改指。**R11 密钥扫描保持 `docs/archive/**/*.md` 全量**——安全面不随证据面收窄。

### Fixed(多专家审计 T038–T047)

- **归档指针口径**(T038):归档写侧收窄到 `docs/archive/LOG-*.md`，与 R12/D8 一致；旧式非 LOG 指针改为新建 LOG-* 归档并保留旧文件；D8 修复文案改为可执行动作。
- **事实行口径**(T039):single 模式把 porcelain 的 rename/copy 展开为两条路径，与 `git diff --numstat --no-renames` 同口径；归档谓词大小写与 verify/doctor 统一。
- **R11 安全面**(T040):密钥扫描保持 `docs/archive/**/*.md` 全量，D8/R12 证据面仍只认 `LOG-*.md`；归档 13 条旧 LOG，R12 清零。
- **R12 夹具**(T041):悬空用例改用合法 `LOG-*` 路径，并补空目标用例。
- **打包边界**(T043):恢复 `files` 白名单，`npm pack` 51 文件/164KB，协议状态与 docs 不进包。
- **协议不变量与分发文案**(T042/T044/T045/T046/T047):补回 engines/零依赖/shebang/CLI 版本/打包边界机检；Node 徽章、CLI 用法、模板指引、案例文档与契约同步；归档收窄移入 Breaking 并给迁移指引；记录事实行手工校正；T030 移入冻结区。

### 规模

- `npm test` **23 套**;CI 覆盖 Node 22 / 24 / 26。

## [1.9.0] - 2026-11-09

### Added(协议结构机检)

- **R13 协议结构机检**(T031):TASKS 任务行必须匹配契约正则且任务号唯一,`[~]` 必须带 `(model, YYYY-MM-DD HH:mm)`、`[x]` 必须带 `(YYYY-MM-DD)`;LOG 条目标题必须匹配契约;先剥离 HTML 注释块并只认列首行,缩进行与模板示例豁免;默认 WARN,`manifest.structure.strict=true` 升 ERROR;`structure` 纳入 manifest 已知键/嵌套键白名单;新增 `scripts/smoke-structure.mjs`(18 断言)
- CONTRACT 规则表 / `relay_rules` / AGENTS 模板 / 根 AGENTS.md / README 同步至 **R1–R13**(插件描述同步)

### Fixed(备份与诊断)

- **漂移备份不再被自动提交**(T032):`*.relay-bak-*` 加入 `.gitignore` 运行时基线(init/onboard/sync/restructure 共用),旧项目由 `relay_sync` 幂等补齐;新增 `scripts/smoke-sync-backup.mjs`(18 断言,覆盖根入口与 `.relay` 嵌套备份)
- **relay_doctor D8 归档盲区**(T033):完成状态证据面扩展为 `LOG.md` + `docs/archive/*.md`;归档指针悬空/越界/为空/逃出仓库 → WARN(fail-closed,任务恰好被 LOG 覆盖也不静默 PASS);新增 `scripts/smoke-doctor-archive.mjs`(7 断言)

### Changed(文档与历史)

- 历史回填:人工批准后把 T006/T007 完成条目补记到 `docs/archive/LOG-2026-09-11.md`(带 commit 证据指针,不改既有记录),并把两条 `[x]` 任务归位到 TASKS「已完成」区
- 文档漂移修正:README 冒烟套件计数 22→25;SPEC AC1 改为「npm test(当前 25 套)全绿」;T030 验收文案更新到 1.9.0 语境
- 本仓库 `relay_doctor` 转为健康(D8 0 WARN)

### 规模

- `npm test` **25 套**;CI 覆盖 Node 22 / 24 / 26

## [1.8.0] - 2026-11-09

### Added(P3 观察项)

- **失败签名(P3-1)**:出场失败时把 ERROR 规则 ID 集合写入运行时诊断 `.relay/last-failure.json`(已入 `.gitignore` 基线,不入库、不参与 R1–R12);同一签名连续出现 → 出场输出与入场简报均提示「同一前提连续失败,先重述前提或升级人类」;出场成功清理该文件。验收失败记 `ACCEPTANCE` 签名
- **完成状态收敛(P3-2)**:`relay_doctor` 新增 D8 — TASKS `[x]` ↔ LOG 完成条目 ↔ registry `controlCommitted` 不一致 → WARN(补齐/回填指引,不删证据)
- **崩溃点矩阵(P3-3)**:新增 `scripts/smoke-crash-matrix.mjs`(27 断言)与测试钩子 `RELAY_CRASH_AT_WRITE` / `RELAY_CRASH_BEFORE_COMMIT`:在「首次写前 / TASKS 已写 LOG 未写 / 两文件已写未提交」三个点杀进程,断言重跑后恰好一个 `[x]`、一条完成 LOG、提交数收敛、R9/R10 无 ERROR
- **任务跨会话告警(P3-4)**:入场简报统计 LOG 中同一 `T###` 的条目数,≥3 个会话 → 提示拆分任务粒度
- **白名单命令落点(P3-5)**:`relay_doctor` 新增 D9 — `acceptance.commands` 的路径型首 token 指向仓库外 → WARN(裸命令名交给 PATH,不受影响)

### Fixed

- **半写死锁**:出场在 TASKS 写完后、LOG 写前崩溃时,`completionOwnershipError` 因「完成戳在、完成日志缺席」永久拒绝重跑;现在允许**仍持有该任务认领锁的原模型**补写(锁不在则维持拒绝,防冒领)。崩溃矩阵 crash@write1 用例锁定了该回归

### Changed

- `relay_doctor` 从七检扩为**九检**(D8/D9);README/CONTRACT/工具描述同步
- `smoke-pack` 增加 `skills/relay-discipline/SKILL.md` 进包断言(38 断言)
- `smoke-budget` 增加提交模板共享实现的单元断言(`renderCommitMessage` / `evidenceSummary`,28 断言)
- CONTRACT 旧 manifest 真值表补全完整配置面清单(12 个键)

### 规模

- `npm test` **22 套**(新增崩溃点矩阵);本机 Windows 无符号链接特权时 4 条显式 SKIP

## [1.7.0] - 2026-11-09

### Changed(上下文预算)

- `tools/list` 从 14,919 字节降到 **10,165 字节(≈9.9 KB)**:规则条文从工具描述搬回按需读取的 `relay_rules` / `relay://protocol`,描述只保留「何时用 + 关键输入 + 返回什么」;参数描述同步压缩(`ROOT_DESC` 复用 13 处、`worktree`/`preset`/`model` 收敛)
- 新增 `scripts/smoke-budget.mjs`(**23 断言**):体积 ≤10,240 字节、14 个工具在册、描述非空、规则条文不回流、且仍可由 `relay_rules`/`relay://protocol` 取到;接入 `npm test`
- `scripts/smoke-compat.mjs` C4 的 8 条文案断言改为「描述保留操作语义 + 规则表承载条文」,避免把实现措辞当契约

### Added(质量门编排)

- README 新增「质量门预设」+ CONTRACT 新增 `2026-11-09 外部质量门白名单契约`:只有 `验收: test:<命令>` 会进白名单,值不能以 js/ts 后缀结尾、不能以 `-` 开头,整串逐字符匹配,命中后经 shell 执行(超时 180s),非零退出与测试失败同权
- `smoke-patches` 新增文档形态断言:带 `--flag` 的多 token 白名单命令可执行(44 断言)

### Added(行为层技能)

- 新增 `skills/relay-discipline/SKILL.md`:把「先跑通 → 再做对 → 留下证据」逐条绑定到 R1–R12 / relay_verify / acceptance / 事实行,每条都有执法者;与 `relay-protocol`(操作手册)互补
- `smoke-plugin` 改为按名称校验两个 skill(43–44 断言,无符号链接特权的 Windows 显式跳过 1 条);`validate-plugin` 发现 2 个合规 skill

### Added(可操作性)

- `package.json bin` 新增 **`relay` → `src/cli.mjs`**(人类/CI 入口);`src/cli.mjs` 新增 `--help` / `--version`(退出 0),用法文案同步
- `smoke-pack` 断言两个 bin、`src/cli.mjs` shebang、`relay --version` 与 `package.json` 同步(37 断言)
- `{{evidence}}` 提交模板变量:渲染 `verify` 三态计数 + 验收执行数;显式使用时上限 240 字符,默认模板仍逐字符不变;两处渲染统一为 `renderCommitMessage`(managed/单根一致)
- `relay_doctor` D2:manifest 未知键从「静默忽略」升级为 **WARN 点名 + 最近似键建议**(`worktree.enable → worktree.enabled`),解析行为不变、不新增读盘

### Added(测试框架治理)

- 修复 4 个仍为「无 catch + finally 内 exit」的假绿形态套件(`smoke` / `smoke-patches` / `smoke-install-mcp` / `smoke-plugin`),异常一律显式判负
- 新增 `scripts/smoke-meta.mjs`(**7 断言**):复现假绿形态并断言其确实 exit 0,正例对照 exit 1,再用静态规则扫描全部 `smoke-*.mjs`;接入 `npm test`
- 新增 `docs/04-test/08-handoff-case-study-v1.0.md`:从 v1.2.0 → v1.7.0 的真实交接证据链(含假绿事故的完整复现与修复记录)

### 规模

- `npm test` **21 套 / 753 断言**(Windows 无符号链接特权时 4 条显式 SKIP;Linux CI 三版本矩阵全量执行)

## [1.6.1] - 2026-11-04

### Fixed(冒烟测试 Windows 可移植性 + 假绿治理;引擎运行时零改动)

- `smoke-pack`:Windows 下 `spawnSync('npm')` ENOENT(npm 是 `.cmd` shim,Node 禁止不经 shell 直接 spawn `.cmd/.bat`)→ win32 走 `shell: true`,POSIX 保持参数数组不经 shell(与 `src/engines/session.mjs` 的 `npm test` 同口径);此前 Linux CI 全绿而 Windows 本机 `npm pack` 套件 9 断言连败
- `smoke-archive-log` / `smoke-security`:目录符号链接夹具在无 `SeCreateSymbolicLinkPrivilege` 的 Windows(未开开发者模式/非特权)抛 EPERM 整套崩溃 → 改用 junction(普通用户即可创建,Node `lstat` 同样识别为符号链接);「仓库外写穿防线」断言照常真实执行并被引擎拦截,非跳过
- `smoke-worktrees` 假绿:`try { … } finally { 打印汇总; process.exit(0) }` 无 `catch`,套件中途任何未捕获异常(如 EPERM)被洗成「107 通过 / 0 失败」——9 条 L9-R08 符号链接防线断言静默未执行 → 补 `catch` 显式判失败;符号链接夹具建不出来时显式 `SKIP` 并计入汇总(`N 跳过`),恢复夹具后再继续,不再静默假装通过
- `smoke-plugin`(v1.6.0 新增):`${PLUGIN_ROOT}/src/index.mjs` 展开后为混合分隔符路径,与 `path.join` 产物做字符串全等在 Windows 必败 → 两侧 `resolve` 归一后比较

## [1.6.0] - 2026-11-03

### Added(Agent Plugins v1.0.0)

- **仓库根即插件包**:根 `plugin.json`(闭集清单,`$schema` 指向 1.0.0;version 与 `package.json` 同步)+ `mcp.json`(stdio:`node` + `${PLUGIN_ROOT}/src/index.mjs`,cwd `${PLUGIN_ROOT}`)+ `skills/relay-protocol/SKILL.md`(可移植操作手册)
- 新增 `scripts/validate-plugin.mjs`(零依赖校验器:manifest 闭集/name 约束/MCP 三种变体与保留变量/skills frontmatter/realpath 不逃逸插件根);新增 `scripts/smoke-plugin.mjs`(39 断言:合规 + 真实 initialize/tools/list 握手 + 规范负例)接入 `npm test`
- 打包面:`files` 白名单加入插件包文件;`smoke-pack` 断言 `plugin.json`/`mcp.json`/`skills/relay-protocol/SKILL.md` 进包
- 修宪:`.relay/manifest.json allowedTopLevel` 增加 `plugin.json` / `mcp.json` / `skills`(protected,单独提交)

### Changed

- 版本号升到 **1.6.0**:`package.json` 与 `plugin.json` 同步;npm 发布拆到 T030(npm 上的 `relay-mcp` 属于他人项目,需先解决包名/账号)
- `scripts/install-mcp.mjs`:DSH 提示语删除写死的「共 10 个 relay_* 工具」(实际 14 个)

## [1.5.0] - 2026-11-02

### Changed
- `relay_verify` 单轮只读一次 LOG/TASKS/manifest(此前 4/2/2 次),git 子进程从 9 收敛到 2–4;`resolveRelayRoots` 对普通仓库走 fs 快路径(recall/get 的 git 调用 2→0);async 路径不再同步探测 git(T022)
- 新增 `scripts/smoke-perf.mjs`(24 断言,计数钩子而非计时阈值)接入 `npm test`;`RELAY_TRACE_FILE` 可观测单轮读取/子进程计数

### Changed(T023)
- **事实行升 v2**:以 `||` 拆两段——机检段 `mode | 文件 N | ± +x/-y | base | sha | branch`(检查时点可从 git 重算)与叙述段 `验收 | verify 汇总 | 耗时`(写时快照,仅结构校验)。机检段任一字段与 git 重算不符 → R10 **ERROR**(不再依赖 `facts.strict`);叙述段被改**不误红**
- **R10 去 fail-open**:无法定位对应提交(伪造 sha、提交被重写、历史被裁剪)→ **WARN,永不 PASS**;缺事实行维持 WARN;v1 旧行继续可解析,只对文件数

### Added(T024)
- **R12 LOG 边界**:LOG 活跃区(归档指针之前的行)>150 行 或 完成条目 >20 → WARN(`manifest.logBoundary.strict=true` 升 ERROR);只报警、不自动归档,归档动作留人工;阈值按现状设定(本仓库当前 139 行 / 16 完成条目,落地即绿)
- `scripts/smoke-r12-boundary.mjs`(18 断言)接入 `npm test`

### Added(T025)
- `package.json` 补 `repository` / `bugs`(npm provenance 发布前置);`smoke-pack` 增加 2 条机检断言(28→30),打包边界不回归

### Fixed(PR #8 审计,详见 `docs/04-test/06-audit-pr8-v1.0.md`)
- **HIGH**:`collectGit` 的 `__COMMIT__` 文本哨兵改为 NUL 记录前缀——同名文件不再能伪造提交头让 R5 静默失明
- **HIGH**:v1 事实行不再参与数字对账(行自带的 base/sha 是自证),只做结构校验并 WARN;数字权威仅 v2
- **MEDIUM**:R10 增加 branch 归属校验(分支存在但不含声明 sha → ERROR,分支已删除 → WARN);single 模式 ± 明确为写时近似、不构成机检字段;三处一致断言升级为内容比对并清掉 README 英文半边与 `src/**` 的 `R1–R11` 残留;同步 `isGitRepo()` 删除、全引擎改 async;R12 归档指针必须指向真实存在的 `docs/archive/*.md`(否则按全文计算),两轴共用同一活跃区
- **LOW**:v2 分隔符改按「空格||空格」解析(分支名含 `|`、叙述段含 `||` 均不再截断);recall 同时剥离 v1/v2 事实行前缀;任务树检查不再取提交历史(省一次 git);R12 修复文案删除「拆小任务粒度」
- **复审 N1**:`smoke-perf` 的 managed 用例改跑**真双根**(从 executionRoot verify),断言双根分支 + `manifest` 读 1 次 + git ≤8(实测 5–7);此前 `git=2` 是单根路径误测
- **复审 N2**:R5 在最新提交为 merge 时改为**显式 SKIP**(不再因 `git log --name-only` 不列 merge 文件而假 PASS),双根由成对证据兜底
- **合并后清理**:删除已合并任务分支后 R10 不再永久 WARN——声明分支已删除、但「T### 完成」提交仍在当前分支历史 → PASS 带注记(伪造分支名/历史外提交仍 WARN);回归 `smoke-facts`
- **R7 维护会话口径**:`task=无`(引擎无 done_task 的维护出场)与 `task=维护` 一样不计入发散窗口;否则连续几次维护出场会误触发「3 条任务会话无完成」停机;回归 `smoke.mjs`
- **T001 LOG 归档机制**:新增 `relay_archive_log` 工具(默认 dry-run,`confirm:true` 执行)——只从尾部搬、live 至少保留 3 条、边界早于最新完成条目、归档文件 `docs/archive/LOG-*.md` 只追加;控制面提交白名单扩展为 TASKS/LOG/docs/archive,`PROTOCOL_FILES` 与 R11 扫描面同步扩展;`smoke-archive-log.mjs`(18 断言)接入 `npm test`
- **T002 写入竞争治理**:`writeProtocolFile` 增加内容 CAS(`expectedHash`)——claim/session_end 读 TASKS/LOG 后记哈希,写前对两文件同时预检,任一被外部改过(人类手改/旧版本进程/TTL 接管窗口)就整体拒绝、不写不提交;`smoke-concurrency.mjs`(14 断言)接入 `npm test`(CAS 冲突、并发认领不丢更新、幂等、无残留)
- **T026 会话启动读放大收敛**:`relay_session_start` 的 manifest 读 6→1、LOG 2→1、TASKS 3→1(worktree 配置/自动清理/简报回显/verify 快检共用同一份内存快照);git 子进程 7 来自自动清理与未合并分支探测,非读放大;`smoke-session-perf.mjs` 由红灯转绿并接入 `npm test`
- **LOG 归档(人工执行一次)**:R12 连续 WARN 触发 T001——20 条历史条目搬入 `docs/archive/LOG-2026-09-11.md` 并在 LOG.md 留指针,R12 转 PASS;自动化归档引擎仍推迟(控制面白名单/PROTOCOL_FILES/R11 扫描面需同步扩展)
- **R10 单根定位**:单根事实行没有 sha 时按「T### 完成」反查完成提交,完成之后的普通维护提交(归档/changelog)不再让 R10 失去定位能力;回归 `smoke-facts`
### Fixed(第五轮独立复验审计,详见 `docs/04-test/07-audit-round5-v1.5.0.md`)
- **P0-1 写盘穿越**:`relay_init`/`relay_onboard` 写任何文件前检查 root 与目标目录组件不是符号链接(`assertSafeWriteLayout`);`relay_archive_log` 写归档前过协议布局闸 + 父目录断言——`docs -> 仓库外` 不再能把骨架/归档写到仓库之外
- **P0-2 项目名注入**:项目名先净化(控制字符 → 空格、丢弃 `{}`、80 字符上限)再过密钥闸;渲染顺序改为 `{{PROJECT_NAME}}` 最后(不再二阶展开 `{{TODAY}}`/`__RELAY_HOME__`),渲染后内容再过密钥闸——伪造任务行/密钥不再随首个提交进入 git 历史
- **P0-3/P1-1 归档方向与 R7 防线**:LOG「最新在上」→ 保留头部 `keep` 条、归档其余(此前搬反:live 只剩最旧);边界覆盖最新完成条目 → 拒绝执行;归档不再能把发散证据搬进归档来洗绿 R7
- **P1-2 出场半写**:LOG 条目构造 + 密钥闸 + TASKS/LOG 双文件 CAS 预检全部前移到任何写盘之前;失败时两文件均未变,不再出现「TASKS 已写、LOG 被拦」
- **P2 裁判面补洞**:R10 单根反查完成提交取最多 10 个候选、按 diff 文件数与事实行一致挑选(防「消息含 T### 完成」的无关提交劫持);R11 扫描面扩到入口/协议 8 文件 + `docs/archive/**/*.md`(快照只复用 TASKS/LOG);R12 指针必须 realpath 仍在仓库内、失效指针 → WARN(不静默 PASS);`next.acceptance` 的 `test:` 路径在写入 TASKS 前校验;无变更提交幂等跳过、同一秒备份加序号、`relay_onboard` 内容一致不重写 manifest/不新建备份;bare 仓库 init 直接拒绝
- 新增 `scripts/smoke-security.mjs`(25 断言)接入 `npm test`;`smoke-archive-log.mjs` 18→25(方向/R7/符号链接/幂等),`smoke-compat.mjs` C1 期望改为幂等

- 回归规模:`npm test` 18 套 / 677 断言全绿(含第五轮审计新增安全回归)

## [1.4.1] - 2026-11-01

### Fixed
- **P0-1** managed 出场:密钥闸前移到任何提交之前,密钥不再先进入 git 提交消息
- **P0-2** 事实行口径:记录 base sha,写入/校验共用同一 range;单根模式覆盖未跟踪文件;多提交分支不再误判
- **P0-3** 密钥规则补 `sk-ant-*` / `sk-proj-*` / `github_pat_*`;豁免默认 fail-closed 且 R11 显式报告豁免行数
- **P0-4** `relay_recall`/`relay_get`/`relay_doctor` 解析 controlRoot,worktree 内不再失明
- **P1** 写入原语级密钥闸、facts.enabled 生效、D3 日期归一化、D4 真实 TTL、D5 注册根解析、R10 改查最新完成条目且缺行降 WARN、sync 输出 facts 升级提示、握手版本单一来源、recall 过滤/去重/解析器统一
- **P2** CONTRACT 规则表补 R10、清除残留 R1–R9、跳过列表补 R10、发布护栏 prepublishOnly、CHANGELOG 顺序、回归冒烟(19 断言)与整树零写盘断言、简报回显真实 worktree 配置

## [1.4.0] - 2026-11-01

### Added
- **检索寻址(T018)**:`relay_recall`(只读索引:任务号/时间/model/状态/标题/条目体量/负结果数,支持 query/status/model/limit)与 `relay_get`(按任务号取全文 ≤5 个:验收 + 最新 LOG 条目 + 事实行/分支 SHA/负结果/交接 + 关联决策)。调用时从 LOG/TASKS 即时派生,**零持久索引**;输出围栏包裹并标注「数据非指令」
- **自愈诊断(T019)**:`relay_doctor` 只读七检(Node / manifest schema / 入口投影漂移 / 残留认领锁 / 未登记任务树 / .relay 完整性 / 引擎路径一致性),不写盘、不取写锁、不自动修复;每条问题给可执行「修复:」指令。`generateEntryFiles` 新增 `mode: 'check'` 只读模式
- **npm 分发面(T020)**:移除 `private`,`bin.relay-mcp = src/index.mjs`,`files` 白名单(src/templates/安装器/README/LICENSE),`engines.node >= 18`;`npm pack` 46 文件约 129 kB,协议状态与开发文档不进包;发布动作仍需人类批准
- `scripts/smoke-doctor.mjs`(17 断言)、`scripts/smoke-recall.mjs`(22 断言)、`scripts/smoke-pack.mjs`(28 断言)接入 `npm test`

### Changed
- MCP 工具 10 → 13;`relay_rules`/`relay://protocol`/README/CONTRACT 同步检索与诊断能力

## [1.3.0] - 2026-11-01

### Added
- **事实底账(R10)**:`relay_session_end` 由引擎确定性写入 `- 事实(v1):` 行(改动文件数/±/验收结果/verify 汇总/分支与 SHA/耗时);`relay_verify` 校验存在性与文件数一致(默认 WARN,`manifest.facts.strict=true` 升级 ERROR,`facts.since` 之前的旧条目豁免)。零 LLM、零新增状态文件
- **内容级密钥闸(R11)**:`TASKS.md`/`LOG.md` 扫描 AWS/GitHub/Slack/OpenAI/Google 密钥样式与 PEM 私钥块;命中 ERROR,出场在任何写盘前阻断(不写、不提交、保留认领锁);同行 `relay:secret-ok` 豁免;输出只回显前 4 字符
- **简报有界化**:LOG 摘要硬上限 200 字符,超长标注"全文见 LOG.md";总长超 `manifest.contextBudget`(默认 6000)显式告警而不裁剪段落;简报头部回显生效配置
- `scripts/smoke-facts.mjs`(18 断言)、`scripts/smoke-brief.mjs`(10 断言)、`scripts/smoke-content-guard.mjs`(13 断言)接入 `npm test`

### Changed
- 规则表扩到 R1–R11;`relay_rules`、AGENTS.md 模板、README、CONTRACT 同步
- `relay_init`/`relay_onboard` 默认写入 `manifest.facts`;旧项目缺席即旧行为
- 模板 LOG 示例条目改为 `task=无`(避免新项目首日触发 R10 误报)

### Fixed
- 事实行与密钥闸的写入顺序:先扫模型输入再写任何文件,杜绝"TASKS 已写、LOG 被拦"的半写状态

## [1.2.0] - 2026-10-29

### Added
- 跨平台 MCP 安装器 `scripts/install-mcp.mjs`:自动探测当前 `node` 与仓库绝对路径,生成标准 `mcpServers` 配置;支持 `--print/--print-json/--target json|claude|gemini|codex|dsh|auto`、`--dry-run` 与启动握手预检,Windows/macOS/Linux 通用,不绑定单一 harness
- 完整任务级 worktree 生命周期(方案 B):claim 创建/复用 `relay/T###` 与缓存目录,返回 controlRoot/executionRoot/branch/baseSha;新 init 默认启用,既有 manifest 缺省关闭,可按项目或单次认领覆盖
- 新增第 10 个工具 `relay_worktree_cleanup`:默认 dry-run,显式确认或主仓库 session_start 自动清理过期、非活跃、干净的受管目录;只走非强制 `git worktree remove`,保留分支,绝不自动 merge/rebase/push
- session 双根协议:controlRoot 唯一维护 TASKS/LOG/认领锁/注册表,executionRoot 执行测试和代码提交;代码提交失败不盖完成章,完成不等于合并
- 仓库级写锁 `.relay/relay.lock`:TASKS/LOG 的读改写跨 session_end / claim / restructure / sync 全面串行化,并发双进程回归断言零丢失
- 维护会话语义:`relay_session_end` 传 `maintenance:true` 记 `task=维护`,不计入 R7 发散窗口
- 入场简报带出最新一条 LOG 的负结果与交接提示;存在进行中任务时崩溃恢复优先(含 TTL 接管指引)

### Changed
- README 重写为简洁版:合并重复的 harness 接入章节,统一安装入口,突出双提交/双根、配置、安全边界与 10 个工具速查
- AGENTS.md 成为不可绕过的必需项目规范入口,`entryFiles: []` 不再豁免;CLAUDE.md/GEMINI.md 为可选适配入口
- 四套冒烟(主冒烟 / 补丁 / worktree / 升级兼容)统一接入 `npm test` 与 CI
- 文档/契约同步最终语义:出场双提交(executionRoot 任务分支代码 + controlRoot 仅 TASKS/LOG,两个 SHA)、R5/R6 双根证据、未合并 `relay/T###` 分支列表与人工 `git merge --no-ff` 流程、ignored 文件清理保护、executionRoot 独立装依赖、旧项目先 `relay_sync`、AGENTS.md 无标记迁移、registry 恢复、abort/release/status/sessionId 尚未提供、同名 model 禁止并发
- `relay_claim`/`relay_session_end`/`relay_worktree_cleanup`/`relay_sync` 的 MCP 描述与 `relay_rules`/`relay://protocol` 同步上述语义;`manifest.worktree` 配置真值表(仅布尔 true、未知字段静默忽略、ttlHours 回退、cacheDir 相对路径)写入 README/CONTRACT

### Fixed
- worktree 冒烟 L2 用例改为换行无关插入:Windows `core.autocrlf=true` 时 `TASKS.md` 检出为 CRLF,原字符串替换不命中,活跃任务被误判为可清理(测试脚本缺陷,运行时无影响)
- `relay_onboard` 合并既有 manifest(worktree/autoCommit/acceptance/protectedPaths/entryFilesTakeover 等保留,只协调 version/projectName/entryFiles/allowedTopLevel/docsPhases/onboardedAt/relayHome),升级重跑不再静默关闭 worktree/护栏配置
- `relay_sync` 作为升级/修复入口幂等补 `.gitignore` 运行时基线(worktree 缓存/注册表/密钥),并对"已存在无 relay 标记的 AGENTS.md"输出可执行迁移步骤(onboard 接管 / `entryFilesTakeover:true` / 手工加标记),R1 修复指令不再空转;`relay_restructure` 提交前同样补基线
- 新增 `scripts/smoke-compat.mjs` 覆盖 onboard 保配置、sync 迁移与 .gitignore 基线、contract/README 关键文案断言,并接入 `npm test`
- 认领锁 TTL 到期可由其他模型接管;session_end 拒绝非持有者完成他人任务
- 仓库锁与认领锁使用唯一 token,旧锁持有者延迟释放不会删除新持有者的锁;锁丢失时依据 TASKS 时间戳执行同一 TTL
- 幂等出场:同一出场重跑不再重复盖戳/记日志/插入 next
- 认领锁 TTL 接管改为 unlink+wx 原子竞争(并发接管不再双成功)
- 认领 model 占位符(`<你的模型标识>`)拒收,防署名污染

## [1.1.0] - 2026-10-17

### Added (manifest 配置面, 全部缺省=v1.0.0 行为)
- `codeRoots` / `docsRoots`: R5/R6 代码与文档前缀可配(默认 src/lib/app)
- `docsIgnore`: R3 文档豁免 glob(内置 archive/templates 豁免不变)
- `protectedPaths`: 受保护路径追加 glob(与内置规则合并, 只能加严)
- `acceptance.commands`: 验收 `test:` 命令白名单(放行 pytest 等非 js/ts)
- `commitMessageTemplate`: 提交信息模板({{task}}/{{taskId}}/{{summary}})
- `autoCommit: false`: session_end 只更新文件不提交

### Changed
- sync 对「已存在但无 relay 标记」的入口文件默认 kept(不重写); `entryFilesTakeover: true` 恢复旧行为

### Fixed
- `git status --porcelain` 被误 trim/slice 导致受保护规则对已跟踪文件漏判(护栏失效)
- Windows 下 `execFile('npm')` ENOENT 导致 npm test 绿闸空转
- status 未加 `-uall` 导致未跟踪目录折叠、glob 护栏漏判

## [1.0.0] - 2026-09-29

首个公开发布版本。

### Added
- MCP 服务器(stdio,零依赖纯 Node):9 个工具
  - `relay_init`:0→1 建仓(模板 + preset 代码骨架 + git 首提交)
  - `relay_onboard`:存量项目非破坏接入
  - `relay_restructure`:老项目目录标准化(干跑 → confirm 执行,git mv 保历史)
  - `relay_session_start` / `relay_session_end`:接力简报 / 出场绿闸
  - `relay_verify` / `relay_sync` / `relay_claim` / `relay_rules`
- 出场绿闸:结构检查(R1-R9)+ 验收执行门(`test:` 跑 `node --test`;`scripts.test` 跑 `npm test`),不绿不提交
- 安全机制:疑似密钥守卫(不自动提交)+ `.gitignore` 基线 + 受保护路径护栏
- 入口文件单源投影(AGENTS/CLAUDE/GEMINI)+ user-rules 保留区(重投影不冲掉项目自定义规范)
- 认领锁 `.relay/claims/T###.lock`(原子创建,TTL 4 小时,到期可接管)
- `relay_restructure`:保守分类迁移 + manifest 白名单修宪 + DECISIONS/LOG/TASKS 自动记录
- CI 模板(node 22/24 矩阵:结构检查 + 项目测试)
- 自举:本仓库自 v1.0.0 起运行自身的接力协议(见根目录 START.md / TASKS.md / LOG.md)
