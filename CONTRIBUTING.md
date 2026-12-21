# 贡献指南 / Contributing

谢谢你对 relay-mcp 的兴趣!这个项目自己就跑在自己的接力协议上——**给它贡献代码,请按 START.md 干活**。

Thank you for your interest in relay-mcp! The project dogfoods its own relay protocol — **to contribute, just follow `START.md` in the repo root.**

## 开发流程(即 relay 六步协议)

1. **进场**:通读根目录 `START.md`,跑 `./verify` 确认全绿;
2. **认领**:从 `TASKS.md` 待办区选任务(或与维护者讨论新任务,必须带可判定的 `验收:` 行),开工前 `relay_claim`(或手动把任务行标为 `[~] (你的名字, 日期)`);
3. **实现**:小步提交;引擎源码在 `src/`,模板在 `templates/`(模板运行时读取,改模板=改规范,走 `DECISIONS.md`);
4. **自验**:运行 `npm test` 和 `./verify`。暂存后运行 `node scripts/check-public-tree.mjs`，检查 Git 跟踪的本地文件和文档中的个人路径。另请人工检查差异与验收记录，移除凭据和原始会话内容;改动涉及 Node 版本行为时,至少在两个 Node 大版本上各跑一遍;
5. **出场**:PR 描述写清"做了什么/为什么/验收证据(命令输出)";所有 CI 检查绿 + 维护者 review 通过后合并;
6. **不绿不合并**:CI 红的 PR 不会被看第二眼——这不是态度,是协议。

## 约定

- **零运行时依赖**:只用 `node:` 内置模块,禁止引入任何 npm 依赖(开发工具除外);
- **模板即真相**:项目脚手架/入口文件的内容只改 `templates/`,生成的文件是投影,不要直接改投影侧样例;
- **规则改动走修宪**:新增/修改检查器(R1–R13)必须同步 docs-design/CONTRACT.md 的规则表、AGENTS 模板与操作手册,多处一致才算完整;
- **非破坏铁律**:任何写盘操作对已存在的用户文件必须先备份(`*.relay-bak-*`),永不删除。

## 报告问题

用 Issue 模板。涉及安全漏洞请走 `SECURITY.md`,不要公开 Issue。

## 更新项目介绍页与示意图

项目首页 `docs/index.html` 是项目自行维护的单文件页面，直接修改 HTML、CSS 和原生 JavaScript。它不依赖外部运行时、第三方字体或生成器模板。修改后检查桌面与手机布局、浅色与深色、减少动态效果模式，以及接力拖动、验收切换、安装标签和复制按钮，再运行 `node scripts/check-public-tree.mjs`。

README 的两张示意图来自 `docs/diagrams/` 的可编辑 JSON。用 Archify 3.4.0 更新图时，复核 JSON 中的源码行、仓库提交和条件分支；README 使用静态 SVG，生成器声明和字体内嵌许可继续保留在 SVG 与 `docs/legal/THIRD_PARTY_NOTICES.txt` 中。首页不消费这些生成物。

```sh
mkdir -p out/overview
cp docs/diagrams/*.json out/overview/
cp docs/diagrams/overview.archify.txt out/overview/candidate.archify.md
node "$HOME/.codex/skills/archify/bin/archify.mjs" finalize explainer \
  out/overview/candidate.archify.md out/overview/diagram-preview.html --repo-root .
```

仅从该输出核对示意图时，不要把生成的 Archify 页面覆盖到 `docs/index.html`。

## 许可与再分发

- **提交贡献**。请确认你有权提交这些内容。依 [Apache-2.0 第 5 条](LICENSE)，有意提交给项目以供纳入的贡献默认按 Apache-2.0 授权，明确声明其他条款或另有协议的情形按相应约定处理。引入第三方材料时，请给出来源、版本、适用许可和修改说明。
- **分发副本**。随源码或制品提供完整的 `LICENSE`，保留相关署名、版权、专利和商标声明。本项目的 [NOTICE](docs/legal/NOTICE) 和[历史 MIT 授权](docs/legal/LICENSE-MIT) 随分发包提供。修改后再分发时，请在每个修改过的文件中醒目标明已经修改，并按第 4 条保留适用的 NOTICE 内容。
- **发布图文**。分发介绍页或图表时保留内嵌的软件和字体声明。更换资源时同步更新[第三方材料清单](docs/legal/THIRD_PARTY_NOTICES.txt)。Apache-2.0 的商标条款见第 6 条。
- **发布前检查**。运行 `node scripts/smoke-plugin.mjs` 核对声明、许可全文和打包清单，再运行 `npm test` 与 `./verify`。本项目不向 npm 发布。未经明确授权，请勿替历史贡献者承诺新增专利授权。

Unless explicitly stated otherwise, contributions intentionally submitted for inclusion are licensed under Apache-2.0, subject to any separate agreement. Keep applicable notices, the original MIT grant and a copy of the license with redistributions. Mark modified files and preserve the embedded notices in exported documentation.
