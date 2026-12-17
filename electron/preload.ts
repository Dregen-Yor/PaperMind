import { contextBridge, ipcRenderer } from 'electron'
import type { PreviewBounds, PreviewState } from '../src/types/webPreview'
import type { DbApi, PreviewInvokeApi, TypedInvoke } from '../src/types/ipcContract'

const invoke: TypedInvoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args)

// Typed wrapper around ipcRenderer.invoke. Each method maps to a handler in ipc.ts.
const db: DbApi = {
  document: {
    list: () => invoke('document:list'),
    get: id => invoke('document:get', id),
    update: (id, patch, expected) => invoke('document:update', id, patch, expected),
    selectAndImport: knowledgeBaseId => invoke('document:selectAndImport', knowledgeBaseId),
    remove: id => invoke('document:remove', id),
    sourceUrl: id => invoke('document:sourceUrl', id),
    inspectMetadata: id => invoke('document:inspectMetadata', id),
    fillPdfMetadata: id => invoke('document:fillPdfMetadata', id),
    readPdfSource: id => invoke('document:readPdfSource', id),
    resources: id => invoke('document:resources', id),
    repair: id => invoke('document:repair', id),
    openSource: id => invoke('document:openSource', id),
    openExternalUrl: url => invoke('document:openExternalUrl', url),
  },
  documentStructure: {
    get: documentId => invoke('documentStructure:get', documentId),
    put: analysis => invoke('documentStructure:put', analysis),
  },
  documentSummary: {
    get: (kind, sourceId, slot) => invoke('documentSummary:get', kind, sourceId, slot),
    save: record => invoke('documentSummary:save', record),
    saveAsset: (kind, sourceId, data) => invoke('documentSummary:saveAsset', kind, sourceId, data),
    readAsset: (id, sourceId) => invoke('documentSummary:readAsset', id, sourceId),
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
    readAsset: (id: string) => invoke('docling:readAsset', id),
  },
  paperAbstract: {
    get: (documentId: string) => invoke('paperAbstract:get', documentId),
    save: (report, native) => invoke('paperAbstract:save', report, native),
  },
  kb: {
    list: () => invoke('kb:list'),
    rename: (id, name) => invoke('kb:rename', id, name),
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
  jev: {
    request: (id, config, body) => invoke('jev:request', id, config, body),
    cancel: id => invoke('jev:cancel', id),
  },
  settings: {
    get: (key: string) => invoke('settings:get', key),
    set: (key: string, value: unknown) => invoke('settings:set', key, value),
  },
  data: {
    export: () => invoke('data:export'),
    exportFile: options => invoke('data:export-file', options),
    counts: () => invoke('data:counts'),
    clear: () => invoke('data:clear'),
    import: (data: unknown) => invoke('data:import', data),
  },
  index: {
    list: () => invoke('index:list'),
    get: (documentId: string) => invoke('index:get', documentId),
    set: (documentId: string, indexJson: string, pagesJson: string) => invoke('index:set', documentId, indexJson, pagesJson),
  },
}

contextBridge.exposeInMainWorld('db', db)
contextBridge.exposeInMainWorld('onDocumentOpened', (callback: (id: string) => void) => {
  const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id)
  ipcRenderer.on('document:opened', listener)
  return () => ipcRenderer.removeListener('document:opened', listener)
})

const preview: PreviewInvokeApi & { onState: (callback: (state: PreviewState) => void) => () => void } = {
  open: (url: string, bounds: PreviewBounds) => invoke('preview:open', url, bounds),
  setBounds: (bounds: PreviewBounds) => invoke('preview:setBounds', bounds),
  back: () => invoke('preview:back'),
  forward: () => invoke('preview:forward'),
  reload: () => invoke('preview:reload'),
  close: () => invoke('preview:close'),
  openExternal: (url: string) => invoke('preview:openExternal', url),
  readCurrentSource: request => invoke('preview:readCurrentSource', request),
  locateCitation: request => invoke('preview:locateCitation', request),
  prepareSummary: request => invoke('preview:prepareSummary', request),
  onState: (callback: (state: PreviewState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: PreviewState) => callback(state)
    ipcRenderer.on('preview:state', listener)
    return () => ipcRenderer.removeListener('preview:state', listener)
  },
}

contextBridge.exposeInMainWorld('preview', preview)
