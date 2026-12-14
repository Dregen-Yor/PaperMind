import { describe, expect, it } from 'vitest'
import type { PdfTextElement } from '../types/pdfAnalysis'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'

function run(id: string, text: string, x: number, y: number, width: number, height = 0.012): PdfTextElement {
  return { id, text, kind: 'text', fontSize: 1000 * height, box: { x, y, width, height } }
}

function analyze(elements: PdfTextElement[]) {
  return analyzePdfDocument(pdfLayoutDocument({ documentId: 'doc', sourceHash: 'hash', hashInput: 'bytes' },
    [{ page: 0, width: 720, height: 1000, rotation: 0, warnings: [], elements }]))
}

describe('displayed equation regions', () => {
  it('links each distant right-hand number to the whole expression including accents and both assignments', () => {
    const { objects, blocks, links } = analyze([
      run('forward', 'a = F(u)', 0.3, 0.25, 0.17),
      run('backward', 'b = G(u)', 0.53, 0.25, 0.17),
      run('n8', '(8)', 0.86, 0.25, 0.023),
      run('between', 'The next layer projects these states.', 0.12, 0.281, 0.6),
      run('accent', '−→', 0.4, 0.31, 0.014),
      run('sup', '∗', 0.362, 0.317, 0.009, 0.008),
      run('join', 'v = [a, b]', 0.35, 0.321, 0.1),
      run('project', 'w = tanh(Av)', 0.51, 0.321, 0.14),
      run('n9', '(9)', 0.86, 0.321, 0.023),
      run('body', 'See Equation 9 for the projection.', 0.12, 0.346, 0.4),
    ])
    expect(objects.map(o => o.label)).toEqual(['(8)', '(9)'])
    expect(objects[0].memberIds.sort()).toEqual(['backward', 'forward', 'n8'])
    expect(objects[1].memberIds.sort()).toEqual(['accent', 'join', 'n9', 'project', 'sup'])
    expect(objects[1].box).toMatchObject({ x: 0.35, y: 0.31 })
    expect(objects[1].box.width).toBeCloseTo(0.533)
    expect(objects[1].availability).toBe('location-only')
    expect(links).toContainEqual({ from: blocks.find(b => b.memberIds.includes('body'))!.id, to: objects[1].id, kind: 'mentions' })
    expect(blocks.find(b => b.objectId === objects[1].id)?.text).toContain('tanh')
  })

  it('keeps limits, numerator and denominator inside the same region without absorbing the next equation', () => {
    const { objects } = analyze([
      run('num', 'exp(x)', 0.53, 0.286, 0.06, 0.01),
      run('eq', 'q =', 0.38, 0.3, 0.12), run('n', '(4)', 0.86, 0.3, 0.02),
      run('sum', '∑', 0.51, 0.312, 0.018, 0.009), run('den', 'exp(y)', 0.56, 0.311, 0.06),
      run('lower', 'j=1', 0.512, 0.32, 0.024, 0.008),
      run('next', 'b = A + q', 0.45, 0.342, 0.12), run('next-tag', '(5)', 0.86, 0.342, 0.02),
    ])
    expect(objects.map(o => o.label)).toEqual(['(4)', '(5)'])
    expect(objects[0].memberIds.sort()).toEqual(['den', 'eq', 'lower', 'n', 'num', 'sum'])
    expect(objects[0].box.y).toBeCloseTo(0.286)
    expect(objects[0].box.height).toBeCloseTo(0.042)
    expect(objects[1].memberIds.sort()).toEqual(['next', 'next-tag'])
  })

  it('does not assign superscript numbers, prose years or equations in an adjacent column to the wrong row', () => {
    const { objects } = analyze([
      run('left', 'a = W(x)', 0.17, 0.3, 0.21), run('left-tag', '(2)', 0.46, 0.3, 0.026),
      run('right', 'p = V(x)', 0.56, 0.3, 0.16), run('right-tag', '(3)', 0.86, 0.3, 0.025),
      run('super', '(1)', 0.61, 0.296, 0.012, 0.008),
      run('ref', 'These results follow Smith', 0.11, 0.323, 0.29),
      run('year', '(2019)', 0.435, 0.323, 0.05),
      run('right-prose', 'Further results are reported below.', 0.53, 0.323, 0.37),
    ])
    expect(objects).toHaveLength(2)
    expect(objects.find(o => o.label === '(2)')?.memberIds.sort()).toEqual(['left', 'left-tag'])
    expect(objects.find(o => o.label === '(3)')?.memberIds.sort()).toEqual(['right', 'right-tag', 'super'])
  })

  it('keeps an unnumbered expression together without borrowing a number across the gutter', () => {
    const { objects } = analyze([
      run('symbol', '→', 0.147, 0.19, 0.02),
      run('left', 'a = b', 0.145, 0.2, 0.339),
      run('other', '(7)', 0.847, 0.2, 0.02),
    ])
    expect(objects).toHaveLength(1)
    expect(objects[0].label).toBeUndefined()
    expect(objects[0].memberIds.sort()).toEqual(['left', 'symbol'])
  })

  it('retains a gate expression with multiple superscripts and a horizontal gap before the output', () => {
    const { objects } = analyze([
      run('body', 'The following gates combine the two vectors.', 0.12, 0.593, 0.7),
      run('a', '(1)', 0.32, 0.651, 0.018, 0.008),
      run('b', '(2)', 0.404, 0.651, 0.018, 0.008),
      run('c', '(3)', 0.476, 0.651, 0.018, 0.008),
      run('gate', 'g = σ(Wg tanh(Wg x + Wg m))', 0.249, 0.653, 0.277, 0.014),
      run('out', 'y = g · x + (1 − g) · m', 0.58, 0.653, 0.17),
      run('tag', '(11)', 0.852, 0.653, 0.031),
      run('after', 'We report the results below.', 0.12, 0.686, 0.7),
    ])
    expect(objects).toHaveLength(1)
    expect(objects[0].label).toBe('(11)')
    expect(objects[0].memberIds.sort()).toEqual(['a', 'b', 'c', 'gate', 'out', 'tag'])
  })

  it('stops at the equation number before text from the other column and retains a wrapped function', () => {
    const { objects } = analyze([
      run('left', 'y = Wx', 0.16, 0.3, 0.23),
      run('tag', '(1)', 0.467, 0.3, 0.021),
      run('right', 'i.e.', 0.512, 0.3, 0.022),
      run('func', 'relate[i](h) = softmax(a', 0.59, 0.572, 0.185),
      run('cont', 'σ(Bv + e))', 0.614, 0.59, 0.202),
      run('number', '(2)', 0.856, 0.591, 0.019),
    ])
    expect(objects.map(o => o.label)).toEqual(['(1)', '(2)'])
    expect(objects[0].memberIds.sort()).toEqual(['left', 'tag'])
    expect(objects[1].memberIds.sort()).toEqual(['cont', 'func', 'number'])
  })

  it.each([['p(y)', 0.314], ['b = f(y)', 0.311]] as const)('reserves the next numbered baseline for %s', (value, y) => {
    const { objects } = analyze([
      run('a', 'a = f(x)', 0.31, 0.3, 0.24), run('n1', '(1)', 0.86, 0.3, 0.02),
      run('b', value, 0.31, y, 0.24), run('n2', '(2)', 0.86, y, 0.02),
    ])
    expect(objects.map(o => o.label)).toEqual(['(1)', '(2)'])
    expect(objects[0].memberIds.sort()).toEqual(['a', 'n1'])
    expect(objects[1].memberIds.sort()).toEqual(['b', 'n2'])
  })

  it('accepts long function names and keeps the labels out of the space used to gather scripts', () => {
    const { objects } = analyze([
      run('math', 'exists](h) = softmax', 0.552, 0.884, 0.157),
      run('args', 'max hk a + b', 0.73, 0.884, 0.093),
      run('tag', '(7)', 0.856, 0.885, 0.019),
      run('sub', 'k', 0.741, 0.895, 0.007, 0.008),
    ])
    expect(objects.map(o => o.label)).toEqual(['(7)'])
    expect(objects[0].memberIds.sort()).toEqual(['args', 'math', 'sub', 'tag'])
  })

  it('does not mistake a superscript within each term for a gap between two assignments', () => {
    const { objects } = analyze([
      run('left', 'f = F(c)', 0.303, 0.747, 0.171, 0.014),
      run('left-star', '∗', 0.314, 0.7433, 0.007, 0.0093),
      run('right', 'b = F(c)', 0.529, 0.747, 0.171, 0.014),
      run('right-star', '∗', 0.54, 0.7433, 0.007, 0.0093),
      run('tag', '(8)', 0.861, 0.747, 0.021),
    ])
    expect(objects).toHaveLength(1)
    expect(objects[0].label).toBe('(8)')
    expect(objects[0].memberIds.sort()).toEqual(['left', 'left-star', 'right', 'right-star', 'tag'])
  })
})
