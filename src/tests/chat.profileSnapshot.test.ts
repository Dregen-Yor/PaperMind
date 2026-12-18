import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore } from '../stores/chat'
import { extractPdfAnalysis } from '../utils/pdfAnalysisExtractor'
import { ek5Doc } from './fixtures/ek5'
import { analysisFromExtractedPdf } from './fixtures/pdfAnalysis'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
vi.mock('../utils/pdfAnalysisExtractor', () => ({ extractPdfAnalysis: vi.fn() }))

const original = {
  name: '论文模型', provider: 'anthropic' as const, baseUrl: 'https://paper.example.com',
  model: 'paper-model', apiKey: 'paper-key', temperature: 0.3, maxTokens: 1234, topK: 17,
  systemPrompt: '仅按论文内容回答。',
}

async function respond(url: string, init: RequestInit) {
  const body = JSON.parse(init.body as string)
  const openai = url.endsWith('/chat/completions')
  if (body.stream) {
    return new Response(openai
      ? 'data: {"choices":[{"delta":{"content":"通用回答"}}]}\n\ndata: [DONE]\n\n'
      : 'data: {"type":"content_block_delta","delta":{"text":"论文回答"}}\n\ndata: {"type":"message_stop"}\n\n',
    )
  }
  const prompt: string = body.messages.at(-1).content
  let text: string
  if (prompt.startsWith('Prepare a retrieval plan')) {
    text = '{"standaloneQuery":"lasers","lexicalVariants":["lasers","method"]}'
  } else {
    const payload = JSON.parse(prompt.trim().split('\n').at(-1)!) as { candidates?: Array<{ id: string; text: string }> }
    const target = payload.candidates?.find(c => c.text.includes('Lasers succeed.')) ?? payload.candidates?.[0]
    text = JSON.stringify({ selectedIds: target ? [target.id] : [], sufficient: true, bridgeTerms: [] })
  }
  return Response.json(openai ? { choices: [{ message: { content: text } }] } : { content: [{ text }] })
}

describe('对话请求的模型快照', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(window.db.document.readPdfSource).mockResolvedValue('PDF')
    vi.mocked(extractPdfAnalysis).mockImplementation(async source => analysisFromExtractedPdf(source, ek5Doc))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each(['发送', '重试', '续写'])('%s时固定检索和生成的配置，切换仅影响新请求', async action => {
    const store = useChatStore()
    await store.init()
    await store.updateProfile(store.chatProfile.id, original)
    const other = await store.addProfile({
      name: '通用模型', provider: 'openai', baseUrl: 'https://other.example.com/v1',
      model: 'other-model', apiKey: 'other-key', temperature: 0.8, maxTokens: 512, topK: 0,
      systemPrompt: '通用对话助手。',
    })
    const paper = await store.newConversation('论文', ['paper'])
    const general = await store.newConversation('通用', [])
    if (action !== '发送') {
      await store.addMessage(paper.id, 'user', 'lasers')
      await store.addMessage(paper.id, 'assistant', '前文', undefined, { truncated: true })
    }
    const requests = vi.fn(respond)
    vi.stubGlobal('fetch', requests)

    const pending = action === '发送'
      ? store.sendMessage(paper.id, 'lasers')
      : action === '重试'
        ? store.retryMessage(paper.id, paper.messages.at(-1)!.id)
        : store.continueMessage(paper.id, paper.messages.at(-1)!.id)
    // 在首次异步准备完成前同时模拟原地编辑和另一会话切换默认模型。
    Object.assign(store.chatProfile, { ...other, id: store.chatProfile.id })
    await store.setChatProfileId(other.id)
    await Promise.all([pending, store.sendMessage(general.id, '你好')])

    const calls = requests.mock.calls.map(([url, init]) => ({
      url, headers: init.headers, body: JSON.parse(init.body as string),
    }))
    const paperCalls = calls.filter(call => call.url === 'https://paper.example.com/v1/messages')
    expect(paperCalls).toHaveLength(action === '续写' ? 3 : 2)
    for (const { headers, body } of paperCalls) {
      expect(headers).toMatchObject({ 'x-api-key': original.apiKey })
      expect(body).toMatchObject({ model: original.model, temperature: 0.3, max_tokens: 1234, top_k: 17 })
    }
    if (action === '续写') {
      expect(paperCalls.at(-3)!.body.messages[0].content).toContain('Prepare a retrieval plan')
    }
    expect(paperCalls.at(-2)!.body.messages[0].content).toContain('Select candidate units')
    expect(paperCalls.at(-1)!.body).toMatchObject({ stream: true, system: expect.stringContaining(original.systemPrompt) })
    expect(paper.messages.at(-1)!.content).toBe(action === '续写' ? '前文论文回答' : '论文回答')
    expect(calls.filter(call => call.url !== paperCalls[0].url)).toMatchObject([{
      url: 'https://other.example.com/v1/chat/completions',
      headers: { Authorization: 'Bearer other-key' },
      body: {
        model: other.model, stream: true,
        messages: [{ role: 'system', content: expect.stringContaining(other.systemPrompt) }, { role: 'user', content: '你好' }],
      },
    }])
    expect(general.messages.at(-1)!.content).toBe('通用回答')
  })
})
