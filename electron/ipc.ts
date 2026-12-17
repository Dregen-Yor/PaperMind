import { inspectPdf } from './pdfInspect'
import { createJevClient } from './jev'
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron'
import { pathToFileURL } from 'node:url'
import { isTrustedApplicationFrame } from './ipcSecurity'
import { writeFileSync } from 'fs'
import { join } from 'path'
import {
  kbApi, chatApi, highlightApi, settingsApi, indexApi, readPdfSource, requirePdfDocument,
  getDoclingRepository, getPaperAbstractRepository, getWebQaRepository, getWebSummaryRepository,
  getDocumentStructureRepository, getDocumentSummaryRepository, getDocumentRepository, getDocumentFiles, getDocumentsRoot,
  exportAll, clearAll, dataCounts, importAll,
} from './db'
import { createDocumentImporter, safeDocumentError } from './documentImport'
import { backupFileName } from '../src/utils/exportSanitize'
import { clearPreviewData, previewControllerForSender } from './webPreview'
import type { IpcHandlers } from '../src/types/ipcContract'
import { isSameGeneratingSummary } from './db/webSummary'
import { webSummaryTaskRegistry } from './webSummaryTasks'

// Register all IPC handlers. Each channel maps to a db api call.
// Renderer invokes via window.db.* (see preload.ts).
export function registerIpc() {
  const clients = new WeakMap<Electron.WebContents, ReturnType<typeof createJevClient>>()
  function jevFor(sender: Electron.WebContents) {
    let client = clients.get(sender)
    if (!client) {
      const network = session.fromPartition('papermind-jev', { cache: false })
      client = createJevClient((url, options) => network.fetch(url, options), url => network.resolveProxy(url))
      clients.set(sender, client)
      sender.once('destroyed', client.dispose)
      sender.on('render-process-gone', client.dispose)
    }
    return client
  }
  let pendingFiles = 0
  let replacing = false
  async function withFileTask<T>(work: () => Promise<T>) {
    if (replacing) throw new Error('正在替换资料，请稍后重试')
    pendingFiles++
    try { return await work() } finally { pendingFiles-- }
  }
  function requireIdle() {
    if (pendingFiles || replacing || webSummaryTaskRegistry.size) throw new Error('有任务正在进行，请稍后重试')
  }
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
  const docling = getDoclingRepository()
  const paperAbstract = getPaperAbstractRepository()
  const webQa = getWebQaRepository()
  const webSummary = getWebSummaryRepository()
  const documentStructure = getDocumentStructureRepository()
  const documentSummary = getDocumentSummaryRepository()
  // The document summary namespace is PDF-only; live webpages use prepareSummary.
  const summarySource = <T extends string>(kind: T, sourceId: string, mode: 'write' | 'read' = 'write') => {
    if (kind !== 'paper') throw new Error('网页摘要使用独立的实时网页接口')
    requirePdfDocument(sourceId, '摘要', mode)
    return sourceId
  }
  async function inspectManagedPdf(id: string) {
    const source = readPdfSource(id, '解析')
    if (!source) throw new Error('无法读取 PDF')
    const info = await inspectPdf(source.bytes, source.document.sourceName)
    const current = documentRepository.get(id)
    if (info.error || !current || current.type !== 'pdf' || current.sourceHash !== source.document.sourceHash) {
      throw new Error('无法补全文档信息')
    }
    return { current, info }
  }
  const handlers = {
    'document:list': () => documentRepository.list(),
    'document:get': (_e, id) => documentRepository.get(id),
    'document:update': (_e, id, patch, expected) => {
      // Keep the check and write synchronous so a finishing inspection cannot interleave.
      if (expected) {
        const current = documentRepository.get(id)
        for (const key of ['title', 'creators', 'tags', 'year'] as const) {
          if (key in patch && (!current || JSON.stringify(current[key]) !== JSON.stringify(expected[key]))) {
            throw new Error('文档信息已变化')
          }
        }
      }
      return documentRepository.update(id, patch)
    },
    'document:selectAndImport': (_e, knowledgeBaseId) => withFileTask(() => documents.selectAndImport(knowledgeBaseId)),
    'document:remove': (_e, id) => documents.remove(id),
    'document:sourceUrl': (_e, id) => documents.sourceUrl(id),
    'document:readPdfSource': (_e, id) => readPdfSource(id, '解析')?.bytes.toString('base64') ?? null,
    'document:inspectMetadata': (_e, id) => withFileTask(async () => {
      const { info } = await inspectManagedPdf(id)
      return { title: info.title ?? '', creators: info.creators ?? [], year: info.year ?? 0, pageCount: info.pageCount ?? 0 }
    }),
    'document:fillPdfMetadata': (_e, id) => withFileTask(async () => {
      const { current, info } = await inspectManagedPdf(id)
      const patch: { title?: string; creators?: string[]; year?: number } = {}
      if (info.title && (!current.title.trim() || current.title === current.sourceName
        || current.title === current.sourceName.replace(/\.pdf$/i, ''))) patch.title = info.title
      if (info.creators?.length && !current.creators.length) patch.creators = info.creators
      if (info.year && !current.year) patch.year = info.year
      return Object.keys(patch).length ? documentRepository.update(id, patch) : null
    }),
    'document:resources': (_e, id) => documents.resources(id),
    'document:repair': (_e, id) => withFileTask(() => documents.repair(id)),
    'document:openSource': (_e, id) => documents.openSource(id),
    'document:openExternalUrl': (_e, url) => documents.openExternalUrl(url),
    'documentStructure:get': (_e, documentId) => documentStructure.get(requirePdfDocument(documentId, '解析', 'read')),
    'documentStructure:put': (_e, analysis) => {
      requirePdfDocument(analysis?.documentId, '解析')
      documentStructure.put(analysis)
    },
    'documentSummary:get': (_e, kind, sourceId, slot) => documentSummary.get(kind, summarySource(kind, sourceId, 'read'), slot),
    'documentSummary:save': (_e, record) => {
      summarySource(record?.kind, record?.sourceId)
      return documentSummary.save(record)
    },
    'documentSummary:saveAsset': (_e, kind, sourceId, data) => documentSummary.saveAsset(kind, summarySource(kind, sourceId), data),
    'documentSummary:readAsset': (_e, id, sourceId) => documentSummary.readAsset(id,
      sourceId === undefined ? undefined : requirePdfDocument(sourceId, '摘要', 'read')),
    'webQa:upsertPage': (_e, input) => webQa.upsertPage(input),
    'webQa:listPages': () => webQa.listPages(),
    'webQa:getPage': (_e, id) => webQa.getPage(id),
    'webQa:listSessions': (_e, pageId) => webQa.listSessions(pageId),
    'webQa:getSession': (_e, id) => webQa.getSession(id),
    'webQa:createSession': (_e, input) => webQa.createSession(input),
    'webQa:appendTurn': (_e, input) => webQa.appendTurn(input),
    'webQa:updateMessage': (_e, id, patch) => { webQa.updateMessage(id, patch) },
    'webQa:removeSession': (_e, id) => { webQa.removeSession(id) },
    'webQa:removePage': (_e, id) => {
      webSummaryTaskRegistry.cancelPage(id)
      webQa.removePage(id)
    },
    'webSummary:listByPage': (_e, pageId) => webSummary.listByPage(pageId),
    'webSummary:get': (_e, id) => webSummary.get(id),
    'webSummary:start': (_e, input, taskId) => {
      const task = webSummaryTaskRegistry.requireOwner(taskId, { ...input.source, id: input.id, pageId: input.pageId })
      const record = webSummary.start(input)
      task.onExpire = () => {
        if (isSameGeneratingSummary(webSummary.get(record.id), record)) {
          webSummary.fail(record.id, '摘要任务已过期，请重新生成。', Math.max(record.createdAt, Date.now()))
        }
      }
      return record
    },
    'webSummary:complete': async (_e, input) => {
      const record = webSummary.get(input.id)
      if (record?.status !== 'generating') throw new Error('网页摘要当前不能完成')
      webSummaryTaskRegistry.requireOwner(input.taskId, record)
      try {
        const selected = webSummaryTaskRegistry.consume(input.taskId, record, input.content)
        try { return await webSummary.complete(input, selected.assets) }
        finally { for (const asset of selected.assets) asset.bytes.fill(0) }
      } catch (error) {
        if (isSameGeneratingSummary(webSummary.get(input.id), record)) {
          webSummary.fail(input.id, error instanceof Error ? error.message : '网页摘要保存失败', Date.now())
        }
        throw error
      }
    },
    'webSummary:fail': (_e, id, error, updatedAt, taskId) => {
      const record = webSummary.get(id)
      if (record?.status !== 'generating') throw new Error('网页摘要任务已经结束')
      webSummaryTaskRegistry.requireOwner(taskId, record)
      const result = webSummary.fail(id, error, updatedAt)
      webSummaryTaskRegistry.cancel(taskId)
      return result
    },
    'webSummary:cancel': (_e, id, error, updatedAt) => {
      const preparing = webSummaryTaskRegistry.cancelSummary(id)
      if (preparing && !webSummary.get(id)) return null
      return webSummary.cancel(id, error, updatedAt)
    },
    'webSummary:remove': (_e, id) => {
      webSummaryTaskRegistry.cancelSummary(id)
      webSummary.remove(id)
    },
    'webSummary:readAsset': (_e, id, summaryId) => webSummary.readAsset(id, summaryId),
    'docling:readAsset': (_e, id) => docling.readAsset(id),
    'paperAbstract:get': (_e, documentId) => paperAbstract.get(requirePdfDocument(documentId, '摘要', 'read')),
    'paperAbstract:save': (_e, report, native) => {
      requirePdfDocument(report?.documentId, '摘要')
      return native === undefined ? paperAbstract.save(report) : documentSummary.publish(report, native)
    },
    // knowledge bases
    'kb:rename': (_e, id, name) => kbApi.rename(id, name),
    'kb:list': () => kbApi.list(),
    'kb:create': (_e, kb) => kbApi.create(kb),
    'kb:remove': (_e, id) => kbApi.remove(id),
    // isolated HTML preview; only the registered application renderer may control it
    'preview:open': (e, url, bounds) => previewControllerForSender(e.sender).open(url, bounds),
    'preview:setBounds': (e, bounds) => previewControllerForSender(e.sender).setBounds(bounds),
    'preview:back': e => previewControllerForSender(e.sender).back(),
    'preview:forward': e => previewControllerForSender(e.sender).forward(),
    'preview:reload': async e => { await previewControllerForSender(e.sender).reload() },
    'preview:close': e => previewControllerForSender(e.sender).close(),
    'preview:openExternal': (e, url) => previewControllerForSender(e.sender).openExternal(url),
    'preview:readCurrentSource': (e, request) => previewControllerForSender(e.sender).readCurrentSource(request),
    'preview:locateCitation': (e, request) => previewControllerForSender(e.sender).locateCitation(request),
    'preview:prepareSummary': (e, request) => previewControllerForSender(e.sender).prepareSummary(request),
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
    'jev:request': (event, id, config, body) => jevFor(event.sender).request(id, config, body),
    'jev:cancel': (event, id) => clients.get(event.sender)?.cancel(id),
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
    'data:counts': () => dataCounts(),
    'data:clear': async () => {
      requireIdle()
      replacing = true
      try {
        const compacted = clearAll()
        webSummaryTaskRegistry.clear()
        const previewCleared = await clearPreviewData().then(() => true, () => false)
        return { compacted, previewCleared }
      } finally { replacing = false }
    },
    'data:import': (_e, data) => {
      requireIdle()
      importAll(data)
      webSummaryTaskRegistry.clear()
    },
    // PDF indexes; the type gate lives in the database API
    'index:list': () => indexApi.list(),
    'index:get': (_e, documentId) => indexApi.get(documentId),
    'index:set': (_e, documentId, indexJson, pagesJson) => indexApi.set(documentId, indexJson, pagesJson),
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
  return (paths: string[], kb: string) => withFileTask(() => documents.importSelected(paths, kb))
}
