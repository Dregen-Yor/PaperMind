import { createJevClient } from '../../electron/jev'
// Vitest setup: mock window.db (IPC bridge) so stores can be unit-tested without Electron
import { vi } from 'vitest'
import type { DbApi } from '../types/ipcContract'
import type { PreviewApi } from '../types/webPreview'

const mockDb = {
  document: {
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockImplementation(id => Promise.resolve({
      id, type: 'pdf', knowledgeBaseId: 'default', title: id, creators: [], description: '', year: 0, tags: [], status: 'unread',
      sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0,
    })),
    update: vi.fn().mockImplementation((id, patch) => Promise.resolve({
      id, type: 'pdf', knowledgeBaseId: 'default', title: id, creators: [], description: '', year: 0, tags: [], status: 'unread',
      sourceName: `${id}.pdf`, sourceHash: 'a'.repeat(64), sourceSize: 3, addedAt: 0, updatedAt: 0, ...patch,
    })),
    selectAndImport: vi.fn().mockResolvedValue([]),
    remove: vi.fn().mockResolvedValue(undefined),
    sourceUrl: vi.fn().mockResolvedValue(null),
    inspectMetadata: vi.fn(),
    fillPdfMetadata: vi.fn().mockResolvedValue(null),
    readPdfSource: vi.fn().mockResolvedValue(null),
    resources: vi.fn().mockResolvedValue([]),
    repair: vi.fn().mockResolvedValue(null),
    openSource: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
  },
  documentStructure: {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue(undefined),
  },
  documentSummary: {
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockImplementation(record => Promise.resolve({ ...record, updatedAt: Date.now() })),
    saveAsset: vi.fn().mockResolvedValue('a'.repeat(64)),
    readAsset: vi.fn<DbApi['documentSummary']['readAsset']>().mockResolvedValue(null),
  },
  webQa: {
    upsertPage: vi.fn().mockRejectedValue(new Error('未配置网页打开测试结果')),
    listPages: vi.fn().mockResolvedValue([]),
    getPage: vi.fn().mockResolvedValue(null),
    listSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
    createSession: vi.fn().mockRejectedValue(new Error('未配置网页会话测试结果')),
    appendTurn: vi.fn().mockRejectedValue(new Error('未配置网页追加测试结果')),
    removeSession: vi.fn().mockResolvedValue(undefined),
    removePage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined),
  },
  webSummary: {
    listByPage: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    start: vi.fn().mockRejectedValue(new Error('未配置网页摘要开始结果')),
    complete: vi.fn().mockRejectedValue(new Error('未配置网页摘要完成结果')),
    fail: vi.fn().mockRejectedValue(new Error('未配置网页摘要失败结果')),
    cancel: vi.fn().mockRejectedValue(new Error('未配置网页摘要取消结果')),
    remove: vi.fn().mockResolvedValue(undefined),
    readAsset: vi.fn().mockResolvedValue(null),
  },
  docling: {
    readAsset: vi.fn().mockResolvedValue(null),
  },
  paperAbstract: {
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn<DbApi['paperAbstract']['save']>().mockImplementation(async report => ({ ...report, updatedAt: Date.now() })),
  },
  kb: {
    rename: vi.fn(),
    list: vi.fn().mockResolvedValue([{ id: 'default', name: '默认知识库', description: '', color: '#409EFF', createdAt: 0 }]),
    create: vi.fn().mockImplementation(kb => Promise.resolve(kb)),
    remove: vi.fn().mockResolvedValue(undefined),
  },
  chat: {
    listConversations: vi.fn().mockResolvedValue([]),
    createConversation: vi.fn().mockImplementation(c => Promise.resolve({ ...c, messages: [] })),
    updateConversation: vi.fn().mockResolvedValue(undefined),
    removeConversation: vi.fn().mockResolvedValue(undefined),
    addMessage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined),
  },
  highlight: {
    listByDocument: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockImplementation(h => Promise.resolve(h)),
    remove: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
  },
  jev: createJevClient((url, options) => fetch(url, options)),
  settings: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
  },
  index: {
    list: vi.fn().mockResolvedValue([]),
    get:  vi.fn().mockResolvedValue(null),
    set:  vi.fn().mockResolvedValue(undefined),
  },
  data: {
    export: vi.fn().mockResolvedValue({}),
    exportFile: vi.fn().mockResolvedValue({ canceled: false, filePath: '/tmp/papermind-backup-test.json' }),
    counts: vi.fn().mockResolvedValue({ documents: 2, knowledgeBases: 1, conversations: 0, highlights: 0, webPages: 0, summaries: 0 }),
    clear: vi.fn().mockResolvedValue({ compacted: true, previewCleared: true }),
    import: vi.fn().mockResolvedValue(undefined),
  },
} satisfies DbApi

Object.defineProperty(globalThis, 'window', { value: globalThis, writable: true })
;(globalThis as any).window.db = mockDb
;(globalThis as any).mockDb = mockDb
;(globalThis as any).window.preview = {
  open: vi.fn().mockRejectedValue(new Error('未配置网页打开结果')),
  setBounds: vi.fn().mockResolvedValue(undefined),
  back: vi.fn().mockResolvedValue(undefined),
  forward: vi.fn().mockResolvedValue(undefined),
  reload: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
  openExternal: vi.fn().mockResolvedValue(undefined),
  readCurrentSource: vi.fn().mockRejectedValue(new Error('未配置实时网页来源')),
  locateCitation: vi.fn().mockResolvedValue(undefined),
  prepareSummary: vi.fn().mockRejectedValue(new Error('未配置实时网页摘要材料')),
  onState: vi.fn(() => () => {}),
} satisfies PreviewApi
