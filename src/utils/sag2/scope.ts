import { splitEvidenceSentencesWithOffsets } from './citations'
import type { ScopeCoverage, ScopeTargetCoverage } from './diagnostics'
import type { Sag2HierarchyData } from './index'
import { isStopWord, normalizeSubscripts } from './lexical'
import type { QueryPlan } from './queryPlan'
import { extractSectionNumber, extractSectionReferences, formatScopeSectionKey, normalizeSectionNumber } from './sectionRefs'
import type { RetrievalUnit } from './units'

export interface ExplicitTarget {
  target: string
  kind: 'section' | 'object'
  resolved: boolean
  unitIds: string[]
  emptyReason?: ScopeTargetCoverage['emptyReason']
}

export interface RetrievalScope {
  explicitTargets: ExplicitTarget[]
  rootIds: Set<string>
  allowedSectionIds: Set<string>
  explicitLeafSingleTargets: Set<string>
  explicitObjectUnitIds: Set<string>
  targetsByUnitId: Map<string, string[]>
  unitById: Map<string, RetrievalUnit>
  sectionsByNumber: Map<string, string[]>
  unitsByRegion: Map<string, Set<string>>
  isUnitCitable: (id: string) => boolean
}

export function resolveScope(hierarchy: Sag2HierarchyData, plan: QueryPlan, kPrime: number): RetrievalScope {
  const { units, sections, objectGraph } = hierarchy
  const unitById = new Map(units.map(unit => [unit.id, unit]))
  const explicitTargets: ExplicitTarget[] = []
  const rootIds = new Set<string>()
  const allowedSectionIds = new Set<string>()
  const explicitLeafSingleTargets = new Set<string>()
  const explicitObjectUnitIds = new Set<string>()
  const targetsByUnitId = new Map<string, string[]>()
  const unitsByRegion = new Map<string, Set<string>>()
  const cache = new Map<string, boolean>()
  function isUnitCitable(id: string) {
    const cached = cache.get(id)
    if (cached !== undefined) return cached
    const unit = unitById.get(id)
    const ok = !!unit && splitEvidenceSentencesWithOffsets(unit.text, unit.kind).length > 0
    cache.set(id, ok)
    return ok
  }

  function add(region: string, id: string) {
    if (!unitById.has(id)) return
    const bucket = unitsByRegion.get(region) ?? new Set<string>()
    bucket.add(id)
    unitsByRegion.set(region, bucket)
  }
  function register(target: string, kind: ExplicitTarget['kind'], resolved: boolean, ids: string[]) {
    const unitIds = ids.filter(isUnitCitable)
    const entry: ExplicitTarget = { target, kind, resolved, unitIds }
    if (resolved && !unitIds.length) entry.emptyReason = ids.length ? 'uncitable-evidence' : 'empty-section'
    explicitTargets.push(entry)
    for (const id of unitIds) {
      const keys = targetsByUnitId.get(id) ?? []
      keys.push(target)
      targetsByUnitId.set(id, keys)
    }
    return entry
  }

  const sectionsByNumber = new Map<string, string[]>()
  const children = new Map<string, string[]>()
  for (const section of sections) {
    children.set(section.id, section.childIds)
    const number = section.sectionNumber ?? extractSectionNumber(section.title)
    if (!number) continue
    const key = normalizeSectionNumber(number)
    const ids = sectionsByNumber.get(key) ?? []
    ids.push(section.id)
    sectionsByNumber.set(key, ids)
  }

  // Index floating objects under every verified owner and their physical host.
  const unitsBySectionId = new Map<string, RetrievalUnit[]>()
  for (const unit of units) {
    const owners = new Set([unit.sectionId])
    if (unit.kind !== 'paragraph') {
      if (unit.physicalSectionId) owners.add(unit.physicalSectionId)
      for (const id of unit.referencedSectionIds ?? []) owners.add(id)
    }
    for (const id of owners) {
      const bucket = unitsBySectionId.get(id) ?? []
      bucket.push(unit)
      unitsBySectionId.set(id, bucket)
    }
  }

  for (const ref of plan.sectionReferences) {
    const roots = sectionsByNumber.get(normalizeSectionNumber(ref)) ?? []
    for (const id of roots) rootIds.add(id)
    const subtree = new Set(roots)
    const members = new Set<RetrievalUnit>()
    // Set iteration visits newly added descendants once, including overlapping roots.
    for (const id of subtree) {
      allowedSectionIds.add(id)
      for (const child of children.get(id) ?? []) subtree.add(child)
      for (const unit of unitsBySectionId.get(id) ?? []) members.add(unit)
    }
    const body = [...members].filter(u => u.kind === 'paragraph')
    const genuine = body.some(u => u.sourceSpans.some(sp => sp.kind === 'paragraph') && isUnitCitable(u.id))
    const objects = genuine ? [] : [...members].filter(u => u.kind !== 'paragraph')
    // A floating object may have its semantic owner outside its physical host.
    for (const unit of objects) {
      if (unit.physicalSectionId && subtree.has(unit.physicalSectionId)) add(unit.physicalSectionId, unit.id)
    }
    const candidates = objects.length ? objects : body
    const entry = register(formatScopeSectionKey(ref), 'section', !!subtree.size, candidates.map(u => u.id))
    if (subtree.size === 1 && entry.unitIds.length && entry.unitIds.length <= kPrime) {
      explicitLeafSingleTargets.add(entry.target)
    }
  }

  for (const key of plan.objectReferences) {
    const objectIds = objectGraph.byLabelKey[key] ?? []
    const ids = new Set<string>()
    for (const objectId of objectIds) {
      const object = objectGraph.byObjectId[objectId]
      for (const id of object?.unitIds ?? []) {
        const unit = unitById.get(id)
        if (!unit) continue
        ids.add(id)
        explicitObjectUnitIds.add(id)
        add(unit.sectionId, id)
      }
      if (!plan.sectionReferences.length) {
        for (const id of object?.mentioningUnitIds ?? []) {
          const unit = unitById.get(id)
          if (unit) add(unit.sectionId, id)
        }
      }
    }
    register('object:' + key, 'object', !!objectIds.length, [...ids])
  }

  if (!explicitTargets.length) for (const section of sections) allowedSectionIds.add(section.id)
  for (const unit of units) {
    if (allowedSectionIds.has(unit.sectionId)) add(unit.sectionId, unit.id)
    for (const id of unit.referencedSectionIds ?? []) {
      if (allowedSectionIds.has(id)) add(id, unit.id)
    }
  }
  return {
    explicitTargets, rootIds, allowedSectionIds, explicitLeafSingleTargets, explicitObjectUnitIds,
    targetsByUnitId, unitById, unitsByRegion, sectionsByNumber, isUnitCitable,
  }
}

export function scopeCoverage(
  scope: RetrievalScope,
  retained: ReadonlySet<string>,
  pruned: ReadonlySet<string>,
): ScopeCoverage {
  const targets = scope.explicitTargets.map<ScopeTargetCoverage>(({ unitIds, ...target }) => {
    const requiredUnitIds = unitIds.filter(id => retained.has(id))
    return {
      ...target, searchableUnitCount: unitIds.length,
      intentionallyPrunedUnitIds: unitIds.filter(id => pruned.has(id)),
      budgetOmittedUnitIds: [],
      requiredUnitIds, includedUnitIds: [...requiredUnitIds], omittedUnitIds: [], clippedUnitIds: [],
      complete: target.resolved && requiredUnitIds.length > 0,
    }
  })
  const requiredUnitIds = [...new Set(targets.flatMap(t => t.requiredUnitIds))]
  return {
    targets, requiredUnitIds, includedUnitIds: [...requiredUnitIds],
    omittedUnitIds: [], complete: targets.every(t => t.complete),
  }
}

const definition = /\b(?:defin(?:e|es|ed|ing|ition|itions)|notation|terminology)\b|定义|符号说明/i
const sentenceBoundary = /(?<=[。！？!?])|(?<!\b(?:secs?|chs?|app))\.\s+/iu
const genericTerms = /\b(?:sections?|secs?|chapters?|appendix|appendices|terms?|symbols?|concepts?|figures?|tables?|equations?|notation|terminology|defin(?:e|es|ed|ing|ition|itions))\b|定义|符号说明|章节|第|小节|附录|参见|如下/gi
const predicate = /\b(?:represents?|denotes?|means|refers?|referred|calls?|called|terms?|termed|shows?|equals?|gives?|provides?|uses?|controls|is|are|was|were|as|in|from|for)\b|表示|代表|指的是/gi
const definitionBoundary = /\b(?:(?:is|are|was|were)\s+)?(?:defined|denotes?|represents?|refers?\s+to|means|equals?)\b|[=∈]|定义为?|表示|代表|是指/i
const subjectCue = /\b(?:defines?|defining|definitions? of|notation|terminology)\b|符号说明/i
const symbolCue = /(?:\b(?:notation|symbol|matrix|variable|vector|set|operator|constant|parameter|term|let|where)\s+|(?:符号|记号|变量|矩阵)\s*)\$?([a-z](?:_\w+)?)\b/gi

interface DefinitionSubject {
  symbols: Set<string>
  phrase: string
}

function withoutArguments(text: string): string {
  // Ignore nested arguments as well as commas and predicates inside them.
  let depth = 0
  let result = ''
  for (const char of text) {
    if (char === '(' || char === '（') depth++
    else if (char === ')' || char === '）') depth = Math.max(0, depth - 1)
    else if (!depth) result += char
  }
  return result
}

function conceptPhrase(subject: string, symbols: Set<string>): string {
  // Compare the actual phrase in order, without retrieval stems or synonyms.
  const words = subject.replace(genericTerms, ' ').replace(predicate, ' ').match(/[\p{L}\d_-]+/gu) ?? []
  // Keep modifiers on both sides of stop words, e.g. "variance of optical margin".
  return words.filter(word => !symbols.has(word) && !isStopWord(word)).join(' ').toLowerCase()
}

function definitionSubject(sentence: string): DefinitionSubject {
  const normalized = normalizeSubscripts(withoutArguments(sentence))
  const left = normalized.split(definitionBoundary, 1)[0].split(/[,，;；]/u).at(-1)!.trim()
  const cue = subjectCue.exec(left)
  const subject = cue ? left.slice(cue.index + cue[0].length).split(predicate, 1)[0] : left
  const symbols = new Set(subject.match(/\p{Script=Greek}(?:_[\w\p{Script=Greek}]+)?/gu) ?? [])
  for (const match of subject.matchAll(symbolCue)) {
    if (match[1] !== 'a') symbols.add(match[1])
  }
  const terminal = /\b([A-Za-z](?:_\w+)?)\b\$?\s*$/.exec(subject)
  if (terminal && terminal[1] !== 'a') symbols.add(terminal[1])

  return { symbols, phrase: conceptPhrase(subject, symbols) }
}

function sameSubject(reference: DefinitionSubject, candidate: DefinitionSubject): boolean {
  if (reference.phrase !== candidate.phrase) return false
  if (!reference.symbols.size && !candidate.symbols.size) return !!reference.phrase
  return [...reference.symbols].some(symbol => candidate.symbols.has(symbol))
}

/** Bind each concept to the section referenced in its own sentence. */
export function referencedDefinitions(
  scope: RetrievalScope,
  hierarchy: Sag2HierarchyData,
  evidence: RetrievalUnit[],
): RetrievalUnit[] {
  const subjectsBySection = new Map<string, DefinitionSubject[]>()
  for (const unit of evidence) {
    for (const sentence of unit.text.split(sentenceBoundary)) {
      if (!definition.test(sentence)) continue
      const subject = definitionSubject(sentence)
      for (const ref of extractSectionReferences(sentence)) {
        for (const id of scope.sectionsByNumber.get(normalizeSectionNumber(ref)) ?? []) {
          if (scope.allowedSectionIds.has(id)) continue
          const subjects = subjectsBySection.get(id) ?? []
          subjects.push(subject)
          subjectsBySection.set(id, subjects)
        }
      }
    }
  }
  if (!subjectsBySection.size) return []
  return hierarchy.units.filter(unit => {
    const required = subjectsBySection.get(unit.sectionId)
    if (!required || unit.kind !== 'paragraph' || !scope.isUnitCitable(unit.id)) return false
    return unit.text.split(sentenceBoundary).some(sentence => {
      if (!definition.test(sentence)) return false
      const candidate = definitionSubject(sentence)
      return required.some(subject => sameSubject(subject, candidate))
    })
  })
}

const introSectionHeading = /^(?:\d+(?:\.\d+)*\.?\s*)?(?:(?:abstract|introduction|overview|background|related\s+work|conclusions?|summary)\b|(?:开篇与摘要|摘要|引言|绪论|背景|相关工作|结论|总结)(?:$|\s|[:：—–-]))/i

function isIntroSection(title: string | undefined): boolean {
  return !!title && introSectionHeading.test(title.trim())
}

export function objectDiscussionUnits(
  scope: RetrievalScope,
  hierarchy: Sag2HierarchyData,
  plan: QueryPlan,
): RetrievalUnit[] {
  if (!plan.objectReferences.length) return []
  const sectionTitles = new Map(hierarchy.sections.map(s => [s.id, s.title]))
  const ownerSections = new Set<string>()
  const fallbackNeighborSeeds: RetrievalUnit[] = []
  const mentions: RetrievalUnit[] = []
  const seenMention = new Set<string>()
  for (const key of plan.objectReferences) {
    for (const objectId of hierarchy.objectGraph.byLabelKey[key] ?? []) {
      const object = hierarchy.objectGraph.byObjectId[objectId]
      if (!object || object.kind === 'formula') continue
      const objectUnits = object.unitIds
        .map(id => scope.unitById.get(id))
        .filter((u): u is RetrievalUnit => !!u)
      const mentionedSections = [...new Set(object.referencedSectionIds)]
      const substantiveMentions = mentionedSections.filter(id => !isIntroSection(sectionTitles.get(id)))
      if (substantiveMentions.length) {
        for (const id of substantiveMentions) ownerSections.add(id)
      } else if (mentionedSections.length) {
        // Introductory forward pointers stay bounded to mention neighbors; recover the
        // object's own physical discussion section when it is a substantive section.
        for (const unit of objectUnits) {
          const physical = unit.physicalSectionId ?? unit.sectionId
          if (!isIntroSection(sectionTitles.get(physical))) ownerSections.add(physical)
        }
      } else {
        for (const unit of objectUnits) {
          if (!isIntroSection(sectionTitles.get(unit.sectionId))) ownerSections.add(unit.sectionId)
          else fallbackNeighborSeeds.push(unit)
        }
      }
      for (const id of object.mentioningUnitIds) {
        if (seenMention.has(id)) continue
        seenMention.add(id)
        const unit = scope.unitById.get(id)
        if (unit) mentions.push(unit)
      }
    }
  }
  const result = new Map<string, RetrievalUnit>()
  const addParagraph = (unit: RetrievalUnit | undefined) => {
    if (unit?.kind === 'paragraph' && scope.isUnitCitable(unit.id)) result.set(unit.id, unit)
  }
  if (ownerSections.size) {
    for (const unit of hierarchy.units) {
      if (ownerSections.has(unit.sectionId)) addParagraph(unit)
    }
  }
  for (const mention of mentions) {
    addParagraph(mention)
    if (ownerSections.has(mention.sectionId)) continue
    for (const neighborId of [mention.physicalPrevId, mention.physicalNextId]) {
      const neighbor = neighborId ? scope.unitById.get(neighborId) : undefined
      if (neighbor?.sectionId === mention.sectionId) addParagraph(neighbor)
    }
  }
  for (const seed of fallbackNeighborSeeds) {
    for (const neighborId of [seed.physicalPrevId, seed.physicalNextId]) {
      const neighbor = neighborId ? scope.unitById.get(neighborId) : undefined
      if (neighbor?.sectionId === seed.sectionId) addParagraph(neighbor)
    }
  }
  return [...result.values()].sort((a, b) => a.order - b.order)
}

export function withSupplementaryUnits(scope: RetrievalScope, units: RetrievalUnit[]): RetrievalScope {
  if (!units.length) return scope
  const unitsByRegion = new Map(scope.unitsByRegion)
  for (const unit of units) {
    const bucket = unitsByRegion.get(unit.sectionId)
    if (bucket && bucket !== scope.unitsByRegion.get(unit.sectionId)) bucket.add(unit.id)
    else unitsByRegion.set(unit.sectionId, new Set([...(bucket ?? []), unit.id]))
  }
  return { ...scope, unitsByRegion }
}
