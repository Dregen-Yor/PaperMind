import { createApp, defineComponent, h, nextTick, onMounted, ref } from 'vue'
import MarkdownDocumentRenderer from '../../components/document/MarkdownDocumentRenderer.vue'
import type { DocumentRendererExpose } from '../../composables/useDocumentReader'
import '../../styles/global.css'

const content = '# 阅读长篇 Markdown\n\nA local research note with a deliberate reading measure, equations, source code, and tables. 中文正文与英文内容保持清楚的段落节奏。\n\n## 实验方法\n\nThe method uses $E = mc^2$ and preserves ordinary **emphasis** without accepting raw HTML.\n\n| Dataset | Result | Notes |\n| --- | --- | --- |\n| Study A | 92.4% | ' + 'LongObservation'.repeat(18) + ' |\n\n```ts\nconst experiment = "' + 'long-code-'.repeat(35) + '"\n```\n\n![Missing experiment diagram](missing.png)\n\n[Read the source](https://example.org/paper)\n\n' + Array.from({ length: 20 }, (_, index) => `## Observation ${index + 1}\n\nParagraph ${index + 1}. ${'The measured result remains readable as the reader changes the type size and width. '.repeat(5)}`).join('\n\n')
Object.assign(window, { db: { document: { resources: async () => [] } } })
window.fetch = async () => new Response(content)
const result = (async () => {
  const bytes = new TextEncoder().encode(content)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const source = { id: 'layout-md', type: 'markdown' as const, title: 'Reading', sourceName: 'note.md', sourceHash: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''), sourceSize: bytes.length, sourceUrl: 'papermind-document://layout-md/source' }
  return new Promise((resolve, reject) => {
    createApp(defineComponent({
      setup() {
        const renderer = ref<DocumentRendererExpose>()
        onMounted(async () => {
          try {
            const adapter = renderer.value!
            await adapter.load(source, 1, { signal: new AbortController().signal, isCurrent: () => true })
            await document.fonts.ready
            const measure = () => {
              const viewport = document.querySelector<HTMLElement>('.markdown-document-scroll')!
              const article = document.querySelector<HTMLElement>('article')!
              const code = document.querySelector<HTMLElement>('pre')!
              const table = document.querySelector<HTMLElement>('table')!
              return { viewportWidth: window.innerWidth, tableWidth: table.clientWidth, tableScrollWidth: table.scrollWidth, width: viewport.clientWidth, scrollWidth: viewport.scrollWidth, articleWidth: article.getBoundingClientRect().width, codeWidth: code.clientWidth, codeScrollWidth: code.scrollWidth }
            }
            const heading = (await adapter.outline())[7]
            await adapter.restorePosition(heading.location.position)
            const viewport = document.querySelector<HTMLElement>('.markdown-document-scroll')!
            const target = document.querySelector<HTMLElement>(`[data-document-anchor="${heading.id}"]`)!
            const restoredDelta = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top
            const saved = adapter.getPosition()
            await adapter.restorePosition({ mode: 'flow', scrollRatio: 0 })
            Object.assign(window, {
              markdownMeasure: measure,
              markdownResize: async () => {
                await adapter.setTypography!({ fontSize: 22, lineHeight: 2, contentWidth: 64 })
                await nextTick()
                return measure()
              },
            })
            resolve({ desktop: measure(), restoredDelta, saved })
          } catch (error) { reject(error) }
        })
        return () => h(MarkdownDocumentRenderer, { ref: renderer, source })
      },
    })).mount('#app')
  })
})()
Object.assign(window, { markdownLayoutResult: result })
