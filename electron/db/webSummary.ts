import { webSummaryAssetReferences, WEB_SUMMARY_TOTAL_ASSET_LIMIT } from '../../src/utils/webSummaryAssets'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import type {
  WebSummaryAssetMime,
  WebSummaryBackup,
  WebSummaryCompleteInput,
  WebSummaryRecord,
  WebSummaryStartInput,
  WebSummaryStatus,
} from '../../src/types/webSummary'
import { normalizeWebEntryUrl } from '../../src/utils/webPageUrl'
import type { LiveWebBackup } from '../../src/types/backup'

const MAX_ASSET_BYTES = 12 * 1024 * 1024
const MAX_ASSET_PIXELS = 16_000_000
const statuses = new Set<WebSummaryStatus>([
  'generating', 'completed', 'failed', 'cancelled', 'interrupted',
])
const mimes = new Set<WebSummaryAssetMime>(['image/png', 'image/jpeg', 'image/webp'])
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
const validTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0
const validHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f\d]{64}$/i.test(value)

type SummaryRow = {
  id: string
  page_id: string
  content: string
  status: WebSummaryStatus
  error: string
  model_id: string
  truncated: number
  source_url: string
  source_title: string
  source_hash: string
  source_read_at: number
  created_at: number
  updated_at: number
}

export interface WebSummaryAssetCandidate {
  id: string
  mime: WebSummaryAssetMime
  bytes: Buffer
}

export interface CompletedWebSummaryInput {
  summary: WebSummaryRecord
  assets: WebSummaryAssetCandidate[]
}

const mapSummary = (row: SummaryRow): WebSummaryRecord => ({
  id: row.id,
  pageId: row.page_id,
  content: row.content,
  status: row.status,
  error: row.error,
  modelId: row.model_id,
  truncated: !!row.truncated,
  sourceUrl: row.source_url,
  sourceTitle: row.source_title,
  sourceHash: row.source_hash,
  sourceReadAt: row.source_read_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

function validateSummary(summary: WebSummaryRecord) {
  if (!summary || !validId(summary.id) || !validId(summary.pageId)
    || typeof summary.content !== 'string' || !statuses.has(summary.status)
    || typeof summary.error !== 'string' || typeof summary.modelId !== 'string'
    || !summary.modelId.trim() || typeof summary.truncated !== 'boolean'
    || typeof summary.sourceTitle !== 'string' || !summary.sourceTitle.trim()
    || !validHash(summary.sourceHash) || !validTime(summary.sourceReadAt)
    || !validTime(summary.createdAt) || !validTime(summary.updatedAt)
    || summary.updatedAt < summary.createdAt) {
    throw new Error('网页摘要无效')
  }
  normalizeWebEntryUrl(summary.sourceUrl)
}

function expectedAssetId(summaryId: string, mime: WebSummaryAssetMime, bytes: Buffer): string {
  return createHash('sha256').update(summaryId).update('\0').update(mime).update('\0').update(bytes).digest('hex')
}

async function validateAsset(summaryId: string, asset: WebSummaryAssetCandidate) {
  if (!asset || !validHash(asset.id) || !mimes.has(asset.mime) || !Buffer.isBuffer(asset.bytes)
    || asset.bytes.length === 0 || asset.bytes.length > MAX_ASSET_BYTES) {
    throw new Error('网页摘要素材无效')
  }
  if (expectedAssetId(summaryId, asset.mime, asset.bytes) !== asset.id.toLowerCase()) {
    throw new Error('网页摘要素材不属于当前摘要')
  }
  let metadata: sharp.Metadata
  try {
    metadata = await sharp(asset.bytes, { limitInputPixels: false }).metadata()
  } catch {
    throw new Error('网页摘要素材签名无效')
  }
  const expectedFormat = asset.mime === 'image/jpeg' ? 'jpeg' : asset.mime.slice('image/'.length)
  if (metadata.format !== expectedFormat || !metadata.width || !metadata.height) {
    throw new Error('网页摘要素材签名无效')
  }
  if (metadata.width * metadata.height > MAX_ASSET_PIXELS) {
    throw new Error('网页摘要素材像素超出限制')
  }
}

export function isSameGeneratingSummary(record: WebSummaryRecord | null, expected: WebSummaryRecord): boolean {
  return record?.status === 'generating' && record.id === expected.id && record.pageId === expected.pageId
    && record.createdAt === expected.createdAt && record.modelId === expected.modelId
    && record.sourceUrl === expected.sourceUrl && record.sourceTitle === expected.sourceTitle
    && record.sourceReadAt === expected.sourceReadAt && record.sourceHash === expected.sourceHash
}

export function createWebSummaryRepository(db: Database.Database) {
  const get = (id: string): WebSummaryRecord | null => {
    const row = db.prepare('SELECT * FROM web_summaries WHERE id=?').get(id) as SummaryRow | undefined
    return row ? mapSummary(row) : null
  }

  const listByPage = (pageId: string): WebSummaryRecord[] =>
    (db.prepare(`SELECT * FROM web_summaries WHERE page_id=?
      ORDER BY created_at DESC,id DESC`).all(pageId) as SummaryRow[]).map(mapSummary)

  const insertSummary = (summary: WebSummaryRecord) => {
    db.prepare(`INSERT INTO web_summaries
      (id,page_id,content,status,error,model_id,truncated,source_url,source_title,source_hash,
        source_read_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      summary.id, summary.pageId, summary.content, summary.status, summary.error,
      summary.modelId.trim(), summary.truncated ? 1 : 0, normalizeWebEntryUrl(summary.sourceUrl),
      summary.sourceTitle.trim(), summary.sourceHash.toLowerCase(), summary.sourceReadAt,
      summary.createdAt, summary.updatedAt,
    )
  }

  const start = (input: WebSummaryStartInput): WebSummaryRecord => {
    const record: WebSummaryRecord = {
      id: input.id,
      pageId: input.pageId,
      content: '',
      status: 'generating',
      error: '',
      modelId: input.modelId,
      truncated: false,
      sourceUrl: input.source.sourceUrl,
      sourceTitle: input.source.sourceTitle,
      sourceHash: input.source.sourceHash,
      sourceReadAt: input.source.sourceReadAt,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    }
    validateSummary(record)
    insertSummary(record)
    return get(record.id)!
  }

  const selectAssets = async (summary: WebSummaryRecord, assets: WebSummaryAssetCandidate[]) => {
    const referenced = webSummaryAssetReferences(summary.content)
    const candidates = new Map<string, WebSummaryAssetCandidate>()
    for (const candidate of assets) {
      const id = candidate.id.toLowerCase()
      if (candidates.has(id)) throw new Error('网页摘要素材 ID 重复')
      candidates.set(id, candidate)
    }
    const selected: WebSummaryAssetCandidate[] = []
    for (const id of referenced) {
      const candidate = candidates.get(id)
      if (!candidate) throw new Error('网页摘要引用了未知素材')
      await validateAsset(summary.id, candidate)
      selected.push(candidate)
    }
    if (selected.reduce((sum, asset) => sum + asset.bytes.length, 0) > WEB_SUMMARY_TOTAL_ASSET_LIMIT) throw new Error('网页摘要素材总大小超出限制')
    return selected
  }

  const saveCompleted = async (input: CompletedWebSummaryInput): Promise<WebSummaryRecord> => {
    validateSummary(input.summary)
    if (input.summary.status !== 'completed' || input.summary.error) {
      throw new Error('只能保存已完成的网页摘要')
    }
    const selected = await selectAssets(input.summary, input.assets)
    return db.transaction(() => {
      insertSummary(input.summary)
      const insert = db.prepare(`INSERT INTO web_summary_assets
        (id,summary_id,mime,bytes) VALUES (?,?,?,?)`)
      for (const asset of selected) insert.run(asset.id.toLowerCase(), input.summary.id, asset.mime, asset.bytes)
      return get(input.summary.id)!
    })()
  }

  const complete = async (input: WebSummaryCompleteInput,
    assets: WebSummaryAssetCandidate[]): Promise<WebSummaryRecord> => {
    const current = get(input.id)
    if (!current) throw new Error('网页摘要不存在')
    if (current.status === 'completed') throw new Error('已完成的网页摘要不可修改')
    if (current.status !== 'generating') throw new Error('网页摘要当前不能完成')
    const summary: WebSummaryRecord = {
      ...current,
      content: input.content,
      status: 'completed',
      error: '',
      truncated: input.truncated,
      updatedAt: input.updatedAt,
    }
    validateSummary(summary)
    const selected = await selectAssets(summary, assets)
    return db.transaction(() => {
      if (!isSameGeneratingSummary(get(input.id), current)) throw new Error('网页摘要当前不能完成')
      db.prepare(`UPDATE web_summaries SET content=?,status='completed',error='',truncated=?,updated_at=?
        WHERE id=?`).run(summary.content, summary.truncated ? 1 : 0, summary.updatedAt, summary.id)
      const insert = db.prepare(`INSERT INTO web_summary_assets
        (id,summary_id,mime,bytes) VALUES (?,?,?,?)`)
      for (const asset of selected) insert.run(asset.id.toLowerCase(), summary.id, asset.mime, asset.bytes)
      return get(summary.id)!
    })()
  }

  const transition = (id: string, status: Exclude<WebSummaryStatus, 'generating' | 'completed'>,
    error: string, updatedAt: number): WebSummaryRecord => db.transaction(() => {
    const current = get(id)
    if (!current) throw new Error('网页摘要不存在')
    if (current.status === 'completed') throw new Error('已完成的网页摘要不可修改')
    if (current.status !== 'generating') throw new Error('网页摘要任务已经结束')
    if (!validTime(updatedAt) || updatedAt < current.createdAt || typeof error !== 'string') throw new Error('网页摘要状态无效')
    db.prepare('UPDATE web_summaries SET status=?,error=?,updated_at=? WHERE id=?')
      .run(status, error, updatedAt, id)
    return get(id)!
  })()

  const fail = (id: string, error: string, updatedAt: number) => transition(id, 'failed', error, updatedAt)
  const cancel = (id: string, error: string, updatedAt: number) => transition(id, 'cancelled', error, updatedAt)

  const interruptRunning = (updatedAt: number): number => {
    if (!validTime(updatedAt)) throw new Error('网页摘要状态时间无效')
    return db.prepare(`UPDATE web_summaries SET status='interrupted',
      error=CASE WHEN error='' THEN '应用已重启，请重试。' ELSE error END,updated_at=MAX(created_at,?)
      WHERE status='generating'`).run(updatedAt).changes
  }

  const readAsset = (id: string, summaryId: string): string | null => {
    const row = db.prepare('SELECT mime,bytes FROM web_summary_assets WHERE id=? AND summary_id=?')
      .get(id, summaryId) as { mime: WebSummaryAssetMime; bytes: Buffer } | undefined
    return row ? `data:${row.mime};base64,${row.bytes.toString('base64')}` : null
  }

  const remove = (id: string): void => { db.prepare('DELETE FROM web_summaries WHERE id=?').run(id) }

  const exportBackup = (): WebSummaryBackup => ({
    summaries: (db.prepare('SELECT * FROM web_summaries ORDER BY created_at,id').all() as SummaryRow[])
      .map(mapSummary),
    assets: (db.prepare('SELECT id,summary_id,mime,bytes FROM web_summary_assets ORDER BY id').all() as Array<{
      id: string
      summary_id: string
      mime: WebSummaryAssetMime
      bytes: Buffer
    }>).map(row => ({
      id: row.id,
      summaryId: row.summary_id,
      mime: row.mime,
      data: row.bytes.toString('base64'),
    })),
  })

  const importBackup = async (backup: WebSummaryBackup): Promise<void> => {
    const grouped = new Map<string, WebSummaryAssetCandidate[]>()
    for (const asset of backup.assets) {
      const candidates = grouped.get(asset.summaryId) ?? []
      candidates.push({ id: asset.id, mime: asset.mime, bytes: Buffer.from(asset.data, 'base64') })
      grouped.set(asset.summaryId, candidates)
    }
    for (const summary of backup.summaries) {
      if (summary.status === 'completed') {
        await saveCompleted({ summary, assets: grouped.get(summary.id) ?? [] })
      } else {
        validateSummary(summary)
        insertSummary(summary)
      }
    }
  }

  const importValidatedBackup = (backup: Pick<LiveWebBackup, 'summaries' | 'summaryAssets'>): void => {
    db.transaction(() => {
      db.exec('DELETE FROM web_summary_assets; DELETE FROM web_summaries;')
      for (const summary of backup.summaries) insertSummary(summary)
      const insert = db.prepare(`INSERT INTO web_summary_assets
        (id,summary_id,mime,bytes) VALUES (?,?,?,?)`)
      for (const asset of backup.summaryAssets) {
        insert.run(asset.id, asset.summaryId, asset.mime, Buffer.from(asset.data, 'base64'))
      }
    })()
  }

  return { start, saveCompleted, complete, fail, cancel, listByPage, get,
    readAsset, remove, interruptRunning, exportBackup, importBackup, importValidatedBackup }
}
