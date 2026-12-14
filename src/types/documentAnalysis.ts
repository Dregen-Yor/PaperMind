import type { LocalDocumentType } from './document'
import type { PdfLayoutPage } from './pdfAnalysis'

/** M1 preserves the adapter's source order. Geometry and flow anchors stay distinct. */
interface ParsedSource {
  documentId: string
  sourceHash: string
  /** The historical PDF summary cache hashes the Base64 string, the benchmark hashes bytes. */
  hashInput: 'base64' | 'bytes'
  extractionVersion: string
}

interface FlowElement {
  id: string
  anchor: string
  sourceRange?: [number, number]
  kind: 'heading' | 'text' | 'image' | 'table' | 'formula'
  text?: string
  resourceId?: string
}

/** Only the PDF adapter participates in desktop analysis today. */
export type ParsedDocumentV2 = ParsedSource & (
  | { format: 'pdf', pages: PdfLayoutPage[] }
  | { format: Exclude<LocalDocumentType, 'pdf'>, elements: FlowElement[] }
)

export type ParsedPdfDocument = Extract<ParsedDocumentV2, { format: 'pdf' }>
