// @vitest-environment node
import Database from 'better-sqlite3'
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
