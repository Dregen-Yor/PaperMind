// @vitest-environment node
import { createCanvas } from '@napi-rs/canvas'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { examplePaper } from '../../bench/src/pdfAnalysisFixture'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentSummaryRepository, validateDocumentSummaryBackup } from '../../electron/db/documentSummary'
import { createPaperAbstractRepository } from '../../electron/db/paperAbstract'
import { useVisualSummaryStore } from '../stores/visualSummary'
import { evidenceHref } from '../utils/sourceRef'
import { MULTIMODAL_PDF_LONG_EDGE } from '../utils/visualSummaryPdf'

const profile = { id: 'p', name: '', provider: 'openai' as const, model: 'summary-model', apiKey: 'test-key', baseUrl: 'https://llm.example/v1', temperature: 0.2, maxTokens: 0, topK: 0, systemPrompt: '' }
const originalDb = window.db
afterEach(() => {
  window.db = originalDb
  vi.unstubAllGlobals()
})

it('extracts and renders a PDF figure, publishes both reports and reuses the saved result after store recreation', async () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 0)
  db.prepare("INSERT INTO documents(id,knowledge_base_id,source_name,source_hash,added_at,type,source_size,updated_at) VALUES (?,?,?,?,?,'pdf',0,0)").run('source', 'kb', 'paper.pdf', 'a'.repeat(64), 0)
  const repository = createDocumentSummaryRepository(db)
  const abstracts = createPaperAbstractRepository(db)
  const pdf = Buffer.from(examplePaper()).toString('base64')
  const createElement = vi.fn(() => createCanvas(1, 1))
  vi.stubGlobal('document', { createElement })
  window.db = {
    ...originalDb,
    document: { ...originalDb.document, readPdfSource: async () => pdf },
    documentSummary: {
      get: async (...args) => repository.get(...args),
      save: async record => repository.save(record),
      saveAsset: async (...args) => repository.saveAsset(...args),
      readAsset: async (...args) => repository.readAsset(...args),
    },
    paperAbstract: {
      get: async id => abstracts.get(id),
      save: async (report, native) => {
        if (!native) throw new Error('缺少结构化摘要')
        return repository.publish(report, native)
      },
    },
  }
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    expect(url).toBe('https://llm.example/v1/chat/completions')
    const parts = JSON.parse(init.body).messages[1].content
    expect(parts[0].text).toContain('We compare both groups')
    expect(parts[0].text).toContain('This page contains no illustrations.')
    expect(JSON.stringify(parts)).not.toContain('assetId')
    expect(JSON.stringify(parts)).not.toContain(pdf)
    const { objects } = JSON.parse(parts[0].text.split('\n')[1])
    expect(objects).toMatchObject([{ id: 'F1', kind: 'figure', page: 1, availability: 'inline', mentionPages: [1] }])
    expect(parts.filter((part: { type: string }) => part.type === 'image_url')).toHaveLength(2)
    expect(repository.exportBackup().assets).toHaveLength(0)
    const content = '两组对比。\n\n> \\[x^2\\]\n\n`\\(literal\\)`\n\n![图 1](figure:F1)'
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
      { headers: { 'Content-Type': 'application/json' } })
  }))
  try {
    setActivePinia(createPinia())
    const result = await useVisualSummaryStore().generatePaper('source', profile)
    const materials = repository.get('paper', 'source', 'materials')!
    expect(materials.payload).not.toContain('data:image')
    const { pages, objects } = JSON.parse(materials.payload)
    const report = JSON.parse(repository.get('paper', 'source', 'report')!.payload)
    expect(report).toMatchObject({ content: result.content, sourceHash: materials.sourceHash, objectAssets: [{ id: 'F1' }] })
    expect(abstracts.get('source')).toMatchObject({ content: result.content, truncated: false })
    expect(JSON.parse(repository.get('paper', 'source', 'task')!.payload).phase).toBe('completed')
    const [{ assetId }] = report.objectAssets
    expect(pages).not.toContainEqual(expect.objectContaining({ assetId }))
    expect(result.content).toContain('](asset:' + assetId + ')')
    expect(result.content).toContain('Comparison of two groups.')
    expect(result.content).toContain(evidenceHref('source', 0, objects[0].box))
    expect(result.content).toContain('> \\[x^2\\]')
    expect(result.content).toContain('`\\(literal\\)`')
    const backup = repository.exportBackup()
    expect(backup.assets.map(asset => asset.id)).toEqual([assetId])
    expect(materials.payload).not.toContain('This page contains no illustrations.')
    expect(pages).toHaveLength(2)
    validateDocumentSummaryBackup(backup)
    const data = repository.readAsset(assetId, 'source')!
    const { data: pixels, info: { width, height } } = await sharp(Buffer.from(data.split(',')[1], 'base64'))
      .greyscale().raw().toBuffer({ resolveWithObject: true })
    expect(width).toBeGreaterThan(MULTIMODAL_PDF_LONG_EDGE)
    expect(width).toBeGreaterThan(height)
    // The high-resolution crop must contain both dark panels and the white gap between them.
    const row = Math.floor(height / 3) * width
    expect(pixels[row + Math.floor(width / 4)]).toBeLessThan(100)
    expect(pixels[row + Math.floor(width / 2)]).toBeGreaterThan(240)
    expect(pixels[row + Math.floor(width * 3 / 4)]).toBeLessThan(100)
    setActivePinia(createPinia())
    createElement.mockClear()
    const reloaded = await useVisualSummaryStore().generatePaper('source', profile)
    expect(reloaded.content).toBe(result.content)
    expect(fetch).toHaveBeenCalledOnce()
    expect(createElement).not.toHaveBeenCalled()
  } finally { db.close() }
}, 20_000)
