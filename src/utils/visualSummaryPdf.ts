import type { VisualSummaryPage } from './visualSummary'

export const MAX_SUMMARY_PDF_PAGES = 120
export const MULTIMODAL_PDF_LONG_EDGE = 1280
export const MULTIMODAL_PDF_JPEG_QUALITY = 0.85
export const MAX_SUMMARY_PDF_IMAGE_BYTES = 48 * 1024 * 1024

interface SummaryPdfOptions {
  includeText?: boolean
  signal?: AbortSignal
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
export async function renderSummaryPdf(
  base64: string, onProgress?: (label: string) => void, { includeText, signal }: SummaryPdfOptions = {},
): Promise<Array<VisualSummaryPage & { text?: string }>> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal?.throwIfAborted()
  pdfjs.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs'
  const binary = atob(base64.replace(/^data:application\/pdf;base64,/, ''))
  const loading = pdfjs.getDocument({ data: Uint8Array.from(binary, c => c.charCodeAt(0)) })
  try {
    const pdf = await loading.promise
    signal?.throwIfAborted()
    if (pdf.numPages > MAX_SUMMARY_PDF_PAGES) throw new Error('文档超过本次完整视觉摘要的 120 页上限，未省略任何页面')
    const pages: Array<VisualSummaryPage & { text?: string }> = []
    const longEdge = includeText ? MULTIMODAL_PDF_LONG_EDGE : 1600
    const quality = includeText ? MULTIMODAL_PDF_JPEG_QUALITY : 0.88
    let imageBytes = 0
    for (let i = 1; i <= pdf.numPages; i++) {
      onProgress?.(`渲染原文页面 ${i}/${pdf.numPages}`)
      const page = await pdf.getPage(i)
      const canvas = document.createElement('canvas')
      try {
        signal?.throwIfAborted()
        const text = includeText ? (await page.getTextContent()).items
          .map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim() : undefined
        signal?.throwIfAborted()
        const original = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: longEdge / Math.max(original.width, original.height) })
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        const context = canvas.getContext('2d')
        if (!context) throw new Error('无法渲染 PDF 原文页面')
        // Display intent waits for animation frames that Chromium pauses in hidden windows.
        const render = page.render({ canvasContext: context, canvas, viewport, intent: 'print' })
        const stop = () => render.cancel()
        signal?.addEventListener('abort', stop, { once: true })
        try {
          await render.promise
        } finally {
          signal?.removeEventListener('abort', stop)
          signal?.throwIfAborted()
        }
        const data = canvas.toDataURL('image/jpeg', quality)
        if (includeText) {
          imageBytes += countSummaryImageBytes(data)
          checkSummaryPdfImageBudget(imageBytes)
        }
        pages.push({ page: i - 1, width: canvas.width, height: canvas.height, data, ...(text !== undefined ? { text } : {}) })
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
