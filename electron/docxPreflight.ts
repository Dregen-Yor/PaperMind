import { crc32, inflateRawSync } from 'zlib'
import JSZip from 'jszip'

/**
 * Approved DOCX safety budgets. Changing one is a security-policy change and
 * needs its own boundary test.
 */
export const DOCX_LIMITS = {
  compressedBytes: 64 * 1024 * 1024,
  entries: 10_000,
  entryBytes: 64 * 1024 * 1024,
  expandedBytes: 512 * 1024 * 1024,
  ratio: 200,
  xmlBytes: 32 * 1024 * 1024,
  xmlElements: 250_000,
  xmlDepth: 256,
}
export type DocxLimits = typeof DOCX_LIMITS
export interface DocxPreflightResult {
  warnings: string[]
  partNames: string[]
}
/** Carries only a code: never a package name, path or content fragment. */
export class DocxPreflightError extends Error {
  constructor(readonly code: 'CORRUPT_DOCUMENT' | 'SIZE_LIMIT_EXCEEDED') { super(code) }
}
const corrupt = (): never => { throw new DocxPreflightError('CORRUPT_DOCUMENT') }
const tooLarge = (): never => { throw new DocxPreflightError('SIZE_LIMIT_EXCEEDED') }

interface Entry {
  name: string
  method: number
  crc: number
  compressedSize: number
  size: number
  start: number
  dataStart: number
  end: number
}

const END_RECORD = 0x06054b50
const CENTRAL_RECORD = 0x02014b50
const LOCAL_RECORD = 0x04034b50
// Parts that can only be alternative-format chunks in a word-processing package.
const ACTIVE_PART = /\.(?:x?html?|mht(?:ml)?|rtf)$/i

function validName(name: string) {
  if (!name || name.length > 1024 || /[\x00-\x1f\x7f\\]/.test(name) || name.startsWith('/') || /^[a-z]:/i.test(name)) return false
  const segments = (name.endsWith('/') ? name.slice(0, -1) : name).split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

/**
 * Reads the central directory without inflating anything. The directory is
 * the only source of names, sizes and methods, matching what JSZip uses, and
 * anything a second reader could interpret differently is refused.
 */
function inspectZipCentralDirectory(bytes: Buffer, limits: DocxLimits): Entry[] {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== LOCAL_RECORD) corrupt()
  let endOffset = -1
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 0xffff); offset--) {
    if (bytes.readUInt32LE(offset) === END_RECORD) { endOffset = offset; break }
  }
  if (endOffset < 0) corrupt()
  const disk = bytes.readUInt16LE(endOffset + 4)
  const directoryDisk = bytes.readUInt16LE(endOffset + 6)
  const diskEntries = bytes.readUInt16LE(endOffset + 8)
  const count = bytes.readUInt16LE(endOffset + 10)
  const directorySize = bytes.readUInt32LE(endOffset + 12)
  const directoryOffset = bytes.readUInt32LE(endOffset + 16)
  // The last end record must be the real one: a comment may not hide another.
  if (endOffset + 22 + bytes.readUInt16LE(endOffset + 20) !== bytes.length) corrupt()
  // ZIP64 and multi-disk archives are never needed below the source limit.
  if (disk || directoryDisk || diskEntries !== count || count === 0xffff
    || directorySize === 0xffffffff || directoryOffset === 0xffffffff) corrupt()
  if (directoryOffset + directorySize !== endOffset) corrupt()
  if (count > limits.entries) tooLarge()

  const entries: Entry[] = []
  const names = new Set<string>()
  let offset = directoryOffset
  let expanded = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > endOffset || bytes.readUInt32LE(offset) !== CENTRAL_RECORD) corrupt()
    const flags = bytes.readUInt16LE(offset + 8)
    const method = bytes.readUInt16LE(offset + 10)
    const crc = bytes.readUInt32LE(offset + 16)
    const compressedSize = bytes.readUInt32LE(offset + 20)
    const size = bytes.readUInt32LE(offset + 24)
    const nameLength = bytes.readUInt16LE(offset + 28)
    const extraLength = bytes.readUInt16LE(offset + 30)
    const commentLength = bytes.readUInt16LE(offset + 32)
    const start = bytes.readUInt32LE(offset + 42)
    const next = offset + 46 + nameLength + extraLength + commentLength
    if (next > endOffset || bytes.readUInt16LE(offset + 34)) corrupt()
    // Bit 0: traditional encryption; bit 6: strong encryption.
    if (flags & 0x41 || (method !== 0 && method !== 8)) corrupt()
    if (compressedSize === 0xffffffff || size === 0xffffffff || start === 0xffffffff) corrupt()
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength)
    let name = ''
    if (flags & 0x0800) {
      try { name = new TextDecoder('utf-8', { fatal: true }).decode(rawName) } catch { corrupt() }
    } else {
      if (rawName.some(byte => byte > 0x7e)) corrupt()
      name = rawName.toString('latin1')
    }
    if (!validName(name)) corrupt()
    // OPC part names are case-insensitive, so near-duplicates are ambiguous.
    const key = name.toLowerCase()
    if (names.has(key)) corrupt()
    names.add(key)
    // An Info-ZIP Unicode path field would let another reader see a new name.
    for (let extra = offset + 46 + nameLength, extraEnd = extra + extraLength; extra < extraEnd;) {
      if (extra + 4 > extraEnd) corrupt()
      const id = bytes.readUInt16LE(extra)
      const length = bytes.readUInt16LE(extra + 2)
      if (id === 0x7075 || id === 0x0001 || extra + 4 + length > extraEnd) corrupt()
      extra += 4 + length
    }
    if (name.endsWith('/') && (size || compressedSize)) corrupt()
    if (size > limits.entryBytes) tooLarge()
    expanded += size
    if (expanded > limits.expandedBytes) tooLarge()
    if (!compressedSize && size) corrupt()
    if (size > compressedSize * limits.ratio) tooLarge()

    if (start + 30 > directoryOffset || bytes.readUInt32LE(start) !== LOCAL_RECORD) corrupt()
    const localFlags = bytes.readUInt16LE(start + 6)
    const localNameLength = bytes.readUInt16LE(start + 26)
    const dataStart = start + 30 + localNameLength + bytes.readUInt16LE(start + 28)
    const end = dataStart + compressedSize
    if (localFlags & 0x41 || bytes.readUInt16LE(start + 8) !== method || end > directoryOffset
      || !bytes.subarray(start + 30, start + 30 + localNameLength).equals(rawName)) corrupt()
    entries.push({ name, method, crc, compressedSize, size, start, dataStart, end })
    offset = next
  }
  if (offset !== endOffset) corrupt()
  // Overlapping local records are how a few bytes expand many times over.
  const ordered = [...entries].sort((left, right) => left.start - right.start)
  for (let index = 1; index < ordered.length; index++) if (ordered[index].start < ordered[index - 1].end) corrupt()
  return entries
}

/** Inflates one entry under a hard output bound and verifies size and CRC. */
function readEntry(bytes: Buffer, entry: Entry) {
  const stored = bytes.subarray(entry.dataStart, entry.end)
  let data: Buffer = stored
  if (entry.method === 8) {
    // The declared size is already within budget, so a lying entry stops here
    // instead of expanding without limit.
    try { data = inflateRawSync(stored, { maxOutputLength: Math.max(1, entry.size) }) } catch { corrupt() }
  }
  if (data.length !== entry.size || crc32(data) !== entry.crc) corrupt()
  return data
}

function decodeXml(data: Buffer) {
  // The renderer reads every part as UTF-8, so nothing else may be inspected
  // under a different decoding than the one that will be rendered.
  let text = ''
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { corrupt() }
  if (text.includes('\0')) corrupt()
  const declared = /^\s*<\?xml\s[^?]*?encoding\s*=\s*["']([^"']*)["']/.exec(text)?.[1]
  if (declared !== undefined && !/^utf-8$/i.test(declared)) corrupt()
  return text
}

function decodeAttribute(value: string) {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (_match, hex?: string, decimal?: string, named?: string) => {
    if (named) {
      const known = ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[named]
      return known ?? corrupt()
    }
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : corrupt()
  })
}

function attributes(source: string) {
  const result = new Map<string, string>()
  const pattern = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    // A repeated attribute is malformed, and readers disagree on which wins.
    if (match[1] === 'xmlns' || match[1].startsWith('xmlns:')) continue
    // The renderer reads attributes by local name, so a prefix must not hide one.
    const name = match[1].slice(match[1].indexOf(':') + 1)
    if (result.has(name)) corrupt()
    result.set(name, decodeAttribute(match[2] ?? match[3]))
  }
  return result
}

const PACKAGE_ORIGIN = 'http://package.invalid'
// Relationship types whose target the renderer parses as markup.
const MARKUP_RELATIONSHIP = /\/(?:officeDocument|fontTable|numbering|styles|stylesWithEffects|theme|settings|webSettings|footnotes|endnotes|footer|header|comments|commentsExtended|extended-properties|core-properties|custom-properties)$/
// External targets that are only ever text: a link the reader may choose to
// open, and the template path Word records for documents based on one.
const EXTERNAL_TEXT_RELATIONSHIP = /\/(?:hyperlink|attachedTemplate)$/
function inspectRelationship(tag: string, partName: string, markupTargets: Set<string>) {
  const values = attributes(tag)
  const type = values.get('Type') ?? ''
  const target = values.get('Target') ?? ''
  const mode = values.get('TargetMode')
  if (/\/aFChunk$/i.test(type)) corrupt()
  if (mode === 'External') {
    // Any other external relationship could make a renderer fetch something.
    if (!EXTERNAL_TEXT_RELATIONSHIP.test(type)) corrupt()
    return
  }
  if (mode !== undefined && mode !== 'Internal') corrupt()
  if (/[\\\x00-\x1f]/.test(target) || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) corrupt()
  // Resolve like the renderer does; an internal target must stay a package part.
  const owner = partName.replace(/(^|\/)_rels\/[^/]*$/i, '$1')
  let resolved = ''
  try {
    const url = new URL(target, `${PACKAGE_ORIGIN}/${owner}`)
    if (url.origin !== PACKAGE_ORIGIN) corrupt()
    resolved = url.toString().slice(PACKAGE_ORIGIN.length + 1)
  } catch { corrupt() }
  if (MARKUP_RELATIONSHIP.test(type)) {
    // Whatever such a relationship names is parsed as markup, whatever its
    // extension or leading bytes; the package root uses the target as written.
    markupTargets.add(resolved)
    markupTargets.add(target.replace(/^\//, ''))
  }
}

/**
 * Walks markup without expanding entities or building a tree. Any DTD or
 * entity declaration is refused before elements are counted.
 */
function inspectXml(source: string, partName: string, limits: DocxLimits, markupTargets: Set<string>) {
  inspectMarkup(source, partName, limits, markupTargets)
  // The renderer may drop everything between the first "<?" and the last "?>"
  // on that line before parsing. Whatever survives that must pass as well, so
  // nothing can hide behind a declaration-like span.
  const trimmed = source.replace(/<[?].*[?]>/, '')
  if (trimmed !== source.replace(/<[?][^]*?[?]>/, '')) inspectMarkup(trimmed, partName, limits, markupTargets)
}

function inspectMarkup(text: string, partName: string, limits: DocxLimits, markupTargets: Set<string>) {
  const relationships = /\.rels$/i.test(partName)
  let depth = 0
  let elements = 0
  let index = text.indexOf('<')
  while (index >= 0) {
    let next: number
    if (text.startsWith('<!--', index)) {
      next = text.indexOf('-->', index + 4)
      if (next < 0) corrupt()
      next += 3
    } else if (text.startsWith('<![CDATA[', index)) {
      next = text.indexOf(']]>', index + 9)
      if (next < 0 || !depth) corrupt()
      next += 3
    } else if (text.startsWith('<?', index)) {
      next = text.indexOf('?>', index + 2)
      if (next < 0) corrupt()
      next += 2
    } else if (text[index + 1] === '!') {
      // <!DOCTYPE, <!ENTITY and every other declaration.
      return corrupt()
    } else {
      let end = index + 1
      for (let quote = 0; ; end++) {
        const code = text.charCodeAt(end)
        if (Number.isNaN(code) || code === 60) corrupt()
        if (quote) { if (code === quote) quote = 0 } else if (code === 34 || code === 39) quote = code
        else if (code === 62) break
      }
      next = end + 1
      if (text[index + 1] === '/') {
        if (--depth < 0) corrupt()
      } else {
        const tag = text.slice(index + 1, text[end - 1] === '/' ? end - 1 : end)
        const name = /^[^\s/]+/.exec(tag)?.[0]
        if (!name || (!depth && elements)) return corrupt()
        if (++elements > limits.xmlElements) tooLarge()
        const local = name.slice(name.indexOf(':') + 1)
        if (local === 'altChunk') corrupt()
        if (relationships && local === 'Relationship') inspectRelationship(tag.slice(name.length), partName, markupTargets)
        if (text[end - 1] !== '/' && ++depth > limits.xmlDepth) tooLarge()
      }
    }
    index = text.indexOf('<', next)
  }
  if (depth || !elements) corrupt()
}

function effectiveLimits(overrides: Partial<DocxLimits>): DocxLimits {
  const limits = { ...DOCX_LIMITS }
  for (const key of Object.keys(limits) as Array<keyof DocxLimits>) {
    const value = overrides[key]
    // Callers and tests may tighten a budget but never widen it.
    if (typeof value === 'number' && value >= 0) limits[key] = Math.min(limits[key], value)
  }
  return limits
}

/**
 * Validates a DOCX package before any renderer sees it: container structure
 * and budgets from the central directory, then bounded inflation with CRC
 * checks, then markup, relationship and alternative-content inspection.
 */
export function preflightDocxSync(input: Uint8Array, overrides: Partial<DocxLimits> = {}): DocxPreflightResult {
  const limits = effectiveLimits(overrides)
  if (input.byteLength > limits.compressedBytes) tooLarge()
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  const entries = inspectZipCentralDirectory(bytes, limits)
  const names = new Set(entries.map(entry => entry.name))
  if (!names.has('[Content_Types].xml') || !names.has('word/document.xml')) corrupt()
  const markupTargets = new Set<string>()
  const inspect = (entry: Entry, data: Buffer) => {
    if (data.length > limits.xmlBytes) tooLarge()
    inspectXml(decodeXml(data), entry.name, limits, markupTargets)
  }
  const other: Array<[Entry, Buffer]> = []
  for (const entry of entries) {
    if (ACTIVE_PART.test(entry.name)) corrupt()
    // Every entry is inflated under its bound and CRC-checked, markup or not.
    const data = readEntry(bytes, entry)
    if (/\.(?:xml|rels)$/i.test(entry.name)) inspect(entry, data)
    else other.push([entry, data])
  }
  // A relationship can point the renderer at any part, so the extension does
  // not decide what gets parsed as markup. Media and embedded objects that no
  // markup relationship names are only ever handled as opaque bytes.
  for (const [entry, data] of other) if (markupTargets.has(entry.name)) inspect(entry, data)
  return { warnings: [], partNames: entries.map(entry => entry.name) }
}

export async function preflightDocx(input: Uint8Array, overrides: Partial<DocxLimits> = {}): Promise<DocxPreflightResult> {
  const result = preflightDocxSync(input, overrides)
  // The renderer reads the package through JSZip; it must see the same parts.
  let seen: string[] = []
  try { seen = Object.keys((await JSZip.loadAsync(input)).files) } catch { corrupt() }
  const expected = new Set(result.partNames)
  if (seen.length !== expected.size || seen.some(name => !expected.has(name))) corrupt()
  return result
}
