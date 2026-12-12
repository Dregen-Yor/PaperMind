import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import ChatPanel from '../components/ChatPanel.vue'
import type { Conversation } from '../stores/chat'
import { useDocumentStore } from '../stores/document'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ default: {}, GlobalWorkerOptions: { workerSrc: '' } }))

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })

const conv = (sources: Conversation['messages'][number]['sources']): Conversation => ({
  id: 'c1', title: 't', documentIds: [], createdAt: 0,
  messages: [{ id: 'm1', role: 'assistant', content: '回答', timestamp: 1, sources }],
})

async function mountPanel(conversation: Conversation, titles: Record<string, string> = {}) {
  const pinia = createPinia()
  useDocumentStore(pinia).documents = Object.entries(titles).map(([id, title]) => ({
    id, title, type: 'pdf', knowledgeBaseId: 'default', creators: [], description: '', year: 2025,
    tags: [], status: 'unread', sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 100,
    addedAt: 1, updatedAt: 1,
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  return mount(ChatPanel, { props: { conversation }, global: { plugins: [pinia, router, ElementPlus] } })
}

describe('来源芯片交互（#1）', () => {
  const abstract = { label: 'Abstract · 第 1 页', documentId: 'p1', startPage: 0, endPage: 0 }

  it('单篇论文只显示章节和页码，点击保留去重后的精确引用', async () => {
    const intro = { label: 'Introduction · 第 2 页', documentId: 'p1', startPage: 1, endPage: 1 }
    const precise = { ...abstract, quote: 'Another passage' }
    const conversation = conv([{ label: abstract.label }, intro, abstract, precise])
    conversation.documentIds = ['p1']
    wrapper = await mountPanel(conversation, { p1: '论文甲' })

    const sources = wrapper.get('.msg-sources')
    expect(sources.get('.sources-label').text()).toBe('参考来源')
    const chips = sources.findAll('.source-chip')
    expect(chips.map(chip => chip.text())).toEqual([abstract.label, intro.label])
    expect(chips[0].attributes('role')).toBe('button')
    await chips[0].trigger('click')
    expect(wrapper.emitted('open-source')).toEqual([[precise]])
  })

  it('同一回答中来自不同论文的同名来源可区分，完整标题可见且保留跳转目标', async () => {
    const other = { ...abstract, documentId: 'p2', quote: 'Measured accuracy' }
    const prefix = 'A shared long title prefix for testing '
    const titles = [prefix + 'Alpha', prefix + 'Beta']
    wrapper = await mountPanel(conv([abstract, other]), { p1: titles[0], p2: titles[1] })

    const chips = wrapper.findAll('.source-chip')
    expect(chips).toHaveLength(2)
    expect(chips[0].text()).not.toEqual(chips[1].text())
    for (const [index, chip] of chips.entries()) {
      expect(chip.text()).toContain('A shared')
      expect(chip.text()).toContain(abstract.label)
      for (const attribute of ['title', 'aria-label']) {
        expect(chip.attributes(attribute)).toContain(titles[index])
        expect(chip.attributes(attribute)).toContain(abstract.label)
      }
    }
    await chips[1].trigger('keydown.enter')
    expect(wrapper.emitted('open-source')).toEqual([[other]])
  })

  it('多篇论文会话中仅引用一篇也标注论文，缺标题时使用文件名', async () => {
    const conversation = conv([abstract])
    conversation.documentIds = ['p1', 'p2']
    wrapper = await mountPanel(conversation, { p1: '', p2: '论文乙' })
    const chip = wrapper.get('.source-chip')
    expect(chip.text()).toContain('p1.pdf')
    expect(chip.attributes('title')).toContain('p1.pdf')
    expect(chip.attributes('aria-label')).toContain('p1.pdf')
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
