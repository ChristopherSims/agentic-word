/**
 * Per-run registry (updates-2.md §B): overlapping runs keep independent
 * cancellation and tool approvals.
 */

import { describe, expect, it } from 'vitest'
import { RunRegistry } from '../../src/main/memory/run-registry'

describe('run registry (§B)', () => {
  it('resolves only the exact approval even when one renderer owns overlapping runs', () => {
    const registry = new RunRegistry()
    const a = registry.begin({ documentId: 'doc-a', rendererId: 1 })
    const b = registry.begin({ documentId: 'doc-b', rendererId: 1 })
    const resolved: string[] = []
    const aid = registry.setPendingApproval(a.runId, { resolve: (ok) => resolved.push(`a:${ok}`), toolName: 'write', args: {} })!
    const bid = registry.setPendingApproval(b.runId, { resolve: (ok) => resolved.push(`b:${ok}`), toolName: 'write', args: {} })!
    const identity = { runId: a.runId, approvalId: aid, documentId: 'doc-a' }
    expect(registry.resolveApprovalRequestFor(2, true, identity)).toBe(false)
    expect(registry.resolveApprovalRequestFor(1, true, { ...identity, approvalId: bid })).toBe(false)
    expect(registry.resolveApprovalRequestFor(1, true, { ...identity, documentId: 'doc-b' })).toBe(false)
    expect(registry.resolveApprovalRequestFor(1, true, identity)).toBe(true)
    expect(resolved).toEqual(['a:true'])
    expect(registry.resolveApprovalRequestFor(1, true, identity)).toBe(false)
    expect(registry.resolveApprovalRequestFor(1, false, { runId: b.runId, approvalId: bid, documentId: 'doc-b' })).toBe(true)
  })
  it('denies replaced or cleared approval identities without approving the newer request', () => {
    const registry = new RunRegistry()
    const run = registry.begin({ documentId: 'doc', rendererId: 1 })
    const resolved: boolean[] = []
    const first = registry.setPendingApproval(run.runId, { resolve: (ok) => resolved.push(ok), toolName: 'write', args: {} })!
    const next = registry.setPendingApproval(run.runId, { resolve: (ok) => resolved.push(ok), toolName: 'write', args: {} })!
    expect(resolved).toEqual([false])
    expect(registry.resolveApprovalRequestFor(1, true, { runId: run.runId, approvalId: first, documentId: 'doc' })).toBe(false)
    registry.clearPendingApproval(run.runId, first)
    expect(registry.get(run.runId)?.pendingApproval?.approvalId).toBe(next)
    registry.clearPendingApproval(run.runId, next)
    expect(registry.resolveApprovalRequestFor(1, true, { runId: run.runId, approvalId: next, documentId: 'doc' })).toBe(false)
  })
  it('rejects approvals for aborted runs and refuses new approval waits on them', () => {
    const registry = new RunRegistry()
    const run = registry.begin({ documentId: 'doc', rendererId: 1 })
    const id = registry.setPendingApproval(run.runId, { resolve: () => {}, toolName: 'write', args: {} })!
    registry.abort(run.runId)
    expect(registry.resolveApprovalRequestFor(1, true, { runId: run.runId, approvalId: id, documentId: 'doc' })).toBe(false)
    let denied = false
    expect(registry.setPendingApproval(run.runId, { resolve: (ok) => { denied = !ok }, toolName: 'write', args: {} })).toBeNull()
    expect(denied).toBe(true)
  })
  it('gives each run an independent abort signal', () => {
    const registry = new RunRegistry()
    const a = registry.begin({ documentId: 'doc-a', sessionId: 'doc-a:Writer' })
    const b = registry.begin({ documentId: 'doc-b', sessionId: 'doc-b:Reviewer' })
    expect(registry.size()).toBe(2)
    expect(a.signal.aborted).toBe(false)
    expect(b.signal.aborted).toBe(false)

    registry.abort(a.runId)
    expect(a.signal.aborted).toBe(true)
    expect(b.signal.aborted).toBe(false) // unrelated run unaffected

    registry.end(a.runId)
    expect(registry.size()).toBe(1)
    expect(registry.activeRunId()).toBe(b.runId)
  })

  it('captures immutable scope and resolves approvals without cross-talk', () => {
    const registry = new RunRegistry()
    const a = registry.begin({ documentId: 'doc-a', branchId: 'main', policyEpoch: 3 })
    const b = registry.begin({ documentId: 'doc-b' })
    expect(a.scope).toMatchObject({ documentId: 'doc-a', branchId: 'main', policyEpoch: 3, runId: a.runId })

    const resolved: string[] = []
    registry.setPendingApproval(a.runId, { resolve: (ok) => resolved.push(`a:${ok}`), toolName: 'document_write', args: {} })
    registry.setPendingApproval(b.runId, { resolve: (ok) => resolved.push(`b:${ok}`), toolName: 'memory_clear', args: {} })

    // Most recently registered resolves first, then the earlier one.
    expect(registry.resolveApproval(true)).toBe(true)
    expect(registry.resolveApproval(false)).toBe(true)
    expect(resolved).toEqual(['b:true', 'a:false'])
    expect(registry.resolveApproval(true)).toBe(false) // nothing pending
  })

  it('binds runs to the initiating renderer for approvals and aborts', () => {
    const registry = new RunRegistry()
    const a = registry.begin({ documentId: 'doc-a', rendererId: 1 })
    const b = registry.begin({ documentId: 'doc-b', rendererId: 2 })
    expect(a.scope.rendererId).toBe(1)

    const resolved: string[] = []
    registry.setPendingApproval(a.runId, { resolve: (ok) => resolved.push(`a:${ok}`), toolName: 'document_write', args: {} })
    registry.setPendingApproval(b.runId, { resolve: (ok) => resolved.push(`b:${ok}`), toolName: 'memory_clear', args: {} })

    // Renderer 1 cannot resolve renderer 2's (most recent) approval.
    expect(registry.resolveApprovalFor(1, true)).toBe(true)
    expect(resolved).toEqual(['a:true'])
    expect(registry.resolveApprovalFor(1, true)).toBe(false)

    // Renderer 2 still owns its pending approval.
    expect(registry.resolveApprovalFor(2, false)).toBe(true)
    expect(resolved).toEqual(['a:true', 'b:false'])

    // Aborting for renderer 2 does not cancel renderer 1's run.
    expect(registry.abortFor(2)).toBe(1)
    expect(a.signal.aborted).toBe(false)
    expect(b.signal.aborted).toBe(true)
  })

  it('reports how many runs an abort cancelled', () => {
    const registry = new RunRegistry()
    registry.begin({ documentId: 'a', rendererId: 1 })
    registry.begin({ documentId: 'b', rendererId: 1 })
    registry.begin({ documentId: 'c', rendererId: 2 })
    expect(registry.abortFor(1)).toBe(2)
    expect(registry.abortAll()).toBe(1)
  })

  it('keeps main-owned (unbound) runs resolvable and abortable', () => {
    const registry = new RunRegistry()
    const internal = registry.begin({ documentId: 'internal' })
    const owned = registry.begin({ documentId: 'doc', rendererId: 7 })

    const resolved: string[] = []
    registry.setPendingApproval(internal.runId, { resolve: (ok) => resolved.push(`internal:${ok}`), toolName: 't', args: {} })
    expect(registry.resolveApprovalFor(7, true)).toBe(true)
    expect(resolved).toEqual(['internal:true'])

    registry.abortFor(7)
    expect(internal.signal.aborted).toBe(true)
    expect(owned.signal.aborted).toBe(true)
  })

  it('captures immutable session identity in the run scope', () => {
    const registry = new RunRegistry()
    const run = registry.begin({ documentId: 'doc-a', sessionId: 'doc-a:Writer', branchId: 'b1' })
    expect(registry.scopeOf(run.runId)).toMatchObject({
      documentId: 'doc-a', sessionId: 'doc-a:Writer', branchId: 'b1'
    })
  })

  it('exposes the active run scope and a scope by id', () => {
    const registry = new RunRegistry()
    expect(registry.activeScope()).toBeUndefined()

    const run = registry.begin({ documentId: 'doc-a', snapshotHash: 'h1', rendererId: 3 })
    expect(registry.activeScope()).toMatchObject({
      runId: run.runId, documentId: 'doc-a', snapshotHash: 'h1', rendererId: 3
    })
    expect(registry.scopeOf(run.runId)?.snapshotHash).toBe('h1')
    expect(registry.scopeOf('missing')).toBeUndefined()

    registry.end(run.runId)
    expect(registry.activeScope()).toBeUndefined()
  })
})
