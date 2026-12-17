import { afterEach, expect, it, vi } from 'vitest'
import { createPinia } from 'pinia'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import SettingsWindow from '../components/SettingsWindow.vue'
import { useChatStore } from '../stores/chat'
import { settingsOpen } from '../composables/useSettingsWindow'

let wrapper: VueWrapper
function setup(configured = false) {
  const pinia = createPinia()
  const store = useChatStore(pinia)
  if (configured) store.profiles = [{ ...store.chatProfile, name: 'DeepSeek', provider: 'openai',
    baseUrl: 'https://api.deepseek.com', apiKey: 'test', model: 'demo' }]
  settingsOpen.value = true
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  wrapper = mount(SettingsWindow, {
    global: { plugins: [pinia], stubs: { ElDialog: { template: '<div><slot /></div>' } } },
  })
  return store
}
afterEach(() => {
  wrapper.unmount()
  settingsOpen.value = false
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('saves two enabled models under one preset, omitting disabled choices from chat', async () => {
  const store = setup()
  const probe = vi.spyOn(store, 'probeLlmProvider').mockResolvedValue({
    ok: true, reachable: true, models: ['a', 'b', 'c'], message: '连接成功',
  })
  expect(wrapper.get('#base-url').attributes('readonly')).toBeDefined()
  await wrapper.get('#service-key').setValue('test')
  await wrapper.get('.divider button').trigger('click')
  await flushPromises()
  expect(probe).toHaveBeenCalledWith({ provider: 'openai', baseUrl: 'https://api.deepseek.com', apiKey: 'test' })
  for (const id of ['a', 'b']) await wrapper.get(`[aria-label="${id}"]`).trigger('click')
  await wrapper.get('.primary').trigger('click')
  await flushPromises()
  expect(settingsOpen.value).toBe(false)
  expect(store.profiles).toHaveLength(1)
  expect(store.chatProfile).toMatchObject({ name: 'DeepSeek', model: 'a', models: ['a', 'b'], availableModels: ['a', 'b', 'c'] })
})

it('clears credentials on endpoint edits and ignores results for the previous host', async () => {
  const store = setup()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof store.probeLlmProvider>>>()
  const probe = vi.spyOn(store, 'probeLlmProvider').mockReturnValue(pending.promise)
  await wrapper.get('.outline').trigger('click')
  await flushPromises()
  await wrapper.get('#service-name').setValue('网关')
  await wrapper.get('#base-url').setValue('http://example.org/v1')
  await wrapper.get('#service-key').setValue('test')
  await wrapper.get('.divider button').trigger('click')
  expect(probe).not.toHaveBeenCalled()
  await wrapper.get('#base-url').setValue('https://example.org/v1')
  await wrapper.get('#service-key').setValue('test')
  await wrapper.get('.divider button').trigger('click')
  expect(probe).toHaveBeenCalledOnce()
  await wrapper.get('#base-url').setValue('https://example.net/path/')
  pending.resolve({ ok: true, reachable: true, models: ['old'], message: '连接成功' })
  await flushPromises()
  expect((wrapper.get('#service-key').element as HTMLInputElement).value).toBe('')
  expect(wrapper.find('.model').exists()).toBe(false)
  await wrapper.get('#service-key').setValue('replacement')
  await wrapper.get('.add').trigger('click')
  await wrapper.get('[placeholder="输入模型 ID"]').setValue('gateway/model')
  await wrapper.get('.primary').trigger('click')
  await flushPromises()
  expect(store.chatProfile).toMatchObject({ custom: true, baseUrl: 'https://example.net/path', model: 'gateway/model' })
})

it('tests the LLM endpoint without adding or enabling the discovered model', async () => {
  const store = setup()
  const probe = vi.spyOn(store, 'probeLlmProvider').mockResolvedValue({
    ok: true, reachable: true, models: ['unexpected'], message: '连接成功',
  })
  await wrapper.get('#service-key').setValue('sample')
  const button = wrapper.get('[data-test="probe-connection"]')
  expect(button.find('.connection-pulse').exists()).toBe(true)
  await button.trigger('click')
  await flushPromises()
  expect(probe).toHaveBeenCalledOnce()
  expect(wrapper.get('.status').text()).toBe('连接成功')
  expect(wrapper.text()).toContain('已启用 0')
  expect(wrapper.text()).not.toContain('unexpected')
})

it('allows undoing a manual model without losing other edits or activating an unconfigured service', async () => {
  const store = setup()
  await wrapper.get('.add').trigger('click')
  const input = wrapper.get('[placeholder="输入模型 ID"]')
  await input.setValue(' ')
  await input.trigger('keydown.enter')
  expect(wrapper.get('.error').text()).toContain('模型 ID')
  await input.setValue('manual')
  await input.trigger('keydown.enter')
  expect(wrapper.get('[aria-label="manual"]').attributes('aria-checked')).toBe('false')
  await wrapper.get('[aria-label="manual"]').trigger('click')
  expect(wrapper.get('.error').text()).toContain('服务')
  await wrapper.get('#service-key').setValue('test')
  await wrapper.get('[aria-label="移除 manual"]').trigger('click')
  expect(wrapper.find('.model').exists()).toBe(false)
  expect((wrapper.get('#service-key').element as HTMLInputElement).value).toBe('test')
  await wrapper.get('.add').trigger('click')
  await wrapper.get('[placeholder="输入模型 ID"]').setValue('correct')
  await wrapper.get('.primary').trigger('click')
  await flushPromises()
  expect(store.chatProfile.models).toEqual(['correct'])
})

it('copies a preset endpoint into an independent custom service without credentials', async () => {
  const store = setup(true)
  expect((wrapper.get('#service-key').element as HTMLInputElement).value).toBe('test')
  await wrapper.get('[data-copy-preset]').trigger('click')
  await flushPromises()
  expect((wrapper.get('#base-url').element as HTMLInputElement).value).toBe('https://api.deepseek.com')
  expect(wrapper.get('#base-url').attributes('readonly')).toBeUndefined()
  expect((wrapper.get('#service-key').element as HTMLInputElement).value).toBe('')
  expect(store.profiles).toHaveLength(1)
})
