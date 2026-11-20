import type { LocalDocument } from './document'
import type { KnowledgeBase } from './document'
import type { ChatMessageWrite } from './chatRun'
import type { LiveWebPageSummary, WebQaMessage } from './webQa'
import type { WebSummaryAsset, WebSummaryRecord } from './webSummary'
import type { DocumentSummaryRecord, DocumentSummarySourceKind } from './documentSummary'

export interface BackupDocument extends LocalDocument {
  // null records a missing managed source; it must never reuse a pre-restore file.
  sourceData: string | null
}
export interface BackupResource {
  id: string
  documentId: string
  logicalPath: string
  mime: string
  contentHash: string
  byteLength: number
  data: string
}
export interface BackupConversation {
  id: string
  title: string
  documentIds: string[]
  createdAt: number
  messages: Array<Omit<ChatMessageWrite, 'conversationId'>>
}
export type BackupRow = Record<string, unknown>
export interface LegacyWebQaBackup {
  pages: Array<{
    id: string
    canonicalUrl: string
    title: string
    createdAt: number
    lastOpenedAt: number
  }>
  snapshots: Array<{
    id: string
    pageId: string
    finalUrl: string
    title: string
    html: string
    capturedAt: number
    contentHash: string
    byteLength: number
    archiveMhtml?: string
    visualPdf?: string
    lastSeenAt: number
    preview: {
      blocks: Array<{
        kind: 'heading' | 'paragraph' | 'list' | 'quote' | 'code'
        text: string
        level?: number
      }>
      truncated: boolean
    }
  }>
  sessions: Array<{ id: string; snapshotId: string; createdAt: number; updatedAt: number }>
  messages: WebQaMessage[]
}
export interface DocumentBackupV2 {
  version: 2
  exportedAt: number
  knowledgeBases: KnowledgeBase[]
  documents: BackupDocument[]
  resources: BackupResource[]
  conversations: BackupConversation[]
  highlights: BackupRow[]
  documentIndexes: BackupRow[]
  documentTrees: BackupRow[]
  documentAbstracts: BackupRow[]
  docling: { parses: BackupRow[]; assets: BackupRow[] }
  documentSummary: {
    records: Array<Omit<DocumentSummaryRecord, 'kind'> & { kind: DocumentSummarySourceKind }>
    assets: Array<{ id: string; kind: DocumentSummarySourceKind; sourceId: string; data: string }>
  }
  webQa: LegacyWebQaBackup
  settings: Array<{ key: string; value: string }>
}

export interface LiveWebBackup {
  pages: Array<Omit<LiveWebPageSummary, 'sessionCount' | 'summaryCount'>>
  sessions: Array<{ id: string; pageId: string; createdAt: number; updatedAt: number }>
  messages: WebQaMessage[]
  summaries: WebSummaryRecord[]
  summaryAssets: WebSummaryAsset[]
}

export interface DocumentBackupV3 extends Omit<DocumentBackupV2, 'version' | 'webQa'> {
  version: 3
  liveWeb: LiveWebBackup
}
