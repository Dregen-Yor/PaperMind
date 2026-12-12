import { describe, expect, expectTypeOf, it } from 'vitest'
import type { DocumentError, DocumentErrorCode } from '../types/document'
import { documentPositionKey, reduceDocumentReaderState } from '../utils/documentReader'
import { validateDocumentId } from '../utils/documentValidation'

describe('document reader contracts', () => {
  it('ignores a READY action from a stale route generation', () => {
    const state = { phase: 'loading' as const, generation: 4 }
    expect(reduceDocumentReaderState(state, { type: 'READY', generation: 3 }))
      .toBe(state)
  })

  it('binds saved positions to document identity and source bytes', () => {
    expect(documentPositionKey('doc-1', 'a'.repeat(64)))
      .toBe('document-position:doc-1:' + 'a'.repeat(64))
  })

  it.each(['', '../doc', 'a/b', 'x'.repeat(201)])('rejects unsafe document id %j', id => {
    expect(() => validateDocumentId(id)).toThrow('文档 ID 无效')
  })

  it('accepts bounded opaque document identifiers', () => {
    expect(validateDocumentId('doc-1')).toBe('doc-1')
    expect(validateDocumentId('a'.repeat(200))).toBe('a'.repeat(200))
  })

  it.each<DocumentErrorCode>([
      'DOCUMENT_NOT_FOUND',
      'SOURCE_FILE_MISSING',
      'UNSUPPORTED_FORMAT',
      'INVALID_SIGNATURE',
      'CORRUPT_DOCUMENT',
      'PDF_PASSWORD_PROTECTED',
      'RESOURCE_MISSING',
      'ACCESS_DENIED',
      'SIZE_LIMIT_EXCEEDED',
      'RENDERER_FAILED',
    ])('keeps the %s error code within the safe public shape', code => {
    const error: DocumentError = { code, message: '文档无法读取', recoverable: true }

    expect(error.code).toBe(code)
    expect(Object.keys(error).sort()).toEqual(['code', 'message', 'recoverable'])
    expectTypeOf<keyof DocumentError>().toEqualTypeOf<'code' | 'message' | 'recoverable'>()
    expect(error.message).not.toMatch(/(?:\/Users\/|[A-Z]:\\|Error:|source fragment|api[_ -]?key)/i)
  })
})
