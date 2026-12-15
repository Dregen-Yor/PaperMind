<script setup lang="ts">
import { Setting } from '@element-plus/icons-vue'
import type { Platform } from '../utils/sag2/decisionProviders'
defineProps<{ platform: Platform }>()
</script>

<template>
  <Setting v-if="platform === 'custom'" aria-hidden="true" />
  <svg v-else viewBox="0 0 24 24" aria-hidden="true">
    <g v-if="platform === 'ali'"><path fill="#ff6a00" d="M3 4h6L7 7 4 8v8l3 1 2 3H3q-2 0-2-2V6q0-2 2-2M21 4h-6l2 3 3 1v8l-3 1-2 3h6q2 0 2-2V6q0-2-2-2M8 11h8v2H8z"/></g>
    <g v-if="platform === 'ark'"><path fill="#2874ff" d="M11 1c3 6-8 8-7 15q1 5 7 6c-6-6 9-11 0-21"/><path fill="#27c5ef" d="M17 8c2 4-8 9-4 14q12-3 4-14"/></g>
    <g v-if="platform === 'edge'"><path fill="none" stroke="#216ce9" stroke-width="3.2" stroke-linecap="round" d="M19 9a8 8 0 1 0 0 7M4 14l15-5"/><path stroke="#18bdcc" stroke-width="3" d="m12 14 10-3"/></g>
    <g v-if="platform === 'modelink'"><path fill="none" stroke="#5563db" stroke-width="3.1" stroke-linejoin="round" d="M3 19V5l9 9 9-9v14M3 5l9 4 9-4"/></g>
    <g v-if="platform === 'router'"><path fill="none" stroke="#242a32" stroke-width="2.6" d="M1 12h4c5 0 7-7 11-7h4M5 12c5 0 7 7 11 7h4"/><path fill="#242a32" d="M16 1v8l7-4ZM16 15v8l7-4Z"/></g>
  </svg>
</template>
