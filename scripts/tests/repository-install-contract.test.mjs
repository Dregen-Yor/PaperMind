import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { manifestErrors, readActualNpmVersion } from '../lib/install-contract.mjs'

function readRepositoryContract() {
  return {
    manifest: JSON.parse(readFileSync('package.json', 'utf8')),
    lock: JSON.parse(readFileSync('package-lock.json', 'utf8')),
    nvmrc: readFileSync('.nvmrc', 'utf8'),
    npmrc: readFileSync('.npmrc', 'utf8'),
  }
}

test('repository dependency contract is reproducible', () => {
  assert.deepEqual(manifestErrors(readRepositoryContract()), [])
})

test('repository separates supported and exact toolchain gates', () => {
  const { manifest, lock } = readRepositoryContract()
  assert.equal(manifest.engines.node, '>=24.22.1 <25')
  assert.equal(manifest.engines.npm, '>=10.9.4 <12')
  assert.equal(lock.packages[''].engines.node, manifest.engines.node)
  assert.equal(lock.packages[''].engines.npm, manifest.engines.npm)
  assert.equal(manifest.packageManager, 'npm@10.9.4')
  assert.equal(manifest.scripts['verify:toolchain'], 'node scripts/verify-toolchain.mjs')
  assert.equal(manifest.scripts['verify:toolchain:exact'], 'node scripts/verify-toolchain.mjs --exact')
  assert.match(manifest.scripts.preinstall, /verify-toolchain\.mjs$/)
  assert.doesNotMatch(manifest.scripts.preinstall, /--exact/)
})

test('toolchain CLI reports supported mode and exact mode reflects the ambient baseline', () => {
  const supportedResult = spawnSync(process.execPath, ['scripts/verify-toolchain.mjs'], { encoding: 'utf8' })
  assert.equal(supportedResult.status, 0, supportedResult.stderr || supportedResult.stdout)
  assert.equal(JSON.parse(supportedResult.stdout.split('\n')[0]).mode, 'supported')

  const exactResult = spawnSync(process.execPath, ['scripts/verify-toolchain.mjs', '--exact'], { encoding: 'utf8' })
  const actualNpm = readActualNpmVersion()
  const isBaseline = process.versions.node === '24.22.1' && actualNpm === '10.9.4'
  assert.equal(exactResult.status, isBaseline ? 0 : 1, exactResult.stderr || exactResult.stdout)
  assert.equal(JSON.parse(exactResult.stdout.split('\n')[0]).mode, 'exact')
  if (process.versions.node !== '24.22.1') {
    assert.match(exactResult.stderr, new RegExp(`Node\\.js version mismatch: expected=24\\.22\\.1 actual=${process.versions.node.replaceAll('.', '\\.')}\\b`))
  }
  if (actualNpm !== '10.9.4') {
    assert.match(exactResult.stderr, new RegExp(`npm version mismatch: expected=10\\.9\\.4 actual=${actualNpm.replaceAll('.', '\\.')}\\b`))
  }

  const invalid = spawnSync(process.execPath, ['scripts/verify-toolchain.mjs', '--unknown'], { encoding: 'utf8' })
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /Usage: node scripts\/verify-toolchain\.mjs \[--exact\]/)
})

test('the install lifecycle uses prebuilt native modules only', () => {
  const { manifest, lock } = readRepositoryContract()
  assert.equal(manifest.devDependencies['@electron/rebuild'], undefined)
  assert.equal(lock.packages['node_modules/node-gyp'], undefined)
  assert.equal(manifest.scripts.postinstall, 'node scripts/prepare-install.mjs')
  assert.doesNotMatch(JSON.stringify(manifest.scripts), /electron-rebuild|node-gyp/)
})

test('npm lifecycle options prevent Sharp from selecting its source build', () => {
  const npmrc = readFileSync('.npmrc', 'utf8')
  const nodeOptions = npmrc.match(/^node-options=(.+)$/m)?.[1]
  assert.ok(nodeOptions, '.npmrc must define lifecycle node-options')
  const check = spawnSync(process.execPath, ['node_modules/sharp/install/check.js'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: nodeOptions,
      SHARP_IGNORE_GLOBAL_LIBVIPS: '',
      SHARP_FORCE_GLOBAL_LIBVIPS: '1',
      npm_config_build_from_source: 'true',
    },
  })
  assert.equal(check.status, 0, check.stderr || check.stdout)
})

test('the default test command runs every install contract suite', () => {
  const { manifest } = readRepositoryContract()
  assert.match(manifest.scripts.test, /npm run test:install/)
  for (const file of [
    'scripts/tests/install-contract.test.mjs',
    'scripts/tests/electron-install.test.mjs',
    'scripts/tests/native-verification.test.mjs',
    'scripts/tests/repository-install-contract.test.mjs',
  ]) assert.ok(manifest.scripts['test:install'].includes(file), file)
})
