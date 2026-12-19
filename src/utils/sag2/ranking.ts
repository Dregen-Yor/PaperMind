import { buildBm25Scorer } from '../bm25'
import { mentionKeys } from '../pdfBlocks'
import type { CandidateChannel } from './diagnostics'
import type { SectionCard } from './hierarchy'
import type { Sag2HierarchyData } from './index'
import { normalizeSubscripts } from './lexical'
import type { DocumentLexicalIndex } from './lexicalIndex'
import type { RetrievalScope } from './scope'
import type { RetrievalUnit } from './units'

export interface RankingInput {
  hierarchy: Sag2HierarchyData
  scope: RetrievalScope
  lexical: DocumentLexicalIndex
  queries: string[]
  excluded: Set<string>
  crossSectionIds: Set<string>
  overview: boolean
}

interface RankedCandidate {
  id: string
  targets: string[]
  score: number
}

export interface RankedRegion extends RankedCandidate {
  card: SectionCard
  unitIds: string[]
}

export interface RankedUnit extends RankedCandidate {
  unit: RetrievalUnit
  channel: CandidateChannel
}

function isOverview(card: SectionCard) {
  return /\b(?:abstract|introduction|conclusions?|summary|discussion)\b|摘要|引言|结论|总结/i.test(card.headingPath.at(-1) ?? '')
}

export function scopedSectionCard(card: SectionCard, scope: RetrievalScope, eligible?: string[]): SectionCard {
  if (scope.allowedSectionIds.has(card.sectionId)) return card
  const ids = eligible ?? [...(scope.unitsByRegion.get(card.sectionId) ?? [])].filter(scope.isUnitCitable)
  const units = ids.slice(0, 4).map(id => scope.unitById.get(id)!)
  const snippets = units.map(unit => unit.text.slice(0, 180))
  return {
    sectionId: card.sectionId, headingPath: card.headingPath, confidence: card.confidence,
    leadSnippet: snippets[0] ?? '', representativeSnippets: snippets.slice(1),
    objectLabels: units.flatMap(unit => unit.label ? [unit.label] : []),
    topKeywords: [], childHeadings: [],
  }
}

const variable = /(?<![\w\p{Script=Greek}])[A-Za-z\p{Script=Greek}](?:_[\w\p{Script=Greek}]+)?(?![\w\p{Script=Greek}])/gu
const singularBinding = /^\$?\s*(?:[=∈≤≥]|(?:denotes|represents|equals|refers\s+to|stands\s+for|measures|controls|indicates|means|is\s+(?:the|an?|defined as))\b|表示|为|是|代表|控制|定义为)/iu
const pluralBinding = /^\$?\s*(?:(?:are|denote|represent|equal|refer\s+to|stand\s+for|measure|control|indicate|mean)\b|(?:分别)?(?:表示|为|是|代表|控制|定义为))/iu
const listSeparator = /^\$?\s*(?:[,，、]\s*(?:and\b)?|and\b|&|和|与|及)\s*\$?$/i

function bindsFormulaVariables(text: string, variables: Set<string>, where: boolean): boolean {
  const clause = where ? text.split(/[。；;!?！？]|\.\s/u, 1)[0] : text
  let previousEnd = 0
  let allKnown = true
  for (const match of clause.matchAll(variable)) {
    const gap = clause.slice(previousEnd, match.index)
    const coordinated = previousEnd > 0 && listSeparator.test(gap)
    if (!coordinated) {
      if (!where && (previousEnd || !/^\s*\$?$/.test(gap))) break
      allKnown = true
    }
    // An unknown member invalidates the entire list, including its last variable.
    allKnown &&= variables.has(match[0])
    previousEnd = match.index + match[0].length
    const predicate = coordinated ? pluralBinding : singularBinding
    if (allKnown && predicate.test(clause.slice(previousEnd))) return true
  }
  return false
}

function explainsFormula(neighbor: RetrievalUnit, formula: RetrievalUnit): boolean {
  const text = normalizeSubscripts(neighbor.text)
  const variables = new Set(normalizeSubscripts(formula.text).match(variable) ?? [])
  const where = /^\s*(?:where\b|其中)/i.test(text)
  if (where && neighbor.id !== formula.physicalNextId) return false
  if (!where) {
    if (neighbor.mentionedObjectIds.some(id => formula.objectIds.includes(id))) return true
    if (formula.label) {
      const labels = mentionKeys('Eq. ' + formula.label)
      if (mentionKeys(text).some(key => labels.includes(key))) return true
    }
  }

  if (neighbor.id === formula.physicalNextId) {
    return bindsFormulaVariables(text, variables, where)
  }
  return neighbor.id === formula.physicalPrevId
    && /(?:[:：]|如下|as follows|defined as)\s*$/i.test(text)
    && (/\b(?:equation|formula)\b|公式|方程/i.test(text) || (text.match(variable) ?? []).some(v => variables.has(v)))
}

/** Use the same authorization check for search exhaustion and candidate ranking. */
export function formulaNeighbors(scope: RetrievalScope, units: readonly RetrievalUnit[]) {
  const neighbors = new Map<string, number>()
  for (const unit of units) {
    if (unit.kind !== 'formula') continue
    for (const id of [unit.physicalPrevId, unit.physicalNextId]) {
      const neighbor = id ? scope.unitById.get(id) : undefined
      if (neighbor?.kind !== 'paragraph' || !scope.isUnitCitable(neighbor.id)) continue
      if (!scope.allowedSectionIds.has(neighbor.sectionId) && !explainsFormula(neighbor, unit)) continue
      const score = scope.explicitObjectUnitIds.has(unit.id) ? 0.5 : 0.08
      neighbors.set(neighbor.id, Math.max(score, neighbors.get(neighbor.id) ?? 0))
    }
  }
  return neighbors
}

export function rankSectionCardsLocally(input: RankingInput): RankedRegion[] {
  const { hierarchy, scope, lexical, queries, excluded, crossSectionIds, overview } = input
  const regions: RankedRegion[] = []
  for (const card of hierarchy.sectionCards) {
    const id = card.sectionId
    const unitIds = [...(scope.unitsByRegion.get(id) ?? [])].filter(uid => !excluded.has(uid) && scope.isUnitCitable(uid))
    if (!unitIds.length) continue
    const targets = [...new Set(unitIds.flatMap(uid => scope.targetsByUnitId.get(uid) ?? []))]
    let score = scope.rootIds.has(id) ? 0.015 : 0
    if (crossSectionIds.has(id)) score += 0.15
    if (overview && (isOverview(card) || card === hierarchy.sectionCards[0])) score += 0.10
    if (unitIds.some(uid => scope.explicitObjectUnitIds.has(uid))) score += 1
    regions.push({ id, card: scopedSectionCard(card, scope, unitIds), unitIds, targets, score })
  }

  // Fuse independent field rankings. Body hits can promote their owning card only.
  const fields = regions.map(({ card }) => [
    card.headingPath.join(' '), card.topKeywords.join(' '), card.representativeSnippets.join(' '),
    card.leadSnippet, card.objectLabels.join(' '),
  ])
  const byId = new Map(regions.map(region => [region.id, region]))
  const scorers = [0, 1, 2, 3, 4].map(i => buildBm25Scorer(fields.map(row => row[i])))
  for (const query of new Set(queries)) {
    for (const score of scorers) {
      const hits = score(query).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score)
      for (const [rank, hit] of hits.entries()) regions[hit.id].score += 1 / (61 + rank)
    }
    const bodyHits = lexical.search([query], {
      sectionIds: scope.explicitTargets.length ? new Set(byId.keys()) : undefined,
      excludeUnitIds: excluded, limit: hierarchy.units.length,
    })
    const counts = new Map<string, number>()
    for (const [rank, hit] of bodyHits.entries()) {
      const region = byId.get(hierarchy.units[hit.index].sectionId)
      if (!region || !scope.unitsByRegion.get(region.id)?.has(hit.unitId)) continue
      const count = counts.get(region.id) ?? 0
      // Diminishing returns prevent long sections from winning solely on length.
      region.score += 3 / ((61 + rank) * 2 ** count)
      counts.set(region.id, count + 1)
    }
  }
  return regions.sort((a, b) => b.score - a.score)
}

export function rankUnitsLocally(
  input: RankingInput,
  regions: RankedRegion[],
  retainedUnits: readonly RetrievalUnit[] = [],
): RankedUnit[] {
  const { hierarchy, scope, lexical, queries, excluded, crossSectionIds, overview } = input
  const candidates = new Map<string, RankedUnit>()
  const add = (id: string | undefined, channel: CandidateChannel, score: number) => {
    if (!id || excluded.has(id) || !scope.isUnitCitable(id)) return
    const unit = scope.unitById.get(id)!
    const targets = scope.targetsByUnitId.get(id) ?? []
    if (scope.explicitObjectUnitIds.has(id)) score += 2
    if (targets.some(t => scope.explicitLeafSingleTargets.has(t))) score += 0.12
    if ((candidates.get(id)?.score ?? -1) < score) candidates.set(id, { id, unit, targets, score, channel })
  }

  const parents = new Map(hierarchy.sections.map(s => [s.id, s.parentId]))
  for (const [rank, region] of regions.entries()) {
    const priority = 0.04 / (rank + 1)
    const channel = crossSectionIds.has(region.id) ? 'cross-reference'
      : overview && isOverview(region.card) ? 'overview' : 'section'
    for (const [position, id] of region.unitIds.entries()) {
      const unit = scope.unitById.get(id)!
      const object = unit.kind !== 'paragraph'
      add(id, object ? 'object' : channel, priority + (object ? 0.06 : position === 0 ? 0.02 : 0))
      for (const oid of unit.mentionedObjectIds) {
        for (const uid of hierarchy.objectGraph.byObjectId[oid]?.unitIds ?? []) {
          const target = scope.unitById.get(uid)
          if (!target) continue
          if (!scope.allowedSectionIds.has(unit.sectionId)
            && !scope.explicitObjectUnitIds.has(uid)
            && !scope.allowedSectionIds.has(target.sectionId)) continue
          add(uid, 'object', priority + 0.09)
        }
      }
    }
    const parent = parents.get(region.id)
    if (parent && scope.allowedSectionIds.has(parent)) {
      const intro = [...(scope.unitsByRegion.get(parent) ?? [])].find(id =>
        scope.unitById.get(id)?.kind === 'paragraph' && scope.isUnitCitable(id))
      add(intro, 'neighbor', priority)
    }
  }
  const sources = [...retainedUnits, ...Array.from(candidates.values(), item => item.unit)]
  for (const [id, score] of formulaNeighbors(scope, sources)) add(id, 'neighbor', score)

  const sections = new Set([...candidates.values()].map(item => item.unit.sectionId))
  const hits = lexical.search(queries, { sectionIds: sections, excludeUnitIds: excluded, limit: hierarchy.units.length })
  let rank = 0
  for (const hit of hits) {
    const item = candidates.get(hit.unitId)
    if (item) item.score += 0.2 / (1 + rank++ / 5)
  }
  return [...candidates.values()].sort((a, b) => b.score - a.score || a.unit.order - b.unit.order)
}

/** Keep one locally ranked candidate per obligation visible to the provider. */
function decisionPool<T>(batch: T[], targets: string[], pools: Map<string, T[]>, cap: number): T[] {
  if (batch.length <= cap) return batch
  const visible = new Set(targets.map(target => pools.get(target)![0]))
  for (const item of batch) {
    if (visible.size >= cap) break
    visible.add(item)
  }
  return batch.filter(item => visible.has(item))
}

/** Index each candidate/target membership once. A narrow target can cover its
 * ancestors with the same seat. Only the current batch is sent for selection. */
export async function selectRanked<T extends RankedCandidate>(
  ranked: T[],
  limit: number,
  obligations: string[],
  decide?: (batch: T[]) => Promise<string[]>,
  candidateCap = Math.max(limit * 3, 24),
  singleBatch = false,
): Promise<T[]> {
  if (ranked.length <= limit) return ranked
  const required = new Set(obligations)
  const pools = new Map<string, T[]>()
  for (const item of ranked) {
    for (const target of item.targets) {
      if (!required.has(target)) continue
      const pool = pools.get(target) ?? []
      pool.push(item)
      pools.set(target, pool)
    }
  }
  // Bucket by candidate count for stable, constrained-first linear ordering.
  const bySize: string[][] = []
  for (const target of required) {
    const pool = pools.get(target)
    if (pool) (bySize[pool.length] ??= []).push(target)
  }
  const targets = bySize.flat()
  const selected = new Set<T>()
  const covered = new Set<string>()
  for (let start = 0; start < Math.max(1, targets.length); start += limit) {
    const batchTargets = targets.slice(start, start + limit).filter(t => !covered.has(t))
    if (targets.length && !batchTargets.length) continue
    const batch = targets.length <= limit ? ranked
      : [...new Set(batchTargets.flatMap(target => pools.get(target)!))].filter(item => !selected.has(item))
    let preferred = batch
    const preference = new Map<T, number>()
    if (decide && batch.length > limit) {
      const visible = decisionPool(batch, batchTargets, pools, candidateCap)
      const byId = new Map(visible.map(item => [item.id, item]))
      preferred = (await decide(visible)).map(id => byId.get(id)).filter((item): item is T => !!item)
      for (const [index, item] of preferred.entries()) preference.set(item, index)
    }

    const seats = new Set<T>()
    for (const target of batchTargets) {
      if (covered.has(target)) continue
      // Scan only this target's pool, even if one candidate spans many batches.
      const pool = pools.get(target)!
      const item = preference.size ? pool.reduce((best, candidate) =>
        (preference.get(candidate) ?? Infinity) < (preference.get(best) ?? Infinity) ? candidate : best,
      ) : pool[0]
      seats.add(item)
      for (const key of item.targets) covered.add(key)
    }
    for (const item of preferred) {
      if (seats.size >= limit) break
      seats.add(item)
    }
    for (const item of seats) selected.add(item)
    if (singleBatch) break
  }
  return [...selected]
}
