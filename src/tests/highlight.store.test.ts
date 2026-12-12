import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useHighlightStore } from '../stores/highlight'
import type { Highlight } from '../types/document'

const first: Highlight = {
  id: 'a-note', documentId: 'a', text: 'Paper A', pageNum: 1, color: '#ffe66a',
  note: 'initial note', startOffset: 0, endOffset: 5, createdAt: 1,
}
const second: Highlight = { ...first, id: 'b-note', documentId: 'b', text: 'Paper B' }
const { id: _id, createdAt: _createdAt, ...firstInput } = first
const db = (globalThis as any).mockDb.highlight
let stored: Highlight[]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

beforeEach(() => {
  setActivePinia(createPinia())
  stored = [{ ...first }, { ...second }]
  db.listByDocument.mockReset().mockImplementation(async (documentId: string) =>
    stored.filter(h => h.documentId === documentId).map(h => ({ ...h })))
  db.remove.mockReset().mockImplementation(async (id: string) => { stored = stored.filter(h => h.id !== id) })
  db.create.mockReset().mockImplementation(async (h: Highlight) => { stored.push({ ...h }); return h })
  db.update.mockReset().mockImplementation(async (id: string, patch: { note: string }) => {
    stored = stored.map(h => h.id === id ? { ...h, ...patch } : h)
  })
})

describe('document-scoped highlight synchronization', () => {
  it('treats a document ID matching an object property as an empty pending bucket', async () => {
    const store = useHighlightStore()
    const read = deferred<Highlight[]>()
    db.listByDocument.mockImplementationOnce(() => read.promise)
    const pending = store.loadHighlights('constructor')
    expect((store.highlightsByDocument['constructor'] ?? [])).toEqual([])
    read.resolve([])
    await pending
    expect((store.highlightsByDocument['constructor'] ?? [])).toEqual([])
  })

  it('publishes a directly created first mark under its document', async () => {
    const store = useHighlightStore()
    await store.addHighlight(firstInput)
    expect((store.highlightsByDocument.a ?? []).map(h => h.text)).toEqual(['Paper A'])
  })

  it('publishes a directly restored first mark under its document', async () => {
    stored = []
    const store = useHighlightStore()
    await store.restoreHighlight(first)
    expect((store.highlightsByDocument.a ?? [])).toEqual([first])
  })

  it('does not resurrect a deleted mark from a read started before deletion', async () => {
    const store = useHighlightStore()
    await store.loadHighlights('a')
    const stale = deferred<Highlight[]>()
    db.listByDocument.mockImplementationOnce(() => stale.promise)
    const loading = store.loadHighlights('a')
    await store.removeHighlight(first.id)
    stale.resolve([{ ...first }])
    await loading
    expect((store.highlightsByDocument.a ?? [])).toEqual([])
    expect(await store.loadHighlights('a')).toEqual([])
  })

  it('does not lose a restored mark to an older empty read', async () => {
    stored = [{ ...second }]
    const store = useHighlightStore()
    await store.loadHighlights('a')
    const stale = deferred<Highlight[]>()
    db.listByDocument.mockImplementationOnce(() => stale.promise)
    const loading = store.loadHighlights('a')
    await store.restoreHighlight(first)
    stale.resolve([])
    await loading
    expect((store.highlightsByDocument.a ?? [])).toEqual([first])
  })

  it('does not overwrite a saved note with a read started before the update', async () => {
    const store = useHighlightStore()
    await store.loadHighlights('a')
    const stale = deferred<Highlight[]>()
    db.listByDocument.mockImplementationOnce(() => stale.promise)
    const loading = store.loadHighlights('a')
    await store.updateHighlight(first.id, { note: 'saved note' })
    stale.resolve([{ ...first }])
    await loading
    expect((store.highlightsByDocument.a ?? [])[0].note).toBe('saved note')
  })

  it.each(['create', 'restore', 'remove', 'update'] as const)('keeps a pending A %s scoped to A after B loads', async (operation) => {
    const store = useHighlightStore()
    await store.loadHighlights('a')
    const write = deferred<void>()
    if (operation === 'create' || operation === 'restore') {
      db.create.mockImplementationOnce(async (h: Highlight) => { await write.promise; stored.push(h); return h })
    } else if (operation === 'remove') {
      db.remove.mockImplementationOnce(async (id: string) => { await write.promise; stored = stored.filter(h => h.id !== id) })
    } else {
      db.update.mockImplementationOnce(async (id: string, patch: { note: string }) => {
        await write.promise
        stored = stored.map(h => h.id === id ? { ...h, ...patch } : h)
      })
    }
    const pending = operation === 'create' ? store.addHighlight({ ...firstInput, text: 'New A mark' })
      : operation === 'restore' ? store.restoreHighlight({ ...first, id: 'restored-a' })
      : operation === 'remove' ? store.removeHighlight(first.id)
      : store.updateHighlight(first.id, { note: 'New A note' })
    await store.loadHighlights('b')
    write.resolve()
    await pending
    expect((store.highlightsByDocument.b ?? [])).toEqual([second])
    const aRows = await store.loadHighlights('a')
    if (operation === 'remove') expect(aRows).toEqual([])
    else if (operation === 'update') expect(aRows[0].note).toBe('New A note')
    else expect(aRows).toHaveLength(2)
  })

  it('shares a pending read between simultaneous consumers of one paper', async () => {
    const store = useHighlightStore()
    const read = deferred<Highlight[]>()
    db.listByDocument.mockImplementationOnce(() => read.promise)
    const one = store.loadHighlights('a')
    const two = store.loadHighlights('a')
    read.resolve([{ ...first }])
    expect(await one).toEqual([first])
    expect(await two).toEqual([first])
    expect(db.listByDocument).toHaveBeenCalledTimes(1)
  })

  it('leaves cached records intact after failed deletion or restore', async () => {
    const store = useHighlightStore()
    await store.loadHighlights('a')
    db.remove.mockRejectedValueOnce(new Error('disk failure'))
    await expect(store.removeHighlight(first.id)).rejects.toThrow('disk failure')
    db.create.mockRejectedValueOnce(new Error('disk failure'))
    await expect(store.restoreHighlight({ ...first, id: 'new' })).rejects.toThrow('disk failure')
    expect((store.highlightsByDocument.a ?? [])).toEqual([first])
  })

  it('discards a pending draft and its timer only after deletion succeeds', async () => {
    vi.useFakeTimers()
    try {
      const store = useHighlightStore()
      await store.loadHighlights('a')
      store.editNote(first, 'pending')
      db.remove.mockRejectedValueOnce(new Error('disk failure'))
      await expect(store.removeHighlight(first.id)).rejects.toThrow('disk failure')
      expect(store.noteDrafts.get(first.id)?.text).toBe('pending')
      await store.removeHighlight(first.id)
      store.editNote(first, 'late input after delete')
      expect(store.noteDrafts.has(first.id)).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      expect(db.update).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('compares an edit against the latest saved value even when the input still holds the previous row', async () => {
    const store = useHighlightStore()
    const [original] = await store.loadHighlights('a')
    store.editNote(original, 'saved')
    await store.saveNote(original.id)
    store.editNote(original, original.note)
    await store.saveNote(original.id)
    expect(db.update).toHaveBeenLastCalledWith(original.id, { note: 'initial note' })
    expect(store.highlightsByDocument.a[0].note).toBe('initial note')
  })

  it('isolates failed and successful drafts on the same page and drops a deleted failure', async () => {
    const other = { ...first, id: 'a-other' }
    stored.push(other)
    const store = useHighlightStore()
    await store.loadHighlights('a')
    db.update.mockRejectedValueOnce(new Error('disk failure'))
    store.editNote(first, 'keep for retry')
    store.editNote(other, 'saved')
    await store.saveNote(first.id)
    await store.saveNote(other.id)
    expect(store.noteDrafts.get(first.id)).toMatchObject({ status: 'failed', text: 'keep for retry' })
    expect(store.noteDrafts.get(other.id)?.status).toBe('saved')
    expect(store.noteDrafts.get(other.id)?.text).toBeUndefined()
    await store.removeHighlight(first.id)
    expect(store.noteDrafts.has(first.id)).toBe(false)
    expect(store.highlightsByDocument.a).toEqual([{ ...other, note: 'saved' }])
  })

  it('ignores an old write response after deleting and restoring the same mark', async () => {
    const store = useHighlightStore()
    await store.loadHighlights('a')
    const write = deferred<void>()
    db.update.mockImplementationOnce(() => write.promise)
    store.editNote(first, 'stale note')
    const saving = store.saveNote(first.id)
    await store.removeHighlight(first.id)
    expect(db.update).toHaveBeenCalledWith(first.id, { note: 'stale note' })
    await store.restoreHighlight({ ...first, note: 'restored note' })
    write.resolve()
    await saving
    expect(store.noteDrafts.has(first.id)).toBe(false)
    expect(store.highlightsByDocument.a[0].note).toBe('restored note')
  })
})

it.each(['docx', 'markdown', 'unknown'] as const)('rejects deletion for a %s highlight owner before IPC', async type => {
  const store = useHighlightStore()
  if (type !== 'unknown') store.highlightsByDocument.bad = [{ ...first, documentId: 'bad' }]
  const { useDocumentStore } = await import('../stores/document')
  const documents = useDocumentStore()
  if (type !== 'unknown') documents.documents = [{
    id: 'bad', type, knowledgeBaseId: 'default', title: 'Bad', creators: [], description: '', year: 0,
    tags: [], status: 'unread', sourceName: 'bad.' + type, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0,
  }]
  await expect(store.removeHighlight(first.id, type === 'unknown' ? 'forged-pdf' : 'bad')).rejects.toThrow('PDF')
  expect(db.remove).not.toHaveBeenCalled()
})
