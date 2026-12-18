import { describe, expect, it } from 'vitest'
import type { PdfLayoutPage, PdfTextElement } from '../types/pdfAnalysis'
import { classifyBoxColumn, extractTextFragments, inferDocumentLayouts } from '../utils/pdfLayoutModel'

function textRun(id: string, x: number, y: number, width: number, text: string, height = 0.012): PdfTextElement {
  return {
    kind: 'text',
    id,
    box: { x, y, width, height },
    text,
    fontSize: height * 1000,
  }
}

function makePage(page: number, runs: PdfTextElement[]): { page: PdfLayoutPage; fragments: ReturnType<typeof extractTextFragments> } {
  const layoutPage: PdfLayoutPage = {
    page,
    width: 792,
    height: 1000,
    rotation: 0,
    elements: runs,
    warnings: [],
  }
  return {
    page: layoutPage,
    fragments: extractTextFragments(runs, layoutPage),
  }
}

describe('pdfLayoutModel gutter detection and document layout priors', () => {
  it('rejects numeric benchmark tables on single-column pages from creating false two-column gutters', () => {
    const benchmarkRows: PdfTextElement[] = Array.from({ length: 14 }, (_, i) => {
      const y = 0.14 + i * 0.022
      return [
        textRun(`m${i}`, 0.12, y, 0.14, `Bench_${i}`),
        textRun(`v1_${i}`, 0.32, y, 0.05, `${80 + i}.2`),
        textRun(`v2_${i}`, 0.42, y, 0.05, `${75 + i}.4`),
        textRun(`v3_${i}`, 0.56, y, 0.05, `${82 + i}.1`),
        textRun(`v4_${i}`, 0.68, y, 0.05, `${79 + i}.8`),
        textRun(`v5_${i}`, 0.79, y, 0.05, `${88 + i}.0`),
      ]
    }).flat()

    const [model] = inferDocumentLayouts([makePage(0, benchmarkRows)])
    expect(model.gutter).toBeNull()
  })

  it('applies single-column document prior to drop isolated weak gutters while preserving real two-column layouts', () => {
    const singleColPage = (p: number) => makePage(p, Array.from({ length: 12 }, (_, i) =>
      textRun(`p${p}_${i}`, 0.12, 0.12 + i * 0.02, 0.76, `Single column prose line ${i} spanning comfortably across the entire page width.`),
    ))
    // One page with a sparse 7-row two-side layout (< 12 syncSplitBands) inside an overwhelmingly single-column doc
    const weakSplitPage = makePage(6, Array.from({ length: 7 }, (_, i) => [
      textRun(`wl${i}`, 0.12, 0.15 + i * 0.022, 0.34, `Left diagram description item ${i} text`),
      textRun(`wr${i}`, 0.54, 0.15 + i * 0.022, 0.34, `Right diagram explanation item ${i} text`),
    ]).flat())

    const singleDocModels = inferDocumentLayouts([
      singleColPage(0),
      singleColPage(1),
      singleColPage(2),
      singleColPage(3),
      singleColPage(4),
      singleColPage(5),
      weakSplitPage,
    ])
    expect(singleDocModels.every(m => m.gutter === null)).toBe(true)

    // Genuine two-column document with a full-width bottom footnote clamping gutter.maxY
    const twoColPage = makePage(0, [
      ...Array.from({ length: 14 }, (_, i) => [
        textRun(`tl${i}`, 0.085, 0.10 + i * 0.02, 0.39, `Left column prose sentence ${i} with normal academic words.`),
        textRun(`tr${i}`, 0.515, 0.10 + i * 0.02, 0.39, `Right column prose sentence ${i} continuing the paper text.`),
      ]).flat(),
      textRun('fn', 0.085, 0.88, 0.82, '1) Full-width bottom footnote explaining notation across both columns.'),
    ])
    const [twoColModel] = inferDocumentLayouts([twoColPage])
    expect(twoColModel.gutter).not.toBeNull()
    expect(twoColModel.gutter!.maxY).toBeLessThan(0.88)
    expect(classifyBoxColumn({ x: 0.085, y: 0.88, width: 0.82, height: 0.012 }, twoColModel.gutter)).toBe('full')
    expect(classifyBoxColumn({ x: 0.085, y: 0.20, width: 0.39, height: 0.012 }, twoColModel.gutter)).toBe('left')
    expect(classifyBoxColumn({ x: 0.515, y: 0.20, width: 0.39, height: 0.012 }, twoColModel.gutter)).toBe('right')
  })

  it('detects dense two-column CJK layouts, narrow gutters, alternating short rows, and keeps same-column scripts across gutter edges', () => {
    // P1-1: 9 aligned pairs of 19-character Chinese lines across a 4% gutter
    const cjkTwoCol = makePage(0, Array.from({ length: 9 }, (_, i) => [
      textRun(`cl${i}`, 0.08, 0.12 + i * 0.022, 0.38, `中文学术论文左栏正文第${i}行包含十九个汉字内容`),
      textRun(`cr${i}`, 0.50, 0.12 + i * 0.022, 0.38, `中文学术论文右栏正文第${i}行同样包含十九汉字`),
    ]).flat())
    const [cjkModel] = inferDocumentLayouts([cjkTwoCol])
    expect(cjkModel.gutter).not.toBeNull()
    expect(cjkModel.gutter!.center).toBeGreaterThan(0.45)
    expect(cjkModel.gutter!.center).toBeLessThan(0.51)

    // P1-1 & P1-2: Synchronized AND staggered narrow columns must be translation-invariant across shifts
    for (const shift of [-0.005, -0.0025, 0, 0.0012, 0.0025, 0.0037, 0.005, 0.0075]) {
      const narrowGutterPage = makePage(0, Array.from({ length: 8 }, (_, i) => [
        textRun(`nl${i}`, 0.08 + shift, 0.12 + i * 0.02, 0.415, `Left column narrow gutter prose line ${i} with text.`),
        textRun(`nr${i}`, 0.505 + shift, 0.12 + i * 0.02, 0.415, `Right column narrow gutter prose line ${i} with text.`),
      ]).flat())
      expect(inferDocumentLayouts([narrowGutterPage])[0].gutter).not.toBeNull()

      const staggeredNarrowPage = makePage(0, Array.from({ length: 8 }, (_, i) => [
        textRun(`sl${i}`, 0.08 + shift, 0.12 + i * 0.02, 0.415, `Left staggered narrow gutter line ${i} with text.`),
        textRun(`sr${i}`, 0.505 + shift, 0.127 + i * 0.02, 0.415, `Right staggered narrow gutter line ${i} with text.`),
      ]).flat())
      expect(inferDocumentLayouts([staggeredNarrowPage])[0].gutter).not.toBeNull()
    }

    // P1-1 regression: single-column word-by-word PDFs with ordinary 0.008 word gaps must NOT create a false gutter at any shift
    for (const shift of [-0.005, 0, 0.0012, 0.0025, 0.0037, 0.0063]) {
      const fragmentedSingleCol = makePage(0, Array.from({ length: 24 }, (_, row) => {
        const y = 0.10 + row * 0.022
        const count = row % 2 === 0 ? 12 : 13
        const wordW = 0.052
        const gap = 0.008
        const startX = 0.10 + shift + (row % 3) * 0.004
        return Array.from({ length: count }, (_, w) =>
          textRun(`w${row}_${w}`, startX + w * (wordW + gap), y, wordW, `word${w}`),
        )
      }).flat())
      expect(inferDocumentLayouts([fragmentedSingleCol])[0].gutter).toBeNull()
    }

    // P2-5: alternating short headings/closing lines at bottom of columns still extend gutter.maxY
    const mixedBottom = makePage(0, [
      ...Array.from({ length: 6 }, (_, i) => [
        textRun(`ml${i}`, 0.08, 0.12 + i * 0.02, 0.38, `Left column prose line ${i} discussing experiments.`),
        textRun(`mr${i}`, 0.52, 0.12 + i * 0.02, 0.38, `Right column prose line ${i} presenting baselines.`),
      ]).flat(),
      // Mixed rows: full prose on one side, short heading or closing line on the other
      textRun('ml6', 0.08, 0.26, 0.38, 'Left column continues with substantial prose details.'),
      textRun('mr6', 0.52, 0.26, 0.10, 'short end.'),
      textRun('ml7', 0.08, 0.28, 0.12, '3.2 Results'),
      textRun('mr7', 0.52, 0.28, 0.38, 'Right column continues with substantial prose details.'),
    ])
    const [mixedModel] = inferDocumentLayouts([mixedBottom])
    expect(mixedModel.gutter).not.toBeNull()
    expect(mixedModel.gutter!.maxY).toBeGreaterThan(0.29)
  })
})
