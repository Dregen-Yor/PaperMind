// Vitest setup: mock window.db (IPC bridge) so stores can be unit-tested without Electron
import { vi } from 'vitest'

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
    readPdfSource: vi.fn().mockResolvedValue(null),
    resources: vi.fn().mockResolvedValue([]),
    repair: vi.fn().mockResolvedValue(null),
    openSource: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
  },
  documentSummary: {
    parse: vi.fn().mockRejectedValue(new Error('未配置摘要解析结果')),
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockImplementation(record => Promise.resolve({ ...record, updatedAt: Date.now() })),
    saveAsset: vi.fn().mockResolvedValue('a'.repeat(64)),
    readAsset: vi.fn().mockResolvedValue(null),
  },
  webQa: {
    upsertPage: vi.fn().mockRejectedValue(new Error('未配置网页打开测试结果')),
    listPages: vi.fn().mockResolvedValue([]),
    getPage: vi.fn().mockResolvedValue(null),
    archive: vi.fn().mockRejectedValue(new Error('未配置网页归档测试结果')),
    getPreview: vi.fn().mockResolvedValue(null),
    findAppearance: vi.fn().mockResolvedValue(null),
    getSnapshot: vi.fn().mockResolvedValue(null),
    listSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
    createSession: vi.fn().mockRejectedValue(new Error('未配置网页会话测试结果')),
    appendTurn: vi.fn().mockRejectedValue(new Error('未配置网页追加测试结果')),
    ensureAssistantForLastUser: vi.fn().mockRejectedValue(new Error('未配置网页重试测试结果')),
    removeSession: vi.fn().mockResolvedValue(undefined),
    removePage: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockImplementation(input => Promise.resolve({
      id: input.sessionId, snapshotId: input.sessionId, snapshot: input.snapshot,
      finalUrl: input.snapshot.finalUrl, title: input.snapshot.title,
      capturedAt: input.snapshot.capturedAt, byteLength: input.snapshot.byteLength,
      createdAt: input.createdAt, updatedAt: input.createdAt,
      messages: [{ id: input.messageId, sessionId: input.sessionId, role: 'user',
        content: input.question, status: 'completed', error: '', modelId: '', createdAt: input.createdAt }],
    })),
    addMessage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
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
    convert: vi.fn().mockRejectedValue(new Error('未配置测试解析结果')),
    save: vi.fn().mockImplementation((_id, record) => Promise.resolve(record)),
    readAsset: vi.fn().mockResolvedValue(null),
    testConnection: vi.fn().mockResolvedValue('Docling 连接成功'),
  },
  abstractCheckpoint: {
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockResolvedValue(undefined),
  },
  paperAbstract: {
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockImplementation(report => Promise.resolve({ ...report, updatedAt: Date.now() })),
  },
  kb: {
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
  settings: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
  },
  index: {
    list: vi.fn().mockResolvedValue([]),
    get:  vi.fn().mockResolvedValue(null),
    set:  vi.fn().mockResolvedValue(undefined),
  },
  tree: {
    list: vi.fn().mockResolvedValue([]),
    get:  vi.fn().mockResolvedValue(null),
    set:  vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
  data: {
    export: vi.fn().mockResolvedValue({}),
    exportFile: vi.fn().mockResolvedValue({ canceled: false, filePath: '/tmp/papermind-backup-test.json' }),
    clear: vi.fn().mockResolvedValue(undefined),
    import: vi.fn().mockResolvedValue(undefined),
  },
}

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
  prepareSummary: vi.fn().mockRejectedValue(new Error('未配置实时网页摘要材料')),
  onState: vi.fn(() => () => {}),
}
