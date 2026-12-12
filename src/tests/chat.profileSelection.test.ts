import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStore, type LLMProfile } from '../stores/chat'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))

const remote: Omit<LLMProfile, 'id'> = {
  name: '远程模型',
  provider: 'anthropic',
  model: 'claude',
  apiKey: 'test-key',
  baseUrl: 'https://models.example.com',
  temperature: 0.7,
  maxTokens: 0,
  topK: 0,
  systemPrompt: '',
}
const local = {
  ...remote,
  name: '本地模型',
  provider: 'ollama' as const,
  model: 'llama3',
  baseUrl: 'http://localhost:11434',
  apiKey: '',
}

describe('首次启用默认对话配置', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('未填写凭据时保留出厂选项，补齐后持久化对话选择', async () => {
    const store = useChatStore()
    const draft = await store.addProfile({ ...remote, apiKey: '  ' })
    expect(store.chatProfileId).toBe('default')
    expect(window.db.settings.set).not.toHaveBeenCalledWith('llm_profile_chat', expect.anything())

    await store.updateProfile(draft.id, { apiKey: remote.apiKey })
    expect(store.chatProfileId).toBe(draft.id)
    expect(window.db.settings.set).toHaveBeenCalledWith('llm_profile_chat', draft.id)
  })

  it('删除当前配置时切换到剩余配置，不写入旧索引配置', async () => {
    const store = useChatStore()
    const draft = await store.addProfile({ ...remote, apiKey: '' })
    await store.removeProfile('default')

    expect(store.profiles).toEqual([draft])
    expect(store.chatProfileId).toBe(draft.id)
    expect(window.db.settings.set).toHaveBeenCalledWith('llm_profile_chat', draft.id)
    expect(window.db.settings.set).not.toHaveBeenCalledWith('llm_profile_index', expect.anything())
  })

  it.each([
    { model: '  ' },
    { baseUrl: '' },
    { baseUrl: 'http://models.example.com' },
    { baseUrl: 'https://models.example.com?key=example' },
    { baseUrl: 'https://models.example.com#fragment' },
    { apiKey: 'bad\nkey' },
  ])('不启用无法发起请求的配置 %o', async patch => {
    const store = useChatStore()
    await store.addProfile({ ...remote, ...patch })
    expect(store.chatProfileId).toBe('default')
  })

  it('免密的 Ollama 可自动启用，后续新增及编辑配置保留用户选择', async () => {
    const store = useChatStore()
    const first = await store.addProfile(local)
    expect(store.chatProfileId).toBe(first.id)
    const second = await store.addProfile(remote)
    expect(store.chatProfileId).toBe(first.id)

    await store.setChatProfileId(second.id)
    await store.updateProfile(first.id, { model: 'another-model' })
    await store.addProfile(local)
    expect(store.chatProfileId).toBe(second.id)
    expect(window.db.settings.set).toHaveBeenCalledWith('llm_profile_chat', second.id)
  })

  it.each([remote, local])('出厂项已配置可用的 $provider 时保持选中', async profile => {
    const store = useChatStore()
    await store.updateProfile('default', profile)
    await store.addProfile(remote)
    expect(store.chatProfileId).toBe('default')
  })

  it('保留用户主动选择的自定义项，即使它尚未填写凭据', async () => {
    const store = useChatStore()
    const draft = await store.addProfile({ ...remote, apiKey: '' })
    await store.setChatProfileId(draft.id)
    await store.addProfile(remote)
    expect(store.chatProfileId).toBe(draft.id)
  })

  it('等待新配置落盘期间用户切换对话模型，完成保存后仍遵循手动选择', async () => {
    const store = useChatStore()
    const other = await store.addProfile({ ...remote, apiKey: '' })
    const pending = Promise.withResolvers<void>()
    vi.mocked(window.db.settings.set).mockReturnValueOnce(pending.promise)
    const saving = store.addProfile(local)
    expect(store.chatProfileId).toBe('default')

    await store.setChatProfileId(other.id)
    pending.resolve()
    await saving
    expect(store.chatProfileId).toBe(other.id)
    expect(window.db.settings.set).toHaveBeenLastCalledWith('llm_profile_chat', other.id)
  })

  it('未成功写入的新增配置或凭据不能成为发送目标', async () => {
    const store = useChatStore()
    vi.mocked(window.db.settings.set).mockRejectedValueOnce(new Error('写入失败'))
    await expect(store.addProfile(remote)).rejects.toThrow('写入失败')
    expect(store.profiles).toHaveLength(1)
    const draft = await store.addProfile({ ...remote, apiKey: '' })
    vi.mocked(window.db.settings.set).mockRejectedValueOnce(new Error('写入失败'))
    await expect(store.updateProfile(draft.id, { apiKey: 'new-key' })).rejects.toThrow('写入失败')
    expect(store.profiles[1].apiKey).toBe('')
    expect(store.chatProfileId).toBe('default')
    expect(window.db.settings.set).not.toHaveBeenCalledWith('llm_profile_chat', expect.anything())
  })

  it('自动启用失败时保留写盘成功的配置，恢复原选择', async () => {
    const store = useChatStore()
    vi.mocked(window.db.settings.set).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('写入失败'))
    await expect(store.addProfile(remote)).rejects.toThrow('配置已保存，但自动切换失败')
    expect(store.profiles[1]).toMatchObject(remote)
    expect(store.chatProfileId).toBe('default')
    await store.setChatProfileId(store.profiles[1].id)
    expect(store.chatProfile.model).toBe(remote.model)
  })
})
