import type { AnswerReasoning, ReasoningMode } from '../utils/chatReasoning'
import { webCitationRenderer } from '../utils/webCitations'
import { ref, watch } from 'vue'
import { useChatStore, type LLMProfile } from '../stores/chat'
import type { DbApi } from '../types/ipcContract'
import type { LiveWebNavigation, LiveWebSource, PreviewApi } from '../types/webPreview'
import type { LiveWebQaSavedSession, LiveWebQaSessionSummary, WebQaTurnInput } from '../types/webQa'
import { sourceMetadataFromLive } from '../utils/liveWebSource'
import { buildWebQaMessages } from '../utils/webQaPrompt'

type Completion = (
  messages: Array<{ role: string; content: string }>,
  profile?: LLMProfile,
  opts?: { reasoning?: AnswerReasoning; signal?: AbortSignal; onToken?: (token: string) => void },
) => Promise<{ content: string; truncated: boolean }>

type WebQaRepository = Pick<DbApi['webQa'],
  'listSessions' | 'getSession' | 'createSession' | 'appendTurn' | 'updateMessage'>

interface WebQaDependencies {
  repository: WebQaRepository
  preview: Pick<PreviewApi, 'readCurrentSource'>
  getNavigation: () => LiveWebNavigation
  getProfile: () => LLMProfile
  getReasoningMode?: () => ReasoningMode
  requestCompletion: Completion
}

const finishedSession = ref<{ id: string; pageId: string; navigation: LiveWebNavigation } | null>(null)

interface QaRun {
  id: string
  pageId: string
  selectionVersion: number
  controller: AbortController
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/context.{0,30}(length|window)|token.{0,30}(limit|exceed)|maximum context/i.test(message)) {
    return '网页内容超出模型上下文；请换用更长上下文模型，或改用较短页面。'
  }
  return message || '问答失败，请重试。'
}

function validProfile(profile: LLMProfile): boolean {
  return !!profile?.baseUrl?.trim() && !!profile.model?.trim()
    && (profile.provider === 'ollama' || !!profile.apiKey?.trim())
}

function cloneProfile(profile: LLMProfile): LLMProfile {
  return { ...profile }
}

export function createWebQaController(deps: WebQaDependencies) {
  const sessions = ref<LiveWebQaSessionSummary[]>([])
  const currentSession = ref<LiveWebQaSavedSession | null>(null)
  const selectedPageId = ref('')
  const selectedEntryUrl = ref('')
  const busy = ref(false)
  const error = ref('')
  const streamedText = ref('')
  const runs = new Map<string, QaRun>()
  let visibleRunId = ''
  let selectionVersion = 0

  function isVisible(run: QaRun): boolean {
    return visibleRunId === run.id
      && selectionVersion === run.selectionVersion
      && selectedPageId.value === run.pageId
  }

  function beginRun(pageId: string): QaRun {
    const run: QaRun = {
      id: globalThis.crypto.randomUUID(),
      pageId,
      selectionVersion,
      controller: new AbortController(),
    }
    runs.set(run.id, run)
    visibleRunId = run.id
    busy.value = true
    streamedText.value = ''
    error.value = ''
    return run
  }

  function detachVisibleRun() {
    visibleRunId = ''
    busy.value = false
    streamedText.value = ''
    error.value = ''
  }

  function finishRun(run: QaRun) {
    runs.delete(run.id)
    if (!isVisible(run)) return
    visibleRunId = ''
    busy.value = false
    streamedText.value = ''
  }

  function selectPage(pageId: string, entryUrl: string) {
    selectionVersion++
    detachVisibleRun()
    selectedPageId.value = pageId
    selectedEntryUrl.value = entryUrl
    currentSession.value = null
    sessions.value = []
  }

  async function refresh() {
    const pageId = selectedPageId.value
    if (!pageId) {
      sessions.value = []
      return
    }
    const version = selectionVersion
    const session = currentSession.value
    const [rows, detail] = await Promise.all([
      deps.repository.listSessions(pageId),
      session && !busy.value ? deps.repository.getSession(session.id).catch(() => null) : null,
    ])
    if (version !== selectionVersion || selectedPageId.value !== pageId) return
    sessions.value = rows
    if (detail?.pageId === pageId && currentSession.value === session && !busy.value) {
      currentSession.value = detail
    }
  }

  async function refreshVisibleSession(run: QaRun, sessionId: string) {
    if (!isVisible(run)) return
    const detail = await deps.repository.getSession(sessionId).catch(() => null)
    if (isVisible(run) && detail?.pageId === run.pageId) currentSession.value = detail
  }

  async function refreshVisibleList(run: QaRun) {
    if (!isVisible(run)) return
    const rows = await deps.repository.listSessions(run.pageId).catch(() => null)
    if (rows && isVisible(run)) sessions.value = rows
  }

  async function load(id: string, expectedPageId?: string) {
    selectionVersion++
    detachVisibleRun()
    const version = selectionVersion
    const detail = await deps.repository.getSession(id)
    if (version !== selectionVersion) return
    if (detail && expectedPageId && detail.pageId !== expectedPageId) throw new Error('此会话不属于当前网页')
    if (detail) selectedPageId.value = detail.pageId
    currentSession.value = detail
    error.value = ''
    streamedText.value = ''
  }

  watch(finishedSession, async finished => {
    const version = selectionVersion
    const ownsNavigation = () => {
      try {
        const current = deps.getNavigation()
        return current.finalUrl === finished?.navigation.finalUrl && current.navigationGeneration === finished.navigation.navigationGeneration
      } catch { return false }
    }
    if (!ownsNavigation() || !finished || currentSession.value?.id !== finished.id || selectedPageId.value !== finished.pageId) return
    const detail = await deps.repository.getSession(finished.id).catch(() => null)
    if (ownsNavigation() && version === selectionVersion && detail && currentSession.value?.id === finished.id) currentSession.value = detail
  })

  function newSession() {
    selectionVersion++
    detachVisibleRun()
    currentSession.value = null
  }

  async function send(
    question: string,
    navigation = deps.getNavigation(),
    profile = cloneProfile(deps.getProfile()),
    onSessionCreated?: (id: string) => void,
  ): Promise<boolean> {
    const content = question.trim()
    const mode = deps.getReasoningMode?.() ?? 'auto'
    if (busy.value || !content) return false
    const pageId = selectedPageId.value
    const entryUrl = selectedEntryUrl.value
    const existing = currentSession.value?.pageId === pageId ? currentSession.value : null
    if (!validProfile(profile)) {
      error.value = '请先在设置中配置可用的对话模型。'
      return false
    }
    if (!pageId || !entryUrl) {
      error.value = '请先打开网页。'
      return false
    }

    const run = beginRun(pageId)
    const inputBase = {
      sessionId: existing?.id ?? globalThis.crypto.randomUUID(),
      pageId,
      questionId: globalThis.crypto.randomUUID(),
      assistantId: globalThis.crypto.randomUUID(),
      question: content,
      modelId: profile.id,
      createdAt: Date.now(),
    }
    let source: LiveWebSource | undefined
    let saved: LiveWebQaSavedSession | undefined
    let partial = ''
    let assistantPersisted = false
    try {
      source = await deps.preview.readCurrentSource({ pageId, entryUrl, ...navigation })
      if (source.pageId !== pageId || source.entryUrl !== entryUrl || source.finalUrl !== navigation.finalUrl
        || source.navigationGeneration !== navigation.navigationGeneration) {
        throw new Error('读取到的网页与当前记录不一致，请重新打开后再试。')
      }
      if (run.controller.signal.aborted) throw new Error('已停止生成')
      const input: WebQaTurnInput = { ...inputBase, source: sourceMetadataFromLive(source) }
      saved = existing
        ? await deps.repository.appendTurn(input)
        : await deps.repository.createSession(input)
      assistantPersisted = true
      if (!existing) onSessionCreated?.(saved.id)
      if (isVisible(run)) currentSession.value = saved
      await refreshVisibleList(run)
      if (run.controller.signal.aborted) throw new Error('已停止生成')

      const messages = buildWebQaMessages(source, saved.messages, content, profile.systemPrompt)
      const render = webCitationRenderer(source.document)
      let raw = ''
      const result = await deps.requestCompletion(messages, profile, {
        reasoning: { mode, question: content },
        signal: run.controller.signal,
        onToken: token => {
          raw += token
          partial = render(raw, true)
          if (isVisible(run) && !run.controller.signal.aborted) streamedText.value = partial
        },
      })
      if (run.controller.signal.aborted) throw new Error('已停止生成')
      partial = render(result.content)
      if (!partial.trim()) throw new Error('模型未返回有效回答，请重试。')
      if (result.truncated) {
        throw new Error('回答因模型输出长度限制被截断；请重试上一问，或在设置中提高输出上限。')
      }
      await deps.repository.updateMessage(inputBase.assistantId, {
        content: partial,
        status: 'completed',
        error: '',
        modelId: profile.id,
      })
      await refreshVisibleSession(run, inputBase.sessionId)
      await refreshVisibleList(run)
      return true
    } catch (cause) {
      const cancelled = run.controller.signal.aborted
      const message = cancelled ? '已停止生成' : readableError(cause)
      if (assistantPersisted) {
        await deps.repository.updateMessage(inputBase.assistantId, {
          content: partial,
          status: cancelled ? 'cancelled' : 'failed',
          error: message,
          modelId: profile.id,
        }).catch(() => {})
        await refreshVisibleSession(run, inputBase.sessionId)
        await refreshVisibleList(run)
      }
      if (isVisible(run)) error.value = message
      return false
    } finally {
      source = undefined
      saved = undefined
      if (assistantPersisted) finishedSession.value = { id: inputBase.sessionId, pageId, navigation }
      finishRun(run)
    }
  }

  async function retry(navigation = deps.getNavigation(), profile = cloneProfile(deps.getProfile())): Promise<boolean> {
    const session = currentSession.value
    if (busy.value || !session) return false
    const index = session.messages.findLastIndex(message => message.role === 'assistant'
      && (message.status === 'failed' || message.status === 'cancelled' || message.status === 'interrupted'))
    if (index < 1 || session.messages[index - 1].role !== 'user') return false
    return send(session.messages[index - 1].content, navigation, profile)
  }

  function stop() {
    if (!visibleRunId) return
    runs.get(visibleRunId)?.controller.abort()
  }

  return {
    sessions,
    currentSession,
    selectedPageId,
    selectedEntryUrl,
    busy,
    error,
    streamedText,
    detachNavigation() { selectionVersion++; detachVisibleRun() },
    selectPage,
    refresh,
    load,
    newSession,
    send,
    retry,
    stop,
  }
}

export function useWebQa(getNavigation: () => LiveWebNavigation) {
  const chatStore = useChatStore()
  return createWebQaController({
    repository: window.db.webQa as unknown as WebQaRepository,
    preview: window.preview as unknown as PreviewApi,
    getProfile: () => chatStore.chatProfile,
    getReasoningMode: () => chatStore.reasoningMode,
    getNavigation,
    requestCompletion: (messages, profileId, opts) =>
      chatStore.requestCompletion(messages, profileId, opts),
  })
}
