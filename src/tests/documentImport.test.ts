// @vitest-environment node
import { pdfFixture } from './pdfFixture'
import Database from 'better-sqlite3'
import fs from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DOCUMENT_SCHEMA } from '../../electron/db/schema'
import { createDocumentRepository } from '../../electron/db/document'
import { createDocumentFiles, documentResourcePath, documentSourcePath, sourceHash } from '../../electron/documentFiles'
import { createDocumentImporter } from '../../electron/documentImport'
import { docx, docxWithDocumentRelationship, documentXml } from './fixtures/docxPackage'

let db: Database.Database
let dir: string
let root: string
let repo: ReturnType<typeof createDocumentRepository>
let importer: ReturnType<typeof createDocumentImporter>
let selected: string[]
const pdf = pdfFixture()
const png = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')
const openPath = vi.fn(async () => '')
const openExternal = vi.fn(async () => {})
function fixture(name: string, bytes: Uint8Array) {
  const path = join(dir, name)
  fs.mkdirSync(join(path, '..'), { recursive: true })
  fs.writeFileSync(path, bytes)
  return path
}
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'document-import-'))
  root = join(dir, 'managed')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(DOCUMENT_SCHEMA)
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('kb', 'Library', 1)
  repo = createDocumentRepository(db)
  selected = []
  importer = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => selected, openPath, openExternal })
  vi.clearAllMocks()
})
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
it('atomically imports Markdown source and resources and returns safe owned descriptors', async () => {
  const content = Buffer.from('# Note\n![a](images/a.png) ![alias](./images/a.png) ![missing](secret-token.png)')
  fixture('notes/images/a.png', png)
  selected = [fixture('notes/note.md', content), fixture('other/note.md', content)]
  const results = await importer.selectAndImport('kb')
  expect(results).toMatchObject([{ success: true, warnings: [{ code: 'RESOURCE_MISSING' }] }, { success: true }])
  const first = results[0]
  if (!first.success) throw new Error('Import failed')
  expect(first.outcome).toBe('created')
  expect(results[1]).toMatchObject({ success: true, outcome: 'existing', document: first.document })
  expect(repo.list()).toEqual([first.document])
  const resources = importer.resources(first.document.id)
  expect(resources).toHaveLength(1)
  expect(resources[0]).toEqual({ id: expect.any(String), logicalPath: 'images/a.png', mime: 'image/png',
    byteLength: png.length, contentHash: sourceHash(png), url: expect.stringMatching(/^papermind-document:\/\/[^/]+\/resources\/[a-f0-9]{64}$/) })
  expect(fs.readFileSync(documentResourcePath(root, first.document.id, resources[0].id, resources[0].mime))).toEqual(png)
  expect(fs.readFileSync(documentSourcePath(root, first.document))).toEqual(content)
  expect(first.document.sourceHash).toBe(sourceHash(content))
  expect(JSON.stringify({ results, resources })).not.toMatch(/secret-token|ENOENT/)
  expect(JSON.stringify({ results, resources })).not.toContain(dir)
  expect(importer.resources('unknown')).toEqual([])
  expect(() => importer.resources('../secret-token')).toThrow('无法访问文档')
})
it.each(['insert', 'stage', 'publish', 'corruption'])('rolls back the complete Markdown resource transaction on %s failure', async phase => {
  fixture('notes/image.png', png)
  selected = [fixture('notes/note.md', Buffer.from('![a](image.png)'))]
  if (phase === 'insert') db.exec("CREATE TRIGGER reject_resource BEFORE INSERT ON document_resources BEGIN SELECT RAISE(ABORT, 'secret insert'); END")
  const write = fs.writeFileSync
  const rename = fs.renameSync
  const spies = [vi.spyOn(fs, 'writeFileSync').mockImplementation((path, data, options) => {
    if (String(path).includes('/resources/')) {
      if (phase === 'stage') throw new Error('secret write')
      if (phase === 'corruption') return write(path, Buffer.from('corrupt'), options)
    }
    return write(path, data, options)
  }), vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (phase === 'publish' && String(from).includes('/new/') && String(to).startsWith(root)) throw new Error('secret rename')
    return rename(from, to)
  })]
  try {
    const results = await importer.selectAndImport('kb')
    expect(results).toMatchObject([{ success: false }])
    expect(JSON.stringify(results)).not.toContain('secret')
    expect(repo.list()).toEqual([])
    expect(db.prepare('SELECT * FROM document_resources').all()).toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
    expect(fs.readdirSync(join(dir, '.document-file-transactions'))).toEqual([])
  } finally { spies.forEach(spy => spy.mockRestore()) }
})
it('uses separate resource identities when importing the same image into different documents', async () => {
  fixture('notes/image.png', png)
  selected = [
    fixture('notes/note.md', Buffer.from('![a](image.png)')),
    fixture('notes/other.md', Buffer.from('![b](image.png)')),
  ]
  expect((await importer.selectAndImport('kb')).every(value => value.success)).toBe(true)
  const rows = repo.list().map(value => importer.resources(value.id)[0])
  expect(rows[0].id).not.toBe(rows[1].id)
  expect(rows[0].contentHash).toBe(rows[1].contentHash)
})
it.each(['source-read', 'after-acquisition', 'resource-read', 'staging'])('fails the entire Markdown import when its selected directory is replaced during %s', async phase => {
  const content = Buffer.from('# Selected original source\n![a](image.png)')
  const selectedDirectory = join(dir, 'selected')
  fixture('selected/image.png', png)
  selected = [fixture('selected/note.md', content)]
  fixture('outside/image.png', png)
  // The outside directory deliberately has no Markdown source. It must never
  // become a newly trusted resource root after the selected bytes are read.
  expect(fs.existsSync(join(dir, 'outside/note.md'))).toBe(false)
  let swapped = false
  const replaceDirectory = () => {
    if (swapped) return
    swapped = true
    fs.renameSync(selectedDirectory, join(dir, 'moved-selected'))
    fs.symlinkSync(join(dir, 'outside'), selectedDirectory)
  }
  const importing = phase === 'after-acquisition'
    ? createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
      selectFiles: async () => selected, openPath, openExternal, generateId: () => {
        replaceDirectory()
        return 'document-replaced'
      } }) : importer
  const read = fs.readSync
  const write = fs.writeFileSync
  const spies = [vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    const count = read(...args)
    const bytes = args[1]
    if (Buffer.isBuffer(bytes) && (phase === 'source-read' && bytes.equals(content)
      || phase === 'resource-read' && bytes.equals(png))) replaceDirectory()
    return count
  }), vi.spyOn(fs, 'writeFileSync').mockImplementation((path, data, options) => {
    const value = write(path, data, options)
    if (phase === 'staging' && String(path).includes('.document-file-transactions') && String(path).endsWith('source.md')) replaceDirectory()
    return value
  })]
  try {
    const results = await importing.selectAndImport('kb')
    expect(swapped).toBe(true)
    expect(results).toMatchObject([{ success: false }])
    expect(JSON.stringify(results)).not.toMatch(/outside|selected|ENOENT/)
    expect(repo.list()).toEqual([])
    expect(db.prepare('SELECT * FROM document_resources').all()).toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
    expect(fs.readdirSync(join(dir, '.document-file-transactions'))).toEqual([])
  } finally { spies.forEach(spy => spy.mockRestore()) }
})
it('rejects an ancestor replacement after source acquisition even when the source inode is preserved', async () => {
  const path = fixture('selected/nested/note.md', Buffer.from('![a](image.png)'))
  fixture('selected/nested/image.png', png)
  const inode = fs.statSync(path).ino
  const replaced = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => [path], openPath, openExternal, generateId: () => {
      fs.renameSync(join(dir, 'selected'), join(dir, 'moved-selected'))
      fs.symlinkSync(join(dir, 'moved-selected'), join(dir, 'selected'))
      expect(fs.statSync(path).ino).toBe(inode)
      return 'document-replaced'
    } })
  expect(await replaced.selectAndImport('kb')).toMatchObject([{ success: false }])
  expect(repo.list()).toEqual([])
  expect(db.prepare('SELECT * FROM document_resources').all()).toEqual([])
  expect(fs.readdirSync(root)).toEqual([])
})
it('accepts an existing stable native directory alias while pinning its original target', async () => {
  fixture('selected/note.md', Buffer.from('![a](image.png)'))
  fixture('selected/image.png', png)
  fs.symlinkSync(join(dir, 'selected'), join(dir, 'native-alias'))
  selected = [join(dir, 'native-alias/note.md')]
  const [result] = await importer.selectAndImport('kb')
  if (!result.success) throw new Error('Import failed')
  expect(importer.resources(result.document.id)).toMatchObject([{ logicalPath: 'image.png', mime: 'image/png' }])
})
it('rejects replacement of the Markdown source leaf after acquisition even when its bytes are identical', async () => {
  const content = Buffer.from('![a](image.png)')
  const path = fixture('selected/note.md', content)
  fixture('selected/image.png', png)
  const replaced = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => [path], openPath, openExternal, generateId: () => {
      fs.renameSync(path, join(dir, 'original.md'))
      fs.writeFileSync(path, content)
      return 'document-replaced'
    } })
  expect(await replaced.selectAndImport('kb')).toMatchObject([{ success: false }])
  expect(repo.list()).toEqual([])
  expect(db.prepare('SELECT * FROM document_resources').all()).toEqual([])
  expect(fs.readdirSync(root)).toEqual([])
})
it('isolates mixed-batch failures and retains same-name different-byte PDFs', async () => {
  const other = pdfFixture('other')
  selected = [fixture('a/same.pdf', pdf), fixture('legacy.doc', pdf), fixture('b/same.pdf', other)]
  const results = await importer.selectAndImport('kb')
  expect(results.map(result => result.success)).toEqual([true, false, true])
  expect(repo.list().map(row => row.sourceHash)).toEqual([sourceHash(other), sourceHash(pdf)])
  expect(results[1]).toMatchObject({ sourceName: 'legacy.doc', error: { code: 'UNSUPPORTED_FORMAT', message: expect.stringContaining('.docx') } })
  expect(JSON.stringify(results)).not.toContain(dir)
  for (const row of repo.list()) expect(fs.readFileSync(documentSourcePath(root, row))).toEqual(row.sourceHash === sourceHash(pdf) ? pdf : other)
})
it('matches the source by library, type, hash and size without replacing a healthy original', async () => {
  db.prepare('INSERT INTO knowledge_bases(id,name,created_at) VALUES (?,?,?)').run('other', 'Other', 2)
  selected = [fixture('first.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.update(repo.list()[0].id, { title: 'Edited title', status: 'reading' })
  const path = documentSourcePath(root, row)
  const original = fs.statSync(path)
  selected = [fixture('renamed.pdf', pdf)]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: true, outcome: 'existing', document: row }])
  expect(fs.statSync(path).ino).toBe(original.ino)
  expect(repo.list()).toEqual([row])

  expect(await importer.selectAndImport('other')).toMatchObject([{ outcome: 'created', document: { knowledgeBaseId: 'other' } }])
  selected = [fixture('renamed.md', pdf)]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ outcome: 'created', document: { type: 'markdown' } }])
  db.prepare('UPDATE documents SET source_size=? WHERE id=?').run(pdf.length + 1, row.id)
  selected = [fixture('another.pdf', pdf)]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ outcome: 'created', document: { sourceSize: pdf.length } }])
  expect(repo.list()).toHaveLength(4)
})
it('prioritizes the oldest missing source among historical duplicates', async () => {
  selected = [fixture('first.pdf', pdf)]
  await importer.selectAndImport('kb')
  const original = repo.list()[0]
  const missing = repo.create({ ...original, id: 'missing', addedAt: original.addedAt + 1 })
  repo.create({ ...original, id: 'later', addedAt: original.addedAt + 2 })
  expect(await importer.selectAndImport('kb')).toMatchObject([{ outcome: 'repaired', document: missing }])
  expect(fs.readFileSync(documentSourcePath(root, missing))).toEqual(pdf)
  expect(importer.sourceUrl('later')).toBeNull()
  expect(repo.list()).toHaveLength(3)
})
it('checks for duplicates after async DOCX preflight across concurrent import requests', async () => {
  selected = [fixture('note.docx', docx())]
  const results = (await Promise.all([importer.selectAndImport('kb'), importer.selectAndImport('kb')])).flat()
  expect(repo.list()).toHaveLength(1)
  const [row] = repo.list()
  expect(results).toEqual(expect.arrayContaining([
    { success: true, outcome: 'created', document: row },
    { success: true, outcome: 'existing', document: row, sourceName: 'note.docx' },
  ]))
})
it('restores only the Markdown source while keeping its registered image and metadata', async () => {
  const content = Buffer.from('![a](image.png)')
  fixture('notes/image.png', png)
  selected = [fixture('notes/note.md', content)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  const resources = importer.resources(row.id)
  const path = documentSourcePath(root, row)
  fs.unlinkSync(path)
  selected = [fixture('other/note.markdown', content)]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: true, outcome: 'repaired', document: row }])
  expect(repo.list()).toEqual([row])
  expect(fs.readFileSync(path)).toEqual(content)
  expect(importer.resources(row.id)).toEqual(resources)
  expect(fs.readFileSync(documentResourcePath(root, row.id, resources[0].id, resources[0].mime))).toEqual(png)
})
it('refuses a corrupt or unsafe managed source without overwriting it or adding a second entry', async () => {
  selected = [fixture('first.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  const path = documentSourcePath(root, row)
  const changed = pdfFixture('other')
  fs.writeFileSync(path, changed)
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: false, error: { code: 'CORRUPT_DOCUMENT' } }])
  expect(fs.readFileSync(path)).toEqual(changed)
  fs.unlinkSync(path)
  fs.symlinkSync(selected[0], path)
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: false, error: { code: 'ACCESS_DENIED' } }])
  expect(fs.lstatSync(path).isSymbolicLink()).toBe(true)
  expect(repo.list()).toEqual([row])
})
it('rejects disguised, binary markdown, symlink and oversized files without leaking errors', async () => {
  const linked = join(dir, 'linked.pdf')
  fs.symlinkSync(fixture('secret.pdf', pdf), linked)
  selected = [fixture('fake.pdf', Buffer.from('secret fragment')), fixture('fake.docx', pdf),
    fixture('binary.md', Buffer.from([0, 1, 255])), linked, join(dir, 'secret-token/missing.pdf')]
  const results = await importer.selectAndImport('kb')
  expect(results.every(result => !result.success)).toBe(true)
  expect(JSON.stringify(results)).not.toMatch(/secret fragment|secret-token|ENOENT|stack/)
  const limited = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => [fixture('large.pdf', pdf)], maxBytes: 4, openPath, openExternal })
  expect(await limited.selectAndImport('kb')).toMatchObject([{ error: { code: 'SIZE_LIMIT_EXCEEDED' } }])
})
it('imports UTF-8 Markdown and preflighted DOCX packages, rejects unknown knowledge bases and unsafe generated IDs', async () => {
  selected = [fixture('note.markdown', Buffer.from('# Hello')), fixture('word.docx', docx())]
  expect((await importer.selectAndImport('kb')).map(row => row.success)).toEqual([true, true])
  expect(repo.list().map(row => row.type).sort()).toEqual(['docx', 'markdown'])
  await expect(importer.selectAndImport('missing')).rejects.toThrow()
  const bad = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => [fixture('paper.pdf', pdf)], generateId: () => '../escape', openPath, openExternal })
  expect(await bad.selectAndImport('kb')).toMatchObject([{ success: false }])
})
it.each([
  ['a bare ZIP signature', Buffer.from('PK\x03\x04basic zip container'), 'CORRUPT_DOCUMENT'],
  ['a traversal entry', docx({ '../secret-entry.xml': '<x/>' }), 'CORRUPT_DOCUMENT'],
  ['an external relationship', docxWithDocumentRelationship('Type="urn:image" Target="https://secret-host.test/x" TargetMode="External"'), 'CORRUPT_DOCUMENT'],
  ['an altChunk', docx({ 'word/document.xml': documentXml('<w:altChunk r:id="rId1"/>') }), 'CORRUPT_DOCUMENT'],
  ['a DTD', docx({ 'word/document.xml': '<!DOCTYPE secretdtd [<!ENTITY y "z">]><x>&y;</x>' }), 'CORRUPT_DOCUMENT'],
  ['an over-budget expansion', docx({ 'word/media/a.bin': Buffer.alloc(1024 * 1024, 97) }), 'SIZE_LIMIT_EXCEEDED'],
])('rejects a DOCX package with %s before any row or managed file exists', async (_name, bytes, code) => {
  selected = [fixture('unsafe.docx', bytes), fixture('safe.docx', docx())]
  const results = await importer.selectAndImport('kb')
  expect(results).toMatchObject([{ success: false, sourceName: 'unsafe.docx', error: { code } }, { success: true }])
  expect(JSON.stringify(results)).not.toMatch(/secret/)
  expect(repo.list().map(row => row.sourceName)).toEqual(['safe.docx'])
  expect(fs.readdirSync(root).filter(name => !name.startsWith('.'))).toEqual([repo.list()[0].id])
})
it('repairs only missing exact bytes of the same type and keeps resources', async () => {
  selected = [fixture('paper.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  const source = documentSourcePath(root, row)
  expect(await importer.repair(row.id)).toMatchObject({ success: false })
  fs.unlinkSync(source)
  const resources = join(root, row.id, 'resources')
  fs.mkdirSync(resources)
  fs.writeFileSync(join(resources, 'keep.png'), 'keep')
  selected = [fixture('different.pdf', Buffer.from('%PDF-1.7\nother'))]
  expect(await importer.repair(row.id)).toMatchObject({ success: false })
  expect(fs.existsSync(source)).toBe(false)
  selected = [fixture('wrong.md', pdf)]
  expect(await importer.repair(row.id)).toMatchObject({ success: false })
  selected = [join(dir, 'paper.pdf')]
  expect(await importer.repair(row.id)).toEqual({ success: true, outcome: 'repaired', document: row })
  expect(fs.readFileSync(source)).toEqual(pdf)
  expect(fs.readFileSync(join(resources, 'keep.png'), 'utf8')).toBe('keep')
})
it('separates managed source opening from normalized HTTPS URL opening', async () => {
  selected = [fixture('paper.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  await importer.openSource(row.id)
  expect(openPath).toHaveBeenCalledWith(fs.realpathSync(documentSourcePath(root, row)))
  await importer.openExternalUrl('https://EXAMPLE.com:443/a')
  expect(openExternal).toHaveBeenCalledWith('https://example.com/a')
  for (const value of ['file:///secret.pdf', '/secret.pdf', 'http://example.com', 'https://user:secret@example.com']) {
    await expect(importer.openExternalUrl(value)).rejects.toThrow()
  }
  openPath.mockResolvedValueOnce('/secret/token error')
  await expect(importer.openSource(row.id)).rejects.toThrow('无法打开文档')
})
it('checks staged bytes before metadata insertion and rolls back staging corruption', async () => {
  selected = [fixture('paper.pdf', pdf)]
  const original = fs.writeFileSync
  const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((path, data, options) => {
    const bytes = String(path).includes('.document-file-transactions') && String(path).endsWith('source.pdf')
      ? Buffer.from('%PDF-1.7\ncorrupted') : data
    return original(path, bytes, options)
  })
  try {
    expect(await importer.selectAndImport('kb')).toMatchObject([{ success: false }])
    expect(repo.list()).toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
  } finally { spy.mockRestore() }
})
it.each(['repair', 'reimport'])('never overwrites a source that appears during %s publication', async mode => {
  selected = [fixture('paper.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  const source = documentSourcePath(root, row)
  fs.unlinkSync(source)
  const original = fs.linkSync
  const spy = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    fs.writeFileSync(to, 'concurrent source', { flag: 'wx' })
    return original(from, to)
  })
  try {
    const result = mode === 'repair' ? await importer.repair(row.id) : (await importer.selectAndImport('kb'))[0]
    expect(result).toMatchObject({ success: false })
    expect(repo.list()).toEqual([row])
    expect(fs.readFileSync(source, 'utf8')).toBe('concurrent source')
  } finally { spy.mockRestore() }
})
it('does not resurrect a document removed while the repair picker is open', async () => {
  selected = [fixture('paper.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  fs.unlinkSync(documentSourcePath(root, row))
  const repairer = createDocumentImporter({ repository: repo, files: createDocumentFiles(db, root), root,
    selectFiles: async () => { importer.remove(row.id); return selected }, openPath, openExternal })
  expect(await repairer.repair(row.id)).toMatchObject({ success: false, error: { code: 'DOCUMENT_NOT_FOUND' } })
  expect(repo.get(row.id)).toBeNull()
  expect(fs.existsSync(join(root, row.id))).toBe(false)
})
it.each([
  ['large.md', 16 * 1024 * 1024 + 1, '# Note'],
  ['large.docx', 64 * 1024 * 1024 + 1, 'PK\x03\x04'],
])('enforces the approved type-specific size limit for %s', async (name, size, signature) => {
  const path = fixture(name, Buffer.from(signature))
  fs.truncateSync(path, size)
  selected = [path]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: false, error: { code: 'SIZE_LIMIT_EXCEEDED' } }])
  expect(repo.list()).toEqual([])
})
it('accepts and repairs exact PDF bytes with a leading header prefix supported by the existing PDF boundary', async () => {
  selected = [fixture('prefixed.pdf', Buffer.concat([Buffer.from('\ufeff'), pdf]))]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: true }])
  const row = repo.list()[0]
  fs.unlinkSync(documentSourcePath(root, row))
  expect(await importer.repair(row.id)).toMatchObject({ success: true })
})
it('reclaims repair staging on recovery after interrupted cleanup', async () => {
  selected = [fixture('paper.pdf', pdf)]
  await importer.selectAndImport('kb')
  const row = repo.list()[0]
  fs.unlinkSync(documentSourcePath(root, row))
  const unlink = fs.unlinkSync
  const remove = fs.rmSync
  const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(path => {
    if (String(path).includes('.repair-')) throw new Error('interrupted cleanup')
    return unlink(path)
  })
  const removeSpy = vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
    if (String(path).includes('.document-file-transactions')) throw new Error('interrupted cleanup')
    return remove(path, options)
  })
  try {
    expect(await importer.repair(row.id)).toMatchObject({ success: true })
  } finally { unlinkSpy.mockRestore(); removeSpy.mockRestore() }
  createDocumentFiles(db, root).recover()
  expect(fs.readdirSync(join(root, row.id))).toEqual(['source.pdf'])
  expect(fs.readdirSync(join(dir, '.document-file-transactions'))).toEqual([])
})
it('isolates malformed selections and suppresses dependency preflight errors', async () => {
  const path = fixture('paper.pdf', pdf)
  expect((await importer.importSelected([null as unknown as string, path], 'kb')).map(row => row.success)).toEqual([false, true])
  const hostile = createDocumentImporter({ repository: { ...repo,
    requireKnowledgeBase: () => { throw new Error('/private/secret-token document fragment') } },
  files: createDocumentFiles(db, root), root, selectFiles: async () => [path], openPath, openExternal })
  await expect(hostile.importSelected([path], 'kb')).rejects.toThrow('无法访问文档')
})
it('rejects high-bit bytes that ASCII decoding disguises as a PDF signature', async () => {
  selected = [fixture('disguised.pdf', Buffer.from([0xa5, 0xd0, 0xc4, 0xc6, 0xad, 0xb1, 0xae, 0xb7]))]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ success: false, error: { code: 'INVALID_SIGNATURE' } }])
  expect(repo.list()).toEqual([])
})
it('rejects high-bit PDF signature corruption when validating staged bytes', async () => {
  selected = [fixture('paper.pdf', pdf)]
  const original = fs.writeFileSync
  const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((path, data, options) => {
    const bytes = String(path).includes('.document-file-transactions') && String(path).endsWith('source.pdf')
      ? Buffer.from([0xa5, 0xd0, 0xc4, 0xc6, 0xad, 0xb1, 0xae, 0xb7]) : data
    return original(path, bytes, options)
  })
  try {
    expect(await importer.selectAndImport('kb')).toMatchObject([{ success: false, error: { code: 'INVALID_SIGNATURE' } }])
    expect(repo.list()).toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
  } finally { spy.mockRestore() }
})

it('rejects header-only and zero-page PDFs before publication', async () => {
  selected = [fixture('bad.pdf', Buffer.from('%PDF-1.7\n%%EOF')), fixture('empty.pdf', pdfFixture('empty', 0))]
  expect(await importer.selectAndImport('kb')).toMatchObject([
    { success: false, error: { code: 'CORRUPT_DOCUMENT' } },
    { success: false, error: { code: 'PDF_EMPTY' } },
  ])
  expect(repo.list()).toEqual([])
})
it('uses PDF bibliographic fields only on initial creation', async () => {
  selected = [fixture('file.pdf', pdfFixture('meta', 1, '/Title (Study of Trees) /Author (Ada; Lee) /CreationDate (D:20210304)'))]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ document: {
    title: 'Study of Trees', creators: ['Ada', 'Lee'], year: 2021,
  } }])
  repo.update(repo.list()[0].id, { title: 'Edited' })
  expect(await importer.selectAndImport('kb')).toMatchObject([{ document: { title: 'Edited' } }])
})

it.each([['2512.13564v2.pdf', 2025], ['2513.13564.pdf', 0], ['notes2512.13564.pdf', 0]])(
  'only infers missing years from valid arXiv filenames %s', async (name, year) => {
    selected = [fixture(name, pdf)]
    expect(await importer.selectAndImport('kb')).toMatchObject([{ success: true, document: { year } }])
  },
)

it('joins title lines and a split subtitle above the authors', async () => {
  selected = [fixture('report.pdf', pdfFixture('split', 1, '', [
    'BT /F1 18 Tf 80 730 Td (Large Models for) Tj',
    '0 -22 Td (Document Reading) Tj 0 -22 Td (: A Survey) Tj',
    '/F1 12 Tf 0 -28 Td (Ada Smith, John Doe) Tj ET',
  ].join('\n')))]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ document: { title: 'Large Models for Document Reading: A Survey' } }])
})

it('extracts bylines with affiliation markers without treating institutions as authors', async () => {
  selected = [fixture('article.pdf', pdfFixture('authors', 1, '', [
    'BT /F1 18 Tf 80 730 Td (Reading Complex Documents) Tj',
    '/F1 12 Tf 0 -26 Td (Ada Smith1* John Doe2, Lina Chen3) Tj',
    '0 -16 Td (Example University, Open Research Institute) Tj ET',
  ].join('\n')))]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ document: { creators: ['Ada Smith', 'John Doe', 'Lina Chen'] } }])
})

it('separates an author list even at the same font size as the title', async () => {
  const stream = 'BT /F1 18 Tf 80 730 Td (Research on Documents) Tj 0 -26 Td (Ada Smith, Bob Lee) Tj ET'
  selected = [fixture('article.pdf', pdfFixture('byline', 1, '', stream))]
  expect(await importer.selectAndImport('kb')).toMatchObject([{ document: {
    title: 'Research on Documents', creators: ['Ada Smith', 'Bob Lee'],
  } }])
})
