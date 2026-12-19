import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'
import ElementPlus, { ElMessage } from 'element-plus'
import SettingsView from '../views/SettingsView.vue'
import { useChatStore } from '../stores/chat'
import { DEFAULT_SAG2_DECISION_CONFIG, SAG2_DECISION_CONFIG_KEY } from '../utils/sag2/decisionConfig'
import * as systemOne from '../utils/sag2/systemOneDecision'
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(window.db.settings.get).mockResolvedValue(null)
})
function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useChatStore()
  return { store, wrapper: mount(SettingsView, { global: { plugins: [pinia, ElementPlus] } }) }
}
describe('SAG2 settings', () => {
  it('offers a decision selector and no legacy switch or indexing LLM selector', () => {
    const { wrapper } = setup()
    expect(wrapper.find('[data-test="ek5-settings"]').exists()).toBe(true)
    expect(wrapper.findAllComponents({ name: 'ElSwitch' })).toHaveLength(0)
    expect(wrapper.text()).not.toContain('启用语义树')
    expect(wrapper.text()).toContain('参考内容上限')
    expect(wrapper.text()).not.toContain('本地模型')
    wrapper.unmount()
  })
  it('consumes Escape only while the platform menu is open', async () => {
    const { wrapper } = setup()
    await wrapper.get('[data-test="sag2-mode"] button:last-child').trigger('click')
    const trigger = wrapper.get('[data-test="platform"]')
    const outer = vi.fn()
    wrapper.element.addEventListener('keydown', outer)
    await trigger.trigger('click')
    await wrapper.get('[data-platform="ark"]').trigger('keydown', { key: 'Escape' })
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(outer).not.toHaveBeenCalled()
    await trigger.trigger('keydown', { key: 'Escape' })
    expect(outer).toHaveBeenCalledOnce()
    wrapper.unmount()
  })
  it('keeps JEV edits in a draft, links only matching profiles, and clears the key on address changes', async () => {
    const { store, wrapper } = setup()
    await store.updateProfile(store.chatProfile.id, {
      baseUrl: DEFAULT_SAG2_DECISION_CONFIG.baseUrl + '/', apiKey: 'chat-key',
    })
    await wrapper.get('[data-test="sag2-mode"] button:last-child').trigger('click')
    expect(wrapper.get('[data-test="platform"]').text()).toContain('OpenRouter')
    expect(wrapper.get('.linked').text()).toContain('自动复用')
    expect(wrapper.html()).not.toContain('chat-key')
    await wrapper.get('[data-test="platform"]').trigger('click')
    await wrapper.get('[data-platform="custom"]').trigger('click')
    const base = wrapper.get('[data-test="sag2-base-url"] input')
    const model = wrapper.get('[data-test="sag2-model"] input')
    const key = wrapper.get('[data-test="sag2-api-key"] input')
    expect((key.element as HTMLInputElement).value).toBe('')
    await key.setValue('previous')
    await base.setValue('https://api.typesafe.ai/v1/')
    expect((key.element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('.linked').exists()).toBe(false)
    await key.setValue('typesafe-key')
    await model.setValue('jev-native')
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    expect(window.db.settings.set).not.toHaveBeenCalledWith(SAG2_DECISION_CONFIG_KEY, expect.anything())

    const probe = vi.spyOn(systemOne, 'probeSystemOneCapabilities').mockResolvedValue({
      noul: true, choice: true, errors: {}, detail: '系统网络策略为代理。',
    })
    await wrapper.get('[data-test="sag2-probe"]').trigger('click')
    await flushPromises()
    expect(probe).toHaveBeenCalledWith({
      mode: 'jev', custom: true, baseUrl: 'https://api.typesafe.ai/v1', apiKey: 'typesafe-key', model: 'jev-native',
    }, { signal: expect.any(AbortSignal) })
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    expect(wrapper.text()).toContain('问题和候选段落将发送至')
    expect(wrapper.get('.jev-result').text()).toContain('连接成功')
    expect(wrapper.get('.jev-result').text()).toContain('代理')
    probe.mockResolvedValueOnce({ noul: true, choice: false, errors: { choice: 'JEV 响应协议错误。' } })
    await wrapper.get('[data-test="sag2-probe"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.jev-result.error').text()).toContain('noul 测试通过，四选项 choice 证据审核测试失败')
    expect(wrapper.text()).not.toContain('连接成功')
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    probe.mockRejectedValueOnce(new Error('JEV 访问被拒绝（HTTP 403）。'))
    await wrapper.get('[data-test="sag2-probe"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.jev-result').text()).toContain('403')
    await model.setValue('changed')
    expect(wrapper.find('.jev-result').exists()).toBe(false)
    await model.setValue('jev-native')
    await wrapper.get('.sag2-decision-form').trigger('submit')
    await flushPromises()
    expect(store.sag2DecisionConfig).toEqual({
      mode: 'jev', custom: true, baseUrl: 'https://api.typesafe.ai/v1', apiKey: 'typesafe-key', model: 'jev-native',
    })
    await wrapper.get('[data-test="sag2-mode"] button:first-child').trigger('click')
    await wrapper.get('[data-test="sag2-save"]').trigger('click')
    await flushPromises()
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    expect(wrapper.find('.sag2-decision-form').exists()).toBe(false)
    wrapper.unmount()
    probe.mockRestore()
  })

  it('stores the reference alone and requires the same workspace after a profile edit', async () => {
    const { store, wrapper } = setup()
    const id = store.chatProfile.id
    const baseUrl = 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    await store.updateProfile(id, { baseUrl, apiKey: 'sample' })
    await wrapper.get('[data-test="sag2-mode"] button:last-child').trigger('click')
    expect(wrapper.find('.connection-pulse').exists()).toBe(true)
    await wrapper.get('[data-test="sag2-save"]').trigger('click')
    await flushPromises()
    expect(window.db.settings.set).toHaveBeenCalledWith(SAG2_DECISION_CONFIG_KEY, {
      baseUrl, mode: 'jev', apiKey: '', keyProfileId: id, model: 'decision-model',
    })
    expect(store.sag2DecisionStatus).toBe('ready')
    await store.updateProfile(id, { baseUrl: 'https://example.com/v1' })
    expect(store.sag2DecisionStatus).toBe('missing-key')
    const probe = vi.spyOn(systemOne, 'probeSystemOneCapabilities').mockResolvedValue({ noul: true, choice: true, errors: {} })
    await wrapper.get('[data-test="sag2-probe"]').trigger('click')
    expect(probe).not.toHaveBeenCalled()
    expect(wrapper.get('.jev-result').text()).toContain('不可用')
    await store.updateProfile(id, { baseUrl, apiKey: 'rotated' })
    await wrapper.get('[data-test="sag2-probe"]').trigger('click')
    expect(probe).toHaveBeenCalledWith({
      mode: 'jev', apiKey: 'rotated', baseUrl, model: 'decision-model',
    }, { signal: expect.any(AbortSignal) })
    probe.mockRestore()
    wrapper.unmount()
  })
  it('persists the combined context guard', async () => {
    const { store, wrapper } = setup()
    await store.setRetrievalContextChars(50000)
    expect(window.db.settings.set).toHaveBeenCalledWith('ek5_context_chars', 50000)
    await expect(store.setRetrievalContextChars(0)).rejects.toThrow()
    wrapper.unmount()
  })
  it('reports rebuild failures honestly', async () => {
    const { store, wrapper } = setup()
    vi.spyOn(store, 'rebuildAllIndexes').mockResolvedValue({ rebuilt: 0, errors: ['bad PDF'] })
    const warning = vi.spyOn(ElMessage, 'warning')
    await wrapper.get('[data-test="rebuild-ek5"]').trigger('click')
    await flushPromises()
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('bad PDF'))
    wrapper.unmount()
  })
})
