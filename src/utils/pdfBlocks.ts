import type { PdfBox, PdfContentBlock, PdfTextElement } from '../types/pdfAnalysis'

export const right = (box: PdfBox) => box.x + box.width
export const bottom = (box: PdfBox) => box.y + box.height
export const centerY = (box: PdfBox) => box.y + box.height / 2
export const overlapX = (a: PdfBox, b: PdfBox) => Math.min(right(a), right(b)) - Math.max(a.x, b.x)
export const overlapY = (a: PdfBox, b: PdfBox) => Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y)

export function union(a: PdfBox, b: PdfBox): PdfBox {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y)
  return { x, y, width: Math.max(right(a), right(b)) - x, height: Math.max(bottom(a), bottom(b)) - y }
}

export interface Line {
  box: PdfBox
  text: string
  memberIds: string[]
  kind: PdfContentBlock['kind']
  caption?: { kind: 'figure' | 'table', label: string }
}

const number = /(?:(?:[A-Z]\.?\s*)?\d+(?:[.-]\d+)*[a-z]?|[IVXLCDM]+|[一二三四五六七八九十]+)/i
const labelPattern = new RegExp('^(fig(?:ure)?\\.?|图|圖|tab(?:le)?\\.?|表)\\s*' + number.source, 'i')
const math = /[=≈≤≥≠∑∫∏→∝≜≡]/
export const equationNumber = /[（(]\s*(?:[A-Z]\.?\s*)?\d+(?:\.\d+)*[a-z]?\s*[)）]$/i

export function parseCaptionLabel(text: string): Line['caption'] {
  const match = labelPattern.exec(text)
  if (!match) return
  // A sentence that mentions a figure is not, by itself, a caption.
  const rest = text.slice(match[0].length)
  if (rest && !/^[\s:：.．、|–—-]/.test(rest)) return
  if (/^\s*(?:(?:shows?|illustrates?|is|presents?|displays?|gives?|depicts?|compares?|reports?|lists?|summarizes?|and|in)\b|所示|中|显示|展示|给出|为)/i.test(rest)) return
  return { kind: /^(?:t|表)/i.test(match[1]) ? 'table' : 'figure', label: match[0] }
}

export function marginKey(line: Line) {
  return line.box.y < 0.08 || bottom(line.box) > 0.92
    ? line.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase() : ''
}

/** Join runs on the same baseline, keeping gutters and table cells separate. */
export function buildLines(runs: PdfTextElement[]): Line[] {
  const lines: Line[] = []
  const sorted = runs.filter(t => t.text.trim()).sort((a, b) => centerY(a.box) - centerY(b.box))
  for (let start = 0; start < sorted.length;) {
    const first = sorted[start].box
    let end = start + 1
    while (end < sorted.length && centerY(sorted[end].box) - centerY(first) < 0.43 * first.height) end++
    const row = sorted.slice(start, end).sort((a, b) => a.box.x - b.box.x)
    let last: Line | undefined
    for (const run of row) {
      const value = run.text.trim()
      const gap = last ? run.box.x - right(last.box) : 0
      if (last && gap < Math.min(0.024, 1.6 * run.box.height)) {
        last.text += (gap > 0.001 || /^\s/.test(run.text) ? ' ' : '') + value
        last.box = union(last.box, run.box)
        last.memberIds.push(run.id)
      } else {
        last = { box: run.box, text: value, memberIds: [run.id], kind: 'paragraph' }
        lines.push(last)
      }
    }
    start = end
  }
  return lines
}

export function classifyLines(lines: Line[], repeated: Set<string>, typical: number, headingIds: Set<string>) {
  for (const line of lines) {
    const key = marginKey(line)
    const { box, text } = line
    line.caption = parseCaptionLabel(text)
    if (line.caption) line.kind = 'caption'
    else if (key && (repeated.has(key) || key === '#')) line.kind = box.y < 0.08 ? 'header' : 'footer'
    else if (text.length < 160 && math.test(text) && (equationNumber.test(text)
      || (!/[\u4e00-\u9fff]|[A-Za-z]{6}|[.!?]$/.test(text) && text.length < 65))) line.kind = 'formula'
    else if (line.memberIds.some(id => headingIds.has(id)) || text.length < 120 && (box.height > typical * 1.28
      || /^(?:abstract|references|摘要|参考文献|\d+(?:\.\d+)*\.?\s+[A-Z][^.]{1,60})$/i.test(text))) line.kind = 'heading'
  }
  return wrapCaptions(lines, typical)
}

const sentenceEnd = /[。！？.!?]$/
const proseStart = /^(?:(?:We|(?:In this|This) (?:section|paper|study)|In the following)\b|我们|本文|本节|本研究)/

function wrapCaptions(lines: Line[], typical: number) {
  const joined = new Set<Line>()
  let count = 0
  for (const [index, head] of lines.entries()) {
    if (!head.caption) continue
    if (++count > 48) break
    // Compare successive baselines with the original single-line height.
    // Ignore unrelated columns, but never skip an intervening row in this one.
    const first = head.box
    let last = first
    for (let i = index + 1; i < lines.length; i++) {
      const line = lines[i]
      const { box } = line
      if (box.y - first.y > 12 * first.height) break
      if (overlapX(first, box) <= 0) continue
      const gap = box.y - bottom(last)
      if (joined.has(line) || line.kind !== 'paragraph' || gap < -0.002 || gap > 0.55 * first.height
        || proseStart.test(line.text)
        || Math.abs(box.height - first.height) > 0.14 * first.height
        || Math.abs(first.x - box.x) > 0.015 || right(box) > right(first) + 0.045) break
      // A second cell inside the caption width identifies a row, not a wrap.
      const next = lines[i + 1]
      if (next && overlapX(first, next.box) > 0 && overlapX(box, next.box) <= 0
        && overlapY(box, next.box) > 0.5 * box.height) break
      // At a sentence boundary require stronger layout evidence: a short
      // closing line, smaller caption type, or an explicit panel marker.
      if (sentenceEnd.test(head.text)) {
        const closing = box.width < 0.92 * first.width && sentenceEnd.test(line.text)
        if (last.width < 0.92 * first.width || Math.abs(first.x - box.x) > 0.005
          || (!closing && first.height >= 0.94 * typical && !/^[（(][a-z0-9][)）]/i.test(line.text))) break
      }
      head.memberIds.push(...line.memberIds)
      head.text += '\n' + line.text
      head.box = union(head.box, box)
      last = box
      joined.add(line)
    }
  }
  return lines.filter(line => !joined.has(line))
}

export function readingOrder(blocks: PdfContentBlock[]) {
  const ordered: PdfContentBlock[] = []
  const left: PdfContentBlock[] = [], other: PdfContentBlock[] = []
  function flush() {
    ordered.push(...left, ...other)
    left.length = other.length = 0
  }
  for (const block of blocks.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)) {
    const box = block.box
    if (box.x <= 0.46 && right(box) >= 0.54) {
      flush()
      ordered.push(block)
    } else (box.x + box.width / 2 < 0.5 ? left : other).push(block)
  }
  flush()
  return ordered
}

export function paragraphs(blocks: PdfContentBlock[]) {
  const result: PdfContentBlock[] = []
  for (const block of readingOrder(blocks)) {
    const last = result.at(-1)
    const gap = last && block.box.y - bottom(last.box)
    if (last?.kind === 'paragraph' && block.kind === 'paragraph' && gap !== undefined && gap >= -0.002
      && gap < block.box.height * 0.95 && Math.abs(block.box.x - last.box.x) < 0.018
      && overlapX(block.box, last.box) > 0.05) {
      last.text += '\n' + block.text
      last.memberIds.push(...block.memberIds)
      last.box = union(last.box, block.box)
    } else result.push(block)
  }
  return result
}

export function objectMentions(text: string) {
  const pattern = new RegExp('(\\bfig(?:ure)?\\.?|图|圖|\\btab(?:le)?\\.?|表|\\beq(?:uation)?\\.?|公式|式)\\s*(?:[（(]\\s*)?(' + number.source + ')(?![a-z0-9])', 'gi')
  return [...text.matchAll(pattern)].map(match => {
    const kind = /^(?:t|表)/i.test(match[1]) ? 'table' : /^(?:e|公|式)/i.test(match[1]) ? 'formula' : 'figure'
    const key = kind + ':' + match[2].replace(/\s+/g, '').toLowerCase()
    return { key, start: match.index, end: match.index + match[0].length }
  })
}

export function mentionKeys(text: string) {
  return objectMentions(text).map(mention => mention.key)
}
