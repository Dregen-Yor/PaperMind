import { openSettings } from '../composables/useSettingsWindow'
import { createRouter, createWebHashHistory } from 'vue-router'
import LibraryView from '../views/LibraryView.vue'

export default createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/library' },
    { path: '/library', component: LibraryView },
    { path: '/reading-map', component: () => import('../views/ReadingMapView.vue') },
    { path: '/library/:documentId', component: () => import('../views/DocumentReaderView.vue') },
    { path: '/web-preview', component: () => import('../views/WebPreviewView.vue') },
    { path: '/chat', component: () => import('../views/ChatView.vue') },
    { path: '/settings', redirect: () => {
      openSettings()
      return '/library'
    } },
  ],
})
