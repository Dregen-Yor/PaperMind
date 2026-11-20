import Database from 'better-sqlite3'
import { createWebSummaryRepository } from '../../electron/db/webSummary'
import { LIVE_WEB_SCHEMA } from '../../electron/db/schema'
import { useChatStore } from '../stores/chat'
import { requestParsedSummary } from '../utils/parsedSummary'

vi.mock('../utils/parsedSummary', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/parsedSummary')>(),
  requestParsedSummary: vi.fn(),
}))
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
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
    html: '<html><body>不会进入状态的正文</body></html>',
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

async function mountView(routePath = '/web-preview') {
  const routeRouter = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/web-preview', component: WebPreviewView }],
  })
  await routeRouter.push(routePath)
  wrapper = mount(WebPreviewView, { global: { plugins: [routeRouter] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  vi.mocked(window.db.webQa.listPages).mockResolvedValue([])
  vi.mocked(window.db.webQa.listSessions).mockResolvedValue([])
  vi.mocked(window.db.webQa.getSession).mockResolvedValue(null)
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

  it.each(['same', 'changed', 'failed'])('omits %s source comparison feedback from both panels', async outcome => {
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
    const comparisonText = /与当前网页一致|网页生成后可能已更新|暂不能比较|脚本阻止读取/
    expect(qa.get('.msg-source').text()).toContain(savedSourceHash)
    expect(qa.text()).toContain('历史回答')
    expect(qa.text()).toContain('PaperMind 将读取当前网页内容并发送给所选模型服务。网页本身不会保存，问答或摘要结果会保存在本机。')
    expect.soft(qa.text()).not.toMatch(comparisonText)
    await view.findAll('.right-tab')[1].trigger('click')
    await flushPromises()

    const panel = view.get('.web-abstract-panel')
    expect(panel.text()).toContain('已保存摘要')
    const readTime = new Date(summary.sourceReadAt).toLocaleString('zh-CN')
    expect(panel.get('.source-note').text()).toBe(`读取于 ${readTime} · ${summary.sourceUrl}`)
    expect(panel.text()).toContain('根据当前网页重新生成摘要')
    expect(panel.text()).not.toMatch(comparisonText)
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
    await view.get('[data-action="history-page"]').setValue(page.id)
    await flushPromises()
    await view.get('[data-action="remove-page"]').trigger('click')

    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('全部问答会话和摘要'),
      '删除网页记录',
      expect.any(Object),
    )
  })

  it('restores a page route by selecting stored state before reopening the website', async () => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    await mountView('/web-preview?page=page-1')

    expect(preview.open).toHaveBeenCalledWith(page.entryUrl, expect.any(Object))
    expect(window.db.webQa.listSessions).toHaveBeenCalledWith(page.id)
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
    await view.get('[data-action="history-page"]').setValue(page.id)
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl, navigationGeneration: 7 })
    await flushPromises()
    await view.findAll('.right-tab')[1].trigger('click')
    await view.get('.abstract-state el-button').trigger('click')
    await flushPromises()
    expect(preview.prepareSummary).toHaveBeenCalledWith(expect.objectContaining({
      pageId: page.id, finalUrl: page.lastFinalUrl, navigationGeneration: 7,
    }))
    expect(view.text()).toContain('网页公式未能就绪')
  })
  it.each(['question', 'summary'])('freezes the selected provider before deferred navigation resolves for %s', async action => {
    vi.mocked(window.db.webQa.listPages).mockResolvedValue([page])
    const view = await mountView()
    await view.get('[data-action="history-page"]').setValue(page.id)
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
      await view.get('.abstract-state el-button').trigger('click')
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
    await view.get('[data-action="history-page"]').setValue(page.id)
    await flushPromises()
    pushState?.({ ...emptyState, visible: true, url: page.lastFinalUrl, navigationGeneration: 7 })
    let reject!: (reason: Error) => void
    vi.mocked(preview.prepareSummary).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    await view.findAll('.right-tab')[1].trigger('click')
    await view.get('.abstract-state el-button').trigger('click')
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
      await view.get('[data-action="history-page"]').setValue(page.id)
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
      await view.get('.abstract-state el-button').trigger('click')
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

      await view.get('.summary-heading el-button').trigger('click')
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
