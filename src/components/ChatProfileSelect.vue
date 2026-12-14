<template>
  <label class="profile-select" :class="{ 'is-disabled': disabled || !profiles.length }" :title="selected ? fullName(selected) : shortName">
    <img v-if="icon" class="profile-icon" :src="icon" alt="" />
    <Cpu v-else class="profile-icon" aria-hidden="true" />
    <span class="profile-name" aria-hidden="true">{{ shortName }}</span>
    <ArrowDown class="profile-arrow" aria-hidden="true" />
    <select aria-label="选择对话配置" :value="modelValue" :disabled="disabled || !profiles.length" @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)">
      <option v-if="!profiles.length" value="">{{ shortName }}</option>
      <option v-for="profile in profiles" :key="profile.id" :value="profile.id">{{ fullName(profile) }}</option>
    </select>
  </label>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { ArrowDown, Cpu } from '@element-plus/icons-vue'
import { modelIconUrl } from '../utils/modelIcons'
import type { LLMProfile } from '../stores/chat'

export type ChatProfileOption = Pick<LLMProfile, 'id' | 'name' | 'provider' | 'model'> & { baseUrl?: string }

const props = defineProps<{
  profiles: ChatProfileOption[]
  modelValue: string
  disabled?: boolean
  fallbackName?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [id: string] }>()
const selected = computed(() => props.profiles.find(profile => profile.id === props.modelValue))
const shortName = computed(() => selected.value?.name || selected.value?.model || props.fallbackName || '尚未配置模型')
const icon = computed(() => {
  const profile = selected.value
  return profile ? modelIconUrl(profile.provider, profile.model, profile.baseUrl ?? '') : ''
})
function fullName(profile: ChatProfileOption) {
  return [profile.name, profile.provider, profile.model].join(' · ')
}
</script>

<style scoped>
.profile-select { display: inline-flex; position: relative; align-items: center; gap: 6px; min-width: 0; max-width: 240px; padding: 6px 5px; border-radius: 7px; color: var(--text-secondary); font-size: 13px; font-weight: 500; }
.profile-select:not(.is-disabled):hover { background: var(--bg-hover); }
.profile-select:focus-within { outline: 2px solid var(--pine); outline-offset: 2px; }
.profile-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.profile-icon { width: 17px; height: 17px; flex: none; }
.profile-arrow { width: 12px; height: 12px; flex: none; }
select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
option { background: var(--bg-surface); color: var(--text-primary); }
.is-disabled { opacity: .7; }
select:disabled { cursor: default; }
@container (max-width: 360px) {
  .profile-select { font-size: 12px; gap: 5px; }
  .profile-icon { width: 15px; height: 15px; }
}
</style>
