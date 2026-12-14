<template>
  <button type="button" class="copy-answer" aria-label="复制回答" title="复制回答" @click="copy">
    <UiIcon name="copy" :size="16" />
  </button>
</template>

<script setup lang="ts">
import { ElMessage } from 'element-plus'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ content: string }>()

async function copy() {
  try {
    await navigator.clipboard.writeText(props.content)
    ElMessage.success('已复制回答')
  } catch {
    ElMessage.error('复制失败，请选中回答后手动复制')
  }
}
</script>

<style scoped>
.copy-answer { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 0; border-radius: 6px; background: transparent; color: var(--text-muted); cursor: pointer; }
.copy-answer:hover { background: var(--bg-hover); color: var(--text-primary); }
</style>
