import type Database from 'better-sqlite3'
import type { LocalDocument, DocumentMetadataPatch } from '../../src/types/document'
import { validateDocumentId } from '../../src/utils/documentValidation'

const columns = `id, knowledge_base_id AS knowledgeBaseId, type, title, creators, description, year, tags, status,
  source_name AS sourceName, source_hash AS sourceHash, source_size AS sourceSize, added_at AS addedAt, updated_at AS updatedAt`
type StoredDocument = Omit<LocalDocument, 'creators' | 'tags'> & { creators: string; tags: string }
export interface DocumentResource {
  id: string
  documentId: string
  mime: string
  contentHash: string
  byteLength: number
}
function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string') throw new Error('文档 ID 无效')
  validateDocumentId(value)
}
export function safeDocumentName(value: string): string {
  if (typeof value !== 'string') return 'document'
  return value.split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255) || 'document'
}
function decode(row: StoredDocument): LocalDocument {
  return { ...row, sourceName: safeDocumentName(row.sourceName), creators: JSON.parse(row.creators), tags: JSON.parse(row.tags) }
}
export function createDocumentRepository(db: Database.Database) {
  function requireKnowledgeBase(id: string) {
    identifier(id)
    if (!db.prepare('SELECT 1 FROM knowledge_bases WHERE id=?').get(id)) throw new Error('文档知识库不存在')
  }
  return {
    requireKnowledgeBase,
    list: () => (db.prepare(`SELECT ${columns} FROM documents ORDER BY added_at DESC, rowid DESC`).all() as StoredDocument[]).map(decode),
    get(id: string) {
      identifier(id)
      const row = db.prepare(`SELECT ${columns} FROM documents WHERE id=?`).get(id) as StoredDocument | undefined
      return row ? decode(row) : null
    },
    getByProtocolHost(host: string) {
      identifier(host)
      // Standard protocol hosts are lowercase; retain the original DB/file ID.
      // Refuse ambiguous legacy/corrupt rows instead of preferring an exact alias.
      const rows = db.prepare(`SELECT ${columns} FROM documents WHERE lower(id)=? LIMIT 2`)
        .all(host.toLowerCase()) as StoredDocument[]
      return rows.length === 1 ? decode(rows[0]) : null
    },
    create(document: LocalDocument) {
      identifier(document.id)
      requireKnowledgeBase(document.knowledgeBaseId)
      if (!['pdf', 'docx', 'markdown'].includes(document.type)
        || typeof document.sourceName !== 'string' || document.sourceName !== safeDocumentName(document.sourceName)
        || !/^[a-f0-9]{64}$/.test(document.sourceHash)
        || !Number.isSafeInteger(document.sourceSize) || document.sourceSize < 0
        || !Number.isSafeInteger(document.addedAt) || !Number.isSafeInteger(document.updatedAt)
        || typeof document.title !== 'string' || typeof document.description !== 'string'
        || !Number.isSafeInteger(document.year) || !['unread', 'reading', 'done'].includes(document.status)
        || !Array.isArray(document.creators) || document.creators.some(value => typeof value !== 'string')
        || !Array.isArray(document.tags) || document.tags.some(value => typeof value !== 'string')) throw new Error('文档元数据无效')
      // Case aliases must never share a managed directory on case-insensitive filesystems.
      if (db.prepare('SELECT 1 FROM documents WHERE lower(id)=lower(?)').get(document.id)) throw new Error('文档 ID 已存在')
      db.prepare(`INSERT INTO documents
        (id, knowledge_base_id, type, title, creators, description, year, tags, status, source_name, source_hash, source_size, added_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(document.id, document.knowledgeBaseId, document.type, document.title,
        JSON.stringify(document.creators), document.description, document.year, JSON.stringify(document.tags), document.status,
        document.sourceName, document.sourceHash, document.sourceSize, document.addedAt, document.updatedAt)
      return { ...document }
    },
    update(id: string, patch: DocumentMetadataPatch) {
      identifier(id)
      const row = db.prepare(`SELECT ${columns} FROM documents WHERE id=?`).get(id) as StoredDocument | undefined
      if (!row) throw new Error('文档不存在，请刷新列表')
      const allowed = ['title', 'creators', 'description', 'year', 'tags', 'status', 'knowledgeBaseId']
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).some(key => !allowed.includes(key))) throw new Error('文档元数据无效')
      const next = { ...decode(row), ...patch, updatedAt: Date.now() }
      requireKnowledgeBase(next.knowledgeBaseId)
      if (typeof next.title !== 'string' || typeof next.description !== 'string'
        || !Number.isSafeInteger(next.year) || next.year < 0 || next.year > 9999
        || !['unread', 'reading', 'done'].includes(next.status)
        || !Array.isArray(next.creators) || next.creators.some(value => typeof value !== 'string')
        || !Array.isArray(next.tags) || next.tags.some(value => typeof value !== 'string')) throw new Error('文档元数据无效')
      db.prepare(`UPDATE documents SET title=?,creators=?,description=?,year=?,tags=?,status=?,knowledge_base_id=?,updated_at=? WHERE id=?`)
        .run(next.title, JSON.stringify(next.creators), next.description, next.year, JSON.stringify(next.tags), next.status, next.knowledgeBaseId, next.updatedAt, id)
      return next
    },
    remove(id: string) {
      identifier(id)
      db.prepare('DELETE FROM documents WHERE id=?').run(id)
    },
    getResource(documentId: string, resourceId: string) {
      identifier(documentId)
      identifier(resourceId)
      return db.prepare(`SELECT id,document_id AS documentId,mime,content_hash AS contentHash,byte_length AS byteLength
        FROM document_resources WHERE document_id=? AND id=?`).get(documentId, resourceId) as DocumentResource | undefined ?? null
    },
  }
}
export type DocumentRepository = ReturnType<typeof createDocumentRepository>
