import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, shallowRef, watch, type Component } from 'vue'
import type {
  DocumentCapabilities, DocumentDescriptor, DocumentError, DocumentErrorCode,
  DocumentLocation, DocumentPosition, DocumentSelection, LocalDocumentType,
} from '../types/document'
import { documentPositionKey, reduceDocumentReaderState, type DocumentReaderState } from '../utils/documentReader'

export interface DocumentOutlineItem {
  id: string
  title: string
  level: number
  location: DocumentLocation
}

export interface DocumentSearchResult {
  matchStart?: number
  id: string
  text: string
  location: DocumentLocation
}

export interface DocumentTypography {
  fontSize: number
  lineHeight: number
  /** Maximum readable width in ch; flow renderers may support this optional setting. */
  contentWidth?: number
}

export interface DocumentRendererContext {
  signal: AbortSignal
  isCurrent: () => boolean
}

/** A fresh component instance belongs to one source generation only.
 * Adapters own their DOM/listeners/observers and release them in dispose,
 * including resources created by work that finishes after cancellation.
 */
export interface DocumentRendererExpose {
  /** Expose a reactive object (or reactive getter) when capabilities can change. */
  readonly capabilities: DocumentCapabilities
  readonly pageState?: { page: number; total: number; scale: number }
  fitToWidth?(): Promise<void> | void
  load(source: DocumentDescriptor, generation: number, context: DocumentRendererContext): Promise<void>
  outline(): Promise<DocumentOutlineItem[]>
  search(query: string, onIncomplete?: (skippedPages: number) => void, current?: () => boolean): Promise<DocumentSearchResult[]>
  navigate(location: DocumentLocation): Promise<void>
  getPosition(): DocumentPosition
  restorePosition(position: DocumentPosition): Promise<void>
  getSelection(): DocumentSelection | null
  dispose(): Promise<void>
  setZoom?(scale: number): Promise<void> | void
  setTypography?(settings: DocumentTypography): Promise<void> | void
}

export interface RendererRegistration {
  type: LocalDocumentType
  load: () => Promise<Component | { default: Component }>
}

export interface DocumentRendererRegistry {
  resolve(type: LocalDocumentType): RendererRegistration
}

const documentTypes = new Set(['pdf', 'docx', 'markdown'])

export function createDocumentRendererRegistry(entries: RendererRegistration[]): DocumentRendererRegistry {
  const registrations = new Map<LocalDocumentType, RendererRegistration>()
  for (const entry of entries) {
    if (!documentTypes.has(entry.type)) throw new Error('未知文档 renderer 类型')
    if (registrations.has(entry.type)) throw new Error('重复文档 renderer 注册')
    registrations.set(entry.type, entry)
  }
  return {
    resolve(type) {
      const registration = documentTypes.has(type) ? registrations.get(type) : undefined
      if (!registration) throw new Error('文档 renderer 未配置')
      return registration
    },
  }
}

export type DocumentRecoveryAction = 'back' | 'repair' | 'reimport' | 'open-external' | 'retry'

export const documentErrorPresentation: Record<DocumentErrorCode, { message: string; actions: DocumentRecoveryAction[] }> = {
  DOCUMENT_NOT_FOUND: { message: '未找到这份文档，请返回文献库。', actions: ['back'] },
  SOURCE_FILE_MISSING: { message: '找不到原文件，请选择同一份原文件补回。', actions: ['repair', 'back'] },
  UNSUPPORTED_FORMAT: { message: '暂不支持此格式。支持 PDF、DOCX 和 Markdown。', actions: ['back'] },
  INVALID_SIGNATURE: { message: '文件内容与格式不符，请重新导入。', actions: ['reimport', 'back'] },
  CORRUPT_DOCUMENT: { message: '文档已损坏，请重新导入或在外部应用中打开。', actions: ['reimport', 'open-external'] },
  PDF_EMPTY: { message: 'PDF 没有可读取的页面', actions: ['back'] },
  PDF_PASSWORD_PROTECTED: {
    message: '该 PDF 受密码保护，当前不支持直接打开加密 PDF。请使用外部应用打开，或先解密再导入。',
    actions: ['open-external', 'back'],
  },
  RESOURCE_MISSING: { message: '部分图片或资源缺失，仍可阅读文档正文。', actions: [] },
  ACCESS_DENIED: { message: '无法访问文档，请检查文件权限或在外部应用中打开。', actions: ['open-external', 'back'] },
  SIZE_LIMIT_EXCEEDED: { message: '文档超过大小限制，请导入较小的文件。', actions: ['reimport', 'back'] },
  RENDERER_FAILED: { message: '文档未能显示，请重试或在外部应用中打开。', actions: ['retry', 'open-external'] },
}

function safeError(error: unknown): DocumentError {
  const code = typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' && Object.hasOwn(documentErrorPresentation, error.code)
    ? error.code as DocumentErrorCode : 'RENDERER_FAILED'
  return { code, message: documentErrorPresentation[code].message, recoverable: documentErrorPresentation[code].actions.length > 0 }
}

function validPosition(value: unknown): value is DocumentPosition {
  if (!value || typeof value !== 'object' || !('mode' in value)) return false
  if (value.mode === 'page') {
    return 'page' in value && Number.isSafeInteger(value.page) && Number(value.page) >= 1
      && (!('y' in value) || (typeof value.y === 'number' && Number.isFinite(value.y) && value.y >= 0 && value.y <= 1))
  }
  return value.mode === 'flow' && 'scrollRatio' in value && typeof value.scrollRatio === 'number'
    && Number.isFinite(value.scrollRatio) && value.scrollRatio >= 0 && value.scrollRatio <= 1
    && (!('anchor' in value) || (typeof value.anchor === 'string' && value.anchor.length <= 2000))
}

interface ReaderSession {
  generation: number
  source: DocumentDescriptor
  abort: AbortController
  adapter?: DocumentRendererExpose
  ready: boolean
  disposed: boolean
}

export function useDocumentReader(options: {
  document: () => DocumentDescriptor | null
  registry: () => DocumentRendererRegistry
}) {
  const state = shallowRef<DocumentReaderState>({ phase: 'idle', generation: 0 })
  const component = shallowRef<Component | null>(null)
  const activeDocument = shallowRef<DocumentDescriptor | null>(null)
  const activeRenderer = shallowRef<DocumentRendererExpose | null>(null)
  const capabilities = computed<DocumentCapabilities | null>(() => activeRenderer.value
    ? { ...activeRenderer.value.capabilities } : null)
  const outline = shallowRef<DocumentOutlineItem[]>([])
  const outlineStatus = shallowRef<'loading' | 'loaded' | 'failed'>('loaded')
  const results = shallowRef<DocumentSearchResult[]>([])
  const searchError = shallowRef('')
  const warning = shallowRef<DocumentError | null>(null)
  const searching = shallowRef(false)
  let generation = 0
  let searchGeneration = 0
  let outlineGeneration = 0
  let session: ReaderSession | undefined
  let disposeBarrier: Promise<void> = Promise.resolve()
  let cleanupFailed = false
  const disposedAdapters = new WeakSet<DocumentRendererExpose>()

  const current = (candidate: ReaderSession) => session === candidate && candidate.generation === generation && !candidate.disposed
  const transition = (action: Parameters<typeof reduceDocumentReaderState>[1]) => {
    state.value = reduceDocumentReaderState(state.value, action)
  }

  function savePosition(candidate = session) {
    if (!candidate?.ready || !candidate.adapter || candidate.disposed) return
    try {
      const position = candidate.adapter.getPosition()
      if (validPosition(position)) localStorage.setItem(documentPositionKey(candidate.source.id, candidate.source.sourceHash), JSON.stringify(position))
    } catch { /* Reading continues when storage is unavailable. */ }
  }

  function dispose(candidate: ReaderSession | undefined) {
    if (!candidate || candidate.disposed) return
    savePosition(candidate)
    candidate.disposed = true
    candidate.abort.abort()
    if (activeRenderer.value === candidate.adapter) activeRenderer.value = null
    if (candidate.adapter) disposeAdapter(candidate.adapter)
  }

  function disposeAdapter(adapter: DocumentRendererExpose) {
    if (disposedAdapters.has(adapter)) return
    disposedAdapters.add(adapter)
    // Start while child refs still exist; mounting waits for asynchronous cleanup too.
    const cleanup = (async () => {
      try { await adapter.dispose() } catch { cleanupFailed = true }
    })()
    disposeBarrier = Promise.all([disposeBarrier, cleanup]).then(() => {})
  }

  async function activate(reload = false) {
    const previous = state.value
    const source = options.document()
    generation++
    searchGeneration++
    dispose(session)
    session = undefined
    component.value = null
    activeRenderer.value = null
    outline.value = []
    outlineStatus.value = 'loaded'
    results.value = []
    searchError.value = ''
    warning.value = null
    searching.value = false
    activeDocument.value = source ? { ...source } : null
    if (!source) {
      transition({ type: 'RESET', generation: state.value.generation })
      state.value = { phase: 'idle', generation }
      return
    }
    state.value = reload && previous.phase === 'ready'
      ? { ...reduceDocumentReaderState(previous, { type: 'RELOADING', generation: previous.generation }), generation }
      : { phase: 'loading', generation }
    const candidate: ReaderSession = { source: { ...source }, generation, ready: false, disposed: false, abort: new AbortController() }
    session = candidate
    try {
      await disposeBarrier
      await nextTick()
      if (!current(candidate)) return
      if (cleanupFailed) {
        cleanupFailed = false
        throw new Error('Renderer cleanup failed')
      }
      const loaded = await options.registry().resolve(source.type).load()
      if (!current(candidate)) return
      component.value = markRaw('default' in loaded ? loaded.default : loaded)
    } catch (error) {
      reportError(error, candidate.generation)
    }
  }

  async function attach(adapter: DocumentRendererExpose, eventGeneration: number) {
    const candidate = session
    if (!candidate || !current(candidate) || candidate.generation !== eventGeneration) {
      disposeAdapter(adapter)
      return
    }
    candidate.adapter = adapter
    activeRenderer.value = adapter
    try {
      // Publish capability chrome before any adapter measurement or position restoration.
      await nextTick()
      if (!current(candidate)) return
      await initializeStep(candidate, () => adapter.load(candidate.source, candidate.generation, { signal: candidate.abort.signal, isCurrent: () => current(candidate) }))
      await nextTick()
      if (!current(candidate)) return
      let position: unknown
      try { position = JSON.parse(localStorage.getItem(documentPositionKey(candidate.source.id, candidate.source.sourceHash)) ?? 'null') } catch { /* Ignore invalid or unavailable storage. */ }
      if (validPosition(position)) {
        const savedPosition = position
        await initializeStep(candidate, () => adapter.restorePosition(savedPosition))
      }
      if (!current(candidate)) return
      candidate.ready = true
      transition({ type: 'READY', generation: candidate.generation })
      if (activeDocument.value?.type !== 'pdf') void refreshOutline(candidate)
    } catch (error) {
      reportError(error, candidate.generation)
    }
  }

  async function initializeStep(candidate: ReaderSession, operation: () => Promise<void>) {
    try {
      await operation()
    } catch (error) {
      if (safeError(error).code !== 'RESOURCE_MISSING') throw error
      reportError(error, candidate.generation)
    }
  }

  async function refreshOutline(candidate: ReaderSession) {
    if (!current(candidate) || !candidate.adapter || !capabilities.value?.outline) return
    const request = ++outlineGeneration
    const isCurrent = () => current(candidate) && request === outlineGeneration && capabilities.value?.outline
    outlineStatus.value = 'loading'
    try {
      const items = await candidate.adapter.outline()
      if (!isCurrent()) return
      outline.value = items
      outlineStatus.value = 'loaded'
    } catch (error) {
      if (!isCurrent()) return
      outline.value = []
      outlineStatus.value = 'failed'
      const safe = safeError(error)
      if (safe.code === 'RESOURCE_MISSING') warning.value = safe
    }
  }

  watch(() => capabilities.value?.search, enabled => {
    if (!enabled) {
      searchGeneration++
      results.value = []
      searchError.value = ''
      searching.value = false
    }
  }, { flush: 'sync' })
  watch(() => capabilities.value?.outline, enabled => {
    outlineGeneration++
    outline.value = []
    outlineStatus.value = 'loaded'
    if (enabled && session?.ready) void refreshOutline(session)
  }, { flush: 'sync' })

  function reportError(error: unknown, eventGeneration: number) {
    if (!session || !current(session) || session.generation !== eventGeneration) return
    const safe = safeError(error)
    if (safe.code === 'RESOURCE_MISSING') {
      warning.value = safe
      return
    }
    if (state.value.phase === 'ready') transition({ type: 'RELOADING', generation: eventGeneration })
    transition({ type: 'FAILED', generation: eventGeneration, error: safe })
    activeRenderer.value = null
    component.value = null
    dispose(session)
  }

  async function search(query: string) {
    const candidate = session
    const request = ++searchGeneration
    results.value = []
    searchError.value = ''
    if (!candidate?.ready || !current(candidate) || !candidate.adapter || !capabilities.value?.search || !query.trim()) {
      searching.value = false
      return
    }
    searching.value = true
    const isCurrent = () => current(candidate) && request === searchGeneration && capabilities.value?.search
    try {
      const found = await candidate.adapter.search(query, skippedPages => {
        if (isCurrent()) searchError.value = `有 ${skippedPages} 页文字提取失败，搜索结果可能不完整。请重试。`
      }, () => !!isCurrent())
      if (isCurrent()) results.value = found
    } catch {
      if (isCurrent()) searchError.value = '搜索失败，请重试。'
    } finally {
      if (isCurrent()) searching.value = false
    }
  }

  async function run(operation: (adapter: DocumentRendererExpose) => Promise<void> | void, capability?: keyof DocumentCapabilities): Promise<boolean> {
    const candidate = session
    if (!candidate?.ready || !current(candidate) || !candidate.adapter || (capability && !capabilities.value?.[capability])) return false
    try {
      await operation(candidate.adapter)
      if (!current(candidate) || (capability && !capabilities.value?.[capability])) return false
      savePosition(candidate)
      return true
    } catch (error) {
      reportError(error, candidate.generation)
      return false
    }
  }

  function persist(eventGeneration: number) {
    if (session && current(session) && session.generation === eventGeneration) savePosition(session)
  }

  function reload(expectedGeneration = generation) {
    if (generation === expectedGeneration) return activate(true)
    return Promise.resolve()
  }

  watch([
    () => options.document()?.id, () => options.document()?.sourceHash,
    () => options.document()?.sourceUrl, () => options.document()?.type, options.registry,
  ], () => { void activate() }, { immediate: true, flush: 'sync' })
  const pagehide = () => { if (session && current(session)) savePosition(session) }
  onMounted(() => window.addEventListener('pagehide', pagehide))
  onBeforeUnmount(() => {
    generation++
    searchGeneration++
    dispose(session)
    session = undefined
    window.removeEventListener('pagehide', pagehide)
  })

  return {
    state, component, activeDocument, capabilities, outline, outlineStatus, results, searching, searchError, warning,
    pageState: computed(() => activeRenderer.value?.pageState),
    canFitWidth: computed(() => !!activeRenderer.value?.fitToWidth),
    fitToWidth: () => run(adapter => adapter.fitToWidth?.(), 'zoom'),
    busy: computed(() => state.value.phase === 'loading' || state.value.phase === 'reloading'),
    requestOutline() {
      if (session?.ready && activeDocument.value?.type === 'pdf' && !outline.value.length && outlineStatus.value !== 'loading') {
        void refreshOutline(session)
      }
    },
    attach, reportError, search, persist, reload,
    navigate: (location: DocumentLocation) => run(adapter => adapter.navigate(location)),
    turnPage: (delta: number) => run(adapter => {
      const position = adapter.pageState ? { mode: 'page' as const, page: adapter.pageState.page } : adapter.getPosition()
      if (position.mode === 'page') return adapter.navigate({ position: { mode: 'page', page: Math.max(1, position.page + delta) } })
    }, 'paginated'),
    setZoom: (scale: number) => run(adapter => adapter.setZoom?.(scale), 'zoom'),
    setTypography: (settings: DocumentTypography) => run(adapter => adapter.setTypography?.(settings), 'typography'),
  }
}
