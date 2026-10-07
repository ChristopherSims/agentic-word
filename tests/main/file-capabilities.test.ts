import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, symlink, unlink } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { FileCapabilities } from '../../src/main/file-capabilities'

describe('renderer exact-file capabilities', () => {
  it('denies unselected files, other renderers and writes on read-only grants', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-capabilities-'))
    const selected = join(root, 'document.html')
    await writeFile(selected, '<p>selected</p>')
    const capabilities = new FileCapabilities()
    await capabilities.grant(1, selected, ['read'])
    expect(await capabilities.assert(1, selected, 'read')).toBe(selected)
    await expect(capabilities.assert(1, selected, 'write')).rejects.toThrow('denied')
    await expect(capabilities.assert(2, selected, 'read')).rejects.toThrow('denied')
    await expect(capabilities.assert(1, join(root, 'secret.txt'), 'read')).rejects.toThrow('denied')
    await capabilities.grant(1, selected, ['write'])
    expect(await capabilities.assert(1, selected, 'write')).toBe(selected)
    capabilities.revoke(1)
    await expect(capabilities.assert(1, selected, 'read')).rejects.toThrow('denied')
  })
  it('authorizes a selected new file, not siblings or relative paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-capabilities-'))
    const path = join(root, 'new.html')
    const capabilities = new FileCapabilities()
    await capabilities.grant(1, path, ['write'])
    expect(await capabilities.assert(1, path, 'write')).toBe(path)
    await expect(capabilities.assert(1, join(root, 'other.html'), 'write')).rejects.toThrow('denied')
    await expect(capabilities.assert(1, 'new.html', 'write')).rejects.toThrow('absolute')
    expect(await capabilities.storyboard(1, path, 'write')).toBe(join(root, 'new.storyboard.md'))
    const extensionless = join(root, 'document')
    await capabilities.grant(1, extensionless, ['write'])
    expect(await capabilities.storyboard(1, extensionless, 'write')).toBe(`${extensionless}.storyboard.md`)
  })
  it('refuses a selected symlink whose destination changes', async ({ skip }) => {
    const root = await mkdtemp(join(tmpdir(), 'lexicon-capabilities-'))
    const original = join(root, 'original.html')
    const secret = join(root, 'secret.html')
    const link = join(root, 'selected.html')
    await writeFile(original, 'original')
    await writeFile(secret, 'secret')
    try { await symlink(original, link, 'file') } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code || '')) { skip(); return }
      throw error
    }
    const capabilities = new FileCapabilities()
    await capabilities.grant(1, link, ['read', 'write'])
    await unlink(link)
    await symlink(secret, link, 'file')
    await expect(capabilities.assert(1, link, 'read')).rejects.toThrow('destination')
  })
})
