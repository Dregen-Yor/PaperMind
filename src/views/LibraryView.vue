<template>
  <div class="library-view">
    <header class="view-header">
      <h1>文献库</h1>
      <div class="header-actions">
        <el-button v-if="metadataCandidates.length || filling" text :loading="filling" @click="fillMetadata">
          补全 PDF 信息
        </el-button>
        <el-button text @click="showNewKbDialog = true">
          <UiIcon name="plus" :size="17" /> 新建知识库
        </el-button>
        <el-button type="primary" title="导入 PDF、DOCX 或 Markdown 文档" @click="triggerUpload">
          <UiIcon name="upload" :size="17" /> 导入文档
        </el-button>
      </div>
    </header>

    <div class="library-body">
      <div class="kb-tabs" role="group" aria-label="知识库">
        <div v-for="kb in store.knowledgeBases" :key="kb.id" class="kb-tab-wrap">
          <button
            type="button"
            class="kb-tab"
            :class="{ active: activeKbId === kb.id }"
            :aria-current="activeKbId === kb.id ? 'true' : undefined"
            @click="activeKbId = kb.id"
          >
            <span v-if="kb.id !== 'default'" class="kb-dot" :style="{ backgroundColor: kb.color }" aria-hidden="true" />
            <span class="kb-name" :title="kb.name">{{ kb.name }}</span>
            <span class="kb-count tabular-nums">{{ allPapers.filter(paper => paper.knowledgeBaseId === kb.id).length }}</span>
          </button>
          <button v-if="kb.id === activeKbId" type="button" class="kb-rename"
            :aria-label="'重命名知识库 ' + kb.name" @click="renameKb(kb.id, kb.name)">重命名</button>
          <button v-if="kb.id !== 'default'" type="button" class="kb-remove" :aria-label="'删除知识库 ' + kb.name" @click="removeKb(kb.id)">
            <UiIcon name="close" :size="14" />
          </button>
        </div>
      </div>

      <div class="library-toolbar">
        <div class="status-filters" role="group" aria-label="按阅读状态筛选">
          <button
            v-for="filter in statusFilters"
            :key="filter.value"
            type="button"
            class="status-filter"
            :class="{ active: statusFilter === filter.value }"
            :aria-pressed="statusFilter === filter.value"
            @click="statusFilter = filter.value"
          >{{ filter.label }}</button>
        </div>
        <div class="search-sort">
          <el-input v-model="searchQuery" clearable placeholder="标题、作者或标签" aria-label="搜索文档" class="paper-search">
            <template #prefix><UiIcon name="search" :size="17" /></template>
          </el-input>
          <el-select v-model="typeFilter" aria-label="文档格式筛选" class="document-type-filter">
            <el-option label="全部格式" value="all" />
            <el-option label="PDF" value="pdf" />
            <el-option label="DOCX" value="docx" />
            <el-option label="Markdown" value="markdown" />
          </el-select>
          <el-select v-model="sortOrder" aria-label="文档排序" class="paper-sort">
            <el-option label="最近添加" value="recent" />
            <el-option label="年份从新到旧" value="year" />
            <el-option label="第一作者" value="author" />
            <el-option label="文件从大到小" value="size" />
            <el-option label="标题排序" value="title" />
          </el-select>
        </div>
      </div>

      <div v-if="metadataProgress" class="metadata-progress" role="status">
        <span>{{ metadataProgress }}</span>
        <button type="button" data-stop-fill :disabled="stopFill" @click="stopFill = true">{{ stopFill ? '正在停止…' : '停止补全' }}</button>
      </div>
      <div v-if="metadataResult" class="metadata-result" role="status">
        <span>{{ metadataResult }}</span>
        <button type="button" aria-label="关闭补全结果" @click="metadataResult = ''">关闭</button>
      </div>
      <div class="paper-area">
        <p class="format-hint">PDF 支持问答、摘要、索引、标注和笔记。DOCX 和 Markdown 仅支持阅读、目录和搜索。</p>
        <p v-if="loadError" role="alert" class="danger-text">{{ loadError }}</p>
        <div v-else-if="!store.loaded || (activePapers.length === 0 && !hasFilters)" class="empty-state" role="status">
          <UiIcon name="book" :size="32" />
          <h2>{{ store.loaded ? '暂无文献' : '正在加载文献…' }}</h2>
          <div v-if="store.loaded" class="first-actions">
            <button type="button" @click="triggerUpload">导入文档</button>
            <button type="button" @click="openSettings()">配置模型</button>
            <button type="button" @click="router.push('/web-preview')">打开网页</button>
          </div>
        </div>
        <div v-else-if="filteredPapers.length === 0" class="empty-state search-empty" role="status">
          <UiIcon name="search" :size="30" />
          <h2>没有匹配的文献</h2>
          <el-button @click="clearFilters">清除筛选</el-button>
        </div>

        <div v-else class="paper-list">
          <article v-for="paper in filteredPapers" :key="paper.id" class="paper-card">
            <router-link :to="'/library/' + paper.id" class="card-link">
              <div class="paper-cover" :data-cover="coverVariant(paper.sourceHash)" aria-hidden="true"><span /></div>
              <div class="card-content">
                <h2 class="card-title font-display" :title="paper.title || paper.sourceName">{{ paper.title || paper.sourceName }}</h2>
                <div class="card-meta">
                  <span class="paper-format">{{ formatLabel[paper.type] }}</span>
                  <span v-if="paper.creators.some(Boolean)" class="card-authors" :title="paper.creators.join(', ')">{{ formatAuthors(paper.creators) }}</span>
                </div>
                <div class="card-meta card-facts">
                  <span>{{ fileSize(paper.sourceSize) }}</span>
                  <span v-if="store.pageCounts.get(paper.id)">{{ store.pageCounts.get(paper.id) }} 页</span>
                  <span v-if="chat.indexingPapers.has(paper.id)">索引中</span>
                  <span v-else-if="chat.indexedPapers.has(paper.id)">已索引</span>
                  <span v-if="summaryLabel(paper.id)">{{ summaryLabel(paper.id) }}</span>
                </div>
                <p v-if="paper.description" class="card-abstract" :title="paper.description">{{ paper.description }}</p>
                <div v-if="paper.tags.length" class="card-tags">
                  <span v-for="tag in paper.tags.slice(0, 3)" :key="tag" :title="tag">{{ tag }}</span>
                  <span v-if="paper.tags.length > 3" :title="paper.tags.slice(3).join('、')">+{{ paper.tags.length - 3 }}</span>
                </div>
              </div>
              <div class="card-details">
                <span v-if="paper.year" class="card-year tabular-nums">{{ paper.year }}</span>
                <span class="status-pill" :data-status="paper.status">{{ statusLabel[paper.status] }}</span>
              </div>
            </router-link>
            <el-dropdown trigger="click" :persistent="false" @command="handleDocumentCommand(paper.id, $event)">
              <button type="button" class="card-menu-btn" :aria-label="'文档操作：' + (paper.title || paper.sourceName)">
                <UiIcon name="more" :size="18" />
              </button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="edit">编辑文档信息</el-dropdown-item>
                  <el-dropdown-item command="move">移动到知识库</el-dropdown-item>
                  <el-dropdown-item command="read">标记已读</el-dropdown-item>
                  <el-dropdown-item divided command="delete"><span class="danger-text">删除</span></el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </article>
        </div>
        <p v-if="filteredPapers.length && hasFilters" class="library-footer tabular-nums" role="status">
          筛选结果 {{ filteredPapers.length }} 份
        </p>
      </div>
    </div>

    <!-- ── 导入进度面板 ── -->
    <transition name="slide-up">
      <div v-if="showImportPanel" class="import-panel" role="status" aria-live="polite">
        <div class="import-panel-header">
          <span class="import-panel-title">
            导入进度
            <span class="import-counter tabular-nums">
              {{ doneCount }} / {{ importItems.length }}
            </span>
          </span>
          <button
            v-if="allDone"
            type="button"
            class="import-close-btn"
            aria-label="关闭"
            @click="showImportPanel = false"
          >✕</button>
        </div>

        <el-progress
          :percentage="importPercent"
          :status="importHasError ? 'exception' : allDone ? 'success' : undefined"
          :stroke-width="3"
          :show-text="false"
          class="import-progress-bar"
        />

        <ul class="import-list">
          <li
            v-for="item in importItems"
            :key="item.id"
            class="import-item"
            :data-status="item.status"
          >
            <span class="import-item-icon" aria-hidden="true">
              <span v-if="item.status === 'done'">✓</span>
              <span v-else-if="item.status === 'error'">✕</span>
              <span v-else-if="item.status === 'skipped'">–</span>
              <span v-else class="spin">⟳</span>
            </span>
            <span class="import-item-name">{{ item.name }}</span>
            <span class="import-item-target" :title="'导入至 ' + item.targetName">导入至 {{ item.targetName }}</span>
            <span class="import-item-stage">{{ stageLabel[item.status] }}</span>
            <span v-if="item.error" class="import-item-error" :title="item.error">{{ item.error }}</span>
          </li>
        </ul>
      </div>
    </transition>

    <DeletionNotices />

    <el-dialog :model-value="!!movingPaper" title="移动到知识库" width="min(420px, calc(100vw - 32px))" :close-on-click-modal="!moveSaving" :close-on-press-escape="!moveSaving" :show-close="!moveSaving" @update:model-value="!moveSaving && (movingPaper = null)">
      <p>选择《{{ movingPaper?.title || movingPaper?.sourceName }}》的目标知识库。</p>
      <el-select v-if="moveTargets.length" v-model="moveTargetId" aria-label="目标知识库" placeholder="请选择目标知识库" style="width: 100%; margin-top: 16px" :disabled="moveSaving">
        <el-option v-for="kb in moveTargets" :key="kb.id" :label="kb.name" :value="kb.id" />
      </el-select>
      <p v-else role="status">没有其他可选知识库，请先新建知识库。</p>
      <p v-if="moveError" role="alert" class="danger-text">{{ moveError }}</p>
      <template #footer>
        <el-button :disabled="moveSaving" @click="movingPaper = null">取消</el-button>
        <el-button type="primary" :disabled="!moveTargetId || !moveTargets.some(kb => kb.id === moveTargetId)" :loading="moveSaving" @click="confirmMove">确认移动</el-button>
      </template>
    </el-dialog>

    <PaperMetadataEditor v-if="editingPaper" :paper="editingPaper" @close="editingPaper = null" />

    <el-dialog v-model="showNewKbDialog" title="新建知识库" width="min(400px, calc(100vw - 32px))">
      <el-form :model="newKbForm" label-position="top" size="default">
        <el-form-item label="名称">
          <el-input v-model="newKbForm.name" name="kb-name" autocomplete="off" placeholder="如：深度学习、NLP…" />
        </el-form-item>
        <el-form-item label="描述">
          <el-input v-model="newKbForm.description" name="kb-desc" autocomplete="off" placeholder="简短描述（可选）" />
        </el-form-item>
        <el-form-item label="颜色">
          <div class="color-options" role="radiogroup" aria-label="知识库颜色">
            <button
              v-for="c in colorOptions"
              :key="c"
              type="button"
              role="radio"
              class="color-dot"
              :style="{ background: c }"
              :class="{ selected: newKbForm.color === c }"
              :aria-label="`选择颜色 ${c}`"
              :aria-checked="newKbForm.color === c"
              @click="newKbForm.color = c"
            />
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showNewKbDialog = false">取消</el-button>
        <el-button type="primary" :disabled="!newKbForm.name.trim()" :loading="creatingKb" @click="createKb">创建</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { storeToRefs } from 'pinia'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import UiIcon from '../components/UiIcon.vue'
import { openSettings } from '../composables/useSettingsWindow'
import { useChatStore } from '../stores/chat'
import { useVisualSummaryStore } from '../stores/visualSummary'
import { useDocumentStore } from '../stores/document'
import type { LocalDocument } from '../types/document'
import { useLibraryImportStore, type ImportStatus } from '../stores/libraryImport'
import DeletionNotices from '../components/DeletionNotices.vue'
import PaperMetadataEditor from '../components/PaperMetadataEditor.vue'
import { useLibraryWorkspaceStore } from '../stores/libraryWorkspace'
import { filterLibraryDocuments, formatAuthors } from '../utils/libraryFilters'

const store = useDocumentStore()
const chat = useChatStore()
const summaries = useVisualSummaryStore()
function summaryLabel(id: string) {
  const state = summaries.states['paper:' + id]
  if (state?.generating || state?.preparing) return '摘要生成中'
  if (state?.report) return '已有摘要'
  return state?.error ? '摘要失败' : ''
}
function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
}
const importStore = useLibraryImportStore()
const router = useRouter()
const workspace = useLibraryWorkspaceStore()
const { activeKbId, searchQuery, statusFilter, typeFilter, sortOrder, deletions } = storeToRefs(workspace)
watch(() => store.knowledgeBases.map(kb => kb.id), () => workspace.ensureKnowledgeBase(), { immediate: true })
const showNewKbDialog = ref(false)

const DEFAULT_KB_COLOR = '#73543c'
const newKbForm = ref({ name: '', description: '', color: DEFAULT_KB_COLOR })
const colorOptions = ['#73543c', '#65765a', '#7d8c96', '#b28b4f', '#a56858', '#92809b', '#817b70']

const allPapers = computed(() => store.documents.filter(paper => !deletions.value.some(task => task.paper.id === paper.id && task.state !== 'error')))
const activePapers = computed(() => allPapers.value.filter(paper => paper.knowledgeBaseId === activeKbId.value))

const formatLabel = { pdf: 'PDF', docx: 'DOCX', markdown: 'Markdown' }
const loadError = ref('')
void store.init().catch(() => { loadError.value = '无法加载文档，请重新打开文献库重试' })

// A document keeps the same cover when switching libraries, filtering or sorting.
function coverVariant(sourceHash: string) {
  return (Number.parseInt(sourceHash.slice(0, 8), 16) || 0) % 5
}

const statusLabel = { unread: '未读', reading: '在读', done: '已读' }
const statusFilters = [
  { value: 'all', label: '全部' },
  { value: 'unread', label: statusLabel.unread },
  { value: 'reading', label: statusLabel.reading },
  { value: 'done', label: statusLabel.done },
] as const
const hasFilters = computed(() => !!searchQuery.value.trim() || statusFilter.value !== 'all' || typeFilter.value !== 'all')
const filteredPapers = computed(() => filterLibraryDocuments(activePapers.value, {
  type: typeFilter.value,
  query: searchQuery.value,
  status: statusFilter.value,
  sort: sortOrder.value,
}))

function clearFilters() {
  searchQuery.value = ''
  statusFilter.value = 'all'
  typeFilter.value = 'all'
}

// ── 导入进度状态 ──────────────────────────────────────────
const stageLabel: Record<ImportStatus, string> = {
  pending: '等待中',
  parsing: '选择并导入文档…',
  done:    '完成',
  error:   '失败',
  skipped: '已跳过',
}

const {
  items: importItems, showPanel: showImportPanel, doneCount, allDone,
  hasError: importHasError, percent: importPercent,
} = storeToRefs(importStore)

let viewActive = true
onBeforeUnmount(() => {
  viewActive = false
})

const { metadataBusy: filling, metadataResult, metadataProgress, stopFill } = storeToRefs(workspace)
const metadataCandidates = computed(() => activePapers.value.filter(p => p.type === 'pdf'
  && (!p.year || !p.creators.length || !p.title.trim() || p.title === p.sourceName || p.title === p.sourceName.replace(/\.pdf$/i, ''))))

async function fillMetadata() {
  if (filling.value) return
  const candidates = metadataCandidates.value
  const kb = activeKbId.value
  const label = store.knowledgeBases.find(item => item.id === kb)?.name ?? '原知识库'
  filling.value = true
  try {
    const confirmed = await ElMessageBox.confirm(`检查当前知识库中的 ${candidates.length} 份 PDF，仅补全缺失作者、年份和空白或文件名标题。是否继续？`, '补全 PDF 信息')
      .catch(() => false)
    if (!confirmed) return
    metadataResult.value = ''
    stopFill.value = false
    let skipped = 0
    let unchanged = 0
    let updated = 0
    let failed = 0
    for (const [index, paper] of candidates.entries()) {
      if (stopFill.value) break
      metadataProgress.value = `《${label}》检查 PDF ${index + 1}/${candidates.length} · ${paper.sourceName}`
      if (store.getDocument(paper.id)?.knowledgeBaseId !== kb || deletions.value.some(task => task.paper.id === paper.id)) {
        skipped++
        continue
      }
      try {
        if (await window.db.document.fillPdfMetadata(paper.id)) {
          await store.reconcileDocument(paper.id)
          updated++
        } else unchanged++
      } catch { failed++ }
    }
    metadataResult.value = `《${label}》PDF 信息检查${stopFill.value ? '已停止' : '完成'}。已补全 ${updated} 份，无需或无法补全 ${unchanged} 份，读取失败 ${failed} 份，跳过 ${skipped} 份`
  } finally {
    filling.value = false
    metadataProgress.value = ''
  }
}

async function triggerUpload() {
  const openDocumentId = await importStore.enqueueNative(activeKbId.value)
  if (openDocumentId && viewActive && router.currentRoute.value.path === '/library') {
    void router.push('/library/' + openDocumentId)
  }
}

const creatingKb = ref(false)
async function createKb() {
  if (creatingKb.value) return
  creatingKb.value = true
  try {
    const kb = await store.addKnowledgeBase(newKbForm.value.name, newKbForm.value.description, newKbForm.value.color)
    activeKbId.value = kb.id
    clearFilters()
    showNewKbDialog.value = false
    newKbForm.value = { name: '', description: '', color: DEFAULT_KB_COLOR }
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '创建知识库失败')
  } finally { creatingKb.value = false }
}

async function renameKb(id: string, current: string) {
  const result = await ElMessageBox.prompt('知识库名称', '重命名知识库', {
    inputValue: current, confirmButtonText: '保存', cancelButtonText: '取消',
    inputValidator: (value: string) => {
      if (!value?.trim()) return '请输入知识库名称'
      const key = (name: string) => name.normalize('NFKC').trim().toLowerCase()
      return store.knowledgeBases.some(kb => kb.id !== id && key(kb.name) === key(value))
        ? '已有同名知识库，请更换名称' : true
    },
  }).catch(() => null)
  if (!result || result.value.trim() === current) return
  try { await store.renameKnowledgeBase(id, result.value) }
  catch { ElMessage.error('重命名失败，请检查名称或刷新后重试') }
}

async function removeKb(id: string) {
  const kb = store.knowledgeBases.find(k => k.id === id)
  if (!kb || id === 'default') return
  const members = () => store.documents.filter(doc => doc.knowledgeBaseId === id).map(doc => doc.id).sort()
  const before = members()
  const impact = before.length
    ? `其中的 ${before.length} 份文档、对应的本地副本、笔记和摘要将一并删除，无法撤销。如需保留，请先将文档移动到其他知识库。`
    : '这是一个空知识库。'
  try {
    await ElMessageBox.confirm(`确认删除知识库《${kb.name}》？${impact}`, '删除知识库', {
      type: 'warning', confirmButtonText: before.length ? '永久删除知识库和文档' : '删除空知识库', cancelButtonText: '取消',
    })
    if (JSON.stringify(before) !== JSON.stringify(members())) {
      ElMessage.error('知识库内容已变化，请重新确认')
      return
    }
    await store.removeKnowledgeBase(id)
    if (activeKbId.value === id) activeKbId.value = 'default'
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error('删除知识库失败，请刷新后重试')
  }
}

async function deletePaper(paper: LocalDocument) {
  try {
    await ElMessageBox.confirm(`确认删除《${paper.title || paper.sourceName}》？`, '删除', { type: 'warning' })
    if (store.getDocument(paper.id)) workspace.scheduleDelete(paper)
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') ElMessage.error('无法删除文档，请重试')
  }
}

const editingPaper = ref<LocalDocument | null>(null)
const movingPaper = ref<LocalDocument | null>(null)
const moveTargetId = ref('')
const moveSaving = ref(false)
const moveError = ref('')
const moveTargets = computed(() => store.knowledgeBases.filter(kb => kb.id !== movingPaper.value?.knowledgeBaseId))

function handleDocumentCommand(id: string, command: string) {
  const paper = filteredPapers.value.find(item => item.id === id)
  if (!paper) return
  if (command === 'edit') editingPaper.value = paper
  if (command === 'move') movePaper(paper)
  if (command === 'read') void store.updateDocument(id, { status: 'done' })
  if (command === 'delete') void deletePaper(paper)
}

function movePaper(paper: LocalDocument) {
  movingPaper.value = paper
  moveTargetId.value = ''
  moveError.value = ''
}

async function confirmMove() {
  const paper = movingPaper.value
  const target = moveTargets.value.find(kb => kb.id === moveTargetId.value)
  if (!paper || !target || moveSaving.value) return
  moveSaving.value = true
  moveError.value = ''
  try {
    if (!store.getDocument(paper.id)) throw new Error('文档已不存在，请关闭后刷新列表')
    await store.updateDocument(paper.id, { knowledgeBaseId: target.id })
    movingPaper.value = null
    ElMessage.success(`已移至「${target.name}」`)
  } catch (error) {
    moveError.value = `移动失败：${error instanceof Error ? error.message : String(error)}。请重试。`
  } finally {
    moveSaving.value = false
  }
}

</script>

<style scoped>
.first-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
.first-actions button { padding: 8px 12px; color: var(--accent); background: var(--bg-base); border: 1px solid var(--border); border-radius: 8px; cursor: pointer; }
.first-actions button:hover { border-color: currentColor; }
.metadata-progress span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.metadata-progress, .metadata-result { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 4px var(--gutter); padding: 8px 12px; background: var(--bg-hover); border-radius: 8px; font-size: 13px; }
.metadata-progress button, .metadata-result button { flex: none; color: var(--accent); background: transparent; border: none; cursor: pointer; }
.format-hint { margin: 8px 0; font-size: 13px; color: var(--text-secondary); }
.library-view {
  --gutter: max(clamp(26px, 5.4vw, 96px), (100% - 1110px) / 2);
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-surface);
}
.view-header, .library-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; flex-shrink: 0; gap: 8px; }
.view-header { padding: clamp(24px, 4vw, 68px) var(--gutter) 30px; }
.view-header h1 { font-size: 26px; font-weight: 600; line-height: 1.5; }
.header-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-left: auto; }
.header-actions .el-button { margin-left: 0; height: 37px; padding: 0 15px; font-size: 13px; border-radius: 9px; }
.library-body { display: flex; flex-direction: column; flex: 1; min-height: 0; }

.kb-tabs { display: flex; gap: 28px; margin: 0 var(--gutter); border-bottom: 1px solid var(--border); flex-shrink: 0; overflow-x: auto; }
.kb-tab-wrap { display: flex; align-items: center; flex-shrink: 0; }
.kb-rename { font-size: 12px; margin: 0 0 4px 6px; }
.kb-tab, .kb-rename, .kb-remove, .status-filter, .card-menu-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
.kb-tab { gap: 7px; padding: 10px 0 13px; font-size: 15px; line-height: 1.5; font-weight: 500; white-space: nowrap; border-bottom: 2px solid transparent; }
.kb-tab:hover, .status-filter:hover { color: var(--accent); }
.kb-tab.active { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.kb-tab:focus-visible, .kb-remove:focus-visible { outline-offset: -2px; }
.kb-dot { width: 7px; height: 7px; border-radius: 50%; }
.kb-name { max-width: min(200px, 55vw); text-overflow: ellipsis; overflow: hidden; }
.kb-count { font-size: 12px; }
.kb-remove { width: 24px; height: 28px; margin-bottom: 4px; border-radius: 6px; }
.kb-tab-wrap:not(:last-child) .kb-remove { margin-right: -18px; }
.kb-remove:hover { color: var(--danger); background: var(--danger-dim); }
@media (hover: hover) {
  .kb-tab-wrap:not(:hover):not(:focus-within) .kb-remove { opacity: 0; }
}
.library-toolbar { padding: 18px var(--gutter) 17px; }
.status-filters, .search-sort { display: flex; align-items: center; gap: 4px; }
.status-filter { height: 31px; padding: 0 10px; border-radius: 7px; font-size: 13px; white-space: nowrap; }
.status-filter.active { color: var(--accent); background: var(--accent-dim); font-weight: 500; }
.search-sort { min-width: 0; }
.paper-search { width: 208px; margin-right: 6px; }
.document-type-filter { width: 110px; }
.paper-sort { width: 100px; }
.paper-search :deep(.el-input__wrapper), .search-sort :deep(.el-select__wrapper) {
  min-height: 34px;
  padding: 0 10px;
  font-size: 13px;
  border-radius: 8px;
}
.paper-search :deep(.el-input__wrapper:not(.is-focus)) { background: var(--bg-elevated); box-shadow: none; }
.search-sort :deep(.el-select__wrapper:not(.is-focused)) { background: transparent; box-shadow: none; }
.search-sort :deep(.el-select__wrapper:hover:not(.is-focused)) { background: var(--bg-hover); }
.search-sort :deep(.el-select__placeholder), .paper-search :deep(.el-input__prefix) { color: var(--text-secondary); }

.paper-area { flex: 1; min-height: 0; overflow-y: auto; padding: 0 var(--gutter) 24px; }
.paper-card { display: flex; align-items: center; gap: 20px; border-top: 1px solid var(--border); }
.card-link {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 20px;
  flex: 1;
  min-width: 0;
  padding: 21px 0;
  text-decoration: none;
  color: inherit;
}
.card-link:focus-visible { outline-offset: -1px; border-radius: 4px; }
.paper-cover {
  width: 46px;
  height: 62px;
  border-radius: 2px 4px 4px 2px;
  position: relative;
  overflow: hidden;
  background: #638d86;
  box-shadow: inset 4px 0 #0001, inset 5px 0 #fff5;
}
.paper-cover::before, .paper-cover::after, .paper-cover span {
  content: '';
  position: absolute;
  border: 1px solid #fff9;
  width: var(--mark-width, 43px);
  height: var(--mark-height, 43px);
  top: var(--mark-top, 8px);
  left: 11px;
  border-radius: var(--mark-radius, 50%);
  transform: rotate(var(--mark-angle, 0deg));
}
.paper-cover::before { left: 17px; }
.paper-cover::after { left: 23px; }
.paper-cover[data-cover='1'] { background: #a3846e; --mark-radius: 0; --mark-angle: 45deg; }
.paper-cover[data-cover='2'] { background: #7a8da0; --mark-width: 17px; --mark-angle: 28deg; }
.paper-cover[data-cover='3'] { background: #828b69; --mark-radius: 0 50%; --mark-top: 17px; }
.paper-cover[data-cover='4'] { background: #9c7b66; --mark-width: 33px; --mark-height: 33px; --mark-top: 15px; }

.card-content { min-width: 0; overflow-wrap: anywhere; }
.card-facts { flex-wrap: wrap; }
.card-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; overflow-wrap: anywhere; font-size: 19px; line-height: 1.35; font-weight: 600; letter-spacing: -.2px; text-wrap: pretty; }
.card-link:hover .card-title { color: var(--accent); }
.card-meta, .card-details, .card-tags { display: flex; align-items: center; gap: 10px; color: var(--text-secondary); font-size: 13px; line-height: 1.5; }
.card-meta { margin-top: 7px; }
.paper-format { flex-shrink: 0; font-size: 12px; }
.card-authors { padding-left: 10px; border-left: 1px solid var(--border); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.card-abstract { margin-top: 6px; color: var(--text-secondary); font-size: 13px; line-height: 1.6; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.card-tags { gap: 6px; margin-top: 7px; }
.card-tags span { padding: 1px 6px; border-radius: 4px; background: var(--bg-elevated); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.card-details { width: 130px; justify-content: flex-end; gap: 20px; }
.card-year, .status-pill { width: 55px; }
.status-pill { display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
.status-pill::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: #bbbdb9; }
.status-pill[data-status='reading']::before { background: #b68851; }
.status-pill[data-status='done']::before { background: #608774; }
.card-menu-btn { width: 32px; height: 32px; border-radius: 7px; font-size: 16px; }
.card-menu-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.library-footer { padding-top: 16px; font-size: 12px; color: var(--text-secondary); }
.empty-state { height: 100%; min-height: 160px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; text-align: center; color: var(--text-secondary); }
.empty-state h2 { font-size: 17px; font-weight: 500; color: var(--text-primary); }
.empty-state p { font-size: 13px; }
.danger-text { color: var(--danger); }
.color-options { display: flex; gap: 12px; flex-wrap: wrap; }
.color-dot { width: 26px; height: 26px; border-radius: 50%; cursor: pointer; border: 0; padding: 0; }
.color-dot.selected { outline: 2px solid var(--text-primary); outline-offset: 3px; }

@media (max-width: 980px) {
  .library-view { --gutter: 28px; }
  .view-header { padding-top: 28px; }
  .paper-card, .card-link { gap: 13px; }
  .search-sort { width: 100%; }
  .paper-search { flex: 1; min-width: 0; }
}
@media (max-width: 800px) {
  .library-view { --gutter: 20px; }
  .view-header { padding-block: 20px 16px; }
  .card-title { font-size: 17px; }
  .card-details { width: 94px; gap: 12px; }
  .card-year, .status-pill { width: auto; }
}
@media (max-width: 580px) {
  .library-view { --gutter: 15px; }
  .view-header { padding-block: 18px 13px; }
  .view-header h1 { font-size: 20px; }
  .header-actions { gap: 4px; }
  .header-actions .el-button { height: 34px; padding: 0 8px; font-size: 12px; }
  .header-actions svg { width: 15px; height: 15px; }
  .kb-tab { gap: 4px; font-size: 13px; }
  .library-toolbar { padding-block: 13px; }
  .document-type-filter { width: 98px; }
  .paper-sort { width: 88px; }
  .search-sort :deep(.el-select__wrapper), .paper-search :deep(.el-input__wrapper) { padding-inline: 5px; gap: 4px; font-size: 12px; }
  .paper-search { margin: 0; }
  .paper-card { gap: 9px; }
  .card-link { grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; padding-block: 14px; }
  .paper-cover { grid-row: 1 / 3; width: 35px; height: 49px; }
  .card-title { font-size: 16px; }
  .card-meta { margin-top: 4px; font-size: 12px; }
  .card-details { width: auto; justify-content: flex-start; font-size: 12px; }
}
@media (max-width: 380px) {
  .search-sort { flex-wrap: wrap; }
  .paper-search { flex: 1 0 100%; }
  .document-type-filter, .paper-sort { flex: 1; }
  .card-link { grid-template-columns: minmax(0, 1fr); }
  .paper-cover { display: none; }
}
@media (max-height: 460px), (max-width: 580px) and (max-height: 640px) {
  .library-view { display: block; overflow-y: auto; }
  .paper-area { overflow: visible; }
}

/* ── 导入进度面板 ─────────────────────────────────────── */
.import-panel {
  position: fixed;
  bottom: 24px;
  right: 16px;
  width: min(340px, calc(100vw - 32px));
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-card);
  overflow: hidden;
  z-index: 1000;
}

.import-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px 8px;
}
.import-panel-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  gap: 8px;
}
.import-counter {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
  background: var(--bg-hover);
  padding: 1px 7px;
  border-radius: 999px;
}
.import-close-btn {
  background: none;
  border: none;
  cursor: pointer;
  font-size: 14px;
  color: var(--text-muted);
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  transition: color 0.15s var(--ease-out), background 0.15s var(--ease-out);
}
.import-close-btn:hover { color: var(--text-primary); background: var(--bg-hover); }

.import-progress-bar { padding: 0 14px 6px; }

.import-list {
  list-style: none;
  max-height: 220px;
  overflow-y: auto;
  padding: 0 0 6px;
}
.import-item {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 2px 6px;
  padding: 5px 14px;
  font-size: 12px;
  line-height: 1.5;
  transition: background 0.1s;
}
.import-item:hover { background: var(--bg-hover); }

.import-item-icon {
  grid-column: 1;
  grid-row: 1;
  width: 14px;
  text-align: center;
  font-size: 11px;
}
.import-item[data-status='done'] .import-item-icon  { color: var(--success); }
.import-item[data-status='error'] .import-item-icon { color: var(--danger); }
.import-item[data-status='parsing'] .import-item-icon { color: var(--accent); }
.import-item[data-status='pending'] .import-item-icon { color: var(--text-muted); }

.import-item-name {
  grid-column: 2;
  grid-row: 1;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.import-item-target {
  grid-column: 2 / 4;
  grid-row: 2;
  color: var(--text-muted);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.import-item-stage {
  grid-column: 3;
  grid-row: 1;
  color: var(--text-muted);
  font-size: 11px;
}
.import-item[data-status='done'] .import-item-stage   { color: var(--success); }
.import-item[data-status='error'] .import-item-stage  { color: var(--danger); }
.import-item[data-status='skipped'] .import-item-stage { color: var(--text-muted); }
.import-item[data-status='parsing'] .import-item-stage { color: var(--accent); }

.import-item-error {
  grid-column: 2 / 4;
  grid-row: 3;
  display: block;
  font-size: 11px;
  color: var(--danger);
  opacity: 0.8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 旋转动画 */
.spin {
  display: inline-block;
  animation: spin 1s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* 滑入动画 */
.slide-up-enter-active,
.slide-up-leave-active {
  transition: transform 0.25s var(--ease-out), opacity 0.25s var(--ease-out);
}
.slide-up-enter-from,
.slide-up-leave-to {
  transform: translateY(16px);
  opacity: 0;
}

/* ── 删除撤销条 ───────────────────────────────────────── */
</style>
