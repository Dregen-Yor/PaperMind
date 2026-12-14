export type DocumentSummarySourceKind = 'document' | 'web'
/** Legacy runtime contract; summary consumers switch to the document domain in Task 13. */
export type SummarySourceKind = 'paper' | 'web'
export type SummaryRecordSlot = 'materials' | 'report' | 'task'

/** Serialized, versioned pipeline state. Provider credentials never belong here. */
export interface DocumentSummaryWrite {
  kind: SummarySourceKind
  sourceId: string
  slot: SummaryRecordSlot
  sourceHash: string
  payload: string
}

export interface DocumentSummaryRecord extends DocumentSummaryWrite {
  updatedAt: number
}

/** Source and native report data published with the human-readable PDF abstract. */
export type NativeSummaryWrite = Pick<DocumentSummaryWrite, 'sourceHash' | 'payload'>

export interface DocumentSummaryApi {
  get: (kind: SummarySourceKind, sourceId: string, slot: SummaryRecordSlot) => Promise<DocumentSummaryRecord | null>
  save: (record: DocumentSummaryWrite) => Promise<DocumentSummaryRecord>
  saveAsset: (kind: SummarySourceKind, sourceId: string, data: string) => Promise<string>
  readAsset: (id: string, sourceId?: string) => Promise<string | null>
}
