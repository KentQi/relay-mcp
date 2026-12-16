---
title: "PR #15 · relay_collab v5 中危/L 项独立复核（v6）"
version: "6.0"
status: 完成
created: 2026-12-16
---

# PR #15 · relay_collab v6 复核报告

- 日期:2026-12-16
- 验证树:`relay/T088` @ `e2f23f3`(含第三/四轮 CI 修复);PR #14 已合入 main(c2f73cf),不影响本分支证据
- 性质:对 v5 复盘 §3「重要(中)」V5-10~V5-33 共 24 项做独立复核(v5 §11 自述"本轮未逐项复核"),并给 §4「提示(低)」L-01~L-20 逐项终态;每项给出代码锚点与钉子用例
- 结论:**V5-10~33 全部 24 项复核确认为已修**(每项均有具名钉子用例与代码锚点);L 项 7 项已修、12 项 backlog、1 项元项;R-02(V5-25)按 Task 9A 裁决维持 reopened,实现边界已落地,等 Linux 原生正例

## 0. 结论

| 组 | 项数 | 终态 |
|---|---|---|
| V5-10~33 独立复核 | 24 | 全部已修,具名钉子用例全绿 |
| L 项 | 20 | 已修 7(L-01/02/05/08/12/16/17),backlog 12,元项 1(L-20) |
| R-02(V5-25) | 1 | 维持 reopened:dirfd 锚定读已实现并有安全正例,Linux `/proc/self/fd` 原生正例待 CI runner 取得 |

本轮证据套件(全部本地绿,Node 26.12.1 / darwin arm64):

| 套件 | 结果 |
|---|---|
| smoke-collab-coordinator | 211 例:209 过 / 2 平台跳过 / 0 失败 |
| smoke-collab-boundaries | 71/71 |
| smoke-collab-scheduler | 108/108 |
| smoke-collab-adapters | 68/68 |
| smoke-collab-finalize | 116 例:115 过 / 1 sandbox 跳过 / 0 失败 |
| smoke-collab-runtime | 128/128 |
| smoke-collab-codex-app-server | 28/28 |
| smoke-collab-contract | 33/33 |
| smoke-ci-workflow(快速子集:V5-10/11 具名测试) | 2/2 |
| smoke-collab-gate(清单绑定/平台策略子集) | 2/2 |
| npm test 全链 | exit 0 |
| smoke-lock-boundary / smoke-worktrees | 9/0、203/0 |

## 1. 方法

逐项回读 v5 §3/§4 的缺陷描述与 file:line,在当前树定位整改后的实现锚点;每项找到具名钉子用例(整改任务交付)并确认其在上述套件运行中通过。对 V5-25 另核实现边界与 Task 9A 裁决一致性。不新增产品代码;发现的用例级缺口记入 §4。

## 2. V5-10~33 独立复核

| 编号 | 主题 | 代码锚点 | 钉子用例 | 结果 |
|---|---|---|---|---|
| V5-10 | CI 契约自测覆盖全部 job/step | `smoke-ci-workflow.mjs` REQUIRED_WORKFLOW_JOBS 全枚举 + `evaluateWorkflowJob` 循环(:579) | `CI contract enumerates every required job and workflow step` | 已修 |
| V5-11 | 引号键绕过守卫 | `splitYamlMapping` 键经 `parseYamlQuotedString` 归一(collab-gate-evidence.mjs:1240/1317 比较前) | `CI contract rejects quoted job and step disablement for every required entry` | 已修 |
| V5-12 | 全局 Git 配置被切断 | `TRUSTED_PROCESS_ENV_KEYS` 继承 `GIT_CONFIG_GLOBAL/SYSTEM/NOSYSTEM`(util.mjs:177,不再强制 /dev/null) | `assertGlobalGitConfigInheritance`/`assertExplicitGitConfigScopesPreserved`/`assertGlobalConfigIdentityArgs`(boundaries) | 已修 |
| V5-13 | [include] filter 未禁用 | `disabledFilterArgs` 带 `--includes`(util.mjs:258),include 展开后枚举 driver | `assertIncludedRequiredFiltersDisabled`(local+global 双 scope,断言 marker 不产生) | 已修 |
| V5-14 | autoCommit:false 永久卡 publishing + LOG 污染 | finalize 暂停码 `auto_commit_disabled` + durable intent 可恢复 | `auto_commit_enabled_retry_completes_and_replays_one_log_entry`(断言暂停期 LOG.md 字节不变) | 已修 |
| V5-15 | invalidate 命中新冻结候选 | invalidate 只作用于旧 candidate,新 currentCandidateId 保留 | `invalidated_finalize_intent_can_be_replaced_by_the_new_candidate`(finalize.mjs:6565) | 已修 |
| V5-16 | state.finalize 失效永不清除 | paused/invalidated intent 可被新候选直接替换 | `paused_intent_is_replaced_directly_by_the_new_current_candidate`(finalize.mjs:6588) | 已修 |
| V5-17 | SBPL 双重转义/混合 glob | `sbplString` 单层转义(execution-fence.mjs:427);`allowRule` 对含 `*` 的 `/**` 后缀回退 regex 分支(:506-510);`scopePathPattern` 单层 `[^/]*` | `assertExecutionFenceQuotedRootIsLiteral` + `assertExecutionFenceGlobScopeSemantics`(`src/*.mjs` 与 `src/*/**` 双 case 真实 sandbox 断言,boundaries:230/:300) | 已修 |
| V5-18 | OS 围栏忽略 node.writeScope | runtime 以 `nodeScope.value` 建 worktree/fence 并做 digest 对账(runtime.mjs:1036/1110/1136-1139);:2388 fence scope 取 node.writeScope | `concrete_write_requires_both_participant_and_node_scope`(boundaries:5490)+ `executionFence.writeScope` 深度断言(smoke-collab-runtime:2931 断言 `['src/**']`) | 已修 |
| V5-19 | 查看器误判为 Relay writer | inventory 排除仅"提名 relay 入口"的外仓查看器进程 | `writer_inventory_ignores_a_viewer_that_only_names_the_relay_entry`(coordinator:9818,cwd 在仓库外的 tail 型进程) | 已修 |
| V5-20 | taskless takeover 绕过绑定守卫 | 空 task 的 takeover 在活跃 managed binding 下拒绝 | smoke-rescue.mjs:1418 `taskless takeover 被 active managed binding 拒绝`(断言 `managed_binding_active`) | 已修 |
| V5-21 | 跨卷搬迁全 run 永久 ambiguous | 边界修复 + `readRepairableInitialization`/`classifyDurableRunState` 恢复路径(store.mjs:3433-3444) | `legacy_guard_allows_pure_root_move_with_stable_identity_and_rejects_identity_rewrite`(coordinator:13859,真实 rename 搬迁) | 已修 |
| V5-22 | reclaimer 清理标记自锁死 | 崩溃残留 `.reclaim.cleanup-<hash>` 在恢复路径被回收;替换物走隔离 | `dead_interrupted_reclaimer_cleanup_marker_is_recovered`(coordinator:3300)+ quarantine 组(:13503/:13727) | 已修 |
| V5-23 | leader 死而进程组存活的树不可回收 | 组证据成立即 reclaim(SIGTERM→SIGKILL 升级) | `recovery_reclaims_a_proven_group_after_its_leader_exits`(:2353)+ `recovery_escalates_to_sigkill_for_a_proven_group_that_ignores_sigterm`(:2470) | 已修 |
| V5-24 | 私有 endpoint 基目录属主/模式 | 每用户基目录 + 代次;基目录非私有拒绝;rename 替换拒绝 | `private_endpoint_is_per_user_root_and_generation`(:969)/`private_endpoint_rejects_a_non_private_runtime_base`(:1253)/`private_endpoint_rejects_a_renamed_runtime_directory_replacement`(:1286) | 已修 |
| V5-25 | artifact 物化 + realpath→readFile TOCTOU | `ARTIFACT_READ_CAPABILITY='linux_proc_fd_dirfd_open'`(worktrees.mjs:114)、`openFileAt` dirfd 锚定逐层打开(:277)、无能力平台 `artifact_read_capability_unavailable` fail-closed(:142-143) | `_durable_verification_uses_the_anchored_open_authority_during_parent_swap`(boundaries:4909)/`_metadata_only_file_artifact_verification_requires_anchored_capability`(:4997)/`_file_artifact_read_without_owner_identity_capability_fails_before_persistence`(:5052) | 边界已落地;R-02 维持 reopened(Linux 原生正例待 CI) |
| V5-26 | Codex 序列化恢复必失败 | Codex 恢复走正式会话身份,不再要求默认 sessionRef | `native_codex_serialized_session_recovers_exact_authorization`(codex-app-server:2161) | 已修 |
| V5-27 | registry EPIPE 伪造 exited:true | EPIPE 后以 process-tree completion 证据判定,活进程不得报 exited | `registry_epipe_does_not_fake_child_exit_before_close`(adapters:3792) | 已修 |
| V5-28 | cancelTurn 超时残留 activeTurn/transport | interrupt 后必须取得 terminal evidence,超时走终态清理 | `cancel_interrupts_the_current_official_turn_and_returns_terminal_evidence`(codex-app-server:1576) | 已修 |
| V5-29 | 生产 runNodeTest 失败路径无测试 | 生产 runner 抽为 `scripts/collab-gate-node-test-runner.mjs`,生产与自测共用(NODE_TEST_RUNNER_RELATIVE_PATH,evidence.mjs:47) | `gate_production_runner_negative_evidence_is_mandatory`(gate:1037:七种负证据走生产 runner + cleanupAccepted/temporaryRootRemoved) | 已修 |
| V5-30 | node-test 全门分支仅字面量自证 | `node --test scripts/smoke-collab.mjs` 真跑全门并断言 tests=1/pass=1、evidence 套件数=plan、expectedCases=916、observed+notRun=总数 | `node-test mode runs the complete collaboration gate and all planned cases`(ci-workflow:1239,30 分钟预算;CI 第三轮红即由它抓到 coordinator 用例回归——负证据有效性的直接证明) | 已修 |
| V5-31 | 预算回归空转 | 真实 gate 暴露 `productionBudget` 逐套件证据 | `gate_reserves_cleanup_time_before_starting_another_suite`(gate:1142:1ms 全局预算 gate_timeout + 每套件 timeoutMs≤remaining 且单调递减) | 已修 |
| V5-32 | 具名 cleanup 用例不触生产路径 | 生产 gate `--self-test` 内真实超时套件经生产 runner 清理 | `timed_out_suite_reaps_descendants`(gate:1097:processCleanup contract、residualProcessGroup=false、spawnFailure temporaryRootRemoved) | 已修 |
| V5-33 | 复检 I/O 线性增长 | boundary commit 精确复用,复检零字节重放 | `legacy_guard_reuses_boundary_commits_without_replaying_ledger_bytes`(coordinator:13183,断言重复复检 `committedReads===0`) | 已修 |

### 2.1 对照表终审(回填)

v5 §3 各项"对照表"行的临时判定按本轮证据回填为终态:F-34→已修(V5-14);F-46→已修(V5-15);F-47→已修(V5-16);F-52/F-54(v5 实测 REFUTED)→已修(V5-17);N-40(v5 实测 REFUTED)→已修(V5-18);U-01→已修(V5-19);V3-24.8/V4-19.5→已修(V5-20);V4-04(PARTIAL)→已修(V5-21);V4-18.3(PARTIAL)→已修(V5-26);V3-16(PARTIAL)→已修(V5-27);F-23 的 cancelTurn 变体→已修(V5-28);R-02→维持 reopened(V5-25,见 §3)。v5 §11 的"中危 V5-10 至 V5-33 本轮未逐项复核"声明就此关闭。

## 3. R-02 专项状态

实现边界与 v5 §3 V5-25 的 Task 9A 裁决一致:file content 只允许 dirfd-relative atomically-bound open(`/proc/self/fd/<dirfd>/<child>`);macOS/Windows 无该 Node primitive,file artifact 注册/durable 校验/metadata-only 校验一律 `artifact_read_capability_unavailable` fail-closed,不物化 bytes;Git artifact 不受影响。安全正例、parent swap 命中真实 `openFileAt` authority 均有具名用例(§2 V5-25 行)。**解除条件不变**:Linux runner 取得原生 `/proc/self/fd` 正例后复核,方可重新评估关闭。

## 4. L-01~20 终态

| 编号 | 主题 | 终态 | 依据 |
|---|---|---|---|
| L-01 | 临时文件泄漏 | 已修 | ENOSPC/替换物清理用例组:`store_publication_removes_temp_files_on_enospc`、`boundary_publication_preserves_a_replaced_temp_file`、`boundary_cleanup_quarantines_a_replacement_after_identity_verification`、`owned_temp_cleanup_defers_quarantine_when_repository_lock_is_replaced`、`reclaimer_release_quarantines_a_replacement_after_identity_verification`(coordinator) |
| L-02 | closeSession 口径 | 已修(重构) | closeSession 收据竞速 + transportEvidence 证据链(kimi-acp.mjs),不再未证明传输退出即报 closed |
| L-03 | openSession 遗留 provider 会话 | backlog | 选模失败路径的 provider 会话回收未实现 |
| L-04 | probe 失败全局撤销 capability | backlog | 行号已漂移,需专项复核后决定(冻结严重度下不入本轮) |
| L-05 | 写超时误报 rpc_closed | 已修 | `write_timeout` 独立错误(jsonl-rpc.mjs:167) |
| L-06 | CLI registry 多字节撕裂 | backlog | `chunk.toString('utf8')` 仍在(registry.mjs:325/:330);可达性受 host 不装 CLI adapter 限制 |
| L-07 | pendingPermissions 只增不删 | backlog | `pendingPermissions.delete` 计数 0(claude-permission-host.mjs) |
| L-08 | releaseApprovalBinding 死代码 | 已修 | runtime.mjs:1921 定义,审批消费点 :3611/:3630 接入调用 |
| L-09 | decision_delivered 后 authorize 重入 | backlog(设计) | 适配器守卫挡住真实重复副作用;状态机循环待设计决定 |
| L-10 | hooks 清理吞错 | backlog | `rmdir(hooksRoot).catch(() => {})` 仍在(finalize.mjs:686) |
| L-11 | 分支头漂移窄竞态 | backlog(设计) | PLAUSIBLE,窗口极窄 |
| L-12 | darwin 秒级 token 同秒复用 | 已修 | libproc 亚秒 start time(platform.mjs:610 ctypes);钉子 `darwin_process_identity_uses_libproc_subsecond_start_time` |
| L-13 | preparing worktree legacy claim 放行 | backlog(设计) | PLAUSIBLE |
| L-14 | gateNonceBinding 近恒真 | backlog(设计) | 证据未被 e2e 消费,需设计决定 |
| L-15 | source binding 无交叉验证 | backlog(设计) | 同上 |
| L-16 | verify 提示 40 位 hex | 已修 | 提示改为「40 或 64 位 hex」(verify.mjs:406/490) |
| L-17 | CLI 对 relay_collab 跳过未知键校验 | 已修 | 通用未知键拒绝,无 relay_collab 豁免(cli.mjs:145-152) |
| L-18 | N-26 用例 skipRelease 空转 | backlog | 真实抛错 release 的 catch 分支仍无用例 |
| L-19 | F-57 inner code 未校验 | backlog(用例侧) | 断言仅比对外层 code,inner detail 未校验 |
| L-20 | 归因备注 | 元项 | 审计方法学备注,不作修复 |

## 5. 本轮新发现与残余

1. V5-30 的全门真跑用例是 35 分钟预算内最重的自测;CI 第三轮的红灯正是它抓到的 coordinator 用例回归,证明负证据有效性,但也意味着该用例失败时定位粒度是"套件内某用例",需进 gate 日志二次定位(现状可接受,不整改)。
2. `linux-native` capability 是本轮为 darwin 全门零跳过策略新增的登记(capabilities 无运行时消费者,negativeCases 仅形状校验);若未来 darwin 需要更多 linux 专属用例豁免,应扩充其 positiveCases 而不是放松 evaluateSuiteRun。
3. hosted 启动 fail-closed(node churn)仍为已知设计内行为,与 v5 §11 结论一致,待设计决定。
4. 三端真实验收(Kimi/Codex/Claude Code 真实 provider)未执行,需单独授权;本报告全部证据来自离线夹具与本机 darwin。
