import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '../utils/markdown'
import { hashVisualSource, replaceSummaryAssets } from '../utils/visualSummary'

describe('visual summary boundary', () => {
  it('hashes the original base64 string as SHA-256 for the summary cache', async () => {
    expect(await hashVisualSource('YQ==')).toBe('ff6c0e5a7b16bb6159c1a6a4e86c55fb088a5b00f8fe9c54defd72e3027786f8')
  })

  it('permits only known hash assets and removes arbitrary image URLs', () => {
    const id = 'a'.repeat(64)
    expect(replaceSummaryAssets(`![ok](asset:${id}) ![bad](file:///etc/passwd) ![remote](https://evil/x.png)`, new Set([id])))
      .toBe(`![ok](asset:${id}) [图片不可用：bad] [图片不可用：remote]`)
  })

  it('normalizes full, collapsed and shortcut reference images through the same asset allowlist', () => {
    const id = 'a'.repeat(64), foreign = 'b'.repeat(64)
    const raw = `Text $x^2$

![remote][r] ![collapse][] ![shortcut] ![foreign][f] ![allowed][a]

[r]: https://evil.example/tracker.png
[collapse]: https://evil.example/c.png
[shortcut]: https://evil.example/s.png
[f]: asset:${foreign}
[a]: asset:${id}`
    const safe = replaceSummaryAssets(raw, new Set([id]))
    const html = renderMarkdown(safe)
    expect(html).not.toContain('src="https://evil.example')
    expect(html).not.toContain(`data-asset-id="${foreign}"`)
    expect(html).toContain(`data-asset-id="${id}"`)
    expect(safe).toContain('Text $x^2$')
  })
})
