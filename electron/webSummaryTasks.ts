import { webSummaryAssetReferences } from '../src/utils/webSummaryAssets'
import { createHash, randomUUID } from 'node:crypto'
import type { WebSourceMetadata } from '../src/types/webPreview'
import type { WebSummaryAssetMime } from '../src/types/webSummary'
import { normalizeWebEntryUrl } from '../src/utils/webPageUrl'

const MAX_ASSET_BYTES = 12 * 1024 * 1024
const DEFAULT_TTL_MS = 16 * 60_000

export interface CandidateAsset {
  id: string
  materialId: string
  mime: WebSummaryAssetMime
  bytes: Buffer
}

export interface ValidatedSummaryAssets {
  pageId: string
  source: WebSourceMetadata
  assets: CandidateAsset[]
}

type Task = {
  summaryId: string
  pageId: string
  source: WebSourceMetadata
  candidates: CandidateAsset[]
  onExpire?: () => void
  timer: ReturnType<typeof setTimeout>
}

export function webSummaryAssetId(summaryId: string, mime: WebSummaryAssetMime, bytes: Buffer): string {
  return createHash('sha256').update(summaryId).update('\0').update(mime).update('\0').update(bytes).digest('hex')
}

function validSignature(mime: WebSummaryAssetMime, bytes: Buffer): boolean {
  if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if (mime === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
  return bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
}

function release(candidates: CandidateAsset[]) {
  for (const candidate of candidates) candidate.bytes.fill(0)
  candidates.length = 0
}

export class WebSummaryTaskRegistry {
  private readonly preparations = new Map<string, { pageId: string; controller: AbortController }>()
  private readonly tasks = new Map<string, Task>()

  constructor(private readonly ttlMs = DEFAULT_TTL_MS) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('网页摘要任务过期时间无效')
  }

  get size() { return this.tasks.size }

  async prepare<T>(summaryId: string, pageId: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.preparations.has(summaryId) || [...this.tasks.values()].some(task => task.summaryId === summaryId)) {
      throw new Error('网页摘要任务已存在')
    }
    const controller = new AbortController()
    this.preparations.set(summaryId, { pageId, controller })
    try { return await run(controller.signal) }
    finally { this.preparations.delete(summaryId) }
  }

  create(summaryId: string, pageId: string, source: WebSourceMetadata,
    candidates: CandidateAsset[]): string {
    if (!/^[\w-]{1,128}$/.test(summaryId) || !/^[\w-]{1,128}$/.test(pageId)
      || !source || typeof source.sourceUrl !== 'string' || typeof source.sourceTitle !== 'string'
      || !/^[a-f\d]{64}$/i.test(source.sourceHash) || !Number.isSafeInteger(source.sourceReadAt)) {
      release(candidates)
      throw new Error('网页摘要任务无效')
    }
    try { normalizeWebEntryUrl(source.sourceUrl) }
    catch (error) { release(candidates); throw error }
    const ids = new Set<string>()
    try {
      for (const candidate of candidates) {
        const id = candidate?.id.toLowerCase()
        if (!candidate || ids.has(id) || !/^[a-f\d]{64}$/i.test(candidate.id)
          || !candidate.materialId || !Buffer.isBuffer(candidate.bytes) || !candidate.bytes.length
          || candidate.bytes.length > MAX_ASSET_BYTES || !validSignature(candidate.mime, candidate.bytes)
          || webSummaryAssetId(summaryId, candidate.mime, candidate.bytes) !== candidate.id.toLowerCase()) {
          throw new Error('网页摘要候选素材无效')
        }
        ids.add(id)
      }
    } catch (error) {
      release(candidates)
      throw error
    }
    const taskId = randomUUID()
    const timer = setTimeout(() => {
      const task = this.tasks.get(taskId)
      try { task?.onExpire?.() }
      catch (error) { console.error('网页摘要过期状态保存失败', error) }
      finally { this.cancel(taskId) }
    }, this.ttlMs)
    timer.unref?.()
    this.tasks.set(taskId, {
      summaryId, pageId, source: { ...source }, candidates, timer,
    })
    return taskId
  }

  requireOwner(taskId: string, owner: WebSourceMetadata & { id: string; pageId: string }) {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error('网页摘要临时任务已失效，请重新生成')
    if (task.summaryId !== owner.id || task.pageId !== owner.pageId || task.source.sourceUrl !== owner.sourceUrl
      || task.source.sourceTitle !== owner.sourceTitle || task.source.sourceHash !== owner.sourceHash
      || task.source.sourceReadAt !== owner.sourceReadAt) throw new Error('网页摘要来源与任务不匹配')
    return task
  }

  consume(taskId: string, owner: WebSourceMetadata & { id: string; pageId: string }, markdown: string): ValidatedSummaryAssets {
    const task = this.requireOwner(taskId, owner)
    const summaryId = owner.id
    this.tasks.delete(taskId)
    clearTimeout(task.timer)
    const transferred: CandidateAsset[] = []
    try {
      const referenced = webSummaryAssetReferences(markdown)
      const byId = new Map(task.candidates.map(candidate => [candidate.id.toLowerCase(), candidate]))
      for (const id of referenced) {
        const candidate = byId.get(id)
        if (!candidate || webSummaryAssetId(summaryId, candidate.mime, candidate.bytes) !== id
          || !validSignature(candidate.mime, candidate.bytes)) {
          throw new Error('网页摘要引用了未知或无效素材')
        }
        transferred.push(candidate)
      }
      const transferredIds = new Set(transferred.map(candidate => candidate.id))
      release(task.candidates.filter(candidate => !transferredIds.has(candidate.id)))
      task.candidates.length = 0
      return { pageId: task.pageId, source: { ...task.source }, assets: transferred }
    } catch (error) {
      release(task.candidates)
      release(transferred)
      throw error
    }
  }

  cancel(taskId: string): void {
    const task = this.tasks.get(taskId)
    if (!task) return
    this.tasks.delete(taskId)
    clearTimeout(task.timer)
    release(task.candidates)
  }

  cancelSummary(summaryId: string): boolean {
    const preparation = this.preparations.get(summaryId)
    preparation?.controller.abort(new Error('摘要任务已取消'))
    for (const [taskId, task] of this.tasks) if (task.summaryId === summaryId) this.cancel(taskId)
    return !!preparation
  }

  cancelPage(pageId: string): void {
    for (const run of this.preparations.values()) if (run.pageId === pageId) run.controller.abort(new Error('摘要任务已取消'))
    for (const [taskId, task] of this.tasks) if (task.pageId === pageId) this.cancel(taskId)
  }

  clear(): void {
    for (const run of this.preparations.values()) run.controller.abort(new Error('摘要任务已取消'))
    for (const taskId of [...this.tasks.keys()]) this.cancel(taskId)
  }
}

export const webSummaryTaskRegistry = new WebSummaryTaskRegistry()
