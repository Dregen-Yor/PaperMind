import type { LLMFn } from '../llm'
import { objectMentions } from '../pdfBlocks'
import { toModelTurn, type ChatTurn } from '../queryRewrite'
import { extractExactIdentifiers } from './lexical'
import { asksForOverview } from './questionScope'

export type QueryIntent = 'overview' | 'object' | 'factual' | 'other'

export interface QueryPlan {
  originalQuery: string
  standaloneQuery: string
  lexicalVariants: string[]
  exactTerms: string[]
  /** Normalized object keys like `figure:1`, `table:2`, `formula:3`. */
  objectReferences: string[]
  /** Explicit section/appendix references like `4.3`, `A`, `3`. */
  sectionReferences: string[]
  intent: QueryIntent
  usedLlm: boolean
  rewritten: boolean
}

const SECTION_REF_PATTERN = /\b(?:section|sec\.?|chapter|ch\.?)\s*(\d+(?:\.\d+)*)\b|\b(?:appendix|app\.?)\s*([A-Z](?:\.\d+)*)\b|第\s*(\d+(?:\.\d+)*)\s*[节章节]|附录\s*([A-Z\d]+(?:\.\d+)*)/gi

export function extractSectionReferences(text: string): string[] {
  const refs = new Set<string>()
  for (const match of text.matchAll(SECTION_REF_PATTERN)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim()
    if (value) refs.add(value.toUpperCase())
  }
  return [...refs]
}

export function extractAllObjectReferences(text: string): string[] {
  return [...new Set(objectMentions(text).map(m => m.key))]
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

/**
 * Build a unified `QueryPlan` combining deterministic local parsing (exact terms,
 * object references, section references, intent) with at most ONE conditional LLM
 * planning call when multi-turn rewrite or cross-lingual expansion is needed.
 */
export async function buildQueryPlan({
  query,
  history,
  needsRewrite,
  needsBilingualExpansion,
  llm,
}: PlanQueryOptions): Promise<QueryPlan> {
  const trimmed = query.trim()
  const objectReferences = extractAllObjectReferences(trimmed)
  const sectionReferences = extractSectionReferences(trimmed)
  const exactTerms = extractExactIdentifiers(trimmed)
  const intent: QueryIntent = objectReferences.length > 0
    ? 'object'
    : asksForOverview(trimmed)
      ? 'overview'
      : 'other'

  if (!llm || (!needsRewrite && !needsBilingualExpansion)) {
    return {
      originalQuery: trimmed,
      standaloneQuery: trimmed,
      lexicalVariants: [],
      exactTerms,
      objectReferences,
      sectionReferences,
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
    'Preserve exact identifiers, acronyms, figure/table/equation numbers, and section numbers.',
    'Return ONLY JSON: {"standaloneQuery":"...","lexicalVariants":["..."]}.',
  ]
  if (needsRewrite && recent) instructions.push(`Conversation:\n${recent}`)
  instructions.push(`Question: ${JSON.stringify(trimmed)}`)

  try {
    const raw = await llm(instructions.join('\n'))
    const parsed = parsePlanJson(raw)
    const standaloneQuery = parsed?.standaloneQuery || trimmed
    const lexicalVariants = parsed?.lexicalVariants ?? []
    return {
      originalQuery: trimmed,
      standaloneQuery,
      lexicalVariants,
      exactTerms: [...new Set([...exactTerms, ...extractExactIdentifiers(standaloneQuery)])],
      objectReferences: [...new Set([...objectReferences, ...extractAllObjectReferences(standaloneQuery)])],
      sectionReferences: [...new Set([...sectionReferences, ...extractSectionReferences(standaloneQuery)])],
      intent,
      usedLlm: true,
      rewritten: standaloneQuery !== trimmed,
    }
  } catch {
    return {
      originalQuery: trimmed,
      standaloneQuery: trimmed,
      lexicalVariants: [],
      exactTerms,
      objectReferences,
      sectionReferences,
      intent,
      usedLlm: true,
      rewritten: false,
    }
  }
}
