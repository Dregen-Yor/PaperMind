import type { PdfContentBlock } from '../../types/pdfAnalysis'
import type { PdfAnalysis } from '../../types/pdfAnalysisCache'
import type { PdfOutlineEntry } from '../pdfOutline'
import type { DocumentLexicalIndex } from './lexicalIndex'
import {
  extractSectionNumber, formatHeadingPath, isNumericAncestor, matchSectionReferences,
  parentSectionNumber, stripSectionPrefix,
} from './sectionRefs'
import { normalizeObjectLabel, type RetrievalUnit } from './units'

export { extractSectionNumber, formatHeadingPath, matchSectionReferences }

export const MAX_CANONICAL_HEADING_CHARS = 400
export const MAX_HEADING_DEPTH = 32

export type SectionConfidence = 'high' | 'medium' | 'low'

export interface SectionNode {
  id: string
  parentId?: string
  childIds: string[]
  title: string
  headingPath: string[]
  sectionNumber?: string
  /** Canonical physical heading block ID when this section is anchored by a confirmed body heading (`heading` | `merged`). */
  anchorBlockId?: string
  /** Half-open ordinal range `[startBlockOrdinal, endBlockOrdinal)` over non-margin blocks. */
  startBlockOrdinal: number
  endBlockOrdinal: number
  origin: 'outline' | 'heading' | 'merged' | 'synthetic'
  confidence: SectionConfidence
}

export interface SectionCard {
  sectionId: string
  headingPath: string[]
  leadSnippet: string
  representativeSnippets: string[]
  topKeywords: string[]
  objectLabels: string[]
  childHeadings: string[]
  confidence: SectionConfidence
}

export interface SectionHierarchy {
  sections: SectionNode[]
  sectionByBlockId: Map<string, { sectionId: string; heading?: string }>
  sectionHeadingById: Map<string, string>
  confirmedHeadingBlockIds: Set<string>
  overallConfidence: SectionConfidence
}

function normalizeTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim()
}

export function clampHeadingTitle(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= MAX_CANONICAL_HEADING_CHARS) return clean
  let end = MAX_CANONICAL_HEADING_CHARS
  if (end > 0 && /[\uD800-\uDBFF]/.test(clean[end - 1])) end--
  return clean.slice(0, end).trimEnd()
}

interface FlatOutline {
  title: string
  page: number
  depth: number
  parentIndex: number | null
}

function flattenOutline(
  entries: PdfOutlineEntry[],
  depth = 0,
  parentIndex: number | null = null,
  out: FlatOutline[] = [],
): FlatOutline[] {
  for (const entry of entries) {
    const title = clampHeadingTitle(entry.title)
    if (entry.page === null || !title) continue
    const idx = out.length
    out.push({ title, page: entry.page, depth: Math.min(depth, MAX_HEADING_DEPTH - 1), parentIndex })
    flattenOutline(entry.children, depth + 1, idx, out)
  }
  return out
}

export function titlesMatch(a: string, b: string): boolean {
  const numA = extractSectionNumber(a)
  const numB = extractSectionNumber(b)
  // Reject conflicting explicit section numbers (e.g. "2.1 Results" vs "3.1 Results").
  if (numA && numB && numA !== numB) return false

  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (!na || !nb) return false
  if (na === nb) return true

  const sa = normalizeTitle(stripSectionPrefix(a))
  const sb = normalizeTitle(stripSectionPrefix(b))
  if (sa && sb && sa === sb) return true

  // Bounded token-aware match so short titles like "Attention" never match "Multi-Head Attention".
  const tokensA = (sa || na).split(' ').filter(Boolean)
  const tokensB = (sb || nb).split(' ').filter(Boolean)
  if (tokensA.length === 0 || tokensB.length === 0) return false
  const shorter = tokensA.length <= tokensB.length ? tokensA : tokensB
  const longer = tokensA.length <= tokensB.length ? tokensB : tokensA
  if (shorter.length < 2) return false
  if (longer.length > shorter.length + 2) return false
  const longerSet = new Set(longer)
  let shared = 0
  for (const t of shorter) if (longerSet.has(t)) shared++
  return shared === shorter.length && shared / longer.length >= 0.75
}

const STRONG_UNNUMBERED_SECTION = /^(?:abstract|introduction|background|related work|method(?:ology)?|experiments?|results?|discussion|conclusions?|acknowledg(?:e)?ments?|references|bibliography|broader impact|ethics statement|supplementary(?: material)?|appendix(?:\s+[A-Z\d]+)?|limitations?|摘要|引言|相关工作|方法|实验|结果|讨论|结论|致谢|参考文献|附录)$/i
const TERMINAL_UNNUMBERED_BOUNDARY = /^(?:references|bibliography|acknowledg(?:e)?ments?|参考文献|致谢)$/i

/**
 * Pick the canonical verbatim title when aligning an outline bookmark with a body heading block.
 * Preserves verbatim body numbering/text whenever the matched body heading is well-formed.
 */
function resolveMergedTitle(outlineTitle: string, bodyBlockText: string): string {
  const cleanBody = clampHeadingTitle(bodyBlockText)
  const cleanOutline = clampHeadingTitle(outlineTitle)
  if (!cleanBody) return cleanOutline

  const bodyNum = extractSectionNumber(cleanBody)
  const outlineNum = extractSectionNumber(cleanOutline)
  if (bodyNum && !outlineNum) return cleanBody
  if (outlineNum && !bodyNum) return cleanOutline
  return cleanBody
}

/**
 * Deterministically build a confidence-aware, verbatim-preserving section hierarchy from
 * `PdfAnalysis` (`outline` + `heading` blocks), mapping every non-margin block to a section.
 */
export function buildSectionHierarchy(analysis: PdfAnalysis): SectionHierarchy {
  // Align strictly with `projectPdfText` so block ordinals match projected `spansByPage` 1:1.
  const blocks: PdfContentBlock[] = analysis.structure.blocks.filter(
    block => block.kind !== 'header'
      && block.kind !== 'footer'
      && Number.isInteger(block.page)
      && block.page >= 0
      && block.page < analysis.pageCount
      && block.text.trim().length > 0,
  )
  const sectionByBlockId = new Map<string, { sectionId: string; heading?: string }>()
  const sectionHeadingById = new Map<string, string>()
  const confirmedHeadingBlockIds = new Set<string>()

  if (!blocks.length) {
    return { sections: [], sectionByBlockId, sectionHeadingById, confirmedHeadingBlockIds, overallConfidence: 'low' }
  }

  const headingOrdinals = blocks
    .map((block, ordinal) => ({ block, ordinal }))
    .filter(({ block }) => block.kind === 'heading' && block.text.trim().length > 0)

  const flatOutline = flattenOutline(analysis.outline)

  interface Anchor {
    ordinal: number
    blockId?: string
    title: string
    depth: number
    origin: SectionNode['origin']
    confidence: SectionConfidence
  }

  const anchors: Anchor[] = []
  const anchorByOrdinal = new Map<number, Anchor>()
  const usedHeadingOrdinals = new Set<number>()

  const firstBlockByPage = new Map<number, number>()
  for (let ord = 0; ord < blocks.length; ord++) {
    const b = blocks[ord]
    if (!firstBlockByPage.has(b.page)) firstBlockByPage.set(b.page, ord)
  }
  const headingsByPage = new Map<number, Array<{ block: PdfContentBlock; ordinal: number }>>()
  for (const item of headingOrdinals) {
    const list = headingsByPage.get(item.block.page) ?? []
    list.push(item)
    headingsByPage.set(item.block.page, list)
  }

  // 1. Align native outline entries monotonically against heading blocks on matching pages.
  let minOrdinal = 0
  let matchedOutlineCount = 0
  for (const entry of flatOutline) {
    let match: { block: PdfContentBlock; ordinal: number } | undefined
    for (const candidatePage of [entry.page, entry.page - 1, entry.page + 1]) {
      const pageHeadings = headingsByPage.get(candidatePage)
      if (!pageHeadings) continue
      match = pageHeadings.find(({ block, ordinal }) =>
        ordinal >= minOrdinal
        && !usedHeadingOrdinals.has(ordinal)
        && titlesMatch(block.text, entry.title))
      if (match) break
    }
    if (match) {
      usedHeadingOrdinals.add(match.ordinal)
      minOrdinal = match.ordinal + 1
      matchedOutlineCount++
      const title = resolveMergedTitle(entry.title, match.block.text)
      const anchor: Anchor = {
        ordinal: match.ordinal,
        blockId: match.block.id,
        title,
        depth: entry.depth,
        origin: 'merged',
        confidence: 'high',
      }
      anchors.push(anchor)
      anchorByOrdinal.set(match.ordinal, anchor)
      confirmedHeadingBlockIds.add(match.block.id)
    } else {
      // Only place an unmatched outline entry as a page-level fallback when that page has NO body
      // headings at all; never wedge an unmatched bookmark between a body heading and its own prose,
      // and never advance `minOrdinal` past genuine body headings on the same page.
      const pageHasHeadings = (headingsByPage.get(entry.page)?.length ?? 0) > 0
      const fallbackOrdinal = !pageHasHeadings ? firstBlockByPage.get(entry.page) : undefined
      if (fallbackOrdinal !== undefined && fallbackOrdinal >= minOrdinal && !anchorByOrdinal.has(fallbackOrdinal)) {
        minOrdinal = fallbackOrdinal
        const anchor: Anchor = {
          ordinal: fallbackOrdinal,
          title: clampHeadingTitle(entry.title),
          depth: entry.depth,
          origin: 'outline',
          confidence: 'medium',
        }
        anchors.push(anchor)
        anchorByOrdinal.set(fallbackOrdinal, anchor)
      }
    }
  }

  // 2. Evaluate outline reliability and add unaligned body heading blocks.
  const usableOutlineCount = flatOutline.length
  const outlineCoverage = usableOutlineCount > 0 ? matchedOutlineCount / usableOutlineCount : 0
  const outlineReliable = matchedOutlineCount >= 3 && outlineCoverage >= 0.75
  const existingNumbers = new Set(
    anchors.map(a => extractSectionNumber(a.title)).filter((n): n is string => Boolean(n)),
  )
  const existingUnnumberedTitles = new Set(
    anchors
      .filter(a => !extractSectionNumber(a.title))
      .map(a => normalizeTitle(stripSectionPrefix(a.title) || a.title)),
  )

  for (const { block, ordinal } of headingOrdinals) {
    if (usedHeadingOrdinals.has(ordinal)) continue
    const title = clampHeadingTitle(block.text)
    if (!title || title.length > 180 || /[,;:\-–—(（[]$/.test(title)) continue
    const num = extractSectionNumber(title)
    const isStrongUnnumbered = STRONG_UNNUMBERED_SECTION.test(title)

    const existingAtOrdinal = anchorByOrdinal.get(ordinal)
    if (existingAtOrdinal) {
      // Allow a confirmed numbered or strong body heading to displace an unmatched outline fallback on the same ordinal.
      if (existingAtOrdinal.origin !== 'outline' || (!num && !isStrongUnnumbered)) continue
      const idx = anchors.indexOf(existingAtOrdinal)
      if (idx >= 0) anchors.splice(idx, 1)
      anchorByOrdinal.delete(ordinal)
    } else if (outlineReliable) {
      if (num) {
        if (existingNumbers.has(num)) continue
      } else {
        const norm = normalizeTitle(title)
        if (!isStrongUnnumbered || existingUnnumberedTitles.has(norm)) continue
      }
    }

    const depth = num ? Math.min(MAX_HEADING_DEPTH - 1, Math.max(0, num.split('.').length - 1)) : 0
    const anchor: Anchor = {
      ordinal,
      blockId: block.id,
      title,
      depth,
      origin: 'heading',
      confidence: (num || isStrongUnnumbered) ? 'medium' : 'low',
    }
    anchors.push(anchor)
    anchorByOrdinal.set(ordinal, anchor)
    confirmedHeadingBlockIds.add(block.id)
    if (num) existingNumbers.add(num)
    else existingUnnumberedTitles.add(normalizeTitle(title))
  }

  anchors.sort((a, b) => a.ordinal - b.ordinal)

  // Deduplicate anchors sharing the same ordinal (prefer merged/body heading over outline fallback).
  const deduped: Anchor[] = []
  for (const anchor of anchors) {
    const prev = deduped.at(-1)
    if (prev && prev.ordinal === anchor.ordinal) {
      const rank = (a: Anchor) => (a.origin === 'merged' ? 3 : a.origin === 'heading' ? 2 : 1)
      if (rank(anchor) > rank(prev)) deduped[deduped.length - 1] = anchor
    } else {
      deduped.push(anchor)
    }
  }

  // 3. Fallback to page-free synthetic logical groups if no usable headings exist.
  if (!deduped.length) {
    const groupSize = Math.max(8, Math.ceil(blocks.length / Math.max(1, Math.min(10, Math.ceil(blocks.length / 10)))))
    const sections: SectionNode[] = []
    for (let start = 0; start < blocks.length; start += groupSize) {
      const end = Math.min(blocks.length, start + groupSize)
      const id = `S${sections.length}`
      const title = `文档部分 ${sections.length + 1}`
      sections.push({
        id,
        childIds: [],
        title,
        headingPath: [title],
        startBlockOrdinal: start,
        endBlockOrdinal: end,
        origin: 'synthetic',
        confidence: 'low',
      })
      sectionHeadingById.set(id, title)
      for (let k = start; k < end; k++) {
        sectionByBlockId.set(blocks[k].id, { sectionId: id, heading: title })
      }
    }
    return { sections, sectionByBlockId, sectionHeadingById, confirmedHeadingBlockIds, overallConfidence: 'low' }
  }

  // Ensure leading content before the first heading has a page-free opening section.
  if (deduped[0].ordinal > 0) {
    deduped.unshift({
      ordinal: 0,
      title: '开篇与摘要',
      depth: 0,
      origin: 'synthetic',
      confidence: 'medium',
    })
  }

  // 4. Build SectionNode list with parent-child links, reconciling flattened bookmark depths
  //    against compatible numeric section ancestry (e.g. "4 Experiments" -> "4.4 Results")
  //    while preserving numeric ancestry across unnumbered body subheadings ("4 Experiments" -> "Experimental Setup" -> "4.1 Results").
  interface StackEntry {
    index: number
    depth: number
    sectionNumber?: string
  }
  const sections: SectionNode[] = []
  const stack: StackEntry[] = []
  const numericStack: Array<StackEntry & { sectionNumber: string }> = []

  for (let idx = 0; idx < deduped.length; idx++) {
    const anchor = deduped[idx]
    const nextOrdinal = idx + 1 < deduped.length ? deduped[idx + 1].ordinal : blocks.length
    if (nextOrdinal <= anchor.ordinal) continue

    const sectionNumber = extractSectionNumber(anchor.title)
    const numParent = parentSectionNumber(sectionNumber)

    let effectiveDepth = anchor.depth
    if (sectionNumber) {
      if (numParent) {
        // Search BOTH `stack` and persistent `numericStack` for the MOST SPECIFIC compatible numeric ancestor
        // (prioritizing exact `parentSectionNumber` match, then longest numeric ancestor prefix).
        // This handles partially nested outlines like `4 Experiments -> [4.1 Training, Results]` followed by `4.1.1 Accuracy`.
        const specificityScore = (candidateNum: string | undefined): number => {
          if (!candidateNum) return -1
          if (candidateNum === numParent) return 10_000 + candidateNum.length
          if (isNumericAncestor(candidateNum, sectionNumber)) return candidateNum.length
          return -1
        }
        let bestStackIdx = -1
        let bestStackScore = -1
        for (let s = stack.length - 1; s >= 0; s--) {
          const score = specificityScore(stack[s].sectionNumber)
          if (score > bestStackScore) {
            bestStackScore = score
            bestStackIdx = s
          }
        }
        let bestNumIdx = -1
        let bestNumScore = -1
        for (let s = numericStack.length - 1; s >= 0; s--) {
          const score = specificityScore(numericStack[s].sectionNumber)
          if (score > bestNumScore) {
            bestNumScore = score
            bestNumIdx = s
          }
        }
        if (bestStackScore >= 0 && bestStackScore >= bestNumScore) {
          stack.length = bestStackIdx + 1
          effectiveDepth = Math.min(MAX_HEADING_DEPTH - 1, stack[bestStackIdx].depth + 1)
        } else if (bestNumScore >= 0) {
          stack.length = 0
          for (let k = 0; k <= bestNumIdx; k++) stack.push(numericStack[k])
          effectiveDepth = Math.min(MAX_HEADING_DEPTH - 1, numericStack[bestNumIdx].depth + 1)
        } else {
          // Never attach a subsection (e.g. `4.4`) under an unrelated numbered chapter or an
          // unnumbered heading inside an unrelated numbered chapter.
          stack.length = 0
          numericStack.length = 0
          effectiveDepth = 0
        }
      } else {
        // Top-level numbered section (e.g. `1 Intro`, `4 Results`, `A. Proofs`, `附录1`):
        // Respect original depth (depth 0 clears prior sections like `Abstract` or `3 Training -> Optimization`),
        // never leave ANY incompatible numbered ancestor anywhere below it, and reset numericStack.
        while (stack.length && stack.at(-1)!.depth >= effectiveDepth) stack.pop()
        const incompatibleIdx = stack.findIndex(
          entry => entry.sectionNumber !== undefined && !isNumericAncestor(entry.sectionNumber, sectionNumber),
        )
        if (incompatibleIdx >= 0) {
          stack.length = incompatibleIdx
        }
        if (effectiveDepth === 0) {
          stack.length = 0
        }
        numericStack.length = 0
      }
    } else {
      const isStrongTopLevel = STRONG_UNNUMBERED_SECTION.test(anchor.title)
      const isTerminalBoundary = TERMINAL_UNNUMBERED_BOUNDARY.test(anchor.title)
      if (anchor.origin === 'heading' && !isStrongTopLevel && effectiveDepth === 0 && numericStack.length > 0) {
        // Unnumbered body subheading (e.g. `Experimental Setup`) inside an active numbered chapter without an outline:
        // keep consecutive unnumbered subheadings as siblings under the active numbered parent instead of wiping ancestry.
        while (stack.length && stack.at(-1)!.sectionNumber === undefined) stack.pop()
        if (!stack.length) {
          for (const entry of numericStack) stack.push(entry)
        }
        effectiveDepth = Math.min(MAX_HEADING_DEPTH - 1, stack.at(-1)!.depth + 1)
      } else {
        while (stack.length && stack.at(-1)!.depth >= effectiveDepth) stack.pop()
        // Only terminal back-matter boundaries (`References`, `Bibliography`, `Acknowledgements`) erase numeric ancestry;
        // mid-body unnumbered headings (including `Results` / `Method` / `Discussion`) preserve numericStack so
        // subsequent compatible subsections (`4.1 Main findings`) still attach to `4 Experiments`.
        if (isTerminalBoundary && effectiveDepth === 0) {
          numericStack.length = 0
        }
      }
    }
    while (stack.length >= MAX_HEADING_DEPTH) stack.pop()

    const parent = stack.length ? sections[stack.at(-1)!.index] : undefined
    const id = `S${sections.length}`
    const headingPath = parent ? [...parent.headingPath, anchor.title] : [anchor.title]

    const node: SectionNode = {
      id,
      ...(parent ? { parentId: parent.id } : {}),
      childIds: [],
      title: anchor.title,
      headingPath,
      ...(sectionNumber ? { sectionNumber } : {}),
      ...(anchor.blockId ? { anchorBlockId: anchor.blockId } : {}),
      startBlockOrdinal: anchor.ordinal,
      endBlockOrdinal: nextOrdinal,
      origin: anchor.origin,
      confidence: anchor.confidence,
    }
    if (parent) parent.childIds.push(id)
    const entry: StackEntry = { index: sections.length, depth: effectiveDepth, sectionNumber }
    stack.push(entry)
    if (sectionNumber) {
      while (numericStack.length && !isNumericAncestor(numericStack.at(-1)!.sectionNumber, sectionNumber)) {
        numericStack.pop()
      }
      numericStack.push({ ...entry, sectionNumber })
    }
    sections.push(node)

    const fullHeading = formatHeadingPath(headingPath)
    sectionHeadingById.set(id, fullHeading)
    for (let k = anchor.ordinal; k < nextOrdinal; k++) {
      sectionByBlockId.set(blocks[k].id, { sectionId: id, heading: fullHeading })
    }
  }

  const highCount = sections.filter(s => s.confidence === 'high').length
  const mediumCount = sections.filter(s => s.confidence === 'medium').length
  const overallConfidence: SectionConfidence = outlineReliable
    ? 'high'
    : (usableOutlineCount === 0 && highCount >= 2)
      ? 'high'
      : (highCount + mediumCount >= Math.max(2, Math.ceil(sections.length * 0.4)))
        ? 'medium'
        : 'low'

  return { sections, sectionByBlockId, sectionHeadingById, confirmedHeadingBlockIds, overallConfidence }
}

function pickRepresentativeSnippets(bodyUnits: readonly RetrievalUnit[], leadText: string): string[] {
  const candidates: Array<{ text: string; score: number }> = []
  for (const unit of bodyUnits) {
    for (const rawSentence of unit.text.split(/(?<=[.!?。！？])\s+|\n+/)) {
      const sentence = rawSentence.replace(/\s+/g, ' ').trim()
      if (sentence.length < 30 || sentence.length > 220) continue
      if (leadText && leadText.includes(sentence.slice(0, 40))) continue
      let score = 0
      if (/\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\b/.test(sentence)) score += 2
      if (/\b[A-Z]{2,}[A-Za-z0-9-]*\b/.test(sentence)) score += 1
      if (/\b(?:propose|achieve|outperform|limitation|ablation|result|conclude|demonstrate|crucial|improve|find)\b|提出|优于|局限|消融|结论|表明|提升/i.test(sentence)) score += 2
      if (score > 0) candidates.push({ text: sentence, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  const picked: string[] = []
  for (const c of candidates) {
    if (picked.length >= 2) break
    if (!picked.some(p => p.slice(0, 30) === c.text.slice(0, 30))) picked.push(c.text)
  }
  return picked
}

/**
 * Build compact, page-free, zero-LLM `SectionCard`s for coarse section routing.
 * Lead snippets, representative snippets, and keywords are strictly derived from each
 * section's own body paragraphs so floating figures/tables never hijack section cards.
 */
export function buildSectionCards(
  sections: readonly SectionNode[],
  units: readonly RetrievalUnit[],
  analysis: PdfAnalysis,
  lexicalIndex: DocumentLexicalIndex,
): SectionCard[] {
  const bodyIndicesBySection = new Map<string, number[]>()
  const objectLabelsBySection = new Map<string, Set<string>>()

  const addObjectLabel = (sectionId: string, label: string) => {
    const set = objectLabelsBySection.get(sectionId) ?? new Set<string>()
    set.add(label)
    objectLabelsBySection.set(sectionId, set)
  }

  const objectById = new Map(analysis.structure.objects.map(o => [o.id, o]))

  for (let i = 0; i < units.length; i++) {
    const unit = units[i]
    if (unit.kind === 'paragraph') {
      const list = bodyIndicesBySection.get(unit.sectionId) ?? []
      list.push(i)
      bodyIndicesBySection.set(unit.sectionId, list)
      for (const oid of unit.mentionedObjectIds) {
        const label = normalizeObjectLabel(objectById.get(oid)?.label)
        if (label) addObjectLabel(unit.sectionId, label)
      }
    } else if (unit.label) {
      addObjectLabel(unit.sectionId, unit.label)
      for (const refSecId of unit.referencedSectionIds ?? []) {
        addObjectLabel(refSecId, unit.label)
      }
    }
  }

  const sectionById = new Map(sections.map(s => [s.id, s]))

  return sections.map(section => {
    const bodyIndices = bodyIndicesBySection.get(section.id) ?? []
    const bodyUnits = bodyIndices.map(i => units[i])
    const leadUnit = bodyUnits.find(u => u.text.trim().length > 20) ?? bodyUnits[0]
    const leadSnippet = leadUnit ? leadUnit.text.replace(/\s+/g, ' ').trim().slice(0, 180) : ''
    const representativeSnippets = pickRepresentativeSnippets(bodyUnits, leadSnippet)
    const topKeywords = lexicalIndex.topDistinctiveTerms(bodyIndices, 6)
    const objectLabels = [...(objectLabelsBySection.get(section.id) ?? [])].slice(0, 8)
    const childHeadings = section.childIds
      .map(id => sectionById.get(id)?.title)
      .filter((t): t is string => !!t)
      .slice(0, 10)

    return {
      sectionId: section.id,
      headingPath: section.headingPath,
      leadSnippet,
      representativeSnippets,
      topKeywords,
      objectLabels,
      childHeadings,
      confidence: section.confidence,
    }
  })
}
