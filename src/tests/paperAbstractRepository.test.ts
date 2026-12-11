// @vitest-environment node
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createPaperAbstractRepository } from '../../electron/db/paperAbstract'

describe('saved paper abstracts', () => {
  it('stores one report per paper, updates it and deletes it with the paper', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(DOCUMENT_SCHEMA)
    db.prepare('INSERT INTO knowledge_bases (id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 0)
    db.prepare("INSERT INTO documents (id,knowledge_base_id,source_name,source_hash,added_at,type,source_size,updated_at) VALUES (?,?,?,?,?,'pdf',0,0)").run('paper', 'kb', 'p.pdf', 'a'.repeat(64), 0)
    try {
      const repo = createPaperAbstractRepository(db)
      expect(repo.get('paper')).toBeNull()
      const first = repo.save({ documentId: 'paper', content: '# Initial', sources: [{ label: '图1', documentId: 'paper', startPage: 2 }], truncated: true })
      expect(repo.get('paper')).toEqual(first)
      const final = repo.save({ documentId: 'paper', content: '# Complete', sources: first.sources, truncated: false })
      expect(repo.get('paper')).toEqual(final)
      expect(db.prepare('SELECT COUNT(*) AS count FROM document_abstracts').get()).toEqual({ count: 1 })
      db.prepare('DELETE FROM documents WHERE id = ?').run('paper')
      expect(repo.get('paper')).toBeNull()
    } finally { db.close() }
  })

  it('hides an unversioned cached report until a current report replaces it', () => {
    const db = new Database(':memory:')
    db.exec(DOCUMENT_SCHEMA)
    if (!(db.prepare('PRAGMA table_info(document_abstracts)').all() as Array<{ name: string }>).some(column => column.name === 'pipeline_version'))
      db.exec('ALTER TABLE document_abstracts ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 0')
    db.prepare('INSERT INTO knowledge_bases (id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 0)
    db.prepare("INSERT INTO documents (id,knowledge_base_id,source_name,source_hash,added_at,type,source_size,updated_at) VALUES (?,?,?,?,?,'pdf',0,0)").run('paper', 'kb', 'p.pdf', 'a'.repeat(64), 0)
    db.prepare('INSERT INTO document_abstracts (document_id,content,sources_json,truncated,updated_at) VALUES (?,?,?,?,?)')
      .run('paper', '# Old report with icons', '[]', 0, 1)
    try {
      const repo = createPaperAbstractRepository(db)
      expect(repo.get('paper')).toBeNull()
      const fresh = repo.save({ documentId: 'paper', content: '# New filtered report', sources: [], truncated: false })
      expect(repo.get('paper')).toEqual(fresh)
    } finally { db.close() }
  })
})
