# Module Map

本文列出当前代码中的主要模块与真实职责。它描述“现在有什么”，不把计划中的 service 层或历史实验写成已完成实现。

## Renderer and Shared Source

### `src/views/`

| 页面 | 路由 | 职责 |
|---|---|---|
| `LibraryView.vue` | `/library` | 知识库、PDF/DOCX/Markdown 导入、类型筛选、搜索和批量操作 |
| `ReadingMapView.vue` | `/reading-map` | 跨论文阅读关系与摘要入口 |
| `DocumentReaderView.vue` | `/library/:documentId` | 文档加载/补回、共享阅读壳、三个格式适配器的注册、PDF 批注/问答/摘要扩展 |
| `WebPreviewView.vue` | `/web-preview` | 隔离实时网页预览、页面记录、问答和历史摘要 |
| `ChatView.vue` | `/chat` | 通用对话与外部上下文 |
| `SettingsView.vue` | `/settings` | provider、SAG2 决策配置与连接测试和数据设置 |

`/` 重定向到 `/library`，不存在单独的 Home 页面。路由使用 hash
history；`LibraryView` 静态导入，其余页面懒加载。

### `src/components/`

该目录包含 13 个直接组件，主要分组如下：

- 对话：`ChatPanel.vue`、`ChatProfileSelect.vue`、`ChatSources.vue`、
  `ParamPanel.vue`；
- 阅读与资料：`PdfViewer.vue`、`NotesPanel.vue`、
  `PaperMetadataEditor.vue`、`ReadingStarMap.vue`；
- 摘要与网页：`PaperAbstractPanel.vue`、`WebAbstractPanel.vue`、
  `WebQaPanel.vue`；
- 内容渲染：`MarkdownContent.vue`。

`document/` 子目录是统一阅读器，不计入上面的 13 个组件：

| 组件 | 职责 |
|---|---|
| `DocumentReaderShell.vue` | 能力驱动的工具栏、目录/搜索、阅读样式、类型化错误与恢复操作、移动端面板、扩展插槽 |
| `RendererHost.vue` | 按代次挂载适配器组件，隔离渲染异常并转成 `RENDERER_FAILED` |
| `PdfDocumentRenderer.vue` | 把共享契约翻译成 `PdfViewer` 操作；声明分页、缩放和全部 PDF 能力 |
| `DocxDocumentRenderer.vue` | 读取受管源字节并核对哈希，`docx-preview` 渲染到游离节点，净化后放入 shadow root |
| `MarkdownDocumentRenderer.vue` | 读取受管源码并核对哈希，复用共享 parser、图片 token 改写与 DOMPurify 净化 |

扩展插槽仅在适配器声明了对应能力且调用方提供了插槽时挂载。PDF 工具栏由壳统一拥有，包含页码输入、总页数、缩放和适合宽度；PDF.js 渲染、缓存、高亮和证据区域定位仍留在 `PdfViewer.vue`。

DOCX 与 Markdown 适配器声明目录、搜索、选区和阅读样式四项能力，不声明分页、缩放，也不挂载 PDF 的问答、摘要或笔记扩展。两者都提供分层标题目录、不区分大小写的纯文本搜索、锚点优先的流式阅读位置，以及字号、行距和正文宽度设置。DOCX 的标题层级取自文档自身的样式表（`heading N` 样式名或 `outlineLvl`，含 `basedOn` 继承），因此本地化的样式名也能生成目录；字号调整按比例缩放整页，窄窗口下页面改为随视口重排。

统一阅读位置由 `useDocumentReader` 按文档 ID 与源哈希写入 `localStorage`；PDF 适配器只消费一次旧 ID-only 阅读位置并按实际页数夹取，避免迁移到新字节。原文件通过 `window.db.document.sourceUrl/repair` 获取协议 URL 或原生精确哈希补回，renderer 不读取路径。批注的共享状态归 `highlight` store；会话运行状态归 `chat` store。`MarkdownContent.vue` 只允许渲染摘要结果中已提供的资源引用。

### `src/stores/`

| Store | 职责 |
|---|---|
| `document.ts` | 全格式本地文档与知识库、元数据变更；`pdfDocuments` 是供问答/摘要入口使用的 PDF 子集；`requirePdfDocument` 在 renderer 侧复查原生类型 |
| `highlight.ts` | 按文档缓存的 PDF 高亮与笔记，读写前复查文档类型 |
| `chat.ts` | profile/provider（含连通性探测与模型列表拉取）、会话 run 与决策配置快照、SAG2、生成和独立论文摘要状态 |
| `chatDrafts.ts` | 按会话保存草稿和外部上下文 |
| `webQaDrafts.ts` | 按网页入口 URL 和会话隔离问答草稿，每个网页单独保留新对话草稿 |
| `libraryImport.ts` | 批量导入队列和进度 |
| `libraryWorkspace.ts` | Library 页面选择、搜索、排序和移动/删除状态 |
| `visualSummary.ts` | PDF 摘要材料、生成、缓存和取消 |

`chat.ts` 是当前实际编排中心。未来可以拆出 provider、run、retrieval 和 summary service，但这些层目前尚未实现。

### `src/composables/`

`useDocumentReader.ts` 定义惰性 renderer 注册表与 `DocumentRendererExpose` 接口，使用共享 reducer 管理加载状态，以单调代次隔离迟到结果，等待旧适配器释放后挂载新组件。适配器接收取消信号，拥有自己的 DOM、监听器和观察器；共享控制器在切换/卸载时调用 `dispose()`，按 `documentId + sourceHash` 持久化阅读位置。恢复命令由壳以文档 ID 和代次交给路由层，壳与适配器均不调用 Docling。

其余 composable 负责网页问答与局部持久化逻辑。它们可以调用窄范围的 `window.db` API；架构上不存在“所有 IPC 必须经过 store”的统一规则。

### `src/utils/`

`src/utils/` 有约 60 个顶层工具模块，可按产品角色划分：

- 论文问答：`sag2/` 提供按页切段、索引缓存与持久化、BM25 多跳检索和证据决策。`sag2/retrieve.ts` 复用 BM25 文档频率统计提取本地桥接词。`sag2/systemOneDecision.ts` 负责远程判定请求、取消、有界读取与 `noul` 解析。`ragPipeline.ts` 编排检索与生成，并在多篇论文之间共享 JEV 的补救扩词。`ek5/` 和 `transformersEmbedder.ts` 继续供 E-k5 评估使用；
- `sag2/decisionConfig.ts` 为 chat store、SQLite settings 写入和备份处理提供同一套配置校验，`exportSanitize.ts` 负责默认导出的凭据脱敏；
- provider 与 stream：`llm.ts`、`providerStreams.ts`、
  `answerMessages.ts`、`buildGeneration.ts`；
- 摘要：`multimodalPdfSummary.ts` 准备 PDF 文本与整页原图并裁剪图表，`parsedSummary.ts` 发送模型请求；
- PDF/内容：PDF 文本、页码、引用、Markdown 和 LaTeX 处理；
- 统一阅读：`documentReader.ts`（状态 reducer 与位置键）、`documentValidation.ts`、`documentMarkdown.ts`、`markdownDocumentResources.ts`、`docxRenderPolicy.ts`（DOCX 渲染选项、DOM/CSS 净化、目录与文本索引）、`documentTextIndex.ts` 和 `documentUrl.ts`；
- 安全与契约：服务 URL、IPC 参数和可序列化数据校验；
- Docling 配置：`doclingConfig.ts` 校验只读官方配置并迁移用户凭据，`doclingDocument.ts` 只定义解析结果；
- 兼容/实验：PageIndex、段落检索、语义树、旧 abstract reducer。

兼容模块仍可能被测试、benchmark 或维护接口引用，但不等于生产问答会自动回退到它们。被 Electron 或 benchmark 引用的共享工具必须保持无 DOM/renderer 副作用。

### `src/types/`

这里定义数据库 API、IPC contract、网页 preview、摘要、RAG 和跨进程 DTO。类型只能提供编译期约束；来自 IPC、备份文件和远程服务的数据仍需要运行时校验。

## Electron Main Process

### 顶层模块

| 模块 | 职责 |
|---|---|
| `main.ts` | 应用生命周期、主窗口、单实例和 `papermind-document` 协议启动 |
| `preload.ts` | `window.db` / `window.preview` context bridge |
| `ipc.ts` | typed channel 注册和可信 frame gate |
| `ipcSecurity.ts` | 主窗口 frame 身份检查 |
| `documentProtocol.ts` | `papermind-document` URL、归属校验、固定 MIME 和 range response |
| `documentImport.ts` | 原生选择与批量导入、精确哈希补回、系统打开 |
| `documentFiles.ts` | 受管路径推导与文件/SQL 可恢复事务 |
| `markdownDocument.ts` | Markdown 源与本地图片的取用、围栏校验 |
| `docxPreflight.ts` | DOCX 的 ZIP 中央目录与 XML 安全预检 |
| `doclingClient.ts` | 只使用项目官方配置的 Docling HTTPS 请求和转换 |
| `docling.ts` | PDF 解析缓存编排和官方配置身份 |
| `summaryParsing.ts` | PDF 材料解析和缓存身份 |
| `htmlSummary.ts` | 瞬时 `LiveWebSource` 到 `ParsedDocument` |
| `webPreview.ts` | 隔离的 live-only preview controller |
| `webSummaryCapture.ts` | 同一 Chromium 会话内的瞬时图片获取和摘要材料准备 |

`preview:*` channel 由 `electron/ipc.ts` 注册，再委托给 `webPreview.ts` controller。`ipcSecurity.ts` 不负责所有 payload 校验。

### `electron/db/`

SQLite 当前应用 schema 包含 22 张表，覆盖：

- knowledge base、document、highlight；
- conversation、message，以及 settings 中的对话 profile 和 SAG2 决策配置；
- index、tree 与 SAG2 状态；
- live-web 页面元数据、网页问答、历史摘要及其引用图片；
- document abstract 与统一 document summary；
- document resource 与 schema version；
- legacy parse/asset/checkpoint compatibility data。

`electron/db/index.ts` 组装公开 API、初始化 schema 和恢复流程；各 repository 负责具体领域。数据库 API 改动需同步检查 schema、repository、IPC contract、preload、全局类型和测试 mock。

文档源文件由 `electron/documentFiles.ts` 按 ID 和类型解析到受管目录；SQL 使用文档表和 `document_id`。`electron/db/documentMigration.ts` 保存文件阶段日志，协调旧 PDF 复制、SQL 准备、目录切换、源文件验证和 schema 最终提交。`electron/db/legacyPaperRecovery.ts` 只在迁移前执行一次，用来了结旧版本遗留在 `userData/papers` 下的中断文件事务；它不再写入任何日志。

文件与数据库组合操作通过 `documentFiles.ts` 暂存并在失败时回滚，启动时也会清理/恢复已知中断状态。这是可恢复性机制，不是通用分布式事务。

### Native document boundary

- `electron/db/document.ts`：规范文档元数据仓库和归属限定的资源查询，主进程读取不返回文件路径。
- `electron/documentImport.ts`：原生批量导入、暂存字节验证、DOCX 预检、精确补回源文件、安全错误与系统打开能力。
- `electron/documentProtocol.ts`：`papermind-document` URL 解析、受管路径与非符号链接校验、固定 MIME 和分块/Range 响应。
- `electron/documentFiles.ts`：可恢复目录事务；可选暂存验证回调在 SQL 元数据变更前执行。
- `electron/docxPreflight.ts`：不解压先读中央目录核对预算，再做有上限的解压、CRC 校验以及 XML/关系/altChunk 检查；备份恢复时对 DOCX 源字节执行同一检查。

这些模块通过 `src/types/ipcContract.ts`、`electron/preload.ts`、`electron/ipc.ts` 提供 `window.db.document`。论文存储域的通道、协议和 store 已经移除，本地文档只有这一套 API。

### PDF-only capability gate

`electron/db/index.ts` 的 `requirePdfDocument(id, feature)` 是唯一的主进程门禁。索引（`index`、`tree`）、摘要（`documentSummary` 的 paper 来源、`paperAbstract`、`abstractCheckpoint`）、高亮（`highlight`）、Docling 解析（`docling`）、读取 PDF 源字节（`document:readPdfSource`）以及会话绑定的文档列表（`chat`）都在读取源字节或写入任何行之前经过它。非 PDF 文档返回“仅 PDF 支持索引/摘要/高亮/解析/问答”；写操作同时拒绝不存在的 ID，读操作对已删除的文档维持原有的空结果。

## IPC Surface

`window.db` 暴露 14 个 namespace：

`document`、`documentSummary`、`webQa`、`webSummary`、`docling`、`abstractCheckpoint`、`paperAbstract`、`kb`、`chat`、`highlight`、`settings`、`data`、`index`、`tree`。

`paperAbstract` 这类名称指的是 PDF 专属的产品概念（论文摘要报告），参数和持久化字段都使用 `documentId`。

`window.preview` 独立暴露实时 preview 控制、当前来源读取、摘要准备和状态订阅。修改 channel 时至少检查：

1. `src/types/ipcContract.ts`；
2. `electron/ipc.ts`；
3. `electron/preload.ts`；
4. `src/types/db.d.ts` / `src/types/webPreview.d.ts`；
5. `src/tests/setup.ts` 和运行时校验测试。

## Benchmark

`bench/` 是独立 Node/tsx 评估项目。产品 runner 使用 E-k5 检索和应用共用的 Docling 代码；其他 runner 明确标识为 baseline、对比或历史实验。不要把本地 dataset、模型缓存、运行结果或机器相关耗时/文件大小写成仓库固定架构。

## Configuration and Generated Content

- `config/docling-service.json` 保存项目维护、用户不可覆盖的官方 Docling 契约；`public/` 和 `assets/` 保存其他运行时或构建资源；
- `.agents/`、`.claude/` 是已跟踪配置；
- `.worktrees/`、`.superpowers/`、`node_modules/`、构建产物和 release 不属于源代码；
- `dataset/`、`models/` 和 benchmark 输出是可选本地资产。

整体关系见 [overview.md](./overview.md)，端到端流程见 [data-flow.md](./data-flow.md)，配置边界见 [configuration.md](./configuration.md)。
