import type { LLMFn } from '../llm'
import { objectMentions } from '../pdfBlocks'
import { toModelTurn, type ChatTurn } from '../queryRewrite'
import { extractExactIdentifiers } from './lexical'
import { asksForOverview } from './questionScope'
import { extractSectionReferences } from './sectionRefs'

export { extractSectionReferences }

export type QueryIntent = 'overview' | 'object' | 'factual' | 'other'

export interface QueryPlan {
  originalQuery: string
  standaloneQuery: string
  lexicalVariants: string[]
  exactTerms: string[]
  /** Normalized object keys like `figure:1`, `table:2`, `formula:3`. */
  objectReferences: string[]
  /** Explicit section/appendix references like `4.4`, `A`, `3`. */
  sectionReferences: string[]
  intent: QueryIntent
  usedLlm: boolean
  rewritten: boolean
}

export function extractAllObjectReferences(text: string): string[] {
  return [...new Set(objectMentions(text.normalize('NFKC')).map(m => m.key))]
}

export function hasCrossScriptGap(query: string, paperTexts: Iterable<string>): boolean {
  const queryHan = query.match(/\p{Script=Han}/gu)?.length ?? 0
  const queryLatin = query.match(/\p{Script=Latin}/gu)?.length ?? 0
  if (queryHan === 0 && queryLatin === 0) return false

  let paperHan = 0
  let paperLatin = 0
  for (const text of paperTexts) {
    paperHan += text.match(/\p{Script=Han}/gu)?.length ?? 0
    paperLatin += text.match(/\p{Script=Latin}/gu)?.length ?? 0
    if (paperHan + paperLatin >= 4000) break
  }
  if (paperHan + paperLatin === 0) return false

  const paperIsLatin = paperLatin >= (paperHan + paperLatin) * 0.7
  const paperIsHan = paperHan >= (paperHan + paperLatin) * 0.7

  // Trigger bilingual planning whenever a Chinese conceptual query targets a Latin paper
  // (even if the query contains an English acronym like "LoRA"), or vice versa.
  if (paperIsLatin && queryHan >= 3) return true
  if (paperIsHan && queryLatin >= 6 && queryHan === 0) return true
  return false
}

function parsePlanJson(raw: string): { standaloneQuery?: string; lexicalVariants?: string[] } | null {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>
    const standaloneQuery = typeof parsed.standaloneQuery === 'string' ? parsed.standaloneQuery.trim() : undefined
    const lexicalVariants = Array.isArray(parsed.lexicalVariants)
      ? [...new Set(parsed.lexicalVariants.filter((x): x is string => typeof x === 'string').map(s => s.trim()).filter(Boolean))].slice(0, 6)
      : undefined
    return { standaloneQuery, lexicalVariants }
  } catch {
    return null
  }
}

export interface PlanQueryOptions {
  query: string
  history: readonly ChatTurn[]
  needsRewrite: boolean
  needsBilingualExpansion: boolean
  llm?: LLMFn
}

function hasConflictingRefs(candidateRefs: readonly string[], authoritativeRefs: readonly string[]): boolean {
  if (!authoritativeRefs.length || !candidateRefs.length) return false
  const allowed = new Set(authoritativeRefs)
  return candidateRefs.some(ref => !allowed.has(ref))
}

/**
 * Build a unified `QueryPlan` combining deterministic local parsing (exact terms,
 * object references, section references, intent) with at most ONE conditional LLM
 * planning call when multi-turn rewrite or cross-lingual expansion is needed.
 *
 * When the user supplied explicit section or object references, any conflicting LLM
 * rewrite or lexical variant introducing incompatible structural references is rejected
 * so downstream routing and decision models never drift to the wrong section/object.
 */
export async function buildQueryPlan({
  query,
  history,
  needsRewrite,
  needsBilingualExpansion,
  llm,
}: PlanQueryOptions): Promise<QueryPlan> {
  const trimmed = query.trim()
  const originalObjectReferences = extractAllObjectReferences(trimmed)
  const originalSectionReferences = extractSectionReferences(trimmed)
  const originalExactTerms = extractExactIdentifiers(trimmed)
  const intent: QueryIntent = originalObjectReferences.length > 0
    ? 'object'
    : asksForOverview(trimmed)
      ? 'overview'
      : 'other'

  if (!llm || (!needsRewrite && !needsBilingualExpansion)) {
    return {
      originalQuery: trimmed,
      standaloneQuery: trimmed,
      lexicalVariants: [],
      exactTerms: originalExactTerms,
      objectReferences: originalObjectReferences,
      sectionReferences: originalSectionReferences,
      intent,
      usedLlm: false,
      rewritten: false,
    }
  }

  const recent = history
    .filter(turn => turn.content.trim().length > 0)
    .slice(-4)
    .map(toModelTurn)
    .map(turn => `${turn.role}: ${turn.content}`)
    .join('\n')

  const instructions = [
    'Prepare a retrieval plan for searching an academic PDF.',
    needsRewrite && recent
      ? 'Resolve pronouns and ellipses using the conversation history into a self-contained `standaloneQuery`.'
      : 'Keep `standaloneQuery` faithful to the user question.',
    needsBilingualExpansion
      ? 'Provide 3 to 6 concise English and Chinese `lexicalVariants` (technical terms, synonyms, and concept equivalents) for lexical search.'
      : 'Optionally provide 2 to 4 concise `lexicalVariants` if helpful.',
    'Preserve exact identifiers, acronyms, figure/table/equation numbers, and section numbers verbatim.',
    'Return ONLY JSON: {"standaloneQuery":"...","lexicalVariants":["..."]}.',
  ]
  if (needsRewrite && recent) instructions.push(`Conversation:\n${recent}`)
  instructions.push(`Question: ${JSON.stringify(trimmed)}`)

  try {
    const raw = await llm(instructions.join('\n'))
    const parsed = parsePlanJson(raw)
    const rawStandalone = parsed?.standaloneQuery || trimmed
    const rawVariants = parsed?.lexicalVariants ?? []

    const rewrittenSectionRefs = extractSectionReferences(rawStandalone)
    const rewrittenObjectRefs = extractAllObjectReferences(rawStandalone)
    const conflictsSection = hasConflictingRefs(rewrittenSectionRefs, originalSectionReferences)
    const conflictsObject = hasConflictingRefs(rewrittenObjectRefs, originalObjectReferences)
    // Require EVERY explicit user section and object reference to survive rewriting (blocks partial drops!).
    const droppedUserSection = originalSectionReferences.some(r => !rewrittenSectionRefs.includes(r))
    const droppedUserObject = originalObjectReferences.some(r => !rewrittenObjectRefs.includes(r))
    // Symmetric cross-category guard: block planner-invented section OR object obligations.
    const inventedSectionOnExplicitObject = originalObjectReferences.length > 0
      && originalSectionReferences.length === 0
      && rewrittenSectionRefs.length > 0
    const inventedObjectOnExplicitSection = originalSectionReferences.length > 0
      && originalObjectReferences.length === 0
      && rewrittenObjectRefs.length > 0

    const rewriteRejected = conflictsSection
      || conflictsObject
      || droppedUserSection
      || droppedUserObject
      || inventedSectionOnExplicitObject
      || inventedObjectOnExplicitSection

    const standaloneQuery = rewriteRejected ? trimmed : rawStandalone

    // Derive ALL structural references and exact identifiers strictly from the accepted query.
    const acceptedSectionRefs = extractSectionReferences(standaloneQuery)
    const acceptedObjectRefs = extractAllObjectReferences(standaloneQuery)

    const sectionReferences = originalSectionReferences.length > 0
      ? originalSectionReferences
      : (!rewriteRejected && needsRewrite ? acceptedSectionRefs : [])
    const objectReferences = originalObjectReferences.length > 0
      ? originalObjectReferences
      : (!rewriteRejected && needsRewrite ? acceptedObjectRefs : [])

    // Filter out any lexical variants introducing structural references incompatible with accepted scope,
    // including cross-category inventions (e.g. "Table 9" on an explicit "Section 2" query) even when the
    // standalone rewrite itself was accepted.
    const hasAuthoritativeScope = sectionReferences.length > 0 || objectReferences.length > 0
    const lexicalVariants = rawVariants.filter(variant => {
      const varSections = extractSectionReferences(variant)
      const varObjects = extractAllObjectReferences(variant)
      if (hasConflictingRefs(varSections, sectionReferences)) return false
      if (hasConflictingRefs(varObjects, objectReferences)) return false
      if ((hasAuthoritativeScope || rewriteRejected) && sectionReferences.length === 0 && varSections.length > 0) return false
      if ((hasAuthoritativeScope || rewriteRejected) && objectReferences.length === 0 && varObjects.length > 0) return false
      return true
    })

    const exactTerms = standaloneQuery === trimmed
      ? originalExactTerms
      : [...new Set([...originalExactTerms, ...extractExactIdentifiers(standaloneQuery)])]

    return {
      originalQuery: trimmed,
      standaloneQuery,
      lexicalVariants,
      exactTerms,
      objectReferences,
      sectionReferences,
      intent,
      usedLlm: true,
      rewritten: standaloneQuery !== trimmed,
    }
  } catch {
    return {
      originalQuery: trimmed,
      standaloneQuery: trimmed,
      lexicalVariants: [],
      exactTerms: originalExactTerms,
      objectReferences: originalObjectReferences,
      sectionReferences: originalSectionReferences,
      intent,
      usedLlm: true,
      rewritten: false,
    }
  }
}
