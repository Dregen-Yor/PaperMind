import { validateDocumentId } from './documentValidation'

/** 结构化来源：芯片文案 + 跳转所需的论文与页区间（#1）。 */
export interface SourceRef {
  label: string
  documentId?: string
  startPage?: number
  endPage?: number
  region?: EvidenceRegion
  quote?: string
}

export interface EvidenceRegion { x: number; y: number; width: number; height: number }
const MAX_EVIDENCE_QUOTE = 2048

export function validEvidenceRegion(value: unknown): value is EvidenceRegion {
  if (!value || typeof value !== 'object') return false
  const { x, y, width, height } = value as EvidenceRegion
  return [x, y, width, height].every(Number.isFinite) && x >= 0 && y >= 0 && width > 0 && height > 0
    && x + width <= 1.00001 && y + height <= 1.00001
}

export function evidenceHref(documentId: string, page: number, region?: EvidenceRegion, quote = '', endPage = page): string {
  const base = `paper-source:${encodeURIComponent(documentId)}:${page}${Number.isSafeInteger(endPage) && endPage > page ? `-${endPage}` : ''}`
  if (!validEvidenceRegion(region) && !quote) return base
  const box = validEvidenceRegion(region) ? [region.x, region.y, region.width, region.height].map(n => Number(n.toFixed(4))).join(',') : '-'
  // Markdown destinations treat parentheses as syntax, but encodeURIComponent leaves them bare.
  const encodedQuote = encodeURIComponent(quote.slice(0, MAX_EVIDENCE_QUOTE))
    .replace(/[()]/g, character => character === '(' ? '%28' : '%29')
  return `${base}:${box}:${encodedQuote}`
}

export function parseEvidenceHref(href: string): Pick<SourceRef, 'documentId' | 'startPage' | 'endPage' | 'region' | 'quote'> | null {
  const match = /^paper-source:([^:]+):(\d+(?:-\d+)?)(?::([\d.,-]+):([^:]*))?$/.exec(href)
  if (!match) return null
  try {
    const documentId = decodeURIComponent(match[1])
    const [page, endPage = page] = match[2].split('-').map(Number)
    if (!documentId || !Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(endPage) || endPage < page) return null
    const values = match[3]?.split(',').map(Number)
    const region = values?.length === 4 ? { x: values[0], y: values[1], width: values[2], height: values[3] } : undefined
    if (match[3] && match[3] !== '-' && !validEvidenceRegion(region)) return null
    const quote = match[4] ? decodeURIComponent(match[4]) : ''
    if (quote.length > MAX_EVIDENCE_QUOTE || /[\u0000-\u001f]/.test(quote)) return null
    return { documentId, startPage: page, endPage, ...(region ? { region } : {}), ...(quote ? { quote } : {}) }
  } catch { return null }
}

export function sourceRouteQuery(ref: SourceRef): Record<string, string> {
  const query: Record<string, string> = { page: String((ref.startPage ?? 0) + 1) }
  if (Number.isSafeInteger(ref.endPage) && ref.endPage! > (ref.startPage ?? 0)) query.endPage = String(ref.endPage! + 1)
  if (validEvidenceRegion(ref.region)) query.region = [ref.region.x, ref.region.y, ref.region.width, ref.region.height].join(',')
  if (ref.quote) query.quote = ref.quote
  return query
}

export function sourceFromRouteQuery(documentId: string, query: Record<string, unknown>): SourceRef | null {
  const page = typeof query.page === 'string' ? Number(query.page) : NaN
  if (!Number.isSafeInteger(page) || page < 1) return null
  const ref: SourceRef = { label: `p${page}`, documentId, startPage: page - 1, endPage: page - 1 }
  const endPage = typeof query.endPage === 'string' ? Number(query.endPage) : page
  if (Number.isSafeInteger(endPage) && endPage >= page) ref.endPage = endPage - 1
  if (typeof query.region === 'string') {
    const values = query.region.split(',').map(Number)
    const region = values.length === 4 ? { x: values[0], y: values[1], width: values[2], height: values[3] } : undefined
    if (validEvidenceRegion(region)) ref.region = region
  }
  if (typeof query.quote === 'string' && query.quote.length <= MAX_EVIDENCE_QUOTE && !/[\u0000-\u001f]/.test(query.quote)) ref.quote = query.quote
  return ref
}

/** 把持久化的 sources 归一为 SourceRef[]：兼容旧的字符串数组与脏数据（#1）。 */
export function normalizeSourceList(raw: unknown): SourceRef[] {
  if (!Array.isArray(raw)) return []
  const refs: SourceRef[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item) refs.push({ label: item })
      continue
    }
    if (item && typeof item === 'object' && typeof (item as any).label === 'string' && (item as any).label) {
      const { label, startPage, endPage, region, quote } = item as any
      // Messages saved before the document domain used `paperId`.
      const documentId = typeof (item as any).documentId === 'string' ? (item as any).documentId : (item as any).paperId
      refs.push({
        label,
        ...(typeof documentId === 'string' ? { documentId } : {}),
        ...(typeof startPage === 'number' ? { startPage } : {}),
        ...(typeof endPage === 'number' ? { endPage } : {}),
        ...(validEvidenceRegion(region) ? { region } : {}),
        ...(typeof quote === 'string' && quote.length <= MAX_EVIDENCE_QUOTE && !/[\u0000-\u001f]/.test(quote) ? { quote } : {}),
      })
    }
  }
  return dedupeSourceRefs(refs)
}

/** 芯片是否可跳页。 */
export function isJumpable(ref: SourceRef): boolean {
  return typeof ref.documentId === 'string' && typeof ref.startPage === 'number'
}

export function dedupeSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const unique = new Map<string, { label: string, ref: SourceRef }>()
  const jumpableByLabel = new Map<string, { key: string, ref: SourceRef }[]>()
  for (const ref of refs) {
    const label = ref.label.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
    const key = JSON.stringify([label, ref.documentId, String(ref.startPage), String(ref.endPage)])
    if (unique.has(key)) continue
    unique.set(key, { label, ref })
    if (isJumpable(ref)) {
      const matches = jumpableByLabel.get(label) ?? []
      matches.push({ key, ref })
      jumpableByLabel.set(label, matches)
    }
  }

  const deduped = new Map<string, SourceRef>()
  for (const [key, { label, ref }] of unique) {
    // An older source with missing location fields can use a uniquely matching destination.
    const matches = isJumpable(ref) ? [] : jumpableByLabel.get(label)?.filter(({ ref: candidate }) => (
      (ref.documentId === undefined || ref.documentId === candidate.documentId)
      && (ref.startPage === undefined || ref.startPage === candidate.startPage)
      && (ref.endPage === undefined || ref.endPage === candidate.endPage)
    ))
    const match = matches?.length === 1 ? matches[0] : undefined
    deduped.set(match?.key ?? key, match?.ref ?? ref)
  }
  return [...deduped.values()]
}

/** Normalize structured legacy references without editing free-form text or unrelated keys. */
export function normalizeLegacyDocumentReferences(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeLegacyDocumentReferences)
  if (!value || typeof value !== 'object') return value
  const input = value as Record<string, unknown>
  const entries: Array<[string, unknown]> = []
  for (const [key, child] of Object.entries(input)) {
    const target = key === 'paperId' ? 'documentId' : key === 'paperIds' ? 'documentIds' : key
    if (target === 'documentId') {
      if (typeof child !== 'string') throw new Error('文档引用 ID 无效')
      validateDocumentId(child)
    } else if (target === 'documentIds') {
      if (!Array.isArray(child) || !child.every(id => typeof id === 'string')) throw new Error('文档引用 ID 列表无效')
      for (const id of child) validateDocumentId(id)
    }
    if (target !== key && Object.hasOwn(input, target)) {
      if (JSON.stringify(input[target]) !== JSON.stringify(child)) throw new Error('文档引用 ID 冲突')
      continue
    }
    entries.push([target, normalizeLegacyDocumentReferences(child)])
  }
  return Object.fromEntries(entries)
}
