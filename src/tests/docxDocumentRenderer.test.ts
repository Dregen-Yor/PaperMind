import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { DocumentRendererExpose } from '../composables/useDocumentReader'
import type { DocumentDescriptor } from '../types/document'
import { docx, documentXml, relationships, relationshipType } from './fixtures/docxPackage'

const preview = vi.hoisted(() => ({ renderAsync: vi.fn(), real: undefined as unknown as (...args: unknown[]) => Promise<unknown> }))
vi.mock('docx-preview', async original => {
  const actual = await original<typeof import('docx-preview')>()
  preview.real = actual.renderAsync as never
  return { ...actual, renderAsync: preview.renderAsync }
})
import DocxDocumentRenderer from '../components/document/DocxDocumentRenderer.vue'
import { DOCX_RENDER_OPTIONS, findTextRange, sanitizeDocxCss, sanitizeDocxTree, unsafeDocxCss } from '../utils/docxRenderPolicy'

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const styles = `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Titre2"><w:name w:val="Titre 2"/><w:basedOn w:val="Base2"/></w:style>
<w:style w:type="paragraph" w:styleId="Base2"><w:name w:val="base"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body Text"/></w:style></w:styles>`
const paragraph = (text: string, style = 'Body') => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
const body = paragraph('Research Title', 'Heading1') + paragraph('Hello Word reader.') + paragraph('Method', 'Titre2')
  + `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
  + `<w:p><w:hyperlink r:id="rLink"><w:r><w:t>Project site</w:t></w:r></w:hyperlink></w:p>`
  + `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` + paragraph('Method', 'Titre2') + paragraph('The reader returns again.')
const realPackage = docx({
  'word/document.xml': documentXml(body),
  'word/styles.xml': styles,
  'word/_rels/document.xml.rels': relationships(
    `<Relationship Id="rStyles" Type="${relationshipType('styles')}" Target="styles.xml"/>`,
    `<Relationship Id="rLink" Type="${relationshipType('hyperlink')}" Target="https://example.org/project" TargetMode="External"/>`,
  ),
})
const descriptor = (bytes: Uint8Array, id = 'word-a'): DocumentDescriptor => ({
  id, type: 'docx', title: 'Document', sourceName: 'a.docx', sourceHash: createHash('sha256').update(bytes).digest('hex'),
  sourceSize: bytes.length, sourceUrl: `papermind-document://${id}/source`,
})
let wrapper: VueWrapper | undefined
let abort: AbortController
let fetchSource: ReturnType<typeof vi.fn>
let created: string[]
let revoked: string[]
const shadow = () => (wrapper!.get('.docx-document-host').element as HTMLElement).shadowRoot!
const shadowHtml = () => shadow().innerHTML
const viewport = () => wrapper!.get('.docx-document-scroll').element as HTMLElement
function fake(html: string | ((container: HTMLElement) => void | Promise<void>)) {
  preview.renderAsync.mockImplementation(async (_bytes: unknown, container: HTMLElement) => {
    if (typeof html === 'string') container.innerHTML = html
    else await html(container)
  })
}
async function open(bytes: Uint8Array = realPackage) {
  const source = descriptor(bytes)
  fetchSource.mockResolvedValue(new Response(new Uint8Array(bytes)))
  wrapper = mount(DocxDocumentRenderer, { props: { source }, attachTo: document.body })
  const adapter = wrapper.vm as unknown as DocumentRendererExpose
  await adapter.load(source, 1, { signal: abort.signal, isCurrent: () => !abort.signal.aborted })
  await flushPromises()
  return adapter
}
beforeEach(() => {
  vi.clearAllMocks()
  abort = new AbortController()
  created = []
  revoked = []
  fetchSource = vi.fn()
  vi.stubGlobal('fetch', fetchSource)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { const url = `blob:papermind/${created.length + 1}`; created.push(url); return url })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => { revoked.push(url) })
  preview.renderAsync.mockImplementation((...args: unknown[]) => preview.real(...args))
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; window.getSelection()?.removeAllRanges(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('DOCX document adapter', () => {
  it('sanitizes detached DOCX output before attaching it to the shadow root', async () => {
    let attachedWhileRendering = true
    fake(container => {
      attachedWhileRendering = container.isConnected
      container.innerHTML = '<style>.docx .x{background:url(https://evil.test/x)} .docx p{color:red} body{display:none} @import "https://evil.test/a.css";</style>'
        + '<script>bad()</script><iframe src="https://evil.test"></iframe><form action="https://evil.test"><input name="q"></form>'
        + '<section class="docx"><a href="javascript:bad()" onclick="bad()">x</a><h1 style="color:blue;background:url(https://evil.test/y)" onmouseover="bad()">Title</h1>'
        + '<img src="https://evil.test/track.png" alt="secret alt"><img src="blob:papermind/ok" onerror="bad()"><svg><use href="https://evil.test/s.svg#a"/><image href="https://evil.test/i.png"/></svg>'
        + '<p data-document-anchor="forged" data-document-href="https://evil.test">Body</p></section><!-- secret comment -->'
    })
    await open()
    const html = shadowHtml()
    expect(attachedWhileRendering).toBe(false)
    expect(html).not.toMatch(/evil\.test|javascript:|onclick|onerror|onmouseover|<script|<iframe|<form|<input|<use|secret|forged|@import|body\s*\{/)
    expect(html).toContain('<h1')
    expect(shadow().querySelector('h1')!.style.color).toBe('blue')
    expect(shadow().querySelector('h1')!.getAttribute('style')).not.toContain('url(')
    expect(html).toContain('.docx p')
    expect(shadow().querySelectorAll('img')).toHaveLength(1)
    expect(shadow().querySelector('img')!.getAttribute('src')).toBe('blob:papermind/ok')
    expect(shadow().textContent).toContain('图片不可用')
    expect(wrapper!.text()).toContain('部分图片不可用')
    expect(shadow().querySelector('a')!.attributes).toHaveLength(2)
    // Nothing from the document is ever placed in the light DOM.
    expect(wrapper!.get('.docx-document-host').element.children).toHaveLength(0)
  })

  it('calls docx-preview only with active-content options disabled', async () => {
    fake('<section class="docx"><p>x</p></section>')
    await open()
    expect(preview.renderAsync).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), expect.any(HTMLElement), expect.any(HTMLElement),
      expect.objectContaining({ renderAltChunks: false, renderComments: false, renderChanges: false, useBase64URL: false, trimXmlDeclaration: false, ignoreFonts: true, experimental: false, debug: false }))
    expect(preview.renderAsync.mock.calls[0][3]).toBe(DOCX_RENDER_OPTIONS)
    expect(fetchSource).toHaveBeenCalledExactlyOnceWith('papermind-document://word-a/source', expect.objectContaining({ credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) }))
  })

  it('renders a real package with headings, tables, page breaks and intercepted links', async () => {
    const adapter = await open()
    expect(adapter.capabilities).toMatchObject({ outline: true, search: true, selection: true, typography: true, paginated: false, zoom: false, qa: false, summary: false, highlights: false, notes: false })
    const outline = await adapter.outline()
    expect(outline.map(item => [item.title, item.level])).toEqual([['Research Title', 1], ['Method', 2], ['Method', 2]])
    expect(new Set(outline.map(item => item.id)).size).toBe(3)
    expect(shadow().querySelectorAll('td')).toHaveLength(2)
    expect(shadow().querySelectorAll('section.docx').length).toBeGreaterThanOrEqual(2)
    expect(shadow().querySelector('[role="heading"][aria-level="1"]')!.textContent).toBe('Research Title')
    const link = shadow().querySelector('a')!
    expect(link.hasAttribute('href')).toBe(false)
    expect(link.getAttribute('data-document-href')).toBe('https://example.org/project')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })
    link.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    link.dispatchEvent(new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true }))
    expect(window.db.document.openExternalUrl).toHaveBeenCalledTimes(2)
    expect(window.db.document.openExternalUrl).toHaveBeenCalledWith('https://example.org/project')
    expect(shadowHtml()).not.toMatch(/<script|javascript:|\son[a-z]+=/)
  })

  it('searches plain text case-insensitively and navigates to the matching block', async () => {
    const adapter = await open()
    const results = await adapter.search('READER')
    expect(results.map(result => result.text)).toEqual(['Hello Word reader.', 'The reader returns again.'])
    expect(results[0].text).not.toContain('<')
    expect(results[1].location).toMatchObject({ position: { mode: 'flow', anchor: expect.any(String) }, quote: 'reader' })
    expect(await adapter.search('  ')).toEqual([])
    expect(await adapter.search('Cell B')).toHaveLength(1)
    const anchor = (results[1].location.position as { anchor: string }).anchor
    const target = shadow().querySelector(`[data-document-anchor="${anchor}"]`)!
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 700, height: 20 } as DOMRect)
    await adapter.navigate(results[1].location)
    expect(viewport().scrollTop).toBeGreaterThan(500)
    expect(findTextRange(target, 'READER  returns')!.toString()).toBe('reader returns')
    expect(findTextRange(target, 'absent')).toBeNull()
  })

  it('restores a surviving anchor first, clamps fallback ratios, and applies typography', async () => {
    const adapter = await open()
    const scroll = viewport()
    Object.defineProperties(scroll, { scrollHeight: { value: 1200 }, clientHeight: { value: 200 } })
    const heading = (await adapter.outline())[1]
    const target = shadow().querySelector(`[data-document-anchor="${heading.id}"]`)!
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 320 } as DOMRect)
    await adapter.restorePosition({ mode: 'flow', anchor: heading.id, scrollRatio: 0.8 })
    expect(scroll.scrollTop).toBe(320)
    expect(adapter.getPosition()).toMatchObject({ mode: 'flow', scrollRatio: 0.32 })
    await adapter.restorePosition({ mode: 'flow', anchor: 'gone', scrollRatio: 9 })
    expect(scroll.scrollTop).toBe(1000)
    await adapter.restorePosition({ mode: 'flow', scrollRatio: -1 })
    expect(scroll.scrollTop).toBe(0)
    await adapter.restorePosition({ mode: 'page', page: 3 })
    expect(scroll.scrollTop).toBe(0)
    const flow = shadow().querySelector<HTMLElement>('.docx-document-flow')!
    await adapter.setTypography!({ fontSize: 24, lineHeight: 2, contentWidth: 60 })
    expect(flow.style.getPropertyValue('--docx-zoom')).toBe('1.5')
    expect(flow.style.getPropertyValue('--docx-line-height')).toBe('2')
    expect(flow.style.getPropertyValue('--docx-content-width')).toBe('60ch')
    expect(flow.hasAttribute('data-line-height') && flow.hasAttribute('data-content-width')).toBe(true)
    await adapter.setTypography!({ fontSize: 999, lineHeight: 1.7, contentWidth: 76 })
    expect(flow.style.getPropertyValue('--docx-zoom')).toBe('1.75')
    expect(flow.hasAttribute('data-line-height') || flow.hasAttribute('data-content-width')).toBe(false)
  })

  it('returns only a plain-text selection inside the document with its flow location', async () => {
    const adapter = await open()
    const block = Array.from(shadow().querySelectorAll('p')).find(element => element.textContent === 'Hello Word reader.')!
    const range = document.createRange()
    range.selectNodeContents(block)
    const selection = window.getSelection()!
    vi.spyOn(selection, 'rangeCount', 'get').mockReturnValue(1)
    vi.spyOn(selection, 'getRangeAt').mockReturnValue(range)
    expect(adapter.getSelection()).toEqual({ text: 'Hello Word reader.', location: { position: { mode: 'flow', anchor: block.getAttribute('data-document-anchor'), scrollRatio: 0 } } })
    viewport().dispatchEvent(new MouseEvent('mouseup'))
    expect(wrapper!.emitted('select')).toHaveLength(1)
    const outside = document.createElement('p')
    outside.textContent = 'private outside'
    document.body.append(outside)
    const foreign = document.createRange()
    foreign.selectNodeContents(outside)
    vi.mocked(selection.getRangeAt).mockReturnValue(foreign)
    expect(adapter.getSelection()).toBeNull()
    outside.remove()
  })

  it('rejects changed bytes and foreign source addresses before rendering', async () => {
    const source = descriptor(realPackage)
    fetchSource.mockResolvedValue(new Response(new Uint8Array(docx())))
    wrapper = mount(DocxDocumentRenderer, { props: { source }, attachTo: document.body })
    const context = { signal: abort.signal, isCurrent: () => true }
    await expect((wrapper.vm as unknown as DocumentRendererExpose).load(source, 1, context)).rejects.toThrow('文档内容已改变')
    expect(preview.renderAsync).not.toHaveBeenCalled()
    wrapper.unmount()
    for (const sourceUrl of ['papermind-document://other/source', 'https://example.org/a.docx', 'file:///private/a.docx']) {
      const foreign = { ...source, sourceUrl }
      wrapper = mount(DocxDocumentRenderer, { props: { source: foreign } })
      await expect((wrapper.vm as unknown as DocumentRendererExpose).load(foreign, 1, context)).rejects.toThrow('文档地址无效')
      wrapper.unmount()
    }
    wrapper = undefined
    expect(fetchSource).toHaveBeenCalledTimes(1)
  })

  it('never inserts output that finishes rendering after disposal and revokes its object URLs', async () => {
    let finish!: () => void
    fake(async container => {
      await new Promise<void>(resolve => { finish = resolve })
      container.innerHTML = `<section class="docx"><p>late secret</p><img src="${URL.createObjectURL(new Blob(['x']))}"></section>`
    })
    const source = descriptor(realPackage)
    fetchSource.mockResolvedValue(new Response(new Uint8Array(realPackage)))
    wrapper = mount(DocxDocumentRenderer, { props: { source }, attachTo: document.body })
    const adapter = wrapper.vm as unknown as DocumentRendererExpose
    const loading = adapter.load(source, 1, { signal: abort.signal, isCurrent: () => !abort.signal.aborted })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    abort.abort()
    finish()
    await loading
    await flushPromises()
    expect((wrapper.get('.docx-document-host').element as HTMLElement).shadowRoot).toBeNull()
    expect(document.body.textContent).not.toContain('late secret')
    expect(revoked).toEqual(created)
    expect(created).toHaveLength(1)
    expect(adapter.capabilities).toMatchObject({ outline: false, search: false, selection: false, typography: false })
    expect(await adapter.outline()).toEqual([])
    expect(await adapter.search('late')).toEqual([])
    expect(adapter.getSelection()).toBeNull()
    await expect(adapter.load(source, 2, { signal: new AbortController().signal, isCurrent: () => true })).rejects.toThrow('文档阅读器已结束')
  })

  it('revokes every package object URL and empties the shadow root on disposal', async () => {
    fake(container => {
      const image = URL.createObjectURL(new Blob(['a']))
      const bullet = URL.createObjectURL(new Blob(['b']))
      container.innerHTML = `<style>.docx { --docx-bullet: url(${bullet}) }</style><section class="docx"><p>Body</p><img src="${image}"></section>`
    })
    const adapter = await open()
    expect(shadow().querySelector('img')!.getAttribute('src')).toBe(created[0])
    expect(revoked).toEqual([])
    await adapter.dispose()
    await adapter.dispose()
    expect([...revoked].sort()).toEqual([...created].sort())
    expect(created).toHaveLength(2)
    expect(shadow().childNodes).toHaveLength(0)
  })

  it('replaces an image that fails to load and keeps unsupported or unsafe links inert', async () => {
    fake('<section class="docx"><p><img src="blob:papermind/broken"><a href="file:///private/secret">file</a><a href="https://user:pass@example.org/">credentials</a><a href="#mark">jump</a></p><p id="mark">Target</p></section>')
    await open()
    shadow().querySelector('img')!.dispatchEvent(new Event('error'))
    expect(shadow().querySelector('img')).toBeNull()
    expect(shadow().textContent).toContain('图片不可用')
    const links = Array.from(shadow().querySelectorAll('a'))
    expect(links.map(link => link.getAttribute('aria-disabled'))).toEqual(['true', 'true', null])
    for (const link of links.slice(0, 2)) link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(window.db.document.openExternalUrl).not.toHaveBeenCalled()
    expect(shadowHtml()).not.toMatch(/secret|user:pass/)
    vi.spyOn(shadow().querySelector('#mark')!, 'getBoundingClientRect').mockReturnValue({ top: 424 } as DOMRect)
    links[2].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(viewport().scrollTop).toBe(400)
    expect(window.db.document.openExternalUrl).not.toHaveBeenCalled()
  })

  it('reports a renderer failure without attaching partial output', async () => {
    fake(container => { container.innerHTML = '<p>partial secret</p>'; throw new Error('/private/path parser stack') })
    const source = descriptor(realPackage)
    fetchSource.mockResolvedValue(new Response(new Uint8Array(realPackage)))
    wrapper = mount(DocxDocumentRenderer, { props: { source }, attachTo: document.body })
    await expect((wrapper.vm as unknown as DocumentRendererExpose).load(source, 1, { signal: abort.signal, isCurrent: () => true })).rejects.toThrow()
    expect(document.body.textContent).not.toContain('partial secret')
  })
})

describe('DOCX render policy', () => {
  it.each([
    'background:url(https://evil.test/x)', 'background:URL( "//evil.test/x" )', 'background:u\\72l(https://evil.test)',
    'background:image-set("https://evil.test/x" 1x)', 'content:"a" url(file:///etc/passwd)', '@import "https://evil.test/a.css"',
    'position:fixed', 'position: sticky', 'behavior:url(x.htc)', 'width:expression(alert(1))', 'background:url(data:image/svg+xml;base64,AAAA)',
    'background:url(data:text/html;base64,AAAA)', 'background:url(blob:x) url(https://evil.test)', 'font-family:"unterminated',
    'position:var(--p)', 'position: Var( --p, fixed )', 'position:absolute fixed',
  ])('treats %s as unsafe CSS', css => expect(unsafeDocxCss(css)).toBe(true))
  it.each([
    'color:red', 'background:url(blob:papermind/1)', 'background:url("data:image/png;base64,iVBORw0KGgo=")', 'content:"url(https://text.example)"',
    "font-family:'Times New Roman'", 'position:relative', 'counter-reset:docx-num-1-0 0',
  ])('keeps %s', css => expect(unsafeDocxCss(css)).toBe(false))

  it('keeps only confined style rules and drops every other rule', () => {
    const css = sanitizeDocxCss(`
      @import url("https://evil.test/a.css");
      @font-face { font-family: x; src: url(https://evil.test/f.woff) }
      .docx p { color: red; background: url(https://evil.test/x); margin: 0pt }
      p.docx-num-1-0:before { content: "1."; }
      .docx-wrapper { position: fixed; padding: 30px }
      body, .docx { display: none }
      * { color: blue } html .docx { color: blue } :host { display: none } .other { color: green }
      .docx td { background: url(blob:papermind/7) }
    `)
    expect(css).not.toMatch(/evil\.test|@import|@font-face|fixed|display|blue|green|:host/)
    expect(css).toMatch(/\.docx p\{color: red;[^}]*margin: 0pt;\}/)
    expect(css.match(/url\(/g)).toHaveLength(1)
    expect(css).toContain('content: "1."')
    expect(css).toContain('.docx-wrapper{padding: 30px;}')
    expect(css).toContain('blob:papermind/7')
    expect(sanitizeDocxCss('.docx p { color: red')).not.toMatch(/evil/)
    // A custom property must not smuggle a positioning scheme or a renderer-owned selector.
    const smuggled = sanitizeDocxCss('.docx p{position:var(--p);--p:fixed;color:red} .docx-document-flow{display:none} .docx td{position:relative}')
    expect(smuggled).not.toMatch(/position:\s*var|docx-document/)
    expect(smuggled).toContain('color: red')
    expect(smuggled).toContain('.docx td{position: relative;}')
  })

  it('keeps the structural attributes a rendered document depends on', () => {
    const tree = document.createElement('div')
    tree.innerHTML = '<section class="docx" lang="zh-CN" dir="rtl"><table><tr><td colspan="2" rowspan="3" title="it&#39;s 2">A</td></tr></table><ol start="4"><li value="7">x</li></ol>'
      + '<svg width="120" height="40" viewBox="0 0 120 40"><rect x="1" y="2" width="30" height="10" fill="#f00" stroke-width="2"/><path d="M0 0L10 10" fill="url(#local)"/></svg>'
      + '<math display="block"><mfrac linethickness="2"><mi mathvariant="bold">x</mi><mn>2</mn></mfrac></math></section>'
    sanitizeDocxTree(tree)
    const attributes = (selector: string) => Object.fromEntries(Array.from(tree.querySelector(selector)!.attributes, item => [item.name, item.value]))
    expect(attributes('td')).toEqual({ colspan: '2', rowspan: '3', title: "it's 2" })
    expect(attributes('section')).toMatchObject({ lang: 'zh-CN', dir: 'rtl' })
    expect(attributes('ol')).toEqual({ start: '4' })
    expect(attributes('li')).toEqual({ value: '7' })
    expect(attributes('svg')).toMatchObject({ width: '120', height: '40', viewBox: '0 0 120 40' })
    expect(attributes('rect')).toEqual({ x: '1', y: '2', width: '30', height: '10', fill: '#f00', 'stroke-width': '2' })
    expect(attributes('path')).toEqual({ d: 'M0 0L10 10', fill: 'url(#local)' })
    expect(attributes('mfrac')).toEqual({ linethickness: '2' })
    expect(attributes('math')).toEqual({ display: 'block' })
  })

  it('removes every attribute that could name a resource outside the package', () => {
    const tree = document.createElement('div')
    tree.innerHTML = '<section class="docx"><img src="//evil.test/a.png"><img src="relative.png"><img src="/abs.png"><img src="https://evil.test/b.png"><img src="blob:papermind/ok">'
      + '<svg><image href="//evil.test/c.png"/><image xlink:href="relative.png"/><rect mask="url(https://evil.test/m.svg#m)" fill="url(//evil.test/p.svg#p)" filter="url( \'https://evil.test/f.svg#f\' )" width="5"/><a href="//evil.test/x">s</a></svg>'
      + '<table background="//evil.test/bg.png"><tr><td background="x.png">c</td></tr></table><a href="//evil.test/y">l</a><q cite="https://evil.test/q">q</q></section>'
    const result = sanitizeDocxTree(tree)
    expect(tree.innerHTML).not.toMatch(/evil\.test|relative\.png|abs\.png|x\.png/)
    expect(result.missingImages).toBe(true)
    expect(tree.querySelectorAll('img')).toHaveLength(1)
    expect(tree.querySelector('rect')!.getAttribute('width')).toBe('5')
    expect(tree.querySelectorAll('.document-image-unavailable')).toHaveLength(4)
  })

  it('removes active markup, foreign resources and forged renderer markers from a tree', () => {
    const tree = document.createElement('div')
    tree.innerHTML = '<style>.docx p{color:red}</style><section class="docx"><p data-document-anchor="x" style="position:fixed;color:red">A<img srcset="https://evil.test/a 2x" src="data:image/png;base64,AAAA"></p>'
      + '<a href="https://example.org/a" target="_blank" ping="https://evil.test/p">ok</a><math><mi>x</mi></math><object data="https://evil.test"></object><svg><foreignObject><p>f</p></foreignObject><a xlink:href="javascript:x">s</a></svg></section>'
    const result = sanitizeDocxTree(tree)
    const html = tree.innerHTML
    expect(result.css).toBe('.docx p{color: red;}')
    expect(result.missingImages).toBe(false)
    expect(html).not.toMatch(/evil\.test|javascript|srcset|ping|target=|<object|foreignobject|<style|data-document-anchor|position/i)
    expect(tree.querySelector('p')!.getAttribute('style')).toBe('color: red;')
    expect(tree.querySelector('svg a')!.attributes).toHaveLength(0)
    expect(tree.querySelector('a')!.getAttribute('data-document-href')).toBe('https://example.org/a')
    expect(tree.querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(tree.querySelector('math')).not.toBeNull()
    expect(tree.querySelector('.docx-textbox p')!.textContent).toBe('f')
  })

  it('reconstructs VML textbox paragraphs safely without duplicating search or promoting foreign namespaces', async () => {
    fake(container => {
      container.innerHTML = '<section class="docx">'
        + '<header><p><span><svg><rect width="10" height="10"/><foreignObject><p>Header Box</p></foreignObject></svg></span></p></header>'
        + '<article>'
        + '<p>Outer prose <span><svg><g><foreignObject><style>.docx{background:url(https://evil.test/s)}</style>'
        + '<script>evil()</script><img src="https://evil.test/track.png" onerror="evil()">'
        + '<p data-document-anchor="forged" onclick="evil()" style="color:green;background:url(https://evil.test/b)">First Box <a href="https://evil.test/l">Link Text</a></p>'
        + '<svg><foreignObject><p>Nested Foreign</p></foreignObject></svg></foreignObject></g></svg></span>'
        + '<span><svg><foreignObject><p style="text-align: center">Second Box</p></foreignObject></svg></span></p>'
        + '<p><span><svg><foreignObject><p>Direct Child Box</p></foreignObject></svg></span></p>'
        + '</article></section>'
      // Inject an SVG-namespace element literally named "p" inside a foreignObject to verify namespace rejection.
      const directFo = container.querySelectorAll('foreignObject')[3]
      const svgP = document.createElementNS('http://www.w3.org/2000/svg', 'p')
      svgP.textContent = 'SVG Namespace Spoof'
      directFo.appendChild(svgP)
    })
    const adapter = await open()
    const html = shadowHtml()
    expect(html).not.toMatch(/foreignobject|<script|evil\.test|onclick|onerror|data-document-anchor="forged"|Nested Foreign|SVG Namespace Spoof|<a\b/i)
    // Sibling SVG geometry survives, and direct-child foreignObject SVG retains an inert element for rAF getBBox().
    expect(shadow().querySelector('header svg rect')).not.toBeNull()
    expect(shadow().querySelectorAll('article svg')[2].firstElementChild).not.toBeNull()
    expect(shadow().querySelector('header')?.textContent).toContain('Header Box')
    // Header textbox stays excluded from body search; multiple sibling SVG textboxes preserve exact document order.
    expect(await adapter.search('Header Box')).toEqual([])
    expect((await adapter.search('Box')).map(r => r.text)).toEqual([
      'First Box Link Text',
      'Second Box',
      'Direct Child Box',
    ])
    expect((await adapter.search('Outer prose')).map(r => r.text)).toEqual(['Outer prose'])
    // Unsafe url() style is rejected outright before copying; safe style survives.
    const firstBoxP = Array.from(shadow().querySelectorAll('.docx-textbox p')).find(p => p.textContent?.includes('First Box'))!
    const secondBoxP = Array.from(shadow().querySelectorAll('.docx-textbox p')).find(p => p.textContent === 'Second Box')!
    expect(firstBoxP.getAttribute('style')).toBeNull()
    expect((secondBoxP as HTMLElement).style.textAlign).toBe('center')
  })

  it('reconstructs Word tables inside VML textboxes safely without discarding cell text', async () => {
    fake(container => {
      container.innerHTML = '<section class="docx"><article>'
        + '<p><span><svg><foreignObject>'
        + '<p>First paragraph</p>'
        + '<table onclick="evil()"><tbody><tr><th scope="col" colspan="2">Header Cell</th></tr><tr><td>Cell text</td><td><a href="https://evil.test/t">Cell link</a></td></tr></tbody></table>'
        + '<p>Last paragraph</p>'
        + '</foreignObject></svg></span></p>'
        + '</article></section>'
    })
    const adapter = await open()
    const html = shadowHtml()
    expect(html).not.toMatch(/foreignobject|onclick|evil\.test|<a\b/i)
    const table = shadow().querySelector('.docx-textbox table')
    expect(table).not.toBeNull()
    expect(table!.querySelector('th')?.getAttribute('colspan')).toBe('2')
    expect(shadow().textContent).toContain('First paragraph')
    expect(shadow().textContent).toContain('Cell text')
    expect(shadow().textContent).toContain('Cell link')
    expect(shadow().textContent).toContain('Last paragraph')
    expect((await adapter.search('Cell text')).length).toBeGreaterThan(0)
  })
})
