import { BrowserWindow, session, shell, WebContentsView } from 'electron'
import type { Session, WebContents, WebFrameMain } from 'electron'
import { revealWebCitation } from './webCitation'
import { createWebAnalysis } from './htmlSummary'
import { prepareLiveWebSummary } from './webSummaryCapture'
import { readStableLiveWebSource, setLiveWebNavigationGeneration, waitForLiveOperation } from './liveWebSource'
import { isAllowedExternalUrl, isAllowedPreviewUrl } from '../src/utils/webPreviewUrl'
import { normalizeWebEntryUrl } from '../src/utils/webPageUrl'
import type { LiveWebReadRequest, LiveWebSource, LiveWebSummaryRequest, WebCitationRequest, PreviewBounds, PreviewState, WebOpenResult } from '../src/types/webPreview'
import type { WebSummaryPreparation } from '../src/types/webSummary'
import { webSummaryTaskRegistry } from './webSummaryTasks'

// Keep Chromium's resource cache across app restarts, isolated from app pages.
const PREVIEW_PARTITION = 'persist:papermind-preview'
const controllers = new WeakMap<BrowserWindow, PreviewController>()
const configuredSessions = new WeakSet<Session>()
const blockedNotices = new WeakMap<WebContents, (message: string) => void>()

// Start decoding just ahead of the reader. Never rewrite src/loading, force
// lazy requests or put decoding on the critical path for navigation or QA.
const WARM_NEARBY_IMAGES = `
  (() => {
    if (!document.images.length) return
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue
        observer.unobserve(target)
        if (target.loading === 'lazy' && !target.complete) continue
        if (target.naturalWidth * target.naturalHeight > 16000000) continue
        void target.decode().catch(() => {})
      }
    }, { rootMargin: '600px 0px' })
    for (const image of document.images) observer.observe(image)
  })()
`

function configureSession(previewSession: Session) {
  if (configuredSessions.has(previewSession)) return
  configuredSessions.add(previewSession)
  previewSession.setPermissionCheckHandler(() => false)
  previewSession.setPermissionRequestHandler((contents, _permission, callback) => {
    callback(false)
    blockedNotices.get(contents)?.('该网站请求的权限已被预览页拒绝。')
  })
  previewSession.on('will-download', (event, _item, contents) => {
    event.preventDefault()
    blockedNotices.get(contents)?.('预览页不支持下载，请在系统浏览器中打开。')
  })
}

function loadErrorMessage(description: string): string {
  if (description.includes('主文档加载超时')) return description
  if (description.includes('CERT')) return '网站证书无效，请检查链接或在系统浏览器中打开。'
  if (description.includes('NAME_NOT_RESOLVED')) return '找不到网站，请检查地址或网络连接。'
  if (description.includes('INTERNET_DISCONNECTED')) return '网络已断开，请连接网络后重试。'
  return '网页暂时无法打开，请重试或在系统浏览器中打开。'
}

function positiveSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function viewportSize(value: number | undefined) {
  return positiveSize(value) && value >= 1 ? value : undefined
}

function mapAxis(start: number, size: number, viewport: number | undefined, extent: number, zoom: number) {
  if (!positiveSize(extent)) return [0, 0] as const
  // The measured ratio already includes page zoom. Round the two edges together so
  // adjacent regions share a boundary even at fractional scales.
  const scale = viewport ? extent / viewport : zoom
  const edge = (value: number) => Math.min(extent, Math.max(0, Math.round(value * scale)))
  const offset = edge(start)
  return [offset, edge(start + size) - offset] as const
}

export class PreviewController {
  private view: WebContentsView | null = null
  private attached = false
  private stopTrackingBounds?: () => void
  private pendingRead: Promise<unknown> = Promise.resolve()
  private targetUrl = ''
  private analyze = createWebAnalysis()
  private generation = 0
  private explicitOpenRequest = 0
  private pendingOpen?: { request: number, expectedUrl: string, committed: boolean, ready: PromiseWithResolvers<number> }
  private cssBounds: PreviewBounds = { x: 0, y: 0, width: 0, height: 0 }
  private state: PreviewState = {
    navigationGeneration: 0, url: '', loading: false, canGoBack: false, canGoForward: false,
    error: '', notice: '', visible: false,
  }

  constructor(private readonly win: BrowserWindow) {}

  private nextOpenRequest(reason = '网页已变化，请重试') {
    this.pendingOpen?.ready.reject(new Error(reason))
    this.pendingOpen = undefined
    return ++this.explicitOpenRequest
  }

  private advanceGeneration(contents = this.view?.webContents) {
    this.analyze = createWebAnalysis()
    this.generation++
    if (contents) setLiveWebNavigationGeneration(contents, this.generation)
  }

  getState(): PreviewState { return { ...this.state } }

  private publish(patch: Partial<PreviewState> = {}) {
    this.state = { ...this.state, ...patch, navigationGeneration: this.generation }
    const history = this.view?.webContents.navigationHistory
    this.state.canGoBack = history?.canGoBack() ?? false
    this.state.canGoForward = history?.canGoForward() ?? false
    if (!this.win.isDestroyed()) this.win.webContents.send('preview:state', this.getState())
  }

  private attach() {
    if (!this.view || this.attached) return
    const { contentView, webContents } = this.win
    contentView.addChildView(this.view)
    this.attached = true
    const track = (method: 'on' | 'off') => {
      this.win[method]('resize', this.applyBounds)
      this.win[method]('maximize', this.applyBounds)
      this.win[method]('unmaximize', this.applyBounds)
      this.win[method]('enter-full-screen', this.applyBounds)
      this.win[method]('leave-full-screen', this.applyBounds)
      contentView[method]('bounds-changed', this.applyBounds)
      webContents[method]('zoom-changed', this.applyBounds)
    }
    track('on')
    this.stopTrackingBounds = () => track('off')
    this.applyBounds()
  }

  private detach() {
    if (!this.view || !this.attached) return
    this.stopTrackingBounds?.()
    this.stopTrackingBounds = undefined
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(this.view)
    this.attached = false
  }

  private closeLive() {
    const view = this.view
    this.detach()
    this.view = null
    this.targetUrl = ''
    if (view) {
      blockedNotices.delete(view.webContents)
      if (!view.webContents.isDestroyed()) view.webContents.close()
    }
  }

  private ensureView(): WebContentsView {
    if (this.view) return this.view
    configureSession(session.fromPartition(PREVIEW_PARTITION))
    const view = new WebContentsView({
      webPreferences: {
        partition: PREVIEW_PARTITION,
        backgroundThrottling: false,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    })
    this.view = view
    const contents = view.webContents
    setLiveWebNavigationGeneration(contents, this.generation)
    blockedNotices.set(contents, message => this.publish({ notice: message }))

    const guardNavigation = (event: { url: string; isMainFrame: boolean; preventDefault: () => void }, redirect: boolean) => {
      if (this.view !== view) return
      if (!event.isMainFrame) return
      if (isAllowedPreviewUrl(event.url)) {
        if (!redirect) this.nextOpenRequest()
        this.targetUrl = event.url
        if (redirect && this.pendingOpen?.request === this.explicitOpenRequest) this.pendingOpen.expectedUrl = event.url
        return
      }
      event.preventDefault()
      const failedOpen = redirect && this.pendingOpen?.request === this.explicitOpenRequest
      const message = '该链接无法在预览页打开，请使用 HTTPS 链接或在系统浏览器中打开。'
      this.nextOpenRequest(message)
      if (failedOpen) {
        this.detach()
        this.publish({ loading: false, visible: false, error: message, notice: '' })
      } else {
        this.publish({ loading: false, notice: message })
      }
    }
    contents.on('will-navigate', event => guardNavigation(event, false))
    contents.on('will-redirect', event => guardNavigation(event, true))
    contents.on('did-start-navigation', details => {
      if (this.view !== view) return
      if (details.isMainFrame) {
        this.advanceGeneration(contents)
        if (isAllowedPreviewUrl(details.url)) this.targetUrl = details.url
        this.publish({ loading: true, notice: '' })
      }
    })
    contents.setWindowOpenHandler(({ url }) => {
      if (isAllowedPreviewUrl(url)) {
        queueMicrotask(() => {
          if (this.view === view) void this.open(url, this.cssBounds).catch(() => {})
        })
      } else {
        this.publish({ notice: '该链接无法在预览页打开，仅支持 HTTPS 网页。' })
      }
      return { action: 'deny' }
    })
    let documentIsReady = false
    let committed: { frame: WebFrameMain, ready: () => void } | undefined
    const waitForMainDocument = (url: string, sameDocument: boolean) => {
      if (committed) committed.frame.removeListener('dom-ready', committed.ready)
      const frame = contents.mainFrame
      const generation = this.generation
      const pending = this.pendingOpen
      if (pending?.request === this.explicitOpenRequest) {
        if (sameDocument && pending.committed) pending.expectedUrl = url
        pending.committed = pending.expectedUrl === url
      }
      const ready = () => {
        if (this.view !== view || generation !== this.generation) return
        if (pending?.request === this.explicitOpenRequest && !pending.committed) return
        frame.removeListener('dom-ready', ready)
        committed = undefined
        if (!documentIsReady) void frame.executeJavaScript(WARM_NEARBY_IMAGES).catch(() => {})
        documentIsReady = true
        this.publish({ loading: false })
        pending?.ready.resolve(generation)
      }
      committed = { frame, ready }
      if (sameDocument && documentIsReady) ready()
      else {
        documentIsReady = false
        frame.once('dom-ready', ready)
      }
    }
    contents.on('did-stop-loading', () => {
      if (this.view === view && !contents.isLoadingMainFrame()) committed?.ready()
    })
    contents.on('did-navigate', (_event, url) => {
      if (this.view !== view) return
      if (!isAllowedPreviewUrl(url)) return
      this.advanceGeneration(contents)
      this.targetUrl = url
      this.attach()
      this.publish({ url, error: '', notice: '', visible: true })
      waitForMainDocument(url, false)
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (this.view !== view) return
      if (isMainFrame && isAllowedPreviewUrl(url)) {
        this.advanceGeneration(contents)
        this.targetUrl = url
        this.attach()
        this.publish({ url, error: '', notice: '', visible: true })
        waitForMainDocument(url, true)
      }
    })
    contents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
      if (this.view !== view) return
      if (!isMainFrame || code === -3 || failedUrl !== this.targetUrl) return
      this.detach()
      this.publish({ url: failedUrl, loading: false, error: loadErrorMessage(description), visible: false })
    })
    return view
  }

  setBounds(bounds: PreviewBounds) {
    // Only cache CSS values. Reload, popup navigation and resize reuse this request.
    this.cssBounds = {
      x: Number.isFinite(bounds.x) ? bounds.x : 0,
      y: Number.isFinite(bounds.y) ? bounds.y : 0,
      width: positiveSize(bounds.width) ? bounds.width : 0,
      height: positiveSize(bounds.height) ? bounds.height : 0,
      viewportWidth: viewportSize(bounds.viewportWidth),
      viewportHeight: viewportSize(bounds.viewportHeight),
    }
    this.applyBounds()
  }

  private applyBounds = () => {
    if (!this.view || !this.attached || this.win.isDestroyed() || this.win.webContents.isDestroyed()) return
    // Child bounds are local to contentView. Neither screen coordinates nor the
    // parent view's offset below the menu are part of the child's origin.
    const parent = this.win.contentView.getBounds()
    const area = positiveSize(parent.width) && positiveSize(parent.height) ? parent : this.win.getContentBounds()
    const css = this.cssBounds
    const factor = css.viewportWidth && css.viewportHeight ? 1 : this.win.webContents.getZoomFactor()
    const zoom = positiveSize(factor) ? factor : 1
    const [x, width] = mapAxis(css.x, css.width, css.viewportWidth, area.width, zoom)
    const [y, height] = mapAxis(css.y, css.height, css.viewportHeight, area.height, zoom)
    this.view.setBounds({ x, y, width, height })
  }

  async open(url: string, bounds: PreviewBounds): Promise<WebOpenResult> {
    return this.load(normalizeWebEntryUrl(url), bounds, this.nextOpenRequest())
  }

  private async load(url: string, bounds: PreviewBounds,
    request = this.explicitOpenRequest): Promise<WebOpenResult> {
    if (!isAllowedPreviewUrl(url)) throw new Error('仅支持 HTTPS 链接')
    const view = this.ensureView()
    this.setBounds(bounds)
    this.attach()
    this.advanceGeneration(view.webContents)
    this.targetUrl = url
    this.publish({ url, loading: true, error: '', notice: '', visible: true })
    const ready = Promise.withResolvers<number>()
    const pending = { request, expectedUrl: url, committed: false, ready }
    this.pendingOpen = pending
    const timer = setTimeout(() => ready.reject(new Error('网页主文档加载超时，请重试')), 20_000)
    try {
      // An image can stall loadURL after the committed main document is ready.
      void view.webContents.loadURL(url).catch(ready.reject)
      const generation = await ready.promise
      if (request !== this.explicitOpenRequest || this.view !== view || generation !== this.generation) {
        throw new Error('网页已变化，请重试')
      }
      const finalUrl = view.webContents.getURL()
      if (!isAllowedPreviewUrl(finalUrl)) throw new Error('网页未能完成 HTTPS 加载')
      if (finalUrl !== pending.expectedUrl) throw new Error('网页已变化，请重试')
      return {
        entryUrl: url,
        finalUrl,
        title: view.webContents.getTitle(),
        navigationGeneration: generation,
      }
    } catch (error) {
      if (this.view !== view || request !== this.explicitOpenRequest) throw error
      const description = error instanceof Error ? error.message : String(error)
      if (description.includes('ERR_ABORTED') && request !== this.explicitOpenRequest) throw new Error('网页已变化，请重试')
      this.detach()
      this.publish({ loading: false, error: loadErrorMessage(description), visible: false })
      throw error
    } finally {
      clearTimeout(timer)
      if (this.pendingOpen === pending) this.pendingOpen = undefined
    }
  }

  back() {
    const history = this.view?.webContents.navigationHistory
    if (!history?.canGoBack()) return
    this.nextOpenRequest()
    history.goBack()
  }

  forward() {
    const history = this.view?.webContents.navigationHistory
    if (!history?.canGoForward()) return
    this.nextOpenRequest()
    history.goForward()
  }

  reload() {
    if (this.state.error && this.state.url) return this.open(this.state.url, this.cssBounds)
    if (this.view && this.state.url) {
      this.nextOpenRequest()
      this.advanceGeneration(this.view.webContents)
      this.view.webContents.reload()
    }
  }

  async readCurrentSource(request: LiveWebReadRequest, signal?: AbortSignal): Promise<LiveWebSource> {
    const snapshot = await this.readSnapshot(request, signal)
    const { html: _html, ...metadata } = snapshot
    return { ...metadata, document: this.analyze(snapshot).document }
  }

  private async readSnapshot(request: LiveWebReadRequest, signal?: AbortSignal) {
    const contents = this.view?.webContents
    if (!contents || contents.isDestroyed() || !this.state.visible || this.state.loading) {
      throw new Error('网页尚未加载完成，请稍后重试')
    }
    if (!request || typeof request.pageId !== 'string' || !request.pageId.trim()) {
      throw new Error('网页记录无效')
    }
    normalizeWebEntryUrl(request.entryUrl)
    const generation = request.navigationGeneration
    if (generation !== this.generation || request.finalUrl !== contents.getURL()) throw new Error('网页已变化，请重试')
    const work = this.pendingRead.then(() => {
      signal?.throwIfAborted()
      return readStableLiveWebSource(contents, request, generation, () => this.generation)
    })
    this.pendingRead = work.then(() => {}, () => {})
    return signal ? waitForLiveOperation(work, signal) : work
  }

  async locateCitation(request: WebCitationRequest) {
    if (!request || typeof request.label !== 'string' || !request.label.trim() || request.label.length > 256
      || typeof request.locator !== 'string' || !/^(?:[1-9]\d{0,6}-[0-9a-f]{24})?$/.test(request.locator)
      || typeof request.sourceHash !== 'string' || !/^[0-9a-f]{64}$/.test(request.sourceHash)) {
      throw new Error('网页引用无效')
    }
    const snapshot = await this.readSnapshot(request)
    const contents = this.view?.webContents
    if (!contents || contents.isDestroyed() || request.navigationGeneration !== this.generation
      || contents.getURL() !== request.finalUrl) throw new Error('网页已变化，请重试')
    await revealWebCitation(contents, request, snapshot, this.analyze(snapshot))
  }

  async prepareSummary(request: LiveWebSummaryRequest): Promise<WebSummaryPreparation> {
    if (!request || typeof request.summaryId !== 'string' || !request.summaryId.trim()) {
      throw new Error('网页摘要 ID 无效')
    }
    return webSummaryTaskRegistry.prepare(request.summaryId, request.pageId, async signal => {
      const source = await this.readSnapshot(request, signal)
      signal.throwIfAborted()
      const contents = this.view?.webContents
      if (!contents || contents.isDestroyed()) throw new Error('网页预览已关闭')
      const prepared = await prepareLiveWebSummary(contents, request.summaryId, source, signal, this.analyze(source))
      if (signal.aborted) {
        for (const candidate of prepared.candidates) candidate.bytes.fill(0)
        signal.throwIfAborted()
      }
      const taskId = webSummaryTaskRegistry.create(
        request.summaryId, request.pageId, prepared.source, prepared.candidates,
      )
      return { taskId, source: prepared.source, input: prepared.input }
    })
  }

  async openExternal(url: string) {
    if (!isAllowedExternalUrl(url)) throw new Error('只能在浏览器中打开 HTTP 或 HTTPS 链接')
    await shell.openExternal(url)
  }

  close() {
    this.nextOpenRequest('网页预览已关闭')
    this.advanceGeneration()
    this.closeLive()
    this.publish({ url: '', loading: false, error: '', notice: '', visible: false })
  }
}

export function registerPreviewWindow(win: BrowserWindow): PreviewController {
  const existing = controllers.get(win)
  if (existing) return existing
  const controller = new PreviewController(win)
  controllers.set(win, controller)
  return controller
}

export function unregisterPreviewWindow(win: BrowserWindow) {
  controllers.get(win)?.close()
  controllers.delete(win)
}

export async function clearPreviewData(): Promise<void> {
  // Stop active pages before clearing so in-flight requests cannot refill the cache.
  for (const win of BrowserWindow.getAllWindows()) controllers.get(win)?.close()
  const previewSession = session.fromPartition(PREVIEW_PARTITION)
  await Promise.all([
    previewSession.clearCache(),
    previewSession.clearStorageData(),
    previewSession.clearCodeCaches({}),
  ])
}

export function previewControllerForSender(sender: WebContents): PreviewController {
  const win = BrowserWindow.fromWebContents(sender)
  const controller = win ? controllers.get(win) : null
  if (!win || !controller || win.webContents !== sender) throw new Error('未授权的网页预览请求')
  return controller
}
