import { WEB_SUMMARY_ASSET_LIMIT, WEB_SUMMARY_PIXEL_LIMIT, WEB_SUMMARY_TOTAL_ASSET_LIMIT } from '../../src/utils/webSummaryAssets'

function imageDimensions(mime: string, data: Buffer): { width: number; height: number } {
  if (mime === 'image/png') {
    if (data.length < 24 || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('网页摘要素材签名无效')
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }
  if (mime === 'image/jpeg') {
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw new Error('网页摘要素材签名无效')
    let offset = 2
    while (offset + 9 < data.length) {
      if (data[offset++] !== 0xff) continue
      const marker = data[offset++]
      if (marker === 0xd8 || marker === 0xd9) continue
      const length = data.readUInt16BE(offset)
      if (length < 2 || offset + length > data.length) throw new Error('网页摘要素材签名无效')
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { height: data.readUInt16BE(offset + 3), width: data.readUInt16BE(offset + 5) }
      }
      offset += length
    }
    throw new Error('网页摘要素材签名无效')
  }
  if (mime !== 'image/webp' || data.length < 30 || data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WEBP') throw new Error('网页摘要素材签名无效')
  const kind = data.toString('ascii', 12, 16)
  if (kind === 'VP8X') {
    return {
      width: 1 + data.readUIntLE(24, 3),
      height: 1 + data.readUIntLE(27, 3),
    }
  }
  if (kind === 'VP8 ' && data.length >= 30) {
    return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
  }
  if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
    const bits = data.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  throw new Error('网页摘要素材签名无效')
}

export function validateWebSummaryImage(mime: string, bytes: Buffer, previousBytes: number): number {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > WEB_SUMMARY_ASSET_LIMIT) throw new Error('网页摘要素材大小无效')
  const { width, height } = imageDimensions(mime, bytes)
  if (!width || !height || width * height > WEB_SUMMARY_PIXEL_LIMIT) throw new Error('网页摘要素材 pixels 超出限制')
  const total = previousBytes + bytes.length
  if (total > WEB_SUMMARY_TOTAL_ASSET_LIMIT) throw new Error('网页摘要素材总大小超出限制')
  return total
}
