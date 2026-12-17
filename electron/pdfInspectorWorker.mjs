import { parentPort, workerData } from 'node:worker_threads'

// PDF.js initializes a matrix for canvas rendering even for text-only callers.
// This worker never creates a canvas or renders untrusted pages.
globalThis.DOMMatrix ??= class {}
const { getDocument, GlobalWorkerOptions } = await import(workerData.library ?? './pdf.min.mjs')
GlobalWorkerOptions.workerSrc = workerData.worker ?? new URL('./pdf.worker.min.mjs', import.meta.url).href
const task = getDocument({ data: workerData.copy, stopAtErrors: true, verbosity: 0,
  useSystemFonts: false, disableFontFace: true, useWasm: false })
try {
  const pdf = await task.promise
  if (!pdf.numPages) parentPort.postMessage({ error: 'PDF_EMPTY' })
  else {
    const first = await pdf.getPage(1)
    if (pdf.numPages > 1) await pdf.getPage(pdf.numPages)
    parentPort.postMessage({ pageCount: pdf.numPages, ...await bibliography(pdf, first).catch(() => ({})) })
  }
} catch (error) {
  parentPort.postMessage({ error: error.name === 'PasswordException' ? 'PDF_PASSWORD_PROTECTED' : 'CORRUPT_DOCUMENT' })
}

async function bibliography(pdf, first) {
  const { info, metadata } = await pdf.getMetadata().catch(() => ({ info: {} }))
  const clean = value => typeof value === 'string'
    ? value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 512) : ''
  const field = key => metadata?.get(key)
  let title = [field('dc:title'), info.Title].map(clean)
    .find(text => text && !/^(untitled|无标题|microsoft word\b.*|.*\.(docx?|pdf))$/i.test(text))
  const content = await first.getTextContent().catch(() => ({ items: [] }))
  const lines = []
  for (const item of content.items.slice(0, 180)) {
    const text = clean(item.str)
    if (!text || !item.transform || item.transform[0] <= 0) continue
    const y = item.transform[5]
    if (y < first.view[1] + (first.view[3] - first.view[1]) * 0.5) continue
    const line = lines.at(-1)
    if (line && Math.abs(line.y - y) <= 2 && item.transform[4] >= line.end - 2
      && item.transform[4] - line.end < 36) {
      line.text += (item.transform[4] - line.end > 1 ? ' ' : '') + text
      line.end = item.transform[4] + item.width
    } else lines.push({ text, y, height: item.height, end: item.transform[4] + item.width })
  }
  const name = /^(?:\p{Lu}[\p{L}.'’-]*\s+){1,4}\p{Lu}[\p{L}.'’-]+$/u
  const parseNames = text => text.split(/[,;，、]|\s+and\s+|[\d¹²³⁴⁵⁶⁷⁸⁹*∗†‡♢♡♦♥◆◇✉✦★]+/u)
    .map(clean).filter(Boolean)
  const heading = lines.filter(line => line.height >= 14 && line.text.length >= 5
    && !/^(abstract|introduction|摘要|https?:|doi:|arxiv:)/i.test(line.text))
    .sort((a, b) => b.height - a.height)[0]
  let last = lines.indexOf(heading)
  if (heading) {
    let candidate = heading.text
    while (last < lines.indexOf(heading) + 3 && lines[last + 1]) {
      const next = lines[last + 1]
      const names = parseNames(next.text)
      if (names.length >= 2 && names.every(value => name.test(value))) break
      const gap = lines[last].y - next.y
      if (gap <= 0 || gap > heading.height * 1.8 || /^(abstract|摘要|introduction)\b/i.test(next.text)
        || (Math.abs(next.height - heading.height) > 1 && !/^[:：]/.test(next.text))) break
      candidate += (/^[:：]/.test(next.text) ? '' : ' ') + next.text
      last++
    }
    candidate = clean(candidate.replace(/\s+([:：])/g, '$1'))
    if (!title || candidate.startsWith(title + ':') || candidate.startsWith(title + '：')) title = candidate
  }
  const authors = field('dc:creator') ?? info.Author
  const creators = (Array.isArray(authors) ? authors : clean(authors).split(/;|；|\s+and\s+/i))
    .slice(0, 100).map(clean).filter(Boolean)
  if (!creators.length && last >= 0) {
    for (const line of lines.slice(last + 1, last + 9)) {
      if (heading.y - line.y > 180 || /@|university|institute|laboratory|school|department|abstract|research|college|arxiv|https?:/i.test(line.text)) break
      const names = parseNames(line.text)
      if (!names.length) continue
      if (!names.every(value => name.test(value))) break
      creators.push(...names)
    }
    creators.splice(100)
  }
  const date = [field('prism:publicationdate'), field('dc:date'), field('xmp:createdate'), info.CreationDate]
    .flat().map(value => clean(value).match(/^(?:D:)?((?:18|19|20)\d\d)/)?.[1]).find(Boolean)
  return { title, creators, year: Number(date) || 0 }
}
