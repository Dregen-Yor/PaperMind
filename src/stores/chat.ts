import { requirePdfDocument, useDocumentStore } from './document'
import { validateServiceUrl, readBoundedJson } from '../utils/serviceSecurity'
import { llmProfileError, snapshotLlmProfile } from '../utils/llmProfile'
import { readProviderStream } from '../utils/providerStreams'
import {
  DEFAULT_SAG2_DECISION_CONFIG, SAG2_DECISION_CONFIG_KEY, isSystemOneKeyMissing, validateSag2DecisionConfig,
  type Sag2DecisionConfig,
} from '../utils/sag2/decisionConfig'
import { createSystemOneDecision } from '../utils/sag2/systemOneDecision'
import type { ChatTurn } from '../utils/queryRewrite'
import { createSag2Store } from '../utils/sag2/store'
import { defineStore } from 'pinia'
import { useChatDraftStore } from './chatDrafts'
import { ref, computed } from 'vue'
import { extractPages, type IndexNode } from '../utils/pageIndex'
import { generateRagAnswer, retrieveRagContext, buildAnswerMessages, type IndexedPaper, type RagRetrievalStage, type SemanticPaperIndex } from '../utils/ragPipeline'
import { renderAnswer, type SentenceCitation } from '../utils/sag2/citations'
import { buildEvidenceBlocks, hasExactPagePartition, DEFAULT_EVIDENCE_OPTIONS } from '../utils/evidenceBlock'
import {
  buildSemanticTree,
  validateSemanticTree,
  hashTreeSource,
  semanticTreeConfigHash,
  SemanticTreeBuildError,
  SEMANTIC_TREE_SCHEMA_VERSION,
  SEMANTIC_TREE_PROMPT_VERSION,
  DEFAULT_MAX_INPUT_CHARS,
  type SemanticTreeBuildConfig,
} from '../utils/semanticTree'
import type { PaperTreeRecord } from '../types/db'
import { compactSourceLinks, dedupeSourceRefs, type SourceRef } from '../utils/sourceRef'
import { isLegacyAbstractContext, LEGACY_ABSTRACT_NOTICE, paperQaContext, replayDocumentIds } from '../utils/chatContext'
import type { ChatRunStatus } from '../types/chatRun'
import type { Message, Conversation } from '../types/chat'
import type { PaperAbstractReport, PaperAbstractState } from '../utils/paperAbstract'
import { parsedSummaryProfileError, summaryModelLabel } from '../utils/parsedSummary'
import { useVisualSummaryStore } from './visualSummary'
import { hashVisualSource } from '../utils/visualSummary'
import {
  ABSTRACT_MODEL,
} from '../utils/abstractSummarizer'

export interface LLMProfile {
  id: string
  name: string
  provider: 'openai' | 'anthropic' | 'ollama'
  model: string
  apiKey: string
  baseUrl: string
  temperature: number
  /** 回答输出上限；0 = 不限制（不向上游发送该参数，由模型自身决定） */
  maxTokens: number
  topK: number        // 0 = 不限制
  systemPrompt: string
}

export class ChatProfileActivationError extends Error {}

/** 「连通性测试 / 获取模型列表」共用的探测结果（配置弹窗直接渲染 message）。 */
export interface LlmProbeResult {
  /** 服务器可达且认证通过 */
  ok: boolean
  /** 服务器有 HTTP 响应（404 这类「可达但无模型列表接口」也算可达） */
  reachable: boolean
  /** 提供模型列表时的模型 id/name 列表，否则为空 */
  models: string[]
  /** 面向用户的中文结果 */
  message: string
}

export type { Message, Conversation } from '../types/chat'

interface ActiveChatRun {
  id: string
  conversationId: string
  readonly documentIds: readonly string[]
  readonly profile: Readonly<LLMProfile>
  assistant: Message
  controller: AbortController
  requestedStop: boolean
  sag2Decision: Sag2DecisionSetting
  flushTimer?: ReturnType<typeof setTimeout>
  lastSavedContent: string
  writes: Promise<void>
  writeError?: unknown
}

interface Sag2DecisionSetting {
  config: Sag2DecisionConfig
  status: 'missing' | 'missing-key' | 'invalid' | 'ready'
}

/** 单次 LLM 请求上限：超时即失败，避免无声挂死（#2）。 */
const LLM_REQUEST_TIMEOUT_MS = 120_000

class RunCancelledError extends Error {
  constructor() {
    super('已停止生成')
    this.name = 'RunCancelledError'
  }
}

function throwIfCancelled(signal: AbortSignal) {
  if (signal.aborted) throw new RunCancelledError()
}

async function awaitOrCancel<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  throwIfCancelled(signal)
  let onAbort: () => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new RunCancelledError())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([work, cancelled]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

/** 输出上限的「不限制」哨兵：0 表示不向上游发送该参数。 */
export const UNLIMITED_MAX_TOKENS = 0

/**
 * 「不限制」时 Anthropic 的兜底上限。Messages API 的 `max_tokens` 是**必填**字段，
 * 不能像 OpenAI 兼容端点与 Ollama 那样直接省略；8192 是 Claude 3.5 一代起所有模型
 * 都接受的值（更早的 claude-3-haiku / claude-3-opus 上限 4096，会被 API 拒绝）。
 * 同时用作设置页把「不限制」关回去时的起点值。
 */
export const CAPPED_MAX_TOKENS_DEFAULT = 8192

/** 老一代 Claude（claude-3-opus / claude-3-haiku / claude-2.x）的输出上限。 */
export const ANTHROPIC_LEGACY_MAX_TOKENS = 4096

/**
 * 设置页滑块的量程上限。默认不限制，但显式设上限时不该被 8192 卡住——
 * 现代模型的输出上限动辄 32k 起。
 */
export const MAX_TOKENS_LIMIT = 32768

/**
 * 已探明的 Anthropic 模型上限（key = `baseUrl|model`）。老模型只接受 4096，
 * 撞一次 400 就记下来，后续调用直接按它发送，不必每次提问都失败重试一轮。
 */
const anthropicTokenCeilings = new Map<string, number>()

/** 旧版本的出厂输出上限：升级时按「从未显式设置」处理，迁到不限制。 */
const LEGACY_DEFAULT_MAX_TOKENS = 4096
/** 一次性迁移标记：迁过之后用户再显式设回 4096 也不会被下次启动抹掉。 */
const MAX_TOKENS_MIGRATED_KEY = 'llm_max_tokens_unlimited_migrated'

const DEFAULT_PROFILE: LLMProfile = {
  id: 'default',
  name: '默认配置',
  provider: 'openai',
  model: 'gpt-4o',
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',
  temperature: 0.7,
  maxTokens: UNLIMITED_MAX_TOKENS,
  topK: 0,
  systemPrompt: '你是一个专业的学术论文阅读助手，帮助用户理解和分析论文内容。',
}

/**
 * 合法化输出上限：缺失、非数字、`≤0` 一律视为「不限制」，小数向下取整。
 * 备份导入（`data:import`）进来的 settings 不受设置页滑块约束，发送前仍需过一遍，
 * 否则一个 `maxTokens: 0.5` 会变成上游 400。
 */
function normalizeMaxTokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return UNLIMITED_MAX_TOKENS
  return Math.floor(value)
}

/**
 * 升级迁移：上限语义从「恒有上限」变成「0 = 不限制」之后，旧版本写盘的 4096
 * 是当时的**出厂值**而非用户选择，按「从未设置」迁到不限制。
 * 只在带迁移标记的首次启动里调用——否则用户之后显式设的 4096 会被反复抹掉。
 */
function migrateMaxTokens(value: unknown): number {
  const normalized = normalizeMaxTokens(value)
  return normalized === LEGACY_DEFAULT_MAX_TOKENS ? UNLIMITED_MAX_TOKENS : normalized
}

/**
 * OpenAI 兼容端点里「与模型代次有关」的采样参数。o 系与 gpt-5 起改用
 * `max_completion_tokens`（老字段被直接拒绝），并且不接受非默认的 `temperature`
 * ——只发上限不发温度，等于还是每次都被拒。其余模型（含第三方兼容端点）维持原样。
 * 模型名是自由文本，这里按最保守的前缀判断（顺带剥掉 `openai/` 这类厂商前缀）。
 */
function generationParams(model: string, maxTokens: number, temperature: number): Record<string, number> {
  const bare = model.trim().split('/').pop() ?? ''
  if (/^(o[1-9]|gpt-[5-9])/i.test(bare)) {
    return maxTokens > 0 ? { max_completion_tokens: maxTokens } : {}
  }
  return { temperature, ...(maxTokens > 0 ? { max_tokens: maxTokens } : {}) }
}

/** 单篇建树结果：失败必须带可展示的原因（#13）。 */
export interface TreeBuildOutcome {
  ok: boolean
  reason?: string
}

/** 兼容旧版调用方。SAG2 在索引完整构建后返回。 */
export interface IndexPaperOptions {
  /** @deprecated SAG2 has no partial indexing stage. */
  syncStage1Only?: boolean
}

/** 强制重建的结果摘要。分开计数是为了不让「全部失败」在 UI 上退化成「没有论文」。 */
export interface TreeRebuildSummary {
  /** 真正尝试建树的篇数（不含跳过） */
  attempted: number
  rebuilt: number
  failed: number
  /** 总开关关闭，或该篇已在建树中 */
  skipped: number
  /** 首个失败原因（人类可读），供设置页展示（#13） */
  firstReason?: string
}

const NEW_CONVERSATION_TITLE = '新对话'
const LEGACY_CONVERSATION_TITLE = /^对话\s+\d+$/
/**
 * 语义树开关的持久化键。语义树自方案 §6.3 起**默认关闭**（退出默认检索路径）：
 * 只有显式存过「开」才开启；设置页开关与建树代码保留，是否删除另议。
 */
const TREE_ENABLED_KEY = 'semantic_tree_enabled'

function isUntitledConversation(title: string): boolean {
  return title === NEW_CONVERSATION_TITLE || LEGACY_CONVERSATION_TITLE.test(title)
}

function normalizeConversationTitle(value: string): string {
  return value
    .trim()
    .replace(/^标题\s*[:：]\s*/i, '')
    .replace(/^[『「“'\"]+|[』」”'\"]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 24)
    .trim()
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const data = await readBoundedJson(res)
    const err = data?.error
    if (typeof err === 'string' && err) return err
    if (err && typeof err === 'object' && typeof err.message === 'string') return err.message
    if (typeof data?.message === 'string' && data.message) return data.message
    if (typeof data?.detail === 'string' && data.detail) return data.detail
  } catch { /* fall through to status text */ }
  return `${res.status} ${res.statusText}`.trim()
}

/**
 * 带超时的 fetch。`AbortSignal.timeout` 触发时抛出的是英文 DOMException，
 * 原样落进失败轮的 `error` 会中英混杂，这里统一映射为中文提示（#2）。
 */
async function requestWithTimeout(url: string, init: RequestInit, timeoutMs: number, userSignal?: AbortSignal): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = userSignal ? AbortSignal.any([timeoutSignal, userSignal]) : timeoutSignal
  try {
    validateServiceUrl(url)
    return await fetch(url, { ...init, redirect: 'error', signal })
  } catch (error) {
    if (userSignal?.aborted) throw error
    if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('请求超时，请检查网络后重试')
    }
    throw error
  }
}

const PROMPT_TEMPLATES = [
  { name: '逐段精读', prompt: '请逐段解析以下内容，解释关键概念、方法和结论。' },
  { name: '通俗解释', prompt: '请用通俗易懂的语言解释这段内容，假设我是该领域的初学者。' },
  { name: '提取要点', prompt: '请提取这段内容的核心要点，以列表形式呈现。' },
  { name: '批判性分析', prompt: '请批判性地分析这段内容的论证逻辑、潜在缺陷和未解决的问题。' },
  { name: '翻译为中文', prompt: '请将这段内容准确翻译为中文，保留专业术语。' },
]

export { PROMPT_TEMPLATES }

/** 流式请求整体上限（#6）：流式回答比非流式长，给更宽的预算。 */
const LLM_STREAM_TIMEOUT_MS = 300_000

/** 本地推理端点通常不需要 API Key（LM Studio / vLLM / llama.cpp 等）。 */
function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1'
  } catch {
    return false
  }
}

/** 建树失败原因分类（#13）。 */
function treeFailureReason(error: unknown): string {
  if (error instanceof SemanticTreeBuildError) {
    switch (error.reason) {
      case 'no-evidence': return '没有可用的原文证据块'
      case 'input-too-large': return '论文过长，超出单次建树输入上限'
      case 'llm-failed': return `请求失败：${error.message.slice(0, 80)}`
      default: return `输出不合规：${error.message.slice(0, 80)}`
    }
  }
  return error instanceof Error ? `未知错误：${error.message.slice(0, 80)}` : '未知错误'
}

export const useChatStore = defineStore('chat', () => {
  const draftStore = useChatDraftStore()
  const conversations = ref<Conversation[]>([])
  const profiles = ref<LLMProfile[]>([{ ...DEFAULT_PROFILE }])
  const decisionSetting = ref<Sag2DecisionSetting>({ config: { ...DEFAULT_SAG2_DECISION_CONFIG }, status: 'missing' })
  let decisionSettingLoad: Promise<void> | undefined
  const sag2DecisionConfig = computed(() => decisionSetting.value.config)
  const sag2DecisionStatus = computed(() => decisionSetting.value.status)
  const chatProfileId = ref<string>('default')
  const indexProfileId = ref<string>('default')
  const loaded = ref(false)
  const indexingPapers = ref<Set<string>>(new Set())
  const indexedPapers = ref<Set<string>>(new Set())
  const abstractToken = ref('')
  const abstractProgress = ref<Record<string, string>>({})
  const paperAbstractStates = ref<Record<string, PaperAbstractState>>({})
  const paperAbstractJobs = new Map<string, Promise<PaperAbstractReport>>()
  const paperAbstractControllers = new Map<string, AbortController>()
  const activeChatRuns = new Map<string, ActiveChatRun>()
  const startingChatRuns = new Set<string>()
  const titlingConversations = new Set<string>()
  /**
   * 轻量语义树总开关；默认关闭（方案 §6.3：语义树退出默认检索路径）。
   * 仅保留旧数据维护 API，不参与产品检索，设置页不再提供开关。
   */
  const treeEnabled = ref(false)
  /** 已有可用语义树的论文 */
  const treeReadyPapers = ref<Set<string>>(new Set())
  /** 正在后台建树的论文 */
  const treeIndexingPapers = ref<Set<string>>(new Set())
  /**
   * 每篇论文的建树代次。后台任务在写入前比对代次，
   * 代次已变（被取消或重新建树）即丢弃结果，不写入过期语义树。
   */
  const treeBuildTokens = new Map<string, number>()
  /** 就绪集合刷新的代次；并发刷新时只让最新一次的结果落地 */
  let treeReadyToken = 0

  const chatProfile = computed(() =>
    profiles.value.find(p => p.id === chatProfileId.value) ?? profiles.value[0],
  )
  const indexProfile = computed(() =>
    profiles.value.find(p => p.id === indexProfileId.value) ?? profiles.value[0],
  )

  // Electron IPC uses structured clone and cannot serialize Vue reactive proxies.
  // Copy the array and every profile into plain objects before crossing the bridge.
  async function persistProfiles() {
    const plainProfiles = profiles.value.map(profile => ({ ...profile }))
    await window.db.settings.set('llm_profiles', plainProfiles)
  }

  function applySag2DecisionSetting(config: Sag2DecisionConfig) {
    decisionSetting.value = { config, status: isSystemOneKeyMissing(config) ? 'missing-key' : 'ready' }
  }

  async function readSag2DecisionSetting() {
    const previous = decisionSetting.value
    try {
      const saved = await window.db.settings.get(SAG2_DECISION_CONFIG_KEY)
      if (saved != null && decisionSetting.value === previous) applySag2DecisionSetting(validateSag2DecisionConfig(saved))
    } catch {
      if (decisionSetting.value === previous) {
        decisionSetting.value = { config: { ...DEFAULT_SAG2_DECISION_CONFIG }, status: 'invalid' }
      }
    }
  }

  function loadSag2DecisionSetting() {
    return decisionSettingLoad ??= readSag2DecisionSetting()
  }

  async function setSag2DecisionConfig(value: Sag2DecisionConfig) {
    const config = validateSag2DecisionConfig(value)
    await window.db.settings.set(SAG2_DECISION_CONFIG_KEY, config)
    applySag2DecisionSetting(config)
  }

  async function init() {
    if (loaded.value) return
    conversations.value = await window.db.chat.listConversations()
    // 清理历史遗留的 0 消息对话（#15）：启动时不会有正在进行的空会话
    const emptyConversations = conversations.value.filter(c => c.messages.length === 0)
    for (const conv of emptyConversations) {
      await window.db.chat.removeConversation(conv.id)
    }
    conversations.value = conversations.value.filter(c => c.messages.length > 0)

    // 加载配置列表。
    // 首次启动要做「4096 → 不限制」的一次性迁移：旧记录里的 4096 是当时的出厂值
    // （也可能是根本没有这个字段的旧记录），不是用户选择。只有真的改了值才回写，
    // 避免每次启动都无条件写一遍 settings。
    const tokensMigrated = (await window.db.settings.get(MAX_TOKENS_MIGRATED_KEY)) === true
    const normalizeTokens = tokensMigrated ? normalizeMaxTokens : migrateMaxTokens
    const savedProfiles = await window.db.settings.get('llm_profiles')
    if (savedProfiles && Array.isArray(savedProfiles) && savedProfiles.length > 0) {
      profiles.value = savedProfiles
      if (profiles.value.some(p => p.maxTokens !== normalizeTokens(p.maxTokens))) {
        profiles.value = profiles.value.map(p => ({ ...p, maxTokens: normalizeTokens(p.maxTokens) }))
        await persistProfiles()
      }
    } else {
      // 迁移旧版单一 llm_config（首次升级时）
      const oldConfig = await window.db.settings.get('llm_config')
      if (oldConfig) {
        profiles.value = [{
          id: crypto.randomUUID(),
          name: '默认配置',
          topK: 0,
          ...oldConfig,
          maxTokens: normalizeTokens(oldConfig.maxTokens),
        }]
      }
      // 无论是迁移还是全新安装，都将当前 profiles 写入磁盘，确保下次启动可恢复
      await persistProfiles()
    }
    // 标记必须在配置落盘之后写：中途失败时下次启动仍会重跑迁移，不会漏掉用户
    if (!tokensMigrated) await window.db.settings.set(MAX_TOKENS_MIGRATED_KEY, true)

    const savedChatId = await window.db.settings.get('llm_profile_chat')
    if (savedChatId && profiles.value.some(p => p.id === savedChatId)) {
      chatProfileId.value = savedChatId
    } else {
      chatProfileId.value = profiles.value[0].id
    }

    const savedIndexId = await window.db.settings.get('llm_profile_index')
    if (savedIndexId && profiles.value.some(p => p.id === savedIndexId)) {
      indexProfileId.value = savedIndexId
    } else {
      indexProfileId.value = profiles.value[0].id
    }

    await loadSag2DecisionSetting()

    const ids = await window.db.index.list()
    const currentIds: string[] = []
    for (const id of ids) {
      try {
        const record = await window.db.index.get(id)
        if (record && JSON.parse(record.indexJson).version === 'sag2-v1') currentIds.push(id)
      } catch { /* Legacy or damaged indexes are rebuilt on first use. */ }
    }
    indexedPapers.value = new Set(currentIds)
    abstractToken.value = (await window.db.settings.get('huggingface_token')) ?? ''
    // 语义树默认关闭（方案 §6.3）：只有显式存过「开」才开启，未存过一律保持关闭。
    // 值经 IPC 边界 JSON 往返（settings.get 是 JSON.parse(row.value)），设置页写入的是
    // 布尔、历史或外部来源可能是字符串，两种编码都认——只认其中一种会把用户的开启吞掉
    const storedTreeEnabled = await window.db.settings.get(TREE_ENABLED_KEY)
    if (storedTreeEnabled !== undefined) {
      treeEnabled.value = storedTreeEnabled === true || storedTreeEnabled === 'true'
    }
    // 只把「当前构建配置下能直接复用」的记录算作已就绪：模型或提示词换过之后
    // 仍留在集合里，UI 会谎报可用树的篇数（真正的校验在 parseTreeRecord）
    await refreshTreeReadyPapers()
    const contextChars = await window.db.settings.get('ek5_context_chars')
    if (typeof contextChars === 'number' && Number.isInteger(contextChars) && contextChars >= 4000 && contextChars <= 1_000_000) retrievalContextChars.value = contextChars
    loaded.value = true
  }

  // ---------- Profile CRUD ----------

  async function saveProfile(profile: LLMProfile, index = profiles.value.length) {
    const previous = profiles.value[index]
    profiles.value[index] = profile
    const candidate = profiles.value[index]
    try {
      await persistProfiles()
    } catch (error) {
      // 只回滚本次写入，保留等待期间更新或删除的配置。
      const position = profiles.value.indexOf(candidate)
      if (position !== -1) {
        if (previous) profiles.value[position] = previous
        else profiles.value.splice(position, 1)
      }
      throw error
    }

    // 配置写盘期间用户可能已切换模型，只接替仍未配置凭据的出厂项。
    const current = chatProfile.value
    if (current.id !== DEFAULT_PROFILE.id || current.id !== chatProfileId.value
      || current.provider === 'ollama' || current.apiKey?.trim()) return
    if (candidate.id === current.id || !profiles.value.includes(candidate) || llmProfileError(candidate)) return
    try {
      await setChatProfileId(candidate.id)
    } catch {
      if (chatProfileId.value === candidate.id) chatProfileId.value = current.id
      throw new ChatProfileActivationError('配置已保存，但自动切换失败，请在默认对话模型中手动选择')
    }
  }

  async function addProfile(profile: Omit<LLMProfile, 'id'>): Promise<LLMProfile> {
    const newProfile: LLMProfile = { ...profile, id: crypto.randomUUID() }
    await saveProfile(newProfile)
    return newProfile
  }

  /**
   * 能改变建树指纹的字段（`modelIdentity` 的三要素）。改这些之外的东西
   * （温度、输出上限、名称…）不会让任何一棵树失效，不必重查树表。
   */
  const TREE_CONFIG_PATCH_KEYS = ['provider', 'model', 'baseUrl'] as const

  async function updateProfile(id: string, patch: Partial<Omit<LLMProfile, 'id'>>) {
    const idx = profiles.value.findIndex(p => p.id === id)
    if (idx === -1) return
    await saveProfile({ ...profiles.value[idx], ...patch }, idx)
    // 仅刷新旧语义树维护状态；SAG2 索引与聊天 LLM 配置无关。
    if (id === indexProfileId.value && TREE_CONFIG_PATCH_KEYS.some(key => key in patch)) {
      await refreshTreeReadyPapers()
    }
  }

  async function removeProfile(id: string) {
    if (profiles.value.length <= 1) return  // 至少保留一个
    profiles.value = profiles.value.filter(p => p.id !== id)
    // 若删除的是当前选中项，自动切换到第一个
    if (chatProfileId.value === id) await setChatProfileId(profiles.value[0].id)
    if (indexProfileId.value === id) await setIndexProfileId(profiles.value[0].id)
    await persistProfiles()
  }

  async function setChatProfileId(id: string) {
    chatProfileId.value = id
    await window.db.settings.set('llm_profile_chat', id)
  }

  async function setIndexProfileId(id: string) {
    indexProfileId.value = id
    await window.db.settings.set('llm_profile_index', id)
    // 保留旧配置兼容接口，不重建 SAG2 索引。
    await refreshTreeReadyPapers()
  }

  async function setAbstractToken(token: string) {
    abstractToken.value = token.trim()
    await window.db.settings.set('huggingface_token', abstractToken.value)
  }

  async function setTreeEnabled(enabled: boolean) {
    treeEnabled.value = enabled
    await window.db.settings.set(TREE_ENABLED_KEY, enabled)
  }

  // ---------- LLM Call ----------

  /**
   * 解析本次调用用哪份配置。
   * 接受 profile 对象而不只是 id：建树这类含 await 的长流程需要「开始时的快照」，
   * 否则中途切换配置会让请求体里的模型与落库元数据对不上。
   */
  function resolveLlmProfile(target?: string | LLMProfile): LLMProfile {
    if (target && typeof target !== 'string') return target
    return (target ? profiles.value.find(p => p.id === target) : undefined) ?? chatProfile.value
  }

  /**
   * 单次对话补全的底层请求：记录 finish_reason 供截断提示使用（#3）。
   *
   * `opts` 供后续流式输出使用（#6），本任务先保留形参。
   */
  async function requestCompletionRaw(
    messages: { role: string; content: string }[],
    profileOrId?: string | LLMProfile,
    opts: { onToken?: (token: string) => void; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ content: string; truncated: boolean }> {
    const profile = resolveLlmProfile(profileOrId)
    // 落库值可能是备份导入进来的任意数字，发送前统一合法化（0 = 不限制）
    const maxTokens = normalizeMaxTokens(profile.maxTokens)

    if (profile.provider === 'ollama') {
      const body: Record<string, unknown> = { model: profile.model, messages, stream: !!opts.onToken }
      // Ollama 用 num_predict 表达输出上限；0 时省略该字段，温度仍按配置发送
      const options: Record<string, number> = { temperature: Number.isFinite(profile.temperature) ? Math.max(0, Math.min(2, profile.temperature)) : 0.7 }
      if (profile.topK > 0) options.top_k = profile.topK
      if (maxTokens > 0) options.num_predict = maxTokens
      body.options = options
      const res = await requestWithTimeout(`${profile.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, opts.timeoutMs ?? (opts.onToken ? LLM_STREAM_TIMEOUT_MS : LLM_REQUEST_TIMEOUT_MS), opts.signal)
      if (!res.ok) throw new Error(`LLM 请求失败 (${res.status})：${await readErrorBody(res)}`)
      if (opts.onToken) return readProviderStream(res, 'ollama', opts.onToken, opts.signal)
      const data = await readBoundedJson(res)
      if (typeof data.message?.content !== 'string' || !data.message.content.trim()) throw new Error('模型返回了空响应')
      return { content: data.message.content, truncated: data.done_reason === 'length' }
    }

    if (profile.provider === 'anthropic') {
      const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
      const chatMessages = messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role, content: m.content }))
      while (chatMessages.length > 0 && chatMessages[0].role === 'assistant') chatMessages.shift()

      const body: Record<string, unknown> = {
        model: profile.model,
        // 必填字段，占位值在下面的循环里覆盖（不限制时退到兜底上限，不能省略）
        max_tokens: CAPPED_MAX_TOKENS_DEFAULT,
        messages: chatMessages,
        temperature: Math.min(profile.temperature, 1),
      }
      if (system) body.system = system
      if (profile.topK > 0) body.top_k = profile.topK
      if (opts.onToken) body.stream = true

      const ceilingKey = `${profile.baseUrl}|${profile.model}`
      let requested = maxTokens > 0
        ? maxTokens
        : anthropicTokenCeilings.get(ceilingKey) ?? CAPPED_MAX_TOKENS_DEFAULT
      let res: Response
      for (;;) {
        body.max_tokens = requested
        res = await requestWithTimeout(`${profile.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': profile.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
        }, opts.timeoutMs ?? (opts.onToken ? LLM_STREAM_TIMEOUT_MS : LLM_REQUEST_TIMEOUT_MS), opts.signal)
        if (res.ok) break
        const detail = await readErrorBody(res)
        // 兜底上限被模型上限拒掉时降级重试：老 Claude（claude-3-opus / haiku）只接受 4096，
        // 而「不限制」的用户并不会在意 8192 与 4096 的差别，报错卡才是真问题。
        // 只在自动兜底路径上降级——用户显式设的上限照旧原样报错，不替他改配置。
        const downgradable = maxTokens === UNLIMITED_MAX_TOKENS
          && res.status === 400
          && requested > ANTHROPIC_LEGACY_MAX_TOKENS
          && /max_?tokens?/i.test(detail)
        if (!downgradable) throw new Error(`LLM 请求失败 (${res.status})：${detail}`)
        requested = ANTHROPIC_LEGACY_MAX_TOKENS
        anthropicTokenCeilings.set(ceilingKey, ANTHROPIC_LEGACY_MAX_TOKENS)
      }
      if (opts.onToken) return readProviderStream(res, 'anthropic', opts.onToken, opts.signal)
      const data = await readBoundedJson(res)
      const content = data.content?.[0]?.text
      if (typeof content !== 'string' || !content.trim()) throw new Error('模型返回了空响应')
      return { content, truncated: data.stop_reason === 'max_tokens' }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${profile.apiKey}`,
    }
    const body: Record<string, unknown> = {
      model: profile.model,
      messages,
      // 温度与输出上限按模型代次决定发不发、发哪个字段名（见 generationParams）
      ...generationParams(profile.model, maxTokens, profile.temperature),
      ...(opts.onToken ? { stream: true } : {}),
    }

    const res = await requestWithTimeout(`${profile.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, opts.timeoutMs ?? (opts.onToken ? LLM_STREAM_TIMEOUT_MS : LLM_REQUEST_TIMEOUT_MS), opts.signal)
    if (!res.ok) throw new Error(`LLM 请求失败 (${res.status})：${await readErrorBody(res)}`)
    if (opts.onToken) return readProviderStream(res, 'openai', opts.onToken, opts.signal)
    const data = await readBoundedJson(res)
    const content = data.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) throw new Error('模型返回了空响应')
    return { content, truncated: data.choices?.[0]?.finish_reason === 'length' }
  }

  async function requestCompletion(
    messages: { role: string; content: string }[],
    profileOrId?: string | LLMProfile,
    opts: { onToken?: (token: string) => void; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ content: string; truncated: boolean }> {
    try {
      const result = await requestCompletionRaw(messages, profileOrId, opts)
      if (opts.signal?.aborted) throw new RunCancelledError()
      return result
    }
    catch (error) {
      if (opts.signal?.aborted) throw new RunCancelledError()
      const message = error instanceof Error ? error.message : String(error)
      const name = error instanceof Error ? error.name : ''
      if (name === 'AbortError' || name === 'TimeoutError' || /The user aborted a request/i.test(message)) {
        throw new Error('请求超时，请检查网络后重试')
      }
      throw error
    }
  }

  /** 只要文本的调用路径（索引、标题、查询改写等）继续走这个薄包装。 */
  async function callLLM(
    messages: { role: string; content: string }[],
    profileOrId?: string | LLMProfile,
    signal?: AbortSignal,
  ): Promise<string> {
    return (await requestCompletion(messages, profileOrId, { signal })).content
  }

  /**
   * 探测 provider 连通性并尽量拉取模型列表（配置弹窗的「测试连接」「获取模型列表」共用）。
   * 不走对话请求、不消耗 token；超时/安全校验复用 requestWithTimeout。
   */
  async function probeLlmProvider(
    input: { provider: LLMProfile['provider']; baseUrl: string; apiKey: string },
  ): Promise<LlmProbeResult> {
    const base = input.baseUrl.trim().replace(/\/+$/, '')
    const url = input.provider === 'ollama' ? `${base}/api/tags`
      : input.provider === 'anthropic' ? `${base}/v1/models`
      : `${base}/models`
    const headers: Record<string, string> = input.provider === 'anthropic'
      ? { 'x-api-key': input.apiKey.trim(), 'anthropic-version': '2023-06-01' }
      : input.provider === 'openai'
        ? { Authorization: `Bearer ${input.apiKey.trim()}` }
        : {}
    try {
      const res = await requestWithTimeout(url, { method: 'GET', headers }, LLM_REQUEST_TIMEOUT_MS)
      if (res.ok) {
        const data = await readBoundedJson(res)
        const raw = input.provider === 'ollama' ? data.models : data.data
        const ids = (Array.isArray(raw) ? raw : [])
          .map((entry: { id?: unknown; name?: unknown }) => input.provider === 'ollama' ? entry.name : entry.id)
          .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        const models = [...new Set(ids)].sort((a, b) => a.localeCompare(b))
        return { ok: true, reachable: true, models, message: `连接成功，可用模型 ${models.length} 个` }
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, reachable: true, models: [], message: `API Key 无效或无权限 (${res.status})` }
      }
      if (res.status === 404) {
        return { ok: false, reachable: true, models: [], message: '服务可达，但未提供模型列表接口，可手动输入模型名' }
      }
      return { ok: false, reachable: true, models: [], message: `LLM 请求失败 (${res.status})：${await readErrorBody(res)}` }
    }
    catch (error) {
      return { ok: false, reachable: false, models: [], message: error instanceof Error ? error.message : String(error) }
    }
  }

  // ---------- SAG2 indexes ----------

  /** @deprecated Kept for callers of the previous store API. SAG2 leaves it idle. */
  const vectorModelState = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle')
  const sag2Store = createSag2Store()
  const retrievalContextChars = ref(120_000)
  async function setRetrievalContextChars(value: number) {
    if (!Number.isInteger(value) || value < 4000 || value > 1_000_000) throw new Error('参考内容上限应为 4,000–1,000,000 字符')
    await window.db.settings.set('ek5_context_chars', value)
    retrievalContextChars.value = value
  }
  async function indexPaper(documentId: string, _opts: IndexPaperOptions = {}): Promise<void> {
    await requirePdfDocument(documentId)
    indexingPapers.value.add(documentId)
    try {
      await sag2Store.load(documentId)
      indexedPapers.value.add(documentId)
    } finally { indexingPapers.value.delete(documentId) }
  }
  async function rebuildAllIndexes() {
    let rebuilt = 0
    const errors: string[] = []
    const documents = useDocumentStore()
    await documents.init()
    for (const paper of documents.pdfDocuments) {
      indexingPapers.value.add(paper.id)
      try {
        await sag2Store.load(paper.id, true)
        indexedPapers.value.add(paper.id)
        rebuilt++
      } catch (e) {
        errors.push(`${paper.title}: ${errorMessageOf(e)}`)
      } finally {
        indexingPapers.value.delete(paper.id)
      }
    }
    return { rebuilt, errors }
  }

  // ---------- Semantic Tree (Stage C) ----------

  /**
   * 建树配置（§10.3）。指纹与实际传给 buildEvidenceBlocks / buildSemanticTree 的
   * 参数取自同一个对象，避免「改了参数但指纹没跟上」的静默失效。
   */
  const TREE_BUILD_CONFIG = {
    evidence: DEFAULT_EVIDENCE_OPTIONS,
    maxInputChars: DEFAULT_MAX_INPUT_CHARS,
  } as const

  /** 模型身份（含端点）：同名模型换端点未必是同一个模型，端点必须进指纹。 */
  function modelIdentity(profile: LLMProfile): string {
    return `${profile.provider}:${profile.model}@${profile.baseUrl}`
  }

  /** 建树配置指纹。传入 profile 快照而非实时读取，调用方才能保证「建树用的配置」与「指纹」是同一份。 */
  function semanticTreeConfig(profile: LLMProfile): SemanticTreeBuildConfig {
    return {
      schemaVersion: SEMANTIC_TREE_SCHEMA_VERSION,
      promptVersion: SEMANTIC_TREE_PROMPT_VERSION,
      evidence: TREE_BUILD_CONFIG.evidence,
      maxInputChars: TREE_BUILD_CONFIG.maxInputChars,
      model: modelIdentity(profile),
    }
  }

  /** 「现在」这一份索引配置对应的建树指纹（每条路径都按它判断新旧）。 */
  function currentTreeConfigHash(): string {
    return semanticTreeConfigHash(semanticTreeConfig(indexProfile.value))
  }

  /**
   * 按当前建树配置重新统计可用语义树。索引模型或端点一换，旧树在
   * `parseTreeRecord` 处就会被拒，这个集合必须跟着变——否则设置页会继续
   * 显示一批其实已经用不上的树（§10.3）。
   *
   * 刷新是异步的，而配置可以被连续切换，因此用代次 + 返回后复核配置双重把关：
   * 只有「最后一次发起」且「配置至今没再变」的结果才允许落地。
   */
  async function refreshTreeReadyPapers(): Promise<void> {
    const token = ++treeReadyToken
    const configHash = currentTreeConfigHash()
    const ids = await window.db.tree.list({
      schemaVersion: SEMANTIC_TREE_SCHEMA_VERSION,
      buildConfigHash: configHash,
    })
    if (token !== treeReadyToken || configHash !== currentTreeConfigHash()) return
    treeReadyPapers.value = new Set(ids)
  }

  /**
   * 标记某篇已有可用语义树。`configHash` 是这棵树实际所属的配置：
   * 建树期间用户可能已经切换索引配置，那这棵树就属于旧配置，
   * 不能计入当前配置的就绪集合（否则设置页又显示一份用不上的数量）。
   */
  function markTreeReady(documentId: string, configHash: string): void {
    if (configHash !== currentTreeConfigHash()) return
    treeReadyPapers.value = new Set([...treeReadyPapers.value, documentId])
  }

  /**
   * 把持久化记录还原成可用索引。内容不可信：schema 过期、构建配置指纹不匹配、
   * 块为空、树结构非法一律返回 undefined，由调用方回落平面检索（§9 / §13）。
   *
   * `expectedConfigHash` 由调用方给出，两条路径的判断标准不同：
   * 复用判断比的是**本次建树的配置快照**（记录只要对这个快照有效就该复用），
   * 检索载入比的是**当前配置**（配置变过的树一律不许参与回答）。
   * 若在这里统一读实时 profile，`tree.get` 等待期间切换配置会把一份
   * 对快照完全匹配的有效缓存误判为失效，白白重建。
   */
  function parseTreeRecord(
    record: PaperTreeRecord,
    expectedConfigHash: string,
  ): SemanticPaperIndex | undefined {
    try {
      if (record.schemaVersion !== SEMANTIC_TREE_SCHEMA_VERSION) return undefined
      if (record.buildConfigHash !== expectedConfigHash) return undefined
      const blocks = JSON.parse(record.blocksJson)
      if (!Array.isArray(blocks) || blocks.length === 0) return undefined
      // schema v2 的块必须带精确逐页分区：缺件或拼不回原文一律整树作废（§13）
      if (!blocks.every(hasExactPagePartition)) return undefined
      // 坏树整体作废而非局部修补
      const validation = validateSemanticTree(JSON.parse(record.treeJson), blocks)
      if (!validation.ok || !validation.tree) return undefined
      return { tree: validation.tree, blocks }
    } catch {
      return undefined
    }
  }

  /**
   * 后台构建单篇论文的轻量语义树（§8.2）。
   *
   * 每篇论文恰好一次 LLM 调用；任何失败都带原因返回并保持平面路径可用，
   * 不写入半成品树。原文指纹与构建配置指纹都未变、且记录内容校验通过时
   * 直接复用已存树（§10.3）；`force` 无条件重建。
   */
  async function buildPaperTree(
    documentId: string,
    providedPages?: string[],
    opts: { force?: boolean } = {},
  ): Promise<TreeBuildOutcome> {
    try { await requirePdfDocument(documentId) } catch { return { ok: false, reason: '此功能仅支持 PDF 文档' } }
    if (!treeEnabled.value) return { ok: false, reason: '语义树总开关已关闭' }
    if (treeIndexingPapers.value.has(documentId)) return { ok: false, reason: '该论文正在建树中' }
    treeIndexingPapers.value.add(documentId)
    // 递增代次：内容变更后旧任务的结果会被丢弃，避免写入过期树
    const token = (treeBuildTokens.get(documentId) ?? 0) + 1
    treeBuildTokens.set(documentId, token)

    try {
      // 建树是一条含 await 的长流程，期间用户可能切换索引配置。开始时一次性快照，
      // 后续指纹、LLM 调用与落库元数据全部取自这一份——否则会出现
      // 「用模型 B 建树，却按模型 A 的指纹保存」，以后切回 A 会错误复用这棵树。
      const buildProfile: LLMProfile = { ...indexProfile.value }
      const configHash = semanticTreeConfigHash(semanticTreeConfig(buildProfile))

      let pages = providedPages
      if (!pages) {
        const stored = await window.db.index.get(documentId)
        // 没有平面索引就没有可靠原文，不做无根据的建树
        if (!stored) return { ok: false, reason: '缺少可用原文（请先建立索引）' }
        pages = JSON.parse(stored.pagesJson)
      }
      if (!Array.isArray(pages) || pages.length === 0) {
        return { ok: false, reason: '缺少可用原文（请先建立索引）' }
      }

      const sourceHash = hashTreeSource(JSON.stringify(pages))
      // 缓存键必须同时覆盖原文与构建配置：只比内容指纹会让提示词/模型/分块的
      // 变更永远不生效，同一篇论文一直复用提示词时代产出的旧树（§10.3）
      const existing = opts.force ? null : await window.db.tree.get(documentId)
      if (existing && existing.sourceHash === sourceHash && existing.buildConfigHash === configHash) {
        // 键相同不等于内容可用：损坏的记录当作没有树，走重建（§13 不猜测修复）
        if (parseTreeRecord(existing, configHash)) {
          markTreeReady(documentId, configHash)
          return { ok: false, reason: '已有可复用的语义树' }
        }
      }

      // 没配模型就不必发这一次注定失败的请求：直接给出可执行的原因（#13）。
      // 本地端点（LM Studio / vLLM 等）免 Key，照常请求，真失败由 treeFailureReason 归类。
      if (buildProfile.provider !== 'ollama' && !buildProfile.apiKey.trim() && !isLocalEndpoint(buildProfile.baseUrl)) {
        return { ok: false, reason: '未配置模型（请在设置中填写 API Key）' }
      }

      const blocks = buildEvidenceBlocks(pages, TREE_BUILD_CONFIG.evidence)
      const llmFn = (prompt: string) =>
        callLLM([{ role: 'user', content: prompt }], buildProfile)
      const { tree, meta } = await buildSemanticTree(blocks, llmFn, {
        maxInputChars: TREE_BUILD_CONFIG.maxInputChars,
      })

      // 期间发生了重新建树，本次结果已过期
      if (treeBuildTokens.get(documentId) !== token) {
        return { ok: false, reason: '建树任务已被更新的任务取代' }
      }

      await window.db.tree.set(documentId, {
        treeJson: JSON.stringify(tree),
        blocksJson: JSON.stringify(blocks),
        schemaVersion: tree.schemaVersion,
        promptVersion: tree.promptVersion,
        buildModel: buildProfile.model,
        sourceHash,
        buildConfigHash: configHash,
        inputTokens: meta.inputTokens,
        outputTokens: meta.outputTokens,
        buildLatencyMs: meta.latencyMs,
      })
      markTreeReady(documentId, configHash)
      return { ok: true }
    } catch (error) {
      // 建树是可选的增强：失败即降级，不向导入/提问路径抛错
      return { ok: false, reason: treeFailureReason(error) }
    } finally {
      treeIndexingPapers.value.delete(documentId)
    }
  }

  /**
   * 载入已持久化的语义树，供检索使用。
   * 任何一步不对（无记录、schema 变更、结构非法）都返回 undefined，
   * 由调用方回落到平面检索（§9）。
   */
  async function loadSemanticIndex(documentId: string): Promise<SemanticPaperIndex | undefined> {
    if (!treeEnabled.value) return undefined
    try {
      const record = await window.db.tree.get(documentId)
      // 构建配置变过的树在这里就被判为不可用，不会带着旧提示词/旧模型的树继续答题
      return record ? parseTreeRecord(record, currentTreeConfigHash()) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 旧语义树维护接口，仅用于兼容旧数据；不参与当前问答。
   * 缓存键已覆盖构建配置，这里服务的是「配置没变但就是想换一棵树」：
   * 只重建树（每篇一次调用），不必连带重跑成本更高的平面索引。逐篇串行，避免同时打出 N 个请求。
   * 失败篇数之外还回收首个可展示的原因，否则设置页只能报「失败」而说不出为什么（#13）。
   */
  async function rebuildAllTrees(): Promise<TreeRebuildSummary> {
    const summary: TreeRebuildSummary = { attempted: 0, rebuilt: 0, failed: 0, skipped: 0 }
    for (const documentId of await window.db.index.list()) {
      if (!treeEnabled.value || treeIndexingPapers.value.has(documentId)) {
        summary.skipped++
        continue
      }
      summary.attempted++
      const outcome = await buildPaperTree(documentId, undefined, { force: true })
      if (outcome.ok) summary.rebuilt++
      else {
        summary.failed++
        if (!summary.firstReason && outcome.reason) summary.firstReason = outcome.reason
      }
    }
    return summary
  }

  // ---------- Conversation CRUD ----------

  async function newConversation(title: string, documentIds: string[]): Promise<Conversation> {
    await Promise.all(documentIds.map(requirePdfDocument))
    const conv: Conversation = { id: crypto.randomUUID(), title, documentIds, messages: [], createdAt: Date.now() }
    await window.db.chat.createConversation({ id: conv.id, title, documentIds, createdAt: conv.createdAt })
    conversations.value.unshift(conv)
    return conv
  }

  async function addMessage(
    convId: string,
    role: 'user' | 'assistant',
    content: string,
    sources?: SourceRef[],
    extra?: { error?: string; truncated?: boolean; context?: string; runId?: string; runStatus?: ChatRunStatus },
  ): Promise<Message | undefined> {
    const conv = conversations.value.find(c => c.id === convId)
    if (!conv) return
    if (role === 'assistant' && !content.trim() && !extra?.error && extra?.runStatus !== 'preparing') throw new Error('拒绝写入空回答')
    const msg: Message = { id: crypto.randomUUID(), role, content, sources, timestamp: Date.now(), ...extra }
    if (role === 'assistant' && !sources?.length) msg.context ??= paperQaContext(conv.documentIds)
    conv.messages.push(msg)
    try {
      await window.db.chat.addMessage({
        id: msg.id, conversationId: convId, role, content,
        sources: sources ?? [], timestamp: msg.timestamp,
        error: extra?.error, truncated: extra?.truncated, context: msg.context,
        runId: extra?.runId, runStatus: extra?.runStatus,
      })
    } catch (error) {
      const index = conv.messages.findIndex(item => item.id === msg.id)
      if (index !== -1) conv.messages.splice(index, 1)
      throw error
    }
    return conv.messages[conv.messages.length - 1]
  }

  async function updateMessage(
    convId: string,
    messageId: string,
    patch: { content?: string; sources?: SourceRef[]; error?: string; truncated?: boolean; context?: string; runId?: string; runStatus?: ChatRunStatus },
  ) {
    const conv = conversations.value.find(c => c.id === convId)
    const msg = conv?.messages.find(m => m.id === messageId)
    if (!conv || !msg) return
    Object.assign(msg, patch)
    await window.db.chat.updateMessage(messageId, patch)
  }

  function queueRunPatch(run: ActiveChatRun, patch: Parameters<typeof updateMessage>[2]): Promise<void> {
    if (activeChatRuns.get(run.conversationId)?.id !== run.id) return Promise.resolve()
    Object.assign(run.assistant, patch)
    // A failed partial write must not prevent the terminal status from being saved.
    run.writes = run.writes.catch(() => {}).then(() => {
      if (activeChatRuns.get(run.conversationId)?.id === run.id) return window.db.chat.updateMessage(run.assistant.id, patch)
    })
    return run.writes
  }

  function persistRunContent(run: ActiveChatRun): Promise<void> {
    if (run.flushTimer) clearTimeout(run.flushTimer)
    run.flushTimer = undefined
    const content = run.assistant.content
    if (content === run.lastSavedContent) return run.writes.catch(() => {})
    run.lastSavedContent = content
    return queueRunPatch(run, { content })
  }

  function scheduleRunContentSave(run: ActiveChatRun) {
    if (run.flushTimer) return
    run.flushTimer = setTimeout(() => {
      void persistRunContent(run).catch(error => {
        run.writeError = error
        run.controller.abort()
      })
    }, 350)
  }

  async function beginChatRun(
    conversationId: string,
    documentIds: readonly string[],
    profile: Readonly<LLMProfile>,
    context?: string,
    existing?: Message,
  ): Promise<ActiveChatRun> {
    if (!context && documentIds.length) await loadSag2DecisionSetting()
    if (activeChatRuns.has(conversationId)) throw new Error('这段对话正在生成回答，请先停止当前任务')
    const id = crypto.randomUUID()
    const sag2Decision = { config: { ...sag2DecisionConfig.value }, status: sag2DecisionStatus.value }
    const scope = paperQaContext(documentIds)
    const assistant = existing ?? await addMessage(conversationId, 'assistant', '', undefined, {
      runId: id, runStatus: 'preparing', context: scope,
    })
    if (!assistant) throw new Error('无法创建回答')
    const run: ActiveChatRun = {
      id, conversationId, documentIds, profile, assistant, controller: new AbortController(), requestedStop: false, sag2Decision,
      lastSavedContent: assistant.content, writes: Promise.resolve(),
    }
    activeChatRuns.set(conversationId, run)
    if (existing) {
      const previous = {
        runId: assistant.runId, runStatus: assistant.runStatus,
        error: assistant.error, truncated: assistant.truncated, context: assistant.context,
      }
      try {
        await queueRunPatch(run, { runId: id, runStatus: 'preparing', error: '', truncated: false, context: scope })
      } catch (error) {
        Object.assign(assistant, previous)
        activeChatRuns.delete(conversationId)
        throw error
      }
    }
    return run
  }

  async function finishChatRun(run: ActiveChatRun, status: Extract<ChatRunStatus, 'failed' | 'cancelled'>, error: unknown) {
    await persistRunContent(run)
    await queueRunPatch(run, {
      content: run.assistant.content,
      runStatus: status,
      error: status === 'failed' ? errorMessageOf(error) : '',
    })
    run.assistant.streaming = false
  }

  async function stopConversationRun(convId: string): Promise<boolean> {
    const run = activeChatRuns.get(convId)
    if (!run) return false
    run.requestedStop = true
    run.controller.abort()
    return true
  }

  async function removeConversation(id: string) {
    await window.db.chat.removeConversation(id)
    conversations.value = conversations.value.filter(c => c.id !== id)
    draftStore.remove(id)
  }

  /** 丢弃「已创建但从未发问」的空会话（#15）。 */
  async function discardEmptyConversation(id: string) {
    const conv = conversations.value.find(c => c.id === id)
    if (!conv || conv.messages.length > 0 || draftStore.hasDraft(id) || draftStore.sending.has(id)) return
    await removeConversation(id)
  }

  async function syncDocumentIds(convId: string, documentIds: string[]) {
    await Promise.all(documentIds.map(requirePdfDocument))
    const conv = conversations.value.find(c => c.id === convId)
    if (!conv) return
    conv.documentIds = [...documentIds]
    await window.db.chat.updateConversation(convId, { documentIds })
  }

  async function autoTitleConversation(convId: string, profile = snapshotLlmProfile(chatProfile.value)): Promise<void> {
    // 返回问答页时会尝试补全标题，不能抢在首轮回答或其标题请求前改用新模型。
    if (startingChatRuns.has(convId) || activeChatRuns.has(convId) || titlingConversations.has(convId)) return
    const conversation = conversations.value.find(c => c.id === convId)
    if (!conversation || !isUntitledConversation(conversation.title)) return

    const firstUserMessage = conversation.messages.find(message => message.role === 'user')
    const firstAssistantMessage = conversation.messages.find(message => message.role === 'assistant')
    if (!firstUserMessage || !firstAssistantMessage) return

    titlingConversations.add(convId)
    try {
      const generatedTitle = normalizeConversationTitle(await callLLM([
        {
          role: 'system',
          content: '根据首轮对话生成一个准确、简洁的中文会话标题。只返回标题本身，不要引号、前缀或句号；不超过 24 个字符。',
        },
        {
          role: 'user',
          content: `用户提问：${firstUserMessage.content.slice(0, 800)}\n\n助手回答：${compactSourceLinks(firstAssistantMessage.content).slice(0, 1200)}`,
        },
      ], profile))
      const latestConversation = conversations.value.find(c => c.id === convId)
      if (!generatedTitle || !latestConversation || !isUntitledConversation(latestConversation.title)) return

      latestConversation.title = generatedTitle
      await window.db.chat.updateConversation(convId, { title: generatedTitle })
    } catch {
      // 标题只是辅助信息，模型不可用时保留“新对话”即可。
    } finally {
      titlingConversations.delete(convId)
    }
  }

  async function verifyPaperAbstractCache(saved: PaperAbstractReport): Promise<PaperAbstractReport | null> {
    const { documentId } = saved
    const native = await window.db.documentSummary.get('paper', documentId, 'report')
    // Historical Docling reports have no native version record and remain readable.
    if (!native) return saved
    const file = await window.db.document.readPdfSource(documentId)
    if (!file || await hashVisualSource(file) !== native.sourceHash) return null
    try {
      const report = JSON.parse(native.payload)
      return typeof report.content === 'string' && typeof report.truncated === 'boolean'
        ? { ...saved, content: report.content, truncated: report.truncated } : null
    } catch { return null }
  }

  // ---------- Standalone Paper Summary ----------

  async function generatePaperAbstract(documentId: string, force = false): Promise<PaperAbstractReport> {
    const ongoing = paperAbstractJobs.get(documentId)
    if (ongoing) return ongoing
    const profile = snapshotLlmProfile(chatProfile.value)
    const controller = new AbortController()
    paperAbstractControllers.set(documentId, controller)
    const signal = controller.signal
    const progressKey = `paper-abstract:${documentId}`
    paperAbstractStates.value[documentId] = {
      generating: true,
      target: summaryModelLabel(profile),
      report: paperAbstractStates.value[documentId]?.report ?? null,
      error: '',
    }
    const state = paperAbstractStates.value[documentId]
    const task = (async () => {
      try {
        const paper = await awaitOrCancel(requirePdfDocument(documentId), signal)
        const saved = await awaitOrCancel(window.db.paperAbstract.get(documentId), signal)
        throwIfCancelled(signal)
        state.report = saved ?? state.report
        const profileError = parsedSummaryProfileError(profile)
        // 完整缓存可离线阅读。重新生成或续写时先检查模型，避免无效请求读取 PDF。
        let previous = ''
        if (saved && !force && (!saved.truncated || !profileError)) {
          const cached = await awaitOrCancel(verifyPaperAbstractCache(saved), signal)
          throwIfCancelled(signal)
          state.report = cached
          if (cached && !cached.truncated) return cached
          previous = cached?.content ?? ''
        }
        if (profileError) throw new Error(profileError)
        const title = paper.title || documentId
        abstractProgress.value[progressKey] = '准备正文、图表与公式'
        const visual = await awaitOrCancel(useVisualSummaryStore().generatePaper(documentId, profile, force, previous), signal)
        throwIfCancelled(signal)
        const sources = [...new Map([...(previous ? saved?.sources ?? [] : []), { label: title, documentId }]
          .map(source => [`${source.documentId}:${source.startPage}:${source.label}`, source])).values()]
        const report = await awaitOrCancel(window.db.paperAbstract.save({
          documentId,
          content: visual.content,
          sources,
          truncated: visual.truncated,
        }), signal)
        throwIfCancelled(signal)
        state.report = report
        return report
      } catch (cause) {
        state.error = cause instanceof Error ? cause.message : '摘要生成失败，请重试'
        throw cause
      } finally {
        delete abstractProgress.value[progressKey]
        state.generating = false
      }
    })()
    paperAbstractJobs.set(documentId, task)
    try { return await task } finally {
      if (paperAbstractJobs.get(documentId) === task) paperAbstractJobs.delete(documentId)
      if (paperAbstractControllers.get(documentId) === controller) paperAbstractControllers.delete(documentId)
    }
  }

  function stopPaperAbstract(documentId: string) {
    paperAbstractControllers.get(documentId)?.abort()
    useVisualSummaryStore().cancel('paper', documentId)
    const state = paperAbstractStates.value[documentId]
    if (state) state.error = '任务已取消'
  }

  // ---------- Send Message (RAG 3-call pipeline) ----------

  async function collectIndexedPapers(scope: { documentIds: readonly string[] }, signal?: AbortSignal): Promise<{ papers: IndexedPaper[]; documentIds: string[] }> {
    const documentIds = [...scope.documentIds]
    const validation = Promise.all(documentIds.map(requirePdfDocument))
    if (signal) await awaitOrCancel(validation, signal)
    else await validation
    const papers: IndexedPaper[] = []
    const documents = useDocumentStore()
    if (signal) await awaitOrCancel(documents.init(), signal)
    else await documents.init()
    const records = documents.pdfDocuments
    for (const documentId of documentIds) {
      signal && throwIfCancelled(signal)
      indexingPapers.value.add(documentId)
      try {
        const { index, pages } = signal
          ? await awaitOrCancel(sag2Store.load(documentId), signal)
          : await sag2Store.load(documentId)
        indexedPapers.value.add(documentId)
        papers.push({
          documentId,
          sag2: index,
          pages,
          paperLabel: records.find(p => p.id === documentId)?.title ?? documentId,
          tree: { nodeId: 'root', title: '', summary: '', startPage: 0, endPage: pages.length - 1, nodes: [] },
        })
      } catch (e) {
        throw new Error(`${records.find(p => p.id === documentId)?.title ?? documentId}：${errorMessageOf(e)}`)
      } finally { indexingPapers.value.delete(documentId) }
    }
    signal && throwIfCancelled(signal)
    return { papers, documentIds }
  }

  function errorMessageOf(error: unknown): string {
    return error instanceof Error ? error.message : '未知错误'
  }

  function retrievalSourceRefs(retrievals: RagRetrievalStage['retrievals'], papers: IndexedPaper[]): SourceRef[] {
    const refs = retrievals.flatMap((retrieval, i) => retrieval.sources.map((label, j) => {
      const node = retrieval.selected[j]
      const documentId = papers[i]?.documentId
      return node && documentId
        ? { label, documentId, startPage: node.startPage, endPage: node.endPage }
        : { label }
    }))
    return dedupeSourceRefs(refs)
  }

  async function streamReply(
    run: ActiveChatRun,
    messages: Parameters<typeof requestCompletion>[0],
    citations?: ReadonlyMap<string, SentenceCitation>,
    previous = '',
  ) {
    const signal = run.controller.signal
    throwIfCancelled(signal)
    run.assistant.streaming = true
    await queueRunPatch(run, { runStatus: 'streaming' })
    let raw = ''
    return requestCompletion(messages, run.profile, {
      signal,
      onToken: token => {
        if (signal.aborted) return
        raw += token
        run.assistant.content = renderAnswer(raw, citations, 'streaming', previous)
        scheduleRunContentSave(run)
      },
    })
  }

  async function retrieveChatContext(
    run: ActiveChatRun,
    query: string,
    history: ChatTurn[],
    context?: string,
  ) {
    const signal = run.controller.signal
    const needsPaperRetrieval = !context && run.documentIds.length > 0
    const { config, status } = run.sag2Decision
    if (needsPaperRetrieval && status === 'invalid') throw new Error('JEV 决策配置损坏，请在论文检索设置中重新保存。')
    if (needsPaperRetrieval && status === 'missing-key') throw new Error('请在论文检索设置中填写 JEV API Key。')
    const systemOne = needsPaperRetrieval && config.mode === 'jev' ? createSystemOneDecision(config, { signal }) : undefined
    if (!needsPaperRetrieval) await awaitOrCancel(Promise.all(run.documentIds.map(requirePdfDocument)), signal)
    const papers = needsPaperRetrieval ? (await collectIndexedPapers(run, signal)).papers : []
    const retrieval = await awaitOrCancel(retrieveRagContext(
      papers,
      query,
      history,
      prompt => callLLM([{ role: 'user', content: prompt }], run.profile, signal),
      { externalContext: context, retrievalMode: 'sag2', maxContextChars: retrievalContextChars.value },
      { systemOne },
    ), signal)
    return { retrieval, papers }
  }

  async function generateReply(
    run: ActiveChatRun,
    question: Message,
    history: ChatTurn[],
  ): Promise<{ answer: string; sources: SourceRef[]; truncated: boolean }> {
    const signal = run.controller.signal
    const { retrieval, papers } = await retrieveChatContext(run, question.content, history, question.context)
    let truncated = false
    const { answer } = await awaitOrCancel(generateRagAnswer(retrieval, question.content, history, async messages => {
      const outcome = await streamReply(run, messages, retrieval.sentenceCitations)
      truncated = outcome.truncated
      return outcome.content
    }, run.profile.systemPrompt), signal)
    throwIfCancelled(signal)
    return { answer, sources: retrievalSourceRefs(retrieval.retrievals, papers), truncated }
  }

  async function settleChatRun(
    run: ActiveChatRun,
    work: () => Promise<{ answer: string; sources?: SourceRef[]; truncated: boolean }>,
  ): Promise<string> {
    try {
      const result = await work()
      throwIfCancelled(run.controller.signal)
      await persistRunContent(run)
      await queueRunPatch(run, {
        content: result.answer,
        sources: result.sources?.length ? result.sources : undefined,
        error: '',
        truncated: result.truncated,
        runStatus: 'completed',
      })
      return result.answer
    } catch (error) {
      const failure = run.writeError ?? error
      await finishChatRun(run, run.requestedStop ? 'cancelled' : 'failed', failure)
      if (run.requestedStop) return run.assistant.content
      throw failure
    } finally {
      if (run.flushTimer) clearTimeout(run.flushTimer)
      run.assistant.streaming = false
      if (activeChatRuns.get(run.conversationId)?.id === run.id) activeChatRuns.delete(run.conversationId)
    }
  }

  async function sendMessage(convId: string, userMessage: string, context?: string, onUserMessageSaved?: () => void): Promise<string> {
    const conv = conversations.value.find(c => c.id === convId)
    if (!conv) throw new Error('Conversation not found')
    if (activeChatRuns.has(convId) || startingChatRuns.has(convId)) throw new Error('这段对话正在生成回答，请先停止当前任务')
    if (isLegacyAbstractContext(context)) throw new Error(LEGACY_ABSTRACT_NOTICE)

    const profile = snapshotLlmProfile(chatProfile.value)
    const documentIds = [...conv.documentIds]
    const history = conv.messages.slice()
    let answer: string
    startingChatRuns.add(convId)
    try {
      await Promise.all(documentIds.map(requirePdfDocument))
      const saved = await addMessage(convId, 'user', userMessage, undefined, context ? { context } : undefined)
      if (!saved) throw new Error('无法保存提问')
      onUserMessageSaved?.()
      const run = await beginChatRun(convId, documentIds, profile, context)
      answer = await settleChatRun(run, () => generateReply(run, saved, history))
    } finally { startingChatRuns.delete(convId) }
    if (conv.messages.at(-1)?.runStatus === 'completed') void autoTitleConversation(convId, profile)
    return answer
  }

  async function beginReplay(convId: string, messageId: string) {
    const conv = conversations.value.find(c => c.id === convId)
    if (!conv) return
    const index = conv.messages.findIndex(m => m.id === messageId && m.role === 'assistant')
    if (index === -1) return
    const questionIndex = conv.messages.findLastIndex((m, i) => i < index && m.role === 'user')
    const question = conv.messages[questionIndex]
    const target = conv.messages[index]
    if (!question) return
    if (activeChatRuns.has(convId) || startingChatRuns.has(convId)) throw new Error('这段对话正在生成回答，请先停止当前任务')

    const documentIds = replayDocumentIds(question, target, conv.documentIds.length > 0)
    const profile = snapshotLlmProfile(chatProfile.value)
    const history = conv.messages.slice(0, questionIndex)
    startingChatRuns.add(convId)
    try {
      // 先检查原范围的每一篇论文，失败时保留原回答、错误和截断标记。
      await Promise.all(documentIds.map(async id => {
        try {
          await requirePdfDocument(id)
        } catch (cause) {
          throw new Error(`原问题关联的论文（${id}）已被删除或无法读取，请重新选择论文后提问。`, { cause })
        }
      }))
      const run = await beginChatRun(convId, documentIds, profile, question.context, target)
      return { run, question, history }
    } finally {
      startingChatRuns.delete(convId)
    }
  }

  async function retryMessage(convId: string, messageId: string): Promise<void> {
    const replay = await beginReplay(convId, messageId)
    if (!replay) return
    const { run, question, history } = replay
    await settleChatRun(run, () => generateReply(run, question, history))
  }

  /** 「继续」：对截断的回答就地续写（#3）。检索按原问题重跑，生成时把已输出部分作为上文。 */
  async function continueMessage(convId: string, messageId: string): Promise<void> {
    const replay = await beginReplay(convId, messageId)
    if (!replay) return
    const { run, question, history } = replay
    await settleChatRun(run, async () => {
      const signal = run.controller.signal
      const target = run.assistant
      const previous = target.content
      // 模型输入只保留引用标签，流式渲染和最终落库始终接在完整的原回答之后。
      const priorTurns = [...history, question, target]
      const { retrieval, papers } = await retrieveChatContext(run, question.content, priorTurns, question.context)
      throwIfCancelled(signal)
      const messages = buildAnswerMessages(
        retrieval.context,
        '请接着上一条回答继续输出，从中断处直接续写，不要重复已经输出过的内容。',
        priorTurns,
        run.profile.systemPrompt,
        { sentenceCitations: !!retrieval.sentenceCitations?.size },
      )
      const { sentenceCitations } = retrieval
      const outcome = await streamReply(run, messages, sentenceCitations, previous)
      const sources = dedupeSourceRefs([...(target.sources ?? []), ...retrievalSourceRefs(retrieval.retrievals, papers)])
      return {
        answer: renderAnswer(outcome.content, sentenceCitations, 'final', previous),
        sources,
        truncated: outcome.truncated,
      }
    })
  }

  return {
    retrievalContextChars, setRetrievalContextChars, rebuildAllIndexes, vectorModelState,
    rebuildEk5Indexes: rebuildAllIndexes,
    conversations, profiles, chatProfileId, indexProfileId,
    chatProfile, indexProfile,
    sag2DecisionConfig, sag2DecisionStatus, setSag2DecisionConfig,
    loaded, indexingPapers, indexedPapers, abstractToken, abstractProgress, paperAbstractStates,
    treeEnabled, treeReadyPapers, treeIndexingPapers,
    init,
    addProfile, updateProfile, removeProfile, probeLlmProvider,
    setChatProfileId, setIndexProfileId, setAbstractToken, setTreeEnabled,
    newConversation, addMessage, updateMessage, removeConversation, discardEmptyConversation, syncDocumentIds, autoTitleConversation,
    sendMessage, retryMessage, continueMessage, stopConversationRun, generatePaperAbstract, stopPaperAbstract, requestCompletion,
    collectIndexedPapers, indexPaper, buildPaperTree, rebuildAllTrees, loadSemanticIndex,
    ABSTRACT_MODEL,
  }
})
