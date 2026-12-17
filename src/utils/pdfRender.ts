import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { resolvePdfOutline, type PdfJsOutlineEntry, type PdfOutlineEntry } from './pdfOutline'

export type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

/** Dynamic loading avoids PDF.js side effects in stores which only read cached data. */
export async function openPdf(base64: string, signal?: AbortSignal) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal?.throwIfAborted()
  pdfjs.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs'
  const binary = atob(base64.replace(/^data:application\/pdf;base64,/, ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const loading = pdfjs.getDocument({ data: bytes })
  return { pdfjs, loading }
}

export async function paintPdfPage(
  page: PDFPageProxy,
  viewport: PageViewport,
  canvas: HTMLCanvasElement,
  signal?: AbortSignal,
  record = false,
  transform?: number[],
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

function sanitizeOutline(entries: PdfOutlineEntry[], depth = 0, state = { count: 0 }): PdfOutlineEntry[] | null {
  if (depth > 32) return null
  const kept: PdfOutlineEntry[] = []
  for (const entry of entries) {
    if (++state.count > 10_000 || entry.title.length > 4_000 || entry.id.length > 256) return null
    const children = sanitizeOutline(entry.children, depth + 1, state)
    if (!children) return null
    kept.push({ ...entry, children })
  }
  return kept
}

export async function readPdfOutlineFromDoc(
  pdf: PDFDocumentProxy,
  pdfjs: PdfJsModule,
): Promise<PdfOutlineEntry[]> {
  let raw: unknown
  try {
    raw = await pdf.getOutline()
  } catch {
    return []
  }
  const result = await resolvePdfOutline(
    Array.isArray(raw) ? (raw as PdfJsOutlineEntry[]) : null,
    async dest => {
      let resolved: unknown = dest
      if (typeof dest === 'string') {
        resolved = await pdf.getDestination(dest)
        if (resolved === null || resolved === undefined) throw new Error('named destination did not resolve')
      }
      if (!pdfjs.isValidExplicitDest(resolved)) throw new Error('not a valid explicit destination')
      const target = (resolved as unknown[])[0]
      return typeof target === 'number' ? target : pdf.getPageIndex(target as Parameters<typeof pdf.getPageIndex>[0])
    },
    pdf.numPages,
  )
  if (!result.ok) return []
  return sanitizeOutline(result.roots) ?? []
}
