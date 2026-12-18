vi.mock('../utils/pdfAnalysisExtractor', () => ({
  extractPdfAnalysis: vi.fn(async source => (await import('./fixtures/pdfAnalysis')).analysisFromExtractedPdf(source, (await import('./fixtures/ek5')).ek5Doc)),
}))
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { isProxy } from 'vue'
import { evidenceHref } from '../utils/sourceRef'
import { DEFAULT_SAG2_DECISION_CONFIG, SAG2_DECISION_CONFIG_KEY } from '../utils/sag2/decisionConfig'

// pdfjs-dist requires DOMMatrix in Node.
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  default: {},
  GlobalWorkerOptions: { workerSrc: '' },
}))
vi.mock('../utils/visualSummaryPdf', () => ({
  renderSummaryPdf: vi.fn().mockResolvedValue([{ page: 0, width: 10, height: 10, data: 'data:image/png;base64,aGVsbG8=' }]),
}))

import { useChatStore, CAPPED_MAX_TOKENS_DEFAULT } from '../stores/chat'
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn() }))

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

  it('persists the selected reasoning mode and scopes native controls to the answer call', async () => {
    const store = useChatStore()
    vi.mocked(window.db.settings.get).mockImplementation(async key => key === 'chat_reasoning_mode' ? 'deep' : null)
    await store.init()
    expect(store.reasoningMode).toBe('deep')
    await store.setReasoningMode('fast')
    expect(window.db.settings.set).toHaveBeenCalledWith('chat_reasoning_mode', 'fast')
    const profile = { ...store.chatProfile, provider: 'openai' as const, apiKey: 'test',
      baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' }
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'answer' } }] })))
    try {
      for (const mode of ['fast', 'auto', 'deep', undefined] as const) {
        await store.requestCompletion([{ role: 'user', content: '为什么？' }], profile,
          mode ? { reasoning: { mode, question: '为什么？' } } : {})
      }
      const bodies = fetcher.mock.calls.map(call => JSON.parse(String(call[1]?.body)))
      expect(bodies.map(body => body.thinking?.type)).toEqual(['disabled', 'enabled', 'enabled', undefined])
      expect(bodies.map(body => body.reasoning_effort)).toEqual([undefined, 'high', 'max', undefined])
    } finally { fetcher.mockRestore() }
  })

  it('init loads conversations and default profile', async () => {
    const store = useChatStore()
    await store.init()
    expect(store.conversations).toHaveLength(0)
    expect(store.profiles).toHaveLength(1)
    expect(store.chatProfile.provider).toBe('openai')
    expect(store.loaded).toBe(true)
    expect(window.db.settings.get).not.toHaveBeenCalledWith('huggingface_token')
    expect(window.db.settings.get).not.toHaveBeenCalledWith('llm_profile_index')
    expect(window.db.settings.get).not.toHaveBeenCalledWith('semantic_tree_enabled')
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
    store.chatProfile.apiKey = 'test'
    await store.init()
    const conv = await store.newConversation('新对话', [])
    await store.addMessage(conv.id, 'user', 'DeepSeek R1 的推理能力有什么特点？')
    const link = `[p2](${evidenceHref('paper-1', 1, undefined, '论文证据'.repeat(200))})`
    await store.addMessage(conv.id, 'assistant', `它通过强化学习${link}提升了复杂推理表现。`, undefined, { runStatus: 'completed' })

    await store.autoTitleConversation(conv.id)

    const body = JSON.parse(vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)
    expect(body.messages[1].content).toContain('它通过强化学习[p2]提升了复杂推理表现。')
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

  const jevConfig = { ...DEFAULT_SAG2_DECISION_CONFIG, mode: 'jev' as const, apiKey: 'jev-key' }

  it('defaults old libraries to chat mode without writing a decision setting', async () => {
    vi.mocked(window.db.settings.set).mockClear()
    const store = useChatStore()
    await store.init()
    expect(store.sag2DecisionConfig).toEqual(DEFAULT_SAG2_DECISION_CONFIG)
    expect(store.sag2DecisionStatus).toBe('missing')
    expect(window.db.settings.set).not.toHaveBeenCalledWith(SAG2_DECISION_CONFIG_KEY, expect.anything())
  })

  it.each([
    [{ ...jevConfig, apiKey: '' }, 'missing-key', 'API Key'],
    [{ ...jevConfig, baseUrl: 'bogus' }, 'invalid', '配置损坏'],
    [new SyntaxError('corrupt secret'), 'invalid', '配置损坏'],
  ])('distinguishes unready configurations for paper retrieval', async (config, status, message) => {
    vi.mocked(window.db.settings.get).mockImplementation(async key => {
      if (key !== SAG2_DECISION_CONFIG_KEY) return null
      if (config instanceof Error) throw config
      return config
    })
    const requests = vi.fn(async () => sse(['Answer']))
    global.fetch = requests as unknown as typeof fetch
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'chat-key' })
    expect(store.sag2DecisionStatus).toBe(status)
    const conv = await store.newConversation('test', ['paper-1'])
    await expect(store.sendMessage(conv.id, 'lasers')).rejects.toThrow(message)
    expect(requests).not.toHaveBeenCalled()
    await expect(store.sendMessage(conv.id, 'lasers', 'Selected excerpt')).resolves.toBe('Answer')
    const general = await store.newConversation('general', [])
    await expect(store.sendMessage(general.id, 'hi')).resolves.toBe('Answer')
    expect(requests).toHaveBeenCalledTimes(2)
  })

  it('waits for the persisted decision mode before starting a paper run during initialization', async () => {
    let restore!: (value: typeof jevConfig) => void
    const saved = new Promise<typeof jevConfig>(resolve => { restore = resolve })
    vi.mocked(window.db.settings.get).mockClear()
    vi.mocked(window.db.settings.get).mockImplementation(async key => key === SAG2_DECISION_CONFIG_KEY ? saved : null)
    const requests = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.endsWith('/systemone')) return sse(['Answer'])
      const { questions } = JSON.parse(init.body as string)
      const answers = Object.fromEntries(Object.keys(questions).map(key => [key, { type: 'noul', noul: 1 }]))
      return new Response(JSON.stringify({ answers }))
    })
    global.fetch = requests as unknown as typeof fetch
    const store = useChatStore()
    const initialization = store.init()
    await vi.waitFor(() => expect(window.db.settings.get).toHaveBeenCalledWith(SAG2_DECISION_CONFIG_KEY))
    await store.updateProfile(store.chatProfile.id, { apiKey: 'chat-key' })
    const conv = await store.newConversation('test', ['paper-1'])
    const pending = store.sendMessage(conv.id, 'lasers')
    const outcome = pending.catch(error => error)
    let requestsBeforeRestore: number
    try {
      await vi.waitFor(() => expect(conv.messages[0]?.role).toBe('user'))
      requestsBeforeRestore = requests.mock.calls.length
    } finally {
      restore(jevConfig)
      await initialization
    }
    expect(requestsBeforeRestore).toBe(0)
    expect(await outcome).toBe('Answer')
    expect(requests.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/v1/systemone', '/v1/chat/completions'])
    expect(vi.mocked(window.db.settings.get).mock.calls.filter(([key]) => key === SAG2_DECISION_CONFIG_KEY)).toHaveLength(1)
  })

  it('snapshots JEV settings per first answer, retry and continuation', async () => {
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, { apiKey: 'chat-key' })
    await store.setSag2DecisionConfig({ ...jevConfig, baseUrl: jevConfig.baseUrl + '/' })
    expect(window.db.settings.set).toHaveBeenLastCalledWith(SAG2_DECISION_CONFIG_KEY, jevConfig)
    const conv = await store.newConversation('test', ['paper-1', 'paper-2'])
    let runs = 0
    const requests = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (!url.endsWith('/systemone')) {
        if (!body.stream) {
          return { ok: true, json: async () => ({ choices: [{ message: { content: '{"standaloneQuery":"lasers","lexicalVariants":[]}' } }] }) }
        }
        return sse(['Answer'], 'length')
      }
      if (runs++ === 0) await store.setSag2DecisionConfig({ ...jevConfig, model: 'next-model' })
      const answers = Object.fromEntries(Object.keys(body.questions).map(key => [key, { type: 'noul', noul: 1 }]))
      return new Response(JSON.stringify({ answers }))
    })
    global.fetch = requests as unknown as typeof fetch
    await store.sendMessage(conv.id, 'lasers')
    const target = conv.messages.at(-1)!
    await store.retryMessage(conv.id, target.id)
    await store.continueMessage(conv.id, target.id)
    const models = requests.mock.calls.filter(([url]) => url.endsWith('/systemone'))
      .map(([, init]) => JSON.parse(init.body as string).model)
    expect(models).toEqual([
      jevConfig.model, jevConfig.model, 'next-model', 'next-model', 'next-model', 'next-model',
    ])
    expect(requests).toHaveBeenCalledTimes(10)
  })

  it('aborts pending System One I/O with the conversation run', async () => {
    let notifyStarted!: () => void
    const started = new Promise<void>(resolve => { notifyStarted = resolve })
    const requests = vi.fn((_url: string, _init: RequestInit) => {
      notifyStarted()
      return new Promise<Response>(() => {})
    })
    global.fetch = requests as unknown as typeof fetch
    const store = useChatStore()
    store.chatProfile.apiKey = 'test'
    await store.init()
    await store.setSag2DecisionConfig(jevConfig)
    const conv = await store.newConversation('test', ['paper-1'])
    const pending = store.sendMessage(conv.id, 'lasers')
    await started
    expect(await store.stopConversationRun(conv.id)).toBe(true)
    await expect(pending).resolves.toBe('')
    expect(requests.mock.calls[0][1].signal?.aborted).toBe(true)
    expect(conv.messages.at(-1)?.runStatus).toBe('cancelled')
    expect(requests).toHaveBeenCalledOnce()
  })

  it('uses SAG2 for paper questions and rewrites only after the first turn', async () => {
    const requests = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (body.stream) return sse(['Answer'])
      const prompt: string = body.messages.at(-1).content
      let content: string
      if (prompt.startsWith('Prepare a retrieval plan')) {
        content = '{"standaloneQuery":"How did the lasers perform?","lexicalVariants":["lasers","method","激光"]}'
      } else {
        const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; text: string }> }
        const target = payload.candidates?.find(c => c.text.includes('Lasers succeed.')) ?? payload.candidates?.[0]
        content = JSON.stringify({ selectedIds: target ? [target.id] : [], sufficient: true, bridgeTerms: [] })
      }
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
    expect(requests).toHaveBeenCalledTimes(3)
    expect(createTransformersEmbedder).not.toHaveBeenCalled()
  })

  it('persists checked sentence citations and merges new sources on continuation', async () => {
    const region = { x: 0.08, y: 0.08, width: 0.84, height: 0.84 }
    const firstLink = `[p2](${evidenceHref('paper-1', 1, region, 'Lasers succeed.')})`
    const nextLink = `[p1](${evidenceHref('paper-1', 0, region, 'Our method uses lasers.')})`
    let continuing = false
    const requests = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      if (body.stream) return continuing
        ? sse(['\n\nMethod [S4]', '[S900]. [fake](paper-source:other:1)'])
        : sse(['Result [S', '2].'], 'length')
      const prompt: string = body.messages.at(-1).content
      let content: string
      if (prompt.startsWith('Based on the following conversation')) {
        content = 'How did the lasers perform?'
      } else if (prompt.startsWith('Expand the question')) {
        content = '["lasers","method","激光"]'
      } else if (prompt.startsWith('Prepare a retrieval plan')) {
        content = '{"standaloneQuery":"How did the lasers perform?","lexicalVariants":["lasers","method"]}'
      } else {
        const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; text: string }> }
        const methodUnit = payload.candidates?.find(c => c.text.includes('Our method uses lasers.'))
        const resultUnit = payload.candidates?.find(c => c.text.includes('Lasers succeed.'))
        const ids = continuing
          ? [methodUnit?.id, resultUnit?.id].filter((id): id is string => Boolean(id))
          : (resultUnit ? [resultUnit.id] : [])
        content = JSON.stringify({ selectedIds: ids, sufficient: true, bridgeTerms: [] })
      }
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
    requests.mockClear()
    await store.continueMessage(conv.id, target.id)
    const prompts = requests.mock.calls.map(([, init]) => JSON.parse(init.body as string).messages)
    expect(prompts[0][0].content).toContain('assistant: Result [p2].')
    expect(prompts.at(-1).at(-2)).toEqual({ role: 'assistant', content: 'Result [p2].' })
    expect(target.content.trimEnd()).toBe(`Result ${firstLink}.\n\nMethod ${nextLink}.`)
    expect(target.sources?.map(ref => [ref.documentId, ref.startPage])).toEqual([['paper-1', 1], ['paper-1', 0]])
    expect(window.db.chat.updateMessage).toHaveBeenLastCalledWith(target.id, expect.objectContaining({
      content: target.content, sources: target.sources, truncated: false, runStatus: 'completed',
    }))
  })

  it('shortens only assistant citations for both query rewriting and answer generation', async () => {
    const requests = vi.fn(async (_url: string, init: RequestInit) => JSON.parse(init.body as string).stream
      ? sse(['Answer'])
      : { ok: true, json: async () => ({ choices: [{ message: { content: 'rewritten' } }] }) })
    global.fetch = requests as unknown as typeof fetch
    const store = useChatStore()
    store.chatProfile.apiKey = 'test'
    const conv = await store.newConversation('test', [])
    const link = `[p3](${evidenceHref('paper-1', 2, undefined, '带有(括号)的原句'.repeat(160))})`
    const question = '请解释 [用户示例](paper-source:user:0)'
    const answer = `结论${link}[1](paper-source:old:1:-:a(b(c)d)e)。[官网](https://example.org)`
    await store.addMessage(conv.id, 'user', question)
    await store.addMessage(conv.id, 'assistant', answer)
    await store.sendMessage(conv.id, '追问')

    const [rewrite, generation] = requests.mock.calls.map(([, init]) => JSON.parse(init.body as string).messages)
    const short = '结论[p3][1]。[官网](https://example.org)'
    expect(rewrite[0].content).toContain(`user: ${question}\nassistant: ${short}`)
    expect(generation.slice(1, -1)).toEqual([
      { role: 'user', content: question },
      { role: 'assistant', content: short },
    ])
    expect(conv.messages[1].content).toBe(answer)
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
