// @vitest-environment node
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createWebQaRepository } from '../../electron/db/webQa'
import { createWebSummaryRepository } from '../../electron/db/webSummary'
import { normalizeLiveWebBackup } from '../../electron/db/backupValidation'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PREPARED_DOCUMENT_SCHEMA } from '../../electron/db/schema'
import {
  CURRENT_LIVE_WEB_SCHEMA_VERSION,
  inspectLiveWebSchema,
  migrateLiveWebRecords,
} from '../../electron/db/webQaMigration'

const opened: Database.Database[] = []
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=', 'base64')

function oldAssetId(sourceId: string, bytes = png) {
  return createHash('sha256').update('web').update('\0').update(sourceId).update('\0')
    .update('image/png').update('\0').update(bytes).digest('hex')
}

function expectedAssetId(summaryId: string, bytes = png) {
  return createHash('sha256').update(summaryId).update('\0').update('image/png')
    .update('\0').update(bytes).digest('hex')
}

function fixture() {
  const db = new Database(':memory:')
  opened.push(db)
  db.pragma('foreign_keys = ON')
  db.exec(PREPARED_DOCUMENT_SCHEMA)
  db.exec(`CREATE TABLE papermind_schema_versions(domain TEXT PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO papermind_schema_versions(domain,version) VALUES ('document-domain',1)`)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 1)
  db.prepare(`INSERT INTO documents
    (id,knowledge_base_id,type,title,source_name,source_hash,source_size,added_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('paper-1', 'kb', 'pdf', 'Paper', 'paper.pdf', 'f'.repeat(64), 3, 1, 1)
  db.prepare('INSERT INTO web_pages(id,canonical_url,title,created_at,last_opened_at) VALUES (?,?,?,?,?)')
    .run('page-1', 'https://example.org/article', 'Article', 10, 30)
  db.prepare('INSERT INTO web_pages(id,canonical_url,title,created_at,last_opened_at) VALUES (?,?,?,?,?)')
    .run('page-2', 'https://example.net/post?x=1', 'Post', 40, 40)
  const insertSnapshot = db.prepare(`INSERT INTO web_snapshots
    (id,page_id,final_url,title,html,captured_at,content_hash,byte_length,preview_json,last_seen_at,archive_mhtml,appearance_hash,visual_pdf)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  insertSnapshot.run('snap-1', 'page-1', 'https://cdn.example.org/article', 'Article v1', '<html>v1</html>', 11,
    'a'.repeat(64), 15, '{"blocks":[]}', 12, Buffer.from('mhtml'), 'appearance-1', Buffer.from('pdf'))
  insertSnapshot.run('snap-2', 'page-1', 'https://cdn.example.org/article?rev=2', 'Article v2', '<html>v2</html>', 20,
    'b'.repeat(64), 15, '{"blocks":[]}', 30, null, '', null)
  insertSnapshot.run('snap-3', 'page-2', 'https://example.net/post?x=1', 'Post', '<html>post</html>', 41,
    'c'.repeat(64), 17, '{"blocks":[]}', 41, null, '', null)
  db.prepare('INSERT INTO web_qa_sessions(id,snapshot_id,created_at,updated_at) VALUES (?,?,?,?)')
    .run('session-1', 'snap-1', 13, 18)
  db.prepare('INSERT INTO web_qa_sessions(id,snapshot_id,created_at,updated_at) VALUES (?,?,?,?)')
    .run('session-2', 'snap-1', 14, 19)
  const insertMessage = db.prepare(`INSERT INTO web_qa_messages
    (id,session_id,role,content,status,error,model_id,created_at) VALUES (?,?,?,?,?,?,?,?)`)
  insertMessage.run('q-1', 'session-1', 'user', 'Question 1', 'completed', '', '', 13)
  insertMessage.run('a-1', 'session-1', 'assistant', 'Answer 1', 'completed', '', 'model-a', 14)
  insertMessage.run('q-2', 'session-1', 'user', 'Question 2', 'completed', '', '', 15)
  insertMessage.run('a-2', 'session-1', 'assistant', 'Partial', 'failed', 'timeout', 'model-a', 16)
  insertMessage.run('q-3', 'session-2', 'user', 'Question 3', 'completed', '', '', 17)
  insertMessage.run('a-3', 'session-2', 'assistant', '', 'cancelled', 'stopped', 'model-b', 18)

  const referenced = oldAssetId('snap-1')
  const unused = oldAssetId('snap-3')
  db.prepare(`INSERT INTO document_summary_records
    (kind,source_id,slot,source_hash,payload,updated_at,document_id,snapshot_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('document', 'paper-1', 'report', 'f'.repeat(64), '{"content":"Paper summary"}', 9, 'paper-1', null)
  db.prepare(`INSERT INTO document_summary_records
    (kind,source_id,slot,source_hash,payload,updated_at,document_id,snapshot_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('web', 'snap-1', 'materials', 'a'.repeat(64), '{"assets":[]}', 16, null, 'snap-1')
  db.prepare(`INSERT INTO document_summary_records
    (kind,source_id,slot,source_hash,payload,updated_at,document_id,snapshot_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('web', 'snap-1', 'report', 'a'.repeat(64), JSON.stringify({
      content: `# Article\n\n![figure](asset:${referenced})`, truncated: false,
      model: 'summary-model', createdAt: 17,
    }), 18, null, 'snap-1')
  db.prepare(`INSERT INTO document_summary_records
    (kind,source_id,slot,source_hash,payload,updated_at,document_id,snapshot_id) VALUES (?,?,?,?,?,?,?,?)`)
    .run('web', 'snap-3', 'report', 'c'.repeat(64), JSON.stringify({
      content: '# Post', truncated: true, model: 'summary-model-2', createdAt: 42,
    }), 43, null, 'snap-3')
  const insertAsset = db.prepare(`INSERT INTO document_summary_assets
    (id,kind,source_id,mime,bytes,document_id,snapshot_id) VALUES (?,?,?,?,?,?,?)`)
  insertAsset.run(referenced, 'web', 'snap-1', 'image/png', png, null, 'snap-1')
  insertAsset.run(unused, 'web', 'snap-3', 'image/png', png, null, 'snap-3')
  return db
}

afterEach(() => { for (const db of opened.splice(0)) db.close() })

describe('live webpage record migration', () => {
  it('preserves pages, complete QA history, summaries, and only referenced assets', () => {
    const db = fixture()
    expect(inspectLiveWebSchema(db)).toEqual({ phase: 'legacy', version: 0 })

    migrateLiveWebRecords(db)
    migrateLiveWebRecords(db)

    expect(inspectLiveWebSchema(db)).toEqual({ phase: 'current', version: CURRENT_LIVE_WEB_SCHEMA_VERSION })
    expect(db.prepare('SELECT COUNT(*) n FROM web_pages').get()).toEqual({ n: 2 })
    expect(db.prepare('SELECT COUNT(*) n FROM web_qa_sessions').get()).toEqual({ n: 2 })
    expect(db.prepare('SELECT COUNT(*) n FROM web_qa_messages').get()).toEqual({ n: 6 })
    expect(db.prepare('SELECT COUNT(*) n FROM web_summaries').get()).toEqual({ n: 2 })
    expect(db.prepare('SELECT COUNT(*) n FROM web_summary_assets').get()).toEqual({ n: 1 })
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='web_snapshots'").get()).toBeUndefined()
    expect(db.prepare("SELECT COUNT(*) n FROM document_summary_records WHERE kind='document'").get())
      .toEqual({ n: 1 })
    expect(db.prepare("SELECT COUNT(*) n FROM document_summary_records WHERE kind='web'").get())
      .toEqual({ n: 0 })

    expect(db.prepare('SELECT entry_url,last_final_url,title FROM web_pages WHERE id=?').get('page-1')).toEqual({
      entry_url: 'https://example.org/article',
      last_final_url: 'https://cdn.example.org/article?rev=2',
      title: 'Article v2',
    })
    expect(db.prepare('SELECT page_id FROM web_qa_sessions WHERE id=?').get('session-2')).toEqual({ page_id: 'page-1' })
    expect(db.prepare(`SELECT source_url,source_title,source_hash,source_read_at
      FROM web_qa_messages WHERE id='q-2'`).get()).toEqual({
      source_url: 'https://cdn.example.org/article', source_title: 'Article v1',
      source_hash: 'a'.repeat(64), source_read_at: 11,
    })
    expect(db.prepare(`SELECT source_url,source_title,source_hash,source_read_at
      FROM web_qa_messages WHERE id='a-2'`).get()).toEqual({
      source_url: null, source_title: null, source_hash: null, source_read_at: null,
    })

    const summary = db.prepare(`SELECT id,content,status,error,model_id,truncated,source_url,
      source_title,source_hash,source_read_at,created_at,updated_at FROM web_summaries
      WHERE page_id='page-1'`).get() as Record<string, unknown>
    expect(summary).toMatchObject({
      status: 'completed', error: '', model_id: 'summary-model', truncated: 0,
      source_url: 'https://cdn.example.org/article', source_title: 'Article v1',
      source_hash: 'a'.repeat(64), source_read_at: 11, created_at: 17, updated_at: 18,
    })
    const asset = db.prepare('SELECT id,summary_id,mime,bytes FROM web_summary_assets').get() as {
      id: string; summary_id: string; mime: string; bytes: Buffer
    }
    expect(asset.id).toBe(expectedAssetId(summary.id as string))
    expect(asset.summary_id).toBe(summary.id)
    expect(asset.mime).toBe('image/png')
    expect(asset.bytes).toEqual(png)
    expect(summary.content).toContain(`asset:${asset.id}`)
    expect(summary.content).not.toContain(oldAssetId('snap-1'))
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('recovers when an older initializer recreates an empty legacy snapshot table', () => {
    const db = fixture()
    migrateLiveWebRecords(db)
    const counts = () => db.prepare(`SELECT
      (SELECT COUNT(*) FROM web_pages) pages,
      (SELECT COUNT(*) FROM web_qa_sessions) sessions,
      (SELECT COUNT(*) FROM web_qa_messages) messages,
      (SELECT COUNT(*) FROM web_summaries) summaries,
      (SELECT COUNT(*) FROM web_summary_assets) assets`).get()
    const before = counts()

    db.exec(PREPARED_DOCUMENT_SCHEMA)
    expect(db.prepare('SELECT COUNT(*) n FROM web_snapshots').get()).toEqual({ n: 0 })

    expect(() => migrateLiveWebRecords(db)).not.toThrow()
    expect(inspectLiveWebSchema(db)).toEqual({ phase: 'current', version: CURRENT_LIVE_WEB_SCHEMA_VERSION })
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_snapshots'").get()).toBeUndefined()
    expect(counts()).toEqual(before)
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('does not discard records from a recreated legacy snapshot table', () => {
    const db = fixture()
    migrateLiveWebRecords(db)
    db.exec(PREPARED_DOCUMENT_SCHEMA)
    db.prepare(`INSERT INTO web_snapshots
      (id,page_id,final_url,title,html,captured_at,content_hash,byte_length,preview_json,
        archive_mhtml,visual_pdf,appearance_hash,last_seen_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'late-snapshot', 'page-1', 'https://example.org/late', 'Late', '<html></html>', 50,
      'd'.repeat(64), 13, '', null, null, '', 50,
    )

    expect(() => migrateLiveWebRecords(db)).toThrow('旧实时网页数据库结构不完整')
    expect(db.prepare('SELECT id FROM web_snapshots').all()).toEqual([{ id: 'late-snapshot' }])
  })

  it('does not drop an empty legacy snapshot table that another table still references', () => {
    const db = fixture()
    migrateLiveWebRecords(db)
    db.exec(`${PREPARED_DOCUMENT_SCHEMA}
      CREATE TABLE stale_snapshot_links (
        id TEXT PRIMARY KEY,
        snapshot_id TEXT REFERENCES WEB_SNAPSHOTS(id) ON DELETE CASCADE
      )`)

    expect(() => migrateLiveWebRecords(db)).toThrow('旧实时网页数据库结构不完整')
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_snapshots'").get()).toEqual({ 1: 1 })
  })

  it('rolls back every copy and deletion when the final version write fails', () => {
    const db = fixture()
    db.exec(`CREATE TRIGGER reject_live_web_version BEFORE INSERT ON papermind_schema_versions
      WHEN NEW.domain='live-web-domain' BEGIN SELECT RAISE(ABORT, 'version write failed'); END`)
    const before = db.serialize()

    expect(() => migrateLiveWebRecords(db)).toThrow('version write failed')

    expect(db.serialize()).toEqual(before)
    expect(inspectLiveWebSchema(db)).toEqual({ phase: 'legacy', version: 0 })
    expect(db.prepare('SELECT html,archive_mhtml,visual_pdf FROM web_snapshots WHERE id=?').get('snap-1'))
      .toEqual({ html: '<html>v1</html>', archive_mhtml: Buffer.from('mhtml'), visual_pdf: Buffer.from('pdf') })
    expect(db.prepare("SELECT COUNT(*) n FROM document_summary_records WHERE kind='web'").get()).toEqual({ n: 3 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_next'").all()).toEqual([])
  })

  it('repairs a legacy user-only tail with an interrupted assistant placeholder', () => {
    const db = fixture()
    db.prepare('INSERT INTO web_qa_sessions(id,snapshot_id,created_at,updated_at) VALUES (?,?,?,?)')
      .run('session-tail', 'snap-2', 50, 50)
    db.prepare(`INSERT INTO web_qa_messages
      (id,session_id,role,content,status,error,model_id,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run('q-tail', 'session-tail', 'user', '没有旧回答的问题', 'completed', '', '', 50)

    migrateLiveWebRecords(db)

    expect(db.prepare(`SELECT role,content,status,error,source_url FROM web_qa_messages
      WHERE session_id='session-tail' ORDER BY created_at,rowid`).all()).toEqual([
      {
        role: 'user',
        content: '没有旧回答的问题',
        status: 'completed',
        error: '',
        source_url: 'https://cdn.example.org/article?rev=2',
      },
      {
        role: 'assistant',
        content: '',
        status: 'interrupted',
        error: '迁移前回答未完成，请重试。',
        source_url: null,
      },
    ])
  })

  it('rejects future and incomplete live-web schemas without writing', () => {
    const db = fixture()
    db.prepare('INSERT INTO papermind_schema_versions(domain,version) VALUES (?,?)').run('live-web-domain', 99)
    const before = db.serialize()
    expect(() => inspectLiveWebSchema(db)).toThrow('版本')
    expect(db.serialize()).toEqual(before)

    db.prepare('DELETE FROM papermind_schema_versions WHERE domain=?').run('live-web-domain')
    db.exec('DROP TABLE web_qa_messages')
    expect(() => inspectLiveWebSchema(db)).toThrow('结构')
  })
  it('upgrades a pre-page schema and normalizes old URLs, titles and model IDs for backup', () => {
    const db = fixture()
    db.pragma('foreign_keys=OFF')
    db.exec(`CREATE TABLE oldest AS SELECT id,final_url,title,html,captured_at,content_hash,byte_length FROM web_snapshots;
      DROP TABLE web_snapshots; ALTER TABLE oldest RENAME TO web_snapshots; DROP TABLE web_pages`)
    db.exec("UPDATE web_snapshots SET final_url='https://EXAMPLE.org:443',title='' WHERE id='snap-1'")
    db.exec(`UPDATE document_summary_records SET payload='{"content":"report","model":""}' WHERE source_id='snap-1' AND slot='report'`)
    db.pragma('foreign_keys=ON')
    migrateLiveWebRecords(db)
    const qa = createWebQaRepository(db).exportBackup()
    const { summaries, assets } = createWebSummaryRepository(db).exportBackup()
    const result = normalizeLiveWebBackup({ ...qa, summaries, summaryAssets: assets })
    expect(result.messages.find(row => row.id === 'q-1')).toMatchObject({
      sourceUrl: 'https://example.org/', sourceTitle: 'https://example.org/',
    })
    expect(result.summaries).toContainEqual(expect.objectContaining({ modelId: 'legacy-summary' }))
  })

  it('reclaims legacy database pages and WAL after commit, retrying an interrupted cleanup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'papermind-web-cleanup-'))
    const path = join(root, 'library.db')
    const marker = 'private-test-dom-mhtml-pdf-'.repeat(300)
    const fixtureDb = fixture()
    fixtureDb.prepare('UPDATE web_snapshots SET html=?,archive_mhtml=?,visual_pdf=?').run(marker, Buffer.from(marker), Buffer.from(marker))
    await fixtureDb.backup(path)
    let disk = new Database(path)
    try {
      disk.pragma('journal_mode=WAL')
      const original = disk.exec.bind(disk)
      const failOnce = vi.spyOn(disk, 'exec').mockImplementation(sql => {
        if (sql === 'VACUUM') throw new Error('interrupted cleanup')
        return original(sql)
      })
      expect(() => migrateLiveWebRecords(disk)).toThrow('interrupted cleanup')
      expect(inspectLiveWebSchema(disk).phase).toBe('current')
      failOnce.mockRestore()
      disk.close()
      disk = new Database(path)
      migrateLiveWebRecords(disk)
      expect(disk.pragma('freelist_count', { simple: true })).toBe(0)
      for (const file of [path, path + '-wal'].filter(existsSync)) {
        expect(readFileSync(file).includes(Buffer.from(marker.slice(0, 128)))).toBe(false)
      }
    } finally {
      disk.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects an orphan legacy report before dropping its only copy', () => {
    const db = fixture()
    db.pragma('foreign_keys=OFF')
    db.exec("UPDATE document_summary_records SET source_id='missing',snapshot_id='missing' WHERE source_id='snap-1' AND slot='report'")
    expect(() => migrateLiveWebRecords(db)).toThrow('摘要来源不存在')
    expect(inspectLiveWebSchema(db).phase).toBe('legacy')
  })
  it('rolls back when a referenced legacy PNG exceeds the v3 pixel budget', () => {
    const db = fixture()
    const large = Buffer.from(png)
    large.writeUInt32BE(4001, 16)
    large.writeUInt32BE(4000, 20)
    const id = oldAssetId('snap-1', large)
    db.prepare('UPDATE document_summary_assets SET id=?,bytes=? WHERE id=?').run(id, large, oldAssetId('snap-1'))
    db.prepare("UPDATE document_summary_records SET payload=? WHERE source_id='snap-1' AND slot='report'")
      .run(JSON.stringify({ content: `![pixel limit](asset:${id})` }))
    const before = db.serialize()
    expect(() => migrateLiveWebRecords(db)).toThrow('pixels')
    expect(db.serialize()).toEqual(before)
  })

  it('rejects an orphan assistant even when a different user-only tail cancels the row-count loss', () => {
    const db = fixture()
    db.pragma('foreign_keys=OFF')
    db.exec("UPDATE web_qa_messages SET session_id='missing' WHERE id='a-2'")
    const before = db.serialize()
    expect(() => migrateLiveWebRecords(db)).toThrow('孤立')
    expect(db.serialize()).toEqual(before)
  })

  it('rejects a session without its source snapshot and leaves it intact', () => {
    const db = fixture()
    db.pragma('foreign_keys=OFF')
    db.exec("UPDATE web_qa_sessions SET snapshot_id='missing' WHERE id='session-1'")
    expect(() => migrateLiveWebRecords(db)).toThrow('孤立')
    expect(inspectLiveWebSchema(db).phase).toBe('legacy')
  })
})
