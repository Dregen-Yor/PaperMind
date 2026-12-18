import type { PdfBox, PdfContentBlock, PdfTextElement } from '../types/pdfAnalysis'
import { crossesDetectedGutter, type PageGutter } from './pdfLayoutModel'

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
  medianBoxHeight?: number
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

export interface MarginInfo {
  side: 'top' | 'bottom'
  normalizedText: string
  baselineY: number
  inStrictBand: boolean
  isPageNumber: boolean
}

const PAGE_NUMBER_NORM = /^(?:#|#:#|[-–—]\s*#\s*[-–—]|page\s*#|p\.?\s*#|第\s*#\s*页)$/

export function marginInfo(line: Line): MarginInfo | null {
  const topBand = line.box.y < 0.095
  const bottomBand = bottom(line.box) > 0.905
  if (!topBand && !bottomBand) return null
  const trimmed = line.text.replace(/\s+/g, ' ').trim()
  if (!trimmed) return null
  const baseNormalized = trimmed.replace(/\d+/g, '#').toLowerCase()
  const isPageNumber = PAGE_NUMBER_NORM.test(baseNormalized)
  // Preserve leading section-number identity on numbered headings (e.g. "1. Results" vs "2. Results")
  // so distinct numbered headings sitting near the top margin never collapse into one repeated-margin key.
  const numPrefix = !isPageNumber && NUMBERED_HEADING.test(trimmed)
    ? NUMBERED_HEADING_PREFIX.exec(trimmed)?.[0]
    : undefined
  const normalizedText = numPrefix
    ? (numPrefix + trimmed.slice(numPrefix.length).replace(/\d+/g, '#')).toLowerCase()
    : baseNormalized
  const side: 'top' | 'bottom' = topBand ? 'top' : 'bottom'
  const inStrictBand = side === 'top' ? line.box.y < 0.08 : bottom(line.box) > 0.92
  return {
    side,
    normalizedText,
    baselineY: bottom(line.box),
    inStrictBand,
    isPageNumber,
  }
}

export function marginKey(line: Line) {
  const info = marginInfo(line)
  return info && info.inStrictBand ? info.normalizedText : ''
}

/**
 * Identify running page headers and footers across a document using tolerant
 * baseline clustering, supporting standard, alternating odd/even, and
 * chapter-local running headers paired with page numbers.
 */
export function detectRepeatedMargins(pages: readonly { lines: readonly Line[] }[]): WeakSet<Line> {
  const confirmed = new WeakSet<Line>()
  const pageCount = pages.length
  if (!pageCount) return confirmed

  interface MarginOccurrence {
    pageIdx: number
    line: Line
    info: MarginInfo
    pairedWithPageNumber: boolean
  }

  const hasNearbySorted = (sortedYs: readonly number[], target: number, tol: number): boolean => {
    if (!sortedYs.length) return false
    let lo = 0, hi = sortedYs.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sortedYs[mid] < target - tol) lo = mid + 1
      else hi = mid
    }
    return lo < sortedYs.length && sortedYs[lo] <= target + tol
  }

  const byKey = new Map<string, MarginOccurrence[]>()
  for (let pageIdx = 0; pageIdx < pageCount; pageIdx++) {
    const pageMargins: Array<{ line: Line; info: MarginInfo }> = []
    const topFolioYs: number[] = []
    const bottomFolioYs: number[] = []
    for (const line of pages[pageIdx].lines) {
      const info = marginInfo(line)
      if (!info) continue
      pageMargins.push({ line, info })
      if (info.isPageNumber) {
        (info.side === 'top' ? topFolioYs : bottomFolioYs).push(info.baselineY)
      }
    }
    topFolioYs.sort((a, b) => a - b)
    bottomFolioYs.sort((a, b) => a - b)
    for (const entry of pageMargins) {
      const { line, info } = entry
      // Standalone page numbers inside the strict margin band are always margin furniture.
      if (info.isPageNumber && info.inStrictBand && line.box.width < 0.12) {
        confirmed.add(line)
      }
      const sideFolios = info.side === 'top' ? topFolioYs : bottomFolioYs
      const pairedWithPageNumber = !info.isPageNumber && hasNearbySorted(sideFolios, info.baselineY, 0.008)
      const mapKey = `${info.side}|${info.normalizedText}`
      const list = byKey.get(mapKey) ?? []
      list.push({ pageIdx, line, info, pairedWithPageNumber })
      byKey.set(mapKey, list)
    }
  }

  for (const occurrences of byKey.values()) {
    // Cluster occurrences with stable vertical margin placement (tolerance 0.014).
    const sorted = [...occurrences].sort((a, b) => a.info.baselineY - b.info.baselineY)
    const clusters: MarginOccurrence[][] = []
    for (const occ of sorted) {
      const last = clusters.at(-1)
      if (last && occ.info.baselineY - last[0].info.baselineY <= 0.014) last.push(occ)
      else clusters.push([occ])
    }
    for (const cluster of clusters) {
      const distinctPages = new Set(cluster.map(c => c.pageIdx)).size
      const pairedPages = new Set(cluster.filter(c => c.pairedWithPageNumber).map(c => c.pageIdx)).size
      const sampleText = cluster[0].line.text.trim()
      const looksNumberedSection = NUMBERED_HEADING.test(sampleText) && !cluster[0].info.isPageNumber
      const isCompositeFolio = cluster[0].info.isPageNumber && distinctPages >= 2
      const isAlternatingOrGlobal = distinctPages >= 3 && distinctPages >= pageCount * 0.25
      const isChapterRunning = pageCount >= 4 && distinctPages >= 2 && pairedPages >= 2
      if (!isCompositeFolio && !isAlternatingOrGlobal && !isChapterRunning) continue
      for (const occ of cluster) {
        // Protect real numbered headings sitting in the extended 0.08..0.095 top band unless paired with a page number.
        if (looksNumberedSection && !occ.info.inStrictBand && pairedPages < 2) continue
        confirmed.add(occ.line)
      }
    }
  }
  return confirmed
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

const NUMBERED_HEADING_PREFIX = /^(?:(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)+)\.?\s+|[一二三四五六七八九十]+[、.．\s]+)/
const NUMBERED_HEADING = /^(?:(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)+)\.?\s+[A-Z\u4e00-\u9fff][^\n]{1,80}|[一二三四五六七八九十]+[、.．\s]+[^\n]{1,60})$/
const UNCONDITIONAL_HEADING = /^(?:abstract|references|acknowledg(?:e)?ments?|摘要|参考文献|致谢)$/i
const STANDALONE_HEADING = /^(?:introduction|background|related work|method(?:ology)?|experiments?|results?|discussion|conclusions?|appendix(?:\s+[A-Z\d]+)?|limitations?|ethics statement|broader impact|引言|相关工作|方法|实验|结果|讨论|结论|附录)$/i
const NON_HEADING_BOILERPLATE = /^(?:provided proper attribution|reproduce the tables and figures|scholarly works\.?$|arxiv:\d{4}\.\d+)/i
const REFERENCE_ENTRY = /^\[\d+\]\s|^\d+\.\s+[A-Z][a-z]+,\s+[A-Z]\.|(?:\b(?:19|20)\d{2}[a-z]?\)?[.,;]\s*$)/

/**
 * Compute in one bounded sliding-window pass which lines share a baseline with another cell
 * (and separately with a substantive prose line) in the same horizontal column.
 */
function buildSameColumnPeers(
  lines: readonly Line[],
  typical: number,
  gutter: PageGutter | null,
): { peers: Set<Line>; prosePeers: Set<Line> } {
  const peers = new Set<Line>()
  const prosePeers = new Set<Line>()
  const sorted = [...lines].sort((a, b) => centerY(a.box) - centerY(b.box))
  const tol = typical * 0.5
  let rowStart = 0
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]
    const ay = centerY(a.box)
    while (rowStart < i && ay - centerY(sorted[rowStart].box) >= tol) rowStart++
    // Cap per-band neighbor checks on pathological dense/rotated bands while preserving table accuracy.
    const start = Math.max(rowStart, i - 64)
    const aProse = isSubstantiveProsePeer(a)
    for (let j = start; j < i; j++) {
      const b = sorted[j]
      if (overlapX(a.box, b.box) > 0.01) continue
      if (crossesDetectedGutter(a.box, b.box, gutter)) continue
      const [left, rightLine] = a.box.x <= b.box.x ? [a, b] : [b, a]
      const splitLeft = gutter ? gutter.right + 0.004 : 0.51
      const splitRight = gutter ? gutter.left - 0.004 : 0.49
      const wideOther = (rightLine.box.width > 0.24 && rightLine.text.length > 26)
        || (left.box.width > 0.24 && left.text.length > 26)
      if (right(left.box) <= splitLeft && rightLine.box.x >= splitRight && wideOther) continue
      peers.add(a)
      peers.add(b)
      if (isSubstantiveProsePeer(b)) prosePeers.add(a)
      if (aProse) prosePeers.add(b)
    }
  }
  return { peers, prosePeers }
}

const SINGLE_LEVEL_NUMBERED = /^\d+\.\s+[A-Z\u4e00-\u9fff]/

function isWrappedNumberedListItem(
  line: Line,
  sortedByY: readonly Line[],
  bodyHeight: number,
  gutter: PageGutter | null,
): boolean {
  const trimmed = line.text.trim()
  if (!SINGLE_LEVEL_NUMBERED.test(trimmed)) return false
  const lineH = line.medianBoxHeight ?? line.box.height
  if (lineH > bodyHeight * 1.08) return false

  const targetMinY = bottom(line.box) - 0.002
  const targetMaxY = bottom(line.box) + bodyHeight * 1.05
  let lo = 0, hi = sortedByY.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sortedByY[mid].box.y < targetMinY) lo = mid + 1
    else hi = mid
  }

  let nextLine: Line | undefined
  let bestGap = Infinity
  for (let i = lo; i < sortedByY.length && i - lo < 48; i++) {
    const cand = sortedByY[i]
    if (cand.box.y > targetMaxY) break
    if (cand === line) continue
    const gap = cand.box.y - bottom(line.box)
    if (gap < -0.002 || gap > bodyHeight * 1.05) continue
    if (crossesDetectedGutter(line.box, cand.box, gutter)) continue
    if (overlapX(line.box, cand.box) <= 0.03) continue
    if (gap < bestGap) {
      bestGap = gap
      nextLine = cand
    }
  }
  if (!nextLine) return false

  const nextH = nextLine.medianBoxHeight ?? nextLine.box.height
  if (Math.abs(nextH - lineH) > bodyHeight * 0.16) return false
  const nextText = nextLine.text.trimStart()
  const lowercaseCont = /^[a-z]/.test(nextText)
  const cjkCont = /^[\u4e00-\u9fff]/.test(nextText) && trimmed.replace(/\s+/g, '').length >= 18
  const hangingOrAligned = nextLine.box.x >= line.box.x - 0.015 && nextLine.box.x <= line.box.x + 0.06
  const fillsColumn = line.box.width >= 0.28 && (right(line.box) >= right(nextLine.box) - 0.04 || line.box.width >= nextLine.box.width * 0.88)
  return (lowercaseCont || cjkCont) && hangingOrAligned && fillsColumn
}

function isLikelyHeadingLine(
  line: Line,
  sameColumnPeers: ReadonlySet<Line>,
  bodyHeight: number,
  allLines: readonly Line[],
  gutter: PageGutter | null,
): boolean {
  const { box, text } = line
  const lineH = line.medianBoxHeight ?? box.height
  const trimmed = text.trim()
  if (!trimmed || trimmed.length >= 120) return false
  if (box.height > box.width * 1.5) return false
  if (NON_HEADING_BOILERPLATE.test(trimmed)) return false
  if (REFERENCE_ENTRY.test(trimmed)) return false
  if (/[,;:\-–—(（[]$/.test(trimmed)) return false

  const withoutNum = trimmed.replace(NUMBERED_HEADING_PREFIX, '').trim()
  if (/[.!?。！？]\s+[A-Z\u4e00-\u9fff]/.test(withoutNum || trimmed)) return false

  const standalone = !sameColumnPeers.has(line)
  if (UNCONDITIONAL_HEADING.test(trimmed)) return true
  if (NUMBERED_HEADING.test(trimmed) && !/[.!?。！？]$/.test(trimmed)) {
    if (!standalone && lineH <= bodyHeight * 1.08) return false
    if (isWrappedNumberedListItem(line, allLines, bodyHeight, gutter)) return false
    return true
  }

  if (STANDALONE_HEADING.test(trimmed) && standalone) return true

  if (lineH > bodyHeight * 1.24 && trimmed.length >= 3 && trimmed.length <= 90 && standalone) {
    if (/^[a-z]/.test(trimmed)) return false
    if ((/[.]$/.test(trimmed) && trimmed.length > 35) || /[。！？!?]$/.test(trimmed)) return false
    if (!/[A-Za-z\u4e00-\u9fff]{3,}/.test(trimmed)) return false
    return true
  }
  return false
}

function isSubstantiveProsePeer(line: Line): boolean {
  const trimmed = line.text.trim()
  return trimmed.length >= 12 && (/[A-Za-z]{4,}/.test(trimmed) || /[\u4e00-\u9fff]{3,}/.test(trimmed))
}

export function classifyLines(
  lines: Line[],
  repeated: Set<string>,
  typical: number,
  headingIds: Set<string>,
  bodyHeight: number = typical,
  gutter: PageGutter | null = null,
  confirmedMargins?: WeakSet<Line>,
) {
  const { peers: sameColumnPeers, prosePeers: sameColumnProsePeers } = buildSameColumnPeers(lines, typical, gutter)
  const sortedByY = [...lines].sort((a, b) => a.box.y - b.box.y)
  for (const line of lines) {
    const info = marginInfo(line)
    const key = marginKey(line)
    const { text } = line
    const isNativeHeading = line.memberIds.some(id => headingIds.has(id))
    line.caption = parseCaptionLabel(text)
    if (line.caption) line.kind = 'caption'
    // Native PDF structure headings (H1-H6) take precedence over heuristic margin classification.
    else if (isNativeHeading) line.kind = 'heading'
    else if (info && (confirmedMargins?.has(line) || (key && (repeated.has(key) || key === '#')))) {
      line.kind = info.side === 'top' ? 'header' : 'footer'
    } else if (text.length < 160 && math.test(text) && (equationNumber.test(text)
      || (!sameColumnProsePeers.has(line)
        && /[\p{L}\d]/u.test(text)
        && !/[\u4e00-\u9fff]|[A-Za-z]{6}|[.!?]$/.test(text)
        && text.length < 65))) line.kind = 'formula'
    else if (isLikelyHeadingLine(line, sameColumnPeers, bodyHeight, sortedByY, gutter)) line.kind = 'heading'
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
