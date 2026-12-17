import type { PdfBox, PdfContentBlock } from '../types/pdfAnalysis'
import type { PdfAnalysis } from '../types/pdfAnalysisCache'

export interface PdfBlockSpan {
  blockId: string
  page: number
  start: number
  end: number
  kind: PdfContentBlock['kind']
  box: PdfBox
  objectId?: string
}

export interface PdfTextProjection {
  pages: string[]
  spansByPage: PdfBlockSpan[][]
}

const EXCLUDED_BLOCK_KINDS = new Set<PdfContentBlock['kind']>(['header', 'footer'])
const BLOCK_SEPARATOR = '\n\n'

/**
 * Deterministically project canonical `StructuredDocument` blocks into per-page
 * searchable text strings and exact UTF-16 block spans.
 *
 * Preserves the exact reading order produced by `analyzePdfDocument()`, strips
 * running headers/footers, and retains an entry for every PDF page (including empty ones).
 */
export function projectPdfText(analysis: PdfAnalysis): PdfTextProjection {
  const pageCount = Math.max(0, analysis.pageCount)
  const pages = Array.from({ length: pageCount }, () => '')
  const spansByPage: PdfBlockSpan[][] = Array.from({ length: pageCount }, () => [])

  for (const block of analysis.structure.blocks) {
    if (EXCLUDED_BLOCK_KINDS.has(block.kind)) continue
    if (!Number.isInteger(block.page) || block.page < 0 || block.page >= pageCount) continue
    const text = block.text.trim()
    if (!text) continue

    const current = pages[block.page]
    const prefix = current.length > 0 ? BLOCK_SEPARATOR : ''
    const start = current.length + prefix.length
    pages[block.page] = current + prefix + text
    const end = start + text.length
    spansByPage[block.page].push({
      blockId: block.id,
      page: block.page,
      start,
      end,
      kind: block.kind,
      box: block.box,
      ...(block.objectId ? { objectId: block.objectId } : {}),
    })
  }

  return { pages, spansByPage }
}
