<template>
  <div :class="{ 'paper-report': hasPaperEvidence, 'web-report': props.assetSource === 'web-summary' }">
    <div :key="props.documentId" ref="root" class="markdown-body" v-html="html" @click="activate" @keydown="onKeydown" />
    <el-dialog v-model="sourcesVisible" :title="sourceTitle" width="min(520px, 92vw)" append-to-body>
      <button v-for="(item, index) in choices" :key="index" class="quote-choice" @click="chooseSource(item)">
        {{ item.quote }}
      </button>
      <p v-if="!choices.length">{{ webLabel }}</p>
    </el-dialog>
    <el-dialog v-model="previewVisible" title="原文图片" width="min(1000px, 94vw)" append-to-body>
      <img class="asset-preview" :src="previewSource" :alt="previewAlt" />
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { ElDialog } from 'element-plus'
import { renderMarkdown } from '../utils/markdown'
import '../styles/markdown.css'
import { IMAGE_DATA_PATTERN, MAX_IMAGE_BYTES } from '../utils/doclingDocument'
import type { WebCitationTarget } from '../types/webPreview'
import type { SourceRef } from '../utils/sourceRef'
import { validEvidenceRegion } from '../utils/sourceRef'
import { hashVisualSource } from '../utils/visualSummary'

const props = defineProps<{ content: string; paperTitles?: Map<string, string>; documentId?: string; summaryId?: string; assetSource?: 'document' | 'web-summary'; webNavigation?: boolean }>()
const emit = defineEmits<{ 'open-source': [source: SourceRef], 'locate-web': [target: WebCitationTarget] }>()
const html = computed(() => {
  const rendered = renderMarkdown(props.content)
  if (!props.paperTitles) return rendered
  const container = document.createElement('template')
  container.innerHTML = rendered
  const short = (title: string) => Array.from(title).length > 16 ? Array.from(title).slice(0, 15).join('') + '…' : title
  const labels = [...props.paperTitles.values()].map(short)
  for (const link of Array.from(container.content.querySelectorAll<HTMLAnchorElement>('a.paper-source'))) {
    const id = link.dataset.documentId!
    const title = props.paperTitles.get(id)
    if (!title) continue
    const name = short(title)
    const label = labels.indexOf(name) === labels.lastIndexOf(name) ? name
      : `论文 ${[...props.paperTitles.keys()].indexOf(id) + 1}`
    link.textContent = `${label} · ${link.textContent}`
    link.title = [title, link.dataset.quote].filter(Boolean).join('\n')
  }
  return container.innerHTML
})
const hasPaperEvidence = computed(() => props.content.includes('paper-source:'))
const root = ref<HTMLElement>()
const previewVisible = ref(false)
const previewSource = ref('')
const previewAlt = ref('')
const localAssets = new Map<string, Promise<string | null>>()
const choices = ref<SourceRef[]>([])
const sourcesVisible = ref(false)
const sourceTitle = ref('')
const webLabel = ref('')
let generation = 0

watch(() => [props.content, props.assetSource, props.summaryId, props.documentId], async (values, previous) => {
  const current = ++generation
  if (!previous || values.slice(1).some((value, i) => value !== previous[i + 1])) {
    sourcesVisible.value = false
    choices.value = []
    previewVisible.value = false
    previewSource.value = ''
    localAssets.clear()
  }
  await nextTick()
  if (!root.value || current !== generation) return
  const images = Array.from(root.value.querySelectorAll<HTMLImageElement>('img[data-asset-id]'))
  await Promise.all(images.map(async image => {
    const id = image.dataset.assetId!
    const cacheKey = props.assetSource === 'web-summary' ? `web:${props.summaryId}:${id}` : id
    let request = localAssets.get(cacheKey)
    if (!request) {
      request = (async () => {
        if (props.assetSource === 'web-summary') return props.summaryId ? window.db.webSummary.readAsset(id, props.summaryId) : null
        const owner = props.documentId
        const asset = await (owner
          ? window.db.documentSummary?.readAsset(id, owner)
          : window.db.documentSummary?.readAsset(id))?.catch(() => null)
        if (asset) return asset
        const legacy = await window.db.docling.readAsset(id).catch(() => null)
        // Historical Docling IDs bind the document ID and canonical data URL.
        if (owner && legacy && await hashVisualSource(owner + '\0' + legacy) !== id) return null
        return legacy
      })()
      localAssets.set(cacheKey, request)
    }
    const data = await request
    if (current !== generation || !root.value?.contains(image)) return
    if (data && IMAGE_DATA_PATTERN.test(data) && data.length <= MAX_IMAGE_BYTES * 1.4) {
      image.src = data
      image.tabIndex = 0
      image.setAttribute('role', 'button')
      image.setAttribute('aria-label', `放大原图：${image.alt}`)
      image.addEventListener('error', () => showMissing(image), { once: true })
    } else showMissing(image)
  }))
}, { immediate: true, flush: 'post' })
onBeforeUnmount(() => { generation++; localAssets.clear() })

function showMissing(image: HTMLImageElement) {
  const feedback = document.createElement('span')
  feedback.className = 'asset-error'
  feedback.textContent = `${image.alt || '原文图片'}（原图不可用）`
  image.replaceWith(feedback)
}
function chooseSource(item: SourceRef) {
  sourcesVisible.value = false
  emit('open-source', item)
}
function activate(event: Event) {
  const target = event.target instanceof Element ? event.target : null
  const web = target?.closest<HTMLElement>('.web-reference')
  if (web && root.value?.contains(web)) {
    event.preventDefault()
    if (props.webNavigation) {
      emit('locate-web', { label: web.title, locator: web.dataset.locator ?? '' })
      return
    }
    choices.value = []
    sourceTitle.value = '网页来源 ' + web.textContent
    webLabel.value = web.title
    sourcesVisible.value = true
    return
  }
  const source = target?.closest<HTMLElement>('[data-document-id][data-page]')
  if (source && root.value?.contains(source)) {
    event.preventDefault()
    const page = Number(source.dataset.page)
    const end = Number(source.dataset.endPage ?? page)
    if (props.documentId && source.dataset.documentId !== props.documentId) return
    if (source.dataset.documentId && Number.isSafeInteger(page) && page >= 0) {
      const values = source.dataset.region?.split(',').map(Number)
      const region = values?.length === 4 ? { x: values[0], y: values[1], width: values[2], height: values[3] } : undefined
      const item: SourceRef = { label: source.textContent || `p${page + 1}`, documentId: source.dataset.documentId, startPage: page, endPage: Number.isSafeInteger(end) && end >= page ? end : page,
        ...(validEvidenceRegion(region) ? { region } : {}), ...(source.dataset.quote ? { quote: source.dataset.quote } : {}) }
      if (source.dataset.quotes) {
        const quotes: string[] = JSON.parse(source.dataset.quotes)
        choices.value = quotes.map(quote => ({ ...item, quote }))
        sourceTitle.value = [props.paperTitles?.get(item.documentId!), `第 ${page + 1} 页 · 选择要定位的原文`].filter(Boolean).join(' · ')
        sourcesVisible.value = true
      } else emit('open-source', item)
    }
    return
  }
  const image = target?.closest<HTMLImageElement>('img[data-asset-id]')
  if (image?.src && root.value?.contains(image)) {
    event.preventDefault()
    previewSource.value = image.src
    previewAlt.value = image.alt
    previewVisible.value = true
  }
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') activate(event)
}
</script>

<style scoped>
:deep(img[data-asset-id]) { display: block; max-width: 100%; height: auto; margin: 1rem auto; border-radius: 5px; cursor: zoom-in; }
.web-report :deep(img[data-asset-id]) { max-height: min(360px, 45vh); width: auto; object-fit: contain; }
:deep(img[data-asset-id]:focus-visible), :deep(.paper-source:focus-visible) { outline: 2px solid var(--accent); outline-offset: 3px; }
:deep(.web-reference) { display: inline-block; margin-inline: 2px; padding-inline: 4px; border-radius: 4px; background: var(--bg-question); color: var(--pine); font-size: .73em; font-weight: 600; line-height: 1.35; vertical-align: .25em; cursor: pointer; text-decoration: none; }
:deep(.web-reference:hover), :deep(.web-reference:focus-visible) { outline: 1px solid var(--pine); }
.quote-choice { display: block; width: 100%; padding: 12px; text-align: left; color: inherit; line-height: 1.6; overflow-wrap: anywhere; background: transparent; border: 0; border-bottom: 1px solid var(--border); cursor: pointer; }
.quote-choice:hover { background: var(--bg-hover); }
:deep(.paper-source) { display: inline-flex; align-items: center; padding: 0 5px; margin-inline: 2px; border: 1px solid var(--border-light); border-radius: 999px; background: var(--bg-elevated); color: var(--accent); cursor: pointer; font-size: .78em; font-weight: 600; line-height: 1.5; white-space: nowrap; text-decoration: none; font-variant-numeric: tabular-nums; transition: background 0.15s, border-color 0.15s; }
:deep(.paper-source:hover) { border-color: var(--accent); background: var(--bg-base); }
.paper-report :deep(p), .paper-report :deep(h1), .paper-report :deep(h2), .paper-report :deep(h3) { max-inline-size: 76ch; text-wrap: pretty; line-break: strict; }
.paper-report :deep(p .paper-source) { margin-inline: .12em; vertical-align: .08em; }
:deep(.paper-evidence) { margin: 1.35rem 0 1.55rem; padding-left: 13px; border-left: 2px solid var(--border-light); max-width: min(100%, 780px); }
:deep(.paper-evidence-media) { min-width: 0; overflow-x: auto; background: var(--bg-surface); }
:deep(.paper-evidence--image .paper-evidence-media) { display: flex; justify-content: center; align-items: center; padding: 10px; border: 1px solid var(--border); border-radius: 5px; }
:deep(.paper-evidence--image img[data-asset-id]) { max-height: 520px; width: auto; object-fit: contain; margin: 0; }
:deep(.paper-evidence--formula .paper-evidence-media) { padding: 12px 4px; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
:deep(.paper-evidence--formula .katex-display) { margin: 0; padding: 0; }
:deep(.paper-evidence figcaption) { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; padding-top: 7px; font-family: var(--font-ui); font-size: 11px; line-height: 1.5; color: var(--text-secondary); }
:deep(.paper-evidence-label) { font-weight: 600; }
:deep(.paper-evidence-pages) { display: inline-flex; flex-wrap: wrap; gap: 7px; }
:deep(.paper-evidence-pages .paper-source) { font-size: 11px; font-weight: 500; vertical-align: baseline; }
:deep(.asset-error) { display: block; margin: 1rem 0; color: var(--text-secondary); }
.asset-preview { display: block; max-width: 100%; height: auto; margin: auto; }
@media (max-width: 560px) {
  :deep(.paper-evidence) { padding-left: 9px; }
  :deep(.paper-evidence--image .paper-evidence-media) { padding: 5px; }
  :deep(.paper-evidence--image img[data-asset-id]) { max-height: 380px; }
}
</style>
