import { describe, expect, it } from 'vitest'
import { dedupeSourceRefs, normalizeSourceList, isJumpable, sourceRouteQuery, sourceFromRouteQuery } from '../utils/sourceRef'

describe('dedupeSourceRefs', () => {
  const abstract = { label: 'Abstract · 第 1 页', documentId: 'p1', startPage: 0, endPage: 0 }
  const region = { x: 0.1, y: 0.2, width: 0.4, height: 0.08 }

  it('preserves the first source and keeps distinct documents and page ranges in order', () => {
    const otherDocument = { ...abstract, documentId: 'p2' }
    const otherPage = { ...abstract, startPage: 1, endPage: 1 }
    const otherRange = { ...abstract, endPage: 2 }
    const duplicate = { ...abstract, label: '  ＡＢＳＴＲＡＣＴ\t· 第 1 页 ' }
    expect(dedupeSourceRefs([abstract, otherDocument, otherPage, duplicate, otherRange]))
      .toEqual([abstract, otherDocument, otherPage, otherRange])
  })

  it('keeps distinct quotes and regions on one page while collapsing equivalent evidence', () => {
    const first = { ...abstract, quote: '1.23% accuracy.', region }
    const otherQuote = { ...first, quote: '12.3% accuracy.' }
    const otherRegion = { ...first, region: { ...region, y: 0.5 } }
    const duplicate = {
      ...first,
      label: '  ＡＢＳＴＲＡＣＴ\t· 第 1 页 ',
      quote: ' １.２３％  ACCURACY. ',
      region: { width: 0.4, height: 0.08, y: 0.2, x: 0.1 },
    }
    expect(dedupeSourceRefs([first, otherQuote, otherRegion, duplicate]))
      .toEqual([first, otherQuote, otherRegion])
  })

  it.each([{ quote: 'The abstract' }, { region }])('upgrades page-only and legacy copies to %o in place', evidence => {
    const legacy = { label: abstract.label }
    const intro = { label: 'Introduction', documentId: 'p1', startPage: 1 }
    const page = { label: '  ＡＢＳＴＲＡＣＴ\t· 第 1 页 ', documentId: 'p1', startPage: 0 }
    const precise = { ...abstract, ...evidence }
    expect(dedupeSourceRefs([legacy, intro, page, precise])).toEqual([precise, intro])
    expect(dedupeSourceRefs([precise, page, legacy])).toEqual([precise])
  })

  it('uses existing evidence to resolve legacy references without guessing between quotes', () => {
    const legacy = { label: abstract.label }
    const first = { ...abstract, quote: 'A' }
    const second = { ...abstract, quote: 'B' }
    expect(dedupeSourceRefs([{ ...legacy, quote: 'B' }, first, second])).toEqual([second, first])
    expect(dedupeSourceRefs([legacy, abstract, first, second])).toEqual([legacy, first, second])
  })

  it('fills missing jump fields from the only page without discarding legacy evidence', () => {
    const legacy = { label: 'abstract · 第 1 页', quote: 'The abstract', region }
    const precise = { ...abstract, quote: legacy.quote, region }
    expect(normalizeSourceList([abstract, legacy])).toEqual([precise])
    expect(normalizeSourceList([legacy, abstract])).toEqual([precise])
    const otherDocument = { ...abstract, documentId: 'p2' }
    expect(normalizeSourceList([legacy, abstract, otherDocument])).toEqual([legacy, abstract, otherDocument])
  })

  it('does not attach a legacy quote to an unrelated region on the same page', () => {
    const legacy = { label: abstract.label, quote: 'The abstract' }
    const located = { ...abstract, region }
    expect(dedupeSourceRefs([legacy, located])).toEqual([{ ...abstract, quote: legacy.quote }, located])
  })

  it('uses the jumpable source at the position of a matching incomplete source', () => {
    const legacy = { label: abstract.label, documentId: abstract.documentId }
    const intro = { label: 'Introduction · 第 2 页', documentId: 'p1', startPage: 1, endPage: 1 }
    const jumpable = { ...abstract, quote: 'The abstract' }
    expect(dedupeSourceRefs([legacy, intro, jumpable, { label: abstract.label }])).toEqual([jumpable, intro])
  })

  it('keeps an incomplete source when there is more than one compatible destination', () => {
    const legacy = { label: abstract.label }
    const otherDocument = { ...abstract, documentId: 'p2' }
    expect(dedupeSourceRefs([legacy, abstract, otherDocument, legacy])).toEqual([legacy, abstract, otherDocument])
  })
})

describe('来源归一（#1）', () => {
  it('跨论文跳转保留句子与区域定位，并拒绝无效坐标', () => {
    const ref = { label: 'p2', documentId: 'paper:1', startPage: 1, endPage: 1,
      region: { x: 0.1, y: 0.2, width: 0.4, height: 0.08 }, quote: 'A measured score of 74.7' }
    const query = sourceRouteQuery(ref)
    expect(query).toEqual({ page: '2', region: '0.1,0.2,0.4,0.08', quote: 'A measured score of 74.7' })
    expect(sourceFromRouteQuery('paper:1', query)).toEqual(ref)
    expect(sourceFromRouteQuery('paper:1', { page: '2', region: '0.1,0.2,2,0.08' }))
      .toEqual({ label: 'p2', documentId: 'paper:1', startPage: 1, endPage: 1 })
  })
  it('旧字符串数组 → 不可跳转的纯标签', () => {
    const refs = normalizeSourceList(['Pages 1–2: 老数据', 'Pages 3–3: x'])
    expect(refs).toEqual([{ label: 'Pages 1–2: 老数据' }, { label: 'Pages 3–3: x' }])
    expect(refs.every(r => !isJumpable(r))).toBe(true)
  })
  it('结构化对象保留 documentId 与页区间', () => {
    const refs = normalizeSourceList([{ label: 'Pages 11–15: R1', documentId: 'p1', startPage: 10, endPage: 14 }])
    expect(refs[0]).toEqual({ label: 'Pages 11–15: R1', documentId: 'p1', startPage: 10, endPage: 14 })
    expect(isJumpable(refs[0])).toBe(true)
  })
  it('旧消息里的 paperId 读成 documentId，保持可跳转', () => {
    const refs = normalizeSourceList([
      { label: 'legacy', paperId: 'p1', startPage: 2, endPage: 3 },
      { label: 'both', paperId: 'old', documentId: 'new', startPage: 0 },
      { label: 'invalid', paperId: 7, startPage: 0 },
    ])
    expect(refs).toEqual([
      { label: 'legacy', documentId: 'p1', startPage: 2, endPage: 3 },
      { label: 'both', documentId: 'new', startPage: 0 },
      { label: 'invalid', startPage: 0 },
    ])
    expect(refs.map(isJumpable)).toEqual([true, true, false])
    expect(JSON.stringify(refs)).not.toContain('paperId')
  })
  it('deduplicates saved strings and structured references after normalization', () => {
    const abstract = { label: 'Abstract', documentId: 'p1', startPage: 0, endPage: 0, quote: 'The abstract' }
    const otherPage = { ...abstract, startPage: 1, endPage: 1 }
    const otherDocument = { ...abstract, documentId: 'p2' }
    expect(normalizeSourceList([
      { label: 'abstract', paperId: 'p1', endPage: 0 },
      'Introduction',
      '  Introduction  ',
      abstract,
      { label: 'Abstract', paperId: 'p1', startPage: 0, endPage: 0 },
      otherPage,
      otherDocument,
    ])).toEqual([abstract, { label: 'Introduction' }, otherPage, otherDocument])
  })
  it('脏输入被丢弃或降级，不崩溃', () => {
    expect(normalizeSourceList(null)).toEqual([])
    expect(normalizeSourceList([42, '', { paperId: 'x' }, { label: 'ok', startPage: 'nope' }]))
      .toEqual([{ label: 'ok' }])
  })
})

it('round trips page ranges through href and route queries without changing single-page URLs', async () => {
  const { evidenceHref, parseEvidenceHref } = await import('../utils/sourceRef')
  expect(evidenceHref('p', 1)).toBe('paper-source:p:1')
  const region = { x: .1, y: .2, width: .3, height: .4 }
  expect(parseEvidenceHref(evidenceHref('p', 1, region, 'quote'))).toMatchObject({ startPage: 1, endPage: 1, region, quote: 'quote' })
  expect(parseEvidenceHref(evidenceHref('p', 1, undefined, '', 3))).toMatchObject({ startPage: 1, endPage: 3 })
  expect(parseEvidenceHref('paper-source:p:3-1')).toBeNull()
  const query = sourceRouteQuery({ label: 'range', documentId: 'p', startPage: 1, endPage: 3 })
  expect(query).toEqual({ page: '2', endPage: '4' })
  expect(sourceFromRouteQuery('p', query)).toMatchObject({ startPage: 1, endPage: 3 })
})

it('preserves canonical document references through source normalization', () => {
  const refs = normalizeSourceList([{ label: 'p1', documentId: 'document-1', startPage: 0, quote: 'Evidence' }])
  expect(refs).toEqual([{ label: 'p1', documentId: 'document-1', startPage: 0, quote: 'Evidence' }])
  expect(isJumpable(refs[0])).toBe(true)
})
