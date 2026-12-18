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
  buildSectionCards, buildSectionHierarchy, clampHeadingTitle, extractSectionNumber, formatHeadingPath,
  MAX_CANONICAL_HEADING_CHARS, MAX_HEADING_DEPTH, titlesMatch,
  type SectionCard, type SectionConfidence, type SectionNode,
} from './hierarchy'
import { sag2Tokenize } from './lexical'
import { buildDocumentLexicalIndex } from './lexicalIndex'
import {
  buildRetrievalUnits, joinBlockContributions, normalizeObjectLabel,
  MAX_CANONICAL_LABEL_CHARS, MAX_SAFE_UNIT_CHARS,
  type BlockContributionInput, type RetrievalUnit, type RetrievalUnitKind,
} from './units'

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
  const {
    sections, sectionByBlockId, sectionHeadingById, confirmedHeadingBlockIds, overallConfidence,
  } = buildSectionHierarchy(analysis)
  const units = buildRetrievalUnits({
    analysis,
    projection,
    sectionByBlockId,
    sectionHeadingById,
    confirmedHeadingBlockIds,
  })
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
  const seenBlockIds = new Set<string>()
  for (let page = 0; page < pages.length; page++) {
    const spans = spansByPage[page]
    if (!Array.isArray(spans)) return false
    const pageText = pages[page]
    if (pageText.trim().length > 0 && spans.length === 0) return false
    let prevEnd = 0
    for (const span of spans) {
      if (!span || typeof span !== 'object' || typeof span.blockId !== 'string' || !span.blockId
        || seenBlockIds.has(span.blockId)
        || span.page !== page || !Number.isInteger(span.start) || !Number.isInteger(span.end)
        || span.start < prevEnd || span.end <= span.start || span.end > pageText.length
        || !validEvidenceRegion(span.box)) return false
      // Gaps between physical spans may contain ONLY projection separator whitespace (blocks silent span removal).
      if (pageText.slice(prevEnd, span.start).trim().length > 0) return false
      seenBlockIds.add(span.blockId)
      prevEnd = span.end
    }
    if (pageText.slice(prevEnd).trim().length > 0) return false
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
    if (index.sourceHash && (!index.spansByPage || !index.hierarchy)) return false
    return true
  } catch {
    return false
  }
}

const VALID_UNIT_KINDS = new Set<RetrievalUnitKind>(['paragraph', 'figure', 'table', 'formula'])
const VALID_SECTION_ORIGINS = new Set(['outline', 'heading', 'merged', 'synthetic'])
const VALID_CONFIDENCES = new Set(['high', 'medium', 'low'])

function sameBox(a: PdfBox, b: PdfBox): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function validHierarchy(hierarchy: unknown, pages: string[], spansByPage?: PdfBlockSpan[][]): hierarchy is Sag2HierarchyData {
  if (!hierarchy || typeof hierarchy !== 'object' || !spansByPage) return false
  const h = hierarchy as Sag2HierarchyData
  if (!Array.isArray(h.sections) || !Array.isArray(h.sectionCards)
    || !Array.isArray(h.units) || !VALID_CONFIDENCES.has(h.overallConfidence)
    || !h.objectGraph || typeof h.objectGraph !== 'object'
    || !h.objectGraph.byObjectId || typeof h.objectGraph.byObjectId !== 'object' || Array.isArray(h.objectGraph.byObjectId)
    || !h.objectGraph.byLabelKey || typeof h.objectGraph.byLabelKey !== 'object' || Array.isArray(h.objectGraph.byLabelKey)) {
    return false
  }

  // 1. Validate sections: unique IDs, canonical limits, reciprocal acyclic parent/child tree.
  const sectionById = new Map<string, SectionNode>()
  const sectionHeadingById = new Map<string, string>()
  for (const s of h.sections) {
    if (!s || typeof s.id !== 'string' || !s.id || sectionById.has(s.id)
      || typeof s.title !== 'string' || !s.title.trim() || s.title.length > MAX_CANONICAL_HEADING_CHARS
      || !Array.isArray(s.headingPath) || s.headingPath.length === 0 || s.headingPath.length > MAX_HEADING_DEPTH
      || !s.headingPath.every(part => typeof part === 'string' && part.trim().length > 0 && part.length <= MAX_CANONICAL_HEADING_CHARS)
      || s.headingPath[s.headingPath.length - 1] !== s.title
      || !Array.isArray(s.childIds) || !s.childIds.every(cid => typeof cid === 'string' && cid.length > 0)
      || !Number.isInteger(s.startBlockOrdinal) || !Number.isInteger(s.endBlockOrdinal)
      || s.startBlockOrdinal < 0 || s.endBlockOrdinal <= s.startBlockOrdinal
      || !VALID_SECTION_ORIGINS.has(s.origin) || !VALID_CONFIDENCES.has(s.confidence)) {
      return false
    }
    if (s.sectionNumber !== undefined) {
      if (typeof s.sectionNumber !== 'string' || s.sectionNumber !== extractSectionNumber(s.title)) return false
    }
    if (s.anchorBlockId !== undefined && (typeof s.anchorBlockId !== 'string' || !s.anchorBlockId)) {
      return false
    }
    sectionById.set(s.id, s)
    sectionHeadingById.set(s.id, formatHeadingPath(s.headingPath))
  }
  // Precompute child-ID membership sets and validate parent/child symmetry + acyclicity in O(V + E).
  const childIdSets = new Map<string, Set<string>>()
  for (const s of h.sections) {
    const seenChildren = new Set<string>()
    for (const cid of s.childIds) {
      const child = sectionById.get(cid)
      if (!child || child.parentId !== s.id || seenChildren.has(cid)) return false
      seenChildren.add(cid)
    }
    childIdSets.set(s.id, seenChildren)
  }
  const visitState = new Map<string, 1 | 2>()
  for (const s of h.sections) {
    if (s.parentId !== undefined && !childIdSets.get(s.parentId)?.has(s.id)) return false
    if (visitState.get(s.id) === 2) continue
    const path: string[] = []
    let cursor: string | undefined = s.id
    while (cursor !== undefined) {
      const st = visitState.get(cursor)
      if (st === 1) return false
      if (st === 2) break
      visitState.set(cursor, 1)
      path.push(cursor)
      cursor = sectionById.get(cursor)?.parentId
    }
    for (const id of path) visitState.set(id, 2)
  }

  // 2. Index canonical physical spans by globally unique blockId & preserve reading-order rank.
  const canonicalSpans = new Map<string, PdfBlockSpan>()
  const physicalRankByBlockId = new Map<string, number>()
  const flatSpans: PdfBlockSpan[] = []
  const expectedNonHeadingBlocks = new Set<string>()
  for (const pageSpans of spansByPage) {
    for (const sp of pageSpans) {
      if (canonicalSpans.has(sp.blockId)) return false
      canonicalSpans.set(sp.blockId, sp)
      physicalRankByBlockId.set(sp.blockId, flatSpans.length)
      flatSpans.push(sp)
      if (sp.kind !== 'heading') expectedNonHeadingBlocks.add(sp.blockId)
    }
  }
  if (expectedNonHeadingBlocks.size > 0 && h.units.length === 0) return false

  // 3. Validate units: contiguous logical order, dual-coordinate sourceSpans, global block coverage, lossless join.
  const unitById = new Map<string, RetrievalUnit>()
  const unitObjectMap = new Map<string, Set<string>>()
  const unitMentionedMap = new Map<string, Set<string>>()
  const unitsByLogicalId = new Map<string, RetrievalUnit[]>()
  const bodyNormalizedBySection = new Map<string, string[]>()
  const bodyTokensBySection = new Map<string, Set<string>>()
  const globallyCoveredBlocks = new Set<string>()

  for (let idx = 0; idx < h.units.length; idx++) {
    const u = h.units[idx]
    if (!u || typeof u.id !== 'string' || !u.id || unitById.has(u.id)
      || u.order !== idx
      || typeof u.logicalId !== 'string' || !u.logicalId
      || (u.partIndex !== undefined && (!Number.isInteger(u.partIndex) || u.partIndex < 0))
      || typeof u.sectionId !== 'string' || (sectionById.size > 0 && !sectionById.has(u.sectionId))
      || (u.physicalSectionId !== undefined && (typeof u.physicalSectionId !== 'string' || !sectionById.has(u.physicalSectionId) || u.kind === 'paragraph'))
      || !VALID_UNIT_KINDS.has(u.kind)
      || !Array.isArray(u.sourceSpans) || u.sourceSpans.length === 0
      || typeof u.text !== 'string' || !u.text.trim()
      || u.text.length > MAX_SAFE_UNIT_CHARS + 64
      || !Array.isArray(u.objectIds) || !Array.isArray(u.mentionedObjectIds)) {
      return false
    }
    if (u.referencedSectionIds !== undefined) {
      const seenRefs = new Set<string>()
      if (!Array.isArray(u.referencedSectionIds)) return false
      for (const sid of u.referencedSectionIds) {
        if (typeof sid !== 'string' || !sectionById.has(sid) || seenRefs.has(sid)) return false
        seenRefs.add(sid)
      }
    }
    if (u.heading !== undefined) {
      const expectedHeading = sectionHeadingById.get(u.sectionId)
      if (typeof u.heading !== 'string' || (expectedHeading !== undefined && u.heading !== expectedHeading)) {
        return false
      }
    }
    if (u.label !== undefined && (typeof u.label !== 'string' || u.label.length > MAX_CANONICAL_LABEL_CHARS)) return false
    if (u.anchorBlockId !== u.sourceSpans[0].blockId) return false

    const derivedSpanObjects = new Set<string>()
    const seenUnitBlockIds = new Set<string>()
    const contribInputs: BlockContributionInput[] = []
    let prevTextEnd = -1

    for (let sIdx = 0; sIdx < u.sourceSpans.length; sIdx++) {
      const sp = u.sourceSpans[sIdx]
      if (!sp || typeof sp.blockId !== 'string' || !sp.blockId
        || seenUnitBlockIds.has(sp.blockId)
        || !Number.isInteger(sp.page) || sp.page < 0 || sp.page >= pages.length
        || !Number.isInteger(sp.sourceStart) || !Number.isInteger(sp.sourceEnd)
        || sp.sourceStart < 0 || sp.sourceEnd <= sp.sourceStart || sp.sourceEnd > pages[sp.page].length
        || !Number.isInteger(sp.textStart) || !Number.isInteger(sp.textEnd)
        || sp.textStart < 0 || sp.textEnd <= sp.textStart || sp.textEnd > u.text.length
        || sp.textStart < prevTextEnd
        || !validEvidenceRegion(sp.box)) {
        return false
      }
      seenUnitBlockIds.add(sp.blockId)
      globallyCoveredBlocks.add(sp.blockId)
      prevTextEnd = sp.textEnd

      const canonical = canonicalSpans.get(sp.blockId)
      if (!canonical || canonical.page !== sp.page
        || sp.sourceStart < canonical.start || sp.sourceEnd > canonical.end
        || sp.kind !== canonical.kind
        || sp.objectId !== canonical.objectId
        || !sameBox(sp.box, canonical.box)) {
        return false
      }

      // Strict lossless dual-coordinate character equality invariant.
      if (u.text.slice(sp.textStart, sp.textEnd) !== pages[sp.page].slice(sp.sourceStart, sp.sourceEnd)) {
        return false
      }

      if (sp.objectId) derivedSpanObjects.add(sp.objectId)

      // Unsplit units must cover every span's exact full canonical block (zero omitted characters).
      if (u.partIndex === undefined) {
        if (sp.sourceStart !== canonical.start || sp.sourceEnd !== canonical.end) return false
      }

      contribInputs.push({
        span: canonical,
        sourceStart: sp.sourceStart,
        sourceEnd: sp.sourceEnd,
      })
    }

    const mode = u.kind === 'paragraph' ? 'paragraph' : 'object'
    const reconstructed = joinBlockContributions(contribInputs, pages, mode)
    if (reconstructed.text !== u.text || reconstructed.sourceSpans.length !== u.sourceSpans.length) {
      return false
    }
    for (let sIdx = 0; sIdx < u.sourceSpans.length; sIdx++) {
      const a = u.sourceSpans[sIdx]
      const b = reconstructed.sourceSpans[sIdx]
      if (a.sourceStart !== b.sourceStart || a.sourceEnd !== b.sourceEnd
        || a.textStart !== b.textStart || a.textEnd !== b.textEnd) {
        return false
      }
    }

    // Object ownership validation supporting both `block.objectId` and link-only (`caption`/`contains`) objects.
    const declaredObjects = new Set<string>()
    for (const oid of u.objectIds) {
      if (typeof oid !== 'string' || !oid || declaredObjects.has(oid)) return false
      declaredObjects.add(oid)
    }
    if (u.kind === 'paragraph') {
      if (declaredObjects.size !== 0 || derivedSpanObjects.size !== 0) return false
    } else {
      for (const oid of derivedSpanObjects) {
        if (!declaredObjects.has(oid)) return false
      }
      if (declaredObjects.size > 1) return false
      for (const oid of declaredObjects) {
        if (!h.objectGraph.byObjectId[oid]) return false
      }
    }

    const declaredMentions = new Set<string>()
    for (const oid of u.mentionedObjectIds) {
      if (typeof oid !== 'string' || !oid || declaredMentions.has(oid)) return false
      declaredMentions.add(oid)
    }

    unitById.set(u.id, u)
    unitObjectMap.set(u.id, declaredObjects)
    unitMentionedMap.set(u.id, declaredMentions)

    const logicalGroup = unitsByLogicalId.get(u.logicalId) ?? []
    logicalGroup.push(u)
    unitsByLogicalId.set(u.logicalId, logicalGroup)

    if (u.kind === 'paragraph') {
      const list = bodyNormalizedBySection.get(u.sectionId) ?? []
      list.push(u.text.replace(/\s+/g, ' ').trim())
      bodyNormalizedBySection.set(u.sectionId, list)

      const tokSet = bodyTokensBySection.get(u.sectionId) ?? new Set<string>()
      for (const tok of sag2Tokenize(u.text, { dedupe: true })) tokSet.add(tok)
      bodyTokensBySection.set(u.sectionId, tokSet)
    }
  }

  // Global non-heading block coverage: blocks cannot be silently deleted from the index.
  for (const bid of expectedNonHeadingBlocks) {
    if (!globallyCoveredBlocks.has(bid)) return false
  }

  // 4. Validate sibling chains & complete source coverage across safety-split logicalId groups.
  for (const siblings of unitsByLogicalId.values()) {
    if (siblings.length === 1) {
      const only = siblings[0]
      if (only.partIndex !== undefined || only.prevPartId !== undefined || only.nextPartId !== undefined) {
        return false
      }
    } else {
      const blockSlices = new Map<string, Array<{ start: number; end: number; page: number }>>()
      for (let i = 0; i < siblings.length; i++) {
        const cur = siblings[i]
        if (cur.partIndex !== i) return false
        if (i === 0 && cur.prevPartId !== undefined) return false
        if (i > 0) {
          const prev = siblings[i - 1]
          if (cur.order !== prev.order + 1 || cur.prevPartId !== prev.id || prev.nextPartId !== cur.id) return false
          if (cur.kind !== prev.kind || cur.sectionId !== prev.sectionId) return false
        }
        if (i === siblings.length - 1 && cur.nextPartId !== undefined) return false
        for (const sp of cur.sourceSpans) {
          const list = blockSlices.get(sp.blockId) ?? []
          list.push({ start: sp.sourceStart, end: sp.sourceEnd, page: sp.page })
          blockSlices.set(sp.blockId, list)
        }
      }
      for (const [blockId, slices] of blockSlices) {
        const canonical = canonicalSpans.get(blockId)
        if (!canonical) return false
        const pageText = pages[canonical.page] ?? ''
        if (pageText.slice(canonical.start, slices[0].start).trim().length > 0) return false
        for (let k = 1; k < slices.length; k++) {
          if (slices[k].start < slices[k - 1].end) return false
          if (pageText.slice(slices[k - 1].end, slices[k].start).trim().length > 0) return false
        }
        if (pageText.slice(slices[slices.length - 1].end, canonical.end).trim().length > 0) return false
      }
    }
  }

  // Unconditionally enforce exact contiguous section ordinal coverage (`0..flatSpans.length`),
  // strict monotonic physical anchors, and direct anchor validation against canonical spans.
  if (flatSpans.length === 0) {
    if (h.sections.length > 0) return false
  } else {
    if (h.sections.length === 0 || h.sections[0].startBlockOrdinal !== 0) return false
    if (h.sections[h.sections.length - 1].endBlockOrdinal !== flatSpans.length) return false
    for (let i = 1; i < h.sections.length; i++) {
      if (h.sections[i].startBlockOrdinal !== h.sections[i - 1].endBlockOrdinal) return false
    }
  }
  // Precompute O(1) ordinal -> sectionId ownership in a single linear pass over the validated contiguous partition.
  const sectionIdByOrdinal: string[] = new Array(flatSpans.length)
  for (const sec of h.sections) {
    for (let ord = sec.startBlockOrdinal; ord < sec.endBlockOrdinal; ord++) {
      sectionIdByOrdinal[ord] = sec.id
    }
  }
  const sectionByAnchorBlockId = new Map<string, SectionNode>()
  let prevAnchorRank = -1
  for (const sec of h.sections) {
    if (sec.anchorBlockId) {
      if (sec.origin !== 'heading' && sec.origin !== 'merged') return false
      if (sectionByAnchorBlockId.has(sec.anchorBlockId)) return false
      const sp = canonicalSpans.get(sec.anchorBlockId)
      if (!sp || sp.kind !== 'heading') return false
      if (globallyCoveredBlocks.has(sec.anchorBlockId)) return false
      const rank = physicalRankByBlockId.get(sec.anchorBlockId)
      if (rank === undefined || rank !== sec.startBlockOrdinal || rank <= prevAnchorRank) return false
      prevAnchorRank = rank
      const spanText = (pages[sp.page] ?? '').slice(sp.start, sp.end)
      const clampedSpan = clampHeadingTitle(spanText)
      if (sec.origin === 'heading') {
        if (sec.title !== clampedSpan) return false
      } else if (sec.title !== clampedSpan && !titlesMatch(sec.title, clampedSpan)) {
        return false
      }
      sectionByAnchorBlockId.set(sec.anchorBlockId, sec)
    } else if (sec.origin === 'heading' || sec.origin === 'merged') {
      return false
    }
  }
  for (let rank = 0; rank < flatSpans.length; rank++) {
    const sp = flatSpans[rank]
    if (sp.kind !== 'heading' || globallyCoveredBlocks.has(sp.blockId)) continue
    if (!sectionByAnchorBlockId.has(sp.blockId)) return false
  }

  // Reconstruct exact per-span physical section boundaries (matching `units.ts` 1:1)
  // in linear O(totalSpans) time and enforce exact physical section ownership + immediate physical adjacency.
  const minRankByLogicalId = new Map<string, number>()
  for (const u of h.units) {
    let minRank = minRankByLogicalId.get(u.logicalId) ?? Number.POSITIVE_INFINITY
    for (const sp of u.sourceSpans) {
      const r = physicalRankByBlockId.get(sp.blockId)
      if (r !== undefined && r < minRank) minRank = r
    }
    minRankByLogicalId.set(u.logicalId, minRank)
  }

  const spanSeq: Array<{ unit: RetrievalUnit; rank: number; sourceStart: number; spanSecId: string }> = []
  for (const u of h.units) {
    const minRank = minRankByLogicalId.get(u.logicalId) ?? Number.POSITIVE_INFINITY
    if (!Number.isFinite(minRank)) return false
    const physSecId = u.physicalSectionId ?? u.sectionId
    const ordSec = sectionIdByOrdinal[minRank]
    if (ordSec && ordSec !== physSecId) return false
    for (const sp of u.sourceSpans) {
      const r = physicalRankByBlockId.get(sp.blockId)
      if (r === undefined) return false
      spanSeq.push({ unit: u, rank: r, sourceStart: sp.sourceStart, spanSecId: sectionIdByOrdinal[r] ?? physSecId })
    }
  }
  spanSeq.sort((a, b) => a.rank - b.rank || a.sourceStart - b.sourceStart || a.unit.order - b.unit.order)
  const firstIdxByUnit = new Map<string, number>()
  const lastIdxByUnit = new Map<string, number>()
  for (let i = 0; i < spanSeq.length; i++) {
    const uid = spanSeq[i].unit.id
    if (!firstIdxByUnit.has(uid)) firstIdxByUnit.set(uid, i)
    lastIdxByUnit.set(uid, i)
  }
  for (const u of h.units) {
    const firstIdx = firstIdxByUnit.get(u.id)
    const lastIdx = lastIdxByUnit.get(u.id)
    let expectedPrev: string | undefined
    if (firstIdx !== undefined) {
      const startSec = spanSeq[firstIdx].spanSecId
      let prevIdx = firstIdx - 1
      while (prevIdx >= 0 && spanSeq[prevIdx].unit.id === u.id) prevIdx--
      if (prevIdx >= 0 && spanSeq[prevIdx].spanSecId === startSec) {
        expectedPrev = spanSeq[prevIdx].unit.id
      }
    }
    let expectedNext: string | undefined
    if (lastIdx !== undefined) {
      const endSec = spanSeq[lastIdx].spanSecId
      let nextIdx = lastIdx + 1
      while (nextIdx < spanSeq.length && spanSeq[nextIdx].unit.id === u.id) nextIdx++
      if (nextIdx < spanSeq.length && spanSeq[nextIdx].spanSecId === endSec) {
        expectedNext = spanSeq[nextIdx].unit.id
      }
    }
    if (u.physicalPrevId !== expectedPrev || u.physicalNextId !== expectedNext) return false
  }

  // Validate unit labels strictly against canonical objectGraph owners using shared `normalizeObjectLabel`.
  for (const u of h.units) {
    if (u.objectIds.length > 0) {
      const ownerLabel = normalizeObjectLabel(h.objectGraph.byObjectId[u.objectIds[0]]?.label)
      const unitLabel = normalizeObjectLabel(u.label)
      if (unitLabel !== ownerLabel) return false
    } else if (u.label !== undefined) {
      return false
    }
  }

  // 5. Validate sectionCards against canonical sections, body paragraphs, body tokens, child headings, and graph objects.
  const validObjectLabelsBySection = new Map<string, Set<string>>()
  const registerCardObjectLabel = (sid: string, label: string) => {
    const set = validObjectLabelsBySection.get(sid) ?? new Set<string>()
    set.add(label)
    validObjectLabelsBySection.set(sid, set)
  }
  for (const nb of Object.values(h.objectGraph.byObjectId)) {
    const clean = normalizeObjectLabel(nb?.label)
    if (!clean) continue
    if (nb.sectionId) registerCardObjectLabel(nb.sectionId, clean)
    for (const sid of nb.referencedSectionIds ?? []) registerCardObjectLabel(sid, clean)
  }
  for (const u of h.units) {
    if (u.kind === 'paragraph') {
      for (const oid of u.mentionedObjectIds) {
        const clean = normalizeObjectLabel(h.objectGraph.byObjectId[oid]?.label)
        if (clean) registerCardObjectLabel(u.sectionId, clean)
      }
    }
  }

  if (h.sectionCards.length !== h.sections.length) return false
  const cardSectionIds = new Set<string>()
  for (const card of h.sectionCards) {
    if (!card || typeof card.sectionId !== 'string' || cardSectionIds.has(card.sectionId)) return false
    const sec = sectionById.get(card.sectionId)
    if (!sec || !Array.isArray(card.headingPath)
      || card.headingPath.length !== sec.headingPath.length
      || card.headingPath.some((p, idx) => p !== sec.headingPath[idx])
      || typeof card.leadSnippet !== 'string' || card.leadSnippet.length > 240
      || !Array.isArray(card.representativeSnippets) || card.representativeSnippets.length > 4
      || !Array.isArray(card.topKeywords) || card.topKeywords.length > 12
      || !Array.isArray(card.objectLabels) || card.objectLabels.length > 16
      || !Array.isArray(card.childHeadings) || card.childHeadings.length > 16
      || !VALID_CONFIDENCES.has(card.confidence)) {
      return false
    }
    const expectedChildHeadings = sec.childIds
      .map(cid => sectionById.get(cid)?.title)
      .filter((t): t is string => Boolean(t))
      .slice(0, 10)
    if (card.childHeadings.length !== expectedChildHeadings.length
      || card.childHeadings.some((ch, idx) => typeof ch !== 'string' || ch !== expectedChildHeadings[idx])) {
      return false
    }
    const bodyTexts = bodyNormalizedBySection.get(card.sectionId) ?? []
    const bodyTokens = bodyTokensBySection.get(card.sectionId) ?? new Set<string>()
    const allowedLabels = validObjectLabelsBySection.get(card.sectionId) ?? new Set<string>()
    if (card.leadSnippet) {
      if (!bodyTexts.some(t => t.startsWith(card.leadSnippet))) return false
    }
    for (const snippet of card.representativeSnippets) {
      if (typeof snippet !== 'string' || !bodyTexts.some(t => t.includes(snippet))) return false
    }
    for (const kw of card.topKeywords) {
      if (typeof kw !== 'string' || !bodyTokens.has(kw)) return false
    }
    for (const lbl of card.objectLabels) {
      if (typeof lbl !== 'string' || !allowedLabels.has(lbl)) return false
    }
    cardSectionIds.add(card.sectionId)
  }

  // 6. Validate objectGraph for soundness, completeness, and duplicate-free memberships & label lookups.
  const knownObjectIds = new Set<string>()
  const graphOwnedPairs = new Set<string>()
  const graphMentionPairs = new Set<string>()

  for (const [oid, nb] of Object.entries(h.objectGraph.byObjectId)) {
    if (!nb || typeof nb !== 'object' || nb.objectId !== oid
      || !Array.isArray(nb.unitIds) || !Array.isArray(nb.mentioningUnitIds)
      || !Array.isArray(nb.referencedSectionIds)
      || (nb.sectionId !== undefined && !sectionById.has(nb.sectionId))) {
      return false
    }
    const seenRefSecs = new Set<string>()
    for (const sid of nb.referencedSectionIds) {
      if (typeof sid !== 'string' || !sectionById.has(sid) || seenRefSecs.has(sid)) return false
      seenRefSecs.add(sid)
    }
    knownObjectIds.add(oid)
    const seenUnits = new Set<string>()
    for (const uid of nb.unitIds) {
      if (typeof uid !== 'string' || seenUnits.has(uid) || !unitById.has(uid) || !unitObjectMap.get(uid)?.has(oid)) return false
      seenUnits.add(uid)
      graphOwnedPairs.add(`${uid}\0${oid}`)
    }
    const seenMentionUnits = new Set<string>()
    for (const uid of nb.mentioningUnitIds) {
      if (typeof uid !== 'string' || seenMentionUnits.has(uid) || !unitById.has(uid) || !unitMentionedMap.get(uid)?.has(oid)) return false
      seenMentionUnits.add(uid)
      graphMentionPairs.add(`${uid}\0${oid}`)
    }
  }

  for (const [uid, oids] of unitObjectMap) {
    for (const oid of oids) {
      if (!graphOwnedPairs.has(`${uid}\0${oid}`)) return false
    }
  }
  for (const [uid, oids] of unitMentionedMap) {
    for (const oid of oids) {
      if (!graphMentionPairs.has(`${uid}\0${oid}`)) return false
    }
  }

  for (const [labelKey, mappedIds] of Object.entries(h.objectGraph.byLabelKey)) {
    if (!Array.isArray(mappedIds)) return false
    const expectedKind = labelKey.split(':')[0]
    const seenMapped = new Set<string>()
    for (const oid of mappedIds) {
      if (typeof oid !== 'string' || seenMapped.has(oid) || !knownObjectIds.has(oid)) return false
      seenMapped.add(oid)
      const nb = h.objectGraph.byObjectId[oid]
      if (expectedKind && nb.kind !== expectedKind) return false
      if (nb.label) {
        const expectedKeys = mentionKeys((nb.kind === 'formula' ? 'Eq. ' : '') + nb.label)
        if (expectedKeys.length > 0 && !expectedKeys.includes(labelKey)) return false
      }
    }
  }

  // Label-lookup completeness: every labeled object must appear under its canonical label key.
  for (const [oid, nb] of Object.entries(h.objectGraph.byObjectId)) {
    if (!nb.label) continue
    const [expectedKey] = mentionKeys((nb.kind === 'formula' ? 'Eq. ' : '') + nb.label)
    if (expectedKey && !h.objectGraph.byLabelKey[expectedKey]?.includes(oid)) return false
  }

  return true
}

export function parseSag2Index(
  raw: string,
  pages: string[],
  expected?: { documentId?: string; sourceHash?: string; analysis?: PdfAnalysis },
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

    // Production indexes (with managed PDF sourceHash) MUST carry validated spansByPage and hierarchy
    // so tampering cannot silently downgrade a real PDF into legacy passage retrieval.
    if (index.sourceHash !== '' && (!index.spansByPage || !index.hierarchy)) return undefined
    if (index.spansByPage !== undefined && !validSpansByPage(index.spansByPage, pages)) return undefined
    if (index.hierarchy !== undefined && !validHierarchy(index.hierarchy, pages, index.spansByPage)) return undefined

    // When canonical PdfAnalysis is available, verify full structural provenance against it.
    if (expected?.analysis) {
      const canonical = buildSag2Document(expected.analysis).index
      if (canonical.sourceSha256 !== index.sourceSha256
        || JSON.stringify(canonical.spansByPage) !== JSON.stringify(index.spansByPage)
        || JSON.stringify(canonical.hierarchy) !== JSON.stringify(index.hierarchy)) {
        return undefined
      }
    }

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
