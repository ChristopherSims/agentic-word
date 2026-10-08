import { randomUUID } from 'crypto'
import { canonicalModelHTML } from './canonical-model'

export interface EditorDocumentSnapshot {
  content: string
  model: Record<string, unknown>
}
interface ReadRequest {
  id: string
  documentId: string
  expiresAt: number
}

/** Main-owned bounded read requests. Replies cannot borrow another renderer or document. */
export class EditorDocumentTransport {
  private pending = new Map<string, {
    documentId: string
    rendererId: number
    resolve: (snapshot: EditorDocumentSnapshot | null) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  constructor(private rendererId: () => number | null, private send: (rendererId: number, request: ReadRequest) => void) {}

  readSnapshot(documentId: string, timeoutMs = 3000): Promise<EditorDocumentSnapshot | null> {
    if (typeof documentId !== 'string' || !documentId || documentId.length > 512 || this.pending.size >= 16) {
      return Promise.resolve(null)
    }
    const rendererId = this.rendererId()
    if (rendererId === null) return Promise.resolve(null)
    return new Promise(resolve => {
      const id = randomUUID()
      const duration = Math.max(1, Math.min(timeoutMs, 10000))
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve(null)
      }, duration)
      // Register before sending, including transports that reply synchronously.
      this.pending.set(id, { documentId, rendererId, resolve, timer })
      try {
        this.send(rendererId, { id, documentId, expiresAt: Date.now() + duration })
      } catch { this.finish(id, null) }
    })
  }

  resolve(rendererId: number, value: unknown): boolean {
    const reply = value as { id: string; documentId: string; snapshot?: EditorDocumentSnapshot }
    if (!reply || typeof reply.id !== 'string') return false
    const pending = this.pending.get(reply.id)
    if (!pending || pending.rendererId !== rendererId || pending.documentId !== reply.documentId) return false
    if (!reply.snapshot) { this.finish(reply.id, null); return true }
    try {
      if (typeof reply.snapshot.content !== 'string' || reply.snapshot.content.length > 2 * 1024 * 1024) throw new Error('Editor snapshot exceeds limits')
      canonicalModelHTML(reply.snapshot.model)
      this.finish(reply.id, structuredClone(reply.snapshot))
    } catch { this.finish(reply.id, null) }
    return true
  }

  dispose(): void {
    Array.from(this.pending.keys()).forEach(id => this.finish(id, null))
  }

  private finish(id: string, snapshot: EditorDocumentSnapshot | null): void {
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    clearTimeout(request.timer)
    request.resolve(snapshot)
  }
}
