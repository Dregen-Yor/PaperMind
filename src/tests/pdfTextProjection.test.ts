import { describe, expect, it } from 'vitest'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, SAG2_INDEX_VERSION, type PdfAnalysis,
} from '../types/pdfAnalysisCache'
import { projectPdfText } from '../utils/pdfTextProjection'
import { buildSag2Document, isCurrentSag2Index, parseSag2Index } from '../utils/sag2/index'
import { buildSentenceCitationPool, materializeSentenceCitations } from '../utils/sag2/citations'
import { retrieveSag2 } from '../utils/sag2/retrieve'
import { parseEvidenceHref } from '../utils/sourceRef'

function makeAnalysis(): PdfAnalysis {
  return {
    documentId: 'paper-2col',
    sourceHash: 'a'.repeat(64),
    extractionVersion: PDF_EXTRACTION_VERSION,
    structureVersion: PDF_STRUCTURE_VERSION,
    pageCount: 3,
    outline: [{ id: '0', title: '1 Introduction', page: 0, children: [] }],
    structure: {
      blocks: [
        { id: 'B1', page: 0, box: { x: 0.08, y: 0.02, width: 0.84, height: 0.02 }, kind: 'header', text: 'RUNNING HEADER 2026', memberIds: ['p1-t0'] },
        { id: 'B2', page: 0, box: { x: 0.08, y: 0.08, width: 0.84, height: 0.04 }, kind: 'heading', text: '1 Introduction', memberIds: ['p1-t1'] },
        { id: 'B3', page: 0, box: { x: 0.08, y: 0.15, width: 0.38, height: 0.2 }, kind: 'paragraph', text: 'Left column explains laser feedback.', memberIds: ['p1-t2'] },
        { id: 'B4', page: 0, box: { x: 0.54, y: 0.15, width: 0.38, height: 0.2 }, kind: 'paragraph', text: 'Right column reports 99.1% stability.', memberIds: ['p1-t3'] },
        { id: 'B5', page: 0, box: { x: 0.45, y: 0.95, width: 0.1, height: 0.02 }, kind: 'footer', text: '1', memberIds: ['p1-t4'] },
        // Page 1 is intentionally empty (blank/image-only page)
        { id: 'B6', page: 2, box: { x: 0.1, y: 0.5, width: 0.8, height: 0.05 }, kind: 'caption', text: 'Figure 1: Optical cavity layout.', memberIds: ['p3-t0'], objectId: 'F1' },
      ],
      objects: [
        {
          id: 'F1', kind: 'figure', page: 2, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.35 },
          label: 'Figure 1', caption: 'Figure 1: Optical cavity layout.', captionBlockId: 'B6',
          memberIds: ['p3-i0'], availability: 'inline', reasons: [],
        },
      ],
      links: [{ from: 'B6', to: 'F1', kind: 'caption' }],
      warnings: [],
    },
  }
}

describe('pdfTextProjection and SAG2 v2', () => {
  it('excludes running headers/footers, preserves reading order and empty pages, and emits exact UTF-16 spans', () => {
    const analysis = makeAnalysis()
    const projection = projectPdfText(analysis)

    expect(projection.pages).toHaveLength(3)
    expect(projection.pages[0]).not.toContain('RUNNING HEADER')
    expect(projection.pages[0].indexOf('Left column')).toBeLessThan(projection.pages[0].indexOf('Right column'))
    expect(projection.pages[1]).toBe('')
    expect(projection.pages[2]).toBe('Figure 1: Optical cavity layout.')

    for (const [page, spans] of projection.spansByPage.entries()) {
      for (const span of spans) {
        const block = analysis.structure.blocks.find(b => b.id === span.blockId)!
        expect(projection.pages[page].slice(span.start, span.end)).toBe(block.text)
      }
    }
  })

  it('builds validated sag2-v2 indexes with block/object metadata and rejects sag2-v1', () => {
    const analysis = makeAnalysis()
    const { index, pages } = buildSag2Document(analysis)

    expect(index.version).toBe(SAG2_INDEX_VERSION)
    expect(index.sourceHash).toBe(analysis.sourceHash)
    expect(index.passages.some(p => p.objectIds?.includes('F1'))).toBe(true)
    expect(parseSag2Index(JSON.stringify(index), pages, { documentId: analysis.documentId, sourceHash: analysis.sourceHash })).toEqual(index)
    expect(isCurrentSag2Index(JSON.stringify(index), analysis.sourceHash)).toBe(true)

    const v1 = JSON.stringify({ ...index, version: 'sag2-v1' })
    expect(isCurrentSag2Index(v1)).toBe(false)
    expect(parseSag2Index(v1, pages)).toBeUndefined()
  })

  it('propagates per-sentence normalized regions from block spans into materialized citations', async () => {
    const analysis = makeAnalysis()
    const { index } = buildSag2Document(analysis)
    const retrieval = await retrieveSag2(index, 'stability', async () =>
      JSON.stringify({ selectedIds: index.hierarchy!.units.map(u => u.id), sufficient: true, bridgeTerms: [] }))
    const pool = buildSentenceCitationPool([{ documentId: analysis.documentId }], [retrieval])
    const rightColEntry = [...pool.citations.values()].find(c => c.quote.includes('99.1%'))
    expect(rightColEntry?.region).toEqual({ x: 0.54, y: 0.15, width: 0.38, height: 0.2 })

    const rendered = materializeSentenceCitations(`The stability is high [${rightColEntry!.id}].`, pool.citations)
    const hrefMatch = /\((paper-source:[^)]+)\)/.exec(rendered)
    expect(hrefMatch).not.toBeNull()
    expect(parseEvidenceHref(hrefMatch![1])?.region).toEqual({ x: 0.54, y: 0.15, width: 0.38, height: 0.2 })
  })

  it.each([149, 150, 151])('always advances past a heading after %d CJK characters without looping', count => {
    const analysis: PdfAnalysis = {
      documentId: 'paper-heading-loop',
      sourceHash: 'a'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 }, kind: 'paragraph', text: '测'.repeat(count), memberIds: ['p1-t0'] },
          { id: 'B2', page: 0, box: { x: 0.1, y: 0.22, width: 0.8, height: 0.04 }, kind: 'heading', text: '2 Method', memberIds: ['p1-t1'] },
          { id: 'B3', page: 0, box: { x: 0.1, y: 0.3, width: 0.8, height: 0.6 }, kind: 'paragraph', text: '正文内容。'.repeat(240), memberIds: ['p1-t2'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index, pages } = buildSag2Document(analysis)
    expect(index.passages.length).toBeGreaterThan(1)
    expect(new Set(index.passages.map(p => p.id)).size).toBe(index.passages.length)
    expect(parseSag2Index(JSON.stringify(index), pages, { documentId: analysis.documentId, sourceHash: analysis.sourceHash })).toEqual(index)
  })

  it('preserves normalized block region for wrapped multi-line sentences', async () => {
    const wrappedBox = { x: 0.54, y: 0.2, width: 0.38, height: 0.25 }
    const analysis: PdfAnalysis = {
      documentId: 'paper-wrapped',
      sourceHash: 'a'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION,
      structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 1,
      outline: [],
      structure: {
        blocks: [
          { id: 'B1', page: 0, box: { x: 0.08, y: 0.2, width: 0.38, height: 0.2 }, kind: 'paragraph', text: 'Introductory sentence.', memberIds: ['p1-t0'] },
          { id: 'B2', page: 0, box: wrappedBox, kind: 'paragraph', text: 'The proposed method improves\naccuracy significantly.', memberIds: ['p1-t1'] },
        ],
        objects: [],
        links: [],
        warnings: [],
      },
    }
    const { index } = buildSag2Document(analysis)
    const retrieval = await retrieveSag2(index, 'accuracy', async () =>
      JSON.stringify({ selectedIds: index.hierarchy!.units.map(u => u.id), sufficient: true, bridgeTerms: [] }))
    const pool = buildSentenceCitationPool([{ documentId: analysis.documentId }], [retrieval])
    const wrappedEntry = [...pool.citations.values()].find(c => c.quote === 'The proposed method improves accuracy significantly.')
    expect(wrappedEntry?.region).toEqual(wrappedBox)
  })
})
