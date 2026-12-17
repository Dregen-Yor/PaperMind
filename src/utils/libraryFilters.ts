import type { LocalDocument, LocalDocumentType } from '../types/document'

export interface LibraryFilters {
  query?: string
  status?: LocalDocument['status'] | 'all'
  sort?: 'recent' | 'title' | 'year' | 'size' | 'author'
}

/** 卡片作者行：超长作者列表截断为「前 N 位 等 M 位作者」（#9）。 */
export function formatAuthors(authors: string[] | undefined, max = 4): string {
  const list = (authors ?? []).filter(Boolean)
  if (list.length === 0) return '作者信息待补充'
  if (list.length <= max) return list.join(', ')
  return `${list.slice(0, max).join(', ')} 等 ${list.length} 位作者`
}

export function filterLibraryDocuments(documents: LocalDocument[], filters: LibraryFilters & { type?: LocalDocumentType | 'all' } = {}) {
  const query = filters.query?.trim().toLowerCase() ?? ''
  return documents.filter(document => {
    if (filters.type && filters.type !== 'all' && document.type !== filters.type) return false
    if (filters.status && filters.status !== 'all' && document.status !== filters.status) return false
    return !query || [document.title, document.sourceName, ...document.creators, ...document.tags]
      .some(value => value.toLowerCase().includes(query))
  }).sort((a, b) => {
    if (filters.sort === 'year') return b.year - a.year
    if (filters.sort === 'size') return b.sourceSize - a.sourceSize
    if (filters.sort === 'author') {
      const first = a.creators[0] || '', second = b.creators[0] || ''
      return first && second ? first.localeCompare(second, 'zh-CN') : Number(!!second) - Number(!!first)
    }
    return filters.sort === 'title'
    ? (a.title || a.sourceName).localeCompare(b.title || b.sourceName, 'zh-CN', { sensitivity: 'base', numeric: true })
    : b.addedAt - a.addedAt
  })
}
