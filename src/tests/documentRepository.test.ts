// @vitest-environment node
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentRepository } from '../../electron/db/document'
import type { LocalDocument } from '../types/document'

let db: Database.Database
beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 1)
})
afterEach(() => db.close())
const document = (id = 'doc-a'): LocalDocument => ({
  id, knowledgeBaseId: 'kb', type: 'pdf', title: 'Paper', creators: [], description: '', year: 0,
  tags: [], status: 'unread', sourceName: 'paper.pdf', sourceHash: 'a'.repeat(64), sourceSize: 20,
  addedAt: 1, updatedAt: 1,
})
it('stores canonical DTOs without file paths and lists newest first', () => {
  const repo = createDocumentRepository(db)
  repo.create(document())
  repo.create({ ...document('doc-b'), addedAt: 2 })
  expect(repo.list().map(row => row.id)).toEqual(['doc-b', 'doc-a'])
  expect(repo.get('doc-a')).toEqual(document())
  repo.remove('doc-a')
  expect(repo.get('doc-a')).toBeNull()
})
it('validates IDs, types, names, hashes, sizes and the knowledge base at runtime', () => {
  const repo = createDocumentRepository(db)
  for (const patch of [
    { id: '../escape' }, { id: {} }, { type: 'doc' }, { sourceName: '/secret/paper.pdf' },
    { sourceHash: 'wrong' }, { sourceSize: -1 }, { knowledgeBaseId: 'missing' },
  ]) expect(() => repo.create({ ...document(), ...patch } as LocalDocument)).toThrow()
  expect(repo.list()).toEqual([])
})
it('scopes registered resources to their owning document', () => {
  const repo = createDocumentRepository(db)
  repo.create(document())
  repo.create(document('doc-b'))
  db.prepare('INSERT INTO document_resources VALUES (?,?,?,?,?,?)').run('image', 'doc-b', 'image.png', 'image/png', 'a'.repeat(64), 3)
  expect(repo.getResource('doc-a', 'image')).toBeNull()
  expect(repo.getResource('doc-b', 'image')?.mime).toBe('image/png')
})
it('resolves a canonical protocol host to its unique original ID without weakening exact-ID lookups', () => {
  const repo = createDocumentRepository(db)
  repo.create(document('Legacy-Doc'))
  expect(repo.getByProtocolHost('legacy-doc')?.id).toBe('Legacy-Doc')
  expect(repo.get('legacy-doc')).toBeNull()
  expect(repo.getByProtocolHost('missing')).toBeNull()
  expect(() => repo.getByProtocolHost('../legacy-doc')).toThrow()
  expect(() => repo.create(document('legacy-doc'))).toThrow('文档 ID 已存在')
  db.prepare(`INSERT INTO documents SELECT 'legacy-doc', knowledge_base_id, type, title, creators,
    description, year, tags, status, source_name, source_hash, source_size, added_at, updated_at
    FROM documents WHERE id='Legacy-Doc'`).run()
  expect(repo.getByProtocolHost('legacy-doc')).toBeNull()
  expect(repo.getByProtocolHost('Legacy-Doc')).toBeNull()
})
it('updates mutable metadata on all formats while preserving source identity and validating targets', () => {
  const repo = createDocumentRepository(db)
  repo.create({ ...document('Word-ID'), type: 'docx' })
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('other', 'Other', 1)
  repo.update('Word-ID', { title: 'Edited', creators: ['Ada'], status: 'done', knowledgeBaseId: 'other' })
  expect(repo.get('Word-ID')).toMatchObject({ title: 'Edited', creators: ['Ada'], status: 'done', knowledgeBaseId: 'other', type: 'docx', sourceHash: 'a'.repeat(64) })
  for (const patch of [{ type: 'pdf' }, { sourceName: 'other.docx' }, { id: 'x' }, { year: '2026' }, { creators: [5] }, { status: 'bad' }, { knowledgeBaseId: 'missing' }]) {
    expect(() => repo.update('Word-ID', patch as never)).toThrow()
  }
  expect(repo.get('Word-ID')?.knowledgeBaseId).toBe('other')
  expect(() => repo.update('missing', { title: 'Edit' })).toThrow()
})
