/**
 * Durable, restart-verifiable publication receipts for OOXML package saves.
 *
 * A receipt binds one publication event to three independent hashes:
 * the canonical model, the published package bytes and the captured source
 * package. Receipts never carry user content, file paths chosen by the
 * renderer or HTML projections; they are safe to log and to compare after a
 * restart without trusting in-memory state.
 */
import { createHash } from 'crypto'
import { safeIdentifier } from '../safe-path'

export const RECEIPT_FORMAT = 'lexicon-publication-receipt'
export const RECEIPT_VERSION = 1
const HASH = /^[a-f0-9]{64}$/
const MAX_RECEIPT_BYTES = 16 * 1024

export const hashBytes = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
export const hashJson = (value: unknown): string => hashBytes(JSON.stringify(value))

export interface PublicationReceipt {
  format: typeof RECEIPT_FORMAT
  version: typeof RECEIPT_VERSION
  documentId: string
  /** sha256 of the exact package bytes published to the destination. */
  packageHash: string
  /** sha256 of the canonical model JSON that produced the package. */
  modelHash: string
  /** sha256 of the captured original source package the model was bound to. */
  sourcePackageHash: string
  /** Monotonic journal sequence this receipt was committed under. */
  journalSequence: number
  publishedAt: string
  /** sha256 over the receipt without this field; guards torn/corrupt records. */
  checksum: string
}

type ReceiptCore = Omit<PublicationReceipt, 'checksum'>

function validateCore(value: unknown): ReceiptCore {
  const receipt = value as Partial<PublicationReceipt> | undefined
  if (!receipt || typeof receipt !== 'object') throw new Error('Invalid publication receipt')
  if (receipt.format !== RECEIPT_FORMAT || receipt.version !== RECEIPT_VERSION) {
    throw new Error('Unrecognized or unsupported publication receipt')
  }
  safeIdentifier(receipt.documentId as string)
  for (const field of ['packageHash', 'modelHash', 'sourcePackageHash'] as const) {
    if (typeof receipt[field] !== 'string' || !HASH.test(receipt[field] as string)) {
      throw new Error(`Publication receipt has an invalid ${field}`)
    }
  }
  if (!Number.isSafeInteger(receipt.journalSequence) || (receipt.journalSequence as number) < 1) {
    throw new Error('Publication receipt has an invalid journal sequence')
  }
  if (typeof receipt.publishedAt !== 'string' || receipt.publishedAt.length > 64 ||
      Number.isNaN(Date.parse(receipt.publishedAt))) {
    throw new Error('Publication receipt has an invalid timestamp')
  }
  return {
    format: RECEIPT_FORMAT, version: RECEIPT_VERSION,
    documentId: receipt.documentId as string,
    packageHash: receipt.packageHash as string,
    modelHash: receipt.modelHash as string,
    sourcePackageHash: receipt.sourcePackageHash as string,
    journalSequence: receipt.journalSequence as number,
    publishedAt: receipt.publishedAt as string
  }
}

export function createReceipt(input: {
  documentId: string
  packageHash: string
  modelHash: string
  sourcePackageHash: string
  journalSequence: number
  publishedAt?: string
}): PublicationReceipt {
  const core = validateCore({ ...input, format: RECEIPT_FORMAT, version: RECEIPT_VERSION,
    publishedAt: input.publishedAt || new Date().toISOString() })
  return { ...core, checksum: hashJson(core) }
}

export function parseReceipt(raw: string | Buffer): PublicationReceipt {
  if (Buffer.byteLength(raw) > MAX_RECEIPT_BYTES) throw new Error('Publication receipt exceeds its size limit')
  let value: unknown
  try { value = JSON.parse(raw.toString()) } catch { throw new Error('Publication receipt is not valid JSON') }
  const core = validateCore(value)
  const checksum = (value as PublicationReceipt).checksum
  if (typeof checksum !== 'string' || !HASH.test(checksum) || checksum !== hashJson(core)) {
    throw new Error('Publication receipt checksum mismatch')
  }
  return { ...core, checksum }
}

export function serializeReceipt(receipt: PublicationReceipt): string {
  return JSON.stringify(parseReceipt(JSON.stringify(receipt)))
}
