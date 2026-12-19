import type { AuditCategory, DecisionBlockCandidate, EvidenceRole } from '../../utils/sag2/decision'
import type { JevQuestion } from '../../utils/sag2/jevTransport'

export function mockSelection(selectedIds: string[], sufficient = false, bridgeTerms: string[] = []) {
  return JSON.stringify({ selectedIds, sufficient, bridgeTerms })
}

export function mockChatAudit(
  unitRoles: Record<string, EvidenceRole> = {},
  sufficient = true,
  missingHints: string[] = [],
) {
  return JSON.stringify({ sufficient, unitRoles, missingHints })
}

export function auditByText(prompt: string, matches: (text: string) => boolean) {
  const { evidence }: { evidence: DecisionBlockCandidate[] } = JSON.parse(prompt.trim().split('\n').at(-1)!)
  const unitRoles = Object.fromEntries(evidence.map((unit): [string, EvidenceRole] =>
    [unit.id, matches(unit.text) ? 'essential' : 'irrelevant']))
  return mockChatAudit(unitRoles, Object.values(unitRoles).includes('essential'))
}

export function mockJevChoice(choice: string, criteria: Record<string, string>, confidence?: number) {
  return {
    type: 'choice' as const,
    choice,
    probabilities: Object.fromEntries(Object.keys(criteria).map(key => [key, Number(key === choice)])),
    ...(confidence === undefined ? {} : { confidence }),
  }
}

export function mockJevAudit(
  questions: Record<string, JevQuestion>,
  category: AuditCategory = 'just_right',
  roles: Record<string, EvidenceRole> = {},
) {
  const answers = Object.fromEntries(Object.entries(questions).map(([key, question]) => {
    if (question.type === 'noul') {
      const relevant = key === 'sufficient' ? !category.startsWith('insufficient') : roles[key] !== 'irrelevant'
      return [key, { type: 'noul', noul: Number(relevant) }]
    }
    return [key, mockJevChoice(key === 'audit' ? category : roles[key] ?? 'supporting', question.criteria)]
  }))
  return Response.json({ answers })
}

export const mixedQuestions = {
  audit: { type: 'choice', instructions: 'Is there enough evidence?', criteria: { yes: 'Enough', no: 'Missing' } },
  p_0: { type: 'noul', instructions: 'Is p_0 relevant?', criteria: { true: 'Relevant', false: 'Unrelated' } },
} satisfies Record<string, JevQuestion>

export const invalidChoiceFields = [
  { choice: 'unknown' },
  { choice: 'toString' },
  { type: 'noul', noul: 1 },
  { probabilities: { yes: 1 } },
  { probabilities: { yes: 1, other: 0 } },
  { probabilities: { yes: 1, no: 0, extra: 0 } },
  { probabilities: { yes: 1.1, no: -0.1 } },
  { probabilities: { yes: '1', no: 0 } },
  { probabilities: { yes: 0.4, no: 0.59 } },
  { confidence: -0.01 },
  { confidence: 1.01 },
  { confidence: null },
]
