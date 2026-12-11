vi.mock('../utils/pdfDocument', () => ({ extractPdfDocument: vi.fn(async () => (await import('./fixtures/ek5')).ek5Doc) }))
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { isProxy } from 'vue'
import { evidenceHref } from '../utils/sourceRef'

// pageIndex.ts (imported by chat.ts) pulls in pdfjs-dist which needs DOMMatrix — mock it in Node
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  default: {},
  GlobalWorkerOptions: { workerSrc: '' },
}))
vi.mock('../utils/visualSummaryPdf', () => ({
  renderSummaryPdf: vi.fn().mockResolvedValue([{ page: 0, width: 10, height: 10, data: 'data:image/png;base64,aGVsbG8=' }]),
}))

import { useChatStore, CAPPED_MAX_TOKENS_DEFAULT } from '../stores/chat'
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn() }))

// 段落管线整篇替换了平面索引：extractPages 给出确定的页面文本（含标题行与小节），
// 让切段、卡片与落盘都用真实实现跑
vi.mock('../utils/pageIndex', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/pageIndex')>()),
  extractPages: async () => ['Abstract\nA short abstract.', 'Methods\nWe use BM25.'],
}))

import { createTransformersEmbedder } from '../utils/transformersEmbedder'

/** 生成阶段走流式（#6）：回答请求按 OpenAI 兼容 SSE 返回。 */
const sse = (chunks: string[], finishReason = 'stop') => {
  const body = chunks.map(c => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join('')
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`
    + 'data: [DONE]\n\n'
  return { ok: true, status: 200, body: new Response(body).body }
}
describe('useChatStore', () => {
  beforeEach(() => {
    vi.mocked(window.db.document.readPdfSource).mockResolvedValue('PDF')
    vi.mocked(window.db.document.list).mockResolvedValue([])
    setActivePinia(createPinia())
    ;(globalThis as any).mockDb.chat.listConversations.mockResolvedValue([])
    ;(globalThis as any).mockDb.settings.get.mockResolvedValue(null)
    ;(globalThis as any).mockDb.index.list.mockResolvedValue([])
  })

  it('init loads conversations and default profile', async () => {
    const store = useChatStore()
    await store.init()
    expect(store.conversations).toHaveLength(0)
    expect(store.profiles).toHaveLength(1)
    expect(store.chatProfile.provider).toBe('openai')
    expect(store.loaded).toBe(true)
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })

  it('init restores saved profiles list', async () => {
    const savedProfiles = [
      { id: 'p1', name: 'Ollama', provider: 'ollama', model: 'llama3',
        apiKey: '', baseUrl: 'http://localhost:11434', temperature: 0.5,
        maxTokens: 1024, topK: 0, systemPrompt: '' },
    ]
    ;(globalThis as any).mockDb.settings.get.mockImplementation((key: string) => {
      if (key === 'llm_profiles') return Promise.resolve(savedProfiles)
      if (key === 'llm_profile_chat') return Promise.resolve('p1')
      if (key === 'llm_profile_index') return Promise.resolve('p1')
      return Promise.resolve(null)
    })
    const store = useChatStore()
    await store.init()
    expect(store.chatProfile.provider).toBe('ollama')
    expect(store.chatProfile.model).toBe('llama3')
  })

  it('newConversation creates and prepends to list', async () => {
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('Test', ['p1'])
    expect(store.conversations).toHaveLength(1)
    expect(conv.title).toBe('Test')
    expect(conv.documentIds).toEqual(['p1'])
    expect(conv.messages).toHaveLength(0)
  })

  it('addMessage appends to conversation', async () => {
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('Chat', [])
    await store.addMessage(conv.id, 'user', 'Hello')
    expect(conv.messages).toHaveLength(1)
    expect(conv.messages[0].role).toBe('user')
    expect(conv.messages[0].content).toBe('Hello')
  })

  it('autoTitleConversation names an untitled conversation from its first exchange', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ choices: [{ message: { content: 'DeepSeek-R1 推理能力分析' } }] }),
    }) as any
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('新对话', [])
    await store.addMessage(conv.id, 'user', 'DeepSeek R1 的推理能力有什么特点？')
    await store.addMessage(conv.id, 'assistant', '它通过强化学习提升了复杂推理表现。')

    await store.autoTitleConversation(conv.id)

    expect(conv.title).toBe('DeepSeek-R1 推理能力分析')
    expect((globalThis as any).mockDb.chat.updateConversation).toHaveBeenCalledWith(
      conv.id,
      { title: 'DeepSeek-R1 推理能力分析' },
    )
  })

  it('removeConversation deletes from list', async () => {
    const store = useChatStore()
    await store.init()
    const conv = await store.newConversation('Del', [])
    await store.removeConversation(conv.id)
    expect(store.conversations).toHaveLength(0)
  })

  it('updateProfile persists to settings', async () => {
    const store = useChatStore()
    await store.init()
    const id = store.chatProfile.id
    await store.updateProfile(id, { temperature: 1.5, model: 'gpt-4' })
    expect(store.chatProfile.temperature).toBe(1.5)
    expect(store.chatProfile.model).toBe('gpt-4')
    expect((globalThis as any).mockDb.settings.set).toHaveBeenCalledWith(
      'llm_profiles',
      expect.arrayContaining([expect.objectContaining({ temperature: 1.5 })]),
    )

    const profileWrite = (globalThis as any).mockDb.settings.set.mock.calls
      .find(([key]: [string]) => key === 'llm_profiles')
    expect(isProxy(profileWrite[1])).toBe(false)
    expect(profileWrite[1].every((profile: unknown) => !isProxy(profile))).toBe(true)
  })

  it('sendMessage throws for unknown conversation', async () => {
    const store = useChatStore()
    await store.init()
    await expect(store.sendMessage('nonexistent', 'hi')).rejects.toThrow('Conversation not found')
  })

  it('sendMessage calls LLM and appends both messages', async () => {
    global.fetch = vi.fn().mockResolvedValue(sse(['Answer'])) as any
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'sk-test' })
    const conv = await store.newConversation('Chat', [])
    const reply = await store.sendMessage(conv.id, 'Question')
    expect(reply).toBe('Answer')
    expect(conv.messages).toHaveLength(2)
    expect(conv.messages[1].role).toBe('assistant')
  })

  it('uses SAG2 for paper questions and rewrites only after the first turn', async () => {
    const requests = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (body.stream) return sse(['Answer'])
      const prompt: string = body.messages.at(-1).content
      const content = prompt.startsWith('Based on the following conversation')
        ? 'How did the lasers perform?'
        : prompt.startsWith('Expand the question')
          ? '["lasers","method","激光"]'
          : '{"selectedIds":["p1-0"],"sufficient":true,"bridgeTerms":[]}'
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }
    })
    global.fetch = requests as unknown as typeof fetch
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'sk-test' })
    const conv = await store.newConversation('test', ['paper-1'])

    expect(await store.sendMessage(conv.id, '论文用了什么方法？')).toBe('Answer')
    expect(requests).toHaveBeenCalledTimes(3)
    expect(conv.messages.at(-1)?.sources).toEqual([
      expect.objectContaining({ documentId: 'paper-1', startPage: 1, endPage: 1 }),
    ])

    requests.mockClear()
    expect(await store.sendMessage(conv.id, '结果如何？')).toBe('Answer')
    expect(requests).toHaveBeenCalledTimes(4)
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })

  it('persists checked sentence citations and merges new sources on continuation', async () => {
    const firstLink = `[p2](${evidenceHref('paper-1', 1, undefined, 'Lasers succeed.')})`
    const nextLink = `[p1](${evidenceHref('paper-1', 0, undefined, 'Our method uses lasers.')})`
    let continuing = false
    const requests = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (body.stream) return continuing
        ? sse(['\n\nMethod [S4]', '[S900]. [fake](paper-source:other:1)'])
        : sse(['Result [S', '2].'], 'length')
      const prompt: string = body.messages.at(-1).content
      const content = prompt.startsWith('Based on the following conversation')
        ? 'How did the lasers perform?'
        : prompt.startsWith('Expand the question')
          ? '["lasers","method","激光"]'
          : JSON.stringify({ selectedIds: continuing ? ['p0-0', 'p1-0'] : ['p1-0'], sufficient: true, bridgeTerms: [] })
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }
    })
    global.fetch = requests as unknown as typeof fetch
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'sk-test' })
    const conv = await store.newConversation('test', ['paper-1'])

    expect(await store.sendMessage(conv.id, 'What did the lasers achieve?')).toBe(`Result ${firstLink}.`)
    const target = conv.messages.at(-1)!
    expect(target.truncated).toBe(true)
    continuing = true
    await store.continueMessage(conv.id, target.id)
    expect(target.content.trimEnd()).toBe(`Result ${firstLink}.\n\nMethod ${nextLink}.`)
    expect(target.sources?.map(ref => [ref.documentId, ref.startPage])).toEqual([['paper-1', 1], ['paper-1', 0]])
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(target.id, expect.objectContaining({
      content: target.content, sources: target.sources, truncated: false, runStatus: 'completed',
    }))
  })

  it('/abstract summarizes parsed materials with one current-model request', async () => {
    vi.mocked(window.db.docling.convert).mockClear()
    vi.mocked(window.db.document.get).mockResolvedValue({
      id: 'paper-1', type: 'pdf', title: 'Attention Is All You Need', creators: [], description: '', year: 2017,
      tags: [], status: 'unread', sourceName: 'paper.pdf', sourceHash: '', sourceSize: 3, addedAt: 1, updatedAt: 1, knowledgeBaseId: 'default',
    })
    vi.mocked(window.db.documentSummary.parse).mockResolvedValue({ kind: 'paper', sourceId: 'paper-1', title: 'Attention Is All You Need', sourceHash: 'hash', parserKey: 'docling-v1', document: { version: 1, warnings: [], items: [{ id: 'text-1', kind: 'text', text: 'The transformer uses attention.', caption: '', pages: [0], regions: [], images: [] }] } })
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'A transformer paper summary.' }, finish_reason: 'stop' }] }) })
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'test-key', model: 'deepseek-flash' })
    const conv = await store.newConversation('Summary', ['paper-1'])
    expect(await store.sendMessage(conv.id, '/abstract')).toBe('A transformer paper summary.')
    expect(conv.messages[1].sources).toEqual([{ label: 'Attention Is All You Need', documentId: 'paper-1' }])
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(window.db.documentSummary.parse).toHaveBeenCalledWith('paper', 'paper-1')
    expect(vi.mocked(global.fetch).mock.calls[0][0]).toContain('/chat/completions')
    const request = JSON.parse(String(vi.mocked(global.fetch).mock.calls[0][1]?.body))
    expect(request.messages[1].content).toContain('The transformer uses attention.')
  })

  it('/abstract requires a selected paper', async () => {
    const store = useChatStore()
    await store.init()
    await store.setAbstractToken('hf-test')
    const conv = await store.newConversation('Summary', [])

    await expect(store.sendMessage(conv.id, '/abstract'))
      .rejects.toThrow('请先在当前对话中选择至少一篇论文')
  })

  it('sendMessage rejects with a readable error when the LLM returns non-200', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: () => Promise.resolve({ error: { message: 'Invalid API key' } }),
    }) as any
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'sk-bad' })
    const conv = await store.newConversation('Chat', [])

    await expect(store.sendMessage(conv.id, 'hi'))
      .rejects.toThrow(/LLM 请求失败 \(401\).*Invalid API key/)
  })

  it('anthropic provider calls the Messages API and parses content[0].text', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      body: new Response(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Bonjour' } })}\n\n`
        + `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`
        + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ).body,
    }) as any
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, {
      provider: 'anthropic',
      model: 'claude-3-5-sonnet',
      apiKey: 'sk-ant-1',
      baseUrl: 'https://api.anthropic.com',
    })
    const conv = await store.newConversation('Chat', [])
    const reply = await store.sendMessage(conv.id, 'hello')
    expect(reply).toBe('Bonjour')

    const [url, init] = (global.fetch as any).mock.calls[0]
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(init.headers).toMatchObject({ 'x-api-key': 'sk-ant-1', 'anthropic-version': '2023-06-01' })
    const body = JSON.parse(init.body)
    expect(body.model).toBe('claude-3-5-sonnet')
    // 默认「不限制」，而 Messages API 的 max_tokens 必填，故发兜底上限
    expect(body.max_tokens).toBe(CAPPED_MAX_TOKENS_DEFAULT)
    expect(body.messages.every((m: any) => m.role !== 'system')).toBe(true)
    expect(body.system).toContain('学术论文阅读助手')
  })
})
