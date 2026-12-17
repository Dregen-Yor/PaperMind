import { ref, shallowRef, watch } from 'vue'
import type { DbApi } from '../types/ipcContract'
import type { LiveWebNavigation, PreviewApi, PreviewBounds, WebSourceMetadata } from '../types/webPreview'
import type { LiveWebPageSummary } from '../types/webQa'
import { sourceMetadataFromLive } from '../utils/liveWebSource'
import type { createWebQaController } from './useWebQa'

type QaController = ReturnType<typeof createWebQaController>
type WebRepository = Pick<DbApi['webQa'], 'upsertPage' | 'listPages' | 'getPage' | 'removePage'>

function messageOf(cause: unknown, fallback: string) {
  if (!(cause instanceof Error)) return fallback
  if (cause.message.includes('网页已变化')) return '网页已变化，请重试'
  return cause.message.startsWith('Error invoking remote method') ? fallback : cause.message || fallback
}

export function useWebPageHistory(
  preview: PreviewApi,
  repository: WebRepository,
  qa: QaController,
  now: () => number = () => Date.now(),
) {
  const pages = ref<LiveWebPageSummary[]>([])
  const selectedPage = ref<LiveWebPageSummary | null>(null)
  const lastOpenedPage = shallowRef<{ pageId: string, navigation: LiveWebNavigation }>()
  const currentSource = ref<WebSourceMetadata | null>(null)
  const comparisonError = ref('')
  let selectionVersion = 0
  let navigationVersion = 0
  let comparisonVersion = 0

  // Live reads and summary preparation publish metadata only after navigation checks.
  watch(currentSource, async source => {
    const page = selectedPage.value
    const title = source?.sourceTitle.trim()
    if (!page || !source || !title || source.sourceUrl !== page.lastFinalUrl
      || title === page.entryUrl || title === page.lastFinalUrl
      || (page.title && page.title !== page.entryUrl && page.title !== page.lastFinalUrl)) return
    const version = selectionVersion
    const updated = await repository.upsertPage({
      entryUrl: page.entryUrl, lastFinalUrl: source.sourceUrl, title, openedAt: page.lastOpenedAt,
    }).catch(() => null)
    if (!updated || updated.id !== page.id || version !== selectionVersion || currentSource.value !== source) return
    selectedPage.value = updated
    pages.value = pages.value.map(row => row.id === updated.id ? updated : row)
  })

  function selectedForUrl(url: string) {
    const page = selectedPage.value
    return page && (url === page.entryUrl || url === page.lastFinalUrl) ? page : null
  }

  async function refreshPages() {
    const rows = await repository.listPages()
    pages.value = rows
    if (selectedPage.value) {
      selectedPage.value = rows.find(page => page.id === selectedPage.value?.id) ?? selectedPage.value
    }
  }

  function selectRecord(page: LiveWebPageSummary, navigation?: LiveWebNavigation) {
    selectedPage.value = page
    if (navigation) lastOpenedPage.value = { pageId: page.id, navigation }
  }

  async function selectStored(page: LiveWebPageSummary, version: number, navigation?: LiveWebNavigation) {
    if (version !== selectionVersion) return false
    selectRecord(page, navigation)
    currentSource.value = null
    comparisonError.value = ''
    qa.selectPage(page.id, page.entryUrl)
    await qa.refresh().catch(() => {})
    return version === selectionVersion
  }

  async function compareCurrent(page: LiveWebPageSummary, navigation: LiveWebNavigation, version = selectionVersion, retry = true): Promise<WebSourceMetadata | null> {
    if (version !== selectionVersion) return null
    const comparison = ++comparisonVersion
    const previous = currentSource.value
    comparisonError.value = ''
    try {
      const source = await preview.readCurrentSource({ pageId: page.id, entryUrl: page.entryUrl, ...navigation })
      if (comparison !== comparisonVersion || version !== selectionVersion || selectedPage.value?.id !== page.id) return null
      const metadata = sourceMetadataFromLive(source)
      if (currentSource.value && currentSource.value.sourceReadAt > metadata.sourceReadAt) return currentSource.value
      currentSource.value = metadata
      return metadata
    } catch (cause) {
      if (comparison === comparisonVersion && version === selectionVersion
        && selectedPage.value?.id === page.id && currentSource.value === previous) {
        const message = messageOf(cause, '当前网页读取失败')
        if (retry && message === '网页已变化，请重试') {
          await new Promise(resolve => setTimeout(resolve, 250))
          if (comparison !== comparisonVersion || selectedPage.value?.id !== page.id || currentSource.value !== previous) return null
          return compareCurrent(page, navigation, version, false)
        }
        currentSource.value = null
        comparisonError.value = message
      }
      return null
    }
  }

  async function openExplicit(url: string, bounds: PreviewBounds) {
    const version = ++selectionVersion
    comparisonError.value = ''
    const opened = await preview.open(url, bounds)
    if (version !== selectionVersion) throw new Error('网页选择已变化')
    const page = await repository.upsertPage({
      entryUrl: opened.entryUrl,
      lastFinalUrl: opened.finalUrl,
      title: opened.title || opened.finalUrl,
      openedAt: now(),
    })
    if (version !== selectionVersion) throw new Error('网页选择已变化')
    await selectStored(page, version, opened)
    await refreshPages().catch(() => {})
    if (version !== selectionVersion) throw new Error('网页选择已变化')
    void compareCurrent(page, opened, version)
    return page
  }

  async function selectPage(id: string, bounds: PreviewBounds, sessionId?: string): Promise<boolean> {
    const version = ++selectionVersion
    const page = pages.value.find(item => item.id === id) ?? await repository.getPage(id)
    if (!page) throw new Error('此网页记录已不存在')
    await selectStored(page, version)

    if (sessionId && version === selectionVersion) await qa.load(sessionId, page.id)
    if (version !== selectionVersion) return false
    const opened = await preview.open(page.entryUrl, bounds)
    if (version !== selectionVersion) return false
    const refreshed = await repository.upsertPage({
      entryUrl: page.entryUrl,
      lastFinalUrl: opened.finalUrl,
      title: opened.title && opened.title !== opened.finalUrl && opened.title !== page.entryUrl
        ? opened.title : page.title || opened.finalUrl,
      openedAt: now(),
    })
    if (version !== selectionVersion) return false
    selectRecord(refreshed, opened)
    await refreshPages().catch(() => {})
    void compareCurrent(refreshed, opened, version)
    return version === selectionVersion
  }

  async function selectSession(id: string, expectedPageId?: string): Promise<boolean> {
    const version = selectionVersion
    await qa.load(id, expectedPageId)
    return version === selectionVersion
  }

  async function resolveNavigated(url: string) {
    const current = selectedForUrl(url)
    if (current) return current
    const version = ++selectionVersion
    const navigation = navigationVersion
    const page = await repository.upsertPage({
      entryUrl: url,
      lastFinalUrl: url,
      title: url,
      openedAt: now(),
    })
    if (version !== selectionVersion || navigation !== navigationVersion) throw new Error('网页选择已变化')
    await selectStored(page, version)
    await refreshPages().catch(() => {})
    return page
  }

  async function removePage(id: string) {
    ++selectionVersion
    await repository.removePage(id)
    if (selectedPage.value?.id === id) {
      selectedPage.value = null
      currentSource.value = null
      comparisonError.value = ''
      qa.selectPage('', '')
    }
    await refreshPages()
  }

  function clearSelection() {
    ++selectionVersion
    selectedPage.value = null
    currentSource.value = null
    comparisonError.value = ''
    qa.selectPage('', '')
  }

  return {
    pages,
    selectedPage,
    selectedForUrl,
    lastOpenedPage,
    currentSource,
    comparisonError,
    sessions: qa.sessions,
    refreshPages,
    invalidateNavigation() {
      navigationVersion++
      comparisonVersion++
      currentSource.value = null
      comparisonError.value = ''
      qa.detachNavigation()
    },
    compareCurrent,
    openExplicit,
    selectPage,
    selectSession,
    resolveNavigated,
    removePage,
    clearSelection,
  }
}
