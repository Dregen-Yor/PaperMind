import fs from 'fs'
import { dirname, extname, join, relative, resolve } from 'path'
import type { DocumentErrorCode, DocumentResourceWarning } from '../src/types/document'
import { createDocumentMarkdownParser, markdownImageDestination, visitDocumentImages } from '../src/utils/markdownDocumentResources'
import { sourceHash } from './documentFiles'

const sourceLimit = 16 * 1024 * 1024
const imageLimit = 12 * 1024 * 1024
const totalLimit = 128 * 1024 * 1024
const warningMessages: Record<DocumentResourceWarning['code'], string> = {
  RESOURCE_OUTSIDE_ROOT: '图片路径越界或包含符号链接，已跳过',
  RESOURCE_UNSUPPORTED: '图片格式或引用不受支持，已跳过',
  RESOURCE_MISSING: '图片不可用，已跳过',
  RESOURCE_SIZE_LIMIT: '图片超过 12 MiB，已跳过',
  RESOURCE_TOTAL_LIMIT: '文档图片总大小超过 128 MiB，已跳过',
  RESOURCE_AMBIGUOUS: '图片逻辑路径存在大小写或 Unicode 歧义，已跳过',
}
export class MarkdownSourceError extends Error {
  constructor(readonly code: DocumentErrorCode) { super('无法读取 Markdown 文档') }
}
class ResourceError extends Error {
  constructor(readonly code: DocumentResourceWarning['code']) { super(warningMessages[code]) }
}
export interface CollectedMarkdownResource {
  logicalPath: string
  mime: string
  contentHash: string
  byteLength: number
  data: Buffer
}
function sameFile(a: fs.Stats, b: fs.Stats) { return a.dev === b.dev && a.ino === b.ino }
function sameSource(a: fs.Stats, b: fs.Stats) {
  return b.isFile() && !b.isSymbolicLink() && sameFile(a, b)
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

export interface MarkdownSourceSnapshot {
  readonly bytes: Buffer
  readonly root: string
  readonly verify: () => void
}

/** Establish the resource root together with the source, before any selected bytes are read. */
export function acquireMarkdownSource(sourcePath: string, limit = sourceLimit): MarkdownSourceSnapshot {
  const selectedPath = resolve(sourcePath)
  const ancestors = new Map<string, { stat: fs.Stats; canonical: string }>()
  const captureAncestors = (directory: string) => {
    for (let current = directory; ; current = dirname(current)) {
      if (!ancestors.has(current)) {
        const stat = fs.lstatSync(current)
        if (!stat.isDirectory() && !stat.isSymbolicLink()) throw new MarkdownSourceError('ACCESS_DENIED')
        ancestors.set(current, { stat, canonical: fs.realpathSync(current) })
      }
      if (dirname(current) === current) break
    }
  }
  // Preserve existing native path aliases (for example macOS /var), but pin
  // their identities and targets as well as every canonical ancestor.
  captureAncestors(dirname(selectedPath))
  const root = fs.realpathSync(dirname(selectedPath))
  captureAncestors(root)
  const source = fs.lstatSync(selectedPath)
  if (!source.isFile() || source.isSymbolicLink()) throw new MarkdownSourceError('ACCESS_DENIED')
  const canonicalSource = fs.realpathSync(selectedPath)
  if (dirname(canonicalSource) !== root) throw new MarkdownSourceError('ACCESS_DENIED')
  const verify = (opened?: fs.Stats) => {
    try {
      for (const [path, captured] of ancestors) {
        const current = fs.lstatSync(path)
        if (!sameFile(captured.stat, current) || current.isSymbolicLink() !== captured.stat.isSymbolicLink()
          || fs.realpathSync(path) !== captured.canonical) throw new MarkdownSourceError('ACCESS_DENIED')
      }
      if (!sameSource(source, fs.lstatSync(selectedPath)) || !sameSource(source, fs.lstatSync(canonicalSource))
        || fs.realpathSync(selectedPath) !== canonicalSource || opened && !sameSource(source, opened)) throw new MarkdownSourceError('ACCESS_DENIED')
    } catch { throw new MarkdownSourceError('ACCESS_DENIED') }
  }
  verify()
  const bytes = readRegular(canonicalSource, Math.min(limit, sourceLimit), verify)
  verify()
  return Object.freeze({ bytes, root, verify: () => verify() })
}

/** Open once, verify its identity before allocating, and never read beyond the bounded snapshot. */
function readRegular(path: string, limit: number, verify: (stat: fs.Stats) => void = () => {}) {
  const before = fs.lstatSync(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new MarkdownSourceError('ACCESS_DENIED')
  if (before.size > limit) throw new MarkdownSourceError('SIZE_LIMIT_EXCEEDED')
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || !sameFile(before, stat)) throw new MarkdownSourceError('ACCESS_DENIED')
    verify(stat)
    if (stat.size > limit) throw new MarkdownSourceError('SIZE_LIMIT_EXCEEDED')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!count) throw new MarkdownSourceError('CORRUPT_DOCUMENT')
      offset += count
    }
    const after = fs.fstatSync(fd)
    verify(after)
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new MarkdownSourceError('CORRUPT_DOCUMENT')
    return bytes
  } finally { fs.closeSync(fd) }
}

/** Capture every ancestor identity and reject replacement/symlinks before and after descriptor reads. */
function containedFile(root: string, logicalPath: string) {
  let path = root
  const snapshots: Array<{ path: string; stat: fs.Stats }> = []
  for (const part of ['', ...logicalPath.split('/')]) {
    path = part ? join(path, part) : path
    const stat = fs.lstatSync(path)
    if (stat.isSymbolicLink()) throw new ResourceError('RESOURCE_OUTSIDE_ROOT')
    const rel = relative(root, fs.realpathSync(path))
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) throw new ResourceError('RESOURCE_OUTSIDE_ROOT')
    snapshots.push({ path, stat })
  }
  if (!snapshots.at(-1)!.stat.isFile()) throw new ResourceError('RESOURCE_UNSUPPORTED')
  const verify = (opened: fs.Stats) => {
    if (!sameFile(snapshots.at(-1)!.stat, opened)) throw new ResourceError('RESOURCE_OUTSIDE_ROOT')
    for (const entry of snapshots) {
      const stat = fs.lstatSync(entry.path)
      if (stat.isSymbolicLink() || !sameFile(entry.stat, stat)) throw new ResourceError('RESOURCE_OUTSIDE_ROOT')
    }
    if (fs.realpathSync(root) !== root) throw new ResourceError('RESOURCE_OUTSIDE_ROOT')
  }
  return { path, verify }
}

function imageMime(path: string, bytes: Buffer): string {
  const extension = extname(path).toLowerCase()
  if (extension === '.png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (['.jpg', '.jpeg'].includes(extension) && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (extension === '.gif' && ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (extension === '.webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  throw new ResourceError('RESOURCE_UNSUPPORTED')
}

/** Main-only inspection: bytes are staged directly, never reopened by the transaction copier. */
export function inspectMarkdownSource(source: string | MarkdownSourceSnapshot) {
  const snapshot = typeof source === 'string' ? acquireMarkdownSource(source) : source
  snapshot.verify()
  const { bytes, root } = snapshot
  if (bytes.length > sourceLimit) throw new MarkdownSourceError('SIZE_LIMIT_EXCEEDED')
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (content.includes('\0')) throw new Error()
  } catch { throw new MarkdownSourceError('INVALID_SIGNATURE') }
  const parser = createDocumentMarkdownParser()
  const warnings: DocumentResourceWarning[] = []
  const resources = new Map<string, CollectedMarkdownResource>()
  const seen = new Set<string>()
  const aliases = new Map<string, string>()
  const ambiguous = new Set<string>()
  let total = 0
  visitDocumentImages(parser.parse(content, {}), token => {
    snapshot.verify()
    const reference = token.attrGet('src') ?? ''
    const destination = markdownImageDestination(reference)
    if (destination.kind === 'remote') return
    const key = destination.kind === 'local' ? destination.logicalPath : reference
    if (seen.has(key)) return
    seen.add(key)
    try {
      if (destination.kind === 'invalid') throw new ResourceError(destination.code)
      const { logicalPath } = destination
      const alias = logicalPath.normalize('NFC').toLowerCase()
      const existing = aliases.get(alias)
      if (ambiguous.has(alias)) throw new ResourceError('RESOURCE_AMBIGUOUS')
      if (existing && existing !== logicalPath) {
        const previous = resources.get(existing)
        if (previous) { total -= previous.byteLength; resources.delete(existing) }
        ambiguous.add(alias)
        throw new ResourceError('RESOURCE_AMBIGUOUS')
      }
      aliases.set(alias, logicalPath)
      const target = containedFile(root, logicalPath)
      const data = readRegular(target.path, imageLimit, target.verify)
      const mime = imageMime(logicalPath, data)
      if (total + data.length > totalLimit) throw new ResourceError('RESOURCE_TOTAL_LIMIT')
      resources.set(logicalPath, { logicalPath, mime, data, contentHash: sourceHash(data), byteLength: data.length })
      total += data.length
    } catch (error) {
      const code = error instanceof ResourceError ? error.code
        : error instanceof MarkdownSourceError && error.code === 'SIZE_LIMIT_EXCEEDED' ? 'RESOURCE_SIZE_LIMIT' : 'RESOURCE_MISSING'
      warnings.push({ code, message: warningMessages[code] })
    }
    // Loss of the selected source/root is a required-source failure, not an
    // optional-image warning, even if the image reader noticed it first.
    snapshot.verify()
  })
  snapshot.verify()
  return { bytes, resources: [...resources.values()], warnings }
}

export function collectMarkdownResources(sourcePath: string) {
  const { resources, warnings } = inspectMarkdownSource(sourcePath)
  return { resources, warnings }
}
