import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// chat.ts 会间接拉起 pdfjs 与向量模型；探测试例用不到，按套件惯例 mock 掉
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  default: {},
  GlobalWorkerOptions: { workerSrc: '' },
}))
vi.mock('../utils/transformersEmbedder', () => ({
  createTransformersEmbedder: vi.fn(async () => undefined),
}))

import { useChatStore } from '../stores/chat'

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status })

describe('probeLlmProvider', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    global.fetch = vi.fn()
  })

  it('openai: GET {base}/models 带 Bearer 头，解析并去重排序模型 id', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(200, {
      data: [{ id: 'gpt-4o' }, { id: 'gpt-3.5-turbo' }, { id: 'gpt-4o' }],
    }))
    const result = await store.probeLlmProvider({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' })
    expect(global.fetch).toHaveBeenCalledWith('https://api.openai.com/v1/models', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer sk-test' }),
    }))
    expect(result).toMatchObject({ ok: true, reachable: true, models: ['gpt-3.5-turbo', 'gpt-4o'] })
    expect(result.message).toContain('可用模型 2 个')
  })

  it('baseUrl 末尾斜杠会被归一化，不产生双斜杠请求', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(200, { data: [{ id: 'gpt-4o' }] }))
    await store.probeLlmProvider({ provider: 'openai', baseUrl: 'https://api.openai.com/v1/', apiKey: 'sk-test' })
    expect(global.fetch).toHaveBeenCalledWith('https://api.openai.com/v1/models', expect.anything())
  })

  it('anthropic: GET {base}/v1/models 带 x-api-key 与版本头', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(200, { data: [{ id: 'claude-sonnet-4-5' }] }))
    const result = await store.probeLlmProvider({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant' })
    expect(global.fetch).toHaveBeenCalledWith('https://api.anthropic.com/v1/models', expect.objectContaining({
      headers: expect.objectContaining({ 'x-api-key': 'sk-ant', 'anthropic-version': '2023-06-01' }),
    }))
    expect(result).toMatchObject({ ok: true, reachable: true, models: ['claude-sonnet-4-5'] })
  })

  it('ollama: GET {base}/api/tags 无鉴权头，解析模型 name', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(200, {
      models: [{ name: 'qwen2.5:14b' }, { name: 'llama3:8b' }],
    }))
    const result = await store.probeLlmProvider({ provider: 'ollama', baseUrl: 'http://localhost:11434', apiKey: '' })
    expect(global.fetch).toHaveBeenCalledWith('http://localhost:11434/api/tags', expect.objectContaining({ headers: {} }))
    expect(result).toMatchObject({ ok: true, reachable: true, models: ['llama3:8b', 'qwen2.5:14b'] })
  })

  it('401/403 明确报 Key 无效，仍算可达', async () => {
    const store = useChatStore()
    for (const status of [401, 403]) {
      vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(status, { error: { message: 'bad key' } }))
      const result = await store.probeLlmProvider({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'bad' })
      expect(result).toMatchObject({ ok: false, reachable: true, models: [], message: `API Key 无效或无权限 (${status})` })
    }
  })

  it('404 算可达但视为无模型列表接口，引导手动输入', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(404, { error: { message: 'nope' } }))
    const result = await store.probeLlmProvider({ provider: 'openai', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk' })
    expect(result).toMatchObject({
      ok: false, reachable: true, models: [],
      message: '服务可达，但未提供模型列表接口，可手动输入模型名',
    })
  })

  it('其余状态码透传上游错误体（与对话请求同一格式）', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(500, { error: { message: 'boom' } }))
    const result = await store.probeLlmProvider({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk' })
    expect(result).toMatchObject({ ok: false, reachable: true, message: 'LLM 请求失败 (500)：boom' })
  })

  it('网络错误按不可达返回，message 保留原始原因', async () => {
    const store = useChatStore()
    vi.mocked(globalThis.fetch).mockRejectedValue(new TypeError('fetch failed'))
    const result = await store.probeLlmProvider({ provider: 'ollama', baseUrl: 'http://localhost:11434', apiKey: '' })
    expect(result).toMatchObject({ ok: false, reachable: false, models: [], message: 'fetch failed' })
  })
})
