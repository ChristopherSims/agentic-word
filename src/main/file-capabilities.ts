import { realpath, lstat } from 'fs/promises'
import { basename, dirname, extname, isAbsolute, join, normalize, resolve } from 'path'

type Permission = 'read' | 'write'
interface Grant { target: string; read: boolean; write: boolean }
const key = (path: string) => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path)

/** Main-owned, renderer-specific exact-file grants, never directory grants. */
export class FileCapabilities {
  private grants = new Map<number, Map<string, Grant>>()
  private validate(path: string): void {
    if (typeof path !== 'string' || !path || path.length > 32768 || path.includes('\0') || !isAbsolute(path)) {
      throw new Error('Expected an absolute file path')
    }
  }
  private async target(path: string): Promise<string> {
    this.validate(path)
    try { return await realpath(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return join(await realpath(dirname(path)), basename(path))
    }
  }
  async grant(rendererId: number, path: string, permissions: Permission[]): Promise<string> {
    const target = await this.target(path)
    const entries = this.grants.get(rendererId) || new Map<string, Grant>()
    const existing = entries.get(key(resolve(path)))
    const prior = existing && key(existing.target) === key(target) ? existing : undefined
    const grant = {
      target, read: permissions.includes('read') || !!prior?.read,
      write: permissions.includes('write') || !!prior?.write
    }
    entries.set(key(resolve(path)), grant)
    entries.set(key(target), grant)
    this.grants.set(rendererId, entries)
    return target
  }
  async assert(rendererId: number, path: string, permission: Permission): Promise<string> {
    this.validate(path)
    const grant = this.grants.get(rendererId)?.get(key(resolve(path)))
    if (!grant?.[permission]) throw new Error('File access denied: choose this file through an application dialog first')
    const target = await this.target(path)
    if (key(target) !== key(grant.target)) throw new Error('File access denied: selected path changed its destination')
    return target
  }
  async storyboard(rendererId: number, documentPath: string, permission: Permission): Promise<string> {
    const target = await this.assert(rendererId, documentPath, permission)
    const sibling = `${target.slice(0, target.length - extname(target).length)}.storyboard.md`
    try {
      if ((await lstat(sibling)).isSymbolicLink()) throw new Error('Storyboard symlinks are not permitted')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (key(await this.target(sibling)) !== key(sibling)) throw new Error('Storyboard destination changed')
    const parentGrant = this.grants.get(rendererId)?.get(key(target))
    await this.grant(rendererId, sibling, parentGrant?.write ? ['read', 'write'] : ['read'])
    return sibling
  }
  revoke(rendererId: number): void { this.grants.delete(rendererId) }
}
