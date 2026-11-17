import type { LocalDocument } from './document'
import type { KnowledgeBase } from './document'
import type { ChatMessageWrite } from './chatRun'
import type { WebQaBackup } from './webQa'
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
  webQa: WebQaBackup
  settings: Array<{ key: string; value: string }>
}
