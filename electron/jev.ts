import { requestJev, type JevFetch, type JevResult } from '../src/utils/sag2/jevTransport'
import type { Sag2DecisionConfig } from '../src/utils/sag2/decisionConfig'

// One registry per application window. Neither raw responses nor native errors cross IPC.
export function createJevClient(send: JevFetch, resolveProxy?: (url: string) => Promise<string>) {
  const pending = new Map<string, AbortController>()
  return {
    async request(id: string, config: Sag2DecisionConfig, body: string): Promise<JevResult> {
      if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(id) || pending.has(id)) {
        return { error: 'JEV 请求标识无效。' }
      }
      const controller = new AbortController()
      pending.set(id, controller)
      try {
        let proxyPolicy: JevResult['proxyPolicy']
        const result = await requestJev(config, body, controller.signal, (url, init) => {
          // Only the synthetic probe needs diagnostics. Never expose proxy addresses
          // or delay the request waiting for a PAC lookup.
          if (resolveProxy && Object.keys(JSON.parse(body).questions).join() === 'probe') {
            void resolveProxy(url).then(policy => {
              if (!policy) return
              proxyPolicy = policy === 'DIRECT' ? 'direct' : policy.includes('DIRECT') ? 'mixed' : 'proxy'
            }).catch(() => {})
          }
          return send(url, init)
        })
        return proxyPolicy ? { ...result, proxyPolicy } : result
      }
      catch { return { error: 'JEV 请求失败。' } }
      finally { pending.delete(id) }
    },
    async cancel(id: string) { pending.get(id)?.abort() },
    dispose() {
      for (const controller of pending.values()) controller.abort()
    },
  }
}
