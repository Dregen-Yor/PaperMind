import type { PdfBox } from '../../types/pdfAnalysis'
import { CONTEXT_GROUP_SEPARATOR } from '../contextTrace'
import { splitEvidenceSentences } from './citations'
import type { CandidateOrigin } from './diagnostics'

export interface EvidenceCandidate {
  documentId: string
  paperLabel?: string
  unitId: string
  page: number
  start: number
  end: number
  text: string
  heading?: string
  region?: PdfBox
  spans?: Array<{ start: number; end: number; box: PdfBox }>
  /** Higher is more relevant (from decision backend or rank fusion). */
  score: number
  /** True when added via local structural expansion rather than direct decision selection. */
  expanded?: boolean
  origins?: CandidateOrigin[]
}

export interface PackedPaperEvidence {
  documentId: string
  paperLabel?: string
  items: EvidenceCandidate[]
  truncated: boolean
}

const CITATION_OVERHEAD_PER_SENTENCE = 12
const PAGE_HEADER_OVERHEAD = 16

function estimateRenderedChars(item: EvidenceCandidate): number {
  const sentences = splitEvidenceSentences(item.text)
  if (!sentences.length) return 0
  return PAGE_HEADER_OVERHEAD
    + sentences.reduce((sum, quote) => sum + quote.length + CITATION_OVERHEAD_PER_SENTENCE, 0)
    + CONTEXT_GROUP_SEPARATOR.length
}

/**
 * Deduplicate, check citation eligibility, and pack multi-paper evidence within
 * `maxContextChars` using a two-stage coverage-aware policy:
 *   1. Reserve at least one primary citable unit per contributing paper when budget allows.
 *   2. Fill remaining budget by marginal value (primary units before optional expansions).
 *   3. Restore original paper order and reading order `(page, start)` per paper.
 */
export function packEvidenceAcrossPapers(
  papers: readonly { documentId: string; paperLabel?: string }[],
  candidatesByPaper: readonly EvidenceCandidate[][],
  maxContextChars?: number,
): { packed: PackedPaperEvidence[]; truncated: boolean } {
  const budget = maxContextChars ?? Number.POSITIVE_INFINITY
  const perPaperEligible: EvidenceCandidate[][] = papers.map((paper, index) => {
    const seen = new Set<string>()
    const kept: EvidenceCandidate[] = []
    for (const item of candidatesByPaper[index] ?? []) {
      const key = `${item.documentId}:${item.page}:${item.start}:${item.end}`
      if (seen.has(key)) continue
      if (!splitEvidenceSentences(item.text).length) continue
      seen.add(key)
      kept.push({ ...item, paperLabel: item.paperLabel ?? paper.paperLabel })
    }
    return kept.sort((a, b) => Number(!!a.expanded) - Number(!!b.expanded) || b.score - a.score || a.page - b.page || a.start - b.start)
  })

  const chosenByPaper: EvidenceCandidate[][] = papers.map(() => [])
  const chosenKeys = new Set<string>()
  let usedChars = 0
  let totalEligible = 0

  for (const list of perPaperEligible) totalEligible += list.length

  const itemCost = (paperIndex: number, item: EvidenceCandidate): number => {
    const labelOverhead = chosenByPaper[paperIndex].length === 0 && item.paperLabel
      ? item.paperLabel.length + 12 + CONTEXT_GROUP_SEPARATOR.length
      : 0
    return estimateRenderedChars(item) + labelOverhead
  }

  const tryAdd = (paperIndex: number, item: EvidenceCandidate): boolean => {
    const key = `${item.documentId}:${item.unitId}`
    if (chosenKeys.has(key)) return false
    const cost = itemCost(paperIndex, item)
    if (usedChars + cost > budget) return false
    chosenKeys.add(key)
    chosenByPaper[paperIndex].push(item)
    usedChars += cost
    return true
  }

  // Pass 1: reserve budget so every contributing paper gets at least one primary unit when feasible.
  const minCostByPaper = perPaperEligible.map((list, i) => {
    if (!list.length) return 0
    return Math.min(...list.map(item => itemCost(i, item)))
  })
  let remainingReserve = minCostByPaper.reduce((sum, c) => sum + c, 0)
  for (let i = 0; i < perPaperEligible.length; i++) {
    const list = perPaperEligible[i]
    if (!list.length) continue
    remainingReserve -= minCostByPaper[i]
    const maxAllowed = budget - usedChars - remainingReserve
    const bestFitting = list.find(item => itemCost(i, item) <= maxAllowed)
      ?? list.reduce((cheapest, item) => (itemCost(i, item) < itemCost(i, cheapest) ? item : cheapest), list[0])
    tryAdd(i, bestFitting)
  }

  // Pass 2: allocate remaining budget globally — primary selections first, optional expansions second.
  const remaining: Array<{ paperIndex: number; item: EvidenceCandidate }> = []
  for (let i = 0; i < perPaperEligible.length; i++) {
    for (const item of perPaperEligible[i]) {
      if (!chosenKeys.has(`${item.documentId}:${item.unitId}`)) {
        remaining.push({ paperIndex: i, item })
      }
    }
  }
  remaining.sort((a, b) =>
    Number(!!a.item.expanded) - Number(!!b.item.expanded)
    || b.item.score - a.item.score
    || a.paperIndex - b.paperIndex
    || a.item.page - b.item.page
    || a.item.start - b.item.start)

  for (const { paperIndex, item } of remaining) {
    tryAdd(paperIndex, item)
  }

  let totalChosen = 0
  const packed: PackedPaperEvidence[] = papers.map((paper, i) => {
    const items = chosenByPaper[i].sort((a, b) => a.page - b.page || a.start - b.start)
    totalChosen += items.length
    return {
      documentId: paper.documentId,
      paperLabel: paper.paperLabel,
      items,
      truncated: items.length < perPaperEligible[i].length,
    }
  })

  return { packed, truncated: totalChosen < totalEligible }
}
