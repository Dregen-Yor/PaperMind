import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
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
  session: null, sessions: [], pages: [], selectedPageId: '', busy: false,
  error: '', streamedText: '', canAsk: true, modelName: 'Model A',
}

describe('web QA panel', () => {
  it('lets a starter question fill the composer without sending until confirmed', async () => {
    const wrapper = mount(WebQaPanel, { props: defaults })
    await wrapper.findAll('.starter-question')[0].trigger('click')
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('请概括这篇网页的核心观点和主要结论。')
    expect(wrapper.emitted('send')).toBeUndefined()
    await wrapper.get('[aria-label="发送消息"]').trigger('click')
    expect(wrapper.emitted('send')).toEqual([['请概括这篇网页的核心观点和主要结论。']])
  })

  it('shows live page record counts and emits history selection', async () => {
    const wrapper = mount(WebQaPanel, { props: {
      ...defaults,
      pages: [{ id: 'page-1', title: '保存的文章', entryUrl: 'https://example.org',
        lastFinalUrl: 'https://example.org/final', createdAt: 1, lastOpenedAt: 2,
        sessionCount: 2, summaryCount: 3 }],
      selectedPageId: 'page-1',
    } })
    expect(wrapper.text()).toContain('2 个问答会话 · 3 个摘要 · 最近打开')
    await wrapper.get('[data-action="history-page"]').setValue('page-1')
    expect(wrapper.emitted('select-page')).toEqual([['page-1']])
  })

  it('shows the saved fingerprint, read time and URL for the question', () => {
    const wrapper = mount(WebQaPanel, { props: {
      ...defaults, session, sessions: [session], error: '本次问答读取失败',
    } })
    expect(wrapper.get('.msg-source').text()).toBe('来源指纹 ' + 'a'.repeat(64))
    expect(wrapper.get('.question-source').text()).toContain('读取于')
    expect(wrapper.get('.question-source').text()).toContain('https://example.org/final')
    expect(wrapper.text()).toContain('旧回答')
    expect(wrapper.get('[role="alert"]').text()).toBe('本次问答读取失败')
  })

  it('uses the approved disclosure and makes no cookie claim', () => {
    const wrapper = mount(WebQaPanel, { props: defaults })
    expect(wrapper.text()).toContain('PaperMind 将读取当前网页内容并发送给所选模型服务。网页本身不会保存，问答或摘要结果会保存在本机。')
    expect(wrapper.text()).not.toContain('Cookie')
  })
  it('keeps newly edited text when an earlier submission finishes', async () => {
    const view = mount(WebQaPanel, { props: defaults })
    await view.get('textarea').setValue('first question')
    const clear = view.vm.submittedDraft()
    await view.get('textarea').setValue('my next question')
    clear()
    expect(view.get('textarea').element.value).toBe('my next question')
  })
})
