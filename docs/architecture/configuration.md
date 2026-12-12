# Configuration Boundaries

本文区分项目维护配置、用户凭据和有意保留的代码常量。配置是否可由普通用户修改，以这里列出的所有权边界和运行时代码为准。

## Official Docling Configuration

以下字段由项目维护，唯一来源是 [`config/docling-service.json`](../../config/docling-service.json)。应用启动时严格校验并深度冻结配置；设置页只读展示服务地址，不提供覆盖入口。

| 字段 | 当前值 | 用途 |
|---|---|---|
| `schemaVersion` | `1` | 配置结构版本 |
| `baseUrl` | `https://docling.example.com` | 官方 HTTPS 服务根地址；当前是部署前占位地址，预期暂时不可用 |
| `timeoutSeconds` | `60` | 连接测试和 PDF 转换的统一时限 |
| `conversion.fromFormat` / `toFormat` | `pdf` / `json` | 输入输出格式 |
| `targetType` / `imageExportMode` | `inbody` / `embedded` | 正文材料与图片返回方式 |
| `includeImages` / `imageScale` | `true` / `2` | 原始图片提取 |
| `ocr` | `rapidocr`，启用 | 官方 OCR 能力 |
| `formula` | `codeformulav2`，启用 | 官方公式识别能力 |
| `table` | `accurate` / `tableformer_v1_accurate`，启用 | 官方表格结构识别能力 |
| `layoutPreset` | `layout_heron_default` | 官方布局模型预设 |

普通用户不能修改地址、超时、OCR、公式、表格、布局或图片选项。PDF 解析失败时显式报错，不回退到本地解析、端口探测或 SSH 转发。网页 HTML/MHTML 摘要材料仍由 `electron/htmlSummary.ts` 在本地解析，不经过 Docling。

### 本地显示与摘要解析

官方 Docling 配置供主进程的 Docling 转换接口使用。独立论文摘要使用 PDF.js 在本地提取逐页文本和渲染整页 JPEG，再发送给用户所选的 OpenAI 兼容多模态模型。阅读器分别使用 PDF.js、本地打包的 `docx-preview` 和 Markdown parser 显示文档，三种格式的导入和阅读均可在官方服务不可用时使用。

## User-Maintained Secrets

| 设置键 | 用户可写字段 | 存储与备份行为 |
|---|---|---|
| `llm_profiles` | provider API keys | 保存于 SQLite；默认导出置空 |
| `sag2_decision_config` | 决策模式、System One API 根地址、模型、API Key | 保存于 SQLite。默认导出重建四个字段并清空 API Key，丢弃损坏的配置行 |
| `huggingface_token` | token | 兼容设置；默认导出置空 |

Docling 不接受用户凭据或其他运行时配置。`docling:testConnection` 无参数，只测试发布版本内固定的官方服务；启动和备份导入会丢弃旧版 `docling_config`。

### 默认对话模型

新增或编辑配置写盘后，若当前仍选中缺少 API Key 的非 Ollama 出厂项 `default`，应用会将本次保存的可用配置设为默认对话模型，并写入 `llm_profile_chat`。可用配置需要模型名和有效服务地址，OpenAI 兼容接口及 Anthropic 还需要 API Key。用户选择的其他配置和索引配置保持不变。

### SAG2 决策模型

“论文检索”默认使用当前对话模型。旧库缺少设置键时使用该默认值，启动时无需补写。可在设置页保存 JEV 模式，预填 OpenRouter 根地址 `https://openrouter.ai/api/v1` 和模型 `typesafe/jev-1.14`。同一 System One 协议也可配置 TypeSafe 的 `https://api.typesafe.ai/v1` 或支持该协议的 Ollama `http://localhost:11434/v1`，模型 ID 由服务决定。[OpenRouter System One API](https://openrouter.ai/docs/api/api-reference/systemone/submit-a-system-one-request) · [Ollama System One 示例](https://ollama.com/library/tev1)

根地址会去掉末尾斜杠，拒绝 `/systemone` 端点、查询串、片段和 URL 凭据。远程服务使用 HTTPS 和 Bearer API Key，只有 `localhost` 和 `127.0.0.1` 可用 HTTP 或留空 Key。修改草稿地址会清空草稿 Key。地址经规范化后与当前对话配置相同，且对话配置已有 Key 时，可手动复制。测试连接用当前草稿发送示例判断，正式检索会发送问题和候选论文片段。请求从 Electron 渲染进程发出，所用服务或代理需允许该应用来源的跨域请求。

脱敏备份保留模式和地址、模型配置。恢复后的远程 JEV 配置缺少 Key 时，论文检索会提示用户填写。损坏的本地配置会提示重新保存。

## Intentional Constants

| 类别 | 常量/协议 | 所在位置 |
|---|---|---|
| 本地文档导入 | PDF 256 MiB、DOCX 64 MiB、Markdown 16 MiB；Markdown 单图 12 MiB、单文档图片合计 128 MiB | `electron/documentImport.ts`、`electron/markdownDocument.ts` |
| DOCX 预检 | 10,000 条目、单条目 64 MiB、合计 512 MiB、压缩比 200:1、XML 32 MiB / 250,000 元素 / 深度 256 | `electron/docxPreflight.ts` |
| DOCX 渲染 | 精确固定的 `docx-preview@0.4.1` 与 `jszip@3.10.1`，由安装契约校验 | `package.json`、`scripts/lib/install-contract.mjs` |
| Docling 缓存 | pipeline version + 官方配置 SHA-256 | `electron/docling.ts` |
| Docling 安全 | 64 MiB PDF、最多 2 个并发请求、64 MiB JSON、禁止重定向 | `electron/doclingClient.ts` |
| 解析文档 | `ParsedDocument.version = 1`、12 MiB 单图上限 | `src/utils/doclingDocument.ts` |
| 独立论文摘要 | PDF 内容哈希 + `multimodal-pdf-v1` | `src/utils/multimodalPdfSummary.ts` |
| Docling 摘要解析接口 | `parsed-materials-v1` 与来源、解析版本 | `electron/summaryParsing.ts` |
| SAG2 | `sag2-v1`、默认 2 跳、每跳 12 个候选段、每篇最多 8 个证据段、默认 120000 字符上下文 | `src/utils/sag2/`、`src/stores/chat.ts` |
| JEV / System One | 单次 POST，时限 30 秒（含响应读取），请求 48 KiB UTF-8，响应 64 KiB，禁止重定向和自动重试 | `src/utils/sag2/systemOneDecision.ts` |
| benchmark | `--docling-official` 使用生产官方配置；`--docling-json` 可提供绑定原 PDF hash 的离线材料 | `bench/src/productCli.ts` |
| UI | 保存/恢复提示、预览尺寸和交互延时 | 对应 view/component；这些是产品行为常量，不是用户部署配置 |

新增可配置项前，应先确定所有者、信任边界、迁移与备份语义，并同步更新运行时校验、设置 UI 和本页。
