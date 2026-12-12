import type { WebSummaryPreparation } from './webSummary'

/** Slot and layout viewport measured together in the host renderer's CSS pixels. */
export interface PreviewBounds {
  x: number
  y: number
  width: number
  height: number
  viewportWidth?: number
  viewportHeight?: number
}

export interface PreviewState {
  navigationGeneration: number
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error: string
  notice: string
  visible: boolean
}

export interface WebSourceMetadata {
  sourceUrl: string
  sourceTitle: string
  sourceHash: string
  sourceReadAt: number
}

export interface LiveWebSource {
  pageId: string
  entryUrl: string
  finalUrl: string
  title: string
  readAt: number
  contentHash: string
  navigationGeneration: number
  html: string
}

export interface WebOpenResult {
  entryUrl: string
  finalUrl: string
  title: string
  navigationGeneration: number
}

export type LiveWebNavigation = Pick<WebOpenResult, 'finalUrl' | 'navigationGeneration'>

export interface LiveWebReadRequest extends LiveWebNavigation {
  pageId: string
  entryUrl: string
}

export interface LiveWebSummaryRequest extends LiveWebReadRequest {
  summaryId: string
}

export interface PreviewApi {
  open: (url: string, bounds: PreviewBounds) => Promise<WebOpenResult>
  setBounds: (bounds: PreviewBounds) => Promise<void>
  back: () => Promise<void>
  forward: () => Promise<void>
  reload: () => Promise<void>
  close: () => Promise<void>
  openExternal: (url: string) => Promise<void>
  readCurrentSource: (request: LiveWebReadRequest) => Promise<LiveWebSource>
  prepareSummary: (request: LiveWebSummaryRequest) => Promise<WebSummaryPreparation>
  onState: (callback: (state: PreviewState) => void) => () => void
}

declare global {
  interface Window {
    preview: PreviewApi
  }
}

export {}
