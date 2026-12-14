import { describe, expect, it } from 'vitest'
import type { PdfElement } from '../types/pdfAnalysis'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'

function cell(id: string, x: number, y: number, text: string, width = 0.08): PdfElement {
  return { kind: 'text', id, text, box: { x, y, width, height: 0.012 }, fontSize: 12 }
}

function rule(id: string, y: number, x = 0.14, width = 0.72): PdfElement {
  return { kind: 'path', id, paint: 'stroke', box: { x, y, width, height: 0.008 } }
}

function analyze(elements: PdfElement[]) {
  return analyzePdfDocument(pdfLayoutDocument({ documentId: 'paper', sourceHash: 'hash', hashInput: 'bytes' },
    [{ page: 0, width: 800, height: 1000, rotation: 0, elements, warnings: [] }]))
}

function dataRow(y: number, i: number) {
  const width = i % 2 ? 0.035 : 0.075
  return [
    cell('name' + i, 0.16, y, 'Data ' + i),
    cell('task' + i, 0.43, y, 'Task ' + i),
    cell('count' + i, 0.83 - width, y, i % 2 ? '45' : '98,655', width),
  ]
}

describe('ruled PDF table boundaries', () => {
  it.each(['above', 'below'])('keeps the header and outer columns of a tall table with a narrow caption %s', side => {
    const table = [
      rule('top', 0.1),
      cell('first', 0.16, 0.11, 'Dataset'), cell('middle', 0.43, 0.11, 'Task'), cell('last', 0.75, 0.11, 'Count'),
      rule('bar', 0.125, 0.144, 0.716),
      ...Array.from({ length: 10 }, (_, i) => dataRow(0.137 + i * 0.017, i)).flat(),
      rule('bottom', 0.306),
    ]
    const { objects, blocks } = analyze([
      ...table, cell('caption', 0.33, side === 'above' ? 0.077 : 0.324, 'Table 4: Dataset sizes.', 0.34),
      cell('other', 0.875, 0.137, 'Note'), cell('body', 0.12, 0.367, 'Our results follow.', 0.7),
    ])
    expect(objects[0]).toMatchObject({ label: 'Table 4', availability: 'inline', reasons: [] })
    expect(objects[0].memberIds.sort()).toEqual(table.map(e => e.id).sort())
    expect(objects[0].box.y).toBeLessThanOrEqual(0.1)
    expect(objects[0].box.y + objects[0].box.height).toBeLessThan(0.324)
    expect(blocks.find(b => b.kind === 'table')?.text).toContain('Dataset\nTask\nCount')
  })

  it('uses the span of paired rules even for short tables with captions narrower than a row', () => {
    const { objects } = analyze([
      rule('upper', 0.1), ...dataRow(0.111, 0), ...dataRow(0.13, 1), rule('lower', 0.145),
      cell('caption', 0.33, 0.165, 'Table 2: Examples.', 0.34),
    ])
    expect(objects[0].availability).toBe('inline')
    expect(objects[0].memberIds).toEqual(expect.arrayContaining(['name0', 'count0', 'name1', 'count1']))
  })

  it('does not join distant matching rules across whitespace, prose or a competing table', () => {
    for (const interruption of [
      [], [cell('prose', 0.16, 0.21, 'A paragraph separates these tables.', 0.6)],
      [cell('second', 0.2, 0.21, 'Table 8: Other data.', 0.6)],
    ]) {
      const { objects } = analyze([
        rule('unrelated', 0.1), ...dataRow(0.112, 0), ...interruption, ...dataRow(0.278, 1), rule('bottom', 0.3),
        cell('caption', 0.15, 0.32, 'Table 9: Sample.', 0.7),
      ])
      const table = objects.find(o => o.label === 'Table 9')!
      expect(table.memberIds).not.toContain('unrelated')
      expect(table.availability).toBe('location-only')
    }
  })

  it('does not publish a partial set of rows after an interrupted span between rules', () => {
    const { objects } = analyze([
      rule('top', 0.1), ...dataRow(0.11, 0), ...dataRow(0.127, 1),
      cell('interruption', 0.16, 0.161, 'A separate paragraph.', 0.65),
      ...Array.from({ length: 6 }, (_, i) => dataRow(0.19 + i * 0.017, i + 2)).flat(),
      rule('bottom', 0.3), cell('caption', 0.14, 0.32, 'Table 5: Sample.', 0.72),
    ])
    expect(objects[0].availability).toBe('location-only')
    expect(objects[0].memberIds).not.toContain('top')
  })

  it('keeps unrelated prose outside the caption column as a conflicting line', () => {
    const { objects } = analyze([
      rule('top', 0.1), ...dataRow(0.11, 0), ...dataRow(0.13, 1),
      cell('prose', 0.16, 0.16, 'Unrelated note.', 0.14),
      rule('bottom', 0.18), cell('caption', 0.33, 0.2, 'Table 5: Sample.', 0.34),
    ])
    expect(objects[0].availability).toBe('location-only')
    expect(objects[0].memberIds).not.toContain('prose')
  })
})
