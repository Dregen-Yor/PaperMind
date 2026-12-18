import { centerY, equationNumber, overlapX, right, union, type Line } from './pdfBlocks'
import { crossesDetectedGutter, type PageGutter } from './pdfLayoutModel'

const relation = /[=≈≤≥≠∝≜≡]/u
const notation = /[∑∫∏∇∈∝≈≤≥≠→←=≜≡]|[A-Za-zα-ω][(\[]/u

function fragment({ kind, text }: Line) {
  if (text.length >= 160 || (kind !== 'paragraph' && kind !== 'formula')) return false
  if (/^\d+\s*,\s*otherwise$/i.test(text)) return true
  // Allow function names and short variables, but exclude prose containing inline math.
  const plain = text.replace(/[A-Za-z]{3,}(?=\s*(?:\(|\[|\]))/g, '').replace(/=\s*[A-Za-z]{3,}$/, '=')
  return !/[\u4e00-\u9fff]|[A-Za-z]{6}|[A-Za-z]{2,}\s+[A-Za-z]{3,}\b|[a-z]\.$/u.test(plain)
}

function tag(line: Line, typical: number) {
  const match = equationNumber.exec(line.text)
  if (!match || line.box.height < typical * 0.78 || right(line.box) < 0.25) return
  if (match.index && !/\s/.test(line.text[match.index - 1])) return
  if (!/[（(]\s*(?:19|20)\d{2}\s*[)）]/.test(match[0])) return match[0]
}

interface Display {
  label?: string
  lines: Line[]
}

interface FormulaRow {
  anchor: Line
  height: number
  row: Line[]
}

function baseline(
  anchor: Line,
  pieces: Line[],
  labels: Map<Line, string>,
  used: Set<Line>,
  height: number,
  gutter: PageGutter | null,
) {
  const y = centerY(anchor.box)
  const candidates: Line[] = []
  for (const line of pieces) {
    if (used.has(line)) continue
    if (line !== anchor) {
      if (line.box.height < height * 0.76 || Math.abs(centerY(line.box) - y) >= height * 0.44) continue
      // An overlapping script must not shorten the run used to measure the next gap.
      const previous = candidates.at(-1)
      if (previous && right(line.box) <= right(previous.box) && !labels.has(line)) continue
    }
    candidates.push(line)
  }
  const index = candidates.indexOf(anchor)
  const detached = labels.get(anchor) === anchor.text
  let start = index, end = index
  while (start > 0) {
    const before = candidates[start - 1], after = candidates[start]
    const toNumber = detached && start === index
    // The gap to a right-aligned number can be much wider than the space
    // between terms. Never use this exception across a column gutter.
    if (labels.has(before) || after.box.x - right(before.box) > (toNumber ? 0.4 : 0.095)) break
    if (crossesDetectedGutter(before.box, after.box, gutter)) break
    if (toNumber && right(before.box) < 0.5 && after.box.x > 0.5) break
    start--
  }
  if (!labels.has(anchor)) {
    while (end + 1 < candidates.length && !labels.has(candidates[end + 1])
      && !crossesDetectedGutter(candidates[end].box, candidates[end + 1].box, gutter)
      && candidates[end + 1].box.x - right(candidates[end].box) <= 0.095) end++
  }
  return candidates.slice(start, detached ? end : end + 1)
}

/** Reserve every numbered baseline before collecting accents, fractions and
 * limits. A short gap must not let one equation claim the next one's terms. */
export function groupFormulas(lines: Line[], typical: number, limit: number, gutter: PageGutter | null = null): Display[] {
  const pieces = lines.filter(fragment).sort((a, b) => a.box.x - b.box.x)
  const labels = new Map<Line, string>()
  for (const line of pieces) {
    const label = tag(line, typical)
    if (label) labels.set(line, label)
  }
  const used = new Set<Line>()
  const displays: Display[] = []
  let attempts = 0
  function reserve(anchor: Line): FormulaRow | undefined {
    const height = Math.max(typical, anchor.box.height)
    const row = baseline(anchor, pieces, labels, used, height, gutter)
    if (!row.some(l => notation.test(l.text)) || !row.some(l => /[\p{L}\d]/u.test(l.text))) return
    for (const line of row) used.add(line)
    used.add(anchor)
    return { anchor, height, row }
  }

  function complete({ anchor, height, row }: FormulaRow) {
    const label = labels.get(anchor)
    const y = centerY(anchor.box)
    const continuation = !row.some(l => relation.test(l.text)) && row.some(l => l.text.includes(')'))
    // Attach symbols to the expression, not the whitespace leading to its number.
    // Measure all vertical offsets from the original baseline to prevent drift.
    let bounds = row.map(l => l.box).reduce(union)
    for (const line of pieces) {
      if (used.has(line) || labels.has(line) || (label && right(line.box) > right(anchor.box))) continue
      if (crossesDetectedGutter(bounds, line.box, gutter)) continue
      const distance = Math.abs(centerY(line.box) - y)
      if (distance > height * 1.85 || overlapX(bounds, line.box) < -height * 3) continue
      if (distance > height && line.box.height > height * 0.86 && relation.test(line.text)
        && !(continuation && line.box.y < y && line.text.includes('('))) continue
      bounds = union(bounds, line.box)
      row.push(line)
      used.add(line)
    }
    if (label === anchor.text) row.push(anchor)
    displays.push({ label, lines: row })
  }

  const numbered = []
  for (const anchor of labels.keys()) {
    if (numbered.length >= limit || ++attempts > limit * 3) break
    const group = reserve(anchor)
    if (group) numbered.push(group)
  }
  for (const group of numbered) complete(group)

  const unnumbered = pieces.filter(l => l.kind === 'formula' && !labels.has(l))
    .sort((a, b) => Number(relation.test(b.text)) - Number(relation.test(a.text)) || b.box.height - a.box.height)
  for (const anchor of unnumbered) {
    if (used.has(anchor)) continue
    if (displays.length >= limit || ++attempts > limit * 3) break
    const group = reserve(anchor)
    if (group) complete(group)
  }
  return displays
}
