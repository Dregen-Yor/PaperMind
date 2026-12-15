<template>
  <label class="reasoning-select" :title="hint">
    <span aria-hidden="true">{{ labels[store.reasoningMode] }}</span>
    <ArrowDown aria-hidden="true" />
    <select aria-label="推理强度" :value="store.reasoningMode" :disabled="disabled" @change="change">
      <option v-for="(label, mode) in labels" :key="mode" :value="mode">{{ label }}</option>
    </select>
  </label>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { ArrowDown } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { useChatStore } from '../stores/chat'
import { reasoningParams, type ReasoningMode } from '../utils/chatReasoning'

defineProps<{ disabled?: boolean }>()
const store = useChatStore()
const labels = { fast: '快速', auto: '自动', deep: '深度' }
const hint = computed(() => Object.keys(reasoningParams(store.chatProfile, { mode: 'deep', question: '' })).length
  ? '推理强度 · 自动模式根据问题选择快速或标准推理'
  : '此模型未配置原生推理控制，快速和深度将通过回答提示调整，自动使用模型默认设置')
async function change(event: Event) {
  const mode = (event.target as HTMLSelectElement).value as ReasoningMode
  try { await store.setReasoningMode(mode) }
  catch { ElMessage.warning('推理强度未能保存，本次会话仍然生效') }
}
</script>

<style scoped>
.reasoning-select { display: inline-flex; position: relative; align-items: center; gap: 5px; flex: none; height: 30px; padding: 0 7px; border-radius: 8px; color: var(--pine); font-size: 13px; font-weight: 500; }
.reasoning-select svg { width: 12px; height: 12px; }
.reasoning-select:hover { background: var(--bg-question); }
.reasoning-select:focus-within { outline: 2px solid var(--pine); }
.reasoning-select:has(:disabled) { opacity: .55; }
select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
select:disabled { cursor: default; }
</style>
