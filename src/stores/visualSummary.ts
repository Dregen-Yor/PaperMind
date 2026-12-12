import { requirePdfDocument } from './document'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { LLMProfile } from './chat'
import { ASSET_ID_PATTERN, isParsedDocument } from '../utils/doclingDocument'
import { snapshotLlmProfile } from '../utils/llmProfile'
import { MULTIMODAL_PDF_PARSER_KEY, prepareMultimodalPdfSummary, resolveCroppedSummaryAssets } from '../utils/multimodalPdfSummary'
import {
  parsedSummaryFingerprint, parsedSummaryProfileError, PARSED_SUMMARY_PROMPT_VERSION, requestParsedSummary,
  requireParsedSummaryProfile, type ParsedSummaryInput,
} from '../utils/parsedSummary'
import { replaceSummaryAssets, type VisualReport, type VisualSummaryResult } from '../utils/visualSummary'

export interface VisualSummaryState {
  preparing: boolean
  generating: boolean
  progress: string
  error: string
  content: string
  report: ParsedReport | null
  truncated: boolean
}

interface ParsedReport extends VisualReport {
  fingerprint?: string
  parserKey?: string
  cropAssets?: Array<{ assetId: string }>
}

function hasUnfinishedImage(content: string) {
  const image = /!\[[^\[\]\r\n]*(?:\](?:\(([^)\s]*))?)?$/.exec(content)
  if (!image) return false
  const destination = image[1] ?? ''
  return ['crop://', 'asset:'].some(prefix => prefix.startsWith(destination) || destination.startsWith(prefix))
}

function requireDocumentSummaryKind(kind: ParsedSummaryInput['kind']): asserts kind is 'paper' {
  if (kind !== 'paper') throw new Error('网页摘要使用独立的网页摘要历史，不再写入文档摘要缓存')
}

// Keep the existing application-owned lifecycle so jobs survive route changes.
export const useVisualSummaryStore = defineStore('visualSummary', () => {
  const states = ref<Record<string, VisualSummaryState>>({})
  const generations = new Map<string, Promise<VisualSummaryResult>>()
  const preparations = new Map<string, Promise<ParsedSummaryInput>>()
  const preparationControllers = new Map<string, AbortController>()
  const admissions = new Map<string, Promise<void>>()
  const generationQueues = new Map<string, Promise<VisualSummaryResult>>()
  const controllers = new Map<string, AbortController>()
  const revisions = new Map<string, number>()
  const sourceVersions = new Map<string, string>()
  const keyOf = (kind: string, id: string) => `${kind}:${id}`
  function stateFor(key: string) {
    states.value[key] ??= { preparing: false, generating: false, progress: '', error: '', content: '', report: null, truncated: false }
    return states.value[key]
  }
  function check(key: string, revision: number) {
    if ((revisions.get(key) ?? 0) !== revision) throw new Error('任务已取消或来源版本已变更')
  }
  function cancel(kind: 'paper' | 'web', sourceId: string) {
    const key = keyOf(kind, sourceId)
    revisions.set(key, (revisions.get(key) ?? 0) + 1)
    controllers.get(key)?.abort()
    preparationControllers.get(key)?.abort(new Error('任务已取消或来源版本已变更'))
    preparations.delete(key)
    const state = stateFor(key)
    state.preparing = false
    state.generating = false
    state.progress = '已取消'
    state.error = ''
  }
  function bindVersion(input: ParsedSummaryInput) {
    const key = keyOf(input.kind, input.sourceId), version = `${input.sourceHash}:${input.parserKey}`
    const old = sourceVersions.get(key)
    if (old && old !== version) {
      cancel(input.kind, input.sourceId)
      const state = stateFor(key)
      state.report = null
      state.content = ''
      state.truncated = false
    }
    sourceVersions.set(key, version)
  }
  async function load(kind: 'paper' | 'web', sourceId: string, sourceHash?: string) {
    requireDocumentSummaryKind(kind)
    await requirePdfDocument(sourceId)
    const key = keyOf(kind, sourceId), state = stateFor(key), revision = revisions.get(key) ?? 0
    if (sourceHash && state.report && state.report.sourceHash !== sourceHash) { state.report = null; state.content = ''; state.truncated = false }
    if (state.generating || state.preparing) return state
    const row = await window.db.documentSummary.get(kind, sourceId, 'report')
    if ((revisions.get(key) ?? 0) !== revision || state.generating || state.preparing) return state
    if (row && (!sourceHash || row.sourceHash === sourceHash)) {
      try {
        const report = JSON.parse(row.payload) as ParsedReport
        if (typeof report.content === 'string') { state.report = report; state.content = report.content; state.truncated = report.truncated }
      } catch { state.error = '已保存摘要无法读取，请重新生成' }
    }
    const task = await window.db.documentSummary.get(kind, sourceId, 'task')
    if ((revisions.get(key) ?? 0) !== revision || state.generating || state.preparing) return state
    if (task) {
      try {
        const saved = JSON.parse(task.payload)
        if (!['completed', 'failed', 'cancelled'].includes(saved.phase)) state.progress = '上次任务未完成，请重试'
        if (saved.phase === 'failed') state.error = saved.error || '上次摘要任务失败，请重试'
      } catch { /* An invalid marker must not hide a readable historical report. */ }
    }
    return state
  }
  async function prepare(input: ParsedSummaryInput, profile?: LLMProfile): Promise<ParsedSummaryInput> {
    requireDocumentSummaryKind(input.kind)
    if (profile) requireParsedSummaryProfile(profile)
    if (!isParsedDocument(input.document) || !input.document.items.length) throw new Error('原文未解析出可用于摘要的材料')
    bindVersion(input)
    await requirePdfDocument(input.sourceId)
    return input
  }
  async function preparePaper(sourceId: string, profile?: LLMProfile) {
    const key = keyOf('paper', sourceId)
    const revision = revisions.get(key) ?? 0
    const state = stateFor(key)
    // 每个调用方先检查自己的配置，再复用同一文档的准备任务。
    const error = profile ? parsedSummaryProfileError(profile) : '请先配置 PDF 摘要模型'
    if (error) {
      await requirePdfDocument(sourceId)
      check(key, revision)
      if (!state.preparing && !state.generating) state.error = error
      throw new Error(error)
    }
    const existing = preparations.get(key)
    if (existing) return existing
    const controller = new AbortController()
    preparationControllers.set(key, controller)
    state.preparing = true
    state.error = ''
    state.progress = '正在读取本地 PDF…'
    const task = Promise.resolve().then(async () => {
      try {
        check(key, revision)
        const source = await requirePdfDocument(sourceId)
        check(key, revision)
        const file = await window.db.document.readPdfSource(sourceId)
        check(key, revision)
        if (!file) throw new Error('无法读取 PDF 原文，请检查源文件')
        const input = await prepareMultimodalPdfSummary(source, file, label => {
          check(key, revision)
          state.progress = label
        }, controller.signal)
        check(key, revision)
        return input
      } catch (cause) {
        if ((revisions.get(key) ?? 0) === revision) state.error = cause instanceof Error ? cause.message : '原文解析失败'
        throw cause
      } finally {
        if ((revisions.get(key) ?? 0) === revision) state.preparing = false
        if (preparations.get(key) === task) preparations.delete(key)
        if (preparationControllers.get(key) === controller) preparationControllers.delete(key)
      }
    })
    preparations.set(key, task)
    return task
  }
  async function generate(input: ParsedSummaryInput, requestedProfile: LLMProfile, force = false, previous = ''): Promise<VisualSummaryResult> {
    requireDocumentSummaryKind(input.kind)
    const profile = snapshotLlmProfile(requestedProfile)
    const key = keyOf(input.kind, input.sourceId), state = stateFor(key)
    const prepared = prepare(input, profile)
    const revision = revisions.get(key) ?? 0
    // Reserve arrival order before asynchronous type checks and fingerprinting.
    const priorAdmission = admissions.get(key)
    let release!: () => void
    const admission = new Promise<void>(resolve => { release = resolve })
    admissions.set(key, admission)
    let fingerprint: string
    try {
      await prepared
      if (priorAdmission) await priorAdmission
      check(key, revision)
      fingerprint = await parsedSummaryFingerprint(input, profile)
      check(key, revision)
    } finally {
      release()
      if (admissions.get(key) === admission) admissions.delete(key)
    }
    const versionKey = `${key}:${revision}:${fingerprint}:${force}:${previous}`
    const ongoing = generations.get(versionKey)
    if (ongoing) return ongoing
    // Distinct model requests for one source are serialized; cache identities remain independent.
    const prior = generationQueues.get(key)
    const task = (async () => {
      if (prior) await prior.catch(() => {})
      check(key, revision)
      state.generating = true
      state.error = ''
      const persistTask = (phase: string, error?: string) => window.db.documentSummary.save({ kind: input.kind, sourceId: input.sourceId, slot: 'task', sourceHash: input.sourceHash, payload: JSON.stringify({ phase, error, model: profile.model }) })
      let controller: AbortController | undefined
      try {
        const row = await window.db.documentSummary.get(input.kind, input.sourceId, 'report')
        check(key, revision)
        let report = state.report
        if (!report && row?.sourceHash === input.sourceHash) {
          try { report = JSON.parse(row.payload) } catch { /* Regenerate a damaged report. */ }
        }
        if (previous && row && row.sourceHash !== input.sourceHash) throw new Error('原文版本已变化，请重新生成摘要，不能继续旧版本摘要')
        const reusable = report?.sourceHash === input.sourceHash && report.fingerprint === fingerprint && report.promptVersion === PARSED_SUMMARY_PROMPT_VERSION
        if (reusable && report && !force && !report.truncated && !previous) {
          state.report = report; state.content = report.content; state.truncated = report.truncated
          return report
        }
        const sameSource = report?.sourceHash === input.sourceHash
        if (previous && sameSource && report?.parserKey && report.parserKey !== input.parserKey) throw new Error('解析版本已变化，请重新生成摘要，不能继续旧版本摘要')
        const continuation = sameSource && report && report.truncated && (!report.parserKey || report.parserKey === input.parserKey)
          && (!previous || report.content.endsWith(previous)) && !force ? report.content : previous
        controller = new AbortController()
        controllers.set(key, controller)
        const multimodal = input.parserKey === MULTIMODAL_PDF_PARSER_KEY
        state.progress = multimodal ? '正在由多模态模型生成摘要…' : '正在根据全文、图表与公式生成摘要…'
        await persistTask('summarizing')
        check(key, revision)
        const result = await requestParsedSummary(input, profile, continuation, controller.signal)
        check(key, revision)
        const images = input.document.items.flatMap(item => item.images)
        const allowed = new Set(images.flatMap(image => image.assetId && (!multimodal || image.data) ? [image.assetId] : []))
        // A truncation inside a crop reference needs to join before parsing Markdown.
        const separator = multimodal && hasUnfinishedImage(continuation) ? '' : '\n\n'
        const combined = continuation ? continuation + separator + result.content : result.content
        let resolvedContent = combined
        const cropAssetIds = new Set<string>()
        if (multimodal) {
          state.progress = '正在裁剪引用图表…'
          if (continuation && sameSource && report?.parserKey === input.parserKey && report.content === continuation
            && Array.isArray(report.cropAssets)) {
            for (const asset of report.cropAssets) {
              const id = asset?.assetId
              if (typeof id === 'string' && ASSET_ID_PATTERN.test(id)) cropAssetIds.add(id)
            }
          }
          const pages: string[] = []
          const pageAssetIds: string[] = []
          for (const image of images) {
            if (image.page === undefined || !image.data || !image.assetId) continue
            pages[image.page] = image.data
            pageAssetIds[image.page] = image.assetId
          }
          const resolved = await resolveCroppedSummaryAssets(combined, pages,
            data => window.db.documentSummary.saveAsset(input.kind, input.sourceId, data),
            pageAssetIds, undefined, controller.signal,
          )
          check(key, revision)
          resolvedContent = resolved.content
          for (const id of resolved.assetIds) cropAssetIds.add(id)
          for (const id of cropAssetIds) allowed.add(id)
        }
        const content = replaceSummaryAssets(resolvedContent, allowed)
        const next: ParsedReport = {
          ...result, content, fingerprint, parserKey: input.parserKey, sourceHash: input.sourceHash, model: profile.model,
          promptVersion: PARSED_SUMMARY_PROMPT_VERSION, createdAt: Date.now(),
          // Backup validation checks ownership of every persisted assetId.
          ...(cropAssetIds.size ? { cropAssets: [...cropAssetIds].map(assetId => ({ assetId })) } : {}),
        }
        await window.db.documentSummary.save({ kind: input.kind, sourceId: input.sourceId, slot: 'report', sourceHash: input.sourceHash, payload: JSON.stringify(next) })
        check(key, revision)
        await persistTask('completed')
        check(key, revision)
        state.report = next
        state.content = content
        state.truncated = next.truncated
        state.progress = next.truncated ? '摘要被截断，可继续生成' : '摘要已完成'
        return { ...next, delta: continuation && content.startsWith(continuation) ? content.slice(continuation.length).trimStart() : content }
      } catch (cause) {
        if ((revisions.get(key) ?? 0) === revision) {
          state.error = cause instanceof Error ? cause.message : '摘要生成失败'
          await persistTask('failed', state.error).catch(() => {})
        }
        throw cause
      } finally {
        if ((revisions.get(key) ?? 0) === revision) state.generating = false
        if (controller && controllers.get(key) === controller) controllers.delete(key)
      }
    })()
    generations.set(versionKey, task)
    generationQueues.set(key, task)
    try { return await task } finally {
      if (generations.get(versionKey) === task) generations.delete(versionKey)
      if (generationQueues.get(key) === task) generationQueues.delete(key)
    }
  }
  async function generatePaper(documentId: string, requestedProfile: LLMProfile, force = false, previous = '') {
    const profile = snapshotLlmProfile(requestedProfile)
    const key = keyOf('paper', documentId), revision = revisions.get(key) ?? 0, state = stateFor(key)
    const input = await preparePaper(documentId, profile)
    check(key, revision)
    state.generating = true
    try {
      return await generate(input, profile, force, previous)
    } catch (cause) {
      if ((revisions.get(key) ?? 0) === revision) {
        state.error = cause instanceof Error ? cause.message : 'PDF 摘要失败'
        state.generating = false
      }
      throw cause
    }
  }
  return { states, prepare, generate, preparePaper, generatePaper, load, cancel }
})
