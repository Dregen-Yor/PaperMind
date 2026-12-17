import type Database from 'better-sqlite3'
import type { PdfAnalysis } from '../../src/types/pdfAnalysisCache'
import { isValidPdfAnalysis, validatePdfAnalysis } from '../../src/utils/pdfAnalysisValidation'

interface StructureRow {
  document_id: string
  source_hash: string
  extraction_version: string
  structure_version: string
  page_count: number
  structure_json: string
  outline_json: string
  created_at: number
}

export function createDocumentStructureRepository(db: Database.Database) {
  const get = (documentId: string): PdfAnalysis | null => {
    const doc = db.prepare('SELECT type, source_hash FROM documents WHERE id = ?').get(documentId) as
      { type: string; source_hash: string } | undefined
    if (!doc || doc.type !== 'pdf') return null

    const row = db.prepare(`SELECT document_id, source_hash, extraction_version, structure_version,
      page_count, structure_json, outline_json, created_at
      FROM document_structures WHERE document_id = ?`).get(documentId) as StructureRow | undefined
    if (!row || row.source_hash !== doc.source_hash) return null

    try {
      const analysis: PdfAnalysis = {
        documentId: row.document_id,
        sourceHash: row.source_hash,
        extractionVersion: row.extraction_version,
        structureVersion: row.structure_version,
        pageCount: row.page_count,
        outline: JSON.parse(row.outline_json),
        structure: JSON.parse(row.structure_json),
      }
      return isValidPdfAnalysis(analysis, { documentId, sourceHash: doc.source_hash }) ? analysis : null
    } catch {
      return null
    }
  }

  const put = db.transaction((input: unknown) => {
    validatePdfAnalysis(input)
    const analysis = input
    const doc = db.prepare('SELECT type, source_hash FROM documents WHERE id = ?').get(analysis.documentId) as
      { type: string; source_hash: string } | undefined
    if (!doc || doc.type !== 'pdf') throw new Error('仅 PDF 支持解析')
    if (doc.source_hash !== analysis.sourceHash) throw new Error('文档结构化解析的来源版本已过期')

    db.prepare(`INSERT INTO document_structures
      (document_id, source_hash, extraction_version, structure_version, page_count, structure_json, outline_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(document_id) DO UPDATE SET
        source_hash = excluded.source_hash,
        extraction_version = excluded.extraction_version,
        structure_version = excluded.structure_version,
        page_count = excluded.page_count,
        structure_json = excluded.structure_json,
        outline_json = excluded.outline_json,
        created_at = excluded.created_at`).run(
      analysis.documentId,
      analysis.sourceHash,
      analysis.extractionVersion,
      analysis.structureVersion,
      analysis.pageCount,
      JSON.stringify(analysis.structure),
      JSON.stringify(analysis.outline),
      Date.now(),
    )
  })

  return { get, put }
}
