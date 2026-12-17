import { MULTIMODAL_PDF_PARSER_KEY } from '../utils/multimodalPdfSummary'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: { workerSrc: '' } }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn().mockRejectedValue(new Error('offline test')) }))
vi.mock('../utils/pdfAnalysisExtractor', () => ({
  extractPdfAnalysis: vi.fn(),
}))
vi.mock('../utils/visualSummaryPdf', async original => ({
  ...await original<typeof import('../utils/visualSummaryPdf')>(),
  renderFullPdfImages: vi.fn().mockResolvedValue([
    { page: 0, width: 640, height: 1280, data: 'data:image/jpeg;base64,/9j/' },
  ]),
}))
vi.mock('../utils/visualSummary', async original => ({ ...await original<object>(), hashVisualSource: vi.fn().mockResolvedValue('visual-test-hash') }))

import { useVisualSummaryStore } from '../stores/visualSummary'
import { useChatStore } from '../stores/chat'
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import { renderFullPdfImages } from '../utils/visualSummaryPdf'
import type { PaperAbstractReport } from '../utils/paperAbstract'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'

const db = () => (globalThis as any).mockDb
const response = (content: string, reason = 'stop') => ({ ok: true, json: async () => ({ choices: [{ message: { content }, finish_reason: reason }] }) })

beforeEach(() => {
  setActivePinia(createPinia())
  vi.mocked(extractPdfAnalysis).mockReset().mockImplementation(async source =>
    analysisFromExtractedPdf(source, { pages: ['Original evidence'], layoutLines: [], outline: [] }))
  vi.mocked(renderFullPdfImages).mockClear()
  db().documentStructure.get.mockReset().mockResolvedValue(null)
  db().documentStructure.put.mockReset().mockResolvedValue(undefined)
  db().document.readPdfSource.mockClear().mockResolvedValue('YQ==')
  db().documentSummary.saveAsset.mockClear()
  db().documentSummary.get.mockReset().mockResolvedValue(null)
  db().documentSummary.save.mockReset().mockResolvedValue({})
  db().settings.get.mockResolvedValue(null)
  db().chat.listConversations.mockResolvedValue([])
  db().index.list.mockResolvedValue([])
  db().document.get.mockImplementation(async (id: string) => ({ id, type: 'pdf', knowledgeBaseId: 'default', title: 'A paper', creators: [], description: '', year: 0, tags: [], status: 'unread', sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0 }))
  db().paperAbstract.get.mockReset().mockResolvedValue(null)
  db().paperAbstract.save.mockReset().mockImplementation(async (report: Omit<PaperAbstractReport, 'updatedAt'>) => ({ ...report, updatedAt: 1 }))
  db().chat.addMessage.mockClear()

})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('paper summary tab generation', () => {
  it('starts a fresh quick summary after a full one without continuing or returning the wrong mode', async () => {
    const saved = { documentId: 'paper', content: 'Old report', sources: [], truncated: false, updatedAt: 1 }
    db().paperAbstract.get.mockResolvedValue(saved)
    const store = useChatStore()
    await store.updateProfile('default', { apiKey: 'test', model: 'summary-model' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(JSON.stringify({
      overview: '短报告', motivation: '难点', methodTitle: '方法', approach: '方法说明',
      evidenceTitle: '验证', setup: '实验条件', evidence: '结果说明', takeawayTitle: '结论', takeaway: '适用范围',
    }))))
    const result = await store.generatePaperAbstract('paper', false, 'quick')
    expect(result.content).toContain('短报告')
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(db().paperAbstract.save.mock.calls[0][1].payload)).toMatchObject({ mode: 'quick', truncated: false })
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).not.toHaveProperty('thinking')
  })

  it.each([
    { action: '生成', saved: false, force: false },
    { action: '重新生成', saved: true, force: true },
    { action: '续写', saved: true, force: false },
  ])('blocks $action with missing credentials before PDF preparation', async ({ saved, force }) => {
    const report = { documentId: 'paper', content: 'Old report', sources: [], truncated: !force, updatedAt: 1 }
    if (saved) {
      db().paperAbstract.get.mockResolvedValue(report)
      db().documentSummary.get.mockResolvedValue({ sourceHash: 'visual-test-hash', payload: JSON.stringify(report) })
    }
    const store = useChatStore()
    const generate = vi.spyOn(useVisualSummaryStore(), 'generatePaper')
    vi.stubGlobal('fetch', vi.fn())
    await expect(store.generatePaperAbstract('paper', force)).rejects.toThrow('API Key')
    expect(store.paperAbstractStates.paper).toMatchObject({ generating: false, report: saved ? report : null })
    expect(generate).not.toHaveBeenCalled()
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(renderFullPdfImages).not.toHaveBeenCalled()
    expect(window.db.documentSummary.saveAsset).not.toHaveBeenCalled()
    expect(window.db.paperAbstract.save).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the selected summary destination through cache reads and PDF preparation', async () => {
    const store = useChatStore()
    await store.updateProfile('default', { model: 'first', apiKey: 'first-key', baseUrl: 'https://first.example/v1' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response('Result')))
    const pending = store.generatePaperAbstract('paper')
    Object.assign(store.chatProfile, { model: 'other', apiKey: 'other-key', baseUrl: 'https://other.example/v1' })
    expect(JSON.stringify(store.paperAbstractStates.paper)).not.toContain('first.example')
    await pending
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://first.example/v1/chat/completions', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer first-key' }),
    }))
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).model).toBe('first')
    expect(JSON.stringify(store.paperAbstractStates.paper)).not.toContain('first-key')
    expect(JSON.stringify(db().documentSummary.save.mock.calls)).not.toContain('first-key')
  })

  it('uses a saved report without rendering the PDF or calling the model', async () => {
    vi.stubGlobal('fetch', vi.fn())
    const saved = { documentId: 'paper', content: '# Cached', sources: [], truncated: false, updatedAt: 1 }
    db().paperAbstract.get.mockResolvedValue(saved)
    const store = useChatStore()
    await store.init()
    expect(await store.generatePaperAbstract('paper')).toEqual(saved)
    expect(renderFullPdfImages).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(db().paperAbstract.save).not.toHaveBeenCalled()
  })

  it('regenerates a saved report when explicitly requested', async () => {
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: '# Old report', sources: [], truncated: false, updatedAt: 1 })
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn().mockResolvedValue(response('## New report'))
    const result = await store.generatePaperAbstract('paper', true)
    expect(result.content).toContain('New report')
    expect(result.content).not.toContain('Old report')
    expect(renderFullPdfImages).toHaveBeenCalledOnce()
    expect(global.fetch).toHaveBeenCalledOnce()
  })

  it('reads parsed materials on demand and saves a report without creating a chat message', async () => {
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn().mockResolvedValue(response('## 解读\nEvidence {{cite:text-1}}'))
    const result = await store.generatePaperAbstract('paper')
    expect(result.content).toContain('Evidence')
    expect(renderFullPdfImages).toHaveBeenCalledWith('YQ==', 1, expect.any(Function), expect.any(AbortSignal))
    const [, request] = vi.mocked(fetch).mock.calls[0]
    const body = JSON.parse(request!.body as string)
    expect(body.messages[1].content).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/' } })
    expect(body.messages[1].content[0].text).toContain('Original evidence')
    expect(global.fetch).toHaveBeenCalledOnce()
    expect(db().paperAbstract.save).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'paper', truncated: false }),
      expect.objectContaining({ sourceHash: 'visual-test-hash', payload: expect.any(String) }))
    expect(db().chat.addMessage).not.toHaveBeenCalled()
    expect(store.abstractProgress['paper-abstract:paper']).toBeUndefined()
  })

  it('does not reuse a native report after the original PDF changes', async () => {
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: '# Stale source', sources: [], truncated: false, updatedAt: 1 })
    const nativeGet = db().documentSummary.get.getMockImplementation()
    db().documentSummary.get.mockImplementation(async (kind: string, id: string, slot: string) => slot === 'report'
      ? { sourceHash: 'old-source-hash', payload: JSON.stringify({ content: '# Stale source', sourceHash: 'old-source-hash', truncated: false }) }
      : nativeGet(kind, id, slot))
    const store = useChatStore(); await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn().mockResolvedValue(response('# Updated source'))
    expect((await store.generatePaperAbstract('paper')).content).toBe('# Updated source')
    expect(global.fetch).toHaveBeenCalledOnce()
  })
  it('stops before a pending cache read can start a new model job', async () => {
    let finishCache!: (value: null) => void
    db().paperAbstract.get.mockImplementationOnce(() => new Promise(resolve => { finishCache = resolve }))
    const store = useChatStore(); await store.init()
    const generate = vi.spyOn(useVisualSummaryStore(), 'generatePaper')
    const job = store.generatePaperAbstract('paper')
    const cancelled = expect(job).rejects.toThrow(/取消|停止/)
    await vi.waitFor(() => expect(finishCache).toBeTypeOf('function'))
    store.stopPaperAbstract('paper')
    finishCache(null)
    await cancelled
    expect(generate).not.toHaveBeenCalled()
    expect(db().paperAbstract.save).not.toHaveBeenCalled()
    expect(store.paperAbstractStates.paper.generating).toBe(false)
  })
  it('keeps the full native report for continuation, then reuses the completed cache', async () => {
    const full = '# ORIGINAL OPENING\n' + 'Historical evidence. '.repeat(700)
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn().mockResolvedValueOnce(response(full, 'length')).mockResolvedValueOnce(response('New ending'))
    const first = await store.generatePaperAbstract('paper')
    db().paperAbstract.get.mockResolvedValue(first)
    db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) =>
      slot === 'report' ? db().paperAbstract.save.mock.calls.at(-1)[1] : null)
    const result = await store.generatePaperAbstract('paper')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string).messages[2].content).toBe(full)
    expect(result.content).toBe(full + '\n\nNew ending')
    expect(JSON.parse(db().paperAbstract.save.mock.calls[1][1].payload).content).toBe(result.content)
    db().paperAbstract.get.mockResolvedValue(result)
    expect((await store.generatePaperAbstract('paper')).content).toBe(result.content)
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('requires regeneration before sending any historical partial report', async () => {
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: 'Legacy', sources: [], truncated: true, updatedAt: 1 })
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn()
    await expect(store.generatePaperAbstract('paper')).rejects.toThrow('重新生成')
    expect(fetch).not.toHaveBeenCalled()
    expect(db().paperAbstract.save).not.toHaveBeenCalled()
  })
  it('keeps a visible partial report and requests regeneration when its PDF changes', async () => {
    const partial = { documentId: 'paper', content: '# Earlier PDF', sources: [], truncated: true, updatedAt: 1 }
    db().paperAbstract.get.mockResolvedValue(partial)
    db().documentSummary.get.mockResolvedValue({ sourceHash: 'old-source', payload: JSON.stringify(partial) })
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn()
    await expect(store.generatePaperAbstract('paper')).rejects.toThrow('重新生成')
    expect(store.paperAbstractStates.paper).toMatchObject({ regenerationRequired: true, report: partial })
    expect(renderFullPdfImages).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(db().paperAbstract.save).not.toHaveBeenCalled()
  })
  it('keeps a partial cache intact when continuation fails', async () => {
    const partial = { documentId: 'paper', content: '# Beginning', sources: [], truncated: true, updatedAt: 1 }
    db().paperAbstract.get.mockResolvedValue(partial)
    db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'report'
      ? { sourceHash: 'visual-test-hash', payload: JSON.stringify({
        sourceHash: 'visual-test-hash', catalogHash: 'visual-test-hash', parserKey: MULTIMODAL_PDF_PARSER_KEY,
        content: partial.content, modelContent: partial.content, truncated: true,
      }) } : null)
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'summary-model' })
    global.fetch = vi.fn().mockRejectedValue(new Error('model unavailable'))
    await expect(store.generatePaperAbstract('paper')).rejects.toThrow('model unavailable')
    expect(db().paperAbstract.save).not.toHaveBeenCalled()
  })
})
