<template>
  <div ref="footer" class="composer-footer" @keydown.esc="dismiss" @focusout="onFocusOut">
    <button
      ref="promptButton" type="button" class="composer-tool" aria-label="快捷问题" title="快捷问题"
      :disabled="disabled" :aria-expanded="active === 'prompts'" :aria-controls="active === 'prompts' ? panelId : undefined"
      @click="toggle('prompts')"
    >
      <UiIcon name="plus" :size="19" />
    </button>
    <div v-if="active === 'prompts'" :id="panelId" class="composer-popup starter-questions" role="group" aria-label="选择快捷问题">
      <button v-for="starter in starters" :key="starter.label" type="button" class="starter-question" @click="choose(starter.question)">
        {{ starter.label }}
      </button>
    </div>
    <slot />
    <button
      ref="privacyButton" type="button" class="composer-tool privacy-button" aria-label="模型与数据说明" title="模型与数据说明"
      :aria-expanded="active === 'privacy'" :aria-controls="active === 'privacy' ? panelId : undefined"
      @click="toggle('privacy')"
    >
      <UiIcon name="shield" :size="17" />
    </button>
    <section v-if="active === 'privacy'" :id="panelId" class="composer-popup privacy-note" tabindex="0" aria-label="模型与数据">
      <strong>模型与数据</strong>
      <slot name="privacy" />
    </section>
    <slot name="actions" />
  </div>
</template>

<script setup lang="ts">
import { ref, useId, watch } from 'vue'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  starters: { label: string, question: string }[]
  disabled?: boolean
}>()
const emit = defineEmits<{ choose: [question: string] }>()
const panelId = useId()
const active = ref<'prompts' | 'privacy'>()
const footer = ref<HTMLElement>()
const promptButton = ref<HTMLButtonElement>()
const privacyButton = ref<HTMLButtonElement>()

function toggle(name: 'prompts' | 'privacy') {
  active.value = active.value === name ? undefined : name
}

function choose(question: string) {
  active.value = undefined
  emit('choose', question)
}

function dismiss(event: KeyboardEvent) {
  if (!active.value) return
  event.stopPropagation()
  const trigger = active.value === 'prompts' ? promptButton : privacyButton
  active.value = undefined
  trigger.value?.focus()
}

function onFocusOut(event: FocusEvent) {
  const next = event.relatedTarget
  if (!(next instanceof Node) || !footer.value?.contains(next)) active.value = undefined
}

watch(() => props.disabled, disabled => {
  if (disabled && active.value === 'prompts') active.value = undefined
})
</script>

<style scoped>
.composer-footer { position: relative; }
.composer-tool, .starter-question {
  display: inline-flex;
  align-items: center;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
.composer-tool { flex: none; width: 32px; height: 32px; justify-content: center; }
.composer-tool:disabled { opacity: .5; cursor: default; }
.composer-tool:not(:disabled):hover, .composer-tool[aria-expanded="true"], .starter-question:hover { background: var(--bg-hover); color: var(--text-primary); }
.privacy-button { margin-left: auto; }
.composer-popup {
  position: absolute;
  z-index: 3;
  bottom: calc(100% + 8px);
  max-height: min(42vh, 260px);
  max-width: 100%;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-input);
  box-shadow: var(--shadow-card);
  font-size: 13px;
  line-height: 1.7;
}
.starter-questions { left: 0; padding: 7px; width: 186px; }
.starter-question { width: 100%; min-height: 36px; padding: 6px 10px; font-size: inherit; color: var(--text-primary); }
.privacy-note { right: 0; width: 340px; padding: 14px 16px; color: var(--text-secondary); }
.privacy-note strong { color: var(--text-primary); font-weight: 600; }
.privacy-note :slotted(p) { margin-top: 6px; }
@container thread (max-width: 360px) {
  .composer-tool { width: 28px; }
}
</style>
