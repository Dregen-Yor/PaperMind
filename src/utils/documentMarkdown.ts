import DOMPurify from 'dompurify'
import 'katex/dist/katex.min.css'
import type { DocumentResourceDescriptor } from '../types/document'
import type { DocumentOutlineItem, DocumentSearchResult } from '../composables/useDocumentReader'
import { createDocumentMarkdownParser, rewriteDocumentImageTokens, visitDocumentImages } from './markdownDocumentResources'

export function documentHttpsUrl(value: string): string | null {
  if (!/^https:\/\//i.test(value) || /[\x00-\x20\x7f\\]/.test(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : null
  } catch { return null }
}

export function buildMarkdownDocumentModel(source: string, resources: DocumentResourceDescriptor[], documentId: string) {
  const parser = createDocumentMarkdownParser()
  const tokens = parser.parse(source, {})
  const images: typeof tokens = []
  visitDocumentImages(tokens, token => images.push(token))
  const owned = resources.filter(resource => resource.url === `papermind-document://${documentId.toLowerCase()}/resources/${resource.id}`
    && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(resource.mime))
  rewriteDocumentImageTokens(tokens, owned)
  // Never include original paths, URLs or alt source fragments in failure messages.
  for (const token of images) if (token.type === 'text') token.content = '[图片不可用]'
  const imageRule = parser.renderer.rules.image!
  parser.renderer.rules.image = (items, index, options, env, self) => {
    const token = items[index]
    token.attrSet('loading', 'lazy')
    token.attrSet('referrerpolicy', 'no-referrer')
    if (documentHttpsUrl(token.attrGet('src') ?? '')) token.attrSet('crossorigin', 'anonymous')
    return imageRule(items, index, options, env, self)
  }
  parser.renderer.rules.link_open = (items, index, options, _env, self) => {
    const token = items[index]
    const href = documentHttpsUrl(token.attrGet('href') ?? '')
    token.attrs = href
      ? [['data-document-href', href], ['role', 'link'], ['tabindex', '0']]
      : [['aria-disabled', 'true'], ['title', '不支持打开此链接']]
    return self.renderToken(items, index, options)
  }
  // Parse → rewrite image tokens → render → sanitize. No untrusted HTML is inserted afterwards.
  const root = document.createElement('div')
  root.innerHTML = DOMPurify.sanitize(parser.renderer.render(tokens, parser.options, {}), {
    USE_PROFILES: { html: true, mathMl: true },
    ADD_TAGS: ['annotation', 'semantics'],
    ADD_ATTR: ['referrerpolicy', 'crossorigin', 'encoding'],
    ADD_URI_SAFE_ATTR: ['referrerpolicy', 'crossorigin', 'loading', 'tabindex', 'encoding'],
    ALLOWED_URI_REGEXP: /^(?:https:\/\/|papermind-document:\/\/)/i,
  })
  for (const image of Array.from(root.querySelectorAll<HTMLImageElement>('p > img'))) {
    const paragraph = image.parentElement!
    if (paragraph.childNodes.length !== 1 || !image.alt.trim()) continue
    const figure = document.createElement('figure')
    figure.className = 'document-figure'
    const caption = document.createElement('figcaption')
    caption.textContent = image.alt
    paragraph.replaceWith(figure)
    figure.append(image, caption)
  }
  const outline: DocumentOutlineItem[] = []
  const index: Array<{ anchor: string; text: string }> = []
  const used = new Set<string>()
  let blockNumber = 0
  const blocks = root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, p, pre, th, td, section, li, figcaption')
  for (const block of Array.from(blocks)) {
    if (block.closest('.katex')) continue
    const copy = block.cloneNode(true) as HTMLElement
    if (block.matches('li')) {
      // Loose-list paragraphs and nested lists have their own locations; retain
      // direct text in tight parent items without indexing children twice.
      for (const child of Array.from(copy.querySelectorAll('p, ul, ol, pre, table, blockquote, section, figure, h1, h2, h3, h4, h5, h6'))) child.remove()
    }
    for (const math of Array.from(copy.querySelectorAll('.katex'))) math.replaceWith(math.querySelector('annotation')?.textContent ?? '')
    const text = (copy.textContent ?? '').replace(/\s+/g, ' ').trim()
    const heading = /^H[1-6]$/.test(block.tagName)
    const stem = heading ? `heading-${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 160) || 'section'}` : `block-${++blockNumber}`
    let anchor = stem
    for (let occurrence = 2; used.has(anchor); occurrence++) anchor = `${stem}-${occurrence}`
    used.add(anchor)
    block.dataset.documentAnchor = anchor
    if (heading) {
      block.tabIndex = -1
      outline.push({ id: anchor, title: text, level: Number(block.tagName.slice(1)), location: { position: { mode: 'flow', anchor, scrollRatio: 0 } } })
    }
    if (text) index.push({ anchor, text })
  }
  for (const element of Array.from(root.querySelectorAll('pre, table'))) {
    element.setAttribute('tabindex', '0')
    element.setAttribute('aria-label', element.tagName === 'PRE' ? '代码，可横向滚动' : '表格，可横向滚动')
  }
  return { html: root.innerHTML, outline, index, missingImages: images.some(token => token.type === 'text') }
}

export type MarkdownDocumentModel = ReturnType<typeof buildMarkdownDocumentModel>

export function searchMarkdownDocument(model: MarkdownDocumentModel, query: string): DocumentSearchResult[] {
  const needle = query.trim()
  if (!needle) return []
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const results: DocumentSearchResult[] = []
  for (const block of model.index) {
    // Match original text so Unicode case folding cannot shift returned offsets.
    for (const match of block.text.matchAll(pattern)) {
      const offset = match.index!
      results.push({
        id: `${block.anchor}:${offset}`,
        text: block.text.slice(Math.max(0, offset - 60), offset + match[0].length + 100),
        location: { position: { mode: 'flow', anchor: block.anchor, scrollRatio: 0 }, quote: match[0] },
      })
      if (results.length >= 500) break
    }
    if (results.length >= 500) break
  }
  return results
}
