// @vitest-environment node
import { pdfFixture } from './pdfFixture'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import Database from 'better-sqlite3'
import type { DocumentImportResult } from '../types/document'

const environment = vi.hoisted(() => ({
  userData: '', selected: [] as string[], frame: { url: 'file:///app/dist/index.html' },
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}))
vi.mock('electron', () => ({
  app: { getPath: () => environment.userData, getAppPath: () => '/app', isPackaged: true },
  BrowserWindow: { getAllWindows: () => [{ webContents: trustedSender }] },
  dialog: { showOpenDialog: async () => ({ canceled: !environment.selected.length, filePaths: environment.selected }) },
  shell: { openPath: async () => '', openExternal: async () => {} },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => environment.handlers.set(channel, handler) },
}))
import { chatApi, getDocumentRepository, highlightApi, importAll, initDb, readPdfSource } from '../../electron/db'
import { registerIpc } from '../../electron/ipc'

const trustedSender = { mainFrame: environment.frame }
const trustedEvent = { sender: trustedSender, senderFrame: environment.frame }
const root = mkdtempSync(join(tmpdir(), 'papermind-repair-'))
const bytes = pdfFixture()
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
let direct: Database.Database
const filePath = (id = 'saved-paper') => join(environment.userData, 'documents', id, 'source.pdf')
const invoke = (channel: string, ...args: unknown[]) => Promise.resolve().then(() => environment.handlers.get(channel)!(trustedEvent, ...args))
/** Puts bytes where the native picker will "select" them and runs the repair. */
async function repair(id: unknown, data: Buffer | null, name = 'chosen.pdf') {
  environment.selected = []
  if (data) {
    const selected = join(mkdtempSync(join(root, 'picked-')), name)
    writeFileSync(selected, data)
    environment.selected = [selected]
  }
  return await invoke('document:repair', id) as DocumentImportResult | null
}
const saved = () => getDocumentRepository().get('saved-paper')

beforeEach(() => {
  environment.userData = mkdtempSync(join(root, 'user-data-'))
  initDb()
  registerIpc()
  // A backup that carries metadata but no source bytes leaves a repairable record.
  importAll({ version: 1, knowledgeBases: [{ id: 'default', name: 'Library', description: '', color: '#123456', createdAt: 1 }],
    papers: [{ id: 'saved-paper', knowledgeBaseId: 'default', title: 'Edited title', authors: ['Author'], abstract: 'Keep abstract',
      year: 2026, tags: ['keep'], status: 'done', fileName: 'original.pdf', addedAt: 5, fileHash: sha(bytes) }],
    conversations: [{ id: 'chat', title: 'Keep chat', paperIds: ['saved-paper'], createdAt: 2, messages: [] }],
    highlights: [{ id: 'note', paperId: 'saved-paper', text: 'Marked text', pageNum: 1, color: '#123456', note: 'Keep note', startOffset: 1, endOffset: 4, createdAt: 3 }],
  })
  direct = new Database(join(environment.userData, 'papermind.db'))
  direct.prepare('UPDATE documents SET source_size=? WHERE id=?').run(bytes.length, 'saved-paper')
})
afterEach(() => direct.close())
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('repairing a document whose source file is missing', () => {
  it.each([
    { label: 'newline', prefix: '\n' },
    { label: 'BOM and newline', prefix: '﻿\n' },
    { label: 'header ending at byte 1024', prefix: ' '.repeat(1019) },
  ])('repairs the exact trusted imported PDF with $label', async ({ prefix }) => {
    const original = Buffer.concat([Buffer.from(prefix), readFileSync(new URL('../../bench/datasets/smoke/papers/semantic-headings.pdf', import.meta.url))])
    const selected = join(mkdtempSync(join(root, 'import-')), 'leading.pdf')
    writeFileSync(selected, original)
    environment.selected = [selected]
    const [imported] = await invoke('document:selectAndImport', 'default') as DocumentImportResult[]
    if (!imported.success) throw new Error('Import failed')
    const id = imported.document.id
    unlinkSync(filePath(id))
    expect(readPdfSource(id, '解析')).toBeNull()

    expect(await repair(id, original)).toMatchObject({ success: true, document: { id, sourceHash: sha(original) } })

    expect(readFileSync(filePath(id)).equals(original)).toBe(true)
    expect(getDocumentRepository().get(id)).toEqual(imported.document)
  })

  it('repairs a PDF larger than 5 MB', async () => {
    const largePdf = Buffer.alloc(6 * 1024 * 1024, 32)
    largePdf.write('%PDF-1.7\n')
    direct.prepare('UPDATE documents SET source_hash=?, source_size=? WHERE id=?').run(sha(largePdf), largePdf.length, 'saved-paper')
    expect(await repair('saved-paper', largePdf)).toMatchObject({ success: true })
    expect(readFileSync(filePath()).equals(largePdf)).toBe(true)
  })

  it.each(['repair', 'selectAndImport'])('preserves metadata, notes and chat associations when restoring the original via %s', async mode => {
    const before = saved()
    const notes = highlightApi.listByDocument('saved-paper')
    const conversations = chatApi.listConversations()
    expect(await invoke('document:sourceUrl', 'saved-paper')).toBeNull()
    if (mode === 'repair') {
      expect(await repair('saved-paper', bytes)).toEqual({ success: true, outcome: 'repaired', document: before })
    } else {
      const selected = join(mkdtempSync(join(root, 'picked-')), 'renamed.pdf')
      writeFileSync(selected, bytes)
      environment.selected = [selected]
      expect(await invoke('document:selectAndImport', 'default')).toEqual([{ success: true, outcome: 'repaired', document: before }])
      expect(await invoke('document:selectAndImport', 'default')).toEqual([{ success: true, outcome: 'existing', document: before, sourceName: 'renamed.pdf' }])
    }
    expect(await invoke('document:list')).toEqual([before])
    expect(readFileSync(filePath())).toEqual(bytes)
    expect(await invoke('document:sourceUrl', 'saved-paper')).toBe('papermind-document://saved-paper/source')
    expect(readPdfSource('saved-paper', '解析')?.bytes).toEqual(bytes)
    expect(saved()).toEqual(before)
    expect(before).toMatchObject({ title: 'Edited title', creators: ['Author'], status: 'done', tags: ['keep'] })
    expect(highlightApi.listByDocument('saved-paper')).toEqual(notes)
    expect(notes).toHaveLength(1)
    expect(chatApi.listConversations()).toEqual(conversations)
    expect(conversations[0].documentIds).toEqual(['saved-paper'])
    expect(readdirSync(join(environment.userData, '.document-file-transactions'))).toEqual([])
  })

  it('computes the actual file hash and rejects different PDF bytes without creating a file', async () => {
    const before = saved()
    expect(await repair('saved-paper', Buffer.from('%PDF-1.7\nwrong PDF'))).toMatchObject({ success: false, error: { code: 'CORRUPT_DOCUMENT' } })
    expect(existsSync(filePath())).toBe(false)
    expect(saved()).toEqual(before)
  })

  it.each([
    ['content that is not a PDF', Buffer.from('not PDF'), 'chosen.pdf', 'INVALID_SIGNATURE'],
    ['a file of another type', bytes, 'chosen.docx', 'INVALID_SIGNATURE'],
    ['an unsupported extension', bytes, 'chosen.doc', 'UNSUPPORTED_FORMAT'],
  ])('rejects %s', async (_label, data, name, code) => {
    expect(await repair('saved-paper', data, name)).toMatchObject({ success: false, error: { code } })
    expect(existsSync(filePath())).toBe(false)
  })

  it('does nothing when the picker is cancelled', async () => {
    expect(await repair('saved-paper', null)).toBeNull()
    expect(existsSync(filePath())).toBe(false)
  })

  it.each(['../escape', '', 42, null, { id: 'saved-paper' }, 'missing-paper'])('rejects invalid or missing document %s', async id => {
    const result = await repair(id, bytes).catch(error => ({ success: false as const, thrown: String(error) }))
    expect(result).toMatchObject({ success: false })
    expect(JSON.stringify(result)).not.toContain(root)
    expect(existsSync(filePath())).toBe(false)
  })

  it('never accepts renderer-supplied bytes or paths as the repair source', async () => {
    environment.selected = []
    expect(await invoke('document:repair', 'saved-paper', bytes.toString('base64'))).toBeNull()
    expect(await invoke('document:repair', 'saved-paper', '/etc/hosts')).toBeNull()
    expect(existsSync(filePath())).toBe(false)
    expect(environment.handlers.has('paper:restoreFile')).toBe(false)
  })

  it('rejects records without a trusted hash instead of guessing by filename', async () => {
    direct.prepare('UPDATE documents SET source_hash = ? WHERE id = ?').run('', 'saved-paper')
    expect(await repair('saved-paper', bytes, 'original.pdf')).toMatchObject({ success: false })
    expect(existsSync(filePath())).toBe(false)
  })

  it('refuses to replace an existing original even when the selected bytes match', async () => {
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: true })
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: false, error: { code: 'ACCESS_DENIED' } })
    expect(readFileSync(filePath())).toEqual(bytes)
  })

  it.each(['directory', 'dangling symlink'])('refuses an occupied %s destination', async kind => {
    mkdirSync(join(environment.userData, 'documents', 'saved-paper'), { recursive: true })
    if (kind === 'directory') mkdirSync(filePath())
    else symlinkSync(join(environment.userData, 'does-not-exist'), filePath())
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: false })
    expect(kind === 'directory' ? readdirSync(filePath()) : []).toEqual([])
  })

  it('never repairs a document of another type with PDF bytes', async () => {
    direct.prepare('UPDATE documents SET type = ? WHERE id = ?').run('docx', 'saved-paper')
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: false, error: { code: 'INVALID_SIGNATURE' } })
    expect(existsSync(join(environment.userData, 'documents', 'saved-paper'))).toBe(false)
  })

  it('keeps a failed repair retryable and leaves no staging behind', async () => {
    mkdirSync(join(environment.userData, 'documents', 'saved-paper'), { recursive: true })
    mkdirSync(filePath())
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: false })
    expect(readdirSync(join(environment.userData, '.document-file-transactions'))).toEqual([])
    rmSync(filePath(), { recursive: true })
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: true })
    expect(readFileSync(filePath())).toEqual(bytes)
  })

  it('recovers an interrupted uncommitted transaction before deciding whether a source already exists', async () => {
    const transactionId = '12345678-1234-4234-8234-123456789abc'
    const dir = join(environment.userData, '.document-file-transactions', transactionId)
    mkdirSync(join(dir, 'old'), { recursive: true })
    mkdirSync(join(dir, 'new'))
    mkdirSync(join(environment.userData, 'documents', 'saved-paper'), { recursive: true })
    writeFileSync(filePath(), bytes)
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, id: transactionId,
      entries: [{ id: 'saved-paper', type: 'pdf', hadOriginal: false, hasReplacement: true }],
    }))
    expect(await repair('saved-paper', bytes)).toMatchObject({ success: true })
    expect(readFileSync(filePath())).toEqual(bytes)
    expect(readdirSync(join(environment.userData, '.document-file-transactions'))).toEqual([])
  })

  it('rejects repair calls from untrusted frames before any file is selected', () => {
    expect(() => environment.handlers.get('document:repair')!({ sender: {}, senderFrame: { url: 'https://evil.test' } }, 'saved-paper')).toThrow('IPC')
    expect(existsSync(filePath())).toBe(false)
  })
})
