<template>
  <div class="chat-view" @keydown.esc="showParams = false; closeDrawer()">
    <aside v-if="!compactSources" v-show="showSources" class="chat-left" aria-label="参考文献与历史对话">
      <ChatSources
        v-model:active-kb-id="activeKbId"
        :selected-document-ids="selectedDocumentIds"
        :active-conv-id="activeConvId"
        @toggle-paper="toggleSelect"
        @index-paper="doIndex"
        @select-conversation="selectConv"
        @delete-conversation="delConv" />
    </aside>
    <el-drawer
      v-else
      v-model="showSources"
      direction="ltr"
      size="min(310px, 90vw)"
      :with-header="false"
      destroy-on-close
      class="paper-sources-drawer"
      title="参考文献与历史对话"
      aria-label="参考文献与历史对话"
    >
      <ChatSources
        v-model:active-kb-id="activeKbId"
        :selected-document-ids="selectedDocumentIds"
        :active-conv-id="activeConvId"
        @toggle-paper="toggleSelect"
        @index-paper="doIndex"
        @select-conversation="selectConv"
        @delete-conversation="delConv"
        collapsible
        @close="showSources = false"
      />
    </el-drawer>

    <section class="chat-center" aria-label="论文问答">
      <header class="center-header">
        <button type="button" class="sources-toggle" aria-label="选择参考文献" :aria-expanded="showSources" title="参考文献" @click="showSources = !showSources">
          <UiIcon name="panel" />
        </button>
        <h1 :title="activeConv?.title">{{ activeConv?.title || '论文问答' }}</h1>
        <button v-if="selectedDocumentIds.length" type="button" class="ctx-badge" :aria-expanded="showSources" @click="showSources = !showSources">
          <UiIcon name="book" :size="16" />{{ selectedDocumentIds.length }} 篇论文
        </button>
        <button type="button" class="new-conversation" aria-label="新建对话" title="新建对话" @click="startNewConv"><UiIcon name="pen" :size="19" /></button>
        <button type="button" aria-label="对话设置" :aria-expanded="showParams" title="对话设置" @click="showParams = !showParams"><UiIcon name="sliders" /></button>
      </header>
      <ChatPanel :conversation="activeConv" :create-on-send="startNewConv" @create="startNewConv" @open-source="onOpenSource" />
    </section>

    <el-drawer
      v-model="showParams"
      size="min(320px, 90vw)"
      :with-header="false"
      destroy-on-close
      class="paper-settings-drawer"
      title="对话设置"
      aria-label="对话设置"
    >
      <ParamPanel @close="showParams = false" />
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessageBox, ElMessage } from 'element-plus'
import UiIcon from '../components/UiIcon.vue'
import ChatPanel from '../components/ChatPanel.vue'
import ParamPanel from '../components/ParamPanel.vue'
import ChatSources from '../components/ChatSources.vue'
import { useDocumentStore } from '../stores/document'
import { useChatDraftStore } from '../stores/chatDrafts'
import { useChatStore, type Conversation } from '../stores/chat'
import { sourceRouteQuery, type SourceRef } from '../utils/sourceRef'

const documentStore = useDocumentStore()
const chatStore = useChatStore()
const drafts = useChatDraftStore()
let creating = false
let mounted = true
const router = useRouter()

const activeKbId = ref(documentStore.knowledgeBases[0]?.id ?? 'default')
const selectedDocumentIds = ref<string[]>([])
const activeConvId = ref('')
const showParams = ref(false)
const sourceMedia = window.matchMedia('(max-width: 980px)')
const compactSources = ref(sourceMedia.matches)
const showSources = ref(!compactSources.value)
function closeDrawer() {
  if (compactSources.value) showSources.value = false
}
function updateSourceLayout(event: MediaQueryListEvent) {
  compactSources.value = event.matches
  showSources.value = !event.matches
}
sourceMedia.addEventListener('change', updateSourceLayout)
onBeforeUnmount(() => {
  mounted = false
  sourceMedia.removeEventListener('change', updateSourceLayout)
  if (activeConvId.value) void chatStore.discardEmptyConversation(activeConvId.value)
})

const activeConv = computed(() => chatStore.conversations.find(c => c.id === activeConvId.value) ?? null)

onMounted(async () => {
  await chatStore.init()
})

async function doIndex(documentId: string) {
  try {
    await chatStore.indexPaper(documentId)
  } catch (e: any) {
    ElMessage.error(`建立索引失败：${e.message}`)
  }
}

let selectionRevision = 0
async function toggleSelect(id: string) {
  if (creating) return
  const idx = selectedDocumentIds.value.indexOf(id)
  if (idx === -1) selectedDocumentIds.value.push(id)
  else selectedDocumentIds.value.splice(idx, 1)
  const conv = activeConv.value
  const revision = ++selectionRevision
  if (!conv) return
  try {
    await chatStore.syncDocumentIds(conv.id, selectedDocumentIds.value)
  } catch {
    if (revision === selectionRevision && activeConv.value === conv) {
      selectedDocumentIds.value = [...conv.documentIds]
      ElMessage.error('未能保存参考文献，已恢复上次选择')
    }
  }
}

async function startNewConv() {
  if (creating) return
  creating = true
  const previous = activeConvId.value
  try {
    const conv = await chatStore.newConversation('新对话', selectedDocumentIds.value)
    if (!mounted || previous !== activeConvId.value) {
      await chatStore.discardEmptyConversation(conv.id)
      return
    }
    if (previous) void chatStore.discardEmptyConversation(previous)
    else drafts.attachInitialDraft(conv.id)
    activeConvId.value = conv.id
    closeDrawer()
    return conv
  } catch {
    ElMessage.error('无法创建对话，问题已保留，请重试')
  } finally { creating = false }
}

function selectConv(c: Conversation) {
  if (activeConvId.value && activeConvId.value !== c.id) void chatStore.discardEmptyConversation(activeConvId.value)
  activeConvId.value = c.id
  selectedDocumentIds.value = [...c.documentIds]
  closeDrawer()
}

/** 来源芯片跳页：论文问答页直接跳到对应论文的阅读页并定位（#1）。 */
function onOpenSource(ref: SourceRef) {
  if (!ref.documentId || ref.startPage === undefined) return
  void router.push({ path: '/library/' + ref.documentId, query: sourceRouteQuery(ref) })
}

async function delConv(id: string) {
  const conv = chatStore.conversations.find(c => c.id === id)
  await ElMessageBox.confirm(`确认删除对话《${conv?.title ?? '未命名'}》？`, '删除', { type: 'warning' })
  await chatStore.removeConversation(id)
  if (activeConvId.value === id) activeConvId.value = ''
}
</script>

<style scoped>
.chat-view { display: flex; height: 100%; overflow: hidden; position: relative; }
.chat-left { width: 264px; flex-shrink: 0; min-height: 0; border-right: 1px solid var(--border); }
.chat-center { flex: 1; display: flex; flex-direction: column; overflow: hidden; min-width: 0; container-type: inline-size; background: var(--bg-surface); }
.center-header { display: flex; flex: none; align-items: center; gap: 10px; padding: 0 22px; border-bottom: 1px solid var(--border); height: 56px; }
.center-header h1 { min-width: 0; font-size: 15px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.center-header button { display: inline-flex; flex: none; align-items: center; justify-content: center; min-width: 32px; height: 32px; border: 0; background: transparent; border-radius: 7px; color: var(--text-secondary); cursor: pointer; }
.center-header button:hover { color: var(--text-primary); background: var(--bg-hover); }
.center-header .ctx-badge { gap: 6px; padding-inline: 8px; font-size: 13px; color: var(--pine); }
.new-conversation { margin-left: auto; }
@container (min-width: 521px) {
  .chat-center :deep(.chat-messages) { padding-top: 50px; }
  .chat-center :deep(.message + .assistant) { margin-top: 37px; }
  .chat-center :deep(.assistant .msg-body) { max-width: 610px; line-height: 1.9; }
  .chat-center :deep(.composer-wrap) { padding-bottom: 33px; }
}
:global(.paper-sources-drawer .el-drawer__body),
:global(.paper-settings-drawer .el-drawer__body) { padding: 0; min-height: 0; overflow: hidden; }
@container (max-width: 520px) {
  .center-header { padding-inline: 10px; gap: 4px; }
  .center-header h1 { font-size: 14px; }
  .center-header .ctx-badge { padding-inline: 4px; font-size: 12px; }
}
</style>
