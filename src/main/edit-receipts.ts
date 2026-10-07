import { randomUUID } from 'crypto'

export interface EditReceipt {
  status: 'applied' | 'rejected' | 'stale' | 'failed'
  error?: string
  affected?: number
  snapshotHash?: string
}

export class EditReceipts {
  private pending = new Map<string, { resolve: (receipt: EditReceipt) => void; timer: ReturnType<typeof setTimeout> }>()
  create(timeoutMs = 120000): { id: string; expiresAt: number; result: Promise<EditReceipt> } {
    const id = randomUUID()
    const result = new Promise<EditReceipt>((resolve) => {
      const timer = setTimeout(() => this.resolve(id, { status: 'failed', error: 'Editor approval/application timed out' }), timeoutMs)
      this.pending.set(id, { resolve, timer })
    })
    return { id, expiresAt: Date.now() + timeoutMs, result }
  }
  resolve(id: string, receipt: EditReceipt): boolean {
    const pending = this.pending.get(id)
    if (!pending) return false
    if (!receipt || !['applied', 'rejected', 'stale', 'failed'].includes(receipt.status)) return false
    clearTimeout(pending.timer)
    this.pending.delete(id)
    pending.resolve(receipt)
    return true
  }
}
