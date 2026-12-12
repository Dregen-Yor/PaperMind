<template>
  <div class="web-preview-view">
    <header class="preview-toolbar" aria-label="网页问答工具栏">
      <div class="navigation-actions">
        <button type="button" data-action="back" class="icon-button" aria-label="后退" title="后退" :disabled="!previewState.canGoBack" @click="runAction(() => window.preview.back())"><ArrowLeft aria-hidden="true" /></button>
        <button type="button" data-action="forward" class="icon-button" aria-label="前进" title="前进" :disabled="!previewState.canGoForward" @click="runAction(() => window.preview.forward())"><ArrowRight aria-hidden="true" /></button>
      </div>
      <form class="address-form" @submit.prevent="openAddress">
        <span class="address-lock" aria-hidden="true">https</span>
        <input ref="addressInput" v-model="address" type="text" inputmode="url" autocomplete="url" spellcheck="false"
          aria-label="网页地址" placeholder="粘贴 HTTPS 链接" @input="editing = true" @keydown.enter.prevent="openAddress" @keydown.esc.prevent="restoreAddress" />
        <button type="submit" class="open-button" aria-label="打开网页">打开</button>
      </form>
      <div class="page-actions">
        <button type="button" data-action="reload" class="icon-button" aria-label="刷新" title="刷新" :disabled="!previewState.url" @click="runAction(() => window.preview.reload())"><Refresh aria-hidden="true" /></button>
        <button type="button" data-action="external" class="external-button" aria-label="在系统浏览器打开" title="在系统浏览器打开" :disabled="!address.trim() && !previewState.url" @click="openExternal"><TopRight aria-hidden="true" /><span>浏览器打开</span></button>
      </div>
    </header>

    <div class="live-status"><span>实时网页预览</span><span>网页内容不保存；问答与摘要保存在本机</span></div>
    <div v-if="previewState.loading" class="loading-line" role="progressbar" aria-label="正在加载网页" />
    <p v-if="previewState.notice" class="toolbar-notice" role="status">{{ previewState.notice }}</p>
    <p v-if="inputError" class="toolbar-notice" role="alert">{{ inputError }}</p>
    <p v-if="restoringHistory" class="toolbar-notice neutral" role="status">正在读取网页记录…</p>

    <div class="web-mode-switch" role="group" aria-label="网页问答视图">
      <button type="button" aria-label="显示网页面板" :class="{ active: mobilePane === 'web' }" @click="setMobilePane('web')">网页</button>
      <button type="button" aria-label="显示问答面板" :class="{ active: mobilePane === 'qa' }" @click="setMobilePane('qa')">问答</button>
    </div>

    <div ref="readerSplit" class="web-reader-split">
      <main id="web-document" class="web-split-left" :class="{ 'mobile-active': mobilePane === 'web' }" :style="{ flexBasis: splitRatio + '%' }" aria-label="网页内容">
        <div class="preview-stage">
          <div ref="previewSlot" class="preview-slot" @dragover.prevent @drop.prevent="onDrop">
            <div v-if="routeRestoreError" class="preview-message has-error">
              <h1 class="message-title font-display">网页暂时无法打开</h1>
              <p role="alert">{{ routeRestoreError }}</p>
              <div class="message-actions"><button type="button" data-action="retry-history" class="primary-action" @click="restoreRoute">重试打开</button></div>
            </div>
            <div v-else-if="!previewState.visible" class="preview-message" :class="{ 'has-error': previewState.error }">
              <template v-if="previewState.error">
                <h1 class="message-title font-display">网页未能打开</h1>
                <p role="alert">{{ previewState.error }}</p>
                <div class="message-actions">
                  <button v-if="previewState.url" type="button" data-action="retry" class="primary-action" @click="retry">重试</button>
                  <button v-if="previewState.url" type="button" class="secondary-action" @click="openExternal">在系统浏览器打开</button>
                </div>
              </template>
              <template v-else>
                <h1 class="message-title font-display">从链接开始阅读</h1>
                <p>粘贴 HTTPS 链接，按 Enter 直接预览网站</p>
              </template>
            </div>
          </div>
        </div>
      </main>

      <div class="resizer" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整网页与问答面板宽度"
        aria-controls="web-document" :aria-valuenow="Math.round(splitRatio)" aria-valuemin="30" aria-valuemax="75"
        @mousedown.prevent="startResize" @keydown.left.prevent="adjustSplit(-2)" @keydown.right.prevent="adjustSplit(2)"
        @keydown.home.prevent="setSplit(30)" @keydown.end.prevent="setSplit(75)" @dblclick="setSplit(58)"><span aria-hidden="true" /></div>

      <aside class="web-split-right" :class="{ 'mobile-active': mobilePane === 'qa' }">
        <div class="right-tabs" role="group" aria-label="网页问答与摘要">
          <button type="button" class="right-tab" :class="{ active: rightTab === 'chat' }" :aria-pressed="rightTab === 'chat'" @click="rightTab = 'chat'"><el-icon aria-hidden="true"><ChatLineRound /></el-icon> 网页问答</button>
          <button type="button" class="right-tab" :class="{ active: rightTab === 'summary' }" :aria-pressed="rightTab === 'summary'" @click="rightTab = 'summary'"><el-icon aria-hidden="true"><Document /></el-icon> 网页摘要</button>
        </div>
        <div v-show="rightTab === 'chat'" class="right-pane-content">
          <WebQaPanel ref="qaPanel" :session="qaSession" :sessions="qaPage ? qa.sessions.value : []"
            :pages="history.pages.value" :selected-page-id="qaPage?.id" :entry-url="qaEntryUrl"
            :target-url="targetUrl" :busy="qa.busy.value" :restoring-history="restoringHistory || !qaPage" :error="qa.error.value"
            :streamed-text="qa.streamedText.value" :can-ask="canAsk" :model-name="chatStore.chatProfile.name"
            :profiles="chatStore.profiles" :profile-id="chatStore.chatProfile.id"
            @select-profile="chatStore.setChatProfileId($event)" @send="sendQuestion" @retry="retryQuestion"
            @stop="qa.stop" @new="startNewSession" @load="loadSession" @select-page="selectPage"
            @remove-page="removePage" @open-source="openSavedSource" />
        </div>
        <WebAbstractPanel v-if="rightTab === 'summary'" :page="history.selectedPage.value"
          :summaries="webSummary.summaries.value" :selected="webSummary.selectedSummary.value"
          :source-match="webSummary.sourceMatch.value"
          :comparison-error="history.comparisonError.value || previewState.error || routeRestoreError"
          :busy="webSummary.busy.value" :loading="webSummary.cacheLoading.value"
          :progress="webSummary.progress.value" :error="webSummary.error.value"
          @select-summary="webSummary.selectSummary" @generate="generateWebSummary" @stop="webSummary.cancel()" />
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { routeLocationKey } from 'vue-router'
import { ArrowLeft, ArrowRight, ChatLineRound, Document, Refresh, TopRight } from '@element-plus/icons-vue'
import { ElMessageBox } from 'element-plus'
import { latestWebSession } from '../utils/readingMap'
import { isAllowedExternalUrl, normalizePreviewUrl } from '../utils/webPreviewUrl'
import type { PreviewBounds, PreviewState } from '../types/webPreview'
import WebQaPanel from '../components/WebQaPanel.vue'
import WebAbstractPanel from '../components/WebAbstractPanel.vue'
import { useWebQa } from '../composables/useWebQa'
import { useWebSummary } from '../composables/useWebSummary'
import { useWebPageHistory } from '../composables/useWebPageHistory'
import { useChatStore } from '../stores/chat'
import { useWebQaDraftStore } from '../stores/webQaDrafts'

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
const qaPanel = ref<InstanceType<typeof WebQaPanel>>()
let contextVersion = 0
const resolvingQuestion = ref(false)
const loadingSession = ref(false)
const rightTab = ref<'chat' | 'summary'>('chat')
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
const qaSession = computed(() => qaPage.value ? qa.currentSession.value : null)
const qaEntryUrl = computed(() => qaPage.value?.entryUrl ?? targetUrl.value)
const canAsk = computed(() => !!targetUrl.value && !previewState.value.loading && !!history.selectedPage.value
  && !restoringHistory.value && !loadingSession.value && !resolvingQuestion.value)
const superseded = (cause: unknown) => cause instanceof Error && cause.message === '网页选择已变化'

function changeContext() {
  contextVersion++
  resolvingQuestion.value = false
  loadingSession.value = false
}

function measuredBounds(): PreviewBounds {
  const hidden = mobilePane.value === 'qa' && window.matchMedia('(max-width: 800px)').matches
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
function setMobilePane(pane: 'web' | 'qa') { mobilePane.value = pane }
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
  qa.newSession()
}
async function loadSession(id: string) {
  if (!qaPage.value) return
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
async function openSavedSource() {
  const url = qa.currentSession.value?.messages.findLast(message => message.role === 'user')?.sourceUrl
    ?? history.selectedPage.value?.entryUrl
  if (url) await openUrl(url)
}
function syncAddress(fallback: string) {
  if (!editing.value) address.value = previewState.value.url || fallback
}
async function openUrl(url: string) {
  changeContext()
  const version = ++routeVersion
  restoringHistory.value = true
  inputError.value = ''
  try {
    const page = await history.openExplicit(url, measuredBounds())
    if (version === routeVersion) syncAddress(page.lastFinalUrl)
  } catch (cause) {
    if (!superseded(cause)) inputError.value = cause instanceof Error ? cause.message : '网页未能打开，请重试。'
  } finally {
    if (version === routeVersion) restoringHistory.value = false
  }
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
async function selectPage(id: string) {
  changeContext()
  cancelRouteRestore()
  const version = routeVersion
  restoringHistory.value = true
  inputError.value = ''
  try {
    const selected = await history.selectPage(id, measuredBounds())
    if (!selected || version !== routeVersion) return
    syncAddress(history.selectedPage.value?.lastFinalUrl ?? address.value)
  } catch (cause) {
    if (!superseded(cause)) inputError.value = cause instanceof Error ? cause.message : '网页暂时无法打开'
  } finally {
    if (version === routeVersion) restoringHistory.value = false
  }
}
async function removePage(id: string) {
  try {
    await ElMessageBox.confirm('将删除此网页记录、全部问答会话和摘要。确认删除？', '删除网页记录', { type: 'warning' })
  } catch { return }
  try {
    const page = history.pages.value.find(item => item.id === id)
    webSummary.cancelPage(id)
    await history.removePage(id)
    if (page) drafts.removePage(page.entryUrl)
    if (!history.selectedPage.value) await window.preview.close().catch(() => {})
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
    await history.refreshPages()
    if (!mounted || version !== routeVersion || !pageId) return
    const page = history.pages.value.find(item => item.id === pageId)
    if (!page) throw new Error('此网页记录已不存在，请返回阅读星图刷新。')
    const sessions = await window.db.webQa.listSessions(pageId)
    if (!mounted || version !== routeVersion) return
    const session = latestWebSession(sessions, pageId, sessionId)
    await history.selectPage(pageId, measuredBounds(), session?.id)
    if (!mounted || version !== routeVersion) return
    syncAddress(history.selectedPage.value?.lastFinalUrl ?? page.entryUrl)
  } catch (cause) {
    if (mounted && version === routeVersion) routeRestoreError.value = cause instanceof Error ? cause.message : '网页记录读取失败'
  } finally {
    if (mounted && version === routeVersion) restoringHistory.value = false
  }
}

onMounted(async () => {
  mounted = true
  unsubscribe = window.preview.onState(next => {
    const previous = previewState.value
    const changed = previous.navigationGeneration !== next.navigationGeneration || previous.url !== next.url
    if (changed || next.loading && !previous.loading || next.error) {
      changeContext()
      history.invalidateNavigation()
    }
    previewState.value = next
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
  if (previewSlot.value) observer.observe(previewSlot.value)
  if (readerSplit.value) observer.observe(readerSplit.value)
  window.addEventListener('resize', syncBounds)
  window.visualViewport?.addEventListener('resize', syncBounds)
  document.addEventListener('transitionend', syncAfterTransition)
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', stopResize)
  await nextTick()
  addressInput.value?.focus()
  void restoreRoute()
})
onBeforeUnmount(() => {
  mounted = false
  routeVersion++
  stopResize()
  observer?.disconnect()
  unsubscribe?.()
  window.removeEventListener('resize', syncBounds)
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
// A toolbar notice can move the slot without changing its size.
watch([previewState, inputError, restoringHistory, splitRatio, mobilePane], syncBounds, { flush: 'post' })
</script>

<style scoped>
.web-preview-view { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--bg-base); }
.preview-toolbar { display: flex; align-items: center; gap: 12px; min-height: 64px; padding: 10px 20px; border-bottom: 1px solid var(--border); background: var(--bg-surface); flex-shrink: 0; }
.navigation-actions, .page-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.icon-button, .external-button, .open-button { display: inline-flex; align-items: center; justify-content: center; border: 0; cursor: pointer; color: var(--text-secondary); background: transparent; }
.icon-button { width: 40px; height: 40px; border-radius: var(--radius-sm); }
.icon-button svg, .external-button svg { width: 17px; height: 17px; }
.icon-button:hover:not(:disabled), .external-button:hover:not(:disabled) { color: var(--accent); background: var(--bg-hover); }
.icon-button:disabled, .external-button:disabled { opacity: .38; cursor: default; }
.address-form { display: flex; align-items: center; gap: 8px; min-width: 0; height: 40px; flex: 1; padding: 0 4px 0 12px; border: 1px solid var(--border-light); border-radius: 7px; background: var(--bg-base); }
.address-form:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-dim); }
.address-lock { flex-shrink: 0; font-size: 10px; font-weight: 600; color: var(--success); }
.address-form input { flex: 1; width: 100%; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--text-primary); font-size: 13px; }
.open-button { height: 30px; padding: 0 11px; border-radius: 5px; color: var(--accent); font-size: 12px; font-weight: 600; }
.external-button { gap: 6px; height: 40px; padding: 0 10px; border-radius: var(--radius-sm); font-size: 12px; white-space: nowrap; }
.live-status { display: flex; justify-content: space-between; gap: 12px; padding: 7px 20px; border-bottom: 1px solid var(--border); background: var(--bg-surface); color: var(--text-muted); font-size: 11px; }
.loading-line { height: 2px; flex-shrink: 0; background: var(--accent); }
.toolbar-notice { margin: 0; padding: 7px 20px; border-bottom: 1px solid var(--border); color: var(--danger); background: var(--danger-dim); font-size: 12px; }
.toolbar-notice.neutral { color: var(--text-secondary); background: var(--bg-surface); }
.web-reader-split { display: flex; flex: 1; min-height: 0; overflow: hidden; }
.web-split-left { display: flex; flex-direction: column; height: 100%; min-width: 0; overflow: hidden; flex-grow: 0; flex-shrink: 1; }
.web-split-right { display: flex; flex-direction: column; flex: 1; min-width: 340px; height: 100%; overflow: hidden; border-left: 1px solid var(--border); }
.right-tabs { display: flex; align-items: stretch; gap: 22px; padding: 0 20px; min-height: 51px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.right-tab { display: flex; align-items: center; gap: 7px; padding: 15px 1px 13px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--text-muted); cursor: pointer; font-size: 12px; }
.right-tab.active { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.right-pane-content, .web-split-right > .web-abstract-panel { flex: 1; min-height: 0; }
.right-pane-content { overflow: hidden; }
.resizer { display: flex; align-items: center; justify-content: center; width: 7px; flex-shrink: 0; border-left: 1px solid var(--border); border-right: 1px solid var(--border); background: var(--bg-elevated); cursor: col-resize; }
.resizer span { width: 2px; height: 30px; border-radius: 2px; background: var(--border-light); }
.preview-stage { flex: 1; height: 100%; min-height: 0; padding: 12px; background: var(--bg-reader); }
.preview-slot { position: relative; width: 100%; height: 100%; min-height: 0; background: var(--bg-surface); }
.preview-message { display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 10px; width: min(520px, calc(100% - 48px)); height: 100%; margin: 0 auto; color: var(--text-secondary); }
.message-title { margin: 0; font-size: clamp(23px, 3vw, 30px); font-weight: 500; color: var(--text-primary); }
.message-actions { display: flex; gap: 9px; margin-top: 12px; }
.primary-action, .secondary-action { min-height: 38px; padding: 0 14px; border-radius: 6px; border: 1px solid var(--accent); cursor: pointer; font-size: 12px; }
.primary-action { color: var(--bg-surface); background: var(--accent); }
.secondary-action { color: var(--accent); background: transparent; }
.web-mode-switch { display: none; }
@media (max-width: 800px) {
  .web-mode-switch { display: flex; gap: 8px; padding: 7px 18px; border-bottom: 1px solid var(--border); background: var(--bg-surface); }
  .web-mode-switch button { flex: 1; padding: 9px; border: 0; border-radius: 6px; background: transparent; color: var(--text-secondary); }
  .web-mode-switch button.active { background: var(--accent-dim); color: var(--accent); }
  .web-split-left, .web-split-right { display: none; flex-basis: 100% !important; width: 100%; min-width: 0; }
  .web-split-left.mobile-active, .web-split-right.mobile-active { display: flex; }
  .resizer { display: none; }
}
@media (max-width: 520px) { .preview-toolbar { flex-wrap: wrap; } .address-form { order: -1; flex-basis: 100%; } .external-button span { display: none; } .live-status { flex-direction: column; } }
</style>
