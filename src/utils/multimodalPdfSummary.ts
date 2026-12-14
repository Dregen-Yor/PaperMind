import type { PdfLayoutPage, StructuredDocument } from '../types/pdfAnalysis'
import { ASSET_ID_PATTERN, IMAGE_DATA_PATTERN, type ParsedDocument } from './doclingDocument'
import type { ParsedSummaryInput } from './parsedSummary'
import { pdfLayoutDocument } from './pdfLayout'
import { analyzePdfDocument } from './pdfStructure'
import {
  catalogIdentity, MAX_FORMULA_TEXT, MULTIMODAL_PDF_PARSER_KEY, validMaterials, type CatalogEntry, type PdfMaterials,
} from './pdfSummaryCatalog'
import { hashVisualSource } from './visualSummary'
import { checkSummaryPdfImageBudget, countSummaryImageBytes, renderSummaryPdf } from './visualSummaryPdf'

export { MULTIMODAL_PDF_PARSER_KEY, MAX_CROPPED_SUMMARY_IMAGES, MAX_CROPPED_SUMMARY_BYTES } from './pdfSummaryCatalog'

export interface PdfSummaryContext {
  /** Used only for local high-resolution rendering. Never serialized into the model request. */
  base64: string
  catalogHash: string
  pageAssetIds?: string[]
  objects: CatalogEntry[]
}

function catalog(structure: StructuredDocument): CatalogEntry[] {
  const blocks = new Map(structure.blocks.map(block => [block.id, block.page]))
  const formulas = new Map<string, string>()
  for (const block of structure.blocks) {
    if (block.kind === 'formula' && block.objectId) {
      formulas.set(block.objectId, block.text.replace(/\s+/g, ' ').slice(0, MAX_FORMULA_TEXT))
    }
  }
  const mentions = new Map<string, Set<number>>()
  for (const { from, to, kind } of structure.links) {
    if (kind !== 'mentions') continue
    const page = blocks.get(from)
    if (page === undefined) continue
    const pages = mentions.get(to) ?? new Set<number>()
    pages.add(page)
    mentions.set(to, pages)
  }
  return structure.objects.map(({ id, kind, page, box, label, caption, availability, reasons }) => ({
    id, kind, page, box, label, caption, availability, reasons,
    ...(kind === 'formula' ? { formulaText: formulas.get(id) } : {}),
    ...(mentions.has(id) ? { mentionPages: [...mentions.get(id)!] } : {}),
  }))
}

function readCachedMaterials(payload: string): PdfMaterials | null {
  try {
    const cached = JSON.parse(payload)
    return validMaterials(cached) ? cached : null
  } catch { return null }
}

// The existing request adapter carries one full text and one image per page.
// Individual figures live exclusively in the separate, versioned catalog.
async function hydrate(materials: PdfMaterials, sourceId: string, signal?: AbortSignal, rendered?: string[]) {
  const document: ParsedDocument = { version: 1, warnings: materials.warnings, items: [] }
  let bytes = 0
  for (const { page, text, assetId } of materials.pages) {
    signal?.throwIfAborted()
    const data = rendered?.[page] ?? await window.db.documentSummary.readAsset(assetId, sourceId)
    signal?.throwIfAborted()
    if (!data || !IMAGE_DATA_PATTERN.test(data)) return null
    bytes += countSummaryImageBytes(data)
    checkSummaryPdfImageBudget(bytes)
    const fields = { caption: '', pages: [page], regions: [] }
    document.items.push(
      { ...fields, kind: 'text', id: `text-${page + 1}`, text, images: [] },
      { ...fields, kind: 'picture', id: `picture-${page + 1}`, text: '', images: [{ page, assetId, data }] },
    )
  }
  return document
}

export async function prepareMultimodalPdfSummary(
  source: { id: string, title: string }, base64: string, onProgress?: (label: string) => void, signal?: AbortSignal,
): Promise<ParsedSummaryInput> {
  const api = window.db.documentSummary
  // Keep the legacy Base64 digest for the outer summary record and old report checks.
  const sourceHash = await hashVisualSource(base64)
  const input = { kind: 'paper' as const, sourceId: source.id, title: source.title, sourceHash, parserKey: MULTIMODAL_PDF_PARSER_KEY }
  signal?.throwIfAborted()
  const saved = await api.get(input.kind, input.sourceId, 'materials')
  signal?.throwIfAborted()
  let materials = saved?.sourceHash === sourceHash ? readCachedMaterials(saved.payload) : null
  let document = materials && await hydrate(materials, source.id, signal)
  if (!materials || !document) {
    const pages = await renderSummaryPdf(base64, onProgress, { includeText: true, includeLayout: true, signal })
    signal?.throwIfAborted()
    if (!pages.length) throw new Error('没有可供模型阅读的原文页面')
    onProgress?.('正在识别正文、图表、图注与公式…')
    const layouts = pages.map(({ page, width, height, layout }): PdfLayoutPage =>
      layout ?? { page, width, height, rotation: 0, elements: [], warnings: ['未取得页面布局'] })
    const parsed = pdfLayoutDocument({ documentId: source.id, sourceHash, hashInput: 'base64' }, layouts)
    const structure = analyzePdfDocument(parsed)
    materials = { parserKey: input.parserKey, pages: [], objects: catalog(structure), warnings: structure.warnings }
    for (const { page, text, data } of pages) {
      signal?.throwIfAborted()
      const assetId = await api.saveAsset(input.kind, input.sourceId, data)
      if (!ASSET_ID_PATTERN.test(assetId)) throw new Error('整页原图保存失败：图片资产 ID 无效')
      materials.pages.push({ page, text: text ?? '', assetId })
    }
    if (!validMaterials(materials)) throw new Error('PDF 页面或图表目录无效，请重新解析')
    document = await hydrate(materials, source.id, signal, pages.map(p => p.data))
    if (!document) throw new Error('PDF 整页图片无效')
    await api.save({ kind: input.kind, sourceId: input.sourceId, slot: 'materials', sourceHash, payload: JSON.stringify(materials) })
  }
  const catalogHash = await hashVisualSource(catalogIdentity(sourceHash, materials))
  signal?.throwIfAborted()
  return { ...input, document, pdf: {
    base64, catalogHash, objects: materials.objects, pageAssetIds: materials.pages.map(p => p.assetId),
  } }
}
