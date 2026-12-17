import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import SettingsView from '../views/SettingsView.vue'
import { useChatStore } from '../stores/chat'
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn().mockRejectedValue(new Error('offline')) }))
const backup = { version: 1, knowledgeBases: [], papers: [], conversations: [], highlights: [], settings: [] }
let wrapper: VueWrapper | undefined
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(window.db.data.import).mockResolvedValue(undefined)
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })
async function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/settings', component: SettingsView }, { path: '/library', component: { template: '<div />' } },
  ] })
  await router.push('/settings')
  wrapper = mount(SettingsView, { global: { plugins: [pinia, router, ElementPlus], stubs: {
    ElDialog: { props: ['modelValue'], template: '<section v-if="modelValue"><slot /><slot name="footer" /></section>' },
  } } })
  await flushPromises()
  return { router, store: useChatStore() }
}
async function choose(data: unknown = backup) {
  const input = wrapper!.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { configurable: true, value: [{ name: 'backup.json', text: async () => JSON.stringify(data) }] })
  await input.trigger('change')
  await flushPromises()
}
describe('backup recovery consent and unsaved settings', () => {
  it('previews replacement before any destructive IPC and cancels without writing', async () => {
    await setup()
    await choose()
    expect(window.db.data.import).not.toHaveBeenCalled()
    expect(wrapper!.get('[data-test="restore-preview"]').text()).toContain('替换')
    await wrapper!.get('[data-test="restore-cancel"]').trigger('click')
    expect(window.db.data.import).not.toHaveBeenCalled()
    expect(wrapper!.find('[data-test="restore-preview"]').exists()).toBe(false)
  })
  it('keeps recovery preview and input data after failed persistence for retry', async () => {
    await setup()
    vi.mocked(window.db.data.import).mockRejectedValueOnce(new Error('磁盘空间不足'))
    await choose()
    await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
    await flushPromises()
    expect(window.db.data.import).toHaveBeenCalledWith(backup)
    expect(wrapper!.get('[data-test="restore-error"]').text()).toContain('磁盘空间不足')
    expect(wrapper!.find('[data-test="restore-preview"]').exists()).toBe(true)
  })
  it('shows backup counts including PDFs that will remain unavailable', async () => {
    await setup()
    await choose({ ...backup, papers: [{ id: 'missing', fileData: null }, { id: 'present', fileData: 'cGRm' }] })
    expect(wrapper!.get('[data-test="restore-preview"]').text()).toContain('2 篇论文')
    expect(wrapper!.get('[data-test="restore-preview"]').text()).toContain('1 篇缺少 PDF')
    expect(window.db.data.import).not.toHaveBeenCalled()
  })
  it('previews and submits v2 document backups through the same restore flow', async () => {
    await setup()
    const v2 = { version: 2, knowledgeBases: [], documents: [{ id: 'notes', type: 'markdown', sourceData: 'Iw==' }],
      resources: [], conversations: [], highlights: [], settings: [] }
    await choose(v2)
    expect(wrapper!.find('[data-test="restore-preview"]').exists()).toBe(true)
    expect(window.db.data.import).not.toHaveBeenCalled()
    await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
    await flushPromises()
    expect(window.db.data.import).toHaveBeenCalledWith(v2)
  })
  it('does not replace data when the user cancels exporting a safety copy', async () => {
    await setup()
    vi.mocked(window.db.data.exportFile).mockResolvedValueOnce({ canceled: true })
    await choose()
    await wrapper!.get('[data-test="restore-backup-first"]').trigger('click')
    await flushPromises()
    expect(window.db.data.exportFile).toHaveBeenCalledWith({ includeApiKey: false })
    expect(window.db.data.import).not.toHaveBeenCalled()
    expect(wrapper!.find('[data-test="restore-preview"]').exists()).toBe(true)
  })
  it('does not submit the same restore twice while its first write is pending', async () => {
    const { router } = await setup()
    vi.mocked(window.db.data.import).mockImplementationOnce(() => new Promise(() => {}))
    await choose()
    await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
    await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
    await router.push('/library')
    expect(window.db.data.import).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.path).toBe('/settings')
  })
  it('allows the required reload after a successful confirmed restore', async () => {
    await setup()
    await choose()
    await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
    await flushPromises()
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(window.db.data.import).toHaveBeenCalledTimes(1)
  })
  it('serializes model selection so an older failure cannot roll back a newer success', async () => {
    const { store } = await setup()
    store.profiles = ['old', 'first', 'second'].map(id => ({ ...store.profiles[0], id, name: id }))
    store.chatProfileId = 'old'
    let failFirst!: (error: Error) => void
    vi.mocked(window.db.settings.set).mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject }))
    const select = wrapper!.findAllComponents({ name: 'ElSelect' })[0]
    select.vm.$emit('update:modelValue', 'first')
    select.vm.$emit('change', 'first')
    await flushPromises()
    expect(select.props('disabled')).toBe(true)
    select.vm.$emit('update:modelValue', 'second')
    select.vm.$emit('change', 'second')
    await flushPromises()
    expect(window.db.settings.set).toHaveBeenCalledTimes(1)
    failFirst(new Error('first save failed'))
    await flushPromises()
    expect(store.chatProfileId).toBe('old')
    select.vm.$emit('update:modelValue', 'second')
    select.vm.$emit('change', 'second')
    await flushPromises()
    expect(window.db.settings.set).toHaveBeenLastCalledWith('llm_profile_chat', 'second')
    expect(store.chatProfileId).toBe('second')
  })
})

it('refuses backup replacement during indexing and permits retry when idle', async () => {
  const { store } = await setup()
  await choose()
  store.indexingPapers.add('busy')
  await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
  expect(window.db.data.import).not.toHaveBeenCalled()
  expect(wrapper!.get('[role=alert]').text()).toContain('任务')
  store.indexingPapers.clear()
  await wrapper!.get('[data-test="restore-confirm"]').trigger('click')
  expect(window.db.data.import).toHaveBeenCalledOnce()
})
