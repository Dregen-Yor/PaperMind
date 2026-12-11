import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import PdfDocumentRenderer from '../components/document/PdfDocumentRenderer.vue'
import type { DocumentRendererExpose } from '../composables/useDocumentReader'
import type { DocumentDescriptor } from '../types/document'

const { getDocument, destroy } = vi.hoisted(() => ({ getDocument: vi.fn(), destroy: vi.fn() }))
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {}, getDocument,
  TextLayer: class {
    container: HTMLElement
    constructor({ container }: { container: HTMLElement }) { this.container = container }
    async render() { this.container.textContent = 'Measured score improves accuracy' }
  },
}))
const source: DocumentDescriptor = { id: 'pdf-a', type: 'pdf', title: 'Paper', sourceName: 'a.pdf', sourceHash: 'a'.repeat(64), sourceSize: 100, sourceUrl: 'papermind-document://pdf-a/source' }
let wrapper: VueWrapper | undefined
let aborted: AbortController
function pdf() {
  return {
    numPages: 8,
    getPage: async () => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      getTextContent: async () => ({ items: [{ str: 'Measured score improves accuracy' }] }),
    }),
    getOutline: async () => [{ title: 'Results', dest: [{ num: 7 }], items: [{ title: 'Detail', dest: 'detail', items: [] }] }],
    getDestination: async () => [3],
    getPageIndex: async () => 5,
  }
}
beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  aborted = new AbortController()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
  getDocument.mockImplementation(() => ({ promise: Promise.resolve(pdf()), destroy }))
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function open(hash = source.sourceHash) {
  wrapper = mount(PdfDocumentRenderer, { props: { source: { ...source, sourceHash: hash } }, global: { plugins: [createPinia()], stubs: { ElButton: { template: '<button><slot /></button>' }, ElIcon: true } } })
  await flushPromises()
  const adapter = wrapper.vm as unknown as DocumentRendererExpose
  await adapter.load({ ...source, sourceHash: hash }, 1, { signal: aborted.signal, isCurrent: () => !aborted.signal.aborted })
  await flushPromises()
  return adapter
}
describe('PDF document adapter', () => {
  it('loads only a protocol URL and translates page position into the existing PDF viewport', async () => {
    const adapter = await open()
    await adapter.navigate({ position: { mode: 'page', page: 6, y: 0.25 } })
    expect((wrapper!.get('.pdf-scroll').element as HTMLElement).scrollTop).toBe(4334)
    expect(adapter.getPosition()).toEqual({ mode: 'page', page: 6, y: 0.25 })
    expect(adapter.capabilities).toMatchObject({ paginated: true, zoom: true, qa: true })
    expect(getDocument).toHaveBeenCalledWith({ url: 'papermind-document://pdf-a/source' })
    expect(wrapper!.find('.pdf-toolbar').exists()).toBe(false)
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(window.db.docling.convert).not.toHaveBeenCalled()
    expect(window.db.documentSummary.parse).not.toHaveBeenCalled()
  })
  it('exposes nested outline and searchable text using 1-based page locations', async () => {
    const adapter = await open()
    expect(await adapter.outline()).toMatchObject([
      { title: 'Results', level: 1, location: { position: { mode: 'page', page: 6 } } },
      { title: 'Detail', level: 2, location: { position: { mode: 'page', page: 4 } } },
    ])
    const results = await adapter.search('score')
    expect(results).toHaveLength(8)
    expect(results[0]).toMatchObject({ text: 'Measured score improves accuracy', location: { position: { mode: 'page', page: 1 }, quote: 'score' } })
    await adapter.restorePosition({ mode: 'page', page: 900, y: 0.5 })
    expect(adapter.getPosition()).toEqual({ mode: 'page', page: 8, y: 0.5 })
  })
  it('migrates the legacy reading position once and never applies it to replacement bytes', async () => {
    localStorage.setItem('papermind:reading-position:pdf-a', JSON.stringify({ page: 99, offset: 0.25 }))
    await open()
    expect(JSON.parse(localStorage.getItem(`document-position:pdf-a:${'a'.repeat(64)}`)!)).toEqual({ mode: 'page', page: 8, y: 0.25 })
    wrapper!.unmount(); wrapper = undefined
    localStorage.setItem('papermind:reading-position:pdf-a', JSON.stringify({ page: 7, offset: 0.5 }))
    await open('b'.repeat(64))
    expect(localStorage.getItem(`document-position:pdf-a:${'b'.repeat(64)}`)).toBeNull()
    expect((wrapper!.get('.pdf-scroll').element as HTMLElement).scrollTop).toBe(0)
  })
  it('preserves an existing hash-specific position instead of overwriting it during migration', async () => {
    const key = `document-position:pdf-a:${'a'.repeat(64)}`
    localStorage.setItem(key, JSON.stringify({ mode: 'page', page: 3 }))
    localStorage.setItem('papermind:reading-position:pdf-a', JSON.stringify({ page: 7, offset: 0.8 }))
    await open()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ mode: 'page', page: 3 })
  })
  it('discards text search that completes after disposal', async () => {
    const adapter = await open()
    const document = await getDocument.mock.results[0].value.promise
    let finish!: (value: unknown) => void
    document.getPage = async () => ({ getTextContent: () => new Promise(resolve => { finish = resolve }) })
    const results = adapter.search('score')
    await flushPromises()
    await adapter.dispose()
    finish({ items: [{ str: 'Measured score' }] })
    expect(await results).toEqual([])
  })
  it('disposes loading tasks and listeners once and suppresses late readiness and search completion', async () => {
    let finish!: (value: ReturnType<typeof pdf>) => void
    getDocument.mockImplementation(() => ({ promise: new Promise(resolve => { finish = resolve }), destroy }))
    wrapper = mount(PdfDocumentRenderer, { props: { source }, global: { plugins: [createPinia()] } })
    const adapter = wrapper.vm as unknown as DocumentRendererExpose
    const loaded = adapter.load(source, 1, { signal: aborted.signal, isCurrent: () => !aborted.signal.aborted })
    await flushPromises()
    aborted.abort()
    await adapter.dispose()
    finish(pdf())
    await loaded
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(adapter.capabilities.qa).toBe(false)
    expect(wrapper.findAll('.pdf-page')).toHaveLength(0)
    expect(await adapter.search('score')).toEqual([])
  })
})
