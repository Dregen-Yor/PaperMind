import type { LiveWebSource, WebSourceMetadata } from '../types/webPreview'

export function sourceMetadataFromLive(source: Omit<LiveWebSource, 'document'>): WebSourceMetadata {
  return {
    sourceUrl: source.finalUrl,
    sourceTitle: source.title.trim() || source.finalUrl,
    sourceHash: source.contentHash,
    sourceReadAt: source.readAt,
  }
}
