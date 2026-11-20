// @vitest-environment node
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LIVE_WEB_SCHEMA } from '../../electron/db/schema'
import { createWebQaRepository } from '../../electron/db/webQa'
import type { LiveWebQaSessionSummary, WebQaMessage, WebQaTurnInput } from '../types/webQa'

let db: Database.Database

const turn = (overrides: Partial<WebQaTurnInput> = {}): WebQaTurnInput => ({
  sessionId: 'session-1',
  pageId: 'page-1',
  questionId: 'question-1',
  assistantId: 'assistant-1',
  question: 'What changed?',
  modelId: 'model-1',
  createdAt: 20,
  source: {
    sourceUrl: 'https://cdn.example.org/article#intro',
    sourceTitle: 'Article',
    sourceHash: 'a'.repeat(64),
    sourceReadAt: 19,
  },
  ...overrides,
})

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`CREATE TABLE papermind_schema_versions (
    domain TEXT PRIMARY KEY,
    version INTEGER NOT NULL
  );${LIVE_WEB_SCHEMA}`)
})

afterEach(() => db.close())

describe('page-owned webpage QA repository', () => {
  it('keeps fragment-bearing entry URLs as distinct page identities', () => {
    const repo = createWebQaRepository(db)
    const intro = repo.upsertPage({
      entryUrl: 'https://EXAMPLE.org:443/article#intro',
      lastFinalUrl: 'https://cdn.example.org/article#intro',
      title: 'Article intro',
      openedAt: 10,
    })
    const methods = repo.upsertPage({
      entryUrl: 'https://example.org/article#methods',
      lastFinalUrl: 'https://cdn.example.org/article#methods',
      title: 'Article methods',
      openedAt: 11,
    })
    const reopened = repo.upsertPage({
      entryUrl: 'https://example.org/article#intro',
      lastFinalUrl: 'https://cdn.example.org/article?v=2#intro',
      title: 'Article intro v2',
      openedAt: 12,
    })

    expect(intro.id).not.toBe(methods.id)
    expect(reopened).toMatchObject({
      id: intro.id,
      entryUrl: 'https://example.org/article#intro',
      lastFinalUrl: 'https://cdn.example.org/article?v=2#intro',
      title: 'Article intro v2',
      lastOpenedAt: 12,
    })
  })

  it('stores every turn source and orders two sessions under their page', () => {
    const repo = createWebQaRepository(db)
    const page = repo.upsertPage({
      entryUrl: 'https://example.org/article#intro',
      lastFinalUrl: 'https://cdn.example.org/article#intro',
      title: 'Article',
      openedAt: 10,
    })
    repo.createSession(turn({ pageId: page.id }))
    repo.appendTurn(turn({
      pageId: page.id,
      questionId: 'question-2',
      assistantId: 'assistant-2',
      question: 'And now?',
      createdAt: 30,
      source: {
        sourceUrl: 'https://cdn.example.org/article?v=2#intro',
        sourceTitle: 'Article v2',
        sourceHash: 'b'.repeat(64),
        sourceReadAt: 29,
      },
    }))
    repo.createSession(turn({
      sessionId: 'session-2',
      pageId: page.id,
      questionId: 'question-3',
      assistantId: 'assistant-3',
      question: 'Second thread',
      createdAt: 40,
    }))

    const saved = repo.getSession('session-1')
    expect(saved?.messages.map((message: WebQaMessage) => [message.id, message.role])).toEqual([
      ['question-1', 'user'],
      ['assistant-1', 'assistant'],
      ['question-2', 'user'],
      ['assistant-2', 'assistant'],
    ])
    expect(saved?.messages.filter((message: WebQaMessage) => message.role === 'user')
      .map((message: WebQaMessage) => message.sourceHash))
      .toEqual(['a'.repeat(64), 'b'.repeat(64)])
    expect(saved?.messages.filter((message: WebQaMessage) => message.role === 'assistant').every((message: WebQaMessage) =>
      message.sourceUrl === null && message.sourceTitle === null
      && message.sourceHash === null && message.sourceReadAt === null)).toBe(true)
    expect(repo.listSessions(page.id).map((session: LiveWebQaSessionSummary) => session.id))
      .toEqual(['session-2', 'session-1'])
    expect(repo.getPage(page.id)).toMatchObject({ sessionCount: 2, summaryCount: 0 })
  })

  it('rejects cross-page appends and rolls a turn back on assistant conflicts', () => {
    const repo = createWebQaRepository(db)
    const page = repo.upsertPage({
      entryUrl: 'https://example.org/one', lastFinalUrl: 'https://example.org/one',
      title: 'One', openedAt: 1,
    })
    const other = repo.upsertPage({
      entryUrl: 'https://example.org/two', lastFinalUrl: 'https://example.org/two',
      title: 'Two', openedAt: 2,
    })
    repo.createSession(turn({ pageId: page.id }))

    expect(() => repo.appendTurn(turn({
      pageId: other.id,
      questionId: 'wrong-page-question',
      assistantId: 'wrong-page-answer',
    }))).toThrow('网页')
    expect(() => repo.appendTurn(turn({
      pageId: page.id,
      questionId: 'rolled-back-question',
      assistantId: 'assistant-1',
      createdAt: 50,
    }))).toThrow()
    expect(repo.getSession('session-1')?.messages.map((message: WebQaMessage) => message.id))
      .toEqual(['question-1', 'assistant-1'])
  })

  it('enforces role/source invariants and only updates assistant messages', () => {
    const repo = createWebQaRepository(db)
    const page = repo.upsertPage({
      entryUrl: 'https://example.org/article', lastFinalUrl: 'https://example.org/article',
      title: 'Article', openedAt: 1,
    })
    repo.createSession(turn({ pageId: page.id }))

    expect(() => db.prepare(`INSERT INTO web_qa_messages
      (id,session_id,role,content,status,error,model_id,source_url,source_title,source_hash,source_read_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'invalid-user', 'session-1', 'user', 'Missing source', 'completed', '', '',
      null, null, null, null, 60,
    )).toThrow()
    expect(() => repo.updateMessage('question-1', { content: 'Mutated' })).toThrow('用户')
    repo.updateMessage('assistant-1', {
      content: 'Answer', status: 'completed', error: '', modelId: 'model-2',
    })
    expect(repo.getSession('session-1')?.messages[1]).toMatchObject({
      content: 'Answer', status: 'completed', modelId: 'model-2',
    })
  })

  it('deletes one session without siblings or summaries and cascades page deletion', () => {
    const repo = createWebQaRepository(db)
    const page = repo.upsertPage({
      entryUrl: 'https://example.org/article', lastFinalUrl: 'https://example.org/article',
      title: 'Article', openedAt: 1,
    })
    repo.createSession(turn({ pageId: page.id }))
    repo.createSession(turn({
      sessionId: 'session-2', pageId: page.id, questionId: 'question-2', assistantId: 'assistant-2',
    }))
    db.prepare(`INSERT INTO web_summaries
      (id,page_id,content,status,error,model_id,truncated,source_url,source_title,source_hash,source_read_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'summary-1', page.id, 'Summary', 'completed', '', 'model', 0,
      'https://example.org/article', 'Article', 'a'.repeat(64), 1, 2, 2,
    )

    repo.removeSession('session-1')
    expect(repo.listSessions(page.id).map((session: LiveWebQaSessionSummary) => session.id)).toEqual(['session-2'])
    expect(repo.getPage(page.id)).toMatchObject({ sessionCount: 1, summaryCount: 1 })
    expect(db.prepare('SELECT COUNT(*) count FROM web_summaries').get()).toEqual({ count: 1 })

    repo.removePage(page.id)
    expect(repo.getPage(page.id)).toBeNull()
    expect(db.prepare('SELECT COUNT(*) count FROM web_qa_messages').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) count FROM web_summaries').get()).toEqual({ count: 0 })
  })
})
