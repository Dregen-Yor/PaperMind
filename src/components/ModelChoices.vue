<template>
  <section v-for="p in profiles" :key="p.id">
    <header><b>{{ p.name }}</b><span>{{ host(p.baseUrl) }}</span></header>
    <button v-for="model in p.models ?? [p.model]" :key="model" :data-model="model"
      :aria-pressed="modelValue === p.id && p.model === model" :disabled="pending" @click="choose(p.id, model)">
      <img v-if="modelIconUrl(p.provider, model, p.baseUrl || '')" :src="modelIconUrl(p.provider, model, p.baseUrl || '')" alt="" />
      <Cpu v-else />
      <span>{{ model }}</span>
      <Check v-if="modelValue === p.id && p.model === model" />
    </button>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { Check, Cpu } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { useChatStore } from '../stores/chat'
import { modelIconUrl } from '../utils/modelIcons'
import type { ChatProfileOption } from './ChatProfileSelect.vue'

defineProps<{ profiles: ChatProfileOption[], modelValue: string }>()
const emit = defineEmits<{ selected: [] }>()
const pending = ref(false)
function host(url?: string) {
  try { return new URL(url || '').host } catch { return '' }
}
async function choose(id: string, model: string) {
  pending.value = true
  try {
    await useChatStore().selectChatModel(id, model)
    emit('selected')
  } catch {
    ElMessage.error('未能保存模型选择，请重试')
  } finally { pending.value = false }
}
</script>

<style scoped>
header, button { display: flex; gap: 10px; align-items: center; padding: 9px 11px; }
header { justify-content: space-between; font-size: 12px; color: var(--text-secondary); }
span, b { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
button { background: transparent; border: 0; cursor: pointer; color: inherit; width: 100%; border-radius: 8px; font-size: 14px; }
button:hover { background: var(--bg-hover); }
button[aria-pressed=true] { background: #e7f0eb; color: var(--pine); }
img, svg { width: 18px; height: 18px; flex: none; }
svg:last-child { margin-left: auto; }
</style>
