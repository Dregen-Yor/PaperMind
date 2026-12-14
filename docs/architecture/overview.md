# PaperMind 架构概览

PaperMind 是 Electron 桌面应用。文献库管理本地 PDF、DOCX 和 Markdown，网页预览独立管理在线来源。阅读星图从 PDF、网页记录和已有会话派生导航入口，按来源类型和 ID 确定位置，筛选不会移动其他星点。

## 进程与信任边界

| 边界 | 所有权 |
|---|---|
| Vue 3 + Pinia 渲染进程 | 路由、阅读器、草稿与生成任务，直接向配置的模型服务发请求 |
| Electron preload | 通过 `contextBridge` 暴露 `window.db` 与 `window.preview`，只转发约定的调用和事件 |
| Electron 主进程 | 原生文件选择、受管目录、协议、SQLite、备份、网页预览控制和临时网页材料 |
| 网页 `WebContentsView` | 独立 Chromium 会话，无应用 preload，不能调用应用 IPC |
| Node/tsx 评测 | 独立运行，复用部分算法和类型，不参与桌面请求 |

主窗口启用沙箱和上下文隔离，关闭 Node 集成并限制导航及新窗口。主进程用 [ipcSecurity.ts](../../electron/ipcSecurity.ts) 核对发送窗口、主 frame 与应用地址。可信调用方仍可能传入不可信内容，参数、URL、文件、备份和模型响应由各自的处理器、仓库与校验器检查。TypeScript 只提供编译期约束。

`src/types/` 与部分 `src/utils/` 跨进程共享。主进程或评测会加载的模块不能在导入时依赖 DOM 或 Pinia。

## 统一阅读器契约

同一份本地文档只有一个 `documents` 身份。保留各格式的原始字节能维持 PDF 页码、DOCX 版式和 Markdown 资源映射，无需先转换成统一的语法树。显示解析在本地完成，不调用 Docling 或其他远程转换服务。Markdown 中的 HTTPS 图片仍可能联网加载。

1. `DocumentReaderView` 在 `/library/:documentId` 读取元数据和受控的 `papermind-document://` URL，组装 [`DocumentDescriptor`](../../src/types/document.ts)。注册表按文档类型惰性加载唯一适配器，拒绝重复注册和未知类型。
2. `DocumentReaderShell` 负责工具栏、目录与搜索面板、错误恢复和窄屏切换。控件取决于适配器声明的 `DocumentCapabilities`，不按扩展名分支。扩展同时要求能力和路由提供的插槽。
3. `RendererHost` 挂载当前代次的组件，隔离渲染异常。`DocumentRendererExpose` 约定加载、目录、搜索、导航、选区、位置读写和释放。搜索与选区返回纯文本和 `DocumentLocation`，避免把文档 HTML 交给外层。
4. [useDocumentReader](../../src/composables/useDocumentReader.ts) 为每次加载分配 `generation` 和 `AbortSignal`。切换时保存位置、取消旧任务并等待 `dispose()` 释放 DOM、监听器和相关资源。迟到的加载、搜索或目录结果不得更新新文档。
5. 阅读位置按 `documentId + sourceHash` 存入 `localStorage`，防止同 ID 的不同内容误用进度。PDF 用从 1 开始的页码和页内偏移，旧版仅按 ID 的位置只迁移一次。流式文档优先恢复锚点，再用滚动比例。存储不可用时仍可阅读。

三个适配器共用目录、搜索与选区。PDF 使用 PDF.js 分页、缩放和适合宽度。DOCX 与 Markdown 提供字号、行距和正文宽度。DOCX 尽力还原 Word 版式，旧二进制 `.doc` 需先转换。

本地文档的问答、索引、摘要、高亮与笔记仅限 PDF。主进程在按文档读写这些数据、读取 PDF 原文或绑定会话文档时通过 `requirePdfDocument` 校验类型，界面能力只决定入口是否显示。

PDF 摘要独立读取受管原文。应用先从每页提取文字、位图和绘制位置，再按几何关系识别图表、图注、公式和正文提及。速览在本机选取核心图表及相关公式，精读由模型从目录中选择引用。两种模式共用本地解析材料，每篇论文保留一份最新报告。解析不依赖阅读器的缩放、滚动位置或当前可见页。详见[论文摘要数据流](./data-flow.md#pdf-论文摘要)。

正文和阅读位置就绪后再异步加载目录。目录或搜索失败只影响对应面板，PDF 搜索会提示跳过的页面数。缺图保留正文，缺源可精确补回，密码保护的 PDF 提示外部打开或解密后重新导入。渲染异常映射为 `RENDERER_FAILED`，允许重试或外部打开。

`WebPreviewView` 保持独立的 `/web-preview` 路由，不进入本地适配器注册表。网站内容会变动，每轮任务都要绑定当次读取的来源。

## 哪些内容会发送给模型

| 用户操作 | 请求所用材料 |
|---|---|
| 导入、阅读、搜索或建立本地索引 | 无模型请求 |
| 论文问答 | SAG2 在本地检索。对话模型或可选的 JEV 决策服务评审候选片段，回答模型使用问题、对话上下文与入选证据 |
| PDF 论文摘要 · 速览（默认） | 标题、文字节选、选中的图表及相关公式信息和局部图片。缺少文字的扫描件可能包含最多 3 张整页 JPEG |
| PDF 论文摘要 · 精读 | 标题、逐页文本、全部整页 JPEG、解析警告和图表公式目录（对象 ID、类型、页码、区域、编号、图注、公式文本片段、正文提及页及可用状态）。续写还会发送已有模型输出 |
| 网页问答 | 当前顶层 DOM 的序列化 HTML、标题、最终 URL、读取时间、已完成的本会话问答和当前问题 |
| 网页摘要 | 从实时 DOM 解析的正文、表格、公式和可取得的候选图片 |

PDF 的本地文件路径、原文件字节、页图资产 ID 和逐项绘制记录不进入摘要请求。整页 JPEG 已包含页面上可见的全部内容。服务凭据保存在 SQLite 设置中，应用渲染进程可读。网页原文和浏览器会话数据不进入产品数据库或备份，已保存的问答、摘要及摘要引用图片可在原站不可用时查看。

继续查阅[模块与 IPC](./modules.md)、[数据流与恢复](./data-flow.md)、[配置和预算](./configuration.md)及[回归验收](../testing/acceptance.md)。
