import { mount } from '@vue/test-utils'
import { effectScope, nextTick, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import WebAbstractPanel from '../components/WebAbstractPanel.vue'
import { createWebSummaryController } from '../composables/useWebSummary'
import type { LLMProfile } from '../stores/chat'
import type { WebSourceMetadata } from '../types/webPreview'
import type { LiveWebPageSummary } from '../types/webQa'
import type { WebSummaryRecord, WebSummaryStartInput } from '../types/webSummary'
import type { ParsedSummaryInput } from '../utils/parsedSummary'

type RequestSummary = (
  input: ParsedSummaryInput,
  profile: LLMProfile,
  previous?: string,
  signal?: AbortSignal,
  onToken?: (token: string) => void,
) => Promise<{ content: string; truncated: boolean; usage: null; elapsedMs: number }>
type WebPreparationFixture = {
  taskId: string
  source: WebSourceMetadata
  input: ReturnType<typeof parsed>
}

const profile: LLMProfile = {
  id: 'summary-model',
  name: 'Summary model',
  provider: 'openai',
  model: 'summary-model',
  apiKey: 'key',
  baseUrl: 'https://api.example.org',
  temperature: 0,
  maxTokens: 0,
  topK: 0,
  systemPrompt: '',
}

function page(id = 'page-1'): LiveWebPageSummary {
  return {
    id,
    entryUrl: `https://example.org/${id}`,
    lastFinalUrl: `https://example.org/${id}`,
    title: id,
    createdAt: 1,
    lastOpenedAt: 2,
    sessionCount: 0,
    summaryCount: 0,
  }
}

function source(hash = 'a'.repeat(64)): WebSourceMetadata {
  return {
    sourceUrl: 'https://example.org/page-1?rendered=1',
    sourceTitle: 'Rendered page',
    sourceHash: hash,
    sourceReadAt: 10,
  }
}

function parsed(pageId = 'page-1', hash = 'a'.repeat(64)) {
  return {
    kind: 'web' as const,
    sourceId: pageId,
    title: 'Rendered page',
    sourceHash: hash,
    parserKey: 'rendered-live-web-v1',
    document: {
      version: 1 as const,
      warnings: [],
      items: [{
        id: 'text-1',
        kind: 'text' as const,
        text: '完整正文',
        caption: '',
        pages: [],
        regions: [],
        images: [],
      }],
    },
  }
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function harness(initial: WebSummaryRecord[] = []) {
  const records = new Map(initial.map(record => [record.id, clone(record)]))
  const trace: string[] = []
  let id = 0
  let task = 0
  let clock = 100
  const repository = {
    listByPage: vi.fn(async (pageId: string) => [...records.values()]
      .filter(record => record.pageId === pageId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone)),
    get: vi.fn(async (summaryId: string) => clone(records.get(summaryId) ?? null)),
    start: vi.fn(async (input: WebSummaryStartInput) => {
      trace.push(`start:${input.id}`)
      const record: WebSummaryRecord = {
        id: input.id,
        pageId: input.pageId,
        content: '',
        status: 'generating',
        error: '',
        modelId: input.modelId,
        truncated: false,
        ...input.source,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      }
      records.set(record.id, record)
      return clone(record)
    }),
    complete: vi.fn(async (input: { id: string; taskId: string; content: string; truncated: boolean; updatedAt: number }) => {
      trace.push(`complete:${input.taskId}`)
      const record = records.get(input.id)!
      Object.assign(record, {
        content: input.content,
        status: 'completed',
        error: '',
        truncated: input.truncated,
        updatedAt: input.updatedAt,
      })
      return clone(record)
    }),
    fail: vi.fn(async (summaryId: string, error: string, updatedAt: number) => {
      const record = records.get(summaryId)!
      Object.assign(record, { status: 'failed', error, updatedAt })
      return clone(record)
    }),
    cancel: vi.fn(async (summaryId: string, error: string, updatedAt: number) => {
      const record = records.get(summaryId)!
      Object.assign(record, { status: 'cancelled', error, updatedAt })
      return clone(record)
    }),
    readAsset: vi.fn(async (assetId: string) => assetId === 'referenced'
      ? 'data:image/png;base64,AAAA' : null),
  }
  const preview = {
    prepareSummary: vi.fn(async (request: { summaryId: string; pageId: string }) => {
      const taskId = `task-${++task}`
      trace.push(`prepare:${request.summaryId}`)
      return { taskId, source: source(), input: parsed(request.pageId) }
    }),
  }
  const requestSummary = vi.fn<RequestSummary>(async () => {
    trace.push('model')
    return { content: '# Summary', truncated: false, usage: null, elapsedMs: 1 }
  })
  const selectedPage = ref<LiveWebPageSummary | null>(page())
  const currentSource = ref<WebSourceMetadata | null>(source())
  const controller = createWebSummaryController(selectedPage, currentSource, {
    repository: repository as any,
    preview: preview as any,
    getProfile: () => ref(profile).value,
    getNavigation: () => ({ finalUrl: page().lastFinalUrl, navigationGeneration: 1 }),
    requestSummary,
    randomUUID: () => {
      const summaryId = `summary-${++id}`
      trace.push(`reserve:${summaryId}`)
      return summaryId
    },
    now: () => ++clock,
  })
  return { controller, currentSource, preview, records, repository, requestSummary, selectedPage, trace }
}

beforeEach(() => vi.restoreAllMocks())

describe('historical live webpage summaries', () => {
  it('previews the current draft before completion and never saves partial text', async () => {
    const h = harness()
    const finished = Promise.withResolvers<Awaited<ReturnType<RequestSummary>>>()
    h.requestSummary.mockImplementationOnce((_input, _profile, _previous, _signal, onToken) => {
      onToken?.('第一段')
      return finished.promise
    })
    const run = h.controller.generate()
    await vi.waitFor(() => expect(h.controller.draft.value).toBe('第一段'))
    expect(h.controller.progress.value).toContain('正在生成摘要')
    expect(h.repository.complete).not.toHaveBeenCalled()
    finished.resolve({ content: '完整结果', truncated: false, usage: null, elapsedMs: 100 })
    await run
    expect(h.controller.draft.value).toBe('')
    expect(h.controller.selectedSummary.value?.content).toBe('完整结果')
  })

  it('reserves an ID before capture, starts persistence before the model, and completes with the exact task', async () => {
    const h = harness()

    const result = await h.controller.generate()

    expect(result).toMatchObject({ id: 'summary-1', status: 'completed', content: '# Summary' })
    expect(h.trace).toEqual([
      'reserve:summary-1',
      'prepare:summary-1',
      'start:summary-1',
      'model',
      'complete:task-1',
    ])
    expect(h.repository.complete).toHaveBeenCalledWith(expect.objectContaining({
      id: 'summary-1',
      taskId: 'task-1',
    }))
  })

  it('creates a new immutable record for every generation and preserves older content', async () => {
    const h = harness()
    h.requestSummary.mockResolvedValueOnce({ content: '# First', truncated: false, usage: null, elapsedMs: 1 })
      .mockResolvedValueOnce({ content: '# Second', truncated: false, usage: null, elapsedMs: 1 })

    const first = await h.controller.generate()
    const second = await h.controller.generate()

    expect(first.id).not.toBe(second.id)
    expect([...h.records.values()].map(record => record.content)).toEqual(['# First', '# Second'])
    expect(h.repository.complete).toHaveBeenCalledTimes(2)
  })

  it('keeps a job alive across page selection changes and view disposal without retargeting its result', async () => {
    const h = harness()
    let finish!: (value: { content: string; truncated: boolean; usage: null; elapsedMs: number }) => void
    h.requestSummary.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const scope = effectScope()
    const controller = scope.run(() => createWebSummaryController(h.selectedPage, h.currentSource, {
      repository: h.repository as any,
      preview: h.preview as any,
      getProfile: () => ref(profile).value,
      getNavigation: () => ({ finalUrl: page().lastFinalUrl, navigationGeneration: 1 }),
      requestSummary: h.requestSummary,
      randomUUID: () => 'detached-summary',
      now: () => 500,
    }))!
    const run = controller.generate()
    await vi.waitFor(() => expect(h.requestSummary).toHaveBeenCalledOnce())

    h.selectedPage.value = page('page-2')
    await nextTick()
    scope.stop()
    finish({ content: '# Detached result', truncated: false, usage: null, elapsedMs: 1 })

    expect(await run).toMatchObject({ pageId: 'page-1', content: '# Detached result' })
    expect(h.records.get('detached-summary')).toMatchObject({
      pageId: 'page-1',
      status: 'completed',
    })
    expect(controller.summaries.value).toEqual([])
  })

  it('persists explicit cancellation and page deletion cancellation for the owning jobs', async () => {
    const h = harness()
    h.requestSummary.mockImplementation((
      _input: ParsedSummaryInput,
      _profile: LLMProfile,
      _previous?: string,
      signal?: AbortSignal,
    ) => new Promise<{ content: string; truncated: boolean; usage: null; elapsedMs: number }>(
      (_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
    ))
    const stopped = h.controller.generate()
    await vi.waitFor(() => expect(h.requestSummary).toHaveBeenCalledTimes(1))
    h.controller.cancel()
    await expect(stopped).rejects.toThrow(/取消/)
    expect(h.records.get('summary-1')).toMatchObject({ status: 'cancelled' })

    const deleting = h.controller.generate()
    await vi.waitFor(() => expect(h.requestSummary).toHaveBeenCalledTimes(2))
    h.controller.cancelPage('page-1')
    await expect(deleting).rejects.toThrow(/取消/)
    expect(h.records.get('summary-2')).toMatchObject({ status: 'cancelled' })
  })

  it('persists cancellation after an in-flight preparation eventually returns source metadata', async () => {
    const h = harness()
    let finishPreparation!: (value: WebPreparationFixture) => void
    h.preview.prepareSummary.mockImplementationOnce(() => new Promise(resolve => {
      finishPreparation = resolve
    }))
    const run = h.controller.generate()
    await vi.waitFor(() => expect(h.preview.prepareSummary).toHaveBeenCalledOnce())

    h.controller.cancel()
    expect(h.repository.cancel).toHaveBeenCalledWith('summary-1', '摘要任务已取消', expect.any(Number))
    finishPreparation({ taskId: 'task-delayed', source: source(), input: parsed() })

    await expect(run).rejects.toThrow(/取消/)
    expect(h.records.get('summary-1')).toMatchObject({ status: 'cancelled' })
    expect(h.requestSummary).not.toHaveBeenCalled()
  })

  it('keeps truncated output as a completed historical summary', async () => {
    const h = harness()
    h.requestSummary.mockResolvedValueOnce({ content: '# Partial', truncated: true, usage: null, elapsedMs: 1 })

    const result = await h.controller.generate()

    expect(result).toMatchObject({ status: 'completed', content: '# Partial', truncated: true })
    expect(h.records.get(result.id)).toMatchObject({ status: 'completed', truncated: true })
  })

  it('shows interrupted startup rows and compares hashes without automatically regenerating', async () => {
    const interrupted: WebSummaryRecord = {
      id: 'interrupted-summary',
      pageId: 'page-1',
      content: '',
      status: 'interrupted',
      error: '应用已重启，请重试。',
      modelId: 'summary-model',
      truncated: false,
      ...source('b'.repeat(64)),
      createdAt: 1,
      updatedAt: 2,
    }
    const h = harness([interrupted])

    await h.controller.refresh()
    expect(h.controller.selectedSummary.value).toMatchObject({ status: 'interrupted' })
    expect(h.controller.sourceMatch.value).toBe('changed')
    h.currentSource.value = source('b'.repeat(64))
    await nextTick()
    expect(h.controller.sourceMatch.value).toBe('same')
    expect(h.requestSummary).not.toHaveBeenCalled()
  })

  it('compares the selected history entry with the latest capture after regenerating', async () => {
    const h = harness()
    const first = await h.controller.generate()
    const hash = 'b'.repeat(64)
    h.preview.prepareSummary.mockResolvedValueOnce({
      taskId: 'new-capture',
      source: { ...source(hash), sourceReadAt: 20 },
      input: parsed('page-1', hash),
    })

    await h.controller.generate(true)
    expect(h.controller.sourceMatch.value).toBe('same')
    h.controller.selectSummary(first.id)
    expect(h.controller.sourceMatch.value).toBe('changed')
    h.currentSource.value = null
    expect(h.controller.sourceMatch.value).toBe('unknown')
  })

  it.each([
    { currentPage: 'page-2', readAt: 5 },
    { currentPage: 'page-1', readAt: 20 },
  ])('ignores a delayed capture after another read on $currentPage', async ({ currentPage, readAt }) => {
    const h = harness()
    const capture = Promise.withResolvers<WebPreparationFixture>()
    h.preview.prepareSummary.mockReturnValueOnce(capture.promise)
    const run = h.controller.generate()

    h.selectedPage.value = page(currentPage)
    const latest = { ...source('c'.repeat(64)), sourceUrl: page(currentPage).lastFinalUrl, sourceReadAt: readAt }
    h.currentSource.value = latest
    capture.resolve({ taskId: 'late-capture', source: source(), input: parsed() })
    await run

    expect(h.currentSource.value).toEqual(latest)
  })

  it('explains an unavailable comparison before the live page is read and still offers regeneration', async () => {
    const h = harness()
    const selected = await h.controller.generate()
    h.currentSource.value = null
    const panel = mount(WebAbstractPanel, {
      props: {
        page: page(),
        summaries: [selected],
        selected,
        busy: false,
        loading: false,
        progress: '',
        error: '',
        sourceMatch: h.controller.sourceMatch.value,
        comparisonError: '',
      },
      global: { stubs: { ElButton: { template: '<button><slot /></button>' } } },
    })

    expect(panel.text()).toContain('暂无法比较原文')
    expect(panel.text()).toContain('尚未读取当前网页内容')
    await panel.get('button').trigger('click')
    expect(panel.emitted('generate')).toEqual([[true]])
    panel.unmount()
  })

  it('keeps provenance accessible without duplicating titles or hiding source changes', async () => {
    const h = harness()
    const selected = await h.controller.generate()
    const older = { ...selected, id: 'older', content: '正文' }
    const panel = mount(WebAbstractPanel, {
      props: {
        page: page(), summaries: [selected, older], selected, busy: false, loading: false,
        progress: '', error: '', sourceMatch: 'same', comparisonError: '', headerActions: true,
      },
      global: { stubs: { ElButton: { template: '<button><slot /></button>' } } },
    })
    expect(panel.get('article h1').text()).toBe('Summary')
    expect(panel.find('.summary-heading h2').exists()).toBe(false)
    expect(panel.get('.source summary').text()).toBe('example.org')
    expect(panel.get('.source .source-note').text()).toContain(selected.sourceUrl)
    expect(panel.find('.source .same').exists()).toBe(true)
    expect(panel.text()).not.toContain('重新生成')
    const privacy = panel.get('details.privacy')
    await privacy.get('summary').trigger('click')
    expect(privacy.attributes('open')).toBeDefined()
    await privacy.get('summary').trigger('keydown.esc')
    expect(privacy.attributes('open')).toBeUndefined()
    await panel.get('select').setValue('older')
    expect(panel.emitted('select-summary')).toEqual([['older']])
    await panel.setProps({ selected: older, sourceMatch: 'changed' })
    expect(panel.get('.summary-heading h2').text()).toBe(older.sourceTitle)
    expect(panel.get('.summary-heading > .changed').text()).toContain('原文已变化')
    await panel.setProps({ busy: true, progress: '正在生成' })
    expect(panel.get('.progress').text()).toContain('正在生成')
    await panel.get('.progress button').trigger('click')
    expect(panel.emitted('stop')).toHaveLength(1)
    panel.unmount()
  })

  it('resolves persisted web assets only through the web summary repository', async () => {
    const h = harness()

    await h.controller.generate()
    expect(await h.controller.readAsset('referenced')).toBe('data:image/png;base64,AAAA')
    expect(await h.controller.readAsset('unreferenced')).toBeNull()
    expect(h.repository.readAsset).toHaveBeenCalledTimes(2)
  })
  it('refreshes a newly mounted observer when another view completes the job', async () => {
    const h = harness()
    let finish!: (result: Awaited<ReturnType<RequestSummary>>) => void
    h.requestSummary.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const run = h.controller.generate()
    await vi.waitFor(() => expect(h.requestSummary).toHaveBeenCalledOnce())
    const observer = createWebSummaryController(h.selectedPage, h.currentSource, {
      repository: h.repository as any, preview: h.preview, getProfile: () => profile,
      getNavigation: () => ({ finalUrl: page().lastFinalUrl, navigationGeneration: 1 }),
      requestSummary: h.requestSummary,
    })
    await observer.refresh()
    expect(observer.selectedSummary.value?.status).toBe('generating')
    finish({ content: 'Finished', truncated: false, usage: null, elapsedMs: 1 })
    await run
    await vi.waitFor(() => expect(observer.selectedSummary.value?.status).toBe('completed'))
  })
})
