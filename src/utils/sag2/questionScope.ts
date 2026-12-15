import { objectMentions, parseCaptionLabel } from '../pdfBlocks'
import type { Sag2Passage } from './index'

export function visualKeys(query: string) {
  return new Set(objectMentions(query).map(m => m.key).filter(key => !key.startsWith('formula:')))
}

export function asksForOverview(query: string) {
  const subject = /(?:这篇|本文|文章|论文|全文|整篇|文献)(?:文章|论文|文献)?的?(?:主要|大概|总体|核心|整体|究竟)?(?:是?讲|是?说|研究了什么|内容|主旨|贡献|做了什么|介绍了什么|关于什么)/
  const request = /(?:总结|概括|概述|介绍|梳理|讲讲)(?:一下|下)?(?:这篇|本文|全文|这篇文章|这篇论文)(?:[？?。！\s]|$)/
  return subject.test(query) || request.test(query) || /(?:这篇|这份)(?:文章|论文|文献)?(?:的)?(?:标题|主题|题目)|(?:全文|整篇)(?:概览|总结|概述)/.test(query)
    || /\b(?:summari[sz]e (?:this|the) (?:paper|article)|what is (?:this|the) paper about)\b/i.test(query)
}

// Only propose candidates. Both decision backends retain the final say on relevance.
export function scopeCandidates(passages: Sag2Passage[], question: string): Sag2Passage[] {
  const keys = visualKeys(question)
  if (!keys.size) {
    if (!asksForOverview(question)) return []
    const opening = passages.filter(p => p.page === 0).slice(0, 5)
    // A heading inherited from the table of contents may still be active on the first body page.
    const sections = passages.flatMap(p => {
      const heading = p.text.match(/^(?:\d+\.?[ \t]+)?(?:abstract|introduction|conclusions?|摘要|引言|结论)[ \t]*$/im)
      return heading ? [{ ...p, heading: heading[0].trim() }] : []
    })
    const candidates = new Map(opening.map(p => [p.id, p]))
    for (const section of [...sections.slice(0, 2), ...sections.slice(-2)]) candidates.set(section.id, section)
    return [...candidates.values()]
  }
  const captions: Sag2Passage[] = []
  const discussions: Sag2Passage[] = []
  const continuations: Sag2Passage[] = []
  for (const [i, passage] of passages.entries()) {
    const matches = objectMentions(passage.text).filter(m => keys.has(m.key))
    if (!matches.length) continue
    const match = matches.find(m => {
      const lineStart = passage.text.lastIndexOf('\n', m.start - 1) + 1
      return !passage.text.slice(lineStart, m.start).trim()
        && parseCaptionLabel(passage.text.slice(m.start).split('\n', 1)[0])
    })
    if (!match) {
      discussions.push(passage)
      continue
    }
    // Floating figures often precede the section that discusses them.
    captions.push({ ...passage, heading: passage.text.slice(match.start, match.end) })
    const next = passages[i + 1]
    if (next?.page === passage.page && next.start > passage.start + match.start) continuations.push(next)
  }
  // Reserve room for wrapped captions before repeated mentions fill the candidate budget.
  return [...captions, ...discussions.slice(0, 1), ...continuations, ...discussions.slice(1)]
}
