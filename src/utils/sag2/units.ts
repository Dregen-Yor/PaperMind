import type { PdfBox, PdfContentBlock } from '../../types/pdfAnalysis'
import type { PdfAnalysis } from '../../types/pdfAnalysisCache'
import type { PdfBlockSpan, PdfTextProjection } from '../pdfTextProjection'

export interface RetrievalSourceSpan {
  blockId: string
  /** 0-based PDF page (location provenance only; never used for semantic splitting). */
  page: number
  box: PdfBox
  kind: PdfContentBlock['kind']
  objectId?: string
  /** UTF-16 half-open offsets `[sourceStart, sourceEnd)` into `pages[page]`. */
  sourceStart: number
  sourceEnd: number
  /** UTF-16 half-open offsets `[textStart, textEnd)` into `RetrievalUnit.text`. */
  textStart: number
  textEnd: number
}

export type RetrievalUnitKind = 'paragraph' | 'figure' | 'table' | 'formula'

export interface RetrievalUnit {
  id: string
  /** Contiguous 0-based logical document order (0..N-1). */
  order: number
  /** Shared logical entity identity across extreme safety splits (`P105`, `O:F1`, `B:B5`). */
  logicalId: string
  /** 0-based slice index when an extreme block is safety-split. */
  partIndex?: number
  /** Primary semantic section owner. */
  sectionId: string
  /** Physical section hosting this unit's earliest source block when different from semantic `sectionId` (floating objects). */
  physicalSectionId?: string
  /** For object units: all sections with verified `mentions`, in mentioning paragraph order. */
  referencedSectionIds?: string[]
  /** Full canonical section heading path (preserving verbatim section numbers). */
  heading?: string
  /** Object display label metadata (e.g. `Table 2`, `Figure 1`), never prepended into `text`. */
  label?: string
  kind: RetrievalUnitKind
  anchorBlockId: string
  /** Ordered physical block contributions with dual `(source, text)` coordinates. */
  sourceSpans: RetrievalSourceSpan[]
  /** Verbatim logical unit text assembled deterministically from `sourceSpans`. */
  text: string
  objectIds: string[]
  mentionedObjectIds: string[]
  /** Physical reading-order neighbors within the same physical section (for standalone formula prose expansion). */
  physicalPrevId?: string
  physicalNextId?: string
  /** Sibling slice links when an extreme logical unit is safety-split. */
  prevPartId?: string
  nextPartId?: string
}

/**
 * Safety threshold for extreme outliers (e.g. unformatted multi-page text wall or huge appendix table).
 * Normal natural paragraphs stay 1:1 unsplit.
 */
export const MAX_SAFE_UNIT_CHARS = 3600
export const MAX_CANONICAL_LABEL_CHARS = 240

export interface BlockContributionInput {
  span: PdfBlockSpan
  sourceStart: number
  sourceEnd: number
}

const CJK_END = /[\p{Script=Han}，。、；：！？（）【】《》「」『』]$/u
const CJK_START = /^[\p{Script=Han}，。、；：！？（）【】《》「」『』]/u
const HYPHEN_WORD_END = /[A-Za-z0-9]-$/
const LOWER_CONT_START = /^[a-z]/

export function normalizeObjectLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  if (clean.length <= MAX_CANONICAL_LABEL_CHARS) return clean
  let end = MAX_CANONICAL_LABEL_CHARS
  if (end > 0 && /[\uD800-\uDBFF]/.test(clean[end - 1])) end--
  return clean.slice(0, end).trimEnd()
}

/**
 * Deterministic separator between two consecutive physical block contributions.
 *
 * Preserves ALL literal hyphens verbatim (joining with `''` rather than deleting `-`), so
 * genuine technical compounds (`state-of-the-art`, `cross-entropy`, `model-based`, `domain-specific`,
 * `small-scale`, `non-linear`) are never silently corrupted. Lexical search indexes both the
 * hyphenated compound and joined alternate forms in `sag2Tokenize()`.
 */
export function separatorBetweenContributions(
  prevSlice: string,
  nextSlice: string,
  mode: 'paragraph' | 'object',
): string {
  if (mode === 'object') return '\n\n'
  if (HYPHEN_WORD_END.test(prevSlice) && LOWER_CONT_START.test(nextSlice)) return ''
  if (CJK_END.test(prevSlice) && CJK_START.test(nextSlice)) return ''
  return ' '
}

/**
 * Deterministic, lossless join helper shared by both `buildRetrievalUnits` and `parseSag2Index`
 * validation. Guarantees the strict dual-coordinate invariant:
 *   `text.slice(s.textStart, s.textEnd) === pages[s.page].slice(s.sourceStart, s.sourceEnd)`
 */
export function joinBlockContributions(
  contributions: readonly BlockContributionInput[],
  pages: readonly string[],
  mode: 'paragraph' | 'object',
): { text: string; sourceSpans: RetrievalSourceSpan[] } {
  let text = ''
  const sourceSpans: RetrievalSourceSpan[] = []

  for (const item of contributions) {
    const pageText = pages[item.span.page] ?? ''
    const slice = pageText.slice(item.sourceStart, item.sourceEnd)
    if (!slice.length) continue

    if (sourceSpans.length > 0) {
      const prevSpan = sourceSpans[sourceSpans.length - 1]
      const prevSlice = text.slice(prevSpan.textStart, prevSpan.textEnd)
      const sep = separatorBetweenContributions(prevSlice, slice, mode)
      if (sep) text += sep
    }

    const textStart = text.length
    text += slice
    const textEnd = text.length
    sourceSpans.push({
      blockId: item.span.blockId,
      page: item.span.page,
      box: item.span.box,
      kind: item.span.kind,
      ...(item.span.objectId ? { objectId: item.span.objectId } : {}),
      sourceStart: item.sourceStart,
      sourceEnd: item.sourceEnd,
      textStart,
      textEnd,
    })
  }

  return { text, sourceSpans }
}

function splitTableSpanByRows(
  span: PdfBlockSpan,
  pageText: string,
  maxChars: number,
): BlockContributionInput[] {
  const fullLength = span.end - span.start
  if (fullLength <= maxChars) return [{ span, sourceStart: span.start, sourceEnd: span.end }]

  const rows: Array<{ start: number; end: number }> = []
  let pos = span.start
  while (pos < span.end) {
    const nl = pageText.indexOf('\n', pos)
    const lineEnd = nl === -1 || nl >= span.end ? span.end : nl
    if (lineEnd > pos) rows.push({ start: pos, end: lineEnd })
    if (nl === -1 || nl >= span.end) break
    pos = nl + 1
  }
  if (!rows.length) return [{ span, sourceStart: span.start, sourceEnd: span.end }]

  const parts: BlockContributionInput[] = []
  let chunkStart = rows[0].start
  let chunkEnd = rows[0].end
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    if (row.end - chunkStart <= maxChars) {
      chunkEnd = row.end
    } else {
      if (chunkEnd - chunkStart > maxChars) {
        parts.push(...splitOversizedSpan({ ...span, start: chunkStart, end: chunkEnd }, pageText, maxChars))
      } else {
        parts.push({ span, sourceStart: chunkStart, sourceEnd: chunkEnd })
      }
      chunkStart = row.start
      chunkEnd = row.end
    }
  }
  if (chunkEnd - chunkStart > maxChars) {
    parts.push(...splitOversizedSpan({ ...span, start: chunkStart, end: chunkEnd }, pageText, maxChars))
  } else if (chunkEnd > chunkStart) {
    parts.push({ span, sourceStart: chunkStart, sourceEnd: chunkEnd })
  }
  return parts
}

function splitOversizedSpan(
  span: PdfBlockSpan,
  pageText: string,
  maxChars: number,
): BlockContributionInput[] {
  if (span.kind === 'table' && span.end - span.start > maxChars) {
    const raw = pageText.slice(span.start, span.end)
    if (raw.includes('\n')) {
      return splitTableSpanByRows(span, pageText, maxChars)
    }
  }
  const fullLength = span.end - span.start
  if (fullLength <= maxChars) {
    return [{ span, sourceStart: span.start, sourceEnd: span.end }]
  }

  const parts: BlockContributionInput[] = []
  let cursor = span.start
  while (cursor < span.end) {
    while (cursor < span.end && /\s/.test(pageText[cursor])) cursor++
    if (cursor >= span.end) break
    let limit = Math.min(span.end, cursor + maxChars)
    if (limit < span.end) {
      const windowStart = Math.max(cursor + Math.floor(maxChars * 0.5), limit - 300)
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
      parts.push({ span, sourceStart: cursor, sourceEnd: trimmedEnd })
    }
    cursor = Math.max(cursor + 1, limit)
  }
  return parts
}

/**
 * O(N) incremental contribution partitioner.
 * Tracks exact incremental separator lengths (no repeated quadratic string concatenation)
 * and prevents two safety-split slices of the same `blockId` from ever being recombined into one chunk.
 */
function partitionContributions(
  contributions: readonly BlockContributionInput[],
  pages: readonly string[],
  mode: 'paragraph' | 'object',
  maxChars: number,
): BlockContributionInput[][] {
  const expanded: BlockContributionInput[] = []
  for (const item of contributions) {
    const len = item.sourceEnd - item.sourceStart
    if (len > maxChars) {
      expanded.push(...splitOversizedSpan(
        { ...item.span, start: item.sourceStart, end: item.sourceEnd },
        pages[item.span.page] ?? '',
        maxChars,
      ))
    } else if (len > 0) {
      expanded.push(item)
    }
  }
  if (!expanded.length) return []

  const chunks: BlockContributionInput[][] = []
  let current: BlockContributionInput[] = []
  let currentBlockIds = new Set<string>()
  let currentLen = 0
  let lastTail = ''

  for (const item of expanded) {
    const pageText = pages[item.span.page] ?? ''
    const len = item.sourceEnd - item.sourceStart
    const head = pageText.slice(item.sourceStart, Math.min(item.sourceEnd, item.sourceStart + 4))
    const tail = pageText.slice(Math.max(item.sourceStart, item.sourceEnd - 4), item.sourceEnd)

    const sepLen = current.length > 0
      ? separatorBetweenContributions(lastTail, head, mode).length
      : 0

    // Start a new chunk if adding this item would exceed `maxChars` OR duplicate a blockId inside one chunk.
    if (current.length > 0 && (currentLen + sepLen + len > maxChars || currentBlockIds.has(item.span.blockId))) {
      chunks.push(current)
      current = [item]
      currentBlockIds = new Set([item.span.blockId])
      currentLen = len
      lastTail = tail
    } else {
      current.push(item)
      currentBlockIds.add(item.span.blockId)
      currentLen += sepLen + len
      lastTail = tail
    }
  }
  if (current.length) chunks.push(current)
  return chunks
}

function unitKindFromBlockKind(kind: PdfContentBlock['kind']): RetrievalUnitKind {
  if (kind === 'table') return 'table'
  if (kind === 'formula') return 'formula'
  if (kind === 'figure' || kind === 'caption') return 'figure'
  return 'paragraph'
}

export interface BuildUnitsInput {
  analysis: PdfAnalysis
  projection: PdfTextProjection
  sectionByBlockId: ReadonlyMap<string, { sectionId: string; heading?: string }>
  sectionHeadingById: ReadonlyMap<string, string>
  /** Block IDs of confirmed body headings (`origin === 'heading' | 'merged'`) acting as hard paragraph barriers. */
  confirmedHeadingBlockIds?: ReadonlySet<string>
}

interface PendingGroup {
  logicalId: string
  idPrefix: string
  kind: RetrievalUnitKind
  mode: 'paragraph' | 'object'
  anchorBlockId: string
  anchorOrdinal: number
  physicalSectionId: string
  sectionId: string
  referencedSectionIds?: string[]
  heading?: string
  label?: string
  objectIds: string[]
  mentionedObjectIds: string[]
  contributions: BlockContributionInput[]
  sortPrimary: number
  sortSub: number
}

/**
 * Build 1:1 structure-native `RetrievalUnit`s directly from `StructuredDocument` in O(B) time:
 *   - Natural paragraphs merge all physical blocks sharing `block.paragraphId` across column/page
 *     breaks (tolerating intervening floats/footnotes, bounded by confirmed body headings).
 *   - Objects (`figure`, `table`, `formula`) aggregate label metadata, caption, and contained
 *     blocks into one object unit owned semantically by the first prose `mentions`-linked section.
 *   - Explicit `block.objectId` takes precedence over contradictory link claims.
 *   - Page and box coordinates stay strictly inside `sourceSpans` as location provenance.
 */
export function buildRetrievalUnits({
  analysis,
  projection,
  sectionByBlockId,
  sectionHeadingById,
  confirmedHeadingBlockIds,
}: BuildUnitsInput): RetrievalUnit[] {
  const spanByBlockId = new Map<string, PdfBlockSpan>()
  for (const pageSpans of projection.spansByPage) {
    for (const sp of pageSpans) spanByBlockId.set(sp.blockId, sp)
  }

  const mentionsByBlock = new Map<string, string[]>()
  const mentionSourcesByObject = new Map<string, string[]>()
  const linkedBlocksByObject = new Map<string, { captions: string[]; contents: string[] }>()
  for (const link of analysis.structure.links) {
    if (link.kind === 'mentions') {
      const list = mentionsByBlock.get(link.from) ?? []
      if (!list.includes(link.to)) list.push(link.to)
      mentionsByBlock.set(link.from, list)

      const objSources = mentionSourcesByObject.get(link.to) ?? []
      if (!objSources.includes(link.from)) objSources.push(link.from)
      mentionSourcesByObject.set(link.to, objSources)
    } else if (link.kind === 'caption' || link.kind === 'contains') {
      const entry = linkedBlocksByObject.get(link.to) ?? { captions: [], contents: [] }
      const bucket = link.kind === 'caption' ? entry.captions : entry.contents
      if (!bucket.includes(link.from)) bucket.push(link.from)
      linkedBlocksByObject.set(link.to, entry)
    }
  }

  const blocks = analysis.structure.blocks.filter(
    b => b.kind !== 'header' && b.kind !== 'footer',
  )
  const blockById = new Map<string, PdfContentBlock>()
  const ordinalByBlockId = new Map<string, number>()
  const blocksByObjectId = new Map<string, PdfContentBlock[]>()
  for (let ord = 0; ord < blocks.length; ord++) {
    const b = blocks[ord]
    blockById.set(b.id, b)
    ordinalByBlockId.set(b.id, ord)
    if (b.objectId) {
      const list = blocksByObjectId.get(b.objectId) ?? []
      list.push(b)
      blocksByObjectId.set(b.objectId, list)
    }
  }

  // Canonical single-owner object membership resolution:
  // A block declaring an explicit `block.objectId` belongs EXCLUSIVELY to that object and
  // cannot be stolen by an earlier object's contradictory `caption`/`contains` link.
  const objectById = new Map(analysis.structure.objects.map(o => [o.id, o]))
  const objectBlockIdsByObj = new Map<string, { captions: string[]; contents: string[] }>()
  const consumedByObject = new Set<string>()

  // First pass: reserve every block explicitly pinned by `block.objectId` to its declared object,
  // and collect all link-based claimants so ambiguous competing link-only claims remain order-independent.
  const explicitOwnerByBlock = new Map<string, string>()
  for (const b of blocks) {
    if (b.objectId && objectById.has(b.objectId)) {
      explicitOwnerByBlock.set(b.id, b.objectId)
    }
  }
  const linkClaimantsByBlock = new Map<string, Set<string>>()
  const recordClaimant = (bid: string, oid: string) => {
    const set = linkClaimantsByBlock.get(bid) ?? new Set<string>()
    set.add(oid)
    linkClaimantsByBlock.set(bid, set)
  }
  for (const obj of analysis.structure.objects) {
    const linked = linkedBlocksByObject.get(obj.id)
    if (obj.captionBlockId) recordClaimant(obj.captionBlockId, obj.id)
    for (const bid of linked?.captions ?? []) recordClaimant(bid, obj.id)
    for (const bid of linked?.contents ?? []) recordClaimant(bid, obj.id)
  }

  for (const obj of analysis.structure.objects) {
    const linked = linkedBlocksByObject.get(obj.id)
    const captions: string[] = []
    const contents: string[] = []
    const localSeen = new Set<string>()
    const addUnique = (bucket: string[], bid: string) => {
      if (!spanByBlockId.has(bid) || localSeen.has(bid) || consumedByObject.has(bid)) return
      const pinnedOwner = explicitOwnerByBlock.get(bid)
      if (pinnedOwner) {
        if (pinnedOwner !== obj.id) return
      } else if ((linkClaimantsByBlock.get(bid)?.size ?? 0) > 1) {
        // Ambiguous competing link-only claims from multiple objects: preserve independently (order-independent).
        return
      }
      localSeen.add(bid)
      consumedByObject.add(bid)
      bucket.push(bid)
    }
    if (obj.captionBlockId) addUnique(captions, obj.captionBlockId)
    for (const bid of linked?.captions ?? []) addUnique(captions, bid)
    for (const bid of linked?.contents ?? []) addUnique(contents, bid)
    for (const b of blocksByObjectId.get(obj.id) ?? []) {
      if (b.kind === 'caption') addUnique(captions, b.id)
      else addUnique(contents, b.id)
    }
    captions.sort((a, b) => (ordinalByBlockId.get(a) ?? 0) - (ordinalByBlockId.get(b) ?? 0))
    contents.sort((a, b) => (ordinalByBlockId.get(a) ?? 0) - (ordinalByBlockId.get(b) ?? 0))
    objectBlockIdsByObj.set(obj.id, { captions, contents })
  }

  // Pass 1: Collect paragraph groups globally in O(B) time.
  interface RawParaGroup {
    key: string
    logicalId: string
    idPrefix: string
    blockIds: string[]
    anchorOrdinal: number
    sectionId: string
    heading?: string
  }
  const paraGroupByKey = new Map<string, RawParaGroup>()
  const seenParaLogicalIds = new Set<string>()
  const paraGroups: RawParaGroup[] = []
  const paraGroupByBlockId = new Map<string, RawParaGroup>()
  const orphanObjectBlockIds: string[] = []

  let headingEpoch = 0
  for (let ord = 0; ord < blocks.length; ord++) {
    const block = blocks[ord]
    if (block.kind === 'heading') {
      if (!confirmedHeadingBlockIds || confirmedHeadingBlockIds.has(block.id)) {
        headingEpoch++
        continue
      }
      // Preserve unconfirmed heading blocks (e.g. local subheadings skipped under a reliable outline)
      // as retrievable paragraph units so no text is silently dropped and every uncovered heading span
      // corresponds strictly to a confirmed SectionNode anchor.
    }
    if (consumedByObject.has(block.id)) continue
    if (!spanByBlockId.has(block.id)) continue

    if (block.kind === 'paragraph' || block.kind === 'heading') {
      const hasParaId = block.kind === 'paragraph' && typeof block.paragraphId === 'string' && block.paragraphId.length > 0
      const key = hasParaId ? `${block.paragraphId}@${headingEpoch}` : `B:${block.id}`
      let group = paraGroupByKey.get(key)
      if (!group) {
        const sec = sectionByBlockId.get(block.id) ?? { sectionId: 'S0' }
        const baseLogicalId = hasParaId ? block.paragraphId! : `B:${block.id}`
        const collided = hasParaId && seenParaLogicalIds.has(baseLogicalId)
        const logicalId = collided ? `${baseLogicalId}-e${headingEpoch}` : baseLogicalId
        const idPrefix = hasParaId
          ? (collided ? `u-p-${baseLogicalId}-e${headingEpoch}` : `u-p-${baseLogicalId}`)
          : `u-b-${block.id}`
        seenParaLogicalIds.add(logicalId)
        group = {
          key,
          logicalId,
          idPrefix,
          blockIds: [],
          anchorOrdinal: ord,
          sectionId: sec.sectionId,
          heading: sec.heading ?? sectionHeadingById.get(sec.sectionId),
        }
        paraGroupByKey.set(key, group)
        paraGroups.push(group)
      }
      group.blockIds.push(block.id)
      paraGroupByBlockId.set(block.id, group)
    } else {
      orphanObjectBlockIds.push(block.id)
    }
  }

  // Pass 2: Materialize pending groups for paragraphs, registered objects, and orphan objects.
  const pending: PendingGroup[] = []

  for (const pg of paraGroups) {
    const contributions: BlockContributionInput[] = []
    const mentioned = new Set<string>()
    for (const bid of pg.blockIds) {
      const sp = spanByBlockId.get(bid)
      if (!sp) continue
      contributions.push({ span: sp, sourceStart: sp.start, sourceEnd: sp.end })
      for (const oid of mentionsByBlock.get(bid) ?? []) {
        if (objectById.has(oid)) mentioned.add(oid)
      }
    }
    if (!contributions.length) continue
    pending.push({
      logicalId: pg.logicalId,
      idPrefix: pg.idPrefix,
      kind: 'paragraph',
      mode: 'paragraph',
      anchorBlockId: contributions[0].span.blockId,
      anchorOrdinal: pg.anchorOrdinal,
      physicalSectionId: pg.sectionId,
      sectionId: pg.sectionId,
      heading: pg.heading,
      objectIds: [],
      mentionedObjectIds: [...mentioned],
      contributions,
      sortPrimary: pg.anchorOrdinal,
      sortSub: 0,
    })
  }

  for (const obj of analysis.structure.objects) {
    const members = objectBlockIdsByObj.get(obj.id)
    if (!members) continue
    const orderedBlockIds = [...members.captions, ...members.contents]
    if (!orderedBlockIds.length) continue

    const contributions: BlockContributionInput[] = []
    for (const bid of orderedBlockIds) {
      const sp = spanByBlockId.get(bid)
      if (!sp) continue
      contributions.push({ span: sp, sourceStart: sp.start, sourceEnd: sp.end })
    }
    if (!contributions.length) continue

    const physicalAnchorId = orderedBlockIds.reduce((best, bid) =>
      (ordinalByBlockId.get(bid) ?? 0) < (ordinalByBlockId.get(best) ?? 0) ? bid : best, orderedBlockIds[0])
    const anchorOrdinal = ordinalByBlockId.get(physicalAnchorId) ?? 0
    const physicalSec = sectionByBlockId.get(physicalAnchorId) ?? { sectionId: 'S0' }

    // Semantic ownership derives strictly from verified prose paragraph `mentions` (never non-paragraph blocks).
    const mentionRecords: Array<{ sectionId: string; anchorOrdinal: number; blockId: string }> = []
    for (const fromBlockId of mentionSourcesByObject.get(obj.id) ?? []) {
      const pg = paraGroupByBlockId.get(fromBlockId)
      if (!pg) continue
      mentionRecords.push({ sectionId: pg.sectionId, anchorOrdinal: pg.anchorOrdinal, blockId: fromBlockId })
    }
    mentionRecords.sort((a, b) => a.anchorOrdinal - b.anchorOrdinal || a.blockId.localeCompare(b.blockId))

    const referencedSectionIds: string[] = []
    for (const rec of mentionRecords) {
      if (!referencedSectionIds.includes(rec.sectionId)) referencedSectionIds.push(rec.sectionId)
    }

    const sectionId = referencedSectionIds[0] ?? physicalSec.sectionId
    const heading = sectionHeadingById.get(sectionId) ?? physicalSec.heading
    const label = normalizeObjectLabel(obj.label)
    const hasMentions = mentionRecords.length > 0
    const sortPrimary = hasMentions ? mentionRecords[0].anchorOrdinal : anchorOrdinal
    const sortSub = hasMentions ? 1 : 0

    const mentionedOthers = new Set<string>()
    for (const bid of orderedBlockIds) {
      for (const oid of mentionsByBlock.get(bid) ?? []) {
        if (oid !== obj.id && objectById.has(oid)) mentionedOthers.add(oid)
      }
    }

    pending.push({
      logicalId: `O:${obj.id}`,
      idPrefix: `u-obj-${obj.id}`,
      kind: obj.kind,
      mode: 'object',
      anchorBlockId: contributions[0].span.blockId,
      anchorOrdinal,
      physicalSectionId: physicalSec.sectionId,
      sectionId,
      ...(referencedSectionIds.length ? { referencedSectionIds } : {}),
      heading,
      label,
      objectIds: [obj.id],
      mentionedObjectIds: [...mentionedOthers],
      contributions,
      sortPrimary,
      sortSub,
    })
  }

  for (const bid of orphanObjectBlockIds) {
    const sp = spanByBlockId.get(bid)
    const block = blockById.get(bid)
    if (!sp || !block) continue
    const ord = ordinalByBlockId.get(bid) ?? 0
    const sec = sectionByBlockId.get(bid) ?? { sectionId: 'S0' }
    const mentioned = (mentionsByBlock.get(bid) ?? []).filter(oid => objectById.has(oid))
    pending.push({
      logicalId: `B:${bid}`,
      idPrefix: `u-b-${bid}`,
      kind: unitKindFromBlockKind(block.kind),
      mode: 'object',
      anchorBlockId: bid,
      anchorOrdinal: ord,
      physicalSectionId: sec.sectionId,
      sectionId: sec.sectionId,
      heading: sec.heading ?? sectionHeadingById.get(sec.sectionId),
      objectIds: [],
      mentionedObjectIds: [...new Set(mentioned)],
      contributions: [{ span: sp, sourceStart: sp.start, sourceEnd: sp.end }],
      sortPrimary: ord,
      sortSub: 0,
    })
  }

  pending.sort((a, b) =>
    a.sortPrimary - b.sortPrimary
    || a.sortSub - b.sortSub
    || a.anchorOrdinal - b.anchorOrdinal
    || a.idPrefix.localeCompare(b.idPrefix))

  const units: RetrievalUnit[] = []
  const usedIds = new Set<string>()
  const spanSequence: Array<{
    unit: RetrievalUnit
    blockOrdinal: number
    sourceStart: number
    spanSectionId: string
  }> = []

  for (const item of pending) {
    const chunks = partitionContributions(item.contributions, projection.pages, item.mode, MAX_SAFE_UNIT_CHARS)
    if (!chunks.length) continue
    const siblingUnits: RetrievalUnit[] = []

    for (let partIdx = 0; partIdx < chunks.length; partIdx++) {
      const joined = joinBlockContributions(chunks[partIdx], projection.pages, item.mode)
      if (!joined.sourceSpans.length || !joined.text.trim()) continue

      const baseId = chunks.length > 1 ? `${item.idPrefix}-part${partIdx}` : item.idPrefix
      let id = baseId
      let suffix = 1
      while (usedIds.has(id)) id = `${baseId}-${suffix++}`
      usedIds.add(id)

      const unit: RetrievalUnit = {
        id,
        order: units.length,
        logicalId: item.logicalId,
        ...(chunks.length > 1 ? { partIndex: partIdx } : {}),
        sectionId: item.sectionId,
        ...(item.physicalSectionId !== item.sectionId ? { physicalSectionId: item.physicalSectionId } : {}),
        ...(item.referencedSectionIds?.length ? { referencedSectionIds: item.referencedSectionIds } : {}),
        ...(item.heading ? { heading: item.heading } : {}),
        ...(item.label ? { label: item.label } : {}),
        kind: item.kind,
        anchorBlockId: joined.sourceSpans[0].blockId,
        sourceSpans: joined.sourceSpans,
        text: joined.text,
        objectIds: item.objectIds,
        mentionedObjectIds: item.mentionedObjectIds,
      }
      units.push(unit)
      siblingUnits.push(unit)
      for (const sp of unit.sourceSpans) {
        spanSequence.push({
          unit,
          blockOrdinal: ordinalByBlockId.get(sp.blockId) ?? item.anchorOrdinal,
          sourceStart: sp.sourceStart,
          spanSectionId: sectionByBlockId.get(sp.blockId)?.sectionId ?? item.physicalSectionId,
        })
      }
    }

    for (let s = 0; s < siblingUnits.length; s++) {
      if (s > 0) siblingUnits[s].prevPartId = siblingUnits[s - 1].id
      if (s + 1 < siblingUnits.length) siblingUnits[s].nextPartId = siblingUnits[s + 1].id
    }
  }

  // Derive physical neighbors directly from per-span physical section boundaries so discontinuous
  // logical paragraphs crossing a synthetic section boundary still connect directly to an adjacent formula.
  spanSequence.sort((a, b) => a.blockOrdinal - b.blockOrdinal || a.sourceStart - b.sourceStart || a.unit.order - b.unit.order)
  const firstIdxByUnit = new Map<string, number>()
  const lastIdxByUnit = new Map<string, number>()
  for (let i = 0; i < spanSequence.length; i++) {
    const uid = spanSequence[i].unit.id
    if (!firstIdxByUnit.has(uid)) firstIdxByUnit.set(uid, i)
    lastIdxByUnit.set(uid, i)
  }
  for (const unit of units) {
    const firstIdx = firstIdxByUnit.get(unit.id)
    const lastIdx = lastIdxByUnit.get(unit.id)
    if (firstIdx !== undefined) {
      const startSec = spanSequence[firstIdx].spanSectionId
      let prevIdx = firstIdx - 1
      while (prevIdx >= 0 && spanSequence[prevIdx].unit.id === unit.id) prevIdx--
      if (prevIdx >= 0 && spanSequence[prevIdx].spanSectionId === startSec) {
        unit.physicalPrevId = spanSequence[prevIdx].unit.id
      }
    }
    if (lastIdx !== undefined) {
      const endSec = spanSequence[lastIdx].spanSectionId
      let nextIdx = lastIdx + 1
      while (nextIdx < spanSequence.length && spanSequence[nextIdx].unit.id === unit.id) nextIdx++
      if (nextIdx < spanSequence.length && spanSequence[nextIdx].spanSectionId === endSec) {
        unit.physicalNextId = spanSequence[nextIdx].unit.id
      }
    }
  }

  return units
}
