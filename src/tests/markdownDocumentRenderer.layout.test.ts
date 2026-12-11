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

it.skipIf(requiresDisplay && !existsSync(xvfb))('keeps Markdown overflow inside code/table at desktop and mobile widths and restores real heading geometry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'papermind-markdown-layout-'))
  try {
    await execute(process.execPath, ['scripts/check-runtime.mjs', '--electron'])
    await build({
      configFile: false, publicDir: false, logLevel: 'silent',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') }, plugins: [vue()],
      build: { outDir: directory, emptyOutDir: false, lib: {
        entry: resolve('src/tests/fixtures/markdownDocumentLayout.ts'), name: 'MarkdownLayoutFixture',
        formats: ['iife'], fileName: () => 'fixture.js', cssFileName: 'fixture',
      } },
    })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="./fixture.css"></head><body><div id="app"></div><script src="./fixture.js"></script></body></html>')
    await writeFile(join(directory, 'main.cjs'), `
const { app, BrowserWindow } = require('electron')
const { join } = require('node:path')
const { writeFile } = require('node:fs/promises')
app.setPath('userData', join(__dirname, 'user-data'))
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  app.dock?.hide()
  const window = new BrowserWindow({ width: 1000, height: 740, show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  const messages = []
  window.webContents.on('console-message', event => messages.push(event.message + ' line ' + event.lineNumber))
  try {
    await window.loadFile(join(__dirname, 'index.html'))
    const result = await window.webContents.executeJavaScript('window.markdownLayoutResult')
    if (!result) throw new Error('Missing fixture result: ' + messages.join(' | '))
    if (process.env.MARKDOWN_SCREENSHOT_DIR) await writeFile(join(process.env.MARKDOWN_SCREENSHOT_DIR, 'markdown-desktop.png'), (await window.webContents.capturePage()).toPNG())
    window.setContentSize(390, 740)
    result.mobile = await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => resolve(window.markdownMeasure())))')
    result.largeType = await window.webContents.executeJavaScript('window.markdownResize().then(result => new Promise(resolve => requestAnimationFrame(() => resolve(result))))')
    if (process.env.MARKDOWN_SCREENSHOT_DIR) await writeFile(join(process.env.MARKDOWN_SCREENSHOT_DIR, 'markdown-mobile.png'), (await window.webContents.capturePage()).toPNG())
    process.stdout.write('MARKDOWN_LAYOUT_RESULT:' + JSON.stringify(result) + '\\n')
    window.destroy()
    app.exit(0)
  } catch (error) {
    process.stderr.write(String(error))
    window.destroy()
    app.exit(1)
  }
})
`)
    const executable = createRequire(import.meta.url)('electron') as string
    const environment = { ...process.env }
    delete environment.ELECTRON_RUN_AS_NODE
    const args = [join(directory, 'main.cjs')]
    const { stdout } = await execute(requiresDisplay ? xvfb : executable, requiresDisplay ? ['-a', executable, ...args] : args, {
      env: environment, timeout: 20_000, maxBuffer: 1024 * 1024,
    })
    const line = stdout.split('\n').find(value => value.startsWith('MARKDOWN_LAYOUT_RESULT:'))
    expect(line).toBeDefined()
    const result = JSON.parse(line!.slice('MARKDOWN_LAYOUT_RESULT:'.length))
    for (const size of ['desktop', 'mobile', 'largeType']) {
      expect(result[size].scrollWidth).toBeLessThanOrEqual(result[size].width)
      expect(result[size].codeScrollWidth).toBeGreaterThan(result[size].codeWidth)
      expect(result[size].tableScrollWidth).toBeGreaterThan(result[size].tableWidth)
    }
    expect(result.mobile.viewportWidth).toBe(390)
    expect(result.desktop.articleWidth).toBeLessThan(900)
    expect(Math.abs(result.restoredDelta)).toBeLessThan(1)
    expect(result.saved).toMatchObject({ mode: 'flow', anchor: 'heading-observation-6' })
    expect(result.saved.scrollRatio).toBeGreaterThan(0)
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)
