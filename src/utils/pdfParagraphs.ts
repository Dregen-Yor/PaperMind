import type { PdfContentBlock } from '../types/pdfAnalysis'
import { right, union } from './pdfBlocks'
import type { VisualLine } from './pdfLines'
import { classifyBoxColumn, regionReadingOrder, type ColumnId, type PageLayoutModel } from './pdfLayoutModel'

export interface ColumnTypographyProfile {
  colLeft: number
  colRight: number
  colWidth: number
  bodyHeight: number
  emWidth: number
  linePitch: number
  linePitchMad: number
  paragraphPitch?: number
  firstLineIndent?: number
  sampleCount: number
}

export interface DocumentParagraphStats {
  linePitch?: number
  linePitchMad?: number
  paragraphPitch?: number
  firstLineIndent?: number
}

export interface BoundaryDecision {
  action: 'join' | 'break'
  score: number
  reasons: string[]
}

interface ParagraphState {
  firstLine: VisualLine
  previousLine: VisualLine
  lines: VisualLine[]
  mode: 'normal' | 'first-line-indent' | 'hanging-indent'
  continuationLeft: number
}

const SENTENCE_TERMINAL = /[.!?。！？:：]["'”’」』)]*$/
const ABBREVIATION_END = /\b(?:e\.g|i\.e|et\s+al|fig|figs|tab|eq|eqs|sec|secs|ch|no|vol|vs|dr|prof|mr|ms|cf|approx|ref|refs)\.$/i
const INCOMPLETE_END = /(?:[,;(\[{–—]|(?:\b(?:of|to|in|for|with|and|or|the|a|an|that|which|from|by|as|at|on|where|when|while|because|since|into|than|between)\s*))$/i
const HYPHEN_END = /[A-Za-z]-$/
const LOWERCASE_START = /^[a-z]/
const REFERENCE_ITEM_START = /^\[\d+\]\s+[A-Z\u4e00-\u9fff]/
const LIST_OR_THEOREM_START = /^(?:[（(](?:\d{1,2}|[a-z]|[ivxlcdm]{1,4})[)）]\s+[A-Z\u4e00-\u9fff]|\d{1,2}\.\s+[A-Z\u4e00-\u9fff]|[•▪◦‣–—-]\s+[A-Z\u4e00-\u9fff]|(?:Theorem|Lemma|Proposition|Definition|Corollary|Property|Proof|Remark|Example|Assumption|Algorithm)\b(?:\s+\d+(?:\.\d+)*)?[.:：\s]|(?:定理|引理|命题|定义|推论|性质|证明|注|例)(?:\s*(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)(?:[.:：)）\s]|$)|\s*[.:：]))/
const HANGING_HEAD_START = /^(?:\[\d+\]\s|[（(]\d{1,2}[)）]\s|\d{1,2}\.\s|[•▪◦‣–—-]\s)/
const FOOTNOTE_START = /^(?:[*†‡§¶]\s*\S|\d{1,2}\s+[A-Z\u4e00-\u9fff])/
const BOTTOM_FOOTNOTE_BLOCK = /^(?:[*†‡§¶]\s*\S|[1-9]\s*[A-Z][a-z]{2,})/
const CJK_OR_CONT_START = /^[a-z\u4e00-\u9fff\d(\[“‘]/

function median(sorted: readonly number[]): number {
  if (!sorted.length) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

interface ValueCluster {
  values: number[]
  median: number
  count: number
}

function clusterValues(values: readonly number[], tolerance: number): ValueCluster[] {
  if (!values.length) return []
  const sorted = [...values].sort((a, b) => a - b)
  const groups: number[][] = []
  for (const v of sorted) {
    const last = groups.at(-1)
    if (last && v - last[0] <= tolerance) last.push(v)
    else groups.push([v])
  }
  return groups.map(g => ({ values: g, median: median(g), count: g.length }))
}

function estimatePitchStats(
  pitches: readonly number[],
  bodyHeight: number,
): { linePitch: number; linePitchMad: number; paragraphPitch?: number; sampleCount: number } {
  const valid = pitches.filter(p => p >= 0.65 * bodyHeight && p <= 3.2 * bodyHeight)
  if (valid.length < 2) {
    return {
      linePitch: bodyHeight * 1.32,
      linePitchMad: Math.max(0.0008, bodyHeight * 0.08),
      sampleCount: valid.length,
    }
  }

  const tol = Math.max(0.0014, bodyHeight * 0.12)
  const clusters = clusterValues(valid, tol)
  // Dominant cluster = normal intra-paragraph baseline pitch (prefer smaller pitch on near ties).
  const sortedByCount = [...clusters].sort((a, b) => b.count - a.count || a.median - b.median)
  const primary = sortedByCount[0]
  const linePitch = primary.median
  const devs = primary.values.map(v => Math.abs(v - linePitch)).sort((a, b) => a - b)
  const linePitchMad = Math.max(0.0008, median(devs))

  // Secondary cluster strictly above normal leading represents a learned \parskip peak.
  const minParaPitch = linePitch + Math.max(0.28 * bodyHeight, 3.5 * linePitchMad)
  const maxParaPitch = linePitch + 1.9 * bodyHeight
  const secondary = clusters
    .filter(c => c !== primary && c.count >= 2 && c.median >= minParaPitch && c.median <= maxParaPitch)
    .sort((a, b) => b.count - a.count || a.median - b.median)[0]

  return {
    linePitch,
    linePitchMad,
    ...(secondary ? { paragraphPitch: secondary.median } : {}),
    sampleCount: valid.length,
  }
}

export interface ParagraphBlockLayoutMeta {
  firstLineX: number
  secondLineX?: number
  colLeft: number
}

function findSameRowPeers(sortedLines: readonly VisualLine[], bodyHeight: number): Set<VisualLine> {
  const peers = new Set<VisualLine>()
  const tol = bodyHeight * 0.45
  let rowStart = 0
  for (let i = 0; i < sortedLines.length; i++) {
    const a = sortedLines[i]
    while (rowStart < i && a.baselineY - sortedLines[rowStart].baselineY > tol) rowStart++
    const start = Math.max(rowStart, i - 32)
    for (let j = start; j < i; j++) {
      const b = sortedLines[j]
      if (b.coreBox.x >= right(a.coreBox) - 0.005 || right(b.coreBox) <= a.coreBox.x + 0.005) {
        peers.add(a)
        peers.add(b)
      }
    }
  }
  return peers
}

function isSubstantiveProseSample(
  line: VisualLine,
  layout: PageLayoutModel,
  sameRowPeers: ReadonlySet<VisualLine>,
): boolean {
  const nonWs = line.text.replace(/\s+/g, '')
  if (nonWs.length < 16) return false
  const alphaCjk = (nonWs.match(/[A-Za-z\u4e00-\u9fff]/g) ?? []).length
  if (alphaCjk / nonWs.length < 0.45) return false
  const minW = layout.gutter ? 0.16 : 0.25
  if (line.coreBox.width < minW) return false
  if (sameRowPeers.has(line)) return false
  return true
}

/**
 * Compute document-level fallback typography stats across all pages' prose visual lines
 * so short pages/columns inherit accurate leading and indent parameters without table pollution.
 */
export function estimateDocumentParagraphStats(
  pages: readonly { proseLines: readonly VisualLine[]; layout: PageLayoutModel; bodyHeight: number }[],
): DocumentParagraphStats {
  const allPitches: number[] = []
  const allIndents: number[] = []
  let refBodyHeight = 0.012
  const bodyHeights: number[] = []

  for (const { proseLines, layout, bodyHeight } of pages) {
    if (!proseLines.length) continue
    bodyHeights.push(bodyHeight)
    const emWidth = bodyHeight * layout.aspectRatio
    const byCol = new Map<ColumnId, VisualLine[]>()
    for (const line of proseLines) {
      const list = byCol.get(line.columnId) ?? []
      list.push(line)
      byCol.set(line.columnId, list)
    }

    for (const colLines of byCol.values()) {
      if (colLines.length < 3) continue
      const sorted = [...colLines].sort((a, b) => a.baselineY - b.baselineY)
      const sameRowPeers = findSameRowPeers(sorted, bodyHeight)
      const isProse = sorted.map(l => isSubstantiveProseSample(l, layout, sameRowPeers))
      const proseOnly = sorted.filter((_, idx) => isProse[idx])
      const sampleLines = proseOnly.length >= 3 ? proseOnly : sorted

      const leftClusters = clusterValues(sampleLines.map(l => l.coreBox.x), 0.004)
      const mainLeft = leftClusters
        .filter(c => c.count >= Math.max(2, sampleLines.length * 0.2))
        .sort((a, b) => a.median - b.median)[0]?.median
      if (mainLeft !== undefined) {
        const minInd = Math.max(0.006, 0.55 * emWidth)
        const maxInd = Math.min(0.06, 3.2 * emWidth)
        for (const l of sampleLines) {
          const dx = l.coreBox.x - mainLeft
          if (dx >= minInd && dx <= maxInd) allIndents.push(dx)
        }
      }
      // Measure pitch ONLY between geometrically consecutive compatible prose lines (never bridging removed rows).
      for (let i = 1; i < sorted.length; i++) {
        if (proseOnly.length >= 3 && (!isProse[i] || !isProse[i - 1])) continue
        const pitch = sorted[i].baselineY - sorted[i - 1].baselineY
        if (pitch >= 0.65 * bodyHeight && pitch <= 3.2 * bodyHeight) {
          allPitches.push(pitch)
        }
      }
    }
  }

  if (bodyHeights.length) {
    bodyHeights.sort((a, b) => a - b)
    refBodyHeight = median(bodyHeights)
  }

  const pitchStats = estimatePitchStats(allPitches, refBodyHeight)
  const indentClusters = clusterValues(allIndents, 0.0035)
  const dominantIndent = indentClusters
    .filter(c => c.count >= 3)
    .sort((a, b) => b.count - a.count)[0]

  return {
    ...(pitchStats.sampleCount >= 4 ? {
      linePitch: pitchStats.linePitch,
      linePitchMad: pitchStats.linePitchMad,
      paragraphPitch: pitchStats.paragraphPitch,
    } : {}),
    ...(dominantIndent ? { firstLineIndent: dominantIndent.median } : {}),
  }
}

function buildColumnProfile(
  colLines: readonly VisualLine[],
  layout: PageLayoutModel,
  bodyHeight: number,
  docStats: DocumentParagraphStats,
): ColumnTypographyProfile {
  const emWidth = bodyHeight * layout.aspectRatio
  const sameRowPeers = findSameRowPeers(colLines, bodyHeight)
  const isProse = colLines.map(l => isSubstantiveProseSample(l, layout, sameRowPeers))
  const proseOnly = colLines.filter((_, idx) => isProse[idx])
  const useFiltered = proseOnly.length >= 3
  const sampleLines = useFiltered ? proseOnly : colLines

  const xs = sampleLines.map(l => l.coreBox.x)
  const rights = sampleLines.map(l => right(l.coreBox)).sort((a, b) => a - b)
  const leftClusters = clusterValues(xs, 0.004)
  const significantLeft = leftClusters
    .filter(c => c.count >= Math.max(2, sampleLines.length * 0.2))
    .sort((a, b) => a.median - b.median)
  const colLeft = significantLeft[0]?.median ?? Math.min(...xs)
  const colRight = rights[Math.min(rights.length - 1, Math.floor(rights.length * 0.88))] ?? (colLeft + 0.3)
  const colWidth = Math.max(0.05, colRight - colLeft)

  const pitches: number[] = []
  for (let i = 1; i < colLines.length; i++) {
    if (useFiltered && (!isProse[i] || !isProse[i - 1])) continue
    const p = colLines[i].baselineY - colLines[i - 1].baselineY
    if (p >= 0.65 * bodyHeight && p <= 3.2 * bodyHeight) pitches.push(p)
  }
  const localPitch = estimatePitchStats(pitches, bodyHeight)
  const useDocPitch = localPitch.sampleCount < 4 && docStats.linePitch !== undefined
  const linePitch = useDocPitch ? docStats.linePitch! : localPitch.linePitch
  const linePitchMad = useDocPitch ? (docStats.linePitchMad ?? localPitch.linePitchMad) : localPitch.linePitchMad
  const paragraphPitch = localPitch.paragraphPitch ?? (
    docStats.paragraphPitch !== undefined && Math.abs(linePitch - (docStats.linePitch ?? linePitch)) <= 0.15 * bodyHeight
      ? docStats.paragraphPitch
      : undefined
  )

  const minInd = Math.max(0.006, 0.55 * emWidth)
  const maxInd = Math.min(0.06, 3.2 * emWidth)
  const colLeftCount = leftClusters.find(c => Math.abs(c.median - colLeft) <= 0.004)?.count ?? 0
  const indentCandidates = sampleLines
    .map(l => l.coreBox.x - colLeft)
    .filter(dx => dx >= minInd && dx <= maxInd)
  const indentClusters = clusterValues(indentCandidates, 0.0035)
  const localIndent = indentClusters
    .filter(c => c.count >= 2 && c.count < colLeftCount)
    .sort((a, b) => b.count - a.count)[0]
  const firstLineIndent = localIndent?.median ?? docStats.firstLineIndent

  return {
    colLeft,
    colRight,
    colWidth,
    bodyHeight,
    emWidth,
    linePitch,
    linePitchMad,
    ...(paragraphPitch !== undefined ? { paragraphPitch } : {}),
    ...(firstLineIndent !== undefined ? { firstLineIndent } : {}),
    sampleCount: localPitch.sampleCount,
  }
}

function isSentenceTerminal(text: string): boolean {
  const trimmed = text.trimEnd()
  if (!SENTENCE_TERMINAL.test(trimmed)) return false
  if (ABBREVIATION_END.test(trimmed)) return false
  return true
}

/**
 * Multi-evidence natural paragraph boundary classifier operating on clean prose
 * VisualLines within the same column and layout region.
 */
export function decideParagraphBoundary(
  state: ParagraphState,
  next: VisualLine,
  profile: ColumnTypographyProfile,
): BoundaryDecision {
  const prev = state.previousLine
  const prevText = prev.text.trimEnd()
  const nextText = next.text.trimStart()
  const pitch = next.baselineY - prev.baselineY
  const { colLeft, colRight, colWidth, bodyHeight, emWidth, linePitch, linePitchMad, paragraphPitch, firstLineIndent } = profile
  const marginTol = Math.max(0.005, 0.35 * emWidth)
  const prevLeft = prev.coreBox.x
  const nextLeft = next.coreBox.x
  const reasons: string[] = []

  // 1. Structural hard breaks.
  if (pitch < 0.45 * bodyHeight) {
    return { action: 'break', score: 10, reasons: ['nonmonotonic-or-side-by-side'] }
  }
  const hardGap = Math.max(linePitch + 1.35 * bodyHeight, 2.75 * bodyHeight)
  if (pitch > hardGap) {
    return { action: 'break', score: 10, reasons: ['large-vertical-gap'] }
  }
  if (Math.abs(nextLeft - prevLeft) > marginTol
    && (nextLeft < colLeft - Math.max(0.025, 1.5 * emWidth) || nextLeft > colLeft + Math.max(0.09, 5 * emWidth))) {
    return { action: 'break', score: 10, reasons: ['extreme-horizontal-shift'] }
  }

  // Reference entry starts a new block when not wrapped mid-sentence inside body prose.
  if (REFERENCE_ITEM_START.test(nextText) && (isSentenceTerminal(prevText) || state.mode === 'hanging-indent' || !INCOMPLETE_END.test(prevText))) {
    return { action: 'break', score: 10, reasons: ['reference-entry-start'] }
  }

  // Bottom-of-page footnote starting with an explicit footnote marker (*, †, ‡, §, ¶, or smaller-font numbered note).
  const prevHeight = prev.medianBoxHeight ?? prev.coreBox.height
  const nextHeight = next.medianBoxHeight ?? next.coreBox.height
  if (next.coreBox.y >= 0.72
    && FOOTNOTE_START.test(nextText)
    && (nextHeight <= prevHeight * 0.88 || (/^[*†‡§¶]/.test(nextText) && pitch > linePitch + 0.12 * bodyHeight))) {
    return { action: 'break', score: 10, reasons: ['footnote-start'] }
  }

  const normalPitchCeiling = linePitch + Math.max(0.32 * bodyHeight, 3.5 * linePitchMad)
  const learnedMidpoint = paragraphPitch !== undefined ? (linePitch + paragraphPitch) / 2 : undefined
  const exceedsLearnedParaPitch = learnedMidpoint !== undefined && pitch >= learnedMidpoint
  const isNormalPitch = pitch <= normalPitchCeiling && !exceedsLearnedParaPitch
  const fillRatio = (right(prev.coreBox) - colLeft) / colWidth
  const prevEndedSentence = isSentenceTerminal(prevText)

  // 2. Strong continuity protections.
  if (HYPHEN_END.test(prevText) && LOWERCASE_START.test(nextText) && pitch <= linePitch + Math.max(0.45 * bodyHeight, 4.5 * linePitchMad)) {
    return { action: 'join', score: -8, reasons: ['hyphenated-word-wrap'] }
  }

  // Hanging-indent continuation (reference entries, bullets, and description-list items).
  if (state.mode === 'hanging-indent') {
    if (isNormalPitch && Math.abs(nextLeft - state.continuationLeft) <= marginTol && !LIST_OR_THEOREM_START.test(nextText)) {
      return { action: 'join', score: -6, reasons: ['hanging-indent-continuation'] }
    }
    // Returning to the original left margin starts the next description / reference item.
    if (Math.abs(nextLeft - state.firstLine.coreBox.x) <= marginTol && nextLeft < state.continuationLeft - Math.max(0.005, 0.35 * emWidth)) {
      return { action: 'break', score: 7, reasons: ['hanging-indent-next-item'] }
    }
  }
  const reasonableRightShift = nextLeft > prevLeft + Math.max(0.006, 0.45 * emWidth)
    && nextLeft < prevLeft + Math.max(0.07, 4.5 * emWidth)
  const explicitHangingHead = state.lines.length === 1 && HANGING_HEAD_START.test(prevText)
  const implicitHangingHead = state.lines.length === 1 && !prevEndedSentence && fillRatio >= 0.88 && colWidth >= 0.20
  if (isNormalPitch && reasonableRightShift && (explicitHangingHead || implicitHangingHead) && !LIST_OR_THEOREM_START.test(nextText)) {
    return { action: 'join', score: -5, reasons: ['hanging-indent-body-start'] }
  }

  // 3. Multi-evidence scoring.
  let score = 0

  // 3a. Vertical pitch evidence (single highest-strength signal).
  const strongGapThresh = linePitch + Math.max(0.36 * bodyHeight, 4.5 * linePitchMad)
  const moderateGapThresh = linePitch + Math.max(0.20 * bodyHeight, 2.5 * linePitchMad)
  if (exceedsLearnedParaPitch) {
    score += 6
    reasons.push('learned-paragraph-pitch')
  } else if (profile.sampleCount >= 4 && pitch > strongGapThresh) {
    score += 5
    reasons.push('strong-vertical-gap')
  } else if (profile.sampleCount < 4 && pitch > Math.max(linePitch * 1.45, 1.95 * bodyHeight)) {
    score += 5
    reasons.push('sparse-strong-vertical-gap')
  } else if (profile.sampleCount >= 4 && pitch > moderateGapThresh) {
    score += 2
    reasons.push('moderate-vertical-gap')
  }

  // 3b. Asymmetric first-line indent evidence.
  const indentMin = firstLineIndent !== undefined
    ? Math.max(0.005, firstLineIndent - Math.max(0.0045, 0.35 * emWidth))
    : Math.max(0.008, 0.65 * emWidth)
  const indentMax = firstLineIndent !== undefined
    ? firstLineIndent + Math.max(0.006, 0.55 * emWidth)
    : Math.min(0.05, 2.8 * emWidth)

  const prevIsIndented = prevLeft - colLeft >= indentMin && prevLeft - colLeft <= indentMax
  const nextIsIndented = nextLeft - colLeft >= indentMin && nextLeft - colLeft <= indentMax
  const nextAtMargin = Math.abs(nextLeft - colLeft) <= marginTol

  if (state.lines.length === 1 && prevIsIndented && nextAtMargin && isNormalPitch) {
    // Line 1 (indented) -> Line 2 (returned to column margin): STRONG continuation!
    score -= 6
    reasons.push('indent-return-to-margin')
  } else if (nextIsIndented && !prevIsIndented && (prevEndedSentence || fillRatio < 0.88 || !isNormalPitch)) {
    score += 5
    reasons.push('first-line-indent')
  } else if (nextIsIndented && prevIsIndented && prevEndedSentence && prev.coreBox.width < colWidth * 0.85) {
    // Two consecutive single-line indented paragraphs.
    score += 5
    reasons.push('consecutive-short-indented-paragraph')
  }

  // 3c. Explicit enumerated / bulleted / theorem starter (guarded against mid-sentence citations).
  if (LIST_OR_THEOREM_START.test(nextText) && !INCOMPLETE_END.test(prevText)) {
    score += 6
    reasons.push('list-or-theorem-start')
  }

  // 3d. Closing-line width & terminal punctuation.
  if (colWidth >= 0.20) {
    if (fillRatio < 0.50 && colRight - right(prev.coreBox) > 0.08) {
      score += 3
      reasons.push('very-short-closing-line')
    } else if (fillRatio < 0.78 && colRight - right(prev.coreBox) > 0.05) {
      score += 2
      reasons.push('short-closing-line')
    } else if (fillRatio >= 0.92 && isNormalPitch && !nextIsIndented) {
      score -= 1
      reasons.push('full-width-previous-line')
    }
  }

  if (prevEndedSentence) {
    score += 2
    reasons.push('sentence-terminal')
  } else if (INCOMPLETE_END.test(prevText)) {
    score -= 4
    reasons.push('incomplete-syntax')
  }

  if (LOWERCASE_START.test(nextText)) {
    score -= 3
    reasons.push('lowercase-continuation')
  }

  return {
    action: score >= 5 ? 'break' : 'join',
    score,
    reasons,
  }
}

/**
 * Group ordered prose visual lines within a single page into natural paragraph
 * blocks, preserving non-prose structural barriers (headings, captions, tables,
 * figures, formulas, headers/footers) untouched.
 */
export function reconstructPageBlocks(
  page: number,
  proseLines: readonly VisualLine[],
  nonProseBlocks: readonly PdfContentBlock[],
  layout: PageLayoutModel,
  bodyHeight: number,
  docStats: DocumentParagraphStats,
  blockMeta?: WeakMap<PdfContentBlock, ParagraphBlockLayoutMeta>,
): PdfContentBlock[] {
  // Build per-column profiles across all prose lines on the page.
  const proseByCol = new Map<ColumnId, VisualLine[]>()
  for (const line of proseLines) {
    const list = proseByCol.get(line.columnId) ?? []
    list.push(line)
    proseByCol.set(line.columnId, list)
  }
  const profiles = new Map<ColumnId, ColumnTypographyProfile>()
  for (const [col, list] of proseByCol) {
    const sorted = [...list].sort((a, b) => a.baselineY - b.baselineY)
    profiles.set(col, buildColumnProfile(sorted, layout, bodyHeight, docStats))
  }

  // Separate margin headers/footers (including vertical sidebar stamps like arXiv)
  // from body items so they NEVER sit between two consecutive prose lines and split a paragraph.
  const headers: PdfContentBlock[] = []
  const footers: PdfContentBlock[] = []
  const bodyNonProse: PdfContentBlock[] = []
  for (const block of nonProseBlocks) {
    if (block.kind === 'header') headers.push(block)
    else if (block.kind === 'footer') footers.push(block)
    else bodyNonProse.push(block)
  }

  type TaggedItem =
    | { tag: 'prose'; line: VisualLine; box: VisualLine['box']; col: ColumnId }
    | { tag: 'fixed'; block: PdfContentBlock; box: PdfContentBlock['box']; col: ColumnId }

  const allItems: TaggedItem[] = [
    ...proseLines.map(line => ({ tag: 'prose' as const, line, box: line.box, col: line.columnId })),
    ...bodyNonProse.map(block => ({
      tag: 'fixed' as const,
      block,
      box: block.box,
      col: classifyBoxColumn(block.box, layout.gutter),
    })),
  ]

  // Reuse shared region-aware reading order from pdfLayoutModel so column ordering never diverges.
  const ordered = regionReadingOrder(allItems, layout.gutter)

  const out: PdfContentBlock[] = []
  let state: ParagraphState | null = null
  let stateCol: ColumnId | null = null
  let stateProfile: ColumnTypographyProfile | null = null

  const flushState = () => {
    if (!state) return
    const lines = state.lines
    const block: PdfContentBlock = {
      id: '',
      page,
      box: lines.map(l => l.box).reduce(union),
      kind: 'paragraph',
      text: lines.map(l => l.text).join('\n'),
      memberIds: lines.flatMap(l => l.memberIds),
    }
    if (blockMeta && stateProfile) {
      blockMeta.set(block, {
        firstLineX: lines[0].coreBox.x,
        ...(lines.length > 1 ? { secondLineX: lines[1].coreBox.x } : {}),
        colLeft: stateProfile.colLeft,
      })
    }
    out.push(block)
    state = null
    stateCol = null
    stateProfile = null
  }

  const createState = (line: VisualLine, profile: ColumnTypographyProfile): ParagraphState => {
    const indentMin = profile.firstLineIndent !== undefined
      ? Math.max(0.005, profile.firstLineIndent - 0.005)
      : Math.max(0.008, 0.65 * profile.emWidth)
    const isIndented = line.coreBox.x - profile.colLeft >= indentMin
    return {
      firstLine: line,
      previousLine: line,
      lines: [line],
      mode: isIndented ? 'first-line-indent' : 'normal',
      continuationLeft: profile.colLeft,
    }
  }

  for (const item of ordered) {
    if (item.tag === 'fixed') {
      flushState()
      out.push(item.block)
      continue
    }
    const profile = profiles.get(item.col)!
    if (!state || stateCol !== item.col) {
      flushState()
      state = createState(item.line, profile)
      stateCol = item.col
      stateProfile = profile
      continue
    }

    const decision = decideParagraphBoundary(state, item.line, profile)
    if (decision.action === 'break') {
      flushState()
      state = createState(item.line, profile)
      stateCol = item.col
      stateProfile = profile
    } else {
      if (decision.reasons.includes('hanging-indent-body-start')) {
        state.mode = 'hanging-indent'
        state.continuationLeft = item.line.coreBox.x
      }
      state.lines.push(item.line)
      state.previousLine = item.line
    }
  }
  flushState()

  return [...headers, ...out, ...footers]
}

const FLOATING_OR_MARGIN = new Set<PdfContentBlock['kind']>(['figure', 'table', 'caption', 'header', 'footer'])

/**
 * Assign logical `paragraphId` values (`P1`, `P2`, ...) across all paragraph blocks,
 * linking physical blocks that belong to the same natural paragraph split across
 * a two-column break or a page boundary (skipping intervening floating figures/tables),
 * combining syntactic continuity (EN + CJK + proper nouns/math) with column geometry.
 */
export function assignLogicalParagraphIds(
  blocks: PdfContentBlock[],
  layouts: readonly PageLayoutModel[],
  docStats?: DocumentParagraphStats,
  blockMeta?: WeakMap<PdfContentBlock, ParagraphBlockLayoutMeta>,
): void {
  const layoutByPage = new Map(layouts.map(l => [l.page, l]))
  // Estimate column left margins per (page, col) so clearly indented starts are never falsely linked.
  const colLeftByKey = new Map<string, number>()
  const colXs = new Map<string, number[]>()
  for (const b of blocks) {
    if (b.kind !== 'paragraph') continue
    const col = classifyBoxColumn(b.box, layoutByPage.get(b.page)?.gutter ?? null)
    const key = `${b.page}:${col}`
    const list = colXs.get(key) ?? []
    list.push(b.box.x)
    colXs.set(key, list)
  }
  for (const [key, xs] of colXs) {
    const clusters = clusterValues(xs, 0.005)
    const main = clusters.sort((a, b) => a.median - b.median)[0]
    if (main) colLeftByKey.set(key, main.median)
  }

  let nextParaNum = 0
  let lastPara: PdfContentBlock | null = null
  let lastParaCol: ColumnId | null = null
  let sawHardBarrier = false

  for (const block of blocks) {
    if (block.kind !== 'paragraph') {
      if (!FLOATING_OR_MARGIN.has(block.kind)) {
        sawHardBarrier = true
      }
      continue
    }

    const layout = layoutByPage.get(block.page)
    const col = classifyBoxColumn(block.box, layout?.gutter ?? null)
    const trimmedStart = block.text.trimStart()
    const isBottomFootnote = block.box.y >= 0.80
      && block.box.height < 0.06
      && BOTTOM_FOOTNOTE_BLOCK.test(trimmedStart)
    if (isBottomFootnote) {
      // Footnotes float at the bottom of a column/page and must neither continue the preceding
      // prose paragraph nor break cross-column continuity between body prose blocks.
      block.paragraphId = `P${++nextParaNum}`
      continue
    }
    let continued = false

    if (lastPara && !sawHardBarrier) {
      const samePageColBreak = block.page === lastPara.page && lastParaCol === 'left' && col === 'right'
      const nextPageBreak = block.page === lastPara.page + 1
      if (samePageColBreak || nextPageBreak) {
        const prevText = lastPara.text.trimEnd()
        const currText = block.text.trimStart()
        const prevIncomplete = !isSentenceTerminal(prevText)
        const refH = layout?.refHeight ?? 0.012
        const emW = refH * (layout?.aspectRatio ?? 1.294)
        const marginTol = Math.max(0.005, 0.35 * emW)
        const meta = blockMeta?.get(block)
        const expectedColLeft = meta?.colLeft ?? colLeftByKey.get(`${block.page}:${col}`) ?? block.box.x
        const firstLineX = meta?.firstLineX ?? block.box.x
        const indentMin = docStats?.firstLineIndent !== undefined
          ? Math.max(0.006, docStats.firstLineIndent - 0.004)
          : Math.max(0.010, 0.75 * emW)
        // Detect visible first-line indentation on BOTH single-line and multiline paragraphs
        // using true first/second visual line geometry (without breaking hanging-indent continuations).
        const firstLineIndented = firstLineX - expectedColLeft >= indentMin
        const currIsIndentedStart = firstLineIndented && (
          meta?.secondLineX === undefined
            ? !block.text.includes('\n')
            : meta.secondLineX <= expectedColLeft + marginTol && firstLineX - meta.secondLineX >= Math.max(0.005, indentMin * 0.6)
        )
        const currLooksContinuation = !currIsIndentedStart
          && !LIST_OR_THEOREM_START.test(currText)
          && !REFERENCE_ITEM_START.test(currText)
          && (
            HYPHEN_END.test(prevText)
            || CJK_OR_CONT_START.test(currText)
            || (INCOMPLETE_END.test(prevText) && /^[A-Z]/.test(currText))
          )
        if (prevIncomplete && currLooksContinuation) {
          continued = true
        }
      }
    }

    if (continued && lastPara?.paragraphId) {
      block.paragraphId = lastPara.paragraphId
    } else {
      block.paragraphId = `P${++nextParaNum}`
    }

    lastPara = block
    lastParaCol = col
    sawHardBarrier = false
  }
}
