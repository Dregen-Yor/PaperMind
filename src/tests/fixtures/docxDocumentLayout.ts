import { createApp, defineComponent, h, onMounted, ref } from 'vue'
import DocxDocumentRenderer from '../../components/document/DocxDocumentRenderer.vue'
import type { DocumentRendererExpose } from '../../composables/useDocumentReader'
import '../../styles/global.css'

const violations: string[] = []
document.addEventListener('securitypolicyviolation', event => violations.push(`${event.violatedDirective} ${event.blockedURI}`))
const opened: string[] = []
Object.assign(window, { db: { document: { openExternalUrl: async (url: string) => { opened.push(url) } } } })
const searchHighlighted = () => (CSS.highlights as unknown as Map<string, unknown>).has('papermind-document-search')
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
const result = (async () => {
  const sourceUrl = 'papermind-document://layout-docx/source'
  const bytes = await (await fetch(sourceUrl)).arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const source = { id: 'layout-docx', type: 'docx' as const, title: 'Report', sourceName: 'report.docx', sourceSize: bytes.byteLength, sourceUrl,
    sourceHash: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') }
  return new Promise((resolve, reject) => {
    createApp(defineComponent({
      setup() {
        const renderer = ref<DocumentRendererExpose>()
        onMounted(async () => {
          try {
            const adapter = renderer.value!
            await adapter.load(source, 1, { signal: new AbortController().signal, isCurrent: () => true })
            const viewport = document.querySelector<HTMLElement>('.docx-document-scroll')!
            const root = document.querySelector<HTMLElement>('.docx-document-host')!.shadowRoot!
            const image = root.querySelector('img')
            if (image && !image.complete) await new Promise(resolve => { image.onload = image.onerror = resolve })
            await frame()
            const measure = () => {
              const page = root.querySelector<HTMLElement>('section.docx')!
              return { viewportWidth: window.innerWidth, width: viewport.clientWidth, scrollWidth: viewport.scrollWidth,
                pageWidth: page.getBoundingClientRect().width, pages: root.querySelectorAll('section.docx').length }
            }
            const outline = await adapter.outline()
            // A heading far enough from the end that it can reach the top edge.
            const heading = outline[3]
            await adapter.restorePosition(heading.location.position)
            const target = root.querySelector<HTMLElement>(`[data-document-anchor="${heading.id}"]`)!
            const restoredDelta = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top
            const saved = adapter.getPosition()
            const found = await adapter.search('OBSERVATION 7')
            await adapter.navigate(found[0].location)
            const highlighted = searchHighlighted()
            const body = root.querySelector<HTMLElement>('p[data-document-anchor^="block-"]')!
            const range = document.createRange()
            range.selectNodeContents(body)
            const selection = window.getSelection()!
            selection.removeAllRanges()
            selection.addRange(range)
            const selected = adapter.getSelection()
            selection.removeAllRanges()
            root.querySelector<HTMLElement>('a[data-document-href]')?.click()
            await adapter.restorePosition({ mode: 'flow', scrollRatio: 0 })
            const desktop = measure()
            // docx-preview puts run formatting on the span inside each paragraph.
            const headingStyle = getComputedStyle(root.querySelector<HTMLElement>('[role="heading"] span')!)
            Object.assign(window, {
              docxMeasure: measure,
              docxResize: async () => {
                await adapter.setTypography!({ fontSize: 20, lineHeight: 2, contentWidth: 60 })
                await frame()
                return { ...measure(), lineHeight: getComputedStyle(body).lineHeight, bodyFontSize: getComputedStyle(body).fontSize }
              },
              docxDispose: async () => {
                await adapter.dispose()
                return { children: root.childNodes.length, highlighted: searchHighlighted(), violations }
              },
            })
            resolve({
              desktop, restoredDelta, saved, highlighted, selected, opened, violations,
              outline: outline.map(item => [item.title, item.level]), results: found.length,
              image: image ? { width: image.naturalWidth, protocol: new URL(image.src).protocol } : null,
              headingWeight: headingStyle.fontWeight, headingSize: headingStyle.fontSize,
              cells: root.querySelectorAll('td').length, mergedSpan: root.querySelector<HTMLTableCellElement>('td[colspan]')?.colSpan ?? 0, lightDomChildren: root.host.children.length,
              pageBackground: getComputedStyle(root.querySelector('section.docx')!).backgroundColor,
              bodyLineHeight: getComputedStyle(body).lineHeight,
            })
          } catch (error) { reject(error) }
        })
        return () => h('div', { style: 'height: 100vh' }, [h(DocxDocumentRenderer, { ref: renderer, source })])
      },
    })).mount('#app')
  })
})().catch(error => ({ error: String(error), violations }))
Object.assign(window, { docxLayoutResult: result })
