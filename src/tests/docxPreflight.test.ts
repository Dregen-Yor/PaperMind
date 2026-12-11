// @vitest-environment node
import JSZip from 'jszip'
import { deflateRawSync } from 'zlib'
import { describe, expect, it } from 'vitest'
import { DOCX_LIMITS, preflightDocx, preflightDocxSync } from '../../electron/docxPreflight'
import { docx, docxEntries, docxWithDocumentRelationship, documentXml, relationshipType, relationships, zip } from './fixtures/docxPackage'

const corrupt = { code: 'CORRUPT_DOCUMENT' }
const tooLarge = { code: 'SIZE_LIMIT_EXCEEDED' }
const image = relationshipType('image')
const hyperlink = relationshipType('hyperlink')
/** Deterministic bytes that deflate cannot shrink much. */
function noise(size: number) {
  let state = 0x9e3779b9
  return Buffer.from(Array.from({ length: size }, () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 24))
}

describe('DOCX package preflight', () => {
  it('accepts a minimal package and reports its part names', async () => {
    const result = await preflightDocx(docx({ 'word/media/image1.png': { data: Buffer.from([137, 80, 78, 71]), method: 0 } }))
    expect(result).toEqual({ warnings: [], partNames: ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/media/image1.png'] })
  })

  it('accepts a package written by JSZip, directory entries, internal targets and external hyperlinks', async () => {
    const archive = new JSZip()
    for (const [name, data] of Object.entries({
      '[Content_Types].xml': '<Types/>', '_rels/.rels': relationships(), 'word/document.xml': documentXml(),
      'word/_rels/document.xml.rels': relationships(
        `<Relationship Id="rId1" Type="${image}" Target="media/a.png"/>`,
        `<Relationship Id="rId2" Type="${image}" Target="/word/media/a.png" TargetMode="Internal"/>`,
        `<Relationship Id="rId3" Type="${hyperlink}" Target="https://example.org/a?b=1" TargetMode="External"/>`,
        `<Relationship Id="rId4" Type="${hyperlink}" Target="#bookmark"/>`,
      ),
    })) archive.file(name, data)
    archive.folder('word/media')
    const bytes = await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    await expect(preflightDocx(bytes)).resolves.toMatchObject({ warnings: [] })
  })

  it('accepts constructs that ordinary Word documents contain', async () => {
    const settings = relationships(`<Relationship Id="rId1" Type="${relationshipType('attachedTemplate')}" Target="file:///C:\\Users\\me\\Templates\\IEEE.dotx" TargetMode="External"/>`)
    const svg = '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>'
    await expect(preflightDocx(docx({
      'word/settings.xml': '<w:settings xmlns:w="urn:w"/>',
      'word/_rels/settings.xml.rels': settings,
      'word/media/image1.svg': svg,
      'word/media/image2.emf': Buffer.from([1, 0, 0, 0, 0x3c, 0x21]),
      'word/embeddings/oleObject1.bin': Buffer.from('<not markup'),
      'docProps/core.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="urn:cp"/>',
      'customXml/item1.xml': '\ufeff<?xml version="1.0"?><root/>',
      'word/_rels/document.xml.rels': relationships(
        `<Relationship Id="rId1" Type="${relationshipType('settings')}" Target="settings.xml"/>`,
        `<Relationship Id="rId2" Type="${image}" Target="media/image1.svg"/>`,
        `<Relationship Id="rId3" Type="${relationshipType('oleObject')}" Target="embeddings/oleObject1.bin"/>`,
        `<Relationship Id="rId4" Type="${relationshipType('customXml')}" Target="../customXml/item1.xml"/>`,
      ),
    }))).resolves.toMatchObject({ warnings: [] })
  })

  it.each([
    ['traversal', zip({ '../escape.xml': '<x/>' })],
    ['traversal below a directory', docx({ 'word/../../escape.xml': '<x/>' })],
    ['absolute name', docx({ '/word/absolute.xml': '<x/>' })],
    ['backslash name', docx({ 'word\\evil.xml': '<x/>' })],
    ['drive letter', docx({ 'C:/evil.xml': '<x/>' })],
    ['NUL in name', docx({ 'word/a\0.xml': '<x/>' })],
    ['empty segment', docx({ 'word//a.xml': '<x/>' })],
    ['dot segment', docx({ 'word/./a.xml': '<x/>' })],
    ['case-colliding names', docx({ 'WORD/DOCUMENT.XML': documentXml() })],
    ['external image relationship', docxWithDocumentRelationship(`Type="${image}" Target="https://evil.test/x.png" TargetMode="External"`)],
    ['external relationship using a character reference', docxWithDocumentRelationship(`Type="${image}" Target="https://evil.test/x.png" TargetMode="Exter&#110;al"`)],
    ['external relationship using single quotes', docxWithDocumentRelationship(`Type='${image}' Target='file:///etc/passwd' TargetMode='External'`)],
    ['unknown target mode', docxWithDocumentRelationship(`Type="${hyperlink}" Target="https://example.org" TargetMode="external"`)],
    ['URL target without a target mode', docxWithDocumentRelationship(`Type="${image}" Target="https://evil.test/x.png"`)],
    ['file target without a target mode', docxWithDocumentRelationship(`Type="${image}" Target="file:///etc/passwd"`)],
    ['network-path target', docxWithDocumentRelationship(`Type="${image}" Target="//evil.test/x.png"`)],
    ['backslash network target', docxWithDocumentRelationship(`Type="${image}" Target="\\\\evil.test\\x.png"`)],
    ['duplicate relationship attribute', docxWithDocumentRelationship(`Type="${hyperlink}" Target="a" TargetMode="Internal" TargetMode="External"`)],
    ['altChunk relationship', docxWithDocumentRelationship(`Type="${relationshipType('aFChunk')}" Target="chunk.xml"`)],
    ['altChunk part', docx({ 'word/afchunk.html': '<script>bad()</script>' })],
    ['altChunk element', docx({ 'word/document.xml': documentXml('<w:altChunk r:id="rId9"/>') })],
    ['prefixed altChunk element', docx({ 'word/document.xml': documentXml('<x:altChunk xmlns:x="urn:x"/>') })],
    ['markup hidden from inspection behind a declaration-like comment', docx({ 'word/document.xml': '<?xml version="1.0"?><x/><!-- ?><!DOCTYPE x [<!ENTITY a "aaaa">]><w:document>&a;</w:document><!-- -->' })],
    ['a second XML declaration', docx({ 'word/styles.xml': '<?xml version="1.0"?><a/><?xml version="1.0"?>' })],
    ['main document relationship aimed at a part that is not inspected as XML', docx({
      '_rels/.rels': relationships(`<Relationship Id="rId1" Type="${relationshipType('officeDocument')}" Target="word/main.bin"/>`),
      'word/main.bin': Buffer.concat([Buffer.from([0xf0, 0x8f, 0xbb, 0xbf]), Buffer.from('<!DOCTYPE x [<!ENTITY y "z">]><x>&y;</x>')]),
    })],
    ['styles relationship aimed at a non-XML part', docxWithDocumentRelationship(`Type="${relationshipType('styles')}" Target="styles.bin"`, { 'word/styles.bin': '\ufeff\ufeff<!DOCTYPE x><x/>' })],
    ['XML part type declared external', docxWithDocumentRelationship(`Type="${relationshipType('numbering')}" Target="numbering.xml" TargetMode="External"`)],
    ['namespaced external relationship attributes', docxWithDocumentRelationship(`xmlns:q="urn:q" Type="${image}" q:Target="https://evil.test/a.png" q:TargetMode="External"`)],
    ['prefixed and plain copies of one relationship attribute', docxWithDocumentRelationship(`xmlns:q="urn:q" Type="${image}" Target="media/a.png" q:Target="https://evil.test/a.png"`)],
    ['UTF-16 XML that the renderer would misread', docx({ 'word/styles.xml': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<x/>', 'utf16le')]) })],
    ['DTD entity', docx({ 'word/document.xml': '<!DOCTYPE x [<!ENTITY y "z">]><x>&y;</x>' })],
    ['DTD in a relationship part', docx({ '_rels/.rels': '<!DOCTYPE Relationships SYSTEM "file:///etc/passwd"><Relationships/>' })],
    ['entity declaration', docx({ 'word/styles.xml': '<!ENTITY y "z"><x/>' })],
    ['unsupported XML encoding', docx({ 'word/styles.xml': '<?xml version="1.0" encoding="UTF-7"?><x/>' })],
    ['invalid UTF-8 XML', docx({ 'word/styles.xml': Buffer.from([0x3c, 0x78, 0xff, 0x2f, 0x3e]) })],
    ['unbalanced XML', docx({ 'word/styles.xml': '<a><b></a>' })],
    ['unterminated XML', docx({ 'word/styles.xml': '<a><b' })],
    ['encrypted entry', docx({ 'word/document.xml': { data: documentXml(), flags: 0x0801 } })],
    ['strongly encrypted entry', docx({ 'word/styles.xml': { data: '<x/>', flags: 0x0840 } })],
    ['CRC failure', docx({ 'word/document.xml': { data: documentXml(), crc: 1 } })],
    ['unsupported compression method', docx({ 'word/media/a.bin': { data: 'abc', method: 12 } })],
    ['declared size smaller than content', docx({ 'word/media/a.bin': { data: noise(4096), declaredSize: 10 } })],
    ['declared size larger than content', docx({ 'word/media/a.bin': { data: noise(4096), declaredSize: 5000 } })],
    ['stored size mismatch', docx({ 'word/media/a.bin': { data: 'abcdef', method: 0, declaredSize: 3 } })],
    ['compressed size past the directory', docx({ 'word/media/a.bin': { data: 'abcdef', method: 0, declaredCompressedSize: 1 << 20, declaredSize: 1 << 20 } })],
    ['local name differing from the directory', docx({ 'word/media/a.bin': { data: 'abc', localName: 'word/media/b.bin' } })],
    ['overlapping entries', docx({ 'word/media/a.bin': 'abc', 'word/media/b.bin': { data: 'abc', shareLocalOf: 'word/media/a.bin' } })],
    ['Unicode path override', docx({ 'word/media/a.bin': { data: 'abc', centralExtra: Buffer.from([0x75, 0x70, 5, 0, 1, 0, 0, 0, 0]) } })],
    ['high-byte name without the UTF-8 flag', docx({ 'word/caf\u00e9.xml': { data: '<x/>', flags: 0 } })],
    ['archive comment hiding a second end record', docx({}, { comment: zip({ 'x.xml': '<x/>' }).subarray(-22) })],
    ['entry count mismatch', docx({}, { declaredEntries: 2 })],
    ['zip64 entry count', docx({}, { declaredEntries: 0xffff })],
    ['missing [Content_Types].xml', docx({ '[Content_Types].xml': null })],
    ['missing word/document.xml', docx({ 'word/document.xml': null })],
    ['truncated archive', docx().subarray(0, 60)],
    ['not an archive', Buffer.from('PK\x03\x04basic zip container')],
    ['empty input', Buffer.alloc(0)],
  ])('rejects %s before rendering', async (_name, bytes) => {
    await expect(preflightDocx(bytes)).rejects.toMatchObject(corrupt)
    expect(() => preflightDocxSync(bytes)).toThrow(expect.objectContaining(corrupt))
  })

  it('never includes package content or names in the error', async () => {
    const error = await preflightDocx(docx({ 'word/secret-name.xml': '<!DOCTYPE secretcontent><x/>' })).catch(value => value)
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/secret/)
  })

  describe('budgets', () => {
    const stored = (size: number) => ({ data: noise(size), method: 0 })
    const base = docx()
    const baseExpanded = [...Object.values(docxEntries())].reduce((total, data) => total + Buffer.byteLength(data as string), 0)

    it('publishes the approved limits', () => {
      expect(DOCX_LIMITS).toEqual({
        compressedBytes: 64 * 1024 * 1024, entries: 10_000, entryBytes: 64 * 1024 * 1024, expandedBytes: 512 * 1024 * 1024,
        ratio: 200, xmlBytes: 32 * 1024 * 1024, xmlElements: 250_000, xmlDepth: 256,
      })
    })
    it('never widens a limit beyond the approved budget', async () => {
      const deep = docx({ 'word/styles.xml': { data: '<a>'.repeat(257) + '</a>'.repeat(257), method: 0 } })
      await expect(preflightDocx(deep, { xmlDepth: 1e9 })).rejects.toMatchObject(tooLarge)
      const dense = docx({ 'word/media/a.bin': Buffer.alloc(100_000, 97) })
      await expect(preflightDocx(dense, { ratio: 1e9 })).rejects.toMatchObject(tooLarge)
    })
    it('enforces the compressed source size at the exact boundary', async () => {
      await expect(preflightDocx(base, { compressedBytes: base.length })).resolves.toBeTruthy()
      await expect(preflightDocx(base, { compressedBytes: base.length - 1 })).rejects.toMatchObject(tooLarge)
    })
    it('enforces the entry count at the exact boundary', async () => {
      await expect(preflightDocx(docx({ 'word/a.bin': 'a', 'word/b.bin': 'b' }), { entries: 5 })).resolves.toBeTruthy()
      await expect(preflightDocx(docx({ 'word/a.bin': 'a', 'word/b.bin': 'b', 'word/c.bin': 'c' }), { entries: 5 })).rejects.toMatchObject(tooLarge)
    })
    it('enforces the per-entry expanded size at the exact boundary', async () => {
      await expect(preflightDocx(docx({ 'word/a.bin': stored(2048) }), { entryBytes: 2048 })).resolves.toBeTruthy()
      await expect(preflightDocx(docx({ 'word/a.bin': stored(2049) }), { entryBytes: 2048 })).rejects.toMatchObject(tooLarge)
    })
    it('enforces the total expanded size at the exact boundary', async () => {
      const limits = { expandedBytes: baseExpanded + 1000 }
      await expect(preflightDocx(docx({ 'word/a.bin': stored(1000) }), limits)).resolves.toBeTruthy()
      await expect(preflightDocx(docx({ 'word/a.bin': stored(1001) }), limits)).rejects.toMatchObject(tooLarge)
    })
    it('enforces the compression ratio at the exact boundary', async () => {
      const packed = deflateRawSync(Buffer.alloc(4000, 97))
      const entry = { data: Buffer.alloc(4000, 97) }
      const exact = Math.ceil(4000 / packed.length)
      await expect(preflightDocx(docx({ 'word/a.bin': entry }), { ratio: exact })).resolves.toBeTruthy()
      await expect(preflightDocx(docx({ 'word/a.bin': entry }), { ratio: exact - 1 })).rejects.toMatchObject(tooLarge)
      await expect(preflightDocx(docx({ 'word/a.bin': { data: '', method: 0, declaredSize: 1 } }))).rejects.toMatchObject(corrupt)
    })
    it('enforces the XML part size at the exact boundary', async () => {
      const xml = (size: number) => docx({ 'word/styles.xml': { data: `<a>${'x'.repeat(size - 7)}</a>`, method: 0 } })
      await expect(preflightDocx(xml(1024), { xmlBytes: 1024 })).resolves.toBeTruthy()
      await expect(preflightDocx(xml(1025), { xmlBytes: 1024 })).rejects.toMatchObject(tooLarge)
    })
    it('enforces the XML element count at the exact boundary', async () => {
      const xml = (count: number) => docx({ 'word/styles.xml': { data: `<a>${'<b/>'.repeat(count - 1)}</a>`, method: 0 } })
      await expect(preflightDocx(xml(40), { xmlElements: 40 })).resolves.toBeTruthy()
      await expect(preflightDocx(xml(41), { xmlElements: 40 })).rejects.toMatchObject(tooLarge)
    })
    it('enforces the XML depth at the exact boundary', async () => {
      const xml = (depth: number) => docx({ 'word/styles.xml': { data: '<a>'.repeat(depth) + '</a>'.repeat(depth), method: 0 } })
      await expect(preflightDocx(xml(9), { xmlDepth: 9 })).resolves.toBeTruthy()
      await expect(preflightDocx(xml(10), { xmlDepth: 9 })).rejects.toMatchObject(tooLarge)
    })
    it('ignores markup-like text inside comments and CDATA', async () => {
      const xml = '<?xml version="1.0"?><!-- <!DOCTYPE x> <a> --><a><![CDATA[<b><c><!DOCTYPE y>]]><!-- <d> --></a>'
      await expect(preflightDocx(docx({ 'word/styles.xml': xml, 'word/document.xml': '<a/>', '_rels/.rels': '<a/>', '[Content_Types].xml': '<a/>' }), { xmlElements: 1, xmlDepth: 1 })).resolves.toBeTruthy()
    })
  })
})
