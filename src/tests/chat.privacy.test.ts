import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from '../stores/chat'

beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unexpected request')))
})
afterEach(() => vi.unstubAllGlobals())

it('blocks unconfigured chat before consuming input, saving or contacting a provider', async () => {
  const store = useChatStore()
  await store.init()
  const conv = await store.newConversation('新对话', [])
  const consume = vi.fn()
  await expect(store.sendMessage(conv.id, 'private', undefined, consume)).rejects.toThrow(/配置/)
  expect(consume).not.toHaveBeenCalled()
  expect(conv.messages).toHaveLength(0)
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects missing credentials and unknown explicit profiles at the transport boundary', async () => {
  const store = useChatStore()
  await expect(store.requestCompletion([])).rejects.toThrow(/配置/)
  store.chatProfile.apiKey = 'test'
  await expect(store.requestCompletion([], 'deleted')).rejects.toThrow(/配置/)
  expect(fetch).not.toHaveBeenCalled()
})

it('blocks retry and continuation after deleting the last configured profile', async () => {
  const store = useChatStore()
  store.chatProfile.apiKey = 'test'
  const conv = await store.newConversation('test', [])
  await store.addMessage(conv.id, 'user', 'private')
  const answer = await store.addMessage(conv.id, 'assistant', 'partial', undefined, { truncated: true })
  await store.removeProfile(store.chatProfileId)
  await expect(store.retryMessage(conv.id, answer!.id)).rejects.toThrow(/配置/)
  await expect(store.continueMessage(conv.id, answer!.id)).rejects.toThrow(/配置/)
  expect(answer!.content).toBe('partial')
  expect(fetch).not.toHaveBeenCalled()
})

it('never sends failed exchanges for titles, even after credentials are added', async () => {
  const store = useChatStore()
  const conv = await store.newConversation('新对话', [])
  await store.addMessage(conv.id, 'user', 'private')
  await store.addMessage(conv.id, 'assistant', '', undefined, { error: 'offline', runStatus: 'failed' })
  store.chatProfile.apiKey = 'test'
  await store.autoTitleConversation(conv.id)
  expect(fetch).not.toHaveBeenCalled()
})

it('uses a local title on title service failure without resending the first turn', async () => {
  const store = useChatStore()
  store.chatProfile.apiKey = 'test'
  const conv = await store.newConversation('新对话', [])
  await store.addMessage(conv.id, 'user', '研究目的')
  await store.addMessage(conv.id, 'assistant', '答', undefined, { runStatus: 'completed' })
  await store.autoTitleConversation(conv.id)
  expect(conv.title).toBe('研究目的')
  await store.autoTitleConversation(conv.id)
  expect(fetch).toHaveBeenCalledOnce()
})

it('rejects a disabled or stale model even when its service has credentials', async () => {
  const store = useChatStore()
  Object.assign(store.chatProfile, { apiKey: 'test', models: ['other'] })
  await expect(store.requestCompletion([])).rejects.toThrow(/启用/)
  expect(fetch).not.toHaveBeenCalled()
})
