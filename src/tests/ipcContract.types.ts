import type { DbApi, IpcArgs, IpcChannel, IpcResult, TypedInvoke } from '../types/ipcContract'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Assert<T extends true> = T

type JevSuccess = Extract<IpcResult<'jev:request'>, { scores: [string, number][] }>
type JevChoices = Assert<Equal<JevSuccess['choices'], [string, {
  choice: string
  probabilities: Record<string, number>
  confidence?: number
}][] | undefined>>

type RenameArgs = Assert<Equal<IpcArgs<'kb:rename'>, [string, string]>>
type InspectArgs = Assert<Equal<IpcArgs<'document:inspectMetadata'>, [string]>>
type MetadataArgs = Assert<Equal<IpcArgs<'document:fillPdfMetadata'>, [string]>>
type DataCounts = Assert<Equal<IpcArgs<'data:counts'>, []>>
type ClearResult = Assert<Equal<IpcResult<'data:clear'>, { compacted: boolean; previewCleared: boolean }>>
type DocumentUpdateArgs = Assert<Equal<IpcArgs<'document:update'>, Parameters<DbApi['document']['update']>>>
type DocumentListResult = Assert<Equal<IpcResult<'document:list'>, Awaited<ReturnType<DbApi['document']['list']>>>>
// No document DTO carries a filesystem path, and no paper storage channel remains.
type DocumentHasNoPath = Assert<Equal<'filePath' extends keyof NonNullable<IpcResult<'document:get'>> ? true : false, false>>
type NoPaperChannel = Assert<Equal<Extract<IpcChannel, `paper:${string}`>, never>>
type NoPaperNamespace = Assert<Equal<'paper' extends keyof DbApi ? true : false, false>>
type NoMaintenanceNamespaces = Assert<Equal<Extract<keyof DbApi, 'tree' | 'abstractCheckpoint'>, never>>
type PdfStructureChannels = Assert<Equal<
  Extract<IpcChannel, `documentStructure:${string}`>,
  'documentStructure:get' | 'documentStructure:put'
>>
type PdfSummaryChannels = Assert<Equal<
  Extract<IpcChannel, `docling:${string}` | `paperAbstract:${string}` | `documentSummary:${string}`>,
  'docling:readAsset' | 'paperAbstract:get' | 'paperAbstract:save'
    | 'documentSummary:get' | 'documentSummary:save' | 'documentSummary:saveAsset' | 'documentSummary:readAsset'
>>
type NoLiveHtml = Assert<Equal<'html' extends keyof IpcResult<'preview:readCurrentSource'> ? true : false, false>>
type LivePreviewChannels = Assert<Equal<
  Extract<IpcChannel, 'preview:readCurrentSource' | 'preview:locateCitation' | 'preview:prepareSummary'>,
  'preview:readCurrentSource' | 'preview:locateCitation' | 'preview:prepareSummary'
>>
type WebSummaryChannels = Assert<Equal<
  Extract<IpcChannel, `webSummary:${string}`>,
  'webSummary:listByPage' | 'webSummary:get' | 'webSummary:start' | 'webSummary:complete'
    | 'webSummary:fail' | 'webSummary:cancel' | 'webSummary:remove' | 'webSummary:readAsset'
>>
type NoSnapshotChannels = Assert<Equal<Extract<IpcChannel,
  'preview:openAndCapture' | 'preview:showCached' | 'preview:captureSnapshot' | 'preview:summaryPdf'
  | 'webQa:archive' | 'webQa:getPreview' | 'webQa:findAppearance' | 'webQa:getSnapshot'>, never>>

declare const invoke: TypedInvoke

function compileOnly() {
  invoke('jev:cancel', 'id')
  // @ts-expect-error Only typed JEV configuration is accepted, never arbitrary fetch options.
  invoke('jev:request', 'id', { url: 'https://example.org' }, '{}')
  invoke('document:update', 'id', { title: 'Title', status: 'reading' })
  invoke('preview:readCurrentSource', { finalUrl: 'https://example.org/', navigationGeneration: 1, pageId: 'page-1', entryUrl: 'https://example.org' })
  invoke('webSummary:listByPage', 'page-1')
  invoke('documentStructure:get', 'paper')
  invoke('documentSummary:readAsset', 'asset', 'paper')
  invoke('documentSummary:readAsset', 'asset')
  const report = { documentId: 'paper', content: 'ok', sources: [], truncated: false }
  invoke('paperAbstract:save', report)
  invoke('paperAbstract:save', report, { sourceHash: 'hash', payload: '{}' })
  // @ts-expect-error The native report always has a source version.
  invoke('paperAbstract:save', report, { payload: '{}' })
  // @ts-expect-error Source identity is immutable through document metadata updates.
  invoke('document:update', 'id', { sourceHash: 'hash' })
  // @ts-expect-error Imports go through the native picker; the renderer cannot supply bytes.
  invoke('document:selectAndImport', 'default', 'JVBERi0=')
  // @ts-expect-error The paper storage channels were removed with the paper domain.
  invoke('paper:create', { id: 'paper-1' })
  // @ts-expect-error Channel names are part of the shared contract.
  invoke('document:missing')
  // @ts-expect-error Snapshot capture channels are not part of the live preview contract.
  invoke('preview:captureSnapshot')
  // @ts-expect-error Snapshot-owned web repositories were removed.
  invoke('webQa:getSnapshot', 'snapshot-1')
  // @ts-expect-error The backup import takes exactly one value.
  invoke('data:import')
}

void (null as unknown as DocumentUpdateArgs)
void (null as unknown as DocumentListResult)
void (null as unknown as DocumentHasNoPath)
void (null as unknown as NoPaperChannel)
void (null as unknown as NoPaperNamespace)
void (null as unknown as NoMaintenanceNamespaces)
void (null as unknown as PdfStructureChannels)
void (null as unknown as PdfSummaryChannels)
void (null as unknown as NoLiveHtml)
void (null as unknown as LivePreviewChannels)
void (null as unknown as WebSummaryChannels)
void (null as unknown as NoSnapshotChannels)
void compileOnly
