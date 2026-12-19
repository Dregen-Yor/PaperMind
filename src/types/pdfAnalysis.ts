/** All page indexes are zero-based. Boxes use the rotated visible page, top-left origin. */
export interface PdfBox {
  x: number
  y: number
  width: number
  height: number
}

interface ElementBase {
  id: string
  box: PdfBox
}

export interface PdfTextElement extends ElementBase {
  kind: 'text'
  text: string
  fontSize: number
  direction?: string
  matrix?: number[]
  hasEOL?: boolean
  markedContentId?: string
}

export interface PdfGraphicElement extends ElementBase {
  kind: 'image' | 'path'
  resourceId?: string
  operatorIndex?: number
  matrix?: number[]
  paint?: 'fill' | 'stroke' | 'both'
}

export type PdfElement = PdfTextElement | PdfGraphicElement

export interface PdfLayoutPage {
  page: number
  width: number
  height: number
  rotation: number
  transform?: number[]
  viewBox?: number[]
  structure?: Array<{ role: string, contentIds: string[] }>
  /** Original extraction order, independent from inferred reading order. */
  elements: PdfElement[]
  warnings: string[]
}

export interface PdfContentBlock {
  id: string
  page: number
  box: PdfBox
  kind: 'heading' | 'paragraph' | 'caption' | 'formula' | 'header' | 'footer' | 'table' | 'figure'
  text: string
  memberIds: string[]
  objectId?: string
  /** Logical natural paragraph ID linking physical blocks across column/page continuations. */
  paragraphId?: string
}

export interface PdfObject {
  id: string
  kind: 'figure' | 'table' | 'formula'
  page: number
  box: PdfBox
  label?: string
  caption?: string
  captionBlockId?: string
  memberIds: string[]
  availability: 'inline' | 'location-only' | 'unavailable'
  reasons: string[]
}

export interface StructuredDocument {
  blocks: PdfContentBlock[]
  objects: PdfObject[]
  links: Array<{ from: string, to: string, kind: 'mentions' | 'caption' | 'contains' }>
  warnings: string[]
}
