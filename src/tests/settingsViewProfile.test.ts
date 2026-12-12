import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus, { ElMessage } from 'element-plus'
import SettingsView from '../views/SettingsView.vue'
import { useChatStore } from '../stores/chat'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))
vi.mock('../utils/transformersEmbedder', () => ({ createTransformersEmbedder: vi.fn().mockRejectedValue(new Error('offline')) }))

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

const mockDb = (globalThis as any).mockDb

async function mountSettings() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/settings', component: SettingsView }] })
  await router.push('/settings')
  const wrapper = mount(SettingsView, { global: { plugins: [pinia, router, ElementPlus] } })
  useChatStore()
  await flushPromises()
  return wrapper
}

async function openDialog(wrapper: VueWrapper) {
  await wrapper.get('[data-test="add-profile"]').trigger('click')
  await flushPromises()
}

function findSelect(wrapper: VueWrapper, dataTest: string) {
  return wrapper.findAllComponents({ name: 'ElSelect' })
    .find(c => c.attributes('data-test') === dataTest)
}

/** 展开弹窗里的「高级配置」折叠面板。 */
async function expandAdvanced(wrapper: VueWrapper) {
  await wrapper.get('.el-collapse-item__header').trigger('click')
  await flushPromises()
}

describe('profile quick setup dialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDb.settings.get.mockResolvedValue(null)
    mockDb.chat.listConversations.mockResolvedValue([])
    mockDb.index.list.mockResolvedValue([])
  })

  it('高级配置默认收起；展开后包含参数项，Max Tokens 为 4 个预设档', async () => {
    const wrapper = await mountSettings()
    await openDialog(wrapper)

    const collapse = wrapper.get('[data-test="advanced-collapse"]')
    const header = collapse.find('.el-collapse-item__header')
    const wrap = collapse.find('.el-collapse-item__wrap')
    // jsdom 的 computed style 在 transition-stub 下不可靠，改用 is-active 类与 v-show 的 inline style 断言
    expect(header.classes()).not.toContain('is-active')
    expect(wrap.attributes('style')).toContain('display: none')

    await expandAdvanced(wrapper)
    expect(header.classes()).toContain('is-active')
    expect(wrap.attributes('style') ?? '').not.toContain('display: none')
    const expandedText = collapse.text()
    for (const label of ['Temperature', 'Max Tokens', 'Top-K', '系统提示词', '提示词模板']) {
      expect(expandedText).toContain(label)
    }

    const maxSelect = findSelect(wrapper, 'max-tokens-select')!
    expect(maxSelect).toBeTruthy()
    expect(maxSelect.props('modelValue')).toBe(0)
    expect(maxSelect.findAllComponents({ name: 'ElOption' }).map(o => o.props('label')))
      .toEqual(['不设置上限', '4096', '8192', '16384'])
    wrapper.unmount()
  })

  it('从模型列表选择并保存首个可用配置后，自动启用为默认对话模型', async () => {
    const wrapper = await mountSettings()
    await openDialog(wrapper)
    expect(wrapper.find('[data-test="model-input"]').exists()).toBe(true)
    await wrapper.get('.profile-form input[type="password"]').setValue('test-key')

    global.fetch = vi.fn().mockResolvedValue(jsonResponse(200, { data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] }))
    await wrapper.get('[data-test="fetch-models"]').trigger('click')
    await flushPromises()

    expect(global.fetch).toHaveBeenCalledWith('https://api.openai.com/v1/models', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: expect.stringContaining('Bearer') }),
    }))
    expect(wrapper.find('[data-test="model-select"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="model-input"]').exists()).toBe(false)

    const modelSelect = findSelect(wrapper, 'model-select')!
    modelSelect.vm.$emit('update:modelValue', 'gpt-4o-mini')
    await flushPromises()

    const nameInput = wrapper.findAll('input').find(i => (i.element as HTMLInputElement).placeholder?.includes('GPT-4o 精读'))!
    await nameInput.setValue('快速配置')
    const saveButton = wrapper.findAll('button').find(b => b.text() === '保存')!
    expect(saveButton.attributes('disabled')).toBeUndefined()
    await saveButton.trigger('click')
    await flushPromises()

    expect(window.db.settings.set).toHaveBeenCalledWith('llm_profiles',
      expect.arrayContaining([expect.objectContaining({ name: '快速配置', model: 'gpt-4o-mini' })]))
    const store = useChatStore()
    expect(store.chatProfile.name).toBe('快速配置')
    expect(window.db.settings.set).toHaveBeenCalledWith('llm_profile_chat', store.chatProfile.id)
    expect(wrapper.get('.profile-row.is-chat .profile-name').text()).toBe('快速配置')
    const chatSelect = wrapper.findAllComponents({ name: 'ElSelect' })
      .find(select => select.props('ariaLabel') === '默认对话模型')
    expect(chatSelect?.props('modelValue')).toBe(store.chatProfile.id)
    wrapper.unmount()
  })

  it('配置已保存但自动切换失败时提示手动选择，避免重复添加', async () => {
    const wrapper = await mountSettings()
    const warning = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({ close: () => {} }))
    try {
      await openDialog(wrapper)
      await wrapper.get('.profile-form input[placeholder*="GPT-4o 精读"]').setValue('快速配置')
      await wrapper.get('input[data-test="model-input"]').setValue('vision-model')
      await wrapper.get('.profile-form input[type="password"]').setValue('test-key')
      vi.mocked(window.db.settings.set).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('写入失败'))
      await wrapper.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('手动选择'))
      expect(wrapper.findComponent({ name: 'ElDialog' }).props('modelValue')).toBe(false)
      expect(useChatStore().chatProfileId).toBe('default')
      expect(useChatStore().profiles).toHaveLength(2)
    } finally {
      warning.mockRestore()
      wrapper.unmount()
    }
  })

  it('下拉选项与选中态按模型名渲染厂商图标', async () => {
    const wrapper = await mountSettings()
    await openDialog(wrapper)

    // 换成无域名匹配的地址，避免 OpenAI 默认地址的兜底图标干扰「无图标」断言
    await wrapper.find('input[type="url"]').setValue('https://relay.example.com')
    await flushPromises()

    global.fetch = vi.fn().mockResolvedValue(jsonResponse(200, {
      data: [{ id: 'deepseek-flash' }, { id: 'gpt-4o' }, { id: 'totally-unknown-model' }],
    }))
    await wrapper.get('[data-test="fetch-models"]').trigger('click')
    await flushPromises()

    const options = findSelect(wrapper, 'model-select')!.findAllComponents({ name: 'ElOption' })
    expect(options).toHaveLength(3)
    // 图标 SVG 被 Vite 内联为 data URL，通过 <title> 品牌名断言
    expect(decodeURIComponent(options[0].html())).toContain('DeepSeek')
    expect(decodeURIComponent(options[1].html())).toContain('OpenAI')
    expect(options[2].html()).not.toContain('model-option-icon')

    // 选中态（输入框内显示）也带图标
    findSelect(wrapper, 'model-select')!.vm.$emit('update:modelValue', 'deepseek-flash')
    await flushPromises()
    const selectedLabel = findSelect(wrapper, 'model-select')!.find('.model-option')
    expect(selectedLabel.exists()).toBe(true)
    expect(selectedLabel.find('img.model-option-icon').exists()).toBe(true)
    expect(decodeURIComponent(selectedLabel.html())).toContain('DeepSeek')
    wrapper.unmount()
  })

  it('「手动输入」链接切回自由输入框', async () => {
    const wrapper = await mountSettings()
    await openDialog(wrapper)

    global.fetch = vi.fn().mockResolvedValue(jsonResponse(200, { data: [{ id: 'gpt-4o' }] }))
    await wrapper.get('[data-test="fetch-models"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="model-select"]').exists()).toBe(true)

    await wrapper.get('[data-test="manual-model"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="model-input"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="model-select"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('测试连接在弹窗底部内联显示成功与失败结果', async () => {
    const wrapper = await mountSettings()
    await openDialog(wrapper)

    global.fetch = vi.fn().mockResolvedValue(jsonResponse(200, { data: [{ id: 'gpt-4o' }] }))
    await wrapper.get('[data-test="probe-connection"]').trigger('click')
    await flushPromises()
    const status = wrapper.get('[data-test="probe-result"]')
    expect(status.text()).toContain('连接成功，可用模型 1 个')
    expect(status.classes()).toContain('probe-ok')

    vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse(401, { error: { message: 'bad key' } }))
    await wrapper.get('[data-test="probe-connection"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="probe-result"]').text()).toContain('API Key 无效或无权限 (401)')
    expect(wrapper.get('[data-test="probe-result"]').classes()).toContain('probe-fail')
    wrapper.unmount()
  })

  it('服务未提供模型列表（404）时保持手动输入', async () => {
    const wrapper = await mountSettings()
    await openDialog(wrapper)

    global.fetch = vi.fn().mockResolvedValue(jsonResponse(404, { error: { message: 'nope' } }))
    await wrapper.get('[data-test="fetch-models"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-test="model-input"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="model-select"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('编辑旧配置时非预设 maxTokens 以「自定义」档原样保留', async () => {
    mockDb.settings.get.mockImplementation((key: string) => {
      if (key === 'llm_profiles') {
        return Promise.resolve([{
          id: 'p1', name: '旧配置', provider: 'openai', model: 'gpt-4o', apiKey: 'sk-old',
          baseUrl: 'https://api.openai.com/v1', temperature: 0.7, maxTokens: 6144, topK: 0, systemPrompt: '',
        }])
      }
      return Promise.resolve(null)
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/settings', component: SettingsView }] })
    await router.push('/settings')
    const wrapper = mount(SettingsView, { global: { plugins: [pinia, router, ElementPlus] } })
    const store = useChatStore()
    await store.init()
    await flushPromises()

    const editButton = wrapper.findAll('button').find(b => b.text() === '编辑')!
    await editButton.trigger('click')
    await flushPromises()
    await expandAdvanced(wrapper)

    const maxSelect = findSelect(wrapper, 'max-tokens-select')!
    expect(maxSelect.props('modelValue')).toBe(6144)
    expect(maxSelect.findAllComponents({ name: 'ElOption' }).map(o => o.props('label')))
      .toEqual(['不设置上限', '4096', '8192', '16384', '自定义（6144）'])
    wrapper.unmount()
  })
})
