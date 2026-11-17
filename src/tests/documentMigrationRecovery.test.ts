// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { LEGACY_PAPER_SCHEMA } from '../../electron/db/schema'
import { inspectDocumentSchema, rollbackPreparedDocumentSchemaMigration } from '../../electron/db/documentSchemaMigration'
import { migrateLocalDocuments, recoverDocumentMigration } from '../../electron/db/documentMigration'
import { createDocumentFiles, documentSourcePath } from '../../electron/documentFiles'

let db: Database.Database
let userData: string
let documentsRoot: string
let legacyPapersRoot: string
const originalBytes = Buffer.from('%PDF-1.7\noriginal bytes')
const hash = createHash('sha256').update(originalBytes).digest('hex')
const environment = () => ({ db, userData, documentsRoot, legacyPapersRoot })
function seed(id = 'paper-a') {
  writeFileSync(join(legacyPapersRoot, `${id}.pdf`), originalBytes)
  db.prepare(`INSERT INTO papers(id,knowledge_base_id,title,file_name,file_path,file_hash,added_at)
    VALUES (?, 'default', 'Title', 'original.pdf', ?, '', 1)`).run(id, join(legacyPapersRoot, `${id}.pdf`))
}
function assertMigrated() {
  expect(inspectDocumentSchema(db).phase).toBe('current')
  expect(createDocumentFiles(db, documentsRoot).read('paper-a')).toEqual(originalBytes)
  expect(db.prepare('SELECT source_hash,source_size FROM documents WHERE id=?').get('paper-a'))
    .toEqual({ source_hash: hash, source_size: originalBytes.length })
  expect(readdirSync(userData).filter(name => name.startsWith('.document-migration'))).toEqual([])
  expect(existsSync(join(legacyPapersRoot, 'paper-a.pdf'))).toBe(false)
}
beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'document-migration-'))
  documentsRoot = join(userData, 'documents')
  legacyPapersRoot = join(userData, 'papers')
  mkdirSync(legacyPapersRoot)
  db = new Database(join(userData, 'test.db'))
  db.pragma('foreign_keys=ON')
  db.exec(LEGACY_PAPER_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('default', 'Default', 1)
  seed()
})
afterEach(() => { db.close(); rmSync(userData, { recursive: true, force: true }) })

describe('managed document migration recovery', () => {
  it.each(['after-journal', 'after-stage-copy', 'after-db-commit', 'after-first-directory-rename', 'after-source-verification', 'after-schema-finalize'] as const)
  ('recovers migration failure at %s', phase => {
    seed('paper-b')
    expect(() => migrateLocalDocuments({ ...environment(), failAt: phase })).toThrow('injected')
    expect(readFileSync(join(legacyPapersRoot, 'paper-a.pdf'))).toEqual(originalBytes)
    // Reopen SQLite to ensure recovery does not depend on process memory.
    db.close()
    db = new Database(join(userData, 'test.db'))
    db.pragma('foreign_keys=ON')
    recoverDocumentMigration(environment())
    migrateLocalDocuments(environment())
    assertMigrated()
    recoverDocumentMigration(environment())
    assertMigrated()
    expect(createDocumentFiles(db, documentsRoot).read('paper-b')).toEqual(originalBytes)
  })
  it('rolls back prepared SQL if a staged source is damaged while original PDFs survive', () => {
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-db-commit' })).toThrow('injected')
    writeFileSync(join(userData, '.document-migration', 'staged', 'paper-a', 'source.pdf'), 'damaged')
    recoverDocumentMigration(environment())
    expect(inspectDocumentSchema(db).phase).toBe('legacy')
    expect(readFileSync(join(legacyPapersRoot, 'paper-a.pdf'))).toEqual(originalBytes)
    migrateLocalDocuments(environment())
    assertMigrated()
  })
  it('refuses a mismatched trusted hash and preserves the original', () => {
    db.prepare('UPDATE papers SET file_hash=?').run('a'.repeat(64))
    expect(() => migrateLocalDocuments(environment())).toThrow()
    expect(readFileSync(join(legacyPapersRoot, 'paper-a.pdf'))).toEqual(originalBytes)
    expect(inspectDocumentSchema(db).phase).toBe('legacy')
  })
  it.each(['source', 'document-root', 'legacy-root', 'destination'])('refuses symlinks at %s', location => {
    const outside = join(userData, 'outside')
    mkdirSync(outside)
    if (location === 'source') {
      rmSync(join(legacyPapersRoot, 'paper-a.pdf'))
      writeFileSync(join(outside, 'original.pdf'), originalBytes)
      symlinkSync(join(outside, 'original.pdf'), join(legacyPapersRoot, 'paper-a.pdf'))
    } else if (location === 'legacy-root') {
      rmSync(legacyPapersRoot, { recursive: true })
      symlinkSync(outside, legacyPapersRoot)
    } else if (location === 'document-root') symlinkSync(outside, documentsRoot)
    else {
      mkdirSync(documentsRoot)
      symlinkSync(outside, join(documentsRoot, 'paper-a'))
    }
    expect(() => migrateLocalDocuments(environment())).toThrow()
    expect(readdirSync(outside).filter(name => name !== 'original.pdf')).toEqual([])
  })
  it('rejects traversal IDs and invalid runtime types', () => {
    expect(() => documentSourcePath(documentsRoot, { id: '../outside', type: 'pdf' })).toThrow()
    expect(() => documentSourcePath(documentsRoot, { id: 'paper-a', type: 'exe' as never })).toThrow()
  })
  it('finishes from the verified staged copy when the old copy has disappeared', () => {
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-db-commit' })).toThrow('injected')
    rmSync(join(legacyPapersRoot, 'paper-a.pdf'))
    expect(() => recoverDocumentMigration(environment())).not.toThrow()
    assertMigrated()
  })
  it('preserves prepared SQL and its journal when no verified copy remains', () => {
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-db-commit' })).toThrow('injected')
    rmSync(join(legacyPapersRoot, 'paper-a.pdf'))
    writeFileSync(join(userData, '.document-migration', 'staged', 'paper-a', 'source.pdf'), 'damaged')
    expect(() => recoverDocumentMigration(environment())).toThrow()
    expect(inspectDocumentSchema(db).phase).toBe('prepared')
    expect(existsSync(join(userData, '.document-migration', 'journal.json'))).toBe(true)
  })
  it('refuses to finalize a prepared database if its journal omits a source', () => {
    seed('paper-b')
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-db-commit' })).toThrow('injected')
    const path = join(userData, '.document-migration', 'journal.json')
    const journal = JSON.parse(readFileSync(path, 'utf8'))
    journal.entries.pop()
    writeFileSync(path, JSON.stringify(journal))
    expect(() => recoverDocumentMigration(environment())).toThrow()
    expect(inspectDocumentSchema(db).phase).toBe('prepared')
    expect(readFileSync(join(legacyPapersRoot, 'paper-a.pdf'))).toEqual(originalBytes)
    expect(readFileSync(join(legacyPapersRoot, 'paper-b.pdf'))).toEqual(originalBytes)
  })

  it('finishes committed file cleanup even if cleanup already removed the manifest', () => {
    migrateLocalDocuments(environment())
    const transactionId = '12345678-1234-4234-8234-123456789abc'
    const dir = join(userData, '.document-file-transactions', transactionId)
    mkdirSync(join(dir, 'old', 'paper-a'), { recursive: true })
    writeFileSync(join(dir, 'old', 'paper-a', 'source.pdf'), originalBytes)
    db.prepare('INSERT INTO paper_file_transactions(id) VALUES (?)').run(transactionId)
    createDocumentFiles(db, documentsRoot).recover()
    expect(createDocumentFiles(db, documentsRoot).read('paper-a')).toEqual(originalBytes)
    expect(existsSync(dir)).toBe(false)
  })

  it('refuses recovery inside an outer SQL transaction before removing old sources', () => {
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-db-commit' })).toThrow('injected')
    expect(() => db.transaction(() => recoverDocumentMigration(environment()))()).toThrow('独立事务')
    expect(inspectDocumentSchema(db).phase).toBe('prepared')
    expect(readFileSync(join(legacyPapersRoot, 'paper-a.pdf'))).toEqual(originalBytes)
  })
  it('resumes filesystem rollback if the process stops after rolling SQL back', () => {
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-first-directory-rename' })).toThrow('injected')
    rollbackPreparedDocumentSchemaMigration(db)
    recoverDocumentMigration(environment())
    expect(existsSync(join(documentsRoot, 'paper-a'))).toBe(false)
    expect(readFileSync(join(legacyPapersRoot, 'paper-a.pdf'))).toEqual(originalBytes)
    migrateLocalDocuments(environment())
    assertMigrated()
  })
  it('retains the only staged source if the original disappears before SQL preparation', () => {
    expect(() => migrateLocalDocuments({ ...environment(), failAt: 'after-stage-copy' })).toThrow('injected')
    rmSync(join(legacyPapersRoot, 'paper-a.pdf'))
    expect(() => recoverDocumentMigration(environment())).toThrow()
    expect(readFileSync(join(userData, '.document-migration', 'staged', 'paper-a', 'source.pdf'))).toEqual(originalBytes)
    expect(inspectDocumentSchema(db).phase).toBe('legacy')
  })

})
