import { extractPdfDocument } from '../pdfDocument'
import { buildSag2Index, parseSag2Index, type Sag2Index } from './index'

interface LoadedIndex {
  index: Sag2Index
  pages: string[]
}

interface CachedIndex extends LoadedIndex {
  raw: string
  pagesJson: string
}

/** Reuse validated indexes and replace stored records only after a complete build. */
export function createSag2Store() {
  const pending = new Map<string, Promise<LoadedIndex>>()
  const cache = new Map<string, CachedIndex>()

  function remember(paperId: string, record: CachedIndex) {
    cache.delete(paperId)
    cache.set(paperId, record)
    if (cache.size > 8) cache.delete(cache.keys().next().value!)
  }

  async function load(paperId: string, force = false): Promise<LoadedIndex> {
    const existing = pending.get(paperId)
    if (existing) {
      if (!force) return existing
      // A rebuild must run after an older load, even if that load failed.
      await existing.catch(() => {})
      return load(paperId, true)
    }

    const job = (async () => {
      if (!force) {
        const stored = await window.db.index.get(paperId)
        if (stored) {
          const cached = cache.get(paperId)
          if (cached?.raw === stored.indexJson && cached.pagesJson === stored.pagesJson) {
            remember(paperId, cached)
            return { index: cached.index, pages: cached.pages }
          }
          let pages: string[] | undefined
          try {
            pages = JSON.parse(stored.pagesJson)
          } catch { /* Rebuild damaged records from the PDF. */ }
          const index = pages && parseSag2Index(stored.indexJson, pages)
          if (index?.paperId === paperId && pages) {
            remember(paperId, { raw: stored.indexJson, pagesJson: stored.pagesJson, index, pages })
            return { index, pages }
          }
        }
      }
      const base64 = await window.db.document.readPdfSource(paperId)
      if (!base64) throw new Error('PDF 原文件缺失，请在文献库中打开该文档，点击「选择原始文件补回」。')
      const doc = await extractPdfDocument(base64)
      const index = buildSag2Index(paperId, doc)
      const raw = JSON.stringify(index)
      const pagesJson = JSON.stringify(doc.pages)
      await window.db.index.set(paperId, raw, pagesJson)
      remember(paperId, { raw, pagesJson, index, pages: doc.pages })
      return { index, pages: doc.pages }
    })()
    pending.set(paperId, job)
    try {
      return await job
    } finally {
      pending.delete(paperId)
    }
  }

  return { load }
}
