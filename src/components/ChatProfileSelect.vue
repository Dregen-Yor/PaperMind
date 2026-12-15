<template>
  <button v-bind="$attrs" ref="anchor" class="profile-select" aria-label="选择对话配置" :disabled="disabled"
    :popovertarget="choices.length ? menuId : undefined" @click="prepare" :class="{ 'is-disabled': disabled || !choices.length }" :title="selected ? fullName(selected) : shortName">
    <img v-if="icon" class="profile-icon" :src="icon" alt="" />
    <Cpu v-else class="profile-icon" aria-hidden="true" />
    <span class="profile-name" aria-hidden="true">{{ shortName }}</span>
    <ArrowDown class="profile-arrow" aria-hidden="true" />
  </button>
  <div ref="menu" :id="menuId" popover="auto" class="model-menu">
    <ModelChoices :profiles="choices" :model-value="modelValue" @selected="hide" />
    <button class="manage" @click="hide(); openSettings()"><Setting />管理模型服务</button>
  </div>
</template>

<script setup lang="ts">
import ModelChoices from './ModelChoices.vue'
import { openSettings } from '../composables/useSettingsWindow'
import { Setting } from '@element-plus/icons-vue'
import { computed, ref, useId } from 'vue'
import { ArrowDown, Cpu } from '@element-plus/icons-vue'
import { modelIconUrl } from '../utils/modelIcons'
import type { LLMProfile } from '../stores/chat'

export type ChatProfileOption = Pick<LLMProfile, 'id' | 'name' | 'provider' | 'model'> & Partial<Pick<LLMProfile, 'baseUrl' | 'models' | 'apiKey'>>

defineOptions({ inheritAttrs: false })
const props = defineProps<{
  profiles: ChatProfileOption[]
  modelValue: string
  disabled?: boolean
  fallbackName?: string
}>()
const menuId = useId()
const menu = ref<HTMLElement>()
const anchor = ref<HTMLElement>()
const choices = computed(() => props.profiles.filter(p => p.provider === 'ollama' || p.apiKey === undefined || p.apiKey.trim()))
function hide() {
  menu.value?.hidePopover?.()
}
function prepare() {
  if (!choices.value.length) return openSettings()
  const rect = anchor.value!.getBoundingClientRect()
  const above = rect.top > window.innerHeight - rect.bottom
  Object.assign(menu.value!.style, {
    left: Math.max(8, Math.min(rect.left, window.innerWidth - 348)) + 'px',
    bottom: above ? window.innerHeight - rect.top + 8 + 'px' : 'auto',
    top: above ? 'auto' : rect.bottom + 8 + 'px',
    maxHeight: (above ? rect.top : window.innerHeight - rect.bottom) - 20 + 'px',
  })
}
const selected = computed(() => choices.value.find(profile => profile.id === props.modelValue))
const shortName = computed(() => selected.value?.models ? selected.value.model : selected.value?.name || (props.profiles.length ? '连接模型' : props.fallbackName || '连接模型'))
const icon = computed(() => {
  const profile = selected.value
  return profile ? modelIconUrl(profile.provider, profile.model, profile.baseUrl ?? '') : ''
})
function fullName(profile: ChatProfileOption) {
  return [profile.name, profile.provider, profile.model].join(' · ')
}
</script>

<style scoped>
.profile-select, .manage { border: 0; background: transparent; cursor: pointer; }
.profile-select { display: inline-flex; position: relative; align-items: center; gap: 6px; min-width: 0; max-width: 240px; padding: 6px 5px; border-radius: 7px; color: var(--text-secondary); font-size: 13px; font-weight: 500; }
.profile-select:not(.is-disabled):hover { background: var(--bg-hover); }
.profile-select:focus-within { outline: 2px solid var(--pine); outline-offset: 2px; }
.profile-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.profile-icon { width: 17px; height: 17px; flex: none; }
.profile-arrow { width: 12px; height: 12px; flex: none; }
.model-menu {
  position: fixed; inset: auto; margin: 0; padding: 9px; width: min(340px, 94vw);
  background: white; border: 1px solid var(--border); color: var(--text-primary);
  border-radius: 14px; box-shadow: 0 12px 48px #28241b20, 0 2px 8px #28241b0d; overflow: auto;
}
.manage { display: flex; gap: 9px; align-items: center; width: 100%; border-top: 1px solid var(--border); margin-top: 9px; padding: 12px 10px 5px; color: var(--text-secondary); font-size: 13px; }
.manage svg { width: 17px; }
.manage:hover { color: var(--pine); }
@container (max-width: 360px) {
  .profile-select { font-size: 12px; gap: 5px; }
  .profile-icon { width: 15px; height: 15px; }
}
</style>
