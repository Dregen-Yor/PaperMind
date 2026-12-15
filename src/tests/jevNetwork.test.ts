// @vitest-environment node
import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

const execute = promisify(execFile)
const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY
const xvfb = '/usr/bin/xvfb-run'

it.skipIf(headlessLinux && !existsSync(xvfb))('sends authenticated Electron JEV requests without browser preflight, cookies or redirect replay', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'papermind-jev-'))
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    req.resume()
    requests.push([req.method, req.url, req.headers.authorization === 'Bearer test', req.headers.cookie, req.headers.origin])
    res.setHeader('Set-Cookie', 'ignored=true')
    if (requests.length === 1) {
      res.end(JSON.stringify({ answers: { probe: { type: 'noul', noul: 1 } } }))
    } else if (requests.length === 2) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'region restricted, private details' } }))
    } else if (requests.length === 3) {
      res.writeHead(307, { Location: '/other' })
      res.end()
    } else {
      res.writeHead(400)
      res.end()
    }
  })
  try {
    await execute(process.execPath, ['scripts/check-runtime.mjs', '--electron'])
    await build({
      configFile: false, publicDir: false, logLevel: 'silent',
      build: { outDir: directory, emptyOutDir: false, lib: {
        entry: resolve('electron/jev.ts'), formats: ['cjs'], fileName: () => 'jev.cjs',
      } },
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No test port')
    await writeFile(join(directory, 'main.cjs'), `
const { app, session } = require('electron')
const { createJevClient } = require('./jev.cjs')
const assert = require('node:assert/strict')
app.setPath('userData', require('node:path').join(__dirname, 'user-data'))
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  app.dock?.hide()
  const network = session.fromPartition('papermind-jev', { cache: false })
  const client = createJevClient((url, init) => network.fetch(url, init))
  const config = { mode: 'jev', baseUrl: 'http://127.0.0.1:${address.port}/v1', model: 'm', apiKey: 'test' }
  const body = JSON.stringify({
    model: 'm', state: { p_0: 'sample' },
    questions: { probe: { type: 'noul', instructions: 'test', criteria: { true: 'yes', false: 'no' } } },
  })
  assert.deepEqual(await client.request('ok', config, body), { scores: [['probe', 1]] })
  const denied = await client.request('deny', config, body)
  assert.match(denied.error, /地区.*403/)
  assert.doesNotMatch(denied.error, /private/)
  assert.ok((await client.request('redirect', config, body)).error)
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
`)
    const electron = createRequire(import.meta.url)('electron') as string
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const args = [join(directory, 'main.cjs')]
    await execute(headlessLinux ? xvfb : electron, headlessLinux ? ['-a', electron, ...args] : args, { env, timeout: 20_000 })
    expect(requests).toEqual(Array(3).fill(['POST', '/v1/systemone', true, undefined, undefined]))
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
