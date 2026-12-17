import { describe, it, expect, vi } from 'vitest'
import { buildSag2Index, type Sag2Passage } from '../utils/sag2'
import { GROUNDING_INSTRUCTION } from '../utils/answerMessages'
import { evidenceHref } from '../utils/sourceRef'
import type { IndexNode } from '../utils/pageIndex'
import type { ChatTurn } from '../utils/queryRewrite'
import type { Passage } from '../utils/passages'
import type { PassageIndex } from '../utils/passageIndex'
import type { StructureCard } from '../utils/structureCards'
import type { Embedder } from '../utils/embedder'

// Node 环境缺 DOMMatrix，pageIndex 顶层会初始化 pdfjs worker
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {},
  getDocument: vi.fn(),
}))

const {
  runRagPipeline,
  retrieveRagContext,
  generateRagAnswer,
  buildAnswerMessages,
  MATH_FORMAT_INSTRUCTION,
} =
  await import('../utils/ragPipeline')
const { materializeContext } = await import('../utils/contextTrace')
const { buildPassages, createEstimatingTokenCounter } = await import('../utils/passages')
const { buildTitleCards, cardsToIndexNodes } = await import('../utils/structureCards')
const { PASSAGE_INDEX_VERSION, passageConfigHash } = await import('../utils/passageIndex')

/** 与 contextTrace.test.ts 同款分词器：按空白切词并渲染为 ▁word。 */
const tokenizer = {
  tokenize: (text: string) => text.split(/\s+/).filter(Boolean).map(word => `▁${word}`),
}

function leaf(id: string, start: number, end: number): IndexNode {
  return { title: `S${id}`, nodeId: id, startPage: start, endPage: end, summary: `sum ${id}`, nodes: [] }
}

/** 多叶索引：scoreAndSelect 会实际发出打分请求 */
const multiLeafTree: IndexNode = {
  title: 'Paper', nodeId: 'root', startPage: 0, endPage: 3, summary: '', nodes: [leaf('0', 0, 1), leaf('1', 2, 3)],
}
/** 单叶索引：scoreAndSelect 短路，不发请求 */
const singleLeafTree: IndexNode = leaf('only', 0, 1)

const pages = ['p1', 'p2', 'p3', 'p4']
const EXPECTED_MATH_FORMAT_INSTRUCTION =
  '数学公式请使用 LaTeX：行内公式使用 $...$，独立公式使用 $$...$$。不要使用 \\(...\\) 或 \\[...\\] 包裹公式。'

describe('SAG2 pipeline', () => {
  const doc = { pages: ['Background facts', 'Laser cavity evidence'], layoutLines: [], outline: [] }
  const sag2 = buildSag2Index('paper', doc)
  const paper = { tree: singleLeafTree, pages: doc.pages, sag2 }

  it('uses the injected decision and counts only actual LLM requests', async () => {
    const llm = vi.fn().mockResolvedValue('["laser","cavity","激光"]')
    const decision = vi.fn(async () => ({ selectedIds: [sag2.passages[1].id], sufficient: true, bridgeTerms: [] }))
    const result = await retrieveRagContext([paper], '激光', [], llm, { retrievalMode: 'sag2' }, { sag2Decision: decision })
    expect(decision).toHaveBeenCalledOnce()
    expect(result.context).toBe('Laser cavity evidence')
    expect(result.retrievals[0].sag2).toMatchObject({ hops: 1, selectedCount: 1 })
    expect(result.llmCalls).toBe(1)
  })

  const jevDecision = () => ({
    selectRelevant: vi.fn(async (_query: string, candidates: readonly Sag2Passage[]) => [...candidates]),
    isSufficient: vi.fn().mockResolvedValue(true),
  })

  it('shares bilingual expansion across papers and counts only the caller that generated it', async () => {
    const llm = vi.fn().mockResolvedValue('["laser","cavity","激光"]')
    const systemOne = jevDecision()
    const result = await retrieveRagContext(
      [paper, paper], '激光', [], llm, { retrievalMode: 'sag2' }, { systemOne },
    )
    expect(llm).toHaveBeenCalledOnce()
    expect(result.llmCalls).toBe(1)
    expect(systemOne.selectRelevant).toHaveBeenCalledTimes(2)
    expect(result.retrievals.map(r => r.llmCalled)).toEqual([true, false])
    expect(result.retrievals.every(r => r.sag2?.expansionReason === 'no-hits' && r.context)).toBe(true)
  })

  it('uses the raw query with history and answers from the papers that have evidence', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockResolvedValue('Answer [S1].')
    const systemOne = jevDecision()
    systemOne.selectRelevant.mockResolvedValueOnce([])
    llm.mockResolvedValue('["laser","cavity","激光"]')
    const result = await runRagPipeline(
      [{ ...paper, documentId: 'miss' }, { ...paper, documentId: 'hit' }],
      'laser', [{ role: 'user', content: 'Old question' }, { role: 'assistant', content: 'Old answer' }],
      llm, generate, 'system', { retrievalMode: 'sag2' }, { systemOne },
    )
    expect(result).toMatchObject({ retrievalQuery: 'laser', rewritten: false, llmCalls: 2 })
    expect(result.retrievals.map(r => r.selected.length)).toEqual([0, 1])
    expect(result.answer).toContain('paper-source:hit')
    expect(llm).toHaveBeenCalledOnce()

    llm.mockClear()
    const lexical = await retrieveRagContext(
      [paper], 'laser', [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Reply' }],
      llm, { retrievalMode: 'sag2' }, { systemOne },
    )
    expect(lexical.llmCalls).toBe(0)
    expect(llm).not.toHaveBeenCalled()
  })

  it('blocks answer generation when JEV rejects all papers', async () => {
    const llm = vi.fn().mockResolvedValue('["laser","cavity","激光"]')
    const generate = vi.fn()
    const systemOne = jevDecision()
    systemOne.selectRelevant.mockResolvedValue([])
    await expect(runRagPipeline(
      [paper, paper], 'laser', [], llm, generate, 'system', { retrievalMode: 'sag2' }, { systemOne },
    )).rejects.toThrow('未找到可引用的论文证据')
    expect(generate).not.toHaveBeenCalled()
  })

  it('stops after expansion and the default decision when every candidate is rejected', async () => {
    const llm = vi.fn().mockResolvedValueOnce('["laser","cavity","激光"]')
      .mockResolvedValueOnce('{"selectedIds":[],"sufficient":false,"bridgeTerms":[]}')
    const generate = vi.fn()
    await expect(runRagPipeline(
      [{ ...paper, paperLabel: 'Paper' }], '激光', [], llm, generate, 'system', { retrievalMode: 'sag2' },
    )).rejects.toThrow(/未找到可引用的论文证据.*所选论文/)
    expect(llm).toHaveBeenCalledTimes(2)
    expect(generate).not.toHaveBeenCalled()
  })

  it('stops when query expansion finds no candidates in the selected PDF', async () => {
    const llm = vi.fn().mockResolvedValue('["volcano","lava","火山"]')
    const generate = vi.fn()
    await expect(runRagPipeline(
      [{ ...paper, documentId: 'paper' }], 'volcano', [], llm, generate, 'system', { retrievalMode: 'sag2' },
    )).rejects.toThrow('未找到可引用的论文证据')
    expect(llm).toHaveBeenCalledOnce()
    expect(generate).not.toHaveBeenCalled()
  })

  it.each(['chat', 'jev'])('blocks %s generation when selected passages yield no citable sentences', async mode => {
    const short = { pages: ['AI'], layoutLines: [], outline: [] }
    const llm = vi.fn().mockResolvedValueOnce('["AI","intelligence","智能"]')
      .mockResolvedValueOnce('{"selectedIds":["p0-0"],"sufficient":true,"bridgeTerms":[]}')
    const generate = vi.fn()
    await expect(runRagPipeline(
      [{ documentId: 'short', paperLabel: 'Paper', tree: singleLeafTree, pages: short.pages, sag2: buildSag2Index('short', short) }],
      'AI', [], llm, generate, 'system', { retrievalMode: 'sag2' }, mode === 'jev' ? { systemOne: jevDecision() } : {},
    )).rejects.toThrow('未找到可引用的论文证据')
    expect(generate).not.toHaveBeenCalled()
  })

  it('allows ordinary chat and selected text without retrieving paper evidence', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockResolvedValue('Answer')
    const systemOne = jevDecision()
    const opts = { retrievalMode: 'sag2' as const }
    await expect(runRagPipeline([], 'hi', [], llm, generate, 'system', opts, { systemOne }))
      .resolves.toMatchObject({ answer: 'Answer', context: '' })
    await expect(runRagPipeline(
      [paper], 'why?', [], llm, generate, 'system', { ...opts, externalContext: 'Selected text' }, { systemOne },
    )).resolves.toMatchObject({ answer: 'Answer', context: 'Selected text' })
    expect(generate).toHaveBeenCalledTimes(2)
    expect(llm).not.toHaveBeenCalled()
    expect(systemOne.selectRelevant).not.toHaveBeenCalled()
  })

  it('prompts with numbered evidence and returns only validated sentence links', async () => {
    const llm = vi.fn().mockResolvedValue('["laser","cavity","激光"]')
    const decision = vi.fn(async () => ({ selectedIds: [sag2.passages[1].id], sufficient: true, bridgeTerms: [] }))
    const generate = vi.fn(async () => 'Answer [S1, S9]. [invented](paper-source:other:999)')
    const result = await runRagPipeline(
      [{ ...paper, documentId: 'paper', paperLabel: 'Laser study' }],
      '激光', [], llm, generate, 'system', { retrievalMode: 'sag2' }, { sag2Decision: decision },
    )
    expect(result.context).toBe('[Paper: Laser study]\n第 2 页\n[S1] Laser cavity evidence')
    expect(generate).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ role: 'system', content: expect.stringContaining('只能引用参考内容中实际出现的编号') }),
    ]))
    expect(result.answer.trim()).toBe(`Answer [p2](${evidenceHref('paper', 1, undefined, doc.pages[1])}).`)
    await expect(retrieveRagContext(
      [{ ...paper, documentId: 'paper' }], '激光', [], llm,
      { retrievalMode: 'sag2', maxContextChars: doc.pages[1].length }, { sag2Decision: decision },
    )).rejects.toThrow('超出上下文预算')
  })

  it('explicitly rejects a missing SAG2 index', async () => {
    const llm = vi.fn()
    await expect(retrieveRagContext([{ tree: singleLeafTree, pages }], 'query', [], llm, { retrievalMode: 'sag2' }))
      .rejects.toThrow(/SAG2.*索引/)
    expect(llm).not.toHaveBeenCalled()
  })
})

describe('buildAnswerMessages', () => {
  it('explains diagrams from their caption and discussion without imposing a minimal answer', () => {
    const [system] = buildAnswerMessages('[S1] Figure 4 Overview', '图4如何理解？', [], '', { sentenceCitations: true })
    expect(system.content).not.toContain('smallest complete answer')
    expect(system.content).toContain('图注')
    expect(system.content).toContain('正文')
  })

  it('pins the exact math-format instruction bytes', () => {
    expect(MATH_FORMAT_INSTRUCTION).toBe(EXPECTED_MATH_FORMAT_INSTRUCTION)
  })

  it('pins the exact messages for an empty context', () => {
    expect(buildAnswerMessages('', '问题', [], '你是助手')).toEqual([
      {
        role: 'system',
        content: `你是助手\n\n${EXPECTED_MATH_FORMAT_INSTRUCTION}`,
      },
      { role: 'user', content: '问题' },
    ])
  })

  it('pins the exact messages for non-empty context and a language-augmented prompt', () => {
    const systemPrompt = '你是助手\n\n请用英文作答。'
    const context = '第一段\n第二段'

    expect(buildAnswerMessages(context, 'What is it?', [], systemPrompt)).toEqual([
      {
        role: 'system',
        content: `${systemPrompt}\n\n${EXPECTED_MATH_FORMAT_INSTRUCTION}\n\n参考内容：\n${context}\n\n${GROUNDING_INSTRUCTION}`,
      },
      { role: 'user', content: 'What is it?' },
    ])
  })

  it('keeps only the most recent generation history turns', () => {
    const history: ChatTurn[] = Array.from({ length: 21 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `turn-${index}`,
    }))

    expect(buildAnswerMessages('', 'current question', history, 'system')).toEqual([
      {
        role: 'system',
        content: `system\n\n${EXPECTED_MATH_FORMAT_INSTRUCTION}`,
      },
      ...history.slice(-19),
      { role: 'user', content: 'current question' },
    ])
  })

  it('passes the exported builder output unchanged to the generation model', async () => {
    const retrieval = {
      retrievals: [],
      retrievalQuery: 'query',
      rewritten: false,
      context: 'retrieved context',
      contextTruncated: false,
      sources: [],
      llmCalls: 0,
      treeRouted: false,
      queryRewriteLatencyMs: 0,
      retrievalLatencyMs: 0,
      pipelineStartedAt: 100,
    }
    const generate = vi.fn().mockResolvedValue('answer')

    await generateRagAnswer(retrieval, 'query', [{ role: 'user', content: 'earlier' }], generate, 'system')

    expect(generate).toHaveBeenCalledWith(
      buildAnswerMessages(retrieval.context, 'query', [{ role: 'user', content: 'earlier' }], 'system'),
    )
  })
})

describe('runRagPipeline', () => {
  it('caps the generation context at maxContextChars', async () => {
    const root: IndexNode = {
      title: 'Paper', nodeId: 'root', startPage: 0, endPage: 1, summary: '',
      nodes: [
        { title: 'A', nodeId: '0', startPage: 0, endPage: 0, summary: '', nodes: [] },
        { title: 'B', nodeId: '1', startPage: 1, endPage: 1, summary: '', nodes: [] },
      ],
    }
    const generate = vi.fn().mockResolvedValue('answer')
    const result = await runRagPipeline(
      [{ tree: root, pages: ['a'.repeat(40), 'b'.repeat(40)] }], 'q', [],
      vi.fn().mockResolvedValue('[{"id":0,"score":9},{"id":1,"score":8}]'), generate, 'system',
      { maxContextChars: 30 },
    )
    expect(result.context).toHaveLength(30)
    expect(result.contextTruncated).toBe(true)
    expect(generate.mock.calls[0][0][0].content).toContain('a'.repeat(30))
  })

  it('rejects a non-positive context limit', async () => {
    await expect(runRagPipeline([], 'q', [], vi.fn(), vi.fn(), 'system', { maxContextChars: 0 })).rejects.toThrow(/maxContextChars/)
  })
  it('无历史 + 单叶索引时只发生成这一次调用', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockResolvedValue('answer')

    const result = await runRagPipeline(
      [{ tree: singleLeafTree, pages }], '什么是注意力机制', [], llm, generate, 'sys',
    )

    expect(result.llmCalls).toBe(1)
    expect(llm).not.toHaveBeenCalled()
    expect(result.rewritten).toBe(false)
    expect(result.retrievalQuery).toBe('什么是注意力机制')
    expect(result.answer).toBe('answer')
    expect(result.sources).toEqual(['Pages 1–2: Sonly'])
  })

  it('历史达 2 轮 + 多叶索引时为改写/打分/生成三次调用', async () => {
    const llm = vi.fn()
      .mockResolvedValueOnce('自注意力机制的定义')          // rewriteQuery
      .mockResolvedValueOnce('[{"id":0,"score":9},{"id":1,"score":2}]') // scoreAndSelect
    const generate = vi.fn().mockResolvedValue('answer')

    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }],
      '它的定义是什么',
      [{ role: 'user', content: '讲讲 transformer' }, { role: 'assistant', content: '好的' }],
      llm, generate, 'sys',
    )

    expect(result.llmCalls).toBe(3)
    expect(result.retrievalQuery).toBe('自注意力机制的定义')
    expect(result.rewritten).toBe(true)
    // score=2 未达 minScore 默认值 4，只选中首节点
    expect(result.retrievals[0].selected.map(n => n.nodeId)).toEqual(['0'])
  })

  it('enableRewrite=false 时跳过改写', async () => {
    const llm = vi.fn().mockResolvedValue('[{"id":0,"score":9}]')
    const generate = vi.fn().mockResolvedValue('answer')

    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }],
      '原始问题',
      [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
      llm, generate, 'sys', { enableRewrite: false },
    )

    expect(result.llmCalls).toBe(2)
    expect(result.retrievalQuery).toBe('原始问题')
  })

  it('externalContext 提供时跳过改写与检索', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockResolvedValue('answer')

    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }],
      '解释这段',
      [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
      llm, generate, 'sys', { externalContext: '用户划选的原文' },
    )

    expect(llm).not.toHaveBeenCalled()
    expect(result.llmCalls).toBe(1)
    expect(result.retrievals).toEqual([])
    expect(result.sources).toEqual([])
    expect(result.context).toBe('用户划选的原文')
    expect(generate.mock.calls[0][0][0].content).toContain('用户划选的原文')
  })

  it('system 提示词包含数学格式约束与参考内容，末条为当前提问', async () => {
    const llm = vi.fn().mockResolvedValue('[{"id":0,"score":9}]')
    const generate = vi.fn().mockResolvedValue('answer')

    await runRagPipeline(
      [{ tree: multiLeafTree, pages }], '问题', [{ role: 'user', content: '早先的话' }],
      llm, generate, '你是助手',
    )

    const messages = generate.mock.calls[0][0]
    expect(messages[0].role).toBe('system')
    expect(messages[0].content).toContain('你是助手')
    expect(messages[0].content).toContain(MATH_FORMAT_INSTRUCTION)
    expect(messages[0].content).toContain('参考内容：')
    expect(messages[1]).toEqual({ role: 'user', content: '早先的话' })
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: '问题' })
  })

  it('多篇论文的检索结果按入参顺序聚合，来源合并', async () => {
    const llm = vi.fn().mockResolvedValue('[{"id":0,"score":9},{"id":1,"score":8}]')
    const generate = vi.fn().mockResolvedValue('answer')

    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }, { tree: singleLeafTree, pages }],
      '问题', [], llm, generate, 'sys',
    )

    expect(result.retrievals).toHaveLength(2)
    // 第一篇发一次打分，第二篇单叶短路；加生成共 2 次
    expect(result.llmCalls).toBe(2)
    expect(result.sources).toHaveLength(3)
    expect(result.context).toContain('---')
  })

  it('未注入 materializer 时结果里不存在页序 / token 字段（保持旧结果形状）', async () => {
    const result = await runRagPipeline(
      [{ tree: singleLeafTree, pages }], 'q', [], vi.fn(), vi.fn().mockResolvedValue('answer'), 'sys',
    )

    // 不是“值为 undefined”，而是键根本不出现：下游按字段缺席区分旧/新结果形状
    expect('contextPageOrder' in result).toBe(false)
    expect('contextTokenCount' in result).toBe(false)
  })
})

describe('runRagPipeline timing', () => {
  /** 注入脚本化时钟：返回预设时间序列，用尽后保持末值，与 Math.max(0, …) 钳制兼容。 */
  function scriptedClock(ts: number[]): () => number {
    let i = 0
    return () => (i < ts.length ? ts[i++] : ts[ts.length - 1])
  }

  it('无历史 + 单叶检索：rewrite 为 0，retrieval/generation/总时长精确符合时钟差', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockResolvedValue('answer')

    // pipeline 起点 → 检索起点 → 检索完成 → 生成起点 → 生成完成 → 结束
    const now = scriptedClock([100, 100, 140, 140, 190, 190])
    const result = await runRagPipeline(
      [{ tree: singleLeafTree, pages }], 'q', [], llm, generate, 'sys', {},
      { now },
    )

    expect(result.timing.queryRewriteLatencyMs).toBe(0)
    expect(result.timing.retrievalLatencyMs).toBe(40)
    expect(result.timing.answerGenerationLatencyMs).toBe(50)
    expect(result.timing.queryEndToEndLatencyMs).toBe(90)
  })

  it('有历史触发 rewrite：rewrite 时长独立计入，retrieval 覆盖 rewrite + 评分 + 上下文', async () => {
    const llm = vi.fn()
      .mockResolvedValueOnce('自注意力机制的定义')          // rewriteQuery
      .mockResolvedValueOnce('[{"id":0,"score":9},{"id":1,"score":2}]') // scoreAndSelect
    const generate = vi.fn().mockResolvedValue('answer')

    // 起点 → 检索起点 → 改写起点 → 改写完成 → 检索完成 → 生成起点 → 生成完成 → 结束
    const now = scriptedClock([100, 100, 100, 130, 150, 150, 220, 220])
    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }],
      '它的定义是什么',
      [{ role: 'user', content: '讲讲 transformer' }, { role: 'assistant', content: '好的' }],
      llm, generate, 'sys', {}, { now },
    )

    expect(result.rewritten).toBe(true)
    expect(result.timing.queryRewriteLatencyMs).toBe(30)
    // 检索起点在改写之前：rewrite + 评分 + 上下文处理 = 150 - 100
    expect(result.timing.retrievalLatencyMs).toBe(50)
    expect(result.timing.answerGenerationLatencyMs).toBe(70)
    expect(result.timing.queryEndToEndLatencyMs).toBe(120)
  })

  it('externalContext：不调用评分，仍返回有限且非负的 retrieval 与总时长', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockResolvedValue('answer')

    // 起点 → 检索起点 → 检索完成（仅本地上下文准备）→ 生成起点 → 生成完成 → 结束
    const now = scriptedClock([100, 100, 105, 105, 155, 155])
    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }], '解释这段',
      [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
      llm, generate, 'sys', { externalContext: '用户划选的原文' }, { now },
    )

    expect(llm).not.toHaveBeenCalled()
    expect(result.timing.retrievalLatencyMs).toBe(5)
    expect(result.timing.answerGenerationLatencyMs).toBe(50)
    expect(result.timing.queryEndToEndLatencyMs).toBe(55)
    for (const v of Object.values(result.timing)) {
      expect(Number.isFinite(v)).toBe(true)
      expect(v).toBeGreaterThanOrEqual(0)
    }
  })

  it('生成失败：保留抛错行为，不返回伪 timing 结果', async () => {
    const llm = vi.fn()
    const generate = vi.fn().mockRejectedValue(new Error('upstream down'))

    await expect(
      runRagPipeline(
        [{ tree: singleLeafTree, pages }], 'q', [], llm, generate, 'sys', {},
        { now: scriptedClock([100, 100, 140]) },
      ),
    ).rejects.toThrow('upstream down')
  })
})

describe('RAG 阶段拆分', () => {
  // 受控 token 预算的 materializer：与 benchmark 注入的是同一依赖（§4.1 / §5）
  const materialize = (maxTokens: number) =>
    (groups: Parameters<typeof materializeContext>[0]) => materializeContext(groups, tokenizer, maxTokens)

  it('生成失败时已完成的检索结果保持不变', async () => {
    // 两叶均高分：两个候选组都进入 materializer，页序覆盖第 1–2 页
    const complete = vi.fn().mockResolvedValue('[{"id":0,"score":9},{"id":1,"score":8}]')
    const retrieval = await retrieveRagContext(
      [{ tree: multiLeafTree, pages }], 'question', [], complete, {}, { materialize: materialize(2) },
    )
    expect(retrieval.contextPageOrder).toEqual([0, 1])
    expect(retrieval.contextTokenCount).toBe(2)
    expect(retrieval.context).toBe('p1 p2')

    await expect(
      generateRagAnswer(retrieval, 'question', [], async () => { throw new Error('generation failed') }, 'system'),
    ).rejects.toThrow('generation failed')

    // 生成抛错不得清空或改写已经算好的检索结果（§6.3）
    expect(retrieval.contextPageOrder).toEqual([0, 1])
    expect(retrieval.contextTokenCount).toBe(2)
    expect(retrieval.context).toBe('p1 p2')
  })

  it('生成提示词逐字使用 materializer 产出的上下文', async () => {
    const llm = vi.fn().mockResolvedValue('[{"id":0,"score":9},{"id":1,"score":8}]')
    const generate = vi.fn().mockResolvedValue('answer')

    const result = await runRagPipeline(
      [{ tree: multiLeafTree, pages }], 'question', [], llm, generate, 'system', {},
      { materialize: materialize(1) },
    )

    expect(generate.mock.calls[0][0][0].content).toContain(`参考内容：\n${result.context}`)
    expect(result.contextPageOrder).toEqual([0])
    expect(result.contextTokenCount).toBe(1)
  })

  it('externalContext 优先于 materializer：直接用外部文本且不产出页序 / token', async () => {
    const llm = vi.fn()
    const materializeSpy = vi.fn(materialize(1))

    const retrieval = await retrieveRagContext(
      [{ tree: multiLeafTree, pages }], '解释这段', [], llm,
      { externalContext: '用户划选的原文' }, { materialize: materializeSpy },
    )

    expect(llm).not.toHaveBeenCalled()
    // 外部上下文跳过检索，没有候选组可物化：materializer 根本不会被调用
    expect(materializeSpy).not.toHaveBeenCalled()
    expect(retrieval.context).toBe('用户划选的原文')
    expect(retrieval.contextPageOrder).toBeUndefined()
    expect(retrieval.contextTokenCount).toBeUndefined()
    // 未物化即回落字符语义：文本未超 maxContextChars，故为 false
    expect(retrieval.contextTruncated).toBe(false)
  })

  it('生成阶段不修改传入的检索结果（深冻结后成功与失败路径都安全）', async () => {
    /** 深冻结：一旦生成阶段试图写入任何嵌套字段，会立刻抛 TypeError 而非静默改坏检索结果。 */
    function deepFreeze<T>(value: T): T {
      if (value !== null && typeof value === 'object') {
        for (const key of Object.keys(value)) {
          deepFreeze((value as Record<string, unknown>)[key])
        }
        Object.freeze(value)
      }
      return value
    }

    // 用本测试私有的树，避免冻结共享 fixture 的叶节点
    const tree: IndexNode = {
      title: 'Paper', nodeId: 'root', startPage: 0, endPage: 3, summary: '',
      nodes: [leaf('l0', 0, 1), leaf('l1', 2, 3)],
    }
    const complete = vi.fn().mockResolvedValue('[{"id":0,"score":9},{"id":1,"score":8}]')
    const retrieval = await retrieveRagContext(
      [{ tree, pages }], 'question', [], complete, {}, { materialize: materialize(2) },
    )
    const before = JSON.stringify(retrieval)
    deepFreeze(retrieval)

    // 成功路径：冻结输入不得触发写入异常
    await expect(
      generateRagAnswer(retrieval, 'question', [], async () => 'answer', 'system'),
    ).resolves.toMatchObject({ answer: 'answer' })

    // 失败路径：抛出的必须是 generate 自身的错误，而不是冻结对象的写入错误
    await expect(
      generateRagAnswer(retrieval, 'question', [], async () => { throw new Error('generation failed') }, 'system'),
    ).rejects.toThrow('generation failed')

    expect(JSON.stringify(retrieval)).toBe(before)
  })
})

describe('retrieveRagContext 的段落路径', () => {
  const counter = createEstimatingTokenCounter()
  const passagePages = ['Abstract\nWe study retrieval on Europarl.', 'Methods\nWe use BM25 and dense encoders.']
  const passages = buildPassages(passagePages, counter, { minTokens: 1 })
  const cards = buildTitleCards(passages)
  const passageIndex: PassageIndex = {
    version: PASSAGE_INDEX_VERSION,
    stage: 1,
    passages,
    tree: cardsToIndexNodes(cards, passages),
    passageConfigHash: passageConfigHash({ schemaVersion: 2, segmentation: { minTokens: 1, maxTokens: 350 } }),
    separatorTokens: 2,
  }

  function densePaper(overrides: Partial<PassageIndex> = {}) {
    const index: PassageIndex = {
      ...passageIndex,
      stage: 3,
      cards,
      embedderId: 'request-embedder',
      vectorDim: 2,
      passageVectors: passages.map(() => new Float32Array([1, 0])),
      cardVectors: cards.map(() => new Float32Array([1, 0])),
      ...overrides,
    }
    return { tree: index.tree, pages: passagePages, passageIndex: index }
  }

  it('多篇论文共享一次改写后查询向量，下一次请求重新嵌入', async () => {
    const embedder: Embedder = {
      id: 'request-embedder',
      embedQuery: vi.fn(async () => new Float32Array([1, 0])),
      embedPassages: vi.fn(async () => []),
    }
    const llm = vi.fn(async () => 'rewritten query')
    const papers = [densePaper(), densePaper()]
    const history: ChatTurn[] = [{ role: 'user', content: 'question' }, { role: 'assistant', content: 'answer' }]
    const result = await retrieveRagContext(papers, 'and datasets?', history, llm, {}, { passage: { embedder } })
    expect(result.retrievalQuery).toBe('rewritten query')
    expect(result.retrievals.map(item => item.hybrid?.retrievalMode)).toEqual(['full', 'full'])
    expect(embedder.embedQuery).toHaveBeenCalledExactlyOnceWith('rewritten query')

    await retrieveRagContext(papers, 'rewritten query', [], llm, {}, { passage: { embedder } })
    expect(embedder.embedQuery).toHaveBeenCalledTimes(2)
  })

  it.each(['rejection', 'synchronous throw'])('请求内共享 %s，下一次请求重试恢复', async failure => {
    let attempts = 0
    const embedder: Embedder = {
      id: 'request-embedder',
      embedQuery: vi.fn(() => {
        attempts++
        if (attempts === 1) {
          if (failure === 'synchronous throw') throw new Error('offline')
          return Promise.reject(new Error('offline'))
        }
        return Promise.resolve(new Float32Array([1, 0]))
      }),
      embedPassages: vi.fn(async () => []),
    }
    const papers = [densePaper(), densePaper()]
    const failed = await retrieveRagContext(papers, 'query', [], vi.fn(), {}, { passage: { embedder } })
    expect(failed.retrievals.map(item => item.hybrid?.retrievalMode)).toEqual(['bm25+card-lexical', 'bm25+card-lexical'])
    expect(attempts).toBe(1)
    const recovered = await retrieveRagContext(papers, 'query', [], vi.fn(), {}, { passage: { embedder } })
    expect(recovered.retrievals.map(item => item.hybrid?.retrievalMode)).toEqual(['full', 'full'])
    expect(attempts).toBe(2)
  })

  it('无可用段落向量、缺维度、来源不匹配及 externalContext 均不会提前嵌入', async () => {
    const embedder: Embedder = {
      id: 'request-embedder',
      embedQuery: vi.fn(async () => new Float32Array([1, 0])),
      embedPassages: vi.fn(async () => []),
    }
    const unusable = [
      densePaper({ passageVectors: undefined }),
      densePaper({ passageVectors: [] }),
      densePaper({ vectorDim: undefined }),
      densePaper({ embedderId: 'other-embedder' }),
    ]
    const result = await retrieveRagContext(unusable, 'query', [], vi.fn(), {}, { passage: { embedder } })
    expect(result.retrievals.every(item => item.hybrid?.retrievalMode === 'bm25+card-lexical')).toBe(true)
    expect(embedder.embedQuery).not.toHaveBeenCalled()
    await retrieveRagContext([densePaper()], 'query', [], vi.fn(), { externalContext: 'selected text' }, { passage: { embedder } })
    expect(embedder.embedQuery).not.toHaveBeenCalled()

    const mixed = await retrieveRagContext([...unusable, densePaper(), densePaper()], 'query', [], vi.fn(), {}, { passage: { embedder } })
    expect(mixed.retrievals.slice(-2).map(item => item.hybrid?.retrievalMode)).toEqual(['full', 'full'])
    expect(embedder.embedQuery).toHaveBeenCalledTimes(1)
  })

  it('请求包装保留原 embedder 的 id、其他方法及原始 this', async () => {
    class StatefulEmbedder implements Embedder {
      #modelId = 'request-embedder'
      get id() { return this.#modelId }
      embedQuery = vi.fn(async function (this: StatefulEmbedder, text: string) {
        expect(this.id).toBe('request-embedder')
        expect(text).toBe('query')
        return new Float32Array([1, 0])
      })
      async embedPassages(texts: string[]) {
        expect(this.id).toBe('request-embedder')
        return texts.map(() => new Float32Array([1, 0]))
      }
      modelId() { return this.#modelId }
    }
    const embedder = Object.freeze(new StatefulEmbedder())
    const module = await import('../utils/passageRetrieval')
    const original = module.retrievePassageContext
    const forwarded: Embedder[] = []
    const spy = vi.spyOn(module, 'retrievePassageContext').mockImplementation(async (index, query, opts) => {
      const wrapped = opts!.embedder!
      forwarded.push(wrapped)
      expect(wrapped.id).toBe(embedder.id)
      expect(await wrapped.embedPassages(['text'])).toEqual([new Float32Array([1, 0])])
      expect((wrapped as StatefulEmbedder).modelId()).toBe(embedder.id)
      return original(index, query, opts)
    })
    try {
      await retrieveRagContext([densePaper(), densePaper()], 'query', [], vi.fn(), {}, { passage: { embedder } })
      expect(forwarded[0]).toBe(forwarded[1])
      expect(embedder.embedQuery).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('有 passageIndex 时走段落检索且检索阶段零 LLM 调用', async () => {
    const llm = vi.fn(async () => 'should not be called')
    const retrieval = await retrieveRagContext(
      [{ tree: passageIndex.tree, pages: passagePages, passageIndex }],
      'Europarl datasets',
      [],
      llm,
      {},
      {},
    )
    expect(retrieval.llmCalls).toBe(0)
    // 计数器之外再钉一次真实入参：只凭它，漏计数的分支仍会绿
    expect(llm).not.toHaveBeenCalled()
    expect(retrieval.retrievals[0].hybrid?.retrievalMode).toBe('bm25')
    expect(retrieval.retrievals[0].context).toContain('Europarl')
  })

  it('没有 passageIndex 时仍走旧路径（scoreAndSelect）', async () => {
    const llm = vi.fn(async () => JSON.stringify({ scores: [{ nodeId: 'root', score: 9 }] }))
    const retrieval = await retrieveRagContext(
      [{ tree: cardsToIndexNodes(cards, passages), pages: passagePages }],
      'Europarl',
      [],
      llm,
      {},
      {},
    )
    expect(retrieval.llmCalls).toBeGreaterThan(0)
    expect(retrieval.retrievals[0].hybrid).toBeUndefined()
  })

  it('多轮历史仍触发查询改写（段落路径不例外）', async () => {
    // 改写提示词（queryRewrite.ts）是全英文的，判据取它真实包含的 `Latest question:`，
    // 与生成提示词（含「参考内容：」）区分；llm 的入参是字符串，不是消息数组
    const llm = vi.fn(async (prompt: string) =>
      prompt.includes('Latest question:') ? 'rewritten query' : 'answer')
    const retrieval = await retrieveRagContext(
      [{ tree: passageIndex.tree, pages: passagePages, passageIndex }],
      'and the datasets?',
      [
        { role: 'user', content: 'What is this paper about?' },
        { role: 'assistant', content: 'It studies retrieval.' },
        { role: 'user', content: 'Which datasets?' },
        { role: 'assistant', content: 'Europarl.' },
      ],
      llm,
      {},
      {},
    )
    expect(retrieval.retrievalQuery).not.toBe('and the datasets?')
    // 改写输出要真的流回检索链路，而不是靠 mock 的回落分支或空串通过
    expect(retrieval.retrievalQuery).toBe('rewritten query')
  })

  it('混合论文逐篇分派：有段落索引的走段落路径，没有的仍走旧路径', async () => {
    // 过渡态：一篇已重建（v2 段落索引）、一篇仍是旧平面索引，各自按手上的索引分派
    const llm = vi.fn(async () => '[{"id":0,"score":9},{"id":1,"score":2}]')
    const retrieval = await retrieveRagContext(
      [
        { tree: passageIndex.tree, pages: passagePages, passageIndex },
        { tree: cardsToIndexNodes(cards, passages), pages: passagePages },
      ],
      'Europarl datasets',
      [],
      llm,
      {},
      {},
    )
    expect(retrieval.retrievals).toHaveLength(2)
    expect(retrieval.retrievals[0].hybrid).toBeDefined()
    expect(retrieval.retrievals[1].hybrid).toBeUndefined()
    // 只有旧路径那篇发出打分请求：段落那篇检索阶段零 LLM 调用
    expect(retrieval.llmCalls).toBe(1)
    expect(retrieval.treeRouted).toBe(false)
  })

  it('只有注入 deps.passage.embedder 才走得到依赖向量的 full 模式', async () => {
    // 同一篇论文、同一份索引：段落向量与卡片向量都在，差别只在 deps.passage 有没有被转发下去。
    // 少了这条用例，把 `deps.passage.embedder` 从转发里漏掉也照样全绿（检索静默退回词法）
    const dim = 4
    const unit = (seed: number) => {
      const vector = new Float32Array(dim)
      vector[seed % dim] = 1
      return vector
    }
    const embedder = {
      id: 'test-embedder',
      embedQuery: vi.fn(async () => unit(0)),
      embedPassages: vi.fn(async (texts: string[]) => texts.map((_, index) => unit(index))),
    }
    const denseIndex: PassageIndex = {
      ...passageIndex,
      stage: 3,
      embedderId: embedder.id,
      vectorDim: dim,
      passageVectors: passages.map((_, index) => unit(index)),
      cards,
      cardVectors: cards.map((_, index) => unit(index)),
    }
    const paper = { tree: denseIndex.tree, pages: passagePages, passageIndex: denseIndex }
    const llm = vi.fn(async () => 'should not be called')

    const dense = await retrieveRagContext(
      [paper], 'Europarl datasets', [], llm, {}, { passage: { embedder } },
    )
    expect(dense.retrievals[0].hybrid?.retrievalMode).toBe('full')
    // 模式名之外再钉一次入参：模型真的被调用过，而不是模式名碰巧对上
    expect(embedder.embedQuery).toHaveBeenCalledTimes(1)

    // 正对照：同一篇论文不注入 deps 时一路向量都不读。卡片在索引里，所以词法模式是
    // 「BM25 + 卡片文本 BM25」（方案 §4 的降级表），而不是裸 bm25
    const lexical = await retrieveRagContext([paper], 'Europarl datasets', [], llm, {}, {})
    expect(lexical.retrievals[0].hybrid?.retrievalMode).toBe('bm25+card-lexical')
    expect(embedder.embedQuery).toHaveBeenCalledTimes(1)
  })

  it.each([0, 0.25])('forwards explicit headingWeight %s to passage retrieval', async headingWeight => {
    const module = await import('../utils/passageRetrieval')
    const original = module.retrievePassageContext
    const forwarded: Array<number | undefined> = []
    const spy = vi.spyOn(module, 'retrievePassageContext').mockImplementation(async (index, query, opts) => {
      forwarded.push(opts?.headingWeight)
      return original(index, query, opts)
    })
    try {
      const llm = vi.fn()
      await retrieveRagContext([densePaper()], 'Europarl', [], llm, {}, { passage: { headingWeight } })
      expect(forwarded).toEqual([headingWeight])
      expect(llm).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('转发 sectionWeight：卡片先验的权重真的改变融合选段（R42）', async () => {
    // 手工索引：4 段各 40 token、预算 45 → 只有融合第一名放得下，选段结果就是融合名次的直接读数。
    // 两路名次故意错开：BM25（查询 'alpha'）为 P02 > P01 > P03 > P04（只有 P02 命中该词），
    // 卡片词法先验为 P01 > P03 > P04 > P02（卡片标题里 alpha 分别出现 3 / 1 / 1 / 0 次）。
    // 于是 sectionWeight=0 时卡片路不计权（等于关掉卡片先验）→ BM25 第一名 P02 胜出；
    // sectionWeight=1 时 P01 的卡片第 1 名压过 P02 的卡片第 4 名，把 BM25 第 2 名抬成融合第一。
    // 两次检索的入参只差 sectionWeight，结果不同只可能来自这条转发（未转发时两次都吃默认 0.5）。
    const makePassage = (order: number, text: string, subsection: string): Passage => {
      const id = `P${String(order + 1).padStart(2, '0')}`
      return {
        id,
        order,
        pieces: [{ page: order, text }],
        text,
        searchText: text,
        // 预算只放得下一段：40 ≤ 45，任意两段 40 + 2 + 40 > 45
        tokenCount: 40,
        prevId: order > 0 ? `P${String(order).padStart(2, '0')}` : null,
        nextId: order < 3 ? `P${String(order + 2).padStart(2, '0')}` : null,
        subsection,
      }
    }
    const fusionPassages = [
      makePassage(0, 'Overview of the ranking protocol.', 'Overview'),
      makePassage(1, 'We evaluate on the alpha dataset.', 'Evaluation'),
      makePassage(2, 'Notes on the evaluation metrics.', 'Metrics'),
      makePassage(3, 'Ablation details and caveats.', 'Ablation'),
    ]
    const fusionCards: StructureCard[] = [
      { id: 'S1', range: ['P01', 'P01'], title: 'Alpha alpha alpha retrieval', summary: '', keyTerms: [] },
      { id: 'S2', range: ['P03', 'P03'], title: 'Alpha notes', summary: '', keyTerms: [] },
      { id: 'S3', range: ['P04', 'P04'], title: 'Alpha caveats', summary: '', keyTerms: [] },
      { id: 'S4', range: ['P02', 'P02'], title: 'Beta baseline', summary: '', keyTerms: [] },
    ]
    const fusionIndex: PassageIndex = {
      version: PASSAGE_INDEX_VERSION,
      stage: 3,
      passages: fusionPassages,
      cards: fusionCards,
      tree: cardsToIndexNodes(fusionCards, fusionPassages),
      passageConfigHash: passageConfigHash({ schemaVersion: 2, segmentation: { minTokens: 1, maxTokens: 350 } }),
      separatorTokens: 2,
    }
    const paper = {
      tree: fusionIndex.tree,
      pages: fusionPassages.map(passage => passage.text),
      passageIndex: fusionIndex,
    }
    const llm = vi.fn(async () => 'should not be called')

    const cardPriorOff = await retrieveRagContext(
      [paper], 'alpha', [], llm, {}, { passage: { maxTokens: 45, sectionWeight: 0 } },
    )
    const cardPriorOn = await retrieveRagContext(
      [paper], 'alpha', [], llm, {}, { passage: { maxTokens: 45, sectionWeight: 1 } },
    )

    // 卡片路真的在（否则 sectionWeight 只是一个被忽略的数字），且两次真的走了同一条融合路径
    expect(cardPriorOff.retrievals[0].hybrid?.retrievalMode).toBe('bm25+card-lexical')
    expect(cardPriorOn.retrievals[0].hybrid?.retrievalMode).toBe('bm25+card-lexical')
    expect(cardPriorOff.retrievals[0].hybrid?.selectedPassageIds).toEqual(['P02'])
    expect(cardPriorOn.retrievals[0].hybrid?.selectedPassageIds).toEqual(['P01'])
    expect(llm).not.toHaveBeenCalled()
  })

  it('转发 neighbourFactor：邻段扩展的系数真的改变融合选段（R42 补充）', async () => {
    // 手工索引：4 段各 40 token、分隔符 2、预算 90 → 恰好放得下两段（80 ≤ 90；
    // 任意三段 120，或先隔一段放两段再补第三段 82 + 40 也超预算）。
    // 名字：查询 'alpha' 的 BM25 名次 P01 > P03 > P02 > P04（P01 命中两次、P03 一次，
    // 另外两段无命中），卡片词法名次同样是 P01 > P03 > P02 > P04；
    // 于是融合名次为 P01 > P03 > P02 > P04，且只有 P01/P02 同属 'Overview' 小节。
    // 填充先取第 1 名 P01，再把同小节邻居 P02 以「P01 分 × neighbourFactor」入队：
    // neighbourFactor=1 时入队分等于第 1 名，压过第 2 名的 P03 → 第二段选 P02；
    // neighbourFactor=0 时入队分 0 无法替换 P02 自己的候选分（offer 只在更高分时覆盖）
    // → 第二段回到 P03。两次检索的入参只差 neighbourFactor（其余旋钮显式冻结，
    // 不依赖默认值），结果不同只可能来自这条转发。
    const makePassage = (order: number, text: string, subsection: string): Passage => ({
      id: `P${String(order + 1).padStart(2, '0')}`,
      order,
      pieces: [{ page: order, text }],
      text,
      searchText: text,
      // 预算恰好放得下两段：40 + 40 ≤ 90，40 + 2 + 40 = 82 ≤ 90，三段放不下
      tokenCount: 40,
      prevId: order > 0 ? `P${String(order).padStart(2, '0')}` : null,
      nextId: order < 3 ? `P${String(order + 2).padStart(2, '0')}` : null,
      subsection,
    })
    const neighbourPassages = [
      makePassage(0, 'alpha alpha ranking protocol overview', 'Overview'),
      makePassage(1, 'notes on the baseline protocol', 'Overview'),
      makePassage(2, 'we evaluate the alpha dataset', 'Evaluation'),
      makePassage(3, 'ablation details and caveats', 'Metrics'),
    ]
    const neighbourCards: StructureCard[] = [
      { id: 'S1', range: ['P01', 'P01'], title: 'Alpha overview', summary: '', keyTerms: [] },
      { id: 'S2', range: ['P03', 'P03'], title: 'Alpha evaluation', summary: '', keyTerms: [] },
      { id: 'S3', range: ['P02', 'P02'], title: 'Beta baseline', summary: '', keyTerms: [] },
      { id: 'S4', range: ['P04', 'P04'], title: 'Caveats notes', summary: '', keyTerms: [] },
    ]
    const neighbourIndex: PassageIndex = {
      version: PASSAGE_INDEX_VERSION,
      stage: 3,
      passages: neighbourPassages,
      cards: neighbourCards,
      tree: cardsToIndexNodes(neighbourCards, neighbourPassages),
      passageConfigHash: passageConfigHash({ schemaVersion: 2, segmentation: { minTokens: 1, maxTokens: 350 } }),
      separatorTokens: 2,
    }
    const paper = {
      tree: neighbourIndex.tree,
      pages: neighbourPassages.map(passage => passage.text),
      passageIndex: neighbourIndex,
    }
    const llm = vi.fn(async () => 'should not be called')
    const frozenKnobs = { maxTokens: 90, rrfK: 60, sectionWeight: 0.5 }

    const noNeighbour = await retrieveRagContext(
      [paper], 'alpha', [], llm, {}, { passage: { ...frozenKnobs, neighbourFactor: 0 } },
    )
    const withNeighbour = await retrieveRagContext(
      [paper], 'alpha', [], llm, {}, { passage: { ...frozenKnobs, neighbourFactor: 1 } },
    )

    // 卡片路真的在（否则两次都退化成裸 bm25，断言的是另一条路径）
    expect(noNeighbour.retrievals[0].hybrid?.retrievalMode).toBe('bm25+card-lexical')
    expect(withNeighbour.retrievals[0].hybrid?.retrievalMode).toBe('bm25+card-lexical')
    expect(noNeighbour.retrievals[0].hybrid?.selectedPassageIds).toEqual(['P01', 'P03'])
    expect(withNeighbour.retrievals[0].hybrid?.selectedPassageIds).toEqual(['P01', 'P02'])
    // `neighbourSelectedIds` 直接读填充阶段的 `offered` 记账：只有邻段路真的把这一段
    // 抬进选中集时才非空——系数只是被读掉、却没改变任何选择时，这里会同时露出来
    expect(noNeighbour.retrievals[0].hybrid?.neighbourSelectedIds).toEqual([])
    expect(withNeighbour.retrievals[0].hybrid?.neighbourSelectedIds).toEqual(['P02'])
    expect(llm).not.toHaveBeenCalled()
  })
})
