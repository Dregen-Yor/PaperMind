import { parseRenderedHtml } from '../../electron/htmlSummary'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { LiveWebBackup } from '../types/backup'
import type { LiveWebSource, WebSourceMetadata } from '../types/webPreview'
import type { WebQaMessage } from '../types/webQa'
import type { WebSummaryRecord } from '../types/webSummary'
import { sourceMetadataFromLive } from '../utils/liveWebSource'

describe('live webpage contracts', () => {
  it('converts a transient source into the exact persisted metadata', () => {
    const source: LiveWebSource = {
      pageId: 'page-1',
      entryUrl: 'https://example.org/article',
      finalUrl: 'https://cdn.example.org/article',
      title: 'Rendered article',
      readAt: 42,
      contentHash: 'a'.repeat(64),
      navigationGeneration: 3,
      document: parseRenderedHtml({ html: '<html><body>Rendered</body></html>', finalUrl: 'https://example.org/article' }).document,
    }

    expect(sourceMetadataFromLive(source)).toEqual({
      sourceUrl: 'https://cdn.example.org/article',
      sourceTitle: 'Rendered article',
      sourceHash: 'a'.repeat(64),
      sourceReadAt: 42,
    })
  })

  it('models user sources, assistant null sources, and snapshot-free backups', () => {
    const user: WebQaMessage = {
      id: 'q-1', sessionId: 'session-1', role: 'user', content: 'Question', status: 'completed',
      error: '', modelId: '', createdAt: 42, sourceUrl: 'https://example.org',
      sourceTitle: 'Example', sourceHash: 'b'.repeat(64), sourceReadAt: 41,
    }
    const assistant: WebQaMessage = {
      id: 'a-1', sessionId: 'session-1', role: 'assistant', content: 'Answer', status: 'completed',
      error: '', modelId: 'model-1', createdAt: 43, sourceUrl: null,
      sourceTitle: null, sourceHash: null, sourceReadAt: null,
    }
    const backup: LiveWebBackup = {
      pages: [], sessions: [], messages: [user, assistant], summaries: [], summaryAssets: [],
    }

    expect(backup).toEqual({
      pages: [], sessions: [], messages: [user, assistant], summaries: [], summaryAssets: [],
    })
    expect(backup).not.toHaveProperty('snapshots')
    expectTypeOf(user.sourceUrl).toEqualTypeOf<string | null | undefined>()
    expectTypeOf<WebSummaryRecord['sourceHash']>().toEqualTypeOf<string>()
    expectTypeOf<WebSourceMetadata['sourceReadAt']>().toEqualTypeOf<number>()
  })
})
