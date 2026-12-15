<template>
  <section class="web-abstract-panel" aria-label="网页摘要">
    <div v-if="loading" class="abstract-state" role="status">正在读取已保存的摘要…</div>
    <div v-else-if="!page" class="abstract-state" role="status">暂无网页</div>
    <div v-else class="summary-body">
      <header v-show="summaries.length" class="summary-toolbar">
        <label class="history">
          <UiIcon name="history" :size="16" />
          <select id="web-summary-history" aria-label="摘要历史" :value="selected?.id || ''" @change="selectHistory">
            <option value="" disabled>尚无摘要</option>
            <option v-for="item in summaries" :key="item.id" :value="item.id">
              {{ versionLabel(item) }}
            </option>
          </select>
          <UiIcon name="down" :size="14" />
        </label>
        <el-button v-if="selected && !headerActions" text size="small" :loading="busy" @click="emit('generate', true)">重新生成</el-button>
        <details class="privacy" @keydown.esc.prevent="closePrivacy" @focusout="closePrivacy">
          <summary aria-label="模型与数据说明" title="模型与数据说明"><UiIcon name="shield" :size="18" /></summary>
          <p>生成摘要时，网页文字和相关图片会发送给所选模型服务。本机保留网页记录、摘要及其引用图片，不保存网页正文。</p>
        </details>
      </header>

      <p v-if="busy" class="progress" role="status">
        {{ progress }} <el-button text size="small" @click="emit('stop')">停止</el-button>
      </p>
      <MarkdownContent v-if="busy && draft" class="summary-text" :content="draft" asset-source="web-summary" />
      <div v-else-if="!selected" class="abstract-state">
        <el-button type="primary" :loading="busy" :disabled="busy" @click="emit('generate', false)">生成摘要</el-button>
        <p class="disclosure">网页文字和相关图片将发送给所选模型服务。</p>
      </div>
      <article v-else-if="selected" :key="selected.id" class="abstract-document">
        <header class="summary-heading">
          <h2 v-if="!hasHeading">{{ selected.sourceTitle || page.title || '网页摘要' }}</h2>
          <details class="source">
            <summary>
              <UiIcon name="link" :size="16" /><span>{{ sourceHost }}</span><UiIcon name="down" :size="14" />
            </summary>
            <p class="source-note">读取于 {{ formatTime(selected.sourceReadAt) }} · {{ selected.sourceUrl }}</p>
            <p v-if="selected.status === 'completed' && sourceMatch === 'same'" class="source-comparison same" role="status">
              当前网页与生成时的原文一致。
            </p>
          </details>
          <p v-if="selected.status === 'completed' && sourceMatch !== 'same'" class="source-comparison" :class="sourceMatch" role="status">
            <template v-if="sourceMatch === 'changed'">原文已变化，可重新生成。</template>
            <template v-else>暂无法比较原文。{{ comparisonError || '尚未读取当前网页内容。' }}</template>
          </p>
        </header>
        <p v-if="selected.truncated" class="abstract-error" role="alert">摘要尚未生成完整。</p>
        <p v-if="!selected.content && !busy && !error" class="abstract-error" role="status">
          {{ selected.error || statusLabel(selected.status) }}
        </p>
        <p v-if="error" class="abstract-error" role="alert">{{ error }}
          <el-button v-if="!busy" text size="small" @click="emit('generate', true)">重试</el-button>
        </p>
        <MarkdownContent v-if="selected.content" web-navigation @locate-web="emit('locate-web', $event, selected)" class="summary-text" :content="cleanLegacyWebReferences(selected.content)" asset-source="web-summary" :summary-id="selected.id" />
      </article>
      <p v-if="!selected && error" class="abstract-error" role="alert">{{ error }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { cleanLegacyWebReferences } from '../utils/webCitations'
import { computed } from 'vue'
import MarkdownContent from './MarkdownContent.vue'
import UiIcon from './UiIcon.vue'
import type { WebCitationTarget } from '../types/webPreview'
import type { WebSummarySourceMatch } from '../composables/useWebSummary'
import type { LiveWebPageSummary } from '../types/webQa'
import type { WebSummaryRecord, WebSummaryStatus } from '../types/webSummary'

const props = defineProps<{
  page: LiveWebPageSummary | null
  summaries: WebSummaryRecord[]
  selected: WebSummaryRecord | null
  sourceMatch: WebSummarySourceMatch
  comparisonError: string
  busy: boolean
  loading: boolean
  progress: string
  draft?: string
  error: string
  headerActions?: boolean
}>()
const emit = defineEmits<{
  (event: 'locate-web', target: WebCitationTarget, source: WebSummaryRecord): void
  (event: 'select-summary', id: string): void
  (event: 'generate', force: boolean): void
  (event: 'stop'): void
}>()

const hasHeading = computed(() => /^\s*#\s+/.test(props.selected?.content ?? ''))
const sourceHost = computed(() => {
  const url = props.selected?.sourceUrl
  return url && URL.canParse(url) ? new URL(url).host || '网页来源' : '网页来源'
})

function closePrivacy(event: Event) {
  const details = event.currentTarget as HTMLDetailsElement
  details.open = false
}

function selectHistory(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  if (id) emit('select-summary', id)
}
function formatTime(value: number) { return new Date(value).toLocaleString('zh-CN') }
function versionLabel(item: WebSummaryRecord) {
  const time = formatTime(item.createdAt)
  return item.status === 'completed' ? time : `${time}　${statusLabel(item.status)}`
}
function statusLabel(status: WebSummaryStatus) {
  return ({ generating: '生成中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' })[status]
}
</script>

<style scoped>
.web-abstract-panel { height: 100%; min-height: 0; overflow: auto; background: var(--bg-surface); container-type: inline-size; }
.summary-body { max-width: 730px; padding: 24px 30px 64px; margin: auto; font-size: 15px; line-height: 1.85; overflow-wrap: anywhere; }
.summary-toolbar, .history, summary, .progress { display: flex; align-items: center; gap: 7px; }
.summary-toolbar { position: relative; justify-content: space-between; margin-bottom: 25px; font-size: 13px; color: var(--text-secondary); }
.history { min-width: 0; margin-right: auto; position: relative; }
.history select { min-width: 0; padding: 4px 18px 4px 0; border: 0; color: inherit; background: transparent; appearance: none; cursor: pointer; font: inherit; text-overflow: ellipsis; }
.history svg:last-child { position: absolute; right: 0; pointer-events: none; }
summary { min-height: 30px; width: fit-content; max-width: 100%; list-style: none; cursor: pointer; }
.privacy summary { width: 30px; justify-content: center; border-radius: 6px; }
.privacy summary:hover, .privacy[open] summary { background: var(--bg-hover); }
.privacy p { position: absolute; z-index: 1; right: 0; top: 35px; width: min(100%, 296px); padding: 14px; background: var(--bg-input); border: 1px solid var(--border); border-radius: 10px; box-shadow: var(--shadow-md); }
.abstract-state { padding: min(14vh, 108px) 16px 0; color: var(--text-secondary); text-align: center; font-size: 13px; }
.abstract-state .el-button { min-width: 120px; height: 38px; }
.disclosure { margin-top: 12px; font-size: 12px; }
h2, .summary-text :deep(.markdown-body > h1:first-child) { font: 600 25px/1.45 var(--font-reading); }
.summary-heading { margin-bottom: 22px; }
.source { font-size: 13px; margin-top: 4px; color: var(--pine); }
.source summary span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.source[open] summary svg:last-child { transform: rotate(180deg); }
.source-note, .source-comparison, .progress { font-size: 13px; margin: 6px 0; color: var(--text-secondary); }
.progress { position: sticky; top: 0; background: var(--bg-surface); padding: 6px 0; }
.source-comparison.same { color: var(--pine); }
.source-comparison.changed { color: var(--gold); }
.abstract-error { margin: 12px 0; color: var(--danger); font-size: 14px; }
.summary-text :deep(.markdown-body :is(h2, h3)) { margin: 24px 0 6px; font-size: 17px; font-weight: 600; }
@container (max-width: 424px) {
  .summary-body { padding: 18px 20px 48px; font-size: 14px; }
  .history { font-size: 12px; }
}
</style>
