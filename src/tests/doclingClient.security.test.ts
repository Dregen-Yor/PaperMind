// @vitest-environment node
import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import { testDoclingConnection } from '../../electron/doclingClient'

describe('Docling official service at the real HTTP boundary', () => {
  it('never follows redirects or sends user credentials', async () => {
    const received: string[] = []
    const server = createServer((request, response) => {
      received.push(request.url || '')
      response.writeHead(302, { Location: '/credential-sink' })
      response.end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const port = (server.address() as { port: number }).port
      const request = ((_url: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/openapi.json`, init)) as typeof fetch
      await expect(testDoclingConnection(request)).rejects.toThrow()
      expect(received).toEqual(['/openapi.json'])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()) })
    }
  })
})
