import { posix } from 'node:path'

export function createDesktopOpenQueue(platform = process.platform) {
  type Action = (path: string) => Promise<void>
  const pending: string[] = []
  let run: Action | undefined
  let processing = false

  async function drain() {
    if (processing || !run) return
    processing = true
    try {
      while (pending.length) {
        const path = pending.shift()!
        try { await run(path) }
        catch { console.warn('无法处理桌面打开请求') }
      }
    } finally { processing = false }
  }

  return {
    enqueue(argv: string[]) {
      const index = argv.indexOf('--papermind-open')
      const path = argv[index + 1]
      if (index < 1 || !path || !(platform === 'win32' ? /^[a-z]:[\\/][^:]*$/i.test(path) : posix.isAbsolute(path)) || /[\x00-\x1f\x7f]/.test(path)
        || !/\.(pdf|docx|md|markdown)$/i.test(path)) return
      pending.push(path)
      void drain()
    },
    connect(select: (path: string) => Promise<string | null>, open: (path: string, kb: string) => Promise<void>) {
      run = async path => {
        const kb = await select(path)
        if (kb) await open(path, kb)
      }
      void drain()
    },
  }
}
