import type { DbApi } from './ipcContract'

export type { DbApi } from './ipcContract'
export type { LiveWebPageSummary, LiveWebQaSavedSession, LiveWebQaSessionSummary, WebQaMessage } from './webQa'
export type { WebSummaryRecord } from './webSummary'

declare global {
  interface Window {
    db: DbApi
    onDocumentOpened: (callback: (id: string) => void) => () => void
  }
}

export {}
