import type { EvidenceAudit } from './decision'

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
  searchableUnitCount?: number
  intentionallyPrunedUnitIds?: string[]
  budgetOmittedUnitIds?: string[]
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

interface AuditDiagnostics {
  auditVerdict?: EvidenceAudit['verdict']
  auditCoverage?: EvidenceAudit['coverage']
  auditNoise?: EvidenceAudit['noise']
  auditReduced?: boolean
}

export interface Sag2RoundDiagnostics extends AuditDiagnostics {
  round: number
  selectionMode: 'local' | 'decision'
  selectedSectionIds: string[]
  consideredUnitIds: string[]
  addedUnitIds: string[]
  retainedUnitIds: string[]
  rejectedUnitIds: string[]
  prunedUnitIds: string[]
  transportCalls: number
  verification?: 'confirmed' | 'rolled-back'
}

export interface Sag2Diagnostics extends AuditDiagnostics {
  rounds?: number
  roundTrace?: Sag2RoundDiagnostics[]
  round1SelectionMode?: 'local' | 'decision'
  auditPolicy?: 'each-round' | 'final-only'
  prunedUnitIds?: string[]
  /** Backward-compatible alias for rounds in the hierarchical two-level audit loop. Legacy retrieval counts block-selection hops. */
  hops: number
  expandedTerms: string[]
  candidateCount: number
  selectedCount: number
  /** Actual remote transport calls issued to System One (including auto-batched requests). */
  systemOneCalls: number
  /** Number of logical decision calls (selection, audits and verification). */
  logicalDecisions?: number
  sectionSelectionUsed?: boolean
  selectedSectionIds?: string[]
  scopeCoverage?: ScopeCoverage
  channelContributions?: Partial<Record<CandidateChannel, number>>
  expansionReason: 'default' | 'no-hits' | 'script-mismatch' | 'all-rejected' | 'query-plan' | null
  stopReason: 'no-candidates' | 'no-evidence' | 'no-bridge' | 'sufficient' | 'max-hops' | 'passage-limit'
    | 'just-right' | 'pruned' | 'max-rounds' | 'no-progress' | 'audit-limited'
  bridgeTerms: string[]
}
