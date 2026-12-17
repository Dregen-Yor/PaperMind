import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import LibraryView from '../views/LibraryView.vue'
import { useDocumentStore } from '../stores/document'
import type { DocumentImportResult, LocalDocument } from '../types/document'
import { ElMessage, ElMessageBox } from 'element-plus'

const promptKb = vi.hoisted(() => vi.fn())
vi.mock('element-plus', () => ({
  ElMessageBox: { prompt: promptKb, confirm: vi.fn().mockResolvedValue('confirm') },
  ElMessage: { success: vi.fn(), error: vi.fn() },
}))
const stubs = Object.fromEntries([
  'ElButton', 'ElIcon', 'ElSelect', 'ElOption', 'ElInput', 'ElDialog', 'ElForm',
  'ElFormItem', 'ElDropdown', 'ElDropdownMenu', 'ElDropdownItem', 'ElProgress', 'ElTag',
].map(name => [name, true]))
const paper = (id: string, kb = 'default'): LocalDocument => ({
  id, title: id, creators: [], description: '', year: 2026, tags: [], status: 'unread',
  type: 'pdf', sourceName: `${id}.pdf`, sourceHash: id, sourceSize: 10, addedAt: 0, updatedAt: 0, knowledgeBaseId: kb,
})
let wrappers: VueWrapper[] = []
const nativeRows = new Map<string, LocalDocument>()
function imported(document: LocalDocument, outcome: 'created' | 'existing' = 'created'): DocumentImportResult {
  nativeRows.set(document.id, document)
  return { success: true, outcome, document }
}
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); nativeRows.clear()
  vi.mocked(window.db.document.get).mockImplementation(async id => nativeRows.get(id) ?? null)
  vi.mocked(window.db.document.remove).mockImplementation(async id => { nativeRows.delete(id) })
})
afterEach(() => { wrappers.forEach(w => w.unmount()); wrappers = []; vi.useRealTimers() })
async function mountLibrary(pinia = createPinia()) {
  const store = useDocumentStore(pinia)
  if (!store.loaded) {
    store.loaded = true
    store.knowledgeBases = ['default', 'other', 'third'].map(id => ({ id, name: id, description: '', color: '', createdAt: 0 }))
    store.documents = [paper('a'), paper('b'), paper('c', 'other')]
  }
  for (const document of store.documents) nativeRows.set(document.id, document)
  vi.mocked(window.db.document.update).mockImplementation(async (id, patch) => ({ ...store.getDocument(id)!, ...patch, updatedAt: 1 }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/library', component: LibraryView }, { path: '/elsewhere', component: { template: '<div />' } }] })
  await router.push('/library')
  const wrapper = shallowMount(LibraryView, { global: { plugins: [pinia, router], stubs: { ...stubs, DeletionNotices: false, RouterLink: { template: '<a><slot /></a>' } } } })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, store, pinia, router, vm: wrapper.vm as any }
}

describe('library workspace continuity and actions', () => {
  it('retains library, search, status and sort when returning', async () => {
    const { wrapper, vm, pinia } = await mountLibrary()
    vm.activeKbId = 'other'; vm.searchQuery = 'c'; vm.statusFilter = 'reading'; vm.typeFilter = 'docx'; vm.sortOrder = 'title'
    await flushPromises()
    wrapper.unmount()
    const next = await mountLibrary(pinia)
    expect([next.vm.activeKbId, next.vm.searchQuery, next.vm.statusFilter, next.vm.sortOrder, next.vm.typeFilter]).toEqual(['other', 'c', 'reading', 'title', 'docx'])
    next.store.knowledgeBases = next.store.knowledgeBases.filter(k => k.id !== 'other')
    await flushPromises()
    expect(next.vm.activeKbId).toBe('default')
  })
  it('opens a destination choice without writing and excludes the source', async () => {
    const { vm } = await mountLibrary()
    await vm.movePaper(paper('a'))
    expect(window.db.document.update).not.toHaveBeenCalled()
    expect(vm.moveTargets.map((kb: { id: string }) => kb.id)).toEqual(['other', 'third'])
    expect(vm.moveTargetId).toBe('')
  })
  it('keeps a clear no-target state when only the source exists', async () => {
    const { vm, store } = await mountLibrary()
    store.knowledgeBases = store.knowledgeBases.slice(0, 1)
    await vm.movePaper(paper('a'))
    expect(window.db.document.update).not.toHaveBeenCalled()
    expect(vm.moveTargets).toEqual([])
    expect(vm.movingPaper.id).toBe('a')
  })
  it('waits for persistence before reporting the selected destination', async () => {
    const { vm, store } = await mountLibrary()
    let finish!: () => void
    vi.mocked(window.db.document.update).mockReturnValueOnce(new Promise<LocalDocument>(resolve => { finish = () => resolve({ ...paper('a'), knowledgeBaseId: 'third' }) }))
    vm.movePaper(paper('a'))
    vm.moveTargetId = 'third'
    const moving = vm.confirmMove()
    expect(store.getDocument('a')?.knowledgeBaseId).toBe('default')
    expect(ElMessage.success).not.toHaveBeenCalled()
    expect(vm.moveSaving).toBe(true)
    finish(); await moving; await flushPromises()
    expect(store.getDocument('a')?.knowledgeBaseId).toBe('third')
    expect(vm.movingPaper).toBeNull()
    expect(ElMessage.success).toHaveBeenCalledWith('已移至「third」')
  })
  it('retains the destination on failed move and supports retry', async () => {
    const { vm, store } = await mountLibrary()
    vi.mocked(window.db.document.update).mockRejectedValueOnce(new Error('磁盘只读'))
    vm.movePaper(paper('a')); vm.moveTargetId = 'other'
    await vm.confirmMove()
    expect(vm.moveError).toContain('磁盘只读')
    expect(vm.moveTargetId).toBe('other')
    expect(store.getDocument('a')?.knowledgeBaseId).toBe('default')
    expect(ElMessage.success).not.toHaveBeenCalled()
    await vm.confirmMove()
    expect(store.getDocument('a')?.knowledgeBaseId).toBe('other')
  })
  it('does not write when the selected destination has been removed', async () => {
    const { vm, store } = await mountLibrary()
    vm.movePaper(paper('a')); vm.moveTargetId = 'other'
    store.knowledgeBases = store.knowledgeBases.filter(kb => kb.id !== 'other')
    await vm.confirmMove()
    expect(window.db.document.update).not.toHaveBeenCalled()
  })
  it('does not shorten the first deletion when another paper is deleted', async () => {
    const { vm, wrapper } = await mountLibrary()
    await vm.deletePaper(paper('a'))
    await vi.advanceTimersByTimeAsync(2000)
    await vm.deletePaper(paper('b'))
    expect(window.db.document.remove).not.toHaveBeenCalled()
    expect(wrapper.findAll('.undo-btn')).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(3000)
    expect(window.db.document.remove).toHaveBeenCalledExactlyOnceWith('a')
    await vi.advanceTimersByTimeAsync(2000)
    expect(window.db.document.remove).toHaveBeenCalledTimes(2)
  })
  it('keeps deletion ownership across leaving and returning', async () => {
    const { vm, wrapper, pinia, store } = await mountLibrary()
    await vm.deletePaper(paper('a'))
    wrapper.unmount()
    const next = await mountLibrary(pinia)
    expect(next.wrapper.findAll('.card-title').map(c => c.text())).toEqual(['b'])
    await vi.advanceTimersByTimeAsync(5000)
    expect(window.db.document.remove).toHaveBeenCalledExactlyOnceWith('a')
    expect(store.getDocument('a')).toBeUndefined()
  })
  it('restores the visible paper and reports a failed delayed deletion', async () => {
    vi.mocked(window.db.document.remove).mockRejectedValueOnce(new Error('磁盘只读'))
    const { vm, wrapper, store } = await mountLibrary()
    await vm.deletePaper(paper('a'))
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(store.getDocument('a')).toBeDefined()
    expect(wrapper.findAll('.card-title').map(c => c.text())).toContain('a')
    expect(wrapper.text()).toContain('磁盘只读')
  })
  it('keeps a pending database deletion hidden until it settles and rejects late undo', async () => {
    const { vm, wrapper, store } = await mountLibrary()
    let finish!: () => void
    vi.mocked(window.db.document.remove).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    await vm.deletePaper(paper('a'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(wrapper.text()).toContain('正在删除')
    expect(wrapper.findAll('.undo-btn')).toHaveLength(0)
    expect(store.getDocument('a')).toBeDefined()
    finish(); await flushPromises()
    expect(store.getDocument('a')).toBeUndefined()
  })
  it('allows retrying a failed deletion without losing its error before acknowledgement', async () => {
    const { vm, wrapper, pinia, store } = await mountLibrary()
    vi.mocked(window.db.document.remove).mockRejectedValueOnce(new Error('暂不可写'))
    await vm.deletePaper(paper('a'))
    await vi.advanceTimersByTimeAsync(5000)
    wrapper.unmount()
    const next = await mountLibrary(pinia)
    expect(next.wrapper.text()).toContain('暂不可写')
    await next.wrapper.findAll('.undo-btn').find(b => b.text() === '重试删除')!.trigger('click')
    await flushPromises()
    expect(store.getDocument('a')).toBeUndefined()
    expect(next.wrapper.text()).not.toContain('暂不可写')
  })
  it('falls back safely when the default library is absent and all libraries disappear', async () => {
    const { vm, store } = await mountLibrary()
    store.knowledgeBases = store.knowledgeBases.filter(kb => kb.id === 'third')
    await flushPromises()
    expect(vm.activeKbId).toBe('third')
    store.knowledgeBases = []
    await flushPromises()
    expect(vm.activeKbId).toBe('')
  })
  it('can undo each deletion independently without writing', async () => {
    const { vm, wrapper } = await mountLibrary()
    await vm.deletePaper(paper('a')); await vm.deletePaper(paper('b'))
    await wrapper.findAll('.undo-btn')[0].trigger('click')
    await vi.advanceTimersByTimeAsync(5000)
    expect(window.db.document.remove).toHaveBeenCalledExactlyOnceWith('b')
    expect(wrapper.findAll('.card-title').map(c => c.text())).toContain('a')
  })
})

it('keeps document identity, status and real metadata in compact rows without filler text', async () => {
  const { wrapper, store } = await mountLibrary()
  store.documents = [
    { ...paper('a'), title: '图像压缩', creators: ['Ada'], status: 'reading', description: '表示学习', tags: ['VAE'] },
    { ...paper('b'), title: '', year: 0, type: 'docx', sourceName: '读书笔记.docx' },
  ]
  await flushPromises()
  expect(wrapper.get('h1').text()).toBe('文献库')
  const [first, second] = wrapper.findAll('.paper-card')
  expect(first.get('.card-link').attributes('to')).toBe('/library/a')
  expect(first.get('.card-title').text()).toBe('图像压缩')
  expect(first.get('.card-authors').text()).toBe('Ada')
  expect(first.get('.card-year').text()).toBe('2026')
  expect(first.get('.card-abstract').text()).toBe('表示学习')
  expect(first.get('.card-tags').text()).toContain('VAE')
  expect(first.get('.status-pill').text()).toBe('在读')
  expect(second.get('.card-title').text()).toBe('读书笔记.docx')
  expect(second.get('.paper-format').text()).toBe('DOCX')
  expect(second.find('.card-year').exists()).toBe(false)
  expect(second.find('.card-abstract').exists()).toBe(false)
  expect(second.text()).not.toContain('作者信息待补充')
  expect(second.text()).not.toContain('阅读文档')
})

it('keeps the same cover after filtering and distinguishes an empty collection from no results', async () => {
  const { wrapper, store } = await mountLibrary()
  store.documents = [paper('a'), { ...paper('b'), status: 'reading' }]
  await flushPromises()
  const [first, second] = wrapper.findAll('.paper-cover')
  const cover = second.attributes('data-cover')
  expect(cover).toBeDefined()
  expect(cover).not.toBe(first.attributes('data-cover'))
  const buttons = wrapper.findAll('.status-filter')
  await buttons.find(button => button.text() === '在读')!.trigger('click')
  expect(wrapper.findAll('.paper-cover')).toHaveLength(1)
  expect(wrapper.get('.paper-cover').attributes('data-cover')).toBe(cover)
  await buttons.find(button => button.text() === '已读')!.trigger('click')
  expect(wrapper.get('.search-empty').text()).toContain('没有匹配的文献')
  await wrapper.findAll('.kb-tab')[2].trigger('click')
  expect(wrapper.find('.search-empty').exists()).toBe(true)
  await buttons[0].trigger('click')
  expect(wrapper.find('.search-empty').exists()).toBe(false)
  expect(wrapper.get('.empty-state').text()).toContain('暂无文献')
  expect(wrapper.text()).not.toContain('从一份文档开始')
})

it('renders all formats and composes type, search and status filters', async () => {
  const { wrapper, vm, store } = await mountLibrary()
  store.documents = [paper('a'), { ...paper('b'), type: 'docx' }, { ...paper('c'), type: 'markdown', creators: ['Ada'] }]
  await flushPromises()
  expect(wrapper.findAll('.paper-format').map(mark => mark.text())).toEqual(['PDF', 'DOCX', 'Markdown'])
  vm.typeFilter = 'markdown'; vm.searchQuery = 'Ada'
  await flushPromises()
  expect(wrapper.findAll('.card-title').map(title => title.text())).toEqual(['c'])
  vm.statusFilter = 'done'
  await flushPromises()
  expect(wrapper.findAll('.paper-card')).toHaveLength(0)
  vm.clearFilters()
  await flushPromises()
  expect(wrapper.findAll('.paper-card')).toHaveLength(3)
})
it('moves and deletes non-PDF documents through the document boundary', async () => {
  const { vm, store } = await mountLibrary()
  store.documents = [{ ...paper('Word-ID'), type: 'docx' }]
  vm.movePaper(store.documents[0]); vm.moveTargetId = 'other'
  await vm.confirmMove()
  expect(store.getDocument('Word-ID')).toMatchObject({ knowledgeBaseId: 'other', type: 'docx' })
  await vm.deletePaper(store.documents[0])
  await vi.advanceTimersByTimeAsync(5000)
  expect(store.documents).toEqual([])
  expect(window.db.document.remove).toHaveBeenCalledExactlyOnceWith('Word-ID')
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}
it('keeps native progress, per-result errors and captured destinations across route remounts', async () => {
  const { wrapper, vm, pinia, store } = await mountLibrary()
  const first = deferred<DocumentImportResult[]>()
  vi.mocked(window.db.document.selectAndImport).mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce([imported({ ...paper('word', 'other'), type: 'docx' })])
  const a = vm.triggerUpload()
  vm.activeKbId = 'other'
  const b = vm.triggerUpload()
  wrapper.unmount()
  const reopened = await mountLibrary(pinia)
  expect(reopened.wrapper.find('.import-panel').exists()).toBe(true)
  first.resolve([
    imported(paper('new')),
    { success: false, sourceName: 'bad.doc', error: { code: 'UNSUPPORTED_FORMAT', message: '请转换为 DOCX 后重新导入', recoverable: true } },
  ])
  await Promise.all([a, b]); await flushPromises()
  expect(store.getDocument('new')?.knowledgeBaseId).toBe('default')
  expect(store.getDocument('word')?.knowledgeBaseId).toBe('other')
  expect(reopened.wrapper.findAll('.import-item').map(row => row.attributes('data-status'))).toEqual(['done', 'error', 'done'])
  expect(reopened.wrapper.get('.import-counter').text()).toBe('3 / 3')
  expect(reopened.wrapper.get('.import-item-error').text()).toContain('DOCX')
})
it('does not let a detached duplicate confirmation change later navigation', async () => {
  const { wrapper, vm, router } = await mountLibrary()
  wrappers.push(shallowMount({ template: '<div />' }, { global: { plugins: [router] } }))
  const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
  vi.mocked(window.db.document.sourceUrl).mockResolvedValue('papermind-document://a/source')
  vi.mocked(window.db.document.selectAndImport).mockResolvedValueOnce([imported(paper('a'), 'existing')])
  vi.mocked(ElMessageBox.confirm).mockReturnValueOnce(confirmation.promise)
  const pending = vm.triggerUpload()
  await flushPromises()
  await router.push('/elsewhere')
  wrapper.unmount()
  confirmation.resolve('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
  await pending; await flushPromises()
  expect(router.currentRoute.value.path).toBe('/elsewhere')
})
it('keeps a new native import visible after an earlier completion timer expires', async () => {
  const { wrapper, vm } = await mountLibrary()
  vi.mocked(window.db.document.selectAndImport).mockResolvedValueOnce([imported(paper('first'))])
  await vm.triggerUpload(); await flushPromises()
  await vi.advanceTimersByTimeAsync(2000)
  const second = deferred<DocumentImportResult[]>()
  vi.mocked(window.db.document.selectAndImport).mockReturnValueOnce(second.promise)
  const pending = vm.triggerUpload(); await flushPromises()
  await vi.advanceTimersByTimeAsync(3000)
  expect(wrapper.find('.import-panel').exists()).toBe(true)
  second.resolve([imported(paper('second'))])
  await pending; await flushPromises()
  await vi.advanceTimersByTimeAsync(2499)
  expect(wrapper.find('.import-panel').exists()).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(wrapper.find('.import-panel').exists()).toBe(false)
})
it('removes every format with its knowledge base while keeping other libraries', async () => {
  const { store } = await mountLibrary()
  store.documents.push({ ...paper('docx', 'other'), type: 'docx' }, { ...paper('md', 'other'), type: 'markdown' })
  await store.removeKnowledgeBase('other')
  expect(store.documents.map(row => row.id)).toEqual(['a', 'b'])
  expect(store.knowledgeBases.map(kb => kb.id)).toEqual(['default', 'third'])
  expect(window.db.document.remove).not.toHaveBeenCalled()
})

it('blocks duplicate knowledge bases and activates only a successful creation', async () => {
  const { vm, store } = await mountLibrary()
  await expect(store.addKnowledgeBase(' ＤＥＦＡＵＬＴ ', '', '')).rejects.toThrow('同名')
  expect(window.db.kb.create).not.toHaveBeenCalled()
  vm.newKbForm.name = ' Research '
  await vm.createKb()
  expect(store.knowledgeBases.at(-1)?.name).toBe('Research')
  expect(vm.activeKbId).toBe(store.knowledgeBases.at(-1)?.id)
})

it('counts documents and cancels deletion when membership changes during confirmation', async () => {
  const { store, vm } = await mountLibrary()
  vi.mocked(ElMessageBox.confirm).mockImplementationOnce(async () => {
    store.documents.push(paper('late', 'other'))
    return 'confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>
  })
  await vm.removeKb('other')
  expect(ElMessageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('1 份文档'), '删除知识库', expect.anything())
  expect(window.db.kb.remove).not.toHaveBeenCalled()
})

it('explains format limits without hiding readable documents', async () => {
  const { wrapper } = await mountLibrary()
  expect(wrapper.text()).toContain('DOCX 和 Markdown 仅支持阅读')
})

it('offers direct first-use shortcuts only in empty libraries', async () => {
  const { wrapper, store } = await mountLibrary()
  expect(wrapper.find('.first-actions').exists()).toBe(false)
  store.documents = []
  await flushPromises()
  expect(wrapper.get('.first-actions').findAll('button').map(b => b.text())).toEqual(['导入文档', '配置模型', '打开网页'])
})

it('fills missing fields only for eligible PDFs in the active knowledge base', async () => {
  const { store, vm } = await mountLibrary()
  store.documents[1].type = 'docx'
  await vm.fillMetadata()
  expect(window.db.document.fillPdfMetadata).toHaveBeenCalledExactlyOnceWith('a')
})

it('unmounts inactive menus and scopes commands to the selected document', async () => {
  const { wrapper, vm } = await mountLibrary()
  const menus = wrapper.findAll('el-dropdown-stub')
  expect(menus).toHaveLength(2)
  expect(menus[1].attributes('persistent')).toBe('false')
  wrapper.findAllComponents({ name: 'ElDropdown' })[1].vm.$emit('command', 'edit')
  expect(vm.editingPaper.id).toBe('b')
})

it('offers to clear a search in an empty knowledge base', async () => {
  const { wrapper, vm } = await mountLibrary()
  vm.activeKbId = 'third'
  vm.searchQuery = 'absent'
  await flushPromises()
  expect(wrapper.get('.search-empty').text()).toContain('没有匹配')
  vm.clearFilters()
  await flushPromises()
  expect(wrapper.get('.empty-state').text()).toContain('暂无文献')
})

it('renames the active library without switching or moving documents', async () => {
  const { wrapper, store, vm } = await mountLibrary()
  promptKb.mockResolvedValueOnce({ value: 'Papers', action: 'confirm' })
  vi.mocked(window.db.kb.rename).mockResolvedValueOnce({ ...store.knowledgeBases[0], name: 'Papers' })
  await wrapper.get('[aria-label="重命名知识库 default"]').trigger('click')
  await flushPromises()
  expect(wrapper.get('.kb-name').text()).toBe('Papers')
  expect(vm.activeKbId).toBe('default')
  expect(store.documents[0].knowledgeBaseId).toBe('default')
})

it('keeps the completion summary visible for unchanged and failed PDFs until dismissed', async () => {
  const { wrapper, vm } = await mountLibrary()
  vi.mocked(window.db.document.fillPdfMetadata).mockRejectedValueOnce(new Error('invalid'))
  await vm.fillMetadata()
  await flushPromises()
  expect(wrapper.get('.metadata-result').text()).toContain('已补全 0 份，无需或无法补全 1 份，读取失败 1 份')
  await wrapper.get('[aria-label="关闭补全结果"]').trigger('click')
  expect(wrapper.find('.metadata-result').exists()).toBe(false)
})

it('cancels a pending deletion as soon as the same file is imported again', async () => {
  const { vm, pinia } = await mountLibrary()
  await vm.deletePaper(paper('a'))
  vi.mocked(window.db.document.selectAndImport).mockResolvedValueOnce([imported(paper('a'), 'existing')])
  const { useLibraryImportStore } = await import('../stores/libraryImport')
  await useLibraryImportStore(pinia).enqueueNative('default')
  await vi.advanceTimersByTimeAsync(6000)
  expect(window.db.document.remove).not.toHaveBeenCalled()
})

it('shows the current filename and stops after the in-flight PDF when cancelled', async () => {
  const { vm, wrapper } = await mountLibrary()
  const pending = Promise.withResolvers<null>()
  vi.mocked(window.db.document.fillPdfMetadata).mockReturnValueOnce(pending.promise)
  const task = vm.fillMetadata()
  await flushPromises()
  expect(wrapper.get('.metadata-progress').text()).toContain('a.pdf')
  await wrapper.get('[data-stop-fill]').trigger('click')
  pending.resolve(null)
  await task
  expect(window.db.document.fillPdfMetadata).toHaveBeenCalledTimes(1)
  expect(wrapper.text()).toContain('已停止')
})

it('continues the original PDF batch across knowledge-base and route switches', async () => {
  const { vm, wrapper, pinia } = await mountLibrary()
  const pending = Promise.withResolvers<null>()
  vi.mocked(window.db.document.fillPdfMetadata).mockReturnValueOnce(pending.promise)
  const task = vm.fillMetadata()
  await flushPromises()
  vm.activeKbId = 'other'
  wrapper.unmount()
  const next = await mountLibrary(pinia)
  expect(next.wrapper.text()).toContain('a.pdf')
  pending.resolve(null)
  await task
  await flushPromises()
  expect(vi.mocked(window.db.document.fillPdfMetadata).mock.calls).toEqual([['a'], ['b']])
  expect(next.wrapper.get('.metadata-result').text()).toContain('default')
})
