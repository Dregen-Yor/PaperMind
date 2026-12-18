import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import MarkdownDocumentRenderer from '../components/document/MarkdownDocumentRenderer.vue'
import type { DocumentRendererExpose } from '../composables/useDocumentReader'
import { buildMarkdownDocumentModel, searchMarkdownDocument } from '../utils/documentMarkdown'
import type { DocumentDescriptor, DocumentResourceDescriptor } from '../types/document'

const markdown = '# Heading\n\nHello **Reader**.\n\n## Detail\n\n$E=mc^2$\n\n| Key | Value |\n| --- | --- |\n| a | b |\n\n```js\nconst x = "![code](hidden.png)"\n```\n\n![figure](fig.png)\n\n![remote](https://example.org/image.png)\n\n<script>alert(1)</script>\n\n[Safe](https://example.org/page) [Unsafe](file:///private/secret)\n\n## Detail\n\nReader again.'
const source: DocumentDescriptor = { id: 'md-a', type: 'markdown', title: 'Document', sourceName: 'a.md', sourceHash: createHash('sha256').update(markdown).digest('hex'), sourceSize: Buffer.byteLength(markdown), sourceUrl: 'papermind-document://md-a/source' }
const resource: DocumentResourceDescriptor = { id: 'img-a', logicalPath: 'fig.png', mime: 'image/png', contentHash: 'b'.repeat(64), byteLength: 20, url: 'papermind-document://md-a/resources/img-a' }
let wrapper: VueWrapper | undefined
let abort: AbortController
let fetchSource: ReturnType<typeof vi.fn>
const mounted = () => {
  wrapper = mount(MarkdownDocumentRenderer, { props: { source }, attachTo: document.body })
  return wrapper.vm as unknown as DocumentRendererExpose
}
async function open(text = markdown, resources = [resource]) {
  const descriptor = { ...source, sourceHash: createHash('sha256').update(text).digest('hex'), sourceSize: Buffer.byteLength(text) }
  fetchSource.mockResolvedValue(new Response(text))
  vi.mocked(window.db.document.resources).mockResolvedValue(resources)
  wrapper = mount(MarkdownDocumentRenderer, { props: { source: descriptor }, attachTo: document.body })
  const adapter = wrapper.vm as unknown as DocumentRendererExpose
  await adapter.load(descriptor, 1, { signal: abort.signal, isCurrent: () => !abort.signal.aborted })
  await flushPromises()
  return adapter
}
beforeEach(() => {
  vi.clearAllMocks()
  abort = new AbortController()
  fetchSource = vi.fn().mockResolvedValue(new Response(markdown))
  vi.stubGlobal('fetch', fetchSource)
  vi.mocked(window.db.document.resources).mockResolvedValue([resource])
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; window.getSelection()?.removeAllRanges(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Markdown document adapter', () => {
  it('renders shared math, tables and literal code with managed images, no executable HTML', async () => {
    const adapter = await open()
    expect(wrapper!.get('h1[data-document-anchor]').text()).toBe('Heading')
    expect(wrapper!.find('.katex').exists()).toBe(true)
    expect(wrapper!.get('td').text()).toBe('a')
    expect(wrapper!.get('pre code').text()).toContain('![code](hidden.png)')
    expect(wrapper!.find('script').exists()).toBe(false)
    expect(wrapper!.findAll('img')).toHaveLength(2)
    expect(wrapper!.get('img').attributes('src')).toBe(resource.url)
    expect(wrapper!.get('figure figcaption').text()).toBe('figure')
    expect(wrapper!.findAll('img')[1].attributes()).toMatchObject({ referrerpolicy: 'no-referrer', crossorigin: 'anonymous' })
    expect(adapter.capabilities).toMatchObject({ typography: true, qa: false, summary: false, paginated: false })
    expect(fetchSource).toHaveBeenCalledWith(source.sourceUrl, expect.objectContaining({ credentials: 'omit', signal: expect.any(AbortSignal) }))
  })
  it('blocks unowned, missing, unsafe images without leaking source paths in placeholders', async () => {
    await open('Before ![x](fig.png) ![x](file:///secret) ![x](data:image/png;base64,AAAA) ![x](javascript:alert) ![x](http://example.org/x) after', [{ ...resource, url: 'papermind-document://other/resources/img-a' }])
    expect(wrapper!.findAll('img')).toHaveLength(0)
    expect(wrapper!.text()).toContain('Before')
    expect(wrapper!.text()).toContain('after')
    expect(wrapper!.text()).toContain('图片不可用')
    expect(wrapper!.text()).not.toMatch(/secret|base64|javascript|example\.org/)
  })
  it('keeps text readable when resource lookup or an image load fails', async () => {
    const adapter = mounted()
    vi.mocked(window.db.document.resources).mockRejectedValue(new Error('/private/database'))
    await adapter.load(source, 1, { signal: abort.signal, isCurrent: () => true })
    await flushPromises()
    expect(wrapper!.text()).toContain('Hello Reader')
    expect(wrapper!.text()).not.toContain('/private/database')
    await wrapper!.get('img').trigger('error')
    expect(wrapper!.find('img').exists()).toBe(false)
    expect(wrapper!.text()).toContain('图片不可用')
  })
  it('intercepts HTTPS links through main process and leaves unsafe links inert', async () => {
    await open('[safe](https://example.org/a) [credentials](https://user:pass@example.org/a) [http](http://example.org/a) [custom](custom:thing)')
    const link = wrapper!.get('a[data-document-href]')
    expect(link.attributes('href')).toBeUndefined()
    expect(link.attributes('tabindex')).toBe('0')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    link.element.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    expect(window.db.document.openExternalUrl).toHaveBeenCalledExactlyOnceWith('https://example.org/a')
    await link.trigger('keydown', { key: 'Enter' })
    expect(window.db.document.openExternalUrl).toHaveBeenCalledTimes(2)
    link.element.dispatchEvent(new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true }))
    expect(window.db.document.openExternalUrl).toHaveBeenCalledTimes(2)
    link.element.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
    expect(window.db.document.openExternalUrl).toHaveBeenCalledTimes(3)
    expect(wrapper!.findAll('a[aria-disabled="true"]')).toHaveLength(3)
    expect(wrapper!.findAll('a[href]')).toHaveLength(0)
  })
  it('builds unique deterministic hierarchical anchors and plain text search locations', async () => {
    const adapter = await open()
    const outline = await adapter.outline()
    expect(outline.map(item => [item.title, item.level])).toEqual([['Heading', 1], ['Detail', 2], ['Detail', 2]])
    expect(new Set(outline.map(item => item.id)).size).toBe(3)
    const results = await adapter.search('READER')
    expect(results).toHaveLength(2)
    expect(results[0].text).toBe('Hello Reader.')
    expect(results[0].text).not.toContain('<')
    expect(results[0].location.position.mode).toBe('flow')
    expect(await adapter.search('   ')).toEqual([])
    const anchor = (results[1].location.position as { anchor: string }).anchor
    const target = wrapper!.get(`[data-document-anchor="${anchor}"]`).element
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 600 } as DOMRect)
    await adapter.navigate(results[1].location)
    expect((wrapper!.get('.markdown-document-scroll').element as HTMLElement).scrollTop).toBe(600)
  })
  it('restores a surviving anchor first, clamps fallback ratios, and reacts to typography', async () => {
    const adapter = await open()
    const scroll = wrapper!.get('.markdown-document-scroll').element as HTMLElement
    Object.defineProperties(scroll, { scrollHeight: { value: 1200 }, clientHeight: { value: 200 } })
    const target = wrapper!.get('h2').element
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 320 } as DOMRect)
    await adapter.restorePosition({ mode: 'flow', anchor: target.getAttribute('data-document-anchor')!, scrollRatio: 0.8 })
    expect(scroll.scrollTop).toBe(320)
    await adapter.restorePosition({ mode: 'flow', anchor: 'gone', scrollRatio: 9 })
    expect(scroll.scrollTop).toBe(1000)
    await adapter.restorePosition({ mode: 'flow', scrollRatio: -1 })
    expect(scroll.scrollTop).toBe(0)
    await adapter.setTypography!({ fontSize: 22, lineHeight: 2.2, contentWidth: 64 })
    await flushPromises()
    expect(wrapper!.get('article').attributes('style')).toContain('font-size: 22px')
    expect(wrapper!.get('article').attributes('style')).toContain('line-height: 2.2')
    expect(wrapper!.get('article').attributes('style')).toContain('max-width: 64ch')
  })
  it('returns only an internal plain text selection with its flow location', async () => {
    const adapter = await open()
    const range = document.createRange()
    range.selectNodeContents(wrapper!.get('strong').element)
    window.getSelection()!.addRange(range)
    expect(adapter.getSelection()).toMatchObject({ text: 'Reader', location: { position: { mode: 'flow', anchor: expect.any(String) } } })
    const outside = document.createElement('div')
    outside.textContent = 'private outside'
    document.body.append(outside)
    range.setEndAfter(outside)
    expect(adapter.getSelection()).toBeNull()
    outside.remove()
  })
  it('retires capabilities and pending source work on abort without late DOM writes', async () => {
    let finish!: (value: Response) => void
    fetchSource.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const adapter = mounted()
    const loaded = adapter.load(source, 1, { signal: abort.signal, isCurrent: () => true })
    abort.abort()
    await adapter.dispose()
    finish(new Response(markdown))
    await loaded
    await flushPromises()
    expect(wrapper!.find('h1').exists()).toBe(false)
    expect(Object.values(adapter.capabilities).every(value => !value)).toBe(true)
    expect(await adapter.search('Reader')).toEqual([])
    expect(adapter.getSelection()).toBeNull()
  })
  it('rejects changed source bytes and identity while resources are pending', async () => {
    const adapter = mounted()
    fetchSource.mockResolvedValue(new Response('changed'))
    await expect(adapter.load(source, 1, { signal: abort.signal, isCurrent: () => true })).rejects.toThrow()
    expect(wrapper!.find('h1').exists()).toBe(false)
    wrapper!.unmount()
    fetchSource.mockResolvedValue(new Response(markdown))
    let finish!: (value: DocumentResourceDescriptor[]) => void
    vi.mocked(window.db.document.resources).mockReturnValue(new Promise(resolve => { finish = resolve }))
    const next = mounted()
    const loaded = next.load(source, 1, { signal: abort.signal, isCurrent: () => true })
    await wrapper!.setProps({ source: { ...source, sourceHash: 'c'.repeat(64) } })
    finish([resource])
    await loaded
    expect(wrapper!.find('h1').exists()).toBe(false)
  })
})


describe('Markdown model boundaries', () => {
  it('keeps heading anchors stable across prose edits and resolves duplicate slug collisions', () => {
    const headings = '# Intro\n\n## Detail\n\n## Detail\n\n## Detail-2\n\n## 中文标题'
    const first = buildMarkdownDocumentModel(headings, [], 'md-a')
    const next = buildMarkdownDocumentModel('New paragraph.\n\n' + headings, [], 'md-a')
    expect(first.outline.map(item => item.id)).toEqual(['heading-intro', 'heading-detail', 'heading-detail-2', 'heading-detail-2-2', 'heading-中文标题'])
    expect(next.outline.map(item => item.id)).toEqual(first.outline.map(item => item.id))
  })
  it('does not load non-owned or non-managed source URLs', async () => {
    const adapter = mounted()
    await wrapper!.setProps({ source: { ...source, sourceUrl: 'https://example.org/a.md' } })
    await expect(adapter.load({ ...source, sourceUrl: 'https://example.org/a.md' }, 1, { signal: abort.signal, isCurrent: () => true })).rejects.toThrow()
    expect(fetchSource).not.toHaveBeenCalled()
    expect(window.db.document.resources).not.toHaveBeenCalled()
  })
  it('indexes parent and nested list text exactly once', () => {
    const model = buildMarkdownDocumentModel('- Parent finding\n  - Child finding\n- Another finding', [], 'md-a')
    expect(searchMarkdownDocument(model, 'finding').map(item => item.text)).toEqual(['Parent finding', 'Child finding', 'Another finding'])
  })
  it('preserves original text offsets and treats search metacharacters literally', () => {
    const model = buildMarkdownDocumentModel('İstanbul TARGET a.*b axxxb', [], 'md-a')
    expect(searchMarkdownDocument(model, 'target')[0].location.quote).toBe('TARGET')
    expect(searchMarkdownDocument(model, 'a.*b')).toHaveLength(1)
    expect(searchMarkdownDocument(model, 'a.*b')[0].location.quote).toBe('a.*b')
  })
  it('keeps a formula heading readable in the outline and search text', () => {
    const model = buildMarkdownDocumentModel('# Result $E=mc^2$', [], 'md-a')
    expect(model.outline[0].title).toBe('Result E=mc^2')
    expect(model.index[0].text).toBe('Result E=mc^2')
  })
  it('cannot turn raw HTML, image labels, or math into executable content', () => {
    const model = buildMarkdownDocumentModel('<img src=x onerror=alert(1)>\n\n![<img onerror=alert(1)>](fig.png)\n\n$\\href{javascript:alert(1)}{bad}$', [resource], source.id)
    const root = document.createElement('div')
    root.innerHTML = model.html
    expect(root.querySelector('[onerror], script, iframe, a[href]')).toBeNull()
    expect(root.querySelector('img')?.getAttribute('src')).toBe(resource.url)
    expect(root.querySelectorAll('img')).toHaveLength(1)
  })

  it('preserves escaped brackets and reference links in managed Markdown image labels', () => {
    const model = buildMarkdownDocumentModel('![Figure A \\[C\\] \\[coming soon\\] [ref][id]](fig.png)\n\n[id]: https://example.org/', [resource], source.id)
    const root = document.createElement('div')
    root.innerHTML = model.html
    expect(root.querySelector('.katex')).toBeNull()
    expect(root.querySelector('img')?.getAttribute('alt')).toBe('Figure A [C] [coming soon] ref')
    expect(root.querySelector('figcaption')?.textContent).toBe('Figure A [C] [coming soon] ref')
  })

  it('navigates internal heading fragments safely with deterministic canonical vs GitHub alias precedence', async () => {
    const doc = [
      '# Intro',
      '',
      '[Canon](#heading-intro) [GH2](#heading-intro-1) [Usage](#usage-recommendations) [Second](#a-1) [Third](#a-2) [Canon2](#heading-a-2) [中文](#21-注意力机制) [Missing](#does-not-exist)',
      '',
      '## Heading Intro',
      '',
      '## Usage Recommendations',
      '',
      '## A',
      '',
      '## A',
      '',
      '## A',
      '',
      '## 2.1 注意力机制',
    ].join('\n')
    await open(doc, [])
    const links = wrapper!.findAll('a')
    expect(wrapper!.findAll('a[href]')).toHaveLength(0)
    expect(links[0].attributes('data-document-target')).toBe('heading-intro')
    expect(links[2].attributes('data-document-target')).toBe('heading-usage-recommendations')
    expect(links[3].attributes('data-document-target')).toBe('heading-a-2')
    expect(links[4].attributes('data-document-target')).toBe('heading-a-3')
    expect(links[5].attributes('data-document-target')).toBe('heading-a-2')
    expect(links[6].attributes('data-document-target')).toBe('heading-2-1-注意力机制')
    expect(links[7].attributes('data-document-target')).toBeUndefined()
    expect(links[7].attributes('aria-disabled')).toBe('true')

    const scroll = wrapper!.get('.markdown-document-scroll').element as HTMLElement
    const target = wrapper!.get('[data-document-anchor="heading-usage-recommendations"]').element
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 520 } as DOMRect)
    links[2].element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(scroll.scrollTop).toBe(420)
    expect(window.db.document.openExternalUrl).not.toHaveBeenCalled()
  })
})
