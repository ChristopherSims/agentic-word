import { describe, expect, it, vi } from 'vitest'
import {
  LiveEditorMcpCoordinator,
  type LiveEditorApplyPayload,
  type LiveEditorTransport
} from '../../src/main/live-editor-mcp'
import type { EditReceipt } from '../../src/main/edit-receipts'
import { liveRevisionFor } from '../../src/shared/live-editor-mcp'

const DOC_A = '<p>Hello world</p>'
const DOC_B = '<p>Other document</p>'

function makeTransport(initial: Record<string, string> = { 'doc-a': DOC_A }) {
  const docs = new Map(Object.entries(initial))
  const applied: LiveEditorApplyPayload[] = []
  const cancelled: string[] = []
  const transport: LiveEditorTransport = {
    readDocument: vi.fn(async (documentId: string) => (docs.has(documentId) ? docs.get(documentId)! : null)),
    sendApply: vi.fn((payload: LiveEditorApplyPayload) => { applied.push(payload) }),
    sendCancel: vi.fn((requestId: string) => { cancelled.push(requestId) })
  }
  return { transport, docs, applied, cancelled }
}

async function rpc(coordinator: LiveEditorMcpCoordinator, method: string, params?: Record<string, unknown>, id = 1) {
  const line = await coordinator.handleMessage(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  return line ? JSON.parse(line) : null
}

async function attach(coordinator: LiveEditorMcpCoordinator, documentId = 'doc-a') {
  const res = await rpc(coordinator, 'tools/call', { name: 'live_document_attach', arguments: { documentId } })
  expect(res.result.isError).toBeUndefined()
  return res.result as { sessionId: string; documentId: string; revision: string }
}

describe('live-editor MCP coordinator', () => {
  it('reserves mutations before asynchronous reads and refuses disposed or cancelled reads', async () => {
    const fixture = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(fixture.transport)
    const session = await attach(coordinator)
    let release!: (value: string) => void
    fixture.transport.readDocument = () => new Promise(done => { release = done })
    const args = { name: 'live_document_mutate', arguments: {
      sessionId: session.sessionId, baseRevision: session.revision,
      operation: { name: 'document_replace', arguments: { search: 'Hello', replace: 'Changed' } }
    } }
    const first = rpc(coordinator, 'tools/call', args)
    expect((await rpc(coordinator, 'tools/call', args, 2)).result.code).toBe('mutation_in_flight')
    coordinator.dispose()
    release(DOC_A)
    expect((await first).result.code).toBe('edit_rejected')
    expect(fixture.applied).toHaveLength(0)
    expect((await rpc(coordinator, 'initialize')).error.message).toContain('closed')
  })
  it('does not leave a receipt or mutation slot behind when editor dispatch throws', async () => {
    const fixture = makeTransport()
    fixture.transport.sendApply = () => { throw new Error('dispatch unavailable') }
    const coordinator = new LiveEditorMcpCoordinator(fixture.transport)
    const session = await attach(coordinator)
    const params = { name: 'live_document_mutate', arguments: {
      sessionId: session.sessionId, baseRevision: session.revision,
      operation: { name: 'document_replace', arguments: { search: 'Hello', replace: 'Changed' } }
    } }
    expect((await rpc(coordinator, 'tools/call', params)).result.isError).toBe(true)
    expect((await rpc(coordinator, 'tools/call', params)).result.code).not.toBe('mutation_in_flight')
    expect(fixture.cancelled).toHaveLength(2)
    coordinator.dispose()
  })
  it('answers initialize and tools/list with the live tool set', async () => {
    const { transport } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const init = await rpc(coordinator, 'initialize')
    expect(init.result.serverInfo.name).toBe('agentic-word-live-mcp')
    const list = await rpc(coordinator, 'tools/list')
    const names = list.result.tools.map((tool: { name: string }) => tool.name)
    expect(names).toEqual([
      'live_document_attach',
      'live_document_read',
      'live_document_search',
      'live_document_mutate',
      'live_document_detach'
    ])
    coordinator.dispose()
  })

  it('rejects malformed JSON-RPC frames and unknown methods', async () => {
    const { transport } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    expect(JSON.parse((await coordinator.handleMessage('not json'))!).error.code).toBe(-32700)
    expect(JSON.parse((await coordinator.handleMessage('{"jsonrpc":"2.0","id":1,"method":1}'))!).error.code).toBe(-32600)
    expect((await rpc(coordinator, 'bogus/method')).error.code).toBe(-32601)
    // Notifications get no response
    expect(await coordinator.handleMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))).toBeNull()
    coordinator.dispose()
  })

  it('attach binds a session to the document identity and its revision', async () => {
    const { transport } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    expect(session.documentId).toBe('doc-a')
    expect(session.revision).toBe(liveRevisionFor(DOC_A))
    // Unknown documents cannot be attached
    const missing = await rpc(coordinator, 'tools/call', { name: 'live_document_attach', arguments: { documentId: 'nope' } })
    expect(missing.result.isError).toBe(true)
    expect(missing.result.code).toBe('editor_unavailable')
    coordinator.dispose()
  })

  it('reads through the session and reports cleanliness against the mutation baseline', async () => {
    const { transport, docs } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    const read = await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: session.sessionId } })
    expect(read.result.content[0].text).toBe(DOC_A)
    expect(read.result.clean).toBe(true)
    // Report drift against the previous acknowledgment before accepting the explicit read.
    docs.set('doc-a', '<p>Hello world, edited by user</p>')
    const drifted = await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: session.sessionId } })
    expect(drifted.result.clean).toBe(false)
    expect(drifted.result.revision).toBe(liveRevisionFor('<p>Hello world, edited by user</p>'))
    const reread = await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: session.sessionId } })
    expect(reread.result.clean).toBe(true)
    coordinator.dispose()
  })

  it('applies a mutation only after the editor acknowledges, then advances the session revision', async () => {
    const { transport, docs, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 5000 })
    const session = await attach(coordinator)

    const pending = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    // Nothing is reported before the editor responds — no fabricated success
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(applied).toHaveLength(1)
    expect(applied[0]).toMatchObject({
      documentId: 'doc-a',
      sessionId: session.sessionId,
      baseRevision: session.revision,
      baseContent: DOC_A,
      tool: 'document_replace'
    })
    const newHtml = '<p>Hello there</p>'
    docs.set('doc-a', newHtml)
    const receipt: EditReceipt = { status: 'applied', affected: 1, snapshotHash: liveRevisionFor(newHtml) }
    expect(coordinator.resolveReceipt(applied[0].requestId, receipt)).toBe(true)
    const res = await pending
    expect(res.result.acknowledged).toBe(true)
    expect(res.result.revision).toBe(liveRevisionFor(newHtml))
    expect(res.result.affected).toBe(1)
    coordinator.dispose()
  })

  it('rejects mutations whose baseRevision is not the session revision, without touching the editor', async () => {
    const { transport, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    const res = await rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: liveRevisionFor('<p>old</p>'),
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    expect(res.result.isError).toBe(true)
    expect(res.result.code).toBe('stale_revision')
    expect(applied).toHaveLength(0)
    coordinator.dispose()
  })

  it('rejects mutations when the live document drifted (user edits) since the session revision', async () => {
    const { transport, docs, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    docs.set('doc-a', '<p>Hello world, user typed here</p>')
    const res = await rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    expect(res.result.code).toBe('stale_revision')
    expect(applied).toHaveLength(0)
    const read = await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: session.sessionId } })
    const retry = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: { sessionId: session.sessionId, baseRevision: read.result.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } } }
    })
    await vi.waitFor(() => expect(applied).toHaveLength(1))
    expect(applied[0].baseContent).toBe('<p>Hello world, user typed here</p>')
    coordinator.resolveReceipt(applied[0].requestId, { status: 'applied', snapshotHash: liveRevisionFor('<p>Hello there, user typed here</p>') })
    expect((await retry).result.acknowledged).toBe(true)
    coordinator.dispose()
  })

  it('rejects malformed revisions, unknown operations and failing preflights before dispatch', async () => {
    const { transport, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    const mutate = (baseRevision: unknown, operation: unknown) =>
      rpc(coordinator, 'tools/call', {
        name: 'live_document_mutate',
        arguments: { sessionId: session.sessionId, baseRevision, operation }
      })
    expect((await mutate('not-a-revision', { name: 'document_replace', arguments: { search: 'world', replace: 'x' } })).result.code).toBe('invalid_revision')
    expect((await mutate(session.revision, { name: 'document_nuke', arguments: {} })).result.isError).toBe(true)
    expect((await mutate(session.revision, { name: 'document_replace', arguments: { search: 'absent', replace: 'x' } })).result.code).toBe('invalid_arguments')
    expect(applied).toHaveLength(0)
    coordinator.dispose()
  })

  it('surfaces editor rejection and does not advance the session revision', async () => {
    const { transport, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 5000 })
    const session = await attach(coordinator)
    const pending = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    coordinator.resolveReceipt(applied[0].requestId, { status: 'rejected', error: 'User declined the edit' })
    const res = await pending
    expect(res.result.code).toBe('edit_rejected')
    // Revision unchanged: a follow-up on the old revision is still valid
    const retry = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(applied).toHaveLength(2)
    coordinator.resolveReceipt(applied[1].requestId, { status: 'applied', affected: 1, snapshotHash: liveRevisionFor('<p>Hello there</p>') })
    expect((await retry).result.acknowledged).toBe(true)
    coordinator.dispose()
  })

  it('fails an "applied" acknowledgment that omits the new revision', async () => {
    const { transport, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 5000 })
    const session = await attach(coordinator)
    const pending = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    coordinator.resolveReceipt(applied[0].requestId, { status: 'applied', affected: 1 })
    expect((await pending).result.code).toBe('edit_failed')
    coordinator.dispose()
  })

  it('times out an unacknowledged mutation instead of fabricating success', async () => {
    const { transport, cancelled } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 30 })
    const session = await attach(coordinator)
    const res = await rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    expect(res.result.code).toBe('edit_failed')
    expect(cancelled).toHaveLength(1)
    coordinator.dispose()
  })

  it('detaching cancels the pending mutation and closes the session', async () => {
    const { transport, applied, cancelled } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 60000 })
    const session = await attach(coordinator)
    const pending = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(applied).toHaveLength(1)
    const detach = await rpc(coordinator, 'tools/call', { name: 'live_document_detach', arguments: { sessionId: session.sessionId } })
    expect(detach.result.detached).toBe(true)
    expect((await pending).result.code).toBe('edit_rejected')
    expect(cancelled).toEqual([applied[0].requestId])
    // Session is gone afterwards
    const after = await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: session.sessionId } })
    expect(after.result.code).toBe('unknown_session')
    coordinator.dispose()
  })

  it('isolates sessions: a session only acts on its own document and receipts do not cross sessions', async () => {
    const { transport, applied } = makeTransport({ 'doc-a': DOC_A, 'doc-b': DOC_B })
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 5000 })
    const a = await attach(coordinator, 'doc-a')
    const b = await attach(coordinator, 'doc-b')
    expect(a.revision).not.toBe(b.revision)

    // Mutating doc-b: the payload carries doc-b identity, never doc-a's
    const pending = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: b.sessionId,
        baseRevision: b.revision,
        operation: { name: 'document_replace', arguments: { search: 'Other', replace: 'Second' } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(applied[0].documentId).toBe('doc-b')
    expect(applied[0].sessionId).toBe(b.sessionId)
    // A receipt for an unknown request id is refused
    expect(coordinator.resolveReceipt('bogus-request', { status: 'applied', snapshotHash: liveRevisionFor('x') })).toBe(false)
    coordinator.resolveReceipt(applied[0].requestId, { status: 'applied', affected: 1, snapshotHash: liveRevisionFor('<p>Second document</p>') })
    await pending

    // doc-a's session revision is untouched by doc-b's edit
    expect((await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: a.sessionId } })).result.clean).toBe(true)
    coordinator.dispose()
  })

  it('searches live document text with context like the standalone server', async () => {
    const { transport } = makeTransport({ 'doc-a': '<p>alpha</p><p>beta target</p><p>gamma</p>' })
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    const res = await rpc(coordinator, 'tools/call', {
      name: 'live_document_search',
      arguments: { sessionId: session.sessionId, query: 'target', contextLines: 1 }
    })
    expect(res.result.matchCount).toBe(1)
    expect(res.result.results[0].match).toBe('beta target')
    expect(res.result.results[0].before).toBe('alpha')
    expect(res.result.results[0].after).toBe('gamma')
    coordinator.dispose()
  })

  it('exposes the canonical model on attach/read only when the transport supplies snapshots', async () => {
    const model = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }] }
    const { transport, docs } = makeTransport()
    transport.readSnapshot = vi.fn(async (documentId: string) =>
      docs.has(documentId) ? { content: docs.get(documentId)!, model } : null)
    const coordinator = new LiveEditorMcpCoordinator(transport)
    const session = await attach(coordinator)
    // Revision binding is still the exact editor HTML hash, for receipt compatibility
    expect(session.revision).toBe(liveRevisionFor(DOC_A))
    expect((session as unknown as { canonical: boolean }).canonical).toBe(true)
    expect((session as unknown as { model: unknown }).model).toEqual(model)
    const read = await rpc(coordinator, 'tools/call', { name: 'live_document_read', arguments: { sessionId: session.sessionId } })
    expect(read.result.canonical).toBe(true)
    expect(read.result.model).toEqual(model)
    coordinator.dispose()
  })

  it('never claims canonical data for legacy HTML-only or malformed-snapshot transports', async () => {
    // Legacy transport: no readSnapshot at all
    const legacy = makeTransport()
    const legacyCoordinator = new LiveEditorMcpCoordinator(legacy.transport)
    const legacySession = await attach(legacyCoordinator)
    expect((legacySession as unknown as { canonical: boolean }).canonical).toBe(false)
    expect((legacySession as unknown as { model?: unknown }).model).toBeUndefined()

    // Malformed snapshot degrades to the HTML read instead of being trusted
    const malformed = makeTransport()
    malformed.transport.readSnapshot = vi.fn(async () => ({ content: 42, model: null }) as never)
    const malformedCoordinator = new LiveEditorMcpCoordinator(malformed.transport)
    const degraded = await attach(malformedCoordinator)
    expect((degraded as unknown as { canonical: boolean }).canonical).toBe(false)
    expect(malformed.transport.readDocument).toHaveBeenCalled()
    legacyCoordinator.dispose()
    malformedCoordinator.dispose()
  })

  it('serializes mutations per session instead of racing the revision chain', async () => {
    const { transport, applied } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { receiptTimeoutMs: 60000 })
    const session = await attach(coordinator)
    const first = rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'there' } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(applied).toHaveLength(1)
    // A second mutation on the same session while the first is unacknowledged is refused
    const second = await rpc(coordinator, 'tools/call', {
      name: 'live_document_mutate',
      arguments: {
        sessionId: session.sessionId,
        baseRevision: session.revision,
        operation: { name: 'document_replace', arguments: { search: 'world', replace: 'again' } }
      }
    })
    expect(second.result.code).toBe('mutation_in_flight')
    expect(applied).toHaveLength(1)
    coordinator.resolveReceipt(applied[0].requestId, { status: 'applied', affected: 1, snapshotHash: liveRevisionFor('<p>Hello there</p>') })
    expect((await first).result.acknowledged).toBe(true)
    coordinator.dispose()
  })

  it('caps sessions and expires idle ones', async () => {
    const { transport } = makeTransport()
    const coordinator = new LiveEditorMcpCoordinator(transport, { maxSessions: 1, sessionTtlMs: 10 })
    await attach(coordinator)
    const second = await rpc(coordinator, 'tools/call', { name: 'live_document_attach', arguments: { documentId: 'doc-a' } })
    expect(second.result.isError).toBe(true)
    // After expiry the slot frees up
    await new Promise((resolve) => setTimeout(resolve, 20))
    const third = await attach(coordinator)
    expect(third.sessionId).toBeTruthy()
    coordinator.dispose()
  })
})
