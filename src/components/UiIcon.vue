<template>
  <svg
    :width="size" :height="size" viewBox="0 0 24 24"
    aria-hidden="true" fill="none" stroke="currentColor"
    :stroke-width="name === 'more' ? 3 : name === 'send' ? 2.1 : 1.7"
    stroke-linejoin="round" stroke-linecap="round"
  >
    <path :d="paths[name]" />
  </svg>
</template>

<script lang="ts">
const paths = {
  compass: 'M2.5 12h19M12 2.5c6.2 5.4 6.2 13.6 0 19-6.2-5.4-6.2-13.6 0-19ZM2.5 12a9.5 9.5 0 1 0 19 0 9.5 9.5 0 1 0-19 0',
  stars: 'm12 2 3 6 6.6 1-4.8 4.6 1.1 6.6-5.9-3.1-5.9 3.1 1.1-6.6L2.4 9 9 8Z',
  shelf: 'M2 4h4v16H2ZM10 4v16M2 8h4m-4 8h4m7.5-11 4-1 4.4 15.4-4 1Z',
  chat: 'M4 16a9.6 8.4 0 1 1 4 3.1L3 21ZM8 12h.1m3.9 0h.1m3.9 0h.1',
  settings: 'm10 2-1 2.6-2 .9-2.7-.3-2 3.6 1.8 2v2.5l-1.8 2L4.4 19l2.7-.4 2 .9L10 22h4l1-2.6 2-.9 2.7.3 2-3.6-1.8-2v-2.5l1.8-2L19.6 5l-2.7.4-2-.9L14 2ZM8.6 12a3.4 3.4 0 1 0 6.8 0 3.4 3.4 0 1 0-6.8 0',
  left: 'm15 5-7 7 7 7',
  right: 'm9 5 7 7-7 7',
  down: 'm6 9 6 6 6-6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  reload: 'M20 10a8.3 8.3 0 1 0-.6 6M20 4v6h-6',
  external: 'M10 5H6q-3 0-3 3v10q0 3 3 3h10q3 0 3-3v-4M14 3h7v7m0-7L10 14',
  lock: 'M8 10V6a4 4 0 0 1 8 0v4M7 10h10q2 0 2 2v7q0 2-2 2H7q-2 0-2-2v-7q0-2 2-2Z',
  history: 'M3 4v5h5M3 9a9.1 9.1 0 1 1 1 8m8-10v5l3.5 2',
  plus: 'M5 12h14M12 5v14',
  pen: 'm17 4 3 3m-9 5-1 4 4-1 8-8-3-3ZM12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-5',
  close: 'm6 6 12 12M6 18 18 6',
  link: 'm10 14 4-4m-4-2 3.5-3.5a4.3 4.3 0 0 1 6 6L16 14M8 10l-3.5 3.5a4.3 4.3 0 0 0 6 6L14 16',
  copy: 'M15 5c0-1.6-1-2-2-2H5a2 2 0 0 0-2 2v8q0 2 2 2M10 8h8q2 0 2 2v9q0 2-2 2h-8q-2 0-2-2v-9q0-2 2-2Z',
  shield: 'M12 2 4 5v6q0 6 8 11 8-5 8-11V5ZM9 12l2 2 4-4',
  more: 'M5 12h.1m6.8 0h.1m6.9 0h.1',
  search: 'm16 16 5 5M3.7 10.5a6.8 6.8 0 1 0 13.6 0 6.8 6.8 0 1 0-13.6 0',
  upload: 'M12 15V3m-5 5 5-5 5 5M3 14v4q0 2 2 2h14q2 0 2-2v-4',
  book: 'M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5-3-10-1Zm10 1v14',
  sliders: 'M3 6h4m4 0h10M3 18h10m4 0h4M3 12h10m4 0h4M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  panel: 'M9 4v16M4.5 4h15q2 0 2 2v12q0 2-2 2h-15q-2 0-2-2V6q0-2 2-2Z',
}
</script>

<script setup lang="ts">
withDefaults(defineProps<{ name: keyof typeof paths, size?: number }>(), { size: 18 })
</script>

<style scoped>
svg { display: block; flex-shrink: 0; }
</style>
