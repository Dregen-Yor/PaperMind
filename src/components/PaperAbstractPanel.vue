<template>
  <div class="abstract-panel">
    <div v-if="loadingCache" class="abstract-state" role="status">正在读取已保存的摘要…</div>

    <div v-else :class="report ? 'abstract-document' : 'abstract-state abstract-empty'">
      <template v-if="!report">
        <div class="abstract-mark" aria-hidden="true"><el-icon><Document /></el-icon></div>
        <h2>从原文，读懂整篇论文</h2>
        <p class="abstract-intro">生成一份带原文依据的图文摘要，梳理研究问题、方法、结果与局限。生成后会保存在本机。</p>
      </template>
      <header v-else class="abstract-document-header">
        <h2>论文摘要</h2>
        <p>{{ savedDetails }}</p>
      </header>

      <p v-if="report?.truncated" class="abstract-continuation">
        {{ needsRegeneration ? '摘要解析版本已更新，请重新生成' : '摘要尚未生成完毕' }}
      </p>
      <div :id="disclosureId" class="abstract-disclosure">
        <p>本次模型 · <strong>{{ target }}</strong></p>
        <p>生成时会将 PDF 文本和整页图片（全部页面）发送给该模型服务。{{ continuing ? '续写时还会发送已有摘要。' : '' }}请确认模型支持图片输入。</p>
        <p v-if="profileError" class="abstract-error" role="alert">{{ profileError }}</p>
      </div>
      <div class="abstract-actions">
        <el-button
          :type="report ? 'default' : 'primary'"
          :size="report ? 'small' : 'large'"
          :aria-describedby="disclosureId"
          :loading="generating"
          :disabled="generating || !!profileError"
          @click="generate"
        >
          {{ !report ? '生成摘要' : continuing ? '继续生成' : '重新生成' }}
        </el-button>
        <el-button class="model-settings" text size="small" @click="router.push('/settings')">模型设置</el-button>
      </div>
      <p v-if="generating || preparing" class="abstract-progress" role="status">{{ progress }} <el-button text size="small" @click="chatStore.stopPaperAbstract(props.documentId)">停止</el-button></p>
      <p v-if="error" class="abstract-error" role="alert">{{ error }}</p>
      <MarkdownContent v-if="report" class="abstract-content" :content="report.content" @open-source="emit('open-source', $event)" />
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
import { parsedSummaryProfileError, summaryModelLabel } from '../utils/parsedSummary'
import type { SourceRef } from '../utils/sourceRef'
import type { PaperAbstractReport } from '../utils/paperAbstract'

const props = defineProps<{ documentId: string }>()
const emit = defineEmits<{ (event: 'open-source', source: SourceRef): void }>()
const router = useRouter()
const disclosureId = useId()
const chatStore = useChatStore()
const visualStore = useVisualSummaryStore()
const cachedReport = ref<PaperAbstractReport | null>(null)
const readingCache = ref(true)
const cacheError = ref('')
const state = computed(() => chatStore.paperAbstractStates[props.documentId])
const report = computed(() => state.value?.report ?? cachedReport.value)
const loadingCache = computed(() => readingCache.value && !state.value)
const generating = computed(() => state.value?.generating ?? false)
const target = computed(() => generating.value && state.value?.target ? state.value.target : summaryModelLabel(chatStore.chatProfile))
const profileError = computed(() => generating.value ? '' : parsedSummaryProfileError(chatStore.chatProfile))
const visualState = computed(() => visualStore.states[`paper:${props.documentId}`])
const preparing = computed(() => visualState.value?.preparing ?? false)
const matchingVisualReport = computed(() => {
  const visualReport = visualState.value?.report
  return visualReport?.content === report.value?.content ? visualReport : null
})
const needsRegeneration = computed(() => {
  const parserKey = matchingVisualReport.value?.parserKey
  return Boolean(parserKey && parserKey !== MULTIMODAL_PDF_PARSER_KEY)
})
const continuing = computed(() => report.value?.truncated && !needsRegeneration.value)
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
  cachedReport.value = null
  cacheError.value = ''
  readingCache.value = true
  try {
    const saved = await window.db.paperAbstract.get(documentId)
    if (current === generation) {
      cachedReport.value = saved
      if (saved) void visualStore.load('paper', documentId).catch(() => {})
    }
  } catch (cause) {
    if (current === generation) cacheError.value = cause instanceof Error ? cause.message : '摘要读取失败，请重试'
  } finally {
    if (current === generation) readingCache.value = false
  }
}, { immediate: true })

async function generate() {
  if (generating.value || profileError.value) return
  const force = !!report.value && !continuing.value
  const documentId = props.documentId
  const current = generation
  cacheError.value = ''
  try {
    const saved = await chatStore.generatePaperAbstract(documentId, force)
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
.abstract-intro { max-width: 36ch; margin-top: 17px; font-size: 14px; line-height: 1.85; }
.abstract-disclosure { margin: 16px 0 12px; color: var(--text-secondary); font-size: 13px; line-height: 1.65; overflow-wrap: anywhere; }
.abstract-disclosure strong { color: var(--text-primary); }
.abstract-disclosure p + p { margin-top: 5px; }
.abstract-actions { display: flex; align-items: center; flex-wrap: wrap; row-gap: 6px; }
.abstract-empty .abstract-actions .el-button:first-child { min-width: 128px; }
.abstract-progress { margin-top: 18px; color: var(--text-secondary); line-height: 1.6; }
.abstract-error { margin-top: 18px; color: var(--danger); font-size: 13px; line-height: 1.6; }
.abstract-document-header { padding-bottom: 16px; border-bottom: 1px solid var(--border); }
.abstract-document-header p { margin-top: 8px; color: var(--text-muted); font-size: 12px; }
.abstract-content { padding-top: 26px; font-size: 14px; line-height: 1.9; }
.abstract-continuation { margin-top: 16px; padding: 12px 15px; border-left: 3px solid var(--gold); background: var(--gold-dim); color: var(--text-secondary); font-size: 12px; }
@media (max-width: 520px) {
  .abstract-state, .abstract-document { padding: 28px 20px 48px; }
  .abstract-empty { padding-top: 64px; }
}
</style>
