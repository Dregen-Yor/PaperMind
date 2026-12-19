import { describe, expect, it, vi } from 'vitest'
import { PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, type PdfAnalysis } from '../types/pdfAnalysisCache'
import { retrieveRagContext, runRagPipeline } from '../utils/ragPipeline'
import { buildSag2Document } from '../utils/sag2'
import { applySafePruning, buildAuditFromChatRoles, buildAuditFromChoiceProbabilities } from '../utils/sag2/audit'
import { createChatHierarchicalDecision, MAX_CHAT_REQUEST_CHARS } from '../utils/sag2/chatDecision'
import type { EvidenceAuditInput, EvidenceRole, JevAuditMode } from '../utils/sag2/decision'
import { sag2Tokenize } from '../utils/sag2/lexical'
import { buildQueryPlan } from '../utils/sag2/queryPlan'
import { selectRanked } from '../utils/sag2/ranking'
import { resolveScope } from '../utils/sag2/scope'
import { MAX_JEV_REQUEST_BYTES, type JevQuestion } from '../utils/sag2/jevTransport'
import { DEFAULT_SAG2_STRATEGY, retrieveSag2 } from '../utils/sag2/retrieve'
import { createSystemOneHierarchicalDecision, probeSystemOneCapabilities } from '../utils/sag2/systemOneDecision'
import { auditByText, mockChatAudit, mockJevAudit, mockSelection } from './fixtures/sag2Decision'

interface SectionFixture {
  title: string
  paragraphs: string[]
}

function paper(sections: SectionFixture[]) {
  const blocks: PdfAnalysis['structure']['blocks'] = []
  for (const [page, { title, paragraphs }] of sections.entries()) {
    for (const [i, text] of [title, ...paragraphs].entries()) {
      const id = 'B' + blocks.length
      blocks.push({
        id, text, page, kind: i ? 'paragraph' : 'heading', memberIds: ['m' + id],
        ...(i ? { paragraphId: 'P' + blocks.length } : {}),
        box: { x: 0.1, y: 0.05 + i * 0.8 / (paragraphs.length + 1), width: 0.8, height: 0.03 },
      })
    }
  }
  const { index, pages } = buildSag2Document({
    documentId: 'audit-paper', sourceHash: 'a'.repeat(64),
    extractionVersion: PDF_EXTRACTION_VERSION, structureVersion: PDF_STRUCTURE_VERSION,
    pageCount: sections.length, outline: [],
    structure: { blocks, objects: [], links: [], warnings: [] },
  })
  return {
    documentId: index.paperId, sag2: index, pages,
    tree: { nodeId: 'root', title: 'Root', startPage: 0, endPage: sections.length - 1, summary: '', nodes: [] },
  }
}

function section(title: string, count: number, topic = 'Optical memory results') {
  return { title, paragraphs: Array.from({ length: count }, (_, i) => `${topic} in trial ${i + 1} improved.`) }
}

function auditInput(count: number, text = 'A short finding.'): EvidenceAuditInput {
  return {
    query: 'What did the trials show?', targets: [], scopeCards: [],
    evidence: Array.from({ length: count }, (_, i) => ({
      id: 'unit-' + i, heading: 'Study ' + Math.floor(i / 20), kind: 'paragraph', text: text + i,
    })),
  }
}

interface JevPayload {
  questions: Record<string, JevQuestion>
  state: {
    query: string
    evidence?: Record<string, { text: string }>
    candidates?: Record<string, { text?: string; path?: string }>
  }
}

const config = { mode: 'jev' as const, model: 'test', baseUrl: 'http://localhost:11434', apiKey: '' }

function jev(
  respond: (payload: JevPayload) => Response = body => mockJevAudit(body.questions),
  auditMode?: JevAuditMode,
) {
  const requests: JevPayload[] = []
  const sizes: number[] = []
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const body = String(init?.body)
    sizes.push(new TextEncoder().encode(body).length)
    const payload = JSON.parse(body)
    requests.push(payload)
    return respond(payload)
  })
  const backend = createSystemOneHierarchicalDecision(config, { fetchImpl, auditMode })
  return { backend, requests, sizes, fetchImpl }
}

describe('Evidence audit normalization', () => {
  it.each([
    ['just_right', 'sufficient', 'clean', 'just_right'],
    ['insufficient', 'insufficient', 'clean', 'insufficient'],
    ['overflow', 'sufficient', 'overflow', 'overflow'],
    ['insufficient_and_overflow', 'insufficient', 'overflow', 'insufficient'],
  ] as const)('maps joint category %s through both marginals', async (category, coverage, noise, verdict) => {
    const { backend } = jev(body => mockJevAudit(body.questions, category))
    expect(await backend.auditEvidence(auditInput(1))).toMatchObject({ coverage, noise, verdict })
  })

  it('uses P(sufficient) = 0.44 even when just_right is the most likely choice', async () => {
    const probabilities = { just_right: 0.36, insufficient: 0.30, overflow: 0.08, insufficient_and_overflow: 0.26 }
    const { backend } = jev(() => Response.json({
      answers: {
        audit: { type: 'choice', choice: 'just_right', probabilities },
        p_0: {
          type: 'choice', choice: 'essential',
          probabilities: { essential: 1, supporting: 0, irrelevant: 0, redundant: 0 },
        },
      },
    }))
    const audit = await backend.auditEvidence(auditInput(1))
    expect(audit.sufficientProb).toBeCloseTo(0.44)
    expect(audit.noiseProb).toBeCloseTo(0.34)
    expect(audit).toMatchObject({ probabilities, coverage: 'insufficient', verdict: 'insufficient' })
  })

  it('applies inclusive thresholds and retains uncertain and unclassified units', () => {
    const audit = buildAuditFromChoiceProbabilities({
      unitIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      probabilities: { just_right: 0.4, insufficient: 0.1, overflow: 0.4, insufficient_and_overflow: 0.1 },
      unitRoleProbs: {
        a: { essential: 1, supporting: 0, redundant: 0, irrelevant: 0 },
        b: { essential: 0, supporting: 1, redundant: 0, irrelevant: 0 },
        c: { essential: 0, supporting: 0.2, redundant: 0.8, irrelevant: 0 },
        d: { essential: 0, supporting: 0.2, redundant: 0, irrelevant: 0.8 },
        e: { essential: 0, supporting: 0.201, redundant: 0, irrelevant: 0.799 },
        f: { essential: 0, supporting: 0.201, redundant: 0.799, irrelevant: 0 },
      },
    })
    expect(audit).toMatchObject({
      coverage: 'sufficient', noise: 'overflow', sufficientProb: 0.8, noiseProb: 0.5,
      unitRoles: {
        a: 'essential', b: 'supporting', c: 'redundant', d: 'irrelevant',
        e: 'supporting', f: 'supporting', g: 'supporting',
      },
      keepIds: ['a', 'b', 'e', 'f', 'g'], dropIds: ['c', 'd'],
    })
  })
})

describe('Page-free, bounded decision adapters', () => {
  it('A sends one joint request with positional instructions and maps answers back to real IDs', async () => {
    const roles: Record<string, EvidenceRole> = {
      p_0: 'essential', p_1: 'supporting', p_2: 'redundant', p_3: 'irrelevant',
    }
    const { backend, requests } = jev(body => mockJevAudit(body.questions, 'overflow', roles))
    const audit = await backend.auditEvidence(auditInput(4))
    expect(requests).toHaveLength(1)
    const { state, questions } = requests[0]
    expect(Object.keys(state).sort()).toEqual(['evidence', 'query', 'scopeCards', 'targets'])
    expect(Object.keys(state.evidence!)).toEqual(Object.keys(roles))
    expect(JSON.stringify(state)).not.toMatch(/unit-|page|sourceSpans/)
    expect(Object.keys(questions.audit.criteria).sort()).toEqual([
      'insufficient', 'insufficient_and_overflow', 'just_right', 'overflow',
    ])
    for (const alias of Object.keys(roles)) {
      expect(questions[alias].type).toBe('choice')
      expect(questions[alias].instructions).toContain(alias)
      expect(Object.keys(questions[alias].criteria)).toEqual(Object.values(roles))
    }
    expect(audit).toMatchObject({
      auditMode: 'choice', transportCalls: 1, reduced: false,
      unitRoles: { 'unit-0': 'essential', 'unit-1': 'supporting', 'unit-2': 'redundant', 'unit-3': 'irrelevant' },
      keepIds: ['unit-0', 'unit-1'], dropIds: ['unit-2', 'unit-3'],
    })
  })

  it('B splits only questions, keeping all evidence and alias positions in every request', async () => {
    const input = auditInput(40, '汉'.repeat(330))
    const { backend, requests, sizes } = jev(body => mockJevAudit(body.questions, 'overflow', { p_39: 'irrelevant' }))
    const audit = await backend.auditEvidence(input)
    expect(requests.length).toBeGreaterThan(1)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_JEV_REQUEST_BYTES - 1024)
    expect(new Set(requests.map(r => JSON.stringify(r.state))).size).toBe(1)
    expect(Object.values(requests[0].state.evidence!).map(e => e.text)).toEqual(input.evidence.map(e => e.text))
    expect(requests.flatMap(r => Object.keys(r.questions))).toEqual(['audit', ...input.evidence.map((_, i) => 'p_' + i)])
    expect(audit).toMatchObject({ transportCalls: requests.length, reduced: false, dropIds: ['unit-39'] })
  })

  it('C groups by section when even a compact joint view cannot fit', async () => {
    const input = auditInput(160, '汉'.repeat(410))
    const { backend, requests, sizes } = jev()
    const audit = await backend.auditEvidence(input)
    expect(audit.reduced).toBe(true)
    expect(requests.length).toBeGreaterThan(1)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_JEV_REQUEST_BYTES - 1024)
    const keys = requests.flatMap(r => Object.keys(r.questions).filter(key => key !== 'audit'))
    expect(keys).toEqual(input.evidence.map((_, i) => 'p_' + i))
    expect(requests.every(r => Object.keys(r.state.evidence!).length <= 20)).toBe(true)
    expect(input.evidence[0].text.length).toBe(411)
  })

  it('uses only noul on the configured provider in explicit compatibility mode', async () => {
    const { backend, requests, fetchImpl } = jev(body => mockJevAudit(body.questions, 'overflow', { p_1: 'irrelevant' }), 'noul-compat')
    const llm = vi.fn()
    const result = await retrieveSag2(paper([section('1 Memory', 2)]).sag2, 'memory', llm, { hierarchicalDecision: backend })
    expect(llm).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls[0][0]).toBe(config.baseUrl + '/systemone')
    expect(Object.keys(requests[0].questions)).toEqual(['sufficient', 'p_0', 'p_1'])
    expect(Object.values(requests[0].questions).every(q => q.type === 'noul')).toBe(true)
    expect(result.sag2).toMatchObject({ stopReason: 'pruned', selectedCount: 1 })
    expect(await backend.auditEvidence(auditInput(2))).toMatchObject({ auditMode: 'noul-compat', sufficientProb: 1 })
  })

  it('propagates failed choice audits without retrying noul, Chat or legacy retrieval', async () => {
    const { backend, requests } = jev(() => new Response('private excerpt', { status: 400 }))
    const llm = vi.fn()
    await expect(retrieveSag2(paper([section('1 Memory', 2)]).sag2, 'memory', llm, { hierarchicalDecision: backend }))
      .rejects.toThrow('HTTP 400')
    expect(requests).toHaveLength(1)
    expect(requests[0].questions.audit.type).toBe('choice')
    expect(llm).not.toHaveBeenCalled()
  })

  it('Chat accepts aliases and real IDs, keeps unclassified units, and caps unique hints', async () => {
    const backend = createChatHierarchicalDecision(async prompt => {
      expect(prompt).toContain('not citable evidence')
      return mockChatAudit({ p_0: 'essential', 'unit-1': 'irrelevant' }, false, [' x ', 'x', '', 'a', 'b', 'c', 'd', 'e', 'f'])
    })
    expect(await backend.auditEvidence(auditInput(3))).toMatchObject({
      verdict: 'insufficient', noise: 'overflow', missingHints: ['x', 'a', 'b', 'c', 'd', 'e'],
      unitRoles: { 'unit-0': 'essential', 'unit-1': 'irrelevant', 'unit-2': 'supporting' },
    })
  })

  it.each([
    'bad json', mockSelection(['p_0'], true), '{"sufficient":true,"missingHints":[]}',
    '{"sufficient":true,"unitRoles":[],"missingHints":[]}',
    '{"sufficient":true,"unitRoles":{"p_0":"unknown"},"missingHints":[]}',
    '{"sufficient":true,"unitRoles":{},"missingHints":[1]}',
    mockChatAudit({ p_9: 'irrelevant' }), mockChatAudit({ p_0: 'essential', 'unit-0': 'supporting' }),
  ])('Chat rejects invalid audit %s', async raw => {
    const backend = createChatHierarchicalDecision(async () => raw)
    await expect(backend.auditEvidence(auditInput(2))).rejects.toThrow('证据审核')
  })

  it('accepts a fenced Chat audit while validating the enclosed schema and IDs', async () => {
    const fenced = (json: string) => ['```json', json, '```'].join('\n')
    const audit = (json: string) => createChatHierarchicalDecision(async () => fenced(json)).auditEvidence(auditInput(1))
    await expect(audit(mockChatAudit({ p_0: 'essential' }))).resolves.toMatchObject({
      coverage: 'sufficient', unitRoles: { 'unit-0': 'essential' },
    })
    for (const invalid of [
      mockSelection(['p_0']), mockChatAudit({ p_1: 'essential' }),
      '{"sufficient":"true","unitRoles":{},"missingHints":[]}',
      '{"sufficient":true,"unitRoles":{"p_0":"nice"},"missingHints":[]}',
      JSON.stringify([JSON.parse(mockChatAudit())]),
    ]) {
      await expect(audit(invalid)).rejects.toThrow('证据审核')
    }
  })

  it('Chat fits the serialized prompt by reducing only its view, including when units must be omitted', async () => {
    const prompts: string[] = []
    const backend = createChatHierarchicalDecision(async prompt => {
      prompts.push(prompt)
      return mockChatAudit()
    })
    for (const count of [12, 300]) {
      const input = auditInput(count, '😀'.repeat(1600))
      const audit = await backend.auditEvidence(input)
      expect(audit).toMatchObject({ reduced: true, transportCalls: 1 })
      const prompt = prompts.at(-1)!
      expect(prompt.length).toBeLessThanOrEqual(MAX_CHAT_REQUEST_CHARS)
      const { evidence } = JSON.parse(prompt.split('\n').at(-1)!)
      if (count === 300) expect(evidence.length).toBeLessThan(count)
      else expect(evidence).toHaveLength(count)
      expect(evidence[0].text).not.toMatch(/[\uD800-\uDBFF]$/)
      expect(input.evidence[0].text.length).toBe(3201)
    }
    const oversized = await backend.auditEvidence({ ...auditInput(1), query: 'x'.repeat(MAX_CHAT_REQUEST_CHARS) })
    expect(oversized).toMatchObject({ reduced: true, transportCalls: 0 })
    expect(prompts).toHaveLength(2)
  })
})

describe('Two-level retrieval and audit orchestration', () => {
  const large = paper(Array.from({ length: 6 }, (_, i) => section(`${i + 1} Analysis`, 12, `Memory in study ${i}`)))

  it.each([
    ['just_right', 1, 'just-right', 8],
    ['overflow', 1, 'pruned', 7],
    ['insufficient', 2, 'just-right', 16],
    ['insufficient_and_overflow', 2, 'pruned', 15],
  ] as const)('executes Plan A (local round 1) for %s', async (category, rounds, stopReason, selectedCount) => {
    const calls: string[] = []
    let first = true
    const { backend, requests } = jev(({ questions, state }) => {
      if (!questions.audit) {
        calls.push(state.candidates?.p_0.path ? 'sections' : 'blocks')
        return mockJevAudit(questions)
      }
      calls.push('audit')
      const joint = first ? category : 'just_right'
      first = false
      return mockJevAudit(questions, joint, joint.includes('overflow') ? { p_0: 'irrelevant' } : {})
    })
    const llm = vi.fn()
    const result = await retrieveSag2(large.sag2, 'memory', llm, {
      hierarchicalDecision: backend,
      sag2Strategy: { round1SelectionMode: 'local' },
    })
    expect(llm).not.toHaveBeenCalled()
    expect(DEFAULT_SAG2_STRATEGY).toEqual({
      k: 4, kPrime: 8, maxRounds: 2, round1SelectionMode: 'local', auditPolicy: 'each-round',
    })
    expect(result.sag2).toMatchObject({
      rounds, stopReason, selectedCount, round1SelectionMode: 'local', auditPolicy: 'each-round',
      logicalDecisions: calls.length, systemOneCalls: calls.length,
    })
    expect(calls).toEqual(rounds === 1 ? ['audit'] : ['audit', 'sections', 'blocks', 'audit'])
    const [one, two] = result.sag2.roundTrace!
    expect(one.selectedSectionIds).toHaveLength(4)
    expect(one.addedUnitIds).toHaveLength(8)
    expect(one.transportCalls).toBe(1)
    expect(one.prunedUnitIds).toHaveLength(category.includes('overflow') ? 1 : 0)
    if (rounds === 2) {
      expect(two.selectedSectionIds.some(id => one.selectedSectionIds.includes(id))).toBe(true)
      expect(two.addedUnitIds.every(id => !one.addedUnitIds.includes(id))).toBe(true)
      expect(two.addedUnitIds.some(id => one.consideredUnitIds.includes(id))).toBe(true)
      if (category === 'insufficient_and_overflow') {
        const removed = requests[0].state.evidence!.p_0.text
        expect(Object.values(requests[2].state.candidates!).map(c => c.text)).not.toContain(removed)
        expect(Object.values(requests[3].state.evidence!).map(c => c.text)).not.toContain(removed)
        expect(one.retainedUnitIds).toHaveLength(7)
      }
    }
    const order = result.evidenceCandidates!.map(item => item.order!)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('defaults JEV to round-1 decision mode and skips cross-lingual Chat bilingual expansion on single-turn queries', async () => {
    const calls: string[] = []
    const { backend } = jev(({ questions, state }) => {
      if (!questions.audit) {
        calls.push(state.candidates?.p_0.path ? 'sections' : 'blocks')
        return mockJevAudit(questions)
      }
      calls.push('audit')
      return mockJevAudit(questions, 'just_right')
    })
    const chatLlm = vi.fn(async (_prompt: string) => JSON.stringify({ standaloneQuery: 'memory study', lexicalVariants: ['memory'] }))
    await expect(retrieveSag2(large.sag2, 'memory', chatLlm, {
      hierarchicalDecision: backend,
      sag2Strategy: { round1SelectionMode: null as unknown as 'local' },
    })).rejects.toThrow('SAG2 检索策略无效')
    await expect(retrieveSag2(large.sag2, 'memory', chatLlm, {
      hierarchicalDecision: backend,
      sag2Strategy: { round1SelectionMode: 'invalid' as unknown as 'local' },
    })).rejects.toThrow('SAG2 检索策略无效')
    const direct = await retrieveSag2(large.sag2, '这篇论文关于记忆实验讲了什么？', chatLlm, {
      hierarchicalDecision: backend,
    })
    expect(chatLlm).not.toHaveBeenCalled()
    expect(direct.llmCalled).toBe(false)
    expect(direct.sag2).toMatchObject({
      rounds: 1, stopReason: 'just-right', round1SelectionMode: 'decision', auditPolicy: 'each-round',
      expansionReason: null,
    })
    expect(calls).toEqual(['sections', 'blocks', 'audit'])

    // Pipeline single-turn JEV query also avoids Chat bilingual expansion.
    const rag = await retrieveRagContext([large], '这篇论文关于记忆实验讲了什么？', [], chatLlm, {
      retrievalMode: 'sag2',
    }, { hierarchicalDecision: backend })
    expect(chatLlm).not.toHaveBeenCalled()
    expect(rag.llmCalls).toBe(0)
    expect(rag.retrievals[0].sag2?.round1SelectionMode).toBe('decision')

    // Multi-turn follow-up still rewrites pronouns with Chat, without requesting bilingual lexical expansion.
    const followUp = await retrieveRagContext(
      [large],
      '它和前面的实验有什么区别？',
      [
        { role: 'user', content: '研究 1 讲了什么？' },
        { role: 'assistant', content: '研究 1 分析了记忆结果。' },
      ],
      chatLlm,
      { retrievalMode: 'sag2' },
      { hierarchicalDecision: backend },
    )
    expect(chatLlm).toHaveBeenCalledTimes(1)
    expect(chatLlm.mock.calls[0][0]).toContain('Resolve pronouns')
    expect(chatLlm.mock.calls[0][0]).not.toContain('English and Chinese')
    expect(followUp.llmCalls).toBe(1)

    // Explicit JEV local round-1 override still expands cross-lingual terms for BM25.
    chatLlm.mockClear()
    const localOverride = await retrieveRagContext([large], '这篇论文关于记忆实验讲了什么？', [], chatLlm, {
      retrievalMode: 'sag2',
      sag2Strategy: { round1SelectionMode: 'local' },
    }, { hierarchicalDecision: backend })
    expect(chatLlm).toHaveBeenCalledTimes(1)
    expect(chatLlm.mock.calls[0][0]).toContain('English and Chinese')
    expect(localOverride.retrievals[0].sag2?.round1SelectionMode).toBe('local')

    // Chat decision mode keeps local round-1 default and cross-lingual expansion.
    const chatDecisionLlm = vi.fn(async (prompt: string) =>
      prompt.startsWith('Prepare a retrieval plan')
        ? JSON.stringify({ standaloneQuery: 'memory study', lexicalVariants: ['memory', 'study'] })
        : mockChatAudit())
    const chatMode = await retrieveRagContext([large], '这篇论文关于记忆实验讲了什么？', [], chatDecisionLlm, {
      retrievalMode: 'sag2',
    })
    expect(chatDecisionLlm.mock.calls[0][0]).toContain('English and Chinese')
    expect(chatMode.retrievals[0].sag2?.round1SelectionMode).toBe('local')
  })

  it.each([
    ['local', 'each-round', ['audit', 'sections', 'blocks', 'audit']],
    ['local', 'final-only', ['sections', 'blocks', 'audit']],
    ['decision', 'each-round', ['sections', 'blocks', 'audit', 'sections', 'blocks', 'audit']],
    ['decision', 'final-only', ['sections', 'blocks', 'sections', 'blocks', 'audit']],
  ] as const)('threads %s selection and %s audits through the RAG pipeline', async (round1SelectionMode, auditPolicy, expected) => {
    const calls: string[] = []
    const llm = vi.fn(async (prompt: string) => {
      const payload = JSON.parse(prompt.split('\n').at(-1)!)
      if (payload.sections) {
        calls.push('sections')
        return mockSelection([payload.sections[0].id])
      }
      if (payload.candidates) {
        calls.push('blocks')
        return mockSelection([payload.candidates[0].id], true)
      }
      calls.push('audit')
      return mockChatAudit({}, false, ['spectral drift'])
    })
    const result = await retrieveRagContext([large], 'memory', [], llm, {
      retrievalMode: 'sag2', sag2Strategy: { round1SelectionMode, auditPolicy, k: 1, kPrime: 1 },
    })
    expect(calls).toEqual(expected)
    expect(result.retrievals[0].sag2).toMatchObject({
      rounds: 2, round1SelectionMode, auditPolicy, stopReason: 'max-rounds', selectedCount: 2,
    })
    if (auditPolicy === 'each-round') expect(llm.mock.calls.at(-2)![0]).toContain('spectral drift')
  })

  it.each(['k', 'kPrime', 'maxRounds'] as const)('rejects invalid %s before making any decisions', async key => {
    const llm = vi.fn()
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(retrieveSag2(large.sag2, 'memory', llm, { sag2Strategy: { [key]: value } })).rejects.toThrow(key)
    }
    expect(llm).not.toHaveBeenCalled()
  })

  it.each(['chat', 'jev'])('%s stops at audit-limited and retains full evidence on a reduced view', async provider => {
    const input = paper([section('1 Memory', 12, '汉'.repeat(3500))])
    const source = input.sag2.hierarchy!.units.map(unit => unit.text)
    const roles = { p_0: 'irrelevant' } as const
    const { backend, sizes } = jev(body => mockJevAudit(body.questions, 'insufficient_and_overflow', roles))
    const llm = vi.fn(async () => mockChatAudit(roles, false))
    const result = await retrieveSag2(input.sag2, '汉', llm, {
      hierarchicalDecision: provider === 'jev' ? backend : createChatHierarchicalDecision(llm),
      sag2Strategy: { maxRounds: 5 },
    })
    expect(result.sag2).toMatchObject({
      auditReduced: true, rounds: 1, selectedCount: 8, prunedUnitIds: [], stopReason: 'audit-limited',
    })
    expect(result.evidenceCandidates!.every(c => source.includes(c.text))).toBe(true)
    expect(input.sag2.hierarchy!.units.map(unit => unit.text)).toEqual(source)
    if (provider === 'jev') {
      expect(sizes.length).toBeGreaterThan(0)
      expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_JEV_REQUEST_BYTES - 1024)
      expect(llm).not.toHaveBeenCalled()
    } else expect(llm).toHaveBeenCalledOnce()
  })

  it('limits a 34-unit parent subtree to relevant reward evidence and preserves complete coverage', async () => {
    const input = paper([
      section('2.2 Methods', 0),
      section('2.2.1 Accuracy rewards', 4, 'Accuracy rewards evaluate correct solutions'),
      section('2.2.2 Format rewards', 4, 'Format rewards enforce answer tags'),
      section('2.2.3 Training hardware', 13, 'GPU utilization'),
      section('2.2.4 Scheduling', 13, 'Learning rate decay'),
      section('2.3 Other rewards', 5, 'Accuracy rewards and format rewards elsewhere'),
    ])
    const llm = vi.fn(async (prompt: string) => auditByText(prompt, text => text.includes('rewards')))
    const result = await retrieveSag2(input.sag2, 'Compare accuracy and format rewards in Section 2.2', llm)
    expect(result.context).toContain('Accuracy rewards')
    expect(result.context).toContain('Format rewards')
    expect(result.context).not.toMatch(/GPU|decay|elsewhere/)
    expect(result.selected.length).toBeLessThanOrEqual(8)
    expect(result.sag2.scopeCoverage?.targets?.[0]).toMatchObject({
      target: 'section:2.2', searchableUnitCount: 34, complete: true, omittedUnitIds: [],
    })
    expect(result.sag2.scopeCoverage?.requiredUnitIds).toEqual(result.selected.map(s => s.nodeId))
    expect(result.sag2.roundTrace![0].addedUnitIds).toHaveLength(8)
  })

  it('follows a definition referenced by an exhausted leaf without admitting unrelated external prose', async () => {
    const input = paper([
      { title: '1 Notation', paragraphs: [
        'The optical margin is defined as the difference between peak and baseline.',
        'Unrelated external discussion about deployment.',
      ] },
      { title: '2 Results', paragraphs: ['The optical margin defined in Section 1 increased by five percent.'] },
    ])
    const llm = vi.fn(async (_prompt: string) => mockChatAudit())
      .mockResolvedValueOnce(mockChatAudit({}, false, ['optical margin definition']))
    const result = await retrieveSag2(input.sag2, 'Explain the optical margin in Section 2', llm)
    expect(result.sag2.rounds).toBe(2)
    expect(result.context).toContain('difference between peak and baseline')
    expect(result.context).toContain('increased by five percent')
    expect(result.context).not.toContain('Unrelated external')
    expect(llm.mock.calls[1][0]).not.toContain('Unrelated external')
    expect(result.sag2.scopeCoverage?.requiredUnitIds).toHaveLength(1)
  })

  it('passes all six leaf units directly to the final audit on exhaustion without leaking Section 4.3', async () => {
    const input = paper([section('4.3 Distractor', 10, 'Forbidden'), section('4.4 Results', 6)])
    const llm = vi.fn(async (_prompt: string) => mockChatAudit())
    const result = await retrieveSag2(input.sag2, 'Explain Section 4.4', llm, {
      sag2Strategy: { round1SelectionMode: 'decision', auditPolicy: 'final-only' },
    })
    expect(llm).toHaveBeenCalledOnce()
    const prompt = llm.mock.calls[0][0]
    expect(prompt).not.toMatch(/Forbidden|4\.3/)
    expect(JSON.parse(prompt.split('\n').at(-1)!).evidence).toHaveLength(6)
    expect(result.sag2).toMatchObject({ selectedCount: 6, rounds: 1, stopReason: 'just-right' })
  })

  it('batches six target sections even when both levels have fewer seats than targets', async () => {
    const result = await retrieveSag2(large.sag2, 'Compare Sections 1, 2, 3, 4, 5 and 6', async () => mockChatAudit(), {
      sag2Strategy: { k: 4, kPrime: 2 },
    })
    const targets = result.sag2.scopeCoverage!.targets!
    expect(targets).toHaveLength(6)
    expect(result.selected).toHaveLength(6)
    expect(new Set(targets.flatMap(t => t.includedUnitIds)).size).toBe(6)
    expect(targets.every(t => t.resolved && t.complete && t.requiredUnitIds.length === 1)).toBe(true)
  })

  it('promotes a vague card using only its body hits without adding a global bypass unit', async () => {
    const input = paper([
      ...Array.from({ length: 5 }, (_, i) => section(`${i + 1} Background`, 2, 'Baseline')),
      section('6 Additional Analysis', 2, 'Quasiparticle interference'),
    ])
    const hierarchy = input.sag2.hierarchy!
    hierarchy.sectionCards = hierarchy.sectionCards.map(card => ({
      ...card, leadSnippet: '', representativeSnippets: [], topKeywords: [],
    }))
    const result = await retrieveSag2(input.sag2, 'quasiparticle interference', async () => mockChatAudit(), {
      sag2Strategy: { k: 1 },
    })
    expect(result.sag2.selectedSectionIds).toEqual([hierarchy.sections.at(-1)!.id])
    expect(result.context).toContain('Quasiparticle')
    expect(result.context).not.toContain('Baseline')
  })

  it('returns no evidence for all-irrelevant open queries and never generates an answer', async () => {
    const llm = vi.fn(async (prompt: string) => auditByText(prompt, () => false))
    const generate = vi.fn()
    const result = await retrieveSag2(large.sag2, 'unrelated', llm)
    expect(result.selected).toEqual([])
    expect(result.sag2).toMatchObject({ rounds: 1, stopReason: 'no-progress' })
    await expect(runRagPipeline([large], 'unrelated', [], llm, generate, '', { retrievalMode: 'sag2' }))
      .rejects.toThrow('未找到可引用的论文证据')
    expect(generate).not.toHaveBeenCalled()
  })
})

describe('Safe pruning and post-packing coverage', () => {
  const accuracy = 'Accuracy rewards measure the correctness of the final mathematical solution.'
  const format = 'Format rewards require enclosing the reasoning process in specific tags.'
  const input = paper([{ title: '2.2.2 Rewards', paragraphs: [accuracy, accuracy, format] }])
  const evidence = input.sag2.hierarchy!.units
  const [first, duplicate, distinct] = evidence
  const unitIds = evidence.map(u => u.id)
  const irrelevant = Object.fromEntries(unitIds.map(id => [id, 'irrelevant']))
  const unscoped = {
    evidence, targetsByUnitId: new Map<string, string[]>(),
    explicitObjectUnitIds: new Set<string>(), isUnitCitable: () => true,
  }

  it('drops only the later duplicate, preserving distinct accuracy and format paragraphs in the same section', () => {
    expect(new Set(evidence.map(unit => unit.sectionId)).size).toBe(1)
    const audit = buildAuditFromChatRoles({
      unitIds, sufficient: true, unitRoles: Object.fromEntries(unitIds.map(id => [id, 'redundant'])),
    })
    const result = applySafePruning({ ...unscoped, audit })
    expect(result).toEqual({ kept: [first, distinct], droppedIds: [duplicate.id], needsVerification: true })
  })

  it('requires substantive overlap even when the backend flags both reward types as redundant', () => {
    const audit = buildAuditFromChatRoles({
      unitIds, sufficient: true, unitRoles: { [first.id]: 'redundant', [distinct.id]: 'redundant' },
    })
    expect(applySafePruning({ ...unscoped, audit })).toEqual({ kept: evidence, droppedIds: [], needsVerification: false })
  })

  it('protects the last citable unit per overlapping target, excluding uncitable alternatives', () => {
    const audit = buildAuditFromChatRoles({ unitIds, sufficient: false, unitRoles: irrelevant })
    const result = applySafePruning({
      ...unscoped, audit,
      targetsByUnitId: new Map([
        [first.id, ['parent', 'left']], [duplicate.id, ['parent', 'left']], [distinct.id, ['parent', 'right']],
      ]),
      isUnitCitable: id => id !== duplicate.id,
    })
    expect(result.kept).toEqual([first, distinct])
  })

  it('protects each canonical object independently when one label resolves to multiple objects', () => {
    const objects = evidence.map((u, i) => ({ ...u, kind: 'table' as const, objectIds: [i < 2 ? 'T1' : 'T2'] }))
    const audit = buildAuditFromChatRoles({ unitIds, sufficient: false, unitRoles: irrelevant })
    const result = applySafePruning({
      ...unscoped, evidence: objects, audit, explicitObjectUnitIds: new Set(unitIds),
      targetsByUnitId: new Map(unitIds.map(id => [id, ['object:table:1']])),
    })
    expect(result.kept).toEqual(objects.slice(1))
    expect(result.droppedIds).toEqual([first.id])
  })

  it('never empties sufficient evidence or prunes from a reduced audit', () => {
    for (const sufficient of [true, false]) {
      const audit = buildAuditFromChatRoles({ unitIds, sufficient, reduced: !sufficient, unitRoles: irrelevant })
      expect(applySafePruning({ ...unscoped, audit })).toEqual({
        kept: evidence, droppedIds: [], needsVerification: false,
      })
    }
  })

  it.each([true, false])('verifies redundant removal and rolls back if coverage flips (verified = %s)', async verified => {
    const llm = vi.fn(async (_prompt: string) => mockChatAudit({}, verified))
      .mockResolvedValueOnce(mockChatAudit({ p_0: 'essential', p_1: 'redundant', p_2: 'supporting' }))
    const result = await retrieveSag2(input.sag2, 'Compare rewards', llm)
    expect(llm).toHaveBeenCalledTimes(2)
    expect(JSON.parse(llm.mock.calls[1][0].split('\n').at(-1)!).evidence.map((u: { text: string }) => u.text))
      .toEqual([accuracy, format])
    expect(result.sag2.roundTrace![0].verification).toBe(verified ? 'confirmed' : 'rolled-back')
    expect(result.sag2.prunedUnitIds).toEqual(verified ? [duplicate.id] : [])
    expect(result.selected.map(item => item.nodeId)).toEqual(verified ? [first.id, distinct.id] : unitIds)
    expect(result.sag2.stopReason).toBe(verified ? 'pruned' : 'just-right')
  })

  it('verifies a sufficient set after removing two irrelevant units', async () => {
    const llm = vi.fn(async () => mockChatAudit({}, false))
      .mockResolvedValueOnce(mockChatAudit({ p_0: 'irrelevant', p_2: 'irrelevant' }))
    const result = await retrieveSag2(input.sag2, 'Explain rewards', llm)
    expect(llm).toHaveBeenCalledTimes(2)
    expect(result.sag2.roundTrace![0].verification).toBe('rolled-back')
    expect(result.selected.map(item => item.nodeId)).toEqual(unitIds)
  })

  it('distinguishes intentionally removed units from budget omissions for the same explicit scope', async () => {
    const llm = async () => mockChatAudit({ p_1: 'irrelevant' })
    const retrieve = (maxContextChars: number) => retrieveRagContext(
      [input], 'Explain Section 2.2.2', [], llm, { retrievalMode: 'sag2', maxContextChars },
    )
    const full = await retrieve(4000)
    const target = full.retrievals[0].sag2!.scopeCoverage!.targets![0]
    expect(target).toMatchObject({
      searchableUnitCount: 3, requiredUnitIds: [first.id, distinct.id], complete: true,
      intentionallyPrunedUnitIds: [duplicate.id], budgetOmittedUnitIds: [], omittedUnitIds: [],
    })
    expect(full.contextTruncated).toBe(false)
    const limited = await retrieve(120)
    const clipped = limited.retrievals[0].sag2!.scopeCoverage!.targets![0]
    expect(limited.context.length).toBeLessThanOrEqual(120)
    expect(limited.contextTruncated).toBe(true)
    expect(clipped.complete).toBe(false)
    expect(clipped.intentionallyPrunedUnitIds).toEqual([duplicate.id])
    expect(clipped.budgetOmittedUnitIds).toHaveLength(1)
    expect(clipped.budgetOmittedUnitIds).toEqual(clipped.omittedUnitIds)
    expect(clipped.budgetOmittedUnitIds).not.toContain(duplicate.id)
  })
})

describe('Conservative evidence decisions', () => {
  const input = paper([section('1 Trials', 3)]).sag2.hierarchy!.units
  const unitIds = input.map(unit => unit.id)
  const roles = { [unitIds[1]]: 'redundant', [unitIds[2]]: 'irrelevant' }
  const prune = (a: string, b: string, sufficient = true) => applySafePruning({
    evidence: [{ ...input[0], text: a }, { ...input[1], text: b }, input[2]],
    audit: buildAuditFromChatRoles({ unitIds, unitRoles: roles, sufficient }),
    isUnitCitable: () => true, targetsByUnitId: new Map(), explicitObjectUnitIds: new Set(),
  })

  it('only prunes irrelevant evidence while coverage is insufficient', () => {
    const text = 'The optical margin improves under controlled testing.'
    expect(prune(text, text, false).droppedIds).toEqual([unitIds[2]])
    expect(prune(text, text).droppedIds).toEqual(unitIds.slice(1))
  })

  it.each([
    ['precision did not improve but recall did', 'recall did not improve but precision did'],
    ['we did not measure precision but measured recall', 'we did not measure recall but measured precision'],
    ['x is stable and y is not stable', 'x is not stable and y is stable'],
    ['the mean bias was − 5%', 'the mean bias was + 5%'],
    ['the mean bias was −.5', 'the mean bias was +.5'],
    ['+5%', '-5%'],
    ['±5%', '−5%'],
    ['LoRA', 'DoRA'],
    ['Qwen', 'qwen'],
    ['is stable', 'isn\'t stable'],
    ['were stable', 'weren’t stable'],
    ['AUC was 80% and FPR was 20%', 'AUC was 20% and FPR was 80%'],
    ['AUC was 80% and FPR was 20%', 'FPR was 80% and AUC was 20%'],
    ['AUC reached 80% and FPR reached 20%', 'FPR reached 80% and AUC reached 20%'],
    ['Model A is stable and Model B is not stable', 'Model A is not stable and Model B is stable'],
    ['92.4%', '92.5%'],
    ['92.4%', '92.4'],
    ['80% and 90%', '80%, 80% and 90%'],
    ['GPT-4', 'OPT-4'],
    ['model_A', 'model_B'],
    ['SVM', 'MLP'],
    ['did not improve', 'did improve'],
    ['没有变化', '变化'],
    ['collapsed', 'stabilized'],
  ])('protects differing factual signatures in near-identical passages (%s vs %s)', (left, right) => {
    const common = 'Repeated independent optical memory evaluations using the held out validation dataset show consistent results across multiple random seed trials under identical conditions'
    const a = common + ' ' + left
    const b = common + ' ' + right
    expect(prune(a, b).droppedIds).toEqual([unitIds[2]])
    expect(prune(b, a).droppedIds).toEqual([unitIds[2]])
  })

  it.each([
    ['− 5%', '-5%'],
    ['−.5', '-0.5'],
    ['+ .5%', '+0.5%'],
  ])('recognizes equivalent signed values %s and %s', (a, b) => {
    const prefix = 'the estimated mean bias was '
    expect(prune(prefix + a, prefix + b).droppedIds).toEqual(unitIds.slice(1))
  })

  it('retains reordered statements with the same words but different adjacent pairs', () => {
    const left = 'precision improves recall while noise reduces accuracy'
    const right = 'accuracy improves precision while recall reduces noise'
    expect(prune(left, right).droppedIds).toEqual([unitIds[2]])
  })

  it('requires four common tokens and symmetric similarity, counting numeric tokens', () => {
    const short = 'Optical margin improves'
    const longer = short + ' across distinct data distributions under increased noise'
    expect(prune(short, short).droppedIds).toEqual([unitIds[2]])
    expect(prune(short + ' 12', short + ' 12').droppedIds).toEqual(unitIds.slice(1))
    const a = short + ' consistently'
    expect(prune(a, longer + ' consistently').droppedIds).toEqual([unitIds[2]])
    expect(prune(longer + ' consistently', a).droppedIds).toEqual([unitIds[2]])
  })

  it('applies epsilon to both marginals and both drop thresholds', () => {
    const threshold = 0.7 + 0.1
    const audit = buildAuditFromChoiceProbabilities({
      unitIds: ['a', 'b'],
      probabilities: { just_right: 0.7, insufficient: 0.1, overflow: 0.1, insufficient_and_overflow: 0.1 },
      unitRoleProbs: {
        a: { essential: 0, supporting: 0.2, redundant: 0, irrelevant: threshold },
        b: { essential: 0, supporting: 0.2, redundant: threshold, irrelevant: 0 },
      },
    })
    expect(audit).toMatchObject({ coverage: 'sufficient', dropIds: ['a', 'b'] })
    expect(buildAuditFromChoiceProbabilities({
      unitIds: [], unitRoleProbs: {},
      probabilities: { just_right: 0.4, insufficient: 0.1, overflow: 0.4, insufficient_and_overflow: 0.1 - 1e-12 },
    }).noise).toBe('overflow')
  })

  it.each(['choice', 'noul-compat'] as const)('ignores the last group verdict in %s mode', async mode => {
    let groups = 0
    const { backend } = jev(body => {
      if (body.questions.audit || body.questions.sufficient) groups++
      return mockJevAudit(body.questions, groups === 1 ? 'insufficient' : 'just_right', { p_159: 'irrelevant' })
    }, mode)
    const audit = await backend.auditEvidence(auditInput(160, '汉'.repeat(410)))
    expect(groups).toBeGreaterThan(1)
    expect(audit).toMatchObject({
      auditMode: mode, reduced: true, verdict: 'insufficient', coverage: 'insufficient',
      unitRoles: { 'unit-159': 'irrelevant', 'unit-0': 'supporting' },
    })
    expect(audit).not.toHaveProperty('probabilities')
    expect(audit).not.toHaveProperty('sufficientProb')
  })

  it.each(['auto', 'NOUL', '', null, 1])('rejects invalid runtime audit mode %j before I/O', async mode => {
    const fetchImpl = vi.fn()
    const options = { fetchImpl, auditMode: mode as JevAuditMode }
    expect(() => createSystemOneHierarchicalDecision(config, options)).toThrow('auditMode')
    await expect(probeSystemOneCapabilities(config, options)).rejects.toThrow('auditMode')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('strips pathological tokens and bounds both individual and combined search hints', async () => {
    const attack = 'Z'.repeat(16000)
    const hints = ['  useful ' + attack + ' term  ', attack, ...Array.from({ length: 12 }, (_, i) => i + ' gain'.repeat(30))]
    const backend = createChatHierarchicalDecision(async prompt => prompt.startsWith('Audit')
      ? mockChatAudit({}, false, hints) : mockSelection([], false, hints))
    const audit = await backend.auditEvidence(auditInput(1))
    const selection = await backend.selectBlocks({
      query: 'memory', candidates: auditInput(2).evidence, selectedSoFar: [], limit: 1, hop: 1, maxHops: 2,
    })
    for (const terms of [audit.missingHints!, selection.bridgeTerms!]) {
      expect(terms[0]).toBe('useful term')
      expect(terms.length).toBeLessThanOrEqual(6)
      expect(terms.join(', ').length).toBeLessThanOrEqual(320)
      expect(terms.every(t => t.length <= 80 && t === t.trim() && !/\S{49}/.test(t))).toBe(true)
    }
  })

  it('scans long unbroken Latin text without retrying hyphen repair at each letter', () => {
    const text = 'x'.repeat(16_000)
    expect(sag2Tokenize('inter-\nvention')).toContain('intervention')
    const timings = Array.from({ length: 5 }, () => {
      const start = performance.now()
      const tokens = sag2Tokenize(text)
      const elapsed = performance.now() - start
      expect(tokens).toContain(text)
      return elapsed
    })
    expect(timings.sort((a, b) => a - b)[2]).toBeLessThan(5)
  })
})

describe('Scope boundaries during expansion', () => {
  it.each([
    ['The notation λ', 'The notation β(λ) is defined as a ratio.', 'The notation λ denotes a penalty.'],
    ['The notation λ', 'The notation λ_2 denotes a rate.', 'The notation λ denotes a penalty.'],
    ['The notation λ', 'The notation λ_{2} denotes a rate.', 'The notation λ denotes a penalty.'],
    ['The notation λ', 'The notation λ₂ denotes a rate.', 'The notation λ denotes a penalty.'],
    ['The notation λ_2', 'The notation λ denotes a penalty.', 'The notation λ₂ denotes a rate.'],
    ['The notation A_i', 'The notation A denotes an array.', 'The notation A_{i} denotes an element.'],
    ['The optical loss', 'The optical density is defined as absorbance.', 'The optical loss is defined as attenuation.'],
    ['The optical margin', 'The optical margin variance is defined as dispersion.', 'The optical margin is defined as peak minus baseline.'],
    ['The optical margin', 'The variance of optical margin is defined as dispersion.', 'The optical margin is defined as peak minus baseline.'],
    ['The optical margin', 'The mean optical margin is defined as an average.', 'The optical margin is defined as peak minus baseline.'],
    ['The mean optical margin', 'The optical margin is defined as peak minus baseline.', 'The mean optical margin is defined as an average.'],
    ['The optical margin', 'The margin optical is defined as a different term.', 'The optical margin is defined as peak minus baseline.'],
    ['The notation λ', 'The notation β is defined as the ratio of λ to sample size.', 'The notation λ denotes a penalty.'],
    ['The optical margin', 'The optical density is defined as absorbance.', 'The optical margin is defined as peak minus baseline.'],
  ])('matches the full subject of %s without exposing a different definition', async (subject, unrelated, relevant) => {
    const input = paper([
      { title: '1 Glossary', paragraphs: [unrelated, relevant] },
      { title: '2 Theory', paragraphs: [subject + ' is defined in Section 1.'] },
    ])
    const llm = vi.fn(async (_prompt: string) => mockChatAudit()).mockResolvedValueOnce(mockChatAudit({}, false))
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', llm)
    expect(result.context).toContain(relevant)
    expect(result.context).not.toContain(unrelated)
    expect(llm.mock.calls.flat().join(' ')).not.toContain(unrelated)
  })

  it('matches definitions by referenced concept and excludes definitely and unrelated metrics', async () => {
    const input = paper([
      { title: '1 Terms', paragraphs: [
        'The audio metric is defined as spectral clarity.',
        'Optical margin definitely matters here.',
        'The optical margin is defined as peak minus baseline.',
      ] },
      { title: '2 Evaluation', paragraphs: ['The optical margin defined in Section 1 increased.'] },
    ])
    const llm = vi.fn(async () => mockChatAudit()).mockResolvedValueOnce(mockChatAudit({}, false))
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', llm)
    expect(result.context).toContain('peak minus baseline')
    expect(result.context).not.toMatch(/definitely|audio metric/)
    expect(result.selected).toHaveLength(2)
  })

  it('requires a definition construction in the reference itself', async () => {
    const input = paper([
      section('1 Background', 1, 'Optical margin is defined here'),
      section('2 Results', 1, 'Optical margin definitely matters in Section 1'),
    ])
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', async () => mockChatAudit({}, false))
    expect(result.context).not.toContain('defined here')
    expect(result.sag2.rounds).toBe(1)
  })

  it('binds symbols to the correct reference and sends only authorized external snippets for routing', async () => {
    const input = paper([
      { title: '1 Glossary', paragraphs: [
        'Confidential recruitment protocol and committee minutes.',
        'The notation λ represents regularization strength.',
        'The notation β represents a different parameter.',
      ] },
      { title: '2 Method', paragraphs: [
        'The notation λ in Sec. 1 controls training.',
        'Another local paragraph on experimental settings.',
      ] },
    ])
    const calls: string[] = []
    const llm = vi.fn(async (prompt: string) => {
      calls.push(prompt)
      const data = JSON.parse(prompt.split('\n').at(-1)!)
      if (data.sections) return mockSelection([data.sections.find((s: { path: string }) => s.path.includes('Glossary')).id])
      return mockChatAudit({}, calls.length > 1)
    })
    const result = await retrieveSag2(input.sag2, 'Explain training in Section 2', llm, {
      sag2Strategy: { k: 1, kPrime: 1 },
    })
    expect(calls).toHaveLength(3)
    expect(calls[1]).toContain('regularization strength')
    expect(calls.join(' ')).not.toMatch(/committee|recruitment|different parameter|β/)
    expect(result.context).toContain('regularization strength')
  })

  it.each([
    ['λ', 'represents loss'],
    ['A', 'denotes the attention matrix'],
  ])('requires the exact referenced notation %s even when the verbs match', async (symbol, meaning) => {
    const input = paper([
      { title: '1 Glossary', paragraphs: [
        'The notation β represents confidential salaries.',
        'The notation β represents loss.',
        'The model defines loss and represents the result.',
        'The notation ' + symbol + ' ' + meaning + '.',
      ] },
      { title: '2 Theory', paragraphs: ['The notation ' + symbol + ' defined in Section 1 represents loss.'] },
    ])
    const llm = vi.fn(async (_prompt: string) => mockChatAudit()).mockResolvedValueOnce(mockChatAudit({}, false))
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', llm)
    expect(result.context).toContain('The notation ' + symbol + ' ' + meaning)
    expect(result.selected).toHaveLength(2)
    expect(llm.mock.calls.flat().join(' ')).not.toMatch(/β|confidential|model defines/)
  })

  it('rejects a different symbol even if both definitions mention the same domain phrase', async () => {
    const input = paper([
      { title: '1 Glossary', paragraphs: [
        'The optical margin β is defined as confidential data.',
        'The optical margin λ is defined as the peak difference.',
      ] },
      { title: '2 Theory', paragraphs: ['The optical margin λ is defined in Section 1.'] },
    ])
    const llm = vi.fn(async () => mockChatAudit()).mockResolvedValueOnce(mockChatAudit({}, false))
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', llm)
    expect(result.context).toContain('peak difference')
    expect(result.context).not.toContain('confidential')
  })

  function floatingFormula(previous: string, next: string, equation = 'E = m c² (1)') {
    const input = paper([
      { title: '1 Logistics', paragraphs: [previous, next] },
      { title: '2 Theory', paragraphs: [equation] },
    ])
    const h = input.sag2.hierarchy!
    const [before, after, formula] = h.units
    Object.assign(formula, {
      kind: 'formula', objectIds: ['eq1'], label: '(1)', physicalSectionId: before.sectionId,
      physicalPrevId: before.id, physicalNextId: after.id,
    })
    h.objectGraph.byLabelKey['formula:1'] = ['eq1']
    h.objectGraph.byObjectId.eq1 = {
      objectId: 'eq1', kind: 'formula', label: '(1)', sectionId: formula.sectionId,
      unitIds: [formula.id], mentioningUnitIds: [], referencedSectionIds: [],
    }
    return input
  }

  it.each([
    ['Where possible, a control group was included in the trial.', false],
    ['Where available, a measure of patient satisfaction was recorded.', false],
    ['where a controls the gradient.', true],
    ['where b measures the offset.', true],
    ['where a and b are the slope and intercept, respectively.', true],
    ['where a and z are the slope and intercept, respectively.', false],
    ['其中 a 和 b 分别表示斜率和截距。', true],
    ['其中 z 和 b 分别表示斜率和截距。', false],
    ['Where permitted, a committee shares confidential records.', false],
    ['where a denotes the slope and b is the intercept.', true],
    ['where a committee meets and z denotes a slope.', false],
    ['其中，a 表示斜率，b 为截距。', true],
    ['其中，a 组负责保管机密记录。', false],
  ] as const)('requires a direct binding to a variable in the equation (%s)', async (text, allowed) => {
    const input = floatingFormula('The meeting is private.', text, 'y = a x + b (1)')
    const llm = vi.fn(async (_prompt: string) => mockChatAudit())
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', llm)
    expect(result.context).toContain('y = a x + b')
    expect(result.context.includes(text)).toBe(allowed)
    expect(llm.mock.calls.flat().join(' ').includes(text)).toBe(allowed)
  })

  it.each([
    ['where a, b, and c denote the three coefficients.', true],
    ['where z, b, and c denote the three coefficients.', false],
    ['where a, z, and c denote the three coefficients.', false],
  ] as const)('checks every member of a coordinated variable list (%s)', async (text, allowed) => {
    const input = floatingFormula('Unrelated logistics.', text, 'y = a x² + b x + c (1)')
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', async () => mockChatAudit())
    expect(result.context.includes(text)).toBe(allowed)
  })

  it.each([
    'where c is the speed of light.',
    '其中 c 表示光速。',
    'm denotes the mass of the particle.',
    'The energy relation in Eq. (1) follows from relativity.',
  ])('admits related outside formula prose only (%s)', async explanation => {
    const input = floatingFormula('The recruitment committee met on Friday.', explanation)
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', async () => mockChatAudit())
    expect(result.context).toContain(explanation)
    expect(result.context).toContain('E = m')
    expect(result.context).not.toContain('committee')
  })

  it.each([
    'Where permitted, staff share confidential records.',
    '其中，员工可以分享机密记录。',
    'where x denotes an unrelated variable.',
  ])('rejects unrelated formula prose outside the requested section (%s)', async text => {
    const input = floatingFormula('where c is mentioned before the equation.', text)
    const llm = vi.fn(async (_prompt: string) => mockChatAudit())
    const result = await retrieveSag2(input.sag2, 'Explain Section 2', llm)
    expect(result.selected).toHaveLength(1)
    expect(llm.mock.calls.flat().join(' ')).not.toMatch(/confidential|机密|unrelated variable|mentioned before/)
  })

  it('permits a linked introduction before a formula and a matching subscript after it', async () => {
    const input = floatingFormula('The equation for r_i is defined as follows:', 'where r_i denotes the reward.', 'r_i = x + y (1)')
    const result = await retrieveSag2(input.sag2, 'Explain Eq. (1)', async () => mockChatAudit())
    expect(result.selected).toHaveLength(3)
  })

  it.each(['each-round', 'final-only'] as const)('revisits a retained equation with one seat under %s', async auditPolicy => {
    const input = floatingFormula('Where permitted, staff share confidential records.', 'where c denotes the speed of light.')
    const llm = vi.fn(async (prompt: string) => mockChatAudit({}, prompt.includes('speed of light')))
    const result = await retrieveSag2(input.sag2, 'Explain Eq. (1)', llm, { sag2Strategy: { kPrime: 1, auditPolicy } })
    expect(llm).toHaveBeenCalledTimes(auditPolicy === 'each-round' ? 2 : 1)
    const [, explanation, formula] = input.sag2.hierarchy!.units
    expect(result.sag2.roundTrace?.map(round => round.addedUnitIds)).toEqual([[formula.id], [explanation.id]])
    expect(result.sag2.stopReason).toBe('just-right')
    expect(result.context).toContain('speed of light')
    expect(result.context).not.toContain('confidential')
  })

  it('uses all eight default seats for equations and retrieves their explanations on the next round', async () => {
    const labels = Array.from({ length: 8 }, (_, i) => '(' + (i + 1) + ')')
    const input = paper([{ title: '1 Energy', paragraphs: labels.flatMap(label => [
      'E = m c² ' + label, 'where c denotes the speed of light for experiment ' + label + '.',
    ]) }])
    const { units, objectGraph } = input.sag2.hierarchy!
    for (const [i, label] of labels.entries()) {
      const formula = units[2 * i]
      const objectId = 'energy-' + i
      Object.assign(formula, {
        kind: 'formula', objectIds: [objectId], label, physicalNextId: units[2 * i + 1].id,
      })
      objectGraph.byLabelKey['formula:' + (i + 1)] = [objectId]
      objectGraph.byObjectId[objectId] = {
        objectId, kind: 'formula', label, sectionId: formula.sectionId,
        unitIds: [formula.id], mentioningUnitIds: [], referencedSectionIds: [],
      }
    }
    const llm = vi.fn(async () => mockChatAudit()).mockResolvedValueOnce(mockChatAudit({}, false))
    const result = await retrieveSag2(input.sag2, 'Explain ' + labels.map(l => 'Eq. ' + l).join(' and '), llm)
    expect(result.sag2.roundTrace?.map(round => round.addedUnitIds.slice().sort())).toEqual([
      units.filter(u => u.kind === 'formula').map(u => u.id).sort(),
      units.filter(u => u.kind === 'paragraph').map(u => u.id).sort(),
    ])
    expect(result.sag2.selectedCount).toBe(16)
  })

  it('filters the object-only audit card and rejects unrelated adjacent prose in both directions', async () => {
    const input = floatingFormula('The recruitment office is closed.', 'The committee meets next week.')
    const card = input.sag2.hierarchy!.sectionCards.at(-1)!
    card.leadSnippet = 'Unauthorized internal introduction'
    card.representativeSnippets = ['Unauthorized extra']
    card.topKeywords = ['Unauthorized']
    card.objectLabels = ['Unauthorized label']
    card.childHeadings = ['Unauthorized child']
    const llm = vi.fn(async (_prompt: string) => mockChatAudit())
    const result = await retrieveSag2(input.sag2, 'Explain Eq. (1)', llm)
    expect(result.selected).toHaveLength(1)
    expect(llm.mock.calls[0][0]).not.toMatch(/Unauthorized|committee|recruitment/)
    expect(JSON.parse(llm.mock.calls[0][0].split('\n').at(-1)!).scopeCards[0].lead).toContain('E = m')
  })
})

describe('Bounded selection and stopping conditions', () => {
  const many = paper(Array.from({ length: 32 }, (_, i) => section(`${i + 1} Trials`, 14, `Study group ${i}`)))

  it('limits both remote levels to locally ranked candidates and keeps unseen units available', async () => {
    const { backend, requests } = jev(body => mockJevAudit(body.questions, 'insufficient'))
    const sections = vi.spyOn(backend, 'selectSections')
    const blocks = vi.spyOn(backend, 'selectBlocks')
    const result = await retrieveSag2(many.sag2, 'trial performance', vi.fn(), {
      hierarchicalDecision: backend, sag2Strategy: { maxRounds: 3 },
    })
    expect(result.sag2.rounds).toBe(3)
    expect(sections.mock.calls.map(([input]) => input.sections.length)).toEqual([24, 24, 24])
    expect(blocks.mock.calls.map(([input]) => input.candidates.length)).toEqual([24, 24, 24])
    const visited = new Set(blocks.mock.calls[0][0].candidates.map(c => c.id))
    expect(blocks.mock.calls[1][0].candidates.some(c => !visited.has(c.id))).toBe(true)
    for (const request of requests) {
      expect(Object.keys(request.state.candidates ?? {}).length).toBeLessThanOrEqual(24)
    }
  })

  it('reserves seats for uncovered targets before truncating a remote candidate batch', async () => {
    const ranked = Array.from({ length: 100 }, (_, i) => ({
      id: String(i), score: 100 - i, targets: [i === 99 ? 'rare' : 'common'],
    }))
    const decide = vi.fn(async (batch: typeof ranked) => batch.slice(0, 2).map(item => item.id))
    const selected = await selectRanked(ranked, 2, ['common', 'rare'], decide, 24)
    expect(decide.mock.calls[0][0]).toHaveLength(24)
    expect(decide.mock.calls[0][0]).toContain(ranked[99])
    expect(selected).toEqual([ranked[99], ranked[0]])
  })

  it.each(['each-round', 'final-only'] as const)('audits unchanged evidence exactly once under %s', async auditPolicy => {
    const calls: string[] = []
    const llm = vi.fn(async (prompt: string) => {
      if (prompt.startsWith('Select the paper sections')) {
        calls.push('sections')
        return mockSelection([])
      }
      calls.push('audit')
      return mockChatAudit({}, false)
    })
    const result = await retrieveSag2(many.sag2, 'trial results', llm, { sag2Strategy: { auditPolicy } })
    expect(result.sag2.roundTrace![1].addedUnitIds).toEqual([])
    expect(result.sag2.roundTrace![1].retainedUnitIds).toEqual(result.sag2.roundTrace![0].retainedUnitIds)
    expect(calls).toEqual(auditPolicy === 'each-round' ? ['audit', 'sections'] : ['sections', 'audit'])
    if (auditPolicy === 'each-round') expect(result.sag2.stopReason).toBe('no-progress')
  })

  it('still audits after pruning changed the evidence since the last audit', async () => {
    const llm = vi.fn(async (prompt: string) => prompt.startsWith('Select the paper sections')
      ? mockSelection([]) : mockChatAudit())
      .mockResolvedValueOnce(mockChatAudit({ p_0: 'irrelevant' }, false))
    const result = await retrieveSag2(many.sag2, 'trial results', llm)
    expect(result.sag2).toMatchObject({ rounds: 2, logicalDecisions: 3, selectedCount: 7, stopReason: 'pruned' })
  })

  it('honors legacy maxHops and maxPassages independently, including the cross-round limit', async () => {
    const { backend } = jev(body => mockJevAudit(body.questions, 'insufficient'))
    const oneHop = await retrieveSag2(many.sag2, 'trials', vi.fn(), { hierarchicalDecision: backend, maxHops: 1 })
    expect(oneHop.sag2).toMatchObject({ rounds: 1, selectedCount: 8, stopReason: 'max-rounds' })
    const tiny = await retrieveSag2(many.sag2, 'trials', vi.fn(), { hierarchicalDecision: backend, maxPassages: 1 })
    expect(tiny.sag2).toMatchObject({ rounds: 1, selectedCount: 1 })
    const combined = await retrieveSag2(many.sag2, 'Compare Sections 1 and 2', vi.fn(), {
      hierarchicalDecision: backend, maxPassages: 1,
    })
    expect(combined.selected).toHaveLength(1)
    expect(combined.sag2.scopeCoverage?.complete).toBe(false)
    const override = await retrieveSag2(many.sag2, 'trials', vi.fn(), {
      hierarchicalDecision: backend, maxPassages: 1, maxHops: 1,
      sag2Strategy: { maxRounds: 2, kPrime: 3 },
    })
    expect(override.sag2).toMatchObject({ rounds: 2, selectedCount: 6 })
  })

  it('refills a legacy maxPassages seat freed by pruning during the first audit', async () => {
    const input = paper([section('1 Trials', 4, 'Trial performance')])
    const llm = vi.fn(async () => mockChatAudit()).mockResolvedValueOnce(mockChatAudit({ p_0: 'irrelevant' }, false))
    const result = await retrieveSag2(input.sag2, 'trial performance', llm, { maxPassages: 3 })
    const [first, second] = result.sag2.roundTrace!
    expect(first.addedUnitIds).toHaveLength(3)
    expect(first.retainedUnitIds).toHaveLength(2)
    expect(second.addedUnitIds).toHaveLength(1)
    expect(first.addedUnitIds).not.toContain(second.addedUnitIds[0])
    expect(second.retainedUnitIds).toHaveLength(3)
    expect(result.sag2.stopReason).toBe('pruned')
  })

  it('limits the second selection to remaining legacy capacity after a partial first selection', async () => {
    const { backend } = jev(body => mockJevAudit(body.questions, 'insufficient'))
    const blocks = vi.spyOn(backend, 'selectBlocks').mockImplementationOnce(async ({ candidates }) => ({
      selected: [{ id: candidates[0].id, rank: 0 }], transportCalls: 1,
    }))
    const result = await retrieveSag2(many.sag2, 'trials', vi.fn(), {
      hierarchicalDecision: backend, maxPassages: 3, maxHops: 4, sag2Strategy: { round1SelectionMode: 'decision' },
    })
    expect(blocks.mock.calls.map(([input]) => input.limit)).toEqual([3, 2])
    expect(result.sag2.selectedCount).toBe(3)
  })

  it('indexes candidate memberships once instead of rescanning every ranked item per target', async () => {
    let reads = 0
    const targets = Array.from({ length: 400 }, (_, i) => 'target-' + i)
    const ranked = targets.map((target, i) => ({
      id: String(i), score: 1,
      get targets() {
        reads++
        return [target]
      },
    }))
    const selected = await selectRanked(ranked, 4, targets)
    expect(selected.length).toBe(targets.length)
    expect(reads).toBeLessThanOrEqual(4 * targets.length)
    let sharedReads = 0
    const shared = {
      id: 'shared', score: 0,
      get targets() {
        sharedReads++
        return targets
      },
    }
    expect(await selectRanked([...ranked, shared], 4, targets)).toEqual(ranked)
    expect(sharedReads).toBe(1)
  })

  it('builds section and unit indexes once for many independent section references', async () => {
    const hierarchy = many.sag2.hierarchy!
    const plan = await buildQueryPlan({
      query: 'Compare all trials', history: [], needsRewrite: false, needsBilingualExpansion: false,
    })
    plan.sectionReferences = hierarchy.sections.map(s => s.sectionNumber!)
    let sectionReads = 0
    let unitReads = 0
    const scope = resolveScope({
      ...hierarchy,
      sections: hierarchy.sections.map(section => ({
        ...section,
        get sectionNumber() {
          sectionReads++
          return section.sectionNumber
        },
      })),
      units: hierarchy.units.map(unit => ({
        ...unit,
        get sectionId() {
          unitReads++
          return unit.sectionId
        },
      })),
    }, plan, 8)
    expect(scope.explicitTargets).toHaveLength(32)
    expect(scope.explicitTargets.every(t => t.unitIds.length === 14)).toBe(true)
    expect(sectionReads).toBeLessThanOrEqual(hierarchy.sections.length * 2)
    expect(unitReads).toBeLessThanOrEqual(hierarchy.units.length * 4)
  })
})

describe('Deferred object discussion retrieval', () => {
  const query = 'Table 2 的核心实验结果是什么？'
  const caption = 'Table 2. Main results.'
  const lead = 'Table 2 reports the main experiments.'
  const results = ['P103 Accuracy improved.', 'P104 Recall increased.', 'P105 Costs fell.', 'P106 Gains held.']

  function table(input: ReturnType<typeof paper>, index: number, number = '2', mentions: number[] = []) {
    const { units, objectGraph } = input.sag2.hierarchy!
    const unit = units[index]
    const objectId = 'T' + number
    const label = 'Table ' + number
    Object.assign(unit, { kind: 'table', objectIds: [objectId], label })
    objectGraph.byLabelKey['table:' + number.toLowerCase()] = [objectId]
    objectGraph.byObjectId[objectId] = {
      objectId, kind: 'table', label, sectionId: unit.sectionId, unitIds: [unit.id],
      mentioningUnitIds: mentions.map(i => units[i].id), referencedSectionIds: [],
    }
    for (const i of mentions) units[i].mentionedObjectIds.push(objectId)
    return unit
  }

  async function run(input: ReturnType<typeof paper>, question = query, sufficientAt = 2, finalOnly = false) {
    let audits = 0
    const { backend } = jev(body => mockJevAudit(body.questions,
      body.state.evidence && ++audits < sufficientAt ? 'insufficient' : 'just_right'))
    const audit = vi.spyOn(backend, 'auditEvidence')
    const sections = vi.spyOn(backend, 'selectSections')
    const blocks = vi.spyOn(backend, 'selectBlocks')
    const result = await retrieveSag2(input.sag2, question, vi.fn(), {
      hierarchicalDecision: backend, sag2Strategy: { auditPolicy: finalOnly ? 'final-only' : 'each-round' },
    })
    const unitById = new Map(input.sag2.hierarchy!.units.map(u => [u.id, u]))
    return {
      result, sections, blocks, audits: audit.mock.calls.map(([input]) => input),
      candidates: (result.sag2.roundTrace?.[1]?.consideredUnitIds ?? []).map(id => unitById.get(id)!.text),
    }
  }

  it('recovers CoLaR P103–P106 only after an insufficient caption and lead-in audit', async () => {
    const input = paper([{ title: '4.4 Experiments', paragraphs: [caption, lead, ...results] }])
    table(input, 0, '2', [1])
    const { audits, result } = await run(input)
    expect(audits[0].evidence.map(u => u.text)).toEqual([caption, lead])
    expect(audits[1].evidence.map(u => u.text)).toEqual([caption, lead, ...results])
    expect(result.sag2).toMatchObject({ rounds: 2, stopReason: 'just-right' })
  })

  it('stops after comparing two self-contained tables without selecting siblings', async () => {
    const input = paper([{ title: '4 Results', paragraphs: ['Table 1. Score 90.', 'Table 2. Score 92.', 'Table 3. Other.', lead] }])
    table(input, 0, '1')
    table(input, 1)
    table(input, 2, '3')
    const { audits, sections, blocks, result } = await run(input, 'Compare Tables 1 and 2', 1)
    expect(audits[0].evidence.map(u => u.text)).toEqual(['Table 1. Score 90.', 'Table 2. Score 92.'])
    expect(result.sag2).toMatchObject({ rounds: 1, stopReason: 'just-right' })
    expect(sections).not.toHaveBeenCalled()
    expect(blocks).not.toHaveBeenCalled()
  })

  it('uses the semantic owner of a floating table and excludes its physical host and descendants via production indexing', async () => {
    const blocks: PdfAnalysis['structure']['blocks'] = [
      { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.3 Setup', memberIds: ['m1'] },
      { id: 'B1', page: 0, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P1', text: 'Host setup details.', memberIds: ['m2'] },
      { id: 'BT2', page: 0, box: { x: 0.1, y: 0.28, width: 0.8, height: 0.06 }, kind: 'caption', objectId: 'T2', text: caption, memberIds: ['m3'] },
      { id: 'H2', page: 1, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.4 Results', memberIds: ['m4'] },
      { id: 'B2', page: 1, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P2', text: lead, memberIds: ['m5'] },
      { id: 'B3', page: 1, box: { x: 0.1, y: 0.28, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P3', text: results[0], memberIds: ['m6'] },
      { id: 'H3', page: 2, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4.4.1 Appendix', memberIds: ['m7'] },
      { id: 'B4', page: 2, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.08 }, kind: 'paragraph', paragraphId: 'P4', text: 'Child details.', memberIds: ['m8'] },
    ]
    const { index, pages } = buildSag2Document({
      documentId: 'floating-table-paper', sourceHash: 'b'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION, structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 3, outline: [],
      structure: {
        blocks,
        objects: [{ id: 'T2', kind: 'table', page: 0, box: { x: 0.1, y: 0.28, width: 0.8, height: 0.06 }, label: 'Table 2', caption, captionBlockId: 'BT2', memberIds: ['m3'], availability: 'inline', reasons: [] }],
        links: [
          { from: 'BT2', to: 'T2', kind: 'caption' },
          { from: 'B2', to: 'T2', kind: 'mentions' },
        ],
        warnings: [],
      },
    })
    const input = {
      documentId: index.paperId, sag2: index, pages,
      tree: { nodeId: 'root', title: 'Root', startPage: 0, endPage: 2, summary: '', nodes: [] },
    }
    const { candidates, result } = await run(input)
    expect(candidates).toEqual([results[0]])
    expect(result.context).not.toContain('Host setup details.')
    expect(result.context).not.toContain('Child details.')
  })

  it.each([
    '1 Introduction',
    '1 引言',
    '开篇与摘要',
  ])('bounds an introductory forward pointer (%s) to 1-hop neighbors and recovers physical Results discussion via production indexing', async introHeading => {
    const blocks: PdfAnalysis['structure']['blocks'] = [
      { id: 'H1', page: 0, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: introHeading, memberIds: ['i1'] },
      { id: 'B1', page: 0, box: { x: 0.1, y: 0.12, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P1', text: 'Distant prose.', memberIds: ['i2'] },
      { id: 'B2', page: 0, box: { x: 0.1, y: 0.22, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P2', text: 'Before pointer.', memberIds: ['i3'] },
      { id: 'B3', page: 0, box: { x: 0.1, y: 0.32, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P3', text: lead, memberIds: ['i4'] },
      { id: 'B4', page: 0, box: { x: 0.1, y: 0.42, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P4', text: 'After pointer.', memberIds: ['i5'] },
      { id: 'B5', page: 0, box: { x: 0.1, y: 0.52, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P5', text: 'Other prose.', memberIds: ['i6'] },
      { id: 'H2', page: 1, box: { x: 0.1, y: 0.05, width: 0.8, height: 0.04 }, kind: 'heading', text: '4 Results', memberIds: ['r1'] },
      { id: 'BT2', page: 1, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.06 }, kind: 'caption', objectId: 'T2', text: caption, memberIds: ['r2'] },
      { id: 'B6', page: 1, box: { x: 0.1, y: 0.26, width: 0.8, height: 0.06 }, kind: 'paragraph', paragraphId: 'P6', text: results[0], memberIds: ['r3'] },
    ]
    const { index, pages } = buildSag2Document({
      documentId: 'intro-pointer-paper', sourceHash: 'c'.repeat(64),
      extractionVersion: PDF_EXTRACTION_VERSION, structureVersion: PDF_STRUCTURE_VERSION,
      pageCount: 2, outline: [],
      structure: {
        blocks,
        objects: [{ id: 'T2', kind: 'table', page: 1, box: { x: 0.1, y: 0.15, width: 0.8, height: 0.06 }, label: 'Table 2', caption, captionBlockId: 'BT2', memberIds: ['r2'], availability: 'inline', reasons: [] }],
        links: [
          { from: 'BT2', to: 'T2', kind: 'caption' },
          { from: 'B3', to: 'T2', kind: 'mentions' },
        ],
        warnings: [],
      },
    })
    const input = {
      documentId: index.paperId, sag2: index, pages,
      tree: { nodeId: 'root', title: 'Root', startPage: 0, endPage: 1, summary: '', nodes: [] },
    }
    const { audits, candidates } = await run(input)
    expect(audits[0].evidence.map(u => u.text).sort()).toEqual([caption, lead].sort())
    expect(candidates.sort()).toEqual(['After pointer.', 'Before pointer.', results[0]])
    expect(candidates).not.toContain('Distant prose.')
    expect(candidates).not.toContain('Other prose.')
  })

  it('keeps sibling objects mentioned by discussion out of cards, remote selectBlocks candidates and evidence', async () => {
    const manyDiscussion = Array.from({ length: 10 }, (_, i) => `Discussion finding ${i + 1} compares methods.`)
    const input = paper([{ title: '4 Results', paragraphs: [caption, ...manyDiscussion, 'Table S1. Secret.', 'Table 3. Secret.'] }])
    table(input, 0)
    table(input, 11, 'S1', [1])
    table(input, 12, '3', [2])
    const { audits, blocks, candidates, result } = await run(input)
    expect(blocks).toHaveBeenCalledTimes(1)
    const remoteCandidates = blocks.mock.calls[0][0].candidates.map(c => c.text)
    expect(remoteCandidates).toHaveLength(10)
    expect(remoteCandidates.join(' ')).not.toMatch(/Table S1|Table 3|Secret/)
    expect(candidates).toHaveLength(10)
    expect(JSON.stringify(audits[1].scopeCards)).not.toMatch(/Table S1|Table 3|Secret/)
    expect(result.context).not.toContain('Secret')
  })

  it('retains both mixed obligations and scopes the visited table region', async () => {
    const input = paper([
      { title: '1 Results', paragraphs: ['Table 1. Results.', 'Table 1 reports gains.', results[0], 'Table 3. Secret.'] },
      { title: '2 Baseline', paragraphs: ['Baseline accuracy was lower.'] },
    ])
    table(input, 0, '1', [1])
    table(input, 3, '3')
    const { audits, candidates, result } = await run(input, 'Compare Table 1 with Section 2')
    expect(candidates.sort()).toEqual([results[0], 'Table 1 reports gains.'])
    for (const audit of audits) {
      expect(audit.targets).toEqual(['section:2', 'object:table:1'])
      expect(audit.scopeCards).toHaveLength(2)
      expect(audit.scopeCards[0].leadSnippet).toBe('Table 1. Results.')
      expect(JSON.stringify(audit.scopeCards)).not.toContain('Secret')
    }
    expect(result.sag2.stopReason).toBe('just-right')
  })

  it('continues past a round where pruning drops an irrelevant discussion candidate while relevant ones remain', async () => {
    const input = paper([{
      title: '4.4 Experiments',
      paragraphs: [caption, 'Table 2 setup filler.', 'Table 2 key MATH accuracy rose by 5.36%.'],
    }])
    table(input, 0)
    let auditCall = 0
    const { backend } = jev(body => {
      if (!body.state.evidence) return mockJevAudit(body.questions, 'just_right')
      auditCall++
      if (auditCall === 1) return mockJevAudit(body.questions, 'insufficient')
      if (auditCall === 2) {
        const roles: Record<string, EvidenceRole> = {}
        for (const [key, item] of Object.entries(body.state.evidence)) {
          roles[key] = item.text.includes('filler') ? 'irrelevant' : 'essential'
        }
        return mockJevAudit(body.questions, 'insufficient_and_overflow', roles)
      }
      return mockJevAudit(body.questions, 'just_right')
    })
    const result = await retrieveSag2(input.sag2, 'Table 2 filler', vi.fn(), {
      hierarchicalDecision: backend,
      sag2Strategy: { kPrime: 1, maxRounds: 3, auditPolicy: 'each-round' },
    })
    expect(result.sag2.rounds).toBe(3)
    expect(result.sag2.stopReason).toBe('pruned')
    expect(result.context).toContain('5.36%')
    expect(result.context).not.toContain('filler')
  })

  it('guarantees at most one substantive audit under final-only even when maxPassages pruning frees a seat', async () => {
    const input = paper([{
      title: '4.4 Experiments',
      paragraphs: [caption, 'Table 2 filler note.', 'Table 2 accuracy gain 5.36%.', 'Table 2 latency dropped 82.8%.'],
    }])
    table(input, 0, '2', [1])
    const { backend } = jev(body => {
      if (!body.state.evidence) return mockJevAudit(body.questions, 'just_right')
      const roles: Record<string, EvidenceRole> = {}
      for (const [key, item] of Object.entries(body.state.evidence)) {
        roles[key] = item.text.includes('filler') ? 'irrelevant' : 'essential'
      }
      return mockJevAudit(body.questions, 'insufficient_and_overflow', roles)
    })
    const auditSpy = vi.spyOn(backend, 'auditEvidence')
    const result = await retrieveSag2(input.sag2, query, vi.fn(), {
      hierarchicalDecision: backend,
      maxPassages: 2,
      sag2Strategy: { maxRounds: 3, auditPolicy: 'final-only' },
    })
    expect(auditSpy).toHaveBeenCalledTimes(1)
    expect(result.sag2.rounds).toBe(1)
    expect(result.sag2.stopReason).toBe('no-progress')
  })

  it('defers final-only audit until discussion is retrieved', async () => {
    const input = paper([{ title: '4 Results', paragraphs: [caption, results[0]] }])
    table(input, 0)
    const { audits, result } = await run(input, query, 1, true)
    expect(audits).toHaveLength(1)
    expect(audits[0].evidence.map(u => u.text)).toEqual([caption, results[0]])
    expect(result.sag2.rounds).toBe(2)
  })

  it('stops with no progress when only a caption exists', async () => {
    const input = paper([{ title: '4 Results', paragraphs: [caption] }])
    table(input, 0)
    const { sections, blocks, result } = await run(input)
    expect(result.sag2).toMatchObject({ rounds: 1, stopReason: 'no-progress' })
    expect(sections).not.toHaveBeenCalled()
    expect(blocks).not.toHaveBeenCalled()
  })
})
