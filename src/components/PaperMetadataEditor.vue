<template>
  <el-dialog :model-value="true" :title="localDocument ? '编辑文档信息' : '编辑论文信息'" width="min(520px, calc(100vw - 32px))" :close-on-click-modal="!saving" :close-on-press-escape="!saving" :show-close="!saving" :before-close="closeEditor">
    <form id="paper-metadata-form" class="metadata-form" @submit.prevent="save">
      <template v-if="!localDocument">
        <button type="button" data-inspect :disabled="scanning || saving" @click="inspect">{{ scanning ? '正在识别…' : '重新识别 PDF 信息' }}</button>
        <div v-if="suggestions" class="suggestions" role="status">
          <p>{{ suggestions.length ? '识别结果与当前信息不同，采纳后需保存。' : '没有识别到新的信息。' }}</p>
          <div v-for="item in suggestions" :key="item.key">
            <strong>{{ item.label }}</strong> {{ item.before || '未填写' }} → {{ item.value }}
            <button type="button" :data-adopt="item.key" :disabled="saving" @click="item.adopt()">采纳</button>
          </div>
        </div>
      </template>
      <label>标题<input v-model="title" :aria-label="localDocument ? '文档标题' : '论文标题'" :disabled="saving" required /></label>
      <label>作者<textarea v-model="authors" :aria-label="localDocument ? '文档作者' : '论文作者'" :disabled="saving" rows="3" /></label>
      <p class="field-hint">每行一位作者，也可用分号分隔。姓名中的逗号会保留。</p>
      <label>年份<input v-model="year" aria-label="发表年份" type="number" min="1" max="9999" step="1" :disabled="saving" placeholder="可留空" /></label>
      <label>标签<input v-model="tags" :aria-label="localDocument ? '文档标签' : '论文标签'" :disabled="saving" placeholder="用逗号、分号或换行分隔" /></label>
      <p v-if="error" role="alert" class="metadata-error">{{ error }}</p>
    </form>
    <template #footer>
      <el-button :disabled="saving" @click="closeEditor">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="!title.trim() || saving" native-type="submit" form="paper-metadata-form">保存</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref, computed, inject, onBeforeUnmount } from 'vue'
import { routerKey } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import type { LocalDocument, DocumentMetadataPatch } from '../types/document'
import { useDocumentStore } from '../stores/document'

const props = defineProps<{ paper: LocalDocument }>()
const emit = defineEmits<{ close: [] }>()
const documents = useDocumentStore()
// PDFs keep the wording users know; other formats are plain documents.
const localDocument = props.paper.type !== 'pdf'
const title = ref(props.paper.title || props.paper.sourceName || '')
const authors = ref((props.paper.creators ?? []).join('\n'))
const year = ref<string | number>(props.paper.year ? String(props.paper.year) : '')
const tags = ref((props.paper.tags ?? []).join('，'))
const original = { title: title.value, authors: authors.value, year: year.value, tags: tags.value }
const saving = ref(false)
const error = ref('')

const dirty = computed(() => title.value !== original.title || authors.value !== original.authors
  || String(year.value) !== String(original.year) || tags.value !== original.tags)
let confirming = false
async function canDiscard() {
  if (saving.value || confirming) return false
  if (!dirty.value) return true
  confirming = true
  try {
    await ElMessageBox.confirm('文档信息尚未保存，确定放弃修改？', '未保存的修改', {
      confirmButtonText: '放弃修改', cancelButtonText: '继续编辑',
    })
    return true
  } catch { return false }
  finally { confirming = false }
}
async function closeEditor() {
  if (await canDiscard()) emit('close')
}
const unregister = inject(routerKey, null)?.beforeEach(canDiscard)
function warn(event: BeforeUnloadEvent) {
  if (!dirty.value && !saving.value) return
  event.preventDefault()
  event.returnValue = ''
}
window.addEventListener('beforeunload', warn)
onBeforeUnmount(() => {
  unregister?.()
  window.removeEventListener('beforeunload', warn)
})

const scanning = ref(false)
const inspection = ref<Awaited<ReturnType<typeof window.db.document.inspectMetadata>>>()
const suggestions = computed(() => {
  const info = inspection.value
  if (!info) return
  return [
    { key: 'title', label: '标题', before: title.value, value: info.title, adopt: () => { title.value = info.title } },
    { key: 'authors', label: '作者', before: authors.value, value: info.creators.join('\n'), adopt: () => { authors.value = info.creators.join('\n') } },
    { key: 'year', label: '年份', before: String(year.value), value: String(info.year || ''), adopt: () => { year.value = String(info.year) } },
  ].filter(item => item.value && item.value !== item.before)
})
async function inspect() {
  scanning.value = true
  error.value = ''
  inspection.value = undefined
  try {
    inspection.value = await window.db.document.inspectMetadata(props.paper.id)
    documents.rememberPages(props.paper.id, inspection.value.pageCount)
  } catch { error.value = '无法识别 PDF 信息，请检查原文件后重试。' }
  finally { scanning.value = false }
}

function entries(value: string) {
  return [...new Set(value.split(/[,，;；\n]+/).map(item => item.trim()).filter(Boolean))]
}

async function save() {
  if (saving.value) return
  error.value = ''
  if (!title.value.trim()) { error.value = '请输入文档标题'; return }
  const yearText = String(year.value).trim()
  const numericYear = yearText ? Number(yearText) : 0
  if (!Number.isInteger(numericYear) || (yearText && numericYear < 1) || numericYear > 9999) {
    error.value = '年份须为 1–9999 的整数，或留空'
    return
  }
  saving.value = true
  try {
    const current = documents.getDocument(props.paper.id)
    if (!current) throw new Error('文档已不存在，请关闭编辑窗口')
    const patch: DocumentMetadataPatch = {}
    if (title.value !== original.title) patch.title = title.value.trim()
    if (authors.value !== original.authors) patch.creators = authors.value.split(/[;；\n]+/).map(name => name.trim()).filter(Boolean)
    if (String(year.value) !== String(original.year)) patch.year = numericYear
    if (tags.value !== original.tags) patch.tags = entries(tags.value)
    if ((patch.title !== undefined && (current.title || current.sourceName) !== original.title)
      || (patch.creators && current.creators.join('\n') !== original.authors)
      || (patch.year !== undefined && String(current.year || '') !== original.year)
      || (patch.tags && current.tags.join('，') !== original.tags)) {
      throw new Error('文档信息已变化，请复制修改内容后重新打开编辑窗口')
    }
    if (Object.keys(patch).length) {
      const expected: DocumentMetadataPatch = {}
      if (patch.title !== undefined) expected.title = current.title
      if (patch.creators) expected.creators = [...current.creators]
      if (patch.year !== undefined) expected.year = current.year
      if (patch.tags) expected.tags = [...current.tags]
      await documents.updateDocument(props.paper.id, patch, expected)
    }
    emit('close')
  } catch (cause) {
    error.value = `保存失败：${cause instanceof Error ? cause.message : String(cause)}。请重试。`
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.metadata-form { display: flex; flex-direction: column; gap: 16px; }
.metadata-form label { display: flex; flex-direction: column; gap: 8px; font-size: 13px; color: var(--text-secondary); }
.metadata-form input, .metadata-form textarea { width: 100%; box-sizing: border-box; padding: 9px 12px; color: var(--text-primary); background: var(--bg-surface); border: 1px solid var(--border); border-radius: 6px; font: inherit; resize: vertical; }
.metadata-form input:focus, .metadata-form textarea:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
.field-hint { margin-top: -10px; color: var(--text-muted); font-size: 12px; }
.suggestions { max-height: 25vh; overflow: auto; overflow-wrap: anywhere; white-space: pre-line; background: var(--bg-hover); padding: 10px; font-size: 13px; }
.metadata-form button { color: var(--accent); cursor: pointer; border: 1px solid var(--border); background: var(--bg-surface); border-radius: 6px; padding: 5px 8px; }
.metadata-error { color: var(--danger); font-size: 13px; }
</style>
