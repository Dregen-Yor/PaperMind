import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { clearPreviewData, previewControllerForSender, registerPreviewWindow, unregisterPreviewWindow } from '../../electron/webPreview'

const fake = vi.hoisted(() => ({
  views: [] as any[],
  permissionHandler: undefined as undefined | ((_contents: unknown, permission: string, callback: (allowed: boolean) => void) => void),
  permissionCheckHandler: undefined as undefined | ((_contents: unknown, permission: string) => boolean),
  sessionHandlers: new Map<string, (...args: any[]) => void>(),
  requestHandlers: [] as Array<(details: { url: string; resourceType: string }, callback: (result: { cancel: boolean }) => void) => void>,
  externalOpen: vi.fn(async (_url: string) => {}),
  windowBySender: new Map<object, object>(),
  clearingStartedWithLivePage: false,
}))

vi.mock('../../electron/webSummaryCapture', () => ({
  prepareLiveWebSummary: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: (sender: object) => fake.windowBySender.get(sender) ?? null,
    getAllWindows: () => [...fake.windowBySender.values()],
  },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: (handler: typeof fake.permissionHandler) => { fake.permissionHandler = handler },
      setPermissionCheckHandler: (handler: typeof fake.permissionCheckHandler) => { fake.permissionCheckHandler = handler },
      on: (name: string, handler: (...args: any[]) => void) => { fake.sessionHandlers.set(name, handler) },
      webRequest: { onBeforeRequest: (handler: typeof fake.requestHandlers[number]) => { fake.requestHandlers.push(handler) } },
      clearCache: async () => {
        fake.clearingStartedWithLivePage = fake.views.some(view => !view.webContents.isDestroyed())
      },
      clearStorageData: async () => {},
      clearCodeCaches: async () => {},
    }),
  },
  shell: { openExternal: fake.externalOpen },
  WebContentsView: class {
    bounds = { x: 0, y: 0, width: 0, height: 0 }
    webContents = new (class {
      listeners = new Map<string, Array<(...args: any[]) => void>>()
      mainFrame = new EventEmitter()
      currentUrl = ''
      destroyed = false
      isLoadingMainFrame = vi.fn(() => false)
      windowOpenHandler: ((details: { url: string }) => { action: string }) | undefined
      navigationHistory = {
        canGoBack: vi.fn(() => false),
        canGoForward: vi.fn(() => false),
        goBack: vi.fn(),
        goForward: vi.fn(),
      }
      on(name: string, handler: (...args: any[]) => void) {
        this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler])
      }
      removeListener(name: string, handler: (...args: any[]) => void) {
        this.listeners.set(name, (this.listeners.get(name) ?? []).filter(item => item !== handler))
      }
      emit(name: string, ...args: any[]) {
        if (name === 'did-navigate') this.mainFrame = Object.assign(new EventEmitter(), { executeJavaScript: this.executeJavaScript })
        for (const handler of this.listeners.get(name) ?? []) handler(...args)
      }
      domReady(frame = this.mainFrame) {
        frame.emit('dom-ready')
        this.emit('dom-ready')
      }
      setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) { this.windowOpenHandler = handler }
      loadURL = vi.fn(async (url: string) => {
        this.emit('did-start-navigation', { url, isMainFrame: true })
        this.currentUrl = url
        this.emit('did-navigate', {}, url)
        this.domReady()
      })
      executeJavaScript = vi.fn(async () => ({
        doctype: '<!DOCTYPE html>', html: '<html><body>动态正文</body></html>',
        title: '文章', url: this.currentUrl,
      }))
      getURL() { return this.currentUrl }
      getTitle() { return '文章' }
      reload = vi.fn()
      close = vi.fn(() => { this.destroyed = true })
      isDestroyed() { return this.destroyed }
    })()
    constructor(public options: Record<string, unknown>) { fake.views.push(this) }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) { this.bounds = bounds }
  },
}))

function appWindow() {
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isMinimized: vi.fn(() => false),
    contentView: Object.assign(new EventEmitter(), {
      addChildView: vi.fn(), removeChildView: vi.fn(),
      getBounds: vi.fn(() => ({ x: 0, y: 24, width: 1000, height: 800 })),
    }),
    webContents: Object.assign(new EventEmitter(), {
      send: vi.fn(), getZoomFactor: vi.fn(() => 1), isDestroyed: vi.fn(() => false),
    }),
    getContentBounds: vi.fn(() => ({ x: 320, y: 200, width: 1000, height: 800 })),
  })
  fake.windowBySender.set(win.webContents, win)
  return win as unknown as BrowserWindow
}

function openOutcome(open: Promise<unknown>) {
  return Promise.race([
    open.then(() => 'opened', (error: Error) => error.message),
    new Promise<string>(resolve => setImmediate(() => resolve('still pending'))),
  ])
}

beforeEach(() => {
  fake.views.length = 0
  fake.sessionHandlers.clear()
  fake.requestHandlers.length = 0
  fake.permissionHandler = undefined
  fake.permissionCheckHandler = undefined
  fake.externalOpen.mockClear()
  fake.windowBySender.clear()
  fake.clearingStartedWithLivePage = false
})

describe('isolated HTML preview controller', () => {
  it('rejects invalid citation locators before reading a page', async () => {
    const controller = registerPreviewWindow(appWindow())
    await expect(controller.locateCitation({
      entryUrl: 'https://example.org', finalUrl: 'https://example.org', navigationGeneration: 1,
      pageId: 'p', sourceHash: 'a'.repeat(64), locator: '1-invalid', label: 'Intro',
    })).rejects.toThrow('引用无效')
  })

  it('opens a live HTTPS page and reads a stable source for the requested page owner', async () => {
    const controller = registerPreviewWindow(appWindow())
    const opened = await controller.open('https://example.org/article#intro', {
      x: 80, y: 64, width: 700, height: 500,
    })
    const contents = fake.views[0].webContents
    expect(opened).toMatchObject({
      entryUrl: 'https://example.org/article#intro',
      finalUrl: 'https://example.org/article#intro',
      title: '文章',
      navigationGeneration: expect.any(Number),
    })
    contents.emit('did-stop-loading')
    const rendered = {
      doctype: '<!DOCTYPE html>', html: '<html><body><math><mi>x</mi></math></body></html>',
      title: '文章', url: 'https://example.org/article#intro', signature: 'sig-1',
    }
    contents.executeJavaScript
      .mockResolvedValueOnce({
        url: rendered.url, title: rendered.title, signature: rendered.signature,
        virtualized: false, infinite: false, unbounded: false, reason: '',
      })
      .mockResolvedValueOnce(rendered)
      .mockResolvedValueOnce(rendered)
      .mockResolvedValueOnce(true)

    await expect(controller.readCurrentSource({
      pageId: 'page-1', ...opened,
    })).resolves.toMatchObject({
      pageId: 'page-1', entryUrl: opened.entryUrl, finalUrl: rendered.url,
      document: { items: [expect.objectContaining({ kind: 'formula', formulaFormat: 'mathml' })] },
    })
  })

  it('closes active web pages before clearing browser data so requests cannot refill the cache', async () => {
    const controller = registerPreviewWindow(appWindow())
    await controller.open('https://example.org/start', { x: 0, y: 0, width: 600, height: 400 })
    await clearPreviewData()
    expect(fake.clearingStartedWithLivePage).toBe(false)
    expect(fake.views[0].webContents.isDestroyed()).toBe(true)
    expect(controller.getState()).toMatchObject({ visible: false, loading: false, url: '' })
  })
  it('releases child views after the owning window is destroyed without using its native view or IPC', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/start', { x: 0, y: 0, width: 600, height: 400 })
    vi.mocked(win.isDestroyed).mockReturnValue(true)
    vi.mocked(win.webContents.send).mockClear()
    vi.mocked(win.contentView.removeChildView).mockClear()
    expect(() => unregisterPreviewWindow(win)).not.toThrow()
    expect(win.webContents.send).not.toHaveBeenCalled()
    expect(win.contentView.removeChildView).not.toHaveBeenCalled()
    expect(fake.views[0].webContents.close).toHaveBeenCalledOnce()
  })
  it('creates one isolated view and clamps its bounds to the application window', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/start', { x: -10, y: 64, width: 1200, height: 900 })
    expect(fake.views[0].bounds).toEqual({ x: 0, y: 64, width: 1000, height: 736 })
    await controller.open('https://example.org/next', { x: 80, y: 64, width: 700, height: 500 })

    expect(fake.views).toHaveLength(1)
    expect(fake.views[0].options.webPreferences).toMatchObject({
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
    })
    expect(fake.views[0].bounds).toEqual({ x: 80, y: 64, width: 700, height: 500 })
    expect((win.contentView as any).addChildView).toHaveBeenCalledTimes(1)
    expect(fake.views[0].webContents.loadURL).toHaveBeenCalledTimes(2)
  })

  it.each([
    [1.5, { x: 108, y: 96, width: 892, height: 704 }],
    [0.8, { x: 58, y: 51, width: 720, height: 560 }],
  ] as const)('uses host zoom %s for legacy CSS bounds and clips to the parent', async (zoom, expected) => {
    const win = appWindow()
    vi.mocked(win.webContents.getZoomFactor).mockReturnValue(zoom)
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/', { x: 72, y: 64, width: 900, height: 700 })
    expect(fake.views[0].bounds).toEqual(expected)
  })

  it('maps the viewport to parent-local DIPs once, including popup navigation', async () => {
    const win = appWindow()
    vi.mocked(win.contentView.getBounds).mockReturnValue({ x: 0, y: 24, width: 1500, height: 1000 })
    vi.mocked(win.webContents.getZoomFactor).mockReturnValue(1.5)
    const controller = registerPreviewWindow(win)
    const bounds = { x: 84, y: 108, width: 480, height: 480, viewportWidth: 900, viewportHeight: 600 }
    const expected = { x: 140, y: 180, width: 800, height: 800 }
    await controller.open('https://example.org/', bounds)
    const view = fake.views[0]
    expect(view.bounds).toEqual(expected)
    controller.setBounds(bounds)
    controller.setBounds(bounds)
    vi.mocked(win.webContents.getZoomFactor).mockReturnValue(0.8)
    win.webContents.emit('zoom-changed', {}, 'out')
    expect(view.bounds).toEqual(expected)
    view.webContents.windowOpenHandler({ url: 'https://example.org/next' })
    await vi.waitFor(() => expect(view.webContents.getURL()).toBe('https://example.org/next'))
    expect(view.bounds).toEqual(expected)
  })

  it('rounds each edge at independent viewport ratios and clips partially offscreen slots', async () => {
    const win = appWindow()
    vi.mocked(win.contentView.getBounds).mockReturnValue({ x: 0, y: 0, width: 0, height: 0 })
    vi.mocked(win.getContentBounds).mockReturnValue({ x: 200, y: 150, width: 1500, height: 1000 })
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/', {
      x: -3.25, y: 10, width: 10.5, height: 10, viewportWidth: 1000, viewportHeight: 600,
    })
    expect(fake.views[0].bounds).toEqual({ x: 0, y: 17, width: 11, height: 16 })
    controller.setBounds({ x: 990, y: 590, width: 20, height: 20, viewportWidth: 1000, viewportHeight: 600 })
    expect(fake.views[0].bounds).toEqual({ x: 1485, y: 983, width: 15, height: 17 })
  })

  it('falls back for invalid measurements and reapplies the original CSS edges on zoom', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/', {
      x: 80, y: 60, width: 700, height: 500, viewportWidth: 0, viewportHeight: Infinity,
    })
    vi.mocked(win.webContents.getZoomFactor).mockReturnValue(1.5)
    win.webContents.emit('zoom-changed', {}, 'in')
    expect(fake.views[0].bounds).toEqual({ x: 120, y: 90, width: 880, height: 710 })
    vi.mocked(win.webContents.getZoomFactor).mockReturnValue(0.8)
    win.webContents.emit('zoom-changed', {}, 'out')
    expect(fake.views[0].bounds).toEqual({ x: 64, y: 48, width: 560, height: 400 })
    controller.setBounds({ x: 80, y: 60, width: 200, height: 100, viewportWidth: 800 })
    expect(fake.views[0].bounds).toEqual({ x: 100, y: 48, width: 250, height: 80 })
    vi.mocked(win.webContents.getZoomFactor).mockReturnValue(NaN)
    controller.setBounds({ x: NaN, y: 20, width: 40, height: Infinity, viewportWidth: -5, viewportHeight: NaN })
    expect(fake.views[0].bounds).toEqual({ x: 0, y: 20, width: 40, height: 0 })
  })

  it.each(['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'bounds-changed'])(
    'recomputes the latest viewport on %s without waiting for another IPC', async event => {
      const win = appWindow()
      const controller = registerPreviewWindow(win)
      await controller.open('https://example.org/', { x: 10, y: 10, width: 10, height: 10 })
      controller.setBounds({ x: 80, y: 60, width: 600, height: 400, viewportWidth: 1000, viewportHeight: 800 })
      vi.mocked(win.contentView.getBounds).mockReturnValue({ x: 0, y: 0, width: 1500, height: 1200 })
      const source = event === 'bounds-changed' ? win.contentView : win
      source.emit(event)
      expect(fake.views[0].bounds).toEqual({ x: 120, y: 90, width: 900, height: 600 })
      unregisterPreviewWindow(win)
      expect(source.listenerCount(event)).toBe(0)
      expect(win.webContents.listenerCount('zoom-changed')).toBe(0)
    },
  )

  it.each(['https://example.org/html', 'https://example.org/cookies'])(
    'waits for the current main document when an earlier DOM-ready arrives while opening %s', async nextUrl => {
      const controller = registerPreviewWindow(appWindow())
      const bounds = { x: 0, y: 0, width: 640, height: 480 }
      await controller.open('https://example.org/', bounds)
      const contents = fake.views[0].webContents
      // Both loadURL promises stay pending on secondary resources.
      contents.loadURL.mockImplementation(() => new Promise<void>(() => {}))
      const entry = 'https://example.org/cookies/set'
      const redirected = 'https://example.org/cookies'
      const first = controller.open(entry, bounds)
      contents.emit('did-start-navigation', { url: entry, isMainFrame: true })
      contents.emit('will-redirect', { url: redirected, isMainFrame: true })
      contents.currentUrl = redirected
      contents.emit('did-navigate', {}, redirected)
      const previousFrame = contents.mainFrame
      contents.domReady(previousFrame)
      await expect(first).resolves.toMatchObject({ entryUrl: entry, finalUrl: redirected })

      const second = controller.open(nextUrl, bounds)
      contents.emit('did-start-navigation', { url: nextUrl, isMainFrame: true })
      contents.domReady(previousFrame)
      await new Promise<void>(resolve => setImmediate(resolve))
      const loadingBeforeCommit = controller.getState().loading
      contents.currentUrl = nextUrl
      contents.emit('did-navigate', {}, nextUrl)
      contents.domReady(previousFrame)
      await new Promise<void>(resolve => setImmediate(resolve))
      const loadingAfterCommit = controller.getState().loading
      contents.domReady()

      const opened = await second
      expect(opened.finalUrl).toBe(nextUrl)
      expect(opened.navigationGeneration).toBe(controller.getState().navigationGeneration)
      expect(loadingBeforeCommit).toBe(true)
      expect(loadingAfterCommit).toBe(true)
    },
  )

  it('opens a fragment of the ready document without waiting for another DOM-ready', async () => {
    const controller = registerPreviewWindow(appWindow())
    const bounds = { x: 0, y: 0, width: 640, height: 480 }
    const first = await controller.open('https://example.org/html', bounds)
    const contents = fake.views[0].webContents
    contents.loadURL.mockImplementation(() => new Promise<void>(() => {}))
    const fragment = first.finalUrl + '#section'

    const second = controller.open(fragment, bounds)
    contents.emit('did-start-navigation', { url: fragment, isMainFrame: true, isSameDocument: true })
    contents.currentUrl = fragment
    contents.emit('did-navigate-in-page', {}, fragment, true)

    await expect(second).resolves.toMatchObject({
      finalUrl: fragment, navigationGeneration: controller.getState().navigationGeneration,
    })
  })

  it('follows an in-page URL update in the committed document before DOM-ready', async () => {
    const controller = registerPreviewWindow(appWindow())
    const bounds = { x: 0, y: 0, width: 640, height: 480 }
    await controller.open('https://example.org/', bounds)
    const contents = fake.views[0].webContents
    contents.loadURL.mockImplementation(() => new Promise<void>(() => {}))
    const entry = 'https://example.org/html'
    const fragment = entry + '#section'
    const opened = controller.open(entry, bounds)
    contents.emit('did-start-navigation', { url: entry, isMainFrame: true })
    contents.currentUrl = entry
    contents.emit('did-navigate', {}, entry)
    contents.emit('did-start-navigation', { url: fragment, isMainFrame: true, isSameDocument: true })
    contents.currentUrl = fragment
    contents.emit('did-navigate-in-page', {}, fragment, true)
    contents.domReady()

    await expect(opened).resolves.toMatchObject({ entryUrl: entry, finalUrl: fragment })
  })

  it('finishes a committed history document that has already stopped loading', async () => {
    const controller = registerPreviewWindow(appWindow())
    const entry = 'https://example.org/html'
    await controller.open(entry, { x: 0, y: 0, width: 640, height: 480 })
    const contents = fake.views[0].webContents
    contents.emit('did-start-navigation', { url: entry, isMainFrame: true })
    contents.emit('did-navigate', {}, entry)
    contents.isLoadingMainFrame.mockReturnValue(true)
    contents.emit('did-stop-loading')
    expect(controller.getState().loading).toBe(true)
    contents.isLoadingMainFrame.mockReturnValue(false)
    contents.emit('did-stop-loading')
    expect(controller.getState().loading).toBe(false)
  })

  it('blocks insecure redirects without opening the system browser', async () => {
    const controller = registerPreviewWindow(appWindow())
    await controller.open('https://example.org/start', { x: 80, y: 64, width: 700, height: 500 })
    const contents = fake.views[0].webContents
    for (const url of ['http://example.org/plain', 'file:///tmp/local.html']) {
      const event = { url, isMainFrame: true, preventDefault: vi.fn() }
      contents.emit('will-redirect', event)
      expect(event.preventDefault).toHaveBeenCalledOnce()
    }
    expect(contents.loadURL).toHaveBeenCalledTimes(1)
    expect(fake.externalOpen).not.toHaveBeenCalled()
  })

  it('immediately rejects an explicit open whose redirect leaves HTTPS', async () => {
    const controller = registerPreviewWindow(appWindow())
    const bounds = { x: 0, y: 0, width: 640, height: 480 }
    await controller.open('https://example.org/previous', bounds)
    const contents = fake.views[0].webContents
    contents.loadURL.mockImplementationOnce(() => new Promise<void>(() => {}))
    const entry = 'https://example.org/redirect'
    const outcome = openOutcome(controller.open(entry, bounds))
    contents.emit('did-start-navigation', { url: entry, isMainFrame: true })
    const redirect = { url: 'http://example.org/plain', isMainFrame: true, preventDefault: vi.fn() }
    contents.emit('will-redirect', redirect)

    expect(redirect.preventDefault).toHaveBeenCalledOnce()
    expect(await outcome).toMatch(/HTTPS/)
    expect(controller.getState()).toMatchObject({
      url: entry, loading: false, visible: false, error: expect.stringContaining('HTTPS'),
    })
    expect(fake.externalOpen).not.toHaveBeenCalled()
  })

  it('keeps the current document ready when an ordinary insecure link is blocked', async () => {
    const controller = registerPreviewWindow(appWindow())
    const current = 'https://example.org/current'
    await controller.open(current, { x: 0, y: 0, width: 640, height: 480 })
    const contents = fake.views[0].webContents
    const link = { url: 'http://example.org/plain', isMainFrame: true, preventDefault: vi.fn() }
    contents.emit('did-start-navigation', link)
    contents.emit('will-navigate', link)
    contents.emit('did-stop-loading')

    expect(link.preventDefault).toHaveBeenCalledOnce()
    expect(controller.getState()).toMatchObject({
      url: current, visible: true, loading: false, error: '', notice: expect.stringContaining('HTTPS'),
    })
  })

  it.each(['replacement', 'close'])('settles an unfinished open immediately on %s', async action => {
    const controller = registerPreviewWindow(appWindow())
    const bounds = { x: 0, y: 0, width: 640, height: 480 }
    await controller.open('https://example.org/previous', bounds)
    const network = Promise.withResolvers<void>()
    fake.views[0].webContents.loadURL.mockReturnValueOnce(network.promise)
    const outcome = openOutcome(controller.open('https://example.org/pending', bounds))
    const next = 'https://example.org/next'
    if (action === 'close') controller.close()
    else await controller.open(next, bounds)

    expect(await outcome).toMatch(/变化|关闭/)
    network.reject(new Error('ERR_ABORTED'))
    await Promise.resolve()
    expect(controller.getState()).toMatchObject({
      loading: false, visible: action === 'replacement', error: '', url: action === 'replacement' ? next : '',
    })
  })

  it('routes HTTPS new-window links into the current view and denies unsupported targets', async () => {
    const controller = registerPreviewWindow(appWindow())
    await controller.open('https://example.org/start', { x: 80, y: 64, width: 700, height: 500 })
    const contents = fake.views[0].webContents
    expect(contents.windowOpenHandler({ url: 'https://example.org/next' })).toEqual({ action: 'deny' })
    await vi.waitFor(() => expect(contents.loadURL).toHaveBeenCalledWith('https://example.org/next'))
    expect(contents.windowOpenHandler({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
    expect(contents.loadURL).toHaveBeenCalledTimes(2)
  })

  it('reports a blocked redirect when the preview opens a new-window link itself', async () => {
    const controller = registerPreviewWindow(appWindow())
    await controller.open('https://example.org/current', { x: 0, y: 0, width: 640, height: 480 })
    const contents = fake.views[0].webContents
    contents.loadURL.mockImplementationOnce(() => new Promise<void>(() => {}))
    const entry = 'https://example.org/redirect'
    contents.windowOpenHandler({ url: entry })
    await Promise.resolve()
    contents.emit('will-redirect', { url: 'http://example.org/plain', isMainFrame: true, preventDefault: vi.fn() })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(controller.getState()).toMatchObject({
      url: entry, loading: false, visible: false, error: expect.stringContaining('HTTPS'),
    })
  })

  it('denies webpage permission requests and downloads', async () => {
    const controller = registerPreviewWindow(appWindow())
    await controller.open('https://example.org/start', { x: 80, y: 64, width: 700, height: 500 })
    const reply = vi.fn()
    const contents = fake.views[0].webContents
    fake.permissionHandler?.(contents, 'notifications', reply)
    expect(reply).toHaveBeenCalledWith(false)
    expect(fake.permissionCheckHandler?.(contents, 'notifications')).toBe(false)
    expect(controller.getState().notice).toContain('权限')
    const event = { preventDefault: vi.fn() }
    fake.sessionHandlers.get('will-download')?.(event, {}, contents)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(controller.getState().notice).toContain('下载')
  })

  it('keeps a failed link as the recovery target and restores the view after reload', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/article', {
      x: 80, y: 64, width: 700, height: 500, viewportWidth: 800, viewportHeight: 640,
    })
    const contents = fake.views[0].webContents
    contents.emit('did-navigate', {}, 'https://example.org/article')
    contents.emit('will-navigate', { url: 'https://example.org/missing', isMainFrame: true, preventDefault: vi.fn() })
    contents.emit('did-start-navigation', { url: 'https://example.org/missing', isMainFrame: true, isSameDocument: false })
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.org/missing', true)
    expect(controller.getState()).toMatchObject({ url: 'https://example.org/missing', visible: false })
    expect((win.contentView as any).removeChildView).toHaveBeenCalledOnce()
    expect(win.listenerCount('resize')).toBe(0)
    expect(win.webContents.listenerCount('zoom-changed')).toBe(0)

    vi.mocked(win.contentView.getBounds).mockReturnValue({ x: 0, y: 24, width: 1200, height: 960 })
    await controller.reload()
    expect(fake.views[0].bounds).toEqual({ x: 120, y: 96, width: 1050, height: 750 })
    expect(win.listenerCount('resize')).toBe(1)
    expect(win.webContents.listenerCount('zoom-changed')).toBe(1)
    expect(contents.loadURL).toHaveBeenCalledTimes(2)
    expect(contents.loadURL).toHaveBeenLastCalledWith('https://example.org/missing')
    contents.emit('did-start-navigation', { url: 'https://example.org/missing', isMainFrame: true, isSameDocument: false })
    contents.emit('did-navigate', {}, 'https://example.org/missing')
    expect(controller.getState()).toMatchObject({ url: 'https://example.org/missing', visible: true, error: '' })
    expect((win.contentView as any).addChildView).toHaveBeenCalledTimes(2)
  })

  it('recognizes a failed history navigation and reattaches after a successful Back', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/a', { x: 80, y: 64, width: 700, height: 500 })
    const contents = fake.views[0].webContents
    contents.emit('did-navigate', {}, 'https://example.org/a')
    await controller.open('https://example.org/b', { x: 80, y: 64, width: 700, height: 500 })
    contents.emit('did-navigate', {}, 'https://example.org/b')
    contents.navigationHistory.canGoBack.mockReturnValue(true)
    controller.back()
    contents.emit('did-start-navigation', { url: 'https://example.org/a', isMainFrame: true, isSameDocument: false })
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.org/a', true)
    expect(controller.getState()).toMatchObject({ url: 'https://example.org/a', visible: false })

    controller.back()
    contents.emit('did-start-navigation', { url: 'https://example.org/a', isMainFrame: true, isSameDocument: false })
    contents.emit('did-navigate', {}, 'https://example.org/a')
    expect(controller.getState()).toMatchObject({ url: 'https://example.org/a', visible: true, error: '' })
    expect((win.contentView as any).addChildView).toHaveBeenCalledTimes(2)
  })

  it('ignores a stale load failure after the address changes', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/old', { x: 80, y: 64, width: 700, height: 500 })
    await controller.open('https://example.org/new', { x: 80, y: 64, width: 700, height: 500 })
    fake.views[0].webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.org/old', true)
    expect(controller.getState().error).toBe('')
  })

  it('removes and destroys the native view on close', async () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    await controller.open('https://example.org/start', { x: 80, y: 64, width: 700, height: 500 })
    controller.close()
    expect((win.contentView as any).removeChildView).toHaveBeenCalledWith(fake.views[0])
    expect(fake.views[0].webContents.close).toHaveBeenCalledOnce()
    unregisterPreviewWindow(win)
  })

  it('only gives preview control to the registered application renderer', () => {
    const win = appWindow()
    const controller = registerPreviewWindow(win)
    expect(previewControllerForSender(win.webContents)).toBe(controller)
    expect(() => previewControllerForSender({} as any)).toThrow('未授权的网页预览请求')
  })

  it('rejects stale URL, same-URL reload and SPA ownership before touching the DOM', async () => {
    const controller = registerPreviewWindow(appWindow())
    const opened = await controller.open('https://example.org/a', { x: 0, y: 0, width: 640, height: 480 })
    const contents = fake.views[0].webContents
    contents.emit('did-stop-loading')
    const request = { ...opened, pageId: 'a' }
    await expect(controller.readCurrentSource({ ...request, finalUrl: 'https://example.org/b' })).rejects.toThrow('网页已变化')
    controller.reload()
    contents.emit('did-stop-loading')
    await expect(controller.readCurrentSource(request)).rejects.toThrow('网页已变化')
    contents.currentUrl = opened.finalUrl + '#topic'
    contents.emit('did-navigate-in-page', {}, contents.currentUrl, true)
    await expect(controller.prepareSummary({ ...request, summaryId: 'summary' })).rejects.toThrow('网页已变化')
    expect(contents.executeJavaScript.mock.calls.every(([script]: [string]) =>
      script.includes('IntersectionObserver'))).toBe(true)
  })
})
