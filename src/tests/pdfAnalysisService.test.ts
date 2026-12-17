import { beforeEach, describe, expect, it, vi } from 'vitest'
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import { ensurePdfAnalysis } from '../utils/pdfAnalysisService'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'

vi.mock('../utils/pdfAnalysisExtractor', () => ({ extractPdfAnalysis: vi.fn() }))

const docHash = 'a'.repeat(64)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(window.db.document.get).mockResolvedValue({
    id: 'pdf-1', type: 'pdf', knowledgeBaseId: 'default', title: 'Paper', creators: [], description: '',
    year: 2026, tags: [], status: 'unread', sourceName: 'paper.pdf', sourceHash: docHash, sourceSize: 10,
    addedAt: 1, updatedAt: 1,
  })
  vi.mocked(window.db.document.readPdfSource).mockResolvedValue('YQ==')
  vi.mocked(window.db.documentStructure.get).mockResolvedValue(null)
  vi.mocked(window.db.documentStructure.put).mockResolvedValue(undefined)
})

describe('pdfAnalysisService', () => {
  it('returns valid cached analysis from SQLite without reading the PDF or running extraction', async () => {
    const cached = analysisFromExtractedPdf({ documentId: 'pdf-1', sourceHash: docHash }, {
      pages: ['Cached body'], layoutLines: [], outline: [],
    })
    vi.mocked(window.db.documentStructure.get).mockResolvedValueOnce(cached)

    const result = await ensurePdfAnalysis({ documentId: 'pdf-1' })
    expect(result).toEqual(cached)
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent consumers and keeps extraction alive if only one consumer cancels', async () => {
    const deferred = Promise.withResolvers<void>()
    let observedSignal: AbortSignal | undefined
    vi.mocked(extractPdfAnalysis).mockImplementationOnce(async (source, _base64, opts) => {
      observedSignal = opts?.signal
      await deferred.promise
      return analysisFromExtractedPdf(source, { pages: ['Shared extraction'], layoutLines: [], outline: [] })
    })

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = ensurePdfAnalysis({ documentId: 'pdf-1', signal: c1.signal })
    const p2 = ensurePdfAnalysis({ documentId: 'pdf-1', signal: c2.signal })

    await vi.waitFor(() => expect(extractPdfAnalysis).toHaveBeenCalledTimes(1))
    c1.abort()
    await expect(p1).rejects.toThrow()
    expect(observedSignal?.aborted).toBe(false)

    deferred.resolve()
    const res2 = await p2
    expect(res2.structure.blocks[0].text).toBe('Shared extraction')
    expect(window.db.documentStructure.put).toHaveBeenCalledTimes(1)
  })

  it('aborts the underlying extraction when the last consumer cancels', async () => {
    let observedSignal: AbortSignal | undefined
    vi.mocked(extractPdfAnalysis).mockImplementationOnce(async (_source, _base64, opts) => {
      observedSignal = opts?.signal
      return new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    })

    const controller = new AbortController()
    const pending = ensurePdfAnalysis({ documentId: 'pdf-1', signal: controller.signal })
    await vi.waitFor(() => expect(extractPdfAnalysis).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(observedSignal?.aborted).toBe(true)
    expect(window.db.documentStructure.put).not.toHaveBeenCalled()
  })

  it('allows an immediate retry after the last consumer cancels without joining the aborted job', async () => {
    vi.mocked(extractPdfAnalysis)
      .mockImplementationOnce(async (_source, _base64, opts) => new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }))
      .mockImplementationOnce(async source =>
        analysisFromExtractedPdf(source, { pages: ['Retried body'], layoutLines: [], outline: [] }))

    const c1 = new AbortController()
    const first = ensurePdfAnalysis({ documentId: 'pdf-1', signal: c1.signal })
    await vi.waitFor(() => expect(extractPdfAnalysis).toHaveBeenCalledTimes(1))
    c1.abort()
    const retried = ensurePdfAnalysis({ documentId: 'pdf-1' })
    await expect(first).rejects.toThrow()
    const result = await retried
    expect(result.structure.blocks[0].text).toBe('Retried body')
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(2)
  })
})
