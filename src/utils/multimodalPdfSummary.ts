import { ASSET_ID_PATTERN, IMAGE_DATA_PATTERN, isParsedDocument, type ParsedDocument } from './doclingDocument'
import { findSummaryImages } from './markdownAssets'
import type { ParsedSummaryInput } from './parsedSummary'
import { hashVisualSource } from './visualSummary'
import {
  checkSummaryPdfImageBudget, countSummaryImageBytes, MAX_SUMMARY_PDF_PAGES,
  MULTIMODAL_PDF_JPEG_QUALITY, renderSummaryPdf,
} from './visualSummaryPdf'

export { MULTIMODAL_PDF_JPEG_QUALITY, MULTIMODAL_PDF_LONG_EDGE } from './visualSummaryPdf'
export const MULTIMODAL_PDF_PARSER_KEY = 'multimodal-pdf-v1'
export const MAX_CROPPED_SUMMARY_IMAGES = 60
export const MAX_CROPPED_SUMMARY_BYTES = 24 * 1024 * 1024

function readCachedMaterials(payload: string): ParsedDocument | null {
  try {
    const cached = JSON.parse(payload)
    const document: unknown = cached?.document
    if (cached?.parserKey !== MULTIMODAL_PDF_PARSER_KEY || !isParsedDocument(document)) return null
    const { items } = document
    if (!items.length || items.length % 2 !== 0 || items.length > MAX_SUMMARY_PDF_PAGES * 2) return null
    const valid = items.every((item, index) => {
      const page = Math.floor(index / 2)
      if (item.pages.length !== 1 || item.pages[0] !== page) return false
      if (index % 2 === 0) return item.kind === 'text' && item.images.length === 0
      const [image] = item.images
      return item.kind === 'picture' && item.images.length === 1 && image.page === page && Boolean(image.assetId)
    })
    return valid ? document : null
  } catch {
    return null
  }
}

export async function prepareMultimodalPdfSummary(
  source: { id: string; title: string }, base64: string, onProgress?: (label: string) => void, signal?: AbortSignal,
): Promise<ParsedSummaryInput> {
  const api = window.db.documentSummary
  const sourceHash = await hashVisualSource(base64)
  const input = { kind: 'paper' as const, sourceId: source.id, title: source.title, sourceHash, parserKey: MULTIMODAL_PDF_PARSER_KEY }
  signal?.throwIfAborted()
  const saved = await api.get(input.kind, input.sourceId, 'materials')
  signal?.throwIfAborted()
  const cached = saved?.sourceHash === sourceHash ? readCachedMaterials(saved.payload) : null
  if (cached) {
    let bytes = 0
    let complete = true
    for (const item of cached.items) {
      for (const image of item.images) {
        if (!image.assetId) {
          complete = false
          break
        }
        const data = await api.readAsset(image.assetId)
        signal?.throwIfAborted()
        if (!data || !IMAGE_DATA_PATTERN.test(data)) {
          complete = false
          break
        }
        bytes += countSummaryImageBytes(data)
        checkSummaryPdfImageBudget(bytes)
        image.data = data
      }
      if (!complete) break
    }
    if (complete) return { ...input, document: cached }
  }

  const pages = await renderSummaryPdf(base64, onProgress, { includeText: true, signal })
  signal?.throwIfAborted()
  if (!pages.length) throw new Error('没有可供模型阅读的原文页面')
  const document: ParsedDocument = { version: 1, warnings: [], items: [] }
  for (const { page, text, data } of pages) {
    const assetId = await api.saveAsset(input.kind, input.sourceId, data)
    signal?.throwIfAborted()
    if (!ASSET_ID_PATTERN.test(assetId)) throw new Error('整页原图保存失败：图片资产 ID 无效')
    const fields = { caption: '', pages: [page], regions: [] }
    document.items.push(
      { ...fields, kind: 'text', id: `text-${page + 1}`, text: text ?? '', images: [] },
      { ...fields, kind: 'picture', id: `picture-${page + 1}`, text: '', images: [{ page, assetId, data }] },
    )
  }
  const materials: ParsedDocument = {
    ...document,
    items: document.items.map(item => ({
      ...item,
      images: item.images.map(({ page, assetId }) => ({ page, assetId })),
    })),
  }
  await api.save({ kind: input.kind, sourceId: input.sourceId, slot: 'materials', sourceHash,
    payload: JSON.stringify({ parserKey: input.parserKey, document: materials }),
  })
  signal?.throwIfAborted()
  return { ...input, document }
}

type CropBox = [number, number, number, number]
type CropPage = (data: string, box: CropBox) => Promise<string>
const CROP_DESTINATION = /^crop:\/\/p(\d+)\?box=([^\s()]*)$/
const COORDINATES = /^(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/

async function cropPageImage(data: string, [x1, y1, x2, y2]: CropBox): Promise<string> {
  const image = new Image()
  image.src = data
  await image.decode()
  const { naturalWidth, naturalHeight } = image
  const x = Math.floor(x1 * naturalWidth / 1000)
  const y = Math.floor(y1 * naturalHeight / 1000)
  const width = Math.ceil(x2 * naturalWidth / 1000) - x
  const height = Math.ceil(y2 * naturalHeight / 1000) - y
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  try {
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法创建原图裁剪画布')
    context.drawImage(image, x, y, width, height, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', MULTIMODAL_PDF_JPEG_QUALITY)
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

export async function resolveCroppedSummaryAssets(
  content: string,
  pages: readonly string[],
  saveAsset: (data: string) => Promise<string>,
  pageAssetIds: readonly string[],
  cropFn: CropPage = cropPageImage,
  signal?: AbortSignal,
): Promise<{ content: string; assetIds: Set<string> }> {
  const assetIds = new Set<string>()
  const resolved = new Map<string, string>()
  let croppedCount = 0
  let croppedBytes = 0
  for (const image of findSummaryImages(content).reverse()) {
    signal?.throwIfAborted()
    const destination = image.destination ?? ''
    const match = CROP_DESTINATION.exec(destination)
    const syntax = content.slice(image.start, image.end)
    const suffix = `](${destination})`
    if (!match || !syntax.endsWith(suffix)) continue
    const [, pageToken, coordinates] = match
    const page = Number(pageToken) - 1
    if (page < 0 || page >= pages.length || !pages[page]) continue
    let assetId = resolved.get(destination) ?? pageAssetIds[page]
    const [x1, y1, x2, y2] = COORDINATES.exec(coordinates)?.slice(1).map(Number) ?? []
    if (!resolved.has(destination) && croppedCount < MAX_CROPPED_SUMMARY_IMAGES
      && x1 >= 0 && y1 >= 0 && x2 <= 1000 && y2 <= 1000 && x2 - x1 >= 30 && y2 - y1 >= 30) {
      const box: CropBox = [Math.max(0, x1 - 20), Math.max(0, y1 - 20), Math.min(1000, x2 + 20), Math.min(1000, y2 + 20)]
      try {
        const data = await cropFn(pages[page], box)
        signal?.throwIfAborted()
        const size = IMAGE_DATA_PATTERN.test(data) ? countSummaryImageBytes(data) : Number.POSITIVE_INFINITY
        if (croppedBytes + size <= MAX_CROPPED_SUMMARY_BYTES) {
          const cropped = await saveAsset(data)
          signal?.throwIfAborted()
          if (ASSET_ID_PATTERN.test(cropped)) {
            croppedCount += 1
            croppedBytes += size
            assetIds.add(cropped)
            assetId = cropped
          }
        }
      } catch {
        signal?.throwIfAborted()
        // Unavailable crops use the validated whole-page asset below.
      }
    }
    if (assetId && ASSET_ID_PATTERN.test(assetId)) {
      resolved.set(destination, assetId)
      const replacement = syntax.slice(0, -suffix.length) + `](asset:${assetId})`
      content = content.slice(0, image.start) + replacement + content.slice(image.end)
    }
  }
  return { content, assetIds }
}
