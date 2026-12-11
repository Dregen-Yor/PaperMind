import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8')

function assertExactGateOrder(source) {
  const bootstrap = source.indexOf('npm install --global npm@10.9.4 --ignore-scripts')
  const exact = source.indexOf('npm run verify:toolchain:exact')
  const install = source.indexOf('run: npm ci')
  assert.ok(bootstrap >= 0)
  assert.ok(exact > bootstrap)
  assert.ok(install > exact)
}

test('PR CI installs and builds on the four native runners', () => {
  for (const runner of ['ubuntu-22.04', 'windows-2025', 'macos-15-intel', 'macos-15']) {
    assert.match(workflow, new RegExp(`- ${runner.replaceAll('.', '\\.')}(?:\\s|$)`), runner)
  }
  assert.match(workflow, /run: npm ci(?:\s|$)/)
  assert.match(workflow, /run: npm run verify:install/)
  assert.match(workflow, /run: npm run typecheck/)
  assert.match(workflow, /run: npm run build:source/)
  assert.doesNotMatch(workflow, /npm ci --ignore-scripts|--omit=optional/)
  assert.doesNotMatch(workflow, /node_modules[^\n]*cache|cache[^\n]*node_modules/)
})

test('full tests run in the Linux matrix entry and rolling compatibility job', () => {
  assert.match(workflow, /if: runner\.os == 'Linux'[\s\S]{0,160}run: npm test/)
  assert.match(workflow, /if: runner\.os == 'Linux'[\s\S]{0,160}run: npm run security:test/)
  assert.equal((workflow.match(/npm run verify:install/g) ?? []).length, 2)
  assert.equal((workflow.match(/run: npm test(?:\s|$)/g) ?? []).length, 2)
})

test('CI bootstraps and verifies the exact npm version before project installation', () => {
  const bootstrap = workflow.indexOf('npm install --global npm@10.9.4 --ignore-scripts')
  const nodeVersion = workflow.indexOf('node --version')
  const npmVersion = workflow.indexOf('npm --version')
  assert.ok(bootstrap >= 0)
  assert.ok(nodeVersion > bootstrap)
  assert.ok(npmVersion > bootstrap)
  assertExactGateOrder(workflow)
  assert.match(workflow, /name: Verify exact toolchain[\s\S]{0,180}npm run verify:toolchain:exact/)

  const reordered = workflow
    .replace('          npm run verify:toolchain:exact\n', '')
    .replace('        run: npm ci', '        run: npm ci\n          npm run verify:toolchain:exact')
  assert.throws(() => assertExactGateOrder(reordered))
})

test('rolling compatibility CI tests the latest Node 24 with its bundled npm', () => {
  const compatibilityJob = workflow.match(/\n  toolchain-compat:[\s\S]*?(?=\n  [a-zA-Z_-]+:|$)/)?.[0] ?? ''
  assert.match(compatibilityJob, /node-version: '24'/)
  assert.match(compatibilityJob, /check-latest: true/)
  assert.match(compatibilityJob, /npm run verify:toolchain(?:\s|$)/)
  for (const command of ['npm ci', 'npm run verify:install', 'npm run typecheck', 'npm test']) {
    assert.ok(compatibilityJob.includes(command), command)
  }
  assert.doesNotMatch(compatibilityJob, /npm install --global npm@10\.9\.4/)
  assert.doesNotMatch(compatibilityJob, /npm run verify:toolchain:exact/)
})
