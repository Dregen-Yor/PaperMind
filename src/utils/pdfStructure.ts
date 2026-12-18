import type { ParsedPdfDocument } from '../types/documentAnalysis'
import type {
  PdfBox, PdfContentBlock, PdfGraphicElement, PdfLayoutPage, PdfObject, PdfTextElement, StructuredDocument,
} from '../types/pdfAnalysis'
import { classifyLines, detectRepeatedMargins, marginKey, mentionKeys } from './pdfBlocks'
import { pageCandidates } from './pdfFigures'
import { extractTextFragments, inferDocumentLayouts, type TextFragment } from './pdfLayoutModel'
import { buildStructuralLines, reconstructProseVisualLines, type VisualLine } from './pdfLines'
import {
  assignLogicalParagraphIds, estimateDocumentParagraphStats, reconstructPageBlocks,
  type ParagraphBlockLayoutMeta,
} from './pdfParagraphs'
import { serializeTableRows } from './pdfTables'
import { estimateDocumentTypography } from './pdfTypography'
import { validEvidenceRegion } from './sourceRef'

interface InspectedPage {
  pageLayout: PdfLayoutPage
  page: number
  warnings: string[]
  graphics: PdfGraphicElement[]
  fragments: TextFragment[]
  headingIds: Set<string>
}

function inspect(pageLayout: PdfLayoutPage): InspectedPage {
  const warnings = [...pageLayout.warnings]
  const graphics: PdfGraphicElement[] = []
  const runs: PdfTextElement[] = []
  const headings = new Set(pageLayout.structure?.filter(item => /^H[1-6]?$/.test(item.role)).flatMap(item => item.contentIds))
  const headingIds = new Set<string>()
  for (const element of pageLayout.elements) {
    if (!validEvidenceRegion(element.box)) {
      if (!warnings.includes('invalid-geometry')) warnings.push('invalid-geometry')
      continue
    }
    if (element.kind === 'text') {
      runs.push(element)
      if (element.markedContentId && headings.has(element.markedContentId)) headingIds.add(element.id)
    } else graphics.push(element)
  }
  const fragments = extractTextFragments(runs, pageLayout)
  return { pageLayout, page: pageLayout.page, warnings, graphics, fragments, headingIds }
}

function linkMentions(document: StructuredDocument) {
  const byLabel = new Map<string, string | null>()
  for (const object of document.objects) {
    if (!object.label) continue
    const [key] = mentionKeys((object.kind === 'formula' ? 'Eq. ' : '') + object.label)
    if (key) byLabel.set(key, byLabel.has(key) ? null : object.id)
  }
  for (const block of document.blocks) {
    if (block.kind !== 'paragraph') continue
    for (const key of new Set(mentionKeys(block.text))) {
      const id = byLabel.get(key)
      if (id) document.links.push({ from: block.id, to: id, kind: 'mentions' })
    }
  }
}

/** Geometry and text only. Never mutate the extraction, page order or source IDs. */
export function analyzePdfDocument(document: ParsedPdfDocument): StructuredDocument {
  const result: StructuredDocument = { blocks: [], objects: [], links: [], warnings: [] }
  const counts = { figure: 0, table: 0, formula: 0 }
  const prefix = { figure: 'F', table: 'T', formula: 'E' }

  // Stage A: Inspect geometry, isolate rotated sidebar artifacts, and infer document layout (columns/gutters).
  const inspected = document.pages.map(inspect)
  const layouts = inferDocumentLayouts(inspected.map(item => ({ page: item.pageLayout, fragments: item.fragments })))

  // Stage B: Pass 1 conservative structural lines (table cells & formula tags preserved).
  const structuralPages = inspected.map((item, idx) => {
    const layout = layouts[idx]
    const { lines, sidebarArtifacts } = buildStructuralLines(item.fragments, layout)
    const sizes = lines.map(line => line.box.height).sort((a, b) => a - b)
    const typical = Math.max(0.006, Math.min(0.024, sizes[Math.floor(sizes.length / 2)] ?? layout.refHeight))
    return { ...item, layout, lines, sidebarArtifacts, typical }
  })

  const frequency = new Map<string, number>()
  for (const { lines } of structuralPages) {
    for (const key of new Set(lines.map(marginKey))) {
      if (key) frequency.set(key, (frequency.get(key) ?? 0) + 1)
    }
  }
  const repeated = new Set([...frequency].filter(([, n]) => n >= 3 && n >= structuralPages.length / 2).map(([key]) => key))
  const confirmedMargins = detectRepeatedMargins(structuralPages)
  const typography = estimateDocumentTypography(structuralPages.map(({ lines }) => ({ lines, repeated, confirmedMargins })))

  // Stage C: Resolve objects (figures, tables, formulas), headings, captions, margins,
  // then run Pass 2 prose visual line reconstruction on unclaimed text fragments.
  const preparedPages: Array<{
    page: number
    warnings: string[]
    layout: (typeof layouts)[number]
    bodyHeight: number
    proseLines: VisualLine[]
    nonProseBlocks: PdfContentBlock[]
    captions: Map<string, PdfObject>
  }> = []

  for (const [pageIdx, item] of structuralPages.entries()) {
    const { page, warnings, lines: raw, sidebarArtifacts, typical, graphics, headingIds, layout, fragments } = item
    const bodyHeight = typography.pageBodyHeights[pageIdx] ?? typical
    const lines = classifyLines(raw, repeated, typical, headingIds, bodyHeight, layout.gutter, confirmedMargins)
    const candidates = pageCandidates(lines, graphics, typical, warnings, layout.gutter)

    const nonProseBlocks: PdfContentBlock[] = []
    const captions = new Map<string, PdfObject>()
    const claimedRunIds = new Set<string>()
    const claimedObjectBoxes: PdfBox[] = []

    // Lock sidebar vertical artifacts (e.g. arXiv stamps) as margin headers outside prose flow.
    for (const artifact of sidebarArtifacts) {
      claimedRunIds.add(artifact.run.id)
      nonProseBlocks.push({
        id: '',
        page,
        box: artifact.run.box,
        kind: 'header',
        text: artifact.run.text.trim(),
        memberIds: [artifact.run.id],
      })
    }

    // Lock all detected visual objects (figures, tables, display formulas) with exclusive text-run ownership.
    for (const candidate of candidates) {
      const { kind, box, reasons, label, caption } = candidate
      const id = prefix[kind] + ++counts[kind]
      const exclusiveLines = candidate.lines.filter(line => !line.memberIds.some(runId => claimedRunIds.has(runId)))
      const hadRunConflict = exclusiveLines.length < candidate.lines.length
      const finalReasons = hadRunConflict && !reasons.includes('ambiguous-boundary')
        ? [...reasons, 'ambiguous-boundary']
        : reasons
      const memberIds = [...candidate.graphics.map(g => g.id), ...exclusiveLines.flatMap(line => line.memberIds)]
      const object: PdfObject = {
        id,
        page,
        kind,
        box,
        reasons: finalReasons,
        memberIds,
        availability: finalReasons.length ? 'location-only' : 'inline',
        ...(label ? { label } : {}),
        ...(caption ? { caption: caption.text } : {}),
      }
      result.objects.push(object)
      if (caption) captions.set(caption.memberIds[0], object)
      for (const line of exclusiveLines) {
        for (const runId of line.memberIds) claimedRunIds.add(runId)
      }
      const emptyTable = kind === 'table' && exclusiveLines.length === 0
      if (memberIds.length && !emptyTable) {
        claimedObjectBoxes.push(box)
        nonProseBlocks.push({
          id: '',
          page,
          box,
          kind,
          memberIds,
          objectId: id,
          text: kind === 'table'
            ? serializeTableRows(exclusiveLines, typical)
            : exclusiveLines.map(line => line.text).join('\n'),
        })
      }
    }

    // Lock non-prose structural lines (headings, captions, headers, footers, standalone formulas).
    for (const line of lines) {
      if (line.memberIds.some(id => claimedRunIds.has(id))) continue
      if (line.kind === 'paragraph') continue
      for (const runId of line.memberIds) claimedRunIds.add(runId)
      nonProseBlocks.push({
        id: '',
        page,
        box: line.box,
        kind: line.kind,
        memberIds: [...line.memberIds],
        text: line.text,
      })
    }

    // Pass 2: Reconstruct clean prose visual lines from strictly unclaimed fragments
    // so inline math, superscripts, subscripts, and isolated punctuation reattach cleanly.
    const unclaimedFragments = fragments.filter(f => !claimedRunIds.has(f.run.id))
    const proseLines = reconstructProseVisualLines(unclaimedFragments, layout, bodyHeight, claimedObjectBoxes)

    preparedPages.push({ page, warnings, layout, bodyHeight, proseLines, nonProseBlocks, captions })
  }

  // Stage D: Learn document-level prose paragraph stats (leading, \parskip peak, first-line indent)
  // and reconstruct adaptive natural paragraphs per page & column.
  const docParagraphStats = estimateDocumentParagraphStats(
    preparedPages.map(p => ({ proseLines: p.proseLines, layout: p.layout, bodyHeight: p.bodyHeight })),
  )

  const blockMeta = new WeakMap<PdfContentBlock, ParagraphBlockLayoutMeta>()
  for (const { page, warnings, layout, bodyHeight, proseLines, nonProseBlocks, captions } of preparedPages) {
    const blocks = reconstructPageBlocks(page, proseLines, nonProseBlocks, layout, bodyHeight, docParagraphStats, blockMeta)
    for (const block of blocks) {
      block.id = 'B' + (result.blocks.length + 1)
      result.blocks.push(block)
      const object = captions.get(block.memberIds[0])
      if (object) {
        object.captionBlockId = block.id
        block.objectId = object.id
        result.links.push({ from: block.id, to: object.id, kind: 'caption' })
      } else if (block.objectId) {
        result.links.push({ from: block.id, to: block.objectId, kind: 'contains' })
      }
    }
    for (const warning of warnings) result.warnings.push(`p${page + 1}: ${warning}`)
  }

  // Stage E: Assign logical cross-column / cross-page natural paragraph IDs and object mentions.
  assignLogicalParagraphIds(result.blocks, layouts, docParagraphStats, blockMeta)
  linkMentions(result)
  return result
}
