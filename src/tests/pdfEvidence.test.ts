import { describe, expect, it } from 'vitest'
import { findEvidenceRanges } from '../utils/pdfEvidence'

describe('PDF evidence text matching', () => {
  it('locates a sentence across line breaks and punctuation differences', () => {
    expect(findEvidenceRanges('The model improves reasoning\naccuracy by 12.5 points', 'The model improves reasoning accuracy by 12.5 points.'))
      .toEqual([{ start: 0, end: 52 }])
  })
  it('returns all repeated values so a table can avoid an ambiguous cell highlight', () => {
    expect(findEvidenceRanges('74.7   81.2   74.7', '74.7')).toEqual([{ start: 0, end: 4 }, { start: 14, end: 18 }])
  })
  it('does not turn an unmatched quotation into an arbitrary text highlight', () => {
    expect(findEvidenceRanges('Measured score: 74.7', 'Invented score: 99.9')).toEqual([])
  })
  it('does not match a number inside a different table value', () => {
    expect(findEvidenceRanges('174.7  74.7  74.71', '74.7')).toEqual([{ start: 7, end: 11 }])
  })
  it('selects the right percentage even when another text run has the same digits', () => {
    const text = '12.3% accuracy.1.23% accuracy.'
    expect(findEvidenceRanges(text, '1.23% accuracy.')).toEqual([{ start: 15, end: 29 }])
    expect(findEvidenceRanges(text, '1.23% accuracy.', [15])).toEqual([{ start: 15, end: 29 }])
  })
  it.each([
    ['12.3% accuracy.', '1.23% accuracy.'],
    ['1.23 accuracy.', '1.23% accuracy.'],
    ['1.23 %', '1.23'],
    ['1.23‰ accuracy.', '1.23 accuracy.'],
    ['− 1.23%', '1.23%'],
    ['±1.23%', '1.23%'],
    ['–1.23%', '1.23%'],
    ['+1.23%', '-1.23%'],
    ['1.23%', '23%'],
    ['准确率.23%', '23%'],
    ['1 23%', '123%'],
    ['The data-set scored −12.3%.', 'The dataset scored -1.23%.'],
  ])('does not relax numeric identity in %s for %s', (text, quote) => {
    expect(findEvidenceRanges(text, quote)).toEqual([])
  })
  it('keeps the sign and percent glyphs in the original UTF-16 range across runs', () => {
    const text = '𠀀 −１.２３ ％'
    expect(findEvidenceRanges(text, '-1.23%', [4, 6, 9])).toEqual([{ start: 3, end: 10 }])
    expect(findEvidenceRanges(text, '1.23%', [4, 6, 9])).toEqual([])
  })
  it('distinguishes adjacent decimal cells from a number split across PDF text runs', () => {
    expect(findEvidenceRanges('74.774.7', '74.7', [4])).toEqual([{ start: 0, end: 4 }, { start: 4, end: 8 }])
    const cells = '12.31.23% accuracy.'
    expect(findEvidenceRanges(cells, '1.23% accuracy.', [4])).toEqual([{ start: 4, end: 18 }])
    expect(findEvidenceRanges(cells, '23% accuracy.', [4])).toEqual([])
    expect(findEvidenceRanges('1.23%', '1.23%', [1, 2, 3, 4])).toEqual([{ start: 0, end: 5 }])
    expect(findEvidenceRanges('0.1%.1.23% accuracy.', '1.23% accuracy.', [5])).toEqual([{ start: 5, end: 19 }])
  })
  it('tolerates PDF spacing around a decimal without selecting its fractional part', () => {
    expect(findEvidenceRanges('1 . 23 %', '1.23%')).toEqual([{ start: 0, end: 8 }])
    expect(findEvidenceRanges('1 . 23 %', '23%')).toEqual([])
  })
  it('prefers exact wording and tolerates line hyphens only if needed', () => {
    const text = 'Data-\nset +5% and Dataset +5%'
    expect(findEvidenceRanges(text, 'Dataset +5%')).toEqual([{ start: 18, end: 29 }])
    expect(findEvidenceRanges('Data-\nset +5%', 'Dataset +5%')).toEqual([{ start: 0, end: 13 }])
  })
  it('recognizes a PDF text-run boundary as a word boundary', () => {
    expect(findEvidenceRanges('First line of textSecond line', 'First line of text', [18])).toEqual([{ start: 0, end: 18 }])
  })
})
