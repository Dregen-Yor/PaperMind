import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { Highlight } from '../types/document'
import { requirePdfDocument, useDocumentStore } from './document'

/** Highlights and notes on PDF pages, cached per document. */
export const useHighlightStore = defineStore('highlight', () => {
  const highlightsByDocument = ref<Record<string, Highlight[]>>(Object.create(null))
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
    await requirePdfDocument(documentId)
    await window.db.highlight.update(id, patch)
    publish(documentId, (highlightsByDocument.value[documentId] ?? []).map(highlight => highlight.id === id ? { ...highlight, ...patch } : highlight))
  }

  async function removeHighlight(id: string, documentId = owner(id)) {
    // Delete only through the document the highlight is cached under.
    const cached = owner(id)
    if (!cached || cached !== documentId) throw new Error('请先打开 PDF 并加载批注后重试')
    const document = useDocumentStore().getDocument(cached)
    if (document && document.type !== 'pdf') throw new Error('此功能仅支持 PDF 文档')
    await requirePdfDocument(cached)
    await window.db.highlight.remove(id)
    publish(cached, (highlightsByDocument.value[cached] ?? []).filter(highlight => highlight.id !== id))
  }

  async function restoreHighlight(highlight: Highlight) {
    await requirePdfDocument(highlight.documentId)
    await window.db.highlight.create(highlight)
    const rows = highlightsByDocument.value[highlight.documentId] ?? []
    publish(highlight.documentId, [...rows.filter(row => row.id !== highlight.id), highlight]
      .sort((a, b) => a.createdAt - b.createdAt))
  }

  return { highlightsByDocument, addHighlight, loadHighlights, updateHighlight, removeHighlight, restoreHighlight }
})
