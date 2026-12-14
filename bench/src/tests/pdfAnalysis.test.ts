// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { PdfObject } from '../../../src/types/pdfAnalysis'
import { exampleLabels } from '../pdfAnalysisFixture'
import { evaluatePdf, validateLabels } from '../pdfAnalysisMetrics'

it('keeps direct page references and invalid crop fallbacks out of successful E0 crops', () => {
  const labels = exampleLabels('sample')
  const targets = labels.pages[0].targets
  targets.push({ ...targets[0], crop: [70, 118, 80, 120] }, { ...targets[0], crop: 'page' })
  const { e0 } = evaluatePdf(labels, [])
  expect(e0.original).toMatchObject({ displayed: 3, wholePages: 2, passed: 0, polluted: 3 })
  expect(e0.noFallback).toMatchObject({ displayed: 2, wholePages: 1, passed: 0, polluted: 2 })
  expect(e0.neither).toMatchObject({ displayed: 2, wholePages: 1, passed: 1, success: 1 / 3 })
})

it('penalizes missing targets, partial crops, duplicate proposals and negative-page detections', () => {
  const labels = exampleLabels('sample')
  const { box } = labels.pages[0].targets[0]
  const hit: PdfObject = { id: 'F1', box, page: 0, kind: 'figure', availability: 'inline', memberIds: [], reasons: [] }
  expect(evaluatePdf(labels, [{ ...hit, availability: 'location-only' }]).e1).toMatchObject({ precision: null, recall: 0 })
  expect(evaluatePdf(labels, [hit, { ...hit, id: 'F2' }, { ...hit, id: 'F3', page: 1 }]).e1)
    .toMatchObject({ expected: 1, detected: 3, precision: 1 / 3, cleanRecall: 1, negativePageError: 1 })
  expect(evaluatePdf(labels, [{ ...hit, box: { ...box, height: 0.14 } }]).e1)
    .toMatchObject({ matched: 1, incomplete: 1, cleanRecall: 0 })
})

it('rejects unrelated, duplicate or out-of-bounds annotations', () => {
  const labels = exampleLabels('sample')
  expect(() => validateLabels(labels, 'other', 2)).toThrow('sourceSha256')
  expect(() => validateLabels(labels, 'sample', 1)).toThrow('页码')
  labels.pages[0].targets[0].box.x = 1.1
  expect(() => validateLabels(labels, 'sample', 2)).toThrow('目标')
  labels.pages[0].targets[0].box.x = 0.08
  labels.pages.push(labels.pages[0])
  expect(() => validateLabels(labels, 'sample', 2)).toThrow('重复')
})

it('runs actual PDF.js extraction and semantic grouping offline and only embeds page images on request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-analysis-'))
  try {
    const html = join(dir, 'overlay.html')
    const run = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'bench/src/pdfAnalysisCli.ts', '--smoke', '--html', html],
      { encoding: 'utf8', timeout: 30_000 })
    expect(run.status, run.stderr).toBe(0)
    const report = JSON.parse(run.stdout)
    expect(report.synthetic).toBe(true)
    expect(report.pages[0].counts).toMatchObject({ image: 2, path: 1 })
    expect(report.metrics.e0.original.polluted).toBe(1)
    expect(report.metrics.e0.noPadding.passed).toBe(1)
    expect(report.metrics.e1).toMatchObject({ expected: 1, matched: 1, passed: 1, negatives: 1, falsePages: 0 })
    expect(run.stdout).not.toMatch(/data:image|Independent text/)
    const overlay = readFileSync(html, 'utf8')
    expect(overlay).toContain('data:image/jpeg;base64,')
    expect(overlay).toContain('<rect class="padded"')
    expect(overlay).not.toContain('<script')
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}, 35_000)
