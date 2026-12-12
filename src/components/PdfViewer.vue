<template>
  <div class="pdf-viewer" ref="containerRef">
    <div v-if="!managed" class="pdf-toolbar">
      <div class="tb-group">
        <el-button size="small" text @click="prevPage" :disabled="currentPage <= 1" aria-label="上一页" title="上一页">
          <el-icon><ArrowUp /></el-icon>
        </el-button>
        <span class="page-indicator"><input class="page-current page-input" v-model="pageInput" type="text" inputmode="numeric" aria-label="跳转到页码" :aria-invalid="!!pageInputError" :disabled="!totalPages" @keydown.enter.prevent="submitPage" @blur="resetPageInput" /><span class="page-total"> / {{ totalPages }} 页</span></span>
        <el-button size="small" text @click="nextPage" :disabled="currentPage >= totalPages" aria-label="下一页" title="下一页">
          <el-icon><ArrowDown /></el-icon>
        </el-button>
      </div>
      <div class="tb-group">
        <el-button size="small" text @click="zoomOut" :disabled="scale <= 0.1" aria-label="缩小论文" title="缩小"><el-icon><ZoomOut /></el-icon></el-button>
        <button type="button" class="zoom-indicator fit-button" @click="fitToWidth" aria-label="适合宽度" title="点击适合宽度">{{ Math.round(scale * 100) }}%</button>
        <el-button size="small" text @click="zoomIn" aria-label="放大论文" title="放大"><el-icon><ZoomIn /></el-icon></el-button>
      </div>
    </div>

    <div v-if="pageInputError" class="page-input-error" role="alert">{{ pageInputError }}</div>
    <div v-if="evidenceNotice" class="evidence-notice" role="status">
      <span>{{ evidenceNotice }}</span>
      <button type="button" class="feedback-close" aria-label="关闭引用提示" @click="evidenceNotice = ''">×</button>
    </div>

    <div class="pdf-scroll" ref="scrollRef" tabindex="0" aria-label="可滚动的 PDF 原文">
      <div class="pdf-pages" ref="pagesRef" />
    </div>

    <!-- Selection popup -->
    <div v-if="selectionPopup.visible" ref="popupRef" class="selection-popup" :style="popupStyle" role="toolbar" :aria-label="activeHighlight ? '高亮操作' : '选中文字操作'" @pointerdown.stop @mousedown.prevent @mouseup.stop>
      <button type="button" class="popup-btn" @click="sendSelectionToChat">
        <el-icon><ChatLineSquare /></el-icon> 发送到对话
      </button>
      <button v-if="activeHighlight" type="button" class="popup-btn popup-btn-remove" :disabled="highlightBusy" @click="cancelHighlight">
        <el-icon><Delete /></el-icon> 取消高亮
      </button>
      <button v-else type="button" class="popup-btn" :disabled="highlightBusy" @click="highlightSelection">
        <el-icon><EditPen /></el-icon> 高亮
      </button>
    </div>

    <div v-if="undoHighlight || highlightError" class="highlight-feedback" role="status" @pointerdown.stop @mouseup.stop>
      <span v-if="highlightError" role="alert">{{ highlightError }}</span>
      <span v-else>已取消高亮</span>
      <button v-if="undoHighlight" type="button" class="undo-btn" :disabled="highlightBusy" @click="restoreLastHighlight">撤销</button>
      <button type="button" class="feedback-close" aria-label="关闭提示" :disabled="highlightBusy" @click="dismissFeedback">×</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, computed, nextTick, watch } from 'vue'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { ArrowUp, ArrowDown, ZoomIn, ZoomOut, ChatLineSquare, EditPen, Delete } from '@element-plus/icons-vue'
import { useHighlightStore } from '../stores/highlight'
import type { Highlight } from '../types/document'
import { mergeSegments, type HighlightSegment } from '../utils/highlightMerge'
import { getHighlightRects, getTextNodes, type HighlightRect } from '../utils/pdfHighlight'
import { readReadingPosition, saveReadingPosition, type ReadingPosition } from '../utils/readingPosition'
import { findEvidenceRanges } from '../utils/pdfEvidence'
import { validEvidenceRegion, type SourceRef } from '../utils/sourceRef'
import type { DocumentLocation, DocumentPosition, DocumentSelection } from '../types/document'
import { documentErrorPresentation, type DocumentOutlineItem, type DocumentSearchResult } from '../composables/useDocumentReader'

const props = defineProps<{ src: string; documentId: string; managed?: boolean }>()
const highlightStore = useHighlightStore()
const emit = defineEmits<{
  'select-text': [text: string]
  'position-change': []
}>()

pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs'

const containerRef = ref<HTMLElement>()
const scrollRef = ref<HTMLElement>()
const pagesRef = ref<HTMLElement>()
const popupRef = ref<HTMLElement>()
const currentPage = ref(1)
const pageInput = ref('1')
const pageInputError = ref('')
watch(currentPage, page => { pageInput.value = String(page); pageInputError.value = '' })
const totalPages = ref(0)
const scale = ref(1)
let fitOnNextRender = true
let fitMode = true
let lastFitWidth = 0
let renderGeneration = 0
let resizeTimer: number | undefined
// 观察 containerRef（父级面板宽度），不要观察 scrollRef：scrollRef 的 clientWidth 会被
// 自身渲染改变（innerHTML 清空/重建 → 竖向滚动条消失/出现），那会构成自持的
// ResizeObserver 反馈环（整页反复重渲染 → 闪烁/OOM）。
const resizeObserver = new ResizeObserver(() => {
  if (disposed || !fitMode) return
  const width = containerRef.value?.clientWidth ?? 0
  if (Math.abs(width - lastFitWidth) < 1) return
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = window.setTimeout(() => {
    resizeTimer = undefined
    // 复核：防抖窗口内宽度已回稳（自身渲染引起的抖动）就不再重排
    const settled = containerRef.value?.clientWidth ?? 0
    if (!fitMode || Math.abs(settled - lastFitWidth) < 1) return
    fitOnNextRender = true
    void renderPdf()
  }, 150)
})
const selectedText = ref('')

let disposed = false
let disposal: Promise<void> | undefined
const flashTimers = new Set<ReturnType<typeof setTimeout>>()
let pdfDoc: any = null
let loadingTask: any = null
interface PageLayout { num: number; top: number; height: number; div: HTMLElement }
let pageLayouts: PageLayout[] = []
let layoutReady = false
let loadedDocumentId = ''
let positionTimer: ReturnType<typeof setTimeout> | undefined
let navigationVersion = 0
let pageQueue: number[] = []
const queuedPages = new Set<number>()
const renderingPages = new Set<number>()
const activeRenderTasks = new Set<{ cancel?: () => void }>()
let queueRunningGeneration = 0
const PAGE_GAP = 22
const PAGE_TOP = 24
const MAX_RENDERED_PAGES = 8
let selectedRange: Range | null = null
const selectionPopup = ref({ visible: false, x: 0, y: 0 })
const highlights = computed(() => highlightStore.highlightsByDocument[props.documentId] ?? [])
const activeHighlight = ref<Highlight | null>(null)
const undoHighlight = ref<Highlight | null>(null)
const highlightBusy = ref(false)
const highlightError = ref('')
const hitRegions = new Map<number, Array<{ id: string; rects: HighlightRect[] }>>()
let noteFocus: {
  id: string
  timer: ReturnType<typeof setTimeout>
} | undefined
let undoTimer: ReturnType<typeof setTimeout> | undefined
let documentGeneration = 0
let popupGeneration = 0
let pointerStart: { x: number; y: number; moved: boolean } | null = null
let activeEvidence: SourceRef | null = null
const evidenceNotice = ref('')

const highlightSegments = computed<HighlightSegment[]>(() => highlights.value.map(h => ({ page: h.pageNum, start: h.startOffset, end: h.endOffset })))

const popupStyle = computed(() => ({ left: `${selectionPopup.value.x}px`, top: `${selectionPopup.value.y}px` }))

function subtractExisting(segment: HighlightSegment): HighlightSegment[] {
  const existing = highlightSegments.value
    .filter(item => item.page === segment.page)
    .sort((a, b) => a.start - b.start)

  let uncovered = [segment]
  for (const cover of existing) {
    uncovered = uncovered.flatMap(part => {
      if (cover.end <= part.start || cover.start >= part.end) return [part]
      const pieces: HighlightSegment[] = []
      if (cover.start > part.start) pieces.push({ ...part, end: cover.start })
      if (cover.end < part.end) pieces.push({ ...part, start: cover.end })
      return pieces
    })
  }
  return uncovered
}

function drawRects(parent: HTMLElement, rects: HighlightRect[], className: string) {
  for (const rect of rects) {
    const overlay = document.createElement('div')
    overlay.className = className
    overlay.style.left = `${rect.left}px`
    overlay.style.top = `${rect.top}px`
    overlay.style.width = `${rect.width}px`
    overlay.style.height = `${rect.height}px`
    parent.appendChild(overlay)
  }
}

function restorePageHighlights(pageDiv: HTMLElement, page: number) {
  // Repaint the union so extending an existing mark also fills its internal spaces.
  const layer = pageDiv.querySelector<HTMLElement>('.pdf-highlight-layer')!
  const textLayer = pageDiv.querySelector<HTMLElement>('.text-layer')!
  const pageRect = pageDiv.getBoundingClientRect()
  layer.replaceChildren()
  const segments = mergeSegments(highlightSegments.value.filter(segment => segment.page === page))
  for (const segment of segments) {
    drawRects(layer, getHighlightRects(textLayer, segment.start, segment.end, pageRect), 'pdf-highlight-overlay')
  }
  // Keep identity separate from the painted union. The newest mark wins in an overlap.
  hitRegions.set(page, highlights.value.filter(h => h.pageNum === page).sort((a, b) => b.createdAt - a.createdAt).map(h => ({
    id: h.id, rects: getHighlightRects(textLayer, h.startOffset, h.endOffset, pageRect),
  })))
}

function repaintHighlights(page: number) {
  const pageDiv = pagesRef.value?.querySelector<HTMLElement>(`[data-page="${page}"]`)
  if (pageDiv?.querySelector('.text-layer span')) restorePageHighlights(pageDiv, page)
}

function clearNoteFocus() {
  if (!noteFocus) return
  clearTimeout(noteFocus.timer)
  noteFocus = undefined
  pagesRef.value?.querySelectorAll('.pdf-note-focus').forEach(frame => frame.remove())
}

function clearNavigationMarks() {
  clearNoteFocus()
  activeEvidence = null
  evidenceNotice.value = ''
  pagesRef.value?.querySelectorAll('.pdf-evidence-layer').forEach(layer => layer.replaceChildren())
}

function readTextLayer(layer: HTMLElement) {
  const boundaries: number[] = []
  let text = ''
  for (const node of getTextNodes(layer)) {
    text += node.data
    boundaries.push(text.length)
  }
  return { text, boundaries }
}

function paintEvidence(pageDiv: HTMLElement, source: SourceRef): 'matched' | 'ambiguous' | 'missing' {
  const layer = pageDiv.querySelector<HTMLElement>('.pdf-evidence-layer')
  const textLayer = pageDiv.querySelector<HTMLElement>('.text-layer')
  if (!layer) return 'missing'
  layer.replaceChildren()
  const width = parseFloat(pageDiv.style.width)
  const height = parseFloat(pageDiv.style.height)
  const region = validEvidenceRegion(source.region) ? source.region : undefined
  const regionRect = region ? {
    left: region.x * width, top: region.y * height,
    width: region.width * width, height: region.height * height,
  } : undefined
  let ambiguous = false
  if (source.quote && textLayer) {
    const { text, boundaries } = readTextLayer(textLayer)
    const pageRect = pageDiv.getBoundingClientRect()
    const ranges = findEvidenceRanges(text, source.quote, boundaries, regionRect && (({ start, end }) => {
      const rects = getHighlightRects(textLayer, start, end, pageRect)
      return rects.length > 0 && rects.every(rect => {
        const centerX = rect.left + rect.width / 2
        const centerY = rect.top + rect.height / 2
        return centerX >= regionRect.left - 8 && centerX <= regionRect.left + regionRect.width + 8
          && centerY >= regionRect.top - 8 && centerY <= regionRect.top + regionRect.height + 8
      })
    }))
    if (ranges.length === 1) {
      const { start, end } = ranges[0]
      const rects = getHighlightRects(textLayer, start, end, pageRect)
      if (rects.length) {
        drawRects(layer, rects, 'pdf-evidence-outline')
        return 'matched'
      }
    }
    ambiguous = ranges.length > 1
  }
  if (regionRect) {
    drawRects(layer, [regionRect], 'pdf-evidence-outline')
    if (!source.quote) return 'matched'
  }
  return ambiguous ? 'ambiguous' : 'missing'
}

async function renderPdf() {
  if (disposed) return
  const generation = ++renderGeneration
  closePopup()
  hitRegions.clear()
  for (const task of activeRenderTasks) task.cancel?.()
  activeRenderTasks.clear()
  pageQueue = []
  queuedPages.clear()
  renderingPages.clear()
  if (!pagesRef.value) return
  const anchor = capturePosition()
  const preservePosition = pageLayouts.length > 0
  layoutReady = false
  pageLayouts = []
  pagesRef.value.innerHTML = ''
  if (!pdfDoc) return
  totalPages.value = pdfDoc.numPages
  const firstPage = await pdfDoc.getPage(1)
  if (generation !== renderGeneration) return
  if (fitOnNextRender && scrollRef.value?.clientWidth) {
    const pageWidth = firstPage.getViewport({ scale: 1 }).width
    const availableWidth = Math.max(scrollRef.value.clientWidth - 48, 160)
    scale.value = Math.min(availableWidth / pageWidth, 2)
    // 基线取自 containerRef（稳定面宽），与 observer 的判定同源
    lastFitWidth = containerRef.value?.clientWidth ?? lastFitWidth
    fitOnNextRender = false
  }

  let top = PAGE_TOP
  for (let n = 1; n <= pdfDoc.numPages; n++) {
    if (generation !== renderGeneration) return
    const page = n === 1 ? firstPage : await pdfDoc.getPage(n)
    if (generation !== renderGeneration) return
    const viewport = page.getViewport({ scale: scale.value })
    const pageDiv = document.createElement('div')
    pageDiv.className = 'pdf-page'
    pageDiv.dataset.page = String(n)
    pageDiv.style.width = `${viewport.width}px`
    pageDiv.style.height = `${viewport.height}px`
    pagesRef.value.appendChild(pageDiv)
    pageLayouts.push({ num: n, top, height: viewport.height, div: pageDiv })
    top += viewport.height + PAGE_GAP
    // Start the first visible page while dimensions for later pages load.
    if (n === 1 && !preservePosition) queuePage(1, true)
  }
  layoutReady = true
  const position = preservePosition ? anchor : props.managed ? null : readReadingPosition(loadedDocumentId, totalPages.value)
  if (position && scrollRef.value) {
    const layout = pageLayouts[position.page - 1]
    if (layout) {
      scrollRef.value.scrollTop = layout.top + layout.height * position.offset
      currentPage.value = layout.num
    }
  }
  scheduleNearbyPages()
}

function queuePage(num: number, priority = false) {
  const layout = pageLayouts[num - 1]
  if (!layout || layout.div.dataset.rendered === 'true' || renderingPages.has(num)) return
  if (queuedPages.has(num)) {
    if (priority) pageQueue = [num, ...pageQueue.filter(value => value !== num)]
  } else {
    queuedPages.add(num)
    if (priority) pageQueue.unshift(num)
    else pageQueue.push(num)
  }
  pumpPageQueue(renderGeneration)
}

function pumpPageQueue(generation: number) {
  if (queueRunningGeneration === generation) return
  queueRunningGeneration = generation
  void (async () => {
    try {
      while (generation === renderGeneration && pageQueue.length) {
        const num = pageQueue.shift()!
        queuedPages.delete(num)
        renderingPages.add(num)
        try { await renderPage(num, generation) }
        catch (error) {
          if (generation === renderGeneration) console.error(`PDF 第 ${num} 页渲染失败`, error)
        } finally { renderingPages.delete(num) }
      }
    } finally {
      if (queueRunningGeneration === generation) queueRunningGeneration = 0
    }
  })()
}

function scheduleNearbyPages() {
  const scrollTop = scrollRef.value?.scrollTop ?? 0
  const viewportHeight = scrollRef.value?.clientHeight || 800
  const center = scrollTop + viewportHeight / 2
  const near = pageLayouts
    .filter(page => page.top + page.height >= scrollTop - viewportHeight
      && page.top <= scrollTop + viewportHeight * 2)
    .sort((a, b) => Math.abs(a.top + a.height / 2 - center) - Math.abs(b.top + b.height / 2 - center))
  for (const page of near) queuePage(page.num)
}

function trimDistantPages() {
  const scrollTop = scrollRef.value?.scrollTop ?? 0
  const center = scrollTop + (scrollRef.value?.clientHeight || 800) / 2
  const rendered = pageLayouts.filter(page => page.div.dataset.rendered === 'true')
  if (rendered.length <= MAX_RENDERED_PAGES) return
  const keep = new Set(rendered
    .sort((a, b) => Math.abs(a.top + a.height / 2 - center) - Math.abs(b.top + b.height / 2 - center))
    .slice(0, MAX_RENDERED_PAGES).map(page => page.num))
  for (const page of rendered) {
    if (keep.has(page.num)) continue
    page.div.replaceChildren()
    delete page.div.dataset.rendered
    hitRegions.delete(page.num)
  }
}

async function renderPage(num: number, generation: number) {
  const pageDiv = pageLayouts[num - 1]?.div
  if (!pageDiv || generation !== renderGeneration || pageDiv.dataset.rendered === 'true') return
  const page = await pdfDoc.getPage(num)
  if (generation !== renderGeneration) return
  const viewport = page.getViewport({ scale: scale.value })
  // Canvas dimensions are device pixels, while the viewport dimensions are
  // CSS pixels. Rendering both at the same size makes PDF pages blurry on
  // Retina/high-DPI displays because the browser has to upscale the bitmap.
  const outputScale = window.devicePixelRatio || 1

  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(viewport.width * outputScale)
  canvas.height = Math.floor(viewport.height * outputScale)
  canvas.style.width = `${viewport.width}px`
  canvas.style.height = `${viewport.height}px`
  const ctx = canvas.getContext('2d')!
  pageDiv.appendChild(canvas)

  // Blend all saved marks as one layer: overlapping rectangles keep the same yellow.
  const highlightLayerDiv = document.createElement('div')
  highlightLayerDiv.className = 'pdf-highlight-layer'
  highlightLayerDiv.setAttribute('aria-hidden', 'true')
  pageDiv.appendChild(highlightLayerDiv)

  const evidenceLayerDiv = document.createElement('div')
  evidenceLayerDiv.className = 'pdf-evidence-layer'
  evidenceLayerDiv.setAttribute('aria-hidden', 'true')
  pageDiv.appendChild(evidenceLayerDiv)

  // Text layer for selection
  const textLayerDiv = document.createElement('div')
  textLayerDiv.className = 'text-layer'
  textLayerDiv.style.setProperty('--total-scale-factor', String(viewport.scale))
  pageDiv.appendChild(textLayerDiv)

  const transform = outputScale === 1
    ? undefined
    : [outputScale, 0, 0, outputScale, 0, 0]
  const task = page.render({ canvasContext: ctx, viewport, transform })
  activeRenderTasks.add(task)
  try { await task.promise }
  finally { activeRenderTasks.delete(task) }
  if (generation !== renderGeneration) return

  try {
    const textContent = await page.getTextContent()
    if (generation !== renderGeneration) return
    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: textLayerDiv,
      viewport,
    })
    await textLayer.render()
  } catch {
    // Keep the rendered canvas usable and avoid adding another one on every scroll.
    textLayerDiv.replaceChildren()
  }
  if (generation !== renderGeneration) return

  restorePageHighlights(pageDiv, num)
  pageDiv.dataset.rendered = 'true'
  if (activeEvidence?.startPage === num - 1) paintEvidence(pageDiv, activeEvidence)
}

function capturePosition(): ReadingPosition | null {
  if (!scrollRef.value || !pageLayouts.length) return null
  const top = scrollRef.value.scrollTop
  const layout = [...pageLayouts].reverse().find(page => page.top <= top) ?? pageLayouts[0]!
  return { page: layout.num, offset: Math.max(0, Math.min(1, (top - layout.top) / layout.height)) }
}

function persistPosition() {
  if (positionTimer !== undefined) clearTimeout(positionTimer)
  positionTimer = undefined
  const position = layoutReady ? capturePosition() : null
  if (loadedDocumentId && position) {
    if (props.managed) emit('position-change')
    else saveReadingPosition(loadedDocumentId, position)
  }
}

function onScroll() {
  closePopup()
  if (!scrollRef.value || !layoutReady) return
  const scrollTop = scrollRef.value.scrollTop
  const center = scrollTop + (scrollRef.value.clientHeight || 800) / 2
  for (const page of pageLayouts) {
    if (page.top <= center) currentPage.value = page.num
  }
  if (positionTimer !== undefined) clearTimeout(positionTimer)
  positionTimer = setTimeout(persistPosition, 200)
  scheduleNearbyPages()
  trimDistantPages()
}

function resetPageInput() {
  pageInput.value = String(currentPage.value)
  pageInputError.value = ''
}

function submitPage() {
  const value = pageInput.value.trim()
  const page = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(page) || page < 1 || page > totalPages.value) {
    pageInputError.value = `请输入 1–${totalPages.value} 之间的整数页码`
    return
  }
  pageInputError.value = ''
  void scrollToPage(page)
}

async function scrollToPage(num: number, offset: number | { flash?: boolean; y?: number } = 0) {
  if (disposed) return
  const opts = typeof offset === 'object' ? offset : {}
  const requestedY = typeof offset === 'number' ? offset : offset.y ?? 0
  const y = Number.isFinite(requestedY) ? Math.min(1, Math.max(0, requestedY)) : 0
  if (!Number.isSafeInteger(num) || num < 1) return
  clearNavigationMarks()
  const generation = documentGeneration
  const navigation = ++navigationVersion
  const flash = opts.flash ?? true
  const deadline = Date.now() + 5000
  while (!layoutReady && Date.now() < deadline) {
    if (generation !== documentGeneration || navigation !== navigationVersion) return
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  if (!layoutReady || generation !== documentGeneration || navigation !== navigationVersion) return
  num = Math.min(num, totalPages.value)
  const layout = pageLayouts[num - 1]
  if (!layout || !scrollRef.value) return
  currentPage.value = num
  pageInput.value = String(num)
  queuePage(num, true)
  scrollRef.value.scrollTop = layout.top + layout.height * y
  persistPosition()
  scheduleNearbyPages()
  trimDistantPages()
  if (flash) {
    layout.div.classList.add('page-flash')
    const timer = setTimeout(() => {
      layout.div.classList.remove('page-flash')
      flashTimers.delete(timer)
    }, 1400)
    flashTimers.add(timer)
  }
  return { page: num, navigation, generation }
}

async function scrollToRenderedPage(requestedPage: number, targetName: string, focus: (pageDiv: HTMLElement) => void) {
  const target = await scrollToPage(requestedPage, { flash: false })
  if (!target) return
  const { page, generation, navigation } = target
  const current = () => !disposed && generation === documentGeneration && navigation === navigationVersion
  const deadline = Date.now() + 5000
  while (current() && pageLayouts[page - 1]?.div.dataset.rendered !== 'true' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  if (!current()) return
  const pageDiv = pageLayouts[page - 1]?.div
  if (pageDiv?.dataset.rendered !== 'true' || page !== requestedPage) {
    evidenceNotice.value = `已定位到第 ${page} 页，未能定位${targetName}`
    return
  }
  focus(pageDiv)
}

async function scrollToEvidence(source: SourceRef) {
  if (source.documentId !== props.documentId || source.startPage === undefined) return
  const page = source.startPage + 1
  if (!source.region && !source.quote) {
    await scrollToPage(page)
    return
  }
  await scrollToRenderedPage(page, '引用内容', pageDiv => {
    const result = paintEvidence(pageDiv, source)
    const frame = pageDiv.querySelector<HTMLElement>('.pdf-evidence-outline')
    if (frame) {
      activeEvidence = source
      frame.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    if (result !== 'matched') {
      const reason = result === 'ambiguous' ? '未能唯一定位原句' : source.quote ? '未能精确匹配原句' : '未能定位引用区域'
      evidenceNotice.value = `已定位到第 ${page} 页，${reason}`
    }
  })
}

function scrollToHighlight(page: number, id: string) {
  return scrollToRenderedPage(page, '高亮', pageDiv => {
    const mark = highlights.value.find(h => h.id === id && h.pageNum === page)
    if (!mark) return
    // A hidden mobile content pane can yield empty rectangles until it is shown again.
    const savedRects = () => hitRegions.get(page)?.find(region => region.id === id)?.rects
    let rects = savedRects()
    if (!rects?.length) {
      restorePageHighlights(pageDiv, page)
      rects = savedRects()
    }
    if (!rects?.length && mark.text) {
      // Older libraries can contain notes without offsets. Never guess between repeated quotes.
      const layer = pageDiv.querySelector<HTMLElement>('.text-layer')!
      const { text, boundaries } = readTextLayer(layer)
      const matches = findEvidenceRanges(text, mark.text, boundaries)
      if (matches.length === 1) {
        rects = getHighlightRects(layer, matches[0].start, matches[0].end, pageDiv.getBoundingClientRect())
      }
    }
    if (!rects?.length) {
      evidenceNotice.value = `已定位到第 ${page} 页，未能定位高亮`
      return
    }
    // Scrolling closes the selection popup, so the navigation outline has its own lifetime.
    drawRects(pageDiv, rects, 'pdf-note-focus')
    noteFocus = { id, timer: setTimeout(clearNoteFocus, 2000) }
    pageDiv.querySelector<HTMLElement>('.pdf-note-focus')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
}

function prevPage() { if (currentPage.value > 1) scrollToPage(--currentPage.value) }
function nextPage() { if (currentPage.value < totalPages.value) scrollToPage(++currentPage.value) }
async function fitToWidth() {
  fitMode = true
  fitOnNextRender = true
  await renderPdf()
}

function zoomIn() { fitMode = false; scale.value = Math.min(scale.value + 0.2, 3); renderPdf() }
function zoomOut() {
  const nextScale = Math.max(scale.value - 0.2, 0.1)
  if (nextScale >= scale.value) return
  fitMode = false
  scale.value = nextScale
  renderPdf()
}

function closePopup() {
  popupGeneration++
  selectionPopup.value.visible = false
  activeHighlight.value = null
  selectedRange = null
  pagesRef.value?.querySelectorAll('.pdf-highlight-focus').forEach(el => el.remove())
}

async function showPopup(rect: DOMRect | HighlightRect) {
  const generation = ++popupGeneration
  selectionPopup.value.visible = true
  await nextTick()
  if (generation !== popupGeneration || !popupRef.value || !containerRef.value || !scrollRef.value) return
  const container = containerRef.value.getBoundingClientRect()
  const viewport = scrollRef.value.getBoundingClientRect()
  const { width, height } = popupRef.value.getBoundingClientRect()
  const minY = viewport.top - container.top + 8
  const maxY = Math.max(minY, viewport.bottom - container.top - height - 8)
  const above = rect.top - container.top - height - 8
  selectionPopup.value.x = Math.max(8, Math.min(rect.left - container.left + rect.width / 2 - width / 2, container.width - width - 8))
  selectionPopup.value.y = Math.min(maxY, Math.max(minY, above >= minY ? above : rect.top + rect.height - container.top + 8))
}

function onPointerDown(event: PointerEvent) {
  pointerStart = null
  const target = event.target as Element | null
  if (target?.closest('.selection-popup, .highlight-feedback')) return
  closePopup()
  if (event.button === 0 && target?.closest('.text-layer') && pagesRef.value?.contains(target)) {
    pointerStart = { x: event.clientX, y: event.clientY, moved: false }
  }
}

function onPointerMove(event: PointerEvent) {
  if (pointerStart && Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 4) pointerStart.moved = true
}

function onPointerCancel() { pointerStart = null }

function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') closePopup()
}

function onMouseUp(event: MouseEvent) {
  if (event.button !== 0 || (event.target as Element)?.closest('.selection-popup, .highlight-feedback')) return
  const click = pointerStart
  pointerStart = null
  const sel = window.getSelection()
  const text = sel?.toString().trim() ?? ''
  if (text.length > 0 && sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0)
    if (!pagesRef.value?.contains(range.startContainer) || !pagesRef.value.contains(range.endContainer)) return
    closePopup()
    selectedText.value = text
    selectedRange = range.cloneRange()
    void showPopup(range.getBoundingClientRect())
    return
  }
  closePopup()
  if (!click || click.moved || Math.hypot(event.clientX - click.x, event.clientY - click.y) > 4) return
  const pageDiv = (event.target as Element)?.closest<HTMLElement>('.pdf-page')
  if (!pageDiv || !pagesRef.value?.contains(pageDiv)) return
  const pageRect = pageDiv.getBoundingClientRect()
  const x = event.clientX - pageRect.left
  const y = event.clientY - pageRect.top
  for (const region of hitRegions.get(Number(pageDiv.dataset.page)) ?? []) {
    const rect = region.rects.find(r => x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height)
    if (!rect) continue
    activeHighlight.value = highlights.value.find(h => h.id === region.id) ?? null
    if (!activeHighlight.value) continue
    drawRects(pageDiv, region.rects, 'pdf-highlight-focus')
    const left = Math.min(...region.rects.map(r => r.left))
    const top = Math.min(...region.rects.map(r => r.top))
    const right = Math.max(...region.rects.map(r => r.left + r.width))
    const bottom = Math.max(...region.rects.map(r => r.top + r.height))
    void showPopup({ left: left + pageRect.left, top: top + pageRect.top, width: right - left, height: bottom - top })
    break
  }
}

function sendSelectionToChat() {
  emit('select-text', activeHighlight.value?.text ?? selectedText.value)
  closePopup()
  window.getSelection()?.removeAllRanges()
}

function clearUndoTimer() {
  if (undoTimer !== undefined) clearTimeout(undoTimer)
  undoTimer = undefined
}

function startUndoTimer() {
  clearUndoTimer()
  undoTimer = setTimeout(() => { undoHighlight.value = null; undoTimer = undefined }, 8000)
}

function dismissFeedback() {
  clearUndoTimer()
  undoHighlight.value = null
  highlightError.value = ''
}

async function cancelHighlight() {
  if (!activeHighlight.value || highlightBusy.value) return
  const mark = highlights.value.find(h => h.id === activeHighlight.value?.id)
  if (!mark) return
  const snapshot = { ...mark, note: highlightStore.noteDrafts.get(mark.id)?.text ?? mark.note }
  const generation = documentGeneration
  highlightBusy.value = true
  highlightError.value = ''
  try {
    await highlightStore.removeHighlight(snapshot.id, snapshot.documentId)
    if (generation !== documentGeneration) return
    closePopup()
    repaintHighlights(snapshot.pageNum)
    undoHighlight.value = snapshot
    startUndoTimer()
  } catch {
    if (generation === documentGeneration) highlightError.value = '取消高亮失败，请重试'
  } finally {
    if (generation === documentGeneration) highlightBusy.value = false
  }
}

async function restoreLastHighlight() {
  if (!undoHighlight.value || highlightBusy.value) return
  const snapshot = { ...undoHighlight.value }
  const generation = documentGeneration
  clearUndoTimer()
  highlightBusy.value = true
  highlightError.value = ''
  try {
    await highlightStore.restoreHighlight(snapshot)
    if (generation !== documentGeneration) return
    closePopup()
    repaintHighlights(snapshot.pageNum)
    undoHighlight.value = null
  } catch {
    if (generation === documentGeneration) {
      highlightError.value = '恢复高亮失败，请重试'
      startUndoTimer()
    }
  } finally {
    if (generation === documentGeneration) highlightBusy.value = false
  }
}

async function highlightSelection() {
  if (!selectedRange || highlightBusy.value) return
  const generation = documentGeneration
  const documentId = props.documentId
  const pages = Array.from(pagesRef.value?.querySelectorAll<HTMLElement>('.pdf-page') ?? [])
  const additions: Array<HighlightSegment & { text: string }> = []
  for (const pageDiv of pages) {
    const textLayer = pageDiv.querySelector<HTMLElement>('.text-layer')
    if (!textLayer || !selectedRange.intersectsNode(textLayer)) continue

    // Use the same page-local UTF-16 offsets as getHighlightRects, including spaces between runs.
    const page = Number(pageDiv.dataset.page)
    let pageText = ''
    const lineEnds: number[] = []
    let start: number | undefined
    let end = 0
    for (const node of getTextNodes(textLayer)) {
      if (selectedRange.intersectsNode(node)) {
        start ??= pageText.length + (node === selectedRange.startContainer ? selectedRange.startOffset : 0)
        end = pageText.length + (node === selectedRange.endContainer ? selectedRange.endOffset : node.length)
      }
      pageText += node.data
      // PDF.js emits a br after a line. It separates words but consumes no text offset.
      if (node.parentElement?.nextElementSibling?.tagName === 'BR') lineEnds.push(pageText.length)
    }
    if (start === undefined || end <= start) continue
    for (const part of subtractExisting({ page, start, end })) {
      const slice = pageText.slice(part.start, part.end)
      const trimmed = slice.trim()
      if (!trimmed) continue
      const from = part.start + slice.indexOf(trimmed)
      const to = from + trimmed.length
      const cuts = [from, ...lineEnds.filter(offset => offset > from && offset < to), to]
      const text = cuts.slice(1).map((cut, i) => pageText.slice(cuts[i], cut)).join('\n')
      additions.push({ page, start: from, end: to, text })
    }
  }

  closePopup()
  window.getSelection()?.removeAllRanges()
  highlightBusy.value = true
  highlightError.value = ''
  try {
    for (const segment of additions) {
      if (generation !== documentGeneration) return
      await highlightStore.addHighlight({
        documentId,
        text: segment.text,
        pageNum: segment.page,
        color: '#ffe66a',
        note: '',
        startOffset: segment.start,
        endOffset: segment.end,
      })
      if (generation !== documentGeneration) return
      repaintHighlights(segment.page)
    }
  } catch {
    if (generation === documentGeneration) highlightError.value = '保存高亮失败，请重试'
  } finally {
    if (generation === documentGeneration) highlightBusy.value = false
  }
}

async function loadDocument() {
  if (disposed) return
  persistPosition()
  loadedDocumentId = props.documentId
  layoutReady = false
  const generation = ++documentGeneration
  renderGeneration++
  for (const task of activeRenderTasks) task.cancel?.()
  activeRenderTasks.clear()
  const previousTask = loadingTask
  const previousDocument = pdfDoc
  loadingTask = null
  pdfDoc = null
  void (previousTask?.destroy?.() ?? previousDocument?.destroy?.())
  pageLayouts = []
  pageQueue = []
  queuedPages.clear()
  pagesRef.value?.replaceChildren()
  currentPage.value = 1
  pageInput.value = '1'
  pageInputError.value = ''
  totalPages.value = 0
  if (scrollRef.value) scrollRef.value.scrollTop = 0
  closePopup()
  dismissFeedback()
  highlightBusy.value = true
  hitRegions.clear()
  clearNavigationMarks()
  fitOnNextRender = fitMode
  try {
    await highlightStore.loadHighlights(props.documentId)
    if (generation !== documentGeneration) return
  } catch {
    if (generation !== documentGeneration) return
    highlightError.value = '加载高亮失败，请重新打开论文'
  }
  if (generation !== documentGeneration) return
  highlightBusy.value = false
  try {
    const task = pdfjsLib.getDocument({ url: props.src })
    loadingTask = task
    const loaded = await task.promise
    if (generation !== documentGeneration) return
    pdfDoc = loaded
    await renderPdf()
  } catch (error) {
    if (generation === documentGeneration) {
      const code = typeof error === 'object' && error !== null && 'name' in error && error.name === 'PasswordException'
        ? 'PDF_PASSWORD_PROTECTED' : 'CORRUPT_DOCUMENT'
      if (props.managed) throw { code }
      highlightError.value = documentErrorPresentation[code].message
    }
  }
}

watch(highlights, (rows, previous) => {
  // Autosaving a note must not remeasure every visible mark or erase geometry in a hidden pane.
  if (rows.length === previous.length && rows.every((row, index) => {
    const old = previous[index]
    return row.id === old.id && row.pageNum === old.pageNum && row.createdAt === old.createdAt
      && row.startOffset === old.startOffset && row.endOffset === old.endOffset
  })) return
  const pages = new Set([...previous, ...rows].map(h => h.pageNum))
  for (const page of pages) repaintHighlights(page)
  if (activeHighlight.value && !rows.some(h => h.id === activeHighlight.value?.id)) closePopup()
  if (noteFocus && !rows.some(h => h.id === noteFocus?.id)) clearNoteFocus()
})

watch(() => [props.src, props.documentId], () => { if (!props.managed) void loadDocument() })

onMounted(() => {
  if (!props.managed) void loadDocument()
  if (containerRef.value) {
    lastFitWidth = containerRef.value.clientWidth
    resizeObserver.observe(containerRef.value)
  }
  scrollRef.value?.addEventListener('scroll', onScroll)
  containerRef.value?.addEventListener('mouseup', onMouseUp)
  document.addEventListener('pointerdown', onPointerDown)
  document.addEventListener('pointermove', onPointerMove)
  document.addEventListener('pointercancel', onPointerCancel)
  document.addEventListener('keydown', onKeyDown)
})

function dispose(): Promise<void> {
  if (disposal) return disposal
  persistPosition()
  disposed = true
  layoutReady = false
  navigationVersion++
  clearNavigationMarks()
  closePopup()
  documentGeneration++
  renderGeneration++
  for (const task of activeRenderTasks) task.cancel?.()
  activeRenderTasks.clear()
  const task = loadingTask
  const loadedDocument = pdfDoc
  loadingTask = null
  pdfDoc = null
  clearUndoTimer()
  for (const timer of flashTimers) clearTimeout(timer)
  flashTimers.clear()
  pageQueue = []
  pageLayouts = []
  queuedPages.clear()
  hitRegions.clear()
  pagesRef.value?.replaceChildren()
  resizeObserver.disconnect()
  if (resizeTimer) clearTimeout(resizeTimer)
  scrollRef.value?.removeEventListener('scroll', onScroll)
  containerRef.value?.removeEventListener('mouseup', onMouseUp)
  document.removeEventListener('pointerdown', onPointerDown)
  document.removeEventListener('pointermove', onPointerMove)
  document.removeEventListener('pointercancel', onPointerCancel)
  document.removeEventListener('keydown', onKeyDown)
  disposal = (async () => {
    if (task?.destroy) await task.destroy()
    else await loadedDocument?.destroy?.()
  })()
  return disposal
}
onBeforeUnmount(() => { void dispose().catch(() => {}) })

const pageState = computed(() => ({ page: currentPage.value, total: totalPages.value, scale: scale.value }))
function getPosition(): DocumentPosition {
  const position = capturePosition()
  return { mode: 'page', page: position?.page ?? 1, y: position?.offset ?? 0 }
}
async function restorePosition(position: DocumentPosition) {
  if (position.mode === 'page') await scrollToPage(position.page, { flash: false, y: position.y ?? 0 })
}
function getSelection(): DocumentSelection | null {
  const text = activeHighlight.value?.text ?? selectedText.value
  if (!text) return null
  const page = activeHighlight.value?.pageNum
    ?? Number(selectedRange?.startContainer.parentElement?.closest('[data-page]')?.getAttribute('data-page'))
  return { text, location: { position: { mode: 'page', page: page || currentPage.value } } }
}
async function navigate(location: DocumentLocation) {
  if (location.position.mode !== 'page') return
  if (location.highlightId) {
    await scrollToHighlight(location.position.page, location.highlightId)
  } else if (location.quote || location.region) {
    await scrollToEvidence({ label: `p${location.position.page}`, documentId: props.documentId,
      startPage: location.position.page - 1, quote: location.quote, region: location.region })
  } else await restorePosition(location.position)
}
async function setZoom(value: number) {
  if (disposed || !Number.isFinite(value)) return
  fitMode = false
  scale.value = Math.max(0.1, Math.min(3, value))
  await renderPdf()
}
async function getOutline(): Promise<DocumentOutlineItem[]> {
  const generation = documentGeneration
  const document = pdfDoc
  if (!document || disposed) return []
  const items = await document.getOutline?.() ?? []
  const result: DocumentOutlineItem[] = []
  async function visit(nodes: typeof items, level: number) {
    for (const item of nodes) {
      if (generation !== documentGeneration || disposed) return
      const destination = typeof item.dest === 'string' ? await document.getDestination(item.dest) : item.dest
      if (Array.isArray(destination) && destination.length) {
        const page = (typeof destination[0] === 'number' ? destination[0] : await document.getPageIndex(destination[0])) + 1
        if (Number.isSafeInteger(page) && page >= 1 && page <= document.numPages) {
          result.push({ id: `pdf-outline-${result.length}`, title: item.title, level, location: { position: { mode: 'page', page } } })
        }
      }
      if (item.items?.length) await visit(item.items, level + 1)
    }
  }
  await visit(items, 1)
  return generation === documentGeneration && !disposed ? result : []
}
async function search(query: string, onIncomplete?: (skippedPages: number) => void): Promise<DocumentSearchResult[]> {
  const generation = documentGeneration
  const document = pdfDoc
  const text = query.trim()
  if (!document || disposed || !text) return []
  const results: DocumentSearchResult[] = []
  let skippedPages = 0
  for (let page = 1; page <= document.numPages; page++) {
    if (generation !== documentGeneration || disposed) return []
    let fullText: string
    try {
      const content = await (await document.getPage(page)).getTextContent()
      fullText = content.items.map((item: { str?: string }) => item.str ?? '').join(' ')
    } catch {
      skippedPages++
      continue
    }
    if (generation !== documentGeneration || disposed) return []
    const start = fullText.toLocaleLowerCase().indexOf(text.toLocaleLowerCase())
    if (start >= 0) results.push({ id: `pdf-search-${page}`, text: fullText.slice(Math.max(0, start - 60), start + text.length + 100),
      location: { position: { mode: 'page', page }, quote: text } })
  }
  if (generation !== documentGeneration || disposed) return []
  if (skippedPages) onIncomplete?.(skippedPages)
  return results
}

defineExpose({ loadDocument, dispose, scrollToPage, scrollToEvidence, scrollToHighlight, search, getOutline, getPosition,
  restorePosition, getSelection, navigate, setZoom, fitToWidth, pageState, getPageCount: () => totalPages.value })
</script>

<style scoped>
.pdf-viewer { display: flex; flex-direction: column; height: 100%; position: relative; background: var(--bg-reader); }

.pdf-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 18px;
  min-height: 51px;
  background: var(--bg-base);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.tb-group { display: flex; align-items: center; gap: 4px; }
.page-indicator, .zoom-indicator {
  font-size: 12px;
  color: var(--text-secondary);
  min-width: 50px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.pdf-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 24px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 16px;
}

.pdf-pages { display: flex; flex-direction: column; align-items: center; gap: 22px; width: max-content; min-width: 100%; margin: 0 auto; }
.page-input { width: 38px; min-width: 0; padding: 3px; border: 1px solid var(--border); border-radius: 4px; background: var(--bg-base); font: inherit; text-align: center; }
.page-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.page-input-error { padding: 5px 18px; color: var(--danger); font-size: 12px; }
.evidence-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 14px 4px 18px;
  background: var(--bg-base);
  border-bottom: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 12px;
}
.page-current { color: var(--text-primary); }
.page-total { color: var(--text-muted); }
.fit-button { padding: 5px; background: transparent; border: 1px solid transparent; border-radius: 4px; cursor: pointer; }
.fit-button:hover { background: var(--bg-hover); border-color: var(--border); }

:deep(.pdf-page) {
  position: relative;
  isolation: isolate;
  background: white;
  box-shadow: 0 2px 8px rgb(53 45 38 / 12%), 0 0 0 1px rgb(53 45 38 / 6%);
  border-radius: 1px;
}
:deep(.pdf-page canvas) { display: block; }
:deep(.pdf-page.page-flash) { animation: page-flash 1.4s var(--ease-out); }
@keyframes page-flash {
  0% { outline: 3px solid var(--accent); outline-offset: 2px; }
  100% { outline: 3px solid transparent; outline-offset: 2px; }
}
:deep(.text-layer) {
  /* PDF.js 6 writes --font-height / --scale-x instead of inline font-size / transform.
     Keep this layout contract in sync with pdfjs-dist/web/pdf_viewer.css. */
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
  --scale-round-x: 1px;
  --scale-round-y: 1px;
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: hidden;
  line-height: 1;
  text-align: initial;
  letter-spacing: normal;
  word-spacing: normal;
  text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  mix-blend-mode: multiply;
}
:deep(.text-layer :is(span, br)) {
  color: transparent;
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0 0;
  user-select: text;
}
:deep(.text-layer > :not(.markedContent)),
:deep(.text-layer .markedContent span:not(.markedContent)) {
  --font-height: 0;
  --scale-x: 1;
  --rotate: 0deg;
  font-size: calc(var(--text-scale-factor) * var(--font-height));
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}
:deep(.text-layer .markedContent) { display: contents; }
/* Keep the selectable text invisible, including when global ::selection sets a color. */
:deep(.text-layer ::selection) { background: #fff4bf; color: transparent; }
:deep(.text-layer br::selection) { background: transparent; }
:deep(.pdf-highlight-layer) {
  position: absolute;
  inset: 0;
  z-index: 1;
  pointer-events: none;
  mix-blend-mode: multiply;
}
:deep(.pdf-highlight-overlay) {
  position: absolute;
  background: #ffe66a;
}
:deep(.pdf-evidence-layer) {
  position: absolute;
  inset: 0;
  z-index: 1;
  pointer-events: none;
  mix-blend-mode: multiply;
}
:deep(.pdf-evidence-outline) {
  position: absolute;
  background: #fff3b8;
}
:deep(.pdf-highlight-focus),
:deep(.pdf-note-focus) {
  position: absolute;
  z-index: 3;
  pointer-events: none;
  outline: 1px solid #a98524;
  outline-offset: 1px;
  border-radius: 1px;
}

.selection-popup {
  position: absolute;
  z-index: 100;
  display: flex;
  gap: 2px;
  padding: 4px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-light);
  border-radius: 8px;
  box-shadow: var(--shadow-card);
}
.popup-btn {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px;
  background: transparent;
  border: none;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  border-radius: 5px;
  font-family: inherit;
  transition: background 0.15s var(--ease-out), color 0.15s var(--ease-out);
}
.popup-btn:hover { background: var(--accent-dim); color: var(--accent); }
.popup-btn-remove:hover { color: var(--danger); background: var(--danger-dim); }
.popup-btn:disabled, .undo-btn:disabled, .feedback-close:disabled { opacity: 0.5; cursor: wait; }
.popup-btn:focus-visible, .undo-btn:focus-visible, .feedback-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.highlight-feedback {
  position: absolute;
  z-index: 101;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: calc(100% - 32px);
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-card);
  font-size: 12px;
}
.undo-btn, .feedback-close { flex-shrink: 0; border: 0; padding: 4px; background: transparent; font: inherit; cursor: pointer; border-radius: 3px; }
.undo-btn { color: var(--accent); font-weight: 600; }
.undo-btn:hover { text-decoration: underline; }
.feedback-close { color: var(--text-muted); font-size: 18px; line-height: 1; }
@media (max-width: 520px) {
  .pdf-toolbar { padding-left: 12px; padding-right: 12px; }
  .pdf-scroll { padding: 18px 24px; }
}
</style>
