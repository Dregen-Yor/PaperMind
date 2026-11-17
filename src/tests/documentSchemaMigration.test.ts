// @vitest-environment node
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { DOCUMENT_SCHEMA, LEGACY_PAPER_SCHEMA } from '../../electron/db/schema'
import {
  CURRENT_DOCUMENT_SCHEMA_VERSION,
  finalizeDocumentSchemaMigration,
  inspectDocumentSchema,
  normalizeLegacyDocumentReferences,
  prepareDocumentSchemaMigration,
  rollbackPreparedDocumentSchemaMigration,
} from '../../electron/db/documentSchemaMigration'

const opened: Database.Database[] = []
function database(schema = LEGACY_PAPER_SCHEMA) {
  const db = new Database(':memory:')
  opened.push(db)
  db.pragma('foreign_keys = ON')
  db.pragma('user_version = 47')
  db.exec(schema)
  return db
}
afterEach(() => { for (const db of opened.splice(0)) db.close() })

function fixture() {
  const db = database()
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('default', 'Library', 1)
  db.prepare('INSERT INTO papers VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('paper-1', 'default', 'Title', '["Author"]', 'Description', 2026, '["tag"]', 'reading', 'source.pdf', '/old/papers/paper-1.pdf', 'a'.repeat(64), 10)
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?)').run('conv-1', 'Chat', '["paper-1"]', 11)
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('msg-1', 'conv-1', 'assistant', 'paperId literal stays', '[{"paperId":"paper-1","startPage":1}]', '', 0, 'paperId context', 'run-1', 'completed', 12)
  db.prepare('INSERT INTO highlights VALUES (?,?,?,?,?,?,?,?,?)').run('h', 'paper-1', 'quote', 1, 'gold', 'note', 2, 7, 13)
  db.prepare('INSERT INTO paper_indexes VALUES (?,?,?,?)').run('paper-1', '{"title":"Index"}', '["page"]', 14)
  db.prepare('INSERT INTO paper_trees VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('paper-1', '{"title":"Tree"}', '[{"text":"block"}]', 1, 'prompt', 'model', 'hash', 'config', 2, 3, 4, 15)
  db.prepare('INSERT INTO document_parses VALUES (?,?,?,?,?)').run('paper-1', 'hash', 'config', '{"paperId":"paper-1","blocks":[]}', 16)
  db.prepare('INSERT INTO document_assets VALUES (?,?,?,?)').run('asset', 'paper-1', 'image/png', Buffer.from([0, 1, 255]))
  db.prepare('INSERT INTO abstract_checkpoints VALUES (?,?,?,?,?,?)').run('paper-1', 'run', 'stage', 0, 'checkpoint', 17)
  db.prepare('INSERT INTO paper_abstracts VALUES (?,?,?,?,?,?)').run('paper-1', 'abstract', '[{"paperId":"paper-1","label":"p1"}]', 1, 18, 2)
  db.prepare('INSERT INTO web_pages VALUES (?,?,?,?,?)').run('web', 'https://example.org', 'Web', 1, 2)
  db.prepare('INSERT INTO web_snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('snapshot', 'web', 'https://example.org', 'Web', '<p>paperId</p>', 2, 'hash', 14, '{"paperId":"leave-web-alone"}', Buffer.from([1, 2]), Buffer.from([3, 4]), 'appearance', 3)
  db.prepare('INSERT INTO web_qa_sessions VALUES (?,?,?,?)').run('session', 'snapshot', 4, 5)
  db.prepare('INSERT INTO web_qa_messages VALUES (?,?,?,?,?,?,?,?)').run('web-msg', 'session', 'assistant', 'web answer', 'completed', '', 'model', 6)
  db.prepare('INSERT INTO document_summary_records VALUES (?,?,?,?,?,?,?,?)')
    .run('paper', 'paper-1', 'report', 'hash', '{"sources":[{"paperId":"paper-1"}],"content":"paperId stays"}', 19, 'paper-1', null)
  db.prepare('INSERT INTO document_summary_records VALUES (?,?,?,?,?,?,?,?)')
    .run('web', 'snapshot', 'report', 'hash', '{ "paperId": "leave-web-alone" }', 20, null, 'snapshot')
  db.prepare('INSERT INTO document_summary_assets VALUES (?,?,?,?,?,?,?)').run('summary-asset', 'paper', 'paper-1', 'image/png', Buffer.from([5, 6]), 'paper-1', null)
  db.prepare('INSERT INTO document_summary_assets VALUES (?,?,?,?,?,?,?)').run('web-asset', 'web', 'snapshot', 'image/png', Buffer.from([7, 8]), null, 'snapshot')
  return db
}
function rows(db: Database.Database, table: string) { return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() }
function tables(db: Database.Database) { return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all() as string[] }
const related = ['highlights', 'document_indexes', 'document_trees', 'document_parses', 'document_assets', 'abstract_checkpoints', 'document_abstracts', 'document_summary_records', 'document_summary_assets']

// These assertions catch lost IDs/data, stale foreign keys, and premature legacy-table deletion.
describe('deterministic document schema migration', () => {
  it('preserves every PDF relation and leaves web schemas, rows, and bytes untouched', () => {
    const db = fixture()
    const webTables = ['web_pages', 'web_snapshots', 'web_qa_sessions', 'web_qa_messages']
    const webBefore = webTables.map(table => ({ rows: rows(db, table), sql: db.prepare('SELECT sql FROM sqlite_master WHERE name=?').pluck().get(table) }))
    const webSummary = db.prepare("SELECT * FROM document_summary_records WHERE kind='web'").get() as Record<string, unknown>
    const webAsset = db.prepare("SELECT * FROM document_summary_assets WHERE kind='web'").get() as Record<string, unknown>
    expect(inspectDocumentSchema(db)).toMatchObject({ phase: 'legacy', version: 0 })
    expect(prepareDocumentSchemaMigration(db)).toMatchObject({ phase: 'prepared', version: 0 })
    expect(tables(db)).not.toContain('papermind_schema_versions')
    expect(db.prepare('SELECT * FROM documents').get()).toEqual({
      id: 'paper-1', knowledge_base_id: 'default', type: 'pdf', title: 'Title', creators: '["Author"]', description: 'Description', year: 2026,
      tags: '["tag"]', status: 'reading', source_name: 'source.pdf', source_hash: 'a'.repeat(64), source_size: 0, added_at: 10, updated_at: 10,
    })
    expect(db.prepare('SELECT document_ids FROM conversations').pluck().get()).toBe('["paper-1"]')
    expect(JSON.parse(db.prepare('SELECT sources FROM messages').pluck().get() as string)).toEqual([{ documentId: 'paper-1', startPage: 1 }])
    expect(db.prepare('SELECT content,context,run_id,run_status FROM messages').get()).toEqual({ content: 'paperId literal stays', context: 'paperId context', run_id: 'run-1', run_status: 'completed' })
    for (const table of related) {
      expect(db.prepare(`SELECT document_id FROM ${table} WHERE document_id=?`).pluck().all('paper-1')).toEqual(['paper-1'])
      const fks = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string; from: string }>
      expect(fks.find(fk => fk.from === 'document_id')?.table).toBe('documents')
      expect(fks.some(fk => fk.table === 'papers' || fk.table.startsWith('__legacy_'))).toBe(false)
    }
    expect(db.prepare('SELECT text,note,start_offset,end_offset FROM highlights').get()).toEqual({ text: 'quote', note: 'note', start_offset: 2, end_offset: 7 })
    expect(db.prepare('SELECT index_json,pages_json,created_at FROM document_indexes').get()).toEqual({ index_json: '{"title":"Index"}', pages_json: '["page"]', created_at: 14 })
    expect(db.prepare('SELECT tree_json,blocks_json,build_config_hash,input_tokens,output_tokens,build_latency_ms FROM document_trees').get()).toEqual({ tree_json: '{"title":"Tree"}', blocks_json: '[{"text":"block"}]', build_config_hash: 'config', input_tokens: 2, output_tokens: 3, build_latency_ms: 4 })
    expect(db.prepare('SELECT bytes FROM document_assets').pluck().get()).toEqual(Buffer.from([0, 1, 255]))
    expect(db.prepare('SELECT content FROM abstract_checkpoints').pluck().get()).toBe('checkpoint')
    expect(JSON.parse(db.prepare('SELECT sources_json FROM document_abstracts').pluck().get() as string)).toEqual([{ documentId: 'paper-1', label: 'p1' }])
    expect(db.prepare('SELECT truncated,pipeline_version FROM document_abstracts').get()).toEqual({ truncated: 1, pipeline_version: 2 })
    expect(db.prepare("SELECT kind,payload FROM document_summary_records WHERE source_id='paper-1'").get()).toEqual({ kind: 'document', payload: '{"sources":[{"documentId":"paper-1"}],"content":"paperId stays"}' })
    expect(db.prepare("SELECT id,kind,bytes FROM document_summary_assets WHERE source_id='paper-1'").get()).toEqual({ id: 'summary-asset', kind: 'document', bytes: Buffer.from([5, 6]) })
    expect(webTables.map(table => ({ rows: rows(db, table), sql: db.prepare('SELECT sql FROM sqlite_master WHERE name=?').pluck().get(table) }))).toEqual(webBefore)
    const { paper_id: _recordOwner, ...recordBefore } = webSummary
    const { paper_id: _assetOwner, ...assetBefore } = webAsset
    expect(db.prepare("SELECT * FROM document_summary_records WHERE kind='web'").get()).toEqual({ ...recordBefore, document_id: null })
    expect(db.prepare("SELECT * FROM document_summary_assets WHERE kind='web'").get()).toEqual({ ...assetBefore, document_id: null })
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('user_version', { simple: true })).toBe(47)
    expect(finalizeDocumentSchemaMigration(db)).toMatchObject({ phase: 'current', version: 1 })
    expect(db.pragma('user_version', { simple: true })).toBe(47)
  })

  it('retains original rows until finalization, is idempotent, and advances only the document-domain version', () => {
    const db = fixture()
    db.exec("CREATE TABLE papermind_schema_versions(domain TEXT PRIMARY KEY,version INTEGER NOT NULL); INSERT INTO papermind_schema_versions VALUES ('other-domain',9),('document-domain',0)")
    prepareDocumentSchemaMigration(db)
    const before = db.serialize()
    expect(prepareDocumentSchemaMigration(db)).toMatchObject({ phase: 'prepared', version: 0 })
    expect(db.serialize()).toEqual(before)
    expect(tables(db).some(name => name.startsWith('__legacy_'))).toBe(true)
    expect(db.prepare("SELECT version FROM papermind_schema_versions WHERE domain='document-domain'").pluck().get()).toBe(0)
    expect(finalizeDocumentSchemaMigration(db)).toMatchObject({ phase: 'current', version: CURRENT_DOCUMENT_SCHEMA_VERSION })
    expect(tables(db).some(name => name.startsWith('__legacy_'))).toBe(false)
    expect(db.prepare("SELECT version FROM papermind_schema_versions WHERE domain='other-domain'").pluck().get()).toBe(9)
    expect(finalizeDocumentSchemaMigration(db)).toMatchObject({ phase: 'current' })
    db.prepare('DELETE FROM documents WHERE id=?').run('paper-1')
    for (const table of related) expect(db.prepare(`SELECT count(*) FROM ${table} WHERE document_id=?`).pluck().get('paper-1')).toBe(0)
    expect(db.prepare("SELECT count(*) FROM document_summary_records WHERE kind='web'").pluck().get()).toBe(1)
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('rolls prepared tables back to the exact original rows and permits retry', () => {
    const db = fixture()
    const originals = tables(db).map(table => ({ table, rows: rows(db, table) }))
    prepareDocumentSchemaMigration(db)
    expect(rollbackPreparedDocumentSchemaMigration(db)).toMatchObject({ phase: 'legacy', version: 0 })
    expect(tables(db)).not.toContain('documents')
    expect(tables(db).some(name => name.startsWith('__legacy_'))).toBe(false)
    for (const original of originals) expect(rows(db, original.table)).toEqual(original.rows)
    expect(tables(db)).toEqual(originals.map(original => original.table))
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(rollbackPreparedDocumentSchemaMigration(db)).toMatchObject({ phase: 'legacy' })
    expect(prepareDocumentSchemaMigration(db)).toMatchObject({ phase: 'prepared' })
  })

  it('creates a fresh database directly with document relations and the current domain version', () => {
    const db = database(DOCUMENT_SCHEMA)
    expect(inspectDocumentSchema(db)).toMatchObject({ phase: 'current', version: CURRENT_DOCUMENT_SCHEMA_VERSION })
    expect(tables(db)).toContain('document_resources')
    expect(tables(db)).not.toContain('papers')
    expect(db.prepare('PRAGMA table_info(conversations)').all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'document_ids' })]))
    expect(prepareDocumentSchemaMigration(db)).toMatchObject({ phase: 'current' })
    const empty = database('')
    expect(prepareDocumentSchemaMigration(empty)).toMatchObject({ phase: 'current', version: CURRENT_DOCUMENT_SCHEMA_VERSION })
  })

  it('initializes an empty document domain at version zero without changing unrelated versions', () => {
    const db = database(`CREATE TABLE papermind_schema_versions(domain TEXT PRIMARY KEY,version INTEGER NOT NULL);
      INSERT INTO papermind_schema_versions VALUES ('document-domain',0),('other-domain',9)`)
    expect(inspectDocumentSchema(db)).toEqual({ phase: 'empty', version: 0 })
    expect(prepareDocumentSchemaMigration(db)).toEqual({ phase: 'current', version: CURRENT_DOCUMENT_SCHEMA_VERSION })
    expect(db.prepare('SELECT domain,version FROM papermind_schema_versions ORDER BY domain').all()).toEqual([
      { domain: 'document-domain', version: CURRENT_DOCUMENT_SCHEMA_VERSION },
      { domain: 'other-domain', version: 9 },
    ])
    expect(db.pragma('user_version', { simple: true })).toBe(47)
    expect(prepareDocumentSchemaMigration(db)).toEqual({ phase: 'current', version: CURRENT_DOCUMENT_SCHEMA_VERSION })
  })

  it('rolls fresh initialization back when its resulting schema version fails validation', () => {
    const db = database(`CREATE TABLE papermind_schema_versions(domain TEXT PRIMARY KEY,version INTEGER NOT NULL);
      INSERT INTO papermind_schema_versions VALUES ('document-domain',0),('other-domain',9);
      CREATE TRIGGER keep_document_version_zero AFTER UPDATE ON papermind_schema_versions
      WHEN NEW.domain='document-domain' BEGIN
        UPDATE papermind_schema_versions SET version=0 WHERE domain='document-domain';
      END`)
    const before = tables(db)
    const versions = rows(db, 'papermind_schema_versions')
    expect(() => prepareDocumentSchemaMigration(db)).toThrow()
    expect(tables(db)).toEqual(before)
    expect(rows(db, 'papermind_schema_versions')).toEqual(versions)
    expect(inspectDocumentSchema(db)).toEqual({ phase: 'empty', version: 0 })
    expect(db.pragma('user_version', { simple: true })).toBe(47)
    db.exec('DROP TRIGGER keep_document_version_zero')
    expect(prepareDocumentSchemaMigration(db)).toEqual({ phase: 'current', version: CURRENT_DOCUMENT_SCHEMA_VERSION })
  })

  it.each([
    ["UPDATE papers SET authors='not-json'", 'authors'],
    ["UPDATE papers SET authors='{}'", 'authors shape'],
    ["UPDATE papers SET tags='not-json'", 'tags'],
    ["UPDATE papers SET tags='[1]'", 'tags shape'],
    ["UPDATE conversations SET paper_ids='not-json'", 'paper_ids'],
    ["UPDATE conversations SET paper_ids='[{}]'", 'paper_ids shape'],
    ["UPDATE messages SET sources='not-json'", 'sources'],
    ["UPDATE messages SET sources='{}'", 'sources shape'],
    ["UPDATE messages SET sources='[{\"paperId\":\"../bad\"}]'", 'source ID'],
    ["UPDATE document_summary_records SET payload='not-json' WHERE kind='paper'", 'summary payload'],
    ["UPDATE document_summary_records SET payload='null' WHERE kind='paper'", 'summary shape'],
    ["UPDATE document_summary_records SET paper_id=NULL WHERE kind='paper'", 'summary owner'],
    ["UPDATE document_summary_assets SET paper_id=NULL WHERE kind='paper'", 'summary asset owner'],
    ["UPDATE document_summary_records SET slot='materials',payload='{\"protocol\":\"parsed-materials-v1\",\"input\":null}' WHERE kind='paper'", 'materials envelope'],
  ])('atomically rejects malformed %s (%s)', (sql) => {
    const db = fixture()
    db.exec(sql)
    const originals = tables(db).map(table => ({ table, rows: rows(db, table) }))
    expect(() => prepareDocumentSchemaMigration(db)).toThrow()
    expect(tables(db)).not.toContain('documents')
    expect(inspectDocumentSchema(db)).toMatchObject({ phase: 'legacy' })
    for (const original of originals) expect(rows(db, original.table)).toEqual(original.rows)
  })

  it('normalizes the known materials input source kind without changing arbitrary kind fields', () => {
    const db = fixture()
    const payload = {
      protocol: 'parsed-materials-v1',
      input: {
        kind: 'paper', sourceId: 'paper-1', title: 'Title', sourceHash: 'hash', parserKey: 'parser',
        document: { version: 1, items: [], warnings: [] },
      },
      other: { kind: 'paper' },
    }
    db.prepare('INSERT INTO document_summary_records VALUES (?,?,?,?,?,?,?,?)')
      .run('paper', 'paper-1', 'materials', 'hash', JSON.stringify(payload), 21, 'paper-1', null)
    prepareDocumentSchemaMigration(db)
    expect(JSON.parse(db.prepare("SELECT payload FROM document_summary_records WHERE kind='document' AND slot='materials'").pluck().get() as string))
      .toEqual({ ...payload, input: { ...payload.input, kind: 'document' } })
    rollbackPreparedDocumentSchemaMigration(db)
    expect(JSON.parse(db.prepare("SELECT payload FROM document_summary_records WHERE kind='paper' AND slot='materials'").pluck().get() as string)).toEqual(payload)
  })

  it('rolls finalization back if the domain-version write fails', () => {
    const db = fixture()
    db.exec('CREATE TABLE papermind_schema_versions(domain TEXT PRIMARY KEY,version INTEGER NOT NULL)')
    prepareDocumentSchemaMigration(db)
    db.exec(`CREATE TRIGGER reject_document_version BEFORE INSERT ON papermind_schema_versions
      WHEN NEW.domain='document-domain' BEGIN SELECT RAISE(ABORT, 'version write failed'); END`)
    const before = tables(db)
    expect(() => finalizeDocumentSchemaMigration(db)).toThrow('version write failed')
    expect(tables(db)).toEqual(before)
    expect(inspectDocumentSchema(db)).toMatchObject({ phase: 'prepared', version: 0 })
    expect(db.prepare('SELECT id FROM __legacy_document_papers').pluck().get()).toBe('paper-1')
    db.exec('DROP TRIGGER reject_document_version')
    expect(finalizeDocumentSchemaMigration(db)).toMatchObject({ phase: 'current', version: 1 })
  })

  it('rejects an orphaned legacy relation without committing any replacement table', () => {
    const db = fixture()
    db.pragma('foreign_keys = OFF')
    db.prepare('UPDATE highlights SET paper_id=?').run('missing-paper')
    db.pragma('foreign_keys = ON')
    const before = tables(db)
    expect(() => prepareDocumentSchemaMigration(db)).toThrow()
    expect(tables(db)).toEqual(before)
    expect(db.prepare('SELECT paper_id FROM highlights').pluck().get()).toBe('missing-paper')
  })

  it('inspects without writes and refuses future versions and incomplete prepared schemas', () => {
    const db = fixture()
    const before = db.serialize()
    expect(inspectDocumentSchema(db)).toEqual({ phase: 'legacy', version: 0 })
    expect(db.serialize()).toEqual(before)
    expect(() => finalizeDocumentSchemaMigration(db)).toThrow()
    prepareDocumentSchemaMigration(db)
    db.exec('DROP TABLE __legacy_document_messages')
    expect(() => inspectDocumentSchema(db)).toThrow()
    const fresh = database(DOCUMENT_SCHEMA)
    fresh.exec("UPDATE papermind_schema_versions SET version=99 WHERE domain='document-domain'")
    expect(() => prepareDocumentSchemaMigration(fresh)).toThrow()
  })

  it('normalizes only reference keys and rejects ambiguous or invalid reference shapes', () => {
    expect(normalizeLegacyDocumentReferences({ paperId: 'p', nested: [{ paperIds: ['p', 'q'], content: 'paperId:p', paperIdentity: 'p' }] }))
      .toEqual({ documentId: 'p', nested: [{ documentIds: ['p', 'q'], content: 'paperId:p', paperIdentity: 'p' }] })
    expect(() => normalizeLegacyDocumentReferences({ paperIds: 'p' })).toThrow()
    expect(() => normalizeLegacyDocumentReferences({ paperId: 'p', documentId: 'q' })).toThrow()
  })
})
