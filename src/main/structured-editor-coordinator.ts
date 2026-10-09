import { randomUUID } from 'crypto'
import { canonicalModelHTML, canonicalModelJSON } from './canonical-model'
import { applyStructuredEdits, type CanonicalNode } from '../shared/structured-backend-tools'
import { identityNodeTypes } from '../shared/block-identities'
import { hashDocumentContent } from '../shared/document-hash'
import { RunActionLog } from './run-action-log'
import { EditReceipts, type EditReceipt } from './edit-receipts'
import type { EditorDocumentSnapshot } from './editor-document-transport'

export class StructuredEditorCoordinator {
  private receipts = new EditReceipts()
  private pending = new Set<string>()
  private activeDocuments = new Set<string>()
  private generation = 0
  private log = new RunActionLog()

  constructor(
    private read: (documentId: string) => Promise<EditorDocumentSnapshot | null>,
    private review: (operation: Record<string, unknown>) => void,
    private cancel: (requestId: string) => void
  ) {}

  resolve(id: string, receipt: EditReceipt): boolean {
    return this.pending.has(id) && this.receipts.resolve(id, receipt)
  }
  coverage(runId: string, documentId: string) {
    const result = this.log.coverage(runId)
    if (result.documentId !== documentId) throw new Error('Action log document scope mismatch')
    return result
  }
  dispose(): void {
    this.generation++
    Array.from(this.pending).forEach(id => {
      this.receipts.resolve(id, { status: 'failed', error: 'Editor session closed' })
      this.cancel(id)
    })
  }
  async apply(documentId: string, request: unknown, signal?: AbortSignal) {
    const serialized = JSON.stringify(request)
    if (this.activeDocuments.size >= 32 || this.activeDocuments.has(documentId) || !serialized || serialized.length > 2 * 1024 * 1024) throw new Error('Structured edit capacity exceeded')
    this.activeDocuments.add(documentId)
    try { return await this.applyReserved(documentId, request, this.generation, signal) }
    finally { this.activeDocuments.delete(documentId) }
  }

  /**
   * Review a FULL prepared canonical target model through the same native
   * review queue as structured edits. Internal main producers only (the
   * prepared-mutation pipeline): the target carries stable identities and
   * exact hashes from the domain preparation adapters and is never rekeyed or
   * normalized here — the editor must adopt it verbatim, and the live
   * after-model receipt must match `target.modelHash` exactly or the result
   * fails. Existing `apply` semantics are untouched.
   */
  async applyPreparedCanonical(documentId: string, target: {
    model: Record<string, unknown>
    /** sha256 of `JSON.stringify(target.model)`; recomputed and enforced. */
    modelHash: string
    /** sha256 of the exact accepted baseline model the target was prepared against. */
    baseModelHash: string
  }, signal?: AbortSignal) {
    const serialized = JSON.stringify(target?.model)
    if (this.activeDocuments.size >= 32 || this.activeDocuments.has(documentId) || !serialized ||
        serialized.length > 2 * 1024 * 1024) throw new Error('Structured edit capacity exceeded')
    if (hashDocumentContent(serialized) !== target.modelHash) throw new Error('Prepared canonical target hash mismatch')
    canonicalModelHTML(target.model) // schema validation before any review
    if (target.modelHash === target.baseModelHash) return { status: 'rejected' as const, error: 'Prepared canonical target made no change' }
    this.activeDocuments.add(documentId)
    const generation = this.generation
    try {
      const snapshot = await this.read(documentId)
      if (generation !== this.generation || signal?.aborted) throw new Error('Structured edit run was cancelled')
      if (!snapshot) throw new Error('Canonical editor unavailable')
      const baseHash = hashDocumentContent(JSON.stringify(snapshot.model))
      if (baseHash !== target.baseModelHash) return { status: 'stale' as const, error: 'Prepared canonical baseline no longer matches the editor' }
      const runId = randomUUID()
      this.log.beginRun(runId, { documentId, snapshotHash: baseHash })
      const receipt = this.receipts.create()
      this.pending.add(receipt.id)
      const abort = () => {
        this.receipts.resolve(receipt.id, { status: 'rejected', error: 'Prepared canonical review cancelled' })
        this.cancel(receipt.id)
      }
      signal?.addEventListener('abort', abort, { once: true })
      try {
        if (signal?.aborted) { abort(); return { status: 'cancelled' as const, runId } }
        this.review({ type: 'canonical', model: target.model, baseModelHash: baseHash, baseContent: snapshot.content,
          documentId, requestId: receipt.id, expiresAt: receipt.expiresAt })
        const applied = await receipt.result
        this.cancel(receipt.id)
        const after = applied.status === 'applied' ? await this.read(documentId) : null
        const valid = applied.status !== 'applied' ||
          (after && hashDocumentContent(after.content) === applied.snapshotHash &&
            hashDocumentContent(JSON.stringify(after.model)) === target.modelHash)
        const status = valid ? applied.status : 'failed'
        const resultHash = status === 'applied' && after ? hashDocumentContent(JSON.stringify(after.model)) : undefined
        this.log.record(runId, { tool: 'ooxml_prepared_mutation', status, baseHash, resultHash,
          targets: [], error: valid ? applied.error : 'Editor receipt did not match the prepared canonical target' })
        return { status, runId, modelHash: resultHash, error: valid ? applied.error : 'Editor receipt mismatch' }
      } catch (error) {
        this.receipts.resolve(receipt.id, { status: 'failed' })
        this.cancel(receipt.id)
        this.log.record(runId, { tool: 'ooxml_prepared_mutation', status: 'failed', baseHash, error: (error as Error).message })
        throw error
      } finally {
        signal?.removeEventListener('abort', abort)
        this.pending.delete(receipt.id)
        this.log.endRun(runId)
      }
    } finally {
      this.activeDocuments.delete(documentId)
    }
  }
  private async applyReserved(documentId: string, request: unknown, generation: number, signal?: AbortSignal) {
    const snapshot = await this.read(documentId)
    if (generation !== this.generation || signal?.aborted) throw new Error('Structured edit run was cancelled')
    if (!snapshot) throw new Error('Canonical editor unavailable')
    const baseHash = hashDocumentContent(JSON.stringify(snapshot.model))
    const result = applyStructuredEdits(snapshot.model, request, {
      hashModel: model => hashDocumentContent(JSON.stringify(model)),
      validateModel: model => { canonicalModelHTML(model as Record<string, unknown>) }
    })
    if (result.status !== 'applied' || !result.model) return { ...result, status: result.status }
    const targets = Array.from(new Set(((request as { ops: Array<{ target: { blockId: string } }> }).ops)
      .map(op => op.target.blockId)))
    if (result.modelHash === baseHash) return { status: 'rejected', error: 'Structured edit made no change' }
    const assignIds = (node: CanonicalNode): void => {
      if (identityNodeTypes.includes(node.type) && !node.attrs?.blockId) node.attrs = { ...node.attrs, blockId: randomUUID() }
      node.content?.forEach(assignIds)
    }
    assignIds(result.model)
    result.model = canonicalModelJSON(result.model as unknown as Record<string, unknown>) as unknown as CanonicalNode
    result.modelHash = hashDocumentContent(JSON.stringify(result.model))
    const runId = randomUUID()
    this.log.beginRun(runId, { documentId, snapshotHash: baseHash })
    const receipt = this.receipts.create()
    this.pending.add(receipt.id)
    const abort = () => {
      this.receipts.resolve(receipt.id, { status: 'rejected', error: 'Structured edit run cancelled' })
      this.cancel(receipt.id)
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) { abort(); return { status: 'cancelled', runId } }
      this.review({ type: 'canonical', model: result.model, baseModelHash: baseHash, baseContent: snapshot.content,
        documentId, requestId: receipt.id, expiresAt: receipt.expiresAt })
      const applied = await receipt.result
      this.cancel(receipt.id)
      const after = applied.status === 'applied' ? await this.read(documentId) : null
      const valid = applied.status !== 'applied' ||
        (after && hashDocumentContent(after.content) === applied.snapshotHash &&
          hashDocumentContent(JSON.stringify(after.model)) === result.modelHash)
      const status = valid ? applied.status : 'failed'
      const resultHash = status === 'applied' && after ? hashDocumentContent(JSON.stringify(after.model)) : undefined
      this.log.record(runId, { tool: 'structured_document_edit', status, baseHash, resultHash, targets,
        error: valid ? applied.error : 'Editor receipt did not match the canonical snapshot' })
      return { status, runId, modelHash: resultHash, error: valid ? applied.error : 'Editor receipt mismatch' }
    } catch (error) {
      this.receipts.resolve(receipt.id, { status: 'failed' })
      this.cancel(receipt.id)
      this.log.record(runId, { tool: 'structured_document_edit', status: 'failed', baseHash, error: (error as Error).message })
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
      this.pending.delete(receipt.id)
      this.log.endRun(runId)
    }
  }
}
