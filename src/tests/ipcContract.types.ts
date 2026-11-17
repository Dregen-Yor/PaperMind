import type { DbApi, IpcArgs, IpcChannel, IpcResult, TypedInvoke } from '../types/ipcContract'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Assert<T extends true> = T

type DocumentUpdateArgs = Assert<Equal<IpcArgs<'document:update'>, Parameters<DbApi['document']['update']>>>
type DocumentListResult = Assert<Equal<IpcResult<'document:list'>, Awaited<ReturnType<DbApi['document']['list']>>>>
// No document DTO carries a filesystem path, and no paper storage channel remains.
type DocumentHasNoPath = Assert<Equal<'filePath' extends keyof NonNullable<IpcResult<'document:get'>> ? true : false, false>>
type NoPaperChannel = Assert<Equal<Extract<IpcChannel, `paper:${string}`>, never>>
type NoPaperNamespace = Assert<Equal<'paper' extends keyof DbApi ? true : false, false>>

declare const invoke: TypedInvoke

function compileOnly() {
  invoke('document:update', 'id', { title: 'Title', status: 'reading' })
  // @ts-expect-error Source identity is immutable through document metadata updates.
  invoke('document:update', 'id', { sourceHash: 'hash' })
  // @ts-expect-error Imports go through the native picker; the renderer cannot supply bytes.
  invoke('document:selectAndImport', 'default', 'JVBERi0=')
  // @ts-expect-error The paper storage channels were removed with the paper domain.
  invoke('paper:create', { id: 'paper-1' })
  // @ts-expect-error Channel names are part of the shared contract.
  invoke('document:missing')
  // @ts-expect-error The backup import takes exactly one value.
  invoke('data:import')
}

void (null as unknown as DocumentUpdateArgs)
void (null as unknown as DocumentListResult)
void (null as unknown as DocumentHasNoPath)
void (null as unknown as NoPaperChannel)
void (null as unknown as NoPaperNamespace)
void compileOnly
