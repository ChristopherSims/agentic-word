/**
 * Durable two-phase records for applying a committed VCS result to a live editor.
 *
 * An application is never considered successful when the backend publishes a
 * commit. It is `prepared` (durably recorded, bound to a document, an
 * operation, the published revision and the exact before-hash) until the
 * editor acknowledges the applied content with the exact after-hash
 * (`applied`) or rejects it (`aborted`). A crash between the phases leaves a
 * `prepared` record, which the next start surfaces as `interrupted` for
 * explicit restart handling.
 */

export type VcsApplicationStatus = 'prepared' | 'applied' | 'aborted' | 'interrupted'

export interface VcsApplicationRecord {
  id: string
  /** Stable document identity the application is bound to. */
  documentId: string
  /** Callers reuse an operation identity to make a retried prepare idempotent. */
  operationId: string
  /** Published history revision (`epoch:revision`) captured at prepare time. */
  revision: string
  /** SHA-256 of the editor content the application started from (may be unsaved). */
  baseContentHash: string
  /**
   * For backend-computed mutations (revert/merge/cherry-pick): the commit whose
   * content is being applied. Captured and verified at prepare time.
   */
  sourceCommitId?: string
  /** SHA-256 of the source commit content, authoritatively captured at prepare time. */
  sourceContentHash?: string
  /** SHA-256 of the editor content after application; set only on acknowledgment. */
  afterContentHash?: string
  status: VcsApplicationStatus
  /** Bounded human-readable description of the applied operation. */
  summary?: string
  createdAt: number
  resolvedAt?: number
  abortReason?: string
}

export interface VcsApplicationPrepare {
  documentId: string
  operationId: string
  baseContentHash: string
  /** Repeatable-read revision the caller observed; must still be published. */
  expectedRevision: string
  /** Backend mutation flows: bind the application to the exact commit being applied. */
  sourceCommitId?: string
  summary?: string
}

export interface VcsApplicationSnapshot {
  /** Records awaiting an editor receipt. */
  pending: VcsApplicationRecord[]
  /** Records left prepared by an interrupted run, awaiting restart handling. */
  interrupted: VcsApplicationRecord[]
  /** Bounded tail of resolved (applied/aborted) records, newest first. */
  recent: VcsApplicationRecord[]
  /** Set when the journal file is unreadable and writes are refused. */
  warning?: string
}

export const VCS_APPLICATION_HASH_PATTERN = /^[0-9a-f]{64}$/

export function isVcsContentHash(value: unknown): value is string {
  return typeof value === 'string' && VCS_APPLICATION_HASH_PATTERN.test(value)
}
