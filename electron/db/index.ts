import { SAG2_DECISION_CONFIG_KEY, validateSag2DecisionConfig } from '../../src/utils/sag2/decisionConfig'
import Database from 'better-sqlite3'
import { createDocumentRepository } from './document'
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync, readdirSync, readFileSync } from 'fs'
import { DOCUMENT_SCHEMA, LEGACY_PAPER_SCHEMA } from './schema'
import { migrateLocalDocuments, recoverDocumentMigration } from './documentMigration'
import { createDocumentFiles, documentSourcePath, documentResourcePath, checkedManagedPath, assertSafeTree, sourceHash, fileStat, type DocumentFileChange } from '../documentFiles'
import { createDoclingRepository } from './docling'
import { createDocumentSummaryRepository } from './documentSummary'
import { createAbstractCheckpointRepository } from './abstractCheckpoint'
import { createPaperAbstractRepository, PAPER_ABSTRACT_PIPELINE_VERSION } from './paperAbstract'
import { createWebQaRepository } from './webQa'
import { createWebSummaryRepository } from './webSummary'
import { migrateLiveWebRecords } from './webQaMigration'
import { normalizeLegacyDocumentReferences, normalizeSourceList } from '../../src/utils/sourceRef'
import { stripApiKeysFromSettings } from '../../src/utils/exportSanitize'
import { planFragmentMerge } from '../../src/utils/highlightMerge'
import { migrateChatRuns } from './chatRun'
import { normalizeBackupToVersion3, validateChatMessageWrite, validateChatMessagePatch } from './backupValidation'
import { recoverLegacyPaperFiles } from './legacyPaperRecovery'
import type { DocumentBackupV3 } from '../../src/types/backup'
import type { Highlight, KnowledgeBase, LocalDocument } from '../../src/types/document'

let db: Database.Database
let documentsRoot: string
let documentFiles: ReturnType<typeof createDocumentFiles>

function documentRemovals(documents: Array<{ id: string; type: LocalDocument['type'] }>) {
  return documents.map(document => ({ id: document.id, type: document.type, data: null }))
}

export type PdfFeature = '索引' | '摘要' | '高亮' | '解析' | '问答'

/**
 * The single main-process gate for PDF-only intelligence. Hiding a control in
 * the renderer is not enforcement: every such handler passes through here
 * before it reads source bytes or writes a row.
 *
 * A missing document is an error for writes. Reads of a document that no
 * longer exists keep returning their ordinary empty result.
 */
export function requirePdfDocument(id: unknown, feature: PdfFeature, mode: 'write' | 'read' = 'write'): string {
  const refuse = (): never => { throw new Error(`仅 PDF 支持${feature}`) }
  if (typeof id !== 'string' || !/^[A-Za-z0-9:_-]{1,200}$/.test(id)) return refuse()
  const row = db.prepare('SELECT type FROM documents WHERE id=?').get(id) as { type: string } | undefined
  if (row ? row.type !== 'pdf' : mode === 'write') return refuse()
  return id
}

/** Source bytes of a managed PDF, or null when its file is missing. */
export function readPdfSource(id: unknown, feature: PdfFeature): { bytes: Buffer; document: LocalDocument } | null {
  const document = createDocumentRepository(db).get(requirePdfDocument(id, feature))
  const bytes = document && documentFiles.path(document.id) ? documentFiles.read(document.id) : null
  return document && bytes ? { bytes, document } : null
}

export function initDb() {
  if (db?.open) db.close()
  const userData = app.getPath('userData')
  const dbPath = join(userData, 'papermind.db')
  documentsRoot = join(userData, 'documents')
  const legacyPapersRoot = join(userData, 'papers')

  db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  const migration = { db, userData, documentsRoot, legacyPapersRoot }
  // Older installations may lack columns required by the SQL copy. Recover
  // their existing PDF transactions before reading any source bytes.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='papers'").get()) {
    db.exec(LEGACY_PAPER_SCHEMA)
    mkdirSync(legacyPapersRoot, { recursive: true })
    recoverLegacyPaperFiles(db, legacyPapersRoot)
    const add = (table: string, name: string, definition: string) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
    }
    add('highlights', 'start_offset', 'INTEGER DEFAULT 0')
    add('highlights', 'end_offset', 'INTEGER DEFAULT 0')
    add('paper_trees', 'build_config_hash', "TEXT DEFAULT ''")
    add('messages', 'error', "TEXT DEFAULT ''")
    add('messages', 'truncated', 'INTEGER DEFAULT 0')
    add('messages', 'context', "TEXT DEFAULT ''")
    add('papers', 'file_hash', "TEXT DEFAULT ''")
    add('paper_abstracts', 'pipeline_version', 'INTEGER NOT NULL DEFAULT 0')
    migrateChatRuns(db)
  }
  recoverDocumentMigration(migration)
  migrateLocalDocuments(migration)
  db.exec(DOCUMENT_SCHEMA)
  // Docling authentication is maintained by the official service. Remove the
  // former user credential so upgrades do not retain an unused local secret.
  db.prepare("DELETE FROM settings WHERE key = 'docling_config'").run()
  documentFiles = createDocumentFiles(db, documentsRoot)
  documentFiles.recover()
  migrateChatRuns(db)
  migrateLiveWebRecords(db)
  createWebSummaryRepository(db).interruptRunning(Date.now())
  createWebQaRepository(db).interruptRunning()

  // Seed default knowledge base
  const count = (db.prepare('SELECT COUNT(*) AS n FROM knowledge_bases').get() as { n: number }).n
  if (count === 0) {
    db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('default', '默认知识库', '未分类论文', '#3db8a0', Date.now())
  }

  // 历史碎片合并（#7，2026-09-21）：一次划选被按文本节点拆成的多行，合并为一条
  const fragmentRows = db.prepare(
    'SELECT id, document_id, page_num, text, start_offset, end_offset, created_at, note FROM highlights',
  ).all() as Array<{
    id: string
    document_id: string
    page_num: number
    text: string
    start_offset: number
    end_offset: number
    created_at: number
    note: string
  }>
  const mergePlan = planFragmentMerge(fragmentRows.map(r => ({
    id: r.id, documentId: r.document_id, pageNum: r.page_num, text: r.text,
    startOffset: r.start_offset, endOffset: r.end_offset, createdAt: r.created_at,
    note: r.note ?? '',
  })))
  if (mergePlan.removals.length > 0) {
    const updateFragment = db.prepare('UPDATE highlights SET end_offset = ? WHERE id = ?')
    const removeFragment = db.prepare('DELETE FROM highlights WHERE id = ?')
    db.transaction(() => {
      for (const item of mergePlan.updates) updateFragment.run(item.endOffset, item.id)
      for (const id of mergePlan.removals) removeFragment.run(id)
    })()
  }
}

// ---------- Knowledge Bases ----------
export const kbApi = {
  list: () => db.prepare('SELECT id, name, description, color, created_at AS createdAt FROM knowledge_bases ORDER BY created_at ASC').all() as KnowledgeBase[],
  create: (kb: { id: string; name: string; description: string; color: string; createdAt: number }) => {
    db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(kb.id, kb.name, kb.description, kb.color, kb.createdAt)
    return kb
  },
  remove: (id: string) => {
    documentFiles.recover()
    const documents = db.prepare('SELECT id, type FROM documents WHERE knowledge_base_id = ?').all(id) as Array<{ id: string; type: LocalDocument['type'] }>
    documentFiles.run(documentRemovals(documents), () => {
      db.prepare('DELETE FROM knowledge_bases WHERE id = ?').run(id)
    })
  },
}

// ---------- Conversations & Messages ----------
/** A conversation retrieves only from PDFs; documents deleted since stay harmless. */
function conversationDocuments(ids: unknown): string[] {
  if (!Array.isArray(ids)) throw new Error('仅 PDF 支持问答')
  return ids.map(id => requirePdfDocument(id, '问答', 'read'))
}

export const chatApi = {
  listConversations: () => {
    const convs = db.prepare('SELECT * FROM conversations ORDER BY created_at DESC').all() as any[]
    return convs.map(c => ({
      id: c.id,
      title: c.title,
      documentIds: JSON.parse(c.document_ids) as string[],
      createdAt: c.created_at,
      messages: (db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC').all(c.id) as any[])
        .map(m => ({ id: m.id, role: m.role, content: m.content, sources: normalizeSourceList(JSON.parse(m.sources)), timestamp: m.timestamp, error: m.error ?? '', truncated: !!m.truncated, context: m.context ?? '', runId: m.run_id || undefined, runStatus: m.run_status || undefined })),
    }))
  },
  createConversation: (conv: { id: string; title: string; documentIds: string[]; createdAt: number }) => {
    const documents = JSON.stringify(conversationDocuments(conv?.documentIds))
    db.prepare('INSERT INTO conversations (id, title, document_ids, created_at) VALUES (?, ?, ?, ?)')
      .run(conv.id, conv.title, documents, conv.createdAt)
    return { ...conv, messages: [] }
  },
  updateConversation: (id: string, patch: { title?: string; documentIds?: string[] }) => {
    const cur = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as any
    if (!cur) return
    db.prepare('UPDATE conversations SET title=?, document_ids=? WHERE id=?')
      .run(patch.title ?? cur.title, patch.documentIds !== undefined ? JSON.stringify(conversationDocuments(patch.documentIds)) : cur.document_ids, id)
  },
  removeConversation: (id: string) => db.prepare('DELETE FROM conversations WHERE id = ?').run(id),
  addMessage: (input: unknown) => {
    validateChatMessageWrite(input)
    const msg = input
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, sources, error, truncated, context, run_id, run_status, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(msg.id, msg.conversationId, msg.role, msg.content, JSON.stringify(msg.sources), msg.error ?? '', msg.truncated ? 1 : 0, msg.context ?? '', msg.runId ?? '', msg.runStatus ?? '', msg.timestamp)
  },
  updateMessage: (id: string, input: unknown) => {
    validateChatMessagePatch(input)
    const patch = input
    const cur = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as any
    if (!cur) return
    db.prepare('UPDATE messages SET content = ?, sources = ?, error = ?, truncated = ?, context = ?, run_id = ?, run_status = ? WHERE id = ?')
      .run(
        patch.content ?? cur.content,
        patch.sources !== undefined ? JSON.stringify(patch.sources) : cur.sources,
        patch.error !== undefined ? patch.error : (cur.error ?? ''),
        patch.truncated !== undefined ? (patch.truncated ? 1 : 0) : (cur.truncated ?? 0),
        patch.context !== undefined ? patch.context : (cur.context ?? ''),
        patch.runId !== undefined ? patch.runId : (cur.run_id ?? ''),
        patch.runStatus !== undefined ? patch.runStatus : (cur.run_status ?? ''),
        id,
      )
  },
}

// ---------- Highlights ----------
export const highlightApi = {
  listByDocument: (documentId: string): Highlight[] => {
    const rows = db.prepare('SELECT * FROM highlights WHERE document_id = ? ORDER BY created_at ASC').all(requirePdfDocument(documentId, '高亮', 'read')) as any[]
    return rows.map(r => ({
      id: r.id,
      documentId: r.document_id,
      text: r.text,
      pageNum: r.page_num,
      color: r.color,
      note: r.note,
      startOffset: r.start_offset,
      endOffset: r.end_offset,
      createdAt: r.created_at,
    }))
  },
  create: (h: { id: string; documentId: string; text: string; pageNum: number; color: string; note: string; startOffset?: number; endOffset?: number; createdAt: number }) => {
    const documentId = requirePdfDocument(h?.documentId, '高亮')
    db.prepare('INSERT INTO highlights (id, document_id, text, page_num, color, note, start_offset, end_offset, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(h.id, documentId, h.text, h.pageNum, h.color, h.note, h.startOffset ?? 0, h.endOffset ?? 0, h.createdAt)
    return { ...h, startOffset: h.startOffset ?? 0, endOffset: h.endOffset ?? 0 }
  },
  remove: (id: string) => {
    const owner = db.prepare('SELECT document_id FROM highlights WHERE id = ?').pluck().get(id)
    if (owner === undefined) return
    requirePdfDocument(owner, '高亮')
    db.prepare('DELETE FROM highlights WHERE id = ?').run(id)
  },
  update: (id: string, patch: { note?: string }) => {
    const cur = db.prepare('SELECT * FROM highlights WHERE id = ?').get(id) as any
    if (!cur) return
    requirePdfDocument(cur.document_id, '高亮')
    db.prepare('UPDATE highlights SET note = ? WHERE id = ?').run(patch.note ?? cur.note, id)
  },
}

// ---------- Settings (key-value, e.g. LLM config) ----------
export const settingsApi = {
  get: (key: string) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    if (!row) return null
    if (key !== SAG2_DECISION_CONFIG_KEY) return JSON.parse(row.value)
    try {
      return validateSag2DecisionConfig(JSON.parse(row.value))
    } catch {
      throw new Error('JEV 决策配置损坏。')
    }
  },
  set: (key: string, value: unknown) => {
    const setting = key === SAG2_DECISION_CONFIG_KEY ? validateSag2DecisionConfig(value) : value
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(setting))
  },
}

// ---------- Paper Indexes ----------
export const indexApi = {
  list: () => (db.prepare('SELECT document_id FROM document_indexes').all() as any[]).map(r => r.document_id as string),
  get: (documentId: string) => {
    const row = db.prepare('SELECT index_json, pages_json FROM document_indexes WHERE document_id = ?').get(requirePdfDocument(documentId, '索引', 'read')) as any
    return row ? { indexJson: row.index_json, pagesJson: row.pages_json } : null
  },
  set: (documentId: string, indexJson: string, pagesJson: string) => {
    db.prepare('INSERT INTO document_indexes (document_id, index_json, pages_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(document_id) DO UPDATE SET index_json=excluded.index_json, pages_json=excluded.pages_json, created_at=excluded.created_at')
      .run(requirePdfDocument(documentId, '索引'), indexJson, pagesJson, Date.now())
  },
}

// ---------- Paper Semantic Trees ----------
// 轻量语义树（方案 2026-09-15）：tree_json 保存导航结构，blocks_json 保存原文证据块。
// 建树元信息（模型 / 提示版本 / 指纹 / token / 时延）随行保存，供判断是否需要重建（§10.3）。
function deserializeTree(row: any) {
  return {
    documentId: row.document_id,
    treeJson: row.tree_json,
    blocksJson: row.blocks_json,
    schemaVersion: row.schema_version,
    promptVersion: row.prompt_version,
    buildModel: row.build_model,
    sourceHash: row.source_hash,
    buildConfigHash: row.build_config_hash ?? '',
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    buildLatencyMs: row.build_latency_ms,
    createdAt: row.created_at,
  }
}

export const treeApi = {
  /**
   * 传 filter 时只返回「当前建树配置下可直接复用」的论文：
   * 配置变过或结构过期的树不能在 UI 里报成可用（§10.3）。
   * 只查 id，不把 tree_json 拖过 IPC。
   */
  list: (filter?: { schemaVersion?: number; buildConfigHash?: string }) => {
    const rows = (filter
      ? db.prepare('SELECT document_id FROM document_trees WHERE schema_version = ? AND build_config_hash = ?')
          .all(filter.schemaVersion, filter.buildConfigHash)
      : db.prepare('SELECT document_id FROM document_trees').all()) as any[]
    return rows.map(r => r.document_id as string)
  },
  get: (documentId: string) => {
    const row = db.prepare('SELECT * FROM document_trees WHERE document_id = ?').get(requirePdfDocument(documentId, '索引', 'read')) as any
    return row ? deserializeTree(row) : null
  },
  set: (documentId: string, record: any) => {
    requirePdfDocument(documentId, '索引')
    db.prepare(`INSERT INTO document_trees
      (document_id, tree_json, blocks_json, schema_version, prompt_version, build_model,
       source_hash, build_config_hash, input_tokens, output_tokens, build_latency_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(document_id) DO UPDATE SET
        tree_json=excluded.tree_json, blocks_json=excluded.blocks_json,
        schema_version=excluded.schema_version, prompt_version=excluded.prompt_version,
        build_model=excluded.build_model, source_hash=excluded.source_hash,
        build_config_hash=excluded.build_config_hash,
        input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
        build_latency_ms=excluded.build_latency_ms, created_at=excluded.created_at`)
      .run(
        documentId, record.treeJson, record.blocksJson, record.schemaVersion, record.promptVersion,
        record.buildModel, record.sourceHash, record.buildConfigHash ?? '',
        record.inputTokens ?? 0, record.outputTokens ?? 0,
        record.buildLatencyMs ?? 0, Date.now(),
      )
  },
  remove: (documentId: string) => db.prepare('DELETE FROM document_trees WHERE document_id = ?').run(requirePdfDocument(documentId, '索引', 'read')),
}

export const getDocumentRepository = () => createDocumentRepository(db)
export const getDocumentFiles = () => documentFiles
export const getDocumentsRoot = () => documentsRoot

export const getDoclingRepository = () => createDoclingRepository(db)
export const getDocumentSummaryRepository = () => createDocumentSummaryRepository(db)
export const getAbstractCheckpointRepository = () => createAbstractCheckpointRepository(db)
export const getPaperAbstractRepository = () => createPaperAbstractRepository(db)
export const getWebQaRepository = () => createWebQaRepository(db)
export const getWebSummaryRepository = () => createWebSummaryRepository(db)

/** 全量导出。默认剔除设置里的明文 API Key，勾选后才原样带出（#5）。 */
export function exportAll(opts: { includeApiKey?: boolean } = {}): DocumentBackupV3 {
  documentFiles.recover()
  const documents = (db.prepare(`SELECT id,knowledge_base_id AS knowledgeBaseId,type,title,creators,description,year,tags,status,
    source_name AS sourceName,source_hash AS sourceHash,source_size AS sourceSize,added_at AS addedAt,updated_at AS updatedAt
    FROM documents ORDER BY added_at DESC`).all() as Array<Omit<LocalDocument, 'creators' | 'tags'> & { creators: string; tags: string }>)
    .map(row => ({ ...row, creators: JSON.parse(row.creators), tags: JSON.parse(row.tags),
      sourceData: (() => {
        const path = documentFiles.path(row.id)
        if (!path) return null
        if (fileStat(path)!.size > 256 * 1024 * 1024) throw new Error('文档源文件超过备份大小限制')
        return readFileSync(path).toString('base64')
      })() }))
  const existingIds = new Set(documents.map(row => row.id))
  const chatReferences = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(chatReferences)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
      if (key === 'documentId' && typeof child === 'string' && !existingIds.has(child)) return []
      if (key === 'documentIds' && Array.isArray(child)) return [[key, child.filter(id => typeof id === 'string' && existingIds.has(id))]]
      return [[key, chatReferences(child)]]
    }))
  }
  const resources = (db.prepare(`SELECT id,document_id AS documentId,logical_path AS logicalPath,mime,
    content_hash AS contentHash,byte_length AS byteLength FROM document_resources ORDER BY document_id,logical_path`).all() as
    Array<{ id: string; documentId: string; logicalPath: string; mime: string; contentHash: string; byteLength: number }>)
    .map(row => {
      const path = documentResourcePath(documentsRoot, row.documentId, row.id, row.mime)
      if (!fileStat(path)?.isFile() || fileStat(path)!.size > 12 * 1024 * 1024) throw new Error('文档资源文件缺失或无效或超过大小限制')
      return { ...row, data: readFileSync(path).toString('base64') }
    })
  const canonicalDocling = getDoclingRepository().exportBackup()
  const canonicalRows = (rows: Array<Record<string, unknown>>) => rows.map(({ paper_id, ...row }) => ({ ...row, document_id: paper_id }))
  const summary = getDocumentSummaryRepository().exportBackup()
  const settingsRows = db.prepare("SELECT * FROM settings WHERE key <> 'docling_config'").all() as Array<{ key: string; value: string }>
  const webQa = getWebQaRepository().exportBackup()
  const webSummary = getWebSummaryRepository().exportBackup()
  const settings = opts.includeApiKey ? settingsRows : stripApiKeysFromSettings(settingsRows)
  const backup = normalizeBackupToVersion3({
    version: 3, exportedAt: Date.now(), knowledgeBases: kbApi.list(), documents, resources,
    conversations: chatReferences(normalizeLegacyDocumentReferences(chatApi.listConversations())),
    highlights: db.prepare('SELECT * FROM highlights').all(),
    documentIndexes: db.prepare('SELECT document_id,index_json,pages_json,created_at FROM document_indexes').all(),
    documentTrees: db.prepare('SELECT * FROM document_trees').all(),
    documentAbstracts: db.prepare('SELECT * FROM document_abstracts').all(),
    docling: { parses: canonicalRows(canonicalDocling.parses), assets: canonicalRows(canonicalDocling.assets) },
    documentSummary: {
      records: summary.records.map(row => ({ ...row, kind: row.kind === 'paper' ? 'document' : row.kind })),
      assets: summary.assets.map(row => ({ ...row, kind: row.kind === 'paper' ? 'document' : row.kind })),
    },
    liveWeb: {
      ...webQa,
      summaries: webSummary.summaries,
      summaryAssets: webSummary.assets,
    },
    settings,
  })
  return { ...backup, settings }
}

export function clearAll() {
  documentFiles.recover()
  const documents = db.prepare('SELECT id, type FROM documents').all() as Array<{ id: string; type: LocalDocument['type'] }>
  documentFiles.run(documentRemovals(documents), () => {
    db.exec('DELETE FROM web_summary_assets; DELETE FROM web_summaries; DELETE FROM web_qa_messages; DELETE FROM web_qa_sessions; DELETE FROM web_pages; DELETE FROM messages; DELETE FROM conversations; DELETE FROM highlights; DELETE FROM documents; DELETE FROM knowledge_bases; DELETE FROM settings;')
    db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('default', '默认知识库', '未分类论文', '#3db8a0', Date.now())
  })
}

export function importAll(input: unknown) {
  const normalized = normalizeBackupToVersion3(input)
  // A previous failed rollback can still hold PDFs in quarantine. Restore them
  // before discovering old files, otherwise this operation would omit them.
  documentFiles.recover()
  const { knowledgeBases: kbs, documents, conversations, highlights, documentIndexes: indexes,
    documentTrees: trees, settings, documentAbstracts, liveWeb } = normalized

  // Discover orphan directories too. Check the entire root before staging;
  // symlinks, path aliases and non-regular entries must never be replaced.
  assertSafeTree(documentsRoot)
  const fileChanges = new Map<string, DocumentFileChange>()
  for (const name of readdirSync(documentsRoot)) {
    const path = checkedManagedPath(documentsRoot, join(documentsRoot, name))
    if (!fileStat(path)?.isDirectory()) throw new Error('文档根目录包含非文档目录')
    fileChanges.set(name, { id: name, type: 'pdf', data: null })
  }
  for (const document of documents) {
    const path = documentSourcePath(documentsRoot, document)
    if (fileStat(path) && !fileStat(path)?.isFile()) throw new Error('文档源文件目标路径无效')
    fileChanges.set(document.id, {
      id: document.id, type: document.type,
      data: document.sourceData === null ? null : Buffer.from(document.sourceData, 'base64'),
      resources: normalized.resources.filter(resource => resource.documentId === document.id).map(resource => ({
        id: resource.id, mime: resource.mime, data: Buffer.from(resource.data, 'base64'),
      })),
    })
  }

  documentFiles.run([...fileChanges.values()], () => {
    db.exec('DELETE FROM web_summary_assets; DELETE FROM web_summaries; DELETE FROM web_qa_messages; DELETE FROM web_qa_sessions; DELETE FROM web_pages; DELETE FROM messages; DELETE FROM conversations; DELETE FROM highlights; DELETE FROM document_indexes; DELETE FROM document_trees; DELETE FROM document_parses; DELETE FROM document_assets; DELETE FROM abstract_checkpoints; DELETE FROM document_abstracts; DELETE FROM documents; DELETE FROM knowledge_bases; DELETE FROM settings;')

    for (const kb of kbs) {
      db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(kb.id, kb.name, kb.description ?? '', kb.color ?? '#3db8a0', kb.createdAt)
    }

    for (const p of documents) {
      db.prepare(`INSERT INTO documents
        (id, knowledge_base_id, type, title, creators, description, year, tags, status, source_name, source_hash, source_size, added_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        p.id, p.knowledgeBaseId, p.type, p.title, JSON.stringify(p.creators), p.description,
        p.year, JSON.stringify(p.tags), p.status, p.sourceName, p.sourceHash, p.sourceSize, p.addedAt, p.updatedAt,
      )
    }
    for (const resource of normalized.resources) {
      db.prepare('INSERT INTO document_resources(id,document_id,logical_path,mime,content_hash,byte_length) VALUES (?,?,?,?,?,?)')
        .run(resource.id, resource.documentId, resource.logicalPath, resource.mime, resource.contentHash, resource.byteLength)
    }

    for (const c of conversations) {
      db.prepare('INSERT INTO conversations (id, title, document_ids, created_at) VALUES (?, ?, ?, ?)')
        .run(c.id, c.title, JSON.stringify(c.documentIds ?? []), c.createdAt ?? Date.now())
      for (const m of (c.messages ?? [])) {
        db.prepare('INSERT INTO messages (id, conversation_id, role, content, sources, error, truncated, context, run_id, run_status, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(m.id, c.id, m.role, m.content, JSON.stringify(m.sources ?? []),
            m.error ?? '', m.truncated ? 1 : 0, m.context ?? '', m.runId ?? '',
            m.runStatus === 'preparing' || m.runStatus === 'streaming' ? 'interrupted' : m.runStatus ?? '',
            m.timestamp ?? Date.now())
      }
    }

    for (const h of highlights) {
      db.prepare('INSERT INTO highlights (id, document_id, text, page_num, color, note, start_offset, end_offset, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(h.id, h.document_id, h.text, h.page_num ?? h.pageNum ?? 0, h.color ?? '#c9a84c',
          h.note ?? '', h.start_offset ?? h.startOffset ?? 0, h.end_offset ?? h.endOffset ?? 0,
          h.created_at ?? h.createdAt ?? Date.now())
    }

    for (const ix of indexes) {
      db.prepare('INSERT INTO document_indexes (document_id, index_json, pages_json, created_at) VALUES (?, ?, ?, ?)')
        .run(ix.document_id, ix.index_json ?? ix.indexJson, ix.pages_json ?? ix.pagesJson, Date.now())
    }

    for (const t of trees) {
      db.prepare(`INSERT INTO document_trees
        (document_id, tree_json, blocks_json, schema_version, prompt_version, build_model,
         source_hash, build_config_hash, input_tokens, output_tokens, build_latency_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          t.document_id, t.tree_json ?? t.treeJson, t.blocks_json ?? t.blocksJson,
          t.schema_version ?? t.schemaVersion ?? 1, t.prompt_version ?? t.promptVersion ?? '',
          t.build_model ?? t.buildModel ?? '', t.source_hash ?? t.sourceHash ?? '',
          t.build_config_hash ?? t.buildConfigHash ?? '',
          t.input_tokens ?? t.inputTokens ?? 0, t.output_tokens ?? t.outputTokens ?? 0,
          t.build_latency_ms ?? t.buildLatencyMs ?? 0, t.created_at ?? t.createdAt ?? Date.now(),
        )
    }

    getDoclingRepository().importBackup({
      parses: normalized.docling.parses.map(({ document_id, ...row }) => ({ ...row, paper_id: document_id })),
      assets: normalized.docling.assets.map(({ document_id, ...row }) => ({ ...row, paper_id: document_id })),
    })
    getWebQaRepository().importBackup({
      pages: liveWeb.pages,
      sessions: liveWeb.sessions,
      messages: liveWeb.messages,
    })
    getWebSummaryRepository().importValidatedBackup({
      summaries: liveWeb.summaries,
      summaryAssets: liveWeb.summaryAssets,
    })
    getWebSummaryRepository().interruptRunning(Date.now())
    getWebQaRepository().interruptRunning()
    getDocumentSummaryRepository().importBackup({
      records: normalized.documentSummary.records.map(row => ({ ...row, kind: row.kind === 'document' ? 'paper' : row.kind })),
      assets: normalized.documentSummary.assets.map(row => ({ ...row, kind: row.kind === 'document' ? 'paper' : row.kind })),
    })

    for (const row of documentAbstracts) {
      getPaperAbstractRepository().save({
        documentId: String(row.document_id),
        content: String(row.content),
        sources: normalizeSourceList(typeof row.sources_json === 'string' ? JSON.parse(row.sources_json) : []),
        truncated: !!row.truncated,
      }, row.pipeline_version === PAPER_ABSTRACT_PIPELINE_VERSION ? PAPER_ABSTRACT_PIPELINE_VERSION : 0)
    }

    for (const s of settings) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(s.key, s.value)
    }

    // Creating the fallback library belongs to the same atomic restore.
    if (!kbs.length) {
      db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('default', '默认知识库', '未分类论文', '#3db8a0', Date.now())
    }
  })
}
