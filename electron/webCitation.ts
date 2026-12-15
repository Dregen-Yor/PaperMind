import type { WebContents } from 'electron'
import type { WebCitationRequest } from '../src/types/webPreview'
import type { RenderedWebParse } from './htmlSummary'
import type { LiveWebSnapshot } from './liveWebSource'

export function citationLocation(request: WebCitationRequest, snapshot: LiveWebSnapshot, parsed: RenderedWebParse) {
  const { items } = parsed.document
  const [ordinal, key] = request.locator.split('-')
  if (key && snapshot.contentHash === request.sourceHash && items[Number(ordinal) - 1]?.webKey === key) {
    return parsed.locations[Number(ordinal) - 1]
  }
  // Reflow or a changed page shell can move a passage. Never guess between duplicates.
  const matches = items.flatMap((item, index) => {
    if (key) return item.webKey === key ? [index] : []
    const title = item.kind === 'heading' ? item.text : item.caption
    return title && (title === request.label || title.startsWith(request.label + ':')) ? [index] : []
  })
  if (matches.length !== 1) throw new Error('无法唯一定位原文，网页可能已更新。请重新提问或生成摘要。')
  return parsed.locations[matches[0]]
}

export async function revealWebCitation(contents: WebContents, request: WebCitationRequest,
  snapshot: LiveWebSnapshot, parsed: RenderedWebParse) {
  const target = citationLocation(request, snapshot, parsed)
  // Match the live top-level DOM immediately before scrolling. No selector or script
  // from the renderer is evaluated, and the animation does not mutate the source HTML.
  const html = snapshot.html.slice(snapshot.html.indexOf('<html'))
  let hash = 2166136261
  for (let i = 0; i < html.length; i++) hash = Math.imul(hash ^ html.charCodeAt(i), 16777619)
  const code = `(() => {
    if (location.href !== ${JSON.stringify(snapshot.finalUrl)}) return false
    const html = document.documentElement.outerHTML
    let hash = 2166136261
    for (let i = 0; i < html.length; i++) hash = Math.imul(hash ^ html.charCodeAt(i), 16777619)
    if (hash !== ${hash}) return false
    const { path, tag } = ${JSON.stringify(target)}
    let node = document.documentElement
    for (const index of path) node = node?.children[index]
    if (node?.localName !== tag) return false
    node = node.closest('mjx-container,.katex') || node
    if (!node.getClientRects().length) return false
    globalThis.previousHighlight?.cancel()
    node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    const bounds = node.getBoundingClientRect()
    if (bounds.bottom <= 0 || bounds.top >= innerHeight || !bounds.width || !bounds.height) return false
    const highlight = { backgroundColor: 'rgba(255, 213, 79, .42)', outline: '3px solid #d89b32', outlineOffset: '3px' }
    const animation = node.animate([highlight, { ...highlight, offset: .73 }, {}], { duration: 4200 })
    animation.id = 'papermind-citation'
    globalThis.previousHighlight = animation
    animation.onfinish = () => { if (globalThis.previousHighlight === animation) delete globalThis.previousHighlight }
    return true
  })()`
  if (!await contents.executeJavaScriptInIsolatedWorld(724, [{ code }])) throw new Error('网页已变化或原文不可见，请重试')
}
