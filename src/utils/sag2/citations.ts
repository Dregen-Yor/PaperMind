import type { PdfBox } from '../../types/pdfAnalysis'
import { citationGroup, ABBREVIATION, markdownRanges, renderCitations, type CitationRange, hidePartialCitation } from '../citationDisplay'
import { CONTEXT_GROUP_SEPARATOR } from '../contextTrace'
import type { RetrievalResult } from '../pageIndex'
import { evidenceHref, parseEvidenceHref } from '../sourceRef'

export interface SentenceCitation {
  id: string
  documentId: string
  page: number
  quote: string
  region?: PdfBox
}

const MAX_QUOTE_LENGTH = 400

export function splitEvidenceSentences(text: string): string[] {
  const sentences: string[] = []
  const add = (sentence: string) => {
    let remaining = sentence.trim()
    while (remaining.length > MAX_QUOTE_LENGTH) {
      const limit = Math.min(MAX_QUOTE_LENGTH, remaining.length - 6)
      const space = remaining.slice(0, limit + 1).search(/\s\S*$/)
      let end = space >= limit / 2 ? space : limit
      if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end--
      const quote = remaining.slice(0, end).trimEnd()
      if (quote.isWellFormed() && (quote.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4) sentences.push(quote)
      remaining = remaining.slice(end).trimStart()
    }
    if (remaining.isWellFormed() && (remaining.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4) sentences.push(remaining)
  }

  // Join wrapped prose lines only when the previous line has no terminal punctuation,
  // is not a tab-separated table row, and the next starts lowercase/digit.
  const normalized = text
    .replace(/([^\r\n\t。！？!?.])\r?\n([ \t]*[a-z0-9])/g, (match, prev, next, offset, full) => {
      const lineStart = full.lastIndexOf('\n', offset) + 1
      if (full.slice(lineStart, offset + 1).includes('\t')) return match
      return `${prev} ${next}`
    })
    .replace(/\t/g, ' ')
  // PDF line breaks and control characters cannot be part of a source-link quote (tabs already normalized above).
  for (const line of normalized.split(/[\u0000-\u001f\u2028\u2029]+/)) {
    let start = 0
    for (const match of line.matchAll(/(?:[。！？!?]+|\.+(?=\s|$))[”’」』"']*/g)) {
      const end = match.index + match[0].length
      if (match[0] === '.' && ABBREVIATION.test(line.slice(start, end))) continue
      add(line.slice(start, end))
      start = end
    }
    add(line.slice(start))
  }
  return sentences
}

function normalizeWithOffsets(text: string): { normalized: string; indexMap: number[] } {
  let normalized = ''
  const indexMap: number[] = []
  const pattern = /([^\r\n\t。！？!?.])\r?\n([ \t]*[a-z0-9])/g
  let last = 0
  const pushChar = (ch: string, origIdx: number) => {
    normalized += ch === '\t' ? ' ' : ch
    indexMap.push(origIdx)
  }
  for (const match of text.matchAll(pattern)) {
    const start = match.index!
    const lineStart = text.lastIndexOf('\n', start) + 1
    if (text.slice(lineStart, start + 1).includes('\t')) continue
    for (let i = last; i < start; i++) pushChar(text[i], i)
    const prev = match[1]
    const next = match[2]
    pushChar(prev, start)
    const nextStart = start + match[0].length - next.length
    normalized += ' '
    indexMap.push(start + prev.length)
    for (let j = 0; j < next.length; j++) pushChar(next[j], nextStart + j)
    last = start + match[0].length
  }
  for (let i = last; i < text.length; i++) pushChar(text[i], i)
  return { normalized, indexMap }
}

function sentenceRegion(
  normalizedText: string,
  indexMap: number[],
  quote: string,
  fallbackRegion: PdfBox | undefined,
  spans: Array<{ start: number; end: number; box: PdfBox }> | undefined,
  searchFrom: number,
): { region: PdfBox | undefined; nextCursor: number } {
  if (!spans?.length) return { region: fallbackRegion, nextCursor: searchFrom }
  const idx = normalizedText.indexOf(quote, searchFrom)
  if (idx < 0 || idx >= indexMap.length) return { region: fallbackRegion, nextCursor: searchFrom }
  const endNorm = idx + quote.length
  const origStart = indexMap[idx]
  const origEnd = (indexMap[Math.min(endNorm - 1, indexMap.length - 1)] ?? origStart) + 1
  const overlapping = spans.filter(span => span.start < origEnd && span.end > origStart)
  const region = overlapping.length === 1 ? overlapping[0].box : undefined
  return { region, nextCursor: endNorm }
}

export function buildSentenceCitationPool(
  papers: readonly { documentId?: string; paperLabel?: string }[],
  retrievals: readonly Pick<RetrievalResult, 'context' | 'contextGroups'>[],
): { context: string; citations: Map<string, SentenceCitation> } {
  const citations = new Map<string, SentenceCitation>()
  const groups = retrievals.flatMap((retrieval, index) => {
    const { documentId, paperLabel } = papers[index] ?? {}
    const content = documentId ? retrieval.contextGroups.map(group => group.pieces.flatMap(({ page, text, region, spans }) => {
      const { normalized, indexMap } = spans?.length ? normalizeWithOffsets(text) : { normalized: text, indexMap: [] }
      let cursor = 0
      return splitEvidenceSentences(text).map((quote, sentenceIndex) => {
        const id = `S${citations.size + 1}`
        const resolved = sentenceRegion(normalized, indexMap, quote, region, spans, cursor)
        cursor = resolved.nextCursor
        citations.set(id, { id, documentId, page, quote, ...(resolved.region ? { region: resolved.region } : {}) })
        return (sentenceIndex === 0 ? `第 ${page + 1} 页\n` : '') + `[${id}] ${quote}`
      })
    }).join('\n')).filter(Boolean).join(CONTEXT_GROUP_SEPARATOR) : retrieval.context
    if (!content) return []
    return [paperLabel ? `[Paper: ${paperLabel.replace(/[\r\n]/g, ' ')}]\n${content}` : content]
  })
  return { context: groups.join(CONTEXT_GROUP_SEPARATOR), citations }
}

const { group: CITATION_GROUP, only: CITATIONS_ONLY, lookup } = citationGroup('S')
const BARE_SOURCE = /<paper-source(?::|&#0*58;|&#x0*3a;)[^\s<>]*>|paper-source(?::|&#0*58;|&#x0*3a;)[^\s<>()\[\]`]*/gi
const SOURCE_REF_DEF = /^[ \t]{0,3}\[[^\]]+\]:[ \t]*<?paper-source(?::|&#0*58;|&#x0*3a;)[^\r\n]*/gim

function rewriteMarkdown(
  text: string,
  previousLength: number,
  rewriteProse: (prose: string) => string,
  trustedLinks?: ReadonlySet<string>,
): string {
  const proseBetween = (start: number, end: number) => text.slice(start, Math.min(end, previousLength))
    + rewriteProse(text.slice(Math.max(start, previousLength), end))
  let result = ''
  let cursor = 0
  for (const { start, end, remove } of markdownRanges(text)) {
    if (end <= cursor) continue
    if (start > cursor) result += proseBetween(cursor, start)
    const original = text.slice(Math.max(cursor, start), end)
    if (!remove || end <= previousLength || trustedLinks?.has(original)) result += original
    else if (start < previousLength) result += text.slice(Math.max(cursor, start), previousLength)
    cursor = end
  }
  return result + proseBetween(cursor, text.length)
}

export function dedupeSentenceCitations(text: string, previousLength = 0): string {
  if (text.indexOf('](paper-source:') === text.lastIndexOf('](paper-source:')) return text

  // Mask links and code without moving UTF-16 offsets or treating punctuation in quotes as sentence breaks.
  const candidates: CitationRange[] = []
  const sources = new Map<number, NonNullable<ReturnType<typeof parseEvidenceHref>>>()
  let prose = ''
  let cursor = 0
  for (const range of markdownRanges(text)) {
    if (range.start < cursor) continue
    const original = text.slice(range.start, range.end)
    const href = range.remove && /^\[p\d+\]\((paper-source:.*)\)$/.exec(original)?.[1]
    const source = href && parseEvidenceHref(href)
    if (source && range.start >= previousLength) {
      sources.set(range.start, source)
      candidates.push({
        ...range, quote: source.quote ?? '', display: original,
        sourceKey: JSON.stringify([source.documentId, source.startPage, source.endPage, source.region]),
      })
    }
    prose += text.slice(cursor, range.start) + original.replace(/[^\r\n]/g, ' ')
    cursor = range.end
  }
  return renderCitations(text, prose + text.slice(cursor), candidates, group => {
    if (group.length === 1) return group[0].display
    const source = sources.get(group[0].start)!
    const quotes = group.flatMap(item => [item.quote, ...sources.get(item.start)!.additionalQuotes ?? []])
    const [first, ...others] = new Set(quotes.filter(Boolean))
    if (!first || source.region || source.startPage !== source.endPage) return group[0].display
    const page = source.startPage!
    return `[p${page + 1}](${evidenceHref(source.documentId!, page, undefined, first, page, others)})`
  })
}

export function materializeSentenceCitations(
  answer: string,
  citations: ReadonlyMap<string, SentenceCitation>,
  previous = '',
): string {
  if (!previous && !/[\[【<]|paper-source:/i.test(answer)) return answer
  // Parse the preceding answer as well, so a continuation can finish an open code block.
  const text = previous + answer
  const trustedLinks = new Set<string>()
  const linkFor = (group: string) => lookup(group, citations).map(({ documentId, page, quote, region }) => {
    const link = `[p${page + 1}](${evidenceHref(documentId, page, region, quote)})`
    trustedLinks.add(link)
    return link
  }).join('')

  // Some providers output [p3] instead of [S1]. Never guess between
  // papers or passages, and leave bare variables, code and Markdown links alone.
  const byPage = new Map<number, string | null>()
  if (/\[p\d+\]/i.test(answer)) {
    for (const [id, entry] of citations) {
      const page = entry.page + 1
      byPage.set(page, byPage.has(page) ? null : id)
    }
  }
  const result = rewriteMarkdown(text, previous.length, prose => prose.replace(SOURCE_REF_DEF, '').replace(BARE_SOURCE, '')
    .replace(/\[p(\d+)\](?![([])/gi, (marker, n) => {
      const id = byPage.get(Number(n))
      return id ? `[${id}]` : marker
    }).replace(CITATION_GROUP, linkFor))
  // Removing an ID can join text that Markdown then recognizes as a link.
  const clean = rewriteMarkdown(result, previous.length, prose => prose.replace(SOURCE_REF_DEF, '').replace(BARE_SOURCE, ''), trustedLinks)
  return dedupeSentenceCitations(clean, previous.length)
}

/** 预览可以暂时为空。流结束时只校验本次生成的内容，续写前的正文不计入。 */
export function renderAnswer(
  answer: string,
  citations: ReadonlyMap<string, SentenceCitation> | undefined,
  phase: 'streaming' | 'final',
  previous = '',
): string {
  if (citations) {
    const content = materializeSentenceCitations(phase === 'streaming' ? hidePartialCitation(answer, 'S') : answer, citations, previous)
    if (content.slice(previous.length).trim()) return content
  } else if (answer.trim() && !CITATIONS_ONLY.test(answer)) {
    // 没有编号证据时保留普通文本中的字面编号，但孤立的引用编号无法指向任何来源。
    return previous + answer
  }
  if (phase === 'streaming') return previous
  throw new Error('模型未返回有效回答，请重试。')
}
