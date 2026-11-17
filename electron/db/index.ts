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
import { migrateWebPageHistory } from './webQaMigration'
import { normalizeLegacyDocumentReferences, normalizeSourceList } from '../../src/utils/sourceRef'
import { stripApiKeysFromSettings } from '../../src/utils/exportSanitize'
import { planFragmentMerge } from '../../src/utils/highlightMerge'
import { isSafePaperId } from '../paperProtocol'
import { migrateChatRuns } from './chatRun'
import { normalizeBackupToDocuments, validatePaperCreateInput, validateChatMessageWrite, validateChatMessagePatch } from './backupValidation'
import { createPaperFileTransactions } from './paperFileTransactions'
import type { DocumentBackupV2 } from '../../src/types/backup'
import type { LocalDocument } from '../../src/types/document'
import type { KnowledgeBase } from '../../src/types/paper'

let db: Database.Database
let papersDir: string
let paperFiles: ReturnType<typeof createDocumentFiles>

function paperFileRemovals(papers: Array<{ id: string }>) {
  return papers.map(paper => ({ id: paper.id, type: 'pdf' as const, data: null }))
}

function checkedPaperDestination(id: unknown, allowExisting: boolean): string {
  if (!isSafePaperId(id)) throw new Error('论文 ID 无效')
  const filePath = documentSourcePath(papersDir, { id, type: 'pdf' })
  const stat = fileStat(filePath)
  if (stat && (!allowExisting || !stat.isFile())) throw new Error('论文 PDF 目标路径无效')
  return filePath
}

export function initDb() {
  if (db?.open) db.close()
  const userData = app.getPath('userData')
  const dbPath = join(userData, 'papermind.db')
  papersDir = join(userData, 'documents')
  const legacyPapersRoot = join(userData, 'papers')

  db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  const migration = { db, userData, documentsRoot: papersDir, legacyPapersRoot }
  // Older installations may lack columns required by the SQL copy. Recover
  // their existing PDF transactions before reading any source bytes.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='papers'").get()) {
    db.exec(LEGACY_PAPER_SCHEMA)
    mkdirSync(legacyPapersRoot, { recursive: true })
    createPaperFileTransactions(db, legacyPapersRoot).recover()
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
  paperFiles = createDocumentFiles(db, papersDir)
  paperFiles.recover()
  migrateChatRuns(db)
  migrateWebPageHistory(db)
  const webSnapshotColumns = (db.prepare('PRAGMA table_info(web_snapshots)').all() as Array<{ name: string }>).map(row => row.name)
  if (!webSnapshotColumns.includes('visual_pdf')) db.exec('ALTER TABLE web_snapshots ADD COLUMN visual_pdf BLOB')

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
    id: r.id, paperId: r.document_id, pageNum: r.page_num, text: r.text,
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
    paperFiles.recover()
    const papers = db.prepare('SELECT id FROM documents WHERE knowledge_base_id = ?').all(id) as { id: string }[]
    paperFiles.run(paperFileRemovals(papers), () => {
      db.prepare('DELETE FROM knowledge_bases WHERE id = ?').run(id)
    })
  },
}

// ---------- Papers ----------
export const paperApi = {
  list: () => {
    const rows = db.prepare("SELECT * FROM documents WHERE type='pdf' ORDER BY added_at DESC").all() as any[]
    return rows.map(deserializePaper)
  },
  get: (id: string) => {
    const row = db.prepare("SELECT * FROM documents WHERE id=? AND type='pdf'").get(id) as any
    return row ? deserializePaper(row) : null
  },
  filePath: (id: string): string | null => {
    const row = db.prepare('SELECT type FROM documents WHERE id=?').get(id) as { type: string } | undefined
    return row?.type === 'pdf' ? paperFiles.path(id) : null
  },
  restoreFile: (id: unknown, fileData: unknown): void => {
    paperFiles.recover()
    if (!isSafePaperId(id)) throw new Error('论文 ID 无效')
    const row = db.prepare('SELECT type,source_hash FROM documents WHERE id=?').get(id) as { type: string; source_hash: string } | undefined
    if (!row || row.type !== 'pdf') throw new Error('论文不存在或类型不匹配')
    if (!/^[a-f0-9]{64}$/i.test(row.source_hash ?? '')) throw new Error('这篇论文没有可信的原文件哈希，无法安全补回 PDF；请使用包含原文件的备份恢复。')
    checkedPaperDestination(id, false)
    if (typeof fileData !== 'string' || !fileData || fileData.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(fileData)) throw new Error('PDF 文件数据无效')
    const bytes = Buffer.from(fileData, 'base64')
    if (bytes.toString('base64') !== fileData) throw new Error('PDF 文件数据无效')
    // Exact trusted bytes also accept leading PDF data supported by pdf.js.
    if (sourceHash(bytes) !== row.source_hash.toLowerCase()) throw new Error('所选 PDF 与原论文不匹配，请选择原始 PDF 文件。')
    paperFiles.run([{ id, type: 'pdf', data: bytes }], () => {
      checkedPaperDestination(id, false)
      db.prepare('UPDATE documents SET source_size=? WHERE id=?').run(bytes.length, id)
    })
  },
  create: (paper: unknown) => {
    validatePaperCreateInput(paper)
    if (!db.prepare('SELECT 1 FROM knowledge_bases WHERE id=?').get(paper.knowledgeBaseId)) throw new Error('论文知识库不存在')
    if (db.prepare('SELECT 1 FROM documents WHERE id=?').get(paper.id)) throw new Error('论文 ID 已存在')
    checkedPaperDestination(paper.id, false)
    const bytes = Buffer.from(paper.fileData, 'base64')
    const hash = sourceHash(bytes)
    if (paper.fileHash && paper.fileHash.toLowerCase() !== hash) throw new Error('PDF 哈希不匹配')
    paperFiles.run([{ id: paper.id, type: 'pdf', data: bytes }], () => {
      db.prepare(`INSERT INTO documents
        (id, knowledge_base_id, type, title, creators, description, year, tags, status, source_name, source_hash, source_size, added_at, updated_at)
        VALUES (?, ?, 'pdf', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        paper.id, paper.knowledgeBaseId, paper.title, JSON.stringify(paper.authors),
        paper.abstract, paper.year, JSON.stringify(paper.tags), paper.status,
        paper.fileName, hash, bytes.length, paper.addedAt, paper.addedAt,
      )
    })
    return { ...paper, fileHash: hash }
  },
  update: (id: string, patch: any) => {
    const current = db.prepare("SELECT * FROM documents WHERE id=? AND type='pdf'").get(id) as any
    if (!current) return
    const merged = {
      title: patch.title ?? current.title,
      authors: patch.authors !== undefined ? JSON.stringify(patch.authors) : current.creators,
      abstract: patch.abstract ?? current.description,
      year: patch.year ?? current.year,
      tags: patch.tags !== undefined ? JSON.stringify(patch.tags) : current.tags,
      status: patch.status ?? current.status,
      knowledge_base_id: patch.knowledgeBaseId ?? current.knowledge_base_id,
    }
    db.prepare(`UPDATE documents SET title=?, creators=?, description=?, year=?, tags=?, status=?, knowledge_base_id=? WHERE id=?`)
      .run(merged.title, merged.authors, merged.abstract, merged.year, merged.tags, merged.status, merged.knowledge_base_id, id)
  },
  remove: (id: string) => {
    paperFiles.recover()
    const row = db.prepare("SELECT id FROM documents WHERE id=? AND type='pdf'").get(id) as any
    const removals = row ? paperFileRemovals([{ id }]) : []
    paperFiles.run(removals, () => {
      db.prepare("DELETE FROM documents WHERE id=? AND type='pdf'").run(id)
    })
  },
  // PDF-only compatibility façade; paths never cross into the renderer.
  readFile: (id: string) => paperApi.filePath(id) ? paperFiles.read(id)?.toString('base64') ?? null : null,
}

function deserializePaper(row: any) {
  return {
    id: row.id,
    knowledgeBaseId: row.knowledge_base_id,
    title: row.title,
    authors: JSON.parse(row.creators),
    abstract: row.description,
    year: row.year,
    tags: JSON.parse(row.tags),
    status: row.status,
    fileName: row.source_name,
    fileHash: row.source_hash ?? '',
    addedAt: row.added_at,
  }
}

// ---------- Conversations & Messages ----------
export const chatApi = {
  listConversations: () => {
    const convs = db.prepare('SELECT * FROM conversations ORDER BY created_at DESC').all() as any[]
    return convs.map(c => ({
      id: c.id,
      title: c.title,
      paperIds: JSON.parse(c.document_ids),
      createdAt: c.created_at,
      messages: (db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC').all(c.id) as any[])
        .map(m => ({ id: m.id, role: m.role, content: m.content, sources: normalizeSourceList(JSON.parse(m.sources)), timestamp: m.timestamp, error: m.error ?? '', truncated: !!m.truncated, context: m.context ?? '', runId: m.run_id || undefined, runStatus: m.run_status || undefined })),
    }))
  },
  createConversation: (conv: { id: string; title: string; paperIds: string[]; createdAt: number }) => {
    db.prepare('INSERT INTO conversations (id, title, document_ids, created_at) VALUES (?, ?, ?, ?)')
      .run(conv.id, conv.title, JSON.stringify(conv.paperIds), conv.createdAt)
    return { ...conv, messages: [] }
  },
  updateConversation: (id: string, patch: { title?: string; paperIds?: string[] }) => {
    const cur = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as any
    if (!cur) return
    db.prepare('UPDATE conversations SET title=?, document_ids=? WHERE id=?')
      .run(patch.title ?? cur.title, patch.paperIds ? JSON.stringify(patch.paperIds) : cur.document_ids, id)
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
  listByPaper: (paperId: string) => {
    const rows = db.prepare('SELECT * FROM highlights WHERE document_id = ? ORDER BY created_at ASC').all(paperId) as any[]
    return rows.map(r => ({
      id: r.id,
      paperId: r.document_id,
      text: r.text,
      pageNum: r.page_num,
      color: r.color,
      note: r.note,
      startOffset: r.start_offset,
      endOffset: r.end_offset,
      createdAt: r.created_at,
    }))
  },
  create: (h: { id: string; paperId: string; text: string; pageNum: number; color: string; note: string; startOffset?: number; endOffset?: number; createdAt: number }) => {
    db.prepare('INSERT INTO highlights (id, document_id, text, page_num, color, note, start_offset, end_offset, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(h.id, h.paperId, h.text, h.pageNum, h.color, h.note, h.startOffset ?? 0, h.endOffset ?? 0, h.createdAt)
    return { ...h, startOffset: h.startOffset ?? 0, endOffset: h.endOffset ?? 0 }
  },
  remove: (id: string) => db.prepare('DELETE FROM highlights WHERE id = ?').run(id),
  update: (id: string, patch: { note?: string }) => {
    const cur = db.prepare('SELECT * FROM highlights WHERE id = ?').get(id) as any
    if (!cur) return
    db.prepare('UPDATE highlights SET note = ? WHERE id = ?').run(patch.note ?? cur.note, id)
  },
}

// ---------- Settings (key-value, e.g. LLM config) ----------
export const settingsApi = {
  get: (key: string) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    return row ? JSON.parse(row.value) : null
  },
  set: (key: string, value: unknown) => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  },
}

// ---------- Paper Indexes ----------
export const indexApi = {
  list: () => (db.prepare('SELECT document_id FROM document_indexes').all() as any[]).map(r => r.document_id as string),
  get: (paperId: string) => {
    const row = db.prepare('SELECT index_json, pages_json FROM document_indexes WHERE document_id = ?').get(paperId) as any
    return row ? { indexJson: row.index_json, pagesJson: row.pages_json } : null
  },
  set: (paperId: string, indexJson: string, pagesJson: string) => {
    db.prepare('INSERT INTO document_indexes (document_id, index_json, pages_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(document_id) DO UPDATE SET index_json=excluded.index_json, pages_json=excluded.pages_json, created_at=excluded.created_at')
      .run(paperId, indexJson, pagesJson, Date.now())
  },
}

// ---------- Paper Semantic Trees ----------
// 轻量语义树（方案 2026-09-15）：tree_json 保存导航结构，blocks_json 保存原文证据块。
// 建树元信息（模型 / 提示版本 / 指纹 / token / 时延）随行保存，供判断是否需要重建（§10.3）。
function deserializeTree(row: any) {
  return {
    paperId: row.document_id,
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
  get: (paperId: string) => {
    const row = db.prepare('SELECT * FROM document_trees WHERE document_id = ?').get(paperId) as any
    return row ? deserializeTree(row) : null
  },
  set: (paperId: string, record: any) => {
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
        paperId, record.treeJson, record.blocksJson, record.schemaVersion, record.promptVersion,
        record.buildModel, record.sourceHash, record.buildConfigHash ?? '',
        record.inputTokens ?? 0, record.outputTokens ?? 0,
        record.buildLatencyMs ?? 0, Date.now(),
      )
  },
  remove: (paperId: string) => db.prepare('DELETE FROM document_trees WHERE document_id = ?').run(paperId),
}

export const getDocumentRepository = () => createDocumentRepository(db)
export const getDocumentFiles = () => paperFiles
export const getDocumentsRoot = () => papersDir

export const getDoclingRepository = () => createDoclingRepository(db)
export const getDocumentSummaryRepository = () => createDocumentSummaryRepository(db)
export const getAbstractCheckpointRepository = () => createAbstractCheckpointRepository(db)
export const getPaperAbstractRepository = () => createPaperAbstractRepository(db)
export const getWebQaRepository = () => createWebQaRepository(db)

/** 全量导出。默认剔除设置里的明文 API Key，勾选后才原样带出（#5）。 */
export function exportAll(opts: { includeApiKey?: boolean } = {}): DocumentBackupV2 {
  paperFiles.recover()
  const documents = (db.prepare(`SELECT id,knowledge_base_id AS knowledgeBaseId,type,title,creators,description,year,tags,status,
    source_name AS sourceName,source_hash AS sourceHash,source_size AS sourceSize,added_at AS addedAt,updated_at AS updatedAt
    FROM documents ORDER BY added_at DESC`).all() as Array<Omit<LocalDocument, 'creators' | 'tags'> & { creators: string; tags: string }>)
    .map(row => ({ ...row, creators: JSON.parse(row.creators), tags: JSON.parse(row.tags),
      sourceData: (() => {
        const path = paperFiles.path(row.id)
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
      const path = documentResourcePath(papersDir, row.documentId, row.id, row.mime)
      if (!fileStat(path)?.isFile() || fileStat(path)!.size > 12 * 1024 * 1024) throw new Error('文档资源文件缺失或无效或超过大小限制')
      return { ...row, data: readFileSync(path).toString('base64') }
    })
  const canonicalDocling = getDoclingRepository().exportBackup()
  const canonicalRows = (rows: Array<Record<string, unknown>>) => rows.map(({ paper_id, ...row }) => ({ ...row, document_id: paper_id }))
  const summary = getDocumentSummaryRepository().exportBackup()
  const settingsRows = db.prepare('SELECT * FROM settings').all() as Array<{ key: string; value: string }>
  const webQa = getWebQaRepository().exportBackup()
  const settings = opts.includeApiKey ? settingsRows : stripApiKeysFromSettings(settingsRows)
  const backup = normalizeBackupToDocuments({
    version: 2, exportedAt: Date.now(), knowledgeBases: kbApi.list(), documents, resources,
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
    webQa,
    settings,
  })
  // Web exports retain their established preview payload; imports still rebuild it.
  return { ...backup, webQa, settings }
}

export function clearAll() {
  paperFiles.recover()
  const papers = db.prepare('SELECT id FROM documents').all() as { id: string }[]
  paperFiles.run(paperFileRemovals(papers), () => {
    db.exec('DELETE FROM web_qa_messages; DELETE FROM web_qa_sessions; DELETE FROM web_snapshots; DELETE FROM web_pages; DELETE FROM messages; DELETE FROM conversations; DELETE FROM highlights; DELETE FROM documents; DELETE FROM knowledge_bases; DELETE FROM settings;')
    db.prepare('INSERT INTO knowledge_bases (id, name, description, color, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('default', '默认知识库', '未分类论文', '#3db8a0', Date.now())
  })
}

export function importAll(input: unknown) {
  const normalized = normalizeBackupToDocuments(input)
  // A previous failed rollback can still hold PDFs in quarantine. Restore them
  // before discovering old files, otherwise this operation would omit them.
  paperFiles.recover()
  const { knowledgeBases: kbs, documents, conversations, highlights, documentIndexes: indexes,
    documentTrees: trees, settings, documentAbstracts, webQa } = normalized

  // Discover orphan directories too. Check the entire root before staging;
  // symlinks, path aliases and non-regular entries must never be replaced.
  assertSafeTree(papersDir)
  const fileChanges = new Map<string, DocumentFileChange>()
  for (const name of readdirSync(papersDir)) {
    const path = checkedManagedPath(papersDir, join(papersDir, name))
    if (!fileStat(path)?.isDirectory()) throw new Error('文档根目录包含非文档目录')
    fileChanges.set(name, { id: name, type: 'pdf', data: null })
  }
  for (const document of documents) {
    const path = documentSourcePath(papersDir, document)
    if (fileStat(path) && !fileStat(path)?.isFile()) throw new Error('文档源文件目标路径无效')
    fileChanges.set(document.id, {
      id: document.id, type: document.type,
      data: document.sourceData === null ? null : Buffer.from(document.sourceData, 'base64'),
      resources: normalized.resources.filter(resource => resource.documentId === document.id).map(resource => ({
        id: resource.id, mime: resource.mime, data: Buffer.from(resource.data, 'base64'),
      })),
    })
  }

  paperFiles.run([...fileChanges.values()], () => {
    db.exec('DELETE FROM web_qa_messages; DELETE FROM web_qa_sessions; DELETE FROM web_snapshots; DELETE FROM web_pages; DELETE FROM messages; DELETE FROM conversations; DELETE FROM highlights; DELETE FROM document_indexes; DELETE FROM document_trees; DELETE FROM document_parses; DELETE FROM document_assets; DELETE FROM abstract_checkpoints; DELETE FROM document_abstracts; DELETE FROM documents; DELETE FROM knowledge_bases; DELETE FROM settings;')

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
    getWebQaRepository().importBackup(webQa)
    getDocumentSummaryRepository().importBackup({
      records: normalized.documentSummary.records.map(row => ({ ...row, kind: row.kind === 'document' ? 'paper' : row.kind })),
      assets: normalized.documentSummary.assets.map(row => ({ ...row, kind: row.kind === 'document' ? 'paper' : row.kind })),
    })

    for (const row of documentAbstracts) {
      getPaperAbstractRepository().save({
        paperId: String(row.document_id),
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
