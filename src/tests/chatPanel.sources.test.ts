import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import ChatPanel from '../components/ChatPanel.vue'
import type { Conversation } from '../stores/chat'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ default: {}, GlobalWorkerOptions: { workerSrc: '' } }))

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })

const conv = (sources: Conversation['messages'][number]['sources']): Conversation => ({
  id: 'c1', title: 't', documentIds: [], createdAt: 0,
  messages: [{ id: 'm1', role: 'assistant', content: '回答', timestamp: 1, sources }],
})

async function mountPanel(conversation: Conversation) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  return mount(ChatPanel, { props: { conversation }, global: { plugins: [createPinia(), router, ElementPlus] } })
}

describe('来源芯片交互（#1）', () => {
  it('renders each logical source once and keeps its jump target', async () => {
    const abstract = { label: 'Abstract · 第 1 页', documentId: 'p1', startPage: 0, endPage: 0 }
    const intro = { label: 'Introduction · 第 2 页', documentId: 'p1', startPage: 1, endPage: 1 }
    wrapper = await mountPanel(conv([{ label: abstract.label }, intro, abstract, { ...abstract, quote: 'Another passage' }]))

    const sources = wrapper.get('.msg-sources')
    expect(sources.get('.sources-label').text()).toBe('参考来源')
    const chips = sources.findAll('.source-chip')
    expect(chips.map(chip => chip.text())).toEqual([abstract.label, intro.label])
    expect(chips[0].attributes('role')).toBe('button')
    await chips[0].trigger('click')
    expect(wrapper.emitted('open-source')).toEqual([[abstract]])
  })

  it('可跳转芯片点击发出 open-source（含 page 0-based）', async () => {
    wrapper = await mountPanel(conv([{ label: 'Pages 11–15: R1', documentId: 'p1', startPage: 10, endPage: 14 }]))
    const chip = wrapper.find('.source-chip.is-jumpable')
    expect(chip.exists()).toBe(true)
    await chip.trigger('click')
    expect(wrapper.emitted('open-source')![0][0]).toEqual({ label: 'Pages 11–15: R1', documentId: 'p1', startPage: 10, endPage: 14 })
  })

  it('旧数据/无页码芯片不可点、不崩溃', async () => {
    wrapper = await mountPanel(conv([{ label: 'Pages 1–2: 老数据' }, { label: '无页码来源', documentId: 'p1' }]))
    expect(wrapper.findAll('.source-chip.is-jumpable')).toHaveLength(0)
    await wrapper.findAll('.source-chip')[0].trigger('click')
    expect(wrapper.emitted('open-source')).toBeUndefined()
  })
})
