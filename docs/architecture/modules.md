# 模块与接口

## 页面与阅读器

[路由表](../../src/router/index.ts) 使用 hash history。`/` 重定向到 `/library`，文献库静态导入，其余页面按需加载。

| 页面 | 路由 | 职责 |
|---|---|---|
| [LibraryView](../../src/views/LibraryView.vue) | `/library` | 知识库、批量导入、筛选与元数据 |
| [DocumentReaderView](../../src/views/DocumentReaderView.vue) | `/library/:documentId` | 文档身份、补回、适配器注册、PDF 问答与摘要及笔记插槽 |
| [ReadingMapView](../../src/views/ReadingMapView.vue) | `/reading-map` | 按标题和类型筛选 PDF 与网页，核对目标后跳转到阅读页或预览页 |
| [WebPreviewView](../../src/views/WebPreviewView.vue) | `/web-preview` | 实时预览、网页历史、问答与摘要 |
| [ChatView](../../src/views/ChatView.vue) | `/chat` | 对话、选定论文与外部上下文 |
| [SettingsWindow](../../src/components/SettingsWindow.vue) | 应用浮窗，旧 `/settings` 入口在文献库打开 | 模型服务与默认模型，内嵌 [SettingsView](../../src/views/SettingsView.vue) 的检索和数据管理。打开时隐藏网页原生视图，返回后恢复布局 |

[ChatPanel](../../src/components/ChatPanel.vue) 用于论文问答和 PDF 侧栏。[WebQaPanel](../../src/components/WebQaPanel.vue) 按轮次展示网页来源。两者共用 [ChatAvatar](../../src/components/ChatAvatar.vue)、[ChatComposerFooter](../../src/components/ChatComposerFooter.vue) 和[对话样式](../../src/styles/chat.css)，草稿仍由各自的 store 管理。

`src/components/document/` 包含共享的 `DocumentReaderShell.vue`、`RendererHost.vue` 和 3 个适配器。生命周期和控件归属见[统一阅读器契约](./overview.md#统一阅读器契约)。

| 适配器 | 工作范围 |
|---|---|
| `PdfDocumentRenderer.vue` | 将共享操作映射到 [PdfViewer](../../src/components/PdfViewer.vue) 的 PDF.js 分页渲染、缓存、文本层、高亮与证据定位。工具栏归阅读壳 |
| `DocxDocumentRenderer.vue` | 校验源文件大小与哈希，调用 `docx-preview`。由 [docxRenderPolicy.ts](../../src/utils/docxRenderPolicy.ts) 限制渲染选项、净化 DOM/CSS、识别标题层级 |
| `MarkdownDocumentRenderer.vue` | 校验源码大小与哈希，由 [documentMarkdown.ts](../../src/utils/documentMarkdown.ts) 改写图片 token、渲染并净化 Markdown/KaTeX，建立标题锚点和文本索引 |

## 状态与编排

`src/stores/` 有 8 个 Pinia store。草稿仅在当前应用进程中保留。异步回写按原来的文档、会话和编辑版本归属，防止切页后覆盖新内容。

| 文件 | 负责的状态 |
|---|---|
| `document.ts` | 所有格式的文档和知识库，`pdfDocuments` 是派生子集 |
| `libraryImport.ts` | 排队的原生导入批次、固定的目标库、进度与结果复核 |
| `libraryWorkspace.ts` | 当前知识库、搜索、筛选、排序及各文档独立的延迟删除和撤销 |
| `highlight.ts` | 按文档共享的 PDF 高亮、笔记草稿与写入队列 |
| `chat.ts` | 模型配置、会话运行、SAG2 检索、回答流及按文档协调论文摘要任务 |
| `chatDrafts.ts` | 按会话隔离输入框与划选上下文 |
| `webQaDrafts.ts` | 按入口 URL 和会话隔离草稿，含各网页的新对话草稿 |
| `visualSummary.ts` | PDF 摘要材料与目录准备、生成队列、引用解析、报告保存、续写和取消 |

- [ragPipeline.ts](../../src/utils/ragPipeline.ts) 编排多论文检索与生成。`src/utils/sag2/` 管理索引、BM25 和证据决策。[providerStreams.ts](../../src/utils/providerStreams.ts) 校验各服务的流式结束标记。
- [multimodalPdfSummary.ts](../../src/utils/multimodalPdfSummary.ts) 生成临时逐页材料并持久化可引用对象目录。主进程与渲染进程共用 [pdfSummaryCatalog.ts](../../src/utils/pdfSummaryCatalog.ts) 校验目录格式和版本。[parsedSummary.ts](../../src/utils/parsedSummary.ts) 为论文和网页分别构造模型输入。
- `src/composables/` 下的 `useWebPageHistory.ts`、`useWebQa.ts`、`useWebSummary.ts` 分别协调网页身份、问答轮次与摘要历史，直接调用对应桥接接口。

### PDF 摘要的两阶段解析

1. [visualSummaryPdf.ts](../../src/utils/visualSummaryPdf.ts) 准备全文和整页 JPEG。[pdfLayout.ts](../../src/utils/pdfLayout.ts) 从 PDF.js 读取文字几何、位图实例、绘制操作边界和可用的原生结构，按 [ParsedDocumentV2](../../src/types/documentAnalysis.ts) 组织页面、提取版本和哈希输入类型。DOCX 和 Markdown 仅预留流式锚点接口，暂未启用摘要。
2. [pdfStructure.ts](../../src/utils/pdfStructure.ts) 生成 `StructuredDocument`。[pdfBlocks.ts](../../src/utils/pdfBlocks.ts) 组织文本行、跨行图注和段落，判断栏位与阅读顺序。[pdfFigures.ts](../../src/utils/pdfFigures.ts) 生成图表候选，关联图注，检查与其他内容的重叠。[pdfFormulas.ts](../../src/utils/pdfFormulas.ts) 在剩余文本中先匹配编号与算式主体，再合并上下标、分式和邻近符号。

两阶段解析均在本地执行。[PaperAbstractPanel.vue](../../src/components/PaperAbstractPanel.vue) 提供「图表速览」和「全文精读」两种模式，模式选择只影响下一次生成。

- 速览由 [pdfQuickSelection.ts](../../src/utils/pdfQuickSelection.ts) 筛选可内嵌图表，并仅为入选图表关联公式。应用准备文字节选和局部图片，校验模型返回的 JSON 并组装摘要。
- 精读由模型阅读完整目录、逐页文本和页图，生成带对象引用的 Markdown。仅精读可续写。
- [pdfSummaryReferences.ts](../../src/utils/pdfSummaryReferences.ts) 核对引用并按原 PDF 区域处理插图。[markdown.ts](../../src/utils/markdown.ts) 将独立图片和紧跟的来源段落排为带图注的插图。

### PDF 问答的 SAG2 分层检索

- [scope.ts](../../src/utils/sag2/scope.ts) 解析章节子树与对象，缓存可引用性并记录重叠目标。[ranking.ts](../../src/utils/sag2/ranking.ts) 融合章节和正文排名，在选定区域内构建单元候选并分配席位。
- [retrieve.ts](../../src/utils/sag2/retrieve.ts) 编排每轮两级选择、证据审核及复核。[decision.ts](../../src/utils/sag2/decision.ts) 定义共用契约，[Chat](../../src/utils/sag2/chatDecision.ts) 与 [System One](../../src/utils/sag2/systemOneDecision.ts) 分别构造无页码请求。[audit.ts](../../src/utils/sag2/audit.ts) 统一覆盖与噪声判断，保护显式目标和对象。
- [diagnostics.ts](../../src/utils/sag2/diagnostics.ts) 定义逐轮候选、审核、保留与停止原因。[packing.ts](../../src/utils/sag2/packing.ts) 按多论文预算打包并核对目标覆盖。策略和审核结果只用于当次检索，不改变持久化索引或数据库结构。

### 实时网页的两阶段解析

1. [htmlSummary.ts](../../electron/htmlSummary.ts) 用 parse5 提取实时 DOM 元素，保留标题级别、代码缩进、表格单元格、图注、锚点和公式的 TeX 或 MathML。资源定位数据只在主进程使用。
2. [webStructure.ts](../../electron/webStructure.ts) 通过 `sectionId` 表示标题父子关系和正文所属章节，通过 `relatedIds` 关联内嵌材料及编号提及。问答通过 [webQaPrompt.ts](../../src/utils/webQaPrompt.ts) 组织文本，摘要使用同一份结构并单独获取图片。详见[实时网页记录](./data-flow.md#实时网页记录)。
3. [webCitations.ts](../../src/utils/webCitations.ts) 将材料映射为本次请求的短编号。问答预览、保存和摘要共用同一转换逻辑，优先显示原图表编号，其次使用章节标题。网页摘要的图片别名仅能解析到本次附带的图片。旧记录仅在展示和组装历史时清理，不能用当前页面反查旧编号。

[引用处理](../../src/utils/citationDisplay.ts) 供网页和 PDF 共用，按各自的证据目录校验编号，保护 Markdown 代码并按句保留最相关的一处引用。句末标点后的引用归入前句，连续同来源的陈述只在末处显示。标题、独立无引用段落、表格单元格和图片会中断合并。网页按章节或有编号的图表分配短标签，悬浮查看标题，点击时通过 [webCitation.ts](../../electron/webCitation.ts) 在当前网页定位并临时高亮。PDF 按文档与页码合并，单条原句直接跳转，多条原句在同一链接中分别编码，点击后选择原句定位。PDF 摘要沿用对象目录与原图校验。


## 主进程与存储

[electron/main.ts](../../electron/main.ts) 负责单实例、窗口和协议注册。[documentImport.ts](../../electron/documentImport.ts) 协调原生选择、内容检查和补回。[documentProtocol.ts](../../electron/documentProtocol.ts) 只读受管文件。[documentFiles.ts](../../electron/documentFiles.ts) 协调目录变更和 SQL 提交。[webPreview.ts](../../electron/webPreview.ts) 按主窗口管理网页视图，委托 [liveWebSource.ts](../../electron/liveWebSource.ts) 冻结实时来源、[webSummaryCapture.ts](../../electron/webSummaryCapture.ts) 准备摘要材料。

[electron/db/index.ts](../../electron/db/index.ts) 初始化 SQLite、协调迁移与恢复，组装仓库和 PDF 类型检查。[当前 schema](../../electron/db/schema.ts) 有 23 张表。旧网页表仅作为迁移输入。

| 用途 | 表名 |
|---|---|
| 文献库与批注 | `knowledge_bases`、`documents`、`document_resources`、`highlights` |
| 对话、配置与索引 | `conversations`、`messages`、`settings`、`document_structures`、`document_indexes` |
| 论文摘要 | `document_abstracts`、`document_summary_records`、`document_summary_assets` |
| 网页历史 | `web_pages`、`web_qa_sessions`、`web_qa_messages`、`web_summaries`、`web_summary_assets` |
| 历史数据兼容 | `document_trees`、`document_parses`、`document_assets`、`abstract_checkpoints` |
| 文件提交标记与迁移版本 | `paper_file_transactions`、`papermind_schema_versions` |

## IPC Surface

Linux 桌面入口使用 `--papermind-open %f`，Windows 的“打开方式”使用 `--papermind-open "%1"`。主进程串行处理首次启动及后续实例请求，用户在原生对话框选择知识库后，按指定知识库执行导入校验。单向事件 `document:opened` 只向主窗口传文档 ID，页面重新读取记录后打开阅读器。

`window.db` 暴露 14 个 namespace，共 66 个调用通道。`window.preview` 另有 10 个调用通道。下表列出全部 76 个调用的命名空间和通道后缀。

| namespace | 通道后缀 |
|---|---|
| `document` | `list`、`get`、`update`、`selectAndImport`、`remove`、`sourceUrl`、`readPdfSource`、`inspectMetadata`、`fillPdfMetadata`、`resources`、`repair`、`openSource`、`openExternalUrl` |
| `documentStructure` | `get`、`put` |
| `documentSummary` | `get`、`save`、`saveAsset`、`readAsset` |
| `webQa` | `upsertPage`、`listPages`、`getPage`、`listSessions`、`getSession`、`createSession`、`appendTurn`、`updateMessage`、`removeSession`、`removePage` |
| `webSummary` | `listByPage`、`get`、`start`、`complete`、`fail`、`cancel`、`remove`、`readAsset` |
| `docling` | `readAsset` |
| `paperAbstract` | `get`、`save` |
| `kb` | `list`、`create`、`rename`、`remove` |
| `chat` | `listConversations`、`createConversation`、`updateConversation`、`removeConversation`、`addMessage`、`updateMessage` |
| `highlight` | `listByDocument`、`create`、`remove`、`update` |
| `jev` | `request`、`cancel` |
| `settings` | `get`、`set` |
| `data` | `export`、`export-file`、`counts`、`clear`、`import` |
| `index` | `list`、`get`、`set` |
| `preview` | `open`、`setBounds`、`back`、`forward`、`reload`、`close`、`openExternal`、`readCurrentSource`、`locateCitation`、`prepareSummary` |

[JEV 请求](../../electron/jev.ts)按发送窗口隔离取消标识。主进程验证配置和请求体，只向指定根地址追加 `/systemone` 发出 POST。仅方舟官方北京决策地址追加 `ark-beta-systemone-api: true` 请求头。[传输层](../../src/utils/sag2/jevTransport.ts) 在原有 `jev:request` 和 `jev:cancel` 通道上支持混合问题，按请求逐项核对 `noul` 分数及 `choice` 选项、概率分布与可选置信度。纯分数响应省略 `choices`，失败仅返回固定分类的错误。能力探测仅使用合成文本。测试连接时并行查询系统代理策略，只显示直连、代理或混合策略，不显示代理地址或原始服务错误。

`data:export-file` 对应 `window.db.data.exportFile`。`preview:state` 是单向事件，由 `window.preview.onState` 订阅，单独计数。

`paperAbstract` 以文档 ID 存取论文摘要报告。`documentSummary` 按 `paper` 来源存取材料、任务和报告，数据库及备份中的来源类型为 `document`。结构化摘要复用已有 IPC 通道。

- `paperAbstract:save(report, native)` 传入展示报告及解析报告。主进程校验 PDF 类型后，调用[摘要仓库](../../electron/db/documentSummary.ts)的 `publish`，在同一 SQLite 事务中保存两份报告和任务完成标记。省略第二个参数时保留原有单份报告写入路径。
- `documentSummary:readAsset(id, sourceId)` 传入文档 ID 时检查 PDF 类型和素材归属。读取旧版页图缓存时提供文档 ID。仅传素材 ID 的读取方式仍兼容旧调用，`docling:readAsset` 仅用于本地历史图片。网页图片用 `webSummary:readAsset` 核对摘要与素材 ID。

修改通道时，对照 [IPC 契约](../../src/types/ipcContract.ts)、[preload](../../electron/preload.ts)、[处理器](../../electron/ipc.ts)、`src/types/db.d.ts` 和 `src/types/webPreview.d.ts`。同步维护 `src/tests/setup.ts`、`src/tests/ipcContract.types.ts` 与 `src/tests/ipcContract.scenario.test.ts`。

## 评测边界

[bench](../../bench/README.md) 独立于 Electron。`npm run bench:pdf` 复用桌面端的 PDF 基础提取和语义分组，支持离线回放历史裁剪及核对人工标注。它不调用摘要模型，无法衡量模型选图和界面回跳效果。

`npm run bench:pdf-speed` 在 Node 中复用论文材料准备与引用解析，默认离线规划单请求和分节并行实验。仅显式使用 `--live` 时通过 `BENCH_LLM_API_KEY` 向 DeepSeek 发送论文材料。实验不读应用设置或历史报告，不改变桌面端生成逻辑。计时口径和质量核对见[速度与引用对照](../../bench/README.md#论文摘要速度与引用对照)。

`npm run bench:product` 保留 E-k5 与 Docling 的历史评测路径，`--smoke` 使用合成输入和固定输出。该结果不能代表当前桌面 SAG2/JEV 检索、本地多模态论文摘要或 GUI/IPC 验收。评测服务约束见[配置](./configuration.md)。


### 桌面构建边界

桌面构建仅启用 SAG2。Vite 检查渲染进程、主进程和 preload 的输出模块，禁止引入评测入口和专用检索实现。PDF.js 在构建时打入网页资源，Node Canvas、Transformers 和 ONNX 只供开发与评测使用。各平台的打包白名单只复制桌面构建输出及 SQLite、Sharp 所需运行时。打包后检查 ASAR 根目录、实际依赖和目标平台原生库，并在打包应用内运行 SQLite 和 Sharp 探针。
