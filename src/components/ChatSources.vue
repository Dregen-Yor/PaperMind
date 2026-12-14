<template>
  <div class="chat-sources">
    <header class="source-heading">
      <h2>参考文献</h2>
      <router-link to="/library" aria-label="前往文献库添加论文" title="前往文献库添加论文"><UiIcon name="plus" /></router-link>
      <button v-if="collapsible" type="button" aria-label="关闭参考文献面板" @click="emit('close')"><UiIcon name="close" /></button>
    </header>

    <el-select :model-value="activeKbId" aria-label="选择知识库" @update:model-value="emit('update:activeKbId', $event)">
      <el-option v-for="kb in documentStore.knowledgeBases" :key="kb.id" :label="kb.name" :value="kb.id" />
    </el-select>
    <section v-if="otherSelections.length" class="selected-papers" aria-label="已选论文">
      <h3>其他已选论文</h3>
      <ul>
        <li v-for="paper in otherSelections" :key="paper.id">
          <span>{{ paper.title }}</span>
          <button type="button" :aria-label="'移除论文 ' + paper.id" @click="emit('toggle-paper', paper.id)">移除</button>
        </li>
      </ul>
    </section>

    <div class="paper-list">
      <div v-for="p in kbPapers" :key="p.id" class="paper-list-item">
        <el-checkbox :model-value="selectedDocumentIds.includes(p.id)" :aria-label="'选择论文 ' + (p.title || p.sourceName)" @change="emit('toggle-paper', p.id)">
          <span class="pli-info">
            <span class="pli-title" :title="p.title || p.sourceName">{{ p.title || p.sourceName }}</span>
            <span v-if="p.creators[0] || p.year" class="pli-meta">{{ p.creators[0] }}<span v-if="p.year">{{ p.year }}</span></span>
          </span>
        </el-checkbox>
        <div class="pli-index">
          <el-tooltip v-if="chatStore.indexedPapers.has(p.id)" content="已建立索引" placement="right"><el-icon class="index-done" aria-label="已建立索引"><CircleCheck /></el-icon></el-tooltip>
          <el-icon v-else-if="chatStore.indexingPapers.has(p.id)" class="index-loading is-loading" aria-label="正在建立索引"><Loading /></el-icon>
          <el-tooltip v-else content="建立索引" placement="right"><el-button size="small" text @click="emit('index-paper', p.id)" :aria-label="'为论文建立索引：' + (p.title || p.sourceName)"><el-icon aria-hidden="true"><Download /></el-icon></el-button></el-tooltip>
        </div>
      </div>
      <div v-if="!kbPapers.length" class="sources-empty"><router-link to="/library">导入 PDF</router-link></div>
    </div>

    <div v-if="chatStore.conversations.length" class="left-footer">
      <h3>历史对话</h3>
      <div class="history-list">
        <div v-for="c in chatStore.conversations" :key="c.id" class="conv-item" :class="{ active: activeConvId === c.id }">
          <button type="button" class="conv-open" :title="c.title" :aria-current="activeConvId === c.id ? 'true' : undefined" @click="emit('select-conversation', c)">
            <UiIcon name="chat" :size="16" /><span class="conv-title">{{ c.title }}</span>
          </button>
          <button type="button" class="conv-del" :aria-label="'删除对话 ' + c.title" @click="emit('delete-conversation', c.id)"><UiIcon name="close" :size="14" /></button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { CircleCheck, Loading, Download } from '@element-plus/icons-vue'
import { useDocumentStore } from '../stores/document'
import { useChatStore, type Conversation } from '../stores/chat'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  activeKbId: string
  selectedDocumentIds: string[]
  activeConvId: string
  collapsible?: boolean
}>()
const emit = defineEmits<{
  (e: 'update:activeKbId', id: string): void
  (e: 'toggle-paper', id: string): void
  (e: 'index-paper', id: string): void
  (e: 'select-conversation', conversation: Conversation): void
  (e: 'delete-conversation', id: string): void
  (e: 'close'): void
}>()
const documentStore = useDocumentStore()
const chatStore = useChatStore()
const kbPapers = computed(() => documentStore.pdfDocuments.filter(document => document.knowledgeBaseId === props.activeKbId))
// 当前库的选择在复选框中显示，其他库的选择和缺失记录仍须可见、可移除。
const otherSelections = computed(() => props.selectedDocumentIds.flatMap(id => {
  const paper = documentStore.pdfDocuments.find(record => record.id === id)
  if (paper?.knowledgeBaseId === props.activeKbId) return []
  return [{ id, title: paper ? paper.title || paper.sourceName || id : `论文记录已缺失（${id}）` }]
}))
</script>

<style scoped>
.chat-sources { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: auto; padding: 0 16px 14px; background: color-mix(in srgb, var(--bg-sidebar) 40%, var(--bg-surface)); }
.source-heading { display: flex; align-items: center; flex: none; height: 56px; margin: 0 -16px 16px; padding: 0 16px 0 22px; border-bottom: 1px solid var(--border); }
.source-heading h2 { font-size: 15px; font-weight: 600; margin-right: auto; }
.source-heading a, .source-heading button, .conv-del { display: grid; place-items: center; width: 32px; height: 32px; border: 0; background: transparent; color: var(--text-secondary); border-radius: 7px; cursor: pointer; }
.source-heading a:hover, .source-heading button:hover, .paper-list-item:hover, .conv-item:hover { background: var(--bg-hover); }
.chat-sources :deep(.el-select) { width: 100%; flex: none; margin-bottom: 6px; }
.chat-sources :deep(.el-select__wrapper) { background: transparent; box-shadow: none; padding-inline: 6px; font-size: 13px; }
.chat-sources :deep(.el-select__wrapper:hover) { background: var(--bg-hover); }
.chat-sources :deep(.el-select__wrapper.is-focused) { box-shadow: inset 0 0 0 1px var(--pine); }
.chat-sources :deep(.el-select__placeholder) { color: var(--text-secondary); font-weight: 500; }
.chat-sources h3 { font-size: 13px; font-weight: 500; color: var(--text-secondary); margin: 0 6px 10px; }
.selected-papers { flex: none; margin: 10px 0; max-height: 25%; overflow-y: auto; font-size: 12px; }
.selected-papers ul { list-style: none; }
.selected-papers li { display: flex; align-items: flex-start; gap: 8px; padding: 5px 6px; }
.selected-papers li span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.selected-papers button { flex-shrink: 0; border: 0; background: transparent; color: var(--accent); cursor: pointer; font-size: 12px; }
.paper-list { min-height: 68px; overflow-y: auto; }
.paper-list-item { display: flex; align-items: flex-start; gap: 3px; padding: 11px 6px; border-radius: 7px; }
.paper-list-item :deep(.el-checkbox) { height: auto; align-items: flex-start; margin: 0; flex: 1; min-width: 0; --el-checkbox-checked-bg-color: var(--pine); --el-checkbox-checked-input-border-color: var(--pine); }
.paper-list-item :deep(.el-checkbox__input) { margin-top: 3px; }
.paper-list-item :deep(.el-checkbox__label) { min-width: 0; padding-left: 10px; white-space: normal; }
.pli-info { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.pli-title { font-size: 13px; line-height: 1.5; color: var(--text-primary); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.pli-meta { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; line-height: 1.5; color: var(--text-muted); overflow-wrap: anywhere; }
.pli-index { flex-shrink: 0; width: 22px; height: 20px; display: flex; align-items: center; justify-content: center; }
.pli-index .el-button { padding: 4px; }
.index-done { color: var(--pine); font-size: 13px; }
.index-loading { color: var(--text-muted); font-size: 13px; }
.sources-empty { padding: 16px 6px; font-size: 13px; }
.sources-empty a { color: var(--pine); text-underline-offset: 3px; }
.left-footer { display: flex; flex-direction: column; flex: none; max-height: 44%; min-height: 80px; margin-top: 24px; }
.history-list { overflow-y: auto; }
.conv-item { display: flex; align-items: center; gap: 4px; border-radius: 7px; color: var(--text-secondary); }
.conv-item.active { background: var(--accent-dim); color: var(--accent); font-weight: 500; }
.conv-open { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; border: 0; background: transparent; color: inherit; font-size: 13px; font-weight: inherit; text-align: left; padding: 10px 7px; cursor: pointer; border-radius: 7px; }
.conv-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.conv-del { width: 26px; height: 26px; margin-right: 5px; }
.conv-del:hover { color: var(--danger); background: var(--danger-dim); }
@media (hover: hover) {
  .conv-item:not(:hover, :focus-within) .conv-del, .paper-list-item:not(:hover, :focus-within) .pli-index .el-button { opacity: 0; }
}
</style>
