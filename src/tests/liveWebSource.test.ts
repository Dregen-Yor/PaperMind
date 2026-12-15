// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { readStableLiveWebSource } from '../../electron/liveWebSource'

type Response = Record<string, unknown>

function contents(responses: Response[], url = 'https://cdn.example.org/article#intro') {
  const executeJavaScript = vi.fn(async (script: string) => {
    if (script.includes('const values = globalThis.__papermindLiveRestore')) return true
    const response = responses.shift()
    if (!response) throw new Error(`unexpected script: ${script.slice(0, 80)}`)
    return response
  })
  return {
    mainFrame: { executeJavaScript },
    executeJavaScript,
    getURL: vi.fn(() => url),
    isDestroyed: vi.fn(() => false),
  }
}

const stable = {
  url: 'https://cdn.example.org/article#intro',
  title: 'Rendered article',
  signature: 'stable-signature',
  virtualized: false,
  infinite: false,
  unbounded: false,
  reason: '',
}

const rendered = {
  doctype: '<!DOCTYPE html>',
  html: '<html><body><p>Delayed body</p><span class="katex"><annotation encoding="application/x-tex">x^2</annotation></span><mjx-container><svg></svg></mjx-container><math><mi>x</mi></math></body></html>',
  title: stable.title,
  url: stable.url,
  signature: stable.signature,
}

describe('stable live webpage source', () => {
  it('returns the exact rendered DOM with formulas, final URL, and a UTF-8 hash', async () => {
    const webContents = contents([stable, rendered, rendered])
    const source = await readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 7,
      pageId: 'page-1', entryUrl: 'https://example.org/article#intro',
    }, 7, () => 7)

    expect(source).toMatchObject({
      pageId: 'page-1',
      entryUrl: 'https://example.org/article#intro',
      finalUrl: stable.url,
      title: stable.title,
      navigationGeneration: 7,
      html: `${rendered.doctype}\n${rendered.html}`,
    })
    expect(source.contentHash).toBe(createHash('sha256').update(source.html).digest('hex'))
    expect(source.html).toContain('application/x-tex')
    expect(source.html).toContain('<mjx-container>')
    expect(source.html).toContain('<math>')
    expect(webContents.executeJavaScript.mock.calls[0][0]).toContain('document.fonts.ready')
    expect(webContents.executeJavaScript.mock.calls[0][0]).toContain('MathJax.startup.promise')
    expect(webContents.executeJavaScript.mock.calls[0][0]).not.toContain('image.decode')
    expect(webContents.executeJavaScript.mock.calls.at(-1)?.[0]).toContain('__papermindLiveRestore')
  })

  it('restores the page and rejects navigation during either serialization', async () => {
    let generation = 3
    const webContents = contents([stable, rendered, rendered])
    webContents.executeJavaScript.mockImplementationOnce(async () => stable)
      .mockImplementationOnce(async () => {
        generation++
        return rendered
      })
      .mockImplementationOnce(async () => rendered)
      .mockImplementationOnce(async () => true)

    await expect(readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 3,
      pageId: 'page-1', entryUrl: 'https://example.org/article',
    }, 3, () => generation)).rejects.toThrow('网页已变化，请重试')
    expect(webContents.executeJavaScript.mock.calls.at(-1)?.[0]).toContain('__papermindLiveRestore')
  })

  it('rejects any DOM mismatch and always restores scroll state', async () => {
    const changed = { ...rendered, html: rendered.html.replace('Delayed body', 'Changed body') }
    const webContents = contents([stable, rendered, changed])
    await expect(readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 1,
      pageId: 'page-1', entryUrl: 'https://example.org/article',
    }, 1, () => 1)).rejects.toThrow('网页已变化，请重试')
    expect(webContents.executeJavaScript.mock.calls.at(-1)?.[0]).toContain('__papermindLiveRestore')
  })

  it.each([false, true])('compares noscript consistently when scripts pause (body changed: %s)', async changed => {
    const html = '<html><noscript><style>p{color:red}</style></noscript><p>Original</p></html>'
    const inert = html.replace('<style>', '&lt;style&gt;').replace('</style>', '&lt;/style&gt;')
    const webContents = contents([])
    let paused = false
    const document = {
      title: stable.title,
      documentElement: { get outerHTML() { return paused ? inert.replace('Original', changed ? 'Modified' : 'Original') : html } },
      querySelector: (selector: string) => selector === 'noscript' ? {} : null,
      querySelectorAll: () => [],
      implementation: { createHTMLDocument: () => ({
        importNode: () => ({ outerHTML: paused ? document.documentElement.outerHTML : inert }),
      }) },
      images: [],
    }
    const context = { document, location: { href: stable.url }, performance, clearTimeout,
      setTimeout: (cb: () => void) => setTimeout(cb, 0) }
    webContents.executeJavaScript.mockImplementation(async script => {
      paused = script.includes('__papermindLiveInspect =')
      return runInNewContext(script, context)
    })
    const result = readStableLiveWebSource(webContents as never, {
      pageId: 'article', entryUrl: stable.url, finalUrl: stable.url, navigationGeneration: 1,
    }, 1, () => 1)
    if (changed) await expect(result).rejects.toThrow('网页已变化')
    else await expect(result).resolves.toMatchObject({ html })
  })

  it('rejects an exact DOM one byte over the 8 MiB UTF-8 budget', async () => {
    const oversized = { ...rendered, doctype: '', html: 'a'.repeat(8 * 1024 * 1024 + 1) }
    const webContents = contents([stable, oversized])
    await expect(readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 1,
      pageId: 'page-1', entryUrl: 'https://example.org/article',
    }, 1, () => 1)).rejects.toThrow('8 MiB')
    expect(webContents.executeJavaScript.mock.calls.at(-1)?.[0]).toContain('__papermindLiveRestore')
  })

  it.each([
    [{ ...stable, virtualized: true, reason: '网页使用虚拟列表，无法确认完整正文' }, '虚拟列表'],
    [{ ...stable, infinite: true, reason: '网页仍在持续追加，无法确认完整正文' }, '持续追加'],
    [{ ...stable, unbounded: true, reason: '网页正文范围过大，无法完整读取' }, '范围过大'],
  ])('rejects incomplete page scope: %s', async (probe, message) => {
    const webContents = contents([probe])
    await expect(readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 1,
      pageId: 'page-1', entryUrl: 'https://example.org/article',
    }, 1, () => 1)).rejects.toThrow(message)
  })

  it('rejects unsafe requests before reading remote content', async () => {
    const webContents = contents([])
    await expect(readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 1,
      pageId: '', entryUrl: 'https://example.org/article',
    }, 1, () => 1)).rejects.toThrow('网页记录')
    await expect(readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 1,
      pageId: 'page-1', entryUrl: 'http://example.org/article',
    }, 1, () => 1)).rejects.toThrow('HTTPS')
    expect(webContents.executeJavaScript).not.toHaveBeenCalled()
  })

  it('pauses scripts through the scoped debugger and resumes them before restoring', async () => {
    const webContents = contents([stable, rendered]) as ReturnType<typeof contents> & {
      debugger: {
        isAttached: ReturnType<typeof vi.fn>
        attach: ReturnType<typeof vi.fn>
        detach: ReturnType<typeof vi.fn>
        sendCommand: ReturnType<typeof vi.fn>
      }
    }
    let attached = false
    webContents.debugger = {
      isAttached: vi.fn(() => attached),
      attach: vi.fn(() => { attached = true }),
      detach: vi.fn(() => { attached = false }),
      sendCommand: vi.fn(async (command: string, params?: { value?: boolean }) => {
        if (command === 'Runtime.evaluate') return { result: { value: rendered } }
        return params
      }),
    }

    await readStableLiveWebSource(webContents as never, {
      finalUrl: stable.url, navigationGeneration: 1,
      pageId: 'page-1', entryUrl: 'https://example.org/article',
    }, 1, () => 1)

    expect(webContents.debugger.sendCommand).toHaveBeenCalledWith(
      'Emulation.setScriptExecutionDisabled', { value: true },
    )
    expect(webContents.debugger.sendCommand).toHaveBeenCalledWith(
      'Emulation.setScriptExecutionDisabled', { value: false },
    )
    expect(webContents.debugger.detach).toHaveBeenCalledOnce()
    expect(webContents.executeJavaScript.mock.calls.at(-1)?.[0]).toContain('__papermindLiveRestore')
  })
  it.each([600, 30222])('reads a static article of height %i without moving the reader', async height => {
    const writes = vi.fn()
    const article = { textContent: 'Article body', querySelector: () => null }
    const root = {
      clientHeight: 500, scrollHeight: height, get scrollTop() { return 70 }, set scrollTop(y) { writes(y) },
      querySelectorAll: () => [], contains: (node: unknown) => node === article,
    }
    const html = '<html><article><p>Article body</p><p>Last paragraph</p></article></html>'
    const decode = vi.fn(() => Promise.resolve())
    const document = {
      documentElement: { outerHTML: html }, title: stable.title, scrollingElement: root,
      fonts: { ready: new Promise(() => {}) },
      images: [{ loading: 'lazy', complete: false, decode }, { loading: 'eager', complete: false, decode }],
      querySelector: (selector: string) => selector.startsWith('article') ? article : null,
      querySelectorAll: (selector: string) => selector === '*' ? [root] : [],
    }
    const webContents = contents([])
    const context = { document, location: { href: stable.url }, performance, clearTimeout,
      setTimeout: (cb: () => void) => setTimeout(cb, 0) }
    webContents.executeJavaScript.mockImplementation(async script => runInNewContext(script, context))
    const source = await readStableLiveWebSource(webContents as never, {
      pageId: 'article', entryUrl: stable.url, finalUrl: stable.url, navigationGeneration: 1,
    }, 1, () => 1)
    expect(source.html).toBe(html)
    expect(writes).not.toHaveBeenCalled()
    expect(decode).not.toHaveBeenCalled()
  })

  it.each(['collapsed toc', 'navigation', 'hidden drawer', 'many code blocks'])(
    'does not spend the scrolling budget on %s alongside rendered prose', async kind => {
      const writes = vi.fn()
      const panes = Array.from({ length: kind === 'many code blocks' ? 28 : 1 }, () => ({
        clientHeight: kind === 'collapsed toc' ? 0 : 100,
        scrollHeight: 2400,
        get scrollTop() { return 0 },
        set scrollTop(value) { writes(value) },
        contains: () => false,
        querySelectorAll: () => [],
        closest: (selector: string) => (kind === 'navigation' && selector.includes('nav'))
          || (kind === 'hidden drawer' && selector.includes('aria-hidden')) ? {} : null,
      }))
      const article = { textContent: 'Full text', contains: () => kind === 'many code blocks' }
      const html = '<html><main><p>Full text</p><p>Final exercise</p></main></html>'
      const document = {
        documentElement: { outerHTML: html }, title: stable.title, images: [],
        querySelector: (selector: string) => selector.startsWith('article') ? article : null,
        querySelectorAll: (selector: string) => selector === '*' ? panes : [],
      }
      const webContents = contents([])
      const context = { document, location: { href: stable.url }, performance, clearTimeout,
        getComputedStyle: () => ({ overflowY: 'auto' }), setTimeout: (cb: () => void) => setTimeout(cb, 0) }
      webContents.executeJavaScript.mockImplementation(async script => runInNewContext(script, context))
      const source = await readStableLiveWebSource(webContents as never, {
        pageId: 'lesson', entryUrl: stable.url, finalUrl: stable.url, navigationGeneration: 1,
      }, 1, () => 1)
      expect(source.html).toBe(html)
      expect(writes).not.toHaveBeenCalled()
    },
  )

  it.each(['fonts', 'MathJax', 'long page'])('rejects incomplete %s in the actual readiness probe', async kind => {
    const waiting = new Promise(() => {})
    const scroll = {
      clientHeight: 100, scrollHeight: kind === 'long page' ? 2000 : 100, scrollTop: 17,
      querySelectorAll: () => [],
    }
    const webContents = contents([])
    webContents.executeJavaScript.mockImplementation(async script => runInNewContext(script, {
      document: { documentElement: { outerHTML: '<html/>' }, title: stable.title,
        fonts: { ready: kind === 'fonts' ? waiting : Promise.resolve() }, images: [],
        scrollingElement: scroll, querySelectorAll: () => [],
      },
      MathJax: { startup: { promise: kind === 'MathJax' ? waiting : Promise.resolve() } },
      location: { href: stable.url }, performance,
      setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay === 2500 ? 10 : 0),
      clearTimeout,
    }))
    await expect(readStableLiveWebSource(webContents as never, {
      pageId: 'a', entryUrl: stable.url, finalUrl: stable.url, navigationGeneration: 2,
    }, 2, () => 2)).rejects.toThrow(kind === 'fonts' ? '字体' : kind === 'MathJax' ? '公式' : '范围过大')
    expect(scroll.scrollTop).toBe(17)
  })
  it('rejects recycled rows in a bounded virtual list with more than 500 DOM nodes', async () => {
    const nodes = Array.from({ length: 650 }, (_, i) => ({ id: i }))
    const list = {
      clientHeight: 100, scrollHeight: 600, scrollTop: 0,
      get textContent() { return 'Virtual row window ' + this.scrollTop },
      querySelectorAll: () => nodes,
    }
    const webContents = contents([])
    webContents.executeJavaScript.mockImplementation(async script => runInNewContext(script, {
      document: { documentElement: { get outerHTML() { return '<html>' + list.textContent + '</html>' } },
        title: stable.title, images: [], scrollingElement: list, querySelectorAll: () => nodes,
        querySelector: (selector: string) => selector.startsWith('article') ? { textContent: 'Feed' } : { role: 'feed' } },
      location: { href: stable.url }, performance, clearTimeout,
      setTimeout: (cb: () => void) => setTimeout(cb, 0),
    }))
    await expect(readStableLiveWebSource(webContents as never, {
      pageId: 'a', entryUrl: stable.url, finalUrl: stable.url, navigationGeneration: 1,
    }, 1, () => 1)).rejects.toThrow('虚拟列表')
    expect(list.scrollTop).toBe(0)
  })
  it.each(['gallery', 'lazy'])('checks image identity through a 650-node %s using the production probe', async kind => {
    const url = 'https://gallery.example/'
    let position = 0
    let loaded = false
    const img = {
      localName: 'img',
      get currentSrc() {
        if (kind === 'gallery') return url + 'figure-' + position + '.png'
        return loaded ? url + 'figure.png' : url + 'placeholder.png'
      },
      getAttribute(key: string) {
        return key === 'src' ? this.currentSrc : key === 'data-src' && kind === 'lazy' ? 'figure.png' : null
      },
    }
    const nodes = [img, ...Array.from({ length: 649 }, (_, id) => ({ id }))]
    const list = {
      clientHeight: 100, scrollHeight: 600, get scrollTop() { return position },
      set scrollTop(top: number) { position = Math.min(500, top); if (top > 0) loaded = true },
      textContent: 'Gallery', querySelectorAll: () => [img],
    }
    const webContents = contents([])
    const snapshot = { ...rendered, html: '<html>Gallery</html>' }
    let probe: any
    webContents.executeJavaScript.mockImplementation(async script => {
      if (!script.includes('const scrollable')) return { ...snapshot, signature: probe.signature }
      probe = await runInNewContext(script, {
        document: { documentElement: { get outerHTML() { return '<html>Gallery<img src="' + img.currentSrc + '"></html>' } },
          title: stable.title, baseURI: url, images: [], scrollingElement: list, querySelectorAll: () => nodes },
        URL, location: { href: stable.url }, performance, clearTimeout,
        setTimeout: (cb: () => void) => setTimeout(cb, 0),
      })
      return probe
    })
    const run = readStableLiveWebSource(webContents as never, {
      pageId: 'gallery', entryUrl: stable.url, finalUrl: stable.url, navigationGeneration: 1,
    }, 1, () => 1)
    if (kind === 'gallery') await expect(run).rejects.toThrow('虚拟列表')
    else await expect(run).resolves.toMatchObject({ pageId: 'gallery' })
    expect(position).toBe(0)
  })
})
