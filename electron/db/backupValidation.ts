import { SAG2_DECISION_CONFIG_KEY, validateSag2DecisionConfig } from '../../src/utils/sag2/decisionConfig'
import { validateWebSummaryImage } from './webSummaryAssetValidation'
import { webSummaryAssetReferences, WEB_SUMMARY_TOTAL_ASSET_LIMIT } from '../../src/utils/webSummaryAssets'
import type { BackupDocument, BackupRow, DocumentBackupV2, DocumentBackupV3, LegacyWebQaBackup, LiveWebBackup } from '../../src/types/backup'
import { validateDocumentId } from '../../src/utils/documentValidation'
import { normalizeLegacyDocumentReferences } from '../../src/utils/sourceRef'
import { isParsedDocument, MAX_IMAGE_BYTES, ASSET_ID_PATTERN } from '../../src/utils/doclingDocument'
import { documentResourceExtension } from '../documentFiles'
import { preflightDocxSync } from '../docxPreflight'
import { imageIdentity } from './docling'
import { createHash } from 'crypto'
import type { ChatMessageWrite, ChatMessagePatch } from '../../src/types/chatRun'
import { canonicalWebPageUrl, normalizeWebEntryUrl } from '../../src/utils/webPageUrl'
import { validateDocumentSummaryBackup } from './documentSummary'

const runStatuses = new Set(['preparing', 'streaming', 'completed', 'failed', 'cancelled', 'interrupted'])

function validateLegacyWebVisualPdf(value: unknown): void {
  if (typeof value !== 'string' || !value || value.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
    || value.length > 64 * 1024 * 1024 * 1.4) invalid('网页视觉 PDF')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > 64 * 1024 * 1024 || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))
    || bytes.toString('base64') !== value) invalid('网页视觉 PDF')
}

function invalid(detail: string): never {
  throw new Error(`备份文件内容无效：${detail}`)
}

function object(value: unknown, detail: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(detail)
  return value as Record<string, unknown>
}

function entries(value: unknown, detail: string): Record<string, unknown>[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) invalid(detail)
  return value.map((item, index) => object(item, `${detail}[${index}]`))
}

function string(value: unknown, detail: string): string {
  if (typeof value !== 'string' || !value) invalid(detail)
  return value
}

function text(value: unknown, detail: string): string {
  if (typeof value !== 'string') invalid(detail)
  return value
}

function optionalString(value: unknown, detail: string) {
  if (value !== undefined && value !== null && typeof value !== 'string') invalid(detail)
}

function paperId(value: unknown, detail: string): string {
  // Identifier format of the pre-document paper library.
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9:_-]+$/.test(value)) invalid(detail)
  return value
}

function uniqueId(value: string, seen: Set<string>, detail: string) {
  if (seen.has(value)) invalid(`${detail} 重复`)
  seen.add(value)
}

function validateLlmSettings(value: unknown, detail: string, legacy: boolean) {
  const config = object(value, detail)
  // The single-config migration supplies id, name and topK, but does not merge
  // the remaining connection fields with the default profile.
  if (!legacy || config.id !== undefined) string(config.id, `${detail}.id`)
  if (!legacy || config.name !== undefined) text(config.name, `${detail}.name`)
  if (typeof config.provider !== 'string' || !['openai', 'anthropic', 'ollama'].includes(config.provider)) invalid(`${detail}.provider`)
  for (const key of ['model', 'apiKey', 'baseUrl', 'systemPrompt']) text(config[key], `${detail}.${key}`)
  if (config.custom !== undefined && typeof config.custom !== 'boolean') invalid(detail)
  for (const key of ['models', 'availableModels']) {
    const models = config[key]
    if (models === undefined) continue
    if (!Array.isArray(models) || models.some(id => typeof id !== 'string' || !id.trim())
      || new Set(models).size !== models.length || (key === 'models' && !models.includes(config.model))) {
      invalid(`${detail}.${key}`)
    }
  }
  if (typeof config.temperature !== 'number' || !Number.isFinite(config.temperature)) invalid(`${detail}.temperature`)
  // Older backups can omit maxTokens; init normalizes it to unlimited. Keep
  // numeric legacy sentinels and fractions for that same normalization path.
  if (config.maxTokens !== undefined && (typeof config.maxTokens !== 'number' || !Number.isFinite(config.maxTokens))) invalid(`${detail}.maxTokens`)
  if (!legacy || config.topK !== undefined) {
    if (!Number.isSafeInteger(config.topK) || Number(config.topK) < 0) invalid(`${detail}.topK`)
  }
}

function validateSetting(key: string, raw: unknown) {
  const detail = `settings.${key}`
  if (typeof raw !== 'string') invalid(detail)
  let value: unknown
  try { value = JSON.parse(raw) }
  catch { invalid(`${detail} 不是有效的 JSON`) }

  switch (key) {
    case SAG2_DECISION_CONFIG_KEY:
      try { validateSag2DecisionConfig(value) }
      catch { invalid(detail) }
      return
    case 'llm_profiles': {
      // null and an empty list use the existing default/llm_config fallback.
      if (value === null) return
      if (!Array.isArray(value)) invalid(detail)
      const ids = new Set<string>()
      value.forEach((profile, index) => {
        const profileDetail = `${detail}[${index}]`
        validateLlmSettings(profile, profileDetail, false)
        uniqueId((profile as Record<string, unknown>).id as string, ids, `${profileDetail}.id`)
      })
      return
    }
    case 'llm_config':
      if (value !== null) validateLlmSettings(value, detail, true)
      return
    case 'chat_reasoning_mode':
      if (value !== 'fast' && value !== 'auto' && value !== 'deep') invalid(detail)
      return
    case 'llm_profile_chat':
    case 'llm_profile_index':
    case 'huggingface_token':
      // Missing/deleted profile selections fall back to the first profile.
      if (value !== null) text(value, detail)
      return
    case 'llm_max_tokens_unlimited_migrated':
      if (typeof value !== 'boolean') invalid(detail)
      return
    case 'semantic_tree_enabled':
      // Historical settings also encoded this boolean as a JSON string.
      if (typeof value !== 'boolean' && value !== 'true' && value !== 'false') invalid(detail)
      return
    case 'ek5_context_chars':
      if (!Number.isInteger(value) || Number(value) < 4000 || Number(value) > 1_000_000) invalid(detail)
      return
    case 'docling_config': {
      if (value === null) return
      const legacy = object(value, detail)
      if (legacy.apiKey !== undefined && typeof legacy.apiKey !== 'string') invalid(detail)
      return
    }
  }
}

export function normalizeSettingForImport(row: { key: string; value: string }): { key: string; value: string } | null {
  if (row.key === 'docling_config') return null
  if (row.key === SAG2_DECISION_CONFIG_KEY) {
    return { key: row.key, value: JSON.stringify(validateSag2DecisionConfig(JSON.parse(row.value))) }
  }
  return row
}

export function normalizeWebQaBackup(value: unknown): LegacyWebQaBackup {
  const backup = object(value, 'webQa')
  const hasPages = backup.pages !== undefined
  const pageRows = entries(backup.pages, 'webQa.pages')
  const snapshots = entries(backup.snapshots, 'webQa.snapshots')
  const sessions = entries(backup.sessions, 'webQa.sessions')
  const messages = entries(backup.messages, 'webQa.messages')
  const pages: LegacyWebQaBackup['pages'] = []
  const pageIds = new Set<string>()
  const pageByUrl = new Map<string, string>()
  const snapshotIds = new Set<string>()
  const sessionIds = new Set<string>()
  const messageIds = new Set<string>()
  const id = (value: unknown, detail: string): string => {
    const result = string(value, detail)
    if (!/^[\w-]{1,128}$/.test(result)) invalid(detail)
    return result
  }
  const time = (value: unknown, detail: string): number => {
    if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(detail)
    return Number(value)
  }
  for (const p of pageRows) {
    const pageId = id(p.id, '网页 ID')
    uniqueId(pageId, pageIds, '网页 ID')
    const canonicalUrl = string(p.canonicalUrl, '网页地址')
    try {
      if (canonicalWebPageUrl(canonicalUrl) !== canonicalUrl) invalid('网页地址')
    } catch { invalid('网页地址') }
    if (pageByUrl.has(canonicalUrl)) invalid('网页地址重复')
    pageByUrl.set(canonicalUrl, pageId)
    pages.push({ id: pageId, canonicalUrl, title: text(p.title, '网页标题'),
      createdAt: time(p.createdAt, '网页创建时间'), lastOpenedAt: time(p.lastOpenedAt, '网页打开时间') })
  }
  const normalizedSnapshots: LegacyWebQaBackup['snapshots'] = []
  for (const s of snapshots) {
    const snapshotId = id(s.id, '网页快照 ID')
    uniqueId(snapshotId, snapshotIds, '网页快照 ID')
    const url = string(s.finalUrl, '网页快照地址')
    let canonical: string
    try {
      canonical = canonicalWebPageUrl(url)
    } catch { invalid('网页快照地址') }
    const title = text(s.title, '网页标题')
    const html = text(s.html, '网页快照内容')
    const capturedAt = time(s.capturedAt, '网页快照时间')
    if (Buffer.byteLength(html, 'utf8') !== s.byteLength || Number(s.byteLength) > 8 * 1024 * 1024) invalid('网页快照大小')
    if (createHash('sha256').update(html, 'utf8').digest('hex') !== s.contentHash) invalid('网页快照指纹')
    const archiveMhtml = s.archiveMhtml === undefined ? undefined : string(s.archiveMhtml, '网页原貌缓存')
    const visualPdf = s.visualPdf === undefined ? undefined : string(s.visualPdf, '网页视觉 PDF')
    if (visualPdf !== undefined) validateLegacyWebVisualPdf(visualPdf)
    if (archiveMhtml !== undefined && (!/^[A-Za-z0-9+/]+={0,2}$/.test(archiveMhtml)
      || archiveMhtml.length % 4 !== 0 || Buffer.byteLength(archiveMhtml, 'base64') > 32 * 1024 * 1024
      || Buffer.from(archiveMhtml, 'base64').toString('base64') !== archiveMhtml)) invalid('网页原貌缓存')
    let pageId: string
    if (hasPages) {
      pageId = id(s.pageId, '网页 ID')
      if (!pageIds.has(pageId) || pageByUrl.get(canonical!) !== pageId) invalid('网页快照引用的网页不存在或地址不匹配')
    } else {
      pageId = pageByUrl.get(canonical!) ?? createHash('sha256').update(`web-page:${canonical!}`).digest('hex')
      if (!pageByUrl.has(canonical!)) {
        pageByUrl.set(canonical!, pageId)
        pageIds.add(pageId)
        pages.push({ id: pageId, canonicalUrl: canonical!, title,
          createdAt: capturedAt, lastOpenedAt: capturedAt })
      } else {
        const page = pages.find(row => row.id === pageId)!
        if (capturedAt > page.lastOpenedAt) { page.lastOpenedAt = capturedAt; page.title = title }
      }
    }
    normalizedSnapshots.push({ id: snapshotId, pageId, finalUrl: url, title, html, archiveMhtml, ...(visualPdf ? { visualPdf } : {}),
      capturedAt, contentHash: String(s.contentHash), byteLength: Number(s.byteLength),
      lastSeenAt: time(s.lastSeenAt ?? capturedAt, '网页快照最近查看时间'),
      preview: { blocks: [], truncated: false } })
  }
  const normalizedSessions: LegacyWebQaBackup['sessions'] = []
  for (const s of sessions) {
    const sessionId = id(s.id, '网页会话 ID')
    uniqueId(sessionId, sessionIds, '网页会话 ID')
    const snapshotId = id(s.snapshotId, '网页快照 ID')
    if (!snapshotIds.has(snapshotId)) invalid('网页快照不存在')
    normalizedSessions.push({ id: sessionId, snapshotId,
      createdAt: time(s.createdAt, '网页会话时间'), updatedAt: time(s.updatedAt, '网页会话时间') })
  }
  const normalizedMessages: LegacyWebQaBackup['messages'] = []
  for (const m of messages) {
    const messageId = id(m.id, '网页消息 ID')
    uniqueId(messageId, messageIds, '网页消息 ID')
    const sessionId = id(m.sessionId, '网页会话 ID')
    if (!sessionIds.has(sessionId)) invalid('网页会话不存在')
    if (m.role !== 'user' && m.role !== 'assistant') invalid('网页消息角色')
    const content = text(m.content, '网页消息内容')
    if (!['completed', 'streaming', 'failed', 'cancelled', 'interrupted'].includes(String(m.status))) invalid('网页消息状态')
    normalizedMessages.push({ id: messageId, sessionId, role: m.role, content,
      status: m.status as LegacyWebQaBackup['messages'][number]['status'],
      error: text(m.error, '网页消息错误'), modelId: text(m.modelId, '网页消息模型'),
      createdAt: time(m.createdAt, '网页消息时间') })
  }
  return { pages, snapshots: normalizedSnapshots, sessions: normalizedSessions, messages: normalizedMessages }
}

export function validateChatMessageWrite(value: unknown): asserts value is ChatMessageWrite {
  const message = object(value, '聊天消息')
  string(message.id, '消息 ID')
  string(message.conversationId, '会话 ID')
  if (message.role !== 'user' && message.role !== 'assistant') invalid('消息角色')
  if (typeof message.content !== 'string' || !Array.isArray(message.sources)) invalid('消息内容或来源')
  if (!Number.isSafeInteger(message.timestamp)) invalid('消息时间')
  optionalString(message.error, '消息错误')
  optionalString(message.context, '消息上下文')
  optionalString(message.runId, '运行 ID')
  if (message.truncated !== undefined && typeof message.truncated !== 'boolean') invalid('截断标记')
  if (message.runStatus !== undefined && !runStatuses.has(message.runStatus as string)) invalid('运行状态')
}

export function validateChatMessagePatch(value: unknown): asserts value is ChatMessagePatch {
  const patch = object(value, '消息更新')
  optionalString(patch.content, '消息内容')
  optionalString(patch.error, '消息错误')
  optionalString(patch.context, '消息上下文')
  optionalString(patch.runId, '运行 ID')
  if (patch.sources !== undefined && !Array.isArray(patch.sources)) invalid('消息来源')
  if (patch.truncated !== undefined && typeof patch.truncated !== 'boolean') invalid('截断标记')
  if (patch.runStatus !== undefined && !runStatuses.has(patch.runStatus as string)) invalid('运行状态')
}

// The aggregate budget includes decoded sources/resources plus other UTF-8 payloads.
// Bound opaque text first, then charge each binary after validation and before restore writes.
export const MAX_BACKUP_BYTES = 1024 * 1024 * 1024
const sourceLimits = { pdf: 256 * 1024 * 1024, docx: 64 * 1024 * 1024, markdown: 16 * 1024 * 1024 }

/** Only these exact envelope locations are validated as binary later below. */
function binaryBackupField(path: string[], legacy: boolean) {
  if (path.length === 3 && /^(0|[1-9]\d*)$/.test(path[1]!)) {
    if (path[0] === (legacy ? 'papers' : 'documents') && path[2] === (legacy ? 'fileData' : 'sourceData')) return true
    if (!legacy && path[0] === 'resources' && path[2] === 'data') return true
  }
  if (path.length === 4 && /^(0|[1-9]\d*)$/.test(path[2]!)) {
    if (path[0] === 'liveWeb' && path[1] === 'summaryAssets' && path[3] === 'data') return true
    if ((path[0] === 'docling' || path[0] === 'documentSummary') && path[1] === 'assets' && path[3] === 'data') return true
    if (path[0] === 'webQa' && path[1] === 'snapshots' && (path[3] === 'archiveMhtml' || path[3] === 'visualPdf')) return true
  }
  return false
}

function checkBudget(input: unknown, legacy: boolean, limit: number) {
  let total = 0
  let nodes = 0
  const charge = (amount: number) => {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > limit - total) invalid('总大小超过 1 GiB')
    total += amount
  }
  const pending: Array<{ value: unknown; path: string[]; depth: number }> = [{ value: input, path: [], depth: 0 }]
  while (pending.length) {
    const { value, path, depth } = pending.pop()!
    if (++nodes > 1_000_000 || depth > 128) invalid('备份结构超过限制')
    if (typeof value === 'string') {
      charge(2) // String delimiters also apply to deferred binary fields.
      // The decoded charge is deferred until this exact binary field passes
      // its canonical base64, size/hash and owner validation. Names in opaque
      // objects never select this branch, even when their text looks encoded.
      if (!binaryBackupField(path, legacy)) charge(Buffer.byteLength(value))
    } else if (value && typeof value === 'object') {
      charge(2) // Object/array delimiters.
      for (const [key, child] of Object.entries(value)) {
        charge(Buffer.byteLength(key) + 4) // Key delimiters, colon and separator.
        pending.push({ value: child, path: [...path, key], depth: depth + 1 })
      }
    } else {
      charge(value === null ? 4 : value === undefined ? 0 : Buffer.byteLength(String(value)))
    }
  }
  return charge
}
function id(value: unknown, detail: string): string {
  const result = string(value, detail)
  try { validateDocumentId(result) } catch { invalid(detail) }
  return result
}
function integer(value: unknown, detail: string, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(detail)
  return Number(value)
}
function strings(value: unknown, detail: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) invalid(detail)
  return value
}
function hash(value: unknown, detail: string): string {
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value)) invalid(detail)
  return value.toLowerCase()
}
function bytes(value: unknown, detail: string, limit: number): Buffer {
  const encoded = text(value, detail)
  if (encoded.length > Math.ceil(limit / 3) * 4 || encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) invalid(detail)
  const decoded = Buffer.from(encoded, 'base64')
  if (decoded.length > limit || decoded.toString('base64') !== encoded) invalid(detail)
  return decoded
}
function displayName(value: unknown): string {
  // Legacy source names could accidentally contain an absolute local path.
  return text(value, '文档源文件名').split(/[\\/]/).pop()!
}
function relationId(row: BackupRow, detail: string): string {
  const values = [row.document_id, row.documentId, row.paper_id, row.paperId].filter(value => value !== undefined)
  const first = id(values[0], detail)
  for (const value of values) if (id(value, detail) !== first) invalid(`${detail} 冲突`)
  return first
}
function json(value: unknown, detail: string): unknown {
  try { return JSON.parse(text(value, detail)) } catch { invalid(detail) }
}
function references(value: unknown, documentIds: Set<string>) {
  if (Array.isArray(value)) { for (const child of value) references(child, documentIds); return }
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (key === 'documentId') {
      if (!documentIds.has(id(child, '文档引用 ID'))) invalid('文档引用不存在')
    } else if (key === 'documentIds') {
      for (const item of strings(child, '文档引用列表')) if (!documentIds.has(id(item, '文档引用 ID'))) invalid('文档引用不存在')
    } else references(child, documentIds)
  }
}

/** Validate and copy into one canonical, portable envelope before any restore write. */
export function normalizeBackupToDocuments(input: unknown, budgetBytes = MAX_BACKUP_BYTES): DocumentBackupV2 {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes <= 0 || budgetBytes > MAX_BACKUP_BYTES) {
    throw new Error('备份校验预算无效')
  }
  const data = object(input, '顶层对象')
  if (data.version !== 1 && data.version !== 2) throw new Error('不支持的备份文件格式（version 必须为 1 或 2）')
  const legacy = data.version === 1
  const chargeBudget = checkBudget(data, legacy, budgetBytes)
  if (data.liveWeb) {
    const web = object(data.liveWeb, 'liveWeb')
    for (const row of entries(web.summaryAssets, 'liveWeb.summaryAssets')) {
      if (typeof row.data !== 'string') invalid('liveWeb.summaryAssets.data')
      chargeBudget(Buffer.byteLength(row.data, 'base64'))
    }
  }
  // These callers supply only data URIs already accepted by their owning validators.
  const chargeDataUri = (value: string) => {
    const separator = value.indexOf(',') + 1
    chargeBudget(Buffer.byteLength(value.slice(0, separator)) + Buffer.byteLength(value.slice(separator), 'base64'))
  }
  if (!legacy) {
    for (const field of ['knowledgeBases', 'documents', 'resources']) if (!Array.isArray(data[field])) invalid(field)
  }
  const now = Date.now()
  const baseIds = new Set<string>()
  const knowledgeBases = entries(data.knowledgeBases, 'knowledgeBases').map(row => {
    const baseId = id(row.id, '知识库 ID')
    uniqueId(baseId, baseIds, '知识库 ID')
    return { id: baseId, name: text(row.name, '知识库名称'), description: text(row.description ?? '', '知识库说明'),
      color: text(row.color ?? '#3db8a0', '知识库颜色'), createdAt: integer(row.createdAt ?? row.created_at, '知识库时间', now) }
  })
  const documentIds = new Set<string>()
  const fileIds = new Set<string>()
  const documents: BackupDocument[] = entries(legacy ? data.papers : data.documents, 'documents').map(row => {
    const documentId = id(row.id, '文档 ID')
    uniqueId(documentId, documentIds, '文档 ID')
    uniqueId(documentId.toLowerCase(), fileIds, '文档路径')
    const type = legacy ? 'pdf' : row.type
    if (type !== 'pdf' && type !== 'docx' && type !== 'markdown') invalid('文档类型')
    const knowledgeBaseId = id(row.knowledgeBaseId, '文档知识库 ID')
    if (!baseIds.has(knowledgeBaseId)) invalid('文档引用了不存在的知识库')
    const sourceData = legacy ? row.fileData ?? null : row.sourceData
    const sourceBytes = sourceData === null ? null : bytes(sourceData, '文档源文件内容', sourceLimits[type])
    const givenHash = legacy ? row.fileHash : row.sourceHash
    const computed = sourceBytes ? createHash('sha256').update(sourceBytes).digest('hex') : ''
    const sourceHash = givenHash === undefined || givenHash === '' ? computed : hash(givenHash, '文档源文件哈希')
    if ((!legacy && (givenHash === undefined || (givenHash === '' && sourceBytes !== null))) || (sourceBytes && sourceHash !== computed)) invalid('文档源文件哈希不匹配')
    const sourceSize = legacy ? sourceBytes?.length ?? 0 : integer(row.sourceSize, '文档源文件大小')
    if (sourceSize > sourceLimits[type] || sourceBytes && sourceBytes.length !== sourceSize || !sourceHash && sourceSize !== 0) invalid('文档源文件大小')
    if (sourceBytes) {
      if (type === 'markdown' && (!Buffer.from(sourceBytes.toString('utf8')).equals(sourceBytes) || sourceBytes.includes(0))) invalid('Markdown 源文件编码')
      if (type === 'pdf' && !sourceBytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) invalid('PDF 源文件签名')
      if (type === 'docx' && !sourceBytes.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) invalid('DOCX 源文件签名')
      // A restored package reaches the same renderer as an imported one.
      if (type === 'docx') {
        try { preflightDocxSync(sourceBytes) } catch { invalid('DOCX 源文件内容') }
      }
    }
    if (sourceBytes) chargeBudget(sourceBytes.length)
    const status = row.status ?? (legacy ? 'unread' : undefined)
    if (status !== 'unread' && status !== 'reading' && status !== 'done') invalid('文档状态')
    const addedAt = integer(row.addedAt, '文档添加时间', legacy ? now : undefined)
    return { id: documentId, knowledgeBaseId, type, title: text(row.title ?? '', '文档标题'),
      creators: strings((legacy ? row.authors : row.creators) ?? [], '文档作者'),
      description: text((legacy ? row.abstract : row.description) ?? '', '文档说明'), year: integer(row.year, '文档年份', 0),
      tags: strings(row.tags ?? [], '文档标签'), status,
      sourceName: displayName((legacy ? row.fileName : row.sourceName) ?? ''), sourceHash, sourceSize,
      sourceData: sourceBytes ? String(sourceData) : null, addedAt, updatedAt: integer(row.updatedAt, '文档更新时间', addedAt) }
  })
  const byId = new Map(documents.map(row => [row.id, row]))
  const resourceIds = new Set<string>()
  const resourcePaths = new Set<string>()
  const resourceTotals = new Map<string, number>()
  const resources = entries(legacy ? undefined : data.resources, 'resources').map(row => {
    const resourceId = id(row.id, '资源 ID')
    uniqueId(resourceId.toLowerCase(), resourceIds, '资源 ID')
    const documentId = id(row.documentId, '资源文档 ID')
    const owner = byId.get(documentId)
    if (owner?.type !== 'markdown' || owner.sourceData === null) invalid('资源引用的 Markdown 文档不存在或源文件缺失')
    const logicalPath = string(row.logicalPath, '资源逻辑路径')
    if (logicalPath.length > 1024 || /[\\:%?#\u0000-\u001f\u007f]/.test(logicalPath)
      || logicalPath.split('/').some(part => !part || part === '.' || part === '..' || part.trim() !== part)) invalid('资源逻辑路径')
    uniqueId(`${documentId.toLowerCase()}/${logicalPath.normalize('NFC').toLowerCase()}`, resourcePaths, '资源逻辑路径')
    const mime = string(row.mime, '资源 MIME')
    // The same allowlist also controls the managed filename extension.
    documentResourceExtension(mime)
    const decoded = bytes(row.data, '资源内容', MAX_IMAGE_BYTES)
    const contentHash = hash(row.contentHash, '资源哈希')
    const byteLength = integer(row.byteLength, '资源大小')
    if (!decoded.length || decoded.length !== byteLength || createHash('sha256').update(decoded).digest('hex') !== contentHash) invalid('资源哈希或大小不匹配')
    const signature = mime === 'image/png' ? decoded.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mime === 'image/jpeg' ? decoded[0] === 255 && decoded[1] === 216 && decoded[2] === 255
        : mime === 'image/gif' ? /^GIF8[79]a$/.test(decoded.toString('ascii', 0, 6))
          : decoded.toString('ascii', 0, 4) === 'RIFF' && decoded.toString('ascii', 8, 12) === 'WEBP'
    if (!signature) invalid('资源内容与图片格式不匹配')
    const total = (resourceTotals.get(documentId) ?? 0) + byteLength
    if (total > 128 * 1024 * 1024) invalid('Markdown 资源总大小超过 128 MiB')
    resourceTotals.set(documentId, total)
    chargeBudget(decoded.length)
    return { id: resourceId, documentId, logicalPath, mime, contentHash, byteLength, data: String(row.data) }
  })
  const conversationIds = new Set<string>()
  const messageIds = new Set<string>()
  const conversations = entries(data.conversations, 'conversations').map(row => {
    const conversationId = id(row.id, '会话 ID')
    uniqueId(conversationId, conversationIds, '会话 ID')
    const documentList = strings((legacy ? row.paperIds : row.documentIds) ?? [], '会话文档列表')
    for (const documentId of documentList) if (!documentIds.has(id(documentId, '会话文档 ID'))) invalid('会话文档不存在')
    const messages = entries(row.messages, 'messages').map(message => {
      uniqueId(id(message.id, '消息 ID'), messageIds, '消息 ID')
      if (message.role !== 'user' && message.role !== 'assistant') invalid('消息角色')
      optionalString(message.runId, '运行 ID')
      if (message.runId) id(message.runId, '运行 ID')
      if (message.truncated !== undefined && typeof message.truncated !== 'boolean') invalid('消息截断标记')
      if (message.runStatus !== undefined && message.runStatus !== '' && !runStatuses.has(message.runStatus as string)) invalid('运行状态')
      const sources = normalizeLegacyDocumentReferences(message.sources ?? [])
      if (!Array.isArray(sources) || sources.some(item => typeof item !== 'string' && (!item || typeof item !== 'object' || Array.isArray(item)))) invalid('消息来源')
      references(sources, documentIds)
      return { id: String(message.id), role: message.role, content: text(message.content, '消息内容'), sources,
        error: text(message.error ?? '', '消息错误'), truncated: !!message.truncated, context: text(message.context ?? '', '消息上下文'),
        ...(message.runId ? { runId: String(message.runId) } : {}), ...(message.runStatus ? { runStatus: message.runStatus } : {}),
        timestamp: integer(message.timestamp, '消息时间', now) }
    })
    return { id: conversationId, title: text(row.title, '会话标题'), documentIds: documentList,
      createdAt: integer(row.createdAt, '会话时间', now), messages }
  })
  const relationRows = (value: unknown, detail: string, jsonFields: string[] = []) => {
    const ids = new Set<string>()
    return entries(value, detail).map(row => {
      const documentId = relationId(row, `${detail} 文档 ID`)
      if (!documentIds.has(documentId)) invalid(`${detail} 引用了不存在的文档`)
      const { paper_id: _paperId, paperId: _camelPaperId, documentId: _camelDocumentId, ...rest } = row
      const result: BackupRow = { ...rest, document_id: documentId }
      uniqueId(detail === 'highlights' ? id(row.id, '批注 ID') : documentId, ids, `${detail} ID`)
      for (const field of jsonFields) {
        const camel = field.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
        const value = normalizeLegacyDocumentReferences(json(result[field] ?? result[camel], `${detail}.${field}`))
        if (!value || typeof value !== 'object' || (['pages_json', 'blocks_json'].includes(field) && !Array.isArray(value))) invalid(`${detail}.${field}`)
        references(value, documentIds)
        result[field] = JSON.stringify(value)
        delete result[camel]
      }
      // All SQLite-bound scalar metadata must be validated before staging files.
      for (const [key, value] of Object.entries(result)) {
        if (key.endsWith('_at') || key.endsWith('At') || ['page_num', 'pageNum', 'start_offset', 'startOffset', 'end_offset', 'endOffset', 'schema_version', 'schemaVersion', 'pipeline_version', 'pipelineVersion', 'input_tokens', 'inputTokens', 'output_tokens', 'outputTokens', 'build_latency_ms', 'buildLatencyMs'].includes(key)) integer(value, `${detail}.${key}`)
        else if (key === 'sources') { if (!Array.isArray(value)) invalid(`${detail}.sources`); references(normalizeLegacyDocumentReferences(value), documentIds) }
        else if (key === 'truncated') { if (value !== 0 && value !== 1 && typeof value !== 'boolean') invalid(`${detail}.truncated`) }
        else if (typeof value !== 'string') invalid(`${detail}.${key}`)
      }
      if (detail === 'highlights') text(row.text, '批注内容')
      if (detail === 'documentAbstracts') {
        const content = text(row.content, '摘要内容')
        if (!content.trim() || content.length > 2_000_000) invalid('摘要内容')
      }
      return result
    })
  }
  const highlights = relationRows(data.highlights, 'highlights')
  const documentIndexes = relationRows(legacy ? data.paperIndexes : data.documentIndexes, 'documentIndexes', ['index_json', 'pages_json'])
  const documentTrees = relationRows(legacy ? data.paperTrees : data.documentTrees, 'documentTrees', ['tree_json', 'blocks_json'])
  const documentAbstracts = relationRows(legacy ? data.paperAbstracts : data.documentAbstracts, 'documentAbstracts')
  for (const row of documentAbstracts) {
    const sources = normalizeLegacyDocumentReferences(row.sources_json === undefined ? row.sources ?? [] : json(row.sources_json, '摘要来源'))
    if (!Array.isArray(sources)) invalid('摘要来源')
    references(sources, documentIds)
    row.sources_json = JSON.stringify(sources)
    delete row.sources
  }
  const settingsIds = new Set<string>()
  const settings = entries(data.settings, 'settings').map(row => {
    const key = string(row.key, '设置名称')
    uniqueId(key, settingsIds, '设置名称')
    validateSetting(key, row.value)
    return normalizeSettingForImport({ key, value: String(row.value) })
  }).filter((row): row is { key: string; value: string } => row !== null)
  const webQa = data.webQa === undefined ? { pages: [], snapshots: [], sessions: [], messages: [] } : normalizeWebQaBackup(data.webQa)
  for (const snapshot of webQa.snapshots) {
    if (snapshot.archiveMhtml !== undefined) chargeBudget(Buffer.byteLength(snapshot.archiveMhtml, 'base64'))
    if (snapshot.visualPdf !== undefined) chargeBudget(Buffer.byteLength(snapshot.visualPdf, 'base64'))
  }
  const summary = data.documentSummary === undefined ? { records: [], assets: [] } : object(data.documentSummary, 'documentSummary')
  const legacySummary = {
    records: entries(summary.records, '摘要记录').map(row => ({ ...row, kind: row.kind === 'document' ? 'paper' : row.kind })),
    assets: entries(summary.assets, '摘要素材').map(row => ({ ...row, kind: row.kind === 'document' ? 'paper' : row.kind })),
  }
  validateDocumentSummaryBackup(legacySummary, documentIds, new Set(webQa.snapshots.map(row => row.id)))
  for (const asset of legacySummary.assets) chargeDataUri(asset.data)
  const documentSummary = {
    records: legacySummary.records.map(row => ({ ...row, kind: row.kind === 'paper' ? 'document' : row.kind })),
    assets: legacySummary.assets.map(row => ({ ...row, kind: row.kind === 'paper' ? 'document' : row.kind })),
  }
  for (const record of documentSummary.records) if (record.kind === 'document') {
    const payload = normalizeLegacyDocumentReferences(json(record.payload, '摘要内容'))
    references(payload, documentIds)
    record.payload = JSON.stringify(payload)
  }
  const doclingInput = data.docling == null ? {} : object(data.docling, 'docling')
  const assetIds = new Map<string, string>()
  const docling = { parses: [] as BackupRow[], assets: [] as BackupRow[] }
  for (const row of entries(doclingInput.assets, 'Docling 素材')) {
    const documentId = relationId(row, 'Docling 文档 ID')
    if (!documentIds.has(documentId) || typeof row.data !== 'string' || row.id !== imageIdentity(documentId, row.data)
      || assetIds.has(String(row.id))) invalid('Docling 素材身份无效')
    bytes(row.data.slice(row.data.indexOf(',') + 1), 'Docling 素材内容', MAX_IMAGE_BYTES)
    chargeDataUri(row.data)
    assetIds.set(String(row.id), documentId)
    docling.assets.push({ id: row.id, document_id: documentId, data: row.data })
  }
  const parseIds = new Set<string>()
  for (const row of entries(doclingInput.parses, 'Docling 解析')) {
    const documentId = relationId(row, 'Docling 文档 ID')
    if (!documentIds.has(documentId)) invalid('Docling 文档不存在')
    uniqueId(documentId, parseIds, 'Docling 解析')
    const document = normalizeLegacyDocumentReferences(json(row.document_json, 'Docling 解析内容'))
    if (!ASSET_ID_PATTERN.test(String(row.source_hash)) || !ASSET_ID_PATTERN.test(String(row.config_hash)) || !isParsedDocument(document)) invalid('Docling 解析内容')
    for (const item of document.items) for (const image of item.images) if (image.data || !image.assetId || assetIds.get(image.assetId) !== documentId) invalid('Docling 缺少原文素材')
    references(document, documentIds)
    docling.parses.push({ document_id: documentId, source_hash: row.source_hash, config_hash: row.config_hash,
      document_json: JSON.stringify(document), created_at: integer(row.created_at, 'Docling 时间', now) })
  }
  return { version: 2, exportedAt: integer(data.exportedAt, '导出时间', now), knowledgeBases, documents, resources,
    conversations, highlights, documentIndexes, documentTrees, documentAbstracts, docling, documentSummary, webQa, settings } as DocumentBackupV2
}

const WEB_SUMMARY_ASSET_BYTES = 12 * 1024 * 1024
export const MAX_WEB_SUMMARY_BACKUP_ASSET_BYTES = WEB_SUMMARY_TOTAL_ASSET_LIMIT
const webStatuses = new Set(['completed', 'streaming', 'failed', 'cancelled', 'interrupted'])
const summaryStatuses = new Set(['generating', 'completed', 'failed', 'cancelled', 'interrupted'])

function exactHttpsUrl(value: unknown, detail: string) {
  const raw = string(value, detail)
  let normalized: string
  try { normalized = normalizeWebEntryUrl(raw) } catch { invalid(detail) }
  if (normalized! !== raw) invalid(detail)
  return normalized!
}

function webId(value: unknown, detail: string) {
  const result = string(value, detail)
  if (!/^[\w-]{1,128}$/.test(result)) invalid(detail)
  return result
}

export function normalizeLiveWebBackup(value: unknown): LiveWebBackup {
  const input = object(value, 'liveWeb')
  for (const field of ['pages', 'sessions', 'messages', 'summaries', 'summaryAssets']) {
    if (!Array.isArray(input[field])) invalid(`liveWeb.${field}`)
  }
  const pageIds = new Set<string>()
  const pageUrls = new Set<string>()
  const pages: LiveWebBackup['pages'] = entries(input.pages, 'liveWeb.pages').map((row, index) => {
    const detail = `liveWeb.pages[${index}]`
    const pageId = webId(row.id, `${detail}.id`)
    uniqueId(pageId, pageIds, `${detail}.id`)
    const entryUrl = exactHttpsUrl(row.entryUrl, `${detail}.entryUrl`)
    uniqueId(entryUrl, pageUrls, `${detail}.entryUrl`)
    const createdAt = integer(row.createdAt, `${detail}.createdAt`)
    const lastOpenedAt = integer(row.lastOpenedAt, `${detail}.lastOpenedAt`)
    if (lastOpenedAt < createdAt) invalid(`${detail}.lastOpenedAt`)
    return {
      id: pageId,
      entryUrl,
      lastFinalUrl: exactHttpsUrl(row.lastFinalUrl, `${detail}.lastFinalUrl`),
      title: string(row.title, `${detail}.title`),
      createdAt,
      lastOpenedAt,
    }
  })
  const sessionIds = new Set<string>()
  const sessions: LiveWebBackup['sessions'] = entries(input.sessions, 'liveWeb.sessions').map((row, index) => {
    const detail = `liveWeb.sessions[${index}]`
    const sessionId = webId(row.id, `${detail}.id`)
    uniqueId(sessionId, sessionIds, `${detail}.id`)
    const pageId = webId(row.pageId, `${detail}.pageId`)
    if (!pageIds.has(pageId)) invalid(`${detail}.pageId`)
    const createdAt = integer(row.createdAt, `${detail}.createdAt`)
    const updatedAt = integer(row.updatedAt, `${detail}.updatedAt`)
    if (updatedAt < createdAt) invalid(`${detail}.updatedAt`)
    return { id: sessionId, pageId, createdAt, updatedAt }
  })
  const messageIds = new Set<string>()
  const messages: LiveWebBackup['messages'] = entries(input.messages, 'liveWeb.messages').map((row, index) => {
    const detail = `liveWeb.messages[${index}]`
    const messageId = webId(row.id, `${detail}.id`)
    uniqueId(messageId, messageIds, `${detail}.id`)
    const sessionId = webId(row.sessionId, `${detail}.sessionId`)
    if (!sessionIds.has(sessionId)) invalid(`${detail}.sessionId`)
    if (row.role !== 'user' && row.role !== 'assistant') invalid(`${detail}.role`)
    if (!webStatuses.has(String(row.status))) invalid(`${detail}.status`)
    const sourceFields = [row.sourceUrl, row.sourceTitle, row.sourceHash, row.sourceReadAt]
    if (row.role === 'user' && sourceFields.some(field => field === undefined || field === null)) invalid(`${detail}.source`)
    if (row.role === 'assistant' && sourceFields.some(field => field !== undefined && field !== null)) invalid(`${detail}.source`)
    return {
      id: messageId,
      sessionId,
      role: row.role,
      content: text(row.content, `${detail}.content`),
      status: row.status as LiveWebBackup['messages'][number]['status'],
      error: text(row.error, `${detail}.error`),
      modelId: text(row.modelId, `${detail}.modelId`),
      createdAt: integer(row.createdAt, `${detail}.createdAt`),
      sourceUrl: row.role === 'user' ? exactHttpsUrl(row.sourceUrl, `${detail}.sourceUrl`) : null,
      sourceTitle: row.role === 'user' ? string(row.sourceTitle, `${detail}.sourceTitle`) : null,
      sourceHash: row.role === 'user' ? hash(row.sourceHash, `${detail}.sourceHash`) : null,
      sourceReadAt: row.role === 'user' ? integer(row.sourceReadAt, `${detail}.sourceReadAt`) : null,
    }
  })
  const tails = new Map<string, LiveWebBackup['messages'][number]>()
  for (const message of messages) {
    const previous = tails.get(message.sessionId)
    if (message.role !== (previous?.role === 'user' ? 'assistant' : 'user')
      || previous && previous.createdAt > message.createdAt
      || message.role === 'user' && message.status !== 'completed') invalid('网页问答配对或顺序')
    tails.set(message.sessionId, message)
  }
  if ([...tails.values()].some(message => message.role === 'user')) invalid('网页问答缺少回答')
  const summaryIds = new Set<string>()
  const summaries: LiveWebBackup['summaries'] = entries(input.summaries, 'liveWeb.summaries').map((row, index) => {
    const detail = `liveWeb.summaries[${index}]`
    const summaryId = webId(row.id, `${detail}.id`)
    uniqueId(summaryId, summaryIds, `${detail}.id`)
    const pageId = webId(row.pageId, `${detail}.pageId`)
    if (!pageIds.has(pageId)) invalid(`${detail}.pageId`)
    if (!summaryStatuses.has(String(row.status))) invalid(`${detail}.status`)
    if (typeof row.truncated !== 'boolean') invalid(`${detail}.truncated`)
    const createdAt = integer(row.createdAt, `${detail}.createdAt`)
    const updatedAt = integer(row.updatedAt, `${detail}.updatedAt`)
    if (updatedAt < createdAt) invalid(`${detail}.updatedAt`)
    return {
      id: summaryId,
      pageId,
      content: text(row.content, `${detail}.content`),
      status: row.status as LiveWebBackup['summaries'][number]['status'],
      error: text(row.error, `${detail}.error`),
      modelId: string(row.modelId, `${detail}.modelId`),
      truncated: row.truncated,
      sourceUrl: exactHttpsUrl(row.sourceUrl, `${detail}.sourceUrl`),
      sourceTitle: string(row.sourceTitle, `${detail}.sourceTitle`),
      sourceHash: hash(row.sourceHash, `${detail}.sourceHash`),
      sourceReadAt: integer(row.sourceReadAt, `${detail}.sourceReadAt`),
      createdAt,
      updatedAt,
    }
  })
  const owners = new Map(summaries.map(summary => [summary.id, summary]))
  const assets = new Map<string, LiveWebBackup['summaryAssets'][number]>()
  const assetBytes = new Map<string, number>()
  for (const [index, row] of entries(input.summaryAssets, 'liveWeb.summaryAssets').entries()) {
    const detail = `liveWeb.summaryAssets[${index}]`
    const assetId = hash(row.id, `${detail}.id`)
    if (assets.has(assetId)) invalid(`${detail}.id 重复`)
    const summaryId = webId(row.summaryId, `${detail}.summaryId`)
    const owner = owners.get(summaryId)
    if (!owner || owner.status !== 'completed') invalid(`${detail}.summaryId`)
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(String(row.mime))) invalid(`${detail}.mime`)
    const decoded = bytes(row.data, `${detail}.data`, WEB_SUMMARY_ASSET_BYTES)
    const ownerBytes = validateWebSummaryImage(String(row.mime), decoded, assetBytes.get(summaryId) ?? 0)
    const expected = createHash('sha256').update(summaryId).update('\0').update(String(row.mime))
      .update('\0').update(decoded).digest('hex')
    if (expected !== assetId) invalid(`${detail}.id`)
    assetBytes.set(summaryId, ownerBytes)
    assets.set(assetId, {
      id: assetId,
      summaryId,
      mime: row.mime as LiveWebBackup['summaryAssets'][number]['mime'],
      data: decoded.toString('base64'),
    })
  }
  const used = new Set<string>()
  for (const summary of summaries) {
    for (const assetId of webSummaryAssetReferences(summary.content)) {
      if (assets.get(assetId)?.summaryId !== summary.id) invalid('网页摘要引用了未知素材')
      used.add(assetId)
    }
  }
  if (used.size !== assets.size) invalid('网页摘要包含未引用素材')
  return { pages, sessions, messages, summaries, summaryAssets: [...assets.values()] }
}

function migrateLegacyLiveWeb(backup: DocumentBackupV2): LiveWebBackup {
  const snapshots = new Map(backup.webQa.snapshots.map(snapshot => [snapshot.id, snapshot]))
  const latest = new Map<string, (typeof backup.webQa.snapshots)[number]>()
  for (const snapshot of backup.webQa.snapshots) {
    const previous = latest.get(snapshot.pageId)
    if (!previous || snapshot.lastSeenAt > previous.lastSeenAt
      || snapshot.lastSeenAt === previous.lastSeenAt && snapshot.capturedAt > previous.capturedAt) {
      latest.set(snapshot.pageId, snapshot)
    }
  }
  const pages: LiveWebBackup['pages'] = backup.webQa.pages.map(page => {
    const current = latest.get(page.id)
    return {
      id: page.id,
      entryUrl: normalizeWebEntryUrl(page.canonicalUrl),
      lastFinalUrl: normalizeWebEntryUrl(current?.finalUrl ?? page.canonicalUrl),
      title: current?.title || page.title || '未命名网页',
      createdAt: page.createdAt,
      lastOpenedAt: page.lastOpenedAt,
    }
  })
  const sessions: LiveWebBackup['sessions'] = backup.webQa.sessions.map(session => {
    const snapshot = snapshots.get(session.snapshotId)
    if (!snapshot) invalid('旧网页会话来源不存在')
    return { id: session.id, pageId: snapshot!.pageId, createdAt: session.createdAt, updatedAt: session.updatedAt }
  })
  const snapshotBySession = new Map(backup.webQa.sessions.map(session => [session.id, snapshots.get(session.snapshotId)!]))
  const messages: LiveWebBackup['messages'] = backup.webQa.messages.map(message => {
    const snapshot = snapshotBySession.get(message.sessionId)
    if (!snapshot) invalid('旧网页消息来源不存在')
    return {
      ...message,
      sourceUrl: message.role === 'user' ? normalizeWebEntryUrl(snapshot!.finalUrl) : null,
      sourceTitle: message.role === 'user' ? (snapshot!.title.trim() || snapshot!.finalUrl) : null,
      sourceHash: message.role === 'user' ? snapshot!.contentHash.toLowerCase() : null,
      sourceReadAt: message.role === 'user' ? snapshot!.capturedAt : null,
    }
  })
  messages.sort((a, b) => a.createdAt - b.createdAt)
  const tails = new Map(messages.map(message => [message.sessionId, message]))
  for (const [sessionId, tail] of tails) {
    if (tail.role !== 'user') continue
    messages.push({
      id: createHash('sha256').update('legacy-interrupted').update('\0').update(sessionId).digest('hex'),
      sessionId, role: 'assistant', content: '', status: 'interrupted', error: '迁移前回答未完成，请重试。',
      modelId: '', createdAt: tail.createdAt, sourceUrl: null, sourceTitle: null, sourceHash: null, sourceReadAt: null,
    })
  }
  const legacyAssets = new Map(backup.documentSummary.assets
    .filter(asset => asset.kind === 'web')
    .map(asset => [asset.id, asset]))
  const summaries: LiveWebBackup['summaries'] = []
  const summaryAssets: LiveWebBackup['summaryAssets'] = []
  for (const record of backup.documentSummary.records) {
    if (record.kind !== 'web' || record.slot !== 'report') continue
    const snapshot = snapshots.get(record.sourceId)
    if (!snapshot) invalid('旧网页摘要来源不存在')
    let payload: Record<string, unknown>
    try { payload = object(JSON.parse(record.payload), '旧网页摘要内容') } catch { continue }
    if (typeof payload.content !== 'string' || !payload.content.trim()) continue
    const summaryId = createHash('sha256').update('legacy-web-summary').update('\0')
      .update(record.sourceId).digest('hex')
    let content = payload.content
    for (const oldId of webSummaryAssetReferences(content)) {
      const legacy = legacyAssets.get(oldId)
      if (!legacy || legacy.sourceId !== record.sourceId) invalid('旧网页摘要缺少素材')
      const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(legacy.data)
      if (!match) invalid('旧网页摘要素材格式')
      const decoded = Buffer.from(match[2], 'base64')
      const nextId = createHash('sha256').update(summaryId).update('\0').update(match[1])
        .update('\0').update(decoded).digest('hex')
      content = content.replaceAll(`asset:${oldId}`, `asset:${nextId}`)
      summaryAssets.push({ id: nextId, summaryId, mime: match[1] as 'image/png' | 'image/jpeg' | 'image/webp', data: decoded.toString('base64') })
    }
    const createdAt = Number.isSafeInteger(payload.createdAt) && Number(payload.createdAt) >= 0
      ? Number(payload.createdAt) : record.updatedAt
    summaries.push({
      id: summaryId,
      pageId: snapshot.pageId,
      content,
      status: 'completed',
      error: '',
      modelId: typeof payload.model === 'string' && payload.model.trim() ? payload.model : 'legacy-summary',
      truncated: !!payload.truncated,
      sourceUrl: normalizeWebEntryUrl(snapshot.finalUrl),
      sourceTitle: snapshot.title.trim() || snapshot.finalUrl,
      sourceHash: snapshot.contentHash.toLowerCase(),
      sourceReadAt: snapshot.capturedAt,
      createdAt,
      updatedAt: Math.max(createdAt, record.updatedAt),
    })
  }
  return normalizeLiveWebBackup({ pages, sessions, messages, summaries, summaryAssets })
}

export function normalizeBackupToVersion3(input: unknown, budgetBytes = MAX_BACKUP_BYTES): DocumentBackupV3 {
  const envelope = object(input, '顶层对象')
  if (envelope.version !== 1 && envelope.version !== 2 && envelope.version !== 3) {
    throw new Error('不支持的备份文件格式（version 必须为 1、2 或 3）')
  }
  if (envelope.version === 3) {
    const { liveWeb: liveInput, version: _version, ...documentFields } = envelope
    const normalized = normalizeBackupToDocuments({
      ...documentFields, liveWeb: liveInput,
      version: 2,
      webQa: { pages: [], snapshots: [], sessions: [], messages: [] },
    }, budgetBytes)
    const { version: _oldVersion, webQa: _webQa, ...base } = normalized
    return { ...base, version: 3, liveWeb: normalizeLiveWebBackup(liveInput) }
  }
  const normalized = normalizeBackupToDocuments(input)
  const liveWeb = migrateLegacyLiveWeb(normalized)
  const documentSummary = {
    records: normalized.documentSummary.records.filter(record => record.kind === 'document'),
    assets: normalized.documentSummary.assets.filter(asset => asset.kind === 'document'),
  }
  const { version: _oldVersion, webQa: _webQa, documentSummary: _oldSummary, ...base } = normalized
  return { ...base, version: 3, documentSummary, liveWeb }
}

export function validateBackupInput(value: unknown): void {
  normalizeBackupToVersion3(value)
}
