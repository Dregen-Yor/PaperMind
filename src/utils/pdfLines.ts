import type { PdfBox } from '../types/pdfAnalysis'
import { overlapX, overlapY, right, union, type Line } from './pdfBlocks'
import {
  classifyBoxColumn, crossesDetectedGutter, type ColumnId, type PageLayoutModel, type TextFragment,
} from './pdfLayoutModel'

export interface VisualLine extends Line {
  baselineY: number
  bodyHeight: number
  coreBox: PdfBox
  columnId: ColumnId
  fragments: TextFragment[]
}

const CLOSING_PUNCT = /^[,.;:!?)\]}>”’」』%]+$/
const OPENING_PUNCT = /[(\[{<“‘「『]$/
const TALL_MATH_OP = /^[∑∏∫∮⋂⋃⋁⋀⨂⨁]+$/

function isScriptOrTinyFragment(frag: TextFragment, bodyHeight: number, bodyFontHeight: number): boolean {
  const trimmed = frag.run.text.trim()
  if (TALL_MATH_OP.test(trimmed)) return true
  if (frag.fontHeight < bodyFontHeight * 0.78 || frag.run.box.height < bodyHeight * 0.68) {
    return trimmed.length <= 24
  }
  // Keep full-height on-baseline math tokens (h, =, F, W, x, (, )) in primary hosts
  // so inline equations never punch horizontal holes through prose lines.
  return /^[.,;:]$/.test(trimmed) && frag.run.box.width < 0.012
}

function weightedMedianBoxHeight(fragments: readonly TextFragment[], fallback: number): number {
  const weighted: Array<{ h: number; w: number }> = []
  let total = 0
  for (const frag of fragments) {
    const chars = frag.run.text.replace(/\s+/g, '').length
    if (!chars || frag.run.box.height <= 0) continue
    weighted.push({ h: frag.run.box.height, w: chars })
    total += chars
  }
  if (!weighted.length) return fallback
  weighted.sort((a, b) => a.h - b.h)
  const half = total / 2
  let acc = 0
  for (const item of weighted) {
    acc += item.w
    if (acc >= half) return item.h
  }
  return weighted[weighted.length - 1].h
}

/**
 * Serialize x-sorted fragments with asymmetric spacing rules:
 * - base -> script (e.g. R -> d, x -> m): tight unless wide gap
 * - script -> normal prose (e.g. d -> when, (N) -> as well): normal word spacing
 */
function serializeFragments(
  fragments: readonly TextFragment[],
  emWidth: number,
  bodyHeight: number,
  bodyFontHeight: number = bodyHeight,
): string {
  const sorted = [...fragments].sort((a, b) => a.run.box.x - b.run.box.x || a.baselineY - b.baselineY)
  let out = ''
  let prev: TextFragment | undefined
  for (const frag of sorted) {
    const val = frag.run.text.trim()
    if (!val) continue
    if (!prev) {
      out = val
      prev = frag
      continue
    }
    const gap = frag.run.box.x - right(prev.run.box)
    const explicitSpace = /^\s/.test(frag.run.text) || /\s$/.test(prev.run.text)
    const prevIsSmallScript = prev.fontHeight < bodyFontHeight * 0.82
    const currIsSmallScript = frag.fontHeight < bodyFontHeight * 0.82
    const baselineShift = Math.abs(frag.baselineY - prev.baselineY) > bodyHeight * 0.14
    const baseToScript = !prevIsSmallScript && currIsSmallScript && baselineShift
    const scriptToProse = prevIsSmallScript && !currIsSmallScript
    const tightPunct = CLOSING_PUNCT.test(val) || OPENING_PUNCT.test(out)

    let needSpace = false
    if (explicitSpace) {
      needSpace = true
    } else if (tightPunct) {
      needSpace = false
    } else if (baseToScript) {
      // Base -> superscript/subscript: keep tight unless separated by a clear word gap.
      needSpace = gap > Math.max(0.0035, emWidth * 0.38)
    } else if (scriptToProse) {
      // Script -> normal prose (e.g. `Rd` + `when`, `X(N)` + `as well`): use standard word spacing.
      needSpace = gap > Math.max(0.0008, emWidth * 0.09)
    } else {
      needSpace = gap > Math.max(0.001, emWidth * 0.12)
    }
    out += (needSpace ? ' ' : '') + val
    prev = frag
  }
  return out
}

function makeVisualLine(
  fragments: TextFragment[],
  coreFragments: TextFragment[],
  layout: PageLayoutModel,
  bodyHeight: number,
  skipSerialize = false,
): VisualLine {
  const emWidth = bodyHeight * layout.aspectRatio
  const core = coreFragments.length ? coreFragments : fragments
  const coreBox = core.map(f => f.run.box).reduce(union)
  const box = fragments.map(f => f.run.box).reduce(union)
  const baselineY = core.reduce((s, f) => s + f.baselineY, 0) / core.length
  const sorted = [...fragments].sort((a, b) => a.run.box.x - b.run.box.x || a.baselineY - b.baselineY)
  return {
    box,
    coreBox,
    baselineY,
    bodyHeight,
    medianBoxHeight: weightedMedianBoxHeight(sorted, box.height),
    columnId: classifyBoxColumn(coreBox, layout.gutter),
    text: skipSerialize ? '' : serializeFragments(sorted, emWidth, bodyHeight),
    memberIds: sorted.map(f => f.run.id),
    kind: 'paragraph',
    fragments: sorted,
  }
}

/**
 * Pass 1: Build conservative structural lines for headings, captions, tables,
 * figures, and display formulas. Isolates vertical sidebar artifacts immediately
 * and strictly enforces detected column gutters and bounded baseline tolerances.
 */
export function buildStructuralLines(
  fragments: readonly TextFragment[],
  layout: PageLayoutModel,
): { lines: VisualLine[]; sidebarArtifacts: TextFragment[] } {
  const sidebarArtifacts: TextFragment[] = []
  const horizontal: TextFragment[] = []
  const rotatedNonSidebar: TextFragment[] = []

  for (const frag of fragments) {
    if (frag.isSidebarArtifact) sidebarArtifacts.push(frag)
    else if (frag.orientation === 'horizontal') horizontal.push(frag)
    else rotatedNonSidebar.push(frag)
  }

  horizontal.sort((a, b) => a.baselineY - b.baselineY || a.run.box.x - b.run.box.x)

  const tol = Math.max(0.003, layout.refHeight * 0.34)
  const bands: TextFragment[][] = []
  const bandRefY: number[] = []
  const bandCoreCount: number[] = []

  for (const frag of horizontal) {
    const lastIdx = bands.length - 1
    const sameBand = lastIdx >= 0
      && Math.abs(frag.baselineY - bandRefY[lastIdx]) <= tol
      && frag.run.box.height <= layout.refHeight * 4.5
    if (sameBand) {
      bands[lastIdx].push(frag)
      if (frag.run.box.height <= layout.refHeight * 1.6) {
        const c = bandCoreCount[lastIdx]
        bandRefY[lastIdx] = (bandRefY[lastIdx] * c + frag.baselineY) / (c + 1)
        bandCoreCount[lastIdx] = c + 1
      }
    } else {
      bands.push([frag])
      bandRefY.push(frag.baselineY)
      bandCoreCount.push(1)
    }
  }

  const lines: VisualLine[] = []
  for (const band of bands) {
    band.sort((a, b) => a.run.box.x - b.run.box.x)
    let group: TextFragment[] = []
    let groupBox: PdfBox | undefined

    const flushGroup = () => {
      if (!group.length) return
      const core = group.filter(f => f.run.box.height >= layout.refHeight * 0.65)
      lines.push(makeVisualLine(group, core, layout, layout.refHeight))
      group = []
      groupBox = undefined
    }

    for (const frag of band) {
      if (!groupBox) {
        group = [frag]
        groupBox = frag.run.box
        continue
      }
      const gap = frag.run.box.x - right(groupBox)
      const minH = Math.min(groupBox.height, frag.run.box.height)
      const crosses = crossesDetectedGutter(groupBox, frag.run.box, layout.gutter)
      if (!crosses && gap < Math.min(0.024, 1.6 * Math.max(minH, layout.refHeight * 0.75))) {
        group.push(frag)
        groupBox = union(groupBox, frag.run.box)
      } else {
        flushGroup()
        group = [frag]
        groupBox = frag.run.box
      }
    }
    flushGroup()
  }

  for (const frag of rotatedNonSidebar) {
    lines.push(makeVisualLine([frag], [frag], layout, layout.refHeight))
  }

  return { lines, sidebarArtifacts }
}

function crossesAnyObject(a: PdfBox, b: PdfBox, objectBoxes: readonly PdfBox[]): boolean {
  if (!objectBoxes.length) return false
  const leftEdge = Math.min(a.x, b.x)
  const rightEdge = Math.max(right(a), right(b))
  const topEdge = Math.min(a.y, b.y)
  const botEdge = Math.max(a.y + a.height, b.y + b.height)
  const span: PdfBox = { x: leftEdge, y: topEdge, width: rightEdge - leftEdge, height: botEdge - topEdge }
  for (const obj of objectBoxes) {
    if (overlapY(span, obj) > 0.002 && overlapX(span, obj) > 0.005) {
      const [first, second] = a.x <= b.x ? [a, b] : [b, a]
      if (obj.x >= right(first) - 0.005 && right(obj) <= second.x + 0.005) return true
    }
  }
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

interface HostRecord {
  line: VisualLine
  primaryRightEdges: readonly number[]
  isPrimaryHost: boolean
}

/**
 * Pass 2: Reconstruct clean prose visual lines from unclaimed text fragments
 * after tables, figures, display formulas, captions, headings, and margins have
 * locked their memberIds. Uses immutable primary hosts for order-independent
 * script/math attachment and defers serialization until reunification completes.
 */
export function reconstructProseVisualLines(
  unclaimedFragments: readonly TextFragment[],
  layout: PageLayoutModel,
  bodyHeight: number,
  claimedObjectBoxes: readonly PdfBox[],
): VisualLine[] {
  const horiz = unclaimedFragments.filter(f => !f.isSidebarArtifact && f.orientation === 'horizontal')
  const rotated = unclaimedFragments.filter(f => !f.isSidebarArtifact && f.orientation !== 'horizontal')
  if (!horiz.length && !rotated.length) return []

  const emWidth = bodyHeight * layout.aspectRatio
  // Match body-height fragments so pages dominated by tiny figure labels (e.g. ResNet Fig 3)
  // never drag bodyFontHeight down and eject 7pt LaTeX superscripts into primary hosts.
  const bodyMatchedFontHeights = horiz
    .filter(f =>
      f.fontHeight > 0
      && f.run.box.height >= bodyHeight * 0.85
      && f.run.box.height <= bodyHeight * 1.25
      && f.run.text.trim().length >= 4)
    .map(f => f.fontHeight)
    .sort((a, b) => a - b)
  const longFontHeights = bodyMatchedFontHeights.length >= 3
    ? bodyMatchedFontHeights
    : horiz
      .filter(f => f.fontHeight > 0 && f.run.text.trim().length >= 8)
      .map(f => f.fontHeight)
      .sort((a, b) => a - b)
  const fallbackFontHeights = longFontHeights.length >= 3
    ? longFontHeights
    : horiz.filter(f => f.fontHeight > 0).map(f => f.fontHeight).sort((a, b) => a - b)
  const bodyFontHeight = fallbackFontHeights.length
    ? fallbackFontHeights[Math.floor(fallbackFontHeights.length / 2)]
    : bodyHeight

  const primary: TextFragment[] = []
  const attachable: TextFragment[] = []

  for (const frag of horiz) {
    if (isScriptOrTinyFragment(frag, bodyHeight, bodyFontHeight)) attachable.push(frag)
    else primary.push(frag)
  }

  const buildHostRecords = (input: TextFragment[], maxGap: number, isPrimaryHost: boolean): HostRecord[] => {
    if (!input.length) return []
    const sorted = [...input].sort((a, b) => a.baselineY - b.baselineY || a.run.box.x - b.run.box.x)
    const tol = Math.max(0.0028, bodyHeight * 0.32)
    const bands: TextFragment[][] = []
    const bandY: number[] = []

    for (const frag of sorted) {
      const idx = bands.length - 1
      if (idx >= 0 && Math.abs(frag.baselineY - bandY[idx]) <= tol) {
        bands[idx].push(frag)
      } else {
        bands.push([frag])
        bandY.push(frag.baselineY)
      }
    }

    const result: HostRecord[] = []
    for (const band of bands) {
      band.sort((a, b) => a.run.box.x - b.run.box.x)
      let group: TextFragment[] = []
      let groupBox: PdfBox | undefined

      const flush = () => {
        if (!group.length) return
        const snap = [...group]
        const primaryRightEdges = snap.map(f => right(f.run.box)).sort((a, b) => a - b)
        result.push({
          line: makeVisualLine(snap, snap, layout, bodyHeight, true),
          primaryRightEdges,
          isPrimaryHost,
        })
        group = []
        groupBox = undefined
      }

      for (const frag of band) {
        if (!groupBox) {
          group = [frag]
          groupBox = frag.run.box
          continue
        }
        const gap = frag.run.box.x - right(groupBox)
        const crosses = crossesDetectedGutter(groupBox, frag.run.box, layout.gutter)
          || crossesAnyObject(groupBox, frag.run.box, claimedObjectBoxes)
        if (!crosses && gap < maxGap) {
          group.push(frag)
          groupBox = union(groupBox, frag.run.box)
        } else {
          flush()
          group = [frag]
          groupBox = frag.run.box
        }
      }
      flush()
    }
    return result
  }

  const proseMaxGap = Math.min(0.048, Math.max(0.024, emWidth * 2.6))
  const hostRecords = buildHostRecords(primary, proseMaxGap, true)
  hostRecords.sort((a, b) => a.line.baselineY - b.line.baselineY || a.line.coreBox.x - b.line.coreBox.x)
  const hostYs = hostRecords.map(r => r.line.baselineY)

  // Order-independent attachment: score strictly against immutable `primaryFragments` and `coreBox`.
  const maxAttachY = Math.max(0.007, bodyHeight * 1.15)
  const maxAttachX = Math.max(0.028, emWidth * 2.4)
  const unattached: TextFragment[] = []

  for (const frag of attachable) {
    const isTallOp = TALL_MATH_OP.test(frag.run.text.trim())
    const verticalLimit = isTallOp ? maxAttachY : Math.max(0.006, bodyHeight * 0.95)
    const startIdx = lowerBound(hostYs, frag.baselineY - verticalLimit)
    let bestHost: HostRecord | null = null
    let bestCost = Infinity

    for (let i = startIdx; i < hostRecords.length && i - startIdx < 64; i++) {
      const rec = hostRecords[i]
      const host = rec.line
      if (host.baselineY - frag.baselineY > verticalLimit) break
      const dy = Math.abs(frag.baselineY - host.baselineY)
      if (dy > verticalLimit) continue
      if (crossesDetectedGutter(host.coreBox, frag.run.box, layout.gutter)) continue
      if (crossesAnyObject(host.coreBox, frag.run.box, claimedObjectBoxes)) continue

      const horizGap = frag.run.box.x > right(host.coreBox)
        ? frag.run.box.x - right(host.coreBox)
        : host.coreBox.x > right(frag.run.box)
          ? host.coreBox.x - right(frag.run.box)
          : 0
      if (horizGap > maxAttachX) continue

      const minRight = frag.run.box.x - emWidth * 0.75
      const maxRight = frag.run.box.x + 0.004
      const edgeIdx = lowerBound(rec.primaryRightEdges, minRight)
      const tightAnchor = edgeIdx < rec.primaryRightEdges.length && rec.primaryRightEdges[edgeIdx] <= maxRight
      const cost = (dy / bodyHeight) + 0.4 * (horizGap / Math.max(emWidth, 0.005)) - (tightAnchor ? 0.45 : 0)
      if (cost < bestCost) {
        bestCost = cost
        bestHost = rec
      }
    }

    if (bestHost) {
      bestHost.line.fragments.push(frag)
      bestHost.line.box = union(bestHost.line.box, frag.run.box)
    } else {
      unattached.push(frag)
    }
  }

  // Group remaining unattached fragments (e.g. smaller-font footnote lines) cleanly among themselves.
  const footnoteRecords = buildHostRecords(unattached, Math.min(0.032, Math.max(0.02, emWidth * 2.0)), false)

  // Reunite horizontal prose fragments on the same visual row split by shifted math symbols,
  // always keeping the primary prose host's baseline & coreBox canonical and deferring serialization.
  const allRecords = [...hostRecords, ...footnoteRecords]
    .sort((a, b) => a.line.baselineY - b.line.baselineY || a.line.coreBox.x - b.line.coreBox.x)
  const reunited: HostRecord[] = []
  const rowJoinY = Math.max(0.0045, bodyHeight * 0.55)
  const containedScriptY = Math.max(0.008, bodyHeight * 0.98)
  const rowJoinMaxGap = Math.min(0.065, Math.max(0.035, emWidth * 3.6))

  const isHorizontallyContainedScript = (small: HostRecord, host: HostRecord): boolean => {
    if (small.isPrimaryHost || !host.isPrimaryHost) return false
    if (small.line.box.width >= 0.08 || small.line.box.width <= 0) return false
    const xOv = overlapX(host.line.box, small.line.box)
    return xOv >= small.line.box.width * 0.7
  }

  const mergeIntoRecord = (target: HostRecord, incoming: HostRecord) => {
    const prev = target.line
    const line = incoming.line
    const adoptLineAsPrimary = !target.isPrimaryHost && incoming.isPrimaryHost
    prev.fragments.push(...line.fragments)
    prev.box = union(prev.box, line.box)
    if (adoptLineAsPrimary) {
      prev.baselineY = line.baselineY
      prev.coreBox = line.coreBox
      target.isPrimaryHost = true
    } else if (incoming.isPrimaryHost) {
      prev.coreBox = union(prev.coreBox, line.coreBox)
    }
    prev.columnId = classifyBoxColumn(prev.coreBox, layout.gutter)
  }

  for (const rec of allRecords) {
    const line = rec.line
    const matchIndices: number[] = []
    for (let i = reunited.length - 1; i >= 0 && reunited.length - i <= 64; i--) {
      const prevRec = reunited[i]
      const prev = prevRec.line
      const dy = line.baselineY - prev.baselineY
      if (dy > containedScriptY) break
      const contained = isHorizontallyContainedScript(rec, prevRec) || isHorizontallyContainedScript(prevRec, rec)
      if (!contained && dy > rowJoinY) continue
      const yOverlap = overlapY(prev.box, line.box)
      const minH = Math.min(prev.box.height, line.box.height)
      if (!contained && yOverlap < minH * 0.25 && Math.abs(dy) > bodyHeight * 0.45) continue
      if (crossesDetectedGutter(prev.box, line.box, layout.gutter)) continue
      if (crossesAnyObject(prev.box, line.box, claimedObjectBoxes)) continue
      const [leftL, rightL] = prev.box.x <= line.box.x ? [prev, line] : [line, prev]
      const hGap = rightL.box.x - right(leftL.box)
      if (!contained && (hGap < -0.025 || hGap > rowJoinMaxGap)) continue
      matchIndices.push(i)
    }
    if (matchIndices.length) {
      // Bridge multiple split horizontal segments on the same visual row (e.g. wide inline math subscripts).
      matchIndices.sort((a, b) => a - b)
      const target = reunited[matchIndices[0]]
      mergeIntoRecord(target, rec)
      for (let m = matchIndices.length - 1; m >= 1; m--) {
        const extraIdx = matchIndices[m]
        mergeIntoRecord(target, reunited[extraIdx])
        reunited.splice(extraIdx, 1)
      }
    } else {
      reunited.push(rec)
    }
  }

  // Final single-pass sort and serialization per reconstructed line.
  const finalLines: VisualLine[] = reunited.map(({ line }) => {
    line.fragments.sort((a, b) => a.run.box.x - b.run.box.x || a.baselineY - b.baselineY)
    line.text = serializeFragments(line.fragments, emWidth, bodyHeight, bodyFontHeight)
    line.memberIds = line.fragments.map(f => f.run.id)
    return line
  })

  const rotatedLines = rotated.map(f => makeVisualLine([f], [f], layout, bodyHeight))
  return [...finalLines, ...rotatedLines]
}
