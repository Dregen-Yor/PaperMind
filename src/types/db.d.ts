import type { DbApi } from './ipcContract'

export type { DbApi, PaperTreeRecord, PaperTreeRecordInput } from './ipcContract'
export type { LiveWebPageSummary, LiveWebQaSavedSession, LiveWebQaSessionSummary, WebQaMessage } from './webQa'
export type { WebSummaryRecord } from './webSummary'

declare global {
  interface Window {
    db: DbApi
  }
}

export {}
