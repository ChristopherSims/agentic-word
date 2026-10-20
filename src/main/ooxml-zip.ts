/**
 * Defensive ZIP container access for OOXML (`.docx`) packages.
 *
 * This module only ever reads packages supplied by the local user and writes
 * brand-new archives assembled in memory. Every entry name is validated so a
 * hostile or corrupt package cannot influence filesystem paths (the parts are
 * never extracted to disk here, but downstream consumers may persist them).
 */
import AdmZip from 'adm-zip'

export interface OoxmlZipPart {
  /** Package-relative part name using forward slashes, e.g. `word/document.xml`. */
  name: string
  /** Uncompressed part bytes. */
  data: Buffer
}

export class OoxmlZipError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OoxmlZipError'
  }
}

/** Compressed package size ceiling. Real Word documents are far smaller. */
export const MAX_PACKAGE_BYTES = 256 * 1024 * 1024
/** Single part ceiling after decompression (zip-bomb guard). */
export const MAX_PART_BYTES = 128 * 1024 * 1024
/** Total decompressed size ceiling across all parts (zip-bomb guard). */
export const MAX_TOTAL_PART_BYTES = 768 * 1024 * 1024
/** Part count ceiling. */
export const MAX_PART_COUNT = 10_000

const isSafePartName = (name: string): boolean => {
  if (!name || name.length > 512) return false
  if (name.startsWith('/') || name.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(name)) return false
  if (name.includes('\\')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F]/.test(name)) return false
  return !name.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')
}

/**
 * Read every part of a ZIP package into memory, in archive order.
 * Throws `OoxmlZipError` for anything that is not a well-formed, safe archive.
 */
export function readZipParts(bytes: Buffer): OoxmlZipPart[] {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new OoxmlZipError('Not a ZIP package: empty input')
  if (bytes.length > MAX_PACKAGE_BYTES) throw new OoxmlZipError('Package exceeds the 256 MB size limit')
  let zip: AdmZip
  try {
    zip = new AdmZip(bytes)
  } catch (error) {
    throw new OoxmlZipError(`Not a readable ZIP package: ${(error as Error).message}`)
  }
  let entries: AdmZip.IZipEntry[]
  try {
    entries = zip.getEntries()
  } catch (error) {
    throw new OoxmlZipError(`Not a readable ZIP package: ${(error as Error).message}`)
  }
  if (entries.length > MAX_PART_COUNT) throw new OoxmlZipError('Package has too many parts')
  const parts: OoxmlZipPart[] = []
  const seen = new Set<string>()
  let total = 0
  for (const entry of entries) {
    const name = entry.entryName
    if (entry.isDirectory || name.endsWith('/')) continue
    if (!isSafePartName(name)) throw new OoxmlZipError(`Unsafe part name in package: ${JSON.stringify(name)}`)
    if (seen.has(name)) throw new OoxmlZipError(`Duplicate part in package: ${name}`)
    seen.add(name)
    let data: Buffer
    try {
      data = entry.getData()
    } catch (error) {
      throw new OoxmlZipError(`Cannot decompress part ${name}: ${(error as Error).message}`)
    }
    if (data.length > MAX_PART_BYTES) throw new OoxmlZipError(`Part ${name} exceeds the size limit`)
    total += data.length
    if (total > MAX_TOTAL_PART_BYTES) throw new OoxmlZipError('Package exceeds the decompressed size limit')
    parts.push({ name, data })
  }
  return parts
}

/** Serialize parts into a new deflated ZIP package. */
export function writeZipParts(parts: readonly OoxmlZipPart[]): Buffer {
  if (parts.length > MAX_PART_COUNT) throw new OoxmlZipError('Too many parts to write')
  const zip = new AdmZip(undefined, { noSort: true })
  const seen = new Set<string>()
  let total = 0
  for (const part of parts) {
    if (!isSafePartName(part.name)) throw new OoxmlZipError(`Refusing to write unsafe part name: ${JSON.stringify(part.name)}`)
    if (seen.has(part.name)) throw new OoxmlZipError(`Duplicate part: ${part.name}`)
    seen.add(part.name)
    total += part.data.length
    if (total > MAX_TOTAL_PART_BYTES) throw new OoxmlZipError('Package exceeds the decompressed size limit')
    zip.addFile(part.name, part.data)
    // Prepared targets and logical-source hashes must not depend on wall time.
    zip.getEntry(part.name)!.header.time = new Date(2000, 0, 1, 0, 0, 0)
  }
  return zip.toBuffer()
}

/** Case-sensitive lookup; OOXML part names are case-sensitive by spec. */
export function findPart(parts: readonly OoxmlZipPart[], name: string): OoxmlZipPart | undefined {
  return parts.find((part) => part.name === name)
}
