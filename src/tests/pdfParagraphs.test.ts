import { describe, expect, it } from 'vitest'
import type { PdfElement, PdfLayoutPage } from '../types/pdfAnalysis'
import { validateStructuredDocument } from '../utils/pdfAnalysisValidation'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'

function run(
  id: string,
  x: number,
  y: number,
  width: number,
  text: string,
  height = 0.0112,
  extra: Partial<Extract<PdfElement, { kind: 'text' }>> = {},
): PdfElement {
  return {
    kind: 'text',
    id,
    box: { x, y, width, height },
    text,
    fontSize: height * 1000,
    ...extra,
  }
}

function page(elements: PdfElement[], pageIndex = 0): PdfLayoutPage {
  return { page: pageIndex, width: 792, height: 1000, rotation: 0, elements, warnings: [] }
}

function analyze(...pages: PdfLayoutPage[]) {
  const doc = pdfLayoutDocument(
    { documentId: 'para-test', sourceHash: 'a'.repeat(64), hashInput: 'bytes' },
    pages.map((p, idx) => ({ ...p, page: idx })),
  )
  const structure = analyzePdfDocument(doc)
  expect(validateStructuredDocument(structure, pages.length)).toBe(true)
  return structure
}

describe('natural paragraph reconstruction (pdf-structure-v3)', () => {
  it('separates parskip-spaced natural paragraphs without detaching short closing lines (CoLaR 4.4 layout)', () => {
    const h = 0.0112
    const pitch = 0.0137 // ~1.22h intra-paragraph pitch
    const paraPitch = 0.0205 // ~1.83h paragraph pitch
    const items: PdfElement[] = [
      run('h44', 0.176, 0.616, 0.405, '4.4 Reinforcement learning results on the MATH dataset', 0.0114),
      // Para 1 (2 lines)
      run('p1a', 0.176, 0.646, 0.650, 'We train and evaluate CoLaR with RL on the challenging MATH dataset, using two base models.', h),
      run('p1b', 0.176, 0.646 + pitch, 0.649, 'The results are presented in Table 2. Our analysis of the results yields three key conclusions:', h),
      // Para 2: (1) with short closing line
      run('p2a', 0.176, 0.646 + pitch + paraPitch, 0.648, '(1) Exploration is crucial for difficult problems. The deterministic latent reasoning process', h),
      run('p2b', 0.176, 0.646 + 2 * pitch + paraPitch, 0.648, 'exhibits accuracy comparable to CoLaR-NLL despite longer reasoning chains in our experiments.', h),
      run('p2c', 0.176, 0.646 + 3 * pitch + paraPitch, 0.291, 'and exploitation for latent reasoning models.', h),
      // Para 3: (2) with very short closing line
      run('p3a', 0.176, 0.646 + 3 * pitch + 2 * paraPitch, 0.648, '(2) Averaged rewards promote exploitation. When training without this averaging design,', h),
      run('p3b', 0.176, 0.646 + 4 * pitch + 2 * paraPitch, 0.648, 'Qwen-1.5B converged to the upper length limit while Llama-1B tended towards collapse.', h),
      run('p3c', 0.176, 0.646 + 5 * pitch + 2 * paraPitch, 0.133, 'reasoning pathways.', h),
      // Para 4: (3)
      run('p4a', 0.176, 0.646 + 5 * pitch + 3 * paraPitch, 0.648, '(3) Base model quality impacts RL effectiveness. Supervised fine-tuning resulted in varying', h),
      run('p4b', 0.176, 0.646 + 6 * pitch + 3 * paraPitch, 0.648, 'performance across the two base LLMs, with larger RL gains on Qwen-1.5B. This', h),
    ]

    const structure = analyze(page(items))
    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    expect(paras).toHaveLength(4)
    expect(paras[0].text).toContain('three key conclusions:')
    expect(paras[1].text).toMatch(/^\(1\) Exploration.*latent reasoning models\.$/s)
    expect(paras[2].text).toMatch(/^\(2\) Averaged rewards.*reasoning pathways\.$/s)
    expect(paras[3].text).toMatch(/^\(3\) Base model quality.*This$/s)
  })

  it('isolates vertical arXiv sidebar stamps, preserves two-column gutter, and handles asymmetric first-line indents (BERT layout)', () => {
    const h = 0.0115
    const pitch = 0.016
    const indent = 0.0185 // > legacy 0.018 symmetric limit
    const elems: PdfElement[] = [
      // Vertical arXiv sidebar stamp with tall height (must NOT swallow lines or split Abstract!)
      run('arxiv', 0.031, 0.27, 0.029, 'arXiv:1810.04805v2 [cs.CL] 24 May 2019', 0.42),
      // Left column: Abstract + indented paragraphs
      run('h-abs', 0.26, 0.23, 0.08, 'Abstract', 0.013),
      run('l1', 0.12 + indent, 0.26, 0.34, 'We introduce a new language representa-', h),
      run('l2', 0.12, 0.26 + pitch, 0.36, 'tion model called BERT, which stands for', h),
      run('l3', 0.12, 0.26 + 2 * pitch, 0.36, 'Bidirectional Encoder Representations.', h),
      run('l4', 0.12 + indent, 0.26 + 3 * pitch, 0.34, 'BERT is conceptually simple and powerful.', h),
      run('l5', 0.12, 0.26 + 4 * pitch, 0.36, 'It obtains new state-of-the-art results.', h),
      run('l6', 0.12, 0.26 + 5 * pitch, 0.36, 'Across eleven NLP tasks. There is mini-', h),
      // Right column: indented paragraphs + cross-column continuation at top
      run('r0', 0.516, 0.26, 0.366, 'mal difference between pre-trained and', h),
      run('r1', 0.516, 0.26 + pitch, 0.366, 'fine-tuned downstream architectures.', h),
      run('r2', 0.516 + indent, 0.26 + 2 * pitch, 0.348, 'There are two existing strategies for apply-', h),
      run('r3', 0.516, 0.26 + 3 * pitch, 0.366, 'ing pre-trained language representations to', h),
      run('r4', 0.516, 0.26 + 4 * pitch, 0.366, 'downstream tasks: feature-based and fine-tuning.', h),
      run('r5', 0.516 + indent, 0.26 + 5 * pitch, 0.348, 'In this paper, we improve the fine-tuning', h),
      run('r6', 0.516, 0.26 + 6 * pitch, 0.366, 'approaches by proposing masked pre-training.', h),
    ]

    const structure = analyze(page(elems))
    // Sidebar stamp isolated as header, never in prose
    const headers = structure.blocks.filter(b => b.kind === 'header')
    expect(headers.some(b => b.text.includes('arXiv:1810.04805v2'))).toBe(true)

    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    // No cross-gutter merging and no first-line ripping
    expect(paras.some(p => p.text.includes('representa-\ntion model called BERT'))).toBe(true)
    expect(paras.some(p => p.text.includes('apply-\ning pre-trained language'))).toBe(true)
    expect(paras.some(p => p.text.includes('improve the fine-tuning\napproaches'))).toBe(true)
    // Cross-column logical paragraphId links left bottom ("There is mini-") with right top ("mal difference...")
    const leftEnd = paras.find(p => p.text.includes('There is mini-'))!
    const rightStart = paras.find(p => p.text.includes('mal difference'))!
    expect(leftEnd.paragraphId).toBeDefined()
    expect(rightStart.paragraphId).toBe(leftEnd.paragraphId)

    // Run conservation: exact sorted multiplicity equality (zero dropped and zero duplicate runs)
    const actualIds = structure.blocks.flatMap(b => b.memberIds).sort()
    const expectedIds = elems.map(e => e.id).sort()
    expect(actualIds).toEqual(expectedIds)
  })

  it('preserves word space after inline superscripts/subscripts and handles staggered two-column gutters without splitting spanning author rows', () => {
    const h = 0.0112
    const p1 = page([
      // Spanning author row above two-column region (must NOT be split by gutter below!)
      run('auth1', 0.25, 0.14, 0.20, 'Jacob Devlin, Ming-Wei Chang,', h),
      run('auth2', 0.456, 0.14, 0.28, 'Kenton Lee, Kristina Toutanova', h),
      // Staggered two-column body below y=0.22 (left & right baselines deliberately offset!)
      ...Array.from({ length: 6 }, (_, i) =>
        run(`lc${i}`, 0.10, 0.24 + i * 0.016, 0.36, `Left column prose sentence number ${i} continues smoothly.`, h),
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        run(`rc${i}`, 0.54, 0.248 + i * 0.016, 0.36, `Right column staggered prose line ${i} with offset baseline.`, h),
      ),
    ], 0)

    const p2 = page([
      // Inline superscript/subscript followed by normal prose (must preserve space: `Rd when`, `X(N) as well`)
      run('s1', 0.176, 0.20, 0.12, 'vector space R', h),
      run('s2', 0.297, 0.196, 0.008, 'd', 0.0075),
      run('s3', 0.309, 0.20, 0.30, 'when training with inputs X', h),
      run('s4', 0.610, 0.196, 0.018, '(N)', 0.0075),
      run('s5', 0.632, 0.20, 0.18, 'as well as labels.', h),
      // Chinese cross-page continuation end
      run('zh1', 0.176, 0.86, 0.64, '实验结果表明，引入平均奖励机制之后，模型在困难数学题上的推理长度显著缩短且', h),
    ], 1)

    const p3 = page([
      run('zh2', 0.176, 0.12, 0.60, '准确率获得稳定提升，同时避免了早期训练崩塌问题。', h),
    ], 2)

    const structure = analyze(p1, p2, p3)
    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    expect(paras.some(p => p.text.includes('Jacob Devlin, Ming-Wei Chang, Kenton Lee, Kristina Toutanova'))).toBe(true)
    const leftBlock = paras.find(p => p.text.includes('Left column prose sentence number 0'))!
    const rightBlock = paras.find(p => p.text.includes('Right column staggered prose line 0'))!
    expect(leftBlock.text).not.toContain('Right column')
    expect(rightBlock.text).not.toContain('Left column')

    const mathPara = paras.find(p => p.text.includes('vector space R'))!
    expect(mathPara.text).toContain('Rd when')
    expect(mathPara.text).toContain('X(N) as well')

    const zhStart = paras.find(p => p.text.includes('实验结果表明'))!
    const zhCont = paras.find(p => p.text.includes('准确率获得稳定提升'))!
    expect(zhStart.paragraphId).toBe(zhCont.paragraphId)

    // Validator rejects paragraphId on non-paragraph blocks or malformed IDs
    const bad = JSON.parse(JSON.stringify(structure)) as typeof structure
    bad.blocks[0].paragraphId = 'BAD'
    expect(validateStructuredDocument(bad, 3)).toBe(false)
  })

  it('reattaches inline math superscripts and arrows without shattering prose lines (DeepSets layout)', () => {
    const h = 0.0112
    const pitch = 0.0145
    const elems: PdfElement[] = [
      run('m1', 0.176, 0.20, 0.16, 'Property 1 A function f : 2', h),
      run('m2', 0.338, 0.196, 0.010, 'X', 0.0075), // superscript slightly higher & smaller
      run('m3', 0.352, 0.20, 0.025, '→ Y', h),
      run('m4', 0.382, 0.20, 0.44, 'acting on sets must be permutation invariant to the order of', h),
      run('m5', 0.176, 0.20 + pitch, 0.55, 'objects in the set, i.e. for any permutation of the input.', h),
    ]

    const structure = analyze(page(elems))
    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    expect(paras).toHaveLength(1)
    expect(paras[0].text).toContain('Property 1 A function f : 2')
    expect(paras[0].text).toContain('X')
    expect(paras[0].text).toContain('→ Y')
    expect(paras[0].text).toContain('objects in the set')
    expect(structure.objects.filter(o => o.kind === 'formula')).toHaveLength(0)
  })

  it('preserves hanging-indent reference entries and links cross-page continuations skipping floating figures', () => {
    const h = 0.0112
    const pitch = 0.014
    const p1 = page([
      run('ref1a', 0.15, 0.15, 0.65, '[12] Vaswani, A., Shazeer, N., Parmar, N., Uszkoreit, J.,', h),
      run('ref1b', 0.185, 0.15 + pitch, 0.61, 'Attention Is All You Need. Advances in Neural Information', h),
      run('ref1c', 0.185, 0.15 + 2 * pitch, 0.30, 'Processing Systems, 2017.', h),
      run('ref2a', 0.15, 0.15 + 3 * pitch, 0.65, '[13] Devlin, J., Chang, M.-W., Lee, K., and Toutanova, K.,', h),
      run('ref2b', 0.185, 0.15 + 4 * pitch, 0.55, 'BERT: Pre-training of Deep Bidirectional Transformers.', h),
      run('end1', 0.15, 0.85, 0.65, 'Meanwhile, CoLaR achieves larger RL gains on Qwen-1.5B. This', h),
    ], 0)

    const p2 = page([
      { kind: 'image', id: 'fig-img', box: { x: 0.18, y: 0.09, width: 0.64, height: 0.22 } },
      run('fig-cap', 0.18, 0.32, 0.64, 'Figure 4: Accuracy and reasoning chain length on GSM8k.', h),
      run('cont1', 0.15, 0.38, 0.65, 'observation aligns with prior findings on RL activation of', h),
      run('cont2', 0.15, 0.38 + pitch, 0.50, 'inherent reasoning capabilities in base language models.', h),
      run('h-next', 0.15, 0.45, 0.30, '4.5 Scaling CoLaR', 0.014),
      run('nextp', 0.15, 0.48, 0.65, 'we also evaluate larger backbones in the next section.', h),
    ], 1)

    const structure = analyze(p1, p2)
    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    const ref1 = paras.find(p => p.text.startsWith('[12]'))!
    const ref2 = paras.find(p => p.text.startsWith('[13]'))!
    expect(ref1.text).toContain('Processing Systems, 2017.')
    expect(ref2.text).toContain('Deep Bidirectional Transformers.')
    expect(ref1.id).not.toBe(ref2.id)

    const p1End = paras.find(p => p.text.endsWith('This'))!
    const p2Cont = paras.find(p => p.text.startsWith('observation aligns'))!
    const p2AfterHeading = paras.find(p => p.text.startsWith('we also evaluate'))!
    expect(p1End.paragraphId).toBe(p2Cont.paragraphId)
    expect(p2AfterHeading.paragraphId).not.toBe(p2Cont.paragraphId)
  })

  it('reattaches 7pt LaTeX superscripts, bridges wide subscripts, and ignores tiny diagram-label font skew', () => {
    const h = 0.0112
    const bodyFont = 12.6 // box.height / fontHeight ~= 0.89 (real LaTeX Computer Modern ratio)
    const scriptH = 0.0078
    const scriptFont = 8.8
    const pitch = 0.015
    const elems: PdfElement[] = [
      // Dozens of tiny diagram labels on the same page must not drag bodyFontHeight down
      ...Array.from({ length: 16 }, (_, i) =>
        run(`diag${i}`, 0.09, 0.10 + i * 0.016, 0.06, '3x3 conv, 64', 0.0065, { fontSize: 6.5 }),
      ),
      // Standard body prose establishing document typography on the same page
      ...Array.from({ length: 5 }, (_, i) =>
        run(`ctx${i}`, 0.176, 0.39 + i * pitch, 0.648, `We evaluate the standard training schedule across large-scale benchmarks in row ${i} carefully.`, h, { fontSize: bodyFont }),
      ),
      // Line 1: 7pt superscript `1:Lq` and `4` (60 x 10^4) inside normal prose
      run('l1a', 0.176, 0.50, 0.19, 'The hidden states h', h, { fontSize: bodyFont }),
      run('l1s', 0.368, 0.496, 0.022, '1:Lq', scriptH, { fontSize: scriptFont }),
      run('l1b', 0.394, 0.50, 0.25, 'are trained for up to 60 × 10', h, { fontSize: bodyFont }),
      run('l1e', 0.646, 0.496, 0.007, '4', scriptH, { fontSize: scriptFont }),
      run('l1c', 0.658, 0.50, 0.16, 'iterations total.', h, { fontSize: bodyFont }),
      // Line 2: wide subscripts `LoRA` and `model` splitting primary hosts horizontally on one row
      run('l2a', 0.176, 0.50 + pitch, 0.08, '|Θ| = 2 × L', h, { fontSize: bodyFont }),
      run('l2s1', 0.257, 0.504 + pitch, 0.035, 'LoRA', scriptH, { fontSize: scriptFont }),
      run('l2b', 0.296, 0.50 + pitch, 0.023, '× d', h, { fontSize: bodyFont }),
      run('l2s2', 0.319, 0.504 + pitch, 0.035, 'model', scriptH, { fontSize: scriptFont }),
      run('l2c', 0.358, 0.50 + pitch, 0.46, '× r, where LoRA adapts weight matrices cleanly.', h, { fontSize: bodyFont }),
    ]

    const structure = analyze(page(elems))
    const proseParas = structure.blocks.filter(b => b.kind === 'paragraph' && b.text.includes('hidden states'))
    expect(proseParas).toHaveLength(1)
    expect(proseParas[0].text).toContain('1:Lq')
    expect(proseParas[0].text).toContain('60 × 104 iterations')
    expect(proseParas[0].text).toContain('LoRA')
    expect(proseParas[0].text).toContain('model')
    expect(proseParas[0].text).toContain('adapts weight matrices cleanly.')
  })

  it('demotes tall calligraphic glyphs and wrapped numbered list items from headings, and skips bottom footnotes across columns', () => {
    const h = 0.014
    const pitch = 0.017
    const elems: PdfElement[] = [
      // Left column: paragraph with one tall calligraphic glyph H(x) (must stay paragraph, not heading)
      run('c1a', 0.085, 0.12, 0.12, 'Let us consider', h),
      run('c1h', 0.208, 0.114, 0.020, 'H', 0.022),
      run('c1b', 0.230, 0.12, 0.24, '(x) as an underlying mapping to be', h),
      run('c1c', 0.085, 0.12 + pitch, 0.38, 'fit by a few stacked layers in the network.', h),
      // Wrapped single-level numbered list items (body-sized -> paragraphs, not headings)
      run('n1a', 0.100, 0.12 + 3 * pitch, 0.37, '1. Supervised learning (SL) maps inputs to', h),
      run('n1b', 0.100, 0.12 + 4 * pitch, 0.35, 'outputs from labeled training pairs.', h),
      run('n2a', 0.100, 0.12 + 6 * pitch, 0.37, '2. Unsupervised learning (UL) discovers', h),
      run('n2b', 0.100, 0.12 + 7 * pitch, 0.37, 'latent representations that are compared', h),
      // Bottom-of-column footnote (must split from n2b AND not break n2b -> right col continuity)
      run('fn1', 0.086, 0.84, 0.30, '* Corresponding author (email: a@b.edu)', 0.011, { fontSize: 10 }),
      // Right column continuation of n2b (8 lines so two-column gutter is solidly established)
      run('r1', 0.515, 0.12, 0.38, 'against supervised objectives across tasks.', h),
      run('r2', 0.515, 0.12 + pitch, 0.38, 'Additional experiments confirm this trend.', h),
      run('r3', 0.515, 0.12 + 2 * pitch, 0.38, 'The representation quality scales smoothly.', h),
      run('r4', 0.515, 0.12 + 3 * pitch, 0.38, 'We evaluate both linear and fine-tuned heads.', h),
      run('r5', 0.515, 0.12 + 4 * pitch, 0.38, 'Results remain consistent across datasets.', h),
      run('r6', 0.515, 0.12 + 5 * pitch, 0.38, 'Further ablations isolate the architecture.', h),
      run('r7', 0.515, 0.12 + 6 * pitch, 0.38, 'Training remains stable at deeper depths.', h),
      run('r8', 0.515, 0.12 + 7 * pitch, 0.38, 'We report full metrics in the next section.', h),
      // Full-width bottom footnote below two-column region
      run('ff1', 0.085, 0.87, 0.82, '*PTMs are also known as pre-trained language models (PLMs) in this survey to avoid', 0.011, { fontSize: 10 }),
      run('ff2', 0.085, 0.884, 0.32, 'confusion with statistical language models.', 0.011, { fontSize: 10 }),
    ]

    const structure = analyze(page(elems))
    expect(structure.blocks.filter(b => b.kind === 'heading')).toHaveLength(0)

    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    expect(paras.some(p => p.text.includes('Let us consider') && p.text.includes('fit by a few stacked layers'))).toBe(true)
    const item1 = paras.find(p => p.text.startsWith('1. Supervised'))!
    const item2 = paras.find(p => p.text.startsWith('2. Unsupervised'))!
    const footnote = paras.find(p => p.text.startsWith('* Corresponding author'))!
    const rightTop = paras.find(p => p.text.startsWith('against supervised objectives'))!
    const fullFootnote = paras.find(p => p.text.startsWith('*PTMs are also known'))!

    expect(item1.id).not.toBe(item2.id)
    expect(item2.text).not.toContain('Corresponding author')
    expect(footnote.paragraphId).not.toBe(item2.paragraphId)
    expect(rightTop.paragraphId).toBe(item2.paragraphId)
    expect(fullFootnote.text).toContain('confusion with statistical language models.')
  })

  it('reconstructs Chinese implicit hanging-indent description list items cleanly', () => {
    const h = 0.012
    const pitch = 0.016
    const elems: PdfElement[] = [
      run('zh1a', 0.15, 0.20, 0.70, 'a4paper 纸张大小参数用于设定文档页面为标准国际 A4 尺寸并调整默认页边距与版心布局，', h),
      run('zh1b', 0.19, 0.20 + pitch, 0.66, '适用于中文排版及常见学术期刊投稿模板。', h),
      run('zh2a', 0.15, 0.20 + 2 * pitch, 0.70, 'twoside 控制文档采用双面打印模式并自动区分奇数页与偶数页的页眉与装订留白宽度，', h),
      run('zh2b', 0.19, 0.20 + 3 * pitch, 0.66, '使书籍与长篇技术手册的排版更加规整美观。', h),
    ]

    const structure = analyze(page(elems))
    const paras = structure.blocks.filter(b => b.kind === 'paragraph')
    expect(paras).toHaveLength(2)
    expect(paras[0].text).toContain('a4paper')
    expect(paras[0].text).toContain('学术期刊投稿模板。')
    expect(paras[1].text).toContain('twoside')
    expect(paras[1].text).toContain('更加规整美观。')
  })

  it('preserves two-column CJK reading order, keeps gutter-edge superscripts attached, and recovers raised inline operators', () => {
    const h = 0.012
    const pitch = 0.016
    // P1-1: 9 aligned pairs of 19-char Chinese lines across a 4% gutter must read L0..L8 then R0..R8
    const cjkElems: PdfElement[] = Array.from({ length: 9 }, (_, i) => [
      run(`cl${i}`, 0.08, 0.12 + i * pitch, 0.38, `左栏实验分析第${i}行描述了自然语言处理模型`, h),
      run(`cr${i}`, 0.50, 0.12 + i * pitch, 0.38, `右栏消融结果第${i}行验证了该方法在不同场景`, h),
    ]).flat()
    const cjkStruct = analyze(page(cjkElems))
    const cjkOrder = cjkStruct.blocks.filter(b => b.kind === 'paragraph').flatMap(b => b.memberIds)
    expect(cjkOrder).toEqual([
      ...Array.from({ length: 9 }, (_, i) => `cl${i}`),
      ...Array.from({ length: 9 }, (_, i) => `cr${i}`),
    ])

    // P1-3: Superscript extending 0.0005 into gutter [0.48, 0.52] stays attached to its left-column host
    // P2-7: Moderately raised inline ∑ stays attached to prose rather than becoming a standalone formula
    const mathColElems: PdfElement[] = [
      ...Array.from({ length: 7 }, (_, i) => [
        run(`ml${i}`, 0.08, 0.12 + i * pitch, 0.40, `Left column discussion line ${i} with full width text.`, h),
        run(`mr${i}`, 0.52, 0.12 + i * pitch, 0.40, `Right column discussion line ${i} with full width text.`, h),
      ]).flat(),
      run('base', 0.08, 0.26, 0.40, 'This representation is called X', h),
      run('sup2', 0.4805, 0.256, 0.006, '2', 0.0075, { fontSize: 7.5 }),
      run('opL', 0.08, 0.26 + pitch, 0.16, 'where the total', h),
      run('opSum', 0.244, 0.255 + pitch, 0.012, '∑', 0.015),
      run('opR', 0.260, 0.26 + pitch, 0.22, 'runs over all layers.', h),
      run('rc8', 0.52, 0.26, 0.40, 'Right column line eight continues independently.', h),
      run('rc9', 0.52, 0.26 + pitch, 0.40, 'Right column line nine finishes the argument.', h),
    ]
    const mathStruct = analyze(page(mathColElems))
    const leftText = mathStruct.blocks.filter(b => b.kind === 'paragraph' && b.box.x < 0.45).map(b => b.text).join('\n')
    expect(leftText).toContain('This representation is called X2')
    expect(leftText).toContain('where the total ∑ runs over all layers.')
    expect(mathStruct.blocks.filter(b => b.kind === 'formula')).toHaveLength(0)
  })

  it('respects multiline first-line indents across pages, guards Chinese theorem prefixes, and rejects duplicate block text IDs in validation', () => {
    const h = 0.012
    const pitch = 0.016
    // P2-10 & P2-11
    const p1 = page([
      run('zh1', 0.15, 0.20, 0.70, '模型在多阶段推理过程中动态调整隐空间压缩比例并且关注核心语义表征，', h),
      run('zh2', 0.15, 0.20 + pitch, 0.70, '注意力权重分布表明关键推理节点得到了充分保留，', h),
      run('zh3', 0.15, 0.20 + 2 * pitch, 0.70, '例如在长链条数学证明题中可以跳过冗余的中间步骤，', h),
      run('zh4', 0.15, 0.20 + 3 * pitch, 0.70, '证明了该方法能够在保持准确率的前提下大幅减少推理开销，', h),
      run('zh5', 0.15, 0.20 + 4 * pitch, 0.70, '定义域上的连续平滑特性进一步保证了优化过程稳定。', h),
      run('thm1', 0.15, 0.20 + 5 * pitch, 0.70, '定理 1：在有界方差条件下，压缩估计满足渐近无偏性质。', h),
      run('end1', 0.15, 0.85, 0.70, '上述实验现象提示我们可以进一步分析不同任务上的收敛规律', h),
    ], 0)
    // Multiline visibly indented new paragraph at top of page 2 (must NOT link to end1)
    const p2 = page([
      run('ind1', 0.175, 0.12, 0.675, '另外一组对比实验考察了训练数据规模对模型泛化能力的影响，', h),
      run('ind2', 0.15, 0.12 + pitch, 0.70, '实验结果显示在更大规模的数据集上优势更为显著。', h),
      run('n2a', 0.15, 0.12 + 3 * pitch, 0.70, '这一结论在多个开源基座模型上均得到一致复现。', h),
    ], 1)

    const structure = analyze(p1, p2)
    const p1Paras = structure.blocks.filter(b => b.page === 0 && b.kind === 'paragraph')
    expect(p1Paras[0].text).toContain('注意力权重分布')
    expect(p1Paras[0].text).toContain('例如在长链条')
    expect(p1Paras[0].text).toContain('证明了该方法')
    expect(p1Paras[0].text).toContain('定义域上的连续')
    expect(p1Paras.some(p => p.text.startsWith('定理 1：'))).toBe(true)

    const p1End = p1Paras.find(p => p.text.includes('上述实验现象'))!
    const p2Start = structure.blocks.find(b => b.page === 1 && b.text.includes('另外一组对比实验'))!
    expect(p2Start.paragraphId).not.toBe(p1End.paragraphId)

    // Validation hardening: reject duplicate memberId within a block and across blocks
    const dupIntra = JSON.parse(JSON.stringify(structure)) as typeof structure
    dupIntra.blocks[0].memberIds.push(dupIntra.blocks[0].memberIds[0])
    expect(validateStructuredDocument(dupIntra, 2)).toBe(false)

    const dupCross = JSON.parse(JSON.stringify(structure)) as typeof structure
    dupCross.blocks[1].memberIds.push(dupCross.blocks[0].memberIds[0])
    expect(validateStructuredDocument(dupCross, 2)).toBe(false)
  })
})
