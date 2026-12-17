import type { OPS, PDFPageProxy, PageViewport } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { ParsedPdfDocument } from '../types/documentAnalysis'
import type { PdfBox, PdfGraphicElement, PdfLayoutPage } from '../types/pdfAnalysis'
import { PDF_EXTRACTION_VERSION } from '../types/pdfAnalysisCache'

export function pdfLayoutDocument(source: Pick<ParsedPdfDocument, 'documentId' | 'sourceHash' | 'hashInput'>,
  pages: PdfLayoutPage[]): ParsedPdfDocument {
  return { ...source, format: 'pdf', extractionVersion: PDF_EXTRACTION_VERSION, pages }
}

type TextContent = Awaited<ReturnType<PDFPageProxy['getTextContent']>>
type Structure = NonNullable<PdfLayoutPage['structure']>
type RenderTask = ReturnType<PDFPageProxy['render']>

// These limits bound extra layout evidence only. Never shorten the text or omit page images.
const MAX_TEXT_ITEMS = 4000
const MAX_GRAPHICS = 2000
const MAX_OPERATIONS = 100_000
const MAX_STRUCTURE_NODES = 1024

function clip(x: number, y: number, right: number, bottom: number): PdfBox | undefined {
  x = Math.max(0, x)
  y = Math.max(0, y)
  const width = Math.min(1, right) - x
  const height = Math.min(1, bottom) - y
  if (width > 0 && height > 0) return { x, y, width, height }
}

// Axis-aligned bounds of a transformed parallelogram, including rotated text and images.
function bounds(x: number, y: number, u: number, v: number, w: number, h: number) {
  if (![x, y, u, v, w, h].every(Number.isFinite)) return
  return clip(x + Math.min(0, u) + Math.min(0, w), y + Math.min(0, v) + Math.min(0, h),
    x + Math.max(0, u) + Math.max(0, w), y + Math.max(0, v) + Math.max(0, h))
}

function addText(layout: PdfLayoutPage, content: TextContent, warnings: Set<string>) {
  const { width, height, transform } = layout
  if (!transform) {
    warnings.add('text-incomplete')
    return
  }
  const [a, b, c, d, e, f] = transform
  const scale = Math.hypot(a, b)
  const tags: Array<string | undefined> = []
  for (const [i, item] of content.items.entries()) {
    if (layout.elements.length >= MAX_TEXT_ITEMS || i >= MAX_OPERATIONS) {
      warnings.add('layout-truncated')
      break
    }
    if (!('str' in item)) {
      if (item.type === 'endMarkedContent') tags.pop()
      else tags.push(item.id || tags.at(-1))
      continue
    }
    if (!item.str.trim()) continue
    const matrix = item.transform
    if (!matrix || matrix.length !== 6 || !matrix.every(Number.isFinite)) {
      warnings.add('text-incomplete')
      continue
    }
    const [m, n, p, q, tx, ty] = matrix
    const style = content.styles?.[item.fontName]
    // Some embedded fonts report two finite zeros, collapsing every line on the page.
    const usableMetrics = Number.isFinite(style?.ascent) && Number.isFinite(style?.descent)
      && style.ascent > style.descent
    const ascent = usableMetrics ? style.ascent : 0.8
    const descent = usableMetrics ? style.descent : -0.2
    // PDF.js text starts at the baseline. Use the font's vertical axis and advance
    // rather than a box extending down from that point in screen coordinates.
    const vertical = style?.vertical
    const advance = (vertical ? item.height : item.width) * scale
    const angle = Math.atan2(b * m + d * n, a * m + c * n) + (vertical ? Math.PI / 2 : 0)
    const fontSize = Math.hypot(a * p + c * q, b * p + d * q)
    const cos = Math.cos(angle), sin = Math.sin(angle)
    const x = a * tx + c * ty + e + sin * fontSize * ascent
    const y = b * tx + d * ty + f - cos * fontSize * ascent
    const size = (ascent - descent) * fontSize
    const box = bounds(x / width, y / height, cos * advance / width, sin * advance / height,
      -sin * size / width, cos * size / height)
    if (!box) {
      warnings.add('text-incomplete')
      continue
    }
    layout.elements.push({
      id: `p${layout.page + 1}-t${i}`, kind: 'text', box, text: item.str, matrix, fontSize,
      direction: item.dir, hasEOL: item.hasEOL, markedContentId: tags.at(-1),
    })
  }
  if (!layout.elements.length) warnings.add('text-unavailable')
}

function addImages(layout: PdfLayoutPage, coords: ArrayLike<number>, warnings: Set<string>) {
  // PDF.js records three corners per visible occurrence relative to the rounded canvas.
  const sx = Math.ceil(layout.width) / layout.width, sy = Math.ceil(layout.height) / layout.height
  if (coords.length % 6) warnings.add('graphics-incomplete')
  for (let i = 0; i + 5 < coords.length; i += 6) {
    if (i >= MAX_GRAPHICS * 6) {
      warnings.add('layout-truncated')
      break
    }
    const x = coords[i] * sx, y = coords[i + 1] * sy
    const u = coords[i + 4] * sx - x, v = coords[i + 5] * sy - y
    const w = coords[i + 2] * sx - x, h = coords[i + 3] * sy - y
    const box = bounds(x, y, u, v, w, h)
    if (!box) {
      warnings.add('graphics-incomplete')
      continue
    }
    layout.elements.push({ id: `p${layout.page + 1}-i${i / 6}`, kind: 'image', box, matrix: [u, v, w, h, x, y] })
  }
}

// In PDF.js 6.0.227 print rendering optimizes and coalesces operators, whereas
// getOperatorList() disables optimization. BBoxes index the *rendered* list.
// Keep this optional compatibility read local and verify its shape before use.
function renderedOperators(task: RenderTask | undefined, count: number) {
  const internal: unknown = task?._internalRenderTask
  if (!internal || typeof internal !== 'object' || !('operatorList' in internal)) return
  const list = internal.operatorList
  if (!list || typeof list !== 'object' || !('fnArray' in list) || !('argsArray' in list)) return
  const { fnArray, argsArray } = list
  if (Array.isArray(fnArray) && Array.isArray(argsArray) && fnArray.length === count && argsArray.length === count) {
    return { fnArray, argsArray }
  }
}

async function addPaint(
  layout: PdfLayoutPage, page: PDFPageProxy, ops: typeof OPS, warnings: Set<string>, render?: RenderTask,
) {
  const boxes = page.recordedBBoxes
  if (!boxes || !ops) {
    warnings.add('graphics-incomplete')
    return
  }
  if (boxes.length > MAX_OPERATIONS) {
    warnings.add('layout-truncated')
    return
  }
  const { fnArray, argsArray } = renderedOperators(render, boxes.length) ?? await page.getOperatorList({ intent: 'print' })
  // PDF.js can coalesce draw calls while rendering. Never join misaligned operations.
  if (boxes.length !== fnArray.length) {
    warnings.add('graphics-incomplete')
    return
  }
  const sx = Math.ceil(layout.width) / layout.width, sy = Math.ceil(layout.height) / layout.height
  const seen = new Set<string>()
  const images = layout.elements.filter((item): item is PdfGraphicElement => item.kind === 'image')
  const instances: number[] = []
  let count = images.length
  for (const [i, code] of fnArray.entries()) {
    if (code === ops.paintImageXObject || code === ops.paintInlineImageXObject) instances.push(i)
    if (code === ops.paintImageXObjectRepeat || code === ops.paintInlineImageXObjectGroup) warnings.add('graphics-incomplete')
    if (code !== ops.constructPath && code !== ops.rawFillPath) continue
    const op = code === ops.constructPath ? argsArray[i]?.[0] : ops.fill
    if (op === ops.endPath || boxes.isEmpty(i)) continue
    const box = clip(boxes.minX(i) * sx, boxes.minY(i) * sy, boxes.maxX(i) * sx, boxes.maxY(i) * sy)
    if (!box || box.width * box.height > 0.95) continue
    const paint: PdfGraphicElement['paint'] = op === ops.stroke || op === ops.closeStroke ? 'stroke'
      : op === ops.fill || op === ops.eoFill ? 'fill' : 'both'
    const key = [paint, box.x, box.y, box.width, box.height].join(',')
    if (seen.has(key)) continue
    if (count++ >= MAX_GRAPHICS) {
      warnings.add('layout-truncated')
      break
    }
    seen.add(key)
    layout.elements.push({ id: `p${layout.page + 1}-v${i}`, kind: 'path', operatorIndex: i, box, paint })
  }
  // Do not persist ephemeral PDF.js object names. Assign page-local IDs in draw order.
  if (instances.length !== images.length) return
  const resources = new Map<string, string>()
  for (const [index, image] of images.entries()) {
    const i = instances[index]
    image.operatorIndex = i
    const key = argsArray[i]?.[0]
    if (typeof key !== 'string') continue
    if (!resources.has(key)) resources.set(key, `p${layout.page + 1}-r${resources.size}`)
    image.resourceId = resources.get(key)
  }
}

async function nativeStructure(page: PDFPageProxy, warnings: Set<string>): Promise<Structure> {
  const root = await page.getStructTree?.()
  const result: Structure = []
  if (!root) return result
  const nodes = [root]
  let visited = 0
  for (const node of nodes) {
    const contentIds: string[] = []
    for (const child of node.children) {
      if (++visited > MAX_STRUCTURE_NODES) {
        warnings.add('structure-truncated')
        return result
      }
      if ('role' in child) nodes.push(child)
      else if (child.type === 'content') contentIds.push(child.id)
    }
    if (contentIds.length) result.push({ role: node.role, contentIds })
  }
  return result
}

/** Call after a print render with recordImages and recordOperations, or text-only when graphics recording is skipped. No browser globals. */
export async function extractPdfLayout(
  page: PDFPageProxy, pageIndex: number, text: TextContent, viewport: PageViewport, ops: typeof OPS, signal?: AbortSignal,
  render?: RenderTask, options?: { recordGraphics?: boolean; graphicsWarning?: string },
): Promise<PdfLayoutPage> {
  signal?.throwIfAborted()
  const layout: PdfLayoutPage = {
    page: pageIndex, width: viewport.width, height: viewport.height, rotation: viewport.rotation ?? 0,
    transform: viewport.transform, viewBox: viewport.viewBox, elements: [], warnings: [],
  }
  const warnings = new Set<string>()
  addText(layout, text, warnings)
  if (options?.recordGraphics === false) {
    warnings.add(options.graphicsWarning ?? 'graphics-budget-exceeded')
  } else {
    if (page.imageCoordinates) addImages(layout, page.imageCoordinates, warnings)
    else warnings.add('graphics-incomplete')
    try {
      await addPaint(layout, page, ops, warnings, render)
    } catch {
      warnings.add('graphics-incomplete')
    }
  }
  signal?.throwIfAborted()
  try {
    const structure = await nativeStructure(page, warnings)
    if (structure.length) layout.structure = structure
  } catch {
    warnings.add('structure-unavailable')
  }
  signal?.throwIfAborted()
  layout.warnings = [...warnings]
  return layout
}
