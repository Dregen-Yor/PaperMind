import type { PdfBox } from '../../types/pdfAnalysis'
import { CONTEXT_GROUP_SEPARATOR, type ContextPiece, type ContextSpan } from '../contextTrace'
import {
  escapeReservedCitationMarkers, formatPaperHeader, formatPieceHeader,
  splitEvidenceSentencesWithOffsets, type EvidenceSentence,
} from './citations'
import type { CandidateOrigin, ScopeCoverage, ScopeTargetCoverage } from './diagnostics'
import type { RetrievalUnitKind } from './units'

export interface EvidenceCandidate {
  documentId: string
  paperLabel?: string
  unitId: string
  /** Contiguous logical document order (preferred for sorting and reading order). */
  order?: number
  /** Primary 0-based page (location fallback only; multi-page spans carry exact per-span page). */
  page: number
  start?: number
  end?: number
  text: string
  /** Full canonical section heading path (preserving verbatim section numbers). */
  heading?: string
  /** Optional object display label (e.g. `Table 2`, `Figure 1`). */
  label?: string
  kind?: RetrievalUnitKind
  region?: PdfBox
  spans?: ContextSpan[]
  /** Higher is more relevant (from decision backend or rank fusion). */
  score: number
  /** True when part of an explicitly requested structural target (section or object). */
  requiredScope?: boolean
  /** All explicit target keys (`section:4.4`, `appendix:1`, `object:table:1`) satisfied by this unit. */
  scopeTargets?: string[]
  /** Deprecated single-target alias kept for backward compatibility with unit tests. */
  scopeTarget?: string
  /** True when added via local structural expansion rather than direct decision selection. */
  expanded?: boolean
  origins?: CandidateOrigin[]
}

export interface PackedPaperEvidence {
  documentId?: string
  paperLabel?: string
  items: EvidenceCandidate[]
  /** Unit IDs in this paper that yielded >= 1 citable sentence before budget packing. */
  eligibleUnitIds: string[]
  /** Unit IDs in this paper whose text was clipped to a sentence-aligned prefix to fit the budget. */
  clippedUnitIds: string[]
  truncated: boolean
}

/**
 * Format the structural header shown to the answer model for a piece of evidence.
 * Preserves section numbers/titles and object labels without leaking page headers.
 */
export function formatEvidenceHeaderLabel(heading?: string, label?: string): string | undefined {
  const cleanHeading = heading?.replace(/[\r\n]+/g, ' ').trim()
  const cleanLabel = label?.replace(/[\r\n]+/g, ' ').trim()
  if (cleanLabel && cleanHeading) return `${cleanLabel} · ${cleanHeading}`
  return cleanLabel || cleanHeading || undefined
}

/**
 * Single authoritative conversion from an `EvidenceCandidate` into a `ContextPiece`,
 * shared by both `retrieve.ts` and post-packing `ragPipeline.ts`.
 */
export function evidenceToContextPiece(candidate: EvidenceCandidate): ContextPiece {
  const headerLabel = formatEvidenceHeaderLabel(candidate.heading, candidate.label)
  return {
    page: candidate.page,
    text: candidate.text,
    ...(headerLabel ? { label: headerLabel } : {}),
    ...(candidate.kind ? { kind: candidate.kind } : {}),
    ...(candidate.region ? { region: candidate.region } : {}),
    ...(candidate.spans?.length ? { spans: candidate.spans } : {}),
  }
}

export function compareEvidenceOrder(a: EvidenceCandidate, b: EvidenceCandidate): number {
  if (a.order !== undefined && b.order !== undefined) return a.order - b.order
  return a.page - b.page || (a.start ?? 0) - (b.start ?? 0) || a.unitId.localeCompare(b.unitId)
}

function comparePriority(a: EvidenceCandidate, b: EvidenceCandidate): number {
  return Number(!a.requiredScope) - Number(!b.requiredScope)
    || Number(!!a.expanded) - Number(!!b.expanded)
    || b.score - a.score
    || compareEvidenceOrder(a, b)
}

/**
 * Exact sum of `[S1] ` .. `[SC] ` marker lengths for `count` numbered citations in O(1) time.
 * Exact across 1-digit (`S1`), 2-digit (`S10`), 3-digit (`S100`), 4-digit (`S1000`), and beyond.
 */
function sumCitationMarkerWidths(count: number): number {
  if (count <= 0) return 0
  let total = 0
  let digits = 1
  let low = 1
  while (low <= count) {
    const high = Math.min(count, low * 10 - 1)
    total += (high - low + 1) * (4 + digits) // `[S` + digits + `] `
    low *= 10
    digits++
  }
  return total
}

interface PrecomputedCandidate {
  item: EvidenceCandidate
  paperIndex: number
  cited: boolean
  sentences: EvidenceSentence[]
  /** Prefix sum of escaped sentence body chars + inter-sentence `\n` (excluding `[S_n] ` markers and header). */
  prefixBodyChars: number[]
  headerLen: number
  /** Length of escaped raw text when paper lacks `documentId` (non-cited fallback). */
  rawEscapedLen: number
}

function precomputeCandidate(
  item: EvidenceCandidate,
  paperIndex: number,
  cited: boolean,
): PrecomputedCandidate | null {
  const piece = evidenceToContextPiece(item)
  const sentences = splitEvidenceSentencesWithOffsets(piece.text, piece.kind)
  if (!sentences.length) return null
  const prefixBodyChars: number[] = [0]
  let acc = 0
  for (let i = 0; i < sentences.length; i++) {
    acc += (i > 0 ? 1 : 0) + escapeReservedCitationMarkers(sentences[i].text).length
    prefixBodyChars.push(acc)
  }
  return {
    item,
    paperIndex,
    cited,
    sentences,
    prefixBodyChars,
    headerLen: formatPieceHeader(piece).length + 1, // header + '\n'
    rawEscapedLen: cited ? 0 : escapeReservedCitationMarkers(item.text).length,
  }
}

function materializeCandidate(pre: PrecomputedCandidate, keptSentences: number): EvidenceCandidate {
  if (keptSentences >= pre.sentences.length) return pre.item
  const lastEnd = pre.sentences[keptSentences - 1].end
  const clippedText = pre.item.text.slice(0, lastEnd).trimEnd()
  const clippedSpans = pre.item.spans
    ?.map(sp => {
      const end = Math.min(sp.end, clippedText.length)
      return end > sp.start ? { ...sp, end } : null
    })
    .filter((sp): sp is ContextSpan => sp !== null)
  return {
    ...pre.item,
    text: clippedText,
    ...(clippedSpans?.length ? { spans: clippedSpans } : {}),
  }
}

/**
 * Incremental exact-length evidence packer (O(N log N) overall with O(1) exact length accounting):
 *   1. Early exact-fit fast path: if all eligible candidates fit unclipped, return immediately.
 *   2. Exact mandatory-first reservation per `(paper, explicit target)` preserving multi-target
 *      memberships (`scopeTargets`) and exact combined minimums (real citation marker widths, shared
 *      paper headers, and separators) before optional papers touch the budget.
 *   3. Fair growth of already-clipped mandatory entries + remaining mandatory admission, followed by
 *      order-independent optional paper reservation, growth, and admission.
 *   4. Zero quadratic re-rendering and zero spread-argument stack overflows on large scopes.
 */
export function packEvidenceAcrossPapers(
  papers: readonly { documentId?: string; paperLabel?: string }[],
  candidatesByPaper: readonly EvidenceCandidate[][],
  maxContextChars?: number,
): { packed: PackedPaperEvidence[]; truncated: boolean } {
  const budget = maxContextChars ?? Number.POSITIVE_INFINITY
  const SEP_LEN = CONTEXT_GROUP_SEPARATOR.length

  const paperHeaderLens = papers.map(p => (p.paperLabel ? formatPaperHeader(p.paperLabel).length + 1 : 0))
  const perPaperEligible: PrecomputedCandidate[][] = papers.map((paper, paperIndex) => {
    const seenIds = new Set<string>()
    const cited = Boolean(paper.documentId)
    const kept: PrecomputedCandidate[] = []
    for (const raw of candidatesByPaper[paperIndex] ?? []) {
      if (seenIds.has(raw.unitId)) continue
      seenIds.add(raw.unitId)
      const item: EvidenceCandidate = { ...raw, paperLabel: raw.paperLabel ?? paper.paperLabel }
      const pre = precomputeCandidate(item, paperIndex, cited)
      if (pre) kept.push(pre)
    }
    kept.sort((a, b) => comparePriority(a.item, b.item))
    return kept
  })

  // Incremental exact rendered length tracker matching `buildSentenceCitationPool` byte-for-byte.
  let activePaperCount = 0
  let totalCitedSentences = 0
  let baseCharsWithoutMarkers = 0
  const itemCountByPaper = papers.map(() => 0)

  interface ChosenEntry {
    pre: PrecomputedCandidate
    keptSentences: number
  }
  const chosenByPaper: ChosenEntry[][] = papers.map(() => [])
  const chosenByPaperUnit: Array<Map<string, ChosenEntry>> = papers.map(() => new Map())

  const currentRenderedLength = (): number =>
    baseCharsWithoutMarkers + sumCitationMarkerWidths(totalCitedSentences)

  const candidateCharsWithoutMarkers = (pre: PrecomputedCandidate, keptSentences: number): number => {
    if (pre.cited) return pre.headerLen + pre.prefixBodyChars[keptSentences]
    if (keptSentences >= pre.sentences.length) return pre.rawEscapedLen
    const clipped = pre.item.text.slice(0, pre.sentences[keptSentences - 1].end).trimEnd()
    return escapeReservedCitationMarkers(clipped).length
  }

  const extraPaperAndSepCost = (paperIndex: number): number => {
    if (itemCountByPaper[paperIndex] > 0) return SEP_LEN
    return (activePaperCount > 0 ? SEP_LEN : 0) + paperHeaderLens[paperIndex]
  }

  const deltaIfAdded = (pre: PrecomputedCandidate, keptSentences: number): number => {
    const addedBase = extraPaperAndSepCost(pre.paperIndex) + candidateCharsWithoutMarkers(pre, keptSentences)
    const addedMarkers = pre.cited
      ? sumCitationMarkerWidths(totalCitedSentences + keptSentences) - sumCitationMarkerWidths(totalCitedSentences)
      : 0
    return addedBase + addedMarkers
  }

  const deltaIfGrown = (entry: ChosenEntry, newKept: number): number => {
    const pre = entry.pre
    const oldBase = candidateCharsWithoutMarkers(pre, entry.keptSentences)
    const newBase = candidateCharsWithoutMarkers(pre, newKept)
    const addedMarkers = pre.cited
      ? sumCitationMarkerWidths(totalCitedSentences + (newKept - entry.keptSentences)) - sumCitationMarkerWidths(totalCitedSentences)
      : 0
    return (newBase - oldBase) + addedMarkers
  }

  const commitAdd = (pre: PrecomputedCandidate, keptSentences: number) => {
    const p = pre.paperIndex
    baseCharsWithoutMarkers += extraPaperAndSepCost(p) + candidateCharsWithoutMarkers(pre, keptSentences)
    if (itemCountByPaper[p] === 0) activePaperCount++
    itemCountByPaper[p]++
    if (pre.cited) totalCitedSentences += keptSentences
    const entry: ChosenEntry = { pre, keptSentences }
    chosenByPaper[p].push(entry)
    chosenByPaperUnit[p].set(pre.item.unitId, entry)
  }

  const commitGrow = (entry: ChosenEntry, newKept: number) => {
    const pre = entry.pre
    const oldBase = candidateCharsWithoutMarkers(pre, entry.keptSentences)
    const newBase = candidateCharsWithoutMarkers(pre, newKept)
    baseCharsWithoutMarkers += (newBase - oldBase)
    if (pre.cited) totalCitedSentences += (newKept - entry.keptSentences)
    entry.keptSentences = newKept
  }

  // Exact binary search for largest sentence count fitting `maxTotalChars` (monotonic even across S999 -> S1000).
  const maxFittingSentencesForAdd = (pre: PrecomputedCandidate, maxTotalChars: number): number => {
    const cur = currentRenderedLength()
    if (cur + deltaIfAdded(pre, pre.sentences.length) <= maxTotalChars) return pre.sentences.length
    if (cur + deltaIfAdded(pre, 1) > maxTotalChars) return 0
    let lo = 1
    let hi = pre.sentences.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (cur + deltaIfAdded(pre, mid) <= maxTotalChars) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  const maxFittingSentencesForGrow = (entry: ChosenEntry, maxTotalChars: number): number => {
    const cur = currentRenderedLength()
    const total = entry.pre.sentences.length
    if (entry.keptSentences >= total) return total
    if (cur + deltaIfGrown(entry, total) <= maxTotalChars) return total
    let lo = entry.keptSentences
    let hi = total
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (cur + deltaIfGrown(entry, mid) <= maxTotalChars) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  // Fast path: if ALL eligible candidates across ALL papers fit unclipped, commit all directly in O(N)!
  if (!Number.isFinite(budget)) {
    for (const list of perPaperEligible) {
      for (const pre of list) commitAdd(pre, pre.sentences.length)
    }
  } else {
    let fullActivePapers = 0
    let fullCitedSentences = 0
    let fullBase = 0
    for (let p = 0; p < perPaperEligible.length; p++) {
      const list = perPaperEligible[p]
      if (!list.length) continue
      if (fullActivePapers > 0) fullBase += SEP_LEN
      fullActivePapers++
      fullBase += paperHeaderLens[p]
      for (let idx = 0; idx < list.length; idx++) {
        if (idx > 0) fullBase += SEP_LEN
        const pre = list[idx]
        fullBase += candidateCharsWithoutMarkers(pre, pre.sentences.length)
        if (pre.cited) fullCitedSentences += pre.sentences.length
      }
    }
    const fullExactLen = fullBase + sumCitationMarkerWidths(fullCitedSentences)
    if (fullExactLen <= budget) {
      for (const list of perPaperEligible) {
        for (const pre of list) commitAdd(pre, pre.sentences.length)
      }
    } else {
      // Build exact reservation slots:
      // - Mandatory slots: one independent slot per `(paper, targetKey)` preserving ALL overlapping target memberships
      //   (`scopeTargets`), ordered smallest-pool-first so constrained targets (e.g. `section:1.1`) reserve before
      //   supersets (`section:1`) and naturally share overlapping units.
      // - Optional slots: one per paper with no mandatory targets, allocated strictly AFTER mandatory targets so
      //   optional papers can never starve feasible mandatory evidence.
      interface ReservationSlot {
        paperIndex: number
        targetKey: string
        required: boolean
        pool: PrecomputedCandidate[]
        /** Exact globally minimum 1-sentence candidate within this slot (same paper & citation mode). */
        minViewCandidate: PrecomputedCandidate
      }

      const pickMinViewCandidate = (pool: readonly PrecomputedCandidate[]): PrecomputedCandidate => {
        let best = pool[0]
        let bestCost = candidateCharsWithoutMarkers(best, 1)
        for (let i = 1; i < pool.length; i++) {
          const cost = candidateCharsWithoutMarkers(pool[i], 1)
          if (cost < bestCost) {
            bestCost = cost
            best = pool[i]
          }
        }
        return best
      }

      const mandatorySlots: ReservationSlot[] = []
      const optionalSlots: ReservationSlot[] = []

      for (let p = 0; p < perPaperEligible.length; p++) {
        const list = perPaperEligible[p]
        if (!list.length) continue
        const requiredItems = list.filter(pre => pre.item.requiredScope)
        if (requiredItems.length > 0) {
          const byTarget = new Map<string, PrecomputedCandidate[]>()
          for (const pre of requiredItems) {
            const targets = pre.item.scopeTargets?.length
              ? pre.item.scopeTargets
              : (pre.item.scopeTarget ? [pre.item.scopeTarget] : ['__required__'])
            for (const key of targets) {
              const arr = byTarget.get(key) ?? []
              arr.push(pre)
              byTarget.set(key, arr)
            }
          }
          for (const [targetKey, pool] of byTarget) {
            mandatorySlots.push({
              paperIndex: p,
              targetKey,
              required: true,
              pool,
              minViewCandidate: pickMinViewCandidate(pool),
            })
          }
        } else {
          optionalSlots.push({
            paperIndex: p,
            targetKey: `__paper:${p}`,
            required: false,
            pool: list,
            minViewCandidate: pickMinViewCandidate(list),
          })
        }
      }

      mandatorySlots.sort((a, b) =>
        a.pool.length - b.pool.length
        || a.paperIndex - b.paperIndex
        || a.targetKey.localeCompare(b.targetKey))

      // Exact combined minimum rendered length if we add `(hypoPre, hypoKept)` now and then satisfy
      // every remaining unsatisfied slot in `slots[startIdx..]` with its exact minimum 1-sentence view.
      // Zero conservative constants, zero double-counted paper headers, exact citation marker widths.
      const exactTotalWithRemainingMins = (
        slots: readonly ReservationSlot[],
        startIdx: number,
        hypoPre: PrecomputedCandidate,
        hypoKept: number,
      ): number => {
        let simBase = baseCharsWithoutMarkers
        let simCited = totalCitedSentences
        let simActive = activePaperCount
        const simPaperCounts = itemCountByPaper.slice()
        const simChosen = new Set<string>()
        for (let p = 0; p < chosenByPaper.length; p++) {
          for (const entry of chosenByPaper[p]) simChosen.add(`${p}\0${entry.pre.item.unitId}`)
        }

        const simAdd = (pre: PrecomputedCandidate, kept: number) => {
          const p = pre.paperIndex
          const key = `${p}\0${pre.item.unitId}`
          if (simChosen.has(key)) return
          simChosen.add(key)
          if (simPaperCounts[p] > 0) {
            simBase += SEP_LEN
          } else {
            simBase += (simActive > 0 ? SEP_LEN : 0) + paperHeaderLens[p]
            simActive++
          }
          simPaperCounts[p]++
          simBase += candidateCharsWithoutMarkers(pre, kept)
          if (pre.cited) simCited += kept
        }

        simAdd(hypoPre, hypoKept)
        for (let j = startIdx; j < slots.length; j++) {
          const rem = slots[j]
          if (rem.pool.some(c => simChosen.has(`${rem.paperIndex}\0${c.item.unitId}`))) continue
          simAdd(rem.minViewCandidate, 1)
        }
        return simBase + sumCitationMarkerWidths(simCited)
      }

      const reserveSlotGroup = (slots: readonly ReservationSlot[]) => {
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i]
          // Already satisfied by an earlier overlapping target (e.g. `section:1.1` satisfying `section:1`)!
          if (slot.pool.some(c => chosenByPaperUnit[slot.paperIndex].has(c.item.unitId))) continue

          const primary = slot.pool[0]
          const cheapest = slot.minViewCandidate

          // 1. Prefer highest-priority candidate (1 sentence) if exact remaining minimums still fit.
          if (exactTotalWithRemainingMins(slots, i + 1, primary, 1) <= budget) {
            commitAdd(primary, 1)
            continue
          }
          // 2. Fallback to cheapest 1-sentence candidate if it preserves feasibility for remaining slots.
          if (cheapest !== primary && exactTotalWithRemainingMins(slots, i + 1, cheapest, 1) <= budget) {
            commitAdd(cheapest, 1)
            continue
          }
          // 3. Evaluate shared candidates intersecting remaining unsatisfied slots (e.g. a single unit
          //    satisfying BOTH an object-only section and an explicit Table target within budget).
          const sharedScored: Array<{ cand: PrecomputedCandidate; extraCovered: number; cost1: number }> = []
          for (const cand of slot.pool) {
            if (cand === primary || cand === cheapest) continue
            let extraCovered = 0
            for (let j = i + 1; j < slots.length; j++) {
              const rem = slots[j]
              if (rem.paperIndex !== slot.paperIndex) continue
              if (rem.pool.some(c => chosenByPaperUnit[rem.paperIndex].has(c.item.unitId))) continue
              if (rem.pool.includes(cand)) extraCovered++
            }
            if (extraCovered > 0) {
              sharedScored.push({ cand, extraCovered, cost1: candidateCharsWithoutMarkers(cand, 1) })
            }
          }
          sharedScored.sort((a, b) => b.extraCovered - a.extraCovered || a.cost1 - b.cost1)
          let pickedShared = false
          for (const entry of sharedScored) {
            if (exactTotalWithRemainingMins(slots, i + 1, entry.cand, 1) <= budget) {
              commitAdd(entry.cand, 1)
              pickedShared = true
              break
            }
          }
          if (pickedShared) continue
          // 4. Budget cannot satisfy every remaining slot simultaneously: admit the best candidate that fits now.
          const cur = currentRenderedLength()
          if (sharedScored.length > 0 && cur + deltaIfAdded(sharedScored[0].cand, 1) <= budget) {
            commitAdd(sharedScored[0].cand, 1)
          } else if (cur + deltaIfAdded(primary, 1) <= budget) {
            commitAdd(primary, 1)
          } else if (cheapest !== primary && cur + deltaIfAdded(cheapest, 1) <= budget) {
            commitAdd(cheapest, 1)
          }
        }
      }

      const growClippedEntries = (onlyRequired: boolean) => {
        const clipped: ChosenEntry[] = []
        for (const list of chosenByPaper) {
          for (const entry of list) {
            if (Boolean(entry.pre.item.requiredScope) !== onlyRequired) continue
            if (entry.keptSentences < entry.pre.sentences.length) clipped.push(entry)
          }
        }
        if (!clipped.length) return
        clipped.sort((a, b) => comparePriority(a.pre.item, b.pre.item) || a.pre.paperIndex - b.pre.paperIndex)

        // Fair pass first when multiple targets/papers are clipped so an earlier target cannot monopolize all leftover budget.
        if (clipped.length > 1) {
          const remaining = Math.max(0, budget - currentRenderedLength())
          const fairAdd = Math.floor(remaining / clipped.length)
          if (fairAdd > 0) {
            for (const entry of clipped) {
              const targetCap = Math.min(budget, currentRenderedLength() + fairAdd)
              const grown = maxFittingSentencesForGrow(entry, targetCap)
              if (grown > entry.keptSentences) commitGrow(entry, grown)
            }
          }
        }
        // Exhaust remaining budget in priority order.
        for (const entry of clipped) {
          const grown = maxFittingSentencesForGrow(entry, budget)
          if (grown > entry.keptSentences) commitGrow(entry, grown)
        }
      }

      const admitRemaining = (onlyRequired: boolean) => {
        const remaining: PrecomputedCandidate[] = []
        for (let p = 0; p < perPaperEligible.length; p++) {
          for (const pre of perPaperEligible[p]) {
            if (Boolean(pre.item.requiredScope) !== onlyRequired) continue
            if (!chosenByPaperUnit[p].has(pre.item.unitId)) remaining.push(pre)
          }
        }
        remaining.sort((a, b) => comparePriority(a.item, b.item) || a.paperIndex - b.paperIndex)
        for (const pre of remaining) {
          const cur = currentRenderedLength()
          if (cur + deltaIfAdded(pre, pre.sentences.length) <= budget) {
            commitAdd(pre, pre.sentences.length)
          } else if (onlyRequired) {
            const kept = maxFittingSentencesForAdd(pre, budget)
            if (kept > 0) commitAdd(pre, kept)
          }
        }
      }

      // Bounded exact minimum set-cover fallback over distinct `(paper, slotMask)` representatives
      // when greedy reservation cannot cover all overlapping mandatory targets within `budget`
      // (e.g. 3+ partially overlapping targets where choosing cheaper/shared units together is feasible).
      const findExactMandatoryCover = (slots: readonly ReservationSlot[]): PrecomputedCandidate[] | null => {
        if (!slots.length || slots.length > 20) return null
        const fullMask = (1 << slots.length) - 1
        interface MaskRep {
          cand: PrecomputedCandidate
          mask: number
          cost1: number
          popCount: number
        }
        const bestByPaperMask = new Map<string, MaskRep>()
        const seenCand = new Set<PrecomputedCandidate>()
        for (const slot of slots) {
          for (const cand of slot.pool) {
            if (seenCand.has(cand)) continue
            seenCand.add(cand)
            let mask = 0
            let popCount = 0
            for (let s = 0; s < slots.length; s++) {
              if (slots[s].paperIndex === cand.paperIndex && slots[s].pool.includes(cand)) {
                mask |= (1 << s)
                popCount++
              }
            }
            if (!mask) continue
            const cost1 = candidateCharsWithoutMarkers(cand, 1)
            const key = `${cand.paperIndex}:${mask}`
            const prev = bestByPaperMask.get(key)
            if (!prev || cost1 < prev.cost1
              || (cost1 === prev.cost1 && comparePriority(cand.item, prev.cand.item) < 0)) {
              bestByPaperMask.set(key, { cand, mask, cost1, popCount })
            }
          }
        }
        const reps = [...bestByPaperMask.values()]
        const repsForSlot: MaskRep[][] = slots.map((_, s) =>
          reps
            .filter(r => (r.mask & (1 << s)) !== 0)
            .sort((a, b) => b.popCount - a.popCount || a.cost1 - b.cost1),
        )

        let bestLen = budget + 1
        let bestPick: PrecomputedCandidate[] | null = null
        let visitedNodes = 0
        const MAX_NODES = 4096
        const simPaperCounts = papers.map(() => 0)
        const currentPick: PrecomputedCandidate[] = []

        const dfs = (covered: number, simBase: number, simCited: number, simActive: number) => {
          if (visitedNodes++ >= MAX_NODES) return
          const curLen = simBase + sumCitationMarkerWidths(simCited)
          if (curLen >= bestLen) return
          if (covered === fullMask) {
            bestLen = curLen
            bestPick = [...currentPick]
            return
          }
          // MRV: pick the uncovered slot with the fewest covering representatives.
          let targetSlot = -1
          let minBranch = Number.POSITIVE_INFINITY
          for (let s = 0; s < slots.length; s++) {
            if ((covered & (1 << s)) !== 0) continue
            const count = repsForSlot[s].length
            if (count < minBranch) {
              minBranch = count
              targetSlot = s
              if (count <= 1) break
            }
          }
          if (targetSlot < 0 || minBranch === 0) return

          for (const rep of repsForSlot[targetSlot]) {
            const p = rep.cand.paperIndex
            const wasActive = simPaperCounts[p] > 0
            const addedSepAndPaper = wasActive
              ? SEP_LEN
              : (simActive > 0 ? SEP_LEN : 0) + paperHeaderLens[p]
            const nextBase = simBase + addedSepAndPaper + rep.cost1
            const nextCited = simCited + (rep.cand.cited ? 1 : 0)
            const nextActive = simActive + (wasActive ? 0 : 1)
            if (nextBase + sumCitationMarkerWidths(nextCited) >= bestLen) continue

            simPaperCounts[p]++
            currentPick.push(rep.cand)
            dfs(covered | rep.mask, nextBase, nextCited, nextActive)
            currentPick.pop()
            simPaperCounts[p]--
          }
        }

        dfs(0, 0, 0, 0)
        return bestPick
      }

      // Mandatory phases first (optional papers can NEVER starve feasible mandatory explicit targets).
      reserveSlotGroup(mandatorySlots)
      if (mandatorySlots.length > 0
        && !mandatorySlots.every(s => s.pool.some(c => chosenByPaperUnit[s.paperIndex].has(c.item.unitId)))) {
        const exactCover = findExactMandatoryCover(mandatorySlots)
        if (exactCover) {
          // Reset greedy partial attempt and commit the exact globally feasible mandatory cover.
          activePaperCount = 0
          totalCitedSentences = 0
          baseCharsWithoutMarkers = 0
          for (let p = 0; p < papers.length; p++) {
            itemCountByPaper[p] = 0
            chosenByPaper[p].length = 0
            chosenByPaperUnit[p].clear()
          }
          for (const cand of exactCover) commitAdd(cand, 1)
        }
      }
      growClippedEntries(true)
      admitRemaining(true)

      // Optional phases consume remaining budget cleanly and order-independently.
      reserveSlotGroup(optionalSlots)
      growClippedEntries(false)
      admitRemaining(false)
    }
  }

  let totalEligible = 0
  let totalChosen = 0
  let anyClipped = false
  const packed: PackedPaperEvidence[] = papers.map((paper, p) => {
    totalEligible += perPaperEligible[p].length
    const sortedEntries = [...chosenByPaper[p]].sort((a, b) => compareEvidenceOrder(a.pre.item, b.pre.item))
    const items: EvidenceCandidate[] = []
    const clippedUnitIds: string[] = []
    for (const entry of sortedEntries) {
      items.push(materializeCandidate(entry.pre, entry.keptSentences))
      if (entry.keptSentences < entry.pre.sentences.length) {
        clippedUnitIds.push(entry.pre.item.unitId)
        anyClipped = true
      }
    }
    totalChosen += items.length
    return {
      ...(paper.documentId !== undefined ? { documentId: paper.documentId } : {}),
      ...(paper.paperLabel !== undefined ? { paperLabel: paper.paperLabel } : {}),
      items,
      eligibleUnitIds: perPaperEligible[p].map(pre => pre.item.unitId),
      clippedUnitIds,
      truncated: items.length < perPaperEligible[p].length || clippedUnitIds.length > 0,
    }
  })

  return { packed, truncated: totalChosen < totalEligible || anyClipped }
}


/** Only retained citable units compete for the budget. Search and audit exclusions
 * remain separate from clipping and omissions in the final answer context. */
export function reconcilePackedCoverage(coverage: ScopeCoverage, paper: PackedPaperEvidence): ScopeCoverage {
  const kept = new Set(paper.items.map(item => item.unitId))
  const eligible = new Set(paper.eligibleUnitIds)
  const clipped = new Set(paper.clippedUnitIds)
  const includedUnitIds = coverage.requiredUnitIds.filter(id => kept.has(id))
  const omittedUnitIds = coverage.requiredUnitIds.filter(id => !kept.has(id))
  const targets = coverage.targets?.map<ScopeTargetCoverage>(target => {
    const included = target.requiredUnitIds.filter(id => kept.has(id))
    const omitted = target.requiredUnitIds.filter(id => !kept.has(id))
    const clippedUnitIds = target.requiredUnitIds.filter(id => clipped.has(id))
    const budgetOmittedUnitIds = omitted.filter(id => eligible.has(id))
    const result = {
      ...target, includedUnitIds: included, omittedUnitIds: omitted, clippedUnitIds, budgetOmittedUnitIds,
      complete: target.resolved && included.length > 0 && !omitted.length && !clippedUnitIds.length,
    }
    if (target.resolved && !included.length && omitted.length) {
      result.emptyReason = budgetOmittedUnitIds.length ? 'budget-exceeded' : 'uncitable-evidence'
    }
    return result
  })
  return {
    ...coverage, includedUnitIds, omittedUnitIds, targets,
    complete: targets ? targets.every(target => target.complete)
      : !!includedUnitIds.length && !omittedUnitIds.length && !includedUnitIds.some(id => clipped.has(id)),
  }
}
