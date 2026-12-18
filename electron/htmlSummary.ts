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
const excludedRoles = new Set(['navigation', 'banner', 'contentinfo', 'menu', 'menubar', 'toolbar', 'search', 'dialog', 'alertdialog'])
const excludedChromeClasses = new Set(['mw-portlet-lang', 'mw-editsection', 'vector-page-toolbar', 'mw-jump-link', 'vector-column-start', 'vector-column-end'])
const structuralChildren = new Set(['address', 'article', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul'])
const eqnoPattern = /^(?:\(\s*(\d+(?:\.\d+)*[a-z]?)\s*\)|\[\s*(\d+(?:\.\d+)*[a-z]?)\s*\])$/
const attr = (node: HtmlNode, name: string) => node.attrs?.find(value => value.name === name)?.value
const clean = (text: string) => text.replace(/\s+/g, ' ').trim()
const children = (node: HtmlNode) => node.childNodes ?? []
const classList = (node: HtmlNode) => (attr(node, 'class') ?? '').trim().split(/\s+/).filter(Boolean)
const hasClass = (node: HtmlNode, ...names: string[]) => {
  const tokens = classList(node)
  return tokens.length > 0 && names.some(name => tokens.includes(name))
}
const texScript = (node: HtmlNode) => node.nodeName === 'script' && /^math\/tex(?:\s*;|$)/i.test(attr(node, 'type') ?? '')
const svgImageObject = (node: HtmlNode) => node.nodeName === 'object'
  && /^image\/svg\+xml(?:\s*;|$)/i.test((attr(node, 'type') ?? '').trim())
  && Boolean((attr(node, 'data') ?? '').trim())
const isPictureNode = (node: HtmlNode) => pictureTags.has(node.nodeName) || svgImageObject(node)
const hiddenStyle = (node: HtmlNode) =>
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(attr(node, 'style') ?? '')
const hardHidden = (node: HtmlNode) => attr(node, 'hidden') !== undefined
  || (node.nodeName === 'dialog' && attr(node, 'open') === undefined)
  || hiddenStyle(node)
const hidden = (node: HtmlNode) => hardHidden(node) || attr(node, 'aria-hidden') === 'true'
const isAssistiveMathWrapper = (node: HtmlNode) => node.nodeName === 'mjx-assistive-mml'
  || hasClass(node, 'katex-mathml', 'MathJax_MathML', 'mjx-assistive-mml', 'mwe-math-mathml-inline', 'mwe-math-mathml-display', 'mwe-math-mathml-a11y')
const excluded = (node: HtmlNode) => {
  if (ignored.has(node.nodeName) && !texScript(node) && !svgImageObject(node)) return true
  if (hidden(node)) return true
  if (attr(node, 'aria-modal') === 'true') return true
  const role = (attr(node, 'role') ?? '').trim().toLowerCase()
  if (role && excludedRoles.has(role)) return true
  if (classList(node).some(token => excludedChromeClasses.has(token))) return true
  return false
}
/**
 * Strict formula-subtree exclusion: blocks iframe/object/template/hidden fallbacks and explicitly
 * hidden <math>/<mtext> elements while narrowly permitting recognized assistive MathML wrappers
 * (and aria-hidden="true" on <math>/<semantics>/<annotation> inside a visible wrapper).
 */
const formulaExcluded = (node: HtmlNode) => {
  if (svgImageObject(node)) return true
  if (ignored.has(node.nodeName) && !texScript(node)) return true
  if (attr(node, 'aria-modal') === 'true') return true
  const role = (attr(node, 'role') ?? '').trim().toLowerCase()
  if (role && excludedRoles.has(role)) return true
  if (classList(node).some(token => excludedChromeClasses.has(token))) return true
  if (hardHidden(node)) return !isAssistiveMathWrapper(node)
  if (attr(node, 'aria-hidden') === 'true') {
    return !(isAssistiveMathWrapper(node) || node.nodeName === 'math' || node.nodeName === 'semantics' || node.nodeName === 'annotation')
  }
  return false
}

function pruneHiddenMathSubtree(node: HtmlNode): HtmlNode | null {
  if (formulaExcluded(node)) return null
  if (!node.childNodes?.length) return node
  const kept: HtmlNode[] = []
  let changed = false
  for (const child of node.childNodes) {
    const cleanChild = pruneHiddenMathSubtree(child)
    if (cleanChild !== child) changed = true
    if (cleanChild) kept.push(cleanChild)
  }
  if (!changed) return node
  return { ...node, childNodes: kept }
}

function splitCssDeclarations(style: string): string[] {
  const cleaned = style.replace(/\/\*[\s\S]*?\*\//g, '')
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let parenDepth = 0
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (quote) {
      current += ch
      if (ch === '\\' && i + 1 < cleaned.length) {
        current += cleaned[++i]
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === '(') {
      parenDepth++
      current += ch
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--
      current += ch
    } else if (ch === ';' && parenDepth === 0) {
      if (current.trim()) out.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function stripCssVarCalls(value: string): string {
  // Remove unresolved CSS var(...) expressions so inactive fallbacks like var(--img, url(/unused.png))
  // are never treated as active static background URLs.
  let out = ''
  let i = 0
  while (i < value.length) {
    if (value.slice(i, i + 4).toLowerCase() === 'var(' && (i === 0 || !/[\w-]/.test(value[i - 1]))) {
      let depth = 1
      let j = i + 4
      let quote: '"' | "'" | null = null
      while (j < value.length && depth > 0) {
        const ch = value[j]
        if (quote) {
          if (ch === '\\' && j + 1 < value.length) j++
          else if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '(') {
          depth++
        } else if (ch === ')') {
          depth--
        }
        j++
      }
      i = j
      continue
    }
    out += value[i++]
  }
  return out
}

function extractEffectiveBackgroundUrls(style: string): string[] {
  if (!style || !/url\s*\(/i.test(style)) return []
  let effectiveValue: string | null = null
  let effectiveImportant = false
  for (const decl of splitCssDeclarations(style)) {
    const colon = decl.indexOf(':')
    if (colon <= 0) continue
    const prop = decl.slice(0, colon).trim().toLowerCase()
    if (prop !== 'background-image' && prop !== 'background') continue
    const rawVal = decl.slice(colon + 1).trim()
    if (!rawVal) continue
    const important = /!\s*important\s*$/i.test(rawVal)
    const val = rawVal.replace(/!\s*important\s*$/i, '').trim()
    if (!val) continue
    if (effectiveImportant && !important) continue
    effectiveValue = val
    effectiveImportant = important
  }
  if (!effectiveValue || /^none$/i.test(effectiveValue)) return []
  const resolvedValue = stripCssVarCalls(effectiveValue)
  const urls: string[] = []
  for (const match of resolvedValue.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi)) {
    const raw = (match[1] || match[2] || match[3] || '').trim()
    if (raw) urls.push(raw)
  }
  return urls
}

function parsoidMathTex(node: HtmlNode): string | undefined {
  const raw = attr(node, 'data-mw')
  if (!raw || raw.length > 65536 || !raw.includes('extsrc')) return undefined
  try {
    const parsed = JSON.parse(raw) as { name?: unknown; body?: { extsrc?: unknown } }
    if (parsed && typeof parsed === 'object' && parsed.name === 'math' && typeof parsed.body?.extsrc === 'string') {
      const tex = parsed.body.extsrc.trim()
      return tex || undefined
    }
  } catch {}
  return undefined
}

function isTexLikeAlttext(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value || value.length > 4096) return undefined
  const hasTexCommand = /\\[a-zA-Z]+|\\[{}_^%$#&,]/.test(value)
  const hasStrongMathSyntax = /[_^{}=<>+*|±×÷∑∫∏√∞≈≠≤≥∈∉⊂⊃⊆⊇∪∩∀∃∂∇→←↔⇒⇔\u0370-\u03ff]/.test(value)
  if (hasTexCommand || hasStrongMathSyntax) return value
  // Reject multi-word descriptive prose (e.g. "x-axis length", "x squared", "fraction with numerator a").
  if (/\s/.test(value)) return undefined
  // Allow unambiguous arithmetic expressions without hyphenated prose words.
  if (/(?:^|[\s(])(?:[A-Za-z]|\d+(?:\.\d+)?)\s*[-/]\s*(?:[A-Za-z]|\d+(?:\.\d+)?)(?=$|[\s),.;:])/.test(value)
    && !/[A-Za-z]{2,}-[A-Za-z]{2,}/.test(value)) {
    return value
  }
  // Accept concise single-token mathematical identifiers such as x, n, c, x', or 0.
  if (/^[A-Za-z0-9]['′]?$/.test(value)) return value
  return undefined
}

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
  if (svgImageObject(node)) return attr(node, 'aria-label') ?? attr(node, 'title') ?? ''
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
  fromCssBackground?: boolean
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
  const opaqueBoundary = (node: HtmlNode) => excluded(node) || svgImageObject(node)
  const isParsoidMathNode = (node: HtmlNode) => {
    const typeofAttr = (attr(node, 'typeof') ?? '').trim().split(/\s+/)
    const isMathMarker = typeofAttr.includes('mw:Extension/math') || hasClass(node, 'mwe-math-element')
    if (!isMathMarker) return false
    return parsoidMathTex(node) !== undefined
      || node.nodeName === 'math'
      || descendants(node, child => !formulaExcluded(child) && (child.nodeName === 'math' || texScript(child)), formulaExcluded).length > 0
  }
  const formulaNode = (node: HtmlNode) => node.nodeName === 'math'
    || /(?:^|\s)(?:katex|mathjax|MathJax|mjx-container)(?:\s|$)/.test(attr(node, 'class') ?? '')
    || node.nodeName === 'mjx-container'
    || attr(node, 'data-latex') !== undefined
    || texScript(node)
    || isParsoidMathNode(node)
  const rawNodeText = (node: HtmlNode): string => {
    if (node.nodeName === '#text') return node.value ?? ''
    if (formulaExcluded(node)) return ''
    return children(node).map(rawNodeText).join('')
  }
  const extractFormula = (node: HtmlNode, extra: Partial<DocumentItem> = {}) => {
    // Inside a visible recognized formula wrapper, permit recognized assistive MathML / annotations
    // while strictly honoring hidden fallbacks, object, iframe, template, and excluded boundaries.
    const math = node.nodeName === 'math'
      ? node
      : descendants(node, child => !formulaExcluded(child) && child.nodeName === 'math', formulaExcluded)[0]
    const explicitDataLatex = [attr(node, 'data-latex'), math ? attr(math, 'data-latex') : undefined]
      .map(value => value?.trim())
      .find(Boolean)
    const annotation = descendants(
      node,
      child => !formulaExcluded(child)
        && child.nodeName === 'annotation'
        && /^(?:application|text)\/(?:x-)?(?:la)?tex$/i.test((attr(child, 'encoding') ?? '').trim()),
      formulaExcluded,
    ).map(child => rawNodeText(child).trim()).find(Boolean)
    const parsoid = parsoidMathTex(node) ?? (math ? parsoidMathTex(math) : undefined)
    const scriptNode = texScript(node) && !hardHidden(node)
      ? node
      : descendants(node, child => !formulaExcluded(child) && texScript(child), formulaExcluded)[0]
    const scriptTex = scriptNode ? rawNodeText(scriptNode).trim() || undefined : undefined
    const altTex = isTexLikeAlttext(attr(node, 'alttext')) ?? (math ? isTexLikeAlttext(attr(math, 'alttext')) : undefined)

    const latex = [explicitDataLatex, annotation, parsoid, scriptTex, altTex].find(Boolean)
    if (latex) {
      return add('formula', node, latex, { formulaFormat: 'latex', ...extra })
    }
    // Preserve native MathML (including MathJax CHTML mjx-assistive-mml) when no reliable TeX exists,
    // pruning any explicitly hidden/excluded descendants before serialization.
    if (math) {
      const pruned = pruneHiddenMathSubtree(math)
      if (pruned) {
        return add('formula', node, serializeOuter(pruned as DefaultTreeAdapterTypes.Element), { formulaFormat: 'mathml', ...extra })
      }
    }
    const labelNode = attr(node, 'aria-label') !== undefined
      ? node
      : descendants(node, child => !excluded(child) && attr(child, 'aria-label') !== undefined, opaqueBoundary)[0]
    const label = labelNode ? attr(labelNode, 'aria-label')?.trim() : undefined
    if (label) {
      const item = add('formula', node, label, { formulaFormat: 'latex', ...extra })
      warnings.push(`${item.id} 仅找到 MathJax 可访问标签，公式转写可能受限`)
      return item
    }
    const item = add('picture', node, clean(textOf(node)) || '无法可靠转写的可见公式', { inBody: true, ...extra })
    resources.push({ materialId: item.id, kind: 'capture', path: elementPath(node), tag: node.nodeName })
    warnings.push(`${item.id} 公式缺少 MathML、TeX 或可访问标签，附带可见区域图像供核对`)
    return item
  }
  const formula = (node: HtmlNode) => { extractFormula(node) }
  // Keep the formula's position in prose without flattening fractions or repeating visual glyphs.
  const inlineFormula = (node: HtmlNode) => {
    if (!formulaNode(node)) return
    formula(node)
    return '[' + items.at(-1)!.id + ']'
  }

  type EquationRow = { row: HtmlNode; formulas: HtmlNode[]; eqno?: string }
  const inspectTable = (node: HtmlNode): { kind: 'data' } | { kind: 'layout'; rows: HtmlNode[] } | { kind: 'equation'; rows: EquationRow[] } => {
    const captionNode = children(node).find(child => child.nodeName === 'caption' && !excluded(child))
    const rows = descendants(node, child => !excluded(child) && child.nodeName === 'tr', child => opaqueBoundary(child) || (child !== node && child.nodeName === 'table'))
    let hasHeader = false
    let totalFormulas = 0
    let totalEqnos = 0
    let allEquationRows = rows.length > 0
    const eqRows: EquationRow[] = []

    for (const tr of rows) {
      const cells = children(tr).filter(child => !excluded(child) && (child.nodeName === 'td' || child.nodeName === 'th'))
      const rowFormulas: HtmlNode[] = []
      const rowEqnos: string[] = []
      let formulaBearingCells = 0
      let rowValidEquation = true

      for (const cell of cells) {
        if (cell.nodeName === 'th') hasHeader = true
        const cellFormulas = descendants(cell, child => !excluded(child) && formulaNode(child), child => opaqueBoundary(child) || formulaNode(child) || child.nodeName === 'table')
        const hasOtherMedia = descendants(cell, child => !excluded(child) && (isPictureNode(child) || child.nodeName === 'table'), child => opaqueBoundary(child) || formulaNode(child) || isPictureNode(child) || child.nodeName === 'table').length > 0
        const outsideText = clean(textOf(cell, false, child => formulaNode(child) ? '' : undefined))
        if (hasOtherMedia) {
          rowValidEquation = false
        } else if (cellFormulas.length > 0) {
          formulaBearingCells += 1
          rowFormulas.push(...cellFormulas)
          if (outsideText && !/^[,.;:!?()[\]\s]+$/.test(outsideText)) {
            const match = eqnoPattern.exec(outsideText)
            if (match) rowEqnos.push(match[1] ?? match[2])
            else rowValidEquation = false
          }
        } else if (outsideText) {
          const match = eqnoPattern.exec(outsideText)
          if (match) rowEqnos.push(match[1] ?? match[2])
          else rowValidEquation = false
        }
      }
      totalFormulas += rowFormulas.length
      totalEqnos += rowEqnos.length
      // Reject number-only rows and multi-column formula grids so data tables of math stay tables.
      if (!rowValidEquation || rowEqnos.length > 1 || (rowEqnos.length > 0 && rowFormulas.length === 0) || formulaBearingCells > 1) {
        allEquationRows = false
      }
      eqRows.push({ row: tr, formulas: rowFormulas, eqno: rowEqnos[0] })
    }

    const latexmlEquation = hasClass(node, 'ltx_equation', 'ltx_eqn_table', 'ltx_equationgroup')
    const hasEquationSignal = latexmlEquation || totalEqnos > 0
    if ((latexmlEquation || (!captionNode && !hasHeader)) && hasEquationSignal && allEquationRows && totalFormulas > 0) {
      return { kind: 'equation', rows: eqRows }
    }
    const role = (attr(node, 'role') ?? '').trim().toLowerCase()
    if ((role === 'presentation' || role === 'none') && !captionNode && !hasHeader) {
      return { kind: 'layout', rows }
    }
    return { kind: 'data' }
  }

  const table = (node: HtmlNode) => {
    const inspected = inspectTable(node)
    if (inspected.kind === 'equation') {
      const tableAnchor = sourceAnchor(node)
      for (const entry of inspected.rows) {
        if (!entry.formulas.length) continue
        const rowAnchor = sourceAnchor(entry.row) ?? tableAnchor
        if (entry.formulas.length === 1 && entry.eqno) {
          const extra: Partial<DocumentItem> = { caption: `Eq. ${entry.eqno}` }
          if (!sourceAnchor(entry.formulas[0]) && rowAnchor) extra.anchor = rowAnchor
          extractFormula(entry.formulas[0], extra)
        } else {
          for (const f of entry.formulas) extractFormula(f)
          if (entry.eqno) add('text', entry.row, `(${entry.eqno})`)
        }
      }
      return
    }
    if (inspected.kind === 'layout') {
      for (const tr of inspected.rows) {
        for (const cell of children(tr).filter(child => !excluded(child) && (child.nodeName === 'td' || child.nodeName === 'th'))) {
          visitMixedContainer(cell, false)
        }
      }
      return
    }
    const start = items.length
    const rows = descendants(node, child => !excluded(child) && child.nodeName === 'tr', child => excluded(child) || (child !== node && child.nodeName === 'table'))
    const cells: NonNullable<DocumentItem['table']>['cells'] = []
    const occupied = new Map<number, { until: number; next: number }>()
    let numCols = 0
    for (const [row, tr] of rows.entries()) {
      let column = 0
      for (const cell of children(tr).filter(child => !excluded(child) && ['td', 'th'].includes(child.nodeName))) {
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
    const captionNode = children(node).find(child => child.nodeName === 'caption' && !excluded(child))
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
    if (node.nodeName === 'svg' || svgImageObject(node)) {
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

  let backgroundCandidates = 0
  const MAX_BACKGROUND_CANDIDATES = 64
  const extractBackgroundImages = (node: HtmlNode) => {
    if (backgroundCandidates >= MAX_BACKGROUND_CANDIDATES) return
    const style = attr(node, 'style') ?? ''
    const urls = extractEffectiveBackgroundUrls(style)
    for (const raw of urls) {
      if (backgroundCandidates >= MAX_BACKGROUND_CANDIDATES) break
      try {
        const url = new URL(raw, baseUrl)
        if (['http:', 'https:', 'blob:', 'data:'].includes(url.protocol)) {
          backgroundCandidates++
          const item = add('picture', node, attr(node, 'aria-label') ?? '', { inBody: true })
          resources.push({
            materialId: item.id,
            kind: url.protocol === 'blob:' || url.protocol === 'data:' ? 'blob' : 'url',
            url: url.href,
            path: elementPath(node),
            tag: node.nodeName,
            fromCssBackground: true,
          })
        }
      } catch {}
    }
  }

  const structuralCache = new WeakMap<HtmlNode, boolean>()
  const containsStructural = (node: HtmlNode): boolean => {
    const cached = structuralCache.get(node)
    if (cached !== undefined) return cached
    let found = false
    for (const child of children(node)) {
      if (excluded(child) || formulaNode(child) || isPictureNode(child)) continue
      if (structuralChildren.has(child.nodeName) || containsStructural(child)) {
        found = true
        break
      }
    }
    structuralCache.set(node, found)
    return found
  }

  const embedded = (child: HtmlNode) => isPictureNode(child) || formulaNode(child) || child.nodeName === 'table'

  const collectInlineBackgroundImages = (nodes: HtmlNode[]) => {
    for (const child of nodes) {
      if (excluded(child) || formulaNode(child) || isPictureNode(child) || child.nodeName === 'table') continue
      if (!child.nodeName.startsWith('#')) extractBackgroundImages(child)
      for (const inner of descendants(
        child,
        node => !excluded(node) && !node.nodeName.startsWith('#') && !formulaNode(node) && !isPictureNode(node) && node.nodeName !== 'table',
        node => opaqueBoundary(node) || formulaNode(node) || isPictureNode(node) || node.nodeName === 'table',
      )) {
        extractBackgroundImages(inner)
      }
    }
  }

  const representativeInlineTarget = (container: HtmlNode, run: HtmlNode[], wholeContainer: boolean): HtmlNode => {
    if (wholeContainer) return container
    const meaningful = run.filter(child =>
      child.nodeName !== '#text' || Boolean(clean(child.value ?? '')))
    if (meaningful.length === 1 && !meaningful[0].nodeName.startsWith('#')) return meaningful[0]
    const anchored = meaningful.find(child => !child.nodeName.startsWith('#') && Boolean(attr(child, 'id')))
    if (anchored) return anchored
    const firstElement = meaningful.find(child => !child.nodeName.startsWith('#'))
    return firstElement ?? container
  }

  const flushInlineRun = (container: HtmlNode, run: HtmlNode[], listPrefix: boolean, wholeContainer = false): boolean => {
    const visibleRun = run.filter(child => !excluded(child))
    if (!visibleRun.length) return false
    // Check whether the run carries any prose text outside standalone formulas and pictures.
    const proseOutsideMedia = clean(visibleRun.map(child => textOf(child, false, node =>
      formulaNode(node) || isPictureNode(node) || node.nodeName === 'table' ? '' : undefined)).join(''))
    if (!proseOutsideMedia) {
      const before = items.length
      collectInlineBackgroundImages(visibleRun)
      for (const child of visibleRun) {
        if (formulaNode(child)) { formula(child); continue }
        if (isPictureNode(child)) { picture(child); continue }
        if (child.nodeName === 'table') { table(child); continue }
        for (const inner of descendants(child, node => !excluded(node) && embedded(node), node => opaqueBoundary(node) || embedded(node))) {
          visit(inner)
        }
      }
      return items.length > before
    }
    const start = items.length
    const value = clean(visibleRun.map(child => textOf(child, false, node =>
      node.nodeName === 'table' ? '' : inlineFormula(node))).join(''))
    const targetNode = representativeInlineTarget(container, visibleRun, wholeContainer)
    const paragraph = value ? add('text', targetNode, listPrefix ? `- ${value}` : value) : undefined
    collectInlineBackgroundImages(visibleRun)
    for (const child of visibleRun) {
      if (formulaNode(child)) continue
      if (isPictureNode(child) || child.nodeName === 'table') {
        visit(child)
        continue
      }
      for (const inner of descendants(child, node => !excluded(node) && !formulaNode(node) && embedded(node),
        node => opaqueBoundary(node) || embedded(node))) {
        visit(inner)
      }
    }
    const refs = items.slice(start).filter(item => item !== paragraph)
    if (paragraph && refs.length) paragraph.relatedIds = refs.map(item => item.id)
    return Boolean(paragraph || refs.length)
  }

  const visitMixedContainer = (node: HtmlNode, isListItem: boolean) => {
    extractBackgroundImages(node)
    let inlineRun: HtmlNode[] = []
    let prefixPending = isListItem
    const flush = () => {
      if (!inlineRun.length) return
      const run = inlineRun
      inlineRun = []
      if (flushInlineRun(node, run, prefixPending)) prefixPending = false
    }
    for (const child of children(node)) {
      if (excluded(child)) continue
      if (structuralChildren.has(child.nodeName) || (!formulaNode(child) && !isPictureNode(child) && containsStructural(child))) {
        flush()
        prefixPending = false
        visit(child)
      } else {
        inlineRun.push(child)
      }
    }
    flush()
  }

  const isMainLandmark = (node: HtmlNode) => node.nodeName === 'main'
    || (attr(node, 'role') ?? '').trim().toLowerCase() === 'main'
  let hasArticleOrMainLandmark = false
  const isImplicitSiteBanner = (node: HtmlNode) => {
    if (node.nodeName !== 'header' || !hasArticleOrMainLandmark) return false
    for (let parent = node.parentNode; parent; parent = parent.parentNode) {
      if (['article', 'aside', 'main', 'nav', 'section'].includes(parent.nodeName)) return false
      const role = (attr(parent, 'role') ?? '').trim().toLowerCase()
      if (['main', 'article', 'complementary', 'navigation', 'region'].includes(role)) return false
    }
    return true
  }

  const visit = (node: HtmlNode): void => {
    if (excluded(node) || isImplicitSiteBanner(node)) return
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
        const directGroup = items.slice(start).filter(item => figureOwners.get(item) === node)
        const directTargets = directGroup.filter(item => item.kind === 'picture' || item.kind === 'table')
        if (!directTargets.length) directTargets.push(...directGroup.filter(item => item.kind === 'formula'))
        if (directTargets.length) {
          const beforeCaption = items.length
          const label = clean(textOf(caption, false, inlineFormula))
          const ids = items.slice(beforeCaption).map(item => item.id)
          if (directTargets.length === 1 && !directTargets[0].caption) {
            directTargets[0].caption = label
            if (ids.length) directTargets[0].relatedIds = [...(directTargets[0].relatedIds ?? []), ...ids]
          } else if (label) {
            // A common caption belongs to the group, not to an arbitrary individual image.
            add('text', caption, label, { relatedIds: [...directTargets.map(item => item.id), ...ids] })
          }
        } else {
          const nestedTargets = items.slice(start).filter(item =>
            (item.kind === 'picture' || item.kind === 'table' || item.kind === 'formula') && figureOwners.has(item))
          if (nestedTargets.length) {
            const beforeCaption = items.length
            const label = clean(textOf(caption, false, inlineFormula))
            const ids = items.slice(beforeCaption).map(item => item.id)
            if (label) add('text', caption, label, { relatedIds: [...nestedTargets.map(item => item.id), ...ids] })
          } else {
            visit(caption)
          }
        }
      }
      return
    }
    if (formulaNode(node)) { formula(node); return }
    if (node.nodeName === 'table') { table(node); return }
    if (isPictureNode(node)) { picture(node); return }
    const visitEmbedded = () => {
      for (const child of descendants(node, child => !excluded(child) && embedded(child), child => excluded(child) || embedded(child))) visit(child)
    }
    if (/^h[1-6]$/.test(node.nodeName)) {
      const value = clean(textOf(node))
      if (value) add('heading', node, value, { level: Number(node.nodeName[1]) })
      visitEmbedded()
      return
    }
    if (node.nodeName === 'pre') {
      const start = items.length
      const value = textOf(node, true).trimEnd()
      const paragraph = value ? add('text', node, value, { code: true }) : undefined
      for (const child of descendants(node, child => !excluded(child) && !formulaNode(child) && embedded(child),
        child => excluded(child) || embedded(child))) visit(child)
      const refs = items.slice(start).filter(item => item !== paragraph)
      if (paragraph && refs.length) paragraph.relatedIds = refs.map(item => item.id)
      return
    }
    if (['p', 'dt', 'summary', 'figcaption', 'li', 'dd', 'blockquote', 'div', 'address'].includes(node.nodeName)
      && !containsStructural(node)) {
      extractBackgroundImages(node)
      flushInlineRun(node, children(node), node.nodeName === 'li', true)
      return
    }
    visitMixedContainer(node, node.nodeName === 'li')
  }

  const body = descendants(tree, node => node.nodeName === 'body', svgImageObject)[0] ?? tree
  const mains = descendants(body, node => !excluded(node) && isMainLandmark(node), opaqueBoundary)
  const articles = descendants(body, node => !excluded(node) && node.nodeName === 'article', opaqueBoundary)
  hasArticleOrMainLandmark = mains.length > 0 || articles.length > 0
  visit(mains.length === 1 ? mains[0] : body)
  const iframeCount = descendants(body, node => node.nodeName === 'iframe', svgImageObject).length
  const videoCount = descendants(body, node => node.nodeName === 'video', svgImageObject).length
  const closedShadowCount = descendants(body, node => attr(node, 'data-papermind-closed-shadow') === 'true', svgImageObject).length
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
