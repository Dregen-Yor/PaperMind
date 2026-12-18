import { randomUUID } from 'node:crypto'
import { WEB_SUMMARY_ASSET_LIMIT, WEB_SUMMARY_TOTAL_ASSET_LIMIT, WEB_SUMMARY_PIXEL_LIMIT } from '../src/utils/webSummaryAssets'
import type { WebContents } from 'electron'
import sharp from 'sharp'
import type { LiveWebSnapshot } from './liveWebSource'
import type { ParsedSummaryInput } from '../src/utils/parsedSummary'
import { sourceMetadataFromLive } from '../src/utils/liveWebSource'
import { parseRenderedHtml, type RenderedWebResource } from './htmlSummary'
import { webSummaryAssetId, type CandidateAsset } from './webSummaryTasks'
import { liveWebNavigationGeneration, waitForLiveOperation } from './liveWebSource'

const MAX_LIVE_IMAGE_BYTES = WEB_SUMMARY_ASSET_LIMIT
const MAX_LIVE_IMAGE_PIXELS = WEB_SUMMARY_PIXEL_LIMIT
const MAX_LIVE_TOTAL_BYTES = WEB_SUMMARY_TOTAL_ASSET_LIMIT
const MAX_LIVE_IMAGES = 120

export interface PreparedLiveWebSummary {
  input: ParsedSummaryInput
  source: ReturnType<typeof sourceMetadataFromLive>
  candidates: CandidateAsset[]
}

function releaseLiveCandidates(candidates: CandidateAsset[]) {
  for (const candidate of candidates) candidate.bytes.fill(0)
  candidates.length = 0
}

async function normalizeLiveImage(bytes: Buffer): Promise<{ mime: 'image/png' | 'image/jpeg' | 'image/webp'; bytes: Buffer }> {
  if (!bytes.length || bytes.length > MAX_LIVE_IMAGE_BYTES) throw new Error('网页摘要图片大小超出安全上限')
  const image = sharp(bytes, { limitInputPixels: MAX_LIVE_IMAGE_PIXELS, failOn: 'warning' }).rotate()
  const metadata = await image.metadata()
  if (!metadata.width || !metadata.height || metadata.width * metadata.height > MAX_LIVE_IMAGE_PIXELS
    || !['png', 'jpeg', 'webp', 'gif', 'tiff', 'avif'].includes(metadata.format ?? '')) {
    throw new Error('网页摘要图片格式或像素无效')
  }
  const mime = metadata.format === 'jpeg' ? 'image/jpeg' as const
    : metadata.format === 'webp' ? 'image/webp' as const : 'image/png' as const
  const normalized = mime === 'image/jpeg' ? await image.jpeg().toBuffer()
    : mime === 'image/webp' ? await image.webp().toBuffer() : await image.png().toBuffer()
  if (!normalized.length || normalized.length > MAX_LIVE_IMAGE_BYTES) throw new Error('网页摘要图片转换后超出安全上限')
  return { mime, bytes: normalized }
}

function safeCaptureRect(value: RenderedWebResource['rect']) {
  if (!value || ![value.x, value.y, value.width, value.height].every(Number.isFinite)
    || value.x < 0 || value.y < 0 || value.width <= 0 || value.height <= 0
    || value.width > 8192 || value.height > 8192) return null
  return {
    x: Math.floor(value.x), y: Math.floor(value.y),
    width: Math.max(1, Math.ceil(value.width)), height: Math.max(1, Math.ceil(value.height)),
  }
}

type ResourceLocation = {
  rect?: RenderedWebResource['rect']
  currentSrc?: string
  pending?: boolean
  loaded?: boolean
  matched?: boolean
  computedBackgroundUrls?: string[]
}

async function locateResources(contents: WebContents, resources: RenderedWebResource[]): Promise<ResourceLocation[]> {
  const bindings = resources.map(({ path, tag, fromCssBackground }) => ({
    path,
    tag,
    fromCssBackground: !!fromCssBackground,
  }))
  return contents.mainFrame.executeJavaScript(`
    (async () => {
      const bindings = ${JSON.stringify(bindings)}
      const resolveNode = ({ path, tag }) => {
        let node = document.documentElement
        for (const index of path) node = node?.children[index]
        return node?.localName === tag ? node : null
      }
      const extractComputedBgUrls = node => {
        const bg = getComputedStyle(node).backgroundImage || ''
        if (!bg || bg === 'none' || !bg.includes('url(')) return []
        const urls = []
        for (const match of bg.matchAll(/url\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)'"\\s]+))\\s*\\)/gi)) {
          const raw = (match[1] || match[2] || match[3] || '').trim()
          if (!raw) continue
          try { urls.push(new URL(raw, document.baseURI).href) } catch {}
        }
        return urls
      }
      const pending = node => node?.localName === 'img' && node.loading !== 'lazy'
        && node.isConnected && !node.complete && !!(node.currentSrc || node.src)
      // Give in-flight images a shared grace period without issuing duplicate downloads.
      const images = bindings.map(resolveNode).filter(pending)
      const deadline = performance.now() + 2000
      while (images.some(pending) && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return bindings.map(binding => {
        const node = resolveNode(binding)
        if (!node) return {}
        const bounds = node.getBoundingClientRect()
        const x = Math.max(0, bounds.left), y = Math.max(0, bounds.top)
        const right = Math.min(innerWidth, bounds.right), bottom = Math.min(innerHeight, bounds.bottom)
        return {
          matched: true,
          rect: right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined,
          currentSrc: binding.tag === 'img' ? node.currentSrc : undefined,
          computedBackgroundUrls: binding.fromCssBackground ? extractComputedBgUrls(node) : undefined,
          pending: pending(node),
          loaded: binding.tag === 'img' && node.complete && node.naturalWidth > 0,
        }
      })
    })()
  `) as Promise<ResourceLocation[]>
}

async function readImageStream(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('网页摘要图片没有可读内容')
  let complete = false
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    if (!response.ok) throw new Error(`网页摘要图片请求失败 (${response.status})`)
    if (Number(response.headers.get('content-length')) > limit) throw new Error('网页摘要图片大小超出安全上限')
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new Error('网页摘要图片大小超出安全上限')
      chunks.push(value)
    }
    complete = true
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return bytes
  } finally {
    signal.removeEventListener('abort', abort)
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function readFrameImage(contents: WebContents, url: string, signal: AbortSignal, cacheOnly: boolean): Promise<Buffer> {
  const key = JSON.stringify('__papermindImage_' + randomUUID())
  const abort = () => {
    if (!contents.isDestroyed()) void contents.mainFrame.executeJavaScript(`globalThis[${key}]?.abort()`).catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await contents.mainFrame.executeJavaScript(`
      (async () => {
        const controller = globalThis[${key}] = new AbortController()
        const timer = setTimeout(() => controller.abort(), 15000)
        try {
          const response = await fetch(${JSON.stringify(url)}, {
            signal: controller.signal,
            ...(${cacheOnly} ? { mode: 'same-origin', cache: 'only-if-cached', redirect: 'error' } : {}),
          })
          if (!response.ok || !response.body) throw new Error('网页摘要图片读取失败')
          const reader = response.body.getReader()
          let binary = ''
          let size = 0
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.length
            if (size > ${MAX_LIVE_IMAGE_BYTES}) {
              controller.abort()
              throw new Error('网页摘要图片大小超出安全上限')
            }
            for (let i = 0; i < value.length; i += 0x8000) binary += String.fromCharCode(...value.subarray(i, i + 0x8000))
          }
          return btoa(binary)
        } finally {
          clearTimeout(timer)
          delete globalThis[${key}]
        }
      })()
    `) as string
    if (typeof result !== 'string' || result.length > Math.ceil(MAX_LIVE_IMAGE_BYTES / 3) * 4) {
      throw new Error('网页摘要图片无效')
    }
    return Buffer.from(result, 'base64')
  } finally { signal.removeEventListener('abort', abort) }
}

async function liveResourceBytes(contents: WebContents, resource: RenderedWebResource, signal: AbortSignal,
  loaded: boolean): Promise<Buffer> {
  signal.throwIfAborted()
  if (resource.kind === 'url' && resource.url) {
    const url = new URL(resource.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('网页摘要图片地址无效')
    }
    // The page cache is keyed by the top-level site. A main-process fetch
    // alone can download the same image again under a different cache key.
    if (loaded && url.origin === new URL(contents.getURL()).origin) {
      try { return await readFrameImage(contents, url.href, signal, true) }
      catch {
        signal.throwIfAborted()
        if (contents.isDestroyed() || url.origin !== new URL(contents.getURL()).origin) {
          throw new Error('网页已变化，请重试')
        }
      }
    }
    const response = await contents.session.fetch(url.href, { credentials: 'include', redirect: 'follow', signal })
    return Buffer.from(await readImageStream(response, MAX_LIVE_IMAGE_BYTES, signal))
  }
  if (resource.kind === 'blob' && resource.url) {
    if (resource.url.startsWith('data:')) {
      if (resource.url.length > MAX_LIVE_IMAGE_BYTES * 4 / 3 + 128) throw new Error('网页摘要图片大小超出安全上限')
      const match = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(resource.url)
      if (!match) throw new Error('网页摘要 data 图片无效')
      return Buffer.from(match[1], 'base64')
    }
    return readFrameImage(contents, resource.url, signal, false)
  }
  const rect = safeCaptureRect(resource.rect)
  if (!rect) throw new Error('网页摘要图形不在当前可见区域')
  const image = await contents.capturePage(rect)
  return image.toPNG()
}

/** Acquire transient images through the same live Chromium session; never writes source or candidates. */
export async function prepareLiveWebSummary(contents: WebContents, summaryId: string,
  source: LiveWebSnapshot, ownerSignal?: AbortSignal, analysis?: ReturnType<typeof parseRenderedHtml>): Promise<PreparedLiveWebSummary> {
  const timeout = AbortSignal.timeout(30_000)
  const signal = ownerSignal ? AbortSignal.any([ownerSignal, timeout]) : timeout
  signal.throwIfAborted()
  const generation = liveWebNavigationGeneration(contents)
  if (!/^[\w-]{1,128}$/.test(summaryId) || !source || contents.isDestroyed()
    || contents.getURL() !== source.finalUrl
    || generation !== undefined && generation !== source.navigationGeneration) throw new Error('网页已变化，请重试')
  // Image IDs, bytes, live rectangles and warnings belong exclusively to this summary task.
  const parsed = analysis ? structuredClone(analysis) : parseRenderedHtml(source)
  const candidates: CandidateAsset[] = []
  try {
    const locations = await waitForLiveOperation(locateResources(contents, parsed.resources), signal)
    const byId = new Map<string, CandidateAsset>()
    let totalBytes = 0
    const imageBudget = AbortSignal.timeout(6000)
    const imageSignal = AbortSignal.any([signal, imageBudget])
    const acquire = async (resource: RenderedWebResource, index: number) => {
      signal.throwIfAborted()
      if (contents.isDestroyed() || contents.getURL() !== source.finalUrl
        || generation !== undefined && liveWebNavigationGeneration(contents) !== generation) {
        throw new Error('网页已变化，请重试')
      }
      const location = locations[index]
      resource.rect = location?.rect
      if (resource.fromCssBackground) {
        // Never issue credentialed fetches for CSS background candidates unless the live element
        // resolved and its computed backgroundImage actively references this URL.
        const activeUrls = location?.computedBackgroundUrls
        if (!location?.matched || !resource.url || !activeUrls?.includes(resource.url)) {
          throw new Error('网页背景图片未在当前页面生效')
        }
      }
      if (resource.tag === 'img' && location?.currentSrc) {
        resource.url = location.currentSrc
        resource.kind = /^(blob|data):/.test(resource.url) ? 'blob' : 'url'
      }
      if (location?.pending) throw new Error('原图仍在加载，请稍后重新生成以包含此图')
      imageSignal.throwIfAborted()
      const bytes = await waitForLiveOperation(liveResourceBytes(contents, resource, imageSignal, !!location?.loaded), imageSignal)
      return normalizeLiveImage(bytes)
    }
    // Bound peak decode memory and commit results in DOM order, including duplicate IDs.
    const batchSize = 3
    for (let offset = 0; offset < parsed.resources.length; offset += batchSize) {
      const batch = parsed.resources.slice(offset, offset + batchSize)
      const results = await Promise.allSettled(batch.map((resource, i) => acquire(resource, offset + i)))
      for (const [index, result] of results.entries()) {
        const resource = batch[index]
        try {
          if (result.status === 'rejected') throw result.reason
          const normalized = result.value
          if (contents.isDestroyed() || contents.getURL() !== source.finalUrl
            || generation !== undefined && liveWebNavigationGeneration(contents) !== generation) {
            throw new Error('网页已变化，请重试')
          }
          const id = webSummaryAssetId(summaryId, normalized.mime, normalized.bytes)
          let candidate = byId.get(id)
          const duplicate = !!candidate
          if (candidate) normalized.bytes.fill(0)
          else {
            if (candidates.length >= MAX_LIVE_IMAGES || totalBytes + normalized.bytes.length > MAX_LIVE_TOTAL_BYTES) {
              normalized.bytes.fill(0)
              throw new Error('网页摘要图片总量超出安全上限')
            }
            totalBytes += normalized.bytes.length
            candidate = { id, materialId: resource.materialId, ...normalized }
            byId.set(id, candidate)
            candidates.push(candidate)
          }
          const item = parsed.document.items.find(value => value.id === resource.materialId)
          item?.images.push(duplicate ? { assetId: id } : {
            assetId: id, data: `data:${candidate.mime};base64,${candidate.bytes.toString('base64')}`,
          })
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof Error && error.message === '网页已变化，请重试') throw error
          parsed.document.warnings.push(`${resource.materialId} 图片不可用：${imageBudget.aborted ? '图片读取超时' : error instanceof Error ? error.message : '读取失败'}`)
        }
      }
    }
    if (contents.isDestroyed() || contents.getURL() !== source.finalUrl
      || generation !== undefined && liveWebNavigationGeneration(contents) !== generation) {
      throw new Error('网页已变化，请重试')
    }
    signal.throwIfAborted()
    return {
      input: {
        kind: 'web', sourceId: source.pageId, title: source.title,
        sourceHash: source.contentHash, parserKey: 'structured-live-web-v2', document: parsed.document,
      },
      source: sourceMetadataFromLive(source),
      candidates,
    }
  } catch (error) {
    releaseLiveCandidates(candidates)
    throw error
  }
}
