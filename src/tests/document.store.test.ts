import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { requirePdfDocument, useDocumentStore } from '../stores/document'
import { useHighlightStore } from '../stores/highlight'
import type { LocalDocument } from '../types/document'

const db = () => (globalThis as any).mockDb
const row = (id: string, type: LocalDocument['type'] = 'pdf', knowledgeBaseId = 'default'): LocalDocument => ({
  id, type, knowledgeBaseId, title: id, creators: [], description: '', year: 0, tags: [], status: 'unread',
  sourceName: `${id}.${type}`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 1, updatedAt: 1,
})

describe('useDocumentStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    db().document.list.mockResolvedValue([])
    db().kb.list.mockResolvedValue([{ id: 'default', name: '默认知识库', description: '', color: '#409EFF', createdAt: 0 }])
  })

  it('loads knowledge bases and every local format once', async () => {
    db().document.list.mockResolvedValue([row('p1'), row('w1', 'docx'), row('m1', 'markdown')])
    const store = useDocumentStore()
    await Promise.all([store.init(), store.init()])
    await store.init()
    expect(db().kb.list).toHaveBeenCalledOnce()
    expect(db().document.list).toHaveBeenCalledOnce()
    expect(store.loaded).toBe(true)
    expect(store.knowledgeBases.map(kb => kb.id)).toEqual(['default'])
    expect(store.documents.map(document => document.type)).toEqual(['pdf', 'docx', 'markdown'])
    expect(store.pdfDocuments.map(document => document.id)).toEqual(['p1'])
    expect(JSON.stringify(store.documents)).not.toMatch(/fileData|filePath/)
  })

  it('appends a knowledge base and removes it with its documents', async () => {
    db().document.list.mockResolvedValue([row('p1', 'pdf', 'default'), row('w1', 'docx', 'default')])
    const store = useDocumentStore()
    await store.init()
    const created = await store.addKnowledgeBase('ML Papers', 'Machine learning', '#3db8a0')
    expect(db().kb.create).toHaveBeenCalledWith(created)
    expect(store.knowledgeBases.map(kb => kb.name)).toEqual(['默认知识库', 'ML Papers'])
    await store.removeKnowledgeBase('default')
    expect(db().kb.remove).toHaveBeenCalledWith('default')
    expect(store.documents).toEqual([])
    expect(store.knowledgeBases.map(kb => kb.id)).toEqual([created.id])
  })

  it('removes a document through the document API', async () => {
    db().document.list.mockResolvedValue([row('p1'), row('p2')])
    const store = useDocumentStore()
    await store.init()
    await store.removeDocument('p1')
    expect(db().document.remove).toHaveBeenCalledExactlyOnceWith('p1')
    expect(store.documents.map(document => document.id)).toEqual(['p2'])
    expect(store.getDocument('p1')).toBeUndefined()
  })

  it('publishes the metadata returned by the main process after an update', async () => {
    db().document.list.mockResolvedValue([row('p1')])
    const store = useDocumentStore()
    await store.init()
    await store.updateDocument('p1', { status: 'done', title: 'New' })
    expect(db().document.update).toHaveBeenCalledWith('p1', { status: 'done', title: 'New' })
    expect(store.getDocument('p1')).toMatchObject({ status: 'done', title: 'New', type: 'pdf', sourceHash: 'a'.repeat(64) })
    expect(store.pdfDocuments[0].title).toBe('New')
  })

  it('rechecks the native type before any PDF-only operation', async () => {
    db().document.get.mockResolvedValueOnce(row('w1', 'docx')).mockResolvedValueOnce(null).mockResolvedValueOnce(row('p1'))
    await expect(requirePdfDocument('w1')).rejects.toThrow('仅支持 PDF')
    await expect(requirePdfDocument('gone')).rejects.toThrow('仅支持 PDF')
    await expect(requirePdfDocument('p1')).resolves.toMatchObject({ id: 'p1', type: 'pdf' })
  })

  it('refuses to add a highlight to a non-PDF document before any write', async () => {
    db().document.get.mockResolvedValue(row('w1', 'docx'))
    await expect(useHighlightStore().addHighlight({ documentId: 'w1', text: 'x', pageNum: 1, color: '#c9a84c', note: '', startOffset: 0, endOffset: 1 }))
      .rejects.toThrow('仅支持 PDF')
    expect(db().highlight.create).not.toHaveBeenCalled()
  })
})
