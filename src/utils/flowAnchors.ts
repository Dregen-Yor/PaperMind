// DOCX and Markdown replace the entire article on load. Keep node identities
// until disposal, but invalidate coordinates whenever the text reflows.
export function indexFlowAnchors(root: HTMLElement) {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-document-anchor]'))
  const byId = new Map(nodes.map(node => [node.dataset.documentAnchor!, node]))
  let offsets: number[] | undefined
  const invalidate = () => { offsets = undefined }
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(invalidate) : undefined
  observer?.observe(root)
  root.addEventListener('load', invalidate, true)
  root.addEventListener('error', invalidate, true)
  return {
    invalidate,
    get: (id?: string) => id ? byId.get(id) : undefined,
    at(top: number) {
      const origin = root.getBoundingClientRect().top
      offsets ??= nodes.map(node => node.getBoundingClientRect().top - origin)
      // Columns and table cells can restart above the preceding paragraph.
      // Preserve DOM order instead of assuming sorted vertical coordinates.
      for (let i = offsets.length - 1; i >= 0; i--) {
        if (offsets[i] <= top - origin) return nodes[i].dataset.documentAnchor
      }
    },
    dispose() {
      observer?.disconnect()
      root.removeEventListener('load', invalidate, true)
      root.removeEventListener('error', invalidate, true)
    },
  }
}
