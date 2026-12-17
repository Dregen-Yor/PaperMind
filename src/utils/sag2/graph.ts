import type { PdfAnalysis } from '../../types/pdfAnalysisCache'
import { mentionKeys } from '../pdfBlocks'
import type { CandidateOrigin } from './diagnostics'
import { extractSectionReferences } from './queryPlan'
import type { RetrievalUnit } from './units'

export interface ObjectNeighborhood {
  objectId: string
  kind: 'figure' | 'table' | 'formula'
  label?: string
  page: number
  captionUnitIds: string[]
  contentUnitIds: string[]
  mentioningUnitIds: string[]
}

export interface ObjectGraph {
  byObjectId: Record<string, ObjectNeighborhood>
  /** Normalized label key (e.g. `figure:1`, `table:2`, `formula:3`) -> matching object IDs (preserves ambiguity). */
  byLabelKey: Record<string, string[]>
}

export function buildObjectGraph(
  analysis: PdfAnalysis,
  units: readonly RetrievalUnit[],
): ObjectGraph {
  const unitIdsByBlock = new Map<string, string[]>()
  for (const unit of units) {
    for (const span of unit.spans) {
      const list = unitIdsByBlock.get(span.blockId) ?? []
      if (!list.includes(unit.id)) list.push(unit.id)
      unitIdsByBlock.set(span.blockId, list)
    }
  }

  const byObjectId: Record<string, ObjectNeighborhood> = {}
  const byLabelKey: Record<string, string[]> = {}

  for (const obj of analysis.structure.objects) {
    const neighborhood: ObjectNeighborhood = {
      objectId: obj.id,
      kind: obj.kind,
      ...(obj.label ? { label: obj.label } : {}),
      page: obj.page,
      captionUnitIds: [],
      contentUnitIds: [],
      mentioningUnitIds: [],
    }
    if (obj.captionBlockId) {
      for (const uid of unitIdsByBlock.get(obj.captionBlockId) ?? []) {
        if (!neighborhood.captionUnitIds.includes(uid)) neighborhood.captionUnitIds.push(uid)
      }
    }
    byObjectId[obj.id] = neighborhood

    if (obj.label) {
      const [key] = mentionKeys((obj.kind === 'formula' ? 'Eq. ' : '') + obj.label)
      if (key) {
        const list = byLabelKey[key] ?? []
        if (!list.includes(obj.id)) list.push(obj.id)
        byLabelKey[key] = list
      }
    }
  }

  for (const link of analysis.structure.links) {
    const target = byObjectId[link.to]
    if (!target) continue
    const unitIds = unitIdsByBlock.get(link.from) ?? []
    const bucket = link.kind === 'caption'
      ? target.captionUnitIds
      : link.kind === 'contains'
        ? target.contentUnitIds
        : target.mentioningUnitIds
    for (const uid of unitIds) {
      if (!bucket.includes(uid)) bucket.push(uid)
    }
  }

  return { byObjectId, byLabelKey }
}

/**
 * Retrieve object-centered candidate units for normalized object keys (`figure:1`,
 * `table:2`, `formula:3`), prioritizing captions/content first then mentioning discussions.
 */
export function lookupObjectCandidateUnits(
  graph: ObjectGraph,
  objectKeys: readonly string[],
  maxUnits = 8,
): string[] {
  const captions: string[] = []
  const contents: string[] = []
  const mentions: string[] = []
  const seen = new Set<string>()
  const push = (bucket: string[], ids: readonly string[]) => {
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      bucket.push(id)
    }
  }

  for (const key of objectKeys) {
    for (const objId of graph.byLabelKey[key] ?? []) {
      const n = graph.byObjectId[objId]
      if (!n) continue
      push(captions, n.captionUnitIds)
      push(contents, n.contentUnitIds)
      push(mentions, n.mentioningUnitIds)
    }
  }

  return [...captions, ...contents, ...mentions].slice(0, maxUnits)
}

export interface ExpandedUnit {
  unit: RetrievalUnit
  origin: CandidateOrigin
}

/**
 * Bounded, typed zero-cost structural expansion for already-selected units:
 *   1. Cross-page/same-section incomplete paragraph continuations (`continuesFrom` / `continuesTo`)
 *   2. Exact linked object captions / formula content for objects mentioned in selected units
 *   3. Immediate adjacent prose for selected standalone formulas
 */
export function expandStructuralContext(
  selectedUnits: readonly RetrievalUnit[],
  unitById: ReadonlyMap<string, RetrievalUnit>,
  graph: ObjectGraph,
  maxAdded = 4,
): ExpandedUnit[] {
  if (!selectedUnits.length || maxAdded <= 0) return []
  const already = new Set(selectedUnits.map(u => u.id))
  const added: ExpandedUnit[] = []

  const tryAdd = (unitId: string | undefined, origin: CandidateOrigin) => {
    if (!unitId || already.has(unitId) || added.length >= maxAdded) return
    const unit = unitById.get(unitId)
    if (!unit || !unit.text.trim()) return
    already.add(unitId)
    added.push({ unit, origin })
  }

  for (const unit of selectedUnits) {
    if (added.length >= maxAdded) break
    // 1. Semantic paragraph continuations (including cross-page).
    if (unit.continuesFrom) tryAdd(unit.continuesFrom, { channel: 'neighbor', parentUnitId: unit.id })
    if (unit.continuesTo) tryAdd(unit.continuesTo, { channel: 'neighbor', parentUnitId: unit.id })

    // 2. Linked object captions / formula blocks for mentioned objects.
    for (const objId of unit.mentionedObjectIds) {
      const neighborhood = graph.byObjectId[objId]
      if (!neighborhood) continue
      for (const captionId of neighborhood.captionUnitIds.slice(0, 1)) {
        tryAdd(captionId, { channel: 'object', parentUnitId: unit.id })
      }
      if (neighborhood.kind === 'formula') {
        for (const contentId of neighborhood.contentUnitIds.slice(0, 1)) {
          tryAdd(contentId, { channel: 'object', parentUnitId: unit.id })
        }
      }
    }

    // 3. Adjacent prose for standalone formula/object units.
    if (unit.kind === 'object' && unit.spans.some(s => s.kind === 'formula')) {
      tryAdd(unit.prevInOrder, { channel: 'neighbor', parentUnitId: unit.id })
      tryAdd(unit.nextInOrder, { channel: 'neighbor', parentUnitId: unit.id })
    }
  }

  return added
}

/** Extract explicit section numbers/appendix letters mentioned inside selected units. */
export function extractCrossSectionTargets(selectedUnits: readonly RetrievalUnit[]): string[] {
  const refs = new Set<string>()
  for (const unit of selectedUnits) {
    for (const ref of extractSectionReferences(unit.text)) refs.add(ref)
  }
  return [...refs]
}
