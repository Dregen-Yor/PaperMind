import { createApp, defineComponent, h, nextTick, ref, watch } from 'vue'
import { createPinia } from 'pinia'
import MarkdownContent from '../../components/MarkdownContent.vue'
import { evidenceHref, type SourceRef } from '../../utils/sourceRef'
import DocumentReaderShell from '../../components/document/DocumentReaderShell.vue'
import PdfDocumentRenderer from '../../components/document/PdfDocumentRenderer.vue'
import { createDocumentRendererRegistry } from '../../composables/useDocumentReader'
import type { DocumentDescriptor, Highlight } from '../../types/document'
import '../../styles/global.css'

const source: DocumentDescriptor = {
  id: 'mobile-pdf', type: 'pdf', title: 'Mobile navigation', sourceName: 'navigation.pdf',
  sourceHash: 'a'.repeat(64), sourceSize: 1, sourceUrl: 'papermind-document://mobile-pdf/source',
}
const mark: Highlight = {
  id: 'note-on-page-3', documentId: source.id, pageNum: 3, text: 'Navigation page 3',
  color: '#ffe66a', note: 'Read again', startOffset: 0, endOffset: 'Navigation page 3'.length, createdAt: 1,
}
Object.assign(window, { db: {
  document: { get: async () => source },
  highlight: { listByDocument: async () => [mark] },
} })
const registry = createDocumentRendererRegistry([{ type: 'pdf', load: async () => PdfDocumentRenderer }])
const reader = ref<InstanceType<typeof DocumentReaderShell>>()
let navigation: Promise<void> = Promise.resolve()
async function settled() {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 250))
}
function measure(page: number, selector: string) {
  const scroll = document.querySelector<HTMLElement>('.pdf-scroll')!
  const viewport = scroll.getBoundingClientRect()
  const target = document.querySelector<HTMLElement>(`.pdf-page[data-page="${page}"]`)!
  const frame = target.querySelector<HTMLElement>(selector)?.getBoundingClientRect()
  return {
    viewportHeight: viewport.height,
    scrollTop: scroll.scrollTop,
    pageTop: target.getBoundingClientRect().top - viewport.top,
    frameHeight: frame?.height ?? 0,
    // scrollIntoView centers within the scrollport, excluding borders and a horizontal scrollbar.
    centerOffset: frame ? (frame.top + frame.bottom - 2 * (viewport.top + scroll.clientTop) - scroll.clientHeight) / 2 : null,
    contentActive: document.querySelector('[data-reader-content]')!.classList.contains('mobile-active'),
  }
}
async function waitForCenter(selector: string) {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const state = measure(3, selector)
    if (state.centerOffset !== null && Math.abs(state.centerOffset) < 2) return state
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  return measure(3, selector)
}
async function exerciseNavigation() {
  await reader.value!.showExtension('notes')
  await settled()
  const hiddenBeforeNote = document.querySelector<HTMLElement>('.pdf-scroll')!.clientHeight === 0
  document.querySelector<HTMLButtonElement>('[data-note-jump]')!.click()
  await navigation
  const note = await waitForCenter('.pdf-note-focus')
  await reader.value!.navigate({ position: { mode: 'page', page: 3 } })
  await settled()
  const plain = measure(3, '.pdf-note-focus')

  await reader.value!.navigate({ position: { mode: 'page', page: 1 } })
  await reader.value!.showExtension('qa')
  await settled()
  const hiddenBeforeCitation = document.querySelector<HTMLElement>('.pdf-scroll')!.clientHeight === 0
  document.querySelector<HTMLButtonElement>('[data-citation-jump]')!.click()
  await navigation
  const citation = await waitForCenter('.pdf-evidence-outline')
  await reader.value!.navigate({ position: { mode: 'page', page: 1 } })
  await reader.value!.showExtension('summary')
  await settled()
  const hiddenBeforeFigure = document.querySelector<HTMLElement>('.pdf-scroll')!.clientHeight === 0
  document.querySelector<HTMLElement>('.paper-source')!.click()
  await navigation
  const figure = await waitForCenter('.pdf-evidence-outline')
  document.querySelector<HTMLButtonElement>('[data-action="search"]')!.click()
  await nextTick()
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!
  input.value = 'page'
  input.dispatchEvent(new Event('input'))
  await nextTick()
  input.form!.requestSubmit()
  const deadline = Date.now() + 2000
  while (!document.querySelector('[data-search-result]') && Date.now() < deadline) await settled()
  const hits = document.querySelectorAll<HTMLButtonElement>('[data-search-result]')
  hits[5]?.click()
  await settled()
  const secondMatch = await waitForCenter('.pdf-evidence-outline')
  const selected = document.querySelector('[data-search-result][aria-current="true"]')?.textContent
  return { matches: hits.length, secondMatch, selected, hiddenBeforeNote, hiddenBeforeCitation, hiddenBeforeFigure, note, plain, citation, figure }
}
const result = new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('Mobile PDF navigation fixture timed out')), 15000)
  let started = false
  const Harness = defineComponent({
    setup() {
      watch(() => reader.value?.state.phase, async phase => {
        if (phase === 'error') {
          clearTimeout(timeout)
          reject(new Error('PDF renderer failed'))
        }
        if (phase !== 'ready' || started) return
        started = true
        try { resolve(await exerciseNavigation()) }
        catch (error) { reject(error) }
        finally { clearTimeout(timeout) }
      }, { flush: 'post' })
      return () => h(DocumentReaderShell, { ref: reader, document: source, registry }, {
        // Notes uses the shell's origin-bound slot navigation, as the route does.
        notes: ({ navigate }: { navigate: InstanceType<typeof DocumentReaderShell>['navigate'] }) => h('button', {
          'data-note-jump': '',
          onClick: () => {
            navigation = navigate({ position: { mode: 'page', page: mark.pageNum }, highlightId: mark.id })
          },
        }, 'Jump to note'),
        summary: () => h(MarkdownContent, {
          documentId: source.id,
          content: '[Figure 2 · 第 3 页](' + evidenceHref(source.id, 2, { x: 0.1, y: 0.22, width: 0.4, height: 0.25 }) + ')',
          onOpenSource: (target: SourceRef) => {
            navigation = reader.value!.navigate({ position: { mode: 'page', page: target.startPage! + 1 }, region: target.region })
          },
        }),
        // Same-document source callbacks in DocumentReaderView use the exposed shell navigation.
        qa: () => h('button', {
          'data-citation-jump': '', onClick: () => {
            navigation = reader.value!.navigate({ position: { mode: 'page', page: 3 }, quote: 'Evidence target on page 3',
              region: { x: 0.1, y: 0.78, width: 0.75, height: 0.05 } })
          },
        }, 'Jump to citation'),
      })
    },
  })
  createApp(Harness).use(createPinia()).mount('#app')
})
Object.assign(window, { pdfNavigationResult: result })
