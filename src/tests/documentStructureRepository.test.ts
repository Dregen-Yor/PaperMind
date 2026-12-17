import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { createDocumentRepository } from '../../electron/db/document'
import { createDocumentStructureRepository } from '../../electron/db/documentStructure'
import { DOCUMENT_SCHEMA, LIVE_WEB_SCHEMA } from '../../electron/db/schema'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, type PdfAnalysis,
} from '../types/pdfAnalysisCache'

function createDb() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA + LIVE_WEB_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('default', '默认知识库', '', '#3db8a0', 1)
  return db
}

function seedDoc(db: Database.Database, id: string, type: 'pdf' | 'docx' | 'markdown' = 'pdf', sourceHash = 'a'.repeat(64)) {
  createDocumentRepository(db).create({
    id, knowledgeBaseId: 'default', type, title: id, creators: [], description: '', year: 2026, tags: [],
    status: 'unread', sourceName: `${id}.${type}`, sourceHash, sourceSize: 100, addedAt: 1, updatedAt: 1,
  })
}

function sampleAnalysis(documentId: string, sourceHash = 'a'.repeat(64)): PdfAnalysis {
  return {
    documentId,
    sourceHash,
    extractionVersion: PDF_EXTRACTION_VERSION,
    structureVersion: PDF_STRUCTURE_VERSION,
    pageCount: 2,
    outline: [{ id: '0', title: 'Introduction', page: 0, children: [] }],
    structure: {
      blocks: [
        { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 }, kind: 'heading', text: '1 Introduction', memberIds: ['p1-t0'] },
        { id: 'B2', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.2 }, kind: 'paragraph', text: 'Figure 1 shows the architecture.', memberIds: ['p1-t1'] },
        { id: 'B3', page: 1, box: { x: 0.1, y: 0.5, width: 0.8, height: 0.05 }, kind: 'caption', text: 'Figure 1: Overview.', memberIds: ['p2-t0'], objectId: 'F1' },
      ],
      objects: [
        {
          id: 'F1', kind: 'figure', page: 1, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
          label: 'Figure 1', caption: 'Figure 1: Overview.', captionBlockId: 'B3',
          memberIds: ['p2-i0'], availability: 'inline', reasons: [],
        },
      ],
      links: [
        { from: 'B3', to: 'F1', kind: 'caption' },
        { from: 'B2', to: 'F1', kind: 'mentions' },
      ],
      warnings: [],
    },
  }
}

describe('documentStructure repository', () => {
  it('stores, reads, atomically replaces and cascade-deletes canonical PDF analysis', () => {
    const db = createDb()
    seedDoc(db, 'pdf-1')
    const repo = createDocumentStructureRepository(db)

    expect(repo.get('pdf-1')).toBeNull()
    const analysis = sampleAnalysis('pdf-1')
    repo.put(analysis)
    expect(repo.get('pdf-1')).toEqual(analysis)

    const updated: PdfAnalysis = {
      ...analysis,
      structure: { ...analysis.structure, warnings: ['p2: graphics-budget-exceeded'] },
    }
    repo.put(updated)
    expect(repo.get('pdf-1')).toEqual(updated)

    db.prepare('DELETE FROM documents WHERE id = ?').run('pdf-1')
    expect(db.prepare('SELECT COUNT(*) AS n FROM document_structures').get()).toEqual({ n: 0 })
  })

  it('rejects stale source hashes, unsupported versions, invalid geometry/links, and non-PDF documents', () => {
    const db = createDb()
    seedDoc(db, 'pdf-1', 'pdf', 'a'.repeat(64))
    seedDoc(db, 'doc-1', 'docx', 'b'.repeat(64))
    const repo = createDocumentStructureRepository(db)

    expect(() => repo.put(sampleAnalysis('pdf-1', 'b'.repeat(64)))).toThrow('来源版本已过期')
    expect(() => repo.put({ ...sampleAnalysis('pdf-1'), extractionVersion: 'pdfjs-layout-v1' })).toThrow('版本不受支持')
    expect(() => repo.put(sampleAnalysis('doc-1', 'b'.repeat(64)))).toThrow('仅 PDF 支持解析')
    expect(repo.get('doc-1')).toBeNull()

    const badLink = sampleAnalysis('pdf-1')
    badLink.structure.links.push({ from: 'B1', to: 'F99', kind: 'mentions' })
    expect(() => repo.put(badLink)).toThrow('内容无效')

    const badBox = sampleAnalysis('pdf-1')
    badBox.structure.blocks[0].box = { x: -0.1, y: 0.1, width: 0.5, height: 0.1 }
    expect(() => repo.put(badBox)).toThrow('内容无效')

    const badPage = sampleAnalysis('pdf-1')
    badPage.structure.blocks[0].page = 9
    expect(() => repo.put(badPage)).toThrow('内容无效')

    expect(db.prepare('SELECT COUNT(*) AS n FROM document_structures').get()).toEqual({ n: 0 })
  })

  it('treats stored rows whose source_hash no longer matches documents.source_hash as cache misses', () => {
    const db = createDb()
    seedDoc(db, 'pdf-1', 'pdf', 'a'.repeat(64))
    const repo = createDocumentStructureRepository(db)
    repo.put(sampleAnalysis('pdf-1', 'a'.repeat(64)))
    expect(repo.get('pdf-1')).not.toBeNull()

    db.prepare('UPDATE documents SET source_hash = ? WHERE id = ?').run('c'.repeat(64), 'pdf-1')
    expect(repo.get('pdf-1')).toBeNull()
  })
})
