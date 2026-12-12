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

  async function clickButton(label: string) {
    await wrapper.findAll('button').find(button => button.text() === label)!.trigger('click')
    await flushPromises()
  }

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
