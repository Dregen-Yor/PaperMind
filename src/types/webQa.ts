import type { WebSourceMetadata } from './webPreview'

export interface WebPageUpsertInput {
  entryUrl: string
  lastFinalUrl: string
  title: string
  openedAt: number
}

export interface LiveWebPageSummary {
  id: string
  entryUrl: string
  lastFinalUrl: string
  title: string
  createdAt: number
  lastOpenedAt: number
  sessionCount: number
  summaryCount: number
}

export interface LiveWebQaSessionSummary {
  id: string
  pageId: string
  createdAt: number
  updatedAt: number
  firstQuestion: string
}

export interface LiveWebQaSavedSession extends LiveWebQaSessionSummary {
  messages: WebQaMessage[]
}

export type WebQaMessageStatus = 'completed' | 'streaming' | 'failed' | 'cancelled' | 'interrupted'

export interface WebQaMessage {
  id: string
  sessionId: string
  role: 'user' | 'assistant'
  content: string
  status: WebQaMessageStatus
  error: string
  modelId: string
  createdAt: number
  sourceUrl?: string | null
  sourceTitle?: string | null
  sourceHash?: string | null
  sourceReadAt?: number | null
}

export interface WebQaTurnInput {
  sessionId: string
  pageId: string
  questionId: string
  assistantId: string
  question: string
  modelId: string
  createdAt: number
  source: WebSourceMetadata
}

export type WebQaMessagePatch = Partial<Pick<WebQaMessage, 'content' | 'status' | 'error' | 'modelId'>>
