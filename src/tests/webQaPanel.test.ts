import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import WebQaPanel from '../components/WebQaPanel.vue'
import type { LiveWebQaSavedSession } from '../types/webQa'

const session: LiveWebQaSavedSession = {
  id: 's1', pageId: 'page-1', createdAt: 1, updatedAt: 2, firstQuestion: '旧问题',
  messages: [
    { id: 'q1', sessionId: 's1', role: 'user', content: '旧问题', status: 'completed', error: '',
      modelId: 'model', createdAt: 1, sourceUrl: 'https://example.org/final', sourceTitle: '旧页',
      sourceHash: 'a'.repeat(64), sourceReadAt: 1700000000000 },
    { id: 'a1', sessionId: 's1', role: 'assistant', content: '旧回答', status: 'completed', error: '',
      modelId: 'model', createdAt: 2 },
  ],
}

const defaults = {
  session: null, selectedPageId: '', busy: false,
  error: '', streamedText: '', canAsk: true, modelName: 'Model A',
}

describe('web QA panel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('restores separate drafts for two sessions and each page’s new conversation', async () => {
    const other = { ...session, id: 's2', firstQuestion: '另一段对话' }
    const props = { ...defaults, selectedPageId: session.pageId }
    const view = mount(WebQaPanel, { props })
    const input = view.get('textarea')
    await input.setValue('第一页的新对话')
    await view.setProps({ session })
    expect(input.element.value).toBe('')
    await input.setValue('历史会话一')
    await view.setProps({ session: other })
    expect(input.element.value).toBe('')
    await input.setValue('历史会话二')
    await view.setProps({ session: null })
    expect(input.element.value).toBe('第一页的新对话')
    await view.setProps({ selectedPageId: 'page-2' })
    expect(input.element.value).toBe('')
    await input.setValue('第二页的新对话')
    await view.setProps({ selectedPageId: session.pageId, session })
    expect(input.element.value).toBe('历史会话一')
    await view.setProps({ session: other })
    expect(input.element.value).toBe('历史会话二')
    view.unmount()

    const returned = mount(WebQaPanel, { props: { ...props, selectedPageId: 'page-2' } })
    expect(returned.get('textarea').element.value).toBe('第二页的新对话')
    returned.unmount()
  })

  it('lets a starter question fill the composer without sending until confirmed', async () => {
    const wrapper = mount(WebQaPanel, { props: defaults })
    expect(wrapper.find('.starter-question').exists()).toBe(false)
    await wrapper.get('[aria-label="快捷问题"]').trigger('click')
    await wrapper.findAll('.starter-question')[0].trigger('click')
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('请概括这篇网页的核心观点和主要结论。')
    expect(wrapper.emitted('send')).toBeUndefined()
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    expect(wrapper.emitted('send')).toEqual([['请概括这篇网页的核心观点和主要结论。']])
  })

  it('appends a preset question without discarding an in-progress follow-up', async () => {
    const wrapper = mount(WebQaPanel, { props: { ...defaults, selectedPageId: session.pageId, session } })
    const input = wrapper.get('textarea')
    await input.setValue('请用中文回答。')
    await wrapper.get('[aria-label="快捷问题"]').trigger('click')
    await wrapper.get('.starter-question').trigger('click')
    expect(input.element.value).toBe('请用中文回答。\n请概括这篇网页的核心观点和主要结论。')
    expect(wrapper.emitted('send')).toBeUndefined()
  })

  it('shows one assistant avatar for the streaming placeholder and answer', async () => {
    const streaming = {
      ...session,
      messages: [session.messages[0], { ...session.messages[1], status: 'streaming' as const, content: '' }],
    }
    const wrapper = mount(WebQaPanel, { props: { ...defaults, busy: true, session: streaming } })
    expect(wrapper.get('img[alt="你"]').attributes('src')).toBeTruthy()
    expect(wrapper.findAll('img[alt="PaperMind"]')).toHaveLength(1)
    expect(wrapper.find('.typing').exists()).toBe(true)
    await wrapper.setProps({ streamedText: '正在回答' })
    expect(wrapper.findAll('img[alt="PaperMind"]')).toHaveLength(1)
    expect(wrapper.get('.is-streaming').text()).toBe('正在回答')
    expect(wrapper.find('.typing').exists()).toBe(false)
    await wrapper.setProps({ busy: false, session, streamedText: '' })
    expect(wrapper.get('.assistant .msg-content').text()).toBe('旧回答')
    expect(wrapper.findAll('img[alt="PaperMind"]')).toHaveLength(1)
  })

  it('opens each turn’s saved source instead of the most recent source', async () => {
    const messages = [...session.messages, { ...session.messages[0], id: 'q2', sourceUrl: 'https://example.org/updated' },
      { ...session.messages[1], id: 'a2' }]
    const wrapper = mount(WebQaPanel, { props: { ...defaults, session: { ...session, messages } } })
    const sources = wrapper.findAll('.turn-source')
    expect(sources).toHaveLength(2)
    for (const source of sources) {
      expect(source.attributes('open')).toBeUndefined()
      await source.get('summary').trigger('click')
      await source.get('button').trigger('click')
    }
    expect(wrapper.emitted('open-source')).toEqual([['https://example.org/final'], ['https://example.org/updated']])
  })

  it('shows the saved fingerprint, read time and URL for the question', () => {
    const wrapper = mount(WebQaPanel, { props: {
      ...defaults, session, error: '本次问答读取失败',
    } })
    expect(wrapper.get('.msg-source p').text()).toBe('a'.repeat(64))
    expect(wrapper.get('.question-source').text()).toContain('读取于')
    expect(wrapper.get('.question-source').text()).toContain('https://example.org/final')
    expect(wrapper.text()).toContain('旧回答')
    expect(wrapper.get('[role="alert"]').text()).toBe('本次问答读取失败')
  })

  it('makes model disclosure available before the first send without permanent instructions', async () => {
    const wrapper = mount(WebQaPanel, { props: defaults })
    expect(wrapper.find('.privacy-note').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/读到这里|先在左侧|Shift \+ Enter/)
    await wrapper.get('[aria-label="模型与数据说明"]').trigger('click')
    expect(wrapper.text()).toContain('当前网页内容、问题和本次对话记录会发送给所选模型服务')
    expect(wrapper.text()).toContain('本机保留网页记录、问答、摘要及其引用图片，不保存网页正文')
    expect(wrapper.text()).not.toContain('Cookie')
  })
  it('keeps newly edited text when an earlier submission finishes', async () => {
    const view = mount(WebQaPanel, { props: defaults })
    await view.get('textarea').setValue('first question')
    const submitted = view.vm.submittedDraft('first question')!
    await view.get('textarea').setValue('my next question')
    await view.get('textarea').setValue('first question')
    submitted.consume()
    await view.vm.$nextTick()
    expect(view.get('textarea').element.value).toBe('first question')
  })
})
