import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LLMProfile } from '../stores/chat'
import type { ParsedSummaryInput } from '../utils/parsedSummary'
import { parsedSummaryFingerprint, requestParsedSummary, usesQuickThinkingOverride } from '../utils/parsedSummary'
import { MULTIMODAL_PDF_PARSER_KEY, type CatalogEntry } from '../utils/pdfSummaryCatalog'
import { resolvePdfReferences } from '../utils/pdfSummaryReferences'
import { prepareQuickSummary, assembleQuickSummary } from '../utils/pdfQuickSummary'
import { renderPdfRegions } from '../utils/visualSummaryPdf'
import { selectQuickObjects } from '../utils/pdfQuickSelection'

vi.mock('../utils/visualSummaryPdf', async original => ({
  ...await original<typeof import('../utils/visualSummaryPdf')>(), renderPdfRegions: vi.fn(),
}))
vi.mock('../utils/pdfQuickSelection', () => ({ selectQuickObjects: vi.fn() }))

const profile: LLMProfile = { id: 'test', name: 'test', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash', apiKey: 'private-key', temperature: 0.7, maxTokens: 0, topK: 0, systemPrompt: '' }
const jpeg = (value: string) => 'data:image/jpeg;base64,' + btoa(value)
const object = (id: string, page: number): CatalogEntry => ({
  id, page, kind: id[0] === 'F' ? 'figure' : id[0] === 'T' ? 'table' : 'formula',
  label: id[0] === 'F' ? 'Figure ' + id.slice(1) : id[0] === 'T' ? 'Table ' + id.slice(1) : '(' + id.slice(1) + ')',
  availability: id[0] === 'E' ? 'location-only' : 'inline', reasons: [],
  box: { x: 0.1, y: 0.3, width: 0.7, height: 0.2 },
})
const groups = [{ visual: object('F2', 1), formulas: [object('E4', 2)] },
  { visual: object('F3', 3), formulas: [] }, { visual: object('T2', 4), formulas: [] }]
function paper(scan = false): ParsedSummaryInput {
  return { kind: 'paper', sourceId: 'local-id', sourceHash: 'source', title: 'Title', parserKey: MULTIMODAL_PDF_PARSER_KEY,
    pdf: { base64: 'secret-source', catalogHash: 'catalog', objects: [
      ...groups.flatMap(g => [g.visual, ...g.formulas]), { ...object('E9', 5), formulaText: 'unselected-formula' },
    ] },
    document: { version: 1, warnings: [], items: Array.from({ length: 9 }, (_, page) => [
      { id: 'text-' + page, kind: 'text' as const, text: scan ? '' : page === 5 ? 'not selected' : 'Page ' + page + ' evidence',
        pages: [page], regions: [], images: [], caption: '' },
      { id: 'img-' + page, kind: 'picture' as const, text: '', pages: [page], regions: [], caption: '',
        images: [{ data: jpeg('page-' + page), page, assetId: 'f'.repeat(64) }] },
    ]).flat() } }
}
const narrative = {
  overview: '字符线索改善了标注。', motivation: '一个陌生词该怎么标注？',
  methodTitle: '按特征融合两种线索', approach: '先看拼写，再读上下文。',
  evidenceTitle: '收益来自哪一步？', setup: '固定训练数据，比较三种输入。',
  evidence: '跨任务增益不同。', takeawayTitle: '增益的适用范围', takeaway: '只评估了这些数据。',
}
const reply = {
  ...narrative,
  F2: { section: 'method', reading: '比较左右两条路径。', explanation: '主图' },
  F3: { section: 'evidence', reading: '上下两行各是一个词。', explanation: '分析图' },
  T2: { section: 'evidence', reading: '只看测试集，分数越高越好。', explanation: '主要结果' },
  E4: { latex: 'y=x+1', intuition: '输入每增加一，输出也增加一。' },
}
beforeEach(() => {
  vi.mocked(selectQuickObjects).mockReturnValue(groups)
  vi.mocked(renderPdfRegions).mockReset().mockImplementation(async (_, regions, emit) => {
    for (const region of regions) await emit(region.id, jpeg(region.id))
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('quick paper summary', () => {
  it('leads with the finding and embeds each visual and its equation in the relevant argument', async () => {
    const quick = await prepareQuickSummary(paper())
    const longer = '每个词的拼写和语境都能为标签选择提供线索。'.repeat(10)
    const content = assembleQuickSummary(JSON.stringify({ ...reply, F2: { ...reply.F2, explanation: longer } }), quick)
    const ordered = [narrative.overview, narrative.motivation, '## 按特征融合两种线索', narrative.approach,
      reply.F2.reading, '(figure:F2)', longer, '(formula:E4)', reply.E4.intuition, '## 收益来自哪一步？',
      narrative.setup, reply.F3.reading, '(figure:F3)', '分析图', reply.T2.reading, '(table:T2)', '主要结果',
      narrative.evidence, '## 增益的适用范围', narrative.takeaway]
    let last = -1
    for (const item of ordered) {
      const index = content.indexOf(item)
      expect(index, item).toBeGreaterThan(last)
      last = index
    }
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, approach: undefined }), quick)).toThrow()
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, takeaway: undefined }), quick)).toThrow()
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, methodTitle: '[link](asset:unknown)' }), quick)).toThrow()
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, T2: { ...reply.T2, section: 'unknown' } }), quick)).toThrow()
  })

  it('requires independent evidence even with a method diagram and no result table', async () => {
    vi.mocked(selectQuickObjects).mockReturnValue([groups[0]])
    const quick = await prepareQuickSummary(paper())
    const content = assembleQuickSummary(JSON.stringify(reply), quick)
    expect(content).toMatch(/主图[\s\S]*比较三种输入[\s\S]*跨任务增益不同/)
    expect(content).not.toMatch(/table:|分析图/)
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, evidence: undefined }), quick)).toThrow()
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, setup: '![外部](figure:F9)' }), quick)).toThrow()
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, motivation: '开场'.repeat(1000) }), quick)).toThrow()
  })

  it('retains the text evidence and limits for papers without eligible visuals', async () => {
    vi.mocked(selectQuickObjects).mockReturnValue([])
    const quick = await prepareQuickSummary(paper())
    const content = assembleQuickSummary(JSON.stringify({ ...reply, evidence: '现有比较给出的结果' }), quick)
    expect(content).toMatch(/一个陌生词[\s\S]*先看拼写[\s\S]*现有比较[\s\S]*只评估/)
    expect(content).not.toMatch(/figure:|table:|formula:|主图/)
    expect(() => assembleQuickSummary(JSON.stringify({ ...narrative, evidence: undefined }), quick)).toThrow()
  })

  it('sends only selected regions and excerpts, and reuses the exact crops once on publication', async () => {
    const input = paper()
    const quick = await prepareQuickSummary(input)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ ...reply, E9: 'unrelated', F9: 'unrelated' }),
    } }] })))
    const result = await requestParsedSummary(input, profile, '', undefined, quick)
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))
    expect(fetch).toHaveBeenCalledOnce()
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.messages[0].content).toContain('"E4"')
    expect(body.messages[0].content).toContain('"takeaway"')
    expect(body.messages[0].content).toContain('"evidence"')
    expect(body.messages[0].content).toContain('"methodTitle"')
    expect(JSON.stringify(body)).not.toMatch(/not selected|unselected-formula|secret-source|private-key|local-id|f{64}/)
    expect(body.messages[1].content.filter((x: {type: string}) => x.type === 'image_url').map(
      (x: {image_url: {url: string}}) => x.image_url.url)).toEqual(['F2', 'E4', 'F3', 'T2'].map(jpeg))
    expect(result.content).toMatch(/主图[\s\S]*formula:E4[\s\S]*分析图[\s\S]*主要结果/)
    expect(result.content).toContain('y=x+1')
    expect(result.content).not.toContain('unrelated')
    vi.mocked(window.db.documentSummary.saveAsset).mockImplementation(async (_, _id, data) =>
      atob(data.split(',')[1]).toLowerCase().padEnd(64, '0').replace('t', 'a'))
    const saved = await resolvePdfReferences(result.content, input.sourceId, input.pdf!, undefined, undefined, quick.images)
    expect(saved.objectAssets.map(a => a.id)).toEqual(['F2', 'F3', 'T2'])
    expect(saved.content.match(/\]\(paper-source:/g)).toHaveLength(4)
    expect(renderPdfRegions).toHaveBeenCalledOnce()
  })

  it('keeps only the source when an associated equation cannot be faithfully typeset', async () => {
    const quick = await prepareQuickSummary(paper())
    const content = assembleQuickSummary(JSON.stringify({ ...reply, E4: null }), quick)
    expect(content).toContain('(formula:E4)')
    expect(content).not.toContain('$$')
    const unsafe = { ...reply.E4, latex: '\\\\href{https://invalid}{x}' }
    expect(assembleQuickSummary(JSON.stringify({ ...reply, E4: unsafe }), quick)).not.toMatch(/href|输入每增加/)
  })

  it('drops a failed crop and its equation even if both appear in the answer', async () => {
    vi.mocked(renderPdfRegions).mockImplementationOnce(async (_, regions, emit) => {
      for (const region of regions) if (region.id !== 'F2') await emit(region.id, jpeg(region.id))
    })
    const quick = await prepareQuickSummary(paper())
    expect([...quick.images.keys()]).toEqual(['F3', 'T2'])
    expect(assembleQuickSummary(JSON.stringify(reply), quick)).not.toMatch(/formula:|F2|输入每增加/)
  })

  it('cannot inject custom image links, unrelated math, or persist an incomplete result', async () => {
    const input = paper()
    const quick = await prepareQuickSummary(input)
    expect(() => assembleQuickSummary('{"overview":"partial"}', quick)).toThrow()
    expect(() => assembleQuickSummary('not JSON', quick)).toThrow()
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, F2: { ...reply.F2, explanation: '![bad](figure:F9) $x=1$' } }), quick)).toThrow()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ finish_reason: 'length',
      message: { content: JSON.stringify(reply) } }] })))
    await expect(requestParsedSummary(input, profile, '', undefined, quick)).rejects.toThrow(/截断/)
  })

  it('limits scan fallback to three pages, with no automatic upload of full pages on normal text', async () => {
    vi.mocked(selectQuickObjects).mockReturnValue([])
    expect((await prepareQuickSummary(paper())).images.size).toBe(0)
    const scan = await prepareQuickSummary(paper(true))
    expect(scan.images.size).toBe(3)
    expect(assembleQuickSummary(JSON.stringify({ ...narrative, evidence: '扫描页概括' }), scan)).toContain('扫描页概括')
  })

  it('skips author contacts, retains the conclusion across a page break and skips references', async () => {
    vi.mocked(selectQuickObjects).mockReturnValue([])
    const input = paper(true)
    const texts = input.document.items.filter(t => t.kind === 'text')
    texts[0].text = 'A. Author contact@example.org\nAbstract\nFirst result'
    texts[6].text = '8   Conclusion\nThe result'
    texts[7].text = 'continues on this page.\nReferences\nBibliography entry'
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('First result')
    expect(quick.text).toContain('continues on this page')
    expect(quick.text).not.toMatch(/contact@example|Bibliography entry/)
  })

  it('adds worked examples and method context across a page boundary without sending unrelated pages', async () => {
    const input = paper()
    const pages = input.document.items.filter(item => item.kind === 'text')
    pages[0].text = 'Abstract\n' + 'a'.repeat(1500) + '\nIntroduction\nWhy this task is difficult.'
    pages[6].text = 'For example, a previously unseen input. The output layer produces a label.'
    pages[7].text = 'We add an auxiliary loss to encourage'
    pages[8].text = 'the two representations to align.\nReferences\nBibliography entry'
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('Why this task is difficult')
    expect(quick.text).toContain('previously unseen input')
    expect(quick.text).toContain('output layer produces')
    expect(quick.text).toContain('auxiliary loss')
    expect(quick.text).toContain('representations to align')
    expect(quick.text).not.toMatch(/not selected|Bibliography entry/)
    expect([...quick.images.keys()]).toEqual(['F2', 'E4', 'F3', 'T2'])
  })

  it('includes the declared study scope and requires a separate explanation of table units', async () => {
    const input = paper()
    const pages = input.document.items.filter(t => t.kind === 'text')
    pages[6].text = 'We evaluate our model on 12 datasets covering three tasks.\n' + 'rest '.repeat(400)
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('12 datasets covering three tasks')
    expect(() => assembleQuickSummary(JSON.stringify({ ...reply, T2: { ...reply.T2, reading: undefined } }), quick)).toThrow()
  })

  it('covers the method and training between early diagrams and late evaluation, including a second task', async () => {
    const input = paper()
    const pages = input.document.items.filter(t => t.kind === 'text')
    pages[0].text = 'Abstract\nWe answer questions from two domains.'
    pages[1].text = 'Model   Precision   Recall\nFigure 2: Model illustration.'
    pages[4].text = 'Table 2: Results.\nResults are shown in Table 2. Main task.'
    pages[3].text = 'Figure 3: Examples.\n' + 'filler '.repeat(300) + '\n4 Model\nWe select a program for each question.'
    pages[6].text = '4.2 Learning\nAt training time, we reward the sampled structure.'
    pages[7].text = 'Results are shown in Table 1. The transfer task improved less.'
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('select a program')
    expect(quick.text).toContain('reward the sampled structure')
    expect(quick.text).toContain('transfer task improved less')
    expect(quick.text).not.toContain('not selected')
  })

  it('keeps column headings before a results table caption to distinguish development and test metrics', async () => {
    const input = paper()
    const page = input.document.items.filter(t => t.kind === 'text')[4]
    page.text = 'DEV TEST\n' + '82 88 '.repeat(120) + '\nTable 2: Scores.\n' + 'discussion '.repeat(220)
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('DEV TEST')
    expect(quick.text).toContain('Table 2: Scores')
  })

  it('captures how candidate structures are built and the simplifying assumption behind them', async () => {
    const input = paper()
    const pages = input.document.items.filter(t => t.kind === 'text')
    pages[6].text = 'We\nfirst use a fixed parser to build candidates.\n' + 'filler '.repeat(320)
    pages[7].text = 'wrap-\nped '.repeat(550) + 'This is a sim-\nplifying assumption that excludes deeper structures.'
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('fixed parser')
    expect(quick.text).toContain('excludes deeper structures')
  })

  it('pairs diagram terminology with its definition on a separate method page', async () => {
    const input = paper()
    const pages = input.document.items.filter(t => t.kind === 'text')
    pages[1].text = 'exists\ntrue\nFigure 2: A network with a binary output.'
    pages[5].text = 'Variance is the second central moment.'
    pages[6].text = '4.1 Modules\nExists (Attention → Labels)\nexists   is the existential quantifier. It returns a boolean.'
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('existential quantifier')
    expect(quick.text).not.toContain('second central moment')
  })

  it('finds the actual analysis beyond a caption, merges overlap and skips unrelated references', async () => {
    const input = paper()
    const pages = input.document.items.filter(t => t.kind === 'text')
    pages[1].text = 'Figure 2: Architecture.\n' + 'padding '.repeat(200)
      + 'Fig. 20 describes a separate finding.\n' + 'padding '.repeat(300)
      + 'As shown in Fig. 2, the left branch alone fails on rare inputs.'
    pages[6].text = '7 Results\nGain on unseen inputs.\n7.1 Ablation study\nRemoving the gate reduced recall.'
    pages[7].text = '8 Limitations\nOnly two domains.\nReferences\nDiscard this entry.'
    pages[8].text = 'A. Author. More results from an ablation study.'
    const quick = await prepareQuickSummary(input)
    expect(quick.text).toContain('left branch alone fails')
    expect(quick.text.match(/Removing the gate reduced recall/g)).toHaveLength(1)
    expect(quick.text).toContain('Only two domains')
    expect(quick.text).not.toMatch(/separate finding|Discard this entry|More results from/)
  })

  it('separates mode fingerprints and only uses the thinking override on the official flash service', async () => {
    const input = paper()
    expect(await parsedSummaryFingerprint(input, profile, 'quick')).not.toEqual(await parsedSummaryFingerprint(input, profile))
    expect(usesQuickThinkingOverride(profile)).toBe(true)
    expect(usesQuickThinkingOverride({ ...profile, baseUrl: 'https://api.deepseek.com.example.org' })).toBe(false)
    expect(usesQuickThinkingOverride({ ...profile, model: 'custom' })).toBe(false)
  })
})
