// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LLMProfile } from '../../../src/stores/chat'
import type { ParsedSummaryInput } from '../../../src/utils/parsedSummary'
import { MULTIMODAL_PDF_PARSER_KEY } from '../../../src/utils/pdfSummaryCatalog'
import { planPdfSections, requestParallelSummary } from '../pdfSummarySpeed'

const profile: LLMProfile = {
  id: 'test', name: 'test', model: 'deepseek-flash', provider: 'openai', baseUrl: 'https://api.deepseek.com',
  apiKey: 'test-only', temperature: 0.7, maxTokens: 0, topK: 0, systemPrompt: '',
}
const pages = [0, 1, 2, 3, 4]
const image = (page: number) => 'data:image/jpeg;base64,' + Buffer.from('page ' + page).toString('base64')
const box = { x: 0.1, y: 0.3, width: 0.8, height: 0.1 }
function paper(): ParsedSummaryInput {
  return { kind: 'paper', title: 'Public paper', sourceId: 'private-id', sourceHash: 'hash', parserKey: MULTIMODAL_PDF_PARSER_KEY,
    document: { version: 1, warnings: [], items: pages.flatMap(page => [
      { kind: 'text' as const, id: 'text-' + page, text: 'Body ' + page, caption: '', pages: [page], regions: [], images: [] },
      { kind: 'picture' as const, id: 'picture-' + page, text: '', caption: '', pages: [page], regions: [],
        images: [{ page, data: image(page), assetId: 'e'.repeat(64) }] },
    ]) },
    pdf: { base64: 'original-private-bytes', catalogHash: 'hash', objects: [
      { kind: 'formula', id: 'E1', label: '(9)', page: 1, box, availability: 'location-only', reasons: ['formula'] },
      { kind: 'figure', id: 'F1', label: 'Figure 5', caption: 'Figure 5: Method', page: 2, box, availability: 'inline', reasons: [] },
      { kind: 'table', id: 'T1', label: 'Table 8', caption: 'Table 8: Results', page: 3, box, availability: 'location-only', reasons: ['overlap'] },
    ] },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('isolated parallel PDF summary experiment', () => {
  it('assigns every original page, including pages with no objects, and gives the full text to the global sections', () => {
    const plan = planPdfSections(paper())
    expect(plan).toHaveLength(4)
    expect(new Set(plan.flatMap(part => part.pages))).toEqual(new Set(pages))
    expect(plan[1].pages).toEqual([1, 2])
    expect(plan[0].textPages).toEqual(pages)
    expect(plan.at(-1)?.textPages).toEqual(pages)
  })

  it('runs concurrently, orders replies by object, restores real labels, and sums actual usage', async () => {
    const requests: string[] = []
    const replies: Array<(text: string) => void> = []
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>(resolve => {
      requests.push(String(init.body))
      replies.push(content => resolve(Response.json({
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: { prompt_tokens: 30, completion_tokens: 9, total_tokens: 39, prompt_cache_hit_tokens: 5 },
      })))
    })))
    const pending = requestParallelSummary(paper(), profile)
    await vi.waitFor(() => expect(replies).toHaveLength(4))
    const paragraphs = ['开头', '计算 $m=123$【E1】', '实验对比', '结论']
    for (const i of [1, 3, 2, 0]) replies[i](paragraphs[i])
    const result = await pending
    expect(result.content).toMatch(/开头[\s\S]*\[\(9\)\]\(formula:E1\)[\s\S]*!\[Figure 5\]\(figure:F1\)[\s\S]*实验对比[\s\S]*\[Table 8\]\(table:T1\)[\s\S]*结论/)
    expect(result.content).not.toContain('![Table')
    expect(result.usage).toMatchObject({ prompt_tokens: 120, completion_tokens: 36, total_tokens: 156, prompt_cache_hit_tokens: 20 })
    expect(result.truncated).toBe(false)
    for (const page of pages) {
      expect(requests.join('')).toContain(image(page))
      expect(requests[0]).toContain('Body ' + page)
    }
    for (const raw of requests) {
      expect(raw).not.toMatch(/private-id|original-private-bytes|test-only|e{64}/)
      expect(JSON.parse(raw).thinking).toEqual({ type: 'disabled' })
    }
  })

  it('rejects an oversized plan, a missing original page or an unsupported provider before any network I/O', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const overloaded = paper()
    const original = overloaded.pdf!.objects[1]
    for (let i = 2; i <= 7; i++) overloaded.pdf!.objects.push({ ...original, id: 'F' + i })
    await expect(requestParallelSummary(overloaded, profile)).rejects.toThrow()
    const missing = paper()
    missing.document.items.at(-1)!.images = []
    await expect(requestParallelSummary(missing, profile)).rejects.toThrow()
    await expect(requestParallelSummary(paper(), { ...profile, baseUrl: 'https://other.example' })).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('aborts the remaining calls if one request fails and never retries a paid request', async () => {
    const signals: AbortSignal[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      signals.push(init.signal!)
      if (signals.length === 1) return new Response('private detail', { status: 429 })
      return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('cancelled'))))
    }))
    await expect(requestParallelSummary(paper(), profile)).rejects.toThrow(/429/)
    expect(signals).toHaveLength(4)
    expect(signals.every(s => s.aborted)).toBe(true)
  })

  it('rejects truncated replies and respects cancellation before dispatch', async () => {
    const fetcher = vi.fn(async () => Response.json({
      choices: [{ finish_reason: 'length', message: { content: 'unfinished' } }],
    }))
    vi.stubGlobal('fetch', fetcher)
    await expect(requestParallelSummary(paper(), profile, AbortSignal.abort())).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
    await expect(requestParallelSummary(paper(), profile)).rejects.toThrow(/截断/)
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
})
