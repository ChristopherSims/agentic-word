/**
 * Main-owned prepared-mutation authority for reviewed native OOXML changes.
 *
 * Pipeline: the main process pins the exact physical source bytes (hash) and
 * the exact accepted canonical model (hash), prepares a typed domain change
 * through the domain preparation adapters (annotation catalog, structural
 * sections, style catalog), pushes the FULL immutable candidate target model
 * through the same native canonical review queue as structured edits, and
 * only after a validated live receipt registers the candidate package bytes
 * as the document's staged logical source. Candidates are never published to
 * the user's selected file at prepare time; a later save to a NEW filename
 * exports from the staged candidate while the physical source hash is
 * re-verified. Stale pins, replays, document switches, cancels and corrupt
 * provenance all fail closed.
 *
 * Authority rules:
 * - Nonces are main-issued (`randomUUID`); sequences are monotonic, held and
 *   persisted by this store only. Renderer-supplied values are never read.
 * - At most 16 pending preparations globally and 1 per document; pending
 *   entries expire (review timeout) and are swept lazily.
 * - Accepted candidates are bounded (16 documents) and optionally persisted
 *   (record + blob files) so a restart can recover exact provenance; anything
 *   that fails verification is deleted and cleared instead of trusted.
 */
import { createHash, randomUUID } from 'crypto'
import { mkdir, readFile, readdir, unlink } from 'fs/promises'
import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from '../atomic-file'
import { containedPath } from '../safe-path'
import type { WordDerivedPublication } from '../word-fidelity'
import { isWordDerivedPublication } from './derived-publication'

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const HASH = /^[a-f0-9]{64}$/
const NONCE = /^[a-zA-Z0-9_-]{8,64}$/

export const PREPARED_MUTATION_RECORD_FORMAT = 'lexicon-prepared-word-mutation'
export const PREPARED_MUTATION_RECORD_VERSION = 1
const MAX_PENDING = 16
const MAX_ACCEPTED = 16
const PENDING_TTL_MS = 10 * 60 * 1000
const MAX_CANDIDATE_BYTES = 256 * 1024 * 1024
const MAX_MODEL_BYTES = 64 * 1024 * 1024
const MAX_RECORD_BYTES = 16 * 1024

export interface PreparedWordCandidate {
  documentId: string
  domain: 'annotation' | 'section' | 'style' | 'styleAuthoring' | 'storyField' | 'storyRich'
  /** Selected physical source path (renderer-visible); never rewritten by a candidate. */
  sourcePath: string
  /** sha256 of the physical source bytes the candidate is pinned to. */
  physicalHash: string
  /** Staged candidate package bytes (internal only until a save to a new file). */
  candidateBytes: Buffer
  /** sha256 of `candidateBytes`. */
  candidateHash: string
  /** Exact canonical target model the editor reviewed and accepted. */
  targetModel: Record<string, unknown>
  /** sha256 of `JSON.stringify(targetModel)`. */
  targetModelHash: string
  /** Derived publication bindings carried alongside the candidate. */
  derived?: WordDerivedPublication
  /** sha256 of the exact live canonical model the preparation started from
   *  (pre-mutation image). A cancel may clear the stage only when the live
   *  model verifiably equals this hash (trusted inversion). */
  preModelHash?: string
  /** Main-issued journal sequence and nonce this candidate was accepted under. */
  sequence: number
  nonce: string
  acceptedAt: string
}

interface PendingPreparation {
  documentId: string
  domain: PreparedWordCandidate['domain']
  nonce: string
  sequence: number
  createdAt: number
}

interface PersistedRecord {
  format: typeof PREPARED_MUTATION_RECORD_FORMAT
  version: typeof PREPARED_MUTATION_RECORD_VERSION
  documentId: string
  domain: PreparedWordCandidate['domain']
  sourcePath: string
  physicalHash: string
  candidateHash: string
  targetModelHash: string
  derived?: WordDerivedPublication
  preModelHash?: string
  /** `pending-review` records are staged before the native review and are
   *  NEVER promoted on recovery — full promotion requires the main-issued
   *  nonce+sequence pair of a completed acknowledgement. */
  state?: 'pending-review' | 'accepted'
  sequence: number
  nonce: string
  acceptedAt: string
}

const validateRecord = (value: unknown): PersistedRecord => {
  const record = value as Partial<PersistedRecord> | undefined
  if (!record || typeof record !== 'object' || record.format !== PREPARED_MUTATION_RECORD_FORMAT ||
      record.version !== PREPARED_MUTATION_RECORD_VERSION) throw new Error('Unrecognized prepared mutation record')
  if (typeof record.documentId !== 'string' || !record.documentId || record.documentId.length > 512) {
    throw new Error('Prepared mutation record has an invalid document identity')
  }
  if (!['annotation', 'section', 'style', 'styleAuthoring', 'storyField', 'storyRich'].includes(String(record.domain))) throw new Error('Prepared mutation record has an invalid domain')
  if (typeof record.sourcePath !== 'string' || !record.sourcePath || record.sourcePath.length > 32768 ||
      !/\.docx$/i.test(record.sourcePath)) throw new Error('Prepared mutation record has an invalid source path')
  for (const field of ['physicalHash', 'candidateHash', 'targetModelHash'] as const) {
    if (typeof record[field] !== 'string' || !HASH.test(record[field] as string)) {
      throw new Error(`Prepared mutation record has an invalid ${field}`)
    }
  }
  if (!Number.isSafeInteger(record.sequence) || (record.sequence as number) < 1) throw new Error('Prepared mutation record has an invalid sequence')
  if (typeof record.nonce !== 'string' || !NONCE.test(record.nonce)) throw new Error('Prepared mutation record has an invalid nonce')
  if (typeof record.acceptedAt !== 'string' || Number.isNaN(Date.parse(record.acceptedAt))) throw new Error('Prepared mutation record has an invalid timestamp')
  if (record.derived !== undefined && !isWordDerivedPublication(record.derived)) throw new Error('Prepared mutation record has invalid derived bindings')
  if (record.preModelHash !== undefined &&
      (typeof record.preModelHash !== 'string' || !HASH.test(record.preModelHash))) {
    throw new Error('Prepared mutation record has an invalid preModelHash')
  }
  if (record.state !== undefined && !['pending-review', 'accepted'].includes(record.state)) {
    throw new Error('Prepared mutation record has an invalid state')
  }
  return record as PersistedRecord
}

export class PreparedMutationStore {
  private pending = new Map<string, PendingPreparation>()
  private acceptedCandidates = new Map<string, PreparedWordCandidate>()
  private acceptedSequences = new Map<string, number>()
  private sequence = 0
  constructor(private directory?: string) {
    if (directory) {
      try {
        const persisted = JSON.parse(readFileSync(join(directory, 'sequence.json'), 'utf8'))
        if (Number.isSafeInteger(persisted?.sequence) && persisted.sequence >= 0) this.sequence = persisted.sequence
      } catch { /* Fresh or unreadable counter: sequences restart from this store's persisted acceptances. */ }
    }
  }

  private fileKey(documentId: string): string { return sha256(documentId) }
  private recordPath(documentId: string): string { return containedPath(this.directory!, `${this.fileKey(documentId)}.json`) }
  private blobPath(documentId: string, kind: 'pkg' | 'model', pending = false): string {
    const stem = pending ? '.pending' : ''
    return containedPath(this.directory!, `${this.fileKey(documentId)}${stem}.${kind === 'pkg' ? 'pkg' : 'model.json'}`)
  }
  private pendingRecordPath(documentId: string): string {
    return containedPath(this.directory!, `${this.fileKey(documentId)}.pending.json`)
  }
  private async deletePendingFiles(documentId: string): Promise<void> {
    if (!this.directory) return
    await Promise.all([
      unlink(this.pendingRecordPath(documentId)).catch(() => {}),
      unlink(this.blobPath(documentId, 'pkg', true)).catch(() => {}),
      unlink(this.blobPath(documentId, 'model', true)).catch(() => {})
    ])
  }
  private async persistSequence(): Promise<void> {
    if (!this.directory) return
    await mkdir(this.directory, { recursive: true })
    await atomicWriteFile(join(this.directory, 'sequence.json'), JSON.stringify({ sequence: this.sequence }))
  }

  /** Open a preparation slot; refuses when the document or the global budget is busy. */
  begin(documentId: string, domain: PendingPreparation['domain']): { nonce: string; sequence: number } {
    if (typeof documentId !== 'string' || !documentId || documentId.length > 512) throw new Error('Invalid document identity')
    const now = Date.now()
    Array.from(this.pending.values()).forEach(entry => {
      if (now - entry.createdAt > PENDING_TTL_MS) this.pending.delete(entry.documentId)
    })
    if (this.pending.has(documentId)) throw new Error('A Word mutation is already being prepared for this document')
    if (this.pending.size >= MAX_PENDING) throw new Error('Word mutation preparation capacity exceeded')
    const entry: PendingPreparation = {
      documentId, domain, nonce: randomUUID(), sequence: ++this.sequence, createdAt: now
    }
    this.pending.set(documentId, entry)
    void this.persistSequence().catch(() => {})
    return { nonce: entry.nonce, sequence: entry.sequence }
  }

  /** Current pending slot for a document, if any. */
  pendingFor(documentId: string): { nonce: string; sequence: number; domain: PendingPreparation['domain'] } | undefined {
    return this.pending.get(documentId)
  }

  /** Drop a pending preparation (review rejected/cancelled/stale). Accepted candidates stay. */
  abortPending(documentId: string): void {
    this.pending.delete(documentId)
    void this.deletePendingFiles(documentId)
  }

  /**
   * Persist the candidate BEFORE the native review (crash audit): a
   * `pending-review` record plus blobs. Recovery never promotes these — only
   * a completed acknowledgement (`accept`, main-issued nonce+sequence) turns
   * a candidate into an accepted logical source.
   */
  async stagePendingReview(documentId: string, candidate: {
    domain: PreparedWordCandidate['domain']
    sourcePath: string
    physicalHash: string
    candidateBytes: Buffer
    candidateHash: string
    targetModel: Record<string, unknown>
    targetModelHash: string
    preModelHash?: string
  }, nonce: string, sequence: number): Promise<void> {
    const pending = this.pending.get(documentId)
    if (!pending || pending.nonce !== nonce || pending.sequence !== sequence || pending.domain !== candidate.domain) {
      throw new Error('Word mutation staging does not match a pending preparation')
    }
    if (sha256(candidate.candidateBytes) !== candidate.candidateHash ||
        sha256(JSON.stringify(candidate.targetModel)) !== candidate.targetModelHash) {
      throw new Error('Word mutation staged candidate does not match its hashes')
    }
    if (!this.directory) return
    await mkdir(this.directory, { recursive: true })
    const record: PersistedRecord = {
      format: PREPARED_MUTATION_RECORD_FORMAT, version: PREPARED_MUTATION_RECORD_VERSION,
      state: 'pending-review', documentId, domain: candidate.domain, sourcePath: candidate.sourcePath,
      physicalHash: candidate.physicalHash, candidateHash: candidate.candidateHash,
      targetModelHash: candidate.targetModelHash,
      ...(candidate.preModelHash !== undefined ? { preModelHash: candidate.preModelHash } : {}),
      sequence, nonce, acceptedAt: new Date().toISOString()
    }
    await atomicWriteFile(this.pendingRecordPath(documentId), JSON.stringify(record))
    await atomicWriteFile(this.blobPath(documentId, 'pkg', true), candidate.candidateBytes)
    await atomicWriteFile(this.blobPath(documentId, 'model', true), JSON.stringify(candidate.targetModel))
  }

  /** Last accepted journal sequence for a document (replay guard; never renderer-held). */
  lastAcceptedSequence(documentId: string): number { return this.acceptedSequences.get(documentId) ?? 0 }

  /**
   * Register a candidate after its exact target model was reviewed and
   * acknowledged. Requires a matching main-issued pending slot.
   */
  async accept(documentId: string, candidate: {
    domain: PreparedWordCandidate['domain']
    sourcePath: string
    physicalHash: string
    candidateBytes: Buffer
    candidateHash: string
    targetModel: Record<string, unknown>
    targetModelHash: string
    derived?: WordDerivedPublication
    preModelHash?: string
  }, nonce: string, sequence: number): Promise<PreparedWordCandidate> {
    const pending = this.pending.get(documentId)
    if (!pending || pending.nonce !== nonce || pending.sequence !== sequence || pending.domain !== candidate.domain) {
      throw new Error('Word mutation acknowledgement does not match a pending preparation')
    }
    if (sequence <= this.lastAcceptedSequence(documentId)) throw new Error('Word mutation acknowledgement replayed or out of order')
    if (!HASH.test(candidate.physicalHash) || !HASH.test(candidate.candidateHash) || !HASH.test(candidate.targetModelHash)) {
      throw new Error('Word mutation candidate carries invalid hashes')
    }
    if (!Buffer.isBuffer(candidate.candidateBytes) || !candidate.candidateBytes.length ||
        candidate.candidateBytes.length > MAX_CANDIDATE_BYTES) throw new Error('Word mutation candidate bytes are invalid')
    if (sha256(candidate.candidateBytes) !== candidate.candidateHash) throw new Error('Word mutation candidate bytes do not match their hash')
    const modelJson = JSON.stringify(candidate.targetModel)
    if (Buffer.byteLength(modelJson) > MAX_MODEL_BYTES) throw new Error('Word mutation candidate model exceeds its budget')
    if (sha256(modelJson) !== candidate.targetModelHash) throw new Error('Word mutation candidate model does not match its hash')
    if (candidate.derived !== undefined && !isWordDerivedPublication(candidate.derived)) throw new Error('Word mutation candidate carries invalid derived bindings')
    if (candidate.preModelHash !== undefined && !HASH.test(candidate.preModelHash)) throw new Error('Word mutation candidate carries an invalid pre-mutation hash')
    if (!this.acceptedCandidates.has(documentId) && this.acceptedCandidates.size >= MAX_ACCEPTED) {
      throw new Error('Word mutation candidate capacity exceeded')
    }
    const record: PreparedWordCandidate = {
      documentId, domain: candidate.domain, sourcePath: candidate.sourcePath,
      physicalHash: candidate.physicalHash, candidateBytes: Buffer.from(candidate.candidateBytes),
      candidateHash: candidate.candidateHash, targetModel: JSON.parse(modelJson) as Record<string, unknown>,
      targetModelHash: candidate.targetModelHash,
      ...(candidate.derived !== undefined ? { derived: structuredClone(candidate.derived) } : {}),
      ...(candidate.preModelHash !== undefined ? { preModelHash: candidate.preModelHash } : {}),
      sequence, nonce, acceptedAt: new Date().toISOString()
    }
    this.pending.delete(documentId)
    await this.deletePendingFiles(documentId)
    // A newer acceptance replaces the previous staged candidate for the
    // document; chained preparations were built on top of that candidate.
    this.acceptedCandidates.set(documentId, record)
    this.acceptedSequences.set(documentId, sequence)
    await this.persist(record)
    return record
  }

  /** The accepted staged candidate for a document, if any (main-internal authority). */
  accepted(documentId: string): PreparedWordCandidate | undefined { return this.acceptedCandidates.get(documentId) }

  /**
   * Drop ONLY the pending preparation (and its pre-review persisted record).
   * An accepted staged candidate is never dropped here, so a cancel after a
   * successful review can never strand the document without its source proof.
   */
  async clear(documentId: string): Promise<void> {
    this.pending.delete(documentId)
    await this.deletePendingFiles(documentId)
  }

  /** Full drop: pending + accepted candidate + every persisted artifact. */
  async purge(documentId: string): Promise<void> {
    this.pending.delete(documentId)
    this.acceptedCandidates.delete(documentId)
    await this.deletePendingFiles(documentId)
    if (this.directory) {
      await Promise.all([
        unlink(this.recordPath(documentId)).catch(() => {}),
        unlink(this.blobPath(documentId, 'pkg')).catch(() => {}),
        unlink(this.blobPath(documentId, 'model')).catch(() => {})
      ])
    }
  }

  /**
   * Cancel semantics for the mutation endpoint: always aborts the pending
   * review; an already-accepted candidate is kept unless the caller verified
   * the live document is exactly the pre-mutation model (trusted inversion),
   * in which case the stage is safely cleared.
   */
  async cancel(documentId: string, options?: { revertedToPreImage?: boolean }): Promise<{
    cancelled: boolean
    stage: 'none' | 'pending-aborted' | 'accepted-kept' | 'accepted-cleared-reverted'
  }> {
    const hadPending = this.pending.delete(documentId)
    await this.deletePendingFiles(documentId)
    const accepted = this.acceptedCandidates.get(documentId)
    if (!accepted) return { cancelled: hadPending, stage: hadPending ? 'pending-aborted' : 'none' }
    if (options?.revertedToPreImage === true) {
      await this.purge(documentId)
      return { cancelled: true, stage: 'accepted-cleared-reverted' }
    }
    return { cancelled: hadPending, stage: 'accepted-kept' }
  }

  private async persist(record: PreparedWordCandidate): Promise<void> {
    if (!this.directory) return
    await mkdir(this.directory, { recursive: true })
    const persisted: PersistedRecord = {
      format: PREPARED_MUTATION_RECORD_FORMAT, version: PREPARED_MUTATION_RECORD_VERSION,
      state: 'accepted', documentId: record.documentId, domain: record.domain, sourcePath: record.sourcePath,
      physicalHash: record.physicalHash, candidateHash: record.candidateHash,
      targetModelHash: record.targetModelHash,
      ...(record.derived !== undefined ? { derived: record.derived } : {}),
      ...(record.preModelHash !== undefined ? { preModelHash: record.preModelHash } : {}),
      sequence: record.sequence, nonce: record.nonce, acceptedAt: record.acceptedAt
    }
    await atomicWriteFile(this.recordPath(record.documentId), JSON.stringify(persisted))
    await atomicWriteFile(this.blobPath(record.documentId, 'pkg'), record.candidateBytes)
    await atomicWriteFile(this.blobPath(record.documentId, 'model'), JSON.stringify(record.targetModel))
  }

  /**
   * Recover persisted accepted candidates after a restart. Every record is
   * re-verified end to end: record shape, blob hashes and the physical source
   * pin (via `verifyPhysical`). Anything that fails is deleted and cleared —
   * the document falls back to its cached canonical state through the normal
   * binding recovery. Pending preparations are never persisted, so an
   * interrupted review safely vanishes.
   */
  async recover(verifyPhysical: (sourcePath: string, physicalHash: string) => Promise<boolean>): Promise<string[]> {
    if (!this.directory) return []
    let names: string[]
    try { names = await readdir(this.directory) } catch { return [] }
    const recovered: string[] = []
    for (const name of names) {
      // Interrupted pre-review candidates are never promoted: a model hash
      // alone is not a promotion proof. They are deleted, not trusted.
      if (/^[a-f0-9]{64}\.pending\.json$/.test(name)) {
        const key = name.slice(0, 64)
        await Promise.all([
          unlink(join(this.directory, name)).catch(() => {}),
          unlink(join(this.directory, `${key}.pending.pkg`)).catch(() => {}),
          unlink(join(this.directory, `${key}.pending.model.json`)).catch(() => {})
        ])
        continue
      }
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const path = join(this.directory, name)
      let record: PersistedRecord | undefined
      try {
        const raw = await readFile(path)
        if (raw.length > MAX_RECORD_BYTES) throw new Error('Prepared mutation record exceeds its size limit')
        record = validateRecord(JSON.parse(raw.toString('utf8')))
        if (record.state === 'pending-review') throw new Error('Pending-review record is never promoted')
        if (this.fileKey(record.documentId) !== name.slice(0, -5)) throw new Error('Prepared mutation record identity mismatch')
        const [pkg, modelRaw] = await Promise.all([
          readFile(this.blobPath(record.documentId, 'pkg')),
          readFile(this.blobPath(record.documentId, 'model'))
        ])
        if (!pkg.length || pkg.length > MAX_CANDIDATE_BYTES || sha256(pkg) !== record.candidateHash) {
          throw new Error('Prepared mutation candidate bytes are corrupt')
        }
        if (modelRaw.length > MAX_MODEL_BYTES || sha256(modelRaw) !== record.targetModelHash) {
          throw new Error('Prepared mutation candidate model is corrupt')
        }
        if (!await verifyPhysical(record.sourcePath, record.physicalHash)) {
          throw new Error('Prepared mutation physical source pin no longer matches')
        }
        const candidate: PreparedWordCandidate = {
          documentId: record.documentId, domain: record.domain, sourcePath: record.sourcePath,
          physicalHash: record.physicalHash, candidateBytes: pkg, candidateHash: record.candidateHash,
          targetModel: JSON.parse(modelRaw.toString('utf8')) as Record<string, unknown>,
          targetModelHash: record.targetModelHash,
          ...(record.derived !== undefined ? { derived: record.derived } : {}),
          ...(record.preModelHash !== undefined ? { preModelHash: record.preModelHash } : {}),
          sequence: record.sequence, nonce: record.nonce, acceptedAt: record.acceptedAt
        }
        if (this.acceptedCandidates.size < MAX_ACCEPTED) {
          this.acceptedCandidates.set(record.documentId, candidate)
          this.acceptedSequences.set(record.documentId,
            Math.max(this.lastAcceptedSequence(record.documentId), record.sequence))
          this.sequence = Math.max(this.sequence, record.sequence)
          recovered.push(record.documentId)
        }
      } catch {
        // Corrupt, torn or stale provenance is removed rather than trusted.
        if (record) await this.purge(record.documentId).catch(() => {})
        else await unlink(path).catch(() => {})
      }
    }
    return recovered
  }
}

/** Test/inspection helper: is the store idle for a document? */
export const preparedMutationIdle = (store: PreparedMutationStore, documentId: string): boolean =>
  !store.pendingFor(documentId) && !store.accepted(documentId)
