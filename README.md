<p align="center">
  <img src="./assets/papermind-icon.svg" width="112" alt="PaperMind">
</p>

<h1 align="center">PaperMind</h1>

<p align="center">本地优先的学术论文阅读助手 —— 在同一个窗口里阅读 PDF、DOCX 和 Markdown；划词高亮与跨论文问答面向 PDF。</p>

---

## 这是什么

PaperMind 是一个跑在你电脑上的论文阅读工作台：左侧读文档，右侧对 PDF 提问。PDF、DOCX 和 Markdown 在同一个文献库里管理，用同一个阅读器打开。选中 PDF 原文就能直接丢进对话当上下文，也可以把多篇 PDF 论文一起交给模型做跨文献问答。检索与索引全部在本地完成，文档原文留在本机磁盘，对话、高亮等数据存在本机 SQLite；模型请求由客户端直连你配置的 provider。只有在你为 PDF 生成图文摘要时，该 PDF 才会发送到项目统一维护的官方 Docling HTTPS 服务；打开和阅读文档不会触发任何上传。

## 主要功能

- **统一阅读** — 多知识库分类管理 PDF、DOCX 和 Markdown；三种格式共用目录、全文搜索、文本选中、阅读位置恢复和显示设置。PDF 保持分页渲染（翻页、缩放、适宽）；DOCX 与 Markdown 为连续阅读，可调字号、行距和正文宽度
- **PDF 高亮与笔记** — 划选高亮（可点来源跳回原页）与阅读笔记面板
- **跨论文问答** — 多篇 PDF 论文共同作为上下文；回答中的来源以可点击的引用芯片给出，直接跳回原文页；支持流式输出、失败重试、截断续写
- **E-k5 章节混合检索** — 正式问答唯一检索方式；融合章节路径向量与路径/正文 BM25，等权 RRF（60），每篇选取 5 个叶子章节组并保留完整原文。索引与排序不调用生成模型；多轮追问可能调用模型改写问题。旧索引首次使用自动重建，失败时明确提示
- **多 LLM 配置** — OpenAI / Anthropic / Ollama；可建多套命名对话配置；temperature / 回答长度上限（默认不限制）可调整；检索使用固定本地向量模型
- **提示词模板与摘要** — 内置精读、通俗解释、要点提取、批判分析、翻译等模板；对话中输入 `/abstract` 调用摘要模型概括所选论文
- **数据自主** — 一键导出/导入全量备份（含全部文档原文与 Markdown 本地图片），随时迁移或存档；旧版本的论文备份可以直接导入

### 支持的本地文档格式

| 格式 | 导入上限 | 阅读方式 | 说明 |
|------|----------|----------|------|
| PDF | 256 MiB | 分页 | 完整功能：问答、E-k5 索引、图文摘要、高亮、笔记 |
| DOCX | 64 MiB | 连续 | 本地渲染，尽力还原 Word 版式，不保证与 Word 像素一致；页眉页脚、脚注尾注、表格、图片、列表按源文件与渲染库的支持程度显示 |
| Markdown（`.md` / `.markdown`） | 16 MiB | 连续 | 支持表格、代码和 KaTeX 公式；原始 HTML 不渲染 |

- 问答、索引、摘要、高亮和笔记目前仅对 PDF 开放；打开其他两种格式时不会出现这些面板。
- 旧版二进制 `.doc` 不支持，导入时会提示先转换为 `.docx` 或 PDF。
- 导入会把文件复制到应用自己的目录，之后不再依赖原始位置；移动或删除原文件不影响已导入的文档。
- Markdown 里的本地图片只接受与该文件同目录（含子目录）下的 PNG、JPEG、WebP、GIF，单张不超过 12 MiB、合计不超过 128 MiB，随文档一起复制；指向目录之外、绝对路径或符号链接的图片会被跳过并提示。HTTPS 图片在联网时显示，不会下载或进入备份。
- 出于安全考虑，含有外部资源引用、嵌入式 HTML 片段（altChunk）、DTD 或异常压缩比的 DOCX 会被拒绝导入。文档中的链接只有 HTTPS 地址可以点击，并交给系统浏览器打开。
- 三种格式的显示都在本机完成，不上传文件，也不需要安装 Word、LibreOffice 或 Python。

## 快速开始

**本地开发兼容范围**：Node.js `>=24.22.1 <25` 与 npm `>=10.9.4 <12`。已经安装兼容版本（Node 24、npm 10 或 11）的用户无需替换全局工具链。

**可复现基线**：Node.js `24.22.1` 与 npm `10.9.4`。`.nvmrc`、CI、发布构建以及 lockfile 维护使用这组精确版本。若当前版本不在兼容范围内，请使用能读取 `.nvmrc` 的版本管理器切换；仓库不会静默安装或替换系统 Node/npm。

```bash
git clone <repository-url>
cd PaperMind
node --version
npm --version
npm run verify:toolchain
npm ci
npm run dev
```

`npm ci` 会先清理现有 `node_modules`，严格按 `package-lock.json` 安装且不会修改依赖清单；清单与锁文件不一致时会直接失败。Electron、better-sqlite3 和 Sharp 均使用对应平台的预编译产物，DOCX 渲染用的 `docx-preview` 与 `jszip` 是纯 JavaScript 依赖，支持矩阵内无需安装 Python、C/C++ 编译器或 `node-gyp`。自定义 npm registry、网络代理或 `ELECTRON_MIRROR` 只能配置在用户本地环境中，不要写入仓库。

| 操作系统 | 架构与最低版本 | 官方支持状态 |
|----------|----------------|--------------|
| Windows | Windows 11 x64 | 支持 |
| macOS | macOS 13+，Intel x64 或 Apple Silicon arm64 | 支持 |
| Linux | x64，glibc 2.34+ | 支持 |

当前发布产物未进行代码签名或公证。macOS 的 Gatekeeper 与 Windows 的 SmartScreen 可能在首次运行时拦截应用；请只使用可信来源的发布包并核对 SHA-256 校验和。

常用验证与构建命令：

```bash
npm run typecheck
npm test
npm run build
```

## 配置模型

打开 **设置页 → 新建配置**，填入 provider 与凭据；也可在对话页右侧参数面板临时切换。

| Provider | 需要填写 | 默认地址 |
|----------|----------|----------|
| OpenAI | API Key | `https://api.openai.com/v1` |
| Anthropic | API Key | 官方端点 |
| Ollama | 本地地址 | `http://localhost:11434` |

- 可以创建多套配置并指定**对话模型**；E-k5 索引使用本地 `Xenova/bge-small-en-v1.5` q8 模型，首次使用需要联网下载，随后复用缓存。
- 设置页的「论文检索」提供模型状态、索引重建和参考内容上限。默认参考上限 120000 字符，多篇共用；超限会提示调整范围，不截断章节。模型不可用或 PDF 无可用章节时明确报错，不切换旧检索方式。
- `maxTokens = 0` 表示**不限制**回答长度（OpenAI 兼容端点与 Ollama 不发上限参数；Anthropic 因接口必填会退到兜底值）。
- 对话中输入 `/abstract` 可生成详细中文图文解读：原文图片/表格截图、关键公式和可跳转页码引用。PDF 解析固定使用 PaperMind 官方 Docling 服务，生成使用当前对话模型；不需要 Hugging Face Token。
- 官方服务地址当前为部署占位值 `https://docling.example.com`，正式服务上线前连接测试和 PDF 解析会明确失败。地址、认证、60 秒时限、OCR、公式、表格、布局和图片参数全部由项目维护，普通用户无需配置 Docling 凭据。
- Docling 模型部署在官方服务器，桌面应用不打包 Python 或模型，也不会启动本地服务、SSH 隧道或备用连接。PDF 会直接通过 HTTPS 上传；原图和解析缓存保存在本地 SQLite，重复摘要复用解析。
- 具体服务要求与联调步骤见 [Docling 图文摘要验收](docs/testing/docling-abstract.md)。
- ⚠️ LLM provider 的 API Key 以明文存于本地 SQLite 的 `settings` 表，纯单机场景可接受；如需加固可改用 Electron `safeStorage`。

## 数据存储

全部位于系统 userData 目录（macOS `~/Library/Application Support/PaperMind/`，Linux `~/.config/PaperMind/`）：

- `papermind.db` — SQLite（WAL 模式），知识库、文档元数据、对话、消息、高亮、设置、索引、Docling 解析和摘要图片均在单文件内
- `documents/<id>/` — 每份文档一个目录：`source.pdf`、`source.docx` 或 `source.md`，Markdown 的本地图片在其中的 `resources/` 下

从旧版本升级时，首次启动会把原来 `papers/` 下的 PDF 迁移到 `documents/`，文档 ID、对话、高亮、索引和摘要都保持不变；迁移在主窗口出现之前完成，中途中断会在下次启动时继续或回退。阅读位置保存在界面本地存储中，不进入数据库和备份。

## 目录结构

```
PaperMind/
├── electron/           主进程：生命周期、IPC 注册、preload 桥、文档导入/协议/预检
│   └── db/             SQLite 建表、文档仓库、迁移、索引与备份
├── src/
│   ├── views/          文献库 / 文档阅读器 / 阅读星图 / 网页 / 对话 / 设置 六个路由页面
│   ├── components/     PdfViewer、ChatPanel、NotesPanel 等；document/ 下是阅读壳与三个格式适配器
│   ├── stores/         Pinia：文档与知识库、高亮、对话与多 LLM 配置
│   ├── utils/          PDF 解析、E-k5 检索、文档渲染策略、Markdown+KaTeX、摘要
│   └── tests/          Vitest 用例与 IPC mock
├── bench/              离线评测套件（QA 检索/答案 + 摘要，配置矩阵消融）
└── scripts/            图标生成与校验、开发启动脚本
```

技术栈：Electron + Vue 3 + TypeScript（strict）+ Pinia + Element Plus + better-sqlite3 + pdfjs-dist + docx-preview + markdown-it。

## 开发备注

- 各模块的详细说明见同级目录下的 `CLAUDE.md`（架构、IPC 约定、检索链路口径）。
- 离线评测见 [`bench/README.md`](./bench/README.md)（需配置 `BENCH_*` 环境变量）。
- 统一文档阅读的设计与取舍见 [设计文档](docs/superpowers/specs/2026-11-17-unified-local-document-reader-design.md)，当前实现的边界见 [`docs/architecture/`](docs/architecture/overview.md)。
- 备份恢复、删除与文档文件一致性的实现及故障验证见 [数据库恢复测试说明](docs/testing/database-recovery.md)。
- 应用图标母版为 `assets/papermind-icon.svg`，改后运行 `npm run icons:generate` 与 `npm run icons:check`，并提交 `assets/icons` 内的平台产物；逐平台验收见 [`docs/testing/app-branding.md`](./docs/testing/app-branding.md)。
- 修改数据模型或新增 IPC 通道时，需同步 `electron/db/schema.ts`、所属仓库或 `electron/db/index.ts`、`src/types/ipcContract.ts`、`electron/ipc.ts`、`electron/preload.ts` 和 `src/tests/setup.ts`。

## 参与贡献

欢迎 Issue 与 PR。基于 `main` 创建功能分支（如 `feat/your-feature`），保持现有代码风格（TypeScript strict、Vue `<script setup>`、setup 风格 store），逻辑变更请在 `src/tests/` 补充测试；提交 PR 前确保 `npm test` 与 `npm run typecheck` 全部通过，并在描述中说明变更、验证方式与是否有破坏性改动。

### 维护者升级依赖

维护者修改依赖或重新生成 `package-lock.json` 前，必须先切换到精确基线并通过精确校验。只有有意升级依赖时才执行下方升级命令；普通用户不能用它代替 `npm ci`。

```bash
npm run verify:toolchain:exact
npm install --save-exact <package>@<explicit-version>
npm ci
npm run verify:install
npm run typecheck
npm test
```

## License

[MIT](./LICENSE) © 2026 Dregen_Yor
