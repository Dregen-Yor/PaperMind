<template>
  <PdfViewer ref="viewer" :src="source.sourceUrl" :document-id="source.id" @select-text="select" @position-change="positionChanged" />
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import PdfViewer from '../PdfViewer.vue'
import type { DocumentCapabilities, DocumentDescriptor, DocumentLocation, DocumentPosition, DocumentSelection } from '../../types/document'
import type { DocumentRendererContext, DocumentRendererExpose } from '../../composables/useDocumentReader'
import { migratePdfReadingPosition } from '../../utils/readingPosition'

const props = defineProps<{ source: DocumentDescriptor }>()
const emit = defineEmits<{ select: [selection: DocumentSelection]; 'position-change': [] }>()
const viewer = ref<InstanceType<typeof PdfViewer>>()
const capabilities = reactive<DocumentCapabilities>({
  outline: true, search: true, selection: true, paginated: true, zoom: true,
  typography: false, highlights: true, notes: true, qa: true, summary: true,
})
const pageState = computed(() => viewer.value?.pageState ?? { page: 1, total: 0, scale: 1 })
let context: DocumentRendererContext | undefined
let disposed = false
let ready = false
let disposal: Promise<void> | undefined
const current = () => !disposed && !!context && !context.signal.aborted && context.isCurrent()
async function load(source: DocumentDescriptor, _generation: number, nextContext: DocumentRendererContext) {
  context = nextContext
  if (!current()) return
  if (source.id !== props.source.id || source.sourceHash !== props.source.sourceHash || source.sourceUrl !== props.source.sourceUrl || source.type !== 'pdf') throw new Error('PDF source identity changed')
  const url = new URL(source.sourceUrl)
  if (url.protocol !== 'papermind-document:' || url.username || url.password) throw new Error('PDF source must use the managed protocol')
  context.signal.addEventListener('abort', abort, { once: true })
  await viewer.value!.loadDocument()
  if (!current()) return
  migratePdfReadingPosition(source.id, source.sourceHash, viewer.value!.getPageCount())
  ready = true
}
function abort() { void dispose().catch(() => {}) }
async function dispose() {
  if (disposal) return disposal
  disposed = true
  ready = false
  context?.signal.removeEventListener('abort', abort)
  for (const key of Object.keys(capabilities) as Array<keyof DocumentCapabilities>) capabilities[key] = false
  disposal = viewer.value?.dispose() ?? Promise.resolve()
  await disposal
}
async function navigate(location: DocumentLocation) {
  if (!current() || !ready || location.position.mode !== 'page') return
  if (location.highlightId) {
    await viewer.value?.scrollToHighlight(location.position.page, location.highlightId)
  } else if (location.region || location.quote) {
    await viewer.value?.scrollToEvidence({ label: `p${location.position.page}`, documentId: props.source.id,
      startPage: location.position.page - 1, quote: location.quote, searchOffset: location.searchOffset, region: location.region })
  } else await viewer.value?.scrollToPage(location.position.page, location.position.y ?? 0)
}
function getPosition(): DocumentPosition { return viewer.value?.getPosition() ?? { mode: 'page', page: 1 } }
function getSelection() { return current() && ready ? viewer.value?.getSelection() ?? null : null }
function select(text: string) {
  if (!current() || !ready || !text) return
  emit('select', getSelection() ?? { text, location: { position: getPosition() } })
}
function positionChanged() { if (current() && ready) emit('position-change') }
const adapter: DocumentRendererExpose = {
  capabilities,
  get pageState() { return pageState.value },
  load, dispose, navigate, getPosition, getSelection,
  async outline() {
    if (!current() || !ready) return []
    const items = await viewer.value!.getOutline()
    return current() ? items : []
  },
  async search(query, onIncomplete, isCurrent) {
    if (!current() || !ready) return []
    const results = await viewer.value!.search(query, onIncomplete, isCurrent)
    return current() ? results : []
  },
  async restorePosition(position) {
    if (current() && ready && position.mode === 'page') await viewer.value?.restorePosition(position)
  },
  async setZoom(scale) { if (current() && ready) await viewer.value?.setZoom(scale) },
  async fitToWidth() { if (current() && ready) await viewer.value?.fitToWidth() },
}
onBeforeUnmount(() => { void dispose().catch(() => {}) })
defineExpose(adapter)
</script>
