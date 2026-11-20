// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const environment = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.userData } }))

import {
  clearAll,
  exportAll,
  getWebQaRepository,
  getWebSummaryRepository,
  importAll,
  initDb,
} from '../../electron/db'
import { MAX_WEB_SUMMARY_BACKUP_ASSET_BYTES, normalizeBackupToVersion3 } from '../../electron/db/backupValidation'

const root = mkdtempSync(join(tmpdir(), 'papermind-live-web-backup-'))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=', 'base64')
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const assetId = (summaryId: string, mime: string, bytes: Buffer) => createHash('sha256')
  .update(summaryId).update('\0').update(mime).update('\0').update(bytes).digest('hex')

function syntheticPng(byteLength: number, width = 1, height = 1) {
  const result = Buffer.alloc(Math.max(24, byteLength))
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(result)
  result.writeUInt32BE(width, 16)
  result.writeUInt32BE(height, 20)
  return result
}

function emptyV2(): any {
  return {
    version: 2,
    exportedAt: 1,
    knowledgeBases: [],
    documents: [],
    resources: [],
    conversations: [],
    highlights: [],
    documentIndexes: [],
    documentTrees: [],
    documentAbstracts: [],
    docling: { parses: [], assets: [] },
    documentSummary: { records: [], assets: [] },
    webQa: { pages: [], snapshots: [], sessions: [], messages: [] },
    settings: [],
  }
}

async function seedLiveRecords() {
  const qa = getWebQaRepository()
  const page = qa.upsertPage({
    entryUrl: 'https://example.org/论文',
    lastFinalUrl: 'https://example.org/%E8%AE%BA%E6%96%87?rendered=1',
    title: '公式与中文',
    openedAt: 10,
  })
  const statuses = ['completed', 'failed', 'cancelled', 'interrupted', 'streaming'] as const
  for (let index = 0; index < statuses.length; index++) {
    const sessionId = `session-${index}`
    const assistantId = `answer-${index}`
    qa.createSession({
      sessionId,
      pageId: page.id,
      questionId: `question-${index}`,
      assistantId,
      question: `问题 ${index}`,
      modelId: 'model-a',
      createdAt: 20 + index * 2,
      source: {
        sourceUrl: `https://example.org/article?turn=${index}`,
        sourceTitle: `读取标题 ${index}`,
        sourceHash: String(index + 1).repeat(64),
        sourceReadAt: 19 + index * 2,
      },
    })
    qa.updateMessage(assistantId, {
      content: statuses[index] === 'completed' ? '完整回答' : '部分回答',
      status: statuses[index],
      error: statuses[index] === 'completed' || statuses[index] === 'streaming' ? '' : `状态 ${statuses[index]}`,
    })
  }
  const summaries = getWebSummaryRepository()
  const referenced = assetId('summary-image', 'image/png', png)
  await summaries.saveCompleted({
    summary: {
      id: 'summary-image',
      pageId: page.id,
      content: `# 历史摘要\n\n![图](asset:${referenced})`,
      status: 'completed',
      error: '',
      modelId: 'summary-model',
      truncated: false,
      sourceUrl: 'https://example.org/article?summary=1',
      sourceTitle: '摘要来源',
      sourceHash: 'a'.repeat(64),
      sourceReadAt: 40,
      createdAt: 41,
      updatedAt: 42,
    },
    assets: [
      { id: referenced, mime: 'image/png', bytes: png },
      { id: assetId('summary-image', 'image/png', Buffer.from(png).fill(0, 60, 61)), mime: 'image/png', bytes: Buffer.from(png).fill(0, 60, 61) },
    ],
  })
  await summaries.saveCompleted({
    summary: {
      id: 'summary-text',
      pageId: page.id,
      content: '# 第二份摘要',
      status: 'completed',
      error: '',
      modelId: 'summary-model',
      truncated: true,
      sourceUrl: 'https://example.org/article?summary=2',
      sourceTitle: '第二次读取',
      sourceHash: 'b'.repeat(64),
      sourceReadAt: 50,
      createdAt: 51,
      updatedAt: 52,
    },
    assets: [],
  })
  return page.id
}

beforeEach(() => {
  environment.userData = mkdtempSync(join(root, 'data-'))
  initDb()
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('version 3 live webpage backup', () => {
  it('round-trips pages, all QA states, historical summaries, and only referenced assets', async () => {
    const pageId = await seedLiveRecords()

    const backup = exportAll() as any
    expect(backup.version).toBe(3)
    expect(backup.liveWeb.pages).toHaveLength(1)
    expect(backup.liveWeb.sessions).toHaveLength(5)
    expect(backup.liveWeb.messages.filter((message: any) => message.role === 'assistant').map((message: any) => message.status))
      .toEqual(expect.arrayContaining(['completed', 'failed', 'cancelled', 'interrupted', 'streaming']))
    expect(backup.liveWeb.summaries).toHaveLength(2)
    expect(backup.liveWeb.summaryAssets).toHaveLength(1)
    const serialized = JSON.stringify(backup)
    for (const forbidden of ['archiveMhtml', 'visualPdf', 'previewJson', 'web_snapshots', 'Cookie', 'render-cache']) {
      expect(serialized).not.toContain(forbidden)
    }
    expect(serialized).not.toContain('<html')

    clearAll()
    importAll(backup)
    const restored = exportAll() as any
    const interrupted = backup.liveWeb.messages.find((message: any) => message.status === 'streaming')
    Object.assign(interrupted, { status: 'interrupted', error: '上次生成未完成，请重试。' })
    expect(restored.liveWeb).toEqual(backup.liveWeb)
    expect(getWebQaRepository().getPage(pageId)?.title).toBe('公式与中文')
  })

  it('normalizes a legacy snapshot backup without retaining snapshot bytes', () => {
    const html = '<html><main>旧正文</main></html>'
    const oldAsset = createHash('sha256').update('web').update('\0').update('snap-1').update('\0')
      .update('image/png').update('\0').update(png).digest('hex')
    const legacy = emptyV2()
    legacy.webQa = {
      pages: [{ id: 'page-1', canonicalUrl: 'https://example.org/article', title: '旧网页', createdAt: 1, lastOpenedAt: 3 }],
      snapshots: [{
        id: 'snap-1', pageId: 'page-1', finalUrl: 'https://example.org/article', title: '旧读取',
        html, capturedAt: 2, contentHash: hash(html), byteLength: Buffer.byteLength(html), lastSeenAt: 3,
        preview: { blocks: [], truncated: false }, archiveMhtml: Buffer.from('private cache').toString('base64'),
      }],
      sessions: [{ id: 'session-1', snapshotId: 'snap-1', createdAt: 4, updatedAt: 5 }],
      messages: [
        { id: 'q-1', sessionId: 'session-1', role: 'user', content: '旧问题', status: 'completed', error: '', modelId: '', createdAt: 4 },
        { id: 'a-1', sessionId: 'session-1', role: 'assistant', content: '旧回答', status: 'completed', error: '', modelId: 'model', createdAt: 5 },
      ],
    }
    legacy.documentSummary = {
      records: [{
        kind: 'web', sourceId: 'snap-1', slot: 'report', sourceHash: hash(html), updatedAt: 7,
        payload: JSON.stringify({ content: `# 旧摘要\n\n![图](asset:${oldAsset})`, truncated: false, model: 'summary-model', createdAt: 6 }),
      }],
      assets: [{ id: oldAsset, kind: 'web', sourceId: 'snap-1', data: `data:image/png;base64,${png.toString('base64')}` }],
    }

    for (const version of [1, 2]) {
      const tail = structuredClone(legacy)
      tail.version = version
      tail.webQa.messages.pop()
      expect(normalizeBackupToVersion3(tail).liveWeb.messages.at(-1)).toMatchObject({
        role: 'assistant', status: 'interrupted', sessionId: 'session-1',
      })
      tail.webQa.messages = [legacy.webQa.messages[1]]
      expect(() => normalizeBackupToVersion3(tail)).toThrow('配对')
    }
    const normalized = normalizeBackupToVersion3(legacy)

    expect(normalized.liveWeb.pages).toEqual([expect.objectContaining({ id: 'page-1', entryUrl: 'https://example.org/article' })])
    expect(normalized.liveWeb.messages[0]).toEqual(expect.objectContaining({
      sourceUrl: 'https://example.org/article',
      sourceTitle: '旧读取',
      sourceHash: hash(html),
      sourceReadAt: 2,
    }))
    expect(normalized.liveWeb.summaries).toHaveLength(1)
    expect(normalized.liveWeb.summaryAssets).toHaveLength(1)
    expect(JSON.stringify(normalized)).not.toMatch(/旧正文|archiveMhtml|private cache/)
  })

  it('rejects invalid live-web graphs before replacing existing data', async () => {
    await seedLiveRecords()
    const original = exportAll() as any
    const mutations: Array<(backup: any) => void> = [
      backup => { backup.liveWeb = {} },
      ...['pages', 'sessions', 'messages', 'summaries', 'summaryAssets'].map(field =>
        (backup: any) => { delete backup.liveWeb[field] }),
      backup => { backup.liveWeb.messages.reverse() },
      backup => { backup.liveWeb.messages.pop() },
      backup => { backup.liveWeb.messages.shift() },
      backup => { backup.liveWeb.pages[0].entryUrl = 'http://insecure.example.org' },
      backup => { backup.liveWeb.messages.find((message: any) => message.role === 'user').sourceHash = 'bad' },
      backup => { backup.liveWeb.messages[0].sourceReadAt = -1 },
      backup => { backup.liveWeb.sessions[0].pageId = 'missing-page' },
      backup => { backup.liveWeb.summaries[0].pageId = 'missing-page' },
      backup => { backup.liveWeb.messages.find((message: any) => message.role === 'assistant').sourceUrl = 'https://example.org/leak' },
      backup => { backup.liveWeb.summaries[0].content += `\n![unknown](asset:${'f'.repeat(64)})` },
      backup => { backup.liveWeb.summaryAssets[0].mime = 'image/jpeg' },
    ]

    for (const mutate of mutations) {
      const invalid = structuredClone(original)
      mutate(invalid)
      expect(() => importAll(invalid)).toThrow()
      expect((exportAll() as any).liveWeb).toEqual(original.liveWeb)
    }
  })

  it('rejects pixel bombs and aggregate summary-asset budget overflow', async () => {
    await seedLiveRecords()
    const original = exportAll() as any
    const pixelBomb = structuredClone(original)
    const hugePixels = syntheticPng(24, 5000, 5000)
    const bombId = assetId('summary-image', 'image/png', hugePixels)
    pixelBomb.liveWeb.summaries.find((summary: any) => summary.id === 'summary-image').content = `![bomb](asset:${bombId})`
    pixelBomb.liveWeb.summaryAssets = [{
      id: bombId, summaryId: 'summary-image', mime: 'image/png', data: hugePixels.toString('base64'),
    }]
    expect(() => normalizeBackupToVersion3(pixelBomb)).toThrow(/pixels/)

    const overBudget = structuredClone(original)
    const each = Math.floor(MAX_WEB_SUMMARY_BACKUP_ASSET_BYTES / 5) + 1
    const assets = [1, 2, 3, 4, 5].map(marker => {
      const bytes = syntheticPng(each)
      bytes[25] = marker
      return { bytes, id: assetId('summary-image', 'image/png', bytes) }
    })
    overBudget.liveWeb.summaries.find((summary: any) => summary.id === 'summary-image').content =
      assets.map(asset => `![large](asset:${asset.id})`).join('\n')
    overBudget.liveWeb.summaryAssets = assets.map(asset => ({
      id: asset.id, summaryId: 'summary-image', mime: 'image/png', data: asset.bytes.toString('base64'),
    }))
    expect(() => normalizeBackupToVersion3(overBudget)).toThrow(/总大小/)
    const second = overBudget.liveWeb.summaries.find((row: any) => row.id === 'summary-text')
    const last = overBudget.liveWeb.summaryAssets.at(-1)
    const previousId = last.id
    last.summaryId = second.id
    last.id = assetId(second.id, 'image/png', assets.at(-1)!.bytes)
    second.content = `![last](asset:${last.id})`
    overBudget.liveWeb.summaries.find((row: any) => row.id === 'summary-image').content =
      overBudget.liveWeb.summaries.find((row: any) => row.id === 'summary-image').content.replace(`![large](asset:${previousId})`, '')
    expect(normalizeBackupToVersion3(overBudget).liveWeb.summaryAssets).toHaveLength(5)
    expect(() => normalizeBackupToVersion3(overBudget, MAX_WEB_SUMMARY_BACKUP_ASSET_BYTES)).toThrow('1 GiB')
  })
  it('interrupts orphaned generations on startup and after restore', async () => {
    const pageId = await seedLiveRecords()
    const summary = getWebSummaryRepository().listByPage(pageId)[0]
    getWebSummaryRepository().start({ id: 'orphan', pageId, modelId: 'm', source: summary, createdAt: 2 })
    const active = exportAll()
    initDb()
    expect(getWebSummaryRepository().get('orphan')?.status).toBe('interrupted')
    expect(getWebQaRepository().getSession('session-4')?.messages.at(-1)?.status).toBe('interrupted')
    importAll(active)
    expect(getWebSummaryRepository().get('orphan')?.status).toBe('interrupted')
  })
})
