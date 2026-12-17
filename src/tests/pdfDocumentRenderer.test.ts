import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import PdfDocumentRenderer from '../components/document/PdfDocumentRenderer.vue'
import DocumentReaderShell from '../components/document/DocumentReaderShell.vue'
import { createDocumentRendererRegistry, type DocumentRendererExpose } from '../composables/useDocumentReader'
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
function pdf(unreadablePages = new Set<number>()) {
  return {
    numPages: 8,
    getPage: async (page: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      getTextContent: async () => {
        if (unreadablePages.has(page)) throw new Error('/private/page')
        return { items: [{ str: 'Measured score improves accuracy' }] }
      },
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
  it.each([
    ['PasswordException', 'PDF_PASSWORD_PROTECTED'],
    ['InvalidPDFException', 'CORRUPT_DOCUMENT'],
  ])('maps PDF.js %s to a safe code', async (name, code) => {
    getDocument.mockImplementationOnce(() => ({
      promise: Promise.reject(Object.assign(new Error('/private/source.pdf'), { name, code: 1 })),
      destroy,
    }))
    await expect(open()).rejects.toEqual({ code })
  })

  it('keeps the canvas and scroll position when outline and page text extraction fail, then retries search', async () => {
    const unreadable = new Set([2])
    const document = pdf(unreadable)
    vi.spyOn(document, 'getOutline').mockRejectedValue(new Error('/private/outline'))
    getDocument.mockImplementationOnce(() => ({ promise: Promise.resolve(document), destroy }))
    const registry = createDocumentRendererRegistry([{ type: 'pdf', load: async () => PdfDocumentRenderer }])
    const position = { mode: 'page', page: 2, y: 0.25 }
    const key = `document-position:${source.id}:${source.sourceHash}`
    localStorage.setItem(key, JSON.stringify(position))
    wrapper = mount(DocumentReaderShell, { props: { document: source, registry }, global: { plugins: [createPinia()] } })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    const scroll = wrapper.get('.pdf-scroll')
    const canvas = wrapper.get('[data-page="2"] canvas').element
    expect(scroll.element.scrollTop).toBe(1046)
    await scroll.trigger('scroll')
    await wrapper.get('[data-action="outline"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('nav').text()).toContain('目录加载失败')
    await wrapper.get('[data-action="search"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('score')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('.reader-navigation [role="alert"]').text()).toContain('1 页文字提取失败')
    expect(wrapper.text()).not.toMatch(/private|目录加载失败/)
    expect(wrapper.findAll('[data-search-result]')).toHaveLength(7)
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.findAll('[data-page="2"] canvas')).toHaveLength(1)
    expect(wrapper.get('[data-page="2"] canvas').element).toBe(canvas)
    expect(wrapper.get('.pdf-scroll').element.scrollTop).toBe(1046)
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(position)
    unreadable.clear()
    await wrapper.get('input[type="search"]').setValue('accuracy')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-search-result]')).toHaveLength(8)
    expect(getDocument).toHaveBeenCalledOnce()
    expect(destroy).not.toHaveBeenCalled()
  })

  it('loads only a protocol URL and translates page position into the existing PDF viewport', async () => {
    const adapter = await open()
    await adapter.navigate({ position: { mode: 'page', page: 6, y: 0.25 } })
    expect((wrapper!.get('.pdf-scroll').element as HTMLElement).scrollTop).toBe(4334)
    expect(adapter.getPosition()).toEqual({ mode: 'page', page: 6, y: 0.25 })
    expect(adapter.capabilities).toMatchObject({ paginated: true, zoom: true, qa: true })
    expect(getDocument).toHaveBeenCalledWith({ url: 'papermind-document://pdf-a/source' })
    expect(wrapper!.find('.pdf-toolbar').exists()).toBe(false)
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(window.db.documentSummary.get).not.toHaveBeenCalled()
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

it('returns distinct offsets for repeated hits on one page', async () => {
  const hits = await (await open()).search('e')
  const first = hits.filter(hit => hit.location.position.mode === 'page' && hit.location.position.page === 1)
  expect(first.map(hit => hit.location.searchOffset)).toEqual([1, 6, 13, 21])
  expect(new Set(first.map(hit => hit.id)).size).toBe(4)
})

it('derives numbered headings without treating body text as an outline', async () => {
  const doc = pdf()
  getDocument.mockReturnValue({ promise: Promise.resolve({
    ...doc, numPages: 1, getOutline: async () => null,
    getPage: async () => ({ ...await doc.getPage(1), getTextContent: async () => ({
      items: [{ str: '1 Introduction', height: 15 }, { str: '1.1 Prior work', height: 13 },
        { str: '2.1', height: 11, transform: [1, 0, 0, 1, 20, 500], width: 16 },
        { str: 'ScreenSpot', height: 11, transform: [1, 0, 0, 1, 42, 500], width: 68 },
        { str: '3实验结果', height: 11 },
        ...Array(8).fill({ str: '2 instances were used', height: 10 })],
    }) }),
  }), destroy })
  expect(await (await open()).outline()).toMatchObject([
    { title: '1 Introduction', level: 1 }, { title: '1.1 Prior work', level: 2 },
    { title: '2.1 ScreenSpot', level: 2 }, { title: '3实验结果', level: 1 },
  ])
})
