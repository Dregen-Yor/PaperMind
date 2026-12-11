import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isParsedDocument } from '../utils/doclingDocument'
import { prepareMultimodalPdfSummary, resolveCroppedSummaryAssets } from '../utils/multimodalPdfSummary'
import { replaceSummaryAssets } from '../utils/visualSummary'
import { renderSummaryPdf } from '../utils/visualSummaryPdf'

vi.mock('../utils/visualSummaryPdf', async original => ({
  ...await original<typeof import('../utils/visualSummaryPdf')>(), renderSummaryPdf: vi.fn(),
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
    expect(input).toMatchObject({ kind: 'paper', sourceId: 'pdf', title: 'Paper', parserKey: 'multimodal-pdf-v1' })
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

  it.each(['source', 'parser', 'missing asset'] as const)('hydrates matching materials and regenerates on a changed %s', async change => {
    const original = await prepareMultimodalPdfSummary(source, 'YQ==')
    const [saved] = vi.mocked(api.save).mock.calls[0]
    vi.mocked(api.get).mockResolvedValue({ ...saved, updatedAt: 1 })
    expect(await prepareMultimodalPdfSummary(source, 'YQ==')).toEqual(original)
    expect(api.readAsset).toHaveBeenCalledWith(full)
    expect(render).toHaveBeenCalledOnce()
    if (change === 'parser') {
      vi.mocked(api.get).mockResolvedValue({ ...saved, updatedAt: 1, payload: JSON.stringify({
        ...JSON.parse(saved.payload), parserKey: 'docling-summary-v1',
      }) })
    }
    if (change === 'missing asset') vi.mocked(api.readAsset).mockResolvedValue(null)
    await prepareMultimodalPdfSummary(source, change === 'source' ? 'Yg==' : 'YQ==')
    expect(render).toHaveBeenCalledTimes(2)
  })
})

describe('summary crop references', () => {
  it('pads and clips a valid box and whitelists the saved result', async () => {
    const crop = vi.fn().mockResolvedValue(jpeg)
    const save = vi.fn().mockResolvedValue(cropped)
    const result = await resolveCroppedSummaryAssets('![图表](crop://p1?box=5,120,920,995)', [jpeg], save, [full], crop)
    expect(crop).toHaveBeenCalledWith(jpeg, [0, 100, 940, 1000])
    expect(save).toHaveBeenCalledWith(jpeg)
    expect(result.assetIds).toEqual(new Set([cropped]))
    expect(replaceSummaryAssets(result.content, result.assetIds)).toBe(`![图表](asset:${cropped})`)
  })

  it('falls back for bad coordinates or failed crops and filters out-of-range pages', async () => {
    const crop = vi.fn().mockRejectedValue(new Error('decode failed'))
    const save = vi.fn()
    const result = await resolveCroppedSummaryAssets([
      '![小框](crop://p1?box=10,10,39,500)',
      '![负数](crop://p1?box=-1,10,100,500)',
      '![超界](crop://p1?box=5,120,1001,995)',
      '![失败](crop://p1?box=5,120,920,995)',
      '![无此页](crop://p2?box=5,120,920,995)',
      '`![示例](crop://p1?box=5,120,920,995)`',
    ].join('\n\n'), [jpeg], save, [full], crop)
    expect(crop).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    expect(replaceSummaryAssets(result.content, new Set([full]))).toBe([
      `![小框](asset:${full})`,
      `![负数](asset:${full})`,
      `![超界](asset:${full})`,
      `![失败](asset:${full})`,
      '[图片不可用：无此页]',
      '`![示例](crop://p1?box=5,120,920,995)`',
    ].join('\n\n'))
  })

  it('caps cropped output count and falls back to the whole page once budget is reached', async () => {
    const crop = vi.fn().mockResolvedValue(jpeg)
    const save = vi.fn().mockResolvedValue(cropped)
    const markdown = Array.from({ length: 65 }, (_, i) => `![图${i}](crop://p1?box=${i},10,${i + 50},500)`).join('\n')
    const result = await resolveCroppedSummaryAssets(markdown, [jpeg], save, [full], crop)
    expect(crop).toHaveBeenCalledTimes(60)
    expect(save).toHaveBeenCalledTimes(60)
    expect(result.content).toContain(`asset:${cropped}`)
    expect(result.content).toContain(`asset:${full}`)
  })
})
