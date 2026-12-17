import { describe, expect, it, vi } from 'vitest'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, SAG2_INDEX_VERSION, type PdfAnalysis,
} from '../types/pdfAnalysisCache'
import { buildSag2Document, parseSag2Index } from '../utils/sag2/index'
import { splitEvidenceSentences } from '../utils/sag2/citations'
import { matchSectionReferences } from '../utils/sag2/hierarchy'
import { sag2Tokenize } from '../utils/sag2/lexical'
import { buildQueryPlan, hasCrossScriptGap } from '../utils/sag2/queryPlan'
import { packEvidenceAcrossPapers } from '../utils/sag2/packing'
import { retrieveSag2 } from '../utils/sag2/retrieve'
import { createSystemOneHierarchicalDecision } from '../utils/sag2/systemOneDecision'

function buildStructuredPaper(): PdfAnalysis {
  const blocks: PdfAnalysis['structure']['blocks'] = [
    { id: 'B1', page: 0, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Introduction', memberIds: ['t1'] },
    { id: 'B2', page: 0, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.12 }, kind: 'paragraph', text: 'We introduce OpticalMem for long-context reasoning with GPT-4o and LoRA.', memberIds: ['t2'] },
    { id: 'B3', page: 1, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Method', memberIds: ['t3'] },
    { id: 'B4', page: 1, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.04 }, kind: 'paragraph', text: 'We optimize the following objective:', memberIds: ['t4'] },
    { id: 'B5', page: 1, box: { x: 0.2, y: 0.22, width: 0.6, height: 0.05 }, kind: 'formula', text: 'L = L_cls + lambda * L_reg (1)', memberIds: ['t5'], objectId: 'E1' },
    { id: 'B6', page: 1, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.06 }, kind: 'paragraph', text: 'where lambda controls regularization strength. As shown in Figure 1, the pipeline has two stages. See Section 3 for ablations.', memberIds: ['t6'] },
    { id: 'B7', page: 2, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.06 }, kind: 'caption', text: 'Figure 1: Two-stage architecture of OpticalMem achieving 95% F1-score.', memberIds: ['t7'], objectId: 'F1' },
    { id: 'B8', page: 3, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '3 Experiments', memberIds: ['t8'] },
    { id: 'B9', page: 3, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.10 }, kind: 'paragraph', text: 'In ablation experiments, removing L_reg drops F1-score from 95% to 88%.', memberIds: ['t9'] },
  ]
  return {
    documentId: 'paper-hier',
    sourceHash: 'a'.repeat(64),
    extractionVersion: PDF_EXTRACTION_VERSION,
    structureVersion: PDF_STRUCTURE_VERSION,
    pageCount: 4,
    outline: [
      { id: '0', title: '1 Introduction', page: 0, children: [] },
      { id: '1', title: '2 Method', page: 1, children: [] },
      { id: '2', title: '3 Experiments', page: 3, children: [] },
    ],
    structure: {
      blocks,
      objects: [
        { id: 'E1', kind: 'formula', page: 1, box: { x: 0.2, y: 0.22, width: 0.6, height: 0.05 }, label: '(1)', memberIds: ['t5'], availability: 'location-only', reasons: ['unverified-formula-layout'] },
        { id: 'F1', kind: 'figure', page: 2, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 }, label: 'Figure 1', caption: 'Figure 1: Two-stage architecture of OpticalMem achieving 95% F1-score.', captionBlockId: 'B7', memberIds: ['i1'], availability: 'inline', reasons: [] },
      ],
      links: [
        { from: 'B5', to: 'E1', kind: 'contains' },
        { from: 'B7', to: 'F1', kind: 'caption' },
        { from: 'B6', to: 'F1', kind: 'mentions' },
      ],
      warnings: [],
    },
  }
}

describe('hierarchical block-level sag2-v3', () => {
  it('virtually groups introductory prose, formula, and short explanation into one coherent RetrievalUnit', () => {
    const analysis = buildStructuredPaper()
    const { index } = buildSag2Document(analysis)
    expect(index.version).toBe(SAG2_INDEX_VERSION)
    expect(index.hierarchy).toBeDefined()

    const methodUnits = index.hierarchy!.units.filter(u => u.heading?.includes('2 Method') && u.page === 1)
    expect(methodUnits).toHaveLength(1)
    expect(methodUnits[0].text).toContain('We optimize the following objective:')
    expect(methodUnits[0].text).toContain('L = L_cls + lambda * L_reg (1)')
    expect(methodUnits[0].text).toContain('where lambda controls regularization strength.')
    expect(methodUnits[0].objectIds).toContain('E1')
    expect(methodUnits[0].mentionedObjectIds).toContain('F1')
  })

  it('preserves technical identifiers, repairs hyphenation, and emits CJK bigrams in sag2Tokenize', () => {
    const tokens = sag2Tokenize('We fine-\ntune GPT-4o for 95% F1-score 显存优化', { dedupe: true })
    expect(tokens).toContain('gpt-4o')
    expect(tokens).toContain('f1-score')
    expect(tokens).toContain('95%')
    expect(tokens).toContain('finetune')
    expect(tokens).toContain('显存')
    expect(tokens).toContain('优化')
  })

  it('triggers bilingual QueryPlan for Chinese queries containing an English acronym over English papers', async () => {
    const query = '这篇文章为什么选择 LoRA 而不是全参数微调？'
    expect(hasCrossScriptGap(query, ['We use LoRA for parameter-efficient fine-tuning.'])).toBe(true)

    const llm = vi.fn(async () => JSON.stringify({
      standaloneQuery: 'Why did the authors choose LoRA over full fine-tuning?',
      lexicalVariants: ['full fine-tuning', 'parameter-efficient', 'memory cost'],
    }))
    const plan = await buildQueryPlan({
      query,
      history: [],
      needsRewrite: false,
      needsBilingualExpansion: true,
      llm,
    })
    expect(llm).toHaveBeenCalledOnce()
    expect(plan.exactTerms).toContain('lora')
    expect(plan.lexicalVariants).toContain('full fine-tuning')
  })

  it('expands linked figure captions locally and runs targeted Hop 2 via explicit cross-section reference', async () => {
    const base = buildStructuredPaper()
    // Add enough filler paragraphs across extra sections so Hop 1 uses section routing and leaves Section 3 unreviewed.
    const extraBlocks = Array.from({ length: 18 }, (_, i) => ({
      id: `BF${i}`,
      page: 0,
      box: { x: 0.1, y: 0.3 + (i % 5) * 0.1, width: 0.8, height: 0.08 },
      kind: 'paragraph' as const,
      text: `Background context paragraph ${i + 1} discussing general optical memory history, prior baseline architectures, and long-context evaluation methodologies across diverse academic benchmarks without mentioning regularization details.`,
      memberIds: [`tf${i}`],
    }))
    const analysis: PdfAnalysis = {
      ...base,
      outline: [
        ...base.outline,
        { id: '3', title: '4 Discussion', page: 3, children: [] },
        { id: '4', title: '5 Conclusion', page: 3, children: [] },
      ],
      structure: {
        ...base.structure,
        blocks: [
          base.structure.blocks[0],
          base.structure.blocks[1],
          ...extraBlocks,
          ...base.structure.blocks.slice(2),
          { id: 'B10', page: 3, box: { x: 0.1, y: 0.4, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Discussion', memberIds: ['t10'] },
          { id: 'B11', page: 3, box: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 }, kind: 'paragraph', text: 'Discussion of broader impact.', memberIds: ['t11'] },
          { id: 'B12', page: 3, box: { x: 0.1, y: 0.65, width: 0.8, height: 0.04 }, kind: 'heading', text: '5 Conclusion', memberIds: ['t12'] },
          { id: 'B13', page: 3, box: { x: 0.1, y: 0.72, width: 0.8, height: 0.08 }, kind: 'paragraph', text: 'We conclude our study here.', memberIds: ['t13'] },
        ],
      },
    }
    const { index } = buildSag2Document(analysis)
    const methodSec = index.hierarchy!.sections.find(s => s.title.includes('2 Method'))!
    const methodUnit = index.hierarchy!.units.find(u => u.heading?.includes('2 Method') && u.page === 1)!
    const expUnit = index.hierarchy!.units.find(u => u.heading?.includes('3 Experiments'))!

    let blockCalls = 0
    const llm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Select the paper sections')) {
        return JSON.stringify({ selectedIds: [methodSec.id] })
      }
      if (prompt.startsWith('Decide whether the retained evidence')) {
        return JSON.stringify({ sufficient: false, bridgeTerms: ['ablation'] })
      }
      blockCalls++
      if (blockCalls === 1) {
        return JSON.stringify({ selectedIds: [methodUnit.id], sufficient: false, bridgeTerms: [] })
      }
      return JSON.stringify({ selectedIds: [expUnit.id], sufficient: true, bridgeTerms: [] })
    })

    const result = await retrieveSag2(index, 'How does the objective regularization work?', llm)
    expect(result.sag2.sectionSelectionUsed).toBe(true)
    expect(result.sag2.hops).toBe(2)
    expect(result.context).toContain('L = L_cls + lambda * L_reg')
    expect(result.context).toContain('Figure 1: Two-stage architecture')
    expect(result.context).toContain('removing L_reg drops F1-score')
  })

  it('auto-batches JEV selectBlocks under 48 KiB and forwards heading and page metadata', async () => {
    const payloads: Array<Record<string, unknown>> = []
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body))
      expect(new TextEncoder().encode(String(init?.body)).byteLength).toBeLessThanOrEqual(48 * 1024)
      payloads.push(parsed)
      const answers = Object.fromEntries(Object.keys(parsed.questions).map((key, idx) => [key, { type: 'noul', noul: idx === 0 ? 0.92 : 0.2 }]))
      return new Response(JSON.stringify({ answers }))
    }) as unknown as typeof fetch

    const decision = createSystemOneHierarchicalDecision({
      mode: 'jev',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'jev-test',
      apiKey: 'secret',
    }, { fetchImpl })

    const bigText = '中文测试内容，包含详细的实验数据与公式说明。'.repeat(250) // ~18 KiB UTF-8 each
    const candidates = Array.from({ length: 4 }, (_, i) => ({
      id: `p${i}-0`,
      heading: `Section ${i + 1}`,
      page: i,
      kind: 'paragraph',
      text: bigText,
    }))

    const result = await decision.selectBlocks({
      query: '实验数据是什么？',
      candidates,
      selectedSoFar: [],
      limit: 4,
      hop: 1,
      maxHops: 2,
    })

    expect(result.transportCalls).toBeGreaterThan(1)
    expect(result.selected.length).toBeGreaterThan(0)
    const firstState = (payloads[0].state as { candidates: Record<string, { heading?: string; page?: number }> }).candidates.p_0
    expect(firstState.heading).toBe('Section 1')
    expect(firstState.page).toBe(1)
  })

  it('packs multi-paper evidence gracefully within maxContextChars, protecting per-paper coverage and dropping optional expansions first', () => {
    const { packed, truncated } = packEvidenceAcrossPapers(
      [{ documentId: 'doc-a', paperLabel: 'Paper A' }, { documentId: 'doc-b', paperLabel: 'Paper B' }],
      [
        [
          { documentId: 'doc-a', unitId: 'a1', page: 0, start: 0, end: 40, text: 'Paper A primary result reaches 92.4%.', score: 0.95 },
          { documentId: 'doc-a', unitId: 'a2', page: 0, start: 50, end: 180, text: 'Optional expanded neighbor text for Paper A that is quite long. '.repeat(4), score: 0.45, expanded: true },
        ],
        [
          { documentId: 'doc-b', unitId: 'b1', page: 1, start: 0, end: 40, text: 'Paper B primary result reaches 90.1%.', score: 0.72 },
        ],
      ],
      220,
    )

    expect(truncated).toBe(true)
    expect(packed[0].items.map(i => i.unitId)).toEqual(['a1'])
    expect(packed[1].items.map(i => i.unitId)).toEqual(['b1'])
  })

  it('rejects tampered hierarchy unit text or modified span boxes in parseSag2Index', () => {
    const analysis = buildStructuredPaper()
    const { index, pages } = buildSag2Document(analysis)
    const tampered = structuredClone(index)
    tampered.hierarchy!.units[0].text = 'Invented claim not in PDF.'
    expect(parseSag2Index(JSON.stringify(tampered), pages)).toBeUndefined()

    const tamperedBox = JSON.parse(JSON.stringify(index)) as typeof index
    tamperedBox.hierarchy!.units[0].spans[0].box = { x: 0.9, y: 0.9, width: 0.05, height: 0.05 }
    expect(parseSag2Index(JSON.stringify(tamperedBox), pages)).toBeUndefined()

    const unknownBlock = JSON.parse(JSON.stringify(index)) as typeof index
    unknownBlock.hierarchy!.units[0].spans[0].blockId = 'B999'
    unknownBlock.hierarchy!.units[0].anchorBlockId = 'B999'
    expect(parseSag2Index(JSON.stringify(unknownBlock), pages)).toBeUndefined()

    const missingSpans = JSON.parse(JSON.stringify(index)) as typeof index
    delete missingSpans.spansByPage
    expect(parseSag2Index(JSON.stringify(missingSpans), pages)).toBeUndefined()

    const emptyGraph = JSON.parse(JSON.stringify(index)) as typeof index
    ;(emptyGraph.hierarchy as unknown as Record<string, unknown>).objectGraph = {}
    expect(parseSag2Index(JSON.stringify(emptyGraph), pages)).toBeUndefined()

    const wrongLabel = JSON.parse(JSON.stringify(index)) as typeof index
    wrongLabel.hierarchy!.objectGraph.byLabelKey['table:9'] = ['F1']
    expect(parseSag2Index(JSON.stringify(wrongLabel), pages)).toBeUndefined()

    const tamperedUnitBox = JSON.parse(JSON.stringify(index)) as typeof index
    tamperedUnitBox.hierarchy!.units[0].box = { x: 0.9, y: 0.9, width: 0.05, height: 0.05 }
    expect(parseSag2Index(JSON.stringify(tamperedUnitBox), pages)).toBeUndefined()
  })

  it('preserves numeric values in tab-separated table rows through splitEvidenceSentences', () => {
    const tableText = 'Tasks\tMNLI\tQNLI\nBERTBASE\t84.4\t88.4\nNo NSP\t83.9\t84.9'
    const sentences = splitEvidenceSentences(tableText)
    expect(sentences).toEqual([
      'Tasks MNLI QNLI',
      'BERTBASE 84.4 88.4',
      'No NSP 83.9 84.9',
    ])
  })

  it('splits oversized table blocks on canonical row boundaries without cutting mid-row', () => {
    const analysis = buildStructuredPaper()
    const rows = Array.from({ length: 80 }, (_, i) => `Model-${String(i).padStart(2, '0')}\t${(80 + i * 0.2).toFixed(1)}\t${(90 + i * 0.1).toFixed(1)}`)
    const tableText = rows.join('\n')
    analysis.structure.objects.push({
      id: 'T9',
      page: 2,
      kind: 'table',
      label: 'Table 9',
      box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
      availability: 'location-only',
      reasons: ['incomplete-layout'],
      memberIds: ['t9-m'],
    })
    const insertAt = analysis.structure.blocks.findIndex(b => b.page > 2)
    analysis.structure.blocks.splice(insertAt >= 0 ? insertAt : analysis.structure.blocks.length, 0, {
      id: 'B99',
      page: 2,
      kind: 'table',
      objectId: 'T9',
      box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
      memberIds: ['t9-m'],
      text: tableText,
    })
    analysis.structure.links.push({ from: 'B99', to: 'T9', kind: 'contains' })

    const { index, pages } = buildSag2Document(analysis)
    const tableUnits = index.hierarchy!.units.filter(u => u.objectIds.includes('T9'))
    expect(tableUnits.length).toBeGreaterThan(1)
    for (const u of tableUnits) {
      for (const line of u.text.split('\n')) {
        expect(line).toMatch(/^Model-\d{2}\t\d+\.\d\t\d+\.\d$/)
      }
    }
    expect(parseSag2Index(JSON.stringify(index), pages)).toBeDefined()
  })

  it('terminates JEV checkSufficient cleanly when the fixed query envelope exceeds 48 KiB', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const decision = createSystemOneHierarchicalDecision({
      mode: 'jev',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'jev-test',
      apiKey: 'secret',
    }, { fetchImpl })

    const res = await decision.checkSufficient({
      query: 'a'.repeat(48_000),
      evidence: [{ id: 'p0-0', page: 0, kind: 'paragraph', text: 'Short evidence.' }],
    })
    expect(res).toEqual({ sufficient: false, transportCalls: 0 })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('matches exact section numbers without false-positive substring matches like 1.3 or 4.3 for Section 3', () => {
    const sections = [
      { id: 'S0', childIds: [], title: '1.3 Data', headingPath: ['1.3 Data'], sectionNumber: '1.3', startBlockOrdinal: 0, endBlockOrdinal: 1, startPage: 0, endPage: 0, origin: 'heading' as const, confidence: 'high' as const },
      { id: 'S1', childIds: [], title: '3 Results', headingPath: ['3 Results'], sectionNumber: '3', startBlockOrdinal: 1, endBlockOrdinal: 2, startPage: 1, endPage: 1, origin: 'heading' as const, confidence: 'high' as const },
      { id: 'S2', childIds: [], title: '4.3 Analysis', headingPath: ['4.3 Analysis'], sectionNumber: '4.3', startBlockOrdinal: 2, endBlockOrdinal: 3, startPage: 2, endPage: 2, origin: 'heading' as const, confidence: 'high' as const },
    ]
    expect(matchSectionReferences(sections, ['3'])).toEqual(['S1'])
  })

  it('reserves budget across four papers so later papers are not starved when shorter alternatives fit', () => {
    const papers = ['A', 'B', 'C', 'D'].map(id => ({ documentId: id, paperLabel: `Paper ${id}` }))
    const candidates = papers.map(p => [
      { documentId: p.documentId, unitId: `${p.documentId}-long`, page: 0, start: 0, end: 500, text: `Long high-score evidence for ${p.documentId}. `.repeat(12), score: 0.95 },
      { documentId: p.documentId, unitId: `${p.documentId}-short`, page: 1, start: 0, end: 60, text: `Concise result for ${p.documentId} is 91%.`, score: 0.80 },
    ])
    const { packed } = packEvidenceAcrossPapers(papers, candidates, 900)
    expect(packed.every(p => p.items.length >= 1)).toBe(true)
  })
})
