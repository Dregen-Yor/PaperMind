import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: { workerSrc: '' } }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn().mockRejectedValue(new Error('offline test')) }))
vi.mock('../utils/visualSummaryPdf', () => ({ renderSummaryPdf: vi.fn().mockResolvedValue([{ page: 0, width: 100, height: 100, data: 'data:image/png;base64,YQ==' }]) }))
vi.mock('../utils/visualSummary', async original => ({ ...await original<object>(), hashVisualSource: vi.fn().mockResolvedValue('visual-test-hash') }))

import { useChatStore } from '../stores/chat'
import { normalizeDoclingDocument } from '../utils/doclingDocument'
import { renderSummaryPdf } from '../utils/visualSummaryPdf'
const db = () => (globalThis as any).mockDb
const ok = (content: string, reason = 'stop') => ({ ok: true, json: async () => ({ choices: [{ message: { content }, finish_reason: reason }] }) })
const configure = async () => {
  const store = useChatStore(); await store.init()
  await store.setDoclingCredentials({ apiKey: 'docling-key' })
  await store.updateProfile(store.chatProfileId, { apiKey: 'test', model: 'my-chat-model' })
  return store
}
beforeEach(() => {
  setActivePinia(createPinia())
  vi.mocked(renderSummaryPdf).mockReset().mockResolvedValue([{ page: 0, width: 100, height: 100, data: 'data:image/png;base64,YQ==' }])
  db().document.readPdfSource.mockReset().mockResolvedValue('YQ==')
  db().documentSummary.get.mockReset().mockImplementation(async (_kind: string, _id: string, slot: string) => slot === 'materials' ? {
    sourceHash: 'visual-test-hash', payload: JSON.stringify({ version: 1, sourceHash: 'visual-test-hash', protocol: 'visual-materials-v2-padded-crops', items: [], coveredPages: [0], usage: [] }),
  } : null)
  db().documentSummary.save.mockReset().mockResolvedValue({})
  db().documentSummary.parse.mockReset().mockImplementation(async (kind: 'paper' | 'web', id: string) => ({
    kind, sourceId: id, title: id, sourceHash: 'visual-test-hash', parserKey: 'docling-summary-v1',
    document: normalizeDoclingDocument({ texts: [{ text: 'Original evidence', prov: [{ page_no: 2 }] }] }),
  }))
  db().settings.get.mockResolvedValue(null)
  db().chat.listConversations.mockResolvedValue([])
  db().index.list.mockResolvedValue([])
  db().index.get.mockClear()
  db().document.get.mockImplementation(async (id: string) => ({ id, type: 'pdf', knowledgeBaseId: 'default', title: id, creators: [], description: '', year: 0, tags: [], status: 'unread', sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0 }))
  db().docling.convert.mockReset().mockResolvedValue({ document: normalizeDoclingDocument({ texts: [{ text: 'Original evidence', prov: [{ page_no: 2 }] }] }), sourceHash: 'a'.repeat(64), configHash: 'b'.repeat(64), cached: true })
  db().docling.save.mockClear()
  db().abstractCheckpoint.get.mockReset().mockResolvedValue(null)
  db().abstractCheckpoint.save.mockReset().mockResolvedValue(undefined)
  db().paperAbstract.get.mockReset().mockResolvedValue(null)
  db().paperAbstract.save.mockReset().mockImplementation(async (report: any) => ({ ...report, updatedAt: 1 }))
  db().chat.updateMessage.mockClear()
})
describe('native /abstract parsed-material integration', () => {
  it('reuses a saved single-paper summary without a configured model or Docling service', async () => {
    db().paperAbstract.get.mockResolvedValue({
      documentId: 'paper', content: '# Existing report', sources: [{ label: '文1', documentId: 'paper' }],
      truncated: false, updatedAt: 1,
    })
    global.fetch = vi.fn()
    const store = useChatStore(); await store.init()
    const conv = await store.newConversation('t', ['paper'])
    await store.sendMessage(conv.id, '/abstract')
    expect(conv.messages.at(-1)?.content).toBe('# Existing report')
    expect(db().docling.convert).not.toHaveBeenCalled()
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('saves a new single-paper summary for direct use in another conversation', async () => {
    const reports = new Map<string, any>()
    db().paperAbstract.get.mockImplementation(async (id: string) => reports.get(id) ?? null)
    db().paperAbstract.save.mockImplementation(async (report: any) => {
      const saved = { ...report, updatedAt: 1 }
      reports.set(report.documentId, saved)
      return saved
    })
    global.fetch = vi.fn().mockResolvedValue(ok('# First report {{cite:text-1}}'))
    const store = await configure()
    const first = await store.newConversation('first', ['paper'])
    await store.sendMessage(first.id, '/abstract')
    const second = await store.newConversation('second', ['paper'])
    global.fetch = vi.fn().mockRejectedValue(new Error('model must not run again'))
    await store.sendMessage(second.id, '/abstract')
    expect(second.messages.at(-1)?.content).toBe(first.messages.at(-1)?.content)
    expect(reports.get('paper')?.content).toBe(first.messages.at(-1)?.content)
    expect(db().docling.convert).not.toHaveBeenCalled()
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('uses the active chat model and preserves paper/page references', async () => {
    const request = vi.fn().mockResolvedValue(ok('## 解读\nEvidence {{cite:text-1}}'))
    global.fetch = request
    const store = await configure(); const conv = await store.newConversation('t', ['paper'])
    await store.sendMessage(conv.id, '/abstract')
    const body = JSON.parse(request.mock.calls[0][1].body)
    expect(body.model).toBe('my-chat-model')
    expect(body.messages[1].content).toContain('Original evidence')
    expect(body.messages[1].content).toContain('\"pages\":[2]')
    expect(db().documentSummary.parse).toHaveBeenCalledWith('paper', 'paper')
    expect(conv.messages.at(-1)?.sources).toEqual([{ label: 'paper', documentId: 'paper' }])
    expect(store.abstractProgress[conv.id]).toBeUndefined()
    expect(db().index.get).not.toHaveBeenCalled()
    expect(db().docling.convert).not.toHaveBeenCalled()
  })
  it('retries a failed generation in place and reuses the successful parse', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('model unavailable'))
    const store = await configure(); const conv = await store.newConversation('t', ['paper'])
    await expect(store.sendMessage(conv.id, '/abstract')).rejects.toThrow('model unavailable')
    const failed = conv.messages.at(-1)!
    global.fetch = vi.fn().mockResolvedValue(ok('Recovered {{cite:text-1}}'))
    await store.retryMessage(conv.id, failed.id)
    expect(conv.messages).toHaveLength(2)
    expect(failed.error).toBe('')
    expect(failed.content).toContain('Recovered')
    expect(db().docling.save).not.toHaveBeenCalled()
  })
  it('retries generation using already prepared materials without re-running localization', async () => {
    global.fetch = vi.fn().mockRejectedValueOnce(new Error('model unavailable')).mockResolvedValue(ok('# Complete report'))
    const store = await configure(); const conv = await store.newConversation('t', ['paper'])
    await expect(store.sendMessage(conv.id, '/abstract')).rejects.toThrow('model unavailable')
    await store.retryMessage(conv.id, conv.messages.at(-1)!.id)
    expect(conv.messages.at(-1)?.content).toBe('# Complete report')
    expect(global.fetch).toHaveBeenCalledTimes(2)
    expect(db().docling.convert).not.toHaveBeenCalled()
  })
  it('continues a truncated abstract using its original paper and avoids RAG', async () => {
    global.fetch = vi.fn().mockResolvedValue(ok('Beginning {{cite:text-1}}', 'length'))
    const store = await configure(); const conv = await store.newConversation('t', ['paper'])
    await store.sendMessage(conv.id, '/abstract')
    const target = conv.messages.at(-1)!
    conv.documentIds = ['another-paper']
    global.fetch = vi.fn().mockResolvedValue(ok(' Continued {{cite:text-1}}'))
    await store.continueMessage(conv.id, target.id)
    expect(db().documentSummary.parse).toHaveBeenLastCalledWith('paper', 'paper')
    expect(target.content).toContain('Beginning')
    expect(target.content).toContain('Continued')
    expect(target.truncated).toBe(false)
    expect(db().paperAbstract.save).toHaveBeenLastCalledWith(expect.objectContaining({
      documentId: 'paper', content: target.content, truncated: false,
    }))
    expect(db().index.get).not.toHaveBeenCalled()
  })
  it('keeps separate titles and sources for multiple papers', async () => {
    global.fetch = vi.fn().mockResolvedValue(ok('解读 {{cite:text-1}}'))
    const store = await configure(); const conv = await store.newConversation('t', ['first', 'second'])
    await store.sendMessage(conv.id, '/abstract')
    expect(conv.messages.at(-1)?.content).toContain('## first')
    expect(conv.messages.at(-1)?.content).toContain('## second')
    expect(conv.messages.at(-1)?.sources?.map(s => s.documentId)).toEqual(['first', 'second'])
  })
  it('keeps completed papers when truncated and resumes the remaining original selection', async () => {
    global.fetch = vi.fn().mockResolvedValueOnce(ok('First complete {{cite:text-1}}'))
      .mockResolvedValueOnce(ok('Second partial {{cite:text-1}}', 'length'))
    const store = await configure(); const conv = await store.newConversation('t', ['first', 'second', 'third'])
    await store.sendMessage(conv.id, '/abstract')
    const target = conv.messages.at(-1)!
    expect(target.content).toContain('First complete')
    expect(target.content).toContain('Second partial')
    expect(target.truncated).toBe(true)
    expect(JSON.parse(target.context!)).toMatchObject({ documentIds: ['first', 'second', 'third'], index: 1 })
    expect(db().chat.updateMessage).toHaveBeenCalledWith(target.id, expect.objectContaining({ context: target.context, runStatus: 'completed' }))
    conv.documentIds = ['changed-selection']
    global.fetch = vi.fn().mockResolvedValueOnce(ok('Second continued {{cite:text-1}}'))
      .mockResolvedValueOnce(ok('Third complete {{cite:text-1}}'))
    await store.continueMessage(conv.id, target.id)
    expect(target.content).toContain('Second continued')
    expect(target.content).toContain('## third')
    expect(target.content.match(/## second/g)).toHaveLength(1)
    expect(target.truncated).toBe(false)
    expect(target.context).toBe('')
    expect(db().docling.convert).not.toHaveBeenCalled()
    const firstBody = JSON.parse(vi.mocked(global.fetch).mock.calls[0][1]!.body as string)
    const nextBody = JSON.parse(vi.mocked(global.fetch).mock.calls[1][1]!.body as string)
    expect(firstBody.messages.find((message: any) => message.role === 'assistant').content).toContain('Second partial')
    expect(JSON.stringify(nextBody.messages)).not.toContain('Second partial')
  })
})

describe('/abstract run ownership', () => {
  it('locks the conversation while materials parse, then cancels without late chat writes', async () => {
    let release!: (value: any) => void
    db().documentSummary.parse.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    global.fetch = vi.fn().mockResolvedValue(ok('Late report'))
    const store = await configure()
    const conv = await store.newConversation('t', ['paper'])
    const pending = store.sendMessage(conv.id, '/abstract')
    await vi.waitFor(() => expect(release).toBeDefined())
    expect(conv.messages.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(conv.messages.at(-1)?.runStatus).toBe('preparing')
    await expect(store.sendMessage(conv.id, 'second')).rejects.toThrow('正在生成回答')
    expect(await store.stopConversationRun(conv.id)).toBe(true)
    await pending
    expect(conv.messages.at(-1)?.runStatus).toBe('cancelled')
    release({ kind: 'paper', sourceId: 'paper', title: 'paper', sourceHash: 'visual-test-hash', parserKey: 'docling-summary-v1', document: normalizeDoclingDocument({ texts: [{ text: 'Original evidence' }] }) })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(db().paperAbstract.save).not.toHaveBeenCalled()
    expect(conv.messages.at(-1)?.content).toBe('')
  })

  it('retries the original selection after the conversation selection changes', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('model unavailable'))
    const store = await configure()
    const conv = await store.newConversation('t', ['paper'])
    await expect(store.sendMessage(conv.id, '/abstract')).rejects.toThrow()
    const target = conv.messages.at(-1)!
    conv.documentIds = ['changed']
    global.fetch = vi.fn().mockResolvedValue(ok('Recovered'))
    await store.retryMessage(conv.id, target.id)
    expect(db().documentSummary.parse).toHaveBeenLastCalledWith('paper', 'paper')
    expect(target.runStatus).toBe('completed')
    expect(conv.messages).toHaveLength(2)
  })
})

it('cancelling a chat-owned summary does not cancel an independent summary-tab job', async () => {
  const requests: Array<{ signal: AbortSignal; resolve: (value: any) => void }> = []
  global.fetch = vi.fn((_url, init) => new Promise((resolve, reject) => {
    const signal = init!.signal as AbortSignal
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    requests.push({ signal, resolve })
  })) as any
  const store = await configure()
  const tab = store.generatePaperAbstract('paper')
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  const conv = await store.newConversation('t', ['paper'])
  const chat = store.sendMessage(conv.id, '/abstract')
  await vi.waitFor(() => expect(conv.messages).toHaveLength(2))
  await store.stopConversationRun(conv.id)
  await chat
  expect(requests).toHaveLength(1)
  expect(requests[0].signal.aborted).toBe(false)
  expect(db().paperAbstract.save).not.toHaveBeenCalled()
  requests[0].resolve(ok('Independent report'))
  expect((await tab).content).toContain('Independent report')
  expect(db().paperAbstract.save).toHaveBeenCalledTimes(1)
  expect(conv.messages.at(-1)?.runStatus).toBe('cancelled')
})

it('keeps completed papers when a later paper fails and continues from that paper', async () => {
  global.fetch = vi.fn().mockResolvedValueOnce(ok('First complete')).mockRejectedValueOnce(new Error('second failed'))
  const store = await configure()
  const conv = await store.newConversation('t', ['first', 'second'])
  await expect(store.sendMessage(conv.id, '/abstract')).rejects.toThrow('second failed')
  const target = conv.messages.at(-1)!
  expect(target.content).toContain('First complete')
  expect(JSON.parse(target.context!)).toMatchObject({ index: 1, documentIds: ['first', 'second'] })
  global.fetch = vi.fn().mockResolvedValue(ok('Second completed'))
  await store.continueMessage(conv.id, target.id)
  expect(target.content).toContain('First complete')
  expect(target.content).toContain('Second completed')
  expect(db().docling.convert).not.toHaveBeenCalled()
})

it('retries even a completed cached summary against its original selection', async () => {
  db().paperAbstract.get.mockResolvedValue({ documentId: 'paper', content: 'Cached', sources: [], truncated: false, updatedAt: 1 })
  const store = await configure()
  const conv = await store.newConversation('t', ['paper'])
  await store.sendMessage(conv.id, '/abstract')
  const target = conv.messages.at(-1)!
  conv.documentIds = ['changed']
  global.fetch = vi.fn().mockResolvedValue(ok('Regenerated'))
  await store.retryMessage(conv.id, target.id)
  expect(db().documentSummary.parse).toHaveBeenLastCalledWith('paper', 'paper')
})

it('preserves the resume checkpoint when a continuation fails before producing another paper', async () => {
  global.fetch = vi.fn().mockResolvedValueOnce(ok('First complete')).mockResolvedValueOnce(ok('Second partial', 'length'))
  const store = await configure()
  const conv = await store.newConversation('t', ['first', 'second', 'third'])
  await store.sendMessage(conv.id, '/abstract')
  const target = conv.messages.at(-1)!
  const checkpoint = target.context
  global.fetch = vi.fn().mockRejectedValue(new Error('continuation failed'))
  await expect(store.continueMessage(conv.id, target.id)).rejects.toThrow('continuation failed')
  expect(target.context).toBe(checkpoint)
  expect(target.content).toContain('Second partial')
})
