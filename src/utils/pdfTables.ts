import type { PdfBox } from '../types/pdfAnalysis'
import { bottom, centerY, overlapX, right, union, type Line } from './pdfBlocks'

export interface TableCell {
  lines: Line[]
  box: PdfBox
  text: string
}

export interface TableRow {
  cells: TableCell[]
  box: PdfBox
  lines: Line[]
}

export interface BorderlessTableCandidate {
  lines: Line[]
  above: boolean
  incomplete: boolean
  score: number
}

const NUMERIC_TOKEN = /(?:\b\d+(?:\.\d+)?%?|\b[+-]\d+(?:\.\d+)?|±|\b\d+\s*[·×x]\s*10\b)/
const SENTENCE_END = /[.!?。！？]$/
const PROSE_WORDS = /\b(?:the|this|that|with|from|which|where|however|therefore|because|although|results|shows|table|figure|model|models|training|using)\b/i

function isSmallScriptFragment(line: Line, typical: number): boolean {
  const trimmed = line.text.trim()
  return trimmed.length <= 5
    && (line.box.height < typical * 0.82 || /^[·×±−–\-+^]$/.test(trimmed))
}

function isTwoColumnProseRow(cells: TableCell[]): boolean {
  if (cells.length !== 2) return false
  return cells.every((cell) => {
    const text = cell.text.trim()
    const hasNumeric = NUMERIC_TOKEN.test(text)
    const wideOrLong = cell.box.width > 0.2 || text.length > 24
    return wideOrLong && (!hasNumeric || text.length > 42)
  })
}

function isSingleProseLine(cells: TableCell[]): boolean {
  if (cells.length !== 1) return false
  const cell = cells[0]
  const text = cell.text.trim()
  const digits = (text.match(/\d/g) ?? []).length
  if (digits / Math.max(1, text.length) > 0.22) return false
  if (text.length > 65) return true
  // Reject complete short prose sentences (e.g. "We observe a clear improvement.") even in two-column layouts.
  const words = text.split(/\s+/).filter(Boolean)
  if (SENTENCE_END.test(text) && (words.length >= 4 || (words.length >= 3 && PROSE_WORDS.test(text)) || /[\u4e00-\u9fff]{6,}/.test(text))) {
    return true
  }
  if (cell.box.width > 0.52 && text.length > 52) return true
  return false
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Group table cell lines into baseline rows, attaching nearby superscripts,
 * subscripts, and math operators to their host row in O(n log n), then sort left-to-right.
 */
export function groupTableRows(cells: readonly Line[], typical: number): TableRow[] {
  if (!cells.length) return []
  const primary: Line[] = []
  const fragments: Line[] = []
  for (const cell of cells) {
    if (isSmallScriptFragment(cell, typical)) fragments.push(cell)
    else primary.push(cell)
  }

  const base = primary.length ? primary : [...cells]
  const attach = primary.length ? fragments : []

  const sorted = [...base].sort((a, b) => centerY(a.box) - centerY(b.box) || a.box.x - b.box.x)
  const rowLines: Line[][] = []
  const rowCenterSum: number[] = []
  for (const cell of sorted) {
    const cy = centerY(cell.box)
    const row = rowLines.at(-1)
    if (row && Math.abs(cy - centerY(row[0].box)) < typical * 0.55) {
      row.push(cell)
      rowCenterSum[rowCenterSum.length - 1] += cy
    } else {
      rowLines.push([cell])
      rowCenterSum.push(cy)
    }
  }

  const rowCenters = rowLines.map((r, i) => rowCenterSum[i] / r.length)
  const maxAttachDist = typical * 0.95

  // Attach superscripts/subscripts/operators via binary search over sorted row centers.
  for (const frag of attach) {
    const fy = centerY(frag.box)
    const startIdx = lowerBound(rowCenters, fy - maxAttachDist)
    let bestIdx = -1
    let bestDist = Infinity
    for (let i = startIdx; i < rowCenters.length; i++) {
      const dy = Math.abs(fy - rowCenters[i])
      if (rowCenters[i] - fy > maxAttachDist) break
      const row = rowLines[i]
      const nearX = row.some(l => overlapX(l.box, frag.box) > -0.04)
      if (!nearX && dy > typical * 0.55) continue
      const score = dy - (nearX ? 0.002 : 0)
      if (score < bestDist) {
        bestDist = score
        bestIdx = i
      }
    }
    if (bestIdx >= 0) rowLines[bestIdx].push(frag)
    else rowLines.push([frag])
  }

  const rows: TableRow[] = rowLines.map((group) => {
    group.sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y)
    const merged: TableCell[] = []
    for (const line of group) {
      const prev = merged.at(-1)
      const gap = prev ? line.box.x - right(prev.box) : Infinity
      const isFrag = isSmallScriptFragment(line, typical)
      const prevIsFrag = prev ? isSmallScriptFragment(prev.lines[prev.lines.length - 1], typical) : false
      // Merge overlapping or tightly adjacent superscript/operator fragments into the same cell.
      const shouldMerge = prev !== undefined && (
        gap < 0.002
        || ((isFrag || prevIsFrag) && gap < Math.min(0.015, typical * 1.1))
      )
      if (shouldMerge && prev) {
        const sep = gap > 0.001 ? ' ' : ''
        prev.text = `${prev.text}${sep}${line.text.trim()}`
        prev.lines.push(line)
        prev.box = union(prev.box, line.box)
      } else {
        merged.push({ lines: [line], box: line.box, text: line.text.trim() })
      }
    }
    return {
      cells: merged,
      box: group.map(l => l.box).reduce(union),
      lines: group,
    }
  })

  rows.sort((a, b) => centerY(a.box) - centerY(b.box))
  return rows
}

/** Serialize table lines in canonical row-major order (tab-separated cells, newline-separated rows). */
export function serializeTableRows(lines: readonly Line[], typical: number): string {
  const rows = groupTableRows(lines, typical)
  return rows
    .map(row => row.cells.map(cell => cell.text).join('\t'))
    .join('\n')
}

function alongBox(caption: PdfBox, box: PdfBox, above: boolean): number {
  return above ? caption.y - bottom(box) : box.y - bottom(caption)
}

function evaluateSide(
  caption: Line,
  lines: readonly Line[],
  typical: number,
  inLane: (b: PdfBox) => boolean,
  hasPeers: boolean,
  top: number,
  foot: number,
  above: boolean,
): BorderlessTableCandidate | null {
  const capBox = caption.box
  const restrictToLane = hasPeers || capBox.width < 0.48
  const sideLines = lines.filter((l) => {
    if (l === caption) return false
    if (l.kind !== 'paragraph' && l.kind !== 'formula') return false
    if ((centerY(l.box) < centerY(capBox)) !== above) return false
    if (l.box.y < top || bottom(l.box) > foot) return false
    // Keep single-column captions or side-by-side peer tables inside their own horizontal lane.
    if (restrictToLane && !inLane(l.box)) return false
    return true
  })
  if (sideLines.length < 4) return null

  // Also locate heading / caption barriers on this side so growth never crosses a section heading.
  const headingBarriers = lines.filter(l =>
    l !== caption
    && (l.kind === 'heading' || l.kind === 'caption')
    && (centerY(l.box) < centerY(capBox)) === above
    && (!hasPeers || inLane(l.box)),
  )
  const headingStop = headingBarriers.reduce((nearest, l) => {
    const d = alongBox(capBox, l.box, above)
    return d >= -0.005 ? Math.min(nearest, Math.max(0, d)) : nearest
  }, Infinity)

  // Group all candidate lines on this side into rows, then walk outward from the caption.
  const allRows = groupTableRows(sideLines, typical)
  const orderedRows = above ? [...allRows].reverse() : allRows

  const selected: TableRow[] = []
  let tableMinX = capBox.x
  let tableMaxX = right(capBox)
  let prevEdge = above ? capBox.y : bottom(capBox)
  const maxStartGap = Math.max(0.05, 3.8 * typical)
  const maxRowGap = Math.max(0.032, 2.8 * typical)
  const MAX_TABLE_ROWS = 60
  let hitRowCap = false

  for (let idx = 0; idx < orderedRows.length; idx++) {
    const row = orderedRows[idx]
    const distFromCaption = alongBox(capBox, row.box, above)
    if (distFromCaption < -0.004) continue
    if (distFromCaption >= headingStop) break

    const gap = above ? prevEdge - bottom(row.box) : row.box.y - prevEdge
    if (selected.length === 0) {
      if (distFromCaption > maxStartGap) break
    } else if (gap > maxRowGap) {
      break
    }

    // Horizontal compatibility: row must overlap the caption or the established table x-span.
    const bandBox: PdfBox = { x: tableMinX, y: row.box.y, width: tableMaxX - tableMinX, height: row.box.height }
    if (overlapX(row.box, bandBox) <= 0 && !inLane(row.box)) {
      continue
    }

    if (isSingleProseLine(row.cells)) break
    if (isTwoColumnProseRow(row.cells)) break

    // Avoid absorbing isolated prose continuations or footnotes after multi-cell rows.
    if (selected.length >= 2 && row.cells.length === 1) {
      const t = row.cells[0].text.trim()
      if ((t.length > 48 && gap > 1.6 * typical)
        || (t.split(/\s+/).length >= 5 && !NUMERIC_TOKEN.test(t) && row.cells[0].box.width > 0.22)) {
        break
      }
    }

    if (selected.length >= MAX_TABLE_ROWS) {
      hitRowCap = true
      break
    }

    selected.push(row)
    tableMinX = Math.min(tableMinX, row.box.x)
    tableMaxX = Math.max(tableMaxX, right(row.box))
    prevEdge = above ? row.box.y : bottom(row.box)
  }

  if (selected.length < 2) return null

  const totalCells = selected.reduce((sum, r) => sum + r.cells.length, 0)
  const multiCellRows = selected.filter(r => r.cells.length >= 2).length
  const numericRows = selected.filter(r => r.cells.some(c => NUMERIC_TOKEN.test(c.text))).length
  const avgCellChars = selected.reduce((sum, r) => sum + r.cells.reduce((s, c) => s + c.text.length, 0), 0) / Math.max(1, totalCells)

  // Reject weak/prose-like matches.
  if (totalCells < 4) return null
  if (multiCellRows < 2 && !(selected.length >= 3 && numericRows >= 2 && multiCellRows >= 1)) {
    return null
  }
  if (avgCellChars > 32 && numericRows === 0) return null

  // If lane restriction excluded aligned short cells on the same baselines (e.g. a narrow
  // caption above a wider multi-column table), mark incomplete so crop safety never inlines a clipped table.
  let clippedOuterColumns = false
  if (restrictToLane) {
    const selectedSet = new Set(selected.flatMap(r => r.lines))
    const outerShortCells = lines.filter(l =>
      !selectedSet.has(l)
      && (l.kind === 'paragraph' || l.kind === 'formula')
      && l.box.width <= 0.22
      && l.text.trim().length <= 24
      && (l.box.x >= tableMaxX - 0.01 && l.box.x - tableMaxX <= 0.16
        || right(l.box) <= tableMinX + 0.01 && tableMinX - right(l.box) <= 0.16))
    if (outerShortCells.length >= 2) {
      let matchedRows = 0
      for (const row of selected) {
        const ry = centerY(row.box)
        if (outerShortCells.some(c => Math.abs(centerY(c.box) - ry) < typical * 0.55)) {
          matchedRows++
        }
      }
      if (matchedRows >= 2) clippedOuterColumns = true
    }
  }

  const orderedBack = above ? [...selected].reverse() : selected
  const collectedLines = orderedBack.flatMap(r => r.lines)
  const firstGap = Math.max(0, alongBox(capBox, selected[0].box, above))
  const incomplete = selected.length < 3 || multiCellRows < 2 || hitRowCap || clippedOuterColumns
  const score = selected.length * 2 + multiCellRows * 3 + numericRows * 2 - firstGap * 40

  return {
    lines: collectedLines,
    above,
    incomplete,
    score,
  }
}

/**
 * Detect a borderless / text-only table adjacent to a table caption,
 * searching both sides when graphics do not dictate a direction.
 */
export function detectBorderlessTable(
  caption: Line,
  lines: readonly Line[],
  typical: number,
  inLane: (b: PdfBox) => boolean,
  hasPeers: boolean,
  top: number,
  foot: number,
  preferredAbove: boolean,
): BorderlessTableCandidate | null {
  const first = evaluateSide(caption, lines, typical, inLane, hasPeers, top, foot, preferredAbove)
  const second = evaluateSide(caption, lines, typical, inLane, hasPeers, top, foot, !preferredAbove)
  if (!first) return second
  if (!second) return first
  // Prefer the stronger tabular region (e.g. BERT Table 2 has caption below the table).
  return second.score > first.score + 4 ? second : first
}
