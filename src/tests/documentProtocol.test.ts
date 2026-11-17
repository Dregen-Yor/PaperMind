// @vitest-environment node
import Database from 'better-sqlite3'
import fs from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentRepository } from '../../electron/db/document'
import { createDocumentFiles, sourceHash } from '../../electron/documentFiles'
import { serveDocumentRequest } from '../../electron/documentProtocol'
let db: Database.Database
let dir: string
let root: string
let repo: ReturnType<typeof createDocumentRepository>
const source = Buffer.from('%PDF-1.7\nHello world')
const request = (path = 'doc-a/source', headers?: HeadersInit, method = 'GET') => {
  const value = new Request('papermind-document://doc-a/source', { headers, method })
  Object.defineProperty(value, 'url', { value: `papermind-document://${path}` })
  return value
}
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'document-protocol-'))
  root = join(dir, 'documents')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 1)
  repo = createDocumentRepository(db)
  const files = createDocumentFiles(db, root)
  for (const id of ['doc-a', 'doc-b']) files.run([{ id, type: 'pdf', data: source,
    resources: [{ id: 'image', mime: 'image/png', data: Buffer.from('PNG') }] }], () => {
    repo.create({ id, knowledgeBaseId: 'kb', type: 'pdf', title: 'Paper', creators: [], description: '', year: 0,
      tags: [], status: 'unread', sourceName: 'paper.pdf', sourceHash: sourceHash(source), sourceSize: source.length,
      addedAt: 1, updatedAt: 1 })
  })
  db.prepare('INSERT INTO document_resources VALUES (?,?,?,?,?,?)').run('image', 'doc-b', 'image.png', 'image/png', sourceHash(Buffer.from('PNG')), 3)
})
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
it('never serves an unregistered or differently-owned resource', async () => {
  expect((await serveDocumentRequest(request('doc-a/resources/image'), repo, root)).status).toBe(404)
  const response = await serveDocumentRequest(request('doc-b/resources/image'), repo, root)
  expect(await response.text()).toBe('PNG')
  expect(response.headers.get('Content-Type')).toBe('image/png')
})
it.each([
  ['bytes=2-5', 206, source.subarray(2, 6).toString(), `bytes 2-5/${source.length}`],
  ['bytes=5-', 206, source.subarray(5).toString(), `bytes 5-${source.length - 1}/${source.length}`],
  ['bytes=-5', 206, source.subarray(-5).toString(), `bytes ${source.length - 5}-${source.length - 1}/${source.length}`],
  ['bytes=0-9999', 206, source.toString(), `bytes 0-${source.length - 1}/${source.length}`],
])('serves a validated range %s', async (range, status, content, contentRange) => {
  const response = await serveDocumentRequest(request('doc-a/source', { Range: range }), repo, root)
  expect(response.status).toBe(status)
  expect(response.headers.get('Content-Range')).toBe(contentRange)
  expect(response.headers.get('Content-Type')).toBe('application/pdf')
  expect(await response.text()).toBe(content)
  response.headers.forEach(value => expect(value).not.toContain(dir))
})
it.each(['bytes=99-', 'bytes=5-2', 'bytes=-0', 'bytes=0-1,4-5', 'bytes=x-y', 'bytes=999999999999999999999-'])('rejects invalid range %s', async range => {
  const response = await serveDocumentRequest(request('doc-a/source', { Range: range }), repo, root)
  expect(response.status).toBe(416)
  expect(response.headers.get('Content-Range')).toBe(`bytes */${source.length}`)
})
it('serves HEAD without a body, rejects writes and supports CORS range preflight', async () => {
  const head = await serveDocumentRequest(request('doc-a/source', undefined, 'HEAD'), repo, root)
  expect(head.status).toBe(200)
  expect(head.headers.get('Content-Length')).toBe(String(source.length))
  expect(await head.text()).toBe('')
  expect((await serveDocumentRequest(request('doc-a/source', undefined, 'POST'), repo, root)).status).toBe(405)
  expect((await serveDocumentRequest(request('doc-a/source', undefined, 'OPTIONS'), repo, root)).status).toBe(204)
})
it.each(['doc-a/source?path=/secret', 'user:password@doc-a/source', 'doc-a:90/source', 'doc-a/resources/%2e%2e%2fsource', 'doc-a/source/extra', 'doc-a/source#secret'])('rejects noncanonical URLs %s', async path => {
  expect((await serveDocumentRequest(request(path), repo, root)).status).toBe(404)
})
it('rejects file and ancestor symlinks and returns safe errors from hostile repositories', async () => {
  const path = join(root, 'doc-a', 'source.pdf')
  fs.unlinkSync(path)
  fs.symlinkSync(join(root, 'doc-b', 'source.pdf'), path)
  expect((await serveDocumentRequest(request(), repo, root)).status).toBe(404)
  fs.rmSync(join(root, 'doc-a'), { recursive: true })
  fs.symlinkSync(join(root, 'doc-b'), join(root, 'doc-a'))
  expect((await serveDocumentRequest(request(), repo, root)).status).toBe(404)
  const hostile = { ...repo, get: () => { throw new Error('/secret/token PDF fragment') } }
  const response = await serveDocumentRequest(request(), hostile, root)
  expect(response.status).toBe(404)
  expect(await response.text()).not.toMatch(/secret|token|fragment|Error/)
})
it('does not leak native close errors into a protocol response', async () => {
  const close = fs.closeSync
  const spy = vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
    close(fd)
    throw new Error('/private/secret-token native stack')
  })
  try {
    const response = await serveDocumentRequest(request('doc-a/source', undefined, 'HEAD'), repo, root)
    expect(await response.text()).not.toMatch(/private|secret|stack/)
  } finally { spy.mockRestore() }
})
it('rejects unsafe resource MIME and returns fixed MIME for every source type', async () => {
  db.prepare("UPDATE document_resources SET mime='text/html' WHERE id='image'").run()
  expect((await serveDocumentRequest(request('doc-b/resources/image'), repo, root)).status).toBe(404)
  for (const [type, extension, mime] of [
    ['markdown', 'md', 'text/markdown; charset=utf-8'],
    ['docx', 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ]) {
    db.prepare('UPDATE documents SET type=? WHERE id=?').run(type, 'doc-a')
    fs.writeFileSync(join(root, 'doc-a', `source.${extension}`), 'content')
    const response = await serveDocumentRequest(request(), repo, root)
    expect(response.headers.get('Content-Type')).toBe(mime)
    await response.body?.cancel()
  }
})
