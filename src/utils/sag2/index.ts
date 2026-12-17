import type { PdfBox } from '../../types/pdfAnalysis'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, PDF_TEXT_PROJECTION_VERSION,
  SAG2_INDEX_VERSION, type PdfAnalysis,
} from '../../types/pdfAnalysisCache'
import { hashCanonical } from '../ek5/contract'
import { extractHeadingCandidates } from '../ek5/tocCandidates'
import { mentionKeys } from '../pdfBlocks'
import type { ExtractedPdfDocument } from '../pdfDocument'
import type { PdfOutlineEntry } from '../pdfOutline'
import { projectPdfText, type PdfBlockSpan, type PdfTextProjection } from '../pdfTextProjection'
import { validEvidenceRegion } from '../sourceRef'
import { buildObjectGraph, type ObjectGraph } from './graph'
import {
  buildSectionCards, buildSectionHierarchy, type SectionCard, type SectionConfidence, type SectionNode,
} from './hierarchy'
import { buildDocumentLexicalIndex } from './lexicalIndex'
import { buildRetrievalUnits, type RetrievalUnit } from './units'

export interface Sag2Passage {
  id: string
  /** 0-based PDF page. Offsets are UTF-16 indices into the projected page string. */
  page: number
  start: number
  end: number
  heading?: string
  text: string
  blockIds?: string[]
  objectIds?: string[]
  box?: PdfBox
}

export interface Sag2HierarchyData {
  sections: SectionNode[]
  sectionCards: SectionCard[]
  overallConfidence: SectionConfidence
  units: RetrievalUnit[]
  objectGraph: ObjectGraph
}

export interface Sag2Index {
  version: typeof SAG2_INDEX_VERSION
  paperId: string
  /** SHA-256 of the managed PDF source bytes (`documents.source_hash`), or empty for synthetic test fixtures. */
  sourceHash: string
  extractionVersion: string
  structureVersion: string
  projectionVersion: string
  /** Consistency hash of the projected page strings (`pagesJson`). */
  sourceSha256: string
  passages: Sag2Passage[]
  spansByPage?: PdfBlockSpan[][]
  hierarchy?: Sag2HierarchyData
}

const MAX_PASSAGE_CHARS = 900
const OVERLAP_CHARS = 150
const MAX_HEADING_CHARS = 200
const SHA256_PATTERN = /^[a-f0-9]{64}$/

function collectOutlineHeadings(pages: string[], outline: PdfOutlineEntry[]) {
  const headings = new Map<number, Map<number, string>>()

  function addHeading(page: number, title: string) {
    const text = pages[page]
    if (!text || !title || title.length > MAX_HEADING_CHARS) return
    const start = text.indexOf(title)
    const offset = Math.max(0, start)
    const onPage = headings.get(page) ?? new Map<number, string>()
    if (start >= 0 || !onPage.has(offset)) onPage.set(offset, title)
    headings.set(page, onPage)
  }

  function visit(entries: PdfOutlineEntry[]) {
    for (const entry of entries) {
      if (entry.page !== null) addHeading(entry.page, entry.title.trim())
      visit(entry.children)
    }
  }

  visit(outline)
  return headings
}

function collectLegacyHeadings(doc: ExtractedPdfDocument) {
  const headings = collectOutlineHeadings(doc.pages, doc.outline)
  for (const candidate of extractHeadingCandidates(doc.layoutLines)) {
    const text = doc.pages[candidate.page]
    if (!text || !candidate.title || candidate.title.length > MAX_HEADING_CHARS) continue
    const start = text.indexOf(candidate.title)
    if (start < 0) continue
    const onPage = headings.get(candidate.page) ?? new Map<number, string>()
    onPage.set(start, candidate.title)
    headings.set(candidate.page, onPage)
  }
  return headings
}

function collectStructuredHeadings(pages: string[], outline: PdfOutlineEntry[], spansByPage: PdfBlockSpan[][]) {
  const headings = collectOutlineHeadings(pages, outline)
  for (const [page, spans] of spansByPage.entries()) {
    const text = pages[page]
    if (!text) continue
    const onPage = headings.get(page) ?? new Map<number, string>()
    for (const span of spans) {
      if (span.kind !== 'heading') continue
      const title = text.slice(span.start, span.end).replace(/\s+/g, ' ').trim()
      if (!title || title.length > MAX_HEADING_CHARS) continue
      onPage.set(span.start, title)
    }
    if (onPage.size) headings.set(page, onPage)
  }
  return headings
}

function passageEnd(text: string, start: number, spans?: PdfBlockSpan[]): { end: number; atHeading: boolean } {
  const limit = start + MAX_PASSAGE_CHARS
  if (limit >= text.length) return { end: text.length, atHeading: false }

  // Avoid crossing a new heading when there is strictly more than OVERLAP_CHARS before it.
  if (spans?.length) {
    const nextHeading = spans.find(span => span.kind === 'heading' && span.start > start + OVERLAP_CHARS && span.start < limit)
    if (nextHeading) {
      const before = text.slice(start, nextHeading.start).trimEnd().length
      if (before > OVERLAP_CHARS) return { end: start + before, atHeading: true }
    }
  }

  const boundaryStart = limit - OVERLAP_CHARS
  const window = text.slice(boundaryStart, limit)
  for (const pattern of [/\r?\n[^\S\r\n]*\r?\n/g, /[.!?](?=\s)|[。！？]/g, /\s+/g]) {
    const last = [...window.matchAll(pattern)].at(-1)
    if (last) return { end: boundaryStart + last.index! + last[0].length, atHeading: false }
  }
  // Avoid splitting a surrogate pair when the source offers no nearby boundary.
  return { end: /[\uDC00-\uDFFF]/.test(text[limit]) ? limit - 1 : limit, atHeading: false }
}

function buildPassages(
  pages: string[],
  headings: Map<number, Map<number, string>>,
  spansByPage?: PdfBlockSpan[][],
): Sag2Passage[] {
  const passages: Sag2Passage[] = []
  let heading: string | undefined
  for (const [page, text] of pages.entries()) {
    const onPage = [...(headings.get(page) ?? [])].sort(([a], [b]) => a - b)
    const pageSpans = spansByPage?.[page]
    let nextHeading = 0
    const pageEnd = text.trimEnd().length
    let start = 0
    while (start < pageEnd) {
      start += /^\s*/.exec(text.slice(start))![0].length
      if (start >= pageEnd) break
      const prevStart = start
      const { end: boundary, atHeading } = passageEnd(text, start, pageSpans)
      const excerpt = text.slice(start, boundary).trimEnd()
      const end = start + excerpt.length
      while (nextHeading < onPage.length && onPage[nextHeading][0] <= start) {
        heading = onPage[nextHeading++][1]
      }
      const overlapping = pageSpans?.filter(span => span.start < end && span.end > start)
      const blockIds = overlapping?.length ? overlapping.map(span => span.blockId) : undefined
      const objectIds = overlapping?.length
        ? [...new Set(overlapping.flatMap(span => span.objectId ? [span.objectId] : []))]
        : undefined
      const box = overlapping?.length === 1 ? overlapping[0].box : undefined
      passages.push({
        id: `p${page}-${start}`,
        page,
        start,
        end,
        ...(heading ? { heading } : {}),
        text: excerpt,
        ...(blockIds?.length ? { blockIds } : {}),
        ...(objectIds?.length ? { objectIds } : {}),
        ...(box ? { box } : {}),
      })
      if (boundary >= pageEnd) break
      if (atHeading) {
        start = Math.max(prevStart + 1, boundary)
      } else {
        let nextStart = boundary - OVERLAP_CHARS
        // Start near the overlap target at a word boundary when one is available.
        const nextWord = /^\S{0,30}\s+/.exec(text.slice(Math.max(0, nextStart - 1), nextStart + 30))
        if (nextWord) nextStart += nextWord[0].length - 1
        if (/[\uDC00-\uDFFF]/.test(text[nextStart])) nextStart++
        start = Math.max(prevStart + 1, nextStart)
      }
    }
    heading = onPage.at(-1)?.[1] ?? heading
  }
  return passages
}

function buildHierarchyPayload(
  analysis: PdfAnalysis,
  projection: PdfTextProjection,
): Sag2HierarchyData {
  const { sections, sectionByBlockId, overallConfidence } = buildSectionHierarchy(analysis)
  const units = buildRetrievalUnits({ analysis, projection, sectionByBlockId })
  const lexicalIndex = buildDocumentLexicalIndex(units)
  const sectionCards = buildSectionCards(sections, units, analysis, lexicalIndex)
  const objectGraph = buildObjectGraph(analysis, units)
  return { sections, sectionCards, overallConfidence, units, objectGraph }
}

export function buildSag2Document(analysis: PdfAnalysis): { index: Sag2Index; pages: string[] } {
  const projection = projectPdfText(analysis)
  if (!projection.pages.some(text => text.trim())) {
    throw new Error('论文没有可提取的文本，请使用带文本层的 PDF。')
  }
  const headings = collectStructuredHeadings(projection.pages, analysis.outline, projection.spansByPage)
  const passages = buildPassages(projection.pages, headings, projection.spansByPage)
  const hierarchy = buildHierarchyPayload(analysis, projection)
  return {
    index: {
      version: SAG2_INDEX_VERSION,
      paperId: analysis.documentId,
      sourceHash: analysis.sourceHash,
      extractionVersion: analysis.extractionVersion,
      structureVersion: analysis.structureVersion,
      projectionVersion: PDF_TEXT_PROJECTION_VERSION,
      sourceSha256: hashCanonical(projection.pages),
      passages,
      spansByPage: projection.spansByPage,
      hierarchy,
    },
    pages: projection.pages,
  }
}

export function buildSag2Index(analysis: PdfAnalysis, projection?: PdfTextProjection): Sag2Index
export function buildSag2Index(paperId: string, doc: ExtractedPdfDocument): Sag2Index
export function buildSag2Index(
  first: PdfAnalysis | string,
  second?: PdfTextProjection | ExtractedPdfDocument,
): Sag2Index {
  if (typeof first !== 'string') {
    const projection = (second as PdfTextProjection | undefined) ?? projectPdfText(first)
    if (!projection.pages.some(text => text.trim())) {
      throw new Error('论文没有可提取的文本，请使用带文本层的 PDF。')
    }
    const headings = collectStructuredHeadings(projection.pages, first.outline, projection.spansByPage)
    const passages = buildPassages(projection.pages, headings, projection.spansByPage)
    const hierarchy = buildHierarchyPayload(first, projection)
    return {
      version: SAG2_INDEX_VERSION,
      paperId: first.documentId,
      sourceHash: first.sourceHash,
      extractionVersion: first.extractionVersion,
      structureVersion: first.structureVersion,
      projectionVersion: PDF_TEXT_PROJECTION_VERSION,
      sourceSha256: hashCanonical(projection.pages),
      passages,
      spansByPage: projection.spansByPage,
      hierarchy,
    }
  }
  const doc = second as ExtractedPdfDocument
  if (!doc.pages.some(text => text.trim())) throw new Error('论文没有可提取的文本，请使用带文本层的 PDF。')
  const headings = collectLegacyHeadings(doc)
  const passages = buildPassages(doc.pages, headings)
  return {
    version: SAG2_INDEX_VERSION,
    paperId: first,
    sourceHash: '',
    extractionVersion: PDF_EXTRACTION_VERSION,
    structureVersion: PDF_STRUCTURE_VERSION,
    projectionVersion: PDF_TEXT_PROJECTION_VERSION,
    sourceSha256: hashCanonical(doc.pages),
    passages,
  }
}

function validSpansByPage(spansByPage: unknown, pages: string[]): spansByPage is PdfBlockSpan[][] {
  if (!Array.isArray(spansByPage) || spansByPage.length !== pages.length) return false
  for (let page = 0; page < pages.length; page++) {
    const spans = spansByPage[page]
    if (!Array.isArray(spans)) return false
    let prevEnd = 0
    for (const span of spans) {
      if (!span || typeof span !== 'object' || typeof span.blockId !== 'string' || !span.blockId
        || span.page !== page || !Number.isInteger(span.start) || !Number.isInteger(span.end)
        || span.start < prevEnd || span.end <= span.start || span.end > pages[page].length
        || !validEvidenceRegion(span.box)) return false
      prevEnd = span.end
    }
  }
  return true
}

export function isCurrentSag2Index(raw: string, expectedSourceHash?: string): boolean {
  try {
    const index = JSON.parse(raw) as Partial<Sag2Index> | null
    if (!index || index.version !== SAG2_INDEX_VERSION) return false
    if (index.extractionVersion !== PDF_EXTRACTION_VERSION
      || index.structureVersion !== PDF_STRUCTURE_VERSION
      || index.projectionVersion !== PDF_TEXT_PROJECTION_VERSION) return false
    if (expectedSourceHash !== undefined && index.sourceHash !== expectedSourceHash) return false
    return true
  } catch {
    return false
  }
}

export function parseSag2Index(
  raw: string,
  pages: string[],
  expected?: { documentId?: string; sourceHash?: string },
): Sag2Index | undefined {
  try {
    const index = JSON.parse(raw) as Sag2Index & { documentId?: unknown }
    if (!index || index.version !== SAG2_INDEX_VERSION
      || index.extractionVersion !== PDF_EXTRACTION_VERSION
      || index.structureVersion !== PDF_STRUCTURE_VERSION
      || index.projectionVersion !== PDF_TEXT_PROJECTION_VERSION
      || !Array.isArray(pages) || !pages.every(page => typeof page === 'string')
      || index.sourceSha256 !== hashCanonical(pages)
      || !Array.isArray(index.passages) || index.passages.length === 0) return undefined

    const paperId = index.paperId === undefined ? index.documentId : index.paperId
    if (typeof paperId !== 'string' || !paperId.trim()
      || (index.documentId !== undefined && index.documentId !== paperId)) return undefined
    if (expected?.documentId !== undefined && paperId !== expected.documentId) return undefined

    if (typeof index.sourceHash !== 'string'
      || (index.sourceHash !== '' && !SHA256_PATTERN.test(index.sourceHash))) return undefined
    if (expected?.sourceHash !== undefined && index.sourceHash !== expected.sourceHash) return undefined

function sameBox(a: PdfBox, b: PdfBox): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function validHierarchy(hierarchy: unknown, pages: string[], spansByPage?: PdfBlockSpan[][]): hierarchy is Sag2HierarchyData {
  if (!hierarchy || typeof hierarchy !== 'object' || !spansByPage) return false
  const h = hierarchy as Sag2HierarchyData
  if (!Array.isArray(h.sections) || !Array.isArray(h.sectionCards)
    || !Array.isArray(h.units) || !h.objectGraph || typeof h.objectGraph !== 'object'
    || !h.objectGraph.byObjectId || typeof h.objectGraph.byObjectId !== 'object' || Array.isArray(h.objectGraph.byObjectId)
    || !h.objectGraph.byLabelKey || typeof h.objectGraph.byLabelKey !== 'object' || Array.isArray(h.objectGraph.byLabelKey)) {
    return false
  }

  const sectionIds = new Set<string>()
  for (const s of h.sections) {
    if (!s || typeof s.id !== 'string' || !s.id || sectionIds.has(s.id)
      || !Number.isInteger(s.startPage) || s.startPage < 0 || s.startPage >= pages.length
      || !Number.isInteger(s.endPage) || s.endPage < s.startPage || s.endPage >= pages.length) return false
    sectionIds.add(s.id)
  }

  const canonicalSpans = new Map<string, PdfBlockSpan>()
  for (const pageSpans of spansByPage) {
    for (const sp of pageSpans) {
      const key = `${sp.page}:${sp.blockId}`
      if (canonicalSpans.has(key)) return false
      canonicalSpans.set(key, sp)
    }
  }

  const unitIds = new Set<string>()
  const unitCaptionObjects = new Map<string, Set<string>>()
  const unitContentObjects = new Map<string, Set<string>>()
  const unitMentionedObjects = new Map<string, Set<string>>()

  for (const u of h.units) {
    if (!u || typeof u.id !== 'string' || !u.id || unitIds.has(u.id)
      || typeof u.sectionId !== 'string' || (sectionIds.size > 0 && !sectionIds.has(u.sectionId))
      || !Number.isInteger(u.page) || u.page < 0 || u.page >= pages.length
      || !Array.isArray(u.spans) || u.spans.length === 0
      || typeof u.text !== 'string') return false
    if (u.box !== undefined && !validEvidenceRegion(u.box)) return false
    if (u.anchorBlockId !== u.spans[0].blockId) return false
    if (u.page !== u.spans[0].page || u.start !== u.spans[0].start || u.end !== u.spans[u.spans.length - 1].end) {
      return false
    }

    const parts: string[] = []
    const derivedObjectIds = new Set<string>()
    const captionObjs = new Set<string>()
    const contentObjs = new Set<string>()
    let prevEnd = -1

    for (const sp of u.spans) {
      if (!sp || typeof sp.blockId !== 'string' || !sp.blockId
        || sp.page !== u.page
        || !Number.isInteger(sp.start) || !Number.isInteger(sp.end)
        || sp.start < 0 || sp.end <= sp.start || sp.end > pages[sp.page].length
        || !validEvidenceRegion(sp.box)) return false
      const canonical = canonicalSpans.get(`${sp.page}:${sp.blockId}`)
      if (!canonical) return false
      if (sp.start < canonical.start || sp.end > canonical.end
        || sp.kind !== canonical.kind
        || sp.objectId !== canonical.objectId
        || !sameBox(sp.box, canonical.box)) return false
      if (sp.start < prevEnd) return false
      prevEnd = sp.end
      if (sp.objectId) {
        derivedObjectIds.add(sp.objectId)
        if (sp.kind === 'caption') captionObjs.add(sp.objectId)
        else contentObjs.add(sp.objectId)
      }
      parts.push(pages[sp.page].slice(sp.start, sp.end))
    }

    // Validate unit.box against canonical span box when single-span, or verify it encloses spans.
    if (u.spans.length === 1) {
      if (!u.box || !sameBox(u.box, u.spans[0].box)) return false
    } else if (u.box !== undefined) {
      const minX = Math.min(...u.spans.map(sp => sp.box.x))
      const minY = Math.min(...u.spans.map(sp => sp.box.y))
      const maxX = Math.max(...u.spans.map(sp => sp.box.x + sp.box.width))
      const maxY = Math.max(...u.spans.map(sp => sp.box.y + sp.box.height))
      const eps = 1e-6
      if (Math.abs(u.box.x - minX) > eps || Math.abs(u.box.y - minY) > eps
        || Math.abs((u.box.x + u.box.width) - maxX) > eps || Math.abs((u.box.y + u.box.height) - maxY) > eps) {
        return false
      }
    }

    const declaredObjects = new Set(u.objectIds ?? [])
    if (declaredObjects.size !== derivedObjectIds.size) return false
    for (const oid of derivedObjectIds) if (!declaredObjects.has(oid)) return false

    const reconstructed = parts.length === 1 ? parts[0] : parts.join('\n\n')
    if (u.text !== reconstructed) return false
    unitIds.add(u.id)
    unitCaptionObjects.set(u.id, captionObjs)
    unitContentObjects.set(u.id, contentObjs)
    unitMentionedObjects.set(u.id, new Set(u.mentionedObjectIds ?? []))
  }

  // Validate objectGraph dictionaries, ownership, and label mappings.
  const knownObjectIds = new Set<string>()
  for (const [oid, nb] of Object.entries(h.objectGraph.byObjectId)) {
    if (!nb || typeof nb !== 'object' || nb.objectId !== oid
      || !Array.isArray(nb.captionUnitIds) || !Array.isArray(nb.contentUnitIds) || !Array.isArray(nb.mentioningUnitIds)) {
      return false
    }
    knownObjectIds.add(oid)
    for (const uid of nb.captionUnitIds) {
      if (!unitIds.has(uid) || !unitCaptionObjects.get(uid)?.has(oid)) return false
    }
    for (const uid of nb.contentUnitIds) {
      if (!unitIds.has(uid) || !unitContentObjects.get(uid)?.has(oid)) return false
    }
    for (const uid of nb.mentioningUnitIds) {
      if (!unitIds.has(uid) || !unitMentionedObjects.get(uid)?.has(oid)) return false
    }
  }
  for (const [labelKey, mappedIds] of Object.entries(h.objectGraph.byLabelKey)) {
    if (!Array.isArray(mappedIds)) return false
    const expectedKind = labelKey.split(':')[0]
    for (const oid of mappedIds) {
      if (typeof oid !== 'string' || !knownObjectIds.has(oid)) return false
      const nb = h.objectGraph.byObjectId[oid]
      if (expectedKind && nb.kind !== expectedKind) return false
      if (nb.label) {
        const expectedKeys = mentionKeys((nb.kind === 'formula' ? 'Eq. ' : '') + nb.label)
        if (expectedKeys.length > 0 && !expectedKeys.includes(labelKey)) return false
      }
    }
  }
  return true
}

    if (index.spansByPage !== undefined && !validSpansByPage(index.spansByPage, pages)) return undefined
    if (index.hierarchy !== undefined && !validHierarchy(index.hierarchy, pages, index.spansByPage)) return undefined

    const ids = new Set<string>()
    for (const passage of index.passages) {
      if (!passage || typeof passage.id !== 'string' || !passage.id.trim() || ids.has(passage.id)
        || !Number.isInteger(passage.page) || passage.page < 0 || passage.page >= pages.length
        || !Number.isInteger(passage.start) || !Number.isInteger(passage.end)
        || passage.start < 0 || passage.end <= passage.start || passage.end > pages[passage.page].length
        || typeof passage.text !== 'string' || !passage.text.trim() || passage.text.length > MAX_PASSAGE_CHARS
        || passage.text !== pages[passage.page].slice(passage.start, passage.end)
        || (passage.heading !== undefined
          && (typeof passage.heading !== 'string' || passage.heading.length > MAX_HEADING_CHARS))
        || (passage.box !== undefined && !validEvidenceRegion(passage.box))
        || (passage.blockIds !== undefined
          && (!Array.isArray(passage.blockIds) || !passage.blockIds.every(id => typeof id === 'string' && id.length > 0)))
        || (passage.objectIds !== undefined
          && (!Array.isArray(passage.objectIds) || !passage.objectIds.every(id => typeof id === 'string' && id.length > 0)))) {
        return undefined
      }
      ids.add(passage.id)
    }
    return {
      version: index.version,
      paperId,
      sourceHash: index.sourceHash,
      extractionVersion: index.extractionVersion,
      structureVersion: index.structureVersion,
      projectionVersion: index.projectionVersion,
      sourceSha256: index.sourceSha256,
      passages: index.passages,
      ...(index.spansByPage ? { spansByPage: index.spansByPage } : {}),
      ...(index.hierarchy ? { hierarchy: index.hierarchy } : {}),
    }
  } catch {
    return undefined
  }
}
