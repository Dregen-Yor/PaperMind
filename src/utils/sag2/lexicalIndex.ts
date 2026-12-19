import { isStopWord, sag2Tokenize } from './lexical'
import type { RetrievalUnit } from './units'

export interface LexicalHit {
  unitId: string
  index: number
  score: number
}

export interface LexicalSearchOptions {
  sectionIds?: ReadonlySet<string>
  excludeUnitIds?: ReadonlySet<string>
  limit?: number
  rrfK?: number
}

export interface DocumentLexicalIndex {
  search: (queries: readonly string[], options?: LexicalSearchOptions) => LexicalHit[]
  idf: (term: string) => number
  unitTerms: (unitIndex: number) => IterableIterator<string>
  topDistinctiveTerms: (unitIndices: readonly number[], limit: number, excluded?: ReadonlySet<string>) => string[]
}

const DEFAULT_K1 = 1.2
const DEFAULT_B = 0.75
const DEFAULT_RRF_K = 60

// Field weights for structure-aware lexical scoring (body statistics remain strictly isolated).
const WEIGHT_BODY = 1.0
const WEIGHT_LEAF_HEADING = 0.4
const WEIGHT_ANCESTOR_HEADING = 0.15
const WEIGHT_OBJECT_LABEL = 0.5

interface FieldIndex {
  termFreqs: Map<string, number>[]
  lengths: number[]
  docFreqs: Map<string, number>
  avgdl: number
}

function buildFieldIndex(tokenLists: string[][]): FieldIndex {
  const lengths = tokenLists.map(t => t.length)
  const nonEmptyCount = lengths.filter(l => l > 0).length
  const totalLen = lengths.reduce((sum, l) => sum + l, 0)
  const avgdl = nonEmptyCount > 0 ? totalLen / nonEmptyCount : 0

  const termFreqs = tokenLists.map(tokens => {
    const map = new Map<string, number>()
    for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1)
    return map
  })

  const docFreqs = new Map<string, number>()
  for (const freq of termFreqs) {
    for (const token of freq.keys()) docFreqs.set(token, (docFreqs.get(token) ?? 0) + 1)
  }

  return { termFreqs, lengths, docFreqs, avgdl }
}

function fieldIdf(field: FieldIndex, docCount: number, term: string): number {
  const n = field.docFreqs.get(term) ?? 0
  return n === 0 ? 0 : Math.log(1 + (docCount - n + 0.5) / (n + 0.5))
}

function scoreField(field: FieldIndex, docCount: number, unitIndex: number, terms: readonly string[]): number {
  if (field.avgdl === 0) return 0
  const dl = field.lengths[unitIndex]
  if (dl === 0) return 0
  const tfMap = field.termFreqs[unitIndex]
  let score = 0
  for (const term of terms) {
    const tf = tfMap.get(term) ?? 0
    if (tf === 0) continue
    score += (fieldIdf(field, docCount, term) * tf * (DEFAULT_K1 + 1))
      / (tf + DEFAULT_K1 * (1 - DEFAULT_B + (DEFAULT_B * dl) / field.avgdl))
  }
  return score
}

function splitHeadingFields(heading: string | undefined): { leaf: string; ancestors: string } {
  if (!heading) return { leaf: '', ancestors: '' }
  const parts = heading.split(' > ').map(p => p.trim()).filter(Boolean)
  if (!parts.length) return { leaf: '', ancestors: '' }
  return {
    leaf: parts[parts.length - 1],
    ancestors: parts.slice(0, -1).join(' '),
  }
}

/**
 * Field-aware document-level lexical BM25 index with semantic section masking and
 * weighted RRF across query variants.
 *
 * - Body text, leaf heading (including section number), ancestor headings, and object labels
 *   are indexed in separate fields so headings/labels enhance recall without distorting
 *   body length normalization, document frequencies, or `topDistinctiveTerms`.
 * - Section masking matches units either owned by or semantically referenced by `sectionIds`.
 */
export function buildDocumentLexicalIndex(units: readonly RetrievalUnit[]): DocumentLexicalIndex {
  const docCount = units.length
  const bodyField = buildFieldIndex(units.map(unit => sag2Tokenize(unit.text)))
  const headingParts = units.map(unit => splitHeadingFields(unit.heading))
  const leafHeadingField = buildFieldIndex(headingParts.map(h => sag2Tokenize(h.leaf)))
  const ancestorHeadingField = buildFieldIndex(headingParts.map(h => sag2Tokenize(h.ancestors)))
  const labelField = buildFieldIndex(units.map(unit => sag2Tokenize(unit.label ?? '')))

  const idf = (term: string) => fieldIdf(bodyField, docCount, term)

  const unitInSections = (unit: RetrievalUnit, sectionIds: ReadonlySet<string>): boolean =>
    sectionIds.has(unit.sectionId)
    || Boolean(unit.referencedSectionIds?.some(sid => sectionIds.has(sid)))

  const scoreSingleQuery = (
    query: string,
    sectionIds?: ReadonlySet<string>,
    excludeUnitIds?: ReadonlySet<string>,
  ): LexicalHit[] => {
    const terms = sag2Tokenize(query, { dedupe: true })
    if (!terms.length || docCount === 0) return []
    const hits: LexicalHit[] = []
    for (let i = 0; i < units.length; i++) {
      const unit = units[i]
      if (sectionIds && !unitInSections(unit, sectionIds)) continue
      if (excludeUnitIds?.has(unit.id)) continue
      const score = WEIGHT_BODY * scoreField(bodyField, docCount, i, terms)
        + WEIGHT_LEAF_HEADING * scoreField(leafHeadingField, docCount, i, terms)
        + WEIGHT_ANCESTOR_HEADING * scoreField(ancestorHeadingField, docCount, i, terms)
        + WEIGHT_OBJECT_LABEL * scoreField(labelField, docCount, i, terms)
      if (score > 0 && Number.isFinite(score)) {
        hits.push({ unitId: unit.id, index: i, score })
      }
    }
    return hits.sort((a, b) => b.score - a.score || a.index - b.index)
  }

  const search = (queries: readonly string[], options: LexicalSearchOptions = {}): LexicalHit[] => {
    const uniqueQueries = [...new Set(queries.map(q => q.trim()).filter(Boolean))]
    if (!uniqueQueries.length) return []
    const { sectionIds, excludeUnitIds, limit = 20, rrfK = DEFAULT_RRF_K } = options

    if (uniqueQueries.length === 1) {
      return scoreSingleQuery(uniqueQueries[0], sectionIds, excludeUnitIds).slice(0, limit)
    }

    const fused = new Map<number, number>()
    for (const [qIndex, query] of uniqueQueries.entries()) {
      const weight = qIndex === 0 ? 1.2 : 1.0
      const ranked = scoreSingleQuery(query, sectionIds, excludeUnitIds)
      for (let rank = 0; rank < ranked.length; rank++) {
        const hit = ranked[rank]
        fused.set(hit.index, (fused.get(hit.index) ?? 0) + weight / (rrfK + rank + 1))
      }
    }

    return [...fused.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, limit)
      .map(([index, score]) => ({ unitId: units[index].id, index, score }))
  }

  // Strictly body-only distinctive term extraction so repeated headings never hijack Hop 2 bridge terms.
  const topDistinctiveTerms = (
    unitIndices: readonly number[],
    limit: number,
    excluded?: ReadonlySet<string>,
  ): string[] => {
    const scores = new Map<string, number>()
    for (const idx of unitIndices) {
      const tfMap = bodyField.termFreqs[idx]
      if (!tfMap) continue
      for (const [term, tf] of tfMap.entries()) {
        if ([...term].length <= 1 || isStopWord(term) || excluded?.has(term) || !/\p{L}/u.test(term)) continue
        const weight = idf(term) * Math.log(1 + tf)
        if (weight > 0) scores.set(term, (scores.get(term) ?? 0) + weight)
      }
    }
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([term]) => term)
  }

  return {
    search,
    idf,
    unitTerms: (unitIndex: number) => bodyField.termFreqs[unitIndex]?.keys() ?? [][Symbol.iterator](),
    topDistinctiveTerms,
  }
}
