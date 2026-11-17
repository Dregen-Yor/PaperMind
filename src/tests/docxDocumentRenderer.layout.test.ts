// @vitest-environment node
import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { preflightDocx } from '../../electron/docxPreflight'
import { contentTypes, docx, documentXml, relationships, relationshipType } from './fixtures/docxPackage'

const execute = promisify(execFile)
const requiresDisplay = process.platform === 'linux' && !process.env.DISPLAY
const xvfb = '/usr/bin/xvfb-run'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGP8z8DAwMDAxAADgwkAAF0EAQ8nl0mAAAAAAElFTkSuQmCC', 'base64')
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const paragraph = (text: string, style = 'Body') => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
const drawing = `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="952500" cy="952500"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rImage"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
const cell = (text: string) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
const body = paragraph('Field Report', 'Heading1') + paragraph('A locally rendered Word document with styles, a table, an image and a link.')
  + drawing + `<w:tbl><w:tr>${cell('Dataset')}${cell('Result')}</w:tr><w:tr>${cell('Study A')}${cell('92.4%')}</w:tr><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Merged note</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
  + `<w:p><w:hyperlink r:id="rLink"><w:r><w:t>Project site</w:t></w:r></w:hyperlink></w:p>`
  + Array.from({ length: 12 }, (_, index) => paragraph(`Observation ${index + 1}`, 'Heading2')
    + paragraph(`Paragraph ${index + 1}. ${'The measured result stays readable while the reader changes type size and width. '.repeat(6)}`)
    + (index === 5 ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : '')).join('')
  + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>'
const source = docx({
  '[Content_Types].xml': contentTypes,
  'word/document.xml': documentXml(body),
  'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>
<w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body Text"/><w:pPr><w:spacing w:after="160"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style></w:styles>`,
  'word/media/image1.png': { data: png, method: 0 },
  'word/_rels/document.xml.rels': relationships(
    `<Relationship Id="rStyles" Type="${relationshipType('styles')}" Target="styles.xml"/>`,
    `<Relationship Id="rImage" Type="${relationshipType('image')}" Target="media/image1.png"/>`,
    `<Relationship Id="rLink" Type="${relationshipType('hyperlink')}" Target="https://example.org/project" TargetMode="External"/>`,
  ),
})

it.skipIf(requiresDisplay && !existsSync(xvfb))('renders a preflighted DOCX through the managed protocol under the application content security policy', async () => {
  await expect(preflightDocx(source)).resolves.toBeTruthy()
  // The page is served with exactly the policy the application ships.
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(readFileSync('index.html', 'utf8'))![1]
  const directory = await mkdtemp(join(tmpdir(), 'papermind-docx-layout-'))
  try {
    await execute(process.execPath, ['scripts/check-runtime.mjs', '--electron'])
    await build({
      configFile: false, publicDir: false, logLevel: 'silent',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') }, plugins: [vue()],
      build: { outDir: directory, emptyOutDir: false, lib: {
        entry: resolve('src/tests/fixtures/docxDocumentLayout.ts'), name: 'DocxLayoutFixture',
        formats: ['iife'], fileName: () => 'fixture.js', cssFileName: 'fixture',
      } },
    })
    await writeFile(join(directory, 'source.docx'), source)
    await writeFile(join(directory, 'index.html'), `<!doctype html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="./fixture.css"></head><body><div id="app"></div><script src="./fixture.js"></script></body></html>`)
    await writeFile(join(directory, 'main.cjs'), `
const { app, BrowserWindow, protocol } = require('electron')
const { join } = require('node:path')
const { readFileSync } = require('node:fs')
const { writeFile } = require('node:fs/promises')
app.setPath('userData', join(__dirname, 'user-data'))
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: 'papermind-document', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])
app.whenReady().then(async () => {
  app.dock?.hide()
  protocol.handle('papermind-document', request => new URL(request.url).pathname === '/source'
    ? new Response(readFileSync(join(__dirname, 'source.docx')), { headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' } })
    : new Response('Document not found', { status: 404 }))
  const window = new BrowserWindow({ width: 1100, height: 760, show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  const messages = []
  window.webContents.on('console-message', event => messages.push(event.message + ' line ' + event.lineNumber))
  try {
    await window.loadFile(join(__dirname, 'index.html'))
    const result = await window.webContents.executeJavaScript('window.docxLayoutResult')
    if (!result || result.error) throw new Error('Fixture failed: ' + JSON.stringify(result) + ' ' + messages.join(' | '))
    if (process.env.DOCX_SCREENSHOT_DIR) await writeFile(join(process.env.DOCX_SCREENSHOT_DIR, 'docx-desktop.png'), (await window.webContents.capturePage()).toPNG())
    result.resized = await window.webContents.executeJavaScript('window.docxResize()')
    window.setContentSize(390, 740)
    result.mobile = await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => resolve(window.docxMeasure())))')
    if (process.env.DOCX_SCREENSHOT_DIR) await writeFile(join(process.env.DOCX_SCREENSHOT_DIR, 'docx-mobile.png'), (await window.webContents.capturePage()).toPNG())
    result.disposed = await window.webContents.executeJavaScript('window.docxDispose()')
    process.stdout.write('DOCX_LAYOUT_RESULT:' + JSON.stringify(result) + '\\n')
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
    const line = stdout.split('\n').find(value => value.startsWith('DOCX_LAYOUT_RESULT:'))
    expect(line).toBeDefined()
    const result = JSON.parse(line!.slice('DOCX_LAYOUT_RESULT:'.length))
    expect(result.violations).toEqual([])
    expect(result.outline).toEqual([['Field Report', 1], ...Array.from({ length: 12 }, (_, index) => [`Observation ${index + 1}`, 2])])
    expect(result.image).toEqual({ width: 8, protocol: 'blob:' })
    expect(result.cells).toBe(5)
    // Merged cells keep their span through sanitization in a real engine.
    expect(result.mergedSpan).toBe(2)
    expect(result.lightDomChildren).toBe(0)
    expect(Number(result.headingWeight)).toBeGreaterThanOrEqual(600)
    expect(parseFloat(result.headingSize)).toBeGreaterThan(20)
    expect(result.desktop.pages).toBeGreaterThanOrEqual(2)
    // A4 page width survives on a wide window; a narrow one reflows the page, even at large type.
    expect(result.desktop.pageWidth).toBeGreaterThan(780)
    expect(result.desktop.pageWidth).toBeLessThan(810)
    expect(result.desktop.scrollWidth).toBeLessThanOrEqual(result.desktop.width)
    expect(result.mobile.viewportWidth).toBe(390)
    expect(result.mobile.scrollWidth).toBeLessThanOrEqual(result.mobile.width)
    expect(result.mobile.pageWidth).toBeLessThanOrEqual(390)
    expect(Math.abs(result.restoredDelta)).toBeLessThan(1)
    expect(result.saved).toMatchObject({ mode: 'flow', anchor: 'heading-observation-3' })
    expect(result.saved.scrollRatio).toBeGreaterThan(0)
    expect(result.results).toBe(1)
    expect(result.highlighted).toBe(true)
    expect(result.selected).toMatchObject({ text: expect.stringContaining('A locally rendered Word document'), location: { position: { mode: 'flow', anchor: expect.stringMatching(/^block-/) } } })
    expect(result.opened).toEqual(['https://example.org/project'])
    // Reading settings reflow the page: narrower measure, scaled type, looser leading.
    expect(result.resized.pageWidth).toBeLessThan(result.desktop.pageWidth)
    expect(parseFloat(result.resized.lineHeight)).toBeGreaterThan(parseFloat(result.bodyLineHeight) || 0)
    expect(result.disposed).toEqual({ children: 0, highlighted: false, violations: [] })
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30_000)
