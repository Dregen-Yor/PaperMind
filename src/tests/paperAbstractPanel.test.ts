import { MULTIMODAL_PDF_PARSER_KEY } from '../utils/multimodalPdfSummary'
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
    expect(wrapper.get('.abstract-document-header').text()).toContain('精读')
    expect(wrapper.get<HTMLInputElement>('input[value="full"]').element.checked).toBe(true)
    expect(wrapper.get('button').text()).toBe('重新生成')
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
    expect(regenerate).toHaveBeenCalledWith('paper', true, 'full')
    wrapper.unmount()
  })

  it.each([
    { action: '生成速览', saved: false, truncated: false, force: false },
    { action: '重新生成', saved: true, truncated: false, force: true },
    { action: '继续生成', saved: true, truncated: true, force: false },
  ])('keeps $action free of explanatory text and links configuration errors to the button', async ({ action, saved, truncated, force }) => {
    if (truncated) {
      db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'report'
        ? { sourceHash: 'visual-test-hash', payload: JSON.stringify({
          sourceHash: 'visual-test-hash', catalogHash: 'visual-test-hash', parserKey: MULTIMODAL_PDF_PARSER_KEY,
          content: '# Old', modelContent: '# Old', truncated: true,
        }) } : null)
    }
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
    expect(button.attributes('aria-describedby')).toBe(wrapper.get('[role="alert"]').attributes('id'))
    if (saved) expect(wrapper.get('.rendered-report').text()).toContain('Old')
    await button.trigger('click')
    await wrapper.get('.model-settings').trigger('click')
    expect(push).toHaveBeenCalledWith('/settings')
    expect(generate).not.toHaveBeenCalled()

    store.chatProfile.apiKey = 'private-key'
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(button.attributes('disabled')).toBeUndefined()
    expect(button.attributes('aria-describedby')).toBeUndefined()
    expect(wrapper.find('.abstract-disclosure').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/本次模型|发送给该模型服务|覆盖本机当前摘要|已有摘要|请确认模型支持图片输入/)
    expect(wrapper.html()).not.toMatch(/vision-test|summary\.example|private-key|private-path/)
    if (truncated) expect(wrapper.get('.abstract-continuation').text()).toContain('尚未生成完毕')
    expect(generate).not.toHaveBeenCalled()
    await button.trigger('click')
    await flushPromises()
    expect(generate).toHaveBeenCalledExactlyOnceWith('paper', force, saved ? 'full' : 'quick')
    expect(wrapper.find('.rendered-report').text()).toContain('Fresh report')
    wrapper.unmount()
  })

  it('lets the user choose full reading before the first request and resets on a new document', async () => {
    const pinia = createPinia()
    const store = useChatStore(pinia)
    Object.assign(store.chatProfile, { apiKey: 'test', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' })
    const generate = vi.spyOn(store, 'generatePaperAbstract').mockResolvedValue({
      documentId: 'paper', content: '# Full', sources: [], truncated: false, updatedAt: 2,
    })
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    const quick = 'input[value="quick"]'
    expect(wrapper.get<HTMLInputElement>(quick).element.checked).toBe(true)
    expect(wrapper.get('button').text()).toBe('生成速览')
    expect(wrapper.find('.abstract-modes + .abstract-actions').exists()).toBe(true)
    expect(wrapper.text()).not.toMatch(/从具体例子讲起|关闭思考|deepseek-flash|文本节选/)
    await wrapper.get('input[value="full"]').setValue()
    expect(wrapper.find('.abstract-modes + .abstract-actions').exists()).toBe(true)
    expect(wrapper.text()).not.toMatch(/阅读全文，梳理|本次模型|api\.deepseek\.com|整页图片/)
    expect(wrapper.get('button').text()).toBe('生成精读')
    expect(generate).not.toHaveBeenCalled()
    await wrapper.get('button').trigger('click')
    expect(generate).toHaveBeenCalledExactlyOnceWith('paper', false, 'full')
    await wrapper.setProps({ documentId: 'next' })
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>(quick).element.checked).toBe(true)
    expect(wrapper.find('.rendered-report').exists()).toBe(false)
    wrapper.unmount()
  })

  it('reopens a quick report and keeps it visible when switching to full reading until a new report replaces it', async () => {
    const content = '# Quick'
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content, sources: [], truncated: false, updatedAt: 1 })
    db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'report'
      ? { sourceHash: 'hash', payload: JSON.stringify({ content, mode: 'quick', truncated: false }) } : null)
    const pinia = createPinia()
    const store = useChatStore(pinia)
    store.chatProfile.apiKey = 'test'
    const generate = vi.spyOn(store, 'generatePaperAbstract').mockRejectedValue(new Error('请求失败'))
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('input[value="quick"]').element.checked).toBe(true)
    expect(wrapper.get('.abstract-document-header').text()).toContain('速览')
    await wrapper.get('input[value="full"]').setValue()
    expect(wrapper.find('.abstract-modes + .abstract-actions').exists()).toBe(true)
    expect(wrapper.get('.abstract-document-header').text()).toContain('速览')
    expect(wrapper.get('button').text()).toBe('生成精读')
    expect(generate).not.toHaveBeenCalled()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(generate).toHaveBeenCalledExactlyOnceWith('paper', true, 'full')
    expect(wrapper.get('.rendered-report').text()).toBe(content)
    expect(wrapper.get('[role="alert"]').text()).toContain('请求失败')
    wrapper.unmount()
  })

  it('starts a fresh quick report instead of continuing a partial full report in quick mode', async () => {
    const content = '# Partial'
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content, sources: [], truncated: true, updatedAt: 1 })
    db().documentSummary.get.mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'report'
      ? { sourceHash: 'hash', payload: JSON.stringify({ content, mode: 'full', truncated: true,
        parserKey: MULTIMODAL_PDF_PARSER_KEY, modelContent: content, catalogHash: 'hash' }) } : null)
    const pinia = createPinia()
    const store = useChatStore(pinia)
    store.chatProfile.apiKey = 'test'
    const generate = vi.spyOn(store, 'generatePaperAbstract').mockResolvedValue({
      documentId: 'paper', content: '# Quick', sources: [], truncated: false, updatedAt: 2,
    })
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.get('button').text()).toBe('继续生成')
    await wrapper.get('input[value="quick"]').setValue()
    expect(wrapper.get('button').text()).toBe('生成速览')
    expect(wrapper.find('.abstract-continuation').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/覆盖本机当前摘要|已有摘要/)
    await wrapper.get('button').trigger('click')
    expect(generate).toHaveBeenCalledExactlyOnceWith('paper', true, 'quick')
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
    expect(wrapper.get('[role="alert"]').text()).toContain('OpenAI')
    expect(wrapper.get('button').attributes('disabled')).toBeDefined()
    await wrapper.get('button').trigger('click')
    expect(generate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each(['quick', 'full'] as const)('locks the running %s mode and checks the new profile only after completion', async mode => {
    const pinia = createPinia()
    const store = useChatStore(pinia)
    store.paperAbstractStates.paper = { generating: true, mode, report: null, error: '' }
    store.chatProfile.model = 'vision-next'
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('vision-next')
    expect(wrapper.get<HTMLInputElement>('input:checked').element.value).toBe(mode)
    expect(wrapper.findAll('input[type="radio"]:disabled')).toHaveLength(2)
    expect(wrapper.get('.abstract-progress').text()).toContain('停止')
    expect(wrapper.find('.abstract-disclosure').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    store.paperAbstractStates.paper.generating = false
    await flushPromises()
    expect(wrapper.text()).not.toContain('vision-next')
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
