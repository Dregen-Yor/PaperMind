import type { PDFPageProxy, PageViewport } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PdfBox, PdfLayoutPage } from '../types/pdfAnalysis'
import { extractPdfLayout } from './pdfLayout'
import { MAX_CROPPED_SUMMARY_IMAGES, MAX_SUMMARY_PDF_PAGES } from './pdfSummaryCatalog'
import type { VisualSummaryPage } from './visualSummary'

export { MAX_SUMMARY_PDF_PAGES } from './pdfSummaryCatalog'
export const MULTIMODAL_PDF_LONG_EDGE = 1280
export const MULTIMODAL_PDF_JPEG_QUALITY = 0.85
export const MAX_SUMMARY_PDF_IMAGE_BYTES = 48 * 1024 * 1024
export const MAX_LAYOUT_ELEMENTS = 120_000
const REGION_LONG_EDGE = 1920
const MAX_REGION_PAGE_EDGE = 8192

interface SummaryPdfOptions {
  includeText?: boolean
  includeLayout?: boolean
  signal?: AbortSignal
}

type SummaryPage = VisualSummaryPage & { text?: string, layout?: PdfLayoutPage }

export function applyPdfLayoutBudget(layout: PdfLayoutPage, remaining: number) {
  if (remaining > 0 && layout.elements.length <= remaining) return remaining - layout.elements.length
  layout.elements = []
  if (!layout.warnings.includes('layout-truncated')) layout.warnings.push('layout-truncated')
  return 0
}

export function countSummaryImageBytes(data: string) {
  const encodedLength = data.length - data.indexOf(',') - 1
  return encodedLength * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
}

export function checkSummaryPdfImageBudget(bytes: number) {
  if (bytes > MAX_SUMMARY_PDF_IMAGE_BYTES) {
    throw new Error('文档超过完整视觉摘要的图片输入上限（48 MiB），未发送或省略任何页面')
  }
}

/** Dynamic loading avoids PDF.js side effects in stores which only read cached summaries. */
async function openPdf(base64: string, signal?: AbortSignal) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal?.throwIfAborted()
  pdfjs.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs'
  const binary = atob(base64.replace(/^data:application\/pdf;base64,/, ''))
  const loading = pdfjs.getDocument({ data: Uint8Array.from(binary, c => c.charCodeAt(0)) })
  return { pdfjs, loading }
}

async function paint(
  page: PDFPageProxy, viewport: PageViewport, canvas: HTMLCanvasElement, signal?: AbortSignal,
  record = false, transform?: number[],
) {
  signal?.throwIfAborted()
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法渲染 PDF 原文页面')
  // Display intent waits for animation frames that Chromium pauses in hidden windows.
  const render = page.render({
    canvasContext: context, canvas, viewport, intent: 'print', transform,
    recordImages: record, recordOperations: record,
  })
  const stop = () => render.cancel()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    await render.promise
    return render
  } finally {
    signal?.removeEventListener('abort', stop)
    signal?.throwIfAborted()
  }
}

export async function renderSummaryPdf(
  base64: string, onProgress?: (label: string) => void, { includeText, includeLayout, signal }: SummaryPdfOptions = {},
): Promise<SummaryPage[]> {
  const { pdfjs, loading } = await openPdf(base64, signal)
  try {
    const pdf = await loading.promise
    signal?.throwIfAborted()
    if (pdf.numPages > MAX_SUMMARY_PDF_PAGES) throw new Error('文档超过本次完整视觉摘要的 120 页上限，未省略任何页面')
    const pages: SummaryPage[] = []
    const longEdge = includeText ? MULTIMODAL_PDF_LONG_EDGE : 1600
    const quality = includeText ? MULTIMODAL_PDF_JPEG_QUALITY : 0.88
    let imageBytes = 0
    let remaining = MAX_LAYOUT_ELEMENTS
    for (let i = 1; i <= pdf.numPages; i++) {
      onProgress?.(`渲染原文页面 ${i}/${pdf.numPages}`)
      const page = await pdf.getPage(i)
      const canvas = document.createElement('canvas')
      try {
        signal?.throwIfAborted()
        const record = !!includeLayout && remaining > 0
        const content = includeText || record ? await page.getTextContent({ includeMarkedContent: record }) : undefined
        const text = includeText ? content?.items
          .map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim() : undefined
        signal?.throwIfAborted()
        const original = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: longEdge / Math.max(original.width, original.height) })
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        let layout: PdfLayoutPage | undefined
        let rendered = false
        if (record && content) {
          try {
            const render = await paint(page, viewport, canvas, signal, true)
            rendered = true
            layout = await extractPdfLayout(page, i - 1, content, viewport, pdfjs.OPS, signal, render)
            remaining = applyPdfLayoutBudget(layout, remaining)
          } catch {
            signal?.throwIfAborted()
            // Failure of optional recording must not remove a page from the full request.
            if (!rendered) canvas.width = Math.ceil(viewport.width)
          }
        }
        if (!rendered) await paint(page, viewport, canvas, signal)
        if (includeLayout && !layout) {
          layout = { page: i - 1, width: viewport.width, height: viewport.height, rotation: viewport.rotation ?? 0,
            elements: [], warnings: [record ? 'graphics-incomplete' : 'layout-truncated'] }
        }
        const data = canvas.toDataURL('image/jpeg', quality)
        if (includeText || includeLayout) {
          imageBytes += countSummaryImageBytes(data)
          checkSummaryPdfImageBudget(imageBytes)
        }
        pages.push({ page: i - 1, width: canvas.width, height: canvas.height, data,
          ...(text !== undefined ? { text } : {}), ...(layout ? { layout } : {}) })
      } finally {
        canvas.width = 0
        canvas.height = 0
        page.cleanup()
      }
    }
    return pages
  } finally {
    await loading.destroy()
  }
}

// Detect uniform crops (missing paints or a blank region) without copying the full-resolution buffer.
function hasVisibleContent(canvas: HTMLCanvasElement) {
  const sample = document.createElement('canvas')
  sample.width = Math.min(canvas.width, 128)
  sample.height = Math.min(canvas.height, 128)
  try {
    const context = sample.getContext('2d')
    if (!context) return false
    context.drawImage(canvas, 0, 0, sample.width, sample.height)
    const { data } = context.getImageData(0, 0, sample.width, sample.height)
    for (let i = 4; i < data.length; i += 4) {
      if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]) return true
    }
    return false
  } finally {
    sample.width = 0
    sample.height = 0
  }
}

/** Re-render from source in rotated page coordinates. Only the requested rectangle gets a canvas. */
export async function renderPdfRegions(
  base64: string, regions: Array<{ id: string, page: number, box: PdfBox }>,
  onImage: (id: string, data: string) => Promise<void>, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  if (!regions.length) return
  const { loading } = await openPdf(base64, signal)
  try {
    const pdf = await loading.promise
    signal?.throwIfAborted()
    if (pdf.numPages > MAX_SUMMARY_PDF_PAGES) return
    const seen = new Set<string>()
    for (const { id, page: index, box } of regions) {
      signal?.throwIfAborted()
      if (seen.size >= MAX_CROPPED_SUMMARY_IMAGES) break
      if (seen.has(id) || !Number.isInteger(index) || index < 0 || index >= pdf.numPages) continue
      const { x, y, width, height } = box
      if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0
        || x + width > 1.000001 || y + height > 1.000001) continue
      seen.add(id)
      let page: PDFPageProxy | undefined
      const canvas = document.createElement('canvas')
      try {
        page = await pdf.getPage(index + 1)
        const original = page.getViewport({ scale: 1 })
        const scale = Math.min(REGION_LONG_EDGE / Math.max(width * original.width, height * original.height),
          MAX_REGION_PAGE_EDGE / Math.max(original.width, original.height))
        const viewport = page.getViewport({ scale })
        const w = width * viewport.width, h = height * viewport.height
        if (!(w >= 1 && h >= 1 && w <= REGION_LONG_EDGE + 0.01 && h <= REGION_LONG_EDGE + 0.01)) continue
        canvas.width = Math.round(w)
        canvas.height = Math.round(h)
        await paint(page, viewport, canvas, signal, false, [1, 0, 0, 1, -x * viewport.width, -y * viewport.height])
        if (!hasVisibleContent(canvas)) continue
        const data = canvas.toDataURL('image/jpeg', 0.94)
        if (data.startsWith('data:image/jpeg;base64,') && countSummaryImageBytes(data) <= 12 * 1024 * 1024) {
          await onImage(id, data)
          signal?.throwIfAborted()
        }
      } catch {
        signal?.throwIfAborted()
        // The caller keeps a source link for any region without a saved image.
      } finally {
        canvas.width = 0
        canvas.height = 0
        page?.cleanup()
      }
    }
  } finally {
    await loading.destroy()
  }
}
