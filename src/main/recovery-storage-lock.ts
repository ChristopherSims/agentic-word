import { open, unlink } from 'fs/promises'
import { join } from 'path'

/** Uses the repair lease for the entire checkpoint publication, not just log append. */
export async function withRecoveryStorageLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const path = join(directory, 'document-recovery.repair.lock')
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    await file.sync()
    return await operation()
  } finally {
    await file.close()
    // Preserve a cleanup failure as a blocked future lease, without claiming a committed write rolled back.
    try { await unlink(path) } catch { /* Existing lock must be handled explicitly. */ }
  }
}
