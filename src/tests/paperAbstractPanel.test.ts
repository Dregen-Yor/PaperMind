import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import PaperAbstractPanel from '../components/PaperAbstractPanel.vue'
import { useChatStore } from '../stores/chat'

const db = () => (globalThis as any).mockDb
const stubs = {
  ElButton: { template: '<button @click="$emit(\'click\')"><slot /></button>' },
  ElIcon: true,
  MarkdownContent: { props: ['content'], template: '<div class="rendered-report">{{ content }}</div>' },
}

beforeEach(() => {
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

  it('waits for the button before starting and displays the saved result', async () => {
    const pinia = createPinia()
    const generate = vi.spyOn(useChatStore(pinia), 'generatePaperAbstract').mockResolvedValue({
      documentId: 'paper', content: '# Fresh report', sources: [], truncated: false, updatedAt: 2,
    })
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    expect(wrapper.text()).toContain('生成摘要')
    expect(generate).not.toHaveBeenCalled()
    await wrapper.find('button').trigger('click')
    await flushPromises()
    expect(generate).toHaveBeenCalledWith('paper', false)
    expect(wrapper.find('.rendered-report').text()).toContain('Fresh report')
    wrapper.unmount()
  })

  it('lets a saved report be regenerated with the current PDF summary pipeline', async () => {
    db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: '# Old', sources: [], truncated: false, updatedAt: 1 })
    const pinia = createPinia()
    const generate = vi.spyOn(useChatStore(pinia), 'generatePaperAbstract').mockResolvedValue({
      documentId: 'paper', content: '# New', sources: [], truncated: false, updatedAt: 2,
    })
    const wrapper = shallowMount(PaperAbstractPanel, { props: { documentId: 'paper' }, global: { plugins: [pinia], stubs } })
    await flushPromises()
    await wrapper.find('button').trigger('click')
    await flushPromises()
    expect(generate).toHaveBeenCalledWith('paper', true)
    expect(wrapper.find('.rendered-report').text()).toContain('New')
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
