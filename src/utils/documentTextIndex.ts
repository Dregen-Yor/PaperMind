import type { DocumentSearchResult } from '../composables/useDocumentReader'

/** One searchable block of plain text and the flow anchor that locates it. */
export interface DocumentTextBlock {
  anchor: string
  text: string
}

/** Case-insensitive plain-text search shared by flow renderers. */
export function searchDocumentTextIndex(index: DocumentTextBlock[], query: string): DocumentSearchResult[] {
  const needle = query.trim()
  if (!needle) return []
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const results: DocumentSearchResult[] = []
  for (const block of index) {
    // Match original text so Unicode case folding cannot shift returned offsets.
    for (const match of block.text.matchAll(pattern)) {
      const offset = match.index!
      results.push({
        id: `${block.anchor}:${offset}`,
        text: block.text.slice(Math.max(0, offset - 60), offset + match[0].length + 100),
        location: { position: { mode: 'flow', anchor: block.anchor, scrollRatio: 0 }, quote: match[0] },
      })
      if (results.length >= 500) return results
    }
  }
  return results
}
