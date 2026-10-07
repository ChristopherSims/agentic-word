import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const root = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({ app: { getPath: () => root.path } }))

describe('sharing-link validation', () => {
  it('uses stored policy, hashes passwords, and consumes successful accesses', async () => {
    root.path = mkdtempSync(join(tmpdir(), 'lexicon-sharing-'))
    const { accessControlService: service } = await import('../../src/main/access-control-service')
    const link = service.createSharingLink('doc', 'view', 'owner', { maxAccesses: 1, password: 'test password' })
    expect(link.token).toMatch(/^[a-f0-9]{64}$/)
    expect(readFileSync(join(root.path, 'access-control.json'), 'utf8')).not.toContain('test password')
    expect(link.passwordHash).toBeUndefined()
    expect(service.validateSharingLink(link, 'wrong').isValid).toBe(false)
    expect(service.validateSharingLink({ ...link, maxAccesses: undefined }, 'test password').isValid).toBe(true)
    expect(service.validateSharingLink({ ...link, accessCount: 0 }, 'test password').isValid).toBe(false)
    service.revokeSharingLink('doc', link.id)
    expect(service.validateSharingLink(link, 'test password').isValid).toBe(false)
    expect(() => service.createSharingLink('doc', 'view', 'owner', { maxAccesses: 0 })).toThrow('positive')
  })
})
