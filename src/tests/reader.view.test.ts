import { createHash } from 'node:crypto'
import { docx } from './fixtures/docxPackage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, reactive } from 'vue'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import DocumentReaderView from '../views/DocumentReaderView.vue'
import DocumentReaderShell from '../components/document/DocumentReaderShell.vue'
import ChatPanel from '../components/ChatPanel.vue'
import PaperAbstractPanel from '../components/PaperAbstractPanel.vue'
import NotesPanel from '../components/NotesPanel.vue'
import PdfViewer from '../components/PdfViewer.vue'
import { useDocumentStore } from '../stores/document'
import { useChatStore, type Conversation } from '../stores/chat'
import type { Highlight, LocalDocument } from '../types/document'
import { evidenceHref } from '../utils/sourceRef'
import ChatView from '../views/ChatView.vue'
import ChatSources from '../components/ChatSources.vue'

const pdf = {
  loadDocument: vi.fn(async () => {}), dispose: vi.fn(async () => {}), scrollToPage: vi.fn(async () => {}), scrollToEvidence: vi.fn(async () => {}),
  scrollToHighlight: vi.fn(async () => {}),
  getOutline: vi.fn(async () => []), search: vi.fn(async () => []), getPosition: () => ({ mode: 'page' as const, page: 1 }), getSelection: () => null,
  restorePosition: vi.fn(async () => {}), setZoom: vi.fn(async () => {}), fitToWidth: vi.fn(async () => {}), getPageCount: () => 8,
  pageState: reactive({ page: 1, total: 8, scale: 1 }),
}
const PdfStub = defineComponent({ name: 'PdfViewer', props: ['src', 'documentId', 'managed'], emits: ['select-text', 'position-change'], setup: () => pdf, template: '<div class="pdf-viewport" />' })
const addContext = vi.fn()
const ChatStub = defineComponent({ name: 'ChatPanel', props: ['conversation'], emits: ['open-source', 'create'], setup: () => ({ addContext }), template: '<div class="chat-panel" />' })
const documents: LocalDocument[] = ['a', 'b'].map(id => ({
  id, type: 'pdf', title: 'Paper ' + id, creators: ['Author'], description: '', year: 2026, tags: [], status: 'reading', sourceName: id + '.pdf',
  sourceHash: id.repeat(64), sourceSize: 100, addedAt: 0, updatedAt: 0, knowledgeBaseId: 'default',
}))
const mark: Highlight = {
  id: 'highlight-4', documentId: 'a', pageNum: 4, text: 'A selected line', color: '#ffe66a',
  note: 'saved note', startOffset: 31, endOffset: 46, createdAt: 1,
}
let wrapper: VueWrapper | undefined
beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  pdf.loadDocument.mockImplementation(async () => {})
  vi.mocked(window.db.document.list).mockResolvedValue(documents.map(row => ({ ...row })))
  vi.mocked(window.db.document.sourceUrl).mockImplementation(async id => `papermind-document://${id}/source`)
  vi.mocked(window.db.document.get).mockImplementation(async id => documents.find(row => row.id === id) ?? null)
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function open(path = '/library/a', configure?: (chats: ReturnType<typeof useChatStore>, store: ReturnType<typeof useDocumentStore>) => void) {
  const pinia = createPinia()
  const chats = useChatStore(pinia), store = useDocumentStore(pinia)
  chats.loaded = true
  chats.conversations = [{ id: 'existing', title: 'Existing', documentIds: ['a'], messages: [], createdAt: 0 }]
  configure?.(chats, store)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/library/:documentId', component: DocumentReaderView }, { path: '/library', component: { template: '<div />' } }] })
  await router.push(path)
  wrapper = mount(DocumentReaderView, { attachTo: document.body, global: {
    plugins: [pinia, router],
    stubs: {
      PdfViewer: PdfStub, ChatPanel: ChatStub, PaperAbstractPanel: true,
      ElButton: { template: '<button><slot /></button>' }, ElIcon: true, ElSelect: true, ElOption: true,
      ElScrollbar: { template: '<div><slot /></div>' },
      ElInput: {
        props: ['modelValue'],
        emits: ['update:modelValue'],
        template: '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
      },
    },
  } })
  await flushPromises()
  return { chats, store, router, pinia }
}
describe('unified PDF reader route', () => {
  it('explains password protection and offers external opening or returning to the library', async () => {
    pdf.loadDocument.mockRejectedValueOnce({ code: 'PDF_PASSWORD_PROTECTED', message: '/private/source.pdf' })
    const { router } = await open()
    await vi.waitFor(() => expect(wrapper!.text()).toContain('受密码保护'))
    expect(wrapper!.text()).toContain('不支持直接打开加密 PDF')
    expect(wrapper!.text()).toContain('先解密')
    expect(wrapper!.text()).not.toMatch(/文档已损坏|重新导入为新文档|private/)
    expect(wrapper!.findAll('.recovery-actions button').map(button => button.text())).toEqual(['外部打开', '返回文献库'])
    const error = vi.spyOn(ElMessage, 'error').mockReturnValue({ close: vi.fn() })
    vi.mocked(window.db.document.openSource).mockRejectedValueOnce(new Error('/private/application'))
    await wrapper!.get('[data-action="open-external"]').trigger('click')
    await flushPromises()
    expect(window.db.document.openSource).toHaveBeenCalledExactlyOnceWith('a')
    expect(error).toHaveBeenCalledWith(expect.stringContaining('外部打开失败'))
    expect(wrapper!.text()).toContain('受密码保护')
    await wrapper!.get('.recovery-actions [data-action="back"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/library')
  })

  it('forwards a clicked ChatView sentence link to the reader query', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    const quote = 'The laser performance improved by 12.5%.'
    const conversation: Conversation = {
      id: 'existing', title: 'Laser discussion', documentIds: ['a'], createdAt: 0,
      messages: [{ id: 'm1', role: 'assistant', content: `Improved [p3](${evidenceHref('a', 2, undefined, quote)})`, timestamp: 1 }],
    }
    const pinia = createPinia()
    const chats = useChatStore(pinia)
    chats.loaded = true
    chats.conversations = [conversation]
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/chat', component: ChatView },
      { path: '/library/:documentId', component: DocumentReaderView },
    ] })
    await router.push('/chat')
    wrapper = mount(ChatView, { global: {
      plugins: [pinia, router],
      stubs: { ChatSources: true, ParamPanel: true, ElDialog: true, ElDrawer: true, ElInput: true, ElButton: true, ElIcon: true, ChatProfileSelect: true },
    } })
    wrapper.findComponent(ChatSources).vm.$emit('select-conversation', conversation)
    await flushPromises()
    await wrapper.get('a.paper-source').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value).toMatchObject({ path: '/library/a', query: { page: '3', quote } })
  })

  it('handles a same-PDF sentence reference without a route change', async () => {
    const { router } = await open()
    await vi.waitFor(() => expect(wrapper!.findComponent(ChatPanel).exists()).toBe(true))
    wrapper!.findComponent(ChatPanel).vm.$emit('open-source', {
      label: 'p3', documentId: 'a', startPage: 2, quote: 'The laser performance improved.',
    })
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/library/a')
    expect(pdf.scrollToEvidence).toHaveBeenLastCalledWith(expect.objectContaining({
      documentId: 'a', startPage: 2, quote: 'The laser performance improved.',
    }))
  })

  it('loads canonical documents using protocol descriptors and updates unread status', async () => {
    const row = { ...documents[0], status: 'unread' as const }
    vi.mocked(window.db.document.list).mockResolvedValue([row])
    vi.mocked(window.db.document.update).mockImplementation(async (_id, patch) => ({ ...row, ...patch }))
    const { store, pinia } = await open()
    expect(wrapper!.findComponent(DocumentReaderShell).exists()).toBe(true)
    await vi.waitFor(() => expect(wrapper!.findComponent(PdfViewer).exists()).toBe(true))
    expect(wrapper!.findComponent(PdfViewer).props('src')).toBe('papermind-document://a/source')
    expect(store.getDocument('a')?.status).toBe('reading')
    expect(useDocumentStore(pinia).pdfDocuments.find(document => document.id === 'a')?.title).toBe('Paper a')
    expect(window.db.document.update).toHaveBeenCalledWith('a', { status: 'reading' })
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
  })
  it('uses current metadata after a delayed source URL and preserves a user status change', async () => {
    let saved = { ...documents[0], status: 'unread' as LocalDocument['status'] }
    vi.mocked(window.db.document.list).mockResolvedValue([saved])
    vi.mocked(window.db.document.update).mockImplementation(async (_id, patch) => {
      saved = { ...saved, ...patch }
      return saved
    })
    let finish!: (url: string) => void
    vi.mocked(window.db.document.sourceUrl).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { store } = await open()
    await store.updateDocument('a', { title: 'Current title', status: 'done' })
    finish('papermind-document://a/source')
    await flushPromises()
    expect.soft(wrapper!.findComponent(DocumentReaderShell).props('document')).toMatchObject({ id: 'a', title: 'Current title', sourceHash: 'a'.repeat(64) })
    expect.soft(store.getDocument('a')?.status).toBe('done')
    expect(window.db.document.update).toHaveBeenCalledExactlyOnceWith('a', { title: 'Current title', status: 'done' })
  })
  it('never publishes a pending source URL after the same document source hash is replaced', async () => {
    const pending: Array<(url: string) => void> = []
    vi.mocked(window.db.document.sourceUrl).mockImplementation(() => new Promise(resolve => { pending.push(resolve) }))
    const { store } = await open()
    store.acceptDocument({ ...documents[0], title: 'Replacement', sourceHash: 'c'.repeat(64), sourceSize: 200 })
    await flushPromises()
    expect(pending).toHaveLength(2)
    pending[0]('papermind-document://a/source?revision=old')
    await flushPromises()
    expect(wrapper!.findComponent(DocumentReaderShell).props('document')).toBeNull()
    expect(wrapper!.findComponent(PdfViewer).exists()).toBe(false)
    pending[1]('papermind-document://a/source?revision=current')
    await flushPromises()
    expect(wrapper!.findComponent(DocumentReaderShell).props('document')).toMatchObject({ title: 'Replacement', sourceHash: 'c'.repeat(64), sourceSize: 200, sourceUrl: 'papermind-document://a/source?revision=current' })
    expect(wrapper!.findComponent(PdfViewer).props('src')).toBe('papermind-document://a/source?revision=current')
  })
  it('waits for the conversation store before enabling PDF selection', async () => {
    const { chats } = await open('/library/a', chats => { chats.loaded = false })
    expect(wrapper!.findComponent(PdfViewer).exists()).toBe(false)
    chats.loaded = true
    await flushPromises()
    expect(wrapper!.findComponent(PdfViewer).exists()).toBe(true)
    wrapper!.findComponent(PdfViewer).vm.$emit('select-text', 'Selection after chat initialization')
    await flushPromises()
    expect(addContext).toHaveBeenCalledWith('Selection after chat initialization')
    expect(wrapper!.findComponent(ChatPanel).props('conversation')?.id).toBe('existing')
  })
  it('waits for PDF readiness before applying 1-based query pages and handles query-only navigation', async () => {
    let finish!: () => void
    pdf.loadDocument.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { router } = await open('/library/a?page=3')
    expect(pdf.scrollToPage).not.toHaveBeenCalled()
    finish(); await flushPromises()
    expect(pdf.scrollToPage).toHaveBeenLastCalledWith(3, 0)
    await router.push('/library/a?page=6'); await flushPromises()
    expect(pdf.scrollToPage).toHaveBeenLastCalledWith(6, 0)
  })
  it('restores quote and normalized evidence region and generates cross-PDF citation routes', async () => {
    const { router } = await open('/library/a?page=3&region=0.1,0.2,0.4,0.08&quote=Measured%20score')
    expect(pdf.scrollToEvidence).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'a', startPage: 2, region: { x: 0.1, y: 0.2, width: 0.4, height: 0.08 }, quote: 'Measured score' }))
    wrapper!.findComponent(ChatPanel).vm.$emit('open-source', { label: 'Source', documentId: 'b', startPage: 4, quote: 'Other score' })
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/library/b?page=5&quote=Other+score')
    expect(pdf.scrollToEvidence).toHaveBeenLastCalledWith(expect.objectContaining({ documentId: 'b', startPage: 4, quote: 'Other score' }))
  })
  it('forwards a note click through the shell and PDF adapter, then sends selected text to chat', async () => {
    vi.mocked(window.db.highlight.listByDocument).mockResolvedValueOnce([mark])
    await open()
    expect(wrapper!.findAll('[data-extension]').map(tab => tab.text())).toEqual(['论文问答', '论文摘要', '阅读笔记'])
    await wrapper!.get('[data-extension="summary"]').trigger('click')
    expect(wrapper!.findComponent(PaperAbstractPanel).props('documentId')).toBe('a')
    await wrapper!.get('[data-extension="notes"]').trigger('click')
    await flushPromises()
    await wrapper!.get('.note-jump').trigger('click')
    await flushPromises()
    expect(pdf.scrollToHighlight).toHaveBeenCalledExactlyOnceWith(4, mark.id)
    wrapper!.findComponent(PdfViewer).vm.$emit('select-text', 'Selected excerpt')
    await flushPromises()
    expect(addContext).toHaveBeenCalledWith('Selected excerpt')
    expect(wrapper!.get('[data-reader-extensions]').classes()).toContain('mobile-active')
    expect(wrapper!.get('[data-extension="qa"]').attributes('aria-pressed')).toBe('true')
  })
  it('retains a failed draft across the summary and QA tabs until a successful retry', async () => {
    vi.mocked(window.db.highlight.listByDocument).mockResolvedValueOnce([mark]).mockResolvedValueOnce([mark])
    vi.mocked(window.db.highlight.update).mockRejectedValueOnce(new Error('disk full'))
    await open()
    await wrapper!.get('[data-extension="notes"]').trigger('click')
    await flushPromises()
    await wrapper!.get('.note-item textarea').setValue('edited note')
    await wrapper!.get('[data-extension="summary"]').trigger('click')
    await flushPromises()
    expect(wrapper!.findComponent(NotesPanel).exists()).toBe(false)
    expect(window.db.highlight.update).toHaveBeenCalledExactlyOnceWith(mark.id, { note: 'edited note' })
    await wrapper!.get('[data-extension="qa"]').trigger('click')
    await wrapper!.get('[data-extension="notes"]').trigger('click')
    await flushPromises()
    expect((wrapper!.get('.note-item textarea').element as HTMLTextAreaElement).value).toBe('edited note')
    expect(wrapper!.get('.note-item [role="alert"]').text()).toContain('保存笔记失败')
    await wrapper!.get('.note-retry').trigger('click')
    await flushPromises()
    expect(window.db.highlight.update).toHaveBeenCalledTimes(2)
    expect(wrapper!.get('.note-item [role="status"]').text()).toContain('已保存')
  })
  it('restores requested conversations and rejects foreign query conversations', async () => {
    const { router } = await open('/library/a?conversation=recent', chats => {
      chats.conversations = [
        { id: 'old', title: 'Old', documentIds: ['a'], createdAt: 1, messages: [{ id: 'm1', role: 'user', content: 'Old', timestamp: 2 }] },
        { id: 'recent', title: 'Recent', documentIds: ['a'], createdAt: 0, messages: [{ id: 'm2', role: 'user', content: 'Recent', timestamp: 20 }] },
        { id: 'foreign', title: 'Foreign', documentIds: ['b'], createdAt: 99, messages: [] },
      ]
    })
    expect(wrapper!.findComponent(ChatPanel).props('conversation')?.id).toBe('recent')
    await router.push('/library/a?conversation=old'); await flushPromises()
    expect(wrapper!.findComponent(ChatPanel).props('conversation')?.id).toBe('old')
    await router.push('/library/a?conversation=foreign'); await flushPromises()
    expect(wrapper!.findComponent(ChatPanel).props('conversation')?.id).toBe('recent')
    expect(wrapper!.text()).toContain('会话')
  })
  it('keeps the latest document when a conversation creation or source URL resolves late', async () => {
    const pending: Array<() => void> = []
    const { router } = await open('/library/a', chats => {
      chats.conversations = []
      vi.spyOn(chats, 'newConversation').mockImplementation((title, documentIds) => new Promise(resolve => {
        const conversation: Conversation = { id: 'conv-' + documentIds[0], title, documentIds, messages: [], createdAt: 0 }
        pending.push(() => { chats.conversations.push(conversation); resolve(conversation) })
      }))
    })
    await router.push('/library/b'); await flushPromises()
    pending[1](); await flushPromises()
    pending[0](); await flushPromises()
    expect(wrapper!.findComponent(ChatPanel).props('conversation')?.documentIds).toEqual(['b'])
    expect(wrapper!.findComponent(PdfViewer).props('documentId')).toBe('b')
  })
  it('repairs a missing source using the native exact-hash operation without file bytes in the renderer', async () => {
    vi.mocked(window.db.document.sourceUrl).mockResolvedValueOnce(null)
    vi.mocked(window.db.document.repair).mockResolvedValue({ success: true, outcome: 'repaired', document: documents[0] })
    await open()
    expect(wrapper!.text()).toContain('找不到')
    await wrapper!.get('[data-action="repair"]').trigger('click'); await flushPromises()
    expect(window.db.document.repair).toHaveBeenCalledWith('a')
    expect(wrapper!.findComponent(PdfViewer).props('src')).toBe('papermind-document://a/source')
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
  })
  it('preserves current canonical metadata when repair returns an older descriptor', async () => {
    vi.mocked(window.db.document.sourceUrl).mockResolvedValueOnce(null)
    let finish!: (value: Awaited<ReturnType<typeof window.db.document.repair>>) => void
    vi.mocked(window.db.document.repair).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { store } = await open()
    await wrapper!.get('[data-action="repair"]').trigger('click')
    store.acceptDocument({ ...documents[0], title: 'Edited while choosing the file', tags: ['keep'], status: 'done' })
    finish({ success: true, outcome: 'repaired', document: documents[0] })
    await flushPromises()
    expect(store.getDocument('a')).toMatchObject({ title: 'Edited while choosing the file', tags: ['keep'], status: 'done' })
    expect(wrapper!.get('.reader-title').text()).toBe('Edited while choosing the file')
  })
  it('keeps a mismatch recoverable and ignores a repair completed after route replacement', async () => {
    vi.mocked(window.db.document.sourceUrl).mockResolvedValue(null)
    vi.mocked(window.db.document.repair).mockResolvedValueOnce({ success: false, sourceName: 'other.pdf', error: { code: 'INVALID_SIGNATURE', message: '文件与原文档不匹配', recoverable: true } })
    const { router } = await open()
    await wrapper!.get('[data-action="repair"]').trigger('click'); await flushPromises()
    expect(wrapper!.text()).toContain('不匹配')
    let finish!: (value: Awaited<ReturnType<typeof window.db.document.repair>>) => void
    vi.mocked(window.db.document.repair).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await wrapper!.get('[data-action="repair"]').trigger('click'); await flushPromises()
    await router.push('/library/b'); await flushPromises()
    vi.mocked(window.db.document.sourceUrl).mockResolvedValue('papermind-document://a/source')
    finish({ success: true, outcome: 'repaired', document: documents[0] })
    await flushPromises()
    expect(wrapper!.findComponent(PdfViewer).exists()).toBe(false)
    expect(wrapper!.get('.reader-title').text()).toBe('Paper b')
  })
  it.each(['docx', 'markdown'] as const)('never mounts PDF extension slots for %s', async type => {
    vi.mocked(window.db.document.list).mockResolvedValue([{ ...documents[0], type }])
    await open()
    expect(wrapper!.findComponent(ChatPanel).exists()).toBe(false)
    expect(wrapper!.findComponent(PaperAbstractPanel).exists()).toBe(false)
    expect(wrapper!.findComponent(NotesPanel).exists()).toBe(false)
    expect(wrapper!.find('[data-reader-extensions]').exists()).toBe(false)
    expect(pdf.loadDocument).not.toHaveBeenCalled()
  })
  it('ignores a late source descriptor and source callback after the route changes', async () => {
    let finish!: (url: string) => void
    vi.mocked(window.db.document.sourceUrl).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { router } = await open()
    await router.push('/library/b'); await flushPromises()
    finish('papermind-document://a/source'); await flushPromises()
    expect(wrapper!.findComponent(PdfViewer).props('src')).toBe('papermind-document://b/source')
    const handler = wrapper!.findComponent(ChatPanel).vm.$.vnode.props!.onOpenSource as (source: unknown) => void
    await router.push('/library/a'); await flushPromises()
    handler({ documentId: 'b', startPage: 1 })
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/library/a')
  })
  it('does not offer repair without a trusted hash', async () => {
    vi.mocked(window.db.document.sourceUrl).mockResolvedValue(null)
    vi.mocked(window.db.document.list).mockResolvedValue([{ ...documents[0], sourceHash: '' }])
    await open()
    expect(wrapper!.text()).toContain('没有可信的原文件哈希')
    expect(wrapper!.find('[data-action="repair"]').exists()).toBe(false)
  })
  it('keeps keyboard splitter controls and routes direct page entry and fit through the single shell toolbar', async () => {
    await open()
    const splitter = wrapper!.get('[role="separator"]')
    expect(splitter.attributes('aria-valuenow')).toBe('58')
    await splitter.trigger('keydown', { key: 'ArrowRight' })
    expect(splitter.attributes('aria-valuenow')).toBe('60')
    await splitter.trigger('keydown', { key: 'Home' })
    expect(splitter.attributes('aria-valuenow')).toBe('30')
    await splitter.trigger('keydown', { key: 'End' })
    expect(splitter.attributes('aria-valuenow')).toBe('75')
    await splitter.trigger('dblclick')
    expect(splitter.attributes('aria-valuenow')).toBe('58')
    const input = wrapper!.get('[aria-label="跳转到页码"]')
    const inputElement = input.element as HTMLInputElement
    inputElement.focus()
    await input.setValue('7'); await input.trigger('keydown', { key: 'Enter' }); await flushPromises()
    expect(pdf.scrollToPage).toHaveBeenLastCalledWith(7, 0)
    expect(document.activeElement).toBe(input.element)
    const calls = pdf.scrollToPage.mock.calls.length
    for (const value of ['', '0', '1.5', '999']) {
      await input.setValue(value)
      await input.trigger('keydown', { key: 'Enter' })
      expect(wrapper!.find('[role="alert"]').exists()).toBe(true)
    }
    expect(pdf.scrollToPage.mock.calls).toHaveLength(calls)
    await wrapper!.get('[aria-label="适合宽度"]').trigger('click'); await flushPromises()
    expect(pdf.fitToWidth).toHaveBeenCalled()
    expect(wrapper!.findAll('[aria-label="文档阅读工具"]')).toHaveLength(1)
  })
})


describe('Markdown route registration', () => {
  it('opens Markdown without PDF intelligence and retires it when navigating to PDF', async () => {
    const text = '# Local document\n\nReadable without a provider.'
    const row = { ...documents[0], id: 'md', type: 'markdown' as const, sourceName: 'note.md', sourceHash: createHash('sha256').update(text).digest('hex'), sourceSize: Buffer.byteLength(text) }
    vi.mocked(window.db.document.list).mockResolvedValue([row, documents[1]])
    vi.mocked(window.db.document.resources).mockResolvedValue([])
    vi.stubGlobal('fetch', vi.fn(async () => new Response(text)))
    const { router, chats } = await open('/library/md', chats => { chats.loaded = false })
    await vi.waitFor(() => expect(wrapper!.find('article h1').text()).toBe('Local document'))
    expect(wrapper!.find('[data-action="typography"]').exists()).toBe(true)
    expect(wrapper!.find('[data-reader-extensions]').exists()).toBe(false)
    expect(wrapper!.findComponent(PdfViewer).exists()).toBe(false)
    expect(window.db.docling.convert).not.toHaveBeenCalled()
    expect(window.db.documentSummary.parse).not.toHaveBeenCalled()
    chats.loaded = true
    await router.push('/library/b')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper!.findComponent(PdfViewer).exists()).toBe(true))
    expect(wrapper!.find('article').exists()).toBe(false)
    expect(wrapper!.find('[data-action="typography"]').exists()).toBe(false)
    expect(wrapper!.find('[data-reader-extensions]').exists()).toBe(true)
  })
})

describe('DOCX route registration', () => {
  it('opens a real DOCX package through the lazy adapter without PDF intelligence or remote parsing', async () => {
    const bytes = docx()
    const row = { ...documents[0], id: 'word', type: 'docx' as const, sourceName: 'report.docx', sourceHash: createHash('sha256').update(bytes).digest('hex'), sourceSize: bytes.length }
    vi.mocked(window.db.document.list).mockResolvedValue([row, documents[1]])
    const fetched = vi.fn(async () => new Response(new Uint8Array(bytes)))
    vi.stubGlobal('fetch', fetched)
    const { router, chats } = await open('/library/word', chats => { chats.loaded = false })
    const host = () => wrapper!.find('.docx-document-host')
    await vi.waitFor(() => expect((host().element as HTMLElement).shadowRoot?.textContent).toContain('Hello Word'))
    expect(fetched).toHaveBeenCalledExactlyOnceWith('papermind-document://word/source', expect.anything())
    expect(wrapper!.find('[data-action="typography"]').exists()).toBe(true)
    expect(wrapper!.find('[data-reader-extensions]').exists()).toBe(false)
    expect(wrapper!.findComponent(PdfViewer).exists()).toBe(false)
    expect(window.db.docling.convert).not.toHaveBeenCalled()
    expect(window.db.documentSummary.parse).not.toHaveBeenCalled()
    chats.loaded = true
    await router.push('/library/b')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper!.findComponent(PdfViewer).exists()).toBe(true))
    expect(host().exists()).toBe(false)
    expect(wrapper!.find('[data-reader-extensions]').exists()).toBe(true)
  })
})
