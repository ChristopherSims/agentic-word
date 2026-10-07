import { join } from 'path'
import { readFileSync, existsSync, lstatSync } from 'fs'
import { createHash } from 'crypto'
import { atomicWriteFile } from './atomic-file'
import type { RecoveryDocument, RecoverySnapshot } from '../shared/document-recovery'

const MAX_BYTES = 24 * 1024 * 1024
function validate(value: unknown): RecoveryDocument[] {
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
    size += entry.content.length
    if (size > 20 * 1024 * 1024) throw new Error('Recovery documents exceed limits')
    return { documentId: entry.documentId, title: entry.title, content: entry.content }
  })
}

/** Redundant fsynced checkpoints, not an undo log or a filesystem-wide transaction. */
export class RecoveryJournal {
  private snapshot: RecoverySnapshot = { sequence: 0, documents: [] }
  private writing: Promise<void> | undefined
  private pending: RecoveryDocument[] | undefined
  private ready = false
  private slots: string[]
  private blocked = false
  private mirrorNeeded = true

  constructor(directory: string) {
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
        if (record.version !== 1) { this.blocked = true; continue }
        if (!Number.isSafeInteger(record.sequence) || record.sequence < 0 ||
            typeof record.checksum !== 'string' || createHash('sha256').update(JSON.stringify(record.documents)).digest('hex') !== record.checksum) {
          throw new Error('Recovery checksum mismatch')
        }
        const documents = validate(record.documents)
        valid++
        if (record.sequence >= this.snapshot.sequence) this.snapshot = { sequence: record.sequence, documents }
      } catch { /* Try the other checkpoint; do not publish damaged records. */ }
    }
    if (files && !valid) this.blocked = true
    if (this.blocked) this.snapshot.warning = 'Recovery checkpoints are unreadable or use a newer format. Existing files will not be overwritten.'
    else if (valid < files) this.snapshot.warning = 'One recovery checkpoint was damaged; the usable copy was loaded.'
  }

  getSnapshot(): RecoverySnapshot {
    return structuredClone({ ...this.snapshot, documents: this.blocked ? [] : this.snapshot.documents })
  }

  /** Only startup acknowledgment unlocks writes, so an empty fresh editor cannot erase recovery. */
  acknowledge(sequence: number): void {
    if (this.blocked) throw new Error('Recovery is disabled until unreadable/newer checkpoint files are handled')
    if (sequence !== this.snapshot.sequence) throw new Error('Recovery snapshot changed before acknowledgment')
    this.ready = true
  }
  pause(): void { this.ready = false }
  async flush(): Promise<void> { await this.writing }

  update(documents: unknown): Promise<void> {
    if (!this.ready) return Promise.resolve()
    this.pending = validate(documents)
    if (this.writing) return this.writing
    this.writing = this.drain().finally(() => { this.writing = undefined })
    return this.writing
  }

  private async drain(): Promise<void> {
    while (this.pending) {
      const captured = this.pending
      this.pending = undefined
      if (this.blocked) throw new Error('A newer recovery format exists; checkpoint writes are disabled')
      const serializedDocuments = JSON.stringify(captured)
      if (!this.mirrorNeeded && serializedDocuments === JSON.stringify(this.snapshot.documents)) continue
      const next = { version: 1, sequence: this.snapshot.sequence + 1, documents: captured,
        checksum: createHash('sha256').update(serializedDocuments).digest('hex') }
      const serialized = JSON.stringify(next)
      if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error('Recovery checkpoint exceeds limits')
      await atomicWriteFile(this.slots[next.sequence % 2], serialized)
      this.snapshot = { sequence: next.sequence, documents: captured }
      this.mirrorNeeded = true
      // Mirror the current state so excluded/protected documents do not linger in the other slot.
      await atomicWriteFile(this.slots[(next.sequence + 1) % 2], serialized)
      this.mirrorNeeded = false
    }
  }
}
