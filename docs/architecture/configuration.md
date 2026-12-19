# 配置与资源预算

## 用户设置与凭据

模型设置保存在 SQLite 的 `settings` 中。对话模型由渲染进程直接请求，服务或代理需要允许应用来源的跨域请求。JEV 测试与检索均经主进程独立的 Chromium 内存会话发出，沿用系统代理，不依赖页面跨域预检。通过本地校验只说明配置格式可用，不能证明服务可达或支持图片。

| 设置键 | 所有权与用途 |
|---|---|
| `llm_profiles` | 未修改的出厂模板仅供界面使用，不写入服务列表。显式空数组表示没有服务，启动时不会从旧 `llm_config` 恢复凭据。每个服务保存一次地址与凭据。`models` 是启用列表，`availableModels` 是候选列表，`custom` 标记自定义服务。`model` 是当前模型，缺少列表的旧配置按单模型使用。聊天框和默认模型共用选择，切换不改变进行中的请求快照。OpenAI 兼容接口和 Anthropic 需要 API Key，Ollama 可免填。论文与网页摘要都要求 OpenAI 兼容接口 |
| `chat_reasoning_mode` | PDF 与网页问答共享快速（fast）、自动（auto，默认）、深度（deep）三档。自动根据问题长度和关键词选择快速或标准推理。已适配的 DeepSeek 和 OpenAI 直连模型使用原生参数，其余配置在手动模式下使用回答提示。仅用于最终问答，不改变检索、标题和摘要。 |
| `llm_profile_chat` | 当前对话配置 ID。仍选中缺少密钥的非 Ollama 出厂配置时，成功保存另一可用配置会自动切换 |
| `sag2_decision_config` | 检索决策的模式、根地址、模型、自定义标记和独立 API Key 或对话配置 ID。未保存过配置时由对话模型决策，已保存的配置损坏时提示重新保存 |
| `ek5_context_chars` | 沿用旧键保存 SAG2 参考内容上限，默认 120,000 字符，可设为 4,000 至 1,000,000，包含证据句编号 |

[模型配置校验](../../src/utils/llmProfile.ts) 禁止 URL 凭据、查询串和片段，远程服务要求 HTTPS，本机回环允许 HTTP。[决策服务](../../src/utils/sag2/decisionProviders.ts) 提供百炼（北京业务空间）、方舟、EdgeOne、Modelink、OpenRouter 和自定义 System One。旧配置保留原地址、模型与独立密钥。填写根地址，客户端追加 `/systemone`。只有 `localhost`、`127.0.0.1` 可在 JEV 下使用 HTTP 或留空 Key。连接测试用合成示例分别验证 `noul` 和四选项 `choice`，两项通过才显示成功。检索请求会包含问题和候选段或已选证据。

复用时只将对话服务 ID 写入 `keyProfileId`，决策配置的 `apiKey` 为空。测试和每轮检索开始时按 ID 核对 OpenAI 兼容服务的完整规范化地址，百炼要求相同业务空间，方舟允许同一北京服务的对话路径 `/api/v3` 对应决策路径 `/api/v1`。来源删除、地址不匹配或缺少密钥时停止并提示重新配置。自定义地址仅用单独填写的密钥。对话服务的测试连接请求模型列表，不更改启用项。

[默认导出](../../src/utils/exportSanitize.ts) 保留模型配置，清空 `llm_profiles`、旧版 `llm_config` 和 JEV 中的 API Key 以及兼容项 `huggingface_token`。JEV 配置只保留白名单字段，损坏行会丢弃。远程 JEV 恢复后缺 Key 时需补填。显式勾选导出密钥会把凭据以明文写入文件。即使默认脱敏，备份也包含文档、消息、网页地址与摘要，应按私有资料保管。

## 产品代码中的限额

| 路径 | 检查与失败边界 |
|---|---|
| [导入与资源](./data-flow.md#原生导入与补回) | 按源文件、DOCX 包结构和 Markdown 图片分别限额。调整预算需更新对应边界测试 |
| [SAG2](../../src/utils/sag2/retrieve.ts) | `RagOptions.sag2Strategy` 只影响当次分层检索。默认每批选 `k = 4` 个区域、`kPrime = 8` 个证据单元，`maxRounds = 2`。三者须为正整数，不随文档大小调整。多目标超出席位时分批。远程选择每批最多接收 `max(6k, 24)` 个章节或 `max(3kPrime, 24)` 个单元 |
| [审核策略](../../src/utils/sag2/audit.ts) | 首轮 `round1SelectionMode` 在对话模式下默认 `local`、在 JEV 模式下默认 `decision`（均可显式覆写），JEV 首轮 `decision` 跳过跨语言对话扩词。默认 `auditPolicy = each-round`，`final-only` 在末轮或候选耗尽时审核。对话审核请求最多 28,000 字符，缺失提示和桥接词各最多 6 条，每条最多 80 字符，每组最多 320 字符 |
| [System One](../../src/utils/sag2/systemOneDecision.ts) | [专用请求](../../src/utils/sag2/jevTransport.ts)单次 POST 限 30 秒，请求 48 KiB、响应 64 KiB，拒绝重定向，无自动重试。分批按 UTF-8 完整请求预留 1 KiB。章节与单元选择使用 `noul`，阈值分别为 0.40 和 0.55，单元无人达标时以 0.42 再筛至多两条 |
| JEV 证据审核 | 默认 `choice` 四分类。充分概率为恰好与过量之和，阈值 0.80。噪声概率为过量与不足且过量之和，阈值 0.50。无关或重复角色的概率达到 0.80 才建议删除。仅显式传入 `auditMode: 'noul-compat'` 才使用同一服务的二元问题，不自动降级 |
| [PDF 阅读材料](../../src/utils/visualSummaryPdf.ts) | 最多 120 页。上下文页图 JPEG 长边目标 1,280 像素，质量参数 0.85，页图合计 48 MiB。超过页数或页图预算时停止生成 |
| [PDF 版面提取](../../src/utils/pdfLayout.ts) | 每页最多 4,000 个文本片段、2,000 条图形线索、100,000 个绘制操作、1,024 个结构节点。全篇最多 120,000 个布局元素。超限时记录警告，限制布局分析，保留逐页全文和上下文页图 |
| [PDF 对象分析](../../src/utils/pdfFigures.ts) | 每页至多 48 个候选对象。图注超过该上限时跳过该页对象分组，保留阅读材料 |
| PDF 速览 | 最多 2 张图、1 张表。每个入选图表最多关联 1 条公式，合计最多 2 条。缺少文字的扫描件最多提供 3 张整页图片。仅在使用 DeepSeek 官方 `deepseek-flash` 生成速览时关闭思考模式 |
| [摘要请求](../../src/utils/parsedSummary.ts) | 文本含提示词、图表目录和续写上下文最多 2 MiB，图片最多 120 张、解码后单张 12 MiB、合计 48 MiB。超限停止发送，生成时限 15 分钟。网页摘要连续 90 秒没有收到正文时终止，使用 DeepSeek 官方 `deepseek-flash` 时关闭思考模式 |
| [PDF 插图](../../src/utils/pdfSummaryReferences.ts) | 每份报告最多 60 个插图对象，单张 12 MiB、合计 24 MiB。按原 PDF 局部渲染，长边目标 1,920 像素，等效页面长边封顶 8,192 像素，JPEG 质量参数 0.94。无法生成或超限的插图保留可核实的来源链接 |
| [论文摘要存储](../../electron/db/documentSummary.ts) | 材料、任务和解析报告分别存储，每条 JSON 负载至多 96 MiB。保存素材时核对格式、文件签名和大小 |
| [实时来源](../../electron/liveWebSource.ts) | 稳定性检查限 8 秒，顶层 HTML 最多 8 MiB。网页问答和摘要共用的解析器另限 200,000 个节点、深度 512 |
| [网页摘要图片](../../electron/webSummaryCapture.ts) | 材料采集限 30 秒。PNG、JPEG、WebP 每张最多 16,000,000 像素和 12 MiB，去重后至多 120 张、共 48 MiB。[临时任务](../../electron/webSummaryTasks.ts) 默认 16 分钟过期 |

`retrieveSag2` 按字段优先采用 `sag2Strategy`。未指定 `maxRounds` 时沿用显式传入的 `maxHops`。未指定 `kPrime` 时，显式传入的 `maxPassages` 同时限制每批选择数和跨轮累计证据数。

## 网页与本地内容

- [预览控制器](../../electron/webPreview.ts) 使用独立的 `persist:papermind-preview` 分区。只允许无凭据 HTTPS 顶层导航，拒绝权限、下载及新窗口。合规的新窗口链接可在原视图打开。用户主动交给系统浏览器的网页地址另按无凭据 HTTP/HTTPS 校验。
- 预览槽传 CSS 像素矩形和同次测量的视口尺寸。主进程分轴换算为设备无关像素，缺少视口时使用页面缩放因子，取整并裁剪到父视图内。缩放或布局变化后重新计算，避免网站遮住应用控件。
- [主窗口 CSP](../../index.html) 在 `connect-src` 和 `img-src` 放行 `papermind-document:`。本地文档链接与网页预览的外部打开策略独立。解析结构仅在当前预览内复用，图片素材按任务隔离，网页记录与备份范围见[数据流](./data-flow.md)。

## 项目维护的运行环境

[安装契约](../../scripts/lib/install-contract.mjs) 核对工具链、精确依赖和锁文件，`npm ci` 通过 [prepare-install.mjs](../../scripts/prepare-install.mjs) 准备 Electron 并验证原生模块。`docx-preview@0.4.1` 与 `jszip@3.10.1` 需配合导入样本及净化回归测试升级。[运行时安全配置](../../config/runtime-security.json) 分别定义 Node 安全下限与允许的 Electron 版本组合，和日常开发工具链范围分开验证。见[运行时验收](../testing/runtime-security.md)。

## 仅供评测的 Docling 转换

桌面端没有 Docling 设置、连接测试或转换通道。启动和备份导入会丢弃旧 `docling_config`，历史图片仍可在本地读取。PDF 摘要由 PDF.js 准备材料，网页问答和摘要由 [htmlSummary.ts](../../electron/htmlSummary.ts) 解析实时来源。

[评测入口](../../bench/src/productCli.ts) 显式指定 `--docling-official` 才启用官方转换，或用 `--docling-json` 提供绑定原 PDF 哈希的离线材料。两者互斥。[项目配置](../../config/docling-service.json) 固定 HTTPS 根地址、时限、OCR、公式、表格、布局和图片选项，[加载器](../../src/utils/doclingConfig.ts) 拒绝多余字段及凭据并深度冻结配置。`https://docling.example.com` 是占位地址，尚未部署时预期失败。[客户端](../../electron/doclingClient.ts) 禁止重定向，时限 60 秒，并发至多 2 个请求，PDF 与 JSON 响应各限 64 MiB。
