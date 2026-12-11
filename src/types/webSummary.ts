import type { ParsedSummaryInput } from '../utils/parsedSummary'
import type { WebSourceMetadata } from './webPreview'

export type WebSummaryStatus = 'generating' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type WebSummaryAssetMime = 'image/png' | 'image/jpeg' | 'image/webp'

export interface WebSummaryRecord extends WebSourceMetadata {
  id: string
  pageId: string
  content: string
  status: WebSummaryStatus
  error: string
  modelId: string
  truncated: boolean
  createdAt: number
  updatedAt: number
}

export interface WebSummaryAsset {
  id: string
  summaryId: string
  mime: WebSummaryAssetMime
  data: string
}

export interface WebSummaryPreparation {
  taskId: string
  source: WebSourceMetadata
  input: ParsedSummaryInput
}

export interface WebSummaryStartInput {
  id: string
  pageId: string
  modelId: string
  source: WebSourceMetadata
  createdAt: number
}

export interface WebSummaryCompleteInput {
  id: string
  taskId: string
  content: string
  truncated: boolean
  updatedAt: number
}

export interface WebSummaryBackup {
  summaries: WebSummaryRecord[]
  assets: WebSummaryAsset[]
}
