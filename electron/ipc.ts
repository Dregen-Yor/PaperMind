import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { pathToFileURL } from 'node:url'
import { isTrustedApplicationFrame } from './ipcSecurity'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { kbApi, chatApi, highlightApi, settingsApi, indexApi, treeApi, readPdfSource, requirePdfDocument, getDoclingRepository, getAbstractCheckpointRepository, getPaperAbstractRepository, getWebQaRepository, exportAll, clearAll, importAll } from './db'
import { createDoclingFacade } from './docling'
import { getDocumentSummaryRepository, getDocumentRepository, getDocumentFiles, getDocumentsRoot } from './db'
import { createDocumentImporter, safeDocumentError } from './documentImport'
import { captureWebSummaryPdf } from './webSummaryCapture'
import { convertPdfForSummary, testDoclingConnection } from './doclingClient'
import { createSummaryParser } from './summaryParsing'
import { parseHtmlSummary } from './htmlSummary'
import { DOCLING_SETTINGS_KEY, normalizeDoclingCredentials, parseDoclingCredentials } from '../src/utils/doclingConfig'
import { backupFileName } from '../src/utils/exportSanitize'
import { clearPreviewData, previewControllerForSender } from './webPreview'
import type { IpcHandlers } from '../src/types/ipcContract'

// Register all IPC handlers. Each channel maps to a db api call.
// Renderer invokes via window.db.* (see preload.ts).
export function registerIpc() {
  const documentRepository = getDocumentRepository()
  const documents = createDocumentImporter({
    repository: documentRepository, files: getDocumentFiles(), root: getDocumentsRoot(),
    selectFiles: async options => {
      const result = await dialog.showOpenDialog({
        properties: options?.repair ? ['openFile'] : ['openFile', 'multiSelections'],
        filters: [{ name: '文档', extensions: ['pdf', 'docx', 'md', 'markdown', 'doc'] }],
      })
      return result.canceled ? [] : result.filePaths
    },
    openPath: path => shell.openPath(path),
    openExternal: url => shell.openExternal(url),
  })
  const docling = createDoclingFacade({
    repository: getDoclingRepository(),
    getCredentials: () => normalizeDoclingCredentials(settingsApi.get(DOCLING_SETTINGS_KEY)),
    readPaper: id => {
      const source = readPdfSource(id, '解析')
      return source ? { bytes: source.bytes, name: source.document.sourceName || 'paper.pdf' } : null
    },
  })
  const abstractCheckpoint = getAbstractCheckpointRepository()
  const paperAbstract = getPaperAbstractRepository()
  const webQa = getWebQaRepository()
  const documentSummary = getDocumentSummaryRepository()
  const summaryParser = createSummaryParser({
    repository: documentSummary,
    readPaper: id => {
      const source = readPdfSource(id, '摘要')
      return source ? { base64: source.bytes.toString('base64'), title: source.document.title, name: source.document.sourceName || 'paper.pdf' } : null
    },
    getSnapshot: webQa.getSnapshot,
    getCredentials: () => normalizeDoclingCredentials(settingsApi.get(DOCLING_SETTINGS_KEY)),
    convertPdf: convertPdfForSummary,
    parseHtml: parseHtmlSummary,
  })
  // The unified summary serves PDFs (kind `paper`) and web snapshots; only the
  // former names a local document, which must then be a PDF.
  const summarySource = <T extends string>(kind: T, sourceId: string, mode: 'write' | 'read' = 'write') => {
    if (kind === 'paper') requirePdfDocument(sourceId, '摘要', mode)
    return sourceId
  }
  const handlers = {
    'document:list': () => documentRepository.list(),
    'document:get': (_e, id) => documentRepository.get(id),
    'document:update': (_e, id, patch) => documentRepository.update(id, patch),
    'document:selectAndImport': (_e, knowledgeBaseId) => documents.selectAndImport(knowledgeBaseId),
    'document:remove': (_e, id) => documents.remove(id),
    'document:sourceUrl': (_e, id) => documents.sourceUrl(id),
    'document:readPdfSource': (_e, id) => readPdfSource(id, '解析')?.bytes.toString('base64') ?? null,
    'document:resources': (_e, id) => documents.resources(id),
    'document:repair': (_e, id) => documents.repair(id),
    'document:openSource': (_e, id) => documents.openSource(id),
    'document:openExternalUrl': (_e, url) => documents.openExternalUrl(url),
    'documentSummary:parse': (_e, kind, sourceId) => summaryParser.parse(kind, summarySource(kind, sourceId)),
    'documentSummary:get': (_e, kind, sourceId, slot) => documentSummary.get(kind, summarySource(kind, sourceId, 'read'), slot),
    'documentSummary:save': (_e, record) => {
      summarySource(record?.kind, record?.sourceId)
      return documentSummary.save(record)
    },
    'documentSummary:saveAsset': (_e, kind, sourceId, data) => documentSummary.saveAsset(kind, summarySource(kind, sourceId), data),
    'documentSummary:readAsset': (_e, id) => documentSummary.readAsset(id),
    'webQa:listPages': () => webQa.listPages(),
    'webQa:archive': (_e, snapshot, openedAt) => webQa.archive(snapshot, openedAt),
    'webQa:getPreview': (_e, id) => webQa.getPreview(id),
    'webQa:findAppearance': (_e, pageId, contentHash) => webQa.findAppearance(pageId, contentHash),
    'webQa:getSnapshot': (_e, id) => webQa.getSnapshot(id),
    'webQa:listSessions': (_e, pageId) => webQa.listSessions(pageId),
    'webQa:getSession': (_e, id) => webQa.getSession(id),
    'webQa:createSession': (_e, input) => webQa.createSession(input),
    'webQa:appendTurn': (_e, input) => webQa.appendTurn(input),
    'webQa:ensureAssistantForLastUser': (_e, sessionId, assistantId, modelId) => webQa.ensureAssistantForLastUser(sessionId, assistantId, modelId),
    'webQa:removeSession': (_e, id) => { webQa.removeSession(id) },
    'webQa:removePage': (_e, id) => { webQa.removePage(id) },
    'webQa:list': () => webQa.list(),
    'webQa:get': (_e, id) => webQa.get(id),
    'webQa:create': (_e, input) => webQa.create(input),
    'webQa:addMessage': (_e, message) => { webQa.addMessage(message) },
    'webQa:updateMessage': (_e, id, patch) => { webQa.updateMessage(id, patch) },
    'webQa:remove': (_e, id) => { webQa.remove(id) },
    'docling:convert': (_e, id) => docling.convert(requirePdfDocument(id, '解析')),
    'docling:save': (_e, id, record) => docling.save(requirePdfDocument(id, '解析'), record),
    'docling:readAsset': (_e, id) => docling.readAsset(id),
    'docling:testConnection': (_e, credentials) => testDoclingConnection(parseDoclingCredentials(credentials)),
    'abstractCheckpoint:get': (_e, documentId, runKey, stage, position) => abstractCheckpoint.get(requirePdfDocument(documentId, '摘要', 'read'), runKey, stage, position),
    'abstractCheckpoint:save': (_e, documentId, runKey, stage, position, content) => abstractCheckpoint.save(requirePdfDocument(documentId, '摘要'), runKey, stage, position, content),
    'paperAbstract:get': (_e, documentId) => paperAbstract.get(requirePdfDocument(documentId, '摘要', 'read')),
    'paperAbstract:save': (_e, report) => {
      requirePdfDocument(report?.documentId, '摘要')
      return paperAbstract.save(report)
    },
    // knowledge bases
    'kb:list': () => kbApi.list(),
    'kb:create': (_e, kb) => kbApi.create(kb),
    'kb:remove': (_e, id) => kbApi.remove(id),
    // isolated HTML preview; only the registered application renderer may control it
    'preview:open': (e, url, bounds) => previewControllerForSender(e.sender).open(url, bounds),
    'preview:openAndCapture': (e, url, bounds) => previewControllerForSender(e.sender).openAndCapture(url, bounds),
    'preview:setBounds': (e, bounds) => previewControllerForSender(e.sender).setBounds(bounds),
    'preview:showCached': async (e, snapshotId, bounds) => {
      const controller = previewControllerForSender(e.sender)
      const archive = webQa.getArchive(snapshotId)
      if (!archive) {
        controller.close()
        return false
      }
      await controller.showCached(archive, bounds)
      return true
    },
    'preview:back': e => previewControllerForSender(e.sender).back(),
    'preview:forward': e => previewControllerForSender(e.sender).forward(),
    'preview:reload': e => previewControllerForSender(e.sender).reload(),
    'preview:close': e => previewControllerForSender(e.sender).close(),
    'preview:openExternal': (e, url) => previewControllerForSender(e.sender).openExternal(url),
    'preview:captureSnapshot': e => previewControllerForSender(e.sender).captureSnapshot(),
    'preview:summaryPdf': (e, snapshotId) => {
      previewControllerForSender(e.sender)
      if (typeof snapshotId !== 'string' || !snapshotId || snapshotId.length > 200) throw new Error('网页快照 ID 无效')
      const snapshot = webQa.getSnapshot(snapshotId)
      if (!snapshot) throw new Error('网页快照已不存在')
      return captureWebSummaryPdf(snapshot)
    },
    // chat
    'chat:listConversations': () => chatApi.listConversations(),
    'chat:createConversation': (_e, conv) => chatApi.createConversation(conv),
    'chat:updateConversation': (_e, id, patch) => chatApi.updateConversation(id, patch),
    'chat:removeConversation': (_e, id) => { chatApi.removeConversation(id) },
    'chat:addMessage': (_e, msg) => chatApi.addMessage(msg),
    'chat:updateMessage': (_e, id, patch) => chatApi.updateMessage(id, patch),
    // highlights
    'highlight:listByDocument': (_e, documentId) => highlightApi.listByDocument(documentId),
    'highlight:create': (_e, h) => highlightApi.create(h),
    'highlight:remove': (_e, id) => { highlightApi.remove(id) },
    'highlight:update': (_e, id, patch) => highlightApi.update(id, patch),
    // settings
    'settings:get': (_e, key) => settingsApi.get(key),
    'settings:set': (_e, key, value) => settingsApi.set(key, value),
    // data management
    'data:export': () => exportAll(),
    'data:export-file': async (_e, opts?: { includeApiKey?: boolean }) => {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: '导出备份',
        defaultPath: join(app.getPath('downloads'), backupFileName(new Date())),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (canceled || !filePath) return { canceled: true }
      writeFileSync(filePath, JSON.stringify(exportAll({ includeApiKey: !!opts?.includeApiKey }), null, 2))
      return { canceled: false, filePath }
    },
    'data:clear': async () => {
      clearAll()
      await clearPreviewData()
    },
    'data:import': (_e, data) => importAll(data),
    // PDF indexes; the type gate lives in the database API
    'index:list': () => indexApi.list(),
    'index:get': (_e, documentId) => indexApi.get(documentId),
    'index:set': (_e, documentId, indexJson, pagesJson) => indexApi.set(documentId, indexJson, pagesJson),
    // PDF semantic trees (lightweight semantic index)
    'tree:list': (_e, filter) => treeApi.list(filter),
    'tree:get': (_e, documentId) => treeApi.get(documentId),
    'tree:set': (_e, documentId, record) => treeApi.set(documentId, record),
    'tree:remove': (_e, documentId) => { treeApi.remove(documentId) },
  } satisfies IpcHandlers<Electron.IpcMainInvokeEvent>

  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const expected = !app.isPackaged && process.env.VITE_DEV_SERVER_URL
        ? process.env.VITE_DEV_SERVER_URL
        : pathToFileURL(join(app.getAppPath(), 'dist/index.html')).href
      if (!isTrustedApplicationFrame(event, BrowserWindow.getAllWindows().map(window => window.webContents), expected)) {
        throw new Error('拒绝来自非应用主页面的 IPC 调用')
      }
      // Do not let Electron serialize arbitrary native/SQL error messages.
      if (channel.startsWith('document:')) {
        try {
          return Promise.resolve((fn as (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown)(event, ...args))
            .catch(() => { throw new Error(safeDocumentError(null).message) })
        } catch { throw new Error(safeDocumentError(null).message) }
      }
      return (fn as (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown)(event, ...args)
    })
  }
}
