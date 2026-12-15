import test from 'node:test'
import assert from 'node:assert/strict'
import { manifestErrors, toolchainErrors } from '../lib/install-contract.mjs'

const supported = {
  node: '24.22.1',
  npm: '10.9.4',
  platform: 'darwin',
  arch: 'arm64',
  release: '24.6.0',
  glibc: null,
}

const prebuiltNodeOptions = '--import=data:text/javascript,process.env.SHARP_IGNORE_GLOBAL_LIBVIPS%3D%271%27%3Bdelete%20process.env.npm_config_build_from_source'
const validNpmrc = `engine-strict=true\nsave-exact=true\nomit-lockfile-registry-resolved=true\ninclude=optional\nnode-options=${prebuiltNodeOptions}\n`

test('accepts the baseline in supported and exact modes', () => {
  assert.deepEqual(toolchainErrors(supported), [])
  assert.deepEqual(toolchainErrors(supported, { exact: true }), [])
})

test('accepts later Node 24 and npm 11 only in supported mode', () => {
  const compatible = { ...supported, node: '24.23.0', npm: '11.19.1' }
  assert.deepEqual(toolchainErrors(compatible), [])
  const errors = toolchainErrors(compatible, { exact: true })
  assert.ok(errors.some(error => error.includes('expected=24.22.1') && error.includes('actual=24.23.0')))
  assert.ok(errors.some(error => error.includes('expected=10.9.4') && error.includes('actual=11.19.1')))
})

test('rejects versions outside the supported local range', () => {
  for (const node of [
    '24.22.0',
    '25.0.0',
    '24.22.1-rc.1',
    '24.22',
    '024.22.1',
    '24.022.1',
    '24.22.01',
    'garbage',
  ]) {
    assert.ok(toolchainErrors({ ...supported, node }).some(error => error.includes('Node.js')))
  }
  for (const npm of [
    '10.9.3',
    '12.0.0',
    '10.9.4-rc.1',
    '11',
    '010.9.4',
    '10.09.4',
    '10.9.04',
    'garbage',
  ]) {
    assert.ok(toolchainErrors({ ...supported, npm }).some(error => error.includes('npm')))
  }
})

test('ARM64 runners retain the platform and glibc checks', () => {
  assert.deepEqual(toolchainErrors({ ...supported, platform: 'win32', arch: 'arm64' }), [])
  assert.deepEqual(toolchainErrors({ ...supported, platform: 'linux', arch: 'arm64', glibc: '2.35' }), [])
  assert.ok(toolchainErrors({ ...supported, platform: 'linux', arch: 'arm64', glibc: '2.33' }).length)
  assert.ok(toolchainErrors({ ...supported, platform: 'win32', arch: 'ia32' }).length)
})

test('rejects unsupported platforms and Linux glibc below 2.34', () => {
  assert.ok(toolchainErrors({ ...supported, platform: 'linux', arch: 'ia32', glibc: '2.39' }).length)
  assert.ok(toolchainErrors({ ...supported, platform: 'linux', arch: 'x64', glibc: '2.33' })
    .some(error => error.includes('glibc') && error.includes('2.34')))
})

test('Windows 10 x64 is best-effort instead of a hard platform failure', () => {
  assert.deepEqual(toolchainErrors({ ...supported, platform: 'win32', arch: 'x64', release: '10.0.19045' }), [])
})

const validManifest = {
  packageManager: 'npm@10.9.4',
  engines: { node: '>=24.22.1 <25', npm: '>=10.9.4 <12' },
  dependencies: { sharp: '0.34.5', 'better-sqlite3': '13.0.3', 'docx-preview': '0.4.1', jszip: '3.10.1' },
  devDependencies: { electron: '44.11.3' },
  scripts: { postinstall: 'node scripts/prepare-install.mjs' },
}

const validLock = {
  lockfileVersion: 3,
  packages: {
    '': {
      dependencies: { sharp: '0.34.5', 'better-sqlite3': '13.0.3', 'docx-preview': '0.4.1', jszip: '3.10.1' },
      devDependencies: { electron: '44.11.3' },
      engines: { node: '>=24.22.1 <25', npm: '>=10.9.4 <12' },
    },
    'node_modules/better-sqlite3': {
      version: '13.0.3',
      integrity: 'sha512-fixture',
      gypfile: false,
    },
    'node_modules/sharp': {
      version: '0.34.5',
      integrity: 'sha512-fixture',
      funding: { url: 'https://opencollective.example/sharp' },
    },
    'node_modules/electron': { version: '44.11.3', integrity: 'sha512-fixture' },
    'node_modules/docx-preview': { version: '0.4.1', integrity: 'sha512-fixture' },
    'node_modules/jszip': { version: '3.10.1', integrity: 'sha512-fixture' },
    'node_modules/@img/sharp-darwin-arm64': { version: '0.34.5', integrity: 'sha512-fixture', optional: true },
    'node_modules/@img/sharp-darwin-x64': { version: '0.34.5', integrity: 'sha512-fixture', optional: true },
    'node_modules/@img/sharp-linux-x64': { version: '0.34.5', integrity: 'sha512-fixture', optional: true },
    'node_modules/@img/sharp-linux-arm64': { version: '0.34.5', integrity: 'sha512-fixture', optional: true },
    'node_modules/@img/sharp-win32-x64': { version: '0.34.5', integrity: 'sha512-fixture', optional: true },
    'node_modules/@img/sharp-win32-arm64': { version: '0.34.5', integrity: 'sha512-fixture', optional: true },
  },
}

test('accepts an exact registry-neutral manifest and lock', () => {
  assert.deepEqual(manifestErrors({
    manifest: validManifest,
    lock: validLock,
    nvmrc: '24.22.1\n',
    npmrc: validNpmrc,
  }), [])
})

test('requires supported engine ranges in the manifest and lock root', () => {
  const manifest = structuredClone(validManifest)
  manifest.engines.node = '>=24 <25'
  const manifestErrorsResult = manifestErrors({ manifest, lock: validLock, nvmrc: '24.22.1', npmrc: validNpmrc })
  assert.ok(manifestErrorsResult.some(error => error.includes('engines.node mismatch')))

  const lock = structuredClone(validLock)
  lock.packages[''].engines.npm = '>=10 <12'
  const lockErrorsResult = manifestErrors({ manifest: validManifest, lock, nvmrc: '24.22.1', npmrc: validNpmrc })
  assert.ok(lockErrorsResult.some(error => error.includes('lock root engines.npm mismatch')))
})

test('requires the npm lifecycle policy that disables native source-build selection', () => {
  const errors = manifestErrors({ manifest: validManifest, lock: validLock, nvmrc: '24.22.1',
    npmrc: validNpmrc.replace(/^node-options=.*$/m, ''),
  })
  assert.ok(errors.some(error => error.includes('node-options') && error.includes('prebuilt')))
})

test('requires better-sqlite3 lock metadata to preserve bundled prebuild selection', () => {
  const lock = structuredClone(validLock)
  delete lock.packages['node_modules/better-sqlite3'].gypfile

  const errors = manifestErrors({ manifest: validManifest, lock, nvmrc: '24.22.1', npmrc: validNpmrc })
  assert.ok(errors.some(error => error.includes('better-sqlite3') && error.includes('gypfile=false')))
})

test('requires exact, integrity-locked, script-free DOCX rendering dependencies', () => {
  const check = (edit) => {
    const manifest = structuredClone(validManifest)
    const lock = structuredClone(validLock)
    edit(manifest, lock)
    return manifestErrors({ manifest, lock, nvmrc: '24.22.1', npmrc: validNpmrc })
  }
  const setBoth = (manifest, lock, name, version) => {
    manifest.dependencies[name] = version
    lock.packages[''].dependencies[name] = version
  }
  assert.ok(check((manifest, lock) => setBoth(manifest, lock, 'docx-preview', '0.4.2'))
    .some(error => error.includes('docx-preview expected=0.4.1 actual=0.4.2')))
  assert.ok(check((manifest, lock) => setBoth(manifest, lock, 'jszip', '^3.10.1'))
    .some(error => error.includes('jszip expected=3.10.1')))
  assert.ok(check((manifest, lock) => { delete manifest.dependencies.jszip; delete lock.packages[''].dependencies.jszip })
    .some(error => error.includes('jszip expected=3.10.1 actual=missing')))
  assert.ok(check((_manifest, lock) => { lock.packages['node_modules/jszip'].version = '3.9.0' })
    .some(error => error.includes('lock mismatch: jszip')))
  assert.ok(check((_manifest, lock) => { delete lock.packages['node_modules/docx-preview'].integrity })
    .some(error => error.includes('lock mismatch: docx-preview')))
  assert.ok(check((_manifest, lock) => { delete lock.packages['node_modules/docx-preview'] })
    .some(error => error.includes('lock mismatch: docx-preview')))
  assert.ok(check((_manifest, lock) => { lock.packages['node_modules/jszip'].hasInstallScript = true })
    .some(error => error.includes('jszip must not run install or native build scripts')))
  assert.ok(check((_manifest, lock) => { lock.packages['node_modules/docx-preview'].resolved = 'https://registry.npmjs.org/docx-preview/-/docx-preview-0.4.1.tgz' })
    .some(error => error.includes('registry URL')))
})

test('rejects ranges, registry URLs, native rebuilds, node-gyp and missing optional targets', () => {
  const manifest = structuredClone(validManifest)
  manifest.dependencies.sharp = '^0.34.5'
  manifest.devDependencies['@electron/rebuild'] = '4.2.0'
  manifest.scripts.postinstall = 'electron-rebuild'
  const lock = structuredClone(validLock)
  lock.packages['node_modules/sharp'].resolved = 'https://registry.example.test/sharp.tgz'
  lock.packages['node_modules/node-gyp'] = { version: '12.4.0' }
  delete lock.packages['node_modules/@img/sharp-win32-x64']

  const errors = manifestErrors({ manifest, lock, nvmrc: '24.22.1', npmrc: '' })
  for (const expected of [
    'exact version',
    'registry URL',
    '@electron/rebuild',
    'electron-rebuild',
    'node-gyp',
    '@img/sharp-win32-x64',
  ]) {
    assert.ok(errors.some(error => error.includes(expected)), expected)
  }
})
