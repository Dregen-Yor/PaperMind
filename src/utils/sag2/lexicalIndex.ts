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

/**
 * Document-level lexical BM25 index with section-masking and weighted RRF across
 * query variants. Computes IDF once across the entire document so section-scoped
 * searches preserve stable statistics.
 */
export function buildDocumentLexicalIndex(units: readonly RetrievalUnit[]): DocumentLexicalIndex {
  const docs = units.map(unit => sag2Tokenize(unit.text))
  const lengths = docs.map(tokens => tokens.length)
  const docCount = docs.length
  const avgdl = docCount > 0 ? lengths.reduce((sum, len) => sum + len, 0) / docCount : 0

  const termFreqs = docs.map(tokens => {
    const map = new Map<string, number>()
    for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1)
    return map
  })

  const docFreqs = new Map<string, number>()
  for (const freq of termFreqs) {
    for (const token of freq.keys()) docFreqs.set(token, (docFreqs.get(token) ?? 0) + 1)
  }

  const idf = (term: string) => {
    const n = docFreqs.get(term) ?? 0
    return n === 0 ? 0 : Math.log(1 + (docCount - n + 0.5) / (n + 0.5))
  }

  const scoreSingleQuery = (
    query: string,
    sectionIds?: ReadonlySet<string>,
    excludeUnitIds?: ReadonlySet<string>,
  ): LexicalHit[] => {
    const terms = sag2Tokenize(query, { dedupe: true })
    if (!terms.length || avgdl === 0) return []
    const hits: LexicalHit[] = []
    for (let i = 0; i < units.length; i++) {
      const unit = units[i]
      if (sectionIds && !sectionIds.has(unit.sectionId)) continue
      if (excludeUnitIds?.has(unit.id)) continue
      let score = 0
      const tfMap = termFreqs[i]
      const dl = lengths[i]
      for (const term of terms) {
        const tf = tfMap.get(term) ?? 0
        if (tf === 0) continue
        score += (idf(term) * tf * (DEFAULT_K1 + 1)) / (tf + DEFAULT_K1 * (1 - DEFAULT_B + (DEFAULT_B * dl) / avgdl))
      }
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

  const topDistinctiveTerms = (
    unitIndices: readonly number[],
    limit: number,
    excluded?: ReadonlySet<string>,
  ): string[] => {
    const scores = new Map<string, number>()
    for (const idx of unitIndices) {
      const tfMap = termFreqs[idx]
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
    unitTerms: (unitIndex: number) => termFreqs[unitIndex]?.keys() ?? [][Symbol.iterator](),
    topDistinctiveTerms,
  }
}
