import { createPinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import { useChatStore, DEFAULT_PROFILE } from '../stores/chat'
import { snapshotLlmProfile } from '../utils/llmProfile'

it('persists one connection across model changes and keeps in-flight requests stable', async () => {
  const store = useChatStore(createPinia())
  const saved = new Map()
  vi.mocked(window.db.settings.set).mockImplementation(async (key, value) => { saved.set(key, structuredClone(value)) })
  vi.mocked(window.db.settings.get).mockImplementation(async key => saved.get(key))
  await store.updateProfile('default', { apiKey: 'test', models: ['a', 'b'], model: 'a' })
  const snapshot = snapshotLlmProfile(store.chatProfile)
  await store.selectChatModel('default', 'b')
  await store.selectChatModel('default', 'disabled')
  expect(snapshot.model).toBe('a')
  expect(saved.get('llm_profiles')).toEqual([{ ...DEFAULT_PROFILE, apiKey: 'test', models: ['a', 'b'], model: 'b' }])
  const restored = useChatStore(createPinia())
  await restored.init()
  expect(restored.chatProfile.model).toBe('b')
  expect(restored.chatProfile.models).toEqual(['a', 'b'])
})

it('restores the connection after a failed deletion and resets the last deleted service', async () => {
  const store = useChatStore(createPinia())
  store.profiles = [{ ...DEFAULT_PROFILE, apiKey: 'test' }]
  vi.mocked(window.db.settings.set).mockRejectedValueOnce(new Error('write failed'))
  await expect(store.removeProfile('default')).rejects.toThrow('write failed')
  expect(store.chatProfile.apiKey).toBe('test')
  await store.removeProfile('default')
  expect(store.chatProfile).toEqual(DEFAULT_PROFILE)
})
