<template>
  <div class="abstract-panel">
    <div v-if="loadingCache" class="abstract-state" role="status">正在读取已保存的摘要…</div>

    <div v-else :class="report ? 'abstract-document' : 'abstract-state abstract-empty'">
      <template v-if="!report">
        <div class="abstract-mark" aria-hidden="true"><el-icon><Document /></el-icon></div>
        <h2>论文摘要</h2>
      </template>
      <header v-else class="abstract-document-header">
        <h2>论文摘要 · {{ savedMode === 'quick' ? '速览' : '精读' }}</h2>
        <p>{{ savedDetails }}</p>
      </header>

      <div class="abstract-modes" role="radiogroup" aria-label="摘要模式">
        <label>
          <input v-model="mode" type="radio" :name="modeId" value="quick" :disabled="busy">
          <span>图表速览</span>
        </label>
        <label>
          <input v-model="mode" type="radio" :name="modeId" value="full" :disabled="busy">
          <span>全文精读</span>
        </label>
      </div>
      <p v-if="report?.truncated && mode === 'full'" class="abstract-continuation">
        {{ needsRegeneration ? '原文或解析版本已变化，请重新生成' : '摘要尚未生成完毕' }}
      </p>
      <p v-if="profileError" :id="profileErrorId" class="abstract-error" role="alert">{{ profileError }}</p>
      <div class="abstract-actions">
        <el-button
          :type="report ? 'default' : 'primary'"
          :size="report ? 'small' : 'large'"
          :aria-describedby="profileError ? profileErrorId : undefined"
          :loading="busy"
          :disabled="busy || !!profileError"
          @click="generate"
        >
          {{ actionLabel }}
        </el-button>
        <el-button class="model-settings" text size="small" @click="router.push('/settings')">模型设置</el-button>
      </div>
      <p v-if="busy" class="abstract-progress" role="status">{{ progress }} <el-button v-if="!visualState?.publishing" text size="small" @click="chatStore.stopPaperAbstract(props.documentId)">停止</el-button></p>
      <p v-if="error" class="abstract-error" role="alert">{{ error }}</p>
      <MarkdownContent v-if="report" class="abstract-content" :class="{ 'quick-content': savedMode === 'quick' }"
        :content="report.content" :document-id="props.documentId" @open-source="emit('open-source', $event)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useRouter } from 'vue-router'
import { Document } from '@element-plus/icons-vue'
import MarkdownContent from './MarkdownContent.vue'
import { useChatStore } from '../stores/chat'
import { useVisualSummaryStore } from '../stores/visualSummary'
import { MULTIMODAL_PDF_PARSER_KEY } from '../utils/multimodalPdfSummary'
import { parsedSummaryProfileError } from '../utils/parsedSummary'
import type { SourceRef } from '../utils/sourceRef'
import type { PaperAbstractReport, PaperSummaryMode } from '../utils/paperAbstract'

const props = defineProps<{ documentId: string }>()
const emit = defineEmits<{ (event: 'open-source', source: SourceRef): void }>()
const router = useRouter()
const profileErrorId = useId()
const modeId = useId()
const selection = ref<PaperSummaryMode>()
const chatStore = useChatStore()
const visualStore = useVisualSummaryStore()
const cachedReport = ref<PaperAbstractReport | null>(null)
const readingCache = ref(true)
const cacheError = ref('')
const state = computed(() => chatStore.paperAbstractStates[props.documentId])
const report = computed(() => state.value?.report ?? cachedReport.value)
const loadingCache = computed(() => readingCache.value && !state.value)
const generating = computed(() => state.value?.generating ?? false)
const profileError = computed(() => generating.value ? '' : parsedSummaryProfileError(chatStore.chatProfile))
const visualState = computed(() => visualStore.states[`paper:${props.documentId}`])
const busy = computed(() => Boolean(generating.value || visualState.value?.preparing || visualState.value?.generating || visualState.value?.publishing))
const matchingVisualReport = computed(() => {
  const visualReport = visualState.value?.report
  return visualReport?.content === report.value?.content ? visualReport : null
})
const savedMode = computed(() => matchingVisualReport.value?.mode === 'quick' ? 'quick' : 'full')
const mode = computed<PaperSummaryMode>({
  get() {
    if (generating.value && state.value?.mode) return state.value.mode
    return selection.value ?? (report.value ? savedMode.value : 'quick')
  },
  set(value) { selection.value = value },
})
const needsRegeneration = computed(() => {
  const native = matchingVisualReport.value
  return Boolean(report.value?.truncated && (native?.parserKey !== MULTIMODAL_PDF_PARSER_KEY
    || !native.truncated || !native.catalogHash || !native.modelContent
    || state.value?.regenerationRequired || visualState.value?.regenerationRequired))
})
const continuing = computed(() => mode.value === 'full' && savedMode.value === 'full'
  && report.value?.truncated && !needsRegeneration.value)
const actionLabel = computed(() => {
  if (continuing.value) return '继续生成'
  if (report.value && mode.value === savedMode.value) return '重新生成'
  return mode.value === 'quick' ? '生成速览' : '生成精读'
})
const savedDetails = computed(() => {
  const details = ['已保存于本机']
  const visualReport = matchingVisualReport.value
  if (visualReport) {
    if (visualReport.model) details.push(visualReport.model)
    if (Number.isFinite(visualReport.elapsedMs)) details.push(`${(visualReport.elapsedMs / 1000).toFixed(1)}s`)
  }
  return details.join(' · ')
})
const error = computed(() => state.value?.error || visualStore.states[`paper:${props.documentId}`]?.error || cacheError.value)
const progress = computed(() => visualStore.states[`paper:${props.documentId}`]?.progress || chatStore.abstractProgress[`paper-abstract:${props.documentId}`] || '正在生成摘要…')
let generation = 0

watch(() => props.documentId, async documentId => {
  const current = ++generation
  selection.value = undefined
  cachedReport.value = null
  cacheError.value = ''
  readingCache.value = true
  try {
    const saved = await window.db.paperAbstract.get(documentId)
    if (current === generation) {
      cachedReport.value = saved
      if (saved) await visualStore.load('paper', documentId).catch(() => {})
    }
  } catch (cause) {
    if (current === generation) cacheError.value = cause instanceof Error ? cause.message : '摘要读取失败，请重试'
  } finally {
    if (current === generation) readingCache.value = false
  }
}, { immediate: true })

async function generate() {
  if (busy.value || profileError.value) return
  const force = !!report.value && !continuing.value
  const documentId = props.documentId
  const current = generation
  cacheError.value = ''
  try {
    const saved = await chatStore.generatePaperAbstract(documentId, force, mode.value)
    if (current === generation) cachedReport.value = saved
  } catch (cause) {
    if (current === generation) cacheError.value = cause instanceof Error ? cause.message : '摘要生成失败，请重试'
  }
}
</script>

<style scoped>
.abstract-panel { flex: 1; min-height: 0; overflow-y: auto; background: var(--bg-surface); }
.abstract-state, .abstract-document { max-width: 760px; margin: 0 auto; padding: 34px 32px 64px; }
.abstract-state { color: var(--text-secondary); font-size: 13px; }
.abstract-empty { padding-top: min(13vh, 112px); text-align: left; }
.abstract-mark { display: grid; place-items: center; width: 52px; height: 52px; margin-bottom: 28px; border: 1px solid var(--border-light); border-radius: 12px; color: var(--accent); background: var(--bg-base); font-size: 25px; }
.abstract-empty h2, .abstract-document-header h2 { font-family: var(--font-reading); font-size: clamp(24px, 2.5vw, 31px); font-weight: 600; line-height: 1.3; color: var(--text-primary); }
.abstract-modes { display: inline-flex; margin-top: 16px; padding: 3px; border-radius: 9px; background: var(--bg-elevated); }
.abstract-modes label { position: relative; }
.abstract-modes input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.abstract-modes span { display: block; padding: 7px 16px; border-radius: 6px; color: var(--text-secondary); font-size: 13px; }
.abstract-modes input:checked + span { background: var(--bg-surface); color: var(--accent); font-weight: 600; }
.abstract-modes input:focus-visible + span { outline: 2px solid var(--accent); outline-offset: 1px; }
.abstract-modes input:disabled { cursor: not-allowed; }
.abstract-modes input:disabled + span { opacity: .7; }
.abstract-actions { display: flex; align-items: center; flex-wrap: wrap; row-gap: 6px; margin-top: 12px; }
.abstract-empty .abstract-actions .el-button:first-child { min-width: 128px; }
.abstract-progress { margin-top: 18px; color: var(--text-secondary); line-height: 1.6; }
.abstract-error { margin-top: 18px; color: var(--danger); font-size: 13px; line-height: 1.6; }
.abstract-document-header { padding-bottom: 16px; border-bottom: 1px solid var(--border); }
.abstract-document-header p { margin-top: 8px; color: var(--text-muted); font-size: 12px; }
.abstract-content { padding-top: 26px; font-size: 14px; line-height: 1.9; }
.quick-content :deep(.paper-evidence) { margin: 1rem 0 .5rem; padding-left: 0; border-left: 0; }
.quick-content :deep(.paper-evidence--image .paper-evidence-label) { display: none; }
.quick-content :deep(.paper-evidence--image figcaption) { justify-content: flex-end; padding-top: 4px; }
.abstract-continuation { margin-top: 16px; padding: 12px 15px; border-left: 3px solid var(--gold); background: var(--gold-dim); color: var(--text-secondary); font-size: 12px; }
@media (max-width: 520px) {
  .abstract-state, .abstract-document { padding: 28px 20px 48px; }
  .abstract-empty { padding-top: 64px; }
}
</style>
