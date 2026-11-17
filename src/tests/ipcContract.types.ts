import type { DbApi, IpcArgs, IpcResult, TypedInvoke } from '../types/ipcContract'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Assert<T extends true> = T

type PaperCreateArgs = Assert<Equal<IpcArgs<'paper:create'>, Parameters<DbApi['paper']['create']>>>
type PaperCreateHasNoPath = Assert<Equal<'filePath' extends keyof IpcResult<'paper:create'> ? true : false, false>>
type PaperListResult = Assert<Equal<IpcResult<'paper:list'>, Awaited<ReturnType<DbApi['paper']['list']>>>>

declare const invoke: TypedInvoke

function compileOnly() {
  invoke('document:update', 'id', { title: 'Title', status: 'reading' })
  // @ts-expect-error Source identity is immutable through document metadata updates.
  invoke('document:update', 'id', { sourceHash: 'hash' })
  // @ts-expect-error A paper object is required, not an arbitrary string.
  invoke('paper:create', 'paper-1')
  // @ts-expect-error Channel names are part of the shared contract.
  invoke('paper:missing')
  // @ts-expect-error The backup import takes exactly one value.
  invoke('data:import')
}

void (null as unknown as PaperCreateArgs)
void (null as unknown as PaperListResult)
void (null as unknown as PaperCreateHasNoPath)
void compileOnly
