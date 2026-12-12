import { afterEach, describe, expect, it, vi } from 'vitest'
import { migratePdfReadingPosition } from '../utils/readingPosition'
import { documentPositionKey } from '../utils/documentReader'

const hash = 'a'.repeat(64)
const legacyKey = 'papermind:reading-position:p'
const target = documentPositionKey('p', hash)

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('legacy PDF reading position migration', () => {
  it.each(['not json', 'null', '{"page":0,"offset":0}', '{"page":2.5,"offset":0}', '{"page":2,"offset":2}', '{"page":2,"offset":"0.4"}'])('ignores malformed saved data %s', value => {
    localStorage.setItem(legacyKey, value)
    migratePdfReadingPosition('p', hash, 10)
    expect(localStorage.getItem(legacyKey)).toBeNull()
    expect(localStorage.getItem(target)).toBeNull()
  })
  it('clamps an old page to the current document length and retains a valid page offset', () => {
    localStorage.setItem(legacyKey, '{"page":900,"offset":0.4}')
    migratePdfReadingPosition('p', hash, 4)
    expect(JSON.parse(localStorage.getItem(target)!)).toEqual({ mode: 'page', page: 4, y: 0.4 })
    expect(localStorage.getItem(legacyKey)).toBeNull()
  })
  it.each(['getItem', 'setItem'] as const)('tolerates storage failures in %s', method => {
    const unavailable = vi.fn(() => { throw new Error('unavailable') })
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      removeItem: vi.fn(),
      [method]: unavailable,
    })
    expect(() => migratePdfReadingPosition('p', hash, 4)).not.toThrow()
    expect(unavailable).toHaveBeenCalledOnce()
  })
})
