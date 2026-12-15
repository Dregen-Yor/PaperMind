import { describe, expect, it } from 'vitest'
import { parseRenderedHtml } from '../../electron/htmlSummary'
import { citationLocation } from '../../electron/webCitation'
import type { LiveWebSnapshot } from '../../electron/liveWebSource'
import type { WebCitationRequest } from '../types/webPreview'

const finalUrl = 'https://example.org/post'
const article = '<h2>Results</h2><p>A first claim</p><p>A second claim</p>'
const parse = (html: string) => parseRenderedHtml({ html: '<main>' + html + '</main>', finalUrl })
const original = parse(article)
const request: WebCitationRequest = {
  finalUrl, pageId: 'article', entryUrl: finalUrl, navigationGeneration: 1, sourceHash: 'a'.repeat(64),
  label: 'Results', locator: '3-' + original.document.items[2].webKey,
}
const snapshot: LiveWebSnapshot = {
  ...request, contentHash: request.sourceHash, html: article, title: 'Demo', readAt: 1,
}
const changed = { ...snapshot, contentHash: 'b'.repeat(64) }

describe('web citation location', () => {
  it('follows the cited element through layout changes and resolves older headings', () => {
    expect(citationLocation(request, snapshot, original)).toEqual({ path: [1, 0, 2], tag: 'p' })
    expect(citationLocation(request, changed, parse('<p>Added</p>' + article))).toEqual({ path: [1, 0, 3], tag: 'p' })
    expect(citationLocation({ ...request, locator: '' }, changed, original)).toEqual({ path: [1, 0, 0], tag: 'h2' })
  })

  it('does not scroll to an unrelated or ambiguous replacement', () => {
    expect(() => citationLocation(request, changed, parse(article.replace('second', 'different')))).toThrow('唯一定位')
    expect(() => citationLocation(request, changed, parse(article + '<p>A second claim</p>'))).toThrow('唯一定位')
  })
})
