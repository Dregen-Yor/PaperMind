// @vitest-environment node
import { createLiveWebQaRepository } from '../../electron/db/webQa'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LIVE_WEB_SCHEMA } from '../../electron/db/schema'
import { createWebSummaryRepository } from '../../electron/db/webSummary'
import type { WebSummaryRecord } from '../types/webSummary'

let db: Database.Database

function assetId(summaryId: string, mime: string, bytes: Buffer) {
  return createHash('sha256').update(summaryId).update('\0').update(mime).update('\0').update(bytes).digest('hex')
}

function summary(id = 'summary-1', content = '# Summary'): WebSummaryRecord {
  return {
    id,
    pageId: 'page-1',
    content,
    status: 'completed',
    error: '',
    modelId: 'model-1',
    truncated: false,
    sourceUrl: 'https://example.org/article',
    sourceTitle: 'Article',
    sourceHash: 'a'.repeat(64),
    sourceReadAt: 10,
    createdAt: 11,
    updatedAt: 12,
  }
}

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`CREATE TABLE papermind_schema_versions (
    domain TEXT PRIMARY KEY,
    version INTEGER NOT NULL
  );${LIVE_WEB_SCHEMA}`)
  db.prepare(`INSERT INTO web_pages
    (id,entry_url,last_final_url,title,created_at,last_opened_at) VALUES (?,?,?,?,?,?)`)
    .run('page-1', 'https://example.org/article', 'https://example.org/article', 'Article', 1, 1)
})

afterEach(() => db.close())

describe('historical webpage summary repository', () => {
  it('atomically persists only assets referenced by completed Markdown', async () => {
    const repo = createWebSummaryRepository(db)
    const first = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff0000' } }).png().toBuffer()
    const second = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#0000ff' } }).png().toBuffer()
    const firstId = assetId('summary-1', 'image/png', first)
    const secondId = assetId('summary-1', 'image/png', second)

    await repo.saveCompleted({
      summary: summary('summary-1', `# Summary\n\n![figure](asset:${firstId})`),
      assets: [
        { id: firstId, mime: 'image/png', bytes: first },
        { id: secondId, mime: 'image/png', bytes: second },
      ],
    })

    expect(repo.listByPage('page-1')).toHaveLength(1)
    expect(repo.get('summary-1')).toEqual(summary('summary-1', `# Summary\n\n![figure](asset:${firstId})`))
    expect(repo.readAsset(firstId, 'summary-1')).toBe(`data:image/png;base64,${first.toString('base64')}`)
    expect(repo.readAsset(firstId, 'other-summary')).toBeNull()
    expect(repo.readAsset(secondId, 'summary-1')).toBeNull()
  })

  it.each([
    ['unknown reference', 'f'.repeat(64)],
    ['cross-summary reference', 'cross-summary'],
  ])('rejects %s without leaving a summary row', async (_label, mode) => {
    const repo = createWebSummaryRepository(db)
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#ffffff' } }).png().toBuffer()
    const id = mode === 'cross-summary'
      ? assetId('another-summary', 'image/png', bytes)
      : mode

    await expect(repo.saveCompleted({
      summary: summary('summary-1', `![figure](asset:${id})`),
      assets: [{ id, mime: 'image/png', bytes }],
    })).rejects.toThrow('素材')
    expect(db.prepare('SELECT COUNT(*) count FROM web_summaries').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) count FROM web_summary_assets').get()).toEqual({ count: 0 })
  })

  it('rejects invalid signatures, pixel bombs, and conflicting duplicate IDs', async () => {
    const repo = createWebSummaryRepository(db)
    const invalid = Buffer.from('not-a-png')
    const invalidId = assetId('invalid-summary', 'image/png', invalid)
    await expect(repo.saveCompleted({
      summary: summary('invalid-summary', `![x](asset:${invalidId})`),
      assets: [{ id: invalidId, mime: 'image/png', bytes: invalid }],
    })).rejects.toThrow('素材')

    const huge = await sharp({ create: { width: 5000, height: 5000, channels: 3, background: '#ffffff' } }).png().toBuffer()
    const hugeId = assetId('huge-summary', 'image/png', huge)
    await expect(repo.saveCompleted({
      summary: summary('huge-summary', `![x](asset:${hugeId})`),
      assets: [{ id: hugeId, mime: 'image/png', bytes: huge }],
    })).rejects.toThrow('像素')

    const valid = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#ffffff' } }).png().toBuffer()
    const duplicateId = assetId('duplicate-summary', 'image/png', valid)
    await expect(repo.saveCompleted({
      summary: summary('duplicate-summary', `![x](asset:${duplicateId})`),
      assets: [
        { id: duplicateId, mime: 'image/png', bytes: valid },
        { id: duplicateId, mime: 'image/png', bytes: Buffer.from(valid).fill(0, 0, 1) },
      ],
    })).rejects.toThrow('重复')
    expect(db.prepare('SELECT COUNT(*) count FROM web_summaries').get()).toEqual({ count: 0 })
  })

  it('rolls back the summary when inserting a validated asset fails', async () => {
    const repo = createWebSummaryRepository(db)
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#ffffff' } }).png().toBuffer()
    const id = assetId('summary-1', 'image/png', bytes)
    db.exec(`CREATE TRIGGER reject_web_asset BEFORE INSERT ON web_summary_assets
      BEGIN SELECT RAISE(ABORT, 'asset insert failed'); END`)

    await expect(repo.saveCompleted({
      summary: summary('summary-1', `![x](asset:${id})`),
      assets: [{ id, mime: 'image/png', bytes }],
    })).rejects.toThrow('asset insert failed')
    expect(db.prepare('SELECT COUNT(*) count FROM web_summaries').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) count FROM web_summary_assets').get()).toEqual({ count: 0 })
  })

  it('tracks lifecycle states, interrupts unfinished work, and keeps completed rows immutable', () => {
    const repo = createWebSummaryRepository(db)
    repo.start({
      id: 'running', pageId: 'page-1', modelId: 'model-1', createdAt: 20,
      source: {
        sourceUrl: 'https://example.org/article', sourceTitle: 'Article',
        sourceHash: 'b'.repeat(64), sourceReadAt: 19,
      },
    })
    repo.interruptRunning(21)
    expect(repo.get('running')).toMatchObject({ status: 'interrupted', updatedAt: 21 })
    expect(() => repo.fail('running', 'network error', 22)).toThrow('结束')
    expect(repo.get('running')?.status).toBe('interrupted')

    db.prepare(`INSERT INTO web_summaries
      (id,page_id,content,status,error,model_id,truncated,source_url,source_title,source_hash,source_read_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'done', 'page-1', 'Done', 'completed', '', 'model', 0,
      'https://example.org/article', 'Article', 'c'.repeat(64), 1, 1, 1,
    )
    expect(() => repo.fail('done', 'late failure', 30)).toThrow('完成')
  })

  it('completes a started summary and its referenced assets in one transaction', async () => {
    const repo = createWebSummaryRepository(db)
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#00ff00' } }).png().toBuffer()
    const id = assetId('running', 'image/png', bytes)
    repo.start({
      id: 'running', pageId: 'page-1', modelId: 'model-1', createdAt: 20,
      source: {
        sourceUrl: 'https://example.org/article', sourceTitle: 'Article',
        sourceHash: 'b'.repeat(64), sourceReadAt: 19,
      },
    })

    await repo.complete({
      id: 'running', taskId: 'task-1', content: `![x](asset:${id})`,
      truncated: false, updatedAt: 21,
    }, [{ id, mime: 'image/png', bytes }])

    expect(repo.get('running')).toMatchObject({ status: 'completed', updatedAt: 21 })
    expect(repo.readAsset(id, 'running')).toBe(`data:image/png;base64,${bytes.toString('base64')}`)
  })
})

it('displays a matching historical title only for placeholders without changing the stored page', async () => {
  const pages = createLiveWebQaRepository(db)
  await createWebSummaryRepository(db).saveCompleted({ summary: { ...summary(), sourceTitle: '历史标题' }, assets: [] })
  expect(pages.getPage('page-1')?.title).toBe('Article')
  db.exec('UPDATE web_pages SET title=entry_url')
  expect(pages.listPages()[0].title).toBe('历史标题')
  db.exec("UPDATE web_pages SET last_final_url='https://example.org/other'")
  expect(pages.getPage('page-1')?.title).toBe(summary().sourceUrl)
})
