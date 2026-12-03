---
title: 跨 harness 接力(P8)多专家独立审计报告 v1.0
version: "1.2"
created: 2026-12-03
status: 已完成(首轮与独立复验的修复记录见 §7–§8)
---

# 跨 harness 接力(P8)多专家独立审计报告 v1.0

## 0. 元信息

- 审计对象:`main...relay/T087`(PR #13),43 个文件,+8527/−269。
- 审计方式:`/code-review max`(6 个独立专家角度并行 → 逐候选独立 3 态验证 → 缺口补扫),由 Claude Code 会话 `c10d2ff2` 执行,报告落盘于本文件。
- 角度与模型:A 逐行 diff 扫描 / B 被删行为审计 / C 跨文件追踪 / D JS 语言陷阱 / E 适配器与注册表 / F 规范符合性(CLAUDE.md 规则)。
- 执行备注:验证阶段中后段账号 Token Plan 额度耗尽,26 个验证子代理中 15 个完成裁决,其余候选由控制会话按同一 3 态标准直接读码定裁(证据均引自行号,关键项含实测复现)。方法完整性见 §4。

## 1. 结论概览

- **15 项发现入选**(≤15 上限,按严重度排序):11 important / 2 pre_existing / 2 nit。
- **8 项候选被独立验证否决(REFUTED)**,9 项低价值候选在 15 名额裁决中落选,全部记录于 §3 裁决表——落盘以保证零丢失。
- 无 Critical 级;前 4 项(身份降级 / 非原子锚点 / 注册表全灭 / 派发竞态)建议合并前修复。

## 2. 入选发现(按严重度)

### I-1 重跑 takeover 不带 receiver/account 时卡片身份被降级抹除 — CONFIRMED
- 位置:`src/engines/rescue.mjs:2460,2476,2479-2490,2532-2539`;关联 `src/engines/rescue-receiver.mjs:125,394`
- 省略 `receiver` 时卡片 receiver 块改写为 `manual/unknown` 占位、`handoff.mode=manual`;`accountAlias` 写 `accountAlias || null` 不像 receiverVersion 那样经 priorReceiver 继承;`state.takeover` 因同 model 展开保留旧 receiver/dispatchId——卡片与 state 关于「谁接的手」永久不一致,重导出的 handoff.json 带错误身份。`{{accountAlias}}` 回退链 `ctx.accountAlias ?? card…` 因调用方传 `''` 永不生效。
- 修复:同 model 幂等重取时按 priorReceiver 继承 harness/profile/mode/accountAlias;`''` 视为未提供以激活卡片回退。

### I-2 卡片写盘与 state 重锚非原子,崩溃后锚点永久失配 — CONFIRMED
- 位置:`src/engines/rescue.mjs:2507,2526,2552,275-276,1589-1618`
- 先写新 card.json 再写重锚 state,两步间 SIGKILL → 卡片新字节 / 锚点旧哈希;loadCardForState 一律 fail-closed,capture 幂等分支只修 transcript 不修卡;「重新 capture 生成新卡」的恢复指引只在身份元组变化时成立。
- 修复:检测「哈希失配但字节与重算一致」时允许重锚,或调整写入顺序并接受旧卡读取。

### I-3 一条坏 receiver spec 令所有 takeover(含手动)全灭 — CONFIRMED(实测复现)
- 位置:`src/engines/rescue.mjs:3029-3036`;`src/engines/rescue-receiver.mjs:246,70`
- takeover 先整体解析注册表,`resolveReceiverProfiles` 首个非法 spec 即抛,在读卡之前返回;手动(无 receiver)交接与其他合法 receiver 一并被封;scan/show 不受影响。验证者在临时工程实测:一条缺 `versions` 的条目封死全部 takeover。
- 修复:按请求的 receiverId 惰性解析,其余非法项降级为警告;或对全部动作包裹并给「修复:」指引。

### I-4 派发 stale 判定只看子进程 pid,存活的 worker 被误判死 — CONFIRMED
- 位置:`src/engines/rescue.mjs:159,173,352,2797,2927`;`src/engines/rescue-launch-worker.mjs:45,103,36`
- 本 PR 新写入的 `workerPid` 无任何读者;子进程退出后 worker 仍需 settle 窗口才落终态。窗口内重跑 takeover → 再起第二个 worker;两 worker 的 finish() 均为无条件 rename 覆盖;report/drop 只按 busy 闸门,可删掉运行中 worker 脚下的卡与快照 ref。
- 修复:staleness 纳入 workerPid 存活检查;finish() 写终态前校验 dispatchId 未被替换。

### I-5 工作区含被删文件即整张快照拒绝生成 — CONFIRMED
- 位置:`src/engines/rescue.mjs:828-832`
- porcelain ` D` 路径没有内容可泄,但 fsStat ENOENT 与其他 stat 失败同等对待(注释自认「通常是真的不存在」仍 fail-closed);现场只要含一个删除,连同其他真实修改一起失去快照。
- 修复:按 XY 状态区分,worktree 列 D 且 ENOENT 的路径跳过内容扫描。

### I-6 profile 声明的 capabilities 是死配置 — CONFIRMED
- 位置:`src/engines/rescue-profiles.mjs:496-512`;引擎仅消费 receiver capabilities(`rescue.mjs:300,2175`)
- `capabilities:{discover,export,liveness}` 被规范化、注释声称「显式 false 仍然尊重」,但引擎按 `typeof probeLiveness === 'function'` 触发探针,discover/export 闸门不看声明;`liveness:false` 的 profile 探针报 alive 时 capture 仍被拒,操作者无法建卡。
- 修复:引擎按声明门禁,或注册期拒绝不生效的键。

### I-7 快照 diff 摘要 10MB buffer 小于内容预算可产生的 diff — CONFIRMED
- 位置:`src/engines/rescue.mjs:883,886,1642`;`src/util.mjs:176`
- 内容预算 8MiB(config 默认),全量重写 8MiB 文件的 diff ≈16MB > gitRun 的 maxBuffer 10MB → git 被杀 → 已建 ref 被删,预算允许的规模反而拿不到快照。
- 修复:diff 调用按 maxBytes×4 放宽 maxBuffer,或改用有界输出。

### I-8 CONTRACT.md 声明「不改写已落盘卡片」与实现相悖 — CONFIRMED
- 位置:`docs-design/CONTRACT.md:503` vs `src/engines/rescue.mjs:2450-2530`
- 实现改写卡片并重锚 `state.cardSha256`(spec §4.1/矩阵文档均如实记载);CONTRACT.md 为追加式文件,:503 是最新规范表述且无后文撤销,与同 PR 其他文档矛盾。仓库内消费者不受损(适配器拿到的是改写后卡片),属对外契约面失真。
- 修复:修订 :503 与实现对齐(改写+重锚+handoff.json 失效)。

### I-9 SQLite 时间戳只按毫秒解释,秒值库会话被静默清空 — PLAUSIBLE
- 位置:`src/engines/rescue-sqlite-profile.mjs:58-65,80,293-295`
- `time.*` 存 epoch 秒的宿主库全部被 maxAgeMs 窗口过滤(dbMtime 兜底仅在无时间字段时生效);scan 显示 0 候选,按 id capture 报「未找到」且可用列表为空,诊断误导。PR 前同库可被发现。
- 修复:量纲启发(<1e12 视为秒)或全量被过滤时明确诊断 + 文档标注毫秒要求。

### I-10 discover 每会话一条排序查询(N+1,无索引保证) — CONFIRMED
- 位置:`src/engines/rescue-sqlite-profile.mjs:71-75,293`
- 每会话独立 `prepare().get()` + `ORDER BY … DESC LIMIT 1`;profile 不建索引,cutoff/match 前全量执行。数千会话 × 无索引 = 分钟级扫描/超时。
- 修复:单条聚合 `GROUP BY session_id` 取全部最近时间,至少复用句柄。

### I-11 半写尾行被归为「数据损坏」,掩盖「半途被杀」真因 — CONFIRMED(A/B 实测)
- 位置:`src/engines/rescue-profiles.mjs:161`;`src/engines/rescue.mjs:586-601`
- 坏行进 parseIssues 后分类器先测损坏后测未配对工具调用;SIGKILL 于写 transcript 中途的现场被标「来源数据损坏」而非「半途被杀」。影响为报告面(kind 仍可抢救),但卡片 interruption 指向错误病因。
- 修复:pendingToolUse 分支优先于 parseIssues。

### P-1 manifest 正则笔误令全部 rescue 动作返回错误诊断 — pre_existing(行为主在 main 既有)
- 位置:`src/engines/rescue-profiles.mjs:557`;`src/engines/rescue.mjs:3021`(receiver 路径已包裹 :3030-3039)
- `new RegExp(spec.filePattern)` 抛 SyntaxError 时所有动作(含 scan)返回「engine 模块加载失败…文件补齐后重试即可」的错误指引;病态模式另有无界回溯面。PR 已为 receivers 建立正确的降级模式并在旁立原则(:3026),profile 路径未同步。
- 修复:注册期 try/catch,非法即跳过该 profile 并告警。

### P-2 元数据物化 nowIso 兜底,capture 幂等失效 — pre_existing(main 既有)
- 位置:`src/engines/rescue.mjs:659,665`(对照同 PR 已修的 SQLite 孪生 `rescue-sqlite-profile.mjs:56-65`)
- 缺时间字段的 json-meta 来源每次 capture 物化文本不同 → 身份不同 → 重复卡片堆积。修复成本一行(固定回退 epoch)。

### N-1 state.id 未经校验直接拼路径(读侧目录穿越) — nit
- 位置:`src/engines/rescue.mjs:257,1047,2686,247`
- 请求侧均过 isSafeId,state 内部 id 不过;SAFE_CARD_FILE 只挡文件名段。威胁面:同 UID 改 0600 本地文件——属纵深防御缺口而非现实漏洞。
- 修复:解析前对 state.id/previousId 施用 isSafeId。

### N-2 三份新 docs 缺 version/created 头、plan 状态过期 — nit
- 位置:`docs/04-test/14-…matrix-v1.0.md:1-4`、`docs/superpowers/specs/02-…:1-4`、`docs/superpowers/plans/2026-12-02-…:1-4`
- 规范要求 frontmatter 四键(title/version/created/status),同目录既有文档齐备;plan 文档 status「草案」与 spec「已实现」两处真相矛盾;命名用日期前缀偏离 NN 惯例(R3 宽松模式机器不拦)。

## 3. 全候选裁决表(零丢失)

| # | 角度 | 候选(位置/一句话) | 裁决 | 说明 |
|---|---|---|---|---|
| 1 | C | 重跑 takeover 卡片身份降级 manual(2460) | **CONFIRMED→I-1** | 与 A4/E2/E6 同机制合并 |
| 2 | C | 非原子卡片写+重锚(2507) | **CONFIRMED→I-2** | rollback 不覆盖进程死亡 |
| 3 | C | 坏 receiver spec 封死 takeover(3036) | **CONFIRMED→I-3** | 验证者临时工程实测 |
| 4 | C | hashRescueCard 与文件字节双哈希契约(rescue-card.mjs:75) | REFUTED | state 锚定文件字节是文档明示设计(CONTRACT:502/spec:167);无任何消费者比较两个摘要;残留为文档易读性 |
| 5 | C | actExport 硬编码 card.json vs state.cardFile(rescue.mjs:1980) | CONFIRMED(落选) | 运行时只写默认名(:1780),分歧仅手改 state 可达;潜伏不一致,15 名额外值不足 |
| 6 | C | contract.mjs 工具描述缺 acceptance 说明(:181) | REFUTED | inputSchema 属性描述(:204)/SKILL.md/README/CONTRACT 均已文档化;顶层描述省略为外观问题 |
| 7 | C | CONTRACT.md:503 卡片不可改写声明(503) | **CONFIRMED→I-8** | 无后文撤销,同 PR 文档互相矛盾 |
| 8 | A | capture/checkpoint 身份缺 mode 维度(1551) | PLAUSIBLE(落选) | 触发需探针 profile(RELAY_RESCUE_TEST_PROFILES=1);内置 profile 下两模式卡实质相同,良性去重;complete 检查点不可遮蔽 capture(:1497 已证) |
| 9 | A/B | dispatch stale 只看子进程 pid(159) | **CONFIRMED→I-4** | workerPid 无读者;双 worker+覆盖竞态 |
| 10 | A | readJsonl 坏行掩盖半途被杀(161/586) | **CONFIRMED→I-11** | A/B 实测;影响为报告面 |
| 11 | A | 幂等重取抹 receiver 身份(2467) | 同 #1 合并 | — |
| 12 | A | unguarded readFileSync(1516) | CONFIRMED(落选) | contract.mjs:552-563 兜底转 isError(前 4 行栈),非崩溃;错误面降级属打磨项 |
| 13 | A | acceptance 不查文件存在(1384) | REFUTED | 红灯协议本意:test: 允许文件尚不存在,接班者先写失败测试(session.mjs:464/contract:285);常规 session 交接同口径 |
| 14 | A | SQLite sessionLatestTime N+1(73) | **CONFIRMED→I-10** | 规模依赖;聚合查询可替代 |
| 15 | B | profile capabilities 未被引擎消费(512) | **CONFIRMED→I-6** | 与 E5 同项 |
| 16 | B | takeover 继承旧任务不新登记(2371) | REFUTED(设计) | 代码注释(2344)与 spec §11 明示「已有任务从 TASKS 继承」;缺验收硬拒绝(:2388);接管输出显式说明沿用 |
| 17 | B | SQLite 时间仅毫秒,秒值库全灭(295) | **PLAUSIBLE→I-9** | 宿主 schema 依赖;诊断误导加重 |
| 18 | B | previousId 收窄丢失跨代理同签名告警(1632) | REFUTED(设计) | 收窄即本 PR 审计修复项(CHANGELOG「scoped previousId」);task 维度仍在:同任务跨代理链照常;移除的是误链全局兜底(1621-1624 注释) |
| 19 | B | 密钥来源由 fail-closed 改静默脱敏(2369) | REFUTED(设计) | #12 审计注释(2363-2366):脱敏标记显式进入 TASKS 标题告知接手者;writeProtocolFile 闸门保留为兜底(2422-2426);原文仅存本地 0600 目录(改前亦然) |
| 20 | D | 元数据物化 nowIso 非确定性(659) | **CONFIRMED→P-2** | main 既有;PR 修了孪生未修本体 |
| 21 | D | 删除文件 ENOENT 拒绝整快照(828) | **CONFIRMED→I-5** | 注释自认场景仍整体拒绝 |
| 22 | D | state.id 读侧穿越(257) | **CONFIRMED→N-1** | 同 UID 威胁面,nit |
| 23 | D | filePattern 正则未校验(557) | **CONFIRMED→P-1** | 行为 pre-existing;PR 使其显眼 |
| 24 | D | transcript 哈希取自有损解码(705) | PLAUSIBLE(落选) | 副本写入链若经 toString('utf8') 再编码则洞已闭合;触发还需同 UID 改字节;双低概率落选 |
| 25 | D | diff maxBuffer 10MB vs 预算 8MiB(883) | **CONFIRMED→I-7** | 算术成立(全量重写 8MiB→diff≈16MB) |
| 26 | D | surrogate 截断 slice(0,N)(2370/2782) | CONFIRMED(落选) | ES2019 well-formed stringify 不崩;影响=渲染乱码+计数偏差,打磨项 |
| 27 | E | validateCard 不 await 异步适配器(receiver:264) | CONFIRMED(落选) | fn receiver 仅 RELAY_RESCUE_TEST_RECEIVERS=1 可达;生产声明式 spec 走同步通用校验;测试面缺陷 |
| 28 | E | accountAlias 重跑抹除(2476) | 同 #1 合并 | — |
| 29 | E | 自选 native 绕过 nativeResume 门禁(receiver:296/364) | CONFIRMED(落选) | 同 #27:fn-only 路径测试门可达;声明式 spec 恒 fresh |
| 30 | E | receiverFromSpec 丢 entrypoint/version(receiver:199) | CONFIRMED(落选) | 卡片 entrypoint 记 ''(2473);身份不完整非损坏;函数式经展开透传 |
| 31 | E | accountAlias '' 使 ?? 回退失效(receiver:125/394) | 同 #1 合并 | — |
| 32 | E | profile capabilities 死配置(501) | **CONFIRMED→I-6** | — |
| 33 | E | 注册表浅合并混实现与能力(receiver:244) | CONFIRMED(落选) | normalize 期按实现重算能力(:92-97);显式 false 时调用点先查能力 fail-closed;fn-only,潜伏 |
| 34 | E | receiver id 字符集注册/选用不一致(receiver:88) | CONFIRMED(落选) | 选用时报错文案已给出字符集规则(rescue.mjs:2111-2113);config 期缺失属打磨 |
| 35 | F | 三 docs frontmatter 缺 version/created | **CONFIRMED→N-2** | — |
| 36 | F | plan 文档命名/目录偏离(§四.1/§四.2) | 同 #35 合并 | docs/superpowers 布局为先例;R3 宽松不拦 |
| 37 | F | plan status「草案」与 spec「已实现」矛盾 | 同 #35 合并 | — |
| 38 | F | CONTRACT.md 位于 docs 树外(§四.1) | REFUTED | docs-design/CONTRACT.md 为 main 既有追加式契约文件,非 docs 五件套成员;本次仅追加段落,无新增违规 |

## 4. 方法说明与诚实边界

- 26 个独立验证中 15 个由独立子代理完成(其中 3 个含运行时实测复现:#3 takeover 全灭、#10 分类 A/B、#4 双哈希实跑);其余 11 个候选因账号额度耗尽由控制会话按同一 CONFIRMED/PLAUSIBLE/REFUTED 标准读码定裁——均为直接引行号核对,无一凭印象裁决;REFUTED 判定均给出反证行。
- Phase 3 缺口补扫原计划由独立代理执行,额度耗尽后由控制会话对三个第一轮覆盖较薄的区域(rescue-launch-worker 全文、contract.mjs 派发错误路径、takeover 注册/锁区)直接读码,未发现入选项之外的新缺陷;冒烟套件的 setup/teardown 卫生未做系统扫(第一轮 6 角度均未报出,风险低)。
- 严重度口径:`important`=合并前应修(本变更引入或加重);`pre_existing`=既有缺陷、本变更未引入;`nit`=值得修但不阻塞。
- 被否决项里 #13(acceptance 红灯)、#16(任务继承)、#18(previousId 收窄)、#19(密钥脱敏)均为**本 PR 内有记录的设计裁决**——审计确认其已如实文档化,不构成回归。

## 5. 建议处置顺序

1. 合并前修复:I-1 / I-2 / I-3 / I-4(身份一致性与派发安全)。
2. 随后一批:I-5 / I-6 / I-7 / I-11 + P-1/P-2(快照与发现面的行为修正,多为小改动)。
3. 文档同步:I-8(CONTRACT.md:503)与 N-2(frontmatter)可一次改齐。
4. 挂账跟踪:I-9 / I-10(SQLite 量纲与聚合查询,建议随下一个使用方任务处理)。
5. 落选打磨项(§3 落选栏)不阻塞合并,建议记入 TASKS 待办区。

## 6. 变更记录

- 2026-12-03 v1.0:首版;审计范围 `main...relay/T087`(PR #13),15 项入选 + 38 项全候选裁决落盘。

## 7. 首轮修复记录(2026-12-03)

首轮对 15 项发现均有改动。独立复验确认其中 6 项仍有缺口，并发现 1 处相邻的版本记录不一致。后续修复见 §8。

| 发现 | 修复方式 | 位置 |
|---|---|---|
| I-1 身份降级 | 同 model 幂等重取且未指定 receiver 时保留上一次身份;accountAlias/entrypoint 按 priorReceiver 继承;空串视为未提供,回退卡片已记录别名 | `src/engines/rescue.mjs`、`src/engines/rescue-receiver.mjs` |
| I-2 锚点非原子 | 两阶段锚点:先写 `cardPendingSha256` → 写卡片 → 提交 `cardSha256`;读方接受任一锚点;卡片写失败回滚预写锚点 | `src/engines/rescue.mjs` |
| I-3 注册表全灭 | 注册表逐条隔离(错误收集到非枚举 `errors`);目标 receiver 非法时回传该条目诊断,其余条目不影响接管 | `src/engines/rescue-receiver.mjs`、`src/engines/rescue.mjs` |
| I-4 派发竞态 | 判活纳入 `workerPid`(子进程死、worker 活 → 不判 stale);worker 终态写入按 `startedAt` 所有权围栏;新增混合 pid 回归用例 | `src/engines/rescue.mjs`、`src/engines/rescue-launch-worker.mjs`、`scripts/smoke-rescue-baseline.mjs` |
| I-5 删除文件阻断快照 | 按 porcelain XY 识别删除/重命名旧路径,`expectedMissing` 跳过内容扫描;其余 stat 失败保持 fail-closed | `src/engines/rescue.mjs` |
| I-6 能力声明失效 | `capabilities.liveness=false` 不探针;`discover=false` 不扫描且 scan 输出说明;`export=false`(仅非 transcriptless)不落副本并写入卡片警告 | `src/engines/rescue.mjs` |
| I-7 diff 预算 | `gitRun` 支持 `opts.maxBuffer`;快照 diff 按内容预算×4 放宽 | `src/util.mjs`、`src/engines/rescue.mjs` |
| I-8 CONTRACT 失真 | 改写 :503 为「改写卡片 + 重锚 + 两阶段提交 + handoff.json 失效」 | `docs-design/CONTRACT.md` |
| I-9 SQLite 量纲 | `toEpochMs`:数值 <1e12 视为秒,统一按毫秒解释 | `src/engines/rescue-sqlite-profile.mjs` |
| I-10 N+1 查询 | 语句只 prepare 一次;`match` 过滤前移到逐会话时间查询之前 | `src/engines/rescue-sqlite-profile.mjs` |
| I-11 分类顺序 | `pendingToolUse` 先于 `parseIssues`;坏行作为附加证据保留 | `src/engines/rescue.mjs` |
| P-1 正则笔误 | `filePattern` 注册期 try/catch;描述符逐条隔离,scan 输出被跳过的声明 | `src/engines/rescue-profiles.mjs`、`src/engines/rescue.mjs` |
| P-2 时间兜底 | 元数据物化缺时间字段回退固定 `EPOCH_ISO`(同 SQLite 孪生口径) | `src/engines/rescue.mjs` |
| N-1 读侧路径 | `state.id`/`previousId` 拼路径前过 `isSafeId`;`state.id` 与目录名不一致判 corrupt | `src/engines/rescue.mjs` |
| N-2 文档头 | 三份文档补 `version`/`created`;plan 状态改为已实现 | `docs/04-test/14-*`、`docs/superpowers/specs/02-*`、`docs/superpowers/plans/2026-12-02-*` |

附带环境性修复:`relay_init` 的 bare 探测改为 `-c safe.bareRepository=all` 的只读询问——新版 git 的 `safe.bareRepository=explicit` 会让探测 128 退出,原实现会把 bare 仓库误判为普通目录并继续写骨架(`src/engines/bootstrap.mjs`)。

验证:`npm test` 41 套全绿(EXIT 0,含新增 `scripts/smoke-rescue-audit-fixes.mjs` 9 条断言、baseline 混合 pid 用例、profile-contract 同步异步/隔离语义);纯元数据来源的物化副本仍保留。

## 8. 复验发现与修复(2026-12-03)

| 发现 | 修复与验收 |
|---|---|
| I-2 连续中断 | 预写时把锁内已复核的磁盘字节哈希提升为正式锚点。测试在第一次换卡后及第二次换卡前退出，下一次 `show` 和 `takeover` 均能恢复。 |
| I-4 存活 worker 的超龄占位 | 先检查 `workerPid`，再判断尚未发布或已退出的子进程。占位超龄且 worker 存活时，`report` 保留派发权。 |
| I-6 探针门禁 | 共享探针入口统一处理 `liveness:false`。测试覆盖 `scan`、`capture`、`show`、`takeover`，探针调用数为零。 |
| I-7 大文件删除 | 单次 `git ls-tree` 统计变更路径的旧 blob 大小，纳入 diff 输出缓冲估算。测试删除 35 MiB 的已跟踪文本并修改一个小文件，快照包含两处变更，并覆盖目录替换为普通文件。 |
| I-10 SQLite 无过滤发现 | 通过窗口函数一次查询取得所有会话的末条消息，保留按会话查询用于定向发现和窗口函数不可用时的回退。测试验证同序号按 ID 排序、数值会话 ID 与文本消息键匹配、秒时间戳、库文件 mtime 兜底和窗口查询回退。 |
| P-1 扫描诊断 | 将来源注册表的错误传入 `actScan`，坏正则的描述符出现在扫描诊断中。 |
| 相邻的 receiver 版本不一致 | 同 model、同 receiver 省略版本时，状态沿用已记录版本。旧状态若已缺失版本，从同一接手身份的已校验卡片恢复。 |

## 9. 变更记录(修订)

- 2026-12-03 v1.1:追加首轮修复记录。
- 2026-12-03 v1.2:记录独立复验的 6 处缺口与 1 处相邻不一致，补充第二轮修复及验收。
