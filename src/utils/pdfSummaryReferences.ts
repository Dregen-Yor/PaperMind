import { ASSET_ID_PATTERN, IMAGE_DATA_PATTERN, MAX_IMAGE_BYTES } from './doclingDocument'
import { findSummaryImages, replaceSummaryAssets } from './markdownAssets'
import { MAX_CROPPED_SUMMARY_BYTES, MAX_CROPPED_SUMMARY_IMAGES, type PdfSummaryContext } from './multimodalPdfSummary'
import { mentionKeys } from './pdfBlocks'
import { evidenceHref } from './sourceRef'
import { countSummaryImageBytes, renderPdfRegions } from './visualSummaryPdf'

type Entry = PdfSummaryContext['objects'][number]

/** Keep captions literal even when the source contains Markdown, math delimiters or links. */
function literal(value: string) {
  return value.replace(/\s+/g, ' ').trim().replace(/[&\\`*_\[\]<>!|$~]/g, c => '&#' + c.charCodeAt(0) + ';')
}

function conflicts(description: string, entry: Entry) {
  const pages = description.matchAll(/(?:\bp(?:age)?\.?\s*(\d+)\b|第\s*(\d+)\s*页)/gi)
  for (const match of pages) if (Number(match[1] ?? match[2]) !== entry.page + 1) return true
  const actual = entry.label && mentionKeys((entry.kind === 'formula' ? 'Eq. ' : '') + entry.label)[0]
  if (entry.kind === 'formula' && /^[（(]?\s*[A-Z]?\.?\s*\d+(?:\.\d+)*[a-z]?\s*[)）]?$/i.test(description.trim())) {
    return mentionKeys('Eq. ' + description.trim())[0] !== actual
  }
  return mentionKeys(description).some(key => key !== actual)
}

// A correct number and ID can still be placed after the wrong equation.
// Only challenge a direct display citation when a distinctive assignment
// occurs in a different numbered expression on that page. Never guess a new ID.
function assignments(text: string) {
  return [...text.matchAll(/\b([A-Za-z])\s*=\s*\\?([A-Za-z]{3,})\s*\(/g)].map(m => m[1] + '=' + m[2])
}

function formulaGuard(objects: Entry[]) {
  const matches = new Map<string, Set<string>>()
  for (const entry of objects) {
    if (entry.kind !== 'formula' || !entry.label || !entry.formulaText) continue
    for (const term of assignments(entry.formulaText)) {
      const key = entry.page + ':' + term
      const ids = matches.get(key) ?? new Set()
      ids.add(entry.id)
      matches.set(key, ids)
    }
  }
  return (entry: Entry, markdown: string, offset: number) => {
    if (entry.kind !== 'formula' || !entry.formulaText || !matches.size) return false
    const prefix = markdown.slice(Math.max(0, offset - 1500), offset).trimEnd().replace(/(?:对应|见|参见|即)$/, '').trimEnd()
    const open = prefix.endsWith('$$') ? '$$' : prefix.endsWith('\\]') ? '\\[' : null
    if (!open) return false
    const start = prefix.lastIndexOf(open, prefix.length - 4)
    if (start < 0) return false
    const terms = assignments(prefix.slice(start + 2, -2))
    const sources = terms.map(term => matches.get(entry.page + ':' + term))
    return !sources.some(ids => ids?.has(entry.id)) && sources.some(ids => ids?.size === 1)
  }
}

export function joinPdfContinuation(previous: string, delta: string) {
  if (!previous) return delta
  // A length stop can split any part of an object reference, including its opening bracket.
  const unfinished = /(?:!$|!?\[[^\[\]\r\n]*(?:\](?:\([^\s)]*)?)?$)/.test(previous)
  return previous + (unfinished ? '' : '\n\n') + delta
}

/** Resolve only the current document's catalog. Page IDs are never valid report images. */
export async function resolvePdfReferences(
  markdown: string, documentId: string, pdf: PdfSummaryContext, signal?: AbortSignal,
  previousAssets?: Array<{ id: string, assetId: string }>,
  quickImages?: ReadonlyMap<string, string>,
) {
  const entries = new Map(pdf.objects.map(entry => [entry.kind + ':' + entry.id, entry]))
  const wrongFormula = formulaGuard(pdf.objects)
  const targets = new Map<string, Entry>()
  const references = findSummaryImages(markdown, true).map(ref => {
    const entry = entries.get(ref.destination ?? '')
    if (!entry || entry.availability === 'unavailable' || conflicts(ref.description, entry)
      || wrongFormula(entry, markdown, ref.start)) return { ref }
    if (!ref.link && entry.availability === 'inline' && targets.size < MAX_CROPPED_SUMMARY_IMAGES) {
      targets.set(entry.id, entry)
    }
    return { ref, entry }
  })
  const assets = new Map<string, string>()
  const pageIds = new Set(pdf.pageAssetIds)
  let bytes = 0
  signal?.throwIfAborted()
  // Reuse only assets from a matching, explicitly continued report. A missing crop can be repainted.
  if (Array.isArray(previousAssets) && previousAssets.length <= MAX_CROPPED_SUMMARY_IMAGES) {
    for (const old of previousAssets) {
      if (!targets.has(old?.id) || !ASSET_ID_PATTERN.test(old.assetId) || pageIds.has(old.assetId)) continue
      const data = await window.db.documentSummary.readAsset(old.assetId, documentId).catch(() => null)
      signal?.throwIfAborted()
      if (!data || !IMAGE_DATA_PATTERN.test(data)) continue
      const size = countSummaryImageBytes(data)
      if (size > MAX_IMAGE_BYTES || size + bytes > MAX_CROPPED_SUMMARY_BYTES) continue
      bytes += size
      assets.set(old.id, old.assetId)
      targets.delete(old.id)
    }
  }
  if (targets.size) {
    const saveCrop = async (id: string, data: string) => {
      signal?.throwIfAborted()
      if (!targets.has(id) || !IMAGE_DATA_PATTERN.test(data)) return
      const size = countSummaryImageBytes(data)
      if (size > MAX_IMAGE_BYTES || size + bytes > MAX_CROPPED_SUMMARY_BYTES) return
      const assetId = await window.db.documentSummary.saveAsset('paper', documentId, data)
      signal?.throwIfAborted()
      if (!ASSET_ID_PATTERN.test(assetId) || pageIds.has(assetId)) return
      bytes += size
      assets.set(id, assetId)
    }
    if (quickImages) {
      // A quick report must show the same evidence that the model received.
      for (const id of targets.keys()) {
        const data = quickImages.get(id)
        if (data) await saveCrop(id, data)
        if (!assets.has(id)) throw new Error('速览图表无法保存，请重试')
      }
    } else {
      await renderPdfRegions(pdf.base64, [...targets.values()], saveCrop, signal).catch(() => {
        // A failed PDF reopen must not turn otherwise usable references into full-page images.
        signal?.throwIfAborted()
      })
    }
  }
  signal?.throwIfAborted()
  const parts: string[] = []
  let offset = 0
  for (const { ref, entry } of references) {
    parts.push(markdown.slice(offset, ref.start))
    offset = ref.end
    if (!entry) {
      parts.push(ref.link ? '[引用不可用]' : '[图片不可用：' + literal(ref.description || '未知图片') + ']')
      continue
    }
    const name = entry.label || { figure: '原图', table: '表格', formula: '公式' }[entry.kind]
    const link = '[' + literal(name) + ' · 第 ' + (entry.page + 1) + ' 页](' + evidenceHref(documentId, entry.page, entry.box) + ')'
    const assetId = !ref.link && assets.get(entry.id)
    if (assetId) {
      const caption = literal(entry.caption || ref.description || name)
      parts.push('![' + caption + '](asset:' + assetId + ')\n\n' + link)
    } else {
      parts.push(link)
    }
  }
  parts.push(markdown.slice(offset))
  const content = replaceSummaryAssets(parts.join(''), new Set(assets.values()))
  return { content, objectAssets: [...assets].map(([id, assetId]) => ({ id, assetId })) }
}
