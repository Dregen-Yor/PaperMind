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
import { renderSummaryPdf } from '../utils/visualSummaryPdf'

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
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as any)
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
