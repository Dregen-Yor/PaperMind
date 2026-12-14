import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const fake = vi.hoisted(() => ({
  render: vi.fn(), cleanup: vi.fn(), destroy: vi.fn(), getPage: vi.fn(), getTextContent: vi.fn(), numPages: 1,
}))
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(() => ({
    promise: Promise.resolve({ numPages: fake.numPages, getPage: fake.getPage }), destroy: fake.destroy,
  })),
}))
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { renderPdfRegions, renderSummaryPdf } from '../utils/visualSummaryPdf'

const jpeg = 'data:image/jpeg;base64,YQ=='

beforeEach(() => {
  vi.mocked(getDocument).mockClear()
  fake.numPages = 1
  fake.cleanup.mockClear()
  fake.destroy.mockClear()
  fake.getTextContent.mockReset()
  fake.render.mockReset().mockImplementation(({ intent }) => ({
    promise: intent === 'print' ? Promise.resolve() : Promise.reject(new Error('Display scheduler requires visible requestAnimationFrame')),
  }))
  fake.getPage.mockReset().mockImplementation(async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 200 * scale }),
    render: fake.render, cleanup: fake.cleanup, getTextContent: fake.getTextContent,
  }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]) }),
  } as any)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(jpeg)
})
afterEach(() => vi.restoreAllMocks())

describe('background original-page rendering', () => {
  it('uses print scheduling to render while the application window is hidden', async () => {
    const pages = await renderSummaryPdf('YQ==')
    expect(fake.render).toHaveBeenCalledWith(expect.objectContaining({ intent: 'print' }))
    expect(pages).toEqual([{ page: 0, width: 800, height: 1600, data: jpeg }])
    expect(fake.cleanup).toHaveBeenCalled()
    expect(fake.destroy).toHaveBeenCalled()
  })

  it('opens the PDF once to extract text and render 1280px JPEGs for each page', async () => {
    fake.numPages = 2
    fake.getTextContent.mockResolvedValueOnce({ items: [
      { str: 'First line', hasEOL: true }, { type: 'beginMarkedContent' }, { str: 'Second line', hasEOL: false },
    ] }).mockResolvedValueOnce({ items: [] })
    const progress = vi.fn()
    const pages = await renderSummaryPdf('YQ==', progress, { includeText: true })
    expect(getDocument).toHaveBeenCalledOnce()
    expect(fake.getTextContent).toHaveBeenCalledTimes(2)
    expect(fake.render).toHaveBeenCalledTimes(2)
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledWith('image/jpeg', 0.85)
    expect(pages).toEqual([
      { page: 0, width: 640, height: 1280, text: 'First line\nSecond line', data: jpeg },
      { page: 1, width: 640, height: 1280, text: '', data: jpeg },
    ])
    expect(progress.mock.calls).toEqual([['渲染原文页面 1/2'], ['渲染原文页面 2/2']])
  })

  it('rejects PDFs beyond the 120-page budget before rendering', async () => {
    fake.numPages = 121
    await expect(renderSummaryPdf('YQ==', undefined, { includeText: true })).rejects.toThrow('120 页')
    expect(fake.getPage).not.toHaveBeenCalled()
    expect(fake.destroy).toHaveBeenCalledOnce()
  })

  it('stops rendering when the total decoded JPEG payload exceeds 48 MiB', async () => {
    fake.numPages = 6
    fake.getTextContent.mockResolvedValue({ items: [] })
    vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockReturnValue(`data:image/jpeg;base64,${'A'.repeat(16 * 1024 * 1024)}`)
    await expect(renderSummaryPdf('YQ==', undefined, { includeText: true })).rejects.toThrow('48 MiB')
    expect(fake.render).toHaveBeenCalledTimes(5)
    expect(fake.cleanup).toHaveBeenCalledTimes(5)
    expect(fake.destroy).toHaveBeenCalledOnce()
  })
})

describe('optional layout and region rendering', () => {
  it('retains all pages when optional recording fails', async () => {
    fake.getTextContent.mockResolvedValue({ items: [{ str: 'still here' }] })
    fake.render.mockImplementationOnce(() => { throw new Error('recording unavailable') })
    const [page] = await renderSummaryPdf('YQ==', undefined, { includeText: true, includeLayout: true })
    expect(fake.render).toHaveBeenNthCalledWith(1, expect.objectContaining({ recordImages: true, recordOperations: true }))
    expect(fake.render).toHaveBeenNthCalledWith(2, expect.objectContaining({ recordImages: false }))
    expect(page).toMatchObject({ text: 'still here', data: jpeg, layout: { page: 0, warnings: ['graphics-incomplete'] } })
  })

  const target = { id: 'F1', page: 0, box: { x: 0.25, y: 0.125, width: 0.5, height: 0.25 } }

  it('paints the requested part of the original PDF only, once per valid object', async () => {
    const dimensions: number[][] = []
    vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementation(function (this: HTMLCanvasElement) {
      dimensions.push([this.width, this.height])
      return jpeg
    })
    const save = vi.fn()
    await renderPdfRegions('YQ==', [target, target, { ...target, id: 'F2', page: 1 },
      { ...target, id: 'F3', box: { ...target.box, x: 0.6 } }], save)
    expect(fake.render).toHaveBeenCalledOnce()
    expect(fake.render).toHaveBeenCalledWith(expect.objectContaining({ transform: [1, 0, 0, 1, -960, -960] }))
    expect(dimensions).toEqual([[1920, 1920]])
    expect(save).toHaveBeenCalledWith('F1', jpeg)
    expect(fake.cleanup).toHaveBeenCalledOnce()
    expect(fake.destroy).toHaveBeenCalledOnce()
  })

  it('skips a failed region without losing another figure on the same page', async () => {
    fake.render.mockImplementationOnce(() => ({ promise: Promise.reject(new Error('bad image')) }))
    const save = vi.fn()
    await renderPdfRegions('YQ==', [target, { ...target, id: 'F2' }], save)
    expect(save.mock.calls).toEqual([['F2', jpeg]])
    expect(fake.cleanup).toHaveBeenCalledTimes(2)
  })

  it('keeps an empty paint out of the report without saving a blank JPEG', async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
      drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(64).fill(255) }),
    } as any)
    const save = vi.fn()
    await renderPdfRegions('YQ==', [target], save)
    expect(save).not.toHaveBeenCalled()
    expect(HTMLCanvasElement.prototype.toDataURL).not.toHaveBeenCalled()
  })

  it('cancels the active render and releases the source', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    fake.render.mockImplementationOnce(() => ({
      promise: Promise.resolve().then(() => controller.abort()), cancel,
    }))
    const save = vi.fn()
    await expect(renderPdfRegions('YQ==', [target], save, controller.signal)).rejects.toThrow()
    expect(cancel).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    expect(fake.cleanup).toHaveBeenCalledOnce()
    expect(fake.destroy).toHaveBeenCalledOnce()
  })
})
