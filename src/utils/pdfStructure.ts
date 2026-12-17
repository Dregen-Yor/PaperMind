import type { ParsedPdfDocument } from '../types/documentAnalysis'
import type {
  PdfContentBlock, PdfGraphicElement, PdfLayoutPage, PdfObject, StructuredDocument,
} from '../types/pdfAnalysis'
import { buildLines, classifyLines, marginKey, mentionKeys, paragraphs } from './pdfBlocks'
import { pageCandidates } from './pdfFigures'
import { serializeTableRows } from './pdfTables'
import { estimateDocumentTypography } from './pdfTypography'
import { validEvidenceRegion } from './sourceRef'

function inspect(page: PdfLayoutPage) {
  const warnings = [...page.warnings]
  const graphics: PdfGraphicElement[] = []
  const runs = []
  const headings = new Set(page.structure?.filter(item => /^H[1-6]?$/.test(item.role)).flatMap(item => item.contentIds))
  const headingIds = new Set<string>()
  for (const element of page.elements) {
    if (!validEvidenceRegion(element.box)) {
      if (!warnings.includes('invalid-geometry')) warnings.push('invalid-geometry')
      continue
    }
    if (element.kind === 'text') {
      runs.push(element)
      if (element.markedContentId && headings.has(element.markedContentId)) headingIds.add(element.id)
    } else graphics.push(element)
  }
  const lines = buildLines(runs)
  const sizes = lines.map(line => line.box.height).sort((a, b) => a - b)
  const typical = Math.max(0.006, Math.min(0.024, sizes[Math.floor(sizes.length / 2)] ?? 0.012))
  return { page: page.page, warnings, graphics, lines, typical, headingIds }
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
  const pages = document.pages.map(inspect)
  const frequency = new Map<string, number>()
  for (const { lines } of pages) {
    for (const key of new Set(lines.map(marginKey))) {
      if (key) frequency.set(key, (frequency.get(key) ?? 0) + 1)
    }
  }
  const repeated = new Set([...frequency].filter(([, n]) => n >= 3 && n >= pages.length / 2).map(([key]) => key))
  const typography = estimateDocumentTypography(pages.map(({ lines }) => ({ lines, repeated })))

  for (const [pageIdx, { page, warnings, lines: raw, typical, graphics, headingIds }] of pages.entries()) {
    const bodyHeight = typography.pageBodyHeights[pageIdx] ?? typical
    const lines = classifyLines(raw, repeated, typical, headingIds, bodyHeight)
    const candidates = pageCandidates(lines, graphics, typical, warnings)
    const content: PdfContentBlock[] = []
    const captions = new Map<string, PdfObject>()
    const inside = new Set(candidates.flatMap(object => object.lines))
    for (const candidate of candidates) {
      const { kind, box, reasons, label, caption } = candidate
      const id = prefix[kind] + ++counts[kind]
      const memberIds = [...candidate.graphics.map(g => g.id), ...candidate.lines.flatMap(line => line.memberIds)]
      const object: PdfObject = { id, page, kind, box, reasons, memberIds,
        availability: reasons.length ? 'location-only' : 'inline',
        ...(label ? { label } : {}), ...(caption ? { caption: caption.text } : {}),
      }
      result.objects.push(object)
      if (caption) captions.set(caption.memberIds[0], object)
      if (memberIds.length) content.push({ id: '', page, box, kind, memberIds,
        objectId: id,
        text: kind === 'table'
          ? serializeTableRows(candidate.lines, typical)
          : candidate.lines.map(line => line.text).join('\n'),
      })
    }
    for (const line of lines) {
      if (inside.has(line)) continue
      const { box, kind, memberIds, text } = line
      content.push({ id: '', page, box, kind, memberIds: [...memberIds], text })
    }
    for (const block of paragraphs(content)) {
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
  linkMentions(result)
  return result
}
