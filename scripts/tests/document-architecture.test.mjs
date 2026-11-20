import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const read = path => readFileSync(path, 'utf8')
const architecture = ['overview', 'modules', 'data-flow', 'configuration'].map(name => `docs/architecture/${name}.md`)
const guides = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'electron/CLAUDE.md', 'electron/db/CLAUDE.md', 'src/CLAUDE.md',
  'src/components/CLAUDE.md', 'src/stores/CLAUDE.md', 'src/views/CLAUDE.md', 'src/router/CLAUDE.md', 'src/utils/CLAUDE.md']
const documents = [...architecture, ...guides]

test('local PDF DOCX and Markdown share one reader without Docling display parsing', () => {
  const overview = read('docs/architecture/overview.md')
  assert.match(overview, /DocumentReaderShell/)
  assert.match(overview, /PDF.*DOCX.*Markdown/s)
  assert.match(overview, /WebPreviewView.*保持|unchanged/s)
  assert.match(overview, /显示解析.*不.*Docling|display parsing.*no Docling/i)
  for (const renderer of ['PdfDocumentRenderer', 'DocxDocumentRenderer', 'MarkdownDocumentRenderer']) {
    assert.match(read('docs/architecture/modules.md'), new RegExp(renderer), renderer)
    assert.ok(existsSync(`src/components/document/${renderer}.vue`), renderer)
  }
})

test('obsolete paper storage modules and tables are absent', () => {
  for (const path of ['electron/paperProtocol.ts', 'electron/db/paperFileTransactions.ts', 'src/stores/paper.ts', 'src/types/paper.ts']) {
    assert.equal(existsSync(path), false, path)
  }
  const schema = read('electron/db/schema.ts')
  const current = schema.slice(schema.indexOf('export const PREPARED_DOCUMENT_SCHEMA'))
  assert.doesNotMatch(current, /CREATE TABLE IF NOT EXISTS papers\b/)
  assert.doesNotMatch(current, /CREATE TABLE IF NOT EXISTS paper_(?:indexes|trees|abstracts)\b/)
  assert.match(current, /CREATE TABLE IF NOT EXISTS documents\b/)
  assert.doesNotMatch(read('index.html'), /papermind-paper/)
  assert.doesNotMatch(read('src/types/ipcContract.ts'), /\n  paper: \{/)
})

test('documentation no longer describes the removed paper boundary as current', () => {
  for (const path of documents) {
    const text = read(path)
    for (const stale of [/papermind-paper/, /paperProtocol/, /paperFileTransactions/, /window\.db\.paper\b/, /`paper` store/,
      /stores\/paper\.ts/, /userData\/papers\/<paperId>\.pdf/, /types\/paper/, /ReaderView\.vue(?<!DocumentReaderView\.vue)/]) {
      assert.doesNotMatch(text, stale, `${path} still mentions ${stale}`)
    }
  }
})

test('documentation states the supported formats, limits and PDF-only intelligence', () => {
  const readme = read('README.md')
  for (const text of ['PDF', 'DOCX', 'Markdown', '.docx', 'documents/<id>/']) assert.ok(readme.includes(text), text)
  assert.match(readme, /\.doc\b[^。\n]*(?:不支持|转换)/)
  assert.match(readme, /DOCX[^。\n]*(?:不保证|尽力|best-effort)/)
  const flow = read('docs/architecture/data-flow.md')
  for (const limit of ['256 MiB', '64 MiB', '10,000', '512 MiB', '200:1', '32 MiB', '250,000', '256', '16 MiB', '12 MiB', '128 MiB']) {
    assert.ok(flow.includes(limit), `data-flow.md must state the ${limit} budget`)
  }
  // One sentence must tie the restriction, PDF and the restricted features together.
  const restricted = sentence => /PDF/.test(sentence) && /仅|只|-only|\bonly\b/i.test(sentence)
    && /问答|索引|摘要|高亮|\bQA\b|index|summar|highlight/i.test(sentence)
  for (const path of ['README.md', 'AGENTS.md', 'CLAUDE.md', 'docs/architecture/overview.md']) {
    assert.ok(read(path).split(/[。\n]|\.\s/).some(restricted), `${path} must state that intelligence features are PDF-only`)
  }
  // Nothing may promise intelligence features for the new formats.
  for (const path of documents) {
    assert.doesNotMatch(read(path), /(?:DOCX|Markdown)[^。\n|]{0,24}(?:支持|提供|可以)[^。\n|不]{0,12}(?:问答|摘要生成|高亮|批注)/, path)
  }
})

test('documentation matches the schema, IPC namespaces, stores and renderers in the code', () => {
  const schema = read('electron/db/schema.ts')
  const prepared = schema.slice(schema.indexOf('export const PREPARED_DOCUMENT_SCHEMA'))
  const tables = new Set([...prepared.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(match => match[1]))
  // The prepared template retains this one legacy-only table solely as an
  // input to the live-web migration; it is not part of the current schema.
  tables.delete('web_snapshots')
  for (const path of ['docs/architecture/modules.md', 'electron/db/CLAUDE.md', 'AGENTS.md', 'CLAUDE.md']) {
    assert.match(read(path), new RegExp(`${tables.size}[- ]?(?:张表|tables?)`), `${path} must state ${tables.size} tables`)
  }
  const contract = read('src/types/ipcContract.ts')
  const api = contract.slice(contract.indexOf('export interface DbApi {'), contract.indexOf('export interface PreviewInvokeApi'))
  const namespaces = [...api.matchAll(/^  (\w+): (?:\{|\w)/gm)].map(match => match[1])
  const modules = read('docs/architecture/modules.md')
  assert.match(modules, new RegExp(`${namespaces.length} 个 namespace`))
  for (const namespace of namespaces) assert.match(modules, new RegExp('`' + namespace + '`'), namespace)
  const stores = readdirSync('src/stores').filter(name => name.endsWith('.ts'))
  for (const store of stores) {
    assert.match(modules, new RegExp('`' + store.replace('.', '\\.') + '`'), store)
    assert.match(read('src/stores/CLAUDE.md'), new RegExp(store.replace('.', '\\.')), store)
  }
  for (const component of readdirSync('src/components/document')) assert.ok(read('src/components/CLAUDE.md').includes(component), component)
  const routes = read('src/router/index.ts')
  assert.match(routes, /path: '\/library\/:documentId'/)
  assert.match(read('src/router/CLAUDE.md'), /\/library\/:documentId/)
})

test('every relative link and backticked repository path in the architecture documents exists', () => {
  for (const path of documents) {
    const text = read(path)
    for (const match of text.matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)(?:#[^)]*)?\)/g)) {
      assert.ok(existsSync(resolve(dirname(path), match[1])), `${path} links to missing ${match[1]}`)
    }
    for (const match of text.matchAll(/`((?:electron|src|scripts|config|bench|docs)\/[A-Za-z0-9_./-]+\.(?:ts|vue|mjs|cjs|json|md|css))`/g)) {
      assert.ok(existsSync(match[1]), `${path} names missing ${match[1]}`)
    }
  }
  assert.ok(existsSync(join('docs', 'superpowers', 'specs', '2026-11-17-unified-local-document-reader-design.md')))
})
