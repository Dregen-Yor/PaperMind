# Data Flow

本文描述当前代码中实际运行的数据流、持久化边界和失败语义。

## 1. Application Startup

```text
app startup
  → set product identity
  → acquire single-instance lock (losing instance quits)
  → declare privileged papermind-paper / papermind-document protocols
  → app.whenReady()
  → initDb()
  → register papermind-paper / papermind-document handlers
  → registerIpc()
  → create main BrowserWindow
  → register preview controller
```

初始化数据库时，先恢复旧 PDF 事务并补齐历史列，再恢复或执行文档迁移。迁移保留旧 PDF，将副本写入 `.document-migration/staged/`，准备文档 SQL 表并切换目录，通过应用受管读取路径校验所有来源的 SHA-256 与大小后才最终提交 schema 版本。最后删除旧副本和日志；准备后的失败只有在旧副本全部可验证时才能回滚。新建数据库直接使用 `DOCUMENT_SCHEMA`。

主窗口开启 sandbox 和 context isolation，关闭 Node integration。preload 只通过 `window.db` 和 `window.preview` 暴露白名单能力。

## 2. Native Document Boundary and PDF Compatibility

`window.db.document` 提供 `list/get/update/selectAndImport/remove/sourceUrl/resources/repair/openSource/openExternalUrl`。
主进程原生文件选择器支持 PDF、DOCX、Markdown；逐文件检查扩展名、基础签名/UTF-8、普通文件、大小（PDF 256 MiB、DOCX 64 MiB、Markdown 16 MiB）和哈希，并在插入元数据前重新校验事务暂存字节。批次中的单个失败不会取消其他文件。同名文件使用独立 ID；`.doc` 返回转为 `.docx` 或 PDF 的说明。DTO、错误和协议 URL 不包含原始或受管绝对路径，文档字节不通过此 IPC 边界以 Base64 传输。

`papermind-document://<documentId>/source` 和 `/resources/<resourceId>` 只服务注册到该文档的受管文件。标准协议主机名使用小写，仓库仅在大小写归一化后恰好匹配一条记录时解析到原始文档 ID；未知或有歧义的主机名被拒绝，已有 ID 和资源 ID 不变。协议拒绝路径越界和符号链接，通过已验证的文件描述符分块读取，固定 MIME，支持 GET/HEAD/OPTIONS、单段 Range 和 416 响应。多段 Range 被拒绝。`openSource` 只能打开文档 ID 对应的受管源文件；`openExternalUrl` 只接受无凭据的 HTTPS URL。

补回源文件要求类型、SHA-256 和大小完全一致，在原生选择器返回后重新检查文档身份，并通过独占硬链接发布暂存源文件；不替换已存在的源文件，也不重建资源目录。修复不修改 SQL 元数据；未完成清理的暂存文件由同一文件事务日志在启动恢复时移除。DOCX 深层 ZIP/XML 预检尚未接入这一基础导入边界。

Markdown 导入通过共享 Markdown parser 的图片 token 收集引用，保留原始 UTF-8 源字节及哈希；代码、链接、禁用的原始 HTML 和图片替代文本中的嵌套图片不作为资源。只接收原文件真实父目录内的相对 PNG/JPEG/WebP/GIF，拒绝绝对路径、任意层编码的父目录段、符号链接、非普通文件及签名不匹配；单图最多 12 MiB，单文档资源总计最多 128 MiB。路径按同一规则解码并去掉 `.` 段，同逻辑路径只复制一次；大小写或 Unicode 归一化有歧义的引用一起跳过。每张图的 ID 由文档 ID、逻辑路径及内容哈希确定，受管路径仅由 ID 和 MIME 白名单扩展名生成。读取源字节前同时固定源文件、真实父目录及原路径/真实路径的祖先身份，读前和读后核对源 inode、大小、时间戳及目录身份。资源检查沿用这份快照，不会在读取源字节后重新建立信任根；资源发现、暂存校验及 SQL 写入前后继续复查，持久目录替换使整个导入失败。图片使用文件描述符限量读取及目录身份复查；这不构成对恶意本地进程的操作系统级隔离。

源文件和已接受的图片在同一目录事务内暂存、校验，文档行和资源行在同一 SQL 回调内写入；任一必要写入失败会回滚，缺失或不安全的可选图片返回不含路径和原始错误的固定警告。`document:resources(id)` 只返回该文档已登记资源的 `{ id, logicalPath, mime, byteLength, contentHash, url }`，逻辑路径仅用于 token 映射，协议只按资源 ID 及归属读取。共享 `rewriteDocumentImageTokens` 用这些描述改写图片 token，正文源码和链接不变；渲染与净化由阅读器承担。HTTPS 图片保留为远程引用，不下载、不登记、不加入资源备份；原始 Markdown 中的 URL 文本照常保留。阅读器仅将同文档资源 URL 写入图片 token，禁用原始 HTML，并在渲染后净化；HTTPS 图片使用匿名 CORS 与 `no-referrer`，服务端未允许匿名跨域或加载失败时显示固定图片不可用提示。可打开的链接没有原生 `href`，由点击或 Enter 拦截后仅向主进程 `document.openExternalUrl` 传递经校验且不含凭据的 HTTPS URL。读取、资源请求和解析完成后均核对当前代次/身份，源码另以 SHA-256 和大小验证；退出时终止 fetch 并清理正文与能力。备份 v2 原样往返源字节、资源登记和资源字节。

本地文献库使用 `document` store 管理全部格式、知识库、搜索、排序和元数据，原生导入队列通过 `document:selectAndImport` 导入，并在交互确认前以 `document:get` 统一核对成功项，不会自动索引或调用摘要/Docling。`document:update` 仅允许标题、创作者、描述、年份、标签、阅读状态和知识库变更，主进程验证字段及目标知识库；来源类型、ID、文件名、哈希和大小不可变。`pdfDocuments` 向临时 `paper` store 单向投影 PDF 元数据，显式索引/摘要/问答/批注入口重新检查原生文档类型。App、直接进入阅读页和临时 paper store 的初始化统一委托 document store；统一阅读页的元数据操作始终通过 document store，再由同一投影刷新 PDF 兼容状态，不重复持久化。导入结果不会在重复项确认后重新写回旧 DTO；本地 mutation generation 防止进行中的原生读取覆盖已完成的删除或修改，打开现有条目前再次核验元数据存在和受管来源可读性。批注删除从缓存中确定真实归属，再检查该归属的本地及原生 PDF 类型，未知归属直接拒绝。

PDF 阅读路径已通过 canonical 文档源与共享 shell 接入；旧 `window.db.paper` 保留给未迁移的兼容调用者：

```text
renderer calls document:selectAndImport(knowledgeBaseId)
  → native file picker selects PDF / DOCX / Markdown
  → main process validates source and ownership
  → stage managed file + write document metadata
  → return path-free document results
  → document store projects PDF metadata to compatibility stores
  → DocumentReaderView requests document:sourceUrl(documentId)
  → DocumentReaderShell loads PdfDocumentRenderer
  → PdfViewer renders papermind-document://<id>/source with range support
```

导入、替换、删除等选定操作使用 `documentFiles.ts` 暂存、回滚和启动恢复。文件按类型保存在 `userData/documents/<id>/source.pdf`（或 `source.docx`、`source.md`）。PDF 创建返回安全元数据，不返回绝对路径；PDF URL 仍由主进程协议服务读取同一受管路径。删除在 SQLite 提交后移除受管目录。SQLite 与文件系统并没有共享事务管理器，因此异常恢复依赖显式状态和补偿逻辑。

批注经 `highlight` API 写入 SQLite，并由 `paper` store 在阅读组件之间共享。当前阅读页码/位置由共享 reader controller 按 `documentId + sourceHash` 写入 `localStorage`，不会进入数据库或备份；PDF 适配器在成功加载后消费一次旧 ID-only 位置。恢复位置完成后才处理兼容的 `?page=` / 证据参数，页面为 1-based。源文件补回调用原生 `document:repair`，路由代次隔离迟到的文件补回、源 URL 和对话结果。PDF 显示适配器不调用 Docling；问答与摘要仍由用户显式操作的扩展面板负责。

## 3. Production Paper QA

```text
user question + selected papers
  → collectIndexedPapers
  → load/validate E-k5 index
  → optionally rewrite multi-turn query
  → embed heading paths
  → rank heading groups by vector similarity
  → rank path/text by BM25
  → fuse ranks with RRF
  → take top original-text context groups
  → provider request
  → stream assistant message
  → persist run/message terminal state
```

`generateReply` 调用 `runRagPipeline` 时显式使用 `retrievalMode: 'ek5'`。索引缺失、版本不匹配或内容无效会产生错误；不会静默改用 PageIndex、passage 或 semantic tree。

查询重写只在多轮上下文足够时发生。回答可使用 OpenAI、Anthropic 或 Ollama profile。每个会话同一时间最多有一个 active run；占位消息、分段持久化、取消、失败和 interrupted 状态都归原会话所有，不随路由切换重新绑定。

E-k5 `contextGroups` 当前使用分组起始页表示可能跨页的文本，因此 source 页码对跨页分组可能不够精确。

## 4. Structured Summary

### Paper source

```text
PaperAbstractPanel / WebAbstractPanel
  → visualSummary store
  → documentSummary:parse(paper)
  → main reads managed PDF
  → official config + stored API Key
  → HTTPS official Docling conversion
  → document_summary_records + document_summary_assets
  → requestParsedSummary
  → validate asset:ID references
  → persist task/report cache
```

### Web source

```text
isolated preview
  → capture DOM + MHTML + optional visual PDF
  → save snapshot
  → documentSummary:parse(web snapshot)
  → parse HTML/MHTML into ParsedDocument
  → document_summary_records + document_summary_assets
  → requestParsedSummary
  → report cache
```

`webSummaryCapture` 是采集阶段。模型生成在 renderer 的 parsed-summary client 中完成，当前只接受 OpenAI-compatible profile。`abstractCheckpoint`、旧 Hugging Face reducer 和 `document_parses` / `document_assets` 是兼容接口，不是统一摘要链路的一部分。

摘要任务绑定 source hash、parser identity 和 generation/revision。取消或过期任务返回时不得覆盖更新后的材料。模型输出中的 `asset:ID` 只有在对应资源确实存在时才可渲染。

## 5. Web Preview and Web QA

```text
WebPreviewView
  → window.preview command
  → preview:* IPC handler
  → webPreview controller
  → isolated BrowserWindow / cached snapshot
  → controlled state events back to renderer
```

preview channel 在 `electron/ipc.ts` 注册，控制逻辑委托给 `webPreview.ts`。网页问答的 snapshot、conversation 和 message 数据通过 `webQa` namespace 持久化。外部网页不能直接获得主窗口 preload 能力。

## 6. IPC Validation Flow

```text
renderer invoke
  → ipcSecurity: trusted main-frame check
  → channel-specific runtime validation
  → repository / network / preview operation
  → serializable result
```

TypeScript contract 不替代运行时校验。可信 frame 检查只回答“调用来自哪里”；URL、备份内容、枚举、ID、文件元数据和远程响应仍由各自 handler 或 validator 校验。

## 7. Official Docling Service

```text
Settings API Key → SQLite credentials
PDF parse → official config + credentials → HTTPS official service
          → normalized document → cache/summary
```

地址、60 秒时限、OCR、公式、表格、布局和图片参数均来自 `config/docling-service.json`，不接受用户覆盖。`https://docling.example.com` 当前是占位地址；不可用时显式失败且不降级。连接测试与转换都禁止重定向，并限制响应大小和并发数。HTML/MHTML 网页材料沿第 4 节的本地解析路径，不发送给 Docling。

## 8. Backup and Restore

备份从 SQLite 和受管文件生成可校验的数据包。默认行为：

- 新导出采用 `version: 2` 文档备份，包含 `documents`、源文件 base64、已注册 Markdown `resources` 和文档关联；读取旧 `version: 1` 时保留 PDF ID 并归一化旧论文关联；
- 从 settings 中移除明文 API key；
- 不导出 `abstract_checkpoints`；
- 替换前完成版本、ID、类型、引用、规范 base64、SHA-256、大小和资源逻辑路径校验；聚合解码字节及其他 UTF-8 内容上限为 1 GiB，超限资料库不能通过此完整备份格式迁移；
- 源文件与注册资源共同暂存并按文档目录替换，沿用 `createDocumentFiles` 的 SQLite 提交标记和可恢复日志；SQL 或文件失败时回滚，回滚未完成时由后续操作或启动恢复；
- 资源位于 `documents/<documentId>/resources/<resourceId>.<safe-extension>`，扩展名仅由 PNG/JPEG/WebP/GIF MIME 白名单决定；备份只保存相对逻辑路径，不保存本机受管绝对路径；
- 不导出文档渲染缓存或阅读位置。网页备份语义保持原样。删除文档后保留的聊天文字和来源标签继续导出，缺失目标的结构化文档引用会被移除。

这不表示所有本地状态都会进入备份：renderer `localStorage` 阅读位置、生成目录、本地 benchmark 资产和未纳入 schema 的缓存不在保证范围内。

## 9. Failure and Recovery Principles

- run、summary 和 import 异步结果必须带所有权或 revision 检查；
- stream 的错误、取消和 EOF 必须写入终态；
- 远程服务失败应显式呈现，不能静默改变检索算法；
- 文件/数据库组合操作依赖补偿和启动恢复，不宣称跨资源原子性；
- 兼容表和兼容 API 的存在不代表当前产品路径正在使用它们。

系统边界见 [overview.md](./overview.md)，模块归属见 [modules.md](./modules.md)。
