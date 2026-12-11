// @vitest-environment node
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSummaryTaskRegistry, webSummaryAssetId, type CandidateAsset } from '../../electron/webSummaryTasks'

const registries: WebSummaryTaskRegistry[] = []
const source = {
  sourceUrl: 'https://example.org/article',
  sourceTitle: 'Article',
  sourceHash: 'a'.repeat(64),
  sourceReadAt: 10,
}

async function candidate(summaryId: string, color: string, materialId: string): Promise<CandidateAsset> {
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: color } }).png().toBuffer()
  return { id: webSummaryAssetId(summaryId, 'image/png', bytes), materialId, mime: 'image/png', bytes }
}

afterEach(() => {
  vi.useRealTimers()
  for (const registry of registries.splice(0)) registry.clear()
})

describe('transient webpage summary task registry', () => {
  it('returns only referenced candidates and releases every unreferenced buffer', async () => {
    const registry = new WebSummaryTaskRegistry()
    registries.push(registry)
    const used = await candidate('summary-1', '#ff0000', 'picture-1')
    const unused = await candidate('summary-1', '#0000ff', 'picture-2')
    const unusedBytes = unused.bytes
    const taskId = registry.create('summary-1', 'page-1', source, [used, unused])

    const result = registry.consume(taskId, { id: 'summary-1', pageId: 'page-1', ...source }, `![figure](asset:${used.id})`)
    expect(result.assets).toEqual([used])
    expect(result.source).toEqual(source)
    expect(used.bytes.some(byte => byte !== 0)).toBe(true)
    expect(unusedBytes.every(byte => byte === 0)).toBe(true)
    expect(registry.size).toBe(0)
  })

  it.each([
    ['unknown', 'f'.repeat(64)],
    ['malformed', 'not-an-id'],
  ])('rejects %s references and releases all candidates', async (_label, reference) => {
    const registry = new WebSummaryTaskRegistry()
    registries.push(registry)
    const asset = await candidate('summary-1', '#ffffff', 'picture-1')
    const bytes = asset.bytes
    const taskId = registry.create('summary-1', 'page-1', source, [asset])

    expect(() => registry.consume(taskId, { id: 'summary-1', pageId: 'page-1', ...source }, `![x](asset:${reference})`)).toThrow('素材')
    expect(bytes.every(byte => byte === 0)).toBe(true)
    expect(registry.size).toBe(0)
  })

  it('rejects cross-summary consumption while preserving the original task', async () => {
    const registry = new WebSummaryTaskRegistry()
    registries.push(registry)
    const asset = await candidate('summary-1', '#ffffff', 'picture-1')
    const bytes = asset.bytes
    const taskId = registry.create('summary-1', 'page-1', source, [asset])
    expect(() => registry.consume(taskId, { id: 'summary-2', pageId: 'page-1', ...source }, '')).toThrow('不匹配')
    expect(bytes.some(byte => byte !== 0)).toBe(true)
    expect(registry.consume(taskId, { id: 'summary-1', pageId: 'page-1', ...source }, '').assets).toEqual([])
    expect(bytes.every(byte => byte === 0)).toBe(true)
  })

  it('releases tasks on cancellation, page deletion, clear, and expiry', async () => {
    vi.useFakeTimers()
    const registry = new WebSummaryTaskRegistry(100)
    registries.push(registry)
    const cancel = await candidate('cancel', '#ffffff', 'picture-1')
    const page = await candidate('page', '#ffffff', 'picture-1')
    const expiry = await candidate('expiry', '#ffffff', 'picture-1')
    const cancelTask = registry.create('cancel', 'page-1', source, [cancel])
    registry.create('page', 'page-2', source, [page])
    registry.create('expiry', 'page-3', source, [expiry])
    registry.cancel(cancelTask)
    registry.cancelPage('page-2')
    expect(cancel.bytes.every(byte => byte === 0)).toBe(true)
    expect(page.bytes.every(byte => byte === 0)).toBe(true)
    expect(registry.size).toBe(1)
    await vi.advanceTimersByTimeAsync(101)
    expect(expiry.bytes.every(byte => byte === 0)).toBe(true)
    expect(registry.size).toBe(0)
  })
  it('keeps tasks through a 15-minute request and only accepts rendered image tokens', async () => {
    const used = await candidate('summary', '#ff0000', 'picture-1')
    const unused = await candidate('summary', '#0000ff', 'picture-2')
    vi.useFakeTimers()
    const registry = new WebSummaryTaskRegistry()
    registries.push(registry)
    const task = registry.create('summary', 'page', source, [used, unused])
    vi.advanceTimersByTime(15 * 60_000)
    const report = [
      '![chart][ref]', '', `[ref]: asset:${used.id}`, '',
      '\`![inline](asset:' + unused.id + ')\`', '~~~', '![fenced](asset:unknown)', '~~~',
      'Also plain asset:text and [a link](asset:other).',
    ].join('\n')
    expect(registry.consume(task, { id: 'summary', pageId: 'page', ...source }, report).assets.map(asset => asset.id)).toEqual([used.id])
    expect(unused.bytes.every(byte => byte === 0)).toBe(true)
  })
})
