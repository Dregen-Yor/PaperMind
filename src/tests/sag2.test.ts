import { describe, expect, it, vi } from 'vitest'
import { extractPdfDocument, type ExtractedPdfDocument } from '../utils/pdfDocument'
import { buildSag2Index, parseSag2Index } from '../utils/sag2'
import { retrieveSag2, type Sag2DecisionFn } from '../utils/sag2/retrieve'
import { createSag2Store } from '../utils/sag2/store'
import { createTransformersEmbedder } from '../utils/transformersEmbedder'

vi.mock('../utils/pdfDocument', () => ({ extractPdfDocument: vi.fn() }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn() }))

function pdf(...pages: string[]): ExtractedPdfDocument {
  return { pages, outline: [], layoutLines: [] }
}

describe('SAG2 index', () => {
  it('indexes pages without a TOC using bounded, overlapping, exact source slices', () => {
    const doc = pdf('', 'A sentence for the first paragraph. '.repeat(30) + '\n\n' + 'A second sentence. '.repeat(50))
    const index = buildSag2Index('paper', doc)
    expect(index.passages.length).toBeGreaterThan(2)
    expect(index.passages[0].start).toBe(0)
    for (const [i, passage] of index.passages.entries()) {
      expect(passage.page).toBe(1)
      expect(passage.text).toBe(doc.pages[1].slice(passage.start, passage.end))
      expect(passage.text.length).toBeLessThanOrEqual(900)
      if (i > 0) expect(index.passages[i - 1].end - passage.start).toBeGreaterThanOrEqual(100)
    }
    expect(index.passages.at(-1)?.end).toBe(doc.pages[1].trimEnd().length)
    expect(parseSag2Index(JSON.stringify(index), doc.pages)).toEqual(index)
    expect(() => buildSag2Index('paper', pdf('  '))).toThrow('文本层')
  })

  it('uses layout headings and carries them to following pages', () => {
    const doc = pdf('Methods\nEvidence on the first page.', 'Further measurements.')
    doc.layoutLines = [[{ page: 0, text: 'Methods', x: 0, y: 100, fontSize: 14, bold: true }]]
    expect(buildSag2Index('paper', doc).passages.map(p => p.heading)).toEqual(['Methods', 'Methods'])
  })

  it('ignores oversized outline headings and rejects persisted passages larger than the bound', () => {
    const doc = pdf('evidence '.repeat(101))
    doc.outline = [{ id: 'outline', title: 'x'.repeat(901), page: 0, children: [] }]
    const index = buildSag2Index('paper', doc)
    expect(index.passages[0].heading).toBeUndefined()
    const [text] = doc.pages
    const passages = [{ ...index.passages[0], text, end: text.length }]
    expect(parseSag2Index(JSON.stringify({ ...index, passages }), doc.pages)).toBeUndefined()
  })

  it('accepts backup owner names and rejects stale pages or damaged passages', () => {
    const { pages } = pdf('Original evidence')
    const { paperId, ...index } = buildSag2Index('paper', pdf(...pages))
    expect(parseSag2Index(JSON.stringify({ ...index, documentId: paperId }), pages)?.paperId).toBe(paperId)
    expect(parseSag2Index(JSON.stringify({ ...index, documentId: paperId }), ['Changed evidence'])).toBeUndefined()
    const [passage] = index.passages
    for (const passages of [[], [passage, passage], [{ ...passage, page: -1 }], [{ ...passage, start: 1 }],
      [{ ...passage, end: 999 }], [{ ...passage, text: 'Invented evidence' }]]) {
      expect(parseSag2Index(JSON.stringify({ ...index, paperId, passages }), pages)).toBeUndefined()
    }
    expect(parseSag2Index(JSON.stringify({ ...index, paperId, version: 'old' }), pages)).toBeUndefined()
    expect(parseSag2Index('{', pages)).toBeUndefined()
  })
})

describe('SAG2 retrieval', () => {
  const index = buildSag2Index('paper', pdf('Diamonds provide optical feedback.', 'Lasers use a diamond cavity.'))
  const expand = () => vi.fn().mockResolvedValue('["laser","cavity","激光"]')

  it('expands a Chinese query into English and stops when one hop suffices', async () => {
    const llm = expand()
    const decision = vi.fn<Sag2DecisionFn>(async ({ candidates }) => ({
      selectedIds: [candidates[0].id, 'invented'],
      sufficient: true,
      bridgeTerms: ['diamonds'],
    }))
    const result = await retrieveSag2(index, '激光怎么工作？', llm, { decision })
    expect(llm).toHaveBeenCalledTimes(1)
    expect(decision).toHaveBeenCalledTimes(1)
    expect(result.selected.map(p => p.startPage)).toEqual([1])
    expect(result.context).toBe(index.passages[1].text)
    expect(result.sag2).toEqual({
      hops: 1, expandedTerms: ['laser', 'cavity', '激光'], candidateCount: 1, selectedCount: 1,
    })
  })

  it('uses bridge terms for a second hop, excludes reviewed passages and restores reading order', async () => {
    const decision = vi.fn<Sag2DecisionFn>(async ({ candidates, selectedSoFar, hop }) => {
      expect(candidates.map(p => p.page)).toEqual(hop === 1 ? [1] : [0])
      expect(selectedSoFar.map(p => p.page)).toEqual(hop === 1 ? [] : [1])
      return { selectedIds: [candidates[0].id], sufficient: false, bridgeTerms: ['diamonds', 'cavity'] }
    })
    const result = await retrieveSag2(index, '激光', expand(), { decision })
    expect(decision).toHaveBeenCalledTimes(2)
    expect(result.selected.map(p => [p.startPage, p.endPage])).toEqual([[0, 0], [1, 1]])
    expect(result.contextGroups.map(g => g.pieces[0].page)).toEqual([0, 1])
    expect(result.sources).toHaveLength(2)
    expect(result.sag2).toMatchObject({ hops: 2, candidateCount: 2, selectedCount: 2 })
  })

  it('returns empty evidence on zero hits without asking for a decision', async () => {
    const llm = vi.fn().mockResolvedValue('["cell","DNA","细胞"]')
    const result = await retrieveSag2(index, '基因', llm)
    expect(result).toMatchObject({ context: '', selected: [], sources: [], contextGroups: [], sag2: { hops: 0, candidateCount: 0 } })
    expect(llm).toHaveBeenCalledTimes(1)
  })

  it('filters fabricated and duplicate IDs from the default decision', async () => {
    const id = index.passages[1].id
    const llm = expand().mockResolvedValueOnce('["laser","cavity","激光"]')
      .mockResolvedValueOnce(JSON.stringify({ selectedIds: ['fake', id, id], sufficient: true, bridgeTerms: [] }))
    const result = await retrieveSag2(index, '激光', llm)
    expect(result.selected.map(p => p.nodeId)).toEqual([id])
  })

  it('enforces candidate and evidence limits in reading order', async () => {
    const many = buildSag2Index('paper', pdf(...Array.from({ length: 13 }, () => 'Laser cavity.')))
    const decision = vi.fn<Sag2DecisionFn>(async ({ candidates }) => ({
      selectedIds: candidates.map(p => p.id).reverse(),
      sufficient: true,
      bridgeTerms: [],
    }))
    const result = await retrieveSag2(many, 'laser', expand(), { decision })
    expect(result.sag2).toMatchObject({ candidateCount: 12, selectedCount: 8 })
    expect(result.selected.map(p => p.startPage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('rejects keyword expansions with fewer than three distinct terms', async () => {
    const llm = vi.fn().mockResolvedValue('["laser","laser"," cavity "]')
    await expect(retrieveSag2(index, '激光', llm)).rejects.toThrow(/SAG2.*关键词扩展.*JSON/)
  })

  it.each(['invalid JSON', '{"selectedIds":[],"sufficient":"yes","bridgeTerms":[]}'])('rejects malformed decisions (%s)', async raw => {
    const llm = expand().mockResolvedValueOnce('["laser","cavity","激光"]').mockResolvedValueOnce(raw)
    await expect(retrieveSag2(index, '激光', llm)).rejects.toThrow(/SAG2.*JSON/)
  })

  it('accepts fenced JSON responses and preserves late-page bridge evidence under maxPassages', async () => {
    const pages = [...Array.from({ length: 8 }, (_, i) => `Laser section ${i}.`), 'Diamond bridge answer on last page.']
    const many = buildSag2Index('paper', pdf(...pages))
    const llm = vi.fn()
      .mockResolvedValueOnce('```json\n["laser","cavity","激光"]\n```')
      .mockResolvedValueOnce('```json\n' + JSON.stringify({
        selectedIds: many.passages.slice(0, 8).map(p => p.id),
        sufficient: false,
        bridgeTerms: ['diamond'],
      }) + '\n```')
      .mockResolvedValueOnce(JSON.stringify({
        selectedIds: [many.passages[8].id],
        sufficient: true,
        bridgeTerms: [],
      }))
    const result = await retrieveSag2(many, '激光', llm, { maxPassages: 8 })
    expect(result.sag2.hops).toBe(2)
    expect(result.selected).toHaveLength(8)
    expect(result.selected.at(-1)?.startPage).toBe(8)
  })
})

describe('SAG2 store', () => {
  it('deduplicates concurrent loads, reuses cached indexes and forces a rebuild without a model', async () => {
    const doc = pdf('Evidence')
    vi.mocked(window.db.document.readPdfSource).mockResolvedValue('pdf')
    vi.mocked(extractPdfDocument).mockResolvedValue(doc)
    vi.mocked(window.db.index.get).mockResolvedValue(null)
    const store = createSag2Store()
    const [a, b] = await Promise.all([store.load('paper'), store.load('paper')])
    expect(a.index).toBe(b.index)
    expect(extractPdfDocument).toHaveBeenCalledTimes(1)
    const [[, indexJson, pagesJson]] = vi.mocked(window.db.index.set).mock.calls
    vi.mocked(window.db.index.get).mockResolvedValue({ indexJson, pagesJson })
    expect((await store.load('paper')).index).toBe(a.index)
    const cached = store.load('paper')
    const forced = store.load('paper', true)
    expect((await cached).index).toBe(a.index)
    expect((await forced).index).not.toBe(a.index)
    expect(extractPdfDocument).toHaveBeenCalledTimes(2)
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })
})
