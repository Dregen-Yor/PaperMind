<template>
  <div class="web-preview-view" @pointerdown="dismissHistory">
    <div v-if="!reading" class="landing" :class="{ first: !pages.length }" @dragover.prevent @drop.prevent="onDrop">
      <div class="start-content">
        <img class="illustration" :src="webReading" alt="">
        <form class="entry" @submit.prevent="openAddress">
          <UiIcon name="link" :size="23" />
          <input ref="addressInput" v-model="address" type="text" inputmode="url" autocomplete="url" spellcheck="false"
            aria-label="网页地址" placeholder="输入或粘贴网址" @keydown.enter.prevent="openAddress" @keydown.esc.prevent="restoreAddress" />
          <button v-if="isAllowedExternalUrl(address.trim())" type="button" data-action="external" class="icon-button"
            aria-label="在系统浏览器打开" title="在系统浏览器打开" @click="openExternal"><UiIcon name="external" /></button>
          <button type="submit" class="primary-action" aria-label="打开网页">打开</button>
        </form>
        <p v-if="inputError" class="toolbar-notice" role="alert">{{ inputError }}</p>
        <section v-if="pages.length" class="recent">
          <header>
            <h2>{{ showAll ? '网页历史' : '最近网页' }}</h2>
            <button v-if="pages.length > 3" type="button" :aria-expanded="showAll" @click="showAll = !showAll">
              {{ showAll ? '收起' : '全部' }}<UiIcon :name="showAll ? 'down' : 'right'" :size="13" />
            </button>
          </header>
          <div v-for="page in recentPages" :key="page.id" class="web-row">
            <button type="button" class="open-record" data-action="history-page" :title="page.entryUrl" @click="selectPage(page.id)">
              <UiIcon name="compass" :size="20" />
              <span><b>{{ page.title || page.entryUrl }}</b><small>{{ page.host }}</small></span>
              <time :title="formatTime(page.lastOpenedAt)">{{ page.time }}</time>
            </button>
            <button type="button" class="icon-button remove" data-action="remove-page" :aria-label="'删除网页记录 ' + page.title"
              title="删除网页记录" @click="removePage(page.id)"><Delete aria-hidden="true" /></button>
          </div>
        </section>
      </div>
    </div>

    <div v-else ref="readerSplit" class="web-reader-split" :style="{ '--split': splitRatio + '%' }" :class="{ 'show-web': mobilePane === 'web' }">
      <header class="preview-toolbar" aria-label="网页问答工具栏">
        <button type="button" data-action="back" class="icon-button" :aria-label="backLabel" :title="backLabel"
          @click="goBack"><UiIcon name="left" /></button>
        <button type="button" data-action="forward" class="icon-button" aria-label="前进" title="前进"
          :disabled="!previewState.canGoForward" @click="runAction(() => window.preview.forward())"><UiIcon name="right" /></button>
        <button type="button" data-action="reload" class="icon-button" aria-label="刷新" title="刷新"
          :disabled="!previewState.url" @click="runAction(() => window.preview.reload())"><UiIcon name="reload" :size="17" /></button>
        <form class="address-form" @submit.prevent="openAddress">
          <UiIcon :name="editing || !previewState.visible ? 'link' : 'lock'" :size="15" />
          <input ref="addressInput" v-model="address" type="text" inputmode="url" autocomplete="url" spellcheck="false"
            aria-label="网页地址" placeholder="输入或粘贴网址" @input="editing = true"
            @keydown.enter.prevent="openAddress" @keydown.esc.prevent="restoreAddress" />
          <button v-if="editing" type="submit" class="icon-button" aria-label="打开网页" title="打开网页"><UiIcon name="right" :size="16" /></button>
        </form>
        <button type="button" data-action="external" class="icon-button" aria-label="在系统浏览器打开" title="在系统浏览器打开"
          :disabled="!address.trim() && !previewState.url" @click="openExternal"><UiIcon name="external" /></button>
        <div v-if="previewState.loading || restoringHistory" class="loading-line" role="progressbar" aria-label="正在加载网页" />
      </header>

      <div class="right-tabs" role="group" aria-label="网页问答与摘要">
        <button type="button" aria-label="显示网页面板" class="web-tab" :aria-pressed="mobilePane === 'web'" @click="showPane('web')">网页</button>
        <button type="button" class="right-tab" aria-label="显示问答面板" :aria-pressed="activeTab === 'chat'" @click="showPane('chat')">问答</button>
        <button type="button" class="right-tab" aria-label="显示摘要面板" :aria-pressed="activeTab === 'summary'" @click="showPane('summary')">摘要</button>
        <details ref="historyMenu" class="history" @keydown.esc.prevent="closeHistory(true)" @focusout="onHistoryBlur">
          <summary aria-label="网页和对话历史" title="网页和对话历史" @click="revealHistory"><UiIcon name="history" :size="19" /></summary>
          <section class="history-popover">
            <header>
              <label for="web-qa-history">本页对话</label>
              <button type="button" class="icon-button" aria-label="关闭历史" @click="closeHistory(true)"><UiIcon name="close" :size="16" /></button>
            </header>
            <select id="web-qa-history" aria-label="当前网页对话" :value="qaSession?.id || ''" :disabled="restoringHistory || !qaPage"
              @change="selectConversation">
              <option value="">{{ drafts.read(qaEntryUrl) ? '新对话（草稿）' : '新对话' }}</option>
              <option v-for="(item, index) in pageSessions" :key="item.id" :value="item.id" :title="formatTime(item.createdAt)">
                {{ item.firstQuestion || '对话 ' + (index + 1) }}{{ drafts.read(qaEntryUrl, item.id) ? '（草稿）' : '' }}
              </option>
            </select>
            <p v-if="qaPage" class="page-meta">{{ qaPage.sessionCount }} 个问答会话 · {{ qaPage.summaryCount }} 个摘要 · 最近打开 {{ formatTime(qaPage.lastOpenedAt) }}</p>
            <h3>网页历史</h3>
            <div v-for="page in pages" :key="page.id" class="web-row">
              <button type="button" class="open-record" data-action="history-page" :title="page.entryUrl"
                :aria-current="qaPage?.id === page.id" @click="selectPage(page.id)">
                <UiIcon name="compass" :size="17" />
                <span><b>{{ page.title || page.entryUrl }}</b><small>{{ page.host }}</small></span>
                <time :title="formatTime(page.lastOpenedAt)">{{ page.time }}</time>
              </button>
              <button type="button" class="icon-button remove" data-action="remove-page" :aria-label="'删除网页记录 ' + page.title"
                title="删除网页记录" @click="removePage(page.id)"><Delete aria-hidden="true" /></button>
            </div>
          </section>
        </details>
        <button v-if="activeTab !== 'summary'" type="button" class="icon-button" data-action="new-session"
          aria-label="新建网页问答" title="新建问答" :disabled="restoringHistory || !qaPage" @click="startNewSession"><UiIcon name="pen" :size="19" /></button>
        <button v-else-if="webSummary.selectedSummary.value" type="button" class="icon-button" data-action="regenerate"
          aria-label="重新生成摘要" title="重新生成摘要" :disabled="webSummary.busy.value || !targetUrl || previewState.loading"
          @click="generateWebSummary(true)"><UiIcon name="reload" /></button>
      </div>

      <div class="notices">
        <p v-if="previewState.notice" class="toolbar-notice" role="status">{{ previewState.notice }}</p>
        <p v-if="inputError" class="toolbar-notice" role="alert">{{ inputError }}</p>
      </div>

      <section id="web-document" ref="previewSlot" class="preview-slot" aria-label="网页内容" @dragover.prevent @drop.prevent="onDrop">
        <div v-if="routeRestoreError || previewState.error" class="preview-message">
          <h1>网页未能打开</h1>
          <p role="alert">{{ routeRestoreError || previewState.error }}</p>
          <div class="message-actions">
            <button v-if="routeRestoreError" type="button" data-action="retry-history" class="primary-action" @click="restoreRoute">重试打开</button>
            <button v-else-if="previewState.url" type="button" data-action="retry" class="primary-action" @click="retry">重试</button>
            <button v-if="previewState.url" type="button" class="secondary-action" @click="openExternal">在系统浏览器打开</button>
          </div>
        </div>
      </section>
      <div class="resizer" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整网页与问答面板宽度"
        aria-controls="web-document" :aria-valuenow="Math.round(splitRatio)" aria-valuemin="30" aria-valuemax="75"
        @mousedown.prevent="startResize" @keydown.left.prevent="adjustSplit(-2)" @keydown.right.prevent="adjustSplit(2)"
        @keydown.home.prevent="setSplit(30)" @keydown.end.prevent="setSplit(75)" @dblclick="setSplit(58)"></div>

      <aside class="web-split-right">
        <WebQaPanel v-show="rightTab === 'chat'" ref="qaPanel" :session="qaSession" :selected-page-id="qaPage?.id"
          :entry-url="qaEntryUrl" :target-url="targetUrl" :busy="qa.busy.value" :error="qa.error.value"
          :streamed-text="qa.streamedText.value" :can-ask="canAsk" :model-name="chatStore.chatProfile.name"
          :profiles="chatStore.profiles" :profile-id="chatStore.chatProfile.id"
          @send="sendQuestion" @retry="retryQuestion"
          @locate-web="locateWeb" @stop="qa.stop" @open-source="openUrl" />
        <WebAbstractPanel @locate-web="locateWeb" v-if="rightTab === 'summary'" header-actions :page="history.selectedPage.value"
          :summaries="webSummary.summaries.value" :selected="webSummary.selectedSummary.value"
          :source-match="webSummary.sourceMatch.value"
          :comparison-error="history.comparisonError.value || previewState.error || routeRestoreError"
          :busy="webSummary.busy.value" :loading="webSummary.cacheLoading.value"
          :draft="webSummary.draft.value" :progress="webSummary.progress.value" :error="webSummary.error.value"
          @select-summary="webSummary.selectSummary" @generate="generateWebSummary" @stop="webSummary.cancel()" />
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLibraryWorkspaceStore } from '../stores/libraryWorkspace'
import { routeLocationKey } from 'vue-router'
import { Delete } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { latestWebSession } from '../utils/readingMap'
import { isAllowedExternalUrl, normalizePreviewUrl } from '../utils/webPreviewUrl'
import type { PreviewBounds, PreviewState, WebCitationTarget } from '../types/webPreview'
import UiIcon from '../components/UiIcon.vue'
import WebQaPanel from '../components/WebQaPanel.vue'
import WebAbstractPanel from '../components/WebAbstractPanel.vue'
import { settingsOpen } from '../composables/useSettingsWindow'
import { useWebQa } from '../composables/useWebQa'
import { useWebSummary } from '../composables/useWebSummary'
import { useWebPageHistory } from '../composables/useWebPageHistory'
import { useChatStore } from '../stores/chat'
import { useWebQaDraftStore } from '../stores/webQaDrafts'

const webReading = new URL('../../assets/brand/web-reading.svg', import.meta.url).href
const window = globalThis.window
const route = inject(routeLocationKey, null)
const chatStore = useChatStore()
const drafts = useWebQaDraftStore()
function currentNavigation() {
  const state = previewState.value
  if (state.loading || state.error || !state.visible || !state.url) throw new Error('网页尚未加载完成，请稍后重试')
  return { finalUrl: state.url, navigationGeneration: state.navigationGeneration }
}
const qa = useWebQa(currentNavigation)
const history = useWebPageHistory(window.preview, window.db.webQa, qa)
const webSummary = useWebSummary(history.selectedPage, history.currentSource, currentNavigation)
const workspace = useLibraryWorkspaceStore()
watch([qa.busy, webSummary.busy], ([asking, summarizing]) => {
  workspace.webBusy = asking || summarizing
}, { immediate: true, flush: 'sync' })
const qaPanel = ref<InstanceType<typeof WebQaPanel>>()
let contextVersion = 0
const resolvingQuestion = ref(false)
const loadingSession = ref(false)
const rightTab = ref<'chat' | 'summary'>('chat')
const reading = ref(false)
const showAll = ref(false)
const historyMenu = ref<HTMLDetailsElement>()
const confirming = ref(false)
const narrow = ref(window.matchMedia('(max-width: 800px)').matches)
const readerSplit = ref<HTMLElement>()
const previewSlot = ref<HTMLElement>()
const addressInput = ref<HTMLInputElement>()
const splitRatio = ref(58)
const mobilePane = ref<'web' | 'qa'>('web')
const address = ref('')
const editing = ref(false)
const inputError = ref('')
const restoringHistory = ref(false)
const routeRestoreError = ref('')
const previewState = ref<PreviewState>({
  navigationGeneration: 0, url: '', loading: false, canGoBack: false, canGoForward: false,
  error: '', notice: '', visible: false,
})
let mounted = false
let closingPreview = false
let routeVersion = 0
let unsubscribe: (() => void) | undefined
let observer: ResizeObserver | undefined
let resizing = false

const targetUrl = computed(() => {
  const state = previewState.value
  return state.visible && !state.error ? state.url : ''
})
// A passive visit has no saved record until the user asks or generates a summary.
// Keep the previous selection available for Back, but never display it as the new target.
const qaPage = computed(() => targetUrl.value ? history.selectedForUrl(targetUrl.value) : history.selectedPage.value)
const pageSessions = computed(() => qaPage.value ? qa.sessions.value : [])
const qaSession = computed(() => qaPage.value ? qa.currentSession.value : null)
const qaEntryUrl = computed(() => qaPage.value?.entryUrl ?? targetUrl.value)
const canAsk = computed(() => !!targetUrl.value && !previewState.value.loading && !!history.selectedPage.value
  && !restoringHistory.value && !loadingSession.value && !resolvingQuestion.value)
const superseded = (cause: unknown) => cause instanceof Error && cause.message === '网页选择已变化'

const activeTab = computed(() => narrow.value && mobilePane.value === 'web' ? 'web' : rightTab.value)
const backLabel = computed(() => previewState.value.canGoBack ? '后退' : '返回最近网页')
function formatTime(value: number) { return new Date(value).toLocaleString('zh-CN') }
const shortTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' })
const pages = computed(() => {
  const today = new Date().toDateString()
  return history.pages.value.map(page => {
    const opened = new Date(page.lastOpenedAt)
    const time = (opened.toDateString() === today ? shortTime : shortDate).format(opened)
    const host = URL.canParse(page.entryUrl) ? new URL(page.entryUrl).hostname : page.entryUrl
    return { ...page, host, time }
  })
})
const recentPages = computed(() => showAll.value ? pages.value : pages.value.slice(0, 3))

function changeContext() {
  contextVersion++
  resolvingQuestion.value = false
  loadingSession.value = false
}

function measuredBounds(): PreviewBounds {
  const hidden = settingsOpen.value || confirming.value || (mobilePane.value === 'qa' && narrow.value)
  if (hidden || !previewSlot.value) return { x: 0, y: 0, width: 0, height: 0 }
  const { x, y, width, height } = previewSlot.value.getBoundingClientRect()
  return { x, y, width, height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }
}
function syncBounds() {
  if (!mounted || (!previewState.value.visible && !previewState.value.loading)) return
  void window.preview.setBounds(measuredBounds())
}
function syncAfterTransition(event: TransitionEvent) {
  const target = event.target
  if (target instanceof Element && (target.contains(previewSlot.value ?? null) || target.matches('.sidebar'))) {
    syncBounds()
  }
}
function onResize() {
  narrow.value = window.matchMedia('(max-width: 800px)').matches
  syncBounds()
}
function showPane(pane: 'web' | 'chat' | 'summary') {
  closeHistory()
  mobilePane.value = pane === 'web' ? 'web' : 'qa'
  if (pane !== 'web') rightTab.value = pane
}
async function locateWeb(target: WebCitationTarget, source: { sourceUrl?: string | null, sourceHash?: string | null }) {
  try {
    const page = history.selectedPage.value
    const navigation = currentNavigation()
    if (!page || !source.sourceHash || source.sourceUrl !== navigation.finalUrl) {
      throw new Error('请先打开引用对应的原网页')
    }
    showPane('web')
    await nextTick()
    await window.preview.setBounds(measuredBounds())
    await window.preview.locateCitation({
      ...target, ...navigation, pageId: page.id, entryUrl: page.entryUrl, sourceHash: source.sourceHash,
    })
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message.replace(/^.*?Error: /, '') : '无法定位原文，请重试')
  }
}

function revealHistory() {
  // A WebContentsView paints above the DOM. Don't put menus over it on narrow windows.
  if (activeTab.value === 'web') mobilePane.value = 'qa'
}
function closeHistory(focus = false) {
  if (!historyMenu.value?.open) return
  historyMenu.value.open = false
  if (focus) historyMenu.value.querySelector('summary')?.focus()
}
function dismissHistory(event: PointerEvent) {
  if (!historyMenu.value?.contains(event.target as Node)) closeHistory()
}
function onHistoryBlur(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && !historyMenu.value?.contains(event.relatedTarget)) closeHistory()
}
function selectConversation(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  if (id) void loadSession(id)
  else startNewSession()
}
async function showReader() {
  closingPreview = false
  reading.value = true
  showPane('web')
  // The landing page has no native viewport. Measure only after the reading grid mounts.
  await nextTick()
}
async function returnHome() {
  changeContext()
  cancelRouteRestore()
  const version = routeVersion
  history.clearSelection()
  closingPreview = true
  reading.value = false
  rightTab.value = 'chat'
  showAll.value = false
  editing.value = false
  address.value = ''
  inputError.value = ''
  await window.preview.close().catch(() => {})
  if (!mounted || version !== routeVersion) return
  closingPreview = false
  await nextTick()
  addressInput.value?.focus()
}
function goBack() {
  if (previewState.value.canGoBack) runAction(() => window.preview.back())
  else void returnHome()
}
function setSplit(value: number) { splitRatio.value = Math.min(75, Math.max(30, value)) }
function adjustSplit(delta: number) { setSplit(splitRatio.value + delta) }
function startResize() { resizing = true; document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none' }
function stopResize() { resizing = false; document.body.style.cursor = ''; document.body.style.userSelect = '' }
function onMove(event: MouseEvent) {
  if (!resizing || !readerSplit.value) return
  const bounds = readerSplit.value.getBoundingClientRect()
  setSplit(((event.clientX - bounds.left) / bounds.width) * 100)
}
function runAction(action: () => Promise<void>) {
  void action().catch(cause => { inputError.value = cause instanceof Error ? cause.message : '操作失败，请重试。' })
}

async function resolvedNavigation(expected = currentNavigation()) {
  const page = await history.resolveNavigated(expected.finalUrl)
  const current = currentNavigation()
  if (expected.navigationGeneration !== current.navigationGeneration || expected.finalUrl !== current.finalUrl
    || page.id !== history.selectedPage.value?.id) throw new Error('网页已变化，请重试')
  return expected
}
async function sendQuestion(question: string, retry = false) {
  if (!canAsk.value || qa.busy.value) return
  const profile = { ...chatStore.chatProfile }
  const owner = contextVersion
  const submitted = qaPanel.value?.submittedDraft(question)
  // A preview event may have arrived before Vue renders the new composer.
  if (!retry && (submitted?.entryUrl !== qaEntryUrl.value || submitted.sessionId !== (qaSession.value?.id ?? ''))) return
  resolvingQuestion.value = true
  inputError.value = ''
  try {
    const expected = await resolvedNavigation()
    if (!mounted || owner !== contextVersion) return
    resolvingQuestion.value = false
    const pageId = qa.selectedPageId.value
    const success = retry
      ? await qa.retry(expected, profile)
      : await qa.send(question, expected, profile, submitted?.moveToSession)
    if (success) submitted?.consume()
    if (!mounted) return
    if (owner !== contextVersion && qaPage.value?.id === pageId) void qa.refresh().catch(() => {})
    await history.refreshPages().catch(() => {})
  } catch (cause) {
    if (mounted && owner === contextVersion) inputError.value = cause instanceof Error ? cause.message : '网页问答失败'
  } finally {
    if (owner === contextVersion) resolvingQuestion.value = false
  }
}
async function retryQuestion() {
  const question = qaSession.value?.messages.at(-2)
  if (question?.role === 'user') await sendQuestion(question.content, true)
}
async function generateWebSummary(force: boolean) {
  if (webSummary.busy.value) return
  const profile = { ...chatStore.chatProfile }
  const owner = contextVersion
  try {
    const expected = await resolvedNavigation()
    if (!mounted || owner !== contextVersion) return
    await webSummary.generate(force, expected, profile)
    if (!mounted || owner !== contextVersion) return
    await history.refreshPages().catch(() => {})
  } catch (cause) {
    if (mounted && owner === contextVersion) inputError.value = cause instanceof Error ? cause.message : '网页摘要生成失败'
  }
}
function startNewSession() {
  if (restoringHistory.value || !qaPage.value) return
  changeContext()
  showPane('chat')
  qa.newSession()
  void nextTick(() => qaPanel.value?.focusInput())
}
async function loadSession(id: string) {
  if (!qaPage.value) return
  showPane('chat')
  changeContext()
  const owner = contextVersion
  loadingSession.value = true
  try {
    await history.selectSession(id, qaPage.value.id)
  } catch (cause) {
    if (owner === contextVersion) inputError.value = cause instanceof Error ? cause.message : '网页会话读取失败'
  } finally {
    if (owner === contextVersion) loadingSession.value = false
  }
}
function syncAddress(fallback: string) {
  if (!editing.value) address.value = previewState.value.url || fallback
}
async function openUrl(url: string) {
  changeContext()
  routeRestoreError.value = ''
  editing.value = false
  address.value = url
  const version = ++routeVersion
  restoringHistory.value = true
  inputError.value = ''
  try {
    await showReader()
    if (!mounted || version !== routeVersion) return
    const page = await history.openExplicit(url, measuredBounds())
    if (version === routeVersion) syncAddress(page.lastFinalUrl)
  } catch (cause) {
    if (mounted && version === routeVersion && !superseded(cause) && !previewState.value.error) inputError.value = addressFailure(cause)
  } finally {
    if (version === routeVersion) restoringHistory.value = false
  }
}
function addressFailure(cause: unknown) {
  const message = cause instanceof Error ? cause.message : ''
  if (message.includes('ERR_NAME_NOT_RESOLVED')) return '无法解析域名，请检查网址拼写和网络连接。'
  if (message.includes('ERR_CERT_')) return '网站证书验证失败，请核对网址。'
  if (!message || /remote method|net::|IPC|invoke/i.test(message)) return '网页未能打开，请检查 HTTPS 地址和网络后重试。'
  return message
}
async function openAddress() {
  cancelRouteRestore()
  try {
    const url = normalizePreviewUrl(address.value)
    editing.value = false
    await openUrl(url)
  } catch (cause) {
    inputError.value = cause instanceof Error ? cause.message : '请输入有效的 HTTPS 链接'
  }
}
async function onDrop(event: DragEvent) {
  const raw = event.dataTransfer?.getData('text/uri-list').split('\n').find(line => line.trim() && !line.startsWith('#'))
    || event.dataTransfer?.getData('text/plain')
  if (!raw) return
  address.value = raw.trim()
  await openAddress()
}
async function restorePage(id: string, version: number, requestedSession?: string) {
  const page = history.pages.value.find(item => item.id === id)
  if (!page) throw new Error('此网页记录已不存在，请返回阅读星图刷新。')
  editing.value = false
  address.value = page.entryUrl
  // Preserve a new conversation's draft unless the user explicitly chose a session.
  let sessionId: string | undefined
  if (requestedSession || !drafts.read(page.entryUrl)) {
    const sessions = await window.db.webQa.listSessions(id)
    if (!mounted || version !== routeVersion) return
    sessionId = latestWebSession(sessions, id, requestedSession)?.id
  }
  const selected = await history.selectPage(id, measuredBounds(), sessionId)
  if (!mounted || version !== routeVersion || !selected) return
  syncAddress(history.selectedPage.value?.lastFinalUrl ?? page.entryUrl)
}
async function selectPage(id: string) {
  changeContext()
  cancelRouteRestore()
  const version = routeVersion
  restoringHistory.value = true
  inputError.value = ''
  try {
    await showReader()
    if (!mounted || version !== routeVersion) return
    await restorePage(id, version)
  } catch (cause) {
    if (mounted && version === routeVersion && !superseded(cause) && !previewState.value.error) inputError.value = addressFailure(cause)
  } finally {
    if (version === routeVersion) restoringHistory.value = false
  }
}
async function removePage(id: string) {
  const version = routeVersion
  confirming.value = true
  syncBounds()
  try {
    await ElMessageBox.confirm('将删除此网页记录、全部问答会话和摘要。确认删除？', '删除网页记录', { type: 'warning' })
  } catch { return } finally {
    confirming.value = false
    syncBounds()
  }
  try {
    const page = history.pages.value.find(item => item.id === id)
    webSummary.cancelPage(id)
    await history.removePage(id)
    if (page) drafts.removePage(page.entryUrl)
    if (mounted && version === routeVersion && reading.value && !history.selectedPage.value) await returnHome()
  } catch (cause) { inputError.value = cause instanceof Error ? cause.message : '网页记录删除失败' }
}
function restoreAddress() { address.value = previewState.value.url; editing.value = false; inputError.value = '' }
function retry() { if (previewState.value.url) void openUrl(previewState.value.url) }
function openExternal() {
  const typed = address.value.trim()
  const target = isAllowedExternalUrl(typed) ? typed : previewState.value.url
  if (!target) { inputError.value = '请输入 HTTP 或 HTTPS 链接'; return }
  runAction(() => window.preview.openExternal(target))
}
function cancelRouteRestore() { routeVersion++; restoringHistory.value = false; routeRestoreError.value = '' }

async function restoreRoute() {
  changeContext()
  const version = ++routeVersion
  const pageId = typeof route?.query.page === 'string' ? route.query.page : ''
  const sessionId = typeof route?.query.session === 'string' ? route.query.session : undefined
  restoringHistory.value = !!pageId
  routeRestoreError.value = ''
  try {
    if (pageId) await showReader()
    if (!mounted || version !== routeVersion) return
    await history.refreshPages()
    if (!mounted || version !== routeVersion || !pageId) return
    await restorePage(pageId, version, sessionId)
  } catch (cause) {
    if (mounted && version === routeVersion) {
      const message = cause instanceof Error ? cause.message : '网页记录读取失败'
      if (pageId) routeRestoreError.value = message
      else inputError.value = message
    }
  } finally {
    if (mounted && version === routeVersion) restoringHistory.value = false
  }
}

onMounted(async () => {
  mounted = true
  unsubscribe = window.preview.onState(next => {
    // The native view may finish navigating while close() is still pending.
    if (closingPreview && (next.visible || next.loading)) return
    const previous = previewState.value
    const changed = previous.navigationGeneration !== next.navigationGeneration || previous.url !== next.url
    if (changed || next.loading && !previous.loading || next.error) {
      changeContext()
      history.invalidateNavigation()
    }
    previewState.value = next.error ? { ...next, error: addressFailure(new Error(next.error)) } : next
    if (next.visible || next.loading) reading.value = true
    if (changed || previous.loading !== next.loading || previous.error !== next.error) {
      webSummary.navigationChanged(next.url, next.visible && !next.loading && !next.error, !!next.error)
    }
    const page = history.selectedForUrl(next.url)
    if (page && targetUrl.value && !next.loading && !restoringHistory.value && (changed || previous.loading)) {
      void history.compareCurrent(page, currentNavigation())
      void qa.refresh().catch(() => {})
    }
    if (!editing.value) address.value = next.url
    if (next.visible) inputError.value = ''
  })
  observer = new ResizeObserver(syncBounds)
  window.addEventListener('resize', onResize)
  window.visualViewport?.addEventListener('resize', syncBounds)
  document.addEventListener('transitionend', syncAfterTransition)
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', stopResize)
  await nextTick()
  addressInput.value?.focus()
  void restoreRoute()
})
onBeforeUnmount(() => {
  workspace.webBusy = false
  mounted = false
  routeVersion++
  history.clearSelection()
  stopResize()
  observer?.disconnect()
  unsubscribe?.()
  window.removeEventListener('resize', onResize)
  window.visualViewport?.removeEventListener('resize', syncBounds)
  document.removeEventListener('transitionend', syncAfterTransition)
  window.removeEventListener('mousemove', onMove)
  window.removeEventListener('mouseup', stopResize)
  void window.preview.close()
})
watch(() => [route?.query.page, route?.query.session], () => { if (mounted) void restoreRoute() })
// Reopening a stable entry can confirm a new destination without changing the selected page ID.
watch(history.lastOpenedPage, opened => {
  if (opened) void webSummary.refresh(opened)
})
watch([previewSlot, readerSplit], ([slot, split]) => {
  observer?.disconnect()
  if (slot) observer?.observe(slot)
  if (split) observer?.observe(split)
}, { flush: 'post' })
// A toolbar notice can move the slot without changing its size.
watch([settingsOpen, previewState, inputError, restoringHistory, splitRatio, mobilePane], syncBounds, { flush: 'post' })
</script>

<style scoped>
.web-preview-view {
  height: 100%;
  min-height: 0;
  min-width: 0;
  background: var(--bg-surface);
  color: var(--text-primary);
}
button, input, select { color: inherit; border: 0; background: transparent; font: inherit; }
button, summary { cursor: pointer; }
button, .history > summary { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border-radius: 7px; }
button:disabled { color: var(--text-muted); opacity: .45; cursor: default; }
button:not(:disabled):hover, .history > summary:hover, .history[open] > summary { background: var(--bg-hover); }
.icon-button, .history > summary { width: 32px; height: 32px; flex: none; color: var(--text-secondary); }
.primary-action, .secondary-action { font-size: 14px; border-radius: 10px; height: 38px; padding: 0 20px; flex: none; }
.primary-action { color: white; background: var(--accent); font-weight: 500; }
.primary-action:not(:disabled):hover { background: var(--accent-hover); }
.secondary-action { border: 1px solid var(--border-light); }
.landing { display: flex; flex-direction: column; align-items: center; height: 100%; overflow: auto; padding: 32px 24px 9vh; }
.landing.first { padding-bottom: 18vh; }
.start-content { width: min(566px, 100%); margin-block: auto; }
.illustration { display: block; width: min(310px, 82%); margin: 0 auto 22px; }
.entry, .address-form { display: flex; align-items: center; }
.entry {
  height: 58px;
  gap: 14px;
  border: 1px solid var(--border-light);
  border-radius: 16px;
  background: var(--bg-input);
  padding: 8px 9px 8px 18px;
  color: var(--accent);
  box-shadow: 0 5px 18px #48361a09, 0 1px 3px #48361a05;
}
input { flex: 1; min-width: 0; height: 100%; outline: none; color: var(--text-primary); font-size: 16px; }
input::placeholder { color: var(--text-muted); }
.entry:focus-within { border-color: var(--pine); box-shadow: 0 0 0 3px #416b6017; }
.recent { padding: 0 9px; margin-top: 37px; }
.recent header, .history-popover header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 9px; }
.recent h2 { font-size: 14px; font-weight: 600; }
.recent header button { font-size: 12px; color: var(--text-secondary); padding: 5px 3px 5px 9px; gap: 4px; }
.web-row { display: flex; align-items: center; }
.web-row + .web-row { border-top: 1px solid var(--border); }
.open-record { flex: 1; min-width: 0; text-align: left; height: 64px; gap: 16px; justify-content: start; padding: 0 4px; }
.open-record > svg { color: var(--pine); }
.open-record span { flex: 1; display: grid; min-width: 0; gap: 2px; }
.open-record b, .open-record small { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.open-record b { font-size: 15px; font-weight: 500; }
.open-record small, .open-record time { color: var(--text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.remove svg { width: 16px; height: 16px; }
.remove:hover { color: var(--danger); }
@media (hover: hover) {
  .web-row:not(:hover, :focus-within) .remove { opacity: 0; }
}

.web-reader-split {
  display: grid;
  grid-template-columns: clamp(310px, var(--split), 100% - 320px) minmax(0, 1fr);
  grid-template-rows: 56px auto minmax(0, 1fr);
  grid-template-areas: "tools tabs" "notices notices" "site side";
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
.preview-toolbar, .right-tabs { display: flex; align-items: center; position: relative; min-width: 0; border-bottom: 1px solid var(--border); }
.preview-toolbar { grid-area: tools; padding: 0 13px; gap: 1px; }
.address-form {
  flex: 1;
  min-width: 0;
  height: 34px;
  margin: 0 6px 0 8px;
  padding: 0 12px;
  gap: 9px;
  border-radius: 10px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
}
.address-form:focus-within { background: var(--bg-input); box-shadow: 0 0 0 1px var(--pine), 0 0 0 3px #416b6017; }
.address-form input { font-size: 13px; }
.address-form .icon-button { margin-right: -10px; }
.notices { grid-area: notices; }
.loading-line { position: absolute; left: 0; bottom: -1px; height: 2px; width: 100%; background: var(--pine); }
.toolbar-notice { padding: 8px 16px; font-size: 13px; color: var(--danger); overflow-wrap: anywhere; }
.preview-slot { grid-area: site; overflow: auto; background: var(--bg-input); }
.preview-message { display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 10px; width: min(520px, 100% - 48px); min-height: 100%; margin: 0 auto; padding: 24px 0; color: var(--text-secondary); }
.preview-message h1 { font-size: 20px; font-weight: 600; color: var(--text-primary); }
.preview-message p { font-size: 14px; overflow-wrap: anywhere; max-width: 100%; }
.message-actions { display: flex; flex-wrap: wrap; gap: 9px; margin-top: 12px; }
.resizer { grid-area: side; z-index: 1; width: 9px; cursor: col-resize; display: flex; align-items: center; }
.resizer::before { content: ''; height: 32px; background: var(--border-light); border-radius: 3px; width: 3px; }
.resizer:hover::before, .resizer:focus-visible::before { background: var(--pine); }
.web-split-right { grid-area: side; min-width: 0; min-height: 0; overflow: hidden; border-left: 1px solid var(--border); }
.right-tabs { grid-area: tabs; gap: 5px; padding: 0 18px 0 22px; border-left: 1px solid var(--border); }
.right-tabs > button[aria-pressed] {
  height: 100%;
  font-size: 15px;
  font-weight: 500;
  color: var(--text-secondary);
  padding: 0 4px;
  margin-right: 16px;
  border-radius: 0;
  position: relative;
}
.right-tabs > button[aria-pressed="true"] { color: var(--accent); font-weight: 600; }
.right-tabs > button[aria-pressed="true"]::after { content: ''; position: absolute; bottom: -1px; width: 100%; height: 2px; border-radius: 2px; background: currentColor; }
.web-tab { display: none; }
.history { margin-left: auto; }
.history > summary { display: flex; list-style: none; }
.history > summary:focus-visible, .history select:focus-visible { outline: 2px solid var(--pine); outline-offset: 2px; }
.history-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 16px;
  z-index: 5;
  width: min(360px, 100% - 32px);
  max-height: min(520px, 100vh - 165px);
  overflow: auto;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-input);
  box-shadow: var(--shadow-card);
  font-size: 13px;
}
.history-popover header { margin-bottom: 4px; }
.history-popover label, .history-popover h3 { font-size: 13px; font-weight: 600; }
.history-popover h3 { margin: 16px 0 4px; }
.history-popover select { width: 100%; height: 34px; padding-inline: 8px; border-radius: 7px; background: var(--bg-sidebar); text-overflow: ellipsis; }
.history-popover .page-meta { margin-top: 6px; font-size: 12px; color: var(--text-secondary); }
.history-popover .open-record { gap: 9px; height: 55px; }
.history-popover .open-record b { font-size: 13px; }
.history-popover .open-record[aria-current="true"] { color: var(--pine); }
@media (max-width: 800px) {
  .web-reader-split {
    grid-template-columns: 100%;
    grid-template-areas: "tools" "tabs" "notices" "side";
    grid-template-rows: 48px 44px auto minmax(0, 1fr);
  }
  .web-reader-split.show-web { grid-template-areas: "tools" "tabs" "notices" "site"; }
  .right-tabs, .web-split-right { border-left: 0; }
  .web-tab { display: inline-flex; }
  .web-reader-split:not(.show-web) .preview-slot, .show-web .web-split-right, .resizer { display: none; }
}
@media (max-width: 520px) {
  .landing { padding: 24px 19px 8vh; }
  .recent { padding: 0 3px; }
  .entry { height: 52px; padding-left: 12px; gap: 10px; }
  .entry input { font-size: 15px; }
  .entry .primary-action { height: 34px; padding: 0 14px; }
  .preview-toolbar { padding: 0 8px; }
  .address-form { margin: 0 3px; }
  .right-tabs { padding: 0 10px 0 16px; }
  .right-tabs > button[aria-pressed] { font-size: 14px; margin-right: 12px; }
}
</style>
