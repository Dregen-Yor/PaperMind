import DOMPurify from 'dompurify'
import 'katex/dist/katex.min.css'
import MarkdownIt from 'markdown-it'
import type Token from 'markdown-it/lib/token.mjs'
import type { DocumentResourceDescriptor } from '../types/document'
import type { DocumentOutlineItem, DocumentSearchResult } from '../composables/useDocumentReader'
import { searchDocumentTextIndex } from './documentTextIndex'
import { documentHttpsUrl } from './documentUrl'
import { createDocumentMarkdownParser, rewriteDocumentImageTokens, visitDocumentImages } from './markdownDocumentResources'

export { documentHttpsUrl }

const plainLabels = new MarkdownIt({ html: false })
const labelText = (tokens: Token[]): string => tokens.map(token => token.children ? labelText(token.children)
  : token.type === 'softbreak' || token.type === 'hardbreak' ? ' '
    : token.nesting === 0 ? token.content : '').join('')

const MAX_FRAGMENT_LENGTH = 512

function normalizeFragment(raw: string): string | null {
  if (!raw.startsWith('#') || raw.length < 2 || raw.length > MAX_FRAGMENT_LENGTH) return null
  const body = raw.slice(1)
  if (/[\x00-\x1f\x7f\s#]/.test(body)) return null
  let decoded = body
  try { decoded = decodeURIComponent(body) } catch { return null }
  if (!decoded || decoded.length > MAX_FRAGMENT_LENGTH || /[\x00-\x1f\x7f]/.test(decoded)) return null
  return decoded.trim().toLowerCase()
}

function githubHeadingSlug(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/ /g, '-')
}

export function buildMarkdownDocumentModel(source: string, resources: DocumentResourceDescriptor[], documentId: string) {
  const parser = createDocumentMarkdownParser()
  const env: Record<string, unknown> = {}
  const tokens = parser.parse(source, env)
  const images: typeof tokens = []
  visitDocumentImages(tokens, token => images.push(token))
  const owned = resources.filter(resource => resource.url === `papermind-document://${documentId.toLowerCase()}/resources/${resource.id}`
    && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(resource.mime))
  rewriteDocumentImageTokens(tokens, owned)
  // Never include original paths, URLs or alt source fragments in failure messages.
  for (const token of images) if (token.type === 'text') token.content = '[图片不可用]'
  const imageRule = parser.renderer.rules.image!
  parser.renderer.rules.image = (items, index, options, renderEnv, self) => {
    const token = items[index]
    token.attrSet('loading', 'lazy')
    token.attrSet('referrerpolicy', 'no-referrer')
    if (documentHttpsUrl(token.attrGet('src') ?? '')) token.attrSet('crossorigin', 'anonymous')
    if (token.content) {
      const plain = labelText(plainLabels.parseInline(token.content, renderEnv ?? env)).trim()
      token.attrSet('alt', plain)
      return self.renderToken(items, index, options)
    }
    return imageRule(items, index, options, renderEnv, self)
  }
  parser.renderer.rules.link_open = (items, index, options, _env, self) => {
    const token = items[index]
    const rawHref = token.attrGet('href') ?? ''
    const href = documentHttpsUrl(rawHref)
    if (href) {
      token.attrs = [['data-document-href', href], ['role', 'link'], ['tabindex', '0']]
    } else {
      const fragment = normalizeFragment(rawHref)
      token.attrs = fragment
        ? [['data-document-fragment', fragment]]
        : [['aria-disabled', 'true'], ['title', '不支持打开此链接']]
    }
    return self.renderToken(items, index, options)
  }
  // Parse → rewrite image tokens → render → sanitize. No untrusted HTML is inserted afterwards.
  const root = document.createElement('div')
  root.innerHTML = DOMPurify.sanitize(parser.renderer.render(tokens, parser.options, env), {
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
  const canonicalNextSuffix = new Map<string, number>()
  const exactCanonicalHeadings = new Map<string, string>()
  const shortCanonicalHeadings = new Map<string, string>()
  const githubAliases = new Map<string, string>()
  const githubNextSuffix = new Map<string, number>()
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
    if (used.has(anchor)) {
      let occurrence = canonicalNextSuffix.get(stem) ?? 2
      while (used.has(`${stem}-${occurrence}`)) occurrence++
      anchor = `${stem}-${occurrence}`
      canonicalNextSuffix.set(stem, occurrence + 1)
    }
    used.add(anchor)
    block.dataset.documentAnchor = anchor
    if (heading) {
      block.tabIndex = -1
      outline.push({ id: anchor, title: text, level: Number(block.tagName.slice(1)), location: { position: { mode: 'flow', anchor, scrollRatio: 0 } } })
      exactCanonicalHeadings.set(anchor.toLowerCase(), anchor)
      const shortCanonical = anchor.slice('heading-'.length).toLowerCase()
      if (shortCanonical && !shortCanonicalHeadings.has(shortCanonical)) shortCanonicalHeadings.set(shortCanonical, anchor)
      const baseSlug = githubHeadingSlug(text)
      if (baseSlug) {
        let alias = baseSlug
        if (githubAliases.has(alias)) {
          let suffix = githubNextSuffix.get(baseSlug) ?? 1
          while (githubAliases.has(`${baseSlug}-${suffix}`)) suffix++
          alias = `${baseSlug}-${suffix}`
          githubNextSuffix.set(baseSlug, suffix + 1)
        }
        githubAliases.set(alias, anchor)
      }
    }
    if (text) index.push({ anchor, text })
  }
  for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[data-document-fragment]'))) {
    const fragment = link.getAttribute('data-document-fragment') ?? ''
    link.removeAttribute('data-document-fragment')
    // Precedence: exact canonical anchor (#heading-*) -> GitHub slug -> short canonical -> normalized GitHub slug.
    const resolved = exactCanonicalHeadings.get(fragment)
      ?? githubAliases.get(fragment)
      ?? shortCanonicalHeadings.get(fragment)
      ?? githubAliases.get(githubHeadingSlug(fragment))
    if (resolved) {
      link.setAttribute('data-document-target', resolved)
      link.setAttribute('role', 'link')
      link.setAttribute('tabindex', '0')
    } else {
      link.setAttribute('aria-disabled', 'true')
      link.setAttribute('title', '不支持打开此链接')
    }
  }
  for (const element of Array.from(root.querySelectorAll('pre, table'))) {
    element.setAttribute('tabindex', '0')
    element.setAttribute('aria-label', element.tagName === 'PRE' ? '代码，可横向滚动' : '表格，可横向滚动')
  }
  return { html: root.innerHTML, outline, index, missingImages: images.some(token => token.type === 'text') }
}

export type MarkdownDocumentModel = ReturnType<typeof buildMarkdownDocumentModel>

export function searchMarkdownDocument(model: MarkdownDocumentModel, query: string): DocumentSearchResult[] {
  return searchDocumentTextIndex(model.index, query)
}
