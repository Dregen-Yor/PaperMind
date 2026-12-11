import fs from 'fs'
import type { DocumentRepository } from './db/document'
import { checkedManagedPath, documentResourcePath, documentSourcePath, fileStat } from './documentFiles'
import { validateDocumentId } from '../src/utils/documentValidation'
import type { LocalDocumentType } from '../src/types/document'

const sourceMime: Record<LocalDocumentType, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  markdown: 'text/markdown; charset=utf-8',
}
export function documentSourceUrl(id: string) {
  if (typeof id !== 'string') throw new Error('文档 ID 无效')
  validateDocumentId(id)
  return `papermind-document://${id.toLowerCase()}/source`
}
export function documentResourceUrl(documentId: string, resourceId: string) {
  if (typeof resourceId !== 'string') throw new Error('文档 ID 无效')
  validateDocumentId(resourceId)
  return `${documentSourceUrl(documentId).slice(0, -'/source'.length)}/resources/${resourceId}`
}
function parseUrl(input: string) {
  const url = new URL(input)
  if (url.protocol !== 'papermind-document:' || url.port || url.username || url.password || url.search || url.hash) return null
  validateDocumentId(url.hostname)
  if (url.pathname === '/source') return { host: url.hostname.toLowerCase() }
  const match = /^\/resources\/([A-Za-z0-9_-]{1,200})$/.exec(url.pathname)
  return match ? { host: url.hostname.toLowerCase(), resourceId: match[1] } : null
}
function byteRange(value: string | null, size: number): { start: number; end: number } | null | false {
  if (value === null) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2]) || size === 0) return false
  const first = Number(match[1])
  const last = Number(match[2])
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return false
  const start = match[1] ? first : Math.max(0, size - last)
  const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1
  return start < 0 || start >= size || end < start ? false : { start, end }
}
/** Main-only streaming boundary; neither source paths nor file:// URLs leave it. */
export async function serveDocumentRequest(request: Request, repository: DocumentRepository, root: string): Promise<Response> {
  const headers = new Headers({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'no-store',
  })
  let fd: number | undefined
  const close = () => {
    const opened = fd
    fd = undefined
    if (opened !== undefined) try { fs.closeSync(opened) } catch { /* Native errors must not cross the protocol. */ }
  }
  try {
    const target = parseUrl(request.url)
    if (!target) return new Response('Document not found', { status: 404, headers })
    if (request.method === 'OPTIONS') {
      headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
      headers.set('Access-Control-Allow-Headers', 'Range')
      return new Response(null, { status: 204, headers })
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      headers.set('Allow', 'GET, HEAD, OPTIONS')
      return new Response(null, { status: 405, headers })
    }
    const document = repository.getByProtocolHost(target.host)
    if (!document || document.id.toLowerCase() !== target.host) return new Response('Document not found', { status: 404, headers })
    let path: string
    let mime: string
    if (target.resourceId) {
      const resource = repository.getResource(document.id, target.resourceId)
      if (!resource || resource.documentId !== document.id || resource.id !== target.resourceId) return new Response('Resource not found', { status: 404, headers })
      path = documentResourcePath(root, document.id, resource.id, resource.mime)
      mime = resource.mime
    } else {
      path = documentSourcePath(root, document)
      mime = sourceMime[document.type]
    }
    checkedManagedPath(root, path)
    const stat = fileStat(path)
    if (!stat?.isFile()) return new Response('Document not found', { status: 404, headers })
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error()
    // Recheck parent containment after opening; stream the verified descriptor,
    // never reopen a path through a file:// fetch that can follow replacement links.
    checkedManagedPath(root, path)
    const range = request.method === 'HEAD' ? null : byteRange(request.headers.get('Range'), opened.size)
    headers.set('Accept-Ranges', 'bytes')
    headers.set('Content-Type', mime)
    if (range === false) {
      close()
      headers.set('Content-Range', `bytes */${opened.size}`)
      return new Response(null, { status: 416, headers })
    }
    let position = range?.start ?? 0
    const end = range?.end ?? opened.size - 1
    headers.set('Content-Length', String(Math.max(0, end - position + 1)))
    if (range) headers.set('Content-Range', `bytes ${position}-${end}/${opened.size}`)
    if (request.method === 'HEAD' || opened.size === 0) {
      close()
      return new Response(null, { status: 200, headers })
    }
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        try {
          const chunk = new Uint8Array(Math.min(64 * 1024, end - position + 1))
          const read = fs.readSync(fd!, chunk, 0, chunk.length, position)
          if (!read) throw new Error()
          position += read
          controller.enqueue(chunk.subarray(0, read))
          if (position > end) { close(); controller.close() }
        } catch {
          close()
          controller.error(new Error('Document could not be read'))
        }
      },
      cancel() { close() },
    })
    return new Response(stream, { status: range ? 206 : 200, headers })
  } catch {
    close()
    return new Response('Document not found', { status: 404, headers })
  }
}
