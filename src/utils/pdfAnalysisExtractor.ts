import type { PdfLayoutPage } from '../types/pdfAnalysis'
import {
  PDF_STRUCTURE_VERSION, type PdfAnalysis, type PdfAnalysisSource,
} from '../types/pdfAnalysisCache'
import { extractPdfLayout, pdfLayoutDocument } from './pdfLayout'
import { openPdf, paintPdfPage, readPdfOutlineFromDoc } from './pdfRender'
import { analyzePdfDocument } from './pdfStructure'

export const ANALYSIS_LAYOUT_LONG_EDGE = 1280
export const MAX_ANALYSIS_GRAPHICS_ELEMENTS = 120_000

export interface PdfExtractionOptions {
  signal?: AbortSignal
  onProgress?: (progress: {
    page: number
    pageCount: number
    phase: 'extracting' | 'structuring'
  }) => void
}

/**
 * Extract canonical two-stage PDF analysis (`ParsedPdfDocument` -> `StructuredDocument`)
 * without encoding full-page JPEGs or enforcing summary page limits.
 *
 * When the graphics element budget is exhausted or canvas recording fails on a page,
 * text and heading extraction still runs so QA indexing never silently drops later pages.
 */
export async function extractPdfAnalysis(
  source: PdfAnalysisSource,
  base64: string,
  options: PdfExtractionOptions = {},
): Promise<PdfAnalysis> {
  const { signal, onProgress } = options
  const { pdfjs, loading } = await openPdf(base64, signal)
  try {
    const pdf = await loading.promise
    signal?.throwIfAborted()
    if (pdf.numPages <= 0) throw new Error('PDF 文档不包含可解析的页面')

    const pages: PdfLayoutPage[] = []
    let remainingGraphics = MAX_ANALYSIS_GRAPHICS_ELEMENTS

    for (let i = 1; i <= pdf.numPages; i++) {
      signal?.throwIfAborted()
      onProgress?.({ page: i, pageCount: pdf.numPages, phase: 'extracting' })
      const page = await pdf.getPage(i)
      const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null
      try {
        signal?.throwIfAborted()
        const content = await page.getTextContent({ includeMarkedContent: true })
        signal?.throwIfAborted()
        const original = page.getViewport({ scale: 1 })
        const scale = ANALYSIS_LAYOUT_LONG_EDGE / Math.max(original.width, original.height)
        const viewport = page.getViewport({ scale })

        let layout: PdfLayoutPage
        if (canvas && remainingGraphics > 0) {
          canvas.width = Math.ceil(viewport.width)
          canvas.height = Math.ceil(viewport.height)
          let render: Awaited<ReturnType<typeof paintPdfPage>> | undefined
          let graphicsFailed = false
          try {
            render = await paintPdfPage(page, viewport, canvas, signal, true)
          } catch {
            signal?.throwIfAborted()
            graphicsFailed = true
          }
          if (graphicsFailed) {
            layout = await extractPdfLayout(page, i - 1, content, viewport, pdfjs.OPS, signal, undefined, {
              recordGraphics: false,
              graphicsWarning: 'graphics-incomplete',
            })
          } else {
            layout = await extractPdfLayout(page, i - 1, content, viewport, pdfjs.OPS, signal, render)
            const graphicsCount = layout.elements.filter(el => el.kind !== 'text').length
            if (graphicsCount > remainingGraphics) {
              layout.elements = layout.elements.filter(el => el.kind === 'text')
              if (!layout.warnings.includes('graphics-budget-exceeded')) {
                layout.warnings.push('graphics-budget-exceeded')
              }
              remainingGraphics = 0
            } else {
              remainingGraphics -= graphicsCount
            }
          }
        } else {
          layout = await extractPdfLayout(page, i - 1, content, viewport, pdfjs.OPS, signal, undefined, {
            recordGraphics: false,
            graphicsWarning: canvas ? 'graphics-budget-exceeded' : 'graphics-incomplete',
          })
        }
        pages.push(layout)
      } finally {
        if (canvas) {
          canvas.width = 0
          canvas.height = 0
        }
        page.cleanup()
      }
    }

    signal?.throwIfAborted()
    onProgress?.({ page: pdf.numPages, pageCount: pdf.numPages, phase: 'structuring' })
    const parsed = pdfLayoutDocument({
      documentId: source.documentId,
      sourceHash: source.sourceHash,
      hashInput: 'bytes',
    }, pages)
    const structure = analyzePdfDocument(parsed)
    const outline = await readPdfOutlineFromDoc(pdf, pdfjs)
    signal?.throwIfAborted()

    return {
      documentId: source.documentId,
      sourceHash: source.sourceHash,
      extractionVersion: parsed.extractionVersion,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: pdf.numPages,
      outline,
      structure,
    }
  } finally {
    await loading.destroy()
  }
}
