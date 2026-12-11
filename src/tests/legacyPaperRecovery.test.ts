// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import { basename, dirname, join, sep } from 'path'
import { tmpdir } from 'os'
import { recoverLegacyPaperFiles } from '../../electron/db/legacyPaperRecovery'

// Journals in this format are only ever left behind by versions that predate
// document storage; they are settled once before those PDFs are migrated.
describe('legacy paper file recovery', () => {
  let root: string
  let papers: string
  let journalRoot: string
  let db: Database.Database
  const transactions = { recover: () => recoverLegacyPaperFiles(db, papers) }
  const bytes = (value: string) => Buffer.from(value)
  const pdf = (id: string) => join(papers, `${id}.pdf`)
  const read = (id: string) => fs.readFileSync(pdf(id), 'utf8')
  const rows = () => db.prepare('SELECT id FROM papers ORDER BY id').all()
  const markers = () => db.prepare('SELECT id FROM paper_file_transactions').all()
  const insert = (id: string) => db.prepare('INSERT INTO papers VALUES (?)').run(id)

  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), 'paper-transactions-'))
    papers = join(root, 'papers')
    journalRoot = join(root, '.paper-file-transactions')
    fs.mkdirSync(papers)
    db = new Database(':memory:')
    db.exec('CREATE TABLE papers(id TEXT PRIMARY KEY); CREATE TABLE paper_file_transactions(id TEXT PRIMARY KEY)')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    db.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function interrupted(
    entries: Array<{ id: string; hadOriginal: boolean; hasReplacement: boolean }>,
    committed = false,
  ) {
    const id = '00000000-0000-4000-8000-000000000001'
    const dir = join(journalRoot, id)
    fs.mkdirSync(join(dir, 'old'), { recursive: true })
    fs.mkdirSync(join(dir, 'new'))
    fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, id, entries }))
    if (committed) db.prepare('INSERT INTO paper_file_transactions VALUES (?)').run(id)
    return dir
  }

  function simulateCaseInsensitiveFiles(scope = root) {
    const fold = (path: fs.PathLike) => typeof path === 'string' && path.startsWith(`${scope}${sep}`)
      ? join(dirname(path), basename(path).toLowerCase())
      : path
    const lstat = fs.lstatSync
    const rename = fs.renameSync
    const unlink = fs.unlinkSync
    // Keep real files and rename/overwrite behavior; only resolve differently
    // cased basenames as the same path, as a case-insensitive volume does.
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => lstat(fold(path))) as typeof fs.lstatSync)
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => rename(fold(from), fold(to)))
    vi.spyOn(fs, 'unlinkSync').mockImplementation(path => unlink(fold(path)))
  }

  it('recovers an interrupted uncommitted replacement, deletion and creation idempotently', () => {
    const dir = interrupted([
      { id: 'replace', hadOriginal: true, hasReplacement: true },
      { id: 'delete', hadOriginal: true, hasReplacement: false },
      { id: 'create', hadOriginal: false, hasReplacement: true },
    ])
    fs.writeFileSync(join(dir, 'old', 'replace.pdf'), 'original')
    fs.writeFileSync(join(dir, 'old', 'delete.pdf'), 'deleted original')
    fs.writeFileSync(pdf('replace'), 'new')
    fs.writeFileSync(pdf('create'), 'created')
    transactions.recover()
    transactions.recover()
    expect(read('replace')).toBe('original')
    expect(read('delete')).toBe('deleted original')
    expect(fs.existsSync(pdf('create'))).toBe(false)
  })

  it('can retry a recovery interrupted after an original was already restored', () => {
    const dir = interrupted([
      { id: 'first', hadOriginal: true, hasReplacement: true },
      { id: 'second', hadOriginal: true, hasReplacement: true },
    ])
    fs.writeFileSync(join(dir, 'old', 'first.pdf'), 'original first')
    fs.writeFileSync(pdf('second'), 'already restored second')
    fs.writeFileSync(pdf('first'), 'new first')
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('recovery interrupted') })
    expect(() => transactions.recover()).toThrow(/恢复|recover/i)
    expect(read('second')).toBe('already restored second')
    vi.restoreAllMocks()
    transactions.recover()
    expect(read('first')).toBe('original first')
    expect(read('second')).toBe('already restored second')
  })

  it('preserves committed files and completes cleanup after a crash', () => {
    const dir = interrupted([{ id: 'replace', hadOriginal: true, hasReplacement: true }], true)
    fs.writeFileSync(join(dir, 'old', 'replace.pdf'), 'old')
    fs.writeFileSync(pdf('replace'), 'committed')
    insert('replace')
    transactions.recover()
    transactions.recover()
    expect(read('replace')).toBe('committed')
    expect(rows()).toEqual([{ id: 'replace' }])
    expect(markers()).toEqual([])
  })

  it('cleans staging without a manifest and stale markers without altering PDFs', () => {
    const dir = join(journalRoot, '00000000-0000-4000-8000-000000000001')
    fs.mkdirSync(join(dir, 'new'), { recursive: true })
    fs.writeFileSync(join(dir, 'new', 'staged.pdf'), 'staged')
    fs.writeFileSync(pdf('existing'), 'original')
    db.prepare('INSERT INTO paper_file_transactions VALUES (?)').run('00000000-0000-4000-8000-000000000002')
    transactions.recover()
    expect(read('existing')).toBe('original')
    expect(markers()).toEqual([])
    expect(fs.readdirSync(journalRoot)).toEqual([])
  })

  it('refuses a corrupt manifest and preserves its recovery material', () => {
    const dir = interrupted([{ id: '../outside', hadOriginal: true, hasReplacement: false }])
    fs.writeFileSync(join(root, 'outside.pdf'), 'outside')
    expect(() => transactions.recover()).toThrow(/恢复|recover/i)
    expect(fs.readFileSync(join(root, 'outside.pdf'), 'utf8')).toBe('outside')
    expect(fs.existsSync(join(dir, 'manifest.json'))).toBe(true)
  })

  it('can finish cleanup interrupted after rollback removed its empty subdirectories', () => {
    const dir = interrupted([{ id: 'replace', hadOriginal: true, hasReplacement: true }])
    fs.writeFileSync(join(dir, 'old', 'replace.pdf'), 'original')
    fs.writeFileSync(pdf('replace'), 'new')
    const remove = fs.rmSync
    vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
      if (String(path) === dir) {
        remove(join(dir, 'old'), { recursive: true, force: true })
        remove(join(dir, 'new'), { recursive: true, force: true })
        throw new Error('cleanup interrupted')
      }
      remove(path, options)
    })
    expect(() => transactions.recover()).toThrow(/恢复|recover/i)
    expect(read('replace')).toBe('original')
    vi.restoreAllMocks()
    transactions.recover()
    expect(read('replace')).toBe('original')
    expect(fs.readdirSync(journalRoot)).toEqual([])
  })

  it('preserves original files omitted from a damaged manifest', () => {
    const dir = interrupted([])
    fs.writeFileSync(join(dir, 'old', 'omitted.pdf'), 'original')
    expect(() => transactions.recover()).toThrow(/恢复|recover/i)
    expect(fs.readFileSync(join(dir, 'old', 'omitted.pdf'), 'utf8')).toBe('original')
  })

  it('preserves quarantined originals when their manifest is missing', () => {
    const dir = interrupted([])
    fs.unlinkSync(join(dir, 'manifest.json'))
    fs.writeFileSync(join(dir, 'old', 'orphan.pdf'), 'original')
    expect(() => transactions.recover()).toThrow(/恢复|recover/i)
    expect(fs.readFileSync(join(dir, 'old', 'orphan.pdf'), 'utf8')).toBe('original')
  })

  it('preserves a committed quarantine if its replacement has unexpectedly disappeared', () => {
    const dir = interrupted([{ id: 'replace', hadOriginal: true, hasReplacement: true }], true)
    fs.writeFileSync(join(dir, 'old', 'replace.pdf'), 'original')
    expect(() => transactions.recover()).toThrow(/恢复|recover/i)
    expect(fs.readFileSync(join(dir, 'old', 'replace.pdf'), 'utf8')).toBe('original')
    expect(markers()).toHaveLength(1)
  })

  it.each([false, true])('preserves originals when a %s committed manifest contains case aliases', (committed) => {
    const dir = interrupted([
      { id: 'foo', hadOriginal: true, hasReplacement: true },
      { id: 'FOO', hadOriginal: true, hasReplacement: false },
    ], committed)
    fs.writeFileSync(join(dir, 'old', 'foo.pdf'), 'ORIGINAL')
    fs.writeFileSync(pdf('foo'), 'REPLACEMENT')
    simulateCaseInsensitiveFiles()
    expect(() => transactions.recover()).toThrow(/恢复/)
    expect(fs.readFileSync(join(dir, 'old', 'foo.pdf'), 'utf8')).toBe('ORIGINAL')
    expect(read('foo')).toBe('REPLACEMENT')
    expect(fs.existsSync(join(dir, 'manifest.json'))).toBe(true)
  })

  it('recovers after a journal probe could not be removed once', () => {
    fs.writeFileSync(pdf('foo'), 'ORIGINAL')
    const unlink = fs.unlinkSync
    let failed = false
    vi.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (!failed && typeof path === 'string' && dirname(path) === journalRoot
        && basename(path).startsWith('.papermind-case-')) {
        failed = true
        throw new Error('probe cleanup denied')
      }
      unlink(path)
    })
    expect(() => transactions.recover()).toThrow('probe cleanup denied')
    expect(fs.readdirSync(journalRoot)).toHaveLength(1)
    vi.restoreAllMocks()
    transactions.recover()
    expect(fs.readdirSync(journalRoot)).toEqual([])
    expect(read('foo')).toBe('ORIGINAL')
  })

  it.each(['papers', 'journal'])('cleans an empty UUID probe left by a crash in %s', (area) => {
    fs.mkdirSync(journalRoot)
    fs.writeFileSync(pdf('foo'), 'ORIGINAL')
    const probe = join(area === 'papers' ? papers : journalRoot, '.papermind-case-00000000-0000-4000-8000-000000000001')
    fs.writeFileSync(probe, '')
    transactions.recover()
    expect(fs.existsSync(probe)).toBe(false)
    expect(read('foo')).toBe('ORIGINAL')
    expect(fs.readdirSync(journalRoot)).toEqual([])
  })

  it.each(['content', 'directory', 'symlink', 'invalid-name'])('preserves a probe-like %s instead of deleting it', (kind) => {
    fs.mkdirSync(journalRoot)
    const name = kind === 'invalid-name'
      ? '.papermind-case-not-a-uuid'
      : '.papermind-case-00000000-0000-4000-8000-000000000001'
    const probe = join(journalRoot, name)
    const outside = join(root, 'outside')
    fs.writeFileSync(outside, 'PRESERVED')
    if (kind === 'directory') fs.mkdirSync(probe)
    else if (kind === 'symlink') fs.symlinkSync(outside, probe)
    else fs.writeFileSync(probe, kind === 'content' ? 'PRESERVED' : '')
    expect(() => transactions.recover()).toThrow(/恢复/)
    expect(fs.lstatSync(probe)).toBeDefined()
    if (kind === 'content') expect(fs.readFileSync(probe, 'utf8')).toBe('PRESERVED')
    expect(fs.readFileSync(outside, 'utf8')).toBe('PRESERVED')
  })
})
