// @vitest-environment node
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentSummaryRepository, validateDocumentSummaryBackup } from '../../electron/db/documentSummary'
import { renderSummaryPdf } from '../utils/visualSummaryPdf'
import { useVisualSummaryStore } from '../stores/visualSummary'

vi.mock('../utils/visualSummaryPdf', async original => ({
  ...await original<typeof import('../utils/visualSummaryPdf')>(),
  renderSummaryPdf: vi.fn(),
}))

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII='
const profile = { id: 'p', name: '', provider: 'openai' as const, model: 'summary-model', apiKey: 'test-key', baseUrl: 'https://llm.example/v1', temperature: 0.2, maxTokens: 0, topK: 0, systemPrompt: '' }
const originalDb = window.db
afterEach(() => {
  window.db = originalDb
  vi.unstubAllGlobals()
})

it('prepares a PDF locally, generates once, persists source-owned originals, and reloads after store recreation', async () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 0)
  db.prepare("INSERT INTO documents(id,knowledge_base_id,source_name,source_hash,added_at,type,source_size,updated_at) VALUES (?,?,?,?,?,'pdf',0,0)").run('source', 'kb', 'paper.pdf', 'a'.repeat(64), 0)
  const repository = createDocumentSummaryRepository(db)
  vi.mocked(renderSummaryPdf).mockResolvedValue([
    { page: 0, width: 100, height: 100, text: 'Full archived evidence 93.2%', data: png },
  ])
  window.db = {
    ...originalDb,
    document: { ...originalDb.document, readPdfSource: async () => Buffer.from('%PDF-test').toString('base64') },
    documentSummary: {
      get: async (...args) => repository.get(...args),
      save: async record => repository.save(record),
      saveAsset: async (...args) => repository.saveAsset(...args),
      readAsset: async id => repository.readAsset(id),
    },
  }
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    expect(url).toBe('https://llm.example/v1/chat/completions')
    const body = JSON.parse(init.body)
    const parts = body.messages[1].content
    expect(parts[0].text).toContain('Full archived evidence')
    expect(parts[0].text).toContain('93.2%')
    expect(parts).toContainEqual({ type: 'image_url', image_url: { url: png } })
    const assetId = repository.exportBackup().assets[0].id
    return new Response(JSON.stringify({ choices: [{ message: { content: `结论为 93.2%。\n\n> \\[x^2\\]\n\n\`\\(literal\\)\`\n\n![原图](asset:${assetId})` }, finish_reason: 'stop' }] }), { headers: { 'Content-Type': 'application/json' } })
  }))
  try {
    setActivePinia(createPinia())
    const result = await useVisualSummaryStore().generatePaper('source', profile)
    expect(result.content).toContain('93.2%')
    expect(result.content).toContain('asset:')
    expect(result.content).toContain('> \\[x^2\\]')
    expect(result.content).toContain('`\\(literal\\)`')
    const backup = repository.exportBackup()
    expect(backup.assets[0]).toMatchObject({ kind: 'paper', sourceId: 'source', data: png })
    expect(repository.get('paper', 'source', 'materials')!.payload).not.toContain('data:image')
    validateDocumentSummaryBackup(backup)
    setActivePinia(createPinia())
    const reloaded = await useVisualSummaryStore().generatePaper('source', profile)
    expect(reloaded.content).toBe(result.content)
    expect(fetch).toHaveBeenCalledOnce()
    expect(renderSummaryPdf).toHaveBeenCalledOnce()
  } finally { db.close() }
})
