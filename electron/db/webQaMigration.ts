import { validateWebSummaryImage } from './webSummaryAssetValidation'
import { webSummaryAssetReferences } from '../../src/utils/webSummaryAssets'
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { canonicalWebPageUrl, normalizeWebEntryUrl } from '../../src/utils/webPageUrl'
import { LIVE_WEB_SCHEMA } from './schema'

export const CURRENT_LIVE_WEB_SCHEMA_VERSION = 1
const DOMAIN = 'live-web-domain'
const idPattern = /^[a-f0-9]{64}$/

export interface LiveWebSchemaState {
  phase: 'empty' | 'legacy' | 'current'
  version: number
}

type LegacyPage = {
  id: string
  canonical_url: string
  title: string
  created_at: number
  last_opened_at: number
}
type LegacySnapshot = {
  id: string
  page_id: string
  final_url: string
  title: string
  captured_at: number
  content_hash: string
  last_seen_at: number
}
type LegacyMessage = {
  id: string
  session_id: string
  role: 'user' | 'assistant'
  content: string
  status: string
  error: string
  model_id: string
  created_at: number
}
type LegacyReport = {
  source_id: string
  payload: string
  updated_at: number
  page_id: string
  final_url: string
  title: string
  captured_at: number
  content_hash: string
}

function tableNames(db: Database.Database) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[])
}

function columns(db: Database.Database, table: string) {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name))
}

function referencesTable(db: Database.Database, names: Set<string>, target: string) {
  const normalizedTarget = target.toLowerCase()
  for (const name of names) {
    const identifier = name.replaceAll('"', '""')
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list("${identifier}")`).all() as Array<{ table: string }>
    if (foreignKeys.some(row => row.table.toLowerCase() === normalizedTarget)) return true
  }
  return false
}

export function inspectLiveWebSchema(db: Database.Database): LiveWebSchemaState {
  const names = tableNames(db)
  const version = names.has('papermind_schema_versions')
    ? (db.prepare('SELECT version FROM papermind_schema_versions WHERE domain=?').pluck().get(DOMAIN) as number | undefined) ?? 0
    : 0
  if (!Number.isSafeInteger(version) || version < 0 || version > CURRENT_LIVE_WEB_SCHEMA_VERSION) {
    throw new Error('不支持的实时网页数据库版本')
  }
  const hasPage = names.has('web_pages')
  const hasLegacy = names.has('web_snapshots')
  const hasCurrent = names.has('web_summaries') || names.has('web_summary_assets')
    || (hasPage && columns(db, 'web_pages').has('entry_url'))
  const currentRequired = ['web_pages', 'web_qa_sessions', 'web_qa_messages', 'web_summaries', 'web_summary_assets']
  const currentComplete = version === CURRENT_LIVE_WEB_SCHEMA_VERSION
    && currentRequired.every(name => names.has(name)) && columns(db, 'web_pages').has('entry_url')
  if (!hasPage && !hasLegacy && !hasCurrent) {
    if (version !== 0) throw new Error('实时网页数据库结构与版本不一致')
    return { phase: 'empty', version }
  }
  if (hasLegacy) {
    if (currentComplete) {
      const snapshotCount = db.prepare('SELECT COUNT(*) FROM web_snapshots').pluck().get() as number
      if (snapshotCount !== 0 || referencesTable(db, names, 'web_snapshots')) {
        throw new Error('旧实时网页数据库结构不完整')
      }
      return { phase: 'current', version }
    }
    const required = ['web_snapshots', 'web_qa_sessions', 'web_qa_messages',
      'document_summary_records', 'document_summary_assets']
    if (version !== 0 || hasCurrent || !required.every(name => names.has(name))
      || (hasPage && !columns(db, 'web_pages').has('canonical_url'))
      || (!hasPage && columns(db, 'web_snapshots').has('page_id'))) throw new Error('旧实时网页数据库结构不完整')
    return { phase: 'legacy', version }
  }
  if (!currentComplete) throw new Error('实时网页数据库结构与版本不一致')
  return { phase: 'current', version }
}

function createNextTables(db: Database.Database) {
  db.exec(`
    CREATE TABLE web_pages_next (
      id TEXT PRIMARY KEY, entry_url TEXT NOT NULL UNIQUE, last_final_url TEXT NOT NULL,
      title TEXT NOT NULL, created_at INTEGER NOT NULL, last_opened_at INTEGER NOT NULL
    );
    CREATE TABLE web_qa_sessions_next (
      id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES web_pages_next(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE web_qa_messages_next (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES web_qa_sessions_next(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('completed','streaming','failed','cancelled','interrupted')),
      error TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '', source_url TEXT,
      source_title TEXT, source_hash TEXT, source_read_at INTEGER, created_at INTEGER NOT NULL,
      CHECK((role='user' AND source_url IS NOT NULL AND source_title IS NOT NULL
          AND source_hash IS NOT NULL AND source_read_at IS NOT NULL)
        OR (role='assistant' AND source_url IS NULL AND source_title IS NULL
          AND source_hash IS NULL AND source_read_at IS NULL))
    );
    CREATE TABLE web_summaries_next (
      id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES web_pages_next(id) ON DELETE CASCADE,
      content TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('generating','completed','failed','cancelled','interrupted')),
      error TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0 CHECK(truncated IN (0,1)),
      source_url TEXT NOT NULL, source_title TEXT NOT NULL, source_hash TEXT NOT NULL,
      source_read_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE web_summary_assets_next (
      id TEXT PRIMARY KEY, summary_id TEXT NOT NULL REFERENCES web_summaries_next(id) ON DELETE CASCADE,
      mime TEXT NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/webp')), bytes BLOB NOT NULL
    );
    CREATE TABLE document_summary_records_next (
      kind TEXT NOT NULL CHECK(kind='document'), source_id TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('materials','report','task')), source_hash TEXT NOT NULL,
      payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      PRIMARY KEY(kind,source_id,slot), CHECK(document_id=source_id)
    );
    CREATE TABLE document_summary_assets_next (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind='document'), source_id TEXT NOT NULL,
      mime TEXT NOT NULL, bytes BLOB NOT NULL,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      CHECK(document_id=source_id)
    );
  `)
}

function summaryId(snapshotId: string) {
  return createHash('sha256').update('legacy-web-summary').update('\0').update(snapshotId).digest('hex')
}

function oldAssetIdentity(sourceId: string, mime: string, bytes: Buffer) {
  return createHash('sha256').update('web').update('\0').update(sourceId).update('\0')
    .update(mime).update('\0').update(bytes).digest('hex')
}

function newAssetIdentity(owner: string, mime: string, bytes: Buffer) {
  return createHash('sha256').update(owner).update('\0').update(mime).update('\0').update(bytes).digest('hex')
}

function prepareLegacyPages(db: Database.Database) {
  const fields = columns(db, 'web_snapshots')
  if (!fields.has('last_seen_at')) {
    db.exec('ALTER TABLE web_snapshots ADD COLUMN last_seen_at INTEGER')
    db.exec('UPDATE web_snapshots SET last_seen_at=captured_at')
  }
  if (fields.has('page_id')) return
  db.exec(`CREATE TABLE IF NOT EXISTS web_pages (
    id TEXT PRIMARY KEY,canonical_url TEXT NOT NULL UNIQUE,title TEXT NOT NULL,
    created_at INTEGER NOT NULL,last_opened_at INTEGER NOT NULL
  ); ALTER TABLE web_snapshots ADD COLUMN page_id TEXT`)
  const pages = db.prepare(`INSERT INTO web_pages VALUES (?,?,?,?,?)
    ON CONFLICT(canonical_url) DO UPDATE SET last_opened_at=excluded.last_opened_at,title=excluded.title
    RETURNING id`)
  const update = db.prepare('UPDATE web_snapshots SET page_id=? WHERE id=?')
  const snapshots = db.prepare('SELECT id,final_url,title,captured_at FROM web_snapshots ORDER BY captured_at,id').all() as LegacySnapshot[]
  for (const snapshot of snapshots) {
    const url = canonicalWebPageUrl(snapshot.final_url)
    const id = createHash('sha256').update('web-page:' + url).digest('hex')
    const pageId = pages.pluck().get(id, url, snapshot.title, snapshot.captured_at, snapshot.captured_at)
    update.run(pageId, snapshot.id)
  }
}

function copyPages(db: Database.Database) {
  const pages = db.prepare('SELECT * FROM web_pages ORDER BY created_at,id').all() as LegacyPage[]
  const snapshots = db.prepare(`SELECT id,page_id,final_url,title,captured_at,content_hash,last_seen_at
    FROM web_snapshots ORDER BY last_seen_at DESC,captured_at DESC,id DESC`).all() as LegacySnapshot[]
  const latest = new Map<string, LegacySnapshot>()
  for (const snapshot of snapshots) if (!latest.has(snapshot.page_id)) latest.set(snapshot.page_id, snapshot)
  const insert = db.prepare(`INSERT INTO web_pages_next
    (id,entry_url,last_final_url,title,created_at,last_opened_at) VALUES (?,?,?,?,?,?)`)
  for (const page of pages) {
    const entryUrl = normalizeWebEntryUrl(page.canonical_url)
    const current = latest.get(page.id)
    const finalUrl = normalizeWebEntryUrl(current?.final_url ?? entryUrl)
    insert.run(page.id, entryUrl, finalUrl, current?.title.trim() || page.title.trim() || finalUrl,
      page.created_at, page.last_opened_at)
  }
}

function copySessionsAndMessages(db: Database.Database) {
  db.exec(`INSERT INTO web_qa_sessions_next(id,page_id,created_at,updated_at)
    SELECT s.id,v.page_id,s.created_at,s.updated_at
    FROM web_qa_sessions s JOIN web_snapshots v ON v.id=s.snapshot_id`)
  const rows = db.prepare(`SELECT m.*,v.final_url,v.title,v.content_hash,v.captured_at
    FROM web_qa_messages m
    JOIN web_qa_sessions s ON s.id=m.session_id
    JOIN web_snapshots v ON v.id=s.snapshot_id
    ORDER BY m.session_id,m.created_at,m.rowid`).all() as Array<LegacyMessage & {
      final_url: string; title: string; content_hash: string; captured_at: number
    }>
  const insert = db.prepare(`INSERT INTO web_qa_messages_next
    (id,session_id,role,content,status,error,model_id,source_url,source_title,source_hash,source_read_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
  const roles = new Map<string, Array<'user' | 'assistant'>>()
  for (const row of rows) {
    if (row.role !== 'user' && row.role !== 'assistant') throw new Error('旧网页问答角色无效')
    roles.set(row.session_id, [...(roles.get(row.session_id) ?? []), row.role])
    insert.run(row.id, row.session_id, row.role, row.content, row.status, row.error, row.model_id,
      row.role === 'user' ? normalizeWebEntryUrl(row.final_url) : null, row.role === 'user' ? row.title.trim() || normalizeWebEntryUrl(row.final_url) : null,
      row.role === 'user' ? row.content_hash : null, row.role === 'user' ? row.captured_at : null, row.created_at)
  }
  let repairedTails = 0
  for (const [sessionId, sequence] of roles) {
    for (let index = 0; index < sequence.length; index++) {
      const expected = index % 2 === 0 ? 'user' : 'assistant'
      if (sequence[index] !== expected) throw new Error('旧网页问答配对无效')
    }
    if (sequence.at(-1) === 'user') {
      repairedTails++
      const last = db.prepare(`SELECT created_at FROM web_qa_messages_next
        WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(sessionId) as { created_at: number }
      const id = createHash('sha256').update('legacy-interrupted').update('\0').update(sessionId).digest('hex')
      insert.run(id, sessionId, 'assistant', '', 'interrupted', '迁移前回答未完成，请重试。', '',
        null, null, null, null, last.created_at + 1)
    }
  }
  return repairedTails
}

function copySummaries(db: Database.Database) {
  if (db.prepare(`SELECT 1 FROM document_summary_records r WHERE r.kind='web' AND r.slot='report'
    AND NOT EXISTS(SELECT 1 FROM web_snapshots s WHERE s.id=r.source_id) LIMIT 1`).get()) {
    throw new Error('旧网页摘要来源不存在')
  }
  const reports = db.prepare(`SELECT r.source_id,r.payload,r.updated_at,v.page_id,v.final_url,v.title,
    v.captured_at,v.content_hash FROM document_summary_records r
    JOIN web_snapshots v ON v.id=r.source_id WHERE r.kind='web' AND r.slot='report'
    ORDER BY r.updated_at,r.source_id`).all() as LegacyReport[]
  const insertSummary = db.prepare(`INSERT INTO web_summaries_next
    (id,page_id,content,status,error,model_id,truncated,source_url,source_title,source_hash,
      source_read_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const insertAsset = db.prepare('INSERT INTO web_summary_assets_next(id,summary_id,mime,bytes) VALUES (?,?,?,?)')
  for (const report of reports) {
    let payload: Record<string, unknown>
    try { payload = JSON.parse(report.payload) as Record<string, unknown> }
    catch { throw new Error('旧网页摘要内容无效') }
    if (!payload || typeof payload !== 'object' || typeof payload.content !== 'string' || !payload.content.trim()) {
      throw new Error('旧网页摘要内容无效')
    }
    const id = summaryId(report.source_id)
    let content = payload.content
    const references = webSummaryAssetReferences(content)
    const assets: Array<{ id: string; mime: string; bytes: Buffer }> = []
    let assetBytes = 0
    for (const oldId of references) {
      const asset = db.prepare(`SELECT id,mime,bytes FROM document_summary_assets
        WHERE id=? AND kind='web' AND source_id=?`).get(oldId, report.source_id) as {
          id: string; mime: string; bytes: Buffer
        } | undefined
      if (!asset || !idPattern.test(asset.id)) throw new Error('旧网页摘要缺少引用素材')
      const bytes = asset.bytes
      assetBytes = validateWebSummaryImage(asset.mime, bytes, assetBytes)
      if (oldAssetIdentity(report.source_id, asset.mime, bytes) !== asset.id) throw new Error('旧网页摘要素材身份无效')
      const nextId = newAssetIdentity(id, asset.mime, bytes)
      assets.push({ id: nextId, mime: asset.mime, bytes })
      content = content.replaceAll(`asset:${oldId}`, `asset:${nextId}`)
    }
    const createdAt = Number.isSafeInteger(payload.createdAt) && Number(payload.createdAt) >= 0
      ? Number(payload.createdAt) : report.updated_at
    insertSummary.run(id, report.page_id, content, 'completed', '',
      typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : 'legacy-summary', payload.truncated === true ? 1 : 0,
      normalizeWebEntryUrl(report.final_url), report.title.trim() || normalizeWebEntryUrl(report.final_url),
      report.content_hash.toLowerCase(), report.captured_at, createdAt, Math.max(createdAt, report.updated_at))
    for (const asset of assets) insertAsset.run(asset.id, id, asset.mime, asset.bytes)
  }
  return reports.length
}

function checkCounts(db: Database.Database, legacy: { pages: number; sessions: number; messages: number }, summaries: number) {
  const count = (table: string) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
  for (const table of ['web_pages', 'web_qa_sessions', 'web_qa_messages']) {
    if (db.prepare(`SELECT id FROM ${table} EXCEPT SELECT id FROM ${table}_next LIMIT 1`).get()) {
      throw new Error('实时网页迁移遗失来源记录')
    }
  }
  if (count('web_pages_next') !== legacy.pages || count('web_qa_sessions_next') !== legacy.sessions
    || count('web_qa_messages_next') !== legacy.messages || count('web_summaries_next') !== summaries) {
    throw new Error('实时网页迁移数量校验失败')
  }
}

function replaceTables(db: Database.Database) {
  db.exec(`
    INSERT INTO document_summary_records_next(kind,source_id,slot,source_hash,payload,updated_at,document_id)
      SELECT kind,source_id,slot,source_hash,payload,updated_at,document_id
      FROM document_summary_records WHERE kind='document';
    INSERT INTO document_summary_assets_next(id,kind,source_id,mime,bytes,document_id)
      SELECT id,kind,source_id,mime,bytes,document_id
      FROM document_summary_assets WHERE kind='document';
    DROP TABLE document_summary_assets;
    DROP TABLE document_summary_records;
    DROP TABLE web_qa_messages;
    DROP TABLE web_qa_sessions;
    DROP TABLE web_snapshots;
    DROP TABLE web_pages;
    ALTER TABLE web_pages_next RENAME TO web_pages;
    ALTER TABLE web_qa_sessions_next RENAME TO web_qa_sessions;
    ALTER TABLE web_qa_messages_next RENAME TO web_qa_messages;
    ALTER TABLE web_summaries_next RENAME TO web_summaries;
    ALTER TABLE web_summary_assets_next RENAME TO web_summary_assets;
    ALTER TABLE document_summary_records_next RENAME TO document_summary_records;
    ALTER TABLE document_summary_assets_next RENAME TO document_summary_assets;
    CREATE INDEX idx_web_qa_sessions_page ON web_qa_sessions(page_id,updated_at DESC);
    CREATE INDEX idx_web_qa_messages_session ON web_qa_messages(session_id,created_at);
    CREATE INDEX idx_web_summaries_page ON web_summaries(page_id,created_at DESC);
    CREATE INDEX idx_web_summary_assets_summary ON web_summary_assets(summary_id);
  `)
}

// The marker is committed only after both the database and WAL have been reclaimed.
// A crash or a busy reader leaves cleanup pending for the next launch.
const cleanupDomain = 'live-web-storage-cleanup'
function finishStorageCleanup(db: Database.Database) {
  if (db.prepare('SELECT 1 FROM papermind_schema_versions WHERE domain=?').get(cleanupDomain)) return
  db.exec('VACUUM')
  const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
  if (checkpoint[0]?.busy !== 0) throw new Error('旧网页存储清理未完成，请关闭其他实例后重试')
  db.prepare('INSERT INTO papermind_schema_versions(domain,version) VALUES (?,1)').run(cleanupDomain)
}

export function migrateLiveWebRecords(db: Database.Database): LiveWebSchemaState {
  const state = inspectLiveWebSchema(db)
  if (state.phase === 'current') {
    if (tableNames(db).has('web_snapshots')) {
      db.transaction(() => {
        const lockedState = inspectLiveWebSchema(db)
        if (lockedState.phase === 'current' && tableNames(db).has('web_snapshots')) {
          db.exec('DROP TABLE web_snapshots')
        }
      }).immediate()
    }
    finishStorageCleanup(db)
    return inspectLiveWebSchema(db)
  }
  if (state.phase === 'empty') {
    db.transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS papermind_schema_versions(domain TEXT PRIMARY KEY,version INTEGER NOT NULL)')
      db.exec(LIVE_WEB_SCHEMA)
      db.prepare('INSERT INTO papermind_schema_versions(domain,version) VALUES (?,1)').run(cleanupDomain)
    })()
    return inspectLiveWebSchema(db)
  }
  db.transaction(() => {
    const count = (table: string) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
    prepareLegacyPages(db)
    for (const [child, key, parent] of [
      ['web_qa_messages', 'session_id', 'web_qa_sessions'], ['web_qa_sessions', 'snapshot_id', 'web_snapshots'],
      ['web_snapshots', 'page_id', 'web_pages'],
    ]) {
      if (db.prepare(`SELECT c.id FROM ${child} c LEFT JOIN ${parent} p ON p.id=c.${key} WHERE p.id IS NULL LIMIT 1`).get()) {
        throw new Error('旧网页问答或来源存在孤立记录')
      }
    }
    const legacy = { pages: count('web_pages'), sessions: count('web_qa_sessions'), messages: count('web_qa_messages') }
    createNextTables(db)
    copyPages(db)
    legacy.messages += copySessionsAndMessages(db)
    const summaries = copySummaries(db)
    checkCounts(db, legacy, summaries)
    replaceTables(db)
    db.prepare(`INSERT INTO papermind_schema_versions(domain,version) VALUES (?,?)
      ON CONFLICT(domain) DO UPDATE SET version=excluded.version`).run(DOMAIN, CURRENT_LIVE_WEB_SCHEMA_VERSION)
    if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('实时网页迁移外键校验失败')
  })()
  finishStorageCleanup(db)
  return inspectLiveWebSchema(db)
}
