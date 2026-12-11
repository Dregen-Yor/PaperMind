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
    mockDb().chat.listConversations.mockResolvedValue([])
    mockDb().chat.addMessage.mockClear()
    mockDb().settings.get.mockResolvedValue(null)
    mockDb().index.list.mockResolvedValue([])
    mockDb().documentSummary.parse.mockClear()
    mockDb().docling.convert.mockClear()
  })

  it('输入 /abstract 按普通对话发送，不触发论文摘要或 Docling 解析', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse('普通回复'))
    global.fetch = fetchMock as any
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfileId, { apiKey: 'test-key', model: 'test-model' })
    const conv = await store.newConversation('t', [])

    await store.sendMessage(conv.id, '/abstract')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockDb().documentSummary.parse).not.toHaveBeenCalled()
    expect(mockDb().docling.convert).not.toHaveBeenCalled()
    expect(conv.messages.at(-1)?.content).toBe('普通回复')
  })
})
