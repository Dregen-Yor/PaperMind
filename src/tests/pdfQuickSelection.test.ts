import { describe, expect, it } from 'vitest'
import type { CatalogEntry } from '../utils/pdfSummaryCatalog'
import { selectQuickObjects } from '../utils/pdfQuickSelection'

function item(id: string, page: number, caption = ''): CatalogEntry {
  const kind = id.startsWith('F') ? 'figure' : id.startsWith('T') ? 'table' : 'formula'
  return {
    id, page, kind, caption, reasons: [], box: { x: 0.1, y: 0.2, width: 0.7, height: 0.1 },
    availability: kind === 'formula' ? 'location-only' : 'inline',
    label: kind === 'formula' ? '(' + id.slice(1) + ')' : (kind === 'table' ? 'Table ' : 'Figure ') + id.slice(1),
    ...(kind === 'formula' ? { formulaText: 'y = Wx' } : {}),
  }
}

const choose = (objects: CatalogEntry[], texts: string[]) =>
  selectQuickObjects(objects, texts).map(({ visual, formulas }) => [visual.id, ...formulas.map(f => f.id)])

describe('quick visual and formula selection', () => {
  it('keeps one captioned visual when no keywords match, preferring more widely cited objects', () => {
    const first = item('F1', 0, 'Temperature distribution across sites.')
    const cited = { ...item('F2', 1, '不同季节的降水量'), mentionPages: [0, 1] }
    const table = item('T1', 0, 'Daily rainfall by month')
    expect(choose([first], [''])).toEqual([['F1']])
    expect(choose([first, cited], ['', ''])).toEqual([['F2']])
    expect(choose([table], [''])).toEqual([['T1']])
    expect(choose([first, cited, table, item('F3', 1, 'Architecture')], ['', ''])).toEqual([['F3']])
    expect(choose([item('F1', 0, 'Prior work'), item('F2', 0, '  ')], [''])).toEqual([])
  })

  it('recognizes network diagrams and worked examples while excluding logos and prior work', () => {
    const objects = [
      item('F1', 0, 'An example word lattice for the question.'),
      item('F2', 0, 'Simple neural module networks, corresponding to the questions.'),
      item('F3', 0, 'Institutional logo and sample graphics.'),
      item('F4', 0, 'Prior work: schematic of an older architecture.'),
    ]
    expect(choose(objects, [''])).toEqual([['F2'], ['F1']])
    expect(choose([item('F1', 0, 'Schematic of a typical speech recognition system.')], [''])).toEqual([['F1']])
  })
  it('leads with the method then its analysis and main result, ahead of background, setup and resource counts', () => {
    const objects = [
      item('F2', 0, 'A generic classification model. The final layer outputs class scores.'), item('T1', 0, 'Dataset statistics.'),
      item('F8', 1, 'Architecture of our recurrent routing method.'),
      item('T6', 2, 'Comparison of the models across five datasets.'),
      item('F9', 3, 'Visualisation of routing weights for unseen inputs.'),
      item('T7', 3, 'Comparison of trainable parameters.'),
    ]
    const before = structuredClone(objects)
    expect(choose(objects, ['', '', 'The main test results are in Table 6.', ''])).toEqual([['F8'], ['F9'], ['T6']])
    expect(objects).toEqual(before)
  })

  it('does not pad missing slots with unavailable images, uninformative captions or decorative figures', () => {
    const objects: CatalogEntry[] = [
      { ...item('F4', 0, 'Method overview'), availability: 'location-only' },
      { ...item('T4', 0, 'Main results'), availability: 'unavailable' },
      item('F5', 0), item('F6', 0, 'Institutional logo'), item('T1', 0, 'Training dataset statistics'),
    ]
    expect(choose(objects, [''])).toEqual([])
  })

  it('prefers an explicit same-sentence link across pages and never guesses by proximity', () => {
    const objects = [item('F4', 0, 'Proposed architecture'), item('E1', 0), item('E2', 1), item('T8', 1, 'Test accuracy')]
    expect(choose(objects, ['Fig. 4 implements the operation in Eq. (2).', 'Table 8 reports accuracy. Equation 2 is defined above.']))
      .toEqual([['F4', 'E2'], ['T8']])
    expect(choose(objects, ['Figure 4. Equation (1) and Eq. (2).', ''])).toEqual([['F4'], ['T8']])
  })

  it('uses specific method terms shared by a diagram and a numbered subsection containing an equation', () => {
    const objects = [
      item('F3', 0, 'Architecture with recurrent routing and a static baseline.'),
      item('E8', 0), item('E9', 0), item('F7', 0, 'Visualisation of recurrent routing.'),
    ]
    const text = 'a = 1 (8)\n3.2   Recurrent routing mechanisms\nWe update the states.\ny = Wx    (9)'
    expect(choose(objects, [text])).toEqual([['F3', 'E9'], ['F7']])
    expect(choose(objects, [text.replace('Recurrent routing', 'Other routing')])).toEqual([['F3'], ['F7']])
    expect(choose(objects, [text + '\nx = b (8)'])).toEqual([['F3'], ['F7']])
    expect(choose(objects, [text.replace('y = Wx', 'The definition in Eq.')])).toEqual([['F3'], ['F7']])
  })

  it('refuses ambiguous labels, unrelated numbers, unavailable formulas or multiple pairings in one sentence', () => {
    const objects = [item('F5', 0, 'Architecture of the proposed system'), item('E2', 0)]
    const sentence = 'Figure 5 depicts Equation (2).'
    expect(choose([...objects, { ...item('E7', 1), label: '(2)' }], [sentence, ''])).toEqual([['F5']])
    expect(choose([objects[0], { ...objects[1], availability: 'unavailable' }], [sentence])).toEqual([['F5']])
    expect(choose([...objects, item('E3', 0)], ['Figure 5 compares Eq. (2) and Eq. (3).'])).toEqual([['F5']])
    expect(choose(objects, ['Figure 5 does not use Eq. (2).'])).toEqual([['F5']])
    expect(choose([objects[0], { ...objects[1], reasons: ['ambiguous'] }], [sentence])).toEqual([['F5']])
    expect(choose([objects[0], { ...objects[1], box: { ...objects[1].box, width: 0 } }], [sentence])).toEqual([['F5']])
  })

  it('recognizes a direct equation reference in a caption even when extracted separately', () => {
    const objects = [item('F4', 0, 'Proposed architecture implementing Eq. (8).'),
      { ...item('E3', 1), label: '(8)', reasons: ['unverified-formula-layout'] }]
    expect(choose(objects, ['', ''])).toEqual([['F4', 'E3']])
    expect(choose([...objects, item('E1', 0)], ['Fig. 4 implements Eq. (1).', ''])).toEqual([['F4']])
  })

  it('caps links at two distinct formulas across the selected visuals and respects Chinese references', () => {
    const objects = [item('F4', 0, '本文提出的模型架构'), item('F5', 0, '可视化分析'), item('T6', 0, '主实验结果'),
      item('E1', 0), item('E2', 0), item('E3', 0)]
    expect(choose(objects, ['图4展示公式（1）。图5验证公式（2）。表6比较公式（3）。'])).toEqual([['F4', 'E1'], ['F5', 'E2'], ['T6']])
    const pairs = choose(objects, ['图4展示公式（1）。图5验证公式（1）。表6比较公式（3）。'])
    expect(pairs.flat().filter(id => id === 'E1')).toHaveLength(1)
  })
})

it('keeps main results ahead of appendix examples even with strong keywords', () => {
  expect(choose([item('F2', 0, 'Model architecture'), item('F6', 1, 'Experimental results'),
    item('F9', 3, 'Framework examples')], ['See Appendix A for details.', '', 'Appendix A\nExamples', '']))
    .toEqual([['F2'], ['F6']])
})
