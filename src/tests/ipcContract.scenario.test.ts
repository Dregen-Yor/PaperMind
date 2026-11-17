// @vitest-environment node
import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import { createHash } from 'crypto'

const appPath = vi.hoisted(() => ({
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
      clearCache: async () => { appPath.browserData.get(partition)!.cache = [] },
      clearStorageData: async () => { appPath.browserData.get(partition)!.storage = [] },
      clearCodeCaches: async () => { appPath.browserData.get(partition)!.codeCache = [] },
    }),
  },
}))
vi.mock('../../electron/doclingClient', async importOriginal => ({
  ...await importOriginal<typeof import('../../electron/doclingClient')>(),
  testDoclingConnection: vi.fn(async () => 'Docling 官方服务连接成功'),
}))

import { clearAll, exportAll, getWebQaRepository, getDocumentSummaryRepository, getDocumentRepository, importAll, initDb } from '../../electron/db'
import { pdfLibrary } from './fixtures/pdfLibrary'
import { registerIpc } from '../../electron/ipc'

const trustedSender = { mainFrame: appPath.frame }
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

  it('round-trips web QA through the global backup and rejects broken snapshot references before clearing data', () => {
    const html = '<!DOCTYPE html><html>动态正文</html>'
    getWebQaRepository().create({
      sessionId: 'web-s1', messageId: 'web-m1', question: '文章结论？', createdAt: 10,
      snapshot: { finalUrl: 'https://example.org/article', title: '文章', html,
        capturedAt: 9, byteLength: Buffer.byteLength(html, 'utf8'),
        contentHash: createHash('sha256').update(html).digest('hex') },
    })
    const snapshotId = getWebQaRepository().exportBackup().snapshots[0].id
    expect(getWebQaRepository().getPreview(snapshotId)?.preview.blocks.length).toBeGreaterThan(0)
    const saved = exportAll()
    expect(saved.webQa).toEqual(getWebQaRepository().exportBackup())
    expect(saved.webQa.pages).toHaveLength(1)
    expect(saved.webQa.snapshots[0].pageId).toBe(saved.webQa.pages[0].id)
    clearAll()
    expect(getWebQaRepository().list()).toHaveLength(0)
    expect(getWebQaRepository().listPages()).toHaveLength(0)
    importAll(saved)
    expect(getWebQaRepository().get('web-s1')?.snapshot.html).toBe(html)

    const invalidPage = structuredClone(saved)
    invalidPage.webQa.snapshots[0].pageId = 'missing'
    expect(() => importAll(invalidPage)).toThrow('网页')
    expect(getWebQaRepository().get('web-s1')?.messages[0].content).toBe('文章结论？')

    const invalid = structuredClone(saved)
    invalid.webQa.sessions[0].snapshotId = 'missing'
    expect(() => importAll(invalid)).toThrow('网页快照')
    expect(getWebQaRepository().get('web-s1')?.snapshot.html).toBe(html)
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

  it('accepts only API-key credentials at the Docling IPC boundary', async () => {
    const testConnection = appPath.handlers.get('docling:testConnection')!
    await expect(testConnection(trustedEvent, { apiKey: 'key' })).resolves.toContain('连接成功')
    expect(() => testConnection(trustedEvent, { apiKey: 'key', baseUrl: 'https://other.example' })).toThrow()
    expect(() => testConnection(trustedEvent, { apiKey: 'key', timeoutSeconds: 120 })).toThrow()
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
    await appPath.handlers.get('data:clear')!(trustedEvent)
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
    writeFileSync(selected, '%PDF-1.7\nnative source')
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
    const record = { treeJson: '{}', blocksJson: '[]', schemaVersion: 1, promptVersion: 'p', buildModel: 'm', sourceHash: 'h' }
    for (const [channel, ...args] of [
      ['index:get', id], ['index:set', id, '{}', '[]'],
      ['tree:get', id], ['tree:set', id, record], ['tree:remove', id],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持索引')
    for (const [channel, ...args] of [
      ['documentSummary:parse', 'paper', id], ['documentSummary:get', 'paper', id, 'report'],
      ['documentSummary:save', { kind: 'paper', sourceId: id, slot: 'report', payload: '{}', sourceHash: 'h', parserKey: 'k' }],
      ['documentSummary:saveAsset', 'paper', id, 'AAAA'],
      ['abstractCheckpoint:get', id, 'run', 'stage', 0], ['abstractCheckpoint:save', id, 'run', 'stage', 0, 'text'],
      ['paperAbstract:get', id], ['paperAbstract:save', { documentId: id, content: 'text', sources: [], truncated: false }],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持摘要')
    for (const [channel, ...args] of [
      ['highlight:listByDocument', id], ['highlight:create', highlight(id)],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持高亮')
    for (const [channel, ...args] of [
      ['docling:convert', id], ['docling:save', id, { document: {}, sourceHash: 'h', configHash: 'c', cached: false }],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow('仅 PDF 支持解析')
    for (const [channel, ...args] of [
      ['document:readPdfSource', id],
      ['chat:createConversation', { id: `chat-${type}`, title: 'Chat', documentIds: [id], createdAt: 1 }],
    ] as Array<[string, ...unknown[]]>) await expect(invoke(channel, ...args), channel).rejects.toThrow()
    const direct = new Database(join(appPath.userData, 'papermind.db'), { readonly: true })
    try {
      for (const table of ['document_indexes', 'document_trees', 'highlights', 'document_abstracts', 'abstract_checkpoints', 'document_summary_records', 'document_parses', 'conversations']) {
        expect(direct.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
      }
    } finally { direct.close() }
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
})
