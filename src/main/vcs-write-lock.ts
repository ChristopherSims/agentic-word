import { open, unlink } from 'fs/promises'

/** Cooperating writers fail closed; a crash leaves the lock for explicit recovery. */
export async function withVcsWriteLock<T>(path: string, operation: () => Promise<T>, label = 'VCS'): Promise<T> {
  let handle
  try {
    handle = await open(path, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${label} writer lock is held; another writer or interrupted publication requires recovery`)
    throw error
  }
  try {
    await handle.writeFile(JSON.stringify({ version: 1, pid: process.pid }))
    await handle.sync()
    return await operation()
  } finally {
    // Cleanup must not turn a committed publication into an apparent rollback.
    try {
      await handle.close()
      await unlink(path)
    } catch {
      console.error('VCS writer lock cleanup failed; explicit recovery may be required')
    }
  }
}
