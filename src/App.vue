<template>
  <div class="app-shell">
    <aside class="sidebar" aria-label="主导航">
      <router-link to="/library" class="sidebar-logo" aria-label="PaperMind 文献库" title="PaperMind 文献库">
        <img :src="paperMindMark" alt="" width="36" height="36" />
      </router-link>

      <nav class="sidebar-nav">
        <router-link
          v-for="item in navItems"
          :key="item.path"
          :to="item.path"
          :title="item.label"
          :aria-label="item.label"
          class="nav-item"
          :class="{ 'is-section': item.path === '/library' && route.path.startsWith('/library/') }"
        >
          <UiIcon :name="item.icon" :size="21" />
        </router-link>
      </nav>

      <div class="sidebar-bottom">
        <el-dropdown
          v-if="readingPapers.length && route.path !== '/web-preview'"
          placement="right-end"
          trigger="click"
          @command="openPaper"
        >
          <button class="nav-item" type="button" title="正在阅读" aria-label="正在阅读">
            <UiIcon name="book" :size="21" />
          </button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item v-for="paper in readingPapers" :key="paper.id" :command="paper.id">
                <span class="reading-title">{{ paper.title || paper.sourceName }}</span>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <button type="button" @click="openSettings" class="nav-item" title="设置" aria-label="设置">
          <UiIcon name="settings" :size="20" />
        </button>
      </div>
    </aside>

    <main class="main-content" id="main">
      <router-view v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <component :is="Component" />
        </transition>
      </router-view>
    </main>
    <DeletionNotices v-if="route.path !== '/library'" />
    <SettingsWindow v-if="settingsOpen" />
  </div>
</template>

<script setup lang="ts">
import { settingsOpen, openSettings } from './composables/useSettingsWindow'
import { computed, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DeletionNotices from './components/DeletionNotices.vue'
import { useLibraryWorkspaceStore } from './stores/libraryWorkspace'
import SettingsWindow from './components/SettingsWindow.vue'
import UiIcon from './components/UiIcon.vue'
import { useDocumentStore } from './stores/document'
import { useChatStore } from './stores/chat'

const paperMindMark = new URL('../assets/brand/papermind-mark.svg', import.meta.url).href
const documentStore = useDocumentStore()
const chatStore = useChatStore()
const route = useRoute()
const router = useRouter()
const readingPapers = computed(() => documentStore.pdfDocuments.filter(paper => paper.status === 'reading').slice(0, 4))

function openPaper(id: string) {
  void router.push('/library/' + encodeURIComponent(id))
}

const workspace = useLibraryWorkspaceStore()
const removeGuard = router.beforeEach(to => {
  const id = to.params.documentId
  if (typeof id === 'string') return workspace.prepareOpen(id)
})
onUnmounted(removeGuard)
let stopListening: (() => void) | undefined
onUnmounted(() => stopListening?.())
onMounted(async () => {
  stopListening = window.onDocumentOpened?.(async id => {
    if (!workspace.prepareOpen(id)) return
    await documentStore.init()
    if (await documentStore.reconcileDocument(id)) openPaper(id)
  })
  await Promise.all([documentStore.init(), chatStore.init()])
})

const navItems = [
  { path: '/reading-map', label: '阅读星图', icon: 'stars' },
  { path: '/library', label: '文献库', icon: 'shelf' },
  { path: '/web-preview', label: '网页问答', icon: 'compass' },
  { path: '/chat', label: '论文问答', icon: 'chat' },
] as const
</script>

<style scoped>
.app-shell {
  display: flex;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
}
.sidebar, .sidebar-nav, .sidebar-bottom {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.sidebar {
  width: var(--sidebar-width);
  flex-shrink: 0;
  padding: 14px 0 18px;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  overflow: auto;
}
.sidebar-logo, .nav-item {
  display: grid;
  place-items: center;
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 11px;
  background: transparent;
  border: 0;
  color: var(--text-secondary);
  cursor: pointer;
}
.sidebar-logo { margin-bottom: 24px; }
.nav-item:hover { background: var(--bg-hover); color: var(--text-primary); }
.nav-item.router-link-active, .nav-item.is-section { background: var(--accent-dim); color: var(--accent); }
.sidebar-bottom { margin-top: auto; }
.reading-title {
  max-width: min(282px, 68vw);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.main-content { flex: 1; min-width: 0; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }

@media (max-height: 450px) and (min-width: 581px) {
  .sidebar { overflow-y: auto; padding-block: 8px; }
  .sidebar-logo { margin-bottom: 4px; }
  .sidebar-logo, .nav-item { flex-shrink: 0; }
}
@media (max-width: 580px) {
  .app-shell { flex-direction: column; }
  .sidebar, .sidebar-nav, .sidebar-bottom { flex-direction: row; gap: 6px; }
  .sidebar { width: 100%; height: 53px; border-right: 0; border-bottom: 1px solid var(--border); padding: 0 10px; }
  .sidebar-logo, .nav-item { width: 35px; height: 35px; }
  .sidebar-logo { margin: 0 auto 0 0; }
  .sidebar-bottom { margin: 0; }
}
</style>
