# 运行时安全验收

以下版本来自仓库的[运行时策略](../../config/runtime-security.json)和[依赖清单](../../package.json)。策略用于核对实际执行文件，不能代替依赖漏洞审计或安装包签名检查。

| 检查对象 | 预期 |
| --- | --- |
| 本地开发 | Node.js `>=24.22.1 <25`，npm `>=10.9.4 <12`。锁文件、CI 和发布使用 Node.js `24.22.1`、npm `10.9.4`。 |
| Node 安全版本下限 | 22、24、26 三条分支分别为 `22.23.4`、`24.22.1`、`26.12.1`。开发和构建仍限定在 24 分支。 |
| 已批准的 Electron 组合 | Electron `44.11.3`、内嵌 Node.js `24.22.2`、Chromium `152.0.7977.169` 必须同时匹配，批准项需要官方来源链接。 |

## 安装与探测

在仓库根目录按顺序运行。若使用可复现基线，再执行 `npm run verify:toolchain:exact`。

```bash
npm run verify:toolchain
npm ci
npm run verify:install
npm run security:runtime
npm run security:test
npm run test:install
```

1. 检查[运行时探针](../../scripts/check-runtime.mjs)打印的 Electron、Node、Chrome、平台和架构。核对内嵌 Node 时使用探针结果。原生探针应成功执行 SQLite 查询得到 42，并用 Sharp 校验 2×2 PNG。
2. [拒绝用例](../../scripts/tests/runtime-security.test.mjs)覆盖未达下限、未知分支、预发布版本、未批准组合、Chromium 不符和普通 Node 冒充 Electron。核对跳过项及平台原因。
3. 验收安装包时在目标平台运行 `npm run build`。[afterPack](../../scripts/check-packaged-runtime.cjs)重新探测包内执行文件，检查两个原生绑定实际位于 `app.asar.unpacked`。成功后核对资源目录中 `runtime-security.json` 的版本、构建 Node、策略 SHA-256 和原生探针结果。检查失败应中止构建，不得沿用旧证明。

## 应用边界

```bash
npx vitest run src/tests/ipcSecurity.test.ts src/tests/ipcContract.scenario.test.ts src/tests/documentProtocol.test.ts
npx vitest run src/tests/webPreviewController.test.ts src/tests/serviceSecurity.test.ts src/tests/systemOneDecision.test.ts
```

- 仅注册应用窗口的主 frame 且入口 URL 匹配时允许 IPC，比较时忽略路由哈希。单独检查参数和权限，包括 PDF 专属操作、资源归属、只读协议和符号链接拒绝。
- 网页预览隔离于应用窗口。检查不安全的导航、下载和权限请求被拒绝，关闭后释放子视图。
- 服务地址校验拒绝混淆主机、嵌入凭据及远程明文 HTTP。检查分块响应也受解码字节预算限制，JEV 请求拒绝重定向并可取消。
