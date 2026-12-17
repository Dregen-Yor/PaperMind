<template>
  <div class="reasoning-picker">
    <button ref="anchor" type="button" class="reasoning-select" :title="hint" :disabled="disabled"
      :popovertarget="menuId" aria-label="推理强度" @click="position">
      {{ labels[store.reasoningMode] }}<ArrowDown aria-hidden="true" />
    </button>
    <div ref="menu" :id="menuId" class="reasoning-menu" popover="auto" role="group" aria-label="选择推理强度">
      <button v-for="(label, mode) in labels" :key="mode" type="button" :data-mode="mode" :disabled="disabled"
        :aria-pressed="store.reasoningMode === mode" @click="change(mode)">{{ label }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId } from 'vue'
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
const menuId = useId()
const anchor = ref<HTMLButtonElement>()
const menu = ref<HTMLElement>()
function position() {
  const rect = anchor.value!.getBoundingClientRect()
  const above = rect.top > window.innerHeight - rect.bottom
  Object.assign(menu.value!.style, {
    left: Math.max(8, Math.min(rect.left, window.innerWidth - 120)) + 'px',
    top: above ? 'auto' : rect.bottom + 6 + 'px',
    bottom: above ? window.innerHeight - rect.top + 6 + 'px' : 'auto',
  })
}
async function change(mode: ReasoningMode) {
  menu.value?.hidePopover?.()
  anchor.value?.focus()
  try { await store.setReasoningMode(mode) }
  catch { ElMessage.warning('推理强度未能保存，本次会话仍然生效') }
}
</script>

<style scoped>
.reasoning-select { display: inline-flex; position: relative; align-items: center; gap: 5px; flex: none; height: 30px; padding: 0 7px; border-radius: 8px; color: var(--pine); font-size: 13px; font-weight: 500; }
.reasoning-select svg { width: 12px; height: 12px; }
.reasoning-select:hover { background: var(--bg-question); }
.reasoning-select:focus-within { outline: 2px solid var(--pine); }
.reasoning-picker { flex: none; }
.reasoning-select, .reasoning-menu button { border: 0; background: transparent; cursor: pointer; }
.reasoning-select:disabled { opacity: .55; cursor: default; }
.reasoning-menu { position: fixed; inset: auto; margin: 0; padding: 5px; width: 100px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg-base); box-shadow: 0 6px 24px #0002; }
.reasoning-menu button { display: block; width: 100%; padding: 8px; border-radius: 6px; color: var(--text-primary); font-size: 13px; }
.reasoning-menu button:hover, .reasoning-menu button[aria-pressed=true] { background: var(--bg-question); color: var(--pine); }
</style>
