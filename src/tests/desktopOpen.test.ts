// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createDesktopOpenQueue } from '../../electron/desktopOpen'

it('queues desktop files before readiness, respects cancellation and serializes later opens', async () => {
  const confirm = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('kb')
  const open = vi.fn().mockResolvedValue(undefined)
  const queue = createDesktopOpenQueue('linux')
  queue.enqueue(['app', '--papermind-open', '/tmp/first.pdf'])
  expect(confirm).not.toHaveBeenCalled()
  queue.connect(confirm, open)
  queue.enqueue(['app', '--papermind-open', '/tmp/second file.DOCX'])
  queue.enqueue(['app', '--papermind-open', '/tmp/文档.md'])
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
  expect(confirm).toHaveBeenCalledTimes(3)
  expect(open.mock.calls).toEqual([['/tmp/second file.DOCX', 'kb'], ['/tmp/文档.md', 'kb']])
})

it('ignores ordinary launches, paths without the desktop flag, URLs and unsupported formats', async () => {
  const confirm = vi.fn()
  const queue = createDesktopOpenQueue('linux')
  queue.connect(confirm, vi.fn())
  queue.enqueue(['app', '/tmp/test.pdf'])
  for (const path of ['https://host/test.pdf', 'file:///tmp/test.pdf', 'relative.md', '/tmp/a.doc', '/tmp/a.pdf\n.md']) {
    queue.enqueue(['app', '--papermind-open', path])
  }
  await Promise.resolve()
  expect(confirm).not.toHaveBeenCalled()
})

it('accepts Windows drive paths with spaces but not device or network paths', async () => {
  const queue = createDesktopOpenQueue('win32')
  const open = vi.fn()
  queue.connect(async () => 'kb', open)
  for (const path of ['C:\\My Papers\\中文.pdf', '\\\\server\\share\\a.pdf', '\\\\?\\C:\\doc.md', 'C:relative.pdf']) {
    queue.enqueue(['app', '--papermind-open', path])
  }
  await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith('C:\\My Papers\\中文.pdf', 'kb'))
})
