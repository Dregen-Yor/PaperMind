import type { PdfContentBlock } from '../../types/pdfAnalysis'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, type PdfAnalysis, type PdfAnalysisSource,
} from '../../types/pdfAnalysisCache'
import type { ExtractedPdfDocument } from '../../utils/pdfDocument'

/** Convert a legacy `ExtractedPdfDocument` fixture into a valid canonical `PdfAnalysis`. */
export function analysisFromExtractedPdf(
  source: PdfAnalysisSource,
  doc: ExtractedPdfDocument,
): PdfAnalysis {
  const blocks: PdfContentBlock[] = []
  let id = 0
  for (const [page, text] of doc.pages.entries()) {
    const trimmed = text.trim()
    if (!trimmed) continue
    blocks.push({
      id: `B${++id}`,
      page,
      box: { x: 0.08, y: 0.08, width: 0.84, height: 0.84 },
      kind: 'paragraph',
      text: trimmed,
      memberIds: [`p${page + 1}-t0`],
    })
  }
  return {
    documentId: source.documentId,
    sourceHash: source.sourceHash,
    extractionVersion: PDF_EXTRACTION_VERSION,
    structureVersion: PDF_STRUCTURE_VERSION,
    pageCount: Math.max(1, doc.pages.length),
    outline: doc.outline,
    structure: {
      blocks,
      objects: [],
      links: [],
      warnings: [],
    },
  }
}
