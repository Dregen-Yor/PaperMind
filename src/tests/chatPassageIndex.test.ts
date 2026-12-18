import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from '../stores/chat'
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import { createTransformersEmbedder } from '../utils/transformersEmbedder'
import { ek5Doc, ek5Embedder } from './fixtures/ek5'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'
import { buildEk5Index } from '../utils/ek5/index'
import { buildSag2Document } from '../utils/sag2'
import { createSag2Store } from '../utils/sag2/store'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
vi.mock('../utils/pdfAnalysisExtractor', () => ({ extractPdfAnalysis: vi.fn() }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn() }))
const records = new Map<string, { indexJson: string; pagesJson: string }>()
function mockCompletion(answer: string | string[], selectMatch: string | string[] | null = 'Lasers succeed.') {
  global.fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string)
    if (body.stream) {
      const chunks = [answer].flat().map(content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      return { ok: true, status: 200, body: new Response(chunks.join('') + 'data: [DONE]\n\n').body }
    }
    const prompt: string = body.messages.at(-1).content
    let content: string
    if (prompt.startsWith('Based on the following conversation')) {
      content = 'lasers'
    } else if (prompt.startsWith('Expand the question')) {
      content = '["lasers","method","激光"]'
    } else if (prompt.startsWith('Prepare a retrieval plan')) {
      content = '{"standaloneQuery":"lasers","lexicalVariants":["lasers","method"]}'
    } else {
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; text: string }> }
      const selectedIds = selectMatch === null
        ? []
        : Array.isArray(selectMatch)
          ? selectMatch
          : (payload.candidates?.filter(c => c.text.includes(selectMatch)).map(c => c.id) ?? [])
      content = JSON.stringify({ selectedIds, sufficient: true, bridgeTerms: [] })
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }
  }) as unknown as typeof fetch
}
beforeEach(() => {
  setActivePinia(createPinia())
  useChatStore().chatProfile.apiKey = 'test'
  vi.clearAllMocks()
  records.clear()
  vi.mocked(extractPdfAnalysis).mockImplementation(async source => analysisFromExtractedPdf(source, ek5Doc))
  vi.mocked(window.db.document.list).mockResolvedValue(['p', 'q'].map((id, index) => ({
    id, title: index ? 'Paper B' : 'Paper A', type: 'pdf', knowledgeBaseId: 'default', creators: [], description: '',
    year: 0, tags: [], status: 'unread', sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0,
  })))
  vi.mocked(window.db.document.readPdfSource).mockResolvedValue('PDF')
  vi.mocked(window.db.index.get).mockImplementation(async id => records.get(id) ?? null as any)
  vi.mocked(window.db.index.set).mockImplementation(async (id, indexJson, pagesJson) => { records.set(id, { indexJson, pagesJson }) })
  vi.mocked(window.db.documentStructure.get).mockResolvedValue(null)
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
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(1)
    expect(JSON.parse(records.get('p')!.indexJson).version).toBe('sag2-v4')
  })
  it('deduplicates concurrent import and question builds', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    await Promise.all([store.indexPaper('p'), store.collectIndexedPapers(conv), store.indexPaper('p')])
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(1)
    expect(window.db.index.set).toHaveBeenCalledTimes(1)
    expect(store.indexingPapers.size).toBe(0)
  })
  it('does not overwrite legacy data or generate an answer when rebuilding fails', async () => {
    const old = { indexJson: '{"version":2}', pagesJson: '["old"]' }
    records.set('p', old)
    vi.mocked(extractPdfAnalysis).mockRejectedValue(new Error('bad PDF'))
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
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(3)
    expect([...store.indexedPapers]).toEqual(['p', 'q'])
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })

  it('permits retry after text extraction fails', async () => {
    vi.mocked(extractPdfAnalysis).mockRejectedValueOnce(new Error('bad PDF'))
    const store = useChatStore()
    await expect(store.indexPaper('p')).rejects.toThrow('bad PDF')
    await store.indexPaper('p')
    expect(store.indexedPapers.has('p')).toBe(true)
  })
  it('reuses persisted indexes across store instances without PDF parsing when canonical structure cache is present', async () => {
    const analysis = analysisFromExtractedPdf({ documentId: 'p', sourceHash: 'a'.repeat(64) }, ek5Doc)
    const { index, pages } = buildSag2Document(analysis)
    records.set('p', { indexJson: JSON.stringify(index), pagesJson: JSON.stringify(pages) })
    vi.mocked(window.db.documentStructure.get).mockResolvedValue(analysis)
    await useChatStore().indexPaper('p')
    setActivePinia(createPinia())
    useChatStore().chatProfile.apiKey = 'test'
    await useChatStore().indexPaper('p')
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
  })

  it('rebuilds a restored index independently when document_structures cache is absent', async () => {
    const analysis = analysisFromExtractedPdf({ documentId: 'p', sourceHash: 'a'.repeat(64) }, ek5Doc)
    const { index, pages } = buildSag2Document(analysis)
    records.set('p', { indexJson: JSON.stringify(index), pagesJson: JSON.stringify(pages) })
    vi.mocked(window.db.documentStructure.get).mockResolvedValueOnce(null)
    await useChatStore().indexPaper('p')
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(1)
  })

  it('rejects a backup-restored index with empty document sourceHash and absent structure cache', async () => {
    const analysis = analysisFromExtractedPdf({ documentId: 'p', sourceHash: 'a'.repeat(64) }, ek5Doc)
    const { index, pages } = buildSag2Document(analysis)
    records.set('p', { indexJson: JSON.stringify(index), pagesJson: JSON.stringify(pages) })
    vi.mocked(window.db.document.get).mockResolvedValueOnce({
      id: 'p', title: 'Restored', type: 'pdf', knowledgeBaseId: 'default', creators: [], description: '',
      year: 0, tags: [], status: 'unread', sourceName: 'p.pdf', sourceHash: '', sourceSize: 0, addedAt: 0, updatedAt: 0,
    })
    vi.mocked(window.db.documentStructure.get).mockResolvedValueOnce(null)
    vi.mocked(window.db.document.readPdfSource).mockResolvedValueOnce(null)
    await expect(createSag2Store().load('p')).rejects.toThrow()
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
  })

  it('upgrades a cached sag2-v3 index to sag2-v4 using validated document_structures without re-extracting PDF', async () => {
    const analysis = analysisFromExtractedPdf({ documentId: 'p', sourceHash: 'a'.repeat(64) }, ek5Doc)
    const { index, pages } = buildSag2Document(analysis)
    const v3Stub = { ...index, version: 'sag2-v3' }
    records.set('p', { indexJson: JSON.stringify(v3Stub), pagesJson: JSON.stringify(pages) })
    vi.mocked(window.db.documentStructure.get).mockResolvedValue(analysis)
    await useChatStore().indexPaper('p')
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
    expect(JSON.parse(records.get('p')!.indexJson).version).toBe('sag2-v4')
  })
  it('rebuilds damaged records and never revives deleted cache entries', async () => {
    const store = useChatStore()
    await store.indexPaper('p')
    records.delete('p')
    await store.indexPaper('p')
    records.set('p', { indexJson: 'broken', pagesJson: 'broken' })
    await store.indexPaper('p')
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(3)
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
    expect(fetch).toHaveBeenCalledTimes(3)
  })
  it('keeps the submitted scope even if the selection changes before the assistant is created', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    await store.sendMessage(conv.id, 'lasers', undefined, () => {
      conv.documentIds.splice(0, 1, 'q')
    })
    expect(conv.messages[1].sources?.map(source => source.documentId)).toEqual(['p'])
    expect(conv.documentIds).toEqual(['q'])
  })

  it.each(['retryMessage', 'continueMessage'] as const)('%s restores the original scope after reload and ignores later turns', async action => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    mockCompletion('First [S2]')
    await store.sendMessage(conv.id, 'lasers')
    await store.syncDocumentIds(conv.id, ['q'])
    mockCompletion('Other paper answer')
    await store.sendMessage(conv.id, 'later question')

    // Rebuild the messages from the actual writes. The scope must survive a fresh store.
    const messages = vi.mocked(window.db.chat.addMessage).mock.calls.map(([row]) => {
      const saved = { ...row, sources: [] }
      for (const [id, patch] of vi.mocked(window.db.chat.updateMessage).mock.calls) {
        if (id === row.id) Object.assign(saved, patch)
      }
      return saved
    })
    expect(JSON.parse(messages[1].context!)).toMatchObject({ documentIds: ['p'] })
    vi.mocked(window.db.chat.listConversations).mockResolvedValueOnce([{ ...conv, messages }])
    setActivePinia(createPinia())
    useChatStore().chatProfile.apiKey = 'test'
    const restored = useChatStore()
    await restored.init()
    const conversation = restored.conversations[0]
    const target = conversation.messages[1]
    mockCompletion('New [S2]')
    vi.mocked(window.db.document.get).mockClear()
    await restored[action](conv.id, target.id)

    expect(window.db.document.get).not.toHaveBeenCalledWith('q')
    const body = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)
    expect(body.messages[0].content).toContain('[Paper: Paper A]')
    expect(JSON.stringify(body.messages)).not.toMatch(/Paper B|later question|Other paper answer/)
    expect(target.sources?.map(source => source.documentId)).toEqual(['p'])
    expect(target.content).toContain('paper-source:p:')
    expect(conversation.documentIds).toEqual(['q'])
    expect(conversation.messages[3].content).toBe('Other paper answer')
  })

  it('retries a failed multi-paper run with all original PDFs even without any saved sources', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p', 'q'])
    mockCompletion('No evidence', [])
    await expect(store.sendMessage(conv.id, 'lasers')).rejects.toThrow('未找到可引用的论文证据')
    const target = conv.messages[1]
    const placeholder = vi.mocked(window.db.chat.addMessage).mock.calls[1][0]
    expect(JSON.parse(placeholder.context!)).toMatchObject({ documentIds: ['p', 'q'] })
    await store.syncDocumentIds(conv.id, [])
    mockCompletion('Answer')
    await store.retryMessage(conv.id, target.id)
    expect(target.sources?.map(source => source.documentId)).toEqual(['p', 'q'])
  })

  it.each(['retryMessage', 'continueMessage'] as const)('%s refuses a partially deleted scope without changing the answer', async action => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p', 'q'])
    await store.sendMessage(conv.id, 'lasers')
    const target = conv.messages[1]
    await store.syncDocumentIds(conv.id, ['q'])
    vi.mocked(window.db.document.get).mockResolvedValueOnce(null)
    vi.mocked(window.db.chat.updateMessage).mockClear()
    vi.mocked(fetch).mockClear()
    await expect(store[action](conv.id, target.id)).rejects.toThrow(/原.*论文.*删除/)
    expect(window.db.chat.updateMessage).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(target).toMatchObject({ content: 'Answer', runStatus: 'completed' })
  })

  it.each([undefined, 'Selected evidence'])('preserves an empty scope after selecting a paper (context %s)', async context => {
    const store = useChatStore()
    const conv = await store.newConversation('t', [])
    await store.sendMessage(conv.id, 'question', context)
    await store.syncDocumentIds(conv.id, ['q'])
    vi.mocked(window.db.document.get).mockClear()
    await store.retryMessage(conv.id, conv.messages[1].id)
    await store.continueMessage(conv.id, conv.messages[1].id)
    expect(window.db.document.get).not.toHaveBeenCalled()
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
    const body = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)
    if (context) expect(body.messages[0].content).toContain(context)
  })

  it('recovers old answers from their saved sources instead of the current selection', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['q'])
    conv.messages.push(
      { id: 'u', role: 'user', content: 'lasers', timestamp: 1 },
      {
        id: 'a', role: 'assistant', content: 'First', timestamp: 2,
        sources: [{ documentId: 'p', label: 'p1' }, { documentId: 'p', label: 'p2' }],
      },
    )
    await store.retryMessage(conv.id, 'a')
    expect(conv.messages[1].sources?.map(source => source.documentId)).toEqual(['p'])
    expect(JSON.parse(conv.messages[1].context!)).toMatchObject({ documentIds: ['p'] })
  })

  it.each([
    { context: '', sources: [] },
    { context: '', sources: [{ label: 'Deleted' }, { label: 'Surviving', documentId: 'q' }] },
    { context: '{"kind":"paper-qa","documentIds":null}', sources: [] },
  ])('stops when historical scope is missing, incomplete or damaged ($context, $sources)', async ({ context, sources }) => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['q'])
    conv.messages.push(
      { id: 'u', role: 'user', content: 'lasers', timestamp: 1 },
      { id: 'a', role: 'assistant', content: 'First', timestamp: 2, context, sources },
    )
    await expect(store.continueMessage(conv.id, 'a')).rejects.toThrow('论文范围')
    expect(fetch).not.toHaveBeenCalled()
    expect(window.db.chat.updateMessage).not.toHaveBeenCalled()
  })

  it('saves a retryable failure without streaming when all selected papers lack evidence', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p', 'q'])
    mockCompletion('Unsupported answer', [])

    await expect(store.sendMessage(conv.id, 'lasers')).rejects.toThrow('未找到可引用的论文证据')

    expect(vi.mocked(fetch).mock.calls.some(([, init]) => JSON.parse(init!.body as string).stream)).toBe(false)
    const target = conv.messages.at(-1)!
    expect(target).toMatchObject({ runStatus: 'failed', error: expect.stringContaining('所选论文'), content: '' })
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(target.id, expect.objectContaining({
      runStatus: 'failed', error: target.error,
    }))
  })
  it('rejects an answer containing only invalid citations on send and retry, then recovers in place', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    mockCompletion('[S999]')
    await expect(store.sendMessage(conv.id, 'lasers')).rejects.toThrow('有效回答')
    const target = conv.messages.at(-1)!
    expect(target).toMatchObject({ content: '', runStatus: 'failed', error: expect.stringContaining('重试'), streaming: false })
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(target.id, expect.objectContaining({
      content: '', runStatus: 'failed', error: target.error,
    }))

    mockCompletion([' 【S999、s998】', '\n[fake](paper-source:other:3) '])
    await expect(store.retryMessage(conv.id, target.id)).rejects.toThrow('有效回答')
    expect(target).toMatchObject({ content: '', runStatus: 'failed', error: expect.stringContaining('重试') })
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(target.id, expect.objectContaining({
      content: '', runStatus: 'failed', error: target.error,
    }))
    expect(window.db.chat.updateMessage).not.toHaveBeenCalledWith(target.id, expect.objectContaining({ runStatus: 'completed' }))

    mockCompletion(['[S999]', 'Answer [S2]'])
    await store.retryMessage(conv.id, target.id)
    expect(conv.messages).toHaveLength(2)
    expect(target).toMatchObject({ runStatus: 'completed', content: expect.stringContaining('Answer [p2]'), error: '' })
  })
  it('fails an empty continuation after cleaning and preserves the previous answer and sources', async () => {
    const store = useChatStore()
    const conv = await store.newConversation('t', ['p'])
    mockCompletion('Answer [S2]')
    const previous = await store.sendMessage(conv.id, 'lasers')
    const target = conv.messages.at(-1)!
    const sources = target.sources
    vi.mocked(window.db.chat.updateMessage).mockClear()
    mockCompletion(['\n[S', '999] '], 'Our method uses lasers.')

    await expect(store.continueMessage(conv.id, target.id)).rejects.toThrow('有效回答')

    expect(target).toMatchObject({ content: previous, sources, runStatus: 'failed', error: expect.stringContaining('重试') })
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(target.id, expect.objectContaining({
      content: previous, runStatus: 'failed', error: target.error,
    }))
    expect(window.db.chat.updateMessage).not.toHaveBeenCalledWith(target.id, expect.objectContaining({ runStatus: 'completed' }))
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
    await store.syncDocumentIds(conv.id, ['q'])
    vi.mocked(window.db.document.get).mockClear()
    await store.retryMessage(conv.id, conv.messages[1].id)
    expect(window.db.document.get).toHaveBeenCalledWith('p')
    expect(window.db.document.get).not.toHaveBeenCalledWith('q')
    const body = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)
    expect(body.messages[0].content).toContain('Selected evidence')
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
    expect(conv.messages.at(-1)!.content).toBe('Answer')
  })
})

it('waits for the in-flight SAG2 build before forcing a fresh index', async () => {
  let release!: () => void
  vi.mocked(extractPdfAnalysis).mockImplementationOnce(source => new Promise(resolve => {
    release = () => resolve(analysisFromExtractedPdf(source, ek5Doc))
  }))
  const service = createSag2Store()
  const initial = service.load('p')
  await vi.waitFor(() => expect(extractPdfAnalysis).toHaveBeenCalledTimes(1))
  const forced = service.load('p', true)
  expect(window.db.document.readPdfSource).toHaveBeenCalledTimes(1)
  release()
  const [first, rebuilt] = await Promise.all([initial, forced])
  expect(rebuilt.index).not.toBe(first.index)
  expect(extractPdfAnalysis).toHaveBeenCalledTimes(2)
  expect(window.db.index.set).toHaveBeenCalledTimes(2)
})

it('keeps sources bound to the submitted paper selection while indexing is pending', async () => {
  let release!: () => void
  vi.mocked(extractPdfAnalysis).mockImplementationOnce(source => new Promise(resolve => {
    release = () => resolve(analysisFromExtractedPdf(source, ek5Doc))
  }))
  const store = useChatStore()
  const conv = await store.newConversation('t', ['p'])
  const collecting = store.collectIndexedPapers(conv)
  await vi.waitFor(() => expect(extractPdfAnalysis).toHaveBeenCalledTimes(1))
  await store.syncDocumentIds(conv.id, ['q'])
  release()
  const result = await collecting
  expect(result.documentIds).toEqual(['p'])
  expect(result.papers[0].sag2!.paperId).toBe('p')
})

it('reports per-paper progress for the current run and clears it on completion', async () => {
  const pending = Promise.withResolvers<void>()
  vi.mocked(extractPdfAnalysis).mockImplementationOnce(async source => {
    await pending.promise
    return analysisFromExtractedPdf(source, ek5Doc)
  })
  mockCompletion('Answer')
  const store = useChatStore()
  const conv = await store.newConversation('t', ['p', 'q'])
  const answer = store.sendMessage(conv.id, 'lasers')
  await vi.waitFor(() => expect(store.runProgress.get(conv.id)?.label).toContain('1/2'))
  pending.resolve()
  await answer
  expect(store.runProgress.has(conv.id)).toBe(false)
})
