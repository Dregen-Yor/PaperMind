# 应用名称与图标验收

按[快速开始](../../README.md#快速开始)准备依赖。若修改了[图标母版](../../assets/papermind-icon.svg)，先用 `npm run icons:generate` 更新 [平台图标](../../assets/icons/)。日常验证在仓库根目录执行以下命令。

```bash
npm run icons:check
npm run test:branding
npx vitest run src/tests/branding.test.ts
```

检查 ICNS、ICO 和 Linux 多尺寸 PNG，确认损坏产物会被拒绝。记录平台相关的跳过项，例如系统没有 `desktop-file-validate` 时跳过的桌面入口检查。

## 实机检查

在独立测试账户运行 `npm run dev`，退出后按[运行时安全验收](runtime-security.md)构建并启动当前平台安装包。核对 [PaperMind 身份与图标路径](../../electron/branding.ts)，检查窗口、系统切换器、固定图标和重启后的表现。关闭再打开时确认测试资料仍可读。

| 平台 | 操作与预期 |
| --- | --- |
| macOS | 检查 Finder、Dock 和应用切换器。开发副本标识为 `com.papermind.app.dev`，DMG 中的应用为 `com.papermind.app`。开发副本的临时签名与发行签名、公证分开记录。 |
| Windows | 用 NSIS 安装后检查程序、开始菜单和任务栏。核对应用 ID `com.papermind.app`，在不同缩放比例下查看小图标是否清晰。 |
| Linux | 从带空格的路径启动 AppImage，检查窗口图标和桌面入口。安装脚本生成的桌面文件为 `com.papermind.app.desktop`，`Icon` 与 `StartupWMClass` 均为 `com.papermind.app`。 |

按平台、架构、桌面环境分别记录开发版和安装包结果。缺少对应设备或签名环境时标明未验证。
