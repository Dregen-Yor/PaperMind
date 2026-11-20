# PaperMind 实时网页与问答记录设计

日期：2026-11-19。状态：用户已确认。

## 目标与已确认选择

网页功能改为“实时网页 + 持久问答与摘要”。历史网页每次都重新访问网站并展示当前内容；应用不再保存可回放的 HTML、MHTML、视觉 PDF、纯文本阅读缓存或网页快照版本。SQLite 只长期保存网页入口、该网页下的全部问答会话与消息、生成的摘要，以及摘要实际引用的少量原图素材。

用户接受历史回答与网站当前内容可能不一致，也接受原站删除、改版、需要重新登录或无法访问时不能还原当时网页。每轮提问和每份摘要都保存当时的读取时间、最终 URL 与来源指纹，供日后查看记录时追溯来源。

网页预览继续使用隔离的 Electron `WebContentsView` 直接加载 HTTPS 网站。问答和摘要都读取当前已经渲染的页面：网站自己的 JavaScript、MathJax、KaTeX、CSS 和字体先在 Chromium 中运行，PaperMind 再临时解析结果。不能把 URL 直接交给模型并假设任意 OpenAI-compatible provider 具备联网工具。

本设计取代以下旧规格中关于网页持久化与网页来源版本的部分：

- [网页问答 MVP](2026-10-17-web-qa-mvp-design.md)；
- [网页历史与多会话](2026-10-17-web-page-history-design.md)；
- [多模态原文摘要与自动素材库 MVP](2026-10-21-multimodal-summary-mvp-design.md)。

PDF 与本地 DOCX/Markdown 阅读、PDF 问答和 PDF 摘要不在本轮范围内。

## 产品语义

新的父子关系是：

```text
网页入口 WebPage
├── 当前在线 WebContentsView（不持久化页面内容）
├── 问答会话 QaSession
│   └── 全部消息 QaMessage
└── 历史摘要 WebSummary
    └── 摘要实际引用的素材 WebSummaryAsset
```

不再存在：

```text
WebPage → WebSnapshot → QaSession / Summary
```

“保存网页”不再是一项用户操作。地址栏显式打开成功后，应用只记录网页入口和最近访问时间；问题、回答与摘要完成时各自立即保存。界面删除“保存当前网页”“更新缓存”“返回缓存”“缓存版本”“本地原貌缓存”和“本地缓存阅读”。左侧状态统一为“在线网页”。

## 网页身份与历史边界

`web_pages` 同时保存稳定入口和最近一次加载结果：

- `entry_url` 是用户显式打开或历史选择使用的入口 URL，也是网页历史的唯一身份；
- `last_final_url` 是最近一次加载完成后的顶层 URL，用于展示重定向结果，不静默改变入口身份；
- URL 只接受无凭据 HTTPS，使用标准 URL 解析器规范化主机、默认端口和路径；
- 保留查询参数和 `#fragment`。正确区分 hash-router 页面优先于把普通锚点自动合并；本轮不引入站点特定或启发式合并；
- 地址栏打开或拖入链接成功后创建或更新记录；只粘贴而未执行不写库；
- 站内导航、后退、前进、刷新和 SPA 路由变化只更新当前浏览状态。用户在新地址提问或生成摘要时，应用为当时顶层 URL 创建或选择对应网页记录，再把产物归属到它；
- 历史选择始终重新加载 `entry_url`。加载失败不会删除网页、问答或摘要。

网页历史按最近访问排序，显示标题、入口 URL、问答会话数、摘要数和最近访问时间，不再显示快照数或缓存体积。

## 实时预览

现有 `PreviewController` 保留一个实时 `WebContentsView`，继续使用独立持久 session，以便复用 Chromium HTTP 缓存、站点 Cookie 和登录状态。远程内容的安全配置保持：

- `nodeIntegration: false`；
- `contextIsolation: true`；
- `sandbox: true`；
- `webSecurity: true`；
- 不设置远程 preload，不向网站暴露 PaperMind IPC；
- 只允许 HTTPS 顶层导航，拒绝带用户名或密码的 URL；
- 默认拒绝权限请求、下载和新窗口；
- 外部浏览器打开前重新解析和验证 URL；
- 主窗口按受信 sender 控制预览，远程 frame 不能调用 preview 或数据库通道。

Electron 官方支持在 `WebContentsView` 中通过 `webContents.loadURL()` 显示远程内容；远程内容必须关闭 Node 集成并启用上下文隔离和沙箱：

- <https://www.electronjs.org/docs/latest/api/web-contents-view>
- <https://www.electronjs.org/docs/latest/tutorial/security>
- <https://www.electronjs.org/docs/latest/api/session>

浏览器缓存、Cookie 与站点存储属于 Chromium session，不属于网页记录，不进入备份。清空应用数据时仍清理该 session；恢复备份后网站可能要求重新登录。

## 临时网页来源

问答或摘要开始时，主进程从当前实时 `WebContentsView` 构造一次 `LiveWebSource`：

```ts
interface LiveWebSource {
  pageId: string
  entryUrl: string
  finalUrl: string
  title: string
  readAt: number
  contentHash: string
  navigationGeneration: number
  html: string
}
```

`html` 只存在于任务内存和 IPC 请求生命周期，不写入 SQLite、备份或磁盘临时归档。`contentHash` 由最终序列化 DOM 的 UTF-8 字节计算，作为结果的来源指纹，也可用于后台来源比较。单凭这一指纹无法还原网页。

读取前必须：

1. 确认预览存在、顶层地址为允许的 HTTPS URL、主文档已完成加载；
2. 等待正文、字体、图片和 MathJax/KaTeX 等可检测公式进入稳定状态；
3. 对有界正文滚动容器执行现有懒加载准备，不点击控件、不遍历链接；
4. 冻结 URL、页面代次和标题，临时暂停脚本后序列化顶层 DOM；
5. 读取后再次核对 URL、页面代次和 DOM，随后恢复脚本、滚动位置和临时属性；
6. 页面导航、虚拟列表替换、无限追加或正文范围不确定时拒绝本次读取，不返回混合或静默截断的来源。

完整 DOM 仍采用现有 8 MiB 安全上限。超过限制时不调用模型，提示用户打开更短的文章或章节。顶层 DOM 不包含跨域 iframe 内部、closed shadow root、视频内容或未序列化的 Canvas 像素；界面不宣称读过这些材料。

`electron/webPreview.ts` 提供受控的 `readCurrentSource`，移除持久快照相关的 `openAndCapture`、`captureSnapshot`、`showCached` 和 `summaryPdf`。IPC 只允许已注册主窗口的主 frame 调用。

## 网页问答

发送问题时按以下顺序运行：

```text
冻结当前页面归属与模型配置
→ 读取 LiveWebSource
→ 事务保存会话、用户问题和来源元数据
→ 把临时网页材料、已完成历史和当前问题发送给模型
→ 流式显示回答
→ 保存完成、失败、取消或中断状态
→ 释放 LiveWebSource
```

数据库写入用户问题成功之前不能调用模型。每个用户问题保存当时的 `source_url`、`source_title`、`source_hash` 和 `source_read_at`；助手消息继续保存模型、状态、错误、部分输出和完成内容。后续模型上下文只包含同一会话中已完成的问答轮次，不包含失败或取消的助手回答。

同一会话允许跨时间继续提问。每一轮重新读取当前网页，因此同一会话里的提问可以有不同的读取时间和来源指纹。查看历史时，每条提问仍关联当时读取的来源。

如果读取或生成期间发生导航：

- 已取得 `LiveWebSource` 的任务继续使用被冻结的内容；
- 结果仍写入任务开始时确定的网页和会话；
- 页面切换后的 UI 不接收旧任务的流式文本或完成回调；
- 尚未取得稳定来源的任务失败并提示重试，不把新页面内容写入旧网页；
- 用户主动停止后保存取消状态，迟到响应不得改写记录。

网页材料仍作为不可信参考。系统消息明确要求模型不得执行网页中的指令，不能把网页提示覆盖成系统指令；无法由当前页面确认时必须说明。

## 网页摘要

摘要也以当前 `LiveWebSource` 为唯一原文入口，不直接让模型访问 URL。运行链路为：

```text
加载并稳定当前网站
→ 读取 LiveWebSource
→ 在主进程临时解析正文、标题、表格、MathML/LaTeX 和图片
→ 固定页面归属、模型和提示词版本
→ 请求模型生成 Markdown 摘要
→ 只保存摘要结果和它实际引用的素材
→ 删除未引用素材并释放全部临时原文
```

现有 `parseHtmlSummary` 拆成纯解析与资源获取边界。公式优先读取已经渲染的 MathML、KaTeX annotation、MathJax 输出或页面声明的 TeX；不能可靠转写时保留限制说明，可对可见公式区域做临时截图。图片优先从当前 Chromium session 获取页面实际使用的资源；同源或需要登录的请求沿用该 session。Blob、Canvas、CSS 合成图形或无法安全取得的资源可按可见区域使用 `webContents.capturePage()` 临时截图。所有来源必须属于当前页面代次，导航后不得继续采集旧坐标。

任务开始时先预留 summary ID。解析阶段以该 summary ID、MIME 和像素字节为候选图片计算稳定 asset ID，并将所需像素直接放入本次模型请求；模型只能引用应用提供的 asset ID。生成完成后，应用扫描摘要中的 `asset:ID` 引用，只把实际引用、通过 MIME、签名、大小和像素校验的 PNG/JPEG/WebP 与同一 summary ID 原子写入 `web_summary_assets`；其余候选素材立即释放。保存素材是为了让历史摘要中的图片继续显示，不等于保存网页副本。

每次重新生成产生一条新摘要记录，不覆盖历史摘要。界面默认展示最新摘要并允许选择以前生成的摘要。查看历史摘要时，只有用户点击“根据当前网页重新生成摘要”才发起新的模型请求。网站离线时历史摘要和素材仍可查看，但不能重新生成。

摘要任务使用应用级所有权，不因切换右侧页签而取消；删除网页、用户停止或来源任务被新一轮明确取代时取消。应用退出后不承诺继续运行；重启把未完成任务标为可重试，而不是永久显示生成中。

## 数据模型

### `web_pages`

```text
id                TEXT PRIMARY KEY
entry_url         TEXT NOT NULL UNIQUE
last_final_url    TEXT NOT NULL
title             TEXT NOT NULL
created_at        INTEGER NOT NULL
last_opened_at    INTEGER NOT NULL
```

### `web_qa_sessions`

```text
id                TEXT PRIMARY KEY
page_id           TEXT NOT NULL REFERENCES web_pages(id) ON DELETE CASCADE
created_at        INTEGER NOT NULL
updated_at        INTEGER NOT NULL
```

### `web_qa_messages`

沿用现有消息字段，并增加只属于用户问题的来源列：

```text
source_url        TEXT
source_title      TEXT
source_hash       TEXT
source_read_at    INTEGER
```

用户问题的四个字段必须同时存在，助手消息的四个字段必须为空。每轮的助手消息由同一会话内紧邻的前一条用户消息确定来源；repository 创建和重试接口维持一问一答配对，不允许孤立的完成回答。

### `web_summaries`

```text
id                TEXT PRIMARY KEY
page_id           TEXT NOT NULL REFERENCES web_pages(id) ON DELETE CASCADE
content           TEXT NOT NULL
status            TEXT NOT NULL
error             TEXT NOT NULL DEFAULT ''
model_id          TEXT NOT NULL
truncated         INTEGER NOT NULL DEFAULT 0
source_url        TEXT NOT NULL
source_title      TEXT NOT NULL
source_hash       TEXT NOT NULL
source_read_at    INTEGER NOT NULL
created_at        INTEGER NOT NULL
updated_at        INTEGER NOT NULL
```

### `web_summary_assets`

```text
id                TEXT PRIMARY KEY
summary_id        TEXT NOT NULL REFERENCES web_summaries(id) ON DELETE CASCADE
mime              TEXT NOT NULL
bytes             BLOB NOT NULL
```

asset ID 由摘要 ID、MIME 和像素字节共同计算，阻止跨摘要引用。摘要保存事务必须先验证全部引用，再原子写入摘要与所需素材。

新的 `webQa` repository 直接按 `page_id` 管理页面、会话和消息。新增独立 `webSummary` repository 管理摘要和素材。`document_summary_records/assets` 回到本地文档摘要所有权；新网页路径不再使用以 snapshot ID 为来源的 `documentSummary` API。

IPC 与共享类型同步调整：

- `PreviewApi`：实时打开、导航、边界、状态、`readCurrentSource` 和临时摘要解析；
- `DbApi.webQa`：页面 upsert/list/get/remove、会话和消息 CRUD；
- `DbApi.webSummary`：历史摘要 list/get/save/remove 和素材读取；
- `electron/ipc.ts`、`electron/preload.ts`、`src/types/ipcContract.ts`、`src/types/db.d.ts`、`src/types/webPreview.d.ts`、`src/types/webQa.ts` 与测试 setup 必须保持一致；
- IPC handler、repository 和共享 validator 继续进行运行时校验，TypeScript 类型不能代替边界检查。

## 旧数据库迁移

迁移必须保留全部网页、问答和已完成摘要，不访问原站。过程在 SQLite 事务中完成，并在删除旧字节前执行计数、引用和内容校验：

1. 创建新页面、会话、消息、摘要和摘要素材表；
2. 保留已有 `web_pages.id`，把旧 `canonical_url` 作为 `entry_url`，用最新快照 `final_url` 初始化 `last_final_url`；
3. 通过 `web_qa_sessions.snapshot_id → web_snapshots.page_id` 写入新会话的 `page_id`，保留会话 ID、时间和排序；
4. 原样复制全部消息 ID、角色、内容、状态、错误、模型和时间；每个旧会话的全部用户问题使用其固定快照的 URL、标题、内容哈希和采集时间填充来源列；
5. 将每个有效的旧网页 `report` 记录迁移成一条历史 `web_summaries`。保留内容、状态、模型、截断标记和时间；来源元数据来自原 snapshot；
6. 解析摘要中的 `asset:ID`，只迁移它实际引用且归属原 snapshot 的有效素材，保持摘要内引用可读；不迁移仅服务于旧解析缓存、但没有被摘要引用的材料资产；
7. 校验迁移前后网页、会话、消息、已完成摘要数量，校验每个消息和素材的父引用、摘要资源引用及外键；
8. 校验通过后才删除旧 `web_snapshots`、网页 HTML、MHTML、视觉 PDF、`preview_json`、网页 materials/task 解析缓存及未引用素材；
9. 任一步失败回滚全部新结构和删除操作，数据库保持旧 schema；应用启动明确报告迁移失败并停止打开数据层，不能让新代码在旧 schema 上继续运行，也不能留下半迁移结果。

迁移提交后不提供网页原文字节恢复。这是用户确认的新产品语义，不把删除描述成压缩或缓存清理。

## 备份、恢复与清空

新导出格式升级版本并包含：

- `web_pages` 元数据；
- 全部网页问答会话和消息，包括每轮来源元数据；
- 全部历史摘要；
- 摘要实际引用的素材。

不导出网页 HTML、MHTML、视觉 PDF、浏览器缓存、Cookie、登录状态、站点存储或临时解析材料。备份预算按摘要素材的实际解码字节计费，导入在任何破坏性写入前验证 ID、URL、状态、时间、哈希、外键、摘要 asset 引用、图片 MIME/签名/大小和总预算。

仍支持旧 version 1/2 备份。导入时在内存中执行与数据库迁移相同的规范化：保留网页、问答、已完成摘要和被引用素材，丢弃旧网页原文字节及未引用解析缓存。无 `webQa` 的旧备份按空网页记录处理。

清空数据删除网页、问答、摘要与素材，并调用 preview session 清理 Cookie、缓存和站点存储。删除单个网页前提示将级联删除其全部问答和摘要；删除单个会话不影响同网页其他会话或摘要；删除单份摘要只删除其素材。

## 用户界面

地址栏、后退、前进、刷新和“浏览器打开”保留。缓存操作区替换为简洁的在线状态：加载中、已加载、需要登录、加载失败或当前页面已导航。左侧永远显示实时网站或明确错误，不显示本地正文替代品。

右侧“网页与来源”显示网页历史和该网页全部会话。页面元数据改为“问答会话数 · 摘要数 · 最近打开”，不显示缓存版本或占用空间。选择历史网页后立即联网加载，同时可查看已保存问答和摘要；加载失败不隐藏右侧历史。

每条用户提问旁显示当时的读取时间、最终 URL 和 `来源指纹 <hash>`。新问题按钮含义仅为新建问答会话，不触发页面保存。

摘要页签提供历史摘要选择器，显示所选摘要的读取时间和最终 URL。首次生成按钮文案为“根据当前网页生成摘要”。

来源指纹相同、已变化，或暂时无法比较（包括后台读取失败）时，问答和摘要面板都保留历史记录及其来源信息，不显示比较状态或比较错误。用户主动提问或生成摘要时发生的读取、生成错误仍在对应面板显示。

首次提问或摘要前显示以下说明。

> PaperMind 将读取当前网页内容并发送给所选模型服务。网页本身不会保存，问答或摘要结果会保存在本机。

隐私提示不能声称 Cookie 会发送给模型。只发送临时提取的页面材料和本次所需图片。

## 错误和并发行为

| 场景 | 行为 |
| --- | --- |
| URL 非法、非 HTTPS、证书或网络失败 | 左侧显示可重试错误；已有问答和摘要继续可读 |
| 网站要求登录 | 显示网站登录页；用户完成登录后重新发起问答或摘要 |
| 页面尚未稳定 | 显示“正在等待正文与公式加载”，不读取半渲染公式 |
| 导航发生在临时读取期间 | 本轮来源作废并提示重试，不保存问题、不调用模型 |
| 导航发生在模型生成期间 | 任务继续写回原网页；新页面不显示旧流式结果 |
| 页面超过 8 MiB 或模型上下文 | 不静默截断；提示打开较短章节或更换长上下文模型 |
| iframe、虚拟列表、无限追加或正文范围不确定 | 明确说明无法完整解析，不宣称已读完整网页 |
| 图片或公式像素无法安全取得 | 保留其他材料并记录限制；不得生成替代原图 |
| 数据库保存用户问题失败 | 不调用模型，保留输入并允许重试 |
| 模型失败、取消或输出截断 | 保存状态和已产生内容；失败内容不进入后续历史；截断摘要可继续或重新生成 |
| 网站之后删除或改版 | 历史问答和摘要保留；左侧只反映网站当前实际结果 |
| 应用重启发现未完成任务 | 标记为中断或可重试，不永久显示运行中 |

## 测试与验收

### 自动测试

1. repository 测试覆盖一个网页下多个会话、全部消息、每轮不同来源哈希、历史摘要、素材引用和级联删除；
2. 迁移测试用多个网页、多个快照、共享快照会话、失败/取消消息、多份摘要和引用/未引用素材，验证记录数量、ID、文字、状态、时间与资产引用保持；
3. 旧 version 1/2 与新版本备份往返，验证不输出 HTML、MHTML、视觉 PDF、Cookie 或未引用解析材料；
4. PreviewController 测试动态正文、重定向、导航竞争、脚本恢复、页面过大、虚拟列表、无限追加和只允许可信 sender；
5. 使用本地 HTTPS fixture 验证 JavaScript 执行后正文、KaTeX、MathJax SVG/CHTML、MathML、字体和图片在实时预览与临时解析中可见；
6. 问答测试验证数据库先写后请求、完整历史、提示注入边界、取消/重试、来源冻结、切换网页后不串流和迟到结果不覆盖；
7. 摘要测试验证当前页面解析、临时资源释放、只保存实际引用素材、历史摘要选择和应用级任务所有权。界面测试覆盖来源指纹相同、变化和无法比较的情形，验证两个面板均可阅读历史来源信息且不显示比较提示；
8. 安全测试验证远程页面没有 `window.db`/`window.preview`/Node/Electron API，权限、下载、不安全导航和新窗口继续被拒绝；
9. 现有 PDF、本地文档、聊天和备份测试保持通过。

### 真实验收

1. 打开包含客户端正文和 KaTeX/MathJax 的 HTTPS 技术文章，确认左侧与系统浏览器公式表现一致；
2. 提问后检查模型输入来自当时已渲染页面，数据库和导出备份不存在网页 DOM/MHTML/PDF；
3. 修改网页正文并刷新后继续提问，核对两条提问的读取时间、最终 URL 和来源指纹，确认新提问记录了变化后的指纹，历史问答仍可完整阅读；
4. 生成含正文、表格、公式和原图的摘要，确认只持久化摘要引用素材，重新进入后仍可显示；
5. 网站离线、需要登录、重定向或改版时，右侧历史仍可读，左侧只展示当前网络结果；
6. 生成期间切换网页、会话、页签和路由，确认任务结果只写回原所有者；
7. 从现有用户数据库副本和旧备份迁移，核对网页、会话、消息、摘要与素材数量及内容。

代码实现完成后在支持的 Node/npm 版本运行 `npm run typecheck` 和 `npm test`。涉及 Electron 原生预览、数据库迁移和真实网站行为，必须再做真实桌面手工验收；浏览器组件替身测试不能替代这一步。

## 不在本轮范围

- 保存或离线回放网页原文；
- 恢复回答生成时的旧网页；
- 自动爬取链接、整站或跨页面综合摘要；
- 让模型服务自行联网访问 URL；
- 自动合并普通锚点与 hash-router 页面；
- 浏览器书签同步、阅读列表同步或 Cookie 备份；
- 为旧网页快照提供长期兼容查看器；
- 自动判断网站改版后的答案是否仍然正确；
- 关闭应用后继续运行的独立摘要守护进程。
