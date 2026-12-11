import { hashCanonical } from '../ek5/contract'
import { extractHeadingCandidates } from '../ek5/tocCandidates'
import type { ExtractedPdfDocument } from '../pdfDocument'
import type { PdfOutlineEntry } from '../pdfOutline'

export interface Sag2Passage {
  id: string
  /** 0-based PDF page. Offsets are UTF-16 indices into the extracted page string. */
  page: number
  start: number
  end: number
  heading?: string
  text: string
}

export interface Sag2Index {
  version: 'sag2-v1'
  paperId: string
  sourceSha256: string
  passages: Sag2Passage[]
}

const MAX_PASSAGE_CHARS = 900
const OVERLAP_CHARS = 150
const MAX_HEADING_CHARS = 200

function collectHeadings(doc: ExtractedPdfDocument) {
  const headings = new Map<number, Map<number, string>>()

  function addHeading(page: number, title: string, fromOutline: boolean) {
    const text = doc.pages[page]
    if (!text || !title || title.length > MAX_HEADING_CHARS) return
    const start = text.indexOf(title)
    if (start < 0 && !fromOutline) return
    const offset = Math.max(0, start)
    const onPage = headings.get(page) ?? new Map<number, string>()
    if (start >= 0 || !onPage.has(offset)) onPage.set(offset, title)
    headings.set(page, onPage)
  }

  function visit(entries: PdfOutlineEntry[]) {
    for (const entry of entries) {
      if (entry.page !== null) addHeading(entry.page, entry.title.trim(), true)
      visit(entry.children)
    }
  }

  visit(doc.outline)
  for (const candidate of extractHeadingCandidates(doc.layoutLines)) {
    addHeading(candidate.page, candidate.title, false)
  }
  return headings
}

function passageEnd(text: string, start: number): number {
  const limit = start + MAX_PASSAGE_CHARS
  if (limit >= text.length) return text.length

  const boundaryStart = limit - OVERLAP_CHARS
  const window = text.slice(boundaryStart, limit)
  for (const pattern of [/\r?\n[^\S\r\n]*\r?\n/g, /[.!?](?=\s)|[。！？]/g, /\s+/g]) {
    const last = [...window.matchAll(pattern)].at(-1)
    if (last) return boundaryStart + last.index! + last[0].length
  }
  // Avoid splitting a surrogate pair when the source offers no nearby boundary.
  return /[\uDC00-\uDFFF]/.test(text[limit]) ? limit - 1 : limit
}

export function buildSag2Index(paperId: string, doc: ExtractedPdfDocument): Sag2Index {
  if (!doc.pages.some(text => text.trim())) throw new Error('论文没有可提取的文本，请使用带文本层的 PDF。')

  const headings = collectHeadings(doc)
  const passages: Sag2Passage[] = []
  let heading: string | undefined
  for (const [page, text] of doc.pages.entries()) {
    const onPage = [...(headings.get(page) ?? [])].sort(([a], [b]) => a - b)
    let nextHeading = 0
    const pageEnd = text.trimEnd().length
    let start = 0
    while (start < pageEnd) {
      start += /^\s*/.exec(text.slice(start))![0].length
      const boundary = passageEnd(text, start)
      const excerpt = text.slice(start, boundary).trimEnd()
      while (nextHeading < onPage.length && onPage[nextHeading][0] <= start) {
        heading = onPage[nextHeading++][1]
      }
      passages.push({
        id: `p${page}-${start}`,
        page,
        start,
        end: start + excerpt.length,
        ...(heading ? { heading } : {}),
        text: excerpt,
      })
      if (boundary >= pageEnd) break
      start = boundary - OVERLAP_CHARS
      // Start near the overlap target at a word boundary when one is available.
      const nextWord = /^\S{0,30}\s+/.exec(text.slice(start - 1, start + 30))
      if (nextWord) start += nextWord[0].length - 1
      if (/[\uDC00-\uDFFF]/.test(text[start])) start++
    }
    heading = onPage.at(-1)?.[1] ?? heading
  }
  return { version: 'sag2-v1', paperId, sourceSha256: hashCanonical(doc.pages), passages }
}

export function parseSag2Index(raw: string, pages: string[]): Sag2Index | undefined {
  try {
    const index = JSON.parse(raw) as Sag2Index & { documentId?: unknown }
    if (!index || index.version !== 'sag2-v1'
      || !Array.isArray(pages) || !pages.every(page => typeof page === 'string')
      || index.sourceSha256 !== hashCanonical(pages)
      || !Array.isArray(index.passages) || index.passages.length === 0) return undefined

    const paperId = index.paperId === undefined ? index.documentId : index.paperId
    if (typeof paperId !== 'string' || !paperId.trim()
      || (index.documentId !== undefined && index.documentId !== paperId)) return undefined

    const ids = new Set<string>()
    for (const passage of index.passages) {
      if (!passage || typeof passage.id !== 'string' || !passage.id.trim() || ids.has(passage.id)
        || !Number.isInteger(passage.page) || passage.page < 0 || passage.page >= pages.length
        || !Number.isInteger(passage.start) || !Number.isInteger(passage.end)
        || passage.start < 0 || passage.end <= passage.start || passage.end > pages[passage.page].length
        || typeof passage.text !== 'string' || !passage.text.trim() || passage.text.length > MAX_PASSAGE_CHARS
        || passage.text !== pages[passage.page].slice(passage.start, passage.end)
        || (passage.heading !== undefined
          && (typeof passage.heading !== 'string' || passage.heading.length > MAX_HEADING_CHARS))) return undefined
      ids.add(passage.id)
    }
    return { version: index.version, paperId, sourceSha256: index.sourceSha256, passages: index.passages }
  } catch {
    return undefined
  }
}
