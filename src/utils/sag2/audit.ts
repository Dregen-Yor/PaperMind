import type { AuditCategory, AuditVerdict, EvidenceAudit, EvidenceRole } from './decision'
import { isStopWord } from './lexical'
import type { RetrievalUnit } from './units'

const PROB_EPSILON = 1e-9
export const AUDIT_SUFFICIENT_THRESHOLD = 0.80
export const AUDIT_NOISE_THRESHOLD = 0.50
export const IRRELEVANT_DROP_THRESHOLD = 0.80
export const REDUNDANT_DROP_THRESHOLD = 0.80

export function deriveAuditVerdict(coverage: EvidenceAudit['coverage'], noise: EvidenceAudit['noise']): AuditVerdict {
  if (coverage === 'insufficient') return 'insufficient'
  return noise === 'overflow' ? 'overflow' : 'just_right'
}

/** Bound both the model prompt and subsequent local lexical work. */
export function boundedSearchTerms(values: Iterable<string>): string[] {
  const terms = new Set<string>()
  let remaining = 320
  for (const value of values) {
    const limit = Math.min(80, remaining)
    if (limit <= 0 || terms.size === 6) break
    const cleaned = value.replace(/\S{49,}/gu, ' ').trim().replace(/\s+/gu, ' ')
    const term = cleaned.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
    if (!term || terms.has(term)) continue
    terms.add(term)
    remaining -= term.length + 2
  }
  return [...terms]
}

interface ChatRoles {
  unitIds: readonly string[]
  sufficient: boolean
  unitRoles: Record<string, unknown>
  missingHints?: readonly string[]
  transportCalls?: number
  reduced?: boolean
}

export function buildAuditFromChatRoles({
  unitIds, sufficient, unitRoles, missingHints = [], transportCalls = 1, reduced = false,
}: ChatRoles): EvidenceAudit {
  const roles = new Map<string, EvidenceRole>(unitIds.map(id => [id, 'supporting']))
  for (const [id, role] of Object.entries(unitRoles)) {
    if (!roles.has(id) || (role !== 'essential' && role !== 'supporting'
      && role !== 'redundant' && role !== 'irrelevant')) {
      throw new Error('SAG2 证据审核返回的单元或角色无效。')
    }
    roles.set(id, role)
  }
  const keepIds: string[] = []
  const dropIds: string[] = []
  for (const [id, role] of roles) {
    if (role === 'irrelevant' || role === 'redundant') dropIds.push(id)
    else keepIds.push(id)
  }
  const coverage = sufficient ? 'sufficient' : 'insufficient'
  const noise = dropIds.length ? 'overflow' : 'clean'
  return {
    coverage, noise, verdict: deriveAuditVerdict(coverage, noise),
    unitRoles: Object.fromEntries(roles), keepIds, dropIds,
    missingHints: boundedSearchTerms(missingHints),
    reduced, transportCalls,
  }
}

interface ChoiceProbabilities {
  unitIds: readonly string[]
  probabilities?: Record<AuditCategory, number>
  unitRoleProbs: Record<string, Record<EvidenceRole, number>>
  transportCalls?: number
  reduced?: boolean
}

export function buildAuditFromChoiceProbabilities({
  unitIds, probabilities, unitRoleProbs, transportCalls, reduced,
}: ChoiceProbabilities): EvidenceAudit {
  const unitRoles = Object.fromEntries(unitIds.map(id => {
    const p = unitRoleProbs[id]
    if (p && p.irrelevant + PROB_EPSILON >= IRRELEVANT_DROP_THRESHOLD) return [id, 'irrelevant']
    if (p && p.redundant + PROB_EPSILON >= REDUNDANT_DROP_THRESHOLD) return [id, 'redundant']
    return [id, p?.essential > 0.5 ? 'essential' : 'supporting']
  }))
  // Grouped views support per-unit labels but no joint distribution.
  const sufficientProb = probabilities ? probabilities.just_right + probabilities.overflow : 0
  const audit = buildAuditFromChatRoles({
    unitIds, unitRoles, sufficient: sufficientProb + PROB_EPSILON >= AUDIT_SUFFICIENT_THRESHOLD, transportCalls, reduced,
  })
  if (!probabilities) return { ...audit, auditMode: 'choice', reduced: true, unitRoleProbs }
  const noiseProb = probabilities.overflow + probabilities.insufficient_and_overflow
  const noise = noiseProb + PROB_EPSILON >= AUDIT_NOISE_THRESHOLD ? 'overflow' : 'clean'
  return {
    ...audit, noise, verdict: deriveAuditVerdict(audit.coverage, noise),
    sufficientProb, noiseProb, probabilities, unitRoleProbs, auditMode: 'choice',
  }
}

interface PruningInput {
  evidence: readonly RetrievalUnit[]
  audit: EvidenceAudit
  targetsByUnitId: ReadonlyMap<string, readonly string[]>
  explicitObjectUnitIds: ReadonlySet<string>
  isUnitCitable: (id: string) => boolean
}

export interface PruningResult {
  kept: RetrievalUnit[]
  droppedIds: string[]
  needsVerification: boolean
}

interface DuplicateSignature {
  facts: string
  tokens: Set<string>
  bigrams: Set<string>
}

const wordSegments = new Intl.Segmenter('und', { granularity: 'word' })

const signedNumber = /(?<![\p{L}\p{N}])([+\-±]\s*)?(\d+(?:\.\d+)?|\.\d+)(%?)/gu
const factualToken = /[+\-±]?\d+(?:\.\d+)?%?|[A-Za-z][A-Za-z0-9]*(?:[-_]\w+|'[A-Za-z]+)?|未采用|没有|\p{L}/gu
const polarity = /^(?:not|no|never|without|neither|nor|none|cannot|can't|(?:does|do|did|wo|is|are|was|were|has|have|had|could|should|would|must|need|might|sha|ai)n't|failed|fails|collapse|collapsed|未采用|没有|不|未|无|否)$/i

function duplicateSignature(text: string): DuplicateSignature {
  const normalized = text.replace(/’/g, '\'').replace(/−/g, '-').replace(
    signedNumber, (_, sign: string | undefined, number: string, percent: string) =>
      (sign?.trim() ?? '') + (number.startsWith('.') ? '0' : '') + number + percent,
  )
  const sequence = normalized.match(factualToken) ?? []
  const words = sequence.map(token => token.toLowerCase())
  // Keep labels, measurements and negations interleaved, including repeated labels.
  const facts: (string | [string, string] | [string[], string, string[]])[] = []
  const tokens = new Set<string>()
  const bigrams = new Set<string>()
  let context = ''
  for (const [i, token] of sequence.entries()) {
    if (i) bigrams.add(words[i - 1] + ' ' + words[i])
    if (/^[+\-±\d]/.test(token)) {
      facts.push([context, token])
      tokens.add(token)
      continue
    }
    const informative = !isStopWord(token)
    if (polarity.test(token)) {
      // Keep function words here so "x is not" stays distinct from "y is not".
      facts.push([words.slice(Math.max(0, i - 2), i), words[i], words.slice(i + 1, i + 3)])
    } else if (/[A-Z_\d\p{Script=Greek}-]/u.test(token)) {
      facts.push(token)
      if (informative) tokens.add(words[i])
    }
    if (informative) context = token
  }

  // Count source words once. Retrieval stems and synonyms would inflate overlap.
  for (const part of wordSegments.segment(normalized)) {
    const word = part.segment.toLowerCase()
    if (part.isWordLike && /\p{L}/u.test(word) && !isStopWord(word)) tokens.add(word)
  }
  return { facts: JSON.stringify(facts), tokens, bigrams }
}

function meetsJaccard(a: Set<string>, b: Set<string>, threshold: number, minCommon = 1): boolean {
  let common = 0
  for (const token of a) if (b.has(token)) common++
  return common >= minCommon && common / (a.size + b.size - common) >= threshold
}

function substantivelyOverlaps(a: DuplicateSignature, b: DuplicateSignature): boolean {
  if (a.facts !== b.facts || !meetsJaccard(a.tokens, b.tokens, 0.85, 4)) return false
  return a.bigrams.size < 3 || b.bigrams.size < 3 || meetsJaccard(a.bigrams, b.bigrams, 0.70)
}

export function applySafePruning({
  evidence, audit, targetsByUnitId, explicitObjectUnitIds, isUnitCitable,
}: PruningInput): PruningResult {
  const unchanged = () => ({ kept: [...evidence], droppedIds: [], needsVerification: false })
  if (audit.reduced || !audit.dropIds.length) return unchanged()

  // Count obligations against the shrinking set, including ambiguous labels that
  // resolve to multiple distinct objects and objects split across several units.
  const obligations = new Map<string, string[]>()
  const counts = new Map<string, number>()
  for (const unit of evidence) {
    if (!isUnitCitable(unit.id)) continue
    const keys = [...(targetsByUnitId.get(unit.id) ?? [])]
    if (explicitObjectUnitIds.has(unit.id)) {
      const objects = unit.objectIds.length ? unit.objectIds : [unit.logicalId]
      for (const id of objects) keys.push('canonical:' + id)
    }
    obligations.set(unit.id, keys)
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const proposed = new Set(audit.dropIds)
  const kept: RetrievalUnit[] = []
  const droppedIds: string[] = []
  let droppedRedundant = false
  const signatures = new Map<string, DuplicateSignature>()
  function signature(unit: RetrievalUnit) {
    let value = signatures.get(unit.id)
    if (!value) {
      value = duplicateSignature(unit.text)
      signatures.set(unit.id, value)
    }
    return value
  }

  for (const unit of evidence) {
    const role = audit.unitRoles[unit.id]
    const keys = obligations.get(unit.id) ?? []
    const eligible = proposed.has(unit.id) && !keys.some(key => counts.get(key) === 1)
    const duplicate = eligible && audit.coverage === 'sufficient' && role === 'redundant' && kept.some(prev =>
      isUnitCitable(prev.id) && audit.unitRoles[prev.id] !== 'irrelevant'
      && substantivelyOverlaps(signature(prev), signature(unit)))
    if (eligible && (role === 'irrelevant' || duplicate)) {
      for (const key of keys) counts.set(key, counts.get(key)! - 1)
      droppedIds.push(unit.id)
      droppedRedundant ||= duplicate
    } else {
      kept.push(unit)
    }
  }
  if (!kept.length && audit.coverage === 'sufficient') return unchanged()
  return {
    kept, droppedIds,
    needsVerification: droppedRedundant || (audit.coverage === 'sufficient' && droppedIds.length >= 2),
  }
}
