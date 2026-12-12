import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import SettingsView from '../views/SettingsView.vue'
import { useChatStore } from '../stores/chat'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn().mockRejectedValue(new Error('offline')) }))

describe('official Docling settings', () => {
  beforeEach(() => vi.clearAllMocks())

  it('does not expose any Docling section or controls in SettingsView', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/settings', component: SettingsView }] })
    await router.push('/settings')
    const wrapper = mount(SettingsView, { global: { plugins: [pinia, router, ElementPlus] } })
    useChatStore()

    expect(wrapper.text()).not.toContain('官方 Docling 文档解析服务')
    expect(wrapper.find('[data-test="docling-settings"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-test"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-base-url"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-timeout"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-ocr"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-formula"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-table"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-api-key"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="docling-save"]').exists()).toBe(false)
    expect(window.db.docling.testConnection).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
