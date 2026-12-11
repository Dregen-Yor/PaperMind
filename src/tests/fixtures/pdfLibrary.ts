import { createHash } from 'crypto'
import { getDocumentFiles, getDocumentRepository } from '../../../electron/db'

interface SeedPdf {
  id: string
  knowledgeBaseId: string
  title: string
  authors?: string[]
  abstract?: string
  year?: number
  tags?: string[]
  status?: 'unread' | 'reading' | 'done'
  fileName: string
  addedAt: number
  /** Base64 source bytes. */
  fileData: string
}

/**
 * Seeds and inspects managed PDFs for main-process scenario tests through the
 * same repository and file-transaction boundaries the importer uses.
 */
export const pdfLibrary = {
  create(paper: SeedPdf) {
    const bytes = Buffer.from(paper.fileData, 'base64')
    const repository = getDocumentRepository()
    const document = {
      id: paper.id, knowledgeBaseId: paper.knowledgeBaseId, type: 'pdf' as const, title: paper.title,
      creators: paper.authors ?? [], description: paper.abstract ?? '', year: paper.year ?? 0, tags: paper.tags ?? [],
      status: paper.status ?? 'unread', sourceName: paper.fileName, sourceHash: createHash('sha256').update(bytes).digest('hex'),
      sourceSize: bytes.length, addedAt: paper.addedAt, updatedAt: paper.addedAt,
    }
    getDocumentFiles().run([{ id: paper.id, type: 'pdf', data: bytes }], () => repository.create(document))
    return document
  },
  list: () => getDocumentRepository().list().filter(document => document.type === 'pdf'),
  get(id: string) {
    const document = getDocumentRepository().get(id)
    return document?.type === 'pdf' ? document : null
  },
  filePath: (id: string) => getDocumentFiles().path(id),
  readFile: (id: string) => getDocumentFiles().path(id) ? getDocumentFiles().read(id)?.toString('base64') ?? null : null,
  remove(id: string) {
    const document = getDocumentRepository().get(id)
    if (document) getDocumentFiles().run([{ id, type: document.type, data: null }], () => getDocumentRepository().remove(id))
  },
}
