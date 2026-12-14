import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'
import ElementPlus from 'element-plus'
import ChatPanel from '../components/ChatPanel.vue'
import ChatSources from '../components/ChatSources.vue'
import WebQaPanel from '../components/WebQaPanel.vue'
import { useDocumentStore } from '../stores/document'
import { documentFromPaper } from './fixtures/localDocument'
import type { Conversation } from '../types/chat'
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: { workerSrc: '' } }))
let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); vi.restoreAllMocks() })

it('keeps all selected papers visible across knowledge bases, including missing records, and permits removal', async () => {
  const pinia = createPinia()
  useDocumentStore(pinia).documents = [documentFromPaper({ id: 'other', title: 'Other library paper', knowledgeBaseId: 'other-kb', authors: [], abstract: '', year: 0, tags: [], status: 'unread', fileName: 'other.pdf', fileHash: '', addedAt: 1 })]
  wrapper = mount(ChatSources, { props: { activeKbId: 'empty', selectedDocumentIds: ['other', 'missing'], activeConvId: '' }, global: { plugins: [pinia, ElementPlus], stubs: { RouterLink: true } } })
  const selected = wrapper.get('[aria-label="已选论文"]')
  expect(selected.text()).toContain('Other library paper')
  expect(selected.text()).toContain('论文记录已缺失')
  await selected.get('[aria-label="移除论文 missing"]').trigger('click')
  expect(wrapper.emitted('toggle-paper')?.[0]).toEqual(['missing'])

  await wrapper.setProps({ activeKbId: 'other-kb', selectedDocumentIds: ['other'] })
  expect(wrapper.find('[aria-label="已选论文"]').exists()).toBe(false)
  expect(wrapper.get('.pli-title').text()).toBe('Other library paper')
  expect((wrapper.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true)
})

it('does not drag the reader down when streaming while they scroll through history', async () => {
  const conversation: Conversation = { id: 'one', title: '', documentIds: [], createdAt: 0, messages: [{ id: 'a', role: 'assistant', content: 'initial', timestamp: 0, runStatus: 'streaming' }] }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  wrapper = mount(ChatPanel, { props: { conversation }, global: { plugins: [createPinia(), router, ElementPlus] } })
  await flushPromises()
  const scroll = wrapper.get('.chat-messages').element as HTMLElement
  Object.defineProperties(scroll, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 } })
  scroll.scrollTop = 100
  await wrapper.get('.chat-messages').trigger('scroll')
  await wrapper.setProps({ conversation: { ...conversation, messages: [{ ...conversation.messages[0], content: 'more output' }] } })
  await flushPromises()
  expect(scroll.scrollTop).toBe(100)
  await wrapper.get('[aria-label="回到底部"]').trigger('click')
  expect(scroll.scrollTop).toBe(1000)
})

it('keeps starter questions and data details available without filling an empty paper chat', async () => {
  const conversation: Conversation = { id: 'one', title: '', documentIds: ['paper'], createdAt: 0, messages: [] }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  wrapper = mount(ChatPanel, {
    attachTo: document.body,
    props: { conversation },
    global: { plugins: [createPinia(), router, ElementPlus] },
  })
  expect(wrapper.get('.chat-messages').text()).toBe('')
  expect(wrapper.find('.starter-question').exists()).toBe(false)
  expect(wrapper.find('.privacy-note').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('Shift + Enter')

  await wrapper.get('textarea').setValue('请用中文回答。')
  const prompts = wrapper.get('[aria-label="快捷问题"]')
  await prompts.trigger('click')
  expect(prompts.attributes('aria-expanded')).toBe('true')
  await wrapper.get('.starter-question').trigger('click')
  expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('请用中文回答。\n这篇论文解决了什么问题？请概括它的核心贡献。')
  expect(prompts.attributes('aria-expanded')).toBe('false')
  expect(conversation.messages).toHaveLength(0)

  const privacy = wrapper.get('[aria-label="模型与数据说明"]')
  await privacy.trigger('click')
  const note = wrapper.get('.privacy-note')
  expect(note.text()).toContain('发送给模型服务')
  expect(note.text()).toContain('JEV')
  await note.trigger('keydown.esc')
  expect(wrapper.find('.privacy-note').exists()).toBe(false)
  expect(document.activeElement).toBe(privacy.element)
})

describe('web question keyboard', () => {
  it('uses Enter to send but protects Shift+Enter and IME composition', async () => {
    wrapper = mount(WebQaPanel, {
      props: { session: null, busy: false, error: '', streamedText: '', canAsk: true, modelName: '' },
      global: { plugins: [createPinia()] },
    })
    const input = wrapper.get('textarea')
    await input.setValue('question')
    await input.trigger('keydown', { key: 'Enter', shiftKey: true })
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(wrapper.emitted('send')).toBeUndefined()
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('send')).toEqual([['question']])
    expect(input.attributes('aria-description')).toContain('Shift + Enter 换行')
  })
})
