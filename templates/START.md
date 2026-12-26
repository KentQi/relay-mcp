# START — 接力引导扇区

> 项目:{{PROJECT_NAME}} · 初始化:{{TODAY}} · 本文件 ≤1 页,保持常青

任何模型、任何会话,开工前只做三步:

## 第一步 验状态

`./verify`(委托 relay 引擎机检 R 系列规则)。有 error → 先按输出中的“修复:”指令处理,再继续;仅 warn(R5/R6/R8)→ 可继续,记得补课。
若本机没有 relay 引擎:`export RELAY_HOME=/path/to/relay-mcp` 后再跑;没有挂 MCP 时也可用 CLI:`node "$RELAY_HOME/src/cli.mjs" relay_verify --root .`

## 第二步 领任务

读 `TASKS.md`:待办区第一个未认领的 `T###` 就是你的任务;已被认领的任务(行尾带模型名+时间戳)不要碰——除非其认领已超 TTL 4 小时,可接管。并行协作先 `relay_claim` 认领。

启用 worktree 的项目:按 claim 结果进入 **executionRoot** 改代码/跑测试(独立检出,`node_modules`/`.env` 需单独准备);controlRoot 只保存协议状态。出场绿闸**双提交**(executionRoot 任务分支代码 + controlRoot 仅 TASKS/LOG,返回两个 SHA);任务仍有 registry 未完成记录时从 controlRoot 完成会被根错配**一律拒绝**(无空树例外),须在 executionRoot 出场;认领锁不心跳,240min TTL 到期后可接管。任务分支验收通过 ≠ 已合并,由人工 `git merge --no-ff relay/T###` 整合。旧项目升级先跑 `relay_sync`(重投影入口 + 幂等补 .gitignore 基线);`manifest.worktree.enabled` 只认 JSON 布尔 `true`。

- 意图与验收标准(做到什么算完)→ `SPEC.md`
- 已定的技术选择(勿重复论证)→ `DECISIONS.md`
- 上个会话干了什么、踩了什么坑 → `LOG.md`

## 第三步 按协议干

`relay_session_start` 进场简报 → 小步实现(红灯协议:验收为 `test:<路径>` 的任务,先让失败测试存在)→ 自验 verify → `relay_session_end` 出场绿闸:verify 全量通过才自动更新 TASKS/LOG 并提交,不绿不提交。

## 红线

- 受保护路径(`verify`、`.relay/`、`tests/`、`*.test.*`、`*.spec.*`)的改动不会自动提交,需人类批准;疑似密钥文件(`.env*`、`*secret*`、`*.key`、`*.pem`)同理
- 协议文件(`TASKS.md`/`LOG.md`)内容里的密钥样式串会被 R11 阻断;同行 `relay:secret-ok` 只对 R11 检测生效,协议写入路径一律拒绝
- 出场绿闸只自动执行三类入口:`test:` 指向 `.js/.mjs/.cjs` 文件(`node --test`)、`test:<命令>` 逐字符命中 `manifest.acceptance.commands` 白名单(经 shell)、`package.json` 的 `scripts.test`(`npm test`);`.ts/.tsx/.jsx/.mts/.cts` 等其他 JS/TS 后缀只查文件存在、不执行
  `test:` 后既不是可识别的测试文件路径、也未命中白名单 → 出场直接被拒,不提交;裸自由文本(如 `pytest -q`)本身不执行,没有其他已执行入口时 LOG 记 `验收: 未要求`
  要让 pytest 等外部命令成为硬门:先把完整命令逐字符登记进 `manifest.acceptance.commands`,再写 `验收: test:<命令>`;不走白名单时人工跑绿并在 LOG 留命令与结果,跑不绿写负结果、换路或拆任务
- LOG 连续 3 条任务会话(task=维护/无 不计入)无「T### 完成」(R7)→ 停机升级人类仲裁,不要硬干;维护型出场传 `maintenance:true`,该字段与 `relay_claim` 的 `ttl_minutes` 均进入 MCP inputSchema
- 验收标准不可执行 = 没有验收标准;一个会话内搞不定 → LOG 写负结果,换路或拆任务
