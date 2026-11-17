<template>
  <div ref="shell" class="document-reader-shell" :data-state="state.phase" :data-generation="state.generation">
    <header class="reader-topbar">
      <button type="button" class="back-button" aria-label="返回文献库" data-action="back" @click="recover('back')">文献库</button>
      <div class="reader-heading">
        <h1 class="reader-title font-display">{{ document?.title || '文档阅读' }}</h1>
        <p v-if="document" class="reader-meta">{{ formatLabels[document.type] }}</p>
      </div>
      <button v-if="document && state.phase === 'ready'" type="button" data-action="open-external" @click="recover('open-external')">外部打开</button>
    </header>

    <div v-if="capabilities && hasTools" class="reader-toolbar" :inert="busy" role="group" aria-label="文档阅读工具">
      <button v-if="capabilities.outline" ref="outlineButton" type="button" data-action="outline" :aria-expanded="panel === 'outline'" @click="togglePanel('outline')">目录</button>
      <button v-if="capabilities.search" ref="searchButton" type="button" data-action="search" :aria-expanded="panel === 'search'" @click="togglePanel('search')">搜索</button>
      <template v-if="capabilities.paginated">
        <button type="button" data-action="previous-page" aria-label="上一页" @click="turnPage(-1)">上一页</button>
        <button type="button" data-action="next-page" aria-label="下一页" @click="turnPage(1)">下一页</button>
      </template>
      <template v-if="capabilities.zoom">
        <button type="button" data-action="zoom-out" aria-label="缩小文档" @click="changeZoom(-0.1)">缩小</button>
        <output aria-label="缩放比例">{{ Math.round(zoom * 100) }}%</output>
        <button type="button" data-action="zoom-in" aria-label="放大文档" @click="changeZoom(0.1)">放大</button>
      </template>
      <button v-if="capabilities.typography" ref="typographyButton" type="button" data-action="typography" :aria-expanded="panel === 'typography'" @click="togglePanel('typography')">阅读样式</button>
    </div>

    <div v-if="extensions.length" class="reader-mode-switch" :inert="busy" role="group" aria-label="阅读视图">
      <button type="button" data-action="show-content" :aria-pressed="mobilePane === 'content'" @click="switchPane('content')">文档原文</button>
      <button type="button" data-action="show-extensions" :aria-pressed="mobilePane === 'extensions'" @click="switchPane('extensions')">问答与笔记</button>
    </div>

    <div class="reader-split" :class="{ 'has-extensions': extensions.length }">
      <section ref="contentPane" class="reader-content" :class="{ 'mobile-active': mobilePane === 'content' }" data-reader-content tabindex="-1" aria-label="文档原文" :aria-busy="busy">
        <div v-if="panel" ref="navigationPane" class="reader-navigation" @keydown.esc.prevent="closePanel">
          <button type="button" class="close-panel" aria-label="关闭阅读面板" @click="closePanel">关闭</button>
          <nav v-if="panel === 'outline'" aria-label="文档目录">
            <p v-if="!outline.length">此文档没有目录。</p>
            <ul><li v-for="item in outline" :key="item.id"><button type="button" data-outline-item :style="{ paddingLeft: `${Math.min(Math.max(item.level - 1, 0), 5) * 12 + 8}px` }" @click="go(item.location)">{{ item.title }}</button></li></ul>
          </nav>
          <template v-if="panel === 'search'">
            <form role="search" @submit.prevent="search(query)">
              <label>搜索文档<input ref="searchInput" v-model="query" type="search" aria-label="搜索文档" /></label>
              <button type="submit">查找</button>
            </form>
            <p role="status" aria-live="polite">{{ searching ? '正在搜索…' : `${results.length} 个结果` }}</p>
            <ul><li v-for="result in results" :key="result.id"><button type="button" data-search-result @click="go(result.location)">{{ result.text }}</button></li></ul>
          </template>
          <div v-if="panel === 'typography'" class="typography-controls">
            <label>正文字号<input ref="fontInput" v-model.number="fontSize" type="range" min="12" max="28" aria-label="正文字号" @input="applyTypography" /></label>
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
        <p v-else-if="state.phase === 'idle'" class="reader-placeholder" role="status">选择一份文档开始阅读。</p>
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
      <section v-if="extensions.length" ref="extensionPane" class="reader-extensions" :class="{ 'mobile-active': mobilePane === 'extensions' }" data-reader-extensions :inert="busy" tabindex="-1" aria-label="文档问答与笔记">
        <div class="extension-tabs" role="group" aria-label="文档扩展">
          <button v-for="name in extensions" :key="name" :data-extension="name" type="button" :aria-pressed="activeExtension === name" @click="activeExtension = name">{{ extensionLabels[name] }}</button>
        </div>
        <template v-for="name in extensions" :key="name">
          <div v-if="activeExtension === name" class="extension-content" :data-slot="name"><slot :name="name" :document="document" :navigate="slotNavigate" :generation="state.generation" /></div>
        </template>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUpdate, ref, useSlots, watch } from 'vue'
import RendererHost from './RendererHost.vue'
import { documentErrorPresentation, useDocumentReader, type DocumentRecoveryAction, type DocumentRendererRegistry } from '../../composables/useDocumentReader'
import type { DocumentDescriptor, DocumentLocation, DocumentSelection } from '../../types/document'

const props = defineProps<{ document: DocumentDescriptor | null; registry: DocumentRendererRegistry }>()
const emit = defineEmits<{
  recovery: [request: { action: Exclude<DocumentRecoveryAction, 'retry'>; documentId: string | null; generation: number }]
  select: [selection: DocumentSelection]
}>()
const slots = useSlots()
const {
  state, component, activeDocument, capabilities, outline, results, searching, warning, busy,
  attach, reportError, search, persist, reload, navigate, turnPage, setZoom, setTypography,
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
const zoom = ref(1)
const fontSize = ref(16)
const lineHeight = ref(1.7)
const mobilePane = ref<'content' | 'extensions'>('content')
const extensionLabels = { qa: '文档问答', summary: '文档摘要', notes: '阅读笔记' }
const formatLabels = { pdf: 'PDF', docx: 'DOCX', markdown: 'Markdown' }
const recoveryLabels: Record<DocumentRecoveryAction, string> = {
  back: '返回文献库', repair: '选择原始文件补回', reimport: '重新导入为新文档', 'open-external': '外部打开', retry: '重试',
}
type Extension = keyof typeof extensionLabels
const slotNames = ref(Object.keys(slots))
onBeforeUpdate(() => {
  const names = Object.keys(slots)
  if (names.join('|') !== slotNames.value.join('|')) slotNames.value = names
})
const extensions = computed(() => (Object.keys(extensionLabels) as Extension[]).filter(name => capabilities.value?.[name] && slotNames.value.includes(name)))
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
  if (!names.includes(activeExtension.value)) activeExtension.value = names[0] ?? 'qa'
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
  fontSize.value = 16
  lineHeight.value = 1.7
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
  if (state.value.generation === generation) (pane === 'content' ? contentPane.value : extensionPane.value)?.focus()
}
async function go(location: DocumentLocation) {
  const generation = state.value.generation
  if (await navigate(location) && generation === state.value.generation) {
    panel.value = null
    await switchPane('content')
  }
}
async function changeZoom(delta: number) {
  const generation = state.value.generation
  const next = Math.min(3, Math.max(0.5, Math.round((zoom.value + delta) * 10) / 10))
  if (await setZoom(next) && generation === state.value.generation) zoom.value = next
}
function applyTypography() {
  void setTypography({ fontSize: fontSize.value, lineHeight: lineHeight.value })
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
defineExpose({ reload, navigate: go, state })
</script>

<style scoped>
.document-reader-shell { display: flex; flex-direction: column; height: 100%; overflow: hidden; color: var(--text-primary); background: var(--bg-base); }
.reader-topbar { display: flex; align-items: center; gap: 22px; padding: 18px 24px; min-height: 82px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.reader-heading { flex: 1; min-width: 0; border-left: 1px solid var(--border); padding-left: 22px; }
.reader-title { font-size: 18px; font-weight: 600; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reader-meta { margin-top: 5px; font-size: 11px; color: var(--text-muted); }
button { padding: 8px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-secondary); font-size: 12px; cursor: pointer; }
button:hover, button[aria-pressed='true'], button[aria-expanded='true'] { color: var(--accent); background: var(--accent-dim); }
button:focus-visible, input:focus-visible, [tabindex='-1']:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.reader-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 6px 18px; border-bottom: 1px solid var(--border); background: var(--bg-surface); font-size: 12px; }
.reader-split { display: flex; flex: 1; min-height: 0; overflow: hidden; }
.reader-content { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; background: var(--bg-reader); }
.has-extensions .reader-content { flex: 0 1 58%; }
.reader-content > .renderer-host { flex: 1; min-height: 0; }
.renderer-host.is-initializing { visibility: hidden; pointer-events: none; }
.reader-loading { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
.reader-extensions { flex: 1; min-width: 300px; display: flex; flex-direction: column; overflow: hidden; border-left: 7px solid var(--border); background: var(--bg-surface); }
.extension-tabs { display: flex; gap: clamp(10px, 2vw, 22px); padding: 0 20px; min-height: 51px; border-bottom: 1px solid var(--border); }
.extension-tabs button { padding: 15px 1px 13px; border-radius: 0; border-bottom: 2px solid transparent; white-space: nowrap; }
.extension-tabs button[aria-pressed='true'] { border-bottom-color: var(--accent); background: transparent; font-weight: 600; }
.extension-content { flex: 1; min-height: 0; overflow: auto; }
.reader-navigation { max-height: 45%; flex-shrink: 0; overflow: auto; padding: 10px 18px; background: var(--bg-surface); border-bottom: 1px solid var(--border); font-size: 12px; }
.reader-navigation ul { list-style: none; }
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
@media (max-width: 800px) {
  .reader-topbar { gap: 12px; padding: 15px 18px; min-height: 74px; }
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
