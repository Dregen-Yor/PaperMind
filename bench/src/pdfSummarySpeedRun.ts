import { createCanvas, Image } from '@napi-rs/canvas'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { LLMProfile } from '../../src/stores/chat'
import { findSummaryImages } from '../../src/utils/markdownAssets'
import { createMarkdownParser } from '../../src/utils/markdownParser'
import { prepareMultimodalPdfSummary } from '../../src/utils/multimodalPdfSummary'
import { PARSED_SUMMARY_PROMPT_VERSION, requestParsedSummary } from '../../src/utils/parsedSummary'
import { prepareQuickSummary, QUICK_PROMPT_VERSION, type QuickSummaryMaterials } from '../../src/utils/pdfQuickSummary'
import { resolvePdfReferences } from '../../src/utils/pdfSummaryReferences'
import type { CatalogEntry } from '../../src/utils/pdfSummaryCatalog'
import { evidenceHref, parseEvidenceHref } from '../../src/utils/sourceRef'
import { countSummaryImageBytes } from '../../src/utils/visualSummaryPdf'
import { planPdfSections, requestParallelSummary } from './pdfSummarySpeed'

const documentId = 'bench-paper'
const model = 'deepseek-flash'

// Every run is cold. Assets are content-addressed, never persisted or rehydrated.
const documentSummary = {
  get: async () => null,
  save: async () => {},
  saveAsset: async (_kind: string, _id: string, data: string) =>
    createHash('sha256').update(data.slice(data.indexOf(',') + 1), 'base64').digest('hex'),
}

function counts(raw: unknown) {
  if (!raw || typeof raw !== 'object') return {}
  const fields = raw as Record<string, unknown>
  const names = ['elapsedMs', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'reasoning_tokens', 'prompt_cache_hit_tokens']
  return Object.fromEntries(names.filter(key => Number.isFinite(fields[key])).map(key => [key, fields[key]]))
}

// The provider controls this object. Keep numeric counters, never arbitrary response data.
function usage(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null
  const fields = raw as Record<string, unknown>
  return { ...counts(raw), ...counts(fields.completion_tokens_details),
    ...(Array.isArray(fields.bySection) ? { bySection: fields.bySection.map(counts) } : {}) }
}

// Count only source text, excluding title, prompt, JSON framing and caption metadata in every mode.
function quickPlan(materials: QuickSummaryMaterials) {
  const { excerpts } = JSON.parse(materials.text) as { excerpts: Array<{ page: number, text: string }> }
  const excerptBytes = excerpts.reduce((n, item) => n + Buffer.byteLength(item.text), 0)
  const groups = materials.groups.map(({ visual, formulas }) => ({ id: visual.id, formulas: formulas.map(o => o.id) }))
  const regions = materials.groups.flatMap(({ visual, formulas }) => [visual, ...formulas])
  const scanPages: number[] = []
  let plannedImageBytes = 0
  const crops = [...materials.images].flatMap(([id, data]) => {
    const bytes = countSummaryImageBytes(data)
    plannedImageBytes += bytes
    const region = regions.find(o => o.id === id)
    if (region) return [{ id, page: region.page + 1, bytes }]
    const scan = /^扫描页 (\d+)$/.exec(id)
    if (!scan) throw new Error('未知的速览图片类型')
    scanPages.push(Number(scan[1]))
    return []
  })
  return { promptVersion: QUICK_PROMPT_VERSION, pageGroups: [scanPages], textPageGroups: [excerpts.map(e => e.page)],
    plannedTextBytes: excerptBytes, plannedImageBytes, quick: { excerptBytes, groups, crops, scanPages } }
}

function references(content: string, objects: CatalogEntry[], embedded: Set<string>) {
  const ids = new Map(objects.map(o => [evidenceHref(documentId, o.page, o.box), o.id]))
  const sources = findSummaryImages(content, true).flatMap(ref => {
    const link = ref.link && ref.destination && parseEvidenceHref(ref.destination)
    if (!link || link.documentId !== documentId || link.startPage === undefined || !link.region) return []
    return [{ id: ids.get(ref.destination!), page: link.startPage + 1, box: link.region }]
  })
  const cited = new Set<string>()
  const duplicates = new Set<string>()
  for (const { id } of sources) {
    if (!id) continue
    if (cited.has(id)) duplicates.add(id)
    cited.add(id)
  }
  const math = { inline: 0, display: 0 }
  for (const token of createMarkdownParser().parse(content, {})) {
    if (token.type === 'display_math') math.display++
    for (const child of token.children ?? []) {
      if (child.type === 'math_inline') math.inline++
      if (child.type === 'math_inline_double') math.display++
    }
  }
  return { sources, unreferenced: objects.map(o => o.id).filter(id => !cited.has(id)),
    duplicateSources: [...duplicates], math,
    missingInlineImages: objects.filter(o => o.availability === 'inline' && !embedded.has(o.id)).map(o => o.id),
    unavailable: (content.match(/\[(?:图片|引用)不可用/g) ?? []).length }
}

// The desktop renderer expects window.db and canvas. Scope these shims to one
// CLI invocation and restore the host even if PDF extraction or the request fails.
function installCanvas() {
  const shim = { window: { db: { documentSummary } }, document: { createElement: () => createCanvas(1, 1) }, Image }
  const saved = Object.keys(shim).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, shim)
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

export async function runPdfSummarySpeed(args: string[]) {
  const { values } = parseArgs({ args, options: {
    pdf: { type: 'string' }, title: { type: 'string' }, mode: { type: 'string' },
    live: { type: 'boolean', default: false }, out: { type: 'string' },
  } })
  const { pdf, title, mode, live, out } = values
  if (!pdf || !title?.trim() || (mode !== 'baseline' && mode !== 'parallel' && mode !== 'quick')) throw new Error('参数无效')
  const apiKey = live ? process.env.BENCH_LLM_API_KEY ?? '' : ''
  if (live && !apiKey) throw new Error('缺少 BENCH_LLM_API_KEY')
  if (out !== undefined && (!out || existsSync(out))) throw new Error('请指定新的输出文件')
  const file = statSync(pdf)
  if (!file.isFile() || file.size > 256 * 1024 * 1024) throw new Error('PDF 文件无效或超过 256 MiB')
  const profile: LLMProfile = { id: 'bench', name: '', provider: 'openai', model, baseUrl: 'https://api.deepseek.com',
    apiKey, temperature: 0.7, maxTokens: 0, topK: 0, systemPrompt: '' }
  const restore = installCanvas()
  try {
    const start = performance.now()
    const bytes = readFileSync(pdf)
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex')
    const input = await prepareMultimodalPdfSummary({ id: documentId, title }, bytes.toString('base64'))
    if (!input.pdf) throw new Error('未能提取 PDF')
    const { objects, catalogHash } = input.pdf
    const pageImages = input.document.items.flatMap(item => item.images)
    const imageSizes = pageImages.map(image => countSummaryImageBytes(image.data!))
    const textSizes = input.document.items.filter(item => item.kind === 'text').map(item => Buffer.byteLength(item.text))
    const quick = mode === 'quick' ? await prepareQuickSummary(input) : undefined
    const all = imageSizes.map((_, i) => i)
    const sections = mode === 'parallel' ? planPdfSections(input) : [{ pages: all, textPages: all }]
    const requestPlan = quick ? quickPlan(quick) : {
      promptVersion: mode === 'baseline' ? PARSED_SUMMARY_PROMPT_VERSION : 'pdf-sections-v1',
      pageGroups: sections.map(s => s.pages.map(i => i + 1)),
      textPageGroups: sections.map(s => s.textPages.map(i => i + 1)),
      plannedTextBytes: sections.flatMap(s => s.textPages).reduce((n, i) => n + textSizes[i], 0),
      plannedImageBytes: sections.flatMap(s => s.pages).reduce((n, i) => n + imageSizes[i], 0),
    }
    const plannedRequests = requestPlan.pageGroups.length
    const plan = {
      schema: 'pdf-summary-speed-v1', live, mode, model, sourceSha256, parserKey: input.parserKey, catalogHash,
      pageCount: pageImages.length, textBytes: textSizes.reduce((n, size) => n + size, 0),
      imageBytes: imageSizes.reduce((n, size) => n + size, 0),
      ...requestPlan, plannedRequests, requestsSent: live ? plannedRequests : 0,
      objects: Object.fromEntries(['figure', 'table', 'formula'].map(k => [k, objects.filter(o => o.kind === k).length])),
    }
    const prepared = performance.now()
    const result = !live ? null : mode === 'parallel'
      ? await requestParallelSummary(input, profile)
      : await requestParsedSummary(input, profile, '', undefined, quick)
    const requested = performance.now()
    const resolved = result && await resolvePdfReferences(result.content, documentId, input.pdf, undefined, undefined, quick?.images)
    const finished = performance.now()
    const meta = {
      ...plan, prepareMs: Math.round(prepared - start), modelMs: Math.round(requested - prepared),
      renderMs: Math.round(finished - requested), totalMs: Math.round(finished - start),
      ...(result && resolved ? {
        usage: usage(result.usage), truncated: result.truncated, outputCharacters: result.content.length,
        images: resolved.objectAssets.map(({ id, assetId }) => ({ id, sha256: assetId })),
        ...references(resolved.content, objects, new Set(resolved.objectAssets.map(o => o.id))),
      } : {}),
    }
    if (out) {
      if (apiKey && resolved?.content.includes(apiKey)) throw new Error('输出包含敏感数据')
      const json = JSON.stringify({ ...meta, markdown: resolved?.content }, null, 2)
      writeFileSync(out, json + '\n', { flag: 'wx', mode: 0o600 })
    }
    return meta
  } finally {
    restore()
  }
}
