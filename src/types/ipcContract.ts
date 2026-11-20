import type { DocumentImportResult, DocumentResourceDescriptor, LocalDocument, DocumentMetadataPatch, KnowledgeBase, Highlight } from './document'
import type { DoclingCredentials } from './doclingConfig'
import type { DoclingRecord } from '../utils/doclingDocument'
import type { PaperAbstractReport } from '../utils/paperAbstract'
import type { ChatMessageWrite, ChatMessagePatch } from './chatRun'
import type { LiveWebReadRequest, LiveWebSource, LiveWebSummaryRequest, PreviewBounds, WebOpenResult } from './webPreview'
import type { Conversation } from './chat'
import type { LiveWebPageSummary, LiveWebQaSavedSession, LiveWebQaSessionSummary, WebPageUpsertInput, WebQaMessagePatch, WebQaTurnInput } from './webQa'
import type { WebSummaryCompleteInput, WebSummaryPreparation, WebSummaryRecord, WebSummaryStartInput } from './webSummary'
import type { DocumentSummaryApi } from './documentSummary'

export type ChatConversationWrite = Omit<Conversation, 'messages'>

// One contract for renderer callers, preload wrappers, and main handlers.
export interface DbApi {
  document: {
    list: () => Promise<LocalDocument[]>
    get: (id: string) => Promise<LocalDocument | null>
    update: (id: string, patch: DocumentMetadataPatch) => Promise<LocalDocument>
    selectAndImport: (knowledgeBaseId: string) => Promise<DocumentImportResult[]>
    remove: (id: string) => Promise<void>
    sourceUrl: (id: string) => Promise<string | null>
    /** Base64 source bytes for PDF indexing and summaries; other formats are refused. */
    readPdfSource: (id: string) => Promise<string | null>
    resources: (id: string) => Promise<DocumentResourceDescriptor[]>
    repair: (id: string) => Promise<DocumentImportResult | null>
    openSource: (id: string) => Promise<void>
    openExternalUrl: (url: string) => Promise<void>
  }
  documentSummary: DocumentSummaryApi
  webQa: {
    upsertPage: (input: WebPageUpsertInput) => Promise<LiveWebPageSummary>
    listPages: () => Promise<LiveWebPageSummary[]>
    getPage: (id: string) => Promise<LiveWebPageSummary | null>
    listSessions: (pageId: string) => Promise<LiveWebQaSessionSummary[]>
    getSession: (id: string) => Promise<LiveWebQaSavedSession | null>
    createSession: (input: WebQaTurnInput) => Promise<LiveWebQaSavedSession>
    appendTurn: (input: WebQaTurnInput) => Promise<LiveWebQaSavedSession>
    updateMessage: (id: string, patch: WebQaMessagePatch) => Promise<void>
    removeSession: (id: string) => Promise<void>
    removePage: (id: string) => Promise<void>
  }
  webSummary: {
    listByPage: (pageId: string) => Promise<WebSummaryRecord[]>
    get: (id: string) => Promise<WebSummaryRecord | null>
    start: (input: WebSummaryStartInput, taskId: string) => Promise<WebSummaryRecord>
    complete: (input: WebSummaryCompleteInput) => Promise<WebSummaryRecord>
    fail: (id: string, error: string, updatedAt: number, taskId: string) => Promise<WebSummaryRecord>
    cancel: (id: string, error: string, updatedAt: number) => Promise<WebSummaryRecord | null>
    remove: (id: string) => Promise<void>
    readAsset: (id: string, summaryId: string) => Promise<string | null>
  }
  docling: {
    convert: (documentId: string) => Promise<DoclingRecord>
    save: (documentId: string, record: DoclingRecord) => Promise<DoclingRecord>
    readAsset: (id: string) => Promise<string | null>
    testConnection: (credentials: DoclingCredentials) => Promise<string>
  }
  abstractCheckpoint: {
    get: (documentId: string, runKey: string, stage: string, position: number) => Promise<string | null>
    save: (documentId: string, runKey: string, stage: string, position: number, content: string) => Promise<void>
  }
  paperAbstract: {
    get: (documentId: string) => Promise<PaperAbstractReport | null>
    save: (report: Omit<PaperAbstractReport, 'updatedAt'>) => Promise<PaperAbstractReport>
  }
  kb: {
    list: () => Promise<KnowledgeBase[]>
    create: (kb: KnowledgeBase) => Promise<KnowledgeBase>
    remove: (id: string) => Promise<void>
  }
  chat: {
    listConversations: () => Promise<Conversation[]>
    createConversation: (conv: ChatConversationWrite) => Promise<Conversation>
    updateConversation: (id: string, patch: Partial<Pick<Conversation, 'title' | 'documentIds'>>) => Promise<void>
    removeConversation: (id: string) => Promise<void>
    addMessage: (msg: ChatMessageWrite) => Promise<void>
    updateMessage: (id: string, patch: ChatMessagePatch) => Promise<void>
  }
  highlight: {
    listByDocument: (documentId: string) => Promise<Highlight[]>
    create: (h: Highlight) => Promise<Highlight>
    remove: (id: string) => Promise<void>
    update: (id: string, patch: Partial<Pick<Highlight, 'note'>>) => Promise<void>
  }
  settings: {
    get: (key: string) => Promise<any | null>
    set: (key: string, value: unknown) => Promise<void>
  }
  data: {
    export: () => Promise<unknown>
    /** 主进程弹系统保存对话框写盘；默认不含明文 API Key（#5）。 */
    exportFile: (options: { includeApiKey?: boolean }) => Promise<{ canceled: boolean; filePath?: string }>
    clear: () => Promise<void>
    import: (data: unknown) => Promise<void>
  }
  index: {
    list: () => Promise<string[]>
    get: (documentId: string) => Promise<{ indexJson: string; pagesJson: string } | null>
    set: (documentId: string, indexJson: string, pagesJson: string) => Promise<void>
  }
  tree: {
    /** 传 filter 时只返回当前建树配置下可直接复用的论文 id（不拖 tree_json 过 IPC）。 */
    list: (filter?: { schemaVersion: number; buildConfigHash: string }) => Promise<string[]>
    get: (documentId: string) => Promise<PaperTreeRecord | null>
    set: (documentId: string, record: PaperTreeRecordInput) => Promise<void>
    remove: (documentId: string) => Promise<void>
  }
}

export interface PreviewInvokeApi {
  open: (url: string, bounds: PreviewBounds) => Promise<WebOpenResult>
  setBounds: (bounds: PreviewBounds) => Promise<void>
  back: () => Promise<void>
  forward: () => Promise<void>
  reload: () => Promise<void>
  close: () => Promise<void>
  openExternal: (url: string) => Promise<void>
  readCurrentSource: (request: LiveWebReadRequest) => Promise<LiveWebSource>
  prepareSummary: (request: LiveWebSummaryRequest) => Promise<WebSummaryPreparation>
}

type IpcSurface = DbApi & { preview: PreviewInvokeApi }
type Namespace = keyof IpcSurface & string
type Method<N extends Namespace> = keyof IpcSurface[N] & string
type ChannelName<N extends Namespace, M extends Method<N>> = `${N}:${M extends 'exportFile' ? 'export-file' : M}`

export type IpcChannel = {
  [N in Namespace]: { [M in Method<N>]: ChannelName<N, M> }[Method<N>]
}[Namespace]

type ChannelFunction<C extends IpcChannel> = C extends `${infer N}:${infer M}`
  ? N extends Namespace
    ? (M extends 'export-file' ? 'exportFile' : M) extends infer K
      ? K extends Method<N> ? IpcSurface[N][K] : never
      : never
    : never
  : never

export type IpcArgs<C extends IpcChannel> = ChannelFunction<C> extends (...args: infer A) => Promise<unknown> ? A : never
export type IpcResult<C extends IpcChannel> = ChannelFunction<C> extends (...args: never[]) => Promise<infer R> ? R : never
export type TypedInvoke = <C extends IpcChannel>(channel: C, ...args: IpcArgs<C>) => Promise<IpcResult<C>>
export type IpcHandlers<Event> = {
  [C in IpcChannel]: (event: Event, ...args: IpcArgs<C>) => IpcResult<C> | Promise<IpcResult<C>>
}

/** 轻量语义树的持久化记录（主进程 snake_case → 渲染层 camelCase）。 */
export interface PaperTreeRecord extends PaperTreeRecordInput {
  documentId: string
  /** 由主进程写入 */
  createdAt: number
}

export interface PaperTreeRecordInput {
  treeJson: string
  blocksJson: string
  schemaVersion: number
  promptVersion: string
  buildModel: string
  sourceHash: string
  /** 建树配置指纹（schema / 提示词 / 模型端点 / 分块与输入上限），见 `semanticTreeConfigHash` */
  buildConfigHash: string
  inputTokens: number
  outputTokens: number
  buildLatencyMs: number
}
