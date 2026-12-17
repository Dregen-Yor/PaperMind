// @vitest-environment node
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { MULTIMODAL_PDF_PARSER_KEY } from '../utils/pdfSummaryCatalog'
import { describe, expect, it } from 'vitest'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentSummaryRepository, validateDocumentSummaryBackup } from '../../electron/db/documentSummary'

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII='
function setup() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 0)
  db.prepare("INSERT INTO documents(id,knowledge_base_id,source_name,source_hash,added_at,type,source_size,updated_at) VALUES (?,?,?,?,?,'pdf',0,0)").run('p', 'kb', 'p.pdf', 'a'.repeat(64), 0)
  return db
}

describe('PDF document summary persistence', () => {
  it('stores paper material versions and real image assets', () => {
    const db = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      const record = repo.save({ kind: 'paper', sourceId: 'p', slot: 'materials', sourceHash: 'a'.repeat(64), payload: '{"assets":[]}' })
      expect(repo.get('paper', 'p', 'materials')).toEqual(record)
      expect(() => repo.get('web', 'snapshot', 'materials')).toThrow('网页摘要')
      const first = repo.saveAsset('paper', 'p', png)
      expect(repo.saveAsset('paper', 'p', png)).toBe(first)
      expect(repo.readAsset(first)).toBe(png)
      db.prepare('DELETE FROM documents WHERE id=?').run('p')
      expect(repo.readAsset(first)).toBeNull()
      expect(repo.get('paper', 'p', 'materials')).toBeNull()
    } finally { db.close() }
  })

  it('rejects late writes to deleted sources, invalid JSON and disguised image payloads', () => {
    const db = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      expect(() => repo.save({ kind: 'paper', sourceId: 'missing', slot: 'report', sourceHash: 'x', payload: '{}' })).toThrow()
      expect(() => repo.save({ kind: 'paper', sourceId: 'p', slot: 'report', sourceHash: 'x', payload: 'not-json' })).toThrow()
      expect(() => repo.saveAsset('paper', 'p', 'data:image/png;base64,aGVsbG8=')).toThrow()
      expect(repo.readAsset('../../private-key')).toBeNull()
    } finally { db.close() }
  })

  it('roundtrips paper backups and rejects web records and tampered identities before import', () => {
    const db = setup()
    const restored = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      const id = repo.saveAsset('paper', 'p', png)
      repo.save({ kind: 'paper', sourceId: 'p', slot: 'report', sourceHash: 'v1', payload: JSON.stringify({ content: `![Original](asset:${id})` }) })
      const backup = repo.exportBackup()
      const target = createDocumentSummaryRepository(restored)
      target.importBackup(backup)
      expect(target.get('paper', 'p', 'report')?.payload).toContain(id)
      expect(target.readAsset(id)).toBe(png)
      const corrupted = structuredClone(backup)
      corrupted.assets[0].id = 'f'.repeat(64)
      expect(() => validateDocumentSummaryBackup(corrupted)).toThrow()
      expect(() => validateDocumentSummaryBackup({ ...backup, assets: [] })).toThrow('素材')
      expect(() => validateDocumentSummaryBackup(
        { records: [{ ...backup.records[0], kind: 'web', sourceId: 'snapshot' }], assets: [] },
        new Set(['p']),
        new Set(),
      )).toThrow('来源不存在')
      expect(() => target.importBackup(corrupted)).toThrow()
      expect(target.readAsset(id)).toBe(png)
    } finally { db.close(); restored.close() }
  })
})

describe('structured PDF publication', () => {
  const sourceHash = 'b'.repeat(64)
  const row = { sourceId: 'p', kind: 'paper' as const, sourceHash }
  const report = { documentId: 'p', content: 'text', sources: [], truncated: false }
  const parserKey = MULTIMODAL_PDF_PARSER_KEY
  const figure = { id: 'F1', kind: 'figure', page: 0,
    box: { x: 0.1, y: 0.1, width: 0.3, height: 0.2 }, availability: 'inline', reasons: [] }
  const objects = [figure, { ...figure, id: 'F2', availability: 'location-only' }]
  const catalogHash = createHash('sha256').update(JSON.stringify([sourceHash, parserKey, objects])).digest('hex')
  function saveMaterials(repo: ReturnType<typeof createDocumentSummaryRepository>) {
    const pageId = repo.saveAsset('paper', 'p', png)
    repo.save({ ...row, slot: 'materials', payload: JSON.stringify({
      parserKey, objects, warnings: [], pages: [{ page: 0, text: 'full text', assetId: pageId }],
    }) })
    return pageId
  }
  function native(content: string, changes: object = {}) {
    return { sourceHash, payload: JSON.stringify({ sourceHash, parserKey, catalogHash, content, truncated: false, objectAssets: [], ...changes }) }
  }

  it('rolls back both reports and the task even on a final SQLite write failure', () => {
    const db = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      saveMaterials(repo)
      repo.publish(report, native('text'))
      expect(JSON.parse(repo.get('paper', 'p', 'task')!.payload)).toEqual({ phase: 'completed' })
      db.exec(`CREATE TRIGGER fail_publication BEFORE UPDATE ON document_summary_records
        WHEN NEW.slot='task' BEGIN SELECT RAISE(ABORT, 'write failed'); END`)
      expect(() => repo.publish({ ...report, content: 'updated' }, native('updated'))).toThrow('write failed')
      expect(repo.get('paper', 'p', 'report')).toMatchObject(native('text'))
      expect(db.prepare('SELECT content FROM document_abstracts').get()).toEqual({ content: 'text' })
    } finally { db.close() }
  })

  it('rejects stale, inconsistent and foreign reports without treating Markdown code as a real reference', () => {
    const db = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      db.prepare("INSERT INTO documents(id,knowledge_base_id,source_name,source_hash,added_at,type,source_size,updated_at) VALUES (?,?,?,?,?,'pdf',0,0)")
        .run('other', 'kb', 'q.pdf', 'f'.repeat(64), 0)
      const assetId = repo.saveAsset('paper', 'other', png)
      const content = '![other](asset:' + assetId + ')'
      const objectAssets = [{ id: 'F1', assetId }]
      expect(() => repo.publish(report, native('text'))).toThrow('版本')
      saveMaterials(repo)
      for (const changes of [{ sourceHash: 'a'.repeat(64) }, { truncated: true }, { content: 'unexpected' }]) {
        expect(() => repo.publish(report, native('text', changes))).toThrow('不一致')
      }
      expect(() => repo.publish({ ...report, content }, native(content, { objectAssets }))).toThrow('不属于')
      expect(() => repo.publish({ ...report, content }, native(content))).toThrow('引用不一致')
      expect(repo.get('paper', 'p', 'report')).toBeNull()
      const code = '`' + content + '`'
      expect(repo.publish({ ...report, content: code }, native(code)).content).toBe(code)
      expect(() => validateDocumentSummaryBackup(repo.exportBackup())).not.toThrow()
    } finally { db.close() }
  })

  it('reclaims obsolete pages only after successful publication and keeps the new report asset', () => {
    const db = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      const pageId = saveMaterials(repo)
      const assetId = repo.saveAsset('paper', 'p', 'data:image/jpeg;base64,/9j/')
      const content = '![Figure](asset:' + assetId + ')'
      expect(() => repo.publish(report, native('text', { catalogHash: 'bad' }))).toThrow()
      expect(repo.readAsset(pageId)).toBe(png)
      repo.publish({ ...report, content }, native(content, { objectAssets: [{ id: 'F1', assetId }] }))
      expect(repo.readAsset(pageId)).toBeNull()
      expect(repo.exportBackup().assets.map(asset => asset.id)).toEqual([assetId])
      validateDocumentSummaryBackup(repo.exportBackup())
      expect(repo.get('paper', 'p', 'materials')!.payload).not.toContain('full text')
    } finally { db.close() }
  })

  it('checks catalog identity and excludes full pages and location-only entries from inline reports', () => {
    const db = setup()
    try {
      const repo = createDocumentSummaryRepository(db)
      const pageId = saveMaterials(repo)
      const imageId = repo.saveAsset('paper', 'p', 'data:image/jpeg;base64,/9j/')
      function publish(id: string, assetId: string, hash = catalogHash) {
        const content = `![Figure](asset:${assetId})`
        return repo.publish({ ...report, content }, native(content, {
          parserKey, catalogHash: hash, objectAssets: [{ id, assetId }],
        }))
      }
      expect(() => publish('F1', pageId)).toThrow('素材')
      expect(() => publish('F2', imageId)).toThrow('素材')
      expect(() => publish('F3', imageId)).toThrow('素材')
      expect(() => publish('F1', imageId, 'd'.repeat(64))).toThrow('目录')
      expect(() => repo.publish(report, native('text', { parserKey: 'old' }))).toThrow('目录')
      expect(publish('F1', imageId).content).toContain(imageId)
    } finally { db.close() }
  })
})
