import { settingsOpen } from '../composables/useSettingsWindow'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { reactive } from 'vue'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus, { ElMessage } from 'element-plus'
import ChatPanel from '../components/ChatPanel.vue'
import { useChatStore, type Conversation } from '../stores/chat'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ default: {}, GlobalWorkerOptions: { workerSrc: '' } }))

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })

const failedConv = (): Conversation => ({
  id: 'c1', title: 't', documentIds: [], createdAt: 0,
  messages: [
    { id: 'm1', role: 'user', content: '你好', timestamp: 1 },
    { id: 'm2', role: 'assistant', content: '', timestamp: 2, error: 'LLM 请求失败 (401)：缺少 API Key' },
  ],
})

/** 尚无失败卡的会话：用于观察「store 完全没落卡」时的兜底反馈。 */
const healthyConv = (): Conversation => ({
  id: 'c1', title: 't', documentIds: [], createdAt: 0,
  messages: [{ id: 'm1', role: 'user', content: '你好', timestamp: 1 }],
})

const makeRouter = () => createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', component: { template: '<div />' } },
    { path: '/settings', component: { template: '<div />' } },
  ],
})

/** 挂载 ChatPanel；onError 接管 app.config.errorHandler，用于捕获逃逸出事件处理器的错误。 */
async function mountPanel(conversation: Conversation, onError?: (error: unknown) => void) {
  const pinia = createPinia()
  const chatStore = useChatStore(pinia)
  const router = makeRouter()
  await router.push('/')
  wrapper = mount(ChatPanel, {
    props: { conversation },
    global: {
      plugins: [pinia, router, ElementPlus],
      ...(onError ? { config: { errorHandler: (error: unknown) => onError(error) } } : {}),
    },
  })
  return { chatStore, router }
}

/** 走真实 composer：写入输入框后点发送按钮。 */
async function submit(text: string) {
  await wrapper!.find('textarea').setValue(text)
  await wrapper!.find('.send-btn').trigger('click')
  await flushPromises()
}

const retryButton = () => wrapper!.findAll('button').find(b => b.text() === '重试')!

describe('ChatPanel 失败卡（#2）', () => {
  it('保留旧版摘要正文并引导至阅读器，后续普通 /abstract 消息仍可重试和继续', async () => {
    const conversation = failedConv()
    const context = JSON.stringify({ kind: 'docling-abstract', paperIds: ['p'], index: 0, previous: '恢复状态' })
    conversation.messages = [
      { id: 'u1', role: 'user', content: '/abstract', timestamp: 1, context },
      { id: 'a1', role: 'assistant', content: '截断的旧摘要', timestamp: 2, truncated: true },
      { id: 'u2', role: 'user', content: '/abstract', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: '失败的旧摘要', timestamp: 4, context, error: '生成失败' },
      { id: 'u3', role: 'user', content: '/abstract', timestamp: 5 },
      { id: 'a3', role: 'assistant', content: '中断的旧摘要', timestamp: 6, context, runStatus: 'interrupted' },
      { id: 'u4', role: 'user', content: '/abstract', timestamp: 7, context: '{"kind":"example"}' },
      { id: 'a4', role: 'assistant', content: '普通回复', timestamp: 8, runStatus: 'cancelled' },
    ]
    await mountPanel(conversation)
    const answers = wrapper!.findAll('.message.assistant')
    for (const answer of answers.slice(0, 3)) {
      expect(answer.get('.msg-content').text()).toContain('旧摘要')
      expect(answer.text()).toMatch(/PDF 阅读器.*论文摘要/)
      expect(answer.findAll('button')).toHaveLength(0)
    }
    expect(answers[3].text()).toContain('继续')
    expect(answers[3].text()).toContain('重试')
    expect(wrapper!.text()).not.toContain('恢复状态')
  })

  it('重试前发现原论文已删除时显示提示', async () => {
    const { chatStore } = await mountPanel(failedConv())
    const toast = vi.spyOn(ElMessage, 'error')
    vi.spyOn(chatStore, 'retryMessage').mockRejectedValue(new Error('原论文已删除'))
    await retryButton().trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('原论文已删除')
  })

  it('续写旧回答时在原消息内显示索引进度，停止后保留已有正文', async () => {
    const conversation = reactive(healthyConv())
    conversation.documentIds = ['paper']
    conversation.messages.push(
      { id: 'm2', role: 'assistant', content: '前半段', timestamp: 2, runStatus: 'preparing' },
      { id: 'm3', role: 'user', content: '另一个问题', timestamp: 3 },
      { id: 'm4', role: 'assistant', content: '另一条回答', timestamp: 4, runStatus: 'completed' },
    )
    const { chatStore } = await mountPanel(conversation)
    chatStore.indexingPapers.add('paper')
    await flushPromises()
    const answers = wrapper!.findAll('.message.assistant')
    expect(answers).toHaveLength(2)
    expect(answers[0].get('.msg-content').text()).toContain('前半段')
    expect(answers[0].get('.typing').attributes('aria-label')).toBe('正在准备论文索引…')
    expect(answers[0].get('.preparation-status').text()).toBe('正在准备论文索引…')
    expect(answers[1].find('.typing').exists()).toBe(false)

    chatStore.runProgress.set(conversation.id, { label: '正在分析证据', started: Date.now() - 4000 })
    await flushPromises()
    expect(answers[0].get('.preparation-status').text()).toContain('正在分析证据 · 4 秒')
    conversation.messages[1].runStatus = 'cancelled'
    await flushPromises()
    expect(wrapper!.find('.typing').exists()).toBe(false)
    expect(answers[0].text()).toContain('已停止，已保存部分回答')
  })

  it('shows Stop for a running answer and Continue for a saved partial answer', async () => {
    const conversation = reactive(healthyConv())
    conversation.messages.push({ id: 'm2', role: 'assistant', content: '前半段', timestamp: 2,
      runId: 'run-1', runStatus: 'streaming', streaming: true })
    const { chatStore } = await mountPanel(conversation)
    const stop = vi.spyOn(chatStore, 'stopConversationRun').mockResolvedValue(true)
    await wrapper!.find('[aria-label="停止生成"]').trigger('click')
    expect(stop).toHaveBeenCalledWith('c1')

    conversation.messages[1].runStatus = 'cancelled'
    conversation.messages[1].streaming = false
    await flushPromises()
    expect(wrapper!.text()).toContain('已停止')
    const continueRun = vi.spyOn(chatStore, 'continueMessage').mockResolvedValue()
    await wrapper!.find('[aria-label="继续部分回答"]').trigger('click')
    expect(continueRun).toHaveBeenCalledWith('c1', 'm2')
  })

  it('渲染失败卡，重试调用 store，打开设置浮窗并保留当前页面', async () => {
    const pinia = createPinia()
    const chatStore = useChatStore(pinia)
    const retry = vi.spyOn(chatStore, 'retryMessage').mockResolvedValue()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/settings', component: { template: '<div />' } },
      ],
    })
    await router.push('/')
    wrapper = mount(ChatPanel, {
      props: { conversation: failedConv() },
      global: { plugins: [pinia, router, ElementPlus] },
    })

    const card = wrapper.find('.msg-error')
    expect(card.exists()).toBe(true)
    expect(card.text()).toContain('LLM 请求失败 (401)')

    await wrapper.findAll('button').find(b => b.text() === '重试')!.trigger('click')
    await flushPromises()
    expect(retry).toHaveBeenCalledWith('c1', 'm2')

    await wrapper.findAll('button').find(b => b.text() === '打开设置')!.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
    expect(settingsOpen.value).toBe(true)
    settingsOpen.value = false
  })

  it('store 未落失败卡时用 toast 兜底提示原因', async () => {
    const conversation = healthyConv()
    const { chatStore } = await mountPanel(conversation)
    const toast = vi.spyOn(ElMessage, 'error')
    // 模拟 Conversation not found / 用户消息落库失败 / recordFailure 自身写库失败：
    // reject 且一条消息都没写进会话
    vi.spyOn(chatStore, 'sendMessage').mockRejectedValue(new Error('Conversation not found'))

    await submit('hi')

    expect(conversation.messages.some(m => m.role === 'assistant' && m.error)).toBe(false)
    expect(toast).toHaveBeenCalledWith('Conversation not found')
  })

  it('store 已落失败卡时不叠加 toast（卡即反馈）', async () => {
    const conversation = reactive(healthyConv())
    const { chatStore } = await mountPanel(conversation)
    const toast = vi.spyOn(ElMessage, 'error')
    vi.spyOn(chatStore, 'sendMessage').mockImplementation(async () => {
      conversation.messages.push({ id: 'm2', role: 'assistant', content: '', timestamp: 2, error: 'LLM 请求失败 (401)：缺少 API Key' })
      throw new Error('LLM 请求失败 (401)：缺少 API Key')
    })

    await submit('hi')

    expect(wrapper!.find('.msg-error').exists()).toBe(true)
    expect(toast).not.toHaveBeenCalled()
  })

  it('retry 失败不逃逸：错误由失败卡承载，不再抛给 Vue', async () => {
    const errors: unknown[] = []
    const { chatStore } = await mountPanel(failedConv(), error => errors.push(error))
    const retry = vi.spyOn(chatStore, 'retryMessage').mockRejectedValue(new Error('again'))

    await retryButton().trigger('click')
    await flushPromises()

    expect(retry).toHaveBeenCalledWith('c1', 'm2')
    expect(errors).toEqual([])

    // 失败后组件仍可交互：retrying 已复位，重试按钮可再次触发
    await retryButton().trigger('click')
    await flushPromises()
    expect(retry).toHaveBeenCalledTimes(2)
  })
})
