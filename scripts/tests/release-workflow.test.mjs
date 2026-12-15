import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { plan } from '../release.mjs'
import manifest from '../../package.json' with { type: 'json' }

const workflow = readFileSync('.github/workflows/release.yml', 'utf8')

function assertExactGateOrder(source) {
  const bootstrap = source.indexOf('npm install --global npm@10.9.4 --ignore-scripts')
  const exact = source.indexOf('npm run verify:toolchain:exact')
  const install = source.indexOf('run: npm ci')
  assert.ok(bootstrap >= 0)
  assert.ok(exact > bootstrap)
  assert.ok(install > exact)
}

test('release uses native runners and filters manual builds', () => {
  const tag = 'v' + manifest.version
  assert.deepEqual(plan('all', tag).include.map(({ os, args }) => [os, args]), [
    ['ubuntu-24.04', '--linux deb rpm --x64'],
    ['ubuntu-24.04-arm', '--linux deb --arm64'],
    ['macos-15-intel', '--mac dmg --x64'],
    ['macos-15', '--mac dmg --arm64'],
    ['windows-2025', '--win nsis --x64'],
    ['windows-11-arm', '--win nsis --arm64'],
  ])
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.deepEqual(plan(platform).include.map(item => item.name), [platform + '-x64', platform + '-arm64'])
  }
  assert.throws(() => plan('invalid'))
  assert.throws(() => plan('all', tag + '-wrong'))
})

test('every release matrix entry uses the reproducible install and source build contract', () => {
  for (const command of [
    'npm install --global npm@10.9.4 --ignore-scripts',
    'npm run verify:toolchain:exact',
    'npm ci',
    'npm run verify:install',
    'git diff --exit-code -- package.json package-lock.json .npmrc',
    'npm run build:source',
    'npm exec electron-builder -- ${{ matrix.args }} --publish never',
  ]) assert.ok(workflow.includes(command), command)
  assert.doesNotMatch(workflow, /python3 make g\+\+|npm ci --ignore-scripts|--omit=optional/)
  assertExactGateOrder(workflow)

  const reordered = workflow
    .replace('          npm run verify:toolchain:exact\n', '')
    .replace('        run: npm ci', '        run: npm ci\n          npm run verify:toolchain:exact')
  assert.throws(() => assertExactGateOrder(reordered))
})

test('manual runs are read-only and only validated tags create drafts', () => {
  const [build, draft] = workflow.split('  draft:')
  assert.doesNotMatch(build, /contents: write|GH_TOKEN/)
  assert.match(build, /retention-days: 7/)
  assert.match(build, /node scripts\/release.mjs checksums/)
  assert.ok(draft.includes("if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')"))
  assert.match(draft, /needs: verify/)
  assert.match(draft, /--verify-tag --draft --generate-notes/)
  assert.doesNotMatch(draft, /actions\/checkout/)
})
