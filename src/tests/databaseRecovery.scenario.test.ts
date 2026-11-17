// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import { normalizeBackupToDocuments } from '../../electron/db/backupValidation'
import { normalizeLegacyDocumentReferences } from '../utils/sourceRef'
import { createHash } from 'crypto'
import { LEGACY_PAPER_SCHEMA } from '../../electron/db/schema'

const environment = vi.hoisted(() => ({
  userData: '',
  failResourceWrite: false,
  failWriteAt: 0,
  writes: 0,
  failMoveAt: 0,
  moves: 0,
  observeRemove: undefined as ((path: string) => void) | undefined,
  recoveryFailureStage: 'idle' as 'idle' | 'install' | 'rollback',
}))

vi.mock('electron', () => ({ app: { getPath: () => environment.userData } }))
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs')
  const beforeMove = (source: unknown) => {
    if (!environment.failMoveAt || !/[/\\]documents[/\\]original-[ab]$/.test(String(source))) return
    environment.moves++
    if (environment.moves === environment.failMoveAt) {
      environment.failMoveAt = 0
      throw new Error('injected PDF move failure')
    }
  }
  const wrapped = {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (environment.failResourceWrite && String(args[0]).endsWith('/resources/two.png')) {
        environment.failResourceWrite = false
        throw new Error('injected resource write failure')
      }
      if (environment.failWriteAt && String(args[1]).includes('replacement PDF')) {
        environment.writes++
        if (environment.writes === environment.failWriteAt) {
          environment.observeRemove = undefined
          environment.failResourceWrite = false
          environment.failWriteAt = 0
          throw new Error('injected PDF write failure')
        }
      }
      return actual.writeFileSync(...args)
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      const source = String(args[0])
      if (environment.recoveryFailureStage === 'install' && /[/\\]new[/\\]original-a$/.test(source)) {
        environment.recoveryFailureStage = 'rollback'
        throw new Error('injected replacement install failure')
      }
      if (environment.recoveryFailureStage === 'rollback' && /[/\\]old[/\\]original-a$/.test(source)) {
        environment.recoveryFailureStage = 'idle'
        throw new Error('injected original restore failure')
      }
      beforeMove(args[0])
      return actual.renameSync(...args)
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      environment.observeRemove?.(String(args[0]))
      return actual.rmSync(...args)
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      beforeMove(args[0])
      return actual.unlinkSync(...args)
    },
  }
  return { ...wrapped, default: wrapped }
})

import { chatApi, clearAll, exportAll, importAll, initDb, kbApi, settingsApi } from '../../electron/db'
import { pdfLibrary } from './fixtures/pdfLibrary'

const taskRoot = mkdtempSync(join(tmpdir(), 'papermind-database-recovery-'))
let direct: Database.Database
let before: ReturnType<typeof exportAll>

const pdfData = (text: string) => Buffer.from(`%PDF-1.7\n${text}`).toString('base64')
const paperPath = (id: string) => join(environment.userData, 'documents', id, 'source.pdf')

function paper(id: string, text = 'replacement PDF') {
  return {
    id, knowledgeBaseId: 'library', title: `Title ${id}`, authors: ['Author'], abstract: '',
    year: 2026, tags: [], status: 'unread' as const, fileName: `${id}.pdf`, addedAt: 1,
    fileData: pdfData(text),
  }
}

function replacementBackup() {
  return {
    version: 1,
    knowledgeBases: [{ id: 'library', name: 'Restored library', description: '', color: '#3db8a0', createdAt: 4 }],
    papers: [paper('original-a'), paper('new-paper')],
    conversations: [{ id: 'restored-chat', title: 'Restored chat', paperIds: ['original-a'], createdAt: 4,
      messages: [{ id: 'restored-message', role: 'assistant', content: 'Restored answer', sources: [], timestamp: 5 }] }],
    settings: [{ key: 'huggingface_token', value: JSON.stringify('restored-token') }],
  }
}

function assertOriginalState() {
  expect(pdfLibrary.list().map(row => row.id).sort()).toEqual(['original-a', 'original-b'])
  expect(existsSync(paperPath('original-a'))).toBe(true)
  expect(existsSync(paperPath('original-b'))).toBe(true)
  expect(readFileSync(paperPath('original-a'), 'utf8')).toBe('%PDF-1.7\noriginal PDF A')
  expect(readFileSync(paperPath('original-b'), 'utf8')).toBe('%PDF-1.7\noriginal PDF B')
  expect(existsSync(paperPath('new-paper'))).toBe(false)
  expect(kbApi.list()).toEqual(before.knowledgeBases)
  expect(normalizeLegacyDocumentReferences(chatApi.listConversations())).toEqual(before.conversations)
  expect(settingsApi.get('huggingface_token')).toBe('original-token')
  expect(exportAll({ includeApiKey: true }).settings).toEqual(before.settings)
}

function rejectDeletes(table: 'documents' | 'knowledge_bases' | 'settings', condition = '1') {
  direct.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON ${table}
    WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'injected SQL failure'); END`)
}

beforeEach(() => {
  environment.observeRemove = undefined
  environment.failResourceWrite = false
  environment.failWriteAt = 0
  environment.writes = 0
  environment.failMoveAt = 0
  environment.moves = 0
  environment.recoveryFailureStage = 'idle'
  environment.userData = mkdtempSync(join(taskRoot, 'user-data-'))
  initDb()
  direct = new Database(join(environment.userData, 'papermind.db'))
  kbApi.create({ id: 'library', name: 'Original library', description: 'Keep this library', color: '#123456', createdAt: 1 })
  pdfLibrary.create(paper('original-a', 'original PDF A'))
  pdfLibrary.create(paper('original-b', 'original PDF B'))
  chatApi.createConversation({ id: 'original-chat', title: 'Keep this chat', documentIds: ['original-a'], createdAt: 2 })
  chatApi.addMessage({ id: 'original-message', conversationId: 'original-chat', role: 'assistant', content: 'Keep this answer', sources: [], timestamp: 3 })
  settingsApi.set('huggingface_token', 'original-token')
  before = exportAll({ includeApiKey: true })
})

afterEach(() => {
  environment.observeRemove = undefined
  environment.failResourceWrite = false
  environment.failWriteAt = 0
  environment.failMoveAt = 0
  environment.recoveryFailureStage = 'idle'
  direct?.close()
})

afterAll(() => rmSync(taskRoot, { recursive: true, force: true }))

describe('database and PDF recovery consistency', () => {
  it('upgrades old columns and recovers legacy files before preparing the document schema', () => {
    direct.close()
    environment.userData = mkdtempSync(join(taskRoot, 'old-install-'))
    const legacyRoot = join(environment.userData, 'papers')
    mkdirSync(legacyRoot)
    direct = new Database(join(environment.userData, 'papermind.db'))
    direct.exec(LEGACY_PAPER_SCHEMA)
    direct.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Old', 1)
    direct.prepare('INSERT INTO papers(id,knowledge_base_id,file_name,file_path,added_at) VALUES (?,?,?,?,?)')
      .run('legacy', 'kb', 'old.pdf', join(legacyRoot, 'legacy.pdf'), 1)
    writeFileSync(join(legacyRoot, 'legacy.pdf'), '%PDF-1.7\nold')
    direct.exec('ALTER TABLE papers DROP COLUMN file_hash; ALTER TABLE highlights DROP COLUMN start_offset; ALTER TABLE highlights DROP COLUMN end_offset; ALTER TABLE paper_trees DROP COLUMN build_config_hash; ALTER TABLE paper_abstracts DROP COLUMN pipeline_version; DROP TABLE abstract_checkpoints')
    initDb()
    expect(pdfLibrary.readFile('legacy')).toBe(Buffer.from('%PDF-1.7\nold').toString('base64'))
    expect(direct.prepare("SELECT version FROM papermind_schema_versions WHERE domain='document-domain'").pluck().get()).toBe(1)
    expect(direct.prepare('SELECT source_size FROM documents WHERE id=?').pluck().get('legacy')).toBe(12)
    expect(existsSync(join(legacyRoot, 'legacy.pdf'))).toBe(false)
  })

  it('marks stranded chat runs interrupted on current-schema startup', () => {
    direct.prepare("UPDATE messages SET run_id='active',run_status='streaming' WHERE id='original-message'").run()
    initDb()
    expect(chatApi.listConversations()[0].messages[0].runStatus).toBe('interrupted')
  })

  it.each([1, 2])('preserves the original library, PDFs, chat and settings when imported PDF write %s fails', writeNumber => {
    environment.failWriteAt = writeNumber
    expect(() => importAll(replacementBackup())).toThrow('injected PDF write failure')
    assertOriginalState()
  })

  it('restores the first original PDF if moving the second PDF during import fails', () => {
    environment.failMoveAt = 2
    expect(() => importAll({ ...replacementBackup(), papers: [paper('original-a'), paper('original-b')] })).toThrow('injected PDF move failure')
    assertOriginalState()
  })

  it.each(['resource staging', 'directory rename', 'resource SQL insert', 'SQL commit marker'])('keeps the previous library recoverable if v2 %s fails', failure => {
    const backup = normalizeBackupToDocuments(replacementBackup())
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=', 'base64')
    backup.documents = backup.documents.map(row => ({ ...row, type: 'markdown', sourceName: 'notes.md' }))
    backup.resources = ['one', 'two'].map(id => ({ id, documentId: 'original-a', logicalPath: `images/${id}.png`,
      mime: 'image/png', contentHash: createHash('sha256').update(png).digest('hex'), byteLength: png.length, data: png.toString('base64') }))
    if (failure === 'resource staging') environment.failResourceWrite = true
    if (failure === 'directory rename') environment.failMoveAt = 1
    if (failure === 'SQL commit marker') direct.exec("CREATE TRIGGER reject_commit BEFORE INSERT ON paper_file_transactions BEGIN SELECT RAISE(ABORT, 'injected SQL commit failure'); END")
    if (failure === 'resource SQL insert') direct.exec("CREATE TRIGGER reject_resource BEFORE INSERT ON document_resources WHEN NEW.id='two' BEGIN SELECT RAISE(ABORT, 'injected resource SQL failure'); END")
    expect(() => importAll(backup)).toThrow(/injected/)
    assertOriginalState()
    expect(direct.prepare('SELECT * FROM document_resources').all()).toEqual([])
    expect(existsSync(join(environment.userData, 'documents', 'original-a', 'resources'))).toBe(false)
  })

  it('recovers previous Markdown source and resources on restart after a failed rollback', () => {
    const backup = normalizeBackupToDocuments(replacementBackup())
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=', 'base64')
    backup.documents[0].type = 'markdown'
    backup.documents[0].sourceName = 'notes.md'
    backup.resources = [{ id: 'image', documentId: 'original-a', logicalPath: 'images/one.png', mime: 'image/png',
      contentHash: createHash('sha256').update(png).digest('hex'), byteLength: png.length, data: png.toString('base64') }]
    importAll(backup)
    environment.recoveryFailureStage = 'install'
    expect(() => importAll(replacementBackup())).toThrow('injected original restore failure')
    expect(direct.prepare('SELECT type FROM documents WHERE id=?').pluck().get('original-a')).toBe('markdown')
    initDb()
    expect(readFileSync(join(environment.userData, 'documents', 'original-a', 'source.md')).toString('base64')).toBe(backup.documents[0].sourceData)
    expect(readFileSync(join(environment.userData, 'documents', 'original-a', 'resources', 'image.png'))).toEqual(png)
    expect(exportAll().resources).toEqual(backup.resources)
    expect(readdirSync(join(environment.userData, '.document-file-transactions'))).toEqual([])
  })

  it('rolls back files and all rows when replacement import fails inside SQLite', () => {
    rejectDeletes('settings')
    expect(() => importAll(replacementBackup())).toThrow('injected SQL failure')
    assertOriginalState()
  })

  it('recovers quarantined originals before planning a subsequent clear without restarting the app', () => {
    environment.recoveryFailureStage = 'install'
    expect(() => importAll(replacementBackup())).toThrow('injected original restore failure')

    // SQLite rolled back, but the failed rollback deliberately leaves the
    // original PDF in its journal until the next operation can restore it.
    expect(pdfLibrary.list().map(row => row.id).sort()).toEqual(['original-a', 'original-b'])
    expect(normalizeLegacyDocumentReferences(chatApi.listConversations())).toEqual(before.conversations)
    expect(settingsApi.get('huggingface_token')).toBe('original-token')
    expect(existsSync(paperPath('original-a'))).toBe(false)
    const journalRoot = join(environment.userData, '.document-file-transactions')
    const journals = readdirSync(journalRoot)
    expect(journals).toHaveLength(1)
    expect(readFileSync(join(journalRoot, journals[0], 'old', 'original-a', 'source.pdf'), 'utf8')).toBe('%PDF-1.7\noriginal PDF A')

    environment.recoveryFailureStage = 'idle'
    clearAll()
    expect(pdfLibrary.list()).toEqual([])
    expect(chatApi.listConversations()).toEqual([])
    expect(settingsApi.get('huggingface_token')).toBeNull()
    expect(existsSync(paperPath('original-a'))).toBe(false)
    expect(existsSync(paperPath('original-b'))).toBe(false)
    expect(readdirSync(journalRoot)).toEqual([])
  })

  it('recovers a quarantined original before exporting its PDF bytes without restarting the app', () => {
    environment.recoveryFailureStage = 'install'
    expect(() => importAll(replacementBackup())).toThrow('injected original restore failure')
    expect(existsSync(paperPath('original-a'))).toBe(false)

    environment.recoveryFailureStage = 'idle'
    const backup = exportAll({ includeApiKey: true })

    expect(backup.documents.find(row => row.id === 'original-a')?.sourceData).toBe(pdfData('original PDF A'))
    expect(backup.documents.find(row => row.id === 'original-b')?.sourceData).toBe(pdfData('original PDF B'))
    expect(backup.conversations).toEqual(before.conversations)
    expect(backup.settings).toEqual(before.settings)
    expect(readdirSync(join(environment.userData, '.document-file-transactions'))).toEqual([])
  })

  it.each([false, true])('recovers a persisted file journal on initDb with SQL commit marker %s', committed => {
    const transactionId = '12345678-1234-4234-8234-123456789abc'
    const journalRoot = join(environment.userData, '.document-file-transactions')
    const transactionDir = join(journalRoot, transactionId)
    mkdirSync(join(transactionDir, 'old'), { recursive: true })
    mkdirSync(join(transactionDir, 'new'))
    renameSync(join(environment.userData, 'documents', 'original-a'), join(transactionDir, 'old', 'original-a'))
    mkdirSync(join(environment.userData, 'documents', 'original-a'))
    writeFileSync(paperPath('original-a'), '%PDF-1.7\ncommitted replacement PDF')
    writeFileSync(join(transactionDir, 'manifest.json'), JSON.stringify({
      version: 1,
      id: transactionId,
      entries: [{ id: 'original-a', type: 'pdf', hadOriginal: true, hasReplacement: true }],
    }))
    if (committed) {
      direct.transaction(() => {
        direct.prepare('UPDATE documents SET title = ? WHERE id = ?').run('Committed title', 'original-a')
        direct.prepare('INSERT INTO paper_file_transactions (id) VALUES (?)').run(transactionId)
      })()
    }

    initDb()

    expect(readFileSync(paperPath('original-a'), 'utf8')).toBe(committed
      ? '%PDF-1.7\ncommitted replacement PDF'
      : '%PDF-1.7\noriginal PDF A')
    expect(pdfLibrary.get('original-a')?.title).toBe(committed ? 'Committed title' : 'Title original-a')
    expect(readFileSync(paperPath('original-b'), 'utf8')).toBe('%PDF-1.7\noriginal PDF B')
    expect(normalizeLegacyDocumentReferences(chatApi.listConversations())).toEqual(before.conversations)
    expect(settingsApi.get('huggingface_token')).toBe('original-token')
    expect(readdirSync(journalRoot)).toEqual([])
    expect(direct.prepare('SELECT id FROM paper_file_transactions').all()).toEqual([])
  })

  it.each([null, undefined])('does not reuse the old PDF when same-ID backup fileData is %s', fileData => {
    const backup = replacementBackup()
    const missingPaper = { ...paper('original-a'), fileData }
    importAll({ ...backup, papers: [missingPaper] })
    expect(pdfLibrary.get('original-a')?.title).toBe('Title original-a')
    expect(pdfLibrary.readFile('original-a')).toBeNull()
    expect(pdfLibrary.filePath('original-a')).toBeNull()
    expect(existsSync(paperPath('original-a'))).toBe(false)
    expect(existsSync(paperPath('original-b'))).toBe(false)
  })

  it.each([null, undefined])('restores a new-ID paper without a PDF when fileData is %s', fileData => {
    importAll({ ...replacementBackup(), papers: [{ ...paper('new-paper'), fileData }], conversations: [] })
    expect(pdfLibrary.get('new-paper')?.title).toBe('Title new-paper')
    expect(pdfLibrary.readFile('new-paper')).toBeNull()
    expect(pdfLibrary.filePath('new-paper')).toBeNull()
    expect(existsSync(paperPath('new-paper'))).toBe(false)
  })

  it.each([
    ['invalid JSON', 'huggingface_token', '{'],
    ['invalid profile structure', 'llm_profiles', JSON.stringify({ profiles: 'broken' })],
    ['invalid profile element', 'llm_profiles', JSON.stringify([null])],
    ['invalid model config', 'llm_config', JSON.stringify({ model: 42 })],
  ])('rejects settings with %s before overwriting the original library', (_label, key, value) => {
    expect(() => importAll({ ...replacementBackup(), settings: [{ key, value }] })).toThrow()
    assertOriginalState()
  })

  it('keeps the managed source directory present until the SQL delete commits', () => {
    direct.close()
    // A failed delete proves no source or directory is removed before commit.
    direct = new Database(join(environment.userData, 'papermind.db'))
    const visibleRowCounts: number[] = []
    environment.observeRemove = path => {
      if (path === join(environment.userData, 'documents', 'original-a')) {
        visibleRowCounts.push(direct.prepare('SELECT COUNT(*) FROM documents WHERE id=?').pluck().get('original-a') as number)
      }
    }
    rejectDeletes('documents', "OLD.id = 'original-a'")
    expect(() => pdfLibrary.remove('original-a')).toThrow('injected SQL failure')
    expect(readFileSync(paperPath('original-a'), 'utf8')).toBe('%PDF-1.7\noriginal PDF A')
    expect(visibleRowCounts).toEqual([])
    direct.exec('DROP TRIGGER reject_delete')
    pdfLibrary.remove('original-a')
    expect(visibleRowCounts).toEqual([0])
    expect(existsSync(join(environment.userData, 'documents', 'original-a'))).toBe(false)
  })

  it.each(['paper', 'knowledge base', 'all data'])('restores PDFs and dependent rows if deleting %s fails in SQLite', operation => {
    if (operation === 'knowledge base') rejectDeletes('knowledge_bases', "OLD.id = 'library'")
    else if (operation === 'all data') rejectDeletes('settings')
    else rejectDeletes('documents', "OLD.id = 'original-a'")
    expect(() => {
      if (operation === 'knowledge base') kbApi.remove('library')
      else if (operation === 'all data') clearAll()
      else pdfLibrary.remove('original-a')
    }).toThrow('injected SQL failure')
    assertOriginalState()
  })

  it('restores backup bytes, chat and settings successfully and removes obsolete and orphan PDFs', () => {
    mkdirSync(join(environment.userData, 'documents', 'orphan'))
    writeFileSync(paperPath('orphan'), '%PDF-1.7\norphan')
    const backup = replacementBackup()
    importAll(backup)
    expect(pdfLibrary.list().map(row => row.id).sort()).toEqual(['new-paper', 'original-a'])
    expect(readFileSync(paperPath('original-a'), 'utf8')).toBe('%PDF-1.7\nreplacement PDF')
    expect(readFileSync(paperPath('new-paper'), 'utf8')).toBe('%PDF-1.7\nreplacement PDF')
    expect(existsSync(paperPath('original-b'))).toBe(false)
    expect(existsSync(paperPath('orphan'))).toBe(false)
    expect(chatApi.listConversations()[0]?.messages[0]?.content).toBe('Restored answer')
    expect(settingsApi.get('huggingface_token')).toBe('restored-token')
    expect(backup.papers[0].fileData).toBe(pdfData('replacement PDF'))
  })

  it('successfully removes a knowledge base and its PDFs while preserving unrelated chat and settings', () => {
    kbApi.remove('library')
    expect(pdfLibrary.list()).toEqual([])
    expect(kbApi.list().map(row => row.id)).toEqual(['default'])
    expect(existsSync(paperPath('original-a'))).toBe(false)
    expect(existsSync(paperPath('original-b'))).toBe(false)
    expect(normalizeLegacyDocumentReferences(chatApi.listConversations())).toEqual(before.conversations)
    expect(settingsApi.get('huggingface_token')).toBe('original-token')
  })

  it('successfully clears all data and creates a fresh default knowledge base', () => {
    clearAll()
    expect(pdfLibrary.list()).toEqual([])
    expect(chatApi.listConversations()).toEqual([])
    expect(settingsApi.get('huggingface_token')).toBeNull()
    expect(kbApi.list().map(row => row.id)).toEqual(['default'])
    expect(existsSync(paperPath('original-a'))).toBe(false)
    expect(existsSync(paperPath('original-b'))).toBe(false)
  })
})
