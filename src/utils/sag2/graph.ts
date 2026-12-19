import type { PdfAnalysis } from '../../types/pdfAnalysisCache'
import { mentionKeys } from '../pdfBlocks'
import type { CandidateOrigin } from './diagnostics'
import { extractSectionReferences } from './sectionRefs'
import { normalizeObjectLabel, type RetrievalUnit } from './units'

export interface ObjectNeighborhood {
  objectId: string
  kind: 'figure' | 'table' | 'formula'
  label?: string
  /** Primary semantic section owner of this object (first mentioning section, or physical fallback). */
  sectionId?: string
  /** All sections containing verified mentions of this object. */
  referencedSectionIds: string[]
  /** Canonical object unit ID(s) (multiple only if safety-split). */
  unitIds: string[]
  /** Logical unit IDs that mention this object. */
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
  const byObjectId: Record<string, ObjectNeighborhood> = {}
  const byLabelKey: Record<string, string[]> = {}

  for (const obj of analysis.structure.objects) {
    const label = normalizeObjectLabel(obj.label)
    byObjectId[obj.id] = {
      objectId: obj.id,
      kind: obj.kind,
      ...(label ? { label } : {}),
      referencedSectionIds: [],
      unitIds: [],
      mentioningUnitIds: [],
    }
    if (label) {
      const [key] = mentionKeys((obj.kind === 'formula' ? 'Eq. ' : '') + label)
      if (key) {
        const list = byLabelKey[key] ?? []
        if (!list.includes(obj.id)) list.push(obj.id)
        byLabelKey[key] = list
      }
    }
  }

  for (const unit of units) {
    for (const oid of unit.objectIds) {
      const nb = byObjectId[oid]
      if (!nb) continue
      if (!nb.unitIds.includes(unit.id)) nb.unitIds.push(unit.id)
      if (!nb.sectionId) nb.sectionId = unit.sectionId
      for (const sid of unit.referencedSectionIds ?? []) {
        if (!nb.referencedSectionIds.includes(sid)) nb.referencedSectionIds.push(sid)
      }
    }
    for (const oid of unit.mentionedObjectIds) {
      const nb = byObjectId[oid]
      if (!nb) continue
      if (!nb.mentioningUnitIds.includes(unit.id)) nb.mentioningUnitIds.push(unit.id)
      if (!nb.referencedSectionIds.includes(unit.sectionId)) nb.referencedSectionIds.push(unit.sectionId)
    }
  }

  return { byObjectId, byLabelKey }
}

/**
 * Retrieve object-centered candidate units for normalized object keys (`figure:1`,
 * `table:2`, `formula:3`), prioritizing canonical object units first then mentioning discussions.
 */
export function lookupObjectCandidateUnits(
  graph: ObjectGraph,
  objectKeys: readonly string[],
  maxUnits = 8,
): string[] {
  const primaryObjects: string[] = []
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
      const nb = graph.byObjectId[objId]
      if (!nb) continue
      push(primaryObjects, nb.unitIds)
      push(mentions, nb.mentioningUnitIds)
    }
  }

  return [...primaryObjects, ...mentions].slice(0, maxUnits)
}

export interface ExpandedUnit {
  unit: RetrievalUnit
  origin: CandidateOrigin
}

/**
 * Bounded, typed zero-cost structural expansion for already-selected units:
 *   1. Safety-split sibling slices sharing the same `logicalId` (`prevPartId` / `nextPartId`)
 *   2. Exact linked object units (`figure` / `table` / `formula`) for objects mentioned in selected units
 *   3. Immediate physical adjacent prose for standalone display formulas (`physicalPrevId` / `physicalNextId`)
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

    // 1. Extreme safety-split logical siblings.
    if (unit.prevPartId) tryAdd(unit.prevPartId, { channel: 'neighbor', parentUnitId: unit.id })
    if (unit.nextPartId) tryAdd(unit.nextPartId, { channel: 'neighbor', parentUnitId: unit.id })

    // 2. Verified `mentions` objects (complete figure/table/formula unit).
    for (const objId of unit.mentionedObjectIds) {
      const neighborhood = graph.byObjectId[objId]
      if (!neighborhood) continue
      for (const objUnitId of neighborhood.unitIds.slice(0, 1)) {
        tryAdd(objUnitId, { channel: 'object', parentUnitId: unit.id })
      }
    }

    // 3. Immediate adjacent introductory/explanatory prose for standalone display formulas.
    if (unit.kind === 'formula') {
      const prev = unit.physicalPrevId ? unitById.get(unit.physicalPrevId) : undefined
      const next = unit.physicalNextId ? unitById.get(unit.physicalNextId) : undefined
      if (prev?.kind === 'paragraph') tryAdd(prev.id, { channel: 'neighbor', parentUnitId: unit.id })
      if (next?.kind === 'paragraph') tryAdd(next.id, { channel: 'neighbor', parentUnitId: unit.id })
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
