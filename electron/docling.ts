import { createHash } from 'node:crypto'
import type { OfficialDoclingConfig } from '../src/types/doclingConfig'
import { OFFICIAL_DOCLING_CONFIG } from '../src/utils/doclingConfig'
import type { DoclingRecord, ParsedDocument } from '../src/utils/doclingDocument'
import { convertPdf } from './doclingClient'
import type { DoclingRepository } from './db/docling'

interface Dependencies {
  readPaper: (documentId: string) => { bytes: Uint8Array; name: string } | null
  getOfficialConfig?: () => OfficialDoclingConfig
  repository: DoclingRepository
  convert?: (bytes: Uint8Array, name: string) => Promise<ParsedDocument>
}

export function officialDoclingConfigHash(config: OfficialDoclingConfig = OFFICIAL_DOCLING_CONFIG): string {
  return createHash('sha256').update(JSON.stringify({ pipelineVersion: 4, officialConfig: config })).digest('hex')
}

export function createDoclingFacade(deps: Dependencies) {
  const identity = (documentId: string) => {
    const paper = deps.readPaper(documentId)
    if (!paper) throw new Error('找不到论文 PDF 文件')
    const sourceHash = createHash('sha256').update(paper.bytes).digest('hex')
    const configHash = officialDoclingConfigHash(deps.getOfficialConfig?.() ?? OFFICIAL_DOCLING_CONFIG)
    return { paper, sourceHash, configHash }
  }
  return {
    async convert(documentId: string): Promise<DoclingRecord> {
      const { paper, sourceHash, configHash } = identity(documentId)
      const cached = deps.repository.get(documentId, sourceHash, configHash)
      if (cached) return cached
      const document = await (deps.convert ?? convertPdf)(paper.bytes, paper.name)
      return { document, sourceHash, configHash, cached: false }
    },
    save(documentId: string, record: DoclingRecord): DoclingRecord {
      const current = identity(documentId)
      if (record.sourceHash !== current.sourceHash || record.configHash !== current.configHash) throw new Error('论文或 Docling 配置已变化，请重新生成解读')
      return deps.repository.save(documentId, record)
    },
    readAsset: deps.repository.readAsset,
  }
}
