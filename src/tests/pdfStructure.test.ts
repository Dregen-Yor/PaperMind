import { describe, expect, it } from 'vitest'
import type { PdfElement, PdfLayoutPage } from '../types/pdfAnalysis'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'
import { projectPdfText } from '../utils/pdfTextProjection'

function text(id: string, x: number, y: number, width: number, value: string, height = 0.012): PdfElement {
  return { kind: 'text', id, box: { x, y, width, height }, text: value, fontSize: 1000 * height }
}

function graphic(id: string, x: number, y: number, width: number, height: number, kind: 'image' | 'path' = 'image'): PdfElement {
  return { kind, id, box: { x, y, width, height } }
}

function page(elements: PdfElement[], warnings: string[] = []): PdfLayoutPage {
  return { page: 0, width: 800, height: 1000, rotation: 0, elements, warnings }
}

function analyze(...pages: PdfLayoutPage[]) {
  return analyzePdfDocument(pdfLayoutDocument({ documentId: 'paper', sourceHash: 'hash', hashInput: 'bytes' },
    pages.map((layout, index) => ({ ...layout, page: index }))))
}

describe('local PDF structure analysis', () => {
  it('keeps complete panels, axis and legend without absorbing a close caption, prose or adjacent figure', () => {
    const input = page([
      text('body', 0.07, 0.086, 0.4, 'We report the results in Fig. 12.'),
      graphic('a', 0.08, 0.1, 0.18, 0.16),
      graphic('b', 0.28, 0.1, 0.18, 0.16),
      text('axis', 0.06, 0.17, 0.015, '20'),
      text('legend', 0.17, 0.264, 0.15, '(a) Baseline'),
      text('caption', 0.07, 0.279, 0.4, 'Figure 12: Comparison.'),
      graphic('other', 0.53, 0.1, 0.37, 0.16),
      text('cap2', 0.53, 0.274, 0.37, '图 3：右侧实验'),
    ])
    const result = analyze(input)
    expect(result).toEqual(analyze(input))
    expect(result.objects).toHaveLength(2)
    const figure = result.objects.find(o => o.label === 'Figure 12')!
    expect(figure).toMatchObject({ id: 'F1', kind: 'figure', page: 0, availability: 'inline', caption: 'Figure 12: Comparison.' })
    expect(figure.memberIds.sort()).toEqual(['a', 'axis', 'b', 'legend'])
    expect(figure.box.y).toBeGreaterThanOrEqual(0.098)
    expect(figure.box.y + figure.box.height).toBeLessThanOrEqual(0.279)
    expect(result.objects[1]).toMatchObject({ id: 'F2', label: '图 3', memberIds: ['other'] })
    expect(result.links).toContainEqual({ kind: 'caption', from: figure.captionBlockId, to: 'F1' })
    expect(result.links).toContainEqual({ kind: 'mentions', from: result.blocks.find(b => b.memberIds.includes('body'))?.id, to: 'F1' })
  })

  it('keeps a spanning vector figure together and separates sequential figures in the same column', () => {
    const { objects } = analyze(page([
      graphic('chart', 0.09, 0.08, 0.8, 0.2, 'path'),
      text('tick', 0.32, 0.283, 0.04, '200'),
      text('cap', 0.08, 0.302, 0.84, 'Fig. 4. Results for all benchmarks.'),
      graphic('top', 0.08, 0.4, 0.36, 0.12),
      text('top-cap', 0.08, 0.525, 0.38, '图5：示意图'),
      graphic('bottom', 0.08, 0.6, 0.36, 0.16),
      text('bottom-cap', 0.08, 0.78, 0.38, '图 6. 例子'),
    ]))
    expect(objects.map(o => [o.id, o.availability, o.memberIds])).toEqual([
      ['F1', 'inline', ['chart', 'tick']], ['F2', 'inline', ['top']], ['F3', 'inline', ['bottom']],
    ])
  })

  it('uses a location for overlapping body, clipped geometry or orphan captions and never embeds the whole scan', () => {
    const { objects, warnings } = analyze(
      page([graphic('a', 0.1, 0.1, 0.42, 0.26),
        text('body', 0.11, 0.32, 0.41, 'This is a paragraph of body text that overlaps a drawing.'),
        text('caption', 0.11, 0.37, 0.42, 'Figure 1: Diagram')]),
      page([graphic('scan', 0, 0, 1, 1)], ['text-unavailable']),
      page([text('orphan', 0.2, 0.17, 0.38, '图 4：缺图')]),
      page([graphic('b', 0.2, 0.43, 0.58, 0.15), text('cap', 0.2, 0.6, 0.58, 'Fig. 2: Model')], ['layout-truncated']),
    )
    expect(objects.map(o => o.page)).toEqual([0, 2, 3])
    expect(objects.every(o => o.availability === 'location-only' && o.reasons.length)).toBe(true)
    expect(warnings.some(w => /scan|text-unavailable/.test(w))).toBe(true)
  })

  it('preserves table rows without guessing cells and keeps equation numbers separate from paragraph mentions', () => {
    const { objects, blocks, links } = analyze(page([
      text('caption', 0.1, 0.12, 0.36, 'Table 2: Accuracy'),
      graphic('line1', 0.1, 0.142, 0.38, 0.001, 'path'),
      text('r1', 0.1, 0.15, 0.1, 'Method'), text('r2', 0.32, 0.15, 0.1, 'Score'),
      text('r3', 0.1, 0.17, 0.1, 'Ours'), text('r4', 0.32, 0.17, 0.1, '94.5'),
      graphic('line2', 0.1, 0.19, 0.38, 0.001, 'path'),
      text('eq', 0.14, 0.31, 0.22, 'y = ax + b'), text('num', 0.42, 0.31, 0.04, '(7)'),
      text('body', 0.1, 0.39, 0.37, '见表 2 和公式（7）。'),
    ]))
    expect(objects.map(o => [o.id, o.label])).toEqual([['T1', 'Table 2'], ['E1', '(7)']])
    expect(objects[0].availability).toBe('inline')
    expect(objects[0].memberIds.sort()).toEqual(['line1', 'line2', 'r1', 'r2', 'r3', 'r4'])
    expect(blocks.find(b => b.kind === 'table')?.text).toContain('94.5')
    expect(links.filter(l => l.kind === 'mentions').map(l => l.to)).toEqual(['T1', 'E1'])
  })

  it('orders two columns around a spanning heading and avoids ambiguous numbered links', () => {
    const { blocks, links } = analyze(page([
      text('heading', 0.08, 0.08, 0.84, 'Introduction', 0.025),
      text('b', 0.54, 0.14, 0.38, 'Right column starts.'),
      text('a', 0.08, 0.14, 0.38, 'Left column starts.'),
      text('d', 0.54, 0.16, 0.38, 'Right column ends.'),
      text('c', 0.08, 0.16, 0.38, 'See Figure 1.'),
      text('cap1', 0.08, 0.43, 0.38, 'Figure 1: Main results'),
    ]), page([text('cap2', 0.08, 0.51, 0.38, 'Figure 1: Appendix')]))
    expect(blocks[0].kind).toBe('heading')
    expect(blocks.filter(b => b.kind === 'paragraph').flatMap(b => b.memberIds)).toEqual(['a', 'c', 'b', 'd'])
    expect(links.filter(l => l.kind === 'mentions')).toEqual([])
  })
})

describe('ambiguous regions and native evidence', () => {
  it('rejects a table header alone, detached footnotes and undersized panel fragments', () => {
    const { objects } = analyze(
      page([text('cap', 0.1, 0.1, 0.45, 'Table 1: Results'),
        ...[0.12, 0.135].flatMap((y, i) => [text('a' + i, 0.11, y, 0.1, 'Method'), text('b' + i, 0.26, y, 0.1, 'Score')])]),
      page([text('c2', 0.1, 0.1, 0.58, 'Table 2: Additional results'),
        text('body', 0.1, 0.5, 0.58, 'Table 2 displays the results.'),
        ...[0.6, 0.62, 0.64].flatMap((y, i) => [text('n' + i, 0.11, y, 0.03, String(i)), text('f' + i, 0.18, y, 0.3, 'Footnote')])]),
      page([graphic('part', 0.1, 0.1, 0.11, 0.05), text('c3', 0.1, 0.16, 0.55, 'Fig. 1. Panels (a) and (b)')]),
    )
    expect(objects.map(o => o.label)).toEqual(['Table 1', 'Table 2', 'Fig. 1'])
    expect(objects.every(o => o.availability === 'location-only')).toBe(true)
  })

  it('links a centered caption to flanking panels and keeps the wrapped caption separate', () => {
    const { objects, blocks } = analyze(page([
      graphic('left', 0.1, 0.15, 0.36, 0.2), graphic('right', 0.54, 0.15, 0.36, 0.2),
      text('c1', 0.435, 0.36, 0.13, 'Figure 1: Loss'),
      text('c2', 0.435, 0.376, 0.12, 'over time.'),
    ]))
    expect(objects).toHaveLength(1)
    expect(objects[0]).toMatchObject({ memberIds: ['left', 'right'], availability: 'inline', caption: 'Figure 1: Loss\nover time.' })
    expect(blocks.find(b => b.kind === 'caption')?.memberIds).toEqual(['c1', 'c2'])
  })

  it('recognizes a side caption, a native heading and a repeated margin', () => {
    const heading = text('native', 0.1, 0.1, 0.5, 'Background')
    if (heading.kind === 'text') heading.markedContentId = 'mcid-2'
    const first = page([heading, graphic('image', 0.1, 0.2, 0.4, 0.3), text('c', 0.52, 0.25, 0.36, 'Figure 9: Architecture.'),
      text('h0', 0.1, 0.02, 0.5, 'Journal 1')])
    first.structure = [{ role: 'H2', contentIds: ['mcid-2'] }]
    const { blocks, objects } = analyze(first, page([text('h1', 0.1, 0.02, 0.5, 'Journal 2')]),
      page([text('h2', 0.1, 0.02, 0.5, 'Journal 3')]))
    expect(blocks.filter(b => b.kind === 'header')).toHaveLength(3)
    expect(blocks.find(b => b.kind === 'heading')?.memberIds).toEqual(['native'])
    expect(objects).toHaveLength(1)
    expect(objects[0]).toMatchObject({ label: 'Figure 9', memberIds: ['image'], availability: 'inline' })
  })

  it('keeps aligned borderless rows, rejects malformed geometry and bounds pathological pages', () => {
    const rows = [0.13, 0.15, 0.17].flatMap((y, i) => [
      text('r' + i, 0.14, y, 0.12, 'Method'), text('s' + i, 0.3, y, 0.1, 'Value'),
    ])
    const { objects, warnings } = analyze(
      page([text('tab', 0.1, 0.105, 0.4, '表1：实验'), ...rows]),
      page([graphic('nan', NaN, 0.2, 0.4, 0.2), graphic('image', 0.2, 0.3, 0.5, 0.3)]),
      page(Array.from({ length: 50 }, (_, i) => text('c' + i, 0.1, i * 0.017, 0.35, 'Fig. ' + i + ': item'))),
    )
    expect(objects.map(o => o.availability)).toEqual(['inline', 'location-only'])
    expect(warnings).toEqual(['p2: invalid-geometry', 'p3: too-many-captions'])
  })
})

describe('caption direction and partial-group safeguards', () => {
  it('prefers an adjacent ruled table above the caption over two aligned prose columns below', () => {
    const { objects } = analyze(page([
      graphic('top', 0.13, 0.1, 0.74, 0.008, 'path'),
      text('h1', 0.14, 0.11, 0.08, 'Class'), text('h2', 0.45, 0.11, 0.09, 'Metric'),
      text('v1', 0.14, 0.13, 0.08, 'Mean'), text('v2', 0.45, 0.13, 0.09, '0.815'),
      graphic('bottom', 0.13, 0.145, 0.74, 0.012, 'path'),
      text('label', 0.1, 0.162, 0.8, 'Table 1: Scores by class.'),
      ...Array.from({ length: 5 }, (_, i) => [
        text('left' + i, 0.11, 0.2 + i * 0.015, 0.36, 'A paragraph in the left column starts here.'),
        text('right' + i, 0.53, 0.2 + i * 0.015, 0.36, 'The right column continues another paragraph.'),
      ]).flat(),
    ]))
    expect(objects[0].availability).toBe('inline')
    expect(objects[0].box.y + objects[0].box.height).toBeLessThan(0.162)
    expect(objects[0].memberIds.sort()).toEqual(['bottom', 'h1', 'h2', 'top', 'v1', 'v2'])
  })

  it('never infers a table from matching two-column paragraph baselines or a neighbouring bitmap alone', () => {
    const { objects } = analyze(page([
      text('caption', 0.1, 0.16, 0.8, 'Table I: Results.'),
      ...Array.from({ length: 5 }, (_, i) => [
        text('left' + i, 0.12, 0.19 + i * 0.016, 0.36, '在这一部分，本文描述了改进后的主要方法。'),
        text('right' + i, 0.52, 0.19 + i * 0.016, 0.36, 'This paragraph explains the methods in detail.'),
      ]).flat(),
    ]), page([
      graphic('image', 0.12, 0.14, 0.2, 0.12),
      text('side', 0.34, 0.15, 0.46, 'Figure 1: Confusion matrix.'),
      text('other', 0.12, 0.28, 0.68, 'Table 2: Unrelated results.'),
    ]))
    expect(objects.filter(o => o.kind === 'table').map(o => o.availability)).toEqual(['location-only', 'location-only'])
    expect(objects.find(o => o.label === 'Table 2')?.memberIds).not.toContain('image')
  })

  it('rejects adjacent table claims when opposite captions compete and avoids selecting from the wrong side', () => {
    const { objects } = analyze(page([
      graphic('edge1', 0.12, 0.08, 0.7, 0.008, 'path'),
      graphic('edge2', 0.12, 0.152, 0.7, 0.008, 'path'),
      text('caption1', 0.14, 0.16, 0.65, 'Table 1: Short table.'),
      graphic('edge3', 0.12, 0.19, 0.7, 0.008, 'path'),
      graphic('edge4', 0.12, 0.295, 0.7, 0.008, 'path'),
      ...[0.2, 0.22, 0.24, 0.26, 0.28].flatMap((y, i) => [
        text('name' + i, 0.13, y, 0.19, 'Measure'), text('value' + i, 0.42, y, 0.12, 'Value'),
      ]),
      text('caption2', 0.14, 0.307, 0.65, 'Table 2: Long table.'),
    ]))
    expect(objects[0].memberIds).not.toContain('edge3')
    expect(objects[1]).toMatchObject({ label: 'Table 2', availability: 'inline' })
    expect(objects[1].box.y + objects[1].box.height).toBeLessThan(0.307)
  })

  it('does not inline a table when its bottom stroke almost touches caption ascenders', () => {
    const { objects } = analyze(page([
      graphic('top', 0.12, 0.2, 0.7, 0.008, 'path'),
      graphic('bottom', 0.12, 0.295, 0.7, 0.008, 'path'),
      ...[0.215, 0.235, 0.255, 0.275].flatMap((y, i) => [
        text('name' + i, 0.13, y, 0.19, 'Measure'), text('value' + i, 0.42, y, 0.12, 'Value'),
      ]),
      text('caption', 0.14, 0.304, 0.65, 'Table 2: Results.'),
    ]))
    expect(objects[0].availability).toBe('location-only')
    expect(objects[0].reasons).toContain('caption-too-close')
  })

  it('does not publish an isolated panel or a fragment of its multi-line description', () => {
    const { objects } = analyze(page([
      graphic('a', 0.13, 0.11, 0.6, 0.24),
      text('line1', 0.13, 0.354, 0.6, '(a) Results under the first condition including'),
      text('line2', 0.13, 0.37, 0.5, 'details in the rest of the sentence.'),
      graphic('b', 0.13, 0.401, 0.6, 0.2),
      text('line3', 0.13, 0.606, 0.6, '(b) Results under the second condition.'),
      text('caption', 0.13, 0.627, 0.6, 'Figure 6: The complete panel group.'),
    ]))
    expect(objects.length).toBeGreaterThan(0)
    expect(objects.some(o => o.availability === 'inline')).toBe(false)
  })
})

it('keeps a second row of axis labels before the caption', () => {
  const result = analyze(page([
    graphic('chart', 0.1, 0.1, 0.4, 0.2),
    text('tick', 0.14, 0.304, 0.04, '100'),
    text('axis', 0.23, 0.322, 0.12, 'Iterations'),
    text('caption', 0.1, 0.345, 0.4, 'Figure 9: Accuracy.'),
  ]))
  const chart = result.objects.find(o => o.label === 'Figure 9')!
  expect(chart.memberIds).toContain('axis')
  expect(chart.box.y + chart.box.height).toBeGreaterThan(0.334)
  expect(chart.box.y + chart.box.height).toBeLessThan(0.345)
})

describe('typography-robust headings and borderless row-major tables', () => {
  it('does not misclassify body prose as headings on diagram-heavy pages with many tiny labels', () => {
    const tinyLabels = Array.from({ length: 30 }, (_, i) =>
      text(`lbl${i}`, 0.1 + (i % 5) * 0.07, 0.1 + Math.floor(i / 5) * 0.015, 0.04, `t${i}`, 0.0075),
    )
    const bodyLines = [
      text('p1', 0.52, 0.42, 0.38, 'the tensor2tensor library. Because the use', 0.0115),
      text('p2', 0.52, 0.436, 0.38, 'of Transformers has become common and our im-', 0.0115),
      text('p3', 0.52, 0.452, 0.38, 'plementation is almost identical to the original,', 0.0115),
      text('p4', 0.52, 0.468, 0.38, 'we omit an exhaustive background description.', 0.0115),
    ]
    const verticalStamp = {
      kind: 'text' as const,
      id: 'arxiv',
      box: { x: 0.02, y: 0.25, width: 0.02, height: 0.4 },
      text: 'arXiv:1810.04805v2 [cs.CL] 24 May 2019',
      fontSize: 12,
    }
    const realHeading = text('h1', 0.52, 0.38, 0.22, '3.1 Pre-training BERT', 0.0145)
    const result = analyze(page([...tinyLabels, verticalStamp, realHeading, ...bodyLines]))
    const headings = result.blocks.filter(b => b.kind === 'heading').map(b => b.text)
    expect(headings).toEqual(['3.1 Pre-training BERT'])
    expect(result.blocks.some(b => b.kind === 'paragraph' && b.text.includes('tensor2tensor'))).toBe(true)
  })

  it('reconstructs ragged booktabs tables with superscripts in row-major order and isolates single-column tables from right-column prose', () => {
    const result = analyze(
      page([
        text('cap', 0.18, 0.09, 0.64, 'Table 2: Translation quality and training cost.'),
        text('h1', 0.22, 0.135, 0.08, 'Model'),
        text('h2', 0.48, 0.125, 0.07, 'BLEU'),
        text('h3', 0.63, 0.125, 0.15, 'Training Cost (FLOPs)'),
        text('r1c1', 0.22, 0.16, 0.12, 'Transformer (base)'),
        text('r1c2', 0.48, 0.16, 0.04, '27.3'),
        text('r1c3', 0.66, 0.16, 0.05, '3.3 10'),
        text('r1op', 0.69, 0.159, 0.005, '·'),
        text('r1exp', 0.715, 0.156, 0.015, '18', 0.008),
        text('r2c1', 0.22, 0.18, 0.12, 'Transformer (big)'),
        text('r2c2', 0.48, 0.18, 0.04, '28.4'),
        text('r2c3', 0.66, 0.18, 0.05, '2.3 10'),
        text('r2op', 0.69, 0.179, 0.005, '·'),
        text('r2exp', 0.715, 0.176, 0.015, '19', 0.008),
        text('body', 0.18, 0.24, 0.64, 'Residual dropout is applied to the output of each sub-layer before addition.'),
      ]),
      page([
        text('t5r0c0', 0.10, 0.12, 0.10, 'Tasks'),
        text('t5r0c1', 0.24, 0.12, 0.08, 'MNLI'),
        text('t5r0c2', 0.34, 0.12, 0.08, 'QNLI'),
        text('t5r1c0', 0.10, 0.14, 0.10, 'BERTBASE'),
        text('t5r1c1', 0.24, 0.14, 0.08, '84.4'),
        text('t5r1c2', 0.34, 0.14, 0.08, '88.4'),
        text('t5r2c0', 0.10, 0.16, 0.10, 'No NSP'),
        text('t5r2c1', 0.24, 0.16, 0.08, '83.9'),
        text('t5r2c2', 0.34, 0.16, 0.08, '84.9'),
        text('t5cap', 0.10, 0.185, 0.36, 'Table 5: Ablation over pre-training tasks.'),
        text('rc1', 0.54, 0.12, 0.36, 'We recognize that it would also be possible to'),
        text('rc2', 0.54, 0.14, 0.36, 'train separate LTR and RTL models and combine'),
        text('rc3', 0.54, 0.16, 0.36, 'their representations at each token position.'),
      ]),
    )

    const t2Block = result.blocks.find(b => b.page === 0 && b.kind === 'table')
    expect(t2Block?.text).toContain('Transformer (big)\t28.4\t2.3 10· 19')
    expect(result.links).toContainEqual({ from: t2Block!.id, to: t2Block!.objectId, kind: 'contains' })

    const t5Block = result.blocks.find(b => b.page === 1 && b.kind === 'table')
    expect(t5Block?.text).toContain('No NSP\t83.9\t84.9')
    expect(t5Block?.text).not.toContain('We recognize')
  })

  it('recognizes numbered headings with trailing periods, column-isolated unnumbered headings, and protects tables from short trailing prose or clipped inline crops', () => {
    const result = analyze(
      page([
        text('h1', 0.1, 0.1, 0.3, '1. Introduction', 0.014),
        text('h2', 0.1, 0.14, 0.3, '3.1. Experimental Setup', 0.014),
        text('h3', 0.1, 0.2, 0.12, 'Results', 0.012),
        text('rp', 0.54, 0.2, 0.36, 'The right column continues discussing another topic in detail.', 0.012),
      ]),
      page([
        text('cap', 0.1, 0.1, 0.36, 'Table 3: Ablation results.'),
        text('a0', 0.1, 0.13, 0.1, 'Model'), text('b0', 0.24, 0.13, 0.08, 'MNLI'), text('c0', 0.34, 0.13, 0.08, 'QNLI'),
        text('a1', 0.1, 0.15, 0.1, 'Alpha'), text('b1', 0.24, 0.15, 0.08, '84.4'), text('c1', 0.34, 0.15, 0.08, '88.4'),
        text('a2', 0.1, 0.17, 0.1, 'Beta'), text('b2', 0.24, 0.17, 0.08, '83.9'), text('c2', 0.34, 0.17, 0.08, '84.9'),
        text('prose', 0.1, 0.195, 0.35, 'We observe a clear improvement.'),
      ]),
      page([
        text('narrow', 0.1, 0.1, 0.32, 'Table 4: Wide metrics.'),
        ...[0.13, 0.15, 0.17].flatMap((y, i) => [
          text(`w1_${i}`, 0.1, y, 0.1, `M${i}`),
          text(`w2_${i}`, 0.24, y, 0.08, `${80 + i}.1`),
          text(`w3_${i}`, 0.46, y, 0.08, `${90 + i}.2`),
        ]),
      ]),
    )

    const p0Headings = result.blocks.filter(b => b.page === 0 && b.kind === 'heading').map(b => b.text)
    expect(p0Headings).toEqual(['1. Introduction', '3.1. Experimental Setup', 'Results'])

    const t3Block = result.blocks.find(b => b.page === 1 && b.kind === 'table')
    expect(t3Block?.text).toContain('Beta\t83.9\t84.9')
    expect(t3Block?.text).not.toContain('We observe a clear improvement.')
    expect(result.blocks.some(b => b.page === 1 && b.kind === 'paragraph' && b.text.includes('We observe a clear improvement.'))).toBe(true)

    const t4Obj = result.objects.find(o => o.page === 2 && o.label === 'Table 4')
    expect(t4Obj?.availability).toBe('location-only')
  })

  it('detects alternating ACM headers and chapter-local CJK running headers without suppressing top-band section headings', () => {
    const pages: PdfLayoutPage[] = [
      // Odd pages: title + composite folio `1:N`
      page([
        text('h0a', 0.094, 0.085, 0.72, 'A Survey on Hallucination in Large Language Models', 0.011),
        text('h0b', 0.887, 0.085, 0.02, '1:1', 0.011),
        text('b0', 0.094, 0.14, 0.8, 'Body paragraph on page one with enough text to establish typography.', 0.012),
      ]),
      // Even pages: composite folio `1:N` + author running head
      page([
        text('h1a', 0.094, 0.085, 0.02, '1:2', 0.011),
        text('h1b', 0.82, 0.085, 0.086, 'Huang, et al.', 0.011),
        text('sec1', 0.094, 0.090, 0.42, '2.1 Unique Section Title', 0.013),
        text('b1', 0.094, 0.14, 0.8, 'Body paragraph on page two continuing the discussion cleanly.', 0.012),
      ]),
      page([
        text('h2a', 0.094, 0.085, 0.72, 'A Survey on Hallucination in Large Language Models', 0.011),
        text('h2b', 0.887, 0.085, 0.02, '1:3', 0.011),
        text('b2', 0.094, 0.14, 0.8, 'Body paragraph on page three.', 0.012),
      ]),
      page([
        text('h3a', 0.094, 0.085, 0.02, '1:4', 0.011),
        text('h3b', 0.82, 0.085, 0.086, 'Huang, et al.', 0.011),
        text('b3', 0.094, 0.14, 0.8, 'Body paragraph on page four.', 0.012),
      ]),
      // Chapter-local CJK running header paired with page number across only 2 pages of an 8-page doc
      page([
        text('c4a', 0.12, 0.06, 0.03, '14', 0.011),
        text('c4b', 0.60, 0.06, 0.25, '第一章 LATEX 的基本概念', 0.011),
        text('b4', 0.12, 0.14, 0.76, '这是第一章正文段落内容。', 0.012),
      ]),
      page([
        text('c5a', 0.12, 0.06, 0.03, '16', 0.011),
        text('c5b', 0.60, 0.06, 0.25, '第一章 LATEX 的基本概念', 0.011),
        text('b5', 0.12, 0.14, 0.76, '这是第一章第二段正文内容。', 0.012),
      ]),
      page([
        text('h6a', 0.094, 0.085, 0.72, 'A Survey on Hallucination in Large Language Models', 0.011),
        text('h6b', 0.887, 0.085, 0.02, '1:7', 0.011),
        text('b6', 0.094, 0.14, 0.8, 'Body paragraph on page seven.', 0.012),
      ]),
      page([
        text('h7a', 0.094, 0.085, 0.02, '1:8', 0.011),
        text('h7b', 0.82, 0.085, 0.086, 'Huang, et al.', 0.011),
        text('b7', 0.094, 0.14, 0.8, 'Body paragraph on page eight.', 0.012),
      ]),
    ]
    const result = analyze(...pages)
    expect(result.blocks.filter(b => b.kind === 'header' && b.text === 'Huang, et al.')).toHaveLength(3)
    expect(result.blocks.filter(b => b.kind === 'header' && b.text === '第一章 LATEX 的基本概念')).toHaveLength(2)
    expect(result.blocks.some(b => b.kind === 'heading' && b.text === '2.1 Unique Section Title')).toBe(true)
  })

  it('prevents table cells like 2.5 Pro from becoming headings while keeping top-of-column numbered headings in two-column layouts', () => {
    const result = analyze(
      // Page 1: table row containing "2.5 Pro" alongside peer cells
      page([
        text('cap', 0.12, 0.10, 0.76, 'Table 2: Benchmark comparison across models.'),
        graphic('rTop', 0.12, 0.13, 0.76, 0.004, 'path'),
        text('t0a', 0.14, 0.14, 0.12, 'Model'), text('t0b', 0.34, 0.14, 0.12, 'Version'), text('t0c', 0.60, 0.14, 0.08, 'Score'),
        text('t1a', 0.14, 0.16, 0.12, 'Gemini'), text('t1b', 0.34, 0.16, 0.10, '2.5 Pro'), text('t1c', 0.60, 0.16, 0.08, '85.3'),
        text('t2a', 0.14, 0.18, 0.12, 'Qwen3'), text('t2b', 0.34, 0.18, 0.10, '32B'), text('t2c', 0.60, 0.18, 0.08, '87.1'),
        graphic('rBot', 0.12, 0.20, 0.76, 0.004, 'path'),
        text('body', 0.12, 0.25, 0.76, 'We present the full evaluation results in Table 2 above.'),
      ]),
      // Page 2: two-column page with numbered heading at very top of left column opposite right-column prose
      page([
        text('h44', 0.085, 0.068, 0.32, '4.4 Domain-Specific and Task-Specific PTMs', 0.0115),
        ...Array.from({ length: 8 }, (_, i) => [
          text(`l${i}`, 0.085, 0.095 + i * 0.018, 0.39, `Left column discussion line ${i} about domain models.`, 0.012),
          text(`r${i}`, 0.515, 0.068 + i * 0.018, 0.39, `Right column discussion line ${i} continuing prior text.`, 0.012),
        ]).flat(),
      ]),
    )
    expect(result.blocks.filter(b => b.page === 0 && b.kind === 'heading')).toHaveLength(0)
    expect(result.blocks.find(b => b.page === 0 && b.kind === 'table')?.text).toContain('2.5 Pro')
    expect(result.blocks.some(b => b.page === 1 && b.kind === 'heading' && b.text === '4.4 Domain-Specific and Task-Specific PTMs')).toBe(true)
  })

  it('absorbs multi-label enclosed diagram callouts into figures, isolates consecutive tables, and captures textual tables with midrules', () => {
    const result = analyze(
      // Page 1: richly labeled diagram with >= 4 annotation labels + enclosed prompt callout
      page([
        graphic('diag', 0.15, 0.10, 0.70, 0.22, 'path'),
        text('d1', 0.18, 0.12, 0.10, 'Encoder', 0.009),
        text('d2', 0.36, 0.12, 0.12, 'Latent Head', 0.009),
        text('d4', 0.56, 0.12, 0.10, 'Decoder', 0.009),
        text('d5', 0.72, 0.12, 0.08, 'Loss', 0.009),
        text('d3', 0.20, 0.19, 0.48, 'Question: How many spoons are needed in this example?', 0.011),
        text('fcap', 0.15, 0.34, 0.70, 'Figure 2: Overview of the architecture diagram.'),
        text('prose', 0.15, 0.40, 0.70, 'This body paragraph sits cleanly below Figure 2.'),
      ]),
      // Page 2: two consecutive tables (Table 6 and Table 7) where Table 7 must not steal Table 6 graphics or emit empty table blocks
      page([
        text('c6', 0.12, 0.08, 0.76, 'Table 6: First model comparison.'),
        graphic('t6r1', 0.12, 0.10, 0.76, 0.005, 'path'),
        text('t6a', 0.14, 0.115, 0.12, 'Model'), text('t6b', 0.50, 0.115, 0.12, 'Math'),
        text('t6c', 0.14, 0.135, 0.12, 'Alpha'), text('t6d', 0.50, 0.135, 0.12, '57.8'),
        text('t6e', 0.14, 0.155, 0.12, 'Beta'), text('t6f', 0.50, 0.155, 0.12, '60.1'),
        graphic('t6r2', 0.12, 0.18, 0.76, 0.005, 'path'),
        text('c7', 0.12, 0.192, 0.76, 'Table 7: Second model comparison.'),
        graphic('t7r1', 0.12, 0.215, 0.76, 0.005, 'path'),
        text('t7a', 0.14, 0.23, 0.12, 'Model'), text('t7b', 0.50, 0.23, 0.12, 'Code'),
        text('t7c', 0.14, 0.25, 0.12, 'Gamma'), text('t7d', 0.50, 0.25, 0.12, '40.5'),
        text('t7e', 0.14, 0.27, 0.12, 'Delta'), text('t7f', 0.50, 0.27, 0.12, '44.3'),
        graphic('t7r2', 0.12, 0.295, 0.76, 0.005, 'path'),
      ]),
      // Page 3: textual survey table with inner midrules and long wrapped dialogue rows
      page([
        text('c1', 0.10, 0.10, 0.80, 'Table 1: Examples of hallucination categories.'),
        graphic('m1', 0.10, 0.13, 0.80, 0.005, 'path'),
        text('th1', 0.11, 0.14, 0.12, 'Category'), text('th2', 0.28, 0.14, 0.25, 'Example Dialog'), text('th3', 0.60, 0.14, 0.20, 'Explanation'),
        graphic('m2', 0.10, 0.16, 0.80, 0.005, 'path'),
        text('tr1', 0.26, 0.17, 0.62, 'Instruction: What are Thomas Edison main contributions? The response is factually wrong here.'),
        graphic('m3', 0.25, 0.20, 0.35, 0.005, 'path'),
        text('tr2', 0.11, 0.21, 0.12, 'Factuality'), text('tr3', 0.26, 0.21, 0.32, 'Response: Edison invented the light bulb.'), text('tr4', 0.60, 0.21, 0.28, 'Built on earlier designs.'),
        graphic('m4', 0.10, 0.24, 0.80, 0.005, 'path'),
        text('after', 0.10, 0.29, 0.80, 'Following Table 1, we discuss each hallucination category in detail.'),
      ]),
    )

    // Page 1: diagram callout stays inside figure, not leaked into paragraphs
    expect(result.blocks.filter(b => b.page === 0 && b.kind === 'paragraph').map(b => b.text)).toEqual([
      'This body paragraph sits cleanly below Figure 2.',
    ])
    expect(result.blocks.find(b => b.page === 0 && b.kind === 'figure')?.text).toContain('How many spoons')

    // Page 2: both Table 6 and Table 7 captured with distinct non-empty content
    const p1Tables = result.blocks.filter(b => b.page === 1 && b.kind === 'table')
    expect(p1Tables).toHaveLength(2)
    expect(p1Tables[0].text).toContain('57.8')
    expect(p1Tables[1].text).toContain('44.3')
    expect(p1Tables.every(t => t.text.trim().length > 0)).toBe(true)

    // Page 3: textual table with midrules captured completely without swallowing trailing prose
    const p2Table = result.blocks.find(b => b.page === 2 && b.kind === 'table')
    expect(p2Table?.text).toContain('Edison')
    expect(p2Table?.text).toContain('Built on earlier designs.')
    expect(result.blocks.some(b => b.page === 2 && b.kind === 'paragraph' && b.text.includes('Following Table 1'))).toBe(true)
  })

  it('preserves numbered headings in extended top bands (including native H2), prevents cross-gutter formula/table leaks, and keeps figure overlap conflicts', () => {
    // P1-2: Distinct numbered headings at y=0.087 must never collapse into repeated margins or disappear from projected text.
    const h1 = text('h1', 0.10, 0.087, 0.30, '1. Results', 0.014)
    const h2 = text('h2', 0.10, 0.087, 0.30, '2. Results', 0.014)
    const h3 = text('h3', 0.10, 0.087, 0.30, '3. Results', 0.014)
    if (h1.kind === 'text') h1.markedContentId = 'mc-h1'
    const pA = page([h1, text('ba', 0.10, 0.14, 0.80, 'First section body text discusses benchmark accuracy in detail.')])
    pA.structure = [{ role: 'H2', contentIds: ['mc-h1'] }]
    const pB = page([h2, text('bb', 0.10, 0.14, 0.80, 'Second section body text discusses ablation metrics in detail.')])
    const pC = page([h3, text('bc', 0.10, 0.14, 0.80, 'Third section body text discusses efficiency trade-offs in detail.')])
    const headingDoc = pdfLayoutDocument({ documentId: 'head', sourceHash: 'a'.repeat(64), hashInput: 'bytes' }, [
      { ...pA, page: 0 },
      { ...pB, page: 1 },
      { ...pC, page: 2 },
    ])
    const headingStruct = analyzePdfDocument(headingDoc)
    expect(headingStruct.blocks.filter(b => b.kind === 'heading').map(b => b.text)).toEqual(['1. Results', '2. Results', '3. Results'])
    const projected = projectPdfText({
      documentId: headingDoc.documentId,
      sourceHash: headingDoc.sourceHash,
      extractionVersion: 'pdfjs-layout-v2',
      structureVersion: 'pdf-structure-v3',
      pageCount: 3,
      outline: [],
      structure: headingStruct,
    }).pages.join('\n')
    expect(projected).toContain('1. Results')
    expect(projected).toContain('2. Results')
    expect(projected).toContain('3. Results')

    // P2-6 & P2-8: Opposite-column formulas must stay separate, and opposite-column prose must not let a left-column table swallow prose.
    const twoColStruct = analyze(page([
      text('tcap', 0.08, 0.10, 0.38, 'Table 1: Left metrics.'),
      graphic('tr1', 0.08, 0.125, 0.38, 0.004, 'path'),
      text('ta1', 0.09, 0.135, 0.10, 'Model'), text('tb1', 0.30, 0.135, 0.08, 'Score'),
      text('ta2', 0.09, 0.155, 0.10, 'Ours'), text('tb2', 0.30, 0.155, 0.08, '91.5'),
      graphic('tr2', 0.08, 0.175, 0.38, 0.004, 'path'),
      text('lp1', 0.08, 0.21, 0.38, 'This is a long body paragraph below the table that explains the evaluation setup carefully.'),
      graphic('tr3', 0.08, 0.26, 0.38, 0.004, 'path'),
      // Establish a clear two-column gutter
      ...Array.from({ length: 7 }, (_, i) => [
        text(`gl${i}`, 0.08, 0.30 + i * 0.02, 0.38, `Left column prose sentence ${i} with standard academic text.`),
        text(`gr${i}`, 0.52, 0.14 + i * 0.02, 0.38, `Right column prose sentence ${i} sharing baselines with left side.`),
      ]).flat(),
      ...Array.from({ length: 5 }, (_, i) =>
        text(`gr2_${i}`, 0.52, 0.30 + i * 0.02, 0.38, `Right column continuation line ${i} below the table region.`),
      ),
      // Two independent expressions on opposite sides of the detected gutter
      text('eqL', 0.38, 0.46, 0.08, 'x = y'),
      text('eqR', 0.53, 0.46, 0.08, 'z = a'),
    ]))
    const leftTable = twoColStruct.blocks.find(b => b.kind === 'table')
    expect(leftTable?.text).not.toContain('long body paragraph')
    expect(twoColStruct.blocks.some(b => b.kind === 'paragraph' && b.text.includes('long body paragraph'))).toBe(true)
    const formulas = twoColStruct.objects.filter(o => o.kind === 'formula')
    expect(formulas.some(f => f.memberIds.includes('eqL') && f.memberIds.includes('eqR'))).toBe(false)

    // P2-9 / P2-1: Even with >= 4 enclosed diagram labels, detached numbered equations (`E = mc²` + `(1)`)
    // and full-size Latin or Chinese body sentences must stay outside the figure as conflicts/separate formulas.
    const overlapStruct = analyze(
      page([
        graphic('g1', 0.10, 0.10, 0.60, 0.28, 'path'),
        text('l1', 0.12, 0.12, 0.08, 'Node A', 0.009),
        text('l2', 0.24, 0.12, 0.08, 'Node B', 0.009),
        text('l3', 0.36, 0.12, 0.08, 'Node C', 0.009),
        text('l4', 0.48, 0.12, 0.08, 'Node D', 0.009),
        text('sent', 0.12, 0.30, 0.48, '这一完整中文正文句子与上方图形区域存在重叠冲突。', 0.012),
        text('cap1', 0.10, 0.40, 0.60, 'Figure 1: Plain drawing.'),
      ]),
      page([
        graphic('g2', 0.10, 0.10, 0.72, 0.28, 'path'),
        text('m1', 0.12, 0.12, 0.08, 'Axis X', 0.009),
        text('m2', 0.24, 0.12, 0.08, 'Axis Y', 0.009),
        text('m3', 0.36, 0.12, 0.08, 'Axis Z', 0.009),
        text('m4', 0.48, 0.12, 0.08, 'Scale', 0.009),
        // Wide-separation detached equation (gap = 0.42 > 0.40) AND two equations sharing one baseline
        text('eqExpr', 0.18, 0.22, 0.14, 'E = mc²', 0.012),
        text('eqTag', 0.74, 0.22, 0.04, '(1)', 0.012),
        text('eqLeft', 0.12, 0.28, 0.14, 'a = bx', 0.012),
        text('eqLeftTag', 0.32, 0.28, 0.04, '(2)', 0.012),
        text('eqExpr2', 0.43, 0.28, 0.14, 'F = ma', 0.012),
        text('eqTag2', 0.74, 0.28, 0.04, '(3)', 0.012),
        text('cap2', 0.10, 0.40, 0.72, 'Figure 2: Chart with detached equations.'),
      ]),
    )
    const fig1 = overlapStruct.objects.find(o => o.page === 0 && o.label === 'Figure 1')!
    expect(fig1.availability).toBe('location-only')
    expect(fig1.reasons).toContain('content-overlap')
    expect(overlapStruct.blocks.some(b => b.page === 0 && b.kind === 'paragraph' && b.text.includes('存在重叠冲突'))).toBe(true)
    const fig2 = overlapStruct.objects.find(o => o.page === 1 && o.label === 'Figure 2')!
    expect(fig2.memberIds).not.toContain('eqExpr')
    expect(fig2.memberIds).not.toContain('eqTag')
    expect(fig2.memberIds).not.toContain('eqLeft')
    expect(fig2.memberIds).not.toContain('eqLeftTag')
    expect(fig2.memberIds).not.toContain('eqExpr2')
    expect(fig2.memberIds).not.toContain('eqTag2')
    expect(overlapStruct.objects.some(o => o.page === 1 && o.kind === 'formula' && o.memberIds.includes('eqExpr'))).toBe(true)
    expect(overlapStruct.objects.some(o => o.page === 1 && o.kind === 'formula' && o.label === '(2)' && o.memberIds.includes('eqLeft') && o.memberIds.includes('eqLeftTag'))).toBe(true)
    expect(overlapStruct.objects.some(o => o.page === 1 && o.kind === 'formula' && o.label === '(3)' && o.memberIds.includes('eqExpr2') && o.memberIds.includes('eqTag2'))).toBe(true)
  })
})
