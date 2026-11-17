import { createApp, defineComponent, h, nextTick, ref, watch } from 'vue'
import { createPinia } from 'pinia'
import DocumentReaderShell from '../../components/document/DocumentReaderShell.vue'
import PdfDocumentRenderer from '../../components/document/PdfDocumentRenderer.vue'
import { createDocumentRendererRegistry } from '../../composables/useDocumentReader'
import type { DocumentDescriptor } from '../../types/document'
import '../../styles/global.css'

const source: DocumentDescriptor = {
  id: 'mobile-pdf', type: 'pdf', title: 'Mobile navigation', sourceName: 'navigation.pdf',
  sourceHash: 'a'.repeat(64), sourceSize: 1, sourceUrl: 'papermind-document://mobile-pdf/source',
}
Object.assign(window, { db: {
  document: { get: async () => source },
  highlight: { listByDocument: async () => [] },
} })
const registry = createDocumentRendererRegistry([{ type: 'pdf', load: async () => PdfDocumentRenderer }])
const reader = ref<InstanceType<typeof DocumentReaderShell>>()
let navigation: Promise<void> = Promise.resolve()
async function settled() {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 250))
}
function measure(page: number) {
  const scroll = document.querySelector<HTMLElement>('.pdf-scroll')!
  const viewport = scroll.getBoundingClientRect()
  const target = document.querySelector<HTMLElement>(`.pdf-page[data-page="${page}"]`)!.getBoundingClientRect()
  const evidence = document.querySelector<HTMLElement>(`.pdf-page[data-page="${page}"] .pdf-evidence-outline`)?.getBoundingClientRect()
  return {
    viewportHeight: viewport.height,
    scrollTop: scroll.scrollTop,
    pageTop: target.top - viewport.top,
    evidenceHeight: evidence?.height ?? 0,
    evidenceCenterOffset: evidence ? (evidence.top + evidence.bottom - viewport.top - viewport.bottom) / 2 : null,
    contentActive: document.querySelector('[data-reader-content]')!.classList.contains('mobile-active'),
  }
}
async function exerciseNavigation() {
  await reader.value!.showExtension('notes')
  await settled()
  const hiddenBeforeNote = document.querySelector<HTMLElement>('.pdf-scroll')!.clientHeight === 0
  document.querySelector<HTMLButtonElement>('[data-note-jump]')!.click()
  await navigation
  await settled()
  const note = measure(3)

  await reader.value!.navigate({ position: { mode: 'page', page: 1 } })
  await reader.value!.showExtension('qa')
  await settled()
  const hiddenBeforeCitation = document.querySelector<HTMLElement>('.pdf-scroll')!.clientHeight === 0
  document.querySelector<HTMLButtonElement>('[data-citation-jump]')!.click()
  await navigation
  // The existing PDF evidence operation intentionally scrolls smoothly.
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const state = measure(3)
    if (state.evidenceCenterOffset !== null && Math.abs(state.evidenceCenterOffset) < 2) break
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  return { hiddenBeforeNote, hiddenBeforeCitation, note, citation: measure(3) }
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
          'data-note-jump': '', onClick: () => { navigation = navigate({ position: { mode: 'page', page: 3 } }) },
        }, 'Jump to note'),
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
