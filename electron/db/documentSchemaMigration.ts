import type Database from 'better-sqlite3'
import type { LocalDocumentType } from '../../src/types/document'
import { isParsedDocument } from '../../src/utils/doclingDocument'
import { validateDocumentId } from '../../src/utils/documentValidation'
import { normalizeLegacyDocumentReferences } from '../../src/utils/sourceRef'
import { DOCUMENT_SCHEMA, PREPARED_DOCUMENT_SCHEMA } from './schema'

export { normalizeLegacyDocumentReferences }
export const CURRENT_DOCUMENT_SCHEMA_VERSION = 1
const DOMAIN = 'document-domain'
const PRIVATE_PREFIX = '__legacy_document_'

type Row = Record<string, unknown>
type Copy = { legacy: string; current: string; columns: string[]; sourceColumns: string[] }
function relation(legacy: string, current: string, columns: string[]): Copy {
  return { legacy, current, columns, sourceColumns: columns.map(column => column === 'document_id' ? 'paper_id' : column) }
}

// Parent-first for renaming/copying; reverse order for dropping dependent tables.
const COPIES: Copy[] = [
  {
    legacy: 'papers', current: 'documents',
    columns: ['id', 'knowledge_base_id', 'type', 'title', 'creators', 'description', 'year', 'tags', 'status', 'source_name', 'source_hash', 'source_size', 'added_at', 'updated_at'],
    sourceColumns: ['id', 'knowledge_base_id', "'pdf'", 'title', 'authors', 'abstract', 'year', 'tags', 'status', 'file_name', 'file_hash', '0', 'added_at', 'added_at'],
  },
  { legacy: 'conversations', current: 'conversations', columns: ['id', 'title', 'document_ids', 'created_at'], sourceColumns: ['id', 'title', 'paper_ids', 'created_at'] },
  relation('messages', 'messages', ['id', 'conversation_id', 'role', 'content', 'sources', 'error', 'truncated', 'context', 'run_id', 'run_status', 'timestamp']),
  relation('highlights', 'highlights', ['id', 'document_id', 'text', 'page_num', 'color', 'note', 'start_offset', 'end_offset', 'created_at']),
  relation('paper_indexes', 'document_indexes', ['document_id', 'index_json', 'pages_json', 'created_at']),
  relation('paper_trees', 'document_trees', ['document_id', 'tree_json', 'blocks_json', 'schema_version', 'prompt_version', 'build_model', 'source_hash', 'build_config_hash', 'input_tokens', 'output_tokens', 'build_latency_ms', 'created_at']),
  relation('document_parses', 'document_parses', ['document_id', 'source_hash', 'config_hash', 'document_json', 'created_at']),
  relation('document_assets', 'document_assets', ['id', 'document_id', 'mime', 'bytes']),
  relation('abstract_checkpoints', 'abstract_checkpoints', ['document_id', 'run_key', 'stage', 'position', 'content', 'updated_at']),
  relation('paper_abstracts', 'document_abstracts', ['document_id', 'content', 'sources_json', 'truncated', 'updated_at', 'pipeline_version']),
  ...[
    { name: 'document_summary_records', columns: ['kind', 'source_id', 'slot', 'source_hash', 'payload', 'updated_at', 'document_id', 'snapshot_id'] },
    { name: 'document_summary_assets', columns: ['id', 'kind', 'source_id', 'mime', 'bytes', 'document_id', 'snapshot_id'] },
  ].map(({ name, columns }) => {
    const copy = relation(name, name, columns)
    copy.sourceColumns[columns.indexOf('kind')] = "CASE WHEN kind='paper' THEN 'document' ELSE kind END"
    return copy
  }),
]

export interface DocumentSchemaState {
  phase: 'empty' | 'legacy' | 'prepared' | 'current'
  version: number
}

function tableNames(db: Database.Database) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[])
}

/** Inspection is read-only and rejects partial or future domain schemas. */
export function inspectDocumentSchema(db: Database.Database): DocumentSchemaState {
  const names = tableNames(db)
  const version = names.has('papermind_schema_versions')
    ? (db.prepare('SELECT version FROM papermind_schema_versions WHERE domain=?').pluck().get(DOMAIN) as number | undefined) ?? 0
    : 0
  if (!Number.isSafeInteger(version) || version < 0 || version > CURRENT_DOCUMENT_SCHEMA_VERSION) throw new Error('不支持的文档数据库版本')
  const privateTables = COPIES.filter(copy => names.has(`${PRIVATE_PREFIX}${copy.legacy}`))
  if (privateTables.length) {
    if (privateTables.length !== COPIES.length || !COPIES.every(copy => names.has(copy.current)) || !names.has('document_resources') || names.has('papers') || version !== 0) {
      throw new Error('文档数据库迁移状态不完整')
    }
    return { phase: 'prepared', version }
  }
  if (names.has('documents')) {
    if (version !== CURRENT_DOCUMENT_SCHEMA_VERSION || names.has('papers') || !names.has('document_resources') || !COPIES.every(copy => names.has(copy.current))) {
      throw new Error('文档数据库结构与版本不一致')
    }
    return { phase: 'current', version }
  }
  if (names.has('papers')) {
    if (version !== 0 || !COPIES.every(copy => names.has(copy.legacy))) throw new Error('旧文档数据库结构不完整')
    return { phase: 'legacy', version }
  }
  if (version !== 0 || COPIES.some(copy => names.has(copy.current) || names.has(copy.legacy)) || names.has('document_resources')) {
    throw new Error('文档数据库结构不完整')
  }
  return { phase: 'empty', version }
}

function parseJson(value: unknown, shape: 'strings' | 'ids' | 'sources' | 'object' | 'array', field: string) {
  if (typeof value !== 'string') throw new Error(`${field} 必须是 JSON 文本`)
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new Error(`${field} 包含无效 JSON`) }
  if (shape === 'object') {
    if (!parsed || typeof parsed !== 'object') throw new Error(`${field} 必须是 JSON 对象或数组`)
  } else {
    if (!Array.isArray(parsed)) throw new Error(`${field} 必须是 JSON 数组`)
    if ((shape === 'strings' || shape === 'ids') && !parsed.every(item => typeof item === 'string')) throw new Error(`${field} 必须是字符串数组`)
    if (shape === 'ids') for (const id of parsed) validateDocumentId(id as string)
    if (shape === 'sources' && !parsed.every(item => typeof item === 'string' || (item !== null && typeof item === 'object' && !Array.isArray(item)))) {
      throw new Error(`${field} 包含无效来源`)
    }
  }
  return parsed
}

function normalizeColumn(db: Database.Database, table: string, column: string, shape: Parameters<typeof parseJson>[1]) {
  const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`)
  const rows = db.prepare(`SELECT rowid AS migration_rowid, ${column} FROM ${table}`).all() as Row[]
  for (const row of rows) {
    const parsed = parseJson(row[column], shape, `${table}.${column}`)
    update.run(JSON.stringify(normalizeLegacyDocumentReferences(parsed)), row.migration_rowid as number)
  }
}

function normalizeSummaryPayloads(db: Database.Database) {
  const update = db.prepare('UPDATE document_summary_records SET payload=? WHERE rowid=?')
  const rows = db.prepare("SELECT rowid AS migration_rowid, slot, source_id, source_hash, payload FROM document_summary_records WHERE kind='document'").all() as Row[]
  for (const row of rows) {
    const payload = parseJson(row.payload, 'object', 'document_summary_records.payload') as Row
    if (row.slot === 'materials' && payload.protocol === 'parsed-materials-v1') {
      const input = payload.input as Row | undefined
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || (input.kind !== 'paper' && input.kind !== 'document') || input.sourceId !== row.source_id
        || input.sourceHash !== row.source_hash || typeof input.title !== 'string' || typeof input.parserKey !== 'string'
        || !isParsedDocument(input.document)) throw new Error('摘要材料来源结构无效')
      input.kind = 'document'
    }
    update.run(JSON.stringify(normalizeLegacyDocumentReferences(payload)), row.migration_rowid as number)
  }
}

function normalizePersistedJson(db: Database.Database) {
  const pdfType: LocalDocumentType = 'pdf'
  for (const row of db.prepare('SELECT id,type FROM documents').all() as Array<{ id: string; type: string }>) {
    validateDocumentId(row.id)
    if (row.type !== pdfType) throw new Error('旧论文类型无效')
  }
  normalizeColumn(db, 'documents', 'creators', 'strings')
  normalizeColumn(db, 'documents', 'tags', 'strings')
  normalizeColumn(db, 'conversations', 'document_ids', 'ids')
  normalizeColumn(db, 'messages', 'sources', 'sources')
  normalizeColumn(db, 'document_indexes', 'index_json', 'object')
  normalizeColumn(db, 'document_indexes', 'pages_json', 'array')
  normalizeColumn(db, 'document_trees', 'tree_json', 'object')
  normalizeColumn(db, 'document_trees', 'blocks_json', 'array')
  normalizeColumn(db, 'document_parses', 'document_json', 'object')
  normalizeColumn(db, 'document_abstracts', 'sources_json', 'sources')
  // Web payload text is intentionally left byte-for-byte unchanged.
  normalizeSummaryPayloads(db)
}

function checkForeignKeys(db: Database.Database) {
  if ((db.pragma('foreign_key_check') as unknown[]).length) throw new Error('文档数据库包含无效外键')
}

/** SQL only: source sizes stay 0 until the filesystem phase verifies the original bytes. */
export function prepareDocumentSchemaMigration(db: Database.Database): DocumentSchemaState {
  const state = inspectDocumentSchema(db)
  if (state.phase === 'current' || state.phase === 'prepared') return state
  db.transaction(() => {
    if (state.phase === 'empty') {
      db.exec(DOCUMENT_SCHEMA)
      db.prepare('UPDATE papermind_schema_versions SET version=? WHERE domain=?')
        .run(CURRENT_DOCUMENT_SCHEMA_VERSION, DOMAIN)
      if (inspectDocumentSchema(db).phase !== 'current') throw new Error('文档数据库初始化失败')
      return
    }
    for (const copy of COPIES) db.exec(`ALTER TABLE ${copy.legacy} RENAME TO ${PRIVATE_PREFIX}${copy.legacy}`)
    db.exec(PREPARED_DOCUMENT_SCHEMA)
    for (const copy of COPIES) {
      db.exec(`INSERT INTO ${copy.current} (${copy.columns.join(', ')}) SELECT ${copy.sourceColumns.join(', ')} FROM ${PRIVATE_PREFIX}${copy.legacy}`)
    }
    normalizePersistedJson(db)
    checkForeignKeys(db)
  })()
  return inspectDocumentSchema(db)
}

export function rollbackPreparedDocumentSchemaMigration(db: Database.Database): DocumentSchemaState {
  const state = inspectDocumentSchema(db)
  if (state.phase !== 'prepared') return state
  db.transaction(() => {
    db.exec('DROP TABLE document_resources')
    for (const copy of [...COPIES].reverse()) db.exec(`DROP TABLE ${copy.current}`)
    for (const copy of COPIES) db.exec(`ALTER TABLE ${PRIVATE_PREFIX}${copy.legacy} RENAME TO ${copy.legacy}`)
    checkForeignKeys(db)
  })()
  return inspectDocumentSchema(db)
}

/** Call only after every managed source file has been independently verified. */
export function finalizeDocumentSchemaMigration(db: Database.Database): DocumentSchemaState {
  const state = inspectDocumentSchema(db)
  if (state.phase === 'current') return state
  if (state.phase !== 'prepared') throw new Error('文档数据库尚未准备迁移')
  db.transaction(() => {
    checkForeignKeys(db)
    for (const copy of [...COPIES].reverse()) db.exec(`DROP TABLE ${PRIVATE_PREFIX}${copy.legacy}`)
    db.exec('CREATE TABLE IF NOT EXISTS papermind_schema_versions(domain TEXT PRIMARY KEY, version INTEGER NOT NULL)')
    db.prepare('INSERT INTO papermind_schema_versions(domain,version) VALUES (?,?) ON CONFLICT(domain) DO UPDATE SET version=excluded.version')
      .run(DOMAIN, CURRENT_DOCUMENT_SCHEMA_VERSION)
  })()
  return inspectDocumentSchema(db)
}
