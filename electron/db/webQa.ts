import Database from 'better-sqlite3'
import { randomUUID } from 'crypto'
import { normalizeWebEntryUrl } from '../../src/utils/webPageUrl'
import type {
  LiveWebPageSummary, LiveWebQaSavedSession, LiveWebQaSessionSummary,
  WebQaMessage, WebQaMessagePatch, WebQaTurnInput,
} from '../../src/types/webQa'
import type { LiveWebBackup } from '../../src/types/backup'

type MessageRow = {
  id: string
  session_id: string
  role: 'user' | 'assistant'
  content: string
  status: WebQaMessage['status']
  error: string
  model_id: string
  created_at: number
}
type LivePageRow = {
  id: string
  entry_url: string
  last_final_url: string
  title: string
  created_at: number
  last_opened_at: number
  session_count: number
  summary_count: number
}
type LiveSessionRow = {
  id: string
  page_id: string
  created_at: number
  updated_at: number
  first_question: string
}
type LiveMessageRow = MessageRow & {
  source_url: string | null
  source_title: string | null
  source_hash: string | null
  source_read_at: number | null
}

const statuses = new Set(['completed', 'streaming', 'failed', 'cancelled', 'interrupted'])
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
const validTime = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{64}$/i.test(value)

const mapLivePage = (row: LivePageRow): LiveWebPageSummary => ({
  id: row.id,
  entryUrl: row.entry_url,
  lastFinalUrl: row.last_final_url,
  title: row.title,
  createdAt: row.created_at,
  lastOpenedAt: row.last_opened_at,
  sessionCount: row.session_count,
  summaryCount: row.summary_count,
})

const mapLiveSession = (row: LiveSessionRow): LiveWebQaSessionSummary => ({
  id: row.id,
  pageId: row.page_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  firstQuestion: row.first_question,
})

const mapLiveMessage = (row: LiveMessageRow): WebQaMessage => ({
  id: row.id,
  sessionId: row.session_id,
  role: row.role,
  content: row.content,
  status: row.status,
  error: row.error,
  modelId: row.model_id,
  createdAt: row.created_at,
  sourceUrl: row.source_url,
  sourceTitle: row.source_title,
  sourceHash: row.source_hash,
  sourceReadAt: row.source_read_at,
})

function validatePageInput(input: {
  entryUrl: string
  lastFinalUrl: string
  title: string
  openedAt: number
}) {
  const entryUrl = normalizeWebEntryUrl(input.entryUrl)
  const lastFinalUrl = normalizeWebEntryUrl(input.lastFinalUrl)
  if (typeof input.title !== 'string' || !input.title.trim() || !validTime(input.openedAt)) {
    throw new Error('网页记录无效')
  }
  return { entryUrl, lastFinalUrl, title: input.title.trim(), openedAt: input.openedAt }
}

function validateTurn(input: WebQaTurnInput) {
  if (!validId(input.sessionId) || !validId(input.pageId) || !validId(input.questionId)
    || !validId(input.assistantId) || input.questionId === input.assistantId
    || typeof input.question !== 'string' || !input.question.trim()
    || typeof input.modelId !== 'string' || !input.modelId.trim()
    || !validTime(input.createdAt) || !input.source || !validTime(input.source.sourceReadAt)
    || typeof input.source.sourceTitle !== 'string' || !input.source.sourceTitle.trim()
    || !validHash(input.source.sourceHash)) {
    throw new Error('网页问答会话无效')
  }
  normalizeWebEntryUrl(input.source.sourceUrl)
}

export function createLiveWebQaRepository(db: Database.Database) {
  const pageQuery = `SELECT p.id,p.entry_url,p.last_final_url,p.created_at,p.last_opened_at,
    CASE WHEN trim(p.title) IN ('',p.entry_url,p.last_final_url) THEN COALESCE(
      (SELECT trim(r.source_title) FROM web_summaries r
       WHERE r.page_id=p.id AND r.source_url=p.last_final_url AND r.status='completed'
         AND trim(r.source_title) NOT IN ('',p.entry_url,p.last_final_url)
       ORDER BY r.source_read_at DESC,r.id DESC LIMIT 1), p.title) ELSE p.title END AS title,
    (SELECT COUNT(*) FROM web_qa_sessions s WHERE s.page_id=p.id) AS session_count,
    (SELECT COUNT(*) FROM web_summaries r WHERE r.page_id=p.id) AS summary_count
    FROM web_pages p`

  const listPages = (): LiveWebPageSummary[] =>
    (db.prepare(`${pageQuery} ORDER BY p.last_opened_at DESC,p.id DESC`).all() as LivePageRow[]).map(mapLivePage)

  const getPage = (id: string): LiveWebPageSummary | null => {
    const row = db.prepare(`${pageQuery} WHERE p.id=?`).get(id) as LivePageRow | undefined
    return row ? mapLivePage(row) : null
  }

  const upsertPage = (input: {
    entryUrl: string
    lastFinalUrl: string
    title: string
    openedAt: number
  }): LiveWebPageSummary => db.transaction(() => {
    const value = validatePageInput(input)
    const found = db.prepare('SELECT id FROM web_pages WHERE entry_url=?').get(value.entryUrl) as { id: string } | undefined
    const id = found?.id ?? randomUUID()
    if (found) {
      db.prepare('UPDATE web_pages SET last_final_url=?,title=?,last_opened_at=? WHERE id=?')
        .run(value.lastFinalUrl, value.title, value.openedAt, id)
    } else {
      db.prepare(`INSERT INTO web_pages
        (id,entry_url,last_final_url,title,created_at,last_opened_at) VALUES (?,?,?,?,?,?)`)
        .run(id, value.entryUrl, value.lastFinalUrl, value.title, value.openedAt, value.openedAt)
    }
    return getPage(id)!
  })()

  const sessionQuery = `SELECT s.*,
    COALESCE((SELECT content FROM web_qa_messages m WHERE m.session_id=s.id AND m.role='user'
      ORDER BY m.created_at,m.rowid LIMIT 1),'') AS first_question
    FROM web_qa_sessions s`

  const listSessions = (pageId: string): LiveWebQaSessionSummary[] =>
    (db.prepare(`${sessionQuery} WHERE s.page_id=? ORDER BY s.updated_at DESC,s.id DESC`).all(pageId) as LiveSessionRow[])
      .map(mapLiveSession)

  const getSession = (id: string): LiveWebQaSavedSession | null => {
    const row = db.prepare(`${sessionQuery} WHERE s.id=?`).get(id) as LiveSessionRow | undefined
    if (!row) return null
    const messages = db.prepare(`SELECT * FROM web_qa_messages
      WHERE session_id=? ORDER BY created_at,rowid`).all(id) as LiveMessageRow[]
    return { ...mapLiveSession(row), messages: messages.map(mapLiveMessage) }
  }

  const insertTurn = (input: WebQaTurnInput) => {
    validateTurn(input)
    const session = db.prepare('SELECT page_id FROM web_qa_sessions WHERE id=?')
      .get(input.sessionId) as { page_id: string } | undefined
    if (!session || session.page_id !== input.pageId) throw new Error('网页问答不属于当前网页')
    const previous = db.prepare('SELECT MAX(created_at) FROM web_qa_messages WHERE session_id=?').pluck().get(input.sessionId) as number | null
    const turnTime = Math.max(input.createdAt, previous ?? 0)
    const sourceUrl = normalizeWebEntryUrl(input.source.sourceUrl)
    db.prepare(`INSERT INTO web_qa_messages
      (id,session_id,role,content,status,error,model_id,source_url,source_title,source_hash,source_read_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.questionId, input.sessionId, 'user', input.question.trim(), 'completed', '', '',
      sourceUrl, input.source.sourceTitle.trim(), input.source.sourceHash.toLowerCase(),
      input.source.sourceReadAt, turnTime,
    )
    db.prepare(`INSERT INTO web_qa_messages
      (id,session_id,role,content,status,error,model_id,source_url,source_title,source_hash,source_read_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      input.assistantId, input.sessionId, 'assistant', '', 'streaming', '', input.modelId.trim(),
      null, null, null, null, turnTime,
    )
    db.prepare('UPDATE web_qa_sessions SET updated_at=MAX(updated_at,?) WHERE id=?').run(turnTime, input.sessionId)
  }

  const createSession = (input: WebQaTurnInput): LiveWebQaSavedSession => db.transaction(() => {
    validateTurn(input)
    const page = db.prepare('SELECT id FROM web_pages WHERE id=?').get(input.pageId)
    if (!page) throw new Error('网页不存在')
    db.prepare('INSERT INTO web_qa_sessions(id,page_id,created_at,updated_at) VALUES (?,?,?,?)')
      .run(input.sessionId, input.pageId, input.createdAt, input.createdAt)
    insertTurn(input)
    return getSession(input.sessionId)!
  })()

  const appendTurn = (input: WebQaTurnInput): LiveWebQaSavedSession => db.transaction(() => {
    insertTurn(input)
    return getSession(input.sessionId)!
  })()

  const updateMessage = (id: string, patch: WebQaMessagePatch): void => db.transaction(() => {
    const row = db.prepare('SELECT * FROM web_qa_messages WHERE id=?').get(id) as LiveMessageRow | undefined
    if (!row) throw new Error('网页问答消息不存在')
    if (row.role === 'user') throw new Error('用户问题不可修改')
    const merged = { ...mapLiveMessage(row), ...patch }
    if (typeof merged.content !== 'string' || !statuses.has(merged.status)
      || typeof merged.error !== 'string' || typeof merged.modelId !== 'string') {
      throw new Error('网页问答消息无效')
    }
    db.prepare('UPDATE web_qa_messages SET content=?,status=?,error=?,model_id=? WHERE id=?')
      .run(merged.content, merged.status, merged.error, merged.modelId, id)
    db.prepare('UPDATE web_qa_sessions SET updated_at=? WHERE id=?')
      .run(Math.max(row.created_at, Date.now()), row.session_id)
  })()

  const interruptRunning = () => db.prepare(`UPDATE web_qa_messages SET status='interrupted',
    error='上次生成未完成，请重试。' WHERE role='assistant' AND status='streaming'`).run().changes

  const removeSession = (id: string): void => { db.prepare('DELETE FROM web_qa_sessions WHERE id=?').run(id) }
  const removePage = (id: string): void => { db.prepare('DELETE FROM web_pages WHERE id=?').run(id) }

  const exportBackup = (): Pick<LiveWebBackup, 'pages' | 'sessions' | 'messages'> => ({
    pages: (db.prepare('SELECT * FROM web_pages ORDER BY created_at,id').all() as Array<{
      id: string
      entry_url: string
      last_final_url: string
      title: string
      created_at: number
      last_opened_at: number
    }>).map(row => ({
      id: row.id,
      entryUrl: row.entry_url,
      lastFinalUrl: row.last_final_url,
      title: row.title,
      createdAt: row.created_at,
      lastOpenedAt: row.last_opened_at,
    })),
    sessions: (db.prepare('SELECT * FROM web_qa_sessions ORDER BY created_at,id').all() as Array<{
      id: string
      page_id: string
      created_at: number
      updated_at: number
    }>).map(row => ({
      id: row.id,
      pageId: row.page_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    messages: (db.prepare('SELECT * FROM web_qa_messages ORDER BY created_at,rowid').all() as LiveMessageRow[])
      .map(mapLiveMessage),
  })

  const importBackup = (backup: Pick<LiveWebBackup, 'pages' | 'sessions' | 'messages'>): void => {
    db.transaction(() => {
      db.exec('DELETE FROM web_qa_messages; DELETE FROM web_qa_sessions; DELETE FROM web_pages;')
      const insertPage = db.prepare(`INSERT INTO web_pages
        (id,entry_url,last_final_url,title,created_at,last_opened_at) VALUES (?,?,?,?,?,?)`)
      for (const page of backup.pages) insertPage.run(
        page.id, page.entryUrl, page.lastFinalUrl, page.title, page.createdAt, page.lastOpenedAt,
      )
      const insertSession = db.prepare(`INSERT INTO web_qa_sessions
        (id,page_id,created_at,updated_at) VALUES (?,?,?,?)`)
      for (const session of backup.sessions) insertSession.run(
        session.id, session.pageId, session.createdAt, session.updatedAt,
      )
      const insertMessage = db.prepare(`INSERT INTO web_qa_messages
        (id,session_id,role,content,status,error,model_id,source_url,source_title,source_hash,source_read_at,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      for (const message of backup.messages) insertMessage.run(
        message.id, message.sessionId, message.role, message.content, message.status,
        message.error, message.modelId, message.sourceUrl ?? null, message.sourceTitle ?? null,
        message.sourceHash ?? null, message.sourceReadAt ?? null, message.createdAt,
      )
    })()
  }

  return { upsertPage, listPages, getPage, listSessions, getSession, createSession,
    appendTurn, updateMessage, interruptRunning, removeSession, removePage, exportBackup, importBackup }
}

export const createWebQaRepository = createLiveWebQaRepository
