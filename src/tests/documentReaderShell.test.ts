import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, onUnmounted, reactive, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import DocumentReaderShell from '../components/document/DocumentReaderShell.vue'
import { docx } from './fixtures/docxPackage'

const docxPreview = vi.hoisted(() => ({ renderAsync: vi.fn() }))
vi.mock('docx-preview', () => ({ renderAsync: docxPreview.renderAsync }))
import DocxDocumentRenderer from '../components/document/DocxDocumentRenderer.vue'
import {
  createDocumentRendererRegistry,
  type DocumentRendererExpose,
  type RendererRegistration,
} from '../composables/useDocumentReader'
import type { DocumentCapabilities, DocumentDescriptor, DocumentErrorCode, DocumentPosition } from '../types/document'
import { reduceDocumentReaderState } from '../utils/documentReader'

const baseCapabilities: DocumentCapabilities = {
  outline: false, search: false, selection: false, paginated: false,
  zoom: false, typography: false, highlights: false, notes: false, qa: false, summary: false,
}
const source = (id = 'doc-a', type: DocumentDescriptor['type'] = 'docx', hash = 'a'): DocumentDescriptor => ({
  id, type, title: id, sourceName: `${id}.${type}`, sourceHash: hash.repeat(64),
  sourceSize: 10, sourceUrl: `papermind-document://source/${id}`,
})
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function renderer(options: {
  capabilities?: Partial<DocumentCapabilities>
  load?: () => Promise<void>
  dispose?: () => Promise<void>
  search?: DocumentRendererExpose['search']
  position?: DocumentPosition
  renderError?: boolean
  restore?: () => Promise<void>
  outline?: DocumentRendererExpose['outline']
} = {}) {
  const log: string[] = []
  const liveCapabilities = reactive({ ...baseCapabilities, ...options.capabilities })
  let emitPosition: () => void = () => {}
  let emitError: (error: unknown) => void = () => {}
  const restore = vi.fn(async (_position: DocumentPosition) => { await options.restore?.() })
  const navigate = vi.fn(async () => {})
  const zoom = vi.fn(async () => {})
  const typography = vi.fn(async () => {})
  const dispose = vi.fn(async () => {
    log.push('dispose')
    await options.dispose?.()
  })
  const component = defineComponent({
    props: ['source', 'generation'],
    emits: ['position-change', 'error'],
    setup(props, { expose, emit }) {
      const text = ref('')
      log.push('mount')
      onUnmounted(() => log.push('unmount'))
      emitPosition = () => emit('position-change')
      emitError = error => emit('error', error)
      const api: DocumentRendererExpose = {
        capabilities: liveCapabilities,
        async load(document) {
          log.push(`load:${document.id}`)
          await options.load?.()
          text.value = `content:${document.id}`
        },
        outline: options.outline ?? (async () => [{ id: 'heading', title: 'Heading', level: 1, location: { position: { mode: 'flow', anchor: 'heading', scrollRatio: 0.2 } } }]),
        search: options.search ?? (async () => [{ id: 'result', text: '<b>plain result</b>', location: { position: { mode: 'flow', scrollRatio: 0.4 } } }]),
        navigate,
        getPosition: () => options.position ?? { mode: 'flow', scrollRatio: 0.6 },
        restorePosition: restore,
        getSelection: () => null,
        setZoom: zoom,
        setTypography: typography,
        dispose,
      }
      expose(api)
      return () => {
        if (options.renderError) throw new Error('/Users/private/secret fragment api_key=secret')
        return h('article', { 'data-rendered-id': props.source.id }, text.value)
      }
    },
  })
  return { component, capabilities: liveCapabilities, log, restore, navigate, zoom, typography, dispose, emitPosition: () => emitPosition(), emitError: (error: unknown) => emitError(error) }
}
function registry(component: ReturnType<typeof renderer>['component'], extra: Partial<Record<DocumentDescriptor['type'], () => Promise<unknown>>> = {}) {
  return createDocumentRendererRegistry(['pdf', 'docx', 'markdown'].map(type => ({
    type,
    load: extra[type as DocumentDescriptor['type']] ?? (async () => component),
  })) as RendererRegistration[])
}
const wrappers: VueWrapper[] = []
function shell(props: { document: DocumentDescriptor | null; registry: ReturnType<typeof registry> }, slots = {}) {
  const wrapper = mount(DocumentReaderShell, { props, slots, attachTo: document.body })
  wrappers.push(wrapper)
  return wrapper
}
beforeEach(() => localStorage.clear())
afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('document renderer registry', () => {
  it('resolves lazily and rejects duplicate, missing and unknown configuration without fallback', () => {
    const adapter = renderer()
    const load = vi.fn(async () => adapter.component)
    const entry = { type: 'pdf' as const, load }
    expect(() => createDocumentRendererRegistry([entry, entry])).toThrow()
    expect(() => createDocumentRendererRegistry([{ ...entry, type: 'exe' } as unknown as RendererRegistration])).toThrow()
    const registered = registry(adapter.component, { pdf: load })
    expect(load).not.toHaveBeenCalled()
    expect(registered.resolve('pdf').load).toBe(load)
    expect(() => registered.resolve('exe' as 'pdf')).toThrow()
    expect(() => createDocumentRendererRegistry([entry]).resolve('docx')).toThrow()
  })
})

describe('capability-driven reader shell', () => {
  it('renders only supported controls and mounts extensions only when capability and slot both exist', async () => {
    const adapter = renderer({ capabilities: { search: true, typography: true, notes: true, summary: true } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) }, { qa: 'QA content', notes: 'Notes content' })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.find('[data-action="search"]').exists()).toBe(true)
    expect(wrapper.find('[data-action="typography"]').exists()).toBe(true)
    expect(wrapper.find('[data-action="zoom-in"]').exists()).toBe(false)
    expect(wrapper.find('[data-action="next-page"]').exists()).toBe(false)
    expect(wrapper.find('[data-slot="qa"]').exists()).toBe(false)
    expect(wrapper.find('[data-slot="summary"]').exists()).toBe(false)
    expect(wrapper.find('[data-slot="notes"]').text()).toBe('Notes content')
    expect(wrapper.find('button[disabled]').exists()).toBe(false)
  })

  it('removes extension tabs when their supplied slots disappear', async () => {
    const adapter = renderer({ capabilities: { notes: true } })
    const registered = registry(adapter.component)
    const hasNotes = ref(true)
    const Harness = defineComponent({
      setup: () => () => h(DocumentReaderShell, { document: source(), registry: registered }, hasNotes.value ? { notes: () => h('p', 'Notes') } : {}),
    })
    const wrapper = mount(Harness, { attachTo: document.body })
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.find('[data-slot="notes"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="文档阅读工具"]').exists()).toBe(false)
    const extensionPane = wrapper.get('[data-reader-extensions]').element as HTMLElement
    extensionPane.focus()
    hasNotes.value = false
    await flushPromises()
    expect(wrapper.find('[data-reader-extensions]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('[data-reader-content]').element)
  })

  it('restores focus when the active extension slot disappears while another remains', async () => {
    const adapter = renderer({ capabilities: { qa: true, notes: true } })
    const registered = registry(adapter.component)
    const hasQuestions = ref(true)
    const Harness = defineComponent({
      setup: () => () => h(DocumentReaderShell, { document: source(), registry: registered }, {
        ...(hasQuestions.value ? { qa: () => h('button', { id: 'question-input' }, 'Question') } : {}),
        notes: () => h('p', 'Remaining notes'),
      }),
    })
    const wrapper = mount(Harness, { attachTo: document.body })
    wrappers.push(wrapper)
    await flushPromises()
    const question = wrapper.get('#question-input').element as HTMLElement
    question.focus()
    hasQuestions.value = false
    await flushPromises()
    expect(wrapper.get('[data-slot="notes"]').text()).toBe('Remaining notes')
    expect(document.activeElement).toBe(wrapper.get('[data-reader-extensions]').element)
  })

  it('moves keyboard focus to the repair action when a focused reader fails', async () => {
    const pending = deferred()
    const adapter = renderer({ load: () => pending.promise })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    const content = wrapper.get('[data-reader-content]').element as HTMLElement
    content.focus()
    pending.reject({ code: 'SOURCE_FILE_MISSING', message: 'private' })
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-action="repair"]').element)
  })

  it('disposes the loading adapter before mounting the next and isolates late DOM and state writes', async () => {
    const oldLoad = deferred()
    const oldDispose = deferred()
    const first = renderer({ load: () => oldLoad.promise, dispose: () => oldDispose.promise })
    const second = renderer()
    const registered = registry(first.component, { pdf: async () => second.component })
    const wrapper = shell({ document: source('docx-a'), registry: registered })
    await flushPromises()
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await flushPromises()
    expect(first.dispose).toHaveBeenCalledOnce()
    expect(first.log.indexOf('dispose')).toBeLessThan(first.log.indexOf('unmount'))
    expect(second.log).toEqual([])
    oldDispose.resolve()
    await flushPromises()
    expect(wrapper.text()).toContain('content:pdf-b')
    oldLoad.resolve()
    await flushPromises()
    expect(wrapper.text()).not.toContain('content:docx-a')
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(first.restore).not.toHaveBeenCalled()
    expect(first.dispose).toHaveBeenCalledOnce()
  })

  it('contains failed disposal before allowing a retry to mount the next document', async () => {
    const adapter = renderer({ dispose: async () => { throw new Error('/private/cleanup') } })
    const next = renderer()
    const wrapper = shell({ document: source(), registry: registry(adapter.component, { pdf: async () => next.component }) })
    await flushPromises()
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('error')
    expect(wrapper.text()).not.toContain('/private')
    expect(next.log).toEqual([])
    await wrapper.get('[data-action="retry"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('content:pdf-b')
    expect(adapter.dispose).toHaveBeenCalledOnce()
  })

  it('does not mount a lazy component resolved after a newer route', async () => {
    const lazy = deferred<ReturnType<typeof renderer>['component']>()
    const first = renderer()
    const second = renderer()
    const wrapper = shell({ document: source(), registry: registry(first.component, { docx: () => lazy.promise, pdf: async () => second.component }) })
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await flushPromises()
    lazy.resolve(first.component)
    await flushPromises()
    expect(first.log).toEqual([])
    expect(wrapper.text()).toContain('content:pdf-b')
  })

  it('binds saved positions to id and hash and ignores events from retired renderers', async () => {
    localStorage.setItem(`document-position:doc-a:${'a'.repeat(64)}`, JSON.stringify({ mode: 'flow', scrollRatio: 0.3 }))
    const first = renderer()
    const second = renderer()
    const wrapper = shell({ document: source(), registry: registry(first.component, { pdf: async () => second.component }) })
    await flushPromises()
    expect(first.restore).toHaveBeenCalledWith({ mode: 'flow', scrollRatio: 0.3 })
    first.emitPosition()
    expect(JSON.parse(localStorage.getItem(`document-position:doc-a:${'a'.repeat(64)}`)!)).toEqual({ mode: 'flow', scrollRatio: 0.6 })
    await wrapper.setProps({ document: source('doc-a', 'pdf', 'b') })
    await flushPromises()
    expect(second.restore).not.toHaveBeenCalled()
    localStorage.removeItem(`document-position:doc-a:${'b'.repeat(64)}`)
    first.emitPosition()
    expect(localStorage.getItem(`document-position:doc-a:${'b'.repeat(64)}`)).toBeNull()
  })

  it('ignores malformed positions and survives unavailable storage', async () => {
    localStorage.setItem(`document-position:doc-a:${'a'.repeat(64)}`, '{"mode":"flow","scrollRatio":4}')
    const adapter = renderer()
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    expect(adapter.restore).not.toHaveBeenCalled()
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    adapter.emitPosition()
    expect(wrapper.attributes('data-state')).toBe('ready')
    write.mockRestore()
  })

  it('provides keyboard-focusable search/outline results and restores focus when closing or navigating', async () => {
    const adapter = renderer({ capabilities: { search: true, outline: true } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    const trigger = wrapper.get('[data-action="search"]')
    const buttonElement = trigger.element as HTMLElement
    buttonElement.focus()
    await trigger.trigger('click')
    expect(document.activeElement).toBe(wrapper.get('input[type="search"]').element)
    await wrapper.get('input[type="search"]').setValue('result')
    await wrapper.get('form[role="search"]').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-search-result] b').exists()).toBe(false)
    expect(wrapper.get('[data-search-result]').text()).toContain('<b>plain result</b>')
    await wrapper.get('[data-search-result]').trigger('click')
    await flushPromises()
    expect(adapter.navigate).toHaveBeenCalledWith({ position: { mode: 'flow', scrollRatio: 0.4 } })
    expect(document.activeElement).toBe(wrapper.get('[data-reader-content]').element)
    await trigger.trigger('click')
    await wrapper.get('input[type="search"]').trigger('keydown', { key: 'Escape' })
    expect(document.activeElement).toBe(trigger.element)
    await wrapper.get('[data-action="outline"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-outline-item]').text()).toBe('Heading')
  })

  it('restores the reading position and shows the text even while the outline is pending or fails', async () => {
    const pending = deferred<Awaited<ReturnType<DocumentRendererExpose['outline']>>>()
    const position = { mode: 'flow', scrollRatio: 0.3 }
    localStorage.setItem(`document-position:doc-a:${'a'.repeat(64)}`, JSON.stringify(position))
    const adapter = renderer({ capabilities: { outline: true }, outline: () => pending.promise })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(adapter.restore).toHaveBeenCalledWith(position)
    const body = wrapper.get('article').element
    await wrapper.get('[data-action="outline"]').trigger('click')
    expect(wrapper.get('nav').text()).toContain('正在加载目录')
    pending.reject(new Error('/private/outline'))
    await flushPromises()
    expect(wrapper.get('nav [role="alert"]').text()).toContain('目录加载失败')
    expect(wrapper.text()).not.toContain('/private')
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.get('article').element).toBe(body)
    expect(adapter.dispose).not.toHaveBeenCalled()
    await wrapper.get('.close-panel').trigger('click')
    expect(wrapper.text()).not.toContain('目录加载失败')
  })

  it('keeps the search form focused and the same content mounted for another search after a failure', async () => {
    const adapter = renderer({
      capabilities: { search: true },
      async search(query) {
        if (query === 'query') throw new Error('private search failure')
        return [{ id: 'match', text: 'Recovered result', location: { position: { mode: 'flow', scrollRatio: 0.5 } } }]
      },
    })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    const body = wrapper.get('article').element
    await wrapper.get('[data-action="search"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('query')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.get('.reader-navigation [role="alert"]').text()).toContain('搜索失败')
    expect(wrapper.text()).not.toMatch(/private|0 个结果/)
    expect(document.activeElement).toBe(wrapper.get('input[type="search"]').element)
    await wrapper.get('input[type="search"]').setValue('another')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[data-search-result]').text()).toBe('Recovered result')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.get('article').element).toBe(body)
    expect(adapter.dispose).not.toHaveBeenCalled()
    expect(adapter.navigate).not.toHaveBeenCalled()
  })

  it('ignores a failed outline from another document and a failed search from an older query', async () => {
    const pending = deferred<[]>()
    const oldSearch = deferred<[]>()
    const first = renderer({ capabilities: { outline: true }, outline: () => pending.promise })
    const second = renderer({
      capabilities: { outline: true, search: true },
      search: async query => query === 'old' ? oldSearch.promise : [],
    })
    const wrapper = shell({ document: source(), registry: registry(first.component, { pdf: async () => second.component }) })
    await flushPromises()
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await flushPromises()
    pending.reject(new Error('obsolete outline'))
    await wrapper.get('[data-action="outline"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-outline-item]').text()).toBe('Heading')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await wrapper.get('[data-action="search"]').trigger('click')
    for (const query of ['old', 'new']) {
      await wrapper.get('input[type="search"]').setValue(query)
      await wrapper.get('form').trigger('submit')
    }
    oldSearch.reject(new Error('obsolete search'))
    await flushPromises()
    expect(wrapper.get('.reader-navigation [role="status"]').text()).toBe('0 个结果')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('ignores stale searches on a new query and route', async () => {
    const results = deferred<Awaited<ReturnType<DocumentRendererExpose['search']>>>()
    const adapter = renderer({ capabilities: { search: true }, search: query => query === 'old' ? results.promise : Promise.resolve([]) })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    await wrapper.get('[data-action="search"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('old')
    await wrapper.get('form').trigger('submit')
    await wrapper.get('input[type="search"]').setValue('new')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    results.resolve([{ id: 'stale', text: 'stale result', location: { position: { mode: 'page', page: 1 } } }])
    await flushPromises()
    expect(wrapper.text()).not.toContain('stale result')
    await wrapper.setProps({ document: source('next') })
    await flushPromises()
    expect(wrapper.find('input[type="search"]').exists()).toBe(false)
  })

  it('provides capability display actions and mobile pane focus without retaining stale extensions', async () => {
    const adapter = renderer({ capabilities: { zoom: true, typography: true, paginated: true, qa: true }, position: { mode: 'page', page: 2 } })
    const plain = renderer()
    const wrapper = shell({ document: source('pdf-a', 'pdf'), registry: registry(adapter.component, { markdown: async () => plain.component }) }, { qa: '<button>Ask</button>' })
    await flushPromises()
    await wrapper.get('[data-action="zoom-in"]').trigger('click')
    expect(adapter.zoom).toHaveBeenCalledWith(1.2)
    await wrapper.get('[data-action="next-page"]').trigger('click')
    expect(adapter.navigate).toHaveBeenCalledWith({ position: { mode: 'page', page: 3 } })
    await wrapper.get('[data-action="typography"]').trigger('click')
    await wrapper.get('input[aria-label="正文字号"]').setValue(20)
    expect(adapter.typography).toHaveBeenCalledWith({ fontSize: 20, lineHeight: 1.7, contentWidth: 76 })
    await wrapper.get('input[aria-label="正文宽度"]').setValue(64)
    await wrapper.get('input[aria-label="正文宽度"]').trigger('input')
    expect(adapter.typography).toHaveBeenLastCalledWith({ fontSize: 20, lineHeight: 1.7, contentWidth: 64 })
    await wrapper.get('[data-action="show-extensions"]').trigger('click')
    expect(wrapper.get('[data-reader-extensions]').classes()).toContain('mobile-active')
    expect(document.activeElement).toBe(wrapper.get('[data-reader-extensions]').element)
    await wrapper.setProps({ document: source('md-b', 'markdown') })
    await flushPromises()
    expect(wrapper.find('[data-reader-extensions]').exists()).toBe(false)
    expect(wrapper.get('[data-reader-content]').classes()).toContain('mobile-active')
  })

  it.each<[DocumentErrorCode, string]>([
    ['DOCUMENT_NOT_FOUND', 'back'], ['SOURCE_FILE_MISSING', 'repair'],
    ['UNSUPPORTED_FORMAT', 'back'], ['INVALID_SIGNATURE', 'reimport'],
    ['CORRUPT_DOCUMENT', 'reimport'], ['ACCESS_DENIED', 'open-external'],
    ['PDF_PASSWORD_PROTECTED', 'open-external'],
    ['SIZE_LIMIT_EXCEEDED', 'reimport'], ['RENDERER_FAILED', 'retry'],
  ])('maps %s to safe recovery %s without exposing error payloads', async (code, action) => {
    const adapter = renderer({ load: async () => { throw { code, message: '/Users/private fragment api_key=secret', stack: 'internal', recoverable: true } } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('error')
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)
    expect(wrapper.text()).not.toMatch(/private|fragment|secret|internal/)
    expect(wrapper.get(`[data-action="${action}"]`).element.tagName).toBe('BUTTON')
    if (action !== 'retry') {
      await wrapper.get(`[data-action="${action}"]`).trigger('click')
      expect(wrapper.emitted('recovery')?.[0]).toEqual([{ action, documentId: 'doc-a', generation: expect.any(Number) }])
    }
  })

  it('keeps readable text for a missing resource warning', async () => {
    const adapter = renderer()
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    adapter.emitError({ code: 'RESOURCE_MISSING', message: '/private/image.png' })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.text()).toContain('content:doc-a')
    expect(wrapper.get('[role="status"]').text()).not.toContain('/private')
  })

  it('contains render exceptions in the host without exposing their details', async () => {
    const adapter = renderer({ renderError: true })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('error')
    expect(wrapper.text()).not.toContain('secret')
    expect(wrapper.find('[data-action="retry"]').exists()).toBe(true)
    expect(adapter.dispose).toHaveBeenCalledOnce()
  })

  it('finishes initialization when load reports a nonfatal missing resource', async () => {
    const adapter = renderer({ load: async () => { throw { code: 'RESOURCE_MISSING', message: '/private/image.png' } } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.text()).not.toContain('/private')
    expect(adapter.dispose).not.toHaveBeenCalled()
  })

  it('does not restore old outlines or readiness after route churn during position restoration', async () => {
    const restoring = deferred()
    localStorage.setItem(`document-position:doc-a:${'a'.repeat(64)}`, JSON.stringify({ mode: 'flow', scrollRatio: 0.3 }))
    const adapter = renderer({ restore: () => restoring.promise, capabilities: { outline: true } })
    const next = renderer()
    const wrapper = shell({ document: source(), registry: registry(adapter.component, { pdf: async () => next.component }) })
    await flushPromises()
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await flushPromises()
    restoring.resolve()
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.text()).toContain('content:pdf-b')
    expect(wrapper.find('[data-action="outline"]').exists()).toBe(false)
    expect(adapter.dispose).toHaveBeenCalledOnce()
  })

  it('ignores late rejected load and search promises after switching documents', async () => {
    const loading = deferred()
    const first = renderer({ load: () => loading.promise })
    const searching = deferred<Awaited<ReturnType<DocumentRendererExpose['search']>>>()
    const next = renderer({ capabilities: { search: true }, search: () => searching.promise })
    const wrapper = shell({ document: source(), registry: registry(first.component, { pdf: async () => next.component }) })
    await flushPromises()
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await flushPromises()
    loading.reject(new Error('private old error'))
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    await wrapper.get('[data-action="search"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('old')
    await wrapper.get('form').trigger('submit')
    await wrapper.setProps({ document: source('pdf-c', 'pdf') })
    await flushPromises()
    searching.reject(new Error('private old search'))
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.text()).toContain('content:pdf-c')
    expect(wrapper.text()).not.toContain('private')
  })

  it('releases adapter DOM observers/listeners and host pagehide listeners on unmount', async () => {
    const events: string[] = []
    const target = document.createElement('div')
    const listener = () => events.push('event')
    const observer = new MutationObserver(() => events.push('mutation'))
    const adapter = renderer({
      load: async () => {
        window.addEventListener('reader-test-event', listener)
        observer.observe(target, { attributes: true })
      },
      dispose: async () => {
        window.removeEventListener('reader-test-event', listener)
        observer.disconnect()
      },
    })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    window.dispatchEvent(new Event('reader-test-event'))
    target.setAttribute('data-test', 'before')
    await flushPromises()
    expect(events).toEqual(['event', 'mutation'])
    wrapper.unmount()
    await flushPromises()
    localStorage.clear()
    window.dispatchEvent(new Event('reader-test-event'))
    window.dispatchEvent(new Event('pagehide'))
    target.setAttribute('data-test', 'after')
    await flushPromises()
    expect(events).toEqual(['event', 'mutation'])
    expect(localStorage.length).toBe(0)
  })

  it.each(['restore', 'outline'] as const)('keeps readable text and reaches ready after RESOURCE_MISSING from %s', async stage => {
    localStorage.setItem(`document-position:doc-a:${'a'.repeat(64)}`, JSON.stringify({ mode: 'flow', scrollRatio: 0.3 }))
    const missingResource = async () => { throw { code: 'RESOURCE_MISSING', message: '/private/image.png' } }
    const adapter = renderer({ capabilities: { outline: true }, [stage]: missingResource })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.text()).toContain('content:doc-a')
    expect(wrapper.get('[role="status"]').text()).not.toContain('/private')
    expect(adapter.dispose).not.toHaveBeenCalled()
  })

  it('does not navigate a replacement generation while revealing the content pane', async () => {
    const adapter = renderer({ capabilities: { qa: true } })
    const wrapper = shell({ document: source('old'), registry: registry(adapter.component) }, { qa: '<button>Ask</button>' })
    await flushPromises()
    await wrapper.get('[data-action="show-extensions"]').trigger('click')
    const pending = wrapper.vm.navigate({ position: { mode: 'flow', scrollRatio: 0.8 } })
    await wrapper.setProps({ document: source('new') })
    await pending
    await flushPromises()
    expect(adapter.navigate).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('content:new')
  })

  it('keeps the initializing content laid out when an extension is requested before ready', async () => {
    const loading = deferred()
    const adapter = renderer({ load: () => loading.promise, capabilities: { qa: true } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) }, { qa: '<button>Ask</button>' })
    await flushPromises()
    await wrapper.get('[data-action="show-extensions"]').trigger('click')
    expect(wrapper.get('[data-reader-content]').classes()).toContain('mobile-active')
    expect(wrapper.get('.reader-mode-switch').attributes('inert')).toBeDefined()
    loading.resolve()
    await flushPromises()
    await wrapper.get('[data-action="show-extensions"]').trigger('click')
    expect(wrapper.get('[data-reader-extensions]').classes()).toContain('mobile-active')
  })

  it.each(['search', 'outline', 'typography'] as const)('returns from the mobile extension to content when opening %s', async action => {
    const adapter = renderer({ capabilities: { qa: true, search: true, outline: true, typography: true } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) }, { qa: '<button>Ask</button>' })
    await flushPromises()
    await wrapper.get('[data-action="show-extensions"]').trigger('click')
    expect(wrapper.get('[data-reader-extensions]').classes()).toContain('mobile-active')
    await wrapper.get(`[data-action="${action}"]`).trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-reader-content]').classes()).toContain('mobile-active')
    expect(wrapper.get('[data-reader-extensions]').classes()).not.toContain('mobile-active')
    const target = action === 'search' ? 'input[type="search"]' : action === 'outline' ? '[data-outline-item]' : 'input[aria-label="正文字号"]'
    expect(document.activeElement).toBe(wrapper.get(target).element)
  })

  it('updates capability controls after ready and closes revoked search while rejecting late results', async () => {
    const pendingSearch = deferred<Awaited<ReturnType<DocumentRendererExpose['search']>>>()
    const adapter = renderer({ capabilities: { search: true }, search: () => pendingSearch.promise })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    await wrapper.get('[data-action="search"]').trigger('click')
    await wrapper.get('input[type="search"]').setValue('pending')
    await wrapper.get('form').trigger('submit')
    adapter.capabilities.search = false
    adapter.capabilities.outline = true
    adapter.capabilities.zoom = true
    await flushPromises()
    expect(wrapper.find('[data-action="search"]').exists()).toBe(false)
    expect(wrapper.find('form').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('[data-reader-content]').element)
    expect(wrapper.find('[data-action="zoom-in"]').exists()).toBe(true)
    await wrapper.get('[data-action="zoom-in"]').trigger('click')
    expect(adapter.zoom).toHaveBeenCalledWith(1.1)
    await wrapper.get('[data-action="outline"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-outline-item]').text()).toBe('Heading')
    adapter.capabilities.search = true
    await flushPromises()
    pendingSearch.resolve([{ id: 'stale', text: 'revoked search result', location: { position: { mode: 'page', page: 1 } } }])
    await wrapper.get('[data-action="search"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('revoked search result')
  })

  it('revokes focused display controls and extensions using the current reactive capabilities', async () => {
    const adapter = renderer({ capabilities: { typography: true, qa: true } })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) }, { qa: '<button>Ask</button>', notes: '<button>Notes</button>' })
    await flushPromises()
    await wrapper.get('[data-action="typography"]').trigger('click')
    adapter.capabilities.typography = false
    await flushPromises()
    expect(wrapper.find('input[aria-label="正文字号"]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('[data-reader-content]').element)
    await wrapper.get('[data-action="show-extensions"]').trigger('click')
    const ask = wrapper.get('[data-slot="qa"] button').element as HTMLElement
    ask.focus()
    adapter.capabilities.notes = true
    adapter.capabilities.qa = false
    await flushPromises()
    expect(wrapper.find('[data-slot="qa"]').exists()).toBe(false)
    expect(wrapper.find('[data-slot="notes"]').exists()).toBe(true)
    expect(document.activeElement).toBe(wrapper.get('[data-reader-extensions]').element)
    adapter.capabilities.notes = false
    await flushPromises()
    expect(wrapper.find('[data-reader-extensions]').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('[data-reader-content]').element)
  })

  it.each(['pdf-b', 'doc-a'])('ignores retained extension navigation after switching to %s with new source bytes', async nextId => {
    const first = renderer({ capabilities: { qa: true } })
    const second = renderer({ capabilities: { qa: true } })
    const callbacks = new Map<string, (location: { position: { mode: 'page'; page: number } }) => Promise<void>>()
    const wrapper = shell({ document: source(), registry: registry(first.component, { pdf: async () => second.component }) }, {
      qa: (scope: { document: DocumentDescriptor; navigate: (location: { position: { mode: 'page'; page: number } }) => Promise<void> }) => {
        callbacks.set(scope.document.id, scope.navigate)
        return h('p', scope.document.title)
      },
    })
    await flushPromises()
    const oldNavigate = callbacks.get('doc-a')!
    await wrapper.setProps({ document: source(nextId, 'pdf', 'b') })
    await flushPromises()
    await oldNavigate({ position: { mode: 'page', page: 8 } })
    expect(second.navigate).not.toHaveBeenCalled()
    expect(first.navigate).not.toHaveBeenCalled()
    await callbacks.get(nextId)!({ position: { mode: 'page', page: 2 } })
    expect(second.navigate).toHaveBeenCalledWith({ position: { mode: 'page', page: 2 } })
  })

  it('retries with a new generation, restores focus and supports ready -> reloading -> ready', async () => {
    let attempt = 0
    const gate = deferred()
    const adapter = renderer({
      load: async () => {
        attempt++
        if (attempt === 1) throw new Error('fail')
        if (attempt === 3) await gate.promise
      },
    })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    const generation = Number(wrapper.attributes('data-generation'))
    await wrapper.get('[data-action="retry"]').trigger('click')
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(Number(wrapper.attributes('data-generation'))).toBeGreaterThan(generation)
    expect(document.activeElement).toBe(wrapper.get('[data-reader-content]').element)
    await (wrapper.vm as unknown as { reload: () => Promise<void> }).reload()
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('reloading')
    gate.resolve()
    await flushPromises()
    expect(wrapper.attributes('data-state')).toBe('ready')
    await wrapper.setProps({ document: null })
    expect(wrapper.attributes('data-state')).toBe('idle')
  })

  it('disposes on unmount and ignores pending work and pagehide after teardown', async () => {
    const pending = deferred()
    const adapter = renderer({ load: () => pending.promise })
    const wrapper = shell({ document: source(), registry: registry(adapter.component) })
    await flushPromises()
    wrapper.unmount()
    pending.resolve()
    window.dispatchEvent(new Event('pagehide'))
    await flushPromises()
    expect(adapter.dispose).toHaveBeenCalledOnce()
    expect(localStorage.length).toBe(0)
    expect(adapter.restore).not.toHaveBeenCalled()
  })
})

describe('reader reducer integration guards', () => {
  it('accepts loading success/reload/failure/reset but rejects impossible actions and stale failures', () => {
    const loading = { phase: 'loading' as const, generation: 3 }
    const ready = reduceDocumentReaderState(loading, { type: 'READY', generation: 3 })
    expect(ready.phase).toBe('ready')
    expect(reduceDocumentReaderState(ready, { type: 'READY', generation: 3 })).toBe(ready)
    const error = { code: 'RENDERER_FAILED' as const, message: 'safe', recoverable: true }
    expect(reduceDocumentReaderState(ready, { type: 'FAILED', generation: 3, error })).toBe(ready)
    const reloading = reduceDocumentReaderState(ready, { type: 'RELOADING', generation: 3 })
    expect(reloading.phase).toBe('reloading')
    expect(reduceDocumentReaderState(reloading, { type: 'FAILED', generation: 2, error })).toBe(reloading)
    const failed = reduceDocumentReaderState(reloading, { type: 'FAILED', generation: 3, error })
    expect(failed.phase).toBe('error')
    expect(reduceDocumentReaderState(failed, { type: 'READY', generation: 3 })).toBe(failed)
    const idle = reduceDocumentReaderState(failed, { type: 'RESET', generation: 3 })
    expect(idle.phase).toBe('idle')
    expect(reduceDocumentReaderState(idle, { type: 'RELOADING', generation: 3 })).toBe(idle)
  })
})

describe('real DOCX adapter in the shell', () => {
  const bytes = docx()
  const word = async (id: string): Promise<DocumentDescriptor> => ({
    id, type: 'docx', title: `Word ${id}`, sourceName: `${id}.docx`, sourceSize: bytes.length,
    sourceHash: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join(''),
    sourceUrl: `papermind-document://${id}/source`,
  })
  const shadowText = (wrapper: VueWrapper) => wrapper.find('.docx-document-host').exists()
    ? (wrapper.get('.docx-document-host').element as HTMLElement).shadowRoot?.textContent ?? '' : ''
  beforeEach(() => {
    docxPreview.renderAsync.mockReset()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes))))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('disposes a DOCX adapter whose rendering resolves after the route changes and suppresses its late DOM', async () => {
    const pending = deferred()
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    docxPreview.renderAsync.mockImplementation(async (_bytes: unknown, container: HTMLElement) => {
      await pending.promise
      container.innerHTML = '<section class="docx"><p>DOCX A late</p><img src="blob:papermind/late"></section>'
    })
    const next = renderer()
    const registered = createDocumentRendererRegistry([
      { type: 'docx', load: async () => DocxDocumentRenderer },
      { type: 'pdf', load: async () => next.component },
    ])
    const wrapper = shell({ document: await word('docx-a'), registry: registered })
    await vi.waitFor(() => expect(docxPreview.renderAsync).toHaveBeenCalledOnce())
    expect(wrapper.attributes('data-state')).toBe('loading')
    await wrapper.setProps({ document: source('pdf-b', 'pdf') })
    await vi.waitFor(() => expect(wrapper.text()).toContain('content:pdf-b'))
    pending.resolve()
    await flushPromises()
    await flushPromises()
    expect(wrapper.find('.docx-document-host').exists()).toBe(false)
    expect(document.body.textContent).not.toContain('DOCX A late')
    expect(wrapper.attributes('data-state')).toBe('ready')
    expect(wrapper.text()).toContain('content:pdf-b')
    expect(revoke).toHaveBeenCalledWith('blob:papermind/late')
    revoke.mockRestore()
  })

  it('shows only the flow-reading controls a DOCX declares and reaches ready with its outline', async () => {
    docxPreview.renderAsync.mockImplementation(async (_bytes: unknown, container: HTMLElement) => {
      container.innerHTML = '<section class="docx"><h1>Word heading</h1><p>Word body</p></section>'
    })
    const registered = createDocumentRendererRegistry([{ type: 'docx', load: async () => DocxDocumentRenderer }])
    const wrapper = shell({ document: await word('docx-a'), registry: registered }, { qa: () => h('div', { 'data-slot': 'qa' }) })
    await vi.waitFor(() => expect(wrapper.attributes('data-state')).toBe('ready'))
    expect(shadowText(wrapper)).toContain('Word body')
    expect(wrapper.find('[data-action="search"]').exists()).toBe(true)
    expect(wrapper.find('[data-action="typography"]').exists()).toBe(true)
    expect(wrapper.find('[data-action="zoom-in"]').exists()).toBe(false)
    expect(wrapper.find('[data-slot="qa"]').exists()).toBe(false)
    await wrapper.get('[data-action="outline"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Word heading')
  })

  it('turns a DOCX rendering failure into a contained renderer error without leaking details', async () => {
    docxPreview.renderAsync.mockRejectedValue(new Error('/Users/private/secret.docx parser stack'))
    const registered = createDocumentRendererRegistry([{ type: 'docx', load: async () => DocxDocumentRenderer }])
    const wrapper = shell({ document: await word('docx-a'), registry: registered })
    await vi.waitFor(() => expect(wrapper.attributes('data-state')).toBe('error'))
    expect(wrapper.text()).toContain('文档未能显示')
    expect(wrapper.text()).not.toMatch(/private|secret|stack/)
    expect(wrapper.find('[data-action="retry"]').exists()).toBe(true)
  })
})
