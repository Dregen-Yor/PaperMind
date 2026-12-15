import type { DocumentItem, ParsedDocument } from '../src/utils/doclingDocument'

const mention = /(?:\b(fig(?:ure)?\.?|table|eq(?:uation)?\.?)|([图表式]))\s*\(?(\d+(?:\.\d+)*[a-z]?)\)?(?![\w])/gi

function references(text: string) {
  return Array.from(text.matchAll(mention), ([, english, chinese, number]) => {
    const prefix = english?.toLowerCase() ?? chinese
    const kind = /^(f|图)/.test(prefix) ? 'picture' : /^(t|表)/.test(prefix) ? 'table' : 'formula'
    return { kind, key: kind + ':' + number.toLowerCase() }
  })
}

/** Link in source order. A heading points to its parent, other items to their owning heading. */
export function organizeWebDocument(document: ParsedDocument): ParsedDocument {
  const headings: DocumentItem[] = []
  const targets = new Map<string, string | null>()
  for (const item of document.items) {
    if (item.kind === 'heading') {
      while (headings.length && headings.at(-1)!.level! >= item.level!) headings.pop()
    }
    const section = headings.at(-1)
    if (section) item.sectionId = section.id
    if (item.kind === 'heading') headings.push(item)
    if (item.kind === 'picture' || item.kind === 'table' || item.kind === 'formula') {
      const label = item.caption || (item.kind === 'picture' ? item.text : '')
      const [ref] = references(label.trim()).filter(ref => ref.kind === item.kind)
      if (ref) targets.set(ref.key, targets.has(ref.key) ? null : item.id)
    }
  }
  for (const item of document.items) {
    if (item.kind !== 'text' || item.code) continue
    const ids = new Set(item.relatedIds)
    for (const ref of references(item.text)) {
      const target = targets.get(ref.key)
      if (target) ids.add(target)
    }
    if (ids.size) item.relatedIds = [...ids]
  }
  return document
}
