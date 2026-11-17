import type Database from 'better-sqlite3'
import fs from 'fs'
import { join, resolve } from 'path'
import { assertSafeTree, checkedManagedPath, createDocumentFiles, documentSourcePath, durableWrite, fileStat, managedDirectory, sourceHash } from '../documentFiles'
import { finalizeDocumentSchemaMigration, inspectDocumentSchema, prepareDocumentSchemaMigration, rollbackPreparedDocumentSchemaMigration } from './documentSchemaMigration'

export type MigrationFailurePhase = 'after-journal' | 'after-stage-copy' | 'after-db-commit' | 'after-first-directory-rename' | 'after-source-verification' | 'after-schema-finalize'
export interface DocumentMigrationOptions {
  db: Database.Database
  userData: string
  documentsRoot: string
  legacyPapersRoot: string
  failAt?: MigrationFailurePhase
}
interface Entry { id: string; hash: string; size: number }
interface Journal { version: 1; phase: 'journal' | 'staged' | 'db_committed' | 'rolling_back'; entries: Entry[] }
const descriptor = (id: string) => ({ id, type: 'pdf' as const })
function paths(options: DocumentMigrationOptions) {
  managedDirectory(options.userData)
  if (resolve(options.documentsRoot) !== resolve(options.userData, 'documents') || resolve(options.legacyPapersRoot) !== resolve(options.userData, 'papers')) throw new Error('迁移目录不在受管位置')
  checkedManagedPath(options.userData, options.documentsRoot)
  checkedManagedPath(options.userData, options.legacyPapersRoot)
  managedDirectory(options.documentsRoot, true)
  const dir = checkedManagedPath(options.userData, join(options.userData, '.document-migration'))
  return { dir, journalPath: join(dir, 'journal.json'), stage: join(dir, 'staged') }
}
function inject(options: DocumentMigrationOptions, phase: MigrationFailurePhase) {
  if (options.failAt === phase) throw new Error(`injected ${phase}`)
}
function writeJournal(path: string, journal: Journal) {
  const temporary = `${path}.tmp`
  if (fileStat(temporary)) {
    if (!fileStat(temporary)?.isFile()) throw new Error('迁移日志临时文件无效')
    fs.unlinkSync(temporary)
  }
  durableWrite(temporary, JSON.stringify(journal))
  fs.renameSync(temporary, path)
}
function legacyPath(options: DocumentMigrationOptions, id: string) {
  documentSourcePath(options.documentsRoot, descriptor(id))
  const path = checkedManagedPath(options.legacyPapersRoot, join(options.legacyPapersRoot, `${id}.pdf`))
  if (fileStat(path) && !fileStat(path)?.isFile()) throw new Error('旧 PDF 源文件无效')
  return path
}
function verify(bytes: Buffer | null, entry: Entry) {
  if (!bytes || bytes.length !== entry.size || sourceHash(bytes) !== entry.hash) throw new Error(`文档源文件验证失败: ${entry.id}`)
}
function complete(options: DocumentMigrationOptions, journal: Journal) {
  const { db, documentsRoot } = options
  const { dir, stage } = paths(options)
  for (const [index, entry] of journal.entries.entries()) {
    const source = documentSourcePath(stage, descriptor(entry.id))
    const destination = documentSourcePath(documentsRoot, descriptor(entry.id))
    if (!fileStat(destination)) {
      verify(fs.readFileSync(source), entry)
      fs.renameSync(join(stage, entry.id), join(documentsRoot, entry.id))
    }
    if (index === 0) inject(options, 'after-first-directory-rename')
  }
  const files = createDocumentFiles(db, documentsRoot)
  for (const entry of journal.entries) verify(files.read(entry.id), entry)
  inject(options, 'after-source-verification')
  if (inspectDocumentSchema(db).phase === 'prepared') {
    db.transaction(() => {
      for (const entry of journal.entries) db.prepare('UPDATE documents SET source_hash=?,source_size=? WHERE id=?').run(entry.hash, entry.size, entry.id)
      finalizeDocumentSchemaMigration(db)
    })()
  }
  inject(options, 'after-schema-finalize')
  // Recheck the application read path immediately before removing each old copy.
  for (const entry of journal.entries) {
    verify(files.read(entry.id), entry)
    const old = legacyPath(options, entry.id)
    if (fileStat(old)) {
      verify(fs.readFileSync(old), entry)
      fs.unlinkSync(old)
    }
  }
  assertSafeTree(dir)
  fs.rmSync(dir, { recursive: true })
}
function rollbackDirectories(options: DocumentMigrationOptions, journal: Journal) {
  const { dir, stage } = paths(options)
  for (const entry of journal.entries) verify(fs.readFileSync(legacyPath(options, entry.id)), entry)
  for (const entry of journal.entries) {
    const destination = join(options.documentsRoot, entry.id)
    // A consumed staging directory identifies a directory installed by us.
    if (!fileStat(join(stage, entry.id)) && fileStat(destination)) {
      assertSafeTree(destination)
      fs.rmSync(destination, { recursive: true })
    }
  }
  fs.rmSync(dir, { recursive: true })
}
function rollbackMigration(options: DocumentMigrationOptions, journal: Journal) {
  // Publish the rollback decision before SQL can revert to the legacy schema.
  // A restart must continue cleanup, rather than retry forward completion.
  for (const entry of journal.entries) verify(fs.readFileSync(legacyPath(options, entry.id)), entry)
  if (journal.phase !== 'rolling_back') {
    journal.phase = 'rolling_back'
    writeJournal(paths(options).journalPath, journal)
  }
  rollbackPreparedDocumentSchemaMigration(options.db)
  rollbackDirectories(options, journal)
}
export function recoverDocumentMigration(options: DocumentMigrationOptions) {
  if (options.db.inTransaction) throw new Error('文档迁移恢复必须在独立事务外执行')
  const { dir, journalPath } = paths(options)
  if (!fileStat(dir)) {
    if (inspectDocumentSchema(options.db).phase === 'prepared') throw new Error('已准备的文档迁移缺少文件日志')
    return
  }
  assertSafeTree(dir)
  if (!fileStat(journalPath)) {
    // Before publishing a journal, neither SQL nor sources may be changed.
    if (inspectDocumentSchema(options.db).phase === 'prepared') throw new Error('文档迁移日志缺失')
    fs.rmSync(dir, { recursive: true })
    return
  }
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as Journal
  if (journal.version !== 1 || !['journal', 'staged', 'db_committed', 'rolling_back'].includes(journal.phase) || !Array.isArray(journal.entries)) throw new Error('文档迁移日志损坏')
  const seen = new Set<string>()
  for (const entry of journal.entries) {
    documentSourcePath(options.documentsRoot, descriptor(entry.id))
    if (seen.has(entry.id.toLowerCase()) || !/^[a-f0-9]{64}$/.test(entry.hash) || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('文档迁移日志损坏')
    seen.add(entry.id.toLowerCase())
  }
  const state = inspectDocumentSchema(options.db)
  const rows = options.db.prepare(state.phase === 'legacy' ? "SELECT id,'pdf' AS type FROM papers" : 'SELECT id,type FROM documents')
    .all() as { id: string; type: string }[]
  if (rows.length !== journal.entries.length || rows.some(row => row.type !== 'pdf' || !seen.has(row.id.toLowerCase())
    || !journal.entries.some(entry => entry.id === row.id))) throw new Error('文档迁移日志与数据库来源不一致')
  if (state.phase === 'legacy' || journal.phase === 'rolling_back') {
    if (state.phase === 'current') throw new Error('已完成的文档迁移不能回滚')
    // Also clean installed directories left by older recovery code with a
    // stale phase. Consumed staging entries, not the phase, identify them.
    rollbackMigration(options, journal)
    return
  }
  if (state.phase === 'prepared' && journal.phase !== 'db_committed') {
    // SQL preparation can commit just before its journal update is interrupted.
    // Repair that gap durably before recovery installs even the first source.
    journal.phase = 'db_committed'
    writeJournal(journalPath, journal)
  }
  try { complete({ ...options, failAt: undefined }, journal) } catch (error) {
    if (inspectDocumentSchema(options.db).phase !== 'prepared') throw error
    rollbackMigration(options, journal)
  }
}
export function migrateLocalDocuments(options: DocumentMigrationOptions) {
  if (options.db.inTransaction) throw new Error('文档迁移必须在独立事务外执行')
  const { dir, journalPath, stage } = paths(options)
  const state = inspectDocumentSchema(options.db)
  if (state.phase === 'current') return
  if (state.phase === 'empty') { prepareDocumentSchemaMigration(options.db); return }
  if (state.phase === 'prepared' || fileStat(dir)) throw new Error('请先恢复未完成的文档迁移')
  managedDirectory(options.legacyPapersRoot)
  const rows = options.db.prepare('SELECT id,file_path,file_hash FROM papers').all() as { id: string; file_path: string; file_hash: string }[]
  const seen = new Set<string>()
  const entries = rows.map(row => {
    const old = legacyPath(options, row.id)
    if (resolve(row.file_path) !== old) throw new Error('旧 PDF 路径不在受管位置')
    if (seen.has(row.id.toLowerCase()) || fileStat(join(options.documentsRoot, row.id))) throw new Error('文档目标目录已存在或路径别名')
    seen.add(row.id.toLowerCase())
    const bytes = fs.readFileSync(old)
    const hash = sourceHash(bytes)
    if (row.file_hash && row.file_hash.toLowerCase() !== hash) throw new Error('旧 PDF 哈希不匹配')
    return { id: row.id, hash, size: bytes.length }
  })
  const journal: Journal = { version: 1, phase: 'journal', entries }
  fs.mkdirSync(dir)
  fs.mkdirSync(stage)
  writeJournal(journalPath, journal)
  inject(options, 'after-journal')
  for (const entry of entries) {
    fs.mkdirSync(join(stage, entry.id))
    const bytes = fs.readFileSync(legacyPath(options, entry.id))
    verify(bytes, entry)
    durableWrite(documentSourcePath(stage, descriptor(entry.id)), bytes)
  }
  journal.phase = 'staged'
  writeJournal(journalPath, journal)
  inject(options, 'after-stage-copy')
  prepareDocumentSchemaMigration(options.db)
  journal.phase = 'db_committed'
  writeJournal(journalPath, journal)
  inject(options, 'after-db-commit')
  complete(options, journal)
}
