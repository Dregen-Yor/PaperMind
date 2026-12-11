/** Compact PDF record used by test data; converted to the document contract below. */
export interface Paper {
  id: string
  title: string
  authors: string[]
  abstract: string
  year: number
  tags: string[]
  status: 'unread' | 'reading' | 'done'
  fileName: string
  fileHash: string
  addedAt: number
  knowledgeBaseId: string
}
import type { LocalDocument } from '../../types/document'

export function documentFromPaper(paper: Paper): LocalDocument {
  return {
    id: paper.id, type: 'pdf', knowledgeBaseId: paper.knowledgeBaseId, title: paper.title,
    creators: paper.authors ?? [], description: paper.abstract ?? '', year: paper.year ?? 0,
    tags: paper.tags ?? [], status: paper.status, sourceName: paper.fileName,
    sourceHash: paper.fileHash ?? '', sourceSize: 3, addedAt: paper.addedAt, updatedAt: paper.addedAt,
  }
}
