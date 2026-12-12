# Data Flow

本文描述当前代码中实际运行的数据流、持久化边界和失败语义。

## 1. Application Startup

```text
app startup
  → set product identity
  → acquire single-instance lock (losing instance quits)
  → declare the privileged papermind-document protocol
  → app.whenReady()
  → initDb()
  → register the papermind-document handler
  → registerIpc()
  → create main BrowserWindow
  → register preview controller
```

初始化数据库时，先恢复旧 PDF 事务并补齐历史列，再恢复或执行文档迁移。迁移保留旧 PDF，将副本写入 `.document-migration/staged/`，准备文档 SQL 表并切换目录，通过应用受管读取路径校验所有来源的 SHA-256 与大小后才最终提交 schema 版本。最后删除旧副本和日志；准备后的失败只有在旧副本全部可验证时才能回滚。新建数据库直接使用 `DOCUMENT_SCHEMA`。

主窗口开启 sandbox 和 context isolation，关闭 Node integration。preload 只通过 `window.db` 和 `window.preview` 暴露白名单能力。

## 2. Local Document Import, Storage and Reading

`window.db.document` 提供 `list/get/update/selectAndImport/remove/sourceUrl/readPdfSource/resources/repair/openSource/openExternalUrl`。
主进程原生文件选择器支持 PDF、DOCX、Markdown。主进程逐文件检查扩展名、基础签名/UTF-8、普通文件、大小（PDF 256 MiB、DOCX 64 MiB、Markdown 16 MiB）和哈希，并在插入元数据前重新校验事务暂存字节。批次中的单个失败不会取消其他文件。`.doc` 返回转为 `.docx` 或 PDF 的说明。DTO、错误和协议 URL 不包含原始或受管绝对路径。导入和补回的字节只由主进程从原生选择器读取，renderer 不能提交字节或路径。阅读器通过协议读取源文件。唯一以 Base64 过 IPC 的是 `readPdfSource`，它只给 PDF 的索引与摘要使用，其他类型会被拒绝。

`document:selectAndImport` 在目标知识库中按类型、SHA-256 和字节数匹配。每个成功结果的 `outcome` 由主进程确定。

- `created` 表示没有匹配项。跨库导入和同名不同内容的文件会获得新 ID。
- `repaired` 表示已补回缺失的源文件。若历史上有多条匹配记录，优先补回其中最早添加且缺失原文件的一条。文献库核验后打开原条目，批注、笔记和对话仍关联原 ID。阅读器内的 `document:repair` 成功时也返回此结果。
- `existing` 表示已有条目的受管源文件通过校验。文献库询问用户是否打开该条目。若受管文件校验失败，导入会报告错误并保留原文件。

`papermind-document://<documentId>/source` 和 `/resources/<resourceId>` 只服务注册到该文档的受管文件。标准协议主机名使用小写，仓库仅在大小写归一化后恰好匹配一条记录时解析到原始文档 ID；未知或有歧义的主机名被拒绝，已有 ID 和资源 ID 不变。协议拒绝路径越界和符号链接，通过已验证的文件描述符分块读取，固定 MIME，支持 GET/HEAD/OPTIONS、单段 Range 和 416 响应。多段 Range 被拒绝。`openSource` 只能打开文档 ID 对应的受管源文件；`openExternalUrl` 只接受无凭据的 HTTPS URL。

补回源文件要求类型、SHA-256 和大小完全一致，在原生选择器返回后重新检查文档身份，并通过独占硬链接发布暂存源文件；不替换已存在的源文件，也不重建资源目录。修复不修改 SQL 元数据；未完成清理的暂存文件由同一文件事务日志在启动恢复时移除。补回前会先了结尚未完成的文件事务，再判断源文件是否真的缺失。

### DOCX 预检

DOCX 在写入任何文档行或受管文件之前，由主进程 `electron/docxPreflight.ts` 检查暂存字节；从备份恢复的 DOCX 源字节也经过同一检查。预算固定如下，任何一项超出都返回 `SIZE_LIMIT_EXCEEDED`：

| 项目 | 上限 |
|---|---|
| 压缩后的源文件 | 64 MiB |
| 包内条目数 | 10,000 |
| 单个条目解压后 | 64 MiB |
| 全部条目解压后合计 | 512 MiB |
| 单个条目压缩比 | 200:1 |
| 单个 XML 部件 | 32 MiB、250,000 个元素、嵌套深度 256 |

预检先只读中央目录：大小、压缩方式和名称都以它为准，不先解压。随后在声明大小的硬上限内解压每个条目并核对长度与 CRC。以下情况返回 `CORRUPT_DOCUMENT`：

- 条目名是绝对路径、含反斜杠、盘符、NUL、空段、`.` 或 `..`，或者仅大小写不同的重名；
- 加密条目、deflate/stored 以外的压缩方式、ZIP64 或分卷、条目重叠、中央目录与本地头不一致、目录前后藏有数据、注释里藏第二个结束记录；
- 缺少 `[Content_Types].xml` 或 `word/document.xml`；
- 任何 `.xml`/`.rels` 部件，以及被文档、样式、编号、页眉页脚、脚注尾注、主题、设置、批注或属性类关系指向的部件（不论扩展名），含 DTD 或实体声明、不是 UTF-8、标签不配对；渲染库在解析前可能删去首个 `<?` 到同一行最后一个 `?>` 之间的内容，删去后的文本同样要通过检查；
- 关系部件里除超链接和附加模板路径以外的 `TargetMode="External"`、未声明模式却指向 URL 或网络路径的目标、重复或带前缀重名的属性；
- altChunk 关系、`altChunk` 元素，或 HTML/MHT/RTF 部件。

错误只带错误码，不含条目名、路径或内容片段。调用方可以收紧预算，但不能放宽。预算属于安全策略，修改时需要配套的边界测试。

### DOCX 渲染

`DocxDocumentRenderer` 从 `papermind-document://<id>/source` 读取字节，核对 SHA-256 与大小后才渲染，因此显示的正是主进程预检过的那份内容。`docx-preview@0.4.1` 只通过公开的 `renderAsync` 调用，并固定关闭 altChunk、批注、修订、实验特性和 XML 声明裁剪，不加载内嵌字体。

渲染先写入不挂在任何文档上的游离节点。游离节点上样式不生效、处理器不运行，渲染库放入的图片只指向包内字节的 object URL：

- 样式表按解析后的规则重新序列化，只保留选择器限定在文档内容内的样式规则，丢弃 `@import`、`@font-face` 和其他 at 规则，去掉包内图片以外的 `url()`、转义和 `position: fixed/sticky`；
- DOM 经 DOMPurify 处理并移除表单、脚本、iframe、`use`、`foreignObject`、所有 `on*` 与 `data-*` 属性；图片只接受包内生成的 `blob:` 或位图 `data:` 地址，否则替换为固定的“图片不可用”占位；表格跨行跨列、SVG 几何和 MathML 等不含 URL 的属性保留，属性里的 `url()` 只允许指向本文档内的片段；
- 链接的 `href` 在净化前取出并移除：无凭据的 HTTPS 地址变成由点击或 Enter 触发、经 `document.openExternalUrl` 打开的标记，文内书签在阅读器内滚动，其余链接保持不可用。

净化后的节点和样式放进阅读器自有的 shadow root，文档样式不会影响应用界面。路由切换或卸载时终止 fetch、清空 shadow root 并撤销为图片创建的全部 object URL；渲染在适配器退役之后才完成时，结果不会写入 DOM。Word 中 HTML 无法等价表达的构造会被省略，不伪造内容。

Markdown 导入通过共享 Markdown parser 的图片 token 收集引用，保留原始 UTF-8 源字节及哈希；代码、链接、禁用的原始 HTML 和图片替代文本中的嵌套图片不作为资源。只接收原文件真实父目录内的相对 PNG/JPEG/WebP/GIF，拒绝绝对路径、任意层编码的父目录段、符号链接、非普通文件及签名不匹配；单图最多 12 MiB，单文档资源总计最多 128 MiB。路径按同一规则解码并去掉 `.` 段，同逻辑路径只复制一次；大小写或 Unicode 归一化有歧义的引用一起跳过。每张图的 ID 由文档 ID、逻辑路径及内容哈希确定，受管路径仅由 ID 和 MIME 白名单扩展名生成。读取源字节前同时固定源文件、真实父目录及原路径/真实路径的祖先身份，读前和读后核对源 inode、大小、时间戳及目录身份。资源检查沿用这份快照，不会在读取源字节后重新建立信任根；资源发现、暂存校验及 SQL 写入前后继续复查，持久目录替换使整个导入失败。图片使用文件描述符限量读取及目录身份复查；这不构成对恶意本地进程的操作系统级隔离。

源文件和已接受的图片在同一目录事务内暂存、校验，文档行和资源行在同一 SQL 回调内写入；任一必要写入失败会回滚，缺失或不安全的可选图片返回不含路径和原始错误的固定警告。`document:resources(id)` 只返回该文档已登记资源的 `{ id, logicalPath, mime, byteLength, contentHash, url }`，逻辑路径仅用于 token 映射，协议只按资源 ID 及归属读取。共享 `rewriteDocumentImageTokens` 用这些描述改写图片 token，正文源码和链接不变；渲染与净化由阅读器承担。HTTPS 图片保留为远程引用，不下载、不登记、不加入资源备份；原始 Markdown 中的 URL 文本照常保留。阅读器仅将同文档资源 URL 写入图片 token，禁用原始 HTML，并在渲染后净化；HTTPS 图片使用匿名 CORS 与 `no-referrer`，服务端未允许匿名跨域或加载失败时显示固定图片不可用提示。可打开的链接没有原生 `href`，由点击或 Enter 拦截后仅向主进程 `document.openExternalUrl` 传递经校验且不含凭据的 HTTPS URL。读取、资源请求和解析完成后均核对当前代次/身份，源码另以 SHA-256 和大小验证；退出时终止 fetch 并清理正文与能力。备份 v2 原样往返源字节、资源登记和资源字节。

本地文献库使用 `document` store 管理全部格式、知识库、搜索、排序和元数据，原生导入队列通过 `document:selectAndImport` 导入，并在交互确认前以 `document:get` 统一核对成功项，不会自动索引或调用摘要/Docling。`document:update` 仅允许标题、创作者、描述、年份、标签、阅读状态和知识库变更，主进程验证字段及目标知识库；来源类型、ID、文件名、哈希和大小不可变。`pdfDocuments` 是同一 store 上的 PDF 子集，问答选择、侧栏“正在阅读”和阅读星图都从它取数，不存在第二份论文状态。本地 mutation generation 防止进行中的原生读取覆盖已完成的删除或修改，打开现有条目前再次核验元数据存在和受管来源可读性。

### PDF 专属能力的门禁

问答、索引、摘要、高亮和 Docling 解析只接受 PDF。renderer 在发起这些操作前用 `requirePdfDocument` 复查原生文档类型，以便尽早给出提示；真正的约束在主进程：`electron/db/index.ts` 的 `requirePdfDocument` 位于 `index`、`tree`、`highlight`、`docling`、`paperAbstract`、`abstractCheckpoint`、`documentSummary`（paper 来源）、`document:readPdfSource` 和会话文档列表的入口处，在读取源字节或写入任何行之前拒绝非 PDF 文档。批注删除先从缓存确定真实归属，再检查该归属的本地及原生类型，未知归属直接拒绝。

三种格式走同一条导入与打开路径：

```text
renderer calls document:selectAndImport(knowledgeBaseId)
  → native file picker selects PDF / DOCX / Markdown
  → main process validates source and ownership
  → create a document, repair a missing source, or verify an existing source
  → return path-free results with the import outcome
  → document store reconciles successful results by ID
  → DocumentReaderView requests document:sourceUrl(documentId)
  → DocumentReaderShell resolves the adapter registered for the document type
       pdf      → PdfDocumentRenderer → PdfViewer (range requests)
       docx     → DocxDocumentRenderer → sanitized shadow root
       markdown → MarkdownDocumentRenderer → sanitized article
```

导入、替换、删除等选定操作使用 `documentFiles.ts` 暂存、回滚和启动恢复。文件按类型保存在 `userData/documents/<id>/source.pdf`（或 `source.docx`、`source.md`）。导入返回不含路径的安全元数据；源文件 URL 由主进程协议服务读取同一受管路径。删除在 SQLite 提交后移除受管目录。SQLite 与文件系统并没有共享事务管理器，因此异常恢复依赖显式状态和补偿逻辑。

批注经 `highlight` API 写入 SQLite，并由 `highlight` store 在阅读组件之间共享。当前阅读页码/位置由共享 reader controller 按 `documentId + sourceHash` 写入 `localStorage`，不会进入数据库或备份；PDF 适配器在成功加载后消费一次旧 ID-only 位置。恢复位置完成后才处理兼容的 `?page=` / 证据参数，页面为 1-based。源文件补回调用原生 `document:repair`，路由代次隔离迟到的文件补回、源 URL 和对话结果。三个显示适配器都不调用 Docling；问答与摘要仍由用户在 PDF 扩展面板中显式触发。

正文加载和阅读位置恢复完成后，阅读器进入 `ready` 并异步加载目录。目录和搜索错误分别在对应面板显示，不卸载正文。PDF 搜索跳过提取失败的页面，提示跳过的页数并保留其他页的命中。PDF.js 打开文件时抛出的 `PasswordException` 映射到 `PDF_PASSWORD_PROTECTED`，提示用户先解密再导入，并提供「外部打开」和「返回文献库」。

PDF 跨页划选按页计算文本层中的字符区间，扣除已高亮的部分后，每条记录只保存自身区间的文字。点击笔记页码时，阅读器把页码与高亮 ID 传给 PDF 适配器。目标页渲染完成后，`PdfViewer` 根据该记录的页内偏移居中显示划线并短暂描边。旧记录缺少可用偏移时，仅在页内能唯一匹配原文时定位。

`highlight` store 按高亮 ID 管理当前会话的笔记草稿和保存状态。停止输入 600 毫秒后自动保存，失焦、切换文档或卸载笔记面板时立即提交待保存的编辑。同一条笔记的写入按顺序执行。保存失败时，切换标签后仍可继续编辑或手动重试。删除高亮成功后清除对应草稿和定时器。

## 3. Production Paper QA

```text
user question + selected papers
  → collectIndexedPapers
  → load/validate SAG2 index
  → chat mode: optional history rewrite + bilingual expansion + BM25 + chat model decision
  → JEV mode: original query BM25 + conditional shared expansion + System One scoring
  → when needed, retrieve unreviewed evidence using bridge terms
  → sort selected evidence by page and offset
  → number evidence sentences for the answer prompt
  → provider request
  → stream assistant message
  → resolve sentence IDs to PDF page and exact quote links
  → persist run/message terminal state
```

发送、重试和续写在第一次异步操作前各自冻结当前对话模型配置。问题改写、扩词、对话模型筛选证据、流式回答和发送后自动生成的标题沿用同一份配置。切换或编辑模型只影响之后启动的请求。快照只保留在任务内存中，不随消息写入数据库。

发送时同时复制所选 PDF 的 `documentIds`，包括空列表。助手占位消息的 `context` 保存 `kind` 为 `paper-qa` 的范围记录，用户消息的 `context` 仍保存划选原文。重试和续写沿用原范围并逐篇核验 PDF。若论文已删除，保留原回答并提示重新提问。旧问答没有范围记录时，只从原回答中可确认的来源恢复论文，不使用后来选中的论文。旧版 `docling-abstract` 恢复状态在任一端出现时，聊天面板保留摘要并引导到 PDF 阅读器的「论文摘要」面板重新生成。

问题改写、回答生成和续写只发送历史消息的角色与正文。助手正文中的 `paper-source:` 链接在模型输入中仅保留显示标签，例如 `[p3]`。自动生成标题也先精简引用再截取正文。本地消息和阅读器跳转仍使用完整链接。

每个 run 单独保存检索决策配置，并把取消信号传给决策检索和回答请求。划选原文问答及无论文对话跳过 JEV。索引版本过期或校验失败时，索引服务从受管 PDF 重建并通过现有 `index` IPC 写入。

默认模式在历史轮次足够时改写问题，再扩词和筛选。JEV 模式先对原问题取 BM25 前 12 个候选，零命中、明显跨中英文脚本且未命中高区分度词，或首批评分全部落选时才扩词。一次问答中，各篇论文共用同一次双语扩词结果。首次评分全部落选时，扩词补救仅评审尚未评分的片段。

JEV 把候选编号为 `p_0` 等并一次提交。相关性 `noul >= 0.60` 的候选按分数降序保留，平分沿用 BM25 顺序。首跳最多保留四段，次跳使用每篇八段上限的剩余额度。桥接词从本跳保留段中提取，排除问题、扩词和已用词，过滤中英文停用词、数字和单字符，只保留能命中未审候选的词，按论文内 IDF 取最多四个。有下一跳且存在桥接词时，才提交已保留证据做充分性判断，`noul >= 0.85` 时停跳。末跳无需判断充分性。

JEV 模式的 `llmCalled` 和 `llmCalls` 只统计实际生成式调用，决策请求计入 `systemOneCalls`，并记录扩词和停跳原因。JEV 服务错误或无效响应使当前 run 失败。

两种决策模式都在合并各篇论文的证据并为句子编号后检查结果。部分论文缺少证据时可基于其他论文回答。所有候选均落选或最终没有可引用的句子时，当前 run 失败，跳过回答请求。

回答可使用 OpenAI、Anthropic 或 Ollama profile。每个会话同一时间最多有一个 active run，占位消息、分段持久化、取消、失败和 interrupted 状态都归原会话所有。

SAG2 的证据段始终位于单页内。索引记录用提取文本的哈希和页内切片验证原文，`contextGroups` 和来源引用使用同一 0-based 页码。

每次回答单独为所选证据句编号，编号计入上下文预算。续写保留前文的链接，并将新检索到的来源与已有来源合并。标签、文档和页区间相同时，去重保留不同原句和区域，带定位信息的来源优先于仅有页码的副本。多篇论文会话的来源芯片显示论文简称，悬停或使用读屏软件可获取完整标题。

点击引用会跳到对应 PDF 页，跨文档跳转通过路由 query 传递原句和区域。阅读器优先匹配原文，再容忍断行和标点差异，两次匹配均保留小数点、正负号和百分号。只有原句在指定区域或页内唯一命中时才高亮原句。未命中或存在歧义时，阅读器提示原因，有有效区域则标出该区域。普通跳页清除引用高亮和提示。

流式输出结束后，应用检查清理无效引用后的新增正文。若只剩空白，消息记为 `failed` 并保存错误提示，用户可原地重试。续写失败时保留原回答及其来源。

## 4. Structured Summary

### PDF source

```text
PaperAbstractPanel
  → chat store 固定模型配置并校验摘要兼容性
  → visualSummary store
  → document:readPdfSource
  → PDF.js 提取每页文本并渲染整页 JPEG
  → document_summary_records + document_summary_assets
  → requestParsedSummary
  → 在本地裁剪 crop:// 引用并校验 asset:ID
  → persist task/report cache
```

生成、重新生成和续写前，面板显示模型、服务商和接收主机，说明 PDF 文本和全部整页图片将发送给该服务。续写还会发送已有摘要。准备材料前和实际请求前共用同一套本地校验，检查 OpenAI 兼容接口、模型名、服务地址和 API Key。模型是否支持图片输入仍取决于服务端。已保存的完整摘要可离线查看。

摘要材料按 PDF 内容哈希和 `multimodal-pdf-v1` 复用，缓存仅记录图片资产 ID，生成时再加载原图。渲染限制为 120 页及总计 48 MiB 图片。坐标无法用于裁剪但页码有效时，使用对应整页原图。

### Web source

```text
isolated preview
  → read stable bounded LiveWebSource from current rendered DOM
  → parse formulas/tables/image descriptors in task memory
  → acquire candidate images through the same Chromium session
  → requestParsedSummary
  → validate asset:ID references
  → web_summaries + referenced web_summary_assets only
```

`webSummaryCapture` 只准备瞬时材料和候选图片。模型生成在 renderer 的 parsed-summary client 中完成，当前只接受 OpenAI-compatible profile。网页 DOM、未引用候选图片和浏览器会话数据都不写入 SQLite 或备份。

主进程按网页 ID、摘要 ID、来源 URL、标题、哈希和读取时间核对摘要任务。Markdown 解析器从图片 token 提取引用。历史摘要按摘要 ID 和素材 ID 读取已保存的原图。摘要读取与网络素材下载从准备阶段即可取消。主进程分块读取网络图片，每张限制 12 MiB，整组素材准备最多等待 30 秒。开始和失败回写均核对临时任务 ID 及来源。临时任务到期时核对同一条生成中记录，将其标记失败并释放候选素材。

## 5. Web Preview and Web QA

```text
WebPreviewView
  → window.preview command
  → preview:* IPC handler
  → webPreview controller
  → isolated live WebContentsView
  → controlled state events back to renderer
```

preview channel 在 `electron/ipc.ts` 注册，控制逻辑委托给 `webPreview.ts`。每次顶层导航都会更新 `navigationGeneration`，包含同地址刷新与页内导航。主进程在读取前后核对点击时的 `finalUrl` 和代次。`webQa` 只保存页面元数据、会话、消息以及每次用户提问的 URL、标题、哈希和读取时间；每次问答重新读取当前网页。外部网页不能直接获得主窗口 preload 能力。

`preview:open` 和 `preview:setBounds` 通过 `PreviewBounds` 传递预览槽的 CSS 像素坐标及同次测量的可选视口尺寸 `viewportWidth`、`viewportHeight`。主进程保留原始 CSS 矩形，按 `contentView` 与视口的宽高比分轴换算为设备无关像素（DIP）。缺少有效视口尺寸时，该轴使用主窗口页面的缩放因子。四条边取整并裁剪到父视图内，原点为父视图左上角。窗口布局或缩放变化时主进程重新换算，渲染层在布局更新后同步最新测量值。

页内导航完成后，问答面板显示实际提问网址。如果网址与当前记录的入口和最终地址均不同，面板隐藏旧会话，提示将在当前网页开启新对话。仅浏览链接不会新建记录，提问或生成摘要时才按当前网址匹配或创建网页记录。

`webQaDrafts` 在应用内存中按入口 URL 和会话 ID 保存草稿。每个网页有独立的新对话草稿，首次提问写入会话后，草稿随之移入该会话。回答成功保存后只清除本次提交的版本，失败或取消时仍可编辑。历史摘要将所选记录的原文哈希与当前网页的读取结果比较，显示一致、已变化或暂无法比较及其原因。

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
PDF parse → project-maintained official config → HTTPS official service
          → normalized document → cache/summary
```

地址、认证、60 秒时限、OCR、公式、表格、布局和图片参数均由项目维护，不接受用户覆盖或凭据。`https://docling.example.com` 当前是占位地址；不可用时显式失败且不降级。连接测试与转换都禁止重定向，并限制响应大小和并发数。实时网页材料不发送给 Docling。

## 8. Backup and Restore

旧网页表迁移提交后，SQLite 执行 `VACUUM` 和 `wal_checkpoint(TRUNCATE)`。只有清理成功才写入完成标记，下次启动会重试未完成的清理。启动或恢复备份时，遗留的生成中问答和摘要会转为已中断。

备份从 SQLite 和受管文件生成可校验的数据包。默认行为：

- 新导出采用 `version: 3` 备份，包含本地文档、源字节、注册资源，以及网页页面元数据、全部问答、历史摘要和摘要引用图片；读取旧 `version: 1/2` 时迁移旧网页记录并丢弃网页源副本；
- 从 settings 中移除明文 API Key。JEV 配置按白名单保留四个字段，清空 Key，丢弃损坏行。恢复允许旧备份缺少该设置以及脱敏配置缺少 Key；
- 不导出 `abstract_checkpoints`；
- 替换前完成版本、ID、类型、引用、规范 base64、SHA-256、大小和资源逻辑路径校验；聚合解码字节及其他 UTF-8 内容上限为 1 GiB，超限资料库不能通过此完整备份格式迁移；
- 源文件与注册资源共同暂存并按文档目录替换，沿用 `createDocumentFiles` 的 SQLite 提交标记和可恢复日志；SQL 或文件失败时回滚，回滚未完成时由后续操作或启动恢复；
- 资源位于 `documents/<documentId>/resources/<resourceId>.<safe-extension>`，扩展名仅由 PNG/JPEG/WebP/GIF MIME 白名单决定；备份只保存相对逻辑路径，不保存本机受管绝对路径；
- 不导出文档渲染缓存、阅读位置、网页 DOM/MHTML/PDF、Cookie、HTTP 缓存或站点存储。删除文档后保留的聊天文字和来源标签继续导出，缺失目标的结构化文档引用会被移除。

这不表示所有本地状态都会进入备份：renderer `localStorage` 阅读位置、生成目录、本地 benchmark 资产和未纳入 schema 的缓存不在保证范围内。

## 9. Failure and Recovery Principles

- run、summary 和 import 异步结果必须带所有权或 revision 检查；
- stream 的错误、取消和 EOF 必须写入终态；
- 远程服务失败应显式呈现，不能静默改变检索算法；
- 文件/数据库组合操作依赖补偿和启动恢复，不宣称跨资源原子性；
- 兼容表和兼容 API 的存在不代表当前产品路径正在使用它们。

系统边界见 [overview.md](./overview.md)，模块归属见 [modules.md](./modules.md)。
