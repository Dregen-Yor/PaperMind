import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ default: {}, GlobalWorkerOptions: { workerSrc: '' } }))

vi.mock('../utils/transformersEmbedder', () => ({
  createTransformersEmbedder: vi.fn().mockRejectedValue(new Error('测试不加载向量模型')),
}))

import { useChatStore } from '../stores/chat'

const mockDb = () => (globalThis as any).mockDb

function sseResponse(content: string) {
  const payload = `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
  return {
    ok: true,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload))
        controller.close()
      },
    }),
  }
}

describe('普通消息发送（无 /abstract 命令）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useChatStore().chatProfile.apiKey = 'test'
    mockDb().chat.listConversations.mockResolvedValue([])
    mockDb().chat.addMessage.mockClear()
    mockDb().settings.get.mockResolvedValue(null)
    mockDb().index.list.mockResolvedValue([])
    mockDb().document.readPdfSource.mockClear()
    mockDb().paperAbstract.get.mockClear()
  })

  it('输入 /abstract 按普通对话发送，不读取 PDF 或触发论文摘要', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse('普通回复'))
    global.fetch = fetchMock as any
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test-key', model: 'test-model' })
    const conv = await store.newConversation('t', [])

    await store.sendMessage(conv.id, '/abstract')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(window.db.document.readPdfSource).not.toHaveBeenCalled()
    expect(window.db.paperAbstract.get).not.toHaveBeenCalled()
    expect(conv.messages.at(-1)?.content).toBe('普通回复')
  })

  it.each([
    ['user', 'paperIds'],
    ['assistant', 'documentIds'],
  ])('拦截 %s 消息上的旧摘要恢复状态，不改写历史或发起问答', async (role, field) => {
    global.fetch = vi.fn(async () => sseResponse('普通回复')) as unknown as typeof fetch
    const store = useChatStore()
    const conv = await store.newConversation('t', [])
    const state = JSON.stringify({ kind: 'docling-abstract', [field]: ['p'], index: 0, previous: '摘要恢复数据' })
    conv.messages.push(
      { id: 'u', role: 'user', content: '/abstract', context: role === 'user' ? state : '', timestamp: 1 },
      { id: 'a', role: 'assistant', content: '旧摘要', context: role === 'assistant' ? state : '', truncated: true, timestamp: 2 },
    )
    vi.mocked(window.db.chat.updateMessage).mockClear()
    for (const action of ['retryMessage', 'continueMessage'] as const) {
      await expect(store[action](conv.id, 'a')).rejects.toThrow(/PDF 阅读器.*论文摘要/)
    }
    await expect(store.sendMessage(conv.id, '/abstract', state)).rejects.toThrow('论文摘要')
    expect(conv.messages).toHaveLength(2)
    expect(fetch).not.toHaveBeenCalled()
    expect(window.db.chat.updateMessage).not.toHaveBeenCalled()
    expect(conv.messages[1]).toMatchObject({ content: '旧摘要', truncated: true })

    await store.sendMessage(conv.id, '下一问', '普通划选原文')
    const body = String(vi.mocked(fetch).mock.calls.at(-1)![1]!.body)
    expect(body).toContain('普通划选原文')
    expect(body).not.toMatch(/docling-abstract|摘要恢复数据/)
  })
})
