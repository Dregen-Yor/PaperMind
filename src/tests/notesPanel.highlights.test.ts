import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import NotesPanel from '../components/NotesPanel.vue'
import { useHighlightStore } from '../stores/highlight'
import type { Highlight } from '../types/document'

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessageBox: { confirm } }))

const first: Highlight = {
  id: 'a-note', documentId: 'a', text: 'Paper A selection', pageNum: 1,
  color: '#ffe66a', note: 'A note', startOffset: 0, endOffset: 5, createdAt: 1,
}
const second: Highlight = { ...first, id: 'b-note', documentId: 'b', text: 'Paper B selection', note: 'B note' }
const db = (globalThis as any).mockDb.highlight
let wrapper: VueWrapper | undefined

beforeEach(() => {
  db.listByDocument.mockReset()
  db.remove.mockReset().mockResolvedValue(undefined)
  db.update.mockReset().mockResolvedValue(undefined)
  confirm.mockReset().mockResolvedValue('confirm')
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.useRealTimers()
})

function openNotes(pinia = createPinia()) {
  wrapper = mount(NotesPanel, {
    props: { documentId: 'a' },
    global: {
      plugins: [pinia],
      stubs: {
        'el-scrollbar': { template: '<div><slot /></div>' },
        'el-icon': true,
        'el-input': {
          props: ['modelValue'],
          emits: ['update:modelValue', 'blur'],
          template: '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" @blur="$emit(\'blur\')" />',
        },
      },
    },
  })
}

describe('notes paper isolation', () => {
  it('emits the exact mark when jumping to one of two highlights on the same page', async () => {
    const later = { ...first, id: 'later', startOffset: 24, endOffset: 29 }
    db.listByDocument.mockResolvedValueOnce([first, later])
    openNotes()
    await flushPromises()
    await wrapper!.findAll('.note-jump')[1].trigger('click')
    expect(wrapper!.emitted('jump')).toEqual([[later]])
  })

  it('shows the actual note for a highlight ID matching an object prototype property', async () => {
    db.listByDocument.mockResolvedValueOnce([{ ...first, id: '__proto__' }])
    openNotes()
    await flushPromises()
    expect((wrapper!.get('textarea').element as HTMLTextAreaElement).value).toBe('A note')
  })

  it('flushes a pending draft for the previous paper when the document changes', async () => {
    let stored = { ...first }
    db.listByDocument.mockImplementation(async (id: string) => [id === 'a' ? stored : second])
    db.update.mockImplementationOnce(async (_id: string, { note }: { note: string }) => {
      stored = { ...stored, note }
    })
    openNotes()
    await flushPromises()
    await wrapper!.get('textarea').setValue('Unsubmitted A draft')
    await wrapper!.setProps({ documentId: 'b' })
    await flushPromises()
    expect(db.update).toHaveBeenCalledWith(first.id, { note: 'Unsubmitted A draft' })
    expect((wrapper!.get('textarea').element as HTMLTextAreaElement).value).toBe('B note')
    await wrapper!.setProps({ documentId: 'a' })
    await flushPromises()
    expect((wrapper!.get('textarea').element as HTMLTextAreaElement).value).toBe('Unsubmitted A draft')
  })

  it('debounces edits, saves clearing the note and does not write again on blur', async () => {
    vi.useFakeTimers()
    db.listByDocument.mockResolvedValueOnce([first])
    openNotes()
    await flushPromises()
    const input = wrapper!.get('textarea')
    await input.setValue('temporary')
    await vi.advanceTimersByTimeAsync(400)
    await input.setValue('')
    await vi.advanceTimersByTimeAsync(400)
    expect(db.update).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(db.update).toHaveBeenCalledWith(first.id, { note: '' })
    expect(wrapper!.get('[role="status"]').text()).toContain('已保存')
    await input.trigger('blur')
    await flushPromises()
    expect(db.update).toHaveBeenCalledTimes(1)
  })

  it('saves immediately on unmount and permits editing after a late failure on another tab', async () => {
    const pinia = createPinia()
    let fail!: (error: Error) => void
    db.listByDocument.mockResolvedValue([first])
    db.update.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject }))
    openNotes(pinia)
    await flushPromises()
    await wrapper!.get('textarea').setValue('local edit')
    wrapper!.unmount()
    await flushPromises()
    expect(db.update).toHaveBeenCalledWith(first.id, { note: 'local edit' })
    fail(new Error('disk full'))
    await flushPromises()
    openNotes(pinia)
    await flushPromises()
    const input = wrapper!.get('textarea')
    expect((input.element as HTMLTextAreaElement).value).toBe('local edit')
    expect(wrapper!.get('[role="alert"]').text()).toContain('保存笔记失败')
    await input.setValue('revised')
    await input.trigger('blur')
    await flushPromises()
    expect(db.update).toHaveBeenLastCalledWith(first.id, { note: 'revised' })
    expect(wrapper!.get('[role="status"]').text()).toContain('已保存')
  })

  it('serializes a blur and unmount behind a pending save, keeping only the latest edit', async () => {
    let finish!: () => void
    db.listByDocument.mockResolvedValueOnce([first])
    db.update.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    openNotes()
    await flushPromises()
    const input = wrapper!.get('textarea')
    await input.setValue('in flight')
    await input.trigger('blur')
    await flushPromises()
    expect(wrapper!.get('[role="status"]').text()).toContain('保存中')
    await input.setValue('queued')
    await input.trigger('blur')
    await input.setValue(first.note)
    wrapper!.unmount()
    wrapper = undefined
    await flushPromises()
    expect(db.update).toHaveBeenCalledTimes(1)
    finish()
    await flushPromises()
    expect(db.update).toHaveBeenCalledTimes(2)
    expect(db.update).toHaveBeenLastCalledWith(first.id, { note: first.note })
    expect(useHighlightStore().highlightsByDocument.a[0].note).toBe(first.note)
  })

  it('keeps a newer edit when an earlier save finishes', async () => {
    let finish!: () => void
    db.listByDocument.mockResolvedValueOnce([{ ...first }])
    db.update.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    openNotes()
    await flushPromises()
    await wrapper!.get('textarea').setValue('First edit')
    await wrapper!.get('textarea').trigger('blur')
    await wrapper!.get('textarea').setValue('Newer edit')
    finish()
    await flushPromises()
    expect((wrapper!.get('textarea').element as HTMLTextAreaElement).value).toBe('Newer edit')
    expect(useHighlightStore().highlightsByDocument.a[0].note).toBe('First edit')
  })

  it('keeps the note row and reports a failed deletion', async () => {
    db.listByDocument.mockResolvedValueOnce([{ ...first }])
    db.remove.mockRejectedValueOnce(new Error('disk failure'))
    openNotes()
    await flushPromises()
    await wrapper!.get('.note-del').trigger('click')
    await flushPromises()
    expect(wrapper!.findAll('.note-item')).toHaveLength(1)
    expect(wrapper!.get('[role="alert"]').text()).toContain('删除高亮失败')
  })

  it('treats a cancelled deletion as a no-op', async () => {
    db.listByDocument.mockResolvedValueOnce([{ ...first }])
    confirm.mockRejectedValueOnce('cancel')
    openNotes()
    await flushPromises()
    await wrapper!.get('.note-del').trigger('click')
    await flushPromises()
    expect(wrapper!.findAll('.note-item')).toHaveLength(1)
    expect(wrapper!.find('[role="alert"]').exists()).toBe(false)
    expect(db.remove).not.toHaveBeenCalled()
  })

  it('deletes the captured A mark after confirmation finishes while B is open', async () => {
    let finish!: (value: string) => void
    confirm.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve }))
    db.listByDocument.mockResolvedValueOnce([{ ...first }]).mockResolvedValueOnce([{ ...second }])
    openNotes()
    await flushPromises()
    await wrapper!.get('.note-del').trigger('click')
    await wrapper!.setProps({ documentId: 'b' })
    await flushPromises()
    finish('confirm')
    await flushPromises()
    expect(wrapper!.get('.note-text').text()).toBe('Paper B selection')
    expect(useHighlightStore().highlightsByDocument.a).toEqual([])
    expect(db.remove).toHaveBeenCalledWith('a-note')
  })

  it('keeps failed edits and their retry action when leaving and reopening the notes tab', async () => {
    vi.useFakeTimers()
    const pinia = createPinia()
    db.listByDocument.mockResolvedValue([first])
    db.update.mockRejectedValueOnce(new Error('disk failure'))
    openNotes(pinia)
    await flushPromises()
    await wrapper!.get('textarea').setValue('Edited note')
    expect(useHighlightStore().highlightsByDocument.a[0].note).toBe('A note')
    await vi.advanceTimersByTimeAsync(600)
    expect(wrapper!.get('[role="alert"]').text()).toContain('保存笔记失败')
    expect(useHighlightStore().highlightsByDocument.a[0].note).toBe('A note')
    await wrapper!.get('textarea').trigger('blur')
    wrapper!.unmount()
    openNotes(pinia)
    await flushPromises()
    expect(db.update).toHaveBeenCalledTimes(1)
    expect((wrapper!.get('textarea').element as HTMLTextAreaElement).value).toBe('Edited note')
    expect(wrapper!.get('[role="alert"]').text()).toContain('保存笔记失败')
    await wrapper!.get('.note-retry').trigger('click')
    await flushPromises()
    expect(useHighlightStore().highlightsByDocument.a[0].note).toBe('Edited note')
    expect(wrapper!.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper!.get('[role="status"]').text()).toContain('已保存')
  })

  it('reports a failed load without leaking an earlier paper into the notes', async () => {
    db.listByDocument.mockResolvedValueOnce([{ ...first }]).mockRejectedValueOnce(new Error('disk failure'))
    openNotes()
    await flushPromises()
    await wrapper!.setProps({ documentId: 'b' })
    await flushPromises()
    expect(wrapper!.findAll('.note-item')).toHaveLength(0)
    expect(wrapper!.get('[role="alert"]').text()).toContain('加载高亮失败')
  })

  it('clears paper A rows while paper B is loading', async () => {
    db.listByDocument.mockResolvedValueOnce([{ ...first }]).mockImplementationOnce(() => new Promise(() => {}))
    openNotes()
    await flushPromises()
    expect(wrapper!.get('.note-text').text()).toBe('Paper A selection')
    await wrapper!.setProps({ documentId: 'b' })
    expect(wrapper!.findAll('.note-item')).toHaveLength(0)
  })

  it('keeps B notes when the earlier A load resolves last', async () => {
    let finishA!: (rows: Highlight[]) => void
    db.listByDocument.mockImplementationOnce(() => new Promise<Highlight[]>(resolve => { finishA = resolve }))
      .mockResolvedValueOnce([{ ...second }])
    openNotes()
    await wrapper!.setProps({ documentId: 'b' })
    await flushPromises()
    expect(wrapper!.get('.note-text').text()).toBe('Paper B selection')
    finishA([{ ...first }])
    await flushPromises()
    expect(wrapper!.get('.note-text').text()).toBe('Paper B selection')
  })
})
