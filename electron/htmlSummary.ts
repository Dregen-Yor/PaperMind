import { createHash } from 'node:crypto'
import { parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5'
import type { DocumentItem, ParsedDocument } from '../src/utils/doclingDocument'
import type { LiveWebSnapshot } from './liveWebSource'
import { organizeWebDocument } from './webStructure'

type HtmlNode = {
  nodeName: string
  value?: string
  attrs?: { name: string; value: string }[]
  childNodes?: HtmlNode[]
  parentNode?: HtmlNode
}
const ignored = new Set(['script', 'style', 'nav', 'footer', 'aside', 'form', 'iframe', 'object', 'embed', 'template', 'noscript', 'head', 'button', 'input', 'select', 'textarea'])
const blocks = new Set(['address', 'article', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure', 'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const pictureTags = new Set(['img', 'svg', 'canvas'])
const attr = (node: HtmlNode, name: string) => node.attrs?.find(value => value.name === name)?.value
const clean = (text: string) => text.replace(/\s+/g, ' ').trim()
const children = (node: HtmlNode) => node.childNodes ?? []
const texScript = (node: HtmlNode) => node.nodeName === 'script' && /^math\/tex(?:\s*;|$)/i.test(attr(node, 'type') ?? '')
const hidden = (node: HtmlNode) => attr(node, 'hidden') !== undefined || attr(node, 'aria-hidden') === 'true'
  || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(attr(node, 'style') ?? '')
const excluded = (node: HtmlNode) => ignored.has(node.nodeName) && !texScript(node) || hidden(node)
  || ['navigation', 'banner', 'contentinfo'].includes(attr(node, 'role') ?? '')

function descendants(node: HtmlNode, predicate: (child: HtmlNode) => boolean, stop?: (child: HtmlNode) => boolean): HtmlNode[] {
  const found: HtmlNode[] = []
  const stack = [...children(node)].reverse()
  while (stack.length) {
    const current = stack.pop()!
    if (predicate(current)) found.push(current)
    if (!stop?.(current)) for (let i = children(current).length - 1; i >= 0; i--) stack.push(children(current)[i])
  }
  return found
}
function textOf(node: HtmlNode, preserveWhitespace = false, inline?: (node: HtmlNode) => string | undefined): string {
  if (excluded(node)) return ''
  const replacement = inline?.(node)
  if (replacement !== undefined) return replacement
  if (node.nodeName === '#text') return node.value ?? ''
  if (node.nodeName === 'br') return '\n'
  if (node.nodeName === 'img') return attr(node, 'alt') ?? ''
  const value = children(node).map(child => textOf(child, preserveWhitespace, inline)).join('')
  return preserveWhitespace ? value : blocks.has(node.nodeName) ? `${value}\n` : value
}

function sourceAnchor(node: HtmlNode): string | undefined {
  for (let current: HtmlNode | undefined = node; current; current = current.parentNode) {
    const id = attr(current, 'id')
    if (id) return id
  }
}

function srcsetSources(value: string): string[] {
  const sources: string[] = []
  let remaining = value
  while (remaining) {
    remaining = remaining.replace(/^[\s,]+/, '')
    const url = /^\S+/.exec(remaining)?.[0]
    if (!url) break
    sources.push(url.replace(/,+$/, ''))
    remaining = remaining.slice(url.length)
    if (!url.endsWith(',')) remaining = remaining.replace(/^[^,]*(?:,|$)/, '')
  }
  return sources
}

export interface RenderedWebResource {
  materialId: string
  kind: 'url' | 'blob' | 'canvas' | 'capture'
  url?: string
  path: number[]
  tag: string
  rect?: { x: number; y: number; width: number; height: number }
}

export interface RenderedWebParse {
  document: ParsedDocument
  resources: RenderedWebResource[]
  limitations: string[]
  locations: Array<{ path: number[], tag: string }>
}

function elementPath(node: HtmlNode): number[] {
  const path: number[] = []
  for (let current = node; current.parentNode && current.nodeName !== 'html'; current = current.parentNode) {
    path.unshift(children(current.parentNode).filter(child => !child.nodeName.startsWith('#')).indexOf(current))
  }
  return path
}

/** Parse only the already-rendered top document. Resource bytes remain a main-process concern. */
function extractWebElements(source: Pick<LiveWebSnapshot, 'html' | 'finalUrl'>): RenderedWebParse {
  if (!source || typeof source.html !== 'string'
    || Buffer.byteLength(source.html, 'utf8') > 8 * 1024 * 1024) {
    throw new Error('实时网页 HTML 大小超出 8 MiB 安全上限')
  }
  const tree = parse(source.html) as unknown as HtmlNode
  const stack = [{ node: tree, depth: 0 }]
  let nodeCount = 0
  while (stack.length) {
    const { node, depth } = stack.pop()!
    if (++nodeCount > 200000 || depth > 512) throw new Error('网页结构复杂度超出安全上限')
    for (const child of children(node)) stack.push({ node: child, depth: depth + 1 })
  }

  const base = descendants(tree, node => node.nodeName === 'base' && !!attr(node, 'href'))[0]
  let baseUrl = source.finalUrl
  if (base) {
    try { baseUrl = new URL(attr(base, 'href')!, source.finalUrl).href } catch {}
  }
  const items: DocumentItem[] = []
  const locations: RenderedWebParse['locations'] = []
  const paths = new WeakMap<HtmlNode, number[]>()
  function pathFor(node: HtmlNode): number[] {
    if (!node.parentNode || node.nodeName === 'html') return []
    if (!paths.has(node)) {
      const prefix = pathFor(node.parentNode)
      let index = 0
      for (const child of children(node.parentNode)) {
        if (!child.nodeName.startsWith('#')) paths.set(child, [...prefix, index++])
      }
    }
    return paths.get(node) ?? []
  }
  const figureOwners = new WeakMap<DocumentItem, HtmlNode>()
  const resources: RenderedWebResource[] = []
  const limitations: string[] = []
  const warnings: string[] = []
  const counts = { text: 0, heading: 0, picture: 0, table: 0, formula: 0 }
  const add = (kind: DocumentItem['kind'], node: HtmlNode, text: string,
    extra: Partial<DocumentItem> = {}) => {
    const anchor = sourceAnchor(node)
    const item: DocumentItem = {
      id: `${kind}-${++counts[kind]}`,
      kind,
      text,
      caption: '',
      pages: [],
      regions: [],
      images: [],
      ...(anchor ? { anchor } : {}),
      ...extra,
    }
    if (kind === 'picture' || kind === 'table' || kind === 'formula') {
      for (let parent = node.parentNode; parent; parent = parent.parentNode) {
        if (parent.nodeName === 'figure') {
          figureOwners.set(item, parent)
          break
        }
      }
    }
    const target = node.nodeName === '#text' ? node.parentNode! : node
    locations.push({ path: pathFor(target), tag: target.nodeName })
    items.push(item)
    return item
  }
  const formulaNode = (node: HtmlNode) => node.nodeName === 'math'
    || /(?:^|\s)(?:katex|mathjax|MathJax|mjx-container)(?:\s|$)/.test(attr(node, 'class') ?? '')
    || node.nodeName === 'mjx-container' || attr(node, 'data-latex') !== undefined || texScript(node)
  const formula = (node: HtmlNode) => {
    if (node.nodeName === 'math') {
      add('formula', node, serializeOuter(node as DefaultTreeAdapterTypes.Element), { formulaFormat: 'mathml' })
      return
    }
    const annotation = descendants(node, child => child.nodeName === 'annotation'
      && /^(?:application|text)\/(?:x-)?(?:la)?tex$/i.test((attr(child, 'encoding') ?? '').trim()))[0]
    const semantic = annotation && textOf(annotation, true).trim()
    const latex = [attr(node, 'data-latex'), semantic, attr(node, 'alttext'),
      texScript(node) ? textOf(node, true) : undefined].find(value => value?.trim())?.trim()
    if (latex) {
      add('formula', node, latex, { formulaFormat: 'latex' })
      return
    }
    // MathJax CHTML keeps the semantic tree in mjx-assistive-mml.
    const math = descendants(node, child => child.nodeName === 'math')[0]
    if (math) {
      add('formula', node, serializeOuter(math as DefaultTreeAdapterTypes.Element), { formulaFormat: 'mathml' })
      return
    }
    const label = attr(node, 'aria-label') || descendants(node, child =>
      attr(child, 'aria-label') !== undefined)[0] && attr(descendants(node, child =>
      attr(child, 'aria-label') !== undefined)[0], 'aria-label')
    if (label?.trim()) {
      const item = add('formula', node, label.trim(), { formulaFormat: 'latex' })
      warnings.push(`${item.id} 仅找到 MathJax 可访问标签，公式转写可能受限`)
      return
    }
    const item = add('picture', node, clean(textOf(node)) || '无法可靠转写的可见公式', { inBody: true })
    resources.push({ materialId: item.id, kind: 'capture', path: elementPath(node), tag: node.nodeName })
    warnings.push(`${item.id} 公式缺少 MathML、TeX 或可访问标签，附带可见区域图像供核对`)
  }
  // Keep the formula's position in prose without flattening fractions or repeating visual glyphs.
  const inlineFormula = (node: HtmlNode) => {
    if (!formulaNode(node)) return
    formula(node)
    return '[' + items.at(-1)!.id + ']'
  }
  const table = (node: HtmlNode) => {
    const start = items.length
    const rows = descendants(node, child => child.nodeName === 'tr', child => child !== node && child.nodeName === 'table')
    const cells: NonNullable<DocumentItem['table']>['cells'] = []
    const occupied = new Map<number, { until: number; next: number }>()
    let numCols = 0
    for (const [row, tr] of rows.entries()) {
      let column = 0
      for (const cell of children(tr).filter(child => ['td', 'th'].includes(child.nodeName))) {
        // Skip a merged cell as one interval, without allocating one entry per column.
        let span = occupied.get(column)
        while (span && span.until > row) {
          column = span.next
          span = occupied.get(column)
        }
        const rowSpan = Math.max(1, Math.min(rows.length - row, Math.trunc(Number(attr(cell, 'rowspan'))) || 1))
        const colSpan = Math.max(1, Math.min(1000, Math.trunc(Number(attr(cell, 'colspan'))) || 1))
        if (rowSpan > 1) occupied.set(column, { until: row + rowSpan, next: column + colSpan })
        const scope = attr(cell, 'scope')
        const rowHeader = cell.nodeName === 'th' && ['row', 'rowgroup'].includes(scope ?? '')
        cells.push({
          text: clean(textOf(cell, false, inlineFormula)), row, column, rowSpan, colSpan,
          columnHeader: cell.nodeName === 'th' && !rowHeader, rowHeader,
        })
        column += colSpan
      }
      numCols = Math.max(numCols, column)
    }
    const captionNode = children(node).find(child => child.nodeName === 'caption')
    add('table', node, cells.map(cell => `[row ${cell.row + 1}, col ${cell.column + 1}] ${cell.text}`).join('\n'), {
      caption: captionNode ? clean(textOf(captionNode, false, inlineFormula)) : '',
      ...(items.length > start ? { relatedIds: items.slice(start).map(item => item.id) } : {}),
      table: { numRows: rows.length, numCols, cells },
    })
  }
  const picture = (node: HtmlNode) => {
    const label = attr(node, 'alt') || attr(node, 'aria-label') || attr(node, 'title') || ''
    const item = add('picture', node, clean(label), { inBody: true })
    const binding = { path: elementPath(node), tag: node.nodeName }
    if (node.nodeName === 'canvas') {
      resources.push({ materialId: item.id, kind: 'canvas', ...binding })
      limitations.push(`${item.id} 来自实时 canvas 像素，仅能使用当时可见区域`)
      return
    }
    if (node.nodeName === 'svg') {
      resources.push({ materialId: item.id, kind: 'capture', ...binding })
      return
    }
    const raw = attr(node, 'src') || attr(node, 'data-src') || srcsetSources(attr(node, 'srcset') ?? '')[0]
    if (!raw) {
      resources.push({ materialId: item.id, kind: 'capture', ...binding })
      return
    }
    let url: URL
    try { url = new URL(raw, baseUrl) } catch {
      warnings.push(`${item.id} 图片地址无效`)
      return
    }
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      resources.push({ materialId: item.id, kind: 'url', url: url.href, ...binding })
    } else if (url.protocol === 'blob:' || url.protocol === 'data:') {
      resources.push({ materialId: item.id, kind: 'blob', url: url.href, ...binding })
    } else warnings.push(`${item.id} 图片协议不受支持`)
  }
  const visit = (node: HtmlNode): void => {
    if (excluded(node)) return
    if (node.nodeName === '#text') {
      const value = clean(node.value ?? '')
      if (value) add('text', node, value)
      return
    }
    if (node.nodeName === 'figure') {
      const caption = children(node).find(child => child.nodeName === 'figcaption' && !excluded(child))
      const start = items.length
      for (const child of children(node)) if (child !== caption) visit(child)
      if (caption) {
        const group = items.slice(start).filter(item => figureOwners.get(item) === node)
        const targets = group.filter(item => item.kind === 'picture' || item.kind === 'table')
        if (!targets.length) targets.push(...group.filter(item => item.kind === 'formula'))
        if (!targets.length) visit(caption)
        else {
          const beforeCaption = items.length
          const label = clean(textOf(caption, false, inlineFormula))
          const ids = items.slice(beforeCaption).map(item => item.id)
          if (targets.length === 1 && !targets[0].caption) {
            targets[0].caption = label
            if (ids.length) targets[0].relatedIds = [...(targets[0].relatedIds ?? []), ...ids]
          } else if (label) {
            // A common caption belongs to the group, not to an arbitrary individual image.
            add('text', caption, label, { relatedIds: [...targets.map(item => item.id), ...ids] })
          }
        }
      }
      return
    }
    if (formulaNode(node)) { formula(node); return }
    if (node.nodeName === 'table') { table(node); return }
    if (pictureTags.has(node.nodeName)) { picture(node); return }
    const embedded = (child: HtmlNode) => pictureTags.has(child.nodeName) || formulaNode(child) || child.nodeName === 'table'
    const visitEmbedded = () => {
      for (const child of descendants(node, child => !excluded(child) && embedded(child), child => excluded(child) || embedded(child))) visit(child)
    }
    if (/^h[1-6]$/.test(node.nodeName)) {
      const value = clean(textOf(node))
      if (value) add('heading', node, value, { level: Number(node.nodeName[1]) })
      visitEmbedded()
      return
    }
    if (['p', 'blockquote', 'pre', 'li'].includes(node.nodeName)) {
      const code = node.nodeName === 'pre'
      const start = items.length
      const value = code ? textOf(node, true).trimEnd() : clean(textOf(node, false, child =>
        child.nodeName === 'table' ? '' : inlineFormula(child)))
      const paragraph = value ? add('text', node, node.nodeName === 'li' ? `- ${value}` : value,
        code ? { code: true } : {}) : undefined
      for (const child of descendants(node, child => !excluded(child) && !formulaNode(child) && embedded(child),
        child => excluded(child) || embedded(child))) visit(child)
      const refs = items.slice(start).filter(item => item !== paragraph)
      if (paragraph && refs.length) paragraph.relatedIds = refs.map(item => item.id)
      return
    }
    const style = attr(node, 'style') ?? ''
    for (const match of style.matchAll(/background(?:-image)?\s*:[^;]*url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))/gi)) {
      const raw = match[1] || match[2] || match[3]
      try {
        const url = new URL(raw, baseUrl)
        if (['http:', 'https:', 'blob:', 'data:'].includes(url.protocol)) {
          const item = add('picture', node, attr(node, 'aria-label') ?? '', { inBody: true })
          resources.push({ materialId: item.id, kind: url.protocol === 'blob:' || url.protocol === 'data:' ? 'blob' : 'url', url: url.href, path: elementPath(node), tag: node.nodeName })
        }
      } catch {}
    }
    for (const child of children(node)) visit(child)
  }

  const body = descendants(tree, node => node.nodeName === 'body')[0] ?? tree
  const mains = descendants(body, node => !excluded(node) && (node.nodeName === 'main' || attr(node, 'role') === 'main'), excluded)
  visit(mains.length === 1 ? mains[0] : body)
  const iframeCount = descendants(body, node => node.nodeName === 'iframe').length
  const videoCount = descendants(body, node => node.nodeName === 'video').length
  const closedShadowCount = descendants(body, node => attr(node, 'data-papermind-closed-shadow') === 'true').length
  if (iframeCount) limitations.push(`顶层 DOM 不包含 ${iframeCount} 个嵌入 frame 的内部内容`)
  if (videoCount) limitations.push(`未读取 ${videoCount} 个视频的帧或音轨内容`)
  if (closedShadowCount) limitations.push(`未读取 ${closedShadowCount} 个 closed shadow root 的内部内容`)
  warnings.push(...limitations)
  if (!items.length) throw new Error('实时网页没有可供读取的正文、公式、表格或图片')
  return { document: { version: 1, items, warnings }, resources, limitations, locations }
}

export function parseRenderedHtml(source: Pick<LiveWebSnapshot, 'html' | 'finalUrl'>): RenderedWebParse {
  const extracted = extractWebElements(source)
  const document = organizeWebDocument(extracted.document)
  const headings = new Map(document.items.filter(item => item.kind === 'heading').map(item => [item.id, item.text]))
  for (const item of document.items) {
    const data = [item.kind, headings.get(item.sectionId ?? ''), item.text, item.caption]
    item.webKey = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24)
  }
  return { ...extracted, document }
}

/** One transient analysis per preview. Always check a newly read DOM before reuse. */
export function createWebAnalysis() {
  let cached: { hash: string; url: string; generation: number; parsed: RenderedWebParse } | undefined
  return (source: LiveWebSnapshot) => {
    const { contentHash: hash, finalUrl: url, navigationGeneration: generation } = source
    if (!cached || cached.hash !== hash || cached.url !== url || cached.generation !== generation) {
      cached = { hash, url, generation, parsed: parseRenderedHtml(source) }
    }
    return cached.parsed
  }
}
