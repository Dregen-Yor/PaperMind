import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
const { DOCUMENT_SCHEMA, LIVE_WEB_SCHEMA } = createRequire(import.meta.url)('../../electron/db/schema.ts')
const currentSchema = DOCUMENT_SCHEMA + LIVE_WEB_SCHEMA
const architecture = ['overview', 'modules', 'data-flow', 'configuration'].map(name => `docs/architecture/${name}.md`)
const guides = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'electron/CLAUDE.md', 'electron/db/CLAUDE.md', 'src/CLAUDE.md',
  'src/components/CLAUDE.md', 'src/stores/CLAUDE.md', 'src/views/CLAUDE.md', 'src/router/CLAUDE.md', 'src/utils/CLAUDE.md']
const acceptance = ['acceptance', 'database-recovery', 'runtime-security', 'app-branding'].map(name => `docs/testing/${name}.md`)
const documents = [
  ...architecture, ...guides, ...acceptance, 'docs/guides/contributing.md',
  'bench/README.md', 'bench/CLAUDE.md', 'bench/datasets/smoke/README.md',
  'docs/brand/README.md', 'docs/brand/research.md',
]

function section(path, title) {
  const body = read(path).split(`\n## ${title}\n`)[1]
  assert.ok(body, `${path} must describe ${title}`)
  return body.split('\n## ')[0]
}

test('the architecture documents the shared local reader contract and its lifecycle', () => {
  const reader = section('docs/architecture/overview.md', '统一阅读器契约')
  for (const term of [
    '/library/:documentId', 'DocumentReaderView', 'DocumentDescriptor', 'papermind-document://',
    'DocumentReaderShell', 'DocumentCapabilities', 'RendererHost', 'DocumentRendererExpose',
    'useDocumentReader', 'generation', 'AbortSignal', 'dispose()', 'documentId + sourceHash',
    'localStorage', 'requirePdfDocument',
  ]) assert.ok(reader.includes(term), `missing reader contract: ${term}`)
  assert.match(reader, /PDF.*DOCX.*Markdown/s)
  assert.match(reader, /WebPreviewView.*独立.*不进入.*注册表/)
  assert.match(reader, /显示解析.*本地.*不.*Docling/)
  assert.match(reader, /DocumentCapabilities.*不按扩展名/)
})

test('the module map matches all lazy adapters registered for local documents', () => {
  const view = read('src/views/DocumentReaderView.vue')
  const adapters = [...view.matchAll(/type: '(\w+)', load: \(\) => import\('\.\.\/components\/document\/(\w+DocumentRenderer\.vue)'\)/g)]
  const types = read('src/types/document.ts').match(/export type LocalDocumentType = (.+)/)[1]
  assert.deepEqual(adapters.map(match => match[1]).sort(), [...types.matchAll(/'(\w+)'/g)].map(match => match[1]).sort())
  for (const [, type, file] of adapters) assert.equal(file.toLowerCase(), `${type}documentrenderer.vue`)
  const components = readdirSync('src/components/document').filter(name => name.endsWith('.vue'))
  const files = adapters.map(match => match[2]).sort()
  assert.deepEqual(files, ['DocxDocumentRenderer.vue', 'MarkdownDocumentRenderer.vue', 'PdfDocumentRenderer.vue'])
  assert.deepEqual(files, components.filter(name => name.endsWith('DocumentRenderer.vue')).sort())
  const reader = section('docs/architecture/modules.md', '页面与阅读器')
  assert.ok(reader.includes(`${files.length} 个适配器`))
  assert.deepEqual([...reader.matchAll(/`(\w+DocumentRenderer\.vue)`/g)].map(match => match[1]).sort(), files)
  for (const file of components) assert.ok(read('src/components/CLAUDE.md').includes(file), file)
})

test('obsolete paper storage modules and tables are absent', () => {
  for (const path of ['electron/paperProtocol.ts', 'electron/db/paperFileTransactions.ts', 'src/stores/paper.ts', 'src/types/paper.ts']) {
    assert.equal(existsSync(path), false, path)
  }
  assert.doesNotMatch(currentSchema, /CREATE TABLE IF NOT EXISTS (?:papers|web_snapshots)\b/)
  assert.doesNotMatch(currentSchema, /CREATE TABLE IF NOT EXISTS paper_(?:indexes|trees|abstracts)\b/)
  assert.match(currentSchema, /CREATE TABLE IF NOT EXISTS documents\b/)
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

test('documentation lists the exact IPC namespaces and channels in preload and main', () => {
  const contract = read('src/types/ipcContract.ts')
  const api = contract.slice(contract.indexOf('export interface DbApi {'), contract.indexOf('export interface PreviewInvokeApi'))
  const namespaces = [...api.matchAll(/^  (\w+): (?:\{|\w)/gm)].map(match => match[1])
  const surface = section('docs/architecture/modules.md', 'IPC Surface')
  const rows = [...surface.matchAll(/^\| `(\w+)` \| (.+) \|$/gm)]
  assert.deepEqual(rows.map(row => row[1]).sort(), [...namespaces, 'preview'].sort())
  const documented = rows.flatMap(([, namespace, methods]) =>
    [...methods.matchAll(/`([\w-]+)`/g)].map(([, method]) => `${namespace}:${method}`),
  ).sort()
  const handlers = [...read('electron/ipc.ts').matchAll(/^\s*'([\w-]+:[\w-]+)':/gm)].map(match => match[1]).sort()
  const preload = [...read('electron/preload.ts').matchAll(/invoke\('([\w-]+:[\w-]+)'/g)].map(match => match[1]).sort()
  assert.deepEqual(preload, handlers, 'preload must invoke exactly the registered channels')
  assert.deepEqual(documented, handlers, 'modules.md must list every channel exactly once')
  const previewCount = handlers.filter(channel => channel.startsWith('preview:')).length
  assert.ok(surface.includes(`${namespaces.length} 个 namespace，共 ${handlers.length - previewCount} 个调用通道`))
  assert.ok(surface.includes(`另有 ${previewCount} 个调用通道`))
  assert.ok(surface.includes(`全部 ${handlers.length} 个调用`))
  const agents = read('AGENTS.md').replace(/\s+/g, ' ')
  assert.ok(agents.includes(`${namespaces.length} namespaces with ${handlers.length - previewCount} invoke channels`))
  assert.ok(agents.includes(`${previewCount} invoke channels for ${handlers.length} total`))
  const events = [...read('electron/preload.ts').matchAll(/ipcRenderer\.on\('([^']+)'/g)].map(match => match[1])
  assert.deepEqual(events, ['document:opened', 'preview:state'])
  assert.match(read('electron/main.ts'), /webContents\.send\('document:opened', result\.document\.id\)/)
  assert.match(surface, /单向事件.*document:opened/)
  assert.match(read('electron/webPreview.ts'), /webContents\.send\('preview:state'/)
  assert.match(surface, /preview:state.*单向事件/)
})

test('the module map lists only the current document and live-web tables', () => {
  const tables = [...currentSchema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(match => match[1]).sort()
  const storage = section('docs/architecture/modules.md', '主进程与存储')
  const rows = storage.split('\n').filter(line => line.startsWith('|')).join('\n')
  assert.equal(tables.length, 23)
  assert.deepEqual([...rows.matchAll(/`(\w+)`/g)].map(match => match[1]).sort(), tables)
  for (const path of ['docs/architecture/modules.md', 'electron/db/CLAUDE.md', 'AGENTS.md', 'CLAUDE.md']) {
    assert.match(read(path), new RegExp(`${tables.length}[- ]?(?:张表|tables?)`), `${path} must state ${tables.length} tables`)
  }
})

test('the documented Pinia stores and reader route match the application', () => {
  const stores = readdirSync('src/stores').filter(name => name.endsWith('.ts') && read(`src/stores/${name}`).includes('defineStore(')).sort()
  const state = section('docs/architecture/modules.md', '状态与编排')
  assert.equal(stores.length, 8)
  assert.ok(state.includes(`${stores.length} 个 Pinia store`))
  for (const guide of [state, read('src/stores/CLAUDE.md')]) {
    assert.deepEqual([...guide.matchAll(/^\| `(\w+\.ts)` \|/gm)].map(match => match[1]).sort(), stores)
  }
  for (const path of ['AGENTS.md', 'CLAUDE.md']) assert.ok(read(path).includes(`${stores.length} Pinia stores`), path)
  const routes = read('src/router/index.ts')
  assert.match(routes, /path: '\/library\/:documentId'/)
  assert.match(read('src/router/CLAUDE.md'), /\/library\/:documentId/)
})

test('runtime acceptance matches the approved Electron bundle and minimum Node releases', () => {
  const policy = JSON.parse(read('config/runtime-security.json'))
  const electron = JSON.parse(read('package.json')).devDependencies.electron
  const bundle = policy.approvedElectron.find(item => item.electron === electron)
  assert.ok(bundle, `missing approved Electron ${electron}`)
  const guide = read('docs/testing/runtime-security.md')
  for (const version of [...Object.values(policy.minimumNodeByMajor), electron, bundle.node, bundle.chromium]) {
    assert.ok(guide.includes('`' + version + '`'), `missing version ${version} in runtime acceptance`)
  }
})

test('relative links, heading anchors and backticked repository paths resolve throughout the guides', () => {
  for (const path of documents) {
    const text = read(path)
    for (const [, link] of text.matchAll(/(?:\]\(|<img\s+src=")(?!https?:|mailto:)([^)"\s]+)/g)) {
      const [file, anchor] = link.split('#')
      const target = file ? resolve(dirname(path), decodeURIComponent(file)) : path
      assert.ok(existsSync(target), `${path} links to missing ${link}`)
      if (anchor && target.endsWith('.md')) {
        const headings = [...read(target).matchAll(/^#{1,6} (.+)$/gm)].map(match =>
          match[1].toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-'))
        assert.ok(headings.includes(decodeURIComponent(anchor)), `${path} links to missing heading ${link}`)
      }
    }
    for (const [, file] of text.matchAll(/`([\w.-]+\/[\w./-]*)`/g)) {
      if (/^(?:electron|src|scripts|config|bench|docs|assets|public|\.github)\//.test(file)) {
        assert.ok(existsSync(file), `${path} names missing ${file}`)
      } else if (/\.(?:ts|vue|mjs|cjs|json|md|css|pdf)$/.test(file)) {
        assert.ok(existsSync(resolve(dirname(path), file)), `${path} names missing ${file}`)
      }
    }
  }
})
