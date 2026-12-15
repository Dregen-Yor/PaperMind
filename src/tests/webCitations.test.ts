import { describe, expect, it } from 'vitest'
import { parseRenderedHtml } from '../../electron/htmlSummary'
import { cleanLegacyWebReferences, readableWebReferences, webCitationRenderer } from '../utils/webCitations'

const { document } = parseRenderedHtml({
  finalUrl: 'https://example.org',
  html: '<main><h2>方法</h2><p>Training schedule</p><h2>结果</h2><p>Accuracy 92%</p></main>',
})
const renderLinks = webCitationRenderer(document)
const render = (text: string, streaming = false) => renderLinks(text, streaming).replace(/#pm-web-\d+-[a-f0-9]{24}/g, '#pm-web')

describe('web citation display', () => {
  it('binds the selected paragraph to its own locator without copying internal IDs', () => {
    const answer = renderLinks('Accuracy 92%。[W2][W4]')
    expect(answer).toContain(`#pm-web-4-${document.items[3].webKey}`)
    expect(readableWebReferences(answer)).toBe('Accuracy 92%。（结果）')
  })

  it('chooses one supported reference per sentence and drops invented IDs', () => {
    expect(render('Accuracy 92%[W2][W4][W4]。Training schedule【W4、W2】。未知[W99]。'))
      .toBe('Accuracy 92%[1](#pm-web "结果")。Training schedule[2](#pm-web "方法")。未知。')
    expect(render('数据[W999][W4]。')).toBe('数据[1](#pm-web "结果")。')
    expect(render('[W4]')).toBe('')
  })

  it('uses the previous sentence for trailing groups and collapses consecutive sources across a list', () => {
    const output = render('- Accuracy 92%。[W2][W4]\n- Accuracy。[W4]\n- Training schedule[W2]。')
    expect(output).toBe('- Accuracy 92%。\n- Accuracy。[1](#pm-web "结果")\n- Training schedule[2](#pm-web "方法")。')
    expect(render('Accuracy 92%。[W2][W4] Training schedule[W2]。')).toBe('Accuracy 92%。[1](#pm-web "结果") Training schedule[2](#pm-web "方法")。')
  })

  it('scores ranges including interior evidence, handles invalid bounds and streams incomplete ranges', () => {
    expect(render('Training schedule[W1-W3, W4]。')).toBe('Training schedule[1](#pm-web "方法")。')
    expect(render('Training schedule[W1-W99999999999]。')).toBe('Training schedule。')
    expect(render('Training schedule[W1-W', true)).toBe('Training schedule')
    expect(render('Accuracy[W1–W4]。')).toBe('Accuracy[1](#pm-web "结果")。')
  })

  it('preserves Markdown examples and links without allowing PDF navigation', () => {
    const code = '`[W2]` [link](https://example.org/picture-1)\n\n~~~\n[W1]\n~~~\n'
    expect(render(code + '结果[W4][fake](paper-source:fake:0)')).toBe(code + '结果[1](#pm-web "结果")')
  })

  it('cleans historical labels without using current headings or changing code blocks', () => {
    const code = '\n\n```\npicture-3\n```'
    expect(cleanLegacyWebReferences('图注 **picture-3**（材料 `picture-3`；`sectionId=heading-6`，`anchor=top`；来源：作者）' + code))
      .toBe('图注（来源：作者）' + code)
  })
})
