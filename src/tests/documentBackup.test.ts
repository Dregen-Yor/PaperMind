// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const environment = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.userData } }))
import { chatApi, exportAll, importAll, initDb, settingsApi } from '../../electron/db'
import { pdfLibrary } from './fixtures/pdfLibrary'
import { normalizeBackupToDocuments } from '../../electron/db/backupValidation'
import { docx, documentXml } from './fixtures/docxPackage'
import { DEFAULT_SAG2_DECISION_CONFIG, SAG2_DECISION_CONFIG_KEY } from '../utils/sag2/decisionConfig'

const root = mkdtempSync(join(tmpdir(), 'papermind-document-backup-'))
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=', 'base64')
const TEST_BACKUP_BUDGET = 20 * 1024 * 1024
let direct: Database.Database
function legacy() {
  return {
    version: 1, knowledgeBases: [{ id: 'kb', name: 'Library', createdAt: 1 }],
    papers: [{ id: 'paper-1', knowledgeBaseId: 'kb', fileName: 'paper.pdf', fileData: Buffer.from('%PDF-1.7\nlegacy').toString('base64'), addedAt: 1 }],
    conversations: [{ id: 'chat', title: 'Chat', paperIds: ['paper-1'], createdAt: 2,
      messages: [{ id: 'answer', role: 'assistant', content: 'Answer', sources: [{ label: 'p1', paperId: 'paper-1' }], timestamp: 3 }] }],
    highlights: [{ id: 'highlight', paper_id: 'paper-1', text: 'Quote', created_at: 4 }],
  }
}
function markdown() {
  const bytes = Buffer.from('# Notes\n![one](images/one.png)\n![two](images/two.png)')
  return {
    version: 2, exportedAt: 1, knowledgeBases: [{ id: 'kb', name: 'Library', description: '', color: '#123456', createdAt: 1 }],
    documents: [{ id: 'notes', knowledgeBaseId: 'kb', type: 'markdown', title: 'Notes', creators: ['Author'], description: '',
      year: 2026, tags: [], status: 'reading', sourceName: 'notes.md', sourceHash: sha(bytes), sourceSize: bytes.length,
      addedAt: 1, updatedAt: 2, sourceData: bytes.toString('base64') }],
    resources: ['one', 'two'].map(id => ({ id, documentId: 'notes', logicalPath: `images/${id}.png`, mime: 'image/png',
      contentHash: sha(png), byteLength: png.length, data: png.toString('base64') })),
    conversations: [], highlights: [], documentIndexes: [], documentTrees: [], documentAbstracts: [], settings: [],
  }
}

beforeEach(() => {
  environment.userData = mkdtempSync(join(root, 'data-'))
  initDb()
  direct = new Database(join(environment.userData, 'papermind.db'))
  importAll(legacy())
})
afterEach(() => direct.close())
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('portable document backups', () => {
  it('imports legacy paper IDs and relations and exports document schema v3', () => {
    const saved = exportAll()
    expect(saved.version).toBe(3)
    expect(saved).not.toHaveProperty('papers')
    expect(saved.documents).toEqual([expect.objectContaining({ id: 'paper-1', type: 'pdf', sourceName: 'paper.pdf' })])
    expect(saved.conversations[0].documentIds).toEqual(['paper-1'])
    expect(saved.conversations[0].messages[0].sources).toEqual([{ label: 'p1', documentId: 'paper-1' }])
    expect(saved.highlights[0].document_id).toBe('paper-1')
    expect(normalizeBackupToDocuments(legacy()).documents[0].sourceData).toBe(legacy().papers[0].fileData)
  })

  it('round-trips Markdown sources and two registered images without caches, positions or absolute paths', () => {
    const fixture = markdown()
    importAll(fixture)
    const folder = join(environment.userData, 'documents', 'notes')
    mkdirSync(join(folder, 'render-cache'))
    writeFileSync(join(folder, 'render-cache', 'page.html'), 'private render cache')
    writeFileSync(join(folder, 'reading-position.json'), '{"page":42}')
    const saved = exportAll()
    expect(saved.documents).toEqual(fixture.documents)
    expect(saved.resources).toEqual(fixture.resources)
    expect(JSON.stringify(saved)).not.toContain(environment.userData)
    expect(JSON.stringify(saved)).not.toMatch(/private render cache|reading-position|render-cache/)
    importAll(saved)
    expect(readFileSync(join(folder, 'source.md')).toString('base64')).toBe(fixture.documents[0].sourceData)
    for (const id of ['one', 'two']) expect(readFileSync(join(folder, 'resources', `${id}.png`))).toEqual(png)
    expect(exportAll().resources).toEqual(fixture.resources)
  })

  it.each<[string, (backup: ReturnType<typeof markdown>) => void]>([
    ['invalid ID', (b: ReturnType<typeof markdown>) => { b.documents[0].id = '../escape' }],
    ['case alias', (b: ReturnType<typeof markdown>) => { b.documents.push({ ...b.documents[0], id: 'NOTES' }) }],
    ['type', (b: ReturnType<typeof markdown>) => { b.documents[0].type = 'html' }],
    ['empty source hash', (b: ReturnType<typeof markdown>) => { b.documents[0].sourceHash = '' }],
    ['source hash', (b: ReturnType<typeof markdown>) => { b.documents[0].sourceHash = '0'.repeat(64) }],
    ['source size', (b: ReturnType<typeof markdown>) => { b.documents[0].sourceSize++ }],
    ['source base64', (b: ReturnType<typeof markdown>) => { b.documents[0].sourceData = 'AB==' }],
    ['resource hash', (b: ReturnType<typeof markdown>) => { b.resources[0].contentHash = '0'.repeat(64) }],
    ['resource ID', (b: ReturnType<typeof markdown>) => { b.resources[0].id = '../bad' }],
    ['resource owner', (b: ReturnType<typeof markdown>) => { b.resources[0].documentId = 'missing' }],
    ['resource MIME', (b: ReturnType<typeof markdown>) => { b.resources[0].mime = 'text/html' }],
    ['duplicate resource ID', (b: ReturnType<typeof markdown>) => { b.resources[1].id = 'one' }],
    ['duplicate path', (b: ReturnType<typeof markdown>) => { b.resources[1].logicalPath = 'images/ONE.png' }],
    ...['../x.png', '/tmp/x.png', 'C:/x.png', 'images\\x.png', 'images/%2e%2e/x.png', 'images//x.png', 'images/./x.png', 'https://example.org/x.png'].map(path =>
      [`resource path ${path}`, (b: ReturnType<typeof markdown>) => { b.resources[0].logicalPath = path }] as [string, (backup: ReturnType<typeof markdown>) => void]),
  ])('rejects %s before replacing rows or files', (_label, change) => {
    const b = markdown()
    change(b)
    expect(() => importAll(b)).toThrow()
    expect(exportAll().documents[0].id).toBe('paper-1')
    expect(readFileSync(join(environment.userData, 'documents', 'paper-1', 'source.pdf'), 'utf8')).toContain('legacy')
  })

  it('rejects conflicting aliases and malformed relation JSON before replacing existing data', () => {
    const bad = { ...legacy(), highlights: [{ ...legacy().highlights[0], document_id: 'missing' }] }
    expect(() => normalizeBackupToDocuments(bad)).toThrow()
    expect(() => normalizeBackupToDocuments({ ...legacy(), paperIndexes: [{ paper_id: 'paper-1', index_json: '{}', pages_json: '{}' }] })).toThrow()
    expect(() => normalizeBackupToDocuments({ ...legacy(), highlights: [{ ...legacy().highlights[0], text: undefined, content: 'wrong field' }] })).toThrow()
  })

  it('rejects incomplete v2 envelopes before a replacement can clear the library', () => {
    for (const field of ['documents', 'resources', 'knowledgeBases']) {
      const bad: Record<string, unknown> = { ...markdown() }
      delete bad[field]
      expect(() => normalizeBackupToDocuments(bad)).toThrow()
    }
  })

  it('rejects legacy hash mismatches and dangling structured conversation references before staging', () => {
    const badHash = { ...legacy(), papers: [{ ...legacy().papers[0], fileHash: '0'.repeat(64) }] }
    expect(() => normalizeBackupToDocuments(badHash)).toThrow()
    const badRef = legacy()
    badRef.conversations[0].messages[0].sources[0].paperId = 'missing'
    expect(() => normalizeBackupToDocuments(badRef)).toThrow()
    badRef.conversations[0].messages[0].sources = []
    badRef.conversations[0].paperIds = ['missing']
    expect(() => normalizeBackupToDocuments(badRef)).toThrow()
  })

  it('restores a preflighted DOCX source and rejects an unsafe package before any destructive step', () => {
    const word = (bytes: Buffer) => {
      const backup = markdown()
      backup.resources = []
      backup.documents = [{ ...backup.documents[0], id: 'word', type: 'docx', sourceName: 'word.docx',
        sourceHash: sha(bytes), sourceSize: bytes.length, sourceData: bytes.toString('base64') }]
      return backup
    }
    const safe = docx()
    expect(normalizeBackupToDocuments(word(safe)).documents[0]).toMatchObject({ type: 'docx', sourceHash: sha(safe) })
    for (const unsafe of [Buffer.from('PK\x03\x04basic zip container'), docx({ '../escape.xml': '<x/>' }),
      docx({ 'word/document.xml': documentXml('<w:altChunk r:id="rId1"/>') })]) {
      expect(() => importAll(word(unsafe))).toThrow('备份文件内容无效：DOCX 源文件内容')
    }
    expect(pdfLibrary.list().map(row => row.id)).toEqual(['paper-1'])
    importAll(word(safe))
    expect(exportAll().documents).toEqual([expect.objectContaining({ id: 'word', type: 'docx', sourceData: safe.toString('base64') })])
  })

  it('rejects the aggregate decoded byte budget even when each source is within its limit', () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 97)
    const b = markdown()
    b.resources = []
    const encoded = bytes.toString('base64')
    const hash = sha(bytes)
    b.documents = Array.from({ length: 3 }, (_, i) => ({ ...b.documents[0], id: `doc-${i}`,
      sourceData: encoded, sourceSize: bytes.length, sourceHash: hash }))
    expect(() => normalizeBackupToDocuments(b, TEST_BACKUP_BUDGET)).toThrow(/总大小/)
  })

  it.each(['data', 'sourceData', 'fileData', 'archiveMhtml', 'visualPdf'])('charges opaque %s metadata by its actual UTF-8 byte length', field => {
    const value = '文'.repeat(256 * 1024)
    expect(Buffer.byteLength(value) * 30).toBeGreaterThan(TEST_BACKUP_BUDGET)
    const b = legacy()
    const backup = { ...b, conversations: [{ ...b.conversations[0], messages: [{ ...b.conversations[0].messages[0],
      sources: Array.from({ length: 30 }, () => ({ label: 'opaque metadata', [field]: value })),
    }] }] }
    expect(() => normalizeBackupToDocuments(backup, TEST_BACKUP_BUDGET)).toThrow(/总大小/)
  })

  it('charges opaque base64-looking data metadata as UTF-8 rather than decoded bytes', () => {
    const value = 'A'.repeat(1024 * 1024)
    const b = legacy()
    const backup = { ...b, conversations: [{ ...b.conversations[0], messages: [{ ...b.conversations[0].messages[0],
      sources: Array.from({ length: 21 }, () => ({ label: 'opaque metadata', data: value })),
    }] }] }
    expect(() => normalizeBackupToDocuments(backup, TEST_BACKUP_BUDGET)).toThrow(/总大小/)
  })

  it('counts validated document sourceData by decoded bytes when its encoded representation exceeds the aggregate limit', () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 97)
    bytes.write('%PDF-1.7\n')
    const encoded = bytes.toString('base64')
    const hash = sha(bytes)
    const b = markdown()
    const backup = { ...b, resources: [], documents: Array.from({ length: 2 }, (_, i) => ({ ...b.documents[0],
      id: `pdf-${i}`, type: 'pdf', sourceName: 'paper.pdf', sourceData: encoded, sourceSize: bytes.length, sourceHash: hash,
    })) }
    expect(encoded.length * 2).toBeGreaterThan(TEST_BACKUP_BUDGET)
    expect(bytes.length * 2).toBeLessThan(TEST_BACKUP_BUDGET)
    const normalized = normalizeBackupToDocuments(backup, TEST_BACKUP_BUDGET)
    expect(normalized.documents).toHaveLength(2)
    expect(normalized.documents[1].sourceData).toBe(encoded)
    expect(normalized.documents[1].sourceHash).toBe(hash)
  })

  it('rejects resource symlinks on export without reading their target', () => {
    importAll(markdown())
    const file = join(environment.userData, 'documents', 'notes', 'resources', 'one.png')
    rmSync(file)
    const outside = join(environment.userData, 'outside.png')
    writeFileSync(outside, png)
    symlinkSync(outside, file)
    expect(() => exportAll()).toThrow(/符号链接/)
  })

  it('exports retained chat text and labels without dangling deleted-document references', () => {
    pdfLibrary.remove('paper-1')
    const saved = exportAll()
    expect(saved.conversations[0].documentIds).toEqual([])
    expect(saved.conversations[0].messages[0].content).toBe('Answer')
    expect(saved.conversations[0].messages[0].sources).toEqual([{ label: 'p1' }])
    importAll(saved)
    expect(chatApi.listConversations()[0].messages[0].content).toBe('Answer')
  })

  it('exports legacy display names as basenames without managed absolute paths', () => {
    const backup = legacy()
    backup.papers[0].fileName = '/old/machine/papers/paper.pdf'
    importAll(backup)
    expect(exportAll().documents[0].sourceName).toBe('paper.pdf')
    expect(JSON.stringify(exportAll())).not.toContain('/old/machine')
  })

  it('never exports obsolete Docling credentials', () => {
    const config = { apiKey: ' private-key ', baseUrl: 'https://legacy.example', ocr: true }
    settingsApi.set('docling_config', config)
    expect(exportAll({ includeApiKey: true }).settings.some(row => row.key === 'docling_config')).toBe(false)
    expect(exportAll().settings.some(row => row.key === 'docling_config')).toBe(false)
  })

  it('keeps API key stripping and explicit inclusion behavior', () => {
    settingsApi.set('huggingface_token', 'private-token')
    expect(JSON.stringify(exportAll())).not.toContain('private-')
    expect(JSON.stringify(exportAll({ includeApiKey: true }))).toContain('private-token')
  })

  it('validates JEV settings writes and round-trips a redacted configuration', () => {
    const key = SAG2_DECISION_CONFIG_KEY
    const config = { ...DEFAULT_SAG2_DECISION_CONFIG, mode: 'jev', apiKey: 'private-jev-key' }
    expect(settingsApi.get(key)).toBeNull()
    settingsApi.set(key, { ...config, baseUrl: config.baseUrl + '/', ignored: 'private-extra' })
    expect(() => settingsApi.set(key, { ...config, baseUrl: 'http://remote.example/v1' })).toThrow('HTTPS')
    expect(settingsApi.get(key)).toEqual(config)
    const saved = exportAll()
    expect(JSON.stringify(saved)).not.toContain('private-')
    expect(exportAll({ includeApiKey: true }).settings.find(row => row.key === key)?.value).toContain('private-jev-key')
    importAll(saved)
    expect(settingsApi.get(key)).toEqual({ ...config, apiKey: '' })
  })

  it('reports damaged local JEV settings without leaking raw text and drops them from default exports', () => {
    const key = SAG2_DECISION_CONFIG_KEY
    const insert = direct.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    for (const raw of ['{"apiKey":"broken-secret"', 'null']) {
      insert.run(key, raw)
      expect(() => settingsApi.get(key)).toThrow(/^JEV 决策配置损坏。$/)
      expect(exportAll().settings.some(row => row.key === key)).toBe(false)
    }
  })

  it('drops obsolete Docling credentials restored from an older backup', () => {
    const saved = exportAll({ includeApiKey: true })
    saved.settings.push({ key: 'docling_config', value: JSON.stringify({ apiKey: 'legacy-secret' }) })
    importAll(saved)
    expect(settingsApi.get('docling_config')).toBeNull()
    expect(JSON.stringify(exportAll({ includeApiKey: true }))).not.toContain('legacy-secret')
  })

  it('purges obsolete Docling credentials when an existing database starts', () => {
    settingsApi.set('docling_config', { apiKey: 'legacy-secret' })
    expect(settingsApi.get('docling_config')).toEqual({ apiKey: 'legacy-secret' })
    initDb()
    expect(settingsApi.get('docling_config')).toBeNull()
  })
})
