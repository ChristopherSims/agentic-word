export interface RecoveryDocument {
  documentId: string
  title: string
  content: string
  model?: Record<string, unknown>
}
export interface RecoverySnapshot {
  sequence: number
  documents: RecoveryDocument[]
  warning?: string
}
export interface RecoveryEditIdentity {
  id: string
  editorId: string
  documentId: string
  ordinal: number
}
export interface RecoveryEdit extends RecoveryEditIdentity {
  documents: RecoveryDocument[]
}

/** Size + SHA-256 of an exact on-disk file, required before any repair may touch it. */
export interface RecoveryFileIdentity {
  path: string
  size: number
  sha256: string
}

export type RecoveryCheckpointStatus = 'valid' | 'damaged' | 'unsupported' | 'missing' | 'unsafe'
export type RecoveryLogStatus = 'valid' | 'damaged' | 'missing' | 'unsafe'
export type RecoveryState =
  | 'empty'
  | 'healthy'
  | 'damaged-checkpoint'
  | 'unsupported-checkpoint'
  | 'damaged-log'
  | 'stale-lock'
  | 'unsafe'

/** Read-only diagnosis of a recovery directory. Never modifies bytes. */
export interface RecoveryDiagnosis {
  state: RecoveryState
  checkpoints: Array<{ slot: 0 | 1; path: string; status: RecoveryCheckpointStatus; identity?: RecoveryFileIdentity; sequence?: number }>
  log: { path: string; status: RecoveryLogStatus; identity?: RecoveryFileIdentity; validFrames: number; retainedBytes: number }
  lock?: { path: string; identity: RecoveryFileIdentity; metadata?: { pid?: number; startedAt?: number } }
  orphanTemporaries: string[]
  warning?: string
}

/**
 * Explicit, individually authorized repair operations. `expected` must match the
 * current on-disk identity or the repair refuses to write (compare-and-swap);
 * `quarantine-all` must name the exact inspected identity of every recovery file
 * currently present. Original bytes are always quarantined, hash-verified and
 * re-checked against the supplied identity immediately before any alteration.
 * Locks are never removed automatically; `remove-lock` additionally requires a
 * verifiably dead owner process.
 */
export type RecoveryRepairAction =
  | { kind: 'truncate-log'; expected: RecoveryFileIdentity; authorize: true }
  | { kind: 'discard-checkpoint'; slot: 0 | 1; expected: RecoveryFileIdentity; authorize: true }
  | { kind: 'remove-lock'; expected: RecoveryFileIdentity; authorize: true }
  | { kind: 'quarantine-all'; expected: RecoveryFileIdentity[]; authorize: true }

export interface RecoveryRepairResult {
  action: RecoveryRepairAction['kind']
  applied: boolean
  quarantine?: string
  reason?: string
}
