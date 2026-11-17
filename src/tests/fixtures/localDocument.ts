import type { Paper } from '../../types/paper'
import type { LocalDocument } from '../../types/document'

export function documentFromPaper(paper: Paper): LocalDocument {
  return {
    id: paper.id, type: 'pdf', knowledgeBaseId: paper.knowledgeBaseId, title: paper.title,
    creators: paper.authors ?? [], description: paper.abstract ?? '', year: paper.year ?? 0,
    tags: paper.tags ?? [], status: paper.status, sourceName: paper.fileName,
    sourceHash: paper.fileHash ?? '', sourceSize: 3, addedAt: paper.addedAt, updatedAt: paper.addedAt,
  }
}
