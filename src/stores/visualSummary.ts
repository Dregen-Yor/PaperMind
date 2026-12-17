import { requirePdfDocument } from './document'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { LLMProfile } from './chat'
import type { SourceRef } from '../utils/sourceRef'
import type { PaperSummaryMode } from '../utils/paperAbstract'
import { prepareQuickSummary, QUICK_PROMPT_VERSION } from '../utils/pdfQuickSummary'
import { joinPdfContinuation, resolvePdfReferences } from '../utils/pdfSummaryReferences'
import { isParsedDocument } from '../utils/doclingDocument'
import { snapshotLlmProfile } from '../utils/llmProfile'
import { MULTIMODAL_PDF_PARSER_KEY, prepareMultimodalPdfSummary } from '../utils/multimodalPdfSummary'
import {
  pdfReportKey, parsedSummaryFingerprint, parsedSummaryProfileError, PARSED_SUMMARY_PROMPT_VERSION, requestParsedSummary,
  requireParsedSummaryProfile, type ParsedSummaryInput,
} from '../utils/parsedSummary'
import { replaceSummaryAssets, type VisualReport, type VisualSummaryResult } from '../utils/visualSummary'

export interface VisualSummaryState {
  preparing: boolean
  publishing?: boolean
  generating: boolean
  progress: string
  error: string
  content: string
  report: ParsedReport | null
  regenerationRequired?: boolean
  truncated: boolean
}

interface ParsedReport extends VisualReport {
  mode?: PaperSummaryMode
  fingerprint?: string
  reuseKey?: string
  parserKey?: string
  catalogHash?: string
  modelContent?: string
  objectAssets?: Array<{ id: string, assetId: string }>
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
    if (states.value[key]?.publishing) return
    revisions.set(key, (revisions.get(key) ?? 0) + 1)
    controllers.get(key)?.abort()
    for (const prepKey of [key, `${key}:quick`, `${key}:full`]) {
      preparationControllers.get(prepKey)?.abort(new Error('任务已取消或来源版本已变更'))
      preparationControllers.delete(prepKey)
      preparations.delete(prepKey)
    }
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
  async function preparePaper(sourceId: string, profile?: LLMProfile, mode: PaperSummaryMode = 'full') {
    const key = keyOf('paper', sourceId)
    const prepKey = `${key}:${mode}`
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
    const existing = preparations.get(prepKey)
    if (existing) return existing
    const controller = new AbortController()
    preparationControllers.set(prepKey, controller)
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
        }, controller.signal, mode)
        check(key, revision)
        return input
      } catch (cause) {
        if ((revisions.get(key) ?? 0) === revision) state.error = cause instanceof Error ? cause.message : '原文解析失败'
        throw cause
      } finally {
        if ((revisions.get(key) ?? 0) === revision) state.preparing = false
        if (preparations.get(prepKey) === task) preparations.delete(prepKey)
        if (preparationControllers.get(prepKey) === controller) preparationControllers.delete(prepKey)
      }
    })
    preparations.set(prepKey, task)
    return task
  }
  async function generate(input: ParsedSummaryInput, requestedProfile: LLMProfile, force = false, previous = '',
    sources: SourceRef[] = [], mode: PaperSummaryMode = 'full'): Promise<VisualSummaryResult> {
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
      fingerprint = await parsedSummaryFingerprint(input, profile, mode)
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
        // A restored/deleted report on disk supersedes any in-memory continuation.
        let report = input.pdf ? null : state.report
        if (!report && row?.sourceHash === input.sourceHash) {
          try { report = JSON.parse(row.payload) } catch { /* Regenerate a damaged report. */ }
        }
        if (previous && row && row.sourceHash !== input.sourceHash) {
          state.regenerationRequired = true
          throw new Error('原文版本已变化，请重新生成摘要，不能继续旧版本摘要')
        }
        const promptVersion = mode === 'quick' ? QUICK_PROMPT_VERSION : PARSED_SUMMARY_PROMPT_VERSION
        const reusable = report?.sourceHash === input.sourceHash && report.fingerprint === fingerprint
          && (report.mode ?? 'full') === mode && report.promptVersion === promptVersion
        if (reusable && report && !force && !report.truncated && !previous) {
          const paper = input.pdf ? await window.db.paperAbstract.get(input.sourceId) : null
          check(key, revision)
          if (!input.pdf || (paper?.content === report.content && !paper.truncated)) {
            state.report = report
            state.content = report.content
            state.truncated = report.truncated
            return { ...report, paper: paper ?? undefined }
          }
        }
        const sameSource = report?.sourceHash === input.sourceHash
        if (previous && sameSource && report?.parserKey && report.parserKey !== input.parserKey) {
          state.regenerationRequired = true
          throw new Error('解析版本已变化，请重新生成摘要，不能继续旧版本摘要')
        }
        // Structured summaries continue only when the caller supplied the visible partial report.
        let continuation = force ? '' : previous
        if (!force && !input.pdf && sameSource && report?.truncated
          && (!report.parserKey || report.parserKey === input.parserKey)
          && (!previous || report.content.endsWith(previous))) continuation = report.content
        let prefix = continuation
        if (input.pdf && continuation) {
          if (mode === 'quick' || report?.mode === 'quick' || !sameSource || report?.parserKey !== input.parserKey || report.catalogHash !== input.pdf.catalogHash
            || report.content !== continuation || !report.truncated || typeof report.modelContent !== 'string' || !report.modelContent) {
            state.regenerationRequired = true
            throw new Error('摘要图表目录已变化，请重新生成摘要')
          }
          prefix = report.modelContent
        }
        controller = new AbortController()
        controllers.set(key, controller)
        const multimodal = input.parserKey === MULTIMODAL_PDF_PARSER_KEY
        state.progress = mode === 'quick' ? '正在选取核心图表与相关公式…'
          : multimodal ? '正在由多模态模型生成摘要…' : '正在根据全文、图表与公式生成摘要…'
        await persistTask('summarizing')
        check(key, revision)
        const quick = mode === 'quick' ? await prepareQuickSummary(input, controller.signal) : undefined
        check(key, revision)
        if (quick) state.progress = '正在生成论文速览…'
        const result = await requestParsedSummary(input, profile, prefix, controller.signal, quick)
        check(key, revision)
        const combined = input.pdf ? joinPdfContinuation(prefix, result.content)
          : prefix ? prefix + '\n\n' + result.content : result.content
        if (input.pdf) state.progress = '正在核对引用并渲染原文图表…'
        const resolved = input.pdf
          ? await resolvePdfReferences(combined, input.sourceId, input.pdf, controller.signal,
            continuation ? report?.objectAssets : undefined, quick?.images)
          : null
        check(key, revision)
        const content = resolved?.content ?? replaceSummaryAssets(combined, new Set(
          input.document.items.flatMap(item => item.images.flatMap(image => image.assetId ? [image.assetId] : [])),
        ))
        const next: ParsedReport = {
          ...result, content, fingerprint, parserKey: input.parserKey, sourceHash: input.sourceHash, model: profile.model,
          mode, promptVersion, createdAt: Date.now(),
          ...(input.pdf && resolved ? {
            reuseKey: input.pdf.fileHash ? await pdfReportKey(input.pdf.fileHash, input.title, profile, mode) : undefined,
            catalogHash: input.pdf.catalogHash, objectAssets: resolved.objectAssets,
            ...(result.truncated ? { modelContent: combined } : {}),
          } : {}),
        }
        check(key, revision)
        const native = { sourceHash: input.sourceHash, payload: JSON.stringify(next) }
        // Publish both views of a structured report together. No transient partial report on disk.
        if (input.pdf) {
          state.publishing = true
          state.progress = '正在保存摘要…'
        }
        const paper = input.pdf ? await window.db.paperAbstract.save({
          documentId: input.sourceId, content, sources, truncated: next.truncated,
        }, native) : undefined
        if (!input.pdf) {
          await window.db.documentSummary.save({ kind: input.kind, sourceId: input.sourceId, slot: 'report', ...native })
          check(key, revision)
          await persistTask('completed')
        }
        check(key, revision)
        state.regenerationRequired = false
        state.report = next
        state.content = content
        state.truncated = next.truncated
        state.progress = next.truncated ? '摘要被截断，可继续生成' : '摘要已完成'
        return { ...next, paper, delta: continuation && content.startsWith(continuation) ? content.slice(continuation.length).trimStart() : content }
      } catch (cause) {
        if ((revisions.get(key) ?? 0) === revision) {
          state.error = cause instanceof Error ? cause.message : '摘要生成失败'
          await persistTask('failed', state.error).catch(() => {})
        }
        throw cause
      } finally {
        state.publishing = false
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
  async function generatePaper(documentId: string, requestedProfile: LLMProfile, force = false, previous = '',
    sources?: SourceRef[], mode: PaperSummaryMode = 'full') {
    const profile = snapshotLlmProfile(requestedProfile)
    const key = keyOf('paper', documentId), revision = revisions.get(key) ?? 0, state = stateFor(key)
    if (!force && !previous && !state.generating && !state.preparing && !parsedSummaryProfileError(profile)) {
      const row = await window.db.documentSummary.get('paper', documentId, 'report')
      check(key, revision)
      if (row) {
        let report: ParsedReport | null = null
        try { report = JSON.parse(row.payload) } catch { /* Rebuild damaged reports. */ }
        const version = mode === 'quick' ? QUICK_PROMPT_VERSION : PARSED_SUMMARY_PROMPT_VERSION
        if (report?.reuseKey && !report.truncated && report.promptVersion === version && report.sourceHash === row.sourceHash) {
          const source = await requirePdfDocument(documentId)
          const reuseKey = await pdfReportKey(source.sourceHash, source.title, profile, mode)
          const paper = await window.db.paperAbstract.get(documentId)
          check(key, revision)
          if (report.reuseKey === reuseKey && paper && !paper.truncated && paper.content === report.content
            && !state.generating && !state.preparing) {
            Object.assign(state, { report, content: report.content, truncated: false, error: '', progress: '摘要已完成' })
            return { ...report, paper }
          }
        }
      }
    }
    const input = await preparePaper(documentId, profile, mode)
    check(key, revision)
    state.generating = true
    try {
      return await generate(input, profile, force, previous, sources ?? [{ label: input.title, documentId }], mode)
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
