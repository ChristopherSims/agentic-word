import { createHash } from 'crypto'
import { dirname, resolve } from 'path'
import { open } from 'fs/promises'
import { canonicalModelHTML } from './canonical-model'

type Node = { type: string; attrs?: Record<string, unknown>; content?: Node[] }
export interface VerifiedAsset {
  assetId: string; mediaType: string; byteSize: number; checksum: string
}
export interface AssetReadOptions {
  basePath?: string
  /** Must enforce an exact-file read grant, not implicit directory authority. */
  readSelectedFile?: (absolutePath: string, limit: number) => Promise<Buffer>
}
const MAX_BYTES = 8 * 1024 * 1024
const MAX_TOTAL = 16 * 1024 * 1024
const dimensions = (width: number, height: number): void => {
  if (!width || !height || width > 10000 || height > 10000 || width * height > 25000000) throw new Error('Asset pixel limit exceeded')
}
const crc32 = (data: Buffer): number => {
  let crc = 0xffffffff
  for (let index = 0; index < data.length; index++) {
    crc ^= data[index]
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}
export async function readBoundedAssetFile(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, 'r')
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size > limit || before.size <= 0) throw new Error('Asset must be a bounded regular file')
    const bytes = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, Math.min(65536, bytes.length - offset), offset)
      if (!read.bytesRead) break
      offset += read.bytesRead
    }
    const after = await file.stat()
    if (offset > limit || offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs) throw new Error('Asset changed during verification or exceeded its byte limit')
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}
export function assetMediaType(bytes: Buffer): string {
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('Asset byte limit exceeded')
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    let offset = 8
    let data = false
    let header = false
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset)
      if (length > bytes.length - offset - 12) throw new Error('Truncated PNG asset')
      const type = bytes.toString('ascii', offset + 4, offset + 8)
      if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) throw new Error('PNG asset CRC mismatch')
      if (!header) {
        if (type !== 'IHDR' || length !== 13) throw new Error('Invalid PNG header')
        const width = bytes.readUInt32BE(offset + 8), height = bytes.readUInt32BE(offset + 12)
        dimensions(width, height)
        header = true
      } else if (type === 'IHDR') throw new Error('Duplicate PNG header')
      if (type === 'IDAT' && length) data = true
      offset += length + 12
      if (type === 'IEND') {
        if (length || !data || offset !== bytes.length) throw new Error('Invalid PNG termination')
        return 'image/png'
      }
    }
    throw new Error('Incomplete PNG asset')
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) {
    let offset = 2, found = false
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 0xff) throw new Error('Invalid JPEG marker')
      while (bytes[offset] === 0xff) offset++
      const marker = bytes[offset++]
      if (marker === 0xda) { if (!found) break; return 'image/jpeg' }
      const size = bytes.readUInt16BE(offset)
      if (size < 2 || offset + size > bytes.length) throw new Error('Truncated JPEG segment')
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (size < 8) throw new Error('Invalid JPEG frame')
        dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))
        found = true
      }
      offset += size
    }
    throw new Error('JPEG frame dimensions unavailable')
  }
  if (bytes.length >= 14 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) && bytes[bytes.length - 1] === 0x3b) {
    dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
    return 'image/gif'
  }
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) === bytes.length - 8) {
    const kind = bytes.toString('ascii', 12, 16)
    if (kind === 'VP8X' && bytes.length >= 30) dimensions(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1)
    else if (kind === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const packed = bytes.readUInt32LE(21)
      dimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1)
    } else if (kind === 'VP8 ' && bytes.length >= 30 && bytes.subarray(23, 26).equals(Buffer.from([157, 1, 42]))) {
      dimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
    } else throw new Error('Unsupported WebP frame')
    return 'image/webp'
  }
  throw new Error('Asset bytes are not a supported image container')
}
function embedded(location: string): Buffer | undefined {
  if (!location.startsWith('data:')) return undefined
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(location)
  if (!match || match[2].length > Math.ceil(MAX_BYTES / 3) * 4 || match[2].length % 4) throw new Error('Malformed or oversized embedded asset')
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.toString('base64') !== match[2] || assetMediaType(bytes) !== match[1]) throw new Error('Embedded asset media type or encoding mismatch')
  return bytes
}
/** Hash actual bytes. Never fetch HTTPS or read sibling files without a grant. */
export async function verifyCanonicalAssets(model: Record<string, unknown>, options: AssetReadOptions = {}): Promise<VerifiedAsset[]> {
  canonicalModelHTML(model)
  const entries: Node[] = [], images: Node[] = []
  const walk = (node: Node) => {
    if (node.type === 'assetEntry') entries.push(node)
    if (node.type === 'image') images.push(node)
    node.content?.forEach(walk)
  }
  walk(model as unknown as Node)
  if (entries.length + images.length > 256) throw new Error('Asset count limit exceeded')
  const results: VerifiedAsset[] = []
  let total = 0
  const bytesFor = async (location: string): Promise<Buffer> => {
    const data = embedded(location)
    if (data) return data
    if (/^https?:/i.test(location)) throw new Error('Remote assets must be explicitly downloaded and embedded before saving')
    if (!options.basePath || !options.readSelectedFile || !/^[a-z0-9_\-./]+$/i.test(location) ||
      location.startsWith('.') || location.startsWith('/') || location.includes('..')) throw new Error('Asset has no selected-file read authority')
    return options.readSelectedFile(resolve(dirname(options.basePath), location), MAX_BYTES)
  }
  const checkedImages = new Set<Node>()
  for (const entry of entries) {
    const attrs = entry.attrs!
    const bytes = await bytesFor(String(attrs.location))
    total += bytes.length
    if (total > MAX_TOTAL) throw new Error('Aggregate asset byte limit exceeded')
    const mediaType = assetMediaType(bytes)
    if (attrs.mediaType != null && attrs.mediaType !== mediaType) throw new Error('Asset media type claim mismatch')
    if (attrs.byteSize != null && attrs.byteSize !== bytes.length) throw new Error('Asset byte size claim mismatch')
    if (attrs.checksum != null) {
      const claim = /^(sha256|sha384|sha512):([a-f0-9]+)$/.exec(String(attrs.checksum))
      if (!claim || claim[2] !== createHash(claim[1]).update(bytes).digest('hex')) throw new Error('Asset checksum claim mismatch')
    }
    const checksum = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    for (const image of images.filter(node => node.attrs?.assetId === attrs.assetId)) {
      const rendered = embedded(String(image.attrs?.src))
      if (!rendered || !rendered.equals(bytes)) throw new Error('Image bytes do not match the referenced asset')
      checkedImages.add(image)
    }
    results.push({ assetId: String(attrs.assetId), byteSize: bytes.length, mediaType, checksum })
  }
  for (const image of images.filter(node => !checkedImages.has(node))) {
    const bytes = embedded(String(image.attrs?.src))
    if (!bytes) throw new Error('Unverified image must be embedded before saving')
    total += bytes.length
    if (total > MAX_TOTAL) throw new Error('Aggregate asset byte limit exceeded')
    results.push({ assetId: String(image.attrs?.blockId || `image-${results.length}`), byteSize: bytes.length,
      mediaType: assetMediaType(bytes), checksum: `sha256:${createHash('sha256').update(bytes).digest('hex')}` })
  }
  return results
}
