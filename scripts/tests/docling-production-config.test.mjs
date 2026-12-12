import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const forbidden = [
  /doclingTunnel|ensureManagedDoclingTunnel|stopManagedDoclingTunnel/,
  /SSH_HOST|ExitOnForwardFailure|ServerAliveInterval/,
  /http:\/\/(?:127\.0\.0\.1|localhost):5001/,
  /101\.76\.222\.(?:151|224)/,
]

const productionFiles = [
  'electron/main.ts',
  'electron/doclingClient.ts',
  'electron/db/docling.ts',
  'electron/ipc.ts',
  'electron/preload.ts',
  'bench/src/productCli.ts',
  'src/utils/doclingConfig.ts',
  'src/utils/doclingDocument.ts',
  'src/stores/chat.ts',
  'src/views/SettingsView.vue',
]

const userDocumentation = [
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  'bench/README.md',
  'bench/CLAUDE.md',
  'docs/architecture/overview.md',
  'docs/architecture/modules.md',
  'docs/architecture/data-flow.md',
  'docs/architecture/configuration.md',
  'docs/guides/contributing.md',
  'docs/testing/acceptance.md',
  'docs/testing/app-branding.md',
  'docs/testing/database-recovery.md',
  'docs/testing/runtime-security.md',
]

test('Docling conversion uses only the official service contract', () => {
  for (const file of productionFiles) {
    const source = readFileSync(file, 'utf8')
    for (const pattern of forbidden) assert.doesNotMatch(source, pattern, `${file}: ${pattern}`)
  }
  assert.doesNotMatch(readFileSync('electron/doclingClient.ts', 'utf8'), /X-Api-Key|DoclingCredentials/)
})

test('the benchmark retains the Docling client and desktop IPC only reads historical images', () => {
  assert.match(readFileSync('bench/src/productCli.ts', 'utf8'), /electron\/doclingClient/)
  for (const file of ['electron/ipc.ts', 'electron/preload.ts']) {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /doclingClient|createDoclingFacade|createSummaryParser/, file)
    const channels = [...source.matchAll(/'(docling:[\w-]+)'/g)].map(match => match[1])
    assert.deepEqual(channels, ['docling:readAsset'], file)
  }
})

test('the settings view exposes no user Docling configuration', () => {
  const source = readFileSync('src/views/SettingsView.vue', 'utf8')
  assert.doesNotMatch(source, /docling-settings|docling-test|docling-api-key|docling-save|docling-base-url|docling-timeout|docling-ocr|docling-formula|docling-table/)
})

test('user documentation does not advertise legacy Docling deployment paths', () => {
  for (const file of userDocumentation) {
    const source = readFileSync(file, 'utf8')
    for (const pattern of forbidden) assert.doesNotMatch(source, pattern, file)
    assert.doesNotMatch(source, /101\.76\.222\.|127\.0\.0\.1:5001|--docling-url|可改填其他服务根地址/, file)
    assert.doesNotMatch(source, /BENCH_DOCLING_(?:API_KEY|URL)|--docling-api-key|填写\s*Docling\s*(?:凭据|API Key)/i, file)
  }
  assert.doesNotMatch(readFileSync('README.md', 'utf8'), /\/abstract\b|(?:上传|发送)[^。\n]*Docling|Docling[^。\n]*上传/i)
})
