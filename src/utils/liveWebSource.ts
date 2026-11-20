import type { LiveWebSource, WebSourceMetadata } from '../types/webPreview'

export function sourceMetadataFromLive(source: LiveWebSource): WebSourceMetadata {
  return {
    sourceUrl: source.finalUrl,
    sourceTitle: source.title.trim() || source.finalUrl,
    sourceHash: source.contentHash,
    sourceReadAt: source.readAt,
  }
}
