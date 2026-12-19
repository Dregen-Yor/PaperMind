import type { SectionCard } from './hierarchy'
import type { RetrievalUnitKind } from './units'

export interface DecisionBlockCandidate {
  id: string
  heading?: string
  kind: RetrievalUnitKind
  label?: string
  text: string
}

export interface SectionDecisionInput {
  query: string
  sections: readonly SectionCard[]
  limit: number
}

export interface BlockDecisionInput {
  query: string
  candidates: readonly DecisionBlockCandidate[]
  selectedSoFar: readonly DecisionBlockCandidate[]
  limit: number
  hop: number
  maxHops: number
}

export interface SufficiencyDecisionInput {
  query: string
  evidence: readonly DecisionBlockCandidate[]
}

export type AuditVerdict = 'just_right' | 'insufficient' | 'overflow'
export type AuditCategory = AuditVerdict | 'insufficient_and_overflow'
export type EvidenceRole = 'essential' | 'supporting' | 'redundant' | 'irrelevant'
export type JevAuditMode = 'choice' | 'noul-compat'

export interface EvidenceAuditInput {
  query: string
  scopeCards: readonly SectionCard[]
  evidence: readonly DecisionBlockCandidate[]
  targets: readonly string[]
}

export interface EvidenceAudit {
  verdict: AuditVerdict
  coverage: 'sufficient' | 'insufficient'
  noise: 'clean' | 'overflow'
  sufficientProb?: number
  noiseProb?: number
  probabilities?: Record<AuditCategory, number>
  unitRoles: Record<string, EvidenceRole>
  unitRoleProbs?: Record<string, Record<EvidenceRole, number>>
  keepIds: string[]
  dropIds: string[]
  missingHints?: string[]
  reduced?: boolean
  auditMode?: JevAuditMode
  transportCalls: number
}

export interface RankedItem {
  id: string
  rank: number
  score?: number
}

export interface RankedSelection {
  selected: RankedItem[]
  /** Optional provisional sufficiency returned jointly by Chat LLM during block selection. */
  provisionalSufficient?: boolean
  /** Optional bridge terms suggested jointly by Chat LLM during block selection. */
  bridgeTerms?: string[]
  /** Number of actual remote transport calls used for this logical decision. */
  transportCalls: number
}

export interface SufficiencyDecision {
  sufficient: boolean
  bridgeTerms?: string[]
  transportCalls: number
}

/**
 * Unified, page-free decision backend contract shared by JEV / System One and Chat LLM.
 * Orchestration owns candidate generation, graph expansion, hop eligibility and
 * budget packing; the decision backend owns provider-specific serialization and ranking.
 */
export interface HierarchicalDecision {
  readonly backend: 'system-one' | 'chat-llm'
  selectSections: (input: SectionDecisionInput) => Promise<RankedSelection>
  selectBlocks: (input: BlockDecisionInput) => Promise<RankedSelection>
  auditEvidence: (input: EvidenceAuditInput) => Promise<EvidenceAudit>
  /** @deprecated Use auditEvidence to check coverage and noise together. */
  checkSufficient: (input: SufficiencyDecisionInput) => Promise<SufficiencyDecision>
}
