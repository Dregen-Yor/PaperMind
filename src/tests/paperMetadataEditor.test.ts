import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ElMessageBox } from 'element-plus'
import { createPinia } from 'pinia'
import { documentFromPaper, type Paper } from './fixtures/localDocument'
import Editor from '../components/PaperMetadataEditor.vue'
import { useDocumentStore } from '../stores/document'
import type { LocalDocument } from '../types/document'

const paper: Paper = { id: 'a', title: 'Old', authors: ['Alice'], year: 2020, tags: ['old'], abstract: '', fileName: 'a.pdf', fileHash: '', addedAt: 0, knowledgeBaseId: 'default', status: 'unread' }
const stubs = {
  ElDialog: { template: '<section><slot /><slot name="footer" /></section>' },
  ElButton: { props: ['disabled'], template: '<button :disabled="disabled"><slot /></button>' },
}
function setup(input = paper) {
  const pinia = createPinia()
  const documents = useDocumentStore(pinia)
  documents.loaded = true
  documents.acceptDocument(documentFromPaper(input))
  vi.mocked(window.db.document.update).mockImplementation(async (id, patch) => ({ ...documents.getDocument(id)!, ...patch }))
  const wrapper = mount(Editor, { props: { paper: documentFromPaper(input) }, global: { plugins: [pinia], stubs } })
  return { wrapper, store: documents }
}
beforeEach(() => { vi.clearAllMocks() })
describe('manual paper metadata editing', () => {
  it('saves all editable metadata only after confirmation and updates the paper', async () => {
    const { wrapper, store } = setup()
    expect(wrapper.find('[aria-label="论文标题"]').exists()).toBe(true)
    await wrapper.get('[aria-label="论文标题"]').setValue('New title')
    await wrapper.get('[aria-label="论文作者"]').setValue('王小明；Alice\nBob')
    await wrapper.get('[aria-label="发表年份"]').setValue('2025')
    await wrapper.get('[aria-label="论文标签"]').setValue('AI，论文,AI')
    expect(store.getDocument('a')?.title).toBe('Old')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(store.getDocument('a')).toMatchObject({ title: 'New title', creators: ['王小明', 'Alice', 'Bob'], year: 2025, tags: ['AI', '论文'], type: 'pdf' })
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
  it('cancels edits without writing and tolerates missing legacy fields', async () => {
    const { wrapper } = setup({ ...paper, authors: undefined, tags: undefined, year: undefined } as unknown as Paper)
    expect(wrapper.find('[aria-label="论文作者"]').exists()).toBe(true)
    await wrapper.get('[aria-label="论文标题"]').setValue('Unsaved')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
    await wrapper.findAll('button').find(b => b.text() === '取消')!.trigger('click')
    await flushPromises()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(confirm).toHaveBeenCalledOnce()
    await wrapper.findAll('button').find(b => b.text() === '取消')!.trigger('click')
    await flushPromises()
    confirm.mockRestore()
    expect(window.db.document.update).not.toHaveBeenCalled()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
  it('retains edits on write failure and allows retry', async () => {
    const { wrapper, store } = setup()
    expect(wrapper.find('[aria-label="论文标题"]').exists()).toBe(true)
    vi.mocked(window.db.document.update).mockRejectedValueOnce(new Error('磁盘只读'))
    await wrapper.get('[aria-label="论文标题"]').setValue('Retry title')
    await wrapper.get('form').trigger('submit'); await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('磁盘只读')
    expect(store.getDocument('a')?.title).toBe('Old')
    expect(wrapper.emitted('close')).toBeUndefined()
    await wrapper.get('form').trigger('submit'); await flushPromises()
    expect(store.getDocument('a')?.title).toBe('Retry title')
  })
})

it('edits a DOCX with document wording through the same metadata API', async () => {
  const pinia = createPinia(), documents = useDocumentStore(pinia)
  const document: LocalDocument = { id: 'Word-ID', type: 'docx', knowledgeBaseId: 'default', title: 'Word', creators: ['Ada'], description: '', year: 2020, tags: [], status: 'unread', sourceName: 'word.docx', sourceHash: 'a'.repeat(64), sourceSize: 100, addedAt: 1, updatedAt: 1 }
  documents.documents = [document]
  vi.mocked(window.db.document.update).mockImplementationOnce(async (_id, patch) => ({ ...document, ...patch, updatedAt: 2 }))
  const wrapper = mount(Editor, { props: { paper: document }, global: { plugins: [pinia], stubs } })
  await wrapper.get('[aria-label="文档标题"]').setValue('Edited Word')
  await wrapper.get('[aria-label="文档作者"]').setValue('Ada;Lin')
  await wrapper.get('form').trigger('submit'); await flushPromises()
  expect(documents.getDocument('Word-ID')).toMatchObject({ title: 'Edited Word', creators: ['Ada', 'Lin'], type: 'docx', sourceName: 'word.docx' })
  expect(window.db.document.update).toHaveBeenCalledExactlyOnceWith('Word-ID', { title: 'Edited Word', creators: ['Ada', 'Lin'] }, { title: 'Word', creators: ['Ada'] })
  expect(wrapper.emitted('close')).toHaveLength(1)
  wrapper.unmount()
})

it('keeps commas inside names when editing the author list', async () => {
  const { wrapper, store } = setup({ ...paper, authors: ['Smith, John'] })
  await wrapper.get('textarea').setValue('Smith, John\nLee, Amy')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(store.getDocument('a')?.creators).toEqual(['Smith, John', 'Lee, Amy'])
})

it('does not overwrite fields filled by a background inspection and rejects a title conflict', async () => {
  const { wrapper, store } = setup()
  store.acceptDocument({ ...store.getDocument('a')!, creators: ['Background'], year: 2026 })
  await wrapper.get('[aria-label="论文标题"]').setValue('Manual')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(window.db.document.update).toHaveBeenCalledWith('a', { title: 'Manual' }, { title: 'Old' })
  expect(store.getDocument('a')?.creators).toEqual(['Background'])
  const other = setup()
  other.store.acceptDocument({ ...other.store.getDocument('a')!, title: 'Changed' })
  await other.wrapper.get('[aria-label="论文标题"]').setValue('Mine')
  await other.wrapper.get('form').trigger('submit')
  expect(other.wrapper.get('[role=alert]').text()).toContain('已变化')
})

it('previews differences and adopts only the requested PDF field before saving', async () => {
  const { wrapper } = setup()
  vi.mocked(window.db.document.inspectMetadata).mockResolvedValueOnce({ title: 'Old: A Survey', creators: ['New'], year: 2025, pageCount: 3 })
  await wrapper.get('[data-inspect]').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Old: A Survey')
  await wrapper.get('[data-adopt=title]').trigger('click')
  expect(window.db.document.update).not.toHaveBeenCalled()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(window.db.document.update).toHaveBeenCalledWith('a', { title: 'Old: A Survey' }, { title: 'Old' })
})
