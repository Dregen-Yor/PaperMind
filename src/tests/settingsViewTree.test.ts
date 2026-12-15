import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'
import ElementPlus, { ElMessage, ElSelect } from 'element-plus'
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
  it('keeps JEV edits in a draft, copies only on click, and clears the key on address changes', async () => {
    const { store, wrapper } = setup()
    await store.updateProfile(store.chatProfile.id, {
      baseUrl: DEFAULT_SAG2_DECISION_CONFIG.baseUrl + '/', apiKey: 'chat-key',
    })
    const selector = wrapper.findAllComponents(ElSelect).find(select => select.attributes('data-test') === 'sag2-mode')!
    selector.vm.$emit('update:modelValue', 'jev')
    selector.vm.$emit('change', 'jev')
    await flushPromises()
    const base = wrapper.get('[data-test="sag2-base-url"] input')
    const model = wrapper.get('[data-test="sag2-model"] input')
    const key = wrapper.get('[data-test="sag2-api-key"] input')
    expect((base.element as HTMLInputElement).value).toBe(DEFAULT_SAG2_DECISION_CONFIG.baseUrl)
    expect((model.element as HTMLInputElement).value).toBe(DEFAULT_SAG2_DECISION_CONFIG.model)
    expect((key.element as HTMLInputElement).value).toBe('')
    await wrapper.get('[data-test="sag2-copy-key"]').trigger('click')
    expect((key.element as HTMLInputElement).value).toBe('chat-key')
    await base.setValue('https://api.typesafe.ai/v1/')
    expect((key.element as HTMLInputElement).value).toBe('')
    expect(wrapper.find('[data-test="sag2-copy-key"]').exists()).toBe(false)
    await key.setValue('typesafe-key')
    await model.setValue('jev-native')
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    expect(window.db.settings.set).not.toHaveBeenCalledWith(SAG2_DECISION_CONFIG_KEY, expect.anything())

    const probe = vi.spyOn(systemOne, 'probeSystemOne').mockResolvedValue('系统网络策略为代理。')
    await wrapper.get('[data-test="sag2-probe"]').trigger('click')
    await flushPromises()
    expect(probe).toHaveBeenCalledWith({
      mode: 'jev', baseUrl: 'https://api.typesafe.ai/v1/', apiKey: 'typesafe-key', model: 'jev-native',
    }, { signal: expect.any(AbortSignal) })
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    expect(wrapper.text()).toContain('会将候选论文片段发送给')
    expect(wrapper.get('.jev-result').text()).toContain('连接成功')
    expect(wrapper.get('.jev-result').text()).toContain('代理')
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
      mode: 'jev', baseUrl: 'https://api.typesafe.ai/v1', apiKey: 'typesafe-key', model: 'jev-native',
    })
    selector.vm.$emit('update:modelValue', 'chat')
    selector.vm.$emit('change', 'chat')
    await flushPromises()
    expect(store.sag2DecisionConfig.mode).toBe('chat')
    expect(wrapper.find('.sag2-decision-form').exists()).toBe(false)
    wrapper.unmount()
    probe.mockRestore()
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
