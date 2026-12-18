import { describe, expect, it, vi } from 'vitest'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, SAG2_INDEX_VERSION, type PdfAnalysis,
} from '../types/pdfAnalysisCache'
import { buildSag2Document, parseSag2Index } from '../utils/sag2/index'
import { expandStructuralContext } from '../utils/sag2/graph'
import {
  buildSentenceCitationPool, materializeSentenceCitations, splitEvidenceSentences,
} from '../utils/sag2/citations'
import { extractSectionNumber, matchSectionReferences } from '../utils/sag2/hierarchy'
import { sag2Tokenize } from '../utils/sag2/lexical'
import { buildDocumentLexicalIndex } from '../utils/sag2/lexicalIndex'
import { packEvidenceAcrossPapers } from '../utils/sag2/packing'
import { buildQueryPlan, extractAllObjectReferences, extractSectionReferences, hasCrossScriptGap } from '../utils/sag2/queryPlan'
import { retrieveRagContext } from '../utils/ragPipeline'
import { retrieveSag2 } from '../utils/sag2/retrieve'
import { expandSectionSubtree, formatHeadingPath } from '../utils/sag2/sectionRefs'
import { createSystemOneHierarchicalDecision } from '../utils/sag2/systemOneDecision'
import { createChatHierarchicalDecision } from '../utils/sag2/chatDecision'
import { isValidPdfAnalysis } from '../utils/pdfAnalysisValidation'
import { classifyLines, parseCaptionLabel } from '../utils/pdfBlocks'
import { findEvidenceRanges } from '../utils/pdfEvidence'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'
import { parseEvidenceHref } from '../utils/sourceRef'

function buildStructuredPaper(): PdfAnalysis {
  const blocks: PdfAnalysis['structure']['blocks'] = [
    { id: 'B1', page: 0, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Introduction', memberIds: ['t1'] },
    { id: 'B2', page: 0, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.12 }, kind: 'paragraph', paragraphId: 'P1', text: 'We introduce OpticalMem for long-context reasoning with GPT-4o and LoRA.', memberIds: ['t2'] },
    { id: 'B3', page: 1, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Method', memberIds: ['t3'] },
    { id: 'B4', page: 1, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.04 }, kind: 'paragraph', paragraphId: 'P2', text: 'We optimize the following objective:', memberIds: ['t4'] },
    { id: 'B5', page: 1, box: { x: 0.2, y: 0.22, width: 0.6, height: 0.05 }, kind: 'formula', text: 'L = L_cls + lambda * L_reg (1)', memberIds: ['t5'], objectId: 'E1' },
    { id: 'B6', page: 1, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P3', text: 'where lambda controls regularization strength. As shown in Figure 1, the pipeline has two stages. See Section 3 for ablations.', memberIds: ['t6'] },
    { id: 'B7', page: 2, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.06 }, kind: 'caption', text: 'Figure 1: Two-stage architecture of OpticalMem achieving 95% F1-score.', memberIds: ['t7'], objectId: 'F1' },
    { id: 'B8', page: 3, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '3 Experiments', memberIds: ['t8'] },
    { id: 'B9', page: 3, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.10 }, kind: 'paragraph', paragraphId: 'P4', text: 'In ablation experiments, removing L_reg drops F1-score from 95% to 88%.', memberIds: ['t9'] },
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

/**
 * End-to-end synthetic regression fixture reproducing the real CoLaR Section 4.4 failure:
 * - Unnumbered PDF bookmarks alongside numbered body headings ("4.4 Reinforcement learning...")
 * - 5 natural body paragraphs in Section 4.4, with P105 straddling page 8 -> page 9
 * - Floating Table 3 & Figure 5 landing at top of page 9 (semantically mentioned in 4.5 & 4.7)
 * - Table 2 semantically mentioned in Section 4.4
 * - Earlier Section 3.3 ("Exploration with reinforcement learning") acting as a lexical distractor
 */
function buildColarSection44Fixture(): PdfAnalysis {
  const blocks: PdfAnalysis['structure']['blocks'] = [
    { id: 'B1', page: 0, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '3 Method', memberIds: ['m0'] },
    { id: 'B2', page: 0, box: { x: 0.1, y: 0.14, width: 0.8, height: 0.04 }, kind: 'heading', text: '3.3 Exploration with reinforcement learning', memberIds: ['m1'] },
    { id: 'B3', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.12 }, kind: 'paragraph', paragraphId: 'P10', text: 'We apply GRPO reinforcement learning to optimize latent reasoning trajectories during Stage 2 training.', memberIds: ['m2'] },

    { id: 'B100', page: 5, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Experiments', memberIds: ['m3'] },
    { id: 'B110', page: 6, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.05 }, kind: 'caption', objectId: 'T2', text: 'Table 2: RL performance on the MATH dataset comparing CoLaR-NLL and CoLaR-RL.', memberIds: ['m4'] },
    { id: 'B111', page: 6, box: { x: 0.1, y: 0.16, width: 0.8, height: 0.10 }, kind: 'table', objectId: 'T2', text: 'Method\tMATH Acc\tReasoning Len\nCoLaR-NLL\t13.8%\t420\nCoLaR-RL\t19.2%\t72', memberIds: ['m5'] },

    // Page 7 (0-based, PDF page 8): Section 4.4
    { id: 'B139', page: 7, box: { x: 0.1, y: 0.35, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.4 Reinforcement learning results on the MATH dataset', memberIds: ['m6'] },
    { id: 'B140', page: 7, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P102', text: 'We train and evaluate CoLaR with RL on the challenging MATH dataset, using two base models. The results are presented in Table 2. Our analysis yields three key conclusions:', memberIds: ['m7'] },
    { id: 'B141', page: 7, box: { x: 0.1, y: 0.52, width: 0.8, height: 0.12 }, kind: 'paragraph', paragraphId: 'P103', text: '(1) Exploration is crucial for difficult problems. Post-training CoLaR-NLL with RL achieves up to 5.36% higher accuracy and an 82.8% reduction in reasoning length.', memberIds: ['m8'] },
    { id: 'B142', page: 7, box: { x: 0.1, y: 0.66, width: 0.8, height: 0.12 }, kind: 'paragraph', paragraphId: 'P104', text: '(2) Averaged rewards promote exploitation. Without averaging rewards, Llama-1B performance tends toward collapse while reasoning length converges to the upper limit.', memberIds: ['m9'] },
    { id: 'B143', page: 7, box: { x: 0.1, y: 0.80, width: 0.8, height: 0.10 }, kind: 'paragraph', paragraphId: 'P105', text: '(3) Base model quality impacts RL effectiveness. CoLaR demonstrates a larger performance gain on Qwen-1.5B compared to Llama-1B. This', memberIds: ['m10'] },

    // Page 8 (0-based, PDF page 9): floating Table 3 & Figure 5 interrupt P105 physically!
    { id: 'B145', page: 8, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.05 }, kind: 'caption', objectId: 'T3', text: 'Table 3: Out-of-domain generalization results on GSM-Hard achieving 41.2% accuracy.', memberIds: ['m11'] },
    { id: 'B146', page: 8, box: { x: 0.1, y: 0.14, width: 0.8, height: 0.08 }, kind: 'table', objectId: 'T3', text: 'Benchmark\tScore\nGSM-Hard\t41.2%', memberIds: ['m12'] },
    { id: 'B147', page: 8, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.05 }, kind: 'caption', objectId: 'F5', text: 'Figure 5: Case study of token similarity trajectories across compression factors.', memberIds: ['m13'] },
    { id: 'B151', page: 8, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P105', text: 'observation aligns with the findings of prior RL scaling studies showing stronger base models benefit more.', memberIds: ['m14'] },
    { id: 'B152', page: 8, box: { x: 0.1, y: 0.52, width: 0.8, height: 0.09 }, kind: 'paragraph', paragraphId: 'P106', text: 'We also observed that during RL training, CoLaR adapts its latent chain length automatically per difficulty level.', memberIds: ['m15'] },

    // Sections 4.5 and 4.7 own Table 3 and Figure 5 semantically via `mentions`
    { id: 'B160', page: 8, box: { x: 0.1, y: 0.65, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.5 Out-of-domain generalization', memberIds: ['m16'] },
    { id: 'B161', page: 8, box: { x: 0.1, y: 0.72, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P107', text: 'Table 3 summarizes out-of-domain generalization on GSM-Hard.', memberIds: ['m17'] },
    { id: 'B170', page: 9, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.7 Case study', memberIds: ['m18'] },
    { id: 'B171', page: 9, box: { x: 0.1, y: 0.18, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P108', text: 'Figure 5 visualizes informative token trajectories.', memberIds: ['m19'] },
  ]

  return {
    documentId: 'colar-paper',
    sourceHash: 'b'.repeat(64),
    extractionVersion: PDF_EXTRACTION_VERSION,
    structureVersion: PDF_STRUCTURE_VERSION,
    pageCount: 10,
    // Unnumbered PDF bookmarks (just like real LaTeX hyperref without bookmarksnumbered!)
    outline: [
      {
        id: 'o1', title: 'Method', page: 0, children: [
          { id: 'o1-3', title: 'Exploration with reinforcement learning', page: 0, children: [] },
        ],
      },
      {
        id: 'o2', title: 'Experiments', page: 5, children: [
          { id: 'o2-4', title: 'Reinforcement learning results on the MATH dataset', page: 7, children: [] },
          { id: 'o2-5', title: 'Out-of-domain generalization', page: 8, children: [] },
          { id: 'o2-7', title: 'Case study', page: 9, children: [] },
        ],
      },
    ],
    structure: {
      blocks,
      objects: [
        { id: 'T2', kind: 'table', page: 6, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.16 }, label: 'Table 2', caption: 'Table 2: RL performance on the MATH dataset comparing CoLaR-NLL and CoLaR-RL.', captionBlockId: 'B110', memberIds: ['m4', 'm5'], availability: 'inline', reasons: [] },
        { id: 'T3', kind: 'table', page: 8, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.14 }, label: 'Table 3', caption: 'Table 3: Out-of-domain generalization results on GSM-Hard achieving 41.2% accuracy.', captionBlockId: 'B145', memberIds: ['m11', 'm12'], availability: 'inline', reasons: [] },
        { id: 'F5', kind: 'figure', page: 8, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.05 }, label: 'Figure 5', caption: 'Figure 5: Case study of token similarity trajectories across compression factors.', captionBlockId: 'B147', memberIds: ['m13'], availability: 'inline', reasons: [] },
      ],
      links: [
        { from: 'B110', to: 'T2', kind: 'caption' },
        { from: 'B111', to: 'T2', kind: 'contains' },
        { from: 'B140', to: 'T2', kind: 'mentions' },
        { from: 'B145', to: 'T3', kind: 'caption' },
        { from: 'B146', to: 'T3', kind: 'contains' },
        { from: 'B161', to: 'T3', kind: 'mentions' },
        { from: 'B147', to: 'F5', kind: 'caption' },
        { from: 'B171', to: 'F5', kind: 'mentions' },
      ],
      warnings: [],
    },
  }
}

describe('structure-native page-free sag2-v4', () => {
  it('reproduces and fixes the full CoLaR Section 4.4 scenario across Chat LLM and JEV paths', async () => {
    const analysis = buildColarSection44Fixture()
    const { index, pages } = buildSag2Document(analysis)
    expect(index.version).toBe(SAG2_INDEX_VERSION)
    const hierarchy = index.hierarchy!

    // 1. Section 4.4 retains exact sectionNumber & verbatim numbered heading despite unnumbered PDF outline.
    const sec44 = hierarchy.sections.find(s => s.sectionNumber === '4.4')
    expect(sec44).toBeDefined()
    expect(sec44!.title).toBe('4.4 Reinforcement learning results on the MATH dataset')
    expect(sec44!.headingPath).toEqual([
      '4 Experiments',
      '4.4 Reinforcement learning results on the MATH dataset',
    ])

    // 2. Exactly 5 natural body paragraphs belong to Section 4.4; P105 is merged across p8 -> p9 into ONE unit!
    const body44 = hierarchy.units.filter(u => u.kind === 'paragraph' && u.sectionId === sec44!.id)
    expect(body44).toHaveLength(5)
    expect(body44.map(u => u.logicalId)).toEqual(['P102', 'P103', 'P104', 'P105', 'P106'])
    const p105 = body44.find(u => u.logicalId === 'P105')!
    expect(p105.sourceSpans).toHaveLength(2)
    expect(p105.sourceSpans.map(s => s.page)).toEqual([7, 8])
    expect(p105.text).toContain('This observation aligns with the findings of prior RL scaling studies')
    // No page-derived unit IDs anywhere!
    for (const u of hierarchy.units) {
      expect(u.id).not.toMatch(/^p\d+-/)
    }

    // 3. Floating Table 3 & Figure 5 belong semantically to 4.5 & 4.7, never polluting Section 4.4's card!
    const card44 = hierarchy.sectionCards.find(c => c.sectionId === sec44!.id)!
    expect(card44.objectLabels).toContain('Table 2')
    expect(card44.objectLabels).not.toContain('Table 3')
    expect(card44.objectLabels).not.toContain('Figure 5')
    expect(card44.representativeSnippets.join(' ')).not.toMatch(/Table 3|Figure 5|GSM-Hard/)
    expect(card44.leadSnippet).toContain('We train and evaluate CoLaR with RL')

    // 4. Serialized v4 round-trips cleanly with canonical provenance check.
    expect(parseSag2Index(JSON.stringify(index), pages, {
      documentId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      analysis,
    })).toEqual(index)

    // 5. Chat LLM path: colloquial Chinese query "文章的4.4部分的强化学习相关内容讲了什么？"
    const query = '文章的4.4部分的强化学习相关内容讲了什么？'
    expect(extractSectionReferences(query)).toEqual(['4.4'])

    const seenDecisionPayloads: string[] = []
    const chatLlm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return JSON.stringify({
          standaloneQuery: query,
          lexicalVariants: ['reinforcement learning', 'MATH dataset', 'RL'],
        })
      }
      seenDecisionPayloads.push(prompt)
      const jsonStr = prompt.trim().split('\n').at(-1)!
      const parsed = JSON.parse(jsonStr) as { candidates?: Array<{ id: string; heading?: string; page?: unknown }> }
      // Decision payload must contain ZERO `page` fields!
      for (const c of parsed.candidates ?? []) {
        expect(c.page).toBeUndefined()
      }
      // Even if the selector only explicitly selects 2 of 4.4's paragraphs, explicit leaf scope protects all 5!
      const ids = (parsed.candidates ?? []).filter(c => c.heading?.includes('4.4')).slice(0, 2).map(c => c.id)
      return JSON.stringify({ selectedIds: ids, sufficient: true, bridgeTerms: [] })
    })

    const chatResult = await retrieveSag2(index, query, chatLlm)
    expect(chatResult.sag2.sectionSelectionUsed).toBe(false)
    expect(chatResult.sag2.selectedSectionIds).toEqual([sec44!.id])
    for (const para of body44) {
      expect(chatResult.evidenceCandidates!.some(c => c.unitId === para.id)).toBe(true)
    }
    // Linked Table 2 is also included!
    expect(chatResult.evidenceCandidates!.some(c => c.label === 'Table 2')).toBe(true)

    // 6. Rendered citation pool contains verbatim numbered heading and NO `第 8 页` headers,
    //    while cross-page sentences resolve to exact page-local navigation targets!
    const pool = buildSentenceCitationPool(
      [{ documentId: analysis.documentId, paperLabel: 'CoLaR' }],
      [chatResult],
    )
    expect(pool.context).toContain('[4 Experiments > 4.4 Reinforcement learning results on the MATH dataset]')
    expect(pool.context).toContain('[Table 2 · 4 Experiments > 4.4 Reinforcement learning results on the MATH dataset]')
    expect(pool.context).not.toContain('第 8 页')
    expect(pool.context).not.toContain('第 9 页')

    // Sentence wholly on p8 (0-based page 7) -> page 7
    const p8Citation = [...pool.citations.values()].find(c => c.quote.includes('Exploration is crucial'))!
    expect(p8Citation.page).toBe(7)
    expect(p8Citation.region).toEqual(analysis.structure.blocks.find(b => b.id === 'B141')!.box)

    // Sentence wholly on p9 (0-based page 8) -> page 8
    const p9Citation = [...pool.citations.values()].find(c => c.quote.includes('adapts its latent chain length'))!
    expect(p9Citation.page).toBe(8)
    expect(p9Citation.region).toEqual(analysis.structure.blocks.find(b => b.id === 'B152')!.box)

    // Cross-page straddling sentence ("This" on p8 + "observation aligns with..." on p9) ->
    // LLM saw the complete sentence, viewer gets an authentic page-local quote searchable on p9!
    const straddle = [...pool.citations.values()].find(c =>
      (c.evidenceText ?? c.quote).includes('This observation aligns with'))!
    expect(straddle.evidenceText).toBe('This observation aligns with the findings of prior RL scaling studies showing stronger base models benefit more.')
    expect(straddle.page).toBe(8)
    expect(straddle.region).toEqual(analysis.structure.blocks.find(b => b.id === 'B151')!.box)
    expect(findEvidenceRanges(pages[8], straddle.quote).length).toBeGreaterThan(0)

    // Rendered answer links cleanly to p9 with authentic quote
    const rendered = materializeSentenceCitations(`该结论与已有扩展研究一致 [${straddle.id}]。`, pool.citations)
    const hrefMatch = /\((paper-source:[^)]+)\)/.exec(rendered)
    expect(hrefMatch).not.toBeNull()
    expect(parseEvidenceHref(hrefMatch![1])).toMatchObject({
      documentId: analysis.documentId,
      startPage: 8,
      endPage: 8,
      quote: straddle.quote,
    })

    // 7. JEV / System One hierarchical decision path satisfies the same page-free & complete-coverage invariants!
    const jevPayloads: Array<Record<string, unknown>> = []
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      jevPayloads.push(body)
      const cands = body.state.candidates as Record<string, { heading?: string; page?: unknown }> | undefined
      if (cands) {
        for (const payload of Object.values(cands)) {
          expect(payload.page).toBeUndefined()
        }
      }
      const answers = Object.fromEntries(Object.keys(body.questions).map(key => {
        if (key === 'sufficient') return [key, { type: 'noul', noul: 0.95 }]
        const cand = cands?.[key]
        const score = cand?.heading?.includes('4.4') ? 0.91 : 0.15
        return [key, { type: 'noul', noul: score }]
      }))
      return new Response(JSON.stringify({ answers }))
    }) as unknown as typeof fetch

    const jevDecision = createSystemOneHierarchicalDecision({
      mode: 'jev',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'jev-test',
      apiKey: 'secret',
    }, { fetchImpl })

    const jevResult = await retrieveSag2(index, query, chatLlm, { hierarchicalDecision: jevDecision })
    expect(jevPayloads.length).toBeGreaterThan(0)
    for (const para of body44) {
      expect(jevResult.evidenceCandidates!.some(c => c.unitId === para.id)).toBe(true)
    }
  })

  it('keeps natural paragraphs, formulas, and objects 1:1 without virtual merging and expands adjacent formula prose locally', () => {
    const analysis = buildStructuredPaper()
    const { index } = buildSag2Document(analysis)
    const units = index.hierarchy!.units

    // Intro prose, standalone formula E1, and post-formula explanation stay distinct 1:1 units!
    const methodUnits = units.filter(u => u.heading?.includes('2 Method'))
    const formulaUnit = methodUnits.find(u => u.kind === 'formula')!
    const introUnit = methodUnits.find(u => u.text.includes('We optimize the following objective:'))!
    const explainUnit = methodUnits.find(u => u.text.includes('where lambda controls regularization strength.'))!
    const figUnit = methodUnits.find(u => u.kind === 'figure')!

    expect(formulaUnit.objectIds).toEqual(['E1'])
    expect(formulaUnit.label).toBe('(1)')
    expect(formulaUnit.physicalPrevId).toBe(introUnit.id)
    expect(formulaUnit.physicalNextId).toBe(explainUnit.id)
    expect(explainUnit.mentionedObjectIds).toEqual(['F1'])
    // Figure 1 is semantically owned by Section 2 Method via `mentions` from B6 (even though physically on page 2).
    expect(figUnit.sectionId).toBe(explainUnit.sectionId)
    expect(figUnit.referencedSectionIds).toEqual([explainUnit.sectionId])
  })

  it('parses formal and colloquial EN/ZH section references while rejecting false positives', () => {
    // Positive cases
    expect(extractSectionReferences('文章的4.4部分的强化学习相关内容讲了什么？')).toEqual(['4.4'])
    expect(extractSectionReferences('请总结第4.4节和4.5小节以及§4.6，还有附录A.2')).toEqual(['4.4', '4.5', '4.6', 'A.2'])
    expect(extractSectionReferences('See Section 4.4, Sec. 3.1, Chapter 2, and Appendix A.')).toEqual(['4.4', '3.1', '2', 'A'])
    expect(extractSectionReferences('4.4章和4.4节以及附录A')).toEqual(['4.4', 'A'])

    // Negative cases
    expect(extractSectionReferences('Accuracy improved by 4.4% and 4.4％ with 4.4倍 speedup.')).toEqual([])
    expect(extractSectionReferences('See Table 4.4, Figure 4.4, Eq. (4.4), and v4.4 release.')).toEqual([])
    expect(extractSectionReferences('mobile apps are fast; Section 4.4% is invalid')).toEqual([])
    expect(extractSectionReferences('第14.4节的内容')).toEqual(['14.4'])

    // Heading number extraction
    expect(extractSectionNumber('4.4 Reinforcement learning results')).toBe('4.4')
    expect(extractSectionNumber('Appendix A Additional Proofs')).toBe('A')
    expect(extractSectionNumber('Appendix A.2 Hyperparameters')).toBe('A.2')
    expect(extractSectionNumber('附录A 补充实验')).toBe('A')
    expect(extractSectionNumber('A New Method for Reasoning')).toBeUndefined()
    expect(extractSectionNumber('2026 Proceedings')).toBeUndefined()
  })

  it('gives original explicit user section references strict precedence over planner-rewritten references', async () => {
    const llm = vi.fn(async () => JSON.stringify({
      standaloneQuery: 'Explain Section 4.3 reinforcement learning results',
      lexicalVariants: ['reinforcement learning'],
    }))
    const plan = await buildQueryPlan({
      query: '文章的4.4部分的强化学习相关内容讲了什么？',
      history: [],
      needsRewrite: false,
      needsBilingualExpansion: true,
      llm,
    })
    expect(plan.sectionReferences).toEqual(['4.4'])
  })

  it('preserves leaf headings intact when abbreviating deep heading paths', () => {
    const path = [
      '1 Very Long Top Level Chapter Name That Takes Up Significant Budget',
      '1.2 Intermediate Subsection With Detailed Technical Description',
      '1.2.3 Another Deeply Nested Parent Section Title',
      '1.2.3.4 Exact Target Leaf Heading',
    ]
    const formatted = formatHeadingPath(path, 60)
    expect(formatted).toContain('1.2.3.4 Exact Target Leaf Heading')
    expect(formatted.startsWith('… > ')).toBe(true)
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

  it('indexes headings and object labels in separate lexical fields while keeping topDistinctiveTerms body-only', () => {
    const analysis = buildColarSection44Fixture()
    const { index } = buildSag2Document(analysis)
    const units = index.hierarchy!.units
    const lexical = buildDocumentLexicalIndex(units)

    const hits44 = lexical.search(['4.4'])
    expect(hits44.length).toBeGreaterThan(0)
    expect(hits44.every(h => units[h.index].heading?.includes('4.4'))).toBe(true)

    const hitsTable2 = lexical.search(['Table 2'])
    expect(hitsTable2.some(h => units[h.index].label === 'Table 2')).toBe(true)

    // Body-only distinctive terms must NOT leak section-only numbers like "4.4" when absent from body text.
    const sec44Indices = units
      .map((u, idx) => ({ u, idx }))
      .filter(({ u }) => u.kind === 'paragraph' && u.heading?.includes('4.4'))
      .map(({ idx }) => idx)
    const bodyTerms = lexical.topDistinctiveTerms(sec44Indices, 10)
    expect(bodyTerms).not.toContain('4.4')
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

  it('expands linked figure captions and formula neighbors locally and runs targeted Hop 2 via explicit cross-section reference', async () => {
    const base = buildStructuredPaper()
    const extraBlocks = Array.from({ length: 18 }, (_, i) => ({
      id: `BF${i}`,
      page: 0,
      box: { x: 0.1, y: 0.3 + (i % 5) * 0.1, width: 0.8, height: 0.08 },
      kind: 'paragraph' as const,
      paragraphId: `P${20 + i}`,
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
          { id: 'B11', page: 3, box: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P10', text: 'Discussion of broader impact.', memberIds: ['t11'] },
          { id: 'B12', page: 3, box: { x: 0.1, y: 0.65, width: 0.8, height: 0.04 }, kind: 'heading', text: '5 Conclusion', memberIds: ['t12'] },
          { id: 'B13', page: 3, box: { x: 0.1, y: 0.72, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P11', text: 'We conclude our study here.', memberIds: ['t13'] },
        ],
      },
    }
    const { index } = buildSag2Document(analysis)
    const methodSec = index.hierarchy!.sections.find(s => s.title.includes('2 Method'))!
    const formulaUnit = index.hierarchy!.units.find(u => u.kind === 'formula')!
    const explainUnit = index.hierarchy!.units.find(u => u.text.includes('where lambda controls regularization strength.'))!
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
        return JSON.stringify({ selectedIds: [formulaUnit.id, explainUnit.id], sufficient: false, bridgeTerms: [] })
      }
      return JSON.stringify({ selectedIds: [expUnit.id], sufficient: true, bridgeTerms: [] })
    })

    const result = await retrieveSag2(index, 'How does the objective regularization work?', llm)
    expect(result.sag2.sectionSelectionUsed).toBe(true)
    expect(result.sag2.hops).toBe(2)
    expect(result.context).toContain('L = L_cls + lambda * L_reg')
    expect(result.context).toContain('We optimize the following objective:')
    expect(result.context).toContain('Figure 1: Two-stage architecture')
    expect(result.context).toContain('removing L_reg drops F1-score')
  })

  it('auto-batches JEV selectBlocks under 48 KiB with page-free structural metadata and preserves heading on tight envelopes', async () => {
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
      id: `u-p-P${i + 1}`,
      heading: `4 Experiments > 4.${i + 1} Experimental Setup`,
      kind: 'paragraph' as const,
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
    const firstState = (payloads[0].state as { candidates: Record<string, { heading?: string; page?: unknown }> }).candidates.p_0
    expect(firstState.heading).toBe('4 Experiments > 4.1 Experimental Setup')
    expect(firstState.page).toBeUndefined()
  })

  it('packs multi-paper evidence strictly within maxContextChars and trims single oversized units cleanly on sentence boundaries', () => {
    const { packed, truncated } = packEvidenceAcrossPapers(
      [{ documentId: 'doc-a', paperLabel: 'Paper A' }, { documentId: 'doc-b', paperLabel: 'Paper B' }],
      [
        [
          { documentId: 'doc-a', unitId: 'a1', order: 0, page: 0, heading: '1 Intro', text: 'Paper A primary result reaches 92.4%.', score: 0.95 },
          { documentId: 'doc-a', unitId: 'a2', order: 1, page: 0, heading: '1 Intro', text: 'Optional expanded neighbor text for Paper A that is quite long. '.repeat(4), score: 0.45, expanded: true },
        ],
        [
          { documentId: 'doc-b', unitId: 'b1', order: 0, page: 1, heading: '2 Eval', text: 'Paper B primary result reaches 90.1%.', score: 0.72 },
        ],
      ],
      220,
    )
    expect(truncated).toBe(true)
    expect(packed[0].items.map(i => i.unitId)).toEqual(['a1'])
    expect(packed[1].items.map(i => i.unitId)).toEqual(['b1'])

    // Single 3500-char paragraph under a tight 500-char budget trims cleanly to complete sentences instead of returning 0 items!
    const sentences = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1} reports a measured improvement of ${(10 + i * 0.5).toFixed(1)}%.`).join(' ')
    const singlePack = packEvidenceAcrossPapers(
      [{ documentId: 'doc-big', paperLabel: 'Big Paper' }],
      [[{ documentId: 'doc-big', unitId: 'u-big', order: 0, page: 0, heading: '4.4 Results', text: sentences, score: 0.99 }]],
      500,
    )
    expect(singlePack.truncated).toBe(true)
    expect(singlePack.packed[0].items).toHaveLength(1)
    const rendered = buildSentenceCitationPool(
      [{ documentId: 'doc-big', paperLabel: 'Big Paper' }],
      [{
        context: singlePack.packed[0].items[0].text,
        contextGroups: [{ pieces: [{ page: 0, label: '4.4 Results', text: singlePack.packed[0].items[0].text }] }],
      }],
    ).context
    expect(rendered.length).toBeLessThanOrEqual(500)
  })

  it('rejects tampered v4 indexes including missing hierarchy, altered spans, headings, order, graph edges, and coordinated edits', () => {
    const analysis = buildStructuredPaper()
    const { index, pages } = buildSag2Document(analysis)

    // 1. Tampered unit text
    const tampered = structuredClone(index)
    tampered.hierarchy!.units[0].text = 'Invented claim not in PDF.'
    expect(parseSag2Index(JSON.stringify(tampered), pages)).toBeUndefined()

    // 2. Tampered sourceSpan box
    const tamperedBox = structuredClone(index)
    tamperedBox.hierarchy!.units[0].sourceSpans[0].box = { x: 0.9, y: 0.9, width: 0.05, height: 0.05 }
    expect(parseSag2Index(JSON.stringify(tamperedBox), pages)).toBeUndefined()

    // 3. Unknown blockId
    const unknownBlock = structuredClone(index)
    unknownBlock.hierarchy!.units[0].sourceSpans[0].blockId = 'B999'
    unknownBlock.hierarchy!.units[0].anchorBlockId = 'B999'
    expect(parseSag2Index(JSON.stringify(unknownBlock), pages)).toBeUndefined()

    // 4. Deleted hierarchy on a managed production index (non-empty sourceHash) must be rejected!
    const missingHierarchy = structuredClone(index)
    delete missingHierarchy.hierarchy
    expect(parseSag2Index(JSON.stringify(missingHierarchy), pages)).toBeUndefined()

    // 5. Fabricated unit heading
    const fakeHeading = structuredClone(index)
    fakeHeading.hierarchy!.units[0].heading = '99 Fabricated Section'
    expect(parseSag2Index(JSON.stringify(fakeHeading), pages)).toBeUndefined()

    // 6. Reversed unit order
    const reversedOrder = structuredClone(index)
    reversedOrder.hierarchy!.units.reverse()
    expect(parseSag2Index(JSON.stringify(reversedOrder), pages)).toBeUndefined()

    // 7. Incomplete objectGraph (dropped edges) must fail completeness check!
    const droppedGraphEdges = structuredClone(index)
    droppedGraphEdges.hierarchy!.objectGraph.byObjectId.F1.mentioningUnitIds = []
    expect(parseSag2Index(JSON.stringify(droppedGraphEdges), pages)).toBeUndefined()

    // 8. Wrong object label mapping
    const wrongLabel = structuredClone(index)
    wrongLabel.hierarchy!.objectGraph.byLabelKey['table:9'] = ['F1']
    expect(parseSag2Index(JSON.stringify(wrongLabel), pages)).toBeUndefined()

    // 9. Coordinated tampering of both spansByPage and unit sourceSpan box caught when canonical analysis is provided!
    const coordinated = structuredClone(index)
    const newBox = { x: 0.42, y: 0.42, width: 0.2, height: 0.1 }
    coordinated.spansByPage![0].find(sp => sp.blockId === 'B2')!.box = newBox
    coordinated.hierarchy!.units[0].sourceSpans[0].box = newBox
    expect(parseSag2Index(JSON.stringify(coordinated), pages, {
      documentId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      analysis,
    })).toBeUndefined()
  })

  it('preserves short standalone formulas and tab-separated numeric table rows in kind-aware splitEvidenceSentences', () => {
    expect(splitEvidenceSentences('x = y (1)', 'formula')).toEqual(['x = y (1)'])
    expect(splitEvidenceSentences('95%', 'table')).toEqual(['95%'])
    const tableText = 'Tasks\tMNLI\tQNLI\nBERTBASE\t84.4\t88.4\nNo NSP\t83.9\t84.9'
    expect(splitEvidenceSentences(tableText, 'table')).toEqual([
      'Tasks MNLI QNLI',
      'BERTBASE 84.4 88.4',
      'No NSP 83.9 84.9',
    ])
  })

  it('keeps normal long paragraphs unsplit up to 3600 chars and splits extreme oversized tables on row boundaries', () => {
    const analysis = buildStructuredPaper()
    // 1800-char natural paragraph must remain ONE intact unit (no old 1200-char hard cut!)
    analysis.structure.blocks[1].text = 'OpticalMem preserves natural paragraph boundaries across long discussions. '.repeat(24).trim()

    // Extreme > 3600-char table splits cleanly on row boundaries with shared logicalId & sibling links
    const rows = Array.from({ length: 160 }, (_, i) => `Model-${String(i).padStart(3, '0')}\t${(80 + i * 0.1).toFixed(1)}\t${(90 + i * 0.05).toFixed(1)}\tbenchmark-score`)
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
    const introUnits = index.hierarchy!.units.filter(u => u.logicalId === 'P1')
    expect(introUnits).toHaveLength(1)

    const tableUnits = index.hierarchy!.units.filter(u => u.objectIds.includes('T9'))
    expect(tableUnits.length).toBeGreaterThan(1)
    expect(new Set(tableUnits.map(u => u.logicalId))).toEqual(new Set(['O:T9']))
    expect(tableUnits[0].nextPartId).toBe(tableUnits[1].id)
    expect(tableUnits[1].prevPartId).toBe(tableUnits[0].id)
    for (const u of tableUnits) {
      for (const line of u.text.split('\n')) {
        expect(line).toMatch(/^Model-\d{3}\t\d+\.\d\t\d+\.\d\tbenchmark-score$/)
      }
    }
    expect(parseSag2Index(JSON.stringify(index), pages)).toBeDefined()
  })

  it('merges cross-page hyphenated paragraph continuations deterministically and validates round-trip', () => {
    const analysis: PdfAnalysis = {
      documentId: 'paper-hyphen',
      sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.85, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'The authors achieve mini-', memberIds: ['t1'] },
          { id: 'B2', page: 1, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'mal latency overhead on mobile GPUs.', memberIds: ['t2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    expect(index.hierarchy!.units).toHaveLength(1)
    const unit = index.hierarchy!.units[0]
    // Preserves literal hyphen verbatim in source text while lexical tokenizer indexes joined form "minimal"!
    expect(unit.text).toBe('The authors achieve mini-mal latency overhead on mobile GPUs.')
    expect(sag2Tokenize(unit.text, { dedupe: true })).toContain('minimal')
    expect(unit.sourceSpans).toHaveLength(2)
    for (const sp of unit.sourceSpans) {
      expect(unit.text.slice(sp.textStart, sp.textEnd)).toBe(pages[sp.page].slice(sp.sourceStart, sp.sourceEnd))
    }
    expect(parseSag2Index(JSON.stringify(index), pages, {
      documentId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      analysis,
    })).toEqual(index)
  })

  it('expands parent section subtrees via childIds and preserves exact section matching', () => {
    const sections = [
      { id: 'S0', childIds: [], title: '1.3 Data', headingPath: ['1.3 Data'], sectionNumber: '1.3', startBlockOrdinal: 0, endBlockOrdinal: 1, origin: 'heading' as const, confidence: 'high' as const },
      { id: 'S1', childIds: ['S2', 'S3'], title: '3 Results', headingPath: ['3 Results'], sectionNumber: '3', startBlockOrdinal: 1, endBlockOrdinal: 2, origin: 'heading' as const, confidence: 'high' as const },
      { id: 'S2', parentId: 'S1', childIds: [], title: '3.1 Main Table', headingPath: ['3 Results', '3.1 Main Table'], sectionNumber: '3.1', startBlockOrdinal: 2, endBlockOrdinal: 3, origin: 'heading' as const, confidence: 'high' as const },
      { id: 'S3', parentId: 'S1', childIds: [], title: '3.2 Ablations', headingPath: ['3 Results', '3.2 Ablations'], sectionNumber: '3.2', startBlockOrdinal: 3, endBlockOrdinal: 4, origin: 'heading' as const, confidence: 'high' as const },
      { id: 'S4', childIds: [], title: '4.3 Analysis', headingPath: ['4.3 Analysis'], sectionNumber: '4.3', startBlockOrdinal: 4, endBlockOrdinal: 5, origin: 'heading' as const, confidence: 'high' as const },
    ]
    expect(matchSectionReferences(sections, ['3'])).toEqual(['S1'])
    expect(expandSectionSubtree(sections, ['S1'])).toEqual(['S1', 'S2', 'S3'])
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
      evidence: [{ id: 'u-p-P1', kind: 'paragraph', text: 'Short evidence.' }],
    })
    expect(res).toEqual({ sufficient: false, transportCalls: 0 })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reserves budget across four papers so later papers are not starved when shorter alternatives fit', () => {
    const papers = ['A', 'B', 'C', 'D'].map(id => ({ documentId: id, paperLabel: `Paper ${id}` }))
    const candidates = papers.map(p => [
      { documentId: p.documentId, unitId: `${p.documentId}-long`, order: 0, page: 0, heading: '1 Results', text: `Long high-score evidence for ${p.documentId}. `.repeat(12), score: 0.95 },
      { documentId: p.documentId, unitId: `${p.documentId}-short`, order: 1, page: 1, heading: '2 Summary', text: `Concise result for ${p.documentId} is 91%.`, score: 0.80 },
    ])
    const { packed } = packEvidenceAcrossPapers(papers, candidates, 900)
    expect(packed.every(p => p.items.length >= 1)).toBe(true)
  })

  // ── Codex Pass 1 mandatory regression suite (P0 / P1 / P2) ──

  it('P0-1: rejects intra-block negation omission tampering ("It did not improve." -> "It did improve.") even without canonical analysis', () => {
    const analysis: PdfAnalysis = {
      documentId: 'paper-neg',
      sourceHash: 'd'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P1', text: 'It did not improve.', memberIds: ['t1'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    expect(isValidPdfAnalysis(analysis)).toBe(true)
    const { index, pages } = buildSag2Document(analysis)
    const tampered = structuredClone(index)
    const u = tampered.hierarchy!.units[0]
    u.text = 'It did improve.'
    u.sourceSpans = [
      { ...u.sourceSpans[0], sourceStart: 0, sourceEnd: 6, textStart: 0, textEnd: 6 },
      { ...u.sourceSpans[0], sourceStart: 11, sourceEnd: 19, textStart: 7, textEnd: 15 },
    ]
    expect(parseSag2Index(JSON.stringify(tampered), pages)).toBeUndefined()
  })

  it('P0-2: preserves explicit section coverage even when selector rejects all candidates or picks distractors, and scales to 19 short paragraphs under 4000 chars', async () => {
    const colar = buildColarSection44Fixture()
    const { index: colarIndex, pages: colarPages } = buildSag2Document(colar)
    const query = '文章的4.4部分的强化学习相关内容讲了什么？'

    // Selector rejects every candidate -> all 5 Section 4.4 body paragraphs MUST still be preserved!
    const rejectingLlm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return JSON.stringify({ standaloneQuery: query, lexicalVariants: ['RL', 'MATH'] })
      }
      return JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] })
    })
    const rejectedRes = await retrieveSag2(colarIndex, query, rejectingLlm)
    expect(rejectedRes.sag2.scopeCoverage?.complete).toBe(true)
    expect(rejectedRes.sag2.scopeCoverage?.includedUnitIds).toHaveLength(5)
    expect(rejectedRes.evidenceCandidates!.filter(c => c.kind === 'paragraph' && c.heading?.includes('4.4'))).toHaveLength(5)
    expect(rejectedRes.evidenceCandidates!.some(c => c.label === 'Table 2')).toBe(true)

    // 19 short paragraphs in Section 4.4 under 4000-char desktop budget -> ALL 19 included via retrieveRagContext!
    const nineteen: PdfAnalysis = {
      documentId: 'paper-19',
      sourceHash: 'e'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [{ id: 'o1', title: '4.4 Results', page: 0, children: [] }],
      structure: {
        blocks: [
          { id: 'B0', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.4 Results', memberIds: ['m0'] },
          ...Array.from({ length: 19 }, (_, i) => ({
            id: `B${i + 1}`,
            page: i < 10 ? 0 : 1,
            box: { x: 0.1, y: 0.1 + (i % 10) * 0.08, width: 0.8, height: 0.05 },
            kind: 'paragraph' as const,
            paragraphId: `P${i + 1}`,
            text: `Finding ${i + 1} reaches ${(80 + i * 0.5).toFixed(1)}% accuracy.`,
            memberIds: [`m${i + 1}`],
          })),
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index: idx19, pages: pages19 } = buildSag2Document(nineteen)
    const acceptAll = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return JSON.stringify({ standaloneQuery: 'Explain Section 4.4 results', lexicalVariants: ['results'] })
      }
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string }> }
      return JSON.stringify({ selectedIds: (payload.candidates ?? []).map(c => c.id), sufficient: true, bridgeTerms: [] })
    })
    const rag19 = await retrieveRagContext(
      [{ documentId: 'paper-19', paperLabel: 'P19', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 1, summary: '', nodes: [] }, pages: pages19, sag2: idx19 }],
      'Explain Section 4.4 results',
      [],
      acceptAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(rag19.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)
    expect(rag19.retrievals[0].selected).toHaveLength(19)
    expect(rag19.context.length).toBeLessThanOrEqual(4000)

    // P0-3: Conflicting planner rewrite (4.4 -> 3.3) MUST NOT hijack final answer context!
    const conflictingLlm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return JSON.stringify({
          standaloneQuery: 'Explain Section 3.3 reinforcement learning',
          lexicalVariants: ['Section 3.3', 'GRPO', 'reinforcement learning'],
        })
      }
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; heading?: string }> }
      // Simulate selector picking the 3.3 distractor if present
      const distractor = (payload.candidates ?? []).find(c => c.heading?.includes('3.3'))
      return JSON.stringify({ selectedIds: distractor ? [distractor.id] : [], sufficient: true, bridgeTerms: [] })
    })
    const ragColar = await retrieveRagContext(
      [{ documentId: colar.documentId, paperLabel: 'CoLaR', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 9, summary: '', nodes: [] }, pages: colarPages, sag2: colarIndex }],
      query,
      [],
      conflictingLlm,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(ragColar.context).toContain('4.4 Reinforcement learning results on the MATH dataset')
    expect(ragColar.context).toContain('Exploration is crucial')
    expect(ragColar.context).toContain('Averaged rewards promote exploitation')
    expect(ragColar.context).toContain('Base model quality impacts RL effectiveness')
    expect(ragColar.context.length).toBeLessThanOrEqual(4000)
  })

  it('P1-1 & P2-3: rejects corrupted split siblings, invented card snippets, empty units, missing label lookups, and round-trips link-only objects', () => {
    const analysis = buildStructuredPaper()
    const rows = Array.from({ length: 160 }, (_, i) => `Model-${String(i).padStart(3, '0')}\t${(80 + i * 0.1).toFixed(1)}\tbenchmark-score`)
    analysis.structure.objects.push({
      id: 'T9', page: 2, kind: 'table', label: 'Table 9', box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
      availability: 'location-only', reasons: ['incomplete-layout'], memberIds: ['t9-m'],
    })
    // Link-only object membership (no block.objectId set!)
    const insertAt = analysis.structure.blocks.findIndex(b => b.page > 2)
    analysis.structure.blocks.splice(insertAt, 0, {
      id: 'B99', page: 2, kind: 'table', box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
      memberIds: ['t9-m'], text: rows.join('\n'),
    })
    analysis.structure.links.push({ from: 'B99', to: 'T9', kind: 'contains' })
    expect(isValidPdfAnalysis(analysis)).toBe(true)

    const { index, pages } = buildSag2Document(analysis)
    expect(parseSag2Index(JSON.stringify(index), pages)).toEqual(index)

    // Corrupted split siblings (removed links + bad partIndex)
    const badSiblings = structuredClone(index)
    for (const u of badSiblings.hierarchy!.units) {
      if (u.logicalId === 'O:T9') {
        delete u.prevPartId
        delete u.nextPartId
        u.partIndex = 42
      }
    }
    expect(parseSag2Index(JSON.stringify(badSiblings), pages)).toBeUndefined()

    // Invented section card snippet
    const fakeCard = structuredClone(index)
    fakeCard.hierarchy!.sectionCards[0].leadSnippet = 'Fabricated summary never in PDF.'
    expect(parseSag2Index(JSON.stringify(fakeCard), pages)).toBeUndefined()

    // Empty units on non-empty document
    const emptyUnits = structuredClone(index)
    emptyUnits.hierarchy!.units = []
    expect(parseSag2Index(JSON.stringify(emptyUnits), pages)).toBeUndefined()

    // Deleted label lookup
    const missingLabel = structuredClone(index)
    delete missingLabel.hierarchy!.objectGraph.byLabelKey['table:9']
    expect(parseSag2Index(JSON.stringify(missingLabel), pages)).toBeUndefined()

    // Duplicated graph membership
    const dupGraph = structuredClone(index)
    dupGraph.hierarchy!.objectGraph.byObjectId.F1.unitIds.push(dupGraph.hierarchy!.objectGraph.byObjectId.F1.unitIds[0])
    expect(parseSag2Index(JSON.stringify(dupGraph), pages)).toBeUndefined()
  })

  it('P1-2: resolves same-page discontinuous column continuations to searchable local quotes with valid region boxes', () => {
    const leftBox = { x: 0.08, y: 0.80, width: 0.38, height: 0.10 }
    const rightBox = { x: 0.54, y: 0.12, width: 0.38, height: 0.10 }
    const analysis: PdfAnalysis = {
      documentId: 'paper-2col-split',
      sourceHash: 'f'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: leftBox, kind: 'paragraph', paragraphId: 'P1', text: 'The intervention improves', memberIds: ['m1'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.4, width: 0.8, height: 0.2 }, kind: 'caption', objectId: 'T1', text: 'Table 3 shows the values.', memberIds: ['m2'] },
          { id: 'B3', page: 0, box: rightBox, kind: 'paragraph', paragraphId: 'P1', text: 'the average accuracy significantly on benchmarks.', memberIds: ['m3'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.4, width: 0.8, height: 0.2 }, label: 'Table 3', caption: 'Table 3 shows the values.', captionBlockId: 'B2', memberIds: ['m2'], availability: 'inline', reasons: [] },
        ],
        links: [{ from: 'B2', to: 'T1', kind: 'caption' }],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    const p1 = index.hierarchy!.units.find(u => u.logicalId === 'P1')!
    expect(p1.text).toBe('The intervention improves the average accuracy significantly on benchmarks.')
    const pool = buildSentenceCitationPool(
      [{ documentId: analysis.documentId }],
      [{
        context: p1.text,
        contextGroups: [{
          pieces: [{
            page: 0,
            label: p1.heading,
            kind: p1.kind,
            text: p1.text,
            spans: p1.sourceSpans.map(sp => ({ start: sp.textStart, end: sp.textEnd, box: sp.box, page: sp.page })),
          }],
        }],
      }],
    )
    const citation = pool.citations.get('S1')!
    expect(citation.evidenceText).toBe('The intervention improves the average accuracy significantly on benchmarks.')
    expect(citation.region).toEqual(rightBox)
    expect(findEvidenceRanges(pages[0], citation.quote).length).toBeGreaterThan(0)
  })

  it('P1-3 & P2-2: preserves compound hyphens (state-of-the-art, cross-entropy, non-linear) while repairing discretionary hyphens without false splitting at 3600 chars', () => {
    const analysis: PdfAnalysis = {
      documentId: 'paper-compounds',
      sourceHash: '1'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P1', text: 'We achieve state-of-', memberIds: ['m1'] },
          { id: 'B2', page: 1, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P1', text: 'the-art accuracy.', memberIds: ['m2'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.3, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P2', text: 'Using cross-', memberIds: ['m3'] },
          { id: 'B4', page: 1, box: { x: 0.1, y: 0.3, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P2', text: 'entropy and non-', memberIds: ['m4'] },
          { id: 'B5', page: 1, box: { x: 0.5, y: 0.3, width: 0.4, height: 0.1 }, kind: 'paragraph', paragraphId: 'P2', text: 'linear layers with mini-', memberIds: ['m5'] },
          { id: 'B6', page: 1, box: { x: 0.5, y: 0.45, width: 0.4, height: 0.1 }, kind: 'paragraph', paragraphId: 'P2', text: 'mal overhead.', memberIds: ['m6'] },
          // Exactly 3600 physical CJK chars across two blocks -> 3600 joined chars (must NOT split!)
          { id: 'B7', page: 0, box: { x: 0.1, y: 0.6, width: 0.8, height: 0.2 }, kind: 'paragraph', paragraphId: 'P3', text: '测'.repeat(1800), memberIds: ['m7'] },
          { id: 'B8', page: 1, box: { x: 0.1, y: 0.6, width: 0.8, height: 0.2 }, kind: 'paragraph', paragraphId: 'P3', text: '试'.repeat(1800), memberIds: ['m8'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    const p1 = index.hierarchy!.units.find(u => u.logicalId === 'P1')!
    const p2 = index.hierarchy!.units.find(u => u.logicalId === 'P2')!
    const p3Units = index.hierarchy!.units.filter(u => u.logicalId === 'P3')

    expect(p1.text).toBe('We achieve state-of-the-art accuracy.')
    expect(p2.text).toBe('Using cross-entropy and non-linear layers with mini-mal overhead.')
    expect(sag2Tokenize(p2.text, { dedupe: true })).toContain('minimal')
    expect(sag2Tokenize(p2.text, { dedupe: true })).toContain('cross-entropy')
    expect(p3Units).toHaveLength(1)
    expect(p3Units[0].text).toHaveLength(3600)
    expect(parseSag2Index(JSON.stringify(index), pages, {
      documentId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      analysis,
    })).toEqual(index)
  })

  it('P1-4, P2-4 & P2-5: keeps formula punctuation intact, handles short table/CJK cells, rejects punctuation-only formulas, and escapes literal [S2] markers', () => {
    expect(splitEvidenceSentences('x! = 120', 'formula')).toEqual(['x! = 120'])
    expect(splitEvidenceSentences('---', 'formula')).toEqual([])
    expect(splitEvidenceSentences('0', 'table')).toEqual(['0'])
    expect(splitEvidenceSentences('5%', 'table')).toEqual(['5%'])
    expect(splitEvidenceSentences('准确率。', 'paragraph')).toEqual(['准确率。'])

    const longRow = `ModelA\t${Array.from({ length: 80 }, (_, i) => `m${i}=${i}`).join('\t')}`
    expect(longRow.length).toBeGreaterThan(450)
    expect(splitEvidenceSentences(longRow, 'table')).toHaveLength(1)

    const pool = buildSentenceCitationPool(
      [{ documentId: 'doc-1', paperLabel: 'Paper [S9]' }],
      [{
        context: 'Claim with [S20] reference.',
        contextGroups: [{ pieces: [{ page: 0, label: '4.4 [S2] Results', text: 'Claim with [S20] reference.' }] }],
      }],
    )
    expect(pool.context).not.toContain('[S2]')
    expect(pool.context).not.toContain('[S9]')
    expect(pool.context).not.toContain('[S20]')
    expect(pool.context).toContain('[S1] Claim with (S20) reference.')
    // Navigation quote remains verbatim!
    expect(pool.citations.get('S1')?.quote).toBe('Claim with [S20] reference.')
  })

  it('P1-5: prevents a single 3600-char paper from starving a second 3600-char paper under a 4000-char budget', () => {
    const makeBigPara = (tag: string) => Array.from(
      { length: 30 },
      (_, i) => `${tag} sentence ${i + 1} achieves ${(70 + i).toFixed(1)}% accuracy on the benchmark dataset with strong stability.`,
    ).join(' ')
    const { packed } = packEvidenceAcrossPapers(
      [{ documentId: 'doc-a', paperLabel: 'Paper A' }, { documentId: 'doc-b', paperLabel: 'Paper B' }],
      [
        [{ documentId: 'doc-a', unitId: 'u-a', order: 0, page: 0, heading: '4.4 Results A', text: makeBigPara('Alpha'), score: 0.95 }],
        [{ documentId: 'doc-b', unitId: 'u-b', order: 0, page: 0, heading: '4.4 Results B', text: makeBigPara('Beta'), score: 0.90 }],
      ],
      4000,
    )
    expect(packed[0].items).toHaveLength(1)
    expect(packed[1].items).toHaveLength(1)
    const rendered = buildSentenceCitationPool(
      [{ documentId: 'doc-a', paperLabel: 'Paper A' }, { documentId: 'doc-b', paperLabel: 'Paper B' }],
      packed.map(p => ({
        context: p.items.map(i => i.text).join('\n'),
        contextGroups: p.items.map(i => ({ pieces: [{ page: i.page, label: i.heading, text: i.text }] })),
      })),
    ).context
    expect(rendered.length).toBeLessThanOrEqual(4000)
    expect(rendered).toContain('Alpha sentence 1')
    expect(rendered).toContain('Beta sentence 1')
  })

  it('P1-6: suppresses Chat provisionalSufficient and checkSufficient when evidence was materially truncated', async () => {
    const bigText = 'Detailed experimental finding about latent reinforcement learning scaling. '.repeat(60)
    const candidates = Array.from({ length: 10 }, (_, i) => ({
      id: `u-p-P${i + 1}`,
      heading: `4.${i + 1} Section`,
      kind: 'paragraph' as const,
      text: bigText,
    }))
    const llm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Decide whether')) {
        return JSON.stringify({ sufficient: true, bridgeTerms: [] })
      }
      return JSON.stringify({ selectedIds: [candidates[0].id], sufficient: true, bridgeTerms: [] })
    })
    const decision = createChatHierarchicalDecision(llm)
    const sel = await decision.selectBlocks({
      query: 'What are all findings?',
      candidates,
      selectedSoFar: [],
      limit: 4,
      hop: 1,
      maxHops: 2,
    })
    expect(sel.provisionalSufficient).toBe(false)

    const suff = await decision.checkSufficient({ query: 'What are all findings?', evidence: candidates })
    expect(suff.sufficient).toBe(false)
  })

  it('P1-7, P1-8 & P1-9: reconciles flattened bookmarks into numeric parent/child tree, resists outline fallback collisions, fixes section grammar edge cases, and round-trips long outline titles', () => {
    // Section grammar edge cases
    expect(extractSectionNumber('4.4% Faster')).toBeUndefined()
    expect(extractSectionNumber('4.4倍加速')).toBeUndefined()
    expect(extractSectionNumber('4.4实验结果')).toBe('4.4')
    expect(extractSectionNumber('4.4节实验')).toBe('4.4')
    expect(extractSectionNumber('Appendix A. Proofs')).toBe('A')
    expect(extractSectionNumber('A.1. Results')).toBe('A.1')
    expect(extractSectionReferences('See Sec.4.4 and Appendix A.')).toEqual(['4.4', 'A'])
    expect(extractSectionReferences('Section 4.4 % is a percentage')).toEqual([])

    // Flattened outline + unmatched bookmark on same page as genuine 4.4 heading + 300-char outline title
    const longTitle = `1 ${'Long Chapter Title Segment '.repeat(12)}End`.trim()
    const analysis: PdfAnalysis = {
      documentId: 'paper-flat-outline',
      sourceHash: '2'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [
        { id: 'o0', title: longTitle, page: 0, children: [] },
        { id: 'o1', title: 'Experiments', page: 0, children: [] },
        { id: 'o2', title: '4 Other Unmatched Bookmark', page: 1, children: [] },
        { id: 'o3', title: 'Results', page: 1, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Experiments', memberIds: ['m1'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P1', text: 'Overview of experiments.', memberIds: ['m2'] },
          { id: 'B3', page: 1, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.4 Results', memberIds: ['m3'] },
          { id: 'B4', page: 1, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P2', text: 'Detailed 4.4 results on MATH.', memberIds: ['m4'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    expect(isValidPdfAnalysis(analysis)).toBe(true)
    const { index, pages } = buildSag2Document(analysis)
    const sec4 = index.hierarchy!.sections.find(s => s.sectionNumber === '4')!
    const sec44 = index.hierarchy!.sections.find(s => s.sectionNumber === '4.4')!
    expect(sec44).toBeDefined()
    expect(sec4.childIds).toContain(sec44.id)
    expect(expandSectionSubtree(index.hierarchy!.sections, [sec4.id])).toContain(sec44.id)
    expect(parseSag2Index(JSON.stringify(index), pages, {
      documentId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      analysis,
    })).toEqual(index)

    // Verify a 300-char title ACTUALLY survives into SectionNode and round-trips cleanly!
    const longAnalysis: PdfAnalysis = {
      documentId: 'paper-long-outline',
      sourceHash: '3'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [{ id: 'o0', title: longTitle, page: 0, children: [] }],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P1', text: 'Body text under a long outline title.', memberIds: ['m1'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtLong = buildSag2Document(longAnalysis)
    expect(builtLong.index.hierarchy!.sections.some(s => s.title === longTitle)).toBe(true)
    expect(parseSag2Index(JSON.stringify(builtLong.index), builtLong.pages, {
      documentId: longAnalysis.documentId,
      sourceHash: longAnalysis.sourceHash,
      analysis: longAnalysis,
    })).toEqual(builtLong.index)
  })

  // ── Codex Pass 2 regression suite ──

  it('Pass 2 P0-2 & P2-5: requiredScope survives packing ahead of distractors and per-paper clippedUnitIds marks scopeCoverage incomplete', async () => {
    const bigReq = Array.from({ length: 40 }, (_, i) => `Section 2 finding ${i + 1} improves accuracy by ${(i + 1).toFixed(1)}% on the MATH dataset.`).join(' ')
    const distractor = Array.from({ length: 30 }, (_, i) => `Section 1 unrelated background sentence ${i + 1} with lots of filler text to occupy budget.`).join(' ')
    const { packed } = packEvidenceAcrossPapers(
      [{ documentId: 'doc-p', paperLabel: 'Paper' }],
      [[
        { documentId: 'doc-p', unitId: 'u-sec2', order: 1, page: 1, heading: '2 Target', text: bigReq, score: 0.7, requiredScope: true },
        { documentId: 'doc-p', unitId: 'u-sec1', order: 0, page: 0, heading: '1 Distractor', text: distractor, score: 0.99 },
      ]],
      1200,
    )
    expect(packed[0].items.map(i => i.unitId)).toEqual(['u-sec2'])
    expect(packed[0].clippedUnitIds).toEqual(['u-sec2'])
  })

  it('Pass 2 P0-3: rejects cross-category planner rewrite (Explain Table 2 -> Section 3.3 + Table 3) without injecting mandatory Section 3.3', async () => {
    const colar = buildColarSection44Fixture()
    const { index, pages } = buildSag2Document(colar)
    const badRewriteLlm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Prepare a retrieval plan')) {
        return JSON.stringify({
          standaloneQuery: 'Explain Section 3.3 and Table 3',
          lexicalVariants: ['Section 3.3', 'Table 3', 'MATH'],
        })
      }
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; label?: string }> }
      const t2 = (payload.candidates ?? []).find(c => c.label === 'Table 2')
      return JSON.stringify({ selectedIds: t2 ? [t2.id] : [], sufficient: true, bridgeTerms: [] })
    })
    const rag = await retrieveRagContext(
      [{ documentId: colar.documentId, paperLabel: 'CoLaR', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 9, summary: '', nodes: [] }, pages, sag2: index }],
      'Explain Table 2',
      [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      badRewriteLlm,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(rag.context).toContain('Table 2')
    expect(rag.context).not.toContain('3.3 Exploration')
    expect(rag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)
    expect(rag.retrievals[0].sag2?.scopeCoverage?.targets?.map(t => t.target)).toEqual(['object:table:2'])
  })

  it('Pass 2 P1-1: analysis-free validation rejects whole-block omissions, invented keywords, and self-referential physical links', () => {
    const analysis = buildStructuredPaper()
    const { index, pages } = buildSag2Document(analysis)

    // Remove a complete paragraph unit -> fails global block coverage!
    const droppedUnit = structuredClone(index)
    droppedUnit.hierarchy!.units = droppedUnit.hierarchy!.units.filter(u => u.logicalId !== 'P1').map((u, idx) => ({ ...u, order: idx }))
    expect(parseSag2Index(JSON.stringify(droppedUnit), pages)).toBeUndefined()

    // Invent a section card keyword not in body tokens -> rejected!
    const fakeKw = structuredClone(index)
    fakeKw.hierarchy!.sectionCards[0].topKeywords.push('inventedquantumkeyword')
    expect(parseSag2Index(JSON.stringify(fakeKw), pages)).toBeUndefined()

    // Self-referential physicalNextId -> rejected!
    const selfLoop = structuredClone(index)
    selfLoop.hierarchy!.units[0].physicalNextId = selfLoop.hierarchy!.units[0].id
    expect(parseSag2Index(JSON.stringify(selfLoop), pages)).toBeUndefined()
  })

  it('Pass 2 P1-2: includes all 60 feasible short explicit-section paragraphs under 4000-char budget', async () => {
    const sixty: PdfAnalysis = {
      documentId: 'paper-60',
      sourceHash: '4'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [{ id: 'o1', title: '4.4 Short Findings', page: 0, children: [] }],
      structure: {
        blocks: [
          { id: 'B0', page: 0, box: { x: 0.1, y: 0.02, width: 0.8, height: 0.03 }, kind: 'heading', text: '4.4 Short Findings', memberIds: ['m0'] },
          ...Array.from({ length: 60 }, (_, i) => ({
            id: `B${i + 1}`,
            page: i < 30 ? 0 : 1,
            box: { x: 0.1, y: 0.06 + (i % 30) * 0.03, width: 0.8, height: 0.02 },
            kind: 'paragraph' as const,
            paragraphId: `P${i + 1}`,
            text: `Item ${i + 1}: score ${(70 + i * 0.1).toFixed(1)}%.`,
            memberIds: [`m${i + 1}`],
          })),
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(sixty)
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))
    const rag = await retrieveRagContext(
      [{ documentId: 'paper-60', paperLabel: 'P60', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 1, summary: '', nodes: [] }, pages, sag2: index }],
      'Summarize Section 4.4',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(rag.retrievals[0].selected).toHaveLength(60)
    expect(rag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)
    expect(rag.context.length).toBeLessThanOrEqual(4000)
  })

  it('Pass 2 P1-4, P1-5 & P2-4: preserves 445-char complete prose sentences, packs asymmetric papers identically in both orders, and prevents [S2] header collisions', () => {
    const longSentence = 'Although the preliminary ablation experiments across multiple reasoning benchmarks initially suggested a large gain from deeper latent recursion, controlling for exact token budgets and base model initialization across five independent seeds revealed that the observed difference was not significant.'
    expect(longSentence.length).toBeGreaterThan(280)
    const longerSentence = `${longSentence.slice(0, -1)} under strict statistical testing across GSM8K, MATH, AIME, and OlympiadBench with paired bootstrap confidence intervals spanning every model size from 1B to 7B parameters.`
    expect(longerSentence.length).toBeGreaterThan(440)
    const split = splitEvidenceSentences(longerSentence, 'paragraph')
    expect(split).toEqual([longerSentence])

    // Asymmetric order-independence: indivisible >2400-char table row + splittable >3500-char paragraph under 4000 budget!
    const tableRow = `Row\t${Array.from({ length: 300 }, (_, i) => `col${i}=${i * 11}`).join('\t')}`
    const splittable = Array.from({ length: 30 }, (_, i) => `Paragraph sentence ${i + 1} reports a clean measurable gain of ${(10 + i).toFixed(1)}% over baseline methods with consistent variance across trials.`).join(' ')
    expect(tableRow.length).toBeGreaterThan(2400)
    expect(splittable.length).toBeGreaterThan(3500)
    const tableCand = { documentId: 'doc-t', unitId: 'u-t', order: 0, page: 0, kind: 'table' as const, label: 'Table 1', text: tableRow, score: 0.9 }
    const paraCand = { documentId: 'doc-p', unitId: 'u-p', order: 0, page: 0, kind: 'paragraph' as const, heading: '4.4 Results', text: splittable, score: 0.9 }

    const order1 = packEvidenceAcrossPapers(
      [{ documentId: 'doc-t', paperLabel: 'T' }, { documentId: 'doc-p', paperLabel: 'P' }],
      [[tableCand], [paraCand]],
      4000,
    )
    const order2 = packEvidenceAcrossPapers(
      [{ documentId: 'doc-p', paperLabel: 'P' }, { documentId: 'doc-t', paperLabel: 'T' }],
      [[paraCand], [tableCand]],
      4000,
    )
    expect(order1.packed[0].items).toHaveLength(1)
    expect(order1.packed[1].items).toHaveLength(1)
    expect(order2.packed[0].items).toHaveLength(1)
    expect(order2.packed[1].items).toHaveLength(1)
    expect(order1.packed[0].items[0].text).toBe(tableRow)
    expect(order2.packed[1].items[0].text).toBe(tableRow)
    expect(order1.packed[1].clippedUnitIds).toEqual(['u-p'])
    expect(order2.packed[0].clippedUnitIds).toEqual(['u-p'])

    // Bare "S2" heading must NOT wrap as "[S2]"!
    const pool = buildSentenceCitationPool(
      [{ documentId: 'doc-h' }],
      [{ context: 'A single claim.', contextGroups: [{ pieces: [{ page: 0, label: 'S2', text: 'A single claim.' }] }] }],
    )
    expect(pool.context).toContain('[Section: S2]')
    expect(pool.context).not.toContain('\n[S2]\n')
    expect(pool.context.startsWith('[S2]\n')).toBe(false)
  })

  it('Pass 2 P1-6: strictly bounds Chat selectBlocks & checkSufficient serialized prompt sizes under 28,000 chars', async () => {
    const prompts: string[] = []
    const llm = vi.fn(async (prompt: string) => {
      prompts.push(prompt)
      expect(prompt.length).toBeLessThanOrEqual(28_000)
      if (prompt.startsWith('Decide whether')) return JSON.stringify({ sufficient: true, bridgeTerms: [] })
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string }> }
      return JSON.stringify({ selectedIds: payload.candidates?.slice(0, 1).map(c => c.id) ?? [], sufficient: true, bridgeTerms: [] })
    })
    const decision = createChatHierarchicalDecision(llm)
    const many = Array.from({ length: 48 }, (_, i) => ({
      id: `u-p-P${i + 1}`,
      heading: `4 Experiments > 4.${i + 1} Subsection`,
      kind: 'paragraph' as const,
      text: `Quoted "escaped" finding ${i + 1}: `.repeat(45),
    }))
    const sel = await decision.selectBlocks({ query: 'Summarize', candidates: many, selectedSoFar: [], limit: 8, hop: 1, maxHops: 2 })
    expect(sel.transportCalls).toBeGreaterThan(1)
    expect(sel.provisionalSufficient).toBe(false)

    const suff = await decision.checkSufficient({ query: 'Summarize', evidence: many })
    expect(suff.sufficient).toBe(false)
    expect(prompts.every(p => p.length <= 28_000)).toBe(true)
  })

  it('Pass 2 P1-7, P1-8, P2-2 & P2-3: rejects incompatible numeric parent (3 -> 4.4), parses coordinated section lists, normalizes double-space snippets, and enforces explicit block.objectId ownership', () => {
    // Coordinated section lists & multiplication rejection
    expect(extractSectionReferences('Compare Sections 4.4 and 4.5')).toEqual(['4.4', '4.5'])
    expect(extractSectionReferences('Compare Section 4.4 and 4.5')).toEqual(['4.4', '4.5'])
    expect(extractSectionReferences('参见附录 A.2 和 B.3')).toEqual(['A.2', 'B.3'])
    expect(extractSectionReferences('Section 4.4× faster')).toEqual([])

    // Missing parent "4" between "3 Training" and "4.4 Results" -> 4.4 must NOT become a child of 3!
    // Plus double-space prose snippet AND conflicting link claiming block with explicit objectId="T2" for "T1"!
    const analysis: PdfAnalysis = {
      documentId: 'paper-edge-pass2',
      sourceHash: '5'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [
        { id: 'o1', title: '3 Training', page: 0, children: [] },
        { id: 'o2', title: '4.4 Results', page: 1, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.04 }, kind: 'heading', text: '3 Training', memberIds: ['m1'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P1', text: 'The results  demonstrate a gain of 23% on all tasks during training.', memberIds: ['m2'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.4, width: 0.8, height: 0.08 }, kind: 'table', objectId: 'T2', text: 'ColA\tColB\n1\t2', memberIds: ['m3'] },
          { id: 'B4', page: 1, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.4 Results', memberIds: ['m4'] },
          { id: 'B5', page: 1, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, kind: 'paragraph', paragraphId: 'P2', text: 'Independent 4.4 evaluation results.', memberIds: ['m5'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.35, width: 0.8, height: 0.05 }, label: 'Table 1', memberIds: ['m3'], availability: 'inline', reasons: [] },
          { id: 'T2', kind: 'table', page: 0, box: { x: 0.1, y: 0.4, width: 0.8, height: 0.08 }, label: 'Table 2', memberIds: ['m3'], availability: 'inline', reasons: [] },
        ],
        links: [
          // Contradictory link trying to claim B3 (which explicitly declares objectId: 'T2') for T1!
          { from: 'B3', to: 'T1', kind: 'contains' },
          { from: 'B3', to: 'T2', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    const sec3 = index.hierarchy!.sections.find(s => s.sectionNumber === '3')!
    const sec44 = index.hierarchy!.sections.find(s => s.sectionNumber === '4.4')!
    expect(sec3.childIds).not.toContain(sec44.id)
    expect(sec44.parentId).toBeUndefined()
    // B3 stays exclusively with Table 2 (never stolen by Table 1), and double-space snippet round-trips cleanly!
    const t2Unit = index.hierarchy!.units.find(u => u.objectIds.includes('T2'))!
    expect(t2Unit.label).toBe('Table 2')
    expect(parseSag2Index(JSON.stringify(index), pages, {
      documentId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      analysis,
    })).toEqual(index)
  })

  it('Pass 3 P0-1: retains explicit object + explicit section targets outside maxPassages trimming and covers object-only sections', async () => {
    const analysis: PdfAnalysis = {
      documentId: 'paper-p3-p01',
      sourceHash: '6'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 3,
      outline: [
        { id: 'o1', title: '1 Overview', page: 0, children: [] },
        { id: 'o2', title: '2 Analysis', page: 1, children: [] },
        { id: 'o5', title: '5 Summary Table', page: 2, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'B0', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Overview', memberIds: ['m0'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.1 }, kind: 'table', objectId: 'T1', text: 'Table 1: Core benchmark metrics.\nModel\tAcc\nOurs\t94.2%', memberIds: ['m1'] },
          { id: 'B2', page: 1, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Analysis', memberIds: ['m2'] },
          ...Array.from({ length: 8 }, (_, i) => ({
            id: `BP${i + 1}`,
            page: 1,
            box: { x: 0.1, y: 0.12 + i * 0.09, width: 0.8, height: 0.07 },
            kind: 'paragraph' as const,
            paragraphId: `P${i + 1}`,
            text: `Section 2 analytical point ${i + 1} confirms stable convergence.`,
            memberIds: [`mp${i + 1}`],
          })),
          { id: 'B50', page: 2, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '5 Summary Table', memberIds: ['m50'] },
          { id: 'B51', page: 2, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.1 }, kind: 'table', objectId: 'T5', text: 'Table 5: Standalone section 5 summary.\nMetric\tScore\nF1\t91.0', memberIds: ['m51'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.1 }, label: 'Table 1', memberIds: ['m1'], availability: 'inline', reasons: [] },
          { id: 'T5', kind: 'table', page: 2, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.1 }, label: 'Table 5', memberIds: ['m51'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'B1', to: 'T1', kind: 'contains' },
          { from: 'B51', to: 'T5', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // Even with maxPassages = 8, Compare Table 1 with Section 2 retains BOTH Table 1 AND all 8 Section 2 paragraphs!
    const direct = await retrieveSag2(
      index,
      'Compare Table 1 with Section 2',
      rejectAll,
      { maxPassages: 8, hierarchicalDecision: createChatHierarchicalDecision(rejectAll) },
    )
    expect(direct.selected).toHaveLength(9)
    expect(direct.sag2.scopeCoverage?.complete).toBe(true)
    expect(direct.sag2.scopeCoverage?.targets?.map(t => t.target).sort()).toEqual(['object:table:1', 'section:2'])

    const combined = await retrieveRagContext(
      [{ documentId: analysis.documentId, paperLabel: 'P3', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 2, summary: '', nodes: [] }, pages, sag2: index }],
      'Compare Table 1 with Section 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 12_000 },
    )
    expect(combined.context).toContain('Table 1')
    expect(combined.context).toContain('Section 2 analytical point 8')
    expect(combined.retrievals[0].selected).toHaveLength(9)
    expect(combined.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)
    expect(combined.retrievals[0].sag2?.scopeCoverage?.targets?.map(t => t.target).sort()).toEqual(['object:table:1', 'section:2'])

    // Object-only section ("Explain Section 5") retains Table 5 with complete scopeCoverage!
    const objOnly = await retrieveRagContext(
      [{ documentId: analysis.documentId, paperLabel: 'P3', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 2, summary: '', nodes: [] }, pages, sag2: index }],
      'Explain Section 5',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(objOnly.context).toContain('Table 5')
    expect(objOnly.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)
    expect(objOnly.retrievals[0].sag2?.scopeCoverage?.targets).toEqual([
      expect.objectContaining({ target: 'section:5', kind: 'section', resolved: true, complete: true }),
    ])
  })

  it('Pass 3 P1-1: reserves budget per explicit scope target so Section 1 cannot starve Section 2, and errors explicitly if any resolved target gets 0 units', async () => {
    const makeParas = (sec: number, page: number) => Array.from({ length: 4 }, (_, i) => ({
      id: `B${sec}_${i + 1}`,
      page,
      box: { x: 0.1, y: 0.15 + i * 0.18, width: 0.8, height: 0.15 },
      kind: 'paragraph' as const,
      paragraphId: `P${sec}_${i + 1}`,
      text: Array.from({ length: 8 }, (_, s) => `Section ${sec} paragraph ${i + 1} sentence ${s + 1} gives detailed empirical measurements of latency and accuracy across datasets.`).join(' '),
      memberIds: [`m${sec}_${i + 1}`],
    }))
    const analysis: PdfAnalysis = {
      documentId: 'paper-p3-p11',
      sourceHash: '7'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [
        { id: 'o1', title: '1 Method', page: 0, children: [] },
        { id: 'o2', title: '2 Results', page: 1, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Method', memberIds: ['h1'] },
          ...makeParas(1, 0),
          { id: 'H2', page: 1, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Results', memberIds: ['h2'] },
          ...makeParas(2, 1),
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    const rag = await retrieveRagContext(
      [{ documentId: analysis.documentId, paperLabel: 'P11', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 1, summary: '', nodes: [] }, pages, sag2: index }],
      'Compare Sections 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(rag.context.length).toBeLessThanOrEqual(4000)
    expect(rag.context).toContain('Section 1 paragraph 1')
    expect(rag.context).toContain('Section 2 paragraph 1')
    const targets = rag.retrievals[0].sag2?.scopeCoverage?.targets ?? []
    expect(targets.map(t => t.target).sort()).toEqual(['section:1', 'section:2'])
    expect(targets.every(t => t.resolved && t.includedUnitIds.length >= 1)).toBe(true)
    expect(rag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(false)

    // Impossible budget (50 chars) where resolved explicit targets cannot fit -> throws explicit error instead of silently dropping!
    await expect(retrieveRagContext(
      [{ documentId: analysis.documentId, paperLabel: 'P11', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 1, summary: '', nodes: [] }, pages, sag2: index }],
      'Compare Sections 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 50 },
    )).rejects.toThrow('所指定章节或图表的内容超出了当前参考内容上限')
  })

  it('Pass 3 P1-2, P1-3 & P1-4: keeps top-level chapters at root across unnumbered headings, fixes Appendices A and B, and rejects partial/invented rewrites', async () => {
    // P1-3: coordinated lists strip item prefixes before anchored matching
    expect(extractSectionReferences('Appendices A and B')).toEqual(['A', 'B'])
    expect(extractSectionReferences('Appendix A.2 and Appendix B.3')).toEqual(['A.2', 'B.3'])
    expect(extractSectionReferences('Sections 1, 2, and 3.1')).toEqual(['1', '2', '3.1'])

    // P1-2: Abstract -> 1 Introduction -> 3 Training -> Optimization (child in outline) -> 4 Results (even if mis-nested under Optimization)
    const analysis: PdfAnalysis = {
      documentId: 'paper-p3-p12',
      sourceHash: '8'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [
        { id: 'o0', title: 'Abstract', page: 0, children: [] },
        { id: 'o1', title: '1 Introduction', page: 0, children: [] },
        {
          id: 'o3',
          title: '3 Training',
          page: 0,
          children: [
            {
              id: 'o3a',
              title: 'Optimization',
              page: 0,
              children: [
                { id: 'o4', title: '4 Results', page: 1, children: [] },
              ],
            },
          ],
        },
      ],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: 'Abstract', memberIds: ['m1'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Paper abstract text.', memberIds: ['m2'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Introduction', memberIds: ['m3'] },
          { id: 'B4', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Intro paragraph.', memberIds: ['m4'] },
          { id: 'B5', page: 0, box: { x: 0.1, y: 0.35, width: 0.8, height: 0.04 }, kind: 'heading', text: '3 Training', memberIds: ['m5'] },
          { id: 'B6', page: 0, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.04 }, kind: 'heading', text: 'Optimization', memberIds: ['m6'] },
          { id: 'B7', page: 0, box: { x: 0.1, y: 0.45, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P3', text: 'Optimization details.', memberIds: ['m7'] },
          { id: 'B8', page: 1, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Results', memberIds: ['m8'] },
          { id: 'B9', page: 1, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P4', text: 'Results paragraph.', memberIds: ['m9'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index } = buildSag2Document(analysis)
    const secIntro = index.hierarchy!.sections.find(s => s.sectionNumber === '1')!
    const secTrain = index.hierarchy!.sections.find(s => s.sectionNumber === '3')!
    const secOpt = index.hierarchy!.sections.find(s => s.title === 'Optimization')!
    const secRes = index.hierarchy!.sections.find(s => s.sectionNumber === '4')!
    expect(secIntro.parentId).toBeUndefined()
    expect(secTrain.parentId).toBeUndefined()
    expect(secOpt.parentId).toBe(secTrain.id)
    expect(secRes.parentId).toBeUndefined()
    expect(secRes.headingPath).toEqual(['4 Results'])

    // P1-4: partial object drop, partial section drop, and symmetric invented object are all rejected cleanly
    const hist = [{ role: 'user' as const, content: 'hi' }, { role: 'assistant' as const, content: 'ok' }]
    const partialObj = await buildQueryPlan({
      query: 'Compare Table 1 and Table 2',
      history: hist,
      needsRewrite: true,
      needsBilingualExpansion: false,
      llm: async () => JSON.stringify({ standaloneQuery: 'Explain Table 2', lexicalVariants: ['Table 2'] }),
    })
    expect(partialObj.standaloneQuery).toBe('Compare Table 1 and Table 2')
    expect(partialObj.rewritten).toBe(false)

    const partialSec = await buildQueryPlan({
      query: 'Compare Sections 1 and 2',
      history: hist,
      needsRewrite: true,
      needsBilingualExpansion: false,
      llm: async () => JSON.stringify({ standaloneQuery: 'Explain Section 1', lexicalVariants: ['Section 1'] }),
    })
    expect(partialSec.standaloneQuery).toBe('Compare Sections 1 and 2')
    expect(partialSec.rewritten).toBe(false)

    const inventedObj = await buildQueryPlan({
      query: 'Explain Section 2',
      history: hist,
      needsRewrite: true,
      needsBilingualExpansion: false,
      llm: async () => JSON.stringify({ standaloneQuery: 'Explain Section 2 and Table 3', lexicalVariants: ['Section 2', 'Table 3'] }),
    })
    expect(inventedObj.standaloneQuery).toBe('Explain Section 2')
    expect(inventedObj.rewritten).toBe(false)
  })

  it('Pass 3 P1-5, P1-6 & P1-8: exact-fit fast path, minViewCandidate fallback, monotonic S999->S1000 clipping, and 1050-item linear packing', () => {
    // P1-5 exact-fit fast path: single 3681-char paragraph under 4000 stays 100% unclipped
    const exactPara = Array.from({ length: 30 }, (_, i) => `Sentence ${i + 1} presents detailed ablations showing consistent gains across benchmarks with fixed seed ${100 + i} and standard error 0.1%.`).join(' ').slice(0, 3680) + '.'
    expect(exactPara.length).toBe(3681)
    const exactPack = packEvidenceAcrossPapers(
      [{ documentId: 'doc-exact' }],
      [[{ documentId: 'doc-exact', unitId: 'u-exact', order: 0, page: 0, kind: 'paragraph', heading: '4.4 Results', text: exactPara, score: 1 }]],
      4000,
    )
    expect(exactPack.truncated).toBe(false)
    expect(exactPack.packed[0].clippedUnitIds).toEqual([])
    expect(exactPack.packed[0].items[0].text).toBe(exactPara)

    // P1-5 minViewCandidate fallback: high-rank indivisible 2600-char table + lower-rank splittable paragraph in paper 1 alongside paper 2 under 3500 budget
    const bigRow = `Row\t${Array.from({ length: 320 }, (_, i) => `k${i}=${i}`).join('\t')}`
    expect(bigRow.length).toBeGreaterThan(2500)
    const splittablePara = Array.from({ length: 12 }, (_, i) => `Fallback paragraph sentence ${i + 1} explains the main finding clearly and concisely.`).join(' ')
    const fallbackPack = packEvidenceAcrossPapers(
      [{ documentId: 'doc-a', paperLabel: 'A' }, { documentId: 'doc-b', paperLabel: 'B' }],
      [
        [
          { documentId: 'doc-a', unitId: 'u-big', order: 0, page: 0, kind: 'table', label: 'Table 1', text: bigRow, score: 1.0 },
          { documentId: 'doc-a', unitId: 'u-small', order: 1, page: 0, kind: 'paragraph', heading: '2 Method', text: splittablePara, score: 0.7 },
        ],
        [
          { documentId: 'doc-b', unitId: 'u-b', order: 0, page: 0, kind: 'table', label: 'Table 2', text: bigRow.slice(0, 2200), score: 0.9 },
        ],
      ],
      3500,
    )
    // Both papers get represented (paper A falls back to splittable u-small instead of empty!)
    expect(fallbackPack.packed[0].items).toHaveLength(1)
    expect(fallbackPack.packed[1].items).toHaveLength(1)
    expect(fallbackPack.packed[0].items[0].unitId).toBe('u-small')

    // P1-6: 1800-row table crossing S999 -> S1000 retains monotonically non-decreasing text across budgets (never drops to 0!)
    const bigTable = Array.from({ length: 1800 }, (_, i) => `r${i}\t${i}`).join('\n')
    const budgets = [10_000, 11_000, 12_000, 14_000, 16_000, 17_000]
    let prevLen = 0
    for (const budget of budgets) {
      const res = packEvidenceAcrossPapers(
        [{ documentId: 'doc-s1000' }],
        [[{ documentId: 'doc-s1000', unitId: 'u-t', order: 0, page: 0, kind: 'table', label: 'Table 1', text: bigTable, score: 1 }]],
        budget,
      )
      expect(res.packed[0].items).toHaveLength(1)
      const keptLen = res.packed[0].items[0].text.length
      expect(keptLen).toBeGreaterThan(0)
      expect(keptLen).toBeGreaterThanOrEqual(prevLen)
      prevLen = keptLen
      const rendered = buildSentenceCitationPool(
        [{ documentId: 'doc-s1000' }],
        [{ context: keptLen.toString(), contextGroups: [{ pieces: [{ page: 0, label: 'Table 1', kind: 'table', text: res.packed[0].items[0].text }] }] }],
      )
      expect(rendered.context.length).toBeLessThanOrEqual(budget)
    }

    // P1-8: 1050 short candidates crossing S1000 pack smoothly within budget without spread overflow
    const manyShort = Array.from({ length: 1050 }, (_, i) => ({
      documentId: 'doc-many',
      unitId: `u-${i}`,
      order: i,
      page: 0,
      kind: 'paragraph' as const,
      heading: '1 Findings',
      text: `Item ${i}: x=${i}.`,
      score: 1 - i * 0.0005,
    }))
    const packedMany = packEvidenceAcrossPapers([{ documentId: 'doc-many' }], [manyShort], 46_000)
    expect(packedMany.packed[0].items.length).toBeGreaterThan(1000)
    const renderedMany = buildSentenceCitationPool(
      [{ documentId: 'doc-many' }],
      [{
        context: '',
        contextGroups: packedMany.packed[0].items.map(it => ({
          pieces: [{ page: 0, label: it.heading, kind: it.kind, text: it.text }],
        })),
      }],
    )
    expect(renderedMany.context.length).toBeLessThanOrEqual(46_000)
  })

  it('Pass 3 P1-7, P2-1, P2-2, P2-3 & P2-4: preserves short answers & 1300-char sentences, rejects gap/objectLabel tampering, keeps ambiguous link claims order-independent, and sanitizes header brackets', () => {
    // P1-7: short meaningful answers survive sentence splitting
    expect(splitEvidenceSentences('Did the intervention improve survival? No. The point estimate favored treatment.', 'paragraph')).toEqual([
      'Did the intervention improve survival?',
      'No.',
      'The point estimate favored treatment.',
    ])
    expect(splitEvidenceSentences('这个方法有效吗？否。随后实验验证了该结论。', 'paragraph')).toEqual([
      '这个方法有效吗？',
      '否。',
      '随后实验验证了该结论。',
    ])

    // P2-4: 1300-char single punctuated prose sentence stays ONE intact evidence item
    const longSingleSentence = `${Array.from({ length: 24 }, (_, i) => `clause ${i + 1} with carefully controlled hyperparameters and ablations`).join(', ')}.`
    expect(longSingleSentence.length).toBeGreaterThan(1300)
    expect(splitEvidenceSentences(longSingleSentence, 'paragraph')).toEqual([longSingleSentence])

    // P2-3: malformed bracket headers never fabricate [S2] or 【S2】 markers
    const sanitizedPool = buildSentenceCitationPool(
      [{ documentId: 'doc-br', paperLabel: 'Paper [S2] Report' }],
      [{
        context: '',
        contextGroups: [
          { pieces: [{ page: 0, label: 'S2] Summary', text: 'First claim here.' }] },
          { pieces: [{ page: 0, label: 'Results [S2', text: 'Second claim here.' }] },
          { pieces: [{ page: 0, label: '【S2】 Findings', text: 'Third claim here.' }] },
        ],
      }],
    )
    expect(sanitizedPool.context).not.toMatch(/\[S2\]\s*Summary|Results\s*\[S2\]|【S2】/)
    expect(sanitizedPool.context).toContain('[Paper: Paper (S2) Report]')
    expect(sanitizedPool.context).toContain('[S2) Summary]')
    expect(sanitizedPool.context).toContain('[Results (S2]')

    // P2-1: gap-skipping span omission AND fabricated sectionCard.objectLabels are rejected by parseSag2Index
    const paper = buildStructuredPaper()
    const { index, pages } = buildSag2Document(paper)
    const fakeCardLabels = structuredClone(index)
    fakeCardLabels.hierarchy!.sectionCards[0].objectLabels = ['Table 99']
    expect(parseSag2Index(JSON.stringify(fakeCardLabels), pages)).toBeUndefined()

    // P2-10: true physical-gap isolation — remove a confirmed heading span from spansByPage while keeping pages intact
    const physicalGapTampered = structuredClone(index)
    physicalGapTampered.spansByPage![0] = physicalGapTampered.spansByPage![0].filter(sp => sp.blockId !== 'B1')
    expect(parseSag2Index(JSON.stringify(physicalGapTampered), pages)).toBeUndefined()

    const gapTampered = structuredClone(index)
    const p1Unit = gapTampered.hierarchy!.units.find(u => u.logicalId === 'P1')!
    const fullText = p1Unit.text
    const splitAt = fullText.indexOf('long-context')
    const resumeAt = splitAt + 'long-context'.length
    const origSpan = p1Unit.sourceSpans[0]
    p1Unit.text = fullText.slice(0, splitAt) + fullText.slice(resumeAt)
    p1Unit.sourceSpans = [
      { ...origSpan, sourceStart: origSpan.sourceStart, sourceEnd: origSpan.sourceStart + splitAt, textStart: 0, textEnd: splitAt },
      { ...origSpan, sourceStart: origSpan.sourceStart + resumeAt, sourceEnd: origSpan.sourceEnd, textStart: splitAt, textEnd: p1Unit.text.length },
    ]
    expect(parseSag2Index(JSON.stringify(gapTampered), pages)).toBeUndefined()

    // P2-2: competing link-only claims (B1 -> T1 and B1 -> T2) are order-independent and keep B1 independent
    const makeAmbiguous = (links: PdfAnalysis['structure']['links']): PdfAnalysis => ({
      documentId: 'paper-ambig',
      sourceHash: '9'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, kind: 'table', text: 'ColA\tColB\n1\t2', memberIds: ['m1'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, label: 'Table 1', memberIds: ['m1'], availability: 'inline', reasons: [] },
          { id: 'T2', kind: 'table', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, label: 'Table 2', memberIds: ['m1'], availability: 'inline', reasons: [] },
        ],
        links,
        warnings: [],
      },
    })
    const fwd = buildSag2Document(makeAmbiguous([
      { from: 'B1', to: 'T1', kind: 'contains' },
      { from: 'B1', to: 'T2', kind: 'contains' },
    ]))
    const rev = buildSag2Document(makeAmbiguous([
      { from: 'B1', to: 'T2', kind: 'contains' },
      { from: 'B1', to: 'T1', kind: 'contains' },
    ]))
    expect(fwd.index.hierarchy!.units).toEqual(rev.index.hierarchy!.units)
    expect(fwd.index.hierarchy!.units).toHaveLength(1)
    expect(fwd.index.hierarchy!.units[0].objectIds).toEqual([])
  })

  it('Pass 4 P1-1: parses plural and coordinated object references accurately without misreading Tables 1 as Table S1', async () => {
    expect(extractAllObjectReferences('Compare Tables 1 and 2')).toEqual(['table:1', 'table:2'])
    expect(extractAllObjectReferences('Compare Figures 1 and 2')).toEqual(['figure:1', 'figure:2'])
    expect(extractAllObjectReferences('Compare Table 1 and 2')).toEqual(['table:1', 'table:2'])
    expect(extractAllObjectReferences('Compare Table S1 and Table S2')).toEqual(['table:s1', 'table:s2'])
    expect(extractAllObjectReferences('Compare Tables S1 and S2')).toEqual(['table:s1', 'table:s2'])
    expect(extractAllObjectReferences('Compare Figures 1, 2, and 3')).toEqual(['figure:1', 'figure:2', 'figure:3'])
    expect(extractAllObjectReferences('Eqs. (1) and (2)')).toEqual(['formula:1', 'formula:2'])
    expect(extractAllObjectReferences('In Table 1, 3 models achieved parity')).toEqual(['table:1'])
    expect(extractAllObjectReferences('Table 1 and I agree')).toEqual(['table:1'])

    const analysis: PdfAnalysis = {
      documentId: 'paper-p4-p11',
      sourceHash: 'a'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Results', memberIds: ['m1'] },
          { id: 'BT1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.1 }, kind: 'table', objectId: 'T1', text: 'Table 1: Main results.\nModel\tAcc\nOurs\t90%', memberIds: ['mt1'] },
          { id: 'BT2', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.1 }, kind: 'table', objectId: 'T2', text: 'Table 2: Ablation results.\nModel\tAcc\nBase\t82%', memberIds: ['mt2'] },
          { id: 'BTS1', page: 0, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.1 }, kind: 'table', objectId: 'TS1', text: 'Table S1: Supplementary stats.\nSeed\tStd\n1\t0.2', memberIds: ['mts1'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.1 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
          { id: 'T2', kind: 'table', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.1 }, label: 'Table 2', memberIds: ['mt2'], availability: 'inline', reasons: [] },
          { id: 'TS1', kind: 'table', page: 0, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.1 }, label: 'Table S1', memberIds: ['mts1'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'BT1', to: 'T1', kind: 'contains' },
          { from: 'BT2', to: 'T2', kind: 'contains' },
          { from: 'BTS1', to: 'TS1', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))
    const rag = await retrieveRagContext(
      [{ documentId: analysis.documentId, paperLabel: 'P4', tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages, sag2: index }],
      'Compare Tables 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(rag.context).toContain('Table 1: Main results.')
    expect(rag.context).toContain('Table 2: Ablation results.')
    expect(rag.context).not.toContain('Table S1: Supplementary stats.')
    expect(rag.retrievals[0].sag2?.scopeCoverage?.targets?.map(t => t.target)).toEqual(['object:table:1', 'object:table:2'])
  })

  it('Pass 4 P1-2, P1-3 & P1-4: overlapping targets preserve order-independent coverage, exact 3999/4000 allocation succeeds, and optional papers never starve mandatory targets', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P1-2: Section 1 has two 1900-char paragraphs + Section 1.1 has one 1900-char paragraph under 4000 budget
    const block1900 = (tag: string) => `${tag} ${'a'.repeat(1899 - tag.length - 1)}.`
    const overlapAnalysis: PdfAnalysis = {
      documentId: 'paper-p4-p12',
      sourceHash: 'b'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Method', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.2 }, kind: 'paragraph', paragraphId: 'P1', text: block1900('S1P1'), memberIds: ['m1'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.35, width: 0.8, height: 0.2 }, kind: 'paragraph', paragraphId: 'P2', text: block1900('S1P2'), memberIds: ['m2'] },
          { id: 'H11', page: 0, box: { x: 0.1, y: 0.60, width: 0.8, height: 0.04 }, kind: 'heading', text: '1.1 Details', memberIds: ['h11'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.66, width: 0.8, height: 0.2 }, kind: 'paragraph', paragraphId: 'P3', text: block1900('S11P3'), memberIds: ['m3'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const ov = buildSag2Document(overlapAnalysis)
    const ovFwd = await retrieveRagContext(
      [{ documentId: overlapAnalysis.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: ov.pages, sag2: ov.index }],
      'Compare Sections 1 and 1.1',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    const ovRev = await retrieveRagContext(
      [{ documentId: overlapAnalysis.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: ov.pages, sag2: ov.index }],
      'Compare Sections 1.1 and 1',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(ovFwd.context).toBe(ovRev.context)
    expect(ovFwd.context).toContain('S1P1')
    expect(ovFwd.context).toContain('S11P3')
    expect(ovFwd.context.length).toBeLessThanOrEqual(4000)

    // P1-3: Exact 3999-char feasible allocation under 4000 budget (no conservative overestimate rejection)
    const sent1982 = `${'x'.repeat(1981)}.`
    const exactAnalysis: PdfAnalysis = {
      documentId: 'paper-p4-p13',
      sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Test', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.3 }, kind: 'paragraph', paragraphId: 'P1', text: sent1982, memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.45, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Test', memberIds: ['h2'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.3 }, kind: 'paragraph', paragraphId: 'P2', text: `${sent1982} Extra.`, memberIds: ['m2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const ex = buildSag2Document(exactAnalysis)
    const exRag = await retrieveRagContext(
      [{ documentId: exactAnalysis.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: ex.pages, sag2: ex.index }],
      'Sections 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(exRag.context.length).toBe(3999)
    expect(exRag.context).toContain('[1 Test]')
    expect(exRag.context).toContain('[2 Test]')

    // P1-4: Optional Paper B (800 chars) must NEVER starve Paper A's mandatory Section 1 (3500 chars) under 4000 budget!
    const paperA: PdfAnalysis = {
      documentId: 'paper-p4-a',
      sourceHash: 'd'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'HA', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Target', memberIds: ['ha'] },
          { id: 'BA', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.5 }, kind: 'paragraph', paragraphId: 'PA', text: `${'m'.repeat(3499)}.`, memberIds: ['ma'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const paperB: PdfAnalysis = {
      documentId: 'paper-p4-b',
      sourceHash: 'e'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'HB', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Unrelated', memberIds: ['hb'] },
          { id: 'BB', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.3 }, kind: 'paragraph', paragraphId: 'PB', text: `${'o'.repeat(799)}.`, memberIds: ['mb'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtA = buildSag2Document(paperA)
    const builtB = buildSag2Document(paperB)
    const acceptAll = vi.fn(async (prompt: string) => {
      const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string }> }
      return JSON.stringify({ selectedIds: payload.candidates?.map(c => c.id) ?? [], sufficient: true, bridgeTerms: [] })
    })
    const twoPaperRag = await retrieveRagContext(
      [
        { documentId: paperA.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtA.pages, sag2: builtA.index },
        { documentId: paperB.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtB.pages, sag2: builtB.index },
      ],
      'Explain Section 1',
      [],
      acceptAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(twoPaperRag.context).toContain('[1 Target]')
    expect(twoPaperRag.context.length).toBeLessThanOrEqual(4000)
    expect(twoPaperRag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)
  })

  it('Pass 4 P1-5, P1-6, P2-1, P2-2, P2-3, P2-4 & P2-7: unnumbered heading ancestry, quoted short/numeric/3600-char sentences, bare appendices, strict list grammar, numeric appendix isolation, and accepted-rewrite variant filtering', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P1-5: 4 Experiments -> Experimental Setup -> 4.1 Results (no outline) keeps 4.1 attached to 4
    const p15Analysis: PdfAnalysis = {
      documentId: 'paper-p4-p15',
      sourceHash: 'f'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H4', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Experiments', memberIds: ['h4'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Intro paragraph.', memberIds: ['m1'] },
          { id: 'HU', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.04 }, kind: 'heading', text: 'Experimental Setup', memberIds: ['hu'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Setup details.', memberIds: ['m2'] },
          { id: 'H41', page: 0, box: { x: 0.1, y: 0.36, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.1 Results', memberIds: ['h41'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P3', text: 'Outperformed baseline.', memberIds: ['m3'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP15 = buildSag2Document(p15Analysis)
    const sec4 = builtP15.index.hierarchy!.sections.find(s => s.sectionNumber === '4')!
    const sec41 = builtP15.index.hierarchy!.sections.find(s => s.sectionNumber === '4.1')!
    expect(sec41.parentId).toBe(sec4.id)
    const p15Rag = await retrieveRagContext(
      [{ documentId: p15Analysis.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP15.pages, sag2: builtP15.index }],
      'Explain Section 4',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p15Rag.context).toContain('Outperformed baseline.')

    // P1-6 & P2-7: quoted/parenthesized negative & numeric answers + exact 3600-char quoted & unquoted sentences
    expect(splitEvidenceSentences('Did it work? “No.”', 'paragraph')).toEqual(['Did it work?', '“No.”'])
    expect(splitEvidenceSentences('Did it work? (No.)', 'paragraph')).toEqual(['Did it work?', '(No.)'])
    expect(splitEvidenceSentences('请问是否有效？“否。”', 'paragraph')).toEqual(['请问是否有效？', '“否。”'])
    expect(splitEvidenceSentences('How many survived? 0.', 'paragraph')).toEqual(['How many survived?', '0.'])
    const quoted3600 = `“${'a'.repeat(3597)}.”`
    const unquoted3600 = `${'a'.repeat(3599)}.`
    expect(quoted3600.length).toBe(3600)
    expect(unquoted3600.length).toBe(3600)
    expect(splitEvidenceSentences(quoted3600, 'paragraph')).toEqual([quoted3600])
    expect(splitEvidenceSentences(unquoted3600, 'paragraph')).toEqual([unquoted3600])

    // P2-1: bare appendix headings A. Proofs / A.1 Lemma / B. Details (while rejecting "A New Method for Reasoning" and "A. B. Smith")
    expect(extractSectionNumber('A. Proofs')).toBe('A')
    expect(extractSectionNumber('A.1 Lemma')).toBe('A.1')
    expect(extractSectionNumber('B. Details')).toBe('B')
    expect(extractSectionNumber('A New Method for Reasoning')).toBeUndefined()
    expect(extractSectionNumber('A. B. Smith')).toBeUndefined()
    const appAnalysis: PdfAnalysis = {
      documentId: 'paper-p4-app',
      sourceHash: '1'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'HA', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: 'A. Proofs', memberIds: ['ha'] },
          { id: 'BA', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PA', text: 'Proof of theorem one.', memberIds: ['ma'] },
          { id: 'HA1', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.04 }, kind: 'heading', text: 'A.1 Lemma', memberIds: ['ha1'] },
          { id: 'BA1', page: 0, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PA1', text: 'Supporting lemma text.', memberIds: ['ma1'] },
          { id: 'HB', page: 0, box: { x: 0.1, y: 0.36, width: 0.8, height: 0.04 }, kind: 'heading', text: 'B. Details', memberIds: ['hb'] },
          { id: 'BB', page: 0, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PB', text: 'Hyperparameter details.', memberIds: ['mb'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtApp = buildSag2Document(appAnalysis)
    const secAppA = builtApp.index.hierarchy!.sections.find(s => s.sectionNumber === 'A')!
    const secAppA1 = builtApp.index.hierarchy!.sections.find(s => s.sectionNumber === 'A.1')!
    expect(secAppA1.parentId).toBe(secAppA.id)
    const appRag = await retrieveRagContext(
      [{ documentId: appAnalysis.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtApp.pages, sag2: builtApp.index }],
      'Compare Appendices A and B',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(appRag.context).toContain('Supporting lemma text.')
    expect(appRag.context).toContain('Hyperparameter details.')

    // P2-2: strict coordinated-list grammar rejects sentence continuations & lowercase articles
    expect(extractSectionReferences('In Section 2, 3 models achieved parity. Why?')).toEqual(['2'])
    expect(extractSectionReferences('Explain Appendix B and a comparison of experiments')).toEqual(['B'])
    expect(extractSectionReferences('Appendix B, a guide')).toEqual(['B'])

    // P2-3: numeric appendix ("附录1") stays disjoint from numbered section ("1 方法")
    expect(extractSectionNumber('1 方法')).toBe('1')
    expect(extractSectionNumber('附录1 细节')).toBe('appendix:1')
    expect(extractSectionReferences('请解释附录1')).toEqual(['appendix:1'])
    const numAppAnalysis: PdfAnalysis = {
      documentId: 'paper-p4-numapp',
      sourceHash: '2'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 方法', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: '这是正文第一节的方法描述。', memberIds: ['m1'] },
          { id: 'HA1', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.04 }, kind: 'heading', text: '附录1 细节', memberIds: ['ha1'] },
          { id: 'BA1', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PA1', text: '这是附录一的补充细节说明。', memberIds: ['ma1'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtNumApp = buildSag2Document(numAppAnalysis)
    const numAppRag = await retrieveRagContext(
      [{ documentId: numAppAnalysis.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtNumApp.pages, sag2: builtNumApp.index }],
      '请解释附录1',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(numAppRag.context).toContain('这是附录一的补充细节说明。')
    expect(numAppRag.context).not.toContain('这是正文第一节的方法描述。')
    expect(numAppRag.retrievals[0].sag2?.scopeCoverage?.targets?.map(t => t.target)).toEqual(['appendix:1'])

    // P2-4: cross-category lexicalVariants are filtered EVEN WHEN the standalone rewrite is accepted
    const acceptedPlan = await buildQueryPlan({
      query: 'Explain Section 2',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      needsRewrite: true,
      needsBilingualExpansion: true,
      llm: async () => JSON.stringify({
        standaloneQuery: 'Explain Section 2',
        lexicalVariants: ['Section 9', 'Table 9', 'convergence'],
      }),
    })
    expect(acceptedPlan.lexicalVariants).toEqual(['convergence'])

    const acceptedObjPlan = await buildQueryPlan({
      query: 'Explain Table 2',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      needsRewrite: true,
      needsBilingualExpansion: true,
      llm: async () => JSON.stringify({
        standaloneQuery: 'Explain Table 2',
        lexicalVariants: ['Section 3', 'Table 9', 'accuracy'],
      }),
    })
    expect(acceptedObjPlan.lexicalVariants).toEqual(['accuracy'])
  })

  it('Pass 4 P2-5, P2-6 & P2-9: reconciles unbounded eligibility, separates empty-section diagnostics, and rejects coordinated analysis-free tampering', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P2-5: unbounded retrieval (no maxContextChars) reconciles uncitable target as incomplete with emptyReason='uncitable-evidence'
    const uncitableDoc: PdfAnalysis = {
      documentId: 'paper-p4-p25',
      sourceHash: '3'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Noise', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P1', text: '...', memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Results', memberIds: ['h2'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Other evidence.', memberIds: ['m2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtUnc = buildSag2Document(uncitableDoc)
    const uncRag = await retrieveRagContext(
      [{ documentId: uncitableDoc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtUnc.pages, sag2: builtUnc.index }],
      'Sections 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2' },
    )
    expect(uncRag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(false)
    expect(uncRag.retrievals[0].sag2?.scopeCoverage?.targets).toEqual([
      expect.objectContaining({ target: 'section:1', resolved: true, complete: false, emptyReason: 'uncitable-evidence' }),
      expect.objectContaining({ target: 'section:2', resolved: true, complete: true }),
    ])

    // P2-6: existing empty section ("1 Introduction" with zero body blocks) reports resolved=true, emptyReason='empty-section', complete=false
    const emptySecDoc: PdfAnalysis = {
      documentId: 'paper-p4-p26',
      sourceHash: '4'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Introduction', memberIds: ['h1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Results', memberIds: ['h2'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.22, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'The experiment succeeded.', memberIds: ['m2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtEmpty = buildSag2Document(emptySecDoc)
    const emptyRag = await retrieveRagContext(
      [{ documentId: emptySecDoc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtEmpty.pages, sag2: builtEmpty.index }],
      'Sections 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(emptyRag.context).toContain('The experiment succeeded.')
    expect(emptyRag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(false)
    expect(emptyRag.retrievals[0].sag2?.scopeCoverage?.targets).toEqual([
      expect.objectContaining({ target: 'section:1', resolved: true, complete: false, emptyReason: 'empty-section' }),
      expect.objectContaining({ target: 'section:2', resolved: true, complete: true }),
    ])

    // P2-9: all 4 coordinated analysis-free tampering attacks are rejected
    const { index, pages } = buildSag2Document(buildStructuredPaper())

    // 1. Coordinated unit.label + sectionCard.objectLabels mutation to 'Table 99' while objectGraph stays 'Figure 1'
    const labelTamper = structuredClone(index)
    const figUnit = labelTamper.hierarchy!.units.find(u => u.objectIds.includes('F1'))!
    figUnit.label = 'Table 99'
    const figCard = labelTamper.hierarchy!.sectionCards.find(c => c.sectionId === figUnit.sectionId)!
    figCard.objectLabels = ['Table 99']
    expect(parseSag2Index(JSON.stringify(labelTamper), pages)).toBeUndefined()

    // 2. Fabricated childHeadings
    const childTamper = structuredClone(index)
    ;(childTamper.hierarchy!.sectionCards[0] as unknown as { childHeadings: unknown[] }).childHeadings = [1234, 'Fake Content']
    expect(parseSag2Index(JSON.stringify(childTamper), pages)).toBeUndefined()

    // 3. Cross-section reciprocal physical-neighbor cycle
    const cycleTamper = structuredClone(index)
    const u0 = cycleTamper.hierarchy!.units[0]
    const uLast = cycleTamper.hierarchy!.units.at(-1)!
    u0.physicalPrevId = uLast.id
    u0.physicalNextId = uLast.id
    uLast.physicalPrevId = u0.id
    uLast.physicalNextId = u0.id
    expect(parseSag2Index(JSON.stringify(cycleTamper), pages)).toBeUndefined()

    // 4. Paragraph-to-heading span reclassification + unit deletion + cleared card evidence
    const reclassTamper = structuredClone(index)
    const b2Span = reclassTamper.spansByPage![0].find(sp => sp.blockId === 'B2')!
    b2Span.kind = 'heading'
    reclassTamper.hierarchy!.units = reclassTamper.hierarchy!.units
      .filter(u => u.logicalId !== 'P1')
      .map((u, idx) => ({ ...u, order: idx }))
    reclassTamper.hierarchy!.sectionCards[0].leadSnippet = ''
    reclassTamper.hierarchy!.sectionCards[0].representativeSnippets = []
    reclassTamper.hierarchy!.sectionCards[0].topKeywords = []
    expect(parseSag2Index(JSON.stringify(reclassTamper), pages)).toBeUndefined()
  })

  it('Pass 5 P1-1..P1-6: eliminates Chinese section-list ReDoS, supports uppercase object suffixes, stops after completed conjunctions, preserves numeric ancestry across strong headings, keeps all balanced wrappers, and invalidates v3 structure caches', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P1-1: long numerical list without Chinese section suffix must execute in linear time (< 50ms)
    const longNums = `样本为 ${Array.from({ length: 60 }, (_, i) => i + 1).join(', ')}。`
    const t0 = performance.now()
    expect(extractSectionReferences(longNums)).toEqual([])
    expect(performance.now() - t0).toBeLessThan(50)

    // P1-2: uppercase object suffixes in queries, captions, and planner variant filtering
    expect(extractAllObjectReferences('Compare Tables 1A and 1B')).toEqual(['table:1a', 'table:1b'])
    expect(parseCaptionLabel('Fig. 1A: Results')).toEqual({ kind: 'figure', label: 'Fig. 1A' })
    const variantPlan = await buildQueryPlan({
      query: 'Explain Section 2',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }],
      needsRewrite: true,
      needsBilingualExpansion: true,
      llm: async () => JSON.stringify({
        standaloneQuery: 'Explain Section 2',
        lexicalVariants: ['Figure 9A', 'Table 1B', 'latent reasoning'],
      }),
    })
    expect(variantPlan.lexicalVariants).toEqual(['latent reasoning'])

    // P1-3: plural coordinated lists stop after a completed conjunction instead of consuming trailing clauses
    expect(extractSectionReferences('In Sections 1 and 2, 3 models achieved parity. Why?')).toEqual(['1', '2'])
    expect(extractAllObjectReferences('In Tables 1 and 2, 3 models achieved parity.')).toEqual(['table:1', 'table:2'])

    // P1-4: strong unnumbered heading ("Results") between "4 Experiments" and "4.1 Main findings" preserves numeric ancestry
    const p14Doc: PdfAnalysis = {
      documentId: 'paper-p5-p14',
      sourceHash: 'a'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H4', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Experiments', memberIds: ['h4'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'The first paragraph.', memberIds: ['m1'] },
          { id: 'HR', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.04 }, kind: 'heading', text: 'Results', memberIds: ['hr'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Another paragraph.', memberIds: ['m2'] },
          { id: 'H41', page: 0, box: { x: 0.1, y: 0.36, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.1 Main findings', memberIds: ['h41'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P3', text: 'Last paragraph.', memberIds: ['m3'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP14 = buildSag2Document(p14Doc)
    const sec4 = builtP14.index.hierarchy!.sections.find(s => s.sectionNumber === '4')!
    const sec41 = builtP14.index.hierarchy!.sections.find(s => s.sectionNumber === '4.1')!
    expect(sec41.parentId).toBe(sec4.id)
    const p14Rag = await retrieveRagContext(
      [{ documentId: p14Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP14.pages, sag2: builtP14.index }],
      'Explain Section 4',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p14Rag.context).toContain('Last paragraph.')

    // P1-5: parameterized test for every supported balanced wrapper pair around short negative answers
    const wrapperPairs: Array<[string, string, string]> = [
      ['"', '"', 'No.'],
      ["'", "'", 'No.'],
      ['“', '”', 'No.'],
      ['‘', '’', 'No.'],
      ['(', ')', 'No.'],
      ['（', '）', '否。'],
      ['「', '」', '否。'],
      ['『', '』', '否。'],
      ['《', '》', '否。'],
      ['【', '】', '否。'],
      ['[', ']', 'No.'],
    ]
    for (const [open, close, core] of wrapperPairs) {
      const wrapped = `${open}${core}${close}`
      const prompt = core.endsWith('。') ? `实验有效吗？${wrapped}` : `Did it work? ${wrapped}`
      const parts = splitEvidenceSentences(prompt, 'paragraph')
      expect(parts).toContain(wrapped)
    }

    // P1-6: old pdf-structure-v3 caches (which carried stale pre-fix mentions to Table S1) are invalidated by PDF_STRUCTURE_VERSION='pdf-structure-v4'
    expect(PDF_STRUCTURE_VERSION).toBe('pdf-structure-v4')
    const validV4: PdfAnalysis = {
      documentId: 'paper-stale-v3',
      sourceHash: 'b'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Tables 1 and 2 describe ablations.', memberIds: ['m1'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
          { id: 'T2', kind: 'table', page: 0, box: { x: 0.1, y: 0.35, width: 0.8, height: 0.1 }, label: 'Table 2', memberIds: ['mt2'], availability: 'inline', reasons: [] },
          { id: 'T3', kind: 'table', page: 0, box: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 }, label: 'Table S1', memberIds: ['mts1'], availability: 'inline', reasons: [] },
        ],
        links: [{ from: 'B1', to: 'T3', kind: 'mentions' }],
        warnings: [],
      },
    }
    expect(isValidPdfAnalysis(validV4)).toBe(true)
    expect(isValidPdfAnalysis({ ...validV4, structureVersion: 'pdf-structure-v3' })).toBe(false)
    // Fresh analyzePdfDocument links Tables 1 and 2 to T1 & T2, never TS1!
    const freshStruct = analyzePdfDocument(pdfLayoutDocument(
      { documentId: 'paper-fresh-v4', sourceHash: 'b'.repeat(64), hashInput: 'bytes' },
      [{
        page: 0,
        width: 600,
        height: 800,
        rotation: 0,
        warnings: [],
        elements: [
          { id: 'e1', kind: 'text', box: { x: 0.1, y: 0.10, width: 0.8, height: 0.02 }, text: 'Tables 1 and 2 describe ablations.', fontSize: 11 },
          { id: 'e2', kind: 'text', box: { x: 0.1, y: 0.20, width: 0.8, height: 0.02 }, text: 'Table 1: Main results.', fontSize: 11 },
          { id: 'e3', kind: 'text', box: { x: 0.1, y: 0.35, width: 0.8, height: 0.02 }, text: 'Table 2: Ablation results.', fontSize: 11 },
          { id: 'e4', kind: 'text', box: { x: 0.1, y: 0.50, width: 0.8, height: 0.02 }, text: 'Table S1: Supplementary results.', fontSize: 11 },
        ],
      }],
    ))
    const mentionedTargets = freshStruct.links
      .filter(l => l.kind === 'mentions')
      .map(l => freshStruct.objects.find(o => o.id === l.to)?.label)
    expect(mentionedTargets).toContain('Table 1')
    expect(mentionedTargets).toContain('Table 2')
    expect(mentionedTargets).not.toContain('Table S1')
  })

  it('Pass 5 P2-1..P2-9: evaluates intersecting shared candidates, detects bare appendix headings upstream, preserves object-only physical sections, round-trips unconfirmed headings/bottom captions/spaced labels, blocks merged/outline tampering, and aligns retrieval diagnostics', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P2-1: partially overlapping targets (T1 Overview Table 1 2000c, T2 Section 1 Table 1 3000c, T3 Section 1 Table 2 2100c) under 4000 budget
    const padRow = (tag: string, len: number) => `${tag}\t${'v'.repeat(Math.max(10, len - tag.length - 1))}`
    const p21Doc: PdfAnalysis = {
      documentId: 'paper-p5-p21',
      sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [],
      structure: {
        blocks: [
          { id: 'H0', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: 'Overview', memberIds: ['h0'] },
          { id: 'BT1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.2 }, kind: 'table', objectId: 'T1', text: padRow('T1_OVERVIEW', 2000), memberIds: ['mt1'] },
          { id: 'H1', page: 1, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Results', memberIds: ['h1'] },
          { id: 'BT2', page: 1, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.2 }, kind: 'table', objectId: 'T2', text: padRow('T2_SHARED', 3000), memberIds: ['mt2'] },
          { id: 'BT3', page: 1, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.2 }, kind: 'table', objectId: 'T3', text: padRow('T3_SEC1_ONLY', 2100), memberIds: ['mt3'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.2 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
          { id: 'T2', kind: 'table', page: 1, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.2 }, label: 'Table 1', memberIds: ['mt2'], availability: 'inline', reasons: [] },
          { id: 'T3', kind: 'table', page: 1, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.2 }, label: 'Table 2', memberIds: ['mt3'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'BT1', to: 'T1', kind: 'contains' },
          { from: 'BT2', to: 'T2', kind: 'contains' },
          { from: 'BT3', to: 'T3', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtP21 = buildSag2Document(p21Doc)
    const p21Rag = await retrieveRagContext(
      [{ documentId: p21Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 1, summary: '', nodes: [] }, pages: builtP21.pages, sag2: builtP21.index }],
      'Explain Section 1 and Table 1',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p21Rag.context).toContain('T2_SHARED')
    expect(p21Rag.context.length).toBeLessThanOrEqual(4000)

    // P2-2: upstream classifyLines detects "A. Proofs" and "B. Details" as headings (rejecting "A. B. Smith")
    const lines = [
      { box: { x: 0.1, y: 0.08, width: 0.3, height: 0.03 }, text: 'A. Proofs', memberIds: ['a'], kind: 'paragraph' as const, medianBoxHeight: 0.03 },
      { box: { x: 0.1, y: 0.14, width: 0.7, height: 0.015 }, text: 'Body sentence describing the first theorem carefully.', memberIds: ['b'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.20, width: 0.3, height: 0.03 }, text: 'B. Details', memberIds: ['c'], kind: 'paragraph' as const, medianBoxHeight: 0.03 },
      { box: { x: 0.1, y: 0.26, width: 0.7, height: 0.015 }, text: 'More normal prose explaining hyperparameters.', memberIds: ['d'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.32, width: 0.3, height: 0.015 }, text: 'A. B. Smith', memberIds: ['e'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
    ]
    classifyLines(lines, new Set(), 0.015, new Set(), 0.015)
    expect(lines[0].kind).toBe('heading')
    expect(lines[2].kind).toBe('heading')
    expect(lines[4].kind).toBe('paragraph')

    // P2-3: object-only section ("2 Results") retains Table 1 via physicalSectionId even when "1 Overview" mentions Table 1
    const p23Doc: PdfAnalysis = {
      documentId: 'paper-p5-p23',
      sourceHash: 'd'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Overview', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'The results are in Table 1.', memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Results', memberIds: ['h2'] },
          { id: 'BT1', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.12 }, kind: 'table', objectId: 'T1', text: 'Table 1: Main results.\nOurs\t91%', memberIds: ['mt1'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.12 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'B1', to: 'T1', kind: 'mentions' },
          { from: 'BT1', to: 'T1', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtP23 = buildSag2Document(p23Doc)
    const p23Rag = await retrieveRagContext(
      [{ documentId: p23Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP23.pages, sag2: builtP23.index }],
      'Explain Section 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p23Rag.context).toContain('Table 1: Main results.')
    expect(p23Rag.retrievals[0].sag2?.scopeCoverage?.complete).toBe(true)

    // P2-4, P2-7 & P2-8: valid round-trip for (a) unconfirmed body heading under reliable outline, (b) caption-after-body object, and (c) double-space object label "Table  1"
    const p24Doc: PdfAnalysis = {
      documentId: 'paper-p5-rt',
      sourceHash: 'e'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [
        { id: 'o1', title: '1 Intro', page: 0, children: [] },
        { id: 'o2', title: '2 Training', page: 0, children: [] },
        { id: 'o3', title: '3 Results', page: 0, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Intro', memberIds: ['h1'] },
          { id: 'P1', page: 0, box: { x: 0.1, y: 0.08, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P1', text: 'Introduction text.', memberIds: ['p1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.03 }, kind: 'heading', text: '2 Training', memberIds: ['h2'] },
          { id: 'HU', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Training Setup', memberIds: ['hu'] },
          { id: 'P2', page: 0, box: { x: 0.1, y: 0.24, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P2', text: 'Training setup details.', memberIds: ['p2'] },
          { id: 'H3', page: 0, box: { x: 0.1, y: 0.35, width: 0.8, height: 0.03 }, kind: 'heading', text: '3 Results', memberIds: ['h3'] },
          { id: 'TB', page: 0, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.08 }, kind: 'table', objectId: 'T1', text: 'Model\tScore\nOurs\t95', memberIds: ['tb'] },
          { id: 'P3', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P3', text: 'Intervening paragraph between body and bottom caption.', memberIds: ['p3'] },
          { id: 'TC', page: 0, box: { x: 0.1, y: 0.58, width: 0.8, height: 0.04 }, kind: 'caption', objectId: 'T1', text: 'Table  1: Bottom caption.', memberIds: ['tc'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.22 }, label: 'Table  1', caption: 'Table  1: Bottom caption.', captionBlockId: 'TC', memberIds: ['tb', 'tc'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'TB', to: 'T1', kind: 'contains' },
          { from: 'TC', to: 'T1', kind: 'caption' },
        ],
        warnings: [],
      },
    }
    const builtP24 = buildSag2Document(p24Doc)
    expect(parseSag2Index(JSON.stringify(builtP24.index), builtP24.pages)).toEqual(builtP24.index)
    expect(parseSag2Index(JSON.stringify(builtP24.index), builtP24.pages, {
      documentId: p24Doc.documentId,
      sourceHash: p24Doc.sourceHash,
      analysis: p24Doc,
    })).toEqual(builtP24.index)
    expect(builtP24.index.hierarchy!.units.some(u => u.text === 'Training Setup')).toBe(true)

    // P2-5: merged heading "Results" followed by reclassified paragraph "Results were not significant." is rejected!
    const p25Doc: PdfAnalysis = {
      documentId: 'paper-p5-p25',
      sourceHash: 'f'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [{ id: 'o1', title: 'Results', page: 0, children: [] }],
      structure: {
        blocks: [
          { id: 'HR', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: 'Results', memberIds: ['hr'] },
          { id: 'BP', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Results were not significant.', memberIds: ['bp'] },
          { id: 'BP2', page: 0, box: { x: 0.1, y: 0.24, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Secondary metric improved.', memberIds: ['bp2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP25 = buildSag2Document(p25Doc)
    const tamperedP25 = structuredClone(builtP25.index)
    tamperedP25.spansByPage![0].find(sp => sp.blockId === 'BP')!.kind = 'heading'
    tamperedP25.hierarchy!.units = tamperedP25.hierarchy!.units
      .filter(u => u.logicalId !== 'P1')
      .map((u, idx) => ({ ...u, order: idx, physicalPrevId: undefined, physicalNextId: undefined }))
    tamperedP25.hierarchy!.sectionCards[0].leadSnippet = ''
    tamperedP25.hierarchy!.sectionCards[0].representativeSnippets = []
    tamperedP25.hierarchy!.sectionCards[0].topKeywords = []
    expect(parseSag2Index(JSON.stringify(tamperedP25), builtP25.pages)).toBeUndefined()

    // P2-6: cross-section physical links across outline-only section boundaries are rejected!
    const p26Doc: PdfAnalysis = {
      documentId: 'paper-p5-p26',
      sourceHash: '1'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [
        { id: 'o1', title: '1 Methods', page: 0, children: [] },
        { id: 'o2', title: '2 Results', page: 1, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Method paragraph on page one.', memberIds: ['m1'] },
          { id: 'B2', page: 1, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Results paragraph on page two.', memberIds: ['m2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP26 = buildSag2Document(p26Doc)
    const tamperedP26 = structuredClone(builtP26.index)
    tamperedP26.hierarchy!.units[0].physicalNextId = tamperedP26.hierarchy!.units[1].id
    tamperedP26.hierarchy!.units[1].physicalPrevId = tamperedP26.hierarchy!.units[0].id
    expect(parseSag2Index(JSON.stringify(tamperedP26), builtP26.pages)).toBeUndefined()

    // P2-9: direct retrieveSag2 and retrieveRagContext agree on uncitable coverage AND selectedCount === selected.length
    const p29Doc: PdfAnalysis = {
      documentId: 'paper-p5-p29',
      sourceHash: '2'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '1 Noise', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P1', text: '...', memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Results', memberIds: ['h2'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: 'Other evidence.', memberIds: ['m2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP29 = buildSag2Document(p29Doc)
    const directP29 = await retrieveSag2(builtP29.index, 'Sections 1 and 2', rejectAll)
    expect(directP29.sag2.scopeCoverage?.complete).toBe(false)
    expect(directP29.sag2.scopeCoverage?.targets?.[0]).toMatchObject({ target: 'section:1', resolved: true, complete: false, emptyReason: 'uncitable-evidence' })
    const pipeP29 = await retrieveRagContext(
      [{ documentId: p29Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP29.pages, sag2: builtP29.index }],
      'Sections 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2' },
    )
    expect(pipeP29.retrievals[0].sag2?.scopeCoverage?.complete).toBe(false)
    expect(pipeP29.retrievals[0].selected).toHaveLength(1)
    expect(pipeP29.retrievals[0].sag2?.selectedCount).toBe(1)
  })

  it('Pass 6 P1-1..P1-3 & P2-1..P2-8: most-specific numeric ancestry, compact/abbreviated refs, adjacent ASCII quotes, 3-target exact cover, unconfirmed heading + object fallback, unbounded Chinese list, compact TableS1, decimal percent rejection, repeated-prefix flush, and exact anchor/adjacency validation', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P1-1: partially nested outline (`4 Experiments -> [4.1 Training, Results]`) followed by `4.1.1 Accuracy`
    // must attach `4.1.1` to exact parent `4.1 Training` (NOT directly to `4 Experiments`)!
    const p11Doc: PdfAnalysis = {
      documentId: 'paper-p6-p11',
      sourceHash: 'a'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [{
        id: 'o4',
        title: '4 Experiments',
        page: 0,
        children: [
          { id: 'o41', title: '4.1 Training', page: 0, children: [] },
          { id: 'or', title: 'Results', page: 0, children: [] },
        ],
      }],
      structure: {
        blocks: [
          { id: 'H4', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '4 Experiments', memberIds: ['h4'] },
          { id: 'H41', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.03 }, kind: 'heading', text: '4.1 Training', memberIds: ['h41'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.16, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P1', text: 'Training text.', memberIds: ['m1'] },
          { id: 'HR', page: 0, box: { x: 0.1, y: 0.24, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Results', memberIds: ['hr'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P2', text: 'The result.', memberIds: ['m2'] },
          { id: 'H411', page: 0, box: { x: 0.1, y: 0.38, width: 0.8, height: 0.03 }, kind: 'heading', text: '4.1.1 Accuracy', memberIds: ['h411'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.44, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P3', text: 'Accuracy was high.', memberIds: ['m3'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP11 = buildSag2Document(p11Doc)
    const s41 = builtP11.index.hierarchy!.sections.find(s => s.sectionNumber === '4.1')!
    const s411 = builtP11.index.hierarchy!.sections.find(s => s.sectionNumber === '4.1.1')!
    expect(s411.parentId).toBe(s41.id)
    const p11Rag = await retrieveRagContext(
      [{ documentId: p11Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP11.pages, sag2: builtP11.index }],
      'Explain Section 4.1',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p11Rag.context).toContain('Accuracy was high.')

    // P1-2: abbreviated & compact section/appendix forms survive planner conflict checks
    expect(extractSectionReferences('Explain Sec 4.4')).toEqual(['4.4'])
    expect(extractSectionReferences('Explain Ch 4')).toEqual(['4'])
    expect(extractSectionReferences('Explain Section4.4')).toEqual(['4.4'])
    expect(extractSectionReferences('Explain App A')).toEqual(['A'])
    expect(extractSectionReferences('mobile apps in 5 seconds change 4 items')).toEqual([])
    const secPlan = await buildQueryPlan({
      query: 'Explain Sec 4.4',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }],
      needsRewrite: true,
      needsBilingualExpansion: false,
      llm: async () => JSON.stringify({ standaloneQuery: 'Explain Section 9' }),
    })
    expect(secPlan.standaloneQuery).toBe('Explain Sec 4.4')
    expect(secPlan.sectionReferences).toEqual(['4.4'])
    expect(secPlan.rewritten).toBe(false)

    // P1-3: adjacent opening ASCII quotes stay attached to the quoted short answer (never swallowed!)
    expect(splitEvidenceSentences('有效吗？"否。"', 'paragraph')).toEqual(['有效吗？', '"否。"'])
    expect(splitEvidenceSentences('Did it work?"No."', 'paragraph')).toEqual(['Did it work?', '"No."'])
    expect(splitEvidenceSentences("Did it work?'No.'", 'paragraph')).toEqual(['Did it work?', "'No.'"])
    expect(splitEvidenceSentences('He said "Yes." Then left.', 'paragraph')).toEqual(['He said "Yes."', 'Then left.'])

    // P2-1: 3 partially overlapping mandatory targets (Section 1 + Tables 1 and 2) find exact cover T2 + T4 <= 4000!
    const rowOf = (tag: string, len: number) => `${tag}\t${'v'.repeat(Math.max(10, len - tag.length - 1))}`
    const p21Doc: PdfAnalysis = {
      documentId: 'paper-p6-p21',
      sourceHash: 'b'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [],
      structure: {
        blocks: [
          { id: 'H0', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Overview', memberIds: ['h0'] },
          { id: 'BT1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.15 }, kind: 'table', objectId: 'T1', text: rowOf('T1_BIG', 2000), memberIds: ['mt1'] },
          { id: 'BT2', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.15 }, kind: 'table', objectId: 'T2', text: rowOf('T2_SMALL', 500), memberIds: ['mt2'] },
          { id: 'BT3', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.15 }, kind: 'table', objectId: 'T3', text: rowOf('T3_OV', 1800), memberIds: ['mt3'] },
          { id: 'H1', page: 1, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Results', memberIds: ['h1'] },
          { id: 'BT4', page: 1, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.25 }, kind: 'table', objectId: 'T4', text: rowOf('T4_SHARED', 3000), memberIds: ['mt4'] },
          { id: 'BT5', page: 1, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.25 }, kind: 'table', objectId: 'T5', text: rowOf('T5_SEC1', 1900), memberIds: ['mt5'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.15 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
          { id: 'T2', kind: 'table', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.15 }, label: 'Table 1', memberIds: ['mt2'], availability: 'inline', reasons: [] },
          { id: 'T3', kind: 'table', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.15 }, label: 'Table 2', memberIds: ['mt3'], availability: 'inline', reasons: [] },
          { id: 'T4', kind: 'table', page: 1, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.25 }, label: 'Table 2', memberIds: ['mt4'], availability: 'inline', reasons: [] },
          { id: 'T5', kind: 'table', page: 1, box: { x: 0.1, y: 0.40, width: 0.8, height: 0.25 }, label: 'Table 3', memberIds: ['mt5'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'BT1', to: 'T1', kind: 'contains' },
          { from: 'BT2', to: 'T2', kind: 'contains' },
          { from: 'BT3', to: 'T3', kind: 'contains' },
          { from: 'BT4', to: 'T4', kind: 'contains' },
          { from: 'BT5', to: 'T5', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtP21 = buildSag2Document(p21Doc)
    const p21Rag = await retrieveRagContext(
      [{ documentId: p21Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 1, summary: '', nodes: [] }, pages: builtP21.pages, sag2: builtP21.index }],
      'Explain Section 1 and Tables 1 and 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p21Rag.context).toContain('T2_SMALL')
    expect(p21Rag.context).toContain('T4_SHARED')
    expect(p21Rag.context.length).toBeLessThanOrEqual(4000)

    // P2-2: unconfirmed heading ("Training Setup") under object-only section ("2 Training") must NOT suppress Table 1!
    const p22Doc: PdfAnalysis = {
      documentId: 'paper-p6-p22',
      sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [
        { id: 'o1', title: '1 Intro', page: 0, children: [] },
        { id: 'o2', title: '2 Training', page: 0, children: [] },
        { id: 'o3', title: '3 Results', page: 0, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Intro', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P1', text: 'The results are in Table 1.', memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.03 }, kind: 'heading', text: '2 Training', memberIds: ['h2'] },
          { id: 'HU', page: 0, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Training Setup', memberIds: ['hu'] },
          { id: 'BT1', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.10 }, kind: 'table', objectId: 'T1', text: 'Table 1: Applied optimizer Adam.', memberIds: ['mt1'] },
          { id: 'H3', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.03 }, kind: 'heading', text: '3 Results', memberIds: ['h3'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.56, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P3', text: 'More results.', memberIds: ['m3'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.10 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'B1', to: 'T1', kind: 'mentions' },
          { from: 'BT1', to: 'T1', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtP22 = buildSag2Document(p22Doc)
    const p22Rag = await retrieveRagContext(
      [{ documentId: p22Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP22.pages, sag2: builtP22.index }],
      'Explain Section 2',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p22Rag.context).toContain('Table 1: Applied optimizer Adam.')

    // P2-3: Chinese long list without fixed 160-char truncation extracts ALL 60 sections in linear time!
    const zh60 = `第${Array.from({ length: 60 }, (_, i) => i + 1).join('、')}节`
    expect(extractSectionReferences(zh60)).toEqual(Array.from({ length: 60 }, (_, i) => String(i + 1)))

    // P2-4, P2-5 & P2-6: compact TableS1, decimal percentage/multiplier rejection, and repeated-prefix buffered flush
    expect(extractAllObjectReferences('TableS1 FigureS1 TableS1A EquationS1')).toEqual(['table:s1', 'figure:s1', 'table:s1a', 'formula:s1'])
    expect(parseCaptionLabel('TableS1: Supplement')).toEqual({ kind: 'table', label: 'TableS1' })
    expect(extractAllObjectReferences('Explain Table 1 and 2.5% gains')).toEqual(['table:1'])
    expect(extractAllObjectReferences('比较表1和2.5倍的提升')).toEqual(['table:1'])
    expect(extractAllObjectReferences('Table 2.5% speedup')).toEqual([])
    expect(extractSectionReferences('Section 1, 2, and Section 3')).toEqual(['1', '2', '3'])
    expect(extractAllObjectReferences('Table 1, 2, and Table 3')).toEqual(['table:1', 'table:2', 'table:3'])

    // P2-7: fabricated merged-heading anchor pointing to a paragraph block in another section is rejected!
    const outlineOnlyDoc: PdfAnalysis = {
      documentId: 'paper-p6-p27',
      sourceHash: 'd'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [
        { id: 'o1', title: '1 Methods', page: 0, children: [] },
        { id: 'o2', title: '2 Results', page: 1, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'B0', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P0', text: 'First page paragraph.', memberIds: ['m0'] },
          { id: 'B1', page: 1, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Second page paragraph.', memberIds: ['m1'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP27 = buildSag2Document(outlineOnlyDoc)
    const fakeAnchor = structuredClone(builtP27.index)
    Object.assign(fakeAnchor.hierarchy!.sections[0], { origin: 'merged', anchorBlockId: 'B1' })
    expect(parseSag2Index(JSON.stringify(fakeAnchor), builtP27.pages)).toBeUndefined()

    // P2-8: physical-neighbor link skipping an intervening unit (A -> C, omitting B) is rejected!
    const threeUnitsDoc: PdfAnalysis = {
      documentId: 'paper-p6-p28',
      sourceHash: 'e'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Method', memberIds: ['h1'] },
          { id: 'BA', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PA', text: 'Unit A text.', memberIds: ['ma'] },
          { id: 'BB', page: 0, box: { x: 0.1, y: 0.22, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PB', text: 'Unit B text.', memberIds: ['mb'] },
          { id: 'BC', page: 0, box: { x: 0.1, y: 0.34, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'PC', text: 'Unit C text.', memberIds: ['mc'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP28 = buildSag2Document(threeUnitsDoc)
    const skipNeighbor = structuredClone(builtP28.index)
    const [uA, uB, uC] = skipNeighbor.hierarchy!.units
    uA.physicalNextId = uC.id
    uC.physicalPrevId = uA.id
    delete uB.physicalPrevId
    delete uB.physicalNextId
    expect(parseSag2Index(JSON.stringify(skipNeighbor), builtP28.pages)).toBeUndefined()
  })

  it('Pass 7 P1-1..P1-2 & P2-1..P2-5: multi-sentence quoted negative answers, repeated 第 Chinese lists, compact appendices & object labels, unconfirmed heading not starving object-only sections, unconditional ordinal validation, and discontinuous paragraph formula adjacency', async () => {
    const rejectAll = vi.fn(async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))

    // P1-1: multi-sentence quotations keep short negative answers intact
    expect(splitEvidenceSentences('Did it work?"No. Further testing is needed."', 'paragraph')).toEqual([
      'Did it work?',
      '"No.',
      'Further testing is needed."',
    ])
    expect(splitEvidenceSentences('有效吗？"否。仍需研究。"', 'paragraph')).toEqual([
      '有效吗？',
      '"否。',
      '仍需研究。"',
    ])

    // P1-2: repeated 第 in coordinated Chinese section lists
    expect(extractSectionReferences('比较第1和第2节')).toEqual(['1', '2'])
    expect(extractSectionReferences('对比第1与第2章')).toEqual(['1', '2'])
    expect(extractSectionReferences('请介绍第1、第2和第3节')).toEqual(['1', '2', '3'])
    expect(extractSectionReferences('第1、2和第3节')).toEqual(['1', '2', '3'])

    // P2-1: compact uppercase appendix forms (while still blocking lowercase articles/words)
    expect(extractSectionReferences('AppendixA')).toEqual(['A'])
    expect(extractSectionReferences('AppendixA.2')).toEqual(['A.2'])
    expect(extractSectionReferences('AppA')).toEqual(['A'])
    expect(extractSectionNumber('AppendixA.2 Hyperparameters')).toBe('A.2')
    const appPlan = await buildQueryPlan({
      query: 'Explain AppendixA.2',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }],
      needsRewrite: true,
      needsBilingualExpansion: false,
      llm: async () => JSON.stringify({ standaloneQuery: 'Explain Section 9' }),
    })
    expect(appPlan.standaloneQuery).toBe('Explain AppendixA.2')
    expect(appPlan.sectionReferences).toEqual(['A.2'])

    // P2-2: compact supplementary & letter-prefixed object labels (TABLES1, FIGURES1, TableS.1, TableA1, FigureB2, EquationA1)
    expect(extractAllObjectReferences('TABLES1 FIGURES1 TableS.1 TableA1 FigureB2 EquationA1')).toEqual([
      'table:s1',
      'figure:s1',
      'table:s.1',
      'table:a1',
      'figure:b2',
      'formula:a1',
    ])
    expect(parseCaptionLabel('TableS.1: Supplement')).toEqual({ kind: 'table', label: 'TableS.1' })
    expect(parseCaptionLabel('TableA1: Appendix Table')).toEqual({ kind: 'table', label: 'TableA1' })

    // P2-3: unconfirmed heading ("Training Setup") under object-only Section 2 must NOT starve its 3553-char Table 1!
    const p23Doc: PdfAnalysis = {
      documentId: 'paper-p7-p23',
      sourceHash: 'a'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [
        { id: 'o1', title: '1 Intro', page: 0, children: [] },
        { id: 'o2', title: '2 Training', page: 0, children: [] },
        { id: 'o3', title: '3 Results', page: 0, children: [] },
      ],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Intro', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.09, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P1', text: 'See Table 1.', memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.18, width: 0.8, height: 0.03 }, kind: 'heading', text: '2 Training', memberIds: ['h2'] },
          { id: 'HU', page: 0, box: { x: 0.1, y: 0.24, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Training Setup', memberIds: ['hu'] },
          { id: 'BT1', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.20 }, kind: 'table', objectId: 'T1', text: `Table1Row\t${'x'.repeat(3540)}`, memberIds: ['mt1'] },
          { id: 'H3', page: 0, box: { x: 0.1, y: 0.60, width: 0.8, height: 0.03 }, kind: 'heading', text: '3 Results', memberIds: ['h3'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.66, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P3', text: `${'r'.repeat(370)}.`, memberIds: ['m3'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.20 }, label: 'Table 1', memberIds: ['mt1'], availability: 'inline', reasons: [] },
        ],
        links: [
          { from: 'B1', to: 'T1', kind: 'mentions' },
          { from: 'BT1', to: 'T1', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtP23 = buildSag2Document(p23Doc)
    const p23Rag = await retrieveRagContext(
      [{ documentId: p23Doc.documentId, tree: { title: 'r', nodeId: 'r', startPage: 0, endPage: 0, summary: '', nodes: [] }, pages: builtP23.pages, sag2: builtP23.index }],
      'Explain Sections 2 and 3',
      [],
      rejectAll,
      { retrievalMode: 'sag2', maxContextChars: 4000 },
    )
    expect(p23Rag.context).toContain('Table1Row')
    expect(p23Rag.context).toContain('r'.repeat(50))
    expect(p23Rag.context.length).toBeLessThanOrEqual(4000)

    // P2-4: swapped anchors with mutated endBlockOrdinal (and impossible section ranges) are unconditionally rejected!
    const dupHeadDoc: PdfAnalysis = {
      documentId: 'paper-p7-p24',
      sourceHash: 'b'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Results', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P1', text: 'First results.', memberIds: ['m1'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.25, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Results', memberIds: ['h2'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P2', text: 'Second results.', memberIds: ['m2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const builtP24 = buildSag2Document(dupHeadDoc)
    const swappedAnchor = structuredClone(builtP24.index)
    const [secA, secB] = swappedAnchor.hierarchy!.sections
    ;[secA.anchorBlockId, secB.anchorBlockId] = [secB.anchorBlockId, secA.anchorBlockId]
    secB.endBlockOrdinal++
    expect(parseSag2Index(JSON.stringify(swappedAnchor), builtP24.pages)).toBeUndefined()

    // P2-5: discontinuous logical paragraph interrupted by floating table connects directly to immediately following formula!
    const discDoc: PdfAnalysis = {
      documentId: 'paper-p7-p25',
      sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.04, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Method', memberIds: ['h1'] },
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P1', text: 'Our loss function', memberIds: ['m1'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.08 }, kind: 'table', objectId: 'T1', text: 'Table 1: Floating stats.\nA\t1', memberIds: ['m2'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P1', text: 'is defined as follows:', memberIds: ['m3'] },
          { id: 'B4', page: 0, box: { x: 0.2, y: 0.42, width: 0.6, height: 0.05 }, kind: 'formula', objectId: 'E1', text: 'L = a + b (1)', memberIds: ['m4'] },
        ],
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.08 }, label: 'Table 1', memberIds: ['m2'], availability: 'inline', reasons: [] },
          { id: 'E1', kind: 'formula', page: 0, box: { x: 0.2, y: 0.42, width: 0.6, height: 0.05 }, label: '(1)', memberIds: ['m4'], availability: 'location-only', reasons: [] },
        ],
        links: [
          { from: 'B2', to: 'T1', kind: 'contains' },
          { from: 'B4', to: 'E1', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtP25 = buildSag2Document(discDoc)
    const unitById = new Map(builtP25.index.hierarchy!.units.map(u => [u.id, u]))
    const formulaUnit = builtP25.index.hierarchy!.units.find(u => u.kind === 'formula')!
    const paraUnit = builtP25.index.hierarchy!.units.find(u => u.logicalId === 'P1')!
    expect(formulaUnit.physicalPrevId).toBe(paraUnit.id)
    const expanded = expandStructuralContext([formulaUnit], unitById, builtP25.index.hierarchy!.objectGraph, 3)
    expect(expanded.map(e => e.unit.id)).toContain(paraUnit.id)
    expect(parseSag2Index(JSON.stringify(builtP25.index), builtP25.pages, {
      documentId: discDoc.documentId,
      sourceHash: discDoc.sourceHash,
      analysis: discDoc,
    })).toEqual(builtP25.index)
  })

  it('Pass 8 P1-1..P1-2, P2-1..P2-3 & P3-1: mixed Chinese object+section queries, annotated short answers, coordinated compact object lists, compact appendix headings upstream, synthetic-boundary discontinuous formula adjacency, and monotonic page validation', async () => {
    // P1-1: mixed Chinese object/appendix + section queries preserve section targets
    expect(extractSectionReferences('比较图1和第2节')).toEqual(['2'])
    expect(extractSectionReferences('比较表1、第2和第3节')).toEqual(['2', '3'])
    expect(extractSectionReferences('比较附录1和第2节')).toEqual(['appendix:1', '2'])
    expect(extractAllObjectReferences('比较图1和第2节')).toEqual(['figure:1'])

    // P1-2: short negative/numeric answers with trailing bibliographic/superscript/percent annotations survive
    expect(splitEvidenceSentences('Did it work? No [1]. Further testing is needed.', 'paragraph')).toEqual([
      'Did it work?',
      'No [1].',
      'Further testing is needed.',
    ])
    expect(splitEvidenceSentences('实验有效吗？否[1]。仍需研究。', 'paragraph')).toEqual([
      '实验有效吗？',
      '否[1]。',
      '仍需研究。',
    ])
    expect(splitEvidenceSentences('Did it work? No¹. Next.', 'paragraph')).toEqual([
      'Did it work?',
      'No¹.',
      'Next.',
    ])
    expect(splitEvidenceSentences('How many failed? 0 (0%).', 'paragraph')).toEqual([
      'How many failed?',
      '0 (0%).',
    ])

    // P2-1: coordinated compact letter-prefixed object lists retain intermediate buffered references
    expect(extractAllObjectReferences('TableA1, A2, and TableA3')).toEqual(['table:a1', 'table:a2', 'table:a3'])
    expect(extractAllObjectReferences('FigureB1, B2, and FigureB3')).toEqual(['figure:b1', 'figure:b2', 'figure:b3'])
    expect(extractAllObjectReferences('EquationA1, A2, and EquationA3')).toEqual(['formula:a1', 'formula:a2', 'formula:a3'])

    // P2-2: upstream classifyLines recognizes compact uppercase appendix headings at normal body font height
    const appLines = [
      { box: { x: 0.1, y: 0.08, width: 0.25, height: 0.015 }, text: 'AppendixA', memberIds: ['a1'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.14, width: 0.45, height: 0.015 }, text: 'AppendixA.2 Hyperparameters', memberIds: ['a2'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.20, width: 0.20, height: 0.015 }, text: 'AppA', memberIds: ['a3'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.26, width: 0.40, height: 0.015 }, text: 'apps for mobile', memberIds: ['a4'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
    ]
    classifyLines(appLines, new Set(), 0.015, new Set(), 0.015)
    expect(appLines[0].kind).toBe('heading')
    expect(appLines[1].kind).toBe('heading')
    expect(appLines[2].kind).toBe('heading')
    expect(appLines[3].kind).toBe('paragraph')

    // P2-3: discontinuous paragraph crossing a synthetic section boundary still links directly to adjacent formula in S1!
    const synBlocks: PdfAnalysis['structure']['blocks'] = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `B${i}`,
        page: 0,
        box: { x: 0.1, y: 0.04 + i * 0.06, width: 0.8, height: 0.04 },
        kind: 'paragraph' as const,
        paragraphId: `P${i}`,
        text: `Leading paragraph ${i} discussing setup details.`,
        memberIds: [`m${i}`],
      })),
      { id: 'B6', page: 0, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P6', text: 'Our loss function', memberIds: ['m6'] },
      { id: 'B7', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.08 }, kind: 'table', objectId: 'T1', text: 'Table 1: Stats.\nA\t1', memberIds: ['m7'] },
      { id: 'B8', page: 0, box: { x: 0.1, y: 0.62, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P6', text: 'is defined as follows:', memberIds: ['m8'] },
      { id: 'B9', page: 0, box: { x: 0.2, y: 0.70, width: 0.6, height: 0.05 }, kind: 'formula', objectId: 'E1', text: 'L = a + b (1)', memberIds: ['m9'] },
      { id: 'B10', page: 0, box: { x: 0.1, y: 0.78, width: 0.8, height: 0.05 }, kind: 'paragraph', paragraphId: 'P10', text: 'where a and b are constants.', memberIds: ['m10'] },
    ]
    const synDoc: PdfAnalysis = {
      documentId: 'paper-p8-syn',
      sourceHash: 'd'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: synBlocks,
        objects: [
          { id: 'T1', kind: 'table', page: 0, box: { x: 0.1, y: 0.50, width: 0.8, height: 0.08 }, label: 'Table 1', memberIds: ['m7'], availability: 'inline', reasons: [] },
          { id: 'E1', kind: 'formula', page: 0, box: { x: 0.2, y: 0.70, width: 0.6, height: 0.05 }, label: '(1)', memberIds: ['m9'], availability: 'location-only', reasons: [] },
        ],
        links: [
          { from: 'B7', to: 'T1', kind: 'contains' },
          { from: 'B9', to: 'E1', kind: 'contains' },
        ],
        warnings: [],
      },
    }
    const builtSyn = buildSag2Document(synDoc)
    expect(builtSyn.index.hierarchy!.sections.length).toBeGreaterThanOrEqual(2)
    const synUnitById = new Map(builtSyn.index.hierarchy!.units.map(u => [u.id, u]))
    const synFormula = builtSyn.index.hierarchy!.units.find(u => u.kind === 'formula')!
    const synP6 = builtSyn.index.hierarchy!.units.find(u => u.logicalId === 'P6')!
    expect(synFormula.physicalPrevId).toBe(synP6.id)
    expect(expandStructuralContext([synFormula], synUnitById, builtSyn.index.hierarchy!.objectGraph, 3).map(e => e.unit.id)).toContain(synP6.id)
    expect(parseSag2Index(JSON.stringify(builtSyn.index), builtSyn.pages, {
      documentId: synDoc.documentId,
      sourceHash: synDoc.sourceHash,
      analysis: synDoc,
    })).toEqual(builtSyn.index)

    // P3-1: out-of-order block pages (page 1 before page 0) are rejected by isValidPdfAnalysis while ordered passes!
    const validOrdered: PdfAnalysis = {
      documentId: 'paper-p8-ooo',
      sourceHash: 'e'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2,
      outline: [],
      structure: {
        blocks: [
          { id: 'B0', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P1', text: 'Page one first.', memberIds: ['m0'] },
          { id: 'B1', page: 1, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P2', text: 'Page two second.', memberIds: ['m1'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    expect(isValidPdfAnalysis(validOrdered)).toBe(true)
    const outOfOrder: PdfAnalysis = {
      ...validOrdered,
      structure: {
        ...validOrdered.structure,
        blocks: [...validOrdered.structure.blocks].reverse(),
      },
    }
    expect(isValidPdfAnalysis(outOfOrder)).toBe(false)

    // Pass 9 regressions:
    // 1. O(N) short-answer annotation stripping (immune to ReDoS on long asterisk runs)
    const tAnn0 = performance.now()
    expect(splitEvidenceSentences(`Intro ${'*'.repeat(80)} Next.`, 'paragraph')).toEqual([`Intro ${'*'.repeat(80)} Next.`])
    expect(performance.now() - tAnn0).toBeLessThan(50)

    // 2. Unpunctuated & quoted annotated short negatives survive cleanly
    expect(splitEvidenceSentences('No [1]', 'paragraph')).toEqual(['No [1]'])
    expect(splitEvidenceSentences('否[1]', 'paragraph')).toEqual(['否[1]'])
    expect(splitEvidenceSentences('“No” [1].', 'paragraph')).toEqual(['“No” [1].'])
    expect(splitEvidenceSentences('实验有效吗？“否”[1]。仍需研究。', 'paragraph')).toEqual(['实验有效吗？', '“否”[1]。', '仍需研究。'])

    // 3. Coordinated Chinese object/appendix lists do not leak continuation numbers into sections
    expect(extractSectionReferences('比较图1、2和第3节')).toEqual(['3'])
    expect(extractSectionReferences('比较表1、2与第3节')).toEqual(['3'])
    expect(extractSectionReferences('比较附录1、2和第3节')).toEqual(['appendix:1', 'appendix:2', '3'])
    expect(extractSectionReferences('比较 Appendix 1 和第2节')).toEqual(['appendix:1', '2'])

    // 4. Both ordinary AND compact appendix headings classify as heading at body font height
    const bothAppLines = [
      { box: { x: 0.1, y: 0.06, width: 0.25, height: 0.015 }, text: 'Appendix', memberIds: ['ba1'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.12, width: 0.25, height: 0.015 }, text: 'Appendix A', memberIds: ['ba2'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.18, width: 0.25, height: 0.015 }, text: 'Appendix A.2', memberIds: ['ba3'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.24, width: 0.25, height: 0.015 }, text: 'Appendix 1', memberIds: ['ba4'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.30, width: 0.25, height: 0.015 }, text: 'AppendixA', memberIds: ['ba5'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.36, width: 0.25, height: 0.015 }, text: 'AppA', memberIds: ['ba6'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
    ]
    classifyLines(bothAppLines, new Set(), 0.015, new Set(), 0.015)
    expect(bothAppLines.map(l => l.kind)).toEqual(['heading', 'heading', 'heading', 'heading', 'heading', 'heading'])

    // Pass 10 regressions:
    // 1. Hyphenated model identifiers (GPT-4, GPT-4.1) never become section targets
    expect(extractSectionReferences('比较 GPT-4 和第3节中的模型')).toEqual(['3'])
    expect(extractSectionReferences('比较 GPT-4.1 与第3节中的方法')).toEqual(['3'])

    // 2. Object/appendix continuations never swallow numbers followed by Chinese section nouns
    expect(extractAllObjectReferences('比较图1、2和3.1节')).toEqual(['figure:1', 'figure:2'])
    expect(extractSectionReferences('比较图1、2和3.1节')).toEqual(['3.1'])
    expect(extractAllObjectReferences('比较表1与3.2小节')).toEqual(['table:1'])
    expect(extractSectionReferences('比较表1与3.2小节')).toEqual(['3.2'])
    expect(extractSectionReferences('比较附录1和3.2节')).toEqual(['appendix:1', '3.2'])

    // 3. Full-width NFKC object numbers, compact Roman labels, and lowercase article guard
    expect(extractAllObjectReferences('比较图１、２和第３节')).toEqual(['figure:1', 'figure:2'])
    expect(extractSectionReferences('比较图１、２和第３节')).toEqual(['3'])
    expect(parseCaptionLabel('TABLEII: Ablation results')).toEqual({ kind: 'table', label: 'TABLEII' })
    expect(extractAllObjectReferences('FigIV: Results')).toEqual(['figure:iv'])
    expect(extractAllObjectReferences('Table 1 and a 10-fold increase')).toEqual(['table:1'])
    expect(extractAllObjectReferences('Table A10 and Tables S1 and S2')).toEqual(['table:a10', 'table:s1', 'table:s2'])

    // 4. Linear performance on 4000 repeated mixed ranges and 3200-dot punctuation runs
    const tMix = performance.now()
    extractSectionReferences('图1。2节。'.repeat(4000))
    expect(performance.now() - tMix).toBeLessThan(150)

    const tDot = performance.now()
    for (let k = 0; k < 8; k++) {
      splitEvidenceSentences(`正文 ${'.'.repeat(3200)}Next.`, 'paragraph')
    }
    expect(performance.now() - tDot).toBeLessThan(100)
  })

  it('Pass 11 regressions: Unicode dashes, Chinese comma boundaries, hyphenated unit guards, O(N) periods, numeric answers, and binary-search trimming', async () => {
    // 1. Unicode hyphens (\u2010, \u2011) and math minus (\u2212) block model names from becoming section targets
    expect(extractSectionReferences('比较 GPT\u20104 和第3节中的模型')).toEqual(['3'])
    expect(extractSectionReferences('比较 GPT\u20114 与第3节中的结果')).toEqual(['3'])
    expect(extractSectionReferences('比较 GPT\u22124.1 和第3节中的方法')).toEqual(['3'])

    // 2. Chinese backward section scanner stops at bare comma clause boundaries and aborted object/appendix comma lists
    expect(extractSectionReferences('基线得分为1，第2节中报告的结果如何？')).toEqual(['2'])
    expect(extractSectionReferences('基线得分为1，2节中报告的结果如何？')).toEqual(['2'])
    expect(extractSectionReferences('比较图1，2和第3节')).toEqual(['3'])
    expect(extractSectionReferences('比较图1，2，3和第4节')).toEqual(['4'])
    expect(extractSectionReferences('比较附录1，2和第3节')).toEqual(['appendix:1', '3'])
    expect(extractSectionReferences('比较图1，第2和第3节')).toEqual(['2', '3'])
    expect(extractSectionReferences('第1，2，3节')).toEqual(['1', '2', '3'])
    expect(extractSectionReferences('第1, 2和第3节')).toEqual(['1', '2', '3'])
    expect(extractSectionReferences('第1、2和第3节')).toEqual(['1', '2', '3'])

    // 3. Hyphenated unit modifiers (5-fold, 2.5-fold, 3-shot, 4-way, 8-bit) never become section or object refs
    expect(extractAllObjectReferences('Tables 1, 2, 5-fold cross-validation')).toEqual(['table:1', 'table:2'])
    expect(extractAllObjectReferences('Tables 1 and 2, 5-Fold CV and 3-shot eval')).toEqual(['table:1', 'table:2'])
    expect(extractAllObjectReferences('Table 1-2 and Table 1A')).toEqual(['table:1-2', 'table:1a'])
    expect(extractSectionReferences('Sections 1, 2, 2.5-fold speedup')).toEqual(['1', '2'])
    expect(extractSectionReferences('Sections 1, 2, 4-way classification and 8-bit quantization')).toEqual(['1', '2'])
    expect(extractSectionNumber('5-fold cross-validation')).toBeUndefined()
    expect(extractSectionNumber('Section 4.4-Results')).toBe('4.4')

    // 4. Strictly O(N) performance on alternating periods (`a.a.a...`) and repeated abbreviations (`et al. `)
    const tAlt = performance.now()
    splitEvidenceSentences('a.'.repeat(12800), 'paragraph')
    splitEvidenceSentences('et al. '.repeat(8000), 'paragraph')
    expect(performance.now() - tAlt).toBeLessThan(150)

    // 5. Short numeric answers with `!`/`！` or unpunctuated annotations stay citable, while `(5)` / `[1]` / `1, 2!` stay rejected
    expect(splitEvidenceSentences('How many failed? 0!', 'paragraph')).toEqual(['How many failed?', '0!'])
    expect(splitEvidenceSentences('失败数是多少？0！', 'paragraph')).toEqual(['失败数是多少？', '0！'])
    expect(splitEvidenceSentences('How many failed? 0 (0%)', 'paragraph')).toEqual(['How many failed?', '0 (0%)'])
    expect(splitEvidenceSentences('How many failed? 0 [1]', 'paragraph')).toEqual(['How many failed?', '0 [1]'])
    expect(splitEvidenceSentences('(5)', 'paragraph')).toEqual([])
    expect(splitEvidenceSentences('[1]', 'paragraph')).toEqual([])
    expect(splitEvidenceSentences('12', 'paragraph')).toEqual([])
    expect(splitEvidenceSentences('1, 2!', 'paragraph')).toEqual([])

    // 6. Binary-search payload trimming in chatDecision & systemOneDecision + Set-based omittedUnitIds in retrieve
    const hugeEvidence = Array.from({ length: 2000 }, (_, i) => ({
      id: `U${i}`,
      kind: 'paragraph' as const,
      heading: '1 Huge Section',
      text: `Observation ${i} reports metric ${(i % 97) + 1}% across benchmark tasks.`,
      score: 1,
    }))
    let capturedChatPrompt = ''
    const chatBackend = createChatHierarchicalDecision(async prompt => {
      capturedChatPrompt = prompt
      return JSON.stringify({ sufficient: true, bridgeTerms: [] })
    })
    const tTrim = performance.now()
    const chatSuff = await chatBackend.checkSufficient({ query: 'Summarize Section 1', evidence: hugeEvidence })
    expect(chatSuff.sufficient).toBe(false)
    expect(capturedChatPrompt.length).toBeLessThanOrEqual(28000)

    let capturedSelectPrompt = ''
    const chatSelectBackend = createChatHierarchicalDecision(async prompt => {
      capturedSelectPrompt = prompt
      return JSON.stringify({ selectedIds: ['U0'], sufficient: true, bridgeTerms: [] })
    })
    const selRes = await chatSelectBackend.selectBlocks({
      query: 'Summarize Section 1',
      candidates: [hugeEvidence[0]],
      selectedSoFar: hugeEvidence,
      limit: 4,
      hop: 2,
      maxHops: 2,
    })
    expect(selRes.selected.map(s => s.id)).toEqual(['U0'])
    expect(selRes.provisionalSufficient).toBe(false)
    expect(capturedSelectPrompt.length).toBeLessThanOrEqual(28000)

    let capturedS1Bytes = 0
    const fetchImpl = vi.fn(async (_url: string, init?: { body?: string }) => {
      capturedS1Bytes = new TextEncoder().encode(String(init?.body ?? '')).length
      return new Response(JSON.stringify({ answers: { sufficient: { type: 'noul', noul: 0.99 } } }))
    }) as unknown as typeof fetch
    const s1Backend = createSystemOneHierarchicalDecision({
      mode: 'jev',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'test-key',
      model: 'jev-test',
    }, { fetchImpl })
    const s1Suff = await s1Backend.checkSufficient({ query: 'Summarize Section 1', evidence: hugeEvidence })
    expect(s1Suff.sufficient).toBe(false)
    expect(capturedS1Bytes).toBeLessThanOrEqual(48 * 1024)
    expect(performance.now() - tTrim).toBeLessThan(300)
  })

  it('Pass 12 regressions: compact object/appendix comma cleanup, caption hyphen-unit & Roman guards, citation-only rejection, and O(N) index validation', () => {
    // 1. Compact & parenthesized object/appendix refs never leak comma continuations into Chinese sections
    expect(extractSectionReferences('比较Fig.1，2和第3节')).toEqual(['3'])
    expect(extractSectionReferences('比较公式(1)，2和第3节')).toEqual(['3'])
    expect(extractSectionReferences('比较Appendix1，2和第3节')).toEqual(['appendix:1', '3'])
    expect(extractSectionReferences('比较Fig.1，2，3和第4节')).toEqual(['4'])
    expect(extractSectionReferences('比较公式(1)，第2和第3节')).toEqual(['2', '3'])

    // 2. Caption extraction rejects hyphenated unit modifiers and preserves Roman numeral captions followed by numbers
    expect(parseCaptionLabel('Table 5-fold cross-validation results')).toBeUndefined()
    expect(parseCaptionLabel('Fig. 2.5-fold increase')).toBeUndefined()
    expect(parseCaptionLabel('Table I. 5-fold cross-validation results')).toEqual({ kind: 'table', label: 'Table I' })
    expect(parseCaptionLabel('Table I. 5 benchmarks evaluated on GSM8K')).toEqual({ kind: 'table', label: 'Table I' })
    expect(parseCaptionLabel('Table A.1: Appendix breakdown')).toEqual({ kind: 'table', label: 'Table A.1' })
    expect(parseCaptionLabel('Table 1-2: Multi-task comparison')).toEqual({ kind: 'table', label: 'Table 1-2' })

    // 3. Pure bibliographic/equation-tag fragments are rejected while genuine short numeric answers remain citable
    for (const frag of ['[1] [2]', '[1][2]', '[1].', '(5) [1]', '“[1].”', '[1], [2], [3], [4]']) {
      expect(splitEvidenceSentences(frag, 'paragraph')).toEqual([])
    }
    expect(splitEvidenceSentences('How many failed? 0! 0 (0%) 0 [1]', 'paragraph')).toEqual(['How many failed?', '0!', '0 (0%) 0 [1]'])
    expect(splitEvidenceSentences('How many failed? 0 (0%)', 'paragraph')).toEqual(['How many failed?', '0 (0%)'])
    expect(splitEvidenceSentences('How many failed? 0 [1]', 'paragraph')).toEqual(['How many failed?', '0 [1]'])

    // 4. Persisted-index validation scales linearly on a genuinely flat 2,500-root hierarchy
    const sectionCount = 2500
    const blocks: PdfAnalysis['structure']['blocks'] = []
    for (let i = 0; i < sectionCount; i++) {
      const page = Math.floor(i / 25)
      blocks.push({
        id: `LH${i}`,
        page,
        box: { x: 0.1, y: 0.05, width: 0.8, height: 0.02 },
        kind: 'heading',
        text: `Section ${i + 1}: Topic ${i + 1}`,
        memberIds: [`lh-${i}`],
      })
      blocks.push({
        id: `LP${i}`,
        page,
        box: { x: 0.1, y: 0.08, width: 0.8, height: 0.03 },
        kind: 'paragraph',
        paragraphId: `P${i + 1}`,
        text: `Body paragraph ${i + 1} reports experimental metric ${i + 10}%.`,
        memberIds: [`lp-${i}`],
      })
    }
    const largeAnalysis: PdfAnalysis = {
      documentId: 'large-linear-test',
      sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: Math.ceil(sectionCount / 25),
      outline: [],
      structure: { blocks, objects: [], links: [], warnings: [] },
    }
    expect(isValidPdfAnalysis(largeAnalysis)).toBe(true)
    const built = buildSag2Document(largeAnalysis)
    const serialized = JSON.stringify(built.index)
    const tVal = performance.now()
    const parsed = parseSag2Index(serialized, built.pages, {
      documentId: largeAnalysis.documentId,
      sourceHash: largeAnalysis.sourceHash,
      analysis: largeAnalysis,
    })
    const valMs = performance.now() - tVal
    expect(parsed).toBeDefined()
    expect(parsed!.hierarchy!.sections).toHaveLength(sectionCount)
    expect(parsed!.hierarchy!.sections.every(s => s.parentId === undefined && s.childIds.length === 0)).toBe(true)
    expect(valMs).toBeLessThan(5000)
  })

  it('Pass 13 regressions: linear leading-marker scanner, spaced reference rejection, citable-paragraph object fallback, parenthesized equation keys, range backtrack guard, subfigure ranges, and wide-parent validation', async () => {
    // 1. P1-1: Strictly linear O(N) performance on long leading marker runs (eliminates exponential ReDoS)
    const tStars = performance.now()
    const starRes = splitEvidenceSentences(`${'*'.repeat(20000)} Important finding.`, 'paragraph')
    expect(performance.now() - tStars).toBeLessThan(100)
    expect(starRes.length).toBeGreaterThan(0)

    // 2. P2-1: Whitespace before punctuation still fails reference-only eligibility
    for (const frag of ['[1] .', '[1] [2] .', '(5) .', '“[1] .”', '(5) [1] .']) {
      expect(splitEvidenceSentences(frag, 'paragraph')).toEqual([])
    }

    // 3. P2-2: An uncitable artifact paragraph (`[1]`) does not disable mandatory object fallback
    const artifactAndTable: PdfAnalysis = {
      documentId: 'sec2-artifact-table',
      sourceHash: 'd'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Intro', memberIds: ['m1'] },
          { id: 'P1', page: 0, box: { x: 0.1, y: 0.10, width: 0.8, height: 0.04 }, kind: 'paragraph', paragraphId: 'PR1', text: 'Background introduction paragraph with detailed context.', memberIds: ['m2'] },
          { id: 'H2', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.03 }, kind: 'heading', text: '2 Results', memberIds: ['m3'] },
          { id: 'P2', page: 0, box: { x: 0.1, y: 0.25, width: 0.2, height: 0.02 }, kind: 'paragraph', paragraphId: 'PR2', text: '[1]', memberIds: ['m4'] },
          { id: 'T1B', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.12 }, kind: 'table', text: 'Table 1: Benchmark results\nModel A\t93.5%', memberIds: ['m5'], objectId: 'T1' },
        ],
        objects: [
          { id: 'T1', kind: 'table', label: 'Table 1', page: 0, box: { x: 0.1, y: 0.30, width: 0.8, height: 0.12 }, memberIds: ['m5'], availability: 'inline', reasons: [] },
        ],
        links: [],
        warnings: [],
      },
    }
    const { index: artIdx } = buildSag2Document(artifactAndTable)
    const artRes = await retrieveSag2(artIdx, 'Summarize Section 2', async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))
    expect(artRes.sag2.scopeCoverage?.complete).toBe(true)
    expect(artRes.evidenceCandidates!.some(c => c.kind === 'table' && c.text.includes('93.5%'))).toBe(true)

    // 4. P2-3: Parenthesized appendix equation labels `(A. 1)` / `(I. 5)` preserve graph lookup keys
    const eqAnalysis: PdfAnalysis = {
      documentId: 'eq-label-keys',
      sourceHash: 'e'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'EH1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Appendix A', memberIds: ['e1'] },
          { id: 'EF1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.05 }, kind: 'formula', text: 'x = y + z (A. 1)', memberIds: ['e2'], objectId: 'E1' },
          { id: 'EF2', page: 0, box: { x: 0.1, y: 0.22, width: 0.8, height: 0.05 }, kind: 'formula', text: 'a = b * c (I. 5)', memberIds: ['e3'], objectId: 'E2' },
        ],
        objects: [
          { id: 'E1', kind: 'formula', label: '(A. 1)', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.05 }, memberIds: ['e2'], availability: 'inline', reasons: [] },
          { id: 'E2', kind: 'formula', label: '(I. 5)', page: 0, box: { x: 0.1, y: 0.22, width: 0.8, height: 0.05 }, memberIds: ['e3'], availability: 'inline', reasons: [] },
        ],
        links: [],
        warnings: [],
      },
    }
    const { index: eqIdx } = buildSag2Document(eqAnalysis)
    expect(eqIdx.hierarchy!.objectGraph.byLabelKey['formula:a.1']).toEqual(['E1'])
    expect(eqIdx.hierarchy!.objectGraph.byLabelKey['formula:i.5']).toEqual(['E2'])

    // 5. P2-4: Hyphenated numeric ranges never backtrack into bogus object/section identifiers
    expect(parseCaptionLabel('Table 10-20% improvement')).toBeUndefined()
    expect(parseCaptionLabel('Fig. 1-2-fold increase')).toBeUndefined()
    expect(extractAllObjectReferences('Table 10-20% improvement and Fig. 1-2-fold increase')).toEqual([])
    expect(extractAllObjectReferences('Tables 1, 2, 10-20% improvement')).toEqual(['table:1', 'table:2'])
    expect(extractAllObjectReferences('Table 1-2 reports accuracy')).toEqual(['table:1-2'])
    expect(extractSectionReferences('Sections 1, 2, 10-20% improvement')).toEqual(['1', '2'])

    // 6. P2-5: Subfigure suffixes (`(a)`, `（a）`, `(b)`) are included in claimed object ranges and coordinated lists
    expect(extractSectionReferences('比较Fig.1(a)，2和第3节')).toEqual(['3'])
    expect(extractSectionReferences('比较图1（a），2和第3节')).toEqual(['3'])
    expect(extractAllObjectReferences('Figures 1(a) and 2(b)')).toEqual(['figure:1', 'figure:2'])
    expect(extractAllObjectReferences('Figures 1(a), 2(b), and 3(c)')).toEqual(['figure:1', 'figure:2', 'figure:3'])

    // 7. P2-6: Wide-parent hierarchy (1 root + 2500 direct children) validates linearly via canonical path
    const wideBlocks: PdfAnalysis['structure']['blocks'] = [
      { id: 'WH0', page: 0, box: { x: 0.1, y: 0.03, width: 0.8, height: 0.03 }, kind: 'heading', text: '1 Wide Root', memberIds: ['wh-0'] },
    ]
    for (let i = 1; i <= 2000; i++) {
      const page = Math.floor(i / 25)
      wideBlocks.push({
        id: `WH${i}`,
        page,
        box: { x: 0.1, y: 0.05, width: 0.8, height: 0.02 },
        kind: 'heading',
        text: `1.${i} Child ${i}`,
        memberIds: [`wh-${i}`],
      })
      wideBlocks.push({
        id: `WP${i}`,
        page,
        box: { x: 0.1, y: 0.08, width: 0.8, height: 0.03 },
        kind: 'paragraph',
        paragraphId: `P${i}`,
        text: `Child section 1.${i} reports value ${i}.`,
        memberIds: [`wp-${i}`],
      })
    }
    const wideAnalysis: PdfAnalysis = {
      documentId: 'wide-parent-linear',
      sourceHash: 'f'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: Math.ceil(2001 / 25),
      outline: [],
      structure: { blocks: wideBlocks, objects: [], links: [], warnings: [] },
    }
    expect(isValidPdfAnalysis(wideAnalysis)).toBe(true)
    const wideBuilt = buildSag2Document(wideAnalysis)
    const wideRaw = JSON.stringify(wideBuilt.index)
    const tWide = performance.now()
    const wideParsed = parseSag2Index(wideRaw, wideBuilt.pages, {
      documentId: wideAnalysis.documentId,
      sourceHash: wideAnalysis.sourceHash,
      analysis: wideAnalysis,
    })
    expect(wideParsed).toBeDefined()
    expect(wideParsed!.hierarchy!.sections[0].childIds).toHaveLength(2000)
    expect(performance.now() - tWide).toBeLessThan(5000)
  })

  it('Pass 14 regressions: full orphan equation tags, Unicode/spaced ranges, subfigure captions, spaced supplementary labels, and lowercase appendix equations', async () => {
    // 1. P2-1: Full orphan equation tags and semicolon citations fail citability BEFORE sentence splitting,
    // so mandatory table fallback fires reliably for all of them.
    for (const artifact of ['(A. 1).', '(I. 5) .', '(1.2.3a)', '[12; 13].']) {
      expect(splitEvidenceSentences(artifact, 'paragraph')).toEqual([])
      const doc: PdfAnalysis = {
        documentId: `orphan-${artifact}`,
        sourceHash: '1'.repeat(64),
        extractionVersion: PDF_EXTRACTION_VERSION,
        structureVersion: PDF_STRUCTURE_VERSION,
        pageCount: 1,
        outline: [],
        structure: {
          blocks: [
            { id: 'OH1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.03 }, kind: 'heading', text: '2 Results', memberIds: ['om1'] },
            { id: 'OP1', page: 0, box: { x: 0.1, y: 0.12, width: 0.2, height: 0.02 }, kind: 'paragraph', paragraphId: 'OPR1', text: artifact, memberIds: ['om2'] },
            { id: 'OT1', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.12 }, kind: 'table', text: 'Table 1: Summary\nModel A\t94.2%', memberIds: ['om3'], objectId: 'OTAB1' },
          ],
          objects: [
            { id: 'OTAB1', kind: 'table', label: 'Table 1', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.12 }, memberIds: ['om3'], availability: 'inline', reasons: [] },
          ],
          links: [],
          warnings: [],
        },
      }
      const { index } = buildSag2Document(doc)
      const res = await retrieveSag2(index, 'Summarize Section 2', async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))
      expect(res.sag2.scopeCoverage?.complete).toBe(true)
      expect(res.evidenceCandidates!.some(c => c.kind === 'table' && c.text.includes('94.2%'))).toBe(true)
    }

    // 2. P2-2: Unicode and spaced measurement ranges never create bogus object, section, or heading identifiers
    expect(parseCaptionLabel('Table 10–20% improvement')).toBeUndefined()
    expect(parseCaptionLabel('Fig. 1–2-fold increase')).toBeUndefined()
    expect(extractAllObjectReferences('Table 10–20% improvement and Fig. 1–2-fold increase')).toEqual([])
    expect(extractAllObjectReferences('Tables 1, 2, 10\u201120%')).toEqual(['table:1', 'table:2'])
    expect(extractSectionReferences('Sections 1, 2, 10 - 20%')).toEqual(['1', '2'])
    expect(extractSectionNumber('Section 10-20% improvement')).toBeUndefined()
    expect(extractSectionNumber('10–20% improvement')).toBeUndefined()
    expect(parseCaptionLabel('Table 1-2: Valid range table')).toEqual({ kind: 'table', label: 'Table 1-2' })

    // 3. P2-3: Subfigure captions register cleanly under their canonical parent object key
    expect(parseCaptionLabel('Fig.1(a): Accuracy')).toEqual({ kind: 'figure', label: 'Fig.1(a)' })
    expect(parseCaptionLabel('图1（a）：效果')).toEqual({ kind: 'figure', label: '图1（a）' })
    expect(parseCaptionLabel('Fig.1(a) shows accuracy improvements.')).toBeUndefined()
    expect(extractAllObjectReferences('Fig.1(a): Accuracy')).toEqual(['figure:1'])
    expect(extractAllObjectReferences('图1（a）：效果')).toEqual(['figure:1'])

    // 4. P2-4: Spaced non-Roman supplementary captions & refs work while Roman captions stay protected
    expect(parseCaptionLabel('Table S. 1: Accuracy')).toEqual({ kind: 'table', label: 'Table S. 1' })
    expect(parseCaptionLabel('Table A. 1: Appendix results')).toEqual({ kind: 'table', label: 'Table A. 1' })
    expect(parseCaptionLabel('Fig. A. 2: Architecture')).toEqual({ kind: 'figure', label: 'Fig. A. 2' })
    expect(extractAllObjectReferences('See Table S. 1, Table A. 1, and Fig. A. 2')).toEqual(['table:s.1', 'table:a.1', 'figure:a.2'])
    expect(parseCaptionLabel('Table I. 5 benchmarks evaluated')).toEqual({ kind: 'table', label: 'Table I' })
    expect(parseCaptionLabel('Table C.1: Appendix C')).toEqual({ kind: 'table', label: 'Table C.1' })

    // 5. P2-5: Lowercase appendix equation labels inside balanced parens resolve their graph keys
    expect(extractAllObjectReferences('Eq. (a.1) and Eq. (a. 1)')).toEqual(['formula:a.1'])
    const lowerEqDoc: PdfAnalysis = {
      documentId: 'lower-eq',
      sourceHash: '2'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'LEH1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.03 }, kind: 'heading', text: 'Appendix A', memberIds: ['le1'] },
          { id: 'LEF1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.05 }, kind: 'formula', text: 'x = y + z (a. 1)', memberIds: ['le2'], objectId: 'LE1' },
        ],
        objects: [
          { id: 'LE1', kind: 'formula', label: '(a. 1)', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.05 }, memberIds: ['le2'], availability: 'inline', reasons: [] },
        ],
        links: [],
        warnings: [],
      },
    }
    const { index: lowerEqIdx } = buildSag2Document(lowerEqDoc)
    expect(lowerEqIdx.hierarchy!.objectGraph.byLabelKey['formula:a.1']).toEqual(['LE1'])
  })

  it('Pass 15 regressions: combined orphan tags, internal eq/supp dots, all 7 Roman letters, spaced modifiers, and subfigure range prose', async () => {
    // 1. P2-1: Combined orphan tags and non-breaking-hyphen citation ranges fail citability so table fallback fires
    for (const [idx, artifact] of ['(A. 1). [1]', '[12; 13]. (A. 1).', '(A. 1). (I. 5) .', '[12\u201113].'].entries()) {
      expect(splitEvidenceSentences(artifact, 'paragraph')).toEqual([])
      const doc: PdfAnalysis = {
        documentId: `comb-orphan-${idx + 1}`,
        sourceHash: '3'.repeat(64),
        extractionVersion: PDF_EXTRACTION_VERSION,
        structureVersion: PDF_STRUCTURE_VERSION,
        pageCount: 1,
        outline: [],
        structure: {
          blocks: [
            { id: 'CH1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.03 }, kind: 'heading', text: '2 Results', memberIds: ['cm1'] },
            { id: 'CP1', page: 0, box: { x: 0.1, y: 0.12, width: 0.3, height: 0.02 }, kind: 'paragraph', paragraphId: 'P1', text: artifact, memberIds: ['cm2'] },
            { id: 'CT1', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.12 }, kind: 'table', text: 'Table 1: Summary\nModel A\t94.2%', memberIds: ['cm3'], objectId: 'T1' },
          ],
          objects: [
            { id: 'T1', kind: 'table', label: 'Table 1', page: 0, box: { x: 0.1, y: 0.20, width: 0.8, height: 0.12 }, memberIds: ['cm3'], availability: 'inline', reasons: [] },
          ],
          links: [],
          warnings: [],
        },
      }
      expect(isValidPdfAnalysis(doc)).toBe(true)
      const { index } = buildSag2Document(doc)
      const res = await retrieveSag2(index, 'Summarize Section 2', async () => JSON.stringify({ selectedIds: [], sufficient: true, bridgeTerms: [] }))
      expect(res.sag2.scopeCoverage?.complete).toBe(true)
      expect(res.evidenceCandidates!.some(c => c.kind === 'table' && c.text.includes('94.2%'))).toBe(true)
    }
    expect(splitEvidenceSentences('See Eq. (a. 1). Next sentence.', 'paragraph')).toEqual(['See Eq. (a. 1).', 'Next sentence.'])
    expect(splitEvidenceSentences('Table S. 1 reports 95% accuracy.', 'paragraph')).toEqual(['Table S. 1 reports 95% accuracy.'])

    // 2. P2-2: All 7 Roman letters (`I, V, X, L, C, D, M`) resist `. 5` merging while compact `C.1`/`D.1` still work
    for (const roman of ['I', 'V', 'X', 'L', 'C', 'D', 'M']) {
      expect(parseCaptionLabel(`Table ${roman}. 5 benchmarks`)).toEqual({ kind: 'table', label: `Table ${roman}` })
    }
    expect(parseCaptionLabel('Table C.1: Appendix C')).toEqual({ kind: 'table', label: 'Table C.1' })
    expect(parseCaptionLabel('Table D.1: Appendix D')).toEqual({ kind: 'table', label: 'Table D.1' })

    // 3. P2-3: Spaced measurement modifiers (`10–20 -fold`, `1–2- fold`) are rejected while prose dash titles stay valid
    expect(parseCaptionLabel('Table 10–20 -fold increase')).toBeUndefined()
    expect(parseCaptionLabel('Fig. 1–2- fold increase')).toBeUndefined()
    expect(extractAllObjectReferences('Tables 1, 2, 10–20 -fold improvement')).toEqual(['table:1', 'table:2'])
    expect(extractSectionReferences('Sections 1, 2, 10–20 -fold improvement')).toEqual(['1', '2'])
    expect(parseCaptionLabel('Table 1 - summary of results')).toEqual({ kind: 'table', label: 'Table 1' })
    expect(extractSectionNumber('Section 4.4 - reinforcement learning')).toBe('4.4')

    // 4. P2-4: Subfigure range prose (`Fig.1(a)–(c) show...`) stays classified as paragraph while captions keep figure:1
    const subRangeLines = [
      { box: { x: 0.1, y: 0.06, width: 0.8, height: 0.015 }, text: 'Fig.1(a)–(c) show the results.', memberIds: ['sr1'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.12, width: 0.8, height: 0.015 }, text: 'Fig. 1(a)-(c) illustrate the flow.', memberIds: ['sr2'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.18, width: 0.8, height: 0.015 }, text: '图1（a）—（c）显示结果。', memberIds: ['sr3'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.24, width: 0.8, height: 0.015 }, text: 'Fig.1(a)–(c): Training curves across tasks.', memberIds: ['sr4'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
    ]
    classifyLines(subRangeLines, new Set(), 0.015, new Set(), 0.015)
    expect(subRangeLines.map(l => l.kind)).toEqual(['paragraph', 'paragraph', 'paragraph', 'caption'])
    expect(extractAllObjectReferences('Fig.1(a)–(c): Training curves across tasks.')).toEqual(['figure:1'])
    expect(extractSectionReferences('比较Fig.1(a)–(c)，2和第3节')).toEqual(['3'])

    // Pass 16 regressions:
    // 1. Unicode non-breaking-hyphen inter-atom separators in orphan references still trigger table fallback
    expect(splitEvidenceSentences('[12]\u2011[13].', 'paragraph')).toEqual([])
    expect(splitEvidenceSentences('(A. 1)\u2011(A. 3).', 'paragraph')).toEqual([])

    // 2. Spaced paren equation dots, coordinated supplementary labels, Han-preceded labels, and plural Eqs.
    expect(splitEvidenceSentences('See Eq. ( a. 1). Next sentence.', 'paragraph')).toEqual(['See Eq. ( a. 1).', 'Next sentence.'])
    expect(splitEvidenceSentences('Tables S. 1 and S. 2 show that accuracy fell.', 'paragraph')).toEqual(['Tables S. 1 and S. 2 show that accuracy fell.'])
    expect(splitEvidenceSentences('如表 S. 1 所示，准确率为90%。', 'paragraph')).toEqual(['如表 S. 1 所示，准确率为90%。'])
    expect(splitEvidenceSentences('See Eqs. (1), (2).', 'paragraph')).toEqual(['See Eqs. (1), (2).'])

    // 3. Compact supplementary labels with layout whitespace (`TableS. 1`) resolve to `table:s.1`
    expect(extractAllObjectReferences('Explain TableS. 1')).toEqual(['table:s.1'])
    expect(parseCaptionLabel('TableS. 1: Supplementary')).toEqual({ kind: 'table', label: 'TableS. 1' })
    expect(extractAllObjectReferences('Explain Tables 1 and 2')).toEqual(['table:1', 'table:2'])

    // 4. Plural copulas & figure verbs keep subfigure range prose as paragraphs without duplicate objects
    const verbLines = [
      { box: { x: 0.1, y: 0.06, width: 0.8, height: 0.015 }, text: 'Fig. 1(a)–(c) are shown below.', memberIds: ['vl1'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
      { box: { x: 0.1, y: 0.12, width: 0.8, height: 0.015 }, text: 'Fig. 1(a)–(c) plot the loss.', memberIds: ['vl2'], kind: 'paragraph' as const, medianBoxHeight: 0.015 },
    ]
    classifyLines(verbLines, new Set(), 0.015, new Set(), 0.015)
    expect(verbLines.map(l => l.kind)).toEqual(['paragraph', 'paragraph'])
  })
})
