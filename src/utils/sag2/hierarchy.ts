import type { PdfContentBlock } from '../../types/pdfAnalysis'
import type { PdfAnalysis } from '../../types/pdfAnalysisCache'
import type { PdfOutlineEntry } from '../pdfOutline'
import type { DocumentLexicalIndex } from './lexicalIndex'
import type { RetrievalUnit } from './units'

export type SectionConfidence = 'high' | 'medium' | 'low'

export interface SectionNode {
  id: string
  parentId?: string
  childIds: string[]
  title: string
  headingPath: string[]
  sectionNumber?: string
  /** Half-open ordinal range `[startBlockOrdinal, endBlockOrdinal)` over non-margin blocks. */
  startBlockOrdinal: number
  endBlockOrdinal: number
  startPage: number
  endPage: number
  origin: 'outline' | 'heading' | 'merged' | 'synthetic'
  confidence: SectionConfidence
}

export interface SectionCard {
  sectionId: string
  headingPath: string[]
  pageRange: [number, number]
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
  overallConfidence: SectionConfidence
}

const SECTION_NUM_PREFIX = /^(?:(?:section|sec\.?|chapter|ch\.?)\s+)?(\d+(?:\.\d+)*)\b|^(?:appendix\s+)?([A-Z](?:\.\d+)*)(?=[\s.:：-])/i

function normalizeTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim()
}

export function extractSectionNumber(title: string): string | undefined {
  const match = SECTION_NUM_PREFIX.exec(title.trim())
  const num = (match?.[1] ?? match?.[2] ?? '').trim()
  return num ? num.toUpperCase() : undefined
}

interface FlatOutline {
  title: string
  page: number
  depth: number
  parentIndex: number | null
}

function flattenOutline(entries: PdfOutlineEntry[], depth = 0, parentIndex: number | null = null, out: FlatOutline[] = []): FlatOutline[] {
  for (const entry of entries) {
    if (entry.page === null || !entry.title.trim()) continue
    const idx = out.length
    out.push({ title: entry.title.trim(), page: entry.page, depth, parentIndex })
    flattenOutline(entry.children, depth + 1, idx, out)
  }
  return out
}

function stripSectionPrefix(title: string): string {
  return title.replace(SECTION_NUM_PREFIX, '').trim()
}

function titlesMatch(a: string, b: string): boolean {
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

const STRONG_UNNUMBERED_SECTION = /^(?:abstract|introduction|background|related work|method(?:ology)?|experiments?|results?|discussion|conclusions?|acknowledg(?:e)?ments?|references|appendix(?:\s+[A-Z\d]+)?|limitations?|摘要|引言|相关工作|方法|实验|结果|讨论|结论|致谢|参考文献|附录)$/i

/**
 * Deterministically build a confidence-aware section hierarchy from `PdfAnalysis`
 * (`outline` + `heading` blocks), mapping every non-margin block to a primary section.
 */
export function buildSectionHierarchy(analysis: PdfAnalysis): SectionHierarchy {
  const blocks: PdfContentBlock[] = analysis.structure.blocks.filter(
    block => block.kind !== 'header' && block.kind !== 'footer',
  )
  const sectionByBlockId = new Map<string, { sectionId: string; heading?: string }>()
  if (!blocks.length) {
    return { sections: [], sectionByBlockId, overallConfidence: 'low' }
  }

  const headingOrdinals = blocks
    .map((block, ordinal) => ({ block, ordinal }))
    .filter(({ block }) => block.kind === 'heading' && block.text.trim().length > 0)

  const flatOutline = flattenOutline(analysis.outline)

  interface Anchor {
    ordinal: number
    title: string
    depth: number
    origin: SectionNode['origin']
    confidence: SectionConfidence
  }

  const anchors: Anchor[] = []
  const anchorOrdinals = new Set<number>()
  const usedHeadingOrdinals = new Set<number>()

  // Pre-index first block ordinal per page and headings per page to avoid O(N*M) scans.
  const firstBlockByPage = new Map<number, number>()
  for (let ord = 0; ord < blocks.length; ord++) {
    const p = blocks[ord].page
    if (!firstBlockByPage.has(p)) firstBlockByPage.set(p, ord)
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
    // Prefer exact page match before ±1 page fallback.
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
      anchors.push({
        ordinal: match.ordinal,
        title: entry.title,
        depth: entry.depth,
        origin: 'merged',
        confidence: 'high',
      })
      anchorOrdinals.add(match.ordinal)
    } else {
      const firstOnPage = firstBlockByPage.get(entry.page)
      if (firstOnPage !== undefined && firstOnPage >= minOrdinal && !anchorOrdinals.has(firstOnPage)) {
        minOrdinal = firstOnPage
        anchors.push({
          ordinal: firstOnPage,
          title: entry.title,
          depth: entry.depth,
          origin: 'outline',
          confidence: 'medium',
        })
        anchorOrdinals.add(firstOnPage)
      }
    }
  }

  // 2. Evaluate outline reliability and add unaligned heading blocks conservatively.
  const usableOutlineCount = flatOutline.length
  const outlineCoverage = usableOutlineCount > 0 ? matchedOutlineCount / usableOutlineCount : 0
  const outlineReliable = matchedOutlineCount >= 3 && outlineCoverage >= 0.75
  const existingNumbers = new Set(
    anchors.map(a => extractSectionNumber(a.title)).filter((n): n is string => Boolean(n)),
  )
  const existingTitles = new Set(anchors.map(a => normalizeTitle(stripSectionPrefix(a.title) || a.title)))

  for (const { block, ordinal } of headingOrdinals) {
    if (usedHeadingOrdinals.has(ordinal)) continue
    if (anchorOrdinals.has(ordinal)) continue
    const title = block.text.replace(/\s+/g, ' ').trim().slice(0, 180)
    if (!title || title.length > 120 || /[,;:\-–—(（[]$/.test(title)) continue
    const num = extractSectionNumber(title)
    const isStrongUnnumbered = STRONG_UNNUMBERED_SECTION.test(title)

    if (outlineReliable) {
      const norm = normalizeTitle(stripSectionPrefix(title) || title)
      if (existingTitles.has(norm)) continue
      if (num && existingNumbers.has(num)) continue
      if (!isStrongUnnumbered && !num) continue
    }

    const depth = num ? Math.max(0, num.split('.').length - 1) : 0
    anchors.push({
      ordinal,
      title,
      depth,
      origin: 'heading',
      confidence: (num || isStrongUnnumbered) ? 'medium' : 'low',
    })
    anchorOrdinals.add(ordinal)
    if (num) existingNumbers.add(num)
  }

  anchors.sort((a, b) => a.ordinal - b.ordinal)

  // Deduplicate anchors sharing the same ordinal (prefer higher confidence).
  const deduped: Anchor[] = []
  for (const anchor of anchors) {
    const prev = deduped.at(-1)
    if (prev && prev.ordinal === anchor.ordinal) {
      if (anchor.confidence === 'high' && prev.confidence !== 'high') deduped[deduped.length - 1] = anchor
    } else {
      deduped.push(anchor)
    }
  }

  // 3. Fallback to synthetic contiguous block groups if no usable headings exist.
  if (!deduped.length) {
    const groupSize = Math.max(8, Math.ceil(blocks.length / Math.max(1, Math.min(10, Math.ceil(blocks.length / 10)))))
    const sections: SectionNode[] = []
    for (let start = 0; start < blocks.length; start += groupSize) {
      const end = Math.min(blocks.length, start + groupSize)
      const id = `S${sections.length}`
      const startPage = blocks[start].page
      const endPage = blocks[end - 1].page
      const title = startPage === endPage ? `第 ${startPage + 1} 页` : `第 ${startPage + 1}-${endPage + 1} 页`
      sections.push({
        id,
        childIds: [],
        title,
        headingPath: [title],
        startBlockOrdinal: start,
        endBlockOrdinal: end,
        startPage,
        endPage,
        origin: 'synthetic',
        confidence: 'low',
      })
      for (let k = start; k < end; k++) {
        sectionByBlockId.set(blocks[k].id, { sectionId: id, heading: title })
      }
    }
    return { sections, sectionByBlockId, overallConfidence: 'low' }
  }

  // Ensure leading content before the first heading has an opening section.
  if (deduped[0].ordinal > 0) {
    deduped.unshift({
      ordinal: 0,
      title: '开篇与摘要',
      depth: 0,
      origin: 'synthetic',
      confidence: 'medium',
    })
  }

  // 4. Build SectionNode list with parent-child links via depth stack.
  const sections: SectionNode[] = []
  const stack: Array<{ index: number; depth: number }> = []

  for (let idx = 0; idx < deduped.length; idx++) {
    const anchor = deduped[idx]
    const nextOrdinal = idx + 1 < deduped.length ? deduped[idx + 1].ordinal : blocks.length
    if (nextOrdinal <= anchor.ordinal) continue

    while (stack.length && stack.at(-1)!.depth >= anchor.depth) stack.pop()
    const parent = stack.length ? sections[stack.at(-1)!.index] : undefined
    const id = `S${sections.length}`
    const headingPath = parent ? [...parent.headingPath, anchor.title] : [anchor.title]
    const sectionNumber = extractSectionNumber(anchor.title)

    const node: SectionNode = {
      id,
      ...(parent ? { parentId: parent.id } : {}),
      childIds: [],
      title: anchor.title,
      headingPath,
      ...(sectionNumber ? { sectionNumber } : {}),
      startBlockOrdinal: anchor.ordinal,
      endBlockOrdinal: nextOrdinal,
      startPage: blocks[anchor.ordinal].page,
      endPage: blocks[nextOrdinal - 1].page,
      origin: anchor.origin,
      confidence: anchor.confidence,
    }
    if (parent) parent.childIds.push(id)
    stack.push({ index: sections.length, depth: anchor.depth })
    sections.push(node)

    const headingLabel = headingPath.join(' > ').slice(0, 200)
    for (let k = anchor.ordinal; k < nextOrdinal; k++) {
      sectionByBlockId.set(blocks[k].id, { sectionId: id, heading: headingLabel })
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

  return { sections, sectionByBlockId, overallConfidence }
}

function pickRepresentativeSnippets(units: readonly RetrievalUnit[], leadText: string): string[] {
  const candidates: Array<{ text: string; score: number }> = []
  for (const unit of units) {
    for (const rawSentence of unit.text.split(/(?<=[.!?。！？])\s+|\n+/)) {
      const sentence = rawSentence.trim()
      if (sentence.length < 30 || sentence.length > 220) continue
      if (leadText && leadText.includes(sentence.slice(0, 40))) continue
      let score = 0
      if (/\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\b/.test(sentence)) score += 2
      if (/\b(?:fig(?:ure)?|table|eq(?:uation)?)\b|图\s*\d|表\s*\d/i.test(sentence)) score += 2
      if (/\b[A-Z]{2,}[A-Za-z0-9-]*\b/.test(sentence)) score += 1
      if (/\b(?:propose|achieve|outperform|limitation|ablation|result|conclude)\b|提出|优于|局限|消融|结论/i.test(sentence)) score += 2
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

/** Build compact, zero-LLM `SectionCard`s for coarse section routing. */
export function buildSectionCards(
  sections: readonly SectionNode[],
  units: readonly RetrievalUnit[],
  analysis: PdfAnalysis,
  lexicalIndex: DocumentLexicalIndex,
): SectionCard[] {
  const unitIndicesBySection = new Map<string, number[]>()
  for (let i = 0; i < units.length; i++) {
    const sid = units[i].sectionId
    const list = unitIndicesBySection.get(sid) ?? []
    list.push(i)
    unitIndicesBySection.set(sid, list)
  }

  const objectById = new Map(analysis.structure.objects.map(o => [o.id, o]))
  const sectionById = new Map(sections.map(s => [s.id, s]))

  return sections.map(section => {
    const indices = unitIndicesBySection.get(section.id) ?? []
    const secUnits = indices.map(i => units[i])
    const leadUnit = secUnits.find(u => u.kind === 'paragraph' && u.text.trim().length > 20) ?? secUnits[0]
    const leadSnippet = leadUnit ? leadUnit.text.replace(/\s+/g, ' ').trim().slice(0, 180) : ''
    const representativeSnippets = pickRepresentativeSnippets(secUnits, leadSnippet)
    const topKeywords = lexicalIndex.topDistinctiveTerms(indices, 6)

    const objectLabels = new Set<string>()
    for (const unit of secUnits) {
      for (const objId of [...unit.objectIds, ...unit.mentionedObjectIds]) {
        const obj = objectById.get(objId)
        if (obj?.label) objectLabels.add(obj.label)
      }
    }

    const childHeadings = section.childIds
      .map(id => sectionById.get(id)?.title)
      .filter((t): t is string => !!t)
      .slice(0, 6)

    return {
      sectionId: section.id,
      headingPath: section.headingPath,
      pageRange: [section.startPage, section.endPage],
      leadSnippet,
      representativeSnippets,
      topKeywords,
      objectLabels: [...objectLabels].slice(0, 8),
      childHeadings,
      confidence: section.confidence,
    }
  })
}

/** Resolve explicit section numbers / appendix letters (e.g. `4.3`, `A`) to section IDs. */
export function matchSectionReferences(sections: readonly SectionNode[], refs: readonly string[]): string[] {
  if (!refs.length) return []
  const wanted = new Set(refs.map(r => r.toUpperCase()))
  const matched: string[] = []
  for (const section of sections) {
    if (section.sectionNumber) {
      if (wanted.has(section.sectionNumber.toUpperCase())) matched.push(section.id)
      continue
    }
    const trimmed = section.title.trim().toUpperCase()
    for (const ref of wanted) {
      const escaped = ref.replace(/\./g, '\\.')
      if (new RegExp(`^(?:(?:APPENDIX|APP\\.?|SECTION|SEC\\.?|CHAPTER|CH\\.?)\\s+)?${escaped}(?:[\\s.:：-]|$)`).test(trimmed)) {
        matched.push(section.id)
        break
      }
    }
  }
  return matched
}
