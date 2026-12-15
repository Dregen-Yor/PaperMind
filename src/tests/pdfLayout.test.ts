import { describe, expect, it, vi } from 'vitest'
import type { OPS, PDFPageProxy, PageViewport } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { extractPdfLayout } from '../utils/pdfLayout'

const ops = { constructPath: 91, stroke: 20, endPath: 28 } as typeof OPS
const content = {
  lang: 'en',
  items: [
    { type: 'beginMarkedContentProps', id: 'mc1' },
    { str: 'Figure 1', transform: [10, 0, 0, 10, 20, 80], width: 40, fontName: 'font', dir: 'ltr', hasEOL: true },
  ],
  styles: { font: { ascent: 0.8, descent: -0.2, vertical: false, fontFamily: 'sans-serif' } },
} as Awaited<ReturnType<PDFPageProxy['getTextContent']>>
const viewport = {
  width: 100, height: 200, transform: [1, 0, 0, -1, -10, 220], rotation: 0, viewBox: [10, 20, 110, 220],
} as PageViewport

function page(overrides: object = {}) {
  return {
    getStructTree: async () => ({ role: 'Caption', children: [{ type: 'content', id: 'mc1' }] }),
    imageCoordinates: new Float32Array([0.25, 0.25, 0.25, 0.5, 0.5, 0.25]),
    recordedBBoxes: {
      length: 4, isEmpty: () => false, minX: () => 0.5, minY: () => 0.25, maxX: () => 0.75, maxY: () => 0.5,
    },
    getOperatorList: async () => ({ fnArray: [44, 91, 91, 91], argsArray: [null, [20], [20], [28]] }),
    ...overrides,
  } as unknown as PDFPageProxy
}

describe('PDF layout evidence', () => {
  it('retains text geometry, structure, visible bitmaps and distinct paint bounds only', async () => {
    const layout = await extractPdfLayout(page(), 2, content, viewport, ops)
    expect(layout.warnings).toEqual([])
    expect(layout.structure).toEqual([{ role: 'Caption', contentIds: ['mc1'] }])
    expect(layout.elements).toMatchObject([
      { kind: 'text', markedContentId: 'mc1', text: 'Figure 1', box: { x: 0.1, y: 0.66 }, fontSize: 10 },
      { kind: 'image', box: { x: 0.25, y: 0.25, width: 0.25, height: 0.25 } },
      { kind: 'path', paint: 'stroke', operatorIndex: 1, box: { x: 0.5, y: 0.25, width: 0.25, height: 0.25 } },
    ])
    expect(layout.elements[0].box.height).toBeCloseTo(0.05)
  })

  it('uses the font size when embedded font metrics collapse to zero', async () => {
    const font = { ...content.styles.font, ascent: 0, descent: 0 }
    const layout = await extractPdfLayout(page(), 0, { ...content, styles: { font } }, viewport, ops)
    expect(layout.warnings).toEqual([])
    expect(layout.elements[0]).toMatchObject({ kind: 'text', box: { y: 0.66 } })
    expect(layout.elements[0].box.height).toBeCloseTo(0.05)
  })

  it('maps non-zero crop origins and a quarter-turn at double scale into normalized bounds', async () => {
    const rotated = { ...viewport, width: 400, height: 200, transform: [0, 2, 2, 0, -40, -20], rotation: 90 }
    const layout = await extractPdfLayout(page(), 0, content, rotated as PageViewport, ops)
    const { x, y, width, height } = layout.elements[0].box
    expect(x).toBeCloseTo(0.29)
    expect(y).toBeCloseTo(0.1)
    expect(width).toBeCloseTo(0.05)
    expect(height).toBeCloseTo(0.4)
    expect(layout.rotation).toBe(90)
    expect(layout.viewBox).toEqual(viewport.viewBox)
  })

  it('keeps scans, reports missing geometry and rejects mismatched operation lists', async () => {
    const source = page({ getStructTree: vi.fn().mockRejectedValue(new Error()), getOperatorList: async () => ({ fnArray: [] }) })
    const layout = await extractPdfLayout(source, 0, { ...content, items: [] }, viewport, ops)
    expect(layout.elements.map(el => el.kind)).toEqual(['image'])
    expect(layout.warnings).toEqual(['text-unavailable', 'graphics-incomplete', 'structure-unavailable'])
  })

  it('uses optimized draw indices and falls back to the public list when the task shape changes', async () => {
    const getOperatorList = vi.fn().mockResolvedValue({ fnArray: [44, 91, 91, 91], argsArray: [null, [20], [20], [28]] })
    const source = page({ getOperatorList })
    const list = { fnArray: [85, 44, 91, 44], argsArray: [['private-name'], null, [20], null] }
    const task = (operatorList: unknown) =>
      ({ _internalRenderTask: { operatorList } }) as unknown as ReturnType<PDFPageProxy['render']>
    const opsWithImages = { ...ops, paintImageXObject: 85 }
    const result = await extractPdfLayout(source, 0, content, viewport, opsWithImages, undefined, task(list))
    expect(getOperatorList).not.toHaveBeenCalled()
    expect(result.elements[1]).toMatchObject({ kind: 'image', operatorIndex: 0, resourceId: 'p1-r0' })
    expect(result.elements[2]).toMatchObject({ kind: 'path', operatorIndex: 2 })
    const fallback = await extractPdfLayout(source, 0, content, viewport, ops, undefined, task({ fnArray: [] }))
    expect(getOperatorList).toHaveBeenCalledOnce()
    expect(fallback.elements[2]).toMatchObject({ kind: 'path', operatorIndex: 1 })
  })

  it('bounds extra text evidence without changing source content', async () => {
    const items = Array(4200).fill(content.items[1])
    const layout = await extractPdfLayout(page(), 0, { ...content, items }, viewport, ops)
    expect(layout.warnings).toContain('layout-truncated')
    expect(layout.elements.filter(el => el.kind === 'text')).toHaveLength(4000)
    expect(items).toHaveLength(4200)
  })
})
