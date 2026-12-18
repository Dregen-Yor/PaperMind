import { ensurePdfAnalysis } from '../pdfAnalysisService'
import { isValidPdfAnalysis } from '../pdfAnalysisValidation'
import { buildSag2Document, parseSag2Index, type Sag2Index } from './index'

interface LoadedIndex {
  index: Sag2Index
  pages: string[]
}

interface CachedIndex extends LoadedIndex {
  raw: string
  pagesJson: string
}

interface PendingLoad {
  controller: AbortController
  consumers: Set<() => void>
  promise: Promise<LoadedIndex>
}

function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onCancel: () => void,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onCancel()
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onCancel()
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

/** Reuse validated v4 indexes verified against canonical `PdfAnalysis`, and rebuild on miss, restore, or version mismatch. */
export function createSag2Store() {
  const pending = new Map<string, PendingLoad>()
  const cache = new Map<string, CachedIndex>()

  function remember(paperId: string, record: CachedIndex) {
    cache.delete(paperId)
    cache.set(paperId, record)
    if (cache.size > 8) cache.delete(cache.keys().next().value!)
  }

  async function load(paperId: string, force = false, signal?: AbortSignal): Promise<LoadedIndex> {
    signal?.throwIfAborted()
    const existing = pending.get(paperId)
    if (existing && !existing.controller.signal.aborted) {
      if (!force) {
        const cleanup = () => {
          existing.consumers.delete(cleanup)
          if (existing.consumers.size === 0) {
            if (pending.get(paperId) === existing) pending.delete(paperId)
            existing.controller.abort()
          }
        }
        existing.consumers.add(cleanup)
        try {
          return await waitWithSignal(existing.promise, signal, cleanup)
        } finally {
          existing.consumers.delete(cleanup)
        }
      }
      // A rebuild must run after an older load, even if that load failed.
      await waitWithSignal(existing.promise.catch(() => {}), signal, () => {})
      return load(paperId, true, signal)
    }

    const controller = new AbortController()
    const entry: PendingLoad = {
      controller,
      consumers: new Set(),
      promise: (async () => {
        const doc = await window.db.document.get(paperId)
        controller.signal.throwIfAborted()
        const rawSourceHash = doc?.type === 'pdf' ? doc.sourceHash : undefined
        const validManagedHash = typeof rawSourceHash === 'string' && /^[a-f0-9]{64}$/.test(rawSourceHash)
          ? rawSourceHash
          : undefined

        if (!force && validManagedHash) {
          const stored = await window.db.index.get(paperId)
          controller.signal.throwIfAborted()
          if (stored) {
            const cached = cache.get(paperId)
            if (cached?.raw === stored.indexJson && cached.pagesJson === stored.pagesJson
              && cached.index.sourceHash === validManagedHash) {
              remember(paperId, cached)
              return { index: cached.index, pages: cached.pages }
            }
            let pages: string[] | undefined
            try {
              pages = JSON.parse(stored.pagesJson)
            } catch { /* Rebuild damaged records from the canonical analysis. */ }
            let canonicalAnalysis: Awaited<ReturnType<typeof ensurePdfAnalysis>> | undefined
            if (pages && window.db?.documentStructure?.get) {
              const cachedAnalysis = await window.db.documentStructure.get(paperId)
              controller.signal.throwIfAborted()
              if (cachedAnalysis && isValidPdfAnalysis(cachedAnalysis, { documentId: paperId, sourceHash: validManagedHash })) {
                canonicalAnalysis = cachedAnalysis
              }
            }
            // Strictly require BOTH a valid managed sourceHash AND independent canonical PdfAnalysis
            // before accepting any persisted production index (blocks empty-hash restored-backup bypasses).
            const index = pages && canonicalAnalysis
              ? parseSag2Index(stored.indexJson, pages, {
                  documentId: paperId,
                  sourceHash: validManagedHash,
                  analysis: canonicalAnalysis,
                })
              : undefined
            if (index?.paperId === paperId && pages) {
              remember(paperId, { raw: stored.indexJson, pagesJson: stored.pagesJson, index, pages })
              return { index, pages }
            }
          }
        }

        const analysis = await ensurePdfAnalysis({
          documentId: paperId,
          force,
          signal: controller.signal,
          ...(validManagedHash ? { sourceHash: validManagedHash } : {}),
        })
        controller.signal.throwIfAborted()
        const { index, pages } = buildSag2Document(analysis)
        const raw = JSON.stringify(index)
        const pagesJson = JSON.stringify(pages)
        controller.signal.throwIfAborted()
        await window.db.index.set(paperId, raw, pagesJson)
        remember(paperId, { raw, pagesJson, index, pages })
        return { index, pages }
      })(),
    }

    pending.set(paperId, entry)
    entry.promise.finally(() => {
      if (pending.get(paperId) === entry) pending.delete(paperId)
    }).catch(() => {})

    const cleanup = () => {
      entry.consumers.delete(cleanup)
      if (entry.consumers.size === 0) {
        if (pending.get(paperId) === entry) pending.delete(paperId)
        entry.controller.abort()
      }
    }
    entry.consumers.add(cleanup)

    try {
      return await waitWithSignal(entry.promise, signal, cleanup)
    } finally {
      entry.consumers.delete(cleanup)
    }
  }

  return { load }
}
