import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { useDocumentStore } from './document'

export type ImportStatus = 'pending' | 'parsing' | 'saving' | 'done' | 'error' | 'skipped'
export interface ImportItem {
  id: string
  name: string
  targetName: string
  status: ImportStatus
  error?: string
}
interface ImportBatch {
  target: { id: string; name: string }
  item: ImportItem
  resolve: (openDocumentId: string) => void
}

export const useLibraryImportStore = defineStore('libraryImport', () => {
  const documents = useDocumentStore()
  const items = ref<ImportItem[]>([])
  const showPanel = ref(false)
  const running = ref(false)
  const queue: ImportBatch[] = []
  const doneCount = computed(() => items.value.filter(item => ['done', 'error', 'skipped'].includes(item.status)).length)
  const allDone = computed(() => items.value.length > 0 && doneCount.value === items.value.length)
  const hasError = computed(() => items.value.some(item => item.status === 'error'))
  const percent = computed(() => items.value.length ? Math.round(doneCount.value / items.value.length * 100) : 0)

  function enqueueNative(knowledgeBaseId: string): Promise<string> {
    if (!running.value) items.value = []
    const target = { id: knowledgeBaseId, name: documents.knowledgeBases.find(kb => kb.id === knowledgeBaseId)?.name ?? '所选知识库' }
    const item = reactive<ImportItem>({ id: crypto.randomUUID(), name: '选择文档', targetName: target.name, status: 'pending' })
    items.value.push(item)
    showPanel.value = true
    const completion = new Promise<string>(resolve => queue.push({ target, item, resolve }))
    if (!running.value) { running.value = true; void drainQueue() }
    return completion
  }
  async function canOpen(id: string) {
    const current = await documents.reconcileDocument(id)
    if (!current) return false
    const sourceUrl = await window.db.document.sourceUrl(id)
    return !!sourceUrl && !!documents.getDocument(id)
  }
  async function drainQueue() {
    while (queue.length) {
      const batch = queue.shift()!
      let openDocumentId = ''
      try {
        if (!documents.knowledgeBases.some(kb => kb.id === batch.target.id)) throw new Error('目标知识库已删除')
        batch.item.status = 'parsing'
        // Remember missing sources before the native importer repairs them in place.
        const missingSources = new Set((await Promise.all(documents.documents.map(async document => {
          try { return await window.db.document.sourceUrl(document.id) ? '' : document.id }
          catch { return '' }
        }))).filter(Boolean))
        const existingIds = new Set(documents.documents.map(document => document.id))
        const results = await window.db.document.selectAndImport(batch.target.id)
        const duplicates = results.map(result => {
          if (!result.success) return false
          const duplicate = existingIds.has(result.document.id)
          existingIds.add(result.document.id)
          return duplicate
        })
        // Reconcile every native success before any dialog can suspend the batch.
        // Never reinsert a returned DTO after the user has deleted or edited it.
        const reconciled = await Promise.all(results.map(async result => {
          if (!result.success) return { document: null, failed: false }
          try { return { document: await documents.reconcileDocument(result.document.id), failed: false } }
          catch { return { document: null, failed: true } }
        }))
        const entries = results.map(result => reactive<ImportItem>({
          id: crypto.randomUUID(), name: result.success ? result.document.sourceName : result.sourceName,
          targetName: batch.target.name, status: 'pending',
        }))
        const position = items.value.findIndex(item => item.id === batch.item.id)
        items.value.splice(position, 1, ...entries)
        for (let index = 0; index < results.length; index++) {
          const result = results[index]!, item = entries[index]!
          if (!result.success) {
            item.status = 'error'
            item.error = result.error.message
            continue
          }
          const reconciledResult = reconciled[index]!
          if (reconciledResult.failed) {
            item.status = 'error'
            item.error = '无法确认文档状态，请重新导入或刷新文献库'
            continue
          }
          const existing = documents.getDocument(result.document.id)
          if (!reconciledResult.document || !existing) { item.status = 'skipped'; continue }
          if (!duplicates[index]) { item.status = 'done'; continue }
          if (!missingSources.has(existing.id)) {
            try {
              await ElMessageBox.confirm(`《${existing.title || existing.sourceName}》已在库中，是否打开现有条目？`, '重复导入', {
                type: 'info', confirmButtonText: '打开现有条目', cancelButtonText: '跳过',
              })
            } catch { item.status = 'skipped'; continue }
          }
          if (await canOpen(existing.id).catch(() => false)) { item.status = 'done'; openDocumentId = existing.id }
          else item.status = 'skipped'
        }
      } catch {
        batch.item.status = 'error'
        batch.item.error = '无法导入文档，请确认目标知识库仍存在并重新导入'
      }
      if (openDocumentId && !await canOpen(openDocumentId).catch(() => false)) openDocumentId = ''
      batch.resolve(openDocumentId)
    }
    running.value = false
    if (!items.value.length) showPanel.value = false
  }
  return { items, showPanel, running, doneCount, allDone, hasError, percent, enqueueNative }
})
