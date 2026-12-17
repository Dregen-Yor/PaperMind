import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { KnowledgeBase, LocalDocument, DocumentMetadataPatch } from '../types/document'
import { useVisualSummaryStore } from './visualSummary'

export const useDocumentStore = defineStore('document', () => {
  const documents = ref<LocalDocument[]>([])
  const knowledgeBases = ref<KnowledgeBase[]>([])
  const pageCounts = ref(new Map<string, number>())
  const countKey = (row: LocalDocument) => 'document-pages:' + row.id + ':' + row.sourceHash
  function rememberPages(id: string, count: number) {
    const row = getDocument(id)
    if (row?.type !== 'pdf' || !Number.isSafeInteger(count) || count < 1) return
    pageCounts.value.set(id, count)
    try { localStorage.setItem(countKey(row), String(count)) } catch { /* Memory only. */ }
  }
  function restorePages(row: LocalDocument) {
    if (row.type !== 'pdf') return
    try {
      const count = Number(localStorage.getItem(countKey(row)))
      if (Number.isSafeInteger(count) && count > 0) pageCounts.value.set(row.id, count)
    } catch { /* Cache unavailable. */ }
  }
  function forgetPages(row: LocalDocument) {
    pageCounts.value.delete(row.id)
    try { localStorage.removeItem(countKey(row)) } catch { /* Cache unavailable. */ }
  }
  const loaded = ref(false)
  const pdfDocuments = computed(() => documents.value.filter(document => document.type === 'pdf'))
  const revisions = new Map<string, number>()
  function revise(id: string) { revisions.set(id, (revisions.get(id) ?? 0) + 1) }
  let loading: Promise<void> | undefined
  async function init() {
    if (loaded.value) return
    if (loading) return loading
    loading = (async () => {
      const [bases, rows] = await Promise.all([window.db.kb.list(), window.db.document.list()])
      knowledgeBases.value = bases
      documents.value = rows
      rows.forEach(restorePages)
      loaded.value = true
    })()
    try { await loading } finally { loading = undefined }
  }
  function getDocument(id: string) { return documents.value.find(document => document.id === id) }
  function acceptDocument(document: LocalDocument) {
    revise(document.id)
    const index = documents.value.findIndex(row => row.id === document.id)
    const previous = documents.value[index]
    if (previous && previous.sourceHash !== document.sourceHash) forgetPages(previous)
    if (!previous || previous.sourceHash !== document.sourceHash) restorePages(document)
    if (index < 0) documents.value.unshift(document)
    else documents.value[index] = document
  }
  async function reconcileDocument(id: string) {
    const revision = revisions.get(id) ?? 0
    const document = await window.db.document.get(id)
    // A mutation completed while this native read was in flight; its result wins.
    if ((revisions.get(id) ?? 0) !== revision) return getDocument(id) ?? null
    if (document && knowledgeBases.value.some(kb => kb.id === document.knowledgeBaseId)) {
      acceptDocument(document)
      return document
    }
    if (getDocument(id)) {
      revise(id)
      documents.value = documents.value.filter(document => document.id !== id)
    }
    return null
  }
  async function updateDocument(id: string, patch: DocumentMetadataPatch, expected?: DocumentMetadataPatch) {
    revise(id)
    const document = expected ? await window.db.document.update(id, patch, expected)
      : await window.db.document.update(id, patch)
    acceptDocument(document)
  }
  async function removeDocument(id: string) {
    revise(id)
    if (getDocument(id)?.type === 'pdf') useVisualSummaryStore().cancel('paper', id)
    await window.db.document.remove(id)
    const removed = getDocument(id)
    if (removed) forgetPages(removed)
    revise(id)
    documents.value = documents.value.filter(document => document.id !== id)
  }
  const pendingNames = new Set<string>()
  const nameKey = (name: string) => name.normalize('NFKC').trim().toLowerCase()
  async function addKnowledgeBase(name: string, description: string, color: string) {
    name = name.trim()
    const key = nameKey(name)
    if (!key) throw new Error('请输入知识库名称')
    if (pendingNames.has(key) || knowledgeBases.value.some(kb => nameKey(kb.name) === key)) {
      throw new Error('已有同名知识库，请更换名称')
    }
    const kb = { id: crypto.randomUUID(), name, description, color, createdAt: Date.now() }
    pendingNames.add(key)
    try { await window.db.kb.create(kb) } finally { pendingNames.delete(key) }
    knowledgeBases.value.push(kb)
    return kb
  }
  async function renameKnowledgeBase(id: string, name: string) {
    const updated = await window.db.kb.rename(id, name.trim())
    const kb = knowledgeBases.value.find(item => item.id === id)
    if (kb) kb.name = updated.name
  }
  async function removeKnowledgeBase(id: string) {
    for (const document of pdfDocuments.value.filter(row => row.knowledgeBaseId === id)) {
      useVisualSummaryStore().cancel('paper', document.id)
    }
    for (const document of documents.value.filter(row => row.knowledgeBaseId === id)) revise(document.id)
    await window.db.kb.remove(id)
    documents.value.filter(row => row.knowledgeBaseId === id).forEach(forgetPages)
    for (const document of documents.value.filter(row => row.knowledgeBaseId === id)) revise(document.id)
    documents.value = documents.value.filter(document => document.knowledgeBaseId !== id)
    knowledgeBases.value = knowledgeBases.value.filter(kb => kb.id !== id)
  }
  return { documents, pageCounts, rememberPages, pdfDocuments, knowledgeBases, loaded, init, getDocument, acceptDocument, reconcileDocument, updateDocument, removeDocument, addKnowledgeBase, renameKnowledgeBase, removeKnowledgeBase }
})

// Recheck the authoritative native type for direct calls and stale selections.
export async function requirePdfDocument(id: string) {
  const document = await window.db.document.get(id)
  if (!document || document.type !== 'pdf') throw new Error('此功能仅支持 PDF 文档，请选择 PDF 后重试')
  return document
}
