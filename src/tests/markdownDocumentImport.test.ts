// @vitest-environment node
import fs from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { collectMarkdownResources, inspectMarkdownSource } from '../../electron/markdownDocument'
import { createMarkdownParser } from '../utils/markdownParser'
import { markdownImageDestination, rewriteDocumentImageTokens } from '../utils/markdownDocumentResources'

let dir: string
let root: string
const png = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')
const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
const webp = Buffer.from('524946461000000057454250565038200400000000000000', 'hex')
const gif = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex')
function file(name: string, data: string | Uint8Array) {
  const path = join(root, name)
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.writeFileSync(path, data)
  return path
}
function source(content: string) { return file('readme.md', content) }
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'markdown-import-'))
  root = join(dir, 'selected')
  fs.mkdirSync(root)
})
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }) })

it.each([
  '../outside.png', '%2e%2e/outside.png', '%252e%252e%252foutside.png', '..%5coutside.png',
  'images/../outside.png', 'images%2f..%5coutside.png', '/private/outside.png', '%2fprivate/outside.png',
  'C:/outside.png', 'C:%5coutside.png', '//host/share.png', '%5c%5chost%5cshare.png',
])('refuses traversal and absolute destinations: %s', reference => {
  fs.writeFileSync(join(dir, 'outside.png'), png)
  const result = inspectMarkdownSource(source(`![x](<${reference}>)`))
  expect(result.resources).toHaveLength(0)
  expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'RESOURCE_OUTSIDE_ROOT' }))
  expect(JSON.stringify(result.warnings)).not.toContain(reference)
})

it('imports nested allowlisted images with deterministic normalized references', () => {
  for (const [name, bytes] of [['a.png', png], ['b.jpeg', jpeg], ['c.webp', webp], ['d.gif', gif]] as const) file(`images/${name}`, bytes)
  const path = source('![p](images/a.png) ![p](./images/a.png) ![p](images/%61.png)\n![j](images/b.jpeg) ![w](images/c.webp) ![g](images/d.gif)')
  const result = inspectMarkdownSource(path)
  expect(result.resources.map(value => [value.logicalPath, value.mime])).toEqual([
    ['images/a.png', 'image/png'], ['images/b.jpeg', 'image/jpeg'], ['images/c.webp', 'image/webp'], ['images/d.gif', 'image/gif'],
  ])
  expect(result.resources[0].data).toEqual(png)
  expect(result.warnings).toEqual([])
  expect(collectMarkdownResources(path)).toEqual({ resources: result.resources, warnings: [] })
  expect(inspectMarkdownSource(path).resources).toEqual(result.resources)
})

it('collects actual image tokens across references and containers, leaving code, HTML and nested alt images alone', () => {
  file('image.png', png)
  const path = source('![inline](image.png)\n\n![reference][photo]\n\n[photo]: image.png "title"\n\n> - ![list](image.png)\n\n| col |\n| --- |\n| ![table](image.png) |\n\n`![code](missing.png)`\n\n```md\n![fence](missing.png)\n```\n\n<img src="missing.png">\n\n![outer ![alt](missing.png)](image.png)')
  const result = inspectMarkdownSource(path)
  expect(result.resources).toHaveLength(1)
  expect(result.warnings).toEqual([])
})

it.each(['file:///secret.png', 'javascript:alert(1)', 'data:image/png;base64,aGVsbG8=', 'http://example.com/x.png', 'ftp://example.com/x.png', 'https://user:secret@example.com/x.png', 'asset:secret'])('rejects unsupported schemes without leaking their contents: %s', reference => {
  const result = inspectMarkdownSource(source(`Text\n![secret](<${reference}>)`))
  expect(result.resources).toHaveLength(0)
  expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'RESOURCE_UNSUPPORTED' }))
  expect(JSON.stringify(result.warnings)).not.toMatch(/secret|example|base64|alert/)
})

it('leaves HTTPS images remote, without copying or attempting network access', () => {
  const result = inspectMarkdownSource(source('![remote](https://EXAMPLE.com/a.png?token=remote#part)'))
  expect(result.resources).toEqual([])
  expect(result.warnings).toEqual([])
})

it.each(['image.svg', 'image.html', 'image.bmp', 'image.png'])('rejects active or disguised images: %s', name => {
  file(name, '<svg onload="secret()"></svg>')
  const result = inspectMarkdownSource(source(`Readable\n![x](${name})`))
  expect(result.resources).toHaveLength(0)
  expect(result.warnings[0]?.code).toBe('RESOURCE_UNSUPPORTED')
})

it('checks exact binary signatures instead of ASCII high-bit aliases or extensions alone', () => {
  file('fake.gif', Buffer.from([...Buffer.from('GIF89a')].map(byte => byte | 128)))
  file('mismatch.jpg', png)
  file('fake.webp', Buffer.from('RIFF0000WEBX'))
  expect(inspectMarkdownSource(source('![a](fake.gif) ![b](mismatch.jpg) ![c](fake.webp)')).resources).toEqual([])
})

it('refuses symlinks at leaf and directory components, and non-regular images', () => {
  file('images/valid.png', png)
  fs.symlinkSync(join(root, 'images/valid.png'), join(root, 'linked.png'))
  fs.symlinkSync(join(root, 'images'), join(root, 'alias'))
  fs.mkdirSync(join(root, 'directory.png'))
  const result = inspectMarkdownSource(source('![a](linked.png) ![b](alias/valid.png) ![c](directory.png)'))
  expect(result.resources).toEqual([])
  expect(result.warnings.map(value => value.code)).toEqual(['RESOURCE_OUTSIDE_ROOT', 'RESOURCE_OUTSIDE_ROOT', 'RESOURCE_UNSUPPORTED'])
})

it('rejects a symlink substituted at open time and keeps warnings path-free', () => {
  const imagePath = fs.realpathSync(file('images/image.png', png))
  const outside = join(dir, 'secret.png')
  fs.writeFileSync(outside, png)
  const path = source('![x](images/image.png)')
  const open = fs.openSync
  vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (String(name) === imagePath) { fs.unlinkSync(imagePath); fs.symlinkSync(outside, imagePath) }
    return open(name, flags, mode)
  })
  const result = inspectMarkdownSource(path)
  expect(result.resources).toEqual([])
  expect(result.warnings).toHaveLength(1)
  expect(JSON.stringify(result.warnings)).not.toMatch(/secret|ENOENT|ELOOP|selected/)
})

it('rejects a parent replaced while opening the file even when the leaf inode is reused', () => {
  const imagePath = fs.realpathSync(file('images/image.png', png))
  const path = source('![x](images/image.png)')
  const open = fs.openSync
  vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (String(name) === imagePath) {
      fs.renameSync(join(root, 'images'), join(dir, 'moved'))
      fs.symlinkSync(join(dir, 'moved'), join(root, 'images'))
    }
    return open(name, flags, mode)
  })
  expect(inspectMarkdownSource(path).resources).toEqual([])
})

it('bounds each image at 12 MiB and keeps the source readable', () => {
  const bytes = Buffer.alloc(12 * 1024 * 1024 + 1)
  png.copy(bytes)
  file('large.png', bytes)
  file('exact.png', bytes.subarray(0, -1))
  const result = inspectMarkdownSource(source('![large](large.png) ![exact](exact.png)'))
  expect(result.resources.map(value => value.logicalPath)).toEqual(['exact.png'])
  expect(result.warnings.map(value => value.code)).toEqual(['RESOURCE_SIZE_LIMIT'])
})

it('enforces 128 MiB aggregate accepted resource bytes without charging duplicate references', () => {
  const bytes = Buffer.alloc(12 * 1024 * 1024)
  png.copy(bytes)
  const refs: string[] = []
  for (let index = 0; index < 11; index++) {
    file(`${index}.png`, bytes)
    refs.push(`![a](${index}.png) ![duplicate](${index}.png)`)
  }
  const result = inspectMarkdownSource(source(refs.join('\n')))
  expect(result.resources).toHaveLength(10)
  expect(result.warnings.map(value => value.code)).toEqual(['RESOURCE_TOTAL_LIMIT'])
})

it.each([Buffer.from([0xc3, 0x28]), Buffer.from('before\0after'), Buffer.alloc(16 * 1024 * 1024 + 1, 65)])('rejects invalid UTF-8, NUL and oversized required source bytes', bytes => {
  const path = file('readme.md', bytes)
  expect(() => inspectMarkdownSource(path)).toThrow()
})

it('accepts valid UTF-8 and the exact 16 MiB source boundary', () => {
  expect(inspectMarkdownSource(source('# 中文')).bytes.toString()).toBe('# 中文')
  expect(inspectMarkdownSource(file('readme.md', Buffer.alloc(16 * 1024 * 1024, 65))).bytes.length).toBe(16 * 1024 * 1024)
})

it('rejects malformed percent encoding, encoded controls and reserved logical filename delimiters', () => {
  const result = inspectMarkdownSource(source('![a](bad%zz.png) ![b](bad%00.png) ![c](bad%2525.png) ![d](bad%3f.png)'))
  expect(result.resources).toEqual([])
  expect(result.warnings).toHaveLength(4)
})

it('rejects deeply encoded traversal instead of accepting a final decoded parent segment', () => {
  let reference = '%2e%2e%2foutside.png'
  for (let index = 0; index < 7; index++) reference = reference.replace(/%/g, '%25')
  expect(markdownImageDestination(reference)).toEqual({ kind: 'invalid', code: 'RESOURCE_OUTSIDE_ROOT' })
  expect(inspectMarkdownSource(source(`![x](${reference})`)).resources).toEqual([])
  expect(inspectMarkdownSource(source(`![x](${reference})`)).warnings[0]?.code).toBe('RESOURCE_OUTSIDE_ROOT')
})

it('rejects all case-ambiguous references so a portable backup cannot silently select a different image', () => {
  file('Image.png', png)
  const result = inspectMarkdownSource(source('![first](Image.png) ![alias](image.png) ![again](Image.png)'))
  expect(result.resources).toEqual([])
  expect(result.warnings.map(value => value.code)).toEqual(['RESOURCE_AMBIGUOUS'])
})

it('normalizes Unicode logical paths and percent-encoded spaces for portable metadata', () => {
  file('图 片.png', png)
  const result = inspectMarkdownSource(source('![a](<图 片.png>) ![b](%E5%9B%BE%20%E7%89%87.png)'))
  expect(result.resources.map(value => value.logicalPath)).toEqual(['图 片.png'])
  expect(result.warnings).toEqual([])
})

it('rejects Unicode normalization aliases together rather than silently substituting a filesystem name', () => {
  file('café.png', png)
  const result = inspectMarkdownSource(source('![first](café.png) ![alias](cafe\u0301.png)'))
  expect(result.resources).toEqual([])
  expect(result.warnings.map(value => value.code)).toEqual(['RESOURCE_AMBIGUOUS'])
})

it('uses the same decoded destination for collection and token rewriting', () => {
  file('a.png', png)
  const result = inspectMarkdownSource(source('![a](%2561.png)'))
  expect(result.resources.map(value => value.logicalPath)).toEqual(['a.png'])
  const parser = createMarkdownParser()
  const tokens = parser.parse('![a](%2561.png)', {})
  rewriteDocumentImageTokens(tokens, [{ logicalPath: 'a.png', id: 'image', mime: 'image/png', byteLength: png.length,
    contentHash: 'a'.repeat(64), url: 'papermind-document://doc-a/resources/image' }])
  expect(parser.renderer.render(tokens, parser.options, {})).toContain('src="papermind-document://doc-a/resources/image"')
})

it('rejects file growth during a bounded read and never registers its changing bytes', () => {
  const path = source('![a](image.png)')
  const imagePath = file('image.png', png)
  const read = fs.readSync
  vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    const result = read(...args)
    if (args[1] instanceof Uint8Array && args[1].byteLength === png.length) fs.appendFileSync(imagePath, 'extra')
    return result
  })
  expect(inspectMarkdownSource(path).resources).toEqual([])
})

it('rewrites only parsed image tokens using registered descriptors and preserves literal source/code/link destinations', () => {
  const markdown = createMarkdownParser()
  const content = '![image](./images/%61.png)\r\n[link](images/a.png) `![literal](images/a.png)`\n\n![ref][p]\n\n[p]: images/a.png\n\n![missing](missing.png) ![remote](https://example.com/a.png)'
  const tokens = markdown.parse(content, {})
  rewriteDocumentImageTokens(tokens, [{ id: 'image', logicalPath: 'images/a.png', mime: 'image/png', byteLength: 1,
    contentHash: 'a'.repeat(64), url: 'papermind-document://doc-a/resources/image' }])
  const html = markdown.renderer.render(tokens, markdown.options, {})
  expect(html.match(/src="papermind-document:\/\/doc-a\/resources\/image"/g)).toHaveLength(2)
  expect(html).toContain('href="images/a.png"')
  expect(html).toContain('<code>![literal](images/a.png)</code>')
  expect(html).not.toContain('src="missing.png"')
  expect(html).toContain('src="https://example.com/a.png"')
  expect(content).toContain('![image](./images/%61.png)')
})
