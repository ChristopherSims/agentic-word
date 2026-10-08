import { existsSync, lstatSync, readFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { createHash, randomUUID } from 'crypto'
import { atomicWriteFile } from './atomic-file'
import { withVcsWriteLock } from './vcs-write-lock'
import type {
  VcsApplicationPrepare,
  VcsApplicationRecord,
  VcsApplicationSnapshot
} from '../shared/vcs-application'
import { isVcsContentHash } from '../shared/vcs-application'

const MAX_BYTES = 1024 * 1024
const MAX_RECORDS = 256
const MAX_RESOLVED_RETAINED = 128
const MAX_OPERATION_ID = 128
const MAX_DOCUMENT_ID = 256
const MAX_SUMMARY = 500
const MAX_REASON = 500

interface JournalFile {
  version: 1
  sequence: number
  records: VcsApplicationRecord[]
  checksum: string
}

function checksumOf(records: VcsApplicationRecord[]): string {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex')
}

function validateRecord(entry: unknown): VcsApplicationRecord {
  const record = entry as VcsApplicationRecord
  if (!record || typeof record !== 'object' ||
      typeof record.id !== 'string' || record.id.length > 64 ||
      typeof record.documentId !== 'string' || !record.documentId || record.documentId.length > MAX_DOCUMENT_ID ||
      typeof record.operationId !== 'string' || !record.operationId || record.operationId.length > MAX_OPERATION_ID ||
      typeof record.revision !== 'string' || record.revision.length > 128 ||
      !isVcsContentHash(record.baseContentHash) ||
      (record.afterContentHash !== undefined && !isVcsContentHash(record.afterContentHash)) ||
      (record.sourceCommitId !== undefined && (typeof record.sourceCommitId !== 'string' || !record.sourceCommitId || record.sourceCommitId.length > 64)) ||
      (record.sourceContentHash !== undefined && !isVcsContentHash(record.sourceContentHash)) ||
      !['prepared', 'applied', 'aborted', 'interrupted'].includes(record.status) ||
      !Number.isSafeInteger(record.createdAt) ||
      (record.resolvedAt !== undefined && !Number.isSafeInteger(record.resolvedAt)) ||
      (record.summary !== undefined && (typeof record.summary !== 'string' || record.summary.length > MAX_SUMMARY)) ||
      (record.abortReason !== undefined && (typeof record.abortReason !== 'string' || record.abortReason.length > MAX_REASON))) {
    throw new Error('Invalid VCS application record')
  }
  if (record.status === 'applied' && !record.afterContentHash) throw new Error('Applied VCS application requires its after-hash')
  return structuredClone(record)
}

/**
 * Durable record of two-phase editor applications for one VCS store.
 *
 * Every transition is fsynced before it is acknowledged, so a crash can never
 * lose the fact that an editor application was prepared. Records left
 * `prepared` across a restart are surfaced as `interrupted`; they are never
 * treated as applied. A damaged or newer journal fails closed: writes are
 * refused and the file is preserved untouched for explicit recovery.
 *
 * Transitions run under an exclusive cooperative writer lock
 * (`vcs-applications.writer.lock`) and a compare-and-swap digest of the
 * on-disk journal: a second live writer fails instead of overwriting, a
 * crash-left lock is preserved for explicit recovery rather than stolen, and
 * an instance whose on-disk journal changed underneath it is marked stale and
 * must `reload()` before writing again. The lock is dedicated to this journal
 * and is never acquired while the history `vcs.writer.lock` is held (journal
 * transitions never run inside a history mutation), so there is no nested
 * lock ordering hazard.
 */
export class VcsApplicationJournal {
  private readonly filePath: string
  private readonly lockPath: string
  private records: VcsApplicationRecord[] = []
  private sequence = 0
  private blocked = false
  private stale = false
  private publishedDiskHash: string | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(storePath: string) {
    this.filePath = join(storePath, 'vcs-applications.json')
    this.lockPath = join(storePath, 'vcs-applications.writer.lock')
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    this.records = []
    this.sequence = 0
    this.blocked = false
    if (!existsSync(this.filePath)) {
      this.publishedDiskHash = null
      return
    }
    try {
      const metadata = lstatSync(this.filePath)
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_BYTES) {
        throw new Error('Unsafe VCS application journal')
      }
      const raw = readFileSync(this.filePath)
      if (raw.byteLength > MAX_BYTES) throw new Error('VCS application journal exceeds limits')
      const parsed = JSON.parse(raw.toString('utf8')) as JournalFile
      if (!parsed || parsed.version !== 1 || !Number.isSafeInteger(parsed.sequence) || parsed.sequence < 0 ||
          !Array.isArray(parsed.records) || parsed.records.length > MAX_RECORDS ||
          checksumOf(parsed.records) !== parsed.checksum) {
        throw new Error('VCS application journal checksum mismatch')
      }
      this.records = parsed.records.map(validateRecord)
      this.sequence = parsed.sequence
      this.publishedDiskHash = createHash('sha256').update(raw).digest('hex')
    } catch {
      // Fail closed like the recovery checkpoints: keep the file, refuse writes.
      this.blocked = true
      this.records = []
      this.publishedDiskHash = null
    }
    // A prepared record that survived a restart was never acknowledged.
    for (const record of this.records) {
      if (record.status === 'prepared') record.status = 'interrupted'
    }
  }

  /** Re-read the on-disk journal after another writer advanced it, clearing the stale state. */
  async reload(): Promise<VcsApplicationSnapshot> {
    await this.writing.catch(() => undefined)
    this.loadFromDisk()
    this.stale = false
    return this.snapshot()
  }

  get warning(): string | undefined {
    if (this.blocked) return 'VCS application journal is unreadable or uses a newer format; the existing file will not be overwritten.'
    if (this.stale) return 'VCS application journal changed in another process; reload before writing.'
    return undefined
  }

  snapshot(recentLimit = 20): VcsApplicationSnapshot {
    const resolved = this.records
      .filter((record) => record.status === 'applied' || record.status === 'aborted')
      .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
      .slice(0, recentLimit)
    return structuredClone({
      pending: this.records.filter((record) => record.status === 'prepared'),
      interrupted: this.records.filter((record) => record.status === 'interrupted'),
      recent: resolved,
      ...(this.warning ? { warning: this.warning } : {})
    })
  }

  get(id: string): VcsApplicationRecord | null {
    const record = this.records.find((entry) => entry.id === id)
    return record ? structuredClone(record) : null
  }

  /** Durably record a prepared application; an existing record for the same operation makes a retry idempotent. */
  async prepare(input: VcsApplicationPrepare & { sourceContentHash?: string }): Promise<VcsApplicationRecord> {
    this.assertWritable()
    if (!input || typeof input !== 'object' ||
        typeof input.documentId !== 'string' || !input.documentId || input.documentId.length > MAX_DOCUMENT_ID ||
        typeof input.operationId !== 'string' || !input.operationId || input.operationId.length > MAX_OPERATION_ID ||
        !isVcsContentHash(input.baseContentHash) ||
        typeof input.expectedRevision !== 'string' || !input.expectedRevision || input.expectedRevision.length > 128 ||
        (input.sourceCommitId !== undefined && (typeof input.sourceCommitId !== 'string' || !input.sourceCommitId || input.sourceCommitId.length > 64)) ||
        (input.sourceContentHash !== undefined && !isVcsContentHash(input.sourceContentHash)) ||
        (input.sourceContentHash !== undefined && input.sourceCommitId === undefined) ||
        (input.summary !== undefined && (typeof input.summary !== 'string' || input.summary.length > MAX_SUMMARY))) {
      throw new Error('Invalid VCS application prepare request')
    }
    const existing = this.records.find((record) =>
      record.documentId === input.documentId && record.operationId === input.operationId)
    if (existing) {
      if (existing.baseContentHash !== input.baseContentHash || existing.revision !== input.expectedRevision ||
          existing.sourceCommitId !== input.sourceCommitId) {
        throw new Error('VCS application operation was already prepared with different content')
      }
      return structuredClone(existing)
    }
    const record: VcsApplicationRecord = {
      id: randomUUID(),
      documentId: input.documentId,
      operationId: input.operationId,
      revision: input.expectedRevision,
      baseContentHash: input.baseContentHash,
      status: 'prepared',
      ...(input.sourceCommitId !== undefined ? { sourceCommitId: input.sourceCommitId } : {}),
      ...(input.sourceContentHash !== undefined ? { sourceContentHash: input.sourceContentHash } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      createdAt: Date.now()
    }
    this.records.push(record)
    try {
      this.prune()
      await this.persist()
    } catch (error) {
      this.records = this.records.filter((entry) => entry.id !== record.id)
      throw error
    }
    return structuredClone(record)
  }

  /** Editor acknowledgment: the only transition that marks an application successful. */
  async acknowledge(id: string, afterContentHash: string): Promise<VcsApplicationRecord> {
    if (!isVcsContentHash(afterContentHash)) throw new Error('VCS application receipt requires the exact after-hash')
    return this.resolve(id, 'applied', { afterContentHash })
  }

  async abort(id: string, reason?: string): Promise<VcsApplicationRecord> {
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_REASON)) {
      throw new Error('Invalid VCS application abort reason')
    }
    return this.resolve(id, 'aborted', { reason })
  }

  /** Explicit restart handling for records a crash left prepared. */
  async resolveInterrupted(id: string, decision: 'applied' | 'aborted', afterContentHash?: string, reason?: string): Promise<VcsApplicationRecord> {
    const record = this.find(id)
    if (record.status !== 'interrupted') throw new Error('VCS application is not awaiting restart handling')
    if (decision === 'applied') {
      if (!isVcsContentHash(afterContentHash)) throw new Error('Restart acknowledgment requires the exact after-hash')
      return this.resolve(id, 'applied', { afterContentHash }, true)
    }
    return this.resolve(id, 'aborted', { reason }, true)
  }

  private async resolve(id: string, status: 'applied' | 'aborted',
      detail: { afterContentHash?: string; reason?: string }, fromRestart = false): Promise<VcsApplicationRecord> {
    this.assertWritable()
    const record = this.find(id)
    if (record.status === 'applied' || record.status === 'aborted') {
      throw new Error('VCS application receipt was already recorded')
    }
    if (record.status === 'interrupted' && !fromRestart) throw new Error('VCS application requires explicit restart handling')
    const previous = structuredClone(record)
    record.status = status
    record.resolvedAt = Date.now()
    if (detail.afterContentHash) record.afterContentHash = detail.afterContentHash
    if (detail.reason) record.abortReason = detail.reason
    try {
      this.prune()
      await this.persist()
    } catch (error) {
      // Restore the exact prior state, dropping fields the failed transition added.
      for (const key of Object.keys(record)) delete (record as unknown as Record<string, unknown>)[key]
      Object.assign(record, previous)
      throw error
    }
    return structuredClone(record)
  }

  private find(id: string): VcsApplicationRecord {
    if (typeof id !== 'string' || !id || id.length > 64) throw new Error('Invalid VCS application identity')
    const record = this.records.find((entry) => entry.id === id)
    if (!record) throw new Error('Unknown VCS application')
    return record
  }

  /** Keep the journal bounded: drop the oldest resolved records first, never pending or interrupted ones. */
  private prune(): void {
    if (this.records.length <= MAX_RECORDS) return
    const resolvedIndexes = this.records
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.status === 'applied' || record.status === 'aborted')
      .sort((a, b) => (a.record.resolvedAt ?? 0) - (b.record.resolvedAt ?? 0))
    const remove = new Set<number>()
    for (const { index } of resolvedIndexes) {
      if (this.records.length - remove.size <= MAX_RECORDS) break
      remove.add(index)
    }
    if (this.records.length - remove.size > MAX_RECORDS) {
      throw new Error('VCS application journal exceeds the bounded record limit')
    }
    this.records = this.records.filter((_, index) => !remove.has(index))
    const resolved = this.records.filter((record) => record.status === 'applied' || record.status === 'aborted')
    if (resolved.length > MAX_RESOLVED_RETAINED) {
      const excess = resolved.length - MAX_RESOLVED_RETAINED
      let dropped = 0
      this.records = this.records.filter((record) => {
        if ((record.status === 'applied' || record.status === 'aborted') && dropped < excess) {
          dropped++
          return false
        }
        return true
      })
    }
  }

  private assertWritable(): void {
    if (this.blocked) throw new Error('VCS application journal is blocked until the unreadable/newer file is handled')
    if (this.stale) throw new Error('VCS application journal changed in another process; reload before writing')
  }

  /**
   * Exclusive, compare-and-swap publication: take the dedicated writer lock,
   * verify the on-disk digest still matches what this instance loaded, then
   * atomically replace the file. A digest mismatch marks the instance stale;
   * callers roll back their in-memory transition so an unpersisted change is
   * never acknowledged.
   */
  private persist(): Promise<void> {
    this.sequence++
    const file: JournalFile = { version: 1, sequence: this.sequence, records: this.records, checksum: checksumOf(this.records) }
    const serialized = JSON.stringify(file)
    if (Buffer.byteLength(serialized) > MAX_BYTES) {
      this.sequence--
      throw new Error('VCS application journal exceeds the bounded byte limit')
    }
    // Serialize writers so a failed fsync cannot interleave a partial update.
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await withVcsWriteLock(this.lockPath, async () => {
        let currentHash: string | null = null
        try {
          currentHash = createHash('sha256').update(await readFile(this.filePath)).digest('hex')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (currentHash !== this.publishedDiskHash) {
          this.sequence--
          this.stale = true
          throw new Error('VCS application journal changed in another process; reload before writing')
        }
        await atomicWriteFile(this.filePath, serialized)
        this.publishedDiskHash = createHash('sha256').update(serialized).digest('hex')
      })
    })
    return this.writing
  }
}
