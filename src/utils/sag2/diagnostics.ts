export type CandidateChannel =
  | 'section'
  | 'global-lexical'
  | 'object'
  | 'overview'
  | 'cross-reference'
  | 'neighbor'
  | 'bridge'

export interface CandidateOrigin {
  channel: CandidateChannel
  rank?: number
  parentUnitId?: string
}

export interface ScopeTargetCoverage {
  target: string
  kind: 'section' | 'object'
  requiredUnitIds: string[]
  includedUnitIds: string[]
  omittedUnitIds: string[]
  clippedUnitIds: string[]
  /** True when the requested section or object structurally exists in the document. */
  resolved: boolean
  /** Diagnostic when a resolved target yields zero citable evidence. */
  emptyReason?: 'empty-section' | 'uncitable-evidence' | 'budget-exceeded'
  complete: boolean
}

export interface ScopeCoverage {
  requiredUnitIds: string[]
  includedUnitIds: string[]
  omittedUnitIds: string[]
  targets?: ScopeTargetCoverage[]
  complete: boolean
}

export interface Sag2Diagnostics {
  /** Number of hops that sent block candidates to the decision backend. */
  hops: number
  expandedTerms: string[]
  candidateCount: number
  selectedCount: number
  /** Actual remote transport calls issued to System One (including auto-batched requests). */
  systemOneCalls: number
  /** Number of logical decision calls (selectSections + selectBlocks + checkSufficient). */
  logicalDecisions?: number
  sectionSelectionUsed?: boolean
  selectedSectionIds?: string[]
  scopeCoverage?: ScopeCoverage
  channelContributions?: Partial<Record<CandidateChannel, number>>
  expansionReason: 'default' | 'no-hits' | 'script-mismatch' | 'all-rejected' | 'query-plan' | null
  stopReason: 'no-candidates' | 'no-evidence' | 'no-bridge' | 'sufficient' | 'max-hops' | 'passage-limit'
  bridgeTerms: string[]
}
