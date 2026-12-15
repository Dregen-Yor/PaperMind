import type { ParsedDocument } from './doclingDocument'
import { citationGroup, hidePartialCitation, literal, markdownRanges, renderCitations, type CitationRange } from './citationDisplay'

export const WEB_REFERENCE_RULES = '关键事实、数据和图表结论需要标注来源，连续解释同一来源时只在最后一句标点前标一个最相关的编号，例如 结果提高了 [W2]。过渡句、复述和建议无需重复引用。只能使用本次材料中的编号。正文只写原文标题、原图表编号或自然描述。不要解释引用协议、输出内部字段、锚点、图片哈希或自行编造图号。'

const { group, only, lookup } = citationGroup('W')

// Only these request-local aliases cross the model boundary. Do not change the live document.
export function webMaterials(document: ParsedDocument) {
  const ids = new Map(document.items.map((item, index) => [item.id, 'W' + (index + 1)]))
  const inline = (text: string) => text.replace(/\[((?:picture|formula|table)-\d+)\]/g,
    (match, id) => ids.has(id) ? '[' + ids.get(id) + ']' : match)
  return document.items.map(item => ({
    ...item,
    id: ids.get(item.id)!,
    sectionId: item.sectionId && ids.get(item.sectionId),
    relatedIds: item.relatedIds?.flatMap(id => ids.get(id) ?? []),
    text: item.code ? item.text : inline(item.text),
    caption: inline(item.caption),
    anchor: undefined,
  }))
}

export function webCitationRenderer(document: ParsedDocument) {
  const headings = new Map(document.items.filter(item => item.kind === 'heading').map(item => [item.id, item.text]))
  const catalog = new Map(document.items.map((item, index) => {
    const section = headings.get(item.kind === 'heading' ? item.id : item.sectionId ?? '')
    const number = /^(?:(?:fig(?:ure)?\.?|table|eq(?:uation)?\.?|图|表|式)\s*\d+(?:\.\d+)*[a-z]?)/i.exec(item.caption.trim())?.[0]
    const title = section?.replace(/\[(?:picture|table|formula)-\d+\]/g, '').trim()
    const label = number || title || { picture: '原图', table: '原表', formula: '原公式', heading: '原文', text: '原文' }[item.kind]
    const sectionId = item.kind === 'heading' ? item.id : item.sectionId
    const sourceKey = number || !sectionId ? item.id : sectionId
    return ['W' + (index + 1), {
      sourceKey,
      locator: item.webKey ? `-${index + 1}-${item.webKey}` : '',
      quote: (item.caption + ' ' + item.text).slice(0, 800),
      display: literal(label.slice(0, 100)).replace(/"/g, '&quot;'),
    }]
  }))

  return (raw: string, streaming = false) => {
    const text = cleanLegacyWebReferences(streaming ? hidePartialCitation(raw, 'W') : raw)
    if (only.test(text)) return ''
    if (!/[【\[]\s*w\d/i.test(text) && !/paper-source:/i.test(text)) return text
    const candidates: CitationRange[] = []
    let cursor = 0
    let prose = ''
    function collect(end: number) {
      const fragment = text.slice(cursor, end)
      prose += fragment.replace(group, (markers, offset: number) => {
        const start = cursor + offset
        const entries = lookup(markers, catalog)
        if (!entries.length) entries.push({ display: '', quote: '', sourceKey: '', locator: '' })
        for (const entry of entries) candidates.push({ start, end: start + markers.length, ...entry })
        return ' '.repeat(markers.length)
      })
    }
    for (const range of markdownRanges(text, true)) {
      if (range.start < cursor) continue
      collect(range.start)
      if (range.remove) candidates.push({ ...range, display: '', quote: '' })
      prose += text.slice(range.start, range.end).replace(/[^\r\n]/g, ' ')
      cursor = range.end
    }
    collect(text.length)
    const numbers = new Map<string, number>()
    return renderCitations(text, prose, candidates, entries => {
      const entry = entries.at(-1)!
      const key = entry.sourceKey!
      if (!numbers.has(key)) numbers.set(key, numbers.size + 1)
      return `[${numbers.get(key)}](#pm-web${entry.locator ?? ''} "${entry.display}")`
    })
  }
}

// Old turns have no document snapshot. Never resolve their IDs against today's live page.
export function cleanLegacyWebReferences(content: string) {
  if (!/materialId|sectionId|(?:picture|heading|text|formula|table)-\d+/.test(content)) return content
  const names: Record<string, string> = { picture: '原图', heading: '原章节', text: '原文', formula: '原公式', table: '原表' }
  const clean = (text: string) => text
    .replace(/^>[^\n]*`materialId`[^\n]*`sectionId`[^\n]*`anchor`[^\n]*$/gm, '')
    .replace(/图注[ \t]*(?:\*\*picture-\d+\*\*、?)+[ \t]*/g, '图注')
    .replace(/材料\s*`(?:picture|table|formula)-\d+`[；，, ]*`sectionId=heading-\d+`[；，, ]*`anchor=[^`\n]+`[；。]?/g, '')
    .replace(/(?:\*\*|`)(picture|heading|text|formula|table)-\d+(?:\*\*|`)/g, (_, kind) => names[kind])
    .replace(/`?(?:sectionId[:=] *heading-\d+|anchor=top)`?[；，]?/g, '')
    .replace(/(?<![\w/.-])(?:materialId[:=] *)?(picture|heading|text|formula|table)-\d+(?![\w/.-])/g, (_, kind) => names[kind])
  let result = ''
  let cursor = 0
  for (const range of markdownRanges(content, true)) {
    if (range.start < cursor) continue
    const original = content.slice(range.start, range.end)
    if (/^`(?:materialId|sectionId|anchor|sectionId=heading-\d+|anchor=[^`\n]+|(?:picture|table|formula)-\d+)`$/.test(original)) continue
    result += clean(content.slice(cursor, range.start)) + original
    cursor = range.end
  }
  return result + clean(content.slice(cursor))
}

/** Keep protocol markers out of follow-up messages and clipboard text. */
export function readableWebReferences(text: string) {
  return text.replace(/\[\d+\]\(#pm-web(?:-\d+-[a-f0-9]{24})? "([^"\n]+)"\)/g, '（$1）')
}
