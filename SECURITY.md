# Security Policy / 安全策略

## Supported versions / 支持版本

| Version | Supported |
|---|---|
| main branch | ✅ |

## Reporting a vulnerability / 报告漏洞

**不要用公开 Issue 报告安全漏洞。**

- English: use GitHub's [private vulnerability reporting](https://github.com/KentQi/relay-mcp/security/advisories/new), or email the maintainer **kirroyu@126.com**.
- 中文:请通过 GitHub 私密漏洞报告(同上链接)或发邮件至 **kirroyu@126.com**,我们会在 72 小时内响应。

## Scope notes / 范围说明

这个项目的信任模型特意做了以下声明,审计时可重点关注:

1. `relay_session_end` 只自动执行三类验收入口:`test:` 指向 `.js/.mjs/.cjs` 文件时运行 `node --test`、项目自身 `package.json` 声明的 `scripts.test`(npm test——信任边界是项目自身的 package.json),以及**逐字符命中 `manifest.acceptance.commands` 的 `test:<命令>`**;第三类经 **shell** 执行,白名单条目本身就是仓库属主的授权边界。`.ts/.tsx/.jsx/.mts/.cts` 等其他 JS/TS 后缀只检查文件存在,不执行。`test:` 后既不是可识别的测试文件路径、也未命中白名单时,出场直接被拒;不带 `test:` 的自由文本命令本身不被解析执行。测试路径不得以 `-` 开头(防 CLI 选项注入)、必须位于项目目录内。白名单匹配不做前缀、通配或正则,外部工具须由仓库属主锁版本并审查。
2. 疑似密钥文件(`.env*`/`*secret*`/`*credential*`/`*.key`/`*.pem`/`id_rsa`)与受保护路径(`verify`/`.relay/**`/`tests/**`/`*.test.*`/`*.spec.*`)的改动**不会自动提交**;该安检覆盖所有自动提交点(session_end / init / onboard / restructure)。
3. 已知边界:受保护路径护栏只看未提交 diff,模型中途自行 `git commit` 可绕过本地护栏——最终防线在 CI 与人工抽查(README 有声明)。
