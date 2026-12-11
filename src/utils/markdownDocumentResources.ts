import type Token from 'markdown-it/lib/token.mjs'
import { createMarkdownParser } from './markdownParser'
import type { DocumentResourceDescriptor, DocumentResourceWarning } from '../types/document'

type Destination = { kind: 'local'; logicalPath: string } | { kind: 'remote'; url: string }
  | { kind: 'invalid'; code: DocumentResourceWarning['code'] }

/** Decode bounded URL layers, rejecting traversal at every step and any residual escapes. */
export function markdownImageDestination(input: string): Destination {
  const invalid = (code: DocumentResourceWarning['code'] = 'RESOURCE_UNSUPPORTED'): Destination => ({ kind: 'invalid', code })
  if (typeof input !== 'string' || !input || input.length > 4096) return invalid()
  if (/^https:/i.test(input)) {
    try {
      if (/[\x00-\x20\x7f\\]/.test(input)) return invalid()
      const url = new URL(input)
      if (!url.hostname || url.username || url.password) return invalid()
      return { kind: 'remote', url: url.href }
    } catch { return invalid() }
  }
  let value = input
  // Inspect every decoding layer so encoded traversal has the same safe warning.
  for (let depth = 0; depth < 8; depth++) {
    const normalized = value.replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized)
      || normalized.split('/').includes('..')) return invalid('RESOURCE_OUTSIDE_ROOT')
    if (!value.includes('%')) break
    try { value = decodeURIComponent(value) } catch { return invalid() }
  }
  value = value.replace(/\\/g, '/')
  if (value.startsWith('/') || /^[a-z]:/i.test(value) || value.split('/').includes('..')) return invalid('RESOURCE_OUTSIDE_ROOT')
  if (/[:%?#\x00-\x1f\x7f]/.test(value)) return invalid()
  const parts = value.split('/').filter(part => part !== '.')
  if (!parts.length || parts.some(part => !part || part.trim() !== part)) return invalid()
  const logicalPath = parts.join('/')
  if (logicalPath.length > 1024) return invalid()
  return { kind: 'local', logicalPath }
}

/** Recognize unsafe image destinations to replace/warn about them, without relaxing link validation. */
export function createDocumentMarkdownParser() {
  const parser = createMarkdownParser()
  const rules = parser.inline.ruler.getRules('')
  parser.inline.ruler.disable('image')
  const rest = new Set(parser.inline.ruler.getRules(''))
  parser.inline.ruler.enable('image')
  const imageRule = rules.find(rule => !rest.has(rule))!
  parser.inline.ruler.at('image', (state, silent) => {
    const validate = parser.validateLink
    parser.validateLink = () => true
    try { return imageRule(state, silent) } finally { parser.validateLink = validate }
  })
  return parser
}

export function visitDocumentImages(tokens: Token[], visit: (token: Token) => void) {
  for (const token of tokens) {
    if (token.type === 'image') visit(token)
    else if (token.children) visitDocumentImages(token.children, visit)
  }
}

/** Change only image tokens; code, links, reference definitions and source bytes stay intact. */
export function rewriteDocumentImageTokens(tokens: Token[], resources: DocumentResourceDescriptor[]) {
  const byPath = new Map(resources.map(resource => [resource.logicalPath, resource]))
  visitDocumentImages(tokens, token => {
    const destination = markdownImageDestination(token.attrGet('src') ?? '')
    if (destination.kind === 'remote') { token.attrSet('src', destination.url); return }
    const resource = destination.kind === 'local' ? byPath.get(destination.logicalPath) : undefined
    if (resource && /^papermind-document:\/\/[a-z0-9_-]{1,200}\/resources\/[A-Za-z0-9_-]{1,200}$/.test(resource.url)
      && resource.url.endsWith(`/resources/${resource.id}`)) {
      token.attrSet('src', resource.url)
      return
    }
    token.type = 'text'
    token.tag = ''
    token.attrs = null
    token.children = null
    token.content = `[图片不可用${token.content ? `：${token.content}` : ''}]`
  })
}
