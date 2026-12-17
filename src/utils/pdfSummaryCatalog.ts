import type { PdfObject, StructuredDocument } from '../types/pdfAnalysis'
import { ASSET_ID_PATTERN } from './doclingDocument'
import { validEvidenceRegion } from './sourceRef'

// Shared by the renderer and SQLite publication. Keep this module independent of PDF.js and the DOM.
export const MAX_INLINE_PAGE_FRACTION = 0.68
export const MAX_SUMMARY_PDF_PAGES = 120
export const MAX_CATALOG_PDF_PAGES = 10_000
export const MULTIMODAL_PDF_PARSER_KEY = 'structured-pdf-v4'
export const MAX_FORMULA_TEXT = 240
export const MAX_CROPPED_SUMMARY_IMAGES = 60
export const MAX_CROPPED_SUMMARY_BYTES = 24 * 1024 * 1024

export type CatalogEntry = Pick<PdfObject, 'id' | 'kind' | 'page' | 'box' | 'label' | 'caption' | 'availability' | 'reasons'> & {
  /** Flat PDF text for disambiguation only. It cannot reconstruct math layout. */
  formulaText?: string
  /** Unique pages whose body text unambiguously refers to this object. */
  mentionPages?: number[]
}

export interface PdfMaterials {
  parserKey: string
  pages: Array<{ page: number, text: string, assetId?: string }>
  objects: CatalogEntry[]
  warnings: string[]
}

export function buildPdfCatalog(structure: StructuredDocument): CatalogEntry[] {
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

export function catalogIdentity(sourceHash: string, materials: PdfMaterials) {
  return JSON.stringify([sourceHash, materials.parserKey, materials.objects])
}

export function validMaterials(input: unknown): input is PdfMaterials {
  if (!input || typeof input !== 'object') return false
  const value = input as PdfMaterials
  if (value.parserKey !== MULTIMODAL_PDF_PARSER_KEY || !Array.isArray(value.pages)
    || !value.pages.length || value.pages.length > MAX_CATALOG_PDF_PAGES
    || !value.pages.every((p, i) => p?.page === i && typeof p.text === 'string'
      && (p.assetId === undefined || (typeof p.assetId === 'string' && ASSET_ID_PATTERN.test(p.assetId))))
    || !Array.isArray(value.warnings) || !value.warnings.every(w => typeof w === 'string')
    || !Array.isArray(value.objects)) return false
  const ids = new Set<string>()
  return value.objects.every(item => {
    if (!item) return false
    const prefix = item.kind === 'figure' ? 'F' : item.kind === 'table' ? 'T' : item.kind === 'formula' ? 'E' : null
    if (!prefix || typeof item.id !== 'string' || !/^[FTE][1-9]\d*$/.test(item.id)
      || item.id[0] !== prefix || ids.has(item.id)) return false
    ids.add(item.id)
    return Number.isInteger(item.page) && item.page >= 0 && item.page < value.pages.length
      && validEvidenceRegion(item.box)
      && (item.label === undefined || typeof item.label === 'string')
      && (item.caption === undefined || typeof item.caption === 'string')
      && (item.formulaText === undefined || (item.kind === 'formula' && typeof item.formulaText === 'string'
        && item.formulaText.length <= MAX_FORMULA_TEXT))
      && ['inline', 'location-only', 'unavailable'].includes(item.availability)
      && Array.isArray(item.reasons) && item.reasons.every(r => typeof r === 'string')
      && (item.availability !== 'inline' || (item.kind !== 'formula' && !item.reasons.length
        && item.box.width * item.box.height <= MAX_INLINE_PAGE_FRACTION))
      && (item.mentionPages === undefined || (Array.isArray(item.mentionPages) && item.mentionPages.length <= value.pages.length
        && item.mentionPages.every(page => Number.isInteger(page) && page >= 0 && page < value.pages.length)))
  })
}

// Page digests guard against publishing a whole page as a figure. They are
// not links to durable assets. Older backups can still supply hydrated pages.
export function compactCatalog(materials: PdfMaterials) {
  return {
    ...materials,
    pages: materials.pages.map(({ page, assetId }) => ({ page, ...(assetId ? { digest: assetId } : {}) })),
  }
}

export function publicationCatalog(value: unknown): PdfMaterials | null {
  if (validMaterials(value)) return value
  const record = value as ReturnType<typeof compactCatalog>
  if (!Array.isArray(record?.pages) || record.pages.length > MAX_CATALOG_PDF_PAGES) return null
  const catalog = {
    ...record,
    pages: record.pages.map(p => ({ page: p?.page, text: '', ...(p?.digest !== undefined ? { assetId: p.digest } : {}) })),
  }
  return validMaterials(catalog) ? catalog : null
}
