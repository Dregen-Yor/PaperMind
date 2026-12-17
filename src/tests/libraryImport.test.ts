import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises } from '@vue/test-utils'
import { ElMessageBox } from 'element-plus'
import { useDocumentStore } from '../stores/document'
import { useLibraryImportStore } from '../stores/libraryImport'
import type { DocumentImportResult, LocalDocument, LocalDocumentType } from '../types/document'

vi.mock('element-plus', () => ({ ElMessageBox: { confirm: vi.fn().mockRejectedValue('cancel') } }))
const document = (id: string, type: LocalDocumentType = 'pdf', knowledgeBaseId = 'default'): LocalDocument => ({
  id, type, knowledgeBaseId, title: id, creators: [], description: '', year: 2026, tags: [],
  status: 'unread', sourceName: `${id}.${type}`, sourceHash: id, sourceSize: 10, addedAt: 1, updatedAt: 1,
})
const nativeRows = new Map<string, LocalDocument>()
const imported = (id: string, type: LocalDocumentType = 'pdf', kb = 'default'): DocumentImportResult => {
  const row = document(id, type, kb)
  nativeRows.set(id, row)
  return { success: true, outcome: 'created', document: row }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}
beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  nativeRows.clear()
  vi.mocked(window.db.document.list).mockResolvedValue([])
  vi.mocked(window.db.document.get).mockImplementation(async id => nativeRows.get(id) ?? useDocumentStore().getDocument(id) ?? null)
  vi.mocked(window.db.document.remove).mockImplementation(async id => { nativeRows.delete(id) })
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([])
  vi.mocked(window.db.document.sourceUrl).mockImplementation(async id => `papermind-document://${id}/source`)
  vi.mocked(ElMessageBox.confirm).mockRejectedValue('cancel')
})
afterEach(() => vi.restoreAllMocks())

describe('native local-document library', () => {
  it('loads all formats while exposing only PDFs to intelligence consumers', async () => {
    vi.mocked(window.db.document.list).mockResolvedValue([document('PDF-ID'), document('word', 'docx'), document('md', 'markdown')])
    const store = useDocumentStore()
    await store.init()
    expect(store.documents.map(row => row.type)).toEqual(['pdf', 'docx', 'markdown'])
    expect(store.pdfDocuments.map(row => row.id)).toEqual(['PDF-ID'])
    expect(store.knowledgeBases[0].id).toBe('default')
  })
  it('keeps successful entries when a result fails without reading PDFs or starting summaries', async () => {
    vi.mocked(window.db.document.selectAndImport).mockResolvedValue([
      imported('PDF-ID'),
      { success: false, sourceName: 'bad.doc', error: { code: 'UNSUPPORTED_FORMAT', message: '请转换为 DOCX', recoverable: true } },
      imported('word', 'docx'), imported('md', 'markdown'),
    ])
    const store = useDocumentStore(); await store.init()
    const queue = useLibraryImportStore()
    await queue.enqueueNative('default')
    expect(store.documents.map(row => row.id).sort()).toEqual(['PDF-ID', 'md', 'word'])
    expect(queue.items.map(item => item.status)).toEqual(['done', 'error', 'done', 'done'])
    expect(queue.items[1].error).toContain('DOCX')
    expect(queue.percent).toBe(100)
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(window.db.documentSummary.get).not.toHaveBeenCalled()
  })
  it('serializes native batches and retains the accepted knowledge-base destinations', async () => {
    const store = useDocumentStore(); await store.init()
    store.knowledgeBases.push({ id: 'other', name: 'Other', color: '', description: '', createdAt: 0 })
    const first = deferred<DocumentImportResult[]>()
    vi.mocked(window.db.document.selectAndImport).mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([imported('word', 'docx', 'other')])
    const queue = useLibraryImportStore()
    const a = queue.enqueueNative('default'), b = queue.enqueueNative('other')
    expect(queue.running).toBe(true)
    expect(queue.items.map(row => row.status)).toEqual(['parsing', 'pending'])
    first.resolve([imported('PDF-ID')]); await Promise.all([a, b])
    expect(store.documents.map(row => [row.id, row.knowledgeBaseId]).sort()).toEqual([['PDF-ID', 'default'], ['word', 'other']])
    expect(queue.doneCount).toBe(2)
    expect(queue.running).toBe(false)
  })
  it('keeps successful earlier batches after a later native failure and strips unsafe errors', async () => {
    const store = useDocumentStore(); await store.init()
    const first = deferred<DocumentImportResult[]>()
    vi.mocked(window.db.document.selectAndImport).mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('/Users/private/secret.docx'))
    const queue = useLibraryImportStore()
    const a = queue.enqueueNative('default'), b = queue.enqueueNative('default')
    first.resolve([imported('a')]); await Promise.all([a, b])
    expect(store.documents.map(row => row.id)).toEqual(['a'])
    expect(queue.items.map(row => row.status)).toEqual(['done', 'error'])
    expect(queue.items[1].error).not.toContain('/Users')
  })
  it('handles cancellation without leaving a pending queue row', async () => {
    const store = useDocumentStore(); await store.init()
    const queue = useLibraryImportStore()
    await queue.enqueueNative('default')
    expect(queue.items).toEqual([])
    expect(queue.running).toBe(false)
  })
  it('prompts for a native duplicate even if the renderer had not yet loaded that entry', async () => {
    const store = useDocumentStore()
    await store.init()
    const existing = document('Existing-ID', 'markdown')
    nativeRows.set(existing.id, existing)
    vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, outcome: 'existing', document: existing }])
    const queue = useLibraryImportStore()
    expect(await queue.enqueueNative('default')).toBe('')
    expect(ElMessageBox.confirm).toHaveBeenCalledWith('“Existing-ID.markdown”与库中《Existing-ID》内容相同，是否打开现有条目？', '重复导入', expect.any(Object))
    expect(window.db.document.sourceUrl).not.toHaveBeenCalled()
    expect(queue.items[0].status).toBe('skipped')
    expect(store.documents.map(row => row.id)).toEqual(['Existing-ID'])
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
    expect(await queue.enqueueNative('default')).toBe('Existing-ID')
  })
  it('does not redirect a queued import when its destination is removed', async () => {
    const store = useDocumentStore(); await store.init()
    store.knowledgeBases.push({ id: 'other', name: 'Other', color: '', description: '', createdAt: 0 })
    const first = deferred<DocumentImportResult[]>()
    vi.mocked(window.db.document.selectAndImport).mockReturnValueOnce(first.promise)
    const queue = useLibraryImportStore()
    const a = queue.enqueueNative('default'), b = queue.enqueueNative('other')
    store.knowledgeBases = store.knowledgeBases.filter(kb => kb.id !== 'other')
    first.resolve([imported('a')]); await Promise.all([a, b]); await flushPromises()
    expect(queue.items.map(row => row.status)).toEqual(['done', 'error'])
    expect(window.db.document.selectAndImport).toHaveBeenCalledTimes(1)
  })
})

describe('PDF intelligence capability boundary', () => {
  it.each(['docx', 'markdown'] as const)('rejects %s before indexing, summary, chat, highlights or notes', async type => {
    vi.mocked(window.db.document.get).mockResolvedValue(document('Not-PDF', type))
    const { useChatStore } = await import('../stores/chat')
    const { useVisualSummaryStore } = await import('../stores/visualSummary')
    const { useHighlightStore } = await import('../stores/highlight')
    const chats = useChatStore(), summaries = useVisualSummaryStore(), papers = useHighlightStore()
    await expect(chats.indexPaper('Not-PDF')).rejects.toThrow('PDF')
    await expect(chats.newConversation('Question', ['Not-PDF'])).rejects.toThrow('PDF')
    await expect(chats.generatePaperAbstract('Not-PDF')).rejects.toThrow('PDF')
    await expect(summaries.preparePaper('Not-PDF')).rejects.toThrow('PDF')
    await expect(summaries.generatePaper('Not-PDF', chats.chatProfile)).rejects.toThrow('PDF')
    await expect(papers.loadHighlights('Not-PDF')).rejects.toThrow('PDF')
    await expect(papers.addHighlight({ documentId: 'Not-PDF', text: 'Selection', pageNum: 0, color: '', note: '', startOffset: 0, endOffset: 1 })).rejects.toThrow('PDF')
    await expect(papers.updateHighlight('note', { note: 'Text' }, 'Not-PDF')).rejects.toThrow('PDF')
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(window.db.documentSummary.save).not.toHaveBeenCalled()
    expect(window.db.chat.createConversation).not.toHaveBeenCalled()
    expect(window.db.highlight.create).not.toHaveBeenCalled()
    expect(window.db.highlight.update).not.toHaveBeenCalled()
  })
})

it('derives the PDF list for intelligence features from the one document store without a second write', async () => {
  const store = useDocumentStore(); await store.init()
  vi.mocked(window.db.document.update).mockImplementation(async (id, patch) => ({ ...store.getDocument(id)!, ...patch, updatedAt: 2 }))
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([imported('Exact-PDF-ID'), imported('Word-ID', 'docx')])
  await useLibraryImportStore().enqueueNative('default')
  expect(store.pdfDocuments.map(row => row.id)).toEqual(['Exact-PDF-ID'])
  expect(store.pdfDocuments[0]).toMatchObject({ sourceName: 'Exact-PDF-ID.pdf', creators: [], description: '' })
  await store.updateDocument('Exact-PDF-ID', { title: 'Edited', status: 'reading', creators: ['Ada'] })
  expect(store.pdfDocuments[0]).toMatchObject({ title: 'Edited', status: 'reading', creators: ['Ada'] })
  expect(window.db.document.update).toHaveBeenCalledOnce()
  await store.removeDocument('Exact-PDF-ID')
  expect(store.pdfDocuments).toEqual([])
  expect(store.documents.map(row => row.id)).toEqual(['Word-ID'])
})

it('opens an existing entry when native reimport repairs its missing source without metadata loss', async () => {
  const store = useDocumentStore()
  await store.init()
  const existing = { ...document('Existing-ID'), title: 'Edited title', tags: ['keep'] }
  store.documents = [existing, document('unrelated')]
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, outcome: 'repaired', document: existing }])
  expect(await useLibraryImportStore().enqueueNative('default')).toBe('Existing-ID')
  expect(ElMessageBox.confirm).not.toHaveBeenCalled()
  expect(window.db.document.sourceUrl).not.toHaveBeenCalledWith('unrelated')
  expect(store.documents).toEqual([existing, document('unrelated')])
})
it('offers to open only the duplicate when the same file is selected twice in one batch', async () => {
  const store = useDocumentStore()
  await store.init()
  const row = document('new')
  nativeRows.set(row.id, row)
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([
    { success: true, outcome: 'created', document: row },
    { success: true, outcome: 'existing', document: row },
  ])
  const queue = useLibraryImportStore()
  expect(await queue.enqueueNative('default')).toBe('')
  expect(ElMessageBox.confirm).toHaveBeenCalledOnce()
  expect(queue.items.map(item => item.status)).toEqual(['done', 'skipped'])
  expect(store.documents).toEqual([row])
})
it('keeps a confirmed duplicate as the open target when the batch also repairs a missing source', async () => {
  const store = useDocumentStore()
  await store.init()
  const existing = document('confirmed')
  const missing = document('missing')
  store.documents = [existing, missing]
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([
    { success: true, outcome: 'existing', document: existing },
    { success: true, outcome: 'repaired', document: missing },
  ])
  vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
  const queue = useLibraryImportStore()
  expect(await queue.enqueueNative('default')).toBe(existing.id)
  expect(ElMessageBox.confirm).toHaveBeenCalledOnce()
  expect(queue.items.map(item => item.status)).toEqual(['done', 'done'])
})
it('rejects stale non-PDF conversation selections before persisting a message', async () => {
  const { useChatStore } = await import('../stores/chat')
  const chats = useChatStore()
  chats.chatProfile.apiKey = 'test'
  chats.conversations = [{ id: 'stale', title: '', documentIds: ['word'], messages: [], createdAt: 1 }]
  vi.mocked(window.db.document.get).mockResolvedValue(document('word', 'docx'))
  await expect(chats.sendMessage('stale', 'Question', 'Selected text')).rejects.toThrow('PDF')
  expect(window.db.chat.addMessage).not.toHaveBeenCalled()
  expect(chats.conversations[0].messages).toEqual([])
})
it('rejects note writes when no PDF owner is known', async () => {
  const { useHighlightStore } = await import('../stores/highlight')
  await expect(useHighlightStore().updateHighlight('unknown-note', { note: 'Text' })).rejects.toThrow('PDF')
  expect(window.db.highlight.update).not.toHaveBeenCalled()
})

it('does not resurrect a deleted later duplicate while an earlier confirmation waits', async () => {
  vi.useFakeTimers()
  try {
    const a = document('A'), b = document('B')
    const native = new Map([[a.id, a], [b.id, b]])
    vi.mocked(window.db.document.list).mockResolvedValue([a, b])
    vi.mocked(window.db.document.get).mockImplementation(async id => native.get(id) ?? null)
    vi.mocked(window.db.document.remove).mockImplementation(async id => { native.delete(id) })
    vi.mocked(window.db.document.selectAndImport).mockResolvedValue([
      { success: true, outcome: 'existing', document: a },
      { success: true, outcome: 'existing', document: b },
    ])
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(confirmation.promise)
    const store = useDocumentStore(); await store.init()
    const importing = useLibraryImportStore().enqueueNative('default')
    await flushPromises()
    const { useLibraryWorkspaceStore } = await import('../stores/libraryWorkspace')
    useLibraryWorkspaceStore().scheduleDelete(b)
    await vi.advanceTimersByTimeAsync(5000)
    expect(store.getDocument('B')).toBeUndefined()
    confirmation.resolve('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
    expect(await importing).toBe('A')
    expect(store.getDocument('B')).toBeUndefined()
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})
it('rejects a stale native read completing after document deletion', async () => {
  const b = document('B')
  vi.mocked(window.db.document.list).mockResolvedValue([b])
  const read = deferred<LocalDocument | null>()
  vi.mocked(window.db.document.get).mockReturnValueOnce(read.promise).mockResolvedValue(null)
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, outcome: 'existing', document: b }])
  const store = useDocumentStore(); await store.init()
  const importing = useLibraryImportStore().enqueueNative('default')
  await flushPromises()
  expect(window.db.document.get).toHaveBeenCalledWith('B')
  await store.removeDocument('B')
  read.resolve(b)
  expect(await importing).toBe('')
  expect(store.getDocument('B')).toBeUndefined()
})
it('rechecks the confirmed duplicate before opening it', async () => {
  const a = document('A')
  let exists = true
  vi.mocked(window.db.document.list).mockResolvedValue([a])
  vi.mocked(window.db.document.get).mockImplementation(async () => exists ? a : null)
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, outcome: 'existing', document: a }])
  const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
  vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(confirmation.promise)
  const store = useDocumentStore(); await store.init()
  const importing = useLibraryImportStore().enqueueNative('default')
  await flushPromises()
  exists = false
  await store.removeDocument('A')
  confirmation.resolve('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
  expect(await importing).toBe('')
  expect(store.getDocument('A')).toBeUndefined()
})
it('keeps a document accepted during initialization instead of overwriting it with the initial list', async () => {
  const listing = deferred<Awaited<ReturnType<typeof window.db.document.list>>>()
  vi.mocked(window.db.document.list).mockReturnValueOnce(listing.promise)
  const store = useDocumentStore()
  const initializing = store.init()
  const again = store.init()
  listing.resolve([document('Canonical'), document('Word', 'docx')])
  await Promise.all([initializing, again])
  store.acceptDocument(document('New-PDF'))
  await store.init()
  expect(store.pdfDocuments.map(row => row.id)).toEqual(['New-PDF', 'Canonical'])
  expect(window.db.document.list).toHaveBeenCalledTimes(1)
})

it('shows the selected duplicate name and dismisses completion without a mounted view', async () => {
  await useDocumentStore().init()
  const queue = useLibraryImportStore()
  const row = document('old')
  nativeRows.set(row.id, row)
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([
    { success: true, outcome: 'existing', document: row, sourceName: 'new.pdf' },
  ])
  vi.useFakeTimers()
  try {
    await queue.enqueueNative('default')
    expect(queue.items[0].name).toBe('new.pdf')
    vi.advanceTimersByTime(2500)
    expect(queue.showPanel).toBe(false)
  } finally { vi.useRealTimers() }
})

it('restores page counts for unindexed imports only for the same document and source', async () => {
  const store = useDocumentStore()
  await store.init()
  const result = imported('cache-test')
  vi.mocked(window.db.document.selectAndImport).mockResolvedValueOnce([Object.assign(result, { pageCount: 17 })])
  await useLibraryImportStore().enqueueNative('default')
  vi.mocked(window.db.document.list).mockResolvedValue([document('cache-test')])
  const next = useDocumentStore(createPinia())
  await next.init()
  expect(next.pageCounts.get('cache-test')).toBe(17)
  next.acceptDocument({ ...document('cache-test'), sourceHash: 'new' })
  expect(next.pageCounts.has('cache-test')).toBe(false)
})
