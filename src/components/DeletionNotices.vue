<template>
    <div class="undo-stack" aria-live="polite">
      <div v-for="task in workspace.deletions" :key="task.paper.id" class="undo-bar" :role="task.state === 'error' ? 'alert' : 'status'">
        <span v-if="task.state === 'waiting'">已移除《{{ task.paper.title || task.paper.sourceName }}》，5 秒内可撤销</span>
        <span v-else-if="task.state === 'deleting'">正在删除《{{ task.paper.title || task.paper.sourceName }}》…</span>
        <span v-else>删除《{{ task.paper.title || task.paper.sourceName }}》失败，文档已恢复：{{ task.error }}</span>
        <button v-if="task.state === 'waiting'" type="button" class="undo-btn" :aria-label="'撤销删除 ' + task.paper.title" @click="workspace.undoDelete(task.paper.id)">撤销</button>
        <template v-if="task.state === 'error'">
          <button type="button" class="undo-btn" @click="workspace.commitDelete(task.paper.id)">重试删除</button>
          <button type="button" class="undo-btn" @click="workspace.dismissDeleteError(task.paper.id)">关闭</button>
        </template>
      </div>
    </div>
</template>

<script setup lang="ts">
import { useLibraryWorkspaceStore } from '../stores/libraryWorkspace'

const workspace = useLibraryWorkspaceStore()
</script>

<style scoped>
.undo-stack { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); display: flex; flex-direction: column; gap: 8px; max-height: 40vh; overflow-y: auto; width: min(620px, calc(100vw - 32px)); z-index: 1001; }
.undo-bar { display: flex; align-items: center; gap: 14px; padding: 10px 16px; background: var(--text-primary); color: var(--bg-surface); border-radius: 8px; font-size: 13px; z-index: 1000; box-shadow: var(--shadow-card); }
.undo-bar > span { min-width: 0; overflow-wrap: anywhere; }
.undo-btn { flex-shrink: 0; border: 0; background: transparent; color: #f4d09a; font-size: 13px; font-weight: 600; cursor: pointer; }
</style>
