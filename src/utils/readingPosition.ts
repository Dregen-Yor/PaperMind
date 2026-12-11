import { documentPositionKey } from './documentReader'

export interface ReadingPosition { page: number; offset: number }
const key = (paperId: string) => `papermind:reading-position:${encodeURIComponent(paperId)}`

export function readReadingPosition(paperId: string, totalPages: number): ReadingPosition | null {
  try {
    const raw = JSON.parse(window.localStorage.getItem(key(paperId)) ?? 'null')
    if (!raw || !Number.isSafeInteger(raw.page) || raw.page < 1 || !Number.isFinite(raw.offset)
      || raw.offset < 0 || raw.offset > 1 || totalPages < 1) return null
    return { page: Math.min(raw.page, totalPages), offset: raw.offset }
  } catch { return null }
}

export function saveReadingPosition(paperId: string, position: ReadingPosition) {
  try { window.localStorage.setItem(key(paperId), JSON.stringify(position)) } catch { /* Reading remains available if local storage is disabled. */ }
}

/** Consume the ID-only legacy entry exactly once, even if the new hash key already exists. */
export function migratePdfReadingPosition(documentId: string, sourceHash: string, totalPages: number) {
  try {
    const target = documentPositionKey(documentId, sourceHash)
    const marker = `papermind:reading-position-migrated:${encodeURIComponent(documentId)}`
    if (localStorage.getItem(marker)) return
    const position = readReadingPosition(documentId, totalPages)
    localStorage.removeItem(key(documentId))
    localStorage.setItem(marker, sourceHash.toLowerCase())
    if (!localStorage.getItem(target) && position) {
      localStorage.setItem(target, JSON.stringify({ mode: 'page', page: position.page, y: position.offset }))
    }
  } catch { /* Storage failures must not prevent reading. */ }
}
