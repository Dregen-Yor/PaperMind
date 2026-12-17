import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'
import { useChatStore } from '../stores/chat'

beforeEach(() => {
  setActivePinia(createPinia())
  vi.mocked(window.db.chat.updateConversation).mockReset().mockResolvedValue(undefined)
})

it('serializes cloneable snapshots in selection order and commits only successful writes', async () => {
  const store = useChatStore()
  const conv = await store.newConversation('test', [])
  const ids = reactive(['a'])
  const saving = Promise.withResolvers<void>()
  const writes: string[][] = []
  vi.mocked(window.db.chat.updateConversation).mockImplementation(async (_, patch) => {
    writes.push(structuredClone(patch.documentIds!))
    if (writes.length === 1) await saving.promise
  })
  const first = store.syncDocumentIds(conv.id, ids)
  ids.push('b')
  const second = store.syncDocumentIds(conv.id, ids)
  await vi.waitFor(() => expect(writes).toEqual([['a']]))
  expect(conv.documentIds).toEqual([])
  saving.resolve()
  await Promise.all([first, second])
  expect(writes).toEqual([['a'], ['a', 'b']])
  expect(conv.documentIds).toEqual(['a', 'b'])
})

it('keeps the previous scope on IPC failure and allows another selection', async () => {
  const store = useChatStore()
  const conv = await store.newConversation('test', ['old'])
  vi.mocked(window.db.chat.updateConversation).mockRejectedValueOnce(new Error('disk full'))
  await expect(store.syncDocumentIds(conv.id, ['new'])).rejects.toThrow('disk full')
  expect(conv.documentIds).toEqual(['old'])
  await store.syncDocumentIds(conv.id, ['next'])
  expect(conv.documentIds).toEqual(['next'])
})

it('creates conversations with a cloneable snapshot before asynchronous validation', async () => {
  const selection = reactive(['first'])
  vi.mocked(window.db.chat.createConversation).mockImplementationOnce(async payload => {
    expect(structuredClone(payload).documentIds).toEqual(['first'])
    return { ...payload, messages: [] }
  })
  const pending = useChatStore().newConversation('test', selection)
  selection.push('second')
  expect((await pending).documentIds).toEqual(['first'])
})
