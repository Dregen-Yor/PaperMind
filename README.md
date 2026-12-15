<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/concepts/folio/papermind-folio-horizontal-reverse.svg">
    <img src="assets/brand/papermind-logo.svg" width="252" alt="PaperMind">
  </picture>
</p>

<p align="center"><strong>边读论文边提问，点引用回到原文。</strong></p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="docs/guides/reading.md">使用指南</a> · <a href="#配置模型">连接模型</a> · <a href="#数据与备份">数据隐私</a>
</p>

![PaperMind 桌面阅读器。左侧是论文图 2，右侧是中文问答。点击回答里的 p3 后，左侧高亮第 3 页对应的图注。](docs/images/reader.png)

<p align="center"><sub>示例论文与对话 · 点击 p3，回到第 3 页的图注</sub></p>

PaperMind 是一款本地优先的桌面阅读器。把论文、讲义和笔记放进同一个文献库，离线也能读。接入自己的模型后，可以对照多篇论文提问、生成图文摘要，或边读网页边追问。

## 从一张图开始

- **看懂图表。** 打开「论文摘要 → 图表速览」，先看研究问题、关键图表和结论。想细读实验设计，再选「全文精读」。
- **追问细节。** 选中一段原文，点「发送到对话」。接着问“图 2 中选 8 段比选 16 段更准，作者解释了原因吗？”再点页码核对证据。
- **对照多篇论文。** 在「论文问答」勾选几篇 PDF，新建对话，问“这几篇论文用的是同一套测试集吗？哪些数字可以直接比较？”
- **读网页。** 在「网页问答」粘贴文章链接，对照网页里的公式、代码和表格提问，或切换到「摘要」。

读到值得保留的段落，可以在 PDF 中高亮原句、写下笔记。下次从文献库或阅读星图打开资料，就能接着上次的对话读。

<p align="center">
  <a href="docs/images/library.png"><img src="docs/images/library.png" width="49%" alt="文献库，按阅读状态、格式和标签查找文档"></a>
  <a href="docs/images/reading-map.png"><img src="docs/images/reading-map.png" width="49%" alt="阅读星图，查看 PDF 或网页的阅读记录并回到对话"></a>
</p>

## 快速开始

目前可以从源码启动。支持 **Windows 11 x64 / ARM64**、**macOS 13+**（Apple Silicon 或 Intel）和 **Linux x64 / ARM64**（glibc 2.34+）。

1. 在仓库顶部选择 **Code → Download ZIP**，解压后在包含 `package.json` 的目录打开终端。
2. 准备 Node.js `24.22.1` 和 npm `10.9.4`。兼容范围为 Node.js `>=24.22.1 <25` 与 npm `>=10.9.4 <12`。
3. 依次运行以下命令。首次安装会下载 Electron 和原生依赖。

```bash
npm run verify:toolchain
npm ci
npm run dev
```

打开 **文献库 → 导入文档**，选择一篇能复制文字的 PDF。阅读、搜索和高亮都不需要 API Key。想试试问答，接着配置一个模型即可。

<details>
<summary>支持哪些文件？</summary>

| 格式 | 单份上限 | 阅读体验 |
| --- | --- | --- |
| PDF | 256 MiB | 分页、缩放、适宽，支持从引用和笔记跳回原页 |
| DOCX（`.docx`） | 64 MiB | 连续阅读，尽力还原 Word 版式 |
| Markdown（`.md`、`.markdown`） | 16 MiB | 表格、代码、公式和本地配图 |

本地文档中，**仅 PDF 支持问答、索引、论文摘要、高亮与笔记**。旧版 `.doc` 不支持，请先转换为 `.docx` 或 PDF。扫描件可能无法选中文字或精确定位。

</details>

<details>
<summary>我手上有测试安装包，为什么系统提示风险？</summary>

当前测试包未签名、未公证，macOS Gatekeeper 和 Windows SmartScreen 可能拦截。请核对下载来源与维护者提供的 SHA-256 校验和，无法确认来源时请勿运行。

</details>

## 配置模型

1. 打开 **设置 → 模型服务**，选择 DeepSeek、OpenAI、Anthropic 或 Ollama。使用其他服务时，点「添加服务」，选择协议并填写 Base URL。
2. 填入 API Key，点「获取模型」，启用想用的模型。也可以点「手动添加」，输入模型 ID。本机 Ollama 无需 Key。
3. 点「测试连接」，成功后选择「保存并返回」。**同一服务只需配置一次 Key**，之后在聊天框底部切换模型。

论文摘要需要支持图片输入的 OpenAI 兼容模型。[查看设置截图、自定义地址和连接排查](docs/guides/reading.md#连接模型)

## 数据与备份

- **保存在本机**　文档原件保存在应用数据目录的 `documents/<id>/`，笔记、对话和摘要也留在本机。**API Key 以明文存放在本机 SQLite 数据库中。**
- **发送给模型**　提问时会发送问题和相关材料。全文精读会发送整篇论文的文字和所有页面图片。网页问答和摘要会读取当前页面。使用前请确认内容适合交给所选服务。[各功能发送的内容](docs/guides/reading.md#模型会收到什么)
- **换设备**　在「设置 → 数据管理」导出备份，默认不含密钥。**恢复会替换现有资料和配置**，请先备份目标设备上的数据。

## 参与贡献

欢迎从[贡献指南](docs/guides/contributing.md)开始。PaperMind 使用 Vue 3、TypeScript 和 Electron，数据存储在 SQLite 中。

<details>
<summary>开发、测试与维护</summary>

- [应用架构](docs/architecture/overview.md) · [模块与 IPC](docs/architecture/modules.md) · [数据流与恢复](docs/architecture/data-flow.md) · [配置与限额](docs/architecture/configuration.md)
- [功能验收](docs/testing/acceptance.md) · [数据库恢复](docs/testing/database-recovery.md) · [运行时安全](docs/testing/runtime-security.md) · [应用图标验收](docs/testing/app-branding.md)
- [评测工具](bench/README.md) · [品牌资源](docs/brand/README.md)

运行 `npm test` 和 `npm run typecheck` 验证变更，`npm run build` 生成安装包。

### 维护者升级依赖

仅在有意修改依赖时使用。切换到精确基线，替换包名与版本占位符，随后核对清单和锁文件。

```bash
npm run verify:toolchain:exact
npm install --save-exact <package>@<explicit-version>
npm ci
npm run verify:install
npm run typecheck
npm test
```

</details>

## License

[MIT](LICENSE) © 2026 Dregen_Yor
