import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { usePaperStore, type Paper } from '../stores/paper'
import { useDocumentStore } from '../stores/document'
import type { LocalDocument } from '../types/document'
import { useChatStore } from '../stores/chat'
import DocumentReaderView from '../views/DocumentReaderView.vue'
import LibraryView from '../views/LibraryView.vue'
import { ElMessageBox } from 'element-plus'

vi.mock('../utils/pdfUtils', () => ({ parsePdfMeta: vi.fn(async () => ({
  title: 'Imported title', authors: ['New author'], abstract: '', year: 0,
  fileData: 'JVBERi0xLjcKb3JpZ2luYWw=', fileHash: 'a'.repeat(64),
})) }))
vi.mock('element-plus', () => ({ ElMessageBox: { confirm: vi.fn().mockResolvedValue(undefined) }, ElMessage: { success: vi.fn() } }))

const savedPaper: Paper = { id: 'a', knowledgeBaseId: 'default', title: 'Edited title', authors: [], abstract: '', year: 2026,
  tags: ['keep'], status: 'done', fileName: 'original.pdf', fileHash: 'a'.repeat(64), addedAt: 1 }
const savedDocument: LocalDocument = { id: 'a', knowledgeBaseId: 'default', type: 'pdf', title: savedPaper.title, creators: savedPaper.authors, description: '', year: 2026, tags: ['keep'], status: 'done', sourceName: 'original.pdf', sourceHash: 'a'.repeat(64), sourceSize: 20, addedAt: 1, updatedAt: 1 }
const stubs = Object.fromEntries(['ElButton', 'ElIcon', 'ElSelect', 'ElOption', 'ElEmpty', 'ElInput', 'ElDialog', 'ElForm', 'ElFormItem', 'ElDropdown', 'ElDropdownMenu', 'ElDropdownItem', 'ElProgress', 'ElTag'].map(name => [name, true]))
let repaired = false
let wrapper: VueWrapper | undefined
beforeEach(() => {
  vi.clearAllMocks()
  repaired = false
  vi.mocked(window.db.paper.contentUrl).mockResolvedValue(null)
  vi.mocked(window.db.paper.restoreFile).mockResolvedValue(undefined)
  vi.mocked(window.db.document.sourceUrl).mockImplementation(async () => repaired ? 'papermind-document://a/source' : null)
  vi.mocked(window.db.document.get).mockImplementation(async id => ({ ...savedDocument, id }))
  vi.mocked(window.db.document.selectAndImport).mockImplementation(async () => { repaired = true; return [{ success: true, document: savedDocument }] })
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined })

async function mountView(component: typeof DocumentReaderView | typeof LibraryView) {
  const pinia = createPinia()
  const papers = usePaperStore(pinia)
  papers.loaded = true
  papers.papers = [{ ...savedPaper }, { ...savedPaper, id: 'b' }]
  {
    const documents = useDocumentStore(pinia)
    documents.loaded = true
    documents.knowledgeBases = [{ id: 'default', name: '默认知识库', description: '', color: '', createdAt: 0 }]
    documents.acceptDocument(savedDocument)
    if (component === DocumentReaderView) documents.acceptDocument({ ...savedDocument, id: 'b' })
  }
  const chats = useChatStore(pinia)
  chats.loaded = true
  vi.spyOn(chats, 'newConversation').mockImplementation(async (_title, paperIds) => ({ id: 'chat-' + paperIds[0], title: 'Saved chat', paperIds, messages: [], createdAt: 1 }))
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/library/:documentId', component: DocumentReaderView }, { path: '/library', component: LibraryView },
  ] })
  await router.push(component === DocumentReaderView ? '/library/a' : '/library')
  wrapper = shallowMount(component, { global: { plugins: [pinia, router], stubs } })
  await flushPromises()
  return { papers, router }
}

describe('missing PDF repair entry points', () => {
  it('repairs same-hash reimport when the stored PDF is missing and preserves the existing entry', async () => {
    const { papers, router } = await mountView(LibraryView)
    await (wrapper!.vm as any).triggerUpload(); await flushPromises()
    expect(window.db.document.selectAndImport).toHaveBeenCalledWith('default')
    expect(window.db.paper.restoreFile).not.toHaveBeenCalled()
    expect(window.db.paper.create).not.toHaveBeenCalled()
    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    expect(papers.getPaper('a')).toEqual(savedPaper)
    expect(router.currentRoute.value.path).toBe('/library/a')
  })

  it('keeps the regular duplicate open-or-skip choice when the PDF is available', async () => {
    await mountView(LibraryView)
    vi.mocked(window.db.document.sourceUrl).mockResolvedValue('papermind-document://a/source')
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    await (wrapper!.vm as any).triggerUpload(); await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(window.db.paper.restoreFile).not.toHaveBeenCalled()
    expect(window.db.paper.create).not.toHaveBeenCalled()
    expect(wrapper!.text()).toContain('已跳过')
  })

  it('reports failed reimport repair without opening a broken entry or adding another paper', async () => {
    const { router } = await mountView(LibraryView)
    vi.mocked(window.db.document.selectAndImport).mockResolvedValueOnce([{ success: false, sourceName: 'original.pdf', error: { code: 'ACCESS_DENIED', message: '文件写入失败，请重新导入', recoverable: true } }])
    await (wrapper!.vm as any).triggerUpload(); await flushPromises()
    expect(wrapper!.text()).toContain('文件写入失败')
    expect(router.currentRoute.value.path).toBe('/library')
    expect(window.db.paper.create).not.toHaveBeenCalled()
  })
})
