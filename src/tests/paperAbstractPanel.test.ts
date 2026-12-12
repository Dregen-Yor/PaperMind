import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import PaperAbstractPanel from '../components/PaperAbstractPanel.vue'
import { useChatStore } from '../stores/chat'

const push = vi.fn()
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

const db = () => (globalThis as any).mockDb
const stubs = {
  ElButton: { emits: ['click'], template: '<button @click="$emit(\'click\')"><slot /></button>' },
  ElIcon: true,
  MarkdownContent: { props: ['content'], template: '<div class="rendered-report">{{ content }}</div>' },
}

beforeEach(() => {
  push.mockClear()
  db().paperAbstract.get.mockReset().mockResolvedValue(null)
  db().documentSummary.get.mockReset().mockResolvedValue(null)
})

describe('paper abstract panel', () => {
  it('shows a saved report immediately without generating it', async () => {
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: '# Saved report', sources: [], truncated: false, updatedAt: 1 })
    const pinia = createPinia()
    const generate = vi.spyOn(useChatStore(pinia), 'generatePaperAbstract')
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.find('.rendered-report').text()).toContain('Saved report')
    expect(wrapper.text()).not.toContain('生成摘要')
    expect(generate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows the saved model and elapsed time when reopening a report', async () => {
    const content = '# Saved report'
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content, sources: [], truncated: false, updatedAt: 1 })
    db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'report'
      ? { sourceHash: 'hash', payload: JSON.stringify({ content, model: 'deepseek-v4', elapsedMs: 18_400 }) }
      : null)
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [createPinia()], stubs } })
    await flushPromises()
    expect(wrapper.get('.abstract-document-header p').text()).toBe('已保存于本机 · deepseek-v4 · 18.4s')
    wrapper.unmount()
  })

  it('allows regeneration when a truncated report belongs to the previous parser', async () => {
    const content = '# Old partial report'
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content, sources: [], truncated: true, updatedAt: 1 })
    db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'report'
      ? { sourceHash: 'hash', payload: JSON.stringify({ content, parserKey: 'docling-summary-v1', truncated: true }) }
      : null)
    const pinia = createPinia()
    useChatStore(pinia).chatProfile.apiKey = 'test'
    const regenerate = vi.spyOn(useChatStore(pinia), 'generatePaperAbstract').mockResolvedValue({
      documentId: 'paper', content: '# New report', sources: [], truncated: false, updatedAt: 2,
    })
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('继续生成')
    expect(wrapper.get('button').text()).toBe('重新生成')
    await wrapper.get('button').trigger('click')
    expect(regenerate).toHaveBeenCalledWith('paper', true)
    wrapper.unmount()
  })

  it.each([
    { action: '生成摘要', saved: false, truncated: false, force: false },
    { action: '重新生成', saved: true, truncated: false, force: true },
    { action: '继续生成', saved: true, truncated: true, force: false },
  ])('discloses the destination and PDF data before $action, and blocks a missing key', async ({ action, saved, truncated, force }) => {
    if (saved) db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: '# Old', sources: [], truncated, updatedAt: 1 })
    const pinia = createPinia()
    const store = useChatStore(pinia)
    store.chatProfile.model = 'vision-test'
    store.chatProfile.baseUrl = 'https://summary.example:8443/private-path/v1'
    const generate = vi.spyOn(store, 'generatePaperAbstract').mockResolvedValue({
      documentId: 'paper', content: '# Fresh report', sources: [], truncated: false, updatedAt: 2,
    })
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    const button = wrapper.get('button')
    expect(button.text()).toBe(action)
    expect(button.attributes('disabled')).toBeDefined()
    expect(wrapper.get('[role="alert"]').text()).toContain('API Key')
    if (saved) expect(wrapper.get('.rendered-report').text()).toContain('Old')
    await button.trigger('click')
    await wrapper.get('.model-settings').trigger('click')
    expect(push).toHaveBeenCalledWith('/settings')
    expect(generate).not.toHaveBeenCalled()

    store.chatProfile.apiKey = 'private-key'
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(button.attributes('disabled')).toBeUndefined()
    const disclosure = wrapper.get('.abstract-disclosure')
    expect(button.attributes('aria-describedby')).toBe(disclosure.attributes('id'))
    expect(disclosure.text()).toContain('vision-test')
    expect(disclosure.text()).toContain('OpenAI')
    expect(disclosure.text()).toContain('summary.example:8443')
    expect(disclosure.text()).toContain('PDF 文本')
    expect(disclosure.text()).toContain('整页图片')
    expect(disclosure.text()).toContain('发送给该模型服务')
    if (truncated) expect(disclosure.text()).toContain('已有摘要')
    expect(wrapper.html()).not.toMatch(/private-key|private-path/)
    expect(generate).not.toHaveBeenCalled()
    await button.trigger('click')
    await flushPromises()
    expect(generate).toHaveBeenCalledExactlyOnceWith('paper', force)
    expect(wrapper.find('.rendered-report').text()).toContain('Fresh report')
    wrapper.unmount()
  })

  it.each(['anthropic', 'ollama'] as const)('blocks %s before the user can start a summary', async provider => {
    const pinia = createPinia()
    const store = useChatStore(pinia)
    store.chatProfile.provider = provider
    store.chatProfile.apiKey = 'test'
    const generate = vi.spyOn(store, 'generatePaperAbstract')
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.text().toLowerCase()).toContain(provider)
    expect(wrapper.get('[role="alert"]').text()).toContain('OpenAI')
    expect(wrapper.get('button').attributes('disabled')).toBeDefined()
    await wrapper.get('button').trigger('click')
    expect(generate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows the running destination until the job finishes, then reflects the new selection', async () => {
    const pinia = createPinia()
    const store = useChatStore(pinia)
    store.paperAbstractStates.paper = { generating: true, report: null, error: '', target: 'vision-first · OpenAI 兼容 · first.example' }
    store.chatProfile.model = 'vision-next'
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('vision-first')
    expect(wrapper.text()).not.toContain('vision-next')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    store.paperAbstractStates.paper.generating = false
    await flushPromises()
    expect(wrapper.text()).toContain('vision-next')
    expect(wrapper.get('[role="alert"]').text()).toContain('API Key')
    wrapper.unmount()
  })

  it('does not show an earlier paper report after switching papers', async () => {
    let resolveFirst!: (value: unknown) => void
    db().paperAbstract.get.mockImplementation((id: string) => id === 'first'
      ? new Promise(resolve => { resolveFirst = resolve })
      : Promise.resolve({ documentId: 'second', content: '# Second', sources: [], truncated: false, updatedAt: 1 }))
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'first' }, global: { plugins: [createPinia()], stubs } })
    await wrapper.setProps({ documentId: 'second' })
    await flushPromises()
    resolveFirst({ documentId: 'first', content: '# First', sources: [], truncated: false, updatedAt: 1 })
    await flushPromises()
    expect(wrapper.find('.rendered-report').text()).toContain('Second')
    wrapper.unmount()
  })
})
