import { IMAGE_DATA_PATTERN, type ParsedDocument } from './doclingDocument'
import type { PaperSummaryMode } from './paperAbstract'
import type { ParsedSummaryInput } from './parsedSummary'
import { ensurePdfAnalysis } from './pdfAnalysisService'
import {
  buildPdfCatalog, catalogIdentity, compactCatalog, MULTIMODAL_PDF_PARSER_KEY, validMaterials,
  type CatalogEntry, type PdfMaterials,
} from './pdfSummaryCatalog'
import { projectPdfText } from './pdfTextProjection'
import { hashVisualSource } from './visualSummary'
import { checkSummaryPdfImageBudget, countSummaryImageBytes, renderFullPdfImages } from './visualSummaryPdf'

export { MULTIMODAL_PDF_PARSER_KEY, MAX_CROPPED_SUMMARY_IMAGES, MAX_CROPPED_SUMMARY_BYTES } from './pdfSummaryCatalog'

export interface PdfSummaryContext {
  /** Used only for local high-resolution rendering. Never serialized into the model request. */
  base64: string
  fileHash?: string
  catalogHash: string
  pageAssetIds?: string[]
  objects: CatalogEntry[]
}

function hydrateTextOnly(materials: PdfMaterials): ParsedDocument {
  const document: ParsedDocument = { version: 1, warnings: materials.warnings, items: [] }
  for (const { page, text } of materials.pages) {
    document.items.push({
      kind: 'text', id: `text-${page + 1}`, text, caption: '', pages: [page], regions: [], images: [],
    })
  }
  return document
}

// The existing request adapter carries one full text and one image per page.
// Individual figures live exclusively in the separate, versioned catalog.
async function hydrateFullPages(materials: PdfMaterials, sourceId: string, signal?: AbortSignal, rendered?: string[]) {
  const document: ParsedDocument = { version: 1, warnings: materials.warnings, items: [] }
  let bytes = 0
  for (const { page, text, assetId } of materials.pages) {
    signal?.throwIfAborted()
    const data = rendered?.[page] ?? (assetId ? await window.db.documentSummary.readAsset(assetId, sourceId) : null)
    signal?.throwIfAborted()
    if (!data || !IMAGE_DATA_PATTERN.test(data) || !assetId) return null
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

// Match the main process asset identity without writing temporary page images.
async function pageDigest(id: string, data: string) {
  if (!IMAGE_DATA_PATTERN.test(data)) throw new Error('PDF 整页图片无效')
  const mime = data.slice(5, data.indexOf(';'))
  const prefix = new TextEncoder().encode(`paper\0${id}\0${mime}\0`)
  const pixels = atob(data.slice(data.indexOf(',') + 1))
  const bytes = new Uint8Array(prefix.length + pixels.length)
  bytes.set(prefix)
  for (let i = 0; i < pixels.length; i++) bytes[prefix.length + i] = pixels.charCodeAt(i)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

export async function prepareMultimodalPdfSummary(
  source: { id: string, title: string, sourceHash?: string },
  base64: string,
  onProgress?: (label: string) => void,
  signal?: AbortSignal,
  mode: PaperSummaryMode = 'full',
): Promise<ParsedSummaryInput> {
  const api = window.db.documentSummary
  // Keep the legacy Base64 digest for the outer summary record and old report checks.
  const sourceHash = await hashVisualSource(base64)
  const input = { kind: 'paper' as const, sourceId: source.id, title: source.title, sourceHash, parserKey: MULTIMODAL_PDF_PARSER_KEY }
  signal?.throwIfAborted()

  const analysis = await ensurePdfAnalysis({
    documentId: source.id,
    sourceHash: source.sourceHash,
    base64,
    signal,
    onProgress,
  })
  signal?.throwIfAborted()
  if (!analysis.pageCount) throw new Error('没有可供模型阅读的原文页面')

  const projection = projectPdfText(analysis)
  const objects = buildPdfCatalog(analysis.structure)

  let materials: PdfMaterials
  let document: ParsedDocument

  if (mode === 'quick') {
    materials = {
      parserKey: input.parserKey,
      pages: projection.pages.map((text, page) => ({ page, text })),
      objects,
      warnings: analysis.structure.warnings,
    }
    if (!validMaterials(materials)) throw new Error('PDF 页面或图表目录无效，请重新解析')
    document = hydrateTextOnly(materials)
  } else {
    const rendered = await renderFullPdfImages(base64, analysis.pageCount, onProgress, signal)
    signal?.throwIfAborted()
    if (!rendered.length) throw new Error('没有可供模型阅读的原文页面')
    materials = { parserKey: input.parserKey, pages: [], objects, warnings: analysis.structure.warnings }
    for (const { page, data } of rendered) {
      signal?.throwIfAborted()
      const assetId = await pageDigest(input.sourceId, data)
      materials.pages.push({ page, text: projection.pages[page] ?? '', assetId })
    }
    if (!validMaterials(materials)) throw new Error('PDF 页面或图表目录无效，请重新解析')
    const hydrated = await hydrateFullPages(materials, source.id, signal, rendered.map(p => p.data))
    if (!hydrated) throw new Error('PDF 整页图片无效')
    document = hydrated
  }

  await api.save({
    kind: input.kind,
    sourceId: input.sourceId,
    slot: 'materials',
    sourceHash,
    payload: JSON.stringify(compactCatalog(materials)),
  })
  const catalogHash = await hashVisualSource(catalogIdentity(sourceHash, materials))
  signal?.throwIfAborted()
  return {
    ...input,
    document,
    pdf: {
      base64,
      fileHash: source.sourceHash,
      catalogHash,
      objects: materials.objects,
      pageAssetIds: materials.pages.flatMap(p => p.assetId ? [p.assetId] : []),
    },
  }
}
