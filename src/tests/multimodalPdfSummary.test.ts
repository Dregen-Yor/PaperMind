import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isParsedDocument } from '../utils/doclingDocument'
import { prepareMultimodalPdfSummary, MULTIMODAL_PDF_PARSER_KEY, type PdfSummaryContext } from '../utils/multimodalPdfSummary'
import { resolvePdfReferences } from '../utils/pdfSummaryReferences'
import { renderMarkdown } from '../utils/markdown'
import { renderPdfRegions, renderSummaryPdf } from '../utils/visualSummaryPdf'

vi.mock('../utils/visualSummaryPdf', async original => ({
  ...await original<typeof import('../utils/visualSummaryPdf')>(), renderSummaryPdf: vi.fn(), renderPdfRegions: vi.fn(),
}))

const jpeg = 'data:image/jpeg;base64,/9j/'
const full = 'a'.repeat(64)
const cropped = 'b'.repeat(64)
const source = { id: 'pdf', title: 'Paper' }
const api = window.db.documentSummary
const render = vi.mocked(renderSummaryPdf)

beforeEach(() => {
  vi.mocked(api.get).mockReset().mockResolvedValue(null)
  vi.mocked(api.save).mockClear()
  vi.mocked(api.saveAsset).mockReset().mockResolvedValue(full)
  vi.mocked(api.readAsset).mockReset().mockResolvedValue(jpeg)
  render.mockReset().mockResolvedValue([
    { page: 0, width: 640, height: 1280, text: 'Evidence', data: jpeg },
    { page: 1, width: 1280, height: 640, text: '', data: jpeg },
  ])
})

describe('local PDF summary materials', () => {
  it('pairs each page text with its whole-page asset, including image-only pages', async () => {
    const input = await prepareMultimodalPdfSummary(source, 'YQ==')
    expect(input).toMatchObject({ kind: 'paper', sourceId: 'pdf', title: 'Paper', parserKey: MULTIMODAL_PDF_PARSER_KEY })
    expect(isParsedDocument(input.document)).toBe(true)
    expect(input.document.items).toMatchObject([
      { kind: 'text', text: 'Evidence', pages: [0], images: [] },
      { kind: 'picture', pages: [0], images: [{ page: 0, assetId: full, data: jpeg }] },
      { kind: 'text', text: '', pages: [1], images: [] },
      { kind: 'picture', pages: [1], images: [{ page: 1, assetId: full, data: jpeg }] },
    ])
    expect(api.saveAsset).toHaveBeenCalledTimes(2)
    expect(api.saveAsset).toHaveBeenCalledWith('paper', 'pdf', jpeg)
    const [row] = vi.mocked(api.save).mock.calls[0]
    expect(row).toMatchObject({ slot: 'materials', sourceHash: input.sourceHash })
    expect(row.payload).not.toContain('data:image')
  })

  it('discards the fragment-based catalog and prepares a numbered formula with a text cue', async () => {
    const { sourceHash } = await prepareMultimodalPdfSummary(source, 'YQ==')
    const [saved] = vi.mocked(api.save).mock.calls[0]
    const stale = { ...JSON.parse(saved.payload), parserKey: 'structured-pdf-v2' }
    vi.mocked(api.get).mockResolvedValue({ ...saved, sourceHash, updatedAt: 1, payload: JSON.stringify(stale) })
    render.mockResolvedValueOnce([{
      page: 0, width: 800, height: 1000, text: 'p = tanh(Au) (9)', data: jpeg,
      layout: { page: 0, width: 800, height: 1000, rotation: 0, warnings: [], elements: [
        { id: 'p', kind: 'text', text: 'p = tanh(Au)', fontSize: 12, box: { x: 0.4, y: 0.6, width: 0.14, height: 0.012 } },
        { id: 'n', kind: 'text', text: '(9)', fontSize: 12, box: { x: 0.85, y: 0.6, width: 0.03, height: 0.012 } },
      ] },
    }])
    const rebuilt = await prepareMultimodalPdfSummary(source, 'YQ==')
    expect(rebuilt.pdf?.objects).toMatchObject([{ kind: 'formula', label: '(9)', formulaText: expect.stringContaining('p = tanh(Au)') }])
    expect(rebuilt.document.items[0].text).toBe('p = tanh(Au) (9)')
  })

  it.each(['source', 'parser', 'invalid catalog', 'missing asset'] as const)('hydrates matching materials and regenerates on a changed %s', async change => {
    const original = await prepareMultimodalPdfSummary(source, 'YQ==')
    const [saved] = vi.mocked(api.save).mock.calls[0]
    vi.mocked(api.get).mockResolvedValue({ ...saved, updatedAt: 1 })
    expect(await prepareMultimodalPdfSummary(source, 'YQ==')).toEqual(original)
    expect(api.readAsset).toHaveBeenCalledWith(full, source.id)
    expect(render).toHaveBeenCalledOnce()
    if (change === 'parser') {
      vi.mocked(api.get).mockResolvedValue({ ...saved, updatedAt: 1, payload: JSON.stringify({
        ...JSON.parse(saved.payload), parserKey: 'docling-summary-v1',
      }) })
    }
    if (change === 'invalid catalog') {
      vi.mocked(api.get).mockResolvedValue({ ...saved, updatedAt: 1, payload: JSON.stringify({
        ...JSON.parse(saved.payload), objects: [{ id: 'F1', kind: 'figure', page: 100, box: {} }],
      }) })
    }
    if (change === 'missing asset') vi.mocked(api.readAsset).mockResolvedValue(null)
    await prepareMultimodalPdfSummary(source, change === 'source' ? 'Yg==' : 'YQ==')
    expect(render).toHaveBeenCalledTimes(2)
  })
})

describe('catalog-bound references', () => {
  const box = { x: 0.1, y: 0.1, width: 0.4, height: 0.3 }
  const pdf: PdfSummaryContext = { base64: 'YQ==', catalogHash: 'hash', objects: [
    { id: 'F1', kind: 'figure', page: 0, box, label: 'Figure 2', caption: 'Figure 2: Result [a]', availability: 'inline', reasons: [] },
    { id: 'T1', kind: 'table', page: 0, box, label: 'Table 1', availability: 'location-only', reasons: ['partial'] },
    { id: 'E1', kind: 'formula', page: 1, box, label: '(3)', availability: 'location-only', reasons: ['formula'] },
  ] }
  beforeEach(() => {
    vi.mocked(api.saveAsset).mockResolvedValue(cropped)
    vi.mocked(renderPdfRegions).mockReset().mockImplementation(async (_, regions, onImage) => {
      for (const { id } of regions) await onImage(id, jpeg)
    })
  })

  it('renders each unique object once, with the original caption and a clickable source region', async () => {
    const result = await resolvePdfReferences('![图2](figure:F1)\n\n见 [表1](table:T1) 和 [公式3](formula:E1)。\n\n![再次引用](figure:F1)', source.id, pdf)
    expect(vi.mocked(renderPdfRegions).mock.calls[0].slice(0, 2)).toEqual([pdf.base64, [pdf.objects[0]]])
    expect(api.saveAsset).toHaveBeenCalledOnce()
    expect(result.objectAssets).toEqual([{ id: 'F1', assetId: cropped }])
    expect(result.content).toContain('[Table 1 · 第 1 页](paper-source:pdf:0:0.1,0.1,0.4,0.3:)')
    expect(result.content).toContain('[(3) · 第 2 页](paper-source:pdf:1:')
    const root = document.createElement('div')
    root.innerHTML = renderMarkdown(result.content)
    expect(root.querySelectorAll('figure img')).toHaveLength(2)
    expect(root.querySelector('figcaption .paper-evidence-label')?.textContent).toBe('Figure 2: Result [a]')
    expect(root.querySelector('figcaption .paper-source')?.getAttribute('data-region')).toBe('0.1,0.1,0.4,0.3')
  })

  it('rejects foreign and conflicting references, while leaving code examples intact', async () => {
    const result = await resolvePdfReferences([
      '![图3](figure:F1)', '![表2](figure:F1)', '![第2页](figure:F1)', '![未知](figure:F2)',
      '![错误类型](table:F1)', '![外图](https://example.org/img)', '![整页](asset:' + full + ')',
      '前面有文字 <paper-source:pdf:8:0.1,0.1,0.2,0.2:>', '![旧协议](crop://p1?box=0,0,1000,1000)', '[伪造](paper-source:elsewhere:1)',
      '`![示例](figure:F1)`',
    ].join('\n\n'), source.id, pdf)
    expect(renderPdfRegions).not.toHaveBeenCalled()
    expect(result.content.match(/图片不可用/g)).toHaveLength(8)
    expect(result.content).not.toMatch(/elsewhere|paper-source:|crop:|asset:|https:/)
    expect(result.content).toContain('`![示例](figure:F1)`')
  })

  it('rejects bare numbers conflicting with the catalog even if the formula ID is valid', async () => {
    const result = await resolvePdfReferences('[(9)](formula:E1) [9](formula:E1) [（9）](formula:E1) [(3)](formula:E1)', source.id, pdf)
    expect(result.content.match(/引用不可用/g)).toHaveLength(3)
    expect(result.content.match(/paper-source:/g)).toHaveLength(1)
  })

  it('compares appendix equation numbers including the prefix', async () => {
    const context = { ...pdf, objects: [{ ...pdf.objects[2], label: '(A.2)' }] }
    const result = await resolvePdfReferences('[公式（A.3）](formula:E1) [(B.2)](formula:E1) [公式 A.2](formula:E1)', source.id, context)
    expect(result.content.match(/引用不可用/g)).toHaveLength(2)
    expect(result.content.match(/paper-source:/g)).toHaveLength(1)
  })

  it.each([['\\[', '\\]'], ['$$', '$$']])('blocks a wrong formula following %s when its assignment identifies a different source', async (open, close) => {
    const context = { ...pdf, objects: [
      { ...pdf.objects[2], label: '(8)', formulaText: 'a = LST M (x, b) (8)' },
      { ...pdf.objects[2], label: '(9)', id: 'E2', formulaText: 'u = [a, b] m = tanh(Wu) (9)' },
    ] }
    const display = open + '\nu = [a, b],\\qquad m = \\tanh(Wu)\n' + close
    const wrong = await resolvePdfReferences(display + '\n\n对应[公式(8)](formula:E1)', source.id, context)
    expect(wrong.content).toContain(display)
    expect(wrong.content).not.toContain('paper-source:')
    expect(wrong.content).toContain('引用不可用')
    const right = await resolvePdfReferences(display + '\n\n对应[公式(9)](formula:E2)', source.id, context)
    expect(right.content).toContain('[(9) · 第 2 页](paper-source:pdf:1:')
    const separate = await resolvePdfReferences(display + '\n\n前一步循环编码详见[公式(8)](formula:E1)', source.id, context)
    expect(separate.content).toContain('[(8) · 第 2 页](paper-source:pdf:1:')
  })

  it('keeps multiple regions on the same page when formatting consecutive source lines', async () => {
    const [figure, table] = pdf.objects
    const { content } = await resolvePdfReferences('比较结果。\n\n![图 2](figure:F1)\n\n[表 1](table:T1)', source.id,
      { ...pdf, objects: [figure, { ...table, box: { ...box, y: 0.55 } }] })
    const root = document.createElement('div')
    root.innerHTML = renderMarkdown(content)
    expect(new Set(Array.from(root.querySelectorAll('.paper-source'), el => el.getAttribute('data-region'))))
      .toEqual(new Set(['0.1,0.1,0.4,0.3', '0.1,0.55,0.4,0.3']))
  })

  it('uses source links alone for uncertain boundaries and failed renders or saves', async () => {
    vi.mocked(renderPdfRegions).mockRejectedValueOnce(new Error('PDF unavailable'))
    vi.mocked(api.saveAsset).mockResolvedValueOnce('bad')
    for (let i = 0; i < 2; i++) {
      const result = await resolvePdfReferences('![图](figure:F1)\n\n![表](table:T1)', source.id, pdf)
      expect(result.content.match(/paper-source:pdf:/g)).toHaveLength(2)
      expect(result.content).not.toContain('asset:')
      expect(result.objectAssets).toEqual([])
    }
    expect(api.saveAsset).toHaveBeenCalledOnce()
  })

  it('repaints a missing local crop and never reuses a context page for the figure', async () => {
    const context = { ...pdf, pageAssetIds: [full] }
    vi.mocked(api.readAsset).mockResolvedValueOnce(null)
    for (const assetId of [full, cropped]) {
      const result = await resolvePdfReferences('![图](figure:F1)', source.id, context, undefined, [{ id: 'F1', assetId }])
      expect(result.objectAssets).toEqual([{ id: 'F1', assetId: cropped }])
    }
    expect(api.readAsset).toHaveBeenCalledOnce()
    expect(renderPdfRegions).toHaveBeenCalledTimes(2)
  })

  it('keeps location links beyond the image budget and propagates cancellation', async () => {
    const objects = Array.from({ length: 65 }, (_, i) => ({ ...pdf.objects[0], id: 'F' + (i + 1) }))
    const markdown = objects.map(o => '![图](figure:' + o.id + ')').join('\n\n')
    const result = await resolvePdfReferences(markdown, source.id, { ...pdf, objects })
    expect(api.saveAsset).toHaveBeenCalledTimes(60)
    expect(result.content.match(/paper-source:pdf:/g)).toHaveLength(65)
    expect(result.content.match(/asset:/g)).toHaveLength(60)
    await expect(resolvePdfReferences(markdown, source.id, pdf, AbortSignal.abort())).rejects.toThrow()
  })
})
