<template>
  <div ref="shell" class="document-reader-shell" :data-state="state.phase" :data-generation="state.generation">
    <header class="reader-topbar">
      <button type="button" class="back-button" aria-label="返回文献库" data-action="back" @click="recover('back')">文献库</button>
      <div class="reader-heading">
        <slot name="heading">
          <h1 class="reader-title font-display">{{ document?.title || '文档阅读' }}</h1>
          <p v-if="document" class="reader-meta">{{ formatLabels[document.type] }}</p>
        </slot>
      </div>
      <slot name="header-actions" />
      <button v-if="document && state.phase === 'ready'" type="button" data-action="open-external" @click="recover('open-external')">外部打开</button>
    </header>

    <div v-if="extensions.length" class="reader-mode-switch" :inert="busy" role="group" aria-label="阅读视图">
      <button type="button" data-action="show-content" :aria-pressed="mobilePane === 'content'" @click="switchPane('content')">{{ document?.type === 'pdf' ? '论文原文' : '文档原文' }}</button>
      <button type="button" data-action="show-extensions" :aria-pressed="mobilePane === 'extensions'" @click="switchPane('extensions')">问答与笔记</button>
    </div>

    <div ref="split" class="reader-split" :style="{ '--reader-split-ratio': `${splitRatio}%` }" :class="{ 'has-extensions': extensions.length }">
      <section ref="contentPane" class="reader-content" :class="{ 'mobile-active': mobilePane === 'content' }" data-reader-content tabindex="-1" aria-label="文档原文" :aria-busy="busy">
        <div v-if="capabilities && hasTools" class="reader-toolbar" :class="{ 'pdf-toolbar': document?.type === 'pdf' }" :inert="busy" role="group" aria-label="文档阅读工具">
          <button v-if="capabilities.outline" ref="outlineButton" type="button" data-action="outline" :aria-expanded="panel === 'outline'" @click="togglePanel('outline')">目录</button>
          <button v-if="capabilities.search" ref="searchButton" type="button" data-action="search" :aria-expanded="panel === 'search'" @click="togglePanel('search')">搜索</button>
          <template v-if="capabilities.paginated">
            <button type="button" data-action="previous-page" :disabled="pageState && pageState.page <= 1" aria-label="上一页" @click="turnPage(-1)"><ArrowUp v-if="document?.type === 'pdf'" class="toolbar-icon" aria-hidden="true" /><template v-else>上一页</template></button>
            <span v-if="pageState" class="page-indicator"><input v-model="pageInput" class="page-input" type="text" inputmode="numeric" aria-label="跳转到页码" :aria-invalid="!!pageInputError" :disabled="!pageState.total" @keydown.enter.prevent="submitPage" @focus="pageNotice = ''" @input="pageInputError = ''" @blur="finishPageInput" /> / {{ pageState.total }} 页</span>
            <button type="button" data-action="next-page" :disabled="pageState && pageState.page >= pageState.total" aria-label="下一页" @click="turnPage(1)"><ArrowDown v-if="document?.type === 'pdf'" class="toolbar-icon" aria-hidden="true" /><template v-else>下一页</template></button>
          </template>
          <template v-if="capabilities.zoom">
            <button type="button" data-action="zoom-out" aria-label="缩小文档" @click="changeZoom(document?.type === 'pdf' ? -0.2 : -0.1)"><ZoomOut v-if="document?.type === 'pdf'" class="toolbar-icon" aria-hidden="true" /><template v-else>缩小</template></button>
            <button v-if="canFitWidth" type="button" aria-label="适合宽度" title="点击适合宽度" @click="fitToWidth">{{ Math.round((pageState?.scale ?? zoom) * 100) }}%</button>
            <output v-else aria-label="缩放比例">{{ Math.round(zoom * 100) }}%</output>
            <button type="button" data-action="zoom-in" aria-label="放大文档" @click="changeZoom(document?.type === 'pdf' ? 0.2 : 0.1)"><ZoomIn v-if="document?.type === 'pdf'" class="toolbar-icon" aria-hidden="true" /><template v-else>放大</template></button>
          </template>
          <button v-if="capabilities.typography" ref="typographyButton" type="button" data-action="typography" :aria-expanded="panel === 'typography'" @click="togglePanel('typography')">阅读样式</button>
        </div>

        <p v-if="pageInputError || pageNotice" class="page-input-error" role="alert">{{ pageInputError || pageNotice }}</p>

        <div v-if="panel" ref="navigationPane" class="reader-navigation" @keydown.esc.prevent="closePanel">
          <button type="button" class="close-panel" aria-label="关闭阅读面板" @click="closePanel">关闭</button>
          <nav v-if="panel === 'outline'" aria-label="文档目录">
            <p v-if="outlineStatus === 'loading'" role="status">正在加载目录…</p>
            <p v-else-if="outlineStatus === 'failed'" role="alert">目录加载失败，仍可继续阅读正文。</p>
            <p v-else-if="!outline.length">此文档没有目录。</p>
            <p v-if="outline[0]?.id.startsWith('generated-')">根据正文自动生成，可能不完整</p>
            <ul><li v-for="item in outline" :key="item.id"><button type="button" data-outline-item :style="{ paddingLeft: `${Math.min(Math.max(item.level - 1, 0), 5) * 12 + 8}px` }" @click="go(item.location)">{{ item.title }}</button></li></ul>
          </nav>
          <template v-if="panel === 'search'">
            <form role="search" @submit.prevent="findNext(1)">
              <label>搜索文档<input ref="searchInput" v-model="query" type="search" @keydown.shift.enter.prevent="findNext(-1)" aria-label="搜索文档" /></label>
              <button type="submit">查找</button>
            </form>
            <p v-if="searchError" role="alert">{{ searchError }}</p>
            <p v-if="!searchError || results.length" role="status" aria-live="polite">{{ searching ? '正在搜索…' : `${results.length} 个结果` }}</p>
            <div v-if="results.length && props.document?.type === 'pdf'">
              <button type="button" @click="findNext(-1)">上一处</button>
              <span>{{ selectedHit + 1 }} / {{ results.length }}</span>
              <button type="button" @click="findNext(1)">下一处</button>
            </div>
            <ul><li v-for="(result, index) in results.slice(hitStart, hitStart + hitLimit)" :key="result.id">
              <button type="button" data-search-result :aria-current="selectedHit === hitStart + index" @click="chooseHit(hitStart + index)">
                <template v-if="result.matchStart !== undefined && result.location.position.mode === 'page'">
                  第 {{ result.location.position.page }} 页 · {{ result.text.slice(0, result.matchStart) }}<mark>{{ result.location.quote }}</mark>{{ result.text.slice(result.matchStart + (result.location.quote?.length ?? 0)) }}
                </template>
                <template v-else>{{ result.text }}</template>
              </button>
            </li></ul>
            <button v-if="hitStart" type="button" @click="hitStart -= hitLimit">上一组</button>
            <button v-if="hitStart + hitLimit < results.length" type="button" @click="hitStart += hitLimit">下一组</button>
          </template>
          <div v-if="panel === 'typography'" class="typography-controls">
            <label>正文字号<input ref="fontInput" v-model.number="fontSize" type="range" min="12" max="28" aria-label="正文字号" @input="applyTypography" /></label>
            <label>正文宽度<input v-model.number="contentWidth" type="range" min="52" max="92" step="2" aria-label="正文宽度" @input="applyTypography" /></label>
            <label>正文行距<input v-model.number="lineHeight" type="range" min="1.2" max="2.4" step="0.1" aria-label="正文行距" @input="applyTypography" /></label>
          </div>
        </div>
        <div v-if="warning" class="reader-warning" role="status" aria-live="polite">{{ warning.message }}</div>
        <div v-if="busy" class="reader-placeholder reader-loading" role="status" aria-live="polite">{{ state.phase === 'reloading' ? '正在重新打开文档…' : '正在打开文档…' }}</div>
        <div v-else-if="state.phase === 'error'" ref="errorPanel" class="reader-placeholder" role="alert" tabindex="-1">
          <p>{{ state.error.message }}</p>
          <div class="recovery-actions">
            <button v-for="action in documentErrorPresentation[state.error.code].actions" :key="action" type="button" :data-action="action" @click="recover(action)">{{ recoveryLabels[action] }}</button>
          </div>
        </div>
        <div v-else-if="state.phase === 'idle'" class="reader-placeholder" role="status"><slot name="empty">暂无文档</slot></div>
        <RendererHost
          v-if="component && activeDocument"
          :class="{ 'is-initializing': busy }"
          :inert="busy"
          :aria-hidden="busy ? true : undefined"
          :key="state.generation"
          :component="component"
          :source="activeDocument"
          :generation="state.generation"
          @ready="attach"
          @error="reportError"
          @position-change="persist"
          @select="onSelection"
        />
      </section>
      <div v-if="extensions.length" class="resizer" :inert="busy" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整原文与问答面板宽度" :aria-valuenow="Math.round(splitRatio)" :aria-valuemin="30" :aria-valuemax="75"
        @mousedown.prevent="startResize" @keydown.left.prevent="adjustSplit(-2)" @keydown.right.prevent="adjustSplit(2)" @keydown.home.prevent="splitRatio = 30" @keydown.end.prevent="splitRatio = 75" @dblclick="splitRatio = 58"><span aria-hidden="true" /></div>
      <section v-if="extensions.length" ref="extensionPane" class="reader-extensions" :class="{ 'mobile-active': mobilePane === 'extensions' }" data-reader-extensions :inert="busy" tabindex="-1" aria-label="文档问答与笔记">
        <div class="extension-tabs" role="group" aria-label="文档扩展">
          <button v-for="name in extensions" :key="name" :data-extension="name" type="button" :aria-pressed="activeExtension === name" @click="activeExtension = name"><component :is="name === 'qa' ? ChatLineRound : name === 'summary' ? Document : EditPen" v-if="document?.type === 'pdf'" class="tab-icon" aria-hidden="true" />{{ extensionLabels[name] }}</button>
        </div>
        <template v-for="name in extensions" :key="name">
          <div v-if="activeExtension === name" class="extension-content" :data-slot="name"><slot :name="name" :document="document" :navigate="slotNavigate" :generation="state.generation" /></div>
        </template>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, ref, useSlots, watch } from 'vue'
import RendererHost from './RendererHost.vue'
import { ArrowUp, ArrowDown, ZoomIn, ZoomOut, ChatLineRound, Document, EditPen } from '@element-plus/icons-vue'
import { documentErrorPresentation, useDocumentReader, type DocumentRecoveryAction, type DocumentRendererRegistry } from '../../composables/useDocumentReader'
import type { DocumentDescriptor, DocumentLocation, DocumentSelection } from '../../types/document'

const props = defineProps<{ document: DocumentDescriptor | null; registry: DocumentRendererRegistry }>()
const emit = defineEmits<{
  recovery: [request: { action: Exclude<DocumentRecoveryAction, 'retry'>; documentId: string | null; generation: number }]
  pageCount: [id: string, count: number]
  select: [selection: DocumentSelection]
}>()
const slots = useSlots()
const {
  state, component, activeDocument, capabilities, outline, outlineStatus, results, searching, searchError, warning,
  busy, pageState, canFitWidth, fitToWidth,
  requestOutline, attach, reportError, search, persist, reload, navigate, turnPage, setZoom, setTypography,
} = useDocumentReader({ document: () => props.document, registry: () => props.registry })
const shell = ref<HTMLElement>()
const contentPane = ref<HTMLElement>()
const navigationPane = ref<HTMLElement>()
const extensionPane = ref<HTMLElement>()
const errorPanel = ref<HTMLElement>()
const searchButton = ref<HTMLButtonElement>()
const outlineButton = ref<HTMLButtonElement>()
const typographyButton = ref<HTMLButtonElement>()
const searchInput = ref<HTMLInputElement>()
const fontInput = ref<HTMLInputElement>()
const panel = ref<'outline' | 'search' | 'typography' | null>(null)
const query = ref('')
const submitted = ref('')
const selectedHit = ref(-1)
const hitLimit = 50
const hitStart = ref(0)
watch(query, () => {
  submitted.value = ''
  selectedHit.value = -1
  hitStart.value = 0
  void search('')
})
async function findNext(step: number) {
  if (!query.value.trim() || searching.value) return
  if (submitted.value !== query.value || !results.value.length) {
    submitted.value = query.value
    await search(query.value)
    return
  }
  const count = results.value.length
  await chooseHit(selectedHit.value < 0 ? (step > 0 ? 0 : count - 1) : (selectedHit.value + step + count) % count)
}
async function chooseHit(index: number) {
  const hit = results.value[index]
  if (!hit) return
  selectedHit.value = index
  hitStart.value = index - index % hitLimit
  if (hit.location.searchOffset === undefined) return go(hit.location)
  await navigate(hit.location)
  searchInput.value?.focus({ preventScroll: true })
  navigationPane.value?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest' })
}
const zoom = ref(1)
const pageInput = ref('1')
const pageInputError = ref('')
const pageNotice = ref('')
const fontSize = ref(16)
const lineHeight = ref(1.7)
const contentWidth = ref(76)
const mobilePane = ref<'content' | 'extensions'>('content')
const extensionLabels = computed(() => ({ qa: props.document?.type === 'pdf' ? '论文问答' : '文档问答', summary: props.document?.type === 'pdf' ? '论文摘要' : '文档摘要', notes: '阅读笔记' }))
const formatLabels = { pdf: 'PDF', docx: 'DOCX', markdown: 'Markdown' }
const recoveryLabels: Record<DocumentRecoveryAction, string> = {
  back: '返回文献库', repair: '选择原始文件补回', reimport: '重新导入为新文档', 'open-external': '外部打开', retry: '重试',
}
type Extension = keyof typeof extensionLabels.value
const slotNames = ref(Object.keys(slots))
onBeforeUpdate(() => {
  const names = Object.keys(slots)
  if (names.join('|') !== slotNames.value.join('|')) slotNames.value = names
})
const extensions = computed(() => (Object.keys(extensionLabels.value) as Extension[]).filter(name => capabilities.value?.[name] && slotNames.value.includes(name)))
const toolbarCapabilities = ['outline', 'search', 'paginated', 'zoom', 'typography'] as const
const hasTools = computed(() => toolbarCapabilities.some(name => capabilities.value?.[name]))
const activeExtension = ref<Extension>('qa')
let focusAfterLoad = false
const slotNavigate = computed(() => {
  const generation = state.value.generation
  const documentId = props.document?.id
  return async (location: DocumentLocation) => {
    if (generation !== state.value.generation || documentId !== props.document?.id) return
    await go(location)
  }
})

watch(capabilities, next => {
  if (!next || state.value.phase !== 'ready') return
  const focused = window.document.activeElement as HTMLElement | null
  const revokedPanel = panel.value && !next[panel.value]
  let restoreContentFocus = !!revokedPanel && !!navigationPane.value?.contains(focused)
  if (revokedPanel) panel.value = null
  const actionCapability = {
    search: 'search', outline: 'outline', typography: 'typography',
    'zoom-in': 'zoom', 'zoom-out': 'zoom', 'previous-page': 'paginated', 'next-page': 'paginated',
  } as const
  const focusedAction = focused?.dataset.action as keyof typeof actionCapability | undefined
  if (focusedAction && Object.hasOwn(actionCapability, focusedAction) && !next[actionCapability[focusedAction]]) restoreContentFocus = true
  if (restoreContentFocus) void switchPane('content')
  const focusedExtension = focused?.closest<HTMLElement>('[data-slot]')?.dataset.slot ?? focused?.dataset.extension
  if (extensionPane.value?.contains(focused) && focusedExtension && !next[focusedExtension as Extension]) {
    void switchPane(extensions.value.length ? 'extensions' : 'content')
  }
}, { flush: 'sync' })

watch(extensions, names => {
  const focused = window.document.activeElement as HTMLElement | null
  const focusedExtension = focused?.closest<HTMLElement>('[data-slot]')?.dataset.slot ?? focused?.dataset.extension
  if (!names.includes(activeExtension.value)) activeExtension.value = names[0] ?? 'qa'
  if (names.length && focusedExtension && !names.includes(focusedExtension as Extension)) void switchPane('extensions')
  if (!names.length) {
    mobilePane.value = 'content'
    if (extensionPane.value?.contains(window.document.activeElement)) void switchPane('content')
  }
}, { flush: 'sync' })
watch(() => state.value.generation, () => {
  focusAfterLoad ||= !!shell.value?.contains(window.document.activeElement)
  panel.value = null
  query.value = ''
  zoom.value = 1
  pageInput.value = '1'
  pageNotice.value = ''
  pageInputError.value = ''
  fontSize.value = 16
  lineHeight.value = 1.7
  contentWidth.value = 76
  mobilePane.value = 'content'
}, { flush: 'sync' })
watch(() => state.value.phase, async phase => {
  const generation = state.value.generation
  const hadFocus = focusAfterLoad || !!shell.value?.contains(window.document.activeElement)
  if (phase === 'error') panel.value = null
  await nextTick()
  if (generation !== state.value.generation) return
  if (phase === 'ready' && focusAfterLoad) {
    contentPane.value?.focus()
    focusAfterLoad = false
  } else if (phase === 'error' && hadFocus) {
    errorPanel.value?.querySelector('button')?.focus()
  }
})

async function togglePanel(name: NonNullable<typeof panel.value>) {
  if (state.value.phase !== 'ready' || !capabilities.value?.[name]) return
  const wasContent = mobilePane.value === 'content'
  mobilePane.value = 'content'
  if (panel.value === name && wasContent) return closePanel()
  panel.value = name
  if (name === 'outline') requestOutline()
  const generation = state.value.generation
  await nextTick()
  if (state.value.generation !== generation) return
  if (name === 'search') searchInput.value?.focus()
  else if (name === 'typography') fontInput.value?.focus()
  else contentPane.value?.querySelector<HTMLButtonElement>('[data-outline-item]')?.focus()
}
async function closePanel() {
  const generation = state.value.generation
  const previous = panel.value
  if (previous === 'search' && searching.value) void search('')
  panel.value = null
  await nextTick()
  if (generation !== state.value.generation) return
  const button = previous === 'search' ? searchButton.value : previous === 'outline' ? outlineButton.value : typographyButton.value
  button?.focus()
}
async function switchPane(pane: 'content' | 'extensions') {
  if (pane === 'extensions' && busy.value) return
  mobilePane.value = pane
  const generation = state.value.generation
  await nextTick()
  if (state.value.generation === generation) (pane === 'content' ? contentPane.value : extensionPane.value)?.focus({ preventScroll: true })
}
async function go(location: DocumentLocation) {
  if (state.value.phase !== 'ready') return
  const generation = state.value.generation
  panel.value = null
  // PDF scroll coordinates require the mobile content pane to have layout first.
  await switchPane('content')
  if (generation !== state.value.generation) return
  await navigate(location)
}
async function changeZoom(delta: number) {
  const generation = state.value.generation
  const next = Math.min(3, Math.max(props.document?.type === 'pdf' ? 0.1 : 0.5, Math.round(((pageState.value?.scale ?? zoom.value) + delta) * 10) / 10))
  if (await setZoom(next) && generation === state.value.generation) zoom.value = next
}
function applyTypography() {
  void setTypography({ fontSize: fontSize.value, lineHeight: lineHeight.value, contentWidth: contentWidth.value })
}
function recover(action: DocumentRecoveryAction) {
  if (action === 'retry') {
    focusAfterLoad = true
    void reload()
  } else emit('recovery', { action, documentId: props.document?.id ?? null, generation: state.value.generation })
}
function onSelection(selection: DocumentSelection, generation: number) {
  if (generation === state.value.generation && state.value.phase === 'ready' && capabilities.value?.selection) emit('select', selection)
}
watch(() => pageState.value?.total, total => {
  if (total && activeDocument.value?.type === 'pdf') emit('pageCount', activeDocument.value.id, total)
})
watch(() => pageState.value?.page, () => resetPageInput())
function resetPageInput() {
  pageNotice.value = ''
  pageInput.value = String(pageState.value?.page ?? 1)
  pageInputError.value = ''
}
function validPageInput() {
  const page = Number(pageInput.value.trim())
  return /^\d+$/.test(pageInput.value.trim()) && Number.isSafeInteger(page) && page >= 1 && page <= (pageState.value?.total ?? 0)
}
function finishPageInput() {
  const invalid = !validPageInput()
  resetPageInput()
  if (invalid && pageState.value?.total) pageNotice.value = `页码范围为 1–${pageState.value.total}，已恢复到第 ${pageInput.value} 页`
}
function submitPage() {
  const page = Number(pageInput.value.trim())
  if (!validPageInput()) {
    pageInputError.value = `请输入 1–${pageState.value?.total ?? 0} 之间的整数页码`
    return
  }
  pageInputError.value = ''
  void navigate({ position: { mode: 'page', page } })
}
async function showExtension(name: Extension) {
  if (!extensions.value.includes(name)) return
  activeExtension.value = name
  await switchPane('extensions')
}
const split = ref<HTMLElement>()
const splitRatio = ref(58)
let resizing = false
let previousCursor = ''
let previousUserSelect = ''
function adjustSplit(delta: number) { splitRatio.value = Math.min(75, Math.max(30, splitRatio.value + delta)) }
function startResize() {
  if (resizing) return
  resizing = true
  previousCursor = window.document.body.style.cursor
  previousUserSelect = window.document.body.style.userSelect
  window.document.body.style.cursor = 'col-resize'
  window.document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', resize)
  window.addEventListener('mouseup', stopResize)
  window.addEventListener('blur', stopResize)
}
function resize(event: MouseEvent) {
  const bounds = split.value?.getBoundingClientRect()
  if (resizing && bounds?.width) splitRatio.value = Math.min(75, Math.max(30, (event.clientX - bounds.left) / bounds.width * 100))
}
function stopResize() {
  if (!resizing) return
  resizing = false
  window.document.body.style.cursor = previousCursor
  window.document.body.style.userSelect = previousUserSelect
  window.removeEventListener('mousemove', resize)
  window.removeEventListener('mouseup', stopResize)
  window.removeEventListener('blur', stopResize)
}
watch(() => state.value.generation, stopResize)
watch(extensions, names => { if (!names.length) stopResize() })
onBeforeUnmount(stopResize)
defineExpose({ reload, navigate: go, state, showExtension, switchPane })
</script>

<style scoped>
.document-reader-shell { display: flex; flex-direction: column; height: 100%; overflow: hidden; color: var(--text-primary); background: var(--bg-base); }
.reader-topbar { display: flex; align-items: center; gap: 16px; padding: 11px 20px; min-height: 62px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.reader-heading { flex: 1; min-width: 0; border-left: 1px solid var(--border); padding-left: 16px; }
.reader-title { font-size: 18px; font-weight: 600; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reader-meta { margin-top: 5px; font-size: 11px; color: var(--text-muted); }
button { padding: 8px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-secondary); font-size: 12px; cursor: pointer; }
button:hover, button[aria-pressed='true'], button[aria-expanded='true'] { color: var(--accent); background: var(--accent-dim); }
button:focus-visible, input:focus-visible, [tabindex='-1']:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.reader-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 18px; border-bottom: 1px solid var(--border); background: var(--bg-surface); font-size: 12px; }
.pdf-toolbar { min-height: 51px; flex-shrink: 0; padding: 10px 18px; gap: 4px; background: var(--bg-base); }
.reader-split { display: flex; flex: 1; min-height: 0; overflow: hidden; }
.reader-content { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; background: var(--bg-reader); }
.has-extensions .reader-content { flex: 0 1 var(--reader-split-ratio, 58%); }
.reader-content > .renderer-host { flex: 1; min-height: 0; }
.renderer-host.is-initializing { visibility: hidden; pointer-events: none; }
.reader-loading { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
.reader-extensions { flex: 1; min-width: 300px; display: flex; flex-direction: column; overflow: hidden; container-type: inline-size; background: var(--bg-surface); }
.extension-tabs { display: flex; gap: 20px; padding: 0 20px; min-height: 51px; border-bottom: 1px solid var(--border); }
.extension-tabs button { display: flex; align-items: center; gap: 7px; font-size: 14px; font-weight: 500; padding: 12px 1px; border-radius: 0; border-bottom: 2px solid transparent; white-space: nowrap; }
.extension-tabs button[aria-pressed='true'] { border-bottom-color: var(--accent); background: transparent; font-weight: 600; }
.extension-content { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
.reader-navigation { max-height: 45%; flex-shrink: 0; overflow: auto; padding: 10px 18px; background: var(--bg-surface); border-bottom: 1px solid var(--border); font-size: 12px; }
.reader-navigation ul { list-style: none; }
.reader-navigation li button[aria-current=true] { background: var(--bg-question); color: var(--pine); }
.reader-navigation li button { text-align: left; width: 100%; overflow-wrap: anywhere; }
.close-panel { float: right; }
.reader-navigation form, .typography-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.reader-navigation label { display: flex; align-items: center; gap: 8px; }
.reader-navigation input[type='search'] { min-width: 0; max-width: 100%; width: 180px; padding: 7px; background: var(--bg-base); color: var(--text-primary); border: 1px solid var(--border); border-radius: var(--radius-sm); }
.reader-placeholder { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; padding: 30px; font-size: 13px; line-height: 1.8; text-align: center; color: var(--text-muted); }
.recovery-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
.recovery-actions button { border: 1px solid var(--accent); color: var(--accent); background: var(--accent-dim); }
.reader-warning { padding: 10px 18px; font-size: 12px; background: var(--bg-surface); color: var(--text-secondary); }
.reader-mode-switch { display: none; }
.toolbar-icon { display: block; width: 14px; height: 14px; }
.tab-icon { width: 16px; height: 16px; }
@container (max-width: 370px) {
  .extension-tabs { padding: 0 14px; gap: 15px; }
  .extension-tabs button { font-size: 13px; }
  .tab-icon { display: none; }
}
.page-indicator { color: var(--text-muted); white-space: nowrap; font-size: 12px; }
.page-input { width: 3em; padding: 3px; border: 1px solid transparent; background: transparent; color: var(--text-primary); text-align: center; }
.page-input:focus { border-color: var(--accent); outline: none; }
.page-input-error { padding: 6px 18px; color: var(--text-secondary); font-size: 12px; }
.resizer { display: flex; align-items: center; justify-content: center; width: 7px; background: var(--bg-elevated); border-left: 1px solid var(--border); border-right: 1px solid var(--border); cursor: col-resize; flex-shrink: 0; }
.resizer span { width: 2px; height: 30px; background: var(--border-light); border-radius: 2px; }
.resizer:hover, .resizer:focus-visible { background: var(--accent-dim); }
@media (max-width: 800px) {
  .resizer { display: none; }
  .reader-topbar { gap: 10px; padding: 10px 15px; min-height: 56px; }
  .reader-heading { padding-left: 12px; }
  .reader-title { font-size: 16px; }
  .reader-mode-switch { display: flex; gap: 8px; padding: 7px 18px; border-bottom: 1px solid var(--border); background: var(--bg-surface); }
  .reader-mode-switch button { flex: 1; padding: 9px 8px; }
  .reader-content, .reader-extensions { display: none; width: 100%; min-width: 0; border-left: 0; }
  .reader-content.mobile-active, .reader-extensions.mobile-active { display: flex; flex: 1; }
}
@media (max-width: 520px) {
  .reader-topbar { padding: 12px 14px; gap: 8px; }
  .reader-heading { padding-left: 10px; }
  .reader-title { font-size: 15px; }
  .reader-toolbar { padding: 6px 14px; }
}
</style>
