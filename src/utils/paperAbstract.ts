import type { SourceRef } from './sourceRef'

/** One saved summary report per paper, independent of chat conversations. */
export interface PaperAbstractReport {
  documentId: string
  content: string
  sources: SourceRef[]
  truncated: boolean
  updatedAt: number
}

/** Application-owned state; survives summary panel and route changes. */
export interface PaperAbstractState {
  generating: boolean
  /** Display label only. Keep credentials out of per-document state. */
  target?: string
  report: PaperAbstractReport | null
  error: string
}
