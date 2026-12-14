import type { PaperAbstractReport } from './paperAbstract'
export { replaceSummaryAssets } from './markdownAssets'

export interface VisualSummaryPage {
  page: number
  width: number
  height: number
  data: string
}

export interface VisualSummaryResult {
  content: string
  truncated: boolean
  delta?: string
  paper?: PaperAbstractReport
}

export interface VisualReport {
  content: string
  truncated: boolean
  sourceHash: string
  model: string
  promptVersion: string
  elapsedMs: number
  usage: unknown
  createdAt: number
}

export async function hashVisualSource(data: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}
