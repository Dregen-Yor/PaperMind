import { describe, expect, it } from 'vitest'
import type { PdfTextElement } from '../types/pdfAnalysis'
import { buildLines, classifyLines } from '../utils/pdfBlocks'
import { pdfLayoutDocument } from '../utils/pdfLayout'
import { analyzePdfDocument } from '../utils/pdfStructure'

function text(id: string, x: number, y: number, width: number, value: string, height = 0.012): PdfTextElement {
  return { id, kind: 'text', text: value, box: { x, y, width, height }, fontSize: 1000 * height }
}

const classify = (...items: PdfTextElement[]) => classifyLines(buildLines(items), new Set(), 0.012, new Set())

describe('multi-sentence PDF captions', () => {
  it('preserves the complete figure description and its source IDs separately from the image and next paragraph', () => {
    const first = text('cap', 0.12, 0.265, 0.76, 'Figure 2: Two alternative architectures for the character encoder.')
    const second = text('key', 0.12, 0.281, 0.34, 'The dotted lines indicate vector concatenation.')
    const body = text('body', 0.12, 0.321, 0.76, 'the word can be represented by the input sequence.')
    const result = analyzePdfDocument(pdfLayoutDocument({ documentId: 'test', sourceHash: 'hash', hashInput: 'bytes' }, [{
      page: 0, width: 800, height: 1000, rotation: 0, warnings: [],
      elements: [{ id: 'fig', kind: 'image', box: { x: 0.16, y: 0.08, width: 0.68, height: 0.17 } }, first, second, body],
    }]))
    const caption = first.text + '\n' + second.text
    expect(result.objects[0]).toMatchObject({ caption, availability: 'inline', memberIds: ['fig'] })
    expect(result.blocks.find(b => b.kind === 'caption')).toMatchObject({
      text: caption, memberIds: ['cap', 'key'], objectId: 'F1', id: result.objects[0].captionBlockId,
    })
    expect(result.blocks.find(b => b.kind === 'paragraph')?.text).toBe(body.text)
  })

  it('keeps Chinese table notes and uppercase line wraps in their own columns', () => {
    const lines = classify(
      text('a', 0.1, 0.15, 0.37, '表 1：实验样本统计。'),
      text('b', 0.53, 0.15, 0.37, 'Figure 1: Test results across the'),
      text('a2', 0.1, 0.166, 0.23, '加粗表示最优结果。'),
      text('b2', 0.53, 0.166, 0.37, 'English and French corpora,'),
      text('b3', 0.53, 0.182, 0.15, 'respectively.'),
      text('body', 0.1, 0.182, 0.37, '本文接下来分析算法的适用范围。'),
    )
    expect(lines.map(line => line.memberIds)).toEqual([['a', 'a2'], ['b', 'b2', 'b3'], ['body']])
  })

  it('keeps adjacent prose with a different font, indent or new paragraph separate', () => {
    for (const next of [
      text('body', 0.1, 0.216, 0.28, 'Here we discuss the results.', 0.014),
      text('body', 0.113, 0.216, 0.22, 'The experiment has ended.'),
      text('body', 0.1, 0.216, 0.37, 'We now discuss the limitations of our study.'),
      text('body', 0.1, 0.216, 0.2, 'In this section we evaluate our approach.'),
      text('body', 0.1, 0.216, 0.21, '本文讨论以下问题。'),
    ]) {
      const lines = classify(text('cap', 0.1, 0.2, 0.37, 'Figure 1: Training results.'), next)
      expect(lines.map(l => l.kind)).toEqual(['caption', 'paragraph'])
    }
  })

  it('keeps a wrapped panel explanation across staggered rows in the other column', () => {
    const lines = classify(
      text('cap', 0.53, 0.2, 0.38, 'Fig. 3: Component overview.', 0.009),
      text('a', 0.1, 0.214, 0.37, 'This is an unrelated paragraph.', 0.012),
      text('panel', 0.53, 0.2117, 0.38, '(a) The first panel shows the', 0.009),
      text('details', 0.53, 0.224, 0.28, 'encoder architecture.', 0.009),
    )
    expect(lines.find(l => l.caption)?.memberIds).toEqual(['cap', 'panel', 'details'])
  })

  it('keeps aligned table cells separate even when the first cell looks like a wrapped word', () => {
    const lines = classify(
      text('cap', 0.1, 0.2, 0.37, 'Table 1: Performance'),
      text('method', 0.1, 0.216, 0.1, 'model'),
      text('value', 0.32, 0.216, 0.1, 'score'),
    )
    expect(lines.map(l => l.memberIds)).toEqual([['cap'], ['method'], ['value']])
  })
})
