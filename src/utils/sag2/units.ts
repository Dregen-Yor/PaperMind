import type { PdfBox, PdfContentBlock } from '../../types/pdfAnalysis'
import type { PdfAnalysis } from '../../types/pdfAnalysisCache'
import type { PdfBlockSpan, PdfTextProjection } from '../pdfTextProjection'

export interface UnitBlockSpan {
  blockId: string
  page: number
  /** UTF-16 offsets into projected `pages[page]`. */
  start: number
  end: number
  kind: PdfContentBlock['kind']
  box: PdfBox
  objectId?: string
}

export interface RetrievalUnit {
  id: string
  /** 0-based primary page (the page of the first span). */
  page: number
  /** UTF-16 start offset on `page` (for single-page compatibility). */
  start: number
  /** UTF-16 end offset on `page` (for single-page compatibility). */
  end: number
  sectionId: string
  heading?: string
  kind: 'paragraph' | 'object' | 'continuation'
  anchorBlockId: string
  spans: UnitBlockSpan[]
  /** Projected text joined across `spans` (exact slice on single-span units). */
  text: string
  objectIds: string[]
  mentionedObjectIds: string[]
  /** Single-block normalized region when all spans belong to one block. */
  box?: PdfBox
  prevInOrder?: string
  nextInOrder?: string
  continuesFrom?: string
  continuesTo?: string
}

export const MAX_UNIT_CHARS = 1200
export const SHORT_BLOCK_CHARS = 160
const SENTENCE_TERMINAL = /[.!?。！？]["'”’」』)]*$/

function looksIncompleteEnding(text: string): boolean {
  const trimmed = text.trimEnd()
  if (!trimmed) return false
  if (SENTENCE_TERMINAL.test(trimmed)) return false
  return true
}

function looksIntroductory(text: string): boolean {
  const trimmed = text.trimEnd()
  return trimmed.length <= SHORT_BLOCK_CHARS && /[:：]\s*$/.test(trimmed)
}

function splitTableSpanByRows(
  span: PdfBlockSpan,
  pageText: string,
  maxChars: number,
): UnitBlockSpan[] {
  const fullLength = span.end - span.start
  if (fullLength <= maxChars) return [span]

  const rows: Array<{ start: number; end: number }> = []
  let pos = span.start
  while (pos < span.end) {
    const nl = pageText.indexOf('\n', pos)
    const lineEnd = nl === -1 || nl >= span.end ? span.end : nl
    if (lineEnd > pos) rows.push({ start: pos, end: lineEnd })
    if (nl === -1 || nl >= span.end) break
    pos = nl + 1
  }
  if (!rows.length) return [span]

  const parts: UnitBlockSpan[] = []
  let chunkStart = rows[0].start
  let chunkEnd = rows[0].end
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    if (row.end - chunkStart <= maxChars) {
      chunkEnd = row.end
    } else {
      if (chunkEnd - chunkStart > maxChars) {
        parts.push(...splitLongSpan({ ...span, start: chunkStart, end: chunkEnd }, pageText, maxChars))
      } else {
        parts.push({ ...span, start: chunkStart, end: chunkEnd })
      }
      chunkStart = row.start
      chunkEnd = row.end
    }
  }
  if (chunkEnd - chunkStart > maxChars) {
    parts.push(...splitLongSpan({ ...span, start: chunkStart, end: chunkEnd }, pageText, maxChars))
  } else if (chunkEnd > chunkStart) {
    parts.push({ ...span, start: chunkStart, end: chunkEnd })
  }
  return parts
}

function splitLongSpan(
  span: PdfBlockSpan,
  pageText: string,
  maxChars: number,
): UnitBlockSpan[] {
  if (span.kind === 'table' && span.end - span.start > maxChars) {
    // Delegate oversized table blocks to row-boundary splitting so table rows stay intact.
    const raw = pageText.slice(span.start, span.end)
    if (raw.includes('\n')) {
      return splitTableSpanByRows(span, pageText, maxChars)
    }
  }
  const fullLength = span.end - span.start
  if (fullLength <= maxChars) return [span]

  const parts: UnitBlockSpan[] = []
  let cursor = span.start
  while (cursor < span.end) {
    while (cursor < span.end && /\s/.test(pageText[cursor])) cursor++
    if (cursor >= span.end) break
    let limit = Math.min(span.end, cursor + maxChars)
    if (limit < span.end) {
      const windowStart = Math.max(cursor + Math.floor(maxChars * 0.5), limit - 200)
      const slice = pageText.slice(windowStart, limit)
      let cut = -1
      for (const pattern of [/\r?\n[^\S\r\n]*\r?\n/g, /[.!?](?=\s)|[。！？]/g, /\n/g, /\s+/g]) {
        const last = [...slice.matchAll(pattern)].at(-1)
        if (last) {
          cut = windowStart + last.index! + last[0].length
          break
        }
      }
      if (cut > cursor) limit = cut
      else if (/[\uDC00-\uDFFF]/.test(pageText[limit])) limit--
    }
    const trimmedEnd = cursor + pageText.slice(cursor, limit).trimEnd().length
    if (trimmedEnd > cursor) {
      parts.push({ ...span, start: cursor, end: trimmedEnd })
    }
    cursor = Math.max(cursor + 1, limit)
  }
  return parts
}

function canVirtuallyGroup(
  currentSpans: UnitBlockSpan[],
  currentLength: number,
  currentSectionId: string,
  nextSpan: UnitBlockSpan,
  nextSectionId: string,
  pages: string[],
): boolean {
  if (currentSectionId !== nextSectionId) return false
  if (nextSpan.kind === 'heading' || nextSpan.kind === 'table' || nextSpan.kind === 'figure') return false
  const last = currentSpans.at(-1)!
  if (last.kind === 'table' || last.kind === 'figure') return false

  // Keep single-page spans contiguous within a unit so `pages[page].slice(start, end)` remains exact where possible,
  // while allowing cross-page paragraph continuations to be linked via `continuesFrom`/`continuesTo`.
  if (last.page !== nextSpan.page) return false

  const nextLength = nextSpan.end - nextSpan.start
  if (currentLength + nextLength + 2 > MAX_UNIT_CHARS) return false

  const lastText = pages[last.page].slice(last.start, last.end)

  // Group introductory prose ("We optimize:") with following formula or short explanation.
  if (looksIntroductory(lastText) && (nextSpan.kind === 'formula' || nextSpan.kind === 'paragraph')) return true

  // Group formula with immediately following short explanation ("where λ controls...").
  if (last.kind === 'formula' && nextSpan.kind === 'paragraph' && nextLength <= 280) return true

  // Group caption with an immediately following caption continuation for the same object.
  if (last.kind === 'caption' && nextSpan.kind === 'caption' && last.objectId && last.objectId === nextSpan.objectId) return true

  // Group very short adjacent paragraphs in the same column/section.
  if (last.kind === 'paragraph' && nextSpan.kind === 'paragraph'
    && (currentLength <= SHORT_BLOCK_CHARS || nextLength <= SHORT_BLOCK_CHARS)
    && Math.abs(last.box.x - nextSpan.box.x) < 0.12) {
    return true
  }

  return false
}

export interface BuildUnitsInput {
  analysis: PdfAnalysis
  projection: PdfTextProjection
  sectionByBlockId: ReadonlyMap<string, { sectionId: string; heading?: string }>
}

/**
 * Build coherent `RetrievalUnit`s from canonical `StructuredDocument` blocks and
 * projected UTF-16 spans without mutating `StructuredDocument`.
 */
export function buildRetrievalUnits({
  analysis,
  projection,
  sectionByBlockId,
}: BuildUnitsInput): RetrievalUnit[] {
  const mentionsByBlock = new Map<string, string[]>()
  for (const link of analysis.structure.links) {
    if (link.kind !== 'mentions') continue
    const list = mentionsByBlock.get(link.from) ?? []
    if (!list.includes(link.to)) list.push(link.to)
    mentionsByBlock.set(link.from, list)
  }

  const orderedSpans: UnitBlockSpan[] = []
  for (let page = 0; page < projection.spansByPage.length; page++) {
    const pageText = projection.pages[page] ?? ''
    for (const span of projection.spansByPage[page]) {
      if (span.kind === 'heading') continue
      orderedSpans.push(...splitLongSpan(span, pageText, MAX_UNIT_CHARS))
    }
  }

  const units: RetrievalUnit[] = []
  const usedIds = new Set<string>()
  let i = 0
  while (i < orderedSpans.length) {
    const first = orderedSpans[i]
    const firstSection = sectionByBlockId.get(first.blockId) ?? { sectionId: 'S0' }
    const group: UnitBlockSpan[] = [first]
    let groupLen = first.end - first.start
    i++

    while (i < orderedSpans.length) {
      const candidate = orderedSpans[i]
      const candSection = sectionByBlockId.get(candidate.blockId) ?? { sectionId: 'S0' }
      if (!canVirtuallyGroup(group, groupLen, firstSection.sectionId, candidate, candSection.sectionId, projection.pages)) {
        break
      }
      group.push(candidate)
      groupLen += (candidate.end - candidate.start) + 2
      i++
    }

    const page = group[0].page
    const start = group[0].start
    const end = group.at(-1)!.end
    const pageText = projection.pages[page] ?? ''
    const text = group.length === 1
      ? pageText.slice(start, end)
      : group.map(s => pageText.slice(s.start, s.end)).join('\n\n')

    const objectIds = [...new Set(group.flatMap(s => s.objectId ? [s.objectId] : []))]
    const mentionedObjectIds = [...new Set(group.flatMap(s => mentionsByBlock.get(s.blockId) ?? []))]
    const uniqueBlockIds = new Set(group.map(s => s.blockId))
    const kind: RetrievalUnit['kind'] = objectIds.length > 0 && group.every(s => s.kind !== 'paragraph')
      ? 'object'
      : 'paragraph'

    const baseId = `p${page}-${start}`
    let id = baseId
    let suffix = 1
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`
    usedIds.add(id)

    units.push({
      id,
      page,
      start,
      end,
      sectionId: firstSection.sectionId,
      ...(firstSection.heading ? { heading: firstSection.heading } : {}),
      kind,
      anchorBlockId: group[0].blockId,
      spans: group,
      text,
      objectIds,
      mentionedObjectIds,
      ...(uniqueBlockIds.size === 1 ? { box: group[0].box } : {}),
    })
  }

  // Wire reading-order neighbors and cross-page/same-section semantic continuations.
  for (let idx = 0; idx < units.length; idx++) {
    const cur = units[idx]
    const prev = units[idx - 1]
    const next = units[idx + 1]
    if (prev && prev.sectionId === cur.sectionId) {
      cur.prevInOrder = prev.id
      const lastPrevSpan = prev.spans.at(-1)!
      const firstCurSpan = cur.spans[0]
      if (lastPrevSpan.kind === 'paragraph' && firstCurSpan.kind === 'paragraph'
        && looksIncompleteEnding(prev.text)
        && (cur.page === prev.page || cur.page === prev.page + 1)) {
        cur.continuesFrom = prev.id
        prev.continuesTo = cur.id
      }
    }
    if (next && next.sectionId === cur.sectionId) {
      cur.nextInOrder = next.id
    }
  }

  return units
}
