import type { DocumentError } from '../types/document'
import { validateDocumentId } from './documentValidation'

export type DocumentReaderState =
  | { phase: 'idle'; generation: number }
  | { phase: 'loading'; generation: number }
  | { phase: 'ready'; generation: number }
  | { phase: 'reloading'; generation: number }
  | { phase: 'error'; generation: number; error: DocumentError }

export type DocumentReaderAction =
  | { type: 'READY'; generation: number }
  | { type: 'RELOADING'; generation: number }
  | { type: 'FAILED'; generation: number; error: DocumentError }
  | { type: 'RESET'; generation: number }

export function documentPositionKey(id: string, hash: string): string {
  validateDocumentId(id)
  if (!/^[a-f0-9]{64}$/i.test(hash)) throw new Error('文档哈希无效')
  return `document-position:${id}:${hash.toLowerCase()}`
}

export function reduceDocumentReaderState(
  state: DocumentReaderState,
  action: DocumentReaderAction,
): DocumentReaderState {
  if (action.generation !== state.generation) return state

  switch (action.type) {
    case 'READY':
      return state.phase === 'loading' || state.phase === 'reloading'
        ? { phase: 'ready', generation: state.generation }
        : state
    case 'RELOADING':
      return state.phase === 'ready'
        ? { phase: 'reloading', generation: state.generation }
        : state
    case 'FAILED':
      return state.phase === 'loading' || state.phase === 'reloading'
        ? { phase: 'error', generation: state.generation, error: action.error }
        : state
    case 'RESET':
      return { phase: 'idle', generation: state.generation }
  }
}
