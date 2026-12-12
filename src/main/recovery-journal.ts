import { join } from 'path'
import { readFileSync, existsSync, lstatSync } from 'fs'
import { createHash } from 'crypto'
import { atomicWriteFile } from './atomic-file'
import { canonicalModelHTML } from './canonical-model'
import { RecoveryLog, validateEditIdentity } from './recovery-log'
import { withRecoveryStorageLock } from './recovery-storage-lock'
import type { RecoveryDocument, RecoverySnapshot, RecoveryEdit, RecoveryEditIdentity } from '../shared/document-recovery'

const MAX_BYTES = 24 * 1024 * 1024
const CHECKPOINT_EDIT_INTERVAL = 16
export function validateRecoveryDocuments(value: unknown): RecoveryDocument[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error('Invalid recovery documents')
  const ids = new Set<string>()
  let size = 0
  return value.map((entry) => {
    if (!entry || typeof entry.documentId !== 'string' || !entry.documentId ||
        entry.documentId.length > 256 || ids.has(entry.documentId) ||
        typeof entry.title !== 'string' || entry.title.length > 1000 || typeof entry.content !== 'string') {
      throw new Error('Invalid recovery document')
    }
    ids.add(entry.documentId)
    const model = entry.model
    const content = model === undefined ? entry.content : canonicalModelHTML(model)
    size += content.length
    if (size > 20 * 1024 * 1024) throw new Error('Recovery documents exceed limits')
    return { documentId: entry.documentId, title: entry.title, content, ...(model ? { model: structuredClone(model) } : {}) }
  })
}

/** Fsynced snapshot transactions plus redundant checkpoints, not an undo-step log. */
export class RecoveryJournal {
  private snapshot: RecoverySnapshot = { sequence: 0, documents: [] }
  private writing: Promise<void> | undefined
  private pending: Array<{ documents: RecoveryDocument[]; serializedDocuments: string; edit?: RecoveryEditIdentity; bytes: number;
    waiters: Array<{ resolve: (sequence: number) => void; reject: (error: unknown) => void }> }> = []
  private pendingBytes = 0
  private editorOrdinals = new Map<string, { documentId: string; ordinal: number }>()
  private editFailure = false
  private editIds = new Set<string>()
  private ready = false
  private slots: string[]
  private blocked = false
  private mirrorNeeded = true
  private mirrorsNeedRepair = true
  private log: RecoveryLog

  constructor(private directory: string) {
    this.slots = [join(directory, 'document-recovery-0.json'), join(directory, 'document-recovery-1.json')]
    let files = 0
    let valid = 0
    for (const path of this.slots) {
      if (!existsSync(path)) continue
      files++
      try {
        const metadata = lstatSync(path)
        if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_BYTES) throw new Error('Unsafe recovery checkpoint')
        const raw = readFileSync(path)
        if (raw.byteLength > MAX_BYTES) throw new Error('Recovery file exceeds limits')
        const record = JSON.parse(raw.toString('utf8'))
        if (![1, 2].includes(record.version)) { this.blocked = true; continue }
        if (!Number.isSafeInteger(record.sequence) || record.sequence < 0 ||
            typeof record.checksum !== 'string' || createHash('sha256').update(JSON.stringify(record.documents)).digest('hex') !== record.checksum) {
          throw new Error('Recovery checksum mismatch')
        }
        const documents = validateRecoveryDocuments(record.documents)
        valid++
        if (record.sequence >= this.snapshot.sequence) this.snapshot = { sequence: record.sequence, documents }
      } catch { /* Try the other checkpoint; do not publish damaged records. */ }
    }
    this.log = new RecoveryLog(join(directory, 'document-recovery.transactions'), validateRecoveryDocuments)
    const latest = this.log.records[this.log.records.length - 1]
    if (latest && latest.sequence > this.snapshot.sequence) {
      this.snapshot = { sequence: latest.sequence, documents: validateRecoveryDocuments(latest.documents) }
    }
    if (files && !valid && !latest) this.blocked = true
    if (this.blocked) this.snapshot.warning = 'Recovery checkpoints are unreadable or use a newer format. Existing files will not be overwritten.'
    else if (valid < files) this.snapshot.warning = 'One recovery checkpoint was damaged; the usable copy was loaded.'
    if (this.log.warning) this.snapshot.warning = this.log.warning
  }

  getSnapshot(): RecoverySnapshot {
    return structuredClone({ ...this.snapshot, documents: this.blocked ? [] : this.snapshot.documents })
  }

  /** Paths and last-verified disk identities for authorized, scoped repair IPC. Read-only. */
  repairContext(): { directory: string; checkpoints: string[]; log: string; logIdentity?: ReturnType<RecoveryLog['diskIdentity']>; blocked: boolean } {
    return { directory: this.directory, checkpoints: [...this.slots], log: this.log.path, logIdentity: this.log.diskIdentity(), blocked: this.blocked || this.log.blocked }
  }

  /** Only startup acknowledgment unlocks writes, so an empty fresh editor cannot erase recovery. */
  acknowledge(sequence: number): void {
    if (this.blocked) throw new Error('Recovery is disabled until unreadable/newer checkpoint files are handled')
    if (this.log.blocked) throw new Error('Recovery is disabled until the damaged/unsupported transaction log is handled')
    if (sequence !== this.snapshot.sequence) throw new Error('Recovery snapshot changed before acknowledgment')
    this.ready = true
  }
  pause(): void { this.ready = false }
  async flush(): Promise<void> { while (this.writing) await this.writing }

  update(documents: unknown): Promise<void> {
    if (!this.ready) return Promise.resolve()
    return this.enqueue(validateRecoveryDocuments(documents)).then(() => undefined)
  }

  recordEdit(value: RecoveryEdit): Promise<number> {
    if (!this.ready) throw new Error('Recovery has not been acknowledged')
    if (this.editFailure) throw new Error('Recovery edit publication previously failed; restart or repair recovery before resuming')
    const { documents, ...edit } = value
    validateEditIdentity(edit)
    if (this.editIds.has(edit.id)) throw new Error('Recovery edit identity was already used')
    const previous = this.editorOrdinals.get(edit.editorId)
    if ((previous && previous.documentId !== edit.documentId) || edit.ordinal !== (previous?.ordinal ?? 0) + 1) {
      throw new Error('Recovery edit is replayed, missing or belongs to another document')
    }
    const captured = validateRecoveryDocuments(documents)
    if (!captured.some(doc => doc.documentId === edit.documentId && doc.model)) throw new Error('Recovery edit requires its canonical document')
    if (!previous && this.editorOrdinals.size >= 1024) throw new Error('Recovery editor capacity exceeded')
    const queued = this.enqueue(captured, { ...edit })
    if (this.editIds.size >= 4096) this.editIds.delete(this.editIds.values().next().value!)
    this.editIds.add(edit.id)
    this.editorOrdinals.set(edit.editorId, { documentId: edit.documentId, ordinal: edit.ordinal })
    return queued
  }

  private enqueue(documents: RecoveryDocument[], edit?: RecoveryEditIdentity): Promise<number> {
    const serializedDocuments = JSON.stringify(documents)
    const bytes = Buffer.byteLength(serializedDocuments)
    if (bytes > MAX_BYTES || this.pendingBytes + bytes > 64 * 1024 * 1024 || this.pending.length >= 128) {
      throw new Error('Recovery transaction backlog exceeds limits; save current work manually')
    }
    const promise = new Promise<number>((resolve, reject) => {
      const last = this.pending[this.pending.length - 1]
      if (!edit && last && !last.edit) {
        this.pendingBytes -= last.bytes
        last.documents = documents
        last.serializedDocuments = serializedDocuments
        last.bytes = bytes
        last.waiters.push({ resolve, reject })
      } else this.pending.push({ documents, serializedDocuments, edit, bytes, waiters: [{ resolve, reject }] })
      this.pendingBytes += bytes
    })
    this.startDrain()
    return promise
  }

  private startDrain(): void {
    if (this.writing || !this.pending.length) return
    this.writing = Promise.resolve().then(() => this.drain()).finally(() => {
      this.writing = undefined
      this.startDrain()
    })
    // Each caller receives its own failure; the housekeeping promise must not reject unobserved.
    void this.writing.catch(() => undefined)
  }
  private async drain(): Promise<void> {
    while (this.pending.length) {
      const job = this.pending.shift()!
      this.pendingBytes -= job.bytes
      const captured = job.documents
      const serializedDocuments = job.serializedDocuments
      try {
        if (this.blocked) throw new Error('A newer recovery format exists; checkpoint writes are disabled')
        if (!job.edit && !this.mirrorNeeded && serializedDocuments === JSON.stringify(this.snapshot.documents)) {
          job.waiters.forEach(waiter => waiter.resolve(this.snapshot.sequence))
          continue
        }
        const next = { version: captured.some(doc => doc.model) ? 2 : 1, sequence: this.snapshot.sequence + 1, documents: captured,
          checksum: createHash('sha256').update(serializedDocuments).digest('hex') }
        const serialized = `{"version":${next.version},"sequence":${next.sequence},"documents":${serializedDocuments},"checksum":"${next.checksum}"}`
        if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error('Recovery checkpoint exceeds limits')
        const removed = this.snapshot.documents.some(doc => !captured.some(nextDoc => nextDoc.documentId === doc.documentId))
        await withRecoveryStorageLock(this.repairContext().directory, async () => {
          const compact = removed || this.log.needsCompaction()
          await this.log.commit(next.sequence, captured, compact, job.edit, serializedDocuments)
          this.snapshot = { sequence: next.sequence, documents: captured }
          const publishCheckpoint = !job.edit || removed || compact || this.mirrorsNeedRepair || next.sequence % CHECKPOINT_EDIT_INTERVAL === 0
          this.mirrorNeeded = true
          if (publishCheckpoint) {
            await atomicWriteFile(this.slots[next.sequence % 2], serialized)
            // Mirror the current state so excluded/protected documents do not linger in the other slot.
            await atomicWriteFile(this.slots[(next.sequence + 1) % 2], serialized)
            this.mirrorNeeded = false
            this.mirrorsNeedRepair = false
          }
        })
        job.waiters.forEach(waiter => waiter.resolve(next.sequence))
      } catch (error) {
        if (job.edit || this.pending.some(queued => queued.edit)) this.editFailure = true
        job.waiters.forEach(waiter => waiter.reject(error))
        this.pending.splice(0).forEach(queued => queued.waiters.forEach(waiter => waiter.reject(error)))
        this.pendingBytes = 0
        throw error
      }
    }
  }
}
