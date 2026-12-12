import MarkdownIt from 'markdown-it'
import { CONTEXT_GROUP_SEPARATOR } from '../contextTrace'
import type { RetrievalResult } from '../pageIndex'
import { evidenceHref } from '../sourceRef'

export interface SentenceCitation {
  id: string
  documentId: string
  page: number
  quote: string
}

const MAX_QUOTE_LENGTH = 400
const ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:fig|tab|eq|et +al|e\.g|i\.e|vs|dr)\.$/iu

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

  // Join wrapped lines only when the previous line has no terminal punctuation and the next starts lowercase/digit.
  const normalized = text.replace(/([^\r\n。！？!?.])\r?\n([ \t]*[a-z0-9])/g, '$1 $2')
  // PDF line breaks and control characters cannot be part of a source-link quote.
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

export function buildSentenceCitationPool(
  papers: readonly { documentId?: string; paperLabel?: string }[],
  retrievals: readonly Pick<RetrievalResult, 'context' | 'contextGroups'>[],
): { context: string; citations: Map<string, SentenceCitation> } {
  const citations = new Map<string, SentenceCitation>()
  const groups = retrievals.flatMap((retrieval, index) => {
    const { documentId, paperLabel } = papers[index] ?? {}
    const content = documentId ? retrieval.contextGroups.map(group => group.pieces.flatMap(({ page, text }) =>
      splitEvidenceSentences(text).map(quote => {
        const id = `S${citations.size + 1}`
        citations.set(id, { id, documentId, page, quote })
        return `[${id}] ${quote}`
      }),
    ).join('\n')).filter(Boolean).join(CONTEXT_GROUP_SEPARATOR) : retrieval.context
    if (!content) return []
    return [paperLabel ? `[Paper: ${paperLabel.replace(/[\r\n]/g, ' ')}]\n${content}` : content]
  })
  return { context: groups.join(CONTEXT_GROUP_SEPARATOR), citations }
}

interface MarkdownRange {
  start: number
  end: number
  remove?: boolean
}

const markdown = new MarkdownIt()
const inlineRules = markdown.inline.ruler.getRules('').slice()
const sourceLink = /^paper-source:/i

function markdownRanges(text: string): MarkdownRange[] {
  const env = { source: '', offset: 0, ranges: [] as MarkdownRange[] }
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
  }
  return true
})

// Keep adjacent citation markers in one group, tolerating fullwidth brackets and Chinese/ASCII separators.
const CITATION_UNIT = '(?:\\[|【)[ \\t]*[Ss]\\d+(?:[ \\t]*[,，、;；][ \\t]*[Ss]\\d+)*[ \\t]*(?:\\]|】)'
const CITATION_GROUP = new RegExp(`${CITATION_UNIT}(?:[ \\t]*${CITATION_UNIT})*`, 'g')
const CITATIONS_ONLY = new RegExp(`^(?:\\s*${CITATION_UNIT})+\\s*$`)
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

export function materializeSentenceCitations(
  answer: string,
  citations: ReadonlyMap<string, SentenceCitation>,
  previous = '',
): string {
  if (!previous && !/[\[【<]|paper-source:/i.test(answer)) return answer
  // Parse the preceding answer as well, so a continuation can finish an open code block.
  const text = previous + answer
  const trustedLinks = new Set<string>()
  const linkFor = (group: string) => [...new Set((group.match(/[Ss]\d+/g) ?? []).map(id => id.toUpperCase()))].flatMap(id => {
    const citation = citations.get(id)
    if (!citation) return []
    const { documentId, page, quote } = citation
    const link = `[p${page + 1}](${evidenceHref(documentId, page, undefined, quote)})`
    trustedLinks.add(link)
    return [link]
  }).join('')

  const result = rewriteMarkdown(text, previous.length, prose => prose.replace(SOURCE_REF_DEF, '').replace(BARE_SOURCE, '').replace(CITATION_GROUP, linkFor))
  // Removing an ID can join text that Markdown then recognizes as a link.
  return rewriteMarkdown(result, previous.length, prose => prose.replace(SOURCE_REF_DEF, '').replace(BARE_SOURCE, ''), trustedLinks)
}

/** 预览可以暂时为空。流结束时只校验本次生成的内容，续写前的正文不计入。 */
export function renderAnswer(
  answer: string,
  citations: ReadonlyMap<string, SentenceCitation> | undefined,
  phase: 'streaming' | 'final',
  previous = '',
): string {
  if (citations) {
    const content = materializeSentenceCitations(answer, citations, previous)
    if (content.slice(previous.length).trim()) return content
  } else if (answer.trim() && !CITATIONS_ONLY.test(answer)) {
    // 没有编号证据时保留普通文本中的字面编号，但孤立的引用编号无法指向任何来源。
    return previous + answer
  }
  if (phase === 'streaming') return previous
  throw new Error('模型未返回有效回答，请重试。')
}
