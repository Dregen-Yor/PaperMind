import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createHash } from 'node:crypto'
import MarkdownContent from '../components/MarkdownContent.vue'
import { renderMarkdown } from '../utils/markdown'
const id = 'a'.repeat(64)
const data = 'data:image/png;base64,aGVsbG8='
beforeEach(() => {
  vi.mocked(window.db.docling.readAsset).mockClear().mockResolvedValue(data)
  vi.mocked(window.db.documentSummary.readAsset).mockClear().mockResolvedValue(null)
})
describe('offline illustrated Markdown', () => {
  it('opens each distinct quote from a single page chip', async () => {
    const content = '[p3](paper-source:paper:2:-:First%20claim:Second%20claim)'
    const wrapper = mount(MarkdownContent, { props: { content },
      global: { stubs: { ElDialog: { template: '<div v-if="modelValue"><slot /></div>', props: ['modelValue'] } } } })
    await wrapper.get('.paper-source').trigger('click')
    const choices = wrapper.findAll('.quote-choice')
    expect(choices.map(el => el.text())).toEqual(['First claim', 'Second claim'])
    await choices[1].trigger('click')
    expect(wrapper.emitted('open-source')?.[0][0]).toMatchObject({ documentId: 'paper', startPage: 2, quote: 'Second claim' })
    wrapper.unmount()
  })

  it('shows web source labels on focus or click without navigating', async () => {
    const wrapper = mount(MarkdownContent, { props: { content: '正文[1](#pm-web "Section A")' },
      global: { stubs: { ElDialog: { template: '<div v-if="modelValue"><slot /></div>', props: ['modelValue'] } } } })
    const chip = wrapper.get('.web-reference')
    expect(chip.attributes('href')).toBeUndefined()
    expect(chip.attributes('title')).toBe('Section A')
    await chip.trigger('keydown', { key: 'Enter' })
    expect(wrapper.text()).toContain('Section A')
    wrapper.unmount()
  })

  it('loads native original crops without needing Docling', async () => {
    vi.mocked(window.db.documentSummary.readAsset).mockResolvedValue(data)
    const wrapper = mount(MarkdownContent, { props: { content: `![Original](asset:${id})` }, global: { stubs: { ElDialog: true } } })
    await flushPromises()
    expect(wrapper.get('img').attributes('src')).toBe(data)
    expect(window.db.docling.readAsset).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it('scopes image reads and source navigation to the active PDF across document switches', async () => {
    vi.mocked(window.db.documentSummary.readAsset).mockResolvedValueOnce(data)
    vi.mocked(window.db.docling.readAsset).mockResolvedValue(null)
    const content = '![Figure](asset:' + id + ')\n\n[p2](paper-source:paper:1)'
    const wrapper = mount(MarkdownContent, { props: { content, documentId: 'paper' }, global: { stubs: { ElDialog: true } } })
    await flushPromises()
    expect(window.db.documentSummary.readAsset).toHaveBeenCalledWith(id, 'paper')
    expect(wrapper.get('img').attributes('src')).toBe(data)
    await wrapper.setProps({ documentId: 'other' })
    await flushPromises()
    expect(window.db.documentSummary.readAsset).toHaveBeenCalledWith(id, 'other')
    expect(wrapper.find('img').exists()).toBe(false)
    await wrapper.get('a').trigger('click')
    expect(wrapper.emitted('open-source')).toBeUndefined()
    wrapper.unmount()
  })
  it('validates historical Docling images with the owning PDF before displaying them', async () => {
    const legacy = createHash('sha256').update('owner\0' + data).digest('hex')
    const wrapper = mount(MarkdownContent, { props: { content: '![Old](asset:' + legacy + ')', documentId: 'owner' },
      global: { stubs: { ElDialog: true } } })
    await vi.waitFor(() => expect(wrapper.get('img').attributes('src')).toBe(data))
    await wrapper.setProps({ documentId: 'other' })
    await vi.waitFor(() => expect(wrapper.find('.asset-error').exists()).toBe(true))
    expect(wrapper.find('img').exists()).toBe(false)
    wrapper.unmount()
  })
  it('renders controlled IDs with no arbitrary file or script access', () => {
    const html = renderMarkdown(`![Figure 1](asset:${id}) [p2](paper-source:paper:1) ![bad](asset:../../secret)`)
    expect(html).toContain(`data-asset-id="${id}"`)
    expect(html).toContain('data-page="1"')
    expect(html).not.toContain('../../secret')
    expect(renderMarkdown('[bad](javascript:alert(1))')).not.toContain('href="javascript:')
  })
  it('loads assets after mounting and re-mounting historical messages', async () => {
    const first = mount(MarkdownContent, { props: { content: `![Figure 1](asset:${id})` }, global: { stubs: { ElDialog: true } } })
    await flushPromises()
    expect(first.find('img').attributes('src')).toBe(data)
    first.unmount()
    const second = mount(MarkdownContent, { props: { content: `![Figure 1](asset:${id})` }, global: { stubs: { ElDialog: true } } })
    await flushPromises()
    expect(second.find('img').attributes('src')).toBe(data)
    expect(window.db.docling.readAsset).toHaveBeenCalledTimes(2)
  })
  it('emits accurate page navigation using click and keyboard', async () => {
    const wrapper = mount(MarkdownContent, { props: { content: '[p2](paper-source:paper:1)' }, global: { stubs: { ElDialog: true } } })
    await wrapper.find('a').trigger('click')
    await wrapper.find('a').trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('open-source')).toEqual([[{ label: 'p2', documentId: 'paper', startPage: 1, endPage: 1 }], [{ label: 'p2', documentId: 'paper', startPage: 1, endPage: 1 }]])
  })
  it('passes a precise evidence target from a source link to the PDF reader', async () => {
    const content = '[p2](paper-source:paper:1:0.1,0.2,0.6,0.1:The%20model%20improves)'
    const wrapper = mount(MarkdownContent, { props: { content }, global: { stubs: { ElDialog: true } } })
    await wrapper.find('a').trigger('click')
    expect(wrapper.emitted('open-source')?.[0]?.[0]).toEqual({
      label: 'p2', documentId: 'paper', startPage: 1, endPage: 1,
      region: { x: 0.1, y: 0.2, width: 0.6, height: 0.1 }, quote: 'The model improves',
    })
  })
  it('opens an accessible image preview and reports missing local assets', async () => {
    const wrapper = mount(MarkdownContent, { props: { content: `![Figure 1](asset:${id})` }, global: { stubs: { ElDialog: { template: '<div v-if="modelValue"><slot /></div>', props: ['modelValue'] } } } })
    await flushPromises()
    await wrapper.find('img').trigger('keydown', { key: 'Enter' })
    expect(wrapper.findAll('img')).toHaveLength(2)
    wrapper.unmount()
    vi.mocked(window.db.docling.readAsset).mockResolvedValue(null)
    const missing = mount(MarkdownContent, { props: { content: `![Figure 1](asset:${id})` }, global: { stubs: { ElDialog: true } } })
    await flushPromises()
    expect(missing.text()).toContain('原图不可用')
  })
})

it('preserves an honest page range through rendered citation activation', async () => {
  const wrapper = mount(MarkdownContent, { props: { content: '[文2（p2–3）](paper-source:p:1-2)' }, global: { stubs: { ElDialog: true } } })
  await wrapper.get('a').trigger('keydown', { key: 'Enter' })
  expect(wrapper.emitted('open-source')?.[0]?.[0]).toEqual({ label: '文2（p2–3）', documentId: 'p', startPage: 1, endPage: 2 })
  wrapper.unmount()
})

it('bounds inline web figures while opening the original asset on click', async () => {
  vi.mocked(window.db.webSummary.readAsset).mockResolvedValue(data)
  const wrapper = mount(MarkdownContent, {
    props: { content: `![长图](asset:${id})`, assetSource: 'web-summary', summaryId: 'report' },
    global: { stubs: { ElDialog: { template: '<div v-if="modelValue"><slot /></div>', props: ['modelValue'] } } },
  })
  await flushPromises()
  await wrapper.get('.web-report img[data-asset-id]').trigger('click')
  expect(wrapper.get('.asset-preview').attributes('src')).toBe(data)
  wrapper.unmount()
})
