import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import { useChatStore, type LLMProfile } from '../stores/chat'
import type { DbApi } from '../types/ipcContract'
import type { LiveWebNavigation, PreviewApi, WebSourceMetadata } from '../types/webPreview'
import type { LiveWebPageSummary } from '../types/webQa'
import type { WebSummaryRecord } from '../types/webSummary'
import { webCitationRenderer } from '../utils/webCitations'
import { requestParsedSummary, type ParsedSummaryInput } from '../utils/parsedSummary'

type SummaryResult = Awaited<ReturnType<typeof requestParsedSummary>>
type WebSummaryRepository = DbApi['webSummary']
export type WebSummarySourceMatch = 'same' | 'changed' | 'unknown'

interface WebSummaryDependencies {
  repository: WebSummaryRepository
  preview: Pick<PreviewApi, 'prepareSummary'>
  getNavigation: () => LiveWebNavigation
  getProfile: () => LLMProfile
  requestSummary: (
    input: ParsedSummaryInput,
    profile: LLMProfile,
    previous?: string,
    signal?: AbortSignal,
    onToken?: (token: string) => void,
  ) => Promise<SummaryResult>
  randomUUID?: () => string
  now?: () => number
}

interface WebSummaryJob {
  stage: Ref<string>
  elapsed: Ref<number>
  draft: Ref<string>
  summaryId: string
  pageId: string
  controller: AbortController
  promise: Promise<WebSummaryRecord>
  navigation: LiveWebNavigation
}

// Application-owned jobs intentionally outlive every view/composable instance.
const jobs = new Map<string, WebSummaryJob>()
type WebSummaryOwner = Pick<WebSummaryJob, 'pageId' | 'navigation'>
const jobChange = shallowRef<WebSummaryOwner | null>(null)
function notifyJob(job: WebSummaryJob) {
  jobChange.value = { pageId: job.pageId, navigation: job.navigation }
}

function cloneProfile(profile: LLMProfile): LLMProfile {
  return { ...profile }
}

function messageOf(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

function cancelJobsForPage(pageId: string) {
  for (const job of jobs.values()) {
    if (job.pageId === pageId) job.controller.abort(new Error('摘要任务已取消'))
  }
}

export function createWebSummaryController(
  selectedPage: Ref<LiveWebPageSummary | null>,
  currentSource: Ref<WebSourceMetadata | null>,
  deps: WebSummaryDependencies,
) {
  const summaries = ref<WebSummaryRecord[]>([])
  const selectedSummaryId = ref('')
  const cacheLoading = ref(false)
  const localError = ref('')
  let selectionVersion = 0
  const randomUUID = deps.randomUUID ?? (() => globalThis.crypto.randomUUID())
  const now = deps.now ?? (() => Date.now())

  const selectedSummary = computed(() => summaries.value.find(summary =>
    summary.id === selectedSummaryId.value) ?? summaries.value[0] ?? null)
  const active = computed(() => {
    void jobChange.value
    return [...jobs.values()].findLast(ownsSelection)
  })
  const busy = computed(() => !!active.value)
  const draft = computed(() => active.value?.summaryId === selectedSummary.value?.id
    ? active.value?.draft.value ?? '' : '')
  const error = computed(() => localError.value
    || (selectedSummary.value && ['failed', 'cancelled', 'interrupted'].includes(selectedSummary.value.status)
      ? selectedSummary.value.error : ''))
  const progress = computed(() => active.value
    ? `${active.value.stage.value} · ${active.value.elapsed.value} 秒`
    : selectedSummary.value?.status === 'completed' ? '摘要已完成' : '')
  const sourceMatch = computed<WebSummarySourceMatch>(() => {
    if (!selectedSummary.value || !currentSource.value) return 'unknown'
    return selectedSummary.value.sourceHash === currentSource.value.sourceHash ? 'same' : 'changed'
  })

  async function refresh(owner?: WebSummaryOwner) {
    if (owner && !ownsSelection(owner)) return
    const pageId = selectedPage.value?.id
    const version = ++selectionVersion
    localError.value = ''
    if (!pageId) {
      summaries.value = []
      selectedSummaryId.value = ''
      return
    }
    cacheLoading.value = true
    try {
      const records = await deps.repository.listByPage(pageId)
      if (version !== selectionVersion || selectedPage.value?.id !== pageId || owner && !ownsSelection(owner)) return
      summaries.value = records
      if (!records.some(record => record.id === selectedSummaryId.value)) {
        selectedSummaryId.value = records[0]?.id ?? ''
      }
    } catch (cause) {
      if (version === selectionVersion && (!owner || ownsSelection(owner))) localError.value = messageOf(cause, '摘要历史读取失败')
    } finally {
      if (version === selectionVersion) cacheLoading.value = false
    }
  }

  watch(jobChange, owner => {
    if (owner && ownsSelection(owner)) void refresh(owner)
  }, { flush: 'sync' })
  watch(() => selectedPage.value?.id, () => {
    summaries.value = []
    selectedSummaryId.value = ''
    void refresh()
  }, { immediate: true, flush: 'sync' })

  function navigationChanged(url: string, stable: boolean, failed: boolean) {
    selectionVersion++
    cacheLoading.value = false
    localError.value = ''
    const page = selectedPage.value
    if (!page || !stable && !failed) return
    if (url === page.entryUrl || url === page.lastFinalUrl) {
      if (failed) void refresh()
      else void refresh({ pageId: page.id, navigation: deps.getNavigation() })
    } else {
      summaries.value = []
      selectedSummaryId.value = ''
    }
  }

  function selectSummary(id: string) {
    if (!summaries.value.some(summary => summary.id === id)) throw new Error('网页摘要不存在')
    selectedSummaryId.value = id
  }

  function ownsSelection(job: WebSummaryOwner) {
    if (selectedPage.value?.id !== job.pageId) return false
    try {
      const navigation = deps.getNavigation()
      return navigation.finalUrl === job.navigation.finalUrl
        && navigation.navigationGeneration === job.navigation.navigationGeneration
    } catch { return false }
  }

  async function execute(job: WebSummaryJob, page: LiveWebPageSummary,
    profile: LLMProfile, navigation: LiveWebNavigation): Promise<WebSummaryRecord> {
    const startedAt = Date.now()
    const clock = setInterval(() => { job.elapsed.value = Math.floor((Date.now() - startedAt) / 1000) }, 1000)
    let taskId: string | undefined
    let started = false
    let cancellation: Promise<unknown> | undefined
    const cancelStarted = () => {
      cancellation ??= deps.repository.cancel(job.summaryId, '摘要任务已取消', now()).catch(() => {})
    }
    const cancelPreparing = () => {
      // The main process registers this ID before reading any remote resources.
      void deps.repository.cancel(job.summaryId, '摘要任务已取消', now()).catch(() => {})
    }
    job.controller.signal.addEventListener('abort', cancelPreparing, { once: true })
    try {
      const preparation = await deps.preview.prepareSummary({
        summaryId: job.summaryId,
        pageId: page.id,
        entryUrl: page.entryUrl,
        ...navigation,
      })
      taskId = preparation.taskId
      if (preparation.input.kind !== 'web' || preparation.input.sourceId !== page.id
        || preparation.input.sourceHash !== preparation.source.sourceHash) {
        throw new Error('网页摘要材料与当前网页不匹配')
      }
      // Regeneration may capture a newer DOM than the initial history comparison.
      if (!job.controller.signal.aborted && ownsSelection(job)
        && (!currentSource.value || preparation.source.sourceReadAt >= currentSource.value.sourceReadAt)) {
        currentSource.value = preparation.source
      }
      const createdAt = now()
      await deps.repository.start({
        id: job.summaryId,
        pageId: page.id,
        modelId: profile.id,
        source: preparation.source,
        createdAt,
      }, preparation.taskId)
      started = true
      notifyJob(job)
      job.controller.signal.removeEventListener('abort', cancelPreparing)
      job.controller.signal.addEventListener('abort', cancelStarted, { once: true })
      job.controller.signal.throwIfAborted()
      if (ownsSelection(job)) selectedSummaryId.value = job.summaryId
      const images = preparation.input.document.items.flatMap(item => item.images).filter(image => image.data).length
      job.stage.value = `已准备正文和 ${images} 张图片，等待模型回复`
      const render = webCitationRenderer(preparation.input.document)
      let raw = ''
      let lastUpdate = 0
      const result = await deps.requestSummary(preparation.input, profile, '', job.controller.signal, token => {
        if (job.controller.signal.aborted) return
        raw += token
        if (lastUpdate && Date.now() - lastUpdate < 250) return
        lastUpdate = Date.now()
        job.stage.value = `正在生成摘要，已收到 ${raw.length} 个字符`
        // Image aliases belong to the in-flight task. Resolve them only on completion.
        job.draft.value = render(raw, true).replace(/!\[([^\]\n]*)\]\(asset:I\d+\)/g, '（图示：$1）')
      })
      job.controller.signal.throwIfAborted()
      job.stage.value = '正在保存摘要'
      return await deps.repository.complete({
        id: job.summaryId,
        taskId: preparation.taskId,
        content: result.content,
        truncated: result.truncated,
        updatedAt: now(),
      })
    } catch (cause) {
      const cancelled = job.controller.signal.aborted
      const reason = cancelled ? '摘要任务已取消' : messageOf(cause, '网页摘要生成失败')
      if (cancelled) {
        cancelStarted()
        await cancellation
      }
      else if (taskId && started) await deps.repository.fail(job.summaryId, reason, now(), taskId).catch(() => {})
      else if (taskId) await deps.repository.cancel(job.summaryId, reason, now()).catch(() => {})
      throw new Error(reason, { cause })
    } finally {
      job.controller.signal.removeEventListener('abort', cancelPreparing)
      job.controller.signal.removeEventListener('abort', cancelStarted)
      clearInterval(clock)
      jobs.delete(job.summaryId)
      notifyJob(job)
      if (ownsSelection(job)) await refresh(job)
    }
  }

  async function generate(_force = false, navigation = deps.getNavigation(), profile = cloneProfile(deps.getProfile())): Promise<WebSummaryRecord> {
    const page = selectedPage.value ? { ...selectedPage.value } : null
    if (!page) throw new Error('请先打开或选择网页')
    // A new explicit generation replaces only an unfinished task for this page.
    for (const job of jobs.values()) {
      if (job.pageId === page.id && job.navigation.navigationGeneration === navigation.navigationGeneration
        && job.navigation.finalUrl === navigation.finalUrl) job.controller.abort(new Error('摘要任务已取消'))
    }
    const summaryId = randomUUID()
    const controller = new AbortController()
    const job: WebSummaryJob = {
      stage: ref('正在读取网页正文和图片'),
      elapsed: ref(0),
      draft: ref(''),
      summaryId,
      pageId: page.id,
      controller,
      promise: Promise.resolve(null as unknown as WebSummaryRecord),
      navigation,
    }
    job.promise = execute(job, page, profile, navigation)
    jobs.set(summaryId, job)
    notifyJob(job)
    localError.value = ''
    try {
      const result = await job.promise
      if (ownsSelection(job)) selectedSummaryId.value = result.id
      return result
    } catch (cause) {
      if (ownsSelection(job)) localError.value = messageOf(cause, '网页摘要生成失败')
      throw cause
    }
  }

  function cancel(summaryId?: string) {
    const target = summaryId ? jobs.get(summaryId) : [...jobs.values()].findLast(ownsSelection)
    target?.controller.abort(new Error('摘要任务已取消'))
  }

  function cancelPage(pageId: string) {
    cancelJobsForPage(pageId)
  }

  function readAsset(id: string) {
    return selectedSummary.value ? deps.repository.readAsset(id, selectedSummary.value.id) : Promise.resolve(null)
  }

  return {
    summaries,
    selectedSummaryId,
    selectedSummary,
    busy,
    error,
    progress,
    draft,
    cacheLoading,
    sourceMatch,
    refresh,
    selectSummary,
    navigationChanged,
    generate,
    cancel,
    cancelPage,
    readAsset,
  }
}

export function useWebSummary(selected: Ref<LiveWebPageSummary | null>,
  currentSource: Ref<WebSourceMetadata | null>, getNavigation: () => LiveWebNavigation) {
  const chat = useChatStore()
  return createWebSummaryController(selected, currentSource, {
    repository: window.db.webSummary,
    preview: window.preview,
    getProfile: () => chat.chatProfile,
    getNavigation,
    requestSummary: (input, profile, previous, signal, onToken) =>
      requestParsedSummary(input, profile, previous, signal, undefined, onToken),
  })
}
