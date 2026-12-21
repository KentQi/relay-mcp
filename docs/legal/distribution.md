---
title: relay-mcp 许可范围与分发检查
status: 现行
---

# 许可范围与分发检查

| 范围 | 适用条款及核对位置 |
|---|---|
| 本次迁移后的 relay-mcp 发行物 | [Apache License 2.0 英文原文](../../LICENSE)，标识为 `Apache-2.0`。项目、插件和两个 Skill 使用同一标识。 |
| 迁移前已发布的版本与既有 MIT 代码 | 保留[原 MIT 版权及授权全文](LICENSE-MIT)。迁移前的仓库基线和作者信息见 [NOTICE](NOTICE)。 |
| 项目介绍页与两张 SVG | `docs/index.html` 与 `docs/diagrams/{architecture,workflow}.svg` 均由项目自行维护，不含第三方生成器运行时、模板、图标或嵌入字体。说明见[文档资产声明](THIRD_PARTY_NOTICES.txt)。 |
| 用户项目、模型服务和客户端 | 本仓库的许可证适用于 relay-mcp。接入项目不会为用户作品、模型服务或其他客户端更换许可证。 |

历史记录中有本地账号和自动化提交身份。Git 署名不能证明所有历史贡献者另行授权了专利。本次保留原许可，不对既有贡献代为作出新授权。引入第三方内容前，按[贡献指南](../../CONTRIBUTING.md#许可与再分发)核对权利来源。

## 发布前检查

1. 运行 `node scripts/smoke-plugin.mjs`。测试按完整文件摘要核对 [Apache 官方文本](https://www.apache.org/licenses/LICENSE-2.0.txt) 和历史 MIT 文本，检查包、插件、Skill、README 及打包清单。
2. 分发源码或独立压缩包时，核对根目录的 `LICENSE` 及同一分发物中的 `docs/legal/NOTICE`、`docs/legal/LICENSE-MIT`。分发修改版还应在修改过的文件中标明修改，并保留适用声明。详见 [Apache-2.0 第 4 条](https://www.apache.org/licenses/LICENSE-2.0#redistribution)。
3. 发布文档时确认首页与两张 SVG 仍为项目原创内容，不含第三方生成器资源。若未来引入第三方图文、字体或图标，先核对来源、版本、许可和修改说明，再更新[文档资产声明](THIRD_PARTY_NOTICES.txt)。文档资源不加载到 MCP 进程中。
4. 运行 `npm test` 和 `./verify`。本仓库保持 `private: true`，只使用本地打包检查，不发布到 npm。
