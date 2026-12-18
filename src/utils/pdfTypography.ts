import { marginKey, type Line } from './pdfBlocks'

export interface PageTypographyInput {
  lines: readonly Line[]
  repeated: ReadonlySet<string>
  confirmedMargins?: WeakSet<Line>
}

export interface DocumentTypography {
  docBodyHeight: number
  pageBodyHeights: number[]
}

const MIN_BODY_HEIGHT = 0.006
const MAX_BODY_HEIGHT = 0.024
const FALLBACK_BODY_HEIGHT = 0.012
const CLUSTER_TOLERANCE = 0.05

function clampBodyHeight(value: number): number {
  return Math.max(MIN_BODY_HEIGHT, Math.min(MAX_BODY_HEIGHT, value))
}

function isProseHeightCandidate(line: Line, repeated: ReadonlySet<string>, confirmedMargins?: WeakSet<Line>): boolean {
  const { box, text } = line
  const lineH = line.medianBoxHeight ?? box.height
  if (line.caption) return false
  if (confirmedMargins?.has(line)) return false
  const key = marginKey(line)
  if (key && (repeated.has(key) || key === '#')) return false
  if (lineH < 0.004 || lineH > 0.05) return false
  // Exclude rotated/vertical margin text (e.g. arXiv sidebar stamps) and tiny cells.
  if (box.width < 0.08 || box.width < lineH * 2) return false
  const trimmed = text.trim()
  const nonWs = trimmed.replace(/\s+/g, '')
  if (nonWs.length < 16) return false
  // Require predominantly natural-language letters or CJK characters.
  const letters = (trimmed.match(/[A-Za-z\u4e00-\u9fff]/g) ?? []).length
  if (letters / nonWs.length < 0.55) return false
  return true
}

interface WeightedSample {
  height: number
  weight: number
}

function weightedModeMedian(samples: WeightedSample[]): { height: number; totalWeight: number } | null {
  if (!samples.length) return null
  const sorted = [...samples].sort((a, b) => a.height - b.height)
  const clusters: Array<{ items: WeightedSample[]; totalWeight: number; anchor: number }> = []

  for (const sample of sorted) {
    const last = clusters.at(-1)
    if (last && (sample.height - last.anchor) / Math.max(last.anchor, 0.001) <= CLUSTER_TOLERANCE) {
      last.items.push(sample)
      last.totalWeight += sample.weight
    } else {
      clusters.push({ items: [sample], totalWeight: sample.weight, anchor: sample.height })
    }
  }

  let best = clusters[0]
  let grandTotal = 0
  for (const cluster of clusters) {
    grandTotal += cluster.totalWeight
    if (cluster.totalWeight > best.totalWeight) best = cluster
  }

  // Weighted median within the dominant cluster.
  const half = best.totalWeight / 2
  let acc = 0
  let median = best.items[0].height
  for (const item of best.items) {
    acc += item.weight
    if (acc >= half) {
      median = item.height
      break
    }
  }
  return { height: clampBodyHeight(median), totalWeight: grandTotal }
}

/**
 * Estimate document-level and page-level prose body heights using a
 * character-weighted dominant height cluster, preventing figure labels,
 * superscripts, and table cells from skewing heading thresholds.
 */
export function estimateDocumentTypography(pages: readonly PageTypographyInput[]): DocumentTypography {
  const pageSamples: WeightedSample[][] = pages.map(({ lines, repeated, confirmedMargins }) => {
    const samples: WeightedSample[] = []
    for (const line of lines) {
      if (!isProseHeightCandidate(line, repeated, confirmedMargins)) continue
      const nonWs = line.text.replace(/\s+/g, '').length
      samples.push({ height: line.medianBoxHeight ?? line.box.height, weight: Math.min(nonWs, 80) })
    }
    return samples
  })

  const allSamples = pageSamples.flat()
  const docEstimate = weightedModeMedian(allSamples)

  // Fallback to unweighted median across all horizontal lines when prose is sparse.
  const fallbackHeight = (() => {
    const heights = pages
      .flatMap(p => p.lines)
      .filter(l => l.box.width >= (l.medianBoxHeight ?? l.box.height))
      .map(l => l.medianBoxHeight ?? l.box.height)
      .sort((a, b) => a - b)
    return clampBodyHeight(heights[Math.floor(heights.length / 2)] ?? FALLBACK_BODY_HEIGHT)
  })()

  const docBodyHeight = docEstimate && docEstimate.totalWeight >= 120
    ? docEstimate.height
    : fallbackHeight

  const pageBodyHeights = pageSamples.map((samples) => {
    const local = weightedModeMedian(samples)
    if (!local || samples.length < 6 || local.totalWeight < 250) {
      return docBodyHeight
    }
    // Reconcile against document body height so a diagram-heavy page cannot collapse the threshold.
    const ratio = local.height / docBodyHeight
    if (docEstimate && docEstimate.totalWeight >= 250 && (ratio < 0.8 || ratio > 1.25)) {
      return docBodyHeight
    }
    return local.height
  })

  return { docBodyHeight, pageBodyHeights }
}
