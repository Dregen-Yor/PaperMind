import type { PdfBox, PdfObject } from '../../src/types/pdfAnalysis'

interface Target {
  kind: PdfObject['kind']
  box: PdfBox
  keep?: PdfBox[]
  avoid?: PdfBox[]
  /** Original model coordinates (0..1000), or a direct page reference. */
  crop?: number[] | 'page'
}
export interface PdfLabels {
  sourceSha256: string
  pages: Array<{ page: number, targets: Target[] }>
}

function validBox(box: PdfBox) {
  return box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
    && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0
    && box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001
}

export function validateLabels(labels: PdfLabels, hash: string, pageCount: number) {
  if (labels?.sourceSha256 !== hash) throw new Error('标注 sourceSha256 与 PDF 不匹配')
  if (!Array.isArray(labels.pages) || !labels.pages.length) throw new Error('标注缺少 pages')
  const seen = new Set<number>()
  for (const entry of labels.pages) {
    if (!Number.isInteger(entry?.page) || entry.page < 0 || entry.page >= pageCount || seen.has(entry.page)
      || !Array.isArray(entry.targets)) throw new Error('标注页码无效或重复')
    seen.add(entry.page)
    for (const target of entry.targets) {
      if (!['figure', 'table', 'formula'].includes(target?.kind) || !validBox(target.box)
        || [target.keep, target.avoid].some(list => list !== undefined && (!Array.isArray(list) || !list.every(validBox)))
        || (target.crop !== undefined && target.crop !== 'page'
          && (!Array.isArray(target.crop) || target.crop.length !== 4 || !target.crop.every(Number.isSafeInteger)))) {
        throw new Error('标注目标或原始框无效')
      }
    }
  }
}

const area = (box: PdfBox) => box.width * box.height
function intersection(a: PdfBox, b: PdfBox) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
}
function iou(a: PdfBox, b: PdfBox) {
  const common = intersection(a, b)
  return common / (area(a) + area(b) - common)
}
function quality(target: Target, box: PdfBox) {
  const complete = (target.keep?.length ? target.keep : [target.box])
    .every(part => intersection(part, box) >= area(part) * (1 - 1e-6))
  const polluted = target.avoid?.some(part => intersection(part, box) > 1e-10) ?? false
  return { complete, polluted, passed: complete && !polluted && iou(target.box, box) >= 0.5 }
}

const pageBox = { x: 0, y: 0, width: 1, height: 1 }
export function replayBox(crop: Target['crop'], pad: boolean, fallback: boolean) {
  if (crop === undefined) return
  if (crop === 'page') return pageBox
  const [left, top, right, bottom] = crop
  if (left < 0 || top < 0 || right > 1000 || bottom > 1000 || right - left < 30 || bottom - top < 30) {
    return fallback ? pageBox : undefined
  }
  const extra = pad ? 20 : 0
  const x = Math.max(0, left - extra), y = Math.max(0, top - extra)
  return { x: x / 1000, y: y / 1000, width: (Math.min(1000, right + extra) - x) / 1000,
    height: (Math.min(1000, bottom + extra) - y) / 1000 }
}

const rate = (hits: number, total: number) => total ? hits / total : null
export function evaluatePdf(labels: PdfLabels, objects: PdfObject[]) {
  const replay = labels.pages.flatMap(p => p.targets).filter(target => target.crop !== undefined)
  const compare = (pad: boolean, fallback: boolean) => {
    let passed = 0, polluted = 0, displayed = 0, wholePages = 0
    for (const target of replay) {
      const box = replayBox(target.crop, pad, fallback)
      if (!box) continue
      displayed++
      const result = quality(target, box)
      if (box === pageBox) wholePages++
      else if (result.passed) passed++
      if (result.polluted) polluted++
    }
    return { displayed, wholePages, polluted, passed, success: rate(passed, replay.length) }
  }

  let expected = 0, detected = 0, matched = 0, passed = 0, polluted = 0, incomplete = 0
  let negatives = 0, falsePages = 0
  for (const { page, targets } of labels.pages) {
    const predictions = objects.filter(o => o.page === page && o.availability === 'inline')
    expected += targets.length
    detected += predictions.length
    if (!targets.length) {
      negatives++
      if (predictions.length) falsePages++
      continue
    }
    // One-to-one descending IoU. A duplicate prediction still counts against precision.
    const pairs = targets.flatMap(target => predictions.filter(o => o.kind === target.kind)
      .map(object => ({ target, object, score: iou(target.box, object.box) })).filter(pair => pair.score >= 0.5))
    const usedTargets = new Set<Target>(), usedObjects = new Set<PdfObject>()
    for (const { target, object } of pairs.sort((a, b) => b.score - a.score)) {
      if (usedTargets.has(target) || usedObjects.has(object)) continue
      usedTargets.add(target)
      usedObjects.add(object)
      matched++
      const result = quality(target, object.box)
      if (result.polluted) polluted++
      if (!result.complete) incomplete++
      if (result.passed) passed++
    }
  }
  return {
    e0: { replayed: replay.length, original: compare(true, true), noPadding: compare(false, true),
      noFallback: compare(true, false), neither: compare(false, false) },
    e1: { expected, detected, matched, passed, polluted, incomplete, precision: rate(matched, detected),
      recall: rate(matched, expected), cleanRecall: rate(passed, expected), negatives, falsePages,
      negativePageError: rate(falsePages, negatives) },
  }
}
