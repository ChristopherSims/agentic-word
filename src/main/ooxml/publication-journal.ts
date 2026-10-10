/**
 * Recoverable package + sidecar publication journal.
 *
 * Publishing a DOCX destination requires two independent filesystem writes
 * (the package and its structured sidecar). Those writes are NOT atomic, so
 * every stage is journaled with fsynced, checksum-guarded records in a scoped
 * sibling directory (`<destination>.publish/`). After an interruption or a
 * restart, `recover()` re-verifies actual on-disk hashes — never claimed ones
 * — and either completes the pending stages, confirms an already-committed
 * publication, or quarantines foreign, stale or corrupt state for diagnosis.
 * Sidecars are fully re-validated (bounded JSON, exact v2 model/html hashes
 * and the canonical model→HTML projection) before a receipt is trusted or a
 * staged `.pending` record is promoted; unrecognized or foreign sidecar bytes
 * are preserved and refused, never overwritten. Journal records carry hashes
 * and stage names only — never document content, HTML or renderer data.
 */
import { readFile, rename, lstat } from 'fs/promises'
import { join, resolve } from 'path'
import { randomUUID } from 'crypto'
import { atomicWriteFile } from '../atomic-file'
import { safeIdentifier } from '../safe-path'
import { sidecarPath } from '../document-sidecar'
import { canonicalModelHTML } from '../canonical-model'
import { OoxmlPackage } from './package-store'
import { createReceipt, hashBytes, hashJson, parseReceipt, serializeReceipt, type PublicationReceipt } from './publication-receipt'

const JOURNAL_FORMAT = 'lexicon-publication-journal'
const JOURNAL_VERSION = 1
const HASH = /^[a-f0-9]{64}$/
const MAX_JOURNAL_BYTES = 16 * 1024
const MAX_RECEIPT_BYTES = 16 * 1024
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
const MAX_SIDECAR_BYTES = 64 * 1024 * 1024

export type PublicationStage = 'package-staged' | 'package-published' | 'sidecar-published' | 'committed'
const STAGE_ORDER: PublicationStage[] = ['package-staged', 'package-published', 'sidecar-published', 'committed']

export interface JournalRecord {
  format: typeof JOURNAL_FORMAT
  version: typeof JOURNAL_VERSION
  sequence: number
  documentId: string
  /** sha256 of the resolved destination path; binds the journal to one file. */
  destinationHash: string
  packageHash: string
  modelHash: string
  sourcePackageHash: string
  /** Verified previous destination, present only for same-document replacement. */
  expectedDestinationHash?: string
  stage: PublicationStage
  startedAt: string
  updatedAt: string
  checksum: string
}

type JournalCore = Omit<JournalRecord, 'checksum'>

export class ForeignPublicationError extends Error {
  constructor(message: string) { super(message); this.name = 'ForeignPublicationError' }
}
export class CorruptPublicationError extends Error {
  constructor(message: string) { super(message); this.name = 'CorruptPublicationError' }
}

export function journalDirectoryFor(destination: string): string {
  if (typeof destination !== 'string' || !destination || destination.includes('\0')) {
    throw new Error('Publication journal requires a destination path')
  }
  return `${destination}.publish`
}

function destinationKey(destination: string): string {
  const resolved = resolve(destination)
  return hashBytes(process.platform === 'win32' ? resolved.toLowerCase() : resolved)
}

function validateCore(value: unknown): JournalCore {
  const record = value as Partial<JournalRecord> | undefined
  if (!record || typeof record !== 'object') throw new CorruptPublicationError('Invalid publication journal record')
  if (record.format !== JOURNAL_FORMAT || record.version !== JOURNAL_VERSION) {
    throw new CorruptPublicationError('Unrecognized or unsupported publication journal')
  }
  try { safeIdentifier(record.documentId as string) } catch {
    throw new CorruptPublicationError('Publication journal has an invalid document identity')
  }
  for (const field of ['destinationHash', 'packageHash', 'modelHash', 'sourcePackageHash'] as const) {
    if (typeof record[field] !== 'string' || !HASH.test(record[field] as string)) {
      throw new CorruptPublicationError(`Publication journal has an invalid ${field}`)
    }
  }
  if (record.expectedDestinationHash !== undefined &&
      (typeof record.expectedDestinationHash !== 'string' || !HASH.test(record.expectedDestinationHash))) {
    throw new CorruptPublicationError('Publication journal has an invalid expected destination hash')
  }
  if (!Number.isSafeInteger(record.sequence) || (record.sequence as number) < 1) {
    throw new CorruptPublicationError('Publication journal has an invalid sequence')
  }
  if (!STAGE_ORDER.includes(record.stage as PublicationStage)) {
    throw new CorruptPublicationError('Publication journal has an unknown stage')
  }
  for (const field of ['startedAt', 'updatedAt'] as const) {
    if (typeof record[field] !== 'string' || Number.isNaN(Date.parse(record[field] as string))) {
      throw new CorruptPublicationError('Publication journal has an invalid timestamp')
    }
  }
  return {
    format: JOURNAL_FORMAT, version: JOURNAL_VERSION,
    sequence: record.sequence as number,
    documentId: record.documentId as string,
    destinationHash: record.destinationHash as string,
    packageHash: record.packageHash as string,
    modelHash: record.modelHash as string,
    sourcePackageHash: record.sourcePackageHash as string,
    ...(record.expectedDestinationHash !== undefined ? { expectedDestinationHash: record.expectedDestinationHash } : {}),
    stage: record.stage as PublicationStage,
    startedAt: record.startedAt as string,
    updatedAt: record.updatedAt as string
  }
}

export function parseJournalRecord(raw: string | Buffer): JournalRecord {
  if (Buffer.byteLength(raw) > MAX_JOURNAL_BYTES) throw new CorruptPublicationError('Publication journal exceeds its size limit')
  let value: unknown
  try { value = JSON.parse(raw.toString()) } catch { throw new CorruptPublicationError('Publication journal is not valid JSON') }
  const core = validateCore(value)
  const checksum = (value as JournalRecord).checksum
  if (typeof checksum !== 'string' || !HASH.test(checksum) || checksum !== hashJson(core)) {
    throw new CorruptPublicationError('Publication journal checksum mismatch')
  }
  return { ...core, checksum }
}

export interface PublishInput {
  documentId: string
  /** Captured, relationship-validated package authority for the destination. */
  pkg: OoxmlPackage
  /** sha256 of the canonical model JSON compiled into `pkg`. */
  modelHash: string
  /** sha256 of the captured original source package. */
  sourcePackageHash: string
  /**
   * Main-process sidecar publication (pending + final). Called exactly once
   * per attempt between the `package-published` and `sidecar-published`
   * stages; its own staged `.pending` file keeps a re-run crash recoverable.
   */
  publishSidecar: () => Promise<void>
  /** Refuse to replace an existing destination (Word preservation default: true). */
  exclusiveDestination?: boolean
  expectedDestinationHash?: string
  /** Test/diagnostics hook invoked after each stage is durably recorded. */
  onStage?: (stage: PublicationStage, record: JournalRecord) => void | Promise<void>
}

export type RecoveryResult =
  | { status: 'none' }
  | { status: 'committed'; receipt: PublicationReceipt; replayed: boolean }
  | { status: 'needs-sidecar'; record: JournalRecord }
  | { status: 'quarantined'; reason: string; quarantinePath: string }

/** Bounded structured-value validation mirroring the sidecar safety rules. */
function validateStructuredValue(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  if (++budget.nodes > 500000 || depth > 64) throw new Error('Structured sidecar value is too complex')
  if (value === null || ['string', 'boolean'].includes(typeof value)) return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) { for (const entry of value) validateStructuredValue(entry, depth + 1, budget); return }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe structured sidecar key')
      validateStructuredValue(entry, depth + 1, budget)
    }
    return
  }
  throw new Error('Invalid structured sidecar value')
}

interface ValidatedSidecar {
  version: 1 | 2
  documentId: string
  fileHash: string
  modelHash?: string
}

/**
 * Fully validate sidecar bytes against actual hashes: bounded size, bounded
 * JSON structure, exact htmlHash over the real HTML and, for v2, exact
 * modelHash over the real model JSON plus the canonical model→HTML
 * projection. Claimed hashes are never trusted without recomputation.
 */
function validateSidecar(raw: string): ValidatedSidecar {
  if (Buffer.byteLength(raw) > MAX_SIDECAR_BYTES) throw new CorruptPublicationError('Sidecar exceeds its size limit')
  let value: Record<string, unknown>
  try { value = JSON.parse(raw) } catch { throw new CorruptPublicationError('Sidecar is not valid JSON') }
  try { validateStructuredValue(value) } catch (error) {
    throw new CorruptPublicationError(`Sidecar failed structural validation: ${(error as Error).message}`)
  }
  if (value.format !== 'lexicon-document-sidecar' || ![1, 2].includes(value.version as number)) {
    throw new CorruptPublicationError('Unrecognized or unsupported sidecar')
  }
  if (typeof value.documentId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value.documentId) ||
      typeof value.fileHash !== 'string' || !HASH.test(value.fileHash) ||
      typeof value.htmlHash !== 'string' || !HASH.test(value.htmlHash) ||
      typeof value.html !== 'string' || hashBytes(value.html) !== value.htmlHash) {
    throw new CorruptPublicationError('Sidecar identity or HTML checksum mismatch')
  }
  if (value.version === 2) {
    const model = value.model
    if (!model || typeof model !== 'object' || (model as { type?: unknown }).type !== 'doc' ||
        !Array.isArray((model as { content?: unknown }).content) ||
        typeof value.modelHash !== 'string' || !HASH.test(value.modelHash) ||
        hashJson(model) !== value.modelHash ||
        canonicalModelHTML(model as Parameters<typeof canonicalModelHTML>[0]) !== value.html) {
      throw new CorruptPublicationError('Sidecar model checksum or canonical projection mismatch')
    }
    return { version: 2, documentId: value.documentId, fileHash: value.fileHash, modelHash: value.modelHash as string }
  }
  return { version: 1, documentId: value.documentId, fileHash: value.fileHash }
}

/** True only when the sidecar provably binds this record's document, package and model. */
function sidecarMatchesRecord(sidecar: ValidatedSidecar, record: JournalRecord): boolean {
  return sidecar.documentId === record.documentId && sidecar.fileHash === record.packageHash &&
    sidecar.version === 2 && sidecar.modelHash === record.modelHash
}

export class PublicationJournal {
  readonly directory: string
  private readonly journalPath: string
  private readonly stagedPath: string
  private readonly receiptPath: string

  constructor(readonly destination: string) {
    this.directory = journalDirectoryFor(destination)
    this.journalPath = join(this.directory, 'journal.json')
    this.stagedPath = join(this.directory, 'package.staged')
    this.receiptPath = join(this.directory, 'receipt.json')
  }

  /** The scoped journal directory must be a real directory, never a symlink. */
  private async assertDirectorySafe(): Promise<void> {
    let info
    try { info = await lstat(this.directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new CorruptPublicationError('Unsafe publication journal directory')
    }
  }

  /** Read a file only after proving it is a real, bounded, non-symlink file. */
  private async readBounded(path: string, maxBytes: number, unsafe: string): Promise<Buffer | undefined> {
    let info
    try { info = await lstat(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new CorruptPublicationError(unsafe)
    if (info.size > maxBytes) throw new CorruptPublicationError(`${unsafe}: entry exceeds its size limit`)
    const bytes = await readFile(path)
    if (bytes.length > maxBytes) throw new CorruptPublicationError(`${unsafe}: entry exceeds its size limit`)
    return bytes
  }

  private async writeRecord(core: JournalCore): Promise<JournalRecord> {
    // Strip any checksum carried over from a prior record before re-hashing.
    const { checksum: _dropped, ...pure } = core as JournalRecord
    const record: JournalRecord = { ...pure, checksum: hashJson(pure) }
    await atomicWriteFile(this.journalPath, JSON.stringify(record))
    return record
  }

  private async readRecord(): Promise<JournalRecord | undefined> {
    await this.assertDirectorySafe()
    const raw = await this.readBounded(this.journalPath, MAX_JOURNAL_BYTES, 'Unsafe publication journal entry')
    if (raw === undefined) return undefined
    const record = parseJournalRecord(raw)
    if (record.destinationHash !== destinationKey(this.destination)) {
      throw new ForeignPublicationError('Publication journal belongs to a different destination')
    }
    return record
  }

  /** Move the whole journal directory aside. Nothing is deleted. */
  private async quarantine(_reason: string): Promise<string> {
    const target = `${this.directory}.quarantine-${randomUUID()}`
    await rename(this.directory, target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    return target
  }

  private async advance(core: JournalCore, stage: PublicationStage, input?: PublishInput): Promise<JournalRecord> {
    if (STAGE_ORDER.indexOf(stage) <= STAGE_ORDER.indexOf(core.stage)) {
      throw new CorruptPublicationError('Publication journal stage regression')
    }
    const record = await this.writeRecord({ ...core, stage, updatedAt: new Date().toISOString() })
    if (input?.onStage) await input.onStage(stage, record)
    return record
  }

  /**
   * Publish package + sidecar as a journaled, resumable transaction.
   * Replaying a committed publication re-verifies the actual destination and
   * sidecar bytes before returning the receipt; resuming an interrupted one
   * requires the identical document, package, model and source hashes and
   * continues at the first stage whose durable record is missing.
   */
  async publish(input: PublishInput): Promise<PublicationReceipt> {
    safeIdentifier(input.documentId)
    if (!HASH.test(input.modelHash) || !HASH.test(input.sourcePackageHash)) {
      throw new Error('Publication requires exact model and source package hashes')
    }
    if (input.expectedDestinationHash !== undefined &&
        (typeof input.expectedDestinationHash !== 'string' || !HASH.test(input.expectedDestinationHash))) {
      throw new Error('Publication requires an exact previous destination hash')
    }
    const bytes = input.pkg.original()
    const packageHash = input.pkg.hash
    if (packageHash !== hashBytes(bytes)) throw new Error('Published package hash does not match its bytes')
    let existing: JournalRecord | undefined
    try {
      existing = await this.readRecord()
    } catch (error) {
      if (error instanceof ForeignPublicationError || error instanceof CorruptPublicationError) {
        await this.quarantine('unreadable-journal')
      }
      throw error
    }
    if (existing && existing.documentId !== input.documentId) {
      await this.quarantine('foreign-document')
      throw new ForeignPublicationError('An interrupted publication belongs to a different document; it was quarantined')
    }
    if (existing && existing.stage === 'committed') {
      if (existing.packageHash === packageHash && existing.modelHash === input.modelHash &&
          existing.sourcePackageHash === input.sourcePackageHash) {
        // Never report success from the journal alone: revalidate real bytes.
        await this.verifyCommittedState(existing)
        return this.committedReceipt(existing)
      }
      if (existing.sequence >= Number.MAX_SAFE_INTEGER - 1) throw new Error('Publication journal sequence exhausted')
      await this.verifyCommittedState(existing)
    }
    if (existing && existing.stage !== 'committed' && (existing.packageHash !== packageHash ||
        existing.modelHash !== input.modelHash || existing.sourcePackageHash !== input.sourcePackageHash ||
        existing.expectedDestinationHash !== input.expectedDestinationHash)) {
      await this.quarantine('stale-attempt')
      throw new CorruptPublicationError('An interrupted publication no longer matches the save being attempted; it was quarantined')
    }
    const exclusive = input.exclusiveDestination !== false
    let record: JournalRecord
    if (existing && existing.stage !== 'committed') {
      record = await this.resumePackage(existing, bytes, packageHash, exclusive)
    } else {
      record = await this.writeRecord({
        format: JOURNAL_FORMAT, version: JOURNAL_VERSION,
        sequence: existing ? existing.sequence + 1 : 1,
        documentId: input.documentId, destinationHash: destinationKey(this.destination),
        packageHash, modelHash: input.modelHash, sourcePackageHash: input.sourcePackageHash,
        ...(input.expectedDestinationHash ? { expectedDestinationHash: input.expectedDestinationHash } : {}),
        stage: 'package-staged' as PublicationStage,
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      })
      await atomicWriteFile(this.stagedPath, bytes, !(await this.entryExists(this.stagedPath)))
      if (input.onStage) await input.onStage('package-staged', record)
      await this.publishStagedPackage(bytes, packageHash, exclusive, input.expectedDestinationHash)
      record = await this.advance(record, 'package-published', input)
    }
    await input.publishSidecar()
    await this.verifySidecar(record)
    record = await this.advance(record, 'sidecar-published', input)
    record = await this.advance(record, 'committed', input)
    const receipt = createReceipt({
      documentId: record.documentId, packageHash: record.packageHash,
      modelHash: record.modelHash, sourcePackageHash: record.sourcePackageHash,
      journalSequence: record.sequence
    })
    await atomicWriteFile(this.receiptPath, serializeReceipt(receipt))
    return receipt
  }

  private async entryExists(path: string): Promise<boolean> {
    try { await lstat(path); return true } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  /** Read the destination package only if it is a real, bounded, non-symlink file. */
  private async readDestination(): Promise<Buffer | undefined> {
    return this.readBounded(this.destination, MAX_PACKAGE_BYTES, 'Unsafe publication destination')
  }

  /** Publish the already-verified staged bytes to the destination. */
  private async publishStagedPackage(bytes: Buffer, packageHash: string, exclusive: boolean, expectedDestinationHash?: string): Promise<void> {
    const onDisk = await this.readDestination()
    if (onDisk !== undefined) {
      const onDiskHash = hashBytes(onDisk)
      if (onDiskHash !== packageHash && exclusive) {
        throw new ForeignPublicationError('Destination already contains a different package; refusing to overwrite it')
      }
      if (onDiskHash === packageHash) return // Idempotent resume: destination already holds these exact bytes.
      if (expectedDestinationHash && onDiskHash !== expectedDestinationHash) {
        throw new ForeignPublicationError('Word destination changed since opening; refusing to overwrite it')
      }
    }
    if (expectedDestinationHash && onDisk === undefined) throw new ForeignPublicationError('Word destination disappeared before saving')
    await atomicWriteFile(this.destination, bytes, exclusive)
  }

  private async resumePackage(record: JournalRecord, bytes: Buffer, packageHash: string, exclusive: boolean): Promise<JournalRecord> {
    if (record.stage === 'package-staged') {
      // The staged copy is the source of truth for an interrupted attempt.
      const staged = await this.readBounded(this.stagedPath, MAX_PACKAGE_BYTES, 'Unsafe staged publication package')
      if (staged === undefined) throw new CorruptPublicationError('Interrupted publication lost its staged package')
      if (staged.length !== bytes.length || hashBytes(staged) !== packageHash) {
        await this.quarantine('corrupt-staged-package')
        throw new CorruptPublicationError('Staged package no longer matches the journal; it was quarantined')
      }
      await this.publishStagedPackage(staged, packageHash, exclusive, record.expectedDestinationHash)
      return this.writeRecord({ ...record, stage: 'package-published', updatedAt: new Date().toISOString() })
    }
    return record
  }

  /** Confirm the published sidecar provably binds this document, package and model. */
  private async verifySidecar(record: JournalRecord): Promise<void> {
    const raw = await this.readBounded(sidecarPath(this.destination), MAX_SIDECAR_BYTES, 'Unsafe published sidecar')
    if (raw === undefined) throw new CorruptPublicationError('Sidecar publication did not produce a sidecar')
    let sidecar: ValidatedSidecar
    try {
      sidecar = validateSidecar(raw.toString('utf8'))
    } catch (error) {
      if (error instanceof CorruptPublicationError) {
        throw new CorruptPublicationError(`Published sidecar failed validation; its bytes were left untouched: ${error.message}`)
      }
      throw error
    }
    if (!sidecarMatchesRecord(sidecar, record)) {
      throw new ForeignPublicationError('Published sidecar does not match the journaled document, package and model')
    }
  }

  /** Revalidate destination and sidecar bytes behind a committed record. */
  private async verifyCommittedState(record: JournalRecord): Promise<void> {
    const destination = await this.readDestination()
    if (!destination || hashBytes(destination) !== record.packageHash) {
      await this.quarantine('committed-destination-mismatch')
      throw new ForeignPublicationError('Committed destination no longer matches the journal; the journal was quarantined')
    }
    try {
      await this.verifySidecar(record)
    } catch (error) {
      await this.quarantine('committed-sidecar-mismatch')
      throw error
    }
  }

  private async committedReceipt(record: JournalRecord): Promise<PublicationReceipt> {
    // An unsafe or corrupt receipt entry is recreated from the verified
    // journal record; the receipt is derived state, never evidence itself.
    const raw = await this.readBounded(this.receiptPath, MAX_RECEIPT_BYTES, 'Unsafe publication receipt')
      .catch(() => undefined)
    if (raw !== undefined) {
      try {
        const receipt = parseReceipt(raw)
        if (receipt.documentId === record.documentId && receipt.packageHash === record.packageHash &&
            receipt.modelHash === record.modelHash && receipt.journalSequence === record.sequence) {
          return receipt
        }
      } catch { /* Recreated below from the verified journal record. */ }
    }
    const receipt = createReceipt({
      documentId: record.documentId, packageHash: record.packageHash,
      modelHash: record.modelHash, sourcePackageHash: record.sourcePackageHash,
      journalSequence: record.sequence
    })
    await atomicWriteFile(this.receiptPath, serializeReceipt(receipt))
    return receipt
  }

  /**
   * Restart-safe recovery. Completes an interrupted publication from durable,
   * re-hashed state only: verified staged package bytes plus the sidecar's
   * own fully re-validated staged `.pending` record. Never guesses success,
   * never overwrites unrecognized sidecar bytes and never discards state;
   * anything unexpected is quarantined and reported.
   */
  async recover(expectedDocumentId?: string): Promise<RecoveryResult> {
    if (expectedDocumentId) safeIdentifier(expectedDocumentId)
    let record: JournalRecord | undefined
    try {
      record = await this.readRecord()
    } catch (error) {
      if (error instanceof ForeignPublicationError || error instanceof CorruptPublicationError) {
        const quarantinePath = await this.quarantine('unreadable-journal')
        return { status: 'quarantined', reason: error.message, quarantinePath }
      }
      throw error
    }
    if (!record) return { status: 'none' }
    if (expectedDocumentId && record.documentId !== expectedDocumentId) {
      const quarantinePath = await this.quarantine('foreign-document')
      return { status: 'quarantined', reason: 'Journal belongs to a different document', quarantinePath }
    }
    if (record.stage === 'committed' || record.stage === 'sidecar-published') {
      // A committed record is a claim, not proof: revalidate the real bytes.
      const destination = await this.readDestination()
      if (!destination || hashBytes(destination) !== record.packageHash) {
        const quarantinePath = await this.quarantine('committed-destination-mismatch')
        return { status: 'quarantined', reason: 'Committed destination no longer matches the journal', quarantinePath }
      }
      try {
        await this.verifySidecar(record)
      } catch (error) {
        const quarantinePath = await this.quarantine('committed-sidecar-mismatch')
        return { status: 'quarantined', reason: (error as Error).message, quarantinePath }
      }
      return { status: 'committed', receipt: await this.committedReceipt(record), replayed: true }
    }
    // Incomplete attempt: finish the package stage from verified staged bytes.
    let staged: Buffer | undefined
    try {
      staged = await this.readBounded(this.stagedPath, MAX_PACKAGE_BYTES, 'Unsafe staged publication package')
    } catch (error) {
      const quarantinePath = await this.quarantine('unsafe-staged-package')
      return { status: 'quarantined', reason: (error as Error).message, quarantinePath }
    }
    if (!staged || hashBytes(staged) !== record.packageHash) {
      const quarantinePath = await this.quarantine('corrupt-staged-package')
      return { status: 'quarantined', reason: 'Staged package is missing or corrupt', quarantinePath }
    }
    let destination: Buffer | undefined
    try {
      destination = await this.readDestination()
    } catch (error) {
      const quarantinePath = await this.quarantine('unsafe-destination')
      return { status: 'quarantined', reason: (error as Error).message, quarantinePath }
    }
    if (destination && hashBytes(destination) !== record.packageHash &&
        hashBytes(destination) !== record.expectedDestinationHash) {
      const quarantinePath = await this.quarantine('foreign-destination')
      return { status: 'quarantined', reason: 'Destination contains a different package than the interrupted publication', quarantinePath }
    }
    if (!destination && record.expectedDestinationHash) {
      const quarantinePath = await this.quarantine('missing-replacement-destination')
      return { status: 'quarantined', reason: 'Replacement destination disappeared', quarantinePath }
    }
    if (!destination) await atomicWriteFile(this.destination, staged, true)
    else if (hashBytes(destination) !== record.packageHash) await atomicWriteFile(this.destination, staged)
    record = await this.writeRecord({ ...record, stage: 'package-published', updatedAt: new Date().toISOString() })
    // Finish the sidecar stage from the sidecar's own staged `.pending` record.
    const completed = await this.completeSidecar(record)
    if (completed !== true) {
      if (completed === 'refused') {
        const quarantinePath = await this.quarantine('unrecognized-sidecar')
        return { status: 'quarantined', reason: 'Existing sidecar bytes are unrecognized or foreign; they were preserved and the journal was quarantined', quarantinePath }
      }
      return { status: 'needs-sidecar', record }
    }
    record = await this.writeRecord({ ...record, stage: 'committed', updatedAt: new Date().toISOString() })
    const receipt = createReceipt({
      documentId: record.documentId, packageHash: record.packageHash,
      modelHash: record.modelHash, sourcePackageHash: record.sourcePackageHash,
      journalSequence: record.sequence
    })
    await atomicWriteFile(this.receiptPath, serializeReceipt(receipt))
    return { status: 'committed', receipt, replayed: false }
  }

  /**
   * Complete the sidecar stage. Returns true on a verified final sidecar,
   * false when no sidecar material exists, or 'refused' when unrecognized or
   * foreign sidecar bytes must be preserved instead of overwritten.
   */
  private async completeSidecar(record: JournalRecord): Promise<boolean | 'refused'> {
    const finalPath = sidecarPath(this.destination)
    let replacingPrevious = false
    const finalRaw = await this.readBounded(finalPath, MAX_SIDECAR_BYTES, 'Unsafe existing sidecar')
      .catch(() => 'unsafe' as const)
    if (finalRaw !== undefined && finalRaw !== 'unsafe') {
      try {
        const sidecar = validateSidecar(finalRaw.toString('utf8'))
        if (sidecarMatchesRecord(sidecar, record)) return true
        if (!record.expectedDestinationHash || sidecar.documentId !== record.documentId ||
            sidecar.fileHash !== record.expectedDestinationHash) return 'refused'
        replacingPrevious = true
        // A verified previous sidecar can stay until the replacement's pending
        // metadata is available. It must not be treated as the new receipt.
      } catch {
        return 'refused' // Unreadable, unrecognized or future-version bytes: keep them.
      }
    }
    if (finalRaw === 'unsafe') return 'refused'
    const pendingRaw = await this.readBounded(`${finalPath}.pending`, MAX_SIDECAR_BYTES, 'Unsafe staged sidecar')
      .catch(() => 'unsafe' as const)
    if (pendingRaw === undefined) return false
    if (pendingRaw === 'unsafe') return 'refused'
    let sidecar: ValidatedSidecar
    try {
      sidecar = validateSidecar(pendingRaw.toString('utf8'))
    } catch {
      return 'refused' // A corrupt staged sidecar cannot prove this publication.
    }
    if (!sidecarMatchesRecord(sidecar, record)) {
      if (record.expectedDestinationHash && sidecar.documentId === record.documentId &&
          sidecar.fileHash === record.expectedDestinationHash) return false
      return 'refused'
    }
    // Promote the exact verified bytes; never reserialize, never overwrite an
    // existing final sidecar (the branch above already returned for one).
    await atomicWriteFile(finalPath, pendingRaw, !replacingPrevious)
    return true
  }
}
