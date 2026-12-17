/// <reference types="vite/client" />
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import type { DocumentErrorCode } from '../src/types/document'

interface Inspection {
  pageCount?: number
  title?: string
  creators?: string[]
  year?: number
  error?: DocumentErrorCode
}

export async function inspectPdf(bytes: Buffer, sourceName = '') {
  const copy = new Uint8Array(bytes)
  const fixture = import.meta.env.VITEST ? {
    library: pathToFileURL(require.resolve('pdfjs-dist/build/pdf.min.mjs')).href,
    worker: pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs')).href,
  } : {}
  // Node workers must start from a physical path in installed Electron builds.
  const directory = __dirname.replace(/app\.asar([\\/])dist-electron$/, 'app.asar.unpacked$1dist-electron')
  const worker = new Worker(join(directory, 'pdfInspectorWorker.mjs'), {
    workerData: { copy, ...fixture }, transferList: [copy.buffer], resourceLimits: { maxOldGenerationSizeMb: 256 },
  })
  try {
    const info = await new Promise<Inspection>(resolve => {
      const timer = setTimeout(() => resolve({ error: 'RENDERER_FAILED' }), 20000)
      worker.once('message', result => { clearTimeout(timer); resolve(result) })
      worker.once('error', () => { clearTimeout(timer); resolve({ error: 'RENDERER_FAILED' }) })
      worker.once('exit', () => { clearTimeout(timer); resolve({ error: 'RENDERER_FAILED' }) })
    })
    if (!info.error && !info.year) {
      const arxiv = /^(?:arxiv[-_ ]?)?(\d{2})(0[1-9]|1[0-2])\.\d{4,5}(?:v[1-9]\d*)?\.pdf$/i.exec(sourceName)
      if (arxiv) {
        const year = 2000 + Number(arxiv[1])
        if (year >= 2007 && year <= new Date().getFullYear()) info.year = year
      }
    }
    return info
  } finally { await worker.terminate() }
}
