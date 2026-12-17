import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
vi.mock('../utils/parsedSummary', async original => {
  const actual = await original<typeof import('../utils/parsedSummary')>()
  return { ...actual, parsedSummaryFingerprint: vi.fn(actual.parsedSummaryFingerprint), requestParsedSummary: vi.fn() }
})
vi.mock('../utils/pdfAnalysisExtractor', () => ({
  extractPdfAnalysis: vi.fn(),
}))
vi.mock('../utils/visualSummaryPdf', async original => ({
  ...await original<typeof import('../utils/visualSummaryPdf')>(), renderFullPdfImages: vi.fn(), renderPdfRegions: vi.fn(),
}))
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import { renderFullPdfImages, renderPdfRegions } from '../utils/visualSummaryPdf'
import { parsedSummaryFingerprint, requestParsedSummary } from '../utils/parsedSummary'
import { useVisualSummaryStore } from '../stores/visualSummary'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'
import { PDF_STRUCTURE_VERSION } from '../types/pdfAnalysisCache'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'
const input = { kind: 'paper' as const, sourceId: 'p', title: 'paper', sourceHash: 'hash', parserKey: 'parser',
  document: { version: 1 as const, warnings: [], items: [{ id: 'text-1', kind: 'text' as const, text: 'Full source', caption: '', pages: [0], regions: [], images: [] }] } }
const profile = { id: 'p', name: '', provider: 'openai' as const, model: 'model', apiKey: 'key', baseUrl: 'https://test', temperature: 1, maxTokens: 0, topK: 0, systemPrompt: '' }
beforeEach(() => {
  setActivePinia(createPinia())
  vi.mocked(requestParsedSummary).mockReset().mockResolvedValue({ content: '# Result', truncated: false, usage: null, elapsedMs: 1 })
  const db = window.db
  vi.mocked(db.document.readPdfSource).mockReset().mockResolvedValue('YQ==')
  vi.mocked(db.documentSummary.get).mockReset().mockResolvedValue(null)
  vi.mocked(db.documentSummary.save).mockReset().mockImplementation(async row => ({ ...row, updatedAt: 1 }))
  vi.mocked(db.documentSummary.saveAsset).mockReset().mockResolvedValue('a'.repeat(64))
  vi.mocked(db.documentStructure.get).mockReset().mockResolvedValue(null)
  vi.mocked(db.documentStructure.put).mockReset().mockResolvedValue(undefined)
  vi.mocked(extractPdfAnalysis).mockReset().mockImplementation(async source =>
    analysisFromExtractedPdf(source, { pages: ['Full source'], layoutLines: [], outline: [] }))
  vi.mocked(renderFullPdfImages).mockReset().mockResolvedValue([
    { page: 0, width: 640, height: 1280, data: 'data:image/jpeg;base64,/9j/' },
  ])
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('parsed material summaries', () => {
  it('generates from complete structured material in one call and reuses the report', async () => {
    const store = useVisualSummaryStore()
    expect(await store.generate(input, profile)).toMatchObject({ content: '# Result' })
    expect(await store.generate(input, profile)).toMatchObject({ content: '# Result' })
    expect(requestParsedSummary).toHaveBeenCalledTimes(1)
    expect(vi.mocked(requestParsedSummary).mock.calls[0][0].document.items[0].text).toBe('Full source')
    expect(window.db.documentSummary.save).toHaveBeenCalledWith(expect.objectContaining({ slot: 'report', sourceHash: 'hash' }))
  })
  it('renders the PDF once for concurrent preparations without a model request', async () => {
    const store = useVisualSummaryStore()
    await Promise.all([store.preparePaper('p', profile), store.preparePaper('p', profile)])
    expect(window.db.document.readPdfSource).toHaveBeenCalledOnce()
    expect(renderFullPdfImages).toHaveBeenCalledOnce()
    expect(window.db.documentSummary.saveAsset).not.toHaveBeenCalled()
    expect(requestParsedSummary).not.toHaveBeenCalled()
    expect(store.states['paper:p'].preparing).toBe(false)
  })

  it.each([
    [{ provider: 'anthropic' }, /OpenAI/],
    [{ provider: 'ollama' }, /OpenAI/],
    [{ apiKey: '  ' }, /API Key/],
    [{ apiKey: 'malformed\nkey' }, /API Key/],
    [{ model: ' ' }, /模型/],
    [{ baseUrl: '' }, /地址/],
    [{ baseUrl: 'http://remote.example/v1' }, /HTTPS/],
    [{ baseUrl: 'https://user:password@model.example/v1' }, /凭据/],
    [{ baseUrl: 'https://model.example/v1?token=test' }, /查询参数/],
    [{ baseUrl: 'https://model.example/v1#fragment' }, /片段/],
  ] as const)('rejects %j before PDF access, page rendering or asset writes', async (change, reason) => {
    const store = useVisualSummaryStore()
    const selected = { ...profile, ...change }
    await expect(store.preparePaper('p', selected)).rejects.toThrow(reason)
    await expect(store.generatePaper('p', selected)).rejects.toThrow(reason)
    expect(store.states['paper:p']).toMatchObject({ preparing: false, generating: false, error: expect.stringMatching(reason) })
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(renderFullPdfImages).not.toHaveBeenCalled()
    expect(window.db.documentSummary.saveAsset).not.toHaveBeenCalled()
    expect(window.db.documentSummary.save).not.toHaveBeenCalled()
    expect(requestParsedSummary).not.toHaveBeenCalled()
  })

  it('uses the profile checked at the start even if it is edited during PDF preparation', async () => {
    const store = useVisualSummaryStore()
    const selected = { ...profile }
    vi.mocked(renderFullPdfImages).mockImplementationOnce(async () => {
      Object.assign(selected, { baseUrl: 'https://next.example', model: 'next', apiKey: 'next-key' })
      return [{ page: 0, width: 640, height: 1280, data: 'data:image/jpeg;base64,/9j/' }]
    })
    await store.generatePaper('p', selected)
    expect(vi.mocked(requestParsedSummary).mock.calls[0][1]).toEqual(profile)
  })

  it('rejects an incompatible caller without joining or interrupting another preparation', async () => {
    const store = useVisualSummaryStore()
    const pages = Promise.withResolvers<Awaited<ReturnType<typeof renderFullPdfImages>>>()
    vi.mocked(renderFullPdfImages).mockReturnValueOnce(pages.promise)
    const pending = store.generatePaper('p', profile)
    await flushPromises()
    await expect(store.generatePaper('p', { ...profile, provider: 'ollama' })).rejects.toThrow('OpenAI')
    expect(store.states['paper:p']).toMatchObject({ preparing: true, error: '' })
    pages.resolve([{ page: 0, width: 640, height: 1280, data: 'data:image/jpeg;base64,/9j/' }])
    await expect(pending).resolves.toMatchObject({ content: '# Result' })
    expect(renderFullPdfImages).toHaveBeenCalledOnce()
    expect(requestParsedSummary).toHaveBeenCalledOnce()
  })

  it('continues split references across reloads using the original model output and current catalog', async () => {
    const whole = 'a'.repeat(64)
    const image = 'b'.repeat(64)
    const modelResult = { usage: null, elapsedMs: 50 }
    const jpeg = 'data:image/jpeg;base64,/9j/'
    vi.mocked(extractPdfAnalysis).mockImplementation(async source => {
      const parsed = pdfLayoutDocument({ ...source, hashInput: 'bytes' }, [{
        page: 0, width: 640, height: 1280, rotation: 0, warnings: [], elements: [
          { id: 'a', kind: 'image', box: { x: 0.1, y: 0.1, width: 0.4, height: 0.2 } },
          { id: 'c', kind: 'text', text: 'Figure 2: Comparison.', fontSize: 12, box: { x: 0.1, y: 0.32, width: 0.4, height: 0.012 } },
        ],
      }])
      return {
        ...source, extractionVersion: parsed.extractionVersion, structureVersion: PDF_STRUCTURE_VERSION,
        pageCount: 1, outline: [], structure: analyzePdfDocument(parsed),
      }
    })
    vi.mocked(renderFullPdfImages).mockResolvedValue([{ page: 0, width: 640, height: 1280, data: jpeg }])
    vi.mocked(renderPdfRegions).mockReset().mockImplementation(async (_, regions, onImage) => {
      for (const { id } of regions) await onImage(id, jpeg)
    })
    const api = window.db.documentSummary
    const publish = vi.mocked(window.db.paperAbstract.save).mockClear()
    vi.mocked(api.saveAsset).mockResolvedValueOnce(image)
    vi.mocked(api.readAsset).mockReset().mockResolvedValueOnce(jpeg)
    const raw = '![图](figure:F1)\n\n![外图](asset:' + whole + ')\n\n![第二次](figu'
    vi.mocked(requestParsedSummary).mockResolvedValueOnce({ ...modelResult, content: raw, truncated: true })
      .mockResolvedValueOnce({ ...modelResult, content: 're:F1)', truncated: false })
    const first = await useVisualSummaryStore().generatePaper('p', profile)
    expect(first.content).toContain('![Figure 2: Comparison.](asset:' + image + ')')
    expect(first.content).toContain('[图片不可用：外图]')
    expect(first.truncated).toBe(true)
    const native = publish.mock.calls[0][1]!
    expect(JSON.parse(native.payload)).toMatchObject({ modelContent: raw, objectAssets: [{ id: 'F1', assetId: image }] })
    vi.mocked(api.get).mockImplementation(async (kind, sourceId, slot) => slot === 'report'
      ? { ...native, kind, sourceId, slot, updatedAt: 1 } : null)
    setActivePinia(createPinia())
    const reloaded = useVisualSummaryStore()
    const continued = await reloaded.generatePaper('p', profile, false, first.content)
    expect(vi.mocked(requestParsedSummary).mock.calls[1][2]).toBe(raw)
    expect(api.readAsset).toHaveBeenCalledWith(image, 'p')
    expect(renderPdfRegions).toHaveBeenCalledOnce()
    expect(continued.content.match(/asset:/g)).toHaveLength(2)
    expect(continued.content).not.toContain('figure:')
    expect(reloaded.states['paper:p'].progress).toBe('摘要已完成')
    expect(JSON.parse(publish.mock.calls[1][1]!.payload)).not.toHaveProperty('modelContent')
    expect(api.save).not.toHaveBeenCalledWith(expect.objectContaining({ slot: 'report' }))
  })

  it('never sends hidden history on generation when only a native partial report survived restore', async () => {
    const store = useVisualSummaryStore()
    const prepared = await store.preparePaper('p', profile)
    vi.mocked(window.db.documentSummary.get).mockImplementation(async (kind, sourceId, slot) => ({
      kind, sourceId, slot, updatedAt: 1, sourceHash: prepared.sourceHash,
      payload: JSON.stringify({ content: 'Hidden', modelContent: 'Undisclosed', sourceHash: prepared.sourceHash,
        truncated: true, parserKey: prepared.parserKey, catalogHash: prepared.pdf!.catalogHash }),
    }))
    const summary = await store.generate(prepared, profile)
    expect(vi.mocked(requestParsedSummary).mock.calls[0][2]).toBe('')
    expect(summary.content).toBe('# Result')
  })

  it('blocks continuation after the catalog changes before sending anything to a model', async () => {
    const store = useVisualSummaryStore()
    const prepared = await store.preparePaper('p', profile)
    vi.mocked(window.db.documentSummary.get).mockImplementation(async (kind, sourceId, slot) => ({
      kind, sourceId, slot, updatedAt: 1, sourceHash: prepared.sourceHash,
      payload: JSON.stringify({ content: 'Partial', modelContent: 'Partial', sourceHash: prepared.sourceHash,
        truncated: true, parserKey: prepared.parserKey, catalogHash: 'different' }),
    }))
    await expect(store.generate(prepared, profile, false, 'Partial')).rejects.toThrow('图表目录已变化')
    expect(requestParsedSummary).not.toHaveBeenCalled()
    expect(store.states['paper:p'].regenerationRequired).toBe(true)
  })

  it('refuses the retired web path without touching document summary persistence', async () => {
    const store = useVisualSummaryStore()
    const webInput = { ...input, kind: 'web' as const, sourceId: 'page-1' }

    await expect(store.generate(webInput, profile)).rejects.toThrow('独立的网页摘要')

    expect(window.db.documentSummary.get).not.toHaveBeenCalled()
    expect(window.db.documentSummary.save).not.toHaveBeenCalled()
    expect(window.db.documentSummary.saveAsset).not.toHaveBeenCalled()
    expect(requestParsedSummary).not.toHaveBeenCalled()
  })
  it('regenerates after model changes but does not need to reparse', async () => {
    const store = useVisualSummaryStore()
    await store.generate(input, profile)
    await store.generate(input, { ...profile, model: 'other' })
    expect(requestParsedSummary).toHaveBeenCalledTimes(2)
  })
  it('does not reuse reports from the old whole-page pipeline', async () => {
    vi.mocked(window.db.documentSummary.get).mockResolvedValue({ sourceHash: 'hash', payload: JSON.stringify({ content: 'Old result', sourceHash: 'hash', truncated: false, promptVersion: 'original-pdf-summary-v1' }) } as any)
    expect(await useVisualSummaryStore().generate(input, profile)).toMatchObject({ content: '# Result' })
    expect(requestParsedSummary).toHaveBeenCalledTimes(1)
  })
  it('keeps the full report when chat supplies only the final continuation window', async () => {
    const full = 'Original opening\n' + 'x'.repeat(10_000)
    vi.mocked(requestParsedSummary).mockResolvedValueOnce({ content: full, truncated: true, usage: null, elapsedMs: 1 })
      .mockResolvedValueOnce({ content: 'Ending', truncated: false, usage: null, elapsedMs: 1 })
    const store = useVisualSummaryStore()
    await store.generate(input, profile)
    const result = await store.generate(input, profile, false, full.slice(-9000))
    expect(result.content).toBe(full + '\n\nEnding')
    expect(result.delta).toBe('Ending')
  })
  it('preserves full partial content when the output budget changes before continuing', async () => {
    const full = '# Original opening\n' + 'x'.repeat(10_000)
    vi.mocked(requestParsedSummary).mockResolvedValueOnce({ content: full, truncated: true, usage: null, elapsedMs: 1 })
      .mockResolvedValueOnce({ content: 'Ending', truncated: false, usage: null, elapsedMs: 1 })
    const store = useVisualSummaryStore()
    await store.generate(input, { ...profile, maxTokens: 2048 })
    const result = await store.generate(input, { ...profile, maxTokens: 4096 }, false, full.slice(-9000))
    expect(result.content).toBe(full + '\n\nEnding')
    expect(vi.mocked(requestParsedSummary).mock.calls[1][2]).toBe(full)
  })
  it('serializes three distinct requests for the same document in arrival order', async () => {
    const requests: Array<{ model: string; resolve: (value: any) => void }> = []
    vi.mocked(requestParsedSummary).mockImplementation((_input, model) => new Promise(resolve => { requests.push({ model: model.model, resolve }) }))
    const store = useVisualSummaryStore()
    const first = store.generate(input, { ...profile, model: 'first' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const second = store.generate(input, { ...profile, model: 'second' })
    const third = store.generate(input, { ...profile, model: 'third' })
    await new Promise(resolve => setTimeout(resolve, 20))
    requests[0].resolve({ content: 'First', truncated: false, usage: null, elapsedMs: 1 })
    await first
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2))
    await new Promise(resolve => setTimeout(resolve, 20))
    const afterFirst = requests.map(request => request.model)
    requests[1].resolve({ content: 'Second', truncated: false, usage: null, elapsedMs: 1 })
    await second
    await vi.waitFor(() => expect(requests).toHaveLength(3))
    requests[2].resolve({ content: 'Third', truncated: false, usage: null, elapsedMs: 1 })
    await third
    expect(afterFirst).toEqual(['first', 'second'])
    expect(store.states['paper:p'].content).toBe('Third')
  })
  it('honors immediate cancellation before fingerprint calculation starts', async () => {
    const store = useVisualSummaryStore()
    const run = store.generate(input, profile)
    store.cancel('paper', 'p')
    await expect(run).rejects.toThrow(/取消/)
    expect(requestParsedSummary).not.toHaveBeenCalled()
  })
  it('cancels parsing without starting a late LLM request', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof renderFullPdfImages>>) => void
    vi.mocked(renderFullPdfImages).mockImplementation(() => new Promise(r => { resolve = r }))
    const store = useVisualSummaryStore()
    const run = store.generatePaper('p', profile)
    const failed = expect(run).rejects.toThrow(/取消/)
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    store.cancel('paper', 'p')
    resolve([])
    await failed
    expect(requestParsedSummary).not.toHaveBeenCalled()
    expect(window.db.documentSummary.saveAsset).not.toHaveBeenCalled()
    expect(store.states['paper:p'].generating).toBe(false)
  })
  it('prevents an old response from overwriting a new source version', async () => {
    let resolve!: (value: any) => void
    vi.mocked(requestParsedSummary).mockImplementationOnce(() => new Promise(r => { resolve = r }))
      .mockResolvedValue({ content: 'New result', truncated: false, usage: null, elapsedMs: 1 })
    const store = useVisualSummaryStore()
    const old = store.generate(input, profile)
    const failed = expect(old).rejects.toThrow(/取消|版本/)
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    const next = store.generate({ ...input, sourceHash: 'new' }, profile)
    resolve({ content: 'Old result', truncated: false, usage: null, elapsedMs: 1 })
    await failed
    await next
    const reports = vi.mocked(window.db.documentSummary.save).mock.calls.filter(([row]) => row.slot === 'report')
    expect(reports.map(([row]) => row.sourceHash)).toEqual(['new'])
  })
})

it('keeps request admission ordered when the first fingerprint is slower', async () => {
  let finish!: (value: string) => void
  vi.mocked(parsedSummaryFingerprint).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce('second-fingerprint')
  const store = useVisualSummaryStore()
  const first = store.generate(input, { ...profile, model: 'first' })
  const second = store.generate(input, { ...profile, model: 'second' })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await flushPromises()
  finish('first-fingerprint')
  await Promise.all([first, second])
  expect(vi.mocked(requestParsedSummary).mock.calls.map(([, selected]) => selected.model)).toEqual(['first', 'second'])
})
