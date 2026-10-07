import { describe, expect, it } from 'vitest'
import { RunRegistry } from '../../src/main/memory/run-registry'
import { documentSnapshotHash } from '../../src/main/memory/snapshot'
import { hashDocumentContent } from '../../src/shared/document-hash'

describe('run revision acknowledgments', () => {
  it('matches browser receipt hashes and preserves immutable request identity', () => {
    const initial = documentSnapshotHash('<p>original ✍</p>')
    expect(hashDocumentContent('<p>original ✍</p>')).toBe(initial)
    const registry = new RunRegistry()
    const run = registry.begin({ documentId: 'a', snapshotHash: initial })
    const next = hashDocumentContent('<p>acknowledged edit</p>')
    registry.acknowledgeRevision(run.runId, next)
    expect(registry.expectedSnapshotHash(run.runId)).toBe(next)
    expect(run.scope.snapshotHash).toBe(initial)
    const other = registry.begin({ documentId: 'a', snapshotHash: initial })
    expect(registry.expectedSnapshotHash(other.runId)).toBe(initial)
  })
  it('refuses malformed and cancelled-run acknowledgments', () => {
    const registry = new RunRegistry()
    const run = registry.begin({ documentId: 'a' })
    expect(() => registry.acknowledgeRevision(run.runId, 'invalid')).toThrow('Invalid')
    registry.abort(run.runId)
    expect(() => registry.acknowledgeRevision(run.runId, hashDocumentContent('x'))).toThrow('Invalid')
  })
})
