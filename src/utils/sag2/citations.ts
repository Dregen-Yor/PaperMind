import type { PdfBox } from '../../types/pdfAnalysis'
import { citationGroup, ABBREVIATION, markdownRanges, renderCitations, type CitationRange, hidePartialCitation } from '../citationDisplay'
import { CONTEXT_GROUP_SEPARATOR, type ContextPiece, type ContextSpan } from '../contextTrace'
import type { RetrievalResult } from '../pageIndex'
import { evidenceHref, parseEvidenceHref } from '../sourceRef'

export interface SentenceCitation {
  id: string
  documentId: string
  /** 0-based target page for PDF viewer navigation. */
  page: number
  /** Authentic page-local quote for PDF viewer text-layer highlighting. */
  quote: string
  /** Complete logical evidence sentence shown to the answer model (present when navigation quote is a local fragment). */
  evidenceText?: string
  region?: PdfBox
}

export interface EvidenceSentence {
  /** Normalized complete evidence sentence shown to the model. */
  text: string
  /** Half-open UTF-16 start offset in the original piece `text`. */
  start: number
  /** Half-open UTF-16 end offset in the original piece `text`. */
  end: number
}

const MAX_QUOTE_LENGTH = 400
const MAX_GRAMMATICAL_SENTENCE_CHARS = 3600
const FORMULA_MEANINGFUL_PATTERN = /[\p{L}\p{N}α-ωΑ-Ωλθμσ∑∏∫√]/u
const TABLE_MEANINGFUL_PATTERN = /[\p{L}\p{N}]/u
const SHORT_MEANINGFUL_ANSWER = /^(?:no|yes|none|true|false|both|neither|zero|all|never|always|unknown|n\/a|是|否|无|有|对|错|不|未|均|零|皆)[.!?。！？]*$/i
const NUMERIC_PUNCTUATED_ANSWER = /^[+-]?\d+(?:\.\d+)?(?:\s*[%％倍×])?[.!?。！？]+$/
const NUMERIC_UNIT_ANSWER = /^[+-]?\d+(?:\.\d+)?\s*[%％倍×]$/
const NUMERIC_ANNOTATED_ANSWER = /^[+-]?\d+(?:\.\d+)?(?:\s*[%％倍×])?[.!?。！？]*$/
const REF_SEP_CHARS = new Set([',', '，', '、', ';', '；', '-', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212'])
const RESERVED_CITATION_MARKER = /(?:\[|【)\s*(?:S\d+(?:\s*[,，、;；–—~至-]\s*S\d+)*)\s*(?:\]|】)/gi
const EXACT_CITATION_ID_LIST = /^\s*S\d+(?:\s*[,，、;；–—~至-]\s*S\d+)*\s*$/i

const BALANCED_WRAPPERS: readonly [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['(', ')'],
  ['（', '）'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['【', '】'],
  ['[', ']'],
]

// Derive closing delimiters directly from `BALANCED_WRAPPERS`, separating asymmetric closers
// (`”`, `’`, `)`, `）`, `」`, `』`, `》`, `】`, `]`) from symmetric ASCII quotes (`"`, `'`).
// Symmetric quotes are consumed as closers ONLY when already open in the current sentence so
// adjacent opening quotes (`有效吗？"否。"`, `Did it work?"No."`) stay attached to the quoted answer!
const ASYMMETRIC_CLOSERS = new Set(
  BALANCED_WRAPPERS.filter(([open, close]) => open !== close).map(([, close]) => close),
)
const SYMMETRIC_QUOTES = new Set(
  BALANCED_WRAPPERS.filter(([open, close]) => open === close).map(([, close]) => close),
)
const OPENING_DELIMITERS = new Set(BALANCED_WRAPPERS.map(([open]) => open))
const TERMINAL_NON_PERIOD_CHARS = new Set(['。', '！', '？', '!', '?'])

const EDGE_WRAPPER_OPEN_CHARS = new Set(['“', '"', '‘', "'", '「', '『', '《', '【', '(', '（', '['])
const EDGE_WRAPPER_CLOSE_CHARS = new Set(['”', '"', '’', "'", '」', '』', '》', '】', ')', '）', ']'])
const SUPERSCRIPT_MARKER_CHARS = new Set(['¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹', '⁰', '*', '†', '‡'])

function splitTrailingTerminalPunct(s: string): { body: string; punct: string } {
  let end = s.length
  while (end > 0 && (s[end - 1] === '.' || TERMINAL_NON_PERIOD_CHARS.has(s[end - 1]))) end--
  return end < s.length ? { body: s.slice(0, end), punct: s.slice(end) } : { body: s, punct: '' }
}

function stripEdgeWrappers(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && EDGE_WRAPPER_OPEN_CHARS.has(s[start])) start++
  while (end > start && EDGE_WRAPPER_CLOSE_CHARS.has(s[end - 1])) end--
  return s.slice(start, end).trim()
}

/**
 * Linear O(N) monotonic backward stripper for trailing bibliographic markers (`[1]`, `[1, 2]`),
 * superscript footnote marks (`¹`, `*`, `†`), and compact parenthetical numeric annotations (`(0%)`).
 * Zero regex repetition — guaranteed immune to catastrophic backtracking on long asterisk/dot runs.
 */
function stripTrailingShortAnnotations(text: string): string {
  let end = text.length
  while (end > 0) {
    let i = end
    while (i > 0 && /\s/.test(text[i - 1])) i--
    if (i === 0) break
    const last = text[i - 1]

    // 1. Trailing superscript / footnote symbol run (`¹`, `*`, `†`, `‡`)
    if (SUPERSCRIPT_MARKER_CHARS.has(last)) {
      let j = i
      while (j > 0 && SUPERSCRIPT_MARKER_CHARS.has(text[j - 1])) j--
      if (j === 0) break // never strip the entire string
      end = j
      continue
    }

    // 2. Trailing bracketed numeric bibliographic citation (`[1]`, `[1, 2]`, `[1-3]`)
    if (last === ']') {
      const open = text.lastIndexOf('[', i - 2)
      if (open > 0 && /^\s*\d+(?:\s*[,，\-–—]\s*\d+)*\s*$/.test(text.slice(open + 1, i - 1))) {
        end = open
        continue
      }
    }

    // 3. Trailing compact parenthetical numeric/percent annotation (`(0%)`, `(12.5%)`, `（0%）`)
    if (last === ')' || last === '）') {
      const openChar = last === ')' ? '(' : '（'
      const open = text.lastIndexOf(openChar, i - 2)
      if (open > 0 && /^\s*[+-]?\d+(?:\.\d+)?\s*[%％]?\s*$/.test(text.slice(open + 1, i - 1))) {
        end = open
        continue
      }
    }
    break
  }
  return text.slice(0, end).trimEnd()
}

/**
 * Strictly linear O(N) monotonic scanner recognizing prose consisting solely of
 * bibliographic citations (`[1]`, `[1, 2]`, `[1] [2] .`), orphan equation tags
 * (`(5)`, `(5) .`, `(1.2a)`), or footnote/superscript markers (`*`, `¹²`).
 * Zero regex repetition — immune to exponential backtracking on leading marker runs.
 */
function isPureReferenceOrTag(raw: string): boolean {
  let i = 0
  const n = raw.length
  while (i < n && /\s/.test(raw[i])) i++
  if (i >= n) return false

  let atomCount = 0
  while (i < n) {
    const ch = raw[i]
    if (ch === '[') {
      const close = raw.indexOf(']', i + 1)
      if (close < 0) return false
      const inner = raw.slice(i + 1, close)
      if (!/^\s*\d+(?:\s*[,，;；\-\u2010-\u2015\u2212]\s*\d+)*\s*$/.test(inner)) return false
      atomCount++
      i = close + 1
    } else if (ch === '(' || ch === '（') {
      const closeChar = ch === '(' ? ')' : '）'
      const close = raw.indexOf(closeChar, i + 1)
      if (close < 0) return false
      const inner = raw.slice(i + 1, close)
      if (!/^\s*(?:[A-Za-z]\.?\s*)?\d+(?:\.\d+)*[A-Za-z]?\s*$/.test(inner)) return false
      atomCount++
      i = close + 1
    } else if (SUPERSCRIPT_MARKER_CHARS.has(ch)) {
      while (i < n && SUPERSCRIPT_MARKER_CHARS.has(raw[i])) i++
      atomCount++
    } else {
      break
    }

    // After each validated reference atom, allow either optional whitespace + terminal punctuation
    // (supporting combined artifacts like `(A. 1). [1]`, `[12; 13]. (A. 1).`, `(A. 1). (I. 5) .`)
    // OR inter-atom list separators (`,`, `;`, `–`) when followed by another atom.
    while (i < n && /\s/.test(raw[i])) i++
    let sawPunct = false
    while (i < n && (raw[i] === '.' || TERMINAL_NON_PERIOD_CHARS.has(raw[i]))) {
      sawPunct = true
      i++
    }
    if (sawPunct) {
      while (i < n && /\s/.test(raw[i])) i++
    } else {
      let next = i
      while (next < n && (/\s/.test(raw[next]) || REF_SEP_CHARS.has(raw[next]))) next++
      if (next < n && (raw[next] === '.' || TERMINAL_NON_PERIOD_CHARS.has(raw[next]))) {
        return false
      }
      i = next
    }
  }

  return atomCount > 0 && i === n
}

function unwrapBalancedDelimiters(raw: string): { text: string; strippedTrailingAnnotation: boolean } {
  let s = raw.trim()
  let trailingPunct = ''
  let strippedTrailingAnnotation = false

  // Iteratively strip trailing terminal punctuation, trailing bibliographic/numeric annotations,
  // and balanced outer wrappers (`“No” [1].`, `No [1]`, `“否”[1]。`, `0 (0%).`, `0 (0%)`, `No¹.`) using O(1) backward scans.
  for (let pass = 0; pass < 6 && s.length > 0; pass++) {
    if (isPureReferenceOrTag(s)) {
      return { text: '', strippedTrailingAnnotation: false }
    }
    const before = s
    const { body: punctBody, punct } = splitTrailingTerminalPunct(s)
    if (punct && punctBody.trim()) {
      if (!trailingPunct) trailingPunct = punct
      s = punctBody.trim()
      if (isPureReferenceOrTag(s)) {
        return { text: '', strippedTrailingAnnotation: false }
      }
    }
    const strippedAnn = stripTrailingShortAnnotations(s)
    if (strippedAnn && strippedAnn !== s) {
      strippedTrailingAnnotation = true
      s = strippedAnn
    }
    for (const [open, close] of BALANCED_WRAPPERS) {
      if (s.length > open.length + close.length && s.startsWith(open) && s.endsWith(close)) {
        s = s.slice(open.length, s.length - close.length).trim()
        break
      }
    }
    if (s === before) break
  }

  // Strip unmatched edge quote/wrapper marks from multi-sentence quotes (`"No. Further testing..."`)
  // strictly for eligibility testing while preserving verbatim source characters and offsets.
  const edgeStripped = stripEdgeWrappers(s)
  let core = edgeStripped || s
  const { body: innerBody, punct: innerPunct } = splitTrailingTerminalPunct(core)
  if (innerPunct && innerBody.trim()) {
    const body = stripTrailingShortAnnotations(innerBody.trim())
    if (body) {
      if (body !== innerBody.trim()) strippedTrailingAnnotation = true
      core = `${body}${innerPunct}`
    }
  } else {
    const body = stripTrailingShortAnnotations(core)
    if (body) {
      if (body !== core) strippedTrailingAnnotation = true
      core = body
    }
  }
  const hasEndPunct = core.length > 0 && (core[core.length - 1] === '.' || TERMINAL_NON_PERIOD_CHARS.has(core[core.length - 1]))
  return {
    text: trailingPunct && !hasEndPunct ? `${core}${trailingPunct}` : core,
    strippedTrailingAnnotation,
  }
}

/**
 * Neutralize literal `[S1]` / `【S1】` sequences inside source-derived evidence text when
 * serializing the numbered prompt context, so source text never collides with the model
 * citation namespace. Navigation quotes remain verbatim.
 */
export function escapeReservedCitationMarkers(text: string): string {
  return text.replace(RESERVED_CITATION_MARKER, match => `(${match.slice(1, -1).trim()})`)
}

/**
 * Sanitize brackets inside structural header wrappers (`[Header]` / `[Paper: ...]`) so even
 * malformed source brackets like `S2] Summary` or `Results [S2` cannot combine with the outer
 * wrapper to form a reserved citation marker.
 */
export function sanitizeHeaderText(text: string): string {
  const flat = text.replace(/[\r\n]+/g, ' ').trim()
  return flat.replace(/[\[\]【】]/g, ch => (ch === '[' || ch === '【' ? '(' : ')'))
}

function isCitableQuote(quote: string, kind?: ContextPiece['kind']): boolean {
  if (!quote || !quote.isWellFormed()) return false
  const trimmed = quote.trim()
  if (!trimmed) return false
  if (kind === 'formula') {
    return trimmed.length >= 2 && FORMULA_MEANINGFUL_PATTERN.test(trimmed)
  }
  if (kind === 'table') {
    return TABLE_MEANINGFUL_PATTERN.test(trimmed)
  }
  if (isPureReferenceOrTag(trimmed)) return false
  const { text: unwrapped, strippedTrailingAnnotation } = unwrapBalancedDelimiters(trimmed)
  if (!unwrapped) return false
  if (
    SHORT_MEANINGFUL_ANSWER.test(unwrapped)
    || NUMERIC_PUNCTUATED_ANSWER.test(unwrapped)
    || NUMERIC_UNIT_ANSWER.test(unwrapped)
    || (strippedTrailingAnnotation && NUMERIC_ANNOTATED_ANSWER.test(unwrapped))
  ) {
    return true
  }
  const hanCount = trimmed.match(/\p{Script=Han}/gu)?.length ?? 0
  if (hanCount >= 2) return true
  const alnumCount = trimmed.match(/[\p{L}\p{N}]/gu)?.length ?? 0
  return alnumCount >= 4
}

function normalizeWithOffsets(text: string, preserveLines: boolean): { normalized: string; indexMap: number[] } {
  let normalized = ''
  const indexMap: number[] = []
  const pushChar = (ch: string, origIdx: number) => {
    normalized += ch === '\t' ? ' ' : ch
    indexMap.push(origIdx)
  }

  if (preserveLines) {
    for (let i = 0; i < text.length; i++) pushChar(text[i], i)
    return { normalized, indexMap }
  }

  // Join wrapped prose lines only when the previous line has no terminal punctuation,
  // is not a tab-separated table row, and the next starts lowercase/digit.
  const pattern = /([^\r\n\t。！？!?.])\r?\n([ \t]*[a-z0-9])/g
  let last = 0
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

function clampNavigationQuote(text: string): string {
  const clean = text.trim()
  if (clean.length <= MAX_QUOTE_LENGTH) return clean
  const limit = MAX_QUOTE_LENGTH
  const space = clean.slice(0, limit + 1).search(/\s\S*$/)
  let end = space >= limit / 2 ? space : limit
  if (end > 0 && /[\uD800-\uDBFF]/.test(clean[end - 1])) end--
  return clean.slice(0, end).trimEnd()
}

/**
 * Single authoritative offset-preserving sentence/row/formula iterator used by packing,
 * eligibility checks, and citation pool materialization.
 *
 * - `formula` and `table` units segment strictly on line breaks so mathematical punctuation
 *   (e.g. `x! = 120`) and complete structured table rows stay intact.
 * - Prose segments on natural sentence boundaries (bounding unpunctuated walls cleanly).
 * - Navigation quote length limits (`<= 400` chars) are applied separately during viewer target
 *   resolution so complete evidence rows/formulas remain intact for the model.
 */
export function splitEvidenceSentencesWithOffsets(
  text: string,
  kind?: ContextPiece['kind'],
): EvidenceSentence[] {
  const isStructuredLineKind = kind === 'formula' || kind === 'table'
  const { normalized, indexMap } = normalizeWithOffsets(text, isStructuredLineKind)
  const sentences: EvidenceSentence[] = []

  const emitRawSlice = (normStart: number, normEnd: number, boundLength: boolean) => {
    let s = normStart
    let e = normEnd
    while (s < e && /\s/.test(normalized[s])) s++
    while (e > s && /\s/.test(normalized[e - 1])) e--
    if (s >= e) return

    if (boundLength) {
      while (e - s > MAX_QUOTE_LENGTH) {
        const limit = Math.min(MAX_QUOTE_LENGTH, (e - s) - 6)
        const slice = normalized.slice(s, s + limit + 1)
        const space = slice.search(/\s\S*$/)
        let cutLen = space >= limit / 2 ? space : limit
        if (cutLen > 0 && /[\uD800-\uDBFF]/.test(normalized[s + cutLen - 1])) cutLen--
        let trimmedEnd = s + cutLen
        while (trimmedEnd > s && /\s/.test(normalized[trimmedEnd - 1])) trimmedEnd--
        const quote = normalized.slice(s, trimmedEnd)
        if (isCitableQuote(quote, kind)) {
          const origStart = indexMap[s] ?? 0
          const origEnd = (indexMap[Math.min(trimmedEnd - 1, indexMap.length - 1)] ?? origStart) + 1
          sentences.push({ text: quote, start: origStart, end: origEnd })
        }
        s += Math.max(1, cutLen)
        while (s < e && /\s/.test(normalized[s])) s++
      }
    }

    if (s < e) {
      const quote = normalized.slice(s, e)
      if (isCitableQuote(quote, kind)) {
        const origStart = indexMap[s] ?? 0
        const origEnd = (indexMap[Math.min(e - 1, indexMap.length - 1)] ?? origStart) + 1
        sentences.push({ text: quote, start: origStart, end: origEnd })
      }
    }
  }

  const lineBreak = /[\u0000-\u001f\u2028\u2029]+/g
  let lineStart = 0
  const processLine = (lStart: number, lEnd: number) => {
    if (isStructuredLineKind) {
      // Keep every formula line and table row intact (no splitting on `!` / `.` / 400-char boundary).
      emitRawSlice(lStart, lEnd, false)
      return
    }
    const line = normalized.slice(lStart, lEnd)
    // Reject lines consisting solely of bibliographic citations or orphan equation tags (`(A. 1).`,
    // `(I. 5) .`, `(1.2.3a)`, `[12; 13].`) BEFORE sentence segmentation so an appendix prefix dot
    // never splits `(A. 1).` into a false numeric sentence `1).`.
    if (isPureReferenceOrTag(line)) return
    let start = 0
    // Strictly O(N) single-pass scanner over maximal punctuation runs (`[。！？!?]+` or `\.+`),
    // eliminating quadratic regex backtracking on long dot/punctuation runs while maintaining
    // cross-sentence symmetric ASCII quote parity.
    const openSymmetric = new Set<string>()
    let quoteScanPos = 0
    const advanceQuotesTo = (limit: number) => {
      for (let i = quoteScanPos; i < limit; i++) {
        const ch = line[i]
        if (!SYMMETRIC_QUOTES.has(ch)) continue
        if (ch === "'" && i > 0 && i + 1 < line.length
          && /[\p{L}\p{N}]/u.test(line[i - 1]) && /[\p{L}\p{N}]/u.test(line[i + 1])) {
          continue
        }
        if (openSymmetric.has(ch)) openSymmetric.delete(ch)
        else openSymmetric.add(ch)
      }
      quoteScanPos = Math.max(quoteScanPos, limit)
    }

    let cursor = 0
    while (cursor < line.length) {
      const ch = line[cursor]
      const isPeriod = ch === '.'
      const isOtherPunct = !isPeriod && TERMINAL_NON_PERIOD_CHARS.has(ch)
      if (!isPeriod && !isOtherPunct) {
        cursor++
        continue
      }

      const punctStart = cursor
      let punctEnd = cursor + 1
      if (isPeriod) {
        while (punctEnd < line.length && line[punctEnd] === '.') punctEnd++
      } else {
        while (punctEnd < line.length && TERMINAL_NON_PERIOD_CHARS.has(line[punctEnd])) punctEnd++
      }

      // Fast-reject non-terminal periods (`a.b`, `3.5`, `a.a.a...`) before quote or abbreviation checks.
      if (isPeriod && punctEnd < line.length) {
        const nextCh = line[punctEnd]
        if (!/\s/.test(nextCh) && !ASYMMETRIC_CLOSERS.has(nextCh) && !SYMMETRIC_QUOTES.has(nextCh) && !OPENING_DELIMITERS.has(nextCh)) {
          cursor = punctEnd
          continue
        }
      }

      // Check abbreviations and internal periods in equation/supplementary identifiers over a bounded O(1)
      // slice so neither repeated abbreviations nor spaced labels (`Eqs. (1)`, `Eq. ( a. 1)`,
      // `Tables S. 1 and S. 2`, `如表 S. 1`) split falsely.
      if (isPeriod && punctEnd - punctStart === 1) {
        const abbrStart = Math.max(start, punctEnd - 32)
        const abbrSlice = (abbrStart > start && /[\p{L}\p{N}]/u.test(line[abbrStart - 1]) ? 'a' : '')
          + line.slice(abbrStart, punctEnd)
        if (ABBREVIATION.test(abbrSlice) || /(?:^|[^\p{L}\p{N}])(?:figs|tabs|eqs|secs|chs|apps)\.$/iu.test(abbrSlice)) {
          cursor = punctEnd
          continue
        }
        const isParenAppendixEqDot = /[（(]\s*[A-Za-z]\.$/.test(abbrSlice)
          && /^\s*\d+(?:\.\d+)*[A-Za-z]?\s*[)）]/.test(line.slice(punctEnd, punctEnd + 24))
        const isSupplementaryObjDot = (
          /(?:(?:^|[^\p{L}\p{N}])(?:[Tt]ables?|[Tt]abs?\.?|[Ff]igures?|[Ff]igs?\.?|[Ee]quations?|[Ee]qs?\.?)|(?:图|圖|表|公式|式)|(?:^|[\s,，、])(?:and|&|和|与|及)|[,，、])\s*[A-Z]\.$/u.test(abbrSlice)
        ) && /^\s*\d/.test(line.slice(punctEnd, punctEnd + 8))
        if (isParenAppendixEqDot || isSupplementaryObjDot) {
          cursor = punctEnd
          continue
        }
      }

      advanceQuotesTo(punctStart)

      let end = punctEnd
      const consumedSymmetric: string[] = []
      while (end < line.length) {
        const c = line[end]
        if (ASYMMETRIC_CLOSERS.has(c)) {
          end++
        } else if (SYMMETRIC_QUOTES.has(c) && openSymmetric.has(c)) {
          openSymmetric.delete(c)
          consumedSymmetric.push(c)
          end++
        } else {
          break
        }
      }

      // Period terminators require whitespace, end-of-line, or an immediately following opening delimiter.
      if (isPeriod && end < line.length && !/\s/.test(line[end]) && !OPENING_DELIMITERS.has(line[end])) {
        // Restore symmetric quote state if this period run was NOT a sentence boundary (e.g. `foo....bar`).
        for (const q of consumedSymmetric) openSymmetric.add(q)
        cursor = punctEnd
        continue
      }
      quoteScanPos = Math.max(quoteScanPos, end)

      const segLen = end - start
      emitRawSlice(lStart + start, lStart + end, segLen > MAX_GRAMMATICAL_SENTENCE_CHARS)
      start = end
      cursor = end
    }
    // Unpunctuated trailing prose walls still use the 400-char safety segmentation.
    emitRawSlice(lStart + start, lEnd, true)
  }

  for (const match of normalized.matchAll(lineBreak)) {
    processLine(lineStart, match.index!)
    lineStart = match.index! + match[0].length
  }
  processLine(lineStart, normalized.length)

  return sentences
}

export function splitEvidenceSentences(text: string, kind?: ContextPiece['kind']): string[] {
  return splitEvidenceSentencesWithOffsets(text, kind).map(s => s.text)
}

function normalizeFragmentForHighlight(raw: string): string {
  const { normalized } = normalizeWithOffsets(raw, false)
  const clean = normalized.replace(/[\u0000-\u001f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clampNavigationQuote(clean)
}

function resolveSentenceLocation(
  sentence: EvidenceSentence,
  rawText: string,
  fallbackPage: number,
  fallbackRegion: PdfBox | undefined,
  spans: readonly ContextSpan[] | undefined,
): { page: number; quote: string; evidenceText?: string; region?: PdfBox } {
  const boundedDefaultQuote = clampNavigationQuote(sentence.text)
  if (!spans?.length) {
    return {
      page: fallbackPage,
      quote: boundedDefaultQuote,
      ...(boundedDefaultQuote !== sentence.text ? { evidenceText: sentence.text } : {}),
      ...(fallbackRegion ? { region: fallbackRegion } : {}),
    }
  }

  interface OverlapEntry {
    span: ContextSpan
    page: number
    ovStart: number
    ovEnd: number
    meaningfulChars: number
  }

  const overlaps: OverlapEntry[] = []
  for (const span of spans) {
    const ovStart = Math.max(sentence.start, span.start)
    const ovEnd = Math.min(sentence.end, span.end)
    if (ovEnd <= ovStart) continue
    const slice = rawText.slice(ovStart, ovEnd)
    const meaningfulChars = slice.replace(/\s+/g, '').length
    overlaps.push({
      span,
      page: span.page ?? fallbackPage,
      ovStart,
      ovEnd,
      meaningfulChars,
    })
  }

  if (!overlaps.length) {
    return {
      page: fallbackPage,
      quote: boundedDefaultQuote,
      ...(boundedDefaultQuote !== sentence.text ? { evidenceText: sentence.text } : {}),
      ...(fallbackRegion ? { region: fallbackRegion } : {}),
    }
  }

  // Fast path: sentence sits entirely inside a single contiguous physical span on one page.
  if (overlaps.length === 1) {
    const only = overlaps[0]
    return {
      page: only.page,
      quote: boundedDefaultQuote,
      ...(boundedDefaultQuote !== sentence.text ? { evidenceText: sentence.text } : {}),
      region: only.span.box,
    }
  }

  // Multi-span sentence (either cross-page OR same-page non-adjacent columns interrupted by a float):
  // group by page, choose the dominant page, then select its strongest contiguous span fragment + box
  // so PdfViewer always receives an authentic, searchable page-local target AND a valid region box!
  const byPage = new Map<number, { entries: OverlapEntry[]; totalMeaningful: number; earliestStart: number }>()
  for (const entry of overlaps) {
    const group = byPage.get(entry.page)
    if (group) {
      group.entries.push(entry)
      group.totalMeaningful += entry.meaningfulChars
      if (entry.ovStart < group.earliestStart) group.earliestStart = entry.ovStart
    } else {
      byPage.set(entry.page, {
        entries: [entry],
        totalMeaningful: entry.meaningfulChars,
        earliestStart: entry.ovStart,
      })
    }
  }

  const rankedPages = [...byPage.entries()].sort((a, b) =>
    b[1].totalMeaningful - a[1].totalMeaningful || a[1].earliestStart - b[1].earliestStart)
  const [dominantPage, dominantGroup] = rankedPages[0]
  const bestEntry = [...dominantGroup.entries].sort((a, b) =>
    b.meaningfulChars - a.meaningfulChars || a.ovStart - b.ovStart)[0]
  const pageLocalQuote = normalizeFragmentForHighlight(rawText.slice(bestEntry.ovStart, bestEntry.ovEnd))

  return {
    page: dominantPage,
    quote: pageLocalQuote || boundedDefaultQuote,
    evidenceText: sentence.text,
    region: bestEntry.span.box,
  }
}

export function formatPieceHeader(piece: Pick<ContextPiece, 'page' | 'label'>): string {
  const cleanLabel = piece.label ? sanitizeHeaderText(piece.label) : ''
  if (!cleanLabel) return `第 ${piece.page + 1} 页`
  if (EXACT_CITATION_ID_LIST.test(cleanLabel)) return `[Section: ${cleanLabel}]`
  return `[${cleanLabel}]`
}

export function formatPaperHeader(paperLabel: string): string {
  return `[Paper: ${sanitizeHeaderText(paperLabel)}]`
}

export function buildSentenceCitationPool(
  papers: readonly { documentId?: string; paperLabel?: string }[],
  retrievals: readonly Pick<RetrievalResult, 'context' | 'contextGroups'>[],
): { context: string; citations: Map<string, SentenceCitation> } {
  const citations = new Map<string, SentenceCitation>()
  const groups = retrievals.flatMap((retrieval, index) => {
    const { documentId, paperLabel } = papers[index] ?? {}
    const content = documentId ? retrieval.contextGroups.map(group => group.pieces.flatMap(piece => {
      const { page, text, region, spans, kind } = piece
      const sentences = splitEvidenceSentencesWithOffsets(text, kind)
      const header = formatPieceHeader(piece)
      return sentences.map((sentence, sentenceIndex) => {
        const id = `S${citations.size + 1}`
        const resolved = resolveSentenceLocation(sentence, text, page, region, spans)
        const citation: SentenceCitation = {
          id,
          documentId,
          page: resolved.page,
          quote: resolved.quote,
          ...(resolved.evidenceText && resolved.evidenceText !== resolved.quote ? { evidenceText: resolved.evidenceText } : {}),
          ...(resolved.region ? { region: resolved.region } : {}),
        }
        citations.set(id, citation)
        const promptSentence = escapeReservedCitationMarkers(sentence.text)
        return (sentenceIndex === 0 ? `${header}\n` : '') + `[${id}] ${promptSentence}`
      })
    }).join('\n')).filter(Boolean).join(CONTEXT_GROUP_SEPARATOR) : escapeReservedCitationMarkers(retrieval.context)
    if (!content) return []
    const safePaperHeader = paperLabel ? formatPaperHeader(paperLabel) : undefined
    return [safePaperHeader ? `${safePaperHeader}\n${content}` : content]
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

export function dedupeSentenceCitations(
  text: string,
  previousLength = 0,
  evidenceByLink?: ReadonlyMap<string, string>,
): string {
  if (text.indexOf('](paper-source:') === text.lastIndexOf('](paper-source:')) return text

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
        ...range,
        quote: evidenceByLink?.get(original) ?? source.quote ?? '',
        display: original,
        sourceKey: JSON.stringify([source.documentId, source.startPage, source.endPage, source.region]),
      })
    }
    prose += text.slice(cursor, range.start) + original.replace(/[^\r\n]/g, ' ')
    cursor = range.end
  }
  return renderCitations(text, prose + text.slice(cursor), candidates, group => {
    if (group.length === 1) return group[0].display
    const source = sources.get(group[0].start)!
    const quotes = group.flatMap(item => {
      const s = sources.get(item.start)!
      return [s.quote ?? '', ...(s.additionalQuotes ?? [])]
    })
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
  const text = previous + answer
  const trustedLinks = new Set<string>()
  const evidenceByLink = new Map<string, string>()
  const linkFor = (group: string) => lookup(group, citations).map(({ documentId, page, quote, evidenceText, region }) => {
    const link = `[p${page + 1}](${evidenceHref(documentId, page, region, quote)})`
    trustedLinks.add(link)
    if (evidenceText) evidenceByLink.set(link, evidenceText)
    return link
  }).join('')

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
  const clean = rewriteMarkdown(result, previous.length, prose => prose.replace(SOURCE_REF_DEF, '').replace(BARE_SOURCE, ''), trustedLinks)
  return dedupeSentenceCitations(clean, previous.length, evidenceByLink)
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
    return previous + answer
  }
  if (phase === 'streaming') return previous
  throw new Error('模型未返回有效回答，请重试。')
}
