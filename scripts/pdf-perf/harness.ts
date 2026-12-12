import { createApp } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import PdfViewer from '../../src/components/PdfViewer.vue'
import { makeFixturePdf } from './fixture'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'

document.body.style.margin = '0'
document.body.style.background = '#fff'
document.getElementById('app')!.style.cssText = 'width:720px;height:820px;'
Object.assign(window, {
  db: {
    document: { get: async (id: string) => ({ id, type: 'pdf' }) },
    highlight: { listByDocument: async () => [] },
  },
})

const waitFor = (predicate: () => boolean, timeoutMs = 30000): Promise<void> => new Promise((resolve, reject) => {
  const start = performance.now()
  const timer = window.setInterval(() => {
    if (predicate()) {
      clearInterval(timer)
      resolve()
    } else if (performance.now() - start > timeoutMs) {
      clearInterval(timer)
      reject(new Error('PDF benchmark timed out'))
    }
  }, 10)
})

async function run() {
  console.log('[pdf-perf] mount')
  const bytes = makeFixturePdf()
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
  const start = performance.now()
  const app = createApp(PdfViewer, { src: url, documentId: 'benchmark-paper' })
  app.use(createPinia())
  app.use(ElementPlus)
  const viewer = app.mount('#app') as InstanceType<typeof PdfViewer>
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'
  // The first page can finish before the viewer has measured the rest of the PDF.
  const [, firstPageMs] = await Promise.all([
    viewer.loadDocument(),
    waitFor(() => !!document.querySelector('.pdf-page[data-page="1"][data-rendered="true"]'))
      .then(() => performance.now() - start),
  ])
  console.log('[pdf-perf] first page')
  await new Promise(resolve => setTimeout(resolve, 400))
  const renderedAfterOpen = document.querySelectorAll('.pdf-page[data-rendered="true"]').length

  const jumpStart = performance.now()
  const jump = viewer.scrollToPage(50)
  await waitFor(() => !!document.querySelector('.pdf-page[data-page="50"][data-rendered="true"]'))
  await jump
  console.log('[pdf-perf] jump')
  const jumpMs = performance.now() - jumpStart

  const zoomStart = performance.now()
  await viewer.setZoom(viewer.pageState.scale + 0.2)
  await waitFor(() => !!document.querySelector('.pdf-page[data-page="50"][data-rendered="true"]'))
  console.log('[pdf-perf] zoom')
  const zoomMs = performance.now() - zoomStart
  await new Promise(resolve => setTimeout(resolve, 400))
  const renderedAfterZoom = document.querySelectorAll('.pdf-page[data-rendered="true"]').length
  const usedJsHeapMiB = ((performance as any).memory?.usedJSHeapSize ?? null) === null
    ? null : (performance as any).memory.usedJSHeapSize / 1024 / 1024
  app.unmount()
  URL.revokeObjectURL(url)
  return { fixturePages: 60, fixtureBytes: bytes.byteLength, firstPageMs, jumpMs, zoomMs,
    renderedAfterOpen, renderedAfterZoom, usedJsHeapMiB }
}

Object.assign(window, {
  __pdfBenchResult: run().catch(error => ({ error: error instanceof Error ? error.stack : String(error) })),
})
