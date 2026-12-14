<template>
  <img class="msg-avatar" :src="role === 'user' ? reader : assistant" :alt="label" :title="label" />
</template>

<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ role: 'user' | 'assistant' }>()
const label = computed(() => props.role === 'user' ? '你' : 'PaperMind')
const reader = new URL('../../assets/brand/reader.svg', import.meta.url).href
const assistant = new URL('../../assets/brand/papermind.svg', import.meta.url).href
</script>
