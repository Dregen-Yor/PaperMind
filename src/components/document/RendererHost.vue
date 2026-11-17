<template>
  <div class="renderer-host">
    <component
      :is="component"
      ref="renderer"
      :source="source"
      :generation="generation"
      @error="report"
      @position-change="emit('position-change', generation)"
      @select="select"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onErrorCaptured, onMounted, shallowRef, type Component } from 'vue'
import type { DocumentDescriptor, DocumentSelection } from '../../types/document'
import type { DocumentRendererExpose } from '../../composables/useDocumentReader'

const props = defineProps<{ component: Component; source: DocumentDescriptor; generation: number }>()
const emit = defineEmits<{
  ready: [adapter: DocumentRendererExpose, generation: number]
  error: [error: unknown, generation: number]
  'position-change': [generation: number]
  select: [selection: DocumentSelection, generation: number]
}>()
const renderer = shallowRef<DocumentRendererExpose>()
function select(selection: DocumentSelection) {
  emit('select', selection, props.generation)
}
function report(error: unknown) {
  emit('error', error, props.generation)
}
onErrorCaptured(error => {
  // Let Vue assign the exposed ref before retiring a component whose first render failed.
  void nextTick().then(() => report(error))
  return false
})
onMounted(() => {
  if (renderer.value) emit('ready', renderer.value, props.generation)
})
</script>

<style scoped>
.renderer-host { height: 100%; min-height: 0; overflow: auto; }
</style>
