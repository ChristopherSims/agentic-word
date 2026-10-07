import { describe, expect, it, vi, afterEach } from 'vitest'
import { toolPermission } from '../../src/shared/tool-policy'
import { isPublicAddress } from '../../src/main/public-web-fetch'
import { safeIdentifier, containedPath } from '../../src/main/safe-path'
import { EditReceipts } from '../../src/main/edit-receipts'

afterEach(() => vi.useRealTimers())
describe('review security boundaries', () => {
  it('classifies every uncovered mutation and fails closed for extension tools', () => {
    expect(toolPermission('document_insert')).toBe('write')
    expect(toolPermission('document_find_and_format')).toBe('edit')
    expect(toolPermission('edit_tiptap_document')).toBe('edit')
    expect(toolPermission('vcs_revert')).toBe('revert')
    expect(toolPermission('plugin_custom_mutation')).toBe('edit')
    expect(toolPermission('document_read')).toBeNull()
  })
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd00::1', 'fe80::1', '2001:db8::1'])('blocks nonpublic address %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false)
  })
  it('permits public addresses and rejects storage traversal', () => {
    expect(isPublicAddress('8.8.8.8')).toBe(true)
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true)
    expect(() => safeIdentifier('../../secret')).toThrow()
    expect(() => containedPath('G:\\root', '..\\secret.js')).toThrow()
    expect(() => containedPath('G:\\root', 'G:\\secret.js')).toThrow()
  })
  it('waits for a matching receipt and never resolves unrelated requests', async () => {
    const registry = new EditReceipts()
    const first = registry.create()
    const second = registry.create()
    expect(registry.resolve('missing', { status: 'applied' })).toBe(false)
    registry.resolve(second.id, { status: 'rejected' })
    registry.resolve(first.id, { status: 'applied', affected: 2 })
    expect(await first.result).toEqual({ status: 'applied', affected: 2 })
    expect(await second.result).toEqual({ status: 'rejected' })
    expect(registry.resolve(first.id, { status: 'applied' })).toBe(false)
  })
  it('reports timeout as failure, not success', async () => {
    vi.useFakeTimers()
    const request = new EditReceipts().create(100)
    await vi.advanceTimersByTimeAsync(101)
    expect((await request.result).status).toBe('failed')
  })
})
