import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { LocalDocument, DocumentMetadataPatch } from '../types/document'
import type { KnowledgeBase } from '../types/paper'
import { usePaperStore } from './paper'
import { useVisualSummaryStore } from './visualSummary'

export const useDocumentStore = defineStore('document', () => {
  const documents = ref<LocalDocument[]>([])
  const knowledgeBases = ref<KnowledgeBase[]>([])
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
      loaded.value = true
      projectPdfs()
    })()
    try { await loading } finally { loading = undefined }
  }
  function projectPdfs() {
    const legacy = usePaperStore()
    legacy.loaded = loaded.value
    legacy.knowledgeBases = knowledgeBases.value
    legacy.papers = pdfDocuments.value.map(document => ({
      id: document.id, knowledgeBaseId: document.knowledgeBaseId, title: document.title,
      authors: document.creators, abstract: document.description, year: document.year,
      tags: document.tags, status: document.status, fileName: document.sourceName,
      fileHash: document.sourceHash, addedAt: document.addedAt,
    }))
  }
  function getDocument(id: string) { return documents.value.find(document => document.id === id) }
  function acceptDocument(document: LocalDocument) {
    revise(document.id)
    const index = documents.value.findIndex(row => row.id === document.id)
    if (index < 0) documents.value.unshift(document)
    else documents.value[index] = document
    projectPdfs()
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
      projectPdfs()
    }
    return null
  }
  async function updateDocument(id: string, patch: DocumentMetadataPatch) {
    revise(id)
    const document = await window.db.document.update(id, patch)
    acceptDocument(document)
  }
  async function removeDocument(id: string) {
    revise(id)
    if (getDocument(id)?.type === 'pdf') useVisualSummaryStore().cancel('paper', id)
    await window.db.document.remove(id)
    revise(id)
    documents.value = documents.value.filter(document => document.id !== id)
    projectPdfs()
  }
  async function addKnowledgeBase(name: string, description: string, color: string) {
    const kb = { id: crypto.randomUUID(), name, description, color, createdAt: Date.now() }
    await window.db.kb.create(kb)
    knowledgeBases.value.push(kb)
    projectPdfs()
    return kb
  }
  async function removeKnowledgeBase(id: string) {
    for (const document of pdfDocuments.value.filter(row => row.knowledgeBaseId === id)) {
      useVisualSummaryStore().cancel('paper', document.id)
    }
    for (const document of documents.value.filter(row => row.knowledgeBaseId === id)) revise(document.id)
    await window.db.kb.remove(id)
    for (const document of documents.value.filter(row => row.knowledgeBaseId === id)) revise(document.id)
    documents.value = documents.value.filter(document => document.knowledgeBaseId !== id)
    knowledgeBases.value = knowledgeBases.value.filter(kb => kb.id !== id)
    projectPdfs()
  }
  return { documents, pdfDocuments, knowledgeBases, loaded, init, getDocument, acceptDocument, reconcileDocument, updateDocument, removeDocument, addKnowledgeBase, removeKnowledgeBase }
})

// Recheck the authoritative native type for direct calls and stale selections.
export async function requirePdfDocument(id: string) {
  const document = await window.db.document.get(id)
  if (!document || document.type !== 'pdf') throw new Error('此功能仅支持 PDF 文档，请选择 PDF 后重试')
  return document
}
