import { contextBridge, ipcRenderer } from 'electron'
import type { PreviewBounds, PreviewState } from '../src/types/webPreview'
import type { DbApi, PreviewInvokeApi, TypedInvoke } from '../src/types/ipcContract'

const invoke: TypedInvoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args)

// Typed wrapper around ipcRenderer.invoke. Each method maps to a handler in ipc.ts.
const db: DbApi = {
  document: {
    list: () => invoke('document:list'),
    get: id => invoke('document:get', id),
    update: (id, patch) => invoke('document:update', id, patch),
    selectAndImport: knowledgeBaseId => invoke('document:selectAndImport', knowledgeBaseId),
    remove: id => invoke('document:remove', id),
    sourceUrl: id => invoke('document:sourceUrl', id),
    readPdfSource: id => invoke('document:readPdfSource', id),
    resources: id => invoke('document:resources', id),
    repair: id => invoke('document:repair', id),
    openSource: id => invoke('document:openSource', id),
    openExternalUrl: url => invoke('document:openExternalUrl', url),
  },
  documentSummary: {
    parse: (kind, sourceId) => invoke('documentSummary:parse', kind, sourceId),
    get: (kind, sourceId, slot) => invoke('documentSummary:get', kind, sourceId, slot),
    save: record => invoke('documentSummary:save', record),
    saveAsset: (kind, sourceId, data) => invoke('documentSummary:saveAsset', kind, sourceId, data),
    readAsset: id => invoke('documentSummary:readAsset', id),
  },
  webQa: {
    upsertPage: input => invoke('webQa:upsertPage', input),
    listPages: () => invoke('webQa:listPages'),
    getPage: id => invoke('webQa:getPage', id),
    listSessions: pageId => invoke('webQa:listSessions', pageId),
    getSession: id => invoke('webQa:getSession', id),
    createSession: input => invoke('webQa:createSession', input),
    appendTurn: input => invoke('webQa:appendTurn', input),
    updateMessage: (id, patch) => invoke('webQa:updateMessage', id, patch),
    removeSession: id => invoke('webQa:removeSession', id),
    removePage: id => invoke('webQa:removePage', id),
  },
  webSummary: {
    listByPage: pageId => invoke('webSummary:listByPage', pageId),
    get: id => invoke('webSummary:get', id),
    start: (input, taskId) => invoke('webSummary:start', input, taskId),
    complete: input => invoke('webSummary:complete', input),
    fail: (id, error, updatedAt, taskId) => invoke('webSummary:fail', id, error, updatedAt, taskId),
    cancel: (id, error, updatedAt) => invoke('webSummary:cancel', id, error, updatedAt),
    remove: id => invoke('webSummary:remove', id),
    readAsset: (id, summaryId) => invoke('webSummary:readAsset', id, summaryId),
  },
  docling: {
    convert: (documentId: string) => invoke('docling:convert', documentId),
    save: (documentId, record) => invoke('docling:save', documentId, record),
    readAsset: (id: string) => invoke('docling:readAsset', id),
    testConnection: credentials => invoke('docling:testConnection', credentials),
  },
  abstractCheckpoint: {
    get: (documentId: string, runKey: string, stage: string, position: number) => invoke('abstractCheckpoint:get', documentId, runKey, stage, position),
    save: (documentId: string, runKey: string, stage: string, position: number, content: string) => invoke('abstractCheckpoint:save', documentId, runKey, stage, position, content),
  },
  paperAbstract: {
    get: (documentId: string) => invoke('paperAbstract:get', documentId),
    save: report => invoke('paperAbstract:save', report),
  },
  kb: {
    list: () => invoke('kb:list'),
    create: kb => invoke('kb:create', kb),
    remove: (id: string) => invoke('kb:remove', id),
  },
  chat: {
    listConversations: () => invoke('chat:listConversations'),
    createConversation: conv => invoke('chat:createConversation', conv),
    updateConversation: (id, patch) => invoke('chat:updateConversation', id, patch),
    removeConversation: (id: string) => invoke('chat:removeConversation', id),
    addMessage: msg => invoke('chat:addMessage', msg),
    updateMessage: (id, patch) => invoke('chat:updateMessage', id, patch),
  },
  highlight: {
    listByDocument: (documentId: string) => invoke('highlight:listByDocument', documentId),
    create: h => invoke('highlight:create', h),
    remove: (id: string) => invoke('highlight:remove', id),
    update: (id, patch) => invoke('highlight:update', id, patch),
  },
  settings: {
    get: (key: string) => invoke('settings:get', key),
    set: (key: string, value: unknown) => invoke('settings:set', key, value),
  },
  data: {
    export: () => invoke('data:export'),
    exportFile: options => invoke('data:export-file', options),
    clear: () => invoke('data:clear'),
    import: (data: unknown) => invoke('data:import', data),
  },
  index: {
    list: () => invoke('index:list'),
    get: (documentId: string) => invoke('index:get', documentId),
    set: (documentId: string, indexJson: string, pagesJson: string) => invoke('index:set', documentId, indexJson, pagesJson),
  },
  tree: {
    list: filter => invoke('tree:list', filter),
    get: (documentId: string) => invoke('tree:get', documentId),
    set: (documentId, record) => invoke('tree:set', documentId, record),
    remove: (documentId: string) => invoke('tree:remove', documentId),
  },
}

contextBridge.exposeInMainWorld('db', db)

const preview: PreviewInvokeApi & { onState: (callback: (state: PreviewState) => void) => () => void } = {
  open: (url: string, bounds: PreviewBounds) => invoke('preview:open', url, bounds),
  setBounds: (bounds: PreviewBounds) => invoke('preview:setBounds', bounds),
  back: () => invoke('preview:back'),
  forward: () => invoke('preview:forward'),
  reload: () => invoke('preview:reload'),
  close: () => invoke('preview:close'),
  openExternal: (url: string) => invoke('preview:openExternal', url),
  readCurrentSource: request => invoke('preview:readCurrentSource', request),
  prepareSummary: request => invoke('preview:prepareSummary', request),
  onState: (callback: (state: PreviewState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: PreviewState) => callback(state)
    ipcRenderer.on('preview:state', listener)
    return () => ipcRenderer.removeListener('preview:state', listener)
  },
}

contextBridge.exposeInMainWorld('preview', preview)
