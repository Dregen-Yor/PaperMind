import type { PdfBox, PdfContentBlock, PdfLayoutPage, PdfTextElement } from '../types/pdfAnalysis'
import { bottom, right } from './pdfBlocks'

export type FragmentOrientation = 'horizontal' | 'vertical' | 'rotated'
export type ColumnId = 'full' | 'left' | 'right'

export interface TextFragment {
  run: PdfTextElement
  baselineY: number
  fontHeight: number
  orientation: FragmentOrientation
  isSidebarArtifact: boolean
}

export interface PageGutter {
  left: number
  right: number
  center: number
  /** Vertical extent `[minY, maxY]` of the two-column region so spanning headers/authors above are not split. */
  minY: number
  maxY: number
  splitBands: number
}

export interface PageLayoutModel {
  page: number
  width: number
  height: number
  aspectRatio: number
  refHeight: number
  gutter: PageGutter | null
}

const ARXIV_STAMP = /\barxiv:\d{4}\.\d+/i

function computeAngle(run: PdfTextElement, page: PdfLayoutPage): number {
  const verticalOffset = run.direction === 'ttb' ? Math.PI / 2 : 0
  if (page.transform && page.transform.length === 6 && run.matrix && run.matrix.length === 6) {
    const [a, b, c, d] = page.transform
    const [m, n] = run.matrix
    return Math.atan2(b * m + d * n, a * m + c * n) + verticalOffset
  }
  const trimmed = run.text.trim()
  if (verticalOffset !== 0 || (trimmed.length >= 8 && run.box.height > run.box.width * 2.5)) {
    return Math.PI / 2
  }
  return 0
}

function computeBaselineY(run: PdfTextElement, page: PdfLayoutPage, horizontal: boolean): number {
  const fallback = run.box.y + 0.8 * run.box.height
  if (!horizontal || !page.transform || page.transform.length !== 6 || !run.matrix || run.matrix.length !== 6 || page.height <= 0) {
    return fallback
  }
  const [, b, , d, , f] = page.transform
  const [, , , , tx, ty] = run.matrix
  const raw = (b * tx + d * ty + f) / page.height
  if (Number.isFinite(raw) && raw >= run.box.y - 0.008 && raw <= bottom(run.box) + 0.008) {
    return raw
  }
  return fallback
}

function computeFontHeight(run: PdfTextElement, page: PdfLayoutPage): number {
  const boxH = run.box.height
  if (run.fontSize > 0 && page.height > 0) {
    const norm = run.fontSize / page.height
    if (boxH > 0) {
      return Math.max(0.35 * boxH, Math.min(1.8 * boxH, norm))
    }
    return norm
  }
  return boxH
}

/**
 * Extract geometric text fragments with true display orientation, baseline Y,
 * normalized font height, and isolated vertical sidebar artifacts (e.g. arXiv stamps).
 */
export function extractTextFragments(runs: readonly PdfTextElement[], page: PdfLayoutPage): TextFragment[] {
  const out: TextFragment[] = []
  for (const run of runs) {
    const trimmed = run.text.trim()
    if (!trimmed) continue
    const angle = computeAngle(run, page)
    const sinA = Math.abs(Math.sin(angle))
    const orientation: FragmentOrientation = sinA < 0.35
      ? 'horizontal'
      : sinA > 0.85
        ? 'vertical'
        : 'rotated'
    const horizontal = orientation === 'horizontal'
    const inSideMargin = run.box.x < 0.085 || right(run.box) > 0.915
    const tallNarrow = run.box.height > 0.10 && run.box.width < 0.065
    const isSidebarArtifact = (!horizontal && inSideMargin && (tallNarrow || ARXIV_STAMP.test(trimmed)))
      || (inSideMargin && tallNarrow && ARXIV_STAMP.test(trimmed))

    out.push({
      run,
      baselineY: computeBaselineY(run, page, horizontal),
      fontHeight: computeFontHeight(run, page),
      orientation,
      isSidebarArtifact,
    })
  }
  return out
}

function estimateRefHeight(fragments: readonly TextFragment[]): number {
  const samples: Array<{ h: number; w: number }> = []
  for (const f of fragments) {
    if (f.isSidebarArtifact || f.orientation !== 'horizontal') continue
    if (f.run.box.height < 0.004 || f.run.box.height > 0.05) continue
    const len = f.run.text.trim().replace(/\s+/g, '').length
    if (len < 3) continue
    samples.push({ h: f.run.box.height, w: Math.min(len, 60) })
  }
  if (!samples.length) {
    const fallback = fragments
      .filter(f => !f.isSidebarArtifact && f.orientation === 'horizontal' && f.run.box.height > 0)
      .map(f => f.run.box.height)
      .sort((a, b) => a - b)
    return Math.max(0.006, Math.min(0.024, fallback[Math.floor(fallback.length / 2)] ?? 0.012))
  }
  samples.sort((a, b) => a.h - b.h)
  const total = samples.reduce((s, item) => s + item.w, 0)
  let acc = 0
  for (const item of samples) {
    acc += item.w
    if (acc >= total / 2) return Math.max(0.006, Math.min(0.024, item.h))
  }
  return 0.012
}

interface Interval {
  x0: number
  x1: number
  y0: number
  y1: number
  chars: number
  cjkChars: number
  alphaCjkChars: number
  digitSymbolChars: number
  runs: number
}

interface PreliminaryBand {
  y0: number
  y1: number
  intervals: Interval[]
}

function buildPreliminaryBands(fragments: readonly TextFragment[], refHeight: number): PreliminaryBand[] {
  const horiz = fragments
    .filter(f => !f.isSidebarArtifact && f.orientation === 'horizontal' && f.run.box.height <= refHeight * 2.4)
    .sort((a, b) => a.baselineY - b.baselineY || a.run.box.x - b.run.box.x)

  const tol = Math.max(0.003, refHeight * 0.32)
  const bands: TextFragment[][] = []
  const bandY: number[] = []

  for (const frag of horiz) {
    const lastIdx = bands.length - 1
    if (lastIdx >= 0 && Math.abs(frag.baselineY - bandY[lastIdx]) <= tol) {
      bands[lastIdx].push(frag)
    } else {
      bands.push([frag])
      bandY.push(frag.baselineY)
    }
  }

  const mergeGap = Math.min(0.0065, Math.max(0.004, refHeight * 0.6))
  return bands.map((band) => {
    band.sort((a, b) => a.run.box.x - b.run.box.x)
    const intervals: Interval[] = []
    let y0 = 1
    let y1 = 0
    for (const frag of band) {
      const x0 = frag.run.box.x
      const x1 = right(frag.run.box)
      const fy0 = frag.run.box.y
      const fy1 = bottom(frag.run.box)
      if (fy0 < y0) y0 = fy0
      if (fy1 > y1) y1 = fy1
      const text = frag.run.text.trim()
      const nonWs = text.replace(/\s+/g, '')
      const chars = text.length
      const cjk = (nonWs.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
      const alphaCjk = (nonWs.match(/[A-Za-z]/g) ?? []).length + cjk
      const digitSym = Math.max(0, nonWs.length - alphaCjk)
      const prev = intervals.at(-1)
      if (prev && x0 - prev.x1 < mergeGap) {
        prev.x1 = Math.max(prev.x1, x1)
        prev.y0 = Math.min(prev.y0, fy0)
        prev.y1 = Math.max(prev.y1, fy1)
        prev.chars += chars
        prev.cjkChars += cjk
        prev.alphaCjkChars += alphaCjk
        prev.digitSymbolChars += digitSym
        prev.runs += 1
      } else {
        intervals.push({ x0, x1, y0: fy0, y1: fy1, chars, cjkChars: cjk, alphaCjkChars: alphaCjk, digitSymbolChars: digitSym, runs: 1 })
      }
    }
    return { y0, y1, intervals }
  })
}

function isProseColumnSide(
  sideIntervals: readonly Interval[],
  minSideSpan: number,
  minSideChars: number,
): boolean {
  if (!sideIntervals.length) return false
  const span = Math.max(...sideIntervals.map(iv => iv.x1)) - Math.min(...sideIntervals.map(iv => iv.x0))
  // Script-aware effective character count: each CJK ideograph carries roughly 2x Latin character width.
  const effectiveChars = sideIntervals.reduce((s, iv) => s + iv.chars + iv.cjkChars, 0)
  if (span < minSideSpan || effectiveChars < minSideChars) return false
  const alphaCjk = sideIntervals.reduce((s, iv) => s + iv.alphaCjkChars, 0)
  const nonWs = alphaCjk + sideIntervals.reduce((s, iv) => s + iv.digitSymbolChars, 0)
  // Reject numeric benchmark tables (e.g. "80.6 74.5 73.8 - - -") masquerading as prose columns.
  if (nonWs > 0 && alphaCjk / nonWs < 0.45) return false
  // Merge normal intra-column word gaps (< 0.014) before counting disconnected table cells.
  const coarseCells: Array<{ x0: number; x1: number }> = []
  for (const iv of sideIntervals) {
    const prev = coarseCells.at(-1)
    if (prev && iv.x0 - prev.x1 < 0.014) prev.x1 = Math.max(prev.x1, iv.x1)
    else coarseCells.push({ x0: iv.x0, x1: iv.x1 })
  }
  const maxContigSpan = Math.max(...coarseCells.map(c => c.x1 - c.x0))
  // Four or more tiny disconnected cells without any contiguous prose run indicates a table row, not a prose column.
  if (coarseCells.length >= 4 && maxContigSpan < minSideSpan * 0.45) return false
  return true
}

/**
 * Detect a persistent vertical two-column gutter using both synchronized baseline
 * pairs AND staggered vertical whitespace occupancy (so two columns with uneven
 * leading or different font sizes are still reliably separated), while tracking
 * the exact vertical `[minY, maxY]` range of the two-column region and clamping
 * above full-width bottom footnotes.
 */
function detectGutter(bands: readonly PreliminaryBand[]): { gutter: PageGutter | null; syncSplitBands: number } {
  if (bands.length < 2) return { gutter: null, syncSplitBands: 0 }
  let best: PageGutter | null = null
  let bestSync = 0
  let bestScore = -1
  const minSideSpan = bands.length <= 6 ? 0.14 : 0.22
  const minSideChars = bands.length <= 6 ? 10 : 24

  // Derive translation-invariant candidate gutter centers from BOTH:
  // 1) measured inter-interval gaps within synchronized rows, and
  // 2) opposing left-end / right-start interval edges across staggered rows.
  const gapCounts = new Map<number, number>()
  const leftEndCounts = new Map<number, number>()
  const rightStartCounts = new Map<number, number>()
  for (const band of bands) {
    const ivs = band.intervals
    for (let k = 0; k < ivs.length; k++) {
      const iv = ivs[k]
      if (iv.x1 >= 0.40 && iv.x1 <= 0.58) {
        const b = Math.round(iv.x1 * 2000) / 2000
        leftEndCounts.set(b, (leftEndCounts.get(b) ?? 0) + 1)
      }
      if (iv.x0 >= 0.42 && iv.x0 <= 0.60) {
        const b = Math.round(iv.x0 * 2000) / 2000
        rightStartCounts.set(b, (rightStartCounts.get(b) ?? 0) + 1)
      }
      if (k + 1 < ivs.length) {
        const gap = ivs[k + 1].x0 - iv.x1
        if (gap >= 0.007 && gap <= 0.14) {
          const mid = (iv.x1 + ivs[k + 1].x0) / 2
          if (mid >= 0.42 && mid <= 0.58) {
            const bucket = Math.round(mid * 2000) / 2000
            gapCounts.set(bucket, (gapCounts.get(bucket) ?? 0) + 1)
          }
        }
      }
    }
  }
  const topLeftEnds = [...leftEndCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([x]) => x)
  const topRightStarts = [...rightStartCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([x]) => x)
  for (const le of topLeftEnds) {
    for (const rs of topRightStarts) {
      const gap = rs - le
      if (gap < 0.007 || gap > 0.14) continue
      const mid = (le + rs) / 2
      if (mid < 0.42 || mid > 0.58) continue
      const bucket = Math.round(mid * 2000) / 2000
      gapCounts.set(bucket, (gapCounts.get(bucket) ?? 0) + 1)
    }
  }
  const candidateSet = new Set<number>(
    [...gapCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 96)
      .map(([x]) => x),
  )
  for (let gx = 0.42; gx <= 0.5801; gx += 0.01) {
    candidateSet.add(Math.round(gx * 1000) / 1000)
  }

  for (const gx of candidateSet) {
    let syncSplitBands = 0
    let leftOnlyProse = 0
    let rightOnlyProse = 0
    let crossingBands = 0
    let maxLeftRight = 0
    let minRightLeft = 1
    let minY = 1
    let maxY = 0
    let lastSyncY1 = 0
    const leftYs: number[] = []
    const rightYs: number[] = []
    const intraWordGaps: number[] = []
    const wideCrossingYs: Array<{ y0: number; y1: number }> = []
    const sideOnlyEvents: Array<{ y0: number; y1: number; side: 'left' | 'right' }> = []
    const compatibleBandYs: Array<{ y0: number; y1: number }> = []

    for (const band of bands) {
      const { intervals } = band
      if (!intervals.length) continue
      // Exact partition with zero dead-zone: every interval is strictly left (x1 <= gx),
      // strictly right (x0 >= gx), or crossing gx (x0 < gx && x1 > gx).
      const crosses = intervals.some(iv => iv.x0 < gx && iv.x1 > gx)
      if (crosses) {
        // Count crossing prose lines even when emitted as short word-by-word runs.
        const bandMinX = intervals[0].x0
        const bandMaxX = intervals[intervals.length - 1].x1
        const bandEffChars = intervals.reduce((s, iv) => s + iv.chars + iv.cjkChars, 0)
        const bandAlphaCjk = intervals.reduce((s, iv) => s + iv.alphaCjkChars + iv.cjkChars, 0)
        if (bandMinX < gx - 0.03 && bandMaxX > gx + 0.03 && bandEffChars >= 16) {
          crossingBands++
          if (bandMinX < gx - 0.05 && bandMaxX > gx + 0.05 && bandAlphaCjk >= 16) {
            wideCrossingYs.push({ y0: band.y0, y1: band.y1 })
          }
        }
        continue
      }
      const leftIntervals = intervals.filter(iv => iv.x1 <= gx)
      const rightIntervals = intervals.filter(iv => iv.x0 >= gx)
      const hasLeftProse = isProseColumnSide(leftIntervals, minSideSpan, minSideChars)
      const hasRightProse = isProseColumnSide(rightIntervals, minSideSpan, minSideChars)

      if (hasLeftProse && hasRightProse) {
        syncSplitBands++
        const lr = Math.max(...leftIntervals.map(iv => iv.x1))
        const rl = Math.min(...rightIntervals.map(iv => iv.x0))
        if (lr > maxLeftRight) maxLeftRight = lr
        if (rl < minRightLeft) minRightLeft = rl
        if (band.y0 < minY) minY = band.y0
        if (band.y1 > maxY) maxY = band.y1
        if (band.y1 > lastSyncY1) lastSyncY1 = band.y1
        compatibleBandYs.push({ y0: band.y0, y1: band.y1 })
        for (const side of [leftIntervals, rightIntervals]) {
          for (let k = 0; k + 1 < side.length; k++) {
            const g = side[k + 1].x0 - side[k].x1
            if (g > 0.002 && g < 0.025) intraWordGaps.push(g)
          }
        }
      } else if (hasLeftProse && !rightIntervals.length) {
        leftOnlyProse++
        leftYs.push((band.y0 + band.y1) / 2)
        sideOnlyEvents.push({ y0: band.y0, y1: band.y1, side: 'left' })
        compatibleBandYs.push({ y0: band.y0, y1: band.y1 })
        const lr = Math.max(...leftIntervals.map(iv => iv.x1))
        if (lr > maxLeftRight) maxLeftRight = lr
        if (band.y0 < minY) minY = band.y0
      } else if (hasRightProse && !leftIntervals.length) {
        rightOnlyProse++
        rightYs.push((band.y0 + band.y1) / 2)
        sideOnlyEvents.push({ y0: band.y0, y1: band.y1, side: 'right' })
        compatibleBandYs.push({ y0: band.y0, y1: band.y1 })
        const rl = Math.min(...rightIntervals.map(iv => iv.x0))
        if (rl < minRightLeft) minRightLeft = rl
        if (band.y0 < minY) minY = band.y0
      } else if (hasLeftProse || hasRightProse) {
        // One side has full prose while the opposite side has a short closing line or section heading:
        // keep geometrically compatible within the gutter vertical extent without inflating split score.
        compatibleBandYs.push({ y0: band.y0, y1: band.y1 })
        if (hasLeftProse) {
          const lr = Math.max(...leftIntervals.map(iv => iv.x1))
          if (lr > maxLeftRight) maxLeftRight = lr
        }
        if (hasRightProse) {
          const rl = Math.min(...rightIntervals.map(iv => iv.x0))
          if (rl < minRightLeft) minRightLeft = rl
        }
      } else if ((leftIntervals.length > 0 || rightIntervals.length > 0) && band.y0 >= 0.095 && band.y1 <= 0.905) {
        // Short non-crossing bands inside the body area (e.g. closing lines or display equations
        // on either side of the gutter) stay inside the two-column extent unless blocked by a crossing band.
        compatibleBandYs.push({ y0: band.y0, y1: band.y1 })
      }
    }

    // Staggered two-column evidence: left and right bands occupy overlapping vertical ranges even if baselines don't align.
    let staggeredPairs = 0
    let staggeredMaxY = 0
    if (leftYs.length >= 3 && rightYs.length >= 3) {
      const overlapTop = Math.max(leftYs[0], rightYs[0])
      const overlapBot = Math.min(leftYs[leftYs.length - 1], rightYs[rightYs.length - 1])
      if (overlapBot > overlapTop + 0.04) {
        const leftInRange = leftYs.filter(y => y >= overlapTop - 0.02 && y <= overlapBot + 0.02).length
        const rightInRange = rightYs.filter(y => y >= overlapTop - 0.02 && y <= overlapBot + 0.02).length
        staggeredPairs = Math.min(leftInRange, rightInRange)
        staggeredMaxY = overlapBot + 0.01
      }
    }

    // Extend [minY, maxY] across geometrically compatible rows (including short opposing closing lines/headings),
    // clamping cleanly at any full-width crossing band (e.g. spanning title above or full-width bottom footnote below).
    const anchorMinY = minY
    const anchorMaxY = Math.max(lastSyncY1, staggeredMaxY)
    const topCrossing = [...wideCrossingYs].reverse().find(c => c.y1 <= anchorMinY + 0.005)
    const bottomCrossing = wideCrossingYs.find(c => c.y0 >= anchorMaxY - 0.005)
    for (const ev of [...sideOnlyEvents, ...compatibleBandYs]) {
      if (topCrossing && ev.y1 <= topCrossing.y1 + 0.005) continue
      if (bottomCrossing && ev.y0 >= bottomCrossing.y0 - 0.005) continue
      if (ev.y0 < minY) minY = ev.y0
      if (ev.y1 > maxY) maxY = ev.y1
    }

    const effectiveSplit = syncSplitBands + staggeredPairs
    const corridor = minRightLeft - maxLeftRight
    const minRequired = bands.length <= 6 ? 2 : 5
    if (effectiveSplit < minRequired) continue
    if (corridor < 0.007 || corridor > 0.14) continue
    // A real column gutter must be visibly wider than ordinary intra-line word spacing on fragmented lines.
    if (intraWordGaps.length >= 6) {
      intraWordGaps.sort((a, b) => a - b)
      const typicalWordGap = intraWordGaps[Math.floor(intraWordGaps.length / 2)]
      if (corridor < typicalWordGap * 1.45) continue
    }
    if (crossingBands > 0 && effectiveSplit < crossingBands * 0.65) continue
    // Guard against one-sided staggered matches without true opposing column balance.
    if (syncSplitBands === 0 && (leftOnlyProse < 4 || rightOnlyProse < 4)) continue

    const score = effectiveSplit * 10 - Math.abs(gx - 0.5) * 40 + Math.min(corridor, 0.05) * 30
    if (score > bestScore) {
      bestScore = score
      bestSync = syncSplitBands
      const clampedMaxY = bottomCrossing ? Math.min(maxY + 0.005, bottomCrossing.y0 - 0.002) : Math.min(1, maxY + 0.015)
      best = {
        left: maxLeftRight,
        right: minRightLeft,
        center: (maxLeftRight + minRightLeft) / 2,
        minY: Math.max(0, minY - 0.015),
        maxY: Math.max(minY, clampedMaxY),
        splitBands: effectiveSplit,
      }
    }
  }

  return { gutter: best, syncSplitBands: bestSync }
}

/**
 * Infer per-page layout models across a document, sharing both a two-column
 * prior for sparse pages and a conservative single-column prior that rejects
 * isolated weak/tabular false gutters on overwhelmingly single-column documents.
 */
export function inferDocumentLayouts(
  pages: readonly { page: PdfLayoutPage; fragments: readonly TextFragment[] }[],
): PageLayoutModel[] {
  const pageBands = pages.map(({ page, fragments }) => {
    const refHeight = estimateRefHeight(fragments)
    const bands = buildPreliminaryBands(fragments, refHeight)
    const aspectRatio = page.width > 0 && page.height > 0 ? page.height / page.width : 1.294
    const bandSpansRange = (band: PreliminaryBand, leftBound: number, rightBound: number): boolean => {
      if (!band.intervals.length) return false
      if (band.intervals.some(iv => iv.x0 < leftBound && iv.x1 > rightBound && (iv.alphaCjkChars + iv.cjkChars) >= 16)) {
        return true
      }
      // Also count fragmented word-by-word single-column lines whose word-spaced run spans across both bounds.
      let runX0 = band.intervals[0].x0
      let runX1 = band.intervals[0].x1
      let runAlpha = band.intervals[0].alphaCjkChars + band.intervals[0].cjkChars
      for (let k = 1; k < band.intervals.length; k++) {
        const iv = band.intervals[k]
        if (iv.x0 - runX1 < 0.015) {
          runX1 = Math.max(runX1, iv.x1)
          runAlpha += iv.alphaCjkChars + iv.cjkChars
        } else {
          if (runX0 < leftBound && runX1 > rightBound && runAlpha >= 16) return true
          runX0 = iv.x0
          runX1 = iv.x1
          runAlpha = iv.alphaCjkChars + iv.cjkChars
        }
      }
      return runX0 < leftBound && runX1 > rightBound && runAlpha >= 16
    }
    const wideCrossingBands = bands.filter(b => bandSpansRange(b, 0.42, 0.58)).length
    return { refHeight, bands, aspectRatio, wideCrossingBands }
  })

  const detections = pageBands.map(pb => detectGutter(pb.bands))
  const models: PageLayoutModel[] = pages.map(({ page }, idx) => ({
    page: page.page,
    width: page.width || 800,
    height: page.height || 1000,
    aspectRatio: pageBands[idx].aspectRatio,
    refHeight: pageBands[idx].refHeight,
    gutter: detections[idx].gutter,
  }))

  // Single-column document prior: drop weak isolated gutters (e.g. a table/figure page) on clearly single-column documents.
  const detectedCount = models.filter(m => m.gutter !== null).length
  const singleColProsePages = pageBands.filter(pb => pb.wideCrossingBands >= 8).length
  if (models.length >= 6 && detectedCount > 0 && detectedCount < models.length * 0.20 && singleColProsePages >= models.length * 0.50) {
    for (let i = 0; i < models.length; i++) {
      if (models[i].gutter && detections[i].syncSplitBands < 12) {
        models[i].gutter = null
      }
    }
  }

  // Document-level two-column prior for sparse pages (e.g. final References page) with compatible page geometry.
  const strongModels = models.filter(m => m.gutter && m.gutter.splitBands >= 6)
  if (strongModels.length >= 2 && strongModels.length >= models.length * 0.4) {
    const strongGutters = strongModels.map(m => m.gutter!)
    const medCenter = [...strongGutters].sort((a, b) => a.center - b.center)[Math.floor(strongGutters.length / 2)].center
    const medLeft = [...strongGutters].sort((a, b) => a.left - b.left)[Math.floor(strongGutters.length / 2)].left
    const medRight = [...strongGutters].sort((a, b) => a.right - b.right)[Math.floor(strongGutters.length / 2)].right
    const medAspect = [...strongModels].sort((a, b) => a.aspectRatio - b.aspectRatio)[Math.floor(strongModels.length / 2)].aspectRatio

    for (let i = 0; i < models.length; i++) {
      if (models[i].gutter) continue
      if (Math.abs(models[i].aspectRatio - medAspect) > 0.15) continue
      const bands = pageBands[i].bands
      const wideCrossings = bands.filter(b =>
        b.intervals.some(iv => iv.x0 < medLeft - 0.02 && iv.x1 > medRight + 0.02 && (iv.alphaCjkChars + iv.cjkChars) >= 16),
      ).length
      const alignedSideBands = bands.filter(b =>
        b.intervals.length > 0
        && b.intervals.every(iv => iv.x1 <= medRight + 0.008 || iv.x0 >= medLeft - 0.008)
        && b.intervals.some(iv => (iv.alphaCjkChars + iv.cjkChars) >= 12 && (iv.x1 - iv.x0) >= 0.18),
      )
      if (alignedSideBands.length >= 5 && wideCrossings <= alignedSideBands.length * 0.25) {
        models[i].gutter = {
          left: medLeft,
          right: medRight,
          center: medCenter,
          minY: Math.max(0, alignedSideBands[0].y0 - 0.015),
          maxY: Math.min(1, alignedSideBands[alignedSideBands.length - 1].y1 + 0.015),
          splitBands: 0,
        }
      }
    }
  }

  return models
}

/** True when `a` and `b` lie within the vertical extent of a detected gutter and sit on opposite sides of it. */
export function crossesDetectedGutter(a: PdfBox, b: PdfBox, gutter: PageGutter | null): boolean {
  if (!gutter) return false
  const cy = (a.y + a.height / 2 + b.y + b.height / 2) / 2
  // Do not split spanning titles or author rows located outside the two-column body region.
  if (cy < gutter.minY || cy > gutter.maxY) return false
  const [leftBox, rightBox] = a.x <= b.x ? [a, b] : [b, a]
  const leftEnd = right(leftBox)
  const leftMid = leftBox.x + leftBox.width / 2
  const rightMid = rightBox.x + rightBox.width / 2
  // Require evidence of opposing columns so a small script sitting slightly past the column edge
  // into the gutter (same side of gutter.center) is never detached from its host column.
  if (leftMid >= gutter.center || rightMid <= gutter.center) return false
  return leftEnd <= gutter.right + 0.004 && rightBox.x >= gutter.left - 0.004 && leftEnd < rightBox.x
}

/** Classify a box as full-width spanning, left column, or right column under a page layout model. */
export function classifyBoxColumn(box: PdfBox, gutter: PageGutter | null): ColumnId {
  if (!gutter) return 'full'
  const cy = box.y + box.height / 2
  if (cy < gutter.minY || cy > gutter.maxY) return 'full'
  const r = right(box)
  if (box.x < gutter.left - 0.015 && r > gutter.right + 0.015) return 'full'
  const mid = box.x + box.width / 2
  return mid < gutter.center ? 'left' : 'right'
}

/**
 * Region-aware reading order using the page's detected gutter:
 * full-width spanning elements (or regions outside `[gutter.minY, gutter.maxY]`)
 * flush pending left/right column stacks; single-column pages preserve strict top-to-bottom order.
 */
export function regionReadingOrder<T extends { box: PdfBox }>(
  items: readonly T[],
  gutter: PageGutter | null,
): T[] {
  const sorted = [...items].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
  if (!gutter) return sorted

  const ordered: T[] = []
  const left: T[] = []
  const rightCol: T[] = []
  const flush = () => {
    ordered.push(...left, ...rightCol)
    left.length = 0
    rightCol.length = 0
  }

  for (const item of sorted) {
    const col = classifyBoxColumn(item.box, gutter)
    if (col === 'full') {
      flush()
      ordered.push(item)
    } else if (col === 'left') {
      left.push(item)
    } else {
      rightCol.push(item)
    }
  }
  flush()
  return ordered
}

export function blockReadingOrder(blocks: PdfContentBlock[], gutter: PageGutter | null): PdfContentBlock[] {
  return regionReadingOrder(blocks, gutter)
}
