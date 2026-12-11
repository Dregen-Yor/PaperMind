import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from '../stores/chat'
import { extractPdfDocument } from '../utils/pdfDocument'
import { createTransformersEmbedder } from '../utils/transformersEmbedder'
import { ek5Doc, ek5Embedder } from './fixtures/ek5'
import { buildEk5Index } from '../utils/ek5/index'
import { buildSag2Index } from '../utils/sag2'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
vi.mock('../utils/pdfDocument', () => ({ extractPdfDocument: vi.fn() }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn() }))
const records = new Map<string, { indexJson: string; pagesJson: string }>()
function mockCompletion(answer: string) {
  global.fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string)
    if (body.stream) {
      const chunk = JSON.stringify({ choices: [{ delta: { content: answer } }] })
      return { ok: true, status: 200, body: new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`).body }
    }
    const prompt: string = body.messages.at(-1).content
    const content = prompt.startsWith('Expand the question')
      ? '["lasers","method","激光"]'
      : '{"selectedIds":["p1-0"],"sufficient":true,"bridgeTerms":[]}'
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }
  }) as unknown as typeof fetch
}
beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  records.clear()
  vi.mocked(extractPdfDocument).mockResolvedValue(ek5Doc)
  vi.mocked(window.db.document.list).mockResolvedValue(['p', 'q'].map((id, index) => ({
    id, title: index ? 'Paper B' : 'Paper A', type: 'pdf', knowledgeBaseId: 'default', creators: [], description: '',
    year: 0, tags: [], status: 'unread', sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0,
  })))
  vi.mocked(window.db.document.readPdfSource).mockResolvedValue('PDF')
  vi.mocked(window.db.index.get).mockImplementation(async id => records.get(id) ?? null as any)
  vi.mocked(window.db.index.set).mockImplementation(async (id, indexJson, pagesJson) => { records.set(id, { indexJson, pagesJson }) })
  vi.mocked(window.db.settings.get).mockResolvedValue(null)
  vi.mocked(window.db.chat.listConversations).mockResolvedValue([])
  mockCompletion('Answer')
})
describe('SAG2 product index lifecycle', () => {
  it('migrates legacy indexes atomically and reuses cached data', async () => {
    const oldIndex = await buildEk5Index('p', ek5Doc, ek5Embedder)
    records.set('p', { indexJson: JSON.stringify(oldIndex), pagesJson: JSON.stringify(ek5Doc.pages) })
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    const a = await store.collectIndexedPapers(conv)
    const b = await store.collectIndexedPapers(conv)
    expect(a.papers[0].sag2).toBe(b.papers[0].sag2)
    expect(a.papers[0].passageIndex).toBeUndefined()
    expect(a.papers[0].semantic).toBeUndefined()
    expect(extractPdfDocument).toHaveBeenCalledTimes(1)
    expect(JSON.parse(records.get('p')!.indexJson).version).toBe('sag2-v1')
  })
  it('deduplicates concurrent import and question builds', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    await Promise.all([store.indexPaper('p'), store.collectIndexedPapers(conv), store.indexPaper('p')])
    expect(extractPdfDocument).toHaveBeenCalledTimes(1)
    expect(window.db.index.set).toHaveBeenCalledTimes(1)
    expect(store.indexingPapers.size).toBe(0)
  })
  it('does not overwrite legacy data or generate an answer when rebuilding fails', async () => {
    const old = { indexJson: '{"version":2}', pagesJson: '["old"]' }
    records.set('p', old)
    vi.mocked(extractPdfDocument).mockRejectedValue(new Error('bad PDF'))
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    await expect(store.sendMessage(conv.id, 'question')).rejects.toThrow('bad PDF')
    expect(records.get('p')).toBe(old)
    expect(fetch).not.toHaveBeenCalled()
    expect(store.indexingPapers.size).toBe(0)
  })
  it('rebuilds every PDF index without requesting a vector model', async () => {
    const store = useChatStore()
    await store.indexPaper('p')
    await expect(store.rebuildAllIndexes()).resolves.toEqual({ rebuilt: 2, errors: [] })
    expect(extractPdfDocument).toHaveBeenCalledTimes(3)
    expect([...store.indexedPapers]).toEqual(['p', 'q'])
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })

  it('permits retry after text extraction fails', async () => {
    vi.mocked(extractPdfDocument).mockRejectedValueOnce(new Error('bad PDF'))
    const store = useChatStore()
    await expect(store.indexPaper('p')).rejects.toThrow('bad PDF')
    await store.indexPaper('p')
    expect(store.indexedPapers.has('p')).toBe(true)
  })
  it('reuses persisted indexes across store instances without PDF parsing', async () => {
    const index = buildSag2Index('p', ek5Doc)
    records.set('p', { indexJson: JSON.stringify(index), pagesJson: JSON.stringify(ek5Doc.pages) })
    await useChatStore().indexPaper('p')
    setActivePinia(createPinia())
    await useChatStore().indexPaper('p')
    expect(extractPdfDocument).not.toHaveBeenCalled()
  })
  it('rebuilds damaged records and never revives deleted cache entries', async () => {
    const store = useChatStore()
    await store.indexPaper('p')
    records.delete('p')
    await store.indexPaper('p')
    records.set('p', { indexJson: 'broken', pagesJson: 'broken' })
    await store.indexPaper('p')
    expect(extractPdfDocument).toHaveBeenCalledTimes(3)
  })
  it('sends distinct paper labels and preserves source paper/page identities', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p', 'q'])
    await store.sendMessage(conv.id, 'lasers')
    const body = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)
    expect(body.messages[0].content).toContain('[Paper: Paper A]')
    expect(body.messages[0].content).toContain('[Paper: Paper B]')
    const sources = conv.messages.at(-1)!.sources!
    expect(new Set(sources.map(s => s.documentId))).toEqual(new Set(['p', 'q']))
    expect(sources.map(s => [s.startPage, s.endPage])).toEqual([[1, 1], [1, 1]])
    expect(fetch).toHaveBeenCalledTimes(5)
  })
  it('continues with SAG2 and retains the previous answer', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    await store.sendMessage(conv.id, 'lasers')
    mockCompletion('continued')
    await store.continueMessage(conv.id, conv.messages.at(-1)!.id)
    expect(conv.messages.at(-1)!.content).toBe('Answercontinued')
    const call = vi.mocked(fetch).mock.calls.at(-1)!
    expect(JSON.parse(call[1]!.body as string).messages[0].content).toContain('Lasers succeed.')
  })
  it('keeps selected-text questions independent of index/model readiness', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    await store.sendMessage(conv.id, 'question', 'Selected evidence')
    expect(extractPdfDocument).not.toHaveBeenCalled()
    expect(conv.messages.at(-1)!.content).toBe('Answer')
  })
})

it('a requested forced rebuild waits for the in-flight build and then rebuilds', async () => {
  const { createEk5Store } = await import('../utils/ek5/store')
  let release!: (doc: typeof ek5Doc) => void
  vi.mocked(extractPdfDocument).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const service = createEk5Store(async () => ek5Embedder)
  const initial = service.load('p')
  await vi.waitFor(() => expect(extractPdfDocument).toHaveBeenCalledTimes(1))
  const forced = service.load('p', true)
  release(ek5Doc)
  await Promise.all([initial, forced])
  expect(extractPdfDocument).toHaveBeenCalledTimes(2)
})

it('keeps sources bound to the submitted paper selection while indexing is pending', async () => {
  let release!: (doc: typeof ek5Doc) => void
  vi.mocked(extractPdfDocument).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const store = useChatStore()
  const conv = await store.newConversation('t', ['p'])
  const collecting = store.collectIndexedPapers(conv)
  await vi.waitFor(() => expect(extractPdfDocument).toHaveBeenCalledTimes(1))
  await store.syncDocumentIds(conv.id, ['q'])
  release(ek5Doc)
  const result = await collecting
  expect(result.documentIds).toEqual(['p'])
  expect(result.papers[0].sag2!.paperId).toBe('p')
})
