import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import SettingsView from '../views/SettingsView.vue'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ GlobalWorkerOptions: {} }))

describe('备份明文凭据仅对当次导出有效', () => {
  let wrapper: VueWrapper
  const dialog = () => wrapper.get('[role="dialog"][aria-label="导出备份"]')
  const checkbox = () => dialog().get<HTMLInputElement>('input[type="checkbox"]')

  beforeEach(() => {
    vi.clearAllMocks()
    wrapper = mount(SettingsView, {
      attachTo: document.body,
      global: {
        plugins: [createPinia(), ElementPlus],
        // Element Plus 在离场动画结束后才更新弹窗的 v-model。
        stubs: { transition: false },
      },
    })
  })

  afterEach(() => wrapper.unmount())

  it('shows the package version and build identifier', async () => {
    const { version } = await import('../../package.json')
    expect(wrapper.text()).toContain('PaperMind ' + version + ' · 构建 ')
    expect(wrapper.text()).toMatch(/构建 \d{4}-\d{2}-\d{2}/)
  })

  it('keeps a dismissible error for damaged backups without echoing content', async () => {
    const input = wrapper.get('input[type=file]')
    Object.defineProperty(input.element, 'files', { value: [{ text: async () => 'private-content' }] })
    await input.trigger('change')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('备份')
    expect(wrapper.text()).not.toContain('private-content')
    await wrapper.get('[aria-label="关闭备份错误"]').trigger('click')
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
  })

  async function clickButton(label: string) {
    await wrapper.findAll('button').find(button => button.text() === label)!.trigger('click')
    await flushPromises()
  }

  it('previews counts and never clears automatically after a backup, cancellation or error', async () => {
    await clickButton('清空所有数据')
    expect(wrapper.get('[data-test="clear-preview"]').text()).toContain('2 份文档')
    const backup = wrapper.get('[data-test="clear-backup"]')
    vi.mocked(window.db.data.exportFile).mockResolvedValueOnce({ canceled: true })
      .mockRejectedValueOnce(new Error('写入失败'))
    for (let i = 0; i < 3; i++) {
      await backup.trigger('click')
      await flushPromises()
      expect(window.db.data.exportFile).toHaveBeenLastCalledWith({ includeApiKey: false })
      expect(window.db.data.clear).not.toHaveBeenCalled()
    }
    expect(wrapper.text()).toContain('已备份')
  })

  it('preserves reading positions on failure and clears only app positions on success', async () => {
    const key = 'document-position:test:hash'
    localStorage.setItem(key, 'page')
    localStorage.setItem('unrelated', 'keep')
    vi.mocked(window.db.data.clear).mockRejectedValueOnce(new Error('清空失败'))
    await clickButton('清空所有数据')
    const confirm = wrapper.get('[data-test="clear-confirm"]')
    await confirm.trigger('click')
    await flushPromises()
    expect(localStorage.getItem(key)).toBe('page')
    await confirm.trigger('click')
    await flushPromises()
    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem('unrelated')).toBe('keep')
    localStorage.removeItem('unrelated')
  })

  it('requires a new confirmation if the database changed during the preview', async () => {
    await clickButton('清空所有数据')
    vi.mocked(window.db.data.counts).mockResolvedValueOnce({
      documents: 3, knowledgeBases: 1, conversations: 0, highlights: 0, webPages: 0, summaries: 0,
    })
    await wrapper.get('[data-test="clear-confirm"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="clear-preview"]').text()).toContain('3 份文档')
    expect(window.db.data.clear).not.toHaveBeenCalled()
  })

  async function openExport() {
    await clickButton('导出数据')
    expect(dialog().isVisible()).toBe(true)
    expect(checkbox().element.checked).toBe(false)
  }

  async function expectClosed() {
    await vi.waitFor(() => expect(dialog().isVisible()).toBe(false))
    expect(checkbox().element.checked).toBe(false)
  }

  it('明确勾选后才导出明文，成功后再次打开默认脱敏', async () => {
    await openExport()
    await checkbox().setValue(true)
    await clickButton('导出')
    expect(window.db.data.exportFile).toHaveBeenNthCalledWith(1, { includeApiKey: true })
    await expectClosed()

    await openExport()
    await clickButton('导出')
    expect(window.db.data.exportFile).toHaveBeenNthCalledWith(2, { includeApiKey: false })
  })

  it.each(['取消', '右上角关闭按钮', '遮罩', 'Esc'])('勾选后通过%s关闭，再次打开默认脱敏', async action => {
    await openExport()
    await checkbox().setValue(true)
    expect(checkbox().element.checked).toBe(true)
    if (action === '取消') {
      await clickButton('取消')
    } else if (action === '右上角关闭按钮') {
      await dialog().get('.el-dialog__headerbtn').trigger('click')
    } else if (action === '遮罩') {
      await dialog().trigger('mousedown')
      await dialog().trigger('mouseup')
      await dialog().trigger('click')
    } else {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    }
    await expectClosed()
    await openExport()
    expect(window.db.data.exportFile).not.toHaveBeenCalled()
  })

  it.each(['取消保存', '导出失败'])('%s后在原弹窗重试也默认脱敏', async outcome => {
    const exportFile = vi.mocked(window.db.data.exportFile)
    if (outcome === '取消保存') exportFile.mockResolvedValueOnce({ canceled: true })
    else exportFile.mockRejectedValueOnce(new Error('写入失败'))

    await openExport()
    await checkbox().setValue(true)
    await clickButton('导出')
    expect(exportFile).toHaveBeenNthCalledWith(1, { includeApiKey: true })
    expect(dialog().isVisible()).toBe(true)
    expect(checkbox().element.checked).toBe(false)
    await clickButton('导出')
    expect(exportFile).toHaveBeenNthCalledWith(2, { includeApiKey: false })
  })
})
