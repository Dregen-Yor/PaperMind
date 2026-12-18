import { retrieveEk5, type Ek5Index } from './ek5/index'
import type { Sag2Index } from './sag2'
import { buildSentenceCitationPool, renderAnswer, type SentenceCitation } from './sag2/citations'
import type { HierarchicalDecision } from './sag2/decision'
import {
  evidenceToContextPiece, packEvidenceAcrossPapers, type EvidenceCandidate,
} from './sag2/packing'
import { buildQueryPlan, hasCrossScriptGap, type QueryPlan } from './sag2/queryPlan'
import { expandSag2Query, retrieveSag2, type Sag2DecisionFn, type Sag2Diagnostics } from './sag2/retrieve'
import type { SystemOneDecision } from './sag2/systemOneDecision'
import { collectLeafNodes, scoreAndSelect, type IndexNode, type RetrievalResult, type ScoreOptions } from './pageIndex'
import { rewriteQuery, type ChatTurn } from './queryRewrite'
import {
  routeWithSemanticTree,
  type SemanticRouteDiagnostics,
} from './semanticRoute'
import { retrievePassageContext, type HybridPassageDiagnostics } from './passageRetrieval'
import { CONTEXT_GROUP_SEPARATOR, type ContextGroup, type MaterializedContext } from './contextTrace'
import type { EvidenceBlock } from './evidenceBlock'
import type { Embedder } from './embedder'
import type { PassageIndex } from './passageIndex'
import type { SemanticTree } from './semanticTree'
import type { ChatLLMFn, LLMFn } from './llm'
import { buildAnswerMessages } from './answerMessages'

// Node 评测与测试保留兼容路径。桌面构建静态裁掉不使用的检索实现。
declare const __PAPERMIND_DESKTOP__: boolean
const desktop = typeof __PAPERMIND_DESKTOP__ !== 'undefined' && __PAPERMIND_DESKTOP__

export { buildAnswerMessages, MATH_FORMAT_INSTRUCTION } from './answerMessages'

/** 触发查询改写所需的最少历史轮数。 */
const REWRITE_MIN_HISTORY = 2
/** 改写时参考的最近历史轮数。 */
const REWRITE_HISTORY_WINDOW = 3

/** 一次检索请求内惰性复用查询向量（包括失败）；下一次请求重新尝试。 */
function requestScopedEmbedder(embedder: Embedder): Embedder {
  const queries = new Map<string, Promise<Float32Array>>()
  const embedQuery = (text: string): Promise<Float32Array> => {
    let vector = queries.get(text)
    if (!vector) {
      try {
        vector = embedder.embedQuery(text)
      } catch (error) {
        vector = Promise.reject(error)
      }
      queries.set(text, vector)
    }
    return vector
  }
  // 以空对象为代理目标，可包装冻结的模型实例；getter 和其他方法仍使用原模型作 this。
  return new Proxy({} as Embedder, {
    get(_target, property) {
      if (property === 'embedQuery') return embedQuery
      const value: unknown = Reflect.get(embedder, property, embedder)
      return typeof value === 'function' ? value.bind(embedder) : value
    },
  })
}

/**
 * 已构建好的轻量语义树索引（§4：语义树与原文证据块分离保存）。
 * 树缺失或未就绪时该字段为 undefined，检索退回平面路径。
 */
export interface SemanticPaperIndex {
  tree: SemanticTree
  blocks: EvidenceBlock[]
}

/**
 * 单篇论文的检索结果。走语义树路由时额外带 `semantic` 诊断，
 * 走段落混合检索时额外带 `hybrid` 诊断；评测据此统计
 * `treeUsed` / `treeDegraded` / `selectedNodeCount`（§11.4）与段落检索模式。
 */
export type PipelineRetrieval = RetrievalResult & {
  sag2?: Sag2Diagnostics
  semantic?: SemanticRouteDiagnostics
  /** 走段落混合检索时的诊断（retrievalMode / 选中段落） */
  hybrid?: HybridPassageDiagnostics
}

/** 已建好索引的单篇论文。 */
export interface IndexedPaper {
  documentId?: string
  ek5?: Ek5Index
  sag2?: Sag2Index
  paperLabel?: string
  tree: IndexNode
  pages: string[]
  /**
   * 轻量语义树索引。提供时检索走单轮树路由（§9），否则走平面 scoreAndSelect。
   * 两者消耗同样数量的串行 LLM 调用。
   */
  semantic?: SemanticPaperIndex
  /**
   * 段落级混合索引。提供时检索走段落混合路径（回答前零 LLM 调用），
   * 否则回落语义树路由或平面 scoreAndSelect。
   */
  passageIndex?: PassageIndex
}

export interface RagOptions extends ScoreOptions {
  /** Product path: reject legacy retrieval instead of silently switching methods. */
  retrievalMode?: 'ek5' | 'sag2'
  /** 是否启用查询改写，默认 true（仍需历史轮数达标才实际触发） */
  enableRewrite?: boolean
  /**
   * 外部直接提供的参考内容（如用户划选文本）。
   * 提供时跳过改写与检索，直接用它作为上下文生成回答。
   */
  externalContext?: string
  /** Hard cap for the combined retrieval context sent to the generation model. */
  maxContextChars?: number
}

/**
 * 单次 RAG 问答的时延分阶段口径（毫秒）。阶段边界统一由 pipeline 定义，
 * 避免产品与 benchmark 各自计时造成口径漂移。
 */
export interface PipelineTiming {
  queryRewriteLatencyMs: number
  retrievalLatencyMs: number
  answerGenerationLatencyMs: number
  queryEndToEndLatencyMs: number
}

/**
 * 注入式依赖：`now` 供单测注入单调时钟（返回预设序列而非真实 sleep）；生产默认 Date.now。
 * `materialize` 供 benchmark 注入受控 token 预算（§5）；生产不注入时上下文沿用字符预算。
 * `passage` 是段落混合检索的注入项（查询向量模型、token 计数器、预算与融合旋钮），
 * 只对带 `passageIndex` 的论文生效；全部缺席时段落路径按词法模式工作、不碰模型。
 */
export interface RagPipelineDeps {
  sag2Decision?: Sag2DecisionFn
  systemOne?: SystemOneDecision
  hierarchicalDecision?: HierarchicalDecision
  now?: () => number
  materialize?: (groups: ContextGroup[]) => MaterializedContext
  /**
   * 段落混合检索的注入：查询向量模型与 token 计数器（bench 注入冻结分词器）。
   *
   * `rrfK` / `sectionWeight` / `neighbourFactor` / `skipLimit` 是方案 §4 的融合旋钮，
   * 只对带 `passageIndex` 的论文生效；缺席时各自沿用 `DEFAULT_HYBRID_OPTIONS`
   * （生产路径一个都不传，行为与接入旋钮前逐字一致）。评测的消融矩阵按配置注入它们，
   * 因此这里的转发是「配置里的旋钮真的到达检索」的唯一通路。
   */
  passage?: {
    embedder?: Embedder
    countTokens?: (text: string) => number
    maxTokens?: number
    rrfK?: number
    sectionWeight?: number
    /** 可选实验性标题导航先验；缺席时关闭 */
    headingWeight?: number
    neighbourFactor?: number
    skipLimit?: number
  }
}

/**
 * 检索阶段的产物：改写到上下文构造为止的全部结果与计时。
 * 生成失败时该对象依然完整，runner 可据此先落盘检索指标再进入生成（§6.2 / §6.3）。
 */
export interface RagRetrievalStage {
  /** 每篇论文一份检索结果，顺序与入参 papers 一致 */
  retrievals: PipelineRetrieval[]
  /** 实际用于检索的查询（未改写时等于原始 query） */
  retrievalQuery: string
  /** 是否发生了查询改写 */
  rewritten: boolean
  /** 合并后的参考内容；无可用索引时为空串 */
  context: string
  sentenceCitations?: ReadonlyMap<string, SentenceCitation>
  /** 最终上下文的来源页首次出现顺序；仅在注入 `materialize` 时产出（§3.1） */
  contextPageOrder?: number[]
  /** 最终上下文的实际 token 数；仅在注入 `materialize` 时产出 */
  contextTokenCount?: number
  /** 上下文是否被预算截断：字符预算路径按 maxContextChars 判定，materializer 路径取自物化结果 */
  contextTruncated: boolean
  /** 各篇检索来源汇总 */
  sources: string[]
  /** 检索阶段（改写 + 逐篇评分）实际发出的 LLM 请求数，不含生成 */
  llmCalls: number
  /** 本次检索是否至少有一篇论文走了轻量语义树路由 */
  treeRouted: boolean
  queryRewriteLatencyMs: number
  retrievalLatencyMs: number
  /**
   * 整问的起点时刻（同一进程内的绝对 epoch 毫秒），供生成阶段计算端到端时长。
   * `queryEndToEndLatencyMs` 只在**同进程连续调用**下有意义：经由 `runRagPipeline`
   * 两阶段共享同一个时钟且紧邻执行，结果精确。§6.5 允许 runner 从「仅完成检索」的
   * checkpoint 恢复生成——此时若把本字段持久化后在新进程/新时钟里重放，
   * 端到端时长会变成数小时（注入时钟下甚至为负），因此断点续跑的调用方必须自行测量
   * 端到端时长，不能依赖这里回传的值。
   */
  pipelineStartedAt: number
}

/** 生成阶段的产物。 */
export interface RagGenerationStage {
  answer: string
  answerGenerationLatencyMs: number
  queryEndToEndLatencyMs: number
}

export interface RagResult {
  answer: string
  /**
   * 每篇论文一份检索结果，顺序与入参 papers 一致。
   * 走语义树路由的论文额外带 `semantic` 诊断字段（§11.4）。
   */
  retrievals: PipelineRetrieval[]
  /** 实际用于检索的查询（未改写时等于原始 query） */
  retrievalQuery: string
  /** 是否发生了查询改写 */
  rewritten: boolean
  /** 合并后的参考内容；无可用索引时为空串 */
  context: string
  /** 各篇检索来源汇总 */
  sources: string[]
  /** 本次问答实际发出的 LLM 请求数 */
  llmCalls: number
  /** 本次检索是否至少有一篇论文走了轻量语义树路由 */
  treeRouted: boolean
  /**
   * 上下文是否被预算截断，单位随生效的预算路径而变：
   * 未注入 `materialize` 时为字符截断（超过 `maxContextChars`），
   * 注入 `materialize` 时为 token 截断（物化结果超出受控 token 预算）。
   */
  contextTruncated: boolean
  /** 最终上下文的来源页首次出现顺序；仅在注入 `materialize` 时产出（§3.1） */
  contextPageOrder?: number[]
  /** 最终上下文的实际 token 数；仅在注入 `materialize` 时产出 */
  contextTokenCount?: number
  /** 本问热路径的时延分阶段口径 */
  timing: PipelineTiming
}

/**
 * 检索阶段（纯函数）：查询改写 → 逐篇评分多选 → 合并上下文。
 *
 * 正式应用指定 retrievalMode=sag2，E-k5 评测可显式指定 ek5。两种模式都要求对应索引，并在上下文超预算时报告错误。
 * 以下兼容分支保留给历史评测：`paper.passageIndex` → 段落混合检索（本地打分，
 * 检索阶段零 LLM 调用）；否则 `paper.semantic` → 语义树路由；都没有 → 平面 scoreAndSelect。
 * 后两路与接入段落路径之前逐字一致。
 *
 * 不注入 `deps.materialize` 时完全沿用产品的字符预算路径（`maxContextChars` 截断）；
 * 注入时改用 materializer 在受控 token 预算内物化上下文，并同步产出页序与 token 数。
 * 有文档 ID 的 SAG2 证据走句子编号和字符预算路径。
 * 传入 `opts.externalContext`（用户划选原文）时优先级最高：跳过改写与检索，
 * 直接以该文本作为上下文，`deps.materialize` 随之失效、页序/token 数不产出。
 * 所有时长经 Math.max(0, value) 钳制，以兼容测试注入时钟与系统时间回拨。
 */
export async function retrieveRagContext(
  papers: IndexedPaper[],
  query: string,
  history: ChatTurn[],
  llm: LLMFn,
  opts: RagOptions = {},
  deps: RagPipelineDeps = {},
): Promise<RagRetrievalStage> {
  const now = deps.now ?? Date.now
  const pipelineStartedAt = now()
  const { enableRewrite = true, externalContext, maxContextChars, retrievalMode, ...scoreOpts } = opts
  if (maxContextChars !== undefined && (!Number.isInteger(maxContextChars) || maxContextChars <= 0)) {
    throw new Error('maxContextChars must be a positive integer')
  }
  let llmCalls = 0
  const skipRetrieval = externalContext !== undefined && externalContext !== ''
  const requiresPaperEvidence = retrievalMode === 'sag2' && !skipRetrieval && papers.length > 0
  const systemOne = requiresPaperEvidence ? deps.systemOne : undefined

  // 检索阶段起点放在改写之前：改写 + 逐篇评分 + 上下文合并/截断都计入
  // retrievalLatencyMs，保证「首次提问热路径」口径包含改写开销。
  const retrievalStartedAt = now()
  let queryRewriteLatencyMs = 0

  // Call 1（条件）：查询规划 / 改写
  const recentHistory = history.slice(-REWRITE_HISTORY_WINDOW)
  let retrievalQuery = query
  let rewritten = false
  let sharedQueryPlan: QueryPlan | undefined

  const usesHierarchicalSag2 = retrievalMode === 'sag2'
    && !skipRetrieval
    && !deps.sag2Decision
    && papers.length > 0
    && papers.every(p => !!p.sag2?.hierarchy)
    && (!systemOne || !!deps.hierarchicalDecision)

  if (usesHierarchicalSag2) {
    const needsRewrite = enableRewrite && recentHistory.filter(t => t.content.trim().length > 0).length >= REWRITE_MIN_HISTORY
    const needsBilingual = papers.some(p => hasCrossScriptGap(query, p.sag2!.hierarchy!.units.map(u => u.text)))
    const rewriteStartedAt = now()
    sharedQueryPlan = await buildQueryPlan({
      query,
      history: recentHistory,
      needsRewrite,
      needsBilingualExpansion: needsBilingual,
      llm: (needsRewrite || needsBilingual) ? prompt => {
        llmCalls++
        return llm(prompt)
      } : undefined,
    })
    if (sharedQueryPlan.usedLlm) queryRewriteLatencyMs = Math.max(0, now() - rewriteStartedAt)
    retrievalQuery = sharedQueryPlan.standaloneQuery
    rewritten = sharedQueryPlan.rewritten
  } else if (!skipRetrieval && !systemOne && enableRewrite && recentHistory.length >= REWRITE_MIN_HISTORY) {
    llmCalls++
    const rewriteStartedAt = now()
    retrievalQuery = await rewriteQuery(query, recentHistory, llm)
    queryRewriteLatencyMs = Math.max(0, now() - rewriteStartedAt)
    rewritten = retrievalQuery !== query
  }

  // Call 2（每篇论文，段落索引 / 单叶节点 / 单节点树时短路不发请求）：评分多选
  let sharedExpansion: Promise<string[]> | undefined
  let sharedFallbackExpansion: Promise<string[]> | undefined
  const retrievals: Array<PipelineRetrieval & { evidenceCandidates?: EvidenceCandidate[] }> = []
  let treeRouted = false
  if (!skipRetrieval) {
    const passageEmbedder = !desktop && deps.passage?.embedder ? requestScopedEmbedder(deps.passage.embedder) : undefined
    for (const paper of papers) {
      if (retrievalMode === 'sag2') {
        if (!paper.sag2) throw new Error('SAG2 论文索引未就绪，请重试。')
        const result = await retrieveSag2(paper.sag2, retrievalQuery, prompt => {
          llmCalls++
          return llm(prompt)
        }, {
          originalQuestion: query,
          decision: deps.sag2Decision,
          systemOne,
          hierarchicalDecision: deps.hierarchicalDecision,
          queryPlan: sharedQueryPlan,
          fallbackExpand: () => sharedFallbackExpansion ??= buildQueryPlan({
            query: retrievalQuery,
            history: [],
            needsRewrite: false,
            needsBilingualExpansion: true,
            llm: prompt => {
              llmCalls++
              return llm(prompt)
            },
          }).then(p => p.lexicalVariants),
          ...(systemOne ? { expand: (expandLlm: LLMFn) => sharedExpansion ??= expandSag2Query(retrievalQuery, expandLlm) } : {}),
        })
        retrievals.push(result)
        continue
      }
      if (desktop) throw new Error('桌面端仅支持 SAG2 检索')
      // E-k5 优先，旧分支仅供兼容评测。
      // 后两路的判据与选项逐字不变，不带 `passageIndex` 的论文行为与接入前逐字一致。
      //
      // 有语义树时整棵小树在一次判断里用掉，调用数与平面路径相同（§10.1）。
      // 平面叶节点一并交给树路由打分：树取不到证据时才能在同一次调用里就地回落（§9）。
      if (retrievalMode === 'ek5' && !paper.ek5) throw new Error('章节索引未就绪，请重试。')
      const result = paper.ek5
        ? await retrieveEk5(paper.ek5, retrievalQuery, (() => {
            if (!passageEmbedder) throw new Error('本地检索模型未就绪，请重试。')
            return passageEmbedder
          })())
        : paper.passageIndex
        ? await retrievePassageContext(paper.passageIndex, retrievalQuery, {
            ...(passageEmbedder ? { embedder: passageEmbedder } : {}),
            ...(deps.passage?.countTokens ? { countTokens: deps.passage.countTokens } : {}),
            // 数值选项一律按 `!== undefined` 判缺席：0 是 sectionWeight / neighbourFactor 的
            // 合法取值（关掉该路权重），按真值转发会把「显式归零」静默变成「用默认值」
            ...(deps.passage?.maxTokens !== undefined ? { maxTokens: deps.passage.maxTokens } : {}),
            ...(deps.passage?.rrfK !== undefined ? { rrfK: deps.passage.rrfK } : {}),
            ...(deps.passage?.sectionWeight !== undefined ? { sectionWeight: deps.passage.sectionWeight } : {}),
            ...(deps.passage?.headingWeight !== undefined ? { headingWeight: deps.passage.headingWeight } : {}),
            ...(deps.passage?.neighbourFactor !== undefined ? { neighbourFactor: deps.passage.neighbourFactor } : {}),
            ...(deps.passage?.skipLimit !== undefined ? { skipLimit: deps.passage.skipLimit } : {}),
          })
        : paper.semantic
          ? await routeWithSemanticTree(paper.semantic.tree, paper.semantic.blocks, retrievalQuery, llm, {
              ...scoreOpts,
              ...(maxContextChars !== undefined ? { maxContextChars } : {}),
              flat: { leaves: collectLeafNodes(paper.tree), pages: paper.pages },
            })
          : await scoreAndSelect(paper.tree, paper.pages, retrievalQuery, llm, scoreOpts)
      // 只认 `paper.semantic`：段落分支不是树路由，而带 `passageIndex` 的论文不带 `semantic`
      // （Task 10 保持两者互斥），所以这一行不需要按分支细分
      if (paper.semantic) treeRouted = true
      if (result.llmCalled) llmCalls++
      retrievals.push(result)
    }
  }

  let context: string
  let contextPageOrder: number[] | undefined
  let contextTokenCount: number | undefined
  let contextTruncated: boolean
  let packedTruncation = false

  // Coverage-aware multi-paper evidence packing for hierarchical sag2-v4 retrievals.
  // Use the exact same paper descriptors for packing and `buildSentenceCitationPool` so
  // rendered context length and minted citation IDs never diverge.
  const packingPaperDescriptors = papers.map(p => ({
    ...(p.documentId !== undefined ? { documentId: p.documentId } : {}),
    ...(p.paperLabel !== undefined ? { paperLabel: p.paperLabel } : {}),
  }))
  // Run citation eligibility filtering and scope-coverage reconciliation for BOTH bounded and
  // unbounded hierarchical sag2-v4 retrievals so diagnostics stay consistent regardless of budget.
  const effectiveRetrievals = usesHierarchicalSag2
    ? (() => {
        const { packed, truncated } = packEvidenceAcrossPapers(
          packingPaperDescriptors,
          retrievals.map(r => r.evidenceCandidates ?? []),
          maxContextChars,
        )
        packedTruncation = maxContextChars !== undefined && truncated
        return retrievals.map((r, i) => {
          const items = packed[i].items
          const keptIds = new Set(items.map(item => item.unitId))
          const eligibleIds = new Set(packed[i].eligibleUnitIds)
          const clippedIds = new Set(packed[i].clippedUnitIds)
          const updatedSag2 = r.sag2
            ? (() => {
                if (!r.sag2.scopeCoverage) {
                  return { ...r.sag2, selectedCount: items.length }
                }
                const updatedTargets = r.sag2.scopeCoverage.targets?.map(t => {
                  const inc = t.requiredUnitIds.filter(id => keptIds.has(id))
                  const om = t.requiredUnitIds.filter(id => !keptIds.has(id))
                  const cl = t.requiredUnitIds.filter(id => clippedIds.has(id))
                  const hasEligible = t.requiredUnitIds.some(id => eligibleIds.has(id))
                  const emptyReason = !t.resolved
                    ? undefined
                    : t.requiredUnitIds.length === 0
                      ? 'empty-section' as const
                      : !hasEligible
                        ? 'uncitable-evidence' as const
                        : inc.length === 0
                          ? 'budget-exceeded' as const
                          : undefined
                  const { emptyReason: _prevReason, ...baseTarget } = t
                  const nextTarget: typeof t = {
                    ...baseTarget,
                    includedUnitIds: inc,
                    omittedUnitIds: om,
                    clippedUnitIds: cl,
                    ...(emptyReason ? { emptyReason } : {}),
                    complete: t.resolved && t.requiredUnitIds.length > 0 && om.length === 0 && cl.length === 0,
                  }
                  return nextTarget
                })
                const incAll = r.sag2.scopeCoverage.requiredUnitIds.filter(id => keptIds.has(id))
                const omAll = r.sag2.scopeCoverage.requiredUnitIds.filter(id => !keptIds.has(id))
                const complete = updatedTargets
                  ? updatedTargets.every(t => t.complete)
                  : (r.sag2.scopeCoverage.requiredUnitIds.length > 0
                    && omAll.length === 0
                    && !r.sag2.scopeCoverage.requiredUnitIds.some(id => clippedIds.has(id)))
                return {
                  ...r.sag2,
                  selectedCount: items.length,
                  scopeCoverage: {
                    ...r.sag2.scopeCoverage,
                    includedUnitIds: incAll,
                    omittedUnitIds: omAll,
                    ...(updatedTargets ? { targets: updatedTargets } : {}),
                    complete,
                  },
                }
              })()
            : undefined
          return {
            ...r,
            ...(updatedSag2 ? { sag2: updatedSag2 } : {}),
            context: items.map(item => item.text).join(CONTEXT_GROUP_SEPARATOR),
            sources: items.map(item => [item.heading, item.label, `第 ${item.page + 1} 页`].filter(Boolean).join(' · ')),
            selected: items.map(item => {
              let endPage = item.page
              if (item.spans?.length) {
                for (const sp of item.spans) {
                  const p = sp.page ?? item.page
                  if (p > endPage) endPage = p
                }
              }
              return {
                nodeId: item.unitId,
                title: item.heading ?? item.label ?? `第 ${item.page + 1} 页`,
                startPage: item.page,
                endPage,
                summary: '',
                nodes: [],
              }
            }),
            contextGroups: items.map(item => ({
              pieces: [evidenceToContextPiece(item)],
            })),
          }
        })
      })()
    : retrievals

  // Surface an explicit budget failure if ANY resolved explicit target with citable evidence was starved by the budget.
  if (usesHierarchicalSag2) {
    const budgetStarvedScope = effectiveRetrievals.some(r => {
      const cov = r.sag2?.scopeCoverage
      if (!cov) return false
      if (cov.targets?.length) {
        return cov.targets.some(t => t.emptyReason === 'budget-exceeded')
      }
      return cov.requiredUnitIds.length > 0 && cov.includedUnitIds.length === 0
    })
    if (budgetStarvedScope) {
      throw new Error('所指定章节或图表的内容超出了当前参考内容上限，请在设置中提高参考内容上限或减少论文数量后重试。')
    }
  }

  const hasCitedPaper = effectiveRetrievals.some((retrieval, index) => papers[index]?.documentId && retrieval.selected.length)
  const citationPool = retrievalMode === 'sag2' && hasCitedPaper
    ? buildSentenceCitationPool(packingPaperDescriptors, effectiveRetrievals)
    : undefined
  // Single authoritative hierarchical renderer (identical to packing measurement even when papers lack documentId).
  const hierarchicalRendered = usesHierarchicalSag2 && !citationPool
    ? buildSentenceCitationPool(packingPaperDescriptors, effectiveRetrievals).context
    : undefined

  if (!desktop && !skipRetrieval && !citationPool && deps.materialize) {
    // benchmark 受控预算：上下文文本与页序从同一次物化产出，禁止事后反推（§3.1 / §4.1）
    const materialized = deps.materialize(retrievals.flatMap(r => r.contextGroups))
    context = materialized.text
    contextPageOrder = materialized.pageOrder
    contextTokenCount = materialized.tokenCount
    contextTruncated = materialized.truncated
  } else {
    const unboundedContext = skipRetrieval
      ? (externalContext as string)
      : citationPool?.context ?? hierarchicalRendered ?? effectiveRetrievals.flatMap((r, i) => {
          if (retrievalMode === 'sag2' && !r.context) return []
          const label = papers[i]?.paperLabel
          return label ? [`[Paper: ${label.replace(/[\r\n]/g, ' ')}]\n${r.context}`] : [r.context]
        }).join(CONTEXT_GROUP_SEPARATOR)
    if (!usesHierarchicalSag2 && (retrievalMode === 'ek5' || retrievalMode === 'sag2')
      && maxContextChars !== undefined && unboundedContext.length > maxContextChars) {
      throw new Error('所选论文的参考内容超出上下文预算，请减少论文数量、划选原文提问，或在设置中提高参考内容上限。')
    }
    const scopeIncomplete = effectiveRetrievals.some(r => r.sag2?.scopeCoverage && !r.sag2.scopeCoverage.complete)
    contextTruncated = packedTruncation || scopeIncomplete || (maxContextChars !== undefined && unboundedContext.length > maxContextChars)
    // Never independently slice a hierarchical rendered string; `packEvidenceAcrossPapers` guarantees `<= maxContextChars`.
    context = !usesHierarchicalSag2 && maxContextChars !== undefined && unboundedContext.length > maxContextChars
      ? unboundedContext.slice(0, maxContextChars)
      : unboundedContext
  }
  if (requiresPaperEvidence && (!retrievals.some(r => r.selected.length) || !context.trim())) {
    throw new Error('未找到可引用的论文证据。请换一种问法，或检查所选论文是否与问题相关。')
  }
  const sources = effectiveRetrievals.flatMap(r => r.sources)
  const retrievalLatencyMs = Math.max(0, now() - retrievalStartedAt)

  return {
    retrievals: effectiveRetrievals,
    retrievalQuery,
    rewritten,
    context,
    ...(citationPool ? { sentenceCitations: citationPool.citations } : {}),
    ...(contextPageOrder !== undefined ? { contextPageOrder } : {}),
    ...(contextTokenCount !== undefined ? { contextTokenCount } : {}),
    contextTruncated,
    sources,
    llmCalls,
    treeRouted,
    queryRewriteLatencyMs,
    retrievalLatencyMs,
    pipelineStartedAt,
  }
}

/**
 * 生成阶段（纯函数）：按检索阶段已算好的上下文组装提示词并调用回答模型。
 *
 * `generate` 抛错时直接向上抛出，不改写传入的 `retrieval`——
 * 调用方据此在生成之前落盘检索指标，生成失败也不丢（§6.3）。
 *
 * 依赖只取 `now`：`materialize` 在检索阶段就已生效，生成阶段不会（也不能）再改上下文，
 * 因此这里不接受它，避免调用方误以为注入 materializer 能左右提示词。
 */
export async function generateRagAnswer(
  retrieval: RagRetrievalStage,
  query: string,
  history: ChatTurn[],
  generate: ChatLLMFn,
  systemPrompt: string,
  deps: Pick<RagPipelineDeps, 'now'> = {},
): Promise<RagGenerationStage> {
  const now = deps.now ?? Date.now
  const messages = buildAnswerMessages(retrieval.context, query, history, systemPrompt, {
    sentenceCitations: !!retrieval.sentenceCitations?.size,
  })
  const generationStartedAt = now()
  const rawAnswer = await generate(messages)
  const answerGenerationLatencyMs = Math.max(0, now() - generationStartedAt)

  return {
    answer: renderAnswer(rawAnswer, retrieval.sentenceCitations, 'final'),
    answerGenerationLatencyMs,
    // 总计时直接量测起止，不要以子阶段相加替代：本地消息组装的差异留给总账
    queryEndToEndLatencyMs: Math.max(0, now() - retrieval.pipelineStartedAt),
  }
}

/**
 * 论文问答 RAG 主流程（纯函数）：检索阶段 → 生成阶段。
 *
 * 不依赖 store / IPC / DOM，供渲染层与离线评测复用同一份实现；
 * 现有应用调用方继续走这个组合封装，未注入 `materialize` 时行为与拆分前逐字一致。
 */
export async function runRagPipeline(
  papers: IndexedPaper[],
  query: string,
  history: ChatTurn[],
  llm: LLMFn,
  generate: ChatLLMFn,
  systemPrompt: string,
  opts: RagOptions = {},
  deps: RagPipelineDeps = {},
): Promise<RagResult> {
  const retrieval = await retrieveRagContext(papers, query, history, llm, opts, deps)
  const generation = await generateRagAnswer(retrieval, query, history, generate, systemPrompt, deps)

  const timing: PipelineTiming = {
    queryRewriteLatencyMs: retrieval.queryRewriteLatencyMs,
    retrievalLatencyMs: retrieval.retrievalLatencyMs,
    answerGenerationLatencyMs: generation.answerGenerationLatencyMs,
    queryEndToEndLatencyMs: generation.queryEndToEndLatencyMs,
  }

  return {
    answer: generation.answer,
    retrievals: retrieval.retrievals,
    retrievalQuery: retrieval.retrievalQuery,
    rewritten: retrieval.rewritten,
    context: retrieval.context,
    sources: retrieval.sources,
    // 生成必定发出一次调用，检索阶段不计入
    llmCalls: retrieval.llmCalls + 1,
    treeRouted: retrieval.treeRouted,
    contextTruncated: retrieval.contextTruncated,
    ...(retrieval.contextPageOrder !== undefined ? { contextPageOrder: retrieval.contextPageOrder } : {}),
    ...(retrieval.contextTokenCount !== undefined ? { contextTokenCount: retrieval.contextTokenCount } : {}),
    timing,
  }
}
