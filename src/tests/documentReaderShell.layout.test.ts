// @vitest-environment node
import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'

const execute = promisify(execFile)
const requiresDisplay = process.platform === 'linux' && !process.env.DISPLAY
const xvfb = '/usr/bin/xvfb-run'

it.skipIf(requiresDisplay && !existsSync(xvfb))('restores real Chromium scroll geometry before revealing the ready document', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'papermind-reader-layout-'))
  try {
    await execute(process.execPath, ['scripts/check-runtime.mjs', '--electron'])
    await build({
      configFile: false,
      publicDir: false,
      logLevel: 'silent',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      plugins: [vue()],
      build: {
        outDir: directory,
        emptyOutDir: false,
        lib: {
          entry: resolve('src/tests/fixtures/documentReaderShellLayout.ts'),
          name: 'ReaderLayoutFixture',
          formats: ['iife'],
          fileName: () => 'fixture.js',
          cssFileName: 'fixture',
        },
      },
    })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="./fixture.css"></head><body><div id="app"></div><script src="./fixture.js"></script></body></html>')
    await writeFile(join(directory, 'main.cjs'), `
const { app, BrowserWindow } = require('electron')
const { join } = require('node:path')
app.setPath('userData', join(__dirname, 'user-data'))
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  app.dock?.hide()
  const window = new BrowserWindow({
    width: 1000, height: 700, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  const messages = []
  window.webContents.on('console-message', (_event, details) => messages.push(details.message))
  try {
    await window.loadFile(join(__dirname, 'index.html'))
    const result = await window.webContents.executeJavaScript('window.readerLayoutResult')
    if (!result) throw new Error('Missing fixture result: ' + messages.join(' | '))
    process.stdout.write('READER_LAYOUT_RESULT:' + JSON.stringify(result) + '\\n')
    window.destroy()
    app.exit(0)
  } catch (error) {
    process.stderr.write(String(error))
    window.destroy()
    app.exit(1)
  }
})
`)
    const require = createRequire(import.meta.url)
    const executable = require('electron') as string
    const environment = { ...process.env }
    delete environment.ELECTRON_RUN_AS_NODE
    const args = [join(directory, 'main.cjs')]
    const { stdout } = await execute(requiresDisplay ? xvfb : executable, requiresDisplay ? ['-a', executable, ...args] : args, {
      env: environment,
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
    })
    const line = stdout.split('\n').find(value => value.startsWith('READER_LAYOUT_RESULT:'))
    expect(line).toBeDefined()
    const result = JSON.parse(line!.slice('READER_LAYOUT_RESULT:'.length))
    expect(result.duringRestore.height).toBeGreaterThan(100)
    expect(result.duringRestore.width).toBeGreaterThan(100)
    expect(result.duringRestore.scrollHeight).toBe(4000)
    expect(result.duringRestore.hostInert).toBe(true)
    expect(result.ready.hostInert).toBe(false)
    expect(result.duringRestore.height).toBe(result.ready.height)
    expect(result.duringRestore.width).toBe(result.ready.width)
    // Chromium snaps a half-pixel midpoint to the nearest physical pixel at 1×.
    const midpoint = (4000 - result.ready.height) / 2
    expect(Math.abs(result.ready.scrollTop - midpoint)).toBeLessThanOrEqual(0.5)
    expect(result.ready.scrollTop).toBe(result.duringRestore.scrollTop)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
