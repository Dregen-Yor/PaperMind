import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { getDocument, OPS, version } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PdfBox, PdfLayoutPage, PdfObject } from '../../src/types/pdfAnalysis'
import { extractPdfLayout, pdfLayoutDocument } from '../../src/utils/pdfLayout'
import { analyzePdfDocument } from '../../src/utils/pdfStructure'
import {
  applyPdfLayoutBudget, checkSummaryPdfImageBudget, countSummaryImageBytes, MAX_LAYOUT_ELEMENTS, MAX_SUMMARY_PDF_PAGES,
  MULTIMODAL_PDF_JPEG_QUALITY, MULTIMODAL_PDF_LONG_EDGE,
} from '../../src/utils/visualSummaryPdf'
import { evaluatePdf, replayBox, validateLabels, type PdfLabels } from './pdfAnalysisMetrics'
import { exampleLabels, examplePaper } from './pdfAnalysisFixture'

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const help = 'npm run bench:pdf -- (--smoke | --pdf FILE [--labels FILE]) [--out NEW.json] [--html NEW.html]'

function revision() {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  try {
    return { gitSha: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain') }
  } catch {
    return { gitSha: null, dirty: null }
  }
}

// No document text or model-supplied HTML is interpolated. All images originate from this run.
function overlay(pages: PdfLayoutPage[], images: string[], objects: PdfObject[], labels?: PdfLabels) {
  const layers = { text: '文字', image: '位图', path: '路径', raw: '原始框', padded: '旧版扩框及回退',
    truth: '标注', inline: '可插图', locate: '仅定位或不可用' }
  const controls = Object.entries(layers).map(([kind, title]) =>
    `<label><input id="${kind}" type="checkbox" ${['inline', 'locate'].includes(kind) ? 'checked' : ''}>${title}</label>`).join('')
  const rect = (kind: keyof typeof layers, box?: PdfBox) => box
    ? `<rect class="${kind}" x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" vector-effect="non-scaling-stroke"/>` : ''
  const sections = pages.map(({ page, elements, width, height }) => {
    const targets = labels?.pages.find(p => p.page === page)?.targets ?? []
    const items = objects.filter(o => o.page === page)
    const boxes = elements.map(e => rect(e.kind, e.box)).join('')
      + targets.map(t => rect('truth', t.box) + rect('raw', replayBox(t.crop, false, false))
        + rect('padded', replayBox(t.crop, true, true))).join('')
      + items.map(o => rect(o.availability === 'inline' ? 'inline' : 'locate', o.box)).join('')
    return `<h2>第 ${page + 1} 页 · ${elements.length} 个元素 · ${items.length} 个对象</h2>
      <article><img alt="第 ${page + 1} 页" width="${Math.ceil(width)}" height="${Math.ceil(height)}" loading="lazy" src="${images[page]}">
      <svg viewBox="0 0 1 1" preserveAspectRatio="none">${boxes}</svg></article>`
  })
  return `<!doctype html><html lang="zh"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
    <title>PaperMind · PDF 版面检查</title><style>
    body{font:15px system-ui;background:#eef0f3;color:#263443;margin:auto;max-width:980px}
    header{position:sticky;top:0;background:white;padding:14px;z-index:1}
    label{margin-right:12px;display:inline-block}h2{font-size:16px}
    article{position:relative}img{display:block;width:100%;height:auto}svg{position:absolute;inset:0;width:100%;height:100%}
    rect{fill:none;stroke-width:2}.locate,.truth{stroke-dasharray:6 3}.path,.text{stroke-width:1}
    ${Object.keys(layers).map((kind, i) => {
      const color = ['#0267be', '#764abc', '#b1468b', '#ac6500', '#e21e19', '#114234', '#008c58', '#b14c0a'][i]
      return `label:has(#${kind}){color:${color}}.${kind}{stroke:${color}}body:not(:has(#${kind}:checked)) .${kind}{display:none}`
    }).join('')}</style><body><header>${controls}</header>${sections.join('')}</body></html>`
}

async function main() {
  const { values } = parseArgs({ options: { smoke: { type: 'boolean' }, help: { type: 'boolean' },
    pdf: { type: 'string' }, labels: { type: 'string' }, out: { type: 'string' }, html: { type: 'string' } } })
  if (values.help) return console.log(help)
  if (values.smoke ? values.pdf !== undefined || values.labels !== undefined : !values.pdf) throw new Error(help)
  if (values.pdf && statSync(values.pdf).size > 256 * 1024 * 1024) throw new Error('PDF 超过 256 MiB')
  const data = values.pdf ? new Uint8Array(readFileSync(values.pdf)) : examplePaper()
  const sourceSha256 = sha256(data)
  const labels: PdfLabels | undefined = values.smoke ? exampleLabels(sourceSha256)
    : values.labels ? JSON.parse(readFileSync(values.labels, 'utf8')) : undefined
  const started = performance.now()
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  const task = getDocument({ data, verbosity: 0, standardFontDataUrl: root + '/standard_fonts/',
    cMapUrl: root + '/cmaps/', cMapPacked: true, wasmUrl: root + '/wasm/' })
  const pages: PdfLayoutPage[] = []
  const images: string[] = []
  let imageBytes = 0
  let remaining = MAX_LAYOUT_ELEMENTS
  try {
    const doc = await task.promise
    if (doc.numPages > MAX_SUMMARY_PDF_PAGES) throw new Error('PDF 超过摘要页数上限')
    if (labels !== undefined) validateLabels(labels, sourceSha256, doc.numPages)
    // Use PDF.js's own Node canvas implementation, without coupling the app to a Node backend.
    const factory = doc.canvasFactory as {
      create(w: number, h: number): { canvas: HTMLCanvasElement, context: CanvasRenderingContext2D }
      destroy(surface: object): void
    }
    for (let page = 0; page < doc.numPages; page++) {
      const source = await doc.getPage(page + 1)
      const original = source.getViewport({ scale: 1 })
      const viewport = source.getViewport({ scale: MULTIMODAL_PDF_LONG_EDGE / Math.max(original.width, original.height) })
      const surface = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height))
      try {
        const record = remaining > 0
        const text = await source.getTextContent({ includeMarkedContent: record })
        const render = source.render({ canvas: surface.canvas, canvasContext: surface.context, viewport,
          intent: 'print', recordImages: record, recordOperations: record })
        await render.promise
        const layout = record ? await extractPdfLayout(source, page, text, viewport, OPS, undefined, render)
          : { page, width: viewport.width, height: viewport.height, rotation: viewport.rotation, elements: [], warnings: [] }
        remaining = applyPdfLayoutBudget(layout, remaining)
        pages.push(layout)
        const jpeg = surface.canvas.toDataURL('image/jpeg', MULTIMODAL_PDF_JPEG_QUALITY)
        imageBytes += countSummaryImageBytes(jpeg)
        checkSummaryPdfImageBudget(imageBytes)
        if (values.html) images.push(jpeg)
      } finally {
        factory.destroy(surface)
        source.cleanup()
      }
    }
  } finally {
    await task.destroy()
  }
  const extracted = performance.now()
  const parsed = pdfLayoutDocument({ documentId: 'bench', sourceHash: sourceSha256, hashInput: 'bytes' }, pages)
  const analysis = analyzePdfDocument(parsed)
  const runtime = { extractionMs: extracted - started, analysisMs: performance.now() - extracted,
    maxRssKiB: process.resourceUsage().maxRSS, imageBytes }
  const result = {
    schema: 'pdf-analysis-v1', synthetic: !!values.smoke, sourceSha256, pdfjs: version, node: process.version,
    ...revision(), extractionVersion: parsed.extractionVersion, hashInput: parsed.hashInput, warnings: analysis.warnings,
    labelSha256: labels ? sha256(JSON.stringify(labels)) : null, runtime,
    pages: pages.map(({ page, elements, warnings }) => ({
      page, warnings, counts: Object.fromEntries(['text', 'image', 'path'].map(kind => [kind, elements.filter(e => e.kind === kind).length])),
    })),
    objects: analysis.objects.map(({ id, page, kind, box, reasons, availability }) => ({ id, page, kind, box, reasons, availability })),
    metrics: labels ? evaluatePdf(labels, analysis.objects) : null,
  }
  const json = JSON.stringify(result, null, 2) + '\n'
  const options = { flag: 'wx', mode: 0o600 }
  if (values.html) writeFileSync(values.html, overlay(pages, images, analysis.objects, labels), options)
  if (values.out) writeFileSync(values.out, json, options)
  process.stdout.write(json)
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'PDF 评测失败')
  process.exitCode = 1
})
