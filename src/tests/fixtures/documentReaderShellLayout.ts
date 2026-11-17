import { createApp, defineComponent, h, nextTick, ref, watch } from 'vue'
import DocumentReaderShell from '../../components/document/DocumentReaderShell.vue'
import { createDocumentRendererRegistry, type DocumentRendererExpose } from '../../composables/useDocumentReader'
import type { DocumentDescriptor } from '../../types/document'
import '../../styles/global.css'

const source: DocumentDescriptor = {
  id: 'layout-test', type: 'docx', title: 'Layout fixture', sourceName: 'layout.docx',
  sourceHash: 'a'.repeat(64), sourceSize: 1, sourceUrl: 'papermind-document://source/layout-test',
}
const viewport = ref<HTMLElement>()
let duringRestore: ReturnType<typeof measure> | undefined
function measure() {
  const element = viewport.value!
  return {
    height: element.clientHeight,
    width: element.clientWidth,
    scrollHeight: element.scrollHeight,
    scrollTop: element.scrollTop,
    hostInert: element.closest('.renderer-host')?.hasAttribute('inert') ?? false,
  }
}

const LayoutAdapter = defineComponent({
  setup(_props, { expose }) {
    const adapter: DocumentRendererExpose = {
      capabilities: {
        outline: false, search: true, selection: false, paginated: false, zoom: false,
        typography: false, highlights: false, notes: false, qa: true, summary: false,
      },
      async load() { await nextTick() },
      async outline() { return [] },
      async search() { return [] },
      async navigate() {},
      getPosition: () => ({ mode: 'flow', scrollRatio: 0.5 }),
      async restorePosition(position) {
        if (position.mode !== 'flow') throw new Error('Expected a flow position')
        const element = viewport.value!
        element.scrollTop = (element.scrollHeight - element.clientHeight) * position.scrollRatio
        duringRestore = measure()
      },
      getSelection: () => null,
      async dispose() {},
    }
    expose(adapter)
    return () => h('div', { ref: viewport, style: { height: '100%', overflow: 'auto' } }, [
      h('div', { style: { height: '4000px', padding: '20px' } }, 'Long document with a saved midpoint'),
    ])
  },
})

localStorage.setItem(`document-position:layout-test:${source.sourceHash}`, JSON.stringify({ mode: 'flow', scrollRatio: 0.5 }))
const result = new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('Reader did not reach ready')), 10_000)
  const ShellHarness = defineComponent({
    setup() {
      const shell = ref<InstanceType<typeof DocumentReaderShell>>()
      watch(() => shell.value?.state.phase, async phase => {
        if (phase !== 'ready') return
        await nextTick()
        clearTimeout(timeout)
        resolve({ duringRestore, ready: measure() })
      }, { flush: 'post' })
      const registry = createDocumentRendererRegistry([{ type: 'docx', load: async () => LayoutAdapter }])
      return () => h(DocumentReaderShell, { ref: shell, document: source, registry }, { qa: () => h('p', 'Extension pane') })
    },
  })
  createApp(ShellHarness).mount('#app')
})
Object.assign(window, { readerLayoutResult: result })
