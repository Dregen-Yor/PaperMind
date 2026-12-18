import DOMPurify from 'dompurify'
import JSZip from 'jszip'
import type { Options } from 'docx-preview'
import type { DocumentOutlineItem } from '../composables/useDocumentReader'
import { documentHttpsUrl } from './documentUrl'
import type { DocumentTextBlock } from './documentTextIndex'

/** Class prefix docx-preview gives every element and selector it emits. */
export const DOCX_CLASS = 'docx'

/**
 * The only options PaperMind passes to docx-preview. Alternative-format
 * chunks, comments and tracked changes stay off: they are the constructs that
 * carry foreign markup or content the author did not publish. Embedded fonts
 * are not loaded; text falls back to installed fonts.
 */
export const DOCX_RENDER_OPTIONS: Partial<Options> = {
  className: DOCX_CLASS,
  inWrapper: true,
  breakPages: true,
  ignoreLastRenderedPageBreak: true,
  ignoreFonts: true,
  renderHeaders: true,
  renderFooters: true,
  renderFootnotes: true,
  renderEndnotes: true,
  renderAltChunks: false,
  renderComments: false,
  renderChanges: false,
  useBase64URL: false,
  // Parse exactly the text the main-process preflight inspected.
  trimXmlDeclaration: false,
  experimental: false,
  debug: false,
}

const IMAGE_URL = /^(?:blob:[^\s"'()\\]+|data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/=]+)$/i
const SAFE_CSS_URL = /url\(\s*(?:"(?:blob:[^\s"'()\\]+|data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/=]+)"|'(?:blob:[^\s"'()\\]+|data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/=]+)'|(?:blob:[^\s"'()\\]+|data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/=]+))\s*\)/gi
const CSS_STRING = /"(?:[^"\\\n]|\\[^\n])*"|'(?:[^'\\\n]|\\[^\n])*'/g
// After package-owned image URLs and inert strings are removed, nothing that
// can name a resource or hide one behind an escape may remain.
const ACTIVE_CSS = /\\|["']|url\s*\(|image-set\s*\(|image\s*\(|src\s*\(|element\s*\(|paint\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding|position\s*:[^;}]*(?:fixed|sticky|var\s*\()/i

/** True when CSS text can load, reference or overlay anything outside the document. */
export function unsafeDocxCss(text: string) {
  return ACTIVE_CSS.test(text.replace(SAFE_CSS_URL, 'none').replace(CSS_STRING, 'none'))
}

function sanitizeDeclarations(style: CSSStyleDeclaration) {
  for (const name of Array.from(style)) {
    const value = style.getPropertyValue(name)
    if (unsafeDocxCss(`${name}:${value}`)) style.removeProperty(name)
  }
  // Shorthands holding var() are not visible through their longhands.
  return unsafeDocxCss(style.cssText) ? '' : style.cssText
}

function sanitizeRules(rules: CSSRuleList, output: string[]) {
  for (const rule of Array.from(rules)) {
    if ('selectorText' in rule && 'style' in rule) {
      const selector = String(rule.selectorText)
      // Every selector must be confined to rendered document content.
      // Each selector starts at a document class and never names a renderer-owned one.
      const confined = selector.split(',').every(part => /^\s*[a-z0-9]*\.docx/i.test(part))
        && !/docx-document|:host|:root|::part|::slotted|(?:^|[\s>+~,(])(?:html|body)(?![\w-])|\*|\\/i.test(selector)
      const declarations = confined ? sanitizeDeclarations(rule.style as CSSStyleDeclaration) : ''
      if (declarations) output.push(`${selector}{${declarations}}`)
    } else if ('media' in rule && 'cssRules' in rule) {
      const inner: string[] = []
      sanitizeRules(rule.cssRules as CSSRuleList, inner)
      const media = (rule.media as MediaList).mediaText
      if (inner.length && !unsafeDocxCss(media)) output.push(`@media ${media}{${inner.join('')}}`)
    }
    // @import, @font-face, @namespace, @keyframes and every other rule is dropped.
  }
}

/** Re-serializes document CSS from parsed rules; unparsed text is never reused. */
export function sanitizeDocxCss(text: string) {
  const output: string[] = []
  try {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(text)
    sanitizeRules(sheet.cssRules, output)
  } catch { return '' }
  return output.join('\n')
}

/** Object URLs docx-preview created for package images, wherever it put them. */
export function collectObjectUrls(root: ParentNode) {
  const urls = new Set<string>()
  const add = (value: string | null) => { for (const match of value?.match(/blob:[^\s"'()\\]+/g) ?? []) urls.add(match) }
  for (const element of Array.from(root.querySelectorAll('*'))) {
    if (element.localName === 'style') add(element.textContent)
    if (!element.hasAttributes()) continue
    for (const attribute of Array.from(element.attributes)) add(attribute.value)
  }
  return urls
}

const FORBIDDEN_TAGS = [
  'style', 'link', 'meta', 'base', 'title', 'script', 'noscript', 'template', 'slot', 'iframe', 'frame', 'frameset',
  'object', 'embed', 'applet', 'form', 'input', 'button', 'select', 'option', 'textarea', 'label', 'dialog',
  'video', 'audio', 'source', 'track', 'canvas', 'map', 'area', 'portal', 'marquee',
  'use', 'foreignObject', 'animate', 'animateMotion', 'animateTransform', 'set', 'feImage', 'annotation-xml',
]

function unavailableImage() {
  const placeholder = document.createElement('span')
  placeholder.className = 'document-image-unavailable'
  placeholder.textContent = '[图片不可用]'
  return placeholder
}

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const ALLOWED_TEXTBOX_TAGS = new Set([
  'p', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sub', 'sup', 'br',
  'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption',
])
const ALLOWED_TEXTBOX_ATTRS = new Set(['class', 'lang', 'dir', 'style', 'start', 'value', 'colspan', 'rowspan', 'scope'])

function reconstructSafeTextboxNode(source: Node): Node | null {
  if (source.nodeType === Node.TEXT_NODE) {
    return document.createTextNode(source.textContent ?? '')
  }
  if (source.nodeType !== Node.ELEMENT_NODE) return null
  const element = source as Element
  // Never promote SVG-namespace, MathML, or nested foreignObject subtrees into HTML.
  if (element.namespaceURI !== HTML_NS) return null
  const tag = element.localName.toLowerCase()
  // Unwrap HTML anchors inside textboxes into inert spans so visible hyperlink text is kept without href/link surface.
  if (tag === 'a') {
    const span = document.createElement('span')
    for (const child of Array.from(element.childNodes)) {
      const rebuilt = reconstructSafeTextboxNode(child)
      if (rebuilt) span.appendChild(rebuilt)
    }
    return span
  }
  if (!ALLOWED_TEXTBOX_TAGS.has(tag)) return null
  const cleanElement = document.createElement(tag)
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase()
    if (!ALLOWED_TEXTBOX_ATTRS.has(name)) continue
    if (name === 'style' && unsafeDocxCss(attribute.value)) continue
    cleanElement.setAttribute(name, attribute.value)
  }
  for (const child of Array.from(element.childNodes)) {
    const rebuilt = reconstructSafeTextboxNode(child)
    if (rebuilt) cleanElement.appendChild(rebuilt)
  }
  return cleanElement
}

function findEnclosingDocxBlock(svg: Element, root: HTMLElement): HTMLElement | null {
  let enclosing: HTMLElement | null = null
  for (let current = svg.parentElement; current && current !== root; current = current.parentElement) {
    const tag = current.localName.toLowerCase()
    if (['article', 'section', 'header', 'footer', 'td', 'th'].includes(tag)) break
    if (['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li'].includes(tag)) enclosing = current
  }
  return enclosing
}

/**
 * Reconstructs Word VML textbox content emitted inside SVG foreignObject into
 * an inert HTML allowlist outside SVG before style extraction and DOMPurify.
 */
function recoverDocxTextboxes(detached: HTMLElement) {
  const insertionCursor = new Map<HTMLElement, Element>()
  for (const svg of Array.from(detached.querySelectorAll('svg'))) {
    if (svg.namespaceURI !== SVG_NS) continue
    const foreignObjects = Array.from(svg.querySelectorAll('*')).filter(el =>
      el.namespaceURI === SVG_NS && el.localName.toLowerCase() === 'foreignobject')
    if (!foreignObjects.length) continue
    // Keep only outermost foreignObject elements in document order.
    const outermost = foreignObjects.filter(fo => {
      for (let parent: Element | null = fo.parentElement; parent && parent !== svg; parent = parent.parentElement) {
        if (parent.namespaceURI === SVG_NS && parent.localName.toLowerCase() === 'foreignobject') return false
      }
      return true
    })
    const recovered: HTMLElement[] = []
    for (const fo of outermost) {
      const box = document.createElement('div')
      box.className = 'docx-textbox'
      for (const child of Array.from(fo.childNodes)) {
        const rebuilt = reconstructSafeTextboxNode(child)
        if (rebuilt) box.appendChild(rebuilt)
      }
      fo.remove()
      if ((box.textContent ?? '').replace(/\s+/g, ' ').trim()) recovered.push(box)
    }
    // Preserve an inert firstElementChild so docx-preview's deferred rAF getBBox() never hits null.
    if (!svg.firstElementChild) svg.appendChild(document.createElementNS(SVG_NS, 'g'))
    if (recovered.length) {
      const anchorBlock = findEnclosingDocxBlock(svg, detached)
      if (anchorBlock?.parentNode) {
        const cursor = insertionCursor.get(anchorBlock) ?? anchorBlock
        cursor.after(...recovered)
        insertionCursor.set(anchorBlock, recovered[recovered.length - 1])
      } else {
        svg.after(...recovered)
      }
    }
  }
}

export interface SanitizedDocxTree {
  nodes: Node[]
  css: string
  missingImages: boolean
}

/**
 * Turns detached docx-preview output into inert content. Must run before the
 * output is attached anywhere: nothing in a detached tree has loaded or run.
 */
export function sanitizeDocxTree(detached: HTMLElement): SanitizedDocxTree {
  recoverDocxTextboxes(detached)
  const styles = Array.from(detached.querySelectorAll('style'))
  const css = sanitizeDocxCss(styles.map(style => style.textContent ?? '').join('\n'))
  for (const style of styles) style.remove()
  // Link targets are read here and re-issued below as inert markers, so no
  // navigable href ever reaches the attached tree.
  const targets = new Map<Element, string>()
  for (const link of Array.from(detached.querySelectorAll('a'))) {
    targets.set(link, link.getAttribute('href') ?? '')
    link.removeAttribute('href')
  }
  DOMPurify.sanitize(detached, {
    // No scheme except the object URLs of package images. The remaining
    // alternatives accept values that are not URLs at all (numbers, keywords,
    // geometry), which table, SVG and MathML attributes need; the pass below
    // decides what a URL-bearing attribute may hold.
    ALLOWED_URI_REGEXP: /^(?:blob:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
    IN_PLACE: true,
    USE_PROFILES: { html: true, svg: true, svgFilters: false, mathMl: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: ['srcset', 'sizes', 'ping', 'download', 'target', 'rel', 'action', 'formaction', 'background', 'poster', 'usemap', 'cite', 'longdesc', 'data', 'codebase', 'manifest', 'profile', 'lowsrc', 'dynsrc', 'contenteditable', 'autofocus', 'is', 'slot', 'part'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  })
  let missingImages = false
  const walker = document.createTreeWalker(detached, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_PROCESSING_INSTRUCTION)
  const discarded: Node[] = []
  while (walker.nextNode()) discarded.push(walker.currentNode)
  for (const node of discarded) node.parentNode?.removeChild(node)
  for (const element of Array.from(detached.querySelectorAll<HTMLElement | SVGElement>('*'))) {
    const name = element.localName
    if (!element.hasAttributes() && name !== 'img' && name !== 'a') continue
    for (const attribute of Array.from(element.attributes)) {
      // Renderer-owned markers are added later and must not be forgeable.
      if (/^(?:data-|on)/i.test(attribute.name)) element.removeAttribute(attribute.name)
    }
    if (name === 'a') {
      const raw = targets.get(element) ?? ''
      for (const attribute of ['href', 'xlink:href']) element.removeAttribute(attribute)
      const external = documentHttpsUrl(raw)
      if (external) {
        element.setAttribute('data-document-href', external)
        element.setAttribute('role', 'link')
        element.setAttribute('tabindex', '0')
      } else if (/^#[^\s#]{1,200}$/.test(raw)) {
        element.setAttribute('data-document-target', raw.slice(1))
        element.setAttribute('role', 'link')
        element.setAttribute('tabindex', '0')
      } else if (raw) {
        element.setAttribute('aria-disabled', 'true')
        element.setAttribute('title', '不支持打开此链接')
      }
    } else if (name === 'img') {
      if (!IMAGE_URL.test(element.getAttribute('src') ?? '')) {
        element.replaceWith(unavailableImage())
        missingImages = true
        continue
      }
      element.setAttribute('decoding', 'async')
      element.setAttribute('loading', 'lazy')
    } else {
      for (const attribute of ['href', 'xlink:href', 'src']) {
        const value = element.getAttribute(attribute)
        if (value !== null && !IMAGE_URL.test(value)) element.removeAttribute(attribute)
      }
    }
    for (const attribute of Array.from(element.attributes)) {
      // Presentation attributes may reference a fragment of this document only.
      if (attribute.name !== 'style' && /url\s*\(|\\/i.test(attribute.value) && !/^\s*url\(\s*#[\w-]+\s*\)\s*$/i.test(attribute.value)) {
        element.removeAttribute(attribute.name)
      }
    }
    if (element.hasAttribute('style')) {
      sanitizeDeclarations(element.style)
      if (!element.getAttribute('style')?.trim() || unsafeDocxCss(element.getAttribute('style')!)) element.removeAttribute('style')
    }
  }
  return { nodes: Array.from(detached.childNodes), css, missingImages }
}

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

/**
 * Maps the CSS class docx-preview gives each heading style to its outline
 * level. Read from the package itself, so localized style names still work;
 * a package without usable styles simply has no outline.
 */
export async function docxHeadingClasses(bytes: Uint8Array): Promise<Map<string, number>> {
  const result = new Map<string, number>()
  try {
    const xml = await (await JSZip.loadAsync(bytes)).file('word/styles.xml')?.async('string')
    if (!xml || /<!DOCTYPE|<!ENTITY/i.test(xml)) return result
    const parsed = new DOMParser().parseFromString(xml, 'application/xml')
    const styles = new Map<string, { level?: number; parent?: string }>()
    for (const style of Array.from(parsed.getElementsByTagNameNS(WORD, 'style'))) {
      const id = style.getAttributeNS(WORD, 'styleId')
      if (!id || style.getAttributeNS(WORD, 'type') !== 'paragraph') continue
      const value = (tag: string) => style.getElementsByTagNameNS(WORD, tag)[0]?.getAttributeNS(WORD, 'val') ?? ''
      const named = /^heading ([1-9])$/i.exec(value('name').trim())
      const outline = value('outlineLvl')
      const level = named ? Number(named[1]) : /^[0-8]$/.test(outline) ? Number(outline) + 1 : undefined
      styles.set(id, { level, parent: value('basedOn') || undefined })
    }
    for (const id of styles.keys()) {
      let level: number | undefined
      for (let current = styles.get(id), depth = 0; current && depth < 32; current = current.parent ? styles.get(current.parent) : undefined, depth++) {
        if (current.level) { level = current.level; break }
      }
      // Mirrors how docx-preview derives a class from a style identifier.
      if (level) result.set(`${DOCX_CLASS}_${id.replace(/[ .]+/g, '-').replace(/[&]+/g, 'and').toLowerCase()}`, level)
    }
  } catch { /* Outline is best effort; the document still renders. */ }
  return result
}

const BLOCKS = 'p, h1, h2, h3, h4, h5, h6'
const CONTAINERS = 'li, td, th, figcaption, dd, dt'

/** Assigns flow anchors and builds the outline and plain-text search index. */
export function indexDocxTree(root: ParentNode, headings: Map<string, number>) {
  const outline: DocumentOutlineItem[] = []
  const index: DocumentTextBlock[] = []
  const used = new Set<string>()
  let blockNumber = 0
  for (const block of Array.from(root.querySelectorAll<HTMLElement>(`${BLOCKS}, ${CONTAINERS}`))) {
    if (block.matches(CONTAINERS) && block.querySelector(`${BLOCKS}, ${CONTAINERS}`)) continue
    const text = (block.textContent ?? '').replace(/\s+/g, ' ').trim()
    // Running headers and footers repeat on every page and are not content.
    const running = !!block.closest('header, footer')
    const tagLevel = /^h([1-6])$/.exec(block.localName)?.[1]
    const level = tagLevel ? Number(tagLevel) : Array.from(block.classList).map(name => headings.get(name)).find(Boolean)
    const heading = !!level && !!text && !running
    const stem = heading ? `heading-${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 160) || 'section'}` : `block-${++blockNumber}`
    let anchor = stem
    for (let occurrence = 2; used.has(anchor); occurrence++) anchor = `${stem}-${occurrence}`
    used.add(anchor)
    block.setAttribute('data-document-anchor', anchor)
    if (heading) {
      block.tabIndex = -1
      block.setAttribute('role', 'heading')
      block.setAttribute('aria-level', String(level))
      outline.push({ id: anchor, title: text.slice(0, 300), level: level!, location: { position: { mode: 'flow', anchor, scrollRatio: 0 } } })
    }
    if (text && !running) index.push({ anchor, text })
  }
  return { outline, index }
}

/** Finds the first case-insensitive occurrence of quoted text inside a block. */
export function findTextRange(block: Node, quote: string): Range | null {
  const needle = quote.trim()
  if (!needle) return null
  const nodes: Text[] = []
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'iu')
  const match = pattern.exec(nodes.map(node => node.data).join(''))
  if (!match) return null
  const range = document.createRange()
  let offset = 0
  let started = false
  const end = match.index + match[0].length
  for (const node of nodes) {
    const next = offset + node.data.length
    if (!started && match.index < next) { range.setStart(node, match.index - offset); started = true }
    if (started && end <= next) { range.setEnd(node, end - offset); return range }
    offset = next
  }
  return null
}
