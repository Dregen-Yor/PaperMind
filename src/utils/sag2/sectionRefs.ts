import { objectMentions } from '../pdfBlocks'

export interface SectionNumberTarget {
  id: string
  parentId?: string
  childIds: string[]
  title: string
  sectionNumber?: string
}

const OBJECT_PREFIX_GUARD = /(?:tables?|tabs?\.?|figures?|figs?\.?|equations?|eqs?\.?|图|圖|表|公式|式)\s*$/i
const DASH_CLASS = '[-\\u2010-\\u2015\\u2212]'
const HYPHEN_UNIT_WORDS = '(?:fold|way|shot|bit|step|stage|layer|dim|head|point|hop|pass|gram|class|year|percent)'
const UNIT_WORDS_CS = '(?:[Ff]old|FOLD|[Ww]ay|WAY|[Ss]hot|SHOT|[Bb]it|BIT|[Ss]tep|STEP|[Ss]tage|STAGE|[Ll]ayer|LAYER|[Dd]im|DIM|[Hh]ead|HEAD|[Pp]oint|POINT|[Hh]op|HOP|[Pp]ass|PASS|[Gg]ram|GRAM|[Cc]lass|CLASS|[Yy]ear|YEAR|[Pp]ercent|PERCENT)'
const HEADING_HYPHEN_UNIT_REJECT = `(?!\\s*${DASH_CLASS}\\s*${HYPHEN_UNIT_WORDS}\\b)`
const HYPHEN_UNIT_MODIFIER_REJECT = `(?!${DASH_CLASS}[a-z]|\\s*${DASH_CLASS}\\s*${UNIT_WORDS_CS}\\b)`
const HEADING_RANGE_MEASURE_REJECT = `(?!\\s*${DASH_CLASS}\\s*\\d+(?:\\.\\d+)?(?:\\s*[%％倍×]|\\s*${DASH_CLASS}\\s*${HYPHEN_UNIT_WORDS}\\b))`
const HYPHEN_RANGE_MEASURE_REJECT = `(?!\\s*${DASH_CLASS}\\s*\\d+(?:\\.\\d+)?(?:\\s*[%％倍×]|${DASH_CLASS}[a-z]|\\s*${DASH_CLASS}\\s*${UNIT_WORDS_CS}\\b))`
const HEADING_SUFFIX_REJECT = `(?!\\.\\d)(?![A-Za-z0-9])(?!\\s*[%％倍×])${HEADING_HYPHEN_UNIT_REJECT}${HEADING_RANGE_MEASURE_REJECT}`
const SUFFIX_REJECT = `(?!\\.\\d)(?![A-Za-z0-9])(?!\\s*[%％倍×])${HYPHEN_UNIT_MODIFIER_REJECT}${HYPHEN_RANGE_MEASURE_REJECT}`

const EXPLICIT_SECTION_HEADING_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:(?:sections?|chapters?|secs?|chs?)\\.?\\s+|(?:sections?|chapters?|secs?\\.?|chs?\\.?)(?=\\d)|§\\s*)(\\d+(?:\\.\\d+)*)${HEADING_SUFFIX_REJECT}(?=$|[\\s.:：\\-–—)）])`, 'i'),
  /^第\s*(\d+(?:\.\d+)*)(?!\.\d)\s*(?:小节|章节|部分|节|章)(?!\s*[%％倍×])/u,
]

const EXPLICIT_APPENDIX_HEADING_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:(?:appendix|app\\.?)\\s+|app\\.\\s*)([A-Z](?:\\.\\d+)*|\\d+(?:\\.\\d+)*)${HEADING_SUFFIX_REJECT}(?=$|[\\s.:：\\-–—)）])`, 'i'),
  // Compact uppercase appendix heading (`AppendixA`, `AppendixA.2`, `AppA`): letter must be uppercase `[A-Z]`.
  new RegExp(`^(?:[Aa][Pp][Pp][Ee][Nn][Dd][Ii][Xx]|[Aa][Pp][Pp])([A-Z](?:\\.\\d+)*|\\d+(?:\\.\\d+)*)${SUFFIX_REJECT}(?=$|[\\s.:：\\-–—)）])`),
  new RegExp(`^附录\\s*([A-Z](?:\\.\\d+)*|\\d+(?:\\.\\d+)*)${HEADING_SUFFIX_REJECT}`, 'i'),
  // Bare dotted appendix heading (case-sensitive): `A.1 Lemma`, `A.2. Results`.
  new RegExp(`^([A-Z]\\.\\d+(?:\\.\\d+)*)${SUFFIX_REJECT}(?=$|[\\s.:：\\-–—)）])`),
  // Bare single-letter appendix heading with explicit delimiter (case-sensitive, excludes author initials `A. B. Smith` and articles `A New Method`).
  /^([A-Z])(?:\.(?!\d)(?=$|\s+(?![A-Z]\.))|[:：)）](?=$|\s|\S))/,
]

const MAXIMAL_BARE_NUMERIC = /^(\d+(?:\.\d+)*)/
const VALID_BARE_NUMERIC_REST = /^(?:$|[\s:：\-–—)）]|\.(?!\d)|(?:小节|章节|部分|节|章)|[\p{Script=Han}])/u
const REJECTED_NUMERIC_REST = new RegExp(`^(?:\\s*[%％倍×]|[A-Za-z]|${DASH_CLASS}[a-z]|\\s*${DASH_CLASS}\\s*${UNIT_WORDS_CS}\\b|\\s*${DASH_CLASS}\\s*\\d+(?:\\.\\d+)?(?:\\s*[%％倍×]|${DASH_CLASS}[a-z]|\\s*${DASH_CLASS}\\s*${UNIT_WORDS_CS}\\b))`, 'u')

const NUM_TOKEN = `(\\d+(?:\\.\\d+)*)${SUFFIX_REJECT}`
const STRONG_LIST_SEP = /^(?:\s*,\s*(?:and|&)\s+|\s+(?:and|&)\s+|\s*[、和与及]\s*)/i
const COMMA_LIST_SEP = /^\s*[,，]\s*/
const ZH_SECTION_NOUN_RE = /(?:小节|章节|部分|节|章)(?!\s*[%％倍×])/gu

const ANCHORED_NUM = new RegExp(`^${NUM_TOKEN}`)
const ANCHORED_UPPER_APP = new RegExp(`^([A-Z](?:\\.\\d+)*)${SUFFIX_REJECT}`)
const ANCHORED_DOTTED_LOWER_APP = new RegExp(`^([a-z]\\.\\d+(?:\\.\\d+)*)${SUFFIX_REJECT}`)

export function normalizeSectionNumber(value: string): string {
  const clean = value.normalize('NFKC').trim().replace(/\.+$/, '')
  if (!clean) return ''
  if (/^appendix:/i.test(clean)) {
    const rest = clean.slice('appendix:'.length).trim().replace(/\.+$/, '').toUpperCase()
    if (!rest) return ''
    return /^\d/.test(rest) ? `appendix:${rest}` : rest
  }
  return clean.toUpperCase()
}

function normalizeAppendixValue(raw: string): string {
  const norm = raw.normalize('NFKC').trim().replace(/\.+$/, '').toUpperCase()
  if (!norm) return ''
  return /^\d/.test(norm) ? `appendix:${norm}` : norm
}

/**
 * Format a canonical target key (`section:4.4`, `appendix:A`, `appendix:1`) preserving
 * structural category so numeric appendices (`附录1`) never collide with numbered sections (`1 方法`).
 */
export function formatScopeSectionKey(ref: string): string {
  const norm = normalizeSectionNumber(ref)
  if (norm.startsWith('appendix:')) return norm
  if (/^[A-Z]/.test(norm)) return `appendix:${norm}`
  return `section:${norm}`
}

/**
 * Extract canonical section or appendix number from a heading title.
 * Numeric appendices (`附录1`, `Appendix 1`) preserve their `appendix:` category (`appendix:1`)
 * so they never collide with ordinary section numbers (`1 方法`).
 * Bare single-letter appendix headings (`A. Proofs`, `B. Details`) are recognized while rejecting
 * ordinary sentences (`A New Method for Reasoning`) and author initials (`A. B. Smith`).
 */
export function extractSectionNumber(title: string): string | undefined {
  const normalized = title.normalize('NFKC').trim()
  if (!normalized) return undefined

  for (const pattern of EXPLICIT_SECTION_HEADING_PATTERNS) {
    const match = pattern.exec(normalized)
    if (match?.[1]) return normalizeSectionNumber(match[1])
  }
  for (const pattern of EXPLICIT_APPENDIX_HEADING_PATTERNS) {
    const match = pattern.exec(normalized)
    if (match?.[1]) return normalizeAppendixValue(match[1])
  }

  const numMatch = MAXIMAL_BARE_NUMERIC.exec(normalized)
  if (!numMatch) return undefined
  const num = normalizeSectionNumber(numMatch[1])
  const rest = normalized.slice(numMatch[0].length)
  if (REJECTED_NUMERIC_REST.test(rest)) return undefined
  if (/^\d{4}$/.test(num)) return undefined
  if (!VALID_BARE_NUMERIC_REST.test(rest)) return undefined
  return num
}

/** Strip a leading section/appendix number prefix for title comparison. */
export function stripSectionPrefix(title: string): string {
  const normalized = title.normalize('NFKC').trim()
  for (const pattern of [...EXPLICIT_SECTION_HEADING_PATTERNS, ...EXPLICIT_APPENDIX_HEADING_PATTERNS]) {
    if (pattern.test(normalized)) {
      return normalized.replace(pattern, '').replace(/^[\s.:：\-–—)）]+/, '').trim()
    }
  }
  const num = extractSectionNumber(normalized)
  if (num) {
    const numMatch = MAXIMAL_BARE_NUMERIC.exec(normalized)
    if (numMatch) {
      return normalized
        .slice(numMatch[0].length)
        .replace(/^(?:\s*(?:小节|章节|部分|节|章))?[\s.:：\-–—)）]*/, '')
        .trim()
    }
  }
  return normalized
}

function scanCoordinatedList(
  text: string,
  startCursor: number,
  isPlural: boolean,
  nextHasOwnPrefix: RegExp,
  sameCategoryPrefix: RegExp,
  parseItem: (slice: string, isFirst: boolean) => { value: string; length: number } | null,
): Array<{ index: number; end: number; value: string }> {
  const first = parseItem(text.slice(startCursor), true)
  if (!first) return []
  const items: Array<{ index: number; end: number; value: string }> = [{ index: startCursor, end: startCursor + first.length, value: first.value }]
  let scan = startCursor + first.length
  const pendingComma: Array<{ index: number; end: number; value: string }> = []
  let sawTerminalConjunction = false

  while (scan < text.length) {
    const rest = text.slice(scan)
    const strongSep = STRONG_LIST_SEP.exec(rest)
    const commaSep = strongSep ? null : COMMA_LIST_SEP.exec(rest)
    const sep = strongSep ?? commaSep
    if (!sep) break
    // Once a terminating conjunction (`and`/`&`/`和`/`与`/`及`) completes, stop on bare commas
    // so trailing numerical clauses (`In Sections 1 and 2, 3 models...`) are never consumed.
    if (commaSep && sawTerminalConjunction) break

    const itemStart = scan + sep[0].length
    const nextRest = text.slice(itemStart)
    if (nextHasOwnPrefix.test(nextRest)) {
      // Flush buffered comma-separated items when a terminating conjunction introduces another explicit
      // prefix of the same category (e.g. `Section 1, 2, and Section 3` -> keeps `2`).
      if (strongSep && sameCategoryPrefix.test(nextRest) && pendingComma.length > 0) {
        for (const buffered of pendingComma) items.push(buffered)
        pendingComma.length = 0
      }
      break
    }

    const parsed = parseItem(nextRest, false)
    if (!parsed) break

    const entry = { index: itemStart, end: itemStart + parsed.length, value: parsed.value }
    if (strongSep) {
      if (!/^\s*、\s*$/.test(strongSep[0])) sawTerminalConjunction = true
      for (const buffered of pendingComma) items.push(buffered)
      pendingComma.length = 0
      items.push(entry)
    } else if (isPlural) {
      items.push(entry)
    } else {
      // On singular prefixes, buffer bare comma items and admit ONLY if terminated by an explicit conjunction.
      pendingComma.push(entry)
    }
    scan = itemStart + parsed.length
  }

  return items
}

const NEXT_SECTION_PREFIX = /^(?:(?:sections?|chapters?|secs?|chs?)\.?\s+|(?:sections?|chapters?|secs?\.?|chs?\.?)(?=\d)|§\s*|(?:appendices|appendix|app\.?)\s+|app\.\s*|(?:appendix|app)(?=[A-Z](?:\.\d+)*(?![A-Za-z0-9])|\d)|附录|第\s*\d)/i
const SAME_NUMERIC_SECTION_PREFIX = /^(?:(?:sections?|chapters?|secs?|chs?)\.?\s+|(?:sections?|chapters?|secs?\.?|chs?\.?)(?=\d)|§\s*|第\s*\d)/i
const SAME_APPENDIX_PREFIX = /^(?:(?:appendices|appendix|app\.?)\s+|app\.\s*|(?:appendix|app)(?=[A-Z](?:\.\d+)*(?![A-Za-z0-9])|\d)|附录)/i

/**
 * Character-based monotonic backward parser for a dotted numeric token ending at `end` (no lookback cap, O(L)).
 */
function parseBackwardNumericToken(text: string, end: number): { start: number; value: string } | null {
  let i = end
  if (i <= 0 || text[i - 1] < '0' || text[i - 1] > '9') return null
  while (i > 0) {
    const ch = text[i - 1]
    if (ch >= '0' && ch <= '9') {
      i--
      continue
    }
    if (ch === '.' && i >= 2 && text[i - 2] >= '0' && text[i - 2] <= '9') {
      i--
      continue
    }
    break
  }
  if (i > 0 && /[A-Za-z0-9._\p{Pd}\u2212]/u.test(text[i - 1])) return null
  return { start: i, value: normalizeSectionNumber(text.slice(i, end)) }
}

/**
 * Character-based monotonic backward parser for a list separator ending at `end` (no regex backtracking).
 * Distinguishes bare commas (`,` / `，`, which can also mark Chinese clause breaks) from strong
 * list conjunctions (`、` / `和` / `与` / `及` / `&` / `and`).
 */
function parseBackwardListSeparator(text: string, end: number): { before: number; kind: 'comma' | 'strong' } | null {
  let i = end
  while (i > 0 && /\s/.test(text[i - 1])) i--
  if (i <= 0) return null
  const last = text[i - 1]
  if (last === '，' || last === ',') {
    i--
    while (i > 0 && /\s/.test(text[i - 1])) i--
    return { before: i, kind: 'comma' }
  }
  if (last === '、' || last === '和' || last === '与' || last === '及' || last === '&') {
    i--
    if (last === '&') {
      while (i > 0 && /\s/.test(text[i - 1])) i--
      if (i > 0 && text[i - 1] === ',') i--
    }
    while (i > 0 && /\s/.test(text[i - 1])) i--
    return { before: i, kind: 'strong' }
  }
  if (i >= 3 && text.slice(i - 3, i).toLowerCase() === 'and' && (i === 3 || /[\s,]/.test(text[i - 4]))) {
    i -= 3
    while (i > 0 && /\s/.test(text[i - 1])) i--
    if (i > 0 && text[i - 1] === ',') i--
    while (i > 0 && /\s/.test(text[i - 1])) i--
    return { before: i, kind: 'strong' }
  }
  return null
}

/**
 * Extract explicit section and appendix references from a user query or prose cross-reference.
 * Supports formal, abbreviated (`Sec 4.4`, `Ch 4`, `App A`), compact (`Section4.4`), colloquial,
 * and coordinated list forms (`Sections 4.4 and 4.5`, `Section 1, 2, and Section 3`, `Appendices A and B`,
 * `附录 A.2 和 B.3`, `附录1`) while rejecting percentages, multiples (`×`/`倍`), versions, object numbers,
 * bare comma clause continuations, and lowercase articles.
 */
export function extractSectionReferences(text: string): string[] {
  const normalized = text.normalize('NFKC')
  const matches: Array<{ index: number; value: string }> = []
  // Track source ranges claimed by object mentions (`图1、2`, `表1、2`) and appendices (`附录1、2`, `Appendix 1`)
  // so Chinese backward section scanning never misreads their continuation numbers as sections.
  const rawClaimedRanges: Array<[number, number]> = objectMentions(normalized).map(m => [m.start, m.end])
  const ZH_SECTION_NOUN_FOLLOW = /^\s*(?:小节|章节|部分|节|章)/

  // 1. English numeric sections & chapters ("Section 4.4", "Section4.4", "Sec 4.4", "Ch 4", "Sections 1, 2, and 3.1", "§4.6")
  const enSectionPrefix = /(?<![A-Za-z0-9.])((?:sections?|chapters?|secs?|chs?)\.?\s+|(?:sections?|chapters?|secs?\.?|chs?\.?)(?=\d)|§\s*)/gi
  for (const pm of normalized.matchAll(enSectionPrefix)) {
    const idx = pm.index ?? 0
    if (OBJECT_PREFIX_GUARD.test(normalized.slice(Math.max(0, idx - 20), idx))) continue
    const rawPrefix = pm[1].trim()
    const isPlural = /^(?:sections|chapters|secs\.?|chs\.?)$/i.test(rawPrefix)
    const found = scanCoordinatedList(
      normalized,
      idx + pm[0].length,
      isPlural,
      NEXT_SECTION_PREFIX,
      SAME_NUMERIC_SECTION_PREFIX,
      slice => {
        const m = ANCHORED_NUM.exec(slice)
        return m?.[1] ? { value: normalizeSectionNumber(m[1]), length: m[0].length } : null
      },
    )
    for (const item of found) matches.push({ index: item.index, value: item.value })
  }

  // 2. English appendices ("Appendix A", "AppendixA.2", "App A", "AppA", "Appendices A and B", "Appendix 1")
  // Compact forms (`AppendixA`, `AppA`) require strictly uppercase `[A-Z]` or digits so words like `apps`/`apple` never match.
  const enAppendixPrefix = /(?<![A-Za-z0-9.])((?:[Aa][Pp][Pp][Ee][Nn][Dd][Ii](?:[Xx]|[Cc][Ee][Ss])|[Aa][Pp][Pp]\.?)\s+|[Aa][Pp][Pp]\.\s*|(?:[Aa][Pp][Pp][Ee][Nn][Dd][Ii][Xx]|[Aa][Pp][Pp])(?=[A-Z](?:\.\d+)*(?!\.\d)(?![A-Za-z0-9])(?!\s*[%％倍×])|\d))/g
  for (const pm of normalized.matchAll(enAppendixPrefix)) {
    const idx = pm.index ?? 0
    if (OBJECT_PREFIX_GUARD.test(normalized.slice(Math.max(0, idx - 20), idx))) continue
    const rawPrefix = pm[1].trim()
    const isPlural = /^appendices$/i.test(rawPrefix)
    let firstWasNumeric = false
    const found = scanCoordinatedList(
      normalized,
      idx + pm[0].length,
      isPlural,
      NEXT_SECTION_PREFIX,
      SAME_APPENDIX_PREFIX,
      (slice, isFirst) => {
        const upper = ANCHORED_UPPER_APP.exec(slice)
        if (upper?.[1] && (!firstWasNumeric || isFirst)) {
          return { value: normalizeAppendixValue(upper[1]), length: upper[0].length }
        }
        const dottedLower = isFirst ? ANCHORED_DOTTED_LOWER_APP.exec(slice) : null
        if (dottedLower?.[1]) {
          return { value: normalizeAppendixValue(dottedLower[1]), length: dottedLower[0].length }
        }
        const num = ANCHORED_NUM.exec(slice)
        if (num?.[1] && (isFirst || firstWasNumeric)) {
          // Do not consume a continuation number followed immediately by a Chinese section noun (`Appendix 1 和 3.2节`).
          if (!isFirst && ZH_SECTION_NOUN_FOLLOW.test(slice.slice(num[0].length))) return null
          if (isFirst) firstWasNumeric = true
          return { value: normalizeAppendixValue(num[1]), length: num[0].length }
        }
        return null
      },
    )
    for (const item of found) {
      matches.push({ index: item.index, value: item.value })
      rawClaimedRanges.push([item.index, item.end])
    }
  }

  // 3. Chinese appendices ("附录A", "附录 A.2 和 B.3", "附录1、2") — scan before Chinese sections so claimed ranges protect continuation numbers.
  const zhAppendixPrefix = /附录\s*/g
  for (const pm of normalized.matchAll(zhAppendixPrefix)) {
    const idx = pm.index ?? 0
    let firstWasNumeric = false
    const found = scanCoordinatedList(
      normalized,
      idx + pm[0].length,
      false,
      NEXT_SECTION_PREFIX,
      SAME_APPENDIX_PREFIX,
      (slice, isFirst) => {
        const upper = ANCHORED_UPPER_APP.exec(slice)
        if (upper?.[1] && (!firstWasNumeric || isFirst)) {
          return { value: normalizeAppendixValue(upper[1]), length: upper[0].length }
        }
        const num = ANCHORED_NUM.exec(slice)
        if (num?.[1] && (isFirst || firstWasNumeric)) {
          // Do not consume a continuation number followed immediately by a Chinese section noun (`比较附录1和3.2节`).
          if (!isFirst && ZH_SECTION_NOUN_FOLLOW.test(slice.slice(num[0].length))) return null
          if (isFirst) firstWasNumeric = true
          return { value: normalizeAppendixValue(num[1]), length: num[0].length }
        }
        return null
      },
    )
    for (const item of found) {
      matches.push({ index: item.index, value: item.value })
      rawClaimedRanges.push([item.index, item.end])
    }
  }

  // Merge claimed ranges once so every overlap query runs in O(log R) instead of O(R).
  const mergedClaimed: Array<[number, number]> = []
  if (rawClaimedRanges.length > 0) {
    rawClaimedRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    for (const [rs, re] of rawClaimedRanges) {
      const prev = mergedClaimed.at(-1)
      if (prev && rs <= prev[1]) {
        if (re > prev[1]) prev[1] = re
      } else {
        mergedClaimed.push([rs, re])
      }
    }
  }
  const overlapsClaimedRange = (start: number, end: number): boolean => {
    let lo = 0
    let hi = mergedClaimed.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const [rs, re] = mergedClaimed[mid]
      if (end <= rs) hi = mid - 1
      else if (start >= re) lo = mid + 1
      else return true
    }
    return false
  }

  // 4 & 5. Chinese formal & colloquial sections ("第4.4节", "比较第1和第2节", "第1、第2和第3节", "第1、2、...、60节", "4.4部分")
  // Monotonic character-based backward scan anchored on the Chinese section noun (O(N), zero lookback limit, zero backtracking!).
  // Excludes any source range already claimed by object mentions or appendices (`比较图1、2和第3节`, `比较图1，2和第3节`,
  // `比较附录1、2和第3节`, `比较 Appendix 1 和第2节`) and never crosses bare comma clause boundaries without a leading `第`
  // (`基线得分为1，第2节中报告的结果如何？` -> `['2']`).
  for (const nounMatch of normalized.matchAll(ZH_SECTION_NOUN_RE)) {
    const nounIdx = nounMatch.index ?? 0
    let end = nounIdx
    while (end > 0 && /\s/.test(normalized[end - 1])) end--
    const collected: Array<{ index: number; value: string; hasDiPrefix: boolean; isAnchor: boolean }> = []
    const pendingComma: Array<{ index: number; value: string }> = []
    let inPendingComma = false

    while (end > 0) {
      const numTok = parseBackwardNumericToken(normalized, end)
      if (!numTok) break
      let itemStart = numTok.start
      let probe = itemStart
      while (probe > 0 && /\s/.test(normalized[probe - 1])) probe--
      const hasDiPrefix = probe > 0 && normalized[probe - 1] === '第'
      if (hasDiPrefix) {
        itemStart = probe - 1
      }
      const guardSlice = normalized.slice(Math.max(0, itemStart - 24), itemStart)
      const isClaimedOrOtherKind = (!hasDiPrefix && overlapsClaimedRange(numTok.start, end))
        || OBJECT_PREFIX_GUARD.test(guardSlice)
        || /附录\s*$/.test(guardSlice)
      if (isClaimedOrOtherKind) {
        pendingComma.length = 0
        if (inPendingComma) {
          // Unprefixed trailing item attached via comma to an object/appendix (`比较图1，2和第3节`) belongs to that
          // object/appendix rather than the section list.
          const tail = collected.at(-1)
          if (tail && !tail.isAnchor && !tail.hasDiPrefix) {
            collected.pop()
          }
        }
        break
      }

      const isAnchor = collected.length === 0 && pendingComma.length === 0
      if (inPendingComma) {
        if (hasDiPrefix) {
          for (const buffered of pendingComma) {
            collected.push({ ...buffered, hasDiPrefix: false, isAnchor: false })
          }
          pendingComma.length = 0
          inPendingComma = false
          collected.push({ index: numTok.start, value: numTok.value, hasDiPrefix: true, isAnchor })
        } else {
          pendingComma.push({ index: numTok.start, value: numTok.value })
        }
      } else {
        collected.push({ index: numTok.start, value: numTok.value, hasDiPrefix, isAnchor })
      }

      const sep = parseBackwardListSeparator(normalized, itemStart)
      if (sep === null) {
        break
      }
      // Check claimed object/appendix ranges BEFORE requiring a bare numeric token, so compact or
      // parenthesized object/appendix heads (`比较Fig.1，2和第3节`, `比较公式(1)，2和第3节`, `比较Appendix1，2和第3节`)
      // trigger the same aborted comma-list cleanup as spaced heads (`比较图1，2和第3节`).
      if (sep.before > 0 && overlapsClaimedRange(sep.before - 1, sep.before)) {
        pendingComma.length = 0
        if (inPendingComma || sep.kind === 'comma') {
          const tail = collected.at(-1)
          if (tail && !tail.isAnchor && !tail.hasDiPrefix) {
            collected.pop()
          }
        }
        break
      }
      if (!parseBackwardNumericToken(normalized, sep.before)) {
        break
      }
      if (sep.kind === 'comma') {
        inPendingComma = true
      }
      end = sep.before
    }

    for (let k = collected.length - 1; k >= 0; k--) {
      matches.push({ index: collected[k].index, value: collected[k].value })
    }
  }

  matches.sort((a, b) => a.index - b.index)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of matches) {
    if (seen.has(item.value)) continue
    seen.add(item.value)
    out.push(item.value)
  }
  return out
}

/** Return true when `ancestor` is a proper dotted numeric prefix of `descendant` (`4` for `4.4`, `appendix:1` for `appendix:1.2`). */
export function isNumericAncestor(ancestor: string | undefined, descendant: string | undefined): boolean {
  if (!ancestor || !descendant) return false
  const a = normalizeSectionNumber(ancestor)
  const d = normalizeSectionNumber(descendant)
  return d.length > a.length + 1 && d.startsWith(`${a}.`)
}

/** Return the numeric parent prefix of a dotted section number (`4.4` -> `4`, `A.2.1` -> `A.2`, `appendix:1.2` -> `appendix:1`). */
export function parentSectionNumber(sectionNumber: string | undefined): string | undefined {
  if (!sectionNumber) return undefined
  const prefix = sectionNumber.startsWith('appendix:') ? 'appendix:' : ''
  const body = prefix ? sectionNumber.slice(prefix.length) : sectionNumber
  const dot = body.lastIndexOf('.')
  return dot > 0 ? `${prefix}${body.slice(0, dot)}` : undefined
}

/** Resolve explicit section numbers / appendix identifiers (e.g. `4.4`, `A`, `A.2`, `appendix:1`) to section IDs. */
export function matchSectionReferences(
  sections: readonly SectionNumberTarget[],
  refs: readonly string[],
): string[] {
  if (!refs.length) return []
  const wanted = new Set(refs.map(normalizeSectionNumber).filter(Boolean))
  if (!wanted.size) return []

  const matched: string[] = []
  for (const section of sections) {
    const ownNum = section.sectionNumber
      ? normalizeSectionNumber(section.sectionNumber)
      : extractSectionNumber(section.title)
    if (ownNum && wanted.has(ownNum)) {
      matched.push(section.id)
    }
  }
  return matched
}

/**
 * Expand section IDs to include all descendants via `childIds`, deduplicated while
 * preserving canonical document section order.
 */
export function expandSectionSubtree(
  sections: readonly SectionNumberTarget[],
  rootIds: readonly string[],
): string[] {
  if (!rootIds.length) return []
  const byId = new Map(sections.map(s => [s.id, s]))
  const included = new Set<string>()
  const stack = [...rootIds]
  while (stack.length) {
    const id = stack.pop()!
    if (included.has(id)) continue
    const node = byId.get(id)
    if (!node) continue
    included.add(id)
    for (const childId of node.childIds) {
      if (!included.has(childId)) stack.push(childId)
    }
  }
  return sections.filter(s => included.has(s.id)).map(s => s.id)
}

/**
 * Format a heading path for metadata/display while always preserving the leaf heading intact.
 * When `maxChars` is supplied and exceeded, distant ancestors are trimmed from the left first.
 */
export function formatHeadingPath(headingPath: readonly string[], maxChars?: number): string {
  const clean = headingPath.map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!clean.length) return ''
  const full = clean.join(' > ')
  if (maxChars === undefined || full.length <= maxChars) return full

  const leaf = clean[clean.length - 1]
  if (leaf.length >= maxChars) return leaf

  const kept: string[] = [leaf]
  let used = leaf.length
  for (let i = clean.length - 2; i >= 0; i--) {
    const candidate = clean[i]
    const ellipsisPrefix = i > 0 ? 4 : 0 // '… > '
    if (used + 3 + candidate.length + ellipsisPrefix <= maxChars) {
      kept.unshift(candidate)
      used += 3 + candidate.length
    } else {
      return `… > ${kept.join(' > ')}`
    }
  }
  return kept.join(' > ')
}
