import { describe, expect, it } from 'vitest'
import { RunActionLog } from '../../src/main/run-action-log'
import { hashDocumentContent } from '../../src/shared/document-hash'

const hash = (value: string) => hashDocumentContent(value)

describe('run-scoped action log', () => {
  it('records sequenced entries and derives structured coverage', () => {
    const log = new RunActionLog()
    const h0 = hash('base')
    const h1 = hash('after-edit')
    log.beginRun('run-1', { documentId: 'doc-a', snapshotHash: h0 })
    const first = log.record('run-1', {
      tool: 'structured_document_edit', summary: 'insert row', targets: ['t1', 't1', 'p1'],
      status: 'applied', baseHash: h0, resultHash: h1
    })
    log.record('run-1', { tool: 'structured_document_edit', status: 'stale', error: 'model changed', baseHash: h0 })
    expect(first.sequence).toBe(1)
    const coverage = log.coverage('run-1')
    expect(coverage.actions).toBe(2)
    expect(coverage.byStatus).toEqual({ applied: 1, rejected: 0, stale: 1, failed: 0 })
    expect(coverage.byTool).toEqual({ structured_document_edit: 2 })
    expect(coverage.targets).toEqual(['t1', 'p1']) // deduped, first-touch order
    expect(coverage.targetCount).toBe(2)
    expect(coverage.initialHash).toBe(h0)
    expect(coverage.latestHash).toBe(h1)
    expect(coverage.hasFailures).toBe(true)
    expect(coverage.open).toBe(true)
    const closed = log.endRun('run-1')
    expect(closed.open).toBe(false)
    expect(closed.endedAt).toBeGreaterThanOrEqual(closed.startedAt)
  })

  it('refuses writes to closed or unknown runs and duplicate begins', () => {
    const log = new RunActionLog()
    log.beginRun('run-1', { documentId: 'doc-a' })
    expect(() => log.beginRun('run-1', { documentId: 'doc-a' })).toThrow('already')
    log.endRun('run-1')
    expect(() => log.record('run-1', { tool: 'x', status: 'applied' })).toThrow('closed')
    expect(() => log.record('ghost', { tool: 'x', status: 'applied' })).toThrow('Unknown')
    expect(() => log.coverage('ghost')).toThrow('Unknown')
    expect(log.has('run-1')).toBe(true)
    expect(log.has('ghost')).toBe(false)
  })

  it('enforces entry capacity as honest backpressure and truncates strings', () => {
    const log = new RunActionLog({ maxEntriesPerRun: 2, maxStringLength: 8 })
    log.beginRun('run-1', { documentId: 'doc-a' })
    const entry = log.record('run-1', { tool: 't', status: 'failed', summary: 'a'.repeat(100), error: 'e'.repeat(100) })
    expect(entry.summary).toHaveLength(9) // 8 chars + ellipsis
    expect(entry.error).toHaveLength(9)
    log.record('run-1', { tool: 't', status: 'applied' })
    expect(() => log.record('run-1', { tool: 't', status: 'applied' })).toThrow('capacity')
  })

  it('evicts only the oldest closed run when run capacity is reached', () => {
    const log = new RunActionLog({ maxRuns: 2 })
    log.beginRun('run-1', { documentId: 'doc-a' })
    log.beginRun('run-2', { documentId: 'doc-a' })
    expect(() => log.beginRun('run-3', { documentId: 'doc-a' })).toThrow('capacity')
    log.endRun('run-1')
    log.beginRun('run-3', { documentId: 'doc-a' })
    expect(log.has('run-1')).toBe(false)
    expect(log.has('run-3')).toBe(true)
  })

  it('validates receipt integrity: hashes, statuses and target identities', () => {
    const log = new RunActionLog()
    log.beginRun('run-1', { documentId: 'doc-a', snapshotHash: hash('s') })
    const h = hash('x')
    expect(() => log.record('run-1', { tool: 't', status: 'applied', baseHash: 'bad' })).toThrow('baseHash')
    expect(() => log.record('run-1', { tool: 't', status: 'applied', targets: ['not a valid id!'] })).toThrow('target')
    expect(() => log.record('run-1', { tool: 't', status: 'applied', baseHash: h, resultHash: h })).toThrow('change the model hash')
    expect(() => log.record('run-1', { tool: 't', status: 'mysterious' as never })).toThrow('status')
    expect(() => log.beginRun('bad run id!', { documentId: 'doc-a' })).toThrow('Invalid run')
    expect(() => log.beginRun('run-9', { documentId: 'doc-a', snapshotHash: 'bad' })).toThrow('snapshot hash')
  })

  it('returns defensive copies of entries', () => {
    const log = new RunActionLog()
    log.beginRun('run-1', { documentId: 'doc-a' })
    log.record('run-1', { tool: 't', status: 'applied', targets: ['t1'] })
    const entries = log.entries('run-1')
    entries[0].targets!.push('evil')
    expect(log.coverage('run-1').targets).toEqual(['t1'])
  })
})
