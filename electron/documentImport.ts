import { inspectPdf } from './pdfInspect'
import fs from 'fs'
import { randomUUID } from 'crypto'
import { dirname, extname } from 'path'
import type {
  DocumentError, DocumentErrorCode, DocumentImportResult, DocumentResourceDescriptor, LocalDocument, LocalDocumentType,
} from '../src/types/document'
import { validateDocumentId } from '../src/utils/documentValidation'
import { safeDocumentName, type DocumentRepository } from './db/document'
import { createDocumentFiles, documentResourcePath, documentSourcePath, fileStat, sourceHash } from './documentFiles'
import { documentResourceUrl, documentSourceUrl } from './documentProtocol'
import { acquireMarkdownSource, inspectMarkdownSource, MarkdownSourceError } from './markdownDocument'
import { DocxPreflightError, preflightDocx } from './docxPreflight'

const sourceLimits = { pdf: 256 * 1024 * 1024, docx: 64 * 1024 * 1024, markdown: 16 * 1024 * 1024 }
const messages: Record<DocumentErrorCode, string> = {
  DOCUMENT_NOT_FOUND: '文档不存在',
  SOURCE_FILE_MISSING: '文档源文件缺失，请重新选择原始文件',
  UNSUPPORTED_FORMAT: '不支持此文档格式；旧版 .doc 请先转换为 .docx 或 PDF',
  INVALID_SIGNATURE: '文件内容与文档格式不匹配',
  CORRUPT_DOCUMENT: '文档内容无效或与原始文件不匹配',
  PDF_EMPTY: 'PDF 没有可读取的页面',
  PDF_PASSWORD_PROTECTED: '该 PDF 受密码保护，当前不支持直接打开加密 PDF。',
  RESOURCE_MISSING: '文档资源缺失',
  ACCESS_DENIED: '无法访问文档',
  SIZE_LIMIT_EXCEEDED: '文档超过大小限制',
  RENDERER_FAILED: '无法打开文档',
}
class BoundaryError extends Error {
  constructor(readonly code: DocumentErrorCode) { super(messages[code]) }
}
export function safeDocumentError(error: unknown): DocumentError {
  const code = error instanceof BoundaryError || error instanceof MarkdownSourceError || error instanceof DocxPreflightError ? error.code : 'ACCESS_DENIED'
  return { code, message: messages[code], recoverable: true }
}
export function normalizeDocumentExternalUrl(input: string) {
  try {
    if (typeof input !== 'string' || /[\x00-\x20\x7f\\]/.test(input)) throw new Error()
    const url = new URL(input)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw new Error()
    return url.href
  } catch { throw new BoundaryError('ACCESS_DENIED') }
}
function sourceType(name: string): LocalDocumentType {
  switch (extname(name).toLowerCase()) {
    case '.pdf': return 'pdf'
    case '.docx': return 'docx'
    case '.md': case '.markdown': return 'markdown'
    default: throw new BoundaryError('UNSUPPORTED_FORMAT')
  }
}
function validateBytes(bytes: Buffer, type: LocalDocumentType, limit: number) {
  if (bytes.length > limit) throw new BoundaryError('SIZE_LIMIT_EXCEEDED')
  // Same rule PDF readers apply: the header marker may start anywhere in the first 1024 bytes.
  if (type === 'pdf' && !bytes.subarray(0, 1024).includes('%PDF-', 0, 'latin1')) throw new BoundaryError('INVALID_SIGNATURE')
  // Only the container signature; the importer runs the full package preflight.
  if (type === 'docx' && !bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]))) throw new BoundaryError('INVALID_SIGNATURE')
  if (type === 'markdown') {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error()
    } catch { throw new BoundaryError('INVALID_SIGNATURE') }
  }
}
function readSelected(path: string, limit: number) {
  const before = fs.lstatSync(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new BoundaryError('ACCESS_DENIED')
  if (before.size > limit) throw new BoundaryError('SIZE_LIMIT_EXCEEDED')
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new BoundaryError('ACCESS_DENIED')
    if (stat.size > limit) throw new BoundaryError('SIZE_LIMIT_EXCEEDED')
    // Bound the read even if the selected file grows while it is being copied.
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!count) throw new BoundaryError('CORRUPT_DOCUMENT')
      offset += count
    }
    const after = fs.fstatSync(fd)
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new BoundaryError('CORRUPT_DOCUMENT')
    return bytes
  } finally { fs.closeSync(fd) }
}
export interface DocumentImporterDependencies {
  repository: DocumentRepository
  files: ReturnType<typeof createDocumentFiles>
  root: string
  selectFiles: (options?: { repair: boolean }) => Promise<string[]>
  openPath: (path: string) => Promise<string>
  openExternal: (url: string) => Promise<void>
  generateId?: () => string
  maxBytes?: number
}
export function createDocumentImporter(deps: DocumentImporterDependencies) {
  const { repository, files, root } = deps
  const sourceLimit = (type: LocalDocumentType) => Math.min(deps.maxBytes ?? sourceLimits[type], sourceLimits[type])
  function failure(path: string, error: unknown): DocumentImportResult {
    return { success: false, sourceName: safeDocumentName(path), error: safeDocumentError(error) }
  }
  function readVerifiedSource(path: string, document: LocalDocument) {
    const limit = sourceLimit(document.type)
    const bytes = readSelected(path, limit)
    validateBytes(bytes, document.type, limit)
    if (bytes.length !== document.sourceSize || sourceHash(bytes) !== document.sourceHash) throw new BoundaryError('CORRUPT_DOCUMENT')
    return bytes
  }
  function repairSource(document: LocalDocument, bytes: Buffer, verifySelection?: () => void): DocumentImportResult {
    // Only the missing source is published. Metadata and registered resources stay intact.
    files.repairSource(document, bytes, staged => {
      readVerifiedSource(staged, document)
      verifySelection?.()
    })
    return { success: true, outcome: 'repaired', document }
  }
  async function importSelected(paths: string[], knowledgeBaseId: string): Promise<DocumentImportResult[]> {
    try { repository.requireKnowledgeBase(knowledgeBaseId) }
    catch (error) { throw new Error(safeDocumentError(error).message) }
    const results: DocumentImportResult[] = []
    for (const path of paths) results.push(await importOne(path, knowledgeBaseId))
    return results
  }
  async function importOne(path: string, knowledgeBaseId: string): Promise<DocumentImportResult> {
    {
      try {
        const type = sourceType(path)
        const limit = sourceLimit(type)
        const markdownSource = type === 'markdown' ? acquireMarkdownSource(path, limit) : undefined
        const bytes = markdownSource?.bytes ?? readSelected(path, limit)
        validateBytes(bytes, type, limit)
        // Refuse an unsafe package before any row or managed file exists.
        if (type === 'docx') await preflightDocx(bytes)
        const inspection = type === 'pdf' ? await inspectPdf(bytes, safeDocumentName(path)) : undefined
        if (inspection?.error) throw new BoundaryError(inspection.error)
        // Keep lookup and publication synchronous after preflight.
        const hash = sourceHash(bytes)
        const matches = repository.listBySource(knowledgeBaseId, type, hash, bytes.length)
        if (matches.length) {
          files.recover()
          markdownSource?.verify()
          // Historical duplicates may coexist. Prefer the oldest missing original.
          const missing = matches.find(row => !files.path(row.id))
          if (missing) return repairSource(missing, bytes, markdownSource?.verify)
          const document = matches[0]
          readVerifiedSource(documentSourcePath(root, document), document)
          return { success: true, outcome: 'existing', document, sourceName: safeDocumentName(path) }
        }
        const id = deps.generateId?.() ?? randomUUID()
        if (typeof id !== 'string') throw new BoundaryError('ACCESS_DENIED')
        validateDocumentId(id)
        const target = documentSourcePath(root, id, type)
        if (fileStat(dirname(target))) throw new BoundaryError('ACCESS_DENIED')
        const sourceName = safeDocumentName(path)
        const now = Date.now()
        const document = { id, knowledgeBaseId, type, title: inspection?.title || sourceName.replace(/\.[^.]+$/, ''), creators: inspection?.creators ?? [],
          description: '', year: inspection?.year ?? 0, tags: [], status: 'unread' as const, sourceName, sourceHash: hash,
          sourceSize: bytes.length, addedAt: now, updatedAt: now }
        const inspected = markdownSource ? inspectMarkdownSource(markdownSource) : undefined
        const resources = (inspected?.resources ?? []).map(resource => ({ ...resource, documentId: id,
          id: sourceHash(Buffer.from(JSON.stringify([id, resource.logicalPath, resource.contentHash]))) }))
        markdownSource?.verify()
        files.run([{ id, type, data: bytes, resources }], () => {
          markdownSource?.verify()
          if (fileStat(dirname(target))) throw new BoundaryError('ACCESS_DENIED')
          repository.create(document)
          if (resources.length) repository.addResources(id, resources)
          markdownSource?.verify()
        }, staged => {
          markdownSource?.verify()
          readVerifiedSource(staged[0].path, document)
          for (const resource of resources) {
            const resourcePath = documentResourcePath(dirname(dirname(staged[0].path)), id, resource.id, resource.mime)
            const data = readSelected(resourcePath, 12 * 1024 * 1024)
            if (data.length !== resource.byteLength || sourceHash(data) !== resource.contentHash) throw new BoundaryError('CORRUPT_DOCUMENT')
          }
          markdownSource?.verify()
        })
        return { success: true, outcome: 'created', document, ...(inspection?.pageCount ? { pageCount: inspection.pageCount } : {}), ...(inspected?.warnings.length ? { warnings: inspected.warnings } : {}) }
      } catch (error) { return failure(path, error) }
    }
  }
  return {
    importSelected,
    async selectAndImport(knowledgeBaseId: string) {
      try {
        repository.requireKnowledgeBase(knowledgeBaseId)
        return await importSelected(await deps.selectFiles(), knowledgeBaseId)
      } catch (error) { throw new Error(safeDocumentError(error).message) }
    },
    sourceUrl(id: string) {
      try { return repository.get(id) && files.path(id) ? documentSourceUrl(id) : null }
      catch { throw new Error(messages.ACCESS_DENIED) }
    },
    resources(id: string): DocumentResourceDescriptor[] {
      try {
        if (repository.get(id)?.type !== 'markdown') return []
        return repository.listResources(id).map(resource => ({
          id: resource.id, logicalPath: resource.logicalPath, mime: resource.mime,
          contentHash: resource.contentHash, byteLength: resource.byteLength,
          url: documentResourceUrl(id, resource.id),
        }))
      } catch { throw new Error(messages.ACCESS_DENIED) }
    },
    remove(id: string) {
      try {
        const document = repository.get(id)
        if (document) files.run([{ id, type: document.type, data: null }], () => repository.remove(id))
      } catch { throw new Error(messages.ACCESS_DENIED) }
    },
    async repair(id: string): Promise<DocumentImportResult | null> {
      let name = 'document'
      try {
        const document = repository.get(id)
        if (!document) throw new BoundaryError('DOCUMENT_NOT_FOUND')
        name = document.sourceName
        // An interrupted transaction may still own this path; settle it before
        // deciding whether the source is really missing.
        files.recover()
        const target = documentSourcePath(root, document)
        if (fileStat(target)) throw new BoundaryError('ACCESS_DENIED')
        const [selected] = await deps.selectFiles({ repair: true })
        if (!selected) return null
        const current = repository.get(id)
        if (!current) throw new BoundaryError('DOCUMENT_NOT_FOUND')
        if (current.type !== document.type || current.sourceHash !== document.sourceHash || current.sourceSize !== document.sourceSize) throw new BoundaryError('CORRUPT_DOCUMENT')
        if (sourceType(selected) !== document.type) throw new BoundaryError('INVALID_SIGNATURE')
        return repairSource(current, readVerifiedSource(selected, current))
      } catch (error) { return failure(name, error) }
    },
    async openSource(id: string) {
      try {
        if (!repository.get(id)) throw new BoundaryError('DOCUMENT_NOT_FOUND')
        const path = files.path(id)
        if (!path) throw new BoundaryError('SOURCE_FILE_MISSING')
        if (await deps.openPath(path)) throw new BoundaryError('RENDERER_FAILED')
      } catch (error) { throw new Error(safeDocumentError(error).message) }
    },
    async openExternalUrl(url: string) {
      try { await deps.openExternal(normalizeDocumentExternalUrl(url)) }
      catch { throw new Error(messages.ACCESS_DENIED) }
    },
  }
}
