// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { examplePaper } from '../pdfAnalysisFixture'
import { runPdfSummarySpeed } from '../pdfSummarySpeedRun'
import { QUICK_PROMPT_VERSION } from '../../../src/utils/pdfQuickSummary'

let dir: string, args: string[]
const fetcher = vi.fn<typeof fetch>()
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'paper-speed-'))
  args = ['--pdf', join(dir, 'private.pdf'), '--title', 'private-title', '--mode']
  writeFileSync(args[1], examplePaper())
  vi.stubGlobal('fetch', fetcher.mockReset())
  vi.stubEnv('BENCH_LLM_API_KEY', 'fixture-only')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it.each(['baseline', 'parallel'])('plans %s offline even with a configured key', async mode => {
  const original = window.db
  const meta = await runPdfSummarySpeed([...args, mode])
  expect(fetcher).not.toHaveBeenCalled()
  expect(window.db).toBe(original)
  expect(meta).toMatchObject({ live: false, mode, sourceSha256: createHash('sha256').update(examplePaper()).digest('hex'),
    pageCount: 2, requestsSent: 0, objects: { figure: 1, table: 0, formula: 0 } })
  expect(meta.textBytes).toBeGreaterThan(20)
  expect(meta.imageBytes).toBeGreaterThan(0)
  expect([...new Set(meta.pageGroups.flat())].sort()).toEqual([1, 2])
  expect(JSON.stringify(meta)).not.toMatch(/private|fixture-only|data:image|We compare|Discussion/)
}, 15_000)

it('counts only planned excerpts and image regions in quick mode and publishes the same crops', async () => {
  // Keep the fixture's stream lengths and xref offsets intact.
  const paper = Buffer.from(examplePaper()).toString()
    .replace('Comparison of two groups.', value => 'Architecture of groups.'.padEnd(value.length))
    .replace('We compare both groups in Fig. 1.', value => 'Fig. 1 depicts Eq. (2).'.padEnd(value.length))
    .replace('This page contains no illustrations.', value => 'y = Vx + Wz + Ax + By    (2)'.padEnd(value.length))
  writeFileSync(args[1], paper)
  const plan = await runPdfSummarySpeed([...args, 'quick'])
  expect(fetcher).not.toHaveBeenCalled()
  expect(plan).toMatchObject({ mode: 'quick', live: false, promptVersion: QUICK_PROMPT_VERSION,
    plannedRequests: 1, requestsSent: 0, pageGroups: [[]], textPageGroups: [[1, 2]],
    quick: { groups: [{ id: 'F1', formulas: ['E1'] }], scanPages: [],
      crops: [{ id: 'F1', page: 1 }, { id: 'E1', page: 2 }] } })
  fetcher.mockResolvedValueOnce(Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ overview: 'private result',
      motivation: 'private problem', methodTitle: 'private heading', approach: 'private method',
      evidenceTitle: 'private test', setup: 'private setup', evidence: 'private evidence',
      takeawayTitle: 'private conclusion', takeaway: 'private limits',
      F1: { section: 'method', reading: 'private reading', explanation: 'private description' },
      E1: { latex: 'y=Vx+Wz+Ax+By', intuition: 'private interpretation' } }) } }],
  }))
  const meta = await runPdfSummarySpeed([...args, 'quick', '--live'])
  expect(fetcher).toHaveBeenCalledOnce()
  const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body))
  expect(body.thinking).toEqual({ type: 'disabled' })
  const [context, , visual, , formula] = body.messages[1].content
  const excerpts = JSON.parse(context.text).excerpts as Array<{ text: string }>
  const excerptBytes = excerpts.reduce((n, item) => n + Buffer.byteLength(item.text), 0)
  const images = [visual, formula].map(part => Buffer.from(part.image_url.url.split(',')[1], 'base64'))
  expect(meta).toMatchObject({ requestsSent: 1, plannedTextBytes: excerptBytes,
    plannedImageBytes: images[0].length + images[1].length, quick: { excerptBytes },
    images: [{ id: 'F1', sha256: createHash('sha256').update(images[0]).digest('hex') }],
    sources: [{ id: 'F1' }, { id: 'E1' }], unreferenced: [], missingInlineImages: [], math: { display: 1 } })
  expect(plan.plannedImageBytes).toBe(meta.plannedImageBytes)
  expect(plan.plannedTextBytes).toBe(meta.plannedTextBytes)
  expect(JSON.stringify([plan, meta])).not.toMatch(/private|fixture-only|data:image|Architecture|Discussion|Vx/)
}, 15_000)

it('separates a text-only quick plan from the whole-page fallback for scans', async () => {
  const ordinary = await runPdfSummarySpeed([...args, 'quick'])
  expect(ordinary).toMatchObject({ quick: { crops: [{ id: 'F1', page: 1 }], scanPages: [] } })
  // Use an explicitly excluded caption for the text-only case, preserving PDF offsets.
  writeFileSync(args[1], Buffer.from(examplePaper()).toString()
    .replace('Comparison of two groups.', value => 'Prior work.'.padEnd(value.length)))
  const text = await runPdfSummarySpeed([...args, 'quick'])
  expect(text).toMatchObject({ plannedImageBytes: 0, pageGroups: [[]], quick: { crops: [], scanPages: [] } })
  writeFileSync(args[1], Buffer.from(examplePaper()).toString().replace(/\([^)]*\) Tj/g, value => ' '.repeat(value.length)))
  const scan = await runPdfSummarySpeed([...args, 'quick'])
  expect(scan).toMatchObject({ plannedTextBytes: 0, textPageGroups: [[]], pageGroups: [[1, 2]],
    quick: { crops: [], scanPages: [1, 2], excerptBytes: 0 } })
  expect(scan.plannedImageBytes).toBe(scan.imageBytes)
  expect(fetcher).not.toHaveBeenCalled()
}, 15_000)

it('runs the real baseline and crop renderer, whitelists metrics, writes only opt-in visible Markdown and refuses overwrite', async () => {
  const out = join(dir, 'new.json')
  const command = [...args, 'baseline', '--live', '--out', out]
  fetcher.mockResolvedValueOnce(Response.json({
    choices: [{ finish_reason: 'length', message: {
      content: 'Visible text\n\n![图 1](figure:F1)\n\n[公式 2](formula:E9)', reasoning_content: 'hidden-thinking',
    } }],
    usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17, completion_tokens_details: { reasoning_tokens: 2 },
      details: 'private-value', bySection: [{ elapsedMs: 5, raw: 'private-value' }] },
  }))
  const meta = await runPdfSummarySpeed(command)
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, request] = fetcher.mock.calls[0]
  expect(url).toBe('https://api.deepseek.com/chat/completions')
  const body = JSON.parse(String(request?.body))
  expect(body).toMatchObject({ model: 'deepseek-flash', temperature: 0.7 })
  expect(body).not.toHaveProperty('max_tokens')
  expect(meta).toMatchObject({ requestsSent: 1, truncated: true, unavailable: 1, usage: { total_tokens: 17, reasoning_tokens: 2 },
    images: [{ id: 'F1', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }],
    sources: [{ id: 'F1', page: 1, box: { width: expect.any(Number) } }], unreferenced: [] })
  expect(JSON.stringify(meta)).not.toMatch(/Visible text|hidden-thinking|private|fixture-only|data:image/)
  const saved = readFileSync(out, 'utf8')
  expect(JSON.parse(saved).markdown).toMatch(/Visible text[\s\S]*asset:[a-f0-9]{64}/)
  expect(saved).not.toMatch(/hidden-thinking|private|fixture-only|data:image/)
  if (process.platform !== 'win32') expect(statSync(out).mode & 0o777).toBe(0o600)
  await expect(runPdfSummarySpeed(command)).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledOnce()
  expect(readFileSync(out, 'utf8')).toEqual(saved)
}, 15_000)

it('never retries a failed provider request or accepts a key on the command line', async () => {
  await expect(runPdfSummarySpeed([...args, 'baseline', '--key', 'do-not-echo'])).rejects.toThrow()
  vi.stubEnv('BENCH_LLM_API_KEY', '')
  await expect(runPdfSummarySpeed([...args, 'baseline', '--live'])).rejects.toThrow(/BENCH_LLM_API_KEY/)
  expect(fetcher).not.toHaveBeenCalled()
  vi.stubEnv('BENCH_LLM_API_KEY', 'fixture-only')
  fetcher.mockResolvedValueOnce(new Response('private-value', { status: 429 }))
  await expect(runPdfSummarySpeed([...args, 'baseline', '--live'])).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledOnce()
})

it('accounts for repeated text and all parallel page images, then checks the combined references', async () => {
  fetcher.mockImplementation(async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: 'Visible text.' } }],
    usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
  }))
  const report = await runPdfSummarySpeed([...args, 'parallel', '--live'])
  expect(report).toMatchObject({ live: true, requestsSent: 3, plannedRequests: 3,
    usage: { total_tokens: 72 }, truncated: false, images: [{ id: 'F1' }], sources: [{ page: 1 }] })
  expect(report.plannedTextBytes).toBeGreaterThan(report.textBytes)
  expect(report.plannedImageBytes).toBe(report.imageBytes)
  const pages = fetcher.mock.calls.map(([, init]) => {
    const parts = JSON.parse(String(init?.body)).messages[1].content
    return parts.filter((part: { type: string }) => part.type === 'image_url').length
  })
  expect(report.pageGroups.map(group => group.length)).toEqual(pages)
})

it('never persists a response containing the credential', async () => {
  const out = join(dir, 'invalid.json')
  fetcher.mockResolvedValueOnce(Response.json({
    choices: [{ finish_reason: 'stop', message: { content: 'unexpected fixture-only' } }],
  }))
  await expect(runPdfSummarySpeed([...args, 'baseline', '--live', '--out', out])).rejects.toThrow()
  expect(() => readFileSync(out)).toThrow()
})

it('distinguishes omitted objects from a broken source link without calling them a quality score', async () => {
  fetcher.mockResolvedValueOnce(Response.json({
    choices: [{ finish_reason: 'stop', message: { content: 'Summary without citations.' } }],
  }))
  expect(await runPdfSummarySpeed([...args, 'baseline', '--live'])).toMatchObject({
    sources: [], images: [], unreferenced: ['F1'], unavailable: 0,
  })
})

it('distinguishes links from embedded images and actual math from code and references', async () => {
  fetcher.mockResolvedValueOnce(Response.json({
    choices: [{ finish_reason: 'stop', message: {
      content: '[图 1](figure:F1) 和 [图 1](figure:F1) 的 $x$\n\n$$x=y$$\n\n`$z$`',
    } }],
  }))
  expect(await runPdfSummarySpeed([...args, 'baseline', '--live'])).toMatchObject({
    images: [], missingInlineImages: ['F1'], unreferenced: [], duplicateSources: ['F1'],
    math: { inline: 1, display: 1 },
  })
})

it('prints machine-readable metadata on stdout and no private arguments on failure', () => {
  const cli = (...params: string[]) => spawnSync(process.execPath,
    ['--import', 'tsx', 'bench/src/pdfSummarySpeedCli.ts', ...params],
    { encoding: 'utf8', timeout: 25_000, env: { ...process.env, BENCH_LLM_API_KEY: '' } })
  const ok = cli(...args, 'baseline')
  expect(ok.status, ok.stderr).toBe(0)
  expect(JSON.parse(ok.stdout)).toMatchObject({ pageCount: 2, live: false, requestsSent: 0 })
  const quick = cli(...args, 'quick')
  expect(quick.status, quick.stderr).toBe(0)
  expect(JSON.parse(quick.stdout)).toMatchObject({ pageCount: 2, live: false, requestsSent: 0, mode: 'quick' })
  const bad = cli(...args, 'private-argument')
  expect(bad.status).not.toBe(0)
  expect(ok.stdout + ok.stderr + quick.stdout + quick.stderr + bad.stderr + bad.stdout).not.toMatch(/private|fixture-only|We compare|data:image/)
}, 30_000)
