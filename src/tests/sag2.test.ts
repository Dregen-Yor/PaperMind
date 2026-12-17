import { describe, expect, it, vi } from 'vitest'
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import type { ExtractedPdfDocument } from '../utils/pdfDocument'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'
import { buildSag2Index, parseSag2Index, type Sag2Passage } from '../utils/sag2'
import { retrieveSag2, type Sag2DecisionFn } from '../utils/sag2/retrieve'
import { createSag2Store } from '../utils/sag2/store'
import { createTransformersEmbedder } from '../utils/transformersEmbedder'

vi.mock('../utils/pdfAnalysisExtractor', () => ({ extractPdfAnalysis: vi.fn() }))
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
      systemOneCalls: 0, expansionReason: 'default', stopReason: 'sufficient', bridgeTerms: [],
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
  it('directs missing PDF sources to the reader repair action before indexing', async () => {
    vi.mocked(window.db.index.get).mockResolvedValueOnce(null)
    vi.mocked(window.db.document.readPdfSource).mockResolvedValueOnce(null)
    await expect(createSag2Store().load('missing')).rejects.toThrow(/打开该文档.*「选择原始文件补回」/)
    expect(extractPdfAnalysis).not.toHaveBeenCalled()
    expect(window.db.index.set).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent loads, reuses cached indexes and forces a rebuild without a model', async () => {
    const doc = pdf('Evidence')
    vi.mocked(window.db.document.readPdfSource).mockResolvedValue('pdf')
    vi.mocked(extractPdfAnalysis).mockImplementation(async source => analysisFromExtractedPdf(source, doc))
    vi.mocked(window.db.index.get).mockResolvedValue(null)
    const store = createSag2Store()
    const [a, b] = await Promise.all([store.load('paper'), store.load('paper')])
    expect(a.index).toBe(b.index)
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(1)
    const [[, indexJson, pagesJson]] = vi.mocked(window.db.index.set).mock.calls
    vi.mocked(window.db.index.get).mockResolvedValue({ indexJson, pagesJson })
    expect((await store.load('paper')).index).toBe(a.index)
    const cached = store.load('paper')
    const forced = store.load('paper', true)
    expect((await cached).index).toBe(a.index)
    expect((await forced).index).not.toBe(a.index)
    expect(extractPdfAnalysis).toHaveBeenCalledTimes(2)
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })
})

describe('SAG2 System One retrieval', () => {
  const expand = () => vi.fn().mockResolvedValue('["laser","cavity","激光"]')
  const systemOne = () => ({
    selectRelevant: vi.fn(async (_query: string, candidates: readonly Sag2Passage[], limit: number) => candidates.slice(0, limit)),
    isSufficient: vi.fn().mockResolvedValue(false),
  })

  it('uses rare local bridge terms, sends only retained evidence and spends the remaining quota on the final hop', async () => {
    const index = buildSag2Index('paper', pdf(
      ...Array.from({ length: 4 }, () => 'Laser and common, 的 12.5 q photonic.'),
      ...Array.from({ length: 6 }, () => 'Photonic common lab evidence.'),
      'And common 的 12.5 q unrelated.',
    ))
    const llm = expand()
    const jev = systemOne()
    const bridged = await retrieveSag2(index, 'laser', llm, { systemOne: jev })
    expect(llm).not.toHaveBeenCalled()
    expect(bridged.llmCalled).toBe(false)
    expect(jev.selectRelevant.mock.calls.map(([, candidates, limit]) => [candidates.length, limit])).toEqual([[4, 4], [7, 4]])
    expect(jev.isSufficient).toHaveBeenCalledExactlyOnceWith('laser', index.passages.slice(0, 4))
    expect(bridged.sag2).toMatchObject({
      hops: 2, bridgeTerms: ['photonic', 'common'], stopReason: 'max-hops', systemOneCalls: 3, selectedCount: 8,
    })
  })

  it('ranks eligible bridge terms by document IDF and uses at most four', async () => {
    const index = buildSag2Index('paper', pdf(
      'Laser alpha beta gamma delta epsilon ζ 42 and 的.',
      'Alpha beta gamma delta epsilon ζ 42 and 的.',
      'Alpha beta gamma delta.',
      'Alpha beta gamma.',
      'Alpha beta.',
      'Alpha.',
    ))
    const jev = systemOne()
    jev.isSufficient.mockResolvedValue(true)
    const result = await retrieveSag2(index, 'laser', expand(), { systemOne: jev })
    expect(result.sag2).toMatchObject({ bridgeTerms: ['epsilon', 'delta', 'gamma', 'beta'], stopReason: 'sufficient', systemOneCalls: 2 })
    expect(jev.selectRelevant).toHaveBeenCalledOnce()
    expect(jev.isSufficient).toHaveBeenCalledWith('laser', [index.passages[0]])
  })

  it('skips the sufficiency request when no eligible unreviewed lexical match remains', async () => {
    const index = buildSag2Index('paper', pdf('Laser and research 200 q.', 'and 200 q.'))
    const llm = expand()
    const jev = systemOne()
    const result = await retrieveSag2(index, 'laser', llm, { systemOne: jev })
    expect(result.sag2).toMatchObject({ systemOneCalls: 1, expansionReason: null, stopReason: 'no-bridge' })
    expect(jev.isSufficient).not.toHaveBeenCalled()
    expect(llm).not.toHaveBeenCalled()
  })

  it('checks that bridge terms still have a BM25 hit after query tokenization', async () => {
    const index = buildSag2Index('paper', pdf('Laser ﷺ.', 'ﷺ.'))
    const jev = systemOne()
    const result = await retrieveSag2(index, 'laser', expand(), { systemOne: jev })
    expect(result.sag2).toMatchObject({ systemOneCalls: 1, stopReason: 'no-bridge' })
    expect(jev.isSufficient).not.toHaveBeenCalled()
  })

  it.each([
    ['激光', 'no-hits'],
    ['激光怎么产生的 42', 'script-mismatch'],
  ])('expands %s only when lexical review needs it', async (query, reason) => {
    const index = buildSag2Index('paper', pdf('Laser and cavity form an optical setup in experiment 42.'))
    const llm = expand()
    const jev = systemOne()
    const result = await retrieveSag2(index, query, llm, { systemOne: jev })
    expect(llm).toHaveBeenCalledOnce()
    expect(jev.selectRelevant).toHaveBeenCalledOnce()
    expect(result.sag2).toMatchObject({ expansionReason: reason, selectedCount: 1, systemOneCalls: 1 })
    expect(result.llmCalled).toBe(true)
  })

  it('expands after all initial candidates were rejected and scores only unreviewed passages', async () => {
    const index = buildSag2Index('paper', pdf('Laser background.', 'Cavity evidence.'))
    const llm = expand()
    const jev = systemOne()
    jev.selectRelevant.mockResolvedValueOnce([])
    const result = await retrieveSag2(index, 'laser', llm, { systemOne: jev })
    expect(jev.selectRelevant.mock.calls.map(([, candidates]) => candidates.map(p => p.page))).toEqual([[0], [1]])
    expect(llm).toHaveBeenCalledOnce()
    expect(result.sag2).toMatchObject({ hops: 1, systemOneCalls: 2, expansionReason: 'all-rejected', selectedCount: 1 })
  })
})

describe('paper question scope', () => {
  const decide: Sag2DecisionFn = async ({ candidates }) => ({
    selectedIds: candidates.slice(0, 2).map(p => p.id), sufficient: true, bridgeTerms: [],
  })
  const expand = async () => ['external', 'parametric', 'memory']

  it('ranks the exact caption and its discussion ahead of a conflicting section and Figure 40', async () => {
    const doc = pdf(...Array(15).fill('External parametric memory. Figure 40 Results.'),
      'Input\nOutput\nFigure 4 Overview of latent states.', '3.3 Latent states\nAs shown in Fig. 4, we reuse states.')
    doc.outline = [{ id: '0', page: 14, title: 'External parametric memory', children: [] }]
    const index = buildSag2Index('paper', doc)
    const result = await retrieveSag2(index, '3.2.2里面的figure4是什么意思？', vi.fn(), { decision: decide, expand })
    expect(result.sources[0]).toBe('Figure 4 · 第 16 页')
    expect(result.selected.map(p => p.startPage)).toEqual([15, 16])
    expect(index.passages[15].heading).toBe('External parametric memory')
    const rejected = await retrieveSag2(index, '图4是什么意思', vi.fn(), {
      decision: async () => ({ selectedIds: [], sufficient: false, bridgeTerms: [] }), expand,
    })
    expect(rejected.selected).toEqual([])
  })

  it('keeps a long caption continuation when many passages mention the same figure', async () => {
    const doc = pdf('Figure 4 Overview of ' + 'latent states '.repeat(70) + 'and their origins.',
      ...Array(12).fill('As explained in Figure 4, memory is reused.'))
    const index = buildSag2Index('paper', doc)
    const decision = vi.fn(decide)
    await retrieveSag2(index, '解释图4', vi.fn(), { decision, expand })
    const { candidates } = decision.mock.calls[0][0]
    expect(candidates.some(p => p.text.includes('their origins'))).toBe(true)
    expect(candidates.some(p => p.page > 0)).toBe(true)
  })

  it('uses the section in the excerpt instead of a heading inherited from the contents page', async () => {
    const index = buildSag2Index('paper', pdf('Survey title', '1 Introduction\nThe survey covers memory.', '8 Conclusion\nOpen problems.'))
    index.passages[1].heading = '8 Conclusion'
    const result = await retrieveSag2(index, '概括这篇文章', vi.fn(), { decision: decide, expand })
    expect(result.sources).toEqual(['第 1 页', '1 Introduction · 第 2 页'])
  })

  it('offers opening evidence for a paper overview even with misleading expansion terms', async () => {
    const index = buildSag2Index('paper', pdf('Title and abstract of the survey.', ...Array(15).fill('External parametric memory.')))
    const result = await retrieveSag2(index, '这篇论文主要讲了什么？', vi.fn(), { decision: decide, expand })
    expect(result.selected[0].startPage).toBe(0)
    const local = await retrieveSag2(index, '这篇论文的 memory 是什么？', vi.fn(), { decision: decide, expand })
    expect(local.selected[0].startPage).toBeGreaterThan(0)
  })
})
