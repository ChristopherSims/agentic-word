import { createHash } from 'crypto'
import { existsSync, lstatSync, readFileSync } from 'fs'
import { lstat, open, readFile, unlink } from 'fs/promises'
import { atomicWriteFile } from './atomic-file'
import type { RecoveryDocument, RecoveryEditIdentity, RecoveryFileIdentity } from '../shared/document-recovery'

const LIMIT = 64 * 1024 * 1024
export interface RecoveryTransaction {
  version: 1 | 2
  sequence: number
  previous: string | null
  documents: RecoveryDocument[]
  checksum: string
  edit?: RecoveryEditIdentity
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Complete newline frames are committed only after fsync. Damaged tails stay read-only. */
export class RecoveryLog {
  readonly records: RecoveryTransaction[] = []
  private diskDigest: string | null = null
  private bytes = 0
  blocked = false
  warning?: string

  constructor(readonly path: string, validate: (value: unknown) => RecoveryDocument[]) {
    if (!existsSync(path)) return
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) throw new Error('Unsafe recovery log')
      const raw = readFileSync(path)
      this.bytes = raw.byteLength
      this.diskDigest = createHash('sha256').update(raw).digest('hex')
      const lines = raw.toString('utf8').split('\n')
      const tail = lines.pop()
      for (const line of lines) {
        const record = JSON.parse(line) as RecoveryTransaction
        if (!record || Object.keys(record).some(key => !['version', 'sequence', 'previous', 'documents', 'checksum', 'edit'].includes(key))) {
          throw new Error('Unknown recovery transaction fields')
        }
        if (![1, 2].includes(record.version) || (record.version === 1 && record.edit !== undefined)) throw new Error('Unsupported recovery transaction version')
        if (record.version === 2) validateEditIdentity(record.edit)
        const { checksum, ...body } = record
        const prior = this.records[this.records.length - 1]
        if (!Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
            (prior && record.sequence !== prior.sequence + 1) ||
            record.previous !== (prior?.checksum ?? null) || checksum !== digest(body)) {
          throw new Error('Recovery transaction chain mismatch')
        }
        validate(record.documents)
        this.records.push(record)
      }
      if (tail !== '') throw new Error('Incomplete recovery transaction')
    } catch {
      this.blocked = true
      this.warning = 'Recovery transaction log is damaged or unsupported. Existing bytes will not be overwritten.'
    }
  }
  needsCompaction(): boolean { return this.bytes > 32 * 1024 * 1024 || this.records.length >= 128 }

  /** Exact identity of the bytes this instance last verified on disk, for authorized repair CAS. */
  diskIdentity(): RecoveryFileIdentity | undefined {
    if (this.diskDigest === null) return undefined
    return { path: this.path, size: this.bytes, sha256: this.diskDigest }
  }

  async commit(sequence: number, documents: RecoveryDocument[], compact = false, edit?: RecoveryEditIdentity,
    serializedDocuments = JSON.stringify(documents)): Promise<void> {
    if (this.blocked) throw new Error(this.warning || 'Recovery transaction publication is disabled')
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('Invalid recovery transaction sequence')
    const prior = this.records[this.records.length - 1]
    if (prior && sequence <= prior.sequence) throw new Error('Recovery transaction sequence must advance')
    if (prior && sequence !== prior.sequence + 1) compact = true
    const lock = await open(`${this.path}.lock`, 'wx', 0o600)
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
      await lock.sync()
      // Retain the verified hash state so a successful append needs no second full-file read or hash.
      let diskHash = createHash('sha256')
      let current: Buffer | undefined
      try {
        const stat = await lstat(this.path)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) throw new Error('Unsafe recovery log')
        current = await readFile(this.path)
        if (current.byteLength > LIMIT) throw new Error('Recovery transaction log exceeds limits')
        diskHash.update(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (current) {
        if (diskHash.copy().digest('hex') !== this.diskDigest) throw new Error('Recovery transaction log changed in another process')
      } else if (this.diskDigest !== null) throw new Error('Recovery transaction log disappeared')
      const previous = compact ? null : this.records[this.records.length - 1]?.checksum ?? null
      const body = { version: edit ? 2 as const : 1 as const, sequence, previous, documents, ...(edit ? { edit } : {}) }
      const serializedBody = `{"version":${body.version},"sequence":${sequence},"previous":${JSON.stringify(previous)},"documents":${serializedDocuments}${edit ? `,"edit":${JSON.stringify(edit)}` : ''}}`
      const record = { ...body, checksum: createHash('sha256').update(serializedBody).digest('hex') }
      const frame = `${serializedBody.slice(0, -1)},"checksum":"${record.checksum}"}\n`
      const size = Buffer.byteLength(frame)
      if (size > LIMIT || (!compact && this.bytes + size > LIMIT)) throw new Error('Recovery transaction log exceeds limits')
      if (compact) {
        await atomicWriteFile(this.path, frame)
        diskHash = createHash('sha256').update(frame)
      } else {
        const file = await open(this.path, 'a', 0o600)
        try { await file.writeFile(frame); await file.sync() } finally { await file.close() }
        diskHash.update(frame)
      }
      this.diskDigest = diskHash.digest('hex')
      this.bytes = compact ? size : this.bytes + size
      if (compact) this.records.length = 0
      this.records.push(record)
    } catch (error) {
      // An uncertain append must never be followed by another append in this instance.
      this.blocked = true
      this.warning = 'Recovery transaction publication failed; preserved files must be reloaded or repaired before retrying.'
      throw error
    } finally {
      await lock.close()
      try { await unlink(`${this.path}.lock`) } catch {
        // A durable transaction must not look rolled back because lock cleanup failed.
        this.blocked = true
        this.warning = 'Recovery writer lock cleanup failed; further publication is disabled.'
      }
    }
  }
}

/**
 * Read-only tolerant scan used by repair diagnosis. Returns the count of complete,
 * correctly chained frames and the byte length of that valid prefix; never writes.
 */
export function inspectTransactionLog(path: string): {
  status: 'valid' | 'damaged' | 'missing' | 'unsafe'
  identity?: RecoveryFileIdentity
  validFrames: number
  retainedBytes: number
} {
  if (!existsSync(path)) return { status: 'missing', validFrames: 0, retainedBytes: 0 }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIMIT) return { status: 'unsafe', validFrames: 0, retainedBytes: 0 }
  const raw = readFileSync(path)
  const identity = { path, size: raw.byteLength, sha256: createHash('sha256').update(raw).digest('hex') }
  let validFrames = 0
  let retainedBytes = 0
  let previous: string | null = null
  let priorSequence = 0
  let damaged = false
  for (const line of raw.toString('utf8').split('\n')) {
    if (line === '') continue
    const frameBytes = Buffer.byteLength(line) + 1
    try {
      const record = JSON.parse(line) as RecoveryTransaction
      if (!record || Object.keys(record).some(key => !['version', 'sequence', 'previous', 'documents', 'checksum', 'edit'].includes(key))) {
        throw new Error('Unknown recovery transaction fields')
      }
      if (![1, 2].includes(record.version) || (record.version === 1 && record.edit !== undefined)) throw new Error('Unsupported version')
      if (record.version === 2) validateEditIdentity(record.edit)
      const { checksum, ...body } = record
      if (!Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
          (validFrames > 0 && record.sequence !== priorSequence + 1) ||
          record.previous !== previous || checksum !== digest(body)) {
        throw new Error('Recovery transaction chain mismatch')
      }
      validFrames++
      retainedBytes += frameBytes
      previous = checksum
      priorSequence = record.sequence
    } catch {
      damaged = true
      break
    }
  }
  if (!damaged && raw.byteLength > 0 && raw[raw.byteLength - 1] !== 0x0a) damaged = true
  return { status: damaged ? 'damaged' : 'valid', identity, validFrames, retainedBytes }
}

export function validateEditIdentity(value: unknown): asserts value is RecoveryEditIdentity {
  const edit = value as RecoveryEditIdentity
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!edit || !uuid.test(edit.id) || !uuid.test(edit.editorId) ||
      typeof edit.documentId !== 'string' || !edit.documentId || edit.documentId.length > 256 ||
      !Number.isSafeInteger(edit.ordinal) || edit.ordinal < 1 ||
      Object.keys(edit).some(key => !['id', 'editorId', 'documentId', 'ordinal'].includes(key))) {
    throw new Error('Invalid recovery edit identity')
  }
}
