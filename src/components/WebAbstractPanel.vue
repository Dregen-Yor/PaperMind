<template>
  <section class="web-abstract-panel" aria-label="网页摘要">
    <div v-if="loading" class="abstract-state" role="status">正在读取已保存的摘要…</div>
    <div v-else-if="!page" class="abstract-state">
      <h2>根据当前网页生成摘要</h2>
      <p>先在左侧打开网页，或从网页历史中选择一条记录。</p>
    </div>
    <template v-else>
      <header class="summary-toolbar">
        <label for="web-summary-history">摘要历史</label>
        <select id="web-summary-history" :value="selected?.id || ''" @change="selectHistory">
          <option value="">尚无摘要</option>
          <option v-for="item in summaries" :key="item.id" :value="item.id">
            {{ formatTime(item.createdAt) }} · {{ statusLabel(item.status) }}
          </option>
        </select>
      </header>

      <div v-if="!selected" class="abstract-state">
        <h2>根据当前网页生成摘要</h2>
        <p>PaperMind 会读取此刻渲染完成的网页，并将内容发送给所选模型服务；网页正文不会保存。</p>
        <el-button type="primary" size="large" :loading="busy" @click="emit('generate', false)">根据当前网页生成摘要</el-button>
        <p v-if="busy" role="status">{{ progress }} <el-button text size="small" @click="emit('stop')">停止</el-button></p>
        <p v-if="error" class="abstract-error" role="alert">{{ error }}</p>
      </div>

      <article v-else class="abstract-document">
        <div class="summary-heading">
          <h2>网页摘要</h2>
          <el-button text size="small" :loading="busy" @click="emit('generate', true)">根据当前网页重新生成摘要</el-button>
          <p class="source-note">读取于 {{ formatTime(selected.sourceReadAt) }} · {{ selected.sourceUrl }}</p>
          <p v-if="selected.status === 'completed'" class="source-comparison" :class="sourceMatch" role="status">
            <template v-if="sourceMatch === 'same'">当前网页与生成此摘要时的原文一致。</template>
            <template v-else-if="sourceMatch === 'changed'">原文已变化。可根据当前网页重新生成摘要。</template>
            <template v-else>暂无法比较原文。{{ comparisonError || '尚未读取当前网页内容。' }}</template>
          </p>
        </div>
        <p v-if="busy" role="status">{{ progress }} <el-button text size="small" @click="emit('stop')">停止</el-button></p>
        <p v-if="selected.truncated" class="abstract-error">摘要尚未生成完整。</p>
        <p v-if="error" class="abstract-error" role="alert">{{ error }}</p>
        <MarkdownContent v-if="selected.content" :content="selected.content" asset-source="web-summary" :summary-id="selected.id" :key="selected.id" />
        <p v-else class="abstract-error">{{ selected.error || statusLabel(selected.status) }}</p>
      </article>
    </template>
  </section>
</template>

<script setup lang="ts">
import MarkdownContent from './MarkdownContent.vue'
import type { WebSummarySourceMatch } from '../composables/useWebSummary'
import type { LiveWebPageSummary } from '../types/webQa'
import type { WebSummaryRecord, WebSummaryStatus } from '../types/webSummary'

defineProps<{
  page: LiveWebPageSummary | null
  summaries: WebSummaryRecord[]
  selected: WebSummaryRecord | null
  sourceMatch: WebSummarySourceMatch
  comparisonError: string
  busy: boolean
  loading: boolean
  progress: string
  error: string
}>()
const emit = defineEmits<{
  (event: 'select-summary', id: string): void
  (event: 'generate', force: boolean): void
  (event: 'stop'): void
}>()

function selectHistory(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  if (id) emit('select-summary', id)
}
function formatTime(value: number) { return new Date(value).toLocaleString('zh-CN') }
function statusLabel(status: WebSummaryStatus) {
  return ({ generating: '生成中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' })[status]
}
</script>

<style scoped>
.web-abstract-panel { height: 100%; overflow-y: auto; background: var(--bg-surface); }
.summary-toolbar { display: flex; align-items: center; gap: 10px; padding: 14px 24px; border-bottom: 1px solid var(--border); color: var(--text-muted); font-size: 12px; }
.summary-toolbar select { min-width: 0; flex: 1; padding: 7px 9px; border: 1px solid var(--border); border-radius: 5px; background: var(--bg-base); color: var(--text-primary); }
.abstract-state, .abstract-document { max-width: 760px; margin: 0 auto; padding: 34px 32px 64px; font-size: 14px; line-height: 1.85; color: var(--text-secondary); }
.abstract-state { padding-top: min(13vh, 112px); }
h2 { margin: 0; font-family: var(--font-reading); font-size: clamp(24px, 2.5vw, 31px); font-weight: 600; line-height: 1.3; color: var(--text-primary); }
p { margin: 17px 0; }
.source-note, .source-comparison { flex-basis: 100%; margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.source-note { color: var(--text-muted); }
.source-comparison { padding: 6px 10px; border-radius: 5px; background: var(--bg-elevated); }
.source-comparison.same { color: var(--success); background: var(--success-dim); }
.source-comparison.changed { color: var(--accent); background: var(--accent-dim); }
.abstract-error { color: var(--danger); }
.summary-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 26px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
@media (max-width: 520px) { .abstract-state, .abstract-document { padding: 28px 20px 48px; } }
</style>
