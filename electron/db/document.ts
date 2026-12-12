import type Database from 'better-sqlite3'
import type { LocalDocument, DocumentMetadataPatch } from '../../src/types/document'
import { validateDocumentId } from '../../src/utils/documentValidation'
import { documentResourceExtension } from '../documentFiles'

const columns = `id, knowledge_base_id AS knowledgeBaseId, type, title, creators, description, year, tags, status,
  source_name AS sourceName, source_hash AS sourceHash, source_size AS sourceSize, added_at AS addedAt, updated_at AS updatedAt`
type StoredDocument = Omit<LocalDocument, 'creators' | 'tags'> & { creators: string; tags: string }
export interface DocumentResource {
  id: string
  documentId: string
  mime: string
  contentHash: string
  byteLength: number
  logicalPath: string
}
function validateResource(resource: DocumentResource) {
  identifier(resource.id)
  identifier(resource.documentId)
  documentResourceExtension(resource.mime)
  const path = resource.logicalPath
  if (typeof path !== 'string' || !path || path.length > 1024
    || /[\\:%?#\x00-\x1f\x7f]/.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..' || part.trim() !== part)
    || !/^[a-f0-9]{64}$/.test(resource.contentHash)
    || !Number.isSafeInteger(resource.byteLength) || resource.byteLength <= 0 || resource.byteLength > 12 * 1024 * 1024) throw new Error('文档资源无效')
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
    listBySource(knowledgeBaseId: string, type: LocalDocument['type'], hash: string, size: number) {
      identifier(knowledgeBaseId)
      const rows = db.prepare(`SELECT ${columns} FROM documents
        WHERE knowledge_base_id=? AND type=? AND source_hash=? AND source_size=?
        ORDER BY added_at, rowid`).all(knowledgeBaseId, type, hash, size) as StoredDocument[]
      return rows.map(decode)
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
    addResources(documentId: string, resources: DocumentResource[]) {
      identifier(documentId)
      if (!db.inTransaction || !db.prepare("SELECT 1 FROM documents WHERE id=? AND type='markdown'").get(documentId)) throw new Error('文档资源必须在导入事务中登记')
      const existing = db.prepare('SELECT logical_path AS logicalPath,byte_length AS byteLength FROM document_resources WHERE document_id=?')
        .all(documentId) as Array<{ logicalPath: string; byteLength: number }>
      const paths = new Set(existing.map(row => row.logicalPath.normalize('NFC').toLowerCase()))
      let total = existing.reduce((sum, row) => sum + row.byteLength, 0)
      for (const resource of resources) {
        validateResource(resource)
        const path = resource.logicalPath.normalize('NFC').toLowerCase()
        total += resource.byteLength
        if (resource.documentId !== documentId || paths.has(path) || total > 128 * 1024 * 1024
          || db.prepare('SELECT 1 FROM document_resources WHERE lower(id)=lower(?)').get(resource.id)) throw new Error('文档资源重复或无效')
        paths.add(path)
        db.prepare('INSERT INTO document_resources(id,document_id,logical_path,mime,content_hash,byte_length) VALUES (?,?,?,?,?,?)')
          .run(resource.id, documentId, resource.logicalPath, resource.mime, resource.contentHash, resource.byteLength)
      }
    },
    listResources(documentId: string) {
      identifier(documentId)
      const rows = db.prepare(`SELECT id,document_id AS documentId,logical_path AS logicalPath,mime,content_hash AS contentHash,byte_length AS byteLength
        FROM document_resources WHERE document_id=? ORDER BY logical_path`).all(documentId) as DocumentResource[]
      const paths = new Set<string>()
      for (const resource of rows) {
        validateResource(resource)
        const path = resource.logicalPath.normalize('NFC').toLowerCase()
        if (resource.documentId !== documentId || paths.has(path)) throw new Error('文档资源无效')
        paths.add(path)
      }
      return rows
    },
    getResource(documentId: string, resourceId: string) {
      identifier(documentId)
      identifier(resourceId)
      return db.prepare(`SELECT id,document_id AS documentId,logical_path AS logicalPath,mime,content_hash AS contentHash,byte_length AS byteLength
        FROM document_resources WHERE document_id=? AND id=?`).get(documentId, resourceId) as DocumentResource | undefined ?? null
    },
  }
}
export type DocumentRepository = ReturnType<typeof createDocumentRepository>
