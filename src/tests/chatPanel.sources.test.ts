import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import ChatPanel from '../components/ChatPanel.vue'
import type { Conversation } from '../stores/chat'
import { evidenceHref } from '../utils/sourceRef'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ default: {}, GlobalWorkerOptions: { workerSrc: '' } }))

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })

const conv = (sources: Conversation['messages'][number]['sources']): Conversation => ({
  id: 'c1', title: 't', documentIds: [], createdAt: 0,
  messages: [{ id: 'm1', role: 'assistant', content: '回答', timestamp: 1, sources }],
})

async function mountPanel(conversation: Conversation) {
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  return mount(ChatPanel, { props: { conversation }, global: { plugins: [pinia, router, ElementPlus] } })
}

describe('论文问答行内引用', () => {
  it('places the reasoning selector next to send and saves the selection', async () => {
    wrapper = await mountPanel(conv([]))
    const select = wrapper.get('button[aria-label="推理强度"]')
    expect(select.element.parentElement?.nextElementSibling?.classList.contains('send-button')).toBe(true)
    expect(select.text()).toContain('自动')
    await select.trigger('click')
    await wrapper.get('[data-mode="deep"]').trigger('click')
    expect(window.db.settings.set).toHaveBeenCalledWith('chat_reasoning_mode', 'deep')
  })


  it('历史回答只展示最相关的行内引用，保留原文跳转与复制', async () => {
    const quote = 'Swap 3 Mugs requires memory.'
    const best = `[p10](${evidenceHref('p2', 9, undefined, quote)})`
    const other = `[p10](${evidenceHref('p1', 9, undefined, 'Other experiments.')})`
    const conversation = conv([{ label: 'Evaluation · 第 10 页', documentId: 'p1', startPage: 9 }])
    const content = `Swap 3 Mugs${other}${best}${other}。`
    conversation.messages[0].content = content
    wrapper = await mountPanel(conversation)
    expect(wrapper.find('.msg-sources').exists()).toBe(false)
    expect(wrapper.get('.markdown-body').text()).toBe('Swap 3 Mugsp10。')
    expect(wrapper.getComponent({ name: 'ChatCopyButton' }).props('content')).toBe(`Swap 3 Mugs${best}。`)
    expect(conversation.messages[0].content).toBe(content)
    await wrapper.get('a.paper-source').trigger('click')
    expect(wrapper.emitted('open-source')).toEqual([[{ label: 'p10', documentId: 'p2', startPage: 9, endPage: 9, quote }]])
  })

  it('没有行内引用时也不列出检索页码', async () => {
    wrapper = await mountPanel(conv([{ label: '旧来源 · 第 1 页' }]))
    expect(wrapper.text()).not.toContain('旧来源')
    expect(wrapper.find('.copy-answer').exists()).toBe(true)
  })
})

it('distinguishes equal page numbers by original paper and keeps navigation intact', async () => {
  const conversation = conv([])
  const message = conversation.messages[0]
  message.context = JSON.stringify({ kind: 'paper-qa', documentIds: ['a', 'b'] })
  message.content = `A [p1](${evidenceHref('a', 0, undefined, 'First result.')})。B [p1](${evidenceHref('b', 0, undefined, 'Second result.')})。`
  wrapper = await mountPanel(conversation)
  await vi.waitFor(() => expect(wrapper!.findAll('.paper-source').map(link => link.text())).toEqual(['论文 1 · p1', '论文 2 · p1']))
  await wrapper.findAll('.paper-source')[1].trigger('click')
  expect(wrapper.emitted('open-source')![0][0]).toMatchObject({ documentId: 'b', startPage: 0, quote: 'Second result.' })
})
