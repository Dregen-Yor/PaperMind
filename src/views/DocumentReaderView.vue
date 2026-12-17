<template>
  <DocumentReaderShell ref="reader" :document="source" :registry="registry" @page-count="documentStore.rememberPages" @recovery="recover" @select="onSelection">
    <template #heading>
      <h1 class="reader-title font-display" :title="entry?.title || entry?.sourceName">{{ entry?.title || entry?.sourceName || '文档阅读' }}</h1>
      <p v-if="entry && (entry.creators.length || entry.year)" class="reader-meta">
        {{ entry.creators.slice(0, 2).join(', ') }}<span v-if="entry.year" :class="{ separated: entry.creators.length }">{{ entry.year }}</span>
      </p>
    </template>
    <template #header-actions>
      <el-select v-if="entry" :model-value="entry.status" class="reading-status" size="small" aria-label="阅读状态" @update:model-value="updateStatus">
        <el-option label="未读" value="unread" /><el-option label="在读" value="reading" /><el-option label="已读" value="done" />
      </el-select>
    </template>
    <template #empty>
      <p>{{ opening ? '正在打开文档…' : fileError || '未找到这份文档' }}</p>
      <template v-if="!opening && missingSource">
        <p v-if="!canRepair">这份文档没有可信的原文件哈希，无法安全补回；请使用包含原文件的备份恢复。</p>
        <template v-else>
          <p>选择同一份原文件补回，保留当前文档的批注、笔记和对话。</p>
          <button type="button" class="repair-source-button" data-action="repair" :disabled="repairing" @click="repairSource">{{ repairing ? '正在补回…' : '选择原始文件补回' }}</button>
        </template>
      </template>
      <button v-if="!opening" type="button" class="back-button" @click="router.push('/library')">返回文献库</button>
    </template>
    <template v-if="isPdf" #qa>
      <p v-if="conversationNotice" class="conversation-notice" role="status">{{ conversationNotice }}</p>
      <div class="chat-header">
        <el-select v-model="activeConversationId" size="small" placeholder="选择对话" aria-label="当前论文对话" class="conversation-select">
          <el-option v-for="conversation in conversations" :key="conversation.id" :label="conversation.title" :value="conversation.id" />
        </el-select>
        <el-button size="small" text aria-label="新建论文对话" title="新建对话" @click="createConversation"><UiIcon name="pen" :size="17" /></el-button>
      </div>
      <ChatPanel ref="chatPanel" :conversation="activeConversation" @create="createConversation" @open-source="openSource" />
    </template>
    <template v-if="isPdf" #summary>
      <PaperAbstractPanel :document-id="documentId" @open-source="openSource" />
    </template>
    <template v-if="isPdf" #notes="{ navigate }">
      <NotesPanel
        :document-id="documentId"
        @jump="h => h.documentId === documentId && navigate({
          position: { mode: 'page', page: h.pageNum },
          highlightId: h.id,
        })"
      />
    </template>
  </DocumentReaderShell>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import UiIcon from '../components/UiIcon.vue'
import DocumentReaderShell from '../components/document/DocumentReaderShell.vue'
import ChatPanel from '../components/ChatPanel.vue'
import PaperAbstractPanel from '../components/PaperAbstractPanel.vue'
import NotesPanel from '../components/NotesPanel.vue'
import { createDocumentRendererRegistry, type DocumentRecoveryAction } from '../composables/useDocumentReader'
import { useDocumentStore } from '../stores/document'
import { useChatStore } from '../stores/chat'
import type { DocumentDescriptor, DocumentLocation, DocumentSelection, LocalDocument } from '../types/document'
import { sourceFromRouteQuery, sourceRouteQuery, type SourceRef } from '../utils/sourceRef'
import { latestPaperConversation } from '../utils/readingMap'

const route = useRoute()
const router = useRouter()
const documentStore = useDocumentStore()
const chatStore = useChatStore()
const documentId = computed(() => String(route.params.documentId ?? ''))
const entry = computed(() => documentStore.getDocument(documentId.value))
const isPdf = computed(() => entry.value?.type === 'pdf')
const source = shallowRef<DocumentDescriptor | null>(null)
const reader = ref<InstanceType<typeof DocumentReaderShell>>()
const chatPanel = ref<InstanceType<typeof ChatPanel>>()
const opening = ref(true)
const missingSource = ref(false)
const repairing = ref(false)
const fileError = ref('')
const canRepair = computed(() => /^[a-f0-9]{64}$/i.test(entry.value?.sourceHash ?? ''))
const routeGeneration = ref(0)
const registry = createDocumentRendererRegistry([
  { type: 'pdf', load: () => import('../components/document/PdfDocumentRenderer.vue') },
  { type: 'markdown', load: () => import('../components/document/MarkdownDocumentRenderer.vue') },
  { type: 'docx', load: () => import('../components/document/DocxDocumentRenderer.vue') },
])
const activeConversationId = ref('')
const conversations = computed(() => chatStore.conversations.filter(conversation => isPdf.value && conversation.documentIds.includes(documentId.value)))
const activeConversation = computed(() => conversations.value.find(conversation => conversation.id === activeConversationId.value) ?? null)
const conversationNotice = computed(() => typeof route.query.conversation === 'string' && !conversations.value.some(conversation => conversation.id === route.query.conversation)
  ? '此会话已不存在或不属于当前论文，已回到当前论文的可用对话。' : '')
function routeConversationId() {
  return typeof route.query.conversation === 'string'
    ? latestPaperConversation(chatStore.conversations, documentId.value, route.query.conversation)?.id
    : conversations.value[0]?.id
}
function locationFor(ref: SourceRef): DocumentLocation {
  return { position: { mode: 'page', page: ref.startPage! + 1 }, ...(ref.quote ? { quote: ref.quote } : {}), ...(ref.region ? { region: ref.region } : {}) }
}
// Bind callbacks to their originating route so late panel events cannot navigate a replacement document.
const openSource = computed(() => {
  const generation = routeGeneration.value
  const id = documentId.value
  return (ref: SourceRef) => {
    if (generation !== routeGeneration.value || !isPdf.value) return
    const targetId = ref.documentId
    if (!targetId || !Number.isSafeInteger(ref.startPage) || ref.startPage! < 0) return
    if (targetId === id) void reader.value?.navigate(locationFor(ref))
    else void router.push({ path: '/library/' + encodeURIComponent(targetId), query: sourceRouteQuery(ref) })
  }
})
async function updateStatus(status: LocalDocument['status']) {
  if (entry.value) await documentStore.updateDocument(entry.value.id, { status })
}
let creating: { generation: number; promise: Promise<void> } | undefined
async function createConversation() {
  const generation = routeGeneration.value
  const id = documentId.value
  if (!isPdf.value || !chatStore.loaded) return
  if (creating?.generation === generation) return creating.promise
  const promise = (async () => {
    const conversation = await chatStore.newConversation('对话 ' + (conversations.value.length + 1), [id])
    if (generation === routeGeneration.value && id === documentId.value) activeConversationId.value = conversation.id
    else void chatStore.discardEmptyConversation(conversation.id)
  })()
  creating = { generation, promise }
  try { await promise } finally { if (creating?.promise === promise) creating = undefined }
}
async function onSelection(selection: DocumentSelection) {
  const generation = routeGeneration.value
  if (!activeConversation.value) await createConversation()
  if (generation !== routeGeneration.value || !isPdf.value) return
  await reader.value?.showExtension('qa')
  await nextTick()
  if (generation === routeGeneration.value) chatPanel.value?.addContext(selection.text)
}
async function loadSource(generation: number) {
  const initial = entry.value
  if (!initial) return
  const { id, type, sourceHash, sourceSize } = initial
  const url = await window.db.document.sourceUrl(id)
  if (generation !== routeGeneration.value || documentId.value !== id) return
  // Source identity is fixed across the request; editable metadata must be read after it.
  const document = documentStore.getDocument(id)
  if (!document || document.type !== type || document.sourceHash !== sourceHash || document.sourceSize !== sourceSize) return
  if (!url) {
    missingSource.value = true
    fileError.value = '找不到原文件。'
  } else {
    source.value = { id: document.id, type: document.type, title: document.title, sourceName: document.sourceName,
      sourceHash: document.sourceHash, sourceSize: document.sourceSize, sourceUrl: url }
    missingSource.value = false
    fileError.value = ''
    if (document.status === 'unread') await documentStore.updateDocument(document.id, { status: 'reading' })
  }
}
async function repairSource() {
  if (!entry.value || repairing.value || !canRepair.value) return
  const generation = routeGeneration.value
  const { id, sourceHash } = entry.value
  repairing.value = true
  try {
    const result = await window.db.document.repair(id)
    if (generation !== routeGeneration.value || !result) return
    if (!result.success) {
      fileError.value = result.error.message
      return
    }
    if (result.document.id !== id || result.document.sourceHash !== sourceHash) throw new Error('文件与原文档不匹配，请选择同一份原文件。')
    // Repair changes only source bytes; its captured DTO may predate local metadata edits.
    await loadSource(generation)
  } catch (error) {
    if (generation === routeGeneration.value) fileError.value = error instanceof Error ? error.message : '补回失败，请重试。'
  } finally { if (generation === routeGeneration.value) repairing.value = false }
}
async function recover(request: { action: Exclude<DocumentRecoveryAction, 'retry'>; documentId: string | null; generation: number }) {
  if (request.generation !== reader.value?.state.generation) return
  if (request.action === 'back' || request.action === 'reimport') {
    await router.push('/library')
    return
  }
  if (request.documentId !== documentId.value) return
  if (request.action === 'repair') await repairSource()
  else if (request.action === 'open-external') {
    try {
      await window.db.document.openSource(request.documentId)
    } catch {
      if (request.generation === reader.value?.state.generation && request.documentId === documentId.value) {
        ElMessage.error('外部打开失败，请检查系统是否已安装可打开此文件的应用。')
      }
    }
  }
}
watch([documentId, () => entry.value?.sourceHash, () => entry.value?.sourceSize, () => entry.value?.type, () => documentStore.loaded, () => isPdf.value ? chatStore.loaded : true], async () => {
  const generation = ++routeGeneration.value
  source.value = null
  repairing.value = false
  missingSource.value = false
  fileError.value = ''
  opening.value = !documentStore.loaded || !!entry.value
  if (!documentStore.loaded || !entry.value || (isPdf.value && !chatStore.loaded)) return
  try { await loadSource(generation) }
  catch { if (generation === routeGeneration.value) fileError.value = '文档未能打开，请返回文献库后重试。' }
  finally { if (generation === routeGeneration.value) opening.value = false }
}, { immediate: true, flush: 'sync' })
watch([routeGeneration, () => chatStore.loaded], () => {
  if (activeConversationId.value) void chatStore.discardEmptyConversation(activeConversationId.value)
  activeConversationId.value = ''
  if (!isPdf.value || !chatStore.loaded) return
  activeConversationId.value = routeConversationId() ?? ''
  if (!activeConversationId.value) void createConversation()
}, { immediate: true })
watch(() => route.query.conversation, () => {
  if (isPdf.value && chatStore.loaded) activeConversationId.value = routeConversationId() ?? activeConversationId.value
})
watch([() => reader.value?.state.phase, () => reader.value?.state.generation, () => route.query], () => {
  if (reader.value?.state.phase !== 'ready' || source.value?.id !== documentId.value || !isPdf.value) return
  const target = sourceFromRouteQuery(documentId.value, route.query)
  if (target) void reader.value.navigate(locationFor(target))
}, { flush: 'post' })
onMounted(() => {
  void documentStore.init().catch(() => {
    fileError.value = '文档未能加载，请返回文献库后重试。'
    opening.value = false
  })
})
onBeforeUnmount(() => {
  routeGeneration.value++
  if (activeConversationId.value) void chatStore.discardEmptyConversation(activeConversationId.value)
})
</script>

<style scoped>
.reader-title { font-size: 18px; font-weight: 600; line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.reader-meta { margin-top: 5px; font-size: 11px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.reader-meta .separated { margin-left: 12px; padding-left: 12px; border-left: 1px solid var(--border); }
.reading-status { width: 82px; flex-shrink: 0; }
.conversation-notice { padding: 10px 20px; font-size: 11px; line-height: 1.6; color: var(--text-muted); }
.chat-header { display: flex; align-items: center; gap: 8px; padding: 12px 20px 4px; flex-shrink: 0; }
.conversation-select { flex: 1; min-width: 0; }
.conversation-select :deep(.el-select__wrapper) { box-shadow: none; background: transparent; padding-left: 0; }
.conversation-select :deep(.el-select__wrapper.is-focused) { box-shadow: 0 0 0 1px var(--accent); padding-left: 8px; }
.repair-source-button { padding: 9px 16px; border: 1px solid var(--accent); border-radius: 6px; color: var(--accent); background: var(--accent-dim); cursor: pointer; }
.repair-source-button:disabled { cursor: wait; opacity: 0.6; }
.back-button { border: 0; background: transparent; color: var(--text-secondary); cursor: pointer; }
@media (max-width: 800px) { .reader-title { font-size: 16px; } }
@media (max-width: 520px) { .reader-title { font-size: 15px; } .reading-status { width: 85px; } .reader-meta { font-size: 10px; } }
</style>
