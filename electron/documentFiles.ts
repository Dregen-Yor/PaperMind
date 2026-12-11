import type Database from 'better-sqlite3'
import fs from 'fs'
import { createHash, randomUUID } from 'crypto'
import { dirname, join, relative, resolve } from 'path'
import type { LocalDocumentType } from '../src/types/document'
import { validateDocumentId } from '../src/utils/documentValidation'

export type SourceDescriptor = { id: string; type: LocalDocumentType }
export type DocumentFileChange = SourceDescriptor & {
  data: Uint8Array | null
  resources?: Array<{ id: string; mime: string; data: Uint8Array }>
}

const RESOURCE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export function documentResourceExtension(mime: string) {
  const extension = Object.hasOwn(RESOURCE_EXTENSIONS, mime) ? RESOURCE_EXTENSIONS[mime] : undefined
  if (!extension) throw new Error('文档资源类型无效')
  return extension
}

/** Logical paths never determine a managed filename. */
export function documentResourcePath(root: string, documentId: string, resourceId: string, mime: string) {
  validateDocumentId(documentId)
  validateDocumentId(resourceId)
  const extension = documentResourceExtension(mime)
  const path = join(resolve(root), documentId, 'resources', `${resourceId}.${extension}`)
  if (fileStat(root)) checkedManagedPath(root, path)
  return path
}

export function fileStat(path: string) {
  try { return fs.lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
export function managedDirectory(path: string, create = false) {
  if (!fileStat(path) && create) fs.mkdirSync(path)
  if (!fileStat(path)?.isDirectory()) throw new Error('文档目录无效或包含符号链接')
}
/** Validate every existing component below a trusted directory, without following links. */
export function checkedManagedPath(root: string, path: string) {
  managedDirectory(root)
  const rel = relative(resolve(root), resolve(path))
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || resolve(root, rel) !== resolve(path)) throw new Error('文档路径越界')
  let current = resolve(root)
  const canonicalRoot = fs.realpathSync(root)
  for (const component of rel.split(/[\\/]/).filter(Boolean)) {
    current = join(current, component)
    const stat = fileStat(current)
    if (!stat) break
    if (stat.isSymbolicLink()) throw new Error('文档路径不允许符号链接')
    const canonical = fs.realpathSync(current)
    const within = relative(canonicalRoot, canonical)
    if (within === '..' || within.startsWith('../') || within.startsWith('..\\')) throw new Error('文档路径越界')
  }
  return resolve(path)
}
export function documentSourcePath(root: string, descriptor: SourceDescriptor): string
export function documentSourcePath(root: string, id: string, type: LocalDocumentType): string
export function documentSourcePath(root: string, descriptor: SourceDescriptor | string, type?: LocalDocumentType) {
  const value = typeof descriptor === 'string' ? { id: descriptor, type } : descriptor
  if (typeof value?.id !== 'string') throw new Error('文档 ID 无效')
  validateDocumentId(value.id)
  if (!['pdf', 'docx', 'markdown'].includes(value.type ?? '')) throw new Error('文档类型无效')
  const path = join(resolve(root), value.id, `source.${value.type === 'markdown' ? 'md' : value.type}`)
  if (fileStat(root)) checkedManagedPath(root, path)
  return path
}
export function sourceHash(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}
export function durableWrite(path: string, data: Uint8Array | string) {
  fs.writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
  const fd = fs.openSync(path, 'r+')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
export function assertSafeTree(root: string) {
  managedDirectory(root)
  for (const name of fs.readdirSync(root)) {
    const path = checkedManagedPath(root, join(root, name))
    const stat = fileStat(path)!
    if (stat.isDirectory()) assertSafeTree(path)
    else if (!stat.isFile()) throw new Error('文档目录包含非普通文件')
  }
}

/** Main-process file access and reversible single-writer mutations. */
export function createDocumentFiles(db: Database.Database, root: string) {
  managedDirectory(root, true)
  const journalRoot = join(dirname(root), '.document-file-transactions')
  managedDirectory(journalRoot, true)
  type Entry = SourceDescriptor & { hadOriginal: boolean; hasReplacement: boolean }
  type Manifest = { version: 1; id: string; entries: Entry[] }
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
  let running = false
  const target = (entry: SourceDescriptor) => documentSourcePath(root, entry)
  const directory = (entry: SourceDescriptor) => dirname(target(entry))
  const staged = (dir: string, area: string, entry: SourceDescriptor) => join(dir, area, entry.id)
  function path(id: string) {
    const row = db.prepare('SELECT id,type FROM documents WHERE id=?').get(id) as SourceDescriptor | undefined
    if (!row) return null
    const file = target(row)
    const stat = fileStat(file)
    if (!stat) return null
    if (!stat.isFile()) throw new Error('文档源文件无效')
    return fs.realpathSync(file)
  }
  function read(id: string) {
    const file = path(id)
    return file ? fs.readFileSync(file) : null
  }
  function cleanup(dir: string, id: string) {
    assertSafeTree(dir)
    fs.rmSync(dir, { recursive: true })
    db.prepare('DELETE FROM paper_file_transactions WHERE id=?').run(id)
  }
  function finish(dir: string, manifest: Manifest, committed: boolean) {
    assertSafeTree(dir)
    for (const entry of manifest.entries) {
      const dest = directory(entry)
      const old = staged(dir, 'old', entry)
      const next = staged(dir, 'new', entry)
      if (fileStat(dest)) assertSafeTree(dest)
      if (committed) {
        if (entry.hasReplacement) {
          if (!fileStat(target(entry))?.isFile()) throw new Error('已提交的文档文件缺失')
        } else if (fileStat(dest)) fs.rmSync(dest, { recursive: true })
      } else if (fileStat(old)) {
        if (fileStat(dest)) fs.rmSync(dest, { recursive: true })
        fs.renameSync(old, dest)
      } else if (!entry.hadOriginal && entry.hasReplacement && !fileStat(next)) {
        if (fileStat(dest)) fs.rmSync(dest, { recursive: true })
      } else if (entry.hadOriginal && !fileStat(dest)) throw new Error('原文档文件缺失')
    }
    cleanup(dir, manifest.id)
  }
  function recover() {
    if (running || db.inTransaction) throw new Error('文档文件恢复必须在独立事务外执行')
    managedDirectory(root)
    managedDirectory(journalRoot)
    for (const id of fs.readdirSync(journalRoot)) {
      if (!uuid.test(id)) throw new Error('文档事务目录名称无效')
      const dir = checkedManagedPath(journalRoot, join(journalRoot, id))
      assertSafeTree(dir)
      const manifestPath = join(dir, 'manifest.json')
      if (!fileStat(manifestPath)) {
        // No source is touched before the manifest is published.
        if (!db.prepare('SELECT 1 FROM paper_file_transactions WHERE id=?').get(id)
          && fileStat(join(dir, 'old')) && fs.readdirSync(join(dir, 'old')).length) throw new Error('文档事务清单缺失')
        cleanup(dir, id)
        continue
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Manifest
      if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.entries)) throw new Error('文档事务清单损坏')
      const seen = new Set<string>()
      for (const entry of manifest.entries) {
        target(entry)
        if (seen.has(entry.id.toLowerCase()) || typeof entry.hadOriginal !== 'boolean' || typeof entry.hasReplacement !== 'boolean') throw new Error('文档事务清单损坏')
        seen.add(entry.id.toLowerCase())
      }
      finish(dir, manifest, !!db.prepare('SELECT 1 FROM paper_file_transactions WHERE id=?').get(id))
    }
    for (const row of db.prepare('SELECT id FROM paper_file_transactions').all() as { id: string }[]) {
      if (!uuid.test(row.id)) throw new Error('文档事务标记无效')
      if (!fileStat(join(journalRoot, row.id))) db.prepare('DELETE FROM paper_file_transactions WHERE id=?').run(row.id)
    }
  }
  function run<T>(changes: DocumentFileChange[], mutate: () => T, validateStaged?: (sources: Array<SourceDescriptor & { path: string }>) => void): T {
    recover()
    const seen = new Set<string>()
    const entries = changes.map(change => {
      target(change)
      if (seen.has(change.id.toLowerCase())) throw new Error('文档 ID 重复或路径别名')
      seen.add(change.id.toLowerCase())
      if (change.data !== null && !(change.data instanceof Uint8Array)) throw new Error('文档文件数据无效')
      const resourceIds = new Set<string>()
      for (const resource of change.resources ?? []) {
        documentResourcePath(root, change.id, resource.id, resource.mime)
        if (change.data === null || !(resource.data instanceof Uint8Array) || resourceIds.has(resource.id.toLowerCase())) throw new Error('文档资源数据无效或重复')
        resourceIds.add(resource.id.toLowerCase())
      }
      const dest = directory(change)
      if (fileStat(dest)) assertSafeTree(dest)
      return { id: change.id, type: change.type, hadOriginal: !!fileStat(dest), hasReplacement: change.data !== null }
    })
    const id = randomUUID()
    const dir = join(journalRoot, id)
    const manifest: Manifest = { version: 1, id, entries }
    let published = false
    let result: T
    running = true
    try {
      fs.mkdirSync(dir)
      fs.mkdirSync(join(dir, 'old'))
      fs.mkdirSync(join(dir, 'new'))
      for (const change of changes) if (change.data !== null) {
        fs.mkdirSync(staged(dir, 'new', change))
        durableWrite(documentSourcePath(join(dir, 'new'), change), change.data)
        if (change.resources?.length) fs.mkdirSync(join(staged(dir, 'new', change), 'resources'))
        for (const resource of change.resources ?? []) {
          durableWrite(documentResourcePath(join(dir, 'new'), change.id, resource.id, resource.mime), resource.data)
        }
      }
      validateStaged?.(changes.filter(change => change.data !== null).map(change => ({
        id: change.id, type: change.type, path: documentSourcePath(join(dir, 'new'), change),
      })))
      durableWrite(join(dir, 'manifest.tmp'), JSON.stringify(manifest))
      fs.renameSync(join(dir, 'manifest.tmp'), join(dir, 'manifest.json'))
      published = true
      result = db.transaction(() => {
        const value = mutate()
        if (value && typeof (value as { then?: unknown }).then === 'function') throw new Error('文档文件事务不支持异步操作')
        for (const entry of entries) {
          // Deletion stays visible on disk until the SQL commit succeeds.
          if (!entry.hasReplacement) continue
          if (entry.hadOriginal) fs.renameSync(directory(entry), staged(dir, 'old', entry))
          fs.renameSync(staged(dir, 'new', entry), directory(entry))
        }
        db.prepare('INSERT INTO paper_file_transactions(id) VALUES (?)').run(id)
        return value
      })()
    } catch (error) {
      if (published) finish(dir, manifest, false)
      else if (fileStat(dir)) cleanup(dir, id)
      throw error
    } finally { running = false }
    try { finish(dir, manifest, true) } catch { /* Durable marker: startup retries committed cleanup. */ }
    return result
  }
  function repairSource(descriptor: SourceDescriptor, data: Uint8Array, validateStaged: (path: string) => void) {
    recover()
    const destination = target(descriptor)
    if (fileStat(destination)) throw new Error('文档源文件已存在')
    const id = randomUUID()
    const dir = join(journalRoot, id)
    running = true
    try {
      fs.mkdirSync(dir)
      const stagedSource = join(dir, 'source')
      durableWrite(stagedSource, data)
      validateStaged(stagedSource)
      const parent = checkedManagedPath(root, dirname(destination))
      managedDirectory(parent, true)
      checkedManagedPath(root, destination)
      // No metadata changes: an exclusive link is the atomic commit. An
      // unmanifested journal only owns staging; recovery can always remove it.
      fs.linkSync(stagedSource, destination)
    } finally {
      running = false
      try { if (fileStat(dir)) cleanup(dir, id) } catch { /* Startup recovers unmanifested staging. */ }
    }
  }
  return { path, read, run, recover, repairSource }
}
