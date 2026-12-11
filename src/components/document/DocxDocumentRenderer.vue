<template>
  <div ref="scroll" class="docx-document-scroll" tabindex="0" aria-label="Word 文档" @scroll.passive="positionChanged" @mouseup="select" @keyup="select">
    <p v-if="warning" class="docx-document-warning" role="status">{{ warning }}</p>
    <div ref="host" class="docx-document-host" />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, reactive, ref } from 'vue'
import { renderAsync } from 'docx-preview'
import type { DocumentCapabilities, DocumentDescriptor, DocumentLocation, DocumentPosition, DocumentSelection } from '../../types/document'
import type { DocumentOutlineItem, DocumentRendererContext, DocumentRendererExpose } from '../../composables/useDocumentReader'
import { searchDocumentTextIndex, type DocumentTextBlock } from '../../utils/documentTextIndex'
import { collectObjectUrls, docxHeadingClasses, DOCX_RENDER_OPTIONS, findTextRange, indexDocxTree, sanitizeDocxTree } from '../../utils/docxRenderPolicy'
import { documentHttpsUrl } from '../../utils/documentUrl'

const props = defineProps<{ source: DocumentDescriptor }>()
const emit = defineEmits<{ select: [selection: DocumentSelection]; 'position-change': [] }>()
const scroll = ref<HTMLElement>()
const host = ref<HTMLElement>()
const warning = ref('')
const capabilities = reactive<DocumentCapabilities>({
  outline: true, search: true, selection: true, paginated: false, zoom: false,
  typography: true, highlights: false, notes: false, qa: false, summary: false,
})
// Styles the renderer owns. Document styles are appended after sanitization
// and cannot reach outside this shadow tree.
const baseStyle = `
:host { display: block; }
.docx-document-flow { zoom: var(--docx-zoom, 1); }
.docx-wrapper { background: transparent !important; padding: 24px 16px 64px !important; }
.docx-wrapper > section.docx { box-shadow: 0 1px 4px rgba(0, 0, 0, .2) !important; margin-bottom: 24px !important; max-width: none; }
.docx-document-flow[data-content-width] .docx-wrapper > section.docx { width: var(--docx-content-width) !important; min-height: 0 !important; }
.docx-document-flow[data-line-height] p { line-height: var(--docx-line-height) !important; }
[data-document-anchor] { scroll-margin-top: 24px; }
a[data-document-href], a[data-document-target] { cursor: pointer; color: #1a5fb4 !important; text-decoration: underline !important; }
a[aria-disabled] { text-decoration: underline dotted !important; }
a:focus-visible, [data-document-anchor]:focus-visible { outline: 2px solid #1a5fb4; outline-offset: 2px; }
.document-image-unavailable { color: #666; font-size: .9em; }
::highlight(papermind-document-search) { background: #ffe08a; color: #000; }
/* A fixed Word page is unreadable on a narrow window: reflow it to the viewport. */
@media (max-width: 640px) {
  .docx-wrapper { padding: 8px 0 48px !important; align-items: stretch !important; }
  .docx-document-flow .docx-wrapper > section.docx, .docx-document-flow[data-content-width] .docx-wrapper > section.docx {
    width: auto !important; min-height: 0 !important; padding: 24px 16px !important; overflow-x: auto !important;
  }
}
`
const SEARCH_HIGHLIGHT = 'papermind-document-search'
const DEFAULT_TYPOGRAPHY = { fontSize: 16, lineHeight: 1.7, contentWidth: 76 }
let context: DocumentRendererContext | undefined
let identity: DocumentDescriptor | undefined
let disposed = false
let ready = false
let root: ShadowRoot | undefined
let flow: HTMLElement | undefined
let outlineItems: DocumentOutlineItem[] = []
let index: DocumentTextBlock[] = []
let highlighted: Range | undefined
const objectUrls = new Set<string>()
const requests = new AbortController()
const current = () => !disposed && !!context && !context.signal.aborted && context.isCurrent()
  && !!identity && props.source.id === identity.id && props.source.type === identity.type
  && props.source.sourceHash === identity.sourceHash && props.source.sourceUrl === identity.sourceUrl
const clamp = (value: number, min = 0, max = 1) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min
function abort() { void dispose() }
function releaseObjectUrls() {
  for (const url of objectUrls) URL.revokeObjectURL(url)
  objectUrls.clear()
}
function highlights() {
  // The TypeScript DOM library does not yet describe the registry as map-like.
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'
    ? CSS.highlights as unknown as Map<string, Highlight> : undefined
}
function clearHighlight() {
  if (highlighted) highlights()?.delete(SEARCH_HIGHLIGHT)
  highlighted = undefined
}
async function load(source: DocumentDescriptor, _generation: number, nextContext: DocumentRendererContext) {
  if (disposed || identity) throw new Error('文档阅读器已结束')
  identity = { ...source }
  context = nextContext
  if (!current()) return
  if (source.type !== 'docx' || !/^[a-z0-9_-]{1,200}$/i.test(source.id)
    || source.sourceUrl !== `papermind-document://${source.id.toLowerCase()}/source`) throw new Error('文档地址无效')
  context.signal.addEventListener('abort', abort, { once: true })
  const response = await fetch(source.sourceUrl, { signal: requests.signal, credentials: 'omit', redirect: 'error' })
  if (!current()) return
  if (!response.ok) throw new Error('文档未能读取')
  const buffer = await response.arrayBuffer()
  if (!current()) return
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  if (!current()) return
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  // The main process preflighted exactly these bytes at import.
  if (hash !== source.sourceHash || buffer.byteLength !== source.sourceSize) throw new Error('文档内容已改变')
  const bytes = new Uint8Array(buffer)
  // Render into a tree that is attached to nothing: no style applies and no
  // handler can run there. Images the library creates point at object URLs of
  // package bytes; everything is sanitized before it is activated.
  const detached = document.createElement('div')
  let headings = new Map<string, number>()
  try {
    ;[, headings] = await Promise.all([renderAsync(bytes, detached, detached, DOCX_RENDER_OPTIONS), docxHeadingClasses(bytes)])
  } finally {
    for (const url of collectObjectUrls(detached)) objectUrls.add(url)
    // Rendering may finish after this reader was retired; release its URLs then.
    if (!current()) releaseObjectUrls()
  }
  if (!current() || !host.value) return
  const safe = sanitizeDocxTree(detached)
  const indexed = indexDocxTree(detached, headings)
  const style = document.createElement('style')
  style.textContent = `${baseStyle}\n${safe.css}`
  flow = document.createElement('div')
  flow.className = 'docx-document-flow'
  flow.append(...safe.nodes)
  flow.addEventListener('click', openLink)
  flow.addEventListener('auxclick', openLink)
  flow.addEventListener('keydown', keyLink)
  flow.addEventListener('error', imageFailed, true)
  root = host.value.shadowRoot ?? host.value.attachShadow({ mode: 'open' })
  root.replaceChildren(style, flow)
  outlineItems = indexed.outline
  index = indexed.index
  warning.value = safe.missingImages ? '部分图片不可用，仍可阅读正文。' : ''
  ready = true
}
async function dispose() {
  if (disposed) return
  disposed = true
  ready = false
  requests.abort()
  context?.signal.removeEventListener('abort', abort)
  clearHighlight()
  flow?.removeEventListener('click', openLink)
  flow?.removeEventListener('auxclick', openLink)
  flow?.removeEventListener('keydown', keyLink)
  flow?.removeEventListener('error', imageFailed, true)
  root?.replaceChildren()
  flow = undefined
  outlineItems = []
  index = []
  warning.value = ''
  releaseObjectUrls()
  for (const key of Object.keys(capabilities) as Array<keyof DocumentCapabilities>) capabilities[key] = false
}
function anchors() { return Array.from(flow?.querySelectorAll<HTMLElement>('[data-document-anchor]') ?? []) }
function anchored(anchor: string | undefined) { return anchor ? anchors().find(element => element.dataset.documentAnchor === anchor) : undefined }
function scrollToTop(top: number) {
  if (scroll.value) scroll.value.scrollTop += top - scroll.value.getBoundingClientRect().top
}
function getPosition(): DocumentPosition {
  const viewport = scroll.value
  if (!viewport || !current() || !ready) return { mode: 'flow', scrollRatio: 0 }
  const top = viewport.getBoundingClientRect().top
  const anchor = anchors().filter(element => element.getBoundingClientRect().top <= top + 8).at(-1)?.dataset.documentAnchor
  return { mode: 'flow', ...(anchor ? { anchor } : {}), scrollRatio: clamp(viewport.scrollTop / Math.max(1, viewport.scrollHeight - viewport.clientHeight)) }
}
async function restorePosition(position: DocumentPosition) {
  if (!current() || !ready || !scroll.value || position.mode !== 'flow') return
  const target = anchored(position.anchor)
  if (target) scrollToTop(target.getBoundingClientRect().top)
  else scroll.value.scrollTop = clamp(position.scrollRatio) * Math.max(0, scroll.value.scrollHeight - scroll.value.clientHeight)
}
async function navigate(location: DocumentLocation) {
  if (!current() || !ready || location.position.mode !== 'flow') return
  clearHighlight()
  const target = anchored(location.position.anchor)
  const range = target && location.quote ? findTextRange(target, location.quote) : null
  if (!range) return restorePosition(location.position)
  const registry = highlights()
  if (registry) {
    registry.set(SEARCH_HIGHLIGHT, new Highlight(range))
    highlighted = range
  }
  // Leave context above the match instead of pinning it to the top edge.
  const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : target!.getBoundingClientRect()
  scrollToTop((rect.height || rect.top ? rect.top : target!.getBoundingClientRect().top) - 96)
}
function selectedRange(): Range | null {
  if (!root || !flow) return null
  const selection = window.getSelection()
  if (!selection || selection.rangeCount < 1) return null
  // Selections inside a shadow tree are only visible through composed ranges.
  const composed = typeof selection.getComposedRanges === 'function' ? selection.getComposedRanges({ shadowRoots: [root] })[0] : selection.getRangeAt(0)
  if (!composed || !flow.contains(composed.startContainer) || !flow.contains(composed.endContainer)) return null
  const range = document.createRange()
  range.setStart(composed.startContainer, composed.startOffset)
  range.setEnd(composed.endContainer, composed.endOffset)
  return range.collapsed ? null : range
}
function getSelection(): DocumentSelection | null {
  if (!current() || !ready) return null
  const range = selectedRange()
  const text = range?.toString().trim()
  if (!range || !text) return null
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
  if (!link || !flow?.contains(link)) return
  event.preventDefault()
  if (event instanceof MouseEvent && event.type === 'auxclick' && event.button !== 1) return
  if (!current() || !ready) return
  const bookmark = link.getAttribute('data-document-target')
  if (bookmark) {
    const target = Array.from(flow.querySelectorAll('[id]')).find(element => element.id === bookmark)
    if (target) scrollToTop(target.getBoundingClientRect().top - 24)
    return
  }
  const url = documentHttpsUrl(link.getAttribute('data-document-href') ?? '')
  if (url) void window.db.document.openExternalUrl(url).catch(() => {
    if (current()) warning.value = '链接未能打开，请稍后重试。'
  })
}
function keyLink(event: KeyboardEvent) { if (event.key === 'Enter') openLink(event) }
function imageFailed(event: Event) {
  const image = event.target
  if (!current() || !(image instanceof HTMLImageElement) || !flow?.contains(image)) return
  const placeholder = document.createElement('span')
  placeholder.className = 'document-image-unavailable'
  placeholder.textContent = '[图片不可用]'
  image.replaceWith(placeholder)
  warning.value = '部分图片不可用，仍可阅读正文。'
}
const adapter: DocumentRendererExpose = {
  capabilities, load, dispose, navigate, getPosition, restorePosition, getSelection,
  async outline() { return current() && ready ? outlineItems : [] },
  async search(query) { return current() && ready ? searchDocumentTextIndex(index, query) : [] },
  setTypography(settings) {
    if (!current() || !ready || !flow) return
    // Word layout is kept until the reader asks for something else: type size
    // scales the page, while width and leading reflow it.
    flow.style.setProperty('--docx-zoom', String(clamp(settings.fontSize, 12, 28) / DEFAULT_TYPOGRAPHY.fontSize))
    const lineHeight = clamp(settings.lineHeight, 1.2, 2.4)
    flow.toggleAttribute('data-line-height', Math.abs(lineHeight - DEFAULT_TYPOGRAPHY.lineHeight) > 0.001)
    flow.style.setProperty('--docx-line-height', String(lineHeight))
    const contentWidth = clamp(settings.contentWidth ?? DEFAULT_TYPOGRAPHY.contentWidth, 52, 92)
    flow.toggleAttribute('data-content-width', contentWidth !== DEFAULT_TYPOGRAPHY.contentWidth)
    flow.style.setProperty('--docx-content-width', `${contentWidth}ch`)
  },
}
onBeforeUnmount(() => { void dispose() })
defineExpose(adapter)
</script>

<style scoped>
.docx-document-scroll { height: 100%; min-height: 0; overflow: auto; overscroll-behavior: contain; background: var(--bg-base, var(--bg-surface)); }
.docx-document-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
/* Wide pages scroll sideways instead of clipping; narrow windows reflow the page. */
.docx-document-host { position: relative; width: max-content; min-width: 100%; contain: paint; }
@media (max-width: 640px) { .docx-document-host { width: 100%; } }
.docx-document-warning { margin: 16px 28px 0; color: var(--text-secondary); font-size: 13px; }
@media (max-width: 520px) { .docx-document-warning { margin-inline: 16px; } }
</style>
