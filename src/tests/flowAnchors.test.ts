import { expect, it, vi } from 'vitest'
import { indexFlowAnchors } from '../utils/flowAnchors'

it('reuses flow layout across scrolls and remeasures after image or typography changes', () => {
  const root = document.createElement('article')
  root.innerHTML = '<p data-document-anchor="a"></p><p data-document-anchor="b"><img></p>'
  const second = root.children[1] as HTMLElement
  const measure = vi.spyOn(second, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
  const anchors = indexFlowAnchors(root)
  expect(anchors.get('b')).toBe(second)
  expect(anchors.at(30)).toBe('a')
  expect(anchors.at(120)).toBe('b')
  expect(measure).toHaveBeenCalledOnce()
  measure.mockReturnValue({ top: 150 } as DOMRect)
  root.querySelector('img')!.dispatchEvent(new Event('load'))
  expect(anchors.at(120)).toBe('a')
  anchors.invalidate()
  expect(anchors.at(160)).toBe('b')
  expect(measure).toHaveBeenCalledTimes(3)
  anchors.dispose()
})
