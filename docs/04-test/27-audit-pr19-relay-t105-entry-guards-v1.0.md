---
title: "PR #19 · relay/T105 主模块入口守卫多专家原子级审计"
version: "1.0"
status: 离线审计完成
created: 2026-12-30
---

# PR #19 · relay/T105 主模块入口守卫多专家原子级审计

**审计对象**　[PR #19](https://github.com/KentQi/relay-mcp/pull/19)「统一主模块入口守卫并修复模板 preset 启动入口」
**分支 / Head**　`relay/T105` @ `62d13117b47b657866502407689bc4d3d68ee335`
**Base**　`62d1311^`（PR 已合并，`git merge-base origin/main relay/T105` 已等于 Head，故基线取父提交）
**合并提交**　`13a73aa`（Merge relay/T105）；控制面提交 `e638a1a`（仅 `LOG.md` + `TASKS.md`）
**变更规模**　21 文件，+1636 / −222
**审计日期**　2026-12-30
**审计模式**　只读审计：未修改任何被审文件、未提交、未推送（仓库工作树仅余他人 T106 认领改动 `M TASKS.md`）

---

## 1. 结论摘要

| 结论 | 内容 |
|---|---|
| 可否合并 | **已合并且方向正确**。核心改动关闭了一个**可复现的真假绿**，F1–F4 四条验收承诺均有真实进程级回归覆盖 |
| 缺陷计数 | **P0 0 · P1 4 · P2 21**（另有 2 条「既有实现缺陷」仅披露，不计入本次变更引入） |
| P1 摘要 | ①测试基建泄漏（`makeHostFixture` 失败残留整棵 fixture 仓库）；②Windows 启动修复在 CI 中零覆盖却已写进 CHANGELOG；③legacy 回退分支在所有受支持 Node 上不可达，验收用例只在合成对象上验证它；④PR body 的「relay_verify PASS 12 · WARN 0」是控制根口径，PR 头实为 PASS 11 · WARN 1 |
| P2 聚类 | ①三份 `isMain` 实现无等价性护栏；②同一 PR 内「产品侧清洗做全、脚本侧清洗做半」，仓库自身 `node --test` 门禁仍可被 `NODE_OPTIONS` 的 name-pattern 掏空；③新增代码 12 个分支零覆盖（5 个死代码），且「125/125」不是稳定不变量；④协议账本滞后（T106 未结账、main 两次 CI 红） |
| 未验证 | 完整 `npm test`、会话恢复 11/11、协作宿主 26/26、Node 22/24 运行期、Windows 路径行为（详见 §7） |

---

## 2. 审计范围与方法

**范围**：`git diff 62d1311^ 62d1311`（21 文件）——主模块入口判定、`NODE_OPTIONS` 验收清洗、Node preset 模板、协作宿主 fixture、CI/冒烟用例。

**方法**：**7 个独立角度专家并行审计**（各自独立取证、互不共享结论），主代理只做汇总、回查与裁决，并独立复核关键机制。

| # | 专家角度 | 负责面 | 结论 |
|---|---|---|---|
| E1 | 主模块入口判定语义 | `src/main-entry.mjs`、两份内联副本、6 个调用点、eval 判定、`import.meta.main` 版本边界 | PASS（2 条 P2） |
| E2 | NODE_OPTIONS 词法与清洗 | `src/node-options.mjs`、清洗逻辑、可绕过性、选项表完整性 | PARTIAL（1 条 P2；假绿面证明不可达） |
| E3 | 验收执行路径与防线闭合 | 三条验收路径、全仓子进程创建点、H-A 防线 | PASS（2 条 P2） |
| E4 | 测试可信度与假阳性 | 3 个新增/大改测试文件 + V8 分支覆盖 + 变异测试 | PARTIAL（2 条 P1 + 7 条 P2） |
| E5 | CI / 发布打包一致性 | `ci.yml`、`smoke-ci-workflow.mjs`、`package.json files`、CHANGELOG 断言 | PARTIAL（1 条 P1 + 3 条 P2） |
| E6 | 进程回收与 gate 用例清单 | fixture 失败回收、临时目录生命周期、gate 清单逐字比对 | PARTIAL（1 条 P1 + 4 条 P2） |
| E7 | 协议与事实一致性 | TASKS/LOG/DECISIONS 的 R1–R13 合规、PR body 断言逐条核对 | PARTIAL（2 条 P1 + 6 条 P2） |

**主代理独立复核**：Node 真实 `NODE_OPTIONS` 行为、`import.meta.main` 版本边界、`node --help` 选项表、CI 实际执行链、gate 清单双向比对、生产 `runCmd` 红绿判定、`relay_verify` 实跑、CHANGELOG 与 PR body 断言逐条回查代码与测试。

---

## 3. 测试执行结果

### 3.1 关于「pytest 用 xdist 模式」

本仓库**没有 Python 测试**：`git ls-files` 中 `.py` 文件数 = 0，无 `pytest.ini` / `pyproject.toml` / `tox.ini` / `requirements*`。实测：

```
$ python3 -m pytest -n auto -q
bringing up nodes...
no tests ran in 34.63s        # pytest 退出码 5（无测试可收集）
```

环境具备 `pytest 8.3.4` + `xdist 3.8.0`，但没有可 xdist 的测试目标。因此把「并行提速」落到**本仓库真实的测试形态**：Node 冒烟套件各自是独立进程 → 改并发执行（8 路并发 + 单套件 900s 看门狗），驱动脚本见 `out/pr19-audit/run-parallel-suites.sh`。

> 副作用已清理：pytest 首次在仓库根运行留下的 `.pytest_cache` 曾触发 `relay_verify` R2 ERROR，已移除并复验（R2 恢复 PASS 10 · WARN 0 · ERROR 0）。

### 3.2 并发执行结果（连跑两轮，结果一致）

| 套件 | 退出码 | 耗时 | 结论 |
|---|---|---|---|
| `node scripts/validate-plugin.mjs` | 0 | <1s | ✅ 合规 0 fatal |
| `node scripts/smoke-budget.mjs` | 0 | <1s | ✅ 46 通过 / 0 失败 |
| `node --test scripts/smoke-ci-workflow.mjs`（`RELAY_SKIP_FULL_GATE=1`） | 0 | 1–2s | ✅ 26 通过 / 1 跳过 / 0 失败 |
| `node scripts/smoke-entrypoints.mjs` | 0 | 3–5s | ✅ **125 通过 / 0 失败**（与 PR body 的 125/125 一致） |
| `node scripts/collab-gate-cases.mjs` | 2 | <1s | ✅ 预期：缺 `--write` 打印 usage |
| `node scripts/smoke-session-recovery.mjs` | 1 | 2–4s | ⚠️ 沙箱限制（见 3.3） |
| `node scripts/smoke-collab-host.mjs` | 1 | 9–13s | ⚠️ 沙箱限制（见 3.3） |
| `node scripts/smoke-collab-gate.mjs` | 1 | 48–68s | ⚠️ 沙箱限制（见 3.3） |

### 3.3 三项失败的归因：审计沙箱写权限，不是 PR 缺陷

三项失败在**串行复跑**下同样失败（排除并发干扰）；根因是审计沙箱禁止写入 macOS 系统临时目录：

```
# smoke-collab-gate.log
Error: git init -q failed: git: error: couldn't create cache file
'/var/folders/5w/.../T/xcrun_db-gQcZwijk' (errno=Operation not permitted)

# smoke-collab-host.log
code: 'EPERM', syscall: 'mkdir',
path: '/private/tmp/relay-ipc-dbf226aa/p-dbf226aa/ca08c220'
```

探针复现同一限制：`node` 在 `os.tmpdir()`（被沙箱改写为 `.../mcode-sandbox/runtime-.../session-...`）内可写，但 `platformTemporaryDirectory()`（先删 `TMPDIR`）回落到的 `/var/folders/...` 与 `/private/tmp` 被拒写；`git commit` 亦被拒 → `smoke-session-recovery.mjs` 新增用例第 147 行 `git rev-parse HEAD` 报 “not a git repository”。

**结论**：是审计环境限制，**不能记为 PR#19 的缺陷**，也**不能据此宣称它们通过**。

### 3.4 并行化注意事项

`LOG.md` 的 T105 完成条目已记录同类负结果：
> 「并行运行 smoke-collab-host 与其他 Node 测试会触发 writer_coverage_unknown；串行复跑 26/26 通过。」

加上 `scripts/smoke-autoupdate.mjs` 第 15 组「合并前预留预算不足」用例本身**时序敏感**（注入 3s 慢 git shim，预算 5000ms），并发跑会显著放大其 flake 概率（E7 复核：该断言在 `smoke-autoupdate.mjs:515-535`，**不在** `smoke-budget.mjs`）。**建议**：只并发彼此无共享状态的套件，涉及 fixture / gate / autoupdate 的保持串行。

---

## 4. 发现明细

**严重度口径**：P0 = 会产出错误结论 / 破坏数据 / 发布事故；P1 = 明确缺陷或「本次承诺未兑现」；P2 = 健壮性、可维护性、覆盖缺口。

汇总：**P0 0 · P1 4 · P2 21**

### 4.1 P1 级

#### [P1-1] `makeHostFixture` 失败时只回收 `home`，`root` 整棵 fixture 仓库永久残留

- **位置**：`scripts/smoke-collab-host.mjs:325`（`await removeTempTreeAfterFailure(home, error)` 只清 `home`）；20 处调用点（`:857, :1041, :1155, :1176, :1261, :1273, :1307, :1346, :1406, :1544, :1601, :1688, :1791, :2041, :2077, :2160, :2188, :2197, :2233, :2404`）把 `makeRoot()` / `makeHostFixture()` 写在 `try {}` **之外**
- **触发**：`makeHostFixture` 内任一步抛错（写 stub 二进制、写 `collab-host.json`、`chmod`、磁盘满、`TMPDIR` 权限异常）
- **影响**：抛错时尚未进入 `try/finally`，`root` 这棵完整 git fixture 仓库（`.git` + `.relay` + AGENTS/LOG/TASKS）无人回收，永久留在 `os.tmpdir()`；CI 上同一用例反复失败会持续堆积。PR 新增的 gate 用例只覆盖 `makeRoot` 的清理，没有覆盖 `makeHostFixture`
- **证据**（E6 用 `--import` 预加载 patch `node:fs/promises.writeFile` 注入故障，未改动仓库文件）：
  ```
  === BASELINE (no injection) ===   ℹ pass 1   []
  === INJECTED (makeHostFixture write fails) ===
  ℹ pass 0 / ℹ fail 1
  Error: INJECTED write failure for codex-fixture
  ["relay-collab-host-mode-1XZdeC"]        ← 只剩 root，home 已删
  --- relay-collab-host-mode-1XZdeC
  .  ..  .git  .relay  AGENTS.md  LOG.md  TASKS.md
  ```
- **修复方向**：把 `makeRoot`/`makeHostFixture` 调用移入 `try`，失败分支同时回收 `root`；并给 `makeHostFixture` 补一个可注入失败点与对应 gate 用例
- **来源**：E6

#### [P1-2] Node preset 的 Windows 启动修复在 CI 中零覆盖，而 CHANGELOG 对「Windows 路径」做了无证据断言

- **位置**：`.github/workflows/ci.yml:64-66`（`Core regression suite` 整段被 `if: runner.os != 'Windows'` 排除）、`.github/workflows/ci.yml:46`（Windows 矩阵项）、`templates/presets/node/src/index.js:12-31`（本次修复）、`scripts/smoke-entrypoints.mjs:560-604`（唯一执行 preset 入口的用例）
- **触发**：本次把 preset 入口判定从 `import.meta.url === \`file://${process.argv[1]}\`` 换成路径比较；旧实现在 Windows 上必然失配（`file://C:\\repo\\src\\index.js` vs `file:///C:/repo/src/index.js`），这正是 TASKS.md:25 写明的「F4 特殊路径、symlink 与 **Windows 启动失效**」
- **影响**：唯一执行 preset 入口的 `smoke-entrypoints.mjs` 属 `test:core` 末条，而 CI 的 `test:core` 步骤整段排除 Windows；Windows 矩阵只跑 `scripts/smoke-windows-core-feasibility.mjs`，该套件虽用 `preset: 'node'` 建了项目（`:487`、`:1046`）却**从不执行生成的入口**（主代理复核：该文件 `index.js` 命中数 = 0）→ Windows 修复若失效，CI 全绿也发现不了
- **证据**：
  ```
  $ grep -rn 'smoke-entrypoints' .github/workflows/      → 0 命中
  $ sed -n '64,71p' .github/workflows/ci.yml
    - name: Core regression suite
      if: runner.os != 'Windows'
      run: npm run test:core
  $ grep -c "index.js" scripts/smoke-windows-core-feasibility.mjs
  0        ← 只建 preset 项目，从不跑它生成的入口
  ```
- **修复方向**：在 Windows job 单跑 `node scripts/smoke-entrypoints.mjs`（该脚本已对无符号链接特权做 skip 降级），或在 `smoke-windows-core-feasibility.mjs` 补一条「运行生成的 `src/index.js` 并断言输出 `… ready`」
- **来源**：E5（主代理复核确认）

#### [P1-3] `isMainEntry` 的 legacy 回退分支在**所有受支持 Node 上不可达**，且两份随包发布副本零运行时覆盖、无一致性校验

- **位置**：`src/main-entry.mjs:19-38`（第 19 行 `if (typeof importMeta?.main === 'boolean') return importMeta.main;`）、`scripts/smoke-entrypoints.mjs:732-806`（8 条「legacy 回退」探针）、`scripts/validate-plugin.mjs:349-366`（随 npm 包发布的内联副本）、`templates/presets/node/src/index.js:12-31`（随用户项目发布的内联副本）、`.github/workflows/ci.yml:42`（矩阵 `node-version: 22` → 最新 22.x）
- **触发**：Node 官方文档 `import.meta.main` = **Added in v24.2.0, v22.18.0**，类型恒为 boolean → 在 Node 22.latest / 24 / 26 的**每一个真实进程**里第 19 行都直接返回，legacy 分支（eval 识别、realpath 比对、`argvEntry === '-'` 判定）一次都执行不到
- **影响**：①symlink/eval/stdin 的判定实际由 Node 权威实现决定，**自研 legacy 逻辑即使写错 CI 也不会红**——F 段那 8 条断言只在合成对象 `{url}` + 手写 `execArgv` 上验证函数自洽；②而 `engines.node: ">=22"` 允许 22.0–22.17 用户走 legacy 分支，且他们拿到的是**两份无人测试、无一致性校验**的复制代码，拷贝漂移不会被任何用例发现；③CHANGELOG 摘要里的「统一」被夸大——同一判定逻辑实际有 3 份（5 个调用点已改用共享 helper）
- **证据**（E4 用 `NODE_V8_COVERAGE` 跑 `smoke-entrypoints.mjs`，73 个子进程区间合并）：
  ```
  # src/main-entry.mjs 区间覆盖
    L19-21  maxCount=0  inProcs=42  :: return importMeta.main;   ← 42 个真实进程全部在此返回
    L22-38  maxCount=0  inProcs=42  :: return false; | isEvalInvocation(...) …
    L22-22  maxCount=7  inProcs=1   :: return false;              ← 仅 1 个合成探针子进程走过 legacy
  nodejs.org/api/esm.html : #### import.meta.main — Added in: v24.2.0, v22.18.0 — Type: boolean
  ```
- **修复方向**：要么在 CI 增加**无** `import.meta.main` 的运行时（`sqlite-boundary` 作业已有 `node 22.0.0` 矩阵可复用）跑 `smoke-entrypoints.mjs`，要么删掉 legacy 分支、只依赖 `import.meta.main` 并把 `engines.node` 提到 `>=22.18`；同时补一条「三份实现在同一组输入上输出一致」的断言（`validate-plugin.mjs` 可直接 `import '../src/main-entry.mjs'`——`package.json files` 已含 `"src/"`，其「零依赖自包含」理由不成立；模板那份自包含合理，但需注释标注同源）
- **来源**：E4（E1、E5、E7 各自从语义、打包与「统一」措辞角度印证同一根因）

#### [P1-4] PR body 的「relay_verify 全量检查：PASS 12、WARN 0、ERROR 0」是控制根口径；PR 头实为 PASS 11 · WARN 1 · ERROR 0 · SKIP 1

- **位置**：PR#19 body「验证」段第 2 条；`src/engines/verify.mjs:291-313`（checkR5）、`:553-747`（checkR10）
- **触发**：在 PR 头 `62d1311` 的检出上执行 `node src/cli.mjs relay_verify --json '{"root":".","full":true}'`
- **影响**：评审者据此认为「零 WARN 的全量绿灯」，但 PR 头本身存在 **R5 WARN**（双根模型下的必然 WARN，见 §4.5）；该数字未披露 1 个 SKIP（R8 无 format 工具链），且与 `LOG.md:5` 自记的「PASS 15」口径不同（LOG 用出场闸门 `runChecks + runTaskTreeChecks` 计数，PR body 用 `relay_verify` 单命令计数）——两个数并存但无人对账
- **证据**（E7 实测三个测量点）：
  ```
  # PR 头 62d1311 全量
  | R5 | WARN | 最近一次提交触碰 src/engines/collab/… 但未同步 TASKS.md/LOG.md(原子性缺口) |
  | R8 | SKIP | 未检测到 prettier/eslint/format 脚本,不强加工具链 |
  **汇总**: PASS 11 · WARN 1 · ERROR 0 · SKIP 1

  # 控制面提交 e638a1a 全量（relay/T105 为本地分支 → R10 可定位 fact sha）
  | R5 | PASS | 最近一次提交原子性合规(代码前缀:src, lib, app) |
  **汇总**: PASS 11 · WARN 1 · ERROR 0 · SKIP 1

  # 合并提交 13a73aa（主仓库实测）
  **汇总**: PASS 11 · WARN 0 · ERROR 0 · SKIP 2   ← R5 因 merge 提交而 SKIP
  ```
  即「PASS 12」只在**控制根**成立；合并后 main 实测是 PASS 11。
- **修复方向**：PR body 注明测量点（控制根 / PR 头 / 合并后）与 SKIP 项；LOG 与 PR body 的 PASS 计数口径在协议里对齐
- **来源**：E7

### 4.2 P2 级（测试基建与门禁）

| # | 发现 | 位置 | 触发 → 后果 | 修复方向 | 来源 |
|---|---|---|---|---|---|
| P2-1 | `terminateFixtureHost` 只杀直系子进程，detached 孙进程存活却返回「已回收」 | `scripts/smoke-collab-host.mjs:742-773`（`child.kill(signal)`，从不 `process.kill(-pid)`）；孙进程来源 `registry.mjs:172`、`codex-app-server.mjs:323`、`claude-permission-host.mjs:423`、`jsonl-rpc.mjs:595` 均 `detached: true` | fixture 启动失败路径 → detached 孙进程成孤儿，而函数返回 `true`（谎报状态） | POSIX 改用 `process.kill(-child.pid, signal)` 杀进程组，或返回值降级为「仅直系子进程已终止」 | E6 |
| P2-2 | POSIX 上 `removeTempTree` 不重试，清理失败被静默吞掉 | `scripts/smoke-collab-host.mjs:183-196`（`maxRetries: win32 ? 5 : 0`）；`removeTempTreeAfterFailure` 仅把清理异常挂到 `error.cleanupError` 后 rethrow 原错误 | `rm` 抛 EBUSY/EPERM → 目录残留且无任何日志（主代理复核：**不存在误判通过路径**，原错误必抛） | 吞掉清理异常时输出告警，或把 `cleanupError` 提升为独立断言项 | E6 |
| P2-3 | `isMainEntry` 为 false 时 fixture 静默 exit 0，父进程错误信息无法区分 | `scripts/fixtures/collab/official-host-process.mjs:39`、`scripts/smoke-collab-host.mjs:822-824` | `process.send` 存在但入口判定失败 → 子进程 46ms 内静默退出，父进程报「exited before readiness: 0」（E6 实测：**不会挂死**） | 入口判定失败时回传明确消息或以非 0 退出 | E6 |
| P2-4 | 仍有 5 处 spawn 点把 `process.env` 原样下传，preserve-symlinks 类 flag 仍会渗入子进程 | `scripts/collab-gate-cases.mjs:23`、`src/engines/collab/coordinator.mjs:5399-5402`（`daemonEnv`，生产路径）、`src/engines/collab/host.mjs:1283`（生产路径）、`src/engines/rescue.mjs:401`、`scripts/smoke-collab-host.mjs:1620` | 仓库被 symlink 部署 + 环境带 `NODE_OPTIONS=--preserve-symlinks-main` → 子进程按 symlink 目录解析相对导入而崩溃（E6 已构造 `ERR_MODULE_NOT_FOUND` 复现） | 生产路径的 `daemonEnv`/`baseEnv` 同样剔除 preserve-symlinks 类 flag | E6 |
| P2-5 | `RELAY_SKIP_FULL_GATE` 是无守卫、无文档的静默降级逃生口；且缺少「CI 不得设置」的契约测试 | `scripts/smoke-ci-workflow.mjs:1256-1260`（新增开关）vs `:1136-1140`（既有 `CI does not set the internal Node test context` 契约） | 环境里存在该变量 → `node --test` 记为 **skipped 且退出 0**，完整 gate 这道硬门禁变软。**今日 CI 不受影响**（全仓只有读点无设置点；完整 gate 在 `ci.yml:215-219` 独立执行一次）。但后续任何人把它写进 workflow，现有契约测试不会报错 | 加 `if (process.env.GITHUB_ACTIONS === 'true') throw` 之类拒绝；并补一条与 `NODE_TEST_CONTEXT` 同形的「CI 不得设置」断言 | E5 + 主代理 |
| P2-6 | 「125/125」不是稳定不变量：skip 不参与退出码，符号链接不可用时整套 symlink 覆盖静默消失 | `scripts/smoke-entrypoints.mjs:835`（`process.exitCode = fail === 0 ? 0 : 1`，skipped 不计）、skip 出口 15 处（`:139-146`、`:225`、`:263`） | `makeFileLink`/`makeDirLink` 返回 false（Windows 无符号链接权限）→ PR 的核心覆盖（symlink 启动）整段被 skip，用例数从 125 掉到约 105，**CI 仍绿**。PR body 的「125/125」只是一次本机执行的计数 | 结尾断言「关键用例必须实际执行」（如 symlink 场景计数 > 0），否则判失败；或把 skip 直接计为 fail | E4 |
| P2-7 | session-recovery 新增第二段用例的 NODE_OPTIONS 取值与旧实现完全等价，不具鉴别力 | `scripts/smoke-session-recovery.mjs:130-166`（NODE_OPTIONS = `--title="a\"b" --test-only`）；对照实现 `src/engines/session.mjs:245-256` | 旧实现（`split(/\s+/) + 正则过滤`）与新实现对该输入产出**完全相同**的 NODE_OPTIONS → 该段只能防未来 tokenizer 回归，**不能证明本次改动有效**（第一段新增用例 `--test_skip_pattern foo` 才真正区分新旧） | 换成能区分新旧实现的取值，或在用例注释中明确它只防回归 | E4 |
| P2-8 | 宿主入口探针依赖固定 250ms/8000ms 计时；且在仓库 `scripts/` 内留下 pid 软链接触点 | `scripts/smoke-entrypoints.mjs:303`（`sendTimer`）、`:324`（`}, 250);`）、`:329`（`}, 8000);`）、`:225`/`:263`（别名写在 `scripts/` 与 `scripts/fixtures/collab/`）、清理只在 `:826-834` 的 `finally` | ①子进程启动慢于 250ms（IPC 未 connected）或慢于 8s → **假失败**；②进程被 SIGINT / CI 超时杀死时 `finally` 不执行 → `scripts/.smoke-entry-gate-<pid>.mjs`、`scripts/fixtures/collab/.smoke-entry-host-<pid>.mjs` 留在工作树，污染 `git status` 并影响结构/公开性检查（E2 在本审计中实际观察到该残留文件） | 别名软链统一放到 `tmpRoot`（不写仓库），probe 改为等待 `child.connected` 事件而非固定 250ms | E4 |
| P2-9 | `checkImportPurity` 的 5 个子用例中 1 个对旧守卫无鉴别力，另 2 个靠「旧实现崩溃」而非「主程序未执行」通过 | `scripts/smoke-entrypoints.mjs:87-135`（子用例清单 `:104-122`） | `'-e 导入无位置参数'`（此时 `process.argv[1]` 为 undefined）在旧守卫下同样通过 → 对 eval 守卫无鉴别力；`'-e 导入不可解析位置参数'` 与 `'标准输入导入'` 抓住旧实现是因为旧代码 `realpathSync` 抛未捕获异常导致退出码非 0，而非「主程序未执行」——断言语义与用例标签不一致，失败时可读性误导排障 | 删掉冗余的无位置参数项；把「导入不执行主程序」统一到 stdout 断言而非退出码 | E4 |
| P2-10 | `rebuildNodeOptions` 的四个前置守卫分支零覆盖，且实际是死代码 | `src/node-options.mjs:38-41` | 两个调用方（`src/engines/session.mjs:224-226`、`scripts/fixtures/collab/node-options-env.mjs:18-20`）都在调用前自行判空并提前 return → 这四行永不执行；一旦有人删掉调用方的前置判断，行为变化不会被任何用例捕获（E4 覆盖取证：L38/L39/L40/L41 `maxCount=0`） | 删除调用方与被调用方的重复守卫（二选一），或补 4 条直接调用 `rebuildNodeOptions` 的用例 | E4 |
| P2-11 | `tokenizeNodeOptions` 的「双引号内末尾悬空转义」分支零覆盖——正是文件头注释声明的行为 | `src/node-options.mjs:17`（行为声明在 `:3` 注释） | 输入以 `\` 结尾且引号未闭合（如 `--title="a\`）→ 注释承诺的「返回 null、原样交给 Node 报错」从未被验证；现有用例 `'双引号内末尾转义引号未闭合原样保留'`（`--title="a\"`）走的是 `inQuotes` 判定（第 31 行），**未触及第 17 行**（E4 覆盖取证：L17 `maxCount=0`、L31 `maxCount=3`） | 补一条以反斜杠结尾的输入，断言 `tokenizeNodeOptions` 返回 null 且原样透传 | E4 |
| P2-12 | `sanitizeAcceptanceNodeOptions` 的三个分支零覆盖，其中 `L229` 是死代码 | `src/engines/session.mjs:225-226`、`:229`、`:235-236` | ①「未闭合引号原样交给 Node」这条与安全相关的行为无覆盖（L225/L226 `maxCount=0`）；②`if (!keep[index]) continue;`（L229）因 `index += 1` 已跳过被消费的值 token 而**永不可达**，是死代码；③「下一个 token 以 `--` 开头时不得吞掉」这一保护分支从未被验证（现有 20 条用例的下一个 token 全是普通值） | 补 4 条 NODE_OPTIONS 用例（未闭合引号 / 纯空白 / `--test-name-pattern --require x` / 串尾选项），并删除 L229 死代码 | E4 |

### 4.3 P2 级（实现正确性与注释）

| # | 发现 | 位置 | 触发 → 后果 | 修复方向 | 来源 |
|---|---|---|---|---|---|
| P2-13 | 仓库**自测侧**新增的清洗器只剥离 preserve-symlinks，`node --test` 门禁仍可被 `NODE_OPTIONS` 的 name-pattern 掏空（零断言执行 → 假绿） | `scripts/fixtures/collab/node-options-env.mjs:22-32`（新增文件）、`scripts/smoke-collab-gate.mjs:58-63`、`scripts/smoke-collab-host.mjs:636/780/1009`、`scripts/smoke-ci-workflow.mjs:1107/1288`、`scripts/smoke.mjs:74`、`scripts/e2e-collab.mjs:1223/2802/5645` | `NODE_OPTIONS='--test_name_pattern=zz_no_such_test' node --test scripts/smoke-ci-workflow.mjs` → 44 条断言全被过滤，文件级 exit 0 → 「绿」而一条断言都没跑。**主代理已独立复现**：输出 `ℹ tests 1 / ℹ pass 1 / ℹ fail 0`。改动前即存在（非回归），但同一 PR 内产品侧做了完整清洗、脚本侧仍是半套 | 让 `scripts/fixtures/collab/node-options-env.mjs` 复用 `src/node-options.mjs` + 与 `session.mjs` 同一套 test 选项判定 | E3 + 主代理复核 |
| P2-14 | 注释把已被 Node 拒绝的 `NODE_OPTIONS=--test` 写成真实绕过面，与本仓自己的负结果记录相矛盾 | `src/engines/session.mjs:190-191` | 实测 `NODE_OPTIONS=--test` → `node: --test is not allowed in NODE_OPTIONS`（Node 26.12.1），**不可能**把子进程拉进测试上下文；真正生效的是 `--test-name-pattern` / `--test-only` / `--test-skip-pattern`（下划线别名同样被 Node 接受）。而 `docs/archive/LOG-2026-09-11.md:575` 早已记录「NODE_OPTIONS=--test 不是真实绕过面：Node 直接拒绝」 | 注释改为「Node 允许并生效的过滤类选项会把子进程用例滤掉（`--test` 本身被 Node 拒绝）」，并注明下划线别名同样被接受 | E3 |
| P2-15 | `tokenizeNodeOptions` 对空引号 token `""` 的处理与 Node 不一致，会让「取值 token」错位消费 | `src/node-options.mjs:22-32`；消费端 `src/engines/session.mjs:234-240` | `NODE_OPTIONS='--test-reporter "" spec'`：Node 官方解析 = `["--test-reporter","spec"]`，本仓 tokenizer = `["--test-reporter","","spec"]` → 清洗逻辑把 `""` 当值吃掉，`spec` 变孤儿 token 残留 | 模拟 Node 的 `will_start_new_arg` 语义：引号切换后若 token 仍为空串则不压入 token | E2 |
| P2-16 | legacy 回退分支在「stdin 直接喂脚本」时与 Node 自身判定相反，旧 Node 上主程序静默不执行 | `src/main-entry.mjs:22`（`argvEntry === '-'` → 直接 `return false`）；同源逻辑 `scripts/validate-plugin.mjs:354`、`templates/presets/node/src/index.js:15` | Node 22.0–22.17 执行 `node --input-type=module - < scripts/validate-plugin.mjs` → 回退分支判「非主模块」→ **无输出、exit 0 的静默成功**；Node ≥22.18 同一条命令正常执行主程序（主代理复核：stdin 主模块 `import.meta.main = true`）。跨版本行为不一致，且回退分支保留了 3.0.1 明确要消除的「静默退出 0」形态 | 回退分支区分「stdin 脚本自身即主模块」与「模块被 stdin 脚本 import」；至少不要静默 exit 0 | E1 |
| P2-17 | autoupdate 的 `realpathSync` 改动在默认路径下是空操作，并新增一个绕过脚本自带 `fatal()` 的未保护顶层调用 | `scripts/relay-mcp-autoupdate.mjs:49`（改动行），`fatal()` 在 `:73`，仓库守卫在 `:78` | ①默认路径（含 symlink 部署、仓库整体移动、8 harness 共用 checkout）前后 **REPO 完全相同**（E5 六场景实测 5 例 identical）；唯一变化场景是 `--preserve-symlinks-main`（REPO 与 `ALT_DIR` 的 sha1 桶都会变，丢失一次 6h 节流）。②`realpathSync` 抛错（ELOOP/ENOENT/EACCES）时，进程以**未捕获异常 exit 1 + 堆栈**收场，而不是脚本设计的 `fatal()` exit-2 中文人工指引。③`scripts/smoke-autoupdate.mjs` 对 `symlink\|realpath\|SELF_DIR` **0 命中**，零回归 | 第 49 行包 try/catch，失败时走 `fatal()` 语义；补「symlink 部署 / `--preserve-symlinks-main` / realpath 抛错」启动器回归 | E5 |
| P2-18 | `validate-plugin.mjs` 的「零依赖自包含」理由与 `package.json` 事实不符 | `scripts/validate-plugin.mjs:349`（注释）、`package.json` `files`（含 `"src/"`） | `src/main-entry.mjs` 随包发布 → 校验器可直接 `import '../src/main-entry.mjs'`，内联副本并非必需；三份实现的漂移风险（本 PR 已在 `scripts/collab-gate-cases.mjs` 用共享 helper） | 校验器改为 import 共享 helper；模板保留内联副本但注释标注「与 src/main-entry.mjs 同源，改动需同步」 | E7 |

### 4.4 P2 级（协议、账本与流程）

| # | 发现 | 位置 | 触发 → 后果 | 修复方向 | 来源 |
|---|---|---|---|---|---|
| P2-19 | T106（人工复核并合并 T105）未结账：TASKS 仍待办、LOG 无完成条目、认领锁未释放，而合并已完成 | `TASKS.md:16`（`13a73aa`）、`LOG.md`（无 T106 条目）、`.relay/claims/T106.lock` | 合并完成后未跑 `relay_session_end` → 控制面账本与事实不符；T105 的 LOG 条目仍写「代码只在 relay/T105，需人工复核合并」，对后续会话已过期；新会话按 TASKS 会**重复派发 T106（重复合并）** | 补一次 T106 的 `relay_session_end`（controlRoot 提交 TASKS/LOG、释放认领锁），并把认领戳一并提交 | E7 |
| P2-20 | 控制面提交先于代码合并推 main，出现「LOG 已声称完成、代码未合入」的窗口；main 两次 push 的 CI 均为红（**主代理独立复核**：run `52557169890` / `52562126719` 结论均为 `failure`） | `e638a1a` → push main；`13a73aa`（合并）；CI run `52557169890`、`52562126719` | main 一度处于「LOG 事实行声明 `sha=62d1311`，但该提交不在 main 历史里」的状态（R10 无法独立定位 → WARN）；两次 push 的 CI 结论均为 `failure`（macOS job `cancelled`）→ **PR 合并后 main 至今没有一次绿灯 CI**。PR 头 CI 则 15 个 job 全绿 | 合并 `relay/T105` 与控制面提交一次性推 main；main push 的 CI 绿灯后再宣告 T105 完成，并按 DECISIONS 既有约定补 tag/Release | E7 |
| P2-21 | 本次 21 个改动文件在 `docs/` 零留痕，R6 机器检查靠「近 20 提交」窗口掩盖而 PASS | `62d1311` 的 21 个文件（0 个在 `docs/`）；`src/config.mjs:15`（`DEFAULT_DOCS_ROOTS = ['docs']`）、`src/engines/verify.mjs:315-331`（checkR6） | R6（代码连动而文档未动 → staleness 提醒）在 PR 头与合并后都是 PASS，但原因是「近 20 次提交」窗口里其它提交动过 `docs/`，并非本次有文档同步；仓库自定约定（R6 修复指引「验收→04-test」）未被满足 | 本报告落 `docs/04-test/`（已落盘）即可补齐 R6 缺口；顺带把 CHANGELOG 之外的结构化说明补进 `docs/04-test/` | E7 + 本报告 |

> 补充披露（E7）：`TASKS.md:26` 的 T105 备注把问题来源指向 `.relay/audits/2026-12-26-t103-t104-atomic-audit/REPORT.md`，但该路径**未入库**（`git ls-files .relay/audits` 为空，仅本机 `.git/info/exclude` 忽略）→ 公开仓库读者无法追溯 F1–F6 证据。修复方向：把结论摘要写入 `docs/04-test/` 或 `DECISIONS.md`，TASKS 备注只保留可公开路径。（归类为 P2 同级事项，因不构成运行期缺陷。）

### 4.5 既有实现缺陷（**非本次变更引入**，仅披露）

| # | 发现 | 位置 | 影响 | 修复方向 |
|---|---|---|---|---|
| X-1 | AGENTS.md 承诺的 R5「双根成对证据兜底」在 checkR5 里没有实现，双根工作流必然触发 R5 WARN | `AGENTS.md` R5 行；`src/engines/verify.mjs:291-313` | checkR5 只看 `git.commits[0]`、不查 registry / 成对证据，命中「代码有改动且未同步 TASKS/LOG」即 WARN；而它给出的修复指引「补一次提交把 TASKS.md/LOG.md 纳入(git commit --amend…)」与协议本身（代码只提交到 executionRoot 的 `relay/T###`，控制面另提交到 controlRoot）**相反**。R5 现在在合并后的 main 上恒为 SKIP，这条告警从未被真正评估过 | 在 checkR5 内实现 registry/成对证据豁免（读 `.relay/worktrees.json` 的 `commitSha`+`controlSha` 配对），否则从速查表删掉该承诺 |
| X-2 | controlRoot 解析在「根目录既无 `.git` 目录也无 `.relay/manifest.json`」时向上回退到外层仓库 | `src/engines/worktree.mjs:324-360`（`rev-parse --show-toplevel` 回退）；`src/engines/session.mjs:2964/2974`（控制面 `git add -- TASKS.md LOG.md` + commit） | 控制根被解析成**外层仓库** → 外层仓库里待提交的改动被以本次会话的 task/summary 提交。**该缺陷属既有实现，非 PR#19 引入**；但它发生在本次审计窗口内（曾生成 `a18d249`「T003 完成」提交，内容恰是他人 T106 认领改动；随后被他人 `git reset` 丢弃），必须披露来源 | `resolveRelayRoots` 的 `--show-toplevel` 回退必须比照 `isGitRepoAsync` 加 `realpath(toplevel) === realpath(input)` 校验；不等即 fail-closed 报「根错配」，不得静默接管外层仓库 |

---

## 5. 已核验并排除的候选（不计入缺陷）

| # | 结论 | 关键证据 |
|---|---|---|
| 1 | **本次改动修复了一个可复现的真假绿**：改动前 `NODE_OPTIONS=--test_name_pattern=nomatch` → 失败测试**从未执行**、任务照样打勾、照样生成「完成」提交（exit 0）；改动后 exit 1、测试真实执行 | E3 用 `git archive 62d1311^` 造改动前引擎做同输入对照；**主代理复核**：生产 `runCmd` 对 `--test-name-pattern=nomatch` / `--test_name_pattern=nomatch` / `--test-only` / `--test-skip-pattern=.*` 全部 `ok=false` 且输出 `✖ must fail` |
| 2 | 验收门三条路径 + 红灯核验 + candidate 验收**全部已清洗** `NODE_OPTIONS` / `NODE_TEST_CONTEXT`；`executeAcceptance` 第 4 个创建点（`:1794`）用固定白名单 env，不含 `NODE_OPTIONS` → 无漏网 | E3 全仓子进程创建点对照表；主代理复核 `session.mjs:416/421/490` |
| 3 | 假绿不可达：92 组 `--test*` / `--experimental-test-*` 变体（连字符/下划线 × `=值`/分离值）穿透测试 **0 泄漏**；12 组绕过构造全部显式报错退出（红） | E2、E3 |
| 4 | `tokenizeNodeOptions` 与 Node 官方解析器（`node --expose-internals` → `parseNodeOptionsEnvVar`）**逐 token 一致**：20 万随机串差分仅「空引号 token」一类差异；分隔符仅 ASCII 空格（tab/换行/NBSP 都不是），双引号分组并剥离、反斜杠转义、单引号按普通字符、未闭合引号返回 null → Node 同步报错（fail-closed） | E2 + 主代理实测（Node 26.12.1） |
| 5 | 新实现修好旧实现两个真 bug：旧 `split(/\s+/) + join(' ')` 会**压扁引号内连续空格**把合法 NODE_OPTIONS 改成非法（旧：`--import "./sp/a  b/mod.mjs"` → `ERR_MODULE_NOT_FOUND`；新：原样保留 → 正常加载）；旧实现删测试选项却**留下其值**，新实现按值表一并剔除 | E2 |
| 6 | `TEST_CONTEXT_VALUE_OPTIONS` **无遗漏**：v22/24/26 全部带值测试选项在表内（主代理用 `node --help` 逐条核对 Node 26.12.1：19 个带值项全覆盖，其余布尔项已由 `^--test(?:-|$)` 覆盖）；表内多出的几项为无害冗余 | E2 + 主代理复核 |
| 7 | 三份 `isMain` 实现**当前无行为差异**：9 种 argvEntry × 22 种 execArgv × 3 种 `meta.main` 取值矩阵比对，MISMATCH = 0；`src/main-entry.mjs` 额外支持 URL 字符串入参与 `fileURLToPath` try/catch（超集） | E1、E5 |
| 8 | eval 判定正则 `/^-[^-]/ && /[ep]/` **无可达误判**：Node 合法短选项 `-i` `-r` `-C` `-c` `-v` `-h` 均不匹配；`-pe` 确实是 eval；`-re`/`-ie`/`-ep` 等被 Node 以 `bad option` 拒绝，进不了 `process.execArgv` | E1（枚举 Node 全部合法短选项）+ 主代理实测 |
| 9 | 6 个模块作为库 import 时 `isMain` 均为 false（stdin / `-e` 无位置参数 / `-e` 不可解析路径 / `-e` 真实路径 / `-e` 符号链接路径 五种形态全绿），与 PR 前行为一致 | E1（`smoke-entrypoints.mjs` 实跑 125/125） |
| 10 | 剥离 preserve-symlinks 是**修复性**的，不是语义削弱：实测 alias + `--preserve-symlinks-main` 会让 fixture 的相对导入崩溃（`ERR_MODULE_NOT_FOUND`），剥离后正常 | E6（双路径对照实测） |
| 11 | gate 用例清单与代码**逐字一致**：`smoke-collab-host.mjs` 清单 26 条 / 代码 26 条，双向差集为空、无重名；本次新增 2 条全部登记 | E6 + **主代理独立复核**（脚本化比对：`IN_MANIFEST_NOT_IN_CODE=[]`、`IN_CODE_NOT_IN_MANIFEST=[]`） |
| 12 | CI 执行链**未被削弱**：`npm run test:core` 末尾即 `node scripts/smoke-entrypoints.mjs`，CI `core` job 跑完整 `npm run test:core`；44 = 42 + 2，去重后仍 44，与 `smoke-ci-workflow.mjs` 的 `deepEqual` 契约一致 | E5 + 主代理复核 |
| 13 | npm 打包完整：`npm pack --dry-run` 95 个文件，`src/main-entry.mjs` / `src/node-options.mjs` / `templates/presets/node/src/index.js` 均在包内 | E5 |
| 14 | 符号链接 / eval / stdin 的**运行期行为**有真实进程级回归覆盖（非仅单元探针）：`smoke-entrypoints.mjs` 用 `spawnSync` 起真实 node 进程 | E4、主代理复核（125/125） |
| 15 | 新增 E2E 用例**有鉴别力**（变异测试）：把 `validate-plugin` 守卫改回 PR 前写法，同一探针立刻被抓住（旧守卫在 `-e` + 真实路径位置参数下会真的执行主程序） | E4 变异测试 |
| 16 | `relay_verify` 在当前 main 通过（PASS 10 · WARN 0 · ERROR 0，fast 模式）；R9/R10/R12/R13 均 PASS，R10 事实对账一致（21 文件 ±+1636/−222 relay/T105 sha 62d13117b47b） | 主代理实跑 + E7 实测 |
| 17 | 旧实现 → 新实现的 F1/F2/F3/F4 修复均生效：`--preserve-symlinks-main` 下 `validate-plugin` 旧版 exit 0 静默假通过、新版 exit 1 并输出报告；`e2e-collab --plan`、coordinator/host usage exit 2、claude-permission-host `--mcp-broker` 经符号链接均恢复 | E1（与 `62d1311^` 对拍） |
| 18 | 6 个调用点移除 `fileURLToPath`/`pathToFileURL`/`realpathSync`/`MODULE_PATH` 后无悬空引用（全仓 grep） | E1 |
| 19 | premerge-budget 时序断言位置更正：不在 `smoke-budget.mjs`，而在 `scripts/smoke-autoupdate.mjs:515-535`；本次 PR 未改动该套件，且被测 launcher 的 `realpathSync` 发生在预算窗口之外 → **不构成放大** | E7（预算算法：`CHECK_BUDGET_MS=5000`、`POST_MERGE_RESERVE_MS=3000`、shim 阻塞 3000ms） |

---

## 6. 宣称 vs 实现对照

### 6.1 PR body 断言逐条核对

| PR body 声称 | 判定 | 依据 |
|---|---|---|
| 「完整 `npm test` 通过」 | **部分成立（仓库内无法完整证实）**：PR 头 CI 15 job 全绿；但 CI 把 `npm run test:core` 与协作套件分在不同 job，**没有单 job 跑完整 `npm test`**。本机受沙箱限制未复现 | E7 + 主代理 |
| 「`relay_verify` 全量检查：PASS 12、WARN 0、ERROR 0」 | **口径不成立/有误导**：PR 头实为 PASS 11 · WARN 1 · ERROR 0 · SKIP 1（R5 WARN）；「12」只在控制根成立；1 个 SKIP（R8）未披露；与 `LOG.md:5` 的「PASS 15」口径并存无人对账（见 P1-4） | E7 三点实测 |
| 「入口回归 125/125」 | **已复现**，但**不是稳定不变量**（skip 不参与退出码，见 P2-6） | 主代理实跑 + E4 |
| 「协作宿主串行测试 26/26」 | **结构逐字核对成立**（清单 26 = 代码 26）；运行态在本沙箱不可验证 | E6 + 主代理复核 |
| 「会话恢复 11/11」 | **结构可推**（11 个 `check()`）；运行态在本沙箱因 git 仓库不可提交而中断，非断言失败 | E4 + 主代理 |
| 「补齐宿主 fixture 启动失败后的进程回收和入口回归测试」 | **成立**（新增用例确实「终止并等待」：TERM 1s → KILL 1s，实测 1044ms，断言 `process.kill(pid,0)` 抛 ESRCH；两条新用例已登记进 gate 清单且未用 `--write` 生成） | E6 + E7 |
| 「清理验收子进程中的 `NODE_OPTIONS` 测试选项」 | **成立，且修掉一个真假绿**（见 §5 第 1 条） | E3 + 主代理复核 |
| 「首次完整测试出现过一次 premerge-budget 时序断言失败，单独复跑 126/126」 | **成立，但断言位置需更正**（在 `smoke-autoupdate.mjs:515-535`，不在 `smoke-budget.mjs`） | E7 |

### 6.2 CHANGELOG 新增条目断言逐条核对

| 断言 | 判定 | 依据 |
|---|---|---|
| 模板支持中文、空格、`#`、`%` **和 Windows 路径** | **部分成立**：中文/空格/#/% 有真实进程级用例覆盖；**Windows 路径无任何自动化证据**（见 P1-2） | E5 + 主代理复核 |
| 主模块判定**优先使用** `import.meta.main` | **成立**（三份实现首行均判 `import.meta.main`） | E1、E5 |
| 旧版 Node **回退到原始路径和真实路径比较** | **逻辑成立**，但 legacy 分支在所有受支持 Node 上不可达（见 P1-3）、两份随包副本零运行时覆盖、stdin 场景与 Node 判定相反（见 P2-16） | E1、E4、E5 |
| 使用 `--preserve-symlinks-main` 时，含相对导入的脚本仍需保持依赖的相对位置 | **成立**（边界被显式登记为「支持边界」：多文件入口经外部符号链接 + `--preserve-symlinks-main` 依 Node loader 报 `ERR_MODULE_NOT_FOUND`） | E1 |
| 独立校验器和 Node 模板**可跨目录链接** | **成立**（校验器与模板的跨目录 symlink 用例均实跑通过） | E1、E5 |
| **Node 22.0–22.6** 在项目外可使用 `.mjs` 别名 | **成立**（Node v22.7.0 才默认开启 `--experimental-detect-module`；用 `--no-experimental-detect-module` 模拟 22.0–22.6：无 `type` 作用域下 `.js` 别名 exit 1、`.mjs` 别名 exit 0）。但**版本级证据只到合成探针**，无任何 CI job 在真实 Node 22.0–22.17 上跑过（见 P1-3） | E1 |
| 验收子进程清理 `NODE_OPTIONS` 中的测试选项**及其参数**，保留路径内连续空格与转义字符 | **成立**（`smoke-session-recovery.mjs:64-128` 覆盖 18 个分离值选项 + 引号空格 + 下划线别名；`:130-166` 用真实 `relay_session_end` 断言失败测试正文必须实际执行、任务不得打勾、不得产生提交 —— 其中后段鉴别力有限，见 P2-7） | E2、E3、E4 |

### 6.3 协议面（R1–R13）本 PR 视角判定

| 规则 | 判定 | 说明 |
|---|---|---|
| R5 提交原子性 | **WARN（既有实现问题）** | PR 头实测 WARN（双根成对证据豁免未实现，见 X-1）；合并后因 merge 提交而 SKIP |
| R6 文档 staleness | **PASS（但属窗口掩盖）** | 本次 21 个文件在 `docs/` 零留痕，PASS 来自「近 20 提交」窗口（见 P2-21） |
| R9 完成证据对账 | PASS | `TASKS [x]` 101 条均有 LOG/归档完成证据 |
| R10 事实对账 | PASS | `mode=managed \| 文件 21 \| ± +1636/-222 \| base=bc2f51c \| sha=62d13117b47b \| branch=relay/T105`，与 `LOG.md:5` 逐字一致 |
| R12 LOG 边界 | PASS | 活跃区 96 行 / 完成条目 11 条，未越界 |
| R13 协议结构 | PASS | TASKS 任务行与 LOG 条目均匹配契约 |
| 双提交结构 | 成立 | 代码提交 `62d1311`（21 文件）+ 控制面提交 `e638a1a`（仅 `LOG.md`+`TASKS.md`）→ merge `13a73aa` |
| 遗留 | 两项 | `.relay/worktrees/T105` 仍注册在 `git worktree list`（分支已合并，worktree 未清理）；T106 未结账（见 P2-19） |

---

## 7. 未验证项与限制

**审计环境限制**（不是 PR 缺陷，但影响结论强度）：

1. 沙箱禁止写入 `/private/tmp` 与真实 `/var/folders/.../T` → `smoke-collab-host.mjs`、`smoke-collab-gate.mjs`、`smoke-session-recovery.mjs` 无法在本机完整跑完；`git commit` 亦被拒。
2. 本机仅 Node v26.12.1（另有一个缺 `libsimdjson.29.dylib` 的 node@22 副本无法启动）→ **Node 22 / 24 的运行期行为未本地实测**；相关结论取自官方源码与官方文档（`import.meta.main` = v24.2.0 / v22.18.0；`ParseNodeOptionsEnvVar` 三版逐字节相同）。
3. 无 Windows 环境 → preset 的 Windows 启动路径只做静态推演（这正是 P1-2 的核心）。
4. `npm pack --dry-run` 在主代理侧因 npm 缓存目录权限失败，packaging 结论采信 E5 的实测（95 文件）。
5. 审计期间另一会话把 HEAD 推进到 `a18d249` 并两次清空 `out/`（含本审计的日志目录）；已用 `git diff 62d1311 -- <被审文件>` 确认被审文件逐字未变，并行日志已重新生成（两轮结果一致）。
6. main 两次 push 的 CI 为红（macOS job `cancelled`）——根因在 runner/额度侧，仓库内无法证实。

**未验证候选（不作为结论）**：

- 完整 `npm test` 在本环境未能跑完；PR body 的「完整 npm test 通过」采信 `LOG.md` 记录 + 时序 flake 负结果，未独立复现。
- `smoke-session-recovery.mjs` 的 **11/11**、`smoke-collab-host.mjs` 的 **26/26**、`smoke-collab-gate.mjs` 的**全部用例**在真实 Node 22/24/26 三档 + Windows 上的实际执行结果。
- `RELAY_SKIP_FULL_GATE=1` 在真实 `node --test` 下的 skip 语义（依据 `t.skip()` 语义推断）。
- 真实 Node 22.0–22.17 二进制上的 legacy 回退端到端行为（用强制走回退分支的脚本副本模拟）。

---

## 8. 交付与约束声明

- 本次为**只读审计**：未修改任何被审文件、未提交、未推送；仓库工作树仅余他人 T106 认领改动（`M TASKS.md`）。
- 本报告落盘于 `docs/04-test/27-audit-pr19-relay-t105-entry-guards-v1.0.md`（仓库既有审计报告约定：`NN-类型-主题-vX.Y.md` + frontmatter），工作副本与证据日志在 `out/pr19-audit/`（该目录被 `.gitignore` 忽略）。
- 审计期间的仓库状态变更已披露（§7 第 5 条、X-2）。
- 临时探针写入 `out/pr19-audit/tmp/` 并**保留**（供复现；该目录被 `.gitignore` 忽略，不入库）；并行测试驱动脚本与日志同样保留在 `out/pr19-audit/`。

### 附录 A · 复现命令

```bash
git diff 62d1311^ 62d1311 --stat                    # 变更范围
bash out/pr19-audit/run-parallel-suites.sh          # 并行套件
node scripts/smoke-entrypoints.mjs                  # 125/125
node --test scripts/smoke-ci-workflow.mjs           # 26 pass / 1 skip（RELAY_SKIP_FULL_GATE=1）
node scripts/smoke-budget.mjs                       # 46/46
node scripts/validate-plugin.mjs                    # 0 fatal
node src/cli.mjs relay_verify --root .              # PASS 10 · WARN 0 · ERROR 0

NODE_OPTIONS='--test' node -e 'console.log(1)'      # node: --test is not allowed in NODE_OPTIONS
NODE_OPTIONS='--test-name-pattern=a' node -e 'console.log(1)'   # 允许
echo 'console.log(import.meta.main)' | node --input-type=module -   # true

# 仓库自测门禁被 name-pattern 掏空（P2-13 主代理复现）
NODE_OPTIONS='--test_name_pattern=zz_no_such_test' node --test scripts/smoke-ci-workflow.mjs
#   → ℹ tests 1 / ℹ pass 1 / ℹ fail 0（44 条断言一条未跑）
```

### 附录 B · 专家结论一览

| 专家 | 结论 | 一句话 |
|---|---|---|
| E1 入口判定语义 | PASS | F1/F2/F3/F4 全部实测闭环；三份实现等价；eval 判定无可达误判；遗留 2 条 P2 |
| E2 NODE_OPTIONS | PARTIAL | 假绿面证明不可达；唯一确认缺陷是空引号 token 错位 |
| E3 验收防线 | PASS | 产品面验收门与测试上下文防线实测闭合；本次修掉一个可复现假绿 |
| E4 测试可信度 | PARTIAL | 新增测试确有鉴别力；但 legacy 分支在受支持 Node 上不可达 + 12 个分支零覆盖（5 个死代码） |
| E5 CI/打包 | PARTIAL | CI 执行链、44 计数、打包完整性均实证成立；Windows 修复 CI 零覆盖 |
| E6 进程回收 | PARTIAL | 新用例确实 kill 并等待子进程、gate 清单逐字一致；`makeHostFixture` 失败泄漏 root |
| E7 协议一致性 | PARTIAL | 协议一致性维度已查清；PR body 的 verify 口径不成立、T106 未结账、main CI 红 |

### 附录 C · 审计产物

| 路径 | 内容 |
|---|---|
| `docs/04-test/27-audit-pr19-relay-t105-entry-guards-v1.0.md` | 本报告（仓库约定位置） |
| `out/pr19-audit/PR19-多专家原子级审计报告-2026-12-30.md` | 同内容工作副本 |
| `out/pr19-audit/run-parallel-suites.sh` | 并行测试驱动脚本（8 路并发 + 单套件看门狗） |
| `out/pr19-audit/logs/` | 并行运行各套件日志与汇总 `summary.txt` |
| `out/pr19-audit/tmp/` | 主代理探针（tokenizer 差分、Node 行为、git 权限、gate 清单双向比对、NODE_OPTIONS 门禁复现等），保留供复现 |

---

**最终结论**：PR#19 的核心改动方向正确且有实测支撑——它关闭了一个**可复现的真假绿**（`NODE_OPTIONS` 下划线别名导致失败测试从未执行却判绿），并把入口判定从「字符串 URL 相等」升级为「权威 `import.meta.main` + realpath 回退」，F1–F4 四条验收承诺均有真实进程级回归覆盖。**未发现 P0**。四条 P1 分别是：测试基建泄漏（`makeHostFixture` 失败残留整棵 fixture 仓库）、**Windows 修复在 CI 中零覆盖却已写进 CHANGELOG**、**legacy 回退分支在所有受支持 Node 上不可达而验收用例只在合成对象上验证它**、以及 **PR body 的 verify 数字是控制根口径（PR 头实为 WARN 1）**。21 条 P2 集中在四处：①三份 `isMain` 实现无等价性护栏；②同一 PR 内「产品侧清洗做全、脚本侧清洗做半」，仓库自身的 `node --test` 门禁仍可被 `NODE_OPTIONS` 的 name-pattern 掏空；③新增代码 12 个分支零覆盖（5 个死代码），且「125/125」不是稳定不变量；④协议账本滞后（T106 未结账、main 两次 CI 红、docs 零留痕）。
