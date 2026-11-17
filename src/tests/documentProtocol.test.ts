// @vitest-environment node
import Database from 'better-sqlite3'
import fs from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentRepository } from '../../electron/db/document'
import { createDocumentFiles, sourceHash } from '../../electron/documentFiles'
import { documentResourceUrl, documentSourceUrl, serveDocumentRequest } from '../../electron/documentProtocol'
import { createDocumentImporter } from '../../electron/documentImport'
let db: Database.Database
let dir: string
let root: string
let repo: ReturnType<typeof createDocumentRepository>
const source = Buffer.from('%PDF-1.7\nHello world')
const request = (path = 'doc-a/source', headers?: HeadersInit, method = 'GET') => {
  return new Request(`papermind-document://${path}`, { headers, method })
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
it('rejects non-string and path-like resource URL identifiers', () => {
  for (const id of [null, undefined, {}, '../secret', 'image.png', '%2fsecret']) {
    expect(() => documentResourceUrl('doc-a', id as string)).toThrow('文档 ID 无效')
  }
})
it('serves imported Markdown resources only by their registered owner and ID while preserving the original source', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')
  fs.writeFileSync(join(dir, 'image.png'), png)
  const sourceBytes = Buffer.from('![image](image.png)\r\n![remote](https://example.com/x.png)\r\n')
  const selected = join(dir, 'notes.md')
  fs.writeFileSync(selected, sourceBytes)
  const importer = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => [selected], openPath: async () => '', openExternal: async () => {} })
  const [result] = await importer.selectAndImport('kb')
  if (!result.success) throw new Error('Import failed')
  const [resource] = importer.resources(result.document.id)
  const response = await serveDocumentRequest(new Request(resource.url), repo, root)
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toBe('image/png')
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
  expect((await serveDocumentRequest(request(`doc-a/resources/${resource.id}`), repo, root)).status).toBe(404)
  expect((await serveDocumentRequest(request(`${result.document.id}/resources/image.png`), repo, root)).status).toBe(404)
  const raw = await serveDocumentRequest(new Request(documentSourceUrl(result.document.id)), repo, root)
  expect(Buffer.from(await raw.arrayBuffer())).toEqual(sourceBytes)
})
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
it.each(['doc-a/source?path=/secret', 'doc-a:90/source', 'doc-a/resources/%2e%2e%2fsource', 'doc-a/source/extra', 'doc-a/source#secret'])('rejects noncanonical URLs %s', async path => {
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
  const hostile = { ...repo, getByProtocolHost: () => { throw new Error('/secret/token PDF fragment') } }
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

// Node does not register Electron custom schemes as standard. Parse the
// authority with a standard WHATWG URL to model Electron host canonicalization,
// then pass an actual custom-scheme Request without overriding its url property.
function canonicalRequest(id: string, path: string) {
  const standard = new URL(`https://${id}${path}`)
  expect(standard.hostname).toBe(id.toLowerCase())
  return new Request(`papermind-document://${standard.host}${standard.pathname}`)
}
function addLegacyDocument() {
  const id = 'Legacy-Doc_7'
  const files = createDocumentFiles(db, root)
  files.run([{ id, type: 'pdf', data: source,
    resources: [{ id: 'Image-A', mime: 'image/png', data: Buffer.from('legacy image') }] }], () => {
    repo.create({ ...repo.get('doc-a')!, id })
    db.prepare('INSERT INTO document_resources VALUES (?,?,?,?,?,?)')
      .run('Image-A', id, 'image.png', 'image/png', sourceHash(Buffer.from('legacy image')), 12)
  })
  return id
}
it('serves uppercase legacy source and resource IDs through genuinely canonicalized hosts', async () => {
  const id = addLegacyDocument()
  const sourceResponse = await serveDocumentRequest(canonicalRequest(id, '/source'), repo, root)
  expect(sourceResponse.status).toBe(200)
  expect(await sourceResponse.text()).toBe(source.toString())
  const resourceResponse = await serveDocumentRequest(canonicalRequest(id, '/resources/Image-A'), repo, root)
  expect(resourceResponse.status).toBe(200)
  expect(await resourceResponse.text()).toBe('legacy image')
  expect(repo.get(id)?.id).toBe(id)
  expect(repo.get(id.toLowerCase())).toBeNull()
  expect(documentSourceUrl(id)).toBe('papermind-document://legacy-doc_7/source')
  const generated = await serveDocumentRequest(new Request(documentSourceUrl(id)), repo, root)
  expect(generated.status).toBe(200)
  await generated.body?.cancel()
})
it('rejects attempted aliases and refuses both ambiguous and unknown protocol hosts', async () => {
  const id = addLegacyDocument()
  expect(() => repo.create({ ...repo.get(id)!, id: id.toLowerCase() })).toThrow('文档 ID 已存在')
  db.prepare(`INSERT INTO documents SELECT lower(id), knowledge_base_id, type, title, creators,
    description, year, tags, status, source_name, source_hash, source_size, added_at, updated_at
    FROM documents WHERE id=?`).run(id)
  for (const path of ['/source', '/resources/Image-A']) {
    expect((await serveDocumentRequest(canonicalRequest(id, path), repo, root)).status).toBe(404)
    expect((await serveDocumentRequest(canonicalRequest('Unknown-Doc', path), repo, root)).status).toBe(404)
  }
  expect((await serveDocumentRequest(new Request(`papermind-document://${id}/source`), repo, root)).status).toBe(404)
})
it('rejects credential-bearing source URLs at the native Request boundary', () => {
  expect(() => new Request('papermind-document://user:password@doc-a/source')).toThrow()
})
