import type { DocumentPosition } from '../types/document'
import { documentPositionKey } from './documentReader'

function readLegacyPosition(key: string, totalPages: number): DocumentPosition | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!raw || !Number.isSafeInteger(raw.page) || raw.page < 1 || !Number.isFinite(raw.offset)
      || raw.offset < 0 || raw.offset > 1 || totalPages < 1) return null
    return { mode: 'page', page: Math.min(raw.page, totalPages), y: raw.offset }
  } catch { return null }
}

/** Consume the ID-only legacy entry exactly once, even if the new hash key already exists. */
export function migratePdfReadingPosition(documentId: string, sourceHash: string, totalPages: number) {
  try {
    const target = documentPositionKey(documentId, sourceHash)
    const encodedId = encodeURIComponent(documentId)
    const marker = `papermind:reading-position-migrated:${encodedId}`
    if (localStorage.getItem(marker)) return
    const legacyKey = `papermind:reading-position:${encodedId}`
    const position = readLegacyPosition(legacyKey, totalPages)
    localStorage.removeItem(legacyKey)
    localStorage.setItem(marker, sourceHash.toLowerCase())
    if (!localStorage.getItem(target) && position) {
      localStorage.setItem(target, JSON.stringify(position))
    }
  } catch { /* Storage failures must not prevent reading. */ }
}
