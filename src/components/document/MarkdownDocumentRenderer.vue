<template>
  <div ref="scroll" class="markdown-document-scroll" tabindex="0" aria-label="Markdown 文档" @scroll.passive="positionChanged">
    <p v-if="warning" class="markdown-document-warning" role="status">{{ warning }}</p>
    <article ref="article" class="markdown-body markdown-document-body" :style="typographyStyle" @click="openLink" @auxclick="openLink" @keydown="keyLink" @error.capture="imageFailed" @mouseup="select" @keyup="select" v-html="html" />
  </div>
</template>

<script setup lang="ts">
import { indexFlowAnchors } from '../../utils/flowAnchors'
import { computed, nextTick, onBeforeUnmount, reactive, ref } from 'vue'
import type { DocumentCapabilities, DocumentDescriptor, DocumentLocation, DocumentPosition, DocumentSelection } from '../../types/document'
import type { DocumentRendererContext, DocumentRendererExpose } from '../../composables/useDocumentReader'
import { buildMarkdownDocumentModel, documentHttpsUrl, searchMarkdownDocument, type MarkdownDocumentModel } from '../../utils/documentMarkdown'
import '../../styles/markdown.css'

const props = defineProps<{ source: DocumentDescriptor }>()
const emit = defineEmits<{ select: [selection: DocumentSelection]; 'position-change': [] }>()
const scroll = ref<HTMLElement>()
const article = ref<HTMLElement>()
const html = ref('')
const warning = ref('')
const typography = reactive({ fontSize: 16, lineHeight: 1.7, contentWidth: 76 })
const typographyStyle = computed(() => ({ fontSize: `${typography.fontSize}px`, lineHeight: typography.lineHeight, maxWidth: `${typography.contentWidth}ch` }))
const capabilities = reactive<DocumentCapabilities>({
  outline: true, search: true, selection: true, paginated: false, zoom: false,
  typography: true, highlights: false, notes: false, qa: false, summary: false,
})
let context: DocumentRendererContext | undefined
let identity: DocumentDescriptor | undefined
let disposed = false
let ready = false
let anchors: ReturnType<typeof indexFlowAnchors> | undefined
let model: MarkdownDocumentModel | undefined
const requests = new AbortController()
const current = () => !disposed && !!context && !context.signal.aborted && context.isCurrent()
  && !!identity && props.source.id === identity.id && props.source.type === identity.type
  && props.source.sourceHash === identity.sourceHash && props.source.sourceUrl === identity.sourceUrl
const clamp = (value: number, min = 0, max = 1) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min
function abort() { void dispose() }
async function load(source: DocumentDescriptor, _generation: number, nextContext: DocumentRendererContext) {
  if (disposed || identity) throw new Error('文档阅读器已结束')
  identity = { ...source }
  context = nextContext
  if (!current()) return
  if (source.type !== 'markdown' || !/^[a-z0-9_-]{1,200}$/i.test(source.id)
    || source.sourceUrl !== `papermind-document://${source.id.toLowerCase()}/source`) throw new Error('文档地址无效')
  context.signal.addEventListener('abort', abort, { once: true })
  const [response, resources] = await Promise.all([
    fetch(source.sourceUrl, { signal: requests.signal, credentials: 'omit', redirect: 'error' }),
    window.db.document.resources(source.id).catch(() => null),
  ])
  if (!current()) return
  if (!response.ok) throw new Error('文档未能读取')
  const bytes = await response.arrayBuffer()
  if (!current()) return
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  if (!current()) return
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  if (hash !== source.sourceHash || bytes.byteLength !== source.sourceSize) throw new Error('文档内容已改变')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const rendered = buildMarkdownDocumentModel(text, resources ?? [], source.id)
  if (!current()) return
  model = rendered
  html.value = rendered.html
  warning.value = resources === null || rendered.missingImages ? '部分图片不可用，仍可阅读正文。' : ''
  await nextTick()
  if (current() && article.value) {
    anchors = indexFlowAnchors(article.value)
    ready = true
  }
}
async function dispose() {
  if (disposed) return
  disposed = true
  ready = false
  anchors?.dispose()
  anchors = undefined
  requests.abort()
  context?.signal.removeEventListener('abort', abort)
  model = undefined
  html.value = ''
  warning.value = ''
  for (const key of Object.keys(capabilities) as Array<keyof DocumentCapabilities>) capabilities[key] = false
}
function getPosition(): DocumentPosition {
  const viewport = scroll.value
  if (!viewport || !current() || !ready) return { mode: 'flow', scrollRatio: 0 }
  const top = viewport.getBoundingClientRect().top
  const anchor = anchors?.at(top + 8)
  return { mode: 'flow', ...(anchor ? { anchor } : {}), scrollRatio: clamp(viewport.scrollTop / Math.max(1, viewport.scrollHeight - viewport.clientHeight)) }
}
async function restorePosition(position: DocumentPosition) {
  if (!current() || !ready || !scroll.value || position.mode !== 'flow') return
  const target = anchors?.get(position.anchor)
  if (target) scroll.value.scrollTop += target.getBoundingClientRect().top - scroll.value.getBoundingClientRect().top
  else scroll.value.scrollTop = clamp(position.scrollRatio) * Math.max(0, scroll.value.scrollHeight - scroll.value.clientHeight)
}
async function navigate(location: DocumentLocation) { await restorePosition(location.position) }
function getSelection(): DocumentSelection | null {
  if (!current() || !ready || !article.value) return null
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  if (!article.value.contains(range.startContainer) || !article.value.contains(range.endContainer)) return null
  const text = selection.toString().trim()
  if (!text) return null
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const anchor = start?.closest<HTMLElement>('[data-document-anchor]')?.dataset.documentAnchor
  const position = getPosition()
  return { text, location: { position: position.mode === 'flow' && anchor ? { ...position, anchor } : position } }
}
function select() {
  const selection = getSelection()
  if (selection) emit('select', selection)
}
function positionChanged() { if (current() && ready) emit('position-change') }
function openLink(event: Event) {
  const link = event.target instanceof Element ? event.target.closest('a') : null
  if (!link || !article.value?.contains(link)) return
  event.preventDefault()
  if (event instanceof MouseEvent && event.type === 'auxclick' && event.button !== 1) return
  if (!current() || !ready) return
  const targetAnchor = link.getAttribute('data-document-target')
  if (targetAnchor) {
    const target = anchors?.get(targetAnchor)
    if (target && scroll.value) {
      scroll.value.scrollTop += target.getBoundingClientRect().top - scroll.value.getBoundingClientRect().top
      if (target instanceof HTMLElement) target.focus({ preventScroll: true })
    }
    return
  }
  const url = documentHttpsUrl(link.getAttribute('data-document-href') ?? '')
  if (url) void window.db.document.openExternalUrl(url).catch(() => {
    if (current()) warning.value = '链接未能打开，请稍后重试。'
  })
}
function keyLink(event: KeyboardEvent) { if (event.key === 'Enter') openLink(event) }
function imageFailed(event: Event) {
  if (!current() || !(event.target instanceof HTMLImageElement) || !article.value?.contains(event.target)) return
  const placeholder = document.createElement('span')
  placeholder.className = 'document-image-unavailable'
  placeholder.textContent = '[图片不可用]'
  event.target.replaceWith(placeholder)
  warning.value = '部分图片不可用，仍可阅读正文。'
}
const adapter: DocumentRendererExpose = {
  capabilities, load, dispose, navigate, getPosition, restorePosition, getSelection,
  async outline() { return current() && ready && model ? model.outline : [] },
  async search(query) { return current() && ready && model ? searchMarkdownDocument(model, query) : [] },
  setTypography(settings) {
    anchors?.invalidate()
    if (!current() || !ready) return
    typography.fontSize = clamp(settings.fontSize, 12, 28)
    typography.lineHeight = clamp(settings.lineHeight, 1.2, 2.4)
    if (settings.contentWidth !== undefined) typography.contentWidth = clamp(settings.contentWidth, 52, 92)
  },
}
onBeforeUnmount(() => { void dispose() })
defineExpose(adapter)
</script>

<style scoped>
.markdown-document-scroll { height: 100%; min-height: 0; overflow: auto; overscroll-behavior: contain; background: var(--bg-surface); }
.markdown-document-body { box-sizing: border-box; max-width: 76ch; margin: 0 auto; padding: 36px 28px 80px; color: var(--text-primary); font-family: var(--font-reading); }
.markdown-document-warning { margin: 16px 28px 0; color: var(--text-secondary); font-size: 13px; }
.markdown-document-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (max-width: 520px) { .markdown-document-body { padding: 24px 16px 48px; } .markdown-document-warning { margin-inline: 16px; } }
</style>
