import { WebSummaryTaskRegistry } from '../../electron/webSummaryTasks'
import { describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { prepareLiveWebSummary } from '../../electron/webSummaryCapture'
import { parseRenderedHtml } from '../../electron/htmlSummary'
import { setLiveWebNavigationGeneration } from '../../electron/liveWebSource'
import type { LiveWebSource } from '../types/webPreview'
const liveSource = (html: string): LiveWebSource => ({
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
      executeJavaScript,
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

  it('extracts blob images inside the page without exposing site state', async () => {
    const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#00ff00' } }).png().toBuffer()
    const executeJavaScript = vi.fn(async (script: string) => script.includes('document.documentElement') ? [] : png.toString('base64'))
    const contents = {
      isDestroyed: () => false,
      getURL: () => 'https://example.org/article',
      session: { fetch: vi.fn() },
      capturePage: vi.fn(),
      executeJavaScript,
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
      executeJavaScript: vi.fn(async () => []),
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
      executeJavaScript: vi.fn(),
    }
    setLiveWebNavigationGeneration(contents as any, 5)
    await expect(prepareLiveWebSummary(contents as any, 'summary-generation', liveSource(
      '<main><img src="https://example.org/private.png" alt="Private"></main>',
    ))).rejects.toThrow('网页已变化，请重试')
    expect(contents.executeJavaScript).not.toHaveBeenCalled()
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
      executeJavaScript: async () => [], session: { fetch: async () => response },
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
      getURL: () => 'https://example.org/article', isDestroyed: () => false, executeJavaScript: async () => [],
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
      getURL: () => 'https://example.org/article', isDestroyed: () => false, executeJavaScript: async () => [],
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
})
