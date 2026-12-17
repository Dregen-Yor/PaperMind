import { describe, expect, it } from 'vitest'
import { findEvidenceRanges } from '../utils/pdfEvidence'
import { buildSentenceCitationPool, materializeSentenceCitations, renderAnswer, splitEvidenceSentences } from '../utils/sag2/citations'
import { evidenceHref, parseEvidenceHref } from '../utils/sourceRef'

const english = 'Fig. 1 reports 12.5% improvement by Chen et al. in the trial.'
const chinese = '这项方法提高了准确率。'
const first = `[p3](${evidenceHref('paper-a', 2, undefined, english)})`
const second = `[p1](${evidenceHref('paper-b', 0, undefined, chinese)})`
const { context, citations } = buildSentenceCitationPool(
  [{ documentId: 'paper-a', paperLabel: 'Paper A' }, { documentId: 'paper-b', paperLabel: 'Paper B' }],
  [
    { context: english, contextGroups: [{ pieces: [{ page: 2, text: english }] }] },
    { context: chinese, contextGroups: [{ pieces: [{ page: 0, text: chinese }] }] },
  ],
)

describe('SAG2 sentence citations', () => {
  it('keeps partial markers out of the streaming preview', () => {
    expect(renderAnswer('正文[S1', citations, 'streaming')).toBe('正文')
    expect(renderAnswer('正文【S1、S', citations, 'streaming')).toBe('正文')
    expect(renderAnswer('正文[S1]', citations, 'streaming')).toBe('正文' + first)
  })

  it('splits paragraphs and Chinese and English sentences while preserving wrapped lines, decimals and abbreviations', () => {
    const abbreviations = 'Dr. Li compared Tab. 2 vs. Eq. 3, e.g. for BM25, i.e. the baseline.'
    expect(splitEvidenceSentences(`  ${english} ${abbreviations}\r\n\r\n${chinese}这是另一条结论！Does it generalize?\n\nThe accuracy increased\nby 10%. 误差降低。\n\nA.\n\n...\n\n1, 2!`))
      .toEqual([english, abbreviations, chinese, '这是另一条结论！', 'Does it generalize?', 'The accuracy increased by 10%.', '误差降低。'])
  })

  it('bounds long unpunctuated quotes without changing their source characters', () => {
    const text = '长'.repeat(399) + '𠀀' + '证据'.repeat(225)
    const quotes = splitEvidenceSentences(text)
    expect(quotes.length).toBeGreaterThan(1)
    expect(quotes.every(quote => quote.length <= 400 && quote.isWellFormed())).toBe(true)
    expect(quotes.join('')).toBe(text)
  })

  it('assigns globally unique IDs to exact paper and page slices', () => {
    expect(context).toBe(`[Paper: Paper A]\n第 3 页\n[S1] ${english}\n\n---\n\n[Paper: Paper B]\n第 1 页\n[S2] ${chinese}`)
    expect([...citations]).toEqual([
      ['S1', { id: 'S1', documentId: 'paper-a', page: 2, quote: english }],
      ['S2', { id: 'S2', documentId: 'paper-b', page: 0, quote: chinese }],
    ])
  })

  it('materializes single and adjacent grouped IDs, dropping duplicates and invented IDs', () => {
    const answer = 'First [S1]. Second [S2, S999, S1][S2] [S1]. Third[S999]. Fourth 【s1、S2】.'
    expect(materializeSentenceCitations(answer, citations)).toBe(`First ${first}. Second ${second}. Third. Fourth ${first}.`)
  })

  it('selects the strongest quote per sentence, including separated IDs and repeated pages', () => {
    const pool = new Map(citations)
    pool.set('S3', { id: 'S3', documentId: 'paper-a', page: 2, quote: 'A different experiment.' })
    expect(materializeSentenceCitations('Fig. 1 [S3] reports 12.5% [S2][S1][S3]. 准确率提高[S1][S2]。准确率[S2]。', pool))
      .toBe(`Fig. 1 reports 12.5% ${first}. 准确率提高。准确率${second}。`)
    expect(renderAnswer('准确率【S1、S2】', pool, 'streaming')).toBe('准确率' + second)
  })

  it('scores trailing citations against the preceding claim across punctuation styles', () => {
    for (const mark of ['。', '！', '？', '.', '!', '。”']) {
      expect(renderAnswer('准确率提高' + mark + ' [S1][S2] Chen 12.5%[S1].', citations, 'final'))
        .toBe('准确率提高' + mark + ' ' + second + ' Chen 12.5%' + first + '.')
    }
  })

  it('retains different quotes inside one page chip without merging documents, headings or table cells', () => {
    const pool = new Map(citations)
    pool.set('S3', { id: 'S3', documentId: 'paper-a', page: 2, quote: 'Second result.' })
    pool.set('S4', { id: 'S4', documentId: 'paper-b', page: 2, quote: 'Other paper.' })
    const result = renderAnswer('First.[S1] Second.[S3] Other.[S4]', pool, 'final')
    expect(result.match(/\[p3\]/g)).toHaveLength(2)
    const href = result.match(/\((paper-source:[^)]+)\)/)![1]
    expect(parseEvidenceHref(href)).toMatchObject({ quote: english, additionalQuotes: ['Second result.'] })
    for (const gap of ['\n\n## Section\n', '\n\nNo evidence.\n', ' | ', '\n\n```\nx\n```\n']) {
      expect(renderAnswer('A[S1].' + gap + 'B[S1].', pool, 'final')).toBe('A' + first + '.' + gap + 'B' + first + '.')
    }
  })

  it('allows empty previews but requires new text after final citation cleanup', () => {
    const previous = `Earlier ${first}.`
    const invalid = ' [S999]\n【s998、S997】 '
    for (const pool of [citations, undefined]) {
      expect(renderAnswer(invalid, pool, 'streaming', previous)).toBe(previous)
      expect(() => renderAnswer(invalid, pool, 'final', previous)).toThrow('有效回答')
      expect(() => renderAnswer(' \n', pool, 'final')).toThrow('有效回答')
    }
    expect(renderAnswer('See [S999]', undefined, 'final')).toBe('See [S999]')
    expect(renderAnswer('[S999]', citations, 'final', '```md\n')).toBe('```md\n[S999]')
  })

  it('preserves fenced and inline code, including code opened before a continuation', () => {
    const code = '`[S1]` and ``show ` [S2]``\n\n> ~~~md\n> [S1](paper-source:invented:0)\n> ~~~\n\n'
    expect(materializeSentenceCitations(code + 'Claim [S2]', citations)).toBe(code + 'Claim ' + second)
    expect(materializeSentenceCitations('[S2]\n```\n\nClaim [S2]', citations, first + '\n\n```md\n'))
      .toBe(first + '\n\n```md\n[S2]\n```\n\nClaim ' + second)
  })

  it('removes raw, inline, autolink and reference-style model-generated source links', () => {
    const answer = 'Claim [S1] [fake](paper-source:fake:4) <paper-source:bad:2> paper-source:unknown:0\n\n'
      + '[alias][fake-id] [encoded](paper-source&#58;fake:9)\n\n[fake-id]: paper-source&#58;fake:3'
    const result = materializeSentenceCitations(answer, citations)
    expect(result).toContain(first)
    expect(result).not.toMatch(/paper-source:(?:fake|bad|unknown)|\[alias\]|\[encoded\]/)
    expect(materializeSentenceCitations(first, citations)).toBe('')
    expect(materializeSentenceCitations('[fake](paper-sou[S999]rce:fake:0)', citations).trim()).toBe('')
    expect(materializeSentenceCitations('paper-sou[S999]rce:fake:0', citations)).toBe('')
    expect(materializeSentenceCitations('`\n\n[fake](paper-source:fake:0)\n\n`', citations))
      .not.toContain('paper-source:')
    expect(materializeSentenceCitations('\n\n[ref]: paper-source&#58;fake:2', citations, 'Earlier [label][ref]'))
      .not.toContain('paper-source')
  })

  it('matches a materialized quote against the PDF text layer with different spacing', () => {
    const href = first.slice(first.indexOf('(') + 1, -1)
    const ref = parseEvidenceHref(href)
    expect(ref).toEqual({ documentId: 'paper-a', startPage: 2, endPage: 2, quote: english })
    const text = 'Earlier text. Fig. 1 reports 12.5%\nimprovement by Chen et al. in the trial. Other text.'
    const matches = findEvidenceRanges(text, ref!.quote!)
    expect(matches.map(({ start, end }) => text.slice(start, end)))
      .toEqual(['Fig. 1 reports 12.5%\nimprovement by Chen et al. in the trial'])
  })

  it('matches Han text fragments and keeps supplementary characters inside the range', () => {
    const quote = '𠀀号证据说明结果'
    const page = `之前${quote}之后`
    const { start, end } = findEvidenceRanges(page, quote)[0]
    expect(page.slice(start, end)).toBe(quote)
  })
})

it('resolves explicit page markers only with one unambiguous evidence sentence', () => {
  expect(materializeSentenceCitations('据此 [p3]。', citations)).toBe('据此 ' + first + '。')
  const ambiguous = new Map(citations)
  ambiguous.set('S3', { id: 'S3', page: 2, documentId: 'paper-b', quote: 'Another paper.' })
  expect(materializeSentenceCitations('据此 [p3]。', ambiguous)).not.toContain('paper-source:')
  expect(materializeSentenceCitations('参数 `[p3]` 和 p3。', citations)).toBe('参数 `[p3]` 和 p3。')
})
