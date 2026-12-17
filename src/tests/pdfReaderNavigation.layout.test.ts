// @vitest-environment node
import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'

const execute = promisify(execFile)
const requiresDisplay = process.platform === 'linux' && !process.env.DISPLAY
const xvfb = '/usr/bin/xvfb-run'
function navigationPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R 10 0 R] /Count 4 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (let page = 1; page <= 4; page++) {
    const stream = `BT /F1 20 Tf 64 735 Td (Navigation page ${page}) Tj 0 -580 Td /F1 12 Tf (Evidence target on page ${page}) Tj ET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page * 2 + 3} 0 R >>`)
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  let pdf = '%PDF-1.7\n'
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  pdf += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  return pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
}

it.skipIf(requiresDisplay && !existsSync(xvfb))('navigates real PDF notes and evidence after revealing the mobile content pane', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'papermind-pdf-navigation-'))
  try {
    await execute(process.execPath, ['scripts/check-runtime.mjs', '--electron'])
    await build({
      configFile: false, publicDir: false, logLevel: 'silent',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') }, plugins: [vue()],
      build: {
        target: 'esnext', outDir: directory, emptyOutDir: false,
        lib: { entry: resolve('src/tests/fixtures/pdfReaderNavigationLayout.ts'), name: 'PdfNavigationFixture', formats: ['iife'], fileName: () => 'fixture.js', cssFileName: 'fixture' },
      },
    })
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="./fixture.css"></head><body><div id="app"></div><script src="./fixture.js"></script></body></html>')
    await copyFile('public/pdf.worker.min.mjs', join(directory, 'pdf.worker.min.mjs'))
    await writeFile(join(directory, 'navigation.pdf'), navigationPdf())
    await writeFile(join(directory, 'main.cjs'), `
const { app, BrowserWindow, protocol } = require('electron')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
app.setPath('userData', join(__dirname, 'user-data'))
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: 'papermind-document', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
app.whenReady().then(async () => {
  app.dock?.hide()
  protocol.handle('papermind-document', () => new Response(readFileSync(join(__dirname, 'navigation.pdf')), { headers: { 'Content-Type': 'application/pdf', 'Access-Control-Allow-Origin': '*' } }))
  // Give Chromium a visible surface in the private Xvfb display so smooth scroll animations advance.
  const window = new BrowserWindow({
    width: 390, height: 844, show: ${requiresDisplay},
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  const messages = []
  window.webContents.on('console-message', event => messages.push(event.message))
  try {
    await window.loadFile(join(__dirname, 'index.html'))
    const result = await window.webContents.executeJavaScript('window.pdfNavigationResult')
    if (!result) throw new Error('Missing fixture result: ' + messages.join(' | '))
    process.stdout.write('PDF_NAVIGATION_RESULT:' + JSON.stringify(result) + '\\n')
    window.destroy()
    app.exit(0)
  } catch (error) {
    process.stderr.write(String(error) + ' | ' + messages.join(' | '))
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
    const { stdout } = await execute(requiresDisplay ? xvfb : executable, requiresDisplay ? ['-a', executable, ...args] : args, { env: environment, timeout: 20000, maxBuffer: 1024 * 1024 })
    const line = stdout.split('\n').find(value => value.startsWith('PDF_NAVIGATION_RESULT:'))
    expect(line).toBeDefined()
    const result = JSON.parse(line!.slice('PDF_NAVIGATION_RESULT:'.length))
    expect(result.matches).toBe(8)
    expect(result.selected).toContain('第 3 页')
    expect(result.secondMatch.frameHeight).toBeGreaterThan(0)
    expect(Math.abs(result.secondMatch.centerOffset)).toBeLessThan(2)
    expect(result.hiddenBeforeNote).toBe(true)
    expect(result.hiddenBeforeCitation).toBe(true)
    expect(result.note.contentActive).toBe(true)
    expect(result.note.viewportHeight).toBeGreaterThan(100)
    expect(result.note.scrollTop).toBeGreaterThan(500)
    expect(result.note.frameHeight).toBeGreaterThan(0)
    expect(Math.abs(result.note.centerOffset)).toBeLessThan(2)
    expect(result.plain.frameHeight).toBe(0)
    // Existing mobile padding differs by 6px from PdfViewer's logical page top.
    expect(Math.abs(result.plain.pageTop)).toBeLessThan(10)
    expect(result.citation.contentActive).toBe(true)
    expect(result.citation.scrollTop).toBeGreaterThan(500)
    expect(result.citation.frameHeight).toBeGreaterThan(0)
    expect(Math.abs(result.citation.centerOffset)).toBeLessThan(2)
    expect(result.hiddenBeforeFigure).toBe(true)
    expect(result.figure.contentActive).toBe(true)
    expect(result.figure.scrollTop).toBeGreaterThan(500)
    expect(result.figure.frameHeight).toBeGreaterThan(80)
    expect(Math.abs(result.figure.centerOffset)).toBeLessThan(2)
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30000)
