import { createHash } from 'node:crypto'
import type { WebContents } from 'electron'
import type { LiveWebReadRequest, LiveWebSource } from '../src/types/webPreview'
import { normalizeWebEntryUrl } from '../src/utils/webPageUrl'
import { isAllowedPreviewUrl } from '../src/utils/webPreviewUrl'

export type LiveWebSnapshot = Omit<LiveWebSource, 'document'> & { html: string }

const MAX_HTML_BYTES = 8 * 1024 * 1024
const STABILITY_TIMEOUT_MS = 8_000
const liveWebGenerations = new WeakMap<WebContents, number>()

export function setLiveWebNavigationGeneration(contents: WebContents, generation: number): void {
  liveWebGenerations.set(contents, generation)
}

export function liveWebNavigationGeneration(contents: WebContents): number | undefined {
  return liveWebGenerations.get(contents)
}

type LiveProbe = {
  url: string
  title: string
  signature: string
  virtualized: boolean
  infinite: boolean
  unbounded: boolean
  reason: string
}

type SerializedLiveDocument = {
  doctype: string
  html: string
  comparisonHtml?: string
  title: string
  url: string
  signature: string
}

const WAIT_FOR_RENDERED_CONTENT = `
(async () => {
  const deadline = performance.now() + 7000
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const bounded = (promise, label) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + '未能就绪，请重试')), 2500)
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value) }, error => {
      clearTimeout(timer); reject(error)
    })
  })
  const signature = () => {
    const value = document.documentElement?.outerHTML || ''
    let hash = 2166136261
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    return value.length + ':' + (hash >>> 0).toString(16)
  }
  // A rendered article already includes off-screen paragraphs. Walking the viewport
  // can trigger sticky headers, smooth scrolling and lazy loading on the live page.
  const article = document.querySelector?.('article:has(p), main:has(p), [role=main]:has(p)')
  const staticArticle = article?.textContent.trim() && !document.querySelector(
    '[role=feed],[aria-busy=true],[aria-rowcount],[aria-rowindex],[aria-setsize],[aria-posinset],'
    + '[data-index],[data-virtualized],[class*="virtual" i],[class*="infinite-scroll" i]'
  )
  // FontFaceSet.ready can itself wait for window.load. Only scrolling probes
  // depend on final font metrics, static prose and formula markup do not.
  if (!staticArticle && document.fonts?.status !== 'loaded') {
    await bounded(document.fonts ? document.fonts.ready : Promise.resolve(), '网页字体')
  }
  // Async MathJax scripts can start after DOMContentLoaded. Give the loader
  // time to install its startup promise, retaining raw TeX if the CDN is down.
  if (document.readyState === 'interactive' && !globalThis.MathJax?.startup
    && document.querySelector?.('script#MathJax-script[src],script[async][src*="mathjax" i]')) {
    const until = performance.now() + 2000
    while (!globalThis.MathJax?.startup && document.readyState === 'interactive'
      && performance.now() < until) await sleep(40)
  }
  await bounded(globalThis.MathJax && globalThis.MathJax.startup
    ? globalThis.MathJax.startup.promise : Promise.resolve(), '网页公式')
  const scrollable = Array.from(new Set([document.scrollingElement, ...document.querySelectorAll('*')]))
    .filter(Boolean)
    .filter(element => element.scrollHeight > element.clientHeight + 8)
    .filter(element => element === document.scrollingElement
      || /auto|scroll/.test(getComputedStyle(element).overflowY))
    // Collapsed sidebars can have thousands of pixels of content but no viewport.
    // Skip non-content panes before counting probes, without changing the snapshot.
    .filter(element => element === document.scrollingElement || (element.clientHeight > 0
      && !element.closest?.('nav,aside,footer,[hidden],[aria-hidden=true],[role=navigation],[role=banner],[role=contentinfo]')))
  const probes = staticArticle ? scrollable.filter(element => element !== document.scrollingElement
    && !element.contains(article) && !article.contains(element)) : scrollable
  const candidates = probes.slice(0, 24)
  let virtualized = false
  let infinite = false
  let unbounded = probes.length > candidates.length || scrollable.some(element => element.scrollHeight > 5_000_000)
  for (const element of candidates) {
    const original = element.scrollTop
    let previousHeight = element.scrollHeight
    let previousText = element.textContent || ''
    // Virtualizers may replace DOM rows with the same text, or recycle existing
    // nodes and only change their logical index / image identity.
    const hydrated = new WeakSet()
    const absolute = value => {
      if (!value) return ''
      try { return new URL(value, document.baseURI || location.href).href } catch { return value }
    }
    const identities = () => new Map(Array.from(element.querySelectorAll('li,tr,img,[role=row],[aria-rowindex],[data-index]'), node => {
      const get = key => node.getAttribute?.(key) || ''
      const isImage = node.localName === 'img'
      const src = isImage ? absolute(get('src')) : ''
      return [node, {
        src,
        selected: isImage ? absolute(node.currentSrc) : '',
        index: [get('aria-rowindex'), get('data-index'), get('aria-posinset')].join('|'),
        lazy: [get('data-src'), get('data-original'), get('data-lazy-src')].filter(Boolean)
          .map(absolute),
      }]
    }))
    let previousRows = identities()
    let growthRounds = 0
    try {
      for (let step = 1; step <= 12; step += 1) {
        if (performance.now() >= deadline) throw new Error('网页正文范围过大，无法完整读取')
        element.scrollTop = Math.min(element.scrollHeight, step * Math.max(1, element.clientHeight))
        await sleep(40)
        if (element.scrollHeight > previousHeight + Math.max(32, element.clientHeight / 4)) {
          growthRounds += 1
          previousHeight = element.scrollHeight
        }
        const currentText = element.textContent || ''
        if (previousText && !currentText.includes(previousText) && element.scrollHeight <= previousHeight) virtualized = true
        previousText = currentText
        const rows = identities()
        for (const [node, before] of previousRows) {
          const after = rows.get(node)
          if (!after || before.index !== after.index) { virtualized = true; break }
          if (before.src === after.src && before.selected === after.selected) continue
          // A browser may resolve currentSrc after the declared source has loaded.
          if (before.src === after.src && after.selected && (!before.selected
            || hydrated.has(node) && after.selected === after.src)) continue
          // Many lazy loaders swap a single declared placeholder for the original.
          const oldImage = before.selected || before.src
          const target = after.src !== before.src ? after.src : after.selected
          const lazyLoad = !hydrated.has(node) && target && (!oldImage
            || oldImage.startsWith('data:') || before.lazy.includes(target))
          if (!lazyLoad) { virtualized = true; break }
          hydrated.add(node)
        }
        previousRows = rows
        if (element.scrollTop + element.clientHeight + 2 >= element.scrollHeight) break
      }
      if (element.scrollTop + element.clientHeight + 2 < element.scrollHeight) unbounded = true
      if (growthRounds >= 4) infinite = true
    } finally {
      element.scrollTop = original
    }
  }

  let previous = signature()
  let quietRounds = 0
  for (let attempt = 0; attempt < 12 && quietRounds < 3; attempt += 1) {
    await sleep(80)
    const next = signature()
    quietRounds = next === previous ? quietRounds + 1 : 0
    previous = next
  }
  if (quietRounds < 3) infinite = true
  const reason = virtualized
    ? '网页使用虚拟列表，无法确认完整正文'
    : infinite
      ? '网页仍在持续追加，无法确认完整正文'
      : unbounded
        ? '网页正文范围过大，无法完整读取'
        : ''
  return {
    url: location.href,
    title: document.title,
    signature: previous,
    virtualized,
    infinite,
    unbounded,
    reason,
  }
})()
`

const SERIALIZE_LIVE_DOCUMENT = `
(() => {
  const signature = value => {
    let hash = 2166136261
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    return value.length + ':' + (hash >>> 0).toString(16)
  }
  const html = document.documentElement?.outerHTML || ''
  // Chromium escapes text inside noscript only when scripting is disabled.
  // Compare in inert documents on both sides, keeping the live HTML for the model and hash.
  const comparisonHtml = document.querySelector?.('noscript')
    ? document.implementation.createHTMLDocument('').importNode(document.documentElement, true).outerHTML
    : undefined
  const doctype = document.doctype
    ? '<!DOCTYPE ' + document.doctype.name
      + (document.doctype.publicId ? ' PUBLIC "' + document.doctype.publicId + '"' : '')
      + (document.doctype.systemId ? ' "' + document.doctype.systemId + '"' : '') + '>'
    : ''
  globalThis.__papermindLiveRestore = Array.from(document.querySelectorAll('*'))
    .filter(element => element.scrollTop || element.scrollLeft)
    .map(element => [element, element.scrollLeft, element.scrollTop])
  return { doctype, html, comparisonHtml, title: document.title, url: location.href, signature: signature(html) }
})()
`

const INSPECT_LIVE_DOCUMENT = SERIALIZE_LIVE_DOCUMENT.replace(
  'globalThis.__papermindLiveRestore = Array.from(document.querySelectorAll(\'*\'))',
  'globalThis.__papermindLiveInspect = Array.from(document.querySelectorAll(\'*\'))',
)

const RESTORE_LIVE_DOCUMENT = `
(() => {
  const values = globalThis.__papermindLiveRestore || []
  for (const [element, left, top] of values) {
    if (element?.isConnected) {
      if (element.scrollLeft !== left) element.scrollLeft = left
      if (element.scrollTop !== top) element.scrollTop = top
    }
  }
  delete globalThis.__papermindLiveRestore
  delete globalThis.__papermindLiveInspect
  return true
})()
`

export function waitForLiveOperation<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds)
    promise.then(value => {
      clearTimeout(timer)
      resolve(value)
    }, error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function validateSerialized(value: unknown): SerializedLiveDocument {
  const document = value as Partial<SerializedLiveDocument> | null
  if (!document || typeof document.doctype !== 'string' || typeof document.html !== 'string'
    || (document.comparisonHtml !== undefined && typeof document.comparisonHtml !== 'string')
    || typeof document.title !== 'string' || typeof document.url !== 'string'
    || typeof document.signature !== 'string') {
    throw new Error('网页 DOM 读取失败，请重试')
  }
  return document as SerializedLiveDocument
}

async function inspectWithPausedScripts(contents: WebContents): Promise<{ document: SerializedLiveDocument; resume: () => Promise<void> }> {
  const remoteDebugger = contents.debugger
  if (!remoteDebugger) {
    const document = validateSerialized(await contents.mainFrame.executeJavaScript(INSPECT_LIVE_DOCUMENT))
    return { document, resume: async () => {} }
  }
  let attachedHere = false
  let disabled = false
  try {
    if (!remoteDebugger.isAttached()) {
      remoteDebugger.attach('1.3')
      attachedHere = true
    }
    await remoteDebugger.sendCommand('Emulation.setScriptExecutionDisabled', { value: true })
    disabled = true
    const result = await remoteDebugger.sendCommand('Runtime.evaluate', {
      expression: INSPECT_LIVE_DOCUMENT, returnByValue: true,
    }) as { result?: { value?: unknown }; exceptionDetails?: unknown }
    if (result.exceptionDetails) throw new Error('网页 DOM 读取失败，请重试')
    const document = validateSerialized(result.result?.value)
    return {
      document,
      resume: async () => {
        if (disabled) await remoteDebugger.sendCommand('Emulation.setScriptExecutionDisabled', { value: false })
        if (attachedHere && remoteDebugger.isAttached()) remoteDebugger.detach()
      },
    }
  } catch (error) {
    if (disabled) {
      try { await remoteDebugger.sendCommand('Emulation.setScriptExecutionDisabled', { value: false }) } catch {}
    }
    if (attachedHere && remoteDebugger.isAttached()) remoteDebugger.detach()
    if (!disabled) {
      const document = validateSerialized(await contents.mainFrame.executeJavaScript(INSPECT_LIVE_DOCUMENT))
      return { document, resume: async () => {} }
    }
    throw error
  }
}

export async function readStableLiveWebSource(
  contents: WebContents,
  request: LiveWebReadRequest,
  expectedGeneration: number,
  currentGeneration: () => number,
): Promise<LiveWebSnapshot> {
  if (!request || typeof request.pageId !== 'string' || !request.pageId.trim()) {
    throw new Error('网页记录无效')
  }
  const entryUrl = normalizeWebEntryUrl(request.entryUrl)
  if (!contents || contents.isDestroyed()) throw new Error('网页预览已关闭')
  const initialUrl = contents.getURL()
  if (!isAllowedPreviewUrl(initialUrl)) throw new Error('网页地址必须是无凭据的 HTTPS URL')
  if (request.finalUrl !== initialUrl || request.navigationGeneration !== expectedGeneration
    || currentGeneration() !== expectedGeneration) throw new Error('网页已变化，请重试')

  // WebContents.executeJavaScript queues until load, even after dom-ready.
  // Run on the committed frame so subresources cannot block the probe.
  const probe = await withTimeout(
    contents.mainFrame.executeJavaScript(WAIT_FOR_RENDERED_CONTENT) as Promise<LiveProbe>,
    STABILITY_TIMEOUT_MS,
    '网页内容未能稳定，请重试',
  )
  if (!probe || typeof probe.url !== 'string' || typeof probe.title !== 'string'
    || typeof probe.signature !== 'string') throw new Error('网页稳定性检查失败，请重试')
  if (probe.virtualized || probe.infinite || probe.unbounded) {
    throw new Error(probe.reason || '网页正文范围不完整，无法读取')
  }
  if (probe.url !== initialUrl || currentGeneration() !== expectedGeneration) {
    throw new Error('网页已变化，请重试')
  }

  let resumePausedScripts: () => Promise<void> = async () => {}
  let shouldRestore = false
  try {
    const frozen = validateSerialized(await contents.mainFrame.executeJavaScript(SERIALIZE_LIVE_DOCUMENT))
    shouldRestore = true
    if (currentGeneration() !== expectedGeneration || contents.getURL() !== initialUrl
      || frozen.signature !== probe.signature || frozen.url !== initialUrl) throw new Error('网页已变化，请重试')
    const html = frozen.doctype ? `${frozen.doctype}\n${frozen.html}` : frozen.html
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
      throw new Error('网页超过 8 MiB，无法完整发送')
    }

    const paused = await inspectWithPausedScripts(contents)
    resumePausedScripts = paused.resume
    const after = paused.document
    if (currentGeneration() !== expectedGeneration || contents.getURL() !== initialUrl
      || after.url !== frozen.url || after.title !== frozen.title
      || after.doctype !== frozen.doctype || (after.comparisonHtml ?? after.html) !== (frozen.comparisonHtml ?? frozen.html)) {
      throw new Error('网页已变化，请重试')
    }
    return {
      pageId: request.pageId,
      entryUrl,
      finalUrl: frozen.url,
      title: frozen.title,
      readAt: Date.now(),
      contentHash: createHash('sha256').update(html, 'utf8').digest('hex'),
      navigationGeneration: expectedGeneration,
      html,
    }
  } finally {
    try {
      await resumePausedScripts()
    } finally {
      if (shouldRestore && !contents.isDestroyed()) {
        try { await contents.mainFrame.executeJavaScript(RESTORE_LIVE_DOCUMENT) } catch {}
        if (currentGeneration() !== expectedGeneration || contents.isDestroyed() || contents.getURL() !== initialUrl) {
          throw new Error('网页已变化，请重试')
        }
      }
    }
  }
}
