import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises } from '@vue/test-utils'
import { ElMessageBox } from 'element-plus'
import { useDocumentStore } from '../stores/document'
import { useLibraryImportStore } from '../stores/libraryImport'
import type { DocumentImportResult, LocalDocument, LocalDocumentType } from '../types/document'

vi.mock('../utils/ek5/store', () => ({ createEk5Store: () => ({ load: vi.fn().mockResolvedValue({ index: {}, pages: [] }) }) }))
vi.mock('element-plus', () => ({ ElMessageBox: { confirm: vi.fn().mockRejectedValue('cancel') } }))
const document = (id: string, type: LocalDocumentType = 'pdf', knowledgeBaseId = 'default'): LocalDocument => ({
  id, type, knowledgeBaseId, title: id, creators: [], description: '', year: 2026, tags: [],
  status: 'unread', sourceName: `${id}.${type}`, sourceHash: id, sourceSize: 10, addedAt: 1, updatedAt: 1,
})
const nativeRows = new Map<string, LocalDocument>()
const imported = (id: string, type: LocalDocumentType = 'pdf', kb = 'default'): DocumentImportResult => {
  const row = document(id, type, kb)
  nativeRows.set(id, row)
  return { success: true, document: row }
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
  it('keeps successful entries when a result fails and never starts remote conversion', async () => {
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
    expect(window.db.docling.convert).not.toHaveBeenCalled()
    expect(window.db.documentSummary.parse).not.toHaveBeenCalled()
    expect(window.db.paper.create).not.toHaveBeenCalled()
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
  it('recognizes duplicate IDs and preserves the native canonical document', async () => {
    const store = useDocumentStore(); await store.init()
    store.documents = [document('Existing-ID', 'markdown')]
    vi.mocked(window.db.document.selectAndImport).mockResolvedValue([imported('Existing-ID', 'markdown')])
    const queue = useLibraryImportStore()
    expect(await queue.enqueueNative('default')).toBe('')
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
    const { usePaperStore } = await import('../stores/paper')
    const chats = useChatStore(), summaries = useVisualSummaryStore(), papers = usePaperStore()
    await expect(chats.indexPaper('Not-PDF')).rejects.toThrow('PDF')
    await expect(chats.newConversation('Question', ['Not-PDF'])).rejects.toThrow('PDF')
    await expect(chats.generatePaperAbstract('Not-PDF')).rejects.toThrow('PDF')
    await expect(summaries.preparePaper('Not-PDF')).rejects.toThrow('PDF')
    await expect(summaries.generatePaper('Not-PDF', chats.chatProfile)).rejects.toThrow('PDF')
    await expect(papers.loadHighlights('Not-PDF')).rejects.toThrow('PDF')
    await expect(papers.addHighlight({ paperId: 'Not-PDF', text: 'Selection', pageNum: 0, color: '', note: '', startOffset: 0, endOffset: 1 })).rejects.toThrow('PDF')
    await expect(papers.updateHighlight('note', { note: 'Text' }, 'Not-PDF')).rejects.toThrow('PDF')
    expect(window.db.documentSummary.parse).not.toHaveBeenCalled()
    expect(window.db.docling.convert).not.toHaveBeenCalled()
    expect(window.db.chat.createConversation).not.toHaveBeenCalled()
    expect(window.db.highlight.create).not.toHaveBeenCalled()
    expect(window.db.highlight.update).not.toHaveBeenCalled()
  })
})

it('projects native PDF metadata into mounted compatibility consumers without a second write', async () => {
  const { usePaperStore } = await import('../stores/paper')
  const legacy = usePaperStore()
  const store = useDocumentStore(); await store.init()
  vi.mocked(window.db.document.update).mockImplementation(async (id, patch) => ({ ...store.getDocument(id)!, ...patch, updatedAt: 2 }))
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([imported('Exact-PDF-ID'), imported('Word-ID', 'docx')])
  await useLibraryImportStore().enqueueNative('default')
  expect(legacy.papers.map(row => row.id)).toEqual(['Exact-PDF-ID'])
  expect(legacy.getPaper('Exact-PDF-ID')).toMatchObject({ fileName: 'Exact-PDF-ID.pdf', authors: [], abstract: '' })
  await store.updateDocument('Exact-PDF-ID', { title: 'Edited' })
  expect(legacy.getPaper('Exact-PDF-ID')?.title).toBe('Edited')
  await legacy.updatePaper('Exact-PDF-ID', { status: 'reading', authors: ['Ada'] })
  expect(store.getDocument('Exact-PDF-ID')).toMatchObject({ status: 'reading', creators: ['Ada'] })
  await store.removeDocument('Exact-PDF-ID')
  expect(legacy.papers).toEqual([])
  expect(window.db.paper.create).not.toHaveBeenCalled()
  expect(window.db.paper.update).not.toHaveBeenCalled()
  expect(window.db.paper.remove).not.toHaveBeenCalled()
})

it('opens an existing entry when native reimport repairs its missing source without metadata loss', async () => {
  const store = useDocumentStore(); await store.init()
  store.documents = [document('Existing-ID')]
  vi.mocked(window.db.document.sourceUrl).mockResolvedValueOnce(null).mockResolvedValue('papermind-document://Existing-ID/source')
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([imported('Existing-ID')])
  expect(await useLibraryImportStore().enqueueNative('default')).toBe('Existing-ID')
  expect(ElMessageBox.confirm).not.toHaveBeenCalled()
  expect(store.documents.map(row => row.id)).toEqual(['Existing-ID'])
})
it('rejects stale non-PDF conversation selections before persisting a message', async () => {
  const { useChatStore } = await import('../stores/chat')
  const chats = useChatStore()
  chats.conversations = [{ id: 'stale', title: '', paperIds: ['word'], messages: [], createdAt: 1 }]
  vi.mocked(window.db.document.get).mockResolvedValue(document('word', 'docx'))
  await expect(chats.sendMessage('stale', 'Question', 'Selected text')).rejects.toThrow('PDF')
  expect(window.db.chat.addMessage).not.toHaveBeenCalled()
  expect(chats.conversations[0].messages).toEqual([])
})
it('rejects note writes when no PDF owner is known', async () => {
  const { usePaperStore } = await import('../stores/paper')
  await expect(usePaperStore().updateHighlight('unknown-note', { note: 'Text' })).rejects.toThrow('PDF')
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
    vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, document: a }, { success: true, document: b }])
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
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, document: b }])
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
  vi.mocked(window.db.document.selectAndImport).mockResolvedValue([{ success: true, document: a }])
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
it('initializes legacy compatibility through the canonical store without a delayed legacy overwrite', async () => {
  const { usePaperStore } = await import('../stores/paper')
  const stale = deferred<Awaited<ReturnType<typeof window.db.paper.list>>>()
  vi.mocked(window.db.paper.list).mockReturnValueOnce(stale.promise)
  vi.mocked(window.db.document.list).mockResolvedValue([document('Canonical'), document('Word', 'docx')])
  const legacy = usePaperStore(), store = useDocumentStore()
  const initializing = legacy.init()
  await store.init()
  store.acceptDocument(document('New-PDF'))
  stale.resolve([{ id: 'Stale' } as never])
  await initializing
  expect(legacy.papers.map(row => row.id)).toEqual(['New-PDF', 'Canonical'])
  expect(window.db.paper.list).not.toHaveBeenCalled()
  expect(window.db.document.list).toHaveBeenCalledTimes(1)
})
