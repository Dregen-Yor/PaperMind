import type { PdfOutlineEntry } from '../utils/pdfOutline'
import type { StructuredDocument } from './pdfAnalysis'

export const PDF_EXTRACTION_VERSION = 'pdfjs-layout-v2'
export const PDF_STRUCTURE_VERSION = 'pdf-structure-v2'
export const PDF_TEXT_PROJECTION_VERSION = 'pdf-text-v1'
export const SAG2_INDEX_VERSION = 'sag2-v3'

export interface PdfAnalysisSource {
  documentId: string
  /** SHA-256 of the managed PDF source bytes (`documents.source_hash`). */
  sourceHash: string
}

export interface PdfAnalysisIdentity extends PdfAnalysisSource {
  extractionVersion: string
  structureVersion: string
}

export interface PdfAnalysis extends PdfAnalysisIdentity {
  pageCount: number
  outline: PdfOutlineEntry[]
  structure: StructuredDocument
}

export interface DocumentStructureApi {
  get: (documentId: string) => Promise<PdfAnalysis | null>
  put: (analysis: PdfAnalysis) => Promise<void>
}
