import type { PdfContentBlock, PdfObject, StructuredDocument } from '../types/pdfAnalysis'
import {
  PDF_EXTRACTION_VERSION, PDF_STRUCTURE_VERSION, type PdfAnalysis,
} from '../types/pdfAnalysisCache'
import { MAX_INLINE_PAGE_FRACTION } from './pdfSummaryCatalog'
import type { PdfOutlineEntry } from './pdfOutline'
import { validEvidenceRegion } from './sourceRef'

const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9:_-]{1,200}$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const MAX_PAGE_COUNT = 10_000
const MAX_BLOCKS = 200_000
const MAX_OBJECTS = 50_000
const MAX_LINKS = 200_000
const MAX_WARNINGS = 20_000
const MAX_OUTLINE_ENTRIES = 10_000
const MAX_OUTLINE_DEPTH = 32
const MAX_STRING_LENGTH = 2_000_000
const MAX_SHORT_STRING = 4_000
const MAX_SERIALIZED_BYTES = 64 * 1024 * 1024

const BLOCK_KINDS = new Set<PdfContentBlock['kind']>([
  'heading', 'paragraph', 'caption', 'formula', 'header', 'footer', 'table', 'figure',
])
const OBJECT_KINDS = new Set<PdfObject['kind']>(['figure', 'table', 'formula'])
const AVAILABILITIES = new Set<PdfObject['availability']>(['inline', 'location-only', 'unavailable'])
const LINK_KINDS = new Set<StructuredDocument['links'][number]['kind']>(['mentions', 'caption', 'contains'])

function isBoundedString(value: unknown, maxLength: number, allowEmpty = true): value is string {
  return typeof value === 'string' && value.length <= maxLength && (allowEmpty || value.length > 0)
}

function validateOutlineEntries(
  entries: unknown,
  pageCount: number,
  depth: number,
  state: { count: number },
): entries is PdfOutlineEntry[] {
  if (!Array.isArray(entries) || depth > MAX_OUTLINE_DEPTH) return false
  for (const item of entries) {
    if (++state.count > MAX_OUTLINE_ENTRIES) return false
    if (!item || typeof item !== 'object') return false
    const entry = item as PdfOutlineEntry
    if (!isBoundedString(entry.id, 256, false)) return false
    if (!isBoundedString(entry.title, MAX_SHORT_STRING, false)) return false
    if (entry.page !== null && (!Number.isInteger(entry.page) || entry.page < 0 || entry.page >= pageCount)) {
      return false
    }
    if (!validateOutlineEntries(entry.children, pageCount, depth + 1, state)) return false
  }
  return true
}

export function validateStructuredDocument(
  value: unknown,
  pageCount: number,
): value is StructuredDocument {
  if (!value || typeof value !== 'object') return false
  const structure = value as StructuredDocument
  if (!Array.isArray(structure.blocks) || structure.blocks.length > MAX_BLOCKS) return false
  if (!Array.isArray(structure.objects) || structure.objects.length > MAX_OBJECTS) return false
  if (!Array.isArray(structure.links) || structure.links.length > MAX_LINKS) return false
  if (!Array.isArray(structure.warnings) || structure.warnings.length > MAX_WARNINGS) return false
  if (!structure.warnings.every(w => isBoundedString(w, MAX_SHORT_STRING, false))) return false

  const blocksById = new Map<string, PdfContentBlock>()
  const objectIds = new Set<string>()
  const blocks: PdfContentBlock[] = []
  const seenTextBlockMemberIds = new Set<string>()
  const seenVisualBlockMemberIds = new Set<string>()
  const seenTextRunIds = new Set<string>()
  let prevPage = -1

  for (const raw of structure.blocks) {
    if (!raw || typeof raw !== 'object') return false
    const block = raw as PdfContentBlock
    if (!isBoundedString(block.id, 128, false) || blocksById.has(block.id)) return false
    if (!Number.isInteger(block.page) || block.page < 0 || block.page >= pageCount) return false
    if (block.page < prevPage) return false
    prevPage = block.page
    if (!validEvidenceRegion(block.box)) return false
    if (!BLOCK_KINDS.has(block.kind)) return false
    if (!isBoundedString(block.text, MAX_STRING_LENGTH, true)) return false
    if (!Array.isArray(block.memberIds) || !block.memberIds.every(id => isBoundedString(id, 128, false))) return false
    // Enforce exclusive text-run ownership within and across physical blocks while allowing
    // overlapping figure/table objects to share graphic element IDs.
    const isVisualBlock = block.kind === 'figure' || block.kind === 'table'
    const blockLocalIds = new Set<string>()
    for (const memberId of block.memberIds) {
      if (blockLocalIds.has(memberId)) return false
      blockLocalIds.add(memberId)
      const isExplicitTextRun = /-t\d+$/.test(memberId)
      if (isExplicitTextRun) {
        if (seenTextRunIds.has(memberId)) return false
        seenTextRunIds.add(memberId)
      }
      if (!isVisualBlock) {
        if (seenTextBlockMemberIds.has(memberId) || seenVisualBlockMemberIds.has(memberId)) return false
        seenTextBlockMemberIds.add(memberId)
      } else {
        if (seenTextBlockMemberIds.has(memberId)) return false
        seenVisualBlockMemberIds.add(memberId)
      }
    }
    if (block.objectId !== undefined && !isBoundedString(block.objectId, 128, false)) return false
    if (block.paragraphId !== undefined
      && (block.kind !== 'paragraph' || !isBoundedString(block.paragraphId, 128, false) || !/^P[1-9]\d*$/.test(block.paragraphId))) {
      return false
    }
    blocksById.set(block.id, block)
    blocks.push(block)
  }

  for (const raw of structure.objects) {
    if (!raw || typeof raw !== 'object') return false
    const object = raw as PdfObject
    if (!OBJECT_KINDS.has(object.kind)) return false
    const prefix = object.kind === 'figure' ? 'F' : object.kind === 'table' ? 'T' : 'E'
    if (!isBoundedString(object.id, 128, false) || !/^[FTE][1-9]\d*$/.test(object.id)
      || object.id[0] !== prefix || objectIds.has(object.id)) return false
    if (!Number.isInteger(object.page) || object.page < 0 || object.page >= pageCount) return false
    if (!validEvidenceRegion(object.box)) return false
    if (object.label !== undefined && !isBoundedString(object.label, MAX_SHORT_STRING, true)) return false
    if (object.caption !== undefined && !isBoundedString(object.caption, MAX_STRING_LENGTH, true)) return false
    if (object.captionBlockId !== undefined) {
      const captionBlock = isBoundedString(object.captionBlockId, 128, false)
        ? blocksById.get(object.captionBlockId)
        : undefined
      if (!captionBlock || captionBlock.kind !== 'caption' || captionBlock.page !== object.page) return false
    }
    if (!Array.isArray(object.memberIds) || !object.memberIds.every(id => isBoundedString(id, 128, false))) return false
    if (!AVAILABILITIES.has(object.availability)) return false
    if (!Array.isArray(object.reasons) || !object.reasons.every(reason => isBoundedString(reason, MAX_SHORT_STRING, false))) {
      return false
    }
    if (object.availability === 'inline'
      && (object.kind === 'formula' || object.reasons.length > 0 || object.box.width * object.box.height > MAX_INLINE_PAGE_FRACTION)) {
      return false
    }
    objectIds.add(object.id)
  }

  for (const block of blocks) {
    if (block.objectId !== undefined && !objectIds.has(block.objectId)) return false
  }

  for (const raw of structure.links) {
    if (!raw || typeof raw !== 'object') return false
    const link = raw as StructuredDocument['links'][number]
    if (!LINK_KINDS.has(link.kind)) return false
    if (!isBoundedString(link.from, 128, false) || !blocksById.has(link.from)) return false
    if (!isBoundedString(link.to, 128, false) || !objectIds.has(link.to)) return false
  }

  return true
}

export function isSupportedPdfAnalysisVersion(
  extractionVersion: unknown,
  structureVersion: unknown,
): boolean {
  return extractionVersion === PDF_EXTRACTION_VERSION && structureVersion === PDF_STRUCTURE_VERSION
}

export function validatePdfAnalysis(
  value: unknown,
  expected?: { documentId?: string; sourceHash?: string },
): asserts value is PdfAnalysis {
  if (!value || typeof value !== 'object') throw new Error('文档结构化解析结果无效')
  const analysis = value as PdfAnalysis
  if (typeof analysis.documentId !== 'string' || !DOCUMENT_ID_PATTERN.test(analysis.documentId)) {
    throw new Error('文档结构化解析的文档 ID 无效')
  }
  if (expected?.documentId !== undefined && analysis.documentId !== expected.documentId) {
    throw new Error('文档结构化解析的文档 ID 不匹配')
  }
  if (typeof analysis.sourceHash !== 'string' || !SHA256_PATTERN.test(analysis.sourceHash)) {
    throw new Error('文档结构化解析的来源哈希无效')
  }
  if (expected?.sourceHash !== undefined && analysis.sourceHash !== expected.sourceHash) {
    throw new Error('文档结构化解析的来源版本已过期')
  }
  if (!isSupportedPdfAnalysisVersion(analysis.extractionVersion, analysis.structureVersion)) {
    throw new Error('文档结构化解析版本不受支持')
  }
  if (!Number.isInteger(analysis.pageCount) || analysis.pageCount <= 0 || analysis.pageCount > MAX_PAGE_COUNT) {
    throw new Error('文档结构化解析的页数无效')
  }
  if (!validateOutlineEntries(analysis.outline, analysis.pageCount, 0, { count: 0 })) {
    throw new Error('文档结构化解析的目录无效')
  }
  if (!validateStructuredDocument(analysis.structure, analysis.pageCount)) {
    throw new Error('文档结构化解析内容无效')
  }
  const encoder = new TextEncoder()
  const serializedBytes = encoder.encode(JSON.stringify(analysis.structure)).byteLength
    + encoder.encode(JSON.stringify(analysis.outline)).byteLength
  if (serializedBytes > MAX_SERIALIZED_BYTES) {
    throw new Error('文档结构化解析体积超过限制')
  }
}

export function isValidPdfAnalysis(
  value: unknown,
  expected?: { documentId?: string; sourceHash?: string },
): value is PdfAnalysis {
  try {
    validatePdfAnalysis(value, expected)
    return true
  } catch {
    return false
  }
}
