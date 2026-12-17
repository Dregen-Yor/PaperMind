<template>
  <div class="reading-map-view">
    <header class="map-heading">
      <h1>阅读星图</h1>
      <button type="button" data-action="refresh-map" :disabled="loading || opening" @click="refresh">{{ loading ? '读取中…' : '刷新资料' }}</button>
    </header>
    <div class="map-workspace">
      <aside class="map-filters" aria-label="星图筛选">
        <label class="map-search"><UiIcon name="search" :size="16" /><input aria-label="搜索资料标题" type="search" :value="query" placeholder="搜索标题" @input="setQuery(($event.target as HTMLInputElement).value)" /></label>
        <button v-for="filter in filters" :key="filter.value" type="button" :data-filter="filter.value" :aria-pressed="source === filter.value" @click="setFilter(filter.value)">
          <span>{{ filter.label }}</span><small>{{ count(filter.value) }}</small>
        </button>
      </aside>
      <section class="map-stage" aria-label="本地阅读星空" :aria-busy="loading || opening">
        <ReadingStarMap :stars="visible" :total="stars.length" :disabled="opening" @open="openStar" />
        <div v-if="loading" class="map-message" role="status">正在读取本地资料…</div>
        <div v-else-if="error" class="map-message error" role="alert"><strong>资料暂时无法打开</strong><p>{{ error }}</p></div>
        <div v-else-if="!stars.length" class="map-message" data-state="empty"><strong>暂无已保存的资料</strong><router-link to="/library">打开文献库</router-link></div>
        <div v-else-if="!visible.length" class="map-message" data-state="no-results"><strong>没有匹配的资料</strong><button type="button" @click="clearFilters">清除筛选</button></div>
        <footer class="map-status" aria-live="polite"><span>{{ visible.length }} / {{ stars.length }} 份资料<span v-if="opening"> · 正在打开…</span></span></footer>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import UiIcon from '../components/UiIcon.vue'
import ReadingStarMap from '../components/ReadingStarMap.vue'
import { buildReadingMap, filterReadingMap, readingMapTarget, type ReadingFilter, type ReadingStar } from '../utils/readingMap'

const route = useRoute()
const router = useRouter()
const stars = ref<ReadingStar[]>([])
const loading = ref(true)
const opening = ref(false)
const error = ref('')
let generation = 0
const filters: Array<{ value: ReadingFilter; label: string }> = [
  { value: 'all', label: 'PDF 与网页' }, { value: 'web', label: '网页' }, { value: 'pdf', label: 'PDF' },
]
const source = computed<ReadingFilter>(() => route.query.source === 'web' || route.query.source === 'pdf' ? route.query.source : 'all')
const query = computed(() => typeof route.query.q === 'string' ? route.query.q : '')
const visible = computed(() => filterReadingMap(stars.value, source.value, query.value))
const count = (filter: ReadingFilter) => filter === 'all' ? stars.value.length : stars.value.filter(star => star.source === filter).length
function setFilter(value: ReadingFilter) { void router.replace({ query: { ...route.query, source: value === 'all' ? undefined : value } }) }
function setQuery(value: string) { void router.replace({ query: { ...route.query, q: value || undefined } }) }
function clearFilters() { void router.replace({ query: {} }) }

async function refresh() {
  const version = ++generation
  loading.value = true
  error.value = ''
  try {
    const [papers, pages, conversations] = await Promise.all([window.db.document.list().then(documents => documents.filter(document => document.type === 'pdf')), window.db.webQa.listPages(), window.db.chat.listConversations()])
    if (version === generation) stars.value = buildReadingMap(papers, pages, conversations)
  } catch (cause) {
    if (version === generation) error.value = cause instanceof Error ? cause.message : '本地资料读取失败'
  } finally { if (version === generation) loading.value = false }
}

async function openStar(star: ReadingStar) {
  if (opening.value || loading.value) return
  const version = generation
  opening.value = true
  error.value = ''
  try {
    const exists = star.source === 'pdf' ? await window.db.document.get(star.sourceId)
      : (await window.db.webQa.listPages()).find(page => page.id === star.sourceId)
    if (version !== generation) return
    if (!exists) throw new Error('这份资料已不存在，刷新星图后重试。')
    await router.push(readingMapTarget(star))
  } catch (cause) { if (version === generation) error.value = cause instanceof Error ? cause.message : '资料未能打开，请重试。' }
  finally { if (version === generation) opening.value = false }
}
onMounted(refresh)
onBeforeUnmount(() => { generation++ })
</script>

<style scoped>
.reading-map-view { height: 100%; display: flex; flex-direction: column; min-height: 0; background: var(--bg-base); }
.map-heading { padding: 30px 30px 22px; display: flex; align-items: center; justify-content: space-between; gap: 18px; }
h1 { font-size: 26px; font-weight: 600; }
button { cursor: pointer; font: inherit; }
.map-heading > button { border: 1px solid var(--border); background: var(--bg-input); border-radius: 8px; padding: 8px 14px; color: var(--text-secondary); font-size: 13px; }
.map-workspace { display: flex; flex: 1; min-height: 0; padding: 0 24px 24px 0; }
.map-filters { display: flex; flex-direction: column; width: 198px; padding: 0 20px 20px 24px; flex-shrink: 0; gap: 6px; overflow-y: auto; }
.map-filters > button { display: flex; width: 100%; justify-content: space-between; align-items: center; border: 0; border-radius: 8px; padding: 10px 12px; color: var(--text-secondary); background: transparent; font-size: 14px; }
.map-filters > button:hover, .map-heading > button:hover { background: var(--bg-hover); }
.map-filters > button[aria-pressed=true] { background: var(--accent-dim); color: var(--accent); font-weight: 500; }
.map-filters small { font-size: 12px; font-variant-numeric: tabular-nums; }
.map-search { display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: var(--bg-elevated); border-radius: 8px; color: var(--text-muted); margin-bottom: 12px; }
.map-search input { width: 100%; min-width: 0; border: none; background: transparent; color: var(--text-primary); font-size: 13px; }
.map-search input::placeholder { color: var(--text-muted); }
.map-search:focus-within { box-shadow: inset 0 0 0 1px var(--pine); }
.map-stage { position: relative; flex: 1; min-width: 0; min-height: 0; background: #080f22; border-radius: 12px; overflow: hidden; box-shadow: 0 10px 28px #10162c20; }
.map-message { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 16px; padding: 38px; text-align: center; color: #b6c8df; background: #080f22c9; pointer-events: none; }
.map-message p { max-width: 410px; font-size: 12px; line-height: 1.8; }
.map-message strong { color: #e4eefa; font-size: 17px; font-weight: 500; letter-spacing: 1px; }
.map-message button, .map-message a { pointer-events: auto; color: #bcd8ff; background: #1a2b49; border: 1px solid #3b506c; border-radius: 6px; padding: 9px 16px; font-size: 12px; }
.map-message.error strong { color: #f0c9a8; }
.map-status { pointer-events: none; position: absolute; bottom: 0; left: 0; right: 0; padding: 16px 22px; display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: #aabbce; background: linear-gradient(transparent, #080f22); }
input:focus-visible { outline: none; }
button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
button:disabled { cursor: wait; opacity: .6; }
@media (max-width: 900px) {
  .map-heading { padding: 20px; }
  .map-workspace { padding: 0 14px 14px 0; }
  .map-filters { width: 160px; padding: 0 14px; }
}
@media (max-width: 600px) {
  h1 { font-size: 21px; }
  .map-workspace { flex-direction: column; padding: 0 12px 12px; }
  .map-filters { width: 100%; padding: 0 0 12px; flex-direction: row; flex-wrap: wrap; align-items: center; overflow: visible; }
  .map-filters > button { width: auto; flex: 1; gap: 6px; font-size: 13px; padding: 9px; }
  .map-search { margin: 0; width: 100%; }
  .map-status { padding: 12px; }
}
</style>
