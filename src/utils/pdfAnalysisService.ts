import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, type PdfAnalysis,
} from '../types/pdfAnalysisCache'
import { extractPdfAnalysis } from './pdfAnalysisExtractor'
import { isValidPdfAnalysis } from './pdfAnalysisValidation'

export interface PdfAnalysisRequest {
  documentId: string
  /** Optional pre-loaded raw PDF source bytes as base64 to avoid a second IPC read. */
  base64?: string
  /** Optional known `documents.source_hash` to avoid an extra metadata lookup. */
  sourceHash?: string
  force?: boolean
  signal?: AbortSignal
  onProgress?: (message: string) => void
}

export interface PdfAnalysisSession {
  analysis: PdfAnalysis
  /** Lazily reads managed PDF base64 once per session (reusing any bytes loaded during extraction). */
  readSource: () => Promise<string>
}

interface InFlightJob {
  controller: AbortController
  consumers: Set<() => void>
  promise: Promise<{ analysis: PdfAnalysis; base64?: string }>
  progressListeners: Set<(message: string) => void>
}

const inflight = new Map<string, InFlightJob>()

function cacheKey(documentId: string, sourceHash: string) {
  return `${documentId}:${sourceHash}:${PDF_EXTRACTION_VERSION}:${PDF_STRUCTURE_VERSION}`
}

async function hashBase64Bytes(base64: string): Promise<string> {
  const binary = atob(base64.replace(/^data:application\/pdf;base64,/, ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

async function resolveSourceHash(documentId: string, known?: string, base64?: string): Promise<string> {
  if (known && /^[a-f0-9]{64}$/.test(known)) return known
  const docApi = typeof window !== 'undefined' ? window.db?.document : undefined
  if (docApi?.get) {
    const doc = await docApi.get(documentId)
    if (!doc) throw new Error('文档不存在或已被删除')
    if (doc.type !== 'pdf') throw new Error('仅 PDF 支持解析')
    return doc.sourceHash
  }
  if (base64) return hashBase64Bytes(base64)
  throw new Error('文档不存在或已被删除')
}

async function readManagedPdf(documentId: string): Promise<string> {
  const base64 = await window.db.document.readPdfSource(documentId)
  if (!base64) throw new Error('PDF 原文件缺失，请在文献库中打开该文档，点击「选择原始文件补回」。')
  return base64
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

async function acquire(request: PdfAnalysisRequest): Promise<{ analysis: PdfAnalysis; base64?: string }> {
  const { documentId, force = false, signal, onProgress } = request
  signal?.throwIfAborted()
  const sourceHash = await resolveSourceHash(documentId, request.sourceHash, request.base64)
  signal?.throwIfAborted()

  const structureApi = typeof window !== 'undefined' ? window.db?.documentStructure : undefined
  const key = cacheKey(documentId, sourceHash)

  if (!force) {
    const existing = inflight.get(key)
    if (existing && !existing.controller.signal.aborted) {
      const cleanup = () => {
        existing.consumers.delete(cleanup)
        if (onProgress) existing.progressListeners.delete(onProgress)
        if (existing.consumers.size === 0) {
          if (inflight.get(key) === existing) inflight.delete(key)
          existing.controller.abort()
        }
      }
      existing.consumers.add(cleanup)
      if (onProgress) existing.progressListeners.add(onProgress)
      try {
        return await waitWithSignal(existing.promise, signal, cleanup)
      } finally {
        existing.consumers.delete(cleanup)
        if (onProgress) existing.progressListeners.delete(onProgress)
      }
    }
  } else {
    const prior = inflight.get(key)
    if (prior) {
      await waitWithSignal(prior.promise.catch(() => {}), signal, () => {})
      signal?.throwIfAborted()
    }
  }

  // Register the shared job synchronously before awaiting SQLite so concurrent
  // cold-cache consumers never launch duplicate extractions.
  const controller = new AbortController()
  const progressListeners = new Set<(message: string) => void>()
  if (onProgress) progressListeners.add(onProgress)

  const job: InFlightJob = {
    controller,
    consumers: new Set(),
    progressListeners,
    promise: (async () => {
      if (!force && structureApi) {
        const cached = await structureApi.get(documentId)
        controller.signal.throwIfAborted()
        if (cached && isValidPdfAnalysis(cached, { documentId, sourceHash })) {
          return { analysis: cached, base64: request.base64 }
        }
      }
      const base64 = request.base64 ?? await readManagedPdf(documentId)
      controller.signal.throwIfAborted()
      const analysis = await extractPdfAnalysis({ documentId, sourceHash }, base64, {
        signal: controller.signal,
        onProgress: ({ page, pageCount, phase }) => {
          const label = phase === 'extracting'
            ? `正在解析原文结构 ${page}/${pageCount}`
            : '正在识别正文、图表、图注与公式…'
          for (const listener of progressListeners) listener(label)
        },
      })
      controller.signal.throwIfAborted()
      if (structureApi) await structureApi.put(analysis)
      return { analysis, base64 }
    })(),
  }

  inflight.set(key, job)
  job.promise.finally(() => {
    if (inflight.get(key) === job) inflight.delete(key)
  }).catch(() => {})

  const cleanup = () => {
    job.consumers.delete(cleanup)
    if (onProgress) job.progressListeners.delete(onProgress)
    if (job.consumers.size === 0) {
      if (inflight.get(key) === job) inflight.delete(key)
      job.controller.abort()
    }
  }
  job.consumers.add(cleanup)

  try {
    return await waitWithSignal(job.promise, signal, cleanup)
  } finally {
    job.consumers.delete(cleanup)
    if (onProgress) job.progressListeners.delete(onProgress)
  }
}

export async function ensurePdfAnalysis(request: PdfAnalysisRequest): Promise<PdfAnalysis> {
  const { analysis } = await acquire(request)
  return analysis
}

export async function openPdfAnalysisSession(request: PdfAnalysisRequest): Promise<PdfAnalysisSession> {
  const { analysis, base64: loaded } = await acquire(request)
  let cachedBase64 = loaded
  return {
    analysis,
    readSource: async () => {
      if (!cachedBase64) cachedBase64 = await readManagedPdf(request.documentId)
      return cachedBase64
    },
  }
}
