<p align="center">
  <img src="./assets/papermind-icon.svg" width="112" alt="PaperMind">
</p>

<h1 align="center">PaperMind</h1>

PaperMind 是一款本地优先的桌面阅读助手。把 PDF、DOCX 和 Markdown 导入同一个文献库，在阅读器里查找原文、整理笔记，或对照多篇 PDF 提问。也可以打开实时网页，围绕当前页面提问或生成摘要。

## 阅读与整理

导入时，PaperMind 将文件复制到自己的目录。之后移动原文件不会影响阅读。三种格式共用目录、搜索、选区、显示设置和阅读位置恢复。**本地文档中，仅 PDF 支持问答、SAG2 索引、论文摘要、高亮与笔记。**

| 格式 | 单文件上限 | 阅读方式 |
| --- | --- | --- |
| PDF | 256 MiB | 分页、缩放和适宽。可把选区带入对话，从笔记或回答引用跳回原文 |
| DOCX（`.docx`） | 64 MiB | 连续阅读，尽力还原 Word 版式，不保证完全一致 |
| Markdown（`.md`、`.markdown`） | 16 MiB | 连续阅读，支持表格、代码和 KaTeX 公式，禁用原始 HTML |

旧版二进制 `.doc` 不支持，请先转换为 `.docx` 或 PDF。DOCX 导入还会检查解压体积、XML 复杂度和外部资源引用。DOCX 和 Markdown 可调字号、行距与正文宽度。

Markdown 可随文档导入同目录或子目录下的 PNG、JPEG、WebP、GIF。每张上限 12 MiB，每份文档合计上限 128 MiB。越界路径、符号链接和不可用的图片会被跳过。打开文档时在本机解析，无需模型或远程转换。**Markdown 中的 HTTPS 图片可能在阅读时联网加载**，这些图片不会随文档备份。

「阅读星图」汇集已导入的 PDF 和保存的网页记录。选择一颗星可回到论文或重新访问网页，接续已有对话。

## 快速开始

从源码运行支持 Node.js `>=24.22.1 <25` 与 npm `>=10.9.4 <12`。`.nvmrc`、锁文件维护、CI 和发布使用精确基线 Node.js `24.22.1` 与 npm `10.9.4`。

在仓库根目录执行以下命令。`npm ci` 按 `package-lock.json` 安装依赖，并准备 Electron 和原生模块。

```bash
npm run verify:toolchain
npm ci
npm run dev
```

| 系统 | 支持范围 |
| --- | --- |
| Windows | Windows 11 x64 |
| macOS | macOS 13+，Intel x64 或 Apple Silicon arm64 |
| Linux | x64，glibc 2.34+ |

当前发布包未签名、未公证。macOS Gatekeeper 和 Windows SmartScreen 可能在首次运行时拦截应用。请从可信来源下载并核对 SHA-256 校验和。

## 配置模型

打开「设置 → 模型服务」，选择 DeepSeek、OpenAI、Anthropic 或 Ollama。也可以点「添加服务」填写自定义 Base URL 和接口协议。粘贴 API Key 后点「获取模型」，启用需要的模型，或手动添加模型 ID。Ollama 无需 Key。

保存后，可在聊天框底部切换模型。同一服务的模型共用一份 Key。客户端直接请求所选服务。**对话和 JEV 的 API Key 以明文保存在本机 SQLite 中。**

### 论文问答

选择一篇或多篇带文本层的 PDF 提问。SAG2 在本机按页切段、建立索引并用 BM25 召回候选。默认由对话模型扩展关键词、筛选证据并决定是否继续检索。每篇最多检索两跳、保留 8 段证据。问题、相关对话历史、选区或论文证据会按需发送给模型。

在「设置 → 论文检索」可以重建索引，调整多篇论文共用的参考内容上限（默认 120,000 字符），或选择 **JEV / System One**。启用 JEV 后，问题和候选片段会发送到该决策服务，用于判断相关性和证据是否充分。必要时仍由对话模型补充关键词，最终回答始终由对话模型生成。

选择「独立决策模型」后，可使用阿里云百炼（北京）、火山引擎方舟、腾讯云 EdgeOne、Modelink、OpenRouter 或自定义 System One。匹配到同一服务时自动复用对话密钥，也可以单独填写。自定义服务请填写不含 `/systemone` 的根地址、模型 ID 和独立密钥。

JEV 的「测试连接」和实际检索共用系统网络设置。测试只发送固定示例。若出现 HTTP 403，请根据测试按钮下的提示检查服务权限、地区可用性或系统代理。连接失败时不会自动切换服务或重发论文内容。

### 论文摘要

打开 PDF 阅读器的「论文摘要」，选择「图表速览」或「全文精读」。可通过「模型设置」核对模型和服务地址。两种模式都在本机分析 PDF，生成时使用支持图片输入的 OpenAI 兼容模型。

- **速览（默认）**　开篇点明研究问题、新意和主要发现，再结合例子讲解方法、关键对照和结论的适用范围。图表穿插在相应段落中，图前提示读法，图后解释证据。材料充足时约 1,200–1,600 个汉字，最多两张图、一张表，只选与这些图表直接相关的公式。材料不足时精简。模型接收标题、文字节选、所选对象的信息和局部图片。缺少文字的扫描件可能发送最多 3 张整页图片。
- **精读**　发送标题、逐页文本、全部整页图片、解析警告和图表公式目录，由模型通读后选择引用。续写还会发送已有模型输出。请确认整篇论文适合发送。

点击图片可放大，点击来源可回到原页。扫描件、密集多栏和复杂多子图可能漏检或分组有误，请对照原文核实。[输入预算](docs/architecture/configuration.md#产品代码中的限额)超限时会在发送前报错。

每篇论文在本机保留一份可离线阅读的摘要。切换模式后成功生成会替换原报告，失败时保留原报告。速览不支持续写。

### 实时网页

在网页预览中提问时，应用会重新读取当前渲染的网页，向对话模型发送本地解析出的正文、标题层级、代码、表格、公式、图片说明、网址、标题、读取时间、问题和已完成的对话历史。生成网页摘要时，应用把本次提取的正文和可用图片发给 OpenAI 兼容模型。请先确认页面内容适合发送。

本机保留网页地址、标题、来源信息、问答和历史摘要及其引用图片，不归档整页正文或快照。重新打开时访问原网址，内容可能已经变化。

## 数据与备份

Electron 的 `userData` 目录中，`papermind.db` 保存元数据、设置、对话、高亮、索引和摘要。`documents/<id>/` 存放 `source.pdf`、`source.docx` 或 `source.md`，Markdown 本地图片存放在该目录的 `resources/` 中。阅读位置按文档 ID 和源文件哈希保存在 `localStorage`。

在「设置」导出 **v3** 备份，包含文档、可用的源文件、注册的本地图片、网页记录及其他资料和配置。默认清除配置中的 API Key 和 Token，勾选包含凭据会明文导出。阅读位置与渲染缓存不进入备份。

恢复支持 v1 论文备份、v2 文档备份和 v3 备份。**确认恢复会替换当前资料和配置**，建议先导出当前数据，再核对恢复预览。旧网页记录迁移后保留历史结果，访问原文需要重新联网。

## 参与贡献

开发前请阅读[贡献指南](docs/guides/contributing.md)。运行 `npm test` 和 `npm run typecheck` 验证变更，`npm run build` 生成安装包。

### 维护者升级依赖

仅在有意修改依赖时，先切换到精确基线，替换下面的包名和版本占位符，随后核对清单和锁文件。

```bash
npm run verify:toolchain:exact
npm install --save-exact <package>@<explicit-version>
npm ci
npm run verify:install
npm run typecheck
npm test
```

## 文档导航

- [架构与阅读器契约](docs/architecture/overview.md) · [模块与 IPC](docs/architecture/modules.md) · [数据流与恢复](docs/architecture/data-flow.md) · [配置与边界](docs/architecture/configuration.md)
- [功能验收](docs/testing/acceptance.md) · [数据库恢复](docs/testing/database-recovery.md) · [运行时安全](docs/testing/runtime-security.md) · [应用图标验收](docs/testing/app-branding.md)
- [评测工具](bench/README.md) · [品牌资源](docs/brand/README.md)

## License

[MIT](LICENSE) © 2026 Dregen_Yor
