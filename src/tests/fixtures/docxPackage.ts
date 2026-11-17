import { crc32, deflateRawSync } from 'zlib'

export interface RawZipEntry {
  data: string | Uint8Array
  method?: number
  flags?: number
  /** Lie about sizes or checksum in both the local and central records. */
  declaredSize?: number
  declaredCompressedSize?: number
  crc?: number
  /** Name written to the local header when it must differ from the central one. */
  localName?: string
  /** Raw extra field appended to the central record. */
  centralExtra?: Uint8Array
  /** Reuse another entry's local record, as overlapping-entry bombs do. */
  shareLocalOf?: string
}
export interface RawZipOptions {
  comment?: Uint8Array
  /** Bytes written between the last local record and the central directory. */
  gap?: Uint8Array
  /** Entry count recorded in the end record. */
  declaredEntries?: number
  prefix?: Uint8Array
}

/**
 * Minimal ZIP writer that records exactly what a test asks for, including
 * names and size fields a well-behaved archiver would refuse to produce.
 */
export function zip(entries: Record<string, string | Uint8Array | RawZipEntry>, options: RawZipOptions = {}) {
  const prefix = Buffer.from(options.prefix ?? [])
  const locals: Buffer[] = []
  const central: Buffer[] = []
  const offsets = new Map<string, number>()
  let offset = prefix.length
  for (const [name, value] of Object.entries(entries)) {
    const entry: RawZipEntry = typeof value === 'string' || value instanceof Uint8Array ? { data: value } : value
    const data = Buffer.from(entry.data)
    const method = entry.method ?? 8
    const stored = method === 8 ? deflateRawSync(data) : data
    const flags = entry.flags ?? 0x0800
    const crc = entry.crc ?? crc32(data)
    const size = entry.declaredSize ?? data.length
    const compressed = entry.declaredCompressedSize ?? stored.length
    const centralName = Buffer.from(name)
    let localOffset = offset
    if (entry.shareLocalOf !== undefined) localOffset = offsets.get(entry.shareLocalOf)!
    else {
      const localName = Buffer.from(entry.localName ?? name)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(flags, 6)
      local.writeUInt16LE(method, 8)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(compressed, 18)
      local.writeUInt32LE(size, 22)
      local.writeUInt16LE(localName.length, 26)
      locals.push(local, localName, stored)
      offset += 30 + localName.length + stored.length
    }
    offsets.set(name, localOffset)
    const extra = Buffer.from(entry.centralExtra ?? [])
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(flags, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(compressed, 20)
    header.writeUInt32LE(size, 24)
    header.writeUInt16LE(centralName.length, 28)
    header.writeUInt16LE(extra.length, 30)
    header.writeUInt32LE(localOffset, 42)
    central.push(header, centralName, extra)
  }
  const gap = Buffer.from(options.gap ?? [])
  const directory = Buffer.concat(central)
  const comment = Buffer.from(options.comment ?? [])
  const count = options.declaredEntries ?? Object.keys(entries).length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset + gap.length, 16)
  end.writeUInt16LE(comment.length, 20)
  return Buffer.concat([prefix, ...locals, gap, directory, end, comment])
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006'
export const relationshipType = (name: string) => `${R}/${name}`
export const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
export function relationships(...items: string[]) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PACKAGE}/relationships">${items.join('')}</Relationships>`
}
export const rootRelationships = relationships(`<Relationship Id="rId1" Type="${relationshipType('officeDocument')}" Target="word/document.xml"/>`)
export function documentXml(body = '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p><w:p><w:r><w:t>Hello Word</w:t></w:r></w:p>') {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}</w:body></w:document>`
}

/** A small valid DOCX package; later keys replace or (with `null`) remove defaults. */
export function docxEntries(extra: Record<string, string | Uint8Array | RawZipEntry | null> = {}) {
  const entries: Record<string, string | Uint8Array | RawZipEntry | null> = {
    '[Content_Types].xml': contentTypes,
    '_rels/.rels': rootRelationships,
    'word/document.xml': documentXml(),
    ...extra,
  }
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== null)) as Record<string, string | Uint8Array | RawZipEntry>
}
export function docx(extra: Record<string, string | Uint8Array | RawZipEntry | null> = {}, options?: RawZipOptions) {
  return zip(docxEntries(extra), options)
}
export function docxWithDocumentRelationship(attributes: string, extra: Record<string, string | Uint8Array | RawZipEntry | null> = {}) {
  return docx({ 'word/_rels/document.xml.rels': relationships(`<Relationship Id="rId9" ${attributes}/>`), ...extra })
}
