// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const requireModule = createRequire(import.meta.url)
const { collect, checksums } = requireModule('../../scripts/release.mjs')
const { version } = requireModule('../../package.json')

describe('release artifacts', () => {
  it('validates all seven installers and hashes only the distributed files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'papermind-release-'))
    const dir = join(root, 'artifacts')
    const expected: string[] = []
    try {
      for (const [target, formats] of Object.entries({
        'win32-x64': ['exe'], 'win32-arm64': ['exe'],
        'darwin-x64': ['dmg'], 'darwin-arm64': ['dmg'],
        'linux-x64': ['deb', 'rpm'], 'linux-arm64': ['deb'],
      })) {
        const source = join(root, target)
        mkdirSync(source)
        expect(() => collect(target, source, dir)).toThrow()
        for (const format of formats) {
          writeFileSync(join(source, 'builder output.' + format), 'installer fixture')
          expected.push(`papermind-v${version}-${target}.${format}`)
        }
        collect(target, source, dir)
      }
      expect(readdirSync(dir).sort()).toEqual(expected.sort())
      await expect(checksums('linux', dir)).rejects.toThrow()
      await checksums('all', dir)
      execFileSync('shasum', ['-a', '256', '-c', 'checksums-sha256.txt'], { cwd: dir })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
