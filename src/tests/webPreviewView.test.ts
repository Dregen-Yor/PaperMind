import { parseRenderedHtml } from '../../electron/htmlSummary'
import Database from 'better-sqlite3'
import { createWebQaRepository } from '../../electron/db/webQa'
import { createWebSummaryRepository } from '../../electron/db/webSummary'
import { LIVE_WEB_SCHEMA } from '../../electron/db/schema'
import { useChatStore } from '../stores/chat'
import { requestParsedSummary } from '../utils/parsedSummary'

vi.mock('../utils/parsedSummary', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/parsedSummary')>(),
  requestParsedSummary: vi.fn(),
}))
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ElButton, ElMessageBox } from 'element-plus'
import WebPreviewView from '../views/WebPreviewView.vue'
import { useWebPageHistory } from '../composables/useWebPageHistory'
import type { PreviewApi, PreviewState } from '../types/webPreview'
import type { LiveWebPageSummary } from '../types/webQa'

const emptyState: PreviewState = {
  navigationGeneration: 1,
  url: '', loading: false, canGoBack: false, canGoForward: false,
  error: '', notice: '', visible: false,
}
const page: LiveWebPageSummary = {
  id: 'page-1', entryUrl: 'https://example.org/article',
  lastFinalUrl: 'https://example.org/article?resolved=1', title: '文章',
  createdAt: 1, lastOpenedAt: 2, sessionCount: 2, summaryCount: 1,
}
const savedSourceHash = 'b'.repeat(64)
const savedSession = {
  id: 'session-1', pageId: page.id, createdAt: 1, updatedAt: 2, firstQuestion: '历史问题',
  messages: [
    { id: 'q', sessionId: 'session-1', role: 'user' as const, content: '历史问题', status: 'completed' as const,
      error: '', modelId: 'm', createdAt: 1, sourceUrl: page.lastFinalUrl, sourceTitle: page.title,
      sourceHash: savedSourceHash, sourceReadAt: 1 },
    { id: 'a', sessionId: 'session-1', role: 'assistant' as const, content: '历史回答', status: 'completed' as const,
      error: '', modelId: 'm', createdAt: 2 },
  ],
}

let wrapper: VueWrapper | undefined
let pushState: ((state: PreviewState) => void) | undefined
let preview: PreviewApi

function openResult(url = page.entryUrl) {
  return { entryUrl: url, finalUrl: `${url}?resolved=1`, title: '打开后的标题', navigationGeneration: 1 }
}

function liveSource(url = page.lastFinalUrl, hash = 'a'.repeat(64)) {
  return {
    pageId: page.id, entryUrl: page.entryUrl, finalUrl: url, title: '当前标题',
    readAt: 1700000000000, contentHash: hash, navigationGeneration: 1,
    document: parseRenderedHtml({ html: '<html><body>不会进入状态的正文</body></html>', finalUrl: 'https://example.org/article' }).document,
  }
}

function storedSummaries() {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE papermind_schema_versions(domain TEXT PRIMARY KEY, version INTEGER NOT NULL)')
  db.exec(LIVE_WEB_SCHEMA)
  db.prepare('INSERT INTO web_pages VALUES (?,?,?,?,?,?)').run(page.id, page.entryUrl, page.lastFinalUrl, page.title, 1, 1)
  const repo = createWebSummaryRepository(db)
  vi.mocked(window.db.webSummary.listByPage).mockImplementation(async id => repo.listByPage(id))
  vi.mocked(window.db.webSummary.start).mockImplementation(async input => repo.start(input))
  vi.mocked(window.db.webSummary.fail).mockImplementation(async (id, error, now) => repo.fail(id, error, now))
  vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
  return { db, repo }
}

const nextUrl = 'https://example.org/next#results'

async function openConversation() {
  const { db } = storedSummaries()
  onTestFinished(() => {
    db.close()
  })
  const repo = createWebQaRepository(db)
  repo.createSession({
    sessionId: savedSession.id, pageId: page.id, questionId: 'q', assistantId: 'a',
    question: '历史问题', modelId: 'm', createdAt: 1,
    source: { sourceUrl: page.lastFinalUrl, sourceTitle: page.title, sourceHash: savedSourceHash, sourceReadAt: 1 },
  })
  repo.updateMessage('a', { content: '历史回答', status: 'completed' })
  const api = window.db.webQa
  vi.mocked(api.listPages).mockImplementation(async () => repo.listPages())
  vi.mocked(api.upsertPage).mockImplementation(async input => repo.upsertPage(input))
  vi.mocked(api.listSessions).mockImplementation(async id => repo.listSessions(id))
  vi.mocked(api.getSession).mockImplementation(async id => repo.getSession(id))
  vi.mocked(api.createSession).mockImplementation(async input => repo.createSession(input))
  vi.mocked(api.appendTurn).mockImplementation(async input => repo.appendTurn(input))
  vi.mocked(api.updateMessage).mockImplementation(async (id, patch) => repo.updateMessage(id, patch))
  vi.mocked(preview.readCurrentSource).mockImplementation(async navigation => ({
    ...liveSource(), ...navigation,
  }))
  const chat = useChatStore()
  chat.profiles = [{ ...chat.chatProfile, apiKey: 'test', model: 'test' }]
  const model = vi.spyOn(chat, 'requestCompletion').mockResolvedValue({ content: '新回答', truncated: false })
  const view = await mountView('/web-preview?page=' + page.id + '&session=' + savedSession.id)
  pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
  await flushPromises()
  return { view, repo, model, input: view.get('textarea') }
}

async function navigate(url = nextUrl, navigationGeneration = 2) {
  pushState?.({ ...emptyState, visible: true, url, navigationGeneration, loading: true })
  pushState?.({ ...emptyState, visible: true, url, navigationGeneration })
  await flushPromises()
}

async function mountView(routePath = '/web-preview') {
  const routeRouter = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/web-preview', component: WebPreviewView }],
  })
  await routeRouter.push(routePath)
  wrapper = mount(WebPreviewView, { global: { plugins: [routeRouter], components: { ElButton } } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  vi.mocked(window.db.webQa.listPages).mockResolvedValue([])
  vi.mocked(window.db.webQa.listSessions).mockResolvedValue([])
  vi.mocked(window.db.webQa.getSession).mockResolvedValue(null)
  vi.mocked(window.db.webQa.createSession).mockRejectedValue(new Error('未配置网页会话测试结果'))
  vi.mocked(window.db.webQa.appendTurn).mockRejectedValue(new Error('未配置网页追加测试结果'))
  vi.mocked(window.db.webQa.updateMessage).mockResolvedValue(undefined)
  vi.mocked(window.db.webQa.upsertPage).mockImplementation(async input => ({
    ...page,
    entryUrl: input.entryUrl,
    lastFinalUrl: input.lastFinalUrl,
    title: input.title,
    lastOpenedAt: input.openedAt,
  }))
  vi.mocked(window.db.webQa.getPage).mockResolvedValue(page)
  vi.mocked(window.db.webSummary.listByPage).mockResolvedValue([])
  preview = {
    open: vi.fn(async url => openResult(url)),
    setBounds: vi.fn(async () => {}),
    back: vi.fn(async () => {}),
    forward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    openExternal: vi.fn(async () => {}),
    readCurrentSource: vi.fn(async () => liveSource()),
    locateCitation: vi.fn(async () => {}),
    prepareSummary: vi.fn(async () => { throw new Error('not configured') }),
    onState: vi.fn(callback => {
      pushState = callback
      return vi.fn()
    }),
  }
  window.preview = preview
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 72, y: 64, width: 900, height: 700,
    top: 64, left: 72, right: 972, bottom: 764,
    toJSON: () => ({}),
  })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  pushState = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('live web preview page', () => {
  it('passes the selected reasoning mode and resolves a clicked citation against the saved question', async () => {
    const { view, input, model } = await openConversation()
    model.mockResolvedValueOnce({ content: '结论[W1]。', truncated: false })
    await view.get('button[aria-label="推理强度"]').trigger('click')
    await view.get('[data-mode="deep"]').trigger('click')
    await input.setValue('为什么？')
    await view.get('[data-action="send-question"]').trigger('click')
    await flushPromises()
    expect(model.mock.calls[0][2]?.reasoning).toEqual({ mode: 'deep', question: '为什么？' })
    await view.get('.web-reference').trigger('click')
    await flushPromises()
    expect(preview.locateCitation).toHaveBeenCalledWith(expect.objectContaining({
      pageId: page.id, sourceHash: 'a'.repeat(64), locator: expect.stringMatching(/^1-[a-f0-9]{24}$/),
      finalUrl: page.lastFinalUrl, navigationGeneration: 1,
    }))
  })

  it('starts on the address field without instructions or a disabled question panel', async () => {
    const view = await mountView()
    expect(view.find('.landing .entry').exists()).toBe(true)
    expect(view.find('.recent').exists()).toBe(false)
    expect(view.find('textarea').exists()).toBe(false)
    expect(view.text()).not.toMatch(/从链接开始阅读|实时网页预览|按 Enter|想问些什么/)
    const input = view.get('[aria-label="网页地址"]')
    await input.setValue('http://example.org/')
    await input.trigger('keydown.enter')
    expect(view.get('[role="alert"]').text()).toContain('HTTPS')
    expect(preview.open).not.toHaveBeenCalled()
    expect(view.find('.landing').exists()).toBe(true)
    await view.get('[data-action="external"]').trigger('click')
    expect(preview.openExternal).toHaveBeenCalledWith('http://example.org/')
  })

  it('shows three recent pages, restores the full list, and measures the mounted slot before opening', async () => {
    const records = Array.from({ length: 4 }, (_, i) => ({ ...page, id: 'page-' + i, title: '文章' + i }))
    vi.mocked(window.db.webQa.listPages).mockResolvedValue(records)
    const view = await mountView()
    expect(view.findAll('.recent .web-row')).toHaveLength(3)
    await view.get('.recent header button').trigger('click')
    expect(view.findAll('.recent .web-row')).toHaveLength(4)
    expect(view.text()).toContain('example.org')
    expect(view.find('.preview-slot').exists()).toBe(false)
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('preview-slot') ? new DOMRect(64, 56, 600, 700) : new DOMRect()
    })
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    expect(preview.open).toHaveBeenCalledWith(page.entryUrl, expect.objectContaining({ x: 64, y: 56, width: 600, height: 700 }))
    await view.get('[data-action="back"]').trigger('click')
    await flushPromises()
    expect(preview.close).toHaveBeenCalledOnce()
    expect(view.find('.landing').exists()).toBe(true)
    expect(view.findAll('.recent .web-row')).toHaveLength(3)
  })

  it('never reopens the native preview if session loading finishes on a different screen', async () => {
    const detail = Promise.withResolvers<typeof savedSession>()
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    vi.mocked(window.db.webQa.listSessions).mockResolvedValue([savedSession])
    vi.mocked(window.db.webQa.getSession).mockReturnValue(detail.promise)
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    expect(window.db.webQa.getSession).toHaveBeenCalledWith(savedSession.id)
    view.unmount()
    wrapper = undefined
    detail.resolve(savedSession)
    await flushPromises()
    expect(preview.close).toHaveBeenCalledOnce()
    expect(preview.open).not.toHaveBeenCalled()
  })

  it('stays on the landing page when a pending preview sends a late event during close', async () => {
    const closing = Promise.withResolvers<void>()
    vi.mocked(preview.close).mockReturnValueOnce(closing.promise)
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const view = await mountView('/web-preview?page=' + page.id)
    await view.get('[data-action="back"]').trigger('click')
    pushState?.({ ...emptyState, loading: true, url: page.lastFinalUrl })
    pushState?.(emptyState)
    closing.resolve()
    await flushPromises()
    expect(view.find('.landing').exists()).toBe(true)
    expect(view.get<HTMLInputElement>('[aria-label="网页地址"]').element.value).toBe('')
  })

  it('resumes the latest session from recent pages, prioritizing an unfinished new question on return', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const older = { ...savedSession, id: 'older', updatedAt: 1, firstQuestion: '更早的问题' }
    vi.mocked(window.db.webQa.listSessions).mockResolvedValue([older, savedSession])
    vi.mocked(window.db.webQa.getSession).mockResolvedValue(savedSession)
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await flushPromises()
    expect(view.get('.web-qa-panel').text()).toContain('历史回答')
    expect(window.db.webQa.getSession).toHaveBeenCalledWith(savedSession.id)
    await view.get('[data-action="new-session"]').trigger('click')
    await view.get('textarea').setValue('未发出的问题')
    await view.get('[data-action="back"]').trigger('click')
    pushState?.(emptyState)
    await flushPromises()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await flushPromises()
    expect(view.get('textarea').element.value).toBe('未发出的问题')
    expect(view.get('.web-qa-panel').text()).not.toContain('历史回答')
    expect(view.get('#web-qa-history').text()).toContain('新对话（草稿）')
    await view.get('#web-qa-history').setValue(savedSession.id)
    await flushPromises()
    expect(view.get('.web-qa-panel').text()).toContain('历史回答')
    await view.get('[data-action="new-session"]').trigger('click')
    expect(view.get('textarea').element.value).toBe('未发出的问题')
  })

  it('sends CSS slot coordinates with the current viewport on open and visual viewport resize', async () => {
    const viewport = new EventTarget()
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerWidth', 1200)
    vi.stubGlobal('innerHeight', 800)
    vi.stubGlobal('devicePixelRatio', 1.5)
    const view = await mountView()
    await view.get('[aria-label="网页地址"]').setValue(page.entryUrl)
    await view.get('[aria-label="网页地址"]').trigger('keydown.enter')
    await flushPromises()
    expect(preview.open).toHaveBeenCalledWith(page.entryUrl, {
      x: 72, y: 64, width: 900, height: 700, viewportWidth: 1200, viewportHeight: 800,
    })

    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await view.vm.$nextTick()
    vi.stubGlobal('innerWidth', 900)
    vi.stubGlobal('innerHeight', 600)
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(84, 108.5, 480, 470))
    viewport.dispatchEvent(new Event('resize'))
    expect(preview.setBounds).toHaveBeenLastCalledWith({
      x: 84, y: 108.5, width: 480, height: 470, viewportWidth: 900, viewportHeight: 600,
    })
    view.unmount()
    wrapper = undefined
    vi.mocked(preview.setBounds).mockClear()
    viewport.dispatchEvent(new Event('resize'))
    expect(preview.setBounds).not.toHaveBeenCalled()
  })

  it('remeasures position after local notices render and a sibling sidebar transition finishes', async () => {
    const view = await mountView()
    const sidebar = document.createElement('aside')
    sidebar.className = 'sidebar'
    document.body.append(sidebar)
    onTestFinished(() => sidebar.remove())
    let x = 84
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(() =>
      new DOMRect(x, view.find('.toolbar-notice').exists() ? 142 : 108, 480, 420))
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await view.vm.$nextTick()
    const address = view.get('[aria-label="网页地址"]')
    await address.setValue('http://example.org/')
    await address.trigger('keydown.enter')
    expect(view.find('.toolbar-notice').exists()).toBe(true)
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ x: 84, y: 142 }))
    await address.trigger('keydown.esc')
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ x: 84, y: 108 }))
    x = 76
    sidebar.dispatchEvent(new Event('transitionend', { bubbles: true }))
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ x: 76, y: 108 }))
  })

  it('keeps the native preview hidden while the narrow QA pane is active', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const view = await mountView()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await view.vm.$nextTick()
    await view.get('[aria-label="显示问答面板"]').trigger('click')
    window.dispatchEvent(new Event('resize'))
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 }))
    await view.get('[aria-label="显示摘要面板"]').trigger('click')
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 }))
    await view.get('[aria-label="显示网页面板"]').trigger('click')
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      width: 900, height: 700, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    }))
  })

  it('hides the native page for narrow history and opens selected pages back in the web pane', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await view.vm.$nextTick()
    expect(view.get('[aria-label="显示网页面板"]').attributes('aria-pressed')).toBe('true')
    await view.get('[aria-label="网页和对话历史"]').trigger('click')
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 }))
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    expect(preview.open).toHaveBeenLastCalledWith(page.entryUrl, expect.objectContaining({ width: 900, height: 700 }))
    expect(view.get('[aria-label="显示网页面板"]').attributes('aria-pressed')).toBe('true')
  })

  it('persists a page only after an explicit open and does not render cache controls', async () => {
    const view = await mountView()
    await view.get('[aria-label="网页地址"]').setValue('example.org/article')
    expect(window.db.webQa.upsertPage).not.toHaveBeenCalled()

    await view.get('[aria-label="网页地址"]').trigger('keydown.enter')
    await flushPromises()

    expect(preview.open).toHaveBeenCalledWith('https://example.org/article', expect.any(Object))
    expect(window.db.webQa.upsertPage).toHaveBeenCalledWith(expect.objectContaining({
      entryUrl: 'https://example.org/article',
      lastFinalUrl: 'https://example.org/article?resolved=1',
      title: '打开后的标题',
    }))
    expect(preview.readCurrentSource).toHaveBeenCalledWith(expect.objectContaining({ pageId: page.id }))
    expect(view.text()).not.toContain('缓存')
    expect(view.text()).not.toContain('快照')
  })

  it('does not create records for in-page navigation, back, forward, or reload', async () => {
    const view = await mountView()
    pushState?.({ ...emptyState, visible: true, url: 'https://example.org/navigated', canGoBack: true, canGoForward: true })
    await view.vm.$nextTick()
    await view.get('[data-action="back"]').trigger('click')
    await view.get('[data-action="forward"]').trigger('click')
    await view.get('[data-action="reload"]').trigger('click')

    expect(preview.back).toHaveBeenCalledOnce()
    expect(preview.forward).toHaveBeenCalledOnce()
    expect(preview.reload).toHaveBeenCalledOnce()
    expect(window.db.webQa.upsertPage).not.toHaveBeenCalled()
  })

  it('keeps stored conversations visible when reopening a history page fails', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    vi.mocked(window.db.webQa.listSessions).mockResolvedValue([savedSession])
    vi.mocked(window.db.webQa.getSession).mockResolvedValue(savedSession)
    vi.mocked(preview.open).mockRejectedValueOnce(new Error('网络不可用'))

    const view = await mountView('/web-preview?page=' + page.id + '&session=' + savedSession.id)
    await flushPromises()

    expect(view.text()).toContain('网络不可用')
    expect(view.text()).toContain('历史问题')
    expect(view.text()).toContain('历史回答')
    expect(view.text()).toContain('2 个问答会话 · 1 个摘要 · 最近打开')
  })

  it('uses the live URL as a new page before a question or summary reads it', async () => {
    const qa = {
      sessions: { value: [] }, currentSession: { value: null },
      selectPage: vi.fn(), refresh: vi.fn(async () => {}), load: vi.fn(async () => {}),
    } as any
    const history = useWebPageHistory(preview, window.db.webQa, qa, () => 99)
    history.pages.value = [page]
    history.selectedPage.value = page
    qa.selectPage.mockClear()

    const resolved = await history.resolveNavigated('https://example.org/after-navigation')

    expect(window.db.webQa.upsertPage).toHaveBeenCalledWith({
      entryUrl: 'https://example.org/after-navigation',
      lastFinalUrl: 'https://example.org/after-navigation',
      title: 'https://example.org/after-navigation',
      openedAt: 99,
    })
    expect(qa.selectPage).toHaveBeenCalledWith(resolved.id, resolved.entryUrl)
  })

  it('identifies the new target before sending, without saving a visit or borrowing the previous conversation', async () => {
    const { view, repo, input } = await openConversation()
    await input.setValue('第一页草稿')
    await navigate()

    const panel = view.get('.web-qa-panel')
    const target = panel.get('.qa-target[role="status"]')
    expect(target.text()).toContain(nextUrl)
    expect(target.text()).toContain('新对话')
    expect(panel.text()).not.toContain('历史回答')
    expect(view.get('#web-qa-history').text()).not.toContain('历史问题')
    expect(input.element.value).toBe('')
    await input.setValue('第二页草稿')
    await navigate(page.lastFinalUrl, 3)
    expect(panel.text()).toContain('历史回答')
    expect(input.element.value).toBe('第一页草稿')
    await navigate(nextUrl, 4)
    expect(input.element.value).toBe('第二页草稿')
    expect(repo.listPages()).toHaveLength(1)
  })

  it('does not submit the old input between a navigation event and the next render', async () => {
    const { input, model, repo } = await openConversation()
    await input.setValue('只能发给 A 的问题')
    pushState?.({ ...emptyState, visible: true, url: nextUrl, navigationGeneration: 2 })
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(model).not.toHaveBeenCalled()
    expect(repo.listPages()).toHaveLength(1)
    expect(input.element.value).toBe('')
    await navigate(page.lastFinalUrl, 3)
    expect(input.element.value).toBe('只能发给 A 的问题')
  })

  it('does not flash the previous page’s conversation when reloading a new target', async () => {
    const { view, input } = await openConversation()
    await navigate()
    await input.setValue('B 的问题')
    pushState?.({ ...emptyState, visible: true, url: nextUrl, loading: true, navigationGeneration: 3 })
    await view.vm.$nextTick()
    expect(input.element.disabled).toBe(true)
    expect(input.element.value).toBe('B 的问题')
    expect(view.text()).not.toContain('历史回答')
  })

  it.each(['解析', '读取', '保存', '模型'])('keeps the exact draft after a %s failure on a newly navigated page', async step => {
    const { view, repo, input, model } = await openConversation()
    await navigate()
    const error = new Error(step + '失败')
    if (step === '解析') vi.mocked(window.db.webQa.upsertPage).mockRejectedValueOnce(error)
    if (step === '读取') vi.mocked(preview.readCurrentSource).mockRejectedValueOnce(error)
    if (step === '保存') vi.mocked(window.db.webQa.createSession).mockRejectedValueOnce(error)
    if (step === '模型') model.mockRejectedValueOnce(error)

    const text = '  B 页问题\n第二行  '
    await input.setValue(text)
    await view.get('[data-action="send-question"]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain(error.message)
    expect(input.element.value).toBe(text)
    expect(input.element.disabled).toBe(false)
    expect(view.text()).not.toContain('历史回答')
    expect(repo.getSession(savedSession.id)?.messages).toHaveLength(2)

    if (step === '模型') {
      await view.get('[data-action="retry-question"]').trigger('click')
    } else {
      await view.get('[data-action="send-question"]').trigger('click')
    }
    await flushPromises()
    expect(view.text()).toContain('新回答')
    expect(input.element.value).toBe('')
    const target = repo.listPages().find(item => item.entryUrl === nextUrl)!
    const [session] = repo.listSessions(target.id)
    expect(repo.getSession(session.id)?.messages.at(-2)).toMatchObject({
      content: text.trim(), sourceUrl: nextUrl,
    })
    await view.get('[data-action="new-session"]').trigger('click')
    expect(input.element.value).toBe('')
  })

  it('keeps the new conversation draft when a different conversation finishes in the background', async () => {
    const { view, input, model } = await openConversation()
    let finish!: () => void
    model.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ content: '历史会话的新回答', truncated: false })
    }))
    await input.setValue('历史会话追问')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    await view.get('[data-action="new-session"]').trigger('click')
    await input.setValue('新对话草稿')
    finish()
    await flushPromises()
    expect(input.element.value).toBe('新对话草稿')
    await view.get('#web-qa-history').setValue(savedSession.id)
    await flushPromises()
    expect(view.text()).toContain('历史会话的新回答')
    expect(input.element.value).toBe('')
  })

  it('attaches a first question to its saved session even if the user switched before capture finished', async () => {
    const { view, input, model, repo } = await openConversation()
    const capture = Promise.withResolvers<ReturnType<typeof liveSource>>()
    vi.mocked(preview.readCurrentSource).mockReturnValueOnce(capture.promise)
    model.mockRejectedValueOnce(new Error('模型暂不可用'))
    await view.get('[data-action="new-session"]').trigger('click')
    await input.setValue('后台提问')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    await view.get('#web-qa-history').setValue(savedSession.id)
    await flushPromises()
    await input.setValue('原会话草稿')
    capture.resolve(liveSource())
    await flushPromises()

    expect(input.element.value).toBe('原会话草稿')
    const history = view.get('#web-qa-history')
    expect(history.text()).toContain('后台提问')
    const [created] = repo.listSessions(page.id)
    await history.setValue(created.id)
    await flushPromises()
    expect(input.element.value).toBe('后台提问')
    expect(view.text()).toContain('模型暂不可用')
    await input.setValue('留给下一问')
    await view.get('[data-action="retry-question"]').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('新回答')
    expect(input.element.value).toBe('留给下一问')
    await view.get('[data-action="new-session"]').trigger('click')
    expect(input.element.value).toBe('')
  })

  it.each(['before', 'after'])('restores an answer completed %s returning to the original live page', async when => {
    const { view, input, model } = await openConversation()
    const response = Promise.withResolvers<{ content: string, truncated: boolean }>()
    model.mockReturnValueOnce(response.promise)
    await input.setValue('第一页追问')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    await navigate()
    await input.setValue('第二页草稿')
    if (when === 'after') await navigate(page.lastFinalUrl, 3)
    response.resolve({ content: '第一页新回答', truncated: false })
    await flushPromises()
    if (when === 'before') {
      expect(view.get('.web-qa-panel').text()).not.toContain('第一页新回答')
      expect(input.element.value).toBe('第二页草稿')
      await navigate(page.lastFinalUrl, 3)
    }
    expect(view.get('.web-qa-panel').text()).toContain('第一页新回答')
    expect(input.element.value).toBe('')
    await navigate(nextUrl, 4)
    expect(input.element.value).toBe('第二页草稿')
  })

  it('keeps the current address and composer available while an older source comparison is pending', async () => {
    const read = Promise.withResolvers<ReturnType<typeof liveSource>>()
    vi.mocked(preview.readCurrentSource).mockReturnValueOnce(read.promise)
    const view = await mountView()
    const address = view.get<HTMLInputElement>('[aria-label="网页地址"]')
    await address.setValue(page.entryUrl)
    await address.trigger('keydown.enter')
    await flushPromises()
    await navigate()
    expect.soft(view.get('textarea').element.disabled).toBe(false)
    read.resolve(liveSource())
    await flushPromises()
    expect(view.get<HTMLInputElement>('[aria-label="网页地址"]').element.value).toBe(nextUrl)
    expect(view.get('.web-qa-panel').text()).toContain(nextUrl)
  })

  it('does not let a delayed page resolution replace the conversation after going back', async () => {
    const { view, input, model } = await openConversation()
    await input.setValue('A 草稿')
    await navigate()
    let release!: (result: LiveWebPageSummary) => void
    vi.mocked(window.db.webQa.upsertPage).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    await input.setValue('B 草稿')
    await input.trigger('keydown', { key: 'Enter' })
    await navigate(page.lastFinalUrl, 3)
    release({ ...page, id: 'page-b', entryUrl: nextUrl, lastFinalUrl: nextUrl })
    await flushPromises()
    expect(model).not.toHaveBeenCalled()
    expect(view.text()).toContain('历史回答')
    expect(input.element.value).toBe('A 草稿')
    expect(view.find('[role="alert"]').exists()).toBe(false)
    await navigate(nextUrl, 4)
    expect(input.element.value).toBe('B 草稿')
  })

  it.each(['same', 'changed', 'failed'])('shows %s source comparison feedback only in the historical summary', async outcome => {
    const summary = {
      id: 'summary-1', pageId: page.id, content: '# 已保存摘要', status: 'completed' as const,
      error: '', modelId: 'model', truncated: false, createdAt: 3, updatedAt: 4,
      sourceUrl: page.lastFinalUrl, sourceTitle: page.title, sourceHash: savedSourceHash, sourceReadAt: 3,
    }
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    vi.mocked(window.db.webQa.listSessions).mockResolvedValue([savedSession])
    vi.mocked(window.db.webQa.getSession).mockResolvedValue(savedSession)
    vi.mocked(window.db.webSummary.listByPage).mockResolvedValue([summary])
    if (outcome === 'failed') vi.mocked(preview.readCurrentSource).mockRejectedValue(new Error('脚本阻止读取'))
    else {
      const currentHash = outcome === 'same' ? savedSourceHash : 'd'.repeat(64)
      vi.mocked(preview.readCurrentSource).mockResolvedValue(liveSource(page.lastFinalUrl, currentHash))
    }
    const view = await mountView('/web-preview?page=' + page.id + '&session=' + savedSession.id)
    const qa = view.get('.web-qa-panel')
    const comparisonText = /原文一致|原文已变化|暂无法比较|脚本阻止读取/
    expect(qa.get('.msg-source').text()).toContain(savedSourceHash)
    expect(qa.text()).toContain('历史回答')
    await qa.get('[aria-label="模型与数据说明"]').trigger('click')
    expect(qa.text()).toContain('发送给所选模型服务')
    expect(qa.text()).toContain('不保存网页正文')
    expect.soft(qa.text()).not.toMatch(comparisonText)
    await view.findAll('.right-tab')[1].trigger('click')
    await flushPromises()

    const panel = view.get('.web-abstract-panel')
    expect(panel.text()).toContain('已保存摘要')
    const readTime = new Date(summary.sourceReadAt).toLocaleString('zh-CN')
    expect(panel.get('.source-note').text()).toBe(`读取于 ${readTime} · ${summary.sourceUrl}`)
    expect(view.get('[data-action="regenerate"]').attributes('aria-label')).toBe('重新生成摘要')
    const status = panel.get('.source-comparison[role="status"]').text()
    if (outcome === 'failed') {
      expect(status).toContain('暂无法比较')
      expect(status).toContain('脚本阻止读取')
    } else {
      expect(status).toContain(outcome === 'same' ? '原文一致' : '原文已变化')
    }
  })

  it.each([
    { generation: 7, showsHistory: true },
    { generation: 8, showsHistory: false },
  ])('restores stored summaries only for the confirmed redirect generation ($generation)', async ({ generation, showsHistory }) => {
    const oldUrl = 'https://example.org/old'
    const newUrl = 'https://example.org/new'
    const storedPage = { ...page, lastFinalUrl: oldUrl }
    const summary = {
      id: 'stored-summary', pageId: page.id, content: '之前保存的摘要', status: 'completed' as const,
      error: '', modelId: 'model', truncated: false, createdAt: 3, updatedAt: 3,
      sourceUrl: oldUrl, sourceTitle: page.title, sourceHash: 'b'.repeat(64), sourceReadAt: 3,
    }
    vi.mocked(window.db.webQa.listPages).mockResolvedValueOnce([storedPage])
      .mockResolvedValue([{ ...storedPage, lastFinalUrl: newUrl }])
    vi.mocked(window.db.webSummary.listByPage).mockImplementation(async id => id === page.id ? [summary] : [])
    let finishOpen!: (result: ReturnType<typeof openResult>) => void
    vi.mocked(preview.open).mockImplementationOnce(() => new Promise(resolve => { finishOpen = resolve }))
    vi.mocked(preview.readCurrentSource).mockImplementation(async navigation => {
      if (navigation.navigationGeneration !== generation) throw new Error('网页已变化，请重试')
      return { ...liveSource(navigation.finalUrl), navigationGeneration: generation }
    })

    const view = await mountView('/web-preview?page=' + page.id)
    await view.findAll('.right-tab')[1].trigger('click')
    expect(view.text()).toContain(summary.content)
    pushState?.({ ...emptyState, url: page.entryUrl, visible: true, loading: true, navigationGeneration: 6 })
    pushState?.({ ...emptyState, url: newUrl, visible: true, navigationGeneration: 7 })
    await flushPromises()
    expect(view.text()).not.toContain(summary.content)

    if (generation !== 7) pushState?.({ ...emptyState, url: newUrl, visible: true, navigationGeneration: generation })
    finishOpen({ ...openResult(), finalUrl: newUrl, navigationGeneration: 7 })
    await flushPromises()

    expect(window.db.webQa.upsertPage).toHaveBeenCalledWith(expect.objectContaining({
      entryUrl: storedPage.entryUrl, lastFinalUrl: newUrl,
    }))
    const selection = view.get<HTMLSelectElement>('#web-summary-history')
    expect(selection.element.value).toBe(showsHistory ? summary.id : '')
    expect(view.text().includes(summary.content)).toBe(showsHistory)
  })

  it('describes deletion as removing all conversations and summaries', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    await view.get('[aria-label="网页和对话历史"]').trigger('click')
    await view.get('[data-action="remove-page"]').trigger('click')

    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('全部问答会话和摘要'),
      '删除网页记录',
      expect.any(Object),
    )
  })

  it('keeps the delete confirmation above the native page and restores its bounds on cancellation', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const confirm = Promise.withResolvers<never>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValue(confirm.promise)
    const view = await mountView('/web-preview?page=page-1')
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl })
    await view.vm.$nextTick()
    await view.get('[aria-label="网页和对话历史"]').trigger('click')
    await view.get('[data-action="remove-page"]').trigger('click')
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 }))
    confirm.reject(new Error('cancel'))
    await flushPromises()
    expect(preview.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 900, height: 700 }))
    expect(window.db.webQa.removePage).not.toHaveBeenCalled()
  })

  it('restores a page route by selecting stored state before reopening the website', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    await mountView('/web-preview?page=page-1')

    expect(preview.open).toHaveBeenCalledWith(page.entryUrl, expect.any(Object))
    expect(window.db.webQa.listSessions).toHaveBeenCalledWith(page.id)
  })
  it('retries a transient navigation once and hides IPC internals', async () => {
    const history = useWebPageHistory(preview, window.db.webQa, {} as any)
    history.selectedPage.value = page
    vi.mocked(preview.readCurrentSource).mockRejectedValue(new Error(
      "Error invoking remote method 'preview:readCurrentSource': Error: 网页已变化，请重试",
    ))
    await history.compareCurrent(page, { finalUrl: page.lastFinalUrl, navigationGeneration: 1 })
    expect(history.comparisonError.value).toBe('网页已变化，请重试')
    expect(preview.readCurrentSource).toHaveBeenCalledTimes(2)
  })

  it('discards a comparison resolving after a same-URL navigation', async () => {
    const qa = { sessions: { value: [] }, detachNavigation: vi.fn() } as any
    const history = useWebPageHistory(preview, window.db.webQa, qa)
    history.selectedPage.value = page
    let finish!: (value: ReturnType<typeof liveSource>) => void
    vi.mocked(preview.readCurrentSource).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const comparison = history.compareCurrent(page, { finalUrl: page.lastFinalUrl, navigationGeneration: 1 })
    history.invalidateNavigation()
    finish(liveSource())
    expect(await comparison).toBeNull()
    expect(history.currentSource.value).toBeNull()
    expect(qa.detachNavigation).toHaveBeenCalledOnce()
  })

  it('surfaces summary preparation errors and uses the navigation visible when clicked', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    vi.mocked(preview.prepareSummary).mockRejectedValueOnce(new Error('网页公式未能就绪'))
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl, navigationGeneration: 7 })
    await flushPromises()
    await view.findAll('.right-tab')[1].trigger('click')
    await view.get('.abstract-state button').trigger('click')
    await flushPromises()
    expect(preview.prepareSummary).toHaveBeenCalledWith(expect.objectContaining({
      pageId: page.id, finalUrl: page.lastFinalUrl, navigationGeneration: 7,
    }))
    expect(view.text()).toContain('网页公式未能就绪')
  })
  it.each(['question', 'summary'])('freezes the selected provider before deferred navigation resolves for %s', async action => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    const finalUrl = 'https://new-owner.example/'
    const navigatedPage = { ...page, id: 'navigated', entryUrl: finalUrl, lastFinalUrl: finalUrl }
    pushState?.({ ...emptyState, visible: true, url: finalUrl, navigationGeneration: 9 })
    await flushPromises()
    let release!: (p: LiveWebPageSummary) => void
    vi.mocked(window.db.webQa.upsertPage).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const chat = useChatStore()
    const first = { ...chat.chatProfile, id: 'first', baseUrl: 'https://first.example/', apiKey: 'first-test', model: 'first' }
    const second = { ...first, id: 'second', baseUrl: 'https://second.example/', model: 'second' }
    chat.profiles = [first, second]
    chat.chatProfileId = first.id
    const qaModel = vi.spyOn(chat, 'requestCompletion').mockResolvedValue({ content: 'answer', truncated: false })
    const source = { ...liveSource(finalUrl), entryUrl: finalUrl, pageId: navigatedPage.id, navigationGeneration: 9 }
    vi.mocked(preview.readCurrentSource).mockResolvedValue(source)
    vi.mocked(window.db.webQa.createSession).mockImplementationOnce(async input => ({
      id: input.sessionId, pageId: input.pageId, createdAt: 1, updatedAt: 1, firstQuestion: 'question', messages: [],
    }))
    vi.mocked(preview.prepareSummary).mockResolvedValueOnce({
      taskId: 'task', source: { sourceUrl: finalUrl, sourceTitle: 'title', sourceHash: source.contentHash, sourceReadAt: 1 },
      input: { kind: 'web', sourceId: navigatedPage.id, title: 'title', sourceHash: source.contentHash, parserKey: 'p',
        document: { version: 1, warnings: [], items: [] } },
    })
    vi.mocked(window.db.webSummary.start).mockImplementation(async input => ({
      id: input.id, pageId: input.pageId, modelId: input.modelId, createdAt: input.createdAt, updatedAt: input.createdAt,
      ...input.source, content: '', status: 'generating', error: '', truncated: false,
    }))
    vi.mocked(requestParsedSummary).mockRejectedValueOnce(new Error('fixture complete'))
    if (action === 'question') {
      await view.get('textarea').setValue('question')
      await view.get('[data-action="send-question"]').trigger('click')
    } else {
      await view.findAll('.right-tab')[1].trigger('click')
      await view.get('.abstract-state button').trigger('click')
    }
    expect(release).toBeTypeOf('function')
    chat.chatProfileId = second.id
    release(navigatedPage)
    await flushPromises()
    const profile = action === 'question' ? qaModel.mock.calls[0]?.[1] : vi.mocked(requestParsedSummary).mock.calls[0]?.[1]
    expect(profile).toMatchObject({ id: first.id, baseUrl: first.baseUrl, model: first.model })
  })

  it('suppresses a summary error that arrives after the webview navigates', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const view = await mountView()
    await view.get('[data-action="history-page"]').trigger('click')
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl, navigationGeneration: 7 })
    let reject!: (reason: Error) => void
    vi.mocked(preview.prepareSummary).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    await view.findAll('.right-tab')[1].trigger('click')
    await view.get('.abstract-state button').trigger('click')
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: 'https://other.example/', navigationGeneration: 8 })
    reject(new Error('OLD preparation error'))
    await flushPromises()
    expect(view.text()).not.toContain('OLD preparation error')
  })
  it('persists a late provider failure for A without reading or displaying A history on B', async () => {
    const { db, repo } = storedSummaries()
    try {
      const view = await mountView()
      await view.get('[data-action="history-page"]').trigger('click')
      await flushPromises()
      pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl, navigationGeneration: 7 })
      const source = { sourceUrl: page.lastFinalUrl, sourceTitle: 'Title', sourceHash: 'b'.repeat(64), sourceReadAt: 1 }
      vi.mocked(preview.prepareSummary).mockResolvedValueOnce({
        taskId: 'delayed-model', source,
        input: { kind: 'web', sourceId: page.id, title: 'Title', sourceHash: source.sourceHash,
          parserKey: 'parser', document: { version: 1, warnings: [], items: [] } },
      })
      let fail!: (cause: Error) => void
      vi.mocked(requestParsedSummary).mockReset().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
      await view.findAll('.right-tab')[1].trigger('click')
      await view.get('.abstract-state button').trigger('click')
      await flushPromises()
      expect(repo.listByPage(page.id)[0].status).toBe('generating')
      pushState?.({ ...emptyState, visible: true, url: 'https://other.example/b', navigationGeneration: 8 })
      await flushPromises()
      vi.mocked(window.db.webSummary.listByPage).mockClear()
      fail(new Error('OLD MODEL ERROR'))
      await flushPromises()
      expect(repo.listByPage(page.id)[0]).toMatchObject({ status: 'failed', error: 'OLD MODEL ERROR' })
      expect(window.db.webSummary.listByPage).not.toHaveBeenCalledWith(page.id)
      expect(view.get('#web-summary-history').findAll('option')).toHaveLength(1)
      expect(view.text()).not.toContain('OLD MODEL ERROR')
    } finally { db.close() }
  })

  it('selects the new failed summary after regenerating from an older failure', async () => {
    const { db, repo } = storedSummaries()
    const source = { sourceUrl: page.lastFinalUrl, sourceTitle: page.title, sourceHash: 'a'.repeat(64), sourceReadAt: 1 }
    try {
      const old = repo.start({ id: 'old-failure', pageId: page.id, modelId: 'model', source, createdAt: 1 })
      repo.fail(old.id, '上次生成失败', 2)
      vi.mocked(preview.prepareSummary).mockResolvedValueOnce({
        taskId: 'regenerate', source,
        input: { kind: 'web', sourceId: page.id, title: page.title, sourceHash: source.sourceHash,
          parserKey: 'parser', document: { version: 1, warnings: [], items: [] } },
      })
      const modelError = 'OpenAI 兼容模型配置缺失'
      vi.mocked(requestParsedSummary).mockReset().mockRejectedValueOnce(new Error(modelError))
      const view = await mountView('/web-preview?page=' + page.id)
      pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl, navigationGeneration: 7 })
      await view.findAll('.right-tab')[1].trigger('click')
      await flushPromises()
      expect(view.get<HTMLSelectElement>('#web-summary-history').element.value).toBe(old.id)

      await view.get('[data-action="regenerate"]').trigger('click')
      await flushPromises()

      const [latest, previous] = repo.listByPage(page.id)
      expect(previous.id).toBe(old.id)
      expect(latest).toMatchObject({ status: 'failed', error: modelError })
      const selector = view.get<HTMLSelectElement>('#web-summary-history')
      expect(Array.from(selector.element.options, option => option.value)).toEqual(['', latest.id, old.id])
      expect(selector.element.value).toBe(latest.id)
      expect(view.get('.abstract-document').text()).toContain(modelError)
    } finally { db.close() }
  })
})

it('replaces URL placeholders with a live title for the selected navigation only', async () => {
  const qa = { sessions: { value: [] }, selectPage: vi.fn(), refresh: vi.fn(async () => {}) } as any
  const history = useWebPageHistory(preview, window.db.webQa, qa)
  history.selectedPage.value = { ...page, title: page.entryUrl }
  const source = { sourceTitle: '实际标题', sourceHash: 'a'.repeat(64), sourceReadAt: 1 }
  history.currentSource.value = { ...source, sourceUrl: 'https://other.org/' }
  await flushPromises()
  expect(window.db.webQa.upsertPage).not.toHaveBeenCalled()
  history.currentSource.value = { ...source, sourceUrl: page.lastFinalUrl }
  await flushPromises()
  expect(history.selectedPage.value.title).toBe('实际标题')
  expect(window.db.webQa.upsertPage).toHaveBeenCalledWith(expect.objectContaining({ openedAt: page.lastOpenedAt }))
})

it('hides Electron exception details on address submission', async () => {
  const view = await mountView()
  vi.mocked(preview.open).mockRejectedValueOnce(new Error("Error invoking remote method 'preview:open': Error: net::ERR_NAME_NOT_RESOLVED"))
  await view.get('[aria-label="网页地址"]').setValue('example.org')
  await view.get('[aria-label="网页地址"]').trigger('keydown.enter')
  await flushPromises()
  expect(view.text()).toContain('无法解析域名')
  expect(view.text()).not.toContain('remote method')
})
