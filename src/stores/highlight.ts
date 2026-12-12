import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
import type { Highlight } from '../types/document'
import { requirePdfDocument, useDocumentStore } from './document'

interface NoteDraft {
  documentId: string
  text?: string
  status: 'pending' | 'saving' | 'saved' | 'failed'
}

/** Highlights and notes on PDF pages, cached per document. */
export const useHighlightStore = defineStore('highlight', () => {
  const highlightsByDocument = ref<Record<string, Highlight[]>>(Object.create(null))
  const noteDrafts = reactive(new Map<string, NoteDraft>())
  const noteTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const saving = new Set<NoteDraft>()
  const loads = new Map<string, Promise<Highlight[]>>()
  const revisions = new Map<string, number>()

  function owner(id: string) {
    return Object.keys(highlightsByDocument.value).find(documentId =>
      highlightsByDocument.value[documentId].some(highlight => highlight.id === id))
  }

  function publish(documentId: string, rows: Highlight[]) {
    revisions.set(documentId, (revisions.get(documentId) ?? 0) + 1)
    highlightsByDocument.value[documentId] = rows
  }

  async function addHighlight(input: Omit<Highlight, 'id' | 'createdAt'>) {
    await requirePdfDocument(input.documentId)
    const highlight = { id: crypto.randomUUID(), ...input, createdAt: Date.now() }
    await window.db.highlight.create(highlight)
    publish(highlight.documentId, [...(highlightsByDocument.value[highlight.documentId] ?? []), highlight])
    return highlight
  }

  async function loadHighlights(documentId: string): Promise<Highlight[]> {
    const pending = loads.get(documentId)
    if (pending) return pending
    const request = (async () => {
      // A read started before a successful write may contain an older snapshot.
      // Read again instead of replacing the persisted mutation with that snapshot.
      while (true) {
        const revision = revisions.get(documentId) ?? 0
        await requirePdfDocument(documentId)
        const rows = await window.db.highlight.listByDocument(documentId)
        if (revision !== (revisions.get(documentId) ?? 0)) continue
        highlightsByDocument.value[documentId] = rows
        return rows
      }
    })()
    loads.set(documentId, request)
    try {
      return await request
    } finally {
      if (loads.get(documentId) === request) loads.delete(documentId)
    }
  }

  async function updateHighlight(id: string, patch: Partial<Pick<Highlight, 'note'>>, documentId = owner(id)) {
    if (documentId === undefined) throw new Error('请先打开 PDF 并加载批注后重试')
    // Deleting and undoing a mark can reuse its ID while an old write is in flight.
    const draft = noteDrafts.get(id)
    await requirePdfDocument(documentId)
    if (draft && draft !== noteDrafts.get(id)) return
    await window.db.highlight.update(id, patch)
    if (draft && draft !== noteDrafts.get(id)) return
    publish(documentId, (highlightsByDocument.value[documentId] ?? []).map(highlight => highlight.id === id ? { ...highlight, ...patch } : highlight))
  }

  function cancelAutosave(id: string) {
    clearTimeout(noteTimers.get(id))
    noteTimers.delete(id)
  }

  function editNote({ id, documentId }: Highlight, text: string) {
    const current = highlightsByDocument.value[documentId]?.find(h => h.id === id)
    if (!current) return
    cancelAutosave(id)
    const draft = noteDrafts.get(id)
    if (text === current.note && !(draft && saving.has(draft))) {
      noteDrafts.delete(id)
      return
    }
    if (draft) {
      draft.text = text
      draft.status = 'pending'
    } else {
      noteDrafts.set(id, { documentId, text, status: 'pending' })
    }
    noteTimers.set(id, setTimeout(() => {
      noteTimers.delete(id)
      void saveNote(id)
    }, 600))
  }

  async function saveNote(id: string, retry = false) {
    const draft = noteDrafts.get(id)
    if (!draft || (draft.status !== 'pending' && !(retry && draft.status === 'failed'))) return
    cancelAutosave(id)
    draft.status = 'saving'
    // A later blur or timer can queue the latest edit while this write is pending.
    if (saving.has(draft)) return
    saving.add(draft)
    try {
      while (noteDrafts.get(id) === draft && draft.status === 'saving' && draft.text !== undefined) {
        const note = draft.text
        try {
          await updateHighlight(id, { note }, draft.documentId)
          if (draft.text === note) {
            draft.text = undefined
            draft.status = 'saved'
          }
        } catch {
          if (draft.text === note) draft.status = 'failed'
        }
      }
    } finally {
      saving.delete(draft)
    }
  }

  function flushNotes(documentId: string) {
    for (const [id, draft] of noteDrafts) {
      if (draft.documentId === documentId && draft.status === 'pending') void saveNote(id)
    }
  }

  async function removeHighlight(id: string, documentId = owner(id)) {
    // Delete only through the document the highlight is cached under.
    const cached = owner(id)
    if (!cached || cached !== documentId) throw new Error('请先打开 PDF 并加载批注后重试')
    const document = useDocumentStore().getDocument(cached)
    if (document && document.type !== 'pdf') throw new Error('此功能仅支持 PDF 文档')
    await requirePdfDocument(cached)
    await window.db.highlight.remove(id)
    cancelAutosave(id)
    noteDrafts.delete(id)
    publish(cached, (highlightsByDocument.value[cached] ?? []).filter(highlight => highlight.id !== id))
  }

  async function restoreHighlight(highlight: Highlight) {
    await requirePdfDocument(highlight.documentId)
    await window.db.highlight.create(highlight)
    const rows = highlightsByDocument.value[highlight.documentId] ?? []
    publish(highlight.documentId, [...rows.filter(row => row.id !== highlight.id), highlight]
      .sort((a, b) => a.createdAt - b.createdAt))
  }

  return {
    highlightsByDocument, addHighlight, loadHighlights, updateHighlight, removeHighlight, restoreHighlight,
    noteDrafts, editNote, saveNote, flushNotes,
  }
})
