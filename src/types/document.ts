export type LocalDocumentType = 'pdf' | 'docx' | 'markdown'

export interface LocalDocument {
  id: string
  knowledgeBaseId: string
  type: LocalDocumentType
  title: string
  creators: string[]
  description: string
  year: number
  tags: string[]
  status: 'unread' | 'reading' | 'done'
  sourceName: string
  sourceHash: string
  sourceSize: number
  addedAt: number
  updatedAt: number
}

export interface DocumentDescriptor {
  id: string
  type: LocalDocumentType
  title: string
  sourceName: string
  sourceHash: string
  sourceSize: number
  sourceUrl: string
}

export interface DocumentCapabilities {
  outline: boolean
  search: boolean
  selection: boolean
  paginated: boolean
  zoom: boolean
  typography: boolean
  highlights: boolean
  notes: boolean
  qa: boolean
  summary: boolean
}

export type DocumentPosition =
  | { mode: 'page'; page: number; y?: number }
  | { mode: 'flow'; anchor?: string; scrollRatio: number }

export interface DocumentLocation {
  position: DocumentPosition
  /** Saved PDF highlight within this document, independent of repeated quote text. */
  searchOffset?: number
  highlightId?: string
  quote?: string
  /** Normalized page evidence bounds; ignored by flow renderers. */
  region?: { x: number; y: number; width: number; height: number }
}

export interface DocumentSelection {
  text: string
  location: DocumentLocation
}

export type DocumentErrorCode =
  | 'DOCUMENT_NOT_FOUND'
  | 'SOURCE_FILE_MISSING'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_SIGNATURE'
  | 'CORRUPT_DOCUMENT'
  | 'PDF_EMPTY'
  | 'PDF_PASSWORD_PROTECTED'
  | 'RESOURCE_MISSING'
  | 'ACCESS_DENIED'
  | 'SIZE_LIMIT_EXCEEDED'
  | 'RENDERER_FAILED'

export interface DocumentError {
  code: DocumentErrorCode
  message: string
  recoverable: boolean
}

export interface DocumentResourceDescriptor {
  id: string
  logicalPath: string
  mime: string
  contentHash: string
  byteLength: number
  url: string
}

export interface DocumentResourceWarning {
  code: 'RESOURCE_OUTSIDE_ROOT' | 'RESOURCE_UNSUPPORTED' | 'RESOURCE_MISSING' | 'RESOURCE_SIZE_LIMIT' | 'RESOURCE_TOTAL_LIMIT' | 'RESOURCE_AMBIGUOUS'
  message: string
}

export type DocumentImportResult =
  | { success: true; outcome: 'created' | 'existing' | 'repaired'; document: LocalDocument; sourceName?: string; pageCount?: number; warnings?: DocumentResourceWarning[] }
  | { success: false; sourceName: string; error: DocumentError }

export type DocumentMetadataPatch = Partial<Pick<LocalDocument,
  'title' | 'creators' | 'description' | 'year' | 'tags' | 'status' | 'knowledgeBaseId'
>>

export interface KnowledgeBase {
  id: string
  name: string
  description: string
  color: string
  createdAt: number
}

/** A highlight or note on a page of a PDF document. */
export interface Highlight {
  id: string
  documentId: string
  text: string
  pageNum: number
  color: string
  note: string
  startOffset: number
  endOffset: number
  createdAt: number
}
