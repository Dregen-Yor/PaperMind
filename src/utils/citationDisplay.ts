import MarkdownIt from 'markdown-it'
import { lexicalTokenize } from './lexicalTokenizer'

export const ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:fig|tab|eq|et +al|e\.g|i\.e|vs|dr)\.$/iu

interface MarkdownRange {
  start: number
  end: number
  remove?: boolean
}

const markdown = new MarkdownIt()
const inlineRules = markdown.inline.ruler.getRules('').slice()
const sourceLink = /^paper-source:/i

export function markdownRanges(text: string, protectLinks = false): MarkdownRange[] {
  const env = { protectLinks, source: '', offset: 0, ranges: [] as MarkdownRange[] }
  const lines = [0, ...Array.from(text.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)]
  const blocks = markdown.parse(text, env)
  const codeBlocks: MarkdownRange[] = []
  const boundaries = new Set([0, text.length])
  for (const { type, map } of blocks) {
    if (!map || !['inline', 'fence', 'code_block'].includes(type)) continue
    const start = lines[map[0]]
    const end = lines[map[1]] ?? text.length
    boundaries.add(start)
    boundaries.add(end)
    if (type !== 'inline') codeBlocks.push({ start, end })
  }
  const offsets = [...boundaries].sort((a, b) => a - b)
  let codeIndex = 0
  for (let i = 0; i < offsets.length - 1; i++) {
    const start = offsets[i]
    if (codeBlocks[codeIndex]?.end <= start) codeIndex++
    if (codeBlocks[codeIndex]?.start <= start) continue
    env.source = text.slice(start, offsets[i + 1])
    env.offset = start
    markdown.inline.parse(env.source, markdown, env, [])
  }
  return [...codeBlocks, ...env.ranges].sort((a, b) => a.start - b.start || b.end - a.end)
}

// Use Markdown's decoded destinations so escaped and reference links are checked too.
markdown.inline.ruler.before('text', 'citation_ranges', (state, silent) => {
  const { source, offset, ranges } = state.env
  if (silent || state.src !== source) return false
  const start = state.pos
  const tokenStart = state.tokens.length
  if (!inlineRules.some(rule => rule(state, silent))) return false
  const tokens = state.tokens.slice(tokenStart)
  if (tokens.some(token => sourceLink.test(token.attrGet('href') || token.attrGet('src') || ''))) {
    ranges.push({ start: offset + start, end: offset + state.pos, remove: true })
  } else if (tokens.some(token => token.type === 'code_inline')) {
    ranges.push({ start: offset + start, end: offset + state.pos })
  } else if (state.env.protectLinks && tokens.some(token => token.type === 'link_open' || token.type === 'image')) {
    ranges.push({ start: offset + start, end: offset + state.pos })
  }
  return true
})

export interface CitationRange extends MarkdownRange {
  quote: string
  display: string
  sourceKey?: string
  locator?: string
}

// Prefer matching measurements and distinctive terms. Preserve model order on ties.
function bestCitation(sentence: string, candidates: CitationRange[]): CitationRange {
  if (candidates.length === 1) return candidates[0]
  const words = new Set(lexicalTokenize(sentence))
  let best = candidates[0]
  let highest = -1
  for (const candidate of candidates) {
    let score = 0
    for (const term of new Set(lexicalTokenize(candidate.quote))) {
      if (!words.has(term)) continue
      if (/\d/.test(term)) score += 4
      else if (term.length > 1 && !/^(?:the|and|of|to|in|is|for|on|an|with)$/.test(term)) score++
    }
    if (score > highest) {
      best = candidate
      highest = score
    }
  }
  return best
}

// Streaming previews can end midway through a model citation.
export function hidePartialCitation(text: string, prefix: 'S' | 'W') {
  const tail = /[【\[][^\]】\r\n]*$/.exec(text)
  if (!tail) return text
  const pending = new RegExp('^\\s*(?:' + prefix + '\\d+\\s*[,，、;；–—~至-]\\s*)*(?:' + prefix + '\\d*)?$', 'i')
  return pending.test(tail[0].slice(1)) ? text.slice(0, tail.index) : text
}

// Masking protects offsets and avoids treating punctuation inside links as sentence breaks.
// Only real citation spans (not masked Markdown or the next line) can follow a terminator.
function sentenceWinners(text: string, prose: string, candidates: CitationRange[]) {
  const winners: CitationRange[] = []
  let start = 0
  let index = 0
  for (const match of prose.matchAll(/[。！？!?；;]+[”’」』"')）]*|\.+[”’」』"')）]*(?=\s|$)|[\r\n|]+|$/g)) {
    let end = match.index + match[0].length
    if (end <= start || (match[0] === '.' && ABBREVIATION.test(prose.slice(start, end)))) continue
    if (match[0] === '.' && /^\s*\d+\.$/.test(prose.slice(start, end))) continue
    const first = index
    const terminal = /^[。！？!?；;.]/.test(match[0])
    while (index < candidates.length) {
      const item = candidates[index]
      if (item.start >= end && !(terminal && /^[ \t]*$/.test(text.slice(end, item.start)))) break
      end = Math.max(end, item.end)
      index++
    }
    const valid = candidates.slice(first, index).filter(item => item.display)
    if (valid.length) winners.push(bestCitation(prose.slice(start, end), valid))
    start = end
  }
  return winners
}

type FormatGroup = (group: CitationRange[]) => string

// Keep a run's last marker. Never carry it across an unrelated claim, heading,
// table cell, code block, or image. A newline between consecutive bullets is fine.
export function renderCitations(text: string, prose: string, candidates: CitationRange[], format: FormatGroup) {
  if (!candidates.length) return text
  const winners = sentenceWinners(text, prose, candidates)
  const replacements = new Map<number, string>()
  let run: CitationRange[] = []
  function flush() {
    if (run.length) replacements.set(run.at(-1)!.start, format(run))
    run = []
  }
  const boundary = /(?:^|\n)[ \t]*(?:#{1,6}\s|\*\*[^\n]+\*\*[ \t]*\n|[-=_*]{3,}\s*$)|\||!\[|`{3}|~{3}/m
  for (const winner of winners) {
    const previous = run.at(-1)
    if (previous) {
      const gap = text.slice(previous.end, winner.start)
      // Uncited clauses inside a paragraph do not split a run. A whole intervening
      // block without evidence does, even between two references to the same source.
      const intervening = gap.split(/\r?\n/).slice(1, -1).some(line => line.trim())
      if (!winner.sourceKey || winner.sourceKey !== previous.sourceKey || boundary.test(gap) || intervening) flush()
    }
    run.push(winner)
  }
  flush()

  let result = ''
  let cursor = 0
  for (const link of candidates) {
    if (link.start < cursor) continue // Several IDs can share one marker span.
    const before = text.slice(cursor, link.start)
    const replacement = replacements.get(link.start)
    const next = text[link.end]
    if (replacement) result += before + replacement
    else result += !next || /[\s。！？、，；：,.!?:;]/.test(next) ? before.replace(/[ \t]+$/, '') : before
    cursor = link.end
  }
  return result + text.slice(cursor)
}

/** Keep captions literal even when the source contains Markdown, math delimiters or links. */
export function literal(value: string) {
  return value.replace(/\s+/g, ' ').trim().replace(/[&\\`*_\[\]<>!|$~]/g, c => '&#' + c.charCodeAt(0) + ';')
}

export function citationGroup(prefix: 'S' | 'W') {
  // Keep adjacent citation markers in one group, tolerating fullwidth brackets and Chinese/ASCII separators.
  const unit = `(?:\\[|【)[ \\t]*${prefix}\\d+(?:[ \\t]*[,，、;；–—~至-][ \\t]*${prefix}\\d+)*[ \\t]*(?:\\]|】)`
  const group = new RegExp(`${unit}(?:[ \\t]*${unit})*`, 'gi')
  const only = new RegExp(`^(?:\\s*${unit})+\\s*$`, 'i')
  const id = new RegExp(`${prefix}(\\d+)(?:[ \\t]*[–—~至-][ \\t]*${prefix}(\\d+))?`, 'gi')
  function lookup<T>(markers: string, catalog: ReadonlyMap<string, T>): T[] {
    const ids = new Set<string>()
    for (const [, left, right] of markers.matchAll(id)) {
      const first = Number(left)
      const last = Number(right ?? left)
      // The model controls the bounds. Never expand beyond the current evidence pool.
      if (!catalog.has(prefix + left) || (right && !catalog.has(prefix + right))
        || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first || last - first >= catalog.size) continue
      for (let n = first; n <= last; n++) ids.add(prefix + n)
    }
    return Array.from(ids).flatMap(key => {
      const entry = catalog.get(key)
      return entry === undefined ? [] : [entry]
    })
  }
  return { group, only, lookup }
}
