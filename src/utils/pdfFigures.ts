import type { PdfBox, PdfGraphicElement, PdfObject } from '../types/pdfAnalysis'
import { MAX_INLINE_PAGE_FRACTION } from './pdfSummaryCatalog'
import { bottom, centerY, equationNumber, overlapX, overlapY, right, union, type Line } from './pdfBlocks'
import { groupFormulas } from './pdfFormulas'
import { crossesDetectedGutter, type PageGutter } from './pdfLayoutModel'
import { detectBorderlessTable } from './pdfTables'

export interface Candidate {
  kind: PdfObject['kind']
  label?: string
  caption?: Line
  box: PdfBox
  graphics: PdfGraphicElement[]
  lines: Line[]
  reasons: string[]
}

// Bound work per page even for synthetic documents containing thousands of false captions.
const MAX_CANDIDATES = 48
const isPanel = (box: PdfBox) => box.width >= 0.055 && box.height >= 0.036
// PDF.js may pad stroke bounds. Check aspect ratio as well as recorded height.
const isRule = (box: PdfBox) => box.width > 0.08 && box.height < 0.015 && box.width > 10 * box.height
const inColumn = (a: PdfBox, b: PdfBox) => overlapX(a, b) > 0.24 * Math.min(a.width, b.width)
const intersects = (a: PdfBox, b: PdfBox) => overlapX(a, b) > 0.00001 && overlapY(a, b) > 0.00001
const panelMarker = /^[(（][a-z0-9][)）]/i

function annotation(line: Line, typical: number) {
  if (line.kind !== 'paragraph' || /[。！？]|[a-z]{2}[.?!]$/i.test(line.text)) return false
  return (panelMarker.test(line.text) && line.text.length <= 30) || /^[0-9.,%+−–-]+$/.test(line.text)
    || (line.box.height < typical * 0.95 && line.text.length < 36)
    || (line.text.length <= 15 && line.box.width <= 0.16)
}

function envelope(parts: Array<{ box: PdfBox }>) {
  return parts.map(part => part.box).reduce(union)
}

// Reserve only local whitespace. Never move an edge inward through identified content.
function clearances(candidate: Candidate, excluded: Array<{ box: PdfBox }>, typical: number) {
  const b = candidate.box
  const space = Math.min(0.003, typical / 5)
  let left = Math.max(0, b.x - space), top = Math.max(0, b.y - space)
  let end = Math.min(1, right(b) + space), foot = Math.min(1, bottom(b) + (candidate.kind === 'figure' ? Math.min(typical * 0.45, 0.008) : space))
  for (const { box } of excluded) {
    if (intersects(box, b)) {
      candidate.reasons.push('content-overlap')
      return
    }
    if (box.x >= end || box.y >= foot || right(box) <= left || bottom(box) <= top) continue
    if (bottom(box) <= b.y) top = Math.max(top, (bottom(box) + b.y) / 2)
    if (right(box) <= b.x) left = Math.max(left, (right(box) + b.x) / 2)
    if (box.x >= right(b)) end = Math.min(end, (box.x + right(b)) / 2)
    if (box.y >= bottom(b)) foot = Math.min(foot, (box.y + bottom(b)) / 2)
  }
  candidate.box = { x: left, y: top, width: end - left, height: foot - top }
}

function findNumberedEquationLines(
  lines: readonly Line[],
  typical: number,
  gutter: PageGutter | null,
): Set<Line> {
  const eqLines = new Set<Line>()
  const standaloneTags: Line[] = []
  const mathCandidates: Array<{ line: Line; cy: number }> = []
  for (const line of lines) {
    const trimmed = line.text.trim()
    const match = equationNumber.exec(trimmed)
    if (match) {
      if (match[0] === trimmed && !/[（(]\s*(?:19|20)\d{2}\s*[)）]/.test(match[0])) {
        standaloneTags.push(line)
      } else if (!/[（(]\s*(?:19|20)\d{2}\s*[)）]/.test(match[0]) && /[=≈≤≥≠∑∫∏→∝≜≡]/.test(trimmed)) {
        eqLines.add(line)
      }
    } else if ((line.kind === 'paragraph' || line.kind === 'formula') && /[=≈≤≥≠∑∫∏→∝≜≡]/.test(trimmed)) {
      mathCandidates.push({ line, cy: centerY(line.box) })
    }
  }
  if (!standaloneTags.length || !mathCandidates.length) return eqLines
  mathCandidates.sort((a, b) => a.cy - b.cy || a.line.box.x - b.line.box.x)
  standaloneTags.sort((a, b) => centerY(a.box) - centerY(b.box) || a.box.x - b.box.x)
  const tol = typical * 0.55
  const maxGap = gutter ? 0.45 : 0.75
  for (const tag of standaloneTags) {
    const ty = centerY(tag.box)
    let lo = 0, hi = mathCandidates.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (mathCandidates[mid].cy < ty - tol) lo = mid + 1
      else hi = mid
    }
    let bestPartner: Line | null = null
    let bestGap = Infinity
    for (let i = lo; i < mathCandidates.length && i - lo < 32; i++) {
      const cand = mathCandidates[i]
      if (cand.cy > ty + tol) break
      const l = cand.line
      if (l === tag || eqLines.has(l)) continue
      const gap = tag.box.x - right(l.box)
      if (gap <= 0 || gap > maxGap) continue
      if (crossesDetectedGutter(l.box, tag.box, gutter)) continue
      if (gap < bestGap) {
        bestGap = gap
        bestPartner = l
      }
    }
    if (bestPartner) {
      eqLines.add(tag)
      eqLines.add(bestPartner)
    }
  }
  return eqLines
}

function isSubstantiveBodySentence(line: Line, typical: number): boolean {
  if (line.box.height < typical * 0.95) return false
  const trimmed = line.text.trim()
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length
  if (cjkCount >= 8 && /[。！？]$/.test(trimmed) && line.box.width > 0.22) return true
  if (line.box.width > 0.35 && /[a-z]{3,}.*[.!?]$/.test(trimmed)) return true
  return false
}

function figureLabels(box: PdfBox, lines: Line[], typical: number, numberedEquations: ReadonlySet<Line>) {
  const base = lines.filter(line => {
    if (numberedEquations.has(line) || !annotation(line, typical)) return false
    const x = overlapX(box, line.box), y = overlapY(box, line.box)
    // Avoid pulling a fragment of the preceding paragraph into the crop.
    if (bottom(line.box) <= box.y && line.box.height >= typical * 0.95 && !/^[(（]/.test(line.text)) return false
    return (x > 0 && y > -typical * 1.2) || (y > 0 && x > -typical * 1.5)
  })
  // When a figure graphic already contains a dense cluster of annotation labels (a richly labeled
  // diagram such as an architecture flow or prompt callout), absorb enclosed callouts inside the
  // graphic envelope while keeping numbered equations and overlapping body prose as conflicts.
  const diagramPrompt = /^[“"‘'•]|^(?:Question|Answer|Prompt|Input|Output|Step|Reasoning)\s*:/i
  const enclosed = lines.filter(line =>
    (line.kind === 'paragraph' || line.kind === 'formula')
    && !numberedEquations.has(line)
    && !equationNumber.test(line.text)
    && line.box.x >= box.x - 0.004 && right(line.box) <= right(box) + 0.004
    && line.box.y >= box.y - 0.004 && bottom(line.box) <= bottom(box) + 0.004)
  const enclosedAnnotations = enclosed.filter(line => annotation(line, typical))
  if (enclosedAnnotations.length >= 4) {
    const safeEnclosed = enclosed.filter(line => {
      if (annotation(line, typical)) return true
      const trimmed = line.text.trim()
      if (diagramPrompt.test(trimmed)) return true
      // Keep full-size Latin or CJK body sentences as potential content-overlap conflicts.
      if (isSubstantiveBodySentence(line, typical)) return false
      return true
    })
    const combined = new Set([...base, ...safeEnclosed])
    return [...combined]
  }
  return base
}

/** A short centered caption may sit in the gap between panels. Only extend
 * horizontally over aligned marks without competing captions. */
function includePanels(group: PdfGraphicElement[], graphics: PdfGraphicElement[], caption: PdfBox) {
  const panels = graphics.filter(g => isPanel(g.box) && bottom(g.box) <= caption.y && caption.y - bottom(g.box) <= 0.08)
  if (panels.length < 2) return
  const mid = caption.x + caption.width / 2
  const adjacent = panels.filter(g => g.box.x < mid + 0.045 && right(g.box) > mid - 0.045)
  if (adjacent.length !== 2) return
  const [a, b] = adjacent.map(g => g.box)
  if (overlapX(a, b) > 0 || overlapY(a, b) < 0.8 * Math.max(a.height, b.height)) return
  if (Math.abs((Math.min(a.x, b.x) + Math.max(right(a), right(b))) / 2 - mid) > 0.055) return
  for (const g of adjacent) if (!group.includes(g)) group.push(g)
}

/** Input is in baseline order, starting at either edge of the table. */
function groupRows(cells: Line[], typical: number) {
  const groups: Line[][] = []
  for (const cell of cells) {
    const row = groups.at(-1)
    if (row && Math.abs(centerY(cell.box) - centerY(row[0].box)) < typical * 0.5) row.push(cell)
    else groups.push([cell])
  }
  return groups
}

function alignedRows(groups: Line[][], typical: number) {
  const aligned: Line[][] = []
  for (const group of groups) {
    group.sort((a, b) => a.box.x - b.box.x)
    const previous = aligned.at(-1)
    // Parallel lines of long prose across a gutter are common in two-column pages.
    if (group.length === 2 && group.every(cell => cell.box.width > 0.2 || cell.text.length > 24)) break
    // Right-aligned numbers can have varying left edges.
    if (group.length < 2 || group.length !== groups[0].length
      || group.some(({ box }, i) => Math.abs(box.x - groups[0][i].box.x) > 0.025
        && Math.abs(right(box) - right(groups[0][i].box)) > 0.025)
      || previous && Math.abs(previous[0].box.y - group[0].box.y) > 2.5 * typical) break
    aligned.push(group)
  }
  return aligned
}

function matchingRules(a: PdfBox, b: PdfBox, typical: number) {
  return Math.abs(a.x - b.x) < typical && Math.abs(right(a) - right(b)) < typical
}

// A tall three-line table may have no intervening graphics. Only cross a
// large gap if a continuous run of aligned rows joins both horizontal rules.
function rowsConnect(a: PdfBox, b: PdfBox, lines: Line[], typical: number) {
  const [upper, lower] = a.y < b.y ? [a, b] : [b, a]
  const cells = lines.filter(l => centerY(l.box) > centerY(upper) && centerY(l.box) < centerY(lower)
    && overlapX(l.box, upper) > 0).sort((x, y) => centerY(x.box) - centerY(y.box))
  if (!cells.length || cells.some(l => l.kind !== 'paragraph' || l.box.x < upper.x - typical
    || right(l.box) > right(upper) + typical)) return false
  if (cells[0].box.y - bottom(upper) > 2 * typical || lower.y - bottom(cells.at(-1)!.box) > 2 * typical) return false
  const groups = groupRows(cells, typical)
  return groups.length >= 3 && alignedRows(groups, typical).length === groups.length
}

function nearestGroup(
  caption: Line,
  captions: Line[],
  graphics: PdfGraphicElement[],
  lines: Line[],
  typical: number,
  numberedEquations: ReadonlySet<Line>,
  claimedTableGraphics?: ReadonlySet<PdfGraphicElement>,
  gutter: PageGutter | null = null,
): Candidate {
  const { kind, label } = caption.caption!
  const box = caption.box
  const result: Candidate = { kind, label, caption, box, graphics: [], lines: [], reasons: [] }
  // Neighbouring captions constrain the vertical search. A parallel column with
  // its own caption cannot supply panels even if the first caption is long.
  const peers = captions.filter(c => c !== caption && Math.abs(c.box.y - box.y) < 0.045 && overlapX(c.box, box) <= 0)
  const inLane = (b: PdfBox) => inColumn(b, box) && !peers.some(peer => overlapX(b, peer.box) > overlapX(b, box))
  const barriers = captions.filter(c => c !== caption && inLane(c.box))
  let top = 0, foot = 1
  for (const barrier of barriers) {
    if (bottom(barrier.box) < box.y) top = Math.max(top, bottom(barrier.box))
    if (barrier.box.y > bottom(box)) foot = Math.min(foot, barrier.box.y)
  }
  // A nearby bitmap alone is not table evidence. In particular, it can be a
  // figure beside its own caption, immediately before the next table heading.
  // Also prevent a subsequent table caption from re-claiming rules owned by an established preceding table.
  const nearby = graphics.filter(g => (kind !== 'table' || (g.kind === 'path' && !claimedTableGraphics?.has(g)))
    && inLane(g.box) && centerY(g.box) > top && centerY(g.box) < foot)
  const along = (b: PdfBox, above: boolean) => above ? box.y - bottom(b) : b.y - bottom(box)
  const seeds = nearby.filter(g => isPanel(g.box) || (kind === 'table' && isRule(g.box)))
  const gap = (above: boolean) => seeds.reduce((nearest, g) => {
    if ((centerY(g.box) < centerY(box)) !== above) return nearest
    return Math.min(nearest, Math.max(0, along(g.box, above)))
  }, Infinity)
  const upperGap = gap(true), lowerGap = gap(false)
  const above = kind === 'figure' ? upperGap <= 0.08 || lowerGap >= 0.05
    : upperGap < 0.05 && (lowerGap > 0.08 || upperGap < 0.012 && upperGap < lowerGap)
  const candidates = nearby.filter(g => (centerY(g.box) < centerY(box)) === above)
    .sort((a, b) => along(a.box, above) - along(b.box, above))

  // A caption can name several aligned panels or a cluster of vector paths.
  // Extend across short gaps or a continuous table, never across genuine body prose.
  // Precompute same-baseline peers restricted to this table's lane & column in one sorted sliding window.
  const laneLines = lines
    .filter(l => l !== caption && inLane(l.box))
    .sort((a, b) => centerY(a.box) - centerY(b.box))
  const sameLanePeers = new Set<Line>()
  let peerStart = 0
  for (let i = 0; i < laneLines.length; i++) {
    const a = laneLines[i]
    const ay = centerY(a.box)
    while (peerStart < i && ay - centerY(laneLines[peerStart].box) >= typical * 0.5) peerStart++
    const start = Math.max(peerStart, i - 32)
    for (let j = start; j < i; j++) {
      const b = laneLines[j]
      if (overlapX(a.box, b.box) > 0.01) continue
      if (crossesDetectedGutter(a.box, b.box, gutter)) continue
      sameLanePeers.add(a)
      sameLanePeers.add(b)
    }
  }
  const candidateRules = kind === 'table' ? candidates.filter(g => isRule(g.box)) : []
  const maxRuleWidth = candidateRules.reduce((m, g) => Math.max(m, g.box.width), 0)
  const minRuleX = candidateRules.length ? Math.min(...candidateRules.map(g => g.box.x)) : 0
  const maxRuleRight = candidateRules.length ? Math.max(...candidateRules.map(g => right(g.box))) : 1
  const hasInnerSubRules = candidateRules.some(g => g.box.width < maxRuleWidth * 0.92)
  const ruleAlongs = candidateRules.map(g => along(g.box, above)).sort((a, b) => a - b)
  const lowerBoundNum = (arr: readonly number[], target: number) => {
    let lo = 0, hi = arr.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (arr[mid] < target) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  const maxRuleAlong = ruleAlongs.length ? ruleAlongs[ruleAlongs.length - 1] : -Infinity
  const isTableObstacle = (l: Line) => {
    if (l.kind === 'caption' || l.kind === 'heading') return true
    if (l.text.length <= 65) return false
    const dist = along(l.box, above)
    const withinRuleSpan = maxRuleWidth > 0.25
      && l.box.x >= minRuleX - 0.015
      && right(l.box) <= maxRuleRight + 0.015
    // Multi-cell rows inside the same column/lane and numeric-heavy rows belong inside a table, not as prose obstacles.
    if (sameLanePeers.has(l) && (!maxRuleWidth || withinRuleSpan)) return false
    const digits = (l.text.match(/\d/g) ?? []).length
    if (digits / Math.max(1, l.text.length) >= 0.18) return false
    // A wrapped sub-column cell or tightly-sandwiched text row sitting inside horizontal rules
    // (e.g. a textual survey table with midrules) belongs inside the table, not as a prose obstacle.
    if (withinRuleSpan && l.box.width < maxRuleWidth * 0.72 && maxRuleAlong > dist) {
      return false
    }
    if (withinRuleSpan && hasInnerSubRules && ruleAlongs.length >= 2) {
      const nextIdx = lowerBoundNum(ruleAlongs, dist + 1e-6)
      const prevRule = nextIdx > 0 ? ruleAlongs[nextIdx - 1] : -Infinity
      const nextRule = nextIdx < ruleAlongs.length ? ruleAlongs[nextIdx] : Infinity
      if (dist - prevRule <= 0.055 && nextRule - dist <= 0.075) return false
    }
    // A short explanatory note immediately between a table caption and the top rule does not block the table.
    if (dist >= 0 && dist < 2.2 * typical && ruleAlongs.length) {
      const nextIdx = lowerBoundNum(ruleAlongs, dist + 1e-6)
      if (nextIdx < ruleAlongs.length && ruleAlongs[nextIdx] < dist + 2.5 * typical) return false
    }
    return true
  }
  const obstacles = lines.filter(l => l !== caption && inLane(l.box)
    && (kind === 'figure' ? !annotation(l, typical) : isTableObstacle(l)))
  const stop = obstacles.reduce((d, l) => {
    const delta = along(l.box, above)
    return delta >= 0 ? Math.min(d, delta + l.box.height) : d
  }, Infinity)
  let reach = 0.08
  let lastRule: PdfBox | undefined
  let interrupted = false
  for (const g of candidates) {
    const delta = along(g.box, above)
    const rule = kind === 'table' && isRule(g.box)
    if (delta >= stop || delta > reach) {
      if (!rule || !lastRule || !matchingRules(lastRule, g.box, typical)) break
      if (delta >= stop || !rowsConnect(lastRule, g.box, lines, typical)) {
        interrupted = true
        break
      }
    }
    if (rule) lastRule = g.box
    result.graphics.push(g)
    reach = Math.max(reach, delta + g.box.height + (kind === 'table' ? 0.12 : 0.034))
  }
  if (kind === 'figure' && above && !peers.length) includePanels(result.graphics, graphics, box)
  if (kind === 'figure' && !result.graphics.some(g => isPanel(g.box))) {
    const side = graphics.filter(g => isPanel(g.box) && overlapY(box, g.box) > 0
      && overlapX(box, g.box) <= 0 && overlapX(box, g.box) > -0.035
      && !captions.some(c => c !== caption && c.caption?.kind === 'figure'
        && inColumn(c.box, g.box) && overlapY(c.box, g.box) > -0.08))
    if (side.length === 1) result.graphics = side
  }
  if (kind === 'table') {
    const rows = lines.filter(l => (l.kind === 'paragraph' || l.kind === 'formula')
      && (centerY(l.box) < centerY(box)) === above && l.box.y >= top && bottom(l.box) <= foot)
    const bounds = result.graphics.length ? envelope(result.graphics) : null
    if (bounds && isPanel(bounds)) {
      // A narrow caption may miss outer columns. Restore only cells in a
      // multi-cell row inside the paired rules, leaving lone notes as conflicts.
      const rules = result.graphics.filter(g => isRule(g.box) && matchingRules(g.box, bounds, typical))
      const frame = rules.length >= 2 ? envelope(rules) : null
      const cells = rows.filter(l => intersects(bounds, l.box))
      const extra = new Set<Line>()
      if (frame && isPanel(frame) && !peers.some(peer => inColumn(frame, peer.box))) {
        const enclosed = cells.filter(l => l.box.x >= frame.x && right(l.box) <= right(frame) && intersects(frame, l.box))
        for (const group of groupRows(enclosed, typical)) {
          if (group.length > 1) for (const cell of group) extra.add(cell)
        }
      }
      result.lines = cells.filter(l => inLane(l.box) || extra.has(l))
    } else {
      // Borderless / booktabs tables: detect row-aligned cells on either side of the caption.
      const detected = detectBorderlessTable(caption, lines, typical, inLane, peers.length > 0, top, foot, above)
      if (detected) {
        result.lines = detected.lines
        if (interrupted || detected.incomplete) {
          result.reasons.push('incomplete-table')
        }
      }
    }
  } else if (result.graphics.length) {
    const visual = envelope(result.graphics)
    result.lines = figureLabels(visual, lines, typical, numberedEquations)
    // Tick labels can sit between the plotted region and its axis title.
    // Extend once, only below the plot and above this figure's caption.
    const edge = bottom(envelope([...result.graphics, ...result.lines]))
    if (edge > bottom(visual) && result.caption) {
      const limit = result.caption.box.y
      result.lines.push(...lines.filter(line => annotation(line, typical)
        && line.box.y >= edge && line.box.y - edge < typical && bottom(line.box) < limit
        && line.box.x >= visual.x && right(line.box) <= right(visual)))
    }
  }
  const parts = [...result.graphics, ...result.lines]
  if (parts.length) result.box = envelope(parts)
  if (!parts.length || !isPanel(result.box)) {
    result.reasons.push('missing-visual-boundary')
  } else if (kind === 'table') {
    // A horizontal rule or a row of headers is not evidence of a complete table.
    if (result.lines.length < 4 || result.box.height < 0.04 || result.box.width < 0.12) {
      result.reasons.push('incomplete-table')
    }
    // Recorded stroke bounds and font ascenders are estimates. A sub-line
    // clearance of less than one fifth of a line is unsafe even before padding.
    if (overlapY(result.box, box) > -typical / 5) result.reasons.push('caption-too-close')
  } else if (kind === 'figure' && (result.box.width * result.box.height < 0.012
    || result.box.width < 0.25 * caption.box.width || !isPanel(envelope(result.graphics)))) {
    result.reasons.push('incomplete-figure')
  }
  return result
}

export function pageCandidates(
  lines: Line[],
  graphics: PdfGraphicElement[],
  typical: number,
  warnings: string[],
  gutter: PageGutter | null = null,
) {
  const objects: Candidate[] = []
  const captions = lines.filter(l => l.caption)
  const scan = graphics.some(g => g.kind === 'image' && g.box.width >= 0.85 && g.box.height >= 0.85)
  if (scan) warnings.push('page-background')
  const ink = graphics.filter(g => !(g.box.width >= 0.85 && g.box.height >= 0.85))
  if (captions.length > MAX_CANDIDATES) {
    warnings.push('too-many-captions')
    return objects
  }
  const hasFigureGraphics = ink.some(g => isPanel(g.box))
  const numberedEquations = hasFigureGraphics ? findNumberedEquationLines(lines, typical, gutter) : new Set<Line>()
  const claimedTableGraphics = new Set<PdfGraphicElement>()
  for (const caption of captions) {
    const candidate = nearestGroup(caption, captions, ink, lines, typical, numberedEquations, claimedTableGraphics, gutter)
    if (candidate.kind === 'table' && candidate.lines.length >= 4) {
      for (const g of candidate.graphics) claimedTableGraphics.add(g)
    }
    objects.push(candidate)
  }
  const assigned = new Set(objects.flatMap(o => o.graphics))
  if (!scan) {
    for (const g of ink) {
      if (objects.length >= MAX_CANDIDATES) break
      if (assigned.has(g) || g.kind !== 'image' || !isPanel(g.box)
        || g.box.width * g.box.height < 0.015 || bottom(g.box) <= 0.09 || g.box.y >= 0.91) continue
      const labels = figureLabels(g.box, lines, typical, numberedEquations)
      const near = captions.some(c => overlapY(c.box, g.box) > -0.1 && overlapX(c.box, g.box) > -0.025)
      const panel = lines.some(l => panelMarker.test(l.text) && inColumn(l.box, g.box)
        && overlapY(l.box, g.box) > -2 * typical)
      objects.push({ kind: 'figure', box: envelope([g, ...labels]), graphics: [g], lines: labels,
        reasons: panel ? ['ambiguous-panels'] : near ? ['ambiguous-caption'] : [] })
    }
  }
  const claimed = new Set(objects.flatMap(o => o.lines))
  for (const group of groupFormulas(lines.filter(l => !claimed.has(l)), typical, MAX_CANDIDATES - objects.length, gutter)) {
    objects.push({ kind: 'formula', ...group, box: envelope(group.lines), graphics: [],
      reasons: ['unverified-formula-layout'] })
  }

  // Stable reading IDs do not depend on whitespace margins or nearby prose.
  objects.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
  for (const object of objects) {
    const members = new Set<Line | PdfGraphicElement>([...object.graphics, ...object.lines])
    if (scan || warnings.some(w => /layout-truncated|graphics-incomplete|graphics-budget-exceeded|text-incomplete|text-unavailable|invalid-geometry/.test(w))) {
      object.reasons.push('incomplete-layout')
    }
    if (objects.some(other => other !== object && intersects(other.box, object.box))) {
      object.reasons.push('ambiguous-boundary')
    }
    // Do not offer isolated fragments of a panel group as independent figures.
    if (object.kind === 'figure' && object.graphics.length && ink.some(g => g.kind === 'image' && !members.has(g)
      && !assigned.has(g) && overlapY(g.box, object.box) > 0.65 * Math.min(g.box.height, object.box.height)
      && overlapX(g.box, object.box) > -0.04)) object.reasons.push('ambiguous-panels')
    if (members.size && object.kind !== 'formula') {
      clearances(object, [...lines, ...ink].filter(e => !members.has(e)), typical)
    }
    if (object.box.width * object.box.height > MAX_INLINE_PAGE_FRACTION) object.reasons.push('page-sized-region')
  }
  return objects
}
