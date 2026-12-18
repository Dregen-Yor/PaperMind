vi.mock('../utils/pdfAnalysisExtractor', () => ({
  extractPdfAnalysis: vi.fn(async source => (await import('./fixtures/pdfAnalysis')).analysisFromExtractedPdf(source, (await import('./fixtures/ek5')).ek5Doc)),
}))
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ default: {}, GlobalWorkerOptions: { workerSrc: '' } }))

import { useChatStore } from '../stores/chat'
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import { buildSag2Document } from '../utils/sag2/index'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'

const mockDb = () => (globalThis as any).mockDb
const llm = (content: string) => ({
  ok: true,
  json: () => Promise.resolve({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
})
/** 生成阶段自 T5（#6）起走流式：回答请求按 OpenAI 兼容 SSE 返回，打分仍是 JSON。 */
const sse = (content: string) => {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
  return { ok: true, status: 200, body: new Response(body).body }
}
const INDEX_JSON = JSON.stringify({
  title: 'R', nodeId: 'root', startPage: 0, endPage: 3, summary: '',
  nodes: [
    { title: 'A', nodeId: '0', startPage: 0, endPage: 1, summary: 'a', nodes: [] },
    { title: 'B', nodeId: '1', startPage: 2, endPage: 3, summary: 'b', nodes: [] },
  ],
})

describe('来源芯片与跳转一致性（#1）', () => {
  beforeEach(() => {
    vi.mocked(window.db.document.readPdfSource).mockResolvedValue('PDF')
    vi.mocked(window.db.document.list).mockResolvedValue([])
    setActivePinia(createPinia())
    useChatStore().chatProfile.apiKey = 'test'
    mockDb().chat.listConversations.mockResolvedValue([])
    mockDb().chat.addMessage.mockClear()
    mockDb().settings.get.mockResolvedValue(null)
    mockDb().index.list.mockResolvedValue(['p1'])
    mockDb().index.get.mockResolvedValue({ indexJson: INDEX_JSON, pagesJson: JSON.stringify(['p0', 'p1', 'p2', 'p3']) })
  })

  it('芯片文本页区间与 startPage 一致，且带 documentId', async () => {
    global.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (body.stream) return sse('答案')
      const prompt: string = body.messages.at(-1).content
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return llm('{"standaloneQuery":"问题","lexicalVariants":["lasers","results"]}')
      }
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; text: string }> }
      const target = payload.candidates?.find(c => c.text.includes('Lasers succeed.')) ?? payload.candidates?.[0]
      return llm(JSON.stringify({ selectedIds: target ? [target.id] : [], sufficient: true, bridgeTerms: [] }))
    }) as any
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('t', ['p1'])
    await store.sendMessage(conv.id, '问题')

    const assistant = conv.messages.find(m => m.role === 'assistant')!
    expect(assistant.sources!.length).toBeGreaterThan(0)
    for (const ref of assistant.sources!) {
      const match = /第 (\d+)/.exec(ref.label)
      if (match && ref.startPage !== undefined) expect(Number(match[1])).toBe(ref.startPage + 1)
      expect(ref.documentId).toBe('p1')
      expect(typeof ref.endPage).toBe('number')
    }
  })

  it('检索无来源时不产生任何芯片数据', async () => {
    global.fetch = vi.fn().mockResolvedValue(sse('答案')) as any
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('t', []) // 未选论文 → 无来源
    await store.sendMessage(conv.id, '问题')
    expect(conv.messages.find(m => m.role === 'assistant')!.sources).toBeUndefined()
  })

  it('stores one source when several retrieved passages share a section and page', async () => {
    const base = analysisFromExtractedPdf({ documentId: 'p1', sourceHash: 'a'.repeat(64) }, {
      pages: ['Abstract\nFirst abstract paragraph reports laser results.'],
      layoutLines: [],
      outline: [{ id: 'abstract', title: 'Abstract', page: 0, children: [] }],
    })
    const analysis = {
      ...base,
      structure: {
        ...base.structure,
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading' as const, text: 'Abstract', memberIds: ['m0'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.10 }, kind: 'paragraph' as const, paragraphId: 'P1', text: 'First abstract paragraph reports laser results.', memberIds: ['m1'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.28, width: 0.8, height: 0.10 }, kind: 'paragraph' as const, paragraphId: 'P2', text: 'Second abstract paragraph confirms 95% accuracy.', memberIds: ['m2'] },
        ],
      },
    }
    const { index } = buildSag2Document(analysis)
    const unitIds = index.hierarchy!.units.map(u => u.id)
    expect(unitIds.length).toBeGreaterThanOrEqual(2)
    vi.mocked(extractPdfAnalysis).mockImplementationOnce(async () => analysis)
    global.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (body.stream) return sse('答案')
      const prompt: string = body.messages.at(-1).content
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return llm('{"standaloneQuery":"问题","lexicalVariants":["abstract","laser"]}')
      }
      return llm(JSON.stringify({ selectedIds: unitIds, sufficient: true, bridgeTerms: [] }))
    }) as any
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('t', ['p1'])
    await store.sendMessage(conv.id, '问题')

    const assistant = conv.messages.at(-1)!
    const sources = [{ label: 'Abstract · 第 1 页', documentId: 'p1', startPage: 0, endPage: 0 }]
    expect(assistant.sources).toEqual(sources)
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(assistant.id, expect.objectContaining({ sources }))
  })
})
