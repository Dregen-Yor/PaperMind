# PaperMind Architecture Overview

本文描述当前分支的架构：PR #14、官方 Docling 服务重构，以及统一本地文档阅读（PDF、DOCX、Markdown 共用一个文档域和一个阅读壳）。

## 1. 系统定位

PaperMind 是基于 Electron、Vue 3、Pinia、TypeScript 和 SQLite 的桌面论文阅读与问答应用。核心能力包括：

- 知识库与本地文档（PDF、DOCX、Markdown）的导入管理；
- 统一阅读壳中的目录、搜索、选区、阅读位置恢复和显示设置；
- PDF 批注与阅读笔记；
- 基于 SAG2 索引的多论文 RAG 问答；
- 论文和网页材料的结构化摘要；
- 隔离式实时网页预览、完整问答记录和历史摘要；
- 本地数据备份与恢复。

## 2. 运行时边界

```text
Vue renderer
  ├─ views / components / Pinia stores
  ├─ provider requests and parsed-summary generation
  └─ window.db / window.preview
                │ contextBridge
Electron preload│
                ▼
Electron main process
  ├─ typed IPC and caller-frame checks
  ├─ SQLite repositories and managed document files
  ├─ papermind-document protocol and web preview controllers
  └─ official Docling HTTPS client
                │
                ├─ SQLite + userData/documents
                └─ Docling + transient live-web task memory
```

`src/` 不是纯 renderer 目录。`src/types/` 以及部分无浏览器副作用的 `src/utils/` 同时被 Electron 主进程和 benchmark 引用。共享模块不得在导入时访问 DOM、Pinia 或 Electron renderer API。

## 3. 当前产品主路径

### 本地文档阅读

```text
LibraryView
  → DocumentReaderView (/library/:documentId)
       → DocumentReaderShell
            → RendererHost
                 → PdfDocumentRenderer | DocxDocumentRenderer | MarkdownDocumentRenderer
            → 由能力决定是否挂载的扩展插槽（PDF 的问答 / 摘要 / 笔记）
```

PDF、DOCX 和 Markdown 共用一个文档记录、一个受管源文件位置、一个路由和 `DocumentReaderShell`。壳只读取适配器声明的能力来决定显示哪些控件，不按扩展名分支；三个适配器各自保留最合适的渲染方式：PDF 沿用 PDF.js 分页渲染，DOCX 由 `docx-preview` 在本地尽力还原 Word 版式，Markdown 复用现有的安全 Markdown/KaTeX 渲染。

显示解析完全在本地完成，不向 Docling 或任何其他远程服务发送请求，也不依赖 Word、LibreOffice、Python 或编译器。DOCX 不保证与 Microsoft Word 像素一致；旧版二进制 `.doc` 不受支持，导入时提示转换为 `.docx`。

问答、SAG2 索引、摘要、高亮和笔记目前仅对 PDF 开放。这一限制由主进程在每个相关 IPC 入口按文档类型强制执行，隐藏界面控件不算数。

网页内容不进入这套注册表：`WebPreviewView` 保持独立的实时网页路径，直接加载 HTTPS 网站；问答与摘要只在任务执行时读取当前渲染 DOM，网页正文不持久化。

### 论文问答

生产问答使用 SAG2。应用在本地按 PDF 页切分证据段并建立 BM25 索引。默认由对话模型扩展双语检索词、筛选候选和提出桥接词。选择 JEV / System One 后，由决策服务批量为候选评分并判断证据充分性，本地按论文内 IDF 提取桥接词。同语言正常命中时，JEV 检索阶段的生成式调用次数为零。

保留的证据按阅读顺序传给回答模型，引用编号关联 PDF 页码和原文。默认模式和 JEV 模式都要求至少一篇所选论文提供可引用的证据。检索不到证据时，应用会在调用回答模型前停止，提示用户换一种问法或检查所选论文。普通聊天和划选原文提问跳过这项检查。

### 结构化摘要

当前 PDF 摘要链路为：

```text
visualSummary store
  → document:readPdfSource
  → PDF.js 提取逐页文本和渲染整页 JPEG
  → document_summary_records / document_summary_assets
  → requestParsedSummary
  → 本地裁剪图表并校验图片资产引用
  → report cache
```

该路径需要支持图片输入的 OpenAI-compatible 模型。网页摘要由 `useWebSummary`、`window.preview.prepareSummary` 和 `webSummary` 仓库独立编排；`LiveWebSource` 与候选图片只存在于任务内存，完成后仅保存摘要和被 Markdown 引用的图片。

### 本地数据

- 文档源文件由主进程管理在 `userData/documents/<id>/source.pdf`（或 `source.docx`、`source.md`），Markdown 的本地图片位于同目录的 `resources/`；renderer 只拿到 `papermind-document://` 协议 URL，不接收任何文件路径。
- 元数据、会话、索引、批注和摘要记录保存在 SQLite。
- 阅读位置保存在 renderer `localStorage`，以文档 ID 和源文件哈希为键，不在 SQLite，也不进入备份。
- `documentFiles.ts` 为部分文件/数据库组合操作提供暂存、回滚和启动恢复，但不构成跨资源 ACID 事务。
- 默认备份会移除明文 API key，且不导出 `abstract_checkpoints`。

## 4. 仓库结构

| 路径 | 角色 |
|---|---|
| `src/views/` | 六个路由页面 |
| `src/components/` | 聊天、摘要和通用组件；`document/` 下是阅读壳与三个格式适配器 |
| `src/stores/` | 八个 Pinia store 与产品编排 |
| `src/composables/` | 阅读器生命周期、网页问答和持久化等组合逻辑 |
| `src/utils/` | RAG、模型、PDF、Markdown 和共享纯函数 |
| `src/types/` | IPC、数据库和跨进程共享类型 |
| `electron/` | 主进程、preload、IPC、协议、网络与数据库 |
| `bench/` | E-k5 与 Docling 评估和显式 baseline/实验 runner |
| `docs/` | 架构、指南和截图 |
| `scripts/` | 运行时检查和构建辅助脚本 |
| `.agents/`, `.claude/` | 已跟踪的代理/编辑器项目配置 |

`dist/`、`dist-electron/`、`release/`、`node_modules/`、`.worktrees/` 和 `.superpowers/` 是生成或本地工作目录。`dataset/`、`models/`、benchmark 缓存和结果也可能只存在于本机，不应被架构文档写成仓库必备内容。

## 5. 安全与信任模型

- BrowserWindow 使用 sandbox、context isolation，关闭 Node integration，并限制导航和新窗口。
- `ipcSecurity.ts` 只确认调用来自已注册主窗口的可信主 frame；参数运行时校验分布在 IPC handler、repository、备份校验器和服务 URL 校验器中。
- provider 密钥在本地设置中保存，并因 renderer 直接请求 provider 而对 renderer 可见。
- Docling 请求由主进程发往项目维护的唯一 HTTPS 地址；地址和认证均不接受用户配置，请求禁止重定向。
- 网页内容运行在隔离 preview 窗口中。当前 DOM 只通过有边界的 `LiveWebSource` 进入单次任务内存；SQLite 不保存 DOM、MHTML、视觉 PDF、Cookie、HTTP 缓存或站点存储。
- 本地文档按不可信输入处理：DOCX 在导入时由主进程做 ZIP/XML 预检（路径穿越、外部关系、altChunk、DTD/实体、膨胀预算），渲染结果先落在游离节点上净化，再放入阅读器自有的 shadow root；Markdown 禁用原始 HTML，只引用登记在本文档名下的图片。文档里的链接没有原生 `href`，只有无凭据的 HTTPS 地址会经主进程交给系统浏览器。
- 页面 CSP 的 `connect-src` / `img-src` 只额外放行 `papermind-document:`，这是唯一的本地特权协议。

## 6. Official Docling Boundary

`config/docling-service.json` 是地址、60 秒时限和 OCR/公式/表格解析能力的唯一项目配置。当前 `https://docling.example.com` 是部署前占位地址，预期在正式服务上线前连接失败；失败会显式返回，不会启动 SSH、本地服务、端口探测或降级解析。

普通用户不维护 Docling 配置或凭据。通过 Docling 转换接口提交的 PDF 由主进程发往官方服务。独立论文摘要在本地准备 PDF 文本和页图，网页摘要在主进程内瞬时解析渲染 DOM，两条摘要路径将材料发送给所选模型服务。完整字段和所有权见 [configuration.md](./configuration.md)。

## 7. 已知架构债务

- `src/stores/chat.ts` 同时承担 provider、会话运行、检索、生成和兼容路径，职责过重。
- `electron/db/index.ts` 聚合多个 repository 和迁移/恢复入口，仍是较大的协调模块。
- provider、run、retrieval、summary service 是可行的拆分方向，但当前并不存在这些独立 service 层。
- SQLite 同步调用和完整备份运行在主进程，数据量增大后需要用测量结果评估阻塞风险。

## 8. 文档维护规则

代码和 schema 是最终事实来源。以下变化必须同步更新本目录：

- runtime 或进程边界；
- 生产 RAG/摘要路径；
- IPC namespace、channel 或 payload；
- SQLite table、备份范围或文件所有权；
- 支持的文档格式、导入预算或能力门禁；
- 页面、store、核心模块的职责划分。

模块索引见 [modules.md](./modules.md)，关键数据流见 [data-flow.md](./data-flow.md)，配置所有权见 [configuration.md](./configuration.md)。
