// @vitest-environment node
import { invalidChoiceFields, mixedQuestions, mockJevChoice } from './fixtures/sag2Decision'
import { pdfFixture } from './pdfFixture'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import { createHash } from 'crypto'
import { MULTIMODAL_PDF_PARSER_KEY } from '../utils/pdfSummaryCatalog'

const appPath = vi.hoisted(() => ({
  jevFetch: vi.fn<typeof fetch>(),
  userData: '',
  selected: [] as string[],
  openPath: vi.fn(async (_path: string) => ''),
  openExternal: vi.fn(async (_url: string) => {}),
  frame: { url: 'file:///app/dist/index.html#/reader/a' },
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  browserData: new Map<string, { cache: string[]; storage: string[]; codeCache: string[] }>(),
}))
vi.mock('electron', () => ({
  app: { getPath: () => appPath.userData, getAppPath: () => '/app', isPackaged: true },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: appPath.selected }) },
  shell: { openPath: appPath.openPath, openExternal: appPath.openExternal },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => appPath.handlers.set(channel, handler) },
  BrowserWindow: { getAllWindows: () => [{ webContents: trustedSender }] },
  session: {
    fromPartition: (partition: string) => ({
      fetch: appPath.jevFetch,
      resolveProxy: async () => 'PROXY proxy.example:3128',
      clearCache: async () => { appPath.browserData.get(partition)!.cache = [] },
      clearStorageData: async () => { appPath.browserData.get(partition)!.storage = [] },
      clearCodeCaches: async () => { appPath.browserData.get(partition)!.codeCache = [] },
    }),
  },
}))

import { clearAll, exportAll, getWebQaRepository, getWebSummaryRepository, getDocumentSummaryRepository, getDocumentRepository, importAll, initDb } from '../../electron/db'
import { imageIdentity } from '../../electron/db/docling'
import { pdfLibrary } from './fixtures/pdfLibrary'
import { webSummaryTaskRegistry, webSummaryAssetId } from '../../electron/webSummaryTasks'
import { registerIpc } from '../../electron/ipc'

const trustedSender = { mainFrame: appPath.frame, once: vi.fn(), on: vi.fn() }
const trustedEvent = { sender: trustedSender, senderFrame: appPath.frame }

const taskRoot = mkdtempSync(join(tmpdir(), 'papermind-ipc-contract-'))
appPath.userData = join(taskRoot, 'user-data')
mkdirSync(appPath.userData, { recursive: true })
afterAll(() => rmSync(taskRoot, { recursive: true, force: true }))

function backup(paperId: string) {
  return {
    version: 1,
    knowledgeBases: [{ id: 'default', name: '默认知识库', description: '', color: '#409EFF', created_at: 1 }],
    papers: [{
      id: paperId, knowledgeBaseId: 'default', title: 'A paper', authors: [], abstract: '',
      year: 2026, tags: [], status: 'unread', fileName: 'paper.pdf', addedAt: 1,
      fileData: Buffer.from('%PDF-1.7\nscenario').toString('base64'),
    }],
    conversations: [{
      id: 'conversation-1', title: 'Scenario', paperIds: [paperId], createdAt: 2,
      messages: [{
        id: 'message-1', role: 'assistant', content: '已经生成的前半段。', sources: [], timestamp: 3,
        runId: 'run-1', runStatus: 'cancelled',
      }],
    }],
    highlights: [], paperIndexes: [], paperTrees: [], docling: null, paperAbstracts: [], settings: [],
  }
}

describe('same backup import task before and after IPC boundary changes', () => {
  it('registers only live webpage channels and rejects unknown windows and remote subframes first', async () => {
    initDb()
    registerIpc()
    const channels = new Set(appPath.handlers.keys())
    for (const channel of [
      'preview:readCurrentSource', 'preview:locateCitation', 'preview:prepareSummary',
      'webQa:upsertPage', 'webQa:listPages', 'webQa:getPage', 'webQa:listSessions',
      'webQa:getSession', 'webQa:createSession', 'webQa:appendTurn', 'webQa:updateMessage',
      'webQa:removeSession', 'webQa:removePage',
      'webSummary:listByPage', 'webSummary:get', 'webSummary:start', 'webSummary:complete',
      'webSummary:fail', 'webSummary:cancel', 'webSummary:remove', 'webSummary:readAsset',
    ]) expect(channels.has(channel), channel).toBe(true)
    for (const channel of [
      'preview:openAndCapture', 'preview:showCached', 'preview:captureSnapshot', 'preview:summaryPdf',
      'webQa:archive', 'webQa:getPreview', 'webQa:findAppearance', 'webQa:getSnapshot',
    ]) expect(channels.has(channel), channel).toBe(false)

    const unknown = { sender: {}, senderFrame: { url: 'https://evil.test' } }
    const subframe = { sender: trustedSender, senderFrame: { url: 'https://evil.test/frame' } }
    for (const channel of ['data:counts', 'data:clear', 'preview:readCurrentSource', 'preview:locateCitation', 'preview:prepareSummary', 'webQa:listPages', 'webSummary:listByPage']) {
      const handler = appPath.handlers.get(channel)!
      expect(() => handler(unknown, { pageId: 'page-1', entryUrl: 'https://example.org' }), channel).toThrow('拒绝')
      expect(() => handler(subframe, { pageId: 'page-1', entryUrl: 'https://example.org' }), channel).toThrow('拒绝')
    }
  })

  it('records the result of a valid import and a malformed follow-up import', () => {
    initDb()
    importAll(backup('paper-1'))
    const first = exportAll()
    const importedMessage = first.conversations[0]?.messages[0]
    expect(first.knowledgeBases[0].createdAt).toBe(1)

    let malformedRejected = false
    try { importAll(backup('../escape')) }
    catch { malformedRejected = true }
    const second = exportAll()
    const result = {
      runIdPreserved: importedMessage?.runId === 'run-1',
      runStatusPreserved: importedMessage?.runStatus === 'cancelled',
      malformedRejected,
      outsideWrite: existsSync(join(appPath.userData, 'escape.pdf')),
      previousPaperRetained: second.documents.some((paper: { id: string }) => paper.id === 'paper-1'),
    }
    console.log(`IPC_CONTRACT_RESULT=${JSON.stringify(result)}`)
    expect(result).toEqual({
      runIdPreserved: true,
      runStatusPreserved: true,
      malformedRejected: true,
      outsideWrite: false,
      previousPaperRetained: true,
    })
  })

  it('round-trips live web QA through the global backup and rejects broken page references before clearing data', () => {
    const page = getWebQaRepository().upsertPage({
      entryUrl: 'https://example.org/article', lastFinalUrl: 'https://example.org/article',
      title: '文章', openedAt: 9,
    })
    getWebQaRepository().createSession({
      sessionId: 'web-s1', pageId: page.id, questionId: 'web-q1', assistantId: 'web-a1',
      question: '文章结论？', modelId: 'model', createdAt: 10,
      source: { sourceUrl: 'https://example.org/article', sourceTitle: '文章',
        sourceHash: createHash('sha256').update('动态正文').digest('hex'), sourceReadAt: 9 },
    })
    getWebQaRepository().updateMessage('web-a1', { content: '结论', status: 'completed' })
    const saved = exportAll()
    expect(saved.liveWeb.pages).toEqual(getWebQaRepository().exportBackup().pages)
    expect(saved.liveWeb.pages).toHaveLength(1)
    expect(saved.liveWeb.sessions[0].pageId).toBe(saved.liveWeb.pages[0].id)
    clearAll()
    expect(getWebQaRepository().listPages()).toHaveLength(0)
    importAll(saved)
    expect(getWebQaRepository().getSession('web-s1')?.messages[0].content).toBe('文章结论？')

    const invalidPage = structuredClone(saved)
    invalidPage.liveWeb.sessions[0].pageId = 'missing'
    expect(() => importAll(invalidPage)).toThrow('pageId')
    expect(getWebQaRepository().getSession('web-s1')?.messages[0].content).toBe('文章结论？')

    const invalid = structuredClone(saved)
    invalid.liveWeb.messages[0].sessionId = 'missing'
    expect(() => importAll(invalid)).toThrow('sessionId')
    expect(getWebQaRepository().getSession('web-s1')?.messages[0].content).toBe('文章结论？')
  })

  it('keeps files untouched when a nested Docling record makes import fail', () => {
    const bad = { ...backup('docling-paper'), docling: {
      assets: [{ paper_id: 'docling-paper', id: 'wrong', data: 'data:image/png;base64,AAAA' }],
    } }
    expect(() => importAll(bad)).toThrow()
    expect(existsSync(join(appPath.userData, 'papers', 'docling-paper.pdf'))).toBe(false)
    expect(exportAll().documents.some((paper: { id: string }) => paper.id === 'paper-1')).toBe(true)
  })

  it('rejects an incomplete document record before writing its source', () => {
    expect(() => pdfLibrary.create({
      id: 'incomplete-paper', knowledgeBaseId: 'default', fileName: 'paper.pdf',
      fileData: Buffer.from('%PDF-1.7').toString('base64'), addedAt: 1,
    } as never)).toThrow()
    expect(existsSync(join(appPath.userData, 'documents', 'incomplete-paper'))).toBe(false)
    expect(pdfLibrary.get('incomplete-paper')).toBeNull()
  })

  it('rejects a bad chat run state at the IPC handler before writing a message', () => {
    registerIpc()
    const add = appPath.handlers.get('chat:addMessage')!
    expect(() => add(trustedEvent, {
      id: 'invalid-message', conversationId: 'conversation-1', role: 'assistant',
      content: 'partial', sources: [], timestamp: 4, runId: 'run-2', runStatus: 'unknown-state',
    })).toThrow()
    expect(exportAll().conversations[0].messages.some(message => message.id === 'invalid-message')).toBe(false)
  })

  it('rejects a bad chat run state when updating an existing message', () => {
    const update = appPath.handlers.get('chat:updateMessage')!
    expect(() => update(trustedEvent, 'message-1', { runStatus: 'unknown-state' })).toThrow()
    expect(exportAll().conversations[0].messages[0].runStatus).toBe('cancelled')
  })

  it('registers only summary storage and historical asset reads across the legacy namespaces', () => {
    initDb()
    registerIpc()
    const channels = [...appPath.handlers.keys()].filter(channel =>
      /^(tree|abstractCheckpoint|docling|paperAbstract|documentSummary):/.test(channel),
    )
    expect(channels.sort()).toEqual([
      'docling:readAsset',
      'documentSummary:get', 'documentSummary:readAsset', 'documentSummary:save', 'documentSummary:saveAsset',
      'paperAbstract:get', 'paperAbstract:save',
    ])
  })

  it('limits JEV to validated System One POSTs, returns only scores and supports cancellation', async () => {
    const request = appPath.handlers.get('jev:request')!
    const cancel = appPath.handlers.get('jev:cancel')!
    const config = { mode: 'jev', baseUrl: 'https://example.org/v1', model: 'm', apiKey: 'test' }
    const body = JSON.stringify({
      model: 'm', state: { p_0: 'sample' },
      questions: { probe: { type: 'noul', instructions: 'test', criteria: { true: 'yes', false: 'no' } } },
    })
    for (const baseUrl of ['file:///tmp', 'http://example.org', 'https://example.org/?token=test']) {
      await expect(request(trustedEvent, 'id', { ...config, baseUrl }, body)).resolves.toHaveProperty('error')
    }
    for (const malformed of ['not json', '{}', body.repeat(500)]) {
      await expect(request(trustedEvent, 'id', config, malformed)).resolves.toHaveProperty('error')
    }
    expect(appPath.jevFetch).not.toHaveBeenCalled()
    appPath.jevFetch.mockResolvedValueOnce(Response.json({ answers: { probe: { type: 'noul', noul: 1 } }, extra: 'private' }))
    await expect(request(trustedEvent, 'ok', config, body)).resolves.toEqual({ scores: [['probe', 1]], proxyPolicy: 'proxy' })
    expect(appPath.jevFetch).toHaveBeenCalledWith('https://example.org/v1/systemone', expect.objectContaining({
      method: 'POST', redirect: 'error', credentials: 'omit', headers: expect.objectContaining({ Authorization: 'Bearer test' }),
    }))
    appPath.jevFetch.mockImplementationOnce(() => new Promise(() => {}))
    const running = request(trustedEvent, 'active', config, body)
    await expect(request(trustedEvent, 'active', config, body)).resolves.toHaveProperty('error')
    await cancel(trustedEvent, 'active')
    await expect(running).resolves.toMatchObject({ error: 'JEV 请求已取消。' })
    expect(appPath.jevFetch.mock.calls[1][1]?.signal?.aborted).toBe(true)
  })

  it('returns reconstructed mixed JEV answers across IPC with optional confidence', async () => {
    const request = appPath.handlers.get('jev:request')!
    const config = { mode: 'jev', baseUrl: 'http://localhost:11434', model: 'm', apiKey: '' }
    const body = JSON.stringify({ model: 'm', state: {}, questions: mixedQuestions })
    for (const confidence of [undefined, 0, 1]) {
      const choice = mockJevChoice('no', mixedQuestions.audit.criteria, confidence)
      appPath.jevFetch.mockResolvedValueOnce(Response.json({
        answers: { audit: { ...choice, extra: 'private' }, p_0: { type: 'noul', noul: 0.25 } },
      }))
      await expect(request(trustedEvent, 'mixed', config, body)).resolves.toStrictEqual({
        scores: [['p_0', 0.25]],
        choices: [['audit', {
          choice: 'no', probabilities: { yes: 0, no: 1 },
          ...(confidence === undefined ? {} : { confidence }),
        }]],
      })
    }
  })

  it('rejects malformed or oversized mixed answers atomically without exposing upstream text', async () => {
    const request = appPath.handlers.get('jev:request')!
    const config = { mode: 'jev', baseUrl: 'http://localhost:11434', model: 'm', apiKey: '' }
    const send = (query = 'query') => request(trustedEvent, 'audit', config, JSON.stringify({
      model: 'm', state: { query }, questions: mixedQuestions,
    }))
    const valid = mockJevChoice('yes', mixedQuestions.audit.criteria)
    for (const fields of invalidChoiceFields) {
      appPath.jevFetch.mockResolvedValueOnce(Response.json({
        answers: { p_0: { type: 'noul', noul: 1 }, audit: { ...valid, ...fields, message: 'private paper' } },
      }))
      await expect(send()).resolves.toEqual({ error: 'JEV 响应协议错误。' })
    }
    const calls = appPath.jevFetch.mock.calls.length
    await expect(send('汉'.repeat(16 * 1024))).resolves.toEqual({ error: 'JEV 请求体超过 48 KiB。' })
    expect(appPath.jevFetch).toHaveBeenCalledTimes(calls)
    appPath.jevFetch.mockResolvedValueOnce(Response.json({ padding: 'x'.repeat(64 * 1024) }))
    await expect(send()).resolves.toEqual({ error: 'JEV 响应体超过 64 KiB。' })
  })

  it('rejects every registered privileged channel before dispatch for unknown windows or child frames', () => {
    for (const handler of appPath.handlers.values()) {
      expect(() => handler({ sender: { mainFrame: appPath.frame }, senderFrame: appPath.frame })).toThrow('IPC')
      expect(() => handler({ sender: trustedSender, senderFrame: { ...appPath.frame } })).toThrow('IPC')
    }
  })

  it('accepts empty display labels from an older version-1 backup', () => {
    const legacy = backup('paper-empty-label')
    legacy.knowledgeBases[0].name = ''
    legacy.conversations[0].title = ''
    expect(() => importAll(legacy)).not.toThrow()
    expect(exportAll().knowledgeBases[0].name).toBe('')
  })

  it('does not interpret source display names as filesystem paths when deleting', () => {
    const protectedFile = join(appPath.userData, 'protected.pdf')
    writeFileSync(protectedFile, 'keep me')
    const direct = new Database(join(appPath.userData, 'papermind.db'))
    try {
      direct.prepare('UPDATE documents SET source_name = ? WHERE id = ?').run(protectedFile, 'paper-empty-label')
    } finally { direct.close() }
    pdfLibrary.remove('paper-empty-label')
    expect(existsSync(protectedFile)).toBe(true)
  })

  it('rejects a symlinked PDF destination before touching its target', () => {
    const protectedFile = join(appPath.userData, 'protected.pdf')
    mkdirSync(join(appPath.userData, 'documents', 'symlink-paper'))
    const link = join(appPath.userData, 'documents', 'symlink-paper', 'source.pdf')
    symlinkSync(protectedFile, link)
    expect(() => importAll(backup('symlink-paper'))).toThrow()
    expect(readFileSync(protectedFile, 'utf8')).toBe('keep me')
    rmSync(join(appPath.userData, 'documents', 'symlink-paper'), { recursive: true })
  })

  it('rejects a blocked PDF destination before replacing database rows', () => {
    const before = exportAll().documents.map((paper: { id: string }) => paper.id)
    mkdirSync(join(appPath.userData, 'documents', 'blocked-paper', 'source.pdf'), { recursive: true })
    expect(() => importAll(backup('blocked-paper'))).toThrow()
    const direct = new Database(join(appPath.userData, 'papermind.db'))
    try {
      expect((direct.prepare('SELECT id FROM documents ORDER BY id').all() as Array<{ id: string }>).map(row => row.id)).toEqual(before)
    } finally { direct.close() }
  })

  it('clears persistent webpage resources and site storage with application data without touching other sessions', async () => {
    appPath.browserData.set('persist:papermind-preview', { cache: ['article.css'], storage: ['site-cookie'], codeCache: ['article.js'] })
    appPath.browserData.set('unrelated', { cache: ['keep.css'], storage: ['keep-cookie'], codeCache: ['keep.js'] })
    const counts = appPath.handlers.get('data:counts')!
    expect(counts(trustedEvent)).toMatchObject({ knowledgeBases: expect.any(Number), documents: expect.any(Number) })
    expect(await appPath.handlers.get('data:clear')!(trustedEvent)).toEqual({ compacted: true, previewCleared: true })
    expect(counts(trustedEvent)).toEqual({ knowledgeBases: 1, documents: 0, conversations: 0, highlights: 0, webPages: 0, summaries: 0 })
    const check = new Database(join(appPath.userData, 'papermind.db'), { readonly: true })
    try { expect(check.pragma('freelist_count', { simple: true })).toBe(0) } finally { check.close() }
    expect(appPath.browserData.get('persist:papermind-preview')).toEqual({ cache: [], storage: [], codeCache: [] })
    expect(appPath.browserData.get('unrelated')).toEqual({ cache: ['keep.css'], storage: ['keep-cookie'], codeCache: ['keep.js'] })
    expect(getWebQaRepository().listPages()).toEqual([])
  })

  it('roundtrips native summary assets and rejects an orphan backup before replacing existing data', () => {
    importAll(backup('native-paper'))
    const repo = getDocumentSummaryRepository()
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII='
    const image = repo.saveAsset('paper', 'native-paper', png)
    repo.save({ kind: 'paper', sourceId: 'native-paper', slot: 'report', sourceHash: 'native-v1',
      payload: JSON.stringify({ content: `![Original](asset:${image})` }) })
    const saved = exportAll()
    const bad = structuredClone(saved)
    bad.documentSummary.records[0].sourceId = 'missing-paper'
    expect(() => importAll(bad)).toThrow('摘要备份来源不存在')
    expect(repo.readAsset(image)).toBe(png)
    clearAll()
    expect(repo.readAsset(image)).toBeNull()
    importAll(saved)
    expect(repo.readAsset(image)).toBe(png)
    expect(repo.get('paper', 'native-paper', 'report')?.payload).toContain(image)
  })

  it('preserves legacy trees and reads historical Docling images across v1, v2 and v3 restores', () => {
    initDb()
    registerIpc()
    const id = 'legacy-paper'
    const data = 'data:image/png;base64,aGVsbG8='
    const assetId = imageIdentity(id, data)
    const tree = { tree_json: '{"title":"Legacy"}', blocks_json: '[]', build_config_hash: 'legacy' }
    importAll({
      ...backup(id),
      paperTrees: [{ paper_id: id, ...tree }],
      docling: { assets: [{ paper_id: id, id: assetId, data }] },
    })
    const saved = exportAll()
    expect(saved.version).toBe(3)
    const { liveWeb: _liveWeb, ...local } = saved
    for (const restored of [{ ...local, version: 2 }, saved]) {
      clearAll()
      importAll(restored)
      expect(exportAll().documentTrees).toMatchObject([{ document_id: id, ...tree }])
      expect(appPath.handlers.get('documentSummary:readAsset')!(trustedEvent, assetId)).toBeNull()
      expect(appPath.handlers.get('docling:readAsset')!(trustedEvent, assetId)).toBe(data)
    }
  })
})


describe('native document IPC boundary', () => {
  it('returns safe owned Markdown resource descriptors, rejects invalid IPC inputs and round-trips resources through backup v2', async () => {
    initDb()
    registerIpc()
    const selected = join(taskRoot, 'native.md')
    const png = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')
    writeFileSync(join(taskRoot, 'image.png'), png)
    writeFileSync(selected, '![image](image.png) ![remote](https://example.org/image.png) ![missing](secret-missing.png)')
    appPath.selected = [selected]
    const invoke = (channel: string, ...args: unknown[]) => appPath.handlers.get(channel)!(trustedEvent, ...args)
    const [result] = await invoke('document:selectAndImport', 'default') as import('../types/document').DocumentImportResult[]
    if (!result.success) throw new Error('Import failed')
    const resources = await invoke('document:resources', result.document.id) as import('../types/document').DocumentResourceDescriptor[]
    expect(resources).toHaveLength(1)
    expect(resources[0].logicalPath).toBe('image.png')
    expect(Object.keys(resources[0]).sort()).toEqual(['byteLength', 'contentHash', 'id', 'logicalPath', 'mime', 'url'])
    expect(JSON.stringify({ result, resources })).not.toContain(taskRoot)
    expect(JSON.stringify({ result, resources })).not.toMatch(/secret-missing|ENOENT|fileData|filePath/)
    for (const id of ['../secret', '/secret', { path: '/secret' }, null]) {
      await expect(Promise.resolve().then(() => invoke('document:resources', id))).rejects.toThrow('无法访问文档')
    }
    expect(() => appPath.handlers.get('document:resources')!({ sender: {}, senderFrame: { url: 'https://evil.test' } }, result.document.id)).toThrow('拒绝')
    const saved = exportAll()
    expect(saved.resources.filter(row => row.documentId === result.document.id)).toHaveLength(1)
    clearAll()
    importAll(saved)
    expect(await invoke('document:resources', result.document.id)).toEqual(resources)
    expect(readFileSync(join(appPath.userData, 'documents', result.document.id, 'resources', `${resources[0].id}.png`))).toEqual(png)
  })
  it('imports through a native picker, returns path-free DTOs and separates opening capabilities', async () => {
    initDb()
    registerIpc()
    const selected = join(taskRoot, 'native.pdf')
    writeFileSync(selected, pdfFixture('native', 1, '/Title (Original) /Author (Author) /CreationDate (D:20210101)'))
    appPath.selected = [selected]
    const invoke = (channel: string, ...args: unknown[]) => appPath.handlers.get(channel)!(trustedEvent, ...args)
    const results = await invoke('document:selectAndImport', 'default') as import('../types/document').DocumentImportResult[]
    expect(results).toHaveLength(1)
    expect(results[0].success).toBe(true)
    if (!results[0].success) throw new Error('Expected successful import')
    const document = results[0].document
    expect(document.type).toBe('pdf')
    expect(JSON.stringify(results)).not.toMatch(/fileData|filePath|file:\/\//)
    expect(JSON.stringify(results)).not.toContain(taskRoot)
    expect(await invoke('document:get', document.id)).toEqual(document)
    expect(await invoke('document:list')).toContainEqual(document)
    expect(await invoke('document:update', document.id, { title: 'Updated', status: 'done' })).toMatchObject({ title: 'Updated', status: 'done', sourceHash: document.sourceHash })
    for (const patch of [{ sourceHash: 'b'.repeat(64) }, { status: 'invalid' }, { knowledgeBaseId: 'missing' }]) {
      await expect(Promise.resolve().then(() => invoke('document:update', document.id, patch))).rejects.toThrow('无法访问文档')
    }
    expect(await invoke('document:get', document.id)).toMatchObject({ title: 'Updated', status: 'done', sourceHash: document.sourceHash })
    expect(await invoke('document:sourceUrl', document.id)).toBe(`papermind-document://${document.id}/source`)
    await invoke('document:update', document.id, { creators: [], year: 0 })
    expect(await invoke('document:inspectMetadata', document.id)).toEqual({ title: 'Original', creators: ['Author'], year: 2021, pageCount: 1 })
    expect(await invoke('document:get', document.id)).toMatchObject({ title: 'Updated', creators: [], year: 0 })
    expect(await invoke('document:fillPdfMetadata', document.id)).toMatchObject({ title: 'Updated', creators: ['Author'], year: 2021 })
    await invoke('document:update', document.id, { title: 'native', creators: ['Manual'], year: 1999 })
    expect(await invoke('document:fillPdfMetadata', document.id)).toMatchObject({ title: 'Original', creators: ['Manual'], year: 1999 })
    await expect(Promise.resolve().then(() => invoke('document:update', document.id,
      { title: 'Stale' }, { title: 'native' }))).rejects.toThrow()
    expect(await invoke('document:get', document.id)).toMatchObject({ title: 'Original' })
    await invoke('document:openSource', document.id)
    expect(appPath.openPath).toHaveBeenCalledWith(expect.stringMatching(/source\.pdf$/))
    await invoke('document:openExternalUrl', 'https://EXAMPLE.org:443/a')
    expect(appPath.openExternal).toHaveBeenCalledWith('https://example.org/a')
    for (const [channel, argument] of [
      ['document:get', { path: '/secret/token' }],
      ['document:sourceUrl', '../secret/token'],
      ['document:openSource', selected],
      ['document:openExternalUrl', 'https://user:secret@example.org'],
      ['document:openExternalUrl', selected],
    ]) {
      await expect(Promise.resolve().then(() => invoke(channel as string, argument))).rejects.toThrow('无法访问文档')
    }
    expect(() => appPath.handlers.get('document:list')!({ sender: {}, senderFrame: { url: 'https://evil.test' } })).toThrow('拒绝')
    await invoke('document:remove', document.id)
    expect(await invoke('document:get', document.id)).toBeNull()
    expect(existsSync(join(appPath.userData, 'documents', document.id))).toBe(false)
  })
})

describe('PDF-only intelligence boundary', () => {
  const invoke = (channel: string, ...args: unknown[]) => Promise.resolve().then(() => appPath.handlers.get(channel)!(trustedEvent, ...args))
  it('renames a knowledge base without changing its ID and rejects invalid or duplicate names', async () => {
    initDb()
    registerIpc()
    clearAll()
    const kb = { id: 'rename', name: 'A', color: '', description: '', createdAt: 1 }
    await invoke('kb:create', kb)
    await expect(invoke('kb:rename', kb.id, '  Docs  ')).resolves.toEqual({ ...kb, name: 'Docs' })
    await expect(invoke('kb:rename', 'default', 'ＤＯＣＳ')).rejects.toThrow('同名')
    await expect(invoke('kb:rename', kb.id, '  ')).rejects.toThrow('名称')
    await expect(invoke('kb:rename', 'missing', 'B')).rejects.toThrow('不存在')
  })

  function seed(type: 'pdf' | 'docx' | 'markdown', id = `gate-${type}`) {
    getDocumentRepository().create({ id, knowledgeBaseId: 'default', type, title: id, creators: [], description: '', year: 0, tags: [],
      status: 'unread', sourceName: `${id}.${type}`, sourceHash: 'a'.repeat(64), sourceSize: 1, addedAt: 1, updatedAt: 1 })
    return id
  }
  const highlight = (documentId: string, id = `highlight-${documentId}`) => ({ id, documentId, text: 'Quote', pageNum: 1, color: '#c9a84c', note: '', startOffset: 0, endOffset: 5, createdAt: 1 })

  it.each(['docx', 'markdown'] as const)('rejects %s IDs at every PDF intelligence boundary', async type => {
    initDb()
    registerIpc()
    clearAll()
    const id = seed(type)
    for (const [channel, ...args] of [
      ['index:get', id], ['index:set', id, '{}', '[]'],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持索引')
    for (const [channel, ...args] of [
      ['documentSummary:get', 'paper', id, 'report'],
      ['documentSummary:save', { kind: 'paper', sourceId: id, slot: 'report', payload: '{}', sourceHash: 'h', parserKey: 'k' }],
      ['documentSummary:saveAsset', 'paper', id, 'AAAA'],
      ['documentSummary:readAsset', 'a'.repeat(64), id],
      ['paperAbstract:get', id], ['paperAbstract:save', { documentId: id, content: 'text', sources: [], truncated: false }],
      ['paperAbstract:save', { documentId: id, content: 'text', sources: [], truncated: false }, { sourceHash: 'h', payload: '{}' }],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持摘要')
    for (const [channel, ...args] of [
      ['highlight:listByDocument', id], ['highlight:create', highlight(id)],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持高亮')
    for (const [channel, ...args] of [
      ['document:readPdfSource', id], ['document:fillPdfMetadata', id], ['document:inspectMetadata', id],
      ['documentStructure:get', id], ['documentStructure:put', { documentId: id }],
      ['chat:createConversation', { id: `chat-${type}`, title: 'Chat', documentIds: [id], createdAt: 1 }],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow()
    const direct = new Database(join(appPath.userData, 'papermind.db'), { readonly: true })
    try {
      for (const table of ['document_structures', 'document_indexes', 'document_trees', 'highlights', 'document_abstracts', 'abstract_checkpoints', 'document_summary_records', 'document_parses', 'conversations']) {
        expect(direct.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
      }
    } finally { direct.close() }
  })

  it('publishes the two PDF reports together and binds asset reads to the requested PDF', async () => {
    initDb()
    registerIpc()
    clearAll()
    const documentId = seed('pdf')
    const other = seed('pdf', 'second-paper')
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII='
    const assetId = await invoke('documentSummary:saveAsset', 'paper', documentId, png)
    expect(await invoke('documentSummary:readAsset', assetId, documentId)).toBe(png)
    expect(await invoke('documentSummary:readAsset', assetId, other)).toBeNull()
    expect(await invoke('documentSummary:readAsset', assetId)).toBe(png)
    const sourceHash = 'b'.repeat(64)
    const content = `![图 1](asset:${assetId})`
    const report = { documentId, content, sources: [], truncated: true }
    const pageId = await invoke('documentSummary:saveAsset', 'paper', documentId, 'data:image/jpeg;base64,/9j/')
    const parserKey = MULTIMODAL_PDF_PARSER_KEY
    const objects = [{ id: 'F1', kind: 'figure', page: 0, availability: 'inline', reasons: [],
      box: { x: 0.1, y: 0.1, width: 0.5, height: 0.4 } }]
    const catalogHash = createHash('sha256').update(JSON.stringify([sourceHash, parserKey, objects])).digest('hex')
    const native = { sourceHash, payload: JSON.stringify({
      content, truncated: true, sourceHash, catalogHash, parserKey, objectAssets: [{ id: 'F1', assetId }],
    }) }
    await invoke('documentSummary:save', { kind: 'paper', sourceId: documentId, slot: 'materials', sourceHash,
      payload: JSON.stringify({ parserKey, objects, pages: [{ page: 0, text: '', assetId: pageId }], warnings: [] }) })
    expect(await invoke('paperAbstract:save', report, native)).toMatchObject(report)
    expect(await invoke('documentSummary:get', 'paper', documentId, 'report')).toMatchObject(native)
    await expect(invoke('paperAbstract:save', { ...report, content: 'inconsistent' }, native)).rejects.toThrow('不一致')
    expect(await invoke('paperAbstract:get', documentId)).toMatchObject(report)
    expect(await invoke('paperAbstract:save', { ...report, documentId: other, content: 'legacy' })).toMatchObject({ content: 'legacy' })
  })

  it('keeps PDF intelligence working and refuses to move a conversation or highlight onto a non-PDF document', async () => {
    initDb()
    registerIpc()
    clearAll()
    const pdf = seed('pdf')
    const word = seed('docx')
    await invoke('index:set', pdf, '{"a":1}', '["page"]')
    expect(await invoke('index:get', pdf)).toEqual({ indexJson: '{"a":1}', pagesJson: '["page"]' })
    expect(await invoke('index:list')).toEqual([pdf])
    await invoke('highlight:create', highlight(pdf, 'mark'))
    expect(await invoke('highlight:listByDocument', pdf)).toMatchObject([{ id: 'mark', documentId: pdf }])
    await invoke('highlight:update', 'mark', { note: 'Note' })
    await invoke('chat:createConversation', { id: 'chat', title: 'Chat', documentIds: [pdf], createdAt: 1 })
    await expect(invoke('chat:updateConversation', 'chat', { documentIds: [pdf, word] })).rejects.toThrow('仅 PDF 支持问答')
    expect((await invoke('chat:listConversations') as Array<{ documentIds: string[] }>)[0].documentIds).toEqual([pdf])
    expect(await invoke('index:get', 'never-imported')).toBeNull()
    await expect(invoke('index:set', 'never-imported', '{}', '[]')).rejects.toThrow('仅 PDF 支持索引')
    for (const id of ['../escape', { id: pdf }, null]) await expect(invoke('index:get', id)).rejects.toThrow('仅 PDF 支持索引')
    // Malformed payloads are refused by the gate itself, not by an incidental TypeError.
    for (const payload of [null, undefined, 'text', {}]) {
      await expect(invoke('highlight:create', payload)).rejects.toThrow('仅 PDF 支持高亮')
      await expect(invoke('chat:createConversation', payload)).rejects.toThrow('仅 PDF 支持问答')
    }
    // A highlight row that ended up on a non-PDF document cannot be edited or removed through the PDF path.
    const direct = new Database(join(appPath.userData, 'papermind.db'))
    try {
      direct.prepare('INSERT INTO highlights (id, document_id, text, page_num, color, note, created_at) VALUES (?,?,?,?,?,?,?)').run('stray', word, 'x', 1, '', '', 1)
      await expect(invoke('highlight:remove', 'stray')).rejects.toThrow('仅 PDF 支持高亮')
      await expect(invoke('highlight:update', 'stray', { note: 'n' })).rejects.toThrow('仅 PDF 支持高亮')
      expect(direct.prepare('SELECT note FROM highlights WHERE id=?').pluck().get('stray')).toBe('')
    } finally { direct.close() }
    await invoke('highlight:remove', 'missing-highlight')
    await invoke('highlight:remove', 'mark')
    expect(await invoke('highlight:listByDocument', pdf)).toEqual([])
  })

  it('exposes no paper storage channel or protocol to the renderer', () => {
    initDb()
    registerIpc()
    expect([...appPath.handlers.keys()].filter(channel => channel.startsWith('paper:'))).toEqual([])
    expect(existsSync(join(__dirname, '../../electron/paperProtocol.ts'))).toBe(false)
  })
  it('binds completion to the stored page and every frozen source field, and releases terminal tasks', async () => {
    initDb()
    registerIpc()
    const qa = getWebQaRepository()
    const page = (url: string) => qa.upsertPage({ entryUrl: url, lastFinalUrl: url, title: url, openedAt: 1 }).id
    const a = page('https://owner-a.example/'), b = page('https://owner-b.example/')
    const source = { sourceUrl: 'https://source.example/', sourceTitle: 'title', sourceHash: 'b'.repeat(64), sourceReadAt: 2 }
    const call = (channel: string, ...args: unknown[]) => appPath.handlers.get(channel)!(trustedEvent, ...args)
    const changes = [{ pageId: b }, { source: { ...source, sourceReadAt: 3 } },
      { source: { ...source, sourceTitle: 'elsewhere' } }, { source: { ...source, sourceUrl: 'https://other.example/' } },
      { source: { ...source, sourceHash: 'f'.repeat(64) } }]
    for (const [index, patch] of changes.entries()) {
      const id = 'bound-' + index
      const taskId = webSummaryTaskRegistry.create(id, a, source, [])
      const mismatched = { id, pageId: a, modelId: 'm', source, createdAt: 3, ...patch }
      expect(() => call('webSummary:start', mismatched, taskId)).toThrow('不匹配')
      getWebSummaryRepository().start(mismatched)
      await expect(call('webSummary:complete', { id, taskId, content: 'answer', truncated: false, updatedAt: 4 }))
        .rejects.toThrow('不匹配')
      expect(call('webSummary:get', id)).toMatchObject({ status: 'generating' })
      webSummaryTaskRegistry.cancel(taskId)
    }
    for (const action of ['fail', 'cancel', 'remove']) {
      const id = 'release-' + action
      const taskId = webSummaryTaskRegistry.create(id, a, source, [])
      call('webSummary:start', { id, pageId: a, modelId: 'm', source, createdAt: 3 }, taskId)
      call('webSummary:' + action, id, 'stopped', 4, taskId)
      expect(webSummaryTaskRegistry.size).toBe(0)
    }
  })
  it('preserves both concurrent summaries after swapped completion/failure and rejects terminal replays', async () => {
    initDb()
    registerIpc()
    const qa = getWebQaRepository()
    const source = { sourceUrl: 'https://concurrent.example/', sourceTitle: 'title', sourceHash: 'b'.repeat(64), sourceReadAt: 2 }
    const call = (name: string, ...args: unknown[]) => appPath.handlers.get('webSummary:' + name)!(trustedEvent, ...args)
    const owners = ['concurrent-first', 'concurrent-second'].map(id => {
      const url = 'https://' + id + '.example/'
      const pageId = qa.upsertPage({ entryUrl: url, lastFinalUrl: url, title: id, openedAt: 2 }).id
      const taskId = webSummaryTaskRegistry.create(id, pageId, source, [])
      call('start', { id, pageId, source, modelId: 'm', createdAt: 3 }, taskId)
      return { id, taskId, content: 'report', truncated: false, updatedAt: 5 }
    })
    for (const [index, owner] of owners.entries()) {
      const other = owners[1 - index]
      await expect(call('complete', { ...owner, taskId: other.taskId })).rejects.toThrow('不匹配')
      expect(() => call('fail', owner.id, 'late', 5, other.taskId)).toThrow('不匹配')
      expect(call('get', owner.id)).toMatchObject({ status: 'generating' })
    }
    const [first, second] = owners
    expect(await call('complete', first)).toMatchObject({ status: 'completed' })
    await expect(call('complete', first)).rejects.toThrow()
    call('cancel', second.id, 'stop', 5)
    await expect(call('complete', second)).rejects.toThrow()
    expect(() => call('fail', second.id, 'late', 6, second.taskId)).toThrow()
    expect(call('get', first.id)).toMatchObject({ status: 'completed' })
    expect(call('get', second.id)).toMatchObject({ status: 'cancelled' })
  })
  it('expires the matching generating record and candidate bytes without affecting another generation', async () => {
    initDb()
    registerIpc()
    vi.useFakeTimers()
    try {
      const source = { sourceUrl: 'https://expiry.example/', sourceTitle: 'Title', sourceHash: 'a'.repeat(64), sourceReadAt: 1 }
      const pageId = getWebQaRepository().upsertPage({ entryUrl: source.sourceUrl, lastFinalUrl: source.sourceUrl, title: 'Title', openedAt: 1 }).id
      const call = (name: string, ...args: unknown[]) => appPath.handlers.get('webSummary:' + name)!(trustedEvent, ...args)
      const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
      const candidate = { id: webSummaryAssetId('expire', 'image/png', bytes), materialId: 'p', mime: 'image/png' as const, bytes }
      const input = { id: 'expire', pageId, source, modelId: 'm', createdAt: 2 }
      const taskId = webSummaryTaskRegistry.create(input.id, pageId, source, [candidate])
      call('start', input, taskId)
      const delayed = webSummaryTaskRegistry.create('never-started', pageId, source, [])
      const old = webSummaryTaskRegistry.create('replaced', pageId, source, [])
      call('start', { ...input, id: 'replaced' }, old)
      const repo = getWebSummaryRepository()
      repo.remove('replaced')
      repo.start({ ...input, id: 'replaced', createdAt: 3, source: { ...source, sourceHash: 'c'.repeat(64) } })
      await vi.advanceTimersByTimeAsync(16 * 60_000)
      expect(call('get', 'expire')).toMatchObject({ status: 'failed', error: expect.stringContaining('过期') })
      expect(call('get', 'replaced')).toMatchObject({ status: 'generating', sourceHash: 'c'.repeat(64) })
      expect(() => call('start', { ...input, id: 'never-started' }, delayed)).toThrow('失效')
      expect(webSummaryTaskRegistry.size).toBe(0)
      expect(bytes.every(value => value === 0)).toBe(true)
    } finally { vi.useRealTimers() }
  })
})
