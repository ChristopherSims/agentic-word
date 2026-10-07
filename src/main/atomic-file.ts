import { mkdir, open, rename, unlink, link } from 'fs/promises'
import { dirname } from 'path'
import { randomUUID } from 'crypto'
import { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'fs'

/** Write and fsync a sibling temporary file before replacing the destination. */
export async function atomicWriteFile(path: string, content: string | Buffer, exclusive = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (exclusive) await link(temporary, path)
    else await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export function atomicWriteFileSync(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const handle = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(handle, content); fsyncSync(handle) } finally { closeSync(handle) }
    renameSync(temporary, path)
  } finally {
    try { unlinkSync(temporary) } catch { /* already renamed or never created */ }
  }
}
