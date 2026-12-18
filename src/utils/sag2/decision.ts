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
  checkSufficient: (input: SufficiencyDecisionInput) => Promise<SufficiencyDecision>
}
