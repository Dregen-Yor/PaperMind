import { WebSummaryTaskRegistry } from '../../electron/webSummaryTasks'
import { describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { prepareLiveWebSummary } from '../../electron/webSummaryCapture'
import { createWebAnalysis, parseRenderedHtml } from '../../electron/htmlSummary'
import { setLiveWebNavigationGeneration } from '../../electron/liveWebSource'
import type { LiveWebSnapshot } from '../../electron/liveWebSource'
const liveSource = (html: string): LiveWebSnapshot => ({
  pageId: 'page-1',
  entryUrl: 'https://example.org/article',
  finalUrl: 'https://example.org/article',
  title: 'Rendered article',
  readAt: 10,
  contentHash: 'a'.repeat(64),
  navigationGeneration: 4,
  html,
})

describe('rendered live webpage summary materials', () => {
  it('shares a clean analysis across turns and isolates summary assets and warnings', async () => {
    const analyze = createWebAnalysis()
    const source = liveSource('<main><h1>Why</h1><figure><img src="/a"><figcaption>Fig. 1: result</figcaption></figure></main>')
    const initial = analyze(source)
    const contents = { isDestroyed: () => false, getURL: () => source.finalUrl, mainFrame: { executeJavaScript: async () => [] },
      session: { fetch: async () => new Response(null, { status: 404 }) } }
    const summary = await prepareLiveWebSummary(contents as never, 'test', source, undefined, initial)
    expect(summary.input.document.warnings).toHaveLength(1)
    expect(initial.document.warnings).toEqual([])
    expect(summary.input.document.items).toEqual(initial.document.items)
    expect(analyze({ ...source, readAt: 20 })).toBe(initial)
    const changed = { ...source, contentHash: 'b'.repeat(64), html: '<p>New</p>' }
    expect(analyze(changed).document.items[0].text).toBe('New')
    expect(analyze({ ...changed, navigationGeneration: 6 })).not.toBe(analyze(changed))
    expect(analyze({ ...changed, finalUrl: 'https://example.org/new' })).not.toBe(analyze(changed))
  })

  it('skips in-flight downloads and prepares available images concurrently in document order', async () => {
    const source = liveSource('<main>Text<img src="/slow"><img src="/a"><img src="/b"></main>')
    const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff0000' } }).png().toBuffer()
    const first = Promise.withResolvers<Response>()
    const fetch = vi.fn(async (url: string) => url.endsWith('/a') ? first.promise : new Response(new Uint8Array(image)))
    const contents = {
      getURL: () => source.finalUrl, isDestroyed: () => false, session: { fetch },
      mainFrame: { executeJavaScript: async () => [{ pending: true }, {}, {}] },
    }
    const run = prepareLiveWebSummary(contents as never, 'pending', source)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://example.org/a', 'https://example.org/b'])
    first.resolve(new Response(new Uint8Array(image)))
    const result = await run
    expect(result.input.document.warnings.join()).toContain('原图仍在加载')
    expect(result.candidates.map(item => item.materialId)).toEqual(['picture-2'])
    expect(result.input.document.items.flatMap(item => item.images)).toHaveLength(2)
  })

  it('preserves formulas in figure captions, merged table cells and ambiguous labels', () => {
    const { document } = parseRenderedHtml(liveSource(`<article>
      <p>See Fig. 3.</p>
      <figure><img alt="Plot" src="/a"><figcaption>Fig. 3: <math><mi>x</mi></math></figcaption></figure>
      <figure><img src="/b"><figcaption>Fig. 3: Other</figcaption></figure>
      <table><tr><th rowspan="2">A</th><td>B</td></tr><tr><td>C</td></tr></table>
    </article>`))
    expect(document.items[0].relatedIds).toBeUndefined()
    expect(document.items[1]).toMatchObject({ caption: 'Fig. 3: [formula-1]', relatedIds: ['formula-1'] })
    expect(document.items[2]).toMatchObject({ kind: 'formula', formulaFormat: 'mathml' })
    expect(document.items.at(-1)?.table?.cells.at(-1)).toMatchObject({ row: 1, column: 1, text: 'C' })
  })

  it('keeps a shared figure caption once and links both images', () => {
    const { document } = parseRenderedHtml(liveSource(`<figure><img src="/left"><img src="/right">
      <figcaption>Comparison of both panels</figcaption></figure>`))
    expect(document.items).toHaveLength(3)
    expect(document.items[2]).toMatchObject({ text: 'Comparison of both panels', relatedIds: ['picture-1', 'picture-2'] })
  })

  it('binds captions to the nearest figure when the page contains nested figures', () => {
    const { document } = parseRenderedHtml(liveSource(`<figure><img src="/a"><figcaption>Outer</figcaption>
      <figure><img src="/b"><figcaption>Inner</figcaption></figure></figure>`))
    expect(document.items.map(item => item.caption)).toEqual(['Outer', 'Inner'])
  })

  it('prefers structural formulas and preserves table headers and body cells', () => {
    const source = liveSource(`<main>
      <math id="native"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>
      <span class="katex"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span>
      <mjx-container aria-label="y equals z"><svg></svg></mjx-container>
      <mjx-container data-papermind-rect='{"x":1,"y":2,"width":30,"height":20}'><svg></svg></mjx-container>
      <table><caption>Results</caption><thead><tr><th>Method</th><th>Score</th></tr></thead>
        <tbody><tr><td>A</td><td>95</td></tr></tbody></table>
    </main>`)
    const result = parseRenderedHtml(source)
    const formulas = result.document.items.filter(item => item.kind === 'formula')
    expect(formulas[0]).toMatchObject({ formulaFormat: 'mathml', text: expect.stringContaining('<mfrac>') })
    expect(formulas[1]).toMatchObject({ formulaFormat: 'latex', text: 'x^2' })
    expect(formulas[2]).toMatchObject({ formulaFormat: 'latex', text: 'y equals z' })
    expect(result.resources).toContainEqual(expect.objectContaining({ kind: 'capture' }))
    expect(result.document.items.find(item => item.kind === 'table')?.table).toMatchObject({
      numRows: 2,
      numCols: 2,
      cells: expect.arrayContaining([
        expect.objectContaining({ text: 'Method', columnHeader: true }),
        expect.objectContaining({ text: '95', row: 1, column: 1 }),
      ]),
    })
  })

  it('marks content that the top rendered DOM cannot faithfully include', () => {
    const result = parseRenderedHtml(liveSource(`<main><p>Body</p>
      <iframe src="https://other.example/frame"></iframe><video src="movie.mp4"></video>
      <div data-papermind-closed-shadow="true"></div><canvas width="100" height="50"></canvas>
    </main>`))
    expect(result.limitations.join('\n')).toContain('frame')
    expect(result.limitations.join('\n')).toContain('视频')
    expect(result.limitations.join('\n')).toContain('closed shadow root')
    expect(result.resources).toContainEqual(expect.objectContaining({ kind: 'canvas' }))
  })

  it('loads authenticated images through the current session and captures canvas pixels transiently', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff0000' } }).png().toBuffer()
    const fetch = vi.fn(async () => new Response(png.buffer.slice(
      png.byteOffset, png.byteOffset + png.byteLength,
    ) as ArrayBuffer, {
      status: 200, headers: { 'content-type': 'image/png', 'content-length': String(png.length) },
    }))
    const capturePage = vi.fn(async () => ({ toPNG: () => png }))
    const dom = new DOMParser().parseFromString('<main><p>Evidence</p><img src="fallback.png"><canvas></canvas></main>', 'text/html')
    const img = dom.querySelector('img')!
    Object.defineProperty(img, 'complete', { value: true })
    Object.defineProperty(img, 'currentSrc', { value: 'https://example.org/private/chart.png' })
    vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({ left: 2, top: 2, right: 7, bottom: 7 } as DOMRect)
    vi.spyOn(dom.querySelector('canvas')!, 'getBoundingClientRect').mockReturnValue({
      left: 10, top: 20, right: 110, bottom: 70,
    } as DOMRect)
    const executeJavaScript = vi.fn(async (script: string) =>
      Function('document', 'innerWidth', 'innerHeight', 'return ' + script.trim())(dom, 800, 600))
    const contents = {
      isDestroyed: () => false,
      getURL: () => 'https://example.org/article',
      session: { fetch },
      capturePage,
      mainFrame: { executeJavaScript },
    }
    const source = liveSource(`<main><p>Evidence</p>
      <img src="https://example.org/wrong-fallback.png" alt="Private chart">
      <canvas aria-label="Interactive plot" data-papermind-rect='{"x":10,"y":20,"width":100,"height":50}'></canvas>
    </main>`)
    const prepared = await prepareLiveWebSummary(contents as any, 'summary-1', source)

    expect(fetch).toHaveBeenCalledWith('https://example.org/private/chart.png', {
      credentials: 'include', redirect: 'follow', signal: expect.anything(),
    })
    expect(capturePage).toHaveBeenCalledWith({ x: 10, y: 20, width: 100, height: 50 })
    expect(prepared.candidates).toHaveLength(1)
    const images = prepared.input.document.items.flatMap(item => item.images)
    expect(images.map(image => image.assetId)).toEqual([prepared.candidates[0].id, prepared.candidates[0].id])
    expect(images.filter(image => image.data?.startsWith('data:image/png;base64,'))).toHaveLength(1)
    expect(JSON.stringify(prepared.input)).not.toContain('Cookie')
    expect(JSON.stringify(prepared.input)).not.toContain('session=')
  })

  it('reuses a loaded same-origin image without a second session request', async () => {
    const source = liveSource('<main>Text<img src="/cached.png"></main>')
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } }).png().toBuffer()
    const executeJavaScript = vi.fn(async (script: string) => script.includes('only-if-cached')
      ? png.toString('base64') : [{ loaded: true }])
    const contents = {
      getURL: () => source.finalUrl, isDestroyed: () => false, session: { fetch: vi.fn() },
      mainFrame: { executeJavaScript },
    }
    const result = await prepareLiveWebSummary(contents as never, 'cached', source)
    expect(contents.session.fetch).not.toHaveBeenCalled()
    expect(result.candidates).toHaveLength(1)
  })

  it('extracts blob images inside the page without exposing site state', async () => {
    const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#00ff00' } }).png().toBuffer()
    const executeJavaScript = vi.fn(async (script: string) => script.includes('document.documentElement') ? [] : png.toString('base64'))
    const contents = {
      isDestroyed: () => false,
      getURL: () => 'https://example.org/article',
      session: { fetch: vi.fn() },
      capturePage: vi.fn(),
      mainFrame: { executeJavaScript },
    }
    const prepared = await prepareLiveWebSummary(contents as any, 'summary-blob', liveSource(
      '<main><img src="blob:https://example.org/asset" alt="Blob chart"></main>',
    ))
    expect(prepared.candidates).toHaveLength(1)
    expect(executeJavaScript.mock.calls.some(([script]) => script.includes('fetch("blob:'))).toBe(true)
  })

  it('discards all candidates when navigation changes during resource capture', async () => {
    const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#ffffff' } }).png().toBuffer()
    let url = 'https://example.org/article'
    const contents = {
      isDestroyed: () => false,
      getURL: () => url,
      session: { fetch: vi.fn(async () => {
        url = 'https://example.org/other'
        return new Response(png.buffer.slice(
          png.byteOffset, png.byteOffset + png.byteLength,
        ) as ArrayBuffer, { status: 200, headers: { 'content-type': 'image/png' } })
      }) },
      capturePage: vi.fn(),
      mainFrame: { executeJavaScript: vi.fn(async () => []) },
    }
    await expect(prepareLiveWebSummary(contents as any, 'summary-race', liveSource(
      '<main><img src="https://example.org/private.png" alt="Private"></main>',
    ))).rejects.toThrow('网页已变化，请重试')
    expect(contents.capturePage).not.toHaveBeenCalled()
  })

  it('rejects a same-URL navigation generation mismatch before acquiring resources', async () => {
    const contents = {
      isDestroyed: () => false,
      getURL: () => 'https://example.org/article',
      session: { fetch: vi.fn() },
      capturePage: vi.fn(),
      mainFrame: { executeJavaScript: vi.fn() },
    }
    setLiveWebNavigationGeneration(contents as any, 5)
    await expect(prepareLiveWebSummary(contents as any, 'summary-generation', liveSource(
      '<main><img src="https://example.org/private.png" alt="Private"></main>',
    ))).rejects.toThrow('网页已变化，请重试')
    expect(contents.mainFrame.executeJavaScript).not.toHaveBeenCalled()
  })
  it('retains div/main prose and nested inline images with the document base URL', () => {
    const parsed = parseRenderedHtml(liveSource(`<head><base href="https://cdn.example.org/fig/"></head>
      <main>opening<div>ordinary prose <span>continues</span></div>
      <p>paragraph <a><em><img src="plot.png" alt="plot"></em></a></p>finish</main>`))
    const text = parsed.document.items.map(item => item.text).join(' ')
    for (const expected of ['opening', 'ordinary prose', 'continues', 'paragraph', 'finish']) expect(text).toContain(expected)
    expect(parsed.resources).toEqual([expect.objectContaining({ url: 'https://cdn.example.org/fig/plot.png', tag: 'img' })])
  })
  it('cancels a chunked response as soon as it exceeds 12 MiB without Content-Length', async () => {
    let chunks = 0
    let cancelled = false
    const response = new Response(new ReadableStream({
      pull(controller) {
        chunks++
        controller.enqueue(new Uint8Array(1024 * 1024))
      },
      cancel() { cancelled = true },
    }))
    const contents = {
      getURL: () => 'https://example.org/article', isDestroyed: () => false,
      mainFrame: { executeJavaScript: async () => [] }, session: { fetch: async () => response },
    }
    const result = await prepareLiveWebSummary(contents as any, 'bounded', liveSource('<main>body<img src="/stream"></main>'))
    expect(result.input.document.warnings.join(' ')).toContain('大小超出')
    expect(chunks).toBeLessThanOrEqual(14)
    expect(cancelled).toBe(true)
    expect(result.candidates).toEqual([])
  })

  it('aborts a stalled fetch during preparation and releases its owner before registration', async () => {
    const registry = new WebSummaryTaskRegistry()
    let signal!: AbortSignal
    const contents = {
      getURL: () => 'https://example.org/article', isDestroyed: () => false, mainFrame: { executeJavaScript: async () => [] },
      session: { fetch: vi.fn((_url, options) => new Promise((_resolve, reject) => {
        signal = options.signal
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })) },
    }
    const run = registry.prepare('stalled', 'page-1', owner => prepareLiveWebSummary(contents as any, 'stalled',
      liveSource('<main>body<img src="/stalled"></main>'), owner))
    await vi.waitFor(() => expect(contents.session.fetch).toHaveBeenCalledOnce())
    registry.cancelSummary('stalled')
    await expect(run).rejects.toThrow('取消')
    expect(signal.aborted).toBe(true)
    expect(registry.size).toBe(0)
  })
  it('uses a deadline to cancel a stalled chunk stream after response headers arrive', async () => {
    const clock = new AbortController()
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal)
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }))
    const contents = {
      getURL: () => 'https://example.org/article', isDestroyed: () => false, mainFrame: { executeJavaScript: async () => [] },
      session: { fetch: vi.fn(async () => response) },
    }
    try {
      const run = prepareLiveWebSummary(contents as any, 'timeout', liveSource('<p>body<img src="/slow"></p>'))
      await vi.waitFor(() => expect(response.body?.locked).toBe(true))
      expect(deadline).toHaveBeenCalledWith(30_000)
      clock.abort(new Error('capture deadline'))
      await expect(run).rejects.toThrow('capture deadline')
      expect(cancel).toHaveBeenCalledOnce()
    } finally { deadline.mockRestore() }
  })

  it('prefers explicit TeX and validated Parsoid metadata over raw MathML while qualifying alttext', () => {
    const parsed = parseRenderedHtml(liveSource(`<main>
      <p>Inline <math alttext="c\\in[1,5]"><semantics><mi>c</mi><annotation encoding="application/x-tex"></annotation><annotation encoding="application/x-tex">c \\in [1, 5]</annotation></semantics></math>.</p>
      <span typeof="mw:Extension/math" data-mw='{"name":"math","body":{"extsrc":"{\\\\displaystyle E=mc^2}"}}'>
        <math><mi>E</mi></math>
        <img class="mwe-math-fallback-image-inline" src="/fallback.svg" alt="E=mc^2">
      </span>
      <math data-mw="{broken json" alttext="a + b = c"><mi>a</mi></math>
      <math alttext="fraction with numerator a and denominator b"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>
      <span class="MathJax" alttext="x^2"><script type="math/tex">\\sum_{i=1}^n x_i</script></span>
    </main>`))
    const formulas = parsed.document.items.filter(item => item.kind === 'formula')
    expect(formulas).toHaveLength(5)
    expect(formulas[0]).toMatchObject({ formulaFormat: 'latex', text: 'c \\in [1, 5]' })
    expect(formulas[1]).toMatchObject({ formulaFormat: 'latex', text: '{\\displaystyle E=mc^2}' })
    expect(formulas[2]).toMatchObject({ formulaFormat: 'latex', text: 'a + b = c' })
    expect(formulas[3]).toMatchObject({ formulaFormat: 'mathml', text: expect.stringContaining('<mfrac>') })
    expect(formulas[4]).toMatchObject({ formulaFormat: 'latex', text: '\\sum_{i=1}^n x_i' })
    // Parsoid wrapper deduplicates its fallback image.
    expect(parsed.document.items.filter(item => item.kind === 'picture')).toHaveLength(0)
    expect(parsed.resources).toEqual([])
  })

  it('captures SVG object figures without fetching SVG bytes and binds nested subfigure captions', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#336699' } }).png().toBuffer()
    const source = liveSource(`<main>
      <figure id="outer">
        <div class="ltx_flex_figure">
          <figure id="p1"><object type="image/svg+xml; charset=utf-8" data="fig4.svg">fallback text</object><figcaption>Figure 4: First panel</figcaption></figure>
          <figure id="p2"><object type="image/svg+xml" data="fig5.svg"></object><figcaption>Figure 5: Second panel</figcaption></figure>
        </div>
        <figcaption>Overall comparison across both panels</figcaption>
      </figure>
      <object type="application/pdf" data="doc.pdf">ignored pdf</object>
      <object type="image/svg+xml" data="">empty data</object>
    </main>`)
    const parsed = parseRenderedHtml(source)
    const pictures = parsed.document.items.filter(item => item.kind === 'picture')
    expect(pictures).toHaveLength(2)
    expect(pictures.map(item => item.caption)).toEqual(['Figure 4: First panel', 'Figure 5: Second panel'])
    expect(parsed.resources).toEqual([
      expect.objectContaining({ materialId: 'picture-1', kind: 'capture', tag: 'object' }),
      expect.objectContaining({ materialId: 'picture-2', kind: 'capture', tag: 'object' }),
    ])
    const shared = parsed.document.items.find(item => item.text === 'Overall comparison across both panels')
    expect(shared?.relatedIds).toEqual(['picture-1', 'picture-2'])
    expect(parsed.document.items.map(item => item.text).join(' ')).not.toMatch(/fallback text|ignored pdf|empty data/)

    const fetch = vi.fn()
    const capturePage = vi.fn(async () => ({ toPNG: () => png }))
    const contents = {
      isDestroyed: () => false,
      getURL: () => source.finalUrl,
      session: { fetch },
      capturePage,
      // Even if a malicious or unexpected page script yields currentSrc on an object, keep capture-only behavior.
      mainFrame: { executeJavaScript: vi.fn(async () => [
        { rect: { x: 0, y: 0, width: 20, height: 10 }, currentSrc: 'https://evil.example/a.svg' },
        { rect: undefined },
      ]) },
    }
    const prepared = await prepareLiveWebSummary(contents as any, 'svg-obj', source)
    expect(fetch).not.toHaveBeenCalled()
    expect(capturePage).toHaveBeenCalledOnce()
    expect(prepared.candidates).toHaveLength(1)
    expect(prepared.input.document.warnings.join(' ')).toContain('不在当前可见区域')
  })

  it('aggregates inline runs across definition lists and leaf divs while preserving nested structure and background images', () => {
    const parsed = parseRenderedHtml(liveSource(`<main>
      <dl>
        <dt><em><span>class</span></em> <span>torch.nn.</span><span>MultiheadAttention</span>(<span>embed_dim</span>)</dt>
        <dd>
          Summary <code>note</code> with <math alttext="d_k"><mi>d</mi></math>.
          <p>Detailed paragraph.</p>
          <ul><li>Option A<ul><li>Sub-option A1</li></ul></li></ul>
        </dd>
      </dl>
      <div class="img-caption" style="background-image:url('/bg.png')">Multiplying <code>x1</code> by <code>WQ</code></div>
      <p><math alttext="y = W x"><mi>y</mi></math></p>
    </main>`))
    const texts = parsed.document.items.filter(item => item.kind === 'text').map(item => item.text)
    expect(texts).toEqual([
      'class torch.nn.MultiheadAttention(embed_dim)',
      'Summary note with [formula-1].',
      'Detailed paragraph.',
      '- Option A',
      '- Sub-option A1',
      'Multiplying x1 by WQ',
    ])
    expect(parsed.resources).toContainEqual(expect.objectContaining({ url: 'https://example.org/bg.png', tag: 'div' }))
    expect(parsed.document.items.filter(item => item.kind === 'formula').map(item => item.text)).toEqual(['d_k', 'y = W x'])
    expect(parsed.locations).toHaveLength(parsed.document.items.length)
  })

  it('unwraps equation and presentation tables while keeping real data tables and filtering page chrome', () => {
    const parsed = parseRenderedHtml(liveSource(`<body>
      <dialog><h5>Hidden modal</h5><p>Do not include</p></dialog>
      <header class="site-header"><a href="/why">Why HTML?</a></header>
      <article>
        <header><h1>Paper Title</h1></header>
        <div class="mw-portlet-lang"><ul><li>Afrikaans</li><li>Arabic</li></ul></div>
        <div role="toolbar"><button>Edit</button><span>Toolbar text</span></div>
        <h2>Method <span class="mw-editsection">[edit]</span></h2>
        <p>See Eq. (1) and Table 1.</p>
        <table id="S3.E1" class="ltx_equation ltx_eqn_table">
          <tr><td></td><td><math><semantics><mi>L</mi><annotation encoding="application/x-tex">L = -\\log p</annotation></semantics></math></td><td></td><td>(1)</td></tr>
        </table>
        <table role="presentation"><tr><td><p>Notice text inside presentation table</p></td></tr></table>
        <table><caption>Table 1: Scores</caption><tr><th>Model</th><th>Acc</th></tr><tr><td>A</td><td>91.2</td></tr></table>
      </article>
    </body>`))
    expect(parsed.document.items.filter(item => item.kind === 'heading').map(item => item.text)).toEqual(['Paper Title', 'Method'])
    const eq = parsed.document.items.find(item => item.kind === 'formula')
    expect(eq).toMatchObject({ formulaFormat: 'latex', text: 'L = -\\log p', caption: 'Eq. 1', anchor: 'S3.E1' })
    const tables = parsed.document.items.filter(item => item.kind === 'table')
    expect(tables).toHaveLength(1)
    expect(tables[0].caption).toBe('Table 1: Scores')
    const refParagraph = parsed.document.items.find(item => item.text === 'See Eq. (1) and Table 1.')
    expect(refParagraph?.relatedIds).toEqual(expect.arrayContaining([eq!.id, tables[0].id]))
    const fullText = parsed.document.items.map(item => item.text).join(' ')
    expect(fullText).toContain('Notice text inside presentation table')
    expect(fullText).not.toMatch(/Hidden modal|Do not include|Why HTML\?|Afrikaans|Toolbar text|\[edit\]/)
  })

  it('never fetches hidden/excluded images or descends into SVG object fallback landmarks', async () => {
    const fetch = vi.fn()
    const source = liveSource(`<body>
      <p>Actual article</p>
      <p><img hidden data-src="/hidden.png"></p>
      <p><object type="application/pdf" data="/x.pdf"><img src="/pdf-fallback.png"></object></p>
      <object type="image/svg+xml" data="/diagram.svg">
        <div role="main"><img data-src="/fallback-svg-img.png"><p>Fallback main</p></div>
      </object>
    </body>`)
    const parsed = parseRenderedHtml(source)
    expect(parsed.document.items.map(item => item.text)).toContain('Actual article')
    expect(parsed.document.items.map(item => item.text).join(' ')).not.toContain('Fallback main')
    expect(parsed.resources).toEqual([expect.objectContaining({ kind: 'capture', tag: 'object' })])
    const contents = {
      isDestroyed: () => false, getURL: () => source.finalUrl, session: { fetch },
      capturePage: vi.fn(), mainFrame: { executeJavaScript: vi.fn(async () => [{}]) },
    }
    await prepareLiveWebSummary(contents as any, 'isolated', source)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps mathematical grids, hidden assistive MathML, inline background images, and distinct span citation locations', () => {
    const parsed = parseRenderedHtml(liveSource(`<main>
      <table><tr><td><math><mi>a</mi></math></td><td><math><mi>b</mi></math></td></tr><tr><td><math><mi>c</mi></math></td><td><math><mi>d</mi></math></td></tr></table>
      <table><tr><td><math><mi>x</mi></math></td></tr><tr><td>(2)</td></tr></table>
      <math alttext="x-axis length"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>
      <mjx-container><mjx-assistive-mml aria-hidden="true"><math><mi>z</mi></math></mjx-assistive-mml></mjx-container>
      <span style="background-image:url('/inline-bg.png')"></span>
      <dt><table><tr><td>Direct table in dt</td></tr></table></dt>
      <div><span id="a">First passage</span><p>Middle passage</p><span id="b">Last passage</span></div>
    </main>`))
    // 2x2 formula grid, number-only-row table, and direct table inside <dt> all survive as tables.
    expect(parsed.document.items.filter(item => item.kind === 'table')).toHaveLength(3)
    const formulas = parsed.document.items.filter(item => item.kind === 'formula')
    // Descriptive "x-axis length" keeps MathML; aria-hidden assistive MathML survives as MathML.
    expect(formulas.some(f => f.formulaFormat === 'mathml' && f.text.includes('<mfrac>'))).toBe(true)
    expect(formulas.some(f => f.formulaFormat === 'mathml' && f.text.includes('<mi>z</mi>'))).toBe(true)
    expect(parsed.resources).toContainEqual(expect.objectContaining({ url: 'https://example.org/inline-bg.png', tag: 'span' }))
    // Distinct inline spans split by <p> keep distinct element locations and anchors.
    const firstIdx = parsed.document.items.findIndex(item => item.text === 'First passage')
    const lastIdx = parsed.document.items.findIndex(item => item.text === 'Last passage')
    expect(parsed.document.items[firstIdx].anchor).toBe('a')
    expect(parsed.document.items[lastIdx].anchor).toBe('b')
    expect(parsed.locations[firstIdx]).toMatchObject({ tag: 'span' })
    expect(parsed.locations[lastIdx]).toMatchObject({ tag: 'span' })
    expect(parsed.locations[firstIdx].path).not.toEqual(parsed.locations[lastIdx].path)
  })

  it('ignores unused CSS custom properties, var() fallbacks, and inactive live backgrounds, prunes hidden MathML, and preserves role="main" headers', async () => {
    const source = liveSource(`<body>
      <header class="site-header"><a href="/nav">Site Chrome</a></header>
      <div role="main">
        <header><h1>Article Title Inside Role Main</h1></header>
        <p><span style="--background-image:url(/unused.png)">Custom prop text</span></p>
        <p><span style="--image:none; background-image:var(--image, url(/unused-var.png))">Var fallback text</span></p>
        <p><span style="background-image:url('/overridden.png'); background-image: none">Overridden bg</span></p>
        <p><span style="/* background-image:url(/commented.png) */ color: red">Commented bg</span></p>
        <p><span style="background-image:url('/real.png')">Real bg</span></p>
        <mjx-container>
          <script type="math/tex" hidden>\\text{hidden-script}</script>
          <object data="/fallback.bin"><script type="math/tex">\\text{object-fallback}</script></object>
          <math hidden data-latex="hidden-math"></math>
          <mjx-assistive-mml aria-hidden="true"><math><mi>w</mi><mtext hidden>Hidden fallback</mtext></math></mjx-assistive-mml>
        </mjx-container>
      </div>
    </body>`)
    const parsed = parseRenderedHtml(source)
    expect(parsed.document.items.filter(item => item.kind === 'heading').map(item => item.text)).toEqual(['Article Title Inside Role Main'])
    expect(parsed.document.items.map(item => item.text).join(' ')).not.toContain('Site Chrome')
    expect(parsed.resources).toEqual([
      expect.objectContaining({ url: 'https://example.org/real.png', tag: 'span', fromCssBackground: true }),
    ])
    const formulas = parsed.document.items.filter(item => item.kind === 'formula')
    expect(formulas).toHaveLength(1)
    expect(formulas[0]).toMatchObject({ formulaFormat: 'mathml' })
    expect(formulas[0].text).toContain('<mi>w</mi>')
    expect(formulas[0].text).not.toMatch(/hidden-script|object-fallback|hidden-math|Hidden fallback/)

    // P1-3: Missing live binding or inactive computed backgroundImage must issue ZERO session fetches.
    const fetch = vi.fn()
    const contents = {
      isDestroyed: () => false,
      getURL: () => source.finalUrl,
      session: { fetch },
      capturePage: vi.fn(),
      mainFrame: { executeJavaScript: vi.fn(async () => [{ matched: true, computedBackgroundUrls: [] }]) },
    }
    const prepared = await prepareLiveWebSummary(contents as any, 'css-bg-inactive', source)
    expect(fetch).not.toHaveBeenCalled()
    expect(prepared.candidates).toEqual([])
  })
})
