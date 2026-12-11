import { createMarkdownParser } from './markdownParser'

export const WEB_SUMMARY_ASSET_LIMIT = 12 * 1024 * 1024
export const WEB_SUMMARY_TOTAL_ASSET_LIMIT = 48 * 1024 * 1024
export const WEB_SUMMARY_PIXEL_LIMIT = 16_000_000

const parser = createMarkdownParser()

export function webSummaryAssetReferences(markdown: string): Set<string> {
  if (typeof markdown !== 'string') throw new Error('网页摘要内容无效')
  const ids = new Set<string>()
  const tokens = parser.parse(markdown, {})
  while (tokens.length) {
    const token = tokens.pop()!
    if (token.type === 'image') {
      const src = token.attrGet('src') || ''
      if (src.startsWith('asset:')) {
        if (!/^asset:[a-f0-9]{64}$/.test(src)) throw new Error('网页摘要素材引用无效')
        ids.add(src.slice(6))
      }
    } else if (token.children) {
      for (const child of token.children) tokens.push(child)
    }
  }
  return ids
}
